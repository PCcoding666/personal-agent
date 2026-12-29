import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { GuardCheckResult } from './guards.ts';

export interface VerifierCommentNode {
  url?: string; body?: string; author?: { login?: string } | null; authorAssociation?: string;
}
const TRUSTED_VERIFIER_ROLES = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const SELF_AGENT_RE = /^(?:author|self|me|pr-author)$/i;
export type VerifierVerdict = 'PASS' | 'PASS+NOTES' | 'FAIL' | null;
export interface PrNumstatEntry { file: string; additions: number; deletions: number }
export interface PrSizeGuardResult extends GuardCheckResult {
  prodAdditions: number; prodDeletions: number; prodChangedLines: number;
  prodModules: string[]; prodFiles: string[]; exempted: boolean;
}
export const MAX_PR_PROD_LINES = 600;
export const MAX_PR_PROD_MODULES = 3;
export const LARGE_PR_LABEL = 'large-pr-approved';

const NON_PROD_RE = /(?:^|\/)(?:test_[^/]+\.py|tests?|fixtures?|__snapshots__|snapshots?)(?:\/|$)|\.(?:md|html|snap|test\.[cm]?[jt]s|spec\.[cm]?[jt]s)$/i;
const TEST_FILE_RE = /^test\/.+\.(?:ts|js|mjs|cjs)$|^scripts\/(?:.*\/)?test_[^/]+\.py$/;
const FIX_PREFIX_RE = /^fix(?:\([^)]*\))?!?(?:[:\s]|$)/i;
const INTENTIONAL_RE = /(?:\/\/|\/\*|#)\s*intentional:/i;
const VERIFIER_MARKER_RE = /<!--\s*pa-non-author-verifier:v1\s+sha=([0-9a-fA-F]{40})\s+agent=([A-Za-z0-9_.:/@-]+)\s*-->/g;
const VERDICT_LINE_RE = /^\s*(?:[-*]\s*)?(?:\*\*)?Verdict(?:\*\*)?\s*:\s*(?:\*\*)?(PASS\+NOTES|PASS|FAIL)(?:\*\*)?\s*$/gm;
const FENCED_CODE_RE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[ \t]*$/gm;
const INLINE_CODE_RE = /`[^`\n]+`/g;
const PLACEHOLDER_RE = /^(?:todo|tbd|n\/a|none|待填(?:写|充)?|请填(?:写|充)?|暂无|略|\.{2,}|…+|_+|-+|<[^>]+>|\[[^\]]+\]|（(?:请|待)[^）]*）|\((?:please|todo)[^)]*\))$/i;
const REGEX_PREV_RE = /^[=(:,!&|?{}\[;+\-~*^%<>]$/;
const APPS = 'meituan|dianping|taobao|jd|jingdong|eleme|ele\\.me|gaode|amap|ctrip|xiaohongshu|douyin|bilibili|wechat|weixin|美团|大众点评|淘宝|京东|饿了么|高德|携程|小红书|抖音|哔哩哔哩|B站';
const PLAYBOOK_RULES: Array<[string, RegExp]> = [
  ['禁止写死点击步骤剧本', new RegExp(`(?:步骤|第)\\s*[1-9]\\s*(?:步)?[\\s：:.-]*(?:先|再|然后)?(?:打开|点击|点|进入|输入|搜索|滑动|选择)[^\\n]{0,24}(?:搜索框|按钮|输入框|标签|tab|页面|图标|首页|下单|加购|${APPS})`, 'i')],
  ['禁止写死 UI 点击箭头序列', /(?:点击|打开|进入)[^\n]{1,12}(?:->|→|=>)\s*(?:点击|打开|进入|输入|选择)[^\n]{1,12}(?:->|→|=>)/],
  ['禁止按具体 App 写死流程分支', new RegExp(`\\b(?:if|else\\s+if|switch)\\s*\\([^)\\n]{0,60}\\b(?:app|appName|targetApp|pkg|packageName)\\b[^)\\n]{0,20}(?:===?|!==?|\\.includes\\()\\s*['"\`](?:${APPS})['"\`]`, 'i')],
  ['禁止按具体 App 写死 case 分支', new RegExp(`\\bcase\\s+['"\`](?:${APPS})['"\`]\\s*:`, 'i')],
  ['禁止声明具体 App 剧本步骤表', /\b(?:appPlaybook|clickSequence|uiSteps|tapSteps|appSteps)\s*[:=]/i],
];

const toPosix = (p: string): string => p.split('\\').join('/');
const gitOut = (root: string, args: string[]): string =>
  execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const lineAt = (s: string, idx: number): number => s.slice(0, idx).split('\n').length;
const isSubstantive = (raw: string): boolean => { const c = raw.replace(/[*`_]/g, '').trim(); return c.length > 0 && !PLACEHOLDER_RE.test(c); };

function walkMatching(dir: string, exts: string[]): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', '.git', 'venv', '.claude', '.superpowers'].includes(e.name)) continue;
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkMatching(full, exts));
    else if (exts.some(x => e.name.endsWith(x))) out.push(full);
  }
  return out.sort();
}

export function isProductionCodeFile(relPath: string): boolean {
  const p = toPosix(relPath);
  return (p.startsWith('src/') || p.startsWith('scripts/')) && p !== 'package-lock.json' && !NON_PROD_RE.test(p);
}

export function topLevelProdModule(relPath: string): string {
  const parts = toPosix(relPath).split('/');
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}

export function readCiEventPullRequest(): { title?: string; labels?: string[] } | undefined {
  if (process.env.GITHUB_ACTIONS !== 'true') return undefined;
  const evPath = process.env.GITHUB_EVENT_PATH;
  if (!evPath || !existsSync(evPath)) return undefined;
  try {
    const pr = JSON.parse(readFileSync(evPath, 'utf8'))?.pull_request;
    if (!pr || typeof pr !== 'object') return undefined;
    return {
      title: typeof pr.title === 'string' ? pr.title : undefined,
      labels: Array.isArray(pr.labels) ? pr.labels.map((l: any) => (typeof l?.name === 'string' ? l.name : '')).filter(Boolean) : undefined,
    };
  } catch { return undefined; }
}

function parseAddedLines(diffText: string): Map<string, Set<number>> {
  const map = new Map<string, Set<number>>();
  let cur = ''; let ln = 0;
  for (const line of diffText.split('\n')) {
    if (line.startsWith('+++ b/')) { cur = toPosix(line.slice(6).trim()); continue; }
    if (line.startsWith('+++ /dev/null')) { cur = ''; continue; }
    const m = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (m && cur) { ln = Number(m[1]); continue; }
    if (!cur) continue;
    if (line.startsWith('+') && !line.startsWith('+++')) (map.get(cur) ?? map.set(cur, new Set()).get(cur)!).add(ln++);
    else if (!line.startsWith('-') && !line.startsWith('\\')) ln++;
  }
  return map;
}

function skipStrOrComment(code: string, i: number, allowRegex = false): number {
  const n = code.length; const c = code[i]; const nx = code[i + 1];
  if (c === '/' && nx === '/') { while (i < n && code[i] !== '\n') i++; return i; }
  if (c === '/' && nx === '*') { i += 2; while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++; return i + 2; }
  if (c === "'" || c === '"' || c === '`') {
    for (i++; i < n; i++) { if (code[i] === '\\') { i++; continue; } if (code[i] === c) return i + 1; }
    return i;
  }
  if (c === '/' && allowRegex) {
    for (let k = i + 1, cls = false; k < n && code[k] !== '\n'; k++) {
      if (code[k] === '\\') { k++; continue; }
      if (cls) { if (code[k] === ']') cls = false; continue; }
      if (code[k] === '[') { cls = true; continue; }
      if (code[k] === '/') { k++; while (k < n && /[a-z]/i.test(code[k])) k++; return k; }
    }
  }
  return -1;
}

function scanTsSilentCatches(rel: string, code: string, targetLines?: Set<number>): string[] {
  const out: string[] = [];
  for (let i = 0, prev = '', n = code.length; i < n;) {
    const skipped = skipStrOrComment(code, i, !prev || REGEX_PREV_RE.test(prev));
    if (skipped > i) { if ("'\"`/".includes(code[i])) prev = ')'; i = skipped; continue; }
    if (/[A-Za-z_$]/.test(code[i])) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(code[i])) i++;
      const word = code.slice(start, i);
      if (word === 'catch' && prev !== '.') {
        let j = i;
        while (j < n && /\s/.test(code[j])) j++;
        if (code[j] === '(') { for (let p = 1, q = ++j; q < n && p > 0; q++) { if (code[q] === '(') p++; else if (code[q] === ')') p--; j = q + 1; } while (j < n && /\s/.test(code[j])) j++; }
        if (code[j] === '{') {
          let depth = 1; let k = j + 1; let ip = '{';
          while (k < n && depth > 0) {
            const sk = skipStrOrComment(code, k, REGEX_PREV_RE.test(ip));
            if (sk > k) { k = sk; ip = ')'; continue; }
            if (code[k] === '{') depth++; else if (code[k] === '}') depth--;
            if (!/\s/.test(code[k])) ip = code[k];
            k++;
          }
          if (depth === 0) {
            const body = code.slice(j + 1, Math.max(j + 1, k - 1));
            const nl = code.indexOf('\n', k);
            const tail = code.slice(k, nl === -1 ? n : nl);
            const bare = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/[;\s]/g, '');
            if (!bare && !INTENTIONAL_RE.test(body) && !INTENTIONAL_RE.test(tail)) {
              const sLn = lineAt(code, start); const eLn = lineAt(code, k - 1);
              if (!targetLines || Array.from({ length: eLn - sLn + 1 }, (_, o) => sLn + o).some(l => targetLines.has(l))) {
                out.push(`${rel}:${sLn} 禁止新增静默吞错空 catch 块（请记录日志/返回或抛出错误，或显式注明 // intentional: <原因>）`);
              }
            }
          }
        }
      }
      prev = /^(?:return|throw|case|in|of|typeof|void|delete|new|else|do|yield|await)$/.test(word) ? '=' : 'a';
      continue;
    }
    if (!/\s/.test(code[i])) prev = code[i];
    i++;
  }
  return out;
}

function scanPySilentExcepts(rel: string, code: string, targetLines?: Set<number>): string[] {
  const out: string[] = []; const lines = code.split('\n');
  const bareSrc = '^(\\s*)except(?:\\s+(?:Exception|BaseException)(?:\\s+as\\s+\\w+)?)?\\s*:';
  const singleRe = new RegExp(bareSrc + '\\s*(?:pass|\\.\\.\\.)(?:\\s*(?:#.*)?)$');
  const hdrRe = new RegExp(bareSrc + '\\s*(?:#.*)?$');
  let tq: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (tq) { if (line.includes(tq)) tq = null; continue; }
    const nc = line.replace(/#.*$/, '');
    const tm = nc.match(/("""|''')/);
    if (tm) { if ((nc.split(tm[1]).length - 1) % 2 === 1) tq = tm[1]; if (!/^\s*except\b/.test(line)) continue; }
    if (singleRe.test(line)) {
      if (!INTENTIONAL_RE.test(line) && (!targetLines || targetLines.has(i + 1))) {
        out.push(`${rel}:${i + 1} 禁止新增裸 except: pass 静默吞错（请记录日志/精确捕获异常类型，或显式注明 # intentional: <原因>）`);
      }
      continue;
    }
    const hdr = line.match(hdrRe);
    if (!hdr) continue;
    const indent = hdr[1].length;
    const body: Array<{ num: number; text: string }> = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      if ((lines[j].match(/^(\s*)/)?.[1].length ?? 0) <= indent) break;
      body.push({ num: j + 1, text: lines[j] });
    }
    const stmts = body.filter(b => !b.text.trim().startsWith('#'));
    if (stmts.length === 1 && /^(?:pass|\.\.\.)(?:\s*#.*)?$/.test(stmts[0].text.trim())) {
      const ok = INTENTIONAL_RE.test(line) || body.some(b => INTENTIONAL_RE.test(b.text));
      if (!ok && (!targetLines || targetLines.has(i + 1) || body.some(b => targetLines.has(b.num)))) {
        out.push(`${rel}:${i + 1} 禁止新增裸 except: pass 静默吞错（请记录日志/精确捕获异常类型，或显式注明 # intentional: <原因>）`);
      }
    }
  }
  return out;
}

/** 禁静默吞错守卫：拦截相对基线新增的 TS/JS 空 catch 与 Python 裸 except: pass，不误伤存量代码。 */
export function checkNoSilentCatch(root: string, opts: { baseRef?: string; headRef?: string; scanAll?: boolean } = {}): GuardCheckResult {
  const details: string[] = [];
  const check = (rel: string, content: string, lines?: Set<number>) => {
    if (!isProductionCodeFile(rel)) return;
    if (/\.(?:ts|js|mjs|cjs)$/.test(rel)) details.push(...scanTsSilentCatches(rel, content, lines));
    else if (rel.endsWith('.py')) details.push(...scanPySilentExcepts(rel, content, lines));
  };
  if (opts.scanAll) {
    for (const f of [...walkMatching(join(root, 'src'), ['.ts', '.js', '.mjs', '.cjs']), ...walkMatching(join(root, 'scripts'), ['.py'])]) {
      check(toPosix(relative(root, f)), readFileSync(f, 'utf8'));
    }
    return { name: 'no-silent-catch', ok: details.length === 0, details: details.length ? details : ['全量扫描无静默吞错'] };
  }
  let baseRef = opts.baseRef;
  if (!baseRef) {
    for (const c of ['origin/main', 'main']) {
      try { gitOut(root, ['rev-parse', '--verify', `${c}^{commit}`]); baseRef = c; break; } catch { continue; }
    }
  }
  if (!baseRef) return checkNoSilentCatch(root, { scanAll: true });
  let diffText: string;
  try {
    const baseline = gitOut(root, ['merge-base', baseRef, opts.headRef ?? 'HEAD']).trim();
    diffText = gitOut(root, opts.headRef
      ? ['diff', '-U0', '--no-renames', baseline, opts.headRef, '--', 'src', 'scripts']
      : ['diff', '-U0', '--no-renames', baseline, '--', 'src', 'scripts']);
  } catch (e) {
    return { name: 'no-silent-catch', ok: false, details: [`无法获取相对 ${baseRef} 的代码变更：${(e as Error).message}`] };
  }
  if (!opts.headRef) {
    try {
      for (const rel of gitOut(root, ['ls-files', '--others', '--exclude-standard', '--', 'src', 'scripts']).split('\n').map(s => s.trim()).filter(Boolean)) {
        const abs = join(root, rel);
        if (isProductionCodeFile(rel) && existsSync(abs)) check(rel, readFileSync(abs, 'utf8'));
      }
    } catch { return { name: 'no-silent-catch', ok: false, details: ['无法枚举未跟踪文件以检查静默吞错'] }; }
  }
  for (const [rel, lines] of parseAddedLines(diffText).entries()) {
    if (!isProductionCodeFile(rel) || lines.size === 0) continue;
    try { check(rel, opts.headRef ? gitOut(root, ['show', `${opts.headRef}:${rel}`]) : readFileSync(join(root, rel), 'utf8'), lines); } catch { continue; }
  }
  return { name: 'no-silent-catch', ok: details.length === 0, details: details.length ? details : [`已检查相对 ${baseRef} 的新增生产代码，零新增静默吞错`] };
}

/** 禁写死具体 App 业务剧本守卫：保护 src/router 与规划 Prompt 自由度，不误伤 phone-health 与 live-fast-route。 */
export function checkNoHardcodedAppPlaybook(root: string): GuardCheckResult {
  const details: string[] = [];
  const targets = walkMatching(join(root, 'src'), ['.ts']).filter(f => {
    const rel = toPosix(relative(root, f));
    if (rel === 'src/mobile/phone-health.ts' || rel === 'src/web/live-fast-route.ts' || rel.startsWith('src/verify/')) return false;
    return rel.startsWith('src/router/') || rel === 'src/plugins/workers/orchestrate.ts' || /(?:prompt|planner)/i.test(rel);
  });
  for (const file of targets) {
    const rel = toPosix(relative(root, file));
    readFileSync(file, 'utf8').split('\n').forEach((line, idx) => {
      const t = line.trim();
      if (t.startsWith('//') || t.startsWith('*')) return;
      for (const [label, re] of PLAYBOOK_RULES) {
        if (re.test(line)) { details.push(`${rel}:${idx + 1} ${label}（请保持 Planning Agent 通用规划自由）`); break; }
      }
    });
  }
  return { name: 'no-hardcoded-app-playbook', ok: details.length === 0, details: details.length ? details : [`已检查 ${targets.length} 个路由/规划文件，零写死具体 App 剧本块`] };
}

/** 修复必带回归测试守卫：PR 标题或提交前缀为 fix 且改动生产代码时，必须包含至少 1 个测试文件改动。 */
export function checkFixRegressionTestGuard(
  root: string,
  opts: { baseRef?: string; headRef?: string; prTitle?: string; changedFiles?: string[]; existingChangedFiles?: string[]; commitSubjects?: string[] } = {},
): GuardCheckResult {
  let changed = opts.changedFiles; let existing = opts.existingChangedFiles; let subjects = opts.commitSubjects;
  const prTitle = opts.prTitle ?? readCiEventPullRequest()?.title;
  if (!changed || !subjects) {
    const baseRef = opts.baseRef ?? 'origin/main'; const head = opts.headRef ?? 'HEAD';
    try {
      const baseline = gitOut(root, ['merge-base', baseRef, head]).trim();
      if (!changed) {
        const tokens = gitOut(root, ['diff', '--no-renames', '--name-status', '-z', baseline, head]).split('\0');
        changed = []; existing = [];
        for (let i = 0; i + 1 < tokens.length; i += 2) {
          const st = tokens[i]; const file = tokens[i + 1];
          if (!st || !file) continue;
          changed.push(file);
          if (!st.startsWith('D')) existing.push(file);
        }
      }
      subjects ??= gitOut(root, ['log', '--format=%s', `${baseline}..${head}`]).split('\n').map(s => s.trim()).filter(Boolean);
    } catch (e) {
      return { name: 'fix-regression-test', ok: false, details: [`无法读取提交与变更文件列表：${(e as Error).message}`] };
    }
  }
  const isFix = Boolean(prTitle && FIX_PREFIX_RE.test(prTitle.trim())) || (subjects ?? []).some(s => FIX_PREFIX_RE.test(s.trim()));
  const prod = changed.filter(isProductionCodeFile);
  if (!isFix || prod.length === 0) return { name: 'fix-regression-test', ok: true, details: ['非生产代码 fix 改动，跳过回归测试强制校验'] };
  const tests = (existing ?? changed).filter(f => TEST_FILE_RE.test(toPosix(f)));
  return tests.length
    ? { name: 'fix-regression-test', ok: true, details: [`fix 改动已附带 ${tests.length} 个有效新增/修改回归测试文件`] }
    : { name: 'fix-regression-test', ok: false, details: [`检测到 fix 类改动修改了生产代码（${prod.slice(0, 3).join(', ')}${prod.length > 3 ? ' 等' : ''}），但未包含任何新增或修改的 test/ 或 test_*.py 回归测试改动（删除已有测试不计入）`] };
}

/** PR 正文契约校验：必须含非空红线对照条目（已验/未验）与完整 3 句验真说明，拒绝未填写模板占位符。 */
export function validatePrBodyContract(body: string | null | undefined): string[] {
  const cleaned = (body ?? '').replace(/<!--[\s\S]*?-->/g, '').trim();
  if (!cleaned) return ['PR 正文不能为空，须包含红线对照打勾条目与固定 3 句验真说明'];
  const errors: string[] = [];
  const hasRedline = cleaned.split('\n').some(l =>
    /^\s*[-*]\s*(?:\[[ xX]\]\s*)?.*红线.*(?:已验|未验)/.test(l)
    && isSubstantive(l.replace(/^\s*[-*]\s*(?:\[[ xX]\]\s*)?/, ''))
    && !/(?:待填写|请填写|\bTODO\b|\bTBD\b)/i.test(l),
  );
  if (!hasRedline) errors.push('PR 正文缺少有效的红线对照条目（须标明涉及红线编号及「已验 / 未验」，不可留占位符）');
  const checks: Array<[string, RegExp]> = [
    ['第 1 句验真说明（碰了哪些真外部依赖）', /(?:①|1\.)[ \t]*(?:\*\*)?[^\n]*(?:碰了哪些真外部依赖|真外部依赖)[^\n：:]*[：:][ \t]*([^\n]+)/],
    ['第 2 句验真说明（哪些关键外部环节仍用假数据/Mock）', /(?:②|2\.)[ \t]*(?:\*\*)?[^\n]*(?:假数据|Mock)[^\n：:]*[：:][ \t]*([^\n]+)/i],
    ['第 3 句验真说明（因这些 Mock 最可能在哪 1～2 处踩坑）', /(?:③|3\.)[ \t]*(?:\*\*)?[^\n]*(?:踩坑|风险)[^\n：:]*[：:][ \t]*([^\n]+)/],
  ];
  for (const [label, re] of checks) { const m = cleaned.match(re); if (!m || !isSubstantive(m[1])) errors.push(`PR 正文缺少或未填写${label}`); }
  return errors;
}

/** 解析 PR 评论中的独立非作者验收签章：鉴权受信任仓库角色与作者独立性，以目标 HEAD SHA 最新一条有效评论为准。 */
export function evaluateVerifierComments(
  comments: VerifierCommentNode[],
  targetSha: string,
  opts: { prAuthor?: string | null; requireDistinctAuthor?: boolean } = {},
): { verdict: VerifierVerdict; agent: string | null; commentUrl: string | null; hasStaleOnly: boolean; invalidReason?: string } {
  const target = targetSha.toLowerCase();
  const prLogin = opts.prAuthor?.trim().toLowerCase() ?? '';
  let latest: { verdict: VerifierVerdict; agent: string | null; commentUrl: string | null; invalidReason?: string } | null = null;
  let sawOtherSha = false;
  for (const c of comments) {
    const stripped = (typeof c.body === 'string' ? c.body : '').replace(FENCED_CODE_RE, '').replace(INLINE_CODE_RE, '');
    const markers = [...stripped.matchAll(VERIFIER_MARKER_RE)];
    if (!markers.length) continue;
    const matching = markers.filter(m => m[1].toLowerCase() === target);
    if (!matching.length) { sawOtherSha = true; continue; }
    const url = typeof c.url === 'string' && c.url.trim() ? c.url.trim() : null;
    const agent = matching[0][2];
    const assoc = typeof c.authorAssociation === 'string' ? c.authorAssociation.toUpperCase() : '';
    const login = typeof c.author?.login === 'string' ? c.author.login.trim().toLowerCase() : '';
    if (!login || !TRUSTED_VERIFIER_ROLES.has(assoc)) { latest = { verdict: 'FAIL', agent, commentUrl: url, invalidReason: `评论者（${login || '未知'} / ${assoc || 'NONE'}）无受信任仓库验收权限` }; continue; }
    if (SELF_AGENT_RE.test(agent) || (prLogin && login === prLogin && (opts.requireDistinctAuthor || assoc !== 'OWNER'))) { latest = { verdict: 'FAIL', agent, commentUrl: url, invalidReason: `签章评论者（${login} / agent=${agent}）未满足非作者独立性要求` }; continue; }
    if (markers.length > 1 && (matching.length !== markers.length || new Set(matching.map(m => m[2])).size > 1)) { latest = { verdict: 'FAIL', agent, commentUrl: url, invalidReason: '同一验收评论包含冲突的多条签章注释' }; continue; }
    const verdicts = [...stripped.replace(/<!--[\s\S]*?-->/g, '').matchAll(VERDICT_LINE_RE)].map(m => m[1] as 'PASS' | 'PASS+NOTES' | 'FAIL');
    if (!verdicts.length) latest = { verdict: null, agent, commentUrl: url, invalidReason: '找到针对当前 HEAD 的签章注释，但缺少独立的 Verdict: PASS 或 PASS+NOTES 结论行' };
    else if (verdicts.includes('FAIL') || new Set(verdicts).size > 1) latest = { verdict: 'FAIL', agent, commentUrl: url, invalidReason: verdicts.includes('FAIL') ? '独立非作者验收官最新结论为 Verdict: FAIL' : '同一验收评论包含互相冲突的多条 Verdict 结论' };
    else latest = { verdict: verdicts[0], agent, commentUrl: url };
  }
  return latest ? { ...latest, hasStaleOnly: false } : { verdict: null, agent: null, commentUrl: null, hasStaleOnly: sawOtherSha };
}

/** PR 体积与爆炸半径守卫：纯生产代码 <=600 行且顶层模块 <=3 个，仅凭审计标签 large-pr-approved 豁免。 */
export function checkPrSizeGuard(
  root: string,
  opts: { baseRef?: string; headRef?: string; labels?: string[]; numstatEntries?: PrNumstatEntry[] } = {},
): PrSizeGuardResult {
  let entries = opts.numstatEntries;
  if (!entries) {
    const baseRef = opts.baseRef ?? 'origin/main'; const head = opts.headRef ?? 'HEAD';
    try {
      const baseline = gitOut(root, ['merge-base', baseRef, head]).trim();
      entries = gitOut(root, ['diff', '--numstat', '--no-renames', baseline, head]).split('\n').filter(Boolean).map(line => {
        const [a, d, ...rest] = line.split('\t');
        return { file: toPosix(rest.join('\t').trim()), additions: a === '-' ? 0 : Number(a) || 0, deletions: d === '-' ? 0 : Number(d) || 0 };
      });
    } catch (e) {
      return { name: 'pr-size-guard', ok: false, details: [`无法统计相对 ${baseRef} 的生产代码变更体积：${(e as Error).message}`], prodAdditions: 0, prodDeletions: 0, prodChangedLines: 0, prodModules: [], prodFiles: [], exempted: false };
    }
  }
  const prod = entries.filter(e => isProductionCodeFile(e.file));
  const prodAdditions = prod.reduce((s, e) => s + e.additions, 0);
  const prodDeletions = prod.reduce((s, e) => s + e.deletions, 0);
  const prodChangedLines = prodAdditions + prodDeletions;
  const prodFiles = prod.map(e => e.file).sort();
  const prodModules = [...new Set(prodFiles.map(topLevelProdModule))].sort();
  const overLines = prodChangedLines > MAX_PR_PROD_LINES; const overMods = prodModules.length > MAX_PR_PROD_MODULES;
  const labels = opts.labels ?? readCiEventPullRequest()?.labels ?? [];
  const baseRes = { name: 'pr-size-guard', prodAdditions, prodDeletions, prodChangedLines, prodModules, prodFiles };
  if ((overLines || overMods) && labels.includes(LARGE_PR_LABEL)) {
    return { ...baseRes, ok: true, exempted: true, details: [`已检测到 ${LARGE_PR_LABEL} 豁免标签，放行生产代码 ${prodChangedLines} 行、${prodModules.length} 个顶层模块`] };
  }
  const errors: string[] = [];
  if (overLines) errors.push(`生产代码改动 ${prodChangedLines} 行（+${prodAdditions}/-${prodDeletions}）超过单 PR 上限 ${MAX_PR_PROD_LINES} 行；请拆成窄 PR 栈或经审批加 ${LARGE_PR_LABEL} 标签`);
  if (overMods) errors.push(`生产代码涉及 ${prodModules.length} 个顶层模块（${prodModules.join(', ')}）超过单 PR 上限 ${MAX_PR_PROD_MODULES} 个；请拆成窄 PR 栈或经审批加 ${LARGE_PR_LABEL} 标签`);
  return { ...baseRes, ok: errors.length === 0, exempted: false, details: errors.length ? errors : [`生产代码改动 ${prodChangedLines}/${MAX_PR_PROD_LINES} 行（+${prodAdditions}/-${prodDeletions}）、${prodModules.length}/${MAX_PR_PROD_MODULES} 个顶层模块（${prodModules.join(', ') || '无'}）`] };
}
