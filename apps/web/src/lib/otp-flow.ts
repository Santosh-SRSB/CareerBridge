import type {
  AccountKind,
  AuthPurpose,
  OtpChannel,
  OtpDeliveryChannel,
  OtpDeliveryStatus,
  RegistrationDraft,
} from '@careerbridge/shared';

const KEY = 'cb_otp_flow';

export type OtpFlow = {
  requestId: string;
  phone: string;
  email?: string;
  channel: OtpChannel;
  purpose: AuthPurpose;
  expiresAt: number;
  registration?: RegistrationDraft;
  /** Role chosen on the login form; required again when a login OTP is resent. */
  accountType?: AccountKind;
  /** Backend-selected waterfall delivery (when present). */
  deliveryChannel?: OtpDeliveryChannel;
  deliveryStatus?: OtpDeliveryStatus;
  firebaseRequired?: boolean;
  maskedDestination?: string;
};

export function saveOtpFlow(flow: OtpFlow) {
  sessionStorage.setItem(KEY, JSON.stringify(flow));
}

export function getOtpFlow(): OtpFlow | null {
  const raw = sessionStorage.getItem(KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as OtpFlow;
  } catch {
    return null;
  }
}

export function clearOtpFlow() {
  sessionStorage.removeItem(KEY);
}
