import unittest

from preview_plan import PreviewPlan, query_stages


class PreviewPlanTests(unittest.TestCase):
    def setUp(self):
        self.apps = [dict(label=name, package=pkg) for pkg, name in
                     [('b.app', '第二站'), ('c.app', '社区'), ('a.app', '第一站')]]
        self.allowed = [a['package'] for a in self.apps]
        self.query = '第二站和第一站做对比，先去第一站看榜单，再到第二站搜同名事件，最后在社区发一篇评论'
        self.route = [('a.app', '第一站'), ('b.app', '第二站')]

    def test_order_from_actions_only(self):
        text = '在第二站查询。用户原话：' + self.query
        self.assertEqual(query_stages(text, self.apps, self.allowed), self.route)
        paired = '分别在第一站查价格，再去第二站查价格'
        self.assertEqual(query_stages(paired, self.apps, self.allowed), self.route)

    def test_no_expansion_or_guessing(self):
        self.assertFalse(query_stages(self.query, self.apps, ['b.app', 'c.app']))
        self.apps.append(dict(label='第一站', package='d.app'))
        self.assertFalse(query_stages(self.query, self.apps, self.allowed + ['d.app']))

    def test_skip_unclear_and_negative(self):
        for text in ('别急着去第一站查价格，再去第二站查价格', '比较第一站、第二站', '别去第一站看榜单，再去第二站查询', '在第一站搜价格'):
            self.assertFalse(query_stages(text, self.apps, self.allowed))

    def test_reserve_time_for_comparison_and_answer(self):
        plan = PreviewPlan(self.route, 35)
        for _ in range(15):
            self.assertNotIn('switch_app', plan.checkpoint('a.app', 35))
        self.assertIn('switch_app', plan.checkpoint('a.app', 35))
        self.assertIn('核实同一对象', plan.checkpoint('b.app', 35))
        for _ in range(16):
            plan.checkpoint('b.app', 35)
        self.assertIn('success=false', plan.checkpoint('b.app', 35))

    def test_continuing_progress_can_use_extension(self):
        plan = PreviewPlan(self.route, 35)
        plan.checkpoint('a.app', 35)
        for _ in range(34):
            hint = plan.checkpoint('b.app', 35, progressing=True)
        self.assertNotIn('立即调用 complete', hint)
        self.assertIn('上限50', plan.checkpoint('b.app', 50))
