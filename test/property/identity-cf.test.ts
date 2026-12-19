// Issue #76 / #84：不可见字符剥离面（DICP ∪ Cf ∪ {U+2800}）的性质测试。
// 复用 kit.ts 的零依赖种子化生成器；所有号码均为合成夹具，非真实证件。
// 四条性质：
//  1) 正向：exotic Cf 夹在数字间（裸号/带标签/护照号）必须被识别；
//  2) 负向：exotic Cf / 完整剥离面夹在普通文本/普通数字组/连字符订单号/合法多语种上下文里不得误判；
//  3) 完备：整个剥离面（全部 Cf + U+2800 + U+FFF9-FFFB）夹在数字间都必须被识别（性质完备，无枚举遗漏）；
//  4) Issue #84：整个剥离面（DICP ∪ Cf ∪ {U+2800}）夹在「姓名|证件种类|非18位号码」分隔处或字段内必须命中。
import assert from 'node:assert/strict';
import { prop, pickOf, map, int, tuple } from './kit.ts';
import { looksLikePrivateIdentity, parseIdentity } from '../../src/private/identity.ts';

/** 完整剥离面（DICP ∪ Cf ∪ {U+2800}，与 src/private/identity.ts 正则一致）。 */
const fullStripSet: string[] = (() => {
  const out: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    const ch = String.fromCodePoint(cp);
    if (/[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800\ufff9-\ufffb]/u.test(ch)) out.push(ch);
  }
  return out;
})();
/** 全部 Cf 码点（含 Default_Ignorable、exotic 残差、U+FFF9-FFFB 例外）。 */
const allCf: string[] = fullStripSet.filter((ch) => /\p{Cf}/u.test(ch));
/** exotic 残差：Cf 但非 Default_Ignorable，且不是 U+2800 / U+FFF9-FFFB 显式例外。 */
const exoticCf = allCf.filter((ch) => {
  const cp = ch.codePointAt(0)!;
  return !/\p{Default_Ignorable_Code_Point}/u.test(ch) && cp !== 0x2800 && !(cp >= 0xfff9 && cp <= 0xfffb);
});
/** 显式例外（非 Cf 的 U+2800，以及虽属 Cf 但单列的 interlinear annotation）。 */
const stripExtras = ['\u2800', '\ufff9', '\ufffa', '\ufffb'];
const stripForCheck = (s: string) => s.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800\ufff9-\ufffb]/gu, '');

/** 独立合成 18 位夹具：出生年/月/日与顺序码随种子变化，逐条唯一。 */
const syntheticId = (i: number) => {
  const year = 1990 + (i % 30), month = 1 + (i % 12), day = 1 + (i % 28), seq = String(100 + (i % 900)).padStart(3, '0');
  return `110101${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}${seq}X`;
};
const syntheticPassport = (i: number) => 'E' + String(10000000 + (i % 9000) * 137).slice(0, 8);
const syntheticNon18Doc = (i: number) => {
  const prefixes = ['H', 'M', 'G', 'E', 'EA'];
  return prefixes[i % prefixes.length] + String(10000000 + (i % 9000) * 173).slice(0, 8);
};
const joinWith = (s: string, ch: string) => [...s].join(ch);
const hex = (ch: string) => 'U+' + ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');

const idGen = map(int(0, 9999), syntheticId);
const ppGen = map(int(0, 9999), syntheticPassport);
const non18Gen = map(int(0, 9999), syntheticNon18Doc);
const cfGen = pickOf(exoticCf);
const fullStripGen = pickOf(fullStripSet);

// 1) 正向：exotic Cf 注入号码内部（裸号/带标签/护照号），必须被识别。
prop('exotic Cf 夹在数字间必须被识别（裸号/带标签/护照号）', 760001, 300,
  tuple(cfGen, idGen, ppGen),
  ([ch, id, pp]) => {
    assert.ok(looksLikePrivateIdentity(joinWith(id, ch)), `${hex(ch)} 裸号数字间应识别`);
    assert.ok(looksLikePrivateIdentity('证件号码：' + joinWith(id, ch)), `${hex(ch)} 带标签数字间应识别`);
    assert.ok(looksLikePrivateIdentity('护照号：' + joinWith(pp, ch)), `${hex(ch)} 护照号数字间应识别`);
  });

// 2) 负向：完整剥离面夹在普通文本/连字符订单号/合法多语种上下文里不得误判，parseIdentity(normalized) 也不得接受。
const topics = ['今天天气不错', '帮我查一下附近的粤菜馆', '明天晚上七点四个人订位', '排队要多久', '快递到哪了', '这个功能怎么用'];
const legalContexts = [
  '\u0600\u0661\u0662\u0663',
  '\u06dd\u0661\u0662',
  '\u{110bd}\u{11066}\u{11067}',
  '\u{13430}\u{13000}\u{13431}',
  '\u070f\u0710\u0712',
];
const orderGen = map(int(0, 9999), (i) => `订单 110101-1990${String(1000 + (i % 9000)).slice(0, 4)}-001X 共${1 + (i % 9)}件`);
prop('剥离面字符夹在普通文本/连字符订单号/合法语境里不得误判', 760002, 300,
  tuple(fullStripGen, pickOf(topics), orderGen, pickOf(legalContexts)),
  ([ch, topic, order, ctx]) => {
    const samples = [
      [...topic].join(ch) + '，123456',
      `订单号 12${ch}34${ch}56${ch}78${ch}90${ch}12 共 3 件`,
      `138${ch}0000${ch}0000`,
      order,
      `订单${ch}|${ch}110101-19900212-001X`,
      `${ctx}${ch}12345`,
    ];
    for (const s of samples) {
      assert.equal(looksLikePrivateIdentity(s), false, `${hex(ch)} 不得误判: ${s}`);
      assert.equal(parseIdentity(s), undefined, `${hex(ch)} parseIdentity(text) 不得误判: ${s}`);
      assert.equal(parseIdentity(stripForCheck(s)), undefined, `${hex(ch)} parseIdentity(normalized) 不得误判: ${s}`);
    }
  });

// 3) 完备：整个剥离面（全部 Cf + 显式例外）夹在数字间都必须被识别。
prop('整个 Cf 剥离面（含 DICP 与显式例外）夹在数字间必须被识别', 760003, 400,
  tuple(pickOf([...allCf, ...stripExtras]), idGen),
  ([ch, id]) => {
    assert.ok(looksLikePrivateIdentity(joinWith(id, ch)), `${hex(ch)} 裸号数字间应识别（剥离面完备）`);
    assert.ok(looksLikePrivateIdentity('证件号码：' + joinWith(id, ch)), `${hex(ch)} 带标签数字间应识别（剥离面完备）`);
  });

// 4) Issue #84：整个剥离面（DICP ∪ Cf ∪ {U+2800}）夹在「姓名|证件种类|非18位号码」分隔处或字段内必须命中。
const sampleNames = ['张三', '林晓明', '陈志远', '阿依古丽·买买提', 'Li Wei'];
const non18Kinds = [
  '定居国外的中国公民护照',
  '港澳居民来往内地通行证',
  '台湾居民来往大陆通行证',
  '外国人永久居留身份证',
];
const seps = ['|', '｜', '，', ',', ' '];
prop('Issue #84：整个剥离面夹在「姓名|证件种类|非18位号码」分隔处或字段内必须命中', 840001, 500,
  tuple(fullStripGen, pickOf(sampleNames), pickOf(non18Kinds), pickOf(seps), non18Gen),
  ([ch, name, kind, sep, num]) => {
    // 1) 分隔符与号码之间（#84 原始披露向量）
    const atSep = `${name}${sep}${kind}${sep}${ch}${num}`;
    assert.ok(looksLikePrivateIdentity(atSep), `${hex(ch)} 分隔符与号码间应识别`);
    // 2) 号码内部
    const inNum = `${name}${sep}${kind}${sep}${num.slice(0, 3)}${ch}${num.slice(3)}`;
    assert.ok(looksLikePrivateIdentity(inNum), `${hex(ch)} 号码内部夹入应识别`);
    // 3) 证件种类内部
    const inKind = `${name}${sep}${kind.slice(0, 4)}${ch}${kind.slice(4)}${sep}${num}`;
    assert.ok(looksLikePrivateIdentity(inKind), `${hex(ch)} 证件种类内部夹入应识别`);
    // 4) 姓名内部
    const inName = `${name.slice(0, 1)}${ch}${name.slice(1)}${sep}${kind}${sep}${num}`;
    assert.ok(looksLikePrivateIdentity(inName), `${hex(ch)} 姓名内部夹入应识别`);
  });
