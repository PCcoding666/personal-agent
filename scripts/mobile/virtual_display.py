"""Run the target app on a hidden display of the same phone, so the person can keep using the main screen.

The scrcpy server (run directly with app_process, no scrcpy client) creates and holds the display.
Its video is drained and discarded on the Mac; at 1 fps it costs well under 1 KB/s, so the mode also
works over a slow Tailscale relay and with adb over the network (adb tcpip). The server jar is kept on
the phone once and copied locally for each run, because a large adb push over a relay drops the link.
Every gesture names the display explicitly. Reads and text input go through a patched Portal
(versionName ending in -pa) that is told the target display, so they never follow the person's
focus on the main screen. Without that Portal the mode refuses to start. The person's keyboard is
never switched. When the person has to take over, the app's task moves to the main screen intact.
"""
import asyncio
from contextvars import ContextVar
import hashlib
import io
import json
import zlib
import os
import random
import re
import shlex
import shutil
import subprocess
import sys
import time
from pathlib import Path

from mobile_trace import DeviceConnectionError, DeviceLinkLost

# A network adb link can die half-open: the phone has dropped it but the Mac keeps waiting, and
# calls neither answer nor fail (2026-11-23: one read waited ~7 min). Bound every call on it.
READ_DEADLINE = 60
FALLBACK_READ_DEADLINE = 12
SCREENSHOT_DEADLINE = 90
INPUT_DEADLINE = 30

NEW_DISPLAY = re.compile(r'New display: \S+ \(id=(\d+)\)')
DEVICE_DIR = '/data/local/tmp'


PATCHED_PORTAL = re.compile(r'versionName=\S+-pa[0-9]*(?:[-.+_]\S*)?\s', re.ASCII)
LIVE_STATE_PORTAL_VERSION = re.compile(r'^(?:versionName=)?(?:[A-Za-z0-9._+-]+-)?pa([0-9]+)(?:[-.+_][A-Za-z0-9._+-]*)?$', re.I | re.ASCII)
LIVE_STATE_CAPABILITIES = frozenset({'live_state', 'live-state', 'fast_read', 'fast-read'})
LIVE_FALLBACK_BUDGET: ContextVar = ContextVar('pa_live_fallback_budget', default=None)
_RAW_PRIVATE_RE = re.compile(r'\\?"(?:private|protected)\\?"\s*:\s*(?:true\b|t(?:r(?:ue?)?)?$|$)', re.I)
_RAW_STALE_RE = re.compile(r'\\?"degraded\\?"\s*:\s*(?:true\b|t(?:r(?:ue?)?)?$|$)|\\?"snapshotAgeMs\\?"\s*:', re.I)
_RAW_DISPLAY_RE = re.compile(r'\\?"(?:pa_display|displayId|display_id)\\?"\s*:\s*(-?[0-9]+|$)')
PORTAL_A11Y_MESSAGE = (
    '手机在线，但 Mobilerun Portal 的无障碍服务未启用或已停止。'
    '请到手机「设置 → 更多设置 → 无障碍 → 已下载的应用 → Mobilerun Portal」重新打开后重试。手机未执行任何操作。'
)


def portal_supports_target_display(dumpsys_package):
    return bool(PATCHED_PORTAL.search((dumpsys_package or '') + '\n'))


def portal_supports_live_state(version_or_dumpsys, capabilities=None):
    """True when Portal version carries ASCII -pa<N> with N >= 4 or explicitly declares live_state capability."""
    if isinstance(capabilities, dict):
        if any(str(k).strip().lower() in LIVE_STATE_CAPABILITIES and v is True for k, v in capabilities.items()):
            return True
    elif capabilities is not None and not isinstance(capabilities, (str, bytes)):
        if any(isinstance(cap, str) and cap.strip().lower() in LIVE_STATE_CAPABILITIES for cap in capabilities):
            return True
    if not isinstance(version_or_dumpsys, str):
        return False
    return any((m := LIVE_STATE_PORTAL_VERSION.match(tok)) and int(m.group(1)) >= 4 for tok in version_or_dumpsys.strip().split())


def consume_live_fallback_budget():
    budget = LIVE_FALLBACK_BUDGET.get()
    if budget is None:
        return True
    if budget[0] <= 0:
        return False
    budget[0] -= 1
    return True


def _check_layer_security(layer, expected_display):
    from portal_availability import PortalReadFailure, _require_fresh
    if not isinstance(layer, dict):
        return
    _require_fresh(layer)
    if layer.get('private') is True or layer.get('protected') is True:
        raise PortalReadFailure('/state_full', 'display')
    if expected_display is not None:
        for key in ('pa_display', 'displayId', 'display_id'):
            if key in layer and layer[key] is not None and (type(layer[key]) is not int or layer[key] != expected_display):
                raise PortalReadFailure('/state_full', 'display')


def _scan_raw_security_text(text, expected_display):
    from portal_availability import PortalReadFailure, StaleSnapshot
    if not text:
        return
    if _RAW_PRIVATE_RE.search(text):
        raise PortalReadFailure('/state_full', 'display')
    if _RAW_STALE_RE.search(text):
        raise StaleSnapshot()
    if expected_display is not None and any(
            not m.group(1) or int(m.group(1)) != expected_display for m in _RAW_DISPLAY_RE.finditer(text)):
        raise PortalReadFailure('/state_full', 'display')


def _inspect_layer_security(layer, expected_display, depth=0):
    if depth > 3 or layer is None:
        return
    if isinstance(layer, str):
        try:
            decoded = json.loads(layer)
        except ValueError:
            _scan_raw_security_text(layer, expected_display)
            return
        _inspect_layer_security(decoded, expected_display, depth + 1)
        return
    if isinstance(layer, dict):
        _check_layer_security(layer, expected_display)
        for key in ('result', 'data'):
            if key in layer:
                _inspect_layer_security(layer.get(key), expected_display, depth + 1)


def inspect_fast_read_security(response, expected_display):
    """Before any fast-read error falls back, reject private/protected/stale/wrong-display signals."""
    try:
        parsed = response.json()
    except ValueError:
        parsed = None
    if isinstance(parsed, dict):
        _inspect_layer_security(parsed, expected_display)
        return
    _scan_raw_security_text(str(getattr(response, 'text', '') or ''), expected_display)


def validate_generic_tree_envelope(raw, *, expected_display=None):
    """Validate BOTH outer envelope and inner tree for freshness, privacy flags, display identity and schema."""
    from portal_availability import PortalReadFailure, StaleSnapshot, validate_tree
    if not isinstance(raw, dict):
        raise ValueError('invalid generic response')
    _check_layer_security(raw, expected_display)
    if raw.get('status') == 'error':
        err = str(raw.get('error') or '')
        if re.fullmatch(r'accessibility read unavailable and no cached snapshot exists \(degraded; reason=a11y_(?:timeout|saturated)\)', err):
            raise StaleSnapshot()
        raise PortalReadFailure('/state_full', 'display')
    inner = raw.get('result', raw.get('data')) if ('result' in raw or 'data' in raw) else raw
    if isinstance(inner, str):
        try:
            inner = json.loads(inner)
        except ValueError:
            _scan_raw_security_text(inner, expected_display)
            raise
    if not isinstance(inner, dict):
        raise ValueError('invalid generic tree')
    _check_layer_security(inner, expected_display)
    inner.pop('pa_display', None)
    inner.pop('pa_timing', None)
    validate_tree(inner)
    return inner


A11Y_MARK = '@@PA_A11Y@@'
PORTAL_TCP_NO_LISTEN = '@@PA_NO_TCP@@'
PORTAL_TCP_PROBE_CMD = f"grep -iE ':1F90 [0-9A-F]+:0000 0A' /proc/net/tcp /proc/net/tcp6 2>/dev/null || echo {PORTAL_TCP_NO_LISTEN}"
A11Y_PROBE_CMD = (
    'settings get secure accessibility_enabled'
    f'; echo {A11Y_MARK}; '
    'settings get secure enabled_accessibility_services'
    f'; echo {A11Y_MARK}; '
    'dumpsys accessibility | grep "Crashed services"'
)
_SHELL_ERROR = re.compile(r'can\'t find service|error|exception|not found|inaccessible|permission denied', re.I)


def portal_accessibility_enabled(enabled_flag, services, crashed='', portal_package='com.mobilerun.portal'):
    """Return True/False when Android accessibility state is readable, or None if unrecognizable."""
    flag = str(enabled_flag or '').strip()
    if flag in ('0', 'null'):
        return False
    if flag != '1':
        return None
    raw_services = str(services or '').strip()
    if '\n' in raw_services or _SHELL_ERROR.search(raw_services):
        return None

    def is_portal(entry):
        pkg, sep, cls = entry.strip().partition('/')
        return bool(sep) and pkg == portal_package and (
            cls == 'MobilerunAccessibilityService' or cls.endswith('.MobilerunAccessibilityService')
        )

    enabled = any(is_portal(entry) for entry in raw_services.split(':'))
    crashed_now = any(
        is_portal(entry)
        for m in re.finditer(r'Crashed services:\{(.*)\}', str(crashed or ''))
        for entry in re.split(r'[{},\s]+', m.group(1))
    )
    return enabled and not crashed_now


def parse_a11y_probe(output, portal_package='com.mobilerun.portal'):
    parts = str(output or '').split(A11Y_MARK)
    if len(parts) != 3:
        return None
    return portal_accessibility_enabled(parts[0], parts[1], parts[2], portal_package)


class DisplayFocusLost(RuntimeError):
    """Focus is not on the hidden display; nothing was read or tapped."""


class LiveDisplayNotReady(TimeoutError):
    """Portal answered quickly that the target virtual display is transiently busy or still mounting a window."""

    def __init__(self, reason):
        super().__init__(reason)
        self.reason = str(reason)


def is_black_screenshot(png_bytes):
    """Return True when a valid PNG screenshot is blacked out by SurfaceFlinger FLAG_SECURE.

    Covers both pure-black virtual-display frames (RGB max == 0) and main-display FLAG_SECURE
    blackouts where Android still composites the top status bar, bottom gesture bar, or edge
    floating accessibility button over a >=99% pure-(0,0,0) app interior (dark-mode UIs like
    WeChat use #111111/#191919 rather than (0,0,0) and have ~0% exact-zero pixels).
    """
    if not png_bytes or not png_bytes.startswith(b'\x89PNG'):
        return False
    try:
        from PIL import Image
        im = Image.open(io.BytesIO(png_bytes)).convert('RGB')
        ext = im.getextrema()
        if all(hi == 0 for _, hi in ext):
            return True
        w, h = im.size
        if w >= 200 and h >= 200:
            body = im.crop((int(w * 0.10), int(h * 0.08), int(w * 0.90), int(h * 0.92)))
            raw = body.resize((64, 64), Image.Resampling.NEAREST).tobytes()
            zero_count = sum(1 for i in range(0, len(raw), 3) if raw[i] == 0 and raw[i + 1] == 0 and raw[i + 2] == 0)
            return (zero_count / 4096) >= 0.99
        return False
    except Exception:
        return False


class VirtualFrameHealth:
    """Self-heal a bounced virtual-display window once and stop after two consecutive black frames."""

    def __init__(self, driver, latch, *, package, is_opaque, is_protected, takeover_cls, sleep=asyncio.sleep, on_virtual=True):
        self.driver = driver
        self.latch = latch
        self.package = package
        self.is_opaque = is_opaque
        self.is_protected = is_protected
        self.takeover_cls = takeover_cls
        self.sleep = sleep
        self.on_virtual = on_virtual
        self.consecutive_black_frames = 0

    async def inspect(self, shot, *, recapture, for_model=False):
        if self.is_protected() or not self.is_opaque():
            return shot
        if is_black_screenshot(shot):
            if self.consecutive_black_frames == 0:
                reattach = getattr(self.driver, 'reattach_app', None)
                if callable(reattach) and asyncio.iscoroutinefunction(reattach):
                    stages = (1, 2) if self.on_virtual else (1,)
                    for stage in stages:
                        try:
                            await reattach(self.package, stage=stage)
                            await self.sleep(1.0)
                            shot = await recapture()
                        except Exception:
                            pass
                        if not is_black_screenshot(shot):
                            break
                else:
                    try:
                        await self.driver.start_app(self.package)
                        await self.sleep(1.0)
                        shot = await recapture()
                    except Exception:
                        pass
            if is_black_screenshot(shot):
                self.consecutive_black_frames += 1
                if self.consecutive_black_frames >= 2 and for_model:
                    self.enforce()
                return shot
        self.consecutive_black_frames = 0
        return shot

    def enforce(self):
        if self.consecutive_black_frames >= 2:
            msg = (
                '后台虚拟屏连续返回黑屏（窗口受系统防截屏保护或被主屏抢占），已停止盲操作。请先解锁手机在主屏查看或确认后重试。'
                if self.on_virtual else
                '手机主屏上的目标应用仍受系统防截屏保护（如处于电话通话中、开启了系统屏幕共享防护或应用残留防截屏锁），画面全黑且无障碍节点为空，已停止盲操作。请结束通话或在后台彻底关闭重开该应用后再试。'
            )
            self.latch.fail(self.takeover_cls(msg))


def parse_new_display(log_text):
    match = NEW_DISPLAY.search(log_text or '')
    return int(match[1]) if match else None


def parse_focused_display(dumpsys_window):
    match = re.search(r'mTopFocusedDisplayId=(-?\d+)', dumpsys_window or '')
    return int(match[1]) if match else None


def parse_scrcpy_surface(dumpsys_ids):
    """SurfaceFlinger id of the single scrcpy virtual display; screencap -d needs this id."""
    ids = re.findall(r'^Display (\d+) \(Virtual display\): displayName="scrcpy"', dumpsys_ids or '', re.M)
    return int(ids[0]) if len(ids) == 1 else None


def package_tasks(stack_list, package):
    """All root tasks belonging to package across displays, with displayId and visibility from `am stack list`."""
    found = {}
    current = None
    pkg_pat = re.compile(r'\s*taskId=\d+: ' + re.escape(package) + r'/')
    for line in (stack_list or '').splitlines():
        match = re.match(r'\s*RootTask id=(\d+)\b.*\bdisplayId=(-?\d+)', line)
        if match:
            current = (int(match[1]), int(match[2]))
        elif current is not None and pkg_pat.match(line):
            task_id, disp_id = current
            vis = 'visible=true' in line
            if task_id not in found:
                found[task_id] = {'task_id': task_id, 'display_id': disp_id, 'visible': vis}
            elif vis:
                found[task_id]['visible'] = True
    return list(found.values())


def root_tasks(stack_list, display_id, package):
    """Root task ids on display_id whose tasks belong to package, from `am stack list`."""
    return [t['task_id'] for t in package_tasks(stack_list, package) if t['display_id'] == display_id]


def scrcpy_server(scrcpy='scrcpy'):
    """(version, path) of the server jar shipped with the Mac's scrcpy; the versions must match."""
    binary = shutil.which(scrcpy)
    if not binary:
        raise DeviceConnectionError('virtual_display_unavailable', 'Mac 上没有安装 scrcpy，无法创建后台虚拟屏。手机未执行任何操作。')
    output = subprocess.run([binary, '--version'], capture_output=True, text=True, timeout=10).stdout
    version = re.search(r'scrcpy (\d+(?:\.\d+)+)', output)
    jar = Path(binary).resolve().parent.parent / 'share/scrcpy/scrcpy-server'
    if not version or not jar.is_file():
        raise DeviceConnectionError('virtual_display_unavailable', '找不到 scrcpy 自带的服务端文件，无法创建后台虚拟屏。手机未执行任何操作。')
    return version[1], jar


# Exact 0.5x and 1.0x of the Redmi physical panel (1220x2712 @ 480dpi = w407dp x h904dp, 9:20 aspect):
# preserves identical layout proportions and avoids crossing Android's sw480dp foldable header threshold.
DEFAULT_VIRTUAL_DISPLAY_SIZE = '610x1356/240'
WECHAT_DISPLAY_SIZE = '1220x2712/480'
VIRTUAL_DISPLAY_SIZE_RE = re.compile(r'^([1-9]\d{2,3})x([1-9]\d{2,3})/([1-9]\d{1,2})$', re.ASCII)


def valid_virtual_display_size(value):
    match = VIRTUAL_DISPLAY_SIZE_RE.fullmatch(str(value or '').strip())
    if not match:
        return False
    width, height, dpi = (int(g) for g in match.groups())
    return (320 <= width <= 2560 and 480 <= height <= 4096 and 120 <= dpi <= 640
            and width % 2 == 0 and height % 2 == 0)


def resolve_virtual_display_size(size=None, env=None, *, package=None):
    """Explicit size, app override, global override, then app default."""
    if size is not None:
        cleaned = str(size).strip()
        if not valid_virtual_display_size(cleaned):
            raise ValueError(f'无效的后台虚拟屏尺寸：{size}')
        return cleaned
    env = os.environ if env is None else env
    wechat = package == 'com.tencent.mm'
    if wechat:
        specific = str(env.get('PA_MOBILE_WECHAT_DISPLAY_SIZE') or '').strip()
        if valid_virtual_display_size(specific):
            return specific
    configured = str(env.get('PA_MOBILE_VIRTUAL_DISPLAY_SIZE') or '').strip()
    if valid_virtual_display_size(configured):
        return configured
    return WECHAT_DISPLAY_SIZE if wechat else DEFAULT_VIRTUAL_DISPLAY_SIZE


class VirtualDisplay:
    max_fps = 1
    bit_rate = 50_000

    def __init__(self, serial, log_path, size=None, scrcpy='scrcpy', *, package=None):
        self.serial, self.log_path, self.scrcpy = serial, Path(log_path), scrcpy
        self.size = resolve_virtual_display_size(size, package=package)
        # Portal captures the native display. Only the unused scrcpy video stream
        # needs downscaling to avoid MediaCodec retries on a large WeChat display.
        self.video_max_size = 1920 if package == 'com.tencent.mm' else None
        self.proc = None
        self.display_id = None
        self.port = None
        self._reader = self._writer = self._drain = None

    async def _adb(self, *args, timeout=30):
        proc = await asyncio.create_subprocess_exec('adb', '-s', self.serial, *args, stdout=asyncio.subprocess.PIPE,
                                                    stderr=asyncio.subprocess.STDOUT, stdin=asyncio.subprocess.DEVNULL)
        try:
            out, _ = await asyncio.wait_for(proc.communicate(), timeout)
        except asyncio.TimeoutError:
            proc.kill(); await proc.wait()
            raise
        return proc.returncode, out.decode(errors='replace')

    async def _install_server(self):
        version, jar = scrcpy_server(self.scrcpy)
        keep = f'{DEVICE_DIR}/pa-scrcpy-{version}.keep'
        digest = hashlib.sha256(jar.read_bytes()).hexdigest()
        _, out = await self._adb('shell', f'sha256sum {keep} 2>/dev/null')
        if not out.startswith(digest):
            try:
                code, _ = await self._adb('push', str(jar), keep, timeout=180)
            except asyncio.TimeoutError:
                code = 1
            if code != 0:
                raise DeviceConnectionError('virtual_display_unavailable', '后台虚拟屏组件没能装到手机上（网络传输中断）。请用 USB 连接一次后重试。手机未执行任何操作。')
        return version, keep

    async def open(self, timeout=20):
        version, keep = await self._install_server()
        scid = '%08x' % random.randrange(1, 0x7fffffff)
        code, out = await self._adb('forward', 'tcp:0', f'localabstract:scrcpy_{scid}')
        if code != 0 or not out.strip().isdigit():
            raise DeviceConnectionError('virtual_display_unavailable', '无法为后台虚拟屏建立 adb 转发。手机未执行任何操作。')
        self.port = int(out.strip())
        run = f'{DEVICE_DIR}/pa-scrcpy-{scid}.jar'
        options = ['scid=' + scid, 'log_level=info', 'video=true', 'audio=false', 'control=false', 'tunnel_forward=true',
                   'new_display=' + self.size, f'max_fps={self.max_fps}', f'video_bit_rate={self.bit_rate}', 'send_device_meta=false',
                   'send_frame_meta=false', 'send_dummy_byte=true', 'power_on=false', 'cleanup=true',
                   # Explicitly destroy virtual-display tasks on removal so closed runs do not reparent apps to display 0.
                   'vd_destroy_content=true',
                   # Without this HyperOS shows the keyboard of a field focused on the hidden display on the main
                   # screen, in front of whoever is using the phone. Input still reaches the field (Android 12+).
                   'display_ime_policy=hide']
        if self.video_max_size is not None:
            options.append(f'max_size={self.video_max_size}')
        # The server deletes its own jar on start (cleanup), so each run gets a fresh local copy.
        command = (f'cp {shlex.quote(keep)} {shlex.quote(run)} && '
                   f'CLASSPATH={shlex.quote(run)} app_process / com.genymobile.scrcpy.Server {shlex.quote(version)} '
                   + ' '.join(shlex.quote(opt) for opt in options))
        self.proc = await self._spawn(command)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline and self.proc.returncode is None:
            if self._reader is None:
                await self._connect_video()
            else:
                self.display_id = parse_new_display(self.log_path.read_text(errors='replace'))
                if self.display_id is not None:
                    self._drain = asyncio.create_task(self._discard_video())
                    return self.display_id
            await asyncio.sleep(0.08)
        await self.close()
        raise DeviceConnectionError('virtual_display_unavailable', '无法在手机上创建后台虚拟屏（scrcpy 没有返回显示编号）。手机未执行任何操作。')

    async def _spawn(self, command):
        with self.log_path.open('w') as log:
            return await asyncio.create_subprocess_exec('adb', '-s', self.serial, 'shell', command,
                                                        stdout=log, stderr=log, stdin=asyncio.subprocess.DEVNULL)

    async def _connect_video(self):
        # adb accepts the forwarded connection before the server listens; the dummy byte proves it does.
        try:
            reader, writer = await asyncio.wait_for(asyncio.open_connection('127.0.0.1', self.port), 3)
        except (OSError, asyncio.TimeoutError):
            return
        try:
            if await asyncio.wait_for(reader.read(1), 3):
                self._reader, self._writer = reader, writer
                return
        except (OSError, asyncio.TimeoutError):
            pass
        writer.close()

    async def _discard_video(self):
        try:
            while await self._reader.read(65536):
                pass
        except (OSError, asyncio.CancelledError):
            pass

    async def hand_over(self, package):
        """Move the app's task to the main screen so the person can take over where the run stopped."""
        if self.display_id is None:
            return False
        try:
            _, before = await self._adb('shell', 'am stack list', timeout=15)
            moved = root_tasks(before, self.display_id, package)
            for task in moved:
                await self._adb('shell', f'am display move-stack {task} 0', timeout=15)
            _, after = await self._adb('shell', 'am stack list', timeout=15)
        except asyncio.TimeoutError:
            return False
        return bool(moved) and all(task in root_tasks(after, 0, package) for task in moved)

    async def retire_tasks(self, packages):
        """Cleanly park and remove ONLY tasks living on this virtual display so closing does not reparent them to display 0.

        Never touches display 0 and never force-stops apps (preserving user state and app data).
        """
        if self.display_id is None or self.display_id <= 0:
            return []
        pkg_list = [packages] if isinstance(packages, str) else [p for p in (packages or ()) if isinstance(p, str) and p]
        if not pkg_list:
            return []
        try:
            _, stacks = await self._adb('shell', 'am stack list', timeout=10)
        except (asyncio.TimeoutError, OSError):
            return []
        targets = []
        for pkg in pkg_list:
            for tid in root_tasks(stacks, self.display_id, pkg):
                if tid not in targets:
                    targets.append(tid)
        if not targets:
            return []
        try:
            # Park on the virtual display first so Android flushes onPause/onStop cleanly before stack removal.
            await self._adb('shell', f'input -d {int(self.display_id)} keyevent 3', timeout=5)
            await asyncio.sleep(0.2)
        except (asyncio.TimeoutError, OSError):
            pass
        retired = []
        for tid in targets:
            try:
                await self._adb('shell', f'am stack remove {int(tid)}', timeout=10)
                retired.append(tid)
            except (asyncio.TimeoutError, OSError):
                pass
        return retired

    async def close(self):
        if self._drain:
            self._drain.cancel()
        if self._writer:
            self._writer.close()
        self._reader = self._writer = self._drain = None
        # Closing the video socket ends the server; give scrcpy a brief grace window to release the virtual
        # display cleanly (honoring vd_destroy_content=true) before terminating.
        if self.proc and self.proc.returncode is None:
            try:
                await asyncio.wait_for(self.proc.wait(), 0.25)
            except asyncio.TimeoutError:
                pass
        if self.proc and self.proc.returncode is None:
            self.proc.terminate()
            try: await asyncio.wait_for(self.proc.wait(), 5)
            except asyncio.TimeoutError:
                self.proc.kill(); await self.proc.wait()
        if self.port:
            try: await self._adb('forward', '--remove', f'tcp:{self.port}', timeout=10)
            except asyncio.TimeoutError: pass
            self.port = None


def _inflate_prefix_bytes(buf, limit=16 * 1024 * 1024):
    try:
        return zlib.decompressobj(16 + zlib.MAX_WBITS).decompress(buf, limit)
    except zlib.error:
        inc, parts, total = zlib.decompressobj(16 + zlib.MAX_WBITS), [], 0
        for b in buf:
            try: chunk = inc.decompress(bytes((b,)), max(1, limit - total))
            except zlib.error: break
            if chunk:
                parts.append(chunk)
                total += len(chunk)
                if total >= limit: break
        return b''.join(parts)


def _scan_corrupt_portal_packet(packet, expected_display):
    raw_bytes = bytes(packet) if isinstance(packet, (bytes, bytearray, memoryview)) else (packet.encode('utf-8', errors='replace') if isinstance(packet, str) else b'')
    if not raw_bytes:
        return
    _scan_raw_security_text(raw_bytes.decode('utf-8', errors='replace'), expected_display)
    candidates = [raw_bytes]
    pos = 1
    for _ in range(4):
        idx = raw_bytes.find(b'\x1f\x8b\x08', pos)
        if idx < 0: break
        candidates.append(raw_bytes[idx:])
        pos = idx + 1
    if raw_bytes.startswith(b'\x8b\x08'):
        candidates.append(b'\x1f' + raw_bytes)
    for cand in candidates:
        part = _inflate_prefix_bytes(cand)
        if part:
            _scan_raw_security_text(part.decode('utf-8', errors='replace'), expected_display)


def decode_portal_tree(packet, *, expected_display=None):
    """Decode the same state_full content-provider row used by the Android SDK."""
    # Cap the inflated row and reject incomplete streams. Never log the row.
    if not isinstance(packet, (bytes, bytearray, memoryview)):
        _scan_corrupt_portal_packet(packet, expected_display)
        raise TypeError('invalid compressed Portal response')
    stream = zlib.decompressobj(16 + zlib.MAX_WBITS)
    try:
        raw = stream.decompress(packet, 16 * 1024 * 1024)
    except zlib.error:
        _scan_corrupt_portal_packet(packet, expected_display)
        raise
    if not stream.eof or stream.unused_data:
        _scan_raw_security_text(raw.decode('utf-8', errors='replace'), expected_display)
        _scan_corrupt_portal_packet(packet, expected_display)
        raise ValueError('invalid compressed Portal response')
    try:
        row = raw.decode('utf-8').strip()
    except UnicodeDecodeError:
        _scan_raw_security_text(raw.decode('utf-8', errors='replace'), expected_display)
        raise
    if not row.startswith('Row: 0 result='):
        _scan_raw_security_text(row, expected_display)
        raise ValueError('unsupported Portal response')
    payload = row.partition('result=')[2]
    try:
        value = json.loads(payload)
    except ValueError:
        _scan_raw_security_text(payload, expected_display)
        raise
    return validate_generic_tree_envelope(value, expected_display=expected_display)


async def read_live_display(portal, display, timing):
    """One authenticated request on the SDK's own loopback ADB forward.
    Screen identity, authorization and freshness failures never downgrade.
    """
    import httpx
    from portal_availability import _require_fresh, validate_tree, PortalReadFailure, StaleSnapshot
    port = getattr(portal, 'local_tcp_port', None)
    if type(port) is not int or not 0 < port <= 65535 or type(display) is not int or display <= 0:
        raise PortalReadFailure('/state_full', 'display')
    path = f'http://127.0.0.1:{port}/pa/live-state?display={display}'
    try:
        async with httpx.AsyncClient(trust_env=False, follow_redirects=False) as client:
            response = await portal._tcp_request(client, 'GET', path, timeout=4.6)
    except (httpx.TimeoutException, httpx.TransportError):
        raise TimeoutError('Portal transport') from None
    if response.status_code != 200:
        if response.status_code in (401, 403):
            raise PortalReadFailure('/state_full', 'auth')
        inspect_fast_read_security(response, display)
        if response.status_code == 404:
            phase = 'unsupported'
        elif response.status_code >= 500:
            phase = 'fast_read_error'
        else:
            phase = 'display'
        raise PortalReadFailure('/state_full', phase)
    for key in ('read','json','gzip'):
        value = response.headers.get('x-pa-' + key + '-ms','')
        if value.isdigit() and len(value) <= 6:
            timing[key] = int(value)
    timing['bytes'] = response.num_bytes_downloaded
    try:
        envelope = response.json()
        _require_fresh(envelope)
        if not isinstance(envelope, dict):
            raise ValueError()
        _inspect_layer_security(envelope, display)
        if envelope.get('status') != 'success':
            error = envelope.get('error')
            if str(error or '').lower().startswith('unknown endpoint'):
                raise PortalReadFailure('/state_full', 'unsupported')
            if error in ('live_timeout','live_busy','live_unavailable'):
                timing['failure'] = error
                raise LiveDisplayNotReady(error)
            raise PortalReadFailure('/state_full', 'display')
        tree = envelope['result']
        _require_fresh(tree)
        _check_layer_security(tree, display)
        validate_tree(tree)
        if type(tree.get('pa_display')) is not int or tree.pop('pa_display') != display:
            raise PortalReadFailure('/state_full', 'display')
        stats = tree.pop('pa_timing', {})
        if isinstance(stats, dict):
            for key in ('roots','focus','tree'):
                if type(stats.get(key)) is int and 0 <= stats[key] <= 60_000:
                    timing[key] = stats[key]
        return tree
    except (StaleSnapshot, LiveDisplayNotReady, PortalReadFailure):
        raise
    except (KeyError, TypeError, ValueError):
        inspect_fast_read_security(response, display)
        raise PortalReadFailure('/state_full', 'invalid') from None


def display_driver_class(base):
    """Subclass the Mobilerun Android driver so every gesture targets one display."""
    _base_get_ui_tree = getattr(base, 'get_ui_tree', None)

    class DisplayDriver(base):
        display_id = None
        surface_id = None
        compress_live_tree = False
        supports_live_state = False
        live_timing = None
        live_fallback_reason = None
        live_fallback_used = False
        on_retry = None
        _launch_at = None
        _launch_package = None
        _live_io_bounded = False
        COLD_START_WINDOW_SEC = 15.0
        COLD_START_UNAVAILABLE_DELAYS = (0.4, 0.6, 0.8, 1.0, 1.2, 1.5, 1.8)
        BOUNDED_COLD_START_UNAVAILABLE_DELAYS = (0.35, 0.55, 0.75, 0.95)
        STEADY_UNAVAILABLE_DELAYS = (0.25, 0.45, 0.75)
        BOUNDED_STEADY_UNAVAILABLE_DELAYS = (0.25, 0.45)
        LIVE_BUSY_DELAYS = (0.2, 0.35)

        async def _bounded(self, coro, seconds):
            deadline = asyncio.timeout(seconds)
            try:
                async with deadline:
                    return await coro
            except TimeoutError:
                # Only our own deadline means a dead link; inner read timeouts keep their meaning.
                if deadline.expired():
                    raise DeviceLinkLost() from None
                raise

        async def _probe_portal(self, portal):
            # The upstream probe reads the main screen, which may be locked or mid-transition.
            # This mode reads only the hidden display, so verify Portal version plus accessibility state
            # (the version provider answers even when the accessibility service is off).
            dev = getattr(self, 'device', None) or getattr(portal, 'device', None)
            if dev is not None and getattr(portal, 'prefer_tcp', False):
                try:
                    tcp_probe = await asyncio.wait_for(dev.shell(PORTAL_TCP_PROBE_CMD), 3)
                    if PORTAL_TCP_NO_LISTEN in str(tcp_probe or ''):
                        portal.prefer_tcp = False
                except Exception:
                    pass
            try:
                await portal.connect()
                version = await asyncio.wait_for(portal.get_version(), 10)
                if not re.match(r'\d+\.\d+', str(version)):
                    return False
                if not getattr(portal, 'tcp_available', False):
                    # Avoid AndroidDriver.connect() immediately paying a second 1.4s content query for version.
                    orig_get_version = portal.get_version
                    used = False
                    async def _cached_version_once(*args, **kwargs):
                        nonlocal used
                        if not used:
                            used = True
                            return version
                        return await orig_get_version(*args, **kwargs)
                    portal.get_version = _cached_version_once
            except Exception:
                return False
            if dev is not None:
                try:
                    probe = await asyncio.wait_for(dev.shell(A11Y_PROBE_CMD), 10)
                except Exception:
                    return True
                if parse_a11y_probe(probe) is False:
                    return False
            return True

        async def get_apps(self, include_system=True):
            return await self._bounded(self._get_apps(include_system), READ_DEADLINE)

        async def _get_apps(self, include_system=True):
            await self.ensure_connected()
            apps = await super().get_apps(include_system=include_system)
            if apps:
                return apps
            raw = str(await self.device.shell('content query --uri content://com.mobilerun.portal/packages') or '')
            if 'Accessibility service not available' in raw:
                raise DeviceConnectionError('portal_unavailable', PORTAL_A11Y_MESSAGE)
            err_match = re.search(r'"error"\s*:\s*"([^"]{1,160})"', raw)
            if err_match:
                raise DeviceConnectionError('portal_unavailable', f'手机 Portal 读取已安装应用失败：{err_match.group(1)}。')
            return apps

        async def _setup_portal_keyboard(self):
            # Text goes straight to the hidden display's field; never change the person's keyboard.
            self._portal_keyboard_available = True

        async def set_target_display(self, display_id):
            await self._bounded(self._set_target_display(display_id), INPUT_DEADLINE)

        async def _set_target_display(self, display_id):
            if callable(self.on_retry):
                self.on_retry()
            if display_id is not None:
                info = await self.device.shell('dumpsys package com.mobilerun.portal | grep versionName')
                if not portal_supports_target_display(info):
                    raise DeviceConnectionError('virtual_display_unavailable', '手机上的 Portal 不是支持后台虚拟屏的改版（版本名需以 -pa 结尾），不能在后台运行。手机未执行任何操作。')
                self.supports_live_state = portal_supports_live_state(info)
            else:
                self.supports_live_state = False
            value = int(display_id) if display_id is not None else 0
            await self.device.shell(f'content insert --uri content://com.mobilerun.portal/target_display --bind display_id:i:{value}')
            if callable(self.on_retry):
                self.on_retry()

        async def ensure_on_display(self):
            out = await self._bounded(self.device.shell('dumpsys window | grep mTopFocusedDisplayId'), INPUT_DEADLINE)
            focused = parse_focused_display(out)
            if focused != self.display_id:
                raise DisplayFocusLost(f'手机当前焦点在{"主屏" if focused == 0 else f"显示屏{focused}"}，不在后台虚拟屏，已停止，未读取也未点击。请不要在任务进行中操作手机，结束后重试。')

        async def _input(self, args):
            async def send():
                await self.ensure_connected()
                await self.device.shell(f'input -d {int(self.display_id)} {args}')
            await self._bounded(send(), INPUT_DEADLINE)

        async def tap(self, x, y):
            await self._input(f'tap {int(x)} {int(y)}')

        async def swipe(self, x1, y1, x2, y2, duration_ms=1000):
            await self._input(f'swipe {int(x1)} {int(y1)} {int(x2)} {int(y2)} {int(duration_ms)}')
            await asyncio.sleep(duration_ms / 1000)

        async def press_key_code(self, key_code):
            await self._input(f'keyevent {int(key_code)}')

        async def _resolve_component(self, package, activity=None):
            if not re.fullmatch(r'[A-Za-z0-9_.]+', package): raise ValueError('包名无效')
            component = activity if activity and '/' in activity else None
            if not component:
                resolved = await self.device.shell(f'cmd package resolve-activity --brief {shlex.quote(package)}')
                component = resolved.strip().splitlines()[-1].strip()
            if not re.fullmatch(r'[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+', component): raise RuntimeError('无法解析应用入口')
            return component

        async def _migrate_background_tasks(self, package):
            """Move non-foreground tasks of package onto this virtual display without touching display 0's active foreground."""
            if self.display_id is None or self.display_id <= 0:
                return []
            try:
                stacks = await self.device.shell('am stack list')
            except Exception:
                return []
            moved = []
            for task in package_tasks(stacks, package):
                if task['display_id'] == int(self.display_id):
                    continue
                if task['display_id'] == 0 and task['visible']:
                    # Never yank an app the user is actively viewing on the main screen.
                    continue
                try:
                    await self.device.shell(f"am display move-stack {int(task['task_id'])} {int(self.display_id)}")
                    moved.append(task['task_id'])
                except Exception:
                    pass
            return moved

        async def start_app(self, package, activity=None):
            return await self._bounded(self._start_app(package, activity), INPUT_DEADLINE)

        async def _start_app(self, package, activity=None):
            await self.ensure_connected()
            component = await self._resolve_component(package, activity)
            await self._migrate_background_tasks(package)
            out = await self.device.shell(f'am start --display {int(self.display_id)} -n {shlex.quote(component)}')
            if 'Error' in out: raise RuntimeError('后台虚拟屏启动应用失败')
            self._launch_at = time.monotonic()
            self._launch_package = package
            return out

        async def reattach_app(self, package, *, stage=1):
            """Controlled black-screen recovery on the virtual display without force-stopping or touching display 0."""
            return await self._bounded(self._reattach_app(package, stage=stage), INPUT_DEADLINE)

        async def _reattach_app(self, package, *, stage=1):
            await self.ensure_connected()
            component = await self._resolve_component(package)
            if stage >= 2 and self.display_id is not None and self.display_id > 0:
                # Cycle Activity through onStop->onRestart on the virtual display ONLY to force fresh SurfaceFlinger attachment.
                await self.device.shell(f'input -d {int(self.display_id)} keyevent 3')
                await asyncio.sleep(0.3)
                await self._migrate_background_tasks(package)
                out = await self.device.shell(
                    f'am start --display {int(self.display_id)} --activity-clear-top --activity-single-top -n {shlex.quote(component)}'
                )
                if 'Error' in out:
                    raise RuntimeError('后台虚拟屏重迁应用失败')
                self._launch_at = time.monotonic()
                self._launch_package = package
                return out
            return await self._start_app(package)

        def _in_cold_start(self):
            return self._launch_at is not None and (time.monotonic() - self._launch_at) <= self.COLD_START_WINDOW_SEC

        def _live_retry_delays(self, reason):
            if reason == 'live_busy':
                return self.LIVE_BUSY_DELAYS
            if reason == 'live_unavailable':
                if self._in_cold_start():
                    return self.BOUNDED_COLD_START_UNAVAILABLE_DELAYS if self._live_io_bounded else self.COLD_START_UNAVAILABLE_DELAYS
                return self.BOUNDED_STEADY_UNAVAILABLE_DELAYS if self._live_io_bounded else self.STEADY_UNAVAILABLE_DELAYS
            return ()

        async def screenshot(self, hide_overlay=True):
            return await self._bounded(self._screenshot(), SCREENSHOT_DEADLINE)

        async def _screenshot(self):
            await self.ensure_connected()
            if self.surface_id is None:
                self.surface_id = parse_scrcpy_surface(await self.device.shell('dumpsys SurfaceFlinger --display-id'))
                if self.surface_id is None: raise RuntimeError('找不到后台虚拟屏的截图编号')
            data = await self.device.shell(f'screencap -p -d {int(self.surface_id)}', encoding=None)
            if not data.startswith(b'\x89PNG'): raise RuntimeError('后台虚拟屏截图失败')
            return data

        async def get_ui_tree(self, filter=True):
            return await self._bounded(self._get_ui_tree(filter), READ_DEADLINE)

        async def _read_generic_tree_raw(self, filter, reason='display'):
            import httpx
            from portal_availability import PortalReadFailure, StaleSnapshot
            portal = getattr(self, 'portal', None)
            if getattr(base, 'get_ui_tree', None) is _base_get_ui_tree and portal is not None:
                if getattr(portal, 'tcp_available', False) and isinstance(getattr(portal, 'tcp_base_url', None), str) and callable(getattr(portal, '_tcp_request', None)):
                    async with httpx.AsyncClient(trust_env=False, follow_redirects=False) as client:
                        resp = await portal._tcp_request(client, 'GET', f"{portal.tcp_base_url}/state_full{'' if filter else '?filter=false'}", timeout=10)
                    if resp.status_code in (401, 403):
                        raise PortalReadFailure('/state_full', 'auth')
                    if resp.status_code != 200:
                        inspect_fast_read_security(resp, self.display_id)
                        raise PortalReadFailure('/state_full', 'display')
                    try:
                        raw = resp.json()
                    except ValueError:
                        inspect_fast_read_security(resp, self.display_id)
                        raise PortalReadFailure('/state_full', reason) from None
                    return validate_generic_tree_envelope(raw, expected_display=self.display_id)
                if not getattr(portal, 'tcp_available', False) and hasattr(getattr(self, 'device', None), 'shell'):
                    uri = 'content://com.mobilerun.portal/state_full' + ('' if filter else '?filter=false')
                    row = await self.device.shell(f'content query --uri {shlex.quote(uri)}')
                    try:
                        return decode_portal_tree(zlib.compress((row if isinstance(row, str) else '').encode(), wbits=31), expected_display=self.display_id)
                    except (StaleSnapshot, PortalReadFailure):
                        raise
                    except ValueError:
                        raise PortalReadFailure('/state_full', reason) from None
            return await super().get_ui_tree(filter=filter)

        async def _fallback_generic_ui_tree(self, filter, reason):
            from portal_availability import PortalReadFailure, StaleSnapshot
            if not consume_live_fallback_budget():
                raise PortalReadFailure('/state_full', reason)
            self.live_fallback_used = True
            try:
                async with asyncio.timeout(min(FALLBACK_READ_DEADLINE, READ_DEADLINE)):
                    raw = await self._read_generic_tree_raw(filter, reason)
                return validate_generic_tree_envelope(raw, expected_display=self.display_id)
            except (StaleSnapshot, DeviceConnectionError, TimeoutError):
                raise
            except Exception:
                raise PortalReadFailure('/state_full', reason) from None

        async def _get_ui_tree(self, filter):
            # Patched Portal reads only the target display; the package check upstream still applies.
            await self.ensure_connected()
            self.live_timing = None
            self.live_fallback_reason = None
            self.live_fallback_used = False
            if (self.compress_live_tree and self.supports_live_state and not filter and self.display_id
                    and getattr(getattr(self, 'portal', None), 'tcp_available', False)):
                from portal_availability import PortalReadFailure
                attempt = 0
                delays = None
                while True:
                    self.live_timing = {}
                    try:
                        tree = await read_live_display(self.portal, self.display_id, self.live_timing)
                        if attempt:
                            self.live_timing['retries'] = attempt
                        self._launch_at = None
                        return tree
                    except LiveDisplayNotReady as exc:
                        if delays is None:
                            delays = self._live_retry_delays(exc.reason)
                        if attempt >= len(delays):
                            if attempt:
                                self.live_timing['retries'] = attempt
                            raise
                        if callable(self.on_retry):
                            self.on_retry()
                        await asyncio.sleep(delays[attempt])
                        attempt += 1
                    except PortalReadFailure as exc:
                        if exc.phase not in ('invalid', 'unsupported', 'fast_read_error'):
                            raise
                        reason = exc.phase if exc.phase.startswith('fast_read_') else f'fast_read_{exc.phase}'
                        self.live_fallback_reason = reason
                        self.live_timing['fallback'] = reason
                        print(f'PA_PROGRESS 极速读屏不可用（{reason}），已回退通用读屏通道一次', file=sys.stderr, flush=True)
                        if exc.phase == 'unsupported':
                            self.supports_live_state = False
                        return await self._fallback_generic_ui_tree(filter, reason)
            # Between activities (or right after launch) the hidden display briefly has no app window.
            for attempt in range(8):
                # Keep the original target display, Portal and filter. Only change
                # transport encoding for interactive wireless ADB. No disk cache.
                if self.compress_live_tree and self.display_id is not None:
                    from portal_availability import PortalReadFailure, StaleSnapshot
                    uri = 'content://com.mobilerun.portal/state_full' + ('' if filter else '?filter=false')
                    packet = await self.device.shell(f'content query --uri {shlex.quote(uri)} | gzip -1', encoding=None)
                    try:
                        return decode_portal_tree(packet, expected_display=self.display_id)
                    except (StaleSnapshot, PortalReadFailure):
                        raise
                    except (ValueError, zlib.error, TypeError):
                        self.compress_live_tree = False  # SDK fallback remains within this read's budget.
                        self.live_fallback_reason = 'gzip_decode_error'
                        print(f'PA_PROGRESS 压缩读屏载荷异常（{self.live_fallback_reason}），已回退通用读屏通道', file=sys.stderr, flush=True)
                tree = await self._read_generic_tree_raw(filter)
                _inspect_layer_security(tree, self.display_id)
                if isinstance(tree, dict) and isinstance(tree.get('a11y_tree'), dict) and (tree.get('phone_state') or {}).get('packageName'): break
                await asyncio.sleep(0.6)
            # Patched Portal leaves activityName empty in target mode; a name means it read the focused screen.
            # Wrong-screen reads are no longer a stop (cross-app allowed).
            return tree

    return DisplayDriver


from portal_virtual_display import PortalManagedVirtualDisplay, PortalVirtualDisplayError  # noqa: E402,F401
