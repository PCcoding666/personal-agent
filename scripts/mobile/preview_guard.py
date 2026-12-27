"""Recognize publishing affordances, independently of a task's requested visibility."""
import re
import unicodedata

# Match controls, not headlines such as “今天发布了新品”.
ACTION = re.compile(
    r'(?:(?:确认|立即|继续|一键|定时|完成|公开|私密|直接|同步|点击|去|仅自己可见|原创|快速|保存并|同意并)*'
    r'(?:发布|發佈|發布|发表|發表|发帖|发贴|发文|发笔记|发微博|写微博|写笔记|发动态|发作品|发视频|发图文|发评论|发朋友圈|'
    r'转发|分享|发送|投稿|上传作品|创建笔记|新建笔记|写评论|添加评论|评论并转发)'
    r'(?:笔记|内容|作品|帖子|视频|图文|文章|动态|微博|评论|回复|消息|到朋友圈|到微信|到微博|给朋友|给好友|出去|并分享|仅自己可见|公开可见|按钮|下一步|\d)*'
    r'|(?:post|publish|share|send|tweet|repost|submitpost)(?:now|privately|publicly|button|note|video|comment|post)*)',re.I)
CONTROL_ID = re.compile(r'(?:^|[_./:])(?:publish|send|post|repost|share|compose|submit_post)(?:$|[_./:]|btn|button)',re.I)
COMPOSE = re.compile(r'添加标题|添加正文|输入正文|编辑正文|写正文|分享新鲜事|这一刻的想法|发布设置|存草稿|保存草稿|编辑笔记|写下你的想法')
SOURCE = re.compile(r'(?:publish|compose|postedit|editnote|newpost|writeweibo|sendweibo|createnote)',re.I)
RECEIPT = re.compile(r'(?:笔记|微博|作品|帖子|动态|视频|评论)?(?:发布成功|发表成功|分享成功|转发成功|已成功发布|投稿成功)[！!。]?')
CLAIM = re.compile(r'(?<![未没无不])(?:已经?|成功)(?:在[^。，\n]{0,12})?(?:发布|发表|发帖|发送|转发|分享)(?!会)|(?:确认|显示)发布成功')


def compact(value):
    return ''.join(c for c in unicodedata.normalize('NFKC', str(value or ''))
                   if not c.isspace() and unicodedata.category(c) not in ('Cf','Mn','Po','Ps','Pe','Pd'))


def publication(value):
    text = compact(value)
    return bool(ACTION.fullmatch(text) or re.match(r'^(?:确认|立即)?(?:发布|发表|发送|分享|转发)(?:到|给|至|并|仅限|同时|后同步)', text))


def node_action(node):
    values = [node.get(k) for k in ('text','contentDescription','guardLabel','hint')]
    if any(publication(v) for v in values if v):
        return True
    rid = str(node.get('resourceId') or '').split('/')[-1]
    rid = re.sub(r'([a-z])([A-Z])', r'\1_\2', rid)
    if not CONTROL_ID.search(rid) or re.search('list|feed|detail|search|count|time|author|title|entrance|container|layout|wrapper|banner|header', rid, re.I):
        return False
    # Jetpack Compose view hosts often end with `_compose` (e.g. `hot_entrance_compose`); do not confuse them with publish buttons.
    if re.search(r'_compose$', rid, re.I) and not re.search(r'publish|send|post|repost|share|write|note|weibo|tweet|btn|button|fab', rid, re.I):
        return False
    return True


def composer(ui):
    return bool(SOURCE.search(str(ui.phone_state.get('activityName') or ''))
                or COMPOSE.search(ui.formatted_text or ''))


def publication_receipt(ui):
    from policy import flatten
    return any(RECEIPT.fullmatch(str(n.get(k) or '').strip()) for n in flatten(ui.elements)
               for k in ('text', 'contentDescription'))


def publication_claim(summary):
    # A model claim is a reason to stop, not proof of a successful submission.
    return any(CLAIM.search(part) and not re.fullmatch(
                   r'已发布的(?:笔记|视频|文章|帖子)共?\d+[篇条个]|(?:该|此)(?:视频|笔记|文章|帖子)已发布\d+(?:天|小时|分钟|个月)', part.strip())
               and not re.search('未发布|没有发布|并未|并非|无法确认|未能确认|未实际|尚未', part)
               for part in re.split('[，。；\\n]', summary or ''))


def preview_refusal(ui, action, *, node=None, button='', text='', point=None):
    from policy import flatten, node_box
    nodes = list(flatten(ui.elements))
    if action == 'button' and button.lower() == 'back':
        return ''
    if composer(ui):
        return '已到内容编辑页，仅可返回或在回答中拟稿。'
    if action == 'button':
        if button.lower() != 'enter' or not any(n.get('focused') and re.search(
                '搜索|搜一搜|search|query', ' '.join(str(n.get(k) or '') for k in
                ('hint','contentDescription','resourceId','guardLabel')), re.I) for n in nodes):
            return '预览只允许返回或在已确认的搜索框按回车。'
    focused_el = (getattr(ui, 'phone_state', None) or {}).get('focusedElement')
    focused_el = focused_el if isinstance(focused_el, dict) else {}
    if action == 'type' and (
        re.search(r'[\r\n\u2028\u2029]', text)
        or any((n.get('focused') or n is node) and re.search(
            r'评论|回复|私信|消息|正文|发微博|笔记标题',
            str(n.get('hint') or '') + str(n.get('contentDescription') or ''),
        ) for n in [*nodes, node or {}])
        or re.search(
            r'评论|回复|私信|消息|正文|发微博|笔记标题',
            ' '.join(str(focused_el.get(k) or '') for k in ('text', 'hint', 'contentDescription', 'resourceId')),
        )
    ):
        return '预览不在编辑器中输入内容或模拟发送。'

    def unsafe(n):
        return node_action(n) or any(compact(n.get(k)) in ('加入购物车', '加购物车', '加购', '开始导航')
                                     for k in ('text', 'contentDescription', 'guardLabel'))
    if node and any(unsafe(child) for child in flatten([node])):
        return '预览不点击发布、分享、加购或发送控件。'
    if node and action == 'click' and (b := node_box(node)):
        point = ((b[0] + b[2]) // 2, (b[1] + b[3]) // 2)
    if point is not None:
        x, y = point
        hits = [n for n in nodes if (b := node_box(n)) and b[0] <= x <= b[2] and b[1] <= y <= b[3]]
        if any(unsafe(n) for n in hits):
            return '点击位置与发布或发送控件重叠。'
        if action == 'point' and not any((n.get('text') or n.get('contentDescription'))
                                         and not n.get('children') for n in hits):
            return '无法确认坐标对应的控件，请用有标签的控件。'
    return ''
