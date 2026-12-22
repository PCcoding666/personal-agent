import json
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from lookup_budget import LookupBudget, check_lookup
from lookup_progress import DeadlockDetected, LookupProgress, LookupStop
from run import lookup_outcome


class TestInteractiveBudget(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.ledger = LookupProgress('去测试站地铁和打车各多久多少钱', 'com.autonavi.minimap')
        self.budget = LookupBudget(self.ledger, self.root, 'my-run')
        self.path = self.root / 'lookup-progress.json'

    def advance(self, n):
        check_lookup(self.ledger, self.budget, n)

    def rail(self):
        self.ledger.legs['metro'] = ('我的位置','测试站','地铁36分钟，5元')
        self.ledger.facts.add(('leg','metro'))
        self.advance(10)

    def test_navigation_and_changes_in_time_are_not_answers(self):
        for step in range(15):
            self.advance(step)
        self.assertFalse(self.path.exists())
        with self.assertRaisesRegex(DeadlockDetected,'16步'):
            self.advance(16)
        self.rail()
        row = json.loads(self.path.read_text())
        self.assertEqual(row['runId'], 'my-run')
        self.assertEqual(row['steps'],10)
        self.assertIn('地铁36分钟',row['partialResult'])
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        for step in range(7):
            self.ledger.legs['metro'] = ('我的位置','测试站',f'地铁{step+33}分钟，5元')
            self.advance(step+11)
        with self.assertRaisesRegex(DeadlockDetected,'8步'):
            self.advance(18)
        out = lookup_outcome(self.ledger,self.root,'缺一项。',18)
        self.assertEqual(out['waitReason'],'call_user')
        self.assertIn('5元',out['partialResult'])
        self.assertIn('打车',out['summary'])

    def test_clock_and_menu_reordering_cannot_renew_budget(self):
        self.rail()
        self.ledger.facts.add(('signature','店A','菜A',68))
        self.advance(11)
        for i in range(7):
            self.ledger.facts.add(('signature','店A','菜A',i))
            self.advance(12+i)
        self.ledger.facts.add(('signature','店A','菜B',58))
        self.advance(19)
        self.assertEqual(self.budget.idle,0)
        self.ledger.question='请指定门店。'
        with self.assertRaises(LookupStop):
            self.advance(20)
        self.assertEqual(lookup_outcome(self.ledger,self.root,'',20)['waitReason'],'call_user')

    def test_private_readout_and_unknown_apps_are_excluded(self):
        self.ledger.disabled=True
        self.rail()
        self.assertFalse(self.path.exists())
        self.ledger.disabled=False
        (self.root/'private-evidence').touch()
        self.advance(20)
        self.assertFalse(self.path.exists())
        (self.root/'private-evidence').unlink()
        other=LookupProgress('阅读热点话题','org.example')
        budget=LookupBudget(other,self.root,'other')
        for step in range(30):
            check_lookup(other,budget,step)
        self.assertFalse(self.path.exists())

    def test_complete_before_next_gesture(self):
        self.rail()
        self.ledger.legs['taxi']=('我的位置','测试站','打车16分钟，30元')
        self.ledger.ready=True
        with self.assertRaises(LookupStop):
            self.advance(11)
        self.assertIn('30元',json.loads(self.path.read_text())['partialResult'])
        self.assertEqual(lookup_outcome(self.ledger,self.root,'',11)['status'],'preview_ready')
