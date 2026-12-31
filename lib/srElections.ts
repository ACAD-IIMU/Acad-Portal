// lib/srElections.ts
//
// The SR election schedule for each batch, in ONE place. The page
// (app/sr-elections/page.tsx) and the nominate / vote APIs all read it, so a
// date change is a one-line edit here instead of three copies kept in sync by
// hand. The APIs are the real enforcement; the page only decides what to show.
//
// Each election runs: nominations open -> nominations close (= voting opens)
// -> voting closes -> someone tallies the votes into sr_assignments
// (supabase/sr-elections-term-vi/step4a_results.sql, then step4b_publish_winners.sql)
// and Results shows them.
//
// `previousTerm`: until nominations open, the page keeps showing that term's
// results (locked to the Results tab) instead of an empty new term. That makes
// it safe to deploy a new election long before it starts.
//
// Always compare against a fresh `new Date()` per request — never a
// module-level boolean, which a warm serverless instance could freeze across
// a cutoff.

import { TERM_2 } from '@/lib/term2';
import { TERM_3 } from '@/lib/term3';
import { TERM_5 } from '@/lib/term5';
import { TERM_6 } from '@/lib/term6';

// A tie-break re-election inside ONE course section, between named candidates.
// Only students enrolled in that course + section can vote, and only for those
// candidates. It runs alongside the main schedule and never touches the main
// Voting / Results tabs for anyone else (app/sr-elections/page.tsx adds a card
// under the Voting tab for the eligible students only).
export type SrRunoff = {
  course: string; // subjects.name, e.g. 'MDW'
  section: string; // sections.section_label, e.g. 'A'
  candidateRegNos: string[]; // students.reg_no of the tied contestants
  opensAt: Date;
  closesAt: Date;
};

export type SrRunoffState = 'upcoming' | 'open' | 'closed';

export function srRunoffState(r: SrRunoff, now: Date = new Date()): SrRunoffState {
  if (now < r.opensAt) return 'upcoming';
  if (now < r.closesAt) return 'open';
  return 'closed';
}

export type SrElection = {
  term: string;
  nominationsOpenAt: Date;
  nominationsCloseAt: Date; // voting opens at the same instant
  votingCloseAt: Date;
  // subjects.name values with no SR vote (e.g. Term V's IMC, voted separately)
  excludedSubjects: string[];
  previousTerm?: string;
  // After voting closes and the SR list is published, the Results tab shows a
  // "Dispute this SR" button (an email to ACAD) until this instant.
  // Leave it out for an election with no dispute window.
  disputesCloseAt?: Date;
  // After voting closes, a confetti banner celebrates the new SRs on the
  // Results tab until this instant (app/sr-elections/page.tsx).
  celebrateUntil?: Date;
  // When voting opens. Leave out and voting opens the moment nominations close
  // (MBA2's behaviour). Set it later than nominationsCloseAt to keep a gap
  // between the two, or to SR_DATE_TBD while the voting date is undecided.
  votingOpensAt?: Date;
  // True only for the batch's very last SR election (MBA2's Term VI). Switches
  // the launch and celebration banners to their "last SR election of your MBA"
  // wording; otherwise they use the plain wording.
  isFinalElection?: boolean;
  // True hides each SR's email and phone on the Results cards (name, course,
  // section and roll number only). Leave out to show them, as before.
  hideSrContacts?: boolean;
  // Tie-break re-elections (see SrRunoff). Leave out when there are none.
  runoffs?: SrRunoff[];
};

// Placeholder for an election whose dates aren't decided yet. Far in the
// future, so the phase stays 'before' (Results of previousTerm only; nominate
// and vote APIs refuse), and formatSrTime() shows "a date to be announced".
export const SR_DATE_TBD = new Date('2099-01-01T00:00:00+05:30');
export const srDateIsTbd = (d: Date) => d.getTime() >= SR_DATE_TBD.getTime();

// 'between' = nominations have closed but voting hasn't been opened yet (only
// when an election sets votingOpensAt later than nominationsCloseAt).
export type SrPhase = 'before' | 'nominations' | 'between' | 'voting' | 'closed';

const ELECTIONS: Record<'MBA1' | 'MBA2', SrElection> = {
  // MBA1 (2026-28), Term III. Nominations 21 Dec 6:00 pm -> end of 23 Dec
  // (24 Dec 12:00 am IST). Voting 25 Dec 3:00 pm -> 26 Dec 11:59:59 pm; between
  // the two the page says voting will open soon. Results are not scheduled:
  // they show only once ACAD publishes them (step4b SQL), so there are no
  // dispute or celebration dates here.
  // The sr_votes_term_iii table (supabase/sr-elections-term-iii/step2) must
  // exist before voting opens. Until nominations open the page keeps showing
  // Term II's SRs (previousTerm).
  MBA1: {
    term: TERM_3,
    nominationsOpenAt: new Date('2026-12-21T18:00:00+05:30'),
    nominationsCloseAt: new Date('2026-12-24T00:00:00+05:30'),
    votingOpensAt: new Date('2026-12-25T15:00:00+05:30'),
    votingCloseAt: new Date('2026-12-26T23:59:59+05:30'),
    excludedSubjects: [],
    previousTerm: TERM_2,
    hideSrContacts: true,
    // Tie-break re-elections after the main vote. Voting window is PROPOSED:
    // change opensAt / closesAt here. Needs supabase/sr-elections-term-iii/
    // step5_runoff_table.sql run first.
    runoffs: [
      {
        course: 'MDW',
        section: 'A',
        candidateRegNos: ['2611287', '2611367'], // Harsh Khandelwal, Zeel Bhatt
        opensAt: new Date('2026-12-28T15:00:00+05:30'),
        closesAt: new Date('2026-12-28T20:00:00+05:30')
      },
      {
        course: 'SS',
        section: 'A',
        candidateRegNos: ['2611037', '2611282'], // Ambika Bhati, Sanchanaa S D
        opensAt: new Date('2026-12-28T15:00:00+05:30'),
        closesAt: new Date('2026-12-28T20:00:00+05:30')
      }
    ]
  },
  // MBA2 (2025-27), Term VI. Same rhythm as the Term II election: 2 days of
  // nominations, then 2 days of voting, each closing at midnight IST. Moved one
  // day later (from 28 Nov) to leave time to load the Capstone section list.
  // Before nominations open, all of these must exist in Supabase for 'Term VI'
  // (see supabase/sr-elections-term-vi/): subjects, sections, enrollments
  // (Capstone included), and the sr_votes_term_vi table.
  MBA2: {
    term: TERM_6,
    nominationsOpenAt: new Date('2026-11-29T00:00:00+05:30'),
    nominationsCloseAt: new Date('2026-12-01T00:00:00+05:30'),
    votingCloseAt: new Date('2026-12-03T00:00:00+05:30'),
    excludedSubjects: [],
    previousTerm: TERM_5,
    // Results show once voting closes (3 Dec, 12:00 am). Disputes stay open
    // through 3 Dec; the celebration banner through 4 Dec.
    disputesCloseAt: new Date('2026-12-04T00:00:00+05:30'),
    celebrateUntil: new Date('2026-12-05T00:00:00+05:30'),
    isFinalElection: true,
  },
};

/** Which election applies to this student. Anyone not MBA1 gets MBA2's, like the rest of the portal. */
export function srElectionFor(cohort: string | null | undefined): SrElection {
  return cohort === 'MBA1' ? ELECTIONS.MBA1 : ELECTIONS.MBA2;
}

/** When voting opens: votingOpensAt if set, otherwise as soon as nominations close. */
export function srVotingOpensAt(election: SrElection): Date {
  return election.votingOpensAt ?? election.nominationsCloseAt;
}

export function srPhase(election: SrElection, now: Date = new Date()): SrPhase {
  if (now < election.nominationsOpenAt) return 'before';
  if (now < election.nominationsCloseAt) return 'nominations';
  if (now < srVotingOpensAt(election)) return 'between';
  if (now < election.votingCloseAt) return 'voting';
  return 'closed';
}

/** True while students can dispute a published SR: after voting closes, before disputesCloseAt. */
export function srDisputesOpen(election: SrElection, now: Date = new Date()): boolean {
  return (
    srPhase(election, now) === 'closed' &&
    election.disputesCloseAt !== undefined &&
    now < election.disputesCloseAt
  );
}

/** True while the new SRs get a celebration banner: after voting closes, before celebrateUntil. */
export function srCelebrating(election: SrElection, now: Date = new Date()): boolean {
  return (
    srPhase(election, now) === 'closed' &&
    election.celebrateUntil !== undefined &&
    now < election.celebrateUntil
  );
}

/** "28 Nov, 12:00 am" in IST — for messages like "Nominations open on …". */
export function formatSrTime(d: Date): string {
  if (srDateIsTbd(d)) return 'a date to be announced';
  return d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  });
}
