import {
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  UnauthorizedException,
  forwardRef,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomInt, randomUUID } from 'crypto';
import {
  ErrorCode,
  OTP_EXPIRED_MESSAGE,
  businessLocationError,
  gstinFormatError,
  normalizeBusinessIdentifier,
  registrationPasswordError,
} from '@careerbridge/shared';
import { PrismaService } from '../prisma/prisma.service';
import { FirebaseService } from './firebase.service';
import { EmailService } from './email.service';
import { RequestOtpDto } from './dto/request-otp.dto';
import { VerifyOtpDto } from './dto/verify-otp.dto';
import { JwtPayload } from './jwt.strategy';
import { hashPassword, verifyPassword } from './password.util';
import { requireJwtAccessSecret, requireJwtRefreshSecret } from './jwt-secrets';
import { isSafeInlinePhoto } from '../candidates/profile-photo.util';
import { ReferralsService } from '../referrals/referrals.service';
import { PiiCryptoService } from '../common/crypto/pii-crypto.service';
import { OtpWaterfallOrchestrator } from './otp/otp-waterfall.orchestrator';
import { OTP_TTL_SECONDS, MAX_VERIFY_ATTEMPTS } from './otp/otp-waterfall.types';
import { otpChallengeLockId, otpChallengeLockKey } from './otp/otp-challenge-lock';

const DEV_OTP = '123456';
const RESET_GENERIC_MESSAGE =
  'If an account exists for those details, a verification code has been sent.';

function duplicateAccountMessage(hitEmail: boolean) {
  return hitEmail
    ? 'This email is already registered. Please login.'
    : 'This mobile number is already registered. Please login.';
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly firebase: FirebaseService,
    private readonly email: EmailService,
    @Inject(forwardRef(() => ReferralsService))
    private readonly referrals: ReferralsService,
    private readonly waterfall: OtpWaterfallOrchestrator,
    @Optional() private readonly pii?: PiiCryptoService,
  ) {}

  private isDeployedRuntime() {
    // Cloud Run / GCP always sets GCP_PROJECT_ID. Never treat that as local DEV OTP.
    return Boolean(this.config.get('GCP_PROJECT_ID')) || this.config.get('NODE_ENV') === 'production';
  }

  private isDevOtp() {
    if (this.isDeployedRuntime()) return false;
    return this.config.get('AUTH_DEV_OTP') === 'true';
  }

  /** Never store GSTIN plaintext; fail closed when encryption keys are missing. */
  private encryptEmployerGstin(gstin: string) {
    if (!this.pii?.isConfigured()) {
      throw new HttpException(
        {
          code: ErrorCode.INTERNAL_ERROR,
          message: 'Unable to complete employer registration right now. Please try again later.',
        },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }
    return this.pii.encrypt('employers.gst_number', gstin);
  }

  async requestOtp(dto: RequestOtpDto) {
    const channel = dto.channel;
    // The DTO only validates the identifier for the chosen channel, so the other may be any type.
    let phone = typeof dto.phone === 'string' ? dto.phone.trim() : '';
    let email = typeof dto.email === 'string' ? dto.email.trim().toLowerCase() : '';
    if (!dto.accountType || (dto.accountType !== 'CANDIDATE' && dto.accountType !== 'EMPLOYER')) {
      throw new HttpException(
        {
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Choose Candidate or Employer before continuing.',
        },
        HttpStatus.BAD_REQUEST,
      );
    }
    const accountType = dto.accountType;
    const userTypes = userTypesForAccount(accountType);
    const waterfallOn = this.waterfall.isEnabled();

    if (email) {
      const platformHit = await this.prisma.user.findFirst({
        where: {
          email,
          userType: { in: ['PLATFORM_ADMIN', 'PLATFORM_OPERATOR', 'SUPER_ADMIN'] },
        },
      });
      if (platformHit) {
        throw new HttpException(
          {
            code: ErrorCode.UNAUTHORIZED,
            message: 'Staff accounts use the admin portal password sign-in at /adminsrsb.',
          },
          HttpStatus.UNAUTHORIZED,
        );
      }
    }

    let resetAccountMissing = false;
    if (dto.purpose === 'LOGIN' || dto.purpose === 'RESET_PASSWORD') {
      const existing =
        channel === 'EMAIL'
          ? await this.prisma.user.findFirst({
              where: {
                email: { equals: email || '', mode: 'insensitive' },
                userType: { in: userTypes },
              },
            })
          : await this.prisma.user.findFirst({
              where: { phone, userType: { in: userTypes } },
            });
      if (!existing) {
        if (dto.purpose === 'RESET_PASSWORD') {
          resetAccountMissing = true;
        } else {
          throw new HttpException(
            {
              code: ErrorCode.ACCOUNT_NOT_FOUND,
              message:
                channel === 'EMAIL'
                  ? accountType === 'EMPLOYER'
                    ? 'No employer account found for this email. Register as an employer first.'
                    : 'No account found for this email. Create your free Career Passport.'
                  : accountType === 'EMPLOYER'
                    ? 'No employer account found for this number. Register as an employer first.'
                    : 'No account found for this number. Create your free Career Passport.',
            },
            HttpStatus.NOT_FOUND,
          );
        }
      } else {
        // Bind both destinations from the stored account — never trust a replacement phone or email.
        phone = existing.phone;
        email = existing.email ? existing.email.trim().toLowerCase() : '';
      }
    }

    if (dto.purpose === 'REGISTER') {
      if (phone) {
        const phoneTaken = await this.prisma.user.findFirst({
          where: { phone, userType: { in: userTypes } },
        });
        if (phoneTaken) {
          throw new HttpException(
            {
              code: ErrorCode.ACCOUNT_EXISTS,
              message: duplicateAccountMessage(false),
            },
            HttpStatus.CONFLICT,
          );
        }
      }
      if (email) {
        const emailTaken = await this.prisma.user.findFirst({
          where: { email, userType: { in: userTypes } },
        });
        if (emailTaken) {
          throw new HttpException(
            {
              code: ErrorCode.ACCOUNT_EXISTS,
              message: duplicateAccountMessage(true),
            },
            HttpStatus.CONFLICT,
          );
        }
      }
    }

    const recentWhere = channel === 'EMAIL' ? { email: email || undefined } : { phone };
    const recentCount = await this.prisma.otpRequest.count({
      where: {
        ...recentWhere,
        createdAt: { gte: new Date(Date.now() - 15 * 60 * 1000) },
      },
    });
    if (recentCount >= 5) {
      throw new HttpException(
        {
          code: ErrorCode.TOO_MANY_ATTEMPTS,
          message: "You've reached the maximum number of attempts. Please try again later.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const needsFirebaseReady =
      !waterfallOn && channel === 'MOBILE' && !this.isDevOtp() && !this.firebase.isConfigured();
    if (needsFirebaseReady) {
      this.logger.error('Mobile OTP requested but Firebase Admin is not configured.');
      throw new HttpException(
        {
          code: ErrorCode.INTERNAL_ERROR,
          message: 'Mobile verification is temporarily unavailable. Please try again later.',
        },
        HttpStatus.SERVICE_UNAVAILABLE,
      );
    }

    // Business location is optional at employer registration (collected later when posting a job).
    if (
      dto.purpose === 'REGISTER' &&
      dto.accountType === 'EMPLOYER' &&
      ((dto.state || '').trim() || (dto.city || '').trim())
    ) {
      const locationError = businessLocationError(dto.state, dto.city);
      if (locationError) {
        throw new HttpException(
          { code: ErrorCode.VALIDATION_ERROR, message: locationError },
          HttpStatus.BAD_REQUEST,
        );
      }
    }

    let normalizedGstin: string | undefined;
    if (dto.purpose === 'REGISTER' && dto.accountType === 'EMPLOYER') {
      normalizedGstin = normalizeBusinessIdentifier(dto.gstNumber);
      const gstError = gstinFormatError(normalizedGstin);
      if (gstError) {
        throw new HttpException(
          { code: ErrorCode.VALIDATION_ERROR, message: gstError },
          HttpStatus.BAD_REQUEST,
        );
      }
    }

    const passwordRequired =
      dto.purpose === 'REGISTER' &&
      (dto.accountType === 'EMPLOYER' || dto.accountType === 'CANDIDATE');
    const passwordError = passwordRequired
      ? !dto.password
        ? 'Password is required.'
        : registrationPasswordError(dto.password)
      : null;
    if (passwordError) {
      throw new HttpException(
        { code: ErrorCode.VALIDATION_ERROR, message: passwordError },
        HttpStatus.BAD_REQUEST,
      );
    }

    const passwordHash = passwordRequired
      ? await this.resolvePasswordHash(phone, dto.password, true)
      : null;

    // Anti-enumeration honeypot: non-verifiable challenge; never claims delivery was initiated.
    // Public reset responses omit delivery metadata so existing/missing accounts share one shape.
    if (resetAccountMissing) {
      const honeypot = await this.createChallengeAtomic({
        purpose: 'RESET_PASSWORD',
        accountType,
        // Keep only the looked-up identifier so a decoy cannot expire another account's challenge.
        phone: channel === 'MOBILE' ? phone : '',
        email: channel === 'EMAIL' ? email || null : null,
        channel: 'EMAIL',
        otpHash: hashToken(`honeypot-${randomUUID()}`),
        payloadJson: JSON.stringify({ accountType, honeypot: true }),
      });
      return {
        requestId: honeypot.id,
        expiresIn: OTP_TTL_SECONDS,
        message: RESET_GENERIC_MESSAGE,
      };
    }

    const useServerOtp = waterfallOn || channel === 'EMAIL' || this.isDevOtp();
    const otpCode = useServerOtp
      ? this.isDevOtp()
        ? DEV_OTP
        : String(randomInt(100000, 1000000))
      : null;
    const otpHash = otpCode ? hashToken(otpCode) : null;

    // Legacy channel field preserved for stored rows; waterfall uses activeDeliveryChannel.
    const storedChannel = waterfallOn ? (email ? 'EMAIL' : 'MOBILE') : channel;

    const payloadJson = JSON.stringify(
      dto.purpose === 'REGISTER'
        ? {
            email,
            fullName: dto.fullName?.trim(),
            location: dto.location?.trim(),
            city: dto.city?.trim() || dto.location?.trim(),
            state: dto.state?.trim(),
            preferredLanguage: dto.preferredLanguage,
            passwordHash,
            accountType,
            companyName: dto.companyName?.trim(),
            industry: dto.industry?.trim(),
            gstNumber: normalizedGstin,
            whatsappOptIn: accountType === 'CANDIDATE' ? Boolean(dto.whatsappOptIn) : false,
            referralCode:
              accountType === 'CANDIDATE' && dto.referralCode
                ? String(dto.referralCode).trim().slice(0, 30)
                : undefined,
          }
        : { accountType },
    );

    const request = await this.createChallengeAtomic({
      purpose: dto.purpose,
      accountType,
      phone,
      email: email || null,
      channel: storedChannel,
      otpHash,
      payloadJson,
      replacesRequestId: dto.replacesRequestId,
    });

    const revealOtp =
      this.isDevOtp() ||
      (channel === 'EMAIL' && !this.email.isConfigured() && !this.isDeployedRuntime());

    if (waterfallOn && otpCode) {
      const delivered = await this.waterfall.deliver({
        challenge: {
          id: request.id,
          phone,
          email: email || null,
          purpose: dto.purpose,
        },
        otpCode,
        expiresIn: OTP_TTL_SECONDS,
        // The browser can only start Firebase SMS for a number the user typed; never reveal a stored one.
        // Reset asks the user to type the account's number and checks it with checkResetSmsPhone.
        allowFirebaseFallback:
          Boolean(phone) &&
          (dto.purpose === 'REGISTER' ||
            dto.purpose === 'RESET_PASSWORD' ||
            (dto.purpose === 'LOGIN' && channel === 'MOBILE')),
        revealDevOtp: revealOtp,
      });
      if (dto.purpose === 'RESET_PASSWORD') {
        // Same public shape as honeypot, except the SMS fallback the browser has to start.
        return {
          requestId: delivered.requestId,
          expiresIn: delivered.expiresIn,
          message: RESET_GENERIC_MESSAGE,
          ...(delivered.firebaseRequired && !this.isDevOtp() ? { firebaseRequired: true } : {}),
          ...(revealOtp && delivered.devOtp ? { devOtp: delivered.devOtp } : {}),
        };
      }
      // Local fixed-OTP mode has no real providers: keep the code verifiable on the server.
      if (this.isDevOtp() && (delivered.deliveryStatus === 'FAILED' || delivered.firebaseRequired)) {
        return { ...delivered, firebaseRequired: false };
      }
      if (delivered.deliveryStatus === 'FAILED') {
        throw new HttpException(
          {
            code: ErrorCode.INTERNAL_ERROR,
            message:
              'We could not deliver a verification code right now. Please try again in a few minutes.',
          },
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      return delivered;
    }

    if (channel === 'EMAIL' && otpCode) {
      if (!this.isDevOtp() && this.email.isConfigured()) {
        await this.email.sendOtp(email || '', otpCode);
      } else if (!this.isDevOtp() && !this.email.isConfigured() && this.isDeployedRuntime()) {
        this.logger.error('Email OTP requested but SMTP credentials are not configured.');
        throw new HttpException(
          {
            code: ErrorCode.INTERNAL_ERROR,
            message: 'Email verification is temporarily unavailable. Please try again later.',
          },
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
    }

    return {
      requestId: request.id,
      expiresIn: OTP_TTL_SECONDS,
      ...(revealOtp && otpCode ? { devOtp: otpCode } : {}),
      ...(dto.purpose === 'RESET_PASSWORD' ? { message: RESET_GENERIC_MESSAGE } : {}),
    };
  }

  /**
   * Atomically create a new OTP challenge and expire prior active ones for the same
   * (purpose, accountType, phone|email) under a transaction-scoped advisory lock.
   * Safe across multiple Cloud Run instances (PostgreSQL).
   *
   * Unit tests use an in-memory Prisma double; advisory SQL is best-effort no-op there.
   * Full concurrency proof requires a real local PostgreSQL integration test.
   */
  private async createChallengeAtomic(input: {
    purpose: 'LOGIN' | 'REGISTER' | 'RESET_PASSWORD';
    accountType: 'CANDIDATE' | 'EMPLOYER';
    phone: string;
    email: string | null;
    channel: 'EMAIL' | 'MOBILE';
    otpHash: string | null;
    payloadJson: string;
    replacesRequestId?: string;
  }) {
    const lockKey = otpChallengeLockKey({
      purpose: input.purpose,
      accountType: input.accountType,
      phone: input.phone,
      email: input.email || undefined,
    });
    const lockId = otpChallengeLockId(lockKey);
    const now = new Date();
    const expiresAt = new Date(Date.now() + OTP_TTL_SECONDS * 1000);

    return this.prisma.$transaction(async (tx) => {
      try {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${lockId})`;
      } catch {
        // In-memory test doubles may not support advisory locks; continue single-threaded.
      }

      const or: Array<{ phone?: string; email?: string }> = [];
      if (input.phone) or.push({ phone: input.phone });
      if (input.email) or.push({ email: input.email });
      if (or.length) {
        await tx.otpRequest.updateMany({
          where: {
            purpose: input.purpose,
            verifiedAt: null,
            expiresAt: { gt: now },
            OR: or,
          },
          data: { expiresAt: now },
        });
      }
      if (input.replacesRequestId && input.purpose === 'REGISTER') {
        await tx.otpRequest.updateMany({
          where: { id: input.replacesRequestId, purpose: 'REGISTER', verifiedAt: null },
          data: { expiresAt: now },
        });
      }

      return tx.otpRequest.create({
        data: {
          phone: input.phone,
          email: input.email,
          channel: input.channel,
          purpose: input.purpose,
          otpHash: input.otpHash,
          payloadJson: input.payloadJson,
          expiresAt,
        },
      });
    });
  }

  async verifyOtp(dto: VerifyOtpDto) {
    const request = await this.prisma.otpRequest.findUnique({
      where: { id: dto.requestId },
    });

    if (!request) {
      throw new HttpException(
        { code: ErrorCode.INVALID_OTP, message: 'Verification rejected' },
        HttpStatus.BAD_REQUEST,
      );
    }

    if (request.purpose === 'RESET_PASSWORD') {
      throw new HttpException(
        {
          code: ErrorCode.VALIDATION_ERROR,
          message: 'Use the forgot-password form to enter OTP and set a new password.',
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    if (request.verifiedAt) {
      throw new HttpException(
        { code: ErrorCode.INVALID_OTP, message: 'This code has already been used. Please request a new OTP.' },
        HttpStatus.BAD_REQUEST,
      );
    }

    if (request.expiresAt.getTime() < Date.now()) {
      throw new HttpException(
        { code: ErrorCode.OTP_EXPIRED, message: OTP_EXPIRED_MESSAGE },
        HttpStatus.BAD_REQUEST,
      );
    }

    if (request.attemptCount >= MAX_VERIFY_ATTEMPTS) {
      throw new HttpException(
        {
          code: ErrorCode.TOO_MANY_ATTEMPTS,
          message: "You've reached the maximum number of attempts. Please request a new OTP.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    await this.prisma.otpRequest.update({
      where: { id: request.id },
      data: { attemptCount: { increment: 1 } },
    });

    const { firebaseUid, phone } = await this.resolveIdentity(dto, request);

    if (request.phone && phone !== request.phone) {
      throw new HttpException(
        { code: ErrorCode.INVALID_OTP, message: 'Verification rejected' },
        HttpStatus.BAD_REQUEST,
      );
    }

    // Claim the challenge before issuing anything, so a resend or a parallel verify cannot also win.
    const claimedAt = new Date();
    const marked = await this.prisma.otpRequest.updateMany({
      where: {
        id: request.id,
        verifiedAt: null,
        expiresAt: { gt: claimedAt },
      },
      data: { verifiedAt: claimedAt },
    });
    if (marked.count === 0) {
      throw new HttpException(
        { code: ErrorCode.OTP_EXPIRED, message: OTP_EXPIRED_MESSAGE },
        HttpStatus.BAD_REQUEST,
      );
    }

    try {
      return await this.upsertUserAndIssue(phone, firebaseUid, request.purpose, request.payloadJson);
    } catch (err) {
      await this.prisma.otpRequest
        .updateMany({ where: { id: request.id, verifiedAt: claimedAt }, data: { verifiedAt: null } })
        .catch(() => undefined);
      throw err;
    }
  }

  private async resolveIdentity(
    dto: VerifyOtpDto,
    request: {
      phone: string;
      email: string | null;
      channel: string;
      otpHash: string | null;
      payloadJson?: string | null;
      activeDeliveryChannel?: string | null;
    },
  ) {
    const firebaseFallback = request.activeDeliveryChannel === 'FIREBASE';
    // Server OTP (email / WhatsApp waterfall). After Firebase fallback only the ID token is accepted.
    const allowServerOtp = Boolean(request.otpHash) && (!firebaseFallback || this.isDevOtp());
    if (allowServerOtp && dto.otp && request.otpHash && hashToken(dto.otp) === request.otpHash) {
      const kind = parseRegistration(request.payloadJson)?.accountType;
      const role = kind === 'EMPLOYER' ? 'EMPLOYER' : 'CANDIDATE';
      return {
        firebaseUid:
          request.email
            ? `email_${role}_${request.email}`
            : `otp_${role}_${request.phone}`,
        phone: request.phone,
      };
    }

    const allowFirebase = request.activeDeliveryChannel
      ? firebaseFallback
      : request.channel === 'MOBILE' || !request.otpHash;
    if (allowFirebase && dto.idToken) {
      const decoded = await this.firebase.verifyIdToken(dto.idToken);
      const phone = decoded.phone_number;
      if (!phone) {
        throw new UnauthorizedException({
          code: ErrorCode.UNAUTHORIZED,
          message: 'We could not verify your number right now. Please try again.',
        });
      }
      const normalize = (value: string) => value.replace(/[^\d+]/g, '');
      if (request.phone && normalize(phone) !== normalize(request.phone)) {
        throw new HttpException(
          {
            code: ErrorCode.INVALID_OTP,
            message: 'This OTP does not match the mobile number used for this request.',
          },
          HttpStatus.BAD_REQUEST,
        );
      }
      const kind = parseRegistration(request.payloadJson)?.accountType;
      const role = kind === 'EMPLOYER' ? 'EMPLOYER' : 'CANDIDATE';
      return { firebaseUid: `${decoded.uid}_${role}`, phone: request.phone || phone };
    }

    throw new HttpException(
      { code: ErrorCode.INVALID_OTP, message: 'Verification rejected' },
      HttpStatus.BAD_REQUEST,
    );
  }

  private async upsertUserAndIssue(
    phone: string,
    externalAuthId: string,
    purpose: 'LOGIN' | 'REGISTER',
    payloadJson?: string | null,
  ) {
    const registration = parseRegistration(payloadJson);
    const isEmployer = registration?.accountType === 'EMPLOYER';
    const userTypes = userTypesForAccount(isEmployer ? 'EMPLOYER' : 'CANDIDATE');
    const names = splitName(registration?.fullName);
    const stateName = registration?.state?.trim() || null;
    const cityName = registration?.city?.trim() || null;
    const email = registration?.email?.trim().toLowerCase() || null;
    const profileCompletion =
      (names.firstName ? 20 : 0) +
      (stateName || cityName || registration?.location?.trim() ? 20 : 0) +
      (registration?.preferredLanguage ? 10 : 0) +
      (email ? 10 : 0);

    // Unique is per account type — same phone may exist on candidate and employer.
    const phoneMatch = phone
      ? await this.prisma.user.findFirst({
          where: { phone, userType: { in: userTypes } },
          include: { candidate: true, employer: true },
        })
      : null;
    const emailMatch = email
      ? await this.prisma.user.findFirst({
          where: { email, userType: { in: userTypes } },
          include: { candidate: true, employer: true },
        })
      : null;
    let user = emailMatch || phoneMatch;

    if (purpose === 'LOGIN' && !user) {
      throw new HttpException(
        {
          code: ErrorCode.ACCOUNT_NOT_FOUND,
          message: isEmployer
            ? 'No employer account found for this number. Register as an employer first.'
            : 'No account found for this number. Create your free Career Passport.',
        },
        HttpStatus.NOT_FOUND,
      );
    }

    if (purpose === 'REGISTER' && user) {
      const hitEmail = Boolean(emailMatch);
      throw new HttpException(
        {
          code: ErrorCode.ACCOUNT_EXISTS,
          message: duplicateAccountMessage(hitEmail),
        },
        HttpStatus.CONFLICT,
      );
    }

    if (!user) {
      try {
        user = await this.prisma.user.create({
          data: {
            phone,
            email,
            passwordHash: registration?.passwordHash || null,
            externalAuthId,
            userType: isEmployer ? 'EMPLOYER_ADMIN' : 'CANDIDATE',
            status: 'ACTIVE',
            lastLoginAt: isEmployer ? null : new Date(),
            ...(isEmployer
              ? {
                  employer: {
                    create: {
                      companyName: registration?.companyName || registration?.fullName || 'Company',
                      contactName: registration?.fullName || null,
                      industry: registration?.industry || null,
                      city: registration?.city || registration?.location || null,
                      state: stateName,
                      // GST verified during registration — skip Company KYC / affiliation screens.
                      ...(registration?.gstNumber
                        ? {
                            gstNumber: this.encryptEmployerGstin(registration.gstNumber),
                            verificationStatus: 'PENDING' as const,
                          }
                        : {}),
                    },
                  },
                }
              : {
                  candidate: {
                    create: {
                      firstName: names.firstName,
                      lastName: names.lastName,
                      state: stateName || registration?.location?.trim() || null,
                      city: cityName,
                      preferredLanguage: registration?.preferredLanguage || null,
                      profileCompletion,
                      onboardingCompleted: false,
                      dashboardReached: false,
                      whatsappOptIn: Boolean(registration?.whatsappOptIn),
                      whatsappOptInAt: registration?.whatsappOptIn ? new Date() : null,
                      whatsappOptInSource: registration?.whatsappOptIn ? 'registration' : null,
                      whatsappNumber: registration?.whatsappOptIn ? phone : null,
                    },
                  },
                }),
          },
          include: { candidate: true, employer: true },
        });
      } catch (err) {
        if (isPrismaUniqueViolation(err)) {
          const targets =
            err && typeof err === 'object' && 'meta' in err
              ? (err as { meta?: { target?: string[] } }).meta?.target || []
              : [];
          const hitEmail = targets.some((t) => String(t).toLowerCase().includes('email'));
          throw new HttpException(
            {
              code: ErrorCode.ACCOUNT_EXISTS,
              message: duplicateAccountMessage(hitEmail),
            },
            HttpStatus.CONFLICT,
          );
        }
        throw err;
      }
      if (isEmployer) {
        // Employer accounts are created here; they sign in separately after KYC/review.
        return { registered: true, signInRequired: true as const };
      }
      // Candidates are signed in immediately with the same JWT session as password/OTP login.
      if (user.candidate?.id && registration?.referralCode) {
        try {
          await this.referrals.attributeRegistration({
            referredCandidateId: user.candidate.id,
            referralCode: registration.referralCode,
            referralSource: 'LINK',
          });
          await this.referrals.ensureReferralCodeForCandidate(user.candidate.id);
        } catch (err) {
          this.logger.warn(
            `Referral attribution skipped for candidate ${user.candidate.id}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      } else if (user.candidate?.id) {
        try {
          await this.referrals.ensureReferralCodeForCandidate(user.candidate.id);
        } catch {
          // non-blocking
        }
      }
    } else {
      if (user.status === 'SUSPENDED' || user.status === 'INACTIVE') {
        throw new UnauthorizedException({
          code: ErrorCode.UNAUTHORIZED,
          message: 'Incorrect email, mobile number, or password.',
        });
      }
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: {
          lastLoginAt: new Date(),
          externalAuthId: user.externalAuthId.startsWith('dev_') ? externalAuthId : user.externalAuthId,
        },
        include: { candidate: true, employer: true },
      });
    }

    return this.issueSession(user);
  }

  async loginWithPassword(
    identifier: string,
    password: string,
    accountType: 'CANDIDATE' | 'EMPLOYER',
  ) {
    if (!['CANDIDATE', 'EMPLOYER'].includes(accountType)) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: 'Choose Candidate or Employer before signing in.',
      });
    }

    const value = identifier.trim();
    const email = value.includes('@') ? value.toLowerCase() : null;
    const phone = email ? null : normalizeLoginPhone(value);
    const invalid = {
      code: ErrorCode.UNAUTHORIZED,
      message: 'Incorrect email, mobile number, or password.',
    };

    const userTypes = userTypesForAccount(accountType);
    const user = await this.prisma.user.findFirst({
      where: {
        ...(email
          ? { email: { equals: email, mode: 'insensitive' } }
          : { phone: phone || value }),
        userType: { in: userTypes },
      },
      include: { candidate: true, employer: true },
    });

    if (!user || user.status !== 'ACTIVE' || !user.passwordHash) {
      throw new UnauthorizedException(invalid);
    }

    const valid = await verifyPassword(password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException(invalid);
    }

    if (accountType === 'EMPLOYER') {
      if (user.userType !== 'EMPLOYER_ADMIN' && user.userType !== 'EMPLOYER_RECRUITER') {
        throw new UnauthorizedException({
          code: ErrorCode.UNAUTHORIZED,
          message: 'This is not an employer account. Use Candidate sign-in.',
        });
      }
    } else if (user.userType !== 'CANDIDATE') {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: 'This is not a candidate account. Use Employer sign-in.',
      });
    }

    const updated = await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
      include: { candidate: true, employer: true },
    });
    return this.issueSession(updated);
  }

  async loginAdmin(emailRaw: string, password: string) {
    const email = emailRaw.trim().toLowerCase();
    const invalid = {
      code: ErrorCode.UNAUTHORIZED,
      message: 'Incorrect email or password.',
    };

    const admin = await this.prisma.admin.findUnique({
      where: { email },
      include: { user: { include: { candidate: true, employer: true } } },
    });

    if (!admin || admin.status !== 'ACTIVE' || admin.user.status !== 'ACTIVE') {
      throw new UnauthorizedException(invalid);
    }

    const staffRole = admin.user.userType;
    if (
      staffRole !== 'SUPER_ADMIN' &&
      staffRole !== 'PLATFORM_ADMIN' &&
      staffRole !== 'PLATFORM_OPERATOR'
    ) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: 'Only Super Admin, Admin, and Operator can sign in to this portal.',
      });
    }

    const ok = await verifyPassword(password, admin.passwordHash);
    if (!ok) {
      throw new UnauthorizedException(invalid);
    }

    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.admin.update({
        where: { id: admin.id },
        data: { lastLoginAt: now },
      }),
      this.prisma.user.update({
        where: { id: admin.userId },
        data: { lastLoginAt: now },
      }),
    ]);

    const user = await this.prisma.user.findUnique({
      where: { id: admin.userId },
      include: { candidate: true, employer: true },
    });
    if (!user) {
      throw new UnauthorizedException(invalid);
    }
    return this.issueSession(user);
  }

  /** Confirms the typed number belongs to a reset challenge in SMS fallback, without revealing the stored one. */
  async checkResetSmsPhone(dto: { requestId: string; phone: string }) {
    const request = await this.prisma.otpRequest.findUnique({ where: { id: dto.requestId } });
    if (
      !request ||
      request.purpose !== 'RESET_PASSWORD' ||
      request.activeDeliveryChannel !== 'FIREBASE' ||
      request.verifiedAt ||
      !request.phone ||
      parseRegistration(request.payloadJson)?.honeypot
    ) {
      throw new HttpException(
        { code: ErrorCode.INVALID_OTP, message: 'Request a new password-reset code and try again.' },
        HttpStatus.BAD_REQUEST,
      );
    }
    if (request.expiresAt.getTime() < Date.now()) {
      throw new HttpException({ code: ErrorCode.OTP_EXPIRED, message: OTP_EXPIRED_MESSAGE }, HttpStatus.BAD_REQUEST);
    }
    if (request.attemptCount >= MAX_VERIFY_ATTEMPTS) {
      throw new HttpException(
        {
          code: ErrorCode.TOO_MANY_ATTEMPTS,
          message: "You've reached the maximum number of attempts. Please request a new OTP.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
    if (!samePhone(dto.phone, request.phone)) {
      await this.prisma.otpRequest.update({
        where: { id: request.id },
        data: { attemptCount: { increment: 1 } },
      });
      throw new HttpException(
        {
          code: ErrorCode.VALIDATION_ERROR,
          message: 'This mobile number is not linked to this account.',
        },
        HttpStatus.BAD_REQUEST,
      );
    }
    return { matched: true };
  }

  private async isResetFirebaseProof(
    idToken: string | undefined,
    request: { phone: string; createdAt: Date },
  ) {
    if (!idToken || !request.phone) return false;
    const decoded = await this.firebase.verifyIdToken(idToken);
    if (!decoded.phone_number || !samePhone(decoded.phone_number, request.phone)) return false;
    const provider = decoded.firebase?.sign_in_provider;
    if (provider && provider !== 'phone') return false;
    // Only a phone sign-in made for this challenge counts.
    if (typeof decoded.auth_time === 'number') {
      const issuedFrom = Math.floor(request.createdAt.getTime() / 1000) - 60;
      if (decoded.auth_time < issuedFrom) return false;
    }
    return true;
  }

  async resetPassword(dto: {
    requestId: string;
    otp?: string;
    idToken?: string;
    accountType: 'CANDIDATE' | 'EMPLOYER';
    password: string;
  }) {
    const passwordError = registrationPasswordError(dto.password);
    if (passwordError) {
      throw new HttpException(
        { code: ErrorCode.VALIDATION_ERROR, message: passwordError },
        HttpStatus.BAD_REQUEST,
      );
    }

    const request = await this.prisma.otpRequest.findUnique({
      where: { id: dto.requestId },
    });

    if (!request || request.purpose !== 'RESET_PASSWORD') {
      throw new HttpException(
        {
          code: ErrorCode.INVALID_OTP,
          message: 'Request a new password-reset code and try again.',
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    if (request.verifiedAt) {
      throw new HttpException(
        {
          code: ErrorCode.INVALID_OTP,
          message: 'This code has already been used. Please request a new OTP.',
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    if (request.expiresAt.getTime() < Date.now()) {
      throw new HttpException(
        { code: ErrorCode.OTP_EXPIRED, message: OTP_EXPIRED_MESSAGE },
        HttpStatus.BAD_REQUEST,
      );
    }

    if (request.attemptCount >= MAX_VERIFY_ATTEMPTS) {
      throw new HttpException(
        {
          code: ErrorCode.TOO_MANY_ATTEMPTS,
          message: "You've reached the maximum number of attempts. Please request a new OTP.",
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    await this.prisma.otpRequest.update({
      where: { id: request.id },
      data: { attemptCount: { increment: 1 } },
    });

    const resetPayload = parseRegistration(request.payloadJson);
    const firebaseFallback = request.activeDeliveryChannel === 'FIREBASE';
    const challengeOk =
      !resetPayload?.honeypot &&
      (!resetPayload?.accountType || resetPayload.accountType === dto.accountType);
    const serverOtpOk =
      (!firebaseFallback || this.isDevOtp()) &&
      Boolean(dto.otp) &&
      Boolean(request.otpHash) &&
      hashToken(dto.otp || '') === request.otpHash;
    const otpOk =
      challengeOk &&
      (serverOtpOk || (firebaseFallback && (await this.isResetFirebaseProof(dto.idToken, request))));
    if (!otpOk) {
      throw new HttpException(
        {
          code: ErrorCode.INVALID_OTP,
          message: 'Verification rejected',
        },
        HttpStatus.BAD_REQUEST,
      );
    }

    const userTypes = userTypesForAccount(dto.accountType);
    const user = await this.prisma.user.findFirst({
      where: {
        userType: { in: userTypes },
        ...(request.email
          ? { email: { equals: request.email, mode: 'insensitive' } }
          : { phone: request.phone }),
      },
    });

    if (!user || user.status !== 'ACTIVE') {
      throw new HttpException(
        {
          code: ErrorCode.ACCOUNT_NOT_FOUND,
          message:
            dto.accountType === 'EMPLOYER'
              ? 'No employer account found for this email or number.'
              : 'No account found for this email or number.',
        },
        HttpStatus.NOT_FOUND,
      );
    }
    if (firebaseFallback && !samePhone(user.phone || '', request.phone)) {
      throw new HttpException(
        { code: ErrorCode.INVALID_OTP, message: 'Verification rejected' },
        HttpStatus.BAD_REQUEST,
      );
    }

    // Never touch externalAuthId / Firebase identity during password reset.
    const passwordHash = await hashPassword(dto.password);
    const outcome = await this.prisma.$transaction(async (tx) => {
      const marked = await tx.otpRequest.updateMany({
        where: {
          id: request.id,
          verifiedAt: null,
          expiresAt: { gt: new Date() },
        },
        data: { verifiedAt: new Date() },
      });
      if (marked.count === 0) {
        return 'expired' as const;
      }
      await tx.user.update({
        where: { id: user.id },
        data: { passwordHash },
      });
      await tx.refreshToken.updateMany({
        where: { userId: user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return 'ok' as const;
    });
    if (outcome === 'expired') {
      throw new HttpException(
        { code: ErrorCode.OTP_EXPIRED, message: OTP_EXPIRED_MESSAGE },
        HttpStatus.BAD_REQUEST,
      );
    }

    // No `success` key: RequestIdInterceptor passes such objects through unwrapped, and clients read `data`.
    return { message: 'Password updated. You can sign in now.' };
  }

  async registerEmployer(dto: {
    companyName: string;
    contactName: string;
    email: string;
    phone: string;
    industry: string;
    city: string;
    password: string;
  }) {
    const passwordError = registrationPasswordError(dto.password);
    if (passwordError) {
      throw new HttpException(
        { code: ErrorCode.VALIDATION_ERROR, message: passwordError },
        HttpStatus.BAD_REQUEST,
      );
    }
    const email = dto.email.trim().toLowerCase();
    const phone = dto.phone.trim();
    const employerTypes = userTypesForAccount('EMPLOYER');
    const taken = await this.prisma.user.findFirst({
      where: {
        userType: { in: employerTypes },
        OR: [{ email }, { phone }],
      },
    });
    if (taken) {
      throw new HttpException(
        {
          code: ErrorCode.ACCOUNT_EXISTS,
          message: duplicateAccountMessage(taken.email === email),
        },
        HttpStatus.CONFLICT,
      );
    }
    const user = await this.prisma.user.create({
      data: {
        email,
        phone,
        passwordHash: await hashPassword(dto.password),
        externalAuthId: `employer_${randomUUID()}`,
        userType: 'EMPLOYER_ADMIN',
        lastLoginAt: new Date(),
        employer: {
          create: {
            companyName: dto.companyName.trim(),
            contactName: dto.contactName.trim(),
            industry: dto.industry.trim(),
            city: dto.city.trim(),
          },
        },
      },
      include: { candidate: true, employer: true },
    });
    return this.issueSession(user);
  }

  private async resolvePasswordHash(phone: string, password?: string, required = false) {
    if (password) {
      return hashPassword(password);
    }
    const previous = await this.prisma.otpRequest.findFirst({
      where: { phone, purpose: 'REGISTER', verifiedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    const previousHash = parseRegistration(previous?.payloadJson)?.passwordHash;
    if (!previousHash && required) {
      throw new HttpException(
        { code: ErrorCode.VALIDATION_ERROR, message: 'Password must be at least 8 characters.' },
        HttpStatus.BAD_REQUEST,
      );
    }
    return previousHash || null;
  }

  async me(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: { candidate: true, employer: true },
    });
    if (!user) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: 'Please sign in again.',
      });
    }
    return {
      id: user.id,
      type: user.userType,
      role: user.userType,
      phone: user.phone,
      email: user.email ?? null,
      firstName: user.candidate?.firstName ?? user.employer?.contactName ?? null,
      profileCompleted: user.candidate?.profileCompletion ?? 0,
      onboardingCompleted:
        user.userType === 'CANDIDATE' ? user.candidate?.onboardingCompleted ?? false : true,
      dashboardReached:
        user.userType === 'CANDIDATE' ? user.candidate?.dashboardReached ?? false : true,
      photoUrl: user.userType === 'CANDIDATE' ? this.sessionPhotoUrl(user.candidate) : null,
    };
  }

  /**
   * Session payloads may only carry browser-readable photos (inline data URLs).
   * Private GCS object URLs 403 in the browser and were poisoning localStorage / header avatars;
   * clients load displayable photos from GET /candidates/me instead.
   */
  private sessionPhotoUrl(candidate?: { id?: string; photoUrl?: string | null } | null) {
    const stored = candidate?.photoUrl;
    if (!stored || !candidate?.id) return null;
    return isSafeInlinePhoto(stored) ? stored : null;
  }

  async refresh(refreshToken: string) {
    const payload = await this.verifyRefreshToken(refreshToken);
    const tokenHash = hashToken(refreshToken);
    const stored = await this.prisma.refreshToken.findFirst({
      where: {
        revokedAt: null,
        OR: [{ tokenHash }, ...(payload?.jti ? [{ jti: payload.jti }] : [])],
      },
      include: { user: { include: { candidate: true, employer: true } } },
    });
    if (!stored || stored.expiresAt.getTime() < Date.now()) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: 'Please sign in again.',
      });
    }
    if (payload && stored.userId !== payload.sub) {
      throw new UnauthorizedException({
        code: ErrorCode.UNAUTHORIZED,
        message: 'Please sign in again.',
      });
    }
    await this.prisma.refreshToken.update({
      where: { id: stored.id },
      data: { revokedAt: new Date() },
    });
    return this.issueSession(stored.user);
  }

  async logout(userId: string, refreshToken?: string) {
    if (refreshToken) {
      const payload = await this.verifyRefreshToken(refreshToken);
      await this.prisma.refreshToken.updateMany({
        where: {
          userId,
          revokedAt: null,
          OR: [
            { tokenHash: hashToken(refreshToken) },
            ...(payload?.jti ? [{ jti: payload.jti }] : []),
          ],
        },
        data: { revokedAt: new Date() },
      });
    } else {
      await this.prisma.refreshToken.updateMany({
        where: { userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return { loggedOut: true };
  }

  /** Issue a normal employer (or user) session — used for admin impersonation. */
  async issueSessionForUserId(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        candidate: true,
        employer: true,
      },
    });
    if (!user) {
      throw new NotFoundException({
        code: ErrorCode.RESOURCE_NOT_FOUND,
        message: 'User was not found',
      });
    }
    return this.issueSession(user);
  }

  private async issueSession(user: {
    id: string;
    userType: string;
    phone: string;
    email?: string | null;
    candidate?: {
      id?: string;
      onboardingCompleted: boolean;
      dashboardReached?: boolean;
      firstName: string | null;
      photoUrl?: string | null;
    } | null;
    employer?: { contactName: string | null } | null;
  }) {
    const payload: JwtPayload = {
      sub: user.id,
      role: user.userType,
      phone: user.phone,
    };
    const accessExpires = this.config.get('JWT_ACCESS_EXPIRES') || '7d';
    const refreshExpires = this.config.get('JWT_REFRESH_EXPIRES') || '30d';
    const jti = randomUUID();
    const accessToken = await this.jwt.signAsync(payload, {
      secret: requireJwtAccessSecret(this.config),
      expiresIn: accessExpires,
    });
    const refreshToken = await this.jwt.signAsync(
      { sub: user.id, typ: 'refresh', jti },
      {
        secret: requireJwtRefreshSecret(this.config),
        expiresIn: refreshExpires,
      },
    );
    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        jti,
        tokenHash: hashToken(refreshToken),
        expiresAt: new Date(Date.now() + durationMs(refreshExpires)),
      },
    });
    const isCandidate = user.userType === 'CANDIDATE';
    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer' as const,
      expiresIn: Math.floor(durationMs(accessExpires) / 1000),
      user: {
        id: user.id,
        role: user.userType,
        phone: user.phone,
        email: user.email ?? null,
        firstName: user.candidate?.firstName ?? user.employer?.contactName ?? null,
        onboardingCompleted: isCandidate ? user.candidate?.onboardingCompleted ?? false : true,
        dashboardReached: isCandidate ? user.candidate?.dashboardReached ?? false : true,
        photoUrl: isCandidate ? this.sessionPhotoUrl(user.candidate) : null,
      },
    };
  }

  private async verifyRefreshToken(token: string) {
    try {
      const payload = await this.jwt.verifyAsync<{ sub: string; typ?: string; jti?: string }>(token, {
        secret: requireJwtRefreshSecret(this.config),
      });
      if (payload.typ && payload.typ !== 'refresh') {
        return null;
      }
      return payload;
    } catch {
      return null;
    }
  }
}

function durationMs(value: string) {
  const match = /^(\d+)([smhd])$/.exec(value.trim());
  if (!match) {
    return 15 * 60 * 1000;
  }
  const amount = Number(match[1]);
  const unit = match[2];
  if (unit === 's') return amount * 1000;
  if (unit === 'm') return amount * 60 * 1000;
  if (unit === 'h') return amount * 60 * 60 * 1000;
  return amount * 24 * 60 * 60 * 1000;
}

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function splitName(fullName?: string) {
  const names = fullName?.trim().split(/\s+/).filter(Boolean) ?? [];
  return {
    firstName: names[0] || null,
    lastName: names.slice(1).join(' ') || null,
  };
}

function parseRegistration(payloadJson?: string | null) {
  if (!payloadJson) return null;
  try {
    return JSON.parse(payloadJson) as {
      email?: string;
      fullName?: string;
      location?: string;
      city?: string;
      state?: string;
      preferredLanguage?: string;
      passwordHash?: string;
      accountType?: 'CANDIDATE' | 'EMPLOYER';
      honeypot?: boolean;
      companyName?: string;
      industry?: string;
      gstNumber?: string;
      whatsappOptIn?: boolean;
      referralCode?: string;
    };
  } catch {
    return null;
  }
}

function isPrismaUniqueViolation(err: unknown) {
  return (
    !!err &&
    typeof err === 'object' &&
    'code' in err &&
    (err as { code?: string }).code === 'P2002'
  );
}

function samePhone(a: string, b: string) {
  const left = a.replace(/\D/g, '');
  return Boolean(left) && left === b.replace(/\D/g, '');
}

function normalizeLoginPhone(value: string) {
  const digits = value.replace(/\D/g, '');
  if (digits.length === 10) {
    return `+91${digits}`;
  }
  if (value.startsWith('+')) {
    return value;
  }
  return `+${digits}`;
}

function userTypesForAccount(kind: 'CANDIDATE' | 'EMPLOYER'): Array<'CANDIDATE' | 'EMPLOYER_ADMIN' | 'EMPLOYER_RECRUITER'> {
  return kind === 'EMPLOYER' ? ['EMPLOYER_ADMIN', 'EMPLOYER_RECRUITER'] : ['CANDIDATE'];
}
