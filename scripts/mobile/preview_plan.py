"""Local ordering and checkpoints for explicitly sequenced read-only queries."""
import re


def query_stages(goal, apps, allowed):
    text = goal.split('用户原话：', 1)[-1]
    names = {}
    for app in apps:
        label = app.get('label') or ''
        if app.get('package') in allowed and re.fullmatch(r'[\w· -]{2,24}', label):
            names.setdefault(label, set()).add(app['package'])
    if len(names) < 2:
        return []
    pattern = '|'.join(map(re.escape, sorted(names, key=len, reverse=True)))
    stages = []
    for match in re.finditer(r'(?:打开|进入|切到|切换到|去|到|在)\s*(' + pattern + ')', text):
        label = match[1]
        prefix = re.split(r'[，。；,]', text[:match.start()])[-1]
        if len(names[label]) != 1 or re.search(r'不要|不用|不能|不可|不准|禁止|无需|(?<![分识级])别|勿|避免|不\s*$', prefix):
            return []
        clause = re.split(r'[，。；,]', text[match.end():])[0]
        if re.search(r'发布|发帖|发一个|发一篇|发送|分享|转发|下单|付款', clause):
            continue
        if not re.search(r'查|搜|看|浏览|找|对比|比较|核对|榜|评论|价格', clause):
            continue
        stage = (next(iter(names[label])), label)
        if stage not in stages:
            stages.append(stage)
    return stages if len(stages) >= 2 else []


class PreviewPlan:
    def __init__(self, stages, steps):
        self.stages = stages
        self.steps = steps
        self.turn = 0
        self.index = 0

    def checkpoint(self, package, limit, progressing=False):
        self.turn += 1
        for i, (pkg, _) in enumerate(self.stages):
            if package == pkg:
                self.index = max(self.index, i)
        route = ' → '.join(label for _, label in self.stages)
        note = f'只读查询顺序 {route}。第{self.turn}步，本轮上限{limit}。'
        if self.turn >= limit - 1 and not progressing:
            return note + '立即调用 complete，逐项汇总证据、缺口和所需草稿。缺关键证据时 success=false，严禁编造或发布。'
        if self.index + 1 < len(self.stages):
            end = max(1, (self.steps - 3) * (self.index + 1) // len(self.stages))
            target = self.stages[self.index + 1][1]
            if self.turn >= end:
                return note + f'已有对象立即用 switch_app 切到{target}，保留名称和已见事实，缺项标未知。完全没有对象且无法继续则如实汇总。'
            return note + f'第{end}步前记住对象名称、排名和证据，优先覆盖清单，每项少量采样。连续两次无进展就标缺项，尽早切到{target}。'
        return note + '用前一应用的原名逐项短词搜索，核实同一对象再比较。区分正文和评论。两次无进展换下一项，完成即汇总。仅在答复中拟稿。'
