# WhatsApp bulk campaigns ("Send")

Admin and Super Admin module for sending the Meta-approved marketing template
`careerbridge_multiple_opportunities` to an uploaded recipient list, and tracking delivery.
It reuses the existing WhatsApp integration (`WhatsAppService`, the webhook, Cloud Tasks, `AuditLog`,
`PlatformSetting`). No new service, queue, webhook or paid GCP resource is introduced.

## Access

| Role | Sidebar "Send" | Capabilities |
| --- | --- | --- |
| `SUPER_ADMIN` | yes | Everything: all admins' campaigns, template sync/activation, messaging settings, operations, opt-out list. |
| `PLATFORM_ADMIN` (Admin) | yes | Upload, configure, confirm, pause/resume/cancel and report on **their own** campaigns. |
| `PLATFORM_OPERATOR` | no | No access (route redirects; API returns 403). |

UI routes: `/adminsrsb/send` (overview, upload, history, Super Admin tools) and
`/adminsrsb/send/<campaignId>` (wizard while a draft, live progress and recipient report afterwards).
API prefix: `/api/v1/admin/whatsapp-campaigns`. Every route sits behind the global JWT guard and `RolesGuard`.

## Template state

The migration seeds the template as **Pending Review, inactive**. A pending, rejected, paused, disabled
or inactive template can be selected to prepare a draft but is never executable: the check runs again at
confirmation and again inside the worker before each send.

* **With `WHATSAPP_BUSINESS_ACCOUNT_ID` set:** approval is read from Meta ("Check status with Meta" /
  `POST templates/:id/sync`); the status can not be typed in by hand and is re-read live at send time
  (fail closed if Meta cannot be reached).
* **Without it:** a Super Admin records the status and the approved body text after confirming it in Meta
  Business Manager (explicit confirmation, audited), then activates.
* Activation (`POST templates/:id/activate`) is refused unless the template is Approved. Any change to
  what the template sends deactivates it again.

### After Meta approves the template

1. Super Admin → Send → Super Admin tools → Templates → **Check status with Meta** (or record it manually).
2. Confirm the synced body text and variable count match what was submitted.
3. **Activate template**. No deployment is needed.

## Deployment

1. **Migration** (additive only; new tables): `apps/api/prisma/migrations/20261208130000_whatsapp_campaigns`.
   Apply with the normal pipeline (`prisma migrate deploy`). Rollback SQL is in the migration header.
   Before the migration exists, the webhook keeps working (a missing-table error is logged and skipped).
2. **Environment** (see `.env.example`, "WhatsApp bulk campaigns"). All have defaults. Existing WhatsApp
   settings are reused: `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_BUSINESS_ACCOUNT_ID`,
   `WHATSAPP_APP_SECRET`/signature settings, `WHATSAPP_TASK_SECRET`, `WHATSAPP_WORKER_URL`,
   `CLOUD_TASKS_WHATSAPP_QUEUE`. Credentials stay on the server; nothing is returned to the browser.
3. **Worker:** campaign dispatch uses the existing queue and `POST /whatsapp/tasks/run` with task types
   `campaign_dispatch` and `campaign_recover`. A crash-recovery sweeper also runs in-process every
   `WHATSAPP_CAMPAIGN_RECOVERY_INTERVAL_MS`, but on Cloud Run with CPU allocated only during requests
   (`cpu_idle = true`) and no minimum instance, that timer is frozen or absent between requests and **cannot
   be relied on**. A worker that dies mid-run leaves a lease that blocks its own Cloud Tasks retries (they
   return 200 "leased"), so recovery needs a **Cloud Scheduler job (required for production)** that POSTs
   `{"type":"campaign_recover"}` with header `X-WhatsApp-Task-Secret` to `/api/v1/whatsapp/tasks/run` every
   2-5 minutes. Alternative: min instances >= 1 with CPU always allocated. A Super Admin can also trigger
   recovery manually (`POST operations/recover`). Recovery never retries an `UNCERTAIN` send.
4. **Webhook:** unchanged URL and signature verification. Status events for campaign messages are matched
   by Meta message id and applied monotonically (sent < delivered < read; failed is terminal-aware), with
   duplicates ignored and early/unknown events stored and replayed.
5. **Web:** no new variables.

No production configuration is changed by this repository change; the steps above are for whoever deploys it.

## Behaviour that matters operationally

* **Validation:** every uploaded row is kept and classified `VALID`, `INVALID`, `DUPLICATE` or `SUPPRESSED`
  with a reason; downloadable validation report. Numbers are normalised to E.164 with multi-country support;
  the default country applies only to numbers without a country code.
* **Consent:** there is no consent column. Numbers are checked against the central suppression list and the
  platform's consent records. Recipients without a record are blocked (`REQUIRE_PLATFORM_OPT_IN`, default) or,
  if a Super Admin sets `ADMIN_ATTESTATION`, allowed only when the admin attests at confirmation (recorded and audited).
  Missing consent is never treated as consent. Replies such as STOP add the number to the suppression list.
* **Confirmation:** nothing is queued before `POST :id/confirm` with `confirmSend: true` and an
  `Idempotency-Key`. The same key (or a second click) returns the original result and can never queue twice.
* **Sending:** per-recipient rows, token-bucket rate limit, bounded concurrency, exponential backoff with jitter,
  permanent failures recorded, retry limit. If the outcome of an API call is unknown (timeout after the request
  started) the row becomes `UNCERTAIN` and is **not** retried automatically; webhook receipts can resolve it, or an
  admin may explicitly re-queue it, accepting a possible duplicate message.
  Account-level errors (invalid token, quota, etc.) pause the campaign instead of failing every row.
* **Metrics:** "Submitted" means the API accepted the message. Sent/Delivered/Read come only from webhook
  receipts, with Meta's timestamps; nothing is inferred.
* **Reports:** `.xlsx`, streamed, phone numbers as text, formula-injection-safe, India-time timestamps.
  Types: complete, submitted, delivered, read, failed, pending, invalid, duplicates, suppressed, uncertain,
  validation report, and "Download Filtered Report" (all campaigns matching the history filters).
* **Audit actions:** `WHATSAPP_CAMPAIGN_*`, `WHATSAPP_TEMPLATE_*`, `WHATSAPP_SUPPRESSION_*`,
  `WHATSAPP_CAMPAIGN_REPORT_DOWNLOADED/_FAILED`.

## Endpoints

Admin and Super Admin: `GET overview|config|sample-file|export|templates`, `GET|POST /` (list, multipart upload),
`GET :id`, `PATCH :id/configure`, `GET :id/preview`, `POST :id/confirm|pause|resume|cancel|requeue-uncertain`,
`DELETE :id` (draft only), `GET :id/recipients`, `GET :id/recipients/:recipientId/events`,
`GET :id/validation-report`, `GET :id/export/:kind`.

Super Admin only: `POST templates`, `PATCH templates/:id`, `POST templates/:id/sync|activate|deactivate`,
`GET|PATCH settings`, `GET operations`, `POST operations/recover`, `GET|POST suppressions`,
`DELETE suppressions/:id`.

## Tests

* API unit: `npm run test:campaigns -w api` (also in CI).
* API integration (real PostgreSQL, Meta mocked, never contacts Meta):
  `CAMPAIGNS_IT_DATABASE_URL=postgresql://user@host:port/db npm run test:campaigns:integration -w api`.
  The database must already contain the migration; the test skips when the variable is unset.
* Web unit: `apps/web/src/lib/whatsapp-campaigns.unit.test.ts` (picked up by the CI web unit step).
