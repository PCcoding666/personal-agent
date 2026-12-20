"""Local, read-only WeChat group query. No chat pixels or text enter the model loop."""
import asyncio
import io
import json
import os
import re
import sys
import tempfile
import unicodedata
from dataclasses import dataclass
from pathlib import Path
from types import SimpleNamespace

PACKAGE = 'com.tencent.mm'


class NeedsInput(Exception):
    """All messages are static. Never interpolate untrusted screen contents."""


def group_read(req, package):
    goal = re.sub(r'\s+', '', req.get('goal') or '')
    return (package == PACKAGE and req.get('scenario') == 'generic_mobile'
            and req.get('mode') == 'preview' and not req.get('preparingWrite') and not req.get('writeAction')
            and not req.get('privateFormOnly') and '群' in goal
            and bool(re.search('消息|聊天记录|对话记录|发言|群聊|\\d+条|[一二两三四五六七八九十]条', goal)))


def normalize(s):
    s = ' '.join(unicodedata.normalize('NFKC', s).split())
    return re.sub(r'\s*([()])\s*', r'\1', s)


def query(goal):
    original, _, more = goal.partition('用户补充的筛选条件：')
    original = normalize(original)
    quoted = re.findall(r"""[“「『"'‘《]([^”」』"'’》]{1,80})[”」』"'’》]""", original)
    if more.strip():
        name = re.sub(r'^(?:群名|完整群名|群名称)(?:是|为|[:：])\s*', '', more.strip().splitlines()[0])
        name = normalize(name.strip('“”「」『』"‘’《》\''))
    elif len(quoted) == 1:
        name = normalize(quoted[0])
    else:
        # Transcripts also use “有一个聊天叫 xxx, 的一个群”.
        m = re.search(r'(?:名为|叫|群名是)\s*([^,。！？]{1,80}?)(?:\s*,?\s*的?\s*(?:一个\s*)?群)', original)
        name = normalize(m[1]) if m else ''
    if not name or '…' in name or '...' in name or len(name) > 80 or len(set(quoted)) > 1:
        raise NeedsInput('没有确认完整的微信群名。请回复群名全称，包括括号和后缀。')
    numbers = re.findall(r'([0-9]+|[一二两三四五六七八九十]+)\s*条', original)
    if len(numbers) != 1 or re.search('最早|历史第一|昨天|上周|上个月|日期|只看|包含关键词', original):
        raise NeedsInput('无法确认要读取的范围。请重新指定完整群名和最近几条消息。')
    n = numbers[0].replace('两','二')
    if len(n) != 1 or n not in '一二三四五六七八九十':
        if not n.isascii() or not n.isdigit() or len(n)>2 or not 1 <= int(n) <= 10:
            raise NeedsInput('一次可读取最近 1 到 10 条消息。请缩小查询范围。')
        return name, int(n)
    return name, '一二三四五六七八九十'.index(n) + 1


def row_height(row):
    return row['box'][3] - row['box'][1]


def is_list(rows, height):
    tabs = {normalize(r['text']) for r in rows if r['box'][1] > height*.88}
    return {'微信','通讯录','发现'} <= tabs


def list_target(rows, name, width, height):
    """Only a full unambiguous title on the conversation list, never a snippet."""
    headings = [r for r in rows if r['box'][1] < height*.13 and normalize(r['text']) == '微信']
    if not is_list(rows, height) or not headings:
        raise NeedsInput('当前画面不是微信聊天列表。请先打开微信聊天列表，再回复“重新查询”。')
    font = max(map(row_height, headings))
    matches = []
    for row in rows:
        x,y,right,bottom = row['box']
        if (row['confidence'] < .45 or not .05 * width <= x <= .4 * width
                or y < max(r['box'][3] for r in headings) or bottom > .92 * height
                or row_height(row) < font * .8 or normalize(row['text']) != name):
            continue
        if any(abs(prev['box'][0] - x) < font * .45 and font*.65 < y-prev['box'][1] < 2*font
               for prev in rows):
            continue
        matches.append(row)
    if len(matches) > 1:
        raise NeedsInput('列表中有多个同名会话。请手动打开目标群，再回复“重新查询”。')
    if not matches:
        clipped = any('...' in normalize(r['text']) and name.startswith(normalize(r['text']).split('...')[0])
                      and len(normalize(r['text']).split('...')[0]) >= 2 for r in rows)
        why = '列表里的群名被截断，无法确认完整名称。' if clipped else '当前微信列表中没有完全匹配的群名。'
        raise NeedsInput(why + '未打开其他聊天。请回复完整群名（含后缀），或打开目标群后回复“重新查询”。')
    return matches[0]


def group_header(rows, name, width, height):
    if not is_list(rows, height):
        for r in rows:
            x,y,right,bottom = r['box']
            if (y >= 0 and bottom <= .1*height and x > .04*width and right < .96*width
                    and r['confidence'] >= .45 and abs((x+right)/2-width/2) < .16*width
                    and re.fullmatch(re.escape(name) + r'\([1-9]\d{0,3}\)', normalize(r['text']))):
                return r
    raise NeedsInput('无法同时核实聊天页的完整群名和群人数，已停止读取。请核对群名后重新查询。')


@dataclass(frozen=True)
class Bubble:
    side: str
    text: str


def join_pages(older, newer):
    # Preserve distinct utterances with identical text. Only collapse an anchored
    # overlap at the page boundary, never deduplicate messages globally.
    overlaps = [n for n in range(1, min(len(older), len(newer))+1) if older[-n:] == newer[:n]]
    if len(overlaps) != 1:
        raise NeedsInput('前后两页的消息衔接不清，无法可靠去重。请在聊天页核对后重新查询。')
    return older[:-overlaps[0]] + newer


def write_result(root, messages):
    text = '\n'.join(f'{i}. {bubble.text}' for i, bubble in enumerate(reversed(messages), 1))
    fd = os.open(root / 'wechat-result.json', os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, 'w', encoding='utf-8') as handle:
        json.dump({'text':text}, handle, ensure_ascii=False)


def avatars(image, font):
    """Find avatar-height runs at the outer edges of the conversation.

    WeChat's fixed left/right avatar columns let us distinguish a multiline
    message from several consecutive messages sent by the same participant.
    """
    width, height = image.size
    pixels = image.load()
    result = []
    stride = max(1, round(font/12))
    for side in ('left','right'):
        edge = 0 if side == 'left' else width-1
        start = None
        for y in range(0, height, stride):
            reference = pixels[edge, y]
            samples = (pixels[abs(edge-int(x*font/10)),y] for x in range(11,34,3))
            signal = sum(max(abs(v-w) for v,w in zip(px,reference)) > 20 for px in samples)
            if signal >= 4 and start is None:
                start = y
            if signal < 4 and start is not None:
                if 1.6*font < y-start < 3.9*font:
                    result.append((start,side))
                start = None
    return sorted(result)


def bubbles(image, rows, title):
    width, height = image.size
    font = row_height(title)
    if not .018*width < font < .066*width:
        raise NeedsInput('微信聊天页面缩放异常，无法区分消息气泡。请在手机上核对页面。')
    marks = [(y,s) for y,s in avatars(image,font)
             if y > title['box'][3] + .7*font and y < height - 4.7*font]
    if not marks:
        raise NeedsInput('已经确认群名，但未找到可以可靠读取的消息气泡。请先在手机上核对聊天页面。')
    messages = []
    for i,(start,side) in enumerate(marks):
        end = marks[i+1][0] if i+1<len(marks) else height - 3*font
        lines = []
        for row in sorted(rows,key=lambda r:(r['box'][1], r['box'][0])):
            x,y,right,bottom = row['box']
            # Group members' nicknames are level with the avatar. Incoming
            # message text starts below them; outgoing bubbles have no nickname.
            near = x if side == 'left' else width-right
            if (row['confidence'] >= .3 and start + (1.05 if side=='left' else .1)*font < y
                    and bottom < end and .55*font <= row_height(row) <= 1.6*font
                    and 3.2*font < near < 7*font):
                if not lines and y > start + 2.8*font:
                    break
                if lines and y - lines[-1]['box'][3] > .8*font:
                    break
                lines.append(row)
        text = ''.join(x['text'].strip() for x in lines)
        if not text or '…' in text or re.search('验证码|支付密码|安全码|动态口令|密码是|登录码', text):
            messages = []  # Older entries cannot replace a gap in the requested suffix.
            continue
        messages.append(Bubble(side,text))
    if not messages:
        raise NeedsInput('已核实群名，但最近消息包含无法核实的图片、语音或文字。请在手机上查看。')
    return messages


async def read_group(req, provider, ocr, check_tap):
    """Finite sequence of local reads. The only tap is a verified list entry."""
    from PIL import Image
    from live_io import LiveReadStop
    from private_input import PrivateHandoff

    steps = pages = 0
    driver, latch, guard = provider.driver, provider.latch, provider.private_input
    root = Path(req['artifactDir'])
    display = getattr(driver, 'display_id', None)

    def safe():
        latch.ensure()
        if guard.protected or guard.screenshot_changed or (root/'private-evidence').exists():
            raise PrivateHandoff('微信页面需要隐私保护，已停止读取。请在手机上核对。')
        if not display or getattr(driver, 'display_id', None) != display:
            raise NeedsInput('微信后台虚拟屏不可用，未读取主屏。请恢复后台屏幕后重新查询。')

    async def screen():
        nonlocal steps
        safe()
        steps += 1
        req['_liveSteps'] = steps
        ui = await provider.get_state(fresh=True)
        safe()
        if ui.phone_state.get('packageName') != PACKAGE:
            raise NeedsInput('当前不是微信页面，已停止读取。请重新打开微信。')
        raw = await provider.screenshot_cache.capture(known_tree=provider.last_raw_tree, fresh=True)
        safe()
        if (not guard.last_clean_tree or guard.last_clean_tree['phone_state'].get('packageName') != PACKAGE):
            raise NeedsInput('截图期间页面发生变化，无法确认画面归属。请回复“重新查询”。')
        try:
            image = Image.open(io.BytesIO(raw)).convert('RGB')
            if image.width < 320 or image.height < image.width:
                raise NeedsInput('微信没有返回可用截图。请在手机上核对界面。')
            # Ephemeral 0600 input for the local Vision command, never an artifact.
            with tempfile.NamedTemporaryFile(suffix='.png') as tmp:
                tmp.write(raw)
                tmp.flush()
                rows = await asyncio.wait_for(ocr(Path(tmp.name)), timeout=6)
        except (TimeoutError, OSError, ValueError):
            raise NeedsInput('本机微信文字识别失败，未返回消息。请回复“重新查询”。') from None
        safe()
        if not rows:
            raise NeedsInput('微信截图中没有可识别的文字。请在手机上核对页面。')
        return ui, image, rows

    async def act(operation, action):
        safe()
        async def dispatch():
            await operation()
            return SimpleNamespace(success=True)
        if not getattr(await latch.action(dispatch, action), 'success', False):
            raise NeedsInput('微信页面操作没有得到确认，已停止。请先核对手机。')
        await asyncio.sleep(.5)

    try:
        name, count = query(req['goal'])
        print('PA_PROGRESS 正在本机核对微信完整群名', file=sys.stderr, flush=True)
        ui, image, rows = await screen()
        if is_list(rows, image.height):
            match = list_target(rows, name, *image.size)
            check_tap(match, rows, ui.elements)
            # Recheck immediately before the only tap. An incoming chat may
            # have reordered the list while local text recognition was running.
            ui, current, fresh = await screen()
            again = list_target(fresh, name, *current.size)
            if current.size != image.size or any(abs(v-w)>10 for v,w in zip(match['box'],again['box'])):
                raise NeedsInput('微信列表顺序发生变化，未点击。请回复“重新查询”。')
            x,y = check_tap(again, fresh, ui.elements)
            await act(lambda: driver.tap(x,y), 'tap_point')
            ui, image, rows = await screen()
        newer = []
        latest = False
        seen = set()
        for _ in range(5):
            title = group_header(rows, name, *image.size)
            page = bubbles(image, rows, title)
            pages += 1
            # The conversation can reopen partway through history. Confirm
            # the lower edge by dragging toward newer entries before collecting.
            if not latest:
                if newer == page:
                    latest = True
                newer = page
            else:
                if tuple(page) in seen:
                    break
                newer = join_pages(page, newer)
            if latest:
                seen.add(tuple(page))
                print(f'PA_PROGRESS 微信群名已核实，本机已核对 {min(len(newer),count)}/{count} 条消息', file=sys.stderr, flush=True)
                if len(newer) >= count:
                    safe()
                    write_result(root, newer[-count:])
                    return dict(status='preview_ready', steps=steps, wechatMessagesCount=count, wechatPages=pages,
                                summary=f'已核实目标微信群，已读取最近 {count} 条消息。请在本机任务卡查看。')
            if pages == 5:
                break
            top, bottom = int(.35*image.height), int(.60*image.height)
            first, last = (top,bottom) if latest else (bottom,top)
            center = image.width//2
            await act(lambda: driver.swipe(center, first, center, last, 380), 'swipe')
            ui, image, rows = await screen()
        if not latest:
            raise NeedsInput('未能确认微信群的最新一页。请先滑到最新消息，再回复“重新查询”。')
        raise NeedsInput(f'只核实了 {len(newer)}/{count} 条连续消息，未用更早记录补足。请先核对聊天页面，再重新查询。')
    except (NeedsInput, LiveReadStop) as e:
        return dict(status='waiting_user', waitReason='call_user', summary=str(e), steps=steps, wechatPages=pages)
