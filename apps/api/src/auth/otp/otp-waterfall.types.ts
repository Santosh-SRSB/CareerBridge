export type WaterfallDeliveryChannel = 'EMAIL' | 'WHATSAPP' | 'FIREBASE';

export type WaterfallDeliveryStatus =
  | 'INITIATED'
  | 'PENDING'
  | 'FAILED'
  | 'FALLBACK'
  | 'UNKNOWN';

export type WaterfallRequestResult = {
  requestId: string;
  expiresIn: number;
  deliveryChannel: WaterfallDeliveryChannel;
  deliveryStatus: WaterfallDeliveryStatus;
  deliveryAttempt: number;
  maskedDestination?: string;
  firebaseRequired?: boolean;
  /** Local / misconfigured SMTP only — never in production when SMTP works. */
  devOtp?: string;
};

export const MAX_DELIVERY_ATTEMPTS_PER_CHANNEL = 4;
export const OTP_TTL_SECONDS = 300;
export const MAX_VERIFY_ATTEMPTS = 5;
