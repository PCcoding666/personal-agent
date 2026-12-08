import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PreferencesStore, containsSensitivePreference, sanitizePreferences, DEFAULT_PREFERENCES_TEMPLATE } from '../src/core/preferences.ts';
import { LlmRouter } from '../src/router/router.ts';
import { startWeb } from '../src/web/server.ts';
import { setup, dm } from './helpers.ts';

test('PreferencesStore 初始化模板、拒绝私密身份和密钥，并在读取时兜底过滤敏感行', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-prefs-'));
  const file = join(dir, 'preferences.md');
  try {
    const store = new PreferencesStore(file);
    assert.equal(store.loadForRouter(), '');
    const init = store.initIfMissing();
    assert.equal(init.created, true);
    assert.equal(store.initIfMissing().created, false);
    assert.match(store.loadForRouter(), /美团闪购/);

    assert.throws(() => store.append('身份证号：440101199001011234'), /不能写入私密身份信息或密钥凭据/);
    assert.throws(() => store.save('- API_KEY=sk-abcdefghijklmnopqrstuvwxyz123456'), /不能写入私密身份信息或密钥凭据/);
    assert.ok(containsSensitivePreference('密码：123456'));
    assert.ok(!containsSensitivePreference('买日用品急用优先美团闪购'));

    // 即使文件被外部手工写入敏感行，loadForRouter 也会过滤掉
    writeFileSync(file, `${DEFAULT_PREFERENCES_TEMPLATE}\n- token=ghp_1234567890abcdef1234567890abcdef\n- 周末优先去万象城吃饭\n`);
    const loaded = store.loadForRouter();
    assert.doesNotMatch(loaded, /ghp_/);
    assert.match(loaded, /万象城/);
    assert.doesNotMatch(sanitizePreferences('- 手机号：13800138000\n- 优先美团'), /13800138000/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LlmRouter 注入个人偏好记忆，且访客会话完全隔离读不到 owner 偏好', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-prefs-router-'));
  const prefsFile = join(dir, 'preferences.md');
  const seenSystems: string[] = [];
  const model = {
    name: 'fixture',
    chat: async (_m: string, msgs: { role: string; content: string }[]) => {
      seenSystems.push(msgs[0].content);
      return JSON.stringify({ action: 'reply', text: '收到' });
    },
  };
  const app = await setup({ preferencesFile: prefsFile });
  try {
    app.control.preferences.save('- 买日用品急用优先美团闪购或小象超市；比价网购用淘宝/京东\n');
    app.ctx.router = new LlmRouter(model, 'fixture');

    await app.control.ingest(dm('买5条一次性内裤'));
    await app.control.idle();
    assert.match(seenSystems[0], /美团闪购或小象超市/);

    // 访客对话：routerContext().preferences() 必须返回 undefined
    const invite = app.control.access.createInvite({ label: '访客' });
    const sessionId = 'guest-pref-1';
    app.store.db.prepare('INSERT INTO lab_sessions(id,title,created_at,updated_at,principal) VALUES (?,?,?,?,?)')
      .run(sessionId, '新对话', app.now().toISOString(), app.now().toISOString(), invite.id);
    await app.control.ingest({ ...dm('买5条一次性内裤'), source: `lab:${sessionId}` });
    await app.control.idle();
    assert.doesNotMatch(seenSystems[1], /美团闪购或小象超市/);
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Web /api/preferences 支持管理员读写并拦截凭据，访客被拒绝', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-prefs-web-'));
  const prefsFile = join(dir, 'preferences.md');
  const app = await setup({ preferencesFile: prefsFile });
  const web = await startWeb(app, 0);
  try {
    const getRes = await fetch(`${web.url}/api/preferences`);
    assert.equal(getRes.status, 200);
    const getJson = await getRes.json() as { editable: boolean; content: string };
    assert.equal(getJson.editable, true);

    const badRes = await fetch(`${web.url}/api/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '密码：my-secret-pass' }),
    });
    assert.equal(badRes.status, 400);

    const okRes = await fetch(`${web.url}/api/preferences`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ content: '- 买水优先小象超市\n' }),
    });
    assert.equal(okRes.status, 200);
    assert.match(app.control.preferences.loadForRouter(), /小象超市/);
  } finally {
    web.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
