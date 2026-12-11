// 属性测试 l：zstd 多帧解压（fd9055b）。dsh 等按帧追加写会话文件，Node 的 zstdDecompressSync 只解第一帧。
// 锚点：test/connectors.test.ts「dsh：zstd 压缩的事件流，整文件解压」（每行一帧的多帧文件）。
// 契约：
//   1. 任意切分的多帧拼接逐字节还原（每行唯一标识，顺序与内容一一对应）。
//   2. 尾部半帧/垃圾字节静默丢弃，只返回已完整解出的前缀，不崩溃不掺脏数据。
//   3. 可跳过帧（skippable frame）穿插其间不影响数据帧。
//   4. decodeMaybeZstd：扩展名或 magic 任一命中即解压；普通文本原样透传。
// 生成器产出纯数据（行、切点、帧数），谓词内确定性重建夹具，收缩可重放。
import assert from 'node:assert/strict';
import { zstdCompressSync } from 'node:zlib';
import { zstdDecompressAll, decodeMaybeZstd, isZstd } from '../../src/context/connector.ts';
import { prop, array, int, pickOf, record, type Gen } from './kit.ts';

interface Doc { lines: number[]; cuts: number[]; tailCut: number; garbage: number[]; skipVariant: number; skipPayload: number[] }

/** 唯一行文本 + 随机字节切点（可切在 UTF-8 字符中间）+ 尾部截断位置 + 垃圾字节 + 可跳过帧参数。 */
const genDoc: Gen<Doc> = record({
  lines: array(int(0, 1_000_000_000), 1, 12),
  cuts: array(int(0, 4096), 0, 9),
  tailCut: int(1, 4095),
  garbage: array(int(0, 255), 0, 8),
  skipVariant: int(0, 15),
  skipPayload: array(int(0, 255), 0, 24),
});

function lineTexts(doc: Doc): string[] {
  return doc.lines.map((n, i) => `line-${i}-${n.toString(36)}-中文测试`);
}
function originalBuf(doc: Doc): Buffer {
  return Buffer.from(lineTexts(doc).join('\n') + '\n', 'utf8');
}
/** 按切点把 buf 分段，每段独立压成一帧。 */
function splitFrames(doc: Doc): { frames: Buffer[]; chunks: Buffer[] } {
  const buf = originalBuf(doc);
  const points = [...new Set([0, ...doc.cuts.map((c) => c % (buf.length + 1)), buf.length])].sort((a, b) => a - b);
  const chunks: Buffer[] = [];
  for (let i = 0; i + 1 < points.length; i++) chunks.push(buf.subarray(points[i], points[i + 1]));
  return { frames: chunks.map((c) => zstdCompressSync(c)), chunks };
}
function skippableFrame(variant: number, payload: number[]): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32LE(0x184d2a50 | variant, 0);
  head.writeUInt32LE(payload.length, 4);
  return Buffer.concat([head, Buffer.from(payload)]);
}

prop('zstd 多帧：任意字节切分的多帧拼接逐字节还原，行序与唯一标识一一对应', 7241, 200, genDoc, (doc) => {
  const { frames } = splitFrames(doc);
  const out = zstdDecompressAll(Buffer.concat(frames));
  assert.equal(Buffer.compare(out, originalBuf(doc)), 0, '多帧拼接必须逐字节还原');
  const got = out.toString('utf8').split('\n').filter(Boolean);
  assert.deepEqual(got, lineTexts(doc), '每行唯一标识必须按原顺序一一对应');
});

prop('zstd 多帧：尾部半帧静默丢弃，只返回完整前缀；垃圾字节不掺入', 7242, 200, genDoc, (doc) => {
  const { frames, chunks } = splitFrames(doc);
  const full = Buffer.concat(chunks.slice(0, -1));
  const last = frames[frames.length - 1];
  // 半帧：最后一帧截断到 1..len-1 字节（永远不完整）。
  const cut = Math.min(doc.tailCut, last.length - 1);
  const partial = Buffer.concat([...frames.slice(0, -1), last.subarray(0, cut)]);
  const out = zstdDecompressAll(partial);
  assert.equal(Buffer.compare(out, full), 0, '半帧必须整体丢弃，只保留完整帧前缀');
  // 完整帧后追加垃圾字节（首字节固定 0x00，保证不是帧 magic）：同样停在垃圾之前。
  const withGarbage = Buffer.concat([...frames, Buffer.from([0x00, ...doc.garbage])]);
  const out2 = zstdDecompressAll(withGarbage);
  assert.equal(Buffer.compare(out2, originalBuf(doc)), 0, '垃圾字节不得掺入输出');
});

prop('zstd 多帧：可跳过帧穿插不影响数据帧', 7243, 200, genDoc, (doc) => {
  const { frames } = splitFrames(doc);
  const skip = skippableFrame(doc.skipVariant, doc.skipPayload);
  const mixed: Buffer[] = [skip];
  for (const f of frames) mixed.push(f, skip);
  const out = zstdDecompressAll(Buffer.concat(mixed));
  assert.equal(Buffer.compare(out, originalBuf(doc)), 0, '可跳过帧必须被跳过，数据帧全解');
});

prop('decodeMaybeZstd：扩展名或 magic 命中即解压，普通文本原样透传', 7244, 150,
  record({ doc: genDoc, path: pickOf(['session.v4.jsonl.zstd', 'session.jsonl.zst', 'session.v4.jsonl.ZSTD', 'plain.jsonl', 'notes.txt']) }),
  ({ doc, path }) => {
    const { frames } = splitFrames(doc);
    const zbuf = Buffer.concat(frames);
    const plain = originalBuf(doc);
    if (isZstd(path)) {
      assert.equal(decodeMaybeZstd(zbuf, path), plain.toString('utf8'), 'zstd 扩展名必须整文件多帧解压');
    } else {
      assert.equal(decodeMaybeZstd(plain, path), plain.toString('utf8'), '普通文本原样透传');
      assert.equal(decodeMaybeZstd(zbuf, path), plain.toString('utf8'), '无 zstd 扩展名时按 magic 识别并解压');
    }
    assert.equal(isZstd('a.zst'), true);
    assert.equal(isZstd('a.ZSTD'), true);
    assert.equal(isZstd('a.jsonl'), false);
  },
);
