"""Limit unproductive work in interactive, read-only phone searches."""
import json
from lookup_progress import DeadlockDetected, LookupStop


class LookupBudget:
    # Initial navigation may include typing, dismissing popups and filtering.
    # Once there is evidence, give the agent fewer attempts to fill the gaps.
    def __init__(self, lookup, root, run_id):
        self.lookup = lookup
        self.root = root
        self.run_id = run_id
        self.seen = set()
        self.idle = 0
        self.last_partial = ''

    def _checkpoint(self, text, step):
        if text == self.last_partial:
            return
        # Never parse UI text out of runner.log. Publish a whole version or none.
        part = self.root / 'lookup-progress.tmp'
        path = self.root / 'lookup-progress.json'
        with part.open('w', encoding='utf-8') as handle:
            part.chmod(0o600)
            json.dump(dict(runId=self.run_id, steps=step, partialResult=text[:640]), handle, ensure_ascii=False)
        part.replace(path)
        self.last_partial = text

    def observe(self, step, *, count=True):
        ledger = self.lookup
        if ledger.disabled or (self.root / 'private-evidence').exists():
            return
        self._checkpoint(ledger.evidence(), step)
        if ledger.ready or ledger.question:
            return
        # Varying viewport hashes and different prices for an already seen
        # store do not mean that a new part of the request has been answered.
        facts = set()
        for fact in ledger.facts:
            if fact[0] in ('store', 'restaurant', 'leg', 'board'):
                facts.add(fact[:2])
            elif fact[0] in ('dish', 'signature'):
                facts.add(fact[:3])
            elif fact[0] in ('list', 'taxi', 'metro'):
                facts.add(fact[:1])
        if facts - self.seen:
            self.seen.update(facts)
            self.idle = 0
            return
        if not count:
            return
        self.idle += 1
        # Other app types have no structured parser. Their page/action cycle
        # detector and wall-clock cap still apply, without a spurious idle stop.
        if not (ledger.dining or ledger.route or ledger.ranking):
            return
        limit = 8 if self.last_partial else 16
        if self.idle >= limit:
            raise DeadlockDetected(f'连续{limit}步没有新增可核实信息，已暂停并释放手机。')


def check_lookup(lookup, budget, step, *, count=True):
    if lookup.disabled:
        return
    if budget:
        budget.observe(step, count=count)
    if lookup.ready:
        raise LookupStop('查询信息已核齐。')
    if lookup.question:
        raise LookupStop('')
