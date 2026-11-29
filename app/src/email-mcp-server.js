// email-mcp-server.js
//
// A minimal stdio MCP server that gives the Agent tab's Claude Code run
// read-only access to ONE user's synced email -- the rows in
// email_messages for that user_id, whatever folder they set up to sync.
//
// The user id comes only from the LAWGPT_EMAIL_USER_ID environment
// variable, which agent-runtime.js sets from the signed-in session when it
// spawns the run. None of the tools take a user id, so the model has no way
// to ask for someone else's mail: every query goes through email-store.js
// with this fixed id.
//
// No MCP SDK dependency -- the stdio transport is newline-delimited
// JSON-RPC 2.0, and this only needs initialize, tools/list and tools/call.

require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const readline = require("readline");
const emailStore = require("./email-store");

const USER_ID = process.env.LAWGPT_EMAIL_USER_ID || "";

const TOOLS = [
  {
    name: "search_emails",
    description:
      "List the signed-in user's synced emails, newest first, without bodies. " +
      "Optionally filter by text (matched against subject, sender and body) and by received date. " +
      "Use read_email with a returned id to get the full message.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Text to match in subject, sender or body (case-insensitive)." },
        after: { type: "string", description: "Only emails received on/after this ISO date, e.g. 2026-11-01." },
        before: { type: "string", description: "Only emails received before this ISO date." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max results (default 20)." },
        offset: { type: "integer", minimum: 0, description: "Skip this many results, for paging." }
      }
    }
  },
  {
    name: "read_email",
    description: "Read one of the signed-in user's synced emails in full, by the id search_emails returned.",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "Email id from search_emails." } },
      required: ["id"]
    }
  }
];

const MAX_BODY_CHARS = 40000;

function htmlToText(html){
  return String(html || "")
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n\n")
    .trim();
}

function summarize(m){
  return {
    id: m.id,
    date: m.date,
    from: m.from,
    to: m.toAddresses,
    subject: m.subject,
    course: m.courseFolder,
    hasAttachments: Array.isArray(m.documentIds) && m.documentIds.length > 0
  };
}

async function callTool(name, args){
  if (!USER_ID) throw new Error("No user is associated with this session, so no email is available.");
  if (name === "search_emails") {
    const rows = await emailStore.searchSummaries(USER_ID, args || {});
    return JSON.stringify({ count: rows.length, emails: rows.map(summarize) }, null, 2);
  }
  if (name === "read_email") {
    const id = args && args.id;
    if (!id) throw new Error("id is required.");
    const m = await emailStore.getMessage(USER_ID, id);
    if (!m) return "No email with that id.";
    let body = htmlToText(m.body);
    if (body.length > MAX_BODY_CHARS) body = body.slice(0, MAX_BODY_CHARS) + "\n\n[truncated]";
    return JSON.stringify({ ...summarize(m), body }, null, 2);
  }
  throw new Error(`Unknown tool: ${name}`);
}

function send(msg){
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg){
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    let result;
    if (method === "initialize") {
      result = {
        protocolVersion: (params && params.protocolVersion) || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "lawgpt-email", version: "1.0.0" }
      };
    } else if (method === "tools/list") {
      result = { tools: TOOLS };
    } else if (method === "tools/call") {
      try {
        const text = await callTool(params && params.name, params && params.arguments);
        result = { content: [{ type: "text", text }] };
      } catch (err) {
        result = { content: [{ type: "text", text: `Error: ${err.message}` }], isError: true };
      }
    } else if (method === "ping") {
      result = {};
    } else {
      if (isRequest) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
      return; // notifications (e.g. notifications/initialized) need no reply
    }
    if (isRequest) send({ jsonrpc: "2.0", id, result });
  } catch (err) {
    if (isRequest) send({ jsonrpc: "2.0", id, error: { code: -32603, message: err.message } });
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch (err) { return; }
  handle(msg);
});
rl.on("close", () => process.exit(0));
