import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDesk, SocketDesk, clip, startDeskHelper } from '../src/computer/desk.ts';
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

test('桌面侧：执行命令、超时终止整个进程组、读写文件', async () => {
  const workDir = mkdtempSync(join(tmpdir(), 'pa-desk-'));
  const desk = new LocalDesk({ workDir });
  const ok = await desk.exec('echo 你好 && pwd && echo oops >&2 && exit 3');
  assert.equal(ok.code, 3);
  assert.match(ok.stdout, /^你好\n.*pa-desk-/);
  assert.equal(ok.stderr.trim(), 'oops');
  assert.equal(ok.timedOut, false);

  // 命令自己又起了后台子进程：超时后两个都要结束。
  const slow = await desk.exec('sleep 30 & echo $! > child.pid; sleep 30', { timeoutMs: 2000 });
  assert.equal(slow.timedOut, true);
  const child = Number(readFileSync(join(workDir, 'child.pid'), 'utf8'));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(alive(child), false, '后台子进程也被结束');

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
  assert.equal(example.listen.host, '127.0.0.1');
  assert.ok(!JSON.stringify(example).match(/sk-|token/i), '样例配置里没有密钥');
});
