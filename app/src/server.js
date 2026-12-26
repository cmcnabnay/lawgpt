// Minimal proxy: the browser calls this server, this server calls OpenAI.
// The API key lives here — either from the OPENAI_API_KEY environment
// variable at startup, or pasted in later via the app's Settings panel,
// which is saved to .env and applied immediately (no restart needed).
// LawGPT sends POST http://localhost:3000/api/chat

require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });

const express = require("express");
const cors = require("cors");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");
const { execFile, spawn } = require("child_process");

// Loads code from canvas-routes.js
const canvasRoutes = require("./canvas-routes");
const extractText = canvasRoutes.extractText;
const DOCS_ROOT = canvasRoutes.DOCS_ROOT;

// Loads code from email-routes.js
const emailRoutes = require("./email-routes");
const agentRoutes = require("./agent-routes");
const calendarRoutes = require("./calendar-routes");
const documentOverrideStore = require("./document-override-store");
const { getPca, SCOPES } = require("./email-auth");

// Creates the express application
const app = express();

// A reverse proxy or tunnel on this same machine (nginx, Tailscale Funnel)
// passes the visitor's address in X-Forwarded-For. Trusting it only from
// loopback makes req.ip the real visitor there, so the rate limits count each
// visitor separately, while anyone connecting directly can't fake an address.
app.set("trust proxy", "loopback");

//In memory document store
const documentStore = require("./document-store");
const userDocumentStore = require("./user-document-store");
const { isPdfDocument, streamJsonUserMessage } = require("./pdf-documents");
const savedReportStore = require("./saved-report-store");
const quizCorpus = require("./quiz-corpus");
const { scanLocalDocuments } = require("./local-scan");
const { callWithCorpusSearch } = require("./rag-chat");
const ragBridge = require("./rag-bridge");
const { RESTRICTED_SETTINGS, COURSE_READ_RULES, NO_SKILLS_ARGS } = require("./agent-runtime");

app.use(cors());

// Tells Express if the browser sends JSON, parse it and put it in req.body.
// Raised from 5mb so a base64-encoded PDF (via /api/extract-text) fits —
// base64 adds ~33% overhead on top of the 20MB raw-file cap used elsewhere.
app.use(express.json({ limit: "30mb" }));

// Serves everything in public/ at its own path, and lawgpt.html specifically
// at the site root -- it's the app's entry point but isn't named index.html,
// so express.static's automatic "/" handling won't pick it up on its own.
const PUBLIC_DIR = path.join(__dirname, "..", "public");
app.use(express.static(PUBLIC_DIR));

// search_corpus for the Claude CLI's MCP process, answered here so the index
// and model are loaded once, in this process (see rag-bridge.js). Guarded by a
// per-boot secret, not by address: behind a reverse proxy every request looks
// like localhost.
app.post("/api/internal/corpus-search", ragBridge.handler);
app.get("/", (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, "lawgpt.html"));
});

// canvas-routes.js is mounted further down (see "Take all routes defined by
// canvas-routes.js" below), AFTER both the session middleware and
// requireDbAdmin are defined -- Canvas import is admin-only (it runs a real
// login/session-cookie flow against the school's Canvas instance), gated the
// same way /api/db/* already is. Express applies middleware strictly in
// registration order, so mounting it here (before app.use(session(...))) or
// before requireDbAdmin exists would have meant req.session was undefined,
// or requireDbAdmin itself wasn't defined yet, for every /api/canvas/*
// request. Same reasoning as email-routes.js/agent-routes.js below.

const PORT = process.env.PORT || 3000;
const OPENAI_URL = "https://api.openai.com/v1/responses";
const ENV_PATH = path.join(__dirname, "..", ".env");

// Fallback used by /api/chat when no OpenAI key is configured. OpenRouter
// also implements OpenAI's Responses API shape at this path (same request
// and response shape the OpenAI branch below already uses), so the two
// branches share the same augmentedInput builder and no response
// translation is needed. GLM 5.2 is text-only though, so this path can't
// accept native PDF files the way the OpenAI branch can -- attached
// documents go in as extracted text instead.
const OPENROUTER_URL = "https://openrouter.ai/api/v1/responses";
const OPENROUTER_API_KEY = process.env.OPENROUTER_API_KEY || "";
// nvidia/nemotron-3-super-120b-a12b:free (the previous default) was dropped
// by OpenRouter, so every request that fell back to it failed. Ultra is in
// the allow-list below, tested reliable, and has a ~1M-token context window,
// so large attached readings fit without erroring.
const OPENROUTER_MODEL = process.env.OPENROUTER_MODEL || "nvidia/nemotron-3-ultra-550b-a55b:free";

// Every free, text-only OpenRouter model tested against this same endpoint
// (see the test scripts in ~/Documents) -- shown in the frontend's model
// dropdown for OpenRouter users, and the ONLY models /api/chat will ever
// forward to OpenRouter for a remote request. This allow-list matters: if a
// client-supplied model string were forwarded unchecked, any visitor could
// make this server call (and pay for, on the configured OpenRouter key) an
// arbitrary paid model instead of a free one.
//
// Note: OpenRouter also lists free embedding (liquid/lfm-2.5-embedding-350m,
// nvidia/nemotron-3-embed-1b, nvidia/llama-nemotron-embed-vl-1b-v2) and
// rerank (nvidia/llama-nemotron-rerank-vl-1b-v2) models -- deliberately not
// included here. Those use OpenRouter's separate /embeddings and /rerank
// endpoints, not /chat/completions or /responses, so they can't answer a
// chat message at all; adding them to this dropdown would just make picking
// them silently fail every request.
const OPENROUTER_MODELS = [
  { id: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free"},
  { id: "nvidia/nemotron-3.5-lightning:free"},
  { id: "google/gemma-4-26b-a4b-it:free"},
  { id: "google/gemma-4-31b-it:free"},
  { id: "nvidia/nemotron-3-ultra-550b-a55b:free"},
  { id: "nvidia/nemotron-3.5-super-vl:free"},
  { id: "liquid/lfm-3-1.7b:free"},
  { id: "scaledown/toolcall:free"},
  { id: "~recursive/flint-latest:free"},
  { id: "recursive/flint-v1.1:free"},
  { id: "~z-ai/glm-latest:free"},
  { id: "z-ai/glm-5.3:free"},
  { id: "prime-intellect/intellect-4:free"},
  { id: "particle-ai/particle-1:free"}
];
const OPENROUTER_MODEL_IDS = new Set(OPENROUTER_MODELS.map(m => m.id));

// A response can fail either via a non-2xx status or via HTTP 200 with
// status:"failed" in the body (how OpenRouter reports some upstream
// provider errors), so both need checking to know the attempt failed.
async function callOpenrouter(model, input, extra = {}) {
  const res = await fetch(OPENROUTER_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + OPENROUTER_API_KEY
    },
    body: JSON.stringify({ ...extra, model, input })
  });
  const data = await res.json();
  const ok = res.ok && !(data && data.status === "failed");
  return { ok, status: res.status, data };
}

// Same { ok, status, data } shape as callOpenrouter, for the account's own
// OpenAI key.
async function callOpenaiJson(apiKey, body) {
  const res = await fetch(OPENAI_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + apiKey
    },
    body: JSON.stringify(body)
  });
  const data = await res.json();
  return { ok: res.ok, status: res.status, data };
}

// The chat paths (Chat tab, Notes follow-up chat) can search the whole course
// corpus: withCorpus declares the search_corpus tool and runs the
// call-search-call loop in rag-chat.js (the model only searches when it needs
// to, so a message that doesn't is still one call). Notes GENERATION never
// gets it -- those notes must be written over exactly the attached
// documents, not whatever a search turns up.
function openaiRequest(apiKey, body, withCorpus, userId) {
  if (!withCorpus) return callOpenaiJson(apiKey, body);
  return callWithCorpusSearch({ callModel: b => callOpenaiJson(apiKey, b), body, userId, stateful: true });
}

function openrouterRequest(model, input, withCorpus, userId) {
  if (!withCorpus) return callOpenrouter(model, input);
  return callWithCorpusSearch({
    callModel: b => callOpenrouter(b.model, b.input, b),
    body: { model, input },
    userId,
    fallbackWithoutTools: true
  });
}

// Model id the frontend's #modelSelect "Claude Code" option sends. Picking
// it routes the request through the local `claude` CLI (the same binary
// agent-runtime.js already spawns for the Agent tab) instead of OpenAI or
// OpenRouter -- no API key needed on either the server or the signed-in
// account, since it authenticates as whatever account this machine's CLI is
// logged into. Notes generation, the Notes follow-up chat, and the Chat tab
// all share the one /api/chat route below, so wiring it in there is enough
// to light it up in all three places at once.
//
// The dropdown no longer has one generic "Claude Code (agent)" entry: each
// option is a real model id from Claude Code's own /model menu, and the CLI
// is spawned with --model <id>. The Fable models are deliberately left out --
// Claude Code bills them against usage credits, purchased separately from
// the subscription this CLI is logged into. The legacy "claude-code" id (an
// option value saved before this change) still works and maps to the default.
const CLAUDE_CODE_MODELS = [
  { id: "claude-opus-5-6", label: "Opus 5.6" },
  { id: "claude-sonnet-5-6", label: "Sonnet 5.6" },
  { id: "claude-opus-5-5", label: "Opus 5.5" },
  { id: "claude-sonnet-5-5", label: "Sonnet 5.5" },
  { id: "claude-haiku-5-5", label: "Haiku 5.5" },
  { id: "claude-sonnet-5", label: "Sonnet 5" },
  { id: "claude-opus-5", label: "Opus 5" },
  { id: "claude-opus-4-8", label: "Opus 4.8" },
  { id: "claude-opus-4-7", label: "Opus 4.7" },
  { id: "claude-opus-4-6", label: "Opus 4.6" },
  { id: "claude-sonnet-4-6", label: "Sonnet 4.6" }
];
const CLAUDE_CODE_MODEL_IDS = new Set(CLAUDE_CODE_MODELS.map(m => m.id));
const CLAUDE_CODE_DEFAULT_MODEL = CLAUDE_CODE_MODELS[0].id;
const LEGACY_CLAUDE_CODE_MODEL_ID = "claude-code";
function resolveClaudeCodeModel(model) {
  if (model === LEGACY_CLAUDE_CODE_MODEL_ID) return CLAUDE_CODE_DEFAULT_MODEL;
  return CLAUDE_CODE_MODEL_IDS.has(model) ? model : null;
}

// Runs one stateless turn through the Claude Code CLI and resolves to
// { ok: true, text, usage } or { ok: false, message }.
//
// --tools limits the CLI to read-only lookups (Read, Grep, Glob) over this
// repo -- enough to answer "examine my torts notes..." from notes/ and
// documents/, but nothing that writes files or runs commands, since a chat
// message is still user input rather than an Agent-tab run. It used to be
// --tools "" (no tools at all), which made the model, asked to look at the
// notes, write out a fake "Tool: bash / Input: {...}" call as its reply
// text instead of an answer. --allowedTools pre-approves those three so
// --permission-prompts none never has anything to refuse, except .env files,
// which stay denied so a chat can't read this server's secrets. Only the
// final assistant message comes back (--output-format json's "result"), so
// the chat shows the answer, not the lookups behind it.
//
// Every call still gets a real, persisted session (--session-id, no
// --no-session-persistence) so a hung or failed request can actually be
// inspected from SSH afterward: `cd <REPO_ROOT> && claude --resume
// <session-id>` (same project-directory scoping agent-runtime.js's own
// sessions use), or `claude --resume` there for the interactive picker. The
// session id is logged and threaded into every error message below for
// exactly that.
//
// Passing resumeSessionId picks that same session back up (--resume) instead
// of starting a new one (--session-id) -- used by the Notes follow-up chat so
// a question about a generated report lands in the same conversation that
// generated it, instead of a context-free new one each time (see
// sendNotesChatMessage in lawgpt.html and the claudeSessionId handling in
// /api/chat below). --system-prompt is still passed on a resumed call, but
// CLI's default --system-prompt-snapshot=on means it's ignored in favor of
// whatever was recorded on the conversation's first turn, so this is
// harmless rather than redundant.
//
// The prompt is written to stdin rather than passed as a CLI argument
// because attached-document context can be large enough to risk the OS's
// argv size limit; --system-prompt (the fixed LawGPT instructions/developer
// text, never document content) is small and safe as an argument.
//
// CLAUDE_CODE_TIMEOUT_MS is generous (15 min) because Notes generation can
// hand it a full chapter of attached text plus extended thinking -- the
// first cut of this used 5 min and a real request got SIGTERM'd (exit code
// 143, the "I caught a signal" convention) well before it was done.
const CLAUDE_CODE_REPO_ROOT = path.join(__dirname, "..", "..");
const CLAUDE_CODE_TIMEOUT_MS = 15 * 60 * 1000;
const CLAUDE_CODE_CHAT_TOOLS = "Read,Grep,Glob";
// search_corpus (rag-mcp-server.js): semantic + keyword search over the course
// materials, including inside PDF/Word/PowerPoint files Grep can't read.
// Attached only for the chat paths, never Notes generation (see
// openaiRequest above). --strict-mcp-config also keeps the server account's
// claude.ai connectors out of these runs.
const CORPUS_MCP_TOOL = "mcp__lawgpt_corpus__search_corpus";
const CORPUS_MCP_ARGS = userId => [
  "--mcp-config",
  JSON.stringify({ mcpServers: { lawgpt_corpus: ragBridge.mcpServerConfig(userId) } }),
  "--strict-mcp-config"
];
const CLAUDE_CODE_CORPUS_NOTE =
  " You also have a search_corpus tool that searches all the course materials by meaning and keyword (including inside PDFs, Word and PowerPoint files, which Grep can't read). " +
  "Prefer it for questions about course content when you don't know which file covers it, then Read the source file if you need more than the passage.";
const CLAUDE_CODE_CHAT_TOOLS_NOTE =
  "You can look things up in the user's files with the Read, Grep and Glob tools: " +
  "their class notes are under notes/<course>/ and course readings under documents/<course>/ " +
  "(courses: civil_procedure, contracts, torts, lawyering_skills_and_strategies_I, lawyering_skills_and_strategies_II). " +
  "Use them whenever the question refers to the user's notes or readings. " +
  "Reply with only your final answer -- never write out tool calls or commands as text.";

// pdfFiles ({ name, buffer }[]) are sent as real PDF document blocks, which
// lets Claude read scanned/image-only pages that text extraction returns
// nothing for. Sending them needs stream-json input (a plain-text stdin
// prompt can't carry a file), which in turn requires stream-json output with
// --verbose -- so that mode is only used when there are PDFs to send, and
// every other call keeps the original plain-text/JSON path.
function runClaudeCode({ model, systemPrompt, userPrompt, resumeSessionId, pdfFiles = [], corpusSearch = false, userId = null }) {
  return new Promise((resolve) => {
    const sessionId = resumeSessionId || crypto.randomUUID();
    const resumeHint = `Resume it from SSH: cd ${CLAUDE_CODE_REPO_ROOT} && claude --resume ${sessionId}`;
    const useStreamJson = pdfFiles.length > 0;
    const args = [
      "-p",
      ...(useStreamJson
        ? ["--input-format", "stream-json", "--output-format", "stream-json", "--verbose"]
        : ["--output-format", "json"]),
      "--tools", CLAUDE_CODE_CHAT_TOOLS,
      // Same limits as a non-admin Agent run: Read/Grep/Glob only under
      // documents/ and notes/, and no skills (see agent-runtime.js).
      ...NO_SKILLS_ARGS,
      "--permission-mode", "dontAsk",
      "--settings", RESTRICTED_SETTINGS,
      "--allowedTools", ...COURSE_READ_RULES, ...(corpusSearch ? [CORPUS_MCP_TOOL] : []),
      "--disallowedTools", "Skill",
      resumeSessionId ? "--resume" : "--session-id", sessionId,
      "--permission-prompts", "none",
      "--model", model || CLAUDE_CODE_DEFAULT_MODEL
    ];
    args.push("--system-prompt", (systemPrompt ? systemPrompt + "\n\n" : "") + CLAUDE_CODE_CHAT_TOOLS_NOTE + (corpusSearch ? CLAUDE_CODE_CORPUS_NOTE : ""));
    if (corpusSearch) args.push(...CORPUS_MCP_ARGS(userId));

    console.log(`[claude-code] ${resumeSessionId ? "resuming" : "starting"} session ${sessionId} on ${model || CLAUDE_CODE_DEFAULT_MODEL}`);

    let child;
    try {
      child = spawn("claude", args, {
        cwd: CLAUDE_CODE_REPO_ROOT,
        env: process.env,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: CLAUDE_CODE_TIMEOUT_MS
      });
    } catch (err) {
      resolve({ ok: false, sessionId, message: `Failed to start Claude Code: ${err.message}` });
      return;
    }

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });

    child.on("error", (err) => {
      resolve({ ok: false, sessionId, message: `Failed to start Claude Code: ${err.message}` });
    });

    child.on("close", (code) => {
      // 143 = 128+SIGTERM -- how a process that caught and exited on a
      // signal conventionally reports it, which is what happens when the
      // spawn() `timeout` option above fires. Called out explicitly instead
      // of surfacing a bare exit code that means nothing to whoever reads it.
      if (code === 143) {
        console.log(`[claude-code] session ${sessionId} timed out after ${CLAUDE_CODE_TIMEOUT_MS / 60000}m`);
        resolve({ ok: false, sessionId, message: `Claude Code timed out after ${CLAUDE_CODE_TIMEOUT_MS / 60000} minutes. ${resumeHint}` });
        return;
      }
      if (!stdout.trim()) {
        console.log(`[claude-code] session ${sessionId} failed, exit code ${code}`);
        resolve({ ok: false, sessionId, message: (stderr.trim() || `Claude Code exited with code ${code}.`) + ` ${resumeHint}` });
        return;
      }
      let data;
      try {
        if(useStreamJson){
          data = stdout.trim().split("\n")
            .map(line => { try { return JSON.parse(line); } catch {return null} })
            .filter(Boolean)
            .reverse()
            .find(event => event.type == "result");
          if(!data) throw new Error("no result event");
        } else {
          data = JSON.parse(stdout);
        } 
      } catch (err) {
        resolve({ ok: false, sessionId, message: `Couldn't parse Claude Code's response. ${resumeHint}` });
        return;
      }
      if (data.is_error) {
        const reason = (typeof data.result === "string" && data.result) || "Claude Code returned an error.";
        resolve({ ok: false, sessionId, message: `${reason} ${resumeHint}` });
        return;
      }
      console.log(`[claude-code] session ${sessionId} done`);
      resolve({
        ok: true,
        sessionId,
        text: typeof data.result === "string" ? data.result : "",
        usage: data.usage ? {
          input_tokens: data.usage.input_tokens,
          output_tokens: data.usage.output_tokens,
          input_tokens_details: { cached_tokens: data.usage.cache_read_input_tokens || 0 }
        } : undefined
      });
    });

    if (useStreamJson) {
      child.stdin.write(streamJsonUserMessage(userPrompt, pdfFiles));
    } else {
      child.stdin.write(userPrompt || "");
    }
    child.stdin.end();
  });
}

// Shapes a runClaudeCode() result to look like an OpenAI Responses API reply
// (output_text [+ usage], or {error:{message}}) so the frontend's existing
// extractText()/costFromUsage() need no Claude-Code-specific branch -- same
// reasoning as callOpenrouter() above. claudeSessionId rides along on both
// the success and error shape (an extra field neither extractText() nor the
// OpenAI/OpenRouter branches produce, so it's harmless to them) -- the Notes
// tab surfaces it so a generated report can be traced back to the exact
// Claude Code session that produced it, e.g. for `claude --resume` from SSH.
function sendClaudeCodeResult(res, result) {
  if (!result.ok) {
    return res.status(502).json({ error: { message: result.message || "Claude Code request failed." }, claudeSessionId: result.sessionId });
  }
  return res.status(200).json({ output_text: result.text || "", usage: result.usage, claudeSessionId: result.sessionId });
}

// Turns the Chat tab's plain conversation array ({role, content}[]) into a
// single stdin prompt for the Claude Code CLI, which only ever answers one
// turn at a time -- system/developer messages are pulled out into
// --system-prompt instead of interleaved, everything else becomes a Q/A
// transcript ending on the newest user message, which is what gets answered.
function flattenMessagesToPrompt(messages) {
  let systemText = "";
  const lines = [];
  for (const m of (messages || [])) {
    if (!m) continue;
    const content = typeof m.content === "string"
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map(c => (c && typeof c.text === "string") ? c.text : "").join("\n")
        : "";
    if (!content) continue;
    if (m.role === "system" || m.role === "developer") {
      systemText += (systemText ? "\n\n" : "") + content;
    } else {
      lines.push(`${m.role === "assistant" ? "Assistant" : "User"}: ${content}`);
    }
  }
  return { systemText, transcript: lines.join("\n\n") };
}

// The Notes tab's row editor and the Database tab both read/write tables in
// Supabase's public schema. This server holds the Supabase secret key (the
// modern equivalent of service_role) and talks to Supabase's PostgREST API
// on the browser's behalf (same reasoning as the OpenAI key: never ship it
// to the browser). The secret key bypasses Row Level Security entirely, so
// no RLS policies are needed on any table — access control here is "only
// this trusted local server can reach Supabase at all," same as the OpenAI
// key above.
const SUPABASE_URL = (process.env.SUPABASE_URL || "").replace(/\/+$/, "");
const SUPABASE_SECRET_KEY = process.env.SUPABASE_SECRET_KEY || "";

if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
  console.warn(
    "SUPABASE_URL / SUPABASE_SECRET_KEY not set — the Notes tab's row editor " +
    "and the Database tab will return an error until app/.env has both."
  );
}

// Collaborators who want to run SQL queries (read-only) without the admin
// secret key set SUPABASE_READONLY_DB_URL instead — a Postgres connection
// string for a dedicated role that only has SELECT granted (see the setup
// SQL in README/setup notes). Postgres itself rejects writes for that role
// regardless of what SQL text is submitted, so this doesn't rely on parsing
// or trusting the query string. Only used by /api/db/query, and only when
// SUPABASE_SECRET_KEY isn't set — an admin with the secret key keeps using
// the existing exec_sql/PostgREST path unchanged.
const SUPABASE_READONLY_DB_URL = process.env.SUPABASE_READONLY_DB_URL || "";
let readonlyPool = null;
if (SUPABASE_READONLY_DB_URL) {
  const { Pool } = require("pg");
  readonlyPool = new Pool({
    connectionString: SUPABASE_READONLY_DB_URL,
    ssl: { rejectUnauthorized: false },
    // Applies to every query run through this pool, including the public
    // SQL editor below -- caps how long any single query (e.g. pg_sleep(),
    // a runaway cross join) can hold a connection, since the read-only role
    // itself only guarantees "no writes," not "cheap to run."
    statement_timeout: 5000
  });
}

// User accounts + saved notes/chat history. A third, narrowly-scoped
// Postgres role (see ~/Documents/setup-user-accounts.sql) that can only
// touch users/user_state/session -- kept separate from readonly_user (no
// write access at all) and from SUPABASE_SECRET_KEY (full admin, kept
// local-only) so this public-facing feature can't be leveraged into
// broader database access.
const SUPABASE_APP_DB_URL = process.env.SUPABASE_APP_DB_URL || "";
let appPool = null;
if (SUPABASE_APP_DB_URL) {
  const { Pool } = require("pg");
  appPool = new Pool({
    connectionString: SUPABASE_APP_DB_URL,
    ssl: { rejectUnauthorized: false }
  });
}

const session = require("express-session");
const pgSession = require("connect-pg-simple")(session);
const bcrypt = require("bcryptjs");

// A persistent SESSION_SECRET matters here more than in most apps -- this
// server gets restarted often during normal iteration, and every restart
// with a *different* secret invalidates every existing session (everyone
// gets logged out). Falls back to a random one so sessions still work
// within a single run, but warns since that fallback won't survive a
// restart.
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString("hex");
if (!process.env.SESSION_SECRET) {
  console.warn(
    "No SESSION_SECRET set -- using a random one generated at startup, so everyone gets " +
    "signed out whenever this server restarts. Set SESSION_SECRET in app/.env (or the " +
    "shell environment) to a long random string to keep sessions across restarts."
  );
}

if (appPool) {
  app.use(session({
    store: new pgSession({ pool: appPool, tableName: "session" }),
    secret: SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
      httpOnly: true,
      maxAge: 30 * 24 * 60 * 60 * 1000 // 30 days
    }
  }));
} else {
  console.warn(
    "SUPABASE_APP_DB_URL not set -- user accounts (sign up/sign in, saved notes) are " +
    "disabled until it's configured. See ../setup-user-accounts.sql for the one-time DB setup."
  );
}

// Take all routes defined by email-routes.js and attach them underneath
// /api/email -- mounted here, after session middleware, since every route
// there requires req.session (see the note where /api/canvas is mounted).
app.use("/api/email", emailRoutes);
// Same reasoning as above -- the Agent tab's routes all require req.session too.
app.use("/api/agent", agentRoutes);
// Same reasoning as above -- the Calendar tab's routes all require req.session too.
// Force recheck (calendar-routes.js's /recheck) wipes and rebuilds an
// account's entire calendar from scratch -- a slow bulk operation (one
// Claude Code CLI call per synced email) that also throws away any events
// the user manually edited -- so, like the Canvas bulk-import routes above,
// it's restricted to admin accounts (requireDbAdmin, defined below --
// hoisted, so available here despite the textual order) rather than left
// open to every signed-in user to trigger on themselves by accident.
app.use("/api/calendar/recheck", requireDbAdmin);
app.use("/api/calendar", calendarRoutes);

function requireAppDb(req, res, next) {
  if (!appPool) {
    return res.status(500).json({ error: { message: "User accounts aren't configured on this server yet." } });
  }
  next();
}

function requireLogin(req, res, next) {
  if (!req.session || !req.session.userId) {
    return res.status(401).json({ error: { message: "Not signed in." } });
  }
  next();
}

// Gates the /api/db/* admin routes (full read/write, raw SQL). Signing in
// with an 'admin'-role account is the only way in, from anywhere. Being on
// localhost deliberately grants nothing: behind a reverse proxy or tunnel
// (nginx, Tailscale Funnel) every visitor's request comes from localhost.
// Everyone else -- signed in as a plain 'user' account or not signed in at
// all -- stays on the read-only public endpoints (/api/cases etc.,
// /api/public-query), same as before this existed.
function requireDbAdmin(req, res, next) {
  if (req.session && req.session.role === "admin") {
    return next();
  }
  return res.status(403).json({ error: { message: "Admin access required." } });
}

// Take all routes defined by canvas-routes.js and attach them underneath
// /api/canvas. Both the bulk course-materials import (/scrape) and quiz
// scraping (/quiz) are admin-gated (same requireDbAdmin as /api/db/*) --
// each one permanently writes a shared document to disk under
// documents/<course>/ (see saveQuizScrapeDocument in canvas-routes.js for
// /quiz), replacing any earlier document of the same title for every user,
// so both are treated as admin-only bulk data operations. The "Login
// instead" helper (/login-session) stays open to any user -- it doesn't
// touch documentStore at all.
// A path-scoped app.use() runs before the broader one below for any request
// under /api/canvas/scrape or /api/canvas/quiz specifically, and calls
// next() only when allowed -- letting the broader mount pick it up from
// there. Registration order matters here: these lines must come before the
// /api/canvas one.
app.use("/api/canvas/scrape", requireDbAdmin);
app.use("/api/canvas/quiz", requireDbAdmin);
app.use("/api/canvas", canvasRoutes);

async function supabaseRequest(pathAndQuery, options) {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/${pathAndQuery}`, {
    ...options,
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${SUPABASE_SECRET_KEY}`,
      "Content-Type": "application/json",
      ...(options && options.headers)
    }
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
  return { ok: res.ok, status: res.status, data };
}

// Used by requireLocalhost below, for machine-only routes (revealing a file
// on disk) -- never to grant admin access (see requireDbAdmin). A request
// relayed by a reverse proxy or tunnel on this machine also arrives from
// localhost, so one carrying any proxy header doesn't count as local.
const PROXY_HEADERS = ["x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-real-ip", "forwarded", "via"];
function isLocalhostRequest(req) {
  const ip = req.ip || req.connection.remoteAddress || "";
  const isLoopback = ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
  return isLoopback && !PROXY_HEADERS.some(h => req.headers[h] !== undefined);
}

// For routes that only make sense run on this machine itself (e.g.
// revealing a file in the local filesystem's file manager).
function requireLocalhost(req, res, next) {
  if (!isLocalhostRequest(req)) {
    return res.status(403).json({
      error: {
        message: "Settings changes are only allowed from localhost."
      }
    });
  }

  next();
}

// Writes/updates a single NAME=value line in .env without disturbing any
// other lines already in the file (e.g. PORT) -- shared by the OpenAI key
// and Email client ID settings below, both saved the same way.
function upsertEnvVar(name, value) {
  let lines = [];

  if (fs.existsSync(ENV_PATH)) {
    lines = fs.readFileSync(ENV_PATH, "utf8").split("\n");
  }

  let found = false;
  const prefix = `${name}=`;

  lines = lines.map(line => {
    if (line.startsWith(prefix)) {
      found = true;
      return `${prefix}${value}`;
    }

    return line;
  });

  if (!found) {
    lines.push(`${prefix}${value}`);
  }

  // Drop stray trailing blank lines, then write back with one trailing newline.
  while (lines.length && lines[lines.length - 1] === "") {
    lines.pop();
  }

  fs.writeFileSync(
    ENV_PATH,
    lines.join("\n") + "\n",
    { mode: 0o600 }
  );
}

// ---- Settings: personal, per-account, requires sign-in ----
// Settings used to be a single shared admin config (requireLocalhost,
// written to app/.env). They're now each signed-in user's own saved
// values, stored on their row in `users` -- nobody can read or write
// another account's settings, and there's no "settings" access at all
// without being signed in first. The OpenAI key is used directly for that
// user's /api/chat requests (see useOpenai below). The email client
// ID/folder are genuinely per-account too: each signed-in user connects
// their own mailbox with their own client ID, independently of every other
// account (see email-auth.js/email-routes.js) -- there's no shared Email
// config left to keep in sync.

app.get("/api/key-status", requireAppDb, requireLogin, async (req, res) => {
  try {
    const result = await appPool.query("SELECT openai_api_key FROM users WHERE id = $1", [req.session.userId]);
    const key = result.rows[0] && result.rows[0].openai_api_key;
    res.json({ configured: Boolean(key), last4: key ? key.slice(-4) : null });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.post("/api/key", requireAppDb, requireLogin, async (req, res) => {
  const { apiKey: newKey } = req.body || {};

  if (
    !newKey ||
    typeof newKey !== "string" ||
    !newKey.trim().startsWith("sk-")
  ) {
    return res.status(400).json({
      error: {
        message:
          "That doesn't look like a valid OpenAI API key (should start with 'sk-')."
      }
    });
  }

  try {
    const trimmed = newKey.trim();
    await appPool.query("UPDATE users SET openai_api_key = $1 WHERE id = $2", [trimmed, req.session.userId]);
    res.json({ ok: true, last4: trimmed.slice(-4) });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.get("/api/email-client-id-status", requireAppDb, requireLogin, async (req, res) => {
  try {
    const result = await appPool.query("SELECT email_client_id FROM users WHERE id = $1", [req.session.userId]);
    const clientId = result.rows[0] && result.rows[0].email_client_id;
    res.json({ configured: Boolean(clientId), clientId: clientId || null });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.post("/api/email-client-id", requireAppDb, requireLogin, async (req, res) => {
  const { clientId: newClientId } = req.body || {};
  const trimmed = typeof newClientId === "string" ? newClientId.trim() : "";

  if (!trimmed || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return res.status(400).json({
      error: {
        message: "That doesn't look like a valid Azure AD application (client) ID -- it should be a GUID like 12345678-1234-1234-1234-123456789abc."
      }
    });
  }

  try {
    await appPool.query("UPDATE users SET email_client_id = $1 WHERE id = $2", [trimmed, req.session.userId]);
    res.json({ ok: true, clientId: trimmed });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.get("/api/email-folder-status", requireAppDb, requireLogin, async (req, res) => {
  try {
    const result = await appPool.query("SELECT email_folder FROM users WHERE id = $1", [req.session.userId]);
    const folder = (result.rows[0] && result.rows[0].email_folder) || "";
    res.json({ folder });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.post("/api/email-folder", requireAppDb, requireLogin, async (req, res) => {
  const { folder: newFolder } = req.body || {};
  const trimmed = typeof newFolder === "string" ? newFolder.trim() : "";

  if (!trimmed) {
    return res.status(400).json({
      error: {
        message: "Folder name can't be empty."
      }
    });
  }

  try {
    await appPool.query("UPDATE users SET email_folder = $1 WHERE id = $2", [trimmed, req.session.userId]);
    res.json({ ok: true, folder: trimmed });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

// ---- Email mailbox sign-in (device code flow), from the browser ----
// This used to require running setup-email-auth.js by hand from a
// terminal -- device code flow doesn't fit a normal single request/response
// (acquireTokenByDeviceCode() calls its callback with a code+URL right
// away, then keeps polling Microsoft for up to several minutes until the
// user finishes signing in elsewhere). So /start kicks that promise off in
// the background and returns immediately once the code is ready; the
// frontend polls /status to watch it progress from there. Each signed-in
// user connects their own mailbox independently (requireLogin, not
// requireDbAdmin) -- state is keyed per userId so two accounts connecting
// at the same time don't clobber each other's in-progress sign-in.
const emailSetupStateByUser = new Map();

async function runEmailDeviceCodeFlow(userId) {
  const pca = await getPca(userId);
  if (!pca) {
    emailSetupStateByUser.set(userId, { status: "error", message: "No email client ID saved yet -- set one above first." });
    return;
  }
  emailSetupStateByUser.set(userId, { status: "waiting", message: "Starting sign-in…" });
  try {
    const result = await pca.acquireTokenByDeviceCode({
      scopes: SCOPES,
      deviceCodeCallback: (response) => {
        emailSetupStateByUser.set(userId, {
          status: "waiting",
          message: response.message,
          userCode: response.userCode,
          verificationUri: response.verificationUri
        });
      }
    });
    emailSetupStateByUser.set(userId, { status: "success", message: `Signed in as ${result.account.username}.` });
  } catch (err) {
    emailSetupStateByUser.set(userId, { status: "error", message: `Sign-in failed: ${err.message}` });
  }
}

app.post("/api/email-setup/start", requireLogin, (req, res) => {
  const userId = req.session.userId;
  if (!emailSetupStateByUser.has(userId) || emailSetupStateByUser.get(userId).status !== "waiting") {
    runEmailDeviceCodeFlow(userId); // not awaited -- polled via /status instead
  }
  res.json({ ok: true });
});

app.get("/api/email-setup/status", requireLogin, (req, res) => {
  res.json(emailSetupStateByUser.get(req.session.userId) || { status: "idle" });
});

// Lets the frontend show the model(s) that will actually be used -- the
// modelSelect dropdown's options, and the Notes tab's "Attached to ..."
// source label -- rather than always assuming OpenAI. Mirrors the same
// localhost-then-OPENROUTER_API_KEY precedence /api/chat uses below.
// OpenAI is now a per-account setting (see the Settings section below) --
// signed in, from any device, with a key saved to your account, your
// requests use it; otherwise (including localhost with no account) it's
// OpenRouter. Shared by /api/provider-status and /api/chat so both agree
// on exactly the same thing.
async function getPersonalApiKey(req) {
  if (!appPool || !req.session || !req.session.userId) return null;
  const result = await appPool.query("SELECT openai_api_key FROM users WHERE id = $1", [req.session.userId]);
  return (result.rows[0] && result.rows[0].openai_api_key) || null;
}

app.get("/api/provider-status", async (req, res) => {
  const personalKey = await getPersonalApiKey(req);
  const provider = personalKey ? "openai" : (OPENROUTER_API_KEY ? "openrouter" : "none");
  res.json({ provider, openrouterModel: OPENROUTER_MODEL, openrouterModels: OPENROUTER_MODELS, claudeCodeModels: CLAUDE_CODE_MODELS });
});

// ---- User accounts + saved notes/chat history ----
// Email/password auth, backed by the dedicated app_user Postgres role (see
// requireAppDb above and ~/Documents/setup-user-accounts.sql). Rate limited
// since these are public, unauthenticated-by-design endpoints that would
// otherwise be an easy brute-force/spam-signup target.
const authLimiter = require("express-rate-limit")({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false
});

app.post("/api/auth/signup", requireAppDb, authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
    if (!normalizedEmail || !normalizedEmail.includes("@")) {
      return res.status(400).json({ error: { message: "A valid email is required." } });
    }
    if (typeof password !== "string" || password.length < 8) {
      return res.status(400).json({ error: { message: "Password must be at least 8 characters." } });
    }

    const existing = await appPool.query("SELECT id FROM users WHERE email = $1", [normalizedEmail]);
    if (existing.rows.length) {
      return res.status(409).json({ error: { message: "An account with that email already exists." } });
    }

    const passwordHash = await bcrypt.hash(password, 12);
    const result = await appPool.query(
      "INSERT INTO users (email, password_hash) VALUES ($1, $2) RETURNING id, email, role",
      [normalizedEmail, passwordHash]
    );
    const user = result.rows[0];
    req.session.userId = user.id;
    req.session.email = user.email;
    req.session.role = user.role;
    res.json({ ok: true, email: user.email, role: user.role });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.post("/api/auth/login", requireAppDb, authLimiter, async (req, res) => {
  try {
    const { email, password } = req.body || {};
    const normalizedEmail = typeof email === "string" ? email.trim().toLowerCase() : "";
    if (!normalizedEmail || typeof password !== "string") {
      return res.status(400).json({ error: { message: "Email and password are required." } });
    }

    const result = await appPool.query("SELECT id, email, password_hash, role FROM users WHERE email = $1", [normalizedEmail]);
    const user = result.rows[0];
    // Same generic error whether the email doesn't exist or the password is
    // wrong, so this endpoint never confirms which emails have accounts.
    if (!user || !(await bcrypt.compare(password, user.password_hash))) {
      return res.status(401).json({ error: { message: "Incorrect email or password." } });
    }

    req.session.userId = user.id;
    req.session.email = user.email;
    req.session.role = user.role;
    res.json({ ok: true, email: user.email, role: user.role });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.post("/api/auth/logout", (req, res) => {
  if (!req.session) return res.json({ ok: true });
  req.session.destroy(() => res.json({ ok: true }));
});

app.get("/api/auth/me", (req, res) => {
  res.json({
    signedIn: Boolean(req.session && req.session.userId),
    email: (req.session && req.session.email) || null,
    isAdmin: Boolean(req.session && req.session.role === "admin")
  });
});

// The client-side "docket" blob (matters, savedReports, etc. -- see
// STORAGE_KEY in lawgpt.html) is stored across separate columns rather than
// one combined `data` JSONB blob (see migrations/2026-09-14-split-user-state-columns.sql)
// -- matters/customNotesPrompts each get their own column, plus the two
// small scalars. Saved reports live one row each in the saved_reports table
// (see saved-report-store.js): GET returns only their sidebar fields as
// stubs, a report's body comes from GET /api/user/reports/:id when it's
// opened, and changes go through POST /api/user/reports/sync -- never
// through this POST. reportCounter isn't stored: the page only uses it as
// a suffix on new report ids (already unique by Date.now()) and falls back
// to savedReports.length, which GET still lets it compute.
app.get("/api/user/state", requireAppDb, requireLogin, async (req, res) => {
  try {
    const result = await appPool.query(
      `SELECT matters, custom_notes_prompts, matter_counter, active_matter_id
       FROM user_state WHERE user_id = $1`,
      [req.session.userId]
    );
    const row = result.rows[0];
    const data = row ? {
      matters: row.matters,
      savedReports: await savedReportStore.listStubs(req.session.userId),
      customNotesPrompts: row.custom_notes_prompts,
      matterCounter: row.matter_counter,
      activeMatterId: row.active_matter_id
    } : null;
    res.json({ data });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.post("/api/user/state", requireAppDb, requireLogin, async (req, res) => {
  try {
    const data = req.body && req.body.data;
    if (data === undefined) {
      return res.status(400).json({ error: { message: "No 'data' provided." } });
    }
    await appPool.query(
      `INSERT INTO user_state (user_id, matters, custom_notes_prompts, matter_counter, active_matter_id, updated_at)
       VALUES ($1, $2, $3, $4, $5, now())
       ON CONFLICT (user_id) DO UPDATE SET
         matters = EXCLUDED.matters,
         custom_notes_prompts = EXCLUDED.custom_notes_prompts,
         matter_counter = EXCLUDED.matter_counter,
         active_matter_id = EXCLUDED.active_matter_id,
         updated_at = now()`,
      [
        req.session.userId,
        JSON.stringify(data.matters || []),
        JSON.stringify(data.customNotesPrompts || {}),
        Number.isFinite(data.matterCounter) ? data.matterCounter : 0,
        data.activeMatterId || null
      ]
    );
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

// ---- Saved reports, one row each (see saved-report-store.js) ----
// Every full report -- only for the Backup button, never on page load.
app.get("/api/user/reports", requireAppDb, requireLogin, async (req, res) => {
  try {
    res.json({ reports: await savedReportStore.getAllReports(req.session.userId) });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

// One report's full body, fetched when it's opened in the Notes tab.
app.get("/api/user/reports/:id", requireAppDb, requireLogin, async (req, res) => {
  try {
    const report = await savedReportStore.getReport(req.session.userId, req.params.id);
    if (!report) return res.status(404).json({ error: { message: "Report not found." } });
    res.json({ report });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

// Changed/new reports, deleted ids, and the sidebar order, from
// lawgpt.html's pushStateToServer -- only what changed since its last sync.
app.post("/api/user/reports/sync", requireAppDb, requireLogin, async (req, res) => {
  try {
    const body = req.body || {};
    await savedReportStore.sync(req.session.userId, {
      upserts: Array.isArray(body.upserts) ? body.upserts : [],
      deletes: Array.isArray(body.deletes) ? body.deletes : [],
      order: Array.isArray(body.order) ? body.order : null
    });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

// ---- Schedule document-match overrides ----
// Backs the Schedule tab's "Replace document" / "Remove document" badge menu
// (see the DOC_OVERRIDES section of lawgpt.html). No login required to READ
// -- every visitor, signed in or not, gets the admin's global defaults
// applied. Writing requires an account: an 'admin'-role account's write
// lands in the shared global layer (so it applies to everyone immediately,
// no redeploy), anyone else's write lands only in their own account's layer
// and never touches what other users or anonymous visitors see.
app.get("/api/document-overrides", requireAppDb, async (req, res) => {
  try {
    const userId = req.session && req.session.userId;
    const { global, mine } = await documentOverrideStore.getAll(userId);
    res.json({ global, mine });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.post("/api/document-overrides", requireAppDb, requireLogin, async (req, res) => {
  try {
    const { key, value } = req.body || {};
    if (typeof key !== "string" || !key) {
      return res.status(400).json({ error: { message: "A 'key' is required." } });
    }
    if (value !== null && typeof value !== "string") {
      return res.status(400).json({ error: { message: "'value' must be a document title string, or null." } });
    }
    const isAdmin = req.session.role === "admin";
    await documentOverrideStore.setOverride({ userId: req.session.userId, isAdmin, key, value });
    res.json({ ok: true, scope: isAdmin ? "global" : "mine" });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.delete("/api/document-overrides", requireAppDb, requireLogin, async (req, res) => {
  try {
    const { key } = req.body || {};
    if (typeof key !== "string" || !key) {
      return res.status(400).json({ error: { message: "A 'key' is required." } });
    }
    const isAdmin = req.session.role === "admin";
    await documentOverrideStore.clearOverride({ userId: req.session.userId, isAdmin, key });
    res.json({ ok: true, scope: isAdmin ? "global" : "mine" });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

// The Notes prompts (NOTES_PROMPT_TEXTBOOK/CASE in lawgpt.html) tell the
// model to copy a document's SOURCE label character-for-character into each
// Rule/Case/Definition block's "Document" field -- in practice the model
// often substitutes its own citation-style description instead (e.g. "Hubbard,
// Civil Procedure ... pp. 259-261" instead of the literal attached file name).
// Since this server already knows exactly which real file(s) were attached to
// this exact request, force every "Document" field line in the response text
// to the real on-disk name of whichever attached document is the closest
// word-overlap match to whatever the model wrote, rather than trusting the
// model to have copied it correctly. With only one document attached (the
// common case) this is unconditionally correct regardless of what the model
// wrote, since there's only one real name it could possibly be.
const DOCUMENT_FIELD_RE = /^([ \t]*-\s*(?:<b>\s*Document\s*:?\s*<\/b>|\*\*Document:?\*\*)\s*:?\s*)(.+)$/gim;

function normalizeForDocMatch(str) {
  return String(str || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function bestDocumentNameMatch(oldValue, realNames) {
  if (realNames.length === 1) return realNames[0];
  const targetWords = new Set(normalizeForDocMatch(oldValue).split(" ").filter(Boolean));
  let best = realNames[0];
  let bestScore = -1;
  for (const name of realNames) {
    const nameWords = normalizeForDocMatch(name).split(" ").filter(Boolean);
    let score = 0;
    nameWords.forEach(w => { if (targetWords.has(w)) score++; });
    if (score > bestScore) {
      bestScore = score;
      best = name;
    }
  }
  return best;
}

function fixDocumentFieldsInText(text, realNames) {
  if (!realNames.length || typeof text !== "string") return text;
  return text.replace(DOCUMENT_FIELD_RE, (full, prefix, oldValue) => prefix + bestDocumentNameMatch(oldValue, realNames));
}

// Patches every text field a Responses-API-shaped payload might carry the
// assistant's answer in (data.output_text, or data.output[].content[].text)
// -- mirrors extractText()'s own dual-path reading of this same shape in
// lawgpt.html, since the OpenRouter branch below normalizes its response to
// look the same way.
function fixDocumentFieldsInResponse(data, realNames) {
  if (!data || !realNames.length) return;
  if (typeof data.output_text === "string") {
    data.output_text = fixDocumentFieldsInText(data.output_text, realNames);
  }
  if (Array.isArray(data.output)) {
    for (const item of data.output) {
      if (item && item.type === "message" && Array.isArray(item.content)) {
        for (const c of item.content) {
          if (c && (c.type === "output_text" || c.type === "text") && typeof c.text === "string") {
            c.text = fixDocumentFieldsInText(c.text, realNames);
          }
        }
      }
    }
  }
}

app.post("/api/chat", async (req, res) => {
  try {
    const { model, input, documentIds, allowGeneralKnowledge, passthrough, claudeSessionId, openaiResponseId } = req.body || {};

    if (!model || !input) {
      return res.status(400).json({
        error: {
          message: "Missing 'model' or 'input' in request body."
        }
      });
    }

    // Claude Code runs locally via the CLI (see runClaudeCode above) and
    // needs no OpenAI or OpenRouter key at all, so it skips the
    // key-configured check below entirely.
    const claudeCodeModel = resolveClaudeCodeModel(model);
    const useClaudeCode = Boolean(claudeCodeModel);

    // Claude Code (agent) is admin-only -- it runs the real Claude Code CLI
    // on this server with no per-user API key of its own, so any signed-in
    // user could otherwise run arbitrary-cost sessions on the admin's own
    // Claude account. The frontend only shows the option in #modelSelect to
    // isAdminUser (see applyChatProviderToModelSelect in lawgpt.html), but
    // that's cosmetic -- this is the enforcement, same admin-role check
    // requireDbAdmin uses for the other admin-only routes.
    if (useClaudeCode && !(req.session && req.session.role === "admin")) {
      return res.status(403).json({ error: { message: "Claude models are admin-only." } });
    }

    // OpenAI is used only if the signed-in account has saved its own key
    // (see requireLogin-gated /api/key above) -- not signed in, or signed
    // in with no key saved, always falls back to OpenRouter, regardless of
    // where the request is coming from.
    const personalApiKey = useClaudeCode ? null : await getPersonalApiKey(req);
    const useOpenai = Boolean(personalApiKey);

    if (!useClaudeCode && !useOpenai && !OPENROUTER_API_KEY) {
      const message = req.session && req.session.userId
        ? "No OpenAI key saved to your account yet. Open Settings and add one, or set OPENROUTER_API_KEY (and OPENROUTER_MODEL) on the server."
        : "Sign in to use your own OpenAI key, or set OPENROUTER_API_KEY (and OPENROUTER_MODEL) on the server so signed-out visitors have a model to use.";
      return res.status(400).json({ error: { message } });
    }

    // Convert the user's input into text that can be searched
    // against the imported Canvas documents.
    const question =
      typeof input === "string"
        ? input
        : JSON.stringify(input);

    // Documents the user explicitly attached to this matter (via the
    // Documents tab) are always sent in full, regardless of whether they
    // look relevant to the question.
    // Falls back to the signed-in account's own Supabase documents the same
    // way GET /api/documents/:id does -- otherwise a per-account document
    // (e.g. one attached via a schedule override) silently drops out here
    // and the model gets a prompt saying it's "attached below" with no text.
    const sessionUserId = req.session && req.session.userId;
    const attachedDocuments = Array.isArray(documentIds)
      ? (await Promise.all(documentIds.map(async id =>
          documentStore.getDocument(id) ||
          (sessionUserId ? await userDocumentStore.getDocument(sessionUserId, id) : null)
        ))).filter(Boolean)
      : [];

    // The Chat tab sends passthrough:true and never anything else -- no
    // document search, no injected "You are LawGPT" framing, regardless of
    // whether documentIds happens to be non-empty. This used to be inferred
    // from "nothing attached," which broke down the moment a Chat tab
    // matter had a document attached; it's an explicit flag now. Only
    // Notes generation and the Notes follow-up chat take the branch below
    // this, since neither ever sets it. Before this existed, `question`
    // above (JSON.stringify(input) for the Chat tab's array input) -- the
    // *entire* conversation history flattened into one blob -- was used as
    // a keyword-search query that could pull up to 5 matched documents'
    // full text into context regardless of relevance, on every message.
    // That's why a one-word message could cost real money, and why the
    // model gave canned "this platform helps with legal topics" answers to
    // plain meta-questions instead of just answering them.
    if (passthrough) {
      const passthroughInput = Array.isArray(input) ? input : [{ role: "user", content: question }];

      if (useClaudeCode) {
        const { systemText, transcript } = flattenMessagesToPrompt(passthroughInput);
        const result = await runClaudeCode({ model: claudeCodeModel, systemPrompt: systemText, userPrompt: transcript, corpusSearch: true, userId: req.session && req.session.userId });
        return sendClaudeCodeResult(res, result);
      }

      if (useOpenai) {
        const result = await openaiRequest(personalApiKey, { model, input: passthroughInput }, true, req.session && req.session.userId);
        return res.status(result.status).json(result.data);
      }

      const selectedOpenrouterModel = OPENROUTER_MODEL_IDS.has(model) ? model : OPENROUTER_MODEL;
      const result = await openrouterRequest(selectedOpenrouterModel, passthroughInput, true, req.session && req.session.userId);
      return res.status(result.ok ? result.status : 502).json(result.data);
    }

    // From here on this is Notes generation or the Notes follow-up chat --
    // the only two callers that never set passthrough -- give the model
    // the attached material as grounding context, with instructions that
    // vary by how strictly it should stick to it.
    const developerText = !allowGeneralKnowledge
      ? "You are LawGPT. The document(s) below were explicitly attached by the user as the assigned reading for this request — " +
        "they are not general reference material, they are the source you must work from. " +
        "Base your answer strictly and only on the attached document(s). " +
        "Do not introduce cases, rules, facts, or examples from outside the attached document(s), even ones you recognize as related to the same general legal topic. " +
        "Do not use your own background/general knowledge to fill in gaps or substitute for content the attached document(s) don't actually contain. " +
        "If the attached document(s) don't fully cover something the user asked about, say plainly that the attached material doesn't cover it, rather than filling the gap yourself. " +
        "If you rely on the attached document, identify it by name. " +
        "Some source material may be attached below as full PDF files rather than pasted text — treat those as the complete, authoritative version of that document, not an excerpt. " +
        "Do not open your response with introductory filler (\"Sure!\", \"Here are your notes\", \"Certainly!\", etc.) — begin directly with the substantive content. " +
        "Do not refer to yourself as an AI, a language model, or an assistant anywhere in the response."
      : "You are LawGPT. The document(s) below were explicitly attached by the user as context for this request. " +
        "Treat them as authoritative for anything they cover, and identify the attached document by name when you rely on it. " +
        "If the user's question goes beyond what the attached document(s) actually contain, answer it anyway using your own general legal knowledge rather than refusing or saying it isn't addressed — just make clear when you're drawing on outside knowledge rather than the attached material. " +
        // Only the Notes follow-up chat sends allowGeneralKnowledge, so this
        // is the system prompt for chat answers -- keep them chat-length.
        "This is a follow-up chat question, not a request for notes: keep the answer as short as the question allows (one to three sentences for a simple question) and don't reuse the notes' structured formats unless asked. " +
        "Some source material may be attached below as full PDF files rather than pasted text — treat those as the complete, authoritative version of that document, not an excerpt. " +
        "Do not open your response with introductory filler (\"Sure!\", \"Here are your notes\", \"Certainly!\", etc.) — begin directly with the substantive content. " +
        "Do not refer to yourself as an AI, a language model, or an assistant anywhere in the response.";

    if (useClaudeCode) {
      // Attached documents with their original PDF bytes go to Claude Code
      // as real PDF files (see runClaudeCode's pdfFiles), so scanned PDFs
      // with no extractable text can still be read. Everything else goes in
      // as its already-extracted text, same as the OpenRouter branch below.
      //
      // claudeSessionId only ever arrives here from the Notes follow-up chat
      // (see sendNotesChatMessage in lawgpt.html) -- Notes generation itself
      // never sends one, so that first call always starts a fresh session,
      // same as before. A resumed session already holds the attached
      // documents from the turn that generated the notes, so a resuming call
      // sends only the new question: re-pasting the full reading text on
      // every follow-up just piled another copy of it into the same
      // conversation each turn.
      let userPrompt;
      const pdfFiles = [];
      if (claudeSessionId) {
        userPrompt = question;
      } else {
        for (const doc of attachedDocuments) {
          if (isPdfDocument(doc)) {
            pdfFiles.push({ name: doc.fileName || doc.title, buffer: doc.fileBuffer });
          }
        }
        const textDocs = attachedDocuments.filter(doc => !isPdfDocument(doc));
        const pdfNote = pdfFiles.length
          ? `Attached as PDF files (read these directly): ${pdfFiles.map(f => f.name).join(", ")}\n\n`
          : "";
        const context = pdfNote + textDocs
          .map(doc => `SOURCE: ${doc.fileName || doc.title}\n\n${doc.text || ""}`)
          .join("\n\n---\n\n");
        userPrompt =
          `Canvas course materials:\n\n${context || "(No relevant Canvas documents found.)"}\n\n` +
          `User question:\n${question}`;
      }
      const result = await runClaudeCode({ model: claudeCodeModel, systemPrompt: developerText, userPrompt, resumeSessionId: claudeSessionId || undefined, pdfFiles, corpusSearch: Boolean(allowGeneralKnowledge), userId: sessionUserId });
      if (result.ok) {
        const realDocNames = attachedDocuments.map(doc => doc.fileName || doc.title).filter(Boolean);
        result.text = fixDocumentFieldsInText(result.text, realDocNames);
      }
      return sendClaudeCodeResult(res, result);
    }

    // openaiResponseId only ever arrives from the Notes follow-up chat, and
    // only means something to OpenAI (see the useOpenai branch below). If
    // this request isn't going to OpenAI -- e.g. the account's OpenAI key
    // was removed since the notes were generated, so it falls through to
    // OpenRouter -- the client sent just the bare question expecting the
    // server-side conversation to supply the rest. Answering that with no
    // notes or history would be worse than useless, so tell the client to
    // retry with the full context instead (sendNotesChatMessage does).
    if (openaiResponseId && !useOpenai) {
      return res.status(409).json({
        error: { code: "session_unavailable", message: "The earlier OpenAI conversation isn't available for this request." }
      });
    }

    if (useOpenai && openaiResponseId) {
      // Notes follow-up continuing an earlier OpenAI response: OpenAI
      // stores every Responses API reply (store defaults to true) and
      // previous_response_id picks that conversation back up -- the notes'
      // generating turn, with its attached documents/PDFs, plus every
      // earlier follow-up. So, like a resumed Claude Code session above,
      // only the new question is sent. The developer message is still sent
      // because follow-ups use the looser allowGeneralKnowledge
      // instructions, not the strict ones the notes were generated under.
      // truncation:"auto" lets OpenAI drop the oldest turns instead of
      // erroring once a long chat outgrows the context window.
      const followUp = await openaiRequest(personalApiKey, {
        model,
        previous_response_id: openaiResponseId,
        truncation: "auto",
        input: [
          { role: "developer", content: [{ type: "input_text", text: developerText }] },
          { role: "user", content: [{ type: "input_text", text: question }] }
        ]
      }, Boolean(allowGeneralKnowledge), sessionUserId);

      const data = followUp.data;
      const realDocNames = attachedDocuments.map(doc => doc.fileName || doc.title).filter(Boolean);
      fixDocumentFieldsInResponse(data, realDocNames);
      if (followUp.ok && data.id) data.openaiResponseId = data.id;
      return res.status(followUp.status).json(data);
    }

    if (useOpenai) {
      // Attached documents that still have their raw PDF bytes (see
      // canvas-routes.js) get sent to OpenAI as the actual file, via
      // input_file/file_data — the model reads it directly (text + page
      // images), so nothing is lost to the MAX_TEXT_CHARS truncation used
      // when the document was first imported. Everything else (attached
      // documents we only have extracted text for) still goes in as plain
      // text context.
      const attachedFileBlocks = [];
      const textDocuments = [];

      for (const doc of attachedDocuments) {
        if (isPdfDocument(doc)) {
          const filename = /\.pdf$/i.test(doc.title || "") ? doc.title : `${doc.title || "document"}.pdf`;
          attachedFileBlocks.push({
            type: "input_file",
            filename,
            file_data: `data:application/pdf;base64,${doc.fileBuffer.toString("base64")}`
          });
        } else {
          textDocuments.push(doc);
        }
      }

      // Build reference material from the text-only documents. Label each
      // one with its real on-disk file name (including extension) rather
      // than doc.title (which is that same name with the extension stripped
      // off) -- the model is asked to cite this exact SOURCE label back in
      // its "Document" field, and a bare title like "CB pp 87-93" doesn't
      // tell the user whether to go looking for a .txt, .pdf, or .docx when
      // they want to reopen the actual file later.
      const context = textDocuments
        .map(doc => `SOURCE: ${doc.fileName || doc.title}\n\n${doc.text}`)
        .join("\n\n---\n\n");

      const augmentedInput = [
        {
          role: "developer",
          content: [
            {
              type: "input_text",
              text: developerText
            }
          ]
        },
        {
          role: "user",
          content: [
            ...attachedFileBlocks,
            {
              type: "input_text",
              text:
                `Canvas course materials:\n\n${context || "(No relevant Canvas documents found.)"}\n\n` +
                `User question:\n${question}`
            }
          ]
        }
      ];

      const openaiResult = await openaiRequest(personalApiKey, { model, input: augmentedInput }, Boolean(allowGeneralKnowledge), sessionUserId);

      const data = openaiResult.data;

      const realDocNames = [
        ...attachedFileBlocks.map(f => f.filename),
        ...textDocuments.map(doc => doc.fileName || doc.title)
      ].filter(Boolean);
      fixDocumentFieldsInResponse(data, realDocNames);
      // Explicit field (rather than relying on data.id) so the Notes tab can
      // tell an OpenAI reply it can continue apart from an OpenRouter one --
      // the frontend can't otherwise know which provider answered, since
      // that's decided here by whether the account has an OpenAI key.
      if (openaiResult.ok && data.id) data.openaiResponseId = data.id;

      return res.status(openaiResult.status).json(data);
    }

    // No personal OpenAI key on this account (or not signed in at all) --
    // fall back to OpenRouter. GLM 5.2 is text-only, so every attached
    // document goes in as its already-extracted text rather than the
    // native-PDF input_file blocks the OpenAI branch above can send.
    const openrouterContext = attachedDocuments
      .map(doc => `SOURCE: ${doc.fileName || doc.title}\n\n${doc.text || ""}`)
      .join("\n\n---\n\n");

    const openrouterInput = [
      {
        role: "developer",
        content: [{ type: "input_text", text: developerText }]
      },
      {
        role: "user",
        content: [
          {
            type: "input_text",
            text:
              `Canvas course materials:\n\n${openrouterContext || "(No relevant Canvas documents found.)"}\n\n` +
              `User question:\n${question}`
          }
        ]
      }
    ];

    // Use the client's chosen model only if it's in the allow-list above --
    // never forward an arbitrary client-supplied string to OpenRouter.
    const selectedOpenrouterModel = OPENROUTER_MODEL_IDS.has(model) ? model : OPENROUTER_MODEL;
    const result = await openrouterRequest(selectedOpenrouterModel, openrouterInput, Boolean(allowGeneralKnowledge), sessionUserId);

    if (result.ok) {
      const realDocNames = attachedDocuments.map(doc => doc.fileName || doc.title).filter(Boolean);
      fixDocumentFieldsInResponse(result.data, realDocNames);
    }

    // OpenRouter can return HTTP 200 with status:"failed" in the body
    // (e.g. an overloaded upstream free model) rather than a non-2xx
    // status -- surface that as a real error so the frontend's failure
    // styling triggers instead of quietly displaying it as a normal answer.
    res.status(result.ok ? result.status : 502).json(result.data);
  } catch (err) {
    console.error("Proxy error:", err);

    res.status(500).json({
      error: {
        message: "Proxy request failed."
      }
    });
  }
});

// Shared response shape for both the shared/default catalog (documentStore --
// Canvas imports, files sitting in documents/<course>/) and a signed-in
// user's own email-synced documents (userDocumentStore, Supabase-backed --
// see user-document-store.js). `mine` lets the Documents tab tell them apart
// if it ever wants to (badge, separate section); today it just merges both
// into one list.
function toDocumentSummary(doc, mine) {
  return {
    id: doc.id,
    title: doc.title,
    url: doc.url || null,
    contentType: doc.contentType,
    courseId: doc.courseId,
    courseName: doc.courseName || null,
    fileName: doc.fileName || null,
    addedAt: doc.addedAt,
    textLength: doc.text ? doc.text.length : 0,
    hasOriginalFile: Boolean(doc.fileBuffer) || Boolean(doc.hasOriginalFile),
    hasNativeFile: Boolean(doc.filePath),
    ephemeral: Boolean(doc.ephemeral),
    mine: Boolean(mine)
  };
}

// Merges the shared/default catalog with the signed-in account's own
// email-synced documents -- on a shared deployment, downloaded email
// attachments are stored per-account (see user-document-store.js) rather
// than in the shared, unauthenticated documentStore, so they only need to be
// added in here, for whoever's session actually owns them.
async function getMergedDocumentSummaries(userId) {
  const shared = documentStore.getAllDocuments().map(doc => toDocumentSummary(doc, false));
  if (!userId) return shared;
  const mine = (await userDocumentStore.getAllForUser(userId)).map(doc => toDocumentSummary(doc, true));
  return shared.concat(mine);
}

app.get("/api/documents", async (req, res) => {
  res.json(await getMergedDocumentSummaries(req.session && req.session.userId));
});

app.get("/api/documents/:id", async (req, res) => {
  let document = documentStore.getDocument(req.params.id);
  let mine = false;

  if (!document && req.session && req.session.userId) {
    document = await userDocumentStore.getDocument(req.session.userId, req.params.id);
    mine = true;
  }

  if (!document) {
    return res.status(404).json({
      error: "Document not found."
    });
  }

  // Strip the raw file buffer out of the JSON response — it's for the
  // OpenAI request builder in /api/chat, not for the browser. Flag whether
  // it's there instead, so the UI can show that the full PDF is available.
  const { fileBuffer, ...documentWithoutBuffer } = document;

  res.json({
    ...documentWithoutBuffer,
    hasOriginalFile: Boolean(fileBuffer),
    hasNativeFile: Boolean(document.filePath),
    mine
  });
});

// Streams the document's native file (the exact bytes downloaded from
// Canvas, or, for a per-account email attachment, the bytes stored in that
// account's own Supabase row) back to the browser — used by the Documents
// tab's "Open in Editor" and "Download" actions. A per-account document is
// only ever looked up scoped to the requesting session's own userId (see
// userDocumentStore.getDocument), so there's no way to fetch another
// account's file by guessing its id.
app.get("/api/documents/:id/file", async (req, res) => {
  const document = documentStore.getDocument(req.params.id);

  if (document) {
    if (!document.filePath) {
      return res.status(404).json({ error: "No native file is stored for this document." });
    }

    const fullPath = path.join(DOCS_ROOT, document.filePath);
    if (!fullPath.startsWith(DOCS_ROOT)) {
      return res.status(400).json({ error: "Invalid file path." });
    }

    res.setHeader("Content-Type", document.contentType || "application/octet-stream");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${(document.fileName || "document").replace(/"/g, "")}"`
    );
    return res.sendFile(fullPath, err => {
      if (err && !res.headersSent) {
        res.status(404).json({ error: "File not found on disk." });
      }
    });
  }

  if (!req.session || !req.session.userId) {
    return res.status(404).json({ error: "Document not found." });
  }
  const userDocument = await userDocumentStore.getDocument(req.session.userId, req.params.id);
  if (!userDocument || !userDocument.fileBuffer) {
    return res.status(404).json({ error: "No stored file for this document." });
  }

  res.setHeader("Content-Type", userDocument.contentType || "application/octet-stream");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${(userDocument.fileName || "document").replace(/"/g, "")}"`
  );
  res.send(userDocument.fileBuffer);
});

// The course slugs a document can be filed under -- same slug space as
// COURSE_FOLDER_ALIASES in canvas-routes.js (which classifies Canvas course
// names and email subjects/bodies into one of these) plus the "uncategorized"
// fallback. Kept here as an allowlist for the move route below rather than
// trusting an arbitrary client-supplied courseId.
const MOVABLE_COURSE_IDS = new Set([
  "civil_procedure",
  "contracts",
  "torts",
  "lawyering_skills_and_strategies_I",
  "lawyering_skills_and_strategies_II",
  "uncategorized"
]);

// Re-files a document under a different course -- only ever a signed-in
// user's own email-synced document (userDocumentStore), never the shared,
// disk-based documentStore: a Canvas import's course is a fact about where
// the file lives on disk, not metadata this endpoint should rewrite. Looking
// the document up scoped to req.session.userId (like GET /api/documents/:id/file
// above) both finds it and proves the requester owns it.
app.post("/api/documents/:id/move", requireAppDb, requireLogin, async (req, res) => {
  const { courseId } = req.body || {};
  if (!courseId || !MOVABLE_COURSE_IDS.has(courseId)) {
    return res.status(400).json({ error: { message: "courseId must be one of: " + Array.from(MOVABLE_COURSE_IDS).join(", ") } });
  }

  const existing = await userDocumentStore.getDocument(req.session.userId, req.params.id);
  if (!existing) {
    return res.status(404).json({ error: { message: "Document not found, or it isn't a movable document." } });
  }

  const updated = await userDocumentStore.updateDocument(req.session.userId, req.params.id, {
    courseId,
    courseName: courseId
  });
  res.json(toDocumentSummary(updated, true));
});

// Permanently deletes a signed-in user's own email-synced document from
// Supabase -- scoped to req.session.userId like /move, so a Canvas/disk
// document (or anyone else's row) can't be deleted through this route.
app.delete("/api/documents/:id", requireAppDb, requireLogin, async (req, res) => {
  const removed = await userDocumentStore.removeDocument(req.session.userId, req.params.id);
  if (!removed) {
    return res.status(404).json({ error: { message: "Document not found, or it isn't a deletable document." } });
  }
  res.json({ ok: true });
});

// Generic text extraction for files that aren't from Canvas (e.g. a PDF
// opened directly in the Draft & Compile editor via the Open button, or a
// document opened from the Documents tab). Reuses the same extractor
// canvas-routes.js uses for Canvas imports (pdf-parse/mammoth/cheerio under
// the hood), so PDFs and other supported formats behave identically either
// way.
app.post("/api/extract-text", async (req, res) => {
  try {
    const { fileBase64, filename, contentType } = req.body || {};
    if (!fileBase64 || typeof fileBase64 !== "string") {
      return res.status(400).json({ error: "fileBase64 is required." });
    }

    const buffer = Buffer.from(fileBase64, "base64");
    const extracted = await extractText(buffer, contentType || "", filename || "");

    if (extracted && typeof extracted === "object" && extracted.__error) {
      return res.status(422).json({ error: extracted.__error });
    }

    res.json({ text: extracted || "" });
  } catch (err) {
    console.error("Extract-text error:", err);
    res.status(500).json({ error: err.message || "Extraction failed." });
  }
});

// Re-scans documents/ on disk and reports back the refreshed document list —
// used both at startup and by the Documents tab's "Refresh" button, so
// files dropped into a course folder by hand (not via Canvas) show up
// without needing a full Canvas import.
app.post("/api/documents/refresh-local", async (req, res) => {
  try {
    const added = await scanLocalDocuments();
    res.json({
      added,
      documents: await getMergedDocumentSummaries(req.session && req.session.userId)
    });
  } catch (err) {
    console.error("Local document scan failed:", err);
    res.status(500).json({ error: { message: "Couldn't rescan the documents folder." } });
  }
});

// Converts a PDF to .docx via headless LibreOffice, so it can be opened in
// the Draft & Compile editor through the same mammoth.js pipeline used for
// real .docx files — pdf-parse's raw extracted text doesn't reflow cleanly
// into the editor's fixed-height pages (leaves blank pages with just a
// "-- N of M --" artifact), whereas a proper docx conversion does.
app.post("/api/convert-to-docx", async (req, res) => {
  const { fileBase64 } = req.body || {};
  if (!fileBase64 || typeof fileBase64 !== "string") {
    return res.status(400).json({ error: "fileBase64 is required." });
  }

  const workDir = path.join(os.tmpdir(), `lawgpt-convert-${crypto.randomUUID()}`);
  const inputPath = path.join(workDir, "input.pdf");

  try {
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(inputPath, Buffer.from(fileBase64, "base64"));

    await new Promise((resolve, reject) => {
      execFile(
        "soffice",
        ["--headless", "--convert-to", "docx", "--outdir", workDir, inputPath],
        { timeout: 60000 },
        (err) => (err ? reject(err) : resolve())
      );
    });

    const outputPath = path.join(workDir, "input.docx");
    if (!fs.existsSync(outputPath)) {
      throw new Error("LibreOffice didn't produce a .docx output file.");
    }

    const docxBuffer = fs.readFileSync(outputPath);
    res.json({ fileBase64: docxBuffer.toString("base64") });
  } catch (err) {
    console.error("PDF-to-docx conversion failed:", err);
    res.status(500).json({ error: err.message || "Conversion failed." });
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {});
  }
});

// Converts the Draft & Compile editor's HTML into a Word .docx via headless
// LibreOffice -- the "Word (.docx)" option in the editor's Compile-to list.
// The browser has no .docx writer of its own, so Download/Save post the
// compiled HTML here and write the returned bytes to the chosen file.
app.post("/api/convert-html-to-docx", async (req, res) => {
  const { html } = req.body || {};
  if (!html || typeof html !== "string") {
    return res.status(400).json({ error: "html is required." });
  }

  const workDir = path.join(os.tmpdir(), `lawgpt-convert-${crypto.randomUUID()}`);
  const inputPath = path.join(workDir, "input.html");

  try {
    fs.mkdirSync(workDir, { recursive: true });
    fs.writeFileSync(inputPath, html, "utf8");

    await new Promise((resolve, reject) => {
      execFile(
        "soffice",
        ["--headless", "--convert-to", "docx:MS Word 2007 XML", "--outdir", workDir, inputPath],
        { timeout: 60000 },
        (err) => (err ? reject(err) : resolve())
      );
    });

    const outputPath = path.join(workDir, "input.docx");
    if (!fs.existsSync(outputPath)) {
      throw new Error("LibreOffice didn't produce a .docx output file.");
    }

    const docxBuffer = fs.readFileSync(outputPath);
    res.json({ fileBase64: docxBuffer.toString("base64") });
  } catch (err) {
    console.error("HTML-to-docx conversion failed:", err);
    res.status(500).json({ error: err.message || "Conversion failed." });
  } finally {
    fs.rm(workDir, { recursive: true, force: true }, () => {});
  }
});

// Reveals a document's native file in the desktop file manager — the local
// equivalent of double-clicking it in the documents/ folder, for file types
// (like .docx) the browser can't render or launch a native app for the way
// it can open a PDF in a tab. Only ever runs against a path resolved from
// this server's own document store, never a raw client-supplied path, and
// execFile (not exec) keeps the path from ever being shell-interpreted.
app.post("/api/documents/:id/reveal", requireLocalhost, (req, res) => {
  const document = documentStore.getDocument(req.params.id);
  if (!document || !document.filePath) {
    return res.status(404).json({ error: "No native file is stored for this document." });
  }

  const fullPath = path.join(DOCS_ROOT, document.filePath);
  if (!fullPath.startsWith(DOCS_ROOT)) {
    return res.status(400).json({ error: "Invalid file path." });
  }

  execFile("nautilus", ["--select", fullPath], (err) => {
    if (!err) return res.json({ ok: true });

    // Fall back to opening the containing folder if nautilus isn't available.
    execFile("xdg-open", [path.dirname(fullPath)], (fallbackErr) => {
      if (fallbackErr) {
        return res.status(500).json({ error: "Couldn't open a file manager for this document." });
      }
      res.json({ ok: true, fallback: true });
    });
  });
});

// ---- Public read-only lookups (cases/rules/definitions over the internet) ----
// Unlike /api/db/* below, these are meant to be reachable by any user of the
// deployed app, not just from localhost. Each one runs exactly one fixed,
// parameterized query shape against the SELECT-only readonlyPool -- never a
// client-supplied query string -- so there's no SQL injection surface and no
// way to reach any table but the one that endpoint names.
const rateLimit = require("express-rate-limit");
const publicReadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false
});

const PUBLIC_READ_MAX_LIMIT = 50;
const PUBLIC_READ_DEFAULT_LIMIT = 20;

async function queryPublicTable(res, table, searchColumn, req) {
  if (!readonlyPool) {
    return res.status(500).json({
      error: { message: "SUPABASE_READONLY_DB_URL isn't configured -- this endpoint has nothing to query." }
    });
  }

  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || PUBLIC_READ_DEFAULT_LIMIT, 1), PUBLIC_READ_MAX_LIMIT);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const course = typeof req.query.course === "string" ? req.query.course.trim() : "";

  const conditions = [];
  const params = [];
  if (q) {
    params.push(`%${q}%`);
    conditions.push(`"${searchColumn}" ILIKE $${params.length}`);
  }
  if (course) {
    params.push(course);
    conditions.push(`"course" = $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";

  params.push(limit, offset);
  // Quoted identifiers -- table/searchColumn are always this file's own
  // hardcoded literals (see the three route registrations below), never
  // client input, but "case" (the cases table's PK/search column) is a
  // reserved SQL keyword and breaks unquoted in ORDER BY.
  const sql = `SELECT * FROM "${table}" ${where} ORDER BY "${searchColumn}" LIMIT $${params.length - 1} OFFSET $${params.length}`;

  try {
    const result = await readonlyPool.query(sql, params);
    res.json({ rows: result.rows });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
}

// Quiz tab: the study guide for one subject (civpro | contracts | torts),
// split into sections the page samples from -- see quiz-corpus.js.
app.get("/api/quiz/corpus", publicReadLimiter, (req, res) => {
  const subject = String(req.query.subject || "");
  try {
    const sections = quizCorpus.getCorpus(subject);
    if (!sections) return res.status(400).json({ error: { message: "Unknown subject." } });
    res.json({ subject, name: quizCorpus.SUBJECTS[subject].name, sections });
  } catch (err) {
    console.error("quiz corpus:", err);
    res.status(500).json({ error: { message: "Couldn't load that study guide." } });
  }
});

// Quiz tab, "Name that case" mode: every brief for one class from the cases
// table, captions cleaned (see cleanCaseName in quiz-corpus.js). Not paged
// like /api/cases -- the page samples from the whole list (~100 rows max).
const QUIZ_CASE_COURSES = { civpro: "Civil Procedure", contracts: "Contracts", torts: "Torts" };
app.get("/api/quiz/cases", publicReadLimiter, async (req, res) => {
  const course = QUIZ_CASE_COURSES[String(req.query.subject || "")];
  if (!course) return res.status(400).json({ error: { message: "Unknown subject." } });
  if (!readonlyPool) return res.status(500).json({ error: { message: "SUPABASE_READONLY_DB_URL isn't configured." } });
  try {
    const result = await readonlyPool.query(
      `SELECT "case", facts, procedural_posture, issue, holding, rule, takeaway FROM cases WHERE course = $1 ORDER BY "case"`, [course]);
    const cases = result.rows.map(r => {
      const { name, aka } = quizCorpus.cleanCaseName(r.case);
      return { id: r.case, name, aka, facts: r.facts || "", posture: r.procedural_posture || "", issue: r.issue || "",
        holding: r.holding || "", rule: r.rule || "", takeaway: r.takeaway || "" };
    });
    res.json({ subject: req.query.subject, course, cases });
  } catch (err) {
    console.error("quiz cases:", err);
    res.status(500).json({ error: { message: "Couldn't load the case briefs." } });
  }
});

app.get("/api/cases", publicReadLimiter, (req, res) => queryPublicTable(res, "cases", "case", req));
app.get("/api/rules", publicReadLimiter, (req, res) => queryPublicTable(res, "rules", "rule_name", req));
app.get("/api/definitions", publicReadLimiter, (req, res) => queryPublicTable(res, "definitions", "term", req));

// Public SQL editor (the Database tab's "Run Query" box, for non-localhost
// visitors -- see runDbQuery()'s fallback in lawgpt.html). Unlike
// /api/db/query below, this always uses readonlyPool (never the
// SUPABASE_SECRET_KEY admin path, regardless of what's configured) and
// isn't scoped to any particular table -- whatever readonly_user can
// SELECT, this can query. Two things stand between that and abuse:
// SELECT-only is enforced below as defense in depth on top of the DB
// role's own write restriction, and readonlyPool's statement_timeout above
// caps how long any one query can run. A tighter rate limit than the
// narrow /api/cases-style endpoints reflects that this is more powerful.
const publicQueryLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false
});

const PUBLIC_QUERY_MAX_ROWS = 500;

// Rejects anything but a single SELECT (a leading WITH ... SELECT CTE is
// fine too). This is a simple textual heuristic, not a SQL parser -- it
// exists as a second layer alongside the read-only DB role, not as the
// only thing preventing writes.
function isSelectOnlyQuery(query) {
  const trimmed = query.trim().replace(/;+\s*$/, "");
  if (!/^(select|with)\b/i.test(trimmed)) return false;
  if (trimmed.includes(";")) return false;
  return true;
}

app.post("/api/public-query", publicQueryLimiter, async (req, res) => {
  if (!readonlyPool) {
    return res.status(500).json({
      error: { message: "SUPABASE_READONLY_DB_URL isn't configured -- there's no read-only connection for this endpoint to use." }
    });
  }

  const query = req.body && req.body.query;
  if (!query || !String(query).trim()) {
    return res.status(400).json({ error: { message: "No SQL query provided." } });
  }
  if (!isSelectOnlyQuery(String(query))) {
    return res.status(400).json({ error: { message: "Only a single SELECT (or WITH ... SELECT) statement is allowed here." } });
  }

  // Pool's constructor-level statement_timeout isn't reliably honored
  // through Supabase's connection pooler -- a 10s pg_sleep() ran to
  // completion in testing despite that setting. Grabbing a dedicated
  // client and issuing SET statement_timeout immediately before the query,
  // on that exact connection, actually enforces it.
  let client;
  let queryError = null;
  try {
    client = await readonlyPool.connect();
    await client.query("SET statement_timeout = 5000");
    const result = await client.query(query);
    const rows = Array.isArray(result.rows) ? result.rows : [];
    const truncated = rows.length > PUBLIC_QUERY_MAX_ROWS;
    res.json({ rows: truncated ? rows.slice(0, PUBLIC_QUERY_MAX_ROWS) : rows, truncated });
  } catch (err) {
    queryError = err;
    res.status(400).json({ error: { message: err.message } });
  } finally {
    // Pass the error through so the pool discards this connection instead
    // of recycling one that may be left in a bad state (e.g. after a
    // statement-timeout cancellation) for the next request.
    if (client) client.release(queryError);
  }
});

// ---- Generic table access (Notes tab's row editor + the Database tab) ----
// Admin tooling only -- gated behind requireDbAdmin (a
// signed-in account with role='admin') since it can read/write/delete any
// table in the schema and, via /api/db/query, run arbitrary SQL. Not
// limited to `cases` -- any table in the public schema, introspected live
// from Supabase (see fetchSupabaseTables below) rather than hardcoded.
function requireSupabaseConfigured(req, res, next) {
  if (!SUPABASE_URL || !SUPABASE_SECRET_KEY) {
    return res.status(500).json({
      error: { message: "Supabase isn't configured. Set SUPABASE_URL and SUPABASE_SECRET_KEY in app/.env and restart the proxy." }
    });
  }
  next();
}

// The only tables this generic row editor (Notes tab + Database tab) will
// ever show or touch, for anyone -- admin included. `users`/`user_state`/
// `session` live in the same Supabase project now (see
// ~/Documents/setup-user-accounts.sql) and would otherwise show up here
// too via PostgREST's introspection below, which is exactly the kind of
// thing (raw password hashes, session tokens) this editor has no business
// exposing. Direct SQL via /api/db/query (still admin-only,
// unrestricted) is the escape hatch for genuinely needing those.
const BROWSABLE_TABLES = new Set(["cases", "rules", "definitions"]);

// PostgREST self-describes every table/view it exposes via an OpenAPI
// document at the API root -- this is how the proxy learns what tables
// exist and their columns without needing raw SQL access to
// information_schema (which isn't exposed through the REST API at all).
// A column's "description" carries a "<pk/>" marker when it's part of the
// primary key, which is how upsert/update/delete-by-key below decide what
// identifies a row.
async function fetchSupabaseTables() {
  const res = await fetch(`${SUPABASE_URL}/rest/v1/`, {
    headers: {
      apikey: SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${SUPABASE_SECRET_KEY}`
    }
  });
  const text = await res.text();
  let spec;
  try { spec = text ? JSON.parse(text) : {}; } catch (e) { throw new Error("Couldn't parse the Supabase schema document."); }
  if (!res.ok) throw new Error((spec && spec.message) || `Supabase schema request failed (${res.status}).`);

  const defs = (spec && spec.definitions) || {};
  return Object.entries(defs)
    .filter(([name]) => BROWSABLE_TABLES.has(name))
    .map(([name, def]) => {
      const properties = (def && def.properties) || {};
      const columns = Object.entries(properties).map(([colName, col]) => ({
        name: colName,
        type: (col && col.type) || "string",
        format: (col && col.format) || "",
        isPrimaryKey: Boolean(col && typeof col.description === "string" && col.description.includes("<pk/>"))
      }));
      return { name, columns, primaryKey: columns.filter(c => c.isPrimaryKey).map(c => c.name) };
    });
}

async function getTableInfo(tableName) {
  const tables = await fetchSupabaseTables();
  return tables.find(t => t.name === tableName) || null;
}

// Keeps outgoing rows limited to that table's actual known columns, so a
// stray extra key from the client can't reach Supabase unexpectedly.
function pickFieldsForTable(body, table) {
  const known = new Set(table.columns.map(c => c.name));
  const out = {};
  for (const key of Object.keys(body || {})) {
    if (known.has(key)) out[key] = body[key];
  }
  return out;
}

// Read-only, and only ever for BROWSABLE_TABLES (enforced inside
// fetchSupabaseTables/getTableInfo above) -- open to anyone, not just
// admins, same as /api/cases etc. Rate limited since it's now public.
app.get("/api/db/tables", publicReadLimiter, requireSupabaseConfigured, async (req, res) => {
  try {
    res.json(await fetchSupabaseTables());
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.get("/api/db/:table", publicReadLimiter, requireSupabaseConfigured, async (req, res) => {
  try {
    const table = await getTableInfo(req.params.table);
    if (!table) return res.status(404).json({ error: { message: "Unknown table." } });
    const result = await supabaseRequest(`${req.params.table}?select=*`);
    if (!result.ok) return res.status(result.status).json({ error: result.data });
    res.json(result.data);
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.get("/api/db/:table/:pkValue", publicReadLimiter, requireSupabaseConfigured, async (req, res) => {
  try {
    const table = await getTableInfo(req.params.table);
    if (!table) return res.status(404).json({ error: { message: "Unknown table." } });
    if (table.primaryKey.length !== 1) {
      return res.status(400).json({ error: { message: "This table has no single-column primary key to look up a row by." } });
    }
    const pk = table.primaryKey[0];
    const result = await supabaseRequest(`${req.params.table}?${pk}=eq.${encodeURIComponent(req.params.pkValue)}&select=*`);
    if (!result.ok) return res.status(result.status).json({ error: result.data });
    const row = Array.isArray(result.data) ? result.data[0] : null;
    if (!row) return res.status(404).json({ error: { message: "No row with that key." } });
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

// ---- Database tab: raw SQL passthrough ----
// Two mutually exclusive backends, chosen per-server by whichever env var
// is set in that machine's own .env (never both at once in practice):
//
//   SUPABASE_SECRET_KEY        -- admin path (this proxy's original owner).
//     PostgREST has no built-in "run arbitrary SQL" endpoint, so this calls
//     a Postgres function (exec_sql) created once via the Supabase SQL
//     editor. That function runs with the secret key's full privileges --
//     SELECT, INSERT, DELETE, DROP, anything.
//
//   SUPABASE_READONLY_DB_URL   -- collaborator path. Connects straight to
//     Postgres as a role that only has SELECT granted, so writes fail at
//     the database level no matter what the query text says.
//
// Registered BEFORE the generic "/api/db/:table" POST route below --
// Express matches routes in registration order, so "query" would otherwise
// get swallowed by ":table" and misread as a (nonexistent) table name.
app.post("/api/db/query", requireDbAdmin, (req, res, next) => {
  if (SUPABASE_SECRET_KEY || readonlyPool) return next();
  requireSupabaseConfigured(req, res, next);
}, async (req, res) => {
  try {
    const query = req.body && req.body.query;
    if (!query || !String(query).trim()) {
      return res.status(400).json({ error: { message: "No SQL query provided." } });
    }

    if (!SUPABASE_SECRET_KEY && readonlyPool) {
      const result = await readonlyPool.query(query);
      return res.json({ rows: Array.isArray(result.rows) ? result.rows : [] });
    }

    const result = await supabaseRequest("rpc/exec_sql", {
      method: "POST",
      body: JSON.stringify({ query })
    });
    if (!result.ok) return res.status(result.status).json({ error: result.data });
    res.json(result.data);
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

// Upserts by primary key when the table has exactly one (there's no unique
// constraint beyond the PK itself to lean on a DB-level upsert for), so a
// "new" save that happens to reuse an existing key updates that row instead
// of erroring or creating a duplicate. Tables with no (or a composite)
// primary key just get a plain insert -- there's nothing reliable to key an
// update off of.
app.post("/api/db/:table", requireDbAdmin, requireSupabaseConfigured, async (req, res) => {
  try {
    const table = await getTableInfo(req.params.table);
    if (!table) return res.status(404).json({ error: { message: "Unknown table." } });
    const fields = pickFieldsForTable(req.body, table);

    if (table.primaryKey.length === 1) {
      const pk = table.primaryKey[0];
      const pkValue = fields[pk] && String(fields[pk]).trim();
      if (!pkValue) {
        return res.status(400).json({ error: { message: `The "${pk}" field is required.` } });
      }
      const existing = await supabaseRequest(`${req.params.table}?${pk}=eq.${encodeURIComponent(pkValue)}&select=${pk}`);
      if (existing.ok && Array.isArray(existing.data) && existing.data.length) {
        const result = await supabaseRequest(`${req.params.table}?${pk}=eq.${encodeURIComponent(pkValue)}`, {
          method: "PATCH",
          headers: { Prefer: "return=representation" },
          body: JSON.stringify(fields)
        });
        if (!result.ok) return res.status(result.status).json({ error: result.data });
        return res.json(Array.isArray(result.data) ? result.data[0] : result.data);
      }
    }

    const result = await supabaseRequest(req.params.table, {
      method: "POST",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(fields)
    });
    if (!result.ok) return res.status(result.status).json({ error: result.data });
    res.json(Array.isArray(result.data) ? result.data[0] : result.data);
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.patch("/api/db/:table/:pkValue", requireDbAdmin, requireSupabaseConfigured, async (req, res) => {
  try {
    const table = await getTableInfo(req.params.table);
    if (!table) return res.status(404).json({ error: { message: "Unknown table." } });
    if (table.primaryKey.length !== 1) {
      return res.status(400).json({ error: { message: "This table has no single-column primary key to update a row by." } });
    }
    const pk = table.primaryKey[0];
    const result = await supabaseRequest(`${req.params.table}?${pk}=eq.${encodeURIComponent(req.params.pkValue)}`, {
      method: "PATCH",
      headers: { Prefer: "return=representation" },
      body: JSON.stringify(pickFieldsForTable(req.body, table))
    });
    if (!result.ok) return res.status(result.status).json({ error: result.data });
    const row = Array.isArray(result.data) ? result.data[0] : result.data;
    if (!row) return res.status(404).json({ error: { message: "No row with that key." } });
    res.json(row);
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.delete("/api/db/:table/:pkValue", requireDbAdmin, requireSupabaseConfigured, async (req, res) => {
  try {
    const table = await getTableInfo(req.params.table);
    if (!table) return res.status(404).json({ error: { message: "Unknown table." } });
    if (table.primaryKey.length !== 1) {
      return res.status(400).json({ error: { message: "This table has no single-column primary key to delete a row by." } });
    }
    const pk = table.primaryKey[0];
    const result = await supabaseRequest(`${req.params.table}?${pk}=eq.${encodeURIComponent(req.params.pkValue)}`, {
      method: "DELETE",
      headers: { Prefer: "return=minimal" }
    });
    if (!result.ok) return res.status(result.status).json({ error: result.data });
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: { message: err.message } });
  }
});

app.listen(PORT, () => {
  scanLocalDocuments()
    .then(added => console.log(`Indexed ${added} local document(s) from documents/.`))
    .catch(err => console.error("Initial local document scan failed:", err));
  console.log(`Proxy listening on http://localhost:${PORT}`);
});