import unittest
from types import SimpleNamespace
from scenarios import check_water_query, check_water_target, water_evidence, scenario_for


def ui(*texts):
    return SimpleNamespace(elements=[{'text':t,'bounds':f'0,{i*50},600,{i*50+40}'} for i,t in enumerate(texts)], formatted_text=' '.join(texts))


class WaterScenarioTests(unittest.TestCase):
    def test_unknown_scenario_is_not_an_arbitrary_app_launcher(self):
        self.assertEqual(scenario_for('taobao_water')['package'],'com.taobao.taobao')
        with self.assertRaises(ValueError): scenario_for('arbitrary_app')

    def test_only_water_queries_allowed(self):
        check_water_query('矿泉水整箱')
        for text in ['啤酒','矿泉水 啤酒','添加地址','12345678901']:
            with self.subTest(text=text), self.assertRaises(ValueError): check_water_query(text)

    def test_purchase_and_account_actions_are_blocked(self):
        for label in ['立即购买','加入购物车','确定','确认','提交订单','支付','联系客服','新增地址','编辑收货地址','登录','啤酒']:
            with self.subTest(label=label), self.assertRaises(ValueError): check_water_target({'text':label},ui('矿泉水 商品详情'))
        check_water_target({'text':'规格 550ml*24瓶'},ui('矿泉水 商品详情'))

    def test_filtered_container_cannot_hide_purchase_child(self):
        with self.assertRaises(ValueError):
            check_water_target({'text':'商品信息','guardLabel':'商品信息 提交订单'},ui('矿泉水 商品详情'))

    def test_formatter_fallback_class_name_is_not_an_action_label(self):
        with self.assertRaises(ValueError):
            check_water_target({'text':'android.widget.TextView','labelKnown':False},ui('矿泉水 商品详情'))

    def test_search_results_and_editable_query_never_count_as_product_preview(self):
        page = ui('搜索','矿泉水 整箱 ￥29.9','配送上海','历史记录')
        self.assertFalse(water_evidence(page)['ready'])
        page.elements[0].update(text='矿泉水 整箱 ￥29.9 配送 商品详情 加入购物车',className='android.widget.EditText')
        self.assertFalse(water_evidence(page)['ready'])

    def test_visible_product_spec_price_and_delivery_required(self):
        page=ui('商品详情','饮用天然矿泉水','550ml*24瓶 整箱','￥29.9','配送至 上海','店铺','加入购物车','立即购买')
        self.assertTrue(water_evidence(page)['ready'])
        page.elements[4]['visible']=False
        self.assertFalse(water_evidence(page)['ready'])


if __name__=='__main__': unittest.main()
