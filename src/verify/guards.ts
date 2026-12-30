import { inspectReport } from './report-contract.ts';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, normalize, relative, resolve } from 'node:path';
import { DEFAULT_CONFIG } from '../core/config.ts';
import { VALID_WRITE_ACTIONS } from '../mobile/runtime.ts';
import {
  checkFixRegressionTestGuard, checkNoHardcodedAppPlaybook, checkNoNewAnyEscape, checkNoSilentCatch,
  checkPrSizeGuard, checkSilentCatchCeiling, evaluateVerifierComments, validatePrBodyContract,
  type VerifierCommentNode, type VerifierVerdict,
} from './pr-guards.ts';
export * from './pr-guards.ts';
export { AUTO_MERGE_POLICY, classifyPrTier, type MergeTier, type PrTierClassification } from './trust-metrics.ts';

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

const CODE_CHANGE_RE = /^(?:src|scripts|test|bin|benchmarks|\.github)\/|^(?:package(?:-lock)?|tsconfig|docs\/(?:feature-map|verification-contracts))\.json$/;
const PR_REPORT_RE = /^docs\/pr-reports\/pr-\d+-[^/]+\.html$/;
const MAX_PR_HTML_BYTES = 6 * 1024 * 1024;
// Concatenate tokens so guards.ts does not trip its own hygiene scanner.
const TS_ESCAPE_RE = new RegExp('@ts-(?:ignore|no' + 'check)\\b');
const PERSONAL_PATH_RE = new RegExp('\\/Users\\/(?!me\\/|alice\\/|bob\\/|<)[a-zA-Z0-9._-]+\\/');
const TILDE_PROJECT_RE = new RegExp('~\\/My' + 'Project\\/');
const SECRET_PATTERNS = [
  new RegExp('sk-[A-Za-z0-9]{16,}'),
  new RegExp('ghp_[A-Za-z0-9]{20,}'),
  new RegExp('AKIA[0-9A-Z]{16}'),
];
const CORPORATE_ENDPOINT_RE = new RegExp(
  '(?:oapi\\.|api\\.|alidocs\\.)?ding' + 'talk\\.com|ding' + 'talk:\\/\\/|alibaba' + '-inc\\.com',
  'i',
);
const HARNESS_FORBIDDEN_WRITE_RE =
  /\b(?:writeFileSync|writeFile|appendFileSync|appendFile|unlinkSync|unlink|rmSync|renameSync|rename|truncateSync)\b|\bnew\s+DatabaseSync\s*\(/;
const ANDROID_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+$/;
const DATA_IMAGE_RE = /data:image\/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+/g;

export function walkFiles(dir: string, exts: string[]): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (
      entry.name === 'node_modules' ||
      entry.name === '.git' ||
      entry.name === 'venv' ||
      entry.name === '.claude' ||
      entry.name === '.superpowers'
    ) {
      continue;
    }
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

function areAllNamedSpecifiersTypeOnly(clause: string): boolean {
  const trimmed = clause.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false;
  const inner = trimmed.slice(1, -1).trim();
  if (!inner) return false;
  return inner
    .split(',')
    .map(s => s.trim())
    .filter(Boolean)
    .every(s => /^type\s+[A-Za-z_$]/.test(s));
}

function extractImports(code: string): ParsedImport[] {
  const results: ParsedImport[] = [];
  const importFromRe = /(?:^|[;\n])\s*import\s+(type\s+)?([^;'"]+?)\bfrom\s*['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(importFromRe)) {
    results.push({
      typeOnly: Boolean(m[1]) || areAllNamedSpecifiersTypeOnly(m[2]),
      target: m[3],
    });
  }
  const exportFromRe =
    /(?:^|[;\n])\s*export\s+(type\s+)?(\*(?:\s+as\s+[\w$]+)?|\{[^};'"]*\})\s*from\s*['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(exportFromRe)) {
    results.push({
      typeOnly: Boolean(m[1]) || areAllNamedSpecifiersTypeOnly(m[2]),
      target: m[3],
    });
  }
  const bareRe = /(?:^|[;\n])\s*import\s*['"]([^'"]+)['"]/g;
  for (const m of code.matchAll(bareRe)) {
    results.push({ typeOnly: false, target: m[1] });
  }
  const dynRe = /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of code.matchAll(dynRe)) {
    const idx = m.index ?? 0;
    const before = code.slice(Math.max(0, idx - 80), idx);
    const after = code.slice(idx + m[0].length);
    const isTypeMemberAccess = /^\s*\.\s*(?!(?:then|catch|finally)\b)[A-Za-z_$][\w$]*/.test(after);
    const isTypeofQuery = /\btypeof\s+$/.test(before);
    results.push({ typeOnly: isTypeMemberAccess || isTypeofQuery, target: m[1] });
  }
  return results;
}

function resolveImportToSrcRel(root: string, file: string, spec: string): string | undefined {
  if (!spec.startsWith('.')) return undefined;
  const resolved = normalize(resolve(dirname(file), spec));
  const rel = toPosix(relative(root, resolved));
  return rel.startsWith('src/') ? rel : undefined;
}

/** 倒金字塔第一层：架构分层、云端独立部署包与只读服务跨层导入硬隔离。 */
export function checkArchitectureImports(root: string): GuardCheckResult {
  const details: string[] = [];
  const files = walkFiles(join(root, 'src'), ['.ts']);

  for (const file of files) {
    const rel = toPosix(relative(root, file));
    const content = readFileSync(file, 'utf8');
    for (const imp of extractImports(content)) {
      // src/computer/ 会整体同步到云端 Linux 主机独立运行：禁止任何第三方包或跨出 src/computer/ 的导入。
      if (rel.startsWith('src/computer/')) {
        if (!imp.target.startsWith('node:') && !imp.target.startsWith('.')) {
          details.push(`${rel} 为云端独立部署模块，禁止导入外部包 ${imp.target}（仅允许 node:* 与同目录相对导入）`);
          continue;
        }
      }

      const target = resolveImportToSrcRel(root, file, imp.target);
      if (!target) {
        if (rel.startsWith('src/computer/') && imp.target.startsWith('.')) {
          details.push(`${rel} 为云端独立部署模块，禁止跨出 src/computer/ 导入 ${imp.target}`);
        }
        continue;
      }

      if (rel.startsWith('src/computer/') && !target.startsWith('src/computer/')) {
        details.push(`${rel} 为云端独立部署模块，禁止导入外层模块 ${target}`);
      }

      if (rel.startsWith('src/core/')) {
        if (
          target.startsWith('src/web/') ||
          target.startsWith('src/router/') ||
          target.startsWith('src/mcp/') ||
          target.startsWith('src/watchdog/') ||
          target.startsWith('src/bench/') ||
          target.startsWith('src/verify/') ||
          target === 'src/app.ts'
        ) {
          details.push(`${rel} 禁止导入 ${target}`);
        } else if (!imp.typeOnly && (target.startsWith('src/plugins/') || target.startsWith('src/control/'))) {
          details.push(`${rel} 禁止运行时导入 ${target}（请保持 core 无运行时外层依赖）`);
        }
      }

      if (rel.startsWith('src/context/') && !target.startsWith('src/context/')) {
        if (imp.typeOnly && target.startsWith('src/core/')) continue;
        details.push(`${rel} 为统一上下文存储层，禁止依赖外层模块 ${target}`);
      }

      if (rel.startsWith('src/mcp/') && !target.startsWith('src/mcp/')) {
        if (!target.startsWith('src/core/') && !target.startsWith('src/context/')) {
          details.push(`${rel} 为只读 MCP 上下文服务，禁止导入执行/控制层模块 ${target}`);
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
    details: details.length ? details : [`已检查 ${files.length} 个 TS 文件，跨层导入与云端独立包边界干净`],
  };
}

/** 倒金字塔第二层：禁止类型抑制逃生舱、个人绝对路径、疑似密钥泄露与公司侧系统耦合。 */
export function checkHygieneAndSecrets(root: string, opts: { scanAllMarkdown?: boolean } = {}): GuardCheckResult {
  const scanAllMd = opts.scanAllMarkdown ?? true;
  const details: string[] = [];
  const tsFiles = walkFiles(join(root, 'src'), ['.ts']);

  for (const file of tsFiles) {
    const rel = toPosix(relative(root, file));
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      if (TS_ESCAPE_RE.test(line)) details.push(`${rel}:${idx + 1} 含禁止的类型抑制注释`);
      if (PERSONAL_PATH_RE.test(line) || TILDE_PROJECT_RE.test(line)) {
        details.push(`${rel}:${idx + 1} 含本机个人绝对路径`);
      }
      if (CORPORATE_ENDPOINT_RE.test(line)) {
        details.push(`${rel}:${idx + 1} 含禁止的公司侧系统接口标识（本项目仅服务个人域）`);
      }
      for (const pat of SECRET_PATTERNS) {
        if (pat.test(line)) details.push(`${rel}:${idx + 1} 含疑似未脱敏密钥`);
      }
    });
  }

  const scanDirs = [
    ...walkFiles(join(root, 'docs', 'pr-reports'), ['.html', '.md']),
    ...walkFiles(join(root, '.github'), ['.yml', '.yaml', '.md']),
  ];
  const agentsMd = join(root, 'AGENTS.md');
  if (existsSync(agentsMd)) scanDirs.push(agentsMd);

  if (scanAllMd) {
    const extraMd = [
      join(root, 'README.md'),
      ...walkFiles(join(root, 'docs'), ['.md']),
      ...walkFiles(join(root, 'benchmarks'), ['.md']),
      ...walkFiles(join(root, 'deploy'), ['.md']),
      ...walkFiles(join(root, 'config'), ['.md']),
    ].filter(f => existsSync(f) && !scanDirs.includes(f));
    scanDirs.push(...extraMd);
  }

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
    details: details.length
      ? details
      : [`已检查 ${tsFiles.length} 个源码文件与 ${scanDirs.length} 个报告/规则/CI 文件，零逃生舱、零公司侧接口与零敏感泄露`],
  };
}

/** 安全与只读契约护栏：外部 harness 连接器严格只读、手机受限写入白名单与关键动作强制人工审批。 */
export function checkSafetyInvariants(root: string): GuardCheckResult {
  const details: string[] = [];

  const harnessFiles = walkFiles(join(root, 'src', 'plugins', 'harness'), ['.ts']);
  for (const file of harnessFiles) {
    const rel = toPosix(relative(root, file));
    const lines = readFileSync(file, 'utf8').split('\n');
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*')) return;
      if (HARNESS_FORBIDDEN_WRITE_RE.test(line)) {
        details.push(`${rel}:${idx + 1} 外部 harness 连接器必须严格只读（禁止写入/删除或绕过 openReadOnly 直接 new DatabaseSync）`);
      }
    });
  }

  const allowedWrites = new Set(['add_to_cart', 'checkout_preview', 'free_booking', 'send_wechat_message']);
  for (const action of VALID_WRITE_ACTIONS) {
    if (!allowedWrites.has(action)) {
      details.push(`VALID_WRITE_ACTIONS 含未经审计的高风险手机写动作：${action}`);
    }
  }
  if (VALID_WRITE_ACTIONS.length !== allowedWrites.size || new Set(VALID_WRITE_ACTIONS).size !== allowedWrites.size) {
    details.push(`VALID_WRITE_ACTIONS 数量异常（期望 ${allowedWrites.size}，实际 ${VALID_WRITE_ACTIONS.length}）`);
  }

  const controlServicePath = join(root, 'src', 'control', 'service.ts');
  if (existsSync(controlServicePath)) {
    const svc = readFileSync(controlServicePath, 'utf8');
    if (!svc.includes("mode === 'commit_action'") || !svc.includes("dialer !== 'mock'")) {
      details.push('src/control/service.ts 缺少 commit_action 或真拨电话的强制人工审批硬护栏');
    }
  }

  return {
    name: 'safety-invariants',
    ok: details.length === 0,
    details: details.length
      ? details
      : [`已校验 ${harnessFiles.length} 个外部 harness 只读连接器、手机两阶段受限写入白名单与真拨号审批入口`],
  };
}

/** 评测集数据契约护栏：机械校验 benchmarks 下所有 suite.json 与 cases.jsonl，替代手工同步的题库 Markdown。 */
export function checkBenchmarkSuites(root: string): GuardCheckResult {
  const details: string[] = [];
  const benchRoot = join(root, 'benchmarks');
  if (!existsSync(benchRoot)) {
    return { name: 'benchmark-suites', ok: true, details: ['无 benchmarks 目录，跳过校验'] };
  }

  const suiteFiles = walkFiles(benchRoot, ['suite.json']);
  let totalCases = 0;

  for (const suiteFile of suiteFiles) {
    const relSuite = toPosix(relative(root, suiteFile));
    let suite: {
      id?: unknown;
      title?: unknown;
      cases?: unknown;
      timezone?: unknown;
      goalTemplate?: unknown;
      apps?: Record<string, unknown>;
    };
    try {
      suite = JSON.parse(readFileSync(suiteFile, 'utf8'));
    } catch (e) {
      details.push(`${relSuite} JSON 解析失败：${(e as Error).message}`);
      continue;
    }

    if (typeof suite.id !== 'string' || !suite.id.trim()) details.push(`${relSuite} 缺少有效 id`);
    if (typeof suite.goalTemplate !== 'string' || !suite.goalTemplate.includes('{query}')) {
      details.push(`${relSuite} goalTemplate 必须包含 {query} 占位符`);
    }
    const apps = suite.apps && typeof suite.apps === 'object' ? suite.apps : undefined;
    if (!apps || Object.keys(apps).length === 0) {
      details.push(`${relSuite} 缺少非空 apps 包名映射`);
      continue;
    }
    for (const [appName, pkg] of Object.entries(apps)) {
      if (typeof pkg !== 'string' || !ANDROID_PACKAGE_RE.test(pkg)) {
        details.push(`${relSuite} 应用 "${appName}" 的 Android 包名不合法：${String(pkg)}`);
      }
    }

    const casesRelName = typeof suite.cases === 'string' ? suite.cases : 'cases.jsonl';
    const casesPath = join(dirname(suiteFile), casesRelName);
    const relCases = toPosix(relative(root, casesPath));
    if (!existsSync(casesPath)) {
      details.push(`${relSuite} 引用的题库文件不存在：${relCases}`);
      continue;
    }

    const seenIds = new Set<string>();
    const lines = readFileSync(casesPath, 'utf8').split('\n').filter(l => l.trim().length > 0);
    if (lines.length === 0) details.push(`${relCases} 不能为空`);

    lines.forEach((line, idx) => {
      let item: { id?: unknown; query?: unknown; acceptance?: unknown; apps?: unknown };
      try {
        item = JSON.parse(line);
      } catch (e) {
        details.push(`${relCases}:${idx + 1} JSON 解析失败：${(e as Error).message}`);
        return;
      }
      totalCases++;
      if (typeof item.id !== 'string' || !item.id.trim()) {
        details.push(`${relCases}:${idx + 1} 缺少有效题目 id`);
      } else if (seenIds.has(item.id)) {
        details.push(`${relCases}:${idx + 1} 重复题目 id：${item.id}`);
      } else {
        seenIds.add(item.id);
      }
      if (typeof item.query !== 'string' || !item.query.trim()) {
        details.push(`${relCases}:${idx + 1} (${String(item.id)}) 缺少非空 query`);
      }
      if (!Array.isArray(item.acceptance) || item.acceptance.length === 0 || item.acceptance.some(a => typeof a !== 'string' || !a.trim())) {
        details.push(`${relCases}:${idx + 1} (${String(item.id)}) acceptance 必须为非空字符串数组`);
      }
      if (!Array.isArray(item.apps) || item.apps.length === 0) {
        details.push(`${relCases}:${idx + 1} (${String(item.id)}) apps 必须为非空数组`);
      } else {
        for (const a of item.apps) {
          if (typeof a !== 'string' || !(a in apps)) {
            details.push(`${relCases}:${idx + 1} (${String(item.id)}) 引用了未在 ${relSuite} 注册的应用：${String(a)}`);
          }
        }
      }
    });
  }

  return {
    name: 'benchmark-suites',
    ok: details.length === 0,
    details: details.length ? details : [`已校验 ${suiteFiles.length} 个评测集、共 ${totalCases} 道结构化评测题与包名映射`],
  };
}

/** 运行时版本、CI 工作流与配置样例一致性护栏：消除散落在 Markdown 里的环境与配置表格漂移。 */
export function checkToolchainAndConfigContract(root: string): GuardCheckResult {
  const details: string[] = [];

  const pkgPath = join(root, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
        engines?: { node?: string };
        scripts?: Record<string, string>;
      };
      const nodeEngine = pkg.engines?.node ?? '';
      const majorMatch = nodeEngine.match(/(\d+)/);
      const minMajor = majorMatch ? Number(majorMatch[1]) : 0;
      if (minMajor < 24) {
        details.push(`package.json engines.node (${nodeEngine || '未设置'}) 必须要求 Node >=24.0.0（与 CI 及内置 SQLite FTS5 对齐）`);
      }
      for (const reqScript of ['typecheck', 'test', 'verify:guards', 'verify:smoke', 'verify:mutations']) {
        if (!pkg.scripts?.[reqScript]) details.push(`package.json scripts 缺少必选验证入口：${reqScript}`);
      }
    } catch (e) {
      details.push(`package.json 解析失败：${(e as Error).message}`);
    }
  }

  const ciPath = join(root, '.github', 'workflows', 'ci.yml');
  if (existsSync(ciPath)) {
    const ci = readFileSync(ciPath, 'utf8');
    if (!/node-version:\s*['"]?24['"]?/.test(ci)) details.push('.github/workflows/ci.yml 必须固定 node-version: 24');
    if (!/python-version:\s*['"]?3\.13['"]?/.test(ci)) details.push('.github/workflows/ci.yml 必须固定 python-version: 3.13');
    for (const cmd of ['npm run typecheck', 'npm run verify:guards', 'npm run verify:smoke', 'npm run verify:mutations', 'npm test', 'scripts/mobile']) {
      if (!ci.includes(cmd)) details.push(`.github/workflows/ci.yml 缺少验证步骤：${cmd}`);
    }
  }

  const cfgExamplePath = join(root, 'config', 'config.example.json');
  if (existsSync(cfgExamplePath)) {
    try {
      const example = JSON.parse(readFileSync(cfgExamplePath, 'utf8')) as Record<string, unknown>;
      const validKeys = new Set(Object.keys(DEFAULT_CONFIG));
      for (const k of Object.keys(example)) {
        if (!validKeys.has(k)) {
          details.push(`config/config.example.json 含未在 DEFAULT_CONFIG 定义的过期键：${k}`);
        }
      }
    } catch (e) {
      details.push(`config/config.example.json 解析失败：${(e as Error).message}`);
    }
  }

  return {
    name: 'toolchain-and-config',
    ok: details.length === 0,
    details: details.length ? details : ['Node >=24 / Python 3.13 / CI 验证步骤 / config.example.json 键契约全部对齐'],
  };
}

/** 归档目录说明与失效文档引用护栏：校验 docs/pr-reports/README.md 结构并拦截源码或文档指向已删除的 .md 路径。 */
export function checkArchiveAndDocReferences(root: string): GuardCheckResult {
  const details: string[] = [];

  const prReportsDir = join(root, 'docs', 'pr-reports');
  if (existsSync(prReportsDir)) {
    const readmePath = join(prReportsDir, 'README.md');
    if (!existsSync(readmePath)) {
      details.push('缺少 docs/pr-reports/README.md 归档目录说明');
    } else {
      const content = readFileSync(readmePath, 'utf8');
      for (const section of ['用途', '来源', '时间', '保留策略', '维护者']) {
        if (!content.includes(section)) details.push(`docs/pr-reports/README.md 缺少必填字段：${section}`);
      }
    }
  }

  const docRefRe = /\bdocs\/[A-Za-z0-9_./-]+\.md\b/g;
  const codeAndHtml = walkFiles(join(root, 'src'), ['.ts', '.js', '.html']);
  for (const file of codeAndHtml) {
    const rel = toPosix(relative(root, file));
    const text = readFileSync(file, 'utf8');
    for (const m of text.matchAll(docRefRe)) {
      const target = m[0];
      if (target.includes('<')) continue;
      if (!existsSync(join(root, target))) {
        details.push(`${rel} 引用了不存在的文档路径：${target}`);
      }
    }
  }

  const mdFiles = [
    join(root, 'AGENTS.md'),
    join(root, 'README.md'),
    ...walkFiles(join(root, 'docs'), ['.md']),
  ].filter((f, i, arr) => existsSync(f) && arr.indexOf(f) === i);
  const mdLinkRe = /\[[^\]]*\]\(([^)#?\s]+)\)/g;
  for (const mdFile of mdFiles) {
    const rel = toPosix(relative(root, mdFile));
    const text = readFileSync(mdFile, 'utf8');
    for (const m of text.matchAll(mdLinkRe)) {
      const href = m[1];
      if (/^(?:https?:|mailto:|file:|conversation:)/i.test(href) || href.includes('<')) continue;
      const resolved = resolve(dirname(mdFile), href);
      if (!existsSync(resolved)) {
        details.push(`${rel} 含失效的相对链接：${href}`);
      }
    }
  }

  return {
    name: 'archive-and-doc-refs',
    ok: details.length === 0,
    details: details.length ? details : [`已校验归档 README 元数据与 ${codeAndHtml.length + mdFiles.length} 个源码/文档文件的零悬空文档引用`],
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

  const contractsPath = join(root, 'docs', 'verification-contracts.json');
  if (!existsSync(contractsPath)) {
    details.push('缺少 docs/verification-contracts.json');
  } else {
    try {
      const contracts = JSON.parse(readFileSync(contractsPath, 'utf8')) as unknown;
      if (!Array.isArray(contracts) || !contracts.length) {
        details.push('docs/verification-contracts.json 必须为非空数组');
      } else {
        const coveredPaths = new Set<string>();
        for (const c of contracts) {
          if (c && typeof c === 'object' && Array.isArray((c as { paths?: unknown }).paths)) {
            for (const p of (c as { paths: unknown[] }).paths) {
              if (typeof p === 'string' && p.trim()) coveredPaths.add(toPosix(p.trim()));
            }
          }
        }
        for (const f of parsed.features) {
          const entries = (f.entryFiles ?? []).map(toPosix);
          if (entries.some(p => /^src\/.*\.ts$/.test(p)) && !entries.some(p => coveredPaths.has(p))) {
            details.push(`[${f.id}] 含 src/*.ts 入口但未在 docs/verification-contracts.json 登记任何视觉回归断言契约路径`);
          }
        }
      }
    } catch (e) {
      details.push(`docs/verification-contracts.json 解析失败：${(e as Error).message}`);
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
  opts: { baseRef?: string; headRef?: string; changedFiles?: string[] } = {},
): GuardCheckResult {
  const head = opts.headRef ?? 'HEAD';
  let baseline: string | undefined;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  let changed = opts.changedFiles;
  if (!changed) {
    const baseRef = opts.baseRef ?? 'origin/main';
    try {
      baseline = git('merge-base', baseRef, head).trim();
      changed = git('diff', '--no-renames', '--name-only', '-z', baseline, head).split('\0').filter(Boolean);
    } catch (e) {
      return { name: 'pr-report-gate', ok: false, details: [`无法读取相对 ${baseRef} 的变更文件：${(e as Error).message}`] };
    }
  }

  const touchesCode = changed.some(f => CODE_CHANGE_RE.test(f));
  if (!touchesCode && !changed.some(f => PR_REPORT_RE.test(f))) {
    return { name: 'pr-report-gate', ok: true, details: ['本次变更未涉及代码或评测，无需强制附加 E2E HTML'] };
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
  const scenarios = new Set<string>(), ids = new Set<string>();
  for (const rel of reports) {
    const abs = join(root, rel);
    if (!existsSync(abs)) {
      details.push(`PR 报告文件不存在：${rel}`);
      continue;
    }
    if (!lstatSync(abs).isFile()) { details.push(`${rel} 必须是普通文件`); continue; }
    if (baseline) {
      try { git('diff', '--quiet', head, '--', rel); }
      catch { details.push(`${rel} 工作区与提交不一致`); continue; }
    }
    const size = statSync(abs).size;
    if (size > MAX_PR_HTML_BYTES) {
      details.push(`${rel} 体积过大（${size} > ${MAX_PR_HTML_BYTES} 字节）`);
      continue;
    }
    const html = readFileSync(abs, 'utf8');
    if (!DATA_IMAGE_RE.test(html)) details.push(`${rel} 缺少内嵌截图（data:image/...），不符合自包含视觉回归要求`);

    const stripped = html.replace(DATA_IMAGE_RE, 'data:image/stripped');
    if (PERSONAL_PATH_RE.test(stripped)) details.push(`${rel} 含未脱敏的个人绝对路径`);

    const report = inspectReport(html);
    details.push(...report.errors.map(e => `${rel} ${e}`));
    for (const id of report.ids) ids.add(id);
    for (const scenario of report.scenarios) scenarios.add(scenario);
    if (baseline && !report.errors.length) {
      try {
        const before = git('rev-parse', '--verify', report.before + '^{commit}').trim();
        const after = git('rev-parse', '--verify', report.after + '^{commit}').trim();
        if (before !== baseline || before === after) details.push(`${rel} 报告基线与本次变更不符`);
        git('merge-base', '--is-ancestor', after, head);
        git('diff', '--quiet', after, head, '--', '.', ':(exclude)docs/pr-reports/**');
      } catch {
        details.push(`${rel} 未找到被测提交或归档后代码已有变更，请重新实测`);
      }
    }
  }

  // Requirements from the merge base still apply when this PR edits or deletes its own checklist.
  const policy = 'docs/verification-contracts.json';
  if (baseline) {
    try {
      const sources: string[] = [];
      if (git('ls-tree', '--name-only', baseline, '--', policy).trim()) sources.push(git('show', baseline + ':' + policy));
      if (changed.includes(policy)) sources.push(git('show', head + ':' + policy));
      for (const source of new Set(sources)) {
        const contracts = JSON.parse(source);
        if (!Array.isArray(contracts) || !contracts.length) throw Error();
        for (const c of contracts) {
          if (!Array.isArray(c.paths) || !c.paths.length || !Array.isArray(c.assertions) || !c.assertions.length ||
              ![...c.paths, ...c.assertions, c.scenario].every(x => typeof x === 'string' && x.trim())) throw Error();
          if (!c.paths.some((path: string) => changed!.includes(path))) continue;
          if (!scenarios.has(c.scenario)) details.push(`缺少规定场景 ${c.scenario}`);
          for (const id of c.assertions) if (!ids.has(id)) details.push(`缺少规定断言 ${id}`);
        }
      }
    } catch { details.push(`无法读取有效的 ${policy}`); }
  }
  return {
    name: 'pr-report-gate',
    ok: details.length === 0,
    details: details.length ? details : [`已通过 PR 门禁校验：${reports.join(', ')}`],
  };
}

export interface RemotePrGateOptions {
  pr: number;
  repo?: string;
  expectedHeadSha?: string;
  requireVerifier?: boolean;
  requireDistinctAuthor?: boolean;
  onlyVerifier?: boolean;
  execGh?: (args: string[]) => string;
}

export interface RemotePrGateResult extends GuardCheckResult {
  pr: number;
  unresolvedReviewThreads: number | null;
  headSha: string | null;
  verifyPassed: boolean;
  verifierVerdict: VerifierVerdict;
  verifierAgent: string | null;
  verifierCommentUrl: string | null;
  labels: string[];
  prTitle: string | null;
}

const REMOTE_PR_GRAPHQL = `query($owner:String!, $name:String!, $number:Int!, $threadsAfter:String, $checksAfter:String, $commentsAfter:String) {
  repository(owner:$owner, name:$name) {
    pullRequest(number:$number) {
      number
      title
      body
      author { login }
      headRefOid
      labels(first:100) { nodes { name } }
      reviewThreads(first:100, after:$threadsAfter) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { isResolved }
      }
      comments(first:100, after:$commentsAfter) {
        totalCount
        pageInfo { hasNextPage endCursor }
        nodes { id url body createdAt author { login } authorAssociation }
      }
      commits(last:1) {
        nodes {
          commit {
            oid
            statusCheckRollup {
              contexts(first:100, after:$checksAfter) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  __typename
                  ... on CheckRun { name status conclusion }
                  ... on StatusContext { context state }
                }
              }
            }
          }
        }
      }
    }
  }
}`;

export function resolveGitHubRepo(root: string, explicitRepo?: string): { owner: string; name: string } | undefined {
  if (explicitRepo) {
    const m = explicitRepo.trim().match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
    return m ? { owner: m[1], name: m[2] } : undefined;
  }
  try {
    const url = execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const m = url.match(/github\.com[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/);
    return m ? { owner: m[1], name: m[2] } : undefined;
  } catch {
    return undefined;
  }
}

/** 远端 PR 门禁（fail-closed）：锁定单次提交 SHA，全量分页核验未解决审查线程为 0 且最新提交 CI verify 全通过。 */
export function checkRemotePrGate(root: string, opts: RemotePrGateOptions): RemotePrGateResult {
  const onlyVerifier = opts.onlyVerifier === true;
  const requireVerifier = onlyVerifier || (opts.requireVerifier ?? true);
  const fail = (msg: string, extra: Partial<RemotePrGateResult> = {}): RemotePrGateResult => ({
    name: 'pr-remote-gate',
    ok: false,
    details: [msg],
    pr: opts.pr,
    unresolvedReviewThreads: null,
    headSha: null,
    verifyPassed: false,
    verifierVerdict: null,
    verifierAgent: null,
    verifierCommentUrl: null,
    labels: [],
    prTitle: null,
    ...extra,
  });

  if (!Number.isInteger(opts.pr) || opts.pr <= 0) {
    return fail(`PR 编号无效：${String(opts.pr)}`);
  }
  const repo = resolveGitHubRepo(root, opts.repo);
  if (!repo) {
    return fail('无法识别远端 GitHub 仓库（可用 --repo owner/name 显式指定）');
  }

  const runGh = opts.execGh ?? ((args: string[]) => execFileSync('gh', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 20_000,
  }));

  const queryPage = (cursors: { threadsAfter?: string; checksAfter?: string; commentsAfter?: string }): any => {
    const args = [
      'api', 'graphql',
      '-F', `owner=${repo.owner}`,
      '-F', `name=${repo.name}`,
      '-F', `number=${opts.pr}`,
      ...(cursors.threadsAfter ? ['-F', `threadsAfter=${cursors.threadsAfter}`] : []),
      ...(cursors.checksAfter ? ['-F', `checksAfter=${cursors.checksAfter}`] : []),
      ...(cursors.commentsAfter ? ['-F', `commentsAfter=${cursors.commentsAfter}`] : []),
      '-f', `query=${REMOTE_PR_GRAPHQL}`,
    ];
    let raw: string;
    try {
      raw = runGh(args);
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string | Buffer };
      if (e?.code === 'ENOENT') {
        throw new Error('未找到 gh CLI，无法校验远端 PR 状态（请先安装并登录 gh）');
      }
      const stderr = typeof e?.stderr === 'string' ? e.stderr : Buffer.isBuffer(e?.stderr) ? e.stderr.toString('utf8') : '';
      const detail = (stderr || e?.message || '未知错误').split('\n').map(s => s.trim()).filter(Boolean)[0] ?? '未知错误';
      throw new Error(`调用 gh api graphql 查询 PR #${opts.pr} 失败：${detail}`);
    }
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`gh api graphql 返回非合法 JSON，无法校验 PR #${opts.pr}`);
    }
    if (Array.isArray(parsed?.errors) && parsed.errors.length > 0) {
      const msg = parsed.errors.map((e: any) => e?.message ?? String(e)).join('；');
      throw new Error(`GitHub GraphQL 返回错误（PR #${opts.pr}）：${msg}`);
    }
    return parsed?.data?.repository?.pullRequest ?? null;
  };

  const validSha = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{7,40}$/i.test(v);
  const validatePageIdentity = (prData: any, lockedSha?: string): { headSha: string; commit: any } => {
    if (!prData) throw new Error(`远端仓库 ${repo.owner}/${repo.name} 未找到 PR #${opts.pr}`);
    if (!validSha(prData.headRefOid)) {
      throw new Error(`PR #${opts.pr} 响应缺少有效的 headRefOid，拒绝放行`);
    }
    const latestCommit = prData.commits?.nodes?.[0]?.commit;
    if (!validSha(latestCommit?.oid)) {
      throw new Error(`PR #${opts.pr} 响应缺少最新提交 commit.oid，拒绝放行`);
    }
    if (prData.headRefOid !== latestCommit.oid) {
      throw new Error(`PR #${opts.pr} headRefOid（${prData.headRefOid.slice(0, 7)}）与最新提交 commit.oid（${latestCommit.oid.slice(0, 7)}）不一致`);
    }
    if (lockedSha && prData.headRefOid !== lockedSha) {
      throw new Error(`PR #${opts.pr} 在分页校验期间发生新提交（${lockedSha.slice(0, 7)} -> ${prData.headRefOid.slice(0, 7)}），请重新运行门禁`);
    }
    return { headSha: prData.headRefOid, commit: latestCommit };
  };

  const readThreadsPage = (prData: any): { unresolved: number; count: number; hasNextPage: boolean; endCursor?: string; totalCount: number } => {
    const rt = prData.reviewThreads;
    if (!rt || !Array.isArray(rt.nodes) || typeof rt.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error(`PR #${opts.pr} 响应缺少完整的 reviewThreads 分页数据，拒绝放行`);
    }
    const unresolvedCount = rt.nodes.filter((n: any) => n?.isResolved !== true).length;
    if (rt.pageInfo.hasNextPage && (typeof rt.pageInfo.endCursor !== 'string' || !rt.pageInfo.endCursor)) {
      throw new Error(`PR #${opts.pr} 审查线程分页游标缺失，拒绝放行`);
    }
    if (typeof rt.totalCount !== 'number' || !Number.isInteger(rt.totalCount) || rt.totalCount < 0) {
      throw new Error(`PR #${opts.pr} 响应缺少有效的 reviewThreads.totalCount，拒绝放行`);
    }
    return { unresolved: unresolvedCount, count: rt.nodes.length, hasNextPage: rt.pageInfo.hasNextPage, endCursor: rt.pageInfo.endCursor, totalCount: rt.totalCount };
  };

  const readCommentsPage = (prData: any): { nodes: VerifierCommentNode[]; hasNextPage: boolean; endCursor?: string; totalCount: number } => {
    const cm = prData.comments;
    if (!cm || !Array.isArray(cm.nodes) || typeof cm.pageInfo?.hasNextPage !== 'boolean') throw new Error(`PR #${opts.pr} 响应缺少完整的 comments 分页数据，拒绝放行`);
    if (typeof cm.totalCount !== 'number' || !Number.isInteger(cm.totalCount) || cm.totalCount < 0) throw new Error(`PR #${opts.pr} 响应缺少有效的 comments.totalCount，拒绝放行`);
    if (cm.pageInfo.hasNextPage && (typeof cm.pageInfo.endCursor !== 'string' || !cm.pageInfo.endCursor)) throw new Error(`PR #${opts.pr} PR 评论分页游标缺失，拒绝放行`);
    return { nodes: cm.nodes, hasNextPage: cm.pageInfo.hasNextPage, endCursor: cm.pageInfo.endCursor, totalCount: cm.totalCount };
  };

  const isVerifyContext = (c: Record<string, unknown>): boolean =>
    (c?.__typename === 'CheckRun' && c.name === 'verify')
    || (c?.__typename === 'StatusContext' && c.context === 'verify')
    || (!c?.__typename && (c?.name === 'verify' || c?.context === 'verify'));

  const verifyFingerprint = (nodes: Array<Record<string, unknown>>): string =>
    JSON.stringify(
      nodes
        .filter(isVerifyContext)
        .map(c => ({
          t: c.__typename ?? '',
          n: c.name ?? c.context ?? '',
          s: c.status ?? c.state ?? '',
          c: c.conclusion ?? '',
        })),
    );

  const readContextsPage = (commit: any): { nodes: Array<Record<string, unknown>>; hasNextPage: boolean; endCursor?: string } => {
    const ctx = commit?.statusCheckRollup?.contexts;
    if (!ctx || !Array.isArray(ctx.nodes) || typeof ctx.pageInfo?.hasNextPage !== 'boolean') {
      throw new Error(`PR #${opts.pr} 响应缺少完整的 statusCheckRollup.contexts 数据，拒绝放行`);
    }
    if (ctx.pageInfo.hasNextPage && (typeof ctx.pageInfo.endCursor !== 'string' || !ctx.pageInfo.endCursor)) {
      throw new Error(`PR #${opts.pr} 状态检查分页游标缺失，拒绝放行`);
    }
    return { nodes: ctx.nodes as Array<Record<string, unknown>>, hasNextPage: ctx.pageInfo.hasNextPage, endCursor: ctx.pageInfo.endCursor };
  };

  let lockedSha = '';
  let unresolved = 0;
  let fetchedThreads = 0;
  let prBody = '';
  let prTitle: string | null = null;
  let prAuthor: string | null = null;
  let labels: string[] = [];
  const allContexts: Array<Record<string, unknown>> = [];
  const allComments: VerifierCommentNode[] = [];
  const seenCommentKeys = new Set<string>();
  const pushComments = (nodes: VerifierCommentNode[]) => {
    for (const c of nodes) {
      const key = (typeof c.id === 'string' && c.id) || (typeof c.url === 'string' && c.url) || '';
      if (!key) throw new Error(`PR #${opts.pr} 评论响应缺少唯一标识 id/url，拒绝放行`);
      if (seenCommentKeys.has(key)) throw new Error(`PR #${opts.pr} 在分页校验期间检测到重复评论条目（${key}），拒绝放行`);
      seenCommentKeys.add(key);
      allComments.push(c);
    }
  };
  try {
    const page0 = queryPage({});
    const id0 = validatePageIdentity(page0);
    lockedSha = id0.headSha;
    prBody = typeof page0.body === 'string' ? page0.body : '';
    prTitle = typeof page0.title === 'string' ? page0.title : null;
    prAuthor = typeof page0.author?.login === 'string' ? page0.author.login : null;
    labels = Array.isArray(page0.labels?.nodes) ? page0.labels.nodes.map((l: any) => (typeof l?.name === 'string' ? l.name : '')).filter(Boolean) : [];
    const threads0 = readThreadsPage(page0);
    unresolved += threads0.unresolved;
    fetchedThreads += threads0.count;
    const checks0 = readContextsPage(id0.commit);
    const page0FullHadVerify = !checks0.hasNextPage && checks0.nodes.some(isVerifyContext);
    const page0VerifyFp = verifyFingerprint(checks0.nodes);
    allContexts.push(...checks0.nodes);
    const comments0 = readCommentsPage(page0);
    pushComments(comments0.nodes);

    const assertCommentsSnap = (next: any) => {
      const cmSnap = readCommentsPage(next);
      if (cmSnap.totalCount !== comments0.totalCount || cmSnap.hasNextPage !== comments0.hasNextPage) throw new Error(`PR #${opts.pr} 在分页校验期间 PR 评论总数或分页状态发生变化，请重新运行门禁`);
    };

    let threadsCursor = threads0.hasNextPage ? threads0.endCursor : undefined;
    for (let page = 1; threadsCursor && page < 20; page++) {
      const next = queryPage({ threadsAfter: threadsCursor });
      const idN = validatePageIdentity(next, lockedSha);
      const tPage = readThreadsPage(next);
      if (tPage.totalCount !== threads0.totalCount) {
        throw new Error(`PR #${opts.pr} 在分页校验期间审查评论总数发生变化（${threads0.totalCount} -> ${tPage.totalCount}），请重新运行门禁`);
      }
      unresolved += tPage.unresolved;
      fetchedThreads += tPage.count;
      // 翻审查线程页时同步校验最新提交检查与评论快照
      const cSnap = readContextsPage(idN.commit);
      if (cSnap.hasNextPage !== checks0.hasNextPage) {
        throw new Error(`PR #${opts.pr} 在分页校验期间状态检查分页状态发生变化（可能新增检查项），请重新运行门禁`);
      }
      if (page0FullHadVerify && !cSnap.hasNextPage && !cSnap.nodes.some(isVerifyContext)) {
        throw new Error(`PR #${opts.pr} 在分页校验期间 CI verify 检查从完整状态快照中消失，请重新运行门禁`);
      }
      if (verifyFingerprint(cSnap.nodes) !== page0VerifyFp) {
        throw new Error(`PR #${opts.pr} 在分页校验期间首页 CI verify 检查快照发生漂移，请重新运行门禁`);
      }
      assertCommentsSnap(next);
      allContexts.push(...cSnap.nodes);
      threadsCursor = tPage.hasNextPage ? tPage.endCursor : undefined;
    }
    if (threadsCursor) {
      return fail(`PR #${opts.pr} 审查线程页数超过上限，无法确认全部线程已解决`, { headSha: lockedSha, labels, prTitle });
    }
    if (fetchedThreads !== threads0.totalCount) {
      return fail(`PR #${opts.pr} 审查评论线程总数（${threads0.totalCount}）与实际拉取条数（${fetchedThreads}）不一致，拒绝放行`, { headSha: lockedSha, labels, prTitle });
    }

    let checksCursor = checks0.hasNextPage ? checks0.endCursor : undefined;
    for (let page = 1; checksCursor && page < 20; page++) {
      const next = queryPage({ checksAfter: checksCursor });
      const idN = validatePageIdentity(next, lockedSha);
      const tSnap = readThreadsPage(next);
      if (tSnap.unresolved !== threads0.unresolved) {
        return fail(`PR #${opts.pr} 在分页校验期间检测到 ${tSnap.unresolved} 条未解决审查评论线程（要求为 0）`, {
          headSha: lockedSha, unresolvedReviewThreads: tSnap.unresolved, labels, prTitle,
        });
      }
      if (tSnap.totalCount !== threads0.totalCount) {
        throw new Error(`PR #${opts.pr} 在分页校验期间审查评论总数发生变化（${threads0.totalCount} -> ${tSnap.totalCount}），请重新运行门禁`);
      }
      if (tSnap.hasNextPage !== threads0.hasNextPage) {
        throw new Error(`PR #${opts.pr} 在分页校验期间审查评论线程分页状态发生变化（可能新增未解决线程），请重新运行门禁`);
      }
      assertCommentsSnap(next);
      const cPage = readContextsPage(idN.commit);
      allContexts.push(...cPage.nodes);
      checksCursor = cPage.hasNextPage ? cPage.endCursor : undefined;
    }
    if (checksCursor) {
      return fail(`PR #${opts.pr} 状态检查页数超过上限，无法确认全部 CI 检查已通过`, { headSha: lockedSha, unresolvedReviewThreads: unresolved, labels, prTitle });
    }

    let commentsCursor = comments0.hasNextPage ? comments0.endCursor : undefined;
    for (let page = 1; commentsCursor && page < 20; page++) {
      const next = queryPage({ commentsAfter: commentsCursor });
      const idN = validatePageIdentity(next, lockedSha);
      const tSnap = readThreadsPage(next);
      if (tSnap.unresolved !== threads0.unresolved || tSnap.totalCount !== threads0.totalCount || tSnap.hasNextPage !== threads0.hasNextPage) throw new Error(`PR #${opts.pr} 在分页校验期间审查评论线程状态发生变化，请重新运行门禁`);
      const cSnap = readContextsPage(idN.commit);
      if (cSnap.hasNextPage !== checks0.hasNextPage || verifyFingerprint(cSnap.nodes) !== page0VerifyFp || (page0FullHadVerify && !cSnap.hasNextPage && !cSnap.nodes.some(isVerifyContext))) throw new Error(`PR #${opts.pr} 在分页校验期间状态检查快照发生漂移，请重新运行门禁`);
      const cmPage = readCommentsPage(next);
      if (cmPage.totalCount !== comments0.totalCount) throw new Error(`PR #${opts.pr} 在分页校验期间 PR 评论总数发生变化（${comments0.totalCount} -> ${cmPage.totalCount}），请重新运行门禁`);
      pushComments(cmPage.nodes);
      commentsCursor = cmPage.hasNextPage ? cmPage.endCursor : undefined;
    }
    if (commentsCursor) return fail(`PR #${opts.pr} 评论页数超过上限，无法确认全部验收签章`, { headSha: lockedSha, unresolvedReviewThreads: unresolved, labels, prTitle });
    if (seenCommentKeys.size !== comments0.totalCount) return fail(`PR #${opts.pr} PR 评论总数（${comments0.totalCount}）与实际去重拉取条数（${seenCommentKeys.size}）不一致，拒绝放行`, { headSha: lockedSha, unresolvedReviewThreads: unresolved, labels, prTitle });
  } catch (err) {
    return fail((err as Error).message, { headSha: lockedSha || null, labels, prTitle });
  }

  const shortSha = lockedSha.slice(0, 7);
  const problems: string[] = [];
  if (opts.expectedHeadSha && lockedSha !== opts.expectedHeadSha) {
    problems.push(`本地校验提交（${opts.expectedHeadSha.slice(0, 7)}）与远端 PR #${opts.pr} HEAD（${shortSha}）不一致；请同步提交或使用 --remote-only 仅校验远端 PR`);
  }
  const verifyEntries = allContexts.filter(isVerifyContext);
  let verifyPassed = verifyEntries.length > 0 && verifyEntries.every(c => {
    if (c.__typename === 'StatusContext' || ('context' in c && !('status' in c))) {
      return c.state === 'SUCCESS';
    }
    return c.status === 'COMPLETED' && c.conclusion === 'SUCCESS';
  });
  if (!onlyVerifier) {
    if (unresolved > 0) {
      problems.push(`PR #${opts.pr} 仍有 ${unresolved} 条未解决审查评论线程（要求为 0）`);
    }
    if (verifyEntries.length === 0) {
      problems.push(`PR #${opts.pr} 最新提交（${shortSha}）未找到 CI verify 检查`);
    } else if (!verifyPassed) {
      const failed = verifyEntries.filter(c => {
        if (c.__typename === 'StatusContext' || ('context' in c && !('status' in c))) {
          return c.state !== 'SUCCESS';
        }
        return !(c.status === 'COMPLETED' && c.conclusion === 'SUCCESS');
      });
      const states = failed.map(c =>
        'state' in c ? `state=${String(c.state)}` : `status=${String(c.status)},conclusion=${String(c.conclusion ?? 'null')}`,
      ).join('；');
      problems.push(`PR #${opts.pr} 最新提交（${shortSha}）CI verify 未通过（${states}）`);
    }
    problems.push(...validatePrBodyContract(prBody));
  }
  const verifier = evaluateVerifierComments(allComments, lockedSha, {
    prAuthor,
    requireDistinctAuthor: opts.requireDistinctAuthor,
  });
  if (requireVerifier && verifier.verdict !== 'PASS' && verifier.verdict !== 'PASS+NOTES') {
    const why = verifier.invalidReason
      ?? (verifier.hasStaleOnly ? `仅找到旧提交签章，未找到针对当前 HEAD（${lockedSha}）的新签章` : `未找到针对当前 HEAD（${lockedSha}）的独立非作者验收签章`);
    problems.push(`PR #${opts.pr} 独立非作者验收签章未通过：${why}。请独立验收官在 PR 评论写入 <!-- pa-non-author-verifier:v1 sha=${lockedSha} agent=<agent_id> --> 与独立行 Verdict: PASS（或 PASS+NOTES）；作者提测自检可加 --no-require-verifier`);
  }

  return {
    name: 'pr-remote-gate',
    ok: problems.length === 0,
    details: problems.length
      ? problems
      : [onlyVerifier
          ? `PR #${opts.pr} 独立验收签章通过：HEAD（${shortSha}），独立验收官（${verifier.agent}）签章 ${verifier.verdict}`
          : `PR #${opts.pr} 远端门禁通过：未解决审查线程 0，最新提交（${shortSha}）CI verify 已通过${requireVerifier ? `，独立验收官（${verifier.agent}）签章 ${verifier.verdict}` : '（已显式跳过独立验收签章校验）'}`],
    pr: opts.pr,
    unresolvedReviewThreads: unresolved,
    headSha: lockedSha,
    verifyPassed,
    verifierVerdict: verifier.verdict,
    verifierAgent: verifier.agent,
    verifierCommentUrl: verifier.commentUrl,
    labels,
    prTitle,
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
export function scanRegexEnd(code: string, start: number): number {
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

/** 去除注释与字符串/模板字面量/正则字面量，仅保留代码骨架；preserveLines=true 时保留换行与列偏移。 */
function stripCodeInternal(code: string, preserveLines: boolean): string {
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
  const maskSpan = (from: number, to: number): string => {
    if (!preserveLines) return ' ';
    let s = '';
    for (let k = from; k < to; k++) s += code[k] === '\n' ? '\n' : ' ';
    return s;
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
  const endValue = (from: number, to: number): void => { out += maskSpan(from, to); prevSig = ')'; prevWord = ''; identIsProperty = false; afterDot = false; };
  while (i < n) {
    const c = code[i];
    const next = code[i + 1];
    if (c === '/' && next === '/') { const start = i; while (i < n && code[i] !== '\n') i++; out += maskSpan(start, i); continue; }
    if (c === '/' && next === '*') { const start = i; i += 2; while (i < n && !(code[i] === '*' && code[i + 1] === '/')) i++; i = Math.min(n, i + 2); out += maskSpan(start, i); continue; }
    if (c === "'" || c === '"' || c === '`') {
      const start = i;
      const quote = c; i++;
      while (i < n) {
        if (code[i] === '\\') { i += 2; continue; }
        if (code[i] === quote) { i++; break; }
        i++;
      }
      endValue(start, Math.min(n, i));
      continue;
    }
    if (c === '/' && regexAllowed()) {
      const end = scanRegexEnd(code, i);
      if (end > i) { const start = i; i = end; endValue(start, i); continue; }
      // 未找到合法收尾（如遇换行）→ 回落按除号处理，避免误吞后续代码。
    }
    pushCode(c);
    i++;
  }
  return out;
}

function stripCode(code: string): string {
  return stripCodeInternal(code, false);
}

/** 去除注释、字符串、模板与正则字面量但严格保留原始换行与列号，供源码级静态扫描准确定位行号。 */
export function stripCodePreserveLines(code: string): string {
  return stripCodeInternal(code, true);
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
    checkSafetyInvariants(root),
    checkBenchmarkSuites(root),
    checkToolchainAndConfigContract(root),
    checkArchiveAndDocReferences(root),
    checkFeatureMap(root),
    checkSigttinReadline(root),
    checkFts5Launcher(root),
    checkTestsWeixinIsolation(root),
    checkNoSilentCatch(root),
    checkSilentCatchCeiling(root),
    checkNoNewAnyEscape(root),
    checkNoHardcodedAppPlaybook(root),
  ];
  return { ok: checks.every(c => c.ok), checks };
}
