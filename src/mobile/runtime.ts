import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';

export interface MobileOptions {
  enabled: boolean;
  device: string;
  python: string;
  model: string;
  apiBase: string;
  apiKeyEnv: string;
  maxSteps: number;
  timeoutSec: number;
  artifactsDir: string;
  tokenFile?: string;
  run?: (request: MobileRequest) => Promise<MobileResult>;
}
export interface MobileRequest extends Omit<MobileOptions, 'run'> {
  goal: string;
  mode: 'preview' | 'doctor';
  scenario?: 'meituan_booking' | 'taobao_water';
}
export interface MobileResult {
  status: 'preview_ready' | 'incomplete' | 'blocked' | 'error' | 'ready';
  summary: string;
  artifactDir: string;
  steps: number;
  device: string;
  model: string;
  submitted: false;
  scenario?: MobileRequest['scenario'];
}

export async function runMobile(request: MobileRequest, progress?: (text: string) => void): Promise<MobileResult> {
  if (!request.device) throw new Error('未选择手机，请配置 mobile.device 或使用 --device');
  if (!Number.isInteger(request.maxSteps) || request.maxSteps < 1 || request.maxSteps > 80) throw new Error('mobile.maxSteps 必须为 1–80');
  if (!Number.isFinite(request.timeoutSec) || request.timeoutSec < 10 || request.timeoutSec > 1800) throw new Error('mobile.timeoutSec 必须为 10–1800');
  if (request.scenario && !['meituan_booking', 'taobao_water'].includes(request.scenario)) throw new Error('不支持的手机测试场景');
  const secrets = Object.entries(process.env).filter(([key,value]) => /KEY|TOKEN|SECRET|PASSWORD/i.test(key) && value && value.length >= 8).map(([,value])=>value!);
  if (request.tokenFile) secrets.push(readFileSync(resolve(request.tokenFile), 'utf8').trim());
  const redact = (s: string) => secrets.filter(Boolean).reduce((v, secret) => v.split(secret).join('[REDACTED]'), s);
  const artifactDir = resolve(request.artifactsDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`);
  mkdirSync(artifactDir, { recursive: true, mode: 0o700 });
  const payload = { ...request, artifactDir };
  writeFileSync(join(artifactDir, 'request.json'), JSON.stringify(payload, null, 2), { mode: 0o600 });
  return new Promise((accept, reject) => {
    const child = spawn(resolve(request.python), [resolve('scripts/mobile/run.py')], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, PYTHONUNBUFFERED: '1' } });
    let out = '', err = '', pendingProgress = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, (request.timeoutSec + 20) * 1000);
    child.stdout.on('data', (b) => { out = (out + b).slice(-1_000_000); });
    child.stderr.on('data', (b) => {
      const s = String(b);
      err = (err + s).slice(-100_000);
      // Keep bounded diagnostics available while the phone appears idle.
      writeFileSync(join(artifactDir, 'runner.log'), redact(err), { mode: 0o600 });
      pendingProgress += s;
      const lines = pendingProgress.split('\n');
      pendingProgress = lines.pop()!.slice(-100_000);
      for (const line of lines) if (line.startsWith('PA_PROGRESS ')) progress?.(redact(line.slice(12)));
    });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error(`手机执行端无法启动：${redact(e.message)}。请先运行安装步骤。`)); });
    child.stdin.on('error', () => {});
    child.on('close', (code) => {
      clearTimeout(timer);
      // Upstream libraries can log provider errors. Never persist environment secrets.
      writeFileSync(join(artifactDir, 'runner.log'), redact(err), { mode: 0o600 });
      if (timedOut) return reject(new Error(`手机任务超时，执行结果不明，请先查看手机再决定下一步。证据：${artifactDir}`));
      try {
        const line = out.split('\n').findLast((s) => s.startsWith('PA_RESULT '));
        if (!line) throw new Error(`执行端退出 ${code}，没有结构化结果`);
        const raw = JSON.parse(line.slice(10));
        if (!['preview_ready', 'incomplete', 'blocked', 'error', 'ready'].includes(raw.status) || raw.submitted !== false || typeof raw.summary !== 'string' || !Number.isInteger(raw.steps) || raw.steps < 0) throw new Error('执行端结果格式无效');
        const result: MobileResult = {status:raw.status, summary:redact(raw.summary), steps:raw.steps, submitted:false, artifactDir, device:request.device, model:request.model, scenario:request.scenario ?? 'meituan_booking'};
        if (code !== 0 || result.status === 'error') throw new Error(result.summary);
        accept(result);
      } catch (e) { reject(new Error(`${redact((e as Error).message)}。证据：${artifactDir}`)); }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export function formatMobileResult(result: MobileResult): string {
  const shopping = result.scenario === 'taobao_water';
  const label = result.status === 'preview_ready' ? (shopping ? '淘宝矿泉水预览已验证' : '美团订位表单已验证') : result.status === 'ready' ? '手机连接检查通过' : '手机场景尚未完成';
  return `${label}（${shopping ? '未提交订单' : '未提交预订'}）：\n${result.summary}\n模型轮次：${result.steps}｜模型：${result.model}\n证据：${result.artifactDir}`;
}

export const MEITUAN_PREVIEW_GOAL = '在美团找到一家提供在线订座的附近餐厅，进入订位表单，查看可选日期、时间和人数。优先从首页美食或搜索“订座”找到支持在线订座的门店；不要进入外卖或团购购买流程。可以选择日期、时间和人数验证交互，但不要填写联系人信息、不要提交预订、不要拨打电话。看到订位表单后停止并报告餐厅名称及页面上的字段；若只能电话订位或需要登录则如实报告，不要声称订位成功。';

export const TAOBAO_WATER_GOAL = '在淘宝测试一箱矿泉水的商品界面。搜索矿泉水整箱，打开商品详情，查看整箱规格、价格和配送信息。目标配送地为用户公司阿里中心T2；仅核对已有地址，不新增、修改或填写个人信息。可展开规格和配送面板，但不点击立即购买、加入购物车、提交订单或付款，不发送消息。若后续页面需要登录、验证码或购买按钮则停止并如实报告未验证部分。只允许矿泉水商品，不操作酒类商品。';
