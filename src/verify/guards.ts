import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';

export interface GuardCheckResult {
  name: string;
  ok: boolean;
  details: string[];
}

export interface FeatureSpec {
  id: string;
  title: string;
  ownerArea: string;
  entryFiles: string[];
  httpEndpoints: string[];
  cliCommands: string[];
  tests: string[];
  visualScenario?: string;
  smokeCases?: string[];
  acceptance: string;
}

const CODE_CHANGE_RE = /^(?:src|scripts|\.github)\/|^package\.json$/;
const PR_REPORT_RE = /^docs\/pr-reports\/pr-.*\.html$/;
const MAX_PR_HTML_BYTES = 6 * 1024 * 1024;
// Concatenate tokens so guards.ts does not trip its own hygiene scanner.
const TS_ESCAPE_RE = new RegExp('@ts-(?:ignore|no' + 'check)\\b');
const PERSONAL_PATH_RE = new RegExp('\\/Users\\/[a-zA-Z0-9._-]+\\/');
const SECRET_PATTERNS = [
  new RegExp('sk-[A-Za-z0-9]{16,}'),
  new RegExp('ghp_[A-Za-z0-9]{20,}'),
];
const DATA_IMAGE_RE = /data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/g;

function walkFiles(dir: string, exts: string[]): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'venv') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, exts));
    else if (exts.some(e => entry.name.endsWith(e))) out.push(full);
  }
  return out.sort();
}

function toPosix(p: string): string {
  return p.split('\\').join('/');
}

interface ParsedImport {
  target: string;
  typeOnly: boolean;
}

function extractImports(code: string): ParsedImport[] {
  const results: ParsedImport[] = [];
  const fromRe = /\bimport\s+(type\s+)?[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(fromRe)) {
    results.push({ typeOnly: Boolean(m[1]), target: m[2] });
  }
  const bareRe = /(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(bareRe)) {
    results.push({ typeOnly: false, target: m[1] });
  }
  return results;
}

function resolveImportToSrcRel(root: string, file: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  const resolved = normalize(resolve(dirname(file), spec));
  const rel = toPosix(relative(root, resolved));
  return rel.startsWith('src/') ? rel : undefined;
}

/** 倒金字塔第一层：架构分层与跨层导入硬隔离。 */
export function checkArchitectureImports(root: string): GuardCheckResult {
  const details: string[] = [];
  const files = walkFiles(join(root, 'src'), ['.ts']);

  for (const file of files) {
    const rel = toPosix(relative(root, file));
    const content = readFileSync(file, 'utf8');
    for (const imp of extractImports(content)) {
      const target = resolveImportToSrcRel(root, file, imp.target);
      if (!target) continue;

      if (rel.startsWith('src/core/')) {
        if (target.startsWith('src/web/') || target.startsWith('src/router/') || target === 'src/app.ts') {
          details.push(`${rel} 禁止导入 ${target}`);
        } else if (!imp.typeOnly && (target.startsWith('src/plugins/') || target.startsWith('src/control/'))) {
          details.push(`${rel} 禁止运行时导入 ${target}（请保持 core 无运行时外层依赖）`);
        }
      }

      if (rel === 'src/web/tasks.ts' && target === 'src/control/service.ts') {
        details.push(`${rel} 为只读轨迹检查面，禁止导入 ${target}`);
      }

      if (rel.startsWith('src/router/') && target.startsWith('src/web/')) {
        details.push(`${rel} 禁止导入 ${target}`);
      }
    }
  }

  return {
    name: 'architecture-imports',
    ok: details.length === 0,
    details: details.length ? details : [`已检查 ${files.length} 个 TS 文件，跨层导入边界干净`],
  };
}

/** 倒金字塔第二层：禁止类型抑制逃生舱、个人绝对路径与疑似密钥泄露。 */
export function checkHygieneAndSecrets(root: string): GuardCheckResult {
  const details: string[] = [];
  const tsFiles = walkFiles(join(root, 'src'), ['.ts']);

  for (const file of tsFiles) {
    const rel = toPosix(relative(root, file));
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      if (TS_ESCAPE_RE.test(line)) details.push(`${rel}:${idx + 1} 含禁止的类型抑制注释`);
      if (PERSONAL_PATH_RE.test(line)) details.push(`${rel}:${idx + 1} 含本机个人绝对路径`);
      for (const pat of SECRET_PATTERNS) {
        if (pat.test(line)) details.push(`${rel}:${idx + 1} 含疑似未脱敏密钥`);
      }
    });
  }

  const scanDirs = [
    ...walkFiles(join(root, 'docs', 'pr-reports'), ['.html', '.md']),
    ...walkFiles(join(root, '.github'), ['.yml', '.yaml', '.md']),
  ];
  for (const file of scanDirs) {
    const rel = toPosix(relative(root, file));
    const stripped = readFileSync(file, 'utf8').replace(DATA_IMAGE_RE, 'data:image/stripped');
    if (PERSONAL_PATH_RE.test(stripped)) details.push(`${rel} 含未脱敏的个人绝对路径`);
    for (const pat of SECRET_PATTERNS) {
      if (pat.test(stripped)) details.push(`${rel} 含疑似未脱敏密钥`);
    }
  }

  return {
    name: 'hygiene-and-secrets',
    ok: details.length === 0,
    details: details.length ? details : [`已检查 ${tsFiles.length} 个源码文件与 ${scanDirs.length} 个报告/CI 文件，零逃生舱与敏感泄露`],
  };
}

/** 第三层契约防漂移：校验 docs/feature-map.json 中的入口文件、路由、CLI 与冒烟题号。 */
export function checkFeatureMap(root: string): GuardCheckResult {
  const details: string[] = [];
  const mapPath = join(root, 'docs', 'feature-map.json');
  if (!existsSync(mapPath)) {
    return { name: 'feature-map', ok: false, details: ['缺少 docs/feature-map.json'] };
  }

  let parsed: { version?: unknown; features?: FeatureSpec[] };
  try {
    parsed = JSON.parse(readFileSync(mapPath, 'utf8'));
  } catch (e) {
    return { name: 'feature-map', ok: false, details: [`docs/feature-map.json 解析失败：${(e as Error).message}`] };
  }
  if (parsed.version !== 1 || !Array.isArray(parsed.features) || parsed.features.length === 0) {
    return { name: 'feature-map', ok: false, details: ['docs/feature-map.json 结构不合法（需要 version=1 且 features 非空）'] };
  }

  const webBlob = walkFiles(join(root, 'src', 'web'), ['.ts', '.js', '.html'])
    .map(f => readFileSync(f, 'utf8'))
    .join('\n');
  const mainTsPath = join(root, 'src', 'main.ts');
  const mainContent = existsSync(mainTsPath) ? readFileSync(mainTsPath, 'utf8') : '';

  const casesPath = join(root, 'benchmarks', 'mobile', 'redmi-40', 'cases.jsonl');
  const knownCaseIds = new Set<string>();
  if (existsSync(casesPath)) {
    for (const line of readFileSync(casesPath, 'utf8').split('\n').filter(Boolean)) {
      try {
        const c = JSON.parse(line);
        if (typeof c.id === 'string') knownCaseIds.add(c.id);
      } catch {
        /* ignore malformed line */
      }
    }
  }

  for (const f of parsed.features) {
    for (const file of [...(f.entryFiles ?? []), ...(f.tests ?? [])]) {
      if (!existsSync(join(root, file))) details.push(`[${f.id}] 引用路径不存在：${file}`);
    }
    for (const ep of f.httpEndpoints ?? []) {
      if (!webBlob.includes(ep)) details.push(`[${f.id}] src/web 中未找到路由契约：${ep}`);
    }
    for (const cmd of f.cliCommands ?? []) {
      if (!mainContent.includes(`'${cmd}'`) && !mainContent.includes(`"${cmd}"`)) {
        details.push(`[${f.id}] src/main.ts 中未找到 CLI 子命令：${cmd}`);
      }
    }
    for (const cid of f.smokeCases ?? []) {
      if (!knownCaseIds.has(cid)) details.push(`[${f.id}] benchmarks/mobile/redmi-40 不存在冒烟题号：${cid}`);
    }
  }

  return {
    name: 'feature-map',
    ok: details.length === 0,
    details: details.length ? details : [`已校验 ${parsed.features.length} 项特性契约（源码、测试、HTTP、CLI、冒烟题号全部对齐）`],
  };
}

/** PR 门禁：若变更代码或 CI，必须随 PR 提交自包含前后对比 HTML 报告且其内嵌断言全部通过。 */
export function checkPrReportGate(
  root: string,
  opts: { baseRef?: string; changedFiles?: string[] } = {},
): GuardCheckResult {
  let changed = opts.changedFiles;
  if (!changed) {
    const baseRef = opts.baseRef ?? 'origin/main';
    try {
      const out = execFileSync('git', ['diff', '--name-only', `${baseRef}...HEAD`], { cwd: root, encoding: 'utf8' });
      changed = out.split('\n').map(s => s.trim()).filter(Boolean);
    } catch (e) {
      return { name: 'pr-report-gate', ok: false, details: [`无法读取相对 ${baseRef} 的变更文件：${(e as Error).message}`] };
    }
  }

  const touchesCode = changed.some(f => CODE_CHANGE_RE.test(f));
  if (!touchesCode) {
    return { name: 'pr-report-gate', ok: true, details: ['本次变更未涉及 src/scripts/.github/package.json，无需强制附加 E2E HTML'] };
  }

  const reports = changed.filter(f => PR_REPORT_RE.test(f));
  if (!reports.length) {
    return {
      name: 'pr-report-gate',
      ok: false,
      details: ['本次改动包含代码/CI 变更，但未新增或更新 docs/pr-reports/pr-<编号>-<主题>.html 视觉回归报告'],
    };
  }

  const details: string[] = [];
  for (const rel of reports) {
    const abs = join(root, rel);
    if (!existsSync(abs)) {
      details.push(`PR 报告文件不存在：${rel}`);
      continue;
    }
    const size = statSync(abs).size;
    if (size > MAX_PR_HTML_BYTES) details.push(`${rel} 体积过大（${size} > ${MAX_PR_HTML_BYTES} 字节）`);
    const html = readFileSync(abs, 'utf8');
    if (!DATA_IMAGE_RE.test(html)) details.push(`${rel} 缺少内嵌截图（data:image/...），不符合自包含视觉回归要求`);

    const stripped = html.replace(DATA_IMAGE_RE, 'data:image/stripped');
    if (PERSONAL_PATH_RE.test(stripped)) details.push(`${rel} 含未脱敏的个人绝对路径`);

    const payloadMatch = html.match(/<script[^>]*id=["']payload["'][^>]*>([\s\S]*?)<\/script>/i);
    if (payloadMatch) {
      try {
        const payload = JSON.parse(payloadMatch[1]);
        if (Array.isArray(payload.assertions)) {
          if (payload.assertions.length === 0) details.push(`${rel} 的 payload.assertions 不能为空`);
          for (const a of payload.assertions) {
            if (a?.passed !== true) details.push(`${rel} 断言未通过：${String(a?.name ?? a?.id ?? 'unknown')}`);
          }
        }
      } catch (e) {
        details.push(`${rel} 的 #payload JSON 无法解析：${(e as Error).message}`);
      }
    }
  }

  return {
    name: 'pr-report-gate',
    ok: details.length === 0,
    details: details.length ? details : [`已通过 PR 门禁校验：${reports.join(', ')}`],
  };
}

/** 第四层：交互式 readline 必须双 isTTY 守卫，避免后台/管道模式触发 SIGTTIN 停进程。 */
export function checkSigttinReadline(root: string): GuardCheckResult {
  const details: string[] = [];
  const mainPath = join(root, 'src', 'main.ts');
  if (!existsSync(mainPath)) {
    return { name: 'sigttin-readline', ok: false, details: ['缺少 src/main.ts'] };
  }
  const content = readFileSync(mainPath, 'utf8');
  // 双 isTTY 必须绑定到 interactive 的赋值：仅“存在一个未使用的双 isTTY 表达式”不算数，
  // 否则可用 unused 双 isTTY + 单 isTTY 的 interactive 赋值绕过。
  // 允许 interactive 与 = 之间的可选类型注解（如 `const interactive: boolean = …`）。
  const interactiveBound = /\binteractive(?:\s*:[^=;\n]*)?\s*=\s*Boolean\(\s*process\.stdin\.isTTY\s*&&\s*process\.stdout\.isTTY\s*\)/;
  if (!interactiveBound.test(content)) {
    details.push('src/main.ts 必须把 stdin 与 stdout 双 isTTY 判定绑定到 interactive 赋值（未使用的双 isTTY 表达式不算；仅 stdin 会在输出被重定向时误判）');
  }
  const lines = content.split('\n');
  lines.forEach((line, idx) => {
    if (!line.includes('createInterface(')) return;
    if (/^\s*import\b/.test(line)) return; // 跳过 import 语句
    if (!/interactive\s*\?\s*createInterface\(/.test(line)) {
      details.push(`src/main.ts:${idx + 1} createInterface 必须由 interactive ? … : null 守卫`);
    }
  });
  return {
    name: 'sigttin-readline',
    ok: details.length === 0,
    details: details.length ? details : ['src/main.ts 的 readline 仅在 stdin+stdout 均为 TTY 时创建，后台模式安全'],
  };
}

/** 第五层：bin/pa 启动器必须探测 FTS5 与版本，避免选到不带 FTS5 的 node 导致运行期崩溃。 */
export function checkFts5Launcher(root: string): GuardCheckResult {
  const details: string[] = [];
  const paPath = join(root, 'bin', 'pa');
  if (!existsSync(paPath)) {
    return { name: 'fts5-launcher', ok: false, details: ['缺少 bin/pa 启动器'] };
  }
  const content = readFileSync(paPath, 'utf8');
  // 保守空白归一化：把连续空白折叠为单个空格，容忍无害重格式（缩进/换行/多余空格），
  // 但保留全部语义针（ token 与标点不变），避免精确子串针对重格式误报。
  const collapseWs = (s: string): string => s.replace(/\s+/g, ' ');
  const normalized = collapseWs(content);
  const required: [string, string][] = [
    ['usable()', '缺少 usable() 候选 node 探测函数'],
    ['node:sqlite', '探测必须使用 node:sqlite'],
    ['DatabaseSync', '探测必须实例化 DatabaseSync'],
    ['fts5', '探测必须创建 FTS5 虚拟表以验证能力'],
    ['a < 22', '缺少主版本 ≥ 22 的版本闸门'],
    ['b < 18', '缺少 22.18 次版本闸门'],
    ['if usable "$c"; then NODE="$c"; break', '缺少按探测结果选择 node 的循环'],
  ];
  for (const [needle, msg] of required) {
    if (!normalized.includes(collapseWs(needle))) details.push(`bin/pa ${msg}`);
  }
  return {
    name: 'fts5-launcher',
    ok: details.length === 0,
    details: details.length ? details : ['bin/pa 按版本与 FTS5 能力探测并选择可用 node'],
  };
}

/** 从开 '/' 起扫描正则字面量的收尾（处理字符类 [...] 与反斜杠转义），返回收尾（含 flags）后的位置；不合法返回 -1。 */
function scanRegexEnd(code: string, start: number): number {
  let i = start + 1;
  const n = code.length;
  let inClass = false;
  while (i < n) {
    const ch = code[i];
    if (ch === '\\') {
      if (code[i + 1] === '\n') return -1;
      i += 2; continue;
    }
    if (ch === '\n') return -1; // 正则字面量不能跨未转义换行
    if (inClass) { if (ch === ']') inClass = false; i++; continue; }
    if (ch === '[') { inClass = true; i++; continue; }
    if (ch === '/') {
      i++;
      while (i < n && /[a-z]/i.test(code[i])) i++; // 消费 flags（g/i/m/s/u/y/d/v）
      return i;
    }
    i++;
  }
  return -1;
}

/** 去除注释与字符串/模板字面量/正则字面量，仅保留代码骨架（避免护栏测试夹具里的字符串误伤自身）。 */
function stripCode(code: string): string {
  let out = '';
  let i = 0;
  const n = code.length;
  // prevSig：最近一个非空白代码字符；prevWord：最近记号若为标识符/关键字则为其全文。
  // 用于区分正则字面量的 '/' 与除号 '/'：正则只能出现在“表达式开头”的位置。
  let prevSig = '';
  let prevWord = '';
  let afterDot = false; // 最近一个非空白字符是 '.'（属性访问）
  let identIsProperty = false; // prevWord 当前标识符是属性名（紧跟 '.'），而非语句关键字
  const regexKeywords = new Set(['return', 'typeof', 'case', 'in', 'of', 'new', 'delete', 'void', 'throw', 'do', 'else', 'yield', 'await', 'instanceof']);
  const regexAllowed = (): boolean => {
    // 关键字作属性名（obj.return）不是语句关键字，其后的 '/' 是除号，不能当正则起始。
    if (prevWord && regexKeywords.has(prevWord) && !identIsProperty) return true;
    if (/[A-Za-z0-9_$]/.test(prevSig)) return false; // 标识符/数字之后是除号
    if (prevSig === ')' || prevSig === ']') return false; // 值结尾之后是除号
    if ((prevSig === '+' || prevSig === '-') && /(?:\+\+|--)\s*$/.test(out)) return false; // 后缀 ++/-- 之后是除号
    return true;
  };
  const pushCode = (ch: string): void => {
    out += ch;
    if (/\s/.test(ch)) return;
    prevSig = ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      if (prevWord === '') identIsProperty = afterDot; // 标识符起点：判定是否属性名
      prevWord += ch;
    } else {
      prevWord = '';
      identIsProperty = false;
    }
    afterDot = ch === '.';
  };
  // 字符串/正则字面量本身是一个“值”，其后若出现 '/' 应视为除号。
  const endValue = (): void => { out += ' '; prevSig = ')'; prevWord = ''; identIsProperty = false; afterDot = false; };
  while (i < n) {
    const c = code[i];
    const next = code[i + 1];
    if (c === '/' && next === '/') { while (i < n && code[i] !== '\n') i++; out += ' '; continue; }
    if (c === '/' && next === '*') { i += 2; while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++; i += 2; out += ' '; continue; }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c; i++;
      while (i < n) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === quote) { i++; break; }
        i++;
      }
      endValue();
      continue;
    }
    if (c === '/' && regexAllowed()) {
      const end = scanRegexEnd(code, i);
      if (end > i) { i = end; endValue(); continue; }
      // 未找到合法收尾（如遇换行）→ 回落按除号处理，避免误吞后续代码。
    }
    pushCode(c);
    i++;
  }
  return out;
}

/** 通用配平括号提取：openIdx 指向 open，返回到配对 close 之间的内容（不含 close）。 */
function balanced(code: string, openIdx: number, open: string, close: string): string {
  let depth = 1;
  let i = openIdx + 1;
  const start = i;
  while (i < code.length && depth > 0) {
    const c = code[i];
    if (c === open) depth++;
    else if (c === close) depth--;
    if (depth === 0) break;
    i++;
  }
  return code.slice(start, i);
}

/** 从开括号位置提取配平括号内的实参串（代码已去字符串）。 */
function balancedArgs(code: string, openIdx: number): string {
  return balanced(code, openIdx, '(', ')');
}

/** 检测实参中是否有 weixin 对象“顶层” enabled:true。用配平花括号取 weixin 对象体，跨嵌套对象；
 *  只保留顶层字符（跳过嵌套子对象），避免把 account.enabled:true 之类误判为开启真实微信。 */
function weixinEnabledTrue(args: string): boolean {
  const keyRe = /\bweixin\s*:\s*\{/g;
  for (const m of args.matchAll(keyRe)) {
    const openIdx = (m.index ?? 0) + m[0].length - 1;
    const body = balanced(args, openIdx, '{', '}');
    let depth = 0;
    let flat = '';
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (c === '{') { depth++; continue; }
      if (c === '}') { depth--; continue; }
      if (depth === 0) flat += c;
    }
    if (/\benabled\s*:\s*true\b/.test(flat)) return true;
  }
  return false;
}

/** 第六层：测试绝不绑定真实微信——helpers 强制 console+weixin 关闭，且无测试向 setup/createApp 传 weixin enabled:true。 */
export function checkTestsWeixinIsolation(root: string): GuardCheckResult {
  const details: string[] = [];
  const helpersPath = join(root, 'test', 'helpers.ts');
  if (!existsSync(helpersPath)) {
    return { name: 'tests-weixin-isolation', ok: false, details: ['缺少 test/helpers.ts'] };
  }
  const helpers = readFileSync(helpersPath, 'utf8');
  if (!/channel\s*:\s*['"]console['"]/.test(helpers)) {
    details.push('test/helpers.ts 必须强制 channel: console（内存通道）');
  }
  if (!/weixin\s*:\s*\{\s*enabled\s*:\s*false/.test(helpers)) {
    details.push('test/helpers.ts 必须强制 weixin enabled: false');
  }
  const callRe = /\b(?:setup|createApp)\s*\(/g;
  for (const file of walkFiles(join(root, 'test'), ['.ts'])) {
    const rel = toPosix(relative(root, file));
    const stripped = stripCode(readFileSync(file, 'utf8'));
    for (const m of stripped.matchAll(callRe)) {
      const openIdx = (m.index ?? 0) + m[0].length - 1;
      const args = balancedArgs(stripped, openIdx);
      if (weixinEnabledTrue(args)) {
        details.push(`${rel} 向 setup/createApp 传入 weixin enabled:true（测试禁止绑定真实微信）`);
        break;
      }
    }
  }
  return {
    name: 'tests-weixin-isolation',
    ok: details.length === 0,
    details: details.length ? details : ['测试统一走 ConsoleChannel 且 weixin 关闭，无真实微信绑定'],
  };
}

export function runAllGuards(root: string): { ok: boolean; checks: GuardCheckResult[] } {
  const checks = [
    checkArchitectureImports(root),
    checkHygieneAndSecrets(root),
    checkFeatureMap(root),
    checkSigttinReadline(root),
    checkFts5Launcher(root),
    checkTestsWeixinIsolation(root),
  ];
  return { ok: checks.every(c => c.ok), checks };
}
