import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

export type AntiRotStatus = 'clean' | 'drift_detected' | 'blocked';
export type AntiRotCategory =
  | 'blocked_prerequisite' | 'missing_path' | 'invalid_subcommand'
  | 'invalid_npm_script' | 'cli_doc_drift' | 'cli_test_drift'
  | 'ci_gate_missing' | 'feature_map_drift';

export interface AntiRotFinding {
  category: AntiRotCategory; file: string; line?: number; ref?: string; message: string;
}
export interface AntiRotResult {
  name: 'anti-rot'; status: AntiRotStatus; ok: boolean; checkedAt: string;
  scannedFiles: string[]; registeredSubcommands: string[]; findings: AntiRotFinding[]; summary: string;
}

const CORE_FILES = [
  'package.json', 'src/verify/cli.ts', 'AGENTS.md',
  'docs/ACCEPTANCE_CONSTITUTION.md', 'docs/SHIPPING_PLAYBOOK.md',
  'docs/feature-map.json', '.github/workflows/ci.yml',
] as const;
const PLAYBOOK_CMDS = new Set(['pr-gate', 'html-check', 'live-gate', 'anti-rot']);
const VERIFY_SUB_RE = /\bsub\s*===\s*['"]([a-z][a-z0-9-]*)['"]/g;
const PA_VERIFY_RE = /(?:(?:\.\/bin\/)?pa|src\/main\.ts)\s+verify\s+([a-z][a-z0-9-]*)/g;
const NPM_RUN_RE = /\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g;
const MD_LINK_RE = /\[[^\]]*\]\(([^)#?\s]+)(?:[#?][^)\s]*)?\)/g;
const REPO_PATH_RE = /(?:^|[\s`"'(（\[:=])((?:src|scripts|docs|test|bin|config|benchmarks|\.github)\/[A-Za-z0-9_./*<>{}$-]+)/g;
const toPosix = (p: string): string => p.split('\\').join('/');

function walkExt(dir: string, pred: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkExt(full, pred));
    else if (pred(e.name)) out.push(full);
  }
  return out.sort();
}

function readSafe(abs: string): { ok: true; text: string } | { ok: false; err: string } {
  try { return { ok: true, text: readFileSync(abs, 'utf8') }; }
  catch (e) { return { ok: false, err: (e as Error).message }; }
}

/** 每日验证防腐只读巡检：校验文档、技能、feature-map、CLI 子命令、测试基线与 CI 门禁零漂移。 */
export function runAntiRot(root: string, opts: { now?: () => Date } = {}): AntiRotResult {
  const checkedAt = (opts.now ?? (() => new Date()))().toISOString();
  const findings: AntiRotFinding[] = [];
  const scannedFiles: string[] = [];

  for (const rel of CORE_FILES) {
    if (!existsSync(join(root, rel))) findings.push({ category: 'blocked_prerequisite', file: rel, message: `缺少防腐巡检核心文件：${rel}` });
  }
  if (findings.length) {
    return { name: 'anti-rot', status: 'blocked', ok: false, checkedAt, scannedFiles, registeredSubcommands: [], findings, summary: `缺少 ${findings.length} 个核心契约文件，无法完成防腐巡检。` };
  }

  const pkgRd = readSafe(join(root, 'package.json'));
  const cliRd = readSafe(join(root, 'src/verify/cli.ts'));
  if (!pkgRd.ok || !cliRd.ok) {
    findings.push({ category: 'blocked_prerequisite', file: !pkgRd.ok ? 'package.json' : 'src/verify/cli.ts', message: `无法读取核心文件：${!pkgRd.ok ? pkgRd.err : !cliRd.ok ? cliRd.err : ''}` });
    return { name: 'anti-rot', status: 'blocked', ok: false, checkedAt, scannedFiles, registeredSubcommands: [], findings, summary: '核心文件不可读，防腐巡检受阻。' };
  }
  let npmScripts: Record<string, string>;
  try { npmScripts = (JSON.parse(pkgRd.text) as { scripts?: Record<string, string> }).scripts ?? {}; }
  catch (e) {
    findings.push({ category: 'blocked_prerequisite', file: 'package.json', message: `package.json 解析失败：${(e as Error).message}` });
    return { name: 'anti-rot', status: 'blocked', ok: false, checkedAt, scannedFiles, registeredSubcommands: [], findings, summary: 'package.json 无法解析，防腐巡检受阻。' };
  }

  const registeredSubcommands = [...new Set([...cliRd.text.matchAll(VERIFY_SUB_RE)].map(m => m[1]).filter(s => s !== 'help'))];
  const regSet = new Set(registeredSubcommands);
  const skillFiles = [join(root, '.claude', 'skills'), join(root, '.agents', 'skills'), join(root, 'skills')]
    .flatMap(d => walkExt(d, n => n.endsWith('.md'))).map(f => toPosix(relative(root, f)));
  const targets = [
    'AGENTS.md', 'docs/ACCEPTANCE_CONSTITUTION.md', 'docs/SHIPPING_PLAYBOOK.md',
    ...(existsSync(join(root, 'docs/verification.md')) ? ['docs/verification.md'] : []),
    '.github/workflows/ci.yml', ...skillFiles,
  ];
  const texts = new Map<string, string>();

  for (const rel of targets) {
    scannedFiles.push(rel);
    const rd = readSafe(join(root, rel));
    if (!rd.ok) { findings.push({ category: 'missing_path', file: rel, message: `无法读取文件：${rd.err}` }); continue; }
    texts.set(rel, rd.text);
    const lines = rd.text.split('\n'); const isMd = rel.endsWith('.md');
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]; const ln = i + 1;
      if (isMd) {
        for (const m of line.matchAll(MD_LINK_RE)) {
          const href = m[1];
          if (/^(?:https?:|mailto:|file:|conversation:)/i.test(href) || /[<>*{}$]/.test(href)) continue;
          if (!existsSync(resolve(dirname(join(root, rel)), href))) findings.push({ category: 'missing_path', file: rel, line: ln, ref: href, message: `相对链接指向不存在的目标：${href}` });
        }
      }
      for (const m of line.matchAll(REPO_PATH_RE)) {
        const ref = m[1].replace(/[.,;:!?)'"`）\]。，；：]+$/, '');
        if (!ref || /[<>*{}$]/.test(ref)) continue;
        if (!existsSync(join(root, ref))) findings.push({ category: 'missing_path', file: rel, line: ln, ref, message: `引用了当前仓库不存在的路径：${ref}` });
      }
      for (const m of line.matchAll(PA_VERIFY_RE)) {
        if (m[1] !== 'help' && !regSet.has(m[1])) findings.push({ category: 'invalid_subcommand', file: rel, line: ln, ref: m[1], message: `引用了未在 src/verify/cli.ts 注册的 verify 子命令：pa verify ${m[1]}` });
      }
      for (const m of line.matchAll(NPM_RUN_RE)) {
        if (!(m[1] in npmScripts)) findings.push({ category: 'invalid_npm_script', file: rel, line: ln, ref: m[1], message: `引用了 package.json 不存在的 npm script：npm run ${m[1]}` });
      }
    }
  }

  const playbook = texts.get('docs/SHIPPING_PLAYBOOK.md') ?? '';
  const allDocs = `${playbook}\n${texts.get('docs/verification.md') ?? ''}`;
  const testBlob = walkExt(join(root, 'test'), n => /\.(?:test|spec)\.[cm]?[jt]s$/.test(n))
    .map(f => { const r = readSafe(f); return r.ok ? r.text : ''; }).join('\n');
  for (const sub of registeredSubcommands) {
    const mustPlaybook = PLAYBOOK_CMDS.has(sub);
    if (!cliRd.text.includes(`pa verify ${sub}`)) {
      findings.push({ category: 'cli_doc_drift', file: 'src/verify/cli.ts', ref: sub, message: `已注册子命令 pa verify ${sub} 未在 CLI 帮助文案中登记` });
    }
    if (!(allDocs.includes(`verify ${sub}`) || allDocs.includes(`verify:${sub}`)) || (mustPlaybook && !playbook.includes(`verify ${sub}`))) {
      findings.push({ category: 'cli_doc_drift', file: 'src/verify/cli.ts', ref: sub, message: `已注册子命令 pa verify ${sub} 未同步登记到${mustPlaybook ? ' docs/SHIPPING_PLAYBOOK.md' : '验证文档'}` });
    }
    if (!testBlob.includes(sub)) findings.push({ category: 'cli_test_drift', file: 'src/verify/cli.ts', ref: sub, message: `已注册子命令 pa verify ${sub} 缺少 test/ 测试基线覆盖` });
  }

  const checkJsonPaths = (rel: string, extract: (v: unknown) => string[]) => {
    scannedFiles.push(rel);
    const rd = readSafe(join(root, rel));
    if (!rd.ok) { findings.push({ category: 'feature_map_drift', file: rel, message: `读取失败：${rd.err}` }); return; }
    try {
      for (const p of extract(JSON.parse(rd.text))) {
        if (!existsSync(join(root, p))) findings.push({ category: 'feature_map_drift', file: rel, ref: p, message: `${rel} 引用了不存在的文件：${p}` });
      }
    } catch (e) { findings.push({ category: 'feature_map_drift', file: rel, message: `JSON 解析失败：${(e as Error).message}` }); }
  };
  checkJsonPaths('docs/feature-map.json', v => ((v as { features?: Array<{ entryFiles?: string[]; tests?: string[] }> }).features ?? []).flatMap(f => [...(f.entryFiles ?? []), ...(f.tests ?? [])]));
  if (existsSync(join(root, 'docs/verification-contracts.json'))) {
    checkJsonPaths('docs/verification-contracts.json', v => (Array.isArray(v) ? v : []).flatMap((x: { paths?: string[] }) => x.paths ?? []));
  }

  const ci = texts.get('.github/workflows/ci.yml') ?? '';
  const hasVerify = /\bnpm\s+run\s+verify(?=$|[\s&|;'"`])/.test(ci)
    || ['npm run typecheck', 'npm run verify:guards', 'npm run verify:smoke', 'npm run verify:mutations', 'npm test'].every(s => ci.includes(s));
  if (!hasVerify) findings.push({ category: 'ci_gate_missing', file: '.github/workflows/ci.yml', ref: 'npm run verify', message: 'CI 工作流缺少核心验证门禁（npm run verify 或完整 typecheck/guards/smoke/mutations/test 步骤）' });
  if (!ci.includes('pr-gate')) findings.push({ category: 'ci_gate_missing', file: '.github/workflows/ci.yml', ref: 'pr-gate', message: 'CI 工作流缺少 PR 硬门禁步骤（verify pr-gate）' });
  if (!ci.includes('scripts/mobile') || !ci.includes('unittest')) findings.push({ category: 'ci_gate_missing', file: '.github/workflows/ci.yml', ref: 'scripts/mobile', message: 'CI 工作流缺少 Python mobile 单测门禁步骤' });

  const status: AntiRotStatus = findings.length ? 'drift_detected' : 'clean';
  return {
    name: 'anti-rot', status, ok: status === 'clean', checkedAt, scannedFiles, registeredSubcommands, findings,
    summary: status === 'clean'
      ? `每日防腐只读巡检通过：已核查 ${scannedFiles.length} 个契约/文档/CI 文件与 ${registeredSubcommands.length} 个 verify 子命令，零漂移。`
      : `检测到 ${findings.length} 处验证防腐漂移（涉及 ${[...new Set(findings.map(f => f.file))].join(', ')}）。`,
  };
}
