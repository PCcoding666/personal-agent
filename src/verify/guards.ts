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

export function runAllGuards(root: string): { ok: boolean; checks: GuardCheckResult[] } {
  const checks = [
    checkArchitectureImports(root),
    checkHygieneAndSecrets(root),
    checkFeatureMap(root),
  ];
  return { ok: checks.every(c => c.ok), checks };
}
