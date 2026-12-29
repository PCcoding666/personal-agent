import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
export type AntiRotStatus = 'clean' | 'drift_detected' | 'blocked';
export type AntiRotCategory = 'blocked_prerequisite' | 'missing_path' | 'invalid_subcommand' | 'invalid_npm_script' | 'cli_doc_drift' | 'cli_test_drift' | 'ci_gate_missing' | 'feature_map_drift';
export interface AntiRotFinding { category: AntiRotCategory; file: string; line?: number; ref?: string; message: string }
export interface AntiRotResult { name: 'anti-rot'; status: AntiRotStatus; ok: boolean; checkedAt: string; scannedFiles: string[]; registeredSubcommands: string[]; findings: AntiRotFinding[]; summary: string }
const CORE_FILES = ['package.json', 'src/verify/cli.ts', 'AGENTS.md', 'docs/ACCEPTANCE_CONSTITUTION.md', 'docs/SHIPPING_PLAYBOOK.md', 'docs/feature-map.json', '.github/workflows/ci.yml'] as const;
const PLAYBOOK_CMDS = new Set(['pr-gate', 'html-check', 'live-gate', 'anti-rot']);
const VERIFY_SUB_RE = /\bsub\s*===\s*['"]([a-z][a-z0-9-]*)['"]/g, PA_VERIFY_RE = /(?:(?:\.\/bin\/)?pa|src\/main\.ts)\s+verify\s+([a-z][a-z0-9-]*)/g;
const NPM_RUN_RE = /\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g, MD_LINK_RE = /\[[^\]]*\]\(([^)#?\s]+)(?:[#?][^)\s]*)?\)/g;
const REPO_PATH_RE = /(?:^|[\s`"'(（\[:=])((?:src|scripts|docs|test|bin|config|benchmarks|\.github)\/[A-Za-z0-9_./*<>{}$-]+)/g;
const CONT_ERR_LINE_RE = /^\s*(?:-\s+)?continue-on-error\s*:\s*(.*)$/i, IF_LINE_RE = /^\s*(?:-\s+)?if\s*:\s*(.*)$/i;
const SAFE_PR_IF_RE = /^(?:true|success\(\)|always\(\)|(?:success\(\)\s*&&\s*)?github\.event_name\s*==\s*['"]pull_request['"])$/i;
const toPosix = (p: string): string => p.split('\\').join('/');
const readSafe = (abs: string): { ok: true; text: string } | { ok: false; err: string } => { try { return { ok: true, text: readFileSync(abs, 'utf8') }; } catch (e) { return { ok: false, err: (e as Error).message }; } };
function walkExt(dir: string, pred: (name: string) => boolean): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) { const full = join(dir, e.name); if (e.isDirectory()) out.push(...walkExt(full, pred)); else if (pred(e.name)) out.push(full); }
  return out.sort();
}

function stripHashComment(line: string): string {
  for (let i = 0, q = ''; i < line.length; i++) {
    const c = line[i];
    if (q) { if (c === '\\' && q === '"') { i++; continue; } if (c === q) q = ''; continue; }
    if (c === "'" || c === '"') { q = c; continue; }
    if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}

function isNonBlockingCond(line: string): boolean {
  const cm = line.match(CONT_ERR_LINE_RE);
  if (cm) return !/^['"]?(?:\$\{\{\s*)?false(?:\s*\}\})?['"]?$/i.test(cm[1].trim());
  const im = line.match(IF_LINE_RE);
  if (!im) return false;
  const expr = im[1].trim().replace(/^(['"])(.*)\1$/, '$2').replace(/^\$\{\{\s*|\s*\}\}$/g, '').trim();
  return !SAFE_PR_IF_RE.test(expr);
}

/** 解析 CI workflow 顶层 on:pull_request（须覆盖 main）与 jobs.verify 有效阻断执行的命令列表。 */
function inspectCiWorkflow(ciText: string): { hasPrTrigger: boolean; cmds: string[] } {
  const lines = ciText.split('\n').map(stripHashComment).filter(l => l.trim().length > 0), indOf = (s: string) => s.match(/^(\s*)/)?.[1].length ?? 0;
  let hasPrTrigger = false, inOn = false, inJobs = false, inVerify = false, verifyIndent = -1;
  const onLines: string[] = [], verifyLines: string[] = [];
  for (const raw of lines) {
    const ind = indOf(raw), trim = raw.trim();
    if (ind === 0) { inOn = /^on\s*:/.test(trim); inJobs = /^jobs\s*:/.test(trim); inVerify = false; if (inOn && /\bpull_request\b/.test(trim)) hasPrTrigger = true; continue; }
    if (inOn) onLines.push(raw);
    if (inJobs) { if (!inVerify && /^verify\s*:/.test(trim)) { inVerify = true; verifyIndent = ind; } else if (inVerify) { if (ind <= verifyIndent) inVerify = false; else verifyLines.push(raw); } }
  }
  const prIdx = onLines.findIndex(l => /^\s*(?:-\s+)?pull_request(?:\s*:|\s*$)/.test(l));
  if (prIdx >= 0) {
    const prInd = indOf(onLines[prIdx]), prSub: string[] = [];
    for (let i = prIdx + 1; i < onLines.length && indOf(onLines[i]) > prInd; i++) prSub.push(onLines[i]);
    const readList = (key: string): string[] | null => {
      const re = new RegExp(`^\\s*${key}\\s*:\\s*`), kIdx = prSub.findIndex(l => re.test(l));
      if (kIdx < 0) return null;
      const kInd = indOf(prSub[kIdx]), rest = prSub[kIdx].replace(re, '').trim(), stripQ = (s: string) => s.trim().replace(/^(['"])(.*)\1$/, '$2');
      if (rest.startsWith('[')) return rest.slice(1, rest.lastIndexOf(']')).split(',').map(stripQ).filter(Boolean);
      if (rest) return [stripQ(rest)];
      const items: string[] = [];
      for (let j = kIdx + 1; j < prSub.length && indOf(prSub[j]) > kInd; j++) { const m = prSub[j].match(/^\s*-\s+(.+)$/); if (m) items.push(stripQ(m[1])); }
      return items;
    };
    const branches = readList('branches'), ignored = readList('branches-ignore'), coversMain = (xs: string[]) => xs.some(b => b === 'main' || b === '*' || b === '**') && !xs.includes('!main');
    hasPrTrigger = (!branches || coversMain(branches)) && (!ignored || !coversMain(ignored));
  }
  const stepsIdx = verifyLines.findIndex(l => /^\s*steps\s*:/.test(l)), stepsInd = stepsIdx >= 0 ? indOf(verifyLines[stepsIdx]) : -1;
  if (stepsIdx < 0 || verifyLines.some(l => indOf(l) <= stepsInd && isNonBlockingCond(l))) return { hasPrTrigger, cmds: [] };
  const steps: string[][] = []; let cur: string[] | null = null, stepIndent = -1;
  for (const raw of verifyLines.slice(stepsIdx + 1)) {
    const ind = indOf(raw), isItem = /^\s*-\s+/.test(raw);
    if (isItem && (stepIndent < 0 || ind <= stepIndent)) { if (cur) steps.push(cur); cur = [raw]; stepIndent = ind; }
    else if (cur && ind > stepIndent) cur.push(raw); else if (cur && !isItem && ind <= stepIndent) { steps.push(cur); cur = null; stepIndent = -1; }
  }
  if (cur) steps.push(cur);
  const cmds: string[] = [];
  for (const blk of steps) {
    if (blk.some(isNonBlockingCond)) continue;
    for (let i = 0; i < blk.length; i++) {
      const m = blk[i].match(/^(\s*)(?:-\s+)?run\s*:\s*(.*)$/);
      if (!m) continue;
      const val = m[2].trim(), runLines: string[] = [];
      if (/^[|>][+-]?$/.test(val)) { for (let j = i + 1; j < blk.length && indOf(blk[j]) > m[1].length; j++) { runLines.push(blk[j].trim()); i = j; } }
      else if (val) runLines.push(val);
      for (let stopped = false, r = 0; r < runLines.length && !stopped; r++) for (const seg of runLines[r].split(/\s*(?:&&|;)\s*/)) {
        if (seg.includes('||')) continue;
        const c = seg.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, '');
        if (!c) continue;
        if (/^(?:exit|return|false)\b/.test(c)) { stopped = true; break; }
        cmds.push(c);
      }
    }
  }
  return { hasPrTrigger, cmds };
}

/** 每日验证防腐只读巡检：校验文档、技能、feature-map、CLI 子命令、测试基线与 CI 门禁零漂移。 */
export function runAntiRot(root: string, opts: { now?: () => Date } = {}): AntiRotResult {
  const checkedAt = (opts.now ?? (() => new Date()))().toISOString(), findings: AntiRotFinding[] = [], scannedFiles: string[] = [];
  const blocked = (summary: string): AntiRotResult => ({ name: 'anti-rot', status: 'blocked', ok: false, checkedAt, scannedFiles, registeredSubcommands: [], findings, summary });
  for (const rel of CORE_FILES) if (!existsSync(join(root, rel))) findings.push({ category: 'blocked_prerequisite', file: rel, message: `缺少防腐巡检核心文件：${rel}` });
  if (findings.length) return blocked(`缺少 ${findings.length} 个核心契约文件，无法完成防腐巡检。`);
  const pkgRd = readSafe(join(root, 'package.json')), cliRd = readSafe(join(root, 'src/verify/cli.ts'));
  if (!pkgRd.ok || !cliRd.ok) { findings.push({ category: 'blocked_prerequisite', file: !pkgRd.ok ? 'package.json' : 'src/verify/cli.ts', message: `无法读取核心文件：${!pkgRd.ok ? pkgRd.err : !cliRd.ok ? cliRd.err : ''}` }); return blocked('核心文件不可读，防腐巡检受阻。'); }
  let npmScripts: Record<string, string>;
  try { npmScripts = (JSON.parse(pkgRd.text) as { scripts?: Record<string, string> }).scripts ?? {}; }
  catch (e) { findings.push({ category: 'blocked_prerequisite', file: 'package.json', message: `package.json 解析失败：${(e as Error).message}` }); return blocked('package.json 无法解析，防腐巡检受阻。'); }

  const registeredSubcommands = [...new Set([...cliRd.text.matchAll(VERIFY_SUB_RE)].map(m => m[1]).filter(s => s !== 'help'))], regSet = new Set(registeredSubcommands);
  const skillFiles = [join(root, '.claude', 'skills'), join(root, '.agents', 'skills'), join(root, 'skills')].flatMap(d => walkExt(d, n => n.endsWith('.md'))).map(f => toPosix(relative(root, f)));
  const targets = ['AGENTS.md', 'docs/ACCEPTANCE_CONSTITUTION.md', 'docs/SHIPPING_PLAYBOOK.md', ...(existsSync(join(root, 'docs/verification.md')) ? ['docs/verification.md'] : []), '.github/workflows/ci.yml', ...skillFiles];
  const texts = new Map<string, string>();
  for (const rel of targets) {
    scannedFiles.push(rel); const rd = readSafe(join(root, rel));
    if (!rd.ok) { findings.push({ category: 'missing_path', file: rel, message: `无法读取文件：${rd.err}` }); continue; }
    texts.set(rel, rd.text);
    const lines = rd.text.split('\n'), isMd = rel.endsWith('.md'), isYaml = /\.ya?ml$/.test(rel);
    for (let i = 0; i < lines.length; i++) {
      const line = isYaml ? stripHashComment(lines[i]) : lines[i], ln = i + 1;
      if (!line.trim()) continue;
      if (isMd) for (const m of line.matchAll(MD_LINK_RE)) { const href = m[1]; if (!/^(?:https?:|mailto:|file:|conversation:)/i.test(href) && !/[<>*{}$]/.test(href) && !existsSync(resolve(dirname(join(root, rel)), href))) findings.push({ category: 'missing_path', file: rel, line: ln, ref: href, message: `相对链接指向不存在的目标：${href}` }); }
      for (const m of line.matchAll(REPO_PATH_RE)) { const ref = m[1].replace(/[.,;:!?)'"`）\]。，；：]+$/, ''); if (ref && !/[<>*{}$]/.test(ref) && !existsSync(join(root, ref))) findings.push({ category: 'missing_path', file: rel, line: ln, ref, message: `引用了当前仓库不存在的路径：${ref}` }); }
      for (const m of line.matchAll(PA_VERIFY_RE)) if (m[1] !== 'help' && !regSet.has(m[1])) findings.push({ category: 'invalid_subcommand', file: rel, line: ln, ref: m[1], message: `引用了未在 src/verify/cli.ts 注册的 verify 子命令：pa verify ${m[1]}` });
      for (const m of line.matchAll(NPM_RUN_RE)) if (!(m[1] in npmScripts)) findings.push({ category: 'invalid_npm_script', file: rel, line: ln, ref: m[1], message: `引用了 package.json 不存在的 npm script：npm run ${m[1]}` });
    }
  }

  const playbook = texts.get('docs/SHIPPING_PLAYBOOK.md') ?? '', allDocs = `${playbook}\n${texts.get('docs/verification.md') ?? ''}`;
  const testBlob = walkExt(join(root, 'test'), n => /\.(?:test|spec)\.[cm]?[jt]s$/.test(n)).map(f => { const r = readSafe(f); return r.ok ? r.text.replace(/^\s*\/\/.*$/gm, '') : ''; }).join('\n');
  for (const sub of registeredSubcommands) {
    const mustPlaybook = PLAYBOOK_CMDS.has(sub);
    if (!cliRd.text.includes(`pa verify ${sub}`)) findings.push({ category: 'cli_doc_drift', file: 'src/verify/cli.ts', ref: sub, message: `已注册子命令 pa verify ${sub} 未在 CLI 帮助文案中登记` });
    if (!(allDocs.includes(`verify ${sub}`) || allDocs.includes(`verify:${sub}`)) || (mustPlaybook && !playbook.includes(`verify ${sub}`))) findings.push({ category: 'cli_doc_drift', file: 'src/verify/cli.ts', ref: sub, message: `已注册子命令 pa verify ${sub} 未同步登记到${mustPlaybook ? ' docs/SHIPPING_PLAYBOOK.md' : '验证文档'}` });
    if (!testBlob.includes(sub)) findings.push({ category: 'cli_test_drift', file: 'src/verify/cli.ts', ref: sub, message: `已注册子命令 pa verify ${sub} 缺少 test/ 测试基线覆盖` });
  }

  const checkJsonPaths = (rel: string, extract: (v: unknown) => string[]) => {
    scannedFiles.push(rel); const rd = readSafe(join(root, rel));
    if (!rd.ok) { findings.push({ category: 'feature_map_drift', file: rel, message: `读取失败：${rd.err}` }); return; }
    try { for (const p of extract(JSON.parse(rd.text))) if (!existsSync(join(root, p))) findings.push({ category: 'feature_map_drift', file: rel, ref: p, message: `${rel} 引用了不存在的文件：${p}` }); }
    catch (e) { findings.push({ category: 'feature_map_drift', file: rel, message: `JSON 解析失败：${(e as Error).message}` }); }
  };
  checkJsonPaths('docs/feature-map.json', v => ((v as { features?: Array<{ entryFiles?: string[]; tests?: string[] }> }).features ?? []).flatMap(f => [...(f.entryFiles ?? []), ...(f.tests ?? [])]));
  if (existsSync(join(root, 'docs/verification-contracts.json'))) checkJsonPaths('docs/verification-contracts.json', v => (Array.isArray(v) ? v : []).flatMap((x: { paths?: string[] }) => x.paths ?? []));

  const ci = inspectCiWorkflow(texts.get('.github/workflows/ci.yml') ?? ''), hasCmd = (re: RegExp) => ci.cmds.some(c => re.test(c));
  if (!ci.hasPrTrigger) findings.push({ category: 'ci_gate_missing', file: '.github/workflows/ci.yml', ref: 'pull_request', message: 'CI 工作流顶层 on 触发条件缺少 pull_request' });
  const hasVerify = hasCmd(/^npm\s+run\s+verify(?=$|\s)/) || [/^npm\s+run\s+typecheck(?=$|\s)/, /^npm\s+run\s+verify:guards(?=$|\s)/, /^npm\s+run\s+verify:smoke(?=$|\s)/, /^npm\s+run\s+verify:mutations(?=$|\s)/, /^npm\s+test(?=$|\s)/].every(hasCmd);
  if (!hasVerify) findings.push({ category: 'ci_gate_missing', file: '.github/workflows/ci.yml', ref: 'npm run verify', message: 'CI jobs.verify 有效阻断步骤缺少核心验证门禁（npm run verify 或完整 5 项步骤）' });
  if (!hasCmd(/^(?:node\b[^\n]*\bsrc\/main\.ts|(?:\.\/bin\/)?pa)\s+verify\s+pr-gate(?=$|\s)/)) findings.push({ category: 'ci_gate_missing', file: '.github/workflows/ci.yml', ref: 'pr-gate', message: 'CI jobs.verify 有效阻断步骤缺少 PR 硬门禁（verify pr-gate）' });
  if (!hasCmd(/^python[\d.]*\s+-m\s+unittest\b[^\n]*\bscripts\/mobile\b/)) findings.push({ category: 'ci_gate_missing', file: '.github/workflows/ci.yml', ref: 'scripts/mobile', message: 'CI jobs.verify 有效阻断步骤缺少 Python mobile 单测门禁' });

  const status: AntiRotStatus = findings.length ? 'drift_detected' : 'clean';
  return {
    name: 'anti-rot', status, ok: status === 'clean', checkedAt, scannedFiles, registeredSubcommands, findings,
    summary: status === 'clean' ? `每日防腐只读巡检通过：已核查 ${scannedFiles.length} 个契约/文档/CI 文件与 ${registeredSubcommands.length} 个 verify 子命令，零漂移。`
      : `检测到 ${findings.length} 处验证防腐漂移（涉及 ${[...new Set(findings.map(f => f.file))].join(', ')}）。`,
  };
}
