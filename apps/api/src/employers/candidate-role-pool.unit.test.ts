import assert from 'node:assert/strict';
import test from 'node:test';
import {
  careerTracksCompatible,
  passesUnappliedJobMatch,
  toAtsMatchBreakdown,
} from '@careerbridge/shared';
import { IntelligenceService } from '../intelligence/intelligence.service';
import {
  browseSearchRelevance,
  jobLanguagesFromBenefits,
  scoreApplicationMatchImpl,
} from './employers.service';

const intelligence = new IntelligenceService();

type Job = {
  title: string;
  city: string;
  category: string;
  description: string;
  requiredSkills: string;
  preferredSkills: string;
  experience: string | null;
  benefits?: string;
};

type Candidate = {
  id: string;
  city: string;
  careerInterests: string;
  hasExperience: string;
  highestEducation: string;
  totalExperienceYears: number;
  totalExperienceMonths: number;
  preferredLanguage: string;
  skills: Array<{ name: string }>;
  experiences: Array<{ jobTitle: string }>;
};

// Legacy live jobs were all saved with the old fixed "Software Development" category.
function job(title: string, skills: string[], description: string, city = 'Bengaluru'): Job {
  return {
    title,
    city,
    category: 'Software Development',
    description,
    requiredSkills: JSON.stringify(skills),
    preferredSkills: '[]',
    experience: '1-3 yrs',
  };
}

function candidate(id: string, titles: string[], skills: string[], interests: string[] = []): Candidate {
  return {
    id,
    city: 'Bengaluru',
    careerInterests: JSON.stringify(interests),
    hasExperience: 'YES',
    highestEducation: "Bachelor's Degree",
    totalExperienceYears: 2,
    totalExperienceMonths: 0,
    preferredLanguage: 'English',
    skills: skills.map((name) => ({ name })),
    experiences: titles.map((jobTitle) => ({ jobTitle })),
  };
}

const POOL: Candidate[] = [
  candidate('hr', ['HR Executive'], ['Recruitment', 'Talent Acquisition', 'Naukri', 'HR Documentation', 'Communication'], ['HR Recruiter']),
  candidate('sales', ['Sales Executive'], ['Field Sales', 'Lead Generation', 'B2B Sales', 'Communication']),
  candidate('java', ['Java Developer'], ['Java', 'Spring Boot', 'SQL']),
  candidate('mern', ['Full Stack Developer'], ['React', 'Node.js', 'MongoDB', 'JavaScript']),
  candidate('marketer', ['Digital Marketing Executive'], ['SEO', 'Google Ads', 'Social Media Marketing', 'Communication']),
  candidate('delivery', ['Delivery Executive'], ['Two Wheeler Driving', 'Route Planning'], ['Delivery']),
  candidate('accountant', ['Accountant'], ['Tally', 'GST', 'Taxation', 'MS Excel']),
];

/** Same unapplied talent-pool rule as EmployersService.searchCandidates (job selected). */
function unappliedPool(j: Job) {
  return POOL.filter((c) => {
    const breakdown = toAtsMatchBreakdown(scoreApplicationMatchImpl(intelligence, c, j));
    const skillsPoints = breakdown.factors.find((f) => f.key === 'skills')?.score ?? 0;
    const experiencePoints = breakdown.factors.find((f) => f.key === 'experience')?.score ?? 0;
    const locationPoints = breakdown.factors.find((f) => f.key === 'location')?.score ?? 0;
    const roleCompatible = careerTracksCompatible(
      { title: j.title, category: j.category },
      {
        interests: JSON.parse(c.careerInterests),
        skills: c.skills.map((s) => s.name),
        experienceTitles: c.experiences.map((e) => e.jobTitle),
      },
    );
    const jdSignals =
      locationPoints > 0 ||
      (breakdown.reasons || []).some((reason) => !/^education on file$/i.test(String(reason || '').trim()));
    return passesUnappliedJobMatch({ roleCompatible, skillsPoints, experiencePoints, jdSignals });
  }).map((c) => c.id);
}

test('HR Generalist pool: only the HR candidate (no sales via "excellent communication")', () => {
  const j = job('HR Generalist', ['HR Documentation'], 'Onboarding, payroll coordination. Excellent communication skills.');
  assert.deepEqual(unappliedPool(j), ['hr']);
});

test('Business Development Manager pool: sales, not HR recruiters ("Recruitment Sales" in JD)', () => {
  const j = job('Business Development Manager', ['B2B Sales', 'Lead Generation'], 'Drive Recruitment Sales and B2B client acquisition.');
  assert.deepEqual(unappliedPool(j), ['sales']);
});

test('MERN Stack Developer pool: MERN developer, not the Java developer', () => {
  const j = job('MERN Stack Developer', ['React', 'Node.js', 'MongoDB'], 'Build apps with javascript, react, node and mongodb.');
  assert.deepEqual(unappliedPool(j), ['mern']);
});

test('Digital Marketing Executive pool: the marketer is no longer hidden as an IT job', () => {
  const j = job('Digital Marketing Executive', ['SEO', 'Google Ads', 'Social Media Marketing'], 'Run SEO and LinkedIn Ads campaigns.');
  assert.deepEqual(unappliedPool(j), ['marketer']);
});

test('Delivery boy pool: delivery candidate, no IT candidates', () => {
  const j = job('Delivery boy', ['Two Wheeler Driving'], 'Deliver parcels on a bike within the city.');
  assert.deepEqual(unappliedPool(j), ['delivery']);
});

test('CA Finalist pool: accountant only', () => {
  const j = job('CA Finalist', ['GST', 'Tally', 'Taxation'], 'Handle GST filings and statutory audits.');
  assert.deepEqual(unappliedPool(j), ['accountant']);
});

test('Sales Executive in "HSR layout": sales candidate gets Bengaluru location points', () => {
  const j = job('Sales Executive', ['Field Sales', 'Lead Generation'], 'Field sales in the HSR area.', 'HSR layout');
  assert.deepEqual(unappliedPool(j), ['sales']);
  const sales = POOL.find((c) => c.id === 'sales')!;
  const breakdown = toAtsMatchBreakdown(scoreApplicationMatchImpl(intelligence, sales, j));
  assert.equal(breakdown.factors.find((f) => f.key === 'location')?.score, 5);
});

test('job languages from benefits affect the language points', () => {
  assert.deepEqual(jobLanguagesFromBenefits(JSON.stringify(['Health insurance', 'Languages: English, Kannada'])), [
    'English',
    'Kannada',
  ]);
  assert.deepEqual(jobLanguagesFromBenefits(null), []);
  const j = { ...job('Sales Executive', ['Field Sales'], ''), benefits: JSON.stringify(['Languages: Kannada']) };
  const sales = POOL.find((c) => c.id === 'sales')!;
  const lang = (c: Candidate) =>
    toAtsMatchBreakdown(scoreApplicationMatchImpl(intelligence, c, j)).factors.find((f) => f.key === 'language')?.score;
  assert.equal(lang(sales), 0);
  assert.equal(lang({ ...sales, preferredLanguage: 'English, Kannada' }), 5);
});

test('browse "Best match": role/interest hits rank above skill-only hits', () => {
  const roleHit = browseSearchRelevance('sales executive', { roles: ['Sales Executive'], skills: [] });
  const skillHit = browseSearchRelevance('sales', { roles: ['Accountant'], skills: ['Sales'] });
  const none = browseSearchRelevance('sales', { roles: ['Java Developer'], skills: ['Java'] });
  assert.ok(roleHit > skillHit);
  assert.ok(skillHit > none);
  assert.equal(browseSearchRelevance('', { roles: ['Sales'], skills: [] }), 0);
});
