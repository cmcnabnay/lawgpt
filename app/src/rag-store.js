// rag-store.js
//
// Retrieval over the course corpus (everything in document-store: the files in
// documents/<course>/ plus Canvas imports). One implementation, two callers:
// rag-mcp-server.js (the Claude Code CLI's search_corpus tool) and rag-chat.js
// (the function-calling loop for OpenAI/OpenRouter in /api/chat).
//
// How it works:
//   * Each document's already-extracted text is split into ~1800-character,
//     overlapping chunks. (So PDFs, docx and pptx are searchable too -- Grep
//     over documents/ can't see inside those.)
//   * Chunks are embedded locally with bge-small-en-v1.5 (no API key, no
//     per-call cost). The corpus is a few thousand chunks, so the whole index
//     is a few MB: it lives in .rag-cache/ as index.json (chunk text +
//     metadata) and vectors.bin (Float32, row-major), searched brute-force in
//     memory -- no vector database needed.
//   * A query is ranked two ways -- cosine similarity on the embeddings, and
//     BM25 on the words -- and the two rankings are merged with reciprocal rank
//     fusion. Embeddings find "enforceable without payment" -> consideration;
//     BM25 keeps exact things (case names, "Rule 12(b)(6)", "2-207") from
//     being missed, which pure embeddings are bad at.
//   * Re-indexing is incremental: a document is only re-embedded when the hash
//     of its text changes, and documents that disappeared are dropped.
//
// Memory and CPU matter: the production server is small. So
//   * The server does NOT build the index unless RAG_BUILD_INDEX=true.
//     Embedding thousands of chunks on a 1 GB box swaps it to a standstill.
//     Build it on a bigger machine (`npm run rag:index`) and copy .rag-cache/
//     over; a copied index is picked up without a restart.
//   * Nothing is loaded until the first search.
//   * RAG_MODE=keyword skips the embedding model altogether (BM25 only): much
//     less memory, but no search by meaning.

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const {
  CACHE_DIR, MODEL_ID, DIM, QUERY_PREFIX, EMBED_BATCH, MAX_K, STOP,
  chunkText, embedTexts, tokenize, writeIndex, readIndex, keywordOnly
} = require("./rag-core");
const userRag = require("./user-rag");

const INDEX_FILE = path.join(CACHE_DIR, "index.json");
const VECTORS_FILE = path.join(CACHE_DIR, "vectors.bin");
const BM25_FILE = path.join(CACHE_DIR, "bm25.bin");

// ---------- index on disk / in memory ----------

// { model, docs: { [docKey]: { hash, fileName, course, start, count } }, chunks: [{ docKey, fileName, course, n, text }] }
let loaded = null; // { meta, vectors:Float32Array, bm25, mtime }

function loadIndex() {
  let mtime;
  try { mtime = fs.statSync(INDEX_FILE).mtimeMs + ":" + fs.statSync(VECTORS_FILE).mtimeMs; } catch { return null; }
  if (loaded && loaded.mtime === mtime) return loaded;
  const index = readIndex(CACHE_DIR);
  if (!index) return null;
  loaded = { ...index, mtime };
  return loaded;
}

function saveIndex(meta, vectors) {
  writeIndex(CACHE_DIR, meta, vectors);
  loaded = null;
}

// ---------- indexing ----------

function docKeyOf(doc) { return doc.filePath || ("id:" + doc.id); }
function courseOf(doc) { return String(doc.courseId || doc.courseName || "uncategorized"); }
function fileNameOf(doc) { return doc.fileName || doc.title || "document"; }

let syncInFlight = null;

// docs: the document-store's documents. Returns { docs, chunks, embedded, removed }.
function syncIndex(docs, { log = console.log } = {}) {
  if (syncInFlight) return syncInFlight;
  syncInFlight = doSync(docs, log).finally(() => { syncInFlight = null; });
  return syncInFlight;
}

async function doSync(docs, log) {
  const old = loadIndex();
  const oldMeta = old ? old.meta : { model: MODEL_ID, docs: {}, chunks: [] };
  const oldVectors = old ? old.vectors : new Float32Array(0);

  const wanted = new Map();
  for (const d of docs) {
    if (!d.text || !String(d.text).trim()) continue;
    wanted.set(docKeyOf(d), d);
  }

  const newDocs = {};
  const newChunks = [];
  const vecParts = []; // Float32Array rows
  const toEmbed = []; // { docKey, doc, hash }
  let reused = 0;

  for (const [key, d] of wanted) {
    const hash = crypto.createHash("sha1").update(String(d.text)).digest("hex");
    const prev = oldMeta.docs[key];
    if (prev && prev.hash === hash && prev.fileName === fileNameOf(d) && prev.course === courseOf(d)) {
      const start = newChunks.length;
      for (let i = 0; i < prev.count; i++) newChunks.push(oldMeta.chunks[prev.start + i]);
      vecParts.push(oldVectors.subarray(prev.start * DIM, (prev.start + prev.count) * DIM));
      newDocs[key] = { ...prev, start };
      reused++;
    } else {
      toEmbed.push({ key, d, hash });
    }
  }
  const removed = Object.keys(oldMeta.docs).filter(k => !wanted.has(k)).length;

  if (!toEmbed.length && !removed && old) {
    if (!fs.existsSync(BM25_FILE)) saveIndex(oldMeta, oldVectors); // index from before bm25.bin
    return { docs: Object.keys(newDocs).length, chunks: newChunks.length, embedded: 0, removed: 0 };
  }

  let embedded = 0;
  for (const { key, d, hash } of toEmbed) {
    const texts = chunkText(d.text);
    const fileName = fileNameOf(d), course = courseOf(d);
    const start = newChunks.length;
    const rows = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH) {
      const batch = texts.slice(i, i + EMBED_BATCH).map(t => fileName + "\n" + t);
      rows.push(...await embedTexts(batch));
      await new Promise(r => setImmediate(r)); // keep the server responsive
    }
    texts.forEach((text, n) => newChunks.push({ docKey: key, fileName, course, n, text }));
    const flat = new Float32Array(rows.length * DIM);
    rows.forEach((r, i) => flat.set(r, i * DIM));
    vecParts.push(flat);
    newDocs[key] = { hash, fileName, course, start, count: texts.length };
    embedded++;
    if (embedded % 10 === 0) log(`[rag] embedded ${embedded}/${toEmbed.length} documents`);
  }

  const total = vecParts.reduce((n, v) => n + v.length, 0);
  const vectors = new Float32Array(total);
  let off = 0;
  for (const v of vecParts) { vectors.set(v, off); off += v.length; }
  saveIndex({ model: MODEL_ID, docs: newDocs, chunks: newChunks }, vectors);
  return { docs: Object.keys(newDocs).length, chunks: newChunks.length, embedded, removed, reused };
}

let syncTimer = null;
// Debounced, fire-and-forget re-index -- called after a document scan. Off
// unless RAG_BUILD_INDEX=true (see the note at the top of this file).
function scheduleSync(getDocs, delayMs = 5000) {
  if (String(process.env.RAG_BUILD_INDEX || "").toLowerCase() !== "true") return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncIndex(getDocs()).then(
      r => { if (r.embedded || r.removed) console.log(`[rag] index updated: ${r.docs} docs, ${r.chunks} chunks (${r.embedded} embedded, ${r.removed} removed)`); },
      err => console.error("[rag] indexing failed:", err.message)
    );
  }, delayMs);
  if (syncTimer.unref) syncTimer.unref();
}

// ---------- search ----------

function courses() {
  const idx = loadIndex();
  return idx ? [...new Set(idx.meta.chunks.map(c => c.course))].sort() : [];
}

function matchCourse(chunkCourse, wanted) {
  const a = chunkCourse.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  const b = String(wanted).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return a === b || a.includes(b) || b.includes(a);
}

// Keyword statistics over every index being searched, so their BM25 scores are
// comparable. Scored on its own, a small personal index would rate even a
// unique word as common and lose to ordinary matches in the shared files.
function corpusStats(parts, terms) {
  const N = parts.reduce((n, p) => n + p.bm25.N, 0);
  const avg = parts.reduce((n, p) => n + p.bm25.avg * p.bm25.N, 0) / N;
  const idf = new Map(terms.map(t => {
    const df = parts.reduce((n, p) => {
      const id = p.bm25.vocab.get(t);
      return id === undefined ? n : n + p.bm25.offsets[id + 1] - p.bm25.offsets[id];
    }, 0);
    return [t, Math.log(1 + (N - df + 0.5) / (df + 0.5))];
  }));
  return { avg, idf };
}

// One part = one index (shared, or the user's). Scores every allowed passage.
function scorePart(part, terms, stats, qv, course) {
  const { meta, vectors, bm25 } = part;
  const allowed = i => !course || matchCourse(meta.chunks[i].course, course);
  const vec = [];
  if (qv) {
    meta.chunks.forEach((c, i) => {
      if (c.e === 0 || !allowed(i)) return; // not embedded yet: keyword only
      let s = 0;
      const o = i * DIM;
      for (let d = 0; d < DIM; d++) s += qv[d] * vectors[o + d];
      vec.push([c, s]);
    });
  }
  const k1 = 1.4, b = 0.75;
  const scores = new Map();
  for (const t of terms) {
    const id = bm25.vocab.get(t);
    if (id === undefined) continue;
    const from = bm25.offsets[id], to = bm25.offsets[id + 1];
    const idf = stats.idf.get(t);
    for (let at = from; at < to; at++) {
      const i = bm25.postDoc[at];
      if (!allowed(i)) continue;
      const f = bm25.postTf[at];
      const s = idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * bm25.lens[i] / stats.avg));
      scores.set(i, (scores.get(i) || 0) + s);
    }
  }
  // ties broken by chunk number, so results don't depend on term order
  const kw = [...scores.entries()].sort((a, b) => a[0] - b[0]).map(([i, s]) => [meta.chunks[i], s]);
  return { vec, kw };
}

// Returns { ok, results:[{ fileName, course, source, n, text, score }], note? }
// userId (from the signed-in session only) adds that user's uploads and notes.
async function search(query, { course, k = 8, userId } = {}) {
  query = String(query || "").trim();
  if (!query) return { ok: false, note: "Empty query." };
  const parts = [];
  const shared = loadIndex();
  if (shared && shared.meta.chunks.length) parts.push(shared);
  if (userId) {
    try {
      const mine = await userRag.getUserIndex(userId);
      if (mine) parts.push(mine);
    } catch (err) {
      console.error("[rag] couldn't load the user's index:", err.message);
    }
  }
  if (!parts.length) {
    return { ok: false, note: "The course-materials index hasn't been built on this machine yet. Search the files directly instead." };
  }
  k = Math.min(Math.max(parseInt(k, 10) || 8, 1), MAX_K);

  // vector ranking is skipped in keyword mode, which never loads the model
  const qv = keywordOnly() ? null : (await embedTexts([QUERY_PREFIX + query]))[0];
  const terms = [...new Set(tokenize(query).filter(t => !STOP.has(t)))];
  const stats = corpusStats(parts, terms);
  const scored = parts.map(p => scorePart(p, terms, stats, qv, course));

  // reciprocal rank fusion of the two rankings, across both indexes
  const fused = new Map();
  const RRF = 60;
  [scored.flatMap(p => p.vec), scored.flatMap(p => p.kw)].forEach((list, ranking) => {
    list.sort((a, b) => b[1] - a[1]).slice(0, 100).forEach(([c], r) => {
      // A passage not embedded yet can't appear in the vector ranking, so its
      // keyword rank counts twice; otherwise new uploads and notes would be
      // crowded out by everything that is in both.
      const weight = ranking === 1 && qv && c.e === 0 ? 2 : 1;
      fused.set(c, (fused.get(c) || 0) + weight / (RRF + r + 1));
    });
  });
  const top = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, k);
  if (!top.length && course) {
    return { ok: true, results: [], note: `Nothing found for course "${course}". Courses: ${courses().join(", ")}.` };
  }
  return { ok: true, results: top.map(([c, score]) => ({ ...c, score: Number(score.toFixed(4)) })) };
}

// The text both tool wrappers hand back to the model.
function formatResults(res) {
  if (!res.ok) return res.note;
  if (!res.results.length) return res.note || "No matching passages.";
  return res.results
    .map(r => `SOURCE: ${r.fileName} (${r.source ? r.source + ", not a file on disk, " : ""}course: ${r.course}, passage ${r.n + 1})\n${r.text}`)
    .join("\n\n---\n\n");
}

function stats() {
  const idx = loadIndex();
  return idx
    ? { docs: Object.keys(idx.meta.docs).length, chunks: idx.meta.chunks.length, courses: courses() }
    : { docs: 0, chunks: 0, courses: [] };
}

module.exports = { syncIndex, scheduleSync, search, formatResults, stats, courses, chunkText, MODEL_ID };
