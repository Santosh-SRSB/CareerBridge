import type {
  AdminDashboard,
  AiUnavailableReason,
  ApiResponse,
  ApplicationRecord,
  AuthSession,
  AuthUser,
  CandidateRescheduleAvailability,
  CandidateEducation,
  CandidateExperience,
  CandidateProfile,
  CandidateSkill,
  CreateEducationPayload,
  CreateExperiencePayload,
  CreateSkillPayload,
  CreateCertificationPayload,
  CreateProjectPayload,
  EmployerApplication,
  EmployerCandidatePassport,
  EmployerCandidateSearchResponse,
  EmployerCandidateSearchResult,
  EmployerDashboard,
  EmployerInterviewRecord,
  EmployerProfile,
  EmployerJobSummary,
  EmployerPlanUsage,
  EmployerKycPayload,
  EmployerAffiliationPayload,
  InterviewSession,
  JobDetail,
  JobCard,
  PagedJobs,
  ProfileCompletion,
  EmployabilityScore,
  AiFeedbackItem,
  CatalogItem,
  RequestOtpResult,
  ResumeRecord,
  SkillAssessmentAccess,
  SkillAssessmentSession,
  HumanMockSession,
  UpdateCandidatePayload,
  SavePassportPayload,
  RequestOtpPayload,
  VerifyOtpResult,
} from '@careerbridge/shared';
import { getAccessToken, getRefreshToken, saveSession, clearSession } from './session';
import { isAuthSession } from './post-otp-auth';
import { type AdminReportKind, fetchAdminReport, saveBlobFile } from './admin-report-export';
import type { AdminEmployerReport } from './admin-employer-report';
import type { AdminProgressReport } from './admin-progress';
import type { AdminAccountDeletionPreview, AdminDeletableKind } from './admin-account-deletion';
import { GENERIC_ERROR_MESSAGE, NETWORK_ERROR_MESSAGE } from './client-errors';
import { fitAvoidList, fitExperienceBullets } from './improve-payload';
import { fetchCampaignFile, buildQuery } from './whatsapp-campaigns';
import type {
  CampaignConfig,
  CampaignDetail,
  CampaignExportKind,
  CampaignListResult,
  CampaignOperations,
  CampaignOverview,
  CampaignPreview,
  CampaignSettings,
  CampaignTemplate,
  RecipientEvent,
  RecipientListResult,
  SuppressionRow,
  TemplateListResult,
  VariableSpecInput,
} from './whatsapp-campaigns';

function resolveApiUrl(): string {
  const fromEnv = (process.env.NEXT_PUBLIC_API_URL || '').trim().replace(/\/$/, '');
  if (fromEnv) return fromEnv;
  if (process.env.NODE_ENV !== 'production') {
    return 'http://localhost:3001/api/v1';
  }
  return '';
}

const API_URL = resolveApiUrl();

async function fetchWithRetry(url: string, init: RequestInit, attempts = 3): Promise<Response> {
  let lastError: unknown;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fetch(url, init);
    } catch (err) {
      lastError = err;
      // Nest --watch briefly drops the port while recompiling; retry a couple times.
      if (i < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 400 * (i + 1)));
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error('fetch failed');
}

export type ApiError = Error & { code: string; status?: number; requestId?: string };

export function getApiBaseUrl() {
  return API_URL;
}

function networkError(detail: unknown): ApiError {
  // eslint-disable-next-line no-console
  console.error('[api] network failure', detail);
  const error = new Error(NETWORK_ERROR_MESSAGE) as ApiError;
  error.code = 'NETWORK_ERROR';
  return error;
}

const AUTH_ENDPOINTS = ['/auth/refresh', '/auth/logout', '/auth/login', '/auth/otp/request', '/auth/otp/verify'];

/** Session expired or revoked: send the user to the right login page instead of rendering stale/empty data. */
function redirectToLoginAfterExpiry() {
  if (typeof window === 'undefined') return;
  const { pathname, search } = window.location;
  if (/^\/(login|register|verify-otp|employer\/(register|verify)|adminsrsb|srsbaadmin|admin)(\/|$)/.test(pathname)) return;
  if (pathname === '/' || pathname === '/welcome') return;
  const role = pathname.startsWith('/employer') ? 'employer' : 'candidate';
  const next = encodeURIComponent(`${pathname}${search}`);
  window.location.assign(`/login?role=${role}&expired=1&next=${next}`);
}

async function request<T>(
  path: string,
  options: RequestInit & { auth?: boolean } = {},
): Promise<T> {
  if (!API_URL) {
    throw networkError('API base URL is not configured for this build');
  }
  const headers = new Headers(options.headers);
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData;
  if (!isFormData) headers.set('Content-Type', 'application/json');
  if (options.auth !== false) {
    const token = getAccessToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
  }

  const response = await fetchWithRetry(`${API_URL}${path}`, {
    ...options,
    headers,
  }).catch((err) => {
    throw networkError(err);
  });

  const body = (await response.json().catch(() => null)) as ApiResponse<T> | null;
  const requestId = response.headers.get('x-request-id') || (body && 'requestId' in body ? String((body as { requestId?: string }).requestId || '') : '');
  if (!body || (!body.success && response.status >= 500 && response.status !== 503)) {
    // eslint-disable-next-line no-console
    console.error(`[api] ${response.status} on ${path}`, { requestId, message: body && !body.success ? body.error?.message : undefined });
    const error = new Error(GENERIC_ERROR_MESSAGE) as ApiError;
    error.code = 'SERVER_ERROR';
    error.status = response.status;
    error.requestId = requestId || undefined;
    throw error;
  }

  if (!body.success) {
    const sentToken = options.auth !== false && Boolean(headers.get('Authorization'));
    if (response.status === 401 && !AUTH_ENDPOINTS.includes(path) && getRefreshToken()) {
      const refreshed = await refreshSession();
      if (refreshed) {
        return request<T>(path, options);
      }
    }
    if (response.status === 401 && path !== '/auth/refresh' && path !== '/auth/logout') {
      clearSession();
      if (sentToken && !AUTH_ENDPOINTS.includes(path)) redirectToLoginAfterExpiry();
    }
    const error = new Error(
      response.status === 401 && sentToken
        ? 'Your session has expired. Please sign in again.'
        : body.error?.message || GENERIC_ERROR_MESSAGE,
    ) as ApiError;
    error.code = body.error?.code || 'ERROR';
    error.status = response.status;
    error.requestId = requestId || undefined;
    throw error;
  }

  return body.data;
}

export async function requestOtp(payload: RequestOtpPayload) {
  return request<RequestOtpResult>('/auth/otp/request', {
    method: 'POST',
    auth: false,
    body: JSON.stringify(payload),
  });
}

export async function loginWithPassword(
  identifier: string,
  password: string,
  accountType: 'CANDIDATE' | 'EMPLOYER' = 'CANDIDATE',
) {
  const session = await request<AuthSession>('/auth/login', {
    method: 'POST',
    auth: false,
    body: JSON.stringify({ identifier, password, accountType }),
  });
  saveSession(session);
  return session;
}

export async function resetPassword(payload: {
  requestId: string;
  otp?: string;
  idToken?: string;
  accountType: 'CANDIDATE' | 'EMPLOYER';
  password: string;
}) {
  return request<{ message: string }>('/auth/password/reset', {
    method: 'POST',
    auth: false,
    body: JSON.stringify(payload),
  });
}

export async function checkResetSmsPhone(payload: { requestId: string; phone: string }) {
  return request<{ matched: boolean }>('/auth/password/reset/sms-check', {
    method: 'POST',
    auth: false,
    body: JSON.stringify(payload),
  });
}

export async function downloadEmployerCandidateResume(candidateId: string, jobId?: string) {
  const suffix = jobId ? `?jobId=${encodeURIComponent(jobId)}` : '';
  return request<{
    html?: string;
    pdf?: string;
    fileName: string;
    mimeType?: string;
  }>(`/employers/candidates/${candidateId}/resume${suffix}`);
}

export async function verifyOtp(payload: {
  requestId: string;
  idToken?: string;
  otp?: string;
}) {
  const result = await request<VerifyOtpResult>('/auth/otp/verify', {
    method: 'POST',
    auth: false,
    body: JSON.stringify(payload),
  });
  if (isAuthSession(result)) {
    saveSession(result);
  }
  return result;
}

export async function fetchMe() {
  return request<AuthUser & { type?: string; profileCompleted?: number; firstName?: string | null }>(
    '/auth/me',
  );
}

export async function getCandidateMe() {
  return request<CandidateProfile>('/candidates/me');
}

export async function getProfileCompletion() {
  return request<ProfileCompletion>('/candidates/me/completion');
}

export async function getEmployabilityScore() {
  return request<EmployabilityScore>('/candidates/me/employability');
}

export async function getAiFeedbackHistory() {
  return request<AiFeedbackItem[]>('/candidates/me/ai-feedback');
}

export async function analyzeCareerGap(
  payload: {
    education?: Array<{
      qualification: string;
      startDate?: string;
      endDate?: string;
      yearCompleted?: number | string;
      isCurrent?: boolean;
    }>;
    experience?: Array<{
      startDate?: string;
      endDate?: string;
      stillInCompany?: boolean;
      isCurrent?: boolean;
    }>;
    gapReason?: string;
    persist?: boolean;
  } = {},
) {
  return request<{
    gapMonths: number;
    gapDays: number;
    totalDays: number;
    hasGap: boolean;
    gapLabel: string;
    message: string | null;
    savedGapReason?: string | null;
    highestEducation: {
      qualification: string;
      endDate: string | null;
      stillStudying: boolean;
      rank: number;
    } | null;
  }>('/candidates/me/career-gap/analyze', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export type CareerGapItem = {
  id: string;
  startDate: string;
  endDate: string;
  dateRangeLabel: string;
  gapDays: number;
  duration: string;
  reason: string | null;
  reasonDetails: string | null;
  status: 'UNEXPLAINED' | 'EXPLAINED';
  previousActivityId?: string | null;
  nextActivityId?: string | null;
};

export type CareerGapsResponse = {
  totalGaps: number;
  totalGapDays: number;
  totalGapDuration: string;
  gaps: CareerGapItem[];
};

/** Recalculates and returns timeline career gaps (backend source of truth). */
export async function getCareerGaps() {
  return request<CareerGapsResponse>('/candidates/me/career-gaps');
}

export async function explainCareerGap(
  id: string,
  payload: { reason: string; reasonDetails?: string },
) {
  return request<CareerGapsResponse>(`/candidates/me/career-gaps/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

/** One shared explanation applied to every detected career gap. */
export async function explainAllCareerGaps(payload: {
  reason: string;
  reasonDetails?: string;
}) {
  return request<CareerGapsResponse>('/candidates/me/career-gaps', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function updateCandidateMe(payload: UpdateCandidatePayload) {
  return request<CandidateProfile>('/candidates/me', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

/** Multipart profile photo upload (preferred over JSON data URLs). */
export async function uploadCandidatePhoto(file: Blob, fileName = 'photo.jpg') {
  const form = new FormData();
  form.append('file', file, fileName);
  return request<CandidateProfile>('/candidates/me/photo', {
    method: 'POST',
    body: form,
  });
}

export async function savePassport(payload: SavePassportPayload) {
  return request<CandidateProfile>('/candidates/me/passport', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function updatePreferences(payload: {
  careerInterests?: string[];
  openToRelocating?: boolean;
  preferredLanguage?: string;
}) {
  return request<CandidateProfile>('/candidates/me/preferences', {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function addEducation(payload: CreateEducationPayload) {
  return request<CandidateProfile>('/candidates/me/education', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function removeEducation(id: string) {
  return request<CandidateProfile>(`/candidates/me/education/${id}`, {
    method: 'DELETE',
  });
}

export async function addSkill(payload: CreateSkillPayload) {
  return request<CandidateProfile>('/candidates/me/skills', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function removeSkill(id: string) {
  return request<CandidateProfile>(`/candidates/me/skills/${id}`, {
    method: 'DELETE',
  });
}

export async function addExperience(payload: CreateExperiencePayload) {
  return request<CandidateProfile>('/candidates/me/experience', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function addCertification(payload: CreateCertificationPayload) {
  return request<CandidateProfile>('/candidates/me/certifications', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function removeCertification(id: string) {
  return request<CandidateProfile>(`/candidates/me/certifications/${id}`, {
    method: 'DELETE',
  });
}

export async function addProject(payload: CreateProjectPayload) {
  return request<CandidateProfile>('/candidates/me/projects', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function removeProject(id: string) {
  return request<CandidateProfile>(`/candidates/me/projects/${id}`, {
    method: 'DELETE',
  });
}

export async function removeExperience(id: string) {
  return request<CandidateProfile>(`/candidates/me/experience/${id}`, {
    method: 'DELETE',
  });
}

export async function listEducation() {
  return request<CandidateEducation[]>('/candidates/me/education');
}

export async function listSkills() {
  return request<CandidateSkill[]>('/candidates/me/skills');
}

export async function listExperience() {
  return request<CandidateExperience[]>('/candidates/me/experience');
}

export async function registerEmployer(payload: {
  companyName: string;
  contactName: string;
  email: string;
  phone: string;
  industry: string;
  city: string;
  password: string;
}) {
  const session = await request<AuthSession>('/auth/employer/register', {
    method: 'POST',
    auth: false,
    body: JSON.stringify(payload),
  });
  saveSession(session);
  return session;
}

export async function listJobs(params: Record<string, string | number | undefined> = {}) {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value !== undefined && value !== '') query.set(key, String(value));
  });
  const suffix = query.toString() ? `?${query}` : '';
  return request<PagedJobs>(`/jobs${suffix}`, { auth: Boolean(getAccessToken()) });
}

export async function listNearbyJobs(
  params: Record<string, string | number | boolean | undefined | string[]> = {},
) {
  const query = new URLSearchParams();
  Object.entries(params).forEach(([key, value]) => {
    if (value === undefined || value === '') return;
    if (Array.isArray(value)) {
      if (value.length) query.set(key, value.join(','));
      return;
    }
    query.set(key, String(value));
  });
  const suffix = query.toString() ? `?${query}` : '';
  return request<import('@careerbridge/shared').NearbyJobsResponse>(`/jobs/nearby${suffix}`, {
    auth: Boolean(getAccessToken()),
  });
}


export async function recommendedJobs() {
  return request<PagedJobs>('/jobs/recommended');
}

export async function listSavedJobs() {
  return request<{ items: JobCard[] }>('/jobs/saved');
}

export async function saveJob(id: string) {
  return request<{ saved: boolean; jobId: string }>(`/jobs/${id}/save`, { method: 'POST', body: '{}' });
}

export async function unsaveJob(id: string) {
  return request<{ saved: boolean; jobId: string }>(`/jobs/${id}/unsave`, { method: 'POST', body: '{}' });
}

export type InAppNotification = {
  id: string;
  title: string;
  body: string;
  type: string;
  link: string | null;
  read: boolean;
  createdAt: string;
};

export async function listNotifications() {
  return request<{ items: InAppNotification[]; unreadCount: number; pushConfigured?: boolean }>(
    '/notifications',
  );
}

export async function registerDeviceToken(token: string, platform = 'WEB') {
  return request<{ success: boolean }>('/notifications/device-token', {
    method: 'POST',
    body: JSON.stringify({ token, platform }),
  });
}

export async function unregisterDeviceToken(token: string) {
  return request<{ success: boolean }>('/notifications/device-token', {
    method: 'DELETE',
    body: JSON.stringify({ token }),
  });
}

export async function markNotificationRead(id: string) {
  return request<{ success: boolean }>(`/notifications/${id}/read`, { method: 'POST', body: '{}' });
}

export async function markAllNotificationsRead() {
  return request<{ success: boolean }>('/notifications/read-all', { method: 'POST', body: '{}' });
}

export type RecommendedCourse = {
  id: string;
  title: string;
  provider: string;
  instructor: string | null;
  level: string;
  duration: string;
  blurb: string;
  imageUrl: string | null;
  instructorImageUrl: string | null;
  priceLabel: string;
  strikeLabel: string | null;
  currency: string | null;
  url: string;
  matchedSkill: string;
  source: 'impact' | 'fallback';
};

export async function recommendedCourses(limit = 12) {
  return request<{
    configured: boolean;
    skills: string[];
    items: RecommendedCourse[];
  }>(`/courses/recommendations?limit=${limit}`);
}

export async function getJob(id: string) {
  return request<JobDetail>(`/jobs/${id}`, { auth: Boolean(getAccessToken()) });
}

export async function applyToJob(jobId: string, resumeId?: string) {
  return request<ApplicationRecord>(`/jobs/${jobId}/applications`, {
    method: 'POST',
    body: JSON.stringify({ resumeId }),
  });
}

export async function withdrawApplication(id: string) {
  return request<ApplicationRecord>(`/applications/${id}/withdraw`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function listApplications() {
  return request<ApplicationRecord[]>('/applications');
}

export async function getApplication(id: string) {
  return request<ApplicationRecord>(`/applications/${id}`);
}

export type CandidateScheduledInterview = {
  id: string;
  jobTitle: string;
  companyName: string;
  scheduledDate: string;
  scheduledTime: string;
  status:
    | 'PENDING_CONFIRMATION'
    | 'CONFIRMED'
    | 'RESCHEDULE_NEEDED'
    | 'RESCHEDULE_REQUESTED'
    | 'COMPLETED'
    | 'CANCELLED';
  cancelledBy?: 'EMPLOYER' | 'CANDIDATE' | null;
  location: string;
  mode: 'IN_PERSON' | 'VIDEO';
  applicationId: string;
  durationMin?: number;
  scheduledAt?: string;
  meetingUrl?: string | null;
  candidateAvailability?: CandidateRescheduleAvailability | null;
  preferredRescheduleAt?: string | null;
  preferredRescheduleReason?: string | null;
  candidateNotes?: string | null;
  candidateFeedback?: {
    rating: number;
    text: string | null;
    submittedAt: string;
  } | null;
  feedbackRequestedAt?: string | null;
  canSubmitFeedback?: boolean;
  outcome?: 'SELECTED' | 'NOT_SELECTED' | 'ON_HOLD' | 'WITHDRAWN' | null;
};

export async function listCandidateScheduledInterviews() {
  return request<CandidateScheduledInterview[]>('/applications/scheduled-interviews');
}

export async function getCandidateScheduledInterview(id: string) {
  return request<CandidateScheduledInterview>(`/applications/scheduled-interviews/${id}`);
}

export async function confirmCandidateScheduledInterview(id: string) {
  return request<CandidateScheduledInterview>(`/applications/scheduled-interviews/${id}/confirm`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

/** No payload: "I need another time". With date/from/until: submit availability. */
export async function rescheduleCandidateScheduledInterview(
  id: string,
  payload?: {
    date: string;
    availableFrom: string;
    availableUntil: string;
    timezone?: string;
  },
) {
  return request<CandidateScheduledInterview>(
    `/applications/scheduled-interviews/${id}/reschedule`,
    { method: 'POST', body: JSON.stringify(payload || {}) },
  );
}

export async function submitCandidateInterviewFeedback(
  id: string,
  payload: { rating: number; text?: string },
) {
  return request<CandidateScheduledInterview>(`/applications/scheduled-interviews/${id}/feedback`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function listResumes() {
  if (!getAccessToken() && !getRefreshToken()) return [];
  return request<ResumeRecord[]>('/resumes');
}

export async function deleteResume(id: string) {
  return request<{ deleted: boolean; archived?: boolean; reason?: string }>(`/resumes/${id}`, {
    method: 'DELETE',
  });
}

export async function createResume(payload: {
  targetJobTitle?: string;
  title?: string;
  template?: string;
  includePhoto?: boolean;
  blank?: boolean;
  summary?: string;
  content?: Record<string, unknown>;
  parentResumeId?: string;
}) {
  return request<ResumeRecord>('/resumes', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function uploadResume(payload: {
  fileName?: string;
  targetJobTitle?: string;
  content: ResumeRecord['content'];
  rawText?: string;
  template?: string;
  includePhoto?: boolean;
}) {
  return request<ResumeRecord>('/resumes/upload', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function uploadResumeFile(file: File, targetJobTitle?: string) {
  const form = new FormData();
  form.append('file', file, file.name);
  if (targetJobTitle) form.append('targetJobTitle', targetJobTitle);
  return request<
    ResumeRecord & {
      processingStatus?: string | null;
      processingError?: string | null;
    }
  >('/resumes/upload-file', {
    method: 'POST',
    body: form,
  });
}

export async function getResumeProcessingStatus(id: string) {
  return request<{
    id: string;
    processingStatus: string | null;
    processingError: string | null;
    score: number;
    message?: string;
  }>(`/resumes/${id}/processing`);
}

export async function retryResumeProcessing(id: string) {
  return request<{
    id: string;
    processingStatus: string | null;
    processingError: string | null;
    message?: string;
  }>(`/resumes/${id}/processing/retry`, { method: 'POST' });
}

export async function getResumeViewUrl(id: string) {
  return request<{
    id: string;
    url: string;
    fileName: string;
    mimeType: string;
    source: 'signed' | 'inline';
    storagePath: string;
    expiresInMinutes: number | null;
  }>(`/resumes/${id}/view-url`);
}

export async function savePrimaryResume(payload: {
  resumeId?: string;
  title?: string;
  targetJobTitle?: string;
  template?: string;
  content: ResumeRecord['content'];
  skipCloudSync?: boolean;
}) {
  return request<
    ResumeRecord & {
      storage?: { pdfStoragePath: string; pdfStorageUri: string; pdfPublicUrl: string } | null;
      storageError?: string | null;
    }
  >('/resumes/save-primary', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function enhanceResume(id: string) {
  return request<ResumeRecord & { plans?: Array<{ id: string; label: string; amount: number; minScore: number; maxScore: number }> }>(
    `/resumes/${id}/enhance`,
    { method: 'POST' },
  );
}

export async function analyzeResumeRole(payload: {
  resumeId?: string;
  targetRole: string;
  jobDescription?: string;
  templateId?: string;
  resume?: Record<string, unknown>;
}) {
  return request<Record<string, unknown>>('/resumes/ats/analyze', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function rewriteResumeRole(payload: {
  resumeId?: string;
  targetRole: string;
  jobDescription?: string;
  templateId?: string;
  resume?: Record<string, unknown>;
  analysis?: Record<string, unknown> | null;
}) {
  return request<Record<string, unknown>>('/resumes/ats/rewrite', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function careerGuidance(payload: {
  resumeId?: string;
  resume?: Record<string, unknown>;
}) {
  return request<Record<string, unknown>>('/resumes/career-guidance', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function startResumeOptimization(id: string, planId: string) {
  return request<{
    id: string;
    sourceResumeId: string;
    resultResumeId: string | null;
    beforeScore: number;
    afterScore: number | null;
    improvement: number | null;
    factPreservation: number | null;
    improvements: string[];
    changes: Array<{
      section: string;
      originalText: string;
      suggestedText: string;
      reason: string;
      validation: string;
    }>;
    targetLabel: string;
  }>(`/resumes/${id}/optimizations`, {
    method: 'POST',
    body: JSON.stringify({ planId }),
  });
}

export async function listResumeVersions(id: string) {
  return request<ResumeRecord[]>(`/resumes/${id}/versions`);
}

export async function getResume(id: string) {
  return request<ResumeRecord>(`/resumes/${id}`);
}

export async function updateResume(
  id: string,
  payload: {
    title?: string;
    summary?: string;
    template?: string;
    targetJobTitle?: string;
    content?: Record<string, unknown>;
  },
) {
  return request<ResumeRecord>(`/resumes/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function aiReviewResume(id: string, payload: { targetRole: string }) {
  const result = await request<{
    score: number;
    strengths: string[];
    improvements: string[];
    missingSkills: string[];
    suggestedSections?: Record<string, string>;
    suggestions?: Array<{
      section: string;
      issue: string;
      currentText: string;
      improvedText: string;
    }>;
    provider?: string;
    aiAvailable?: boolean;
    aiUnavailableReason?: AiUnavailableReason;
  } | null>(`/resumes/${id}/ai-review`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
  return (
    result || {
      score: 0,
      strengths: [],
      improvements: [],
      missingSkills: [],
      suggestedSections: {},
      suggestions: [],
    }
  );
}

export async function improveResumeSummary(payload: {
  summary?: string;
  targetRole?: string;
  profile?: Record<string, unknown>;
  avoid?: string[];
}) {
  return request<
    | { aiAvailable: true; improvedSummary: string }
    | { aiAvailable: false; aiUnavailableReason: AiUnavailableReason }
  >('/resumes/summary/improve', {
    method: 'POST',
    body: JSON.stringify({
      ...payload,
      targetRole: payload.targetRole?.slice(0, 120) || undefined,
      avoid: fitAvoidList(payload.avoid),
    }),
  });
}

export async function improveResumeExperience(payload: {
  role: string;
  company?: string;
  bullets?: string[];
  targetRole?: string;
  avoid?: string[];
}) {
  return request<
    | { aiAvailable: true; improvedBullets: string[] }
    | { aiAvailable: false; aiUnavailableReason: AiUnavailableReason }
  >('/resumes/experience/improve', {
    method: 'POST',
    body: JSON.stringify({
      ...payload,
      role: payload.role.trim().slice(0, 120),
      company: payload.company?.trim().slice(0, 120) || undefined,
      targetRole: payload.targetRole?.slice(0, 120) || undefined,
      bullets: fitExperienceBullets(payload.bullets),
      avoid: fitAvoidList(payload.avoid),
    }),
  });
}

export async function downloadResume(id: string, variant?: 'original' | 'formatted') {
  const q = variant ? `?variant=${variant}` : '';
  return request<{
    html?: string;
    pdf?: string;
    fileName: string;
    mimeType?: string;
    variant?: 'original' | 'formatted';
    isPortalRendered?: boolean;
    note?: string;
    storage?: { pdfStoragePath: string; pdfStorageUri: string; pdfPublicUrl: string } | null;
    storageError?: string | null;
    pdfStoragePath?: string | null;
    pdfStorageUri?: string | null;
    pdfPublicUrl?: string | null;
    pdfUploadedAt?: string | null;
  }>(`/resumes/${id}/download${q}`);
}

export function base64OrTextToBlob(content: string, mimeType: string, fileName: string) {
  const isHtml = mimeType.includes('html') || fileName.endsWith('.html');
  if (isHtml) return new Blob([content], { type: mimeType || 'text/html' });
  const binary = atob(content);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType || 'application/pdf' });
}

/** Download file to disk. */
export function saveBase64File(content: string, fileName: string, mimeType: string) {
  const blob = base64OrTextToBlob(content, mimeType, fileName);
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/** Open resume in a new tab for viewing (download stays optional via saveBase64File). */
export function openBase64FileInNewTab(content: string, fileName: string, mimeType: string) {
  const blob = base64OrTextToBlob(content, mimeType, fileName);
  const url = URL.createObjectURL(blob);
  const opened = window.open(url, '_blank', 'noopener,noreferrer');
  if (!opened) {
    // Popup blocked — fall back to download so the employer still gets the file.
    saveBase64File(content, fileName, mimeType);
  }
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export async function startInterview(jobRole: string, interviewType: string) {
  return request<InterviewSession>('/interviews', {
    method: 'POST',
    body: JSON.stringify({ jobRole, interviewType }),
  });
}

export async function getJobRoles() {
  return request<import('@careerbridge/shared').JobRolesResponse>('/jobs/roles');
}

export async function createLiveInterview(payload: {
  jobRole?: string;
  interviewType: string;
  difficulty?: string;
  questionCount?: number;
  durationLimitMin: number;
  source: 'PASSPORT' | 'UPLOAD';
  content?: ResumeRecord['content'];
}) {
  return request<InterviewSession>('/interviews/live', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function startLiveInterview(id: string) {
  return request<InterviewSession>(`/interviews/${id}/start`, { method: 'POST' });
}

/** Fixed cloud TTS for AI interview / guided mock speech (Indian-English female, firm tone). */
export async function synthesizeInterviewSpeech(text: string) {
  return request<{
    audioBase64: string;
    mimeType: string;
    voice: string;
    language: string;
    model: string;
  }>('/ai/tts', {
    method: 'POST',
    body: JSON.stringify({ text }),
  });
}

export async function answerLiveInterview(
  id: string,
  answer: string,
  durationSec?: number,
  answerMode?: 'TEXT' | 'AUDIO',
  questionIndex?: number,
) {
  return request<InterviewSession>(`/interviews/${id}/answers`, {
    method: 'POST',
    body: JSON.stringify({ answer, durationSec, answerMode, questionIndex }),
  });
}

export async function skipLiveInterviewQuestion(id: string, questionIndex?: number) {
  return request<InterviewSession>(`/interviews/${id}/skip`, {
    method: 'POST',
    body: JSON.stringify({ questionIndex }),
  });
}

export async function warnLiveInterview(
  id: string,
  payload: { type: string; message: string; severity: 'INFO' | 'WARNING' | 'HIGH' },
) {
  return request<InterviewSession>(`/interviews/${id}/warnings`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function endLiveInterview(id: string) {
  return request<InterviewSession>(`/interviews/${id}/end`, { method: 'POST' });
}

export async function downloadInterviewReport(id: string) {
  return request<{ pdf: string; fileName: string; mimeType: string }>(`/interviews/${id}/download-report`);
}

export async function getInterview(id: string) {
  return request<InterviewSession>(`/interviews/${id}`);
}

export async function listInterviews() {
  return request<InterviewSession[]>('/interviews');
}

export async function answerInterview(id: string, answer: string) {
  return request<InterviewSession>(`/interviews/${id}/respond`, {
    method: 'POST',
    body: JSON.stringify({ answer }),
  });
}

export async function startSkillAssessment() {
  return request<SkillAssessmentSession>('/assessments', { method: 'POST' });
}

export async function getSkillAssessmentAccess() {
  return request<SkillAssessmentAccess>('/assessments/access');
}

export async function unlockSkillAssessments() {
  return request<SkillAssessmentAccess>('/assessments/unlock', { method: 'POST' });
}

export async function getSkillAssessment(id: string) {
  return request<SkillAssessmentSession>(`/assessments/${id}`);
}

export async function listSkillAssessments() {
  return request<SkillAssessmentSession[]>('/assessments');
}

export async function answerSkillAssessment(
  id: string,
  payload: {
    selectedIndex?: number;
    text?: string;
    hasAudio?: boolean;
    hasVoice?: boolean;
    durationMs?: number;
    recording?: Blob;
  },
) {
  if (payload.recording) {
    const form = new FormData();
    if (payload.text) form.append('text', payload.text);
    form.append('hasAudio', String(Boolean(payload.hasAudio)));
    form.append('hasVoice', String(Boolean(payload.hasVoice)));
    form.append('durationMs', String(payload.durationMs || 0));
    form.append('recording', payload.recording, 'answer.webm');
    return request<SkillAssessmentSession>(`/assessments/${id}/respond`, {
      method: 'POST',
      body: form,
    });
  }
  return request<SkillAssessmentSession>(`/assessments/${id}/respond`, {
    method: 'POST',
    body: JSON.stringify({
      selectedIndex: payload.selectedIndex,
      text: payload.text,
      hasAudio: payload.hasAudio,
      hasVoice: payload.hasVoice,
      durationMs: payload.durationMs,
    }),
  });
}

export async function scheduleHumanMock(payload: {
  candidateName: string;
  candidateEmail: string;
  scheduledAt: string;
  interviewTrack: 'TECHNICAL' | 'NON_TECHNICAL';
}) {
  return request<HumanMockSession & { emailSent: boolean }>('/human-mocks', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function listHumanMocks() {
  return request<HumanMockSession[]>('/human-mocks');
}

export async function getHumanMock(id: string, token?: string) {
  const query = token ? `?token=${encodeURIComponent(token)}` : '';
  return request<HumanMockSession>(`/human-mocks/${id}${query}`, { auth: token ? false : true });
}

export async function joinHumanMock(id: string, role: 'candidate' | 'interviewer', token?: string) {
  return request<HumanMockSession>(`/human-mocks/${id}/join`, {
    method: 'POST',
    auth: token ? false : true,
    body: JSON.stringify({ role, token }),
  });
}

export async function postHumanSignal(
  id: string,
  payload: { role: 'candidate' | 'interviewer'; kind: 'offer' | 'answer' | 'ice'; payload: unknown; token?: string },
) {
  return request<{ ok: boolean }>(`/human-mocks/${id}/signal`, {
    method: 'POST',
    auth: payload.token ? false : true,
    body: JSON.stringify(payload),
  });
}

export async function peekHumanSignal(id: string, role: 'candidate' | 'interviewer', token?: string) {
  const query = new URLSearchParams({ role });
  if (token) query.set('token', token);
  return request<{ offer: unknown; answer: unknown; ice: unknown[] }>(`/human-mocks/${id}/signal?${query}`, {
    auth: token ? false : true,
  });
}

export async function completeHumanMock(
  id: string,
  payload: { durationMs: number; hadVideo: boolean; hadVoice: boolean; interviewerJoined: boolean; transcript?: string },
) {
  return request<HumanMockSession>(`/human-mocks/${id}/complete`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function getEmployerMe() {
  return request<EmployerProfile>('/employers/me');
}

export async function updateEmployerMe(payload: Partial<EmployerProfile>) {
  return request<EmployerProfile>('/employers/me', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function uploadEmployerLogo(file: Blob, fileName = 'logo.jpg') {
  const form = new FormData();
  form.append('file', file, fileName);
  return request<EmployerProfile>('/employers/me/logo', {
    method: 'POST',
    body: form,
  });
}

export async function saveEmployerKyc(payload: EmployerKycPayload) {
  return request<EmployerProfile>('/employers/me/kyc', {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export type GstVerifyResult = {
  success: boolean;
  verified: boolean;
  status: 'ACTIVE' | 'NOT_ACTIVE' | 'UNKNOWN';
  message?: string;
  requestId?: string;
  trademark?: string | null;
  tradeName?: string | null;
  pan?: string | null;
  provider?: 'GSTINAPI' | 'IRIS_IRP' | 'MOCK';
  /** True when the server answered with its local test double, not a live GST lookup. */
  mock?: boolean;
};

/**
 * GST verify returns a business payload that already includes `success`,
 * so the API interceptor passes it through (not nested under `data`).
 */
export async function verifyGstin(gstin: string): Promise<GstVerifyResult> {
  const headers = new Headers({ 'Content-Type': 'application/json' });
  const token = getAccessToken();
  if (token) headers.set('Authorization', `Bearer ${token}`);

  const response = await fetch(`${API_URL}/gst/verify`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ gstin }),
  }).catch(() => {
    throw new Error('Cannot reach CareerBridge right now. Check your connection and try again.');
  });

  const body = (await response.json()) as
    | GstVerifyResult
    | ApiResponse<GstVerifyResult>
    | { success: false; error: { code: string; message: string } };

  if ('error' in body && body.success === false && body.error) {
    if (response.status === 401 && getRefreshToken()) {
      const refreshed = await refreshSession();
      if (refreshed) return verifyGstin(gstin);
    }
    const error = new Error(body.error.message) as Error & { code: string };
    error.code = body.error.code;
    throw error;
  }

  // Passthrough business payload
  if ('verified' in body && 'status' in body) {
    return body as GstVerifyResult;
  }

  // Envelope shape (future-safe)
  if ('data' in body && body.success && body.data) {
    return body.data;
  }

  throw new Error('Unable to verify GSTIN right now. Please try again.');
}

export async function submitEmployerVerification(payload: EmployerAffiliationPayload) {
  return request<EmployerProfile>('/employers/me/verification', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function getEmployerDashboard() {
  return request<EmployerDashboard>('/employers/me/dashboard');
}

export async function listEmployerJobs() {
  return request<EmployerJobSummary[]>('/employers/jobs');
}

export async function getEmployerJob(id: string) {
  return request<EmployerJobSummary & Record<string, unknown>>(`/employers/jobs/${id}`);
}

export async function createEmployerJob(payload: Record<string, unknown>) {
  return request<{ id: string; title: string }>('/employers/jobs', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateEmployerJob(id: string, payload: Record<string, unknown>) {
  return request(`/employers/jobs/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
}

export async function saveEmployerJobSkillProfile(
  jobId: string,
  payload: {
    requiredSkills: string[];
    preferredSkills?: string[];
    experienceYearsMin?: number;
    educationMin?: string;
    interviewReadinessMin?: number;
  },
) {
  return request(`/employers/jobs/${jobId}/skill-profile`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function extractEmployerJobSkills(jobId: string) {
  return request<{
    requiredSkills: string[];
    preferredSkills: string[];
    experienceYearsMin?: number;
    educationMin?: string | null;
    interviewReadinessMin?: number;
  }>(`/employers/jobs/${jobId}/skill-profile/extract`, {
    method: 'POST',
  });
}

export async function recomputeJobMatches(jobId: string) {
  return request<JobMatchRow[]>(`/employers/jobs/${jobId}/matches/recompute`, {
    method: 'POST',
  });
}

export async function listJobMatches(jobId: string) {
  return request<JobMatchRow[]>(`/employers/jobs/${jobId}/matches`);
}

export type JobMatchRow = {
  id: string;
  jobId: string;
  applicationId: string | null;
  rank: number;
  totalScore: number;
  skillsScore: number;
  experienceScore: number;
  interviewReadinessScore: number;
  reasons: string[];
  gaps: string[];
  computedAt: string;
  invited?: boolean;
  candidate: {
    id: string;
    firstName: string | null;
    lastName: string | null;
    city: string | null;
    skills: string[];
    photoUrl?: string | null;
  } | null;
};

export async function recordHiringOutcome(
  applicationId: string,
  outcome: 'HIRED' | 'OFFER_EXTENDED' | 'OFFER_DECLINED' | 'REJECTED' | 'POSITION_FILLED',
  notes?: string,
) {
  return request(`/employers/applications/${applicationId}/outcome`, {
    method: 'POST',
    body: JSON.stringify({ outcome, notes }),
  });
}

export type EmployerPaymentRow = {
  id: string;
  jobId: string;
  hiringOutcomeId: string;
  planId?: string | null;
  amountPaise: number;
  taxablePaise?: number | null;
  gstPaise?: number | null;
  currency: string;
  status: string;
  provider: string | null;
  description: string | null;
  createdAt: string;
  paidAt: string | null;
  invoiceId?: string | null;
  invoiceNumber?: string | null;
  invoiceStatus?: string | null;
};

export type EmployerInvoiceRow = {
  id: string;
  invoiceNumber: string;
  paymentId: string;
  planId: string | null;
  sacCode: string;
  seller: {
    name: string;
    gstin: string;
    address: string;
    email: string | null;
    phone: string | null;
  };
  buyer: {
    name: string;
    gstin: string | null;
    stateCode: string | null;
    address: string | null;
  };
  placeOfSupply: string;
  taxMode: string;
  lineDescription: string;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  gstRatePercent: number;
  totalPaise: number;
  amountInWords: string;
  currency: string;
  status: string;
  issuedAt: string;
  paymentStatus: string | null;
  razorpayPaymentId: string | null;
  paidAt: string | null;
};

export async function listEmployerInvoices() {
  return request<{ invoices: EmployerInvoiceRow[] }>('/billing/employer/invoices');
}

export async function getEmployerInvoice(id: string) {
  return request<{
    invoice: EmployerInvoiceRow;
    sellerBank?: {
      accountName: string;
      accountNo: string;
      ifsc: string;
      branch: string;
      bankName: string;
    };
  }>(`/billing/employer/invoices/${encodeURIComponent(id)}`);
}

export async function getAdminInvoice(id: string) {
  return request<{
    invoice: EmployerInvoiceRow;
    sellerBank?: {
      accountName: string;
      accountNo: string;
      ifsc: string;
      branch: string;
      bankName: string;
    };
  }>(`/admin/invoices/${encodeURIComponent(id)}`);
}

export async function listEmployerPayments() {
  return request<EmployerPaymentRow[]>('/employers/me/payments');
}

export async function getJobPostingPayment(jobId: string) {
  return request<EmployerPaymentRow & { unlocked?: boolean }>(
    `/employers/jobs/${jobId}/posting-payment`,
  );
}

export async function markEmployerPaymentPaid(id: string) {
  return request<{ id: string; status: string; paidAt: string | null; jobId?: string | null; unlocked?: boolean }>(
    `/employers/me/payments/${id}/mark-paid`,
    {
      method: 'POST',
    },
  );
}

export async function publishEmployerJob(id: string) {
  return request(`/employers/jobs/${id}/publish`, { method: 'POST' });
}

export async function pauseEmployerJob(id: string) {
  return request(`/employers/jobs/${id}/pause`, { method: 'POST' });
}

export async function closeEmployerJob(id: string) {
  return request(`/employers/jobs/${id}/close`, { method: 'POST' });
}

export async function listEmployerApplications(jobId: string) {
  return request<EmployerApplication[]>(`/employers/jobs/${jobId}/applications`);
}

export async function getEmployerPlanUsage() {
  return request<EmployerPlanUsage>('/employers/plan-usage');
}

export type EmployerSubscriptionStatus = {
  active: boolean;
  mode: string;
  planId: string | null;
  endsAt: string | null;
  paymentRequired: boolean;
  startsAt?: string | null;
};

export async function getEmployerSubscription() {
  return request<EmployerSubscriptionStatus>('/billing/employer/subscription');
}

export type PublicSubscriptionPlansResponse = {
  currency: 'INR';
  renewalType: 'manual';
  notes: string[];
  plans: Array<{
    id: string;
    name: string;
    tagline: string;
    priceLabel: string;
    periodLabel: string;
    priceHint: string;
    features: string[];
    cta: string;
    recommended: boolean;
    contactSales: boolean;
    purchasableOnline: boolean;
    amountPaise: number | null;
    currency: 'INR';
    durationDays: number | null;
    activeJobLimit: number | null;
    loginSeats: number | null;
    candidateViewCredits: number | null;
    renewalType: 'manual';
  }>;
};

/** Guide §6.3 — public plan catalogue (no auth). */
export async function listPublicSubscriptionPlans() {
  return request<PublicSubscriptionPlansResponse>('/billing/subscription-plans', { auth: false });
}

export type EmployerPlanOrder = {
  paymentId: string;
  orderId: string;
  amountPaise: number;
  currency: string;
  keyId: string;
  mode: string;
  plan: {
    id: string;
    name: string;
    priceLabel: string;
    periodLabel: string;
    durationDays: number;
  };
};

export async function createEmployerPlanOrder(planId: string) {
  return request<EmployerPlanOrder>(`/billing/employer/plans/${encodeURIComponent(planId)}/order`, {
    method: 'POST',
  });
}

export async function verifyEmployerPlanPayment(payload: {
  paymentId: string;
  razorpayOrderId: string;
  razorpayPaymentId: string;
  razorpaySignature: string;
}) {
  return request<{ ok: boolean; paymentId: string; planId: string | null; active: boolean; endsAt: string | null }>(
    '/billing/employer/payments/verify',
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
}

export async function syncEmployerPlanPayment(paymentId: string) {
  return request<{
    ok?: boolean;
    pending?: boolean;
    active: boolean;
    paymentId: string;
    planId: string | null;
    endsAt: string | null;
  }>(`/billing/employer/payments/${encodeURIComponent(paymentId)}/sync`, {
    method: 'POST',
  });
}

export async function reportEmployerPaymentFailure(paymentId: string) {
  return request<{ ok: boolean; status: string; changed: boolean }>(
    `/billing/employer/payments/${encodeURIComponent(paymentId)}/failure`,
    { method: 'POST' },
  );
}

export async function listAllEmployerApplications() {
  return request<EmployerApplication[]>('/employers/applications');
}

export async function changeApplicationStatus(id: string, action: string, reason?: string, note?: string) {
  return request<{ id: string; status: string }>(`/employers/applications/${id}/status`, {
    method: 'POST',
    body: JSON.stringify({ action, ...(reason ? { reason } : {}), ...(note ? { note } : {}) }),
  });
}

export async function setTalentShortlist(candidateId: string, jobId: string, shortlisted: boolean, note?: string) {
  const path = `/employers/candidates/${candidateId}/shortlist`;
  return shortlisted
    ? request<{ ok: boolean; shortlisted: boolean }>(path, {
        method: 'POST',
        body: JSON.stringify({ jobId, ...(note ? { note } : {}) }),
      })
    : request<{ ok: boolean; shortlisted: boolean }>(`${path}?jobId=${encodeURIComponent(jobId)}`, {
        method: 'DELETE',
      });
}

export async function inviteCandidateToJob(candidateId: string, jobId: string) {
  return request<{
    ok: boolean;
    alreadyNotified: boolean;
    whatsappSent?: boolean;
    candidateId: string;
    jobId: string;
  }>(`/employers/candidates/${candidateId}/invite`, {
    method: 'POST',
    body: JSON.stringify({ jobId }),
  });
}

export async function searchEmployerCandidates(params: {
  q?: string;
  city?: string;
  skill?: string;
  skills?: string[];
  experienceMin?: number;
  experience?: string;
  language?: string;
  education?: string;
  passOutYear?: number;
  passOutYearFrom?: number;
  passOutYearTo?: number;
  availability?: string;
  sort?: string;
  page?: number;
  pageSize?: number;
  /** Omit or empty to browse all candidates (no job match scores). */
  jobId?: string;
}) {
  const query = new URLSearchParams();
  if (params.q) query.set('q', params.q);
  if (params.city) query.set('city', params.city);
  if (params.skill) query.set('skill', params.skill);
  if (params.skills?.length) query.set('skills', params.skills.join(','));
  if (params.experienceMin !== undefined) query.set('experienceMin', String(params.experienceMin));
  if (params.experience) query.set('experience', params.experience);
  if (params.language) query.set('language', params.language);
  if (params.education) query.set('education', params.education);
  if (params.passOutYear) query.set('passOutYear', String(params.passOutYear));
  if (params.passOutYearFrom) query.set('passOutYearFrom', String(params.passOutYearFrom));
  if (params.passOutYearTo) query.set('passOutYearTo', String(params.passOutYearTo));
  if (params.availability) query.set('availability', params.availability);
  if (params.sort) query.set('sort', params.sort);
  if (params.page) query.set('page', String(params.page));
  if (params.pageSize) query.set('pageSize', String(params.pageSize));
  if (params.jobId) query.set('jobId', params.jobId);
  const data = await request<EmployerCandidateSearchResponse | EmployerCandidateSearchResult[]>(
    `/employers/candidates/search?${query.toString()}`,
  );
  if (Array.isArray(data)) {
    return {
      jobId: params.jobId || null,
      unlocked: true,
      unlockLimit: data.length,
      totalMatched: data.length,
      candidates: data,
    };
  }
  return {
    jobId: data.jobId,
    unlocked: data.unlocked,
    unlockLimit: data.unlockLimit,
    totalMatched: data.totalMatched,
    total: data.total ?? data.candidates?.length ?? 0,
    page: data.page ?? 1,
    pageSize: data.pageSize ?? data.candidates?.length ?? 0,
    candidates: data.candidates ?? [],
  };
}

export async function getEmployerCandidate(id: string, jobId?: string) {
  const suffix = jobId ? `?jobId=${encodeURIComponent(jobId)}` : '';
  return request<EmployerCandidatePassport>(`/employers/candidates/${id}${suffix}`);
}

/** Cancelled interviews are excluded unless requested explicitly with `status: 'CANCELLED'`. */
export async function listEmployerInterviews(filter?: { status?: 'CANCELLED' }) {
  const suffix = filter?.status ? `?status=${filter.status}` : '';
  return request<EmployerInterviewRecord[]>(`/employers/interviews${suffix}`);
}

export async function scheduleEmployerInterview(payload: {
  applicationId: string;
  scheduledAt: string;
  durationMin?: number;
  mode?: string;
  location?: string;
  notes?: string;
  notifyWhatsApp?: boolean;
  notifyEmail?: boolean;
}) {
  return request<
    EmployerInterviewRecord & {
      delivery?: {
        inApp: 'CREATED' | 'FAILED';
        whatsapp: 'QUEUED' | 'FAILED' | 'SKIPPED_NO_OPT_IN' | 'SKIPPED_BY_EMPLOYER';
        email: 'SENT' | 'FAILED' | 'NOT_CONFIGURED' | 'NO_EMAIL' | 'SKIPPED_BY_EMPLOYER';
      };
    }
  >('/employers/interviews', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function employerInterviewAction(
  id: string,
  action: 'confirm' | 'reschedule' | 'complete' | 'cancel' | 'notes',
  payload?: { scheduledAt?: string; notes?: string; meetingUrl?: string },
) {
  return request<EmployerInterviewRecord>(`/employers/interviews/${id}/action`, {
    method: 'POST',
    body: JSON.stringify({ action, ...payload }),
  });
}

export async function requestEmployerInterviewFeedback(id: string) {
  return request<EmployerInterviewRecord>(`/employers/interviews/${id}/request-feedback`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function listPublicStates() {
  return request<import('@careerbridge/shared').LocationState[]>('/locations/states', { auth: false });
}

export async function listPublicCities(stateId: string) {
  return request<import('@careerbridge/shared').LocationCity[]>(
    `/locations/cities?stateId=${encodeURIComponent(stateId)}`,
    { auth: false },
  );
}

export async function loginAdminPortal(email: string, password: string) {
  const session = await request<AuthSession>('/auth/admin/login', {
    method: 'POST',
    auth: false,
    body: JSON.stringify({ email, password }),
  });
  saveSession(session);
  return session;
}


export async function getAdminDashboard() {
  return request<AdminDashboard>('/admin/dashboard');
}

export async function getWhatsAppIntegrationStatus() {
  return request<{
    connection: {
      configured: boolean;
      accessToken: boolean;
      phoneNumberId: boolean;
      verifyToken: boolean;
      appSecret: boolean;
      businessAccountId: boolean;
      apiVersion: string;
      webhookPath: string;
      webhookAliasPath: string;
    };
    events: Array<{
      id: string;
      at: string;
      kind: string;
      summary: string;
      detail?: Record<string, unknown>;
    }>;
  }>('/admin/integrations/whatsapp/status');
}

export async function whatsappTestConnection() {
  return request<{ ok: boolean; message?: string; data?: unknown }>(
    '/admin/integrations/whatsapp/test/connection',
    { method: 'POST', body: JSON.stringify({}) },
  );
}

export async function whatsappSendTest(payload: { to: string; body?: string }) {
  return request('/admin/integrations/whatsapp/test/send', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function whatsappSendInvitation(payload: {
  candidateName: string;
  to: string;
  jobTitle: string;
  interviewDate: string;
  interviewTime: string;
  interviewId?: string;
  durationMin?: number;
}) {
  return request<{ ok: boolean; messageId?: string | null; interviewId?: string }>(
    '/admin/integrations/whatsapp/test/invitation',
    { method: 'POST', body: JSON.stringify(payload) },
  );
}

export async function whatsappSimulateWebhook(payload: {
  action: 'CONFIRM' | 'RESCHEDULE' | 'SLOT' | 'DECLINE';
  interviewId: string;
  slotIso?: string;
  fromPhone?: string;
}) {
  return request('/admin/integrations/whatsapp/test/simulate-webhook', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function whatsappSendReminder(payload: {
  interviewId: string;
  kind: '24h' | '2h' | '15m';
}) {
  return request('/admin/integrations/whatsapp/test/reminder', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function whatsappListEvents(limit = 50) {
  return request<{ items: Array<{ id: string; at: string; kind: string; summary: string }> }>(
    `/admin/integrations/whatsapp/events?limit=${limit}`,
  );
}

export async function whatsappClearEvents() {
  return request('/admin/integrations/whatsapp/events/clear', {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function getAdminList(path: string) {
  return request<unknown[]>(`/admin/${path}`);
}

export async function listPlatformAdmins() {
  return request<import('@careerbridge/shared').PlatformAdminRecord[]>('/admin/admins');
}

export async function createPlatformAdmin(payload: {
  email: string;
  fullName: string;
  password: string;
  phone?: string;
  role?: 'SUPER_ADMIN' | 'PLATFORM_ADMIN' | 'PLATFORM_OPERATOR';
}) {
  return request<{
    id: string;
    email: string;
    fullName: string | null;
    userType: string;
    status: string;
    phone: string;
    password: string;
  }>('/admin/admins', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function suspendPlatformAdmin(id: string) {
  return request(`/admin/admins/${id}/suspend`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function setPlatformAdminStatus(
  id: string,
  status: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED',
) {
  return request(`/admin/admins/${id}/status`, {
    method: 'POST',
    body: JSON.stringify({ status }),
  });
}

export async function setPlatformAdminRole(
  id: string,
  role: 'SUPER_ADMIN' | 'PLATFORM_ADMIN' | 'PLATFORM_OPERATOR',
) {
  return request(`/admin/admins/${id}/role`, {
    method: 'POST',
    body: JSON.stringify({ role }),
  });
}

export async function setPlatformAdminPassword(id: string, password: string) {
  return request<{ id: string; email: string; password: string }>(`/admin/admins/${id}/password`, {
    method: 'POST',
    body: JSON.stringify({ password }),
  });
}

export async function changeOwnAdminPassword(payload: {
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
}) {
  return request<{ changed: true }>('/admin/me/password', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function getAdminAiUsage() {
  return request<NonNullable<AdminDashboard['aiUsage']>>('/admin/ai-usage');
}

export async function verifyEmployer(id: string) {
  return request(`/admin/employers/${id}/verify`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function grantAdminEmployerSubscription(
  employerId: string,
  planId: 'starter' | 'growth' | 'business' | 'enterprise',
  durationDays?: number,
  entitlements?: {
    activeJobLimit?: number;
    loginSeats?: number;
    candidateViewCredits?: number;
  },
) {
  return request<{
    ok: true;
    employerId: string;
    planId: string;
    startsAt: string;
    endsAt: string;
    subscriptionId: string;
    activeJobLimit?: number;
    loginSeats?: number | null;
    candidateViewCredits?: number;
  }>(`/admin/employers/${employerId}/subscription`, {
    method: 'POST',
    body: JSON.stringify({
      planId,
      ...(durationDays != null ? { durationDays } : {}),
      ...(entitlements?.activeJobLimit != null ? { activeJobLimit: entitlements.activeJobLimit } : {}),
      ...(entitlements?.loginSeats != null ? { loginSeats: entitlements.loginSeats } : {}),
      ...(entitlements?.candidateViewCredits != null
        ? { candidateViewCredits: entitlements.candidateViewCredits }
        : {}),
    }),
  });
}

export async function createAdminEnterpriseOffer(
  employerId: string,
  body: {
    amountPaise: number;
    durationDays: number;
    activeJobLimit: number;
    loginSeats: number;
    candidateViewCredits: number;
    validDays?: number;
    notes?: string;
  },
) {
  return request<{
    ok: true;
    offerId: string;
    employerId: string;
    amountPaise: number;
    durationDays: number;
    expiresAt: string | null;
  }>(`/admin/employers/${encodeURIComponent(employerId)}/enterprise-offers`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export async function extendAdminEmployerSubscription(employerId: string, extraDays: number, reason?: string) {
  return request<{ ok: true; subscriptionId: string; endsAt: string }>(
    `/admin/employers/${encodeURIComponent(employerId)}/subscription/extend`,
    {
      method: 'POST',
      body: JSON.stringify({ extraDays, ...(reason ? { reason } : {}) }),
    },
  );
}

export async function suspendAdminEmployerSubscription(employerId: string) {
  return request<{ ok: true; suspended: number }>(
    `/admin/employers/${encodeURIComponent(employerId)}/subscription/suspend`,
    { method: 'POST', body: JSON.stringify({}) },
  );
}

export async function listMyEnterpriseOffers() {
  return request<{
    offers: Array<{
      id: string;
      amountPaise: number;
      currency: string;
      durationDays: number;
      activeJobLimit: number;
      loginSeats: number;
      candidateViewCredits: number;
      expiresAt: string | null;
      notes: string | null;
    }>;
  }>('/billing/employer/enterprise-offers');
}

export async function createEnterpriseOfferOrder(offerId: string) {
  return request<{
    paymentId: string;
    orderId: string;
    amountPaise: number;
    currency: string;
    keyId: string;
    mode: string;
    offerId: string;
    plan: { id: string; name: string; priceLabel: string; periodLabel: string; durationDays: number };
  }>(`/billing/employer/enterprise-offers/${encodeURIComponent(offerId)}/order`, {
    method: 'POST',
  });
}

export async function impersonateAdminEmployer(employerId: string) {
  return request<
    AuthSession & {
      impersonation: {
        employerId: string;
        companyName: string;
        adminUserId: string;
      };
    }
  >(`/admin/employers/${employerId}/impersonate`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function setAdminUserStatus(userId: string, status: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED') {
  return request(`/admin/users/${userId}/status`, {
    method: 'POST',
    body: JSON.stringify({ status }),
  });
}

export async function setAdminCandidateStatus(
  candidateId: string,
  status: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED',
) {
  return request(`/admin/candidates/${candidateId}/status`, {
    method: 'POST',
    body: JSON.stringify({ status }),
  });
}

export async function setAdminEmployerStatus(
  employerId: string,
  status: 'ACTIVE' | 'INACTIVE' | 'SUSPENDED',
) {
  return request(`/admin/employers/${employerId}/status`, {
    method: 'POST',
    body: JSON.stringify({ status }),
  });
}

export async function getAdminRecord(path: string) {
  return request<Record<string, unknown>>(`/admin/${path}`);
}

export async function downloadAdminCandidateResume(candidateId: string, resumeId: string) {
  return request<{
    html?: string;
    pdf?: string;
    fileName: string;
    mimeType?: string;
  }>(`/admin/candidates/${encodeURIComponent(candidateId)}/resumes/${encodeURIComponent(resumeId)}/download`);
}

export async function updateAdminSkill(
  id: string,
  payload: { name?: string; category?: string; aliases?: string; active?: boolean },
) {
  return request(`/admin/skills/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function setAdminJobStatus(jobId: string, status: 'DRAFT' | 'PUBLISHED' | 'PAUSED' | 'CLOSED') {
  return request(`/admin/jobs/${jobId}/status`, {
    method: 'POST',
    body: JSON.stringify({ status }),
  });
}

export async function approveAdminJob(jobId: string) {
  return request(`/admin/jobs/${jobId}/approve`, { method: 'POST' });
}

export async function rejectAdminJob(jobId: string) {
  return request(`/admin/jobs/${jobId}/reject`, { method: 'POST' });
}

export type AdminWhatsAppDelivery = {
  windowDays: number;
  sent: number;
  delivered: number;
  read: number;
  failed: number;
  pending: number;
  deliveryRate: number | null;
  recentFailures: Array<{
    id: string;
    template: string | null;
    reason: string;
    interviewId: string | null;
    createdAt: string;
  }>;
};

export async function getAdminNotifications() {
  return request<{
    summary: Record<string, number>;
    inbox: Array<Record<string, unknown>>;
    whatsapp: Array<Record<string, unknown>>;
    delivery?: AdminWhatsAppDelivery;
  }>('/admin/notifications');
}

export type AdminFunnelStage = {
  stage: string;
  count: number;
  applicants?: number;
  conversionRate: number | null;
  basis: string | null;
};

/** Downloads the Excel report and returns the saved file name. */
export async function downloadAdminReport(kind: AdminReportKind) {
  const file = await fetchAdminReport(kind, {
    fetch: (url, init) => fetch(url, init),
    baseUrl: API_URL,
    token: getAccessToken(),
    refreshToken: async () => ((await refreshSession()) ? getAccessToken() : null),
  });
  saveBlobFile(file.blob, file.fileName);
  return file.fileName;
}

export async function getAdminEmployerReport() {
  return request<AdminEmployerReport>('/admin/reports/employers');
}

export async function getAdminReports() {
  return request<Record<string, unknown>>('/admin/reports');
}

export async function getAdminCandidateProgress() {
  return request<AdminProgressReport>('/admin/reports/candidate-progress');
}

export async function getAdminEmployerProgress() {
  return request<AdminProgressReport>('/admin/reports/employer-progress');
}

export async function getAdminAccountDeletionPreview(kind: AdminDeletableKind, id: string) {
  return request<AdminAccountDeletionPreview>(`/admin/${kind}/${encodeURIComponent(id)}/deletion`);
}

export async function deleteAdminAccount(kind: AdminDeletableKind, id: string, reason: string) {
  return request<{ deleted: boolean; kind: string; id: string; displayName: string }>(
    `/admin/${kind}/${encodeURIComponent(id)}`,
    { method: 'DELETE', body: JSON.stringify({ reason }) },
  );
}

export type AdminApplicationPipeline = {
  total: number;
  byStatus: Record<string, number>;
  stages: Array<{ stage: string; count: number }>;
};

export async function getAdminApplicationPipeline() {
  return request<AdminApplicationPipeline>('/admin/applications/pipeline');
}

export type AdminRevenue = {
  period: string;
  currency: string;
  totalRevenueInr: number;
  revenueThisMonthInr: number;
  paidPayments: number;
  freePaidPayments: number;
  pendingPayments: number;
  payingEmployers: number;
  newEmployersThisMonth: number;
  creditsConsumedThisMonth: number;
  bySource: {
    jobPostingFeesInr: number;
    hiringFeesInr: number;
    subscriptionPlansInr?: number;
    otherInr: number;
  };
  excluded: Record<'pending' | 'failed' | 'refunded', { count: number; amountInr: number }>;
  definition: string;
  paymentGatewayConfigured: boolean;
  note: string;
};

export async function getAdminRevenue() {
  return request<AdminRevenue>('/admin/revenue');
}

export async function mergeAdminSkill(sourceSkillId: string, targetSkillId: string) {
  return request<{
    target: { id: string; name: string };
    candidatesUpdated: number;
    duplicatesRemoved: number;
    jobsUpdated: number;
  }>(`/admin/skills/${sourceSkillId}/merge`, {
    method: 'POST',
    body: JSON.stringify({ targetSkillId }),
  });
}

export async function getAdminSettings() {
  return request<Record<string, string>>('/admin/settings');
}

export async function updateAdminSettings(settings: Record<string, string>) {
  return request<Record<string, string>>('/admin/settings', {
    method: 'POST',
    body: JSON.stringify({ settings }),
  });
}

/** Admin-managed reference list (public, active items only). */
export async function getCatalog(slug: string, parent?: string) {
  const q = parent ? `?parent=${encodeURIComponent(parent)}` : '';
  return request<CatalogItem[]>(`/catalog/${encodeURIComponent(slug)}${q}`, { auth: false });
}

export async function getAdminCatalog(slug: string) {
  return request<CatalogItem[]>(`/admin/catalog/${encodeURIComponent(slug)}`);
}

export async function createAdminCatalogItem(
  slug: string,
  payload: { label: string; parentValue?: string; active?: boolean },
) {
  return request<CatalogItem>(`/admin/catalog/${encodeURIComponent(slug)}`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function updateAdminCatalogItem(
  slug: string,
  id: string,
  payload: { label?: string; parentValue?: string; sortOrder?: number; active?: boolean },
) {
  return request<CatalogItem>(`/admin/catalog/${encodeURIComponent(slug)}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function deleteAdminCatalogItem(slug: string, id: string) {
  return request<{ ok: boolean; id: string }>(
    `/admin/catalog/${encodeURIComponent(slug)}/${encodeURIComponent(id)}`,
    { method: 'DELETE' },
  );
}

export type AdminNotificationTemplate = {
  key: string;
  label: string;
  audience: 'CANDIDATE' | 'EMPLOYER';
  variables: string[];
  defaultTitle: string;
  defaultBody: string;
  title: string;
  body: string;
  active: boolean;
  customized: boolean;
  updatedAt: string | null;
};

export async function getAdminNotificationTemplates() {
  return request<AdminNotificationTemplate[]>('/admin/notification-templates');
}

export async function updateAdminNotificationTemplate(
  key: string,
  payload: { title: string; body: string; active?: boolean },
) {
  return request<AdminNotificationTemplate>(`/admin/notification-templates/${encodeURIComponent(key)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export async function resetAdminNotificationTemplate(key: string) {
  return request<AdminNotificationTemplate>(`/admin/notification-templates/${encodeURIComponent(key)}`, {
    method: 'DELETE',
  });
}

export type SkillCatalogEntry = { id: string; name: string; category: string };

export async function searchSkillCatalog(query: string) {
  return request<SkillCatalogEntry[]>(`/skills?query=${encodeURIComponent(query)}`, { auth: false });
}

export async function listAllPublicCities() {
  return request<import('@careerbridge/shared').LocationCity[]>('/locations/cities', { auth: false });
}

export async function getAdminAudit(query?: string) {
  const q = query ? `?query=${encodeURIComponent(query)}` : '';
  return request<Array<Record<string, unknown>>>(`/admin/audit${q}`);
}

export async function listPublicTestimonials(audience?: 'CANDIDATE' | 'EMPLOYER') {
  const q = audience ? `?audience=${audience}` : '';
  return request<
    Array<{
      id: string;
      audience: 'CANDIDATE' | 'EMPLOYER';
      rating: number;
      quote: string;
      displayName: string;
      headline: string | null;
      createdAt: string;
    }>
  >(`/testimonials${q}`, { auth: false });
}

export async function getPlatformStats() {
  return request<{
    passports: number;
    jobs: number;
    cities: number;
    updatedAt: string;
  }>('/platform/stats', { auth: false });
}

export async function requestDemo(payload: {
  name: string;
  companyName: string;
  workEmail: string;
  phone?: string;
  message?: string;
}) {
  return request<{ ok: boolean }>('/platform/demo-request', {
    method: 'POST',
    body: JSON.stringify(payload),
    auth: false,
  });
}

export async function submitPlanEnquiry(payload: {
  name: string;
  companyName: string;
  query: string;
  planName?: string;
}) {
  return request<{ ok: boolean }>('/platform/plan-enquiry', {
    method: 'POST',
    body: JSON.stringify(payload),
    auth: false,
  });
}

export async function getTestimonialPrompt() {
  return request<{
    source: string;
    audience: 'CANDIDATE' | 'EMPLOYER';
    title: string;
    subtitle: string;
  } | null>('/testimonials/me/prompt');
}

export async function dismissTestimonialPrompt(source: string) {
  return request('/testimonials/me/prompt/dismiss', {
    method: 'POST',
    body: JSON.stringify({ source }),
  });
}

export async function submitTestimonial(payload: {
  rating: number;
  quote: string;
  source?: string;
  displayName?: string;
  headline?: string;
}) {
  return request<{ id: string; status: string; message: string }>('/testimonials', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function getAdminTestimonials(status?: string) {
  const q = status ? `?status=${encodeURIComponent(status)}` : '';
  return request<
    Array<{
      id: string;
      audience: string;
      source: string;
      rating: number;
      quote: string;
      displayName: string | null;
      headline: string | null;
      status: string;
      rejectReason: string | null;
      reviewedAt: string | null;
      createdAt: string;
      user: {
        email: string | null;
        phone: string;
        userType: string;
        name: string | null;
        company: string | null;
      };
    }>
  >(`/admin/testimonials${q}`);
}

export async function reviewAdminTestimonial(
  id: string,
  action: 'APPROVE' | 'REJECT',
  rejectReason?: string,
) {
  return request(`/admin/testimonials/${id}/review`, {
    method: 'POST',
    body: JSON.stringify({ action, rejectReason }),
  });
}

export type ReferralDashboard = {
  referralCode: string;
  sharePath: string;
  referrerKind: 'FRESHER' | 'EXPERIENCED';
  rules: {
    fresherBatchSize: number;
    experiencedBatchSize: number;
    fresherPointsPerBatch: number;
    experiencedPointsPerBatch: number;
    pointsPerBatch: number;
    pointsToPayoutEligible: number;
  };
  stats: {
    approvedReferrals: number;
    pointsBalance: number;
    pointsToPayoutEligible: number;
    referralsNeededForNextBatch: number;
    payoutEligible: boolean;
  };
  referrals: Array<{
    id: string;
    status: string;
    submittedAt: string;
    approvedAt: string | null;
    referredName: string;
    referredPhoneMasked: string;
  }>;
  ledger: Array<{
    id: string;
    type: string;
    points: number;
    reference: string | null;
    notes: string | null;
    createdAt: string;
  }>;
  payouts: Array<{
    id: string;
    upiId: string;
    pointsAtRequest: number;
    status: string;
    paymentReference: string | null;
    paidAt: string | null;
    createdAt: string;
  }>;
  pendingPayout: {
    id: string;
    upiId: string;
    pointsAtRequest: number;
    createdAt: string;
  } | null;
};

export async function getReferralDashboard() {
  return request<ReferralDashboard>('/referrals/me');
}

export async function submitReferralPayout(upiId: string) {
  return request('/referrals/me/payout', {
    method: 'POST',
    body: JSON.stringify({ upiId }),
  });
}

export async function validateReferralCode(code: string) {
  return request<{ valid: boolean; referralCode?: string; referrerName?: string }>(
    `/referrals/validate/${encodeURIComponent(code)}`,
  );
}

export type AdminReferralsBoard = {
  campaign: {
    id: string;
    name: string;
    fresherBatchSize: number;
    experiencedBatchSize: number;
    fresherPointsPerBatch: number;
    experiencedPointsPerBatch: number;
    pointsPerBatch: number;
    pointsToPayoutEligible: number;
    status: string;
  };
  referrals: Array<{
    id: string;
    status: string;
    referralCode: string;
    submittedAt: string;
    approvedAt: string | null;
    fraudFlag: boolean;
    rejectionReason: string | null;
    referrer: { id: string; name: string; phone: string | null; kind: string };
    referred: { id: string; name: string; phone: string | null };
    rewardStatus: string | null;
  }>;
  payouts: Array<{
    id: string;
    status: string;
    upiId: string;
    pointsAtRequest: number;
    paymentReference: string | null;
    adminNote: string | null;
    paidAt: string | null;
    createdAt: string;
    referrer: { id: string; name: string; phone: string | null; email: string | null };
  }>;
};

export async function getAdminReferrals(params?: { status?: string; payoutStatus?: string }) {
  const qs = new URLSearchParams();
  if (params?.status) qs.set('status', params.status);
  if (params?.payoutStatus) qs.set('payoutStatus', params.payoutStatus);
  const q = qs.toString() ? `?${qs}` : '';
  return request<AdminReferralsBoard>(`/admin/referrals${q}`);
}

export async function reviewAdminReferral(
  id: string,
  action: 'APPROVE' | 'REJECT' | 'HOLD',
  reason?: string,
) {
  return request(`/admin/referrals/${id}/review`, {
    method: 'POST',
    body: JSON.stringify({ action, reason }),
  });
}

export async function reviewAdminReferralPayout(
  id: string,
  action: 'PAID' | 'REJECT',
  opts?: { paymentReference?: string; adminNote?: string },
) {
  return request(`/admin/referrals/payouts/${id}/review`, {
    method: 'POST',
    body: JSON.stringify({ action, ...opts }),
  });
}

export async function createAdminSkill(payload: { name: string; category: string; aliases?: string }) {
  return request('/admin/skills', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export async function adminListStates() {
  return request<
    Array<{
      id: string;
      name: string;
      code: string | null;
      active: boolean;
      _count: { cities: number };
    }>
  >('/admin/states');
}

export async function adminCreateState(payload: { name: string; code?: string }) {
  return request('/admin/states', { method: 'POST', body: JSON.stringify(payload) });
}

export async function adminUpdateState(
  id: string,
  payload: { name?: string; code?: string; active?: boolean },
) {
  return request(`/admin/states/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
}

export async function adminDeleteState(id: string) {
  return request(`/admin/states/${id}`, { method: 'DELETE' });
}

export async function adminListCities(stateId?: string) {
  const q = stateId ? `?stateId=${encodeURIComponent(stateId)}` : '';
  return request<
    Array<{
      id: string;
      name: string;
      active: boolean;
      stateId: string;
      state: { id: string; name: string; code: string | null };
    }>
  >(`/admin/cities${q}`);
}

export async function adminCreateCity(payload: { stateId: string; name: string }) {
  return request('/admin/cities', { method: 'POST', body: JSON.stringify(payload) });
}

export async function adminUpdateCity(
  id: string,
  payload: { name?: string; stateId?: string; active?: boolean },
) {
  return request(`/admin/cities/${id}`, { method: 'PATCH', body: JSON.stringify(payload) });
}

export async function adminDeleteCity(id: string) {
  return request(`/admin/cities/${id}`, { method: 'DELETE' });
}

export async function logout() {
  try {
    const refreshToken = getRefreshToken();
    if (refreshToken || getAccessToken()) {
      await request('/auth/logout', {
        method: 'POST',
        body: JSON.stringify({ refreshToken }),
      });
    }
  } catch {
    // Always clear local session even if the API is down or the token already expired.
  } finally {
    clearSession();
  }
}

async function refreshSession() {
  const refreshToken = getRefreshToken();
  if (!refreshToken) {
    clearSession();
    return false;
  }
  try {
    const session = await request<AuthSession>('/auth/refresh', {
      method: 'POST',
      auth: false,
      body: JSON.stringify({ refreshToken }),
    });
    saveSession(session);
    return true;
  } catch {
    clearSession();
    return false;
  }
}

// ---------------------------------------------------------------------------------------------- WhatsApp campaigns (Admin ? Send)

const CAMPAIGNS = '/admin/whatsapp-campaigns';

export type CampaignFilterParams = {
  preset?: string;
  from?: string;
  to?: string;
  status?: string;
  search?: string;
  mine?: boolean;
  page?: number;
  pageSize?: number;
};

export async function getCampaignConfig() {
  return request<CampaignConfig>(`${CAMPAIGNS}/config`);
}

export async function getCampaignOverview(params: CampaignFilterParams) {
  return request<CampaignOverview>(`${CAMPAIGNS}/overview${buildQuery({ preset: params.preset, from: params.from, to: params.to, mine: params.mine })}`);
}

export async function listCampaigns(params: CampaignFilterParams) {
  return request<CampaignListResult>(`${CAMPAIGNS}${buildQuery({ ...params })}`);
}

export async function getCampaign(id: string) {
  return request<CampaignDetail>(`${CAMPAIGNS}/${encodeURIComponent(id)}`);
}

export async function uploadCampaignFile(file: File, options: { defaultCountry?: string; idempotencyKey: string }) {
  const form = new FormData();
  if (options.defaultCountry) form.append('defaultCountry', options.defaultCountry);
  form.append('file', file);
  return request<CampaignDetail>(CAMPAIGNS, {
    method: 'POST',
    body: form,
    headers: { 'Idempotency-Key': options.idempotencyKey },
  });
}

export type ConfigureCampaignPayload = {
  phoneColumn?: string;
  nameColumn?: string | null;
  emailColumn?: string | null;
  defaultCountry?: string;
  templateId?: string | null;
  variables?: Record<string, VariableSpecInput> | null;
};

export async function configureCampaign(id: string, payload: ConfigureCampaignPayload) {
  return request<CampaignDetail>(`${CAMPAIGNS}/${encodeURIComponent(id)}/configure`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function getCampaignPreview(id: string) {
  return request<CampaignPreview>(`${CAMPAIGNS}/${encodeURIComponent(id)}/preview`);
}

export async function confirmCampaign(
  id: string,
  payload: { name: string; consentAttested?: boolean },
  idempotencyKey: string,
) {
  return request<CampaignDetail>(`${CAMPAIGNS}/${encodeURIComponent(id)}/confirm`, {
    method: 'POST',
    headers: { 'Idempotency-Key': idempotencyKey },
    body: JSON.stringify({ ...payload, confirmSend: true }),
  });
}

export async function campaignAction(id: string, action: 'pause' | 'resume' | 'cancel' | 'requeue-uncertain') {
  // Re-queueing unknown-outcome messages can duplicate them; the API insists on an explicit flag (the UI asks first).
  const body = action === 'requeue-uncertain' ? { confirmDuplicateRisk: true } : {};
  return request<unknown>(`${CAMPAIGNS}/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: JSON.stringify(body) });
}

export async function discardCampaignDraft(id: string) {
  return request<{ discarded: boolean }>(`${CAMPAIGNS}/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function listCampaignRecipients(
  id: string,
  params: { filter?: string; search?: string; page?: number; pageSize?: number },
) {
  return request<RecipientListResult>(`${CAMPAIGNS}/${encodeURIComponent(id)}/recipients${buildQuery({ ...params })}`);
}

export async function getRecipientEvents(id: string, recipientId: string) {
  return request<{ items: RecipientEvent[] }>(
    `${CAMPAIGNS}/${encodeURIComponent(id)}/recipients/${encodeURIComponent(recipientId)}/events`,
  );
}

async function downloadCampaignFile(path: string, fallbackName: string) {
  const file = await fetchCampaignFile(path, fallbackName, {
    fetch: (url, init) => fetch(url, init),
    baseUrl: API_URL,
    token: getAccessToken(),
    refreshToken: async () => ((await refreshSession()) ? getAccessToken() : null),
  });
  saveBlobFile(file.blob, file.fileName);
  return file.fileName;
}

export function downloadCampaignSample() {
  return downloadCampaignFile(`${CAMPAIGNS}/sample-file`, 'careerbridge-whatsapp-campaign-sample.xlsx');
}

export function downloadCampaignValidationReport(id: string) {
  return downloadCampaignFile(`${CAMPAIGNS}/${encodeURIComponent(id)}/validation-report`, 'campaign-validation-report.xlsx');
}

export function downloadCampaignReport(id: string, kind: CampaignExportKind) {
  return downloadCampaignFile(`${CAMPAIGNS}/${encodeURIComponent(id)}/export/${kind}`, `campaign-${kind}-report.xlsx`);
}

/** "Download Filtered Report": every campaign recipient matching the history filters, not just the visible page. */
export function downloadFilteredCampaignReport(params: CampaignFilterParams, kind: CampaignExportKind = 'complete') {
  return downloadCampaignFile(
    `${CAMPAIGNS}/export${buildQuery({ kind, preset: params.preset, from: params.from, to: params.to, status: params.status, search: params.search, mine: params.mine })}`,
    'campaign-filtered-report.xlsx',
  );
}

// Super Admin only (the API enforces this; the UI merely hides the panels from others).
export async function listCampaignTemplates() {
  return request<TemplateListResult>(`${CAMPAIGNS}/templates`);
}

export async function syncCampaignTemplate(id: string) {
  return request<{ synced: boolean; reason?: string; message?: string; metaStatus?: string; template: CampaignTemplate }>(
    `${CAMPAIGNS}/templates/${encodeURIComponent(id)}/sync`,
    { method: 'POST', body: JSON.stringify({}) },
  );
}

export async function updateCampaignTemplate(id: string, payload: Record<string, unknown>) {
  return request<CampaignTemplate>(`${CAMPAIGNS}/templates/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(payload),
  });
}

export async function activateCampaignTemplate(id: string, confirmManualApproval: boolean) {
  return request<CampaignTemplate>(`${CAMPAIGNS}/templates/${encodeURIComponent(id)}/activate`, {
    method: 'POST',
    body: JSON.stringify({ confirmManualApproval }),
  });
}

export async function deactivateCampaignTemplate(id: string) {
  return request<CampaignTemplate>(`${CAMPAIGNS}/templates/${encodeURIComponent(id)}/deactivate`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
}

export async function getCampaignSettings() {
  return request<CampaignSettings>(`${CAMPAIGNS}/settings`);
}

export async function updateCampaignSettings(payload: Partial<Omit<CampaignSettings, 'batchSize'>>) {
  return request<CampaignSettings>(`${CAMPAIGNS}/settings`, { method: 'PATCH', body: JSON.stringify(payload) });
}

export async function getCampaignOperations() {
  return request<CampaignOperations>(`${CAMPAIGNS}/operations`);
}

export async function recoverCampaigns() {
  return request<unknown>(`${CAMPAIGNS}/operations/recover`, { method: 'POST', body: JSON.stringify({}) });
}

export async function listCampaignSuppressions(params: { search?: string; page?: number; pageSize?: number }) {
  return request<{ total: number; items: SuppressionRow[] }>(`${CAMPAIGNS}/suppressions${buildQuery({ ...params })}`);
}

export async function addCampaignSuppression(phone: string, note?: string) {
  return request<unknown>(`${CAMPAIGNS}/suppressions`, { method: 'POST', body: JSON.stringify({ phone, note: note || undefined }) });
}

export async function removeCampaignSuppression(id: string) {
  return request<unknown>(`${CAMPAIGNS}/suppressions/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function createCampaignTemplate(payload: { name: string; language: string; category?: string }) {
  return request<CampaignTemplate>(`${CAMPAIGNS}/templates`, { method: 'POST', body: JSON.stringify(payload) });
}

