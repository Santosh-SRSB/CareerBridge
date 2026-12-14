'use client';

import { FormEvent, useEffect, useState } from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import type { JobDetail, ResumeRecord } from '@careerbridge/shared';
import { listResumes } from '@/lib/api';
import { submitApplication, fetchJobDetails } from '@/lib/candidate-marketplace-api';
import { CandidateAppShell } from '@/components/CandidateAppShell';
import { Button } from '@/components/ui/Button';
import { trackGa4Event, trackGoogleAdsConversion } from '@/lib/gtag';
import { getStoredUser } from '@/lib/session';

export default function ApplyPage() {
  const params = useParams<{ id: string }>();
  const router = useRouter();
  const [job, setJob] = useState<JobDetail | null>(null);
  const [resumes, setResumes] = useState<ResumeRecord[]>([]);
  const [resumeId, setResumeId] = useState('');
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!getStoredUser()) {
      router.replace(
        `/register?role=candidate&next=${encodeURIComponent(`/jobs/${params.id}/apply`)}`,
      );
      return;
    }
    Promise.all([fetchJobDetails(params.id), listResumes().catch(() => [])])
      .then(([nextJob, nextResumes]) => {
        setJob(nextJob);
        setResumes(nextResumes);
        setResumeId(nextResumes[0]?.id || '');
      })
      .catch(() => setError('This job is no longer available.'));
  }, [params.id, router]);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    setLoading(true);
    setError('');
    try {
      // Resume is optional — backend attaches latest resume when available.
      const application = await submitApplication(params.id, resumeId || undefined);
      trackGa4Event('apply_job', { job_id: params.id });
      trackGoogleAdsConversion('APPLY');
      router.replace(`/applications/${application.id}/confirmation`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'We could not send your application right now.');
    } finally {
      setLoading(false);
    }
  }

  if (!job) {
    return (
      <CandidateAppShell activeTab="jobs">
        <p className="text-slate-500">Preparing your application...</p>
      </CandidateAppShell>
    );
  }

  if (job.applied) {
    return (
      <CandidateAppShell activeTab="jobs" maxWidth="max-w-3xl">
        <Link href={`/jobs/${job.id}`} className="text-sm font-bold text-teal hover:underline">
          ← Job details
        </Link>
        <h1 className="mt-4 break-words text-2xl font-extrabold tracking-tight text-primary sm:text-3xl">
          Applied
        </h1>
        <p className="mt-2 text-muted">
          You already applied for {job.title} at {job.companyName}.
        </p>
        <div className="mt-6">
          <Link href="/applications">
            <Button type="button">View applications</Button>
          </Link>
        </div>
      </CandidateAppShell>
    );
  }

  return (
    <CandidateAppShell activeTab="jobs" maxWidth="max-w-3xl">
      <Link href={`/jobs/${job.id}`} className="text-sm font-bold text-teal hover:underline">
        ← Job details
      </Link>
      <h1 className="break-words text-2xl font-extrabold tracking-tight text-primary sm:text-3xl">
        Apply for {job.title}
      </h1>
      <p className="mt-2 text-muted">
        {job.companyName} · {job.city}
      </p>
      <form onSubmit={onSubmit} className="cb-dash-card max-w-3xl space-y-5 p-4 sm:p-5">
        <div>
          <p className="font-bold text-primary">Before you apply</p>
          <ul className="mt-3 space-y-1 text-sm text-primary">
            <li>✓ Career Passport</li>
            <li>✓ Contact information</li>
            <li>{resumes.length ? '✓ Resume available' : '○ Resume optional (passport will be used)'}</li>
          </ul>
        </div>

        {resumes.length ? (
          <div>
            <p className="font-bold text-primary">Your resume</p>
            <div className="mt-3 space-y-2">
              {resumes.map((item) => (
                <label
                  key={item.id}
                  className={`flex cursor-pointer items-start gap-3 rounded-md border p-4 ${
                    resumeId === item.id ? 'border-primary bg-primary-soft' : 'border-primary/15'
                  }`}
                >
                  <input
                    type="radio"
                    name="resume"
                    checked={resumeId === item.id}
                    onChange={() => setResumeId(item.id)}
                  />
                  <span>
                    <span className="block font-bold text-primary">{item.title}</span>
                    <span className="text-sm text-muted">
                      Updated {new Date(item.updatedAt).toLocaleDateString()}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          </div>
        ) : null}

        {error ? <p className="text-sm text-error">{error}</p> : null}

        <Button type="submit" loading={loading} loadingLabel="Submitting...">
          Submit Application
        </Button>
      </form>
    </CandidateAppShell>
  );
}
