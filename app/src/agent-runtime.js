// agent-runtime.js
//
// Runs the Claude Code CLI headlessly for the Agent tab's "Send to agent"
// feature -- a plain background child process, no GUI terminal, so it works
// the same whether the server is on a desktop machine or a headless box like
// EC2 (see email-routes.js's comment history for why the old
// open-a-visible-terminal design couldn't work there at all).
//
// Uses --output-format stream-json (newline-delimited JSON, one event per
// line) instead of plain text so the Agent tab's "terminal" panel can show
// what an interactive session actually looks like -- the assistant's
// running commentary, which tools it invokes and with what input, and each
// tool's result -- rather than just the CLI's final answer, which is all
// plain -p text output would give us. The final "result" event's text is
// kept separately (entry.result) since that's the actual deliverable the
// Agent tab's compiled-markdown Output panel renders, distinct from the
// terminal-style transcript.
//
// Both are buffered in-memory per run while it's in flight (liveRuns) so the
// Agent tab's poll is answered from memory without touching Supabase at
// all, then flushed to agent-store.js on a short debounce while running and
// always once more on completion -- so a run survives a server restart and
// shows up again next time the account signs in. Each flush is a write-only
// UPDATE of that run's own row (see agent-store.js), never a read.

const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const agentStore = require("./agent-store");
const { streamJsonUserMessage } = require("./pdf-documents");
const ragBridge = require("./rag-bridge");

const liveRuns = new Map(); // runId -> { userId, title, output, result, turns, status, child }
const flushTimers = new Map();
const FLUSH_INTERVAL_MS = 1500;
const MAX_TOOL_RESULT_CHARS = 4000;

function scheduleFlush(userId, runId){
  if (flushTimers.has(runId)) return;
  flushTimers.set(runId, setTimeout(async () => {
    flushTimers.delete(runId);
    const entry = liveRuns.get(runId);
    if (!entry) return;
    await agentStore.updateRun(userId, runId, { output: entry.output, result: entry.result, turns: entry.turns, status: entry.status });
  }, FLUSH_INTERVAL_MS));
}

// Best-effort summary of a tool call's input for the terminal transcript --
// Bash's "command" and Write/Edit/Read's "file_path" are what's actually
// worth showing at a glance; anything else falls back to compact JSON,
// capped so one odd tool call with a huge input can't flood the log.
function formatToolInput(input){
  if (!input || typeof input !== "object") return "";
  if (typeof input.command === "string") return " " + input.command;
  if (typeof input.file_path === "string") return " " + input.file_path;
  try {
    const json = JSON.stringify(input);
    return json.length > 200 ? " " + json.slice(0, 200) + "…" : " " + json;
  } catch (err) {
    return "";
  }
}

function toolResultText(content){
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.filter(b => b && b.type === "text" && typeof b.text === "string").map(b => b.text).join("\n");
  }
  return "";
}

function indentBlock(text){
  const truncated = text.length > MAX_TOOL_RESULT_CHARS
    ? text.slice(0, MAX_TOOL_RESULT_CHARS) + "\n…[truncated]"
    : text;
  return truncated.split("\n").map(line => "  " + line).join("\n");
}

// Per-turn structured transcript for the Agent tab's unified terminal view:
// each turn gets a `steps` list of {type:"text", text} commentary and
// {type:"tool", id, name, input, output} calls, so the tab can show the
// commands live while a turn runs and fold them away once its reply lands.
// entry.output (the flat transcript) is still kept alongside for older runs
// and for stderr/diagnostics, which don't belong to any one step.
function lastTurn(entry){
  return entry.turns && entry.turns.length ? entry.turns[entry.turns.length - 1] : null;
}

function addTextStep(turn, text){
  if (!turn || !text) return;
  if (!Array.isArray(turn.steps)) turn.steps = [];
  const prev = turn.steps[turn.steps.length - 1];
  if (prev && prev.type === "text") prev.text += text;
  else turn.steps.push({ type: "text", text });
}

function addToolStep(turn, block){
  if (!turn) return;
  if (!Array.isArray(turn.steps)) turn.steps = [];
  turn.steps.push({ type: "tool", id: block.id || null, name: block.name || "tool", input: formatToolInput(block.input).trim(), output: "" });
}

function addToolResult(turn, block, text){
  if (!turn || !Array.isArray(turn.steps)) return;
  const step = turn.steps.find(s => s.type === "tool" && s.id && s.id === block.tool_use_id);
  if (!step) return;
  step.output = text.length > MAX_TOOL_RESULT_CHARS ? text.slice(0, MAX_TOOL_RESULT_CHARS) + "\n…[truncated]" : text;
  if (block.is_error) step.error = true;
}

// Turns one parsed stream-json event into terminal-transcript text appended
// to entry.output (and a step on the current turn), and captures the final
// deliverable into entry.result -- see the module comment above for why
// those are tracked separately. Silent no-op for event types with nothing
// worth showing (e.g. the initial "system"/"init" event).
function handleStreamEvent(entry, evt){
  if (!evt || typeof evt !== "object") return;
  const turn = lastTurn(entry);

  if (evt.type === "assistant" && evt.message && Array.isArray(evt.message.content)) {
    for (const block of evt.message.content) {
      if (!block) continue;
      if (block.type === "text" && block.text) {
        entry.output += block.text;
        addTextStep(turn, block.text);
      } else if (block.type === "tool_use") {
        entry.output += `\n\n$ ${block.name || "tool"}${formatToolInput(block.input)}\n`;
        addToolStep(turn, block);
      }
    }
  } else if (evt.type === "user" && evt.message && Array.isArray(evt.message.content)) {
    for (const block of evt.message.content) {
      if (block && block.type === "tool_result") {
        const text = toolResultText(block.content);
        if (text) entry.output += indentBlock(text) + "\n";
        addToolResult(turn, block, text);
      }
    }
  } else if (evt.type === "result") {
    entry.result = typeof evt.result === "string" ? evt.result : (entry.result || "");
    // The newest turn is the one this process is answering (see startRun/
    // continueRun) -- its reply is what the Agent tab's chat history shows.
    if (turn) turn.result = entry.result;
    // If nothing rendered as running commentary (e.g. the agent answered in
    // one shot with no tool calls), fall back to showing the final result
    // in the terminal panel too rather than leaving it blank.
    if (!entry.output.trim() && entry.result) entry.output = entry.result;
  }
}

// Finds the on-disk transcript for a Claude Code session id that this app
// never itself tracked as an agent run -- e.g. one calendar-extract.js or
// the Notes tab's /api/chat spawned with its own --session-id, outside
// agent-runtime.js entirely (see those callers' own comments on why: each
// is a one-shot `claude -p` call, not a long-lived Agent-tab-style run).
// Those still write a normal, real session transcript to disk -- Claude
// Code itself does that regardless of who spawned it -- just under
// ~/.claude/projects/<encoded-cwd>/<session-id>.jsonl, keyed by whatever cwd
// that particular spawn() call used. Rather than assume any one cwd (this
// app spawns Claude from more than one: see REPO_ROOT in agent-routes.js vs
// the server process's own cwd in calendar-extract.js), this just checks
// every project directory for a file with this session's name.
function findSessionTranscriptPath(sessionId){
  const projectsDir = path.join(os.homedir(), ".claude", "projects");
  let dirs;
  try { dirs = fs.readdirSync(projectsDir); } catch (err) { return null; }
  for (const dir of dirs) {
    const candidate = path.join(projectsDir, dir, `${sessionId}.jsonl`);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// A project directory's name is just its real absolute path with every "/"
// swapped for "-" (see findSessionTranscriptPath) -- reversing that swap
// recovers the cwd a session was originally spawned from, which a follow-up
// `claude --resume` needs to pass as its own cwd (sessions are scoped per
// project directory; resuming from the wrong one fails to find it). Falls
// back to null (letting the caller default to REPO_ROOT) if the reversed
// path doesn't actually exist, rather than trusting a guess blindly.
function cwdFromProjectDirName(dirName){
  const guess = dirName.replace(/-/g, "/");
  try { return fs.statSync(guess).isDirectory() ? guess : null; } catch (err) { return null; }
}

// Reads a session transcript file (JSON Lines, one persisted message per
// line -- the same shape stream-json events have, since both come from the
// same underlying Agent SDK) and reduces it to the same {output, result}
// shape handleStreamEvent builds live, so an adopted session renders in the
// Agent tab's terminal/output panels exactly like a run this app started
// itself. Returns null if no transcript for this session id exists on disk
// at all (a session id that was never real, or whose transcript has since
// been pruned).
async function loadExternalSession(sessionId){
  const transcriptPath = findSessionTranscriptPath(sessionId);
  if (!transcriptPath) return null;

  const raw = fs.readFileSync(transcriptPath, "utf8");
  let output = "", result = "", title = null;
  // One {prompt, result} per typed user message, result being the last
  // assistant text before the next one -- same shape startRun/continueRun
  // record live, so the Agent tab's chat history works for these too.
  const turns = [];

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let evt;
    try { evt = JSON.parse(line); } catch (err) { continue; }
    if (!evt || typeof evt !== "object") continue;

    if (evt.type === "ai-title" && evt.aiTitle && !title) {
      title = evt.aiTitle;
    } else if (evt.type === "user" && evt.message) {
      const content = evt.message.content;
      if (typeof content === "string") {
        output += `> ${content}\n\n`;
        turns.push({ prompt: content, result: "", steps: [] });
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (block && block.type === "tool_result") {
            const text = toolResultText(block.content);
            if (text) output += indentBlock(text) + "\n";
            addToolResult(turns[turns.length - 1], block, text);
          }
        }
      }
    } else if (evt.type === "assistant" && evt.message && Array.isArray(evt.message.content)) {
      let msgText = "";
      const turn = turns[turns.length - 1];
      for (const block of evt.message.content) {
        if (!block) continue;
        if (block.type === "text" && block.text) {
          output += block.text;
          msgText += block.text;
          addTextStep(turn, block.text);
        } else if (block.type === "tool_use") {
          output += `\n\n$ ${block.name || "tool"}${formatToolInput(block.input)}\n`;
          addToolStep(turn, block);
        }
      }
      if (msgText.trim()) {
        result = msgText;
        if (turns.length) turns[turns.length - 1].result = msgText;
      }
    }
  }

  return {
    output,
    result,
    turns,
    title,
    cwd: cwdFromProjectDirName(path.basename(path.dirname(transcriptPath)))
  };
}

// Shared by startRun and continueRun below -- everything from spawning the
// child process through wiring up its stdout/stderr/close handlers is
// identical between "start a brand-new session" and "resume an existing one
// with a follow-up message"; only the CLI args differ (--session-id vs
// --resume), and the caller has already set up `entry` (fresh for a new run,
// seeded with the prior transcript for a follow-up) and registered it in
// liveRuns.
//
// The prompt goes in over stdin rather than as a -p argument: prompts from
// the Complete buttons inline whole attached documents, and Linux rejects any
// single argv string over 128KB (E2BIG) -- stdin has no such cap. Writing it
// and ending the stream right away also means the CLI never sits waiting to
// see whether more piped input is coming.
function spawnClaude(entry, userId, runId, args, cwd, prompt){
  let child;
  try {
    child = spawn("claude", args, {
      cwd,
      env: process.env,
      stdio: ["pipe", "pipe", "pipe"]
    });
    child.stdin.on("error", () => { /* surfaces via the close handler */ });
    child.stdin.end(prompt);
  } catch (err) {
    entry.status = "error";
    entry.output += `Failed to start Claude Code: ${err.message}`;
    agentStore.updateRun(userId, runId, { status: "error", output: entry.output, result: entry.result, turns: entry.turns });
    liveRuns.delete(runId);
    return;
  }
  entry.child = child;

  // stream-json is newline-delimited -- a chunk boundary can land mid-line,
  // so only complete lines (up to the last "\n") are parsed; the remainder
  // stays buffered until the next chunk (or process exit) completes it.
  let stdoutBuffer = "";
  child.stdout.on("data", (chunk) => {
    stdoutBuffer += chunk.toString();
    let newlineIndex;
    while ((newlineIndex = stdoutBuffer.indexOf("\n")) !== -1) {
      const line = stdoutBuffer.slice(0, newlineIndex);
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      if (!line.trim()) continue;
      try {
        handleStreamEvent(entry, JSON.parse(line));
      } catch (err) {
        // Not valid JSON -- show it verbatim rather than silently dropping
        // it, in case it's a diagnostic line the CLI printed outside the
        // stream-json protocol.
        entry.output += line + "\n";
      }
    }
    scheduleFlush(userId, runId);
  });

  child.stderr.on("data", (chunk) => {
    entry.output += chunk.toString();
    scheduleFlush(userId, runId);
  });

  // Fires when the "claude" binary itself can't be found/executed (e.g. not
  // installed, or not on this process's PATH) -- distinct from "close",
  // which fires after the process actually ran.
  child.on("error", (err) => {
    entry.status = "error";
    entry.output += `\n[failed to start: ${err.message}]`;
    agentStore.updateRun(userId, runId, { status: "error", output: entry.output, result: entry.result, turns: entry.turns });
    liveRuns.delete(runId);
  });

  child.on("close", (code) => {
    if (stdoutBuffer.trim()) {
      try {
        handleStreamEvent(entry, JSON.parse(stdoutBuffer));
      } catch (err) {
        entry.output += stdoutBuffer;
      }
    }
    entry.status = code === 0 ? "done" : "error";
    agentStore.updateRun(userId, runId, { status: entry.status, output: entry.output, result: entry.result, turns: entry.turns });
    liveRuns.delete(runId);
  });
}

// -p (print mode) is what makes this non-interactive: one turn, then exit --
// no TTY or approval prompts to hang on. --permission-mode auto lets it
// proceed through routine tool calls on its own since nobody's watching a
// terminal to approve them here.
//
// --session-id runId reuses the Agent tab's own run id (already a UUID) as
// the Claude Code session id, instead of letting the CLI generate a random
// one -- that's what makes a run findable afterward from an SSH session:
// `cd` into the repo (sessions are scoped per project directory) and run
// `claude --resume <runId>` to open that exact conversation, or just
// `claude --resume` for the interactive picker, which will list it among
// recent sessions since it's a real persisted session like any other.
// `title` is kept on the live entry so GET /runs/:id can answer a poll
// entirely from memory.
//
// pdfFiles ({ name, buffer }[], optional) are attached documents sent as the
// actual PDF -- the Complete buttons pass these for attached documents that
// aren't on disk where the agent could Read them itself (e.g. an emailed
// Lease.pdf kept only in user_documents), and so scanned PDFs with no
// extractable text can still be read. A file can't ride along in a plain-text
// stdin prompt, so with any PDFs the input switches to stream-json (one
// structured user message), whose output side this already uses.
function startRun(userId, runId, prompt, cwd, title, pdfFiles = [], { restricted = true } = {}){
  const entry = { userId, title: title || "Agent run", output: "", result: "", turns: [{ prompt, result: "", steps: [] }], status: "running", child: null };
  liveRuns.set(runId, entry);
  const usePdfInput = pdfFiles.length > 0;
  const fullPrompt = prompt + (restricted ? RESTRICTED_PROMPT_NOTE : ADMIN_PROMPT_NOTE);
  spawnClaude(entry, userId, runId, [
    "-p",
    ...(usePdfInput ? ["--input-format", "stream-json"] : []),
    ...permissionArgs(restricted, userId),
    "--output-format", "stream-json",
    "--verbose",
    "--session-id", runId
  ], cwd, usePdfInput ? streamJsonUserMessage(fullPrompt, pdfFiles) : fullPrompt);
}

// Non-admin accounts get a read-only agent: it runs from the repo root (so
// repo-relative paths like documents/<course>/x.pdf in prompts still work,
// and `claude --resume` scoping is unchanged), but can only read
// documents/ and notes/ and answer in its response text. dontAsk denies
// anything not on the allow list without prompting (nothing could answer a
// prompt in -p anyway). WebFetch is blocked specifically because a request
// to localhost:3000 passes server.js's isLocalhostRequest, which would hand
// it the admin-only /api/db/* routes. The deny rules keep Glob/Grep (which
// honor Read rules) from surfacing app source or secrets like app/.env, and
// --strict-mcp-config keeps the server account's own MCP servers out.
// Admins (restricted: false) keep the original --permission-mode auto.
// Defaults to restricted so a caller that forgets to pass it fails closed.
const RESTRICTED_SETTINGS = JSON.stringify({
  // No claude.ai connectors (Claude Docs, Microsoft 365, ...): browser users
  // don't have the server owner's claude.ai account, and nothing they
  // generate may be saved there -- answers live only in the run's output.
  disableClaudeAiConnectors: true,
  permissions: {
    // Claude Code reads files inside its cwd without asking, so everything
    // in the repo outside documents/ and notes/ has to be denied explicitly.
    // Root-level files are matched by extension: a bare "./*" also matches
    // the documents/ and notes/ directories themselves and blocks them too.
    // A new top-level file or folder with some other name needs adding here.
    deny: [
      "Read(./*.md)", "Read(./*.html)", "Read(./*.json)", "Read(./.gitignore)", "Read(./html_documentation)",
      "Read(./app/**)", "Read(./.git/**)", "Read(./.claude/**)",
      "Read(**/.env*)"
    ]
  }
});

// Every run gets the lawgpt-email MCP server (email-mcp-server.js), pinned
// to the signed-in user's id through its environment -- the only way the
// agent reads email. The tools take no user id, so a run can only ever see
// its own user's rows in email_messages. It also gets lawgpt-corpus
// (rag-mcp-server.js), whose search_corpus tool searches the course
// materials by meaning (including inside PDF/Word/PowerPoint files, which
// Grep can't read). --strict-mcp-config (both modes) keeps every other MCP
// server out, including the server account's own claude.ai connectors such
// as Microsoft 365.
const EMAIL_MCP_SERVER = path.join(__dirname, "email-mcp-server.js");
const MCP_TOOLS = ["mcp__lawgpt_email__search_emails", "mcp__lawgpt_email__read_email", "mcp__lawgpt_corpus__search_corpus"];

function emailMcpArgs(userId){
  const config = {
    mcpServers: {
      lawgpt_email: {
        type: "stdio",
        command: process.execPath,
        args: [EMAIL_MCP_SERVER],
        env: { LAWGPT_EMAIL_USER_ID: String(userId || "") }
      },
      lawgpt_corpus: ragBridge.mcpServerConfig(userId)
    }
  };
  return ["--mcp-config", JSON.stringify(config), "--strict-mcp-config"];
}

// Admin runs: full tools, but still no claude.ai connectors, and no writes
// to documents/ (the course materials) -- admins save their own output to
// notes/ instead. The deny covers Write/Edit/NotebookEdit; Bash is not
// sandboxed, so this relies on the agent following ADMIN_PROMPT_NOTE there.
const REPO_DOCUMENTS = path.join(__dirname, "..", "..", "documents");
const ADMIN_SETTINGS = JSON.stringify({
  disableClaudeAiConnectors: true,
  permissions: { deny: [`Edit(/${REPO_DOCUMENTS}/**)`] }
});

// No run, admin or not, gets skills: the server account's skills (including
// ones synced from its claude.ai account) are personal and aren't part of
// LawGPT. --disable-slash-commands also stops a prompt from invoking one as
// "/name", which denying the Skill tool alone wouldn't.
const NO_SKILLS_ARGS = ["--disable-slash-commands"];

// Glob and Grep have no rules of their own: the Read rules govern them. So
// they must NOT be listed bare in --allowedTools -- that pre-approves them on
// every path the server account can read. With only these Read rules under
// dontAsk, all three are limited to documents/ and notes/.
const COURSE_READ_RULES = ["Read(./documents/**)", "Read(./notes/**)"];

function permissionArgs(restricted, userId){
  if (!restricted) return [...NO_SKILLS_ARGS, "--permission-mode", "auto", "--allowedTools", ...MCP_TOOLS, "--disallowedTools", "Skill", "--settings", ADMIN_SETTINGS, ...emailMcpArgs(userId)];
  return [
    ...NO_SKILLS_ARGS,
    "--permission-mode", "dontAsk",
    "--allowedTools", ...COURSE_READ_RULES, "WebSearch", ...MCP_TOOLS,
    "--disallowedTools", "Skill", "Bash", "Edit", "Write", "NotebookEdit", "WebFetch", "Agent",
    "--settings", RESTRICTED_SETTINGS,
    ...emailMcpArgs(userId)
  ];
}

const ADMIN_PROMPT_NOTE =
  "\n\n---\n\nDo not save anything to claude.ai. You may save files only under notes/; never create or " +
  "modify anything under documents/. Otherwise put your output in your response.";

const RESTRICTED_PROMPT_NOTE =
  "\n\n---\n\nYou can only read files under documents/ and notes/, search the course materials by meaning with " +
  "the search_corpus tool (it also searches inside PDF, Word and PowerPoint files, which Grep can't, and the user's own uploaded documents and saved notes; prefer it for " +
  "questions about course content when you don't know which file covers it, then Read the source file for the full text), " +
  "and read the user's own synced email through the search_emails and read_email tools. You cannot edit, create or save files or documents anywhere " +
  "(including claude.ai), run commands, or fetch URLs -- put your whole answer in your response.";

// Sends a follow-up message into an already-finished run's own Claude Code
// session, so the Agent tab's chatbox can keep a conversation going instead
// of every message starting a brand-new, context-less session. --resume
// runId picks the exact conversation back up (same session id --session-id
// gave it originally); the transcript in agent-store.js is seeded with the
// prior run's own output/result first so the terminal panel shows one
// continuous conversation rather than resetting to blank on every message.
// Callers (agent-routes.js) are responsible for checking the run isn't
// already live before calling this -- two overlapping `claude --resume`
// invocations against the same session would race each other.
async function continueRun(userId, runId, followupPrompt, cwd, { restricted = true } = {}){
  const stored = await agentStore.getRun(userId, runId);
  const priorOutput = (stored && stored.output) || "";
  // Runs saved before turns existed only have their first prompt/result --
  // seed the history from those so the earlier exchange isn't lost.
  const priorTurns = (stored && Array.isArray(stored.turns) && stored.turns.length)
    ? stored.turns
    : (stored && (stored.prompt || stored.result) ? [{ prompt: stored.prompt || "", result: stored.result || "" }] : []);
  const entry = {
    userId,
    title: (stored && stored.title) || "Agent run",
    output: priorOutput + (priorOutput ? "\n\n" : "") + `> ${followupPrompt}\n`,
    result: (stored && stored.result) || "",
    turns: priorTurns.concat([{ prompt: followupPrompt, result: "", steps: [] }]),
    status: "running",
    child: null
  };
  liveRuns.set(runId, entry);
  spawnClaude(entry, userId, runId, [
    "--resume", runId,
    "-p",
    ...permissionArgs(restricted, userId),
    "--output-format", "stream-json",
    "--verbose"
  ], cwd, followupPrompt + (restricted ? RESTRICTED_PROMPT_NOTE : ADMIN_PROMPT_NOTE));
}

function getLiveRun(runId){
  return liveRuns.get(runId) || null;
}

// Used when a run is deleted from the Agent tab while still in flight --
// kills the underlying claude process rather than leaving it running with
// nowhere for its output to go (agent-store.js's updateRun becomes a no-op
// once the run's record is gone, so it would just be wasted work/spend).
function killRun(runId){
  const entry = liveRuns.get(runId);
  if (entry && entry.child) {
    try { entry.child.kill(); } catch (err) { /* already exited */ }
  }
  liveRuns.delete(runId);
}

module.exports = {
  permissionArgs,
  RESTRICTED_SETTINGS,
  COURSE_READ_RULES,
  NO_SKILLS_ARGS, startRun, continueRun, getLiveRun, killRun, loadExternalSession };
