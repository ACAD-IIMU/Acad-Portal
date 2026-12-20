// MBA1's (batch 2026-28) NEXT term — Term III.
//
// Same role lib/term2.ts played for the Term II election and lib/term6.ts plays
// for MBA2: SR Elections must run before the term it elects for, so
// app/sr-elections reads this (through lib/srElections.ts).
//
// Only SR Elections reads TERM_3 so far. Home, timetable sync and the calendar
// sync (BATCH_TERMS in lib/calendarInvites.ts) still carry Term II only for
// MBA1. When Term III's timetable is ready, add TERM_3 next to TERM_2 in those
// lists, the way TERM_5 and TERM_6 sit together for MBA2, and drop TERM_2 once
// Term II is over.
//
// sr_nominations and sr_assignments are keyed by term NAME only, and MBA2 also
// had a 'Term III'. See app/sr-elections/page.tsx for how Results avoids
// showing MBA2's old Term III SRs to MBA1.
export const TERM_3 = 'Term III';
