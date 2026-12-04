/**
 * ACAD timetable → Google Calendar
 * ================================
 * Lives inside acad@iimu.ac.in (script.google.com), NOT in the portal.
 *
 * Every RUN_EVERY_MINUTES (10) minutes it:
 *   0. checks whether either timetable sheet was edited (Google Drive "last updated" time —
 *      free, no portal involved) and, only if one was, asks the portal to re-read it
 *      (GET /api/sync-timetable). This replaced cron-job.org in Nov 2026.
 *      Between 11 PM and 6 AM IST it stops here unless a sheet was edited (steps 1–4 skipped).
 *   1. asks the portal "what should change on the calendars?"
 *        (POST /api/calendar/invites/plan)
 *   2. carries it out:
 *        - creates ACAD section calendars (a few per run) and shares each one read-only
 *          with everyone at iimu.ac.in — without any sharing email
 *        - creates / updates / removes class events on those section calendars
 *          (no guests → no invitations, no Accept/Decline, no RSVP replies to acad@)
 *        - keeps the old guest-invite events on acad@'s own calendar in step while
 *          students move over, then removes them quietly
 *   3. tells the portal what it did (POST /api/calendar/invites/ack) — the portal then
 *      sends phone alerts for last-minute changes
 *   4. asks the portal to add any missing section calendars to students' own Google
 *      Calendars (POST /api/calendar/feeds/subscribe)
 *
 * The portal decides everything; this script just passes its choices on to Google.
 * No class change ever emails students once section calendars are on.
 *
 * One-time setup (see apps-script/README.md for the click-by-click version):
 *   - Services (+) → add "Google Calendar API" (identifier: Calendar)
 *   - Project Settings → Script properties → add CALENDAR_SYNC_SECRET
 *   - Run setupOnce() and approve the permissions
 *
 * Everything here is safe to run again: creating an event that already exists turns
 * into an update, removing one that is already gone counts as done, and a section
 * calendar is never created twice (its ID is remembered in Script properties).
 */

var PORTAL_URL = 'https://acad-student-portal.vercel.app';
var CALENDAR_ID = 'primary';               // acad@'s own calendar (old guest invites)
var TIME_BUDGET_MS = 4.5 * 60 * 1000;      // Apps Script stops runs at 6 minutes
var PAUSE_BETWEEN_CALLS_MS = 150;          // be gentle with Google's rate limits
var ALERT_EVERY_HOURS = 6;                 // don't email acad@ about the same problem more often
var ALERT_ACCESS_EVERY_HOURS = 24;         // sheet-sharing warnings: students aren't affected (hourly
                                           // fallback), so a daily reminder is enough

// How often the timer runs. Apps Script only allows 1, 5, 10, 15 or 30.
// 10, not 5: a timetable edit reaches calendars within ~13 min (3 min settle + up to 10), and a
// run can last up to ~5.5 min (TIME_BUDGET_MS + portal calls) — at 5 minutes the lock below
// would regularly turn the next run away. A quiet run is one cheap portal call (it skips when
// nothing changed), so this is not a cost question. Change it here, then run setupOnce() again.
var RUN_EVERY_MINUTES = 10;

// Timetable sheets the portal reads (same file IDs as BATCH_CONFIGS in
// app/api/sync-timetable/route.ts — if a batch moves to a new file, change it in both places).
var TIMETABLES = {
  mba2: '1OjH92BHuiKBIqai-YTiR0Hx2DFZ2lkpM',            // MBA 2025-27 Batch Timetable.xlsx
  mba1: '1U-SwYxSrFhmrfggRaVtp-v3zmnH1cKAATvjzHskArps'  // MBA 2026-28 Batch Timetable (Google Sheet)
};
var SETTLE_SECONDS = 180;       // wait until a sheet has been quiet this long (office mid-edit)
var FALLBACK_EVERY_MINUTES = 60; // if acad@ can't see a sheet in Drive, ask the portal hourly instead
var NIGHT_FROM_HOUR = 23;        // IST: no calendar runs from 11 PM ...
var NIGHT_TO_HOUR = 6;           // ... to 6 AM, unless a timetable sheet was edited

/** Run once by hand after pasting the script (and again after changing RUN_EVERY_MINUTES).
 *  Replaces any existing timer with one every RUN_EVERY_MINUTES and shows a preview.
 *  Safe to run again: it never leaves two timers behind. */
function setupOnce() {
  if ([1, 5, 10, 15, 30].indexOf(RUN_EVERY_MINUTES) === -1) {
    throw new Error('RUN_EVERY_MINUTES must be 1, 5, 10, 15 or 30 (Apps Script limit), not ' + RUN_EVERY_MINUTES);
  }
  getSecret_(); // stops here with a clear message if the secret is missing
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runCalendarSync') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runCalendarSync').timeBased().everyMinutes(RUN_EVERY_MINUTES).create();
  Logger.log('Timer created: runCalendarSync will run every ' + RUN_EVERY_MINUTES + ' minutes.');
  previewPlan();
}

/** Read-only: shows what the next run would do. Changes nothing. */
function previewPlan() {
  var preview = callPortal_('get', '/api/calendar/invites/plan');
  Logger.log(JSON.stringify(preview, null, 2));
  return preview;
}

/** The job the timer runs. */
function runCalendarSync() {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return; // a previous run is still going — let it finish

  try {
    // Step 0 — timetable sheets. A problem here never stops the calendar sync.
    var timetableSynced = false;
    try {
      timetableSynced = checkTimetables_();
    } catch (e) {
      Logger.log('Timetable check failed (will retry in ' + RUN_EVERY_MINUTES + ' minutes): ' + e);
    }

    // Night: nobody needs calendar changes at 2 AM, so don't wake the portal for nothing.
    // Skip — unless a sheet was just edited, so a late change still reaches calendars and
    // phones straight away.
    if (isNight_() && !timetableSynced) return;

    var plan = callPortal_('post', '/api/calendar/invites/plan', {});
    if (plan.paused) return;
    if (plan.held) {
      alertOnce_('held', 'ACAD calendar sync is on hold — needs a human',
        plan.reason + '\n\nNothing has been changed on anyone’s calendar.');
      return;
    }
    clearAlert_('held');

    var started = Date.now();
    var results = [];
    for (var i = 0; i < plan.ops.length; i++) {
      if (Date.now() - started > TIME_BUDGET_MS) break; // the rest is picked up next run
      results.push(applyOp_(plan.ops[i]));
      Utilities.sleep(PAUSE_BETWEEN_CALLS_MS);
    }

    if (results.length > 0) {
      callPortal_('post', '/api/calendar/invites/ack', { results: results });
    }

    // Add missing section calendars to students' own Google Calendars. A problem here
    // never stops the calendar sync — it is simply retried next run. Skipped when the portal
    // already said that pass has nothing to do (feedsQuiet), so a quiet run is ONE portal call.
    if (!(plan.skipped && plan.feedsQuiet)) {
      try {
        callPortal_('post', '/api/calendar/feeds/subscribe', {});
      } catch (e) {
        Logger.log('Adding calendars to students failed (will retry): ' + e);
      }
    }

    var failed = results.filter(function (r) { return !r.ok; });
    if (failed.length > 0) {
      alertOnce_('failed', 'ACAD calendar sync: ' + failed.length + ' change(s) failed',
        failed.slice(0, 10).map(function (r) { return r.op + ' ' + r.summary + ' — ' + r.error; }).join('\n') +
        '\n\nThey will be retried automatically every ' + RUN_EVERY_MINUTES + ' minutes.');
    } else {
      clearAlert_('failed');
    }
    clearAlert_('error'); // reached the end without an error
  } catch (e) {
    alertOnce_('error', 'ACAD calendar sync stopped with an error', String((e && e.stack) || e));
    throw e;
  } finally {
    lock.releaseLock();
  }
}

/** Carries out one operation and reports back (everything the portal sent, minus the event body). */
function applyOp_(op) {
  var result = {};
  for (var k in op) {
    if (op.hasOwnProperty(k) && k !== 'resource') result[k] = op[k];
  }
  result.ok = false;
  result.error = null;

  var calendarId = op.calendarId || CALENDAR_ID;
  var args = { sendUpdates: op.sendUpdates || 'none' };

  try {
    if (op.op === 'createCalendar') {
      result.createdCalendarId = createSectionCalendar_(op);
    } else if (op.op === 'create') {
      try {
        Calendar.Events.insert(op.resource, calendarId, args);
      } catch (e) {
        if (!isAlreadyExists_(e)) throw e;
        // Same ID used before (e.g. a class that was cancelled and then put back):
        // bring the old event back to life with the new details.
        Calendar.Events.update(op.resource, calendarId, op.eventId, args);
      }
    } else if (op.op === 'update') {
      try {
        Calendar.Events.update(op.resource, calendarId, op.eventId, args);
      } catch (e) {
        if (!isNotFound_(e)) throw e;
        Calendar.Events.insert(op.resource, calendarId, args); // someone deleted it by hand
      }
    } else if (op.op === 'delete') {
      try {
        removeEvent_(calendarId, op.eventId, args);
      } catch (e) {
        if (!isNotFound_(e)) throw e; // already gone = done
      }
    } else {
      throw new Error('Unknown operation: ' + op.op);
    }
    result.ok = true;
  } catch (e) {
    result.error = String((e && e.message) || e).slice(0, 500);
  }
  return result;
}

/**
 * Creates one ACAD section calendar (once — its ID is remembered, so a retry never makes a
 * second copy) and shares it read-only with the whole iimu.ac.in domain. One sharing rule
 * per calendar, with sharing emails switched off.
 */
function createSectionCalendar_(op) {
  var props = PropertiesService.getScriptProperties();
  var propKey = 'FEED_' + String(op.key).replace(/^feed:/, '');
  var calendarId = props.getProperty(propKey);

  if (calendarId) {
    try {
      Calendar.Calendars.get(calendarId);
    } catch (e) {
      if (!isNotFound_(e)) throw e;
      calendarId = null; // deleted by hand — make a fresh one
    }
  }
  if (!calendarId) {
    var created = Calendar.Calendars.insert(op.resource);
    calendarId = created.id;
    props.setProperty(propKey, calendarId);
  }

  try {
    Calendar.Acl.insert(
      { role: 'reader', scope: { type: 'domain', value: op.shareDomain || 'iimu.ac.in' } },
      calendarId,
      { sendNotifications: false }
    );
  } catch (e) {
    if (!isAlreadyExists_(e)) throw e;
  }
  return calendarId;
}

// The advanced service names "delete" as "remove" (delete is a reserved word in JS).
function removeEvent_(calendarId, eventId, args) {
  var fn = Calendar.Events.remove || Calendar.Events['delete'];
  return fn.call(Calendar.Events, calendarId, eventId, args);
}

function errorCode_(e) {
  return (e && e.details && e.details.code) || null;
}

function isAlreadyExists_(e) {
  return errorCode_(e) === 409 || /already exists|duplicate/i.test(String(e && e.message));
}

function isNotFound_(e) {
  var code = errorCode_(e);
  return code === 404 || code === 410 || /not found|has been deleted|\b404\b|\b410\b/i.test(String(e && e.message));
}

/**
 * Asks the portal to re-read a timetable sheet only when it was edited since the last time
 * the portal read it. The "was it edited?" check is a Google Drive lookup done here, inside
 * acad@ — it costs the portal (Vercel) nothing. Returns true if the portal re-read a sheet.
 *
 * Remembered per sheet in Script properties: TT_SEEN_<batch> = the sheet's "last updated"
 * time that the portal has already read.
 */
function checkTimetables_() {
  var props = PropertiesService.getScriptProperties();
  var synced = false;
  for (var batch in TIMETABLES) {
    if (!TIMETABLES.hasOwnProperty(batch)) continue;
    var seenKey = 'TT_SEEN_' + batch;
    var lastUpdated = null;
    try {
      lastUpdated = DriveApp.getFileById(TIMETABLES[batch]).getLastUpdated().getTime();
      clearAlert_('tt_access_' + batch, 'ACAD timetable: acad@ can open the ' + batch + ' sheet again',
        'acad@ can read the ' + batch + ' timetable again, so changes reach the portal within ' +
        'minutes instead of hourly. Nothing else to do.');
    } catch (e) {
      // acad@ can't open this sheet (not shared with it?). Fall back to asking the portal
      // hourly — the portal checks the sheet itself and skips cheaply when nothing changed.
      var fbKey = 'TT_FALLBACK_' + batch;
      var lastFallback = Number(props.getProperty(fbKey) || 0);
      if (Date.now() - lastFallback < FALLBACK_EVERY_MINUTES * 60 * 1000) continue;
      props.setProperty(fbKey, String(Date.now()));
      alertOnce_('tt_access_' + batch, 'ACAD timetable: acad@ cannot open the ' + batch + ' sheet',
        'acad@ could not read the ' + batch + ' timetable file in Google Drive (' + e + ').\n\n' +
        'Timetable changes still reach the portal, but only hourly. Share the sheet with ' +
        'acad@iimu.ac.in (Viewer is enough) to make it near-instant again.\n\n' +
        'You will get this reminder at most once a day, and one "can open it again" email once it is fixed.',
        ALERT_ACCESS_EVERY_HOURS);
      var fb = syncTimetable_(batch);
      if (fb && !fb.skipped) synced = true;
      continue;
    }

    if (String(lastUpdated) === props.getProperty(seenKey)) continue; // not edited — nothing to do
    if (Date.now() - lastUpdated < SETTLE_SECONDS * 1000) continue;    // still being edited — next run

    var res = syncTimetable_(batch);
    if (!res) continue; // portal error — retried next run
    if (res.skipped === 'settling') continue; // the portal saw a newer edit — next run
    props.setProperty(seenKey, String(lastUpdated));
    if (!res.skipped) synced = true; // 'unchanged' = portal already had this version
  }
  return synced;
}

/** GET /api/sync-timetable for one batch. Returns the portal's answer, or null on error. */
function syncTimetable_(batch) {
  try {
    var res = callPortal_('get', '/api/sync-timetable?batch=' + batch + '&settle=' + SETTLE_SECONDS);
    Logger.log('Timetable ' + batch + ': ' + (res.skipped || 'synced'));
    return res;
  } catch (e) {
    Logger.log('Timetable sync for ' + batch + ' failed (will retry in ' + RUN_EVERY_MINUTES + ' minutes): ' + e);
    return null;
  }
}

/** True between NIGHT_FROM_HOUR and NIGHT_TO_HOUR, India time. */
function isNight_() {
  var hour = Number(Utilities.formatDate(new Date(), 'Asia/Kolkata', 'H'));
  return hour >= NIGHT_FROM_HOUR || hour < NIGHT_TO_HOUR;
}

function callPortal_(method, path, body) {
  var options = {
    method: method,
    headers: { Authorization: 'Bearer ' + getSecret_() },
    muteHttpExceptions: true
  };
  if (body !== undefined) {
    options.contentType = 'application/json';
    options.payload = JSON.stringify(body);
  }
  var res = UrlFetchApp.fetch(PORTAL_URL + path, options);
  var code = res.getResponseCode();
  var text = res.getContentText();
  if (code !== 200) {
    throw new Error('Portal ' + path + ' answered ' + code + ': ' + text.slice(0, 500));
  }
  return JSON.parse(text);
}

function getSecret_() {
  var secret = PropertiesService.getScriptProperties().getProperty('CALENDAR_SYNC_SECRET');
  if (!secret) {
    throw new Error('Missing script property CALENDAR_SYNC_SECRET (Project Settings → Script properties).');
  }
  return secret;
}

/** Emails acad@ about a problem, at most once every `everyHours` (default ALERT_EVERY_HOURS)
 *  per kind, until clearAlert_ is called for that kind. */
function alertOnce_(kind, subject, body, everyHours) {
  var props = PropertiesService.getScriptProperties();
  var key = 'ALERT_' + kind;
  var last = Number(props.getProperty(key) || 0);
  if (Date.now() - last < (everyHours || ALERT_EVERY_HOURS) * 60 * 60 * 1000) return;
  props.setProperty(key, String(Date.now()));
  MailApp.sendEmail(Session.getEffectiveUser().getEmail(), subject, body);
}

/** The problem behind an alert kind is gone: forget it, so the next occurrence emails straight
 *  away. Sends one "resolved" email only if `subject` is given AND an alert had been sent.
 *  Cheap when there is nothing to clear (one property read). */
function clearAlert_(kind, subject, body) {
  var props = PropertiesService.getScriptProperties();
  var key = 'ALERT_' + kind;
  if (props.getProperty(key) === null) return;
  props.deleteProperty(key);
  if (subject) MailApp.sendEmail(Session.getEffectiveUser().getEmail(), subject, body || subject);
}
