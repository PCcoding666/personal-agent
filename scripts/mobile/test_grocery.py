"""美团超市只读查价（Issue #40）：目标说明、禁点控件和结果检查。"""
import unittest
from scenarios import scenario_for, grocery_goal, check_grocery_target, grocery_answer_ok

SEARCH_BOX = {'className': 'android.widget.EditText', 'editable': True, 'text': '搜索商品', 'resourceId': 'com.sankuai.meituan:id/search_edit', 'bounds': '0,0,600,80'}
QTY_BOX = {'className': 'android.widget.EditText', 'editable': True, 'text': '1', 'resourceId': 'com.sankuai.meituan:id/goods_count', 'bounds': '400,900,460,940'}


class GroceryScenarioTests(unittest.TestCase):
    def test_binds_meituan(self):
        self.assertEqual(scenario_for('meituan_shopping')['package'], 'com.sankuai.meituan')

    def test_goal_names_product_quantity_and_read_only_rules(self):
        goal = grocery_goal({'productQuery': '一次性内裤', 'quantity': '5条', 'goal': '帮我买5条一次性内裤'})
        for part in ['「一次性内裤」', '5条', '超市', '禁止点击加入购物车', '只在搜索框里输入', '没有加购或下单']:
            self.assertIn(part, goal)
        self.assertNotIn('估算总价', grocery_goal({'productQuery': '纸巾'}))
        with self.assertRaises(ValueError): grocery_goal({'productQuery': '  '})

    def test_cart_buy_checkout_quantity_and_address_controls_refused(self):
        for text in ['加入购物车', '加入购物袋', '加购', '添加', '增加', '加入', '减少', '再买一件', '立即购买', '去结算', '购物车', '选规格', '购买数量', '修改地址', '凑单']:
            with self.subTest(text=text), self.assertRaises(ValueError):
                check_grocery_target({}, text)

    def test_confirm_refused_on_spec_or_cart_panel_only(self):
        with self.assertRaises(ValueError):
            check_grocery_target({}, '确定', '已选：5条装 规格 确定')
        check_grocery_target({}, '确定', '定位权限 确定')

    def test_only_the_search_box_takes_text(self):
        check_grocery_target(SEARCH_BOX, '搜索商品', '', [SEARCH_BOX])
        with self.assertRaises(ValueError):
            check_grocery_target(QTY_BOX, '1', '', [QTY_BOX])
        with self.assertRaises(ValueError):
            check_grocery_target({**QTY_BOX, 'resourceId': 'com.sankuai.meituan:id/note'}, '1', '', [])

    def test_product_cards_and_search_are_allowed(self):
        for text in ['搜索', '超市便利', '小象超市', '一次性内裤 5条装 ¥19.9 1000+人加购', '销量', '价格']:
            with self.subTest(text=text):
                check_grocery_target({}, text)

    def test_answer_must_name_a_product_price(self):
        self.assertTrue(grocery_answer_ok('一次性内裤 5条装 ¥19.9'))
        self.assertTrue(grocery_answer_ok('约 39.8 元'))
        self.assertFalse(grocery_answer_ok('页面要求登录'))
        self.assertFalse(grocery_answer_ok('起送20元，配送费0元'))


if __name__ == '__main__':
    unittest.main()
