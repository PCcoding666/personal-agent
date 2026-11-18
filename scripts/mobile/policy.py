"""Conservative policy for booking previews; completion requires visible controls."""
import re

PROTECTED = re.compile(r'取号|排号|取消(?:排队|号码|订单|预订|预约|订座|订位)|买单|买券|抢购|电话|购物车|结算|提交|支付|付款|下单|购买|立即抢|确认|确定|完成|下一步|立即(?:预订|订座|订位|预约)|联系商家|拨打|呼叫|打电话|领取|登录|验证码|退出登录|删除|注销|授权|允许|开通|去开启|同意|发送')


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
