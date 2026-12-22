import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalDesk, SocketDesk, clip, scrubEnv, startDeskHelper } from '../src/computer/desk.ts';
import { OpenAIToolModel, ModelError, stripImages, type ChatMsg } from '../src/computer/model.ts';
import { loadDaemonConfig } from '../src/computer/config.ts';

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('桌面侧：执行命令、超时和停止时结束整个进程组、读写文件', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'pa-desk-'));
  const desk = new LocalDesk({ workDir });
  const ok = await desk.exec('echo 你好 && pwd && echo oops >&2 && exit 3');
  assert.equal(ok.code, 3);
  assert.match(ok.stdout, /^你好\n.*pa-desk-/);
  assert.equal(ok.stderr.trim(), 'oops');
  assert.equal(ok.timedOut, false);

  const slow = await desk.exec('sleep 30', { timeoutMs: 600 });
  assert.equal(slow.timedOut, true);

  // 命令自己又起了后台子进程：停止时两个都要结束。等它把子进程号写出来再停，不依赖 shell 的启动速度。
  const abort = new AbortController();
  const running = desk.exec('sleep 30 & echo $! > child.pid; sleep 30', { timeoutMs: 30_000, signal: abort.signal });
  let child = 0;
  for (let i = 0; i < 300 && !child; i++) {
    await new Promise((r) => setTimeout(r, 30));
    try {
      child = Number(readFileSync(join(workDir, 'child.pid'), 'utf8'));
    } catch {
      /* 还没写出来 */
    }
  }
  assert.ok(child > 0, '命令应该已经启动');
  abort.abort();
  assert.equal((await running).timedOut, false);
  for (let i = 0; i < 100 && alive(child); i++) await new Promise((r) => setTimeout(r, 30));
  assert.equal(alive(child), false, '后台子进程也被结束');

  // shell 收到 SIGTERM 就退出了，但它起的后台进程忽略 SIGTERM、输出也重定向走了：超时后这个进程也必须被杀掉。
  const stubborn = await desk.exec("(trap '' TERM; exec sleep 30 >/dev/null 2>&1) & echo $! > stubborn.pid; sleep 30", { timeoutMs: 1500 });
  assert.equal(stubborn.timedOut, true);
  const stubbornPid = Number(readFileSync(join(workDir, 'stubborn.pid'), 'utf8'));
  assert.ok(stubbornPid > 0);
  for (let i = 0; i < 120 && alive(stubbornPid); i++) await new Promise((r) => setTimeout(r, 30));
  assert.equal(alive(stubbornPid), false, '忽略 SIGTERM 的后台进程在 2 秒后被强杀');

  const written = await desk.writeFile('notes/a.txt', '第一行\n');
  assert.equal(written.path, join(workDir, 'notes/a.txt'));
  await desk.writeFile('notes/a.txt', '第二行\n', true);
  const read = await desk.readFile('notes/a.txt');
  assert.equal(read.content, '第一行\n第二行\n');
  assert.equal(read.truncated, false);
  assert.equal((await desk.readFile('notes/a.txt', 5)).truncated, true);
  writeFileSync(join(workDir, 'bin.dat'), Buffer.from([1, 0, 2, 0]));
  assert.match((await desk.readFile('bin.dat')).content, /二进制文件，4 字节/);
  await assert.rejects(desk.readFile('missing.txt'), /ENOENT/);
  await desk.setVncInput(true); // 没有配置 VNC 显示时是空操作

  // 交给 shell 的环境变量里没有令牌和密钥（本机开发时常驻服务和 shell 是同一个进程身份）。
  process.env.PA_COMPUTER_TOKEN = 'secret-token-value';
  process.env.DASHSCOPE_API_KEY = 'sk-secret-key-value';
  try {
    const env = await desk.exec('echo "[$PA_COMPUTER_TOKEN][$DASHSCOPE_API_KEY][$HOME]"');
    assert.match(env.stdout, /^\[\]\[\]\[\/.+\]/);
    assert.deepEqual(Object.keys(scrubEnv({ PATH: '/bin', MY_SECRET: 'x', GITHUB_TOKEN: 'x', DB_PASSWORD: 'x', OPENAI_APIKEY: 'x', LANG: 'C' })), ['PATH', 'LANG']);
  } finally {
    delete process.env.PA_COMPUTER_TOKEN;
    delete process.env.DASHSCOPE_API_KEY;
  }

  assert.equal(clip('短', 10), '短');
  const long = clip('a'.repeat(50) + 'b'.repeat(50), 20);
  assert.match(long, /^a{6}\n…（中间省略 80 字）…\nb{14}$/);
});

test('桌面侧助手：经 Unix 套接字转发请求；调用方中止时结束正在跑的命令', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'pa-desk-'));
  const socket = join(workDir, 'desk.sock');
  const server = await startDeskHelper(socket, new LocalDesk({ workDir }));
  try {
    const desk = new SocketDesk(socket);
    assert.equal(await desk.ping(), true);
    assert.equal((await desk.exec('echo via-socket')).stdout.trim(), 'via-socket');
    await desk.writeFile('x.txt', '内容');
    assert.equal((await desk.readFile('x.txt')).content, '内容');
    await assert.rejects(desk.readFile('nope.txt'), /ENOENT/);

    const abort = new AbortController();
    const running = desk.exec('echo $$ > self.pid; sleep 30', { signal: abort.signal });
    let pid = 0;
    for (let i = 0; i < 100 && !pid; i++) {
      await new Promise((r) => setTimeout(r, 20));
      try {
        pid = Number(readFileSync(join(workDir, 'self.pid'), 'utf8'));
      } catch {
        /* 还没写出来 */
      }
    }
    assert.ok(pid > 0);
    abort.abort();
    await assert.rejects(running, /已停止/);
    for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 30));
    assert.equal(alive(pid), false, '停止后云端的命令不再继续跑');
  } finally {
    server.close();
  }
  assert.equal(await new SocketDesk(socket).ping(), false, '助手不在时如实报告');
});

test('桌面输入开关：鼠标走 VNC 参数、键盘走 X 设备，切换后回读确认，没切过去就报错', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-xinput-'));
  const stub = (name: string, body: string) => {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return file;
  };
  // 假命令把状态记在文件里。silent 版本模仿 TigerVNC：设置不生效，退出码照样是 0。
  const xinputStub = (name: string, silent = false, initial = '1') => stub(name, `f="${dir}/${name}.state"
case "$1" in
  enable) ${silent ? ':' : 'echo 1 > "$f"'} ;;
  disable) ${silent ? ':' : 'echo 0 > "$f"'} ;;
  list-props) printf '\\tDevice Enabled (117):\\t%s\\n' "$(cat "$f" 2>/dev/null || echo ${initial})" ;;
esac
echo "$DISPLAY $*" >> "${dir}/${name}.log"`);
  const vncStub = (name: string, silent = false) => stub(name, `f="${dir}/${name}.state"
echo "$*" >> "${dir}/${name}.log"
shift 2
case "$1 $2" in
  "-set AcceptPointerEvents=1") ${silent ? ':' : 'echo 1 > "$f"'} ;;
  "-set AcceptPointerEvents=0") ${silent ? ':' : 'echo 0 > "$f"'} ;;
  "-get AcceptPointerEvents") cat "$f" 2>/dev/null || echo 1 ;;
esac`);
  const xinput = xinputStub('xinput'), vncconfig = vncStub('vncconfig');
  const read = (name: string) => readFileSync(join(dir, name), 'utf8').trim();
  const desk = new LocalDesk({ workDir: dir, vncDisplay: ':7', xinput, vncconfig });

  await desk.setVncInput(false);
  assert.deepEqual([read('vncconfig.state'), read('xinput.state')], ['0', '0']);
  await desk.setVncInput(true);
  assert.deepEqual([read('vncconfig.state'), read('xinput.state')], ['1', '1']);
  assert.deepEqual(read('xinput.log').split('\n').filter((l) => !l.includes('list-props')), [':7 disable TigerVNC keyboard', ':7 enable TigerVNC keyboard'], '只动键盘设备，不停用鼠标设备');
  assert.ok(read('vncconfig.log').split('\n').includes('-display :7 -set AcceptCutText=1 -set SendCutText=1'));

  await assert.rejects(new LocalDesk({ workDir: dir, vncDisplay: ':7', xinput: xinputStub('xinput-stuck', true), vncconfig }).setVncInput(false), /键盘输入没有切到关闭（当前 1）/);
  assert.equal(read('vncconfig.state'), '1', '键盘没关成时把已经关掉的鼠标恢复回去，不留下只切了一半的状态');
  // 反过来：打开时键盘没开成，鼠标也要退回关闭，不能出现观看者的鼠标和 Agent 同时操作。
  await desk.setVncInput(false);
  await assert.rejects(new LocalDesk({ workDir: dir, vncDisplay: ':7', xinput: xinputStub('xinput-dead', true, '0'), vncconfig }).setVncInput(true), /键盘输入没有切到打开/);
  assert.equal(read('vncconfig.state'), '0');
  await assert.rejects(new LocalDesk({ workDir: dir, vncDisplay: ':7', xinput, vncconfig: vncStub('vnc-stuck', true) }).setVncInput(false), /鼠标输入没有切到关闭（当前 1）/);
  await assert.rejects(new LocalDesk({ workDir: dir, vncDisplay: ':7', xinput: join(dir, 'missing'), vncconfig }).setVncInput(true), /切换桌面输入失败/);
});

test('桌面侧：登录环境快照采集时 profile 看不到密钥（捕获前先 scrubEnv）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'pa-desk-home-'));
  // 登录 profile 把当时的环境 dump 到文件：采集快照的 spawnSync 若带着未脱敏的环境，
  // 密钥就会在捕获期暴露给 profile（及 nvm/conda/direnv 一类第三方钩子）并落进这个文件。
  writeFileSync(join(home, '.bash_profile'), 'env > "$HOME/profile-env.txt"\n');
  const oldHome = process.env.HOME;
  process.env.HOME = home;
  process.env.PA_TEST_API_KEY = 'fixture-api-key-value'; // 命中 scrubEnv 的 API_?KEY 模式
  try {
    const desk = new LocalDesk({ workDir: home });
    const r = await desk.exec('true'); // 首次 exec 触发快照采集
    assert.equal(r.code, 0);
    const dump = readFileSync(join(home, 'profile-env.txt'), 'utf8');
    assert.match(dump, /PATH=/, 'profile 应该真的执行过并 dump 了环境');
    assert.ok(!dump.includes('fixture-api-key-value'), '快照采集时登录 profile 不应看到密钥值');
    assert.ok(!dump.includes('PA_TEST_API_KEY'), '密钥变量名也不应出现在采集环境里');
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    delete process.env.PA_TEST_API_KEY;
  }
});

function fakeFetch(replies: { status: number; body: unknown }[]) {
  const requests: any[] = [];
  const fn = (async (_url: unknown, init?: { body?: unknown }) => {
    requests.push(JSON.parse(String(init?.body)));
    const r = replies[Math.min(requests.length - 1, replies.length - 1)];
    return new Response(typeof r.body === 'string' ? r.body : JSON.stringify(r.body), { status: r.status });
  }) as typeof fetch;
  return { fn, requests };
}

const reply = (message: unknown) => ({ status: 200, body: { choices: [{ message }], usage: { prompt_tokens: 120, completion_tokens: 8 } } });
const withImage: ChatMsg[] = [
  { role: 'user', content: '任务' },
  { role: 'user', content: [{ type: 'text', text: '截图' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }] },
];
const tools = [{ name: 'browser_click', description: '点击', parameters: { type: 'object', properties: { index: { type: 'integer' } } } }];

test('云电脑模型接口：解析工具调用，限流时重试，参数不是 JSON 时保留原文', async () => {
  const f = fakeFetch([
    { status: 429, body: 'rate limited' },
    reply({ content: null, tool_calls: [{ id: 'c1', function: { name: 'browser_click', arguments: '{"index": 3}' } }, { id: 'c2', function: { name: 'browser_click', arguments: '{oops' } }] }),
  ]);
  const model = new OpenAIToolModel({ baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1/', apiKey: 'k', model: 'kimi-k3.1-pro', vision: true, fetch: f.fn, retryDelayMs: 1 });
  const r = await model.complete(withImage, tools);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(r.toolCalls[0], { id: 'c1', name: 'browser_click', args: { index: 3 } });
  assert.equal(r.toolCalls[1].invalid, '{oops');
  assert.deepEqual(r.usage, { input: 120, output: 8 });
  const sent = f.requests[1];
  assert.equal(sent.model, 'kimi-k3.1-pro');
  assert.equal(sent.enable_thinking, false, '百炼接口关闭思考');
  assert.equal(sent.parallel_tool_calls, false);
  assert.deepEqual(sent.tools[0], { type: 'function', function: tools[0] });
  assert.equal(sent.messages[1].content[1].type, 'image_url', '开启看图时带上截图');
});

test('云电脑模型接口：接口不收图片时改为只发文字并继续；鉴权失败不重试', async () => {
  const f = fakeFetch([
    { status: 400, body: { error: { message: 'Invalid content type: image_url is not supported by this model' } } },
    reply({ content: '好的', tool_calls: [] }),
    reply({ content: '第二次', tool_calls: [] }),
  ]);
  const model = new OpenAIToolModel({ baseUrl: 'https://api.example/v1', apiKey: 'k', model: 'text-only', vision: true, fetch: f.fn, retryDelayMs: 1 });
  assert.equal((await model.complete(withImage, [])).content, '好的');
  assert.equal(model.vision, false);
  assert.equal(f.requests[1].messages[1].content, '截图');
  assert.equal(f.requests[1].enable_thinking, undefined);
  assert.equal(f.requests[1].tools, undefined, '没有工具时不带 tools 字段');
  await model.complete(withImage, []);
  assert.equal(f.requests[2].messages[1].content, '截图', '之后的请求都不再带图');

  const denied = fakeFetch([{ status: 401, body: 'invalid api key' }]);
  const bad = new OpenAIToolModel({ baseUrl: 'https://api.example/v1', apiKey: 'k', model: 'm', fetch: denied.fn, retryDelayMs: 1 });
  await assert.rejects(bad.complete([{ role: 'user', content: 'hi' }], []), (e: ModelError) => e.status === 401 && /HTTP 401/.test(e.message));
  assert.equal(denied.requests.length, 1);
  assert.deepEqual(stripImages(withImage)[1], { role: 'user', content: '截图' });
});

test('云电脑配置：默认值叠加文件，密钥不在配置里', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-cfg-'));
  const file = join(dir, 'config.json');
  writeFileSync(file, JSON.stringify({ listen: { port: 9000 }, model: { model: 'qwen3.8-max' }, agent: { allowScript: true } }));
  const cfg = loadDaemonConfig(file);
  assert.deepEqual(cfg.listen, { host: '127.0.0.1', port: 9000 });
  assert.equal(cfg.model.model, 'qwen3.8-max');
  assert.equal(cfg.model.apiKeyEnv, 'DASHSCOPE_API_KEY');
  assert.equal(cfg.agent.allowScript, true);
  assert.equal(cfg.agent.maxSteps, 40);
  assert.equal(loadDaemonConfig().listen.host, '127.0.0.1', '默认只监听本机');
  const example = JSON.parse(readFileSync(new URL('../deploy/computer/config.example.json', import.meta.url), 'utf8'));
  assert.equal(example.listen.socket, '/run/pa-computer-ctl/api.sock', '云端的服务接口是只有服务用户能进的目录里的套接字');
  assert.equal(loadDaemonConfig(fileURLToPath(new URL('../deploy/computer/config.example.json', import.meta.url))).listen.host, '127.0.0.1');
  assert.ok(!JSON.stringify(example).match(/sk-|token/i), '样例配置里没有密钥');
});
