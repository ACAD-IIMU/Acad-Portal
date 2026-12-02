// components/CourseWorkshopsRow.tsx
//
// Redress opens a pre-filled Gmail compose (web on desktop, the Gmail app on
// mobile) rather than an in-app form — see app/eap/page.tsx for why. That
// means there's no server round-trip and no way to know whether a student
// actually sent the email or just closed the tab, so this component has no
// "already requested" state anymore: the button is always just a link.

'use client';

import { useState } from 'react';
import { acadEmailFor, gmailComposeLinks, openGmailCompose } from '@/lib/gmailCompose';

// Temporary — while false, the Redress button is hidden for every status.
// Set back to true to reopen redress requests.
const REDRESS_OPEN = false;

type Subject = {
  name: string;
  status: 'P' | 'A' | 'L' | 'S' | 'S_L' | 'C' | 'L+C' | 'NA' | null; // null = mandated but no attendance data yet
};

const STATUS_LABEL: Record<NonNullable<Subject['status']>, string> = {
  P: 'Present',
  A: 'Absent',
  L: 'Late',
  S: 'Smart Casuals',
  S_L: 'S + L (Absent)', // nets to zero credit, scored as Absent — shown with the original "S + L" wording
  C: 'Camera Off',
  'L+C': 'Late + Camera Off',
  NA: 'Not Applicable',
};

// P green, A red, NA gray, everything else (Late/Smart Casuals/S+L/Camera Off) yellow.
const STATUS_STYLE: Record<NonNullable<Subject['status']>, string> = {
  P: 'bg-[#e2f2e8] text-[#1e7a4c]',
  A: 'bg-danger-100 text-danger',
  NA: 'bg-line text-inkFaint',
  L: 'bg-gold-100 text-gold-600',
  S: 'bg-gold-100 text-gold-600',
  S_L: 'bg-gold-100 text-gold-600',
  C: 'bg-gold-100 text-gold-600',
  'L+C': 'bg-gold-100 text-gold-600',
};

// Opens the student's own Gmail with a pre-filled request to ACAD; the
// Gmail-specific plumbing lives in lib/gmailCompose.ts (shared with SR disputes).
function buildRedressLinks(subjectName: string, regNo: string, term: string, batchLabel: string, studentEmail: string) {
  const subject = `EAP Redress — ${term} — ${subjectName} — ${regNo}`;

  const body = [
    'Hi ACAD,',
    '',
    "I'd like to request a redress for the Course Workshop session below.",
    '',
    `Reg. No.: ${regNo}`,
    `Subject: ${subjectName}`,
    `Term: ${term}`,
    '',
    'Reason:',
    '[please describe why you were marked absent]',
    '',
    '',
    'Please attach your proof (screenshot, email, etc.) to this email before sending — a request without proof attached will not be considered.',
    '',
    'Thanks',
  ].join('\n');

  return gmailComposeLinks({ to: acadEmailFor(batchLabel), subject, body, studentEmail });
}

export default function CourseWorkshopsRow({
  value,
  max,
  isNA,
  regNo,
  term,
  batchLabel,
  studentEmail,
  subjects,
}: {
  value: number | null;
  max: number;
  isNA: boolean;
  regNo: string;
  term: string;
  batchLabel: string;
  studentEmail: string;
  subjects: Subject[];
}) {
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState<{
    subjectName: string;
    links: { web: string; iosApp: string; androidIntent: string };
  } | null>(null);

  const isPendingScore = value === null || value === undefined;

  // Exchange-program students aren't doing Course Workshops this term at
  // all — a flat, non-expandable N/A row, not a Pending state implying
  // data is still coming.
  if (isNA) {
    return (
      <tr className="border-b border-line">
        <td className="py-2.5">Course Workshops</td>
        <td className="py-2.5 text-right">
          <span className="text-xs italic text-inkFaint">N/A — Exchange Program</span>
        </td>
      </tr>
    );
  }

  return (
    <>
      <tr
        className="border-b border-line cursor-pointer hover:bg-brand-50/40"
        onClick={() => setOpen((o) => !o)}
      >
        <td className="py-2.5">
          <span className="inline-flex items-center gap-2">
            <span
              className={`inline-flex items-center justify-center w-5 h-5 rounded-full border border-line text-brand-700 flex-shrink-0 transition-transform ${
                open ? 'rotate-90' : ''
              }`}
            >
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round">
                <path d="M9 6l6 6-6 6" />
              </svg>
            </span>
            Course Workshops
          </span>
        </td>
        <td className="py-2.5 text-right font-mono">
          {isPendingScore ? (
            <span className="text-xs font-semibold text-gold-600 bg-gold-100 px-2.5 py-1 rounded-full whitespace-nowrap">
              Pending
            </span>
          ) : (
            <>
              {value}
              <span className="font-sans text-inkFaint text-xs ml-0.5">/{max}</span>
            </>
          )}
        </td>
      </tr>

      {open && (
        <tr className="border-b border-line">
          <td colSpan={2} className="p-0">
            <div className="bg-brand-50/50 px-3 py-3.5 pl-8">
              <div className="flex flex-col gap-0">
                {subjects.map((s) => {
                  const canRedress =
                    REDRESS_OPEN &&
                    (s.status === 'A' || s.status === 'S_L' || s.status === 'L' || s.status === 'C' || s.status === 'L+C');
                  return (
                    <div
                      key={s.name}
                      className="flex items-center justify-between gap-3 py-2 border-b border-dashed border-line last:border-none text-sm"
                    >
                      <span className="flex-1 min-w-0">{s.name}</span>
                      <div className="flex items-center gap-2.5 flex-shrink-0">
                        {s.status === null ? (
                          <span className="text-xs font-semibold text-gold-600 bg-gold-100 px-2.5 py-1 rounded-full whitespace-nowrap">
                            Pending
                          </span>
                        ) : (
                          <span
                            className={`text-xs font-semibold px-2.5 py-1 rounded-full whitespace-nowrap ${STATUS_STYLE[s.status]}`}
                          >
                            {STATUS_LABEL[s.status]}
                          </span>
                        )}
                        {canRedress && (() => {
                          const links = buildRedressLinks(s.name, regNo, term, batchLabel, studentEmail);
                          return (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setConfirming({ subjectName: s.name, links });
                              }}
                              className="text-xs border border-line rounded-full px-2.5 py-1 hover:border-danger hover:text-danger transition whitespace-nowrap"
                            >
                              Redress
                            </button>
                          );
                        })()}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </td>
        </tr>
      )}

      {confirming && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
          <div className="bg-white rounded-card p-6 w-full max-w-sm">
            <h3 className="text-lg mb-1">Send redress request?</h3>
            <p className="text-sm text-inkSoft mb-5">
              This will open a mail from <span className="font-semibold">{studentEmail}</span> with
              a pre-filled redress request for{' '}
              <span className="font-semibold">{confirming.subjectName}</span>.
            </p>
            <div className="flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() => setConfirming(null)}
                className="text-sm font-semibold px-4 py-2 rounded-full border border-line hover:bg-cream transition"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  openGmailCompose(confirming.links);
                  setConfirming(null);
                }}
                className="text-sm font-semibold px-4 py-2 rounded-full bg-brand-700 text-white hover:bg-brand-800 transition"
              >
                Proceed
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
