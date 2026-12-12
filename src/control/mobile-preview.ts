import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { holdPath } from '../private/broker.ts';
import { PRIVATE_MOBILE_EVIDENCE, isValidWriteAction, type MobileOptions } from '../mobile/runtime.ts';
import { readArtifactJson } from '../mobile/artifacts.ts';
import { contentHash } from './store.ts';

export type Preview = {
  runDirName?: string;
  screenshotFile?: string;
  summary?: string;
  capturedAt?: string;
  writeAction?: string;
  targetHash?: string;
  frameHash?: string;
};

export type WriteCheckpoint = {
  args?: {writeAction?:string};
  traceId?:string;
  commitApprovalId?:string;
  previewResult?:Preview;
};

// A valid screenshot by itself says nothing about the action the user saw.
export function previewTarget(cp:WriteCheckpoint, mobile:MobileOptions, preview:Preview) {
  const {targetHash:_, ...snapshot} = preview;
  return contentHash({args:cp.args, traceId:cp.traceId, device:mobile.device, snapshot});
}

export function frameHash(mobile:MobileOptions, preview:Preview, traceId?:string):string|undefined {
  const {runDirName:run,screenshotFile:file}=preview;
  if (!run || !file || !availableFrame(mobile,run,file,traceId)) return;
  try {
    const path=join(mobile.artifactsDir,run,file);
    const size=lstatSync(path).size;
    if (size<57 || size>16*1024*1024) return;
    const bytes=readFileSync(path);
    if (bytes.toString('ascii',12,16)!=='IHDR' || bytes.toString('ascii',size-8,size-4)!=='IEND') return;
    return createHash('sha256').update(bytes).digest('hex');
  } catch { return; }
}

export function validWritePreview(cp:WriteCheckpoint, mobile:MobileOptions, traceId?:string) {
  const preview=cp.previewResult;
  return !!preview?.summary?.trim() && isValidWriteAction(preview.writeAction) && preview.writeAction===cp.args?.writeAction
    && preview.targetHash===previewTarget(cp,mobile,preview) && !!preview.frameHash
    && preview.frameHash===frameHash(mobile,preview,traceId);
}

/** Recheck immediately before accepting a decision. A stored URL is not evidence of availability. */
export function availableFrame(mobile: MobileOptions, run: unknown, frame: unknown, traceId?: string, requireTrace = false): boolean {
  if (typeof run !== 'string' || !/^\d{4}-\d{2}-\d{2}T[\dTZ.-]+-[a-f0-9]{8}$/.test(run)
    || typeof frame !== 'string' || !/^(?:final|\d{3}-[a-z-]+)\.png$/.test(frame)) return false;
  const dir = join(mobile.artifactsDir, run), file = join(dir, frame);
  try {
    if (!lstatSync(dir).isDirectory() || !lstatSync(file).isFile() || existsSync(holdPath(mobile)) || existsSync(join(dir, PRIVATE_MOBILE_EVIDENCE))) return false;
    const meta = join(dir, 'request.json');
    if (requireTrace || existsSync(meta)) {
      if (!lstatSync(meta).isFile()) return false;
      const request = readArtifactJson(meta);
      if (!traceId || request?.privateViewOnly || (request?.traceId ?? request?.runId) !== traceId) return false;
    }
    const fd = openSync(file, 'r');
    try {
      const header = Buffer.alloc(8);
      return readSync(fd, header) === 8 && header.equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    } finally { closeSync(fd); }
  } catch { return false; }
}
