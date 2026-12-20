import type {MobileRequest} from './runtime.ts';

// Separate clocks. A new user answer may open a new slice. Keep shorter configured limits.
export const LIVE_LOOKUP_SECONDS = 90;
export const LIVE_QUEUE_SECONDS = 90;
export const LIVE_STATUS_SECONDS = 30;
export function singleAppLookup(args?: Partial<MobileRequest>): boolean {
  return args?.scenario === 'generic_mobile' && !args.writeAction && !args.preparingWrite &&
    !args.currentApp && !args.privateViewOnly && !args.privateFormOnly && !args.privateContext &&
    !args.switchApps?.length && !args.switchAppNames?.length && !args.allowedPackages &&
    (!args.mode || args.mode==='preview');
}
