// rag-mcp-server.js
//
// A minimal stdio MCP server that gives the Claude Code CLI (the Agent tab,
// and the Chat / Notes follow-up when "Claude Code" is the selected model) a
// search_corpus tool over the course materials. Same shape as
// email-mcp-server.js: newline-delimited JSON-RPC 2.0, no MCP SDK.
//
// All the retrieval lives in rag-store.js; this is only the transport. It
// reads the on-disk index (.rag-cache/) itself rather than asking the main
// server, because the CLI spawns it as a separate process. Both the index and
// the embedding model load lazily on the first search, so a run that never
// calls the tool pays nothing.
//
// The corpus is the shared course materials (the same files the CLI can
// already Read under documents/), so unlike the email server there is no
// per-user scoping to enforce.

const readline = require("readline");
const rag = require("./rag-store");

const TOOLS = [
  {
    name: "search_corpus",
    description:
      "Search the user's law school course materials (casebook excerpts, readings, slides, handouts) by meaning and by keyword. " +
      "Returns the most relevant passages, each labelled with its source file and course. " +
      "Use it when a question is about course content and you don't know which file covers it, or when the wording in the files may differ from the question's. " +
      "Searches inside PDFs, Word and PowerPoint files too, which Grep cannot. " +
      "Each result is only a short passage: use Read on the source file when you need the full text around it.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What to look for, in natural language (a concept, a rule, a case name, a question)." },
        course: { type: "string", description: "Optional course folder to restrict the search to, e.g. contracts, torts, civil_procedure." },
        k: { type: "integer", minimum: 1, maximum: 20, description: "Number of passages to return (default 8)." }
      },
      required: ["query"]
    }
  }
];

async function callTool(name, args) {
  if (name !== "search_corpus") throw new Error(`Unknown tool: ${name}`);
  const res = await rag.search(args && args.query, { course: args && args.course, k: args && args.k });
  return rag.formatResults(res);
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    let result;
    if (method === "initialize") {
      result = {
        protocolVersion: (params && params.protocolVersion) || "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "lawgpt-corpus", version: "1.0.0" }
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
