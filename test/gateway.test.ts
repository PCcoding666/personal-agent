// 公网入口（Issue #24 阶段三）：网关专用监听上的请求永远不是管理员，只接受 allowFrom 里的来源。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {request} from 'node:http';
import {setup} from './helpers.ts';
import {startWeb} from '../src/web/server.ts';

const raw=(base:string,path:string,opts:{method?:string;headers?:Record<string,string>;body?:string}={})=>new Promise<{status:number;headers:any;body:string}>((resolve,reject)=>{
 const req=request(base+path,{method:opts.method??'GET',headers:opts.headers},res=>{let body='';res.on('data',d=>body+=d);res.on('end',()=>resolve({status:res.statusCode!,headers:res.headers,body}));});
 req.on('error',reject);req.end(opts.body);});

async function fixture(pub:any){
 const app=await setup({web:{port:0,public:pub}} as any);
 const warnings:string[]=[];const warn=app.control.warn.bind(app.control);app.control.warn=(m:string)=>{warnings.push(m);warn(m);};
 const server=await startWeb(app,0,{captureScreen:async()=>Buffer.from('x'),deviceBusy:()=>false});
 return {app,server,warnings,close:async()=>{await app.control.idle();server.close();await app.close();}};
}

test('公网入口上：本机 Host、无代理头、管理员令牌都不算管理员；访客能登录，cookie 带 Secure',async()=>{
 const f=await fixture({host:'127.0.0.1',port:0,allowFrom:['127.0.0.1']});try{
  assert.ok(f.server.publicUrl);const pub=f.server.publicUrl!,port=new URL(pub).port;
  for(const headers of [{},{host:`127.0.0.1:${port}`},{host:`localhost:${port}`},{'x-pa-admin':f.server.adminToken}] as Record<string,string>[])
   assert.equal((await raw(pub,'/api/state',{headers})).status,401,JSON.stringify(headers));
  assert.equal((await raw(pub,'/api/auth/me')).status,401);
  assert.equal((await raw(pub,'/lab')).status,302);
  // 本机监听不受影响
  assert.equal((await raw(f.server.url,'/api/state')).status,200);
  const invite=f.app.control.access.createInvite({label:'公网访客'});
  const login=await raw(pub,'/api/auth/login',{method:'POST',headers:{'content-type':'application/json','x-forwarded-for':'198.51.100.20'},body:JSON.stringify({code:invite.code})});
  assert.equal(login.status,200);assert.match(login.headers['set-cookie'][0],/; Secure/);
  const cookie=login.headers['set-cookie'][0].split(';')[0];
  const me=await raw(pub,'/api/auth/me',{headers:{cookie}});assert.equal(JSON.parse(me.body).role,'guest');
  assert.equal((await raw(pub,'/api/lab/sessions',{headers:{cookie}})).status,200);
  assert.equal((await raw(pub,'/api/state',{headers:{cookie}})).status,403);
 }finally{await f.close();}
});

test('公网入口上的登录限流按网关写的来源计数',async()=>{
 const f=await fixture({host:'127.0.0.1',port:0,allowFrom:['127.0.0.1']});try{
  const pub=f.server.publicUrl!;
  const attempt=(ip:string)=>raw(pub,'/api/auth/login',{method:'POST',headers:{'content-type':'application/json','x-forwarded-for':ip},body:JSON.stringify({code:'pa-wrong-wrong-wrong-wrong'})}).then(r=>r.status);
  for(let i=0;i<5;i++)assert.equal(await attempt('198.51.100.1'),401);
  assert.equal(await attempt('198.51.100.1'),429);
  assert.equal(await attempt('198.51.100.2'),401,'另一个来源不受影响');
 }finally{await f.close();}
});

test('不在 allowFrom 里的来源连不上；没配置 allowFrom 或地址不可用时不开，本机服务照常',async()=>{
 let f=await fixture({host:'127.0.0.1',port:0,allowFrom:['10.9.9.9']});try{
  await assert.rejects(raw(f.server.publicUrl!,'/login'));
 }finally{await f.close();}
 f=await fixture({host:'127.0.0.1',port:0,allowFrom:[]});try{
  assert.equal(f.server.publicUrl,undefined);assert.ok(f.warnings.some(w=>/allowFrom/.test(w)));
  assert.equal((await raw(f.server.url,'/api/state')).status,200);
 }finally{await f.close();}
 f=await fixture({host:'203.0.113.77',port:0,allowFrom:['127.0.0.1']});try{
  assert.equal(f.server.publicUrl,undefined);assert.ok(f.warnings.some(w=>/公网入口监听/.test(w)));
  assert.equal((await raw(f.server.url,'/api/state')).status,200);
 }finally{await f.close();}
});
