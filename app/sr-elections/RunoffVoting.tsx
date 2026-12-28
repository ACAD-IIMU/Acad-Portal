// app/sr-elections/RunoffVoting.tsx
//
// The tie-break re-election card(s) under the Voting tab. Rendered ONLY for
// students enrolled in a section that has a runoff (page.tsx decides); everyone
// else's Voting tab is untouched. Posts to /api/sr-elections/runoff-vote.

'use client';

import { useState } from 'react';

export type RunoffCard = {
  key: string;
  title: string; // e.g. "MDW · Sec A"
  state: 'upcoming' | 'open' | 'closed';
  opensAtLabel: string;
  closesAtLabel: string;
  subjectId: string;
  sectionId: string | null;
  candidates: { id: string; name: string }[];
  votedFor: string | null; // candidate name, if this student already voted
};

function RunoffItem({ card, term }: { card: RunoffCard; term: string }) {
  const [choice, setChoice] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [votedFor, setVotedFor] = useState<string | null>(card.votedFor);

  async function submit() {
    if (!choice) return;
    const name = card.candidates.find((c) => c.id === choice)?.name ?? '';
    if (!window.confirm(`Vote for ${name}? This is final and cannot be changed.`)) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await fetch('/api/sr-elections/runoff-vote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          term,
          subjectId: card.subjectId,
          sectionId: card.sectionId,
          candidateStudentId: choice
        })
      });
      const contentType = res.headers.get('content-type') ?? '';
      if (!contentType.includes('application/json')) {
        throw new Error('Your session has expired. Please refresh the page, sign in again, then resubmit.');
      }
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? 'Failed to submit vote');
      setVotedFor(name);
    } catch (err: any) {
      setError(err.message ?? 'Failed to submit vote');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="card p-5 flex flex-col gap-3">
      <div>
        <p className="font-display text-base font-semibold text-brand-900">
          Re-election · {card.title}
        </p>
        <p className="text-xs text-inkFaint mt-0.5">
          The vote in your section ended in a tie, so it is being held again between the tied
          candidates. Only students of this section can vote.
        </p>
      </div>

      {votedFor ? (
        <p className="text-sm">
          Vote submitted: <b>{votedFor}</b>. This is final.
        </p>
      ) : card.state === 'upcoming' ? (
        <p className="text-sm text-inkFaint italic">Voting opens on {card.opensAtLabel}.</p>
      ) : card.state === 'closed' ? (
        <p className="text-sm text-inkFaint italic">
          Re-election voting has closed. The result will be announced soon.
        </p>
      ) : (
        <>
          <p className="text-xs text-inkFaint">
            Voting closes on {card.closesAtLabel}. Select one candidate. This is final.
          </p>
          <select
            value={choice}
            onChange={(e) => setChoice(e.target.value)}
            className="border border-line rounded-lg px-3 py-2 text-sm bg-white"
          >
            <option value="" disabled>
              Select a candidate
            </option>
            {card.candidates.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
          {error && <p className="text-xs text-danger">{error}</p>}
          <button
            onClick={submit}
            disabled={!choice || submitting}
            className="self-start rounded-lg px-4 py-2 text-sm font-semibold text-white bg-brand-900 hover:bg-brand-800 disabled:opacity-40"
          >
            {submitting ? 'Submitting…' : 'Submit Vote'}
          </button>
        </>
      )}
    </div>
  );
}

export default function RunoffVoting({ cards, term }: { cards: RunoffCard[]; term: string }) {
  return (
    <div className="flex flex-col gap-4">
      {cards.map((c) => (
        <RunoffItem key={c.key} card={c} term={term} />
      ))}
    </div>
  );
}
