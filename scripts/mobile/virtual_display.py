"""Run the target app on a hidden display of the same phone, so the person can keep using the main screen.

A headless scrcpy keeps the display alive (it records to /dev/null; nothing is shown on the Mac).
Every gesture names the display explicitly. Before each read and each gesture we require that the
phone's focused display is the hidden one: Portal reads the focused window, so if focus moved to the
main screen, a read could expose the person's own app and a tap could land there. Fail closed.
"""
import asyncio
import re
import shlex
import time
from pathlib import Path

from mobile_trace import DeviceConnectionError

NEW_DISPLAY = re.compile(r'New display: \S+ \(id=(\d+)\)')


class DisplayFocusLost(RuntimeError):
    """Focus is not on the hidden display; nothing was read or tapped."""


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


class VirtualDisplay:
    def __init__(self, serial, log_path, size='1220x2712/440', scrcpy='scrcpy'):
        self.serial, self.log_path, self.size, self.scrcpy = serial, Path(log_path), size, scrcpy
        self.proc = None
        self.display_id = None

    async def open(self, timeout=20):
        log = self.log_path.open('w')
        self.proc = await asyncio.create_subprocess_exec(
            self.scrcpy, '-s', self.serial, f'--new-display={self.size}', '--no-audio', '--no-window',
            '--no-control', '--record=/dev/null', '--record-format=mkv', '--max-fps=2', '--video-bit-rate=200K',
            stdout=log, stderr=log, stdin=asyncio.subprocess.DEVNULL)
        log.close()
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.display_id = parse_new_display(self.log_path.read_text(errors='replace'))
            if self.display_id is not None: return self.display_id
            if self.proc.returncode is not None: break
            await asyncio.sleep(0.3)
        await self.close()
        raise DeviceConnectionError('virtual_display_unavailable', '无法在手机上创建后台虚拟屏（scrcpy 没有返回显示编号）。手机未执行任何操作。')

    async def close(self):
        if self.proc and self.proc.returncode is None:
            self.proc.terminate()
            try: await asyncio.wait_for(self.proc.wait(), 5)
            except asyncio.TimeoutError:
                self.proc.kill(); await self.proc.wait()


def display_driver_class(base):
    """Subclass the Mobilerun Android driver so every gesture targets one display."""
    class DisplayDriver(base):
        display_id = None
        surface_id = None

        async def ensure_on_display(self):
            out = await self.device.shell('dumpsys window | grep mTopFocusedDisplayId')
            focused = parse_focused_display(out)
            if focused != self.display_id:
                raise DisplayFocusLost(f'手机当前焦点在{"主屏" if focused == 0 else f"显示屏{focused}"}，不在后台虚拟屏，已停止，未读取也未点击。请不要在任务进行中操作手机，结束后重试。')

        async def _input(self, args):
            await self.ensure_connected()
            await self.ensure_on_display()
            await self.device.shell(f'input -d {int(self.display_id)} {args}')

        async def tap(self, x, y):
            await self._input(f'tap {int(x)} {int(y)}')

        async def swipe(self, x1, y1, x2, y2, duration_ms=1000):
            await self._input(f'swipe {int(x1)} {int(y1)} {int(x2)} {int(y2)} {int(duration_ms)}')
            await asyncio.sleep(duration_ms / 1000)

        async def press_key_code(self, key_code):
            await self._input(f'keyevent {int(key_code)}')

        async def start_app(self, package, activity=None):
            await self.ensure_connected()
            if not re.fullmatch(r'[A-Za-z0-9_.]+', package): raise ValueError('包名无效')
            component = activity if activity and '/' in activity else None
            if not component:
                resolved = await self.device.shell(f'cmd package resolve-activity --brief {shlex.quote(package)}')
                component = resolved.strip().splitlines()[-1].strip()
            if not re.fullmatch(r'[A-Za-z0-9_.]+/[A-Za-z0-9_.$]+', component): raise RuntimeError('无法解析应用入口')
            out = await self.device.shell(f'am start --display {int(self.display_id)} -n {shlex.quote(component)}')
            if 'Error' in out: raise RuntimeError('后台虚拟屏启动应用失败')
            return out

        async def screenshot(self, hide_overlay=True):
            await self.ensure_connected()
            if self.surface_id is None:
                self.surface_id = parse_scrcpy_surface(await self.device.shell('dumpsys SurfaceFlinger --display-id'))
                if self.surface_id is None: raise RuntimeError('找不到后台虚拟屏的截图编号')
            data = await self.device.shell(f'screencap -p -d {int(self.surface_id)}', encoding=None)
            if not data.startswith(b'\x89PNG'): raise RuntimeError('后台虚拟屏截图失败')
            return data

        async def get_ui_tree(self, filter=True):
            await self.ensure_connected()
            await self.ensure_on_display()
            tree = await super().get_ui_tree(filter=filter)
            # Focus may move during the read; never pass on a tree that could be the main screen.
            await self.ensure_on_display()
            return tree

    return DisplayDriver
