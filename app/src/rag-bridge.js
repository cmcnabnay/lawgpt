// rag-bridge.js
//
// Lets the Claude CLI's search_corpus tool (rag-mcp-server.js, a separate
// short-lived process) run its search inside the LawGPT server, so the index
// and embedding model are loaded once instead of once per CLI run.
//
// Each CLI run gets its own random token, which the server maps to the user
// who started it. That mapping is the only way a search learns whose uploads
// and notes to include: nothing the model sends can name a user.

const crypto = require("crypto");
const path = require("path");
const rag = require("./rag-store");

const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const tokens = new Map(); // token -> { userId, expires }
const MCP_SERVER = path.join(__dirname, "rag-mcp-server.js");

// The "lawgpt_corpus" entry for --mcp-config. userId: from the session, or
// null for a signed-out run (shared course files only).
function mcpServerConfig(userId) {
  const now = Date.now();
  for (const [t, v] of tokens) if (v.expires < now) tokens.delete(t);
  const token = crypto.randomBytes(32).toString("hex");
  tokens.set(token, { userId: userId || null, expires: now + TOKEN_TTL_MS });
  return {
    type: "stdio",
    command: process.execPath,
    args: [MCP_SERVER],
    env: {
      RAG_SEARCH_URL: `http://127.0.0.1:${process.env.PORT || 3000}/api/internal/corpus-search`,
      RAG_SEARCH_TOKEN: token
    }
  };
}

async function handler(req, res) {
  const run = tokens.get(String(req.get("X-Rag-Token") || ""));
  if (!run || run.expires < Date.now()) return res.status(404).end();
  try {
    const { query, course, k } = req.body || {};
    res.json({ text: rag.formatResults(await rag.search(query, { course, k, userId: run.userId })) });
  } catch (err) {
    console.error("[rag] search failed:", err.message);
    res.status(500).json({ error: err.message });
  }
}

module.exports = { mcpServerConfig, handler };
