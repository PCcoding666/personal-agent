import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { activeAdbTarget, automaticTransport, inspectTransport } from '../src/mobile/transport.ts';

const cfg = { device: 'http://100.64.0.123:8080', usbSerial: 'PHONE123', adbSerial: '100.64.0.123:5555', python: '' };

test('legacy device selection remains pinned without auto USB and a Portal URL', async () => {
  assert.equal(automaticTransport({ ...cfg, device: 'OTHER' }), false);
  assert.equal(await activeAdbTarget({ ...cfg, device: 'OTHER' }), 'OTHER');
  assert.equal(await activeAdbTarget({ ...cfg, usbSerial: undefined }), cfg.adbSerial);
  assert.equal(await activeAdbTarget({ ...cfg, usbSerial: undefined, adbSerial: undefined }), '');
});

test('lab screen and wake resolve the current verified transport on every action, fail closed without ADB', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pa-link-'));
  try {
    const python = join(dir, 'probe');
    const mobile = { ...cfg, python };
    const report = (status: string) => writeFileSync(python,
      `#!/bin/sh\n[ "$2" = "PHONE123" ] && [ "$3" = "100.64.0.123:5555" ] || exit 1\necho ${status}\n`, { mode: 0o700 });
    report('usb');
    assert.equal(await activeAdbTarget(mobile), cfg.usbSerial);
    report('network_adb');
    assert.equal(await activeAdbTarget(mobile), cfg.adbSerial);
    report('portal');
    assert.equal(await inspectTransport(mobile), 'portal');
    await assert.rejects(activeAdbTarget(mobile), /不能截屏/);
    report('mismatch');
    await assert.rejects(activeAdbTarget(mobile), /序列号/);
    report('unexpected');
    assert.equal(await inspectTransport(mobile), 'unknown');
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
