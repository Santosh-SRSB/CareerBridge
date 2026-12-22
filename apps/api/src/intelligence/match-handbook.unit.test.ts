import assert from 'node:assert/strict';
import test from 'node:test';
import { toAtsMatchBreakdown } from '@careerbridge/shared';
import {
  IntelligenceService,
  roleTitleFitPercent,
  skillsLooselyEqual,
  type MatchCandidate,
  type MatchJob,
} from './intelligence.service';

const svc = new IntelligenceService();

const baseCandidate: MatchCandidate = {
  city: 'Chennai',
  careerInterests: [],
  skills: ['Communication', 'MS Excel', 'Sales', 'English'],
  hasExperience: 'YES',
  experienceYears: 3,
  hasEducation: true,
  languages: ['English', 'Tamil'],
};

const baseJob: MatchJob = {
  city: 'Chennai',
  category: 'Sales',
  requiredSkills: ['Communication', 'MS Excel', 'Sales', 'English'],
  experience: '2 - 4 Years',
  languages: ['English', 'Tamil'],
};

function points(candidate: Partial<MatchCandidate>, job: Partial<MatchJob>) {
  const match = svc.match({ ...baseCandidate, ...candidate }, { ...baseJob, ...job });
  const byKey = Object.fromEntries(toAtsMatchBreakdown(match).factors.map((f) => [f.key, f.score]));
  return { match, byKey };
}

test('skills: 3 of 4 required skills = 60/80', () => {
  const { byKey } = points({ skills: ['Communication', 'MS Excel', 'Sales'] }, {});
  assert.equal(byKey.skills, 60);
});

test('experience: exact band = 5, adjacent band = 2', () => {
  assert.equal(points({ experienceYears: 3 }, {}).byKey.experience, 5);
  assert.equal(points({ experienceYears: 1.5 }, {}).byKey.experience, 2);
  assert.equal(points({ experienceYears: 1 }, { experience: '2–5 yrs' }).byKey.experience, 2);
});

test('location: same city = 5, same state different city = 2, other state = 0', () => {
  assert.equal(points({ city: 'Chennai' }, {}).byKey.location, 5);
  assert.equal(points({ city: 'Coimbatore' }, {}).byKey.location, 2);
  assert.equal(points({ city: 'Coimbatore, Tamil Nadu' }, { city: 'Chennai' }).byKey.location, 2);
  assert.equal(points({ city: 'Mumbai' }, {}).byKey.location, 0);
});

test('language: all = 5, 1 of 2 = 2', () => {
  assert.equal(points({ languages: ['English', 'Tamil'] }, {}).byKey.language, 5);
  assert.equal(points({ languages: ['English'] }, {}).byKey.language, 2);
});

test('total equals the sum of factor points', () => {
  const { match, byKey } = points({ city: 'Coimbatore', languages: ['English'], experienceYears: 1.5 }, {});
  const sum = byKey.skills + byKey.experience + byKey.location + byKey.language + byKey.education;
  assert.equal(match.score, sum);
  assert.equal(sum, 80 + 2 + 2 + 2 + 5);
});

test('roleTitleFitPercent requires full role tokens in the same field', () => {
  assert.equal(roleTitleFitPercent('Service Engineer', ['Service Engineer']), 100);
  assert.equal(roleTitleFitPercent('Service Engineer', ['service engineer trainee']), 100);
  assert.equal(roleTitleFitPercent('Service Engineer', ['Software Engineer']), 0);
  assert.equal(roleTitleFitPercent('Service Engineer', ['Customer Service', 'Software Engineer']), 0);
  assert.equal(roleTitleFitPercent('Service Engineer', ['Excel', 'Communication']), 0);
});

test('empty required skills uses role title fit, not a free 70', () => {
  const miss = points(
    { skills: ['Excel'], careerInterests: ['Accountant'], experienceTitles: ['Junior accountant'] },
    { requiredSkills: [], preferredSkills: [], title: 'Service Engineer' },
  );
  assert.equal(miss.byKey.skills, 0);

  const hit = points(
    {
      skills: [],
      careerInterests: ['Service Engineer'],
      experienceTitles: ['Field Service Engineer'],
    },
    { requiredSkills: [], preferredSkills: [], title: 'Service Engineer' },
  );
  assert.equal(hit.byKey.skills, 80);
});

test('short skill C does not false-match Client & Interview Coordination', () => {
  const { match, byKey } = points(
    { skills: ['C', 'Python', 'SQL', 'React'] },
    {
      title: 'Talent Acquisition Executive',
      category: 'HR',
      requiredSkills: [
        'Full-Cycle Recruitment',
        'Candidate Sourcing',
        'Client & Interview Coordination',
      ],
      experience: '2–3 Years',
    },
  );
  assert.equal(byKey.skills, 0);
  assert.equal(match.skillScore, 0);
  assert.ok(match.score < 60);
});

test('recruitment skills match TA required skills from the job, not IT chips', () => {
  const { byKey, match } = points(
    {
      skills: ['Full-Cycle Recruitment', 'Candidate Sourcing', 'Client & Interview Coordination', 'Naukri'],
      experienceYears: 2.5,
      careerInterests: ['Talent Acquisition', 'HR'],
    },
    {
      title: 'Talent Acquisition Executive',
      category: 'HR',
      requiredSkills: [
        'Full-Cycle Recruitment',
        'Candidate Sourcing',
        'Client & Interview Coordination',
      ],
      experience: '2–3 Years',
    },
  );
  assert.equal(byKey.skills, 80);
  assert.equal(byKey.experience, 5);
  assert.ok(match.score >= 80);
});

test('skillsLooselyEqual: Java is not JavaScript, but short suffix variants still match', () => {
  assert.equal(skillsLooselyEqual('JavaScript', 'Java'), false);
  assert.equal(skillsLooselyEqual('Java', 'JavaScript'), false);
  assert.equal(skillsLooselyEqual('Sales', 'Salesforce'), false);
  assert.equal(skillsLooselyEqual('ReactJS', 'React'), true);
  assert.equal(skillsLooselyEqual('Express.js', 'Express'), true);
  assert.equal(skillsLooselyEqual('Next.js', 'Next'), true);
  assert.equal(skillsLooselyEqual('IT Sales', 'Sales'), true);
  assert.equal(skillsLooselyEqual('MS Excel', 'Excel'), true);
  assert.equal(skillsLooselyEqual('Node.js', 'Node.js'), true);
});

test('extractSkillsFromJobText does not invent generic or cross-role skills', () => {
  const mern = svc.extractSkillsFromJobText({
    title: 'MERN Stack Developer',
    description: 'Build apps with javascript and react.',
    requiredSkills: ['Node.js', 'JavaScript'],
  });
  assert.equal(mern.requiredSkills.includes('Java'), false);

  const hr = svc.extractSkillsFromJobText({
    title: 'HR Generalist',
    description: 'Handle HR documentation with excellent communication and teamwork.',
    requiredSkills: ['HR Documentation'],
  });
  assert.deepEqual(hr.requiredSkills, ['HR Documentation']);

  const bdm = svc.extractSkillsFromJobText({
    title: 'Business Development Manager',
    description: 'Grow IT sales accounts.',
    requiredSkills: ['Recruitment Sales', 'IT Sales'],
  });
  assert.equal(bdm.requiredSkills.includes('Talent Acquisition'), false);
  assert.equal(bdm.requiredSkills.includes('Naukri'), false);
  assert.equal(bdm.requiredSkills.includes('Communication'), false);

  const ta = svc.extractSkillsFromJobText({
    title: 'Talent Acquisition Executive',
    description: 'Full-cycle recruitment and candidate sourcing.',
    requiredSkills: [],
  });
  assert.ok(ta.requiredSkills.includes('Talent Acquisition'));
  assert.ok(ta.requiredSkills.includes('Naukri'));
});
