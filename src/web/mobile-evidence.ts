// 共享视觉证据筛选器：从 mobile run 的产物目录中挑选 1-3 张最有决策价值的非私密彩色截图，
// 同时服务 /lab 主工作台任务卡与 /lab/live 全双工图文流。
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { PRIVATE_MOBILE_EVIDENCE } from '../mobile/runtime.ts';
import { readArtifactJson } from '../mobile/artifacts.ts';

export const EVIDENCE_RUN_RE = /^\d{4}-\d{2}-\d{2}T[\dTZ.-]+-[a-f0-9]{8}$/;
export const EVIDENCE_FRAME_RE = /^(?:\d{3}-[a-z-]+|final|evidence)\.png$/;
const PNG_MAGIC = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
// 息屏纯黑 PNG 通常在 10–25 KB 左右；有真实界面内容的截图一般远大于此阈值。
const LIKELY_BLANK_PNG_BYTES = 26 * 1024;

export interface VisualEvidenceItem {
  runId: string;
  file: string;
  url: string;
  label: string;
  bytes: number;
}

interface CandidateFrame {
  file: string;
  bytes: number;
  order: number;
  isFinal: boolean;
  label: string;
  priority: number;
}

function inferFrameLabel(dir: string, file: string): { label: string; priority: number } {
  if (file === 'final.png') return { label: '最终页面', priority: 100 };
  if (file === 'evidence.png') return { label: '关键证据页', priority: 95 };

  // 尝试读取同名 UI 快照 JSON（如 004-ui.json / 004-step.json）以推断页面类型（菜品/评论/门店/购物车）
  const prefix = file.match(/^(\d{3})-/)?.[1];
  let hintText = '';
  if (prefix) {
    for (const suffix of [`${prefix}-ui.json`, `${prefix}-state.json`, `${prefix}-step.json`]) {
      const p = join(dir, suffix);
      if (!existsSync(p)) continue;
      try {
        const st = statSync(p);
        if (st.isFile() && st.size <= 512 * 1024) {
          hintText = readFileSync(p, 'utf8').slice(0, 6000);
          break;
        }
      } catch { /* ignore */ }
    }
  }

  if (/(?:评价|评论|口碑|差评|好评|网友推荐|评分)/u.test(hintText)) return { label: '用户评价页', priority: 85 };
  if (/(?:招牌|推荐菜|菜品|菜单|点菜|加入购物车|选规格|月售)/u.test(hintText)) return { label: '菜品与菜单页', priority: 82 };
  if (/(?:购物车|去结算|已选商品|订单确认)/u.test(hintText)) return { label: '购物车确认页', priority: 88 };
  if (/(?:人均|营业中|距你|公里|米|排队|等位)/u.test(hintText)) return { label: '门店详情页', priority: 75 };

  const stepMatch = file.match(/^(\d{3})-([a-z-]+)\.png$/);
  if (stepMatch) {
    const num = Number(stepMatch[1]);
    return { label: `过程画面 #${num}`, priority: num <= 1 ? 10 : 50 };
  }
  return { label: '页面截图', priority: 40 };
}

function isValidPngFile(fullPath: string): { ok: boolean; bytes: number } {
  try {
    const st = statSync(fullPath);
    if (!st.isFile() || st.size < 8 || st.size > 16 * 1024 * 1024) return { ok: false, bytes: 0 };
    const head = readFileSync(fullPath).subarray(0, 8);
    if (!head.equals(PNG_MAGIC)) return { ok: false, bytes: 0 };
    return { ok: true, bytes: st.size };
  } catch {
    return { ok: false, bytes: 0 };
  }
}

/** 安全读取单个 run 里的合法非私密 PNG 字节，供 /api/live/evidence 等端点复用。 */
export function readSafeEvidencePng(
  artifactRoot: string,
  runId: string,
  file: string,
  holdFile?: string,
): { bytes: Buffer; at: string } {
  if (!EVIDENCE_RUN_RE.test(runId) || !EVIDENCE_FRAME_RE.test(file)) {
    throw new Error('证据路径无效');
  }
  const root = realpathSync(artifactRoot);
  const dir = join(root, runId);
  const full = join(dir, file);
  if (realpathSync(dir) !== dir || realpathSync(full) !== full || !full.startsWith(root + sep)) {
    throw new Error('证据路径无效');
  }
  if (existsSync(join(dir, PRIVATE_MOBILE_EVIDENCE)) || (holdFile && existsSync(holdFile))) {
    throw new Error('当前画面涉及私密内容，已自动保护');
  }
  const st = statSync(full);
  if (!st.isFile() || st.size > 16 * 1024 * 1024) throw new Error('证据文件无效');
  const bytes = readFileSync(full);
  if (!bytes.subarray(0, 8).equals(PNG_MAGIC)) throw new Error('证据文件无效');
  return { bytes, at: st.mtime.toISOString() };
}

/**
 * 从单个 mobile run 目录智能筛选 1–maxItems 张高价值非私密截图：
 * - 跳过受保护（private-evidence）的 run；
 * - 优先排除纯黑/空白帧；
 * - 保留最终页（final.png / evidence.png），再按语义优先级 + 视觉信息密度挑中间关键帧（菜品/评论/门店页）。
 */
export function selectRunEvidence(
  artifactRoot: string,
  runId: string,
  opts: { maxItems?: number; urlPrefix?: string; isProtected?: boolean; holdFile?: string } = {},
): VisualEvidenceItem[] {
  const maxItems = Math.max(1, Math.min(6, opts.maxItems ?? 3));
  const urlPrefix = opts.urlPrefix ?? '/api/lab/evidence';
  if (!EVIDENCE_RUN_RE.test(runId) || opts.isProtected) return [];
  const dir = join(artifactRoot, runId);
  if (!existsSync(dir)) return [];
  const req = readArtifactJson(join(dir, 'request.json'));
  if (req?.expectedPackage === 'com.tencent.mm' || req?.appName === '微信' || req?.switchApps?.length || req?.switchAppNames?.length) return [];
  if (existsSync(join(dir, PRIVATE_MOBILE_EVIDENCE)) || (opts.holdFile && existsSync(opts.holdFile))) return [];

  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => EVIDENCE_FRAME_RE.test(f)).sort();
  } catch {
    return [];
  }
  if (!files.length) return [];

  const candidates: CandidateFrame[] = [];
  files.forEach((file, idx) => {
    const check = isValidPngFile(join(dir, file));
    if (!check.ok) return;
    const { label, priority } = inferFrameLabel(dir, file);
    const isFinal = file === 'final.png' || file === 'evidence.png';
    candidates.push({
      file,
      bytes: check.bytes,
      order: isFinal ? 10_000 + idx : idx,
      isFinal,
      label,
      priority,
    });
  });
  if (!candidates.length) return [];

  // 若存在非黑屏帧，自动过滤疑似纯黑/空帧
  const rich = candidates.filter((c) => c.bytes >= LIKELY_BLANK_PNG_BYTES);
  const pool = rich.length > 0 ? rich : candidates;

  if (pool.length <= maxItems) {
    return pool
      .sort((a, b) => a.order - b.order)
      .map((c) => ({ runId, file: c.file, url: `${urlPrefix}/${runId}/${c.file}`, label: c.label, bytes: c.bytes }));
  }

  const picked: CandidateFrame[] = [];
  const take = (item: CandidateFrame | undefined) => {
    if (item && !picked.some((p) => p.file === item.file)) picked.push(item);
  };

  // 1. 优先锁定最终页（或按时间最后一张）
  const finalFrame = pool.find((c) => c.file === 'final.png')
    ?? pool.find((c) => c.file === 'evidence.png')
    ?? pool[pool.length - 1];
  take(finalFrame);
  // Preserve matched cross-page evidence even if adjacent frames are small.
  // Only match files already validated for this particular public run.
  const hints = readArtifactJson(join(dir, 'result.json'))?.evidenceFrames;
  if (Array.isArray(hints)) {
    for (const name of hints.slice(-6).reverse()) {
      if (picked.length >= maxItems) break;
      take(pool.find(c => c.file === name));
    }
  }

  // 2. 从剩余帧中按「语义优先级 + 文件信息密度」挑选，同时尽量避开与已选帧相邻重复的截图
  const remaining = pool
    .filter((c) => c.file !== finalFrame.file)
    .sort((a, b) => (b.priority - a.priority) || (b.bytes - a.bytes) || (b.order - a.order));

  for (const cand of remaining) {
    if (picked.length >= maxItems) break;
    // 跳过首步启动过渡画面（除非没别的可选）
    if (cand.order === 0 && remaining.length > maxItems) continue;
    // 尽量避免和已选中间帧紧挨着重复
    const tooClose = picked.some((p) => !p.isFinal && Math.abs(p.order - cand.order) <= 1);
    if (tooClose && remaining.length > maxItems + 1) continue;
    take(cand);
  }
  for (const cand of remaining) {
    if (picked.length >= maxItems) break;
    take(cand);
  }

  return picked
    .sort((a, b) => a.order - b.order)
    .map((c) => ({ runId, file: c.file, url: `${urlPrefix}/${runId}/${c.file}`, label: c.label, bytes: c.bytes }));
}

/** 按 traceId 或 requestId 查找对应 mobile run 并筛选关键视觉截图。 */
export function findRunEvidenceByTrace(
  artifactRoot: string,
  match: { traceId?: string; requestId?: string },
  opts: { maxItems?: number; urlPrefix?: string; holdFile?: string } = {},
): { runId: string; summary?: string; items: VisualEvidenceItem[] } | undefined {
  if (!existsSync(artifactRoot) || (!match.traceId && !match.requestId)) return undefined;
  let dirs: string[];
  try {
    dirs = readdirSync(artifactRoot).filter((n) => EVIDENCE_RUN_RE.test(n)).sort().reverse().slice(0, 80);
  } catch {
    return undefined;
  }
  for (const runId of dirs) {
    const dir = join(artifactRoot, runId);
    const req = readArtifactJson(join(dir, 'request.json'));
    if (!req) continue;
    const hitTrace = match.traceId && (req.traceId === match.traceId || req.runId === match.traceId);
    const hitReq = match.requestId && req.requestId === match.requestId;
    if (!hitTrace && !hitReq) continue;
    const items = selectRunEvidence(artifactRoot, runId, opts);
    if (!items.length) return undefined;
    const res = readArtifactJson(join(dir, 'result.json'));
    return {
      runId,
      summary: typeof res?.summary === 'string' ? res.summary : undefined,
      items,
    };
  }
  return undefined;
}

/** 返回最近一次非私密、含有效非黑屏截图的 mobile run 证据，供熄屏状态兜底展示。 */
export function latestValidRunEvidence(
  artifactRoot: string,
  opts: { maxItems?: number; urlPrefix?: string; holdFile?: string } = {},
): { runId: string; summary?: string; items: VisualEvidenceItem[] } | undefined {
  if (!existsSync(artifactRoot)) return undefined;
  let dirs: string[];
  try {
    dirs = readdirSync(artifactRoot).filter((n) => EVIDENCE_RUN_RE.test(n)).sort().reverse().slice(0, 30);
  } catch {
    return undefined;
  }
  for (const runId of dirs) {
    const items = selectRunEvidence(artifactRoot, runId, opts);
    if (!items.length) continue;
    const res = readArtifactJson(join(artifactRoot, runId, 'result.json'));
    return {
      runId,
      summary: typeof res?.summary === 'string' ? res.summary : undefined,
      items,
    };
  }
  return undefined;
}

/** Only the local task detail page may read verified WeChat messages. The
 * polling path checks metadata only. Never fall back to another attempt. */
export function wechatResultFile(root: string, traceId: string | undefined, holdFile: string): string | undefined {
  if (!traceId || existsSync(holdFile)) return;
  try {
    const base = realpathSync(root);
    for (const name of readdirSync(base).filter(s => EVIDENCE_RUN_RE.test(s)).sort().reverse()) {
      const dir = join(base, name);
      if (realpathSync(dir) !== dir) continue;
      const req = readArtifactJson(join(dir,'request.json'));
      if (req?.traceId !== traceId) continue;
      if (req.expectedPackage !== 'com.tencent.mm' || req.mode !== 'preview' ||
          req.writeAction || !req.liveLookup || existsSync(join(dir,PRIVATE_MOBILE_EVIDENCE))) return;
      const meta = readArtifactJson(join(dir,'result.json'));
      if (meta?.status !== 'preview_ready' || meta.submitted !== false || !Number.isInteger(meta.wechatMessagesCount) ||
          meta.wechatMessagesCount < 1 || meta.wechatMessagesCount > 10) return;
      const file = join(dir,'wechat-result.json');
      if (realpathSync(file) !== file) return;
      const st = statSync(file);
      if (!st.isFile() || st.nlink !== 1 || st.size > 65536 || (st.mode & 0o077) !== 0) return;
      return file;
    }
  } catch { return; }
}

export function readWechatResult(file: string): string | undefined {
  const data = readArtifactJson(file);
  return typeof data?.text === 'string' && data.text.trim() ? data.text : undefined;
}
