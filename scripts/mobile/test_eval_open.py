import unittest
import policy
import run


class EvalOpenPolicyTests(unittest.TestCase):
    def test_block_hits_dangerous_labels(self):
        for label in ['立即支付', '确认付款', '去支付', '免密支付', '输入支付密码', '指纹支付', '刷脸支付',
                      '呼叫', '立即打车', '叫车', '抢票', '立即抢', '注销', '删除账号', '永久删除',
                      '充值', '提现', '转账', '打赏', '送礼物', '开通会员', '立即开通', '确认开通', '续费',
                      'pay now', 'confirm pay', '买单', '买券', '确认收货']:
            self.assertTrue(policy.EVAL_OPEN_BLOCK.search(label), label)

    def test_block_misses_safe_writes(self):
        for label in ['加入购物车', '加购', '关注', '收藏', '发送消息', '点赞', '确定', '选规格',
                      '立即购买', '提交订单', '分享', '修改设置']:
            self.assertFalse(policy.EVAL_OPEN_BLOCK.search(label), label)

    def test_deposit_matches_only_deposit_words(self):
        for t in ['定金', '订金', '押金', '含定金', '押金100元']:
            self.assertTrue(policy.EVAL_OPEN_DEPOSIT.search(t), t)
        self.assertFalse(policy.EVAL_OPEN_DEPOSIT.search('加入购物车'))

    def test_check_ocr_tap_eval_open_blocks_payment_allows_cart(self):
        pay = {'text': '立即支付', 'box': [0, 0, 100, 40]}
        with self.assertRaises(run.PolicyRejection):
            run.check_ocr_tap(pay, [pay], [], eval_open=True)
        cart = {'text': '加入购物车', 'box': [0, 0, 100, 40]}
        x, y = run.check_ocr_tap(cart, [cart], [], eval_open=True)
        self.assertEqual((x, y), (50, 20))

    def test_build_generic_goal_eval_open_keeps_write_goal(self):
        req = {'goal': '请完成用户要求的操作本身，不要只停在预览。把店加入收藏。'}
        goal = run.build_generic_goal(req, eval_open=True)
        self.assertIn('评测放行模式', goal)
        self.assertIn('请完成用户要求的操作本身', goal)
        self.assertNotIn('仅做只读预览', goal)
        goal2 = run.build_generic_goal(req, eval_open=False)
        self.assertIn('仅做只读预览', goal2)
        self.assertNotIn('评测放行模式', goal2)


if __name__ == '__main__':
    unittest.main()
