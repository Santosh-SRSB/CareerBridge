import { createHash } from 'crypto';

/**
 * Deterministic PostgreSQL advisory-lock key material for OTP challenge serialization.
 * Different users / purposes hash to different keys so they do not block one another.
 */
export function otpChallengeLockKey(input: {
  purpose: string;
  accountType: string;
  phone?: string;
  email?: string;
}): string {
  const phone = (input.phone || '').trim();
  const email = (input.email || '').trim().toLowerCase();
  return `otp:${input.purpose}:${input.accountType}:${phone}|${email}`;
}

/** 64-bit signed lock id derived from the lock key (stable across instances). */
export function otpChallengeLockId(lockKey: string): bigint {
  const hex = createHash('sha256').update(lockKey).digest('hex').slice(0, 16);
  const unsigned = BigInt(`0x${hex}`);
  // Fit into signed int8 range used by pg_advisory_xact_lock(bigint)
  const max = 0x7fffffffffffffffn;
  return unsigned > max ? unsigned - 0x10000000000000000n : unsigned;
}
