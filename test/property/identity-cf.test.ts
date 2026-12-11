// Issue #76：exotic Cf（非 Default_Ignorable 的格式字符）家族的性质测试。
// 复用 kit.ts 的零依赖种子化生成器；所有号码均为合成夹具，非真实证件。
// 三条性质：
//  1) 正向：exotic Cf 夹在数字间（裸号/带标签/护照号）必须被识别；
//  2) 负向：exotic Cf 夹在普通文本/普通数字组/连字符订单号里不得被误判，parseIdentity 也不得接受；
//  3) 完备：整个剥离面（全部 Cf + U+2800 + U+FFF9-FFFB）夹在数字间都必须被识别（性质完备，无枚举遗漏）。
import assert from 'node:assert/strict';
import { prop, pickOf, map, int, tuple } from './kit.ts';
import { looksLikePrivateIdentity, parseIdentity } from '../../src/private/identity.ts';

/** 全部 Cf 码点（含 Default_Ignorable、exotic 残差、U+FFF9-FFFB 例外）。 */
const allCf: string[] = (() => {
  const out: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    const ch = String.fromCodePoint(cp);
    if (/\p{Cf}/u.test(ch)) out.push(ch);
  }
  return out;
})();
/** exotic 残差：Cf 但非 Default_Ignorable，且不是 U+2800 / U+FFF9-FFFB 显式例外。 */
const exoticCf = allCf.filter((ch) => {
  const cp = ch.codePointAt(0)!;
  return !/\p{Default_Ignorable_Code_Point}/u.test(ch) && cp !== 0x2800 && !(cp >= 0xfff9 && cp <= 0xfffb);
});
/** 显式例外（非 Cf 的 U+2800，以及虽属 Cf 但单列的 interlinear annotation）。 */
const stripExtras = ['\u2800', '\ufff9', '\ufffa', '\ufffb'];

/** 独立合成 18 位夹具：出生年/月/日与顺序码随种子变化，逐条唯一。 */
const syntheticId = (i: number) => {
  const year = 1990 + (i % 30), month = 1 + (i % 12), day = 1 + (i % 28), seq = String(100 + (i % 900)).padStart(3, '0');
  return `110101${year}${String(month).padStart(2, '0')}${String(day).padStart(2, '0')}${seq}X`;
};
const syntheticPassport = (i: number) => 'E' + String(10000000 + (i % 9000) * 137).slice(0, 8);
const joinWith = (s: string, ch: string) => [...s].join(ch);
const hex = (ch: string) => 'U+' + ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0');

const idGen = map(int(0, 9999), syntheticId);
const ppGen = map(int(0, 9999), syntheticPassport);
const cfGen = pickOf(exoticCf);

// 1) 正向：exotic Cf 注入号码内部（裸号/带标签/护照号），必须被识别。
// 注：仅靠 parseIdentity 命中的「姓名|证件种类|非18位号码」格式，把不可见字符夹在分隔符与号码之间时，
// 因 parseIdentity(text) 走原文、不做不可见剥离而漏检——该缺口对已处理的 DICP（如 U+200B）同样存在，
// 属先于 #76 的独立残留，不在本次「Cf 残差剥离面扩展」范围内（详见报告可行性评估）。
prop('exotic Cf 夹在数字间必须被识别（裸号/带标签/护照号）', 760001, 300,
  tuple(cfGen, idGen, ppGen),
  ([ch, id, pp]) => {
    assert.ok(looksLikePrivateIdentity(joinWith(id, ch)), `${hex(ch)} 裸号数字间应识别`);
    assert.ok(looksLikePrivateIdentity('证件号码：' + joinWith(id, ch)), `${hex(ch)} 带标签数字间应识别`);
    assert.ok(looksLikePrivateIdentity('护照号：' + joinWith(pp, ch)), `${hex(ch)} 护照号数字间应识别`);
  });

// 2) 负向：exotic Cf 夹在普通文本里不得误判，parseIdentity 也不得接受。
const topics = ['今天天气不错', '帮我查一下附近的粤菜馆', '明天晚上七点四个人订位', '排队要多久', '快递到哪了', '这个功能怎么用'];
const orderGen = map(int(0, 9999), (i) => `订单 110101-1990${String(1000 + (i % 9000)).slice(0, 4)}-001X 共${1 + (i % 9)}件`);
prop('exotic Cf 夹在普通文本/连字符订单号里不得误判', 760002, 300,
  tuple(cfGen, pickOf(topics), orderGen),
  ([ch, topic, order]) => {
    assert.equal(looksLikePrivateIdentity([...topic].join(ch) + '，123456'), false, `${hex(ch)} 普通文本不得误判`);
    assert.equal(looksLikePrivateIdentity(`订单号 12${ch}34${ch}56${ch}78${ch}90${ch}12 共 3 件`), false, `${hex(ch)} 普通订单号不得误判`);
    assert.equal(looksLikePrivateIdentity(`138${ch}0000${ch}0000`), false, `${hex(ch)} 普通手机号不得误判`);
    assert.equal(looksLikePrivateIdentity(order), false, `${hex(ch)} 连字符订单号不得误判`);
    assert.equal(parseIdentity([...topic].join(ch) + '，123456'), undefined, `${hex(ch)} parseIdentity 不得接受普通文本`);
  });

// 3) 完备：整个剥离面（全部 Cf + 显式例外）夹在数字间都必须被识别。
prop('整个 Cf 剥离面（含 DICP 与显式例外）夹在数字间必须被识别', 760003, 400,
  tuple(pickOf([...allCf, ...stripExtras]), idGen),
  ([ch, id]) => {
    assert.ok(looksLikePrivateIdentity(joinWith(id, ch)), `${hex(ch)} 裸号数字间应识别（剥离面完备）`);
    assert.ok(looksLikePrivateIdentity('证件号码：' + joinWith(id, ch)), `${hex(ch)} 带标签数字间应识别（剥离面完备）`);
  });
