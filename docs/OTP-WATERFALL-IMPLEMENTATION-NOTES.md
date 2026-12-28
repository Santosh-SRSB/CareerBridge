# OTP Waterfall — Local Implementation Notes

Feature flag (default **off**): `AUTH_OTP_WATERFALL_ENABLED=false`

## Feature-flag behaviour

| Concern | Flag **false** | Flag **true** |
|---|---|---|
| Email → WA → Firebase routing | Off (legacy channel choice) | On |
| OTP email blocked at soft-stop 450 | **No** (legacy OTP still sends; counter still increments) | **Yes** → skip email, try WhatsApp |
| Non-OTP transactional SMTP | Always allowed; always counted | Same |
| Challenge invalidation on resend | **On** (security) | On |
| Reset anti-enumeration + honeypot | **On** (security) | On |
| Refresh-token revoke after reset | **On** (security) | On |

Intentional security improvements that stay on when the flag is off: prior-challenge invalidation, reset honeypot (no false `INITIATED`), refresh-token revocation, reset response without delivery metadata.

## Delivery and verification rules

- Login and password reset always send to the email and phone stored on the account.
- Firebase SMS fallback is offered for registration, for login started with a mobile number, and for password reset. Login started with an email stops after WhatsApp, because the stored phone is never sent to the browser.
- Password reset follows Email → WhatsApp → SMS. On SMS fallback the response adds `firebaseRequired: true`; the user types the account's mobile number, `POST /auth/password/reset/sms-check` confirms it, and the reset is completed with a Firebase `idToken` for that number. `externalAuthId` is never changed.
- A challenge in Firebase fallback is verified only with a Firebase ID token for that phone.
- Verification claims the challenge before issuing a session.
- A reset code works only for the account type it was requested for.
- SMTP timeouts, WhatsApp network drops, WhatsApp timeouts (10s) and WhatsApp 5xx responses stop the waterfall as `UNKNOWN`.

## Migration (do not apply to shared/prod without approval)

- File: `apps/api/prisma/migrations/20261215120000_otp_waterfall_delivery/migration.sql`
- Additive; existing enums/tables/indexes/FK are **asserted** (exact labels, columns, actions) and `RAISE` on drift — no silent `duplicate_object` accept.
- Read-only preflight: `npm run otp:schema-preflight -w api` (requires `DATABASE_URL`; refuses obvious non-loopback prod-looking URLs).
- **No automatic down migration.** Manual rollback: disable flag → drop `otp_delivery_attempts`, `otp_email_daily_counters`, new columns/types after approval.

## Entrypoint / startup (fail-closed)

- `apps/api/docker-entrypoint.sh` always runs `prisma migrate deploy` before `exec node dist/main.js`.
- **Migrate failure exits nonzero** in all environments (DEV soft-continue removed). The API never listens; `/health` is not registered until Nest boots after migrate success.
- Cloud Run: a revision that exits during startup does not become Ready; traffic should remain on the previous Ready revision (confirm rollout settings on deploy — separate approval).
- DEV-only: referral history **repair** may log-and-continue on failure; **migrate** remains fail-closed afterward.

## Concurrency

- Challenge create + expire prior rows runs in a Prisma transaction with `pg_advisory_xact_lock` keyed by purpose + accountType + phone|email.
- Unit tests use an in-memory double; **real multi-instance concurrency requires a local PostgreSQL integration test** (not run in CI unit suite).

## RESERVED / UNKNOWN recovery

- A `RESERVED` attempt is **never** re-sent. On rediscovery it is marked `UNKNOWN` (`INTERRUPTED_BEFORE_CONFIRM`) and the channel stops (no fan-out).
- Operators: inspect `otp_delivery_attempts` by `otp_request_id` / `idempotency_key`, correlate WhatsApp `whatsapp_messages` (`messageType=auth_otp`), and SMTP provider logs. Prefer a **new** user resend (new challenge) over forcing a stuck attempt.

## SMTP quota accounting

- All `EmailService.sendMail` traffic increments the IST counter when `SmtpQuotaService` is injected.
- OTP soft/hard blocking applies **only** when the waterfall flag is true.
- Transactional mail is never blocked. If the counter is unavailable, transactional and legacy OTP mail still send, and waterfall OTP email is skipped.
- Failed/timeout after reserve: reserved count kept (fail-closed).
- Application counter ≠ provider mailbox quota.
- IST day key: `aiUsageDayStart` in JS; SQL binds `${formatIstDayKey(dayIst)}::timestamp` (session-TZ independent).

## WhatsApp AUTH template

- Requires `WHATSAPP_TEMPLATE_AUTH_OTP` **and** `WHATSAPP_TEMPLATE_AUTH_OTP_COMPONENTS_JSON` (no hardcoded button/body shape).
- Use `{{otp}}` placeholder in the JSON. Until Meta approval + JSON are set, sender returns `WHATSAPP_AUTH_TEMPLATE_UNCONFIGURED`.

## Validate locally

```bash
npm run prisma:generate -w api
npm run build -w @careerbridge/shared
npm run test:auth -w api
npm run test:email -w api
npm run test:whatsapp -w api
npm run build -w api
npx tsc --noEmit -p apps/web/tsconfig.json
```
