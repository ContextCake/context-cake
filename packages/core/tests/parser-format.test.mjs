// The search store reuses postings by file size and mtime, which a parser
// change never touches. So parser output and FORMAT_VERSION move together.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { parseConcept } from "../src/sources/okf-local.mjs";
import { parseDocument } from "../src/sources/files.mjs";
import { FORMAT_VERSION } from "../src/search-store.mjs";

const SAMPLES = [
  "---\ntype: note\ntags: [a, b]\nupdated: 2026-01-02\n---\n# T\nintro\n## A {#k updated=2026-01-01 override=full}\nbody\n### B\nmore\n",
  "---\r\ntitle: crlf\r\n---\r\n## A\r\nx\r\n",
  "---\n---\nbody\n",
  "---\ntitle: a\n----\n## x\n",
  "## A\n```sh\n## not a heading\n```\n~~~~\n~~~\n## still code\n~~~~\nafter\n",
  "## A\none\n## A\ntwo\n## a~2\nthree\n",
  "# Title\npre\n## Overview\nx\n",
  "plain text only\n",
];

// Re-pin both together, after bumping FORMAT_VERSION.
const PINNED = { version: 7, digest: "6f007afa430d4ad93d1058d7af5f15f5296a8357929e98d60d507233a8186c89" };

test("parser output is pinned to the search store's FORMAT_VERSION", () => {
  const parsed = SAMPLES.map((content) => [
    parseConcept(content),
    parseDocument({ content, stem: "s", updated: "2026-01-01" }),
    parseDocument({ content, stem: "s", updated: "2026-01-01", ext: ".txt" }),
  ]);
  const digest = createHash("sha256").update(JSON.stringify(parsed)).digest("hex");
  assert.deepEqual({ version: FORMAT_VERSION, digest }, PINNED,
    "Parser output or FORMAT_VERSION changed: bump FORMAT_VERSION in search-store.mjs for a parser change, then re-pin.");
});
