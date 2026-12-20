"""Choose only explicitly configured transports for one physical phone."""
import asyncio
import re
import sys

from mobile_trace import DeviceConnectionError

USB_ID = re.compile(r'[a-zA-Z0-9]{4,64}')
NETWORK_ID = re.compile(r'[a-zA-Z0-9][a-zA-Z0-9._-]*:[0-9]{1,5}')


async def _adb(*args, timeout):
    try:
        proc = await asyncio.create_subprocess_exec(
            'adb', *args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
            stdin=asyncio.subprocess.DEVNULL)
    except OSError:
        return ''
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout)
    except (asyncio.TimeoutError, asyncio.CancelledError) as exc:
        if proc.returncode is None:
            proc.kill()
        await proc.wait()
        if isinstance(exc, asyncio.CancelledError):
            raise
        return ''
    return out.decode(errors='replace').strip() if proc.returncode == 0 else ''


async def _matches(address, expected, timeout):
    serial = await _adb('-s', address, 'shell', 'getprop', 'ro.serialno', timeout=timeout)
    if serial and serial != expected:
        raise DeviceConnectionError('device_offline', '连接到的手机序列号与配置不一致，已停止，未操作手机。')
    return serial == expected


async def choose_adb(usb, network=None, *, redial=True, reconnect=False):
    """Return a verified USB/ADB target or None to use authenticated HTTP Portal.

    A successful shell round trip is required. A stale adb server entry can
    still show 'device' after sleep. Only the task holding the device lock
    may drop a stale network transport.
    """
    if not isinstance(usb, str) or not USB_ID.fullmatch(usb):
        raise ValueError('mobile.usbSerial 必须是指定手机的 USB 序列号')
    if await _matches(usb, usb, 1.5):
        return usb
    if not network:
        return None
    if not isinstance(network, str) or not NETWORK_ID.fullmatch(network) or not 0 < int(network.split(':')[-1]) <= 65535:
        raise ValueError('mobile.adbSerial 必须是网络 ADB 地址')
    if not reconnect and await _matches(network, usb, 2.5):
        return network
    if not redial:
        return None
    await _adb('disconnect', network, timeout=2)
    await _adb('connect', network, timeout=4)
    return network if await _matches(network, usb, 3) else None


async def inspect_link(usb, network, portal, token_file):
    # The workbench can check a link while a task owns the phone. Never
    # disconnect another process, change a display or capture a screen here.
    target = await choose_adb(usb, network, redial=False)
    if target:
        return 'usb' if target == usb else 'network_adb'
    if not portal:
        return 'no_adb'
    from portal_connection import check_connection
    try:
        await asyncio.wait_for(check_connection({'device': portal, 'tokenFile': token_file or None}), 3)
        return 'portal'
    except Exception:
        return 'offline'


if __name__ == '__main__':
    try:
        print(asyncio.run(inspect_link(*sys.argv[1:])))
    except DeviceConnectionError:
        print('mismatch')
