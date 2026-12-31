import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { scanRegexEnd, stripCodePreserveLines, walkFiles, type GuardCheckResult } from './guards.ts';

export type VerifierVerdict = 'PASS' | 'PASS+NOTES' | 'FAIL' | null;
export interface VerifierCommentNode { id?: string; url?: string; body?: string; author?: { login?: string } | null; authorAssociation?: string }
export interface PrNumstatEntry { file: string; additions: number; deletions: number }
export interface PrSizeGuardResult extends GuardCheckResult {
  prodAdditions: number; prodDeletions: number; prodChangedLines: number;
  prodModules: string[]; prodFiles: string[]; changedFiles: string[]; exempted: boolean;
}
export const MAX_PR_PROD_LINES = 600;
export const MAX_PR_PROD_MODULES = 3;
export const LARGE_PR_LABEL = 'large-pr-approved';
export const MAX_REPO_SILENT_CATCHES = 159;

const TRUSTED_VERIFIER_ROLES = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);
const SELF_AGENT_RE = /^(?:author|self|me|pr-author)$/i;
const NON_PROD_RE = /(?:^|\/)(?:package-lock\.json|test_[^/]+\.py|tests?|fixtures?|__snapshots__|snapshots?)(?:\/|$)|\.(?:md|html|snap|test\.[cm]?[jt]s|spec\.[cm]?[jt]s)$/i;
const TEST_FILE_RE = /^test\/.+\.(?:test|spec)\.(?:ts|js|mjs|cjs)$|^scripts\/(?:.*\/)?test_[^/]+\.py$/;
const FIX_PREFIX_RE = /^fix(?:\([^)]*\))?!?(?:[:\s]|$)/i;
const INTENTIONAL_RE = /(?:\/\/|\/\*|#)\s*intentional:/i;
const INTENTIONAL_DETAIL_RE = /(?:\/\/|\/\*|#)\s*intentional:\s*([^\n*]+)/i;
const TRIVIAL_INTENTIONAL_RE = /^(?:ignore|ignored|noop|no-op|none|ok|pass|todo|tbd|fixme|skip|silent|吞错|忽略|暂无|略|n\/a|-+|\.+)$/i;
const MARKER_LINE_RE = /^<!-- pa-non-author-verifier:v1 sha=([0-9a-f]{40}) agent=([A-Za-z0-9._-]+) -->$/;
const VERDICT_LINE_RE = /^Verdict: (PASS\+NOTES|PASS|FAIL)$/;
const PLACEHOLDER_RE = /^(?:todo|tbd|n\/a|none|填写|待填(?:写|充)?|请填(?:写|充)?|待补充|暂无|略|\.{2,}|…+|_+|-+|<[^>]+>|\[[^\]]+\]|（[^）]*(?:填写|待填|请填|补充|示例|todo|tbd)[^）]*）|\([^)]*(?:fill|todo|tbd|placeholder|填写|待填|请填)[^)]*\))$/i;
const REGEX_PREV_RE = /^[=(:,!&|?{}\[;+\-~*^%<>]$/;
const APPS = 'meituan|dianping|taobao|jd|jingdong|eleme|ele\\.me|gaode|amap|ctrip|xiaohongshu|douyin|bilibili|wechat|weixin|美团|大众点评|淘宝|京东|饿了么|高德|携程|小红书|抖音|哔哩哔哩|B站';
const PLAYBOOK_RULES: Array<[string, RegExp]> = [
  ['禁止按具体 App 写死流程分支', new RegExp(`\\b(?:if|else\\s+if|switch)\\s*\\([^)]{0,80}\\b(?:app|appName|targetApp|pkg|packageName)\\b[^)]{0,30}(?:===?|!==?|\\.includes\\()\\s*['"\`](?:${APPS})['"\`]`, 'i')],
  ['禁止按具体 App 写死 case 分支', new RegExp(`\\bcase\\s+['"\`](?:${APPS})['"\`]\\s*:`, 'i')],
  ['禁止声明具体 App 剧本步骤表', /\b(?:appPlaybook|clickSequence|uiSteps|tapSteps|appSteps)\s*[:=]/i],
  ['禁止针对具体 App 写死点击步骤剧本', new RegExp(`(?:${APPS})[^。；;|'"\`]{0,20}(?:先|再|然后)?(?:打开|点击|点(?!评)|进入|输入|滑动|选择)[^。；;|'"\`]{0,20}(?:搜索框|按钮|输入框|标签|首页|图标|下单|加购|店名)|(?:步骤|第)\\s*[1-9]\\s*(?:步)?[\\s：:.-]*(?:先|再|然后)?(?:打开|点击|点(?!评)|进入|输入|搜索|滑动|选择)[^。；;|'"\`]{0,24}(?:${APPS})`, 'i')],
  ['禁止写死 UI 点击箭头序列', /(?:点击|打开|进入)[^\n]{1,12}(?:->|→|=>)\s*(?:点击|打开|进入|输入|选择)[^\n]{1,12}(?:->|→|=>)/],
];

const toPosix = (p: string): string => p.split('\\').join('/');
const gitOut = (root: string, args: string[]): string =>
  execFileSync('git', ['-c', 'core.quotepath=false', ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const lineAt = (s: string, idx: number): number => s.slice(0, idx).split('\n').length;
const isSubstantive = (raw: string): boolean => {
  const c = raw.replace(/[*`_]/g, '').trim();
  return c.length > 0 && !PLACEHOLDER_RE.test(c) && /[\p{L}\p{N}]/u.test(c);
};

export function isProductionCodeFile(relPath: string): boolean {
  const p = toPosix(relPath);
  return (p.startsWith('src/') || p.startsWith('scripts/')) && !NON_PROD_RE.test(p);
}
export function topLevelProdModule(relPath: string): string {
  const parts = toPosix(relPath).split('/');
  return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : parts[0];
}
export function hasSubstantiveIntentionalReason(text: string): boolean {
  const m = text.match(INTENTIONAL_DETAIL_RE);
  if (!m) return false;
  const reason = m[1].replace(/\*\/\s*$/, '').trim();
  return reason.length >= 6 && /[\p{L}\p{N}]/u.test(reason) && !TRIVIAL_INTENTIONAL_RE.test(reason);
}

export function readCiEventPullRequest(): { number?: number; title?: string; body?: string; labels?: string[]; headSha?: string; author?: string } | undefined {
  if (process.env.GITHUB_ACTIONS !== 'true' || !process.env.GITHUB_EVENT_PATH || !existsSync(process.env.GITHUB_EVENT_PATH)) return undefined;
  try {
    const pr = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'))?.pull_request;
    if (!pr || typeof pr !== 'object') return undefined;
    return {
      number: typeof pr.number === 'number' && Number.isInteger(pr.number) ? pr.number : undefined,
      title: typeof pr.title === 'string' ? pr.title : undefined,
      body: typeof pr.body === 'string' ? pr.body : undefined,
      labels: Array.isArray(pr.labels) ? pr.labels.map((l: { name?: unknown }) => (typeof l?.name === 'string' ? l.name : '')).filter(Boolean) : undefined,
      headSha: typeof pr.head?.sha === 'string' ? pr.head.sha : undefined,
      author: typeof pr.user?.login === 'string' ? pr.user.login : undefined,
    };
  } catch { return undefined; }
}

function diffNameStatus(root: string, baseline: string, headRef?: string, paths: string[] = []): Array<{ status: string; file: string }> {
  const args = ['diff', '--no-renames', '--name-status', '-z', baseline, ...(headRef ? [headRef] : []), ...(paths.length ? ['--', ...paths] : [])];
  const raw = gitOut(root, args);
  const tokens = raw ? raw.split('\0').filter((_, idx, arr) => idx < arr.length - 1 || arr[idx] !== '') : [];
  if (tokens.length % 2 !== 0) throw new Error('无法解析 git diff --name-status 输出');
  const out: Array<{ status: string; file: string }> = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) out.push({ status: tokens[i], file: toPosix(tokens[i + 1]) });
  return out;
}

function skipStrOrComment(code: string, i: number, allowRegex = false): number {
  const n = code.length; const c = code[i]; const nx = code[i + 1];
  if (c === '/' && nx === '/') { while (i < n && code[i] !== '\n') i++; return i; }
  if (c === '/' && nx === '*') { i += 2; while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++; return i + 2; }
  if (c === "'" || c === '"' || c === '`') {
    for (i++; i < n; i++) { if (code[i] === '\\') { i++; continue; } if (code[i] === c) return i + 1; }
    return i;
  }
  if (c === '/' && allowRegex) return scanRegexEnd(code, i);
  return -1;
}

function skipWsAndComments(code: string, i: number): number {
  for (const n = code.length; i < n;) {
    if (/\s/.test(code[i])) { i++; continue; }
    if (code[i] === '/' && (code[i + 1] === '/' || code[i + 1] === '*')) { i = skipStrOrComment(code, i); continue; }
    break;
  }
  return i;
}

type SilentHit = { fp: string; msg: string };

function scanTsSilentCatches(rel: string, code: string, strictIntentional = false): SilentHit[] {
  const out: SilentHit[] = [];
  for (let i = 0, prev = '', n = code.length; i < n;) {
    const skipped = skipStrOrComment(code, i, !prev || REGEX_PREV_RE.test(prev));
    if (skipped > i) { if ("'\"`/".includes(code[i])) prev = ')'; i = skipped; continue; }
    if (/[A-Za-z_$]/.test(code[i])) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(code[i])) i++;
      const word = code.slice(start, i);
      if (word === 'catch' && prev !== '.') {
        let j = skipWsAndComments(code, i);
        if (code[j] === '(') {
          for (let p = 1, q = ++j; q < n && p > 0; q++) {
            const sk = skipStrOrComment(code, q); if (sk > q) { q = sk - 1; continue; }
            if (code[q] === '(') p++; else if (code[q] === ')') p--;
            j = q + 1;
          }
          j = skipWsAndComments(code, j);
        }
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
            const nl = code.indexOf('\n', k); const tail = code.slice(k, nl === -1 ? n : nl);
            const bare = body.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/[;\s]/g, '');
            const hasMarker = INTENTIONAL_RE.test(body) || INTENTIONAL_RE.test(tail);
            const validMarker = hasMarker && (!strictIntentional || hasSubstantiveIntentionalReason(body) || hasSubstantiveIntentionalReason(tail));
            if (!bare && !validMarker) {
              const sLn = lineAt(code, start);
              const msg = hasMarker && strictIntentional
                ? `${rel}:${sLn} 禁止用空白或敷衍的 intentional 注释充当吞错免责借口（请处理/记录错误，或写明 >=6 字的具体良性异常原因）`
                : `${rel}:${sLn} 禁止新增静默吞错空 catch 块（请记录日志/返回或抛出错误，或显式注明 // intentional: <具体良性原因>）`;
              out.push({ fp: code.slice(start, k).replace(/\s+/g, ' ').trim(), msg });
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

function scanPySilentExcepts(rel: string, code: string, strictIntentional = false): SilentHit[] {
  const out: SilentHit[] = []; const lines = code.split('\n');
  const bareSrc = '^(\\s*)except(?:\\s+(?:Exception|BaseException)(?:\\s+as\\s+\\w+)?)?\\s*:';
  const singleRe = new RegExp(bareSrc + '\\s*(?:pass|\\.\\.\\.)(?:\\s*(?:#.*)?)$');
  const hdrRe = new RegExp(bareSrc + '\\s*(?:#.*)?$');
  let tq: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (tq) { if (line.includes(tq)) tq = null; continue; }
    const nc = line.replace(/#.*$/, ''); const tm = nc.match(/("""|''')/);
    if (tm) { if ((nc.split(tm[1]).length - 1) % 2 === 1) tq = tm[1]; if (!/^\s*except\b/.test(line)) continue; }
    if (singleRe.test(line)) {
      const hasMarker = INTENTIONAL_RE.test(line);
      if (!hasMarker || (strictIntentional && !hasSubstantiveIntentionalReason(line))) {
        const msg = hasMarker && strictIntentional
          ? `${rel}:${i + 1} 禁止用空白或敷衍的 intentional 注释充当吞错免责借口（请处理/记录错误，或写明 >=6 字的具体良性异常原因）`
          : `${rel}:${i + 1} 禁止新增裸 except: pass 静默吞错（请记录日志/精确捕获异常类型，或显式注明 # intentional: <具体良性原因>）`;
        out.push({ fp: line.replace(/\s+/g, ' ').trim(), msg });
      }
      continue;
    }
    const hdr = line.match(hdrRe);
    if (!hdr) continue;
    const indent = hdr[1].length; const body: Array<{ num: number; text: string }> = [];
    for (let j = i + 1; j < lines.length; j++) {
      if (!lines[j].trim()) continue;
      if ((lines[j].match(/^(\s*)/)?.[1].length ?? 0) <= indent) break;
      body.push({ num: j + 1, text: lines[j] });
    }
    const stmts = body.filter(b => !b.text.trim().startsWith('#'));
    if (stmts.length === 1 && /^(?:pass|\.\.\.)(?:\s*#.*)?$/.test(stmts[0].text.trim())) {
      const hasMarker = INTENTIONAL_RE.test(line) || body.some(b => INTENTIONAL_RE.test(b.text));
      const validMarker = hasMarker && (!strictIntentional || hasSubstantiveIntentionalReason(line) || body.some(b => hasSubstantiveIntentionalReason(b.text)));
      if (!validMarker) {
        const msg = hasMarker && strictIntentional
          ? `${rel}:${i + 1} 禁止用空白或敷衍的 intentional 注释充当吞错免责借口（请处理/记录错误，或写明 >=6 字的具体良性异常原因）`
          : `${rel}:${i + 1} 禁止新增裸 except: pass 静默吞错（请记录日志/精确捕获异常类型，或显式注明 # intentional: <具体良性原因>）`;
        out.push({ fp: `${line.trim()} ${stmts[0].text.trim()}`.replace(/\s+/g, ' '), msg });
      }
    }
  }
  return out;
}

const scanFileSilent = (rel: string, content: string, strictIntentional = false): SilentHit[] =>
  /\.(?:ts|js|mjs|cjs)$/.test(rel) ? scanTsSilentCatches(rel, content, strictIntentional) : rel.endsWith('.py') ? scanPySilentExcepts(rel, content, strictIntentional) : [];

/** 禁静默吞错守卫：对比 base 与目标提交中变更文件的空 catch 集合，拦截新增与删日志变空，零误伤存量。 */
export function checkNoSilentCatch(root: string, opts: { baseRef?: string; headRef?: string; scanAll?: boolean } = {}): GuardCheckResult {
  const details: string[] = [];
  if (opts.scanAll) {
    for (const f of [...walkFiles(join(root, 'src'), ['.ts', '.js', '.mjs', '.cjs']), ...walkFiles(join(root, 'scripts'), ['.py'])]) {
      const rel = toPosix(relative(root, f));
      if (isProductionCodeFile(rel)) details.push(...scanFileSilent(rel, readFileSync(f, 'utf8')).map(h => h.msg));
    }
    return { name: 'no-silent-catch', ok: details.length === 0, details: details.length ? details : ['全量扫描无静默吞错'] };
  }
  let baseRef = opts.baseRef;
  if (!baseRef) for (const c of ['origin/main', 'main']) { try { gitOut(root, ['rev-parse', '--verify', `${c}^{commit}`]); baseRef = c; break; } catch { continue; } }
  if (!baseRef) return checkNoSilentCatch(root, { scanAll: true });
  let baseline: string; let entries: Array<{ status: string; file: string }>;
  try { baseline = gitOut(root, ['merge-base', baseRef, opts.headRef ?? 'HEAD']).trim(); entries = diffNameStatus(root, baseline, opts.headRef, ['src', 'scripts']); }
  catch (e) { return { name: 'no-silent-catch', ok: false, details: [`无法获取相对 ${baseRef} 的代码变更：${(e as Error).message}`] }; }
  if (!opts.headRef) {
    try {
      for (const rel of gitOut(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', 'src', 'scripts']).split('\0').filter(Boolean)) {
        const p = toPosix(rel); const abs = join(root, p);
        if (isProductionCodeFile(p) && existsSync(abs)) details.push(...scanFileSilent(p, readFileSync(abs, 'utf8'), true).map(h => h.msg));
      }
    } catch { return { name: 'no-silent-catch', ok: false, details: ['无法枚举未跟踪文件以检查静默吞错'] }; }
  }
  for (const { status, file: rel } of entries) {
    if (status.startsWith('D') || !isProductionCodeFile(rel)) continue;
    let headText: string;
    try { headText = opts.headRef ? gitOut(root, ['show', `${opts.headRef}:${rel}`]) : readFileSync(join(root, rel), 'utf8'); }
    catch (e) { return { name: 'no-silent-catch', ok: false, details: [`无法读取变更文件 ${rel}：${(e as Error).message}`] }; }
    const headHits = scanFileSilent(rel, headText, true);
    if (!headHits.length) continue;
    const baseCounts = new Map<string, number>();
    if (!status.startsWith('A')) {
      try { for (const bh of scanFileSilent(rel, gitOut(root, ['show', `${baseline}:${rel}`]), false)) baseCounts.set(bh.fp, (baseCounts.get(bh.fp) ?? 0) + 1); }
      catch (e) { return { name: 'no-silent-catch', ok: false, details: [`无法读取基线文件 ${rel}：${(e as Error).message}`] }; }
    }
    for (const hh of headHits) { const n = baseCounts.get(hh.fp) ?? 0; if (n > 0) baseCounts.set(hh.fp, n - 1); else details.push(hh.msg); }
  }
  return { name: 'no-silent-catch', ok: details.length === 0, details: details.length ? details : [`已检查相对 ${baseRef} 的变更生产代码，零新增静默吞错`] };
}

/** 存量静默吞错封顶棘轮：全仓生产代码总数只许减不许增。 */
export function checkSilentCatchCeiling(root: string, maxAllowed = MAX_REPO_SILENT_CATCHES): GuardCheckResult {
  const res = checkNoSilentCatch(root, { scanAll: true });
  const count = res.ok ? 0 : res.details.length;
  return count > maxAllowed
    ? { name: 'silent-catch-ceiling', ok: false, details: [`全仓生产代码存量静默吞错总数 ${count} 超过封顶棘轮上限 ${maxAllowed}（只减不增）；请修复新增或存量空 catch / 裸 except: pass`] }
    : { name: 'silent-catch-ceiling', ok: true, details: [`全仓生产代码存量静默吞错 ${count}/${maxAllowed}（棘轮上限只减不增）`] };
}

type TsToken = { text: string; pos: number; line: number };
const MULTI_OPS = ['===', '!==', '...', '=>', '?.', '==', '!=', '<=', '>=', '&&', '||', '??', '**', '+=', '-=', '*=', '/=', '|=', '&='];
const NON_TYPE_PREV = new Set(['const', 'let', 'var', 'function', 'class', 'interface', 'enum', 'namespace', 'import', 'export', 'new', 'typeof', 'delete', 'void', 'throw', 'return', 'case', 'in', 'of', 'await', 'yield']);
const TYPE_LEAD_PREV = new Set(['readonly', 'keyof', 'satisfies', 'is', 'extends', 'infer']);
const TYPE_ANGLE_KW = new Set(['readonly', 'keyof', 'typeof', 'extends', 'infer', 'in', 'is', 'unique', 'asserts']);
const VALUE_ANGLE_OPS = new Set(['&&', '||', '==', '!=', '===', '!==', '+', '-', '*', '/', '<=', '>=', 'return', 'if', 'for', 'while']);
const STMT_VALUE_KW = new Set(['const', 'let', 'var', 'return', 'if', 'while', 'for', 'switch', 'throw', 'new', 'delete', 'await', 'yield', 'case', 'do', 'try', 'catch', 'finally']);
const TYPE_CTX_KW = new Set(['readonly', 'keyof', 'typeof', 'infer', 'unique', 'asserts', 'is', 'extends', 'in', 'out', 'override', 'public', 'private', 'protected', 'abstract', 'static']);
const ANGLE_PREV_OK = new Set(['new', 'function', '(', ':', '=', 'export', 'default', 'async', ',', '|', '&', '[', '>', ')', ']', 'extends', 'implements', '=>']);
const MATCH_OPEN: Record<string, string> = { ')': '(', ']': '[', '}': '{', '>': '<' };

function tokenizeTsSkeleton(skeleton: string): TsToken[] {
  const toks: TsToken[] = [];
  for (let i = 0, line = 1, n = skeleton.length; i < n;) {
    const ch = skeleton[i];
    if (ch === '\n') { line++; i++; continue; }
    if (/\s/.test(ch)) { i++; continue; }
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(skeleton[i])) i++;
      toks.push({ text: skeleton.slice(start, i), pos: start, line });
      continue;
    }
    if (/[0-9]/.test(ch)) {
      const start = i;
      while (i < n && /[0-9_a-fA-FxXoObB.]/.test(skeleton[i])) i++;
      toks.push({ text: skeleton.slice(start, i), pos: start, line });
      continue;
    }
    const multi = MULTI_OPS.find(op => skeleton.startsWith(op, i));
    if (multi) { toks.push({ text: multi, pos: i, line }); i += multi.length; continue; }
    toks.push({ text: ch, pos: i, line });
    i++;
  }
  return toks;
}

function isIdent(t?: TsToken): boolean { return Boolean(t && /^[A-Za-z_$]/.test(t.text)); }

function isImportOrExportSpecifier(toks: TsToken[], i: number): boolean {
  for (let j = i - 1; j >= 0; j--) {
    const t = toks[j].text;
    if (t === '{') {
      const p = toks[j - 1]?.text;
      if (p === 'import' || p === 'export') return true;
      return p === 'type' && (toks[j - 2]?.text === 'import' || toks[j - 2]?.text === 'export');
    }
    if (t === ',' || t === 'as' || t === 'type' || isIdent(toks[j])) continue;
    return false;
  }
  return false;
}

function skipBalancedLeft(toks: TsToken[], closeIdx: number): number {
  const stack: string[] = [MATCH_OPEN[toks[closeIdx].text]];
  for (let j = closeIdx - 1; j >= 0; j--) {
    const t = toks[j].text;
    if (t === ')' || t === ']' || t === '}' || (t === '>' && toks[j - 1]?.text !== '=')) {
      if (MATCH_OPEN[t]) stack.push(MATCH_OPEN[t]);
      continue;
    }
    if (t === stack[stack.length - 1]) {
      stack.pop();
      if (!stack.length) return j;
    }
  }
  return -1;
}

function isTypeAliasEquals(toks: TsToken[], eqIdx: number): boolean {
  let j = eqIdx - 1;
  if (toks[j]?.text === '>') {
    const open = skipBalancedLeft(toks, j);
    if (open < 0) return false;
    j = open - 1;
  }
  return isIdent(toks[j]) && toks[j - 1]?.text === 'type';
}

function isInsideAngleTypeArgs(toks: TsToken[], openIdx: number): boolean {
  const prev = toks[openIdx - 1];
  if (!prev || (!isIdent(prev) && !ANGLE_PREV_OK.has(prev.text))) return false;
  let angle = 1; let paren = 0; let bracket = 0; let brace = 0;
  for (let j = openIdx + 1; j < toks.length; j++) {
    const t = toks[j].text;
    if (t === '<') { angle++; continue; }
    if (t === '>') { angle--; if (angle === 0 && paren === 0 && bracket === 0 && brace === 0) return true; continue; }
    if (t === '(') paren++;
    else if (t === ')') { if (paren === 0) return false; paren--; }
    else if (t === '[') bracket++;
    else if (t === ']') { if (bracket === 0) return false; bracket--; }
    else if (t === '{') brace++;
    else if (t === '}') { if (brace === 0) return false; brace--; }
    else if (angle === 1 && paren === 0 && bracket === 0 && brace === 0) {
      if (VALUE_ANGLE_OPS.has(t)) return false;
      if (TYPE_ANGLE_KW.has(t) || isIdent(toks[j]) || /^[0-9]/.test(t) || ',|&:;?=.'.includes(t) || t === '=>' || t === '...') continue;
      return false;
    }
  }
  return false;
}

function findEnclosingOpenBrace(toks: TsToken[], fromIdx: number): number {
  const stack: string[] = [];
  for (let j = fromIdx; j >= 0; j--) {
    const t = toks[j].text;
    if (t === ')' || t === ']' || t === '}') { stack.push(MATCH_OPEN[t]); continue; }
    if (t === '(' || t === '[' || t === '{') {
      if (stack.length && stack[stack.length - 1] === t) { stack.pop(); continue; }
      if (t === '{') return j;
    }
  }
  return -1;
}

function isTypeBraceHeader(toks: TsToken[], braceIdx: number): boolean {
  let j = braceIdx - 1;
  if (j < 0) return false;
  const p = toks[j].text;
  if (p === ':' || p === '<' || p === 'as' || p === 'satisfies' || p === '=>' || p === '|' || p === '&' || p === ',') return true;
  if (p === '=') return isTypeAliasEquals(toks, j);
  while (j >= 0 && toks[j].text !== ';' && toks[j].text !== '{' && toks[j].text !== '}') {
    const cur = toks[j].text;
    if (cur === 'interface' || cur === 'type' || cur === 'class') return true;
    if (cur === ')' || cur === '=' || cur === 'return' || cur === 'if' || cur === 'else' || cur === 'for' || cur === 'while' || cur === 'try' || cur === 'catch' || cur === 'finally' || cur === 'switch') return false;
    j--;
  }
  return false;
}

function isTypeColonContext(toks: TsToken[], colonIdx: number): boolean {
  const prev = toks[colonIdx - 1];
  if (!prev) return false;
  // 条件类型 T extends X ? any : never 会在外层继续命中 extends 或 type =；普通三元不会。
  let j = colonIdx - 1;
  if (prev.text === ')') return true;
  if (isIdent(prev) || prev.text === '?') {
    const braceIdx = findEnclosingOpenBrace(toks, colonIdx - 1);
    if (braceIdx < 0) return true;
    if (isTypeBraceHeader(toks, braceIdx)) return true;
    // 对象字面量里的键值 `{ k: any }` 前一个 token 不是类型上下文。
    return false;
  }
  while (j >= 0 && toks[j].text !== ';' && toks[j].text !== '=') j--;
  return toks[j]?.text === '=' && isTypeAliasEquals(toks, j);
}

function isTypeAnyToken(toks: TsToken[], i: number): boolean {
  const prev = toks[i - 1]?.text;
  const next = toks[i + 1]?.text;
  if (prev === '.' || prev === '?.' || next === '(') return false;
  if (prev && NON_TYPE_PREV.has(prev)) return false;
  if ((next === ':' || (next === '?' && toks[i + 2]?.text === ':')) && prev !== '?') return false;
  if (prev === 'as') return !isImportOrExportSpecifier(toks, i);
  if (prev && TYPE_LEAD_PREV.has(prev)) return true;
  if (next === '[' && toks[i + 2]?.text === ']') return true;

  for (let j = i - 1; j >= 0; j--) {
    const tok = toks[j];
    const t = tok.text;
    if (t === ')' || t === ']' || t === '}') {
      const open = skipBalancedLeft(toks, j);
      if (open < 0) return false;
      j = open;
      continue;
    }
    if (t === '<') return isInsideAngleTypeArgs(toks, j);
    if (t === '>') {
      if (toks[j - 1]?.text === '=') { j--; continue; }
      const open = skipBalancedLeft(toks, j);
      if (open >= 0 && isInsideAngleTypeArgs(toks, open)) { j = open; continue; }
      return false;
    }
    if (t === '(' || t === '[' || t === '|' || t === '&' || t === ',' || t === '...' || t === '?' || t === '.' || t === '=>') continue;
    if (t === 'as' || t === 'satisfies') return !isImportOrExportSpecifier(toks, i);
    if (t === ':') {
      if (isTypeColonContext(toks, j)) return true;
      // 也许是条件类型里 `extends X ? A : any`，继续向左确认外层是否存在 `type =` 或 `extends`
      const cond = toks.slice(Math.max(0, j - 16), j).some(k => k.text === 'extends' || (k.text === '=' && isTypeAliasEquals(toks, toks.indexOf(k))));
      if (cond) return true;
      return false;
    }
    if (t === '=') return isTypeAliasEquals(toks, j);
    if (t === '{') return isTypeBraceHeader(toks, j);
    if (t === ';') return false;
    if (STMT_VALUE_KW.has(t)) return false;
    if (TYPE_CTX_KW.has(t) || isIdent(tok) || /^[0-9]/.test(t)) continue;
    return false;
  }
  return false;
}

/** 精确扫描 TS 源码骨架中的显式 any 类型逃生舱（词法+类型上下文，覆盖复合类型与相邻泛型参数）。 */
export function scanTsAnyEscapes(rel: string, code: string): Array<{ line: number; token: string; msg: string }> {
  const skeleton = stripCodePreserveLines(code);
  const toks = tokenizeTsSkeleton(skeleton);
  const hits: Array<{ line: number; token: string; msg: string }> = [];
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].text !== 'any' || !isTypeAnyToken(toks, i)) continue;
    const prev = toks[i - 1]?.text;
    const token = prev === 'as' ? 'as any' : prev === ':' ? ': any' : prev === 'readonly' ? 'readonly any' : 'any';
    const line = toks[i].line;
    hits.push({ line, token, msg: `${rel}:${line} 禁止新增 any 类型逃生舱（${token}）；请改用 unknown + 类型守卫收窄、具体 interface 或判别联合类型` });
  }
  return hits;
}

/** 类型逃生舱棘轮门禁：新文件零容忍，存量修改文件只减不增。 */
export function checkNoNewAnyEscape(root: string, opts: { baseRef?: string; headRef?: string; scanAll?: boolean } = {}): GuardCheckResult {
  const details: string[] = [];
  if (opts.scanAll) {
    for (const f of [...walkFiles(join(root, 'src'), ['.ts']), ...walkFiles(join(root, 'scripts'), ['.ts'])]) {
      const rel = toPosix(relative(root, f));
      if (isProductionCodeFile(rel)) details.push(...scanTsAnyEscapes(rel, readFileSync(f, 'utf8')).map(h => h.msg));
    }
    return { name: 'no-new-any-escape', ok: details.length === 0, details: details.length ? details : ['全量扫描零显式 any 逃生舱'] };
  }
  let baseRef = opts.baseRef;
  if (!baseRef) for (const c of ['origin/main', 'main']) { try { gitOut(root, ['rev-parse', '--verify', `${c}^{commit}`]); baseRef = c; break; } catch { continue; } }
  if (!baseRef) return checkNoNewAnyEscape(root, { scanAll: true });
  let baseline: string; let entries: Array<{ status: string; file: string }>;
  try { baseline = gitOut(root, ['merge-base', baseRef, opts.headRef ?? 'HEAD']).trim(); entries = diffNameStatus(root, baseline, opts.headRef, ['src', 'scripts']); }
  catch (e) { return { name: 'no-new-any-escape', ok: false, details: [`无法获取相对 ${baseRef} 的代码变更：${(e as Error).message}`] }; }
  if (!opts.headRef) {
    try {
      for (const rel of gitOut(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', 'src', 'scripts']).split('\0').filter(Boolean)) {
        const p = toPosix(rel); const abs = join(root, p);
        if (p.endsWith('.ts') && isProductionCodeFile(p) && existsSync(abs)) {
          details.push(...scanTsAnyEscapes(p, readFileSync(abs, 'utf8')).map(h => h.msg));
        }
      }
    } catch { return { name: 'no-new-any-escape', ok: false, details: ['无法枚举未跟踪文件以检查 any 逃生舱'] }; }
  }
  for (const { status, file: rel } of entries) {
    if (status.startsWith('D') || !rel.endsWith('.ts') || !isProductionCodeFile(rel)) continue;
    let headText: string;
    try { headText = opts.headRef ? gitOut(root, ['show', `${opts.headRef}:${rel}`]) : readFileSync(join(root, rel), 'utf8'); }
    catch (e) { return { name: 'no-new-any-escape', ok: false, details: [`无法读取变更文件 ${rel}：${(e as Error).message}`] }; }
    const headHits = scanTsAnyEscapes(rel, headText);
    if (!headHits.length) continue;
    let baseCount = 0;
    if (!status.startsWith('A')) {
      try { baseCount = scanTsAnyEscapes(rel, gitOut(root, ['show', `${baseline}:${rel}`])).length; }
      catch (e) { return { name: 'no-new-any-escape', ok: false, details: [`无法读取基线文件 ${rel}：${(e as Error).message}`] }; }
    }
    if (headHits.length > baseCount) {
      details.push(`${rel} 显式 any 逃生舱数量增加（${baseCount} -> ${headHits.length}，棘轮只减不增）；首个命中：${headHits[0].msg}`);
    }
  }
  return { name: 'no-new-any-escape', ok: details.length === 0, details: details.length ? details : [`已检查相对 ${baseRef} 的变更生产 TS 文件，零新增 any 逃生舱`] };
}

/** GitHub Actions PR 正文红线与 3 句验真说明必检守卫（本地非 PR 事件环境提示跳过）。 */
export function checkPrBodyContractGuard(opts: { prBody?: string | null } = {}): GuardCheckResult {
  if (opts.prBody !== undefined) {
    const errors = validatePrBodyContract(opts.prBody);
    return { name: 'pr-body-contract', ok: errors.length === 0, details: errors.length ? errors : ['PR 正文已通过红线对照与 3 句验真契约校验'] };
  }
  const ciPr = readCiEventPullRequest();
  if (!ciPr) {
    return { name: 'pr-body-contract', ok: true, details: ['非 PR CI 本地环境，跳过事件正文契约校验（CI 与 --pr 终检强制执行）'] };
  }
  const errors = validatePrBodyContract(ciPr.body ?? '');
  return { name: 'pr-body-contract', ok: errors.length === 0, details: errors.length ? errors : ['GitHub Actions PR 正文已通过红线对照与 3 句验真契约校验'] };
}

/** 禁写死具体 App 业务剧本守卫：保护 src/router 与规划 Prompt 自由度，排除测试/注册表/入口分流。 */
export function checkNoHardcodedAppPlaybook(root: string): GuardCheckResult {
  const details: string[] = [];
  const targets = walkFiles(join(root, 'src'), ['.ts']).filter(f => {
    const rel = toPosix(relative(root, f));
    if (!isProductionCodeFile(rel) || rel === 'src/mobile/phone-health.ts' || rel === 'src/web/live-fast-route.ts' || rel.startsWith('src/verify/')) return false;
    return rel.startsWith('src/router/') || rel === 'src/plugins/workers/orchestrate.ts' || /(?:prompt|planner)/i.test(rel);
  });
  for (const file of targets) {
    const rel = toPosix(relative(root, file));
    const text = readFileSync(file, 'utf8').replace(/^[ \t]*\/\/.*$/gm, '');
    for (const [label, re] of PLAYBOOK_RULES) {
      const m = text.match(re);
      if (m && m.index !== undefined) { details.push(`${rel}:${lineAt(text, m.index)} ${label}（请保持 Planning Agent 通用规划自由）`); break; }
    }
  }
  return { name: 'no-hardcoded-app-playbook', ok: details.length === 0, details: details.length ? details : [`已检查 ${targets.length} 个路由/规划文件，零写死具体 App 剧本块`] };
}

/** 修复必带回归测试守卫：PR 标题或提交前缀为 fix 且改动生产代码时，必须包含至少 1 个新增/修改的测试文件。 */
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
        const entries = diffNameStatus(root, baseline, head);
        changed = entries.map(e => e.file);
        existing = entries.filter(e => !e.status.startsWith('D')).map(e => e.file);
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
    : { name: 'fix-regression-test', ok: false, details: [`检测到 fix 类改动修改了生产代码（${prod.slice(0, 3).join(', ')}${prod.length > 3 ? ' 等' : ''}），但未包含任何新增或修改的 test/*.test.* 或 test_*.py 回归测试`] };
}

/** PR 正文契约校验：必须含真实编号的红线条目（明确单一状态）与同行非空 3 句验真说明，拒绝未填写模板占位符。 */
export function validatePrBodyContract(body: string | null | undefined): string[] {
  const cleaned = (body ?? '').replace(/<!--[\s\S]*?-->/g, '').trim();
  if (!cleaned) return ['PR 正文不能为空，须包含红线对照打勾条目与固定 3 句验真说明'];
  const errors: string[] = [];
  const hasRedline = cleaned.split('\n').some(l => {
    if (!/^\s*[-*]\s*(?:\[[ xX]\]\s*)?.*红线\s*#?(?:1[0-2]|[1-9])(?:\D|$)/.test(l)) return false;
    return (l.includes('已验') !== l.includes('未验')) && !/(?:<[^>]+>|待填|请填|填写|\bTODO\b|\bTBD\b)/i.test(l);
  });
  if (!hasRedline) errors.push('PR 正文缺少有效的红线对照条目（须含 1–12 真实编号且明确标明单一状态「已验」或「未验」，不可留模板占位符）');
  const checks: Array<[string, RegExp]> = [
    ['第 1 句验真说明（碰了哪些真外部依赖）', /(?:①|1\.)[ \t]*(?:\*\*)?[^\n]*(?:碰了哪些真外部依赖|真外部依赖)[^\n：:]*[：:][ \t]*([^\n]+)/],
    ['第 2 句验真说明（哪些关键外部环节仍用假数据/Mock）', /(?:②|2\.)[ \t]*(?:\*\*)?[^\n]*(?:假数据|Mock)[^\n：:]*[：:][ \t]*([^\n]+)/i],
    ['第 3 句验真说明（因这些 Mock 最可能在哪 1～2 处踩坑）', /(?:③|3\.)[ \t]*(?:\*\*)?[^\n]*(?:踩坑|风险)[^\n：:]*[：:][ \t]*([^\n]+)/],
  ];
  for (const [label, re] of checks) { const m = cleaned.match(re); if (!m || !isSubstantive(m[1])) errors.push(`PR 正文缺少或未填写${label}`); }
  return errors;
}

/** 严格顶格双行协议：第 1 个非空行（列 0）为签章注释，紧随其后的第 2 个非空行（列 0）为 Verdict 行。 */
export function evaluateVerifierComments(
  comments: VerifierCommentNode[],
  targetSha: string,
  opts: { prAuthor?: string | null; requireDistinctAuthor?: boolean } = {},
): { verdict: VerifierVerdict; agent: string | null; commentUrl: string | null; hasStaleOnly: boolean; invalidReason?: string } {
  const target = targetSha.toLowerCase(); const prLogin = opts.prAuthor?.trim().toLowerCase() ?? '';
  let latest: { verdict: VerifierVerdict; agent: string | null; commentUrl: string | null; invalidReason?: string } | null = null;
  let sawOtherSha = false;
  for (const c of comments) {
    const nonEmpty = (typeof c.body === 'string' ? c.body : '').split(/\r?\n/).filter(l => l.trim().length > 0);
    const mm = nonEmpty[0]?.match(MARKER_LINE_RE);
    if (!mm) continue;
    if (mm[1].toLowerCase() !== target) { sawOtherSha = true; continue; }
    const url = typeof c.url === 'string' && c.url.trim() ? c.url.trim() : null;
    const agent = mm[2];
    const assoc = typeof c.authorAssociation === 'string' ? c.authorAssociation.toUpperCase() : '';
    const login = typeof c.author?.login === 'string' ? c.author.login.trim().toLowerCase() : '';
    if (!login || !TRUSTED_VERIFIER_ROLES.has(assoc)) { latest = { verdict: 'FAIL', agent, commentUrl: url, invalidReason: `评论者（${login || '未知'} / ${assoc || 'NONE'}）无受信任仓库验收权限` }; continue; }
    if (SELF_AGENT_RE.test(agent) || (prLogin && login === prLogin && (opts.requireDistinctAuthor || assoc !== 'OWNER'))) { latest = { verdict: 'FAIL', agent, commentUrl: url, invalidReason: `签章评论者（${login} / agent=${agent}）未满足非作者独立性要求` }; continue; }
    const vm = nonEmpty[1]?.match(VERDICT_LINE_RE);
    if (!vm) latest = { verdict: null, agent, commentUrl: url, invalidReason: '找到顶格签章，但第 2 个非空行必须顶格精确写 Verdict: PASS、Verdict: PASS+NOTES 或 Verdict: FAIL' };
    else if (vm[1] === 'FAIL') latest = { verdict: 'FAIL', agent, commentUrl: url, invalidReason: '独立非作者验收官最新结论为 Verdict: FAIL' };
    else latest = { verdict: vm[1] as 'PASS' | 'PASS+NOTES', agent, commentUrl: url };
  }
  return latest ? { ...latest, hasStaleOnly: false } : { verdict: null, agent: null, commentUrl: null, hasStaleOnly: sawOtherSha };
}

/** PR 体积与爆炸半径守卫：纯生产代码 <=600 行且顶层模块 <=3 个，NUL 原始路径防转义逃逸，仅凭审计标签豁免。 */
export function checkPrSizeGuard(
  root: string,
  opts: { baseRef?: string; headRef?: string; labels?: string[]; numstatEntries?: PrNumstatEntry[] } = {},
): PrSizeGuardResult {
  let entries = opts.numstatEntries;
  if (!entries) {
    const baseRef = opts.baseRef ?? 'origin/main'; const head = opts.headRef ?? 'HEAD';
    try {
      const baseline = gitOut(root, ['merge-base', baseRef, head]).trim();
      entries = [];
      for (const rec of gitOut(root, ['diff', '--numstat', '--no-renames', '-z', baseline, head]).split('\0')) {
        if (!rec) continue;
        const m = rec.match(/^(-|\d+)\t(-|\d+)\t(.+)$/);
        if (!m) throw new Error(`无法解析 numstat 记录：${rec.slice(0, 80)}`);
        entries.push({ file: toPosix(m[3]), additions: m[1] === '-' ? 0 : Number(m[1]), deletions: m[2] === '-' ? 0 : Number(m[2]) });
      }
    } catch (e) {
      return { name: 'pr-size-guard', ok: false, details: [`无法统计相对 ${baseRef} 的生产代码变更体积：${(e as Error).message}`], prodAdditions: 0, prodDeletions: 0, prodChangedLines: 0, prodModules: [], prodFiles: [], changedFiles: [], exempted: false };
    }
  }
  const changedFiles = entries.map(e => toPosix(e.file)).sort();
  const prod = entries.filter(e => isProductionCodeFile(e.file));
  const prodAdditions = prod.reduce((s, e) => s + e.additions, 0); const prodDeletions = prod.reduce((s, e) => s + e.deletions, 0);
  const prodChangedLines = prodAdditions + prodDeletions; const prodFiles = prod.map(e => e.file).sort();
  const prodModules = [...new Set(prodFiles.map(topLevelProdModule))].sort();
  const overLines = prodChangedLines > MAX_PR_PROD_LINES; const overMods = prodModules.length > MAX_PR_PROD_MODULES;
  const labels = opts.labels ?? readCiEventPullRequest()?.labels ?? [];
  const baseRes = { name: 'pr-size-guard', prodAdditions, prodDeletions, prodChangedLines, prodModules, prodFiles, changedFiles };
  if ((overLines || overMods) && labels.includes(LARGE_PR_LABEL)) return { ...baseRes, ok: true, exempted: true, details: [`已检测到 ${LARGE_PR_LABEL} 豁免标签，放行生产代码 ${prodChangedLines} 行、${prodModules.length} 个顶层模块`] };
  const errors: string[] = [];
  if (overLines) errors.push(`生产代码改动 ${prodChangedLines} 行（+${prodAdditions}/-${prodDeletions}）超过单 PR 上限 ${MAX_PR_PROD_LINES} 行；请拆成窄 PR 栈或经审批加 ${LARGE_PR_LABEL} 标签`);
  if (overMods) errors.push(`生产代码涉及 ${prodModules.length} 个顶层模块（${prodModules.join(', ')}）超过单 PR 上限 ${MAX_PR_PROD_MODULES} 个；请拆成窄 PR 栈或经审批加 ${LARGE_PR_LABEL} 标签`);
  return { ...baseRes, ok: errors.length === 0, exempted: false, details: errors.length ? errors : [`生产代码改动 ${prodChangedLines}/${MAX_PR_PROD_LINES} 行（+${prodAdditions}/-${prodDeletions}）、${prodModules.length}/${MAX_PR_PROD_MODULES} 个顶层模块（${prodModules.join(', ') || '无'}）`] };
}
