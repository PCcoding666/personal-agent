import type { PrivateFields } from './broker.ts';

const docs = new Map([['身份证','大陆居民身份证'],['大陆居民身份证','大陆居民身份证'],['定居国外的中国公民护照','定居国外的中国公民护照'],
  ['港澳居民来往内地通行证','港澳居民来往内地通行证'],['台湾居民来往大陆通行证','台湾居民来往大陆通行证'],['外国人永久居留身份证','外国人永久居留身份证']]);
export function parseIdentity(text:string):PrivateFields|undefined {
  if(text.length>2200)return;
  // Drop a copied column header before interpreting user-entered values.
  const lines=text.replace(/\\(?=\r?\n|$)/gu,'').split(/\r?\n/u).map(s=>s.trim())
    .filter(s=>s&&!/^姓名[\s|｜,，]+证件类型[\s|｜,，]+证件号码$/u.test(s));
  const record=lines.join(' ').normalize('NFKC').trim().replace(/^私密[\s:|]+/u,'')
    .replace(/(?:真实姓名|姓名|证件类型|证件号码|身份证号码|身份证号)\s*[:=]\s*/gu,' ');
  const numberMatch=record.match(/(?:[\s|,，;；:]+)([A-Za-z0-9()-]{5,35})\s*$/u);
  if(!numberMatch||numberMatch.index===undefined)return;
  const number=numberMatch[1].toUpperCase();
  const prefix=record.slice(0,numberMatch.index).trim().replace(/[|,，;；:]+$/u,'').trim();
  const kind=[...docs.keys()].sort((a,b)=>b.length-a.length).find(k=>prefix.endsWith(k));
  const type=kind?docs.get(kind):/^(?:\d{17}[0-9X]|\d{15})$/.test(number)?'大陆居民身份证':undefined;
  const name=(kind?prefix.slice(0,-kind.length):prefix).replace(/[\s|,，;；:]+$/u,'').trim();
  if(!type||!/^([\p{L}\p{M}·'. -]){1,80}$/u.test(name))return;
  if(type==='大陆居民身份证'&&!/^(?:\d{17}[0-9X]|\d{15})$/.test(number))return;
  return {name,document_type:type,document_number:number};
}

const BARE_ID=/(?:^|[^0-9])[0-9]{6}(?:19|20)[0-9]{9}[0-9Xx](?:$|[^0-9])/u;
const LABELED_DOC=/(?:身份证(?:号码|号)|证件号码|护照号)\s*[:：=＝]\s*[A-Za-z0-9()\-]{5,35}(?:$|[\s，。])/u;
const LABELED_SECRET=/(?:验证码|(?:登录|账户|账号)?密码|银行卡号|手机号|联系电话|收货地址|详细地址|门牌号|联系人|邮箱|电子邮件|登录账号)\s*[:：=＝]\s*\S/u;
const PRIVATE_CMD=/^\s*(?:私密保存\s+)?private\.[a-z_]{1,40}\s*[=＝]\s*\S/iu;

export function looksLikePrivateIdentity(text:string){
  // 全角数字/字母/冒号经 NFKC 折叠成 ASCII；不可见字符不得拆开号码或标签。
  // 剥离面 = Default_Ignorable_Code_Point ∪ Cf ∪ {U+2800}，性质完备、不维护易漏的枚举黑名单：
  //  - Default_Ignorable_Code_Point 覆盖零宽系列、双向嵌入/隔离、variation selectors 含补充区、tags、
  //    combining grapheme joiner、Hangul 填充符、Khmer 固有元音、蒙文 FVS 等；
  //  - 但 Default_Ignorable 并不包含全部 Cf（格式字符）。Issue #76：exotic Cf 残差
  //    （阿拉伯数字标记 U+0600-0605/U+06DD/U+0890-0891/U+08E2、叙利亚缩写标记 U+070F、
  //    卡伊提数字标记 U+110BD/U+110CD、埃及圣书体格式控制 U+13430-1343F）非 Default_Ignorable，
  //    却同样 NFKC 稳定、非空白、非字母/组合符，夹在数字间即可绕过裸号/标签/parseIdentity 全部分支，
  //    故并入 Cf 性质类一并剥离（共 29 个残差码点，逐一验证可绕过）。
  //  显式例外保留：U+2800（braille blank，渲染为空白但非 Default_Ignorable、非 Cf）、
  //  U+FFF9-FFFB（interlinear annotation，可夹在数字间；虽属 Cf 仍单列以保持例外不变）。
  // 原文分支保留：NFKC 会改变个别边界字符（如全角逗号→半角），原文命中不能被归一化弄丢。
  // Issue #84：parseIdentity(normalized) 补齐「姓名|证件种类|非18位号码」在分隔符或字段内夹入不可见字符的绕过，
  // 同时保留 parseIdentity(text) 原文分支与 parseIdentity 本体导出语义不变。
  const normalized=text.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800\ufff9-\ufffb]/gu,'');
  // 空格分隔的 18 位号码：去掉全部空白后再查裸号分支（只用于裸号，避免普通文本过度命中）。
  const compact=normalized.replace(/\s+/gu,'');
  const match=(s:string)=>BARE_ID.test(s)||LABELED_DOC.test(s)||LABELED_SECRET.test(s)||PRIVATE_CMD.test(s);
  return match(text)||match(normalized)||BARE_ID.test(compact)||!!parseIdentity(text)||!!parseIdentity(normalized);
}
