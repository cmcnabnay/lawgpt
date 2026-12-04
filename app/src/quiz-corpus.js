// Quiz tab corpus: splits each class's study guide (notes/<course>/*_study_guide.md)
// into small sections the Quiz tab samples from, so every generated quiz is
// grounded in -- and spread across -- the whole outline rather than whatever
// the model happens to remember. Port of the "1L Quiz Generator" artifact's
// civpro.json, generalized to all three study guides and rebuilt from the
// live .md files (cached by mtime) so edits to a guide show up automatically.
//
// Structure the guides share: "# UNIT ..." > "## Class/Week ..." > "### topic".
// Only UNIT headings are used -- the title line, TIMELINE, QUICK REFERENCE and
// EXAM ANSWER SKELETONS are summaries/duplicates of the units' own content.

const fs = require("fs");
const path = require("path");

const NOTES_DIR = path.join(__dirname, "..", "..", "notes");

const SUBJECTS = {
  civpro:    { name: "Civil Procedure", file: path.join(NOTES_DIR, "civil_procedure", "civil_procedure_study_guide.md") },
  contracts: { name: "Contracts",       file: path.join(NOTES_DIR, "contracts", "contracts_study_guide.md") },
  torts:     { name: "Torts",           file: path.join(NOTES_DIR, "torts", "torts_study_guide.md") }
};

const MAX_SECTION_CHARS = 2600;   // roughly what the artifact's civpro.json used
const MIN_INTRO_CHARS = 300;      // class text before its first ### worth its own section

const cache = {}; // subject -> { mtimeMs, sections }

// Splits text longer than MAX_SECTION_CHARS on paragraph boundaries.
function chunk(text){
  if (text.length <= MAX_SECTION_CHARS) return [text];
  const paras = text.split(/\n{2,}/);
  const out = [];
  let cur = "";
  for (const p of paras){
    if (cur && cur.length + p.length + 2 > MAX_SECTION_CHARS){ out.push(cur); cur = ""; }
    cur = cur ? cur + "\n\n" + p : p;
  }
  if (cur) out.push(cur);
  // A single paragraph can still be over the cap -- hard-truncate it.
  return out.map(t => t.length > MAX_SECTION_CHARS ? t.slice(0, MAX_SECTION_CHARS) + "…" : t);
}

function parseGuide(md){
  const sections = [];
  let unit = null, cls = null, title = null, buf = [];

  const flush = () => {
    const text = buf.join("\n").replace(/^\s*---\s*$/gm, "").trim();
    buf = [];
    if (!unit || !cls || !text) return;
    // Text sitting between a ## heading and its first ### is usually a short
    // lead-in; keep it only when it's substantial (or the class has no ###).
    if (!title && text.length < MIN_INTRO_CHARS) return;
    const parts = chunk(text);
    parts.forEach((t, i) => sections.push({
      unit,
      cls,
      title: (title || "Overview") + (parts.length > 1 ? ` (part ${i + 1})` : ""),
      text: t
    }));
  };

  for (const line of md.split(/\r?\n/)){
    let m;
    if ((m = line.match(/^# (.+)$/))){
      flush();
      unit = /^UNIT\b/i.test(m[1].trim()) ? m[1].trim() : null;
      cls = null; title = null;
    } else if ((m = line.match(/^## (.+)$/))){
      flush();
      cls = m[1].trim(); title = null;
    } else if ((m = line.match(/^### (.+)$/))){
      flush();
      title = m[1].trim();
    } else {
      buf.push(line);
    }
  }
  flush();

  // Stable-ish ids: unit/class/title, so a student's "already quizzed" set in
  // localStorage survives small edits elsewhere in the guide.
  const seen = new Map();
  for (const s of sections){
    const base = `${s.unit}|${s.cls}|${s.title}`;
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    s.id = n > 1 ? `${base}#${n}` : base;
  }
  return sections;
}

function getCorpus(subject){
  const subj = SUBJECTS[subject];
  if (!subj) return null;
  const { mtimeMs } = fs.statSync(subj.file);
  const hit = cache[subject];
  if (hit && hit.mtimeMs === mtimeMs) return hit.sections;
  const sections = parseGuide(fs.readFileSync(subj.file, "utf8"));
  cache[subject] = { mtimeMs, sections };
  return sections;
}

// "Name that case" mode: Supabase's cases."case" column often carries more than
// the caption -- citations, court, year, judge ("Hamer v. Sidway, New York
// Court of Appeals, 1891"), a part label ("Palsgraf ... — Part I") or an
// alternate caption in parentheses ("Lee v. Hansberry (reported ... as
// Hansberry v. Lee)"). Returns the bare caption plus any alternate captions,
// which the page also accepts as right answers.
const CASE_TAIL = /\d|\b(Court|Supreme|Circuit|District|Division|Judge|Justice|Commissioner|Exchequer|Common Pleas|House of Lords|En Banc|authored|opinion|D\. ?Minn|C\.J|P\.J|J\.A\.D|J\.?)\b|U\.S\. (Supreme|Court)/;
// Names students actually use for a case that aren't in its caption.
const CASE_NICKNAMES = [
  [/^Overseas Tankship.*Mort'?s Dock/i, "Wagon Mound No. 1"],
  [/^Overseas Tankship.*Miller Steamship/i, "Wagon Mound No. 2"]
];
function cleanCaseName(raw){
  let s = String(raw || "").trim();
  const aka = [];
  s = s.replace(/\s*\(([^()]*)\)/g, (m, inner) => {
    const alt = inner.match(/\b(?:captioned|reported)\b.*?\bas\s+(.+)$/i);
    if (alt) aka.push(alt[1].trim());
    else if (/^In re /i.test(inner)) aka.push(inner.trim());
    return "";
  });
  s = s.split(/\s+[—–]\s+/)[0];
  const parts = s.split(/[,;]\s+/);
  const keep = [parts[0]];
  for (const part of parts.slice(1)){
    // A segment still inside the caption ("..., LLC v. Does 1–188") is kept
    // even though it has a digit; anything after the caption is citation.
    if (CASE_TAIL.test(part) && !/\sv\.?\s/.test(part) && (/\sv\.?\s/.test(keep.join(", ")) || /\d/.test(part))) break;
    keep.push(part);
  }
  const name = keep.join(", ").replace(/\s+/g, " ").replace(/[,;]\s*$/, "").trim();
  for (const [re, nick] of CASE_NICKNAMES) if (re.test(name)) aka.push(nick);
  return { name, aka };
}

module.exports = { SUBJECTS, getCorpus, parseGuide, cleanCaseName };
