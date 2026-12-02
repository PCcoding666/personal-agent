// 用测试数据起一个只含工作台的本地服务，方便在浏览器里看界面。不连手机、微信和模型。
// 用法：node --no-warnings scripts/lab-preview.ts [端口]
import { join } from 'node:path';
import { setup } from '../test/helpers.ts';
import { startWeb } from '../src/web/server.ts';

const port = Number(process.argv[2] ?? 8799);
const app = await setup();
// 手机的暂停开关和截图目录默认在当前目录的 data/ 下。指到临时目录，预览里点「暂停」才不会碰到正在运行的服务。
app.config.mobile.artifactsDir = join(app.fx.root, 'mobile', 'runs');
const owner = app.config.owner.id;

app.ctx.router = {decide: async event => {
  const text = event.text ?? '';
  if (/你好|谢谢/.test(text)) return {action: 'reply', text: '你好，我在。可以直接告诉我要办的事。'};
  return {action: 'new_task', kind: 'generic', title: text.slice(0, 24), ack: '收到，开始处理。'};
}};
let runs = 0;
app.ctx.workers.set('builtin', {name: 'builtin', run: async (task, _inbox, tools) => {
  runs++;
  if (/审批|下单/.test(task.title)) {
    const approvalId = tools.requestApproval('允许提交这次订单', {scope: 'preview'});
    return {status: 'waiting_user', reason: 'approval', approvalId, prompt: '要提交订单吗？', checkpoint: {}};
  }
  if (/几个人|人数/.test(task.title) && runs % 2) {
    const prompt = '一共几个人到店？';
    return {status: 'waiting_user', reason: 'question', prompt, checkpoint: {waitPrompt: prompt}};
  }
  await new Promise(resolve => setTimeout(resolve, 1500));
  return {status: 'done', summary: '已完成：' + task.title + '。\n这是一段示例结果，用来看任务卡片的排版。'};
}});

const server = await startWeb(app, port, {
  deviceBusy: () => false,
  captureScreen: async () => { throw new Error('预览服务没有接手机'); },
});

const post = async (path: string, body: object) => {
  const response = await fetch(server.url + path, {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body)});
  return await response.json() as {id?: string};
};
const seed = async (texts: string[], daysAgo: number) => {
  const {id} = await post('/api/lab/sessions', {});
  for (const [i, text] of texts.entries()) await post(`/api/lab/sessions/${id}/chat`, {text, clientId: `preview-${id}-${i}`});
  await app.control.idle();
  // 测试用的时钟是固定的，这里按真实时间回填，列表才会分到「今天、昨天、7 天内、更早」。
  const at = new Date(Date.now() - daysAgo * 86_400_000 - texts.length * 1000).toISOString();
  app.store.db.prepare('UPDATE lab_sessions SET created_at=?,updated_at=? WHERE id=?').run(at, new Date(Date.parse(at) + 500).toISOString(), id!);
};
await seed(['帮我看看这个月的话费账单有没有异常扣费，顺便对比一下上个月'], 40);
await seed(['查一下附近的粤菜'], 9);
await seed(['用携程搜这周三深圳飞杭州最便宜的机票'], 3);
await seed(['今晚 12306 广州东到深圳还有哪些车次'], 1);
await seed(['你好', '订今晚的位子，问一下几个人'], 0);
await seed(['帮我下单一箱矿泉水，需要审批'], 0);

console.log(`工作台预览：${server.url}/lab（测试数据，所有者 ${owner}）`);
