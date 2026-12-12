// rag-bridge.js
//
// Lets the Claude CLI's search_corpus tool (rag-mcp-server.js, a separate
// short-lived process) run its search inside the LawGPT server, so the index
// and embedding model are loaded once instead of once per CLI run.
//
// The secret is new on every boot and only ever handed to the MCP process
// through its environment.

const crypto = require("crypto");
const path = require("path");
const rag = require("./rag-store");

const TOKEN = crypto.randomBytes(32).toString("hex");
const MCP_SERVER = path.join(__dirname, "rag-mcp-server.js");

// The "lawgpt_corpus" entry for --mcp-config.
function mcpServerConfig() {
  return {
    type: "stdio",
    command: process.execPath,
    args: [MCP_SERVER],
    env: {
      RAG_SEARCH_URL: `http://127.0.0.1:${process.env.PORT || 3000}/api/internal/corpus-search`,
      RAG_SEARCH_TOKEN: TOKEN
    }
  };
}

async function handler(req, res) {
  const given = Buffer.from(String(req.get("X-Rag-Token") || ""));
  const want = Buffer.from(TOKEN);
  if (given.length !== want.length || !crypto.timingSafeEqual(given, want)) {
    return res.status(404).end();
  }
  try {
    const { query, course, k } = req.body || {};
    res.json({ text: rag.formatResults(await rag.search(query, { course, k })) });
  } catch (err) {
    console.error("[rag] search failed:", err.message);
    res.status(500).json({ error: err.message });
  }
}

module.exports = { mcpServerConfig, handler };
