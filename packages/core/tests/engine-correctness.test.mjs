import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createOkfLocalSource, parseConcept } from "../src/sources/okf-local.mjs";
import { parseDocument } from "../src/sources/files.mjs";
import { withCache } from "../src/sources/cache.mjs";
import { createRetainedSearch } from "../src/retained-search.mjs";
import { resolveConcept } from "../src/resolver.mjs";
import { readSectionBody, replaceSection } from "../src/layer-files.mjs";
import { resolveEach, successorOptions } from "../src/service.mjs";
import { splitFrontmatter } from "../src/frontmatter.mjs";
import { ENGINE_VERSION, PACKAGE_VERSION } from "../src/version.mjs";

const keys = (parsed) => parsed.sections.map((section) => section.key);
const memorySource = (concepts) => ({
  name: "m", level: 1,
  async listConceptIds() { return Object.keys(concepts); },
  async loadConcept(id) { return concepts[id]; },
});

test("search skips a listed document that cannot be loaded, and says which", async () => {
  const concepts = { good: parseConcept("## A\nalpha\n"), gone: null };
  const retrieval = createRetainedSearch([memorySource(concepts)]);
  try {
    const { hits, stats } = await retrieval.search({ query: "alpha" });
    assert.deepEqual(hits.map((hit) => hit.id), ["good"]);
    assert.deepEqual(stats.unreadable, [{ source: "m", ids: ["gone"] }]);
    // Readable again: the next query picks it up.
    concepts.gone = parseConcept("## A\nalpha again\n");
    assert.equal((await retrieval.search({ query: "alpha" })).hits.length, 2);
  } finally {
    retrieval.close();
  }
});

test("a permission-denied file does not break search", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cc-unreadable-"));
  fs.writeFileSync(path.join(root, "a.md"), "## A\nalpha\n");
  fs.writeFileSync(path.join(root, "b.md"), "## B\nalpha\n", { mode: 0 });
  const retrieval = createRetainedSearch([createOkfLocalSource({ name: "l", level: 1, root })]);
  try {
    assert.deepEqual((await retrieval.search({ query: "alpha" })).hits.map((hit) => hit.id), ["a"]);
  } finally {
    retrieval.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("a # line inside a code fence is not a heading", () => {
  const doc = "## A\n```\n## not\n```\n~~~~\n~~~\n## nor this\n~~~~\n## B\n";
  assert.deepEqual(keys(parseConcept(doc)), ["a", "b"]);
  assert.deepEqual(keys(parseDocument({ content: doc, stem: "s", updated: null })), ["a", "b"]);
  assert.match(readSectionBody(doc, "a"), /nor this/);
});

test("repeated headings keep both sections, and the editor finds the same one", async () => {
  const doc = "## A\none\n## A\ntwo\n";
  const resolved = await resolveConcept("c", [memorySource({ c: parseConcept(doc) })]);
  assert.deepEqual(resolved.sections.map((s) => [s.key, s.content]), [["a", "one"], ["a~2", "two"]]);
  assert.equal(readSectionBody(doc, "a~2"), "two");
  assert.equal(replaceSection(doc, "a~2", "new").text, "## A\none\n## A\n\nnew\n");
});

test("in a files layer, the editor counts repeats the way the parser does", () => {
  const doc = "# T\npre\n### Overview\n## Overview\nx\n";
  const key = keys(parseDocument({ content: doc, stem: "s", updated: null })).at(-1);
  assert.equal(key, "overview~2");
  assert.equal(readSectionBody(doc, key, { filesLayer: true }), "x");
});

test("frontmatter fences: empty block closes, four dashes do not", () => {
  assert.equal(splitFrontmatter("---\n---\nbody").raw, "");
  assert.equal(splitFrontmatter("---\r\n---\r\nbody").rest, "\r\nbody");
  assert.equal(splitFrontmatter("---\ntitle: a\n----\n"), null);
  assert.equal(splitFrontmatter("---\ntitle: a\n----\n---\nx").raw, "title: a\n----");
});

test("a load that started before sync() is not cached", async () => {
  let value = "old";
  let release;
  const gate = () => new Promise((resolve) => { release = resolve; });
  const cached = withCache({
    name: "c", level: 1,
    async loadConcept() { const read = value; await gate(); return read; },
    async listConceptIds() { const read = value; await gate(); return [read]; },
  });
  for (const read of [() => cached.loadConcept("i"), async () => (await cached.listConceptIds())[0]]) {
    value = "old";
    const stale = read();
    value = "new";
    cached.sync();
    release();
    assert.equal(await stale, "old");
    const next = read();
    release?.();
    assert.equal(await next, "new");
  }
});

test("a concept that fails to resolve is reported", async () => {
  const source = {
    name: "m", level: 1,
    async loadConcept(id) { if (id === "bad") throw new Error("broken"); return parseConcept("x"); },
  };
  const seen = [];
  const failures = await resolveEach(["bad", "ok"], [source], (id) => seen.push(id));
  assert.deepEqual(seen, ["ok"]);
  assert.deepEqual(failures, [{ id: "bad", error: "broken" }]);
});

test("a follow-up pass inherits the carry seed and retry count", () => {
  const carrySeed = { concepts: new Map() };
  const options = successorOptions({ snap: null, passes: 2, carrySeed, retries: 3 });
  assert.equal(options.carrySeed, carrySeed);
  assert.equal(options.retries, 3);
  assert.equal(options.passes, 3);
});

test("the engine version matches the release version", () => {
  const root = JSON.parse(fs.readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
  assert.equal(PACKAGE_VERSION, root.version);
  if (!process.env.CONTEXTCAKE_RELEASE_VERSION) assert.equal(ENGINE_VERSION, root.version);
});
