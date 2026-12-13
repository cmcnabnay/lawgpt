// rag-chat.js
//
// The search_corpus tool for the providers /api/chat calls over plain HTTP
// (OpenAI and OpenRouter, both via the Responses API). The Claude Code CLI
// has its own tool loop and reaches the same search through
// rag-mcp-server.js; here there is no harness, so this file is the harness:
//
//   call the model with the tool declared
//     -> if it asks for search_corpus, run rag-store's search ourselves
//     -> send the passages back as function_call_output and call again
//     -> repeat until it answers (capped, so a model that keeps searching
//        can't run up a bill)
//
// The model decides whether to search at all, so a message that doesn't need
// the course materials is still one call, same cost as before. The caller
// gets back the last response with usage summed across the rounds, so the
// frontend's cost display stays right and it needs no changes.

const rag = require("./rag-store");

const MAX_ROUNDS = 3;

const CORPUS_TOOL = {
  type: "function",
  name: "search_corpus",
  description:
    "Search the user's law school course materials (casebook excerpts, readings, slides, handouts), and their own uploaded documents and saved notes, by meaning and by keyword. " +
    "Returns the most relevant passages, each labelled with its source file and course. " +
    "Call it when the question is about course content and the answer isn't already in the conversation. " +
    "Don't call it for small talk or questions that need no course materials. " +
    "Each result is a short passage, so search again with a narrower query if you need more.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "What to look for, in natural language (a concept, a rule, a case name, a question)." },
      course: { type: "string", description: "Optional course folder to restrict the search to, e.g. contracts, torts, civil_procedure." },
      k: { type: "integer", description: "Number of passages to return (default 8, max 20)." }
    },
    required: ["query"]
  }
};

function addUsage(a, b) {
  if (!a) return b;
  if (!b) return a;
  const out = { ...a };
  for (const [key, val] of Object.entries(b)) {
    if (typeof val === "number") out[key] = (out[key] || 0) + val;
    else if (val && typeof val === "object") out[key] = addUsage(out[key], val);
  }
  return out;
}

async function runSearch(call, userId) {
  let args = {};
  try { args = JSON.parse(call.arguments || "{}"); } catch { /* fall through to the error below */ }
  if (call.name !== "search_corpus") return { text: `Unknown tool: ${call.name}`, args };
  if (!args.query) return { text: "Error: query is required.", args };
  try {
    return { text: rag.formatResults(await rag.search(args.query, { course: args.course, k: args.k, userId })), args };
  } catch (err) {
    return { text: `Error searching the course materials: ${err.message}`, args };
  }
}

// callModel(body) -> { ok, status, data }, one HTTP call to the provider.
// body is the request without tools ({ model, input, ... }); it may already
// carry previous_response_id (the Notes follow-up).
//
// stateful: the provider keeps the conversation (OpenAI, previous_response_id),
//   so later rounds send only the tool results. Otherwise (OpenRouter) every
//   round resends the input plus the model's own output items.
// fallbackWithoutTools: if the first call fails with the tool attached, retry
//   once without it -- some free OpenRouter models reject tool definitions,
//   and an answer without course search beats an error.
// userId: the signed-in session's user (or null), never anything the model says.
async function callWithCorpusSearch({ callModel, body, userId = null, stateful = false, fallbackWithoutTools = false }) {
  let input = body.input;
  let result = await callModel({ ...body, tools: [CORPUS_TOOL] });
  if (!result.ok && fallbackWithoutTools) return callModel(body);

  let usage = result.data && result.data.usage;
  const searches = [];

  for (let round = 1; round <= MAX_ROUNDS; round++) {
    if (!result.ok) break;
    const calls = (result.data.output || []).filter(o => o && o.type === "function_call");
    if (!calls.length) break;

    const outputs = [];
    for (const call of calls) {
      const { text, args } = await runSearch(call, userId);
      searches.push({ query: args.query || null, course: args.course || null });
      outputs.push({ type: "function_call_output", call_id: call.call_id, output: text });
    }

    const next = stateful
      ? { ...body, previous_response_id: result.data.id, input: outputs }
      : { ...body, input: (input = [...input, ...result.data.output, ...outputs]) };
    // Last round: forbid another search so the model has to write its answer.
    result = await callModel({ ...next, tools: [CORPUS_TOOL], ...(round === MAX_ROUNDS ? { tool_choice: "none" } : {}) });
    usage = addUsage(usage, result.data && result.data.usage);
  }

  if (result.data && typeof result.data === "object") {
    if (usage) result.data.usage = usage;
    if (searches.length) result.data.corpusSearches = searches;
  }
  return result;
}

module.exports = { callWithCorpusSearch, CORPUS_TOOL };
