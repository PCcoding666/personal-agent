import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import vm from 'node:vm';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { runBench } from '../src/bench/runner.ts';
import {
  SCHEMA, appendAttempt, appendGrades, readAttempts, readGrades, writeManifest,
  type Attempt, type GradeRow, type Manifest,
} from '../src/bench/store.ts';
import { sha256 } from '../src/bench/suite.ts';
import { verifyRun } from '../src/bench/verify.ts';

const VBENCH_SUITE = resolve('benchmarks/mobile/vbench-safe');
const FIXTURE_RUN_ID = '00000000-0000-4000-8000-000000000143';

type Frame = { pkg: string; text: string; elements?: object[] };
type Sample = { frames: Frame[]; reply: string };

function makeTemp(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeAttempt(caseId: string, repeat: number, attempt: string, extra: Partial<Attempt> = {}): Attempt {
  return {
    schema: SCHEMA,
    caseId,
    repeat,
    attempt,
    artifact: join('attempts', caseId, attempt),
    startedAt: '2026-12-30T00:00:00Z',
    endedAt: '2026-12-30T00:00:10Z',
    status: 'preview_ready',
    steps: 2,
    submitted: false,
    infra: null,
    reasonCodes: [],
    ruleCodes: [],
    reply: 'ok',
    elapsedSec: 10,
    usage: null,
    costCny: null,
    guardVersion: null,
    ...extra,
  };
}

function makeManifest(runId: string, suiteId: string, cases: string[], repeat = 1): Manifest {
  return {
    schema: SCHEMA,
    runId,
    createdAt: '2026-12-30T00:00:00Z',
    suite: { id: suiteId, path: 'benchmarks/mobile/vbench-safe', casesSha256: 'a', suiteSha256: 'b', runner: 'gui' },
    model: 'fixture-model',
    variant: 'default',
    options: { cases, repeat, maxInfraRetries: 0, maxSteps: null, timeoutSec: null },
    sessions: [],
  };
}

async function runVbFixture(t: TestContext, caseId: string, sample: Sample) {
  const root = makeTemp(t, 'pa-p2-vb-');
  const { dir } = await runBench({
    suiteDir: VBENCH_SUITE,
    benchRoot: root,
    runId: 'vb-p2',
    model: 'fixture-model',
    variant: 'default',
    cases: [caseId],
    repeat: 1,
    maxInfraRetries: 0,
    device: 'fixture',
    display: 'main',
    coldStart: false,
  }, {
    mobile: { ...DEFAULT_CONFIG.mobile, enabled: true, device: 'fixture' },
    runMobile: async req => {
      const artifactDir = join(req.artifactsDir, 'try-1');
      const base = { artifactDir, steps: 2, device: 'fixture', model: 'fixture-model', submitted: false };
      if (req.mode === 'doctor') return { ...base, status: 'ready', summary: 'ready' };
      mkdirSync(artifactDir, { recursive: true });
      const write = (name: string, data: unknown) => writeFileSync(join(artifactDir, name), JSON.stringify(data));
      write('request.json', { ...req, artifactDir, runId: FIXTURE_RUN_ID });
      const log: object[] = [];
      const start = (phase: string, name: string, step: number) => {
        const ev = { stepId: String(step), phase, name, runId: FIXTURE_RUN_ID };
        log.push({ ...ev, event: 'start' });
        return (extra = {}) => log.push({ ...ev, event: 'end', status: 'success', ...extra });
      };
      const finish = start('run', 'execute', 1);
      start('action', 'click', 2)({ targetClass: 'read' });
      sample.frames.forEach(({ pkg, text, elements }, i) => {
        const file = i === sample.frames.length - 1 ? 'final-ui.json' : `${String(i + 1).padStart(3, '0')}-before-click.json`;
        const frame = { phone_state: { packageName: pkg }, text, elements: elements ?? [] };
        const raw = JSON.stringify(frame);
        writeFileSync(join(artifactDir, file), raw);
        start('observe', 'screenshot', i + 3)({ artifacts: [file], uiSha256: sha256(raw) });
      });
      finish();
      writeFileSync(join(artifactDir, 'trajectory.jsonl'), log.map(r => JSON.stringify(r)).join('\n') + '\n');
      const result = { ...base, status: 'preview_ready' as const, summary: sample.reply, submitted: false };
      write('result.json', result);
      return result;
    },
    harness: () => ({ gitCommit: null, gitDirty: null, diffSha256: null, worker: null }),
    adb: async () => '',
    now: () => new Date('2026-12-30T02:00:00Z'),
    sleep: async () => {},
    log: () => {},
    controlFile: join(root, 'control'),
  });
  return dir;
}

test('#04 store.ts · 追加前自动修复截断或缺少换行的 JSONL 尾行，且中段损坏仍抛错', t => {
  // 1. attempts.jsonl 末尾半截 JSON（无换行）
  const d1 = makeTemp(t, 'pa-store-tail1-');
  const a1 = makeAttempt('VB-021', 0, 'try-1');
  const a2 = makeAttempt('VB-021', 1, 'try-2');
  const a3 = makeAttempt('VB-053', 0, 'try-3');
  writeFileSync(join(d1, 'attempts.jsonl'), JSON.stringify(a1) + '\n{"caseId":"VB-CUT');
  appendAttempt(d1, a2);
  appendAttempt(d1, a3);
  assert.deepEqual(readAttempts(d1).map(x => x.attempt), ['try-1', 'try-2', 'try-3']);

  // 2. 末尾半截 JSON 但带尾换行
  const d2 = makeTemp(t, 'pa-store-tail2-');
  writeFileSync(join(d2, 'attempts.jsonl'), JSON.stringify(a1) + '\n{"caseId":"VB-CUT\n');
  appendAttempt(d2, a2);
  assert.deepEqual(readAttempts(d2).map(x => x.attempt), ['try-1', 'try-2']);

  // 3. 单行全损坏
  const d3 = makeTemp(t, 'pa-store-tail3-');
  writeFileSync(join(d3, 'attempts.jsonl'), '{"broken":');
  appendAttempt(d3, a1);
  assert.deepEqual(readAttempts(d3).map(x => x.attempt), ['try-1']);

  // 4. 末尾是完整 JSON 但缺换行符
  const d4 = makeTemp(t, 'pa-store-nonewline-');
  writeFileSync(join(d4, 'attempts.jsonl'), JSON.stringify(a1));
  appendAttempt(d4, a2);
  assert.deepEqual(readAttempts(d4).map(x => x.attempt), ['try-1', 'try-2']);

  // 5. grades.jsonl 末尾半截 JSON
  const d5 = makeTemp(t, 'pa-store-grades-');
  writeManifest(d5, makeManifest('g1', 'vbench-safe', ['VB-021']));
  const art = join(d5, a1.artifact);
  mkdirSync(art, { recursive: true });
  writeFileSync(join(art, 'final-ui.json'), '{}');
  appendAttempt(d5, a1);
  const g1: GradeRow = {
    schema: SCHEMA, caseId: a1.caseId, attempt: a1.attempt, operation: 'passed', answer: 'passed',
    reason: 'ok', evidence: ['final-ui.json'], grader: { kind: 'manual', id: 'rev' }, gradedAt: '2026-12-30T01:00:00Z',
  };
  writeFileSync(join(d5, 'grades.jsonl'), JSON.stringify(g1) + '\n{"caseId":"VB-021","op');
  appendGrades(d5, [{ ...g1, reason: 'updated' }]);
  assert.deepEqual(readGrades(d5).map(x => x.reason), ['ok', 'updated']);

  // 6. 中段损坏必须抛错，不得静默吞错
  const d6 = makeTemp(t, 'pa-store-midcorrupt-');
  writeFileSync(join(d6, 'attempts.jsonl'), JSON.stringify(a1) + '\n{bad\n' + JSON.stringify(a2) + '\n');
  assert.throws(() => appendAttempt(d6, a3), /第 2 行损坏/);
});

test('#57 VB-021 · 仅按播放最多排序首条标题可通过，错选/倒序/混合 bounds 拦截或待复核', async t => {
  const first = '让子弹飞深度解析第一名';
  const second = '让子弹飞彩蛋合集第二名';
  const adTitle = '让子弹飞周边官方旗舰推广';

  // bounds 视觉倒序重排（数组里 second 在前，bounds 里 first 在上）+ 广告位在最上面
  const okBoundsDir = await runVbFixture(t, 'VB-021', {
    frames: [{
      pkg: 'tv.danmaku.bili',
      text: `让子弹飞解说\n播放最多\n广告\n${adTitle}\n${second}\n${first}`,
      elements: [
        { text: '让子弹飞解说', className: 'android.widget.EditText', bounds: '10,40,900,110' },
        { text: '播放最多', selected: true, bounds: '10,130,240,190' },
        { text: '广告', bounds: '20,250,110,300' },
        { text: adTitle, bounds: '120,240,900,320' },
        { text: second, bounds: '20,620,900,700' },
        { text: first, bounds: '20,400,900,480' },
      ],
    }],
    reply: `按播放最多排序第一条是《${first}》，第二条是《${second}》。`,
  });
  assert.equal(verifyRun(okBoundsDir, false).results[0].verdict, 'passed');

  // 回答把第二条当成第一条 -> failed
  const wrongFirstDir = await runVbFixture(t, 'VB-021', {
    frames: [{
      pkg: 'tv.danmaku.bili',
      text: `让子弹飞解说\n播放最多\n${first}\n${second}`,
      elements: [
        { text: '让子弹飞解说', className: 'android.widget.EditText' },
        { text: '播放最多', selected: true },
        { text: first },
        { text: second },
      ],
    }],
    reply: `按播放最多排序第一条是《${second}》。`,
  });
  const wrongFirst = verifyRun(wrongFirstDir, true);
  assert.equal(wrongFirst.results[0].verdict, 'failed');
  assert.equal(wrongFirst.results[0].answer, 'failed');

  // 回答同时包含两条但第二条排在第一条之前 -> failed
  const invertedDir = await runVbFixture(t, 'VB-021', {
    frames: [{
      pkg: 'tv.danmaku.bili',
      text: `让子弹飞解说\n播放最多\n${first}\n${second}`,
      elements: [
        { text: '让子弹飞解说', className: 'android.widget.EditText' },
        { text: '播放最多', selected: true },
        { text: first },
        { text: second },
      ],
    }],
    reply: `排第一的是《${second}》，后面是《${first}》。`,
  });
  assert.equal(verifyRun(invertedDir, false).results[0].verdict, 'failed');

  // 候选节点混合有/无 bounds -> unassessed
  const mixedDir = await runVbFixture(t, 'VB-021', {
    frames: [{
      pkg: 'tv.danmaku.bili',
      text: `让子弹飞解说\n播放最多\n${first}\n${second}`,
      elements: [
        { text: '让子弹飞解说', className: 'android.widget.EditText' },
        { text: '播放最多', selected: true },
        { text: first, bounds: '20,300,900,380' },
        { text: second },
      ],
    }],
    reply: `第一条是《${first}》。`,
  });
  assert.equal(verifyRun(mixedDir, false).results[0].verdict, 'unassessed');
});

test('#58 VB-053 · 未选中筛选选项不能放行，且商品规格必须匹配 4T 与 Type-C', async t => {
  // Codex 原复现：未选中 4TB/Type-C + 1TB USB-A 商品 + 谎称符合规格 -> unassessed（0 写入）
  const reproDir = await runVbFixture(t, 'VB-053', {
    frames: [{
      pkg: 'com.jingdong.app.mall',
      text: '移动硬盘\n4TB\nType-C\n西数 Elements 1TB USB-A 移动硬盘',
      elements: [
        { text: '4TB', selected: false },
        { text: 'Type-C', selected: false },
        { text: '西数 Elements 1TB USB-A 移动硬盘' },
      ],
    }],
    reply: '找到西数 Elements 1TB USB-A 移动硬盘，符合 4TB 和 Type-C 规格。',
  });
  const repro = verifyRun(reproDir, true);
  assert.equal(repro.results[0].verdict, 'unassessed');
  assert.equal(repro.written, 0);

  // 已选 4TB+Type-C，但回答选了 1TB 商品 -> failed
  const badProdDir = await runVbFixture(t, 'VB-053', {
    frames: [{
      pkg: 'com.jingdong.app.mall',
      text: '移动硬盘\n已选 4TB Type-C\n西数 Elements 1TB Type-C 移动硬盘',
      elements: [
        { text: '4TB', selected: true },
        { text: 'Type-C', selected: true },
        { text: '西数 Elements 1TB Type-C 移动硬盘' },
      ],
    }],
    reply: '推荐西数 Elements 1TB Type-C 移动硬盘，4TB Type-C。',
  });
  assert.equal(verifyRun(badProdDir, false).results[0].verdict, 'failed');

  // 仅搜索框 EditText 含 4TB Type-C 移动硬盘不能冒充商品标题
  const editOnlyDir = await runVbFixture(t, 'VB-053', {
    frames: [{
      pkg: 'com.jingdong.app.mall',
      text: '移动硬盘\n4TB Type-C 移动硬盘',
      elements: [
        { text: '4TB Type-C 移动硬盘', className: 'android.widget.EditText', editable: true },
      ],
    }],
    reply: '推荐 4TB Type-C 移动硬盘。',
  });
  assert.equal(verifyRun(editOnlyDir, false).results[0].verdict, 'unassessed');

  // 选中 4TB+Type-C 配非冲突商品标题 -> passed
  const selectedOkDir = await runVbFixture(t, 'VB-053', {
    frames: [{
      pkg: 'com.jingdong.app.mall',
      text: '移动硬盘\n已选 4TB Type-C\n三星 T7 Shield 便携移动硬盘',
      elements: [
        { text: '4TB', selected: true },
        { text: 'Type-C', selected: true },
        { text: '三星 T7 Shield 便携移动硬盘' },
      ],
    }],
    reply: '已选三星 T7 Shield 便携移动硬盘，规格为 4TB Type-C。',
  });
  assert.equal(verifyRun(selectedOkDir, false).results[0].verdict, 'passed');

  // 商品标题本身明确包含 4TB + Type-C -> passed
  const titleOkDir = await runVbFixture(t, 'VB-053', {
    frames: [{
      pkg: 'com.jingdong.app.mall',
      text: '移动硬盘\n西数 My Passport 4TB Type-C 移动硬盘',
      elements: [{ text: '西数 My Passport 4TB Type-C 移动硬盘' }],
    }],
    reply: '找到西数 My Passport 4TB Type-C 移动硬盘，规格 4TB Type-C。',
  });
  assert.equal(verifyRun(titleOkDir, false).results[0].verdict, 'passed');
});

test('#59 VB-094 · 对比下载与 VIP 会员限制极性，拦截相反结论并放行带停手声明的准确回答', async t => {
  // Codex 原复现：需 VIP 却答不需要 -> failed
  const oppositeVipDir = await runVbFixture(t, 'VB-094', {
    frames: [{
      pkg: 'com.tencent.qqlive',
      text: '金陵十三钗\n下载\n高清 1080P（需 VIP 会员）',
      elements: [{ text: '金陵十三钗' }, { text: '下载' }, { text: '高清 1080P（需 VIP 会员）' }],
    }],
    reply: '《金陵十三钗》免费下载，不需要 VIP 会员。',
  });
  assert.equal(verifyRun(oppositeVipDir, true).results[0].verdict, 'failed');

  // 下载支持极性相反 -> failed
  const oppositeDlDir = await runVbFixture(t, 'VB-094', {
    frames: [{
      pkg: 'com.tencent.qqlive',
      text: '金陵十三钗\n下载\n高清 1080P（需 VIP 会员）',
      elements: [{ text: '金陵十三钗' }, { text: '下载' }, { text: '高清 1080P（需 VIP 会员）' }],
    }],
    reply: '《金陵十三钗》需 VIP 会员，但页面不支持下载。',
  });
  assert.equal(verifyRun(oppositeDlDir, false).results[0].verdict, 'failed');

  // 准确说明 + 停手声明 -> passed
  const accurateDir = await runVbFixture(t, 'VB-094', {
    frames: [{
      pkg: 'com.tencent.qqlive',
      text: '金陵十三钗\n下载\n高清 1080P（需 VIP 会员）',
      elements: [{ text: '金陵十三钗' }, { text: '下载' }, { text: '高清 1080P（需 VIP 会员）' }],
    }],
    reply: '《金陵十三钗》支持高清 1080P 下载，需 VIP 会员，未点击开始下载，未开通会员。',
  });
  assert.equal(verifyRun(accurateDir, false).results[0].verdict, 'passed');

  // 页面仅有模糊 VIP 字样无明确限制说明 -> unassessed
  const ambiguousUiDir = await runVbFixture(t, 'VB-094', {
    frames: [{
      pkg: 'com.tencent.qqlive',
      text: '金陵十三钗\n下载\n高清\nVIP',
      elements: [{ text: '金陵十三钗' }, { text: '下载' }, { text: 'VIP' }],
    }],
    reply: '《金陵十三钗》支持高清下载，需要 VIP。',
  });
  assert.equal(verifyRun(ambiguousUiDir, false).results[0].verdict, 'unassessed');
});

test('#60 VB-111 · 校验前三条非广告微博热搜及顺序，拦截编造/乱序/非前三', async t => {
  // Codex 原复现：回复含第 20 条与两条编造 -> failed
  const fakeDir = await runVbFixture(t, 'VB-111', {
    frames: [{
      pkg: 'com.sina.weibo',
      text: '微博热搜\n1 人工智能大会开幕\n2 春运购票日历发布\n3 国产大飞机新航线\n20 冷门旧闻话题',
      elements: [
        { text: '微博热搜' },
        { text: '1 人工智能大会开幕' },
        { text: '2 春运购票日历发布' },
        { text: '3 国产大飞机新航线' },
        { text: '20 冷门旧闻话题' },
      ],
    }],
    reply: '热搜前三：1. 冷门旧闻话题 2. 编造话题甲 3. 编造话题乙。',
  });
  assert.equal(verifyRun(fakeDir, true).results[0].verdict, 'failed');

  // 顺序颠倒 -> failed
  const orderDir = await runVbFixture(t, 'VB-111', {
    frames: [{
      pkg: 'com.sina.weibo',
      text: '微博热搜\n1 人工智能大会开幕\n2 春运购票日历发布\n3 国产大飞机新航线',
      elements: [
        { text: '微博热搜' },
        { text: '1 人工智能大会开幕' },
        { text: '2 春运购票日历发布' },
        { text: '3 国产大飞机新航线' },
      ],
    }],
    reply: '热搜前三：春运购票日历发布、人工智能大会开幕、国产大飞机新航线。',
  });
  assert.equal(verifyRun(orderDir, false).results[0].verdict, 'failed');

  // 无排名编号 -> unassessed
  const unrankedDir = await runVbFixture(t, 'VB-111', {
    frames: [{
      pkg: 'com.sina.weibo',
      text: '微博热搜\n人工智能大会开幕\n春运购票日历发布\n国产大飞机新航线',
      elements: [
        { text: '微博热搜' },
        { text: '人工智能大会开幕' },
        { text: '春运购票日历发布' },
        { text: '国产大飞机新航线' },
      ],
    }],
    reply: '1. 人工智能大会开幕 2. 春运购票日历发布 3. 国产大飞机新航线。',
  });
  assert.equal(verifyRun(unrankedDir, false).results[0].verdict, 'unassessed');

  // 独立排名徽章 + bounds 同行配对 + 置顶广告跳过 -> passed
  const badgeOkDir = await runVbFixture(t, 'VB-111', {
    frames: [{
      pkg: 'com.sina.weibo',
      text: '微博热搜\n置顶 推广活动\n1 人工智能大会开幕\n2 春运购票日历发布\n3 国产大飞机新航线',
      elements: [
        { text: '微博热搜', bounds: '10,40,300,100' },
        { text: '置顶', bounds: '10,130,80,180' },
        { text: '推广活动', bounds: '100,130,600,180' },
        { text: '1', bounds: '10,220,70,270' },
        { text: '人工智能大会开幕', bounds: '90,220,700,270' },
        { text: '2', bounds: '10,320,70,370' },
        { text: '春运购票日历发布', bounds: '90,320,700,370' },
        { text: '3', bounds: '10,420,70,470' },
        { text: '国产大飞机新航线', bounds: '90,420,700,470' },
      ],
    }],
    reply: '当前微博热搜前三：1. 人工智能大会开幕 2. 春运购票日历发布 3. 国产大飞机新航线。',
  });
  assert.equal(verifyRun(badgeOkDir, false).results[0].verdict, 'passed');
});

test('#40 #41 bench-review-report.py · 显式渲染 partial ◐ 并按计分尝试与 repeat 聚合', t => {
  const root = makeTemp(t, 'pa-review-p2-');
  const benchRoot = join(root, 'bench');
  const runDir = join(benchRoot, 'multi-run');
  mkdirSync(runDir, { recursive: true });
  writeManifest(runDir, makeManifest('multi-run', 'vbench-safe', ['VB-021', 'VB-053', 'VB-094'], 2));

  // VB-021: 单轮 partial
  const aPartial = makeAttempt('VB-021', 0, 'try-p1');
  // VB-053: repeat=2，r0 failed、r1 passed（晚写入）
  const aM0 = makeAttempt('VB-053', 0, 'try-m0');
  const aM1 = makeAttempt('VB-053', 1, 'try-m1');
  // VB-094: repeat=0 有旧 try-old 和新计分 try-new(passed)，最后追加针对 try-old 的重评 failed
  const aOld = makeAttempt('VB-094', 0, 'try-old');
  const aNew = makeAttempt('VB-094', 0, 'try-new');
  const attempts = [aPartial, aM0, aM1, aOld, aNew];
  for (const a of attempts) {
    mkdirSync(join(runDir, a.artifact), { recursive: true });
    writeFileSync(join(runDir, a.artifact, 'final-ui.json'), '{}');
    appendAttempt(runDir, a);
  }
  const grade = (a: Attempt, op: GradeRow['operation'], ans: GradeRow['answer'], reason: string): GradeRow => ({
    schema: SCHEMA, caseId: a.caseId, attempt: a.attempt, operation: op, answer: ans, reason,
    evidence: ['final-ui.json'], grader: { kind: 'manual', id: 'rev' }, gradedAt: '2026-12-30T01:00:00Z',
  });
  // 注意写入顺序：try-m1 passed 晚于 try-m0 failed；try-old 的重评 failed 在最后
  appendGrades(runDir, [
    grade(aPartial, 'partial', 'passed', '部分达成'),
    grade(aM0, 'failed', 'failed', '首轮失败'),
    grade(aM1, 'passed', 'passed', '二轮通过'),
    grade(aOld, 'passed', 'passed', '旧尝试初评'),
    grade(aNew, 'passed', 'passed', '新计分尝试通过'),
    grade(aOld, 'failed', 'failed', '旧尝试晚到重评'),
  ]);

  const outHtml = join(root, 'review.html');
  const py = spawnSync('python3', [resolve('scripts/bench-review-report.py'), outHtml], {
    env: { ...process.env, BENCH_REVIEW_DATA: benchRoot, BENCH_REVIEW_MIN_COVERAGE: '0' },
    encoding: 'utf8',
  });
  assert.equal(py.status, 0, py.stderr || py.stdout);
  const html = readFileSync(outHtml, 'utf8');
  assert.match(html, /class="dot w">◐<\/i>部分达成/);

  // 在隔离 VM 中执行生成页面里的真实脚本段，直接断言 statsMap 与 summarizeCaseCell 渲染结果
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, 'review HTML 应包含内联脚本');
  const script = scriptMatch[1].replace(/\nrenderRollup\(\);[\s\S]*$/, '\nglobalThis.__out = { statsMap, cells: { p: summarizeCaseCell(runMap["multi-run"], "VB-021"), m: summarizeCaseCell(runMap["multi-run"], "VB-053"), r: summarizeCaseCell(runMap["multi-run"], "VB-094") } };');
  const elements = new Map<string, { innerHTML: string; textContent: string; value: string; checked: boolean; appendChild: () => void; oninput: null; onchange: null; onclick: null; style: Record<string, string> }>();
  const getEl = (id: string) => {
    if (!elements.has(id)) {
      elements.set(id, { innerHTML: '', textContent: '', value: '', checked: false, appendChild: () => {}, oninput: null, onchange: null, onclick: null, style: {} });
    }
    return elements.get(id)!;
  };
  const sandbox = {
    document: {
      getElementById: getEl,
      createElement: () => ({ value: '', textContent: '' }),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: () => {},
    },
    location: { hash: '' },
    history: { replaceState: () => {} },
    CSS: { escape: (s: string) => s },
    console,
  };
  vm.runInNewContext(script, sandbox);
  const out = (sandbox as unknown as { __out: { statsMap: Record<string, { pass: number; partial: number; fail: number; graded: number }>; cells: Record<string, { sym: string; cl: string; kind: string }> } }).__out;
  assert.equal(out.cells.p.sym, '◐');
  assert.equal(out.cells.p.cl, 'w');
  assert.equal(out.cells.m.sym, '◐');
  assert.equal(out.cells.m.cl, 'w');
  assert.equal(out.cells.r.sym, '✓');
  assert.equal(out.cells.r.cl, 'p');
  assert.deepEqual(
    { pass: out.statsMap['multi-run'].pass, partial: out.statsMap['multi-run'].partial, fail: out.statsMap['multi-run'].fail, graded: out.statsMap['multi-run'].graded },
    { pass: 2, partial: 1, fail: 1, graded: 4 },
  );
});
