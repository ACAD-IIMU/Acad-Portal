// Combined sessions (Dec 2026).
//
// A session row with section_id = null means one of two things, and both mean the same rule:
//   1. The subject has no sections at all — every enrolled student also has section_id = null.
//   2. The subject IS sectioned, but this particular session is held for all sections together
//      (the timetable marks it e.g. "Combined online session for all sections" — first seen in
//      Term VI CE, sessions 1 and 4–8). The parser stores these once, with no section.
//
// Rule used everywhere (RLS policies, calendar sync, SR tools): a session with no section
// belongs to EVERY student enrolled in that subject for that term, whatever their section,
// and ANY SR of that subject+term may manage its prereads. Before this, every check required
// an exact section match, so case 2 matched nobody: the sessions were silently dropped from
// students' calendars and Home, and no SR could upload a preread for them.

// PostgREST `.or(...)` filter on sr_assignments.section_id for "is this student an SR who may
// manage this session?". A sectioned session needs that exact section's SR; a no-section
// session (unsectioned subject, or a combined session) accepts any SR of the subject.
export function srSectionFilter(sessionSectionId: string | null | undefined): string {
  return sessionSectionId ? `section_id.eq.${sessionSectionId}` : 'section_id.is.null,section_id.not.is.null';
}
