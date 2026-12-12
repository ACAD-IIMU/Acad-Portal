import * as XLSX from "xlsx";
import { buildStrikethroughMap, CellStrikeInfo } from "./strikethroughMap";

export interface ParsedSession {
  subjectCode: string;      // normalized (A-Z0-9 only) for matching against `subjects`
  rawCode: string;          // original text, for logging
  sectionLabel: string | null;
  sessionNumber: number;
  room: string | null;      // null when the source sheet hasn't assigned a room yet
  sessionDate: string;      // YYYY-MM-DD
  startTime: string;        // HH:MM (from the fixed 6-slot header)
  endTime: string;
  // Human-readable name for a session that isn't part of the subject's numbered S1..Sn
  // sequence — e.g. "COIL Interaction". Null for every normal class, where the number
  // itself is the label ("S9"). See SPECIAL_SESSION_NAMES below.
  sessionLabel: string | null;
}

export interface UnmappedEntry {
  sessionDate: string;
  slotLabel: string;        // "Session 1", "Session 2", ...
  rawText: string;
  reason: string;
}

// The 6 fixed daily slots, read once from the header row (row 3) rather than hardcoded,
// so a future time-slot change in the sheet doesn't silently break the sync.
export interface TimeSlot {
  label: string;
  startTime: string;
  endTime: string;
}

// Same core pattern as before, but NOT anchored to start/end — used with matchAll so a
// single chunk can yield zero, one, or several matches back-to-back (handles entries
// stacked without a real separator), and a soft line-wrap between the "- Sn" part and
// the "(room)" part (now normalized to a space) no longer breaks a normal single entry.
// The trailing room group is OPTIONAL — the "Term V" tab has real classes with no room
// assigned yet at all (e.g. "IMC - S9", nothing after), which previously failed to match
// this regex at all and silently vanished into `unmapped` instead of becoming a session
// with room = null. The `\s*` immediately before the optional group only ever consumes
// whitespace, never other text, so this stays safe for back-to-back stacked entries: a
// room-less match still stops exactly at its own "Sn" and doesn't reach across into a
// different, later entry's room.
const SESSION_RE_GLOBAL =
  /(.*?)\s*(?:\(([A-Z])\))?\s*-\s*S(\d+)(?:\(DB\))?\s*(?:\(([^)]+)\))?/g;

// Joint-section pattern: e.g. "MG (A) & (B) - S13(DB) (CR-8B-18)" — both sections attend
// the same physical session together (seen recurring for MG roughly every 3-4 weeks).
// One match here becomes TWO session rows (one per section), same time/room/session number.
// Room optional for the same reason as SESSION_RE_GLOBAL above.
const JOINT_SECTION_RE =
  /(.*?)\s*\(([A-Z])\)\s*&\s*\(([A-Z])\)\s*-\s*S(\d+)(?:\(DB\))?\s*(?:\(([^)]+)\))?/g;

// Double-period override: e.g. "MG (A) - S9 & S10 (Session will start from 8.00 am) (EH-1)"
// — two consecutive session-numbers combined into one physical block starting earlier than
// the normal slot time. Produces ONE session with its own start/end time, not the column's.
// Room optional for the same reason as SESSION_RE_GLOBAL above.
const DOUBLE_PERIOD_RE =
  /(.*?)\s*(?:\(([A-Z])\))?\s*-\s*S(\d+)\s*&\s*S(\d+)\s*\(Session will start from\s*(\d{1,2})[.:](\d{2})\s*([ap]m)\)\s*(?:\(([^)]+)\))?/gi;

interface RawMatch {
  rawCode: string;
  section: string | null;
  sessionNumber: number;
  room: string | null;
  overrideStartTime?: string;
  overrideEndTime?: string;
}

function scanWithGlobalRegex(
  chunk: string,
  regex: RegExp,
  toMatches: (m: RegExpExecArray) => RawMatch[]
): { matches: RawMatch[]; leftover: string[] } {
  const matches: RawMatch[] = [];
  const leftover: string[] = [];
  let lastEnd = 0;
  const re = new RegExp(regex); // fresh instance — avoids shared lastIndex bugs across calls
  let m: RegExpExecArray | null;
  while ((m = re.exec(chunk)) !== null) {
    const between = chunk.slice(lastEnd, m.index).trim();
    if (between) leftover.push(between);
    matches.push(...toMatches(m));
    lastEnd = re.lastIndex;
    if (m.index === re.lastIndex) re.lastIndex++; // guard against zero-width matches
  }
  const tail = chunk.slice(lastEnd).trim();
  if (tail) leftover.push(tail);
  return { matches, leftover };
}

function addMinutes(hhmm: string, minsToAdd: number): string {
  const [h, m] = hhmm.split(":").map(Number);
  const total = h * 60 + m + minsToAdd;
  const nh = Math.floor(total / 60) % 24;
  const nm = total % 60;
  return `${String(nh).padStart(2, "0")}:${String(nm).padStart(2, "0")}`;
}

function timeToMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function to24(hh: string, mm: string, meridiem: string): string {
  let h = parseInt(hh, 10);
  const isPM = /pm/i.test(meridiem);
  if (isPM && h !== 12) h += 12;
  if (!isPM && h === 12) h = 0;
  return `${String(h).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
}

function extractSessionsFromChunk(
  chunk: string,
  singlePeriodMinutes: number
): { matches: RawMatch[]; leftover: string[] } {
  // Stage 0: double-period override, e.g. "MG (A) - S9 & S10 (Session will start from
  // 8.00 am) (EH-1)". Tried first since its shape (two session numbers + an explicit
  // start-time override) doesn't fit the normal or joint-section patterns at all.
  const stage0 = scanWithGlobalRegex(chunk, DOUBLE_PERIOD_RE, (m) => {
    const [, rawCode, section, sn1, , hh, mm, meridiem, room] = m;
    const overrideStartTime = to24(hh, mm, meridiem);
    const overrideEndTime = addMinutes(overrideStartTime, singlePeriodMinutes * 2);
    return [
      {
        rawCode: rawCode.trim(),
        section: section ?? null,
        sessionNumber: parseInt(sn1, 10),
        room: room?.trim() || null,
        overrideStartTime,
        overrideEndTime,
      },
    ];
  });

  // Stage 1: joint-section pattern, run on whatever stage 0 didn't claim.
  const matches = [...stage0.matches];
  const leftoverAfterStage0: string[] = [];
  for (const piece of stage0.leftover) {
    const stage1 = scanWithGlobalRegex(piece, JOINT_SECTION_RE, (m) => {
      const [, rawCode, sec1, sec2, snStr, room] = m;
      const sessionNumber = parseInt(snStr, 10);
      const roomVal = room?.trim() || null;
      return [
        { rawCode: rawCode.trim(), section: sec1, sessionNumber, room: roomVal },
        { rawCode: rawCode.trim(), section: sec2, sessionNumber, room: roomVal },
      ];
    });
    matches.push(...stage1.matches);
    leftoverAfterStage0.push(...stage1.leftover);
  }

  // Stage 2: normal single-section pattern, run on whatever stage 1 didn't claim.
  const leftover: string[] = [];
  for (const piece of leftoverAfterStage0) {
    const stage2 = scanWithGlobalRegex(piece, SESSION_RE_GLOBAL, (m) => [
      {
        rawCode: m[1].trim(),
        section: m[2] ?? null,
        sessionNumber: parseInt(m[3], 10),
        room: m[4]?.trim() || null,
      },
    ]);
    matches.push(...stage2.matches);
    leftover.push(...stage2.leftover);
  }

  return { matches, leftover };
}

// Named one-off classes that belong to a real subject but carry no "Sn" number in the
// sheet — real data: "IMC - COIL Interaction" (Collaborative Online International
// Learning) on 18 Sep, 25 Sep and 1 Oct. These are genuine teaching sessions students
// must attend, but because they have no session number, no section and no room, they
// failed every session pattern and fell through to `unmapped`, so they never appeared on
// anyone's timetable and the subject's SR had no card to attach a preread to.
//
// Deliberately an EXPLICIT allowlist rather than a general "{code} - {anything}" rule.
// A loose rule would also swallow "Exam TBD", "Reserved" and "=> Field Visit", turning
// placeholders and campus events into fake classes. Add a new name here when a new kind
// of named session appears in a future term's sheet — that is the only change needed.
const SPECIAL_SESSION_NAMES = ["COIL Interaction"];

const SPECIAL_SESSION_RE = new RegExp(
  `^(.*?)\\s*(?:\\(([A-Z])\\))?\\s*-\\s*(${SPECIAL_SESSION_NAMES.map((n) =>
    n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\s+/g, "\\s+")
  ).join("|")})\\s*(?:\\(([^)]+)\\))?$`,
  "i"
);

// Session numbers for the above. The natural key that `sync_sessions_for_term` upserts on
// is (subject_id, section_id, term, session_number), so these still need A number — but it
// must never collide with the subject's real S1..Sn, and it must be STABLE across syncs, or
// every run would create a duplicate row and orphan any preread attached to the old one.
//
// Encoding the date and slot satisfies both: derived purely from where the entry sits in
// the sheet, so re-running the sync always reproduces the same number, and starting at
// 900000 puts it far above any real session number the sheet will ever contain. The number
// is never shown to anyone — `session_label` is displayed in its place — so its size
// doesn't matter, only its stability.
const SPECIAL_SESSION_NUMBER_BASE = 900000;

function specialSessionNumber(sessionDate: string, slotLabel: string): number {
  const [, month, day] = sessionDate.split("-").map(Number);
  const slotIndex = parseInt(slotLabel.replace(/\D/g, ""), 10) || 0;
  return SPECIAL_SESSION_NUMBER_BASE + month * 10000 + day * 100 + slotIndex;
}

const NO_CLASS_MARKERS = new Set(["---", "<=>", "", "--", "End-Term Exams"]);

// A quiz announcement glued directly onto a real class with no separator, e.g.
// "FSA Quiz (2:30pm-2:50pm)   PSM (B) - S9 (CR-9C-21)". Stripped BEFORE session-matching
// so the quiz's own text doesn't get swallowed into the following class's subject code —
// the stripped fragment is pushed to `unmapped` as-is, where the existing event classifier
// (parseEvents.ts) picks it up and turns it into a proper quiz event on its own.
const LEADING_QUIZ_RE =
  /^([A-Za-z0-9:&.()]+(?:\s[A-Za-z0-9:&.()]+)*?\s+Quiz)\s*(\(\d{1,2}[.:]\d{2}\s*[ap]m(?:\s*-\s*\d{1,2}[.:]\d{2}\s*[ap]m)?\))\s+(\S.*)$/i;

// A bare trailing time note after an otherwise-complete class, e.g. "FSA (A) - S5
// (CR-8B-18)  08:30 AM" — means THIS instance actually starts earlier/later than the
// normal slot time. Applied as an override to whichever match immediately precedes it.
const BARE_TIME_RE = /^(\d{1,2})[.:](\d{2})\s*([ap]m)$/i;

const MONTH_NAMES: Record<string, number> = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

/** True only if the text's leading word is an actual month name (>= 3 letters) — deliberately
 * excludes short week labels like "W-1"/"W-12" regardless of digit count, and is tolerant of
 * whatever quote character (straight/curly/none) separates the month name from the year. */
function isMonthLabel(text: string): boolean {
  const m = text.match(/^([A-Za-z]{3,})/);
  if (!m) return false;
  return MONTH_NAMES[m[1].slice(0, 3).toLowerCase()] !== undefined;
}

export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

/** Finds the header row within the first `maxScanRow` rows — the row whose first three
 * columns read "Month" / "Date" / "Day" (case-insensitive), rather than assuming a fixed
 * row index. Needed because the sheet's row layout isn't stable term to term: "Term-IV"
 * has a blank spacer row above the header (header on row 3, 0-indexed row 2), while the
 * newer "Term V" tab drops that spacer (header on row 2, 0-indexed row 1) — a hardcoded
 * row index silently read data rows as the header and vice versa. Failing loudly if no
 * match is found (rather than falling back to a guessed row) matches the same fail-loud
 * approach already used for sheet selection above. */
function findHeaderRow(ws: XLSX.WorkSheet, maxScanRow: number): number {
  for (let r = 0; r <= maxScanRow; r++) {
    const a = ws[XLSX.utils.encode_cell({ r, c: 0 })]?.v;
    const b = ws[XLSX.utils.encode_cell({ r, c: 1 })]?.v;
    const c = ws[XLSX.utils.encode_cell({ r, c: 2 })]?.v;
    if (
      String(a ?? "").trim().toLowerCase() === "month" &&
      String(b ?? "").trim().toLowerCase() === "date" &&
      String(c ?? "").trim().toLowerCase() === "day"
    ) {
      return r;
    }
  }
  throw new Error(`Could not find header row ("Month"/"Date"/"Day") in the first ${maxScanRow + 1} rows.`);
}

/** Parses a text month/year label like "June '26" into {month, year}. Returns null if it
 * doesn't resolve to a real month (isMonthLabel should already have screened out week
 * markers like "W-1" before this is called, but stays defensive regardless). */
function parseMonthYearLabel(label: string): { month: number; year: number } | null {
  const m = label.match(/([A-Za-z]{3,})[^0-9]*(\d{2,4})/);
  if (!m) return null;
  const monthKey = m[1].slice(0, 3).toLowerCase();
  const month = MONTH_NAMES[monthKey];
  if (!month) return null;
  let year = parseInt(m[2], 10);
  if (year < 100) year += 2000;
  return { month, year };
}

/** Splits a cell's text into individual class entries (cells can hold several "/"-separated concurrent classes). */
/** Fixes an inverted "Guest Session" phrasing where the marker sits in parens BEFORE the
 * real room, and the real room itself has no parens at all — e.g. "SCM (A) & (B) - S19
 * (Guest Session) Audi". Rewrites it to "...S19 (Auditorium)" so the normal session
 * patterns can correctly find the real room. Does NOT touch the other, already-working
 * "Guest Session" phrasing where it's bare text before a properly parenthesized room
 * (e.g. "...S13 Guest Session (Auditorium)") — only the inverted case matches this. */
function fixGuestSessionInversion(chunk: string): string {
  return chunk.replace(/\(Guest Session\)\s*(\S+)/gi, (_full, room: string) => {
    const normalized = room.toLowerCase() === "audi" ? "Auditorium" : room;
    return `(${normalized})`;
  });
}

/** Confirmed, recurring data-entry typo in the "Term V" source sheet: "ASSAM - 17" instead
 * of "ASSAM - S17" (missing the "S" session-number prefix) — seen across multiple file
 * revisions without being corrected upstream, confirmed manually rather than guessed.
 * Scoped to just this one subject code so it can't misfire on some other legitimately
 * different "SubjectCode - <number>" text elsewhere. The `\s*` around the hyphen tolerates
 * the sheet's usual whitespace/line-wrap variation. Deliberately does NOT match when a
 * session marker is already correctly present (e.g. "ASSAM - S17") — `\d+` only matches
 * digits, not the letter "S", so already-correct entries pass through untouched. */
function fixAssamMissingSessionPrefix(chunk: string): string {
  return chunk.replace(/\bASSAM\s*-\s*(\d+)\b/gi, (_full, num: string) => `ASSAM - S${num}`);
}

/** Known one-off session annotations that the source sheet doesn't (and likely never will)
 * express in text at all — confirmed directly rather than derived from the file. Kept as a
 * small, explicit lookup keyed by normalized subject code + session number, so it can only
 * ever apply to that exact session and can't accidentally catch an unrelated one that
 * happens to share a session number with a different subject. */
const KNOWN_SESSION_ROOM_OVERRIDES: Record<string, string> = {
  // Confirmed: IM's Session 12 is an off-campus field visit, not a classroom session —
  // hence no room ever appears for it in the sheet, and "TBD" would be misleading.
  "IM::12": "Field Visit",
};

function applyKnownRoomOverride(subjectCode: string, sessionNumber: number, room: string | null): string | null {
  return KNOWN_SESSION_ROOM_OVERRIDES[`${subjectCode}::${sessionNumber}`] ?? room;
}

/** Splits a cell's text on '/' — the sheet's one intentional separator between concurrent
 * classes — and on a BLANK line (2+ consecutive newlines), which is how the sheet stacks
 * two otherwise-unrelated entries vertically in one cell, e.g. Term V's
 * "MSAIC Quiz 1 from 2.20 pm\n\nCPM - S4\n(CR-8B-18)" (a quiz notice sitting above that
 * slot's real class). A SINGLE newline is deliberately NOT split on (see
 * extractSessionsFromChunk for why) — it's normalized to a space instead, since within one
 * entry it's usually just a soft line-wrap (e.g. between "CPM - S4" and its room on the
 * next line). Without this, the two stacked entries got concatenated by the whitespace
 * collapse below into one run-on string ("MSAIC Quiz 1 from 2.20 pm CPM - S4 (CR-8B-18)")
 * that matched the session pattern on its FIRST "- Sn", swallowing "MSAIC Quiz 1 from
 * 2.20 pm CPM" whole as a single bogus subject code — which resolved against no real
 * subject, so the quiz never became an event AND that day's real class (CPM's S4) silently
 * vanished from the calendar instead of just being logged as unmapped.
 * Split on blank lines FIRST, then '/' within each resulting piece, so a "/"-joined joint
 * class stacked with a quiz notice still splits correctly on both.
 *
 * Also splits on a SINGLE newline, but only when the next line itself opens a new
 * "{code} (section) - Sn" entry. The sheet doesn't always leave a blank line between a
 * stacked notice and its class — Term V's 1 Oct Session 4 is
 * "BAAI Quiz 1 \nfrom 2.20 pm\nSL - S6\n(CR-8B-18)", which collapsed into
 * "BAAI Quiz 1 from 2.20 pm SL - S6 ..." and produced a bogus subject code
 * "BAAIQUIZ1FROM220PMSL" — so SL's S6 disappeared from the calendar and the BAAI quiz
 * never became an event (the exact failure described above, just without the blank
 * line). Soft wraps are unaffected: a continuation line like "from 2.20 pm" or a room
 * line like "(CR-8B-18)" doesn't start with "{code} - S{n}", so it's still joined. */
const NEW_ENTRY_LINE_BREAK = /\n(?=\s*[A-Za-z][A-Za-z0-9&]*\s*(?:\([A-Z]\)\s*(?:&\s*\([A-Z]\)\s*)?)?-\s*S\d)/;

/** An exam notice that names more than one subject with "/" — real Term VI data:
 * "ERPS / FTM End Term Exam => 2.30 pm". Splitting it on "/" like a class cell left a bare
 * "ERPS" with no exam text, so only FTM's exam was ever created. A piece like this (an exam
 * keyword and no "- Sn" class marker) is kept whole; parseEvents.ts splits its subjects. */
const EXAM_NOTICE_RE = /\b(?:End|Mid)[\s-]*Term\b|\bQuiz\b/i;
const CLASS_MARKER_RE = /-\s*S\d/;

function splitOnSlash(piece: string): string[] {
  if (EXAM_NOTICE_RE.test(piece) && !CLASS_MARKER_RE.test(piece)) return [piece];
  return piece.split("/");
}

function splitCellEntries(cellText: string): string[] {
  return cellText
    .split(/\n\s*\n/)
    .flatMap((piece) => piece.split(NEW_ENTRY_LINE_BREAK))
    .flatMap(splitOnSlash)
    .map((s) => s.replace(/\s+/g, " ").trim())
    .filter((s) => s.length > 0);
}

/** The end of Term VI's sheet lists its last exams as bare subject codes under a key cell,
 * real data (F78, 2 Mar 2027): "<= End Term Exam, 9.30 am\n End Term Exam, 2.30 pm =>",
 * with "M&S" to its left and "GTA (A) & (B)" to its right, and "DPM" / "BSBAS" the same
 * way on the next row. Those bare codes matched nothing, so the exams were never created.
 * From the row holding this key on, a bare code left of the key column is an end-term exam
 * at the first time, and one right of it at the second. "TBD" stays unmapped. */
const EXAM_KEY_RE = /<=\s*End[\s-]*Term\s*Exams?\s*,?\s*(\d{1,2}[.:]\d{2}\s*[ap]m)[\s\S]*?End[\s-]*Term\s*Exams?\s*,?\s*(\d{1,2}[.:]\d{2}\s*[ap]m)\s*=>/i;
const BARE_CODE_RE = /^[A-Za-z][A-Za-z0-9&:.]*(?:\s*\([A-Z]\))?(?:\s*&\s*(?:\([A-Z]\)|[A-Za-z][A-Za-z0-9&:.]*))*$/;

function parseTimeRangeLabel(headerText: string): { startTime: string; endTime: string } | null {
  // e.g. "Session 1    9.00-10.30 am" -> extract "9.00-10.30 am"
  const m = headerText.match(/(\d{1,2}[.:]\d{2})\s*-\s*(\d{1,2}[.:]\d{2})\s*([ap]m)/i);
  if (!m) return null;
  const toMinutes = (t: string, isPM: boolean) => {
    let [h, min] = t.replace(",", ".").split(/[.:]/).map(Number);
    if (isPM && h !== 12) h += 12;
    if (!isPM && h === 12) h = 0;
    return h * 60 + min;
  };
  const toHHMM = (totalMin: number) =>
    `${String(Math.floor(totalMin / 60)).padStart(2, "0")}:${String(totalMin % 60).padStart(2, "0")}`;

  const rangeIsPM = /pm/i.test(m[3]);
  const endMin = toMinutes(m[2], rangeIsPM); // the trailing meridiem always describes the end time correctly
  let startMin = toMinutes(m[1], rangeIsPM);

  // A range like "10.45-12.15 pm" only writes ONE meridiem for the whole slot, but the
  // start can actually be AM while the end is PM (crossing noon) — e.g. Session 2 really
  // means 10:45 AM to 12:15 PM, not 10:45 PM. Applying "pm" to both blindly produces a
  // backwards range (start > end); when that happens, the start must be the other meridiem.
  if (startMin > endMin) {
    startMin = toMinutes(m[1], !rangeIsPM);
  }

  return { startTime: toHHMM(startMin), endTime: toHHMM(endMin) };
}

/** Normalizes a sheet/term name for comparison — strips everything except letters and
 * digits and lowercases, so "Term-IV", "Term IV", and "term_iv" all match the same way.
 * Needed because tabs in this workbook aren't consistently named ("Term-IV" uses a
 * hyphen, the newer "Term V" tab uses a space). */
export function normalizeSheetName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export async function parseTimetableWorkbook(buffer: Buffer, targetTerm: string): Promise<{
  sessions: ParsedSession[];
  unmapped: UnmappedEntry[];
  skippedStrikethrough: UnmappedEntry[];
}> {
  // cellStyles + cellHTML needed to inspect strikethrough runs on individual cells.
  // cellDates: true so a date-formatted Month-column cell (used by the "Term V" tab —
  // see the Month-cell handling below) comes through as a JS Date, not a raw serial number.
  const wb = XLSX.read(buffer, { type: "buffer", cellStyles: true, cellHTML: true, cellDates: true });

  // Picks the sheet by NAME matching targetTerm — not wb.SheetNames[0]. Reading by
  // position silently broke when a new "Term V" tab got added ahead of "Term-IV" in
  // the tab order: it started reading Term V's calendar (which also uses a different,
  // incompatible cell type for its Month column) while still labeling everything it
  // found as "Term IV" in the database. Failing loudly here if no match is found is
  // deliberate — silently falling back to position 0 is exactly the bug this fixes.
  const normalizedTarget = normalizeSheetName(targetTerm);
  const matchedSheetName = wb.SheetNames.find((n) => normalizeSheetName(n) === normalizedTarget);
  if (!matchedSheetName) {
    throw new Error(
      `No sheet matching term "${targetTerm}" found. Available sheets: ${wb.SheetNames.join(", ")}`
    );
  }
  const ws = wb.Sheets[matchedSheetName];
  const range = XLSX.utils.decode_range(ws["!ref"]!);

  // Verified separately (see strikethroughMap.ts) — xlsx/exceljs cannot reliably tell struck
  // text apart from normal text within a single cell, so this reads the raw file XML directly.
  const strikeMap = await buildStrikethroughMap(buffer, targetTerm);

  // Header row holds "Month"/"Date"/"Day" in columns A-C and the 6 session-time labels
  // in columns D-I — located dynamically (see findHeaderRow) rather than assumed to
  // always be row 3, since that assumption already broke once between terms.
  const headerRow = findHeaderRow(ws, 10);

  const slots: TimeSlot[] = [];
  for (let col = 3; col <= 8; col++) {
    const cell = ws[XLSX.utils.encode_cell({ r: headerRow, c: col })];
    const text = (cell?.v ?? "").toString();
    const times = parseTimeRangeLabel(text);
    slots.push({
      label: `Session ${col - 2}`,
      startTime: times?.startTime ?? "00:00",
      endTime: times?.endTime ?? "00:00",
    });
  }

  // Actual Session 1 duration, derived from the header rather than hardcoded — used to
  // compute the double-period override's end time (two periods back-to-back).
  const singlePeriodMinutes =
    (parseInt(slots[0].endTime.split(":")[0], 10) * 60 + parseInt(slots[0].endTime.split(":")[1], 10)) -
    (parseInt(slots[0].startTime.split(":")[0], 10) * 60 + parseInt(slots[0].startTime.split(":")[1], 10));

  const sessions: ParsedSession[] = [];
  const unmapped: UnmappedEntry[] = [];
  const skippedStrikethrough: UnmappedEntry[] = [];

  // Carries the current month/year forward across rows where column A is blank (merged
  // cells only carry their value on the top-left anchor). Tracked as a resolved
  // {month, year} pair rather than the raw label text — see the two cases below.
  let currentResolvedMonth: number | null = null;
  let currentResolvedYear: number | null = null;
  // Carries the last resolved date across "continuation" rows — see below. Distinct from
  // the month/year above: that tracks the month, this tracks the actual resolved date.
  let lastSessionDate: string | null = null;
  // Set once a row holds the end-of-sheet exam key (see EXAM_KEY_RE).
  let examKey: { col: number; leftTime: string; rightTime: string } | null = null;

  for (let row = headerRow + 1; row <= range.e.r; row++) {
    const monthCell = ws[XLSX.utils.encode_cell({ r: row, c: 0 })];
    if (monthCell?.v !== undefined && monthCell?.v !== null && monthCell?.v !== "") {
      if (monthCell.v instanceof Date) {
        // The "Term V" tab enters this as an actual Excel date, custom-formatted to
        // DISPLAY as "September '26" in Excel — but `xlsx` only exposes the underlying
        // date value, not the applied display format, so the month/year are read
        // directly off the date rather than off any displayed text. UTC getters because
        // cellDates:true parses the serial number as a UTC midnight instant.
        currentResolvedMonth = monthCell.v.getUTCMonth() + 1;
        currentResolvedYear = monthCell.v.getUTCFullYear();
      } else {
        // "Term-IV"-style plain text label, e.g. "June '26" (possibly with a curly quote
        // depending on how it was typed). Column A mixes two label types here: real month
        // markers and week markers ("W-1", "W-2", ...) — checking against the actual
        // month-name list (rather than matching a specific quote character) avoids both
        // false negatives (curly vs straight quote) and false positives (a week label
        // like "W-10"/"W-12" that happens to have 2 digits).
        const candidate = monthCell.v.toString().trim();
        if (isMonthLabel(candidate)) {
          const parsed = parseMonthYearLabel(candidate);
          if (parsed) {
            currentResolvedMonth = parsed.month;
            currentResolvedYear = parsed.year;
          }
        }
      }
    }

    const dateCell = ws[XLSX.utils.encode_cell({ r: row, c: 1 })];
    let sessionDate: string;

    if (dateCell?.v) {
      const dayNum = parseInt(dateCell.v.toString(), 10);
      if (isNaN(dayNum)) continue;

      if (currentResolvedMonth === null || currentResolvedYear === null) {
        unmapped.push({
          sessionDate: "",
          slotLabel: "(date resolution)",
          rawText: `day ${dayNum} — no month resolved yet for this row`,
          reason: "Could not resolve month/year for this row — check manually",
        });
        continue;
      }
      sessionDate = `${currentResolvedYear}-${String(currentResolvedMonth).padStart(2, "0")}-${String(dayNum).padStart(2, "0")}`;
      lastSessionDate = sessionDate;
    } else {
      // Blank date cell. This sheet packs a day's row-pair using a vertical merge on
      // columns A-F (the date/day/Session1-3 columns) but NOT on the later-session
      // columns (G/H/I) — a merged cell's value only lives in its top-left anchor, so
      // the second row of the pair reads back genuinely blank here even though it can
      // still hold its own real, independent class in a later-session column (seen for
      // real: row 71 has "PA (B)/(A) - S17" in G/H; row 54 has "B2B M (C) - S13" in F).
      // Previously this row was skipped outright the moment the date cell read blank —
      // silently dropping any such class with zero trace. Carrying the last resolved
      // date forward and still scanning the row fixes that: a genuinely empty
      // continuation row (e.g. row 89) just finds nothing in columns D-I and costs
      // nothing extra, while one with real data now gets it correctly attributed.
      if (!lastSessionDate) continue; // no prior date to carry forward — nothing safe to attribute this row to
      sessionDate = lastSessionDate;
    }

    for (let col = 3; col <= 8; col++) {
      const keyCell = ws[XLSX.utils.encode_cell({ r: row, c: col })];
      const keyMatch = keyCell?.v ? keyCell.v.toString().match(EXAM_KEY_RE) : null;
      if (keyMatch) examKey = { col, leftTime: keyMatch[1], rightTime: keyMatch[2] };
    }

    for (let col = 3; col <= 8; col++) {
      const cellAddr = XLSX.utils.encode_cell({ r: row, c: col });
      const cell = ws[cellAddr];
      if (!cell?.v) continue;
      const slot = slots[col - 3];
      let rawCellText = cell.v.toString();
      if (examKey) {
        if (EXAM_KEY_RE.test(rawCellText)) continue; // the key itself is not an event
        const bare = rawCellText.replace(/\s+/g, " ").trim();
        if (col !== examKey.col && BARE_CODE_RE.test(bare) && !/^TBD$/i.test(bare)) {
          rawCellText = `${bare} End Term Exam => ${col < examKey.col ? examKey.leftTime : examKey.rightTime}`;
        }
      }

      const strikeInfo: CellStrikeInfo | undefined = strikeMap.get(cellAddr);
      let cellText: string;

      if (strikeInfo?.fullyStruck) {
        // Whole cell cancelled — log once and skip entirely, no session/event matching at all.
        skippedStrikethrough.push({
          sessionDate,
          slotLabel: slot.label,
          rawText: rawCellText,
          reason: "Struck through in source sheet — treated as cancelled, not imported",
        });
        continue;
      } else if (strikeInfo?.runs) {
        // Mixed cell: some runs struck (cancelled), some not. Strip the struck runs out
        // BEFORE splitting/matching, so a cancelled class doesn't get imported and doesn't
        // garble whatever quiz/tutorial/exam text sits next to it in the same cell.
        const keptParts: string[] = [];
        for (const run of strikeInfo.runs) {
          if (run.struck) {
            if (run.text.trim()) {
              skippedStrikethrough.push({
                sessionDate,
                slotLabel: slot.label,
                rawText: run.text.trim(),
                reason: "Struck through in source sheet — treated as cancelled, not imported",
              });
            }
          } else {
            keptParts.push(run.text);
          }
        }
        cellText = keptParts.join(" ");
      } else {
        cellText = rawCellText;
      }

      for (const entryText of splitCellEntries(fixAssamMissingSessionPrefix(fixGuestSessionInversion(cellText)))) {
        if (NO_CLASS_MARKERS.has(entryText)) continue;

        // "Independence Day" gets split across two non-adjacent cells in the same row
        // (e.g. "Independence" in the Session 1 column, "Day" in the Session 5 column) —
        // an artifact of how the sheet lays out that one holiday row. Recognized by exact
        // match only (narrow, so it can't accidentally catch anything else): the
        // "Independence" half becomes the actual holiday event; the "Day" half is known
        // redundant and silently dropped rather than logged as unmapped noise.
        const normalizedEntry = entryText.trim().toLowerCase();
        if (normalizedEntry === "independence") {
          unmapped.push({
            sessionDate,
            slotLabel: slot.label,
            rawText: "Independence Day",
            reason: "Did not match the standard '{code} (section) - Sn (room)' pattern — likely an exam/quiz/tutorial/one-off. Route manually to important_events or review.",
          });
          continue;
        }
        if (normalizedEntry === "day") continue; // redundant half of the same holiday, see above

        // Strip a quiz glued directly onto the front of a real class (no separator) BEFORE
        // attempting session-matching, so the quiz text can't get swallowed into the class's
        // subject code. The stripped fragment goes to `unmapped` verbatim — the existing
        // event classifier (parseEvents.ts) already knows how to turn "{code} Quiz (time)"
        // into a proper quiz event on its own, no need to duplicate that logic here.
        let textForSessionMatching = entryText;
        const leadingQuizMatch = entryText.match(LEADING_QUIZ_RE);
        if (leadingQuizMatch) {
          const [, quizCode, quizTime, remainder] = leadingQuizMatch;
          unmapped.push({
            sessionDate,
            slotLabel: slot.label,
            rawText: `${quizCode.trim()} ${quizTime}`,
            reason: "Did not match the standard '{code} (section) - Sn (room)' pattern — likely an exam/quiz/tutorial/one-off. Route manually to important_events or review.",
          });
          textForSessionMatching = remainder.trim();
        }

        const { matches, leftover } = extractSessionsFromChunk(textForSessionMatching, singlePeriodMinutes);

        // A bare trailing time (e.g. "08:30 AM" left over after a real class matched)
        // means that specific class actually starts at a different time than the normal
        // slot — apply it as an override to the match it trails, preserving the slot's
        // normal duration (shift both start and end by the same amount), then remove it
        // from `leftover` so it isn't also reported as an unmapped fragment.
        const bareTimeIdx = leftover.findIndex((l) => BARE_TIME_RE.test(l));
        if (bareTimeIdx !== -1 && matches.length > 0) {
          const bt = leftover[bareTimeIdx].match(BARE_TIME_RE)!;
          const overrideStart = to24(bt[1], bt[2], bt[3]);
          const deltaMin = timeToMinutes(overrideStart) - timeToMinutes(slot.startTime);
          const lastMatch = matches[matches.length - 1];
          if (lastMatch.overrideStartTime === undefined) {
            // don't clobber a genuine double-period override from Stage 0
            lastMatch.overrideStartTime = overrideStart;
            lastMatch.overrideEndTime = addMinutes(slot.endTime, deltaMin);
          }
          leftover.splice(bareTimeIdx, 1);
        }

        for (const match of matches) {
          const subjectCode = normalizeCode(match.rawCode);
          sessions.push({
            subjectCode,
            rawCode: match.rawCode,
            sectionLabel: match.section,
            sessionNumber: match.sessionNumber,
            room: applyKnownRoomOverride(subjectCode, match.sessionNumber, match.room),
            sessionDate,
            startTime: match.overrideStartTime ?? slot.startTime,
            endTime: match.overrideEndTime ?? slot.endTime,
            sessionLabel: null,
          });
        }

        for (const stray of leftover) {
          // Named one-off class (e.g. "IMC - COIL Interaction") — a real session for a real
          // subject, just without an "Sn". Checked here, on the leftovers, rather than as
          // another stage inside extractSessionsFromChunk, because the number it gets is
          // derived from the date and slot, which only this loop knows about.
          const specialMatch = stray.match(SPECIAL_SESSION_RE);
          if (specialMatch) {
            const [, rawCode, section, name, room] = specialMatch;
            if (rawCode.trim()) {
              const subjectCode = normalizeCode(rawCode.trim());
              sessions.push({
                subjectCode,
                rawCode: rawCode.trim(),
                sectionLabel: section ?? null,
                sessionNumber: specialSessionNumber(sessionDate, slot.label),
                room: room?.trim() || null,
                sessionDate,
                startTime: slot.startTime,
                endTime: slot.endTime,
                sessionLabel: name.replace(/\s+/g, " ").trim(),
              });
              continue;
            }
          }

          unmapped.push({
            sessionDate,
            slotLabel: slot.label,
            rawText: stray,
            reason: "Did not match the standard '{code} (section) - Sn (room)' pattern — likely an exam/quiz/tutorial/one-off. Route manually to important_events or review.",
          });
        }
      }
    }
  }

  return { sessions, unmapped, skippedStrikethrough };
}

