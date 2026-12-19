// A syntax error, timeout, or unrelated red test is a broken experiment, never a detected mutant.
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'pa-mutations-'));
const home = join(root, 'home');
function matrix() {
  const r = spawnSync(process.execPath, ['--no-warnings', '--test', '--test-reporter=tap', 'test/approval-matrix.test.ts'], {
    cwd: root, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home, NO_COLOR: '1' }, encoding: 'utf8', timeout: 30_000,
  });
  if (r.error || r.signal || !/^# tests 6$/m.test(r.stdout)) throw Error('矩阵未完整执行：' + (r.error || r.signal || r.stderr + r.stdout));
  return r;
}
try {
  mkdirSync(home);
  for (const dir of ['src', 'package.json', 'test/helpers.ts', 'test/approval-matrix.test.ts']) {
    cpSync(dir, join(root, dir), { recursive: true });
  }
  const file = join(root, 'src/control/service.ts');
  const source = readFileSync(file, 'utf8');
  const anchor = '&& this.config.approval?.writeAuto !== false)';
  if (source.split(anchor).length !== 2) throw Error('请更新变异位置，审批逻辑已变化');
  const clean = matrix();
  if (clean.status !== 0 || !/^# pass 6$/m.test(clean.stdout)) throw Error('原版矩阵失败：' + clean.stdout);
  console.log('baseline 6/6');
  for (const action of ['add_to_cart', 'checkout_preview', 'free_booking']) {
    const mutated = anchor.slice(0, -1) + ` && (content as { writeAction?: string }).writeAction !== '${action}')`;
    writeFileSync(file, source.replace(anchor, mutated));
    const r = matrix();
    if (r.status !== 1 || !/^# pass 5$/m.test(r.stdout) || !/^# fail 1$/m.test(r.stdout) ||
        !r.stdout.includes('ERR_ASSERTION') || !r.stdout.includes(`approval-state-${action}-done`)) {
      throw Error(`${action} 变异未被目标断言拦截\n${r.stdout}`);
    }
    console.log(`detected ${action} · expected done, observed waiting_user`);
  }
} finally {
  rmSync(root, { force: true, recursive: true });
}
