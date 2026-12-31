"""Mediate private Android input before observations reach models or artifacts."""
import asyncio
import base64
from contextlib import nullcontext
import copy
import json
import os
from pathlib import Path
import re
import tempfile
from urllib.parse import urlsplit
from uuid import uuid4

from mobile_trace import HumanVerification, ManualTakeover
from policy import PROTECTED, same_ui_page


class PrivateHandoff(HumanVerification):
    """A private page needs a person, without sending its contents to the agent."""
    @property
    def rule_code(self):
        return 'private_input'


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
UNSUPPORTED = re.compile(
    r'银行卡|信用卡|安全码|支付|付款密码|资金密码|交易密码|收款账号|助记词|私钥|图形验证码|图片验证码|门牌号|出生日期|社保号|'
    r'cv[vcd]|captcha|credit.?card|bank.?card|card.?number|security.?code|secret.?key|private.?key|mnemonic|(?:seed|recovery).?phrase|\bpin\b',
    re.I,
)
PAYMENT_SECRET = re.compile(
    r'银行卡|信用卡|安全码|支付密码|付款密码|资金密码|交易密码|收款账号|助记词|私钥|锁屏密码|社保号|'
    r'cv[vcd]|credit.?card|bank.?card|card.?number|security.?code|secret.?key|private.?key|mnemonic|(?:seed|recovery).?phrase|\bpin\b',
    re.I,
)
PRIVATE_GATE = re.compile(
    r'(?:输入|验证).{0,6}(?:支付密码|付款密码|资金密码|交易密码|银行卡号?|信用卡号?|安全码|锁屏密码|(?<![a-z])PIN(?:\b|码)|私钥|助记词)|'
    r'支付密码验证|付款密码验证|资金密码验证|银行卡验证|信用卡安全码|助记词|'
    r'(?:请?输入|验证|enter (?:your |the )?)\s*(?:pin\b|cv[vcd]\b|private key|secret key|mnemonic|seed phrase|recovery phrase|card number)|'
    r'(?:payment|transaction) (?:password|pin)|card security code',
    re.I,
)
RAW_PII_TEXT = re.compile(
    r'^(?:(?:\+?86[ -]?)?1[3-9]\d[ -]?\d{4}[ -]?\d{4}|[^@\s]+@[^@\s]+\.[^@\s]+|'
    r'\d{15,19}[\dxX]?|(?:\d{4}[ -]){3}\d{3,7}|'
    r'(?:[\u4e00-\u9fff]{2,}(?:省|市|区|县|街道)){1,3}[\u4e00-\u9fff0-9]{1,20}(?:路|街|道|巷|弄|大厦|小区|花园|广场)\s*\d+\s*(?:号|室|栋|单元|楼).*|'
    r'[\u4e00-\u9fff0-9]{2,20}(?:路|街|道|巷|弄)\s*\d+\s*号[\u4e00-\u9fff0-9A-Za-z\s-]{0,24}(?:\d+\s*(?:室|房|单元|号楼|栋|层)|[A-Za-z0-9]+(?:栋|座|单元).*))$',
    re.I,
)
EMBEDDED_PII = re.compile(
    r'(?<!\d)1[3-9]\d[ -]?\d{4}[ -]?\d{4}(?!\d)|[^@\s]+@[^@\s]+\.[A-Za-z]{2,}|(?<!\d)\d{15,19}[\dxX]?(?!\d)|(?:\d{4}[ -]){3}\d{3,7}',
    re.I,
)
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


def field_kind(node, nearby='', typed=()):
    if not editable(node):
        return None
    label = ' '.join(str(node.get(k) or '') for k in ('hint', 'contentDescription', 'labeledByText'))
    label += ' ' + str(node.get('resourceId') or '').rsplit('/', 1)[-1]
    text = str(node.get('text') or '')
    if node.get('isShowingHintText') or re.match(r'^(?:请输入|请填写|输入|填写|Enter (?:your|the) )', text, re.I):
        label += ' ' + text
    if PAYMENT_SECRET.search(label) or PAYMENT_SECRET.search(nearby):
        return 'payment_gate'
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
    stripped = text.strip()
    if stripped and stripped not in typed and RAW_PII_TEXT.match(stripped):
        return 'manual'
    return None


def _short_label(node):
    if not isinstance(node, dict) or node.get('isVisibleToUser') is False or editable(node):
        return ''
    parts = []

    def collect(cur):
        if not isinstance(cur, dict) or cur.get('isVisibleToUser') is False:
            return True
        if editable(cur):
            return False
        val = str(cur.get('text') or cur.get('contentDescription') or '').strip()
        if val:
            parts.append(val)
        for ch in cur.get('children') or ():
            if not collect(ch):
                return False
        return True

    if not collect(node) or len(parts) != 1:
        return ''
    return parts[0] if len(parts[0]) <= 32 else ''


def private_fields(root, typed=()):
    found = []
    web_prompts = []
    protected_gate = []

    def walk(node, web=False, nearby=''):
        if not isinstance(node, dict) or node.get('isVisibleToUser') is False:
            return
        web = web or bool(WEB.search(str(node.get('className') or '')))
        prompt = str(node.get('text') or node.get('contentDescription') or '').strip()
        if not editable(node) and len(prompt) < 100 and PRIVATE_GATE.search(prompt):
            protected_gate.append((node, 'payment_gate', web))
        key = field_kind(node, nearby, typed)
        if key:
            found.append((node, key, web))
        elif web and not editable(node):
            if len(prompt) < 80 and re.search(r'请(?:输入|填写)|enter (?:your|the)', prompt, re.I) and (
                    metadata_kind(prompt) or PAYMENT_SECRET.search(prompt)):
                gate = 'payment_gate' if (PRIVATE_GATE.search(prompt) or PAYMENT_SECRET.search(prompt)) else 'web_prompt'
                web_prompts.append((node, gate, True))
        children = [c for c in (node.get('children') or ()) if isinstance(c, dict) and c.get('isVisibleToUser') is not False]
        previous = ''
        for idx, child in enumerate(children):
            # A bare edit control (or a wrapper <div> around it) may have its label in the preceding sibling.
            # Android still verifies the semantics independently before allowing a bound write.
            inherited = previous if previous else (nearby if idx == 0 and not prompt else '')
            walk(child, web, inherited)
            previous = _short_label(child)
    walk(root)
    if protected_gate:
        return protected_gate + found
    return found or web_prompts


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


PLACEHOLDER_TEXT = re.compile(r'^(?:请输入|请填写|输入|填写|Enter (?:your|the) |\+\d{1,4}$)', re.I)
MASKED_TEXT = re.compile(
    r'^(?:(?:\+?\d{1,4}[ -]?)?\d{2,3}\*{3,6}\d{2,4}|'
    r'[A-Za-z0-9._-]{1,8}\*{2,8}(?:@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|[A-Za-z0-9]{1,4}))$'
)
PASSWORD_MASK_CHARS = frozenset('•●*·')
HINT_SCRUB = re.compile(r'[^@\s]+@[^@\s]+|(?:\d[ -]?){3,}')


def _public_key(key):
    return 'manual' if key in ('payment_gate', 'web_prompt') else key


def password_field(node, key):
    input_type = node.get('inputType')
    input_type = input_type if type(input_type) is int else 0
    return key == 'app_password' or bool(node.get('isPassword')) or input_type & 0xfff in (0x81, 0x91, 0xe1, 0x12)


def hard_gate_field(node, key):
    if key == 'payment_gate':
        return True
    meta = ' '.join(str(node.get(k) or '') for k in ('text', 'hint', 'contentDescription', 'labeledByText', 'resourceId'))
    if key == 'web_prompt' or not editable(node):
        return bool(PRIVATE_GATE.search(meta) or PAYMENT_SECRET.search(meta))
    return bool(PRIVATE_GATE.search(meta) or PAYMENT_SECRET.search(meta))


def sanitize_focused(phone):
    focused = phone.get('focusedElement') if isinstance(phone, dict) else None
    if isinstance(focused, dict) and (editable(focused) or phone.get('isEditable')):
        focused.update(text='', hint='', contentDescription='')


def lock_private_fields(fields, phone=None):
    """Lock passive sign-in/verification/masked boxes in-place so multi-step browsing and search stay usable."""
    for node, key, _ in fields:
        if key != 'web_prompt':
            label = _public_key(key)
            node.update(text='', hint=f'[{label} 输入框：不自动填写]', contentDescription='', paPrivate=True,
                        isEditable=False, editable=False, isClickable=False, isFocusable=False)
    sanitize_focused(phone)


def _collect_private_values(fields, typed=()):
    """Collect raw non-placeholder sensitive values from detected fields before in-place redaction."""
    values = set()
    for node, _, _ in fields:
        text = str(node.get('text') or '').strip()
        hint = str(node.get('hint') or '').strip()
        if (text and text not in typed and len(text) >= 2
                and node.get('isShowingHintText') is not True
                and not (hint and text == hint)
                and not MASKED_TEXT.fullmatch(text)
                and not PLACEHOLDER_TEXT.match(text)):
            values.add(text)
        for prop in ('text', 'hint', 'contentDescription', 'labeledByText'):
            raw = str(node.get(prop) or '')
            if not raw or raw.strip() in typed:
                continue
            for match in EMBEDDED_PII.finditer(raw):
                matched = match.group(0).strip()
                if matched and matched not in typed:
                    values.add(matched)
    return sorted(values, key=len, reverse=True)


def _scrub_echoed_text(value, secret_values, typed):
    if not isinstance(value, str) or not value:
        return value
    stripped = value.strip()
    if not stripped or stripped in typed:
        return value
    if RAW_PII_TEXT.match(stripped):
        return '[私密资料已隐藏]'
    cleaned = EMBEDDED_PII.sub('[私密资料已隐藏]', value)
    for secret in secret_values:
        if secret in cleaned:
            cleaned = cleaned.replace(secret, '[私密资料已隐藏]')
    return cleaned


def redact_echoed_pii(root, secret_values=(), typed=(), phone=None):
    """Scrub echoed private values in parent/sibling nodes across the view-only tree."""
    def walk(node):
        if not isinstance(node, dict):
            return
        for prop in ('text', 'hint', 'contentDescription', 'labeledByText'):
            if prop in node and isinstance(node[prop], str):
                node[prop] = _scrub_echoed_text(node[prop], secret_values, typed)
        for child in node.get('children') or ():
            if isinstance(child, dict):
                walk(child)
    walk(root)
    focused = phone.get('focusedElement') if isinstance(phone, dict) else None
    if isinstance(focused, dict):
        for prop in ('text', 'hint', 'contentDescription', 'labeledByText'):
            if prop in focused and isinstance(focused[prop], str):
                focused[prop] = _scrub_echoed_text(focused[prop], secret_values, typed)


def redact_private_fields(fields, phone=None):
    """Redact filled personal values in-place during conservative/view-only runs without aborting the task."""
    for node, key, _ in fields:
        label = _public_key(key)
        node.update(text='[私密资料已隐藏]', hint=f'[{label} 输入框：已隐藏]', contentDescription='', paPrivate=True,
                    isEditable=False, editable=False, isClickable=False, isFocusable=False)
    sanitize_focused(phone)


def trigger_summary(fields):
    """What made a page private, without any value: the field kind and its static metadata only."""
    out = []
    for node, key, web in fields[:8]:
        resource = node.get('resourceId')
        cls = node.get('className')
        input_type = node.get('inputType')
        raw_hint = HINT_SCRUB.sub('[REDACTED]', str(node.get('hint') or '').strip())[:30]
        out.append(dict(key=_public_key(key), web=web, editable=(key != 'web_prompt' and (editable(node) or key == 'manual')),
                        className=cls if isinstance(cls, str) and IDENTIFIER.fullmatch(cls) else '',
                        resourceId=resource if isinstance(resource, str) and RESOURCE.fullmatch(resource) else '',
                        inputType=input_type if type(input_type) is int else None,
                        hint=raw_hint))
    return out


class PrivateInput:
    PRIVACY_CHECK_TIMEOUT_SEC = 15.0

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
        self.last_clean_tree = None
        self.live_io = None
        self.expected_packages = None
        self.privacy_check_timeout_sec = self.PRIVACY_CHECK_TIMEOUT_SEC
        self.last_frame_clean = True
        self.on_state_change = None
        self.last_trigger = None
        # Text the agent typed came from the task, not from the phone: it never makes a page private.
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

    def record_trigger(self, phone):
        trace = self.latch.trace
        if trace and self.last_trigger is not None:
            try:
                path = trace.root / 'private-trigger.json'
                path.write_text(json.dumps(
                    dict(package=str((phone or {}).get('packageName') or ''), fields=self.last_trigger), ensure_ascii=False))
                path.chmod(0o600)
            except OSError:
                pass

    def mark(self, phone, items=(), phase='possible_write'):
        self.protected = True
        self.last_clean_tree = None
        if self.on_state_change:
            self.on_state_change()
        self.hide_evidence()
        self.record_trigger(phone)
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

    def has_hard_gate(self, fields):
        return any(hard_gate_field(node, key) for node, key, _ in fields)

    def _metadata_has_untyped_pii(self, node):
        for prop in ('hint', 'contentDescription', 'labeledByText'):
            val = str(node.get(prop) or '').strip()
            if val and val not in self.typed and (EMBEDDED_PII.search(val) or RAW_PII_TEXT.match(val)):
                return True
        return False

    def passive_field(self, node, key):
        if hard_gate_field(node, key):
            return False
        if key == 'web_prompt':
            for prop in ('text', 'hint', 'contentDescription', 'labeledByText'):
                val = str(node.get(prop) or '').strip()
                if val and val not in self.typed and (EMBEDDED_PII.search(val) or RAW_PII_TEXT.match(val)):
                    return False
            return True
        if self._metadata_has_untyped_pii(node):
            return False
        text = str(node.get('text') or '').strip()
        if not text:
            return True
        if EMBEDDED_PII.search(text) or RAW_PII_TEXT.match(text):
            return self.agent_typed(node)
        if self.agent_typed(node):
            return True
        is_pwd = password_field(node, key)
        if is_pwd and set(text) <= PASSWORD_MASK_CHARS:
            return False
        hint = str(node.get('hint') or '').strip()
        if node.get('isShowingHintText') is True or (hint and text == hint):
            return not is_pwd or bool(PLACEHOLDER_TEXT.match(text) or node.get('isShowingHintText') is True)
        if not is_pwd and MASKED_TEXT.fullmatch(text):
            return True
        if PLACEHOLDER_TEXT.match(text):
            return True
        return False

    def passive_only(self, fields):
        # In any non-form-fill task, empty/hint/masked sign-in or OTP boxes hold no unmasked user data:
        # lock them in-place and keep browsing/searching instead of treating the page as a private handoff.
        return (bool(fields) and not self.fill_only and not self.protected
                and all(self.passive_field(node, key) for node, key, _ in fields))

    def allow_screenshot(self, fields):
        return not fields or self.passive_only(fields)

    def agent_typed(self, node):
        return str(node.get('text') or '').strip() in self.typed

    async def observe(self, data):
        self.latch.ensure()
        data = copy.deepcopy(data)
        phone = data['phone_state']
        fields = self.fields(data)
        if not fields and not self.protected:
            self.last_frame_clean = True
            return data
        if self.passive_only(fields):
            self.last_frame_clean = True
            lock_private_fields(fields, phone)
            return data
        self.last_frame_clean = False
        if fields:
            current = phone['packageName']
            if self.has_hard_gate(fields):
                self.mark(phone)
                await self.handoff(current)
            if self.view_only and not self.protected:
                secrets = _collect_private_values(fields, self.typed)
                self.record_trigger(phone)
                redact_private_fields(fields, phone)
                redact_echoed_pii(data['a11y_tree'], secrets, self.typed, phone)
                return data
            if self.view_only:
                if not self.marker:
                    known = [binding_item(node, key, current) for node, key, web in fields if key not in ('manual', 'payment_gate', 'web_prompt') and not web]
                    unique = all(known) and len({item['key'] for item in known}) == len(known)
                    self.mark(phone, known if unique else [])
                return scrub_screen(data, fields)
            if current != self.package or SYSTEM.search(current) or BROWSER.search(current) or any(
                    web or key in ('manual', 'payment_gate', 'web_prompt') or node.get('packageName') not in (None, '', current)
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
        self.last_trigger = None
        root = data['a11y_tree']
        fields = private_fields(root, self.typed)
        if fields:
            self.last_trigger = trigger_summary(fields)
            return fields
        phone = data['phone_state']
        focused = phone.get('focusedElement') or {}
        focused_kind = isinstance(focused, dict) and field_kind(
            {**focused, 'isEditable': editable(focused) or bool(phone.get('isEditable'))},
            typed=self.typed,
        )
        if focused_kind:
            key = 'payment_gate' if focused_kind == 'payment_gate' else 'manual'
            self.last_trigger = [dict(trigger_summary([(focused, key, False)])[0], focused=True, editable=True)]
            return [(focused, key, False)]
        if self.fill_only:
            def visible_edits(node):
                if not isinstance(node, dict) or node.get('isVisibleToUser') is False:
                    return
                if editable(node):
                    yield node
                for child in node.get('children') or ():
                    yield from visible_edits(child)
            edits = [(node, 'manual', False) for node in visible_edits(root)]
            if edits:
                self.last_trigger = trigger_summary(edits)
            return edits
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
        self.last_clean_tree = None
        if self.on_state_change:
            self.on_state_change()
        self.latch.private_nonce = None
        self.completed.clear()
        self.notified = False
        return True

    async def fill(self, phone, items):
        if self.on_state_change:
            self.on_state_change()
        try:
            status = await self.broker('app-input', phone.get('activityName'), items, self.package)
        finally:
            if self.on_state_change:
                self.on_state_change()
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
                self.last_clean_tree = None
                return PRIVATE_IMAGE
            # Discard the buffered bytes if an app navigated before or during capture.
            first_data = last_data = None
            from public_result_ocr import INTERNAL_TREE_CHECK
            for before in (True, False):
                check = 'privacy_before' if before else 'privacy_after'
                with self.live_io.trace.span('observe', check) if self.live_io else nullcontext() as privacy_span:
                    token = INTERNAL_TREE_CHECK.set(True)
                    try:
                        data = self.live_io.take_before() if before and self.live_io is not None else None
                        if data is None:
                            if self.live_io is None and self.privacy_check_timeout_sec:
                                try:
                                    async with asyncio.timeout(self.privacy_check_timeout_sec):
                                        data = await self.driver.get_ui_tree(filter=False)
                                except TimeoutError:
                                    self.last_clean_tree = None
                                    if self.on_state_change:
                                        self.on_state_change()
                                    raise
                            else:
                                data = await self.driver.get_ui_tree(filter=False)
                        elif privacy_span is not None:
                            privacy_span.row['source'] = 'fresh_tool_read'
                    finally:
                        INTERNAL_TREE_CHECK.reset(token)
                    if not isinstance(data, dict) or data.get('degraded') is True or not isinstance(data.get('a11y_tree'), dict) or not (data.get('phone_state') or {}).get('packageName'):
                        self.last_clean_tree = None
                        return PRIVATE_IMAGE
                    fields = self.fields(data)
                if fields and not self.allow_screenshot(fields):
                    self.last_clean_tree = None
                    if self.has_hard_gate(fields):
                        self.mark(data['phone_state'])
                        self.screenshot_changed = True
                        await self.handoff(data['phone_state']['packageName'])
                    if self.view_only and not self.protected:
                        self.record_trigger(data['phone_state'])
                        return PRIVATE_IMAGE
                    self.mark(data['phone_state'])
                    self.screenshot_changed = True
                    return PRIVATE_IMAGE
                if before:
                    first_data = data
                    image = await original(*args, **kwargs)
                else:
                    last_data = data
                self.latch.ensure()
            same_page = (
                first_data is not None and last_data is not None
                and 'snapshotAgeMs' not in first_data and 'snapshotAgeMs' not in last_data
                and same_ui_page(first_data, last_data)
            )
            self.last_clean_tree = last_data if same_page else None
            return image

        self.driver.screenshot = screenshot
