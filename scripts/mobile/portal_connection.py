"""Authenticated direct transport to the configured Android Portal."""
import asyncio
import json
import os
from pathlib import Path
import sys


LOOPBACK = ('localhost', '127.0.0.1', '::1')


def bypass_proxy_for_loopback():
    """Keep adb-forwarded Portal calls (http://localhost:<port>) off the system proxy.

    Without proxy env vars (a launchd service has none), httpx falls back to the macOS system
    proxy for every host, localhost included, and the proxy answers 502. Pin the system proxy
    into the environment so other hosts still use it, and exempt loopback.
    """
    from urllib.request import getproxies
    if not {name.lower() for name in os.environ} & {'http_proxy', 'https_proxy', 'all_proxy'}:
        for scheme, url in getproxies().items():
            if scheme in ('http', 'https'):
                os.environ[f'{scheme}_proxy'] = url
    current = os.environ.get('no_proxy') or os.environ.get('NO_PROXY') or ''
    hosts = [host.strip() for host in current.split(',') if host.strip()]
    hosts += [host for host in LOOPBACK if host not in hosts]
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


if __name__ == '__main__':
    try:
        asyncio.run(check_connection(json.load(sys.stdin)))
    except Exception as exc:
        while exc.__cause__ is not None:
            exc = exc.__cause__
        print(type(exc).__name__)
        sys.exit(1)
