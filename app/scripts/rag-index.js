// Builds or updates the search_corpus index in .rag-cache/ from documents/.
// Run it on a machine with memory to spare (`npm run rag:index`), then copy
// .rag-cache/ to the server. Only new or changed documents are re-embedded.

require("dotenv").config({ path: require("path").join(__dirname, "..", ".env"), quiet: true });
delete process.env.RAG_BUILD_INDEX; // this script does the one sync itself

const documentStore = require("../src/document-store");
const { scanLocalDocuments } = require("../src/local-scan");
const rag = require("../src/rag-store");
const userRag = require("../src/user-rag");
const uploads = require("../src/user-document-store");

(async () => {
  await scanLocalDocuments();
  const result = await rag.syncIndex(documentStore.getAllDocuments());
  console.log(`Index ready: ${result.docs} documents, ${result.chunks} chunks (${result.embedded} embedded, ${result.removed} removed).`);

  // Each account's uploads and notes, one private index apiece.
  const userIds = await uploads.listIndexableUserIds();
  for (const [i, id] of userIds.entries()) {
    const r = await userRag.buildUser(id, { log: console.log });
    console.log(`Account ${i + 1}/${userIds.length}: ${r.items} items, ${r.chunks} passages (${r.embedded} embedded).`);
  }
  process.exit(0);
})().catch(err => { console.error(err); process.exit(1); });
