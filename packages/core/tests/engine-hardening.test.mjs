import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scanForCredentials } from "../src/capture.mjs";
import { createRedactor, REDACTED } from "../src/control/redact.mjs";
import { buildSources, resolveTokenState } from "../src/sources/index.mjs";
import { createOkfLocalSource, readFileInRoot } from "../src/sources/okf-local.mjs";

// Built at run time: no token-shaped literal belongs in the repo.
const fake = (prefix, length, fill = "a1B2c3D4") => prefix + fill.repeat(Math.ceil(length / fill.length)).slice(0, length);

test("capture rejects every token shape the redactor knows", () => {
  const samples = [
    fake("github_pat_", 40), fake("ghp_", 36), fake("glpat-", 20), fake("npm_", 36),
    fake("xoxb-", 24), fake("sk-", 40), fake("sk-ant-", 40), fake("sk-proj-", 40),
    fake("AKIA", 16, "ABCD1234"), fake("ASIA", 16, "ABCD1234"),
    `Authorization: ${"Basic"} ${fake("", 24)}`,
    ["https://user", `${fake("", 12)}@example.test/r.git`].join(":"),
  ];
  const { redactString } = createRedactor();
  for (const sample of samples) {
    assert.ok(redactString(sample).includes(REDACTED), `redactor: ${sample.slice(0, 8)}`);
    assert.ok(scanForCredentials(`note ${sample} end`), `capture: ${sample.slice(0, 8)}`);
  }
  for (const prose of ["a risk-assessment-for-the-new-database", "set npm_config_registry_url", "clone ssh://git@example.test/r.git"]) {
    assert.equal(scanForCredentials(prose), false, prose);
  }
});

test("a token is not sent over plain http to a remote host", () => {
  const tokens = { k: "value-for-test" };
  const layer = { name: "r", source: "github", repo: "o/r", auth: "keychain:k" };
  assert.equal(resolveTokenState({ ...layer, apiBase: "http://ghe.example.test/api/v3" }, tokens).secret, null);
  for (const apiBase of [undefined, "https://ghe.example.test/api/v3", "http://127.0.0.1:9/api", "http://[::1]:9/api"]) {
    assert.equal(resolveTokenState({ ...layer, apiBase }, tokens).secret, tokens.k, String(apiBase));
  }
});

test("a disk cache written before the current format is not served", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-cache-"));
  try {
    fs.mkdirSync(path.join(dir, "root"));
    fs.writeFileSync(path.join(dir, "root", "a.md"), "## A\nfrom disk\n");
    // The layout earlier releases wrote: <cache dir>/<source>/<key>.json
    fs.mkdirSync(path.join(dir, "cache", "l"), { recursive: true });
    fs.writeFileSync(path.join(dir, "cache", "l", `${encodeURIComponent("concept:a")}.json`),
      JSON.stringify({ frontmatter: {}, sections: [{ key: "old", text: "stale" }] }));
    const [source] = buildSources({ layers: [{ name: "l", level: 1, path: "root", cache: { dir: "cache" } }] }, dir);
    assert.equal((await source.loadConcept("a")).sections[0].key, "a");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a link swapped in after the containment check is not read", { skip: process.platform === "win32" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-swap-"));
  try {
    const root = path.join(dir, "root");
    const outside = path.join(dir, "outside");
    fs.mkdirSync(path.join(root, "sub"), { recursive: true });
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "a.md"), "outside");
    const target = path.join(root, "sub", "a.md");
    fs.writeFileSync(target, "inside");
    assert.equal((await readFileInRoot(root, target, 1000)).content, "inside");

    const swapFile = () => { fs.rmSync(target); fs.symlinkSync(path.join(outside, "a.md"), target); };
    assert.equal(await readFileInRoot(root, target, 1000, { afterCheck: swapFile }), null);

    fs.rmSync(target);
    fs.writeFileSync(target, "inside");
    const swapDir = () => { fs.rmSync(path.join(root, "sub"), { recursive: true }); fs.symlinkSync(outside, path.join(root, "sub")); };
    assert.equal(await readFileInRoot(root, target, 1000, { afterCheck: swapDir }), null);
    assert.equal(await createOkfLocalSource({ name: "l", level: 1, root }).loadConcept("sub/a"), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
