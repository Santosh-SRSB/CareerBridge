import { MailIcon, PhoneIcon, WhatsAppIcon } from '@/components/auth/AuthIcons';

/** Animated reminder of where a verification code may arrive. */
export function OtpChannelLoader() {
  return (
    <div className="au-otp-loader" data-testid="otp-channel-loader">
      <span className="au-otp-loader__ring" aria-hidden>
        <span className="au-otp-loader__icon au-otp-loader__icon--email">
          <MailIcon />
        </span>
        <span className="au-otp-loader__icon au-otp-loader__icon--whatsapp">
          <WhatsAppIcon />
        </span>
        <span className="au-otp-loader__icon au-otp-loader__icon--phone">
          <PhoneIcon />
        </span>
      </span>
      <p className="au-otp-loader__text">
        Check <span className="au-otp-loader__word au-otp-loader__word--email">Email</span>,{' '}
        <span className="au-otp-loader__word au-otp-loader__word--whatsapp">WhatsApp</span> or{' '}
        <span className="au-otp-loader__word au-otp-loader__word--phone">phone</span> to get the OTP
      </p>
    </div>
  );
}
