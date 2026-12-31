// app/sr-elections/Results.tsx
//
// Read-only display of the final declared SR per subject+section, straight
// from sr_assignments (the same table that grants actual SR access
// site-wide) — not re-derived from votes, so this can never drift from who
// actually has SR permissions.
//
// Two groups: "Your SRs" (the classes the viewer sits in, which is what a
// student usually wants) on top, then "All other SRs" for the rest of the
// batch. page.tsx decides which rows are the viewer's (`mine`); if it can't
// (no enrollments loaded), everything shows as one list.
//
// Disputes: while the election's dispute window is open (lib/srElections.ts),
// every card except the viewer's own gets a "Dispute this SR" button. Like EAP
// redress, it opens the student's own Gmail with an email to ACAD already
// filled in (lib/gmailCompose.ts); the student writes the reason and sends it.
//
// Card grid + search rather than a plain table: a dense table is hard to
// scan, and "who's my subject's SR" is better served by search-and-scan.
// Avatar style matches UserMenu's initials-badge exactly; per-subject color
// matches the same hue-wheel formula MonthView.tsx uses for the Home
// calendar's subject dots, so a subject reads as the same color app-wide.

'use client';

import { useMemo, useState } from 'react';
import { acadEmailFor, gmailComposeLinks, openGmailCompose } from '@/lib/gmailCompose';

export type SrRow = {
  subjectId: string;
  sectionId: string | null;
  subjectName: string;
  sectionLabel: string | null;
  fullName: string;
  regNo: string;
  email: string;
  phone: string | null;
  mine: boolean; // the viewer is enrolled in this class
  isViewer: boolean; // the viewer IS this SR — no point disputing themselves
};


// Present only while disputes are open; carries who the email is from.
export type DisputeWindow = {
  term: string;
  closesAtLabel: string;
  viewerName: string;
  viewerRegNo: string;
  viewerEmail: string;
  batchLabel: string;
} | null;

function initialsOf(name: string) {
  const parts = name.trim().split(/\s+/);
  return parts.slice(0, 2).map((p) => p[0]?.toUpperCase() ?? '').join('') || '?';
}

// Same formula as MonthView.tsx's colorForSubject: evenly-spaced hue wheel,
// anchored near the brand's crimson, so a subject's color is consistent
// between the Home calendar and this page rather than two unrelated schemes.
const HUE_ANCHOR = 347;
const COLOR_SATURATION = 64;
const COLOR_LIGHTNESS = 47;

function colorForSubject(name: string, sortedSubjects: string[]): string {
  const idx = sortedSubjects.indexOf(name);
  if (idx === -1 || sortedSubjects.length === 0) return '#8A8A8A';
  const hue = (HUE_ANCHOR + (360 / sortedSubjects.length) * idx) % 360;
  return `hsl(${hue.toFixed(1)}, ${COLOR_SATURATION}%, ${COLOR_LIGHTNESS}%)`;
}

function rowKey(r: SrRow) {
  return `${r.subjectId}::${r.sectionId ?? 'none'}`;
}

function disputeEmailLinks(row: SrRow, d: NonNullable<DisputeWindow>) {
  const slot = `${row.subjectName}${row.sectionLabel ? ` Sec ${row.sectionLabel}` : ''}`;
  const subject = `SR Dispute — ${d.term} — ${slot} — ${d.viewerRegNo}`;
  const body = [
    'Hi ACAD,',
    '',
    "I'd like to dispute the SR listed for the course below.",
    '',
    `Course: ${slot}`,
    `SR listed: ${row.fullName} (${row.regNo})`,
    `Term: ${d.term}`,
    '',
    `Raised by: ${d.viewerName} (${d.viewerRegNo})`,
    '',
    'Reason:',
    '[please explain why you are disputing this SR]',
    '',
    'Thanks'
  ].join('\n');
  return gmailComposeLinks({ to: acadEmailFor(d.batchLabel), subject, body, studentEmail: d.viewerEmail });
}

function SrCard({
  row,
  color,
  canDispute,
  showContacts,
  onDispute
}: {
  row: SrRow;
  color: string;
  canDispute: boolean;
  showContacts: boolean;
  onDispute: () => void;
}) {
  return (
    <div className="card p-4 flex flex-col gap-2.5">
      <div className="flex items-center gap-2">
        <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: color }} />
        <span className="text-sm font-bold text-brand-950">{row.subjectName}</span>
        {row.sectionLabel && (
          <span className="text-[11px] font-semibold text-inkFaint bg-cream border border-line rounded-full px-2 py-0.5">
            Sec {row.sectionLabel}
          </span>
        )}
      </div>

      <div className="flex items-center gap-2.5">
        <span
          className="flex items-center justify-center w-8 h-8 rounded-full text-white text-xs font-semibold shrink-0"
          style={{ background: color }}
        >
          {initialsOf(row.fullName)}
        </span>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-brand-950 truncate">
            {row.fullName}
            {row.isViewer && <span className="ml-1.5 text-[11px] font-semibold text-brand-700">(you)</span>}
          </p>
          <p className="text-xs text-inkFaint">{row.regNo}</p>
        </div>
      </div>

      {showContacts && (
        <div className="flex flex-col gap-1 pt-1 border-t border-line text-xs">
          <a href={`mailto:${row.email}`} className="text-brand-700 hover:underline truncate" title={row.email}>
            {row.email}
          </a>
          {row.phone && (
            <a href={`tel:${row.phone}`} className="text-brand-700 hover:underline">
              {row.phone}
            </a>
          )}
        </div>
      )}

      {canDispute && (
        <div className="pt-2 border-t border-line">
          <button
            type="button"
            onClick={onDispute}
            className="text-xs font-semibold text-inkFaint hover:text-danger transition"
          >
            Dispute this SR
          </button>
        </div>
      )}
    </div>
  );
}

export default function Results({
  rows,
  disputes = null,
  showContacts = true
}: {
  rows: SrRow[];
  disputes?: DisputeWindow;
  showContacts?: boolean;
}) {
  const [query, setQuery] = useState('');
  const [confirming, setConfirming] = useState<SrRow | null>(null);

  const uniqueSubjects = useMemo(
    () => Array.from(new Set(rows.map((r) => r.subjectName))).sort(),
    [rows]
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter(
      (r) =>
        r.subjectName.toLowerCase().includes(q) ||
        r.fullName.toLowerCase().includes(q) ||
        r.regNo.toLowerCase().includes(q)
    );
  }, [rows, query]);

  if (rows.length === 0) {
    return (
      <p className="text-sm text-inkFaint italic card p-5">No SR assignments recorded yet for this term.</p>
    );
  }

  // Only split when the viewer actually has classes here; otherwise one list.
  const canSplit = rows.some((r) => r.mine);
  const mine = filtered.filter((r) => r.mine);
  const others = filtered.filter((r) => !r.mine);

  const grid = (list: SrRow[]) => (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
      {list.map((r) => {
        const key = rowKey(r);
        return (
          <SrCard
            key={key}
            row={r}
            color={colorForSubject(r.subjectName, uniqueSubjects)}
            canDispute={disputes !== null && !r.isViewer}
            showContacts={showContacts}
            onDispute={() => setConfirming(r)}
          />
        );
      })}
    </div>
  );

  const heading = (title: string, count: number, hint?: string) => (
    <div className="flex items-baseline justify-between gap-3">
      <h2 className="text-base font-semibold text-brand-950">
        {title} <span className="text-inkFaint font-normal">· {count}</span>
      </h2>
      {hint && <span className="text-xs text-inkFaint">{hint}</span>}
    </div>
  );

  return (
    <div className="flex flex-col gap-4">
      {disputes && (
        <div className="card p-4 text-sm text-inkSoft border-l-4 border-l-gold-500">
          <b className="text-ink">Something not right?</b> You can dispute any SR until{' '}
          <b className="text-ink">{disputes.closesAtLabel}</b>. It opens an email to ACAD from your IIMU account,
          and only ACAD receives it.
        </div>
      )}

      <div className="relative">
        <svg
          width="16"
          height="16"
          viewBox="0 0 20 20"
          fill="none"
          className="absolute left-3.5 top-1/2 -translate-y-1/2 text-inkFaint pointer-events-none"
        >
          <circle cx="9" cy="9" r="6.5" stroke="currentColor" strokeWidth="1.6" />
          <path d="M18 18l-4-4" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search by subject or SR name…"
          className="w-full text-sm border border-line rounded-full pl-10 pr-4 py-2.5 focus:outline-none focus:border-brand-700"
        />
      </div>

      {filtered.length === 0 ? (
        <p className="text-sm text-inkFaint italic card p-5">No matches for &quot;{query}&quot;.</p>
      ) : !canSplit ? (
        grid(filtered)
      ) : (
        <>
          {mine.length > 0 && (
            <section className="flex flex-col gap-3">
              {heading('Your SRs', mine.length, 'For the classes you’re in')}
              {grid(mine)}
            </section>
          )}
          {others.length > 0 && (
            <section className="flex flex-col gap-3">
              {mine.length > 0 && <div className="border-t border-line" />}
              {heading('All other SRs', others.length)}
              {grid(others)}
            </section>
          )}
        </>
      )}

      {confirming && disputes && (
        <div className="fixed inset-0 bg-black/40 flex items-center justify-center z-50 px-4">
          <div className="bg-white rounded-card p-6 w-full max-w-sm">
            <h3 className="text-lg mb-1">Dispute this SR?</h3>
            <p className="text-sm text-inkSoft mb-5">
              This will open a mail from <span className="font-semibold">{disputes.viewerEmail}</span> to ACAD
              about <span className="font-semibold">{confirming.fullName}</span> as SR for{' '}
              <span className="font-semibold">
                {confirming.subjectName}
                {confirming.sectionLabel ? ` Sec ${confirming.sectionLabel}` : ''}
              </span>
              . Add your reason before sending.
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
                  openGmailCompose(disputeEmailLinks(confirming, disputes));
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
    </div>
  );
}
