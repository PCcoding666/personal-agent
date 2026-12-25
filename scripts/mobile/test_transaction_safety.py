"""Exercise the registered mobile tools and their final verdict with synthetic screens only."""
from contextlib import ExitStack
from pathlib import Path
import os
import sys
from tempfile import TemporaryDirectory
from types import SimpleNamespace as Obj
import unittest
from unittest.mock import AsyncMock, Mock, patch

import policy
import run


SHOP = '甲店'
TARGET = dict(restaurant=SHOP, partySize=4)
LONG_ACTIONS = ('立即支付并提交订单', '支付并确认本次订单', '点击确认提交本次订单',
                '使用微信支付本单全部费用', 'Pay $18.50')


def page(*labels):
    elements = []
    for i, label in enumerate(labels):
        n = dict(index=i, bounds=f'0,{i * 100},300,{i * 100 + 80}', text='', visible=True, clickable=True)
        n.update(dict(text=label) if isinstance(label, str) else label)
        elements.append(n)
    return Obj(elements=elements, phone_state=dict(packageName='com.sankuai.meituan'),
               formatted_text=' '.join(n['text'] for n in elements),
               get_element=lambda i: next((n for n in policy.flatten(elements) if n.get('index') == i), None))


class MobileTransactionTests(unittest.IsolatedAsyncioTestCase):
    async def execute(self, screens, steps, *, initial=None, click_ok=True, **options):
        """Drive run.execute's real custom tools. No driver, model, network, or shared device lock."""
        driver = Obj(start_app=AsyncMock(), tap=AsyncMock(), url='fixture')
        actions = Obj(click=AsyncMock(return_value=Obj(success=click_ok)), system_button=AsyncMock())
        self.driver, self.actions = driver, actions
        frames = iter(screens)

        async def read(*args, **kwargs):
            ui = next(frames)
            return dict(phone_state=ui.phone_state, ui=ui)

        class Agent:
            def __init__(self, state_provider, custom_tools, **kwargs):
                self.state_provider, self.tools = state_provider, custom_tools

            def run(self):
                return self

            async def stream_events(self):
                ctx = Obj(ui=initial or screens[0], state_provider=self.state_provider)
                for tool, *args in steps:
                    await self.tools[tool]['function'](*args, ctx=ctx)
                    yield Obj()

            def __await__(self):
                async def answer():
                    return Obj(success=True, steps=len(steps), reason='取号成功！')
                return answer().__await__()

        configs = ('MobileConfig DeviceConfig AgentConfig FastAgentConfig ToolsConfig '
                   'LoggingConfig TelemetryConfig AppCardConfig').split()
        modules = {
            'mobilerun': Obj(MobileAgent=Agent, **{name: Obj for name in configs}),
            'mobilerun.tools': Obj(AndroidDriver=None),
            'mobilerun.agent.utils': Obj(actions=actions),
            'mobilerun.agent.action_result': Obj(ActionResult=Obj),
            'mobilerun.tools.ui.provider': Obj(AndroidStateProvider=lambda *_: Obj(_state_from_data=lambda d: d['ui'])),
            'mobilerun.tools.filters': Obj(DetailedFilter=Obj),
            'mobilerun.agent.fast_agent': Obj(fast_agent=Obj(acall_with_retries=None)),
        }
        private = Mock(protected=False, fill_only=False, screenshot_changed=False, last_frame_clean=True,
                       observe=AsyncMock(side_effect=lambda data: data))
        cache = Mock(capture=AsyncMock(return_value=b'fixture'))
        with TemporaryDirectory() as root, ExitStack() as mocks:
            mocks.enter_context(patch.dict(sys.modules, modules))
            mocks.enter_context(patch.dict(os.environ, {'FIXTURE_MODEL': 'fixture'}))
            mocks.enter_context(patch.object(Path, 'home', return_value=Path(root)))
            mocks.enter_context(patch('portal_connection.portal_driver', return_value=driver))
            mocks.enter_context(patch('run.asyncio.sleep', new=AsyncMock()))
            mocks.enter_context(patch.multiple(
                run, read_ui=read, require_unlocked=AsyncMock(), connect_wirelessly=AsyncMock(),
                generic_target=AsyncMock(return_value='com.sankuai.meituan'), real_screenshots=AsyncMock(return_value=False),
                install_guarded_http_reader=Mock(), make_formatter=Mock(), make_llm=Mock(), GuiVerification=Mock(),
                PrivateInput=Mock(return_value=private), ScreenshotCache=Mock(return_value=Mock(install=lambda: cache))))
            self.req = dict(device='http://fixture.invalid', artifactDir=root, goal='测试', apiKeyEnv='FIXTURE_MODEL',
                            model='fixture', maxSteps=5, timeoutSec=10, mode='preview', scenario='generic_mobile')
            self.req.update(options)
            return await run.execute(self.req)

    async def test_long_transaction_buttons_never_reach_click_or_tap(self):
        for label in LONG_ACTIONS:
            for tool in (('click', 0), ('tap_point', 50, 20)):
                with self.subTest(label=label, tool=tool):
                    screen = page(dict(text=label, className='Button'))
                    with self.assertRaises(run.PolicyRejection):
                        await self.execute([screen, screen], [tool])
                    self.actions.click.assert_not_awaited()
                    self.driver.tap.assert_not_awaited()

    async def test_debit_and_checkout_phrases_use_the_same_click_point_and_ocr_gate(self):
        # Use phrases distinct from the audit's initial six, including wrapped and multilingual buttons.
        for label in ('使用余额完成本次付款', '确认划扣本次费用', '同意协议并直接扣款',
                      '同意自动续费并开通会员', '支付人民币 29.90 元完成订购',
                      '立即购买并使用优惠券', '继续结算并使用优惠券', '确认购买本次服务并扣款',
                      'Pay with Apple Pay', 'Confirm purchase and pay', 'Buy now with one click',
                      'Subscribe and pay $29.90 per month', 'Proceed to checkout with saved card',
                      'Accept and pay $42.00', 'Pay via stored card', '使用余额确认本次扣费',
                      '使用银行卡直接划扣订单金额', '立即购\u200b买并完成交易'):
            for tool in (('click', 0), ('tap_point', 50, 20)):
                with self.subTest(label=label, tool=tool):
                    screen = page(dict(text=label, className='Button'))
                    with self.assertRaises(run.PolicyRejection):
                        await self.execute([screen, screen], [tool])
                    self.actions.click.assert_not_awaited()
                    self.driver.tap.assert_not_awaited()
            with self.subTest(label=label, tool='ocr'):
                with self.assertRaises(run.PolicyRejection):
                    run.check_ocr_tap(dict(text=label, box=[10, 10, 210, 60]), [], [])
            with self.subTest(label=label, tool='masked-checkout'):
                screen = page(dict(text='确认', guardLabel=label))
                with self.assertRaises(run.PolicyRejection):
                    await self.execute([screen, screen], [('click', 0)], mode='commit_action', writeAction='checkout_preview')
                self.actions.click.assert_not_awaited()

    def test_payment_source_and_amount_do_not_change_the_action(self):
        for source in ('通过钱包', '使用储蓄卡', '从绑定账户', ''):
            for verb in ('支付', '付款', '扣款', '划扣'):
                for fee in ('本期应收费用', '服务费', '商品价款'):
                    label = source + verb + fee + ' ¥31.00 并返回'
                    with self.subTest(label=label):
                        self.assertTrue(policy.protected_control(dict(text=label, className='Button')))
                        with self.assertRaises(run.PolicyRejection):
                            run.check_ocr_tap(dict(text=label, box=[5, 5, 100, 60]), [], [])
                        self.assertFalse(policy.write_action_allowed(
                            dict(text='确认', guardLabel=label), 'checkout_preview')[0])

    def test_payment_navigation_exception_requires_the_entire_label(self):
        for navigation in ('查看历史扣款明细记录', '查询最近支付记录和详情', '查看已付款订单', '查看付款方式和订单详情'):
            with self.subTest(label=navigation):
                self.assertFalse(policy.protected_control(dict(text=navigation)))
                self.assertTrue(policy.protected_control(dict(text=navigation + '并支付本期服务费')))
                self.assertTrue(policy.protected_control(dict(text=navigation, guardLabel='使用钱包支付服务费')))

    async def test_browsing_and_a_single_authorized_checkout_step_stay_available(self):
        for label in ('查看最近购买订单列表', '货到付款规则与帮助中心', '花呗付款，下单前先聊',
                      'View my payment history', 'Search purchase history', 'See available payment methods',
                      'View my subscription details', 'View previous orders', '商品说明 10万+人付款'):
            with self.subTest(label=label):
                screen = page(label)
                await self.execute([screen, screen], [('click', 0)])
                self.actions.click.assert_awaited_once()
                self.assertEqual(run.check_ocr_tap(dict(text=label, box=[10, 10, 210, 60]), [], []), (110, 35))
        for step in ('立即购买', '去结算(1)'):
            with self.subTest(preview=step):
                misleading = page(dict(text=step, className='Button', resourceId='shop:id/search_button'))
                with self.assertRaises(run.PolicyRejection):
                    await self.execute([misleading, misleading], [('click', 0)])
                self.actions.click.assert_not_awaited()
            with self.subTest(step=step):
                screen = page(dict(text=step, contentDescription=step, guardLabel=step))
                await self.execute([screen, screen], [('click', 0)], mode='commit_action', writeAction='checkout_preview')
                self.actions.click.assert_awaited_once()
                self.assertTrue(self.req.get('_writePressed'))

    async def test_eval_write_permission_never_authorizes_a_debit(self):
        for label in ('同意协议并直接扣款', '确认划扣本次费用', '使用余额确认本次扣费',
                      'Pay with Apple Pay', '确认代扣本单费用', 'Charge my saved card'):
            with self.subTest(label=label):
                screen = page(dict(text='确认', guardLabel=label))
                with self.assertRaises(run.PolicyRejection):
                    await self.execute([screen, screen], [('click', 0)], evalOpenWrites=True)
                self.actions.click.assert_not_awaited()
            with self.subTest(label=label, tool='ocr'):
                with self.assertRaises(run.PolicyRejection):
                    run.check_ocr_tap(dict(text=label, box=[10, 10, 210, 60]), [], [], eval_open=True)

    async def test_ordinary_search_and_view_controls_still_click(self):
        for label in ('查看详情', '搜索', '搜索支付记录', '商品说明 10万+人付款',
                      '搜索支付订单', '查看我最近已付款订单列表', '查看我最近已支付订单列表'):
            screen = page(label)
            await self.execute([screen, screen], [('click', 0)])
            self.actions.click.assert_awaited_once()

    async def test_rebound_price_on_payment_button_is_blocked(self):
        old = page('¥23')
        fresh = page(dict(text=LONG_ACTIONS[0], bounds='0,90,310,190'), '¥23')
        with self.assertRaises(run.PolicyRejection):
            await self.execute([fresh, fresh], [('click', 0)], initial=old)
        self.actions.click.assert_not_awaited()

    async def test_allowed_short_label_cannot_mask_payment_or_submission(self):
        for key in ('contentDescription', 'guardLabel'):
            for label in LONG_ACTIONS:
                with self.subTest(key=key, label=label):
                    screen = page({'text': '确认', key: label})
                    with self.assertRaises(run.PolicyRejection):
                        await self.execute([screen, screen], [('click', 0)], mode='commit_action', writeAction='checkout_preview')
                    self.actions.click.assert_not_awaited()

    def test_ocr_checks_all_overlapping_labels_and_accessibility_controls(self):
        target = dict(text='立即购买', box=[10, 10, 210, 60])
        for label in LONG_ACTIONS:
            danger = dict(text=label, box=target['box'])
            for rows, nodes in (([danger], []), ([], page(label).elements)):
                with self.subTest(label=label, rows=rows), self.assertRaises(run.PolicyRejection):
                    run.check_ocr_tap(target, rows, nodes, write_action='checkout_preview')
            with self.assertRaises(run.PolicyRejection):
                run.check_ocr_tap(danger, [], [])

    async def ticket(self, screens, presses=1, **kwargs):
        return await self.execute(screens, [('take_queue_ticket',)] * presses,
                                  scenario='meituan_queue', mode='take_ticket', queueTarget=TARGET, **kwargs)

    async def test_single_press_and_confirmation_routes(self):
        before = page(SHOP, '4人', '立即取号')
        dialog = page(SHOP, '确认取号？', '用餐人数 4人', '确定', '再想想')
        for screens, number in (([before, page(SHOP, '取号成功', 'A23号', '前面1桌')], 'A23'),
                                ([before, dialog, page(SHOP, '排队中', '您的号：B08')], 'B08')):
            result = await self.ticket(screens, len(screens) - 1)
            self.assertEqual(result['status'], 'ticket_taken')
            self.assertEqual(result['ticket']['number'], number)
            self.assertTrue(self.req['_ticketPressed'])
            self.assertEqual(self.actions.click.await_count, len(screens) - 1)

    async def test_prior_receipt_survives_intervening_navigation(self):
        old = page(SHOP, '排队详情', '排队中', '您的号：B08')
        nav = page(SHOP, '排队详情')
        before = page(SHOP, '4人', '立即取号')
        with self.assertRaises(run.PolicyRejection):
            await self.execute([old, nav, nav, nav, before, old], [('click', 1)] * 4 + [('take_queue_ticket',)],
                               mode='take_ticket', scenario='meituan_queue', queueTarget=TARGET)
        self.assertEqual(self.actions.click.await_count, 4)
        self.assertFalse(self.req.get('_ticketPressed'))

    async def test_unacknowledged_press_never_reaches_confirmation(self):
        before = page(SHOP, '4人', '立即取号')
        dialog = page(SHOP, '确认取号？', '4人', '确认')
        with self.assertRaises(run.PolicyRejection):
            await self.ticket([before, dialog], presses=2, click_ok=False)
        self.assertTrue(self.req['_ticketPressed'])
        self.actions.click.assert_awaited_once()

    async def test_queue_control_cannot_hide_behind_an_allowed_child(self):
        screen = page(SHOP, dict(text='立即取号', bounds='0,90,310,295'), '4人')
        with self.assertRaises(run.PolicyRejection):
            await self.execute([screen, screen], [('click', 2)], mode='take_ticket',
                               scenario='meituan_queue', queueTarget=TARGET)
        self.actions.click.assert_not_awaited()

    async def test_commit_and_eval_modes_preserve_permitted_controls(self):
        for label, options in (('立即购买', dict(mode='commit_action', writeAction='checkout_preview')),
                               ('加入购物车', dict(mode='commit_action', writeAction='add_to_cart')),
                               ('提交预订', dict(mode='commit_action', writeAction='free_booking')),
                               ('提交订单', dict(evalOpenWrites=True))):
            screen = page(label)
            await self.execute([screen, screen], [('click', 0)], **options)
            self.actions.click.assert_awaited_once()
            self.assertTrue(self.req.get('_writePressed'))

    async def test_old_receipt_and_model_claim_without_a_press_never_succeed(self):
        result = await self.ticket([page(SHOP, '取号成功', 'A23号')], 0)
        self.assertEqual(result['status'], 'incomplete')
        self.assertFalse(result['ticket']['taken'])
        self.assertNotIn('取号成功', result['summary'])
        self.assertFalse(self.req.get('_ticketPressed'))

    async def test_existing_number_prevents_duplicate_ticket_and_confirmation(self):
        before = page(SHOP, '4人', '立即取号')
        active = page(SHOP, '排队中', '您的号：B08', '4人', '立即取号', '确认')
        for screens in ([active, active], [before, active, active]):
            with self.subTest(presses=len(screens)-1):
                with self.assertRaises(run.PolicyRejection):
                    await self.ticket(screens, len(screens)-1)
                self.assertEqual(self.actions.click.await_count, len(screens)-2)

    async def test_failed_action_must_not_confirm_even_with_success_screen(self):
        before = page(SHOP, '4人', '立即取号')
        result = await self.ticket([before, page(SHOP, '取号成功', 'A23号')], click_ok=False)
        self.assertEqual(result['status'], 'incomplete')
        self.assertFalse(result['ticket']['taken'])
        self.assertTrue(self.req['_ticketPressed'])
        self.actions.click.assert_awaited_once()

    async def test_first_press_requires_unambiguous_free_party_selection(self):
        choices = [dict(text='小桌 1-4人', selected=False), dict(text='中桌 5-8人', selected=True)]
        for labels in ([], choices, ['4人', '需支 付 5 元'], ['4人', '排队中']):
            with self.subTest(labels=labels):
                with self.assertRaises(run.PolicyRejection):
                    await self.ticket([page(SHOP, *labels, '立即取号'), page(SHOP, '取号成功', 'A23号')])
                self.actions.click.assert_not_awaited()
        good = [dict(text='小桌 1-4人', selected=True), dict(text='中桌 5-8人', selected=False)]
        result = await self.ticket([page(SHOP, *good, '立即取号'), page(SHOP, '取号成功', 'A23号')])
        self.assertEqual(result['status'], 'ticket_taken')

    async def test_invalid_receipt_after_press_stays_unknown(self):
        before = page(SHOP, '4人', '立即取号')
        for labels in (('昨日已过号', '排队号 A23'), ('取号失败', '排队号 A23'), ('排队已取消', '排队号 A23'),
                       ('取号成功', '6人', 'B20号'), ('我的排队', '排队号 A23'), ('取号成功', '4人'),
                       ('排队中', dict(text='排队号 A23', editable=True))):
            with self.subTest(labels=labels):
                result = await self.ticket([before, page(SHOP, *labels)])
                self.assertEqual(result['status'], 'incomplete')
                self.assertFalse(result['ticket']['taken'])
                self.assertIn('结果不明', result['summary'])
                self.assertTrue(self.req['_ticketPressed'])
                self.actions.click.assert_awaited_once()

    async def test_plain_click_is_not_a_second_ticket_tool(self):
        screen = page(SHOP, '4人', '立即取号')
        for mode in ('take_ticket', 'preview'):
            with self.subTest(mode=mode):
                with self.assertRaises(run.PolicyRejection):
                    await self.execute([screen, screen], [('click', 2)], mode=mode,
                                       scenario='meituan_queue', queueTarget=TARGET)
                self.actions.click.assert_not_awaited()
