"""Mediate private Android input before observations reach models or artifacts."""
import asyncio
import base64
import json
import os
from pathlib import Path
import re
import tempfile
from urllib.parse import urlsplit
from uuid import uuid4

from mobile_trace import HumanVerification, ManualTakeover
from policy import PROTECTED


class PrivateHandoff(HumanVerification):
    """A private page needs a person, without sending its contents to the agent."""


SEARCH = re.compile(r'搜索|查找|搜尋|search|目的地|出发地|关键[词字]|入住日期|最低价|最高价|\bquery\b|url_?bar|address_?bar|location_?bar', re.I)
FIELD_PATTERNS = (
    ('otp', r'验证码|动态码|短信码|一次性密码|\botp\b|one.?time|verification.?code|sms.?code'),
    ('app_password', r'密码|口令|password|passwd|passcode|pwd'),
    ('passport_number', r'护照|passport'),
    ('document_number', r'身份证|居民身份|national.?id|identity.?card|id.?card'),
    ('phone', r'手机|电话|(?<![a-z])phone(?:\b|.?num)|telephone|cellphone|mobile.?num|\btel\b'),
    ('email', r'电子邮|邮箱|e.?mail'),
    ('address', r'收货地址|邮寄地址|详细地址|居住地址|通讯地址|家庭住址|联系地址|street|address'),
    ('app_account', r'用户名|登录名|账号|帐号|账户名|user.?name|login.?id|account'),
    ('name', r'姓名|联系人|收货人|收件人|full.?name|real.?name|recipient.?name|contact.?name'),
)
FIELD_PATTERNS = [(key, re.compile(pattern, re.I)) for key, pattern in FIELD_PATTERNS]
UNSUPPORTED = re.compile(r'银行卡|信用卡|安全码|支付|交易密码|收款账号|助记词|私钥|图形验证码|图片验证码|门牌号|出生日期|社保号|cv[vcd]|captcha|credit.?card|bank.?card|card.?number|security.?code|secret.?key|\bpin\b', re.I)
PRIVATE_GATE = re.compile(r'输入.{0,6}(?:支付密码|交易密码|银行卡号|安全码|锁屏密码|PIN码)|支付密码验证|银行卡验证|信用卡安全码|助记词|请输入私钥|(?:payment|transaction) (?:password|pin)|card security code', re.I)
WEB = re.compile(r'WebView|CustomTab', re.I)
BROWSER = re.compile(r'browser|chrome|firefox|chromium|\.webview|\.emmx', re.I)
SYSTEM = re.compile(r'^(?:android$|com\.android\.|com\.google\.android\.(?:permissioncontroller|inputmethod|gms)|com\.mobilerun\.portal$|com\.miui\.(?:securitycenter|home|securityadd))', re.I)
VIEW_ONLY = re.compile(
    r'(?:不要|不必|无需|不用|禁止|勿|不)(?:自动)?(?:填写|填入|输入|填)(?:任何)?(?:个人|私密|资料|信息|身份|联系|手机号|电话|姓名|邮箱|地址|账号|密码|验证码|表单)|'
    r'(?:只|仅)(?:需|需要)?(?:看|查看|浏览|检查)(?:一下)?(?:当前|这个|该|报名)?表单|'
    r"\b(?:do not|don.t|never) (?:auto.?fill|fill|enter|type)|\b(?:view|inspect|read)[ -]only\b", re.I)
NAVIGATION = re.compile(r'^(?:返回|上一步|下一步|继续|确认|确定|完成|取消|关闭|跳过|登录|登陆|注册|保存|提交|同意|不同意|拒绝|发送验证码|获取验证码|重新发送|验证|忘记密码|切换登录方式|其他登录方式|确认提交|我已阅读并同意|开始|已完成|登录成功|注册成功|提交成功|报名成功|提交申请|待审核|Back|Next|Continue|Confirm|Done|Cancel|Close|Skip|Log ?in|Sign ?in|Register|Save|Submit|Agree|Send code|Verify|Success)$', re.I)
IDENTIFIER = re.compile(r'[A-Za-z_][\w.$]*\Z', re.ASCII)
RESOURCE = re.compile(r'[a-zA-Z][\w.]*:id/[a-zA-Z_][\w.]*\Z', re.ASCII)
ACTIVITY = re.compile(r'\.?[\w.$/-]{1,255}\Z', re.ASCII)
# A fully opaque replacement for screenshots as long as private input might be visible.
PRIVATE_IMAGE = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=')


def editable(node):
    return bool(node.get('isEditable') or node.get('editable') or node.get('isPassword')
                or 'EditText' in str(node.get('className', '')))


def metadata_kind(label):
    if UNSUPPORTED.search(label):
        return 'manual'
    if SEARCH.search(label):
        return None
    label = label.replace('_', ' ').strip()
    matches = [key for key, pattern in FIELD_PATTERNS if pattern.search(label)]
    if 'otp' in matches:
        return 'otp'
    if 'phone' in matches and 'email' in matches:
        return 'manual'
    if matches:
        return matches[0]
    if re.fullmatch(r'(?:et |edit |input |text )?name(?: field| input| edit)?', label, re.I):
        return 'name'
    return None


def field_kind(node, nearby=''):
    if not editable(node):
        return None
    label = ' '.join(str(node.get(k) or '') for k in ('hint', 'contentDescription', 'labeledByText'))
    label += ' ' + str(node.get('resourceId') or '').rsplit('/', 1)[-1]
    text = str(node.get('text') or '')
    if node.get('isShowingHintText') or re.match(r'^(请输入|请填写|Enter (your|the) )', text, re.I):
        label += ' ' + text
    if UNSUPPORTED.search(label) or UNSUPPORTED.search(nearby):
        return 'manual'
    input_type = node.get('inputType')
    input_type = input_type if type(input_type) is int else 0
    kind = metadata_kind(label)
    if node.get('isPassword') or input_type & 0xfff in (0x81, 0x91, 0xe1, 0x12):
        return 'manual' if input_type & 15 == 2 and kind != 'otp' else ('otp' if kind == 'otp' else 'app_password')
    if SEARCH.search(label):
        return None
    if kind:
        return kind
    if re.search(r'证件号|document.?number|id.?number', label, re.I):
        return 'manual'
    if input_type & 15 == 3:
        return 'phone'
    kind = {0x21: 'email', 0xd1: 'email', 0x61: 'name', 0x71: 'address'}.get(input_type & 0xfff) or metadata_kind(nearby)
    if kind:
        return kind
    if re.fullmatch(r'(?:\+?86[ -]?)?1[3-9]\d{9}|[^@\s]+@[^@\s]+\.[^@\s]+|\d{15,19}[\dxX]?', text.strip()):
        return 'manual'
    return None


def private_fields(root):
    found = []
    web_prompts = []
    protected_gate = []

    def walk(node, web=False, nearby=''):
        if not isinstance(node, dict) or node.get('isVisibleToUser') is False:
            return
        web = web or bool(WEB.search(str(node.get('className') or '')))
        prompt = str(node.get('text') or node.get('contentDescription') or '').strip()
        if not editable(node) and len(prompt) < 100 and PRIVATE_GATE.search(prompt):
            protected_gate.append((node, 'manual', web))
        key = field_kind(node, nearby)
        label = ' '.join(str(node.get(k) or '') for k in ('hint', 'contentDescription', 'resourceId'))
        if node.get('isShowingHintText'):
            label += ' ' + str(node.get('text') or '')
        if web and editable(node) and not key and not SEARCH.search(label + ' ' + nearby):
            key = 'manual'
        if key:
            found.append((node, key, web))
        elif web:
            if len(prompt) < 80 and re.search(r'请(?:输入|填写)|enter (?:your|the)', prompt, re.I) and metadata_kind(prompt):
                web_prompts.append((node, 'manual', True))
        children = node.get('children') or ()
        previous = ''
        for child in children:
            if not isinstance(child, dict) or child.get('isVisibleToUser') is False:
                continue
            # A bare edit control may have its label in the immediately preceding sibling.
            # Android still verifies the semantics independently before allowing a bound write.
            walk(child, web, previous)
            previous = ''
            if not editable(child) and not child.get('children'):
                label = str(child.get('text') or child.get('contentDescription') or '').strip()
                if len(label) <= 32:
                    previous = label
    walk(root)
    return protected_gate or found or web_prompts


def binding_item(node, key, package):
    resource = node.get('resourceId') or ''
    cls = node.get('className') or ''
    window = node.get('windowId')
    box = node.get('boundsInScreen') or {}
    if not isinstance(box, dict) or not isinstance(cls, str) or not IDENTIFIER.fullmatch(cls):
        return None
    edges = [box.get(k) for k in ('left', 'top', 'right', 'bottom')]
    if not all(type(v) is int and 0 <= v <= 100000 for v in edges) or edges[0] >= edges[2] or edges[1] >= edges[3]:
        return None
    if resource:
        if not isinstance(resource, str) or not RESOURCE.fullmatch(resource) or not resource.startswith(package + ':id/'):
            return None
    elif type(window) is not int or window < 0:
        return None
    item = dict(key=key, resourceId=resource, className=cls, bounds=edges)
    if type(window) is int and window >= 0:
        item['windowId'] = window
    return item


def scrub_screen(data, fields):
    private = {id(node): key for node, key, _ in fields}

    def clean(node):
        # Whitelist structure as well as strings. Android extras and custom action labels
        # may independently echo a password, text selection or autofill value.
        out = {k: v for k, v in node.items() if type(v) is bool}
        for k, pattern in (('className', IDENTIFIER), ('packageName', IDENTIFIER), ('resourceId', RESOURCE)):
            value = node.get(k)
            out[k] = value if isinstance(value, str) and pattern.fullmatch(value) else ''
        for k in ('boundsInScreen', 'boundsInParent'):
            rect = node.get(k)
            if isinstance(rect, dict):
                out[k] = {edge: rect[edge] for edge in ('left', 'top', 'right', 'bottom') if type(rect.get(edge)) is int}
        for k in ('text', 'hint', 'contentDescription'):
            value = str(node.get(k) or '').strip()
            out[k] = '支付' if PROTECTED.search(value) else value if NAVIGATION.fullmatch(value) else ''
        out['children'] = [clean(child) for child in node.get('children') or () if isinstance(child, dict)]
        if id(node) in private:
            populated = node.get('text') and not node.get('isShowingHintText') and node.get('text') != node.get('hint')
            out.update(text='[私密资料已填写]' if populated else '[私密输入]', hint=private[id(node)], contentDescription='', paPrivate=True,
                       isEditable=False, isClickable=False, isFocusable=False)
        return out

    phone = data['phone_state']
    safe_phone = {k: phone[k] for k, pattern in (('packageName', IDENTIFIER), ('activityName', ACTIVITY))
                  if isinstance(phone.get(k), str) and pattern.fullmatch(phone[k])}
    for key in ('keyboardVisible', 'isKeyboardVisible', 'isKeyboardOpen'):
        if type(phone.get(key)) is bool:
            safe_phone[key] = phone[key]
    bounds = data['device_context'].get('screen_bounds') or {}
    return dict(a11y_tree=clean(data['a11y_tree']), phone_state=safe_phone,
                device_context={'screen_bounds': {k: bounds[k] for k in ('width', 'height') if k in bounds}})


HINT_TEXT = re.compile(r'^(?:请输入|请填写|Enter (?:your|the) )', re.I)


def blank_field(node):
    """An input box that holds nothing yet: its hint, or no text at all."""
    if not editable(node):
        return False
    text = str(node.get('text') or '').strip()
    return (not text or node.get('isShowingHintText') is True or text == str(node.get('hint') or '').strip()
            or bool(HINT_TEXT.match(text)))


def password_field(node, key):
    input_type = node.get('inputType')
    input_type = input_type if type(input_type) is int else 0
    return key == 'app_password' or bool(node.get('isPassword')) or input_type & 0xfff in (0x81, 0x91, 0xe1, 0x12)


def lock_blank_fields(fields):
    """Keep a read-only page readable while its empty sign-in or contact boxes cannot be typed into."""
    for node, key, _ in fields:
        node.update(text='', hint=f'[{key} 输入框：只读任务不填写]', paPrivate=True,
                    isEditable=False, editable=False, isClickable=False, isFocusable=False)


def trigger_summary(fields):
    """What made a page private, without any value: the field kind and its static metadata only."""
    out = []
    for node, key, web in fields[:8]:
        resource = node.get('resourceId')
        cls = node.get('className')
        input_type = node.get('inputType')
        out.append(dict(key=key, web=web, editable=editable(node),
                        className=cls if isinstance(cls, str) and IDENTIFIER.fullmatch(cls) else '',
                        resourceId=resource if isinstance(resource, str) and RESOURCE.fullmatch(resource) else '',
                        inputType=input_type if type(input_type) is int else None,
                        hint=str(node.get('hint') or '')[:30]))
    return out


class PrivateInput:
    def __init__(self, req, driver, package, latch):
        self.context = req.get('privateContext') or {}
        self.device, self.token_file = req['device'], req.get('tokenFile')
        self.control, self.driver, self.package, self.latch = req.get('controlFile'), driver, package, latch
        self.fill_only = req.get('privateFormOnly') is True
        self.view_only = req.get('scenario') == 'taobao_water' or req.get('privateViewOnly') is True or bool(VIEW_ONLY.search(str(req.get('goal') or '')))
        self.nonce = str(uuid4())
        self.marker = None
        self.protected = False
        self.filled = 0
        self.completed = set()
        self.notified = False
        self.screenshot_changed = False
        self.last_trigger = None
        # Set by generic vision runs: may a screenshot go out when there is no fresh tree to check it with?
        self.screen_check = None
        # What the agent typed in this run: text from the task itself, not personal data read off the phone.
        self.typed = set()

    @property
    def display_id(self):
        return getattr(self.driver, 'display_id', None) or 0

    def hide_evidence(self):
        trace = self.latch.trace
        if trace:
            (trace.root / 'private-evidence').touch(mode=0o600, exist_ok=True)

    async def registration(self, phone, target, locations=(), legacy_form=False):
        """Keep the existing exact free-ticket adapter; all other web input needs the user."""
        self.hide_evidence()
        registration = urlsplit(target['url'])
        if (legacy_form and target.get('ticket') == '探索票' and registration.scheme == 'https'
                and registration.netloc == 'www.volcengine.com' and registration.path == '/event/force-2612'
                and any(url.split('#', 1)[0] == 'https://www.volcengine.com/contact/force-2612-offline?ticketType=Free'
                        for url in locations)):
            return
        self.mark(phone)
        if self.view_only:
            raise PrivateHandoff('已到报名表的私密输入页。')
        await self.handoff(phone['packageName'])

    def mark(self, phone, items=(), phase='possible_write'):
        self.protected = True
        self.hide_evidence()
        trace = self.latch.trace
        if trace and self.last_trigger is not None:
            (trace.root / 'private-trigger.json').write_text(json.dumps(
                dict(package=str(phone.get('packageName') or ''), fields=self.last_trigger), ensure_ascii=False))
        ctx = self.context
        if not ctx.get('holdFile') or not ctx.get('owner') or not ctx.get('taskId'):
            raise PrivateHandoff('检测到私密输入，请在手机上接管。')
        path = Path(ctx['holdFile'])
        record = dict(kind='generic_mobile', scope=ctx['owner'], taskId=ctx['taskId'], serial=self.device,
                      displayId=self.display_id, package=phone['packageName'], nonce=self.nonce, pid=os.getpid(),
                      phase=phase, fields=list(items), keys=[item['key'] for item in items])
        activity = phone.get('activityName')
        if isinstance(activity, str) and ACTIVITY.fullmatch(activity):
            record['activity'] = activity
        fd, tmp = tempfile.mkstemp(dir=path.parent, prefix='.private-fill-')
        try:
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                json.dump(record, stream, separators=(',', ':'))
                stream.flush()
                os.fsync(stream.fileno())
            if self.marker:
                self.latch.ensure()
                # The active worker owns the device lock. A previous phone write stays
                # classified as possible even when a later login step opens a blank field.
                previous = json.loads(path.read_text())
                if previous.get('package') != phone['packageName']:
                    return
                if previous.get('phase') != 'before_write' and phase == 'before_write':
                    return
                os.replace(tmp, path)
            else:
                try:
                    os.link(tmp, path)
                except FileExistsError:
                    raise ManualTakeover('另一项私密填写正在进行。') from None
                self.marker = path
                self.latch.private_nonce = self.nonce
        finally:
            Path(tmp).unlink(missing_ok=True)

    def blank_only(self, fields):
        # View-only tasks never type. An empty box (汽车之家's sign-in sheet, OL-10 2026-11-29) holds no data, so the
        # page stays readable with the box locked; a filled box, any password box or a payment gate still hands off.
        return bool(fields) and self.view_only and not self.protected and all(
            (blank_field(node) or self.agent_typed(node)) and not password_field(node, key) for node, key, _ in fields)

    def agent_typed(self, node):
        # 美团外卖's address search held 「良渚洲际酒店」, typed from the task, and the run stopped (MQ-03, 2026-12-02).
        return editable(node) and str(node.get('text') or '').strip() in self.typed

    async def observe(self, data):
        self.latch.ensure()
        phone = data['phone_state']
        fields = self.fields(data)
        if self.blank_only(fields):
            lock_blank_fields(fields)
            return data
        if fields:
            current = phone['packageName']
            if self.view_only:
                if not self.marker:
                    known = [binding_item(node, key, current) for node, key, web in fields if key != 'manual' and not web]
                    unique = all(known) and len({item['key'] for item in known}) == len(known)
                    self.mark(phone, known if unique else [])
                return scrub_screen(data, fields)
            if current != self.package or SYSTEM.search(current) or BROWSER.search(current) or any(
                    web or key == 'manual' or node.get('packageName') not in (None, '', current)
                    for node, key, web in fields):
                self.mark(phone)
                await self.handoff(current)
            bindings, pending, keys = [], [], set()
            for node, key, _ in fields:
                item = binding_item(node, key, current)
                if not item or key in keys:
                    self.mark(phone)
                    await self.handoff(current)
                keys.add(key)
                bindings.append(item)
                identity = (key, item['resourceId'], item.get('windowId'), phone.get('activityName'),
                            None if item['resourceId'] else tuple(item['bounds']))
                populated = bool(node.get('text')) and not node.get('isShowingHintText') and node.get('text') != node.get('hint')
                if not populated and identity not in self.completed:
                    pending.append((identity, item))
            if pending:
                self.mark(phone, bindings, 'before_write' if len(pending) == len(fields) else 'possible_write')
                await self.fill(phone, [item for _, item in pending])
                self.completed.update(identity for identity, _ in pending)
                self.filled += len(pending)
                return None
            if not self.marker:
                self.mark(phone, bindings)
        elif self.protected and self.marker:
            if await self.release_if_safe():
                # A device navigation can occur while the native probe is running.
                # Discard this buffered UI and re-observe before exposing anything.
                return None
        return scrub_screen(data, fields) if self.protected else data

    def fields(self, data):
        if data.get('degraded') is True:
            raise RuntimeError('手机返回了缓存画面，已停止读取和操作。')
        root = data['a11y_tree']
        fields = private_fields(root)
        if fields:
            self.last_trigger = trigger_summary(fields)
            return fields
        phone = data['phone_state']
        focused = phone.get('focusedElement') or {}
        if isinstance(focused, dict) and field_kind({**focused, 'isEditable': phone.get('isEditable')}):
            self.last_trigger = [dict(trigger_summary([(focused, 'manual', False)])[0], focused=True)]
            return [(focused, 'manual', False)]
        if self.fill_only:
            def visible_edits(node):
                if not isinstance(node, dict) or node.get('isVisibleToUser') is False:
                    return
                if editable(node):
                    yield node
                for child in node.get('children') or ():
                    yield from visible_edits(child)
            return [(node, 'manual', False) for node in visible_edits(root)]
        return []

    async def handoff(self, package):
        if not self.notified:
            self.notified = True
            try:
                await asyncio.create_subprocess_exec(
                    self.context['brokerPath'], 'app-handoff', self.context['owner'], package,
                    stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL, start_new_session=True)
            except (KeyError, OSError):
                pass
        raise PrivateHandoff('请在手机上打开目标应用，接管当前私密填写。')

    async def release_if_safe(self):
        self.latch.ensure()
        raw = self.marker.read_bytes()
        record = json.loads(raw)
        status = await self.broker('app-safe', record.get('activity'), record.get('fields') or [], record['package'])
        if status != 'safe' or self.marker.read_bytes() != raw:
            return False
        self.latch.ensure()
        self.marker.unlink()
        self.marker = None
        self.protected = False
        self.latch.private_nonce = None
        self.completed.clear()
        self.notified = False
        return True

    async def fill(self, phone, items):
        status = await self.broker('app-input', phone.get('activityName'), items, self.package)
        if status == 'cancelled':
            raise PrivateHandoff('本机私密填写已取消。')
        if status != 'filled':
            self.mark(phone, items, 'possible_write')
            await self.handoff(self.package)

    async def broker(self, op, activity, items, package):
        ctx = self.context
        binding = dict(displayId=self.display_id, package=package, fields=items, controlFile=self.control,
                       cancelFile=ctx.get('cancelFile'), holdFile=ctx['holdFile'], holdNonce=self.nonce)
        if activity and ACTIVITY.fullmatch(activity):
            binding['activity'] = activity
        if self.device.startswith(('http://', 'https://')):
            binding['deviceUrl'] = self.device
            if self.token_file:
                binding['tokenFile'] = str(Path(self.token_file).resolve())
        else:
            binding['serial'] = self.device
        encoded = base64.urlsafe_b64encode(json.dumps(binding, separators=(',', ':')).encode()).decode().rstrip('=')
        self.latch.ensure()
        try:
            proc = await asyncio.create_subprocess_exec(
                ctx['brokerPath'], op, ctx['owner'], package, ','.join(item['key'] for item in items) or '-', encoded,
                stdin=asyncio.subprocess.DEVNULL, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        except (KeyError, OSError):
            return 'manual'
        job = asyncio.create_task(proc.communicate())
        try:
            while not job.done():
                await asyncio.wait({job}, timeout=.25)
                self.latch.ensure()
            raw, _ = await job
            try:
                status = json.loads(raw[:4096])['status']
            except (ValueError, KeyError, TypeError):
                status = 'manual'
            return status if proc.returncode == 0 else 'manual'
        finally:
            if proc.returncode is None:
                proc.kill()
            await asyncio.shield(job)

    @staticmethod
    def can_click(node):
        if not node or node.get('paPrivate') or not node.get('visible', True):
            return False
        visible = [str(node.get(k) or '').strip() for k in ('text', 'contentDescription', 'hint')]
        return any(NAVIGATION.fullmatch(label) for label in visible) and not PROTECTED.search(str(node.get('guardLabel') or ''))

    def guard_screenshots(self):
        original = self.driver.screenshot

        async def screenshot(*args, **kwargs):
            self.latch.ensure()
            if self.protected:
                return PRIVATE_IMAGE
            # Discard the buffered bytes if an app navigated before or during capture.
            for before in (True, False):
                data = await self.driver.get_ui_tree(filter=False)
                if not isinstance(data, dict) or data.get('degraded') is True or not isinstance(data.get('a11y_tree'), dict) or not (data.get('phone_state') or {}).get('packageName'):
                    return await self.unchecked_screenshot(original, args, kwargs)
                fields = self.fields(data)
                if fields and not self.blank_only(fields):
                    self.mark(data['phone_state'])
                    self.screenshot_changed = True
                    return PRIVATE_IMAGE
                if before:
                    image = await original(*args, **kwargs)
                self.latch.ensure()
            return image

        self.driver.screenshot = screenshot

    async def unchecked_screenshot(self, original, args, kwargs):
        """No fresh tree to check the page with: only `screen_check` (OCR on this Mac) may let the screenshot out."""
        if not self.screen_check or self.protected:
            return PRIVATE_IMAGE
        image = await original(*args, **kwargs)
        self.latch.ensure()
        return image if await self.screen_check(image) else PRIVATE_IMAGE
