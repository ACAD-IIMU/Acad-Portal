// app/sr-elections/voteTable.ts
//
// Votes live in a separate physical table per term (sr_votes_term_v,
// sr_votes_term_iv, ...) rather than one shared table with a term column —
// see the SQL the user runs in Supabase to create a new one each term.

export function voteTableForTerm(term: string): string {
  return `sr_votes_${term.toLowerCase().replace(/\s+/g, '_')}`;
}

// Tie-break re-election votes (lib/srElections.ts `runoffs`) live in their own
// table per term, so the main vote table and its one-vote-per-student freeze
// are never touched: sr_runoff_votes_term_iii, ...
export function runoffTableForTerm(term: string): string {
  return `sr_runoff_votes_${term.toLowerCase().replace(/\s+/g, '_')}`;
}
