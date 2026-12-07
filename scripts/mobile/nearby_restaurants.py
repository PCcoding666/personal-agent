"""Search Meituan's nearby merchants using only the app's search controls."""
import asyncio
from contextlib import nullcontext
import json
from pathlib import Path
import re
import sys

from mobile_trace import DeviceLinkLost, HumanVerification, ScreenUnlockWait
from portal_availability import PortalReadFailure, SystemCovered, TransitionalTree, WrongApp, read_ui, wireless_driver
from scenarios import visible_nodes

LAUNCH_SETTLE_READS = 5
# Seconds of waiting (excluding reads) after tapping 搜索. On a hidden display the list can take
# 10 s+ to fill in under the toolbar; a first tap that lands mid-animation is repeated once.
RESULTS_WAIT = 12
RESUBMIT_AFTER = 4
# Reads (about 1 s apart) to let the notification shade or lock screen clear before pausing.
COVERED_READS = 6

PACKAGE = 'com.sankuai.meituan'
RESOURCE = PACKAGE + ':id/'
DISTANCE = re.compile(r'(?<![\d.])(\d+(?:\.\d+)?\s*(?:km|m|公里|千米|米))(?![A-Za-z])', re.I)
PRICE = re.compile(r'(?:人均\s*[¥￥]?\s*(\d+(?:\.\d{1,2})?)|[¥￥]\s*(\d+(?:\.\d{1,2})?)\s*/\s*人)')
RATING = re.compile(r'(?:[★⭐]|评分)\s*([0-4](?:\.\d)?|5(?:\.0)?)|(?<![\d.])([0-4](?:\.\d)?|5(?:\.0)?)\s*分')
UNRELATED = re.compile('符合条件的商家较少|推荐以下商家|以下为.*推荐|猜你喜欢')
TITLE_EXCLUDED = re.compile(r'搜索|附近|推荐|排行榜|优惠券|团购|领券|代金券|套餐|折扣|^人均|^[¥￥]|^[★⭐]|好评榜|人气榜|必吃榜|销量榜|^到店$|^外卖$|^广告$|^休息中$|^营业中$|^评分|\d+条评价')


def label(node):
    return (node.get('text') or node.get('contentDescription') or '').strip()


def bounds(node):
    box = node.get('boundsInScreen') or {}
    return tuple(box.get(k, 0) for k in ('left', 'top', 'right', 'bottom'))


def center(node):
    x, y, r, b = bounds(node)
    return (x + r) // 2, (y + b) // 2



def target_signature(node):
    if node is None:
        return None
    return (bounds(node), label(node), node.get('resourceId'), node.get('className'), node.get('isFocused'))


def unique_id(nodes, name):
    found = [n for n in nodes if n.get('resourceId') == RESOURCE + name]
    return found[0] if len(found) == 1 else None


DIALOG = re.compile(r'Dialog|Popup[_-]?Window|Bottom[_-]?Sheet|popover|modal', re.I)
CONFIRMATION = re.compile(r'(?:确认|立即|继续)(?:支付|付款|下单|取号)|提交订单|确认预订|请输入支付密码|同意并继续|是否.{0,12}(?:确认|离开|放弃)')
INTERACTIVE = ('isClickable','isLongClickable','isEditable','isCheckable','isScrollable')


def ancestry(root, target):
    if root is target:
        return [root]
    for child in root.get('children', []):
        path = ancestry(child, target)
        if path:
            return [root, *path]
    return []


def blocked_page(nodes):
    return any(DIALOG.search(str(n.get('className',''))+' '+str(n.get('resourceId',''))) or
               CONFIRMATION.search(label(n)) or n.get('isPassword') is True for n in nodes)


def safe_target(root, node, nodes):
    """Only the recognized control or its normal parent may handle a search gesture."""
    path = ancestry(root,node)
    if not path or any(n.get('isEnabled') is False or n.get('enabled') is False for n in path):
        return False
    x,y = center(node)
    family = {id(n) for n in path}
    for other in nodes:
        if id(other) in family:
            continue
        left,top,right,bottom = bounds(other)
        if not (left <= x < right and top <= y < bottom):
            continue
        # A search bar can contain its non-interactive display text. Interactive children,
        # sibling buttons and text from another overlay all make this coordinate ambiguous.
        if any(other.get(k) is True for k in INTERACTIVE) or other.get('className','').endswith(('Button','EditText')):
            return False
        if label(other) and not ancestry(node,other):
            return False
    return True


def inspect(page, query, *, submitted=False):
    size = page['device_context']['screen_bounds']
    width, height = size['width'], size['height']
    # A partly off-screen overlay can still intercept a tap even when its own center is off-screen.
    nodes = [n for n in visible_nodes([page['a11y_tree']]) if
             max(0,bounds(n)[0]) < min(width,bounds(n)[2]) and max(0,bounds(n)[1]) < min(height,bounds(n)[3])]
    def target(stage, node):
        if 0 <= center(node)[0] < width and 0 <= center(node)[1] < height and safe_target(page['a11y_tree'],node,nodes):
            return stage,node,nodes
        return 'blocked',None,nodes

    words = {label(n) for n in nodes}
    if any(re.search(r'安全验证|验证码|拖动.*滑块|滑块.*拼图', s) for s in words):
        return 'verification', None, nodes
    if words.intersection({'定位失败', '开启定位服务', '无法获取定位', '请选择城市', '请选择位置'}):
        return 'location', None, nodes
    if blocked_page(nodes):
        return 'blocked', None, nodes
    edit = unique_id(nodes, 'search_edit_text')
    if edit and (edit.get('isEditable') or edit.get('className', '').endswith('EditText')):
        if target('focus',edit)[0] == 'blocked':
            return 'blocked',None,nodes
        if not edit.get('isFocused'):
            return 'focus', edit, nodes
        if any(n is not edit and n.get('isFocused') and
               (n.get('isEditable') or n.get('className','').endswith('EditText')) for n in nodes):
            return 'blocked',None,nodes
        if (edit.get('text') or '').strip() == query:
            submit = unique_id(nodes, 'search_button')
            if submit and label(submit) == '搜索':
                return target('submit', submit)
        return 'type', edit, nodes
    header = unique_id(nodes, 'default_text')
    is_results = header and any(n.get('resourceId') == RESOURCE + 'filter_container' for n in nodes)
    if not header and {'地图', '全部美食', '智能排序'} <= words:
        possible = [n for n in nodes if label(n) and label(n) != '地图' and
                    n.get('className', '').endswith('TextView') and 0.07*width < bounds(n)[0] < 0.35*width and
                    bounds(n)[3] < 0.1*height]
        if len(possible) == 1:
            header, is_results = possible[0], True
    if is_results:
        if submitted and label(header) == query:
            left, top, right, bottom = bounds(header)
            if 0 <= left < right <= width and 0 <= top < bottom <= height:
                return 'results', header, nodes
            return 'unknown', None, nodes
        # A restored listing must re-enter search. A full-width feed can overlap
        # the toolbar in the tree. Android Back returns without tapping that feed.
        opening = target('open', header)
        if opening[0] == 'blocked' and not submitted:
            back = unique_id(nodes, 'back_layout')
            if back and label(back) in {'返回', '返回按钮', '返回 按钮'}:
                path = ancestry(page['a11y_tree'], back)
                x, y, right, bottom = bounds(back)
                hx, hy, hr, hb = bounds(header)
                same_row = (0 <= x < right <= hx < hr <= width and
                            0 <= min(y, hy) and max(y, hy) < min(bottom, hb) and max(bottom, hb) <= height * .18)
                def contains_controls(parent):
                    px, py, pr, pb = bounds(parent)
                    return (px <= x and pr >= hr and py <= min(y, hy) and max(bottom, hb) <= pb <= height * .18
                            and bool(ancestry(parent, header)))
                if same_row and any(contains_controls(parent) for parent in path[:-1]) and all(n.get('isEnabled') is not False for n in path):
                    return 'leave_results', back, nodes
        return opening
    bar = unique_id(nodes, 'search_layout_area')
    if bar and unique_id(nodes, 'address_twoLine_name'):
        return target('open', bar)
    # Launch can restore the last merchant detail. Leave only a recognized, read-only detail.
    if {'头部评价区域', '头部地址区域'} <= words:
        back = unique_id(nodes,'back_layout')
        if back and label(back) in {'返回', '返回按钮','返回 按钮'}:
            return target('back', back)
    return 'unknown', None, nodes


# In a broad search feed a visible distance can establish local relevance even when
# the app hides its location selector. Do not suggest a cross-city match as nearby.
LOCAL_RADIUS_KM = 10
# Vision reports Chinese confidence in coarse steps (0.3 / 0.5 / 1.0). A correctly read shop name
# with "・" or brackets is often 0.3; the card position and its distance/badge checks still apply.
TITLE_OCR_CONFIDENCE = .3


def local_scope(nodes):
    # Accept a selected location filter near the toolbar, never a label in a product advertisement.
    filters = [n for n in nodes if n.get('resourceId') == RESOURCE+'filter_container']
    toolbar = [n for n in nodes if label(n) in {'全部美食','智能排序'}]
    food_toolbar = {label(n) for n in toolbar} == {'全部美食','智能排序'}
    for item in nodes:
        if label(item) not in {'当前位置附近','距离当前位置','附近','附近商家','附近门店'}:
            continue
        if item.get('isSelected') is not True and item.get('isChecked') is not True:
            continue
        if item.get('isEnabled') is False or item.get('isCheckable') and item.get('isChecked') is not True:
            continue
        x,y = center(item)
        if any(bounds(n)[0] <= x < bounds(n)[2] and bounds(n)[1] <= y < bounds(n)[3] for n in filters):
            return True
        if food_toolbar and all(bounds(t)[1] <= y < bounds(t)[3] for t in toolbar):
            return True
    return False


def local_distance(distance):
    if not distance:
        return False
    number, unit = re.fullmatch(r'(\d+(?:\.\d+)?)\s*(km|m|公里|千米|米)', distance, re.I).groups()
    km = float(number) / (1000 if unit.lower() in ('m','米') else 1)
    return km <= LOCAL_RADIUS_KM


def candidates_from_page(nodes, size, recognized=()):
    """Associate a title and its metadata only within one result card's header."""
    width, height = size['width'], size['height']
    cells = [(label(n), bounds(n), 1.0, n.get('resourceId', '')) for n in nodes if label(n)]
    for row in recognized:
        x,y,r,b = row['bounds']
        cells.append((row['text'], (x*width,y*height,r*width,b*height), row['confidence'], 'ocr'))
    cells = [(s, box, confidence, source) for s, box, confidence, source in cells
             if 0 <= box[0] < box[2] <= width and 0 <= box[1] < box[3] <= height]
    nearby_scope = local_scope(nodes)
    cutoff = min((box[1] for s,box,_,_ in cells if UNRELATED.search(s)), default=height)
    filter_bottom = max((bounds(n)[3] for n in nodes if n.get('resourceId') == RESOURCE + 'filter_container'
                         or label(n) in {'全部美食','智能排序'}), default=0)
    # The result list uses full-width native wrappers. Their bottom may be clipped by the viewport.
    cards = set()
    for node in nodes:
        x,y,r,b = bounds(node)
        if x > width*.05 or r < width*.94 or not (filter_bottom-2 <= y < cutoff):
            continue
        if b-y < width*.105 or b-y > height*.65 or b <= 0 or y < height*.08:
            continue
        if node.get('className','').split('.')[-1] not in ('Button','FrameLayout','ViewGroup','LinearLayout'):
            continue
        cards.add((y,b))
    answer = []
    for top,bottom in sorted(cards):
        # Require title near card top beside thumbnail and metadata on the next line, not in deals below.
        first_line = [(s, box, conf, src) for s,box,conf,src in cells
                      if top+width*.008 <= (box[1]+box[3])/2 <= min(bottom, top+width*.084) and
                      width*.13 <= box[0] <= width*.39 and box[2] <= width and
                      len(s.strip()) >= 2 and len(s) <= 100 and re.search(r'[\w\u4e00-\u9fff]',s)
                      and not TITLE_EXCLUDED.search(s) and not DISTANCE.fullmatch(s) and not RATING.fullmatch(s)
                      and not re.fullmatch(r'[\d.]+',s) and conf >= TITLE_OCR_CONFIDENCE]
        if not first_line:
            continue
        # Accessibility takes precedence over OCR of the same title.
        s, title_box, _, src = min(first_line,key=lambda c:(c[3]=='ocr', c[1][1], c[1][0]))
        name = re.sub(r'[\r\n]', '', s).strip()
        if any(c['name']==name for c in answer):
            continue
        metadata = [(word,box) for word,box,conf,_ in cells if
                    title_box[3]-width*.012 <= (box[1]+box[3])/2 <= min(bottom, title_box[3]+width*.066) and
                    box[0] >= width*.12 and conf >= .15]
        row = ' '.join(word for word,_ in metadata)
        distance = DISTANCE.search(row)
        details = [(text,box) for text,box,confidence,_ in cells if confidence >= .2 and
                   title_box[3] <= (box[1]+box[3])/2 <= min(bottom, top+width*.19)]
        if any(re.search(r'(?:不可|不支持|暂停|不提供|无)堂食|仅(?:限|支持)?(?:配送|外卖)', text) for text,_ in details):
            continue
        delivery = ('月售' in row and ('起送' in row or '配送费' in row)) or any(
            text == '外卖' and box[0] >= width*.80 and top <= (box[1]+box[3])/2 <= title_box[3]
            for text,box,confidence,_ in cells if confidence >= .3)
        if delivery:
            # These cards place the dine-in badge and distance on a separate row from
            # the delivery minimum and time. Keep product and delivery prices out.
            if not any(re.fullmatch(r'可堂食(?:\s+.*)?', text) for text,_ in details):
                continue
            distances = {text for text,box in details if box[0] >= width*.8 and DISTANCE.fullmatch(text)}
            if len(distances) != 1:
                continue
            distance = DISTANCE.fullmatch(distances.pop())
        if (distance and not local_distance(distance.group(1))) or (not distance and not nearby_scope):
            continue
        price = PRICE.search(row)
        rating = next((word for word,_ in metadata if re.fullmatch(r'[0-4]\.\d|5\.0',word)), None)
        if not rating and (stars := RATING.search(row)):
            rating = stars.group(1) or stars.group(2)
        known_title = re.search(r'(?:shop|merchant|poi)[_-]?(?:name|title)$', src, re.I)
        if not (known_title or distance or price or rating or '条评价' in row):
            continue
        answer.append(dict(name=name, distance=distance.group(1).replace(' ','') if distance else None,
                           price='¥'+(price.group(1) or price.group(2)) if price else None, rating=rating))
    return answer[:5]


def save_frame(screenshot, path, stage, node, nodes, size):
    """Retain result cards or the search control; hide notifications, keyboard and search history."""
    import io
    from PIL import Image
    with Image.open(io.BytesIO(screenshot)) as source:
        if source.size != (size['width'],size['height']):
            raise ValueError('截图尺寸与手机界面尺寸不符，已停止核对。')
        width, height = source.size
        if stage == 'results':
            filters = [bounds(n)[3] for n in nodes if n.get('resourceId') == RESOURCE+'filter_container'
                       or label(n) in {'全部美食','智能排序'}]
            region = (0, max(filters), width, height)
        elif stage == 'submit' and node and node.get('resourceId') == RESOURCE+'search_button' and label(node) == '搜索':
            region = bounds(node)
        else:
            # Home, restored result headers and editable search controls can show a previous private query.
            return False
        output = Image.new('RGB',source.size)
        output.paste(source.crop(region), region[:2])
        output.save(path,'PNG')
        return True


class OcrUnavailable(RuntimeError):
    """Local OCR did not run or did not finish: not the same as a screen without text."""


async def recognize_checked(path):
    """macOS Vision rows for a screenshot, or OcrUnavailable. A privacy check must not read a failure as 'no text'."""
    if sys.platform != 'darwin':
        raise OcrUnavailable('本机文字识别只在 macOS 上可用')
    # Do not transmit store listings or other screen contents to an OCR provider.
    proc = await asyncio.create_subprocess_exec('/usr/bin/swift',str(Path(__file__).with_name('nearby_ocr.swift')),
                                               str(path),stdout=asyncio.subprocess.PIPE,stderr=asyncio.subprocess.DEVNULL)
    try:
        out,_ = await asyncio.wait_for(proc.communicate(), 15)
    except TimeoutError:
        if proc.returncode is None: proc.kill()
        await proc.wait()
        raise OcrUnavailable('本机文字识别超时') from None
    except asyncio.CancelledError:
        if proc.returncode is None: proc.kill()
        await proc.wait()
        raise
    if proc.returncode != 0 or not out:
        raise OcrUnavailable('本机文字识别失败')
    rows = json.loads(out)
    if not isinstance(rows, list):
        raise OcrUnavailable('本机文字识别结果无效')
    return rows


async def recognize(path):
    """Best-effort OCR for reading a screen: a failure gives no rows."""
    try:
        return await recognize_checked(path)
    except OcrUnavailable:
        return []


async def search_nearby(driver, req, trace, latch):
    query = req.get('nearbyQuery')
    if not isinstance(query,str) or not re.fullmatch(r'[\w·（）()\- ]{1,60}', query) or not query.strip():
        raise ValueError('缺少有效的附近餐厅搜索关键词')
    frames, candidates = [], []
    submitted = False
    left_restored_results = False
    step = 0
    waited = 0.0  # since the last 搜索 tap
    resubmitted = False

    def end(status, message):
        fields = dict(query=query, candidates=candidates, frames=frames)
        (trace.root/'evidence.json').write_text(json.dumps(fields,ensure_ascii=False,indent=2))
        with trace.span('verification','evidence') as span:
            span.finish('success' if candidates else 'incomplete', 'ok' if candidates else 'evidence_incomplete',
                        ['evidence.json']+frames[-1:])
        return dict(status=status, summary=message, steps=step, candidates=candidates)

    async def read():
        for attempt in range(1, COVERED_READS+1):
            latch.ensure()
            try:
                return await read_ui(driver, trace, expected_package=PACKAGE, allow_unlock_wait=True)
            except SystemCovered:
                # Right after unlock the shade or keyguard can sit above Meituan. Over the wireless
                # Portal, pause for the user; the unlock watcher resumes once Meituan is in front.
                if not wireless_driver(driver):
                    raise
                if attempt == COVERED_READS:
                    raise ScreenUnlockWait(covered=True) from None
                await asyncio.sleep(1)

    with trace.span('device_connect','launch_app'):
        latch.ensure()
        await driver.start_app(PACKAGE)
    await asyncio.sleep(.7)
    # Right after unlock/launch the a11y root can still be the launcher or a splash
    # with no visible nodes. Wait for Meituan to settle instead of failing the task.
    for attempt in range(LAUNCH_SETTLE_READS):
        try:
            settled = await read()
            break
        except (WrongApp, PortalReadFailure, TransitionalTree) as exc:
            if attempt == LAUNCH_SETTLE_READS-1 or not getattr(exc, 'retryable', True):
                raise
            await asyncio.sleep(1)
    previous = None
    repeats = 0
    async def wait(seconds):
        nonlocal waited
        await asyncio.sleep(seconds)
        waited += seconds

    for turn in range(40):
        page = settled if turn == 0 else await read()
        stage, node, nodes = inspect(page, query, submitted=submitted)
        signature = (stage, target_signature(node))
        repeats = repeats+1 if previous == signature else 0
        previous = signature
        if stage == 'verification':
            raise HumanVerification('美团显示安全验证，请在手机上完成后继续附近餐厅查询。')
        if stage == 'blocked':
            return end('blocked','美团搜索控件暂不可用或被弹窗遮挡，已停止操作。')
        if stage == 'location':
            return end('incomplete','美团未能确认定位，请先在手机上选择当前位置。')
        if stage == 'unknown':
            # After 搜索 the toolbar appears first and the merchant list fills in later.
            loading = submitted and waited < RESULTS_WAIT
            if repeats < 2 or loading:
                await wait(1 if loading else .7)
                continue
            return end('incomplete','已进入美团，当前页面没有识别到可核对的餐厅搜索入口或结果。')
        if stage == 'leave_results' and left_restored_results:
            return end('incomplete','返回后仍显示上一次的结果，未能重新发起搜索。')
        if stage in ('submit','type') and submitted:
            if stage == 'submit' and not resubmitted and waited >= RESUBMIT_AFTER:
                # The page never left the search box: the tap landed mid-animation. Search once more.
                resubmitted, submitted, repeats = True, False, 0
            elif waited < RESULTS_WAIT:
                # Do not send a second query while the first result is loading.
                await wait(.8)
                continue
            else:
                return end('incomplete','美团页面未切换，已停在最后一个可核对的步骤。')
        if repeats > 1:
            return end('incomplete','美团页面未切换，已停在最后一个可核对的步骤。')
        # Home and editable controls may show an earlier search. Recheck every stage,
        # and fetch screenshots only for the regions that can be saved.
        needs_frame = stage in ('submit', 'results')
        with trace.span('observe','screenshot') if needs_frame else nullcontext() as span:
            if needs_frame:
                try:
                    try:
                        screenshot = await driver.screenshot()
                    except DeviceLinkLost:
                        raise
                    except Exception:
                        # A relayed link can stall mid-transfer; the GET is safe to repeat once.
                        latch.ensure()
                        screenshot = await driver.screenshot()
                except DeviceLinkLost:
                    raise
                except Exception:
                    await read()
                    span.finish('error','execution_error',frames[-1:])
                    raise RuntimeError('手机截图接口 /screenshot 读取失败，已保留此前的任务证据。') from None
            # A lock, app switch or live animation can invalidate the preceding observation.
            fresh = await read()
            next_stage, next_node, next_nodes = inspect(fresh, query, submitted=submitted)
            if (next_stage,target_signature(next_node)) != signature:
                continue
            if stage == 'results':
                card_signature = lambda ns: [(bounds(n),label(n)) for n in ns if n.get('className','').endswith('Button') or label(n)]
                if card_signature(nodes) != card_signature(next_nodes):
                    continue
            filename = f'{turn+1:03d}-nearby-{stage}.png'
            if needs_frame and save_frame(screenshot, trace.root/filename, stage, next_node, next_nodes, fresh['device_context']['screen_bounds']):
                frames.append(filename)
                span.finish(artifacts=[filename])
        if stage == 'results':
            print('PA_PROGRESS 已核对搜索关键词，正在读取门店名称、距离、人均和评分',file=sys.stderr,flush=True)
            recognized = await recognize(trace.root/filename)
            latch.ensure()
            size = fresh['device_context']['screen_bounds']
            candidates = candidates_from_page(next_nodes, size, recognized)
            if candidates:
                rows = [f"{i}. {c['name']}｜距离 {c['distance'] or '未显示'}｜人均 {c['price'] or '未显示'}｜评分 {c['rating'] or '未显示'}"
                        for i,c in enumerate(candidates,1)]
                return end('preview_ready', '按美团当前搜索位置，「'+query+'」的门店候选（按页面顺序）\n'+'\n'.join(rows))
            if repeats < 1:
                await asyncio.sleep(.8)
                continue
            return end('incomplete','美团已显示搜索结果，尚未核实当前位置附近的门店。仅有远距离或位置不明的结果时，不列为附近候选。')
        if step >= req.get('maxSteps', 12):
            return end('incomplete','已达到本次查询的操作步数上限，尚未核实门店。')
        latch.ensure()
        if stage in ('open','focus','submit','back'):
            with trace.span('action','click'):
                await driver.tap(*center(next_node))
            submitted = stage == 'submit'
            if submitted:
                waited = 0.0
        elif stage == 'leave_results':
            with trace.span('action', 'system_button'):
                await driver.press_button('back')
            left_restored_results = True
        elif stage == 'type':
            with trace.span('action','type'):
                if await driver.input_text(query, clear=True) is False:
                    return end('incomplete','未能把搜索词输入美团搜索框。')
        step += 1
        print('PA_PROGRESS '+{'open':'打开美团搜索','focus':'选中搜索框','type':'输入餐厅搜索词','submit':'查询附近商家','back':'返回门店列表','leave_results':'退出上一次的搜索结果'}[stage],file=sys.stderr,flush=True)
        await asyncio.sleep(.7)
    return end('incomplete','已停止本次查询，尚未取得可核实的门店候选。')
