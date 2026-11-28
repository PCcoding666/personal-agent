"""Mac sleep awareness for phone runs.

The PA service and every phone connection live on this Mac. When it sleeps (lid closed on
battery, or idle sleep) network adb is dropped half-open and the run stalls; observed
2026-11-23 09:42. A run keeps the Mac from idle-sleeping and names a sleep when it fails.
"""
import os
import re
import shutil
import subprocess

SLEPT = 'Mac 在任务进行中睡眠了（合盖或省电），和手机的连接因此中断。让 Mac 保持唤醒（插电、不合盖）后再试一次。'


def hold_awake(pid=None):
    """Prevent idle sleep (and system sleep on AC) until pid exits. Lid-close sleep on battery still happens."""
    caffeinate = shutil.which('caffeinate')
    if not caffeinate:
        return None
    try:
        return subprocess.Popen([caffeinate, '-i', '-s', '-w', str(pid or os.getpid())],
                                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    except OSError:
        return None


def parse_wake_time(text):
    match = re.search(r'sec = (\d+)', text or '')
    return int(match[1]) if match else None


def last_wake():
    """Wall-clock second of the most recent wake (full or background), or None off macOS."""
    try:
        out = subprocess.run(['sysctl', '-n', 'kern.waketime'], capture_output=True, text=True, timeout=3).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    return parse_wake_time(out)


def note_sleep(result, wall_start):
    """A failed run during which the Mac slept says so first; the device error alone misleads."""
    if result.get('status') in ('error', 'incomplete'):
        wake = last_wake()
        if wake is not None and wake > wall_start:
            result['summary'] = SLEPT + result['summary']
            result['macSlept'] = True
    return result
