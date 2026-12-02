import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { NearbyCard } from '../../mobile/nearby.ts';
const script = fileURLToPath(new URL('../../../scripts/mobile/render_nearby_card.py', import.meta.url));

/** Use the same Python/Pillow environment as the mobile worker. No card data goes to argv or disk. */
export function renderNearbyCard(card: NearbyCard, python: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(python, [script], { encoding: 'buffer', timeout: 8_000, maxBuffer: 2 * 1024 * 1024 }, (error, stdout) => {
      if (error || !stdout.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
        reject(new Error('餐厅结果图生成失败'));
      } else {
        resolve(stdout);
      }
    });
    // An unavailable interpreter can close stdin before the card is written.
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(card));
  });
}
