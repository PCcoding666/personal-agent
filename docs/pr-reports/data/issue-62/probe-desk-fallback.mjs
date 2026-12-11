// Issue #62 correctness probe: desk login-env snapshot edge cases.
// 1) Snapshot failure (bash -lc env exits 1) must fall back to -lc and still execute.
// 2) Multi-line env values survive the KEY=VALUE line parsing.
// 3) Login PATH/HOME are present in the cached snapshot env.
// Run: node --no-warnings docs/pr-reports/data/issue-62/probe-desk-fallback.mjs
import { mkdtempSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalDesk } from '../../../../src/computer/desk.ts';

const results = {};

// 1) Fallback: a fake bash that fails only for `-lc env`, delegates everything else to /bin/bash.
{
  const dir = mkdtempSync(join(tmpdir(), 'pa-issue62-fb-'));
  const fake = join(dir, 'bash');
  writeFileSync(fake, '#!/bin/sh\nif [ "$1" = "-lc" ] && [ "$2" = "env" ]; then exit 1; fi\nexec /bin/bash "$@"\n');
  chmodSync(fake, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${dir}:${oldPath}`;
  try {
    const desk = new LocalDesk({ workDir: dir });
    const r1 = await desk.exec('echo ok');
    const r2 = await desk.exec('echo ok2');
    results.fallback = {
      snapshotFailed: true,
      firstExecOk: r1.code === 0 && r1.stdout.trim() === 'ok',
      secondExecOk: r2.code === 0 && r2.stdout.trim() === 'ok2',
    };
    if (!results.fallback.firstExecOk || !results.fallback.secondExecOk) throw new Error(`fallback broken: ${JSON.stringify({ r1, r2 })}`);
  } finally {
    process.env.PATH = oldPath;
  }
}

// 2)+3) Snapshot success: multi-line value round-trips; PATH/HOME present.
{
  const dir = mkdtempSync(join(tmpdir(), 'pa-issue62-env-'));
  process.env.PA_ISSUE62_MULTILINE = 'line1\nline2';
  try {
    const desk = new LocalDesk({ workDir: dir });
    const ml = await desk.exec('printf %s "$PA_ISSUE62_MULTILINE"');
    const home = await desk.exec('printf %s "$HOME"');
    const path = await desk.exec('printf %s "$PATH"');
    results.snapshot = {
      multilineRoundTrip: ml.stdout === 'line1\nline2',
      homePresent: home.stdout.startsWith('/'),
      pathPresent: path.stdout.length > 0,
    };
    if (!results.snapshot.multilineRoundTrip || !results.snapshot.homePresent || !results.snapshot.pathPresent) {
      throw new Error(`snapshot env broken: ${JSON.stringify({ ml, home, path })}`);
    }
  } finally {
    delete process.env.PA_ISSUE62_MULTILINE;
  }
}

console.log(JSON.stringify({ probe: 'desk-snapshot-edge-cases', node: process.version, ...results }, null, 2));
