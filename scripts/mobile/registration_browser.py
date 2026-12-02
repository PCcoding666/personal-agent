"""Open an event's public ticket page on the phone. Never enter personal data or press a final order button."""
import asyncio
import json
import re
from pathlib import Path
from urllib.parse import urlsplit

BROWSERS = ('com.android.chrome', 'com.android.browser', 'com.mi.globalbrowser')
TICKET = re.compile(r'^[\u4e00-\u9fffA-Za-z0-9· ]{1,10}票$')
NAV = {'报名门票', '票种', '选择票种', '门票信息', '报名入口', '参会报名'}
FIELDS = ('参会人姓名', '真实姓名', '姓名', '手机号', '手机号码', '联系电话', '证件类型', '证件号码', '身份证号码', '电子邮箱', '公司名称', '部门和职位')


def labels(node):
    if not isinstance(node, dict) or node.get('isVisibleToUser') is False:
        return
    yield node
    for child in node.get('children', []):
        yield from labels(child)


def node_text(node):
    return str(node.get('text') or node.get('contentDescription') or '').strip()


def center(node):
    bounds = [int(v) for v in re.findall(r'-?\d+', str(node.get('bounds', '')))]
    if len(bounds) == 4 and bounds[2] > bounds[0] >= 0 and bounds[3] > bounds[1] >= 0:
        return (bounds[0] + bounds[2]) // 2, (bounds[1] + bounds[3]) // 2
    return None


def ticket_entry(root, ticket, choices):
    """Find the entry in the smallest accessible card containing only this ticket."""
    matches = {}
    for parent in labels(root):
        children = list(labels(parent))
        words = {node_text(node) for node in children}
        if words.intersection(choices) != {ticket} or words.intersection(set(FIELDS) | {'提交', '确认支付', '提交订单'}):
            continue
        buttons = [node for node in children if node_text(node) in
                   ('立即购票', '去报名', '查看报名表') and node.get('isClickable') and center(node)]
        if len(buttons) == 1:
            matches[id(buttons[0])] = buttons[0]
    return next(iter(matches.values())) if len(matches) == 1 else None


async def inspect_registration(driver, target, trace, latch, artifact_dir, private_input=None):
    url = target['url']
    parsed = urlsplit(url)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password:
        raise ValueError('报名入口必须是已核对的公开 HTTPS 页面')
    chosen = target.get('ticket')
    seen = []
    journal = []
    steps = 0

    def end(status, message, reason=None):
        (Path(artifact_dir) / 'registration-evidence.json').write_text(json.dumps(journal, ensure_ascii=False, indent=2))
        return dict(status=status, summary=message, steps=steps, submitted=False, registrationChoices=seen, waitReason=reason)

    # Resume the live form in place after manual input.
    package = BROWSERS[0] if target.get('resume') else None
    with trace.span('device_connect','launch_app'):
        allowed = target.get('allowedPackages')
        if package and isinstance(allowed, list) and package not in allowed: package = None
        for browser in (() if package else [b for b in BROWSERS if not isinstance(allowed, list) or b in allowed]):
            latch.ensure()
            try:
                await driver.open_deep_link(url, package=browser)
            except Exception as exc:
                if 'no activity' in str(exc).lower() or 'not found' in str(exc).lower():
                    continue
                raise
            package = browser
            break
    if not package:
        return end('incomplete', '手机上未找到可以打开该链接的浏览器。')

    await asyncio.sleep(1)
    clicked_nav = False
    clicked_ticket = False
    for turn in range(8):
        latch.ensure()
        with trace.span('observe','get_state'):
            page = await driver.get_ui_tree(filter=False) if private_input else await driver.get_ui_tree()
        foreground = page.get('phone_state', {}).get('packageName')
        nodes = list(labels(page.get('a11y_tree', {})))
        words = [node_text(n) for n in nodes if node_text(n)]
        address = [node_text(n) for n in nodes if re.search(r'(?:url_bar|urlbar|location_bar|address_bar)(?:$|/)', str(n.get('resourceId', '')), re.I)]
        hosts = {urlsplit(s if '://' in s else 'https://' + s).hostname for s in address if s and ' ' not in s}
        on_site = foreground == package and parsed.hostname in hosts
        # Android browsers may display host names without their leading www.
        if foreground == package and parsed.hostname.startswith('www.') and parsed.hostname[4:] in hosts:
            on_site = True
        if private_input and foreground:
            private_fields = private_input.fields(page)
            on_form = bool(set(words).intersection(FIELDS))
            login = any(re.search('验证码|立即登录|请登录|登录后报名', s) for s in words)
            if private_fields or on_form or login:
                locations = [s if '://' in s else 'https://' + s for s in address]
                await private_input.registration(page['phone_state'], target, locations, on_site and on_form and not login)
        observed = [s for s in words if s in FIELDS or s in NAV or s in ('立即报名','立即购票','立即登录','短信验证码','确认支付','提交订单') or
                    (TICKET.fullmatch(s) and s not in ('门票','购票','买票','报名门票','立即购票'))]
        journal.append({'package':foreground,'verified_host':on_site,'labels':list(dict.fromkeys(observed))})
        if not on_site:
            if turn < 2:
                await asyncio.sleep(1)
                continue
            if foreground == 'com.android.systemui':
                return end('waiting_user','手机当前只显示系统界面。请解锁并保持亮屏，然后回复“好了”。','human_verification')
            if foreground == package and any(re.search('欢迎使用|欢迎.*Chrome|选择搜索引擎|隐私政策|使用条款', s) for s in words):
                return end('waiting_user','手机浏览器显示首次使用或隐私确认页。请在手机上选择你的偏好，完成后回复“好了”。','human_verification')
            return end('incomplete','已向手机浏览器发送报名链接，但未能在当前页面核对官网域名，已停下。')
        fields = list(dict.fromkeys(w for w in observed if w in FIELDS))
        if any('验证码' in s for s in words) or any(s in ('立即登录','请登录','登录后报名') for s in words):
            detail = '页面同时显示' + '、'.join(fields) + '。' if fields else ''
            return end('waiting_user','已到报名网站的登录或验证页。'+detail+'请在手机上完成验证，完成后回复“好了”。','human_verification')
        if fields:
            return end('waiting_user','报名页实际显示这些资料项：'+'、'.join(fields)+'。请在手机上填写，停在提交前。','registration_form')
        for w in observed:
            if TICKET.fullmatch(w) and w not in NAV and w != '立即购票' and w not in seen:
                seen.append(w)
        if chosen and chosen in seen and not target.get('resume'):
            if clicked_ticket:
                if turn < 7:
                    await asyncio.sleep(.8)
                    continue
                break
            node = ticket_entry(page.get('a11y_tree', {}), chosen, set(seen))
            if not node:
                matches = [n for n in nodes if node_text(n) == chosen and n.get('isClickable') and center(n)]
                node = matches[0] if len(matches) == 1 else None
            if node:
                latch.ensure()
                with trace.span('action','click'):
                    await driver.tap(*center(node))
                clicked_ticket = True
                steps += 1
                await asyncio.sleep(.7)
                continue
            return end('incomplete', '已核对手机页面上的“'+chosen+'”，尚未读到报名表或可唯一匹配的下一步入口。')
        if len(seen) >= 3 and not chosen:
            break
        nav = next((n for n in nodes if node_text(n) in NAV and n.get('isClickable') and center(n)), None)
        if nav and not clicked_nav and not seen:
            latch.ensure()
            with trace.span('action','click'):
                await driver.tap(*center(nav))
            clicked_nav = True
        else:
            screen = page.get('device_context',{}).get('screen_bounds',{})
            width, height = screen.get('width',0), screen.get('height',0)
            if not width or not height or turn == 7:
                break
            latch.ensure()
            with trace.span('action','swipe'):
                await driver.swipe(width//2, int(height*.83), width//2, int(height*.32), 480)
        steps += 1
        await asyncio.sleep(.5)
    if chosen:
        return end('incomplete', '尚未在手机上核对到所选票种的报名表。')
    if seen:
        return end('waiting_user','已在手机浏览器的官网报名页读到：'+'、'.join(seen)+'。你选哪种票？','registration_choice')
    return end('incomplete','手机已打开官网，但在当前页面还没读到可选择的票种或报名表。')
