import { UnmappedEntry } from "./parseTimetable";

export interface ParsedEvent {
  eventDate: string;
  type: "quiz" | "endterm" | "other";
  label: string;
  subjectCodeRaw: string | null;
  location: string | null; // venue text, e.g. "Auditorium" -- only ever populated by Pass 3 below (Registration/Tutorial/Guest Session); null everywhere else, nothing else in the source sheet states a venue
}

// Stage 1: bare keyword positions only — code, number, and time are all resolved
// afterward via explicit position-tracking (see below), not via regex leftmost-match
// behavior, which turned out to depend on accidental spacing quirks in the source data.
// "Mid-Term Quiz" comes first so it is read as one keyword (real Term VI data: "MPBS
// Mid-Term Quiz 12:30 PM"); before, "Mid-Term" was taken as part of the subject code, which
// matched no subject, so the quiz was held back and never reached anyone.
const KEYWORD_RE = /(Mid[\s-]*Term\s*Quiz|Quiz|Mid[\s-]*Term\s*Exam|End[\s-]*Term\s*Exam)/gi;

/** One exam notice can name several subjects: "LGS & IMS End Term Exam", "ERPS / FTM End
 * Term Exam", "GTA (A) & (B) Mid Term Exam" (real Term VI data). Section letters are
 * dropped, then the codes are split on "/", a spaced "&" or "and". An unspaced "&" stays,
 * since it is part of a real code ("B&M:D2C", "M&S"). */
function splitSubjectCodes(code: string): string[] {
  const parts = code
    .replace(/\(\s*[A-Za-z]\s*\)/g, " ")
    .split(/\s*\/\s*|\s+&(?=\s|$)|^&\s+|\s+and\s+/i)
    .map((c) => c.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [code];
}

// End-of-term block shorthand: "MoB => 9.30 am", "CV & TS:ADR => 9.30 am"
const ARROW_EXAM_RE = /([A-Za-z0-9:&.()\s]+?)\s*=>\s*(\d{1,2}[.:]\d{2}\s*[ap]m)/gi;

// Other recognized one-off event types that don't have a Quiz/Exam keyword.
// "Independence Day" used to live here; it moved into NON_TEACHING_DAYS below, so every
// holiday is labelled the same way instead of one being an "other" event and the rest
// falling through to unmapped.
// "Photoshoot": real Term VI data, "MBA 2025-27 Batch Photoshoot => 8.45 am Upper Plaza".
const OTHER_EVENT_RE = /(Registration|Tutorial\s*\d*|Guest\s*Session|Additional\s*Session|Photoshoot)/i;

// Non-teaching days and campus-wide events. These appear in the timetable as a bare name
// in a session slot with no subject code, no section and no "Sn" — so they never matched
// the session pattern, and with no Quiz/Exam keyword they never matched an event pattern
// either. They fell through to `stillUnmapped`, which meant a student saw an empty day on
// Home with no explanation of why there was no class.
//
// Matched on the WHOLE cleaned cell text, not as a substring, so a subject or event whose
// name merely contains one of these words can't be swallowed. Extend these two lists as
// new names appear in a future term's sheet — that is the only change needed.
const NON_TEACHING_DAYS = [
  "Gandhi Jayanti",
  "Dussehra",
  "Diwali",
  "Independence Day",
  "Republic Day",
  "Holi",
  "Christmas"
];

const CAMPUS_EVENTS = [
  "Solaris",    // the institute's annual cultural fest
  "Field Visit"
];

/** Normalizes a cell fragment for whole-text comparison against the lists above: drops the
 * "=>" arrow prefix the sheet uses on some entries (real data: "=> Field Visit"), strips
 * stray leading/trailing dashes and punctuation, and collapses internal whitespace. */
function normalizeForNameMatch(text: string): string {
  return text
    .replace(/^\s*=>\s*/, "")
    .replace(/^[\s\-–—:]+/, "")
    .replace(/[\s\-–—:.]+$/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function matchNamedDay(
  rawText: string
): { type: "other"; label: string; subjectCodeRaw: null; location: null } | null {
  const cleaned = normalizeForNameMatch(rawText);
  if (!cleaned) return null;

  const holiday = NON_TEACHING_DAYS.find((h) => h.toLowerCase() === cleaned);
  if (holiday) {
    return { type: "other", label: `Holiday — ${holiday}`, subjectCodeRaw: null, location: null };
  }

  const campusEvent = CAMPUS_EVENTS.find((c) => c.toLowerCase() === cleaned);
  if (campusEvent) {
    return { type: "other", label: `Campus Event — ${campusEvent}`, subjectCodeRaw: null, location: null };
  }

  return null;
}

// Pass 3 only (Registration/Tutorial/Guest Session) -- confirmed directly against Term
// II's "SM-7 Guest Session\n6:30 - 8:00 PM\n(Auditorium)" cells. The range's FIRST
// number never carries its own AM/PM marker (only the second, closing number does --
// "6:30 - 8:00 PM" means both are PM), so this captures the first number and borrows
// the second's meridiem for it, rather than matching a bare time and accidentally
// returning the END time instead of the start. Falls back to a single bare time (no
// range) for cells that only ever state one.
//
// Minutes accept BOTH separators -- "6:30" and "5.30" -- because this sheet uses them
// interchangeably ("Tutorial 2 from 5.30 pm" vs "6:30 - 8:00 PM", both real). Colon-only
// was an actual bug: "5.30 pm" fell through to the single-time branch, which then matched
// the fragment "30 pm" and produced a nonsense "30:00 PM".
const TIME_RANGE_RE = /(\d{1,2})(?:[.:](\d{2}))?\s*-\s*\d{1,2}(?:[.:]\d{2})?\s*([AaPp])\.?[Mm]\.?/;
const SINGLE_TIME_RE = /(\d{1,2})(?:[.:](\d{2}))?\s*([AaPp])\.?[Mm]\.?/;

function formatTime(hour: string, minute: string | undefined, meridiemLetter: string): string {
  return `${hour}:${minute ?? "00"} ${meridiemLetter.toUpperCase() === "A" ? "AM" : "PM"}`;
}

/** Start time only (see TIME_RANGE_RE's comment) -- same single-point-in-time
 * convention the rest of this file and lib/googleCalendar.ts already use everywhere
 * else (a stated end time has nowhere to be stored; important_events has no end-time
 * column), so this plugs into the EXISTING " — H:MM AM/PM" label-suffix handling
 * without needing any schema or downstream change for time specifically. */
function extractEventStartTime(text: string): string | null {
  const range = text.match(TIME_RANGE_RE);
  if (range) return formatTime(range[1], range[2], range[3]);
  const single = text.match(SINGLE_TIME_RE);
  if (single) return formatTime(single[1], single[2], single[3]);
  return null;
}

/** First parenthesized chunk that isn't a time mention or a section marker -- confirmed
 * directly against Term II's "(Auditorium)" venue notation.
 *
 * Rejects by SHAPE, not by "contains a digit": a digit alone is a perfectly normal part
 * of a real venue name ("Seminar Hall 1", "LH-3", "C-204"), so excluding all digits would
 * silently drop those. What actually needs excluding is a clock time in parens --
 * "(1:30 PM onwards)", a notation this codebase already uses for Capstone -- caught here
 * by the meridiem marker and the H:MM/H.MM shape, plus a bare "(A)" / "(B)" section
 * letter, which is a cohort marker rather than a place. */
const PARENS_TIMEISH_RE = /\b[ap]\.?m\.?\b|\d\s*[.:]\s*\d|onwards/i;
const PARENS_SECTION_RE = /^[A-Za-z]$/;

function extractVenue(text: string): string | null {
  for (const m of text.matchAll(/\(([^)]+)\)/g)) {
    const inner = m[1].trim();
    if (!inner) continue;
    if (PARENS_TIMEISH_RE.test(inner)) continue;
    if (PARENS_SECTION_RE.test(inner)) continue;
    return inner;
  }
  return null;
}

function classifyType(keyword: string): "quiz" | "endterm" | "other" {
  const k = keyword.toLowerCase();
  if (k.includes("quiz")) return "quiz";
  if (k.includes("term exam")) return "endterm";
  return "other";
}

/** Strips known leftover noise from the front of a code candidate — connector words,
 * dash separators, and time/range remnants that a neighboring event's own number or
 * time-range extraction didn't fully consume. Applied in a loop since these can stack
 * (e.g. a range's closing paren followed by a dash separator). */
function stripLeadingNoise(text: string): string {
  let prev: string;
  do {
    prev = text;
    text = text
      .replace(/^\s*\)/, "") // stray closing paren left over from a time range
      .replace(/^\s*-?\s*\d{1,2}[.:]\d{2}\s*[ap]m\)?/i, "") // leftover time / range end, e.g. "-3:15pm)"
      .replace(/^\s*-{2,}/, "") // dash separators like "-------"
      .replace(/^\s*(and)\b/i, "") // connector word
      .replace(/^\s*&/, "") // "&" joining two exams, e.g. "FT&IT End Term Exam => 2.30 pm & SL End Term Exam"
      .trim();
  } while (text !== prev);
  return text;
}

function extractEventsFromText(
  rawText: string
): Array<{ subjectCodeRaw: string | null; type: "quiz" | "endterm" | "other"; label: string; location: string | null }> {
  // Pass 0: whole-cell named days (holidays, campus events). Runs FIRST, before the
  // keyword passes, so a holiday name can never be partially consumed by a later pattern
  // and so these produce one clean subject-less event each — batch-wide by definition,
  // exactly like the existing subject-less "Registration" event.
  const namedDay = matchNamedDay(rawText);
  if (namedDay) return [namedDay];

  const keywordMatches = [...rawText.matchAll(new RegExp(KEYWORD_RE))];

  if (keywordMatches.length > 0) {
    const events: Array<{ subjectCodeRaw: string | null; type: "quiz" | "endterm" | "other"; label: string; location: string | null }> = [];
    let cursor = 0; // where the next event's code search starts — advances past each event's own consumed number+time

    for (let i = 0; i < keywordMatches.length; i++) {
      const kw = keywordMatches[i];
      const keyword = kw[1].replace(/\s+/g, " ").trim();
      const keywordStart = kw.index ?? 0;
      const keywordEnd = keywordStart + kw[0].length;

      const code = stripLeadingNoise(rawText.slice(cursor, keywordStart));

      // Tightly-bound instance number right after the keyword — dash optional, so this
      // catches both "Quiz-1" (Term IV/III style) and "Quiz 1 from ..." (Term V style, e.g.
      // "MSAIC Quiz 1 from 2.20 pm") — guarded against misreading a clock time's leading
      // digit as a number (e.g. the "2" in "Quiz - 2.30 pm" / "Quiz 2:30 pm" is not
      // instance number 2): the lookahead rejects a digit immediately followed by "."/":"
      // and another digit, which is exactly the shape of a clock time, not a plain instance
      // number followed by a space.
      const afterKeyword = rawText.slice(keywordEnd);
      // (?![\d.:]) — not just (?![.:]\d): "Quiz 12:30 PM" must not read "1" as the number
      // and "2:30 PM" as the time (real Term VI data, "MPBS Mid-Term Quiz 12:30 PM").
      const numMatch = afterKeyword.match(/^\s*-?\s*(\d+)(?![\d.:])/);
      const num = numMatch ? numMatch[1] : null;
      const consumedAfterKeyword = numMatch ? numMatch[0].length : 0;

      // Time: search only up to the NEXT keyword's start (or end of string) — never past
      // it, so a time or noise word belonging to the next event can't bleed into this one.
      const nextKeywordStart = i + 1 < keywordMatches.length ? keywordMatches[i + 1].index ?? rawText.length : rawText.length;
      const windowLen = nextKeywordStart - (keywordEnd + consumedAfterKeyword);
      const window = afterKeyword.slice(consumedAfterKeyword, consumedAfterKeyword + Math.max(0, windowLen));
      const timeMatch = window.match(/(\d{1,2})[.:](\d{2})\s*([ap]m)/i);
      const time = timeMatch ? `${timeMatch[1]}:${timeMatch[2]} ${timeMatch[3].toUpperCase()}` : null;
      const timeEnd = timeMatch ? (timeMatch.index ?? 0) + timeMatch[0].length : 0;

      // Advance the cursor past everything just consumed for THIS event (number + its
      // first time mention) — the noise-stripper above handles anything still left over
      // from a time range's closing half or a trailing separator.
      cursor = keywordEnd + consumedAfterKeyword + timeEnd;

      const type = classifyType(keyword);

      // A bare "End Term Exams" / "Quiz" with NO subject code at all (code === "" after
      // stripping) is a generic block-marker in the sheet — e.g. real data: cell F97 on
      // 2026-12-14 literally just says "End Term Exams", while the SAME day's other
      // slots (D97, H97) carry proper "AMIMC End Term Exam", "MACR End Term Exam"
      // entries. The bare one isn't a real, attributable exam for any specific subject —
      // inserting it anyway produced a subject_id = null calendar row with no way to
      // scope it to the students it's actually relevant to, so every student saw an
      // exam reminder for a course that isn't theirs. Drop it here instead (falls back
      // to `stillUnmapped` for visibility) rather than manufacture a subject-less event.
      if (!code && type !== "other") {
        continue;
      }

      const codes = type === "other" ? [code] : splitSubjectCodes(code);
      for (const c of codes) {
        const quizWord = /^quiz$/i.test(keyword) ? "Quiz" : keyword; // plain quizzes keep their exact old label
        let label = type === "quiz" && num ? `${c} ${quizWord} ${num}` : `${c} ${keyword}`;
        if (time) label += ` — ${time}`;
        // location stays null: Quiz / Mid-Term / End-Term cells in the source sheet state
        // a time but never a venue (confirmed across Term I and Term II's tabs).
        events.push({ subjectCodeRaw: c, type, label: label.trim(), location: null });
      }
    }
    return events;
  }

  // Pass 2: end-of-term arrow shorthand, e.g. "MoB => 9.30 am", possibly multiple codes via "&".
  // A named one-off event written with an arrow ("Batch Photoshoot => 8.45 am") is not an
  // exam, so it skips this pass and goes to Pass 3.
  const events2: Array<{ subjectCodeRaw: string | null; type: "quiz" | "endterm" | "other"; label: string; location: string | null }> = [];
  let m: RegExpExecArray | null;
  const re2 = new RegExp(ARROW_EXAM_RE);
  while (!OTHER_EVENT_RE.test(rawText) && (m = re2.exec(rawText)) !== null) {
    const codes = m[1]
      .trim()
      .split(/\s*&\s*/)
      .map((c) => c.trim())
      .filter(Boolean);
    for (const code of codes) {
      events2.push({ subjectCodeRaw: code, type: "endterm", label: `${code} End Term Exam`, location: null });
    }
  }
  if (events2.length > 0) return events2;

  // Pass 3: one-off named events — Registration needs no subject; Tutorial/Guest Session take
  // just the clean leading code (stop at the first paren, so "CB (A) (B) - S13" -> "CB", not
  // a mangled code dragging the section/session notation along).
  const otherMatch = rawText.match(OTHER_EVENT_RE);
  if (otherMatch) {
    const prefixRaw = rawText.slice(0, otherMatch.index).trim();
    const subjectCode = prefixRaw ? prefixRaw.split("(")[0].trim() : null;
    const eventName = otherMatch[1].replace(/\s+/g, " ").trim();
    // Label keeps the full code AS WRITTEN (e.g. "SM-7 Guest Session") -- the session
    // number is genuinely useful to a student reading their calendar. But the subject
    // LOOKUP needs the bare code alone: subjects.name never carries a session number,
    // so "SM-7" against a table that only has "SM" always missed, silently leaving
    // every Guest-Session-style event unlinked to its subject. Confirmed directly:
    // Term II's "SM-7 Guest Session" cells. Only strips a trailing "-<digits>" --
    // never the whole string -- so a code with no trailing number (e.g. "CB") passes
    // through unchanged.
    // Everything AFTER the matched keyword is where this cell states its time and venue
    // (real Term II data, one cell across three lines: "SM-7 Guest Session" /
    // "6:30 - 8:00 PM" / "(Auditorium)"). Scoped to the trailing text deliberately --
    // searching the whole cell would let the leading code's own digits (the "7" in
    // "SM-7") or a section marker in parens be misread as a time or a venue.
    const trailing = rawText.slice((otherMatch.index ?? 0) + otherMatch[0].length);
    const startTime = extractEventStartTime(trailing);
    const location = extractVenue(trailing);

    let label = subjectCode ? `${subjectCode} ${eventName}` : eventName;
    // Time rides along as the established " — H:MM AM/PM" label suffix rather than a new
    // column: lib/googleCalendar.ts's LABEL_TIME_SUFFIX_RE already parses exactly this
    // shape back out when pushing to Google Calendar, so a timed Guest Session becomes a
    // real timed calendar event with zero downstream changes needed for time.
    if (startTime) label += ` — ${startTime}`;

    const subjectCodeForLookup = subjectCode ? subjectCode.replace(/-\s*\d+\s*$/, "").trim() || subjectCode : null;
    return [{ subjectCodeRaw: subjectCodeForLookup, type: "other", label, location }];
  }

  return []; // genuinely not an event — e.g. the MG double-period notation, a stray timestamp fragment
}

/**
 * Splits the sync's `unmapped` list into real calendar events (quizzes, exams, tutorials,
 * registration, guest sessions) versus text that genuinely isn't an event at all — like the
 * MG joint-period notation that just failed to match the session pattern. Only the latter
 * stays "unmapped" for manual review; everything classified here is ready to insert into
 * `important_events`.
 */
export function extractEventsFromUnmapped(unmapped: UnmappedEntry[]): {
  events: ParsedEvent[];
  stillUnmapped: UnmappedEntry[];
} {
  const events: ParsedEvent[] = [];
  const stillUnmapped: UnmappedEntry[] = [];

  for (const entry of unmapped) {
    if (!entry.sessionDate) {
      // No resolvable date (e.g. the old month/year failures) — can't create an event without one.
      stillUnmapped.push(entry);
      continue;
    }
    // A cell can hold two unrelated items divided by a dash line (3+ dashes), e.g. Term V
    // cell F42: "IMC-COIL Interaction from 12:30 pm - 1.00pm\n---\nIM Quiz from 2.30 pm"
    // (MBA2's parser collapses the newlines, so it arrives as "... 1.00pm --- IM Quiz ...").
    // Read each part on its own. Without this, everything before "Quiz" became the quiz's
    // "subject" ("IMC-COIL Interaction from 12:30 pm - 1.00pm --- IM"), which matched no
    // subject, so the quiz was stored subject-less and shown to the WHOLE batch.
    const parts = entry.rawText
      .split(/(?:^|\s)-{3,}(?=\s|$)/)
      .map((p) => p.trim())
      .filter(Boolean);
    for (const part of parts.length > 0 ? parts : [entry.rawText]) {
      const extracted = extractEventsFromText(part);
      if (extracted.length === 0) {
        // A part that isn't an event stays visible for manual review. A cell with no
        // separator keeps its exact original text, as before.
        stillUnmapped.push(parts.length > 1 ? { ...entry, rawText: part } : entry);
        continue;
      }
      for (const e of extracted) {
        events.push({
          eventDate: entry.sessionDate,
          type: e.type,
          label: e.label,
          subjectCodeRaw: e.subjectCodeRaw,
          location: e.location
        });
      }
    }
  }

  return { events, stillUnmapped };
}
