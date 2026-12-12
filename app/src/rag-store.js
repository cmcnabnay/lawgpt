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

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const CACHE_DIR = path.join(__dirname, "..", ".rag-cache");
const INDEX_FILE = path.join(CACHE_DIR, "index.json");
const VECTORS_FILE = path.join(CACHE_DIR, "vectors.bin");

const MODEL_ID = "Xenova/bge-small-en-v1.5";
const DIM = 384;
const QUERY_PREFIX = "Represent this sentence for searching relevant passages: ";

const CHUNK_CHARS = 1800;
const CHUNK_OVERLAP = 200;
const EMBED_BATCH = 16;
const MAX_K = 20;

// ---------- chunking ----------

// Paragraph-aware: pack whole paragraphs up to CHUNK_CHARS, hard-split any
// single paragraph that is longer than that, and start each new chunk with the
// tail of the previous one so a sentence on a boundary appears whole in one.
function chunkText(text) {
  const clean = String(text || "").replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").trim();
  if (!clean) return [];
  const pieces = [];
  for (const para of clean.split(/\n\s*\n+/)) {
    let p = para.trim();
    while (p.length > CHUNK_CHARS) {
      let cut = p.lastIndexOf(". ", CHUNK_CHARS);
      if (cut < CHUNK_CHARS * 0.5) cut = p.lastIndexOf(" ", CHUNK_CHARS);
      if (cut < CHUNK_CHARS * 0.5) cut = CHUNK_CHARS;
      pieces.push(p.slice(0, cut + 1).trim());
      p = p.slice(cut + 1).trim();
    }
    if (p) pieces.push(p);
  }
  const chunks = [];
  let cur = "";
  for (const piece of pieces) {
    if (cur && cur.length + piece.length + 2 > CHUNK_CHARS) {
      chunks.push(cur);
      cur = cur.slice(-CHUNK_OVERLAP).replace(/^\S*\s/, "") + "\n\n" + piece;
    } else {
      cur = cur ? cur + "\n\n" + piece : piece;
    }
  }
  if (cur.trim()) chunks.push(cur);
  return chunks;
}

// ---------- embedding ----------

let extractorPromise = null;
function getExtractor() {
  if (!extractorPromise) {
    extractorPromise = import("@huggingface/transformers")
      .then(({ pipeline }) => pipeline("feature-extraction", MODEL_ID, { dtype: "q8" }))
      .catch(err => { extractorPromise = null; throw err; });
  }
  return extractorPromise;
}

async function embedTexts(texts) {
  const extractor = await getExtractor();
  const out = await extractor(texts, { pooling: "cls", normalize: true });
  const data = out.data; // Float32Array, texts.length * DIM
  const rows = [];
  for (let i = 0; i < texts.length; i++) rows.push(data.slice(i * DIM, (i + 1) * DIM));
  return rows;
}

// ---------- index on disk / in memory ----------

// { model, docs: { [docKey]: { hash, fileName, course, start, count } }, chunks: [{ docKey, fileName, course, n, text }] }
let loaded = null; // { meta, vectors:Float32Array, bm25, mtime }

function tokenize(s) {
  return String(s || "").toLowerCase().match(/[a-z0-9§]+(?:['’][a-z]+)?/g) || [];
}

const STOP = new Set("a an and are as at be by for from has have in is it its of on or that the this to was were which with not but if their they them then than there these those what when who whom why how about into over under between within also can could would should may might will shall do does did".split(" "));

function buildBm25(chunks) {
  const df = new Map();
  const tfs = [];
  const lens = [];
  for (const c of chunks) {
    const tf = new Map();
    let len = 0;
    for (const t of tokenize(c.fileName + " " + c.text)) {
      if (STOP.has(t)) continue;
      tf.set(t, (tf.get(t) || 0) + 1);
      len++;
    }
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
    tfs.push(tf);
    lens.push(len);
  }
  const avg = lens.reduce((a, b) => a + b, 0) / (lens.length || 1);
  return { df, tfs, lens, avg, N: chunks.length };
}

function loadIndex() {
  let mtime;
  try { mtime = fs.statSync(INDEX_FILE).mtimeMs + ":" + fs.statSync(VECTORS_FILE).mtimeMs; } catch { return null; }
  if (loaded && loaded.mtime === mtime) return loaded;
  const meta = JSON.parse(fs.readFileSync(INDEX_FILE, "utf8"));
  if (meta.model !== MODEL_ID) return null;
  const buf = fs.readFileSync(VECTORS_FILE);
  const vectors = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  if (vectors.length !== meta.chunks.length * DIM) return null; // half-written / stale
  loaded = { meta, vectors, bm25: buildBm25(meta.chunks), mtime };
  return loaded;
}

function saveIndex(meta, vectors) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const tmpI = INDEX_FILE + ".tmp", tmpV = VECTORS_FILE + ".tmp";
  fs.writeFileSync(tmpV, Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength));
  fs.writeFileSync(tmpI, JSON.stringify(meta));
  fs.renameSync(tmpV, VECTORS_FILE);
  fs.renameSync(tmpI, INDEX_FILE);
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
// Debounced, fire-and-forget re-index -- called after a document scan.
function scheduleSync(getDocs, delayMs = 5000) {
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

// Returns { ok, results:[{ fileName, course, n, text, score }], note? }
async function search(query, { course, k = 8 } = {}) {
  query = String(query || "").trim();
  if (!query) return { ok: false, note: "Empty query." };
  const idx = loadIndex();
  if (!idx || !idx.meta.chunks.length) {
    return { ok: false, note: "The course-materials index hasn't been built yet (it builds in the background after the server starts). Try again in a few minutes, or search the files directly." };
  }
  k = Math.min(Math.max(parseInt(k, 10) || 8, 1), MAX_K);
  const { meta, vectors, bm25 } = idx;

  let candidates = null;
  if (course) {
    candidates = [];
    meta.chunks.forEach((c, i) => { if (matchCourse(c.course, course)) candidates.push(i); });
    if (!candidates.length) {
      return { ok: true, results: [], note: `No course matches "${course}". Courses: ${courses().join(", ")}.` };
    }
  }
  const ids = candidates || meta.chunks.map((_, i) => i);

  // vector ranking
  const [qv] = await embedTexts([QUERY_PREFIX + query]);
  const vecScore = ids.map(i => {
    let s = 0;
    const o = i * DIM;
    for (let d = 0; d < DIM; d++) s += qv[d] * vectors[o + d];
    return [i, s];
  }).sort((a, b) => b[1] - a[1]);

  // BM25 ranking
  const terms = [...new Set(tokenize(query).filter(t => !STOP.has(t)))];
  const k1 = 1.4, b = 0.75;
  const kwScore = ids.map(i => {
    let s = 0;
    const tf = bm25.tfs[i];
    for (const t of terms) {
      const f = tf.get(t);
      if (!f) continue;
      const n = bm25.df.get(t) || 0;
      const idf = Math.log(1 + (bm25.N - n + 0.5) / (n + 0.5));
      s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * bm25.lens[i] / bm25.avg));
    }
    return [i, s];
  }).filter(x => x[1] > 0).sort((a, b) => b[1] - a[1]);

  // reciprocal rank fusion
  const fused = new Map();
  const RRF = 60;
  vecScore.slice(0, 100).forEach(([i], r) => fused.set(i, (fused.get(i) || 0) + 1 / (RRF + r + 1)));
  kwScore.slice(0, 100).forEach(([i], r) => fused.set(i, (fused.get(i) || 0) + 1 / (RRF + r + 1)));

  const top = [...fused.entries()].sort((a, b) => b[1] - a[1]).slice(0, k);
  return {
    ok: true,
    results: top.map(([i, score]) => ({ ...meta.chunks[i], score: Number(score.toFixed(4)) }))
  };
}

// The text both tool wrappers hand back to the model.
function formatResults(res) {
  if (!res.ok) return res.note;
  if (!res.results.length) return res.note || "No matching passages.";
  return res.results
    .map(r => `SOURCE: ${r.fileName} (course: ${r.course}, passage ${r.n + 1})\n${r.text}`)
    .join("\n\n---\n\n");
}

function stats() {
  const idx = loadIndex();
  return idx
    ? { docs: Object.keys(idx.meta.docs).length, chunks: idx.meta.chunks.length, courses: courses() }
    : { docs: 0, chunks: 0, courses: [] };
}

module.exports = { syncIndex, scheduleSync, search, formatResults, stats, courses, chunkText, MODEL_ID };
