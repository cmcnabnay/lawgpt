// rag-core.js
//
// The pieces rag-store.js (shared course files) and user-rag.js (one user's
// uploads and notes) both use: chunking, embedding, the keyword index and the
// on-disk index format.

const fs = require("fs");
const path = require("path");

const CACHE_DIR = path.join(__dirname, "..", ".rag-cache");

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

function tokenize(s) {
  return String(s || "").toLowerCase().match(/[a-z0-9§]+(?:['’][a-z]+)?/g) || [];
}

const STOP = new Set("a an and are as at be by for from has have in is it its of on or that the this to was were which with not but if their they them then than there these those what when who whom why how about into over under between within also can could would should may might will shall do does did".split(" "));

// A compact inverted index: one shared vocabulary, and all postings in two
// typed arrays (chunk number, term frequency), with each term's slice found
// through offsets[]. A Map per chunk was several times larger than the text
// itself (~200 MB for this corpus).
function termsOf(c) {
  return tokenize(c.fileName + " " + c.text).filter(t => !STOP.has(t));
}

function buildBm25(chunks) {
  const vocab = new Map(); // term -> term number
  const df = [];
  const lens = new Int32Array(chunks.length);
  const counts = new Map(); // reused for every chunk
  const countChunk = c => {
    counts.clear();
    const terms = termsOf(c);
    for (const t of terms) counts.set(t, (counts.get(t) || 0) + 1);
    return terms.length;
  };

  chunks.forEach((c, i) => {
    lens[i] = countChunk(c);
    for (const t of counts.keys()) {
      let id = vocab.get(t);
      if (id === undefined) { id = df.length; vocab.set(t, id); df.push(0); }
      df[id]++;
    }
  });

  const offsets = new Int32Array(df.length + 1);
  for (let id = 0; id < df.length; id++) offsets[id + 1] = offsets[id] + df[id];
  const postDoc = new Int32Array(offsets[df.length]);
  const postTf = new Uint16Array(offsets[df.length]);
  const next = offsets.slice(0, df.length);
  chunks.forEach((c, i) => {
    countChunk(c);
    for (const [t, f] of counts) {
      const at = next[vocab.get(t)]++;
      postDoc[at] = i;
      postTf[at] = Math.min(f, 65535);
    }
  });

  let total = 0;
  for (const len of lens) total += len;
  return { vocab, offsets, postDoc, postTf, lens, avg: total / (chunks.length || 1), N: chunks.length };
}

// The keyword index is built once, at indexing time, and saved: building it at
// load time churns through far more memory than the finished index takes.
// File layout: uint32 header length, JSON header (space-padded to 4 bytes),
// then offsets, lens, postDoc (int32) and postTf (uint16).
function writeBm25(file, b) {
  let header = JSON.stringify({ N: b.N, avg: b.avg, postings: b.postDoc.length, terms: [...b.vocab.keys()] });
  header += " ".repeat((4 - Buffer.byteLength(header) % 4) % 4);
  const size = Buffer.alloc(4);
  size.writeUInt32LE(Buffer.byteLength(header));
  const parts = [b.offsets, b.lens, b.postDoc, b.postTf].map(a => Buffer.from(a.buffer, a.byteOffset, a.byteLength));
  fs.writeFileSync(file, Buffer.concat([size, Buffer.from(header), ...parts]));
}

// null if the file is missing or doesn't belong to this many chunks.
function readBm25(file, chunkCount) {
  let buf;
  try { buf = fs.readFileSync(file); } catch { return null; }
  const headerLen = buf.readUInt32LE(0);
  const h = JSON.parse(buf.toString("utf8", 4, 4 + headerLen));
  if (h.N !== chunkCount) return null;
  let at = buf.byteOffset + 4 + headerLen;
  const take = (Type, n) => { const a = new Type(buf.buffer, at, n); at += n * Type.BYTES_PER_ELEMENT; return a; };
  const offsets = take(Int32Array, h.terms.length + 1);
  const lens = take(Int32Array, h.N);
  const postDoc = take(Int32Array, h.postings);
  const postTf = take(Uint16Array, h.postings);
  return { vocab: new Map(h.terms.map((t, i) => [t, i])), offsets, lens, postDoc, postTf, avg: h.avg, N: h.N };
}

function keywordOnly() { return String(process.env.RAG_MODE || "").toLowerCase() === "keyword"; }


function writeIndex(dir, meta, vectors) {
  fs.mkdirSync(dir, { recursive: true });
  const at = name => path.join(dir, name);
  writeBm25(at("bm25.bin.tmp"), buildBm25(meta.chunks));
  fs.writeFileSync(at("vectors.bin.tmp"), Buffer.from(vectors.buffer, vectors.byteOffset, vectors.byteLength));
  fs.writeFileSync(at("index.json.tmp"), JSON.stringify(meta, null, 2));
  for (const f of ["bm25.bin", "vectors.bin", "index.json"]) fs.renameSync(at(f + ".tmp"), at(f));
}

// null if missing, half-written or built with another model.
function readIndex(dir) {
  try {
    const meta = JSON.parse(fs.readFileSync(path.join(dir, "index.json"), "utf8"));
    if (meta.model !== MODEL_ID) return null;
    const buf = fs.readFileSync(path.join(dir, "vectors.bin"));
    const vectors = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    if (vectors.length !== meta.chunks.length * DIM) return null;
    return { meta, vectors, bm25: readBm25(path.join(dir, "bm25.bin"), meta.chunks.length) || buildBm25(meta.chunks) };
  } catch { return null; }
}

module.exports = {
  CACHE_DIR, MODEL_ID, DIM, QUERY_PREFIX, EMBED_BATCH, MAX_K, STOP,
  chunkText, embedTexts, tokenize, buildBm25, writeIndex, readIndex, keywordOnly
};
