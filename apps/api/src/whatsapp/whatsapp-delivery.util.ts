/**
 * Delivery status of an OUTBOUND WhatsApp message.
 *
 * Stored `WhatsAppDeliveryStatus` values are unchanged (adding enum values would break an older API
 * revision that reads those rows, i.e. a rollback). Their meaning is made explicit here:
 *
 *   stored      API-level state   meaning
 *   QUEUED      QUEUED            claimed locally; request to Meta not finished
 *   QUEUED*     UNKNOWN           request may have reached Meta (timeout/network/5xx) — outcome unknown
 *   SENT        ACCEPTED          Meta ACCEPTED the request and returned a message id. NOT delivery.
 *   DELIVERED   DELIVERED         a valid `delivered` webhook arrived
 *   READ        READ              a valid `read` webhook arrived
 *   FAILED      FAILED            Meta refused it, or a valid `failed` webhook arrived
 *   RECEIVED    RECEIVED          inbound message (not a delivery state)
 *
 *  (*) QUEUED with `errorJson.ambiguous === true`.
 *
 * Transitions only move forward — QUEUED → SENT → FAILED → DELIVERED → READ — so a late or repeated
 * callback can never regress a message:
 *   - a `sent` callback after delivered/read/failed is ignored (older information);
 *   - `failed` never overwrites delivered/read, and is not overwritten by `sent`;
 *   - a genuine `delivered`/`read` receipt outranks an earlier `failed` (the message did arrive);
 *   - the same callback twice changes nothing (equal rank).
 */
export type StoredDeliveryStatus = 'QUEUED' | 'SENT' | 'DELIVERED' | 'READ' | 'FAILED' | 'RECEIVED';

export type DeliveryState = 'QUEUED' | 'UNKNOWN' | 'ACCEPTED' | 'DELIVERED' | 'READ' | 'FAILED' | 'RECEIVED';

const RANK: Record<string, number> = { QUEUED: 0, SENT: 1, FAILED: 2, DELIVERED: 3, READ: 4 };

/** Meta webhook `statuses[].status` → stored status (unknown values are ignored). */
export function storedStatusFromMeta(raw: string | undefined): StoredDeliveryStatus | null {
  switch (raw) {
    case 'sent':
      return 'SENT';
    case 'delivered':
      return 'DELIVERED';
    case 'read':
      return 'READ';
    case 'failed':
      return 'FAILED';
    default:
      return null;
  }
}

/** Stored statuses a callback may overwrite (strictly lower rank than the incoming one). */
export function statusesBelow(next: StoredDeliveryStatus): StoredDeliveryStatus[] {
  const rank = RANK[next];
  return (Object.keys(RANK) as StoredDeliveryStatus[]).filter((status) => RANK[status] < rank);
}

export function canTransition(current: string, next: StoredDeliveryStatus): boolean {
  const from = RANK[current];
  const to = RANK[next];
  return from !== undefined && to !== undefined && to > from;
}

export function isAmbiguousError(errorJson: string | null | undefined): boolean {
  if (!errorJson) return false;
  try {
    return (JSON.parse(errorJson) as { ambiguous?: unknown })?.ambiguous === true;
  } catch {
    return false;
  }
}

export function deriveDeliveryState(row: { status: string; errorJson?: string | null }): DeliveryState {
  switch (row.status) {
    case 'QUEUED':
      return isAmbiguousError(row.errorJson) ? 'UNKNOWN' : 'QUEUED';
    case 'SENT':
      return 'ACCEPTED';
    case 'DELIVERED':
    case 'READ':
    case 'FAILED':
    case 'RECEIVED':
      return row.status;
    default:
      return 'UNKNOWN';
  }
}
