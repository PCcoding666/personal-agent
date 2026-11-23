"""Conservative policy for booking previews; completion requires visible controls."""
import re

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
    if PROTECTED.search(text): raise ValueError('预览模式禁止该操作：'+text[:80])
    if re.search(r'联系人|手机号|用餐日期|就餐人数',page) and re.search(r'订座|订位|预订|预约',text):
        raise ValueError('已到订位信息页，停止在提交之前')


def search_toolbar(node, elements):
    nodes=list(flatten(elements))
    editable=[n for n in nodes if n.get('editable') or n.get('isEditable') or 'EditText' in n.get('className','')]
    if len(editable)!=1 or editable[0].get('bounds')!=node.get('bounds'): return False
    try: left,top,right,bottom=map(int,node['bounds'].split(','))
    except (KeyError,ValueError,TypeError): return False
    if not (0 <= top < 500 and bottom > top): return False
    for button in nodes:
        if str(button.get('text','')).strip() not in ['搜索','搜尋']: continue
        try: x1,y1,x2,y2=map(int,button['bounds'].split(','))
        except (KeyError,ValueError,TypeError): continue
        if x1 >= right and min(bottom,y2)>max(top,y1): return True
    return False


def check_search_target(node, require_focus=False, elements=()):
    if not visible(node) or not (node.get('editable') or node.get('isEditable') or 'EditText' in node.get('className','')):
        raise ValueError('输入目标不是可编辑搜索框')
    label=labels(node)+' '+str(node.get('resourceId',''))
    if (not re.search(r'搜索|查找|search',label,re.I) and not search_toolbar(node,elements)) or re.search(r'手机|电话|姓名|联系人|验证码|密码|地址',label):
        raise ValueError('只允许在已识别的搜索框输入')
    if require_focus and node.get('focused') is not True:
        raise ValueError('搜索框没有明确焦点，停止输入')


ROTATING_HINT_IDS={'com.sankuai.meituan:id/search_layout_area'}


def assert_same_target(before, after):
    # Meituan's home search bar rotates its placeholder; identity is its id and position.
    if before and after and before.get('resourceId') in ROTATING_HINT_IDS and before.get('resourceId')==after.get('resourceId') and before.get('bounds')==after.get('bounds'): return
    if not before or not after or labels(before)!=labels(after) or before.get('bounds')!=after.get('bounds'):
        raise ValueError('页面已变化，旧目标失效；请重新观察')
