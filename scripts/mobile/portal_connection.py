"""Authenticated direct transport to the configured Android Portal."""
import asyncio
import json
import os
from pathlib import Path
import sys


LOOPBACK = ('localhost', '127.0.0.1', '::1')


def bypass_proxy_for_loopback(extra_hosts=()):
    """Keep adb-forwarded and LAN Portal calls off the system proxy.

    Without proxy env vars (a launchd service has none), httpx falls back to the macOS system
    proxy for every host, localhost included, and the proxy answers 502. Pin the system proxy
    into the environment so other hosts still use it, and exempt loopback plus any explicit hosts.
    """
    from urllib.request import getproxies
    if not {name.lower() for name in os.environ} & {'http_proxy', 'https_proxy', 'all_proxy'}:
        for scheme, url in getproxies().items():
            if scheme in ('http', 'https'):
                os.environ[f'{scheme}_proxy'] = url
    current = os.environ.get('no_proxy') or os.environ.get('NO_PROXY') or ''
    hosts = [host.strip() for host in current.split(',') if host.strip()]
    for host in (*LOOPBACK, *(extra_hosts or ())):
        cleaned = str(host or '').strip()
        if cleaned and cleaned not in hosts:
            hosts.append(cleaned)
    os.environ['no_proxy'] = os.environ['NO_PROXY'] = ','.join(hosts)


def portal_driver(device, token=None, *, token_file=None, timeout=20):
    import httpx
    from mobilerun_core_local.driver.android.http import AndroidPortalHttpDriver

    token = token or os.environ.get('MOBILERUN_DEVICE_TOKEN')
    if not token and token_file:
        token = Path(token_file).read_text().strip()
    if not token:
        raise RuntimeError('无线 Portal 缺少令牌，请配置 mobile.tokenFile')

    # An explicit transport bypasses HTTPX proxy discovery for this driver alone.
    return AndroidPortalHttpDriver(device, token, timeout=timeout, transport=httpx.AsyncHTTPTransport())


SLOW_LINK_READ_SEC = 60


def tolerate_slow_link(driver):
    """Allow long pauses mid-response once connected.

    A Tailscale DERP relay can drop to ~10 KB/s and stall for 20 s+ while a
    screenshot (~0.4 MB) is still streaming. Connect stays short so an offline
    phone is still detected quickly.
    """
    import httpx
    client = getattr(driver, '_client', None)
    if isinstance(client, httpx.AsyncClient):
        t = client.timeout
        client.timeout = httpx.Timeout(t.connect, read=max(t.read or 0, SLOW_LINK_READ_SEC), write=t.write, pool=t.pool)


async def connect_read_only(driver):
    # Skip Android's optional deep-link POST probes. Nearby only needs the base API.
    from mobilerun_core_local.driver.portal_http import PortalHttpDriver
    await PortalHttpDriver.connect(driver)


async def check_connection(config):
    driver = portal_driver(config['device'], token_file=config.get('tokenFile'))
    # The SDK accepts an owned transport but exposes no public driver close method.
    async with driver.transport:
        # Use the same authenticated /version handshake as tasks. Android's later
        # optional capability probes have independent timeouts and do not measure reachability.
        await connect_read_only(driver)


async def inspect_connection(config):
    """Read-only HTTP Portal health probe without ADB (accessibility, pa5 shell, optional package list)."""
    timeout = float(config.get('timeout') or 8)
    driver = portal_driver(config['device'], token_file=config.get('tokenFile'), timeout=timeout)
    async with driver.transport:
        await connect_read_only(driver)
        out = {'portal': 'ok'}
        try:
            resp = await driver._http.get('/state', timeout=min(timeout, 6.0))
            if resp.status_code == 200:
                payload = resp.json()
                if isinstance(payload, dict) and payload.get('status') == 'success':
                    out['accessibility'] = 'on'
                elif isinstance(payload, dict) and payload.get('status') == 'error':
                    err = str(payload.get('error') or payload.get('message') or '').lower()
                    if 'accessibility' in err:
                        out['accessibility'] = 'off'
        except Exception:
            pass
        try:
            resp = await driver._http.get('/pa/shell/status', timeout=min(timeout, 5.0))
            if resp.status_code == 200:
                payload = resp.json()
                if isinstance(payload, dict) and payload.get('status') == 'success' and isinstance(payload.get('result'), dict):
                    shell = payload['result']
                    caps = shell.get('capabilities') if isinstance(shell.get('capabilities'), list) else []
                    if shell.get('running') is True and 'virtual_display' in caps:
                        out['portalVirtualDisplay'] = 'ok'
                    else:
                        out['portalVirtualDisplay'] = 'unavailable'
                        if shell.get('paired') is False:
                            out['portalVirtualDisplayReason'] = 'pairing_required'
                        elif shell.get('running') is not True:
                            out['portalVirtualDisplayReason'] = 'shell_not_running'
                        else:
                            out['portalVirtualDisplayReason'] = 'capability_missing'
        except Exception:
            pass
        if config.get('includeApps') is True:
            try:
                apps = await driver.get_apps(include_system=True)
                pkgs = sorted({str(a.get('package')) for a in apps if isinstance(a, dict) and a.get('package')})
                if pkgs:
                    out['packages'] = pkgs
            except Exception:
                pass
        return out


async def capture_portal_screenshot(config):
    """Capture a read-only screenshot over HTTP Portal without ADB (prefers active pa5 virtual display)."""
    hold = config.get('holdFile')
    control = config.get('controlFile')
    if hold and Path(hold).exists():
        raise PermissionError('private_hold')
    if control and Path(control).exists():
        try:
            if json.loads(Path(control).read_text(encoding='utf-8')).get('paused') is True:
                raise PermissionError('control_paused')
        except PermissionError:
            raise
        except Exception:
            pass
    timeout = float(config.get('timeout') or 8)
    driver = portal_driver(config['device'], token_file=config.get('tokenFile'), timeout=timeout)
    async with driver.transport:
        await connect_read_only(driver)
        try:
            vd_resp = await driver._http.get('/pa/virtual-display/status', timeout=min(timeout, 4.0))
            if vd_resp.status_code == 200:
                vd_json = vd_resp.json()
                res = vd_json.get('result') if isinstance(vd_json, dict) and vd_json.get('status') == 'success' else None
                if isinstance(res, dict) and res.get('active') is True:
                    shot = await driver._http.get('/pa/virtual-display/screenshot', timeout=timeout)
                    if shot.status_code == 200 and shot.content.startswith(b'\x89PNG'):
                        return 'virtual_active', 'virtual_display', shot.content
        except Exception:
            pass
        screen_state = 'unknown'
        try:
            ds_resp = await driver._http.get('/device_status', timeout=min(timeout, 4.0))
            if ds_resp.status_code == 200:
                ds_json = ds_resp.json()
                res = ds_json.get('result') if isinstance(ds_json, dict) and ds_json.get('status') == 'success' else None
                if isinstance(res, dict) and type(res.get('interactive')) is bool and type(res.get('keyguardLocked')) is bool:
                    if not res['interactive']:
                        if config.get('allowScreenOff') is True:
                            return 'screen_off', 'none', b''
                        screen_state = 'screen_off'
                    elif res['keyguardLocked']:
                        screen_state = 'locked'
                    else:
                        screen_state = 'unlocked'
        except Exception:
            pass
        png = await driver.screenshot(hide_overlay=True)
        if not png or not png.startswith(b'\x89PNG'):
            raise RuntimeError('invalid_png')
        return screen_state, 'main_display', png


async def wake_portal_screen(config):
    """Wake or inspect active virtual display over HTTP Portal without ADB."""
    timeout = float(config.get('timeout') or 8)
    driver = portal_driver(config['device'], token_file=config.get('tokenFile'), timeout=timeout)
    async with driver.transport:
        await connect_read_only(driver)
        try:
            vd_resp = await driver._http.get('/pa/virtual-display/status', timeout=min(timeout, 4.0))
            if vd_resp.status_code == 200:
                vd_json = vd_resp.json()
                res = vd_json.get('result') if isinstance(vd_json, dict) and vd_json.get('status') == 'success' else None
                if isinstance(res, dict) and res.get('active') is True:
                    return {
                        'awakeRequested': True,
                        'virtualDisplay': True,
                        'message': '后台虚拟屏运行中，无需点亮主屏',
                    }
        except Exception:
            pass
        try:
            resp = await driver._http.post('/keyboard/key', json={'key_code': 224}, timeout=min(timeout, 5.0))
            if resp.status_code == 200:
                payload = None
                try:
                    payload = resp.json()
                except Exception:
                    payload = None
                if not isinstance(payload, dict) or payload.get('status') != 'error':
                    return {
                        'awakeRequested': True,
                        'virtualDisplay': False,
                        'message': '已通过 Portal 发送唤醒指令',
                    }
        except Exception:
            pass
        return {
            'awakeRequested': False,
            'virtualDisplay': False,
            'message': '当前无活跃虚拟屏，免 ADB 模式无法强制点亮熄屏主屏；直接发起手机任务即可自动使用后台虚拟屏',
        }


if __name__ == '__main__':
    try:
        cfg = json.load(sys.stdin)
        if cfg.get('screenshot') is True:
            import base64
            state, source, png = asyncio.run(capture_portal_screenshot(cfg))
            if cfg.get('format') == 'raw':
                if not png:
                    sys.exit(1)
                sys.stdout.buffer.write(png)
            else:
                payload = {'screenState': state, 'source': source}
                if png:
                    payload['pngBase64'] = base64.b64encode(png).decode('ascii')
                print(json.dumps(payload, ensure_ascii=False))
        elif cfg.get('wake') is True:
            print(json.dumps(asyncio.run(wake_portal_screen(cfg)), ensure_ascii=False))
        elif cfg.get('inspect') is True:
            print(json.dumps(asyncio.run(inspect_connection(cfg)), ensure_ascii=False))
        else:
            asyncio.run(check_connection(cfg))
    except Exception as exc:
        while exc.__cause__ is not None:
            exc = exc.__cause__
        print(type(exc).__name__)
        sys.exit(1)
