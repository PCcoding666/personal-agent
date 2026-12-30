"""Observation caching, image compression, and text-first navigation guards."""
import asyncio
from contextvars import ContextVar
from copy import deepcopy
import hashlib
import io
import json
import re
import time

from lookup_progress import labels as lookup_labels
from policy import classify_interrupt_overlay, flatten, same_ui_page_sig, ui_tree_signature
from portal_availability import TransitionalTree, validate_tree, validate_visible_tree
from virtual_display import is_black_screenshot


SCREENSHOT_UNAVAILABLE = '（这一步没有截图：私密或未加载完的页面不截图，以界面元素为准。）'
SCREENSHOT_FILTERED = '（这一步的截图被模型服务的内容审核拒收，已去掉截图，以界面元素为准。）'
MODEL_JPEG_QUALITY = 80
SCREENSHOT_CACHE_TTL_SEC = 90.0


def should_attach_on_demand_vision(ui_obj, *, step=0, repeat_action_count=0):
    """For visionMode='on_demand', skip heavy image upload on text-rich initial navigation steps."""
    if repeat_action_count >= 2 or step >= 3 or ui_obj is None:
        return True
    if classify_interrupt_overlay(ui_obj) is not None:
        return True
    elements = getattr(ui_obj, 'elements', None) or []
    labeled = sum(1 for n in flatten(elements) if (n.get('text') or n.get('contentDescription')))
    return labeled < 12


def tiny_image(data):
    """The privacy guard returns a 1×1 placeholder (PRIVATE_IMAGE); DashScope refuses images under 10 px."""
    try:
        from PIL import Image
        with Image.open(io.BytesIO(data if isinstance(data, bytes) else bytes(data))) as image:
            return min(image.size) < 10
    except Exception:
        return False


def compress_model_image(data, quality=MODEL_JPEG_QUALITY):
    """Re-encode large non-placeholder screenshots as JPEG at identical pixel dimensions."""
    try:
        from PIL import Image
        raw = data if isinstance(data, bytes) else bytes(data)
        with Image.open(io.BytesIO(raw)) as image:
            if min(image.size) < 10:
                return None, None
            if (image.format or '').upper() == 'JPEG':
                return raw, 'image/jpeg'
            rgb = image.convert('RGBA').convert('RGB') if image.mode in ('P', 'LA', 'PA') else image.convert('RGB')
            out = io.BytesIO()
            rgb.save(out, format='JPEG', quality=quality, optimize=True)
            jpeg = out.getvalue()
            if len(jpeg) < len(raw):
                return jpeg, 'image/jpeg'
            return raw, None
    except Exception:
        return data, None


def model_image_block(image_block, text_block, *, should_send_image=None, quality=MODEL_JPEG_QUALITY):
    """FastAgent's ImageBlock: drop placeholders, optionally skip initial text-rich steps in on-demand mode, and compress large PNGs to JPEG without resizing."""
    def block(*args, image=None, **kwargs):
        if image is not None:
            if should_send_image is not None and not should_send_image():
                return text_block(text='[当前为文字清晰的导航/输入页，已省略本步截图以提速，请直接依据界面树操作]')
            encoded, mimetype = compress_model_image(image, quality=quality)
            if encoded is None:
                return text_block(text=SCREENSHOT_UNAVAILABLE)
            image = encoded
            if mimetype is not None:
                kwargs = {**kwargs, 'image_mimetype': mimetype}
        return image_block(*args, image=image, **kwargs)
    return block


def ui_tree_fingerprint(data):
    """Stable SHA-256 fingerprint of a fresh, non-degraded raw UI tree (phone_state + a11y_tree)."""
    if not isinstance(data, dict) or data.get('degraded') is True or 'snapshotAgeMs' in data:
        return None
    phone = data.get('phone_state')
    tree = data.get('a11y_tree')
    if not isinstance(phone, dict) or not phone.get('packageName') or not isinstance(tree, dict):
        return None
    try:
        payload = json.dumps({'phone_state': phone, 'a11y_tree': tree}, sort_keys=True, ensure_ascii=False, separators=(',', ':'))
    except TypeError:
        return None
    return hashlib.sha256(payload.encode('utf-8')).hexdigest()


def live_text_navigation(lookup, name, ui, *, protected=False, repeated=0, step=0):
    """For Live read-only flows, postpone pixels until needed. Never
    replace a fresh tool read, an explicit visual operation or a final frame."""
    if not lookup or lookup.disabled or protected or repeated >= 2:
        return False
    if re.search(r'截[图屏]|照片|图片|图像|拍照|看图', lookup.goal):
        return False
    if name not in ('model', 'before-click', 'before-button', 'before-swipe',
                    'before-type', 'focused-search', 'after-search-entry'):
        return False
    if not ui:
        # FastAgent reads and validates the current tree immediately after
        # this optional image. A sparse page requests vision on the next turn.
        return name == 'model'
    if (ui.phone_state or {}).get('packageName') != lookup.package:
        return False
    items = lookup_labels(ui)
    if any(re.search('验证码|安全验证|滑块|身份验证|拼图|请登录', text) for text in items):
        return False
    if lookup.dining or lookup.route:
        if name == 'model':
            # The previous page only decides whether to attach pixels, never
            # which control is safe to operate on the next page.
            return len(items) >= 8 or any('搜索' in text for text in items)
        if lookup.wants_ocr(items) or any(re.search('商家招牌|头部评价区域|特惠快车|行程约|票价', text) for text in items):
            return False
        return True
    # Generic single-app read-only lookups: skip expensive pre-action and initial
    # search/navigation screenshots when the UI tree is text-rich and overlay-free.
    # Final frames, explicit OCR/point tools, sparse pages, and step>=3 model turns still capture.
    if classify_interrupt_overlay(ui) is not None:
        return False
    elements = getattr(ui, 'elements', None) or []
    labeled = sum(1 for n in flatten(elements) if (n.get('text') or n.get('contentDescription')))
    if name == 'model':
        return step < 3 and labeled >= 12
    return labeled >= 12 and not lookup.wants_ocr(items)


class ScreenshotCache:
    """Reuse a verified non-private screenshot within the same action epoch when the UI tree is unchanged."""
    MUTATING_METHODS = ('tap', 'click', 'swipe', 'drag', 'long_press', 'press_key_code', 'press_button',
                        'keyevent', 'input_text', 'type_text', 'type', 'start_app', 'stop_app', 'launch',
                        'reattach_app', 'open_deep_link', 'clear_app_data', 'back', 'home', 'key',
                        'scroll', 'input', 'hand_over', 'handover', 'retire_tasks')

    def __init__(self, driver, private_input, latch, trace=None, ttl_sec=SCREENSHOT_CACHE_TTL_SEC, clock=time.monotonic):
        self.driver = driver
        self.private_input = private_input
        self.latch = latch
        self.trace = trace
        self.ttl_sec = ttl_sec
        self.clock = clock
        self.epoch = 0
        self._entry = None
        self._raw_screenshot = driver.screenshot
        self._active_span = False
        self.model_package = None
        self.model_packages = None
        self.skip_model_image = None
        self.on_raw_frame = None
        self._pending_tree = None
        self._last_read = None
        self._in_capture = ContextVar('shot_cache_in_capture', default=False)
        self._capture_candidate = ContextVar('shot_cache_candidate', default=None)

    def invalidate(self):
        if getattr(self.private_input, 'live_io', None):
            self.private_input.live_io.invalidate()
        self.epoch += 1
        self._entry = None
        self._pending_tree = None
        self._last_read = None

    def _has_model_pairing(self):
        return bool(self.model_packages) or bool(self.model_package)

    def _model_package_allowed(self, package_name):
        if self.model_packages is not None:
            return package_name in self.model_packages
        if self.model_package is not None:
            return package_name == self.model_package
        return False

    def _offer_model_tree(self, tree, display):
        # FastAgent asks for screenshot() and then get_state(). Its privacy
        # guard has just read an unfiltered post-capture tree. Pass it once
        # to that same model observation, never to a tool or final check.
        if self._has_model_pairing() and display and tree is not None:
            self._pending_tree = (asyncio.current_task(), self.epoch, display, self.clock(), tree)

    def take_before_tree(self):
        """One-use stationary handoff from an immediately preceding unfiltered get_ui_tree to privacy_before."""
        row, self._last_read = self._last_read, None
        private = self.private_input
        if not row or private is None or private.protected or private.screenshot_changed:
            return None
        task, epoch, display, at, original, raw = row
        if (task is asyncio.current_task() and epoch == self.epoch
                and original is self._capture_candidate.get()
                and display == getattr(self.driver, 'display_id', None)
                and 0 <= self.clock() - at <= min(0.25, self.ttl_sec)
                and raw.get('degraded') is not True and 'snapshotAgeMs' not in raw):
            return raw
        return None

    def take_model_tree(self, *, fresh=False):
        pending, self._pending_tree = self._pending_tree, None
        if fresh or not pending:
            return None
        self.latch.ensure()
        task, epoch, display, observed_at, data = pending
        private = self.private_input
        if (task is not asyncio.current_task() or epoch != self.epoch
                or display != getattr(self.driver, 'display_id', None)
                or not 0 <= self.clock() - observed_at <= min(0.25, self.ttl_sec)
                or private is None or private.protected or private.screenshot_changed
                or data.get('degraded') is True or 'snapshotAgeMs' in data):
            return None
        try:
            validate_tree(data)
            validate_visible_tree(data)
        except (ValueError, TransitionalTree):
            return None
        if not self._model_package_allowed(data['phone_state']['packageName']) or private.fields(data):
            return None
        return data

    def _tree_matches_clean(self, data, expected_sig):
        sig = ui_tree_signature(data)
        if not same_ui_page_sig(expected_sig, sig):
            return False
        if self.private_input is not None:
            if self.private_input.protected:
                self.invalidate()
                return False
            fields = self.private_input.fields(data)
            if fields and not self.private_input.allow_screenshot(fields):
                self.invalidate()
                return False
        return True

    async def _call_raw(self, *args, inside_span=False, **kwargs):
        if self.trace is not None and not inside_span and not self._active_span:
            self._active_span = True
            try:
                with self.trace.span('observe', 'screenshot'):
                    return await self._raw_screenshot(*args, **kwargs)
            finally:
                self._active_span = False
        return await self._raw_screenshot(*args, **kwargs)

    async def _read_tree_internal(self):
        from public_result_ocr import INTERNAL_TREE_CHECK
        token = INTERNAL_TREE_CHECK.set(True)
        try:
            return await self.driver.get_ui_tree(filter=False)
        finally:
            INTERNAL_TREE_CHECK.reset(token)

    async def capture(self, *args, **kwargs):
        inside_span = bool(kwargs.get('inside_span', False))
        live_io = getattr(self.private_input, 'live_io', None)
        cap_token = self._in_capture.set(True)
        cand_token = self._capture_candidate.set(kwargs.get('known_tree'))
        try:
            if not inside_span and self.trace is not None and not self._active_span:
                self._active_span = True
                try:
                    with self.trace.span('observe', 'screenshot') as shot_span:
                        inner_kwargs = {**kwargs, 'inside_span': True, 'span': kwargs.get('span') or shot_span}
                        if live_io:
                            return await live_io.capture(
                                lambda: self._capture(*args, **inner_kwargs),
                                self.invalidate,
                                inner_kwargs.get('known_tree'),
                            )
                        return await self._capture(*args, **inner_kwargs)
                finally:
                    self._active_span = False
            if live_io:
                return await live_io.capture(lambda: self._capture(*args, **kwargs), self.invalidate, kwargs.get('known_tree'))
            return await self._capture(*args, **kwargs)
        finally:
            self._last_read = None
            self._capture_candidate.reset(cand_token)
            self._in_capture.reset(cap_token)

    async def _capture(self, *args, known_tree=None, fresh=False, inside_span=False, for_model=False, span=None, **kwargs):
        self._pending_tree = None
        self.latch.ensure()
        if self.private_input is not None and self.private_input.protected:
            self.invalidate()
            return await self._call_raw(*args, inside_span=inside_span, **kwargs)
        display = getattr(self.driver, 'display_id', None)
        call_key = (display, args, tuple(sorted(kwargs.items())))
        entry = self._entry
        if not fresh and entry is not None:
            ep, expected_sig, entry_key, image, captured_at = entry
            if ep == self.epoch and entry_key == call_key and (self.clock() - captured_at) <= self.ttl_sec:
                tree = known_tree if known_tree is not None else await self._read_tree_internal()
                self.latch.ensure()
                if (ep == self.epoch and (self.clock() - captured_at) <= self.ttl_sec
                        and self._tree_matches_clean(tree, expected_sig)):
                    if for_model and known_tree is None:
                        self._offer_model_tree(tree, display)
                    if span is not None and hasattr(span, 'row'):
                        span.row['cacheHit'] = True
                    return image
        start_epoch = self.epoch
        try:
            image = await self._call_raw(*args, inside_span=inside_span, **kwargs)
            if self.on_raw_frame is not None:
                image = await self.on_raw_frame(
                    image,
                    recapture=lambda: self._call_raw(*args, inside_span=True, **kwargs),
                    for_model=for_model,
                )
        except Exception:
            self.invalidate()
            raise
        capture_finished = self.clock()
        if (self.epoch == start_epoch and display == getattr(self.driver, 'display_id', None)
                and image and not tiny_image(image) and not is_black_screenshot(image)
                and (self.private_input is None or not self.private_input.protected)):
            clean_tree = getattr(self.private_input, 'last_clean_tree', None) if self.private_input is not None else None
            sig = ui_tree_signature(clean_tree)
            if sig is not None:
                self._entry = (start_epoch, sig, call_key, image, capture_finished)
                if for_model:
                    self._offer_model_tree(clean_tree, display)
            else:
                self._entry = None
        else:
            self._entry = None
        return image

    def install(self):
        raw_get_ui_tree = getattr(self.driver, 'get_ui_tree', None)
        if callable(raw_get_ui_tree):
            async def wrapped_get_ui_tree(*args, **kwargs):
                self._last_read = None
                try:
                    data = await raw_get_ui_tree(*args, **kwargs)
                except Exception:
                    self.invalidate()
                    raise
                if (not self._in_capture.get() and kwargs.get('filter') is False
                        and isinstance(data, dict) and data.get('degraded') is not True
                        and 'snapshotAgeMs' not in data
                        and (self.private_input is None or not self.private_input.protected)
                        and (data.get('phone_state') or {}).get('packageName')):
                    self._last_read = (
                        asyncio.current_task(),
                        self.epoch,
                        getattr(self.driver, 'display_id', None),
                        self.clock(),
                        data,
                        deepcopy(data),
                    )
                return data
            self.driver.get_ui_tree = wrapped_get_ui_tree
        if self.private_input is not None:
            self.private_input.before_tree_provider = self.take_before_tree
        if hasattr(self.driver, 'on_retry'):
            self.driver.on_retry = self.invalidate

        async def wrapped_screenshot(*args, **kwargs):
            self.latch.ensure()
            if self.skip_model_image and self.skip_model_image():
                self._pending_tree = None
                return None
            return await self.capture(*args, for_model=True, **kwargs)
        self.driver.screenshot = wrapped_screenshot
        for method_name in self.MUTATING_METHODS:
            original = getattr(self.driver, method_name, None)
            if callable(original):
                def make_invalidating(fn):
                    async def wrapped(*args, **kwargs):
                        self.invalidate()
                        try:
                            return await fn(*args, **kwargs)
                        finally:
                            self.invalidate()
                    return wrapped
                setattr(self.driver, method_name, make_invalidating(original))
        return self


def without_images(messages, text_block):
    """Copies of the chat messages with each image replaced by a note, for a resend after a content-filter refusal."""
    out = []
    for message in messages:
        blocks = getattr(message, 'blocks', None)
        if blocks and any(type(b).__name__ == 'ImageBlock' for b in blocks):
            message = message.model_copy(update={'blocks': [text_block(text=SCREENSHOT_FILTERED) if type(b).__name__ == 'ImageBlock' else b for b in blocks]})
        out.append(message)
    return out


def content_filtered(exc):
    return 'data_inspection_failed' in str(exc)
