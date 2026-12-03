export type BlogSection = {
  heading: string;
  paragraphs: string[];
  bullets?: string[];
};

export type BlogPost = {
  slug: string;
  title: string;
  description: string;
  audience: 'candidate' | 'employer';
  category: string;
  /** Drafts MUST stay false until reviewed and explicitly approved for publication. */
  published: boolean;
  publishedAt: string;
  updatedAt?: string;
  readingTimeMinutes: number;
  keywords: string[];
  sections: BlogSection[];
  relatedLinks: Array<{ href: string; label: string }>;
};

/**
 * Original Career & Hiring Guides for SRSB CareerBridge.
 * All 6 initial drafts are intentionally unpublished (`published: false`) until reviewed and approved.
 */
export const BLOG_POSTS: BlogPost[] = [
  {
    slug: 'best-it-jobs-for-freshers-in-bangalore',
    title: 'Best IT Jobs for Freshers in Bangalore: Roles, Skills, and How to Prepare',
    description:
      'Explore common entry-level IT roles in Bengaluru, practical skills hiring teams look for, and how fresh graduates can stand out during screening.',
    audience: 'candidate',
    category: 'Bengaluru Careers',
    published: false,
    publishedAt: '2026-12-03',
    readingTimeMinutes: 6,
    keywords: ['fresher IT jobs in Bangalore', 'entry level software jobs Bengaluru'],
    sections: [
      {
        heading: 'Entry-Level IT Roles Commonly Hired in Bengaluru',
        paragraphs: [
          'Bengaluru has one of the broadest entry-level technology job markets in India, spanning product startups, IT services, global capability centres, and SaaS teams.',
          'Fresh graduates typically enter through roles such as Junior Software Developer, Frontend or Full Stack Trainee, QA / Software Test Engineer, Technical Support Engineer, and Junior Data Analyst.',
        ],
      },
      {
        heading: 'Skills That Help Freshers Clear Shortlisting',
        paragraphs: [
          'Hiring teams rarely expect freshers to know every framework. What matters most is strong fundamentals and proof that you can build or test working code.',
        ],
        bullets: [
          'One primary programming language (Java, Python, JavaScript/TypeScript, or C#) with clean problem-solving fundamentals.',
          'Version control (Git), basic SQL queries, and understanding how web APIs work.',
          'Two to three practical projects with clear descriptions of your exact contribution.',
        ],
      },
      {
        heading: 'Preparing Before You Apply',
        paragraphs: [
          'Before sending applications across Bengaluru tech hubs like Whitefield, Electronic City, or Outer Ring Road, run an ATS check on your resume and practice explaining your projects clearly in mock interviews.',
        ],
      },
    ],
    relatedLinks: [
      { href: '/fresher-jobs-in-bangalore', label: 'Fresher Jobs in Bangalore' },
      { href: '/it-jobs-in-bangalore', label: 'IT Jobs in Bangalore' },
      { href: '/welcome', label: 'Explore Career Passport & AI Tools' },
    ],
  },
  {
    slug: 'how-to-find-a-job-in-bangalore',
    title: 'How to Find a Job in Bangalore: A Step-by-Step Guide for Job Seekers',
    description:
      'A practical guide to targeting Bengaluru hiring hubs, structuring your profile, tailoring applications, and following up effectively.',
    audience: 'candidate',
    category: 'Bengaluru Careers',
    published: false,
    publishedAt: '2026-12-03',
    readingTimeMinutes: 5,
    keywords: ['how to find a job in Bangalore', 'jobs in Bengaluru guide'],
    sections: [
      {
        heading: 'Understand Bengaluru’s Major Hiring Corridors',
        paragraphs: [
          'Different parts of Bengaluru attract different types of employers. Knowing where your target roles are concentrated helps you plan commute preferences and filter openings realistically.',
          'Whitefield and Manyata Tech Park host large technology and enterprise campuses, Electronic City is a hub for IT services and manufacturing-adjacent tech, while Koramangala, HSR Layout, and Indiranagar have dense startup ecosystems.',
        ],
      },
      {
        heading: 'Build One Complete Profile Instead of Rushing Applications',
        paragraphs: [
          'Applying to dozens of unrelated listings rarely produces interviews. Focus on a complete profile with accurate skills, city preferences, education, and project outcomes so recruiters can match you accurately.',
        ],
      },
    ],
    relatedLinks: [
      { href: '/jobs-in-bangalore', label: 'Jobs in Bangalore' },
      { href: '/jobs', label: 'Search Open Jobs' },
    ],
  },
  {
    slug: 'how-to-create-an-ats-friendly-resume',
    title: 'How to Create an ATS-Friendly Resume That Recruiters Can Read Quickly',
    description:
      'Learn how applicant tracking systems parse resumes, which formatting choices cause parsing errors, and how to align your skills with job descriptions honestly.',
    audience: 'candidate',
    category: 'Resume & ATS',
    published: false,
    publishedAt: '2026-12-03',
    readingTimeMinutes: 6,
    keywords: ['ATS-friendly resume', 'ATS resume checker India'],
    sections: [
      {
        heading: 'Keep Layout Clean and Parseable',
        paragraphs: [
          'Most applicant tracking systems convert your resume into structured text. Heavy multi-column tables, decorative text boxes, and images inside headers often scramble section order.',
          'Use standard section headings — Summary, Experience, Projects, Education, Skills — with clear dates and readable typography.',
        ],
      },
      {
        heading: 'Match Skills Honestly to the Role',
        paragraphs: [
          'Review the job description for core tools and responsibilities, and ensure the genuine skills you already have are written clearly in both your Skills list and project bullet points. Never add skills you cannot explain in an interview.',
        ],
      },
    ],
    relatedLinks: [
      { href: '/welcome', label: 'Try CareerBridge ATS & Resume Tools' },
      { href: '/jobs', label: 'Browse Verified Jobs' },
    ],
  },
  {
    slug: 'how-to-prepare-for-a-technical-interview',
    title: 'How to Prepare for a Software Developer Technical Interview',
    description:
      'A structured preparation plan covering fundamentals, project walkthroughs, coding rounds, and communication habits for technical interviews.',
    audience: 'candidate',
    category: 'Interview Preparation',
    published: false,
    publishedAt: '2026-12-03',
    readingTimeMinutes: 6,
    keywords: ['software developer interview preparation', 'technical interview tips India'],
    sections: [
      {
        heading: 'Practice Explaining Your Thinking Out Loud',
        paragraphs: [
          'Interviewers evaluate how you break down a problem, clarify edge cases, and test your own assumptions — not just whether you memorized an answer.',
        ],
      },
      {
        heading: 'Know Every Line on Your Resume',
        paragraphs: [
          'Be ready to walk through architecture choices, trade-offs, bugs you fixed, and how you tested your work on every project listed in your Career Passport or resume.',
        ],
      },
    ],
    relatedLinks: [
      { href: '/welcome', label: 'Practice with AI Mock Interviews' },
      { href: '/it-jobs-in-bangalore', label: 'IT Jobs in Bangalore' },
    ],
  },
  {
    slug: 'top-hr-interview-questions-for-freshers',
    title: 'Common HR Interview Questions for Freshers and How to Answer Clearly',
    description:
      'Prepare honest, structured answers for common HR interview questions including self-introductions, strengths, relocation, and career goals.',
    audience: 'candidate',
    category: 'Interview Preparation',
    published: false,
    publishedAt: '2026-12-03',
    readingTimeMinutes: 5,
    keywords: ['HR interview questions for freshers', 'fresher interview tips'],
    sections: [
      {
        heading: 'Structure Your Self-Introduction in 60–90 Seconds',
        paragraphs: [
          'Cover your academic background, key practical projects or internships, core skills, and why this specific role interests you — without reciting your entire resume word for word.',
        ],
      },
      {
        heading: 'Use Real Examples for Behavioral Questions',
        paragraphs: [
          'When asked about teamwork, deadlines, or overcoming a challenge, briefly explain the situation, what you specifically did, and what you learned.',
        ],
      },
    ],
    relatedLinks: [
      { href: '/fresher-jobs-in-bangalore', label: 'Fresher Jobs in Bangalore' },
      { href: '/welcome', label: 'Practice Mock Interviews' },
    ],
  },
  {
    slug: 'how-employers-can-find-candidates-faster',
    title: 'How Growing Companies Can Shortlist Relevant Candidates Faster',
    description:
      'Practical hiring workflow improvements for recruiters and founders in Bengaluru and across India: clearer job descriptions, structured screening, and faster interview scheduling.',
    audience: 'employer',
    category: 'Hiring & Recruitment',
    published: false,
    publishedAt: '2026-12-03',
    readingTimeMinutes: 5,
    keywords: ['how employers find candidates faster', 'recruitment software Bangalore'],
    sections: [
      {
        heading: 'Write Specific, Realistic Job Descriptions',
        paragraphs: [
          'Clear must-have skills, experience range, work mode, and location details reduce irrelevant applications and attract candidates who genuinely fit the role.',
        ],
      },
      {
        heading: 'Keep Shortlisting and Interview Scheduling in One Pipeline',
        paragraphs: [
          'When resumes, skill match scores, and interview schedules are scattered across spreadsheets and emails, strong candidates drop off. Centralizing your hiring pipeline helps teams respond faster and keep candidates informed.',
        ],
      },
    ],
    relatedLinks: [
      { href: '/recruitment-solutions-bangalore', label: 'Recruitment Solutions in Bangalore' },
      { href: '/employer/welcome', label: 'Explore Employer Features' },
      { href: '/pricing', label: 'View Hiring Plans' },
    ],
  },
];

export function getPublishedBlogPosts(): BlogPost[] {
  return BLOG_POSTS.filter((post) => post.published);
}

export function getPublishedBlogPostBySlug(slug: string): BlogPost | null {
  return BLOG_POSTS.find((post) => post.published && post.slug === slug) ?? null;
}
