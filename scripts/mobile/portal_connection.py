"""Authenticated direct transport to the configured Android Portal."""
import asyncio
import json
import os
from pathlib import Path
import sys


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
