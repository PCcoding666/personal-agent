import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {promisify} from 'node:util';

export type ReviewFact = 'submitted'|'pending'|'approved'|'rejected'|'unclear';
export type ReviewEvidence = {id:string; source:'official_form'|'organizer_sms'; at:number; fact:ReviewFact; phrases?:string[]};
export type ReadReviewSms = (serial:string,since:number)=>Promise<ReviewEvidence[]>;

// Only fixed evidence categories leave the reader. A notification cannot supply instructions to the router.
export function reviewFact(message:string):ReviewFact {
  const text=message.normalize('NFKC').replace(/\s+/gu,'');
  if(/如果|假如|倘若|若.{0,20}审核|如(?:您|已|未)|是否|尚未|暂未|查询审核|审核通过名单|不代表|不等于|通过(?:或|与)(?:未|不)通过|满足.{0,8}条件|未审核通过后/u.test(text))return 'unclear';
  const clauses=text.split(/[。！!？?；;，,\n]/u).filter(Boolean);
  const findings=new Set<ReviewFact>();
  for(const part of clauses){
    if(/如果|若|如您|如已|一旦|可能|是否|尚待|如未|例如|假设|预计|待您|审核(?:已)?通过(?:后|方可|即可|者|的用户|的参会者)|(?:通过|完成)审核(?:后|方可|即可)|未通过(?:审核)?(?:时|者|后|如需|的用户)/u.test(part))continue;
    if(/(?:未能|未予|未获|未|没有|未能成功)通过(?:本次|报名|门票|申请|大会|资格|资料|最终)*审核|(?:未|没有)审核通过|审核(?:结果[为:]*)?(?:不予通过|未能通过|未获通过|未通过|不通过|失败)|报名申请(?:已)?(?:被)?(?:拒绝|驳回)|(?:申请|报名)(?:未获通过|被拒绝|被驳回)/u.test(part))findings.add('rejected');
    else if(/(?:审核|审批)(?:结果[为:]*)?(?:已)?通过|(?:已经|已|成功|顺利|恭喜您?)通过(?:本次|报名|门票|大会|参会资格|申请|资格|资料)*审核|(?:您已报名成功|恭喜您报名成功|您的报名已成功)/u.test(part))findings.add('approved');
  }
  if(findings.size>1)return 'unclear';
  if(findings.size)return [...findings][0];
  return /审核中|待审核|等待审核|已提交|报名信息已收到|申请已收到/u.test(text)?'pending':'unclear';
}

type SmsRecord={id:string;date:number;address:string;body:string};

export function reviewEvidence(messages:SmsRecord[],since:number):ReviewEvidence[]{
  const results:ReviewEvidence[]=[];
  const records:{id:string;address:string;at:number;text:string}[]=[];
  for(const {id,date:at,address,body} of messages){
    const t=body.normalize('NFKC').replace(/\s+/gu,'');
    if(!Number.isSafeInteger(at)||at<since||!/^(?:\+?86)?106\d{4,}$/.test(address))continue;
    if(!(t.startsWith('【火山引擎】')||t.endsWith('【火山引擎】'))||/验证码|动态码|校验码|一次性密码|OTP/i.test(t))continue;
    if(/畅享票|全通票/u.test(t))continue;
    records.push({id,address,at,text:t});
  }
  const fullEdition=(t:string)=>/force|原动力/i.test(t)&&t.includes('大会')&&t.includes('2026')&&t.includes('冬季');
  const anchors=records.filter(r=>fullEdition(r.text)&&r.text.includes('探索票')&&reviewFact(r.text)==='pending');
  for(const r of records){
    const knownEdition=fullEdition(r.text);
    // Some follow-ups abbreviate the edition. Require the event, ticket and the sender of the original acknowledgement.
    const abbreviated=/force|原动力/i.test(r.text)&&r.text.includes('探索票')&&!/春季|夏季|秋季|20(?!26)\d{2}年/.test(r.text)
      &&anchors.some(a=>a.address===r.address&&a.at<=r.at);
    if(!knownEdition&&!abbreviated)continue;
    const key=createHash('sha256').update(r.id+'|'+r.at+'|'+r.address).digest('hex').slice(0,24);
    const phrases=['申请已提交','已提交','审核中','待审核','等待审核','审核已通过','审核通过后','审核通过','已通过审核','审核未通过','审核不通过','未通过审核','已被拒绝','报名成功','审核结果','短信'].filter(phrase=>r.text.includes(phrase));
    results.push({id:'sms_'+key,source:'organizer_sms',at:r.at,fact:reviewFact(r.text),phrases});
  }
  return results.sort((a,b)=>a.at-b.at);
}

export const readReviewSms:ReadReviewSms=async(serial,since)=>{
  if(!/^[a-zA-Z0-9]{4,64}$/.test(serial)||!Number.isSafeInteger(since)||since<=0)throw new Error('invalid_subscription');
  const where=`date >= ${since} AND body LIKE '%火山引擎%' AND (body LIKE '%FORCE%' OR body LIKE '%原动力%') AND (body LIKE '%大会%' OR body LIKE '%探索票%') AND body NOT LIKE '%验证码%'`;
  async function query(projection:string,filter:string){
    // Android adb shell joins arguments. Quote the fixed selection as one shell argument.
    const selection="'"+filter.replaceAll("'","'\"'\"'")+"'";
    try{
      const {stdout,stderr}=await promisify(execFile)('adb',['-s',serial,'shell','content','query','--uri','content://sms/inbox','--projection',projection,'--where',selection],{timeout:10000,maxBuffer:512*1024,encoding:'utf8'});
      if(stderr.trim())throw new Error();
      return stdout.trim();
    }catch{throw new Error('sms_unreadable');}
  }
  const metadata=await query('_id:date:address',where);
  if(/^No result found\.?$/i.test(metadata))return [];
  const messages:SmsRecord[]=[];
  for(const line of metadata.split('\n')){
    const match=/^Row: \d+ _id=(\d+), date=(\d+), address=([+\d]+)$/u.exec(line.trim());
    if(!match){
      if(/^Row: \d+ _id=\d+, date=\d+, address=/u.test(line))continue;
      throw new Error('sms_unreadable');
    }
    const [,id,date,address]=match;
    if(!/^(?:\+?86)?106\d{4,}$/.test(address))continue;
    const body=await query('body',where+' AND _id='+id);
    if(/^No result found\.?$/i.test(body))continue;
    const prefix='Row: 0 body=';
    if(!body.startsWith(prefix))throw new Error('sms_unreadable');
    messages.push({id,date:Number(date),address,body:body.slice(prefix.length)});
  }
  return reviewEvidence(messages,since);
};
