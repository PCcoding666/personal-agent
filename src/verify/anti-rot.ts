import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
export type AntiRotStatus = 'clean' | 'drift_detected' | 'blocked';
export type AntiRotCategory = 'blocked_prerequisite' | 'missing_path' | 'invalid_subcommand' | 'invalid_npm_script' | 'cli_doc_drift' | 'cli_test_drift' | 'ci_gate_missing' | 'feature_map_drift';
export interface AntiRotFinding { category: AntiRotCategory; file: string; line?: number; ref?: string; message: string }
export interface AntiRotResult { name: 'anti-rot'; status: AntiRotStatus; ok: boolean; checkedAt: string; scannedFiles: string[]; registeredSubcommands: string[]; findings: AntiRotFinding[]; summary: string }
const CORE_FILES = ['package.json', 'src/verify/cli.ts', 'AGENTS.md', 'docs/ACCEPTANCE_CONSTITUTION.md', 'docs/SHIPPING_PLAYBOOK.md', 'docs/feature-map.json', '.github/workflows/ci.yml'] as const;
const PLAYBOOK_CMDS = new Set(['pr-gate', 'html-check', 'live-gate', 'anti-rot', 'trust-metrics', 'audit-ledger']);
const VERIFY_SUB_RE = /\bsub\s*===\s*['"]([a-z][a-z0-9-]*)['"]/g, PA_VERIFY_RE = /(?:(?:\.\/bin\/)?pa|src\/main\.ts)\s+verify\s+([a-z][a-z0-9-]*)/g;
const NPM_RUN_RE = /\bnpm\s+run\s+([a-zA-Z0-9:_-]+)/g, MD_LINK_RE = /\[[^\]]*\]\(([^)#?\s]+)(?:[#?][^)\s]*)?\)/g;
const REPO_PATH_RE = /(?:^|[\s`"'(（\[:=])((?:src|scripts|docs|test|bin|config|benchmarks|\.github)\/[A-Za-z0-9_./*<>{}$-]+)/g;
const SAFE_PR_IF_RE = /^(?:true|success\(\)|always\(\)|(?:success\(\)\s*&&\s*)?github\.event_name\s*==\s*['"]pull_request['"])$/i;
const SAFE_NODE_FLAG_RE = /^--(?:no-warnings|no-deprecation|enable-source-maps|experimental-[a-z-]+|max-old-space-size=\d+)$/;
const UNVERIFIABLE_SHELL_RE = /[;|&<>`\\]|\$\(|^\s*(?:\[|set\s+[^\n]*\+e|set\s+\+o\s+errexit|(?:if|then|elif|else|fi|case|esac|while|until|for|trap|test|exit|return|false)\b)/m;
const YAML_KV_RE = /^(?:'([A-Za-z0-9_.-]+)'|"([A-Za-z0-9_.-]+)"|([A-Za-z0-9_.-]+))\s*:\s*(.*)$/;
const PY_YAML_SCRIPT = 'import json,sys,yaml\ndef n(x,t=False):\n if isinstance(x,dict): return {("on" if t and k is True else str(k)):n(v) for k,v in x.items()}\n return [n(i) for i in x] if isinstance(x,list) else x\nprint(json.dumps(n(yaml.safe_load(sys.stdin.read()),True)))';
const toPosix = (p: string): string => p.split('\\').join('/');
const readSafe = (abs: string): { ok: true; text: string } | { ok: false; err: string } => { try { return { ok: true, text: readFileSync(abs, 'utf8') }; } catch (e) { return { ok: false, err: (e as Error).message }; } };
const walkExt = (dir: string, pred: (n: string) => boolean): string[] => existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walkExt(join(dir, e.name), pred) : pred(e.name) ? [join(dir, e.name)] : []).sort() : [];
function stripHashComment(line: string): string {
  for (let i = 0, q = ''; i < line.length; i++) { const c = line[i]; if (q) { if (c === '\\' && q === '"') i++; else if (c === q) q = ''; } else if (c === "'" || c === '"') q = c; else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i); }
  return line;
}
function splitTop(s: string, sep: string): string[] {
  const out: string[] = []; let cur = '', q = '', d = 0;
  for (let i = 0; i < s.length; i++) { const c = s[i]; if (q) { cur += c; if (c === '\\' && q === '"' && i + 1 < s.length) cur += s[++i]; else if (c === q) q = ''; continue; } if (c === "'" || c === '"') { q = c; cur += c; continue; } if (c === '[' || c === '{') d++; else if (c === ']' || c === '}') d--; if (d === 0 && c === sep) { out.push(cur); cur = ''; } else cur += c; }
  return cur.trim() ? [...out, cur] : out;
}
function parseYamlScalar(raw: string): unknown {
  const s = raw.trim();
  if (!s || s === 'null' || s === '~') return null;
  if (s === 'true' || s === 'false') return s === 'true';
  if (s.startsWith('[') && s.endsWith(']')) return splitTop(s.slice(1, -1), ',').map(parseYamlScalar);
  if (s.startsWith('{') && s.endsWith('}')) { const o: Record<string, unknown> = {}; for (const p of splitTop(s.slice(1, -1), ',')) { const i = p.indexOf(':'); if (i > 0) o[String(parseYamlScalar(p.slice(0, i)))] = parseYamlScalar(p.slice(i + 1)); } return o; }
  if (s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s.startsWith('"') && s.endsWith('"') ? (() => { try { return JSON.parse(s); } catch { return s.slice(1, -1); } })() : s;
}
function parseYamlLite(text: string): Record<string, unknown> | null {
  const ls = text.split('\n').map(stripHashComment).filter(l => l.trim().length > 0), indOf = (s: string) => s.match(/^(\s*)/)?.[1].length ?? 0;
  const blk = (i: number, min: number): [unknown, number] => {
    if (i >= ls.length || indOf(ls[i]) < min) return [null, i];
    const base = indOf(ls[i]);
    const readVal = (o: Record<string, unknown>, k: string, v: string, li: number) => {
      if (/^[|>][+-]?$/.test(v.trim())) { const b: string[] = []; while (i + 1 < ls.length && indOf(ls[i + 1]) > li) b.push(ls[++i].trim()); o[k] = b.join('\n'); }
      else if (v.trim()) o[k] = parseYamlScalar(v);
      else if (i + 1 < ls.length && indOf(ls[i + 1]) > li) { const [sub, ni] = blk(i + 1, indOf(ls[i + 1])); o[k] = sub; i = ni - 1; }
      else o[k] = null;
    };
    const matchKv = (s: string) => { const m = s.match(YAML_KV_RE); return m ? [m[1] ?? m[2] ?? m[3], m[4]] as const : null; };
    if (/^\s*-\s/.test(ls[i])) {
      const arr: unknown[] = [];
      while (i < ls.length && indOf(ls[i]) === base && /^\s*-\s/.test(ls[i])) {
        const after = ls[i].slice(base + 2), kv = matchKv(after);
        if (kv) { const o: Record<string, unknown> = {}; readVal(o, kv[0], kv[1], base); i++; while (i < ls.length && indOf(ls[i]) > base) { const m = matchKv(ls[i].trim()); if (!m) break; readVal(o, m[0], m[1], indOf(ls[i])); i++; } arr.push(o); }
        else { arr.push(parseYamlScalar(after)); i++; }
      }
      return [arr, i];
    }
    const o: Record<string, unknown> = {};
    while (i < ls.length && indOf(ls[i]) === base) { const m = matchKv(ls[i].trim()); if (m) readVal(o, m[0], m[1], base); i++; }
    return [o, i];
  };
  const [doc] = blk(0, 0);
  return doc && typeof doc === 'object' && !Array.isArray(doc) ? (doc as Record<string, unknown>) : null;
}
function parseWorkflowYaml(text: string): Record<string, unknown> | null {
  const r = spawnSync('python3', ['-c', PY_YAML_SCRIPT], { input: text, encoding: 'utf8', timeout: 3000 });
  if (r.status === 0 && r.stdout.trim()) { try { const v = JSON.parse(r.stdout); return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null; } catch { return null; } }
  return (r.error || /ModuleNotFoundError|No module named/.test(r.stderr ?? '')) ? parseYamlLite(text) : null;
}
const isBlockingCond = (o: Record<string, unknown>): boolean => (o['continue-on-error'] === undefined || o['continue-on-error'] === false || o['continue-on-error'] === 'false') && (o.if === undefined ? true : typeof o.if === 'boolean' ? o.if === true : typeof o.if === 'string' && SAFE_PR_IF_RE.test(o.if.trim().replace(/^\$\{\{\s*|\s*\}\}$/g, '').trim()));
const toEnvMap = (v: unknown): Record<string, string> => v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, x == null ? '' : String(x)])) : {};
const splitArgs = (s: string): string[] => [...s.matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3]);
function inspectCiWorkflow(ciText: string): { hasPrTrigger: boolean; cmds: Array<{ cmd: string; env: Record<string, string> }> } {
  const doc = parseWorkflowYaml(ciText);
  if (!doc) return { hasPrTrigger: false, cmds: [] };
  const on = doc.on, toArr = (v: unknown): string[] | null => Array.isArray(v) ? v.map(String) : typeof v === 'string' ? [v] : null;
  let hasPrTrigger = on === 'pull_request' || (Array.isArray(on) && on.includes('pull_request'));
  if (!hasPrTrigger && on && typeof on === 'object' && !Array.isArray(on) && 'pull_request' in on) {
    const pr = (on as Record<string, unknown>).pull_request;
    if (pr === null || pr === undefined) hasPrTrigger = true;
    else if (typeof pr === 'object' && !Array.isArray(pr)) {
      const p = pr as Record<string, unknown>, br = toArr(p.branches), brIg = toArr(p['branches-ignore']), ty = toArr(p.types), pa = toArr(p.paths), paIg = toArr(p['paths-ignore']);
      const globMain = (pat: string) => new RegExp(`^${pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '.*').replace(/\*/g, '[^/]*').replace(/\?/g, '.')}$`).test('main');
      const coversMain = (xs: string[]) => xs.some(b => !b.startsWith('!') && globMain(b)) && !xs.some(b => b.startsWith('!') && globMain(b.slice(1)));
      hasPrTrigger = (!br || coversMain(br)) && (!brIg || !coversMain(brIg)) && (!ty || (ty.includes('opened') && ty.includes('synchronize'))) && (!pa || pa.some(x => x === '**' || x === '*')) && (!paIg || !paIg.some(x => x === '**' || x === '*' || x === '**/*' || /^(?:src|test|scripts|\.github)\/\*\*/.test(x)));
    }
  }
  const verify = ((doc.jobs as Record<string, unknown> | undefined)?.verify) as Record<string, unknown> | undefined;
  const hasCustomShell = (o: unknown): boolean => { const run = ((o as { defaults?: { run?: { shell?: unknown } } } | undefined)?.defaults)?.run; return Boolean(run && typeof run === 'object' && run.shell !== undefined && run.shell !== null); };
  if (!verify || typeof verify !== 'object' || !isBlockingCond(verify) || !Array.isArray(verify.steps) || hasCustomShell(doc) || hasCustomShell(verify)) return { hasPrTrigger, cmds: [] };
  const baseEnv = { ...toEnvMap(doc.env), ...toEnvMap(verify.env) }, cmds: Array<{ cmd: string; env: Record<string, string> }> = [];
  for (const step of verify.steps) {
    if (!step || typeof step !== 'object' || !isBlockingCond(step as Record<string, unknown>)) continue;
    const sObj = step as Record<string, unknown>, run = sObj.run;
    if (typeof run !== 'string' || (sObj.shell !== undefined && sObj.shell !== null)) continue;
    const runLines = run.split('\n').map(s => s.trim()).filter(s => s && !s.startsWith('#'));
    if (runLines.length !== 1 || UNVERIFIABLE_SHELL_RE.test(runLines[0])) continue;
    const env = { ...baseEnv, ...toEnvMap(sObj.env) }; let c = stripHashComment(runLines[0]).trim();
    for (let m: RegExpMatchArray | null; (m = c.match(/^([A-Za-z_][A-Za-z0-9_]*)=(?:'([^']*)'|"([^"]*)"|(\S+))\s+/)); ) { env[m[1]] = m[2] ?? m[3] ?? m[4]; c = c.slice(m[0].length); }
    if (c) cmds.push({ cmd: c, env });
  }
  return { hasPrTrigger, cmds };
}
function isPrGateCmd(c: string, env: Record<string, string>): boolean {
  const ts = splitArgs(c); let i = 0, base = 'origin/main', head = '';
  if (ts[0] === 'node') { for (i = 1; i < ts.length && ts[i].startsWith('-'); i++) if (!SAFE_NODE_FLAG_RE.test(ts[i])) return false; if (ts[i++] !== 'src/main.ts') return false; } else if (ts[0] === 'pa' || ts[0] === './bin/pa') i = 1; else return false;
  if (ts[i] !== 'verify' || ts[i + 1] !== 'pr-gate') return false;
  for (let j = i + 2; j < ts.length; j++) { const t = ts[j]; if (t === '--json' || t === '--no-require-verifier' || t.startsWith('--pr=')) continue; if (t === '--base' || t === '--head' || t === '--pr') { const v = ts[++j]; if (!v) return false; if (t === '--base') base = v; else if (t === '--head') head = v; } else if (t.startsWith('--base=')) base = t.slice(7); else if (t.startsWith('--head=')) head = t.slice(7); else return false; }
  const res = (v: string) => { const m = v.match(/^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/); return m ? (env[m[1]] ?? v) : v; }, norm = (v: string) => res(v).trim().replace(/^refs\/(?:heads|remotes\/origin)\/|^origin\//, '');
  const h = head ? res(head).trim() : 'HEAD';
  if (!h || (head && /^\$\{?[A-Za-z_]/.test(h) && !/^\$\{?(?:GITHUB_SHA|GITHUB_HEAD_REF)\}?$/.test(h)) || norm(base) === norm(h)) return false;
  return Boolean(norm(base));
}
function isMobileTestCmd(c: string): boolean {
  const ts = splitArgs(c); let hasStart = false;
  if (ts.length < 4 || !/^python(?:3(?:\.\d+)?)?$/.test(ts[0]) || ts[1] !== '-m' || ts[2] !== 'unittest' || ts[3] !== 'discover') return false;
  for (let i = 4; i < ts.length; i++) { const t = ts[i], n = ts[i + 1] ?? ''; if (t === '-v' || t === '--verbose') continue; if ((t === '-s' || t === '--start-directory') && n.replace(/\/+$/, '') === 'scripts/mobile') { hasStart = true; i++; } else if ((t === '-p' || t === '--pattern') && /^test_?\*\.py$/.test(n)) i++; else if ((t === '-t' || t === '--top-level-directory') && (n === '.' || n.replace(/\/+$/, '') === 'scripts/mobile')) i++; else return false; }
  return hasStart;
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
  const ci = inspectCiWorkflow(texts.get('.github/workflows/ci.yml') ?? ''), hasCmd = (re: RegExp) => ci.cmds.some(x => re.test(x.cmd));
  if (!ci.hasPrTrigger) findings.push({ category: 'ci_gate_missing', file: '.github/workflows/ci.yml', ref: 'pull_request', message: 'CI 工作流顶层 on.pull_request 触发条件缺失或未覆盖主分支正常 PR 路径' });
  const needSm = regSet.has('state-machines') || 'verify:state-machines' in npmScripts;
  const hasVerify = hasCmd(/^npm\s+run\s+verify$/) || [/^npm\s+run\s+typecheck$/, /^npm\s+run\s+verify:guards$/, ...(needSm ? [/^(?:npm\s+run\s+verify:state-machines|(?:node(?:\s+--no-(?:warnings|deprecation))*\s+src\/main\.ts|(?:\.\/bin\/)?pa)\s+verify\s+state-machines(?:\s+--json)?)$/] : []), /^npm\s+run\s+verify:smoke$/, /^npm\s+run\s+verify:mutations$/, /^npm\s+test$/].every(hasCmd);
  if (!hasVerify) findings.push({ category: 'ci_gate_missing', file: '.github/workflows/ci.yml', ref: 'npm run verify', message: `CI jobs.verify 有效阻断步骤缺少核心验证门禁（npm run verify 或完整${needSm ? '含 state-machines 的 6' : ' 5'} 项步骤）` });
  if (!ci.cmds.some(x => isPrGateCmd(x.cmd, x.env))) findings.push({ category: 'ci_gate_missing', file: '.github/workflows/ci.yml', ref: 'pr-gate', message: 'CI jobs.verify 有效阻断步骤缺少 PR 硬门禁（verify pr-gate）' });
  if (!ci.cmds.some(x => isMobileTestCmd(x.cmd))) findings.push({ category: 'ci_gate_missing', file: '.github/workflows/ci.yml', ref: 'scripts/mobile', message: 'CI jobs.verify 有效阻断步骤缺少 Python mobile 单测门禁' });
  const status: AntiRotStatus = findings.length ? 'drift_detected' : 'clean';
  return { name: 'anti-rot', status, ok: status === 'clean', checkedAt, scannedFiles, registeredSubcommands, findings, summary: status === 'clean' ? `每日防腐只读巡检通过：已核查 ${scannedFiles.length} 个契约/文档/CI 文件与 ${registeredSubcommands.length} 个 verify 子命令，零漂移。` : `检测到 ${findings.length} 处验证防腐漂移（涉及 ${[...new Set(findings.map(f => f.file))].join(', ')}）。` };
}
