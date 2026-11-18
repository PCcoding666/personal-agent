// Standalone historical viewer: opens SQLite read-only and starts no agent services.
import {DatabaseSync} from 'node:sqlite';
import {createServer} from 'node:http';
import {existsSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {loadConfig} from '../src/core/config.ts';
import {TaskTraces} from '../src/web/tasks.ts';

process.chdir(resolve(dirname(fileURLToPath(import.meta.url)),'..'));
const args=process.argv.slice(2);
const flag=(name:string,fallback?:string)=>{const i=args.indexOf(name);if(i<0)return fallback;const value=args[i+1];if(!value||value.startsWith('--'))throw Error('启动参数缺少值');args.splice(i,2);return value;};
const configPath=flag('--config',existsSync('config/config.json')?'config/config.json':undefined);
const port=Number(flag('--port','8789'));
if(args.length||!Number.isInteger(port)||port<0||port>65535)throw Error('请使用 --config <配置文件> 和 --port <端口>');
const config=loadConfig(configPath);
const db=new DatabaseSync(resolve(config.dbPath),{readOnly:true});
db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=3000;');
const viewer=new TaskTraces({store:{db},config});
const server=createServer(async(req,res)=>{
  try {
    const url=new URL(req.url??'/','http://localhost');
    if(await viewer.handle(req,res,url))return;
    if(req.method==='GET'&&url.pathname==='/') {res.writeHead(302,{location:'/tasks','cache-control':'no-store'});res.end();return;}
    if(req.method==='GET'&&url.pathname==='/lab') {res.writeHead(302,{location:`http://127.0.0.1:${config.web.port}/lab`,'cache-control':'no-store'});res.end();return;}
    res.writeHead(404,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'});res.end(JSON.stringify({error:'此服务仅提供任务轨迹查看'}));
  }catch {
    if(!res.headersSent)res.writeHead(500,{'content-type':'application/json; charset=utf-8'});
    res.end(JSON.stringify({error:'暂时无法读取历史记录'}));
  }
});
server.once('error',()=>{console.error('任务轨迹页面启动失败，请检查端口是否占用。');db.close();process.exitCode=1;});
server.listen(port,'127.0.0.1',()=>console.log(`只读任务轨迹：http://127.0.0.1:${(server.address() as {port:number}).port}/tasks`));
const close=()=>{server.closeAllConnections();server.close(()=>{db.close();});};
process.once('SIGINT',close);process.once('SIGTERM',close);
