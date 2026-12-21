import { SLOTS_PER_EPOCH } from 'common/genesis-time/genesis-time.constants';

export const CONSENSUS_POOL_INTERVAL_MS = 10_000;

export const CONSENSUS_RETRY_DELAY = 1_000;
export const CONSENSUS_RETRY_ATTEMPTS = 3;

export const CONSENSUS_REQUEST_TIMEOUT = 1800_000;

export const API_GET_STATE_URL = (stateId: string) => `/eth/v2/debug/beacon/states/${stateId}`;
export const API_GET_STATE_BUILDERS_URL = (stateId: string) => `/eth/v1/beacon/states/${stateId}/builders`;
export const API_GET_PENDING_PARTIAL_WITHDRAWALS_URL = (stateId: string) =>
  `/eth/v1/beacon/states/${stateId}/pending_partial_withdrawals`;
export const API_GET_PENDING_CONSOLIDATIONS_URL = (stateId: string) =>
  `/eth/v1/beacon/states/${stateId}/pending_consolidations`;

/**
 * How many slots (ref slot included) to search back for a proposed block pre-Gloas. A full epoch
 * without blocks means the chain is broken, so the caller should fall back rather than keep looking.
 */
export const REF_SLOT_LOOKBACK_SLOTS = SLOTS_PER_EPOCH;

/**
 * How many slots the head must be past every slot the anchor lookup relied on before the anchor is
 * cached. Reorgs (a late ref slot block dropped, a lagging node not having it yet) happen 1-2 slots
 * deep; deeper ones only come with network incidents.
 */
export const REPORT_ANCHOR_CACHE_DEPTH_SLOTS = 4;
