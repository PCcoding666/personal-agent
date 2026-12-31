"""Bound only observation I/O for interactive single-app searches.

One screenshot attempt includes cache validation, both privacy reads and
capture. Their spans are nested, not additive. For a virtual display the
driver's screencap -p -d shell call returns a complete PNG: device capture,
encoding and transport cannot be timed separately without device telemetry.
"""
import asyncio
from contextvars import ContextVar
import sys
import time
from copy import deepcopy

from lookup_progress import LookupStop
from mobile_trace import DeviceConnectionError, DeviceLinkLost, PolicyRejection
from portal_availability import PortalReadFailure, StaleSnapshot, _require_fresh
from virtual_display import LIVE_FALLBACK_BUDGET, LiveDisplayNotReady


class LiveReadStop(LookupStop):
    """A failed observation also stops the SDK if it catches tool errors."""


class LiveIO:
    TREE_SECONDS = 6
    SCREENSHOT_SECONDS = 8
    RETRY_DELAY = 0.3
    STALE_ATTEMPTS = 4
    APP_LOAD_ATTEMPTS = 4

    def __init__(self, private):
        self.private = private
        self.latch = private.latch
        self.trace = self.latch.trace
        self.in_capture = ContextVar('live_capture', default=False)
        self._last_read = None
        self._candidate = ContextVar('live_guard_candidate', default=None)

    def install(self):
        """Wire below privacy and OCR, above the SDK and guarded HTTP reader."""
        driver = self.private.driver
        read, capture = driver.get_ui_tree, driver.screenshot

        async def get_ui_tree(*args, **kwargs):
            async def fresh_tree():
                data = await read(*args, **kwargs)
                # Cover guard/cache reads too. A degraded tree is never
                # evidence and must not start the normal six-read ADB loop.
                _require_fresh(data)
                return data
            self._last_read = None
            data = await self._observe('ui_tree', self.TREE_SECONDS, fresh_tree)
            display = getattr(driver, 'display_id', None)
            allowed_pkgs = getattr(self.private, 'expected_packages', None) or {self.private.package}
            if (display and not self.in_capture.get() and kwargs.get('filter') is False and
                    not self.private.protected and (data.get('phone_state') or {}).get('packageName') in allowed_pkgs):
                # Independent copy before the UI formatter touches the SDK tree.
                self._last_read = (asyncio.current_task(), time.monotonic(), display, data, deepcopy(data))
            return data

        async def screenshot(*args, **kwargs):
            return await self._observe('capture_transfer', self.SCREENSHOT_SECONDS,
                                       lambda: capture(*args, **kwargs))

        driver.get_ui_tree = get_ui_tree
        driver.screenshot = screenshot
        driver._live_io_bounded = True
        self.private.live_io = self
        return self

    def invalidate(self):
        self._last_read = None

    def take_before(self):
        # Only the exact, immediately preceding unfiltered read may serve as
        # the pre-check. Always run field detection and always re-read after.
        row, self._last_read = self._last_read, None
        if not row or self.private.protected or self.private.screenshot_changed:
            return None
        task, at, display, original, raw = row
        if (task is asyncio.current_task() and original is self._candidate.get()
                and display == getattr(self.private.driver, 'display_id', None)
                and 0 <= time.monotonic()-at <= .25 and 'snapshotAgeMs' not in raw):
            return raw
        return None

    async def capture(self, operation, invalidate, known_tree=None):
        async def guarded():
            token = self.in_capture.set(True)
            marker = self._candidate.set(known_tree)
            try:
                return await operation()
            finally:
                self.invalidate()
                self._candidate.reset(marker)
                self.in_capture.reset(token)
        return await self._observe('screenshot_io', self.SCREENSHOT_SECONDS, guarded, invalidate)

    async def _observe(self, name, seconds, read, invalidate=None):
        budget = [1] if (not self.in_capture.get() and name == 'ui_tree') else None
        token = LIVE_FALLBACK_BUDGET.set(budget) if budget is not None else None
        try:
            return await self._observe_loop(name, seconds, read, invalidate, budget)
        finally:
            if token is not None:
                LIVE_FALLBACK_BUDGET.reset(token)

    async def _observe_loop(self, name, seconds, read, invalidate=None, budget=None):
        nested = self.in_capture.get()
        max_attempts = max(2, self.STALE_ATTEMPTS, self.APP_LOAD_ATTEMPTS)
        for attempt in range(1, max_attempts + 1):
            self.latch.ensure()
            if not nested and name == 'screenshot_io':
                print('PA_PROGRESS 正在核对手机画面', file=sys.stderr, flush=True)
            try:
                # Keep the same task for the one-use screenshot/state pair.
                # Parent cancellation must propagate without recovery.
                with self.trace.span('observe', name) as span:
                    async with asyncio.timeout(seconds) as deadline:
                        try:
                            result = await read()
                        finally:
                            if name == 'ui_tree' and getattr(self.private.driver, 'compress_live_tree', False):
                                timing = getattr(self.private.driver, 'live_timing', None)
                                fallback = getattr(self.private.driver, 'live_fallback_reason', None)
                                span.row['source'] = 'generic_fallback' if fallback else ('portal_live' if timing is not None else 'adb_gzip')
                                if fallback:
                                    span.row['fallbackReason'] = str(fallback)
                                if timing is not None:
                                    span.row['portalTiming'] = dict(timing)
                    if deadline.expired():
                        raise TimeoutError()
                self.latch.ensure()
                return result
            except (TimeoutError, DeviceLinkLost, StaleSnapshot, PortalReadFailure) as exc:
                # A failed guard invalidates the entire image, including
                # pixels already obtained before a failed post-capture read.
                if nested:
                    raise
                self.invalidate()
                self.private.last_clean_tree = None
                if invalidate:
                    invalidate()
                elif self.private.on_state_change:
                    self.private.on_state_change()
                self.latch.ensure()
                if isinstance(exc, PortalReadFailure) and not exc.retryable:
                    self.latch.fail(exc)
                fallback_spent = bool(
                    getattr(self.private.driver, 'live_fallback_used', False)
                    or (budget is not None and budget[0] <= 0)
                )
                # HTTP already retries its GET once with lock rechecks.
                # Dead/hung links cap at 2 attempts; StaleSnapshot means Portal answered
                # while a heavy page is still hydrating; LiveDisplayNotReady (live_unavailable /
                # live_busy) means Portal answered promptly while a cold-starting app or splash
                # transition has not mounted its accessibility window yet.
                transient_live = isinstance(exc, LiveDisplayNotReady) and exc.reason in ('live_unavailable', 'live_busy')
                limit = (
                    self.STALE_ATTEMPTS if isinstance(exc, StaleSnapshot)
                    else self.APP_LOAD_ATTEMPTS if transient_live
                    else 2
                )
                if (fallback_spent or attempt >= limit or isinstance(exc, PortalReadFailure) or self.private.protected
                        or (self.trace.root / 'private-evidence').exists()):
                    if isinstance(exc, StaleSnapshot):
                        if getattr(self.private.driver, 'display_id', None) is not None:
                            self.latch.fail(PortalReadFailure('/state_full', 'stale'))
                        self.latch.fail(LiveReadStop('手机返回了旧画面。'))
                    label = '界面读取' if name == 'ui_tree' else '截图或隐私核对'
                    cause = '超时' if isinstance(exc, TimeoutError) else '失败'
                    self.latch.fail(LiveReadStop(f'手机{label}{cause}。'))
                if (transient_live and exc.reason == 'live_unavailable' and attempt == 2
                        and getattr(self.private.driver, '_launch_at', None) is not None
                        and not self.private.protected and self.private.package):
                    # One bounded cold-start relaunch if the initial am start was dropped before any window mounted.
                    try:
                        await self.private.driver.start_app(self.private.package)
                    except Exception:
                        pass
                print('PA_PROGRESS 手机读取未成功，重新核对一次界面', file=sys.stderr, flush=True)
                # Portal caps a11y reads at 2s and keeps refreshing in the background; wait longer on StaleSnapshot
                # or transient app-load readiness so heavy cold starts finish loading.
                if isinstance(exc, StaleSnapshot):
                    delay = self.RETRY_DELAY * (4 + 2 * attempt)
                elif transient_live:
                    delay = self.RETRY_DELAY * (2 + attempt)
                else:
                    delay = self.RETRY_DELAY
                await asyncio.sleep(delay)
            except (DeviceConnectionError, PolicyRejection) as exc:
                # FastAgent swallows screenshot exceptions. A lock, takeover
                # or policy refusal must survive that boundary.
                self.latch.fail(exc)
