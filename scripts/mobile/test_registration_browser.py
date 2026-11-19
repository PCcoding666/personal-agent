import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from registration_browser import inspect_registration
from mobile_trace import Trajectory


def tree(host, labels):
    nodes = [dict(text=host, resourceId='com.android.chrome:id/url_bar')]
    nodes.extend(dict(text=s) for s in labels)
    return dict(phone_state={'packageName':'com.android.chrome'}, a11y_tree={'children':nodes},
                device_context={'screen_bounds':{'width':1080,'height':2600}})


class RegistrationPreviewTests(unittest.IsolatedAsyncioTestCase):
    async def check(self, page):
        with tempfile.TemporaryDirectory() as root, patch('registration_browser.asyncio.sleep', new_callable=AsyncMock):
            driver = SimpleNamespace(open_deep_link=AsyncMock(),get_ui_tree=AsyncMock(return_value=page),tap=AsyncMock(),swipe=AsyncMock())
            result = await inspect_registration(driver,{'url':'https://example.com/events'},Trajectory(root),SimpleNamespace(ensure=lambda:None),root)
            driver.tap.assert_not_awaited()
            return result

    async def test_stops_at_real_ticket_choices(self):
        result = await self.check(tree('example.com/events',['全通票','畅享票','探索票','立即购票']))
        self.assertEqual(result['waitReason'],'registration_choice')
        self.assertEqual(result['registrationChoices'],['全通票','畅享票','探索票'])
        self.assertFalse(result['submitted'])

    async def test_foreign_page_cannot_supply_registration_fields(self):
        result = await self.check(tree('unrelated.test',['手机号码','确认支付']))
        self.assertEqual(result['status'],'incomplete')
        self.assertNotIn('手机号码',result['summary'])


class ChromeTicketPageTests(unittest.IsolatedAsyncioTestCase):
    def test_tracks_only_the_new_ticket_tab_opened_from_the_event(self):
        from chrome_registration import opened_ticket_tab
        from urllib.parse import urlsplit
        official = urlsplit('https://example.com/event')
        child = {'type':'page','id':'12','url':'https://example.com/form?ticket=free'}
        rows = [{'type':'page','id':'8','url':child['url']}, child,
                {'type':'page','id':'13','openerId':'10','url':'https://unrelated.test/form'}]
        self.assertEqual(opened_ticket_tab(rows, '10', {'8','10'}, {child['url']}, official), child)
        self.assertIsNone(opened_ticket_tab(rows, '10', {'8','10'}, set(), official))
        self.assertEqual(opened_ticket_tab([dict(child,openerId='10')], '10', {'10'}, set(), official)['id'],'12')
        self.assertIsNone(opened_ticket_tab(rows+[dict(child,id='14')], '10', {'8','10'}, {child['url']}, official))

    async def test_captures_window_open_delivered_before_the_cdp_response(self):
        import json
        from chrome_registration import ChromePage
        socket = SimpleNamespace(send=AsyncMock(), recv=AsyncMock(side_effect=[
            json.dumps({'method':'Page.windowOpen','params':{'url':'https://example.com/free'}}),
            json.dumps({'id':1,'result':{'result':{'value':True}}})]))
        page = ChromePage(socket)
        self.assertTrue(await page.evaluate('test action', gesture=True))
        self.assertEqual(page.opened_urls, {'https://example.com/free'})
        self.assertTrue(json.loads(socket.send.await_args.args[0])['params']['userGesture'])

    async def test_wireless_taps_only_the_chosen_card_then_stops_at_sms(self):
        page = tree('example.com/event', [])
        for index, name in enumerate(['畅享票','全通票','探索票']):
            page['a11y_tree']['children'].append({'children':[
                {'text':name}, {'text':'立即购票','isClickable':True,'bounds':f'[{index*100},20][{index*100+60},60]'}]})
        form = tree('example.com/form', ['请填写手机号验证码','联系电话','获取验证码','提交'])
        with tempfile.TemporaryDirectory() as root, patch('registration_browser.asyncio.sleep',new_callable=AsyncMock):
            driver = SimpleNamespace(open_deep_link=AsyncMock(),get_ui_tree=AsyncMock(side_effect=[page,form]),tap=AsyncMock(),swipe=AsyncMock())
            result = await inspect_registration(driver,{'url':'https://example.com/event','ticket':'探索票'},
                Trajectory(root),SimpleNamespace(ensure=lambda:None),root)
        driver.tap.assert_awaited_once_with(230,40)
        self.assertEqual(result['waitReason'],'human_verification')
        self.assertIn('联系电话',result['summary'])
        self.assertFalse(result['submitted'])
