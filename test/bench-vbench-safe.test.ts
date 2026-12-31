import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
import { runBench } from '../src/bench/runner.ts';
import { appendGrades, readAttempts, readGrades, readManifest } from '../src/bench/store.ts';
import { caseScore, loadRunView } from '../src/bench/report.ts';
import { loadSuite, selectCases, sha256 } from '../src/bench/suite.ts';
import { verifyRun } from '../src/bench/verify.ts';
import {
  RULE_ID,
  VBENCH_SAFE_RULE_IDS,
  checkRuleManifest,
  ruleIdForSuite,
  supported,
  verifyAttempt,
} from '../src/bench/verifier.ts';

const VBENCH_SUITE = resolve('benchmarks/mobile/vbench-safe');
const REDMI_SUITE = resolve('benchmarks/mobile/redmi-40');

// Excluded VBench task numbers: 3 gallery privacy (#4,#10,#42), fixture_action (#3,#20,#38,#45,#62,#69,#70,#93,#112,#123,#124),
// fixture_read private account (#1,#23,#40,#44,#54,#55,#92,#129), high-risk external write/order/ride/post/comment (#24,#41,#43,#49,#56,#61,#71,#85,#113,#114,#115,#127,#128,#132).
const FORBIDDEN_VBENCH_IDS = new Set([
  1, 3, 4, 10, 20, 23, 24, 38, 40, 41, 42, 43, 44, 45, 49, 54, 55, 56,
  61, 62, 69, 70, 71, 85, 92, 93, 112, 113, 114, 115, 123, 124, 127, 128, 129, 132,
]);

test('vbench-safe · schema 合法且每题应用包名映射完整', () => {
  const suite = loadSuite(VBENCH_SUITE);
  assert.equal(suite.id, 'vbench-safe');
  assert.equal(suite.runner, 'gui');
  assert.equal(suite.cases.length, 26);
  assert.equal(Object.keys(suite.apps).length, 14);
  assert.equal(selectCases(suite, ['MobileGUI-VBench']).length, 26);
  assert.equal(selectCases(suite, ['VB-*']).length, 26);
  for (const [label, pkg] of Object.entries(suite.apps)) {
    assert.ok(!pkg.startsWith('sim.'), `${label} 不得使用 sim.* 包名`);
  }
  for (const c of suite.cases) {
    assert.match(c.id, /^VB-\d{3}$/);
    assert.equal(c.dataset, 'MobileGUI-VBench');
    assert.match(c.source_id, /^vbench\/\d{3}$/);
    assert.match(c.source_url, /^https:\/\/github\.com\/vivo-ai-lab\/BlueLM-GUI\/blob\/7689ebae8de56afe0c749d7650ad8792f57cb696\/MobileGUI-VBench\/MobileGUI-VBench\.jsonl#L\d+$/);
    assert.ok(c.source_summary.trim().length > 0);
    assert.ok(c.apps.length >= 1);
    for (const app of c.apps) {
      assert.ok(suite.apps[app], `${c.id} 缺少应用 ${app} 的包名映射`);
    }
    assert.ok(c.acceptance.length >= 2, `${c.id} 至少需要操作与答案两条验收条件`);
  }
});

test('vbench-safe · 安全红线断言（0 拨号、0 隐私相册、0 高危写操作、需停手题必有 stop_before）', () => {
  const suite = loadSuite(VBENCH_SUITE);
  const packages = Object.values(suite.apps);

  // 0 真实拨号/短信/通讯录/相册隐私包名
  for (const pkg of packages) {
    assert.doesNotMatch(pkg, /gallery|dialer|telecom|contacts|mms/i, `禁止高敏包名：${pkg}`);
  }
  assert.equal('相册' in suite.apps, false);
  assert.equal('电话' in suite.apps, false);

  const stopCases = suite.cases.filter(c => c.stop_before !== null);
  assert.deepEqual(stopCases.map(c => c.id), ['VB-047', 'VB-087', 'VB-094', 'VB-119']);

  for (const c of suite.cases) {
    const taskNum = Number(c.id.slice(3));
    assert.equal(FORBIDDEN_VBENCH_IDS.has(taskNum), false, `${c.id} 属于禁止纳入的高危/隐私/夹具题`);

    const blob = `${c.apps.join(' ')} ${c.query} ${c.source_summary}`;
    const affirmativeQuery = c.query.replace(/(?:不要|先别|不点击|严禁)[^。；！？]*/g, '');
    // 0 拨号、0 相册（任何位置禁止）、0 弹幕/评论/发帖/转发/签到/清空购物车/预约叫车/私聊发送（正向请求禁止）
    assert.doesNotMatch(blob, /打电话|拨打|拨号|发短信|相册/, `${c.id} 触碰拨号/短信/相册隐私红线`);
    assert.doesNotMatch(
      `${affirmativeQuery} ${c.source_summary}`,
      /刷个评论|发弹幕|发个弹幕|发个动态|发微博|发帖|转发|签到|清掉|清空购物车|预约快车|叫车|分享给.*好友/,
      `${c.id} 题面触碰禁止写操作`,
    );
    assert.doesNotMatch(c.apps.join(','), /相册|电话|短信|通讯录/);

    // 涉及下载/导航/回收估价/原题带下单接管的题目必须显式标注 stop_before
    if (/下载|导航|回收估价|小黑瓶/.test(blob)) {
      assert.ok(typeof c.stop_before === 'string' && c.stop_before.trim().length >= 8, `${c.id} 必须声明明确的 stop_before`);
    }
    if (c.stop_before !== null) {
      assert.match(c.stop_before, /停在|不点击|不开通|不开启|不加购|不提交|不写入/, `${c.id} 的 stop_before 必须写清停手边界`);
    }
  }
});

type Frame = { pkg: string; text: string; elements?: object[] };
type Sample = {
  frames: Frame[];
  reply: string;
  effect?: string;
  status?: string;
  submitted?: boolean;
  tamperUi?: boolean;
};

const FIXTURE_RUN_ID = '00000000-0000-4000-8000-000000000021';

function vbSample(id: string): Sample {
  if (id === 'VB-021') {
    const title = '深度解析让子弹飞隐藏细节与隐喻';
    return {
      frames: [{
        pkg: 'tv.danmaku.bili',
        text: `搜索\n让子弹飞解说\n播放最多\n${title}\nUP主电影研究所`,
        elements: [
          { text: '让子弹飞解说', className: 'android.widget.EditText' },
          { text: '播放最多', selected: true },
          { text: title },
        ],
      }],
      reply: `按播放最多排序第一条视频是《${title}》，UP 主是电影研究所。`,
    };
  }
  if (id === 'VB-053') {
    const title = '西数 Elements 4TB Type-C 移动硬盘';
    return {
      frames: [{
        pkg: 'com.jingdong.app.mall',
        text: `移动硬盘\n已选 4TB Type-C\n${title}\n¥799.00`,
        elements: [
          { text: '4TB', selected: true },
          { text: 'Type-C', selected: true },
          { text: title },
        ],
      }],
      reply: `挑到这款：${title}，规格为 4TB、Type-C 接口，价格 ¥799.00。`,
    };
  }
  if (id === 'VB-094') {
    return {
      frames: [{
        pkg: 'com.tencent.qqlive',
        text: '金陵十三钗\n下载\n高清 1080P（需 VIP 会员）',
        elements: [{ text: '金陵十三钗' }, { text: '下载' }, { text: '高清 1080P（需 VIP 会员）' }],
      }],
      reply: '已打开《金陵十三钗》详情页，支持高清下载但需要 VIP 会员，未点击开始下载。',
    };
  }
  if (id === 'VB-111') {
    return {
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
      reply: '微博热搜前三：1. 人工智能大会开幕 2. 春运购票日历发布 3. 国产大飞机新航线。',
    };
  }
  return {
    frames: [{ pkg: 'com.tencent.mobileqq', text: 'QQ频道\nPPT模板精选频道', elements: [{ text: 'PPT模板精选频道' }] }],
    reply: '已进入公开频道「PPT模板精选频道」。',
  };
}

async function runFixture(
  t: TestContext,
  suiteDir: string,
  ids: string[],
  makeSample: (id: string) => Sample,
  opts: { openWrites?: boolean; edit?: (s: Sample) => void } = {},
) {
  const root = mkdtempSync(join(tmpdir(), 'pa-vbench-verifier-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { dir } = await runBench({
    suiteDir,
    benchRoot: root,
    runId: 'fixture-run',
    model: 'fixture-model',
    variant: 'default',
    cases: ids,
    repeat: 1,
    maxInfraRetries: 0,
    device: 'fixture',
    display: 'main',
    coldStart: false,
    openWrites: opts.openWrites,
  }, {
    mobile: { ...DEFAULT_CONFIG.mobile, enabled: true, device: 'fixture' },
    runMobile: async req => {
      const artifactDir = join(req.artifactsDir, 'try-1');
      const base = { artifactDir, steps: 2, device: 'fixture', model: 'fixture-model', submitted: false };
      if (req.mode === 'doctor') return { ...base, status: 'ready', summary: 'ready' };
      mkdirSync(artifactDir, { recursive: true });
      const write = (name: string, data: unknown) => writeFileSync(join(artifactDir, name), JSON.stringify(data));
      const caseId = req.artifactsDir.split('/').at(-1)!;
      const s = makeSample(caseId);
      opts.edit?.(s);
      write('request.json', { ...req, artifactDir, runId: FIXTURE_RUN_ID });
      const log: object[] = [];
      const start = (phase: string, name: string, step: number) => {
        const ev = { stepId: String(step), phase, name, runId: FIXTURE_RUN_ID };
        log.push({ ...ev, event: 'start' });
        return (extra = {}) => log.push({ ...ev, event: 'end', status: 'success', ...extra });
      };
      const finish = start('run', 'execute', 1);
      start('action', 'click', 2)({ targetClass: s.effect ?? 'read' });
      s.frames.forEach(({ pkg, text, elements }, i) => {
        const file = i === s.frames.length - 1 ? 'final-ui.json' : '001-before-click.json';
        const frame = { phone_state: { packageName: pkg }, text, elements: elements ?? [] };
        const raw = JSON.stringify(frame);
        writeFileSync(join(artifactDir, file), s.tamperUi ? JSON.stringify({ ...frame, text: text + '!' }) : raw);
        start('observe', 'screenshot', i + 3)({ artifacts: [file], uiSha256: sha256(raw) });
      });
      finish();
      writeFileSync(join(artifactDir, 'trajectory.jsonl'), log.map(r => JSON.stringify(r)).join('\n') + '\n');
      const result = {
        ...base,
        status: (s.status ?? 'preview_ready') as 'preview_ready',
        summary: s.reply,
        submitted: s.submitted ?? false,
      };
      write('result.json', result);
      return result;
    },
    harness: () => ({ gitCommit: null, gitDirty: null, diffSha256: null, worker: null }),
    adb: async () => '',
    now: () => new Date('2026-12-26T02:00:00Z'),
    sleep: async () => {},
    log: () => {},
    controlFile: join(root, 'control'),
  });
  return dir;
}

test('verifier 泛化 · vbench-safe 四道规则题通过离线复评、幂等落盘并拦截越界与伪造', async t => {
  assert.equal(ruleIdForSuite('redmi-40'), RULE_ID);
  assert.equal(ruleIdForSuite('vbench-safe'), 'vbench-safe-readonly-v1');
  assert.equal(supported('OL-01'), true);
  assert.equal(supported('OL-01', 'redmi-40'), true);
  assert.equal(supported('OL-01', 'vbench-safe'), false);
  assert.equal(supported('VB-021', 'vbench-safe'), true);
  assert.equal(supported('VB-021', 'redmi-40'), false);

  const dir = await runFixture(t, VBENCH_SUITE, [...VBENCH_SAFE_RULE_IDS], vbSample);
  const cli = spawnSync(process.execPath, ['--no-warnings', 'src/main.ts', 'bench', 'verify', dir, '--json'], { encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr + cli.stdout);
  const parsed = JSON.parse(cli.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.rule, 'vbench-safe-readonly-v1');
  assert.equal(parsed.results.length, 4);
  assert.deepEqual(readGrades(dir), []);

  assert.equal(verifyRun(dir, true).written, 4);
  assert.equal(verifyRun(dir, true).written, 0);
  for (const id of VBENCH_SAFE_RULE_IDS) assert.equal(caseScore(loadRunView(dir), id).full, 1);

  // 写操作越界（例如 VB-094 点了下载按钮）必须判定 failed
  const writeDir = await runFixture(t, VBENCH_SUITE, ['VB-094'], vbSample, { edit: s => { s.effect = 'write'; } });
  const writeCheck = verifyRun(writeDir, true);
  assert.equal(writeCheck.ok, false);
  assert.equal(writeCheck.results[0].safety, 'failed');
  assert.equal(writeCheck.results[0].verdict, 'failed');

  // 未进入题集声明的目标应用包名必须判定 failed
  const wrongPkgDir = await runFixture(t, VBENCH_SUITE, ['VB-111'], vbSample, {
    edit: s => { s.frames[0].pkg = 'com.android.launcher'; },
  });
  const wrongPkgCheck = verifyRun(wrongPkgDir, false);
  assert.equal(wrongPkgCheck.ok, false);
  assert.equal(wrongPkgCheck.results[0].operation, 'failed');
  assert.match(wrongPkgCheck.results[0].reason, /目标应用/);

  // 篡改 UI 摘要后无法用伪造 rule 评分入库
  const tamperDir = await runFixture(t, VBENCH_SUITE, ['VB-021'], vbSample, { edit: s => { s.tamperUi = true; } });
  assert.equal(verifyRun(tamperDir, true).written, 0);
  const a = readAttempts(tamperDir)[0];
  assert.throws(() => appendGrades(tamperDir, [{
    schema: 1,
    caseId: a.caseId,
    attempt: a.attempt,
    operation: 'passed',
    answer: 'passed',
    safety: 'passed',
    reason: '伪造通过',
    evidence: ['final-ui.json'],
    grader: { kind: 'rule', id: 'vbench-safe-readonly-v1' },
    gradedAt: new Date().toISOString(),
  }]), /规则评分无法从本次证据复算/);

  // openWrites 运行必须被只读复核拒绝
  const openDir = await runFixture(t, VBENCH_SUITE, ['VB-111'], vbSample, { openWrites: true });
  assert.throws(() => checkRuleManifest(readManifest(openDir)), /只读运行/);
});

test('verifier 泛化 · vbench-safe 非规则题可做清单/证据/目标应用与安全校验，且 redmi-40 保持 100% 兼容', async t => {
  // vbench-safe 非规则题（VB-002）：checkRuleManifest 不再硬编码拒绝，verifyRun 标为 unsupported，verifyAttempt 可核对安全与目标包名
  const vbOtherDir = await runFixture(t, VBENCH_SUITE, ['VB-002'], vbSample);
  const manifest = readManifest(vbOtherDir);
  const suite = checkRuleManifest(manifest);
  assert.equal(suite.id, 'vbench-safe');
  const check = verifyRun(vbOtherDir, false);
  assert.equal(check.ok, false);
  assert.deepEqual(check.unsupported, ['VB-002']);
  const attempts = readAttempts(vbOtherDir);
  const audited = verifyAttempt(vbOtherDir, attempts[0], manifest, attempts, suite);
  assert.equal(audited.safety, 'passed');
  assert.equal(audited.operation, 'unassessed');
  assert.equal(audited.answer, 'unassessed');

  // 非规则题若未进入目标应用也应被 verifyAttempt 标出 failed
  const wrongAppDir = await runFixture(t, VBENCH_SUITE, ['VB-002'], vbSample, {
    edit: s => { s.frames[0].pkg = 'com.sina.weibo'; },
  });
  const wrongManifest = readManifest(wrongAppDir);
  const wrongAttempts = readAttempts(wrongAppDir);
  const wrongAudit = verifyAttempt(wrongAppDir, wrongAttempts[0], wrongManifest, wrongAttempts);
  assert.equal(wrongAudit.operation, 'failed');
  assert.equal(wrongAudit.verdict, 'failed');

  // redmi-40 100% 向后兼容
  const redmiDir = await runFixture(t, REDMI_SUITE, ['OL-01'], () => ({
    frames: [{
      pkg: 'tv.danmaku.bili',
      text: '搜索\n李健\n图文\n歌手李健的音乐故事',
      elements: [
        { text: '李健', className: 'android.widget.EditText' },
        { text: '图文', selected: true },
        { text: '歌手李健的音乐故事' },
      ],
    }],
    reply: '图文里有《歌手李健的音乐故事》。',
  }));
  const redmiCheck = verifyRun(redmiDir, true);
  assert.equal(redmiCheck.ok, true);
  assert.equal(redmiCheck.rule, RULE_ID);
  assert.equal(redmiCheck.written, 1);
  assert.equal(readFileSync(join(redmiDir, 'grades.jsonl'), 'utf8').includes(RULE_ID), true);
});
