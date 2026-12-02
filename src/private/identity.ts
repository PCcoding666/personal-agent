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

export function looksLikePrivateIdentity(text:string){
  return /(?:^|[^0-9])[0-9]{6}(?:19|20)[0-9]{9}[0-9Xx](?:$|[^0-9])/u.test(text)||
    /(?:身份证(?:号码|号)|证件号码|护照号)\s*[:：=＝]\s*[A-Za-z0-9()\-]{5,35}(?:$|[\s，。])/u.test(text)||
    /(?:验证码|(?:登录|账户|账号)?密码|银行卡号|手机号|联系电话|收货地址|详细地址|门牌号|联系人|邮箱|电子邮件|登录账号)\s*[:：=＝]\s*\S/u.test(text)||
    /^\s*(?:私密保存\s+)?private\.[a-z_]{1,40}\s*[=＝]\s*\S/iu.test(text)||!!parseIdentity(text);
}
