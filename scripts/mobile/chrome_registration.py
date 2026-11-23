"""USB Chrome registration preview. Operates the selected public event tab only."""
import asyncio
import json
import hashlib
from contextlib import AsyncExitStack, suppress
import shlex
import subprocess
from pathlib import Path
from urllib.parse import urlsplit
from urllib.request import ProxyHandler, build_opener

# Page text is untrusted. Return only ticket labels, input labels, and fixed status markers.
INSPECT = r"""(() => {
  const visible = e => e.getClientRects().length && getComputedStyle(e).visibility !== 'hidden';
  const text = e => (e.innerText || '').trim();
  const labels = [...document.querySelectorAll('h1,h2,h3,h4,strong,[role=heading]')].filter(visible)
    .map(text).filter(s => /^[\u4e00-\u9fffA-Za-z· ]{1,10}票$/.test(s) && !/购票|门票|买票/.test(s));
  const body = document.body?.innerText || '';
  const inputs = [...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter(visible);
  const fields = [...new Set(inputs.map(e => [e.placeholder,e.getAttribute('aria-label'),
    ...[...(e.labels||[])].map(text)].filter(Boolean).join(' ')).flatMap(s =>
    s.match(/真实姓名|参会人姓名|姓名|联系电话|手机号码|手机号|证件类型|证件号码|身份证号|电子邮箱|邮箱|公司名称|部门和职位|验证码|产品分论坛|行业分论坛|开发者分论坛/g)||[]))];
  const dialogs = [...document.querySelectorAll('[role=dialog],dialog[open],[class*=modal],[class*=Modal],[class*=popup]')].filter(visible);
  const modal = dialogs.map(text).join(' ').slice(0,4000);
  const origin = location.hostname;
  const sms = inputs.some(e=>/验证码/.test([e.placeholder,e.getAttribute('aria-label'),...(Array.from(e.labels||[],text))].join(' '))) &&
    [...document.querySelectorAll('button')].some(e=>visible(e)&&/获取验证码|发送验证码/.test(text(e)));
  const loginPage = /(?:^|[./_-])(?:login|passport|signin|sign-in)(?:$|[./_-])/i.test(location.hostname+location.pathname);
  const privateControl = inputs.some(e => ['password','email','tel'].includes(e.type) ||
    /(?:password|one-time-code|cc-number|cc-csc|passport|national-id)/i.test(e.autocomplete || '') ||
    /护照|账号|密码|住址|银行卡|验证码/.test([e.placeholder,e.getAttribute('aria-label'),...(Array.from(e.labels||[],text))].join(' ')));
  return {origin, ready:document.readyState, loaded:body.trim().length>0, tickets:fields.length || privateControl ? [] : [...new Set(labels)], fields, sms, privateControl, login:loginPage||/请先登录|扫码登录|验证码登录|登录后报名|登录火山引擎|登录\/注册|火山引擎账号登录/.test(modal||body),
    scan:/扫码|扫描二维码|长按识别|微信扫一扫/.test(modal||body),payment:/确认支付|立即付款/.test(modal||''),
    modal:!!dialogs.length};
})()"""

# Require a ticket listing card and exactly one entry control. A checkout or submit page never matches.
SELECT = r"""(ticket => {
  if (document.querySelector('input:not([type=hidden]),select,textarea')) {
    const active = [...document.querySelectorAll('input:not([type=hidden]),select,textarea')].filter(e=>e.getClientRects().length && e.type!=='search');
    if (active.length) return false;
  }
  const heads = [...document.querySelectorAll('h2,h3,h4,[role=heading]')].filter(e=>e.innerText.trim()===ticket && e.getClientRects().length);
  if (heads.length !== 1) return false;
  const card = heads[0].closest('article,li,[role=listitem]');
  if (!card || [...card.querySelectorAll('h2,h3,h4,[role=heading]')].filter(e=>/票$/.test(e.innerText.trim())).length !== 1) return false;
  const buttons=[...card.querySelectorAll('button,a,[role=button]')].filter(e=>e.getClientRects().length && !e.disabled && ['立即购票','去报名','查看报名表','立即报名'].includes(e.innerText.trim()));
  if (buttons.length !== 1) return false;
  buttons[0].scrollIntoView({block:'center'}); buttons[0].click(); return true;
})"""


def url_key(url):
    """Bind a continuation to one document without logging its query string."""
    return hashlib.sha256(url.split('#', 1)[0].encode()).hexdigest()


def same_origin(url, official):
    location = urlsplit(url)
    return location.scheme == 'https' and location.netloc == official.netloc


def opened_ticket_tab(tabs, parent_id, previous_ids, opened_urls, official):
    matches = [row for row in tabs
               if row.get('type') == 'page' and row['id'] not in previous_ids
               and same_origin(row.get('url', ''), official)
               and (row.get('openerId') == parent_id or row['url'] in opened_urls)]
    return matches[0] if len(matches) == 1 else None


class ChromePage:
    def __init__(self, socket):
        self.socket = socket
        self.sequence = 0
        self.opened_urls = set()

    async def call(self, method, params=None):
        self.sequence += 1
        await self.socket.send(json.dumps(dict(id=self.sequence, method=method, params=params or {})))
        while True:
            reply = json.loads(await asyncio.wait_for(self.socket.recv(), 6))
            if reply.get('method') == 'Page.windowOpen':
                self.opened_urls.add(reply.get('params', {}).get('url', ''))
            if reply.get('id') == self.sequence:
                if 'error' in reply:
                    raise RuntimeError('浏览器当前页面已变化')
                return reply['result']

    async def evaluate(self, expression, gesture=False):
        result = await self.call('Runtime.evaluate', dict(expression=expression, returnByValue=True, userGesture=gesture))
        if 'exceptionDetails' in result:
            return None
        return result['result'].get('value')


def reached_gate(page):
    return page and any(page.get(k) for k in ('login', 'sms', 'privateControl', 'fields', 'payment', 'scan'))


async def usb_registration(serial, target, trace, latch, artifact_dir, private_input=None):
    import websockets
    url = target['url']
    official = urlsplit(url)
    if official.scheme != 'https' or not official.hostname or official.username or official.password or official.port:
        raise ValueError('需要已核实的 HTTPS 报名页')
    evidence = []
    path = Path(artifact_dir) / 'registration-evidence.json'

    def record(screen, page):
        evidence.append(dict(screen=screen, **page))
        path.write_text(json.dumps(evidence, ensure_ascii=False, indent=2))

    def end(status, summary, wait=None, choices=None, continuation=None):
        return dict(status=status, summary=summary, waitReason=wait, registrationChoices=choices or [],
                    registrationTab=continuation, steps=len(evidence), submitted=False)

    def adb(*args):
        return subprocess.check_output(['adb', '-s', serial, *args], timeout=15, text=True,
                                       stderr=subprocess.DEVNULL).strip()

    latch.ensure()
    with trace.span('device_connect', 'connect'):
        port = await asyncio.to_thread(adb, 'forward', 'tcp:0', 'localabstract:chrome_devtools_remote')
    try:
        base = f'http://127.0.0.1:{int(port)}'
        client = build_opener(ProxyHandler({}))

        def tabs():
            with client.open(base + '/json/list', timeout=4) as response:
                return [t for t in json.load(response) if t.get('type') == 'page']

        resume = target.get('registrationTab')
        if target.get('resume') and not resume:
            return end('incomplete', '无法核对上一次的手机报名标签页，请在手机上保留表单。')
        if not resume:
            with trace.span('device_connect', 'launch_app'):
                latch.ensure()
                await asyncio.to_thread(adb, 'shell', 'am', 'start', '-W', '-a', 'android.intent.action.VIEW',
                                        '-d', shlex.quote(url), '-p', 'com.android.chrome')
        async with AsyncExitStack() as sockets:
            async def connect(tab):
                socket = await sockets.enter_async_context(websockets.connect(tab['webSocketDebuggerUrl'],
                                                           open_timeout=4, max_size=1_000_000))
                return ChromePage(socket)

            async def protect(page, reader):
                if not private_input or not reached_gate(page):
                    return
                location = await reader.evaluate('location.href')
                legacy_form = bool(page.get('fields')) and not any(page.get(k) for k in ('login', 'sms', 'payment', 'scan'))
                await private_input.registration({'packageName':'com.android.chrome'}, target, [location or ''], legacy_form)

            with trace.span('observe', 'get_state'):
                tab = None
                for _ in range(5):
                    latch.ensure()
                    rows = await asyncio.to_thread(tabs)
                    for row in rows:
                        if not same_origin(row.get('url', ''), official):
                            continue
                        if resume:
                            if row['id'] != resume['id'] or url_key(row['url']) != resume['key']:
                                continue
                        elif url_key(row['url']) != url_key(url):
                            continue
                        candidate = await connect(row)
                        if await candidate.evaluate("document.visibilityState === 'visible'"):
                            tab, reader = row, candidate
                            break
                    if tab:
                        break
                    await asyncio.sleep(.4)
                if not tab:
                    return end('incomplete', '未能在 Redmi 的 Chrome 前台核对本次报名页。')
                page = await reader.evaluate(INSPECT)
                for _ in range(4):
                    if reached_gate(page) or (page and page['tickets']):
                        break
                    await asyncio.sleep(.5)
                    page = await reader.evaluate(INSPECT)
            if not page:
                return end('incomplete', '报名页尚未加载出可核对的内容。')
            await protect(page, reader)
            record('resume' if resume else 'event', page)
            chosen = target.get('ticket')
            if chosen and chosen in page['tickets'] and not resume and not reached_gate(page):
                # The site may open a new tab. Associate it with this actual click before reading it.
                await reader.call('Page.enable')
                previous_ids = {t['id'] for t in await asyncio.to_thread(tabs)}
                original, parent_id = reader, tab['id']
                with trace.span('action', 'click') as click:
                    latch.ensure()
                    expression = ('location.href.split("#")[0] === ' + json.dumps(url.split('#', 1)[0])
                                  + ' && ' + SELECT + '(' + json.dumps(chosen) + ')')
                    if not await reader.evaluate(expression, gesture=True):
                        click.finish('incomplete', 'evidence_incomplete')
                        return end('incomplete', '未能唯一定位指定票种的入口。')
                    record('ticket_entry_clicked', {'ticket': chosen, 'origin': official.hostname})
                for _ in range(12):
                    await asyncio.sleep(.65)
                    latch.ensure()
                    with trace.span('observe', 'get_state'):
                        if reader is original:
                            # Ensures windowOpen notifications received after the click response are consumed.
                            await original.call('Page.getFrameTree')
                            rows = await asyncio.to_thread(tabs)
                            child = opened_ticket_tab(rows, parent_id, previous_ids, original.opened_urls, official)
                            if child:
                                tab, reader = child, await connect(child)
                        # Once the original document navigates, only inspect same-origin content.
                        page = await reader.evaluate('location.origin === ' + json.dumps('https://' + official.netloc)
                                                     + ' ? ' + INSPECT + ' : null')
                    if reached_gate(page):
                        break
                await protect(page, reader)
                record('after_ticket_selection', dict(ticket=chosen, new_tab=reader is not original, **(page or {})))

            if reached_gate(page):
                location = await reader.evaluate('location.href')
                continuation = {'id':tab['id'], 'key':url_key(location)} if location and same_origin(location, official) else None
                fields = ' 可见资料项有' + '、'.join(page['fields']) + '。' if page['fields'] else ''
                if page.get('sms') or '验证码' in page['fields'] or page['login']:
                    message = '报名页要求手机验证或登录。' + fields + '请在 Redmi 上完成验证，完成后回复“好了”。'
                    return end('waiting_user', message, 'human_verification', continuation=continuation)
                if page['fields']:
                    return end('waiting_user', '已打开报名表。' + fields + '请在手机上填写，停在最后提交前。', 'registration_form', continuation=continuation)
                if page['payment']:
                    return end('waiting_user', '报名页已到支付确认。', 'registration_form', continuation=continuation)
                return end('waiting_user', '报名页提示需扫码或识别二维码。', 'registration_form', continuation=continuation)
            if not chosen and page and page['tickets']:
                return end('waiting_user', '手机报名页显示：' + '、'.join(page['tickets']) + '。你选哪种？',
                           'registration_choice', page['tickets'])
            return end('incomplete', '已点击指定票种，尚未在手机上读到后续报名表。' if chosen else '报名页尚未显示票种或表单。')
    finally:
        # The device may have been unplugged. Do not mask the original outcome with a cleanup exception.
        with suppress(subprocess.SubprocessError):
            await asyncio.to_thread(adb, 'forward', '--remove', 'tcp:' + port)
