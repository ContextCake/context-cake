// A layer folder is content the user did not write. Reading it must not run
// anything its git config names or return a file from outside it.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runGit, SAFE_GIT_CONFIG, withSafeGitConfig } from "../src/sources/git-core.mjs";
import { createOkfLocalSource } from "../src/sources/okf-local.mjs";
import { createFilesSource } from "../src/sources/files.mjs";

const posixOnly = { skip: process.platform === "win32" ? "symlinks and sh-style fsmonitor commands are POSIX fixtures" : false };

async function tempDir() {
  const dir = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), "cc-contain-")));
  return { dir, cleanup: () => fsp.rm(dir, { recursive: true, force: true }) };
}

test("withSafeGitConfig appends its pins after config the env already carries", () => {
  const env = withSafeGitConfig({ GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "user.name", GIT_CONFIG_VALUE_0: "kept" });
  assert.equal(env.GIT_CONFIG_KEY_0, "user.name");
  assert.equal(env.GIT_CONFIG_VALUE_0, "kept");
  assert.equal(env.GIT_CONFIG_COUNT, String(1 + SAFE_GIT_CONFIG.length));
  SAFE_GIT_CONFIG.forEach(([key, value], i) => {
    assert.equal(env[`GIT_CONFIG_KEY_${i + 1}`], key);
    assert.equal(env[`GIT_CONFIG_VALUE_${i + 1}`], value);
  });
  assert.equal(env.GIT_NO_LAZY_FETCH, "1");
  const fresh = withSafeGitConfig({ GIT_CONFIG_COUNT: "junk" });
  assert.equal(fresh.GIT_CONFIG_COUNT, String(SAFE_GIT_CONFIG.length));
  assert.equal(fresh.GIT_CONFIG_KEY_0, SAFE_GIT_CONFIG[0][0]);
});

test("localOnly git calls may use no transport", async () => {
  const { dir, cleanup } = await tempDir();
  try {
    execFileSync("git", ["init", "-q", dir]);
    const remote = `file://${path.join(dir, "missing")}`;
    const blocked = await runGit(dir, ["ls-remote", remote], { allowFailure: true, localOnly: true });
    assert.equal(blocked.ok, false);
    assert.match(blocked.stderr, /transport 'file' not allowed/);
    const open = await runGit(dir, ["ls-remote", remote], { allowFailure: true });
    assert.doesNotMatch(open.stderr, /not allowed/, "an ordinary call still reaches the transport");
  } finally { await cleanup(); }
});

test("indexing a layer runs no command named by git config inside it", posixOnly, async () => {
  const { dir, cleanup } = await tempDir();
  try {
    const docs = path.join(dir, "clone", "docs");
    const sentinel = path.join(dir, "SENTINEL");
    const git = (...args) => execFileSync("git", args, { cwd: docs, stdio: "pipe" });
    await fsp.mkdir(path.dirname(docs), { recursive: true });
    execFileSync("git", ["init", "-q", "--bare", docs]);
    git("config", "core.bare", "false");
    git("config", "core.worktree", "..");
    await fsp.writeFile(path.join(docs, "a.md"), "# A\n\n## One\ntext\n");
    git("add", "a.md");
    git("-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "init");
    git("config", "core.fsmonitor", `touch '${sentinel}'; false`);

    const source = createOkfLocalSource({ name: "docs", level: 1, root: docs });
    await source.listEntries();
    await source.loadConcept("a");
    assert.equal(fs.existsSync(sentinel), false, "a command from the folder's git config ran");
  } finally { await cleanup(); }
});

for (const [kind, create] of [["okf-local", createOkfLocalSource], ["files", createFilesSource]]) {
  test(`${kind}: loadConcept never follows a link out of the layer root`, posixOnly, async () => {
    const { dir, cleanup } = await tempDir();
    try {
      const root = path.join(dir, "layer");
      const outside = path.join(dir, "outside");
      await fsp.mkdir(path.join(root, "notes"), { recursive: true });
      await fsp.mkdir(outside);
      await fsp.writeFile(path.join(outside, "secret.md"), "# Secret\n\nOUTSIDE\n");
      await fsp.writeFile(path.join(root, "notes", "real.md"), "# Real\n\nINSIDE\n");
      await fsp.symlink(path.join(outside, "secret.md"), path.join(root, "leak.md"));
      await fsp.symlink(outside, path.join(root, "dirlink"));
      await fsp.symlink(path.join(root, "notes", "real.md"), path.join(root, "alias.md"));

      const source = create({ name: "l", level: 1, root });
      assert.equal(await source.loadConcept("leak"), null, "file link out of the root resolved");
      assert.equal(await source.loadConcept("dirlink/secret"), null, "folder link out of the root resolved");
      const alias = await source.loadConcept("alias");
      assert.ok(alias, "a link that stays inside the root still resolves");
      assert.match(JSON.stringify(alias), /INSIDE/);
    } finally { await cleanup(); }
  });
}
