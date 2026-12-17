"""Read visible titles of public search results from on-device screen pixels."""
from contextvars import ContextVar
from copy import deepcopy
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re

from nearby_restaurants import bounds, recognize
from scenarios import visible_nodes, frame_size


QQ = 'com.tencent.mobileqq'
JOIN = {'加入', '加群', '申请加入', '加入群聊'}
FILTERS = {'人数不限', '全国', '综合排序', '默认排序', '智能排序'}


def labels(node):
    return {str(node.get(key) or '').strip() for key in ('text', 'contentDescription')}


def walk_paths(node, path=()):
    if node.get('isVisibleToUser') is False:
        return
    yield path, node
    for index, child in enumerate(node.get('children') or ()):
        yield from walk_paths(child, path + (index,))


def at_path(root, path):
    for index in path:
        root = root['children'][index]
    return root


def public_titles(data, goal):
    """Identify title boxes from public joinable rows, using the live search term."""
    phone = data.get('phone_state') or {}
    if (phone.get('packageName') != QQ or data.get('degraded') or
            not re.search(r'公开群|群名|搜.{0,12}群|查.{0,12}群', goal)):
        return None
    root = data.get('a11y_tree') or {}
    nodes = list(visible_nodes([root]))
    if any(n.get('isPassword') or (n.get('packageName') and n['packageName'] != QQ) for n in nodes):
        return None
    words = {word for n in nodes for word in labels(n)}
    if '群聊' not in words or not words.intersection(FILTERS) or not words.intersection(JOIN):
        return None
    queries = {str(n.get('text') or '').strip() for n in nodes if n.get('isEditable')}
    queries = [q for q in queries if q and q.casefold() in goal.casefold()]
    if len(queries) != 1:
        return None
    size = frame_size(data)
    width, height = size.get('width', 0), size.get('height', 0)
    titles = []
    for path, node in walk_paths(root):
        if not str(node.get('className', '')).endswith(('RecyclerView', 'ListView')):
            continue
        for index, row in enumerate(node.get('children') or ()):
            children = list(walk_paths(row))
            buttons = [n for _, n in children if labels(n) & JOIN]
            if not buttons:
                continue
            button_left = min(bounds(n)[0] for n in buttons)
            candidates = [(bounds(n), p) for p, n in children
                          if str(n.get('className', '')).endswith('TextView')
                          and 0 < bounds(n)[0] < bounds(n)[2] < button_left <= width
                          and 0 < bounds(n)[1] < bounds(n)[3] <= height]
            if candidates:
                box, rel = min(candidates, key=lambda c: (c[0][1], c[0][0]))
                # A partially scrolled first card can have only metadata left.
                if bounds(row)[1] > bounds(node)[1] and not re.fullmatch(r'[\d\s]+', str(at_path(row, rel).get('text') or '')):
                    titles.append((path + (index,) + rel, box))
    return (queries[0], (width, height), tuple(titles[:4])) if titles else None


def title_image(pic, size, titles):
    """Make a contact sheet containing only the title rectangles, with OCR row mapping.

    `size` is kept for call-site compatibility but unused: the sheet is built in the screenshot's
    own frame (source.size), which on a virtual display differs from screen_bounds.
    """
    from PIL import Image
    with Image.open(BytesIO(pic)) as source:
        # The screenshot is the authoritative capture frame; on a virtual display it differs
        # from screen_bounds, so a size-equality guard would wrongly drop the OCR sheet. The
        # title boxes share the screenshot frame, so build the sheet in source.size.
        boxes = [box for _, box in titles]
        pad = max(12, max(b - t for l, t, r, b in boxes) * 2 // 5)
        height = sum(b - t + 2 * pad for l, t, r, b in boxes)
        width = max(source.size[0] // 2, max(r - l for l, t, r, b in boxes) + 2 * pad)
        sheet = Image.new('RGB', (width, height), 'white')
        bands = []
        top = 0
        for left, y, right, bottom in boxes:
            h = bottom - y
            sheet.paste(source.crop((left, y, right, bottom)), (pad, top + pad))
            bands.append(((top + pad) / height, (top + pad + h) / height))
            top += h + 2 * pad
        out = BytesIO()
        sheet.save(out, 'PNG')
        return out.getvalue(), bands


def read_lines(words, bands):
    names = []
    for low, high in bands:
        matches = sorted((w for w in words if low <= (w['bounds'][1] + w['bounds'][3]) / 2 <= high),
                         key=lambda w: w['bounds'][0])
        # Drop the whole line if recognition is uncertain about part of a name.
        if any(w['confidence'] < .5 for w in matches):
            names.append('')
            continue
        text = ' '.join(w['text'].strip() for w in matches).strip()
        # Vision commonly inserts typographic whitespace at boundaries between Chinese and Latin.
        text = re.sub(r'(?<=[A-Za-z0-9])\s+(?=[\u3400-\u9fff])|(?<=[\u3400-\u9fff])\s+(?=[A-Za-z0-9])', '', text)
        names.append(text if 1 <= len(text) <= 80 else '')
    return names


async def add_public_result_titles(raw, cleaned, goal, capture, reread, fields, directory):
    observation = public_titles(raw, goal)
    if observation is None:
        return
    query, size, titles = observation
    pic = await capture()
    after = await reread(filter=False)
    if not isinstance(after, dict) or fields(after) or public_titles(after, goal) != observation:
        return
    composed = title_image(pic, size, titles)
    if not composed:
        return
    # Some guarded states have a different tree shape (for example a consent prompt).
    try:
        targets = [at_path(cleaned['a11y_tree'], path) for path, box in titles]
    except (IndexError, KeyError):
        return
    if any(bounds(target) != box for target, (_, box) in zip(targets, titles)):
        return
    image, bands = composed
    digest = sha256(image).hexdigest()
    directory = Path(directory) / 'public-result-ocr'
    directory.mkdir(mode=0o700, exist_ok=True)
    path = directory / (digest + '.png')
    meta = path.with_suffix('.json')
    if not path.exists():
        path.write_bytes(image)
    if meta.exists():
        names = json.loads(meta.read_text())['titles']
    else:
        names = read_lines(await recognize(path), bands)
        if any(names):
            meta.write_text(json.dumps(dict(query=query, titles=names, titleBounds=[b for _, b in titles],
                                            image=path.name, source='local_screen_ocr'), ensure_ascii=False, indent=2))
    for target, name in zip(targets, names):
        if name:
            target['text'] = name


INTERNAL_TREE_CHECK = ContextVar('public_result_ocr_bypass', default=False)


def guard_with_public_results(private, goal, directory):
    # Observe the same raw input the normal guard processes. Never expose the raw frame as a tool.
    driver = private.driver
    get_raw, capture = driver.get_ui_tree, driver.screenshot
    last_raw = ContextVar('public_result_raw', default=None)

    async def remember(*args, **kwargs):
        raw = await get_raw(*args, **kwargs)
        last_raw.set(raw)
        return raw

    driver.get_ui_tree = remember
    private.guard_screenshots()
    get_guarded = driver.get_ui_tree

    async def guarded(*args, **kwargs):
        if INTERNAL_TREE_CHECK.get():
            return await get_guarded(*args, **kwargs)
        token = last_raw.set(None)
        try:
            cleaned = await get_guarded(*args, **kwargs)
            raw = last_raw.get()
            if (not isinstance(raw, dict) or not isinstance(cleaned, dict) or private.protected or
                    public_titles(raw, goal) is None or private.fields(raw)):
                return cleaned
            if cleaned is raw:
                cleaned = deepcopy(cleaned)
            await add_public_result_titles(raw, cleaned, goal, capture, get_raw, private.fields, directory)
            return cleaned
        finally:
            last_raw.reset(token)

    driver.get_ui_tree = guarded
