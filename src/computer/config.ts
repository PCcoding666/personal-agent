// 云端常驻服务的配置：默认值叠加一个 JSON 文件。密钥不进配置文件，只走环境变量。
import { readFileSync } from 'node:fs';
import { DEFAULT_DAEMON_CONFIG, type DaemonConfig } from './types.ts';

function merge<T>(base: T, patch: any): T {
  if (Array.isArray(patch) || typeof patch !== 'object' || patch === null) return patch as T;
  const out: any = { ...base };
  for (const k of Object.keys(patch)) out[k] = k in out ? merge(out[k], patch[k]) : patch[k];
  return out;
}

export function loadDaemonConfig(file?: string): DaemonConfig {
  const base = structuredClone(DEFAULT_DAEMON_CONFIG);
  return file ? merge(base, JSON.parse(readFileSync(file, 'utf8'))) : base;
}
