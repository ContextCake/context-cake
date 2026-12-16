// Layer file APIs: browse and edit the actual files behind a layer.
//
// These used to live in apps/playground/server.mjs, which meant the desktop
// app — the place people are most likely to want to edit a note — had no way
// to see its own context files. They belong to the engine service so every
// host gets them, and so the containment guard has exactly one implementation.
//
//   GET  /api/files                 → { layers: [{ layer, kind, root, fileCount, files[] }] }
//   GET  /api/file?path=<l>/<rel>   → { path, layer, rel, ext, kind, editable, text? }
//   GET  /api/file/raw?path=…       → the bytes (images/PDF preview)
//   PUT  /api/file                  → { path, text, modified } overwrite an existing text file
//                                      (modified required unless force: true)
//   PUT  /api/section               → write one resolved section across layers
//
// Every path is resolved against its layer root and checked with
// assertInsideRoot, so "<layer>/../../etc/passwd" and symlinks that point out
// of the root are both refused. The HTTP write routes only ever overwrite
// files that already exist — they never create or delete. The one creating
// writer, stageFileCreationTransaction, is a staged transaction (exclusive
// create, journaled, rolled back by unlink) that only a control operation
// drives — a broken link's "create the missing concept" — never a route.

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { assertInsideRoot, httpError, json, parseJson, realpathLenient, MIME } from "./http-util.mjs";
import { defaultWalkLimits, findAttrGroup, matchHeadingLine, MAX_DOC_BYTES, normalizeHeading } from "./sources/okf-local.mjs";
import { FILES_EXTENSIONS } from "./sources/files.mjs";
import { createFenceTracker, createKeyAllocator } from "./headings.mjs";
import { splitFrontmatter } from "./frontmatter.mjs";

// Files the editor treats as editable text. SVG is text AND image: editable as
// source, previewable as an image.
const TEXT_EXT = new Set([".md", ".markdown", ".mdx", ".txt", ".json", ".mjs", ".js", ".ts", ".jsx", ".tsx", ".css", ".html", ".htm", ".yml", ".yaml", ".svg", ".sh", ".csv", ".xml", ".toml", ".ini", ".conf"]);
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".ico", ".svg"]);
// Rendered as markdown by the console's Files view; everything else is raw text.
const MARKDOWN_EXT = new Set([".md", ".markdown", ".mdx"]);
// One number, deliberately: a document the indexer refuses to read is one the
// cascade will never serve, so letting the editor open and save it would be a
// lie about what saving accomplishes.
const MAX_EDITABLE_BYTES = MAX_DOC_BYTES;
const MAX_PREVIEW_BYTES = 25_000_000;

export function fileKind(ext) {
  if (ext === ".pdf") return "pdf";
  if (ext === ".svg") return "svg"; // editable text with an image preview
  if (IMAGE_EXT.has(ext)) return "image";
  if (TEXT_EXT.has(ext)) return "text";
  return "binary";
}

/**
 * layer name -> { root, kind } for every layer that owns files on disk. Both
 * okf-local bundles and plain markdown folders qualify; mcp layers own no
 * files and are absent (the playground's version only listed okf-local, so
 * markdown-folder sources were invisible in the editor).
 */
export function layerRootMap(manifest, manifestDir) {
  const map = new Map();
  for (const layer of manifest?.layers ?? []) {
    const kind = layer.source ?? "okf-local";
    if ((kind === "okf-local" || kind === "files") && layer.path) {
      map.set(layer.name, { root: path.resolve(manifestDir, layer.path), kind });
    }
  }
  return map;
}

/**
 * The path a resolved absolute file has inside its layer root, POSIX-style —
 * both sides taken through realpathLenient, so a root behind a symlink
 * compares to its own files. This is what a creating writer compares against
 * the path it ASKED for: on a case-insensitive filesystem realpath folds
 * `Guides/Deploy.md` onto an existing `guides/`, and the file that would land
 * names a different concept than the link that wanted it.
 */
export function relativeWithinRoot(abs, root) {
  return path.relative(realpathLenient(root), realpathLenient(abs)).split(path.sep).join("/");
}

/**
 * Resolve an API path ("<layer>/<rel>") to an absolute path, refusing anything
 * that escapes the layer's root. This is the trust boundary for read AND write.
 */
export function parseLayerFilePath(apiPath) {
  if (!apiPath) throw httpError(400, "Provide ?path=<layer>/<relative>");
  const norm = String(apiPath).replace(/\\/g, "/").replace(/^\/+/, "");
  const slash = norm.indexOf("/");
  const layer = slash === -1 ? norm : norm.slice(0, slash);
  const rel = slash === -1 ? "" : norm.slice(slash + 1);
  return { layer, rel };
}

export function resolveLayerFile(apiPath, roots) {
  const { layer, rel } = parseLayerFilePath(apiPath);
  const entry = roots.get(layer);
  if (!entry) throw httpError(404, `Unknown layer: ${layer}`);
  const abs = path.resolve(entry.root, rel);
  const guardedAbs = assertInsideRoot(abs, entry.root, "Path escapes its layer root");
  return { abs: guardedAbs, layer, rel, root: entry.root, ext: path.extname(abs).toLowerCase() };
}

// Bounded, async, symlink-skipping walk for the file tree. Unlike walkDocs
// (which only wants documents) this lists every file so the editor can show a
// real folder, but it honors the same user-configured scan cap so pointing a
// layer at something enormous degrades instead of hanging.
async function walkAll(root, limits) {
  const { maxFiles, maxEntries } = { ...defaultWalkLimits(), ...(limits ?? {}) };
  const out = [];
  let scanned = 0;
  let truncated = false;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    let dirents;
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true });
    } catch (err) {
      // The layer ROOT failing to read is a different fact from an ordinary
      // subdirectory vanishing mid-walk — same distinction okf-local's
      // walkDocs draws for the indexer. Losing the root means there is
      // nothing left behind this layer at all, not the empty-folder answer a
      // deleted folder used to get, indistinguishable from one that was
      // simply never populated.
      if (dir === root && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
        throw new Error(`Layer folder no longer exists: ${root}`);
      }
      continue;
    }
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".") || dirent.name === "node_modules") continue;
      if (++scanned > maxEntries) { truncated = true; break; }
      const full = path.join(dir, dirent.name);
      if (dirent.isDirectory()) stack.push(full);
      else if (dirent.isFile()) {
        out.push(full);
        if (out.length >= maxFiles) { truncated = true; break; }
      }
    }
    if (truncated) break;
  }
  return { files: out.sort(), truncated };
}

export async function listFilesApi(roots, limits) {
  const layers = [];
  for (const [layer, { root, kind }] of roots) {
    try {
      const { files, truncated } = await walkAll(root, limits);
      layers.push({
        layer,
        kind,
        root,
        fileCount: files.length,
        truncated,
        // Additive, and null on the common path: a layer whose folder is
        // genuinely empty (or a subfolder that merely vanished mid-walk, which
        // walkAll already skips over) is not an error and says so.
        error: null,
        files: files.map((abs) => {
          const rel = toPosix(path.relative(root, abs));
          const ext = path.extname(abs).toLowerCase();
          return { path: `${layer}/${rel}`, name: path.basename(abs), rel, ext, kind: fileKind(ext), markdown: MARKDOWN_EXT.has(ext) };
        }),
      });
    } catch (err) {
      // Read around, never crash the whole listing: one layer whose folder
      // moved or was deleted must not blank every other layer's files. The row
      // still appears — with `error` set and `fileCount: 0` — rather than
      // silently taking on the empty-folder shape a genuinely empty layer
      // reports, which used to read as "add a note and it appears here" for a
      // folder that no longer exists.
      layers.push({ layer, kind, root, fileCount: 0, truncated: false, error: err.message, files: [] });
    }
  }
  return { layers };
}

export async function readFileApi(apiPath, roots) {
  const { abs, layer, rel, ext } = resolveLayerFile(apiPath, roots);
  let stat;
  try { stat = await fsp.stat(abs); } catch { throw httpError(404, `Not found: ${apiPath}`); }
  if (!stat.isFile()) throw httpError(404, `Not a file: ${apiPath}`);
  const kind = fileKind(ext);
  const editable = TEXT_EXT.has(ext) && stat.size <= MAX_EDITABLE_BYTES;
  const out = {
    path: apiPath,
    layer,
    rel,
    ext,
    kind,
    editable,
    markdown: MARKDOWN_EXT.has(ext),
    bytes: stat.size,
    modified: stat.mtime.toISOString(),
  };
  if (editable) out.text = await fsp.readFile(abs, "utf8");
  else if (TEXT_EXT.has(ext)) out.reason = `This file is ${Math.round(stat.size / 1024)} KB — too large to edit here.`;
  return out;
}

export function serveRawApi(apiPath, roots, res) {
  const { abs, ext } = resolveLayerFile(apiPath, roots);
  if (!IMAGE_EXT.has(ext) && ext !== ".pdf") {
    throw httpError(415, "Raw preview is only available for images and PDFs");
  }
  fs.stat(abs, (statErr, stat) => {
    if (statErr || !stat.isFile()) return json(res, 404, { error: "Not found" });
    if (stat.size > MAX_PREVIEW_BYTES) {
      return json(res, 413, { error: `Preview is limited to ${Math.round(MAX_PREVIEW_BYTES / 1_000_000)} MB` });
    }
    res.writeHead(200, {
      "content-type": MIME[ext] ?? "application/octet-stream",
      "content-length": stat.size,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
      ...(ext === ".svg" ? { "content-disposition": 'attachment; filename="contextcake-preview.svg"' } : {}),
    });
    if (stat.size === 0) return res.end();
    // Bound the stream to the size we approved above even if another process
    // grows the file between stat and open.
    const stream = fs.createReadStream(abs, { end: stat.size - 1 });
    stream.on("error", () => { if (!res.writableEnded) res.destroy(); });
    stream.pipe(res);
  });
}

async function prepareFileWrite(rawBody, roots) {
  const body = parseJson(rawBody);
  const { abs, ext, layer, path: apiPath } = { ...resolveLayerFile(body.path, roots), path: body.path };
  if (!TEXT_EXT.has(ext)) throw httpError(415, `Not an editable text file: ${ext || "(no ext)"}`);
  if (typeof body.text !== "string") throw httpError(400, "Provide text: string");
  if (Buffer.byteLength(body.text) > MAX_EDITABLE_BYTES) throw httpError(413, "File is too large to save from the editor");
  let stat;
  try { stat = await fsp.stat(abs); } catch { throw httpError(404, `Refusing to create new files: ${apiPath}`); }
  if (!stat.isFile()) throw httpError(400, `Not a file: ${apiPath}`);
  // `modified` used to be optional, which meant a client that forgot to send
  // it silently skipped the stale-editor check below and overwrote whatever
  // changed on disk since it last read the file. It is required now — the
  // caller must either name the version it read (from GET /api/file) or say
  // out loud that it means to overwrite regardless.
  if (body.force !== true) {
    if (body.modified === undefined) {
      throw httpError(400, `Provide modified: the file's last-read modified timestamp (from GET /api/file), or force: true to overwrite deliberately.`);
    }
    if (body.modified !== stat.mtime.toISOString()) {
      throw httpError(409, `This file changed on disk after you opened it. Reopen ${apiPath} and merge your edit.`);
    }
  }
  return { apiPath, write: { layer, abs, text: body.text, mode: stat.mode } };
}

export async function stageFileTransaction(rawBody, roots, transactionId, options = {}) {
  const { apiPath, write } = await prepareFileWrite(rawBody, roots);
  const staged = await stagePreparedWrites([write], [], transactionId, options);
  return { ...staged, response: async () => ({
    ok: true, path: apiPath, layer: write.layer, bytes: Buffer.byteLength(write.text),
    modified: (await fsp.stat(write.abs)).mtime.toISOString(),
  }) };
}

export async function writeFileApi(rawBody, roots) {
  const { apiPath, write } = await prepareFileWrite(rawBody, roots);
  await fsp.writeFile(write.abs, write.text, "utf8");
  const after = await fsp.stat(write.abs);
  return { ok: true, path: apiPath, layer: write.layer, bytes: Buffer.byteLength(write.text), modified: after.mtime.toISOString() };
}

/**
 * Merge resolution: write a resolved section body into every layer that
 * defines it, so those layers agree and the conflict clears. Same sandbox
 * (layer roots) and text-only rules as writeFileApi.
 *
 * `modified` ({ [layer]: mtime ISO }) is the same stale-editor guard writeFileApi
 * has, per target file: every write target is staged and stat'd BEFORE anything
 * is written, and one mismatch fails the whole request with 409 — writing only
 * the layers that still matched would "resolve" the conflict into a new,
 * partial disagreement. Omitting a layer (or the map) skips its check, which is
 * also the compatibility path for older clients.
 */
export async function prepareSectionWrites(rawBody, roots) {
  const body = parseJson(rawBody);
  const { conceptId, sectionKey, layers, content } = body;
  if (typeof conceptId !== "string" || typeof sectionKey !== "string" || typeof content !== "string") {
    throw httpError(400, "Provide conceptId, sectionKey, content (strings)");
  }
  if (!Array.isArray(layers) || !layers.length) throw httpError(400, "Provide layers: string[]");
  const modified = body.modified ?? {};
  const expectedContent = body.expectedContent ?? {};
  if (typeof modified !== "object" || Array.isArray(modified)) {
    throw httpError(400, "modified must map layer name -> mtime ISO string");
  }
  if (typeof expectedContent !== "object" || Array.isArray(expectedContent)) {
    throw httpError(400, "expectedContent must map layer name -> section text");
  }

  const today = new Date().toISOString().slice(0, 10);
  const writes = [];
  const skipped = [];
  for (const layer of layers) {
    let target = null;
    let stat = null;
    let filesLayer = false;
    try {
      const root = roots.get(layer);
      if (!root) { skipped.push({ layer, reason: "source is not locally writable" }); continue; }
      filesLayer = root.kind === "files";
      const extensions = root?.kind === "files" ? FILES_EXTENSIONS : [".md"];
      for (const ext of extensions) {
        const candidate = resolveLayerFile(`${layer}/${conceptId}${ext}`, roots);
        try { stat = await fsp.stat(candidate.abs); } catch { stat = null; }
        if (stat?.isFile()) { target = candidate; break; }
      }
    } catch (err) { skipped.push({ layer, reason: err.message }); continue; }
    if (!target || !stat?.isFile()) { skipped.push({ layer, reason: "no such concept file" }); continue; }
    // Same cap the read and write routes enforce, checked BEFORE the read.
    // Without it this route would happily pull a 30MB document into memory and
    // write back the section-replaced result — a file the indexer refuses to
    // read, and so a document the cascade never served, silently rewritten
    // down to the few lines the merge editor thought it was editing. A skip
    // would be worse than a refusal here: resolving a conflict into every
    // layer except the big one just mints a new partial disagreement.
    if (stat.size > MAX_EDITABLE_BYTES) {
      throw httpError(413, `File is too large to save from the editor: ${layer}/${conceptId}${target.ext}`);
    }
    const originalText = await fsp.readFile(target.abs, "utf8");
    const currentContent = readSectionBody(originalText, sectionKey, { plainText: target.ext === ".txt", filesLayer });
    const { text, replaced } = target.ext === ".txt"
      ? replacePlainTextBody(originalText, sectionKey, content)
      : replaceSection(originalText, sectionKey, content, { refreshUpdatedTo: today, filesLayer });
    if (!replaced) { skipped.push({ layer, reason: `section "${sectionKey}" not found` }); continue; }
    writes.push({ layer, abs: target.abs, text, currentContent, mtime: stat.mtime.toISOString(), mode: stat.mode });
  }
  if (body.requireAll === true && skipped.length > 0) {
    throw httpError(409, `Nothing was changed. ${skipped.map((item) => `${item.layer}: ${item.reason}`).join("; ")}`);
  }
  for (const write of writes) {
    const expectedMtime = modified[write.layer];
    if (expectedMtime !== undefined && expectedMtime !== write.mtime) {
      throw httpError(409, `${write.layer}/${conceptId}.md changed on disk after you loaded this conflict. Reload and merge again — nothing was written.`);
    }
    const expectedSection = expectedContent[write.layer];
    if (expectedSection !== undefined && expectedSection !== write.currentContent) {
      throw httpError(409, `${write.layer}/${conceptId}.md changed after this conflict was loaded. Reload it before resolving — nothing was written.`);
    }
  }
  return { body, writes, skipped };
}

export async function writeSectionApi(rawBody, roots) {
  const { writes, skipped } = await prepareSectionWrites(rawBody, roots);
  // A section write into a clone-backed layer dirties .cache/repos, and a later
  // Sync's `git pull --ff-only` will surface that as a failure. Acceptable —
  // the user chose to edit their copy; don't guard it here.
  for (const write of writes) await fsp.writeFile(write.abs, write.text, "utf8");
  return { ok: true, written: writes.map((write) => write.layer), skipped };
}

/**
 * Read one section's current body straight from a layer's file — the live
 * read a decision needs when it must see what an earlier write in the same
 * request just changed (the projection it was decided against is a snapshot).
 * Same file lookup, sandbox, and size cap as the section writers; null when
 * the layer has no document for the concept, `content: null` when the
 * document has no such section.
 */
export async function readLayerSection(roots, { layer, conceptId, sectionKey }) {
  const root = roots.get(layer);
  if (!root || typeof conceptId !== "string" || typeof sectionKey !== "string") return null;
  for (const ext of root.kind === "files" ? FILES_EXTENSIONS : [".md"]) {
    const candidate = resolveLayerFile(`${layer}/${conceptId}${ext}`, roots);
    let stat;
    try { stat = await fsp.stat(candidate.abs); } catch { continue; }
    if (!stat.isFile()) continue;
    if (stat.size > MAX_EDITABLE_BYTES) throw httpError(413, `File is too large to edit: ${layer}/${conceptId}${ext}`);
    const text = await fsp.readFile(candidate.abs, "utf8");
    return {
      layer, abs: candidate.abs, ext: candidate.ext, text, mtime: stat.mtime.toISOString(),
      content: readSectionBody(text, sectionKey, { plainText: candidate.ext === ".txt", filesLayer: root.kind === "files" }),
    };
  }
  return null;
}

/**
 * Stage a recoverable multi-file section transaction. New and original bytes
 * live beside each target so rename/copy never crosses filesystems. The caller
 * journals `targets` before commit and owns final cleanup. `options.probe`
 * runs every check and answers the targets without staging a byte (a dry
 * run); the returned handle then has no commit.
 */
export async function stageSectionTransaction(rawBody, roots, transactionId, options = {}) {
  const { writes, skipped } = await prepareSectionWrites(rawBody, roots);
  return stagePreparedWrites(writes, skipped, transactionId, options);
}

/**
 * Stage the creation of one new text file inside a layer — the transaction
 * behind "create the missing concept" for a broken link. Same sandbox as every
 * other writer (resolveLayerFile), same size cap, and exclusive: a file that
 * already exists is refused here and again at commit (`COPYFILE_EXCL`), so a
 * concept that appears in between is never overwritten. The parent folder is
 * created if it is missing (a stub for `guides/deploy` needs `guides/`); it is
 * deliberately not removed on rollback — an empty folder is not a change to a
 * layer's content, and removing one could race a sibling being added.
 * Journal target shape: `{ path, staged, backup: null, created: true }` —
 * rollback and recovery unlink the target instead of restoring a backup.
 */
export async function stageFileCreationTransaction({ layer, rel, text } = {}, roots, transactionId, options = {}) {
  if (typeof layer !== "string" || typeof rel !== "string" || typeof text !== "string") {
    throw httpError(400, "Provide layer, rel, and text (strings)");
  }
  const { abs, ext } = resolveLayerFile(`${layer}/${rel}`, roots);
  if (!TEXT_EXT.has(ext)) throw httpError(415, `Not a text file: ${ext || "(no ext)"}`);
  if (Buffer.byteLength(text) > MAX_EDITABLE_BYTES) throw httpError(413, "File is too large to create");
  // lstat, not stat: a dangling symlink at the path is still "something is
  // there", and writing through it would land bytes wherever it points.
  let exists = true;
  try { await fsp.lstat(abs); } catch (error) { if (error.code === "ENOENT") exists = false; else throw error; }
  if (exists) throw httpError(409, `Refusing to overwrite: ${layer}/${rel} already exists`);
  if (options.probe !== true) {
    try { await fsp.mkdir(path.dirname(abs), { recursive: true }); } catch (error) {
      // A file where a folder has to be (`guides.md` in the way of `guides/x.md`).
      if (error.code === "ENOTDIR" || error.code === "EEXIST") throw httpError(409, `Cannot create ${layer}/${rel}: a file is in the way of its folder`);
      throw error;
    }
  }
  return stagePreparedWrites([{ layer, abs, text, mode: 0o644, create: true }], [], transactionId, options);
}

export async function stageFrontmatterTransaction(rawBody, roots, transactionId, options = {}) {
  const body = parseJson(rawBody);
  const { conceptId, key, layers, value } = body;
  if (typeof conceptId !== "string" || typeof key !== "string" || !Array.isArray(layers) || !layers.length) {
    throw httpError(400, "Provide conceptId, key, and layers");
  }
  if (key === "updated" || key === "override") throw httpError(400, `Frontmatter field ${key} is resolver-managed`);
  const expectedValues = body.expectedValues ?? {};
  const writes = [];
  const skipped = [];
  for (const layer of layers) {
    const root = roots.get(layer);
    if (!root) { skipped.push({ layer, reason: "source is not locally writable" }); continue; }
    let target = null;
    let stat = null;
    for (const ext of root.kind === "files" ? FILES_EXTENSIONS.filter((item) => item !== ".txt") : [".md"]) {
      const candidate = resolveLayerFile(`${layer}/${conceptId}${ext}`, roots);
      try { stat = await fsp.stat(candidate.abs); } catch { stat = null; }
      if (stat?.isFile()) { target = candidate; break; }
    }
    if (!target || !stat) { skipped.push({ layer, reason: "no writable frontmatter document" }); continue; }
    const originalText = await fsp.readFile(target.abs, "utf8");
    const currentValue = readFrontmatterValue(originalText, key);
    if (stableScalar(currentValue) !== stableScalar(expectedValues[layer])) {
      throw httpError(409, `${layer}/${conceptId}${target.ext} changed after this discrepancy loaded. Reload it before resolving — nothing was written.`);
    }
    const text = replaceFrontmatterValue(originalText, key, value);
    writes.push({ layer, abs: target.abs, text, mode: stat.mode });
  }
  if (skipped.length) throw httpError(409, `Nothing was changed. ${skipped.map((item) => `${item.layer}: ${item.reason}`).join("; ")}`);
  return stagePreparedWrites(writes, skipped, transactionId, options);
}

// Two kinds of write share one staging protocol. A REPLACE stages the new
// bytes beside the target and keeps an exclusive backup of the original;
// commit is a rename, rollback copies the backup back. A CREATE (`write.create
// === true`) stages the new bytes and has no backup — there is nothing to
// back up; commit is an exclusive copy into place (a file that appeared since
// staging is never overwritten), rollback is an unlink of what this
// transaction itself placed, never of a file it did not.
//
// `options.probe` answers the would-be targets without touching the disk — the
// dry run a batch offers before it applies. `options.beforeReplace(index,
// target)` is a test seam for injecting a failure mid-commit.
async function stagePreparedWrites(writes, skipped, transactionId, options = {}) {
  if (options.probe === true) {
    const targets = writes.map((write) => ({
      layer: write.layer, path: write.abs, staged: null, backup: null, ...(write.create === true ? { created: true } : {}),
    }));
    const refuse = async () => { throw new Error("a probed transaction cannot be committed"); };
    return { targets, skipped, probe: true, commit: refuse, rollback: async () => {}, cleanup: async () => {} };
  }
  const targets = [];
  try {
    for (const [index, write] of writes.entries()) {
      const suffix = `.contextcake-${transactionId}-${index}`;
      const staged = `${write.abs}${suffix}.new`;
      await fsp.writeFile(staged, write.text, { encoding: "utf8", flag: "wx", mode: write.mode & 0o777 });
      if (write.create === true) {
        targets.push({ layer: write.layer, path: write.abs, staged, backup: null, created: true });
        continue;
      }
      const backup = `${write.abs}${suffix}.bak`;
      const target = { layer: write.layer, path: write.abs, staged, backup: null };
      targets.push(target);
      await fsp.copyFile(write.abs, backup, fs.constants.COPYFILE_EXCL);
      target.backup = backup;
    }
  } catch (error) {
    await cleanupTargets(targets);
    throw error;
  }

  // Created targets this transaction has actually placed. `rollback()` unlinks
  // exactly these — a created target whose commit failed on EEXIST (someone
  // else's file got there first) is not ours to remove.
  const placed = new Set();
  const place = async (target) => {
    if (target.created) {
      await fsp.copyFile(target.staged, target.path, fs.constants.COPYFILE_EXCL);
      placed.add(target);
    } else {
      await fsp.rename(target.staged, target.path);
    }
  };
  const restore = async (target) => {
    if (target.created) {
      if (!placed.has(target)) return;
      await fsp.unlink(target.path).catch((error) => { if (error.code !== "ENOENT") throw error; });
      placed.delete(target);
    } else {
      await fsp.copyFile(target.backup, target.path);
    }
  };

  async function commit() {
    const changed = [];
    try {
      for (const [index, target] of targets.entries()) {
        await options.beforeReplace?.(index, target);
        await place(target);
        changed.push(target);
      }
      return changed.map((target) => target.layer);
    } catch (error) {
      try {
        for (const target of changed.reverse()) await restore(target);
      } catch (rollbackError) {
        const combined = new Error(`${error.message}; rollback failed: ${rollbackError.message}`);
        combined.code = "RecoveryRequired";
        throw combined;
      }
      throw error;
    }
  }

  async function rollback() {
    for (const target of targets) await restore(target);
  }

  async function cleanup() { await cleanupTargets(targets); }
  return { targets, skipped, commit, rollback, cleanup };
}

async function cleanupTargets(targets) {
  await Promise.all(targets.flatMap((target) => [target.staged, target.backup]
    .filter((file) => typeof file === "string")
    .map((file) => fsp.unlink(file).catch(() => {}))));
}

function readFrontmatterValue(text, key) {
  const fence = splitFrontmatter(text);
  if (!fence) return undefined;
  for (const line of fence.raw.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (match?.[1] === key) return parseScalar(match[2].trim());
  }
  return undefined;
}

function replaceFrontmatterValue(text, key, value) {
  if (!/^---\r?\n/.test(text)) throw httpError(409, "This document has no writable frontmatter");
  const fence = splitFrontmatter(text);
  if (!fence) throw httpError(409, "This document has malformed frontmatter");
  const { newline: nl } = fence;
  const before = fence.raw.split(/\r?\n/);
  const index = before.findIndex((line) => line.startsWith(`${key}:`));
  if (index === -1) throw httpError(409, `Frontmatter field ${key} no longer exists`);
  before[index] = `${key}: ${renderScalar(value)}`;
  return `---${nl}${before.join(nl)}${nl}---${fence.rest}`;
}

function parseScalar(value) {
  if (value.startsWith("[") && value.endsWith("]")) return value.slice(1, -1).split(",").map((part) => part.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
  return value.replace(/^['"]|['"]$/g, "");
}
function renderScalar(value) {
  if (Array.isArray(value)) return `[${value.map((item) => JSON.stringify(String(item))).join(", ")}]`;
  return JSON.stringify(String(value));
}
function stableScalar(value) { return JSON.stringify(value); }

// Replace the body of the section identified by `key`, keeping its heading.
// Mirrors the OKF parser's key derivation ({#anchor} or normalized heading).
// `refreshUpdatedTo` (YYYY-MM-DD) rewrites an authored `updated=` attr on that
// heading to the given date — the write makes the section current, and a stale
// authored date would otherwise outrank the truth in every date comparison. A
// heading without the attr is left byte-identical: the content-date fallback
// covers undated sections, and inventing an attr would claim an authored date
// nobody wrote.
export function replaceSection(text, key, newBody, { refreshUpdatedTo = null, filesLayer = false } = {}) {
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  const span = findSection(lines, key, { filesLayer: filesLayer && !splitFrontmatter(text) });
  if (!span) return { text, replaced: false };
  const { start, end } = span;
  const heading = refreshUpdatedTo ? refreshHeadingUpdated(lines[start], refreshUpdatedTo) : lines[start];
  const rebuilt = [
    ...lines.slice(0, start),
    heading,
    "",
    ...String(newBody).trimEnd().split("\n"),
    "",
    ...lines.slice(end),
  ];
  return { text: rebuilt.join(nl), replaced: true };
}

/** Return the trimmed body for a section, or null when the section is absent. */
export function readSectionBody(text, key, { plainText = false, filesLayer = false } = {}) {
  if (plainText) return key === "body" ? String(text).trim() : null;
  const lines = String(text).split(/\r?\n/);
  const span = findSection(lines, key, { filesLayer: filesLayer && !splitFrontmatter(String(text)) });
  return span ? lines.slice(span.start + 1, span.end).join("\n").trim() : null;
}

// The heading line holding `key` and the line its section ends before. Keys are
// counted the way the parsers count them: outside code fences, repeats suffixed.
// A files layer's plain markdown makes sections of `##` headings only, after a
// preamble that takes "overview" when it has content (parsePlainMarkdown).
function findSection(lines, key, { filesLayer }) {
  const inCode = createFenceTracker();
  const unique = createKeyAllocator();
  let start = -1;
  let titleSeen = false;
  let sections = 0;
  let preamble = false;
  for (let i = 0; i < lines.length; i += 1) {
    const fenced = inCode(lines[i]);
    const match = fenced ? null : matchHeadingLine(lines[i]);
    if (start !== -1) {
      if (!fenced && /^#{1,6}\s+/.test(lines[i])) return { start, end: i };
      continue;
    }
    if (filesLayer) {
      if (match?.level === 1 && !titleSeen) { titleSeen = true; continue; }
      if (match?.level !== 2) {
        if (sections === 0 && lines[i].trim() !== "") preamble = true;
        continue;
      }
      if (sections === 0 && preamble) unique("overview");
    } else if (!match) continue;
    sections += 1;
    if (unique(headingKey(match.text)) === key) start = i;
  }
  return start === -1 ? null : { start, end: lines.length };
}

function replacePlainTextBody(text, key, newBody) {
  if (key !== "body") return { text, replaced: false };
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  return { text: `${newBody}${text.endsWith("\n") ? nl : ""}`, replaced: true };
}

// Rewrite only the value of an `updated=` token inside the heading's first
// {...} attr group (the group the OKF parser reads), preserving its quote
// style. Anchor and every other attr stay byte-identical; a heading with no
// `updated=` token comes back untouched.
function refreshHeadingUpdated(headingLine, today) {
  const group = findAttrGroup(headingLine);
  if (!group) return headingLine;
  const attrs = headingLine.slice(group.start, group.end).replace(
    /(^\{|\s)(updated=)(['"]?)[^\s'"}]*(['"]?)/,
    (m, pre, kw, open, close) => `${pre}${kw}${open}${today}${close}`,
  );
  return headingLine.slice(0, group.start) + attrs + headingLine.slice(group.end);
}

function headingKey(headingText) {
  const brace = findAttrGroup(headingText);
  if (brace) {
    for (const tok of brace.inner.trim().split(/\s+/)) if (tok.startsWith("#")) return tok.slice(1).toLowerCase();
  }
  return normalizeHeading(headingText);
}

function toPosix(v) { return v.split(path.sep).join("/"); }
