import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  businessLocationError,
  hasRegistrationErrors,
  validateCandidateRegistration,
  validateEmployerRegistration,
} from './registration-validation';

const candidate = {
  fullName: 'Rahul Kumar',
  national: '9876543210',
  mobileLength: 10,
  email: 'rahul@example.com',
  password: 'SecurePass@1',
  confirmPassword: 'SecurePass@1',
  otpChannel: 'MOBILE' as const,
  agreedToTerms: true,
};

test('candidate valid form requires email even with mobile OTP', () => {
  assert.equal(hasRegistrationErrors(validateCandidateRegistration(candidate)), false);
  assert.equal(
    validateCandidateRegistration({ ...candidate, email: '' }).email,
    'Please enter a valid email address',
  );
});

test('candidate empty form reports every required field with handbook wording', () => {
  const errors = validateCandidateRegistration({
    ...candidate,
    fullName: '',
    national: '',
    email: '',
    password: '',
    confirmPassword: '',
    otpChannel: null,
    agreedToTerms: false,
  });
  assert.equal(errors.fullName, 'Name is required');
  assert.equal(errors.mobile, 'Mobile number is required');
  assert.equal(errors.email, 'Please enter a valid email address');
  assert.equal(errors.password, 'Password must be at least 8 characters.');
  assert.equal(errors.terms, 'You must accept the Terms and Privacy Policy to continue');
  assert.ok(errors.otpChannel);
});

test('candidate field rules', () => {
  const errors = validateCandidateRegistration({ ...candidate, fullName: 'A', national: '12345', email: 'abc@' });
  assert.equal(errors.fullName, 'Please enter your full name');
  assert.equal(errors.mobile, 'Please enter a valid 10-digit mobile number');
  assert.equal(errors.email, 'Please enter a valid email address');
  assert.equal(hasRegistrationErrors(validateCandidateRegistration({ ...candidate, otpChannel: 'EMAIL' })), false);
});

const employer = {
  yourName: 'John Smith',
  companyName: 'ABC Services',
  workEmail: 'john@abcservices.com',
  national: '9876543210',
  mobileLength: 10,
  state: 'Karnataka',
  city: 'Bengaluru',
  gstNumber: '27AAPFU0939F1ZV',
  gstVerified: true,
  password: 'SecurePass@1',
  confirmPassword: 'SecurePass@1',
  otpChannel: 'EMAIL' as const,
  agreedToTerms: true,
};

test('employer valid form has no errors', () => {
  assert.equal(hasRegistrationErrors(validateEmployerRegistration(employer)), false);
});

test('employer empty form reports all six handbook fields at once', () => {
  const errors = validateEmployerRegistration({
    ...employer,
    yourName: '',
    companyName: '',
    workEmail: '',
    national: '',
    password: '',
    confirmPassword: '',
    agreedToTerms: false,
  });
  assert.equal(errors.yourName, 'Name is required');
  assert.equal(errors.companyName, 'Company name is required');
  assert.equal(errors.workEmail, 'Please enter a valid work email address');
  assert.equal(errors.mobile, 'Please enter a valid 10-digit mobile number');
  assert.equal(errors.password, 'Password must be at least 8 characters.');
  assert.equal(errors.terms, 'You must accept the Terms and Privacy Policy to continue');
});

test('employer field rules', () => {
  const errors = validateEmployerRegistration({
    ...employer,
    yourName: 'A',
    workEmail: 'john@',
    companyName: 'x'.repeat(101),
    password: 'password123',
  });
  assert.equal(errors.yourName, 'Please enter a valid name');
  assert.equal(errors.workEmail, 'Please enter a valid work email address');
  assert.match(errors.companyName || '', /100 characters/);
  assert.equal(errors.password, 'Password must contain uppercase, number, and special character');
});

test('employer business location is optional; when provided the city must belong to the state', () => {
  assert.equal(validateEmployerRegistration({ ...employer, state: '', city: '', gstNumber: '27AAPFU0939F1ZV', gstVerified: true }).location, undefined);
  assert.equal(validateEmployerRegistration({ ...employer, city: 'Pune', gstNumber: '27AAPFU0939F1ZV', gstVerified: true }).location, 'Select a city from the list.');
  assert.equal(validateEmployerRegistration({ ...employer, state: 'Atlantis', city: 'Bengaluru', gstNumber: '27AAPFU0939F1ZV', gstVerified: true }).location, 'Select a city from the list.');
  assert.equal(validateEmployerRegistration({ ...employer, state: 'Maharashtra', city: 'Pune', gstNumber: '27AAPFU0939F1ZV', gstVerified: true }).location, undefined);
});

test('employer GSTIN must be present and verified', () => {
  assert.equal(validateEmployerRegistration({ ...employer, gstNumber: '', gstVerified: false }).gstNumber, 'Enter your GSTIN.');
  assert.equal(validateEmployerRegistration({ ...employer, gstNumber: '27AAPFU0939F1ZV', gstVerified: false }).gstNumber, 'Verify your GSTIN before continuing.');
  assert.equal(validateEmployerRegistration({ ...employer, gstNumber: '27AAPFU0939F1ZV', gstVerified: true }).gstNumber, undefined);
});

test('businessLocationError matches the employer form rule', () => {
  assert.equal(businessLocationError(' Karnataka ', ' Bengaluru '), undefined);
  assert.equal(businessLocationError(undefined, 'Bengaluru'), 'Select your business location.');
});
