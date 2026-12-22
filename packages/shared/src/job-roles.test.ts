import assert from 'node:assert/strict';
import test from 'node:test';
import {
  careerTracksCompatible,
  categorizeRole,
  detectRoleCategory,
  passesUnappliedJobMatch,
  resolveCareerTrack,
  roleFamiliesCompatible,
  suggestJobCategory,
  uniqueRoles,
} from './job-roles';

test('non-software titles saved under Software Development resolve to Non-IT', () => {
  const sw = 'Software Development';
  for (const title of [
    'Delivery boy',
    'CA Finalist',
    'Digital Marketing Executive',
    'Service Engineer field',
    'Account Executive',
    'HR Generalist',
    'Sales Coordinator',
    'Financial Analyst',
  ]) {
    assert.equal(resolveCareerTrack({ title, category: sw }), 'NON_IT', title);
  }
  for (const title of ['MERN Stack Developer', 'Frontend Developer', 'Custom software Engineer', 'DevOps Engineer']) {
    assert.equal(resolveCareerTrack({ title, category: sw }), 'IT', title);
  }
});

test('categorizeRole recognises marketing / accountant / CA titles', () => {
  assert.equal(categorizeRole('Digital Marketing Executive'), 'MARKETING');
  assert.equal(categorizeRole('Accountant'), 'FINANCE');
  assert.equal(categorizeRole('CA Finalist'), 'FINANCE');
  assert.equal(categorizeRole('Recruiter'), 'HR');
  assert.equal(categorizeRole('Key Account Manager'), 'SALES');
  assert.equal(categorizeRole('Java Developer'), 'IT');
  assert.equal(categorizeRole('SEO Developer'), 'IT');
});

test('roleFamiliesCompatible keeps HR / Sales / Finance / Marketing pools apart', () => {
  const bdm = { title: 'Business Development Manager', category: 'Software Development' };
  assert.equal(roleFamiliesCompatible(bdm, { interests: ['Human Resources'], experienceTitles: ['Recruiter'] }), false);
  assert.equal(roleFamiliesCompatible(bdm, { interests: ['Sales'], experienceTitles: ['Sales Executive'] }), true);
  const hr = { title: 'HR Generalist', category: 'Software Development' };
  assert.equal(roleFamiliesCompatible(hr, { interests: ['Sales'], experienceTitles: ['Sales Executive'] }), false);
  assert.equal(roleFamiliesCompatible(hr, { interests: ['Sales'], experienceTitles: ['HR Executive'] }), true);
  // No clear family on the profile → still eligible.
  assert.equal(roleFamiliesCompatible(hr, { interests: [], experienceTitles: [] }), true);
  // Job with no family signal → no extra filtering.
  assert.equal(roleFamiliesCompatible({ title: 'Delivery boy', category: 'Delivery/Logistics' }, { interests: ['Sales'] }), true);
});

test('careerTracksCompatible applies the family gate inside Non-IT', () => {
  assert.equal(
    careerTracksCompatible(
      { title: 'HR Generalist', category: 'Software Development' },
      { interests: ['Sales'], skills: ['Sales', 'Lead Generation'], experienceTitles: ['Sales Executive'] },
    ),
    false,
  );
});

test('suggestJobCategory maps titles to catalogue categories', () => {
  assert.equal(suggestJobCategory('Delivery boy'), 'Delivery/Logistics');
  assert.equal(suggestJobCategory('CA Finalist'), 'Finance / Accounting');
  assert.equal(suggestJobCategory('Account Executive'), 'Finance / Accounting');
  assert.equal(suggestJobCategory('Sales Executive'), 'Sales');
  assert.equal(suggestJobCategory('Talent Acquisition Executive'), 'Human Resources');
  assert.equal(suggestJobCategory('Digital Marketing Executive'), 'Marketing');
  assert.equal(suggestJobCategory('Service Engineer field'), 'Manufacturing');
  assert.equal(suggestJobCategory('MERN Stack Developer'), 'Software Development');
  assert.equal(suggestJobCategory('QA Engineer'), 'QA / Testing');
  assert.equal(suggestJobCategory('Data Analyst'), 'Data / Analytics');
  assert.equal(suggestJobCategory('Customer Support Executive'), 'Customer Service');
  assert.equal(suggestJobCategory(''), null);
});

test('detectRoleCategory maps interests to a catalogue category', () => {
  assert.equal(detectRoleCategory(['Software Developer']), 'IT');
  assert.equal(detectRoleCategory(['Tax filing']), 'FINANCE');
  assert.equal(detectRoleCategory(['Retail sales']), 'SALES');
  assert.equal(detectRoleCategory([]), 'GENERAL');
});

test('uniqueRoles trims, collapses spaces and dedupes case-insensitively', () => {
  assert.deepEqual(uniqueRoles(['  Data  Analyst ', 'data analyst', '', null, 'QA Engineer']), [
    'Data Analyst',
    'QA Engineer',
  ]);
});

test('resolveCareerTrack keeps Talent Acquisition / BD on Non-IT even if JD mentions ERP', () => {
  assert.equal(
    resolveCareerTrack({ title: 'Talent Acquisition Executive', category: 'Human Resources' }),
    'NON_IT',
  );
  assert.equal(
    resolveCareerTrack({ title: 'Business Development Manager', category: 'Sales' }),
    'NON_IT',
  );
  assert.equal(
    resolveCareerTrack({ title: 'DevOps Engineer', category: 'Technology' }),
    'IT',
  );
});

test('resolveCareerTrack title wins over a wrong Software Development category', () => {
  assert.equal(
    resolveCareerTrack({ title: 'Talent Acquisition Executive', category: 'Software Development' }),
    'NON_IT',
  );
  assert.equal(
    resolveCareerTrack({ title: 'HR Executive', category: 'Technology' }),
    'NON_IT',
  );
});

test('careerTracksCompatible blocks IT profiles on Non-IT jobs and vice versa', () => {
  assert.equal(
    careerTracksCompatible(
      { title: 'Talent Acquisition Executive', category: 'Human Resources' },
      { interests: ['Software Developer'], skills: ['Python', 'AWS', 'DevOps'] },
    ),
    false,
  );
  assert.equal(
    careerTracksCompatible(
      { title: 'Talent Acquisition Executive', category: 'Human Resources' },
      { interests: ['Recruiter'], skills: ['Talent Acquisition', 'Sourcing'] },
    ),
    true,
  );
  assert.equal(
    careerTracksCompatible(
      { title: 'Backend Developer', category: 'Technology' },
      { interests: ['Sales Executive'], skills: ['Cold calling'] },
    ),
    false,
  );
});

test('passesUnappliedJobMatch needs same track plus posted JD skill overlap', () => {
  assert.equal(
    passesUnappliedJobMatch({
      roleCompatible: true,
      skillsPoints: 0,
      experiencePoints: 0,
      jdSignals: false,
    }),
    false,
  );
  assert.equal(
    passesUnappliedJobMatch({
      roleCompatible: true,
      skillsPoints: 0,
      experiencePoints: 5,
      jdSignals: true,
    }),
    false,
  );
  assert.equal(
    passesUnappliedJobMatch({
      roleCompatible: true,
      skillsPoints: 26,
      experiencePoints: 0,
      jdSignals: false,
    }),
    true,
  );
  assert.equal(
    passesUnappliedJobMatch({
      roleCompatible: false,
      skillsPoints: 40,
      experiencePoints: 5,
      jdSignals: true,
    }),
    false,
  );
});
