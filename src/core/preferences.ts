// 个人生活与工具使用偏好记忆：用户可直接编辑，严格与私密身份信息及密钥凭据隔离。
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { redact } from '../context/redact.ts';
import { looksLikePrivateIdentity } from '../private/identity.ts';

export const DEFAULT_PREFERENCES_TEMPLATE = `# 个人生活与工具使用偏好（可随时编辑，不放密码、身份证、银行卡或 API Key）

- 买日用品、急用物品（如一次性用品、水、纸巾等）优先用美团闪购或小象超市；比价网购或非急用再选淘宝或京东。
- 附近找餐厅、餐饮排队取号优先美团；看餐厅评价与榜单可查大众点评。
- 公开资料调研、网页比价或整理文档优先用云电脑浏览器或公开网页检索。
`;

const CREDENTIAL_PATTERN =
  /(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|Bearer\s+\S{12,}|(?:api[_-]?key|password|secret|token|密码|银行卡|身份证号)\s*[:=：]\s*\S)/iu;

export function defaultPreferencesPath(dbPath: string, configured?: string): string | undefined {
  if (configured?.trim()) return resolve(configured.trim());
  if (!dbPath || dbPath === ':memory:') return undefined;
  return join(dirname(resolve(dbPath)), 'preferences.md');
}

export function containsSensitivePreference(text: string): boolean {
  if (!text) return false;
  const normalized=text.normalize('NFKC').replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}\u2800\ufff9-\ufffb]/gu,'');
  return looksLikePrivateIdentity(text) || CREDENTIAL_PATTERN.test(normalized) || redact(normalized)!==normalized ||
    /(?:^|\D)(?:1[3-9]\d{9}|\d{15,19})(?!\d)|[\w.+-]+@[\w.-]+\.[a-z]{2,}/i.test(normalized);
}

export function sanitizePreferences(raw: string, maxChars = 2000): string {
  const safeLines: string[] = [];
  for (const line of raw.replace(/\r\n?/g, '\n').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (/^<!--[\s\S]*-->$/.test(trimmed)) continue;
    if (containsSensitivePreference(trimmed)) continue;
    safeLines.push(trimmed);
  }
  const joined = safeLines.join('\n').trim();
  return joined.length <= maxChars ? joined : `${joined.slice(0, maxChars - 1)}…`;
}

export class PreferencesStore {
  readonly path?: string;

  constructor(path?: string) {
    this.path = path ? resolve(path) : undefined;
  }

  loadRaw(): string {
    if (!this.path || !existsSync(this.path)) return '';
    try {
      return readFileSync(this.path, 'utf8');
    } catch {
      return '';
    }
  }

  loadForRouter(maxChars = 2000): string {
    const raw = this.loadRaw();
    return raw ? sanitizePreferences(raw, maxChars) : '';
  }

  save(content: string): string {
    if (!this.path) throw new Error('当前内存模式未配置偏好文件路径（preferencesFile）。');
    const normalized = content.replace(/\r\n?/g, '\n');
    for (const line of normalized.split('\n')) {
      if (containsSensitivePreference(line)) {
        throw new Error('偏好记忆仅保存生活与工具习惯，不能写入私密身份信息或密钥凭据。');
      }
    }
    const finalText = normalized.endsWith('\n') ? normalized : `${normalized}\n`;
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, finalText, { encoding: 'utf8', mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
    return finalText;
  }

  append(line: string): string {
    const clean = line.trim();
    if (!clean) throw new Error('请提供要添加的偏好内容。');
    if (containsSensitivePreference(clean)) {
      throw new Error('偏好记忆仅保存生活与工具习惯，不能写入私密身份信息或密钥凭据。');
    }
    const existing = this.loadRaw() || DEFAULT_PREFERENCES_TEMPLATE;
    const bullet = clean.startsWith('-') || clean.startsWith('*') ? clean : `- ${clean}`;
    const sep = existing.endsWith('\n') ? '' : '\n';
    return this.save(`${existing}${sep}${bullet}\n`);
  }

  initIfMissing(): { created: boolean; path?: string; content: string } {
    if (!this.path) throw new Error('当前内存模式未配置偏好文件路径（preferencesFile）。');
    if (existsSync(this.path)) return { created: false, path: this.path, content: this.loadRaw() };
    const content = this.save(DEFAULT_PREFERENCES_TEMPLATE);
    return { created: true, path: this.path, content };
  }
}
