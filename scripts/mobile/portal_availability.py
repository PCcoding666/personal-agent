"""Read-only wireless screen and foreground checks.

The JSON-stdin probe reports ready only on a readable target app. With
allowLaunch=true a readable, unlocked foreign app produces unlocked instead:
the read-only worker may launch its fixed target and must verify it before use.
The probe itself never launches, unlocks, or interacts with an app.
"""
import asyncio
from contextlib import nullcontext
from contextvars import ContextVar
import json
import re
import sys
from uuid import uuid4

import httpx

from mobile_trace import DeviceConnectionError, ScreenUnlockWait
from portal_connection import connect_read_only, portal_driver


class WrongApp(RuntimeError):
    def __init__(self):
        super().__init__('当前界面不属于目标应用，已停止操作。')


class SystemCovered(WrongApp):
    """The notification shade, control center or lock screen is above the target app."""


class PortalReadFailure(DeviceConnectionError):
    def __init__(self, route, phase, retryable=False, *, read_timeout=False):
        if read_timeout:
            message = f'无线 Portal 读取 {route} 时等待手机响应超时。请检查手机是否允许 Portal 在后台运行。'
        elif phase == 'stale':
            message = '读取手机界面一直超时，Portal 只返回了旧画面，已停止操作。目标应用可能卡住了，可以稍后重试。'
        else:
            message = f'无线 Portal 读取 {route} 失败（{phase}）。请检查手机 Portal 的版本和运行状态。'
        super().__init__('portal_unavailable', message)
        self.retryable = retryable
        self.phase = phase


_SYSTEM_WINDOWS = {'android', 'com.android.systemui', 'com.android.keyguard', 'com.miui.keyguard'}
_TIMING = re.compile(r'\s*(queue|headers|handler)\s*;\s*dur=(\d{1,5})\s*')


def _server_timing(header):
    timing = {}
    for metric in header.split(','):
        match = _TIMING.fullmatch(metric)
        if match and int(match[2]) <= 60000:
            timing[match[1]] = int(match[2])
    return timing


class StaleSnapshot(ValueError):
    pass


# ~30 s: reads of a heavy page (携程 flight list, 腾讯视频 rankings) took 5–12 s and then came back (2026-11-29).
ADB_STALE_READS = 10


class TransitionalTree(ValueError):
    """A well-formed tree caught mid app switch (launch, unlock, splash)."""


def _require_fresh(value):
    if isinstance(value, dict) and (value.get('degraded') is True or 'snapshotAgeMs' in value):
        raise StaleSnapshot()


def wireless_driver(driver):
    from mobilerun_core_local.driver.android.http import AndroidPortalHttpDriver
    return isinstance(driver, AndroidPortalHttpDriver)


def validate_tree(data):
    if not isinstance(data, dict) or not all(isinstance(data.get(k), dict) for k in ('a11y_tree', 'phone_state', 'device_context')):
        raise ValueError('Portal 界面数据格式无效')
    bounds = data['device_context'].get('screen_bounds')
    if not isinstance(bounds, dict) or not data['phone_state'].get('packageName') or not all(
            type(bounds.get(k)) in (float, int) and bounds[k] > 0 for k in ('width', 'height')):
        raise ValueError('Portal 缺少前台应用或屏幕尺寸')


def validate_visible_tree(data):
    # Android reads the foreground package and accessibility root separately.
    root = data['a11y_tree']
    if root.get('packageName') and root['packageName'] != data['phone_state']['packageName']:
        raise TransitionalTree('Portal 前台应用与界面根节点不一致')
    pending = [(root, True)]
    readable = False
    while pending:
        node, parent_visible = pending.pop()
        if not isinstance(node, dict):
            raise ValueError('Portal 界面包含无效节点')
        visible = parent_visible and all(node.get(key) is not False for key in
                                         ('isVisibleToUser', 'visibleToUser', 'visible'))
        visible = visible and node.get('hidden') is not True and node.get('offscreen') is not True
        children = node.get('children', [])
        if not isinstance(children, list):
            raise ValueError('Portal 界面子节点格式无效')
        if visible and isinstance(node.get('className'), str) and node['className'].strip():
            readable = True
        pending.extend((child, visible) for child in children)
    if not readable:
        raise TransitionalTree('Portal 没有返回可见的界面节点')


def _decode(route, envelope, require_content):
    if route == '/device_status':
        if not isinstance(envelope, dict) or envelope.get('status') != 'success':
            raise ValueError()
        result = envelope.get('result')
        if not isinstance(result, dict) or not all(type(result.get(k)) is bool for k in ('interactive', 'keyguardLocked')):
            raise ValueError()
        return 'screen_off' if not result['interactive'] else 'locked' if result['keyguardLocked'] else 'unlocked'
    # SDK /state_full accepts either the direct tree or a Portal result envelope.
    from mobilerun_core_local.driver.portal_http import PortalHttpDriver
    _require_fresh(envelope)
    if isinstance(envelope,dict) and envelope.get('status') == 'error' and re.fullmatch(
            r'accessibility read unavailable and no cached snapshot exists \(degraded; reason=a11y_(?:timeout|saturated)\)',
            str(envelope.get('error',''))):
        raise StaleSnapshot()
    data = PortalHttpDriver._unwrap_json(envelope)
    _require_fresh(data)
    validate_tree(data)
    if require_content:
        validate_visible_tree(data)
    return data


async def _read_once(driver, route, trace, *, filtered=True, require_content=False, artifacts=()):
    operation = 'check_lock' if route == '/device_status' else 'get_state'
    request_id = str(uuid4())
    with trace.span('observe', operation, portal_path=route, request_id=request_id) if trace else nullcontext() as span:
        phase, retryable = 'connect', False
        try:
            # Called only on the connected driver's authenticated direct client.
            params = {'filter': 'false'} if route == '/state_full' and not filtered else None
            response = await driver._http.get(route, params=params, headers={'X-Request-ID':request_id})
            phase = 'response'
            echoed = response.headers.get('X-Request-ID')
            if echoed is not None and echoed != request_id:
                raise ValueError()
            if span:
                timing = _server_timing(response.headers.get('Server-Timing', ''))
                if timing:
                    span.row['portalTimingMs'] = timing
            retryable = response.status_code in (408, 502, 503, 504)
            response.raise_for_status()
            phase = 'decode'
            envelope = response.json()
            phase = 'validate'
            return _decode(route, envelope, require_content)
        except Exception as exc:
            if isinstance(exc, (StaleSnapshot, TransitionalTree)):
                retryable = True
            elif isinstance(exc, (httpx.ConnectTimeout, httpx.ConnectError, httpx.PoolTimeout)):
                phase, retryable = 'connect', True
            elif isinstance(exc, (httpx.ReadTimeout, httpx.ReadError, httpx.RemoteProtocolError)):
                phase, retryable = 'read', True
            if span:
                span.row['errorPhase'] = phase
                # Validator messages are fixed strings and never carry screen content.
                if phase == 'validate' and type(exc) in (ValueError, TransitionalTree) and str(exc):
                    span.row['errorDetail'] = str(exc)
                span.finish('error', 'portal_unavailable', artifacts)
            raise PortalReadFailure(route, phase, retryable, read_timeout=isinstance(exc, httpx.ReadTimeout)) from None


async def _get(driver, route, trace, *, recheck=None, **kwargs):
    for attempt in (1, 2):
        try:
            return await _read_once(driver, route, trace, **kwargs)
        except PortalReadFailure as exc:
            if not exc.retryable:
                raise
            if recheck:
                await recheck()
            if attempt == 2:
                raise
            await asyncio.sleep(0.3)


async def screen_lock_state(driver, trace=None, artifacts=()):
    if wireless_driver(driver):
        return await _get(driver, '/device_status', trace, artifacts=artifacts)
    dev = getattr(driver, 'device', None)
    if dev is None or not hasattr(dev, 'shell'):
        return None
    try:
        power = str(await asyncio.wait_for(dev.shell('dumpsys power'), 5))
        window = str(await asyncio.wait_for(dev.shell('dumpsys window'), 5))
    except Exception:
        return None
    if re.search(r'mWakefulness=(Asleep|Dozing)', power):
        return 'screen_off'
    if re.search(r'(isKeyguardShowing|mKeyguardShowing|mShowingLockscreen|mDreamingLockscreen)=true', window):
        return 'locked'
    if 'mWakefulness=Awake' in power and re.search(r'(isKeyguardShowing|mKeyguardShowing|mShowingLockscreen|mDreamingLockscreen)=false', window):
        return 'unlocked'
    return None


async def require_unlocked(driver, trace, allow_unlock_wait=False, before_launch=False, artifacts=()):
    state = await screen_lock_state(driver, trace, artifacts)
    if state in ('locked', 'screen_off'):
        if allow_unlock_wait and wireless_driver(driver):
            raise ScreenUnlockWait(before_launch)
        message = '手机已熄屏或锁屏，请点亮并解锁手机后重新发起任务。'
        if before_launch:
            message += '手机未执行任何操作。'
        raise DeviceConnectionError('screen_locked', message)


def _previous_evidence(trace):
    if trace and not (trace.root / 'private-evidence').exists():
        for row in reversed(trace.rows):
            if row.get('artifacts'):
                return row['artifacts']
    return ()


def install_guarded_http_reader(driver, trace):
    """Put validated HTTP reads below the privacy and observation wrappers."""
    if not wireless_driver(driver):
        return
    if isinstance(getattr(driver, '_pa_read_options', None), ContextVar):
        return
    options = ContextVar('portal_read_options', default=None)

    async def get_ui_tree(filter=True):
        scoped = options.get()
        if scoped is None:
            async def check():
                await require_unlocked(driver, trace)
            await check()
            data = await _get(driver, '/state_full', trace, filtered=filter, recheck=check)
            await check()
            return data
        check, require_content, artifacts = scoped
        return await _get(driver, '/state_full', trace, filtered=filter, require_content=require_content,
                          recheck=check, artifacts=artifacts)

    driver.get_ui_tree = get_ui_tree
    driver._pa_read_options = options


async def read_ui(driver, trace, expected_package=None, allow_unlock_wait=False, stale_reads=None, **kwargs):
    """Return a validated tree; retry transient wireless GETs once, never gestures."""
    if wireless_driver(driver):
        artifacts = _previous_evidence(trace) if allow_unlock_wait else ()
        async def check():
            await require_unlocked(driver, trace, allow_unlock_wait, artifacts=artifacts)
        await check()
        options = getattr(driver, '_pa_read_options', None)
        if isinstance(options, ContextVar):
            token = options.set((check, allow_unlock_wait, artifacts))
            try:
                data = await driver.get_ui_tree(**kwargs)
            finally:
                options.reset(token)
            validate_tree(data)
            if allow_unlock_wait:
                validate_visible_tree(data)
        else:
            data = await _get(driver, '/state_full', trace, filtered=kwargs.get('filter', True),
                              require_content=allow_unlock_wait, recheck=check, artifacts=artifacts)
        await check()  # The screen may have locked during tree collection.
    else:
        transitional = 0
        reads = stale_reads or ADB_STALE_READS
        for attempt in range(1, reads + 1):
            data = await driver.get_ui_tree(**kwargs)
            try:
                # The Portal bounds each read to 2 s and otherwise serves its last snapshot, which can
                # be a minute (or a run) old. The read keeps going and refreshes the cache: ask again.
                _require_fresh(data)
            except StaleSnapshot:
                if attempt == reads:
                    # Already retried here; the app has stopped answering accessibility reads.
                    failure = PortalReadFailure('/state_full', 'stale')
                    # The old snapshot's screen size and app, for a screenshot-only step; never its elements.
                    failure.snapshot = data if isinstance(data, dict) else None
                    raise failure from None
                await asyncio.sleep(1)
                continue
            validate_tree(data)
            try:
                if allow_unlock_wait:
                    validate_visible_tree(data)
                break
            except TransitionalTree:
                transitional += 1
                if transitional == 2 or attempt == reads:
                    raise
                await asyncio.sleep(0.5)
        # A hidden display keeps running behind the lock screen; only the main screen needs unlocking.
        hidden = getattr(driver, 'display_id', None) is not None
        if expected_package and data['phone_state']['packageName'] != expected_package and not hidden:
            await require_unlocked(driver, trace)
    app = data['phone_state']['packageName']
    if expected_package and app != expected_package:
        raise SystemCovered() if app in _SYSTEM_WINDOWS else WrongApp()
    return data


async def probe(driver, package, *, allow_launch=False):
    if not isinstance(package, str) or not re.fullmatch(r'[a-zA-Z][\w]*(?:\.[\w]+)+', package):
        return 'unavailable'
    try:
        data = await read_ui(driver, None, allow_unlock_wait=True)
    except ScreenUnlockWait:
        return 'locked'
    except (DeviceConnectionError, ValueError):
        return 'unavailable'
    app = data['phone_state']['packageName']
    if not isinstance(app, str) or app in _SYSTEM_WINDOWS or not re.fullmatch(r'[a-zA-Z][\w]*(?:\.[\w]+)+', app):
        return 'unavailable'
    if app == package:
        return 'ready'
    return 'unlocked' if allow_launch is True else 'wrong_app'


async def check_availability(config):
    driver = portal_driver(config['device'], token_file=config.get('tokenFile'), timeout=3)
    async with driver.transport:
        # The base handshake is GET only. Android's optional capability probes use POST.
        await connect_read_only(driver)
        return await probe(driver, config['package'], allow_launch=config.get('allowLaunch') is True)


if __name__ == '__main__':
    try:
        status = asyncio.run(check_availability(json.load(sys.stdin)))
    except Exception:
        status = 'unavailable'
    print(json.dumps({'status': status}))
