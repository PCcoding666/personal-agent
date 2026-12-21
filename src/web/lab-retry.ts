// 只有系统因手机离线自动改道的任务才允许在「重试」时改回手机。
// 路径、指令和参数全部来自服务端记录，客户端只提供原卡片的 ID。
import type { App } from '../app.ts';
import type { MobileFallback } from '../core/types.ts';
import { FOLLOW_UP_LIMIT } from '../control/follow-ups.ts';
import { nearbyDecision } from '../mobile/nearby.ts';
import { SCENARIO_PACKAGE } from '../mobile/runtime.ts';
import { labTaskOrigin } from './lab-status.ts';

function legacyFallback(app:App, eventId:number, taskId:string, kind:string, instruction:string):MobileFallback|undefined {
  // 旧版没有保存原手机参数。只恢复能由固定规则完整重建的附近餐厅查询，
  // 且必须有同一事件、同一任务的首条自动降级回执。不能把任意网页查询改派给手机。
  const nearby=nearbyDecision(instruction);
  if(nearby?.action!=='new_task'||nearby.kind!=='mobile_task'||!nearby.args)return;
  const ack=app.store.db.prepare(`SELECT json_extract(m.body,'$.text') AS text
    FROM execution_trace_messages em JOIN messages m ON m.id=em.message_id
    WHERE em.event_id=? AND json_extract(m.body,'$.taskId')=? ORDER BY m.id LIMIT 1`)
    .get(eventId,taskId) as {text?:string}|undefined;
  const suffix=kind==='computer_task'?'），已为你改用云电脑浏览器查询。':'），先为你改用公开网页检索。';
  if(ack?.text?.startsWith('手机当前不可用（')&&ack.text.endsWith(suffix))return {title:nearby.title,args:nearby.args};
}

export function labMobileFallback(app:App, session:string, taskId:string, instruction:string):MobileFallback|undefined {
  for(let depth=0;depth<FOLLOW_UP_LIMIT;depth++){
    const task=app.store.getTask(taskId);
    const origin=labTaskOrigin(app,taskId);
    if(!task||!['public_lookup','computer_task'].includes(task.kind)||origin?.source!=='lab:'+session)return;
    const event=app.store.getEvent(origin.id);
    if(!event||event.taskId!==taskId)return;
    const cp=task.checkpoint as {followUpOf?:string;mobileFallback?:MobileFallback;args?:Record<string,unknown>}|undefined;
    const link=(event.payload as {followUp?:{from:string;path:string;instruction:string}}|undefined)?.followUp;
    if(link||cp?.followUpOf){
      if(link?.path!=='retry'||!link.from||link.from!==cp?.followUpOf||link.instruction!==instruction)return;
      taskId=link.from;
      continue;
    }
    if(event.text!==instruction)return;
    if(cp?.mobileFallback)return cp.mobileFallback;
    const goal=task.kind==='computer_task'?cp?.args?.goal:cp?.args?.query;
    if(goal===instruction)return legacyFallback(app,origin.id,taskId,task.kind,instruction);
  }
}

export function canRestoreMobile({args}:MobileFallback, guestApps?:readonly string[]):boolean {
  if(!args||args.takeTicket||args.writeAction||args.privateFormOnly||args.currentApp||args.scenario==='event_registration'||args.scenario==='meituan_waima')return false;
  const pkg=Object.hasOwn(SCENARIO_PACKAGE,String(args.scenario))?SCENARIO_PACKAGE[String(args.scenario)]:undefined;
  if(!pkg&&args.scenario!=='generic_mobile')return false;
  if(!guestApps)return true;
  const target=pkg??args.expectedPackage;
  return typeof target==='string'&&guestApps.includes(target)&&!args.switchAppNames;
}
