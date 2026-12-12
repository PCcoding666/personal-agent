// 属性测试 j：脱敏幂等（redact 多层叠加不泄漏、不重复改写、不误伤安全文本）。
// 锚点：test/control.test.ts「脱敏与渲染」（redact 示例）、test/task-traces.test.ts（router.log 脱敏）。
// 契约：
//   1. 幂等：redact(redact(t)) === redact(t)——采集、轨迹、网页多层各过一遍 redact 不得二次改写。
//   2. 密钥永不残留：生成的每类密钥（逐条唯一）在输出里整体消失，且留下对应脱敏标记。
//   3. 安全文本原样保留：不含密钥模式的文本不得被改写。
// 全部为纯函数夹具，无 IO、无网络。
import assert from 'node:assert/strict';
import { redact } from '../../src/context/redact.ts';
import { prop, array, chain, int, map, pickOf, record, tuple, type Gen, type Rng } from './kit.ts';

const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const B64URL = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-';

function body(rng: Rng, pool: string, min: number, max: number): string {
  const n = rng.int(min, max);
  let out = '';
  for (let i = 0; i < n; i++) out += rng.pick([...pool]);
  return out;
}

interface Secret { family: string; value: string; marker: RegExp }

/** 每类密钥生成一个逐条唯一的实例；前后保证非词边界（\b 可命中）。 */
const genSecret: Gen<Secret> = (rng) => {
  const kind = rng.nat(7);
  switch (kind) {
    case 0: return { family: 'prefix-key', value: `${rng.pick(['sk', 'ak', 'pk', 'rk'])}-${body(rng, ALNUM + '_-', 16, 40)}`, marker: /密钥已脱敏/ };
    case 1: return { family: 'github', value: `gh${rng.pick(['p', 'o', 'u', 's', 'r'])}_${body(rng, ALNUM, 20, 36)}`, marker: /GitHub 令牌已脱敏/ };
    case 2: return { family: 'slack', value: `xox${rng.pick(['a', 'b', 'p', 'r'])}-${body(rng, ALNUM + '-', 10, 24)}`, marker: /Slack 令牌已脱敏/ };
    case 3: return { family: 'aws', value: `AKIA${body(rng, '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ', 16, 16)}`, marker: /AWS 密钥已脱敏/ };
    case 4: return { family: 'aliyun', value: `LTAI${body(rng, ALNUM, 12, 20)}`, marker: /阿里云 AccessKey 已脱敏/ };
    case 5: {
      const seg = () => body(rng, B64URL, 10, 20);
      return { family: 'jwt', value: `eyJ${seg()}.${seg()}.${seg()}`, marker: /JWT 已脱敏/ };
    }
    case 6: {
      const t = rng.pick(['RSA', 'EC', 'OPENSSH']);
      return { family: 'private-key', value: `-----BEGIN ${t} PRIVATE KEY-----\n${body(rng, B64URL, 20, 60)}\n-----END ${t} PRIVATE KEY-----`, marker: /私钥已脱敏/ };
    }
    default: {
      const key = rng.pick(['api_key', 'apikey', 'api-key', 'API_KEY', 'secret', 'Token', 'PASSWORD', 'passwd', 'Authorization']);
      const q = rng.pick(['', '"', "'"]);
      const sep = rng.pick([':', '=', ' : ', ' = ']);
      const bearer = rng.bool(0.3) ? 'Bearer ' : '';
      const value = body(rng, ALNUM + '_-+=./', 8, 24);
      return { family: 'kv', value: `${key}${q}${sep}${q}${bearer}${value}${q}`, marker: /已脱敏/ };
    }
  }
};

const SAFE_FRAGMENTS = [
  '今天去杭州黄龙饭店附近吃粤菜', '预算人均 200 以内，朋友聚餐', '帮我看看排队要多久',
  'the quick brown fox jumps over the lazy dog', 'CI 已经修好，测试全部通过',
  'sk-short', 'ghp_tooshort', 'token 这个词单独出现', 'AKIA123', 'LTAI短',
  '普通文本没有密钥', 'xoxb-短', 'eyJabc.def.ghi', '-----BEGIN 不是私钥-----',
];

/** 安全片段与密钥交错，随机空白/标点连接；密钥两侧保证非词字符。 */
const genMixed: Gen<{ text: string; secrets: Secret[] }> = chain(
  array(tuple(pickOf(SAFE_FRAGMENTS), genSecret), 1, 6),
  (parts) => (rng) => {
    const secrets: Secret[] = [];
    let text = '';
    for (const [safe, secret] of parts) {
      text += safe + rng.pick([' ', '\n', '，', '。 ', ' ']);
      text += secret.value;
      text += rng.pick([' ', '\n', '，', '。', ' ']);
      secrets.push(secret);
    }
    text += rng.pick(SAFE_FRAGMENTS);
    return { text, secrets };
  },
);

prop('脱敏幂等：redact(redact(t)) === redact(t)，多层叠加不二次改写', 7221, 200, genMixed, ({ text }) => {
  const once = redact(text);
  const twice = redact(once);
  assert.equal(twice, once, '第二遍 redact 不得再改写（幂等）');
});

prop('脱敏完备：每类唯一密钥整体消失并留下对应标记', 7222, 200, genMixed, ({ text, secrets }) => {
  const out = redact(text);
  for (const s of secrets) {
    if (!s.value || !text.includes(s.value)) continue; // 空值/已被收缩掉的密钥无意义，跳过以免收缩退化
    assert.ok(!out.includes(s.value), `${s.family} 密钥不得残留：${s.value.slice(0, 12)}…`);
    assert.match(out, s.marker, `${s.family} 应留下对应脱敏标记`);
  }
});

prop('脱敏不误伤：不含密钥模式的安全文本原样保留', 7223, 200,
  map(array(pickOf(SAFE_FRAGMENTS), 1, 8), (parts) => parts.join(' \n ')),
  (text) => {
    assert.equal(redact(text), text, '安全文本不得被改写');
  },
);

// 键序/大小写变体的 kv 密钥：同一密钥的不同书写形态都必须被脱敏，且脱敏后互不残留。
prop('脱敏 kv 变体：大小写/引号/Bearer 组合一律命中且幂等', 7224, 200,
  record({
    key: pickOf(['api_key', 'API-KEY', 'Secret', 'TOKEN', 'password', 'Authorization']),
    sep: pickOf([':', '=', ': ', '= ']),
    quoted: pickOf([true, false]),
    bearer: pickOf([true, false]),
    value: chain(int(8, 24), (n) => (rng) => body(rng, ALNUM, n, n)),
  }),
  ({ key, sep, quoted, bearer, value }) => {
    // 收缩可能删键/截短字符串：非法输入抛 TypeError（不算反例），保证最小反例仍是合法 kv 密钥。
    if (!['api_key', 'API-KEY', 'Secret', 'TOKEN', 'password', 'Authorization'].includes(key)) throw new TypeError('invalid key');
    if (![':', '=', ': ', '= '].includes(sep)) throw new TypeError('invalid sep');
    if (typeof value !== 'string' || value.length < 8) throw new TypeError('invalid value');
    const q = quoted ? '"' : '';
    const text = `前文 ${key}${q}${sep}${q}${bearer ? 'Bearer ' : ''}${value}${q} 后文`;
    const out = redact(text);
    assert.ok(!out.includes(value), 'kv 值不得残留');
    assert.match(out, /已脱敏/);
    assert.equal(redact(out), out, 'kv 脱敏后必须幂等');
    assert.ok(out.startsWith('前文 ') && out.endsWith(' 后文'), '前后安全文本必须保留');
  },
);
