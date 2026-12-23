"""Small, per-attempt evidence ledger for read-only mobile lookups.

Only public, app-specific facts leave the process. Other pages are compared
using hashes. A navigation budget alone never implies that a result was found.
"""
import hashlib
import io
import re
import unicodedata
from collections import deque

from dining_progress import CATEGORY, DiningProgress, cuisine_match, store_name


class LookupStop(RuntimeError):
    """Stop before a gesture when evidence is sufficient or input is needed."""


class DeadlockDetected(LookupStop):
    pass


def compact(text):
    return re.sub(r'[\s\u2066-\u2069]', '', unicodedata.normalize('NFKC', str(text or '')))


def labels(ui):
    return [compact(e['text']) for e in getattr(ui, 'elements', []) or []
            if e.get('text') and not e['text'].startswith(('android.', 'androidx.', 'com.'))]


def digest(text):
    return hashlib.sha256(text.encode()).digest()


def visual_page_key(screenshot, rows):
    """Local, lossy navigation hint only. No raw pixels or chat strings are retained."""
    if not screenshot:
        return None
    from PIL import Image
    try:
        with Image.open(io.BytesIO(screenshot)) as image:
            width, height = image.size
            # Reject privacy placeholders, corrupt images and implausible frames.
            if min(width, height) < 200 or max(width, height) > 4096:
                return None
            # Ignore the changing header, right scrollbar and bottom controls.
            body = image.crop((0, height//5, width*19//20, height*9//10))
            grid = body.convert('L').resize((8, 16), Image.Resampling.BOX)
            layout = bytes(level // 32 for level in grid.tobytes())
    except (OSError, ValueError, Image.DecompressionBombError):
        return None

    # Only stable navigation anchors may disambiguate similar layouts.
    # A message, unread count or timestamp must not count as new progress.
    controls = {'通讯录', '发现', '最近在搜', '搜索历史', '搜索指定内容', '可按住转文字', '按住说话'}
    anchors = {label for row in rows if row.get('confidence', 0) >= .5
               and (label := compact(row.get('text'))) in controls}
    return hashlib.sha256(layout + '|'.join(sorted(anchors)).encode()).digest()


class DeadlockDetector:
    def __init__(self, *, max_same_state=5, max_repeat_query=3, max_swipe_streak=6):
        self.max_same_state = max_same_state
        self.max_repeat_query = max_repeat_query
        self.max_swipe_streak = max_swipe_streak
        self._last_fp = None
        self.same_state_streak = self.swipe_streak = 0
        self.query_counts = {}
        self.history = deque(maxlen=8)
        self.seen = set()

    @staticmethod
    def _fingerprint(ui):
        phone = getattr(ui, 'phone_state', None) or {}
        text = '|'.join(labels(ui)) or compact(getattr(ui, 'formatted_text', ''))
        text = re.sub(r'\b\d{1,2}:\d{2}(?::\d{2})?\b|\d+秒后|\d+分钟到达', '', text)
        return phone.get('packageName'), phone.get('activityName'), digest(text)

    def record(self, ui_obj, action, *, typed_text=None, target=None, page=None, evidence=()):
        fp = self._fingerprint(ui_obj)
        state = (fp[:2], page or fp[2])
        # A slightly different tap on the same visual-only row can still
        # reproduce the same A-B-A-B path. Keep normal element targets exact.
        if fp[0] == 'com.tencent.mm' and isinstance(page, bytes) and action == 'tap_point':
            target = None
        # New results reset the no-progress budget. Clocks, ad counters and
        # a refreshed fare for the same route are not new candidates.
        facts = {digest(str(v)) for v in evidence}
        if action == 'swipe' and not page:
            for item in labels(ui_obj):
                if re.search(r'元|人均|[¥￥]|评分|分钟|[店馆厅]|[0-9]米|第\d+名', item):
                    facts.add(digest(item))
        advanced = bool(facts - self.seen)
        self.seen.update(facts)
        if advanced:
            self.swipe_streak = 0
            self.query_counts.clear()
        self.same_state_streak = self.same_state_streak + 1 if state == self._last_fp and not advanced else 1
        self._last_fp = state
        self.swipe_streak = (self.swipe_streak + 1) if action == 'swipe' else 0
        if action == 'type' and isinstance(typed_text, str):
            norm = compact(typed_text)
            if len(norm) >= 2:
                key = digest(norm)
                self.query_counts[key] = self.query_counts.get(key, 0) + 1
                if self.query_counts[key] >= self.max_repeat_query:
                    detail = '' if fp[0] == 'com.tencent.mm' else f'「{norm[:20]}」'
                    raise DeadlockDetected(f'重复搜索{detail}没有新结果，已停止重搜。')
        self.history.append((state, action, target, len(self.seen)))
        seq = list(self.history)
        for period in (2, 3, 4):
            if len(seq) < 2 * period:
                continue
            previous, current = seq[-2*period:-period], seq[-period:]
            if (previous[-1][3] == current[-1][3] and
                    [s[:3] for s in previous] == [s[:3] for s in current]
                    and len({s[0] for s in current}) > 1):
                raise DeadlockDetected(f'连续两轮重复切换 {period} 个页面，没有新增有效信息。')
        if self.swipe_streak >= self.max_swipe_streak:
            raise DeadlockDetected(f'连续翻页后没有新增可核实信息，已在第 {self.swipe_streak} 次滑动前暂停。')
        if self.same_state_streak >= self.max_same_state:
            raise DeadlockDetected('页面持续没有新信息，已停止重复操作。')


def restaurants(rows, ratings, cuisine=''):
    """Join OCR only inside a single title + rating + distance band."""
    for text, x, y, h in rows:
        match = re.search(r'([1-5]\.\d)(?:\d+(?:\.\d+)?万?条)?人均[¥￥]?(\d+)', text)
        if not match or match[1] not in ratings:
            continue
        names = [s for s, left, top, _ in rows if abs(left-x) <= 1.1*h and .55*h < y-top < 2.6*h
                 and 3 <= len(s) <= 42 and re.search('[一-龥]', s) and not re.search(r'优惠|领券|¥|团购|人均', s)]
        distances = {m[0] for s, left, top, _ in rows if abs(top-y) < h*.65 and left >= x-h
                     if (m := re.search(r'\d+(?:\.\d+)?(?:km|m|米|公里)$', s))}
        if len(names) == 1 and len(distances) == 1 and cuisine_match(cuisine, names[0]+' '+text):
            yield store_name(names[0]), match[1], distances.pop(), match[2]


def ocr_lines(rows):
    return [(compact(row['text']), row['box'][0], row['box'][1], max(1, row['box'][3]-row['box'][1]))
            for row in rows if row.get('confidence', 0) >= .3]


def _duration_minutes(value):
    hours, sep, rest = value.rpartition('小时')
    mins = (rest if sep else value).rstrip('分钟')
    return int(hours or 0) * 60 + int(mins or 0)


def checked_route_rows(rows, captured_minute):
    """Amap's thin separators sometimes OCR as digits: 公里|28分钟 → 公里128分钟,
    公里|1小时31分 → 公里11小时31分.

    Compare both possible readings with the arrival clock on the same frame.
    Never trim a real leading 1 on the basis of journey length alone.
    """
    arrivals = set()
    for row in rows:
        eta = re.search(r'预计([01]?\d|2[0-3]):([0-5]\d)到达', compact(row['text']))
        if eta and row.get('confidence', 0) >= .3:
            arrivals.add((int(eta[1])*60 + int(eta[2]) - captured_minute) % 1440)
    result = []
    for row in rows:
        raw = compact(row['text'])
        ambiguous_hm = re.search(r'(?:公里|km)(1\d)小时([0-5]?\d)分(?:钟)?', raw)
        if ambiguous_hm:
            hrs, mins = ambiguous_hm[1], int(ambiguous_hm[2])
            valid_h = {int(h) for h in (hrs, hrs[1:]) if (int(h) * 60 + mins) > 0 and
                       len(arrivals) == 1 and abs(next(iter(arrivals)) - (int(h) * 60 + mins)) <= 5}
            if len(valid_h) == 1:
                result.append({**row, 'text': f'行程约{valid_h.pop()}小时{mins}分'})
            continue
        ambiguous = re.search(r'(?:公里|km)(1\d{1,2})分钟', raw)
        if not ambiguous:
            result.append(row)
            continue
        minutes = ambiguous[1]
        # Arrival estimates include a small pickup allowance. Do not infer a
        # duration solely from an ETA, or feed a corrupted distance to the LLM.
        valid = {int(n) for n in (minutes, minutes[1:]) if int(n) > 0 and
                 len(arrivals) == 1 and abs(next(iter(arrivals))-int(n)) <= 4}
        if len(valid) == 1:
            result.append({**row, 'text': f'行程约{valid.pop()}分钟'})
    return result


class LookupProgress:
    def __init__(self, goal, package):
        self.goal = compact(goal)
        self.package = package
        explicit_multi_mode = bool(re.search(r'地铁|公共交通|公交', goal)) and bool(re.search(r'打车|网约车|出租', goal))
        implicit_fastest_mode = (
            not re.search(r'地铁|公共交通|公交|打车|网约车|出租|驾车|开车|自驾|骑行|步行|高铁|火车', goal)
            and bool(re.search(r'怎么(?:去|走).{0,6}最快|如何(?:去|走)?.{0,6}最快|最快的?(?:交通|出行)?(?:方式|方案|路[线径])|哪种(?:交通|出行)?(?:方式)?(?:更)?快|怎么(?:去|走)(?:最|比较)(?:快|省时|方便)', self.goal))
        )
        self.route = package == 'com.autonavi.minimap' and (explicit_multi_mode or implicit_fastest_mode)
        self.dining = package == 'com.sankuai.meituan' and bool(re.search('评分|人均|餐厅|招牌菜|差评', goal))
        self.ranking = package == 'com.taobao.taobao' and '榜' in goal
        self.menu = DiningProgress(self.goal) if self.dining else None
        self.stores = {}
        self.listed = {}
        self.visible_candidates = []
        self.board = ''
        self.legs = {}
        self.minutes = {}
        self.metro_first = False
        self.metro_fastest = False
        self.driving = None
        self.taxi_fare = None
        self.destination = ''
        self.page = None
        self.facts = set()
        self.ready = False
        self.frames = []
        self.question = ''
        self.disabled = False

    def wants_ocr(self, items):
        if self.disabled:
            return False
        return ((self.package == 'com.tencent.mm' and not items)
                or (self.route and 'taxi' not in self.legs and any('特惠快车' in s or s.startswith('车型:') for s in items))
                or (self.route and ('metro' not in self.legs or ('最快' in self.goal and not self.metro_first and not self.metro_fastest))
                    and any(s.startswith('公共交通,') and '已选中' in s for s in items)
                    and not any(s.startswith('方案1,') for s in items)
                    and ('高德推荐,已选中,按钮' in items or '时间短,已选中' in '|'.join(items)))
                or (self.dining and self._rated_list(items) and
                    any(re.fullmatch(r'[1-5]\.\d',s) and float(s) >= self.menu.min_rating for s in items))
                or (self.ranking and not self.board and any('本榜单第' in s for s in items)))

    def _rated_list(self, items):
        return bool({'综合排序','离我最近','距离最近'}.intersection(items)
                    and any(re.fullmatch(r'[1-5]\.\d', s) for s in items))

    def _candidates(self, lines, items):
        for name, rating, distance, price in restaurants(lines, items, self.menu.cuisine):
            if not self.menu.accepts(name, rating, distance, price):
                continue
            # OCR can alter the branch suffix between swipes. Don't count
            # multiple readings of the same card as distinct stores.
            key = (name.partition('(')[0], rating, distance, price)
            if self.listed.setdefault(key, name) != name:
                continue
            self.menu.listings[name] = rating, price
            if not self.menu.budget_met(price):
                continue
            self.stores[name] = f'{name} {rating}分、{distance}、人均{price}元'
            self.facts.add(('store', name, rating, price))
            self.visible_candidates.append(name)
        if self.menu.target:
            self.stores = dict(sorted(self.stores.items(),
                                      key=lambda s:abs(int(self.menu.listings[s[0]][1])-self.menu.target)))

    def dining_hint(self, action):
        """One recoverable hint per candidate or menu. Never tap on the user's behalf."""
        menu = self.menu
        if self.disabled or not menu or not menu.requested or self.ready:
            return ''
        if action == 'swipe' and self.page == ('list',):
            visited = {store.name for store in menu.matches()}
            for name in self.visible_candidates:
                if name in visited or name in menu.reminded:
                    continue
                menu.reminded.add(name)
                return '当前页有候选「' + self.stores[name] + '」，先进入详情核对「菜品」的商家招牌，再换店。'
        if action == 'back' and menu.active and menu.active[0] == 'signatures':
            store = menu.active[1]
            key = ('row',store.name)
            if len(store.signatures) < menu.count and key not in menu.reminded:
                menu.reminded.add(key)
                return (f'此店仅核实{len(store.signatures)}/{menu.count}道。请在「商家招牌」横向小幅左滑，'
                        '保留最后一道作衔接。不要把网友推荐或未显示的条目当成招牌。若没有更多再返回换店。')
        return ''

    def route_hint(self):
        if self.disabled or not self.route or self.ready:
            return ''
        if 'taxi' in self.legs and 'metro' not in self.legs:
            return f'系统已核实打车方案（{self.legs["taxi"][2]}）。还缺公共交通（地铁/公交）耗时与票价，下一步请直接点击顶部「公共交通」按钮读取，不要再点驾车或重复识图。'
        if 'metro' in self.legs and 'taxi' not in self.legs:
            return f'系统已核实公共交通方案（{self.legs["metro"][2]}）。还缺打车耗时与预估价，下一步请直接点击顶部「打车」按钮（若进入后未直接显示报价，不要盲点空白控件，直接调用 tap_text("在这下车") 确认选点），不要点进方案详情页。'
        return ''

    def observe(self, ui, rows, frame, *, screenshot=None):
        self.page = None
        self.visible_candidates.clear()
        if self.disabled or (ui.phone_state or {}).get('packageName') != self.package:
            if self.menu:
                self.menu.active = None
            return
        items = labels(ui)
        if self.package == 'com.tencent.mm' and not items:
            self.page = visual_page_key(screenshot, rows)
            return
        before = self.facts.copy()
        if self.route:
            self._route(items, ocr_lines(rows))
        elif self.menu:
            # Only the category node's own selection flag is relevant. Parent
            # guard labels contain unrelated descendants; never parse as menu text.
            selected = {t for e in (getattr(ui, 'elements', None) or []) if CATEGORY.fullmatch(t := compact(e.get('text')))
                        and '已选中' in (e.get('guardLabel') or '')}
            self.page = self.menu.observe(items, selected, self.facts, getattr(ui, 'elements', None) or [])
            if self.menu.sufficient():
                if self.menu.plural:
                    self.question = '已核实一家店。请告诉我还想查哪家，或回复“仅看已有结果”。'
                else:
                    self.ready = True
            if self._rated_list(items):
                # Do not let rotating promotions reset the swipe detector.
                # A changing results list needs a new verified candidate.
                self.page = ('list',)
                rated = [r for r in rows if '人均' not in compact(r['text']) or r.get('confidence',0) >= .5]
                self._candidates(ocr_lines(rated), items)
                self.facts.add(('list',))
        elif self.ranking:
            if any('本榜单第' in s for s in items):
                board = next((s for s, _, _, _ in ocr_lines(rows) if re.fullmatch(r'[\w·]{2,25}(?:好评|热销|人气)榜', s)), '')
                if board:
                    self.board = board
                    self.facts.add(('board', board))
        if before != self.facts and frame:
            self.frames.append(frame)

    def _route(self, items, lines):
        text = '|'.join(items)
        if '切换起终点' not in text:
            return
        # Never join different journeys. Require a destination from the actual
        # request, independently observed on both tabs.
        start = end = ''
        if ('特惠快车' in text or '车型:' in text) and '切换起终点' in items:
            i = items.index('切换起终点')
            if i >= 2:
                start, end = items[i-2:i]
            mode = 'taxi'
        elif ('地铁优先' in text
              or any(s.startswith('公共交通,') and '已选中' in s for s in items)
              or any(re.fullmatch(r'驾车,\d+分钟,已选中,按钮', s) for s in items)):
            start = next((s[3:] for s in items if s.startswith('起点,')), '')
            end = next((s[3:] for s in items if s.startswith('终点,')), '')
            mode = 'drive' if any(re.fullmatch(r'驾车,\d+分钟,已选中,按钮', s) for s in items) else 'metro'
        else:
            return
        dest = re.sub(r'\([^()]{1,15}(?:口|站)\)$', '', end)
        # The route selector can append a numbered drop-off or plaza entrance to a station.
        # Retain it in the quoted endpoint, only normalise the station for
        # comparison when the caller did not specify a different entrance.
        if not re.search(r'进站口|出站口|出入口|接送区|停车场|广场|[Pp]\d+', self.goal):
            dest = re.sub(r'(?<=站)(?:P\d+(?:快速)?接送区|(?:[东南西北中]{1,2}广场)?[-—·]?(?:负?[一二三四\d]+层)?(?:进站口|出站口))$', '', dest)
        # Amap displays some POIs as “name·city” while speech puts the city
        # first. Keep both components and never strip a branch or parking suffix.
        point, sep, city = dest.rpartition('·')
        if sep and len(point) >= 2 and re.fullmatch('[一-龥]{2,4}', city) and city + point in self.goal:
            dest = city + point
        if not start or len(dest) < 2 or dest not in self.goal or len(start)>40 or len(end)>45:
            return
        if self.destination and self.destination != dest:
            self.legs.clear()
            self.minutes.clear()
            self.metro_first = False
            self.metro_fastest = False
            self.driving = None
            self.taxi_fare = None
        self.destination = dest
        self.page = (mode, start, end)
        self.facts.add(self.page)
        if mode == 'drive':
            # A selected driving plan is useful context, never a ride quote.
            # “预估收入” on a rideshare teaser is a driver's income.
            if ('最快' in self.goal or '驾车' in self.goal) and (start in self.goal or
                    (start == '我的位置' and re.search(r'从我这|当前位置|现在的位置|从这里', self.goal))):
                routes = {m.groups() for s in items if (m := re.fullmatch(
                    r'方案\d+,(\d+分钟),(\d+(?:\.\d+)?公里),.{0,100}已选中', s))}
                if len(routes) == 1:
                    minutes, distance = routes.pop()
                    if '驾车,' + minutes + ',已选中,按钮' in items:
                        self.driving = (start, end, f'驾车约{minutes}、{distance}')
                        self.facts.add(('leg', 'drive'))
            return
        # A fare must always come from the same page as its duration.
        if mode in self.legs and self.legs[mode][:2] != (start, end):
            del self.legs[mode]
            self.minutes.pop(mode, None)
            if mode == 'metro':
                self.metro_first = False
                self.metro_fastest = False
        if mode == 'taxi':
            times = {m[1] for s,_,_,_ in lines if (m := re.search(
                r'(?:行程约|(?:公里|km)(?:[|丨/·]|(?!1\d)))(\d{1,2}小时\d{1,2}分(?:钟)?|\d{1,3}分钟)', s))}
            fares = {m[0] for s,x,y,h in lines if (m := re.fullmatch(r'\d+(?:\.\d+)?[-~至]\d+(?:\.\d+)?元', s))
                     and any('特惠快车' in title and left < x and abs(top-y)<h for title,left,top,_ in lines)}
            fare_prefix = '特惠快车'
            if not fares and '特惠快车' not in text:
                fares = {m[1].replace(',', '，') for s,_,_,_ in lines
                         if (m := re.fullmatch(r'预估(\d+(?:\.\d+)?[-~至]\d+(?:\.\d+)?元(?:,打表计价)?)', s))}
                fare_prefix = '预估'
            if len(times)==len(fares)==1:
                duration = times.pop()
                self.minutes[mode] = _duration_minutes(duration)
                self.legs[mode] = (start, end, f'打车约{duration}，{fare_prefix}{fares.pop()}')
                self.taxi_fare = None
            elif len(fares) == 1 and not times and mode not in self.legs:
                self.taxi_fare = (start, end, f'打车{fare_prefix}{fares.pop()}（未核实预计时长）')
                self.facts.add(('leg_partial', 'taxi_fare'))
        else:
            matched_a11y = False
            for i, item in enumerate(items):
                match = re.match(r'方案\d+,((?:\d+小时)?\d+分(?:钟)?),.*?站,(\d+(?:\.\d+)?元),', item)
                if not match:
                    continue
                detail = item + (items[i+1] if i+1<len(items) and not items[i+1].startswith('方案') else '')
                if '号线' in detail and not re.search('打车|公交车|[0-9]路',detail):
                    self.legs[mode] = (start, end, f'地铁{match[1]}，{match[2]}')
                    self.minutes[mode] = _duration_minutes(match[1])
                    # Amap's recommended first itinerary is one comparable
                    # option. It is not proof of the fastest possible train.
                    self.metro_first = (item.startswith('方案1,') and
                                        '高德推荐,已选中,按钮' in items)
                    self.metro_fastest = ('地铁优先,已选中' in text or '时间短,已选中' in text)
                    matched_a11y = True
                    break
            if (not matched_a11y and lines and not re.search(r'最快的?地铁|地铁优先', self.goal)
                    and any(s.startswith('公共交通,') and '已选中' in s for s in items)):
                rail_cards = []
                for s, x, y, h in lines:
                    m = re.fullmatch(r'约((?:\d+小时)?\d{1,2}分(?:钟)?)[¥￥](\d+(?:\.\d+)?)起', s)
                    if not m:
                        continue
                    for title, left, top, _ in lines:
                        if title in ('高铁动车', '火车') and left < x and abs(top - y) < h:
                            rail_cards.append((top, title, m[1], m[2]))
                if rail_cards:
                    rail_cards.sort(key=lambda r: (0 if r[1] == '高铁动车' else 1, r[0]))
                    _, kind, dur, price = rail_cards[0]
                    self.legs[mode] = (start, end, f'公共交通（{kind}）约{dur}，{price}元起')
                    self.minutes[mode] = _duration_minutes(dur)
                    self.metro_first = ('高德推荐,已选中,按钮' in items)
                    self.metro_fastest = ('时间短,已选中' in text)
        if mode in self.legs:
            self.facts.add(('leg',mode))
        if 'metro' in self.legs and 'taxi' in self.legs:
            metro, taxi = self.legs['metro'], self.legs['taxi']
            same = metro[0] == taxi[0] and (metro[0] in self.goal or metro[0] == '我的位置')
            local = metro[0] == '我的位置' and (
                re.search(r'现在的位置|当前位置|我这里|我的位置|从这里|从我这', self.goal)
                or not re.search(r'从(?!我|这|当|现)[^，,。；;（(]{1,18}(?:去|到|往|走|出发)|起点(?:是|为|在|设)', self.goal)
            )
            compare = (self.metro_first and re.search(r'交通方式|出行方式|最快的?(?:方案|路线)|怎么(?:去|走).{0,6}最快|如何(?:去|走)?.{0,6}最快|哪个快|哪个更快|哪种快|哪种更快', self.goal)
                       and not re.search(r'最快的?(?:公交|地铁)|地铁优先|最短|全部方案|所有方案', self.goal))
            extra = re.search(r'途经|截图|换乘|最早|最晚|末班|出发时间|明天|后天|顺路|绕路|公交车|步行多久|再去|几号线', self.goal)
            self.ready = bool((same or local) and not extra and
                              ('最快' not in self.goal or self.metro_fastest or compare))

    def evidence(self):
        if self.disabled:
            return ''
        if self.legs or self.taxi_fare:
            parts = [f'{a}到{b}，{info}' for a,b,info in self.legs.values()]
            if 'taxi' not in self.legs and self.taxi_fare:
                tf_a, tf_b, tf_info = self.taxi_fare
                parts.append(f'{tf_a}到{tf_b}，{tf_info}')
            if self.ready and '最快' in self.goal and len(self.minutes) == 2:
                taxi, metro = self.minutes['taxi'], self.minutes['metro']
                rail_label = '公共交通' if '公共交通（' in self.legs.get('metro', ('', '', ''))[2] else '地铁'
                faster = '打车用时较短' if taxi < metro else f'{rail_label}用时较短' if metro < taxi else '预计用时相同'
                parts.append('仅比较这两条方案的预计时长，' + faster)
            endpoints = [leg[:2] for leg in self.legs.values()] + ([self.taxi_fare[:2]] if 'taxi' not in self.legs and self.taxi_fare else [])
            if len(endpoints) > 1 and endpoints[0] != endpoints[1]:
                parts.append('两页标注的起终点有差异，时间和价格仅供参考')
            return '；'.join(parts)+'。'
        if self.driving:
            start, end, detail = self.driving
            return f'{start}到{end}，{detail}。仅核实驾车方案，尚不能判断哪种方式最快。'
        if self.menu and self.menu.matches():
            if self.ready:
                return self.menu.summary(True) + '。'
            names = {store.name for store in self.menu.matches()}
            extra = [info for name, info in self.stores.items() if name not in names]
            summary = self.menu.summary(False) + '。'
            if extra:
                summary += '其他列表候选有' + '；'.join(extra[:3]) + '。'
            return '已核实的部分信息（未核齐全部条件）' + summary
        if self.stores:
            return '列表候选（未核齐全部条件）' + '；'.join(list(self.stores.values())[:6]) + '。'
        if self.board:
            return f'当前打开的是「{self.board}」，尚未核实目标榜单及名次。'
        return ''

    def fallback(self, reason, steps):
        if self.disabled:
            return dict(status='incomplete', summary=reason, steps=steps)
        partial = self.evidence()
        if self.ready:
            return dict(status='preview_ready', summary=partial, steps=steps)
        if self.question:
            prompt = self.question
        elif self.ranking:
            prompt = '请指定要查的榜单名称，或回复“仅看已有结果”。'
        elif self.dining:
            missing = '还没核实差评。' if '差评' in self.goal else ''
            if self.menu.requested and not self.menu.matches():
                missing += f'还没核实{self.menu.stores_needed}家店各{self.menu.count}道招牌菜。'
            elif '招牌菜' in self.goal and not any(store.dishes or store.signatures for store in self.menu.matches()):
                missing += '还没核实招牌菜。'
            prompt = missing + '请指定一家店继续查，或回复“仅看已有结果”。'
        elif self.route:
            missing = '、'.join(label for key,label in [('taxi','打车'),('metro','地铁')] if key not in self.legs)
            prompt = ('还缺' + missing + '的完整耗时和费用。' if missing else '还要核对路线条件。') + '请补充起终点或要优先核对的方式，或回复“仅看已有结果”。'
        else:
            prompt = '请补充筛选条件，或回复“仅看已有结果”。'
        return dict(status='waiting_user', waitReason='call_user', steps=steps,
                    summary=partial+reason+prompt, partialResult=partial)
