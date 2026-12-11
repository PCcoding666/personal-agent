// 零依赖种子化属性测试工具（Issue #63）。
// - xorshift32 PRNG：显式种子，可用 PA_PROP_SEED 覆盖；默认种子固定，保证可复现。
// - 生成器：int/nat/unicodeString（含 CJK、全角、零宽字符）/array/oneof/constant/record 等。
// - 收缩：数字向 0、字符串/数组向空、对象逐字段收缩并尝试删键。
// - prop(name, seed, iterations, gen, predicate)：包装 node:test；失败时打印种子与最小反例，
//   并先用同一种子重放确认确定性，再收缩。迭代次数默认 200，可用 PA_PROP_ITERATIONS 覆盖。
// 本文件不引入任何第三方依赖；所有测试夹具均为合成数据。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inspect } from 'node:util';

export const DEFAULT_SEED = 636363;
export const DEFAULT_ITERATIONS = 200;

/** 环境覆盖的种子；未设置时返回 undefined。 */
export function envSeed(): number | undefined {
  const raw = process.env.PA_PROP_SEED;
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n)) throw new Error(`PA_PROP_SEED 必须是整数，收到：${raw}`);
  return n;
}

/** 环境覆盖的迭代次数；未设置时返回 undefined。 */
export function envIterations(): number | undefined {
  const raw = process.env.PA_PROP_ITERATIONS;
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new Error(`PA_PROP_ITERATIONS 必须是正整数，收到：${raw}`);
  return n;
}

/** xorshift32：状态 32 位，周期 2^32-1，足够测试用且完全确定。 */
export class Rng {
  private state: number;
  constructor(seed: number) {
    this.state = (seed >>> 0) || 1; // 0 状态会卡死，归一到 1
  }
  nextUint32(): number {
    let x = this.state;
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    this.state = x;
    return x;
  }
  /** [0,1) 均匀浮点。 */
  nextFloat(): number {
    return this.nextUint32() / 0x1_0000_0000;
  }
  /** 闭区间 [min,max] 整数。 */
  int(min: number, max: number): number {
    if (max < min) throw new Error(`int: max(${max}) < min(${min})`);
    return min + Math.floor(this.nextFloat() * (max - min + 1));
  }
  /** [0,max] 自然数。 */
  nat(max: number): number {
    return this.int(0, max);
  }
  bool(probability = 0.5): boolean {
    return this.nextFloat() < probability;
  }
  pick<T>(items: readonly T[]): T {
    if (!items.length) throw new Error('pick: 空集合');
    return items[this.nat(items.length - 1)];
  }
  /** Fisher–Yates 洗牌，返回新数组。 */
  shuffle<T>(items: readonly T[]): T[] {
    const out = [...items];
    for (let i = out.length - 1; i > 0; i--) {
      const j = this.nat(i);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }
  /** 派生独立子流，避免不同生成器互相影响。 */
  fork(): Rng {
    return new Rng(this.nextUint32());
  }
}

export type Gen<T> = (rng: Rng) => T;

export function constant<T>(value: T): Gen<T> {
  return () => value;
}

export function int(min: number, max: number): Gen<number> {
  return (rng) => rng.int(min, max);
}

export function nat(max: number): Gen<number> {
  return (rng) => rng.nat(max);
}

export function oneof<T>(...gens: Gen<T>[]): Gen<T> {
  if (!gens.length) throw new Error('oneof: 至少一个生成器');
  return (rng) => rng.pick(gens)(rng);
}

/** 从固定值里选一个。 */
export function pickOf<T>(values: readonly T[]): Gen<T> {
  return (rng) => rng.pick(values);
}

export function map<A, B>(gen: Gen<A>, fn: (value: A) => B): Gen<B> {
  return (rng) => fn(gen(rng));
}

/** 依赖生成：先造 A，再据其造 B。 */
export function chain<A, B>(gen: Gen<A>, fn: (value: A) => Gen<B>): Gen<B> {
  return (rng) => fn(gen(rng))(rng);
}

export function array<T>(gen: Gen<T>, min = 0, max = 8): Gen<T[]> {
  return (rng) => {
    const n = rng.int(min, max);
    return Array.from({ length: n }, () => gen(rng));
  };
}

export function tuple<T extends unknown[]>(...gens: { [K in keyof T]: Gen<T[K]> }): Gen<T> {
  return (rng) => gens.map((g) => g(rng)) as T;
}

/** 按形状生成记录；每个字段用自己的生成器。 */
export function record<T extends Record<string, unknown>>(shape: { [K in keyof T]: Gen<T[K]> }): Gen<T> {
  return (rng) => {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(shape)) out[key] = shape[key](rng);
    return out as T;
  };
}

/** 随机键记录：键来自 keyGen，值来自 valueGen；可含 undefined 值键。 */
export function looseRecord(keyGen: Gen<string>, valueGen: Gen<unknown>, min = 0, max = 6): Gen<Record<string, unknown>> {
  return (rng) => {
    const n = rng.int(min, max);
    const out: Record<string, unknown> = {};
    for (let i = 0; i < n; i++) out[keyGen(rng)] = valueGen(rng);
    return out;
  };
}

/** 以一定概率产出 undefined（用于「带 undefined 值键」的对象）。 */
export function option<T>(gen: Gen<T>, undefinedProbability = 0.2): Gen<T | undefined> {
  return (rng) => (rng.bool(undefinedProbability) ? undefined : gen(rng));
}

const ASCII = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_- .,;:!?/\\=+@#$%&*()[]{}<>"\'`~';
const CJK = '中文测试餐厅附近预算人均美团淘宝火锅粤菜订位排队朋友聚餐杭州黄龙饭店';
const FULLWIDTH = 'ＡＢＣＤＥａｂｃｄｅ０１２３４５６７８９，。！？；：（）【】';
const ZERO_WIDTH = '\u200b\u200c\u200d\u2060\ufeff';
const EMOJI = '🍜📱✅❌🔑';
const COMBINING = 'e\u0301a\u0308o\u0303';

/** 含 CJK、全角、零宽、emoji、组合字符的字符串；长度 0..maxLen。 */
export function unicodeString(maxLen = 12): Gen<string> {
  const pool = ASCII + CJK + FULLWIDTH + ZERO_WIDTH + EMOJI + COMBINING;
  return (rng) => {
    const n = rng.int(0, maxLen);
    let out = '';
    for (let i = 0; i < n; i++) out += rng.pick([...pool]);
    return out;
  };
}

export function asciiString(maxLen = 12): Gen<string> {
  return (rng) => {
    const n = rng.int(0, maxLen);
    let out = '';
    for (let i = 0; i < n; i++) out += rng.pick([...ASCII]);
    return out;
  };
}

/** 递归 JSON 值（可含 undefined 值键）；深度受限避免爆炸。 */
export function jsonValue(maxDepth = 3): Gen<unknown> {
  const leaf: Gen<unknown> = oneof<unknown>(
    asciiString(8),
    unicodeString(8),
    int(-1000, 1000),
    nat(100),
    pickOf([true, false, null]),
  );
  if (maxDepth <= 0) return leaf;
  const inner = jsonValue(maxDepth - 1);
  return oneof<unknown>(
    leaf,
    array(inner, 0, 4),
    looseRecord(pickOf(['a', 'b', 'c', 'goal', 'cwd', 'prompt', 'args', 'nested', 'k1', 'k2']), option(inner, 0.15), 0, 5),
  );
}

// ---------------- 收缩 ----------------

function shrinkNumber(v: number): number[] {
  if (v === 0) return [];
  const out = new Set<number>([0]);
  const trunc = Math.trunc(v / 2);
  if (trunc !== v) out.add(trunc);
  if (Number.isInteger(v)) {
    if (v > 0) out.add(v - 1);
    if (v < 0) out.add(v + 1);
  }
  return [...out].filter((x) => Math.abs(x) < Math.abs(v) || (x === 0 && v !== 0));
}

function shrinkString(v: string): string[] {
  if (v.length === 0) return [];
  const out = new Set<string>(['']);
  const half = Math.floor(v.length / 2);
  out.add(v.slice(0, half));
  out.add(v.slice(half));
  out.add(v.slice(1));
  out.add(v.slice(0, -1));
  return [...out].filter((x) => x.length < v.length);
}

function shrinkArray(v: unknown[]): unknown[][] {
  if (v.length === 0) return [];
  const out: unknown[][] = [[]];
  const half = Math.floor(v.length / 2);
  out.push(v.slice(0, half), v.slice(half));
  for (let i = 0; i < v.length && i < 8; i++) out.push([...v.slice(0, i), ...v.slice(i + 1)]);
  return out.filter((x) => x.length < v.length);
}

/** 产出「更小」的候选：数字向 0，字符串/数组向空，对象逐字段收缩并尝试删键。 */
export function shrinkCandidates(value: unknown): unknown[] {
  if (typeof value === 'number') return shrinkNumber(value);
  if (typeof value === 'string') return shrinkString(value);
  if (Array.isArray(value)) return shrinkArray(value);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj);
    const out: Record<string, unknown>[] = [];
    for (const key of keys) {
      // 删掉一个键（undefined 值键删掉后语义不变，收缩会自然保留必要键）
      const without: Record<string, unknown> = { ...obj };
      delete without[key];
      out.push(without);
      for (const smaller of shrinkCandidates(obj[key])) out.push({ ...obj, [key]: smaller });
    }
    return out;
  }
  return [];
}

type Predicate<T> = (value: T) => void | boolean | Promise<void | boolean>;

/** 运行谓词；返回 undefined 表示通过，否则返回失败原因。 */
async function runPredicate<T>(predicate: Predicate<T>, value: T): Promise<unknown | undefined> {
  try {
    const result = await predicate(value);
    return result === false ? new Error('predicate returned false') : undefined;
  } catch (error) {
    return error;
  }
}

/** 收缩时只认「属性断言失败」；候选输入被删键删到不合法而抛出的 TypeError 等不算失败，
 *  避免把反例收缩成崩溃而非最小违规输入。原始错误仍会单独报告。 */
function isAssertionError(error: unknown): boolean {
  return error instanceof assert.AssertionError;
}

async function minimize<T>(value: T, fails: (v: T) => Promise<boolean>, budget = 400): Promise<T> {
  let current = value;
  let remaining = budget;
  let improved = true;
  while (improved && remaining > 0) {
    improved = false;
    for (const candidate of shrinkCandidates(current)) {
      if (remaining-- <= 0) break;
      if (await fails(candidate as T)) {
        current = candidate as T;
        improved = true;
        break;
      }
    }
  }
  return current;
}

/** JSON 序列化时把 undefined 显式标出，便于阅读反例。 */
function replacer(_key: string, value: unknown): unknown {
  return value === undefined ? '«undefined»' : value;
}

export interface PropOptions {
  skip?: boolean | string;
  timeout?: number;
}

/**
 * 属性测试：用固定种子跑 iterations 次；失败时先确认同种子可重放，再收缩出最小反例，
 * 最后把种子、迭代序号与最小反例写进诊断与失败信息。谓词每次调用都应自建夹具（收缩会重跑）。
 */
export function prop<T>(
  name: string,
  seed: number,
  iterations: number,
  gen: Gen<T>,
  predicate: Predicate<T>,
  opts: PropOptions = {},
): void {
  const effectiveSeed = envSeed() ?? seed;
  const effectiveIterations = envIterations() ?? iterations;
  test(name, { skip: opts.skip, timeout: opts.timeout ?? 300_000 }, async (t) => {
    const rng = new Rng(effectiveSeed);
    let failingValue: T | undefined;
    let failingIndex = -1;
    let failingError: unknown;
    for (let i = 0; i < effectiveIterations; i++) {
      const value = gen(rng);
      const error = await runPredicate(predicate, value);
      if (error !== undefined) {
        failingValue = value;
        failingIndex = i;
        failingError = error;
        break;
      }
    }
    if (failingIndex < 0) {
      t.diagnostic(`prop ok: seed=${effectiveSeed} iterations=${effectiveIterations}`);
      return;
    }
    // 确定性重放：同种子必须复现同一失败输入。
    const replayRng = new Rng(effectiveSeed);
    let replayValue: T | undefined;
    for (let i = 0; i <= failingIndex; i++) replayValue = gen(replayRng);
    assert.deepEqual(replayValue, failingValue, '同种子重放必须复现失败输入（PRNG 确定性）');

    const fails = async (v: T) => {
      const error = await runPredicate(predicate, v);
      return error !== undefined && isAssertionError(error);
    };
    const minimized = await minimize(failingValue as T, fails);
    const minimizedError = (await runPredicate(predicate, minimized)) ?? failingError;
    const report = {
      seed: effectiveSeed,
      iteration: failingIndex,
      iterations: effectiveIterations,
      minimized,
      original: failingValue,
      originalError: String((failingError as Error)?.message ?? failingError),
      error: String((minimizedError as Error)?.message ?? minimizedError),
    };
    t.diagnostic(`PROPERTY FAILURE ${JSON.stringify(report, replacer, 2)}`);
    assert.fail(
      `属性失败（seed=${effectiveSeed}，第 ${failingIndex}/${effectiveIterations} 次迭代）；` +
      `最小反例：${inspect(minimized, { depth: 8, maxArrayLength: 20, maxStringLength: 200 })}；` +
      `原因：${(minimizedError as Error)?.message ?? minimizedError}；` +
      `原始错误：${(failingError as Error)?.message ?? failingError}`,
    );
  });
}
