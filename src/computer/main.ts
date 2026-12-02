// 云电脑在云端的入口（本机开发也可以直接跑）：
//   node src/computer/main.ts daemon [--config <文件>]        常驻服务：Agent 循环、任务、控制权、HTTP 接口
//   node src/computer/main.ts desk-helper --socket <路径>     桌面侧助手：以桌面用户执行 shell 和文件操作
// 访问令牌从环境变量 PA_COMPUTER_TOKEN 读，模型密钥从配置里 apiKeyEnv 指定的环境变量读。
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { CdpBrowser } from './browser.ts';
import { loadDaemonConfig } from './config.ts';
import { Control } from './control.ts';
import { createDaemon } from './daemon.ts';
import { LocalDesk, SocketDesk, startDeskHelper } from './desk.ts';
import { OpenAIToolModel, ScriptedModel } from './model.ts';
import { RunStore } from './runs.ts';
import { ComputerService } from './service.ts';
import type { ScriptStep } from './types.ts';

function option(args: string[], flag: string): string | undefined {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

async function daemon(args: string[]): Promise<void> {
  const config = loadDaemonConfig(option(args, '--config'));
  const token = process.env.PA_COMPUTER_TOKEN ?? '';
  if (token.length < 16) throw new Error('没有访问令牌：请在环境变量 PA_COMPUTER_TOKEN 里放一个至少 16 位的随机串');
  const stateDir = resolve(config.stateDir);
  mkdirSync(stateDir, { recursive: true });

  const socket = config.desk.socket;
  const desk = socket ? new SocketDesk(socket) : new LocalDesk({ workDir: resolve(config.desk.workDir) });
  const control = new Control({ file: join(stateDir, 'control.json'), setInput: (enabled) => desk.setVncInput(enabled) });
  const store = new RunStore(join(stateDir, 'runs'));
  const modelReady = (): string | true =>
    config.model.provider === 'script' || process.env[config.model.apiKeyEnv]
      ? true
      : `云端没有配置模型密钥（${config.model.apiKeyEnv}）。在本机运行 deploy/computer/deploy.sh --with-model-key 写入后再试。`;
  const agentTurn = () => {
    const c = control.get();
    return c.mode === 'agent' && !c.switching;
  };
  const service = new ComputerService({
    config, store, control, desk,
    connectBrowser: () => CdpBrowser.connect(config.chrome.debugUrl, { downloadDir: config.desk.downloadDir, canAct: agentTurn }),
    makeModel: (script?: ScriptStep[]) => {
      if (script) return new ScriptedModel(script);
      if (config.model.provider === 'script') {
        if (!config.model.scriptFile) throw new Error('云端配置的是脚本模式，但没有给 model.scriptFile');
        return new ScriptedModel(JSON.parse(readFileSync(config.model.scriptFile, 'utf8')) as ScriptStep[]);
      }
      const ready = modelReady();
      if (ready !== true) throw new Error(ready);
      return new OpenAIToolModel({ baseUrl: config.model.baseUrl, apiKey: process.env[config.model.apiKeyEnv]!, model: config.model.model, vision: config.model.vision });
    },
  });
  const server = createDaemon({ config, token, service, store, control, vncPassword: process.env.PA_VNC_PASSWORD, probes: { desk: socket ? () => (desk as SocketDesk).ping() : undefined, modelReady } });
  // 监听不上（端口被占、目录不可写）就明确退出，交给 systemd 重启，不留一个没在服务的进程。
  server.once('error', (e) => {
    console.error(`pa-computer 监听失败：${(e as Error).message}`);
    process.exit(1);
  });
  const where = config.listen.socket ?? `http://${config.listen.host}:${config.listen.port}`;
  const ready = () => {
    if (config.listen.socket) chmodSync(config.listen.socket, 0o600);
    console.log(`pa-computer 已启动：${where}｜控制权 ${control.get().mode}｜模型 ${config.model.provider === 'script' ? '固定脚本（不调模型）' : config.model.model}${modelReady() === true ? '' : '（未配置密钥）'}`);
  };
  if (config.listen.socket) {
    // 套接字放在只有服务用户能进的目录里。上次异常退出留下的旧文件先删掉。
    rmSync(config.listen.socket, { force: true });
    server.listen(config.listen.socket, ready);
  } else server.listen(config.listen.port, config.listen.host, ready);
  // 先开始监听，再去把保存的控制模式落到桌面上：这一步要等桌面侧助手，不能让它拖着服务不上线。
  void control.init();
  const shutdown = () => {
    server.close();
    void service.close().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

async function deskHelper(args: string[]): Promise<void> {
  const socket = option(args, '--socket');
  if (!socket) throw new Error('用法：desk-helper --socket <路径> [--work-dir <目录>]');
  const workDir = resolve(option(args, '--work-dir') ?? join(process.env.HOME ?? '.', 'work'));
  if (!existsSync(workDir)) mkdirSync(workDir, { recursive: true });
  const server = await startDeskHelper(socket, new LocalDesk({ workDir, vncDisplay: process.env.DISPLAY }));
  // 套接字要让常驻服务所在的组能连；之后 Agent 创建的文件用普通权限，不带组写。
  chmodSync(socket, 0o660);
  process.umask(0o022);
  console.log(`pa-computer 桌面侧助手已启动：${socket}｜工作目录 ${workDir}`);
  const shutdown = () => {
    server.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const [command, ...rest] = process.argv.slice(2);
try {
  if (command === 'daemon') await daemon(rest);
  else if (command === 'desk-helper') await deskHelper(rest);
  else {
    console.error('用法：node src/computer/main.ts daemon [--config <文件>] | desk-helper --socket <路径>');
    process.exitCode = 2;
  }
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
