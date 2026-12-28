import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { otpChallengeLockId, otpChallengeLockKey } from './otp-challenge-lock';

describe('otpChallengeLockKey', () => {
  it('differs by user identity and purpose', () => {
    const a = otpChallengeLockKey({
      purpose: 'LOGIN',
      accountType: 'CANDIDATE',
      phone: '+919800000001',
    });
    const b = otpChallengeLockKey({
      purpose: 'LOGIN',
      accountType: 'CANDIDATE',
      phone: '+919800000002',
    });
    const c = otpChallengeLockKey({
      purpose: 'RESET_PASSWORD',
      accountType: 'CANDIDATE',
      phone: '+919800000001',
    });
    assert.notEqual(a, b);
    assert.notEqual(a, c);
    assert.notEqual(otpChallengeLockId(a), otpChallengeLockId(b));
  });

  it('normalizes email case', () => {
    const a = otpChallengeLockKey({
      purpose: 'LOGIN',
      accountType: 'EMPLOYER',
      email: 'Boss@Company.Test',
    });
    const b = otpChallengeLockKey({
      purpose: 'LOGIN',
      accountType: 'EMPLOYER',
      email: 'boss@company.test',
    });
    assert.equal(a, b);
  });
});
