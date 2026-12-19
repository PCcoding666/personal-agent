import { crc32 } from 'node:zlib';

// 严格解析静态证据。PR 门禁和浏览器自检均先验证同一份原始文件，不信任页面脚本修改后的 DOM。
type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function uniqueId(row: RecordValue, seen: Set<string>): boolean {
  if (typeof row.id !== 'string' || !row.id.trim() || seen.has(row.id.trim())) return false;
  seen.add(row.id.trim());
  return true;
}
// Structural check only. Chrome performs the actual decode during html-check.
function jpeg(bytes: Buffer) {
  if (bytes.length < 24 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return false;
  let frame = false;
  for (let pos = 2; pos + 4 < bytes.length;) {
    if (bytes[pos++] !== 0xff) return false;
    while (bytes[pos] === 0xff) pos++;
    if (pos + 3 > bytes.length) return false;
    const type = bytes[pos++];
    const size = bytes.readUInt16BE(pos);
    if (size < 2 || pos + size > bytes.length - 2) return false;
    if (type === 0xc0 || type === 0xc1 || type === 0xc2) {
      if (size < 11 || size !== 8 + bytes[pos + 7] * 3 || !bytes.readUInt16BE(pos + 3) || !bytes.readUInt16BE(pos + 5)) return false;
      frame = true;
    }
    if (type === 0xda) return frame && size >= 8 && pos + size < bytes.length - 2;
    pos += size;
  }
  return false;
}
function imageUri(value: unknown) {
  if (typeof value !== 'string') return false;
  const m = value.match(/^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!m) return false;
  const bytes = Buffer.from(m[2], 'base64');
  if (bytes.toString('base64') !== m[2]) return false;
  if (m[1] === 'jpeg') return jpeg(bytes);
  if (bytes.length < 45 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a' ||
      bytes.toString('ascii', 12, 16) !== 'IHDR' || !bytes.readUInt32BE(16) || !bytes.readUInt32BE(20)) return false;
  let hasData = false;
  for (let pos = 8; pos + 12 <= bytes.length;) {
    const end = pos + 8 + bytes.readUInt32BE(pos);
    if (end + 4 > bytes.length || bytes.readUInt32BE(end) !== crc32(bytes.subarray(pos + 4, end))) return false;
    const type = bytes.toString('ascii', pos + 4, pos + 8);
    if (type === 'IDAT') hasData = true;
    pos = end + 4;
    if (type === 'IEND') return hasData && pos === bytes.length;
  }
  return false;
}

export function inspectReport(html: string, single = false) {
  const errors: string[] = [];
  const images: string[] = [];
  const ids = new Set<string>(), scenarios = new Set<string>(), shots = new Set<string>();
  const result = { errors, images, ids, scenarios, before: '', after: '' };
  const page = html.replace(/<!--[\s\S]*?-->/g, '');
  const tags = [...page.matchAll(/<script\b[^>]*\sid\s*=\s*["']payload["'][^>]*>([\s\S]*?)<\/script\s*>/gi)];
  if (tags.length !== 1) {
    errors.push('必须包含唯一 #payload');
    return result;
  }
  const shell = page.replace(tags[0][0], '');
  const scripts = shell.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi);
  const renderer = [...scripts].some(([, attrs, body]) => {
    const type = attrs.match(/\btype\s*=\s*["']?([^\s"']+)/i)?.[1];
    return !/\bsrc\s*=/i.test(attrs) && (!type || /^(?:module|(?:application|text)\/javascript)$/i.test(type)) &&
      body.includes('payload') && body.includes('data-shot-idx');
  });
  if (!/<body\b/i.test(shell) || !renderer || !/\bid=["']lightbox["']/.test(shell)) {
    errors.push('缺少可查看的截图页面或灯箱');
  }
  let data: unknown;
  try { data = JSON.parse(tags[0][1]); } catch { errors.push('#payload JSON 无法解析'); return result; }
  if (!record(data)) { errors.push('#payload 必须是对象'); return result; }

  if (!Array.isArray(data.assertions) || !data.assertions.length) errors.push('payload.assertions 必须是非空数组');
  else for (const a of data.assertions) {
    if (!record(a) || !uniqueId(a, ids)) errors.push('断言 id 缺失或重复');
    if (!record(a) || a.passed !== true) errors.push('断言未通过：' + (record(a) ? String(a.id) : 'unknown'));
  }

  if (!Array.isArray(data.scenarios) || !data.scenarios.length) {
    errors.push('必须有实测场景');
    return result;
  }
  for (const item of data.scenarios) {
    if (!record(item) || !uniqueId(item, scenarios)) errors.push('场景 id 缺失或重复');
  }
  for (const phase of ['before', 'after'] as const) {
    if (single && phase === 'before') continue;
    const meta = data[phase + 'Meta'];
    const start = images.length;
    for (const scenario of data.scenarios) {
      if (!record(scenario)) continue;
      const rows = scenario[phase + 'Shots'];
      const missing = new Set(['process', 'result', 'trace']);
      if (Array.isArray(rows)) for (const shot of rows) {
        if (!record(shot) || !uniqueId(shot, shots) || shot.scenario !== scenario.id ||
            shot.phase !== phase || typeof shot.stage !== 'string' || !imageUri(shot.dataUri)) {
          errors.push(`${String(scenario.id)} ${phase} 截图损坏、重名或归属不符`);
          continue;
        }
        missing.delete(shot.stage);
        images.push(shot.dataUri as string);
      }
      if (missing.size) errors.push(`${String(scenario.id)} ${phase} 缺少截图：${[...missing].join(', ')}`);
    }
    if (!record(meta) || typeof meta.commit !== 'string' || !/^[0-9a-f]{7,40}$/.test(meta.commit) ||
        meta.shotCount !== images.length - start) errors.push(phase + ' 提交或截图总数无效');
    else result[phase] = meta.commit;
  }
  if (!single && result.before === result.after) errors.push('前后提交必须可区分');
  return result;
}
