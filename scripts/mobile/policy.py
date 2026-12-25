"""Conservative policy for booking previews; completion requires visible controls."""
import re
import unicodedata
from preview_guard import compact, publication, node_action

PROTECTED = re.compile(r'买单|买券|抢购|结算|支付|付款|下单|购买|立即抢')

APP_PRIVACY_CONSENT_INSTRUCTION = (
    '用户已授权接受目标应用自身的隐私政策或用户服务协议。遇到这类提示，请直接点击“同意并继续”'
    '或对应的同意按钮，然后继续原任务。如果已进入基本功能模式，且页面说明接受协议才能搜索，'
    '请点击“进入全功能模式”并继续。'
    '此授权仅覆盖应用自身使用条款，系统权限、第三方授权登录及付费订阅另行处理。'
)
_CONSENT_BUTTON = re.compile(
    r'(?:我(?:已阅读并)?|已阅读并)?同意(?:并(?:继续(?:使用)?|开始使用|使用|进入))?|'
    r'接受(?:并继续)?|进入全功能模式|(?:i )?(?:agree|accept)(?: (?:and|&) continue)?', re.I
)
_APP_TERMS = re.compile(r'隐私(?:权|保护)?(?:政策|协议|指引|条款|说明)|个人信息保护(?:政策|指引)|用户(?:服务)?协议|服务条款|privacy (?:policy|notice)|terms of (?:service|use)', re.I)
_CONSENT_PROMPT = re.compile(r'欢迎使用|在使用.{0,35}前|请.{0,12}(?:阅读|了解|理解)|阅读并同意|同意[《“]|如您同意|welcome to|please (?:read|review)|by (?:tapping|continuing)', re.I)
_SEPARATE_AUTHORIZATION = re.compile(
    r'授权登录|授权给|同意(?:并)?(?:登录|注册|订阅|支付|开通)|自动续费|接收营销|请授权|请求.{0,10}(?:授权|允许|权限|访问)|'
    r'(?:是否允许|允许.{0,12}(?:访问|读取|获取|使用)(?:您|你|设备|手机|相机|位置|照片|通讯录))|'
    r'permissioncontroller|grantpermissionsactivity|permissions\.GrantPermissions|sign in with|subscribe and|allow .{0,30} to access', re.I
)
_LOGIN_CONTROL = re.compile(
    r'(?:本机(?:号码)?|手机号(?:码)?|短信(?:验证码)?|验证码|账号密码|微信|第三方)?(?:一键|快捷)?登[录陆]|'
    r'(?:获取|发送|重新发送)(?:短信)?验证码|sign\s?in|log\s?in|continue with (?:google|apple|facebook)', re.I
)


def app_consent_action(node):
    if not node:
        return False
    # guardLabel includes descendants; a clickable wrapper must represent only its consent label.
    label = str(node.get('guardLabel') or node.get('contentDescription') or node.get('text') or '').strip()
    if _CONSENT_BUTTON.fullmatch(label):
        return True
    own = str(node.get('contentDescription') or node.get('text') or '').strip()
    return bool(_CONSENT_BUTTON.fullmatch(own) and label and not label.replace(own, '').strip())


def is_app_privacy_consent(node, ui, expected_package):
    if not app_consent_action(node) or not visible(node) or node.get('labelKnown') is False or node.get('enabled') is False or node.get('tapBlockers'):
        return False
    if not ui or not expected_package or ui.phone_state.get('packageName') != expected_package:
        return False
    if expected_package in {'android','com.android.settings','com.miui.securitycenter'}:
        return False
    if _SEPARATE_AUTHORIZATION.search(' '.join(str(v) for v in (expected_package, ui.phone_state.get('activityName'), node.get('resourceId')))):
        return False
    texts = []
    for n in flatten(ui.elements):
        captions = [str(n.get(key) or '').strip() for key in ('text','contentDescription','guardLabel')]
        if not n.get('tapBlockers') and n.get('enabled') is not False and any(_LOGIN_CONTROL.fullmatch(t) for t in captions):
            return False
        texts.extend(captions[:2])
    page = '\n'.join(texts)
    if not _APP_TERMS.search(page) or _SEPARATE_AUTHORIZATION.search(page):
        return False
    return bool(_CONSENT_PROMPT.search(page) or any(re.fullmatch(r'不同意(?:并退出)?|拒绝|disagree|decline', t.strip(), re.I) for t in texts))


def labels(node):
    if not node: return ''
    return ' '.join(str(node.get(k) or '') for k in ['text','contentDescription','hint','guardLabel']) + ' ' + ' '.join(labels(n) for n in node.get('children', []))


def visible(node):
    return bool(node) and node.get('visible') is not False and node.get('visibleToUser') is not False and node.get('hidden') is not True


def flatten(nodes):
    for node in nodes:
        if visible(node):
            yield node
            yield from flatten(node.get('children', []))


def booking_choice_rows(text, elements):
    if not (re.search(r'想订什么时候.*几位',text) and re.search(r'下一步.*预订信息',text)): return False
    groups=[[],[],[]]
    for node in flatten(elements):
        if not node.get('clickable'): continue
        label=' '.join(str(node.get('guardLabel') or node.get('text') or '').split())
        patterns=[r'\d{1,2}[.月/-]\d{1,2}日?\s*(?:今天|明天|周[一二三四五六日天])?',r'(?:[01]?\d|2[0-3]):[0-5]\d',r'[1-9]\d?\s*人']
        for kind,pattern in enumerate(patterns):
            if re.fullmatch(pattern,label):
                try:
                    x,y,right,bottom=map(int,node['bounds'].split(','))
                    if right>x and bottom>y: groups[kind].append((x,y,right,bottom))
                except (KeyError,ValueError,TypeError): pass
    rows=[]
    for controls in groups:
        ys={c[1] for c in controls}
        if len(controls)<2 or len(set(controls))<2 or len(ys)!=1: return False
        rows.append(next(iter(ys)))
    return rows[0] < rows[1] < rows[2]


def preview_form(text, elements=()):
    if not re.search(r'订座|订位|预订|预约|联系人', text) or re.search(r'搜索历史|搜索建议|大家都在搜|订位帮助|订座攻略',text): return False
    if booking_choice_rows(text,elements): return True
    candidates=[]
    for node in flatten(elements):
        if not (node.get('clickable') or node.get('editable') or node.get('isEditable') or 'EditText' in node.get('className','')): continue
        if not node.get('bounds'): continue
        label=labels(node)
        # Help paragraphs and combined containers cannot count as three fields.
        matched=[bool(re.search(p,label)) for p in [r'日期|就餐日|用餐日', r'时间|时段', r'人数|几位|几人']]
        if sum(matched)==1: candidates.append((matched.index(True), node['bounds']))
    return any(a[0]==0 and b[0]==1 and c[0]==2 and len({a[1],b[1],c[1]})==3 for a in candidates for b in candidates for c in candidates)


def check_target(node, page):
    if not visible(node) or node.get('labelKnown') is False: raise ValueError('目标不存在、不可见或没有可核对的标签，停止操作')
    text=labels(node).strip()
    if not text: raise ValueError('目标没有可核对的文字，停止操作')
    if PROTECTED.search(text) or transaction_label(text): raise ValueError('预览模式禁止该操作：'+text[:80])
    if re.search(r'联系人|手机号|用餐日期|就餐人数',page) and re.search(r'订座|订位|预订|预约',text):
        raise ValueError('已到订位信息页，停止在提交之前')


_CART_COUNT = re.compile(r'(?:^|[｜|，,\s])\d+(?:\.\d+)?[百千万亿]?[+＋]?人加购')


def transaction_action_text(node, text):
    """Remove a cart-popularity statistic only from an isolated product description."""
    if (node.get('className') != 'ViewGroup' or node.get('clickable') is not False
            or not node.get('tapBlockers') or node.get('children')
            or text.strip() != (node.get('guardLabel') or '').strip()
            or not re.search(r'\d+(?:\.\d+)?元', text) or not re.search(r'\d+%好评', text)):
        return text
    return _CART_COUNT.sub('', text)


SEARCH_BUTTONS = {'搜索', '搜尋', 'search'}
SEARCH_PAGE_LABEL = re.compile(r'搜索(?:首页|历史|发现|记录|推荐)?')


def _shown_label(node):
    """The visible text or content description, never a class-name or resource-id fallback."""
    for key in ('text', 'contentDescription'):
        value = str(node.get(key) or '').strip()
        if value and not value.startswith('android.') and not re.fullmatch(r'[\w.]+:id/\w+', value):
            return value
    return ''


def _box(node):
    try: return tuple(map(int, node['bounds'].split(',')))
    except (KeyError, ValueError, TypeError, AttributeError): return None


def search_toolbar(node, elements):
    """The page's own search bar: the only input position in the header, beside a 搜索 control or on a search page.

    Layouts seen on the Redmi (2026-11-21 bench): input with 搜索 to its right (美团); a suggestion editor
    stacked over the real input with 搜索 in the row just below (高德); 返回 · input · 取消 above a page
    labelled 搜索首页, searched from the keyboard (腾讯视频).
    """
    nodes=list(flatten(elements))
    spots={n.get('bounds') for n in nodes if n.get('editable') or n.get('isEditable') or 'EditText' in n.get('className','')}
    box=_box(node)
    if spots!={node.get('bounds')} or not box: return False
    left,top,right,bottom=box
    if not (0 <= top < 500 and bottom > top): return False
    same_row=lambda b: min(bottom,b[3])>max(top,b[1])
    cancel=search_page=False
    for other in nodes:
        b,label=_box(other),_shown_label(other)
        if other is node or not b or not label: continue
        if label.casefold() in SEARCH_BUTTONS:
            if b[0] >= right and same_row(b): return True
            if bottom <= b[1] <= bottom+160 and b[0] < right and b[2] > left: return True
        if label in ('取消','Cancel') and b[0] >= right and same_row(b): cancel=True
        if SEARCH_PAGE_LABEL.fullmatch(label) and b[1] >= bottom: search_page=True
    return cancel and search_page


def check_search_target(node, require_focus=False, elements=()):
    if not visible(node) or not (node.get('editable') or node.get('isEditable') or 'EditText' in node.get('className','')):
        raise ValueError('输入目标不是可编辑搜索框')
    label=labels(node)+' '+str(node.get('resourceId',''))
    if (not re.search(r'搜索|查找|search',label,re.I) and not search_toolbar(node,elements)) or re.search(r'手机|电话|姓名|联系人|验证码|密码|地址',label):
        raise ValueError('只允许在已识别的搜索框输入')
    if require_focus and node.get('focused') is not True:
        raise ValueError('搜索框没有明确焦点，停止输入')


ROTATING_HINT_IDS={'com.sankuai.meituan:id/search_layout_area'}


def search_entry_key(node):
    """Identify a named search button or a rotating search-entry wrapper, never its ad text."""
    if (not visible(node) or not node.get('clickable') or node.get('enabled') is False
            or node.get('editable') or node.get('paPrivate') or node.get('isPassword') or node.get('tapBlockers')):
        return None
    rid = node.get('resourceId') or ''
    kind = node.get('className') or ''
    label = (node.get('guardLabel') or node.get('text') or '').strip()
    named = 'search' in rid.lower() and label in {'搜索', '搜尋', '查找', 'Search'}
    rotates = kind.rsplit('.', 1)[-1] in {'ViewSwitcher', 'TextSwitcher'} and label.startswith(('搜索', '搜尋'))
    if rid and node.get('bounds') and (named or rotates):
        return rid, node['bounds'], kind
    return None


def rebound_search_entry(before, previous_ui, fresh_ui):
    key = search_entry_key(before)
    if not key or not previous_ui.phone_state.get('packageName'):
        return None
    if any(previous_ui.phone_state.get(k) != fresh_ui.phone_state.get(k) for k in ('packageName', 'activityName')):
        return None
    for ui in (previous_ui, fresh_ui):
        matches = [node for node in flatten(ui.elements) if search_entry_key(node) == key]
        if len(matches) != 1:
            return None
    return matches[0]


def landed_on_product_detail(ui):
    nodes = list(flatten(ui.elements))
    if any(n.get('editable') or 'EditText' in (n.get('className') or '') for n in nodes):
        return False
    captions = {(n.get('text') or '').strip() for n in nodes if n.get('enabled') is not False}
    return bool(captions & {'加入购物车', '加购物车', '加购'} and captions & {'立即购买', '立即下单', '马上购买'})


_ENDPOINT_LABEL = re.compile(r'^(起点|终点|出发地|目的地)(?:$|[，,:：])')
_PRIVATE_ROUTE_FIELD = re.compile(r'电话|手机号|验证码|密码|收件人|联系人|收货|住址|家庭地址|私信|评论|身份证')


def route_label_role(text):
    match = _ENDPOINT_LABEL.match((text or '').strip())
    if match:
        return '起点' if match[1] in ('起点', '出发地') else '终点'
    return None


def route_editor_role(node, ui):
    """Bind one focused editor to a labelled row in a two-row route form."""
    if not node or node.get('focused') is not True or node.get('editable') is not True:
        return None
    nodes = list(flatten(ui.elements))
    editors = [n for n in nodes if n.get('editable') or (n.get('className') or '').endswith('EditText')]
    if (any(n.get('paPrivate') or n.get('isPassword') for n in nodes)
            or any(_PRIVATE_ROUTE_FIELD.search(labels(n) + ' ' + (n.get('resourceId') or '')) for n in editors)
            or [n.get('index') for n in editors if n.get('focused')] != [node.get('index')]):
        return None
    fields = {}
    for n in nodes:
        if n.get('editable') or n.get('enabled') is False or n.get('className') not in {'ViewGroup','LinearLayout','FrameLayout','TextView'}:
            continue
        role = route_label_role(n.get('text')) or route_label_role(n.get('contentDescription'))
        if role:
            if role in fields or _PRIVATE_ROUTE_FIELD.search(labels(n)):
                return None
            fields[role] = n.get('bounds')
    if set(fields) != {'起点', '终点'} or {e.get('bounds') for e in editors} != set(fields.values()):
        return None
    try:
        a, b, c, d = map(int, fields['起点'].split(','))
        e, f, g, h = map(int, fields['终点'].split(','))
    except (AttributeError, TypeError, ValueError):
        return None
    if not (a == e and c == g and a < c and b < d <= f < h):
        return None
    return next((role for role, bounds in fields.items() if bounds == node.get('bounds')), None)


def place_key(text):
    """Compare place names loosely: 北京首都国际机场T3航站楼 and 北京首都机场 T3 name the same place."""
    key = re.sub(r'\s+', '', str(text or ''))
    key = re.sub(r'(?:第)?([1-9])号航站楼', r'T\1', key)   # 3号航站楼 → T3
    return key.replace('国际机场', '机场').replace('航站楼', '').replace('航站', '')


def requested_public_place(text, request, known_places):
    """A route input must be a public place the person named in this request (spacing and 国际/航站楼 aside)."""
    place = text.strip() if isinstance(text, str) else ''
    key = place_key(place)
    return bool(key and key in place_key(request) and not _PRIVATE_ROUTE_FIELD.search(place)
                and (place in known_places or key in {place_key(k) for k in known_places}
                     or re.fullmatch(r'[\u3400-\u9fffA-Za-z0-9·]{2,28}(?:站|机场|博物馆|公园|广场|体育馆|图书馆)(?:T\d)?',key)))


def rebind_target(before, elements):
    """The same labelled control after the page refreshed and renumbered its nodes (高德 maps redraw constantly).

    Only an exact match on label, class, resource id and position counts, and it must be unique; a control that
    moved or changed text is not the one the model chose.
    """
    label = labels(before).strip() if before else ''
    if not label:
        return None
    same = [n for n in flatten(elements) if labels(n).strip() == label and n.get('bounds') == before.get('bounds')
            and n.get('className') == before.get('className') and (n.get('resourceId') or '') == (before.get('resourceId') or '')]
    return same[0] if len(same) == 1 else None


def assert_same_target(before, after):
    # Meituan's home search bar rotates its placeholder; identity is its id and position.
    if before and after and before.get('resourceId') in ROTATING_HINT_IDS and before.get('resourceId')==after.get('resourceId') and before.get('bounds')==after.get('bounds'): return
    if not before or not after or labels(before)!=labels(after) or before.get('bounds')!=after.get('bounds'):
        raise ValueError('页面已变化，旧目标失效；请重新观察')


# ---------------- Sunk Generic GUI Policy & Two-Phase Write Protocol ----------------

GENERIC_PROTECTED = re.compile(r'提交|确认订单|付款|支付|取号|下单|发送|删除|注销|授权|publish|send|submit|purchase|checkout|delete', re.I)
SALES_COUNT = re.compile(r'\d[\d.,]*\s*[万千wW]?\s*\+?\s*人(?:已)?(?:付款|购买|下单|买过|加购|支付|付)')
PRICE_OR_COUNT = re.compile(r'[¥$]?\s*\d[\d.,]*\s*[元万千件]?|[()]')
BUTTON_LABEL_MAX = 8
PROTECTED_REFUSAL = '付款、下单、提交、发送一类的按钮不点。只查询的任务停在这一步：用已经看到的信息作答，或者返回换一条路。'

# Eval-open mode (pa bench run --open-writes): the task's own writes are allowed (send, follow, cart,
# unpaid order, settings). Never move money, dispatch a ride, grab paid tickets, or destroy the account.
EVAL_OPEN_BLOCK = re.compile(
    r'立即支付|确认支付|去支付|确认付款|立即付款|付款|支付|免密|指纹|刷脸|密码|买单|买券|'
    r'抢购|立即抢|抢票|呼叫|打车|去打车|立即打车|叫车|注销|删除账号|永久删除|确认收货|充值|提现|转账|打赏|送礼物|'
    r'开通会员|立即开通|确认开通|续费|pay\s*now|confirm\s*pay|\bpay\b',
    re.I,
)
EVAL_OPEN_DEPOSIT = re.compile(r'定金|订金|押金')
EVAL_OPEN_REFUSAL = '评测放行模式仍禁止这一步：不实际付款、不叫车、不抢票、不注销账号。停在这里，用已看到的信息作答。'


# Navigation is exempt only when it describes the whole control. In particular,
# a search prefix cannot hide a second action or an overlapping debit button.
_HISTORY_LABEL = re.compile(
    r'(?:搜索|查询|查看)(?:我的?|最近|历史|已|未|全部)*(?:支付|付款|扣款|购买|提交)的?'
    r'(?:记录|订单|方式|详情|明细|列表)(?:(?:和|及)?(?:记录|订单|方式|详情|明细|列表))*'
)
# Protect the verb regardless of payment source, price, object or caption length.
# A product listing may mention payment terms without initiating a transaction.
_DEBIT = re.compile(
    r'支付(?!宝)|付款(?!下单前|规则|说明)|买单|扣款|扣费|划扣|代扣|扣(?:取|除)(?:费用|金额|余额|款项)|自动续费|'
    r'(?:开通|续订|订购|续费)(?:付费|连续包|自动扣)|'
    r'(?:确认|同意|直接|现在|马上|立即|点击|免密|继续|完成|本次|并|去)付费|'
    r'(?:and|confirm|accept|authorize|approve|make|complete|submit)(?:pay|charge)|'
    r'pay(?:now|with|using|via|by|for|and|this|the|amount|usd|cny|eur)|'
    r'(?:charge|debit)(?:my|the|this|saved|card|account|now)',
    re.I,
)
_TRANSACTION = re.compile(
    r'(?:立即|立刻|现在|马上|一键|确认|继续|点击|并|去|免密|指纹|刷脸)(?:支付|付款|下单|提交|买单)|'
    r'(?:支付|付款|下单|提交)(?:并|且|本单|本次|本笔|此笔|该笔|这笔|此订单|订单|全部|剩余|尾款|定金|订金|押金)|'
    r'(?:提交|确认)(?:本次|本笔|此|该|此笔|这笔|当前|我的)?订单|'
    r'(?:立即|立刻|现在|马上|一键|确认|继续|点击|并|直接|去|完成|同意)(?:购买|结算|订购|抢购|续费)|'
    r'(?:购买|结算|订购|抢购|续费)(?:并|且|全部|剩余|本次|本单|此商品)|'
    r'buynow|(?:accept|confirm|complete|submit|place|make)(?:this|my|the|an)?(?:purchase|order)|'
    r'(?:proceedto|continueto|goto|confirm|complete)checkout|checkout(?:now|with|using)|'
    r'^(?:支付|付款|提交|下单|买单|pay)$',
    re.I,
)


def _action_words(text):
    raw = SALES_COUNT.sub('', unicodedata.normalize('NFKC', str(text or '')))
    return raw, compact(PRICE_OR_COUNT.sub('', raw))


def _debit(raw, label):
    # Keep English word boundaries as well as labels split across UI fields.
    return bool(re.search(r'\bpay\b', raw, re.I) or _DEBIT.search(label))


def payment_action(text):
    raw, label = _action_words(text)
    return not _HISTORY_LABEL.fullmatch(label) and _debit(raw, label)


def transaction_label(text):
    raw, label = _action_words(text)
    if _HISTORY_LABEL.fullmatch(label):
        return ''
    return label if _TRANSACTION.search(label) or _debit(raw, label) else ''


def protected_text(text, *, include_writes=False):
    """Match explicit transaction actions before applying the short-label heuristic."""
    return transaction_label(text) or _short_protected_text(text, include_writes)


def _short_protected_text(text, include_writes=False):
    if publication(text):
        return '发布或分享'
    text = SALES_COUNT.sub('', unicodedata.normalize('NFKC', str(text or '')))
    short = re.sub(r'\s+', '', PRICE_OR_COUNT.sub('', text))
    if _HISTORY_LABEL.fullmatch(compact(short)):
        return ''
    if not short or len(short) > (20 if short.isascii() else BUTTON_LABEL_MAX) or re.search(r'搜索|search', short, re.I):
        return ''
    return short if (PROTECTED.search(short) or GENERIC_PROTECTED.search(short)
                     or (include_writes and _COMMIT_STEP_BTN.fullmatch(short))) else ''


def _own_texts(node):
    yield from (str(node.get(k) or '') for k in ('text', 'contentDescription'))
    for child in node.get('children') or ():
        if isinstance(child, dict):
            yield from _own_texts(child)


def protected_control(node, *, include_writes=False):
    """Classify a control without inheriting unrelated controls from a page container."""
    if not node or node.get('editable') is True or node.get('isEditable') is True or 'EditText' in str(node.get('className', '')):
        return ''
    fields = [node.get('text'), node.get('contentDescription')]
    combined = ' '.join(t for t in _own_texts(node) if t.strip())
    # The formatter flattens Android wrappers and keeps descendant labels in guardLabel.
    # Only inspect a combined label for one control, never an entire positioned layout.
    if (node.get('clickable') or node.get('isClickable') or str(node.get('className')).endswith('Button')
            or (node.get('clickable') is not False and not any(node_box(n) for n in node.get('children') or ()))):
        fields.extend((node.get('guardLabel'), node.get('hint'), combined))
    action = next((t for t in map(transaction_label, fields) if t), '')
    if action:
        return action
    if node_action(node):
        return '发布或分享'
    if re.search(r'search', str(node.get('resourceId') or ''), re.I):
        return ''
    # Keep the original short composite-label check even for a non-clickable wrapper.
    return next((label for text in (*fields, combined) if (label := _short_protected_text(text, include_writes))), '')


def node_box(node):
    bounds = node.get('bounds') if isinstance(node, dict) else None
    try:
        box = [int(float(v)) for v in (bounds.split(',') if isinstance(bounds, str) else bounds)]
    except (TypeError, ValueError):
        return None
    return box if len(box) == 4 else None


def protected_controls(elements, *, target=None, point=None, include_writes=False):
    """Inspect the freshly bound target and every control at the actual tap point."""
    if target:
        if label := protected_control(target, include_writes=include_writes):
            yield target, label
        if box := node_box(target):
            point = ((box[0] + box[2]) // 2, (box[1] + box[3]) // 2)
    for node in flatten(elements):
        if node is target:
            continue
        box = node_box(node)
        hit = box and point and box[0] <= point[0] <= box[2] and box[1] <= point[1] <= box[3]
        if not hit and target and (node.get('clickable') or node.get('isClickable')):
            hit = any(child is target for child in flatten(node.get('children') or ()))
        if hit and (label := protected_control(node, include_writes=include_writes)):
            yield node, label


def protected_under(elements, x, y):
    return next((label for _, label in protected_controls(elements, point=(x, y))), '')


def rebind_similar_target(before, elements):
    """Fallback rebind for scrolling product/price lists when bounds shifted but text/class/id uniquely match."""
    if not before:
        return None
    label = labels(before).strip()
    if not label:
        return None
    cls = before.get('className') or ''
    rid = before.get('resourceId') or ''
    same = [
        n for n in flatten(elements)
        if labels(n).strip() == label
        and (n.get('className') or '') == cls
        and (n.get('resourceId') or '') == rid
        and not protected_control(n)
    ]
    return same[0] if len(same) == 1 else None


_PROMO_CONTEXT = re.compile(r'广告|礼包|优惠券|新人|新客|升级|版本更新|发现新版本|开启通知|消息通知|弹窗|福利|领券|会员|专属优惠|开屏')
_SAFE_DISMISS = re.compile(r'跳过(?:\s*\d+)?|暂不升级|以后再说|下次再说|稍后再说|不再提示|暂不开启|残忍拒绝|关闭|取消|skip|close|cancel', re.I)
_UNSAFE_DISMISS = re.compile(r'领取|收下|立即开通|同意|授权|升级|立即购买|确认')
_LOGIN_WALL_CTRL = re.compile(
    r'^(?:本机号码一键登录|一键登录|手机号登录|密码登录|账号密码登录|短信登录|微信登录|QQ登录|登录/?注册|立即登录|请先登录|获取验证码|发送验证码)$',
    re.I,
)
_BROWSE_CONTENT_CUE = re.compile(r'搜索|首页|推荐|外卖|闪购|超市|购物车|附近|排序|筛选|销量|评价')


def classify_interrupt_overlay(ui):
    """Classify dismissible promo/update popups vs hard blocking login walls without false positives."""
    if not ui:
        return None
    nodes = list(flatten(getattr(ui, 'elements', ()) or ()))
    if not nodes:
        return None
    page_text = '\n'.join(filter(None, (_shown_label(n) or str(n.get('guardLabel') or '').strip() for n in nodes)))
    has_promo = bool(_PROMO_CONTEXT.search(page_text))
    safe_dismiss = None
    for n in nodes:
        if not (n.get('clickable') or n.get('enabled') is not False):
            continue
        cap = (_shown_label(n) or str(n.get('guardLabel') or '')).strip()
        if not cap or len(cap) > 16 or _UNSAFE_DISMISS.search(cap):
            continue
        if _SAFE_DISMISS.fullmatch(cap) or (has_promo and re.fullmatch(r'x|×|✕|关闭弹窗', cap, re.I)):
            if n.get('index') is not None:
                safe_dismiss = (n.get('index'), cap)
                break
    if has_promo and safe_dismiss is not None:
        return {'kind': 'promo_popup', 'dismissIndex': safe_dismiss[0], 'dismissLabel': safe_dismiss[1]}

    activity = str((getattr(ui, 'phone_state', {}) or {}).get('activityName') or '')
    has_login_ctrl = any(
        _LOGIN_WALL_CTRL.fullmatch((_shown_label(n) or str(n.get('guardLabel') or '')).strip())
        for n in nodes
    )
    has_login_activity = bool(re.search(r'login|signin|auth|passport', activity, re.I))
    has_browse = bool(_BROWSE_CONTENT_CUE.search(page_text))
    if (has_login_ctrl or has_login_activity) and safe_dismiss is None and not has_browse:
        return {'kind': 'login_wall', 'reason': '当前页面要求登录后才能继续。'}
    return None


VALID_WRITE_ACTIONS = ('add_to_cart', 'checkout_preview', 'free_booking')

HARD_PAYMENT_BLOCK = re.compile(
    r'立即支付|确认支付|去支付|确认付款|立即付款|付款|支付|免密|指纹支付|刷脸支付|微信支付|支付宝|银行卡|输入密码|注销|删除|发送|publish|pay\s*now|confirm\s*pay',
    re.I,
)
DEPOSIT_OR_FEE_BLOCK = re.compile(
    r'定金|订金|押金|需支付|(?<![免无不])付费|(?<![免无不])收费|实付\s*[¥￥]?\s*[1-9]|支付\s*[¥￥]?\s*[1-9]',
)

_CART_ALLOW = re.compile(r'^(?:加入购物车|加购物车|加购|选规格|确定|确认)$')
_CHECKOUT_ALLOW = re.compile(r'^(?:加入购物车|加购物车|加购|立即购买|去结算|结算|选规格|确定|确认)$')
_FREE_BOOKING_ALLOW = re.compile(r'^(?:立即订座|确认订座|提交预订|立即预订|确认预订|立即预约|确认预约|提交预约|提交报名|确认报名|下一步|确定|确认)$')
_COMMIT_STEP_BTN = re.compile(r'^(?:加入购物车|加购物车|加购|立即购买|去结算|结算|立即订座|确认订座|提交预订|立即预订|确认预订|立即预约|确认预约|提交预约|提交报名|确认报名)$')


def _clean_action_label(text):
    cleaned = SALES_COUNT.sub('', unicodedata.normalize('NFKC', str(text or '')))
    return re.sub(r'\s+', '', PRICE_OR_COUNT.sub('', cleaned))


def _node_action_short_label(node):
    if not node:
        return ''
    candidates = [node.get('text'), node.get('contentDescription')]
    own = ' '.join(t for t in _own_texts(node) if t.strip())
    if own:
        candidates.append(own)
    for raw in candidates:
        short = _clean_action_label(raw)
        if short and len(short) <= (20 if short.isascii() else BUTTON_LABEL_MAX):
            return short
    return ''


def write_action_allowed(node, write_action, page_text=''):
    """Validate whether a protected control may be tapped in phase-2 commit_action mode."""
    if write_action not in VALID_WRITE_ACTIONS:
        return False, '未授权的写入操作类型'
    short = _node_action_short_label(node)
    if not short:
        return False, '目标控件没有可核对的按钮文字，禁止执行写入'
    # A short allowed text such as 确认 cannot mask a different action in a
    # second accessibility field, a descendant or the flattened guard label.
    full = compact(SALES_COUNT.sub('', labels(node)))
    # The same displayed step can occur in several accessibility fields. Only
    # this explicit authorization may advance it; preview and search never do.
    if write_action == 'checkout_preview' and short in ('立即购买', '去结算'):
        _, caption = _action_words(labels(node))
        if re.fullmatch(r'(?:' + re.escape(short) + r')+', caption):
            return True, ''
    if (HARD_PAYMENT_BLOCK.search(short) or HARD_PAYMENT_BLOCK.search(full) or payment_action(labels(node))
            or transaction_label(full)
            or transaction_label(protected_control(node))):
        return False, f'涉及最终付款、密码或高危操作（{short}），永远由用户亲自完成'
    if write_action == 'add_to_cart':
        if _CART_ALLOW.fullmatch(short):
            return True, ''
        return False, f'加购模式禁止点击「{short}」，仅允许加入购物车或确认规格'
    if write_action == 'checkout_preview':
        if _CHECKOUT_ALLOW.fullmatch(short):
            return True, ''
        return False, f'结算确认预览模式禁止点击「{short}」（不提交订单、不付款）'
    if write_action == 'free_booking':
        if DEPOSIT_OR_FEE_BLOCK.search(str(page_text or '')):
            return False, '页面涉及定金或付费，免付费预订已停止'
        if _FREE_BOOKING_ALLOW.fullmatch(short):
            return True, ''
        return False, f'免付费预订模式禁止点击「{short}」'
    return False, '不允许的写入操作'


def is_write_commit_control(node, write_action):
    short = _node_action_short_label(node)
    if not short:
        return False
    return bool(_COMMIT_STEP_BTN.fullmatch(short)) and write_action_allowed(node, write_action, '')[0]


_DYNAMIC_TEXT_RE = re.compile(r'\d{1,2}:\d{2}(?::\d{2})?|\d+\s*(?:秒|分钟|小时|天)')


def _normalize_dynamic_text(text):
    return _DYNAMIC_TEXT_RE.sub('<T>', str(text or '').strip())


def ui_tree_signature(data):
    """Structured same-page signature tolerating countdown ticks while strictly tracking package/activity/inputs."""
    if not isinstance(data, dict) or data.get('degraded') is True or 'snapshotAgeMs' in data:
        return None
    phone = data.get('phone_state')
    tree = data.get('a11y_tree')
    if not isinstance(phone, dict) or not phone.get('packageName') or not isinstance(tree, dict):
        return None
    node_sigs = set()
    editable_sigs = []
    stack = [tree]
    while stack:
        node = stack.pop()
        if not isinstance(node, dict):
            continue
        cls = str(node.get('className') or '')
        editable = bool(node.get('editable') or node.get('isEditable') or 'EditText' in cls)
        sig = (
            cls,
            str(node.get('resourceId') or ''),
            str(node.get('bounds') or ''),
            bool(node.get('clickable')),
            editable,
            _normalize_dynamic_text(node.get('text')),
            _normalize_dynamic_text(node.get('contentDescription')),
        )
        node_sigs.add(sig)
        if editable:
            editable_sigs.append(sig)
        children = node.get('children')
        if isinstance(children, list):
            for child in children:
                if isinstance(child, dict):
                    stack.append(child)
    return (
        str(phone.get('packageName') or ''),
        str(phone.get('activityName') or ''),
        tuple(sorted(editable_sigs)),
        frozenset(node_sigs),
    )


def same_ui_page_sig(sig_a, sig_b, min_overlap=0.85):
    if sig_a is None or sig_b is None:
        return False
    pkg_a, act_a, edit_a, nodes_a = sig_a
    pkg_b, act_b, edit_b, nodes_b = sig_b
    if pkg_a != pkg_b or act_a != act_b or edit_a != edit_b:
        return False
    if max(len(nodes_a), len(nodes_b)) < 6:
        return nodes_a == nodes_b
    union_size = len(nodes_a | nodes_b)
    if union_size == 0:
        return True
    return (len(nodes_a & nodes_b) / union_size) >= min_overlap


def same_ui_page(data_a, data_b, min_overlap=0.85):
    return same_ui_page_sig(ui_tree_signature(data_a), ui_tree_signature(data_b), min_overlap=min_overlap)

