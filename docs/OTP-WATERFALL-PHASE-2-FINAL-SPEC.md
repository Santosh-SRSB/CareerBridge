# CareerBridge OTP Waterfall — Phase 2 Final Implementation Specification

**Workspace:** `C:\Users\ADMIN\Desktop\CareerBridge-OTP-Workspace`  
**Branch:** `feat/otp-channel-waterfall-clean`  
**HEAD (verified):** `ec5d1b356ac99232eb2231f66150e765fbca08da`  
**Working tree before this document:** clean  
**Mode:** Read-only audit + this single new file. No implementation.

**Label legend:** `VERIFIED` · `NOT FOUND` · `RECOMMENDATION` · `NEEDS CONFIRMATION` · `BLOCKED EXTERNALLY`

---

## 0. Pre-flight verification

| Check | Result |
|---|---|
| Workspace path | `C:\Users\ADMIN\Desktop\CareerBridge-OTP-Workspace` — **VERIFIED** |
| Branch | `feat/otp-channel-waterfall-clean` — **VERIFIED** |
| HEAD | `ec5d1b356ac99232eb2231f66150e765fbca08da` — **VERIFIED** |
| Working tree clean (before this file) | Empty `git status --porcelain` — **VERIFIED** |
| Original repo not used | `C:\Users\ADMIN\Desktop\CareerBridge` is on `feat/otp-channel-waterfall` with dirty files — **VERIFIED** (isolated) |

---

## 1. Executive summary

CareerBridge already has a **hybrid OTP model**:

- **Email OTP:** backend generates a 6-digit code, stores SHA-256 `otpHash` on `otp_requests`, sends via Nodemailer SMTP (`EmailService.sendOtp`), verifies with `{ requestId, otp }`.
- **Mobile OTP:** backend creates an `otp_requests` row with `otpHash = null`; the browser uses **Firebase Phone Auth** (`sendFirebaseOtp` / `confirmFirebaseOtp`); the API verifies a Firebase **ID token** and issues CareerBridge JWTs via `issueSession`.
- **WhatsApp:** interview/template Graph API exists; **no authentication OTP sender** — **NOT FOUND**.
- **Daily email send counter:** **NOT FOUND**.
- **Automatic Email → WhatsApp → Firebase waterfall:** **NOT FOUND**.

Password reset is **email-only on the frontend**, server-side hashed OTP, **does not revoke refresh tokens** after success, and **enumerates account existence** via `ACCOUNT_NOT_FOUND`. WhatsApp fallback for reset can be made secure by sending only to the **account’s stored phone** after email-based lookup. **Firebase SMS for reset is not supported today** and must not be bolted on without an explicit, ownership-safe verify path that **never auto-links** Firebase UIDs.

OTP login at `/login/otp` is an **active route** with working API integration but **no inbound link from the main password login UI** — treat as a reachable secondary flow and include it in the waterfall without removing it.

**Recommended implementation shape (RECOMMENDATION):** one logical OTP challenge (`otp_requests` row) that can receive delivery attempts on Email → WhatsApp → Firebase; backend owns channel selection and quota; frontend never chooses the next channel; keep TTL **300s** and verify attempts **5**; add **4 delivery attempts per channel**; IST midnight atomic email reservation with application soft-stop at **450** against a hard daily application budget of **500**.

---

## 2. Verified existing architecture

### 2.1 Core backend

| Concern | Location | Status |
|---|---|---|
| Auth HTTP surface | `apps/api/src/auth/auth.controller.ts` | **VERIFIED** |
| OTP request / verify / reset / session | `apps/api/src/auth/auth.service.ts` — `requestOtp`, `verifyOtp`, `resetPassword`, `resolveIdentity`, `upsertUserAndIssue`, `issueSession` | **VERIFIED** |
| OTP TTL / verify cap | `OTP_TTL_SECONDS = 300`, `MAX_VERIFY_ATTEMPTS = 5` | **VERIFIED** |
| Request rate | ≤ 5 `otp_requests` per phone/email in 15 minutes | **VERIFIED** |
| Nest throttle | OTP routes 200/min; reset 100/min; admin login 40/min | **VERIFIED** |
| Email send | `apps/api/src/auth/email.service.ts` — `sendOtp` | **VERIFIED** |
| Firebase Admin | `apps/api/src/auth/firebase.service.ts` — `verifyIdToken` | **VERIFIED** |
| Hashing | `hashToken` = SHA-256 hex (no HMAC pepper) | **VERIFIED** |
| Prisma models | `User`, `OtpRequest`, `RefreshToken`, `WhatsAppMessage`, `PlatformSetting` in `apps/api/prisma/schema.prisma` | **VERIFIED** |
| Shared contracts | `packages/shared/src/auth.ts` — `OtpChannel` = `MOBILE` \| `EMAIL` only | **VERIFIED** |

### 2.2 WhatsApp / email / IST utilities

| Concern | Location | Status |
|---|---|---|
| Graph send + persist | `WhatsAppService.sendAndPersist`, `graphRequest` | **VERIFIED** |
| Interview templates | `whatsapp.templates.ts` + `sendTemplate(logicalTemplate)` | **VERIFIED** |
| Webhook status | `markDeliveryStatus`; controller signature via `whatsapp-signature.util.ts` | **VERIFIED** |
| Auth OTP template | — | **NOT FOUND** |
| Campaign COPY_CODE / OTP button block util | — | **NOT FOUND** in this tree (do not assume; keep auth path separate anyway) |
| IST day bucket | `packages/shared/src/ai-availability.ts` — `aiUsageDayStart` | **VERIFIED** |
| Email daily counter | — | **NOT FOUND** |

### 2.3 Frontend

| Concern | Location | Status |
|---|---|---|
| API clients | `apps/web/src/lib/api.ts` — `requestOtp`, `verifyOtp`, `resetPassword` | **VERIFIED** |
| Firebase client | `apps/web/src/lib/firebase.ts` — `sendFirebaseOtp`, `confirmFirebaseOtp` | **VERIFIED** |
| OTP session storage | `apps/web/src/lib/otp-flow.ts` | **VERIFIED** |
| Verify UI | `apps/web/src/app/verify-otp/page.tsx` | **VERIFIED** |
| Duplicate legacy tree | `apps/web/lib/*`, `apps/web/components/*` (non-`src`) | **VERIFIED** present; primary app uses `apps/web/src` |

---

## 3. Complete authentication flow inventory (Audit A)

### 3.1 Candidate registration

| Field | Detail |
|---|---|
| Frontend file | `apps/web/src/components/RegistrationForm.tsx` |
| Component/function | `onSubmit` → `requestOtp` then navigate to `/verify-otp` |
| API endpoint | `POST /auth/otp/request` then `POST /auth/otp/verify` |
| Request payload | `channel`, `purpose: 'REGISTER'`, `accountType: 'CANDIDATE'`, `phone`, `email`, `fullName`, location fields, `password`, optional `whatsappOptIn`, `referralCode`, optional `replacesRequestId` |
| Response payload | `{ requestId, expiresIn, devOtp? }` then `AuthSession` |
| OTP generation | Backend for EMAIL; Firebase client for MOBILE (prod) |
| OTP delivery | SMTP or Firebase SMS |
| OTP verification | Backend (`otp` or `idToken`) |
| Session creation | `upsertUserAndIssue` → `issueSession` (candidate) |
| Account lookup | Conflict if phone/email already taken for CANDIDATE |
| Error handling | `ACCOUNT_EXISTS`, validation, Firebase/SMTP errors via `authErrorMessage` |
| Resend behavior | `verify-otp` `resend()` new `requestOtp` **without** `replacesRequestId`; “Change mobile/email” uses `replacesRequestId` |

**VERIFIED** end-to-end.

### 3.2 Employer registration (OTP path)

| Field | Detail |
|---|---|
| Frontend file | `apps/web/src/components/EmployerRegisterForm.tsx` |
| Component/function | submit → `requestOtp` (`accountType: 'EMPLOYER'`) → `/verify-otp` |
| API endpoint | Same OTP endpoints |
| Session creation | On success: `{ registered: true, signInRequired: true }` — **no JWT** |
| Account lookup | Conflict on employer phone/email |
| Resend | Same as candidate; `replacesRequestId` on change-contact |

**VERIFIED.**

### 3.3 Employer register without OTP (legacy/alternate API)

| Field | Detail |
|---|---|
| Backend | `POST /auth/employer/register` → `AuthService.registerEmployer` |
| Behavior | Creates user + employer + **issues session immediately** (`externalAuthId: employer_{uuid}`) |
| Frontend OTP forms | Do **not** call this for the main OTP register UX |

**VERIFIED** backend exists; treat as out of waterfall scope unless product says otherwise — **NEEDS CONFIRMATION** whether UI still uses it.

### 3.4 Password login

| Field | Detail |
|---|---|
| Frontend file | `apps/web/src/components/PasswordLoginForm.tsx` (+ login page) |
| API endpoint | `POST /auth/login` — `PasswordLoginDto`: `identifier`, `password`, `accountType` |
| OTP | None |
| Session | `loginWithPassword` → `issueSession` |
| Forgot link | `/login/forgot?role=…` — **VERIFIED** |
| OTP login link | **NOT FOUND** from this form |

### 3.5 OTP login

| Field | Detail |
|---|---|
| Frontend file | `apps/web/src/app/login/otp/page.tsx` + `PhoneAuthForm` |
| Component/function | `PhoneAuthForm` `onSubmit` purpose `LOGIN` |
| API | `POST /auth/otp/request` + `/verify-otp` → `POST /auth/otp/verify` |
| Channels | User toggles MOBILE \| EMAIL |
| Session | `issueSession` via `upsertUserAndIssue` purpose `LOGIN` |
| Employer behavior | LOGIN returns session (not `signInRequired`) |
| UI reachability | Direct URL only; no main-login CTA — **VERIFIED** orphan navigation |

### 3.6 Password reset / forgot password

| Field | Detail |
|---|---|
| Frontend file | `apps/web/src/app/login/forgot/page.tsx` |
| Functions | `sendCode`, `onReset`, `submitPasswordReset` (`apps/web/src/lib/password-reset.ts`) |
| Request API | `POST /auth/otp/request` with `purpose: 'RESET_PASSWORD'`, `channel: 'EMAIL'` only |
| Reset API | `POST /auth/password/reset` — `{ requestId, otp, accountType, password }` |
| OTP generation | Backend |
| OTP delivery | Email SMTP only today |
| Verification | Backend hash compare in `resetPassword` (not `verifyOtp`) |
| Session | **None** issued; redirect `/login?role=…&reset=1` |
| Account lookup | Email + role → load user; `phone` copied from existing user onto `OtpRequest` |
| Resend | “Send a new code” → new `requestOtp`; prior row **not** expired — **VERIFIED** |

### 3.7 OTP resend (verify page)

| Field | Detail |
|---|---|
| Frontend | `verify-otp/page.tsx` → `resend()` |
| Backend | New `otp_requests` row; invalidates prior only if REGISTER + `replacesRequestId` |
| Firebase | Re-calls `sendFirebaseOtp` for MOBILE |

### 3.8 OTP verification (register / login)

| Field | Detail |
|---|---|
| Frontend | `verify-otp/page.tsx` → `onSubmit` |
| API | `POST /auth/otp/verify` |
| Email/dev | `{ requestId, otp }` |
| Mobile prod | `{ requestId, idToken }` after `confirmFirebaseOtp` |
| Blocks | `RESET_PASSWORD` purpose rejected on this endpoint — **VERIFIED** |

### 3.9 Admin / staff authentication

| Field | Detail |
|---|---|
| API | `POST /auth/admin/login` — email/password only |
| OTP | **NOT FOUND** |
| Guard | Staff emails blocked from public OTP request (`Staff accounts use the admin portal…`) |

### 3.10 Mobile verification / account recovery beyond forgot

| Flow | Status |
|---|---|
| Standalone “verify phone after login” OTP | **NOT FOUND** in auth module |
| Recovery other than forgot-password | **NOT FOUND** |

---

## 4. Password-reset security analysis (Audit B)

### 4.1 How the account is identified today

**VERIFIED** (`AuthService.requestOtp` for `LOGIN` \| `RESET_PASSWORD`):

1. Require `accountType` CANDIDATE \| EMPLOYER → `userTypesForAccount`.
2. If `channel === 'EMAIL'`, find user by email (case-insensitive) + role types.
3. If `channel === 'MOBILE'`, find by phone + role types.
4. If missing → `ACCOUNT_NOT_FOUND` (**enumeration leak**).
5. On hit → set `phone = existing.phone` on the new `OtpRequest` (even for email channel).

Frontend forgot flow only sends **email** — **VERIFIED**. Backend would accept MOBILE reset if called — **VERIFIED** capability, unused by FE.

### 4.2 Phone verification flag

**NOT FOUND** on `User`. There is no `phoneVerified` / `emailVerified` column. Phone on `users.phone` is treated as the account phone. Candidate `whatsappOptIn` / `whatsappNumber` are consent fields, **not** auth ownership proof.

### 4.3 Role determination

**VERIFIED:** client-supplied `accountType` scopes lookup to candidate vs employer user types. Wrong role → `ACCOUNT_NOT_FOUND`.

### 4.4 OTP generation and association

**VERIFIED:**

- Backend generates OTP for EMAIL (and for MOBILE only in `AUTH_DEV_OTP`).
- Stored as `otpHash` SHA-256; plaintext never persisted.
- `payloadJson` for reset is only `{ accountType }`.
- Row holds `email`, `phone` (from account), `purpose: RESET_PASSWORD`.

### 4.5 Password change authorization

**VERIFIED** (`resetPassword`):

1. Load request; must be `RESET_PASSWORD`, unexpired, unused, under attempt cap.
2. Increment `attemptCount`.
3. Compare `hashToken(otp)` to `otpHash` only — **no Firebase `idToken` path**.
4. Find ACTIVE user by role + (email if present else phone).
5. Update `passwordHash`.
6. Mark `verifiedAt`.
7. Return `{ message: 'Password updated. You can sign in now.' }`.

### 4.6 Refresh token revocation

**NOT FOUND** in `resetPassword`. Existing refresh tokens remain valid until natural expiry or logout.

**RECOMMENDATION:** After successful reset, `refreshToken.updateMany({ userId, revokedAt: null }, { revokedAt: now })` inside the same transaction as the password update. Document as intentional security hardening; add regression tests. Do not change JWT access-token TTL as part of waterfall unless approved.

### 4.7 Account enumeration

**VERIFIED:** `requestOtp` for reset returns distinct `ACCOUNT_NOT_FOUND` messages. Successful path returns normal `requestId`.

**RECOMMENDATION (product/security trade-off):** Prefer generic “If an account exists, a code was sent” responses for reset **request** only, while still applying rate limits. Changing this is a product decision — **NEEDS CONFIRMATION**. Do not silently skip rate limits.

### 4.8 Ownership rules per channel (required for waterfall)

| Channel | Ownership proof | Allowed destination | Must not |
|---|---|---|---|
| Email | Code delivered to account email; hash verify | `user.email` from lookup | Send to attacker-supplied alternate email |
| WhatsApp | Code delivered to account phone via AUTH template; same hash verify | `user.phone` already on `OtpRequest` after lookup | Accept a phone from the reset form that is not the account’s |
| Firebase SMS | Firebase ID token phone must match `OtpRequest.phone` / `user.phone` | Same stored phone | Update `externalAuthId` to Firebase UID; create/merge accounts; accept idToken without prior challenge |

**VERIFIED today:** Email path matches table. WhatsApp/Firebase reset — **NOT FOUND**.

### 4.9 Firebase SMS for password reset — security verdict

**Cannot be implemented securely by “just calling” existing `verifyOtp` / `upsertUserAndIssue`.**

Reasons (**VERIFIED** from code):

1. `verifyOtp` **rejects** `RESET_PASSWORD` purposes.
2. `resetPassword` accepts **only** `otp` string, not `idToken`.
3. `resolveIdentity` mobile path builds `firebaseUid: ${decoded.uid}_${role}` and `upsertUserAndIssue` may touch `externalAuthId` for `dev_` prefixes — wrong surface for password reset.
4. Auto-linking risk: a Firebase-authenticated phone must not attach a different user’s Firebase identity to an email-identified account.

**RECOMMENDATION — required backend changes for secure Firebase reset fallback:**

1. Extend `ResetPasswordDto` (or parallel field) with optional `idToken` **mutually exclusive** with `otp` depending on active delivery channel.
2. In `resetPassword` only:
   - If channel/delivery mode is Firebase: `firebase.verifyIdToken(idToken)`, normalize phones, require match to `request.phone` (account phone).
   - On success: update password + mark verified; **do not** call `upsertUserAndIssue`; **do not** change `externalAuthId`.
3. Frontend may call `sendFirebaseOtp(accountPhone)` **only** when backend response says `deliveryChannel: 'FIREBASE'` and returns a **masked** phone already bound to the challenge — never a user-typed phone on the forgot form.
4. Prefer keeping the same `requestId` across waterfall steps so the phone binding is server-authoritative.

If product rejects Firebase for reset, stop waterfall at WhatsApp for `RESET_PASSWORD` — **NEEDS CONFIRMATION**.

### 4.10 Frontend readiness for multi-channel reset

**VERIFIED gaps:**c

- Forgot UI assumes email OTP copy and `{ requestId, otp }` only.
- No Firebase confirm path on forgot page.
- No handling of backend-directed channel switching.

**RECOMMENDATION:** Teach forgot UI to consume the shared delivery contract (§10); for Firebase, show masked phone and OTP boxes that call `confirmFirebaseOtp` then submit `idToken` to reset endpoint.

---

## 5. OTP-login findings (Audit C)

| Question | Finding | Label |
|---|---|---|
| References to `/login/otp` | Page self-navigation; **no** PasswordLoginForm / AuthScreen CTA found | **VERIFIED** |
| Reachable via UI? | Only by direct URL or bookmark | **VERIFIED** |
| Active / legacy / unused? | **Active code path** (compiles, uses live APIs); **orphaned navigation** | **VERIFIED** |
| Role determination | `RoleToggle` / query `role` → `accountType` on `requestOtp` | **VERIFIED** |
| Identity resolution | Same `resolveIdentity` + `upsertUserAndIssue` as register/login OTP | **VERIFIED** |
| Multiple identity records | Unique per `(email,userType)` and `(phone,userType)`; same person may have candidate + employer rows | **VERIFIED** |
| Uses `issueSession`? | Yes on successful LOGIN verify | **VERIFIED** |
| Employer `signInRequired`? | Only REGISTER employer; LOGIN employer gets session | **VERIFIED** |
| Separate rate limits? | Same OTP counters + Nest 200/min | **VERIFIED** |

**RECOMMENDATION:** Include OTP login in the waterfall (same `requestOtp` orchestrator). Do **not** remove or disable `/login/otp`. Optionally add a discreet “Sign in with OTP” link later as a separate UX task — **NEEDS CONFIRMATION**.

---

## 6. Resend, expiration, and concurrent OTP design (Audit D)

### 6.1 Current lifecycle facts

| Behavior | Fact | Label |
|---|---|---|
| New request invalidates previous? | Only REGISTER + `replacesRequestId` (sets `expiresAt = now`) | **VERIFIED** |
| Resend reuses requestId? | No — creates new UUID | **VERIFIED** |
| Old OTPs remain valid? | Yes until TTL/attempts/verified (LOGIN/RESET resend; REGISTER resend without replace) | **VERIFIED** |
| Concurrent requests | Multiple open rows possible; 15‑min count ≥ 5 blocks | **VERIFIED** |
| Verify vs resend race | Client may verify stale `requestId` if UI not updated; server accepts any unexpired row | **VERIFIED** |
| FE stale IDs | `otp-flow` / forgot `requestId` state updated on success; race window exists | **VERIFIED** |
| Email vs Firebase shared lifecycle | Same `otp_requests` id; different verify material (`otp` vs `idToken`) | **VERIFIED** |
| Delivery vs verify attempts | Only `attemptCount` (verify). No delivery-attempt storage | **VERIFIED** / **NOT FOUND** |

### 6.2 Recommended race-safe policy (RECOMMENDATION)

Keep:

- TTL **300 seconds** from challenge creation (or from last successful delivery — **NEEDS CONFIRMATION**; default: from challenge creation to match today).
- Incorrect verification limit **5** per challenge (`attemptCount`).
- Max **4 delivery attempts per channel per challenge**.

Resend / replace:

1. **Single logical challenge** = one `otp_requests` row (or one parent challenge id).
2. **Resend** either:
   - **Option A (preferred):** rotate code (new hash), reset verify `attemptCount` **or** keep attempts — **NEEDS CONFIRMATION**; expire previous code by replacing `otpHash`; keep same `requestId` for FE stability; append delivery attempt rows; **or**
   - **Option B:** create new row and **atomically expire** all prior unverified rows for same `(purpose, accountType, email/phone)` in one transaction (extend `replacesRequestId` to LOGIN/RESET/all).
3. Successful verify/reset sets `verifiedAt` and must reject reuse (**already VERIFIED**).
4. Waterfall **within one challenge:** delivery subsystem tries Email (≤4) → WhatsApp (≤4) → signals Firebase (≤4 client sends). Verification record stays the same row; only `activeDeliveryChannel` / attempt log changes.
5. Idempotency key: `(challengeId, channel, attemptNo)` unique so retries do not double-send.

**Atomic resend sketch:** transaction: lock challenge → mark superseded codes → write new hash/expiry → insert delivery attempt → commit → send provider (after commit) with attempt id; on provider hard-fail, mark attempt FAILED and allow next channel without creating a second challenge.

---

## 7. Account identity and role mapping (Audit E)

### 7.1 Schema facts

**VERIFIED** (`User`):

- `externalAuthId` **unique**
- `@@unique([email, userType])`, `@@unique([phone, userType])`
- Optional `email`, required `phone`, optional `passwordHash`
- Relations: `Candidate?`, `Employer?`, `RefreshToken[]`

### 7.2 Role-specific identity mapping

| Scenario | `userType` | Typical `externalAuthId` | Lookup keys |
|---|---|---|---|
| Candidate email OTP register/login | `CANDIDATE` | `email_CANDIDATE_{email}` | email + phone on user |
| Candidate Firebase mobile | `CANDIDATE` | `{firebaseUid}_CANDIDATE` | phone |
| Candidate local DEV mobile | `CANDIDATE` | `otp_CANDIDATE_{phone}` | phone |
| Employer email OTP | `EMPLOYER_ADMIN` | `email_EMPLOYER_{email}` | email + phone |
| Employer Firebase mobile | `EMPLOYER_ADMIN` | `{firebaseUid}_EMPLOYER` | phone |
| Employer direct register API | `EMPLOYER_ADMIN` | `employer_{uuid}` | email + phone |
| Employer recruiter | `EMPLOYER_RECRUITER` | (same family under employer types) | included in employer login types |
| Platform staff | `SUPER_ADMIN` / `PLATFORM_*` | via `Admin` model | blocked from public OTP |

**VERIFIED** patterns in `resolveIdentity` / `registerEmployer`.

### 7.3 Risks

| Risk | Notes | Label |
|---|---|---|
| Email-only identity with phone placeholder | Users always have `phone` column; email OTP still stores account phone | **VERIFIED** |
| Firebase phone accounts without email | Allowed; reset FE currently email-only → may be unreachable via forgot | **VERIFIED** / **NEEDS CONFIRMATION** product |
| Email on account A, phone on account B (same role) | Uniques prevent same email+role or phone+role duplicates; cross-field split across two users possible if data entered differently over time | **NEEDS CONFIRMATION** (data audit) |
| Same email/phone across roles | Allowed by design | **VERIFIED** |
| Employer `signInRequired` | REGISTER only | **VERIFIED** |
| Password reset with multiple identity records | Lookup is role-scoped single findFirst; no merge | **VERIFIED** |
| LOGIN updates `externalAuthId` only if starts with `dev_` | Limited rewrite | **VERIFIED** |

### 7.4 Safe account-linking policy (RECOMMENDATION)

1. **Never** auto-merge candidate ↔ employer.
2. **Never** rewrite `externalAuthId` to a Firebase UID during password reset.
3. **Never** attach email identity to a phone-only user without completing ownership proof on **both** factors in an explicit linking product flow (out of waterfall scope).
4. Waterfall may only deliver OTP to identifiers **already bound** to the looked-up account (register: user-supplied pair under uniqueness checks; login/reset: stored fields only).

---

## 8. WhatsApp integration design (Audit F)

### 8.1 What exists

| Piece | Path | Reuse? |
|---|---|---|
| `graphRequest` / `graphPost` | `whatsapp.service.ts` (private) | **RECOMMENDATION:** extract shared low-level client or add public `sendRawTemplate` used by auth only |
| `sendAndPersist` | private; writes `WhatsAppMessage` | Safe for transport + status; use distinct `messageType` e.g. `auth_otp` |
| `sendTemplate` | Requires `WhatsAppTemplateName` interview enum | **Do not** overload for auth |
| Interview helpers | invitation, reminders, reschedule | **Forbidden** for auth OTP |
| Webhook | `whatsapp.controller.ts` + `markDeliveryStatus` | Correlate via `whatsappMessageId` |
| Signature | `validateWhatsAppSignature` | Keep as-is |
| `payloadForStorage` | Redacts `flow_token` only | **RECOMMENDATION:** also redact AUTH body/button OTP parameters |

**AUTHENTICATION login OTP sender:** **NOT FOUND**.

### 8.2 Dedicated authentication send (RECOMMENDATION)

1. New method e.g. `WhatsAppService.sendAuthenticationOtp({ to, otp, challengeId, attemptId })` **or** a small `AuthWhatsAppOtpSender` that only calls Graph + persist.
2. Template name from `WHATSAPP_TEMPLATE_AUTH_OTP` (Meta category **AUTHENTICATION**).
3. Language from `WHATSAPP_TEMPLATE_AUTH_LANGUAGE` or reuse `WHATSAPP_TEMPLATE_LANGUAGE`.
4. Populate OTP per Meta AUTHENTICATION template rules (typically body text parameter and/or button `url`/`copy_code` component — **exact shape BLOCKED EXTERNALLY** until template JSON is known).
5. Persist `WhatsAppMessage` with `messageType: 'auth_otp'`, `templateName`, `whatsappMessageId`; store `wamid` on OTP delivery-attempt row.
6. Webhook: existing `markDeliveryStatus` updates message row; auth layer reads status by wamid / attempt id to decide retry vs fallback.
7. Status handling: `sent` / `delivered` / `read` = success path; `failed` = count delivery attempt failure; unknown = wait timeout then fail-soft to next attempt/channel (**NEEDS CONFIRMATION** timeout values).
8. **Never** enqueue auth OTP through campaign/interview workers or Cloud Tasks campaign queues.

### 8.3 Template prerequisite

| Item | Status |
|---|---|
| Env name `WHATSAPP_TEMPLATE_AUTH_OTP` | **RECOMMENDATION** |
| Category AUTHENTICATION | Required by Meta |
| Approval on WABA | **BLOCKED EXTERNALLY** |
| Do not assume approved | **VERIFIED** policy |

---

## 9. Email quota and atomic persistence design (Audit G)

### 9.1 Agreed policy (from Phase 2 brief)

| Rule | Value |
|---|---|
| Application-level daily max | **500** email OTP send reservations |
| Soft stop (skip email, go WhatsApp) | **≥ 450** |
| Reset | Midnight **IST** |
| Scope | All auth OTP email sends (REGISTER / LOGIN / RESET) |
| Storage | Persistent, centralized, atomic, concurrency-safe |
| Not in-memory | Required |

### 9.2 Existing patterns

| Pattern | Location | Fit |
|---|---|---|
| IST midnight | `aiUsageDayStart` | **RECOMMENDATION:** reuse or share helper (e.g. `istDayStart`) |
| `PlatformSetting` key/value | Used for AI/config | Poor for high-contention counters |
| Atomic SQL example | `jobs` view_count `UPDATE … WHERE` | Good precedent |
| Email counter table | — | **NOT FOUND** |

### 9.3 Recommended schema (RECOMMENDATION — do not implement yet)

```prisma
model OtpEmailDailyCounter {
  dayIst          DateTime @id @map("day_ist") // IST midnight instant (UTC stored)
  reservedCount   Int      @default(0) @map("reserved_count")
  confirmedCount  Int      @default(0) @map("confirmed_count")
  updatedAt       DateTime @updatedAt @map("updated_at")
  @@map("otp_email_daily_counters")
}

model OtpDeliveryAttempt {
  id                 String   @id @default(uuid())
  otpRequestId       String   @map("otp_request_id")
  channel            String   // EMAIL | WHATSAPP | FIREBASE
  attemptNo          Int      @map("attempt_no")
  status             String   // RESERVED | SENT | FAILED | TIMED_OUT | SKIPPED
  providerMessageId  String?  @map("provider_message_id")
  errorCode          String?  @map("error_code")
  idempotencyKey     String   @unique @map("idempotency_key")
  createdAt          DateTime @default(now()) @map("created_at")
  @@unique([otpRequestId, channel, attemptNo])
  @@index([otpRequestId])
  @@map("otp_delivery_attempts")
}
```

Also extend `OtpRequest` with optional `activeDeliveryChannel`, `deliveryState` — **RECOMMENDATION**.

### 9.4 Atomic reservation SQL (RECOMMENDATION)

Before SMTP:

```sql
INSERT INTO otp_email_daily_counters (day_ist, reserved_count, confirmed_count)
VALUES ($day, 1, 0)
ON CONFLICT (day_ist) DO UPDATE
SET reserved_count = otp_email_daily_counters.reserved_count + 1
WHERE otp_email_daily_counters.reserved_count < 450
RETURNING reserved_count;
```

- **0 rows returned** → email skipped (at/over 450); proceed WhatsApp.
- Hard ceiling **500**: use `< 500` for absolute refuse-of-email if a separate admin path exists; product soft-stop remains 450 for waterfall skip.
- Concurrent requests cannot both pass 449→450 without serialization — **RETURNING** ensures at most one winner per increment under row lock.

### 9.5 Reserved vs confirmed; SMTP timeout

| Event | Counter action |
|---|---|
| Reservation acquired | `reservedCount++` |
| SMTP success | `confirmedCount++`; attempt SENT |
| SMTP hard fail before send | **RECOMMENDATION:** decrement reserved **or** leave reserved (fail-closed toward quota) — prefer **leave reserved** to avoid bypass under attack; document burn |
| SMTP timeout / ambiguous | Treat as **reserved + unknown**; do **not** auto-retry unbounded; mark TIMED_OUT; next delivery attempt may same channel or fallback per policy |

**Important:** This counter **cannot** see email sent by other systems using the same mailbox — **VERIFIED** limitation; confirm SMTP provider quota separately (**NEEDS CONFIRMATION** / **BLOCKED EXTERNALLY** for pricing).

---

## 10. Frontend / API contract (Audit H)

### 10.1 Principle

**Backend owns waterfall.** Frontend must not pick Email vs WhatsApp vs Firebase except to execute Firebase when instructed.

### 10.2 Proposed `RequestOtpResult` extension (RECOMMENDATION)

```ts
type OtpDeliveryChannel = 'EMAIL' | 'WHATSAPP' | 'FIREBASE';
type OtpDeliveryStatus =
  | 'INITIATED'      // provider accepted / mail handed off
  | 'PENDING'        // waiting on provider
  | 'FAILED'         // this channel exhausted or hard-failed
  | 'FALLBACK';      // client must start Firebase

type RequestOtpResult = {
  requestId: string;
  expiresIn: number;
  deliveryChannel: OtpDeliveryChannel;
  deliveryStatus: OtpDeliveryStatus;
  deliveryAttempt: number;          // 1..4 within channel
  maskedDestination?: string;       // email or phone mask
  firebaseRequired?: boolean;       // true iff client must call sendFirebaseOtp
  // existing:
  devOtp?: string;                  // local only
};
```

Error codes (existing + usage):

| Code | Meaning |
|---|---|
| `OTP_EXPIRED` | Challenge expired |
| `TOO_MANY_ATTEMPTS` | Verify or request rate | 
| `INVALID_OTP` | Bad code / token |
| `ACCOUNT_NOT_FOUND` / `ACCOUNT_EXISTS` | As today |
| `INTERNAL_ERROR` | Provider/config |

**NEEDS CONFIRMATION:** whether to add `OTP_DELIVERY_FAILED` when all channels fail.

### 10.3 UI behavior (RECOMMENDATION)

1. Show channel-specific copy from `deliveryChannel` + `maskedDestination`.
2. Resend calls `requestOtp` again (or dedicated resend) and **replaces** local `requestId` from response.
3. Call `sendFirebaseOtp` **only if** `firebaseRequired === true` (or `deliveryChannel === 'FIREBASE'`).
4. Preserve loading, validation, role switch, employer `signInRequired` handling (`post-otp-auth.ts`).
5. Forgot-password: support `otp` verify for EMAIL/WHATSAPP; `idToken` for FIREBASE per §4.

### 10.4 Shared types location

Update `packages/shared/src/auth.ts` + web `api.ts` — **RECOMMENDATION**.

---

## 11. Feature flags and configuration (Audit I)

### 11.1 Recommended env vars (names only — never commit values)

| Name | Purpose | Storage |
|---|---|---|
| `AUTH_OTP_WATERFALL_ENABLED` | Master flag | Ordinary env |
| `AUTH_EMAIL_DAILY_LIMIT` | Hard application max (default 500) | Ordinary env |
| `AUTH_EMAIL_DAILY_SOFT_STOP` | Skip email at ≥ N (default 450) | Ordinary env |
| `AUTH_OTP_DELIVERY_ATTEMPTS_PER_CHANNEL` | Default 4 | Ordinary env |
| `AUTH_OTP_PROVIDER_TIMEOUT_MS` | SMTP/WA timeout | Ordinary env |
| `AUTH_OTP_RETRY_DELAY_MS` | Delay between delivery attempts | Ordinary env |
| `WHATSAPP_TEMPLATE_AUTH_OTP` | Meta template name | Ordinary env |
| `WHATSAPP_TEMPLATE_AUTH_LANGUAGE` | e.g. `en` | Ordinary env |
| `AUTH_OTP_HMAC_PEPPER` | Optional upgrade from bare SHA-256 | **Secret Manager** |
| Existing `SMTP_*`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_APP_SECRET`, `FIREBASE_*`, `JWT_*` | Unchanged roles | Secrets as today |

**RECOMMENDATION:** Tokens/passwords/private keys remain Secret Manager; template names and numeric limits are plain env.

### 11.2 Conventions observed

`.env.example` already documents SMTP, Firebase, WhatsApp, `AUTH_DEV_OTP` — **VERIFIED**. Extend similarly without printing secrets.

---

## 12. Database changes proposed (summary)

| Change | Type | Label |
|---|---|---|
| `otp_email_daily_counters` | New table | **RECOMMENDATION** |
| `otp_delivery_attempts` | New table | **RECOMMENDATION** |
| `OtpRequest` delivery metadata columns | Alter | **RECOMMENDATION** |
| `OtpChannel` enum + `WHATSAPP`? | Optional; may keep channel EMAIL/MOBILE and store delivery separately | **NEEDS CONFIRMATION** |
| Refresh-token revoke on reset | Behavior + tests; no schema | **RECOMMENDATION** |

**Do not migrate in Phase 2.**

---

## 13. Test and CI strategy (Audit J)

### 13.1 Existing CI

**VERIFIED** `.github/workflows/ci.yml`:

- API suites include `test:auth`, `test:email`, `test:whatsapp`, `test:whatsapp-flow`, …
- `apps/api/package.json`: `test:auth` → `jwt-secrets.unit.test.ts`, `auth.service.unit.test.ts`
- Web: discover `apps/web/src/**/*.unit.test.ts`
- Shared package tests include `ai-availability.test.ts` (IST helper)

### 13.2 Test matrix (all providers mocked)

| Case | Layer |
|---|---|
| Email success | auth unit |
| 4 email delivery failures → WhatsApp | auth unit |
| WhatsApp success | auth + whatsapp unit |
| 4 WhatsApp failures → Firebase signal | auth unit |
| Firebase SMS fallback client+API | auth + web unit |
| Quota 449 / 450 / 499 | counter unit + concurrency |
| Concurrent reservations | parallel async tests / raw SQL mock |
| SMTP timeout ambiguous | auth unit |
| WhatsApp timeout + idempotency | auth unit |
| Firebase rate-limit errors surfaced | web auth-errors |
| Password reset per channel | auth unit (extend forgot suite) |
| Invalid / expired OTP | existing + keep |
| 5 incorrect verifies | existing pattern |
| Resend invalidates prior | auth unit (LOGIN/RESET too) |
| Concurrent resend + verify | auth unit |
| Candidate / employer register | existing |
| OTP login | auth + optional web |
| Password login regression | existing |
| No auto-link on Firebase reset | auth unit |
| Employer `signInRequired` | existing |
| Webhook signature | existing whatsapp lifecycle |
| OTP/credential redaction in logs | email + whatsapp unit |
| Interview/campaign WhatsApp regression | existing `test:whatsapp*` |

### 13.3 Files to update later (implementation phase)

- `apps/api/src/auth/auth.service.unit.test.ts`
- New: quota / delivery-attempt unit tests
- `apps/web/src/lib/auth-errors.unit.test.ts`, `password-reset.unit.test.ts`, possibly verify-otp helpers
- `packages/shared` auth type tests if added
- CI: likely still covered by `test:auth` / web unit discovery if new files match patterns

---

## 14. External prerequisites

| Prerequisite | Status |
|---|---|
| Meta AUTHENTICATION template approved (`WHATSAPP_TEMPLATE_AUTH_OTP`) | **BLOCKED EXTERNALLY** |
| Template language + component schema (body/button) documented | **BLOCKED EXTERNALLY** |
| SMTP provider daily capacity ≥ application 500 + non-OTP mail | **NEEDS CONFIRMATION** |
| WhatsApp authentication conversation pricing (India) | **NEEDS CONFIRMATION** — no rate card in repo |
| Firebase SMS quota / region policy | **NEEDS CONFIRMATION** |
| Product: Firebase allowed for RESET_PASSWORD? | **NEEDS CONFIRMATION** |
| Product: generic reset responses (anti-enumeration)? | **NEEDS CONFIRMATION** |
| Product: revoke all refresh tokens on reset? | **NEEDS CONFIRMATION** (recommended yes) |
| Product: TTL restart on resend vs fixed from first create | **NEEDS CONFIRMATION** |
| Graph API version for AUTH templates vs `v21.0` default | **NEEDS CONFIRMATION** |

Do **not** assume provider quotas or prices without evidence.

---

## 15. Implementation phases and dependencies

| Phase | Scope | Depends on |
|---|---|---|
| **P0 — Spec approval** | Resolve §17 decisions | This document |
| **P1 — Schema** | Counters + delivery attempts + OtpRequest metadata | P0 |
| **P2 — Email + quota gate** | Atomic reserve; soft-stop 450; wire REGISTER/LOGIN/RESET | P1 |
| **P3 — WhatsApp AUTH sender** | Dedicated sender; webhook correlation; no campaign reuse | P1 + template approval |
| **P4 — Firebase fallback signaling** | API contract + FE; preserve Phone Auth verify; secure reset idToken path if approved | P2–P3 |
| **P5 — Resend atomicity + token revoke** | Replace-on-resend all purposes; revoke refresh on reset | P2 |
| **P6 — FE contract rollout** | verify-otp, forgot, PhoneAuthForm, Registration* | P4 |
| **P7 — Tests + CI** | Matrix above | P2–P6 |
| **P8 — Flagged DEV → PROD** | `AUTH_OTP_WATERFALL_ENABLED` | External prereqs |

**Dependency:** P3 blocked on Meta template. P4 reset-Firebase blocked on §17 decision.

---

## 16. Risks and mitigations

| Risk | Mitigation |
|---|---|
| Quota race exceeding 450 | Atomic `UPDATE … WHERE reserved_count < 450 RETURNING` |
| Double email/WA send | Idempotency unique key per attempt |
| SMTP success after client timeout | Prefer fail-closed reservation; support manual metrics |
| OTP in logs / DB payload | Never log plaintext; redact WA AUTH params |
| Account linking via Firebase reset | Dedicated reset verify; no `upsertUserAndIssue` |
| Stale OTP after resend | Expire/replace prior challenges for all purposes |
| Enumeration | Optional generic reset responses |
| Orphan OTP login divergence | Same orchestrator as other OTP purposes |
| Campaign contamination | Separate messageType + sender; no campaign APIs |
| Refresh tokens survive password reset | Revoke on success |
| Dual web trees (`src` vs non-`src`) | Change `apps/web/src` only unless build still compiles legacy copies — **NEEDS CONFIRMATION** |

---

## 17. Unresolved decisions requiring explicit approval

1. **RESET_PASSWORD + Firebase SMS:** allow secure idToken path (§4.9) or stop waterfall at WhatsApp?
2. **Anti-enumeration** for reset `requestOtp` responses?
3. **Revoke all refresh tokens** on successful password reset? (**RECOMMENDATION:** yes)
4. **Resend model:** same `requestId` with rotated hash (A) vs new id + expire-all (B)?
5. **TTL:** fixed from first challenge create vs refresh on each resend/delivery?
6. **Verify `attemptCount` on resend:** reset to 0 or preserve?
7. **Whether soft-stop 450 and hard 500 both apply only to OTP email** (exclude interview SMTP)?
8. **Include OTP login link** in main login UX or leave orphan route?
9. **`OtpChannel` enum** extension vs separate delivery-channel field?
10. **Exact Meta AUTH template parameter layout** once approved.
11. **Timeouts:** SMTP / WhatsApp / wait-for-webhook before counting failure.
12. **Whether `POST /auth/employer/register` (non-OTP) remains supported.**

---

## 18. Confirmed facts vs recommendations (quick index)

### Confirmed facts (VERIFIED)

- Hybrid Email hash OTP + Firebase mobile ID-token OTP + JWT `issueSession`.
- Reset is email OTP → `resetPassword`; no token revoke; enumeration via `ACCOUNT_NOT_FOUND`.
- `replacesRequestId` only for REGISTER; resend otherwise leaves old OTPs valid.
- WhatsApp stack is interview-oriented; no auth OTP.
- No email daily counter.
- `/login/otp` works but is not linked from password login.
- IST helper `aiUsageDayStart` exists.
- CI runs `test:auth`, email, whatsapp suites, web `*.unit.test.ts`.

### Recommendations (not yet implemented)

- Waterfall orchestrator with 4 delivery attempts/channel; soft-stop 450 / max 500; IST atomic counter table.
- Dedicated WhatsApp AUTHENTICATION sender; delivery-attempt persistence; FE contract with `firebaseRequired`.
- Secure reset ownership rules; optional Firebase reset without linking; refresh revoke.
- Atomic resend/replace for all purposes.

### Not found / blocked

- Auth WhatsApp template in code; daily counter; waterfall; campaign OTP util in this tree; phoneVerified flag.
- Meta template approval and pricing — **BLOCKED EXTERNALLY** / **NEEDS CONFIRMATION**.

---

## 19. STOP

This document is the only intended working-tree addition for Phase 2.

**Do not implement the waterfall until explicit approval of this specification and the decisions in §17.**

---

*End of Phase 2 Final Spec.*
