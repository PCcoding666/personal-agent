// Issue #76 探针：枚举 Cf \ (Default_Ignorable ∪ {U+2800,U+FFF9-FFFB}) 的 29 个码点，
// 逐个验证「夹在数字间 / 夹在标签与号码间」能否绕过 looksLikePrivateIdentity。
// 全部为合成夹具号码，非真实证件。运行：node --no-warnings docs/pr-reports/data/issue-76/cf-probe.ts
import { looksLikePrivateIdentity } from '../../../../src/private/identity.ts';

const residual: number[] = [];
for (let cp = 0; cp <= 0x10ffff; cp++) {
  const ch = String.fromCodePoint(cp);
  if (/\p{Cf}/u.test(ch) && !/\p{Default_Ignorable_Code_Point}/u.test(ch)
    && cp !== 0x2800 && !(cp >= 0xfff9 && cp <= 0xfffb)) residual.push(cp);
}

const ID = '11010119900212001X'; // 合成 18 位夹具
const PASSPORT = 'E12345678';     // 合成护照夹具
const between = (s: string, ch: string) => [...s].join(ch);

let evaded = 0;
const lines: string[] = [];
for (const cp of residual) {
  const ch = String.fromCodePoint(cp);
  const hex = 'U+' + cp.toString(16).toUpperCase().padStart(4, '0');
  // 三种注入位置：裸号数字间、带标签数字间、护照号数字间（非 18 位，无 BARE_ID 兜底）
  const bare = between(ID, ch);
  const labeled = '证件号码：' + between(ID, ch);
  const passport = '护照号：' + between(PASSPORT, ch);
  const evBare = !looksLikePrivateIdentity(bare);
  const evLabeled = !looksLikePrivateIdentity(labeled);
  const evPassport = !looksLikePrivateIdentity(passport);
  const any = evBare || evLabeled || evPassport;
  if (any) evaded++;
  lines.push(`${hex} bare=${evBare ? 'EVADED' : 'caught'} labeled=${evLabeled ? 'EVADED' : 'caught'} passport=${evPassport ? 'EVADED' : 'caught'}`);
}
lines.push(`total: ${residual.length} evaded(any-vector): ${evaded}`);
console.log(lines.join('\n'));
