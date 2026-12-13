// user-rag.js
//
// The private half of search_corpus: one signed-in user's uploaded documents
// (user_documents) and saved Notes reports (saved_reports). rag-store.js holds
// the shared course files; this keeps a SEPARATE index per user under
// .rag-cache/users/<userId>/, and search only ever opens the directory of the
// userId the server took from the session -- never one the model or the
// request body names.
//
// Staying cheap:
//   * Each search first reads only ids and timestamps, and downloads text just
//     for items that are new or changed (Supabase egress is metered).
//   * New text is searchable by keyword at once; embeddings are added in the
//     background. A backlog bigger than RAG_EMBED_BACKLOG_MAX chunks is left
//     to `npm run rag:index` on a bigger machine, so a small server never
//     grinds through thousands of them.

const fs = require("fs");
const path = require("path");
const cheerio = require("cheerio");
const core = require("./rag-core");
const reports = require("./saved-report-store");
const uploads = require("./user-document-store");

const USERS_DIR = path.join(core.CACHE_DIR, "users");
const MAX_LOADED = 3;       // users whose index is kept in memory
const RECHECK_MS = 30000;   // don't re-query the database for every search
const SERVER_BATCH = 4;

const loaded = new Map();     // userId -> { index, checkedAt }
const refreshing = new Map(); // userId -> Promise
const embedding = new Set();  // userIds with a background embed running

function dirFor(userId) {
  const id = String(userId);
  if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error("Invalid user id.");
  return path.join(USERS_DIR, id);
}

function htmlToText(html) {
  const spaced = String(html).replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|tr|h\d|ul|ol|table|blockquote)>/gi, "$&\n\n");
  return cheerio.load(spaced).text();
}

// Once a report has been edited, contentHtml is what the user sees.
function reportText(r) {
  return r.edited && r.contentHtml != null ? htmlToText(r.contentHtml) : String(r.content || "");
}

// { key: stamp } for everything the user has; a changed stamp means re-read.
async function currentStamps(userId) {
  const [notes, docs] = await Promise.all([reports.listStamps(userId), uploads.listStamps(userId)]);
  const stamps = new Map();
  for (const n of notes) stamps.set("note:" + n.id, n.stamp);
  for (const d of docs) stamps.set("upload:" + d.id, d.stamp);
  return stamps;
}

async function readItems(userId, keys) {
  const ids = prefix => keys.filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length));
  const [notes, docs] = await Promise.all([reports.getByIds(userId, ids("note:")), uploads.getTexts(userId, ids("upload:"))]);
  const items = new Map();
  for (const r of notes) items.set("note:" + r.id, {
    text: reportText(r.data), fileName: r.data.title || "Untitled notes", course: r.data.course || "uncategorized", source: "your saved notes"
  });
  for (const d of docs) items.set("upload:" + d.id, {
    text: d.text || "", fileName: d.fileName || d.title, course: d.courseName || d.courseId || "uncategorized", source: "your uploaded document"
  });
  return items;
}

function save(userId, index) {
  core.writeIndex(dirFor(userId), index.meta, index.vectors);
}

async function doRefresh(userId) {
  const old = (loaded.get(userId) || {}).index || core.readIndex(dirFor(userId));
  const oldDocs = old ? old.meta.docs : {};
  const stamps = await currentStamps(userId);
  const changed = [...stamps.keys()].filter(k => !oldDocs[k] || oldDocs[k].stamp !== stamps.get(k));
  const removed = Object.keys(oldDocs).filter(k => !stamps.has(k)).length;
  if (old && !changed.length && !removed) return old;

  const items = changed.length ? await readItems(userId, changed) : new Map();
  const docs = {}, chunks = [], rows = [];
  for (const [key, stamp] of stamps) {
    const start = chunks.length;
    const item = items.get(key);
    if (item) {
      core.chunkText(item.text).forEach((text, n) => {
        chunks.push({ docKey: key, fileName: item.fileName, course: String(item.course), source: item.source, n, text, e: 0 });
        rows.push(null);
      });
    } else if (oldDocs[key]) {
      const prev = oldDocs[key];
      for (let i = prev.start; i < prev.start + prev.count; i++) {
        chunks.push(old.meta.chunks[i]);
        rows.push(old.vectors.subarray(i * core.DIM, (i + 1) * core.DIM));
      }
    } else continue; // deleted between the two queries
    docs[key] = { stamp, start, count: chunks.length - start };
  }
  const vectors = new Float32Array(chunks.length * core.DIM);
  rows.forEach((row, i) => { if (row) vectors.set(row, i * core.DIM); });
  const meta = { model: core.MODEL_ID, docs, chunks };
  save(userId, { meta, vectors });
  return { meta, vectors, bm25: core.buildBm25(chunks) };
}

const pendingIn = index => index.meta.chunks.reduce((list, c, i) => { if (!c.e) list.push(i); return list; }, []);

// Embeds whatever is still keyword-only. Re-reads the current index on every
// batch, since a refresh may replace it mid-way.
async function embedPending(userId, { batch = SERVER_BATCH, log } = {}) {
  if (embedding.has(userId) || core.keywordOnly()) return 0;
  embedding.add(userId);
  let done = 0;
  try {
    for (;;) {
      const index = (loaded.get(userId) || {}).index;
      if (!index) break;
      const pending = pendingIn(index).slice(0, batch);
      if (!pending.length) break;
      const vecs = await core.embedTexts(pending.map(i => index.meta.chunks[i].fileName + "\n" + index.meta.chunks[i].text));
      if ((loaded.get(userId) || {}).index !== index) continue;
      pending.forEach((i, j) => { index.vectors.set(vecs[j], i * core.DIM); index.meta.chunks[i].e = 1; });
      done += pending.length;
      if (done % (batch * 25) === 0) { save(userId, index); if (log) log(`[rag] ${done} passages embedded`); }
      await new Promise(r => setImmediate(r));
    }
    const index = (loaded.get(userId) || {}).index;
    if (index && done) save(userId, index);
  } finally {
    embedding.delete(userId);
  }
  return done;
}

function remember(userId, index) {
  loaded.delete(userId);
  loaded.set(userId, { index, checkedAt: Date.now() });
  while (loaded.size > MAX_LOADED) loaded.delete(loaded.keys().next().value);
}

function refresh(userId) {
  const hit = loaded.get(userId);
  if (hit && Date.now() - hit.checkedAt < RECHECK_MS) return Promise.resolve(hit.index);
  if (!refreshing.has(userId)) {
    refreshing.set(userId, doRefresh(userId)
      .then(index => { remember(userId, index); return index; })
      .finally(() => refreshing.delete(userId)));
  }
  return refreshing.get(userId);
}

// The user's index for one search, or null if they have nothing.
async function getUserIndex(userId) {
  if (!userId) return null;
  const index = await refresh(userId);
  const backlog = pendingIn(index).length;
  if (backlog && backlog <= (Number(process.env.RAG_EMBED_BACKLOG_MAX) || 300)) {
    embedPending(userId).catch(err => console.error("[rag] embedding failed:", err.message));
  }
  return index.meta.chunks.length ? index : null;
}

// For `npm run rag:index`: bring one user's index fully up to date.
async function buildUser(userId, { log } = {}) {
  const index = await refresh(userId);
  const embedded = await embedPending(userId, { batch: 16, log });
  return { items: Object.keys(index.meta.docs).length, chunks: index.meta.chunks.length, embedded };
}

module.exports = { getUserIndex, buildUser, USERS_DIR };
