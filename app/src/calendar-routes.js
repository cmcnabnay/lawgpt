// calendar-routes.js
//
// Serves the Calendar tab -- events are extracted automatically from synced
// email (see email-routes.js's extractCalendarEvents / "/sync"), this router
// just lists/edits/deletes what's already been extracted for the signed-in
// account. See calendar-store.js for the per-account storage.

const express = require("express");
const router = express.Router();

const calendarStore = require("./calendar-store");
const calendarBackfill = require("./calendar-backfill");
const emailStore = require("./email-store");
const { findRsvpUrlsForMessage } = require("./calendar-extract");
const { attachmentLinksText } = require("./attachment-links");

function requireLogin(req, res, next) {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: { message: "Not signed in." } });
  }
  next();
}
router.use(requireLogin);

// A course folder slug ("contracts", "civil_procedure", "uncategorized") --
// the same keys the email tab's course picker uses.
function isCourseFolder(value) {
  return typeof value === "string" && /^[a-z0-9_]{1,64}$/.test(value);
}

router.get("/events", async (req, res) => {
  const events = await calendarStore.getAll(req.session.userId);
  // Fill in RSVP links for older events in the background (see
  // calendar-backfill.js's startRsvpUrlBackfill) -- not awaited.
  if (events.some(calendarBackfill.needsRsvpUrlLookup)) {
    calendarBackfill.startRsvpUrlBackfill(req.session.userId).catch(() => {});
  }
  res.json({ events, rsvpUrlBackfillRunning: calendarBackfill.isRsvpUrlBackfillRunning(req.session.userId) });
});

// Lets the user add an event by hand (as opposed to one extracted from a
// synced email) -- e.g. something they heard about in person, or an
// extraction the model missed.
router.post("/events", async (req, res) => {
  const { title, date, time, hasTime, description, location, courseFolder } = req.body || {};
  if (typeof title !== "string" || !title.trim()) {
    return res.status(400).json({ error: { message: "Title is required." } });
  }
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: { message: "A valid date (YYYY-MM-DD) is required." } });
  }
  const useTime = Boolean(hasTime) && typeof time === "string" && /^\d{1,2}:\d{2}$/.test(time);

  const created = await calendarStore.createEvent(req.session.userId, {
    title: title.trim(),
    date,
    hasTime: useTime,
    time: useTime ? time : null,
    description: typeof description === "string" ? description.trim() : "",
    location: typeof location === "string" ? location.trim() : "",
    courseFolder: isCourseFolder(courseFolder) ? courseFolder : "uncategorized"
  });
  res.status(201).json(created);
});

// Lets the user fix a title/date/time/location/description the parser
// guessed wrong (or fill in one it didn't extract), without waiting on a
// re-sync.
router.put("/events/:id", async (req, res) => {
  const { title, date, time, hasTime, description, location, rsvpDone, courseFolder } = req.body || {};
  const patch = {};
  if (courseFolder !== undefined && !isCourseFolder(courseFolder)) {
    return res.status(400).json({ error: { message: "Invalid category." } });
  }
  if (typeof date === "string" && !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return res.status(400).json({ error: { message: "A valid date (YYYY-MM-DD) is required." } });
  }
  if (typeof time === "string" && !/^\d{1,2}:\d{2}$/.test(time)) {
    return res.status(400).json({ error: { message: "Time must be HH:MM." } });
  }
  if (typeof title === "string") patch.title = title;
  if (typeof date === "string") patch.date = date;
  if (typeof hasTime === "boolean") patch.hasTime = hasTime;
  if (typeof time === "string" || time === null) patch.time = time;
  // Switching an event to all-day drops its stale time.
  if (hasTime === false) patch.time = null;
  if (typeof description === "string") patch.description = description;
  if (typeof location === "string") patch.location = location;
  // Set from the RSVP pill in the event popup once the user confirms they
  // submitted the event's RSVP form.
  if (typeof rsvpDone === "boolean") patch.rsvpDone = rsvpDone;
  // A category picked by hand sticks: courseManual keeps a later
  // recategorization of the source email (updateEventsForMessage) from
  // moving it back.
  if (courseFolder !== undefined) {
    patch.courseFolder = courseFolder;
    patch.courseManual = true;
  }

  const updated = await calendarStore.updateEvent(req.session.userId, req.params.id, patch);
  if (!updated) return res.status(404).json({ error: { message: "No calendar event with that id." } });
  res.json(updated);
});

// Looks up (once) the RSVP link for an event that doesn't have one on
// record yet -- the fallback for a pill clicked before the background
// startRsvpUrlBackfill reached its event. See findRsvpUrlsForMessage. The answer is saved either way
// (rsvpUrlChecked), so a later click on the RSVP pill doesn't re-ask Claude.
router.post("/events/:id/rsvp-url", async (req, res) => {
  const userId = req.session.userId;
  const event = await calendarStore.getEvent(userId, req.params.id);
  if (!event) return res.status(404).json({ error: { message: "No calendar event with that id." } });
  // An event extracted before the rsvp flag existed has none at all -- its
  // pill comes from the frontend's text guess (calendarEventNeedsRsvp), and
  // a click on it is reason enough to look.
  if (!calendarBackfill.needsRsvpUrlLookup({ ...event, rsvp: event.rsvp !== false })) return res.json(event);

  const message = event.sourceMessageId ? await emailStore.getMessage(userId, event.sourceMessageId) : null;
  if (!message) {
    return res.json(await calendarStore.updateEvent(userId, event.id, { rsvpUrl: null, rsvpUrlChecked: true }));
  }
  try {
    const attachmentLinks = await attachmentLinksText(userId, message.documentIds).catch(() => "");
    const rsvpUrl = (await findRsvpUrlsForMessage({ ...message, attachmentLinks }, [event])).get(event.id) || null;
    res.json(await calendarStore.updateEvent(userId, event.id, { rsvpUrl, rsvpUrlChecked: true }));
  } catch (err) {
    const attempts = (event.rsvpUrlAttempts || 0) + 1;
    await calendarStore.updateEvent(userId, event.id, { rsvpUrlAttempts: attempts });
    res.status(502).json({ error: { message: err.message } });
  }
});

router.delete("/events/:id", async (req, res) => {
  const ok = await calendarStore.deleteEvent(req.session.userId, req.params.id);
  if (!ok) return res.status(404).json({ error: { message: "No calendar event with that id." } });
  res.json({ ok: true });
});

// One-time (well, re-runnable) retroactive pass over every already-synced
// email -- see calendar-backfill.js. Fires the job and returns immediately
// with its starting status; the frontend polls GET /backfill/status rather
// than waiting on this request, since a mailbox with a lot of mail can take
// minutes to get through.
router.post("/backfill", async (req, res) => {
  const job = await calendarBackfill.startBackfill(req.session.userId);
  res.json(job);
});

router.get("/backfill/status", (req, res) => {
  res.json(calendarBackfill.getStatus(req.session.userId) || { status: "idle" });
});

// Re-extracts every already-synced email regardless of calendarChecked, and
// wipes existing calendar_events first -- see calendar-backfill.js. Shares
// the same job registry/status polling as /backfill (only one job per
// account at a time either way); the frontend tells them apart via
// job.type.
router.post("/recheck", async (req, res) => {
  const job = await calendarBackfill.startForceRecheck(req.session.userId);
  res.json(job);
});

module.exports = router;
