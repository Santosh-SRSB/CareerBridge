import { Injectable } from '@nestjs/common';
import {
  ATS_JOB_MATCH_WEIGHTS,
  applyAtsMatchScoreGates,
  categorizeRole,
  experienceFitPercent,
  findStateForCity,
  normalizeCityName,
  SKILL_ASSESSMENT_MAX_QUESTIONS,
  SKILL_ASSESSMENT_RECORDED_COUNT,
  SKILL_ASSESSMENT_TYPED_COUNT,
  type InterviewFeedback,
  type JobMatch,
  type ResumeAnalysis,
  type ResumeContent,
  type SkillAssessmentFeedback,
} from '@careerbridge/shared';
import { analyzeResumeContent } from '@careerbridge/shared';

function pctOf(points: number, max: number): number {
  return max > 0 ? Math.round((points / max) * 100) : 0;
}

/** Accepts "City" or "City, State" and returns lower-cased city/state (state inferred from city). */
function splitPlace(rawCity: string | null | undefined, rawState?: string | null) {
  const [cityPart = '', statePart = ''] = String(rawCity || '')
    .split(',')
    .map((part) => part.trim());
  const city = CITY_LOCALITIES[cityPart.toLowerCase()] || normalizeCityName(cityPart);
  const state = (rawState || statePart || (city ? findStateForCity(city) : '')).trim();
  return { city: city.toLowerCase(), state: state.toLowerCase() };
}

/** Localities employers sometimes enter as the job "city"; scored as their parent city. */
const CITY_LOCALITIES: Record<string, string> = {
  'hsr layout': 'Bengaluru',
  koramangala: 'Bengaluru',
  whitefield: 'Bengaluru',
  'electronic city': 'Bengaluru',
  indiranagar: 'Bengaluru',
  marathahalli: 'Bengaluru',
  'btm layout': 'Bengaluru',
  jayanagar: 'Bengaluru',
  'jp nagar': 'Bengaluru',
  hebbal: 'Bengaluru',
  yelahanka: 'Bengaluru',
  bellandur: 'Bengaluru',
  andheri: 'Mumbai',
  powai: 'Mumbai',
};

export type MatchCandidate = {
  city: string | null;
  state?: string | null;
  careerInterests: string[];
  skills: string[];
  hasExperience: string | null;
  /** Years of experience (optional — improves experience scoring). */
  experienceYears?: number;
  /** Past / current job titles — used for role-title fit when the job has no skill list. */
  experienceTitles?: string[];
  hasEducation?: boolean;
  highestEducation?: string | null;
  educationCount?: number;
  hasResume?: boolean;
  /** Latest resume ATS readiness score 0–100. */
  resumeScore?: number | null;
  certifications?: string[];
  /** Spoken languages (e.g. English, Tamil). */
  languages?: string[];
};

const ROLE_TITLE_STOP = new Set([
  'the',
  'and',
  'for',
  'with',
  'job',
  'role',
  'position',
  'opening',
  'vacancy',
  'hiring',
  'junior',
  'senior',
  'associate',
  'executive',
]);

/** Short tech tokens that are valid skills even under 3 characters. */
const SHORT_SKILL_ALLOW = new Set(['c', 'c++', 'c#', 'r', 'go', 'js', 'ts', 'ui', 'ux', 'qa', 'hr']);

function normalizeSkill(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9+#.\s-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function skillTokens(raw: string): string[] {
  return normalizeSkill(raw)
    .split(/[\s,/|+-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .filter((t) => t.length >= 3 || SHORT_SKILL_ALLOW.has(t));
}

/**
 * True when candidate skill meaningfully matches a required/preferred skill.
 * Rejects naive substring traps like skill "C" matching "Client & Interview Coordination".
 */
export function skillsLooselyEqual(required: string, candidateSkill: string): boolean {
  const want = normalizeSkill(required);
  const have = normalizeSkill(candidateSkill);
  if (!want || !have) return false;
  if (want === have) return true;

  // Whole-phrase containment on word boundaries only (avoid "c" ⊂ "recruitment", "java" ⊂ "javascript").
  const minPhrase = 4;
  if (want.length >= minPhrase && have.length >= minPhrase) {
    if (containsWholePhrase(have, want) || containsWholePhrase(want, have)) return true;
  }

  const wantTokens = skillTokens(want);
  const haveTokens = new Set(skillTokens(have));
  if (!wantTokens.length || !haveTokens.size) return false;

  // Every distinctive required token must appear in the candidate skill line.
  // "Full-Cycle Recruitment" must not match "Python" or lone "C".
  return wantTokens.every((token) => haveTokens.has(token) || [...haveTokens].some((h) => tokenVariant(h, token)));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholePhrase(text: string, phrase: string): boolean {
  return new RegExp(`(^|[^a-z0-9+#])${escapeRegExp(phrase)}($|[^a-z0-9+#])`).test(text);
}

/** Same word with a short suffix ("react" ~ "reactjs", "express" ~ "express.js") — not "java" ~ "javascript". */
function tokenVariant(have: string, want: string): boolean {
  if (want.length < 4) return false;
  if (have.startsWith(want)) return have.length - want.length <= 3;
  if (want.startsWith(have) && have.length >= 4) return want.length - have.length <= 3;
  return false;
}

/** Count how many required skills are covered by the candidate skill list. */
export function countSkillOverlap(required: string[], candidateSkills: string[]): string[] {
  return required.filter((need) => candidateSkills.some((have) => skillsLooselyEqual(need, have)));
}

/** 0–100: how well interests / titles / skills match the job title (same-field token match). */
export function roleTitleFitPercent(
  jobTitle: string | null | undefined,
  corpus: string[],
): number {
  const title = String(jobTitle || '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
  if (!title) return 0;
  const fields = corpus.map((item) => item.toLowerCase().replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (!fields.length) return 0;
  if (fields.some((field) => field.includes(title) || (field.length >= 4 && title.includes(field)))) {
    return 100;
  }
  const tokens = title
    .split(/[^a-z0-9]+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 2 && !ROLE_TITLE_STOP.has(t));
  if (!tokens.length) return 0;
  // Require every distinctive title token in the same interest / experience / skill line
  // so "Service Engineer" does not match every "Software Engineer".
  if (fields.some((field) => tokens.every((token) => field.includes(token)))) {
    return 100;
  }
  return 0;
}

export type MatchJob = {
  city: string;
  state?: string | null;
  category: string;
  requiredSkills: string[];
  preferredSkills?: string[];
  experience: string | null;
  title?: string;
  /** Languages required or preferred for the role. */
  languages?: string[];
};

const QUESTIONS: Record<string, string[]> = {
  HR: [
    'Tell me about yourself.',
    'Why do you want this job?',
    'What is your greatest strength?',
    'Tell me about a challenge you faced at work or in studies.',
    'Where do you see yourself in two years?',
    'Why should we hire you?',
    'Do you prefer working in a team or alone? Why?',
    'What questions do you have for us?',
  ],
  CUSTOMER_SERVICE: [
    'Tell me about a time when you handled a difficult customer.',
    'How do you stay calm under pressure?',
    'A customer is angry about a delay. What do you do?',
    'How would you explain a policy the customer does not like?',
    'Describe a time you went the extra mile for someone.',
    'How do you handle more than one customer at once?',
    'What does good service mean to you?',
    'How would you deal with a complaint about a colleague?',
  ],
  SITUATIONAL: [
    'A teammate is not doing their share of work. What do you do?',
    'You made a mistake that a customer noticed. How do you handle it?',
    'Your manager asks you to stay late on a busy day. How do you respond?',
    'Two customers need help at the same time. Who do you help first?',
    'You do not know the answer to a customer question. What next?',
    'A process at work is slowing people down. How would you improve it?',
    'You disagree with your supervisor. How do you raise it?',
    'Tell me how you would prepare for your first week in this role.',
  ],
};

@Injectable()
export class IntelligenceService {
  match(candidate: MatchCandidate, job: MatchJob): JobMatch {
    const required = (job.requiredSkills || []).map((item) => String(item || '').trim()).filter(Boolean);
    const preferred = (job.preferredSkills || []).map((item) => String(item || '').trim()).filter(Boolean);
    const skills = (candidate.skills || []).map((item) => String(item || '').trim()).filter(Boolean);
    const overlap = countSkillOverlap(required, skills);
    const preferredOverlap = countSkillOverlap(preferred, skills);

    // Never award a free skills score — empty skill lists used to give everyone 70 and show all profiles.
    // Score from required/preferred overlap; fall back to same-field role-title fit when overlap is empty.
    const titleFit = roleTitleFitPercent(job.title, [
      ...candidate.careerInterests,
      ...candidate.skills,
      ...(candidate.experienceTitles || []),
    ]);
    const overlapScore = required.length
      ? Math.round((overlap.length / required.length) * 100)
      : preferred.length
        ? Math.round((preferredOverlap.length / preferred.length) * 100)
        : 0;
    const skillScore = overlap.length || preferredOverlap.length ? overlapScore : titleFit || overlapScore;

    const preferredSkillScore = preferred.length
      ? Math.round((preferredOverlap.length / preferred.length) * 100)
      : 0;

    const w = ATS_JOB_MATCH_WEIGHTS;
    const candidatePlace = splitPlace(candidate.city, candidate.state);
    const jobPlace = splitPlace(job.city, job.state);
    let locationPoints = 0;
    if (!jobPlace.city || /^remote$/i.test(jobPlace.city)) {
      locationPoints = w.location;
    } else if (candidatePlace.city && candidatePlace.city === jobPlace.city) {
      locationPoints = w.location;
    } else if (candidatePlace.state && candidatePlace.state === jobPlace.state) {
      locationPoints = Math.floor(w.location * 0.5);
    }
    const locationScore = pctOf(locationPoints, w.location);

    const categoryScore = candidate.careerInterests.some(
      (item) => item.toLowerCase() === job.category.toLowerCase(),
    )
      ? 100
      : 40;

    const years = candidate.experienceYears ?? 0;
    const hasExp =
      Boolean(candidate.hasExperience && candidate.hasExperience !== 'NO') || years > 0;
    const jobNeedsExp =
      Boolean(job.experience) &&
      job.experience !== 'NONE' &&
      !/fresher|0\s*[-–]\s*1|entry/i.test(job.experience || '');
    // No silent 100 when JD has no parseable band — treat as unscored (0 pts) so fresher≠senior.
    const expFit = experienceFitPercent(years, job.experience);
    const experiencePoints = Math.floor(((expFit ?? 0) / 100) * w.experience);
    const experienceScore = pctOf(experiencePoints, w.experience);

    const educationCount = candidate.educationCount ?? 0;
    const hasEducation =
      Boolean(candidate.hasEducation) ||
      educationCount > 0 ||
      Boolean(candidate.highestEducation?.trim());
    const educationScore = hasEducation ? 100 : 35;

    const resumeScore = candidate.resumeScore ?? 0;
    const hasResume = Boolean(candidate.hasResume) || resumeScore > 0;
    let resumeQualityScore = 25;
    if (hasResume) {
      resumeQualityScore = resumeScore > 0 ? Math.max(40, Math.min(100, resumeScore)) : 55;
    }

    const jobLanguages = (job.languages || []).map((item) => item.toLowerCase()).filter(Boolean);
    const candidateLanguages = (candidate.languages || []).map((item) => item.toLowerCase()).filter(Boolean);
    let languagePoints: number = w.language;
    if (jobLanguages.length) {
      const langOverlap = jobLanguages.filter((lang) =>
        candidateLanguages.some((item) => item.includes(lang) || lang.includes(item)),
      );
      languagePoints = Math.floor((langOverlap.length / jobLanguages.length) * w.language);
    }
    const languageScore = pctOf(languagePoints, w.language);

    // Points: Skills 80, Experience 5, Location 5, Language 5, Education 5.
    const skillsPoints = Math.floor((skillScore / 100) * w.skills);
    const educationPoints = Math.floor((educationScore / 100) * w.education);
    const rawScore = Math.min(
      100,
      skillsPoints + experiencePoints + locationPoints + languagePoints + educationPoints,
    );
    const score = applyAtsMatchScoreGates(rawScore, {
      skillsPoints,
      experiencePoints,
      locationPoints,
      languagePoints,
      educationPoints,
    });

    const gaps = required.filter((skill) => !overlap.includes(skill)).map(titleCase);
    const preferredGaps = preferred
      .filter((skill) => !preferredOverlap.includes(skill))
      .map(titleCase)
      .slice(0, 3);
    // Don't surface a tech category as FIT when the job title is clearly HR/Sales/etc.
    const titleRole = categorizeRole(job.title || '');
    const titleIsNonIt =
      titleRole === 'HR' ||
      titleRole === 'SALES' ||
      titleRole === 'MARKETING' ||
      titleRole === 'FINANCE';
    const categoryReason =
      categoryScore === 100 && !(titleIsNonIt && /software|technology|\bit\b/i.test(job.category || ''))
        ? job.category
        : '';
    const reasons = [
      overlap.length
        ? `${overlap.length} of ${required.length || overlap.length} required skills`
        : '',
      overlap.length ? overlap.slice(0, 3).map(titleCase).join(', ') : '',
      locationScore === 100 ? 'Location matches the job' : locationPoints > 0 ? 'Same state as the job' : '',
      categoryReason,
      educationScore === 100 ? 'Education on file' : '',
      jobLanguages.length && languageScore === 100 ? 'Language fit' : '',
      hasExp && jobNeedsExp && experienceScore === 100 ? 'Relevant experience' : '',
      hasResume && resumeQualityScore >= 70 ? 'Resume quality' : '',
      preferredOverlap.length
        ? preferredOverlap.slice(0, 2).map(titleCase).join(', ')
        : '',
    ].filter(Boolean);

    const recommendations = buildMatchRecommendations({
      gaps: [...gaps, ...preferredGaps.filter((g) => !gaps.includes(g))],
      jobTitle: job.title || job.category,
      hasExperience: hasExp,
      jobNeedsExp,
      hasEducation,
      hasResume,
      resumeQualityScore,
      locationScore,
      certifications: candidate.certifications || [],
    });

    return {
      score,
      skillScore,
      experienceScore,
      educationScore,
      locationScore,
      languageScore,
      preferredSkillScore,
      resumeQualityScore,
      categoryScore,
      reasons,
      gaps: [...gaps, ...preferredGaps.filter((g) => !gaps.includes(g))],
      recommendations,
    };
  }

  analyzeResume(content: ResumeContent): ResumeAnalysis {
    return analyzeResumeContent(content);
  }

  buildResumeContent(input: {
    fullName: string;
    city: string | null;
    phone: string | null;
    language: string | null;
    skills: string[];
    education: ResumeContent['education'];
    experiences: ResumeContent['experiences'];
    targetJobTitle?: string;
  }): ResumeContent {
    const target = input.targetJobTitle || 'entry-level';
    const city = input.city || 'your city';
    const skillLine = input.skills.slice(0, 3).join(', ') || 'strong communication';
    return {
      fullName: input.fullName,
      city: input.city,
      phone: input.phone,
      summary: `${input.fullName} is looking for ${target} opportunities in ${city}. Skilled in ${skillLine} and ready to learn quickly on the job.`,
      skills: input.skills,
      education: input.education,
      experiences: input.experiences,
      languages: input.language ? [input.language] : [],
    };
  }

  questions(type: string): string[] {
    return QUESTIONS[type] || QUESTIONS.HR;
  }

  skillAssessmentQuestions(skills: string[], _resumeScore: number) {
    const picked = padSkillKeys(pickSkillKeys(skills), SKILL_ASSESSMENT_TYPED_COUNT);
    const questions: StoredSkillQuestion[] = [];
    const usedPrompts = new Set<string>();
    for (const skill of picked.slice(0, SKILL_ASSESSMENT_TYPED_COUNT)) {
      const item = pickObjectiveQuestion(skill, usedPrompts);
      usedPrompts.add(item.prompt);
      questions.push({
        kind: 'MCQ',
        prompt: item.prompt,
        skill: prettySkill(skill),
        options: item.options,
        correctIndex: item.correctIndex,
      });
    }
    for (const skill of padSkillKeys(picked, SKILL_ASSESSMENT_RECORDED_COUNT).slice(0, SKILL_ASSESSMENT_RECORDED_COUNT)) {
      questions.push({
        kind: 'SPOKEN',
        prompt: SPOKEN_PROMPTS[skill] || `Record your answer: how you used ${prettySkill(skill)} at work, college, or in a project.`,
        skill: prettySkill(skill),
        options: [],
      });
    }
    return questions.slice(0, SKILL_ASSESSMENT_MAX_QUESTIONS);
  }

  scoreSpokenClip(input: {
    text?: string;
    hasVideo: boolean;
    hasAudio: boolean;
    hasVoice: boolean;
    durationMs: number;
    byteLength: number;
  }) {
    if (!input.hasVideo || !input.hasAudio || !input.hasVoice || input.durationMs < 8000 || input.byteLength < 40_000) {
      return 0;
    }
    return scoreSpokenAnswer(input.text || '', true, input.durationMs, true);
  }

  scoreSkillAssessment(questions: StoredSkillQuestion[], answers: StoredSkillAnswer[]): SkillAssessmentFeedback {
    const results = questions.map((item, index) => {
      const answer = answers[index];
      const kind = normalizeQuestionKind(item);
      if (kind === 'MCQ') {
        return {
          prompt: item.prompt,
          skill: item.skill,
          kind: 'MCQ' as const,
          correct: Boolean(answer) && answer.selectedIndex === item.correctIndex,
        };
      }
      if (kind === 'SPOKEN') {
        const spokenScore =
          typeof answer?.score === 'number'
            ? answer.score
            : scoreSpokenAnswer(
                answer?.text || '',
                Boolean(answer?.hasAudio),
                answer?.durationMs || 0,
                Boolean(answer?.hasVoice),
              );
        return {
          prompt: item.prompt,
          skill: item.skill,
          kind: 'SPOKEN' as const,
          correct: spokenScore >= 60,
        };
      }
      if (kind === 'TYPED' && typeof answer?.selectedIndex !== 'number') {
        return {
          prompt: item.prompt,
          skill: item.skill,
          kind: 'TYPED' as const,
          correct: scoreTypedAnswer(answer?.text || '') >= 60,
        };
      }
      return {
        prompt: item.prompt,
        skill: item.skill,
        kind: 'MCQ' as const,
        correct: Boolean(answer) && answer.selectedIndex === item.correctIndex,
      };
    });
    const correct = results.filter((item) => item.correct).length;
    const score = questions.length ? Math.round((correct / questions.length) * 100) : 0;
    const strongSkills = [...new Set(results.filter((item) => item.correct).map((item) => item.skill))];
    const weakSkills = [...new Set(results.filter((item) => !item.correct).map((item) => item.skill))];
    return {
      score,
      correct,
      total: questions.length,
      strengths: strongSkills.length
        ? strongSkills.map((skill) => `You did well on ${skill}.`)
        : ['No strong answers this round. Tick the best option and speak clearly next time.'],
      improvements: weakSkills.length
        ? weakSkills.map((skill) => `Practise ${skill}. Tick the best option, and speak clearly on camera.`)
        : ['Keep practising so these answers stay sharp.'],
      results,
    };
  }

  scoreHumanMock(input: {
    durationMs: number;
    hadVideo: boolean;
    hadVoice: boolean;
    interviewerJoined: boolean;
    transcript?: string;
    jobRole?: string;
  }): InterviewFeedback {
    const seconds = Math.max(0, Math.round(input.durationMs / 1000));
    const text = (input.transcript || '').trim();
    const words = text.split(/\s+/).filter(Boolean);
    const lower = text.toLowerCase();
    if (!input.hadVideo || seconds < 15 || (!input.hadVoice && words.length < 8)) {
      return {
        score: 0,
        communication: 0,
        structure: 12,
        relevance: 10,
        confidence: 0,
        strengths: [],
        improvements: [
          'Keep the camera on, speak clearly, and stay in the room long enough for a transcript.',
          'We score from what you said. Video is not stored.',
        ],
      };
    }
    const starHits = ['situation', 'task', 'action', 'result', 'example', 'because', 'learned', 'team', 'customer', 'handled'].filter(
      (word) => lower.includes(word),
    ).length;
    const roleHits = (input.jobRole || '')
      .toLowerCase()
      .split(/\s+/)
      .filter((word) => word.length > 3 && lower.includes(word)).length;
    const fillers = (lower.match(/\b(um|uh|like|you know)\b/g) || []).length;
    const communication = clamp(Math.round(Math.min(36, words.length / 3) + (input.hadVoice ? 18 : 8) + Math.min(18, seconds / 12)));
    const structure = clamp(38 + starHits * 8 + (words.length > 60 ? 10 : 0));
    const relevance = clamp(42 + roleHits * 12 + (input.interviewerJoined ? 8 : 0) + (words.length > 40 ? 10 : 0));
    const confidence = clamp(62 - fillers * 4 + Math.min(22, seconds / 18) + (input.hadVoice ? 8 : 0));
    const score = clamp(Math.round(communication * 0.3 + structure * 0.25 + relevance * 0.25 + confidence * 0.2));
    const strengths = [
      words.length >= 30 ? 'Your transcript shows you spoke in full answers.' : 'You stayed in the live room and we captured speech.',
      starHits >= 2 ? 'You used examples or a situation–action–result shape.' : input.interviewerJoined
        ? 'The interviewer joined the CareerBridge room.'
        : 'You completed a live practice in the CareerBridge room.',
    ];
    const improvements = [
      words.length < 40 ? 'Say more in your own words so the transcript can show your thinking.' : 'Keep answers structured: situation, action, result.',
      roleHits < 1 && input.jobRole
        ? `Name the ${input.jobRole} work more clearly in your answers.`
        : 'The live video was discarded. This score is from your transcript.',
    ];
    return { score, communication, structure, relevance, confidence, strengths, improvements };
  }

  /** Rule-based skill extraction from job text (AI-ready hook). */
  extractSkillsFromJobText(input: {
    title: string;
    description: string;
    requiredSkills?: string[];
    preferredSkills?: string[];
  }) {
    const known = [
      'react',
      'node.js',
      'nodejs',
      'javascript',
      'typescript',
      'python',
      'java',
      'sql',
      'aws',
      'customer service',
      'sales',
      'excel',
      'html',
      'css',
      'data entry',
      'full-cycle recruitment',
      'full cycle recruitment',
      'candidate sourcing',
      'talent acquisition',
      'recruitment',
      'interview coordination',
      'client coordination',
    ];
    const blob = `${input.title} ${input.description} ${(input.requiredSkills || []).join(' ')}`.toLowerCase();
    // Scan the posted title + description only; stored skills are already kept verbatim below.
    const jdText = `${input.title} ${input.description}`.toLowerCase();
    const found = known.filter((skill) => containsWholePhrase(jdText, skill.replace('.js', '')));
    // Title/role hints so a thin or mis-tagged JD still surfaces the right talent pool.
    const titleHints: Array<[RegExp, string[]]> = [
      [/\bfront[\s-]?end|react developer|ui developer|web developer\b/i, ['React', 'JavaScript', 'HTML', 'CSS', 'TypeScript']],
      [/\bback[\s-]?end|node\.?js developer|api developer\b/i, ['Node.js', 'JavaScript', 'SQL', 'API']],
      [/\bfull[\s-]?stack\b/i, ['React', 'JavaScript', 'Node.js', 'HTML', 'CSS', 'SQL']],
      [/\b(software|java) developer|software engineer\b/i, ['Java', 'JavaScript', 'SQL']],
      [/\bpython developer|django|flask|fastapi\b/i, ['Python', 'SQL']],
      [/\bdata analyst|data scientist\b/i, ['SQL', 'Python', 'Excel']],
      [/\bdevops|sre\b/i, ['AWS', 'Docker', 'Linux']],
      [/\bqa|sdet|test automation\b/i, ['JavaScript', 'Java', 'SQL']],
      [/\btalent acquisition|recruiter|recruitment\b/i, ['Talent Acquisition', 'Recruitment', 'LinkedIn', 'Naukri']],
      [/\bdigital marketing|seo|content marketer\b/i, ['SEO']],
      [/\bsales executive|business development\b/i, ['Sales']],
    ];
    const fromTitle: string[] = [];
    // Title only: a BD job that mentions "recruitment sales" must not inherit recruiter skills.
    for (const [re, skills] of titleHints) {
      if (re.test(input.title || '')) fromTitle.push(...skills);
    }
    const seenSkills = new Set<string>();
    const normalized = [
      ...(input.requiredSkills || []).map((item) => item.trim()).filter(Boolean),
      ...found.map((item) => titleCase(item === 'nodejs' ? 'Node.js' : item)),
      ...fromTitle,
    ].filter((skill) => {
      const key = skill.toLowerCase();
      if (seenSkills.has(key)) return false;
      seenSkills.add(key);
      return true;
    });
    const yearsMatch = blob.match(/(\d+)\+?\s*(?:years|yrs)/);
    return {
      requiredSkills: normalized.slice(0, 12),
      preferredSkills: (input.preferredSkills || []).map((item) => item.trim()).filter(Boolean),
      experienceYearsMin: yearsMatch ? Number(yearsMatch[1]) : 0,
      interviewReadinessMin: 50,
      extractionRaw: {
        method: 'rule_based_v1',
        matchedTerms: found,
        titleHints: fromTitle,
      },
    };
  }

  interviewReadinessScore(input: {
    interviewScores: number[];
    hasResume: boolean;
    profileCompletion: number;
  }) {
    const bestInterview = input.interviewScores.length ? Math.max(...input.interviewScores) : 0;
    const resumeBoost = input.hasResume ? 15 : 0;
    const profileBoost = Math.round((input.profileCompletion / 100) * 20);
    return clamp(Math.round(bestInterview * 0.65 + resumeBoost + profileBoost));
  }

  scoreInterview(answers: string[]): InterviewFeedback {
    const text = answers.join(' ').toLowerCase();
    const words = text.split(/\s+/).filter(Boolean).length;
    const hasExample = /example|once|when i|customer|because/.test(text);
    const communication = clamp(55 + Math.min(30, Math.floor(words / 12)));
    const structure = hasExample ? 78 : 62;
    const relevance = /customer|team|learn|service|job/.test(text) ? 80 : 64;
    const confidence = words > 80 ? 72 : 60;
    const score = Math.round((communication + structure + relevance + confidence) / 4);
    return {
      score,
      communication,
      structure,
      relevance,
      confidence,
      strengths: [
        'You addressed the question',
        relevance >= 70 ? 'Your answer was relevant' : 'You stayed on topic',
      ],
      improvements: [
        hasExample ? 'Structure your answer more clearly using a situation, action and result.' : 'Give a specific example from your experience.',
        'Keep practising so your answers feel more confident.',
      ],
    };
  }
}

function buildMatchRecommendations(input: {
  gaps: string[];
  jobTitle: string;
  hasExperience: boolean;
  jobNeedsExp: boolean;
  hasEducation: boolean;
  hasResume: boolean;
  resumeQualityScore: number;
  locationScore: number;
  certifications: string[];
}): string[] {
  const tips: string[] = [];
  for (const skill of input.gaps.slice(0, 3)) {
    tips.push(`Add ${skill} to your profile and resume`);
  }
  if (input.jobNeedsExp && !input.hasExperience) {
    tips.push(`Add your relevant experience for ${input.jobTitle}`);
  }
  if (!input.hasEducation) {
    tips.push('Add your education details');
  }
  if (!input.hasResume) {
    tips.push('Upload or build a resume for this role');
  } else if (input.resumeQualityScore < 75) {
    tips.push('Update your resume with measurable achievements');
  }
  if (input.certifications.length === 0 && tips.length < 4) {
    tips.push('Add a relevant certification to strengthen your match');
  }
  if (input.locationScore < 100 && tips.length < 4) {
    tips.push('Update your preferred work city if you can relocate');
  }
  return [...new Set(tips)].slice(0, 5);
}

function titleCase(value: string) {
  return value.replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function clamp(value: number) {
  return Math.max(0, Math.min(100, value));
}

export type StoredSkillQuestion = {
  kind: 'MCQ' | 'TYPED' | 'SPOKEN';
  prompt: string;
  skill: string;
  options: string[];
  correctIndex?: number;
};

export type StoredSkillAnswer = {
  selectedIndex?: number;
  text?: string;
  score?: number;
  hasAudio?: boolean;
  hasVoice?: boolean;
  durationMs?: number;
};

const TYPED_PROMPTS: Record<string, string> = {
  communication: 'Type one example of how you explained something clearly at work, college, or home.',
  'customer service': 'Type how you would help an angry customer who waited too long.',
  'ms excel': 'Type how you have used Excel, even in studies or internships.',
  sales: 'Type how you would convince someone to try a product they are unsure about.',
  'data entry': 'Type how you keep names and numbers accurate when entering data.',
  reactjs: 'Type how you would explain a React component to a teammate.',
  nodejs: 'Type how you would check an API that is returning an error.',
  'problem solving': 'Type a problem you fixed, and the first step you took.',
  teamwork: 'Type how you handled a teammate who missed a deadline.',
  english: 'Type a short professional message to a customer about a delay.',
  'cash handling': 'Type what you would do if the till amount did not match.',
  'ms word': 'Type how you would make a clean one-page document for a manager.',
};

const SPOKEN_PROMPTS: Record<string, string> = {
  communication: 'Record your answer: one example of how you explained something clearly at work, college, or home.',
  'customer service': 'Record your answer: how you would help an angry customer who waited too long.',
  'ms excel': 'Record your answer: how you have used Excel, even in studies or internships.',
  sales: 'Record your answer: how you would convince someone to try a product they are unsure about.',
  'data entry': 'Record your answer: how you keep names and numbers accurate when entering data.',
  reactjs: 'Record your answer: how you would explain a React component to a teammate.',
  nodejs: 'Record your answer: how you would check an API that is returning an error.',
  'problem solving': 'Record your answer: a problem you fixed, and the first step you took.',
  teamwork: 'Record your answer: how you handled a teammate who missed a deadline.',
  english: 'Record your answer: a short professional message to a customer about a delay.',
  'cash handling': 'Record your answer: what you would do if the till amount did not match.',
  'ms word': 'Record your answer: how you would make a clean one-page document for a manager.',
};

const SKILL_QUESTION_BANK: Record<string, Array<Omit<StoredSkillQuestion, 'skill' | 'kind'>>> = {
  communication: [
    {
      prompt: 'A teammate did not understand your message. What should you do first?',
      options: ['Repeat the same words louder', 'Ask what was unclear, then explain in simpler words', 'Ignore it and continue', 'Send the message to your manager'],
      correctIndex: 1,
    },
    {
      prompt: 'Which answer is clearest in an interview?',
      options: ['I am good at many things', 'I handled billing queries for 20 customers a day', 'I can do anything you need', 'I will learn later'],
      correctIndex: 1,
    },
  ],
  'customer service': [
    {
      prompt: 'A customer is angry about a delay. What is the best first step?',
      options: ['Blame another team', 'Listen, apologise, then share what you can do', 'Ask them to call later', 'Offer a discount immediately'],
      correctIndex: 1,
    },
    {
      prompt: 'Two customers need help at the same time. What should you do?',
      options: ['Help only the louder customer', 'Acknowledge both, finish the first quickly, then help the second', 'Leave both waiting', 'Ask both to come tomorrow'],
      correctIndex: 1,
    },
  ],
  'ms excel': [
    {
      prompt: 'In Excel, which feature is best for totals of a number column?',
      options: ['SUM', 'COPY', 'WRAP TEXT', 'MERGE'],
      correctIndex: 0,
    },
    {
      prompt: 'A manager asks for a clean list of unique city names. What should you use?',
      options: ['Remove Duplicates or UNIQUE', 'Bold the header', 'Increase font size', 'Print the sheet'],
      correctIndex: 0,
    },
  ],
  sales: [
    {
      prompt: 'A customer is unsure about buying. What should you do?',
      options: ['Force them to decide now', 'Ask what they need, then match a benefit to that need', 'Drop the price first', 'Walk away'],
      correctIndex: 1,
    },
    {
      prompt: 'What is the most useful thing to note after a sales call?',
      options: ['The customer’s favourite colour', 'Next step, objection, and follow-up date', 'Your lunch plan', 'The weather'],
      correctIndex: 1,
    },
  ],
  'data entry': [
    {
      prompt: 'You notice two spellings of the same name in a list. What should you do?',
      options: ['Leave both as they are', 'Check the source, then keep one consistent spelling', 'Delete the whole row', 'Add a third spelling'],
      correctIndex: 1,
    },
    {
      prompt: 'What reduces errors in data entry the most?',
      options: ['Typing as fast as possible', 'Checking a sample of rows against the original document', 'Using colourful fonts', 'Skipping empty fields'],
      correctIndex: 1,
    },
  ],
  reactjs: [
    {
      prompt: 'In React, why do we use state?',
      options: ['To store data that can change and update the screen', 'To replace HTML', 'To hide CSS', 'To stop the app from running'],
      correctIndex: 0,
    },
    {
      prompt: 'What should you do if a React page is blank after a change?',
      options: ['Ignore it', 'Check the console error, then fix the component', 'Delete node_modules first', 'Change the laptop'],
      correctIndex: 1,
    },
  ],
  nodejs: [
    {
      prompt: 'What is Node.js mainly used for?',
      options: ['Running JavaScript on the server', 'Designing logos', 'Editing videos', 'Sending SMS only'],
      correctIndex: 0,
    },
    {
      prompt: 'An API returns 400. What does that usually mean?',
      options: ['The server is down', 'The request data is invalid', 'Login succeeded', 'The file is too large every time'],
      correctIndex: 1,
    },
  ],
  'problem solving': [
    {
      prompt: 'A process is slow every afternoon. What should you do first?',
      options: ['Change everything at once', 'Find when it started, collect facts, then try one fix', 'Blame a teammate', 'Wait a month'],
      correctIndex: 1,
    },
  ],
  teamwork: [
    {
      prompt: 'A teammate missed their part of a task. What should you do?',
      options: ['Complain in a group chat', 'Check in privately, offer help, then tell the manager if it still blocks work', 'Do nothing', 'Cancel the project'],
      correctIndex: 1,
    },
  ],
  english: [
    {
      prompt: 'Which sentence is best for a customer email?',
      options: ['Your order will be delivered by Friday.', 'Order coming maybe soon.', 'We don’t know anything.', 'Call someone else.'],
      correctIndex: 0,
    },
  ],
  'cash handling': [
    {
      prompt: 'The till is short at the end of your shift. What should you do?',
      options: ['Ignore it', 'Count again, record the difference, and tell your supervisor', 'Take money from the next shift', 'Ask a customer to wait'],
      correctIndex: 1,
    },
  ],
  'ms word': [
    {
      prompt: 'You need the same heading style on every page of a document. What should you use?',
      options: ['Styles / Heading', 'All caps typing', 'A screenshot', 'Page colour'],
      correctIndex: 0,
    },
  ],
};

function scoreTypedAnswer(text: string) {
  const words = text.toLowerCase().split(/\s+/).filter(Boolean).length;
  const hasExample = /\b(for example|once|when i|because|we |customer)\b/.test(text.toLowerCase());
  let score = 0;
  if (words >= 12) score += 25;
  if (words >= 24) score += 20;
  if (words >= 40) score += 15;
  if (hasExample) score += 20;
  if (words < 12) return 0;
  return clamp(score);
}

function scoreSpokenAnswer(text: string, hasAudio: boolean, durationMs: number, hasVoice: boolean) {
  if (!hasAudio || !hasVoice || durationMs < 8000) return 0;
  const words = text.toLowerCase().split(/\s+/).filter(Boolean).length;
  const hasExample = /\b(for example|once|when i|because|we |customer)\b/.test(text.toLowerCase());
  let score = 62;
  if (words >= 8) score += 12;
  if (words >= 20) score += 10;
  if (hasExample) score += 10;
  return clamp(score);
}

function prettySkill(value: string) {
  if (value === 'ms excel') return 'MS Excel';
  if (value === 'ms word') return 'MS Word';
  if (value === 'reactjs') return 'React';
  if (value === 'nodejs') return 'Node.js';
  return titleCase(value);
}

function pickObjectiveQuestion(skill: string, usedPrompts: Set<string>) {
  const bank = SKILL_QUESTION_BANK[skill] || [];
  const unused = bank.find((item) => item.prompt && !usedPrompts.has(item.prompt));
  const fallback = SKILL_QUESTION_BANK.communication[0];
  const item = unused || bank[0] || fallback;
  return {
    prompt: item.prompt,
    options: item.options,
    correctIndex: item.correctIndex ?? 0,
  };
}

function padSkillKeys(skills: string[], count: number) {
  const extras = ['communication', 'customer service', 'problem solving', 'teamwork', 'english'];
  const unique = [...skills];
  for (const extra of extras) {
    if (unique.length >= count) break;
    if (!unique.includes(extra)) unique.push(extra);
  }
  while (unique.length < count) unique.push('communication');
  return unique.slice(0, count);
}

function normalizeQuestionKind(item: StoredSkillQuestion): 'MCQ' | 'TYPED' | 'SPOKEN' {
  if (item.kind === 'TYPED' || item.kind === 'SPOKEN' || item.kind === 'MCQ') return item.kind;
  return item.options.length ? 'MCQ' : 'TYPED';
}

function pickSkillKeys(skills: string[]) {
  const keys = skills
    .map((item) => item.trim().toLowerCase())
    .map((item) => {
      if (!item) return '';
      if (item.includes('excel')) return 'ms excel';
      if (item.includes('word') && !item.includes('password')) return 'ms word';
      if (item.includes('react')) return 'reactjs';
      if (item.includes('node')) return 'nodejs';
      if (item.includes('customer')) return 'customer service';
      if (item.includes('communicat')) return 'communication';
      if (item.includes('sales')) return 'sales';
      if (item.includes('data')) return 'data entry';
      if (item.includes('problem')) return 'problem solving';
      if (item.includes('team')) return 'teamwork';
      if (item.includes('english')) return 'english';
      if (item.includes('cash')) return 'cash handling';
      return item.replace(/[^a-z0-9 +.#]/g, ' ').replace(/\s+/g, ' ').trim();
    })
    .filter((item) => item.length >= 2);
  const unique = [...new Set(keys)];
  if (!unique.length) return ['communication', 'customer service'];
  if (unique.length === 1) return [...unique, 'communication'];
  return unique.slice(0, 3);
}

export function skillsFromResumeText(text: string) {
  const lower = ` ${text.toLowerCase()} `;
  const catalog = [
    ...Object.keys(TYPED_PROMPTS),
    'python',
    'java',
    'javascript',
    'typescript',
    'html',
    'css',
    'sql',
    'mysql',
    'mongodb',
    'aws',
    'azure',
    'git',
    'figma',
    'photoshop',
    'marketing',
    'accounting',
    'tally',
    'hr',
    'recruitment',
    'leadership',
    'powerpoint',
    'canva',
    'android',
    'flutter',
    'kotlin',
    'php',
    'laravel',
    'django',
    'spring',
    'excel',
    'word',
    'react',
    'node',
  ];
  const found: string[] = [];
  for (const skill of catalog) {
    const token = skill.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    if (new RegExp(`(^|[^a-z])${token}([^a-z]|$)`, 'i').test(lower)) found.push(skill);
  }
  return [...new Set(found)].slice(0, 8);
}
