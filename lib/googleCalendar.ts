import { calendarForRefreshToken, type calendar_v3 } from '@/lib/googleClients';
import { createAdminClient } from '@/lib/supabase/server';
import { TERM_5 } from '@/lib/term5';
import { TERM_6 } from '@/lib/term6';
import { TERM_2 } from '@/lib/term2';
import { TERM_3 } from '@/lib/term3';

type SessionToPush = {
  id: string;
  session_date: string;
  start_time: string;
  end_time: string;
  room: string | null;
  subjects: { name: string } | null;
};

type ImportantEventToPush = {
  id: string;
  event_date: string;
  type: 'quiz' | 'endterm' | 'other';
  label: string;
  location: string | null;
};

// Matches the exact suffix parseEvents.ts appends when a time was found in the source
// sheet (`label += " — " + time`, time always formatted as e.g. "9:30 AM" — see
// lib/parseEvents.ts). Events whose source cell states no time at all (a bare
// "Registration", a holiday) have no suffix and fall through to the all-day path below,
// which is why that needs no separate handling. Guest Session / Tutorial / Additional
// Session cells DO now state a time and carry this suffix, so they land on the timed
// path and become real timed calendar entries.
const LABEL_TIME_SUFFIX_RE = / — (\d{1,2}):(\d{2}) (AM|PM)$/;

const EVENT_DURATION_MINUTES: Record<ImportantEventToPush['type'], number> = {
  endterm: 120,
  quiz: 45,
  // Guest sessions are the main real "other" with a time — the source sheet's own
  // "6:30 - 8:00 PM" is a 90-minute slot. Only the start time is stored (important_events
  // has no end-time column), so this duration is what reconstructs a sane block.
  other: 90
};

function to24Hour(h: string, m: string, meridiem: string): string {
  let hour = parseInt(h, 10) % 12;
  if (meridiem === 'PM') hour += 12;
  return `${String(hour).padStart(2, '0')}:${m}`;
}

// Adds minutes to a date+time pair, correctly rolling over into the next calendar day if
// needed (a very long exam starting late at night, say). Uses Date.UTC/getUTC* purely as
// a calendar-day calculator (month lengths, leap years) — never attaching any real time-
// of-day or IST offset to it, which matters here: anchoring at IST midnight the way
// lib/parseTimetable.ts does would put that instant in the PREVIOUS day in UTC terms
// (IST is ahead of UTC), so reading the date back via toISOString() would silently
// recover the wrong calendar day even with zero rollover. Pure Y-M-D arithmetic sidesteps
// that entirely.
function addMinutes(dateStr: string, timeStr: string, minutesToAdd: number): { date: string; time: string } {
  const [year, month, day] = dateStr.split('-').map(Number);
  const [h, m] = timeStr.split(':').map(Number);
  let totalMinutes = h * 60 + m + minutesToAdd;
  let dayOffset = 0;
  while (totalMinutes >= 24 * 60) {
    totalMinutes -= 24 * 60;
    dayOffset += 1;
  }
  const newHour = Math.floor(totalMinutes / 60);
  const newMinute = totalMinutes % 60;
  const rolled = new Date(Date.UTC(year, month - 1, day + dayOffset));
  const newDate = `${rolled.getUTCFullYear()}-${String(rolled.getUTCMonth() + 1).padStart(2, '0')}-${String(rolled.getUTCDate()).padStart(2, '0')}`;
  return { date: newDate, time: `${String(newHour).padStart(2, '0')}:${String(newMinute).padStart(2, '0')}` };
}

// Google's Calendar API returns this specifically for bursts — "the maximum request rate
// per calendar or per authenticated user" (their own wording), a distinct, tighter limit
// from the aggregate per-minute quota. Sending several inserts in the exact same instant
// (as a Promise.all chunk does) is exactly the shape that trips it, even when total
// volume is nowhere near the real per-minute cap. Detected defensively across a few
// possible error shapes since the googleapis client's error structure isn't fully stable
// across versions — falling back to matching the message text if the structured fields
// aren't where expected.
function isRateLimitError(err: any): boolean {
  const status = err?.code ?? err?.status ?? err?.response?.status;
  if (status === 429) return true;
  if (status !== 403) return false;
  const reason =
    err?.errors?.[0]?.reason ?? err?.response?.data?.error?.errors?.[0]?.reason ?? '';
  if (reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded') return true;
  const message = String(err?.message ?? err?.response?.data?.error?.message ?? '');
  return /rate limit/i.test(message);
}

// Google's own prescribed fix for rateLimitExceeded/userRateLimitExceeded is exponential
// backoff — this is that, with jitter so that several chunk-members hitting the limit at
// the same instant don't all retry at exactly the same instant again and immediately
// re-trigger it. Capped at 3 (not 5) retries — worst case per call is now ~3.5s
// (500+1000+2000ms) instead of ~15.5s. That matters for the overall time budget below:
// a single unlucky call retrying all the way out used to be able to eat a third of the
// entire function's time budget on its own.
const MAX_RETRIES = 3;
const BASE_DELAY_MS = 500;

async function withBackoff<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimitError(err) || attempt >= MAX_RETRIES) throw err;
      const delay = BASE_DELAY_MS * 2 ** attempt + Math.random() * 250;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

async function pushOneSession(calendar: calendar_v3.Calendar, s: SessionToPush) {
  // Calendar event IDs must be lowercase base32hex (a-v, 0-9), no dashes — a session's
  // UUID hex characters (0-9a-f) already satisfy that once dashes are stripped.
  const eventId = `sess${s.id.replace(/-/g, '')}`.slice(0, 1024);
  const subjectName = s.subjects?.name ?? 'Class';
  const startDateTime = `${s.session_date}T${s.start_time}`;
  const endDateTime = `${s.session_date}T${s.end_time}`;

  const eventBody = {
    summary: subjectName,
    location: s.room ?? undefined,
    start: { dateTime: startDateTime, timeZone: 'Asia/Kolkata' },
    end: { dateTime: endDateTime, timeZone: 'Asia/Kolkata' }
  };

  try {
    await withBackoff(() =>
      calendar.events.insert({ calendarId: 'primary', requestBody: { id: eventId, ...eventBody } })
    );
  } catch (err: any) {
    if (err?.code === 409) {
      // Already exists from a previous push — update instead of duplicating.
      await withBackoff(() => calendar.events.update({ calendarId: 'primary', eventId, requestBody: eventBody }));
    } else {
      throw err;
    }
  }
}

async function pushOneImportantEvent(calendar: calendar_v3.Calendar, e: ImportantEventToPush) {
  // Distinct prefix from sessions/reminders — an important_events UUID could otherwise
  // theoretically collide hex-for-hex with a session or reminder UUID once dashes are
  // stripped, however unlikely; keeping every pushed-thing's id namespace separate rules
  // that out entirely rather than relying on it being improbable.
  const eventId = `evt${e.id.replace(/-/g, '')}`.slice(0, 1024);

  const timeMatch = e.label.match(LABEL_TIME_SUFFIX_RE);
  let eventBody: calendar_v3.Schema$Event;

  if (timeMatch) {
    // A real time was parsed from the source sheet — strip the "— 9:30 AM" suffix from
    // the title (it becomes the event's actual start time instead) and build a proper
    // timed block. Duration is a reasonable default per type, not a real end time —
    // important_events has no end-time column, only a single point pulled from the
    // sheet's text.
    const [, h, m, meridiem] = timeMatch;
    const startTime = to24Hour(h, m, meridiem);
    const { date: endDate, time: endTime } = addMinutes(e.event_date, startTime, EVENT_DURATION_MINUTES[e.type]);

    eventBody = {
      summary: e.label.replace(LABEL_TIME_SUFFIX_RE, ''),
      start: { dateTime: `${e.event_date}T${startTime}:00`, timeZone: 'Asia/Kolkata' },
      end: { dateTime: `${endDate}T${endTime}:00`, timeZone: 'Asia/Kolkata' },
      // Same field the class-session push already uses for a room, so a venue shows up in
      // Google Calendar's own Location row (and becomes tappable for directions) rather
      // than being buried in the title. undefined, not null — the API rejects null here.
      location: e.location ?? undefined
    };
  } else {
    // No time stated in the source cell (a bare "Registration", a holiday) — an all-day
    // event on the known date is still far more useful than not appearing at all, which
    // was the actual gap being fixed here. A venue can still be present without a time,
    // so it's set on this path too.
    eventBody = {
      summary: e.label,
      start: { date: e.event_date },
      end: { date: e.event_date },
      location: e.location ?? undefined
    };
  }

  try {
    await withBackoff(() =>
      calendar.events.insert({ calendarId: 'primary', requestBody: { id: eventId, ...eventBody } })
    );
  } catch (err: any) {
    if (err?.code === 409) {
      await withBackoff(() => calendar.events.update({ calendarId: 'primary', eventId, requestBody: eventBody }));
    } else {
      throw err;
    }
  }
}

export type PushResult = {
  sessionsPushed: number;
  sessionsTotal: number;
  eventsPushed: number;
  eventsTotal: number;
  timedOut: boolean;
};

// Leaves ~10s of margin under the calendar/push route's maxDuration=60 ceiling — for
// response overhead, and because a chunk already in flight when the budget is checked is
// allowed to finish rather than being cut off mid-call. Every push here is idempotent
// (insert-or-update-on-conflict), so stopping early and picking up the rest on a second
// click is always safe — no risk of double-booking or corrupt state, just "not finished
// yet." This is what actually fixes the platform-level kill: previously nothing bounded
// the TOTAL time across every chunk's retries, so a few unlucky rate-limited calls could
// still blow well past 60s even though each individual retry was capped.
const FUNCTION_TIME_BUDGET_MS = 50_000;

export async function pushScheduleToCalendar(studentId: string): Promise<PushResult> {
  const startedAt = Date.now();
  const overBudget = () => Date.now() - startedAt > FUNCTION_TIME_BUDGET_MS;

  const admin = createAdminClient();

  // Which cohort this student is in decides which current-term constant applies — same
  // resolution as app/home/page.tsx, done independently here since this function bypasses
  // RLS via the admin client below and can't rely on the caller (app/api/calendar/push/
  // route.ts) to have already looked this up; it only ever passes a bare studentId.
  // batch_label reused directly from the student's own row (already stored there) rather
  // than hardcoded, matching the same reasoning as the Home page fix.
  const { data: studentRow } = await admin
    .from('students')
    .select('cohort, batch_label')
    .eq('id', studentId)
    .maybeSingle();
  const isMba1 = studentRow?.cohort === 'MBA1';
  // MBA2 carries Term V and Term VI together until Term V is over (same lists as BATCH_TERMS).
  const terms = isMba1 ? [TERM_2, TERM_3] : [TERM_5, TERM_6];
  const batchLabel = studentRow?.batch_label;

  const { data: tokenRow } = await admin
    .from('google_tokens')
    .select('refresh_token')
    .eq('student_id', studentId)
    .maybeSingle();

  if (!tokenRow?.refresh_token) {
    throw new Error('No Google refresh token on file — student needs to sign in again to grant Calendar access.');
  }

  const calendar = await calendarForRefreshToken(tokenRow.refresh_token);

  // This function uses the admin (service-role) client, which bypasses RLS — so unlike
  // every other query in the app, the enrollment scoping normally handled automatically
  // by the "students see sessions they're enrolled in" RLS policy does NOT apply here.
  // Fix: replicate the RLS policy's join explicitly — fetch this student's own enrollments
  // for their own current term, then keep only sessions matching (subject_id, section_id)
  // from that set, same null-safe section match the policy uses (a subject with no
  // sectioning has section_id = null on both sides).
  //
  // IMPORTANT, not fixed by this change: `enrollments` rows for MBA1 don't exist in the
  // database yet (same gap that blocked subjects/sections until the mba1_step0-2 scripts
  // populated those) — so an MBA1 student calling this right now will hit the empty-
  // enrollments branch just below and get a clean "nothing to push" result, not an error,
  // but also not their real schedule. That's the next real prerequisite, not a bug in this
  // function.
  const { data: enrollments } = await admin
    .from('enrollments')
    .select('subject_id, section_id')
    .eq('student_id', studentId)
    .in('term', terms);

  if (!enrollments || enrollments.length === 0) {
    return { sessionsPushed: 0, sessionsTotal: 0, eventsPushed: 0, eventsTotal: 0, timedOut: false };
  }

  const enrolledKeys = new Set(
    enrollments.map((e) => `${e.subject_id}::${e.section_id ?? 'null'}`)
  );

  const { data: allTermSessions } = await admin
    .from('sessions')
    .select('id, session_date, start_time, end_time, room, subject_id, section_id, subjects(name)')
    .in('term', terms)
    .eq('batch_label', batchLabel);

  // Plus combined sessions: a session with no section belongs to everyone enrolled in that
  // subject, whatever their section — same rule as the RLS policy (lib/combinedSessions.ts).
  const enrolledSubjects = new Set(enrollments.map((e) => e.subject_id));
  const sessions = (allTermSessions ?? []).filter(
    (s) =>
      enrolledKeys.has(`${s.subject_id}::${s.section_id ?? 'null'}`) ||
      (s.section_id === null && enrolledSubjects.has(s.subject_id))
  );

  // Bounded concurrency AND paced between chunks — concurrency alone (an earlier fix)
  // solved the original hard timeout, but firing many inserts in the exact same instant
  // is itself the burst pattern that trips Google's rate limiter, separately from the
  // timeout problem. Lower concurrency + a short pause between chunks smooths the burst;
  // withBackoff is the safety net for whatever still slips through; the time-budget check
  // below is the outer safety net for when even that isn't enough within one request.
  const CONCURRENCY = 5;
  const CHUNK_PAUSE_MS = 150;
  let sessionsPushed = 0;
  let timedOut = false;

  for (let i = 0; i < sessions.length; i += CONCURRENCY) {
    if (overBudget()) {
      timedOut = true;
      break;
    }
    const chunk = sessions.slice(i, i + CONCURRENCY);
    await Promise.all(chunk.map((s) => pushOneSession(calendar, s as unknown as SessionToPush)));
    sessionsPushed += chunk.length;
    if (i + CONCURRENCY < sessions.length) {
      await new Promise((resolve) => setTimeout(resolve, CHUNK_PAUSE_MS));
    }
  }

  // Registration, quizzes, endterm exams — these live in `important_events`, not
  // `sessions`. Same visibility rule as the important_events RLS policy: events with no
  // subject (Registration, Tutorial — genuinely apply to everyone) go out to every
  // student regardless of enrollment; subject-linked events (quizzes, endterm exams) are
  // scoped to this student's own enrolled subjects. No section_id on this table — an exam
  // applies to every section of a subject together, so subject_id alone is enough.
  const enrolledSubjectIds = new Set(enrollments.map((e) => e.subject_id));

  const { data: allTermEvents } = await admin
    .from('important_events')
    .select('id, event_date, type, label, subject_id, location')
    .in('term', terms)
    .eq('batch_label', batchLabel);

  const eventsToPush = (allTermEvents ?? []).filter(
    (e) => e.subject_id === null || enrolledSubjectIds.has(e.subject_id)
  ) as unknown as ImportantEventToPush[];

  let eventsPushed = 0;

  if (!timedOut) {
    for (let i = 0; i < eventsToPush.length; i += CONCURRENCY) {
      if (overBudget()) {
        timedOut = true;
        break;
      }
      const chunk = eventsToPush.slice(i, i + CONCURRENCY);
      await Promise.all(chunk.map((e) => pushOneImportantEvent(calendar, e)));
      eventsPushed += chunk.length;
      if (i + CONCURRENCY < eventsToPush.length) {
        await new Promise((resolve) => setTimeout(resolve, CHUNK_PAUSE_MS));
      }
    }
  }

  return {
    sessionsPushed,
    sessionsTotal: sessions.length,
    eventsPushed,
    eventsTotal: eventsToPush.length,
    timedOut
  };
}
