import type { Bridge, DetectedExtension } from '@opentune/shared/bridge';
import { getCloudVirtualExtension } from '@/cloud/cloudBridge';
import { queryClient } from '@/lib/queryClient';
import { extensionQueryKey } from './useExtension';

/** The native browser extension, or null when not installed. */
export function getNativeExtension(): DetectedExtension | null {
  return queryClient.getQueryData<DetectedExtension | null>(extensionQueryKey) ?? null;
}

/** True when requests are routed via NepTune Cloud proxy rather than a native browser extension. */
export function isUsingCloudBridge(): boolean {
  return !getNativeExtension() && getCloudVirtualExtension() !== null;
}

/** The active extension or NepTune Cloud virtual bridge, for code outside React. */
export function getBridge(): Bridge | null {
  return getNativeExtension()?.bridge ?? getCloudVirtualExtension()?.bridge ?? null;
}
