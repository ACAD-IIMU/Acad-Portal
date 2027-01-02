import { NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
// Types only (erased at build time). The parsers themselves (xlsx etc.) and the Google Drive
// client are loaded with `await import(...)` further down, only on a run that actually has a
// changed sheet to parse — see "CPU" below.
import type { ParsedSession, UnmappedEntry } from "@/lib/parseTimetable";
import type { EndTermExamEntry } from "@/lib/parseGridTimetable";
import { driveForServiceAccount, TIMETABLE_SERVICE_ACCOUNT } from "@/lib/googleClients";
import { TERM_5 } from "@/lib/term5";
import { TERM_2 } from "@/lib/term2";
import { TERM_3 } from "@/lib/term3";
import { TERM_6 } from "@/lib/term6";

// CPU (Nov 2026 fix — Vercel Hobby bills Active CPU, 4 h/month free):
// This route used to be called every hour per batch (cron-job.org; since Nov 2026 the acad@ Apps
// Script calls it only when a sheet was edited), but the timetable sheet changes only
// a few times a week. Every call used to download the workbook, parse it (xlsx + strikethrough
// XML) and rewrite sessions/important_events even when nothing had changed — ~2 s of CPU per call,
// most of it on a cold start loading the parsing libraries.
//
// Now each call first asks Drive for the file's version (one tiny metadata call) and compares it
// with the version this route last synced successfully (table timetable_sync_state — create it
// with supabase/egress/step2_timetable_skip.sql). Same version → answer "unchanged" and stop:
// nothing downloaded, no parser loaded, nothing written.
//
// A full sync still happens:
//   - whenever the sheet changes (new Drive version),
//   - after every deploy (the commit is part of the fingerprint, so parser fixes apply at once),
//   - once a day from the Vercel Cron in vercel.json (safety net, e.g. after re-seeding
//     subjects/sections in the database, which doesn't change the sheet),
//   - on demand with &force=1.
// If the state table is missing or can't be read, the route simply syncs in full as before.
const SKIP_UNCHANGED_TABLE = "timetable_sync_state";

// Protects this endpoint from being hit by anyone but Vercel Cron / you manually.
// Vercel Cron sends this header automatically; for manual testing, pass ?secret=... instead.
//
// Free-tier change (Nov 2026): cron-job.org is retired. The Apps Script inside acad@ (every 10
// min, apps-script/acad-calendar-sync.gs) now checks each timetable file's "last edited" time
// in Google Drive itself — free, no Vercel involved — and calls this route only when a sheet
// was actually edited. It authenticates with the secret it already holds, in a header
// (Authorization: Bearer CALENDAR_SYNC_SECRET), so no secret sits in a URL any more.
function isAuthorized(req: Request): boolean {
  const url = new URL(req.url);
  const secretParam = url.searchParams.get("secret");
  const header = req.headers.get("authorization");
  const isSet = (v: string | undefined): v is string => typeof v === "string" && v.length > 0;
  return (
    (isSet(process.env.SYNC_SECRET) && secretParam === process.env.SYNC_SECRET) ||
    (isSet(process.env.CRON_SECRET) && header === `Bearer ${process.env.CRON_SECRET}`) ||
    (isSet(process.env.CALENDAR_SYNC_SECRET) && header === `Bearer ${process.env.CALENDAR_SYNC_SECRET}`)
  );
}

// Now batch-parameterized via ?batch=mba1|mba2 (defaults to mba2 -- the existing
// Vercel Cron entry hits this route with NO query string at all, so the default has
// to reproduce exactly what this route always did, unchanged, for that cron to keep
// working without also editing vercel.json's existing entry).
//
// mba1's fileId points at a NATIVE Google Sheet (confirmed directly via the
// check-mba1-drive-access.ts diagnostic — mimeType
// application/vnd.google-apps.spreadsheet), not an uploaded .xlsx like mba2's file,
// hence isNativeSheet + the files.export branch below instead of files.get.
//
// UPDATE: mba1 now targets TERM_2 ('Term II') instead of TERM_1 -- Term I ended
// 26 Sep 2026 and MBA1's live term has rolled over, per the transition this config
// was always going to need (see lib/term2.ts's header comment). Term II's
// `subjects`/`sections` rows already exist in the DB (seeded + enrollments derived
// from Term I's own enrollment rows), so this route should resolve real sessions
// against them now, not fall into `unresolvedSubjectCodes` the way the original
// Term I run did on its first-ever call. If a sync run's response still shows a
// large unresolvedSubjectCodes list, that's the signal something in that seeding
// is actually missing or mismatched -- check it there, not here.
interface ParseResult {
  sessions: ParsedSession[];
  unmapped: UnmappedEntry[];
  skippedStrikethrough: UnmappedEntry[];
  // Only ever populated by parseGridTimetableWorkbook (MBA1) -- optional so
  // parseTimetableWorkbook's (MBA2) return type, which has no such concept, still
  // satisfies this same shared interface without needing a matching empty field.
  endTermExams?: EndTermExamEntry[];
}

const BATCH_CONFIGS: Record<
  string,
  {
    fileId: string;
    // Usually one term. More than one while a batch overlaps two terms (all read from
    // the same workbook, one tab each) -- see the Term VI note on mba2 below.
    terms: string[];
    batchLabel: string;
    isNativeSheet: boolean;
    // Loaded on demand (see "CPU" above) -- importing a parser pulls in xlsx.
    parse: (buffer: Buffer, term: string) => Promise<ParseResult>;
  }
> = {
  mba2: {
    fileId: "1OjH92BHuiKBIqai-YTiR0Hx2DFZ2lkpM", // MBA 2025-27 Batch Timetable.xlsx
    // Term VI is synced alongside Term V (Dec 2026) so students can see and plan the
    // next term on Home while Term V's last classes and exams (to 19 Dec) still show.
    // Once Term V is over, drop TERM_5 from this list: its rows simply stay as they were.
    terms: [TERM_5, TERM_6],
    batchLabel: "MBA 2025-27",
    isNativeSheet: false,
    parse: async (buffer, term) => (await import("@/lib/parseTimetable")).parseTimetableWorkbook(buffer, term),
  },
  mba1: {
    // Same workbook as before -- it has always had both a "Term-I" and a "Term-II"
    // tab (confirmed via wb.SheetNames when the Term-I parser was first built).
    // parseGridTimetableWorkbook matches its target sheet by normalizing `term`
    // against every tab name (see lib/parseGridTimetable.ts's
    // normalizeSheetName/matchedSheetName logic), so switching this to TERM_2 is
    // enough on its own to make this route read the "Term-II" tab instead --
    // no parser change needed, and nothing here needs a new fileId.
    fileId: "1U-SwYxSrFhmrfggRaVtp-v3zmnH1cKAATvjzHskArps", // MBA 2026-28 Batch Timetable (native Google Sheet)
    // Term III (Jan 2027) is read from the "Term-III" tab of the same workbook, alongside Term II
    // so Term II's last classes/exams still show. Once Term II is over, drop TERM_2 here and in
    // BATCH_TERMS (lib/calendarInvites.ts), lib/googleCalendar.ts and app/home/page.tsx.
    terms: [TERM_2, TERM_3],
    batchLabel: "MBA 2026-28",
    isNativeSheet: true,
    // Term II's tab is a grid (one column group per section) -> parseGridTimetable. Term III's tab
    // (Jan 2027) is laid out like MBA2's: Month/Date/Day, then six time-slot columns S1-S6, each
    // cell listing "COURSE (Sec) - Sn (room) / ..." -> the slot-column parser already used for MBA2.
    parse: async (buffer, term) =>
      term === TERM_3
        ? (await import("@/lib/parseTimetable")).parseTimetableWorkbook(buffer, term)
        : (await import("@/lib/parseGridTimetable")).parseGridTimetableWorkbook(buffer, term),
  },
};

// Known abbreviations used in the sheet(s) that don't normalize-match the full
// subject name. Kept shared across batches for now -- harmless for whichever batch
// doesn't trigger a given alias, and MBA1's own set (if any turn out to be needed)
// isn't known yet since only Term I has been inspected so far.
const EVENT_CODE_ALIASES: Record<string, string> = {
  REV: "REVMGMT" // "ReV" alone, used in MBA2's end-of-term exam block, for "Rev Mgmt"
};

export async function GET(req: Request) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const url = new URL(req.url);
  const batchParam = url.searchParams.get("batch") ?? "mba2";
  const config = BATCH_CONFIGS[batchParam];
  if (!config) {
    return NextResponse.json(
      { error: `Unknown batch "${batchParam}". Valid values: ${Object.keys(BATCH_CONFIGS).join(", ")}` },
      { status: 400 }
    );
  }
  const TERMS = config.terms;
  const BATCH_LABEL = config.batchLabel;

  const supabase = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!, // matches the var name already set in this project
    process.env.SUPABASE_SERVICE_ROLE_KEY! // service role — RLS doesn't apply, this runs server-side only
  );

  // 1) Auth as the service account (drive.readonly) — light client, see lib/googleClients.ts.
  const drive = await driveForServiceAccount(TIMETABLE_SERVICE_ACCOUNT());

  // 1a) One small metadata call, shared by the settle check and the unchanged check below.
  //     Best-effort: if it fails, both checks are skipped and the run syncs in full.
  let meta: { modifiedTime?: string | null; version?: string | null; md5Checksum?: string | null } | null = null;
  try {
    meta = (await drive.files.get({ fileId: config.fileId, fields: "modifiedTime,version,md5Checksum" })).data;
  } catch (err: any) {
    console.warn("metadata check failed, syncing in full:", err?.message ?? err);
  }

  // 1b) Unchanged since the last successful sync → stop here (see "CPU" at the top).
  //     The daily Vercel Cron call (Authorization header) and &force=1 always run in full.
  const isVercelCron = req.headers.get("authorization") === `Bearer ${process.env.CRON_SECRET}`;
  const force = url.searchParams.get("force") === "1" || isVercelCron;
  const fileFingerprint = meta?.version
    ? [
        meta.version,
        meta.modifiedTime ?? "",
        meta.md5Checksum ?? "",
        TERMS.join(","),
        BATCH_LABEL,
        process.env.VERCEL_GIT_COMMIT_SHA ?? "local",
      ].join("|")
    : null;
  let lastSynced: { file_fingerprint: string; synced_at: string } | null = null;
  if (fileFingerprint) {
    const { data, error } = await supabase
      .from(SKIP_UNCHANGED_TABLE)
      .select("file_fingerprint, synced_at")
      .eq("batch", batchParam)
      .maybeSingle();
    if (error) console.warn(`${SKIP_UNCHANGED_TABLE} not readable, syncing in full:`, error.message);
    else lastSynced = data;
  }
  if (!force && fileFingerprint && lastSynced?.file_fingerprint === fileFingerprint) {
    return NextResponse.json({
      ok: true,
      skipped: "unchanged",
      batch: batchParam,
      terms: TERMS,
      sheetLastEdited: meta?.modifiedTime ?? null,
      lastFullSync: lastSynced.synced_at,
      note: "Sheet unchanged since the last full sync -- nothing downloaded or written. Add &force=1 to sync anyway.",
    });
  }

  // Optional settle window (?settle=<seconds>), used by the frequent external scheduler
  // (cron-job.org), not by the daily Vercel cron. If the sheet was edited within the
  // last <settle> seconds, the office may be mid-edit (e.g. cleared the old slot but not
  // yet typed the new one) — syncing that half-state would tell students a class was
  // cancelled when it was only moving. So skip this run; the next one picks it up once
  // the sheet has been quiet. Best-effort: if the check itself fails, sync as normal.
  const settleSeconds = Number(url.searchParams.get("settle") ?? "0");
  if (Number.isFinite(settleSeconds) && settleSeconds > 0 && meta?.modifiedTime) {
    const modifiedAt = Date.parse(meta.modifiedTime);
    const quietForMs = Date.now() - modifiedAt;
    if (!Number.isNaN(modifiedAt) && quietForMs < settleSeconds * 1000) {
      return NextResponse.json({
        ok: true,
        skipped: "settling",
        batch: batchParam,
        sheetLastEdited: meta.modifiedTime,
        quietForSeconds: Math.round(quietForMs / 1000),
        settleSeconds,
      });
    }
  }

  let buffer: Buffer;
  try {
    if (config.isNativeSheet) {
      // Native Google Sheets can't be downloaded via files.get -- Drive rejects that
      // with "This file cannot be downloaded directly. Please use Export instead."
      // Confirmed directly for mba1's file before writing this branch, not assumed.
      const fileRes = await drive.files.export(
        {
          fileId: config.fileId,
          mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        },
        { responseType: "arraybuffer" }
      );
      buffer = Buffer.from(fileRes.data as ArrayBuffer);
    } else {
      const fileRes = await drive.files.get(
        { fileId: config.fileId, alt: "media" },
        { responseType: "arraybuffer" }
      );
      buffer = Buffer.from(fileRes.data as ArrayBuffer);
    }
  } catch (err: any) {
    return NextResponse.json(
      { error: "Failed to download timetable from Drive", detail: err.message },
      { status: 502 }
    );
  }

  // 2)–5) run once per term this batch syncs. MBA2 syncs Term V and Term VI together
  //    while students plan the next term (see `terms` in BATCH_CONFIGS). Each term is
  //    parsed from its own tab and written under its own term label, so one never
  //    touches the other's sessions or events.
  const termResults: Record<string, unknown>[] = [];
  for (const TERM of TERMS) {
      // 2) Parse it -- MBA2 uses the existing per-slot-column parser; MBA1 uses the
      //    section-block-column parser (see lib/parseGridTimetable.ts for why they're
      //    genuinely different grammars, not a config-swap of the same one).
      let parsed: ParseResult;
      try {
        parsed = await config.parse(buffer, TERM);
      } catch (err: any) {
        // e.g. no tab named after this term. Stops the run before anything else is written,
        // and the sheet version isn't saved, so the next call tries again.
        return NextResponse.json(
          { error: `Failed to read the ${TERM} tab`, detail: err?.message ?? String(err), termsDone: termResults },
          { status: 500 }
        );
      }
      const { sessions, unmapped, skippedStrikethrough, endTermExams = [] } = parsed;
      const [{ normalizeCode }, { extractEventsFromUnmapped }] = await Promise.all([
        import("@/lib/parseTimetable"),
        import("@/lib/parseEvents"),
      ]);

      // 3) Resolve subject_id / section_id via the tables already populated from the
      //    enrollment import. Now scoped by batch_label as well as term -- this is the
      //    exact reason that column was added (see the batch_label_step*.sql migration):
      //    without it, the moment MBA1 and some future batch ever share a term label,
      //    this lookup would silently match the wrong batch's subject rows.
      const { data: subjects, error: subjErr } = await supabase
        .from("subjects")
        .select("id, name")
        .eq("term", TERM)
        .eq("batch_label", BATCH_LABEL);
      if (subjErr) {
        return NextResponse.json({ error: "Failed to load subjects", detail: subjErr.message }, { status: 500 });
      }
      const subjectByNormCode = new Map(subjects.map((s) => [normalizeCode(s.name), s.id]));

      const { data: sections, error: secErr } = await supabase
        .from("sections")
        .select("id, subject_id, section_label")
        .eq("term", TERM)
        .eq("batch_label", BATCH_LABEL);
      if (secErr) {
        return NextResponse.json({ error: "Failed to load sections", detail: secErr.message }, { status: 500 });
      }
      const sectionByKey = new Map(
        sections.map((s) => [`${s.subject_id}::${s.section_label}`, s.id])
      );

      const rowsToInsert: Array<{
        subject_id: string;
        term: string;
        batch_label: string;
        section_id: string | null;
        session_number: number;
        session_date: string;
        start_time: string;
        end_time: string;
        room: string | null;
        session_label: string | null;
      }> = [];
      const unresolvedSubjects: string[] = [];

      for (const s of sessions) {
        const subjectId = subjectByNormCode.get(s.subjectCode);
        if (!subjectId) {
          unresolvedSubjects.push(`${s.rawCode} (normalized: ${s.subjectCode})`);
          continue;
        }
        const sectionId = s.sectionLabel
          ? sectionByKey.get(`${subjectId}::${s.sectionLabel}`) ?? null
          : null;

        rowsToInsert.push({
          subject_id: subjectId,
          term: TERM,
          batch_label: BATCH_LABEL,
          section_id: sectionId,
          session_number: s.sessionNumber,
          session_date: s.sessionDate,
          start_time: s.startTime,
          end_time: s.endTime,
          room: s.room,
          // Null for every normal numbered class; set for MBA2's named one-offs (e.g.
          // "COIL Interaction") and for MBA1's unnumbered/Cohort entries (e.g. "MOC",
          // "Excel Cohort 2, Session 6 (LAB)") -- see lib/parseGridTimetable.ts.
          session_label: s.sessionLabel,
        });
      }

      // 3b) De-duplicate against the SAME natural key sync_sessions_for_term upserts on
      //     (subject, section, term, session_number). Postgres refuses an ON CONFLICT DO
      //     UPDATE whose input batch contains that key twice -- "command cannot affect row a
      //     second time" -- and rejects the WHOLE call, so a single duplicated cell in the
      //     source sheet takes down the entire sync rather than just itself. That is exactly
      //     what happened once a multi-line cell started yielding a real class (see
      //     lib/parseGridTimetable.ts): a session the sheet states twice became two rows.
      //
      //     Rows with a NULL session_number are deliberately NOT de-duplicated: Postgres
      //     treats NULLs as distinct in a unique index by default, so they cannot collide
      //     with each other, and collapsing them here would silently drop legitimately
      //     repeated named one-offs (MOC, "Excel Cohort 2", ...) that carry no number.
      //
      //     Duplicates are REPORTED, not silently swallowed -- a collision is usually a real
      //     quirk in the sheet worth a human look (the same class written into two slots),
      //     and the previous behavior of failing loudly at least made it visible. This keeps
      //     it visible while letting the other ~640 sessions through.
      const seenSessionKeys = new Set<string>();
      const duplicateSessions: string[] = [];
      const dedupedRowsToInsert = rowsToInsert.filter((r) => {
        if (r.session_number === null || r.session_number === undefined) return true;
        const key = `${r.subject_id}::${r.section_id ?? ""}::${r.session_number}`;
        if (seenSessionKeys.has(key)) {
          duplicateSessions.push(`session ${r.session_number} on ${r.session_date} (subject ${r.subject_id}, section ${r.section_id ?? "none"})`);
          return false;
        }
        seenSessionKeys.add(key);
        return true;
      });

      // 4) Atomic upsert: matches each row against its stable natural key (subject, section,
      //    term, session_number) — updates in place if that class already existed (keeping its
      //    id stable, so anything attached to it like a future preread stays attached), inserts
      //    if genuinely new, and removes anything no longer present in this sync's data. All in
      //    one Postgres function call, so a failure partway through can't leave sessions half-
      //    deleted the way the old separate delete-then-insert calls could.
      //
      //    NOT YET CONFIRMED (flagging rather than assuming): whether sync_sessions_for_term
      //    (a Postgres function, not tracked in this repo -- same as other ad-hoc DB
      //    objects) itself scopes its delete/match logic by batch_label as well as term,
      //    now that the column exists. It isn't a problem THIS year (mba1's "Term I" and
      //    mba2's "Term V" don't collide), but is worth checking -- and updating if
      //    needed -- before relying on this for a second full academic cycle.
      const { data: syncResult, error: syncErr } = await supabase.rpc("sync_sessions_for_term", {
        target_term: TERM,
        target_batch_label: BATCH_LABEL,
        rows: dedupedRowsToInsert,
      });
      if (syncErr) {
        return NextResponse.json({ error: "Failed to sync sessions", detail: syncErr.message }, { status: 500 });
      }
      const { upserted_count: upsertedCount, deleted_count: deletedCount } = syncResult[0];

      // 5) Classify whatever didn't match a session pattern: quizzes, exams, tutorials, guest
      //    sessions, registration all get pulled out here; anything left over genuinely isn't
      //    an event (e.g. the MG joint-period notation) and stays in the final unmapped list.
      const { events: extractedEvents, stillUnmapped } = extractEventsFromUnmapped(unmapped);

      // Safety net: a quiz or exam names a subject, so if that subject can't be found it must
      // NOT be stored subject-less -- a subject-less event is shown to (and invited for) the
      // whole batch. That is exactly how "IM Quiz" reached every MBA2 student in Oct 2026.
      // Such events are held back and listed in the response (unresolvedEventCodes) for a
      // human to fix, instead of silently going batch-wide. Other event types keep their
      // previous behaviour (e.g. Registration genuinely has no subject).
      const resolveEventSubject = (code: string | null): string | null =>
        code
          ? subjectByNormCode.get(normalizeCode(code)) ??
            subjectByNormCode.get(EVENT_CODE_ALIASES[normalizeCode(code)] ?? "") ??
            null
          : null;
      const unresolvedEventCodes: string[] = [];
      const events = extractedEvents.filter((e) => {
        if (e.type === "other" || !e.subjectCodeRaw) return true;
        if (resolveEventSubject(e.subjectCodeRaw)) return true;
        unresolvedEventCodes.push(`${e.eventDate} ${e.label} (subject read as "${e.subjectCodeRaw}")`);
        return false;
      });

      const eventRowsToInsert: Array<{
        term: string;
        batch_label: string;
        event_date: string;
        type: "quiz" | "endterm" | "other";
        label: string;
        subject_id: string | null;
        location: string | null;
      }> = events.map((e) => ({
        term: TERM,
        batch_label: BATCH_LABEL,
        event_date: e.eventDate,
        type: e.type,
        label: e.label,
        // Venue, when the source cell states one -- only Guest Session / Tutorial /
        // Additional Session cells ever do (see lib/parseEvents.ts's Pass 3). Null for
        // everything else, which is exactly what the column allows.
        location: e.location ?? null,
        // Reuses the same subject map already built for sessions above — no extra query needed.
        // Null is fine here (e.g. "Registration" has no subject); the column allows it.
        subject_id: resolveEventSubject(e.subjectCodeRaw)
      }));

      // MBA1-only: End-Term exam week entries (see lib/parseGridTimetable.ts) never go
      // through extractEventsFromUnmapped above -- they're identified by matching a
      // subject's full course title, not a Quiz/Exam keyword, so they need their own,
      // separate mapping into the same row shape. Capstone's subjectCode is null by
      // design (it isn't one of the 9 taught subjects), which subjectByNormCode.get
      // already handles the same way a subject-less Registration/Tutorial event does.
      eventRowsToInsert.push(
        ...endTermExams.map((e) => ({
          term: TERM,
          batch_label: BATCH_LABEL,
          event_date: e.eventDate,
          type: "endterm" as const,
          label: e.label,
          subject_id: e.subjectCode ? subjectByNormCode.get(normalizeCode(e.subjectCode)) ?? null : null,
          // Exam-week blocks state a start time (carried into the label) but never a venue.
          location: null
        }))
      );

      // De-duplicate: important_events has no section_id column (unlike `sessions`), so a
      // Quiz/Tutorial that genuinely runs separately per section (confirmed directly --
      // e.g. MBA1's "SM Tutorial 2" appears 5 times in one day's row, once per section,
      // each at a slightly different time) would otherwise become 5 near-identical rows
      // that every student sees all of, with no column to filter down to just their own
      // section. Collapsing to one reminder per (date, label, type, subject) is a
      // deliberate simplification given that schema gap, not an accident: a student is
      // better served by one "SM Tutorial 2 today" reminder than five, and the specific
      // per-section time difference isn't something a section-less table can correctly
      // convey per-student anyway.
      const seenEventKeys = new Set<string>();
      const dedupedEventRows = eventRowsToInsert.filter((e) => {
        const key = `${e.event_date}::${e.label}::${e.type}::${e.subject_id ?? ""}`;
        if (seenEventKeys.has(key)) return false;
        seenEventKeys.add(key);
        return true;
      });

      // Guard against exactly what just happened: a parse that comes back with zero events
      // (wrong sheet, corrupted source data, etc.) should never wipe existing real events —
      // leaving one cycle's data stale is far safer than deleting real quiz/exam reminders
      // with nothing to replace them. Only touch important_events if there's something to
      // actually replace it with. Scoped by batch_label now too, so a stale mba1 sync can
      // never wipe mba2's events (or vice versa) even if they ever shared a term label.
      if (dedupedEventRows.length > 0) {
        const { error: deleteEventsErr } = await supabase
          .from("important_events")
          .delete()
          .eq("term", TERM)
          .eq("batch_label", BATCH_LABEL);
        if (deleteEventsErr) {
          return NextResponse.json(
            { error: "Failed to clear old important_events", detail: deleteEventsErr.message },
            { status: 500 }
          );
        }

        const { error: insertEventsErr } = await supabase.from("important_events").insert(dedupedEventRows);
        if (insertEventsErr) {
          return NextResponse.json(
            { error: "Failed to insert important_events", detail: insertEventsErr.message },
            { status: 500 }
          );
        }
      }

    termResults.push({
      term: TERM,
      sessionsProcessed: dedupedRowsToInsert.length,
      // Non-zero means the sheet states the same (subject, section, session number) more
      // than once. Not fatal any more, but worth reading -- see the de-dup block above.
      duplicateSessionsDropped: duplicateSessions.length,
      duplicateSessionsSample: duplicateSessions.slice(0, 20),
      sessionsUpsertedOrUnchanged: upsertedCount,
      sessionsRemoved: deletedCount,
      unresolvedSubjectCodes: [...new Set(unresolvedSubjects)],
      // Quizzes/exams whose subject couldn't be matched -- held back, not shown to anyone.
      // Should be empty; anything here needs the sheet cell (or EVENT_CODE_ALIASES) fixed.
      unresolvedEventCodes,
      skippedStrikethrough: skippedStrikethrough.length,
      eventsInserted: dedupedEventRows.length,
      unmapped: stillUnmapped.length,
      unmappedSample: stillUnmapped.slice(0, 30), // full list would be large; sample + counts for a quick read
    });
  }

  // 6) Remember which version of the sheet is now in the database, so later calls can skip
  //    while it stays the same. Only reached when every step above succeeded. Best-effort:
  //    if this fails, the next call just syncs in full again.
  let skipStateSaved = false;
  if (fileFingerprint) {
    const { error: stateErr } = await supabase
      .from(SKIP_UNCHANGED_TABLE)
      .upsert(
        { batch: batchParam, file_fingerprint: fileFingerprint, synced_at: new Date().toISOString() },
        { onConflict: "batch" }
      );
    if (stateErr) console.warn(`${SKIP_UNCHANGED_TABLE} not saved:`, stateErr.message);
    else skipStateSaved = true;
  }

  return NextResponse.json({
    ok: true,
    batch: batchParam,
    terms: TERMS,
    // false = the state table is missing (run supabase/egress/step2_timetable_skip.sql) or
    // Drive gave no version -- every call will keep syncing in full until that's fixed.
    skipStateSaved,
    forced: force,
    // One entry per term, same fields this response used to have at the top level.
    results: termResults,
    syncedAt: new Date().toISOString(),
  });
}
