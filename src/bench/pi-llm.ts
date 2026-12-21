// Bridge for upstream MiuLifeBench-Lite `PA_LLM=command`: reads {"model","system","user"} JSON on stdin
// and invokes the local `pi` CLI in isolated non-interactive mode (no tools, sessions, skills or context files).
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const THINKING_LEVELS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

export function parsePiSpec(spec: string, defaultThinking = 'medium'): { provider: string; model: string; thinking: string } {
  const raw = spec.trim();
  if (!raw.startsWith('pi:') || raw.length <= 3) throw Error(`无效的 pi 模型规格：${spec}`);
  let body = raw.slice(3).trim();
  let thinking = defaultThinking;
  const colon = body.lastIndexOf(':');
  if (colon > 0) {
    const maybeLevel = body.slice(colon + 1).trim().toLowerCase();
    if (THINKING_LEVELS.has(maybeLevel)) {
      thinking = maybeLevel;
      body = body.slice(0, colon).trim();
    }
  }
  let provider = 'google-ai-ultra';
  let model = body;
  const slash = body.indexOf('/');
  if (slash > 0) {
    provider = body.slice(0, slash).trim();
    model = body.slice(slash + 1).trim();
  }
  if (!provider || !model) throw Error(`无效的 pi 模型规格：${spec}`);
  return { provider, model, thinking };
}

export function buildPiArgs(spec: string, system: string, user: string, defaultThinking = 'medium'): string[] {
  const { provider, model, thinking } = parsePiSpec(spec, defaultThinking);
  const args = [
    '-p',
    '--provider', provider,
    '--model', model,
    '--no-tools',
    '--no-session',
    '--no-extensions',
    '--no-skills',
    '--no-context-files',
    '--no-mcp',
    '--no-prompt-templates',
    '--thinking', thinking,
  ];
  if (system.trim()) args.push('--system-prompt', system);
  args.push('--', user);
  return args;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const raw = readFileSync(0, 'utf8');
  const req = JSON.parse(raw) as { model?: string; system?: string; user?: string };
  const bin = process.env.PA_PI_BIN || 'pi';
  const defaultThinking = process.env.PA_PI_THINKING || 'medium';
  const args = buildPiArgs(String(req.model ?? ''), String(req.system ?? ''), String(req.user ?? ''), defaultThinking);
  const res = spawnSync(bin, args, { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 });
  if (res.error) {
    process.stderr.write(`启动 ${bin} 失败：${res.error.message}\n`);
    process.exit(1);
  }
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.status !== 0 && res.stderr) process.stderr.write(res.stderr);
  process.exit(res.status ?? 1);
}
