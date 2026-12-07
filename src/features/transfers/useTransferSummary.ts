import { useSyncExternalStore } from 'react';
import { getTransferSummarySnapshot, subscribeTransferStructure } from './transferStore.ts';

import type { TransferSummary } from './transferStore.ts';
export type { TransferSummary } from './transferStore.ts';

export function useTransferSummary(): TransferSummary {
  return useSyncExternalStore(subscribeTransferStructure, getTransferSummarySnapshot);
}
