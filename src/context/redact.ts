// 入库前脱敏：密钥、令牌、私钥等一律替换，避免进入索引或发往模型。
const PATTERNS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[私钥已脱敏]'],
  [/\b(sk|ak|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, '[密钥已脱敏]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}\b/g, '[GitHub 令牌已脱敏]'],
  [/\bxox[abpr]-[A-Za-z0-9-]{10,}\b/g, '[Slack 令牌已脱敏]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[AWS 密钥已脱敏]'],
  [/\bLTAI[0-9A-Za-z]{12,}\b/g, '[阿里云 AccessKey 已脱敏]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[JWT 已脱敏]'],
  [/((?:api[_-]?key|secret|token|password|passwd|authorization)["']?\s*[:=]\s*["']?)(?:Bearer\s+)?[^\s"',;]{8,}/gi, '$1[已脱敏]'],
];

export function redact(text: string): string {
  let out = text;
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

export function clip(text: string, max = 4000): string {
  return text.length <= max ? text : `${text.slice(0, max)}…（截断，原长 ${text.length}）`;
}
