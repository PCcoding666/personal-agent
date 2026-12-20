"""Read-only Meituan restaurant and signature menu evidence.

Join a collapsed menu header to its immediately preceding store only when the
merchant fields still agree. A category in the sidebar alone proves nothing
about the visible product cards.
"""
import re
from dataclasses import dataclass, field


CUISINE = re.compile(r'酸菜鱼|烤鱼|水煮鱼|火锅|烧烤|烤肉|日料|早茶|顺德菜|潮汕菜|粤菜|川菜|湘菜|东北菜|西餐')
RATING = re.compile(r'([1-5](?:\.\d)?)分?(?:及?以上|起)')
DISH_COUNT = re.compile(r'([1-9一二两三四五六七八九])道')
PLURAL = re.compile(r'一些|几家|多家')
DISTANCE = re.compile(r'距您(\d+(?:\.\d+)?(?:km|m|米|公里))')
SOLD = re.compile(r'月售\d')
CATEGORY = re.compile(r'(?:本店|店铺)?招牌(?:必点)?(?:好菜|菜品|菜|推荐)?[🔥⭐🌟]*')


def simple_request(goal, cuisine):
    """Only short, fully understood single-menu requests can finish early."""
    goal = goal.removesuffix('(只读查询,不预订、不下单、不付款)')
    # Reject unparsed constraints (e.g. review, budget, named store, ranking).
    if len(re.findall(r'一家|1家', goal)) > 1:
        return False
    rest = goal.replace(cuisine, '', 1) if cuisine else goal
    rest = RATING.sub('', rest, count=1)
    rest = DISH_COUNT.sub('', rest, count=1)
    rest = PLURAL.sub('', rest, count=1)
    rest = re.sub(r'[，,;。.!?、]|呃|哈喽|你好|请|你|帮我|给我|一下|这个|那个|在|用|打开|美团|上|搜|找|查|个|'
                  r'离我近|附近|评分|一家|1家|餐厅|饭店|店|的|然后|他们|挑|推荐|看|招牌菜|和|价格|多少钱', '', rest)
    return not rest and '招牌菜' in goal and len(DISH_COUNT.findall(goal)) == 1


def card_price(fields):
    """Prefer the main ¥ + numeric amount, never a crossed-out ¥99 or 立省¥1."""
    if fields.count('¥') == 1:
        tail = fields[fields.index('¥') + 1:]
        if tail and tail[0] == '到手价':
            tail = tail[1:]
            if tail and re.fullmatch(r'¥\d+(?:\.\d+)?', tail[0]):
                tail = tail[1:]
        start = '起' in tail
        if tail and tail[0] == '起':
            tail = tail[1:]
        if not tail:
            return ''
        price = tail[0]
        if len(tail) > 1 and re.fullmatch(r'\.\d{1,2}', tail[1]):
            price += tail[1]
        if re.fullmatch(r'\d{1,4}(?:\.\d{1,2})?', price):
            return price + ('元起' if start else '元')
    return ''


def menu_cards(items, selected):
    """Read monthly-sales anchored cards, clipped at the next card/category."""
    # The active category is repeated as a heading to the right of the sidebar.
    # Inactive entries appear once. Never infer signature status from sales.
    headers = [i for i, t in enumerate(items) if t in selected]
    start = headers[1] if len(headers) > 1 else len(items)
    sidebar = set(items[:start])
    breaks = [i for i, t in enumerate(items) if i > start and t in sidebar]
    end = breaks[0] if breaks else len(items)
    cards = [i for i, t in enumerate(items) if i > 0 and SOLD.match(t)]
    for i, following in zip(cards, cards[1:] + [len(items)+1]):
        name = items[i-1]
        if not re.search('[一-龥]', name) or len(name) > 42 or re.search(r'评分|仅剩|优惠|已选中|评价|配送|[¥<>]', name):
            continue
        signature = start < i-1 < end
        fields = items[i+1:min(following-1, end)] if signature else []
        yield name, card_price(fields)


@dataclass
class Restaurant:
    name: str
    rating: str
    distance: str
    pickup: bool
    dishes: dict = field(default_factory=dict)
    example: str = ''
    relevant: bool = False
    signatures: tuple = ()

    def summary(self, count):
        distance = ('，自取距您' if self.pickup else '，距您') + self.distance if self.distance else ''
        example = '，菜单有' + self.example if self.example and self.example not in self.dishes else ''
        menu = '、'.join(name + ' ' + price for name, price in list(self.dishes.items())[:count])
        if not menu and self.signatures:
            menu = '、'.join(self.signatures[:count]) + '（单价待核对）'
        return f'{self.name} {self.rating}分{distance}{example}' + ('，招牌菜有' + menu if menu else '')


class DiningProgress:
    def __init__(self, goal):
        cuisines = CUISINE.findall(goal)
        self.cuisine = cuisines[0] if cuisines else ''
        threshold = RATING.search(goal)
        self.min_rating = float(threshold[1]) if threshold else 0
        count = DISH_COUNT.search(goal)
        digits = dict(zip('一二三四五六七八九两', '1234567892'))
        self.count = int(digits.get(count[1], count[1])) if count else 2
        self.near = bool(re.search(r'附近|离我近', goal))
        self.simple = simple_request(goal, self.cuisine)
        self.plural = bool(PLURAL.search(goal))
        self.restaurants = {}
        self.active = None

    def accepts(self, name, rating, distance):
        return (float(rating) >= self.min_rating and not re.search(r'[ァ-ヶ/\\]', name)
                and name.count('(') == name.count(')') and (not self.near or bool(re.fullmatch(r'\d+(?:m|米)', distance))))

    def _dine_in(self, items, elements, previous, facts):
        # Only bind an adjacent merchant header → signature row → price list.
        # Any other navigation clears that association.
        store = dine_in_header(items)
        if store:
            if float(store.rating) < self.min_rating:
                return None
            self.active = 'header', store
            return ('menu', store.name, '到店详情')
        if not previous:
            return None
        phase, store = previous
        if phase == 'header' and {'菜品','更多推荐','商家招牌','推荐菜'}.issubset(items):
            names = merchant_dishes(elements)
            if not names or (self.cuisine and self.cuisine not in store.name and
                             not any(self.cuisine in n for n in names)):
                return None
            store.signatures = names
            store.relevant = True
            self.restaurants[(store.name,store.rating,store.distance,False)] = store
            self.active = 'signatures', store
            facts.add(('restaurant',store.name,store.rating))
            facts.update(('dish',store.name,n) for n in names)
            return ('menu', store.name, '商家招牌')
        if (phase == 'signatures' and len(items) >= 3 and items[:2] == ['推荐菜', '图册菜单']
                and re.fullmatch(r'网友推荐(?:\(\d+\))?', items[2])):
            # A standalone ¥ amount can be a group voucher. Only an exact
            # signature name plus its own contiguous price can fill that slot.
            for i, name in enumerate(items[:-1]):
                price = re.fullmatch(r'¥(\d{1,4}(?:\.\d{1,2})?)',items[i+1])
                if price and name in store.signatures and items.count(name) == 1:
                    store.dishes[name] = price[1] + '元'
                    facts.add(('signature',store.name,name,store.dishes[name]))
            self.active = 'prices', store
            return ('menu',store.name,'到店价格')
        return None

    def observe(self, items, selected, facts, elements=()):
        previous, self.active = self.active, None
        if '点菜已选中' not in items:
            return self._dine_in(items, elements, previous, facts)
        divider = items.index('点菜已选中')
        header = items[:divider]
        rating = next((i for i, t in enumerate(header) if re.fullmatch(r'评分[1-5]\.\d', t)), None)
        if rating is None:
            return None
        score = header[rating][2:]
        distance = next((m[1] for t in header if (m := DISTANCE.fullmatch(t))), '')
        key = tuple(header[rating:])
        title = header[rating-1] if rating else ''
        if title in ('', '商家背景墙'):
            if not previous or not distance or previous[0] != key:
                return None
            store = previous[1]
        else:
            if (not re.search('[一-龥]', title) or len(title) > 42 or title in ('堂食店', '位置', '实拍')
                    or not self.accepts(title, score, distance)):
                return None
            pickup = '自取' in header
            store = self.restaurants.setdefault((title, score, distance, pickup), Restaurant(title, score, distance, pickup))
        self.active = key, store
        cards = list(menu_cards(items[divider:], selected))
        if self.cuisine and self.cuisine not in store.name and not store.example:
            store.example = next((n for n, _ in cards if self.cuisine in n), '')
        store.relevant = not self.cuisine or self.cuisine in store.name or bool(store.example)
        for name, price in cards:
            if price:
                store.dishes.setdefault(name, price)
        if store.relevant:
            facts.add(('restaurant', store.name, score))
            for name, price in store.dishes.items():
                facts.add(('signature', store.name, name, price))
        return ('menu', store.name, '招牌菜' if any(price for _, price in cards) else '其他')

    def matches(self):
        return [s for s in self.restaurants.values() if s.relevant]

    def sufficient(self):
        if not self.simple or not self.active:
            return False
        store = self.active[1]
        return bool(store.relevant and self.accepts(store.name, store.rating, store.distance)
                    and len(store.dishes) >= self.count)

    def summary(self, ready):
        stores = [self.active[1]] if ready and self.active else self.matches()[:5]
        return '；'.join(store.summary(self.count) for store in stores)


def dine_in_header(items):
    """The in-store card shows the rating between the title and review count."""
    if not {'头部评价区域', '头部地址区域', '菜品', '优惠', '更多推荐'}.issubset(items):
        return None
    i = items.index('头部评价区域')
    if i < 1 or i+2 >= len(items) or items[i+2] != '分' or not re.fullmatch(r'[1-5]\.\d', items[i+1]):
        return None
    # Meituan sometimes appends the shop badge's accessibility index.
    name = re.sub(r'(?<=店\))0$', '', items[i-1])
    distances = {m[1] for t in items if (m := DISTANCE.match(t))}
    if not re.search('[一-龥]', name) or len(name)>42 or len(distances)!=1:
        return None
    return Restaurant(name, items[i+1], distances.pop(), False)


def merchant_dishes(elements):
    # Accessibility order interleaves two carousels. Bind by y coordinates,
    # never attribute the next row (网友推荐) to the restaurant's signature list.
    cells = []
    for node in elements:
        text = str(node.get('text') or '').strip()
        bounds = str(node.get('bounds') or '')
        if not text or not re.fullmatch(r'\d+,\d+,\d+,\d+', bounds):
            continue
        x, y, right, bottom = map(int, bounds.split(','))
        cells.append((text, x, y, right, bottom))
    tops = [b for t, _, _, _, b in cells if t == '商家招牌']
    ends = [y for t, _, y, _, _ in cells if '网友推荐' in t]
    if len(tops)!=1 or len(ends)!=1:
        return ()
    return tuple(dict.fromkeys(t for t,x,y,r,b in sorted(cells,key=lambda c:c[1])
                               if tops[0] < y < b < ends[0] and r-x >= b-y
                               and re.fullmatch(r'[一-龥·]{2,24}', t)
                               and not re.search('团购|抢购|主推|点击|更多|推荐|已售|区域',t)))
