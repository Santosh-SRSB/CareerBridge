/**
 * Registration and forgot-password OTP flows with an in-memory Prisma double (dev OTP mode, no SMS/email/Firebase).
 * "Change mobile number": the replacement request targets the new number and the old one stops verifying.
 * Forgot password: request → reset with the emailed OTP → sign in with the new password, for both roles.
 * Run: npm run test:auth
 */
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';
import { BadRequestException, HttpException, Module, ValidationPipe } from '@nestjs/common';
import { APP_FILTER, APP_INTERCEPTOR, NestFactory } from '@nestjs/core';
import { lastValueFrom, of } from 'rxjs';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { HttpExceptionFilter } from '../common/filters/http-exception.filter';
import { RequestOtpDto } from './dto/request-otp.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { hashPassword } from './password.util';
import { RequestIdInterceptor } from '../common/interceptors/request-id.interceptor';

type Row = Record<string, any>;

function errorCode(err: unknown) {
  return err instanceof HttpException ? String((err.getResponse() as { code?: string }).code) : '';
}

function harness(
  users: Row[] = [],
  options: {
    devOtp?: boolean;
    emailConfigured?: boolean;
    nodeEnv?: string;
    gcpProjectId?: string;
    failCreate?: boolean;
  } = {},
) {
  const otpRequests: Row[] = [];
  const updateManyCalls: Row[] = [];
  const createdUsers: Row[] = [];
  const refreshTokens: Row[] = [];
  const sentOtps: Array<{ email: string; code: string }> = [];
  let seq = 0;
  const matches = (row: Row, where: Row): boolean => {
    if (!where) return true;
    if (where.OR && Array.isArray(where.OR)) {
      const rest = { ...where };
      delete rest.OR;
      return matches(row, rest) && where.OR.some((clause: Row) => matches(row, clause));
    }
    return Object.entries(where).every(([key, cond]) => {
      if (key === 'OR') return true;
      if (cond && typeof cond === 'object' && 'in' in cond) return (cond as { in: unknown[] }).in.includes(row[key]);
      if (cond && typeof cond === 'object' && 'gte' in cond) return row[key] >= (cond as { gte: unknown }).gte;
      if (cond && typeof cond === 'object' && 'gt' in cond) return row[key] > (cond as { gt: unknown }).gt;
      if (cond && typeof cond === 'object' && 'not' in cond) return row[key] !== (cond as { not: unknown }).not;
      if (cond && typeof cond === 'object' && 'equals' in cond) {
        return String(row[key] ?? '').toLowerCase() === String((cond as { equals: unknown }).equals).toLowerCase();
      }
      return row[key] === cond;
    });
  };
  const prisma: any = {
    user: {
      findFirst: async ({ where }: Row) => users.find((u) => matches(u, where)) ?? null,
      update: async ({ where, data }: Row) => Object.assign(users.find((u) => u.id === where.id)!, data),
      create: async ({ data }: Row) => {
        if (options.failCreate) throw new Error('profile create failed');
        createdUsers.push(data);
        const row = {
          id: randomUUID(),
          ...data,
          employer: data.employer?.create ?? null,
          candidate: data.candidate?.create ?? null,
        };
        users.push(row);
        return row;
      },
    },
    refreshToken: {
      create: async ({ data }: Row) => {
        refreshTokens.push(data);
        return data;
      },
      updateMany: async ({ where, data }: Row) => {
        const rows = refreshTokens.filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    otpRequest: {
      count: async ({ where }: Row) => otpRequests.filter((r) => matches(r, where)).length,
      findFirst: async ({ where }: Row) => otpRequests.find((r) => matches(r, where)) ?? null,
      findUnique: async ({ where }: Row) => otpRequests.find((r) => r.id === where.id) ?? null,
      create: async ({ data }: Row) => {
        const row = { id: randomUUID(), seq: ++seq, attemptCount: 0, verifiedAt: null, createdAt: new Date(), ...data };
        otpRequests.push(row);
        return row;
      },
      update: async ({ where, data }: Row) => {
        const row = otpRequests.find((r) => r.id === where.id)!;
        const { attemptCount, ...rest } = data;
        if (attemptCount?.increment) row.attemptCount += attemptCount.increment;
        return Object.assign(row, rest);
      },
      updateMany: async ({ where, data }: Row) => {
        updateManyCalls.push({ where, data });
        const rows = otpRequests.filter((r) => matches(r, where));
        rows.forEach((r) => Object.assign(r, data));
        return { count: rows.length };
      },
    },
    otpDeliveryAttempt: {
      findUnique: async () => null,
      create: async ({ data }: Row) => data,
      updateMany: async () => ({ count: 0 }),
    },
    $executeRaw: async () => 1,
    $transaction: async (ops: Promise<unknown>[] | ((tx: unknown) => Promise<unknown>)) => {
      if (typeof ops === 'function') return ops(prisma);
      return Promise.all(ops);
    },
  };
  const settings: Record<string, string> = {
    AUTH_DEV_OTP: options.devOtp === false ? 'false' : 'true',
    AUTH_OTP_WATERFALL_ENABLED: 'false',
    NODE_ENV: options.nodeEnv ?? 'development',
    JWT_ACCESS_SECRET: 'unit-test-access-secret',
    JWT_REFRESH_SECRET: 'unit-test-refresh-secret',
    ...(options.gcpProjectId ? { GCP_PROJECT_ID: options.gcpProjectId } : {}),
  };
  const config = { get: (key: string) => settings[key] };
  const jwt = { signAsync: async () => 'signed-token' };
  const firebase = {
    isConfigured: () => false,
    verifyIdToken: async (token: string) => ({ uid: 'fb-uid', phone_number: token }),
  };
  const email = {
    isConfigured: () => options.emailConfigured === true,
    sendOtp: async (to: string, code: string) => {
      sentOtps.push({ email: to, code });
    },
  };
  const referrals = {
    attributeRegistration: async () => null,
    ensureReferralCodeForCandidate: async () => ({ referralCode: 'CBTEST' }),
  };
  const pii = {
    isConfigured: () => true,
    encrypt: (_field: string, plaintext: string) => `enc:${plaintext}`,
  };
  const waterfall = {
    isEnabled: () => settings.AUTH_OTP_WATERFALL_ENABLED === 'true',
    deliver: async () => {
      throw new Error('waterfall deliver should not run when disabled');
    },
  };
  const svc = new AuthService(
    prisma,
    jwt as any,
    config as any,
    firebase as any,
    email as any,
    referrals as any,
    waterfall as any,
    pii as any,
  );
  return { svc, otpRequests, updateManyCalls, createdUsers, refreshTokens, sentOtps, settings, prisma, waterfall, email };
}

const register = (extra: Row = {}) => ({
  channel: 'MOBILE' as const,
  purpose: 'REGISTER' as const,
  accountType: 'CANDIDATE' as const,
  phone: '+919800000001',
  email: 'asha@example.test',
  fullName: 'Asha K',
  password: 'Secret@123',
  ...extra,
});

describe('Registration "Change mobile number"', () => {
  it('the new request targets the new number and the replaced request is expired server-side', async () => {
    const { svc, otpRequests, updateManyCalls } = harness();
    const first = await svc.requestOtp(register());
    const second = await svc.requestOtp(register({ phone: '+919800000002', replacesRequestId: first.requestId }));
    assert.notEqual(second.requestId, first.requestId);
    const oldReq = otpRequests.find((r) => r.id === first.requestId)!;
    const newReq = otpRequests.find((r) => r.id === second.requestId)!;
    assert.equal(newReq.phone, '+919800000002');
    assert.equal(oldReq.phone, '+919800000001');
    assert.ok(oldReq.expiresAt.getTime() <= Date.now());
    assert.ok(newReq.expiresAt.getTime() > Date.now());
    assert.ok(updateManyCalls.length >= 1);
  });

  it('the old number can no longer be verified once replaced', async () => {
    const { svc } = harness();
    const first = await svc.requestOtp(register());
    await svc.requestOtp(register({ phone: '+919800000002', replacesRequestId: first.requestId }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    await assert.rejects(svc.verifyOtp({ requestId: first.requestId, otp: '123456' } as any), (err) => {
      assert.equal(errorCode(err), 'OTP_EXPIRED');
      return true;
    });
  });

  it('first registration still succeeds when there is no prior challenge to invalidate', async () => {
    const { svc, otpRequests } = harness();
    const result = await svc.requestOtp(register());
    assert.ok(result.requestId);
    assert.equal(otpRequests.length, 1);
  });

  it('login resend invalidates the previous active challenge', async () => {
    const { svc, otpRequests } = harness([
      { id: 'u1', phone: '+919800000001', email: 'asha@example.test', userType: 'CANDIDATE' },
    ]);
    const login = await svc.requestOtp({
      channel: 'MOBILE',
      purpose: 'LOGIN',
      accountType: 'CANDIDATE',
      phone: '+919800000001',
    } as any);
    await svc.requestOtp({
      channel: 'MOBILE',
      purpose: 'LOGIN',
      accountType: 'CANDIDATE',
      phone: '+919800000001',
    } as any);
    assert.ok(otpRequests.find((r) => r.id === login.requestId)!.expiresAt.getTime() <= Date.now());
  });

  it('the stored registration payload holds a password hash, never the password, OTP or replaced id', async () => {
    const { svc, otpRequests } = harness();
    const first = await svc.requestOtp(register());
    await svc.requestOtp(register({ phone: '+919800000002', replacesRequestId: first.requestId }));
    for (const row of otpRequests) {
      assert.ok(!row.payloadJson.includes('Secret@123'));
      assert.ok(!row.payloadJson.includes('123456'));
      assert.ok(!row.payloadJson.includes('replacesRequestId'));
      assert.ok(JSON.parse(row.payloadJson).passwordHash);
    }
  });
});

describe('Employer registration business location and GSTIN', () => {
  const employerRegister = (extra: Row = {}) =>
    register({
      accountType: 'EMPLOYER',
      email: 'hr@acme.test',
      fullName: 'Priya Rao',
      companyName: 'Acme Pvt Ltd',
      gstNumber: '27AAPFU0939F1ZV',
      location: 'Bengaluru, Karnataka',
      state: 'Karnataka',
      city: 'Bengaluru',
      ...extra,
    });

  it('location is optional; partial/invalid location pairs are still rejected', async () => {
    const { svc, otpRequests } = harness();
    await svc.requestOtp(
      employerRegister({ location: undefined, state: undefined, city: undefined }),
    );
    assert.equal(otpRequests.length, 1);
    for (const extra of [
      { state: 'Karnataka', city: undefined },
      { state: 'Maharashtra', city: 'Bengaluru' },
    ]) {
      await assert.rejects(svc.requestOtp(employerRegister(extra)), (err) => {
        assert.equal(errorCode(err), 'VALIDATION_ERROR');
        return true;
      });
    }
  });

  it('requires a valid GSTIN for employer registration', async () => {
    const { svc, otpRequests } = harness();
    await assert.rejects(svc.requestOtp(employerRegister({ gstNumber: undefined })), (err) => {
      assert.equal(errorCode(err), 'VALIDATION_ERROR');
      return true;
    });
    await assert.rejects(svc.requestOtp(employerRegister({ gstNumber: 'NOTAGSTIN' })), (err) => {
      assert.equal(errorCode(err), 'VALIDATION_ERROR');
      return true;
    });
    assert.equal(otpRequests.length, 0);
  });

  it('candidate registration keeps location optional', async () => {
    const { svc } = harness();
    await svc.requestOtp(register());
  });

  it('the verified employer account is created with GSTIN and PENDING verification', async () => {
    const { svc, createdUsers } = harness();
    const { requestId } = await svc.requestOtp(
      employerRegister({ location: undefined, state: undefined, city: undefined }),
    );
    const result = await svc.verifyOtp({ requestId, otp: '123456' } as any);
    assert.deepEqual(result, { registered: true, signInRequired: true });
    const employer = createdUsers[0]?.employer?.create;
    assert.equal(employer.city, null);
    assert.equal(employer.state, null);
    assert.equal(employer.companyName, 'Acme Pvt Ltd');
    assert.equal(employer.gstNumber, 'enc:27AAPFU0939F1ZV');
    assert.equal(employer.verificationStatus, 'PENDING');
  });
});

describe('Candidate registration issues an authenticated session', () => {
  it('successful OTP verification creates the candidate and returns the same session shape as login', async () => {
    const { svc, createdUsers, refreshTokens } = harness();
    const { requestId } = await svc.requestOtp(register());
    const result = await svc.verifyOtp({ requestId, otp: '123456' } as any);
    assert.equal('accessToken' in result, true);
    assert.equal('signInRequired' in result, false);
    const session = result as { accessToken: string; refreshToken: string; user: Row };
    assert.equal(session.accessToken, 'signed-token');
    assert.equal(session.refreshToken, 'signed-token');
    assert.equal(session.user.role, 'CANDIDATE');
    assert.equal(session.user.onboardingCompleted, false);
    assert.equal(session.user.dashboardReached, false);
    assert.equal(createdUsers.length, 1);
    assert.equal(createdUsers[0].userType, 'CANDIDATE');
    assert.equal(createdUsers[0].status, 'ACTIVE');
    assert.ok(createdUsers[0].candidate?.create);
    assert.equal(refreshTokens.length, 1);
    assert.equal(refreshTokens[0].userId, session.user.id);
  });

  it('the issued session is wrapped as { success, data } for the web client', async () => {
    const { svc } = harness();
    const { requestId } = await svc.requestOtp(register());
    const body = (await asHttpBody(await svc.verifyOtp({ requestId, otp: '123456' } as any))) as Row;
    assert.equal(body.success, true);
    assert.ok(body.data?.accessToken);
    assert.ok(body.data?.refreshToken);
    assert.equal(body.data?.user?.role, 'CANDIDATE');
  });

  it('a wrong OTP does not create a user or issue tokens', async () => {
    const { svc, createdUsers } = harness();
    const { requestId } = await svc.requestOtp(register());
    await assert.rejects(svc.verifyOtp({ requestId, otp: '000000' } as any), (err) => {
      assert.equal(errorCode(err), 'INVALID_OTP');
      return true;
    });
    assert.equal(createdUsers.length, 0);
  });

  it('reusing a verified OTP does not create a second account', async () => {
    const { svc, createdUsers } = harness();
    const { requestId } = await svc.requestOtp(register());
    await svc.verifyOtp({ requestId, otp: '123456' } as any);
    await assert.rejects(svc.verifyOtp({ requestId, otp: '123456' } as any), (err) => {
      assert.equal(errorCode(err), 'INVALID_OTP');
      return true;
    });
    assert.equal(createdUsers.length, 1);
  });

  it('does not issue a session when candidate profile creation fails', async () => {
    const { svc, createdUsers } = harness([], { failCreate: true });
    const { requestId } = await svc.requestOtp(register());
    await assert.rejects(svc.verifyOtp({ requestId, otp: '123456' } as any), (err) => {
      assert.equal((err as Error).message, 'profile create failed');
      return true;
    });
    assert.equal(createdUsers.length, 0);
  });

  it('password sign-in still works after automatic registration login', async () => {
    const { svc } = harness();
    const { requestId } = await svc.requestOtp(register());
    const registered = await svc.verifyOtp({ requestId, otp: '123456' } as any);
    assert.equal('accessToken' in registered, true);
    const session = await svc.loginWithPassword('asha@example.test', 'Secret@123', 'CANDIDATE');
    assert.equal(session.user.role, 'CANDIDATE');
    assert.ok(session.accessToken);
  });

  it('employer OTP registration is unchanged and still requires a separate sign-in', async () => {
    const { svc } = harness();
    const { requestId } = await svc.requestOtp(
      register({
        accountType: 'EMPLOYER',
        email: 'hr@acme.test',
        companyName: 'Acme Pvt Ltd',
        gstNumber: '27AAPFU0939F1ZV',
        location: 'Bengaluru, Karnataka',
        state: 'Karnataka',
        city: 'Bengaluru',
      }),
    );
    const result = await svc.verifyOtp({ requestId, otp: '123456' } as any);
    assert.deepEqual(result, { registered: true, signInRequired: true });
  });

  it('existing candidate and employer OTP login still issue sessions', async () => {
    const users = [
      {
        id: 'cand-1',
        phone: '+919800000001',
        email: 'asha@example.test',
        userType: 'CANDIDATE',
        status: 'ACTIVE',
        passwordHash: 'x',
        externalAuthId: 'ext-cand',
        candidate: { onboardingCompleted: true, dashboardReached: true, firstName: 'Asha' },
      },
      {
        id: 'emp-1',
        phone: '+919800000022',
        email: 'hr@acme.test',
        userType: 'EMPLOYER_ADMIN',
        status: 'ACTIVE',
        passwordHash: 'x',
        externalAuthId: 'ext-emp',
        employer: { contactName: 'Priya' },
      },
    ];
    const { svc } = harness(users);
    for (const account of [
      { accountType: 'CANDIDATE' as const, phone: '+919800000001', role: 'CANDIDATE' },
      { accountType: 'EMPLOYER' as const, phone: '+919800000022', role: 'EMPLOYER_ADMIN' },
    ]) {
      const { requestId } = await svc.requestOtp({
        channel: 'MOBILE',
        purpose: 'LOGIN',
        accountType: account.accountType,
        phone: account.phone,
      } as any);
      const result = await svc.verifyOtp({ requestId, otp: '123456' } as any);
      assert.equal('accessToken' in result, true);
      assert.equal((result as { user: Row }).user.role, account.role);
    }
  });

  it('suspended candidates cannot obtain a session via OTP login or password login', async () => {
    const passwordHash = await hashPassword('Secret@123');
    const users = [
      {
        id: 'cand-suspended',
        phone: '+919800000011',
        email: 'blocked@example.test',
        userType: 'CANDIDATE',
        status: 'SUSPENDED',
        passwordHash,
        externalAuthId: 'ext-1',
      },
    ];
    const { svc } = harness(users);
    await assert.rejects(svc.loginWithPassword('blocked@example.test', 'Secret@123', 'CANDIDATE'), (err) => {
      assert.equal(errorCode(err), 'UNAUTHORIZED');
      return true;
    });
    const { requestId } = await svc.requestOtp({
      channel: 'MOBILE',
      purpose: 'LOGIN',
      accountType: 'CANDIDATE',
      phone: '+919800000011',
    } as any);
    await assert.rejects(svc.verifyOtp({ requestId, otp: '123456' } as any), (err) => {
      assert.equal(errorCode(err), 'UNAUTHORIZED');
      return true;
    });
  });
});

describe('Per-user uniqueness is unchanged', () => {
  const existing = [{ id: 'u1', phone: '+919800000001', email: 'asha@example.test', userType: 'CANDIDATE' }];

  it('a mobile number already registered is rejected for a new registration', async () => {
    const { svc, otpRequests } = harness(existing);
    await assert.rejects(svc.requestOtp(register({ email: 'other@example.test' })), (err) => {
      assert.equal(errorCode(err), 'ACCOUNT_EXISTS');
      return true;
    });
    assert.equal(otpRequests.length, 0);
  });

  it('an email already registered is rejected for a new registration', async () => {
    const { svc, otpRequests } = harness(existing);
    await assert.rejects(svc.requestOtp(register({ phone: '+919800000009' })), (err) => {
      assert.equal(errorCode(err), 'ACCOUNT_EXISTS');
      return true;
    });
    assert.equal(otpRequests.length, 0);
  });

  it('changing to a number that is already registered is rejected and the pending request is kept', async () => {
    const { svc, otpRequests } = harness(existing);
    const first = await svc.requestOtp(register({ phone: '+919800000005', email: 'new@example.test' }));
    await assert.rejects(
      svc.requestOtp(register({ phone: '+919800000001', email: 'new@example.test', replacesRequestId: first.requestId })),
      (err) => errorCode(err) === 'ACCOUNT_EXISTS',
    );
    assert.ok(otpRequests.find((r) => r.id === first.requestId)!.expiresAt.getTime() > Date.now());
  });
});

const OLD_PASSWORD = 'OldPass@123';
const NEW_PASSWORD = 'NewPass@456';

async function accountUsers() {
  const passwordHash = await hashPassword(OLD_PASSWORD);
  return [
    { id: 'cand-1', phone: '+919800000011', email: 'cand@example.test', userType: 'CANDIDATE', status: 'ACTIVE', passwordHash },
    { id: 'emp-1', phone: '+919800000022', email: 'boss@company.test', userType: 'EMPLOYER_ADMIN', status: 'ACTIVE', passwordHash },
  ];
}

const ROLES = [
  { accountType: 'CANDIDATE' as const, email: 'cand@example.test', userId: 'cand-1' },
  { accountType: 'EMPLOYER' as const, email: 'boss@company.test', userId: 'emp-1' },
];

const resetRequest = (accountType: 'CANDIDATE' | 'EMPLOYER', email: string, extra: Row = {}) => ({
  channel: 'EMAIL' as const,
  purpose: 'RESET_PASSWORD' as const,
  accountType,
  email,
  ...extra,
});

/** The same wrapping the API applies to every successful response. */
async function asHttpBody(result: unknown) {
  const http = { getRequest: () => ({ headers: {} }), getResponse: () => ({ setHeader: () => undefined }) };
  const context = { switchToHttp: () => http } as any;
  return lastValueFrom(new RequestIdInterceptor().intercept(context, { handle: () => of(result) }));
}

for (const role of ROLES) {
  describe(`Forgot password (${role.accountType})`, () => {
    it('request OTP succeeds for the registered email and stores only the account type', async () => {
      const { svc, otpRequests } = harness(await accountUsers());
      const result = await svc.requestOtp(resetRequest(role.accountType, role.email) as any);
      assert.ok(result.requestId);
      assert.equal(result.devOtp, '123456');
      const row = otpRequests.find((r) => r.id === result.requestId)!;
      assert.equal(row.purpose, 'RESET_PASSWORD');
      assert.equal(row.channel, 'EMAIL');
      assert.deepEqual(JSON.parse(row.payloadJson), { accountType: role.accountType });
    });

    it('the correct OTP resets the password, and the user signs in with the new one (not the old one)', async () => {
      const users = await accountUsers();
      const { svc, otpRequests } = harness(users);
      const { requestId } = await svc.requestOtp(resetRequest(role.accountType, role.email) as any);
      const result = await svc.resetPassword({ requestId, otp: '123456', accountType: role.accountType, password: NEW_PASSWORD });
      assert.equal(result.message, 'Password updated. You can sign in now.');
      assert.ok(otpRequests.find((r) => r.id === requestId)!.verifiedAt);

      const session = await svc.loginWithPassword(role.email, NEW_PASSWORD, role.accountType);
      assert.equal(session.user.id, role.userId);
      await assert.rejects(svc.loginWithPassword(role.email, OLD_PASSWORD, role.accountType), (err) => {
        assert.equal(errorCode(err), 'UNAUTHORIZED');
        return true;
      });
      const other = users.find((u) => u.id !== role.userId)!;
      await svc.loginWithPassword(other.email, OLD_PASSWORD, other.userType === 'CANDIDATE' ? 'CANDIDATE' : 'EMPLOYER');
    });

    it('the success response reaches the client as { success, data: { message } } (the web client reads data)', async () => {
      const { svc } = harness(await accountUsers());
      const { requestId } = await svc.requestOtp(resetRequest(role.accountType, role.email) as any);
      const body = (await asHttpBody(
        await svc.resetPassword({ requestId, otp: '123456', accountType: role.accountType, password: NEW_PASSWORD }),
      )) as Row;
      assert.equal(body.success, true);
      assert.equal(body.data?.message, 'Password updated. You can sign in now.');
    });

    it('an incorrect OTP is rejected as INVALID_OTP and the password is unchanged', async () => {
      const users = await accountUsers();
      const { svc } = harness(users);
      const before = users.find((u) => u.id === role.userId)!.passwordHash;
      const { requestId } = await svc.requestOtp(resetRequest(role.accountType, role.email) as any);
      await assert.rejects(
        svc.resetPassword({ requestId, otp: '654321', accountType: role.accountType, password: NEW_PASSWORD }),
        (err) => {
          assert.equal(errorCode(err), 'INVALID_OTP');
          return true;
        },
      );
      assert.equal(users.find((u) => u.id === role.userId)!.passwordHash, before);
      await svc.loginWithPassword(role.email, OLD_PASSWORD, role.accountType);
    });

    it('an expired OTP is rejected as OTP_EXPIRED', async () => {
      const { svc, otpRequests } = harness(await accountUsers());
      const { requestId } = await svc.requestOtp(resetRequest(role.accountType, role.email) as any);
      otpRequests.find((r) => r.id === requestId)!.expiresAt = new Date(Date.now() - 1000);
      await assert.rejects(
        svc.resetPassword({ requestId, otp: '123456', accountType: role.accountType, password: NEW_PASSWORD }),
        (err) => {
          assert.equal(errorCode(err), 'OTP_EXPIRED');
          return true;
        },
      );
    });

    it('an OTP that was already used cannot reset the password again', async () => {
      const { svc } = harness(await accountUsers());
      const { requestId } = await svc.requestOtp(resetRequest(role.accountType, role.email) as any);
      await svc.resetPassword({ requestId, otp: '123456', accountType: role.accountType, password: NEW_PASSWORD });
      await assert.rejects(
        svc.resetPassword({ requestId, otp: '123456', accountType: role.accountType, password: 'Another@789' }),
        (err) => errorCode(err) === 'INVALID_OTP',
      );
      await svc.loginWithPassword(role.email, NEW_PASSWORD, role.accountType);
    });

    it('a new reset code invalidates the previous active challenge', async () => {
      const { svc, otpRequests } = harness(await accountUsers());
      const first = await svc.requestOtp(resetRequest(role.accountType, role.email) as any);
      await svc.requestOtp(resetRequest(role.accountType, role.email) as any);
      assert.ok(otpRequests.find((r) => r.id === first.requestId)!.expiresAt.getTime() <= Date.now());
    });

    it('successful reset revokes outstanding refresh tokens', async () => {
      const users = await accountUsers();
      const { svc, refreshTokens } = harness(users);
      refreshTokens.push({
        id: 'rt-1',
        userId: role.userId,
        tokenHash: 'abc',
        revokedAt: null,
        expiresAt: new Date(Date.now() + 86400000),
      });
      const { requestId } = await svc.requestOtp(resetRequest(role.accountType, role.email) as any);
      await svc.resetPassword({ requestId, otp: '123456', accountType: role.accountType, password: NEW_PASSWORD });
      assert.ok(refreshTokens[0].revokedAt);
    });
  });
}

describe('Forgot password guards', () => {
  it('an email with no account of that role returns a generic honeypot challenge (no enumeration)', async () => {
    const { svc, otpRequests, sentOtps } = harness(await accountUsers());
    const result = await svc.requestOtp(resetRequest('EMPLOYER', 'cand@example.test') as any);
    assert.ok(result.requestId);
    assert.equal(otpRequests.length, 1);
    assert.equal(sentOtps.length, 0);
    assert.match(String((result as { message?: string }).message || ''), /If an account exists/i);
    assert.equal('deliveryStatus' in result, false);
    assert.equal('deliveryChannel' in result, false);
  });

  it('existing and missing reset accounts share the same public response keys', async () => {
    const users = await accountUsers();
    const { svc } = harness(users);
    const missing = await svc.requestOtp(resetRequest('EMPLOYER', 'nobody@example.test') as any);
    const existing = await svc.requestOtp(resetRequest('CANDIDATE', 'cand@example.test') as any);
    assert.deepEqual(Object.keys(missing).sort(), Object.keys(existing).filter((k) => k !== 'devOtp').sort());
    assert.equal((missing as { message?: string }).message, (existing as { message?: string }).message);
  });

  it('sequential resends leave only the newest challenge verifiable', async () => {
    const { svc, otpRequests } = harness(await accountUsers());
    const first = await svc.requestOtp(resetRequest('CANDIDATE', 'cand@example.test') as any);
    const second = await svc.requestOtp(resetRequest('CANDIDATE', 'cand@example.test') as any);
    assert.notEqual(first.requestId, second.requestId);
    assert.ok(otpRequests.find((r) => r.id === first.requestId)!.expiresAt.getTime() <= Date.now());
    assert.ok(otpRequests.find((r) => r.id === second.requestId)!.expiresAt.getTime() > Date.now());
  });

  it('a registration OTP request cannot be used to reset a password', async () => {
    const { svc } = harness(await accountUsers());
    const reg = await svc.requestOtp(register());
    await assert.rejects(
      svc.resetPassword({ requestId: reg.requestId, otp: '123456', accountType: 'CANDIDATE', password: NEW_PASSWORD }),
      (err) => errorCode(err) === 'INVALID_OTP',
    );
  });

  it('a reset OTP request cannot be used on the registration/login verify endpoint', async () => {
    const { svc } = harness(await accountUsers());
    const { requestId } = await svc.requestOtp(resetRequest('CANDIDATE', 'cand@example.test') as any);
    await assert.rejects(svc.verifyOtp({ requestId, otp: '123456' } as any), (err) => errorCode(err) === 'VALIDATION_ERROR');
  });
});

/** AuthController over HTTP with the same global prefix, pipe, interceptor and filter as main.ts / AppModule. */
async function httpApi(svc: AuthService) {
  @Module({
    controllers: [AuthController],
    providers: [
      { provide: AuthService, useValue: svc },
      { provide: APP_INTERCEPTOR, useClass: RequestIdInterceptor },
      { provide: APP_FILTER, useClass: HttpExceptionFilter },
    ],
  })
  class AuthHttpTestModule {}
  const app = await NestFactory.create(AuthHttpTestModule, { logger: false });
  app.setGlobalPrefix('api/v1');
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }));
  await app.listen(0, '127.0.0.1');
  const base = `${await app.getUrl()}/api/v1`;
  return {
    close: () => app.close(),
    async post(path: string, body: Row) {
      const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: (await res.json()) as Row };
    },
  };
}

describe('Forgot password over HTTP: exact JSON the web client receives', () => {
  for (const role of ROLES) {
    it(`${role.accountType}: request → reset → sign in; reset body is { success, data: { message }, requestId }`, async () => {
      const { svc } = harness(await accountUsers());
      const api = await httpApi(svc);
      try {
        const requested = await api.post('/auth/otp/request', resetRequest(role.accountType, role.email));
        assert.equal(requested.status, 201);
        const requestId = requested.body.data.requestId;

        const reset = await api.post('/auth/password/reset', {
          requestId,
          otp: '123456',
          accountType: role.accountType,
          password: NEW_PASSWORD,
        });
        assert.equal(reset.status, 201);
        assert.deepEqual(reset.body, {
          success: true,
          data: { message: 'Password updated. You can sign in now.' },
          requestId: reset.body.requestId,
        });
        assert.equal(typeof reset.body.requestId, 'string');

        const login = await api.post('/auth/login', { identifier: role.email, password: NEW_PASSWORD, accountType: role.accountType });
        assert.equal(login.status, 201);
        assert.equal(login.body.data.user.id, role.userId);
        const oldLogin = await api.post('/auth/login', { identifier: role.email, password: OLD_PASSWORD, accountType: role.accountType });
        assert.equal(oldLogin.status, 401);
      } finally {
        await api.close();
      }
    });
  }

  it('wrong, expired and used OTPs and unknown fields come back as error bodies with stable codes', async () => {
    const { svc, otpRequests } = harness(await accountUsers());
    const api = await httpApi(svc);
    const reset = (requestId: string, otp: string, extra: Row = {}) =>
      api.post('/auth/password/reset', { requestId, otp, accountType: 'CANDIDATE', password: NEW_PASSWORD, ...extra });
    try {
      const first = (await api.post('/auth/otp/request', resetRequest('CANDIDATE', 'cand@example.test'))).body.data.requestId;
      const wrong = await reset(first, '654321');
      assert.deepEqual([wrong.status, wrong.body.success, wrong.body.error.code], [400, false, 'INVALID_OTP']);

      const raw = await reset(first, '123456', { role: 'x' });
      assert.deepEqual([raw.status, raw.body.error.code, raw.body.error.message], [400, 'VALIDATION_ERROR', 'property role should not exist']);

      const second = (await api.post('/auth/otp/request', resetRequest('CANDIDATE', 'cand@example.test'))).body.data.requestId;
      otpRequests.find((r) => r.id === second)!.expiresAt = new Date(Date.now() - 1000);
      const expired = await reset(second, '123456');
      assert.deepEqual([expired.status, expired.body.error.code], [400, 'OTP_EXPIRED']);

      const third = (await api.post('/auth/otp/request', resetRequest('CANDIDATE', 'cand@example.test'))).body.data.requestId;
      assert.equal((await reset(third, '123456')).status, 201);
      const used = await reset(third, '123456');
      assert.deepEqual([used.status, used.body.error.code], [400, 'INVALID_OTP']);
    } finally {
      await api.close();
    }
  });
});

describe('Auth DTO validation (global ValidationPipe settings)', () => {
  const pipe = new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true });
  const validate = (metatype: unknown, body: Row) =>
    pipe.transform(body, { type: 'body', metatype: metatype as never, data: '' });

  for (const role of ROLES) {
    it(`accepts the forgot-password request and reset payloads sent by the web page (${role.accountType})`, async () => {
      await validate(RequestOtpDto, resetRequest(role.accountType, role.email));
      await validate(ResetPasswordDto, { requestId: 'otp-request-id-1', otp: '123456', accountType: role.accountType, password: NEW_PASSWORD });
    });
  }

  it('still rejects unknown properties and keeps registration strict', async () => {
    await assert.rejects(
      validate(ResetPasswordDto, { requestId: 'otp-request-id-1', otp: '123456', accountType: 'CANDIDATE', password: NEW_PASSWORD, role: 'x' }),
      BadRequestException,
    );
    const resetBase = { requestId: 'otp-request-id-1', accountType: 'CANDIDATE', password: NEW_PASSWORD };
    await validate(ResetPasswordDto, { ...resetBase, idToken: 'firebase-token' });
    await assert.rejects(validate(ResetPasswordDto, resetBase), BadRequestException);
    await assert.rejects(validate(RequestOtpDto, { ...register(), password: undefined }), BadRequestException);
    await assert.rejects(validate(RequestOtpDto, { ...register(), fullName: undefined }), BadRequestException);
    await assert.rejects(validate(RequestOtpDto, { ...register(), email: undefined }), BadRequestException);
    await validate(RequestOtpDto, register({ replacesRequestId: 'otp-1' }));
  });
});

describe('email OTP outside development OTP mode', () => {
  it('generates a six-digit code with crypto.randomInt and emails that code', async () => {
    const { svc, otpRequests, sentOtps } = harness(
      [{ id: 'u1', email: 'asha@example.test', userType: 'CANDIDATE', phone: '+919800000099' }],
      { devOtp: false, emailConfigured: true },
    );
    const result = await svc.requestOtp({
      channel: 'EMAIL',
      purpose: 'LOGIN',
      accountType: 'CANDIDATE',
      email: 'asha@example.test',
    });
    assert.equal(sentOtps.length, 1);
    assert.equal(sentOtps[0].email, 'asha@example.test');
    assert.match(sentOtps[0].code, /^[1-9]\d{5}$/);
    const value = Number(sentOtps[0].code);
    assert.ok(value >= 100000 && value <= 999999);
    assert.equal(otpRequests[0].otpHash, createHash('sha256').update(sentOtps[0].code).digest('hex'));
    assert.equal('devOtp' in result, false);
  });

  it('never uses fixed DEV OTP when GCP_PROJECT_ID is set even if AUTH_DEV_OTP=true', async () => {
    const { svc, sentOtps } = harness(
      [{ id: 'u1', email: 'asha@example.test', userType: 'CANDIDATE', phone: '+919800000099' }],
      { devOtp: true, emailConfigured: true, gcpProjectId: 'careerbridge-f7b72' },
    );
    const result = await svc.requestOtp({
      channel: 'EMAIL',
      purpose: 'LOGIN',
      accountType: 'CANDIDATE',
      email: 'asha@example.test',
    });
    assert.equal(sentOtps.length, 1);
    assert.notEqual(sentOtps[0].code, '123456');
    assert.equal('devOtp' in result, false);
  });
});

describe('OTP waterfall integration in AuthService', () => {
  const candidate = () => ({
    id: 'cand-1',
    phone: '+919800000001',
    email: 'asha@example.test',
    userType: 'CANDIDATE',
    status: 'ACTIVE',
    passwordHash: 'x',
    externalAuthId: 'ext-cand',
    candidate: { onboardingCompleted: true, dashboardReached: true, firstName: 'Asha' },
  });

  function waterfallHarness(users: Row[], delivery: 'EMAIL' | 'FIREBASE' = 'EMAIL') {
    const h = harness(users, { devOtp: false, emailConfigured: true });
    h.settings.AUTH_OTP_WATERFALL_ENABLED = 'true';
    const deliveries: Row[] = [];
    (h.waterfall as Row).deliver = async (input: Row) => {
      deliveries.push(input);
      const row = h.otpRequests.find((r) => r.id === input.challenge.id)!;
      const channel = delivery === 'FIREBASE' && !input.allowFirebaseFallback ? 'EMAIL' : delivery;
      row.activeDeliveryChannel = channel;
      return {
        requestId: row.id,
        expiresIn: input.expiresIn,
        deliveryChannel: channel,
        deliveryStatus: channel === 'FIREBASE' ? 'FALLBACK' : 'INITIATED',
        firebaseRequired: channel === 'FIREBASE',
      };
    };
    return { ...h, deliveries };
  }

  for (const purpose of ['LOGIN', 'RESET_PASSWORD'] as const) {
    it(`${purpose}: a client-supplied email never replaces the account email`, async () => {
      const { svc, deliveries, otpRequests } = waterfallHarness([candidate()]);
      await svc.requestOtp({
        channel: 'MOBILE',
        purpose,
        accountType: 'CANDIDATE',
        phone: '+919800000001',
        email: 'attacker@example.test',
      } as any);
      assert.equal(deliveries[0].challenge.email, 'asha@example.test');
      assert.equal(otpRequests[0].email, 'asha@example.test');
    });
  }

  it('an account without an email gets no email destination from the client', async () => {
    const { svc, deliveries } = waterfallHarness([{ ...candidate(), email: null }]);
    await svc.requestOtp({
      channel: 'MOBILE',
      purpose: 'LOGIN',
      accountType: 'CANDIDATE',
      phone: '+919800000001',
      email: 'attacker@example.test',
    } as any);
    assert.equal(deliveries[0].challenge.email, null);
  });

  it('Firebase fallback verifies with an ID token even when the challenge has an email', async () => {
    const { svc, otpRequests, deliveries } = waterfallHarness([], 'FIREBASE');
    const { requestId } = await svc.requestOtp(register());
    assert.equal(otpRequests[0].channel, 'EMAIL');
    await assert.rejects(
      svc.verifyOtp({ requestId, otp: deliveries[0].otpCode } as any),
      (err) => errorCode(err) === 'INVALID_OTP',
    );
    const result = await svc.verifyOtp({ requestId, idToken: '+919800000001' } as any);
    assert.equal('accessToken' in result, true);
  });

  it('an email-delivered challenge does not accept a Firebase ID token', async () => {
    const { svc } = waterfallHarness([{ ...candidate(), email: null }]);
    const { requestId } = await svc.requestOtp({
      channel: 'MOBILE',
      purpose: 'LOGIN',
      accountType: 'CANDIDATE',
      phone: '+919800000001',
    } as any);
    await assert.rejects(
      svc.verifyOtp({ requestId, idToken: '+919800000001' } as any),
      (err) => errorCode(err) === 'INVALID_OTP',
    );
  });

  it('offers Firebase fallback for mobile login and for password reset', async () => {
    const { svc, deliveries } = waterfallHarness([candidate()]);
    await svc.requestOtp({ channel: 'EMAIL', purpose: 'LOGIN', accountType: 'CANDIDATE', email: 'asha@example.test' } as any);
    await svc.requestOtp({ channel: 'MOBILE', purpose: 'LOGIN', accountType: 'CANDIDATE', phone: '+919800000001' } as any);
    await svc.requestOtp(resetRequest('CANDIDATE', 'asha@example.test') as any);
    assert.deepEqual(
      deliveries.map((d) => d.allowFirebaseFallback),
      [false, true, true],
    );
  });

  it('reset SMS fallback signals Firebase without revealing the stored phone', async () => {
    const { svc } = waterfallHarness([candidate()], 'FIREBASE');
    const result = await svc.requestOtp(resetRequest('CANDIDATE', 'asha@example.test') as any);
    assert.equal((result as Row).firebaseRequired, true);
    assert.equal(JSON.stringify(result).includes('9800000001'), false);
    assert.equal('maskedDestination' in result, false);
  });

  it('reset SMS fallback checks the typed number and counts mismatches', async () => {
    const { svc, otpRequests } = waterfallHarness([candidate()], 'FIREBASE');
    const { requestId } = await svc.requestOtp(resetRequest('CANDIDATE', 'asha@example.test') as any);
    await assert.rejects(
      svc.checkResetSmsPhone({ requestId, phone: '+919800000002' }),
      (err) => errorCode(err) === 'VALIDATION_ERROR',
    );
    assert.equal(otpRequests[0].attemptCount, 1);
    assert.deepEqual(await svc.checkResetSmsPhone({ requestId, phone: '+919800000001' }), { matched: true });
  });

  it('reset SMS check is refused outside SMS fallback', async () => {
    const { svc } = waterfallHarness([candidate()]);
    const { requestId } = await svc.requestOtp(resetRequest('CANDIDATE', 'asha@example.test') as any);
    await assert.rejects(
      svc.checkResetSmsPhone({ requestId, phone: '+919800000001' }),
      (err) => errorCode(err) === 'INVALID_OTP',
    );
  });

  it('reset SMS fallback accepts only a Firebase token for the account phone and keeps its identity', async () => {
    const user = candidate();
    const { svc, deliveries } = waterfallHarness([user], 'FIREBASE');
    const { requestId } = await svc.requestOtp(resetRequest('CANDIDATE', 'asha@example.test') as any);
    const base = { requestId, accountType: 'CANDIDATE' as const, password: NEW_PASSWORD };
    await assert.rejects(svc.resetPassword({ ...base, otp: deliveries[0].otpCode }), (err) => errorCode(err) === 'INVALID_OTP');
    await assert.rejects(svc.resetPassword({ ...base, idToken: '+919800000002' }), (err) => errorCode(err) === 'INVALID_OTP');
    await assert.rejects(
      svc.resetPassword({ ...base, accountType: 'EMPLOYER', idToken: '+919800000001' }),
      (err) => errorCode(err) === 'INVALID_OTP',
    );
    await svc.resetPassword({ ...base, idToken: '+919800000001' });
    assert.notEqual(user.passwordHash, 'x');
    assert.equal(user.externalAuthId, 'ext-cand');
  });

  it('an email-delivered reset does not accept a Firebase ID token', async () => {
    const { svc } = waterfallHarness([candidate()]);
    const { requestId } = await svc.requestOtp(resetRequest('CANDIDATE', 'asha@example.test') as any);
    await assert.rejects(
      svc.resetPassword({ requestId, idToken: '+919800000001', accountType: 'CANDIDATE', password: NEW_PASSWORD }),
      (err) => errorCode(err) === 'INVALID_OTP',
    );
  });

  it('a decoy reset never offers SMS fallback', async () => {
    const { svc, deliveries } = waterfallHarness([candidate()], 'FIREBASE');
    const result = await svc.requestOtp(resetRequest('CANDIDATE', 'nobody@example.test') as any);
    assert.equal('firebaseRequired' in result, false);
    assert.equal(deliveries.length, 0);
  });

  it('a reset code cannot be applied to a different account type', async () => {
    const employer = { id: 'emp-1', phone: '+919800000001', email: 'asha@example.test', userType: 'EMPLOYER_ADMIN', status: 'ACTIVE', passwordHash: 'emp' };
    const { svc, deliveries } = waterfallHarness([candidate(), employer]);
    const { requestId } = await svc.requestOtp(resetRequest('CANDIDATE', 'asha@example.test') as any);
    await assert.rejects(
      svc.resetPassword({ requestId, otp: deliveries[0].otpCode, accountType: 'EMPLOYER', password: NEW_PASSWORD }),
      (err) => errorCode(err) === 'INVALID_OTP',
    );
    assert.equal(employer.passwordHash, 'emp');
  });

  it('a decoy reset request cannot expire another account challenge', async () => {
    const { svc, otpRequests } = waterfallHarness([candidate()]);
    await svc.requestOtp(resetRequest('CANDIDATE', 'asha@example.test') as any);
    await svc.requestOtp(resetRequest('CANDIDATE', 'nobody@example.test', { phone: '+919800000001' }) as any);
    assert.ok(otpRequests[0].expiresAt.getTime() > Date.now());
  });

  it('replacesRequestId only expires registration challenges', async () => {
    const { svc, otpRequests } = waterfallHarness([candidate()]);
    const login = await svc.requestOtp({ channel: 'MOBILE', purpose: 'LOGIN', accountType: 'CANDIDATE', phone: '+919800000001' } as any);
    await svc.requestOtp(register({ phone: '+919800000005', email: 'new@example.test', replacesRequestId: login.requestId }));
    assert.ok(otpRequests[0].expiresAt.getTime() > Date.now());
  });

  it('parallel verifications of one challenge issue a single session', async () => {
    const { svc, deliveries, refreshTokens } = waterfallHarness([candidate()]);
    const { requestId } = await svc.requestOtp({ channel: 'EMAIL', purpose: 'LOGIN', accountType: 'CANDIDATE', email: 'asha@example.test' } as any);
    const results = await Promise.allSettled([
      svc.verifyOtp({ requestId, otp: deliveries[0].otpCode } as any),
      svc.verifyOtp({ requestId, otp: deliveries[0].otpCode } as any),
    ]);
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
    assert.equal(refreshTokens.length, 1);
  });

  it('a failed account creation leaves the challenge usable', async () => {
    const { svc, otpRequests } = harness([], { failCreate: true });
    const { requestId } = await svc.requestOtp(register());
    await assert.rejects(svc.verifyOtp({ requestId, otp: '123456' } as any));
    assert.equal(otpRequests[0].verifiedAt, null);
  });
});