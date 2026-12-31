"""HTTP client for Mobilerun Portal's on-device uid 2000 virtual display (`pa5-shell` / `0.7.28-pa5`).

Talks directly to Portal's authenticated HTTP endpoints (`/pa/shell/*` and `/pa/virtual-display/*`)
with `trust_env=False` (bypassing macOS Clash / HTTP_PROXY) and strict `Authorization: Bearer <token>`,
leaving the legacy ADB-based `VirtualDisplay` in `virtual_display.py` 100% untouched.
"""
from __future__ import annotations

import asyncio
import os
import sys
import time
from pathlib import Path
from typing import Any, Callable

import httpx

from mobile_trace import DeviceConnectionError


LIVE_READ_RETRY_DELAYS: tuple[float, ...] = (1.0, 1.5)
LIVE_READ_MAX_TOTAL_SEC: float = 18.0
LIVE_READ_ERROR_MESSAGES: dict[str, str] = {
    'live_timeout': '手机应用界面加载较慢，读取屏幕超时，请稍后重试。',
    'live_busy': '手机界面正在切换或刷新中，暂时繁忙，请稍后重试。',
    'live_unavailable': '手机虚拟屏界面暂不可读（应用可能仍在启动或切换中），请稍后重试。',
}


def format_live_read_error(error: str) -> str:
    """Map Portal live-read error codes to clear, user-facing Chinese messages."""
    code = str(error or '').strip()
    return LIVE_READ_ERROR_MESSAGES.get(code, '手机虚拟屏界面读取超时，请稍后重试。')


def _extract_live_read_error_code(exc: BaseException) -> str | None:
    reason = getattr(exc, 'reason', None)
    if isinstance(reason, str) and reason in LIVE_READ_ERROR_MESSAGES:
        return reason
    text = str(exc)
    for code in ('live_timeout', 'live_busy', 'live_unavailable'):
        if code in text:
            return code
    return None


PATH_SHELL_STATUS = '/pa/shell/status'
PATH_SHELL_ENSURE = '/pa/shell/ensure'
PATH_VD_OPEN = '/pa/virtual-display/open'
PATH_VD_STATUS = '/pa/virtual-display/status'
PATH_VD_LAUNCH = '/pa/virtual-display/launch'
PATH_VD_INPUT = '/pa/virtual-display/input'
PATH_VD_SCREENSHOT = '/pa/virtual-display/screenshot'
PATH_VD_HANDOVER = '/pa/virtual-display/handover'
PATH_VD_CLOSE = '/pa/virtual-display/close'

PNG_MAGIC = b'\x89PNG\r\n\x1a\n'


class PortalVirtualDisplayError(DeviceConnectionError):
    """Structured error raised when a Portal-managed virtual display HTTP call fails."""

    def __init__(self, code: str, message: str, *, status_code: int = 0):
        super().__init__(code, message)
        self.status_code = status_code


def _resolve_bearer_token(token: str | None = None, token_file: str | Path | None = None) -> str:
    resolved = (token or os.environ.get('MOBILERUN_DEVICE_TOKEN') or '').strip()
    if not resolved and token_file:
        resolved = Path(token_file).read_text(encoding='utf-8').strip()
    if not resolved:
        raise PortalVirtualDisplayError(
            'missing_token',
            'Portal 托管虚拟屏缺少 Bearer Token，请传入 token / token_file 或设置 MOBILERUN_DEVICE_TOKEN。',
            status_code=401,
        )
    return resolved


def _parse_size_spec(size: str) -> tuple[int, int, int]:
    from virtual_display import VIRTUAL_DISPLAY_SIZE_RE, valid_virtual_display_size

    cleaned = str(size or '').strip()
    if not valid_virtual_display_size(cleaned):
        raise ValueError(f'无效的后台虚拟屏尺寸：{size}')
    match = VIRTUAL_DISPLAY_SIZE_RE.fullmatch(cleaned)
    assert match is not None
    return int(match.group(1)), int(match.group(2)), int(match.group(3))


def _parse_surface_id(raw: Any) -> int | None:
    if type(raw) is int:
        return raw
    if isinstance(raw, str) and raw.strip().isdigit():
        return int(raw.strip())
    return None


class PortalManagedVirtualDisplay:
    """Async HTTP client wrapping all 9 M2 `pa5-shell` endpoints on Portal port 8080."""

    def __init__(
        self,
        base_url: str,
        token: str | None = None,
        *,
        token_file: str | Path | None = None,
        size: str | None = None,
        package: str | None = None,
        max_size: int | None = None,
        timeout: float = 30.0,
        transport: httpx.AsyncBaseTransport | None = None,
    ):
        from virtual_display import resolve_virtual_display_size

        self.base_url = str(base_url).rstrip('/')
        self.token = _resolve_bearer_token(token, token_file)
        self.size = resolve_virtual_display_size(size, package=package)
        self.max_size = max_size if max_size is not None else (1920 if package == 'com.tencent.mm' else None)
        self.timeout = float(timeout)
        self._transport = transport
        self._client: httpx.AsyncClient | None = None

        self.display_id: int | None = None
        self.surface_id: int | None = None
        self._owned_display_id: int | None = None
        self.last_screenshot_display_id: int | None = None

    def _get_client(self) -> httpx.AsyncClient:
        if self._client is None or self._client.is_closed:
            kwargs: dict[str, Any] = {
                'trust_env': False,
                'follow_redirects': False,
                'timeout': self.timeout,
            }
            if self._transport is not None:
                kwargs['transport'] = self._transport
            self._client = httpx.AsyncClient(**kwargs)
        return self._client

    def _headers(self) -> dict[str, str]:
        return {'Authorization': f'Bearer {self.token}'}

    async def aclose(self) -> None:
        if self._client is not None and not self._client.is_closed:
            await self._client.aclose()
        self._client = None

    async def __aenter__(self) -> 'PortalManagedVirtualDisplay':
        await self.open()
        return self

    async def __aexit__(self, exc_type, exc, tb) -> None:
        try:
            await self.close()
        finally:
            await self.aclose()

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json_body: dict[str, Any] | None = None,
        timeout: float | None = None,
    ) -> httpx.Response:
        client = self._get_client()
        url = f'{self.base_url}{path}'
        try:
            return await client.request(
                method,
                url,
                headers=self._headers(),
                json=json_body,
                timeout=timeout or self.timeout,
            )
        except httpx.TimeoutException as exc:
            raise PortalVirtualDisplayError(
                'portal_timeout',
                f'请求 Portal {path} 超时：{exc}',
                status_code=504,
            ) from None
        except httpx.HTTPError as exc:
            raise PortalVirtualDisplayError(
                'portal_unreachable',
                f'无法连接 Portal {path}：{exc}',
                status_code=503,
            ) from None

    @staticmethod
    def _decode_json_result(resp: httpx.Response, path: str) -> dict[str, Any]:
        try:
            payload = resp.json()
        except ValueError:
            payload = None

        if resp.status_code == 401:
            raise PortalVirtualDisplayError(
                'unauthorized',
                f'Portal {path} 鉴权失败（401 Unauthorized），请检查 Bearer Token。',
                status_code=401,
            )

        if resp.status_code < 200 or resp.status_code >= 300 or not isinstance(payload, dict) or payload.get('status') != 'success':
            err_code = (
                str(payload.get('error'))
                if isinstance(payload, dict) and payload.get('error')
                else f'http_{resp.status_code}'
            )
            err_msg = (
                str(payload.get('message'))
                if isinstance(payload, dict) and payload.get('message')
                else f'Portal {path} 返回异常（HTTP {resp.status_code}: {err_code}）'
            )
            raise PortalVirtualDisplayError(err_code, err_msg, status_code=resp.status_code)

        result = payload.get('result')
        if not isinstance(result, dict):
            raise PortalVirtualDisplayError(
                'invalid_response',
                f'Portal {path} 返回的 result 不是 JSON 对象。',
                status_code=resp.status_code,
            )
        return result

    async def shell_status(self) -> dict[str, Any]:
        resp = await self._request('GET', PATH_SHELL_STATUS)
        return self._decode_json_result(resp, PATH_SHELL_STATUS)

    async def shell_ensure(self) -> dict[str, Any]:
        resp = await self._request('POST', PATH_SHELL_ENSURE, json_body={})
        return self._decode_json_result(resp, PATH_SHELL_ENSURE)

    async def open(
        self,
        *,
        width: int | None = None,
        height: int | None = None,
        dpi: int | None = None,
        max_size: int | None = None,
        timeout: float | None = None,
    ) -> int:
        default_w, default_h, default_dpi = _parse_size_spec(self.size)
        body: dict[str, Any] = {
            'width': default_w if width is None else int(width),
            'height': default_h if height is None else int(height),
            'dpi': default_dpi if dpi is None else int(dpi),
        }
        effective_max_size = self.max_size if max_size is None else max_size
        if effective_max_size is not None:
            body['maxSize'] = int(effective_max_size)

        resp = await self._request('POST', PATH_VD_OPEN, json_body=body, timeout=timeout or max(self.timeout, 35.0))
        result = self._decode_json_result(resp, PATH_VD_OPEN)
        raw_id = result.get('displayId')
        if type(raw_id) is not int or raw_id < 1:
            raise PortalVirtualDisplayError(
                'invalid_display_id',
                f'Portal 开屏未返回有效 displayId：{raw_id!r}',
                status_code=502,
            )
        self.display_id = raw_id
        self._owned_display_id = raw_id
        self.surface_id = _parse_surface_id(result.get('surfaceId'))
        return self.display_id

    async def status(self) -> dict[str, Any]:
        resp = await self._request('GET', PATH_VD_STATUS)
        result = self._decode_json_result(resp, PATH_VD_STATUS)
        if result.get('active') and type(result.get('displayId')) is int:
            observed_id = result['displayId']
            if self._owned_display_id is not None and observed_id != self._owned_display_id:
                self._owned_display_id = None
            self.display_id = observed_id
            parsed_surface = _parse_surface_id(result.get('surfaceId'))
            self.surface_id = parsed_surface if parsed_surface is not None else self.surface_id
        elif result.get('active') is False:
            self.display_id = None
            self._owned_display_id = None
            self.surface_id = None
        return result

    async def launch(self, package_name: str) -> dict[str, Any]:
        resp = await self._request('POST', PATH_VD_LAUNCH, json_body={'packageName': str(package_name)})
        return self._decode_json_result(resp, PATH_VD_LAUNCH)

    async def start_app(self, package_name: str) -> dict[str, Any]:
        return await self.launch(package_name)

    async def reattach_app(self, package_name: str, *, stage: int = 1, sleep=asyncio.sleep) -> dict[str, Any]:
        """Controlled black-screen recovery on the Portal-managed virtual display without touching display 0."""
        if stage >= 2 and self.display_id is not None:
            try:
                await self.keyevent(3)
                await sleep(0.3)
            except PortalVirtualDisplayError:
                pass
        else:
            try:
                await self.status()
            except PortalVirtualDisplayError:
                pass
        return await self.launch(package_name)

    async def retire_tasks(self, packages=None, *, sleep=asyncio.sleep) -> bool:
        """Park the app on the virtual display before closing so Android flushes state without touching display 0."""
        if self._owned_display_id is None:
            return False
        try:
            await self.keyevent(3)
            await sleep(0.2)
            return True
        except PortalVirtualDisplayError:
            return False

    async def input(self, action: str, **params: Any) -> dict[str, Any]:
        body: dict[str, Any] = {'action': str(action), **params}
        resp = await self._request('POST', PATH_VD_INPUT, json_body=body)
        return self._decode_json_result(resp, PATH_VD_INPUT)

    async def tap(self, x: int, y: int) -> dict[str, Any]:
        return await self.input('tap', x=int(x), y=int(y))

    async def swipe(self, x1: int, y1: int, x2: int, y2: int, duration_ms: int = 300) -> dict[str, Any]:
        return await self.input(
            'swipe',
            x1=int(x1),
            y1=int(y1),
            x2=int(x2),
            y2=int(y2),
            durationMs=int(duration_ms),
        )

    async def keyevent(self, key_code: int) -> dict[str, Any]:
        return await self.input('keyevent', keyCode=int(key_code))

    async def screenshot(self, *, timeout: float | None = None) -> bytes:
        resp = await self._request('GET', PATH_VD_SCREENSHOT, timeout=timeout or max(self.timeout, 30.0))
        if resp.status_code != 200:
            self._decode_json_result(resp, PATH_VD_SCREENSHOT)
        data = resp.content
        if not data or not data.startswith(b'\x89PNG'):
            raise PortalVirtualDisplayError(
                'invalid_png',
                'Portal 虚拟屏截图未返回有效 PNG 数据（缺少 \\x89PNG 文件头）。',
                status_code=502,
            )
        header_display = resp.headers.get('x-pa-display-id', '').strip()
        if header_display.isdigit():
            self.last_screenshot_display_id = int(header_display)
        return data

    async def handover(self, package_name: str) -> dict[str, Any]:
        resp = await self._request('POST', PATH_VD_HANDOVER, json_body={'packageName': str(package_name)})
        return self._decode_json_result(resp, PATH_VD_HANDOVER)

    async def hand_over(self, package_name: str) -> bool:
        if self._owned_display_id is None:
            return False
        try:
            result = await self.handover(package_name)
        except PortalVirtualDisplayError:
            return False
        return bool(result.get('verified'))

    async def close(self, *, retire_package: str | None = None, force: bool = False) -> dict[str, Any]:
        """Close only the display opened by this instance (binding displayId), unless force=True."""
        owned_id = self._owned_display_id
        if owned_id is None and not force:
            self.display_id = None
            self.surface_id = None
            return {'closed': False, 'skipped': True, 'reason': 'not_owned'}
        if retire_package and owned_id is not None:
            await self.retire_tasks(retire_package)
        self.display_id = None
        self.surface_id = None
        self._owned_display_id = None
        body: dict[str, Any] = {'displayId': owned_id} if owned_id is not None else {}
        try:
            resp = await self._request('POST', PATH_VD_CLOSE, json_body=body)
            return self._decode_json_result(resp, PATH_VD_CLOSE)
        except PortalVirtualDisplayError as exc:
            return {'closed': False, 'error': exc.code, 'message': str(exc)}


def portal_virtual_display_driver(
    base_url: str,
    virtual_display: PortalManagedVirtualDisplay,
    token: str | None = None,
    *,
    token_file: str | Path | None = None,
    timeout: float = 20.0,
    live_read_retry_delays: tuple[float, ...] = LIVE_READ_RETRY_DELAYS,
    live_read_max_total_sec: float = LIVE_READ_MAX_TOTAL_SEC,
    sleep: Callable[[float], Any] = asyncio.sleep,
):
    """Create an AndroidPortalHttpDriver bound to a Portal-managed virtual display (no ADB)."""
    from mobilerun_core_local.driver.android.http import AndroidPortalHttpDriver
    from virtual_display import LiveDisplayNotReady, consume_live_fallback_budget, inspect_fast_read_security, portal_supports_live_state, validate_generic_tree_envelope

    _orig_http_get_ui_tree = AndroidPortalHttpDriver.get_ui_tree
    resolved_token = _resolve_bearer_token(token, token_file)

    class _PortalLiveReadTimeout(LiveDisplayNotReady):
        def __init__(self, reason: str) -> None:
            TimeoutError.__init__(self, format_live_read_error(reason))
            self.reason = str(reason)

    class PortalVirtualDisplayDriver(AndroidPortalHttpDriver):
        def __init__(self) -> None:
            super().__init__(
                base_url,
                resolved_token,
                timeout=timeout,
                transport=httpx.AsyncHTTPTransport(),
            )
            self.virtual_display = virtual_display
            self.display_id: int | None = None
            self.surface_id: int | None = None
            self.compress_live_tree = False
            self.supports_live_state = True
            self.portal_version: str | None = None
            self.portal_capabilities: tuple[str, ...] = ()
            self.live_timing: dict[str, Any] | None = None
            self.live_fallback_reason: str | None = None
            self.live_fallback_used: bool = False
            self.live_read_retry_delays: tuple[float, ...] = tuple(live_read_retry_delays)
            self.live_read_max_total_sec: float = float(live_read_max_total_sec)
            self.should_skip_live_retry: Callable[[], bool] | None = None
            self.on_retry: Callable[[], None] | None = None
            self._sleep = sleep

        async def connect(self) -> None:
            if self._connected:
                return
            self._client = httpx.AsyncClient(
                base_url=self.url,
                timeout=self.timeout,
                headers={'Authorization': f'Bearer {self.token}'},
                transport=self.transport,
                trust_env=False,
                follow_redirects=False,
            )
            try:
                response = await self._client.get('/version')
                if response.status_code in {401, 403}:
                    raise PermissionError(
                        f'{self._server_label} authentication failed; check the bearer token'
                    )
                response.raise_for_status()
                try:
                    payload = response.json()
                except ValueError:
                    payload = None
                if isinstance(payload, dict) and payload.get('status') == 'success':
                    result = payload.get('result')
                    if isinstance(result, str) and result.strip():
                        self.portal_version = result.strip()
                        self.supports_live_state = portal_supports_live_state(self.portal_version)
                    elif isinstance(result, dict):
                        ver = result.get('version') or result.get('versionName')
                        caps = result.get('capabilities')
                        self.portal_version = ver.strip() if isinstance(ver, str) and ver.strip() else None
                        self.portal_capabilities = tuple(str(c) for c in caps) if isinstance(caps, list) else ()
                        self.supports_live_state = portal_supports_live_state(self.portal_version, caps)
            except PermissionError:
                await self._client.aclose()
                self._client = None
                raise
            except Exception as exc:
                await self._client.aclose()
                self._client = None
                raise ConnectionError(f'Could not connect to {self._server_label} at {self.url}') from exc
            self._connected = True

        async def aclose(self) -> None:
            if self._client is not None and not self._client.is_closed:
                await self._client.aclose()
            self._client = None
            self._connected = False

        async def tap(self, x: int, y: int) -> None:
            if self.display_id is not None:
                await self.virtual_display.tap(int(x), int(y))
                return
            await super().tap(x, y)

        async def swipe(self, x1: int, y1: int, x2: int, y2: int, duration_ms: float = 1000) -> None:
            if self.display_id is not None:
                await self.virtual_display.swipe(int(x1), int(y1), int(x2), int(y2), duration_ms=int(duration_ms))
                return
            await super().swipe(x1, y1, x2, y2, duration_ms=duration_ms)

        async def press_key_code(self, key_code: int) -> None:
            if self.display_id is not None:
                await self.virtual_display.keyevent(int(key_code))
                return
            await super().press_key_code(key_code)

        async def start_app(self, package: str, activity: str | None = None) -> str:
            if self.display_id is not None:
                await self.virtual_display.launch(package)
                return f'Started {package}'
            return await super().start_app(package, activity=activity)

        async def screenshot(self, hide_overlay: bool = True) -> bytes:
            if self.display_id is not None:
                return await self.virtual_display.screenshot()
            return await super().screenshot(hide_overlay=hide_overlay)

        def _retry_blocked(self) -> bool:
            check = self.should_skip_live_retry
            if check is None:
                return False
            try:
                return bool(check())
            except Exception:
                return True

        async def _read_state_full_raw(self, *, filter: bool, request_timeout: float) -> dict[str, Any]:
            from portal_availability import PortalReadFailure, StaleSnapshot

            if AndroidPortalHttpDriver.get_ui_tree is _orig_http_get_ui_tree:
                params = None if filter else {'filter': 'false'}
                try:
                    resp = await self._http.get('/state_full', params=params, timeout=request_timeout)
                except (httpx.TimeoutException, httpx.TransportError):
                    raise _PortalLiveReadTimeout('live_timeout') from None
                if resp.status_code in (401, 403):
                    raise PortalReadFailure('/state_full', 'auth')
                if resp.status_code != 200:
                    inspect_fast_read_security(resp, self.display_id)
                    raise PortalReadFailure('/state_full', 'display')
                try:
                    raw = resp.json()
                except ValueError:
                    inspect_fast_read_security(resp, self.display_id)
                    raise ValueError('invalid generic json') from None
                if isinstance(raw, dict) and raw.get('status') == 'error':
                    inspect_fast_read_security(resp, self.display_id)
                    code = _extract_live_read_error_code(RuntimeError(str(raw.get('error') or raw.get('message') or '')))
                    if code is not None:
                        raise _PortalLiveReadTimeout(code)
                return validate_generic_tree_envelope(raw, expected_display=self.display_id)
            raw = await super().get_ui_tree(filter=filter)
            return validate_generic_tree_envelope(raw, expected_display=self.display_id)

        async def _fallback_generic_once(self, *, filter: bool, reason: str, timing: dict[str, Any], request_timeout: float) -> dict[str, Any]:
            from portal_availability import PortalReadFailure, StaleSnapshot

            if not consume_live_fallback_budget():
                raise PortalReadFailure('/state_full', reason)
            self.live_fallback_used = True
            self.live_fallback_reason = reason
            timing['fallback'] = reason
            print(f'PA_PROGRESS 极速读屏不可用（{reason}），已回退通用读屏通道一次', file=sys.stderr, flush=True)
            bound = max(1.0, min(request_timeout, 8.0))
            try:
                async with asyncio.timeout(bound):
                    return await self._read_state_full_raw(filter=filter, request_timeout=bound)
            except (StaleSnapshot, _PortalLiveReadTimeout, PortalReadFailure, TimeoutError):
                raise
            except Exception:
                raise PortalReadFailure('/state_full', reason) from None

        async def _read_live_display_once(
            self,
            display: int,
            timing: dict[str, Any],
            *,
            request_timeout: float,
        ) -> dict[str, Any]:
            from portal_availability import PortalReadFailure, StaleSnapshot, _require_fresh, validate_tree

            try:
                response = await self._http.get(
                    f'/pa/live-state?display={int(display)}',
                    timeout=request_timeout,
                )
            except (httpx.TimeoutException, httpx.TransportError):
                raise _PortalLiveReadTimeout('live_timeout') from None
            if response.status_code in (401, 403):
                raise PortalReadFailure('/state_full', 'auth')
            if response.status_code == 404:
                inspect_fast_read_security(response, display)
                self.supports_live_state = False
                return await self._fallback_generic_once(filter=False, reason='fast_read_unsupported', timing=timing, request_timeout=request_timeout)
            if response.status_code >= 500:
                inspect_fast_read_security(response, display)
                return await self._fallback_generic_once(filter=False, reason='fast_read_error', timing=timing, request_timeout=request_timeout)
            if response.status_code != 200:
                inspect_fast_read_security(response, display)
                raise PortalReadFailure('/state_full', 'display')
            for key in ('read', 'json', 'gzip'):
                value = response.headers.get('x-pa-' + key + '-ms', '')
                if value.isdigit() and len(value) <= 6:
                    timing[key] = int(value)
            timing['bytes'] = response.num_bytes_downloaded
            try:
                envelope = response.json()
                _require_fresh(envelope)
                if not isinstance(envelope, dict):
                    raise ValueError()
                inspect_fast_read_security(response, display)
                if envelope.get('status') != 'success':
                    error = str(envelope.get('error') or '')
                    if error.lower().startswith('unknown endpoint'):
                        self.supports_live_state = False
                        return await self._fallback_generic_once(filter=False, reason='fast_read_unsupported', timing=timing, request_timeout=request_timeout)
                    if error in LIVE_READ_ERROR_MESSAGES:
                        timing['failure'] = error
                        raise _PortalLiveReadTimeout(error)
                    raise PortalReadFailure('/state_full', 'display')
                tree = envelope['result']
                _require_fresh(tree)
                validate_tree(tree)
                if type(tree.get('pa_display')) is not int or tree.pop('pa_display') != display:
                    raise PortalReadFailure('/state_full', 'display')
                stats = tree.pop('pa_timing', {})
                if isinstance(stats, dict):
                    for key in ('roots', 'focus', 'tree'):
                        if type(stats.get(key)) is int and 0 <= stats[key] <= 60_000:
                            timing[key] = stats[key]
                return tree
            except (StaleSnapshot, _PortalLiveReadTimeout, PortalReadFailure, TimeoutError):
                raise
            except (KeyError, TypeError, ValueError):
                inspect_fast_read_security(response, display)
                return await self._fallback_generic_once(filter=False, reason='fast_read_invalid', timing=timing, request_timeout=request_timeout)

        async def _read_live_display_http(self, display: int, timing: dict[str, Any]) -> dict[str, Any]:
            delays = self.live_read_retry_delays
            deadline = time.monotonic() + max(1.0, self.live_read_max_total_sec)
            attempt = 0
            while True:
                remaining = deadline - time.monotonic()
                req_timeout = min(6.0, max(1.0, remaining))
                try:
                    tree = await self._read_live_display_once(display, timing, request_timeout=req_timeout)
                    timing.pop('failure', None)
                    if attempt:
                        timing['retries'] = attempt
                    return tree
                except _PortalLiveReadTimeout as exc:
                    if self.live_fallback_used or exc.reason not in ('live_timeout', 'live_busy'):
                        raise
                    if attempt >= len(delays) or self._retry_blocked():
                        if attempt:
                            timing['retries'] = attempt
                        raise
                    delay = float(delays[attempt])
                    if time.monotonic() + delay >= deadline:
                        if attempt:
                            timing['retries'] = attempt
                        raise
                    if callable(self.on_retry):
                        self.on_retry()
                    attempt += 1
                    timing['retries'] = attempt
                    await self._sleep(delay)

        async def _read_state_full_with_retry(self, *, filter: bool) -> dict[str, Any]:
            from portal_availability import PortalReadFailure, StaleSnapshot
            delays = self.live_read_retry_delays
            deadline = time.monotonic() + max(1.0, self.live_read_max_total_sec)
            attempt = 0
            while True:
                remaining = deadline - time.monotonic()
                try:
                    if AndroidPortalHttpDriver.get_ui_tree is _orig_http_get_ui_tree:
                        return await self._read_state_full_raw(filter=filter, request_timeout=min(10.0, max(1.0, remaining)))
                    return await super().get_ui_tree(filter=filter)
                except (StaleSnapshot, PortalReadFailure):
                    raise
                except Exception as exc:
                    code = _extract_live_read_error_code(exc)
                    if code is None:
                        raise
                    if code not in ('live_timeout', 'live_busy'):
                        raise _PortalLiveReadTimeout(code) from None
                    if attempt >= len(delays) or self._retry_blocked():
                        raise _PortalLiveReadTimeout(code) from None
                    delay = float(delays[attempt])
                    if time.monotonic() + delay >= deadline:
                        raise _PortalLiveReadTimeout(code) from None
                    if callable(self.on_retry):
                        self.on_retry()
                    attempt += 1
                    await self._sleep(delay)

        async def get_ui_tree(self, filter: bool = True) -> dict[str, Any]:
            await self.ensure_connected()
            self.live_timing = None
            self.live_fallback_reason = None
            self.live_fallback_used = False
            if self.display_id is None:
                return await super().get_ui_tree(filter=filter)
            if self.compress_live_tree and self.supports_live_state and not filter:
                self.live_timing = {}
                return await self._read_live_display_http(self.display_id, self.live_timing)
            tree: dict[str, Any] = {}
            for _ in range(8):
                tree = await self._read_state_full_with_retry(filter=filter)
                if (
                    isinstance(tree, dict)
                    and isinstance(tree.get('a11y_tree'), dict)
                    and (tree.get('phone_state') or {}).get('packageName')
                ):
                    break
                await self._sleep(0.5)
            return tree

    return PortalVirtualDisplayDriver()
