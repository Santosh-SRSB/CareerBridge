import { MASTER_JOB_ROLES } from './job-categories-and-skills';
import { NON_TECH_JOB_CATEGORIES, TECH_JOB_CATEGORIES } from './marketplace';

const BASE_JOB_ROLE_CATALOG: Record<string, string[]> = {
  IT: [
    'Full Stack Developer',
    'Frontend Developer',
    'Backend Developer',
    'Software Developer',
    'Software Engineer',
    'Data Analyst',
    'DevOps Engineer',
    'QA Engineer',
    'Mobile App Developer',
    'React Developer',
    'Java Developer',
    'Python Developer',
  ],
  FINANCE: ['Accountant', 'Financial Analyst', 'Accounts Executive', 'Auditor', 'Tax Consultant', 'Finance Executive'],
  HR: ['HR Executive', 'Talent Acquisition', 'HR Generalist', 'People Operations', 'Recruiter'],
  SALES: ['Sales Executive', 'Business Development Executive', 'Account Manager', 'Retail Associate'],
  MARKETING: ['Marketing Executive', 'Digital Marketing Executive', 'Content Marketer', 'Brand Executive'],
  GENERAL: ['Customer Service Executive', 'Front Office Executive', 'Business Analyst', 'Operations Executive'],
};

export function categorizeRole(role: string): keyof typeof BASE_JOB_ROLE_CATALOG {
  const blob = role.toLowerCase();
  // Non-IT hiring / BD / sales titles win over incidental IT keywords in a JD.
  if (
    /\b(talent acquisition|recruiter|recruitment|human resource|\bhr\b|business development|bde|bdm|sales executive|inside sales|field sales|account manager|key account)\b/.test(
      blob,
    )
  ) {
    if (/\b(talent acquisition|recruiter|recruitment|human resource|\bhr\b)\b/.test(blob)) return 'HR';
    return 'SALES';
  }
  if (MARKETING_ROLE_RE.test(blob) && !STRONG_TECH_ROLE_RE.test(blob)) return 'MARKETING';
  if (FINANCE_ROLE_RE.test(blob) && !STRONG_TECH_ROLE_RE.test(blob)) return 'FINANCE';
  // Field / plant / site engineering and technician roles are not software jobs.
  if (NON_SOFTWARE_ENGINEERING_RE.test(blob) && !STRONG_TECH_ROLE_RE.test(blob)) return 'GENERAL';
  if (
    /\b(software|developer|engineer|devops|sre|qa|sdet|test automation|data scientist|data engineer|ml engineer|ai engineer|cloud|cyber|security|architect|scrum|cto|it support|ui\/ux|ux designer)\b/.test(
      blob,
    )
  ) {
    return 'IT';
  }
  if (FINANCE_ROLE_RE.test(blob)) return 'FINANCE';
  if (/\b(hr|human resources?|talent|recruit\w*|chro)\b/.test(blob)) return 'HR';
  if (/\b(sales|business development|account manager|customer success|customer support|telecaller|telesales)\b/.test(blob)) {
    return 'SALES';
  }
  if (MARKETING_ROLE_RE.test(blob)) return 'MARKETING';
  return 'GENERAL';
}

const MARKETING_ROLE_RE =
  /\b(marketing|marketer|market|seo|sem|social media|content writer|content writing|content|brand|branding|copywriter|performance marketing)\b/;
const FINANCE_ROLE_RE =
  /\b(finance|financial|account|accounts|accountant|accounting|payroll|cfo|procurement|tax|taxation|audit|auditor|ca|ca finalist|ca inter|chartered accountant|cma|gst|tally|bookkeeper|bookkeeping)\b/;
const STRONG_TECH_ROLE_RE =
  /\b(software|developer|devops|sre|sdet|data scientist|data engineer|ml engineer|ai engineer|full stack|frontend|front end|backend|back end|programmer)\b/;
const NON_SOFTWARE_ENGINEERING_RE =
  /\b(field engineer|field service|service engineer|site engineer|maintenance engineer|electrical engineer|mechanical engineer|civil engineer|production engineer|technician|electrician|mechanic|security guard)\b/;
/** Job titles that are clearly non-software work even when the saved category says Technology. */
const NON_IT_OPERATIONS_RE =
  /\b(delivery|driver|rider|courier|logistics|warehouse|picker|packer|loader|office boy|peon|housekeeping|security guard|guard|field|technician|electrician|plumber|mechanic|cook|chef|waiter|steward|receptionist|front office|nurse|teacher|tutor|cashier|store keeper|storekeeper|helper|operator|data entry)\b/;

const CATEGORY_HINTS: Array<[RegExp, string]> = [
  [/\b(customer service|customer support|call cent(er|re)|bpo|voice process|chat process)\b/, 'Customer Service'],
  [/\b(delivery|driver|rider|courier|logistics|warehouse|picker|packer|loader|dispatch)\b/, 'Delivery/Logistics'],
  [/\b(teacher|tutor|faculty|lecturer|trainer|professor)\b/, 'Education'],
  [/\b(nurse|doctor|pharmacist|lab technician|medical|healthcare|caretaker)\b/, 'Healthcare'],
  [/\b(chef|cook|waiter|steward|housekeeping|hotel|restaurant|barista)\b/, 'Hospitality'],
  [/\b(retail|cashier|store keeper|storekeeper|store manager|shop)\b/, 'Retail'],
  [/\b(receptionist|front office|office boy|office assistant|admin|administrative|data entry|back office|peon)\b/, 'Office/Admin'],
  [/\b(technician|service engineer|field engineer|field service|mechanic|electrician|production|factory|machine operator|plant|assembly)\b/, 'Manufacturing'],
  [/\b(data analyst|data scientist|business intelligence|power bi|analytics)\b/, 'Data / Analytics'],
  [/\b(qa|tester|testing|sdet|test automation)\b/, 'QA / Testing'],
  [/\b(it support|desktop support|helpdesk|help desk|system administrator|network administrator)\b/, 'IT Support'],
  [/\b(cyber|security analyst|soc analyst|penetration)\b/, 'Cybersecurity'],
  [/\b(ui\/ux|ux designer|ui designer|product designer|product manager)\b/, 'Product / Design'],
];

const FAMILY_CATEGORY: Record<string, string> = {
  IT: 'Software Development',
  HR: 'Human Resources',
  SALES: 'Sales',
  FINANCE: 'Finance / Accounting',
  MARKETING: 'Marketing',
};

/** Best-guess job category for a title, or null when the title gives no clear signal. */
export function suggestJobCategory(title: string | null | undefined): string | null {
  const blob = String(title || '').toLowerCase().trim();
  if (!blob) return null;
  const family = categorizeRole(blob);
  if (family === 'HR' || family === 'SALES' || family === 'FINANCE' || family === 'MARKETING') {
    if (family === 'SALES' && /\b(customer support|customer service)\b/.test(blob)) return 'Customer Service';
    return FAMILY_CATEGORY[family];
  }
  for (const [re, category] of CATEGORY_HINTS) {
    if (re.test(blob)) return category;
  }
  return family === 'IT' ? FAMILY_CATEGORY.IT : null;
}

/** Coarse hiring track used to keep IT talent pools off Non-IT jobs (and vice versa). */
export type CareerTrack = 'IT' | 'NON_IT';

const TECH_SKILL_RE =
  /\b(python|java|javascript|typescript|react|angular|vue|node\.?js|spring|django|flask|aws|azure|gcp|devops|docker|kubernetes|sql|mongodb|postgres|git|linux|c\+\+|golang|kotlin|swift|tensorflow|pytorch|machine learning|deep learning|ci\/cd|jenkins|gitlab|github actions|cloud computing)\b/gi;
const NON_TECH_SKILL_RE =
  /\b(sales|business development|recruitment|talent acquisition|staffing|hr generalist|payroll|accounting|bookkeeping|digital marketing|seo|content writing|customer service|retail|cashier|hospitality)\b/gi;

export function resolveCareerTrack(input: {
  title?: string | null;
  category?: string | null;
  interests?: string[];
  skills?: string[];
  experienceTitles?: string[];
}): CareerTrack {
  // Job title wins over a mis-tagged category (e.g. Talent Acquisition saved as Software Development).
  const titleCat = categorizeRole(String(input.title || ''));
  if (titleCat === 'HR' || titleCat === 'SALES' || titleCat === 'MARKETING' || titleCat === 'FINANCE') {
    return 'NON_IT';
  }
  if (titleCat === 'IT') return 'IT';
  if (NON_IT_OPERATIONS_RE.test(String(input.title || '').toLowerCase())) return 'NON_IT';

  const category = (input.category || '').trim();
  if ((TECH_JOB_CATEGORIES as readonly string[]).includes(category)) return 'IT';
  if ((NON_TECH_JOB_CATEGORIES as readonly string[]).includes(category)) return 'NON_IT';

  const blob = [
    input.title || '',
    ...(input.interests || []),
    ...(input.skills || []),
    ...(input.experienceTitles || []),
  ]
    .join(' ')
    .toLowerCase();

  const roleCat = categorizeRole(blob);
  if (roleCat === 'IT') return 'IT';
  if (roleCat === 'HR' || roleCat === 'SALES' || roleCat === 'MARKETING' || roleCat === 'FINANCE') {
    return 'NON_IT';
  }

  const techHits = (blob.match(TECH_SKILL_RE) || []).length;
  const nonTechHits = (blob.match(NON_TECH_SKILL_RE) || []).length;
  if (techHits >= 2 && techHits > nonTechHits) return 'IT';
  if (nonTechHits >= 1 && nonTechHits >= techHits) return 'NON_IT';
  return techHits >= 1 ? 'IT' : 'NON_IT';
}

/** Hard gate: IT jobs only show IT-track candidates; Non-IT jobs only show Non-IT-track candidates. */
export function careerTracksCompatible(
  job: { title?: string | null; category?: string | null },
  candidate: { interests?: string[]; skills?: string[]; experienceTitles?: string[] },
): boolean {
  const jobTrack = resolveCareerTrack({
    title: job.title,
    category: job.category,
  });
  const candidateTrack = resolveCareerTrack({
    interests: candidate.interests,
    skills: candidate.skills,
    experienceTitles: candidate.experienceTitles,
  });
  if (jobTrack !== candidateTrack) return false;
  return roleFamiliesCompatible(job, candidate);
}

type NonItFamily = 'HR' | 'SALES' | 'FINANCE' | 'MARKETING';
const NON_IT_FAMILIES: readonly NonItFamily[] = ['HR', 'SALES', 'FINANCE', 'MARKETING'];

const CATEGORY_FAMILY: Record<string, NonItFamily> = {
  'Human Resources': 'HR',
  Sales: 'SALES',
  'Finance / Accounting': 'FINANCE',
  Marketing: 'MARKETING',
};

function nonItFamilyOf(text: string): NonItFamily | null {
  const cat = categorizeRole(text);
  return (NON_IT_FAMILIES as readonly string[]).includes(cat) ? (cat as NonItFamily) : null;
}

/**
 * Inside Non-IT, keep HR / Sales / Finance / Marketing pools apart. Uses the job title (category only as
 * a fallback) and the candidate's stated interests + past job titles. Candidates with no clear family
 * stay eligible so thin profiles are not hidden.
 */
export function roleFamiliesCompatible(
  job: { title?: string | null; category?: string | null },
  candidate: { interests?: string[]; experienceTitles?: string[] },
): boolean {
  const jobFamily =
    nonItFamilyOf(String(job.title || '')) || CATEGORY_FAMILY[(job.category || '').trim()] || null;
  if (!jobFamily) return true;
  const candidateFamilies = new Set<NonItFamily>();
  for (const text of [...(candidate.interests || []), ...(candidate.experienceTitles || [])]) {
    const family = nonItFamilyOf(String(text || ''));
    if (family) candidateFamilies.add(family);
  }
  if (!candidateFamilies.size) return true;
  return candidateFamilies.has(jobFamily);
}

/** Minimum skills points (of 80) required to appear in a job talent pool. */
export const MIN_JOB_MATCH_SKILLS_POINTS = 16;

/** Unapplied talent-pool rows must hit at least this many of role / skills / experience / JD. */
export const MIN_UNAPPLIED_MATCH_DIMENSIONS = 2;

export type JobMatchDimensionInput = {
  roleCompatible: boolean;
  skillsPoints: number;
  experiencePoints: number;
  /** Location / language / category / role-title signals from the live JD. */
  jdSignals?: boolean;
};

export type JobMatchDimensionHits = {
  role: boolean;
  skills: boolean;
  experience: boolean;
  jd: boolean;
  count: number;
};

/** Count which of role / skills / experience / JD matched for a candidate vs a job. */
export function jobMatchDimensionHits(input: JobMatchDimensionInput): JobMatchDimensionHits {
  const role = Boolean(input.roleCompatible);
  const skills = Number(input.skillsPoints || 0) > 0;
  const experience = Number(input.experiencePoints || 0) > 0;
  const jd = Boolean(input.jdSignals);
  return {
    role,
    skills,
    experience,
    jd,
    count: [role, skills, experience, jd].filter(Boolean).length,
  };
}

/**
 * Unapplied pool gate: same career track (IT↔Non-IT), real posted-JD skill overlap,
 * and at least 2 of role / skills / experience / JD.
 */
export function passesUnappliedJobMatch(input: JobMatchDimensionInput): boolean {
  const hits = jobMatchDimensionHits(input);
  if (!hits.role) return false;
  // Location-only / experience-only must not fill Unapplied for the wrong job family.
  if (!hits.skills) return false;
  return hits.count >= MIN_UNAPPLIED_MATCH_DIMENSIONS;
}

function mergeCatalog(): Record<string, string[]> {
  const out: Record<string, string[]> = {
    IT: [...BASE_JOB_ROLE_CATALOG.IT],
    FINANCE: [...BASE_JOB_ROLE_CATALOG.FINANCE],
    HR: [...BASE_JOB_ROLE_CATALOG.HR],
    SALES: [...BASE_JOB_ROLE_CATALOG.SALES],
    MARKETING: [...BASE_JOB_ROLE_CATALOG.MARKETING],
    GENERAL: [...BASE_JOB_ROLE_CATALOG.GENERAL],
  };
  const seen = new Set<string>();
  for (const list of Object.values(out)) {
    for (const role of list) seen.add(role.toLowerCase());
  }
  for (const role of MASTER_JOB_ROLES) {
    const key = role.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out[categorizeRole(role)].push(role);
  }
  return out;
}

export const JOB_ROLE_CATALOG: Record<string, string[]> = mergeCatalog();

export type JobRoleCategory = keyof typeof JOB_ROLE_CATALOG;

export type JobRolesResponse = {
  /** Curated catalogue grouped by category. */
  catalog: Record<string, string[]>;
  /** Distinct titles of currently published jobs, most common first. */
  fromJobs: string[];
};

export function detectRoleCategory(interests: string[]): JobRoleCategory {
  const blob = interests.join(' ').toLowerCase();
  if (/\b(it|software|developer|engineer|tech|data|qa|devops)\b/.test(blob)) return 'IT';
  if (/\b(finance|account|caf|tax|audit|banking)\b/.test(blob)) return 'FINANCE';
  if (/\b(hr|human resource|talent|recruit)\b/.test(blob)) return 'HR';
  if (/\b(sales|bdm|business development|retail)\b/.test(blob)) return 'SALES';
  if (/\b(market|digital|seo|content|brand)\b/.test(blob)) return 'MARKETING';
  return 'GENERAL';
}

/** Unique, trimmed role names in first-seen order (case-insensitive). */
export function uniqueRoles(roles: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of roles) {
    const role = typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
    if (!role) continue;
    const key = role.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(role);
  }
  return out;
}
