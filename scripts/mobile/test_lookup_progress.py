import asyncio
import time
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import AsyncMock

import run
from lookup_progress import DeadlockDetected, DeadlockDetector, LookupProgress, labels


AMAP = 'com.autonavi.minimap'
MT = 'com.sankuai.meituan'
TB = 'com.taobao.taobao'


def screen(*texts, package=AMAP):
    return SimpleNamespace(phone_state={'packageName': package}, formatted_text=' '.join(texts),
                           elements=[{'text': t} for t in texts])


def row(text, x, y):
    return {'text': text, 'confidence': .95, 'box': [x, y, x+110, y+20]}


def cab(end='测试站(东进站口)'):
    return screen('车型:特惠快车', '打车', '返回', '测试路', end, '切换起终点')


def rail(end='测试站', start='我的位置'):
    return screen('地铁优先，按钮', '方案1，49分钟，最快，步行700米，11站，⁦6元⁩，测试站进站',
                  '步行8分钟，1号线，3号线', '起点，'+start, '终点，'+end, '切换起终点，按钮')


CAB_OCR = [row('20公里｜36分钟', 120, 200), row('特惠快车', 95, 900), row('25.9-41.8元', 400, 902)]
GOAL = '从当前位置去测试站，地铁和打车各要多久多少钱'


class TestProgress(unittest.TestCase):
    def test_changing_rated_cards_do_not_trigger_swipe_limit(self):
        detector = DeadlockDetector()
        lookup = LookupProgress('附近评分4.5分以上的店，查招牌菜', MT)
        for index in range(9):
            ui = screen('离我最近', '4.6', '店'+str(index), package=MT)
            lookup.observe(ui, [row(f'测试门店{index}', 120, 100), row('★4.6 50条 人均¥87', 120, 130),
                                row(f'{index+100}m', 480, 130)], str(index))
            detector.record(ui, 'swipe', evidence=lookup.facts)
        self.assertEqual(len(lookup.stores), 9)
        self.assertFalse(lookup.ready)
        result = lookup.fallback('达到步数上限。', 80)
        self.assertEqual(result['waitReason'], 'call_user')
        self.assertIn('招牌菜', result['summary'])
        self.assertIn('测试门店1', result['partialResult'])

    def test_low_ratings_and_misaligned_titles_are_not_evidence(self):
        lookup = LookupProgress('附近评分4.5分以上的店', MT)
        for y,rating in ((100,'4.3'), (500,'4.7')):
            lookup.observe(screen('离我最近', rating, package=MT), [
                row('测试餐厅', 120, y), row(rating+' 50条 人均¥87', 120, 130), row('110m', 480, 130)], '1')
        self.assertFalse(lookup.evidence())

    def test_ab_and_abc_oscillations_even_with_different_timestamps(self):
        for sequence in ('ABAB', 'ABCABC', 'ABCDABCD'):
            d = DeadlockDetector()
            with self.assertRaisesRegex(DeadlockDetected, '两轮'):
                for i,char in enumerate(sequence):
                    d.record(screen(char, f'12:0{i}'), 'click', target=char)
            self.assertEqual(i, len(sequence)-1)

    def test_new_evidence_and_changed_targets_break_cycle(self):
        d = DeadlockDetector()
        for i,char in enumerate('ABABABAB'):
            d.record(screen(char), 'tap_point', target=i)
        d = DeadlockDetector()
        for i,char in enumerate('ABABABAB'):
            d.record(screen(char), 'tap_point', evidence=[f'候选{i//2}'])

    def test_round_trip_with_changing_traffic_still_stops(self):
        p = LookupProgress(GOAL, AMAP)
        d = DeadlockDetector()
        with self.assertRaises(DeadlockDetected):
            for i in range(2):
                for u in [screen('选择进站口'),cab(),rail()]:
                    u.elements.append({'text':f'{i}分钟到达'})
                    p.observe(u, [], 'frame')
                    d.record(u, 'tap_point', page=p.page, evidence=p.facts)
        self.assertIn('49分钟', p.evidence())
        self.assertFalse(p.ready)

    def test_amap_name_city_order_and_driver_income_never_becomes_a_fare(self):
        goal = '从我这儿到广州阿里中心最快的交通方式，打车和公交地铁需要多少钱'
        drive = screen('切换起终点，按钮', '起点，我的位置', '终点，阿里中心·广州',
                       '方案1，9分钟，4公里，红绿灯8个，大众常选，已选中',
                       '驾车，9分钟，已选中，按钮', '打车，顺风车，4公里，预估收入¥5')
        lookup = LookupProgress(goal, AMAP)
        lookup.observe(drive, [], None)
        self.assertIn('驾车约9分钟、4公里', lookup.evidence())
        self.assertNotIn('¥5', lookup.evidence())
        self.assertFalse(lookup.ready)
        self.assertFalse(lookup.legs)
        self.assertIn('还缺打车、地铁',lookup.fallback('读取中断', 2)['summary'])
        lookup.observe(rail('阿里中心·广州'), [], '3')
        self.assertIn('metro',lookup.legs)
        self.assertFalse(lookup.ready)
        other = LookupProgress(goal.replace('广州','上海'), AMAP)
        other.observe(drive, [], None)
        self.assertFalse(other.evidence())

    def test_amap_compare_only_priced_schemes_on_selected_recommendation(self):
        goal = GOAL + '，当前最快的交通方式是啥'
        recommended = screen('高德推荐，已选中，按钮','地铁优先，按钮',
                             '方案1，44分钟，步行2.3公里，1站，⁦2元⁩，测试站进站',
                             '步行24分钟，18号线，步行13分钟','起点，我的位置','终点，测试站','切换起终点，按钮')
        for reverse in (False,True):
            p = LookupProgress(goal, AMAP)
            observations = [(cab(),CAB_OCR),(recommended,[])]
            for ui, ocr in observations[::(-1 if reverse else 1)]:
                p.observe(ui,ocr,None)
            self.assertTrue(p.ready)
            summary = p.evidence()
            for phrase in ('44分钟','2元','36分钟','25.9-41.8元','有差异','仅比较','打车用时较短'):
                self.assertIn(phrase, summary)
            self.assertNotIn('最快', summary)
        for extra in ('，还要截图','，换乘详情','，最快的地铁路线','，只看地铁优先'):
            p = LookupProgress(goal+extra, AMAP)
            p.observe(cab(),CAB_OCR,None)
            p.observe(recommended,[],None)
            self.assertFalse(p.ready)
        for changed in ('高德推荐，按钮', '方案2，44分钟，1站，2元，测试站进站','方案1，44分钟，1站，测试站进站'):
            p = LookupProgress(goal, AMAP)
            p.observe(cab(),CAB_OCR,None)
            texts = [e['text'] for e in recommended.elements]
            texts[0 if '高德' in changed else 2] = changed
            p.observe(screen(*texts),[],None)
            self.assertFalse(p.ready)

    def test_route_requires_matching_destination_and_both_prices(self):
        p = LookupProgress(GOAL, AMAP)
        p.observe(cab(), CAB_OCR, 'cab')
        p.observe(rail('别的地方'), [], 'wrong')
        self.assertFalse(p.ready)
        p.observe(rail(), [], 'rail')
        self.assertTrue(p.ready)
        result = p.fallback('', 3)
        self.assertEqual(result['status'], 'preview_ready')
        for value in ('测试站','东进站口','49分钟','6元','36分钟','25.9-41.8元','有差异'):
            self.assertIn(value, result['summary'])
        for wrong in (CAB_OCR[:-1], [row('等候36分钟',100,240)]+CAB_OCR[1:]):
            p = LookupProgress(GOAL, AMAP)
            p.observe(rail(), [], 'rail')
            p.observe(cab(), wrong, 'cab')
            self.assertFalse(p.ready)
            self.assertNotIn('打车约', p.evidence())

        p_transit = LookupProgress('用高德地图查从当前位置去测试站怎么走，既要看打车也要看公共交通，还要看耗时和费用', AMAP)
        self.assertTrue(p_transit.route)
        p_transit.observe(rail(), [], 'rail')
        p_transit.observe(cab(), CAB_OCR[1:], 'cab_fare_only')
        self.assertFalse(p_transit.ready)
        self.assertIn('特惠快车25.9-41.8元（未核实预计时长）', p_transit.evidence())
        p_transit.observe(cab(), CAB_OCR, 'cab_full')
        self.assertTrue(p_transit.ready)
        self.assertIn('打车约36分钟，特惠快车25.9-41.8元', p_transit.evidence())

    def test_do_not_complete_extra_requirement_or_unrelated_origin(self):
        for goal in [GOAL+'还要截图', GOAL.replace('当前位置','图书馆')]:
            p = LookupProgress(goal, AMAP)
            p.observe(rail(), [], 'rail')
            p.observe(cab(), CAB_OCR, 'cab')
            self.assertFalse(p.ready)

    def test_timeout_retains_board_without_claiming_rank_or_leaking_private_frames(self):
        p = LookupProgress('淘宝办公鼠标榜前三', TB)
        ui = screen('鼠标，本榜单第4名', package=TB)
        self.assertTrue(p.wants_ocr(labels(ui)))
        p.observe(ui, [row('静音鼠标好评榜', 30, 80)], 'board')
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            result = run.lookup_outcome(p, root, '查询超时。', 20)
            self.assertEqual(result['status'], 'waiting_user')
            self.assertIn('静音鼠标好评榜', result['partialResult'])
            self.assertNotIn('第4名', result['summary'])
            self.assertFalse(result.get('handedOver'))
            (root/'private-evidence').touch()
            private = run.lookup_outcome(p, root, '查询超时。', 20)
            self.assertEqual(private['status'], 'incomplete')
            self.assertNotIn('静音鼠标', str(private))

    def test_read_only_observation_reuses_only_recent_clean_screen_within_epoch(self):
        ui = screen('结果')
        provider = SimpleNamespace(recent=[ui], latch=run.SafetyLatch(),
            screenshot_cache=SimpleNamespace(epoch=1), observed_epoch=1, observed_at=time.monotonic(),
            private_input=SimpleNamespace(protected=False), get_state=AsyncMock(return_value='fresh'),
            last_raw_tree={'phone_state': ui.phone_state, 'a11y_tree': {'text':'结果'}})
        def read():
            return asyncio.run(run.RestrictedProvider.observation_for_read(provider, ui))
        self.assertIs(read(), ui)
        provider.private_input.protected = True
        self.assertEqual(read(), 'fresh')
        provider.private_input.protected = False
        provider.screenshot_cache.epoch = 2
        self.assertEqual(read(), 'fresh')
        provider.observed_epoch = 2
        provider.observed_at -= 5
        self.assertEqual(read(), 'fresh')
        self.assertEqual(provider.get_state.await_count, 3)


    def test_live_lookup_separates_early_timeout_and_cleanup_from_budget(self):
        req = dict(liveLookup=True, timeoutSec=90)
        self.assertNotIn('90秒', run.lookup_timeout_reason(req, 10))
        self.assertIn('90秒', run.lookup_timeout_reason(req, 91))
        req['_cleanupTimeout'] = '恢复输入法'
        self.assertIn('恢复输入法超时', run.lookup_timeout_reason(req, 92))
        self.assertNotIn('90秒', run.lookup_timeout_reason(req, 92))

    def test_adapter_timeout_returns_partial_without_another_device_call(self):
        import io
        import json
        from unittest.mock import patch

        async def timeout(req, trace):
            ledger = LookupProgress(GOAL, AMAP)
            ledger.observe(rail(), [], '011-before-tap-point')
            req['_lookup'] = ledger
            raise TimeoutError()

        with TemporaryDirectory() as tmp:
            request = json.dumps({'artifactDir':tmp,'device':'fixture','timeoutSec':1})
            response = io.StringIO()
            with (patch.object(run,'run_with_fallback', timeout), patch('mac_power.hold_awake', return_value=None),
                  patch('mac_power.note_sleep'), patch('portal_connection.bypass_proxy_for_loopback'),
                  patch('run.os.umask'), patch('sys.stdin', io.StringIO(request)), patch('sys.stdout',response)):
                self.assertEqual(run.main(), 0)
            res = json.loads(response.getvalue().split('PA_RESULT ')[1])
            self.assertEqual(res['waitReason'],'call_user')
            self.assertIn('查询超时',res['summary'])
            self.assertIn('49分钟',res['partialResult'])
            self.assertFalse(res['submitted'])
            self.assertEqual(res['evidenceFrames'],['011-before-tap-point.png'])

    def test_separator_misread_as_one_needs_same_frame_arrival_time(self):
        from lookup_progress import checked_route_rows
        for now,eta,expected in [(22*60+29,'22:59',28),(22*60+29,'00:37',128),
                                 (23*60+48,'00:18',28),(0,'00:44',None),(0,'',None)]:
            rows=[row('时间快119.3公里128分钟',120,200),row('预计'+eta+'到达',80,500),*CAB_OCR[1:]]
            cleaned=checked_route_rows(rows,now)
            p=LookupProgress(GOAL,AMAP)
            p.observe(cab(),cleaned,'taxi')
            p.observe(rail(),[],'rail')
            self.assertEqual(p.ready,expected is not None)
            if expected:
                self.assertIn(f'打车约{expected}分钟',p.evidence())
            self.assertNotIn('119.3公里',run.screen_text_summary(cleaned))
        p=LookupProgress(GOAL,AMAP)
        p.observe(cab(),rows,'taxi')
        self.assertNotIn('128分钟',p.evidence())

    def test_station_dropoff_is_retained_and_never_substitutes_another_named_stop(self):
        for goal,ready in [(GOAL,True),(GOAL+'从P2接送区进站',False),(GOAL+'走东广场出入口',False)]:
            p=LookupProgress(goal,AMAP)
            p.observe(cab('测试站P1快速接送区'),CAB_OCR,'taxi')
            p.observe(rail('测试站P1快速接送区'),[],'rail')
            self.assertEqual(p.ready,ready)
            if ready:
                self.assertIn('测试站P1快速接送区',p.evidence())

    def test_intercity_rail_and_economy_taxi_hours_minutes_converge_in_either_order(self):
        from lookup_progress import checked_route_rows
        intercity_goal = '用高德地图查从当前位置去测试站怎么走，优先看最快方案；补充要求：既要看打车的，也要看公共交通，还要看分别的耗时和费用'
        transit_ui = screen('时间短，已选中，按钮', '起点，我的位置', '终点，测试站', '切换起终点，按钮', '公共交通，2小时35分，已选中，按钮')
        transit_ocr = [row('高铁动车', 60, 494), row('约1小时24分 ¥132.5起', 324, 498)]
        taxi_ui = screen('车型:经济型 未选', '打车', '公共交通', '三只自由鸡', '测试站西广场-负一层进站口', '切换起终点')
        raw_taxi_ocr = [
            row('夜间宽敞大路1117.1公里11小时31分', 28, 420),
            row('预计03:08到达', 278, 519),
            row('预估 257-280.2元，打表计价', 30, 1074),
        ]
        cleaned_taxi_ocr = checked_route_rows(raw_taxi_ocr, 1 * 60 + 35)
        self.assertTrue(any('行程约1小时31分' in r['text'] for r in cleaned_taxi_ocr))
        self.assertFalse(checked_route_rows([raw_taxi_ocr[0]], 1 * 60 + 35))
        for order in ([(transit_ui, transit_ocr), (taxi_ui, cleaned_taxi_ocr)],
                      [(taxi_ui, cleaned_taxi_ocr), (transit_ui, transit_ocr)]):
            p = LookupProgress(intercity_goal, AMAP)
            self.assertTrue(p.wants_ocr(labels(transit_ui)))
            self.assertTrue(p.wants_ocr(labels(taxi_ui)))
            for ui_obj, rows in order:
                p.observe(ui_obj, rows, 'frame')
            self.assertTrue(p.ready)
            ev = p.evidence()
            for expected in ('公共交通（高铁动车）约1小时24分，132.5元起', '打车约1小时31分，预估257-280.2元，打表计价', '公共交通用时较短', '测试站西广场-负一层进站口'):
                self.assertIn(expected, ev)
        transit_unselected = screen('高德推荐，按钮', '时间短，按钮', '起点，我的位置', '终点，测试站', '切换起终点，按钮', '公共交通，2小时35分，已选中，按钮')
        transit_rec = screen('高德推荐，已选中，按钮', '起点，我的位置', '终点，测试站', '切换起终点，按钮', '公共交通，2小时35分，已选中，按钮')
        p_rec = LookupProgress(intercity_goal, AMAP)
        self.assertFalse(p_rec.wants_ocr(labels(transit_unselected)))
        p_rec.observe(transit_unselected, transit_ocr, 't0')
        p_rec.observe(taxi_ui, cleaned_taxi_ocr, 't1')
        self.assertFalse(p_rec.ready)
        p_rec.observe(transit_rec, transit_ocr, 't2')
        self.assertTrue(p_rec.ready)
        self.assertIn('仅比较这两条方案的预计时长，公共交通用时较短', p_rec.evidence())
        p_strict = LookupProgress(intercity_goal + '，走东广场出入口', AMAP)
        p_strict.observe(transit_ui, transit_ocr, 't1')
        p_strict.observe(taxi_ui, cleaned_taxi_ocr, 't2')
        self.assertFalse(p_strict.ready)

    def test_implicit_fastest_route_query_without_explicit_origin_or_mode_converges(self):
        fast_goal = '我想去广州南站，你看一下怎么去最快（只读查询，不预订、不下单、不付款）'
        p = LookupProgress(fast_goal, AMAP)
        self.assertTrue(p.route)
        transit_rec = screen(
            '高德推荐，已选中，按钮', '地铁优先，按钮',
            '方案1，50分钟，最快，步行650米，12站，⁦6元⁩，广州南站进站',
            '步行7分钟，18号线，7号线', '起点，我的位置', '终点，广州南站', '切换起终点，按钮',
        )
        taxi_screen = cab('广州南站(东进站口)')
        p.observe(transit_rec, [], 'm1')
        self.assertFalse(p.ready)
        self.assertIn('已核实公共交通方案', p.route_hint())
        self.assertIn('打车', p.route_hint())
        p.observe(taxi_screen, CAB_OCR, 't1')
        self.assertTrue(p.ready)
        self.assertEqual(p.route_hint(), '')
        summary = p.evidence()
        for phrase in ('我的位置到广州南站，地铁50分钟，6元', '测试路到广州南站(东进站口)，打车约36分钟，特惠快车25.9-41.8元', '打车用时较短'):
            self.assertIn(phrase, summary)

        # Single-mode queries must not force dual-leg taxi+metro check, and explicit custom origin must not match 我的位置
        self.assertFalse(LookupProgress('去广州南站坐地铁怎么走最快', AMAP).route)
        self.assertFalse(LookupProgress('开车去广州南站最快路线', AMAP).route)
        p_custom_origin = LookupProgress('从广州东站去广州南站怎么去最快', AMAP)
        self.assertTrue(p_custom_origin.route)
        p_custom_origin.observe(transit_rec, [], 'm2')
        p_custom_origin.observe(taxi_screen, CAB_OCR, 't2')
        self.assertFalse(p_custom_origin.ready)
