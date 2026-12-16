// OKF-local source adapter: reads an OKF bundle (git repo of markdown + YAML
// frontmatter) from disk. Owns all OKF parsing. Implements the source contract:
//   loadConcept(id) -> { frontmatter, sections } | null
//   listConceptIds() -> string[]
//   sync() -> drops the commit-date memo      close() -> noop

import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { resolveSettings, walkLimitsFrom } from "../settings.mjs";
import { runGit } from "./git-core.mjs";
import { splitFrontmatter } from "../frontmatter.mjs";
import { createFenceTracker, createKeyAllocator } from "../headings.mjs";

// A read-path memo of the layer's git history must not outlive the history —
// mcp-server is a session-lifetime process, so a boot-time snapshot would serve
// stale dates all session. Short enough to pick up local commits, long enough
// that a search sweep is one `git log`, not one per concept.
const HISTORY_TTL_MS = 30000;

// The most one document may weigh before a local layer stops reading it. There
// was no ceiling at all: a 500MB .md dropped into a vault was read whole into a
// JS string, on a read path the desktop app runs inside its own process. The
// github adapter has capped at 1MB since it was written; local layers were the
// gap. Shared with the file editor's MAX_EDITABLE_BYTES on purpose — a document
// too big to index is one the cascade will never read, so offering to edit it
// would misrepresent what saving it accomplishes.
export const MAX_DOC_BYTES = 2_000_000;

export function createOkfLocalSource({ name, level, root, limits = null }) {
  let history = null; // { at, promise } — see commitHistory
  // While a batch is pinned (an index pass sweeping every document), this
  // holds the one history promise the whole sweep reads. Without it the 30s
  // TTL expires MID-PASS on any vault that takes longer than that to read —
  // which a few thousand notes does — and the pass re-spawns three git
  // subprocesses plus a full `git log` every 30 seconds for its own duration.
  // The TTL stays exactly right for the other caller (mcp-server's live
  // per-request reads, where staleness is the concern).
  let pinnedHistory = null;
  let warned = false;

  function warnOnce(message) {
    if (warned) return;
    warned = true;
    console.error(`[okf-local source "${name}"] ${message}`); // stderr: stdout is the MCP protocol
  }

  // Memoize the PROMISE, never the map. Publishing a half-built map before the
  // await would let every concurrent reader find it empty, miss, and fall back
  // to the mtime — which is the precise wrong answer this whole path exists to
  // prevent, and mcp-server handles requests concurrently.
  function commitHistory() {
    if (pinnedHistory) return pinnedHistory;
    if (!history || Date.now() - history.at >= HISTORY_TTL_MS) {
      history = { at: Date.now(), promise: readHistory() };
    }
    return history.promise;
  }

  // A section date has to say when the CONTENT last changed. An okf-local
  // bundle is a git repo, and git does not preserve mtimes — clone, checkout
  // and pull all stamp the working tree with the operation time — so an mtime
  // would report "today" for a decision written years ago, in the one field the
  // product sells as the staleness signal. Read the commit history instead.
  //
  // Batched per generation, not per file: mcp-server sweeps loadConcept over
  // every id for search/list, so a per-file spawn is not affordable.
  async function readHistory() {
    const dates = new Map();
    // --git-path resolves even when the git dir is not ".git" (worktrees, GIT_DIR).
    const where = await runGit(root, ["rev-parse", "--git-path", "shallow"], { allowFailure: true, localOnly: true });
    if (!where.ok) {
      // A plain folder is a legitimate okf-local root, so "not a repository" is
      // not worth a word. Anything else — no git on PATH, a safe.directory
      // refusal — means dates silently degrade to mtimes, and that must be said
      // out loud or the layer just quietly starts claiming everything is new.
      if (!/not a git repository/i.test(where.stderr)) {
        warnOnce(`cannot read git history (${where.stderr}) — sections will fall back to file mtimes`);
      }
      return { dates, inRepo: false, tracked: null };
    }
    const boundary = readShallowBoundary(path.resolve(root, where.stdout));

    // %as is the AUTHOR date, not the committer date: git-core runs
    // `pull --rebase` as its standard divergence recovery, and a rebase rewrites
    // every committer date to now — which would re-date the whole bundle to
    // today on the very flow team-sync depends on. Author dates survive it.
    // --relative prints paths relative to this layer root, so a layer inside a
    // bigger repo needs no prefix arithmetic; `-- .` bounds the walk to it.
    // core.quotePath=false keeps non-ASCII paths literal so they match our keys.
    const log = await runGit(
      root,
      ["-c", "core.quotePath=false", "log", "--format=%x00%as%x00%H", "--name-only", "--relative", "--", "."],
      { allowFailure: true, localOnly: true },
    );
    // Inside a repo, a failed history read means the dates are unknown — NOT
    // that the mtime is now trustworthy. Returning an empty tracked set here
    // would date every doc today, the exact lie this path exists to prevent.
    if (!log.ok) {
      warnOnce(`cannot read commit dates (${log.stderr}) — sections in this layer will be undated`);
      return { dates, inRepo: true, tracked: null };
    }
    // Newest-first, so the first date seen for a path is its latest.
    let date = null;
    for (const line of log.stdout.split("\n")) {
      if (line.startsWith("\0")) {
        const [, authored, hash] = line.split("\0");
        // A shallow clone's boundary commit lists the ENTIRE tree as added at
        // the truncation date. Trusting it would date every untouched file to
        // the clone — mtime's lie by another route. Leave those paths undated.
        date = boundary.has(hash) ? null : authored;
      } else if (line !== "" && date && !dates.has(line)) {
        dates.set(line, date);
      }
    }
    // ls-files prints cwd-relative paths, matching the log's --relative keys.
    // Needed to tell "untracked, so the mtime is the true edit time" apart from
    // "tracked but the history could not date it", where the mtime is a lie.
    const listed = await runGit(root, ["-c", "core.quotePath=false", "ls-files"], { allowFailure: true, localOnly: true });
    if (!listed.ok) {
      warnOnce(`cannot list tracked files (${listed.stderr}) — undatable sections will be undated`);
    }
    return { dates, inRepo: true, tracked: listed.ok ? new Set(listed.stdout.split("\n").filter(Boolean)) : null };
  }

  async function documentDate(filePath) {
    const { dates, inRepo, tracked } = await commitHistory();
    const rel = toPosix(path.relative(root, filePath));
    const authored = dates.get(rel);
    if (authored) return authored;
    // Inside a repo with no date for this path, the mtime is a checkout time,
    // not an edit time. That covers a truncated history (shallow clone), a change
    // that only landed inside a merge commit, and a history we could not read at
    // all (tracked === null, so we cannot rule any of it out). None of them has
    // an honest date — say nothing rather than claim today.
    if (inRepo && (tracked === null || tracked.has(rel))) return null;
    // Untracked, or no repo at all: here the mtime IS the real edit time, the
    // same signal files.mjs uses for the plain folders it points at.
    try {
      // Async stat: this runs in the read path, and on the desktop app the
      // engine must never block its loop on the filesystem.
      return localDate((await fsp.stat(filePath)).mtime);
    } catch {
      return null; // vanished between read and stat — undated beats crashing the resolve
    }
  }

  return {
    name,
    level,
    async loadConcept(id) {
      const safeId = normalizeConceptId(id);
      const filePath = path.join(root, `${safeId}.md`);
      // Read through the checked real path, so the link cannot be swapped
      // between the containment check and the read.
      // The walk applies the same size ceiling, so it only fires here for a
      // live single-concept read.
      const file = await readFileInRoot(root, filePath, MAX_DOC_BYTES);
      if (file === null) return null; // missing, unreadable or too big: a miss, not a crash
      return withDocumentDate(parseConcept(file.content), await documentDate(filePath));
    },
    async listConceptIds({ signal = null, notes = null } = {}) {
      const files = await walkDocs(root, [".md"], limits, { signal, notes });
      return files.map((filePath) =>
        toPosix(path.relative(root, filePath)).replace(/\.md$/i, ""),
      );
    },
    /**
     * The listing with the change-detection fingerprint the walk already paid
     * for: [{ id, rel, ext, size, mtimeMs }]. The index's skip gate compares
     * these against the previous snapshot to carry unchanged documents
     * forward without re-reading them. Same walk, same order, same notes as
     * listConceptIds — an adapter must never disagree with itself about what
     * exists.
     */
    async listEntries({ signal = null, notes = null } = {}) {
      const entries = await walkDocEntries(root, [".md"], limits, { signal, notes });
      // The authored date belongs in the fingerprint, because a document's
      // date can move without the document moving: committing a note gives it
      // an authored date (and takes it out of the untracked/mtime branch)
      // while leaving the file byte-identical. Without this, a carried concept
      // would keep an mtime-derived date forever in a git-backed layer — the
      // exact substitution section-dating exists to prevent — and the stale
      // date would go on feeding conflict freshness.
      const { dates, inRepo, tracked } = await commitHistory();
      return entries.map((entry) => ({
        ...entry,
        id: entry.rel.replace(/\.md$/i, ""),
        authoredDate: dates.get(entry.rel)
          ?? (inRepo && (tracked === null || tracked.has(entry.rel)) ? null : undefined),
      }));
    },
    /**
     * Pin the git-history memo for the duration of a batch read (an index
     * pass). Returns a release function; releases are idempotent, and a batch
     * that forgets to release only pins until the next beginBatch. See the
     * pinnedHistory comment above for why the TTL alone is wrong mid-pass.
     */
    beginBatch() {
      const pinned = commitHistory();
      pinnedHistory = pinned;
      return () => {
        if (pinnedHistory === pinned) pinnedHistory = null;
      };
    },
    // withGitSync calls this after a pull that changed something — new commits
    // mean new dates, so the memo must not outlive them.
    sync() {
      history = null;
      pinnedHistory = null;
    },
    close() {},
  };
}

// ---- document dates --------------------------------------------------------

// The commits a shallow clone truncated at. Their diff is the whole tree, so
// their date describes the clone, not the content.
function readShallowBoundary(shallowFile) {
  try {
    return new Set(fs.readFileSync(shallowFile, "utf8").split("\n").filter(Boolean));
  } catch {
    return new Set(); // absent = a complete clone, the common case
  }
}

// Fills in section dates the document did not state. Explicit per-section attrs
// ({updated=}) stay authoritative; otherwise an OKF-level `updated` wins, then
// the adapter's document date (a commit date here and in github.mjs, an mtime
// for the plain folders files.mjs reads). Every adapter applies this — the same
// bytes must produce the same staleness metadata no matter which kind of layer
// read them. Kept out of parseConcept so callers that only want the literal
// document (promote.mjs, team-activity.mjs) are unaffected.
export function withDocumentDate(parsed, documentDate) {
  const fallback = parsed.frontmatter.updated ?? documentDate ?? null;
  return {
    ...parsed,
    sections: parsed.sections.map((section) => ({ ...section, updated: section.updated ?? fallback })),
  };
}

// A file's mtime is a local wall-clock event, so it has to be formatted in
// local time: toISOString() would file an edit made this evening under
// tomorrow's date. (API timestamps are real UTC instants — github.mjs formats
// those as UTC, correctly.)
export function localDate(when) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
}

// ---- OKF parsing (moved verbatim from resolver.mjs) ------------------------

export function parseConcept(content) {
  const { frontmatter, body } = parseFrontmatter(content);
  return { frontmatter, sections: parseSections(body) };
}

function parseSections(body) {
  const lines = body.split(/\r?\n/);
  const sections = [];
  let current = { key: "", heading: null, level: 0, lines: [], updated: null, override: null };
  const inCode = createFenceTracker();
  const unique = createKeyAllocator();
  for (const line of lines) {
    const match = inCode(line) ? null : matchHeadingLine(line);
    if (match) {
      pushSection(sections, current);
      const attrs = parseHeadingAttrs(match.text);
      const key = unique(attrs.key ?? normalizeHeading(match.text));
      current = { key, heading: line, level: match.level, lines: [], updated: attrs.updated, override: attrs.override };
    } else {
      current.lines.push(line);
    }
  }
  pushSection(sections, current);
  return sections;
}

// Shared with other adapters (files.mjs). `key` is null when the heading has
// no {#key} attr — callers pick their own fallback keying scheme.
export function parseHeadingAttrs(headingText) {
  const brace = findAttrGroup(headingText);
  let key = null;
  let updated = null;
  let override = null;
  if (brace) {
    for (const token of brace.inner.trim().split(/\s+/)) {
      if (token.startsWith("#")) key = token.slice(1).toLowerCase();
      else if (token.startsWith("updated=")) updated = token.slice(8).replace(/^['"]|['"]$/g, "");
      else if (token.startsWith("override=")) override = token.slice(9).replace(/^['"]|['"]$/g, "");
    }
  }
  return { key, updated, override };
}

function pushSection(sections, section) {
  const hasContent = section.lines.some((line) => line.trim() !== "");
  if (section.heading === null && !hasContent) return;
  // One contiguous string per section, not one string per line — the parse
  // accumulates lines locally, but what a snapshot RETAINS must be the cheap
  // shape (see sections.mjs). The join happens exactly once, here.
  const { lines, ...rest } = section;
  sections.push({ ...rest, text: lines.join("\n") });
}

// Shared with other adapters (files.mjs): section keys must derive identically
// across adapters or same-heading sections stop merging between layer kinds.
export function normalizeHeading(text) {
  return stripAttrGroups(text).trim().toLowerCase().replace(/\s+/g, " ");
}

// Heading parsing runs on every line of every indexed document, so none of it
// may backtrack. `/^(#{1,6})\s+(.+?)\s*$/` spent minutes on one line of spaces
// ending in a lone `\r`, and `/\{[^}]*\}/` rescanned to the end of the line
// from every unclosed `{`. These scanners return what those regexes matched;
// tests/heading-scan.test.mjs holds them to it.

/** `{ level, text }` for an ATX heading line, with `text` trimmed, or null. */
export function matchHeadingLine(line) {
  let level = 0;
  while (level < 7 && line[level] === "#") level += 1;
  if (level < 1 || level > 6 || !/\s/.test(line[level] ?? "")) return null;
  const rest = line.slice(level);
  const text = rest.trim();
  // The regex's `.+?` never crossed a line terminator, and needed one
  // character that wasn't one even when the heading was only whitespace.
  if (text === "") return /[^\n\r\u2028\u2029]/.test(rest.slice(1)) ? { level, text } : null;
  return /[\n\r\u2028\u2029]/.test(text) ? null : { level, text };
}

/** The first `{...}` group at or after `from` — its bounds and inner text — or null. */
export function findAttrGroup(text, from = 0) {
  const open = text.indexOf("{", from);
  const close = open === -1 ? -1 : text.indexOf("}", open + 1);
  return close === -1 ? null : { start: open, end: close + 1, inner: text.slice(open + 1, close) };
}

/** `text` with every `{...}` group removed. */
export function stripAttrGroups(text) {
  let out = "";
  let from = 0;
  for (let group = findAttrGroup(text); group; group = findAttrGroup(text, from)) {
    out += text.slice(from, group.start);
    from = group.end;
  }
  return out + text.slice(from);
}

function parseFrontmatter(content) {
  const fence = splitFrontmatter(content);
  if (!fence) return { frontmatter: {}, body: content };
  const body = fence.rest.replace(/^\r?\n/, "");
  const frontmatter = {};
  for (const line of fence.raw.trim().split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) continue;
    frontmatter[match[1]] = parseYamlScalar(match[2].trim());
  }
  return { frontmatter, body };
}

function parseYamlScalar(value) {
  if (value.startsWith("[") && value.endsWith("]")) {
    return value.slice(1, -1).split(",").map((p) => p.trim().replace(/^['"]|['"]$/g, "")).filter(Boolean);
  }
  return value.replace(/^['"]|['"]$/g, "");
}

export function normalizeConceptId(value) {
  const normalized = path.posix.normalize(String(value).replace(/\\/g, "/").replace(/\.md$/i, ""));
  if (isTraversal(normalized)) throw new Error(`Invalid concept ID: ${value}`);
  return normalized;
}

// A concept id must stay within its layer root — reject any path-traversal form:
// a bare ".." (no trailing slash), a trailing "/..", and absolute paths. The guard
// is self-contained (does not rely on the caller using path.join over path.resolve).
export function isTraversal(normalized) {
  return (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("/") ||
    normalized.startsWith("../") ||
    normalized.includes("/../") ||
    normalized.endsWith("/..")
  );
}

// ---- shared bounded walk ----------------------------------------------------
//
// One async walker for every disk-backed adapter (okf-local, files, and the
// service's add-time folder probe). Async so a big tree never monopolizes its
// process's event loop. The desktop runs this work in an isolated utility
// process, keeping it off the Electron UI thread. Bounded so a folder that is
// too large to be a context layer (a home directory, a monorepo checkout)
// fails fast with an actionable message instead of grinding for minutes.
// Same skip posture as before: dot-entries and node_modules are skipped, and
// symlinks are never followed (Dirent.isDirectory/isFile are false for them).
//
// The caps are user-facing settings (settings.mjs): the manifest's `settings`
// block wins, the environment is the fallback, and callers that already know
// the effective settings pass `limits` explicitly.

export function defaultWalkLimits() {
  return walkLimitsFrom(resolveSettings({}));
}

// Both walks below are one long await from a caller's point of view, so a
// cancelled index would otherwise keep scanning to the end — and a layer that
// churns would accumulate one abandoned walk per cancelled job. Checked per
// directory rather than per entry: a readdir is the unit of work, and the
// signal's own reason carries why (superseded, timed out) to whoever awaits.
function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new Error("Walk cancelled");
}

/**
 * Cheap "does this folder hold any documents?" check for the add-source form.
 * Stops at the first hit and at a small scan ceiling, so it answers in
 * milliseconds on a normal folder and stays bounded on a huge one. Never
 * throws on size — being too big is an indexing outcome, not a form error.
 */
// The default probe ceiling used to be 4,000 — coincidentally the size of a
// real vault whose first 4,000 scanned entries were all attachments, so the
// add form answered "no documents found" about a folder full of them. 25,000
// readdir entries is still milliseconds, and the 5s probe deadline
// (control/sources.mjs) bounds the pathological case either way.
export async function probeDocs(root, extensions, maxEntries = 25_000, { signal = null } = {}) {
  let scanned = 0;
  const stack = [root];
  while (stack.length > 0) {
    throwIfAborted(signal);
    const current = stack.pop();
    let dirents;
    try { dirents = await fsp.readdir(current, { withFileTypes: true }); } catch { continue; }
    for (const dirent of dirents) {
      if (dirent.name.startsWith(".") || dirent.name === "node_modules") continue;
      if (++scanned > maxEntries) return { found: false, scanned, complete: false };
      if (dirent.isDirectory()) stack.push(path.join(current, dirent.name));
      else if (dirent.isFile() && extensions.some((ext) => dirent.name.endsWith(ext))) {
        return { found: true, scanned, complete: true };
      }
    }
  }
  return { found: false, scanned, complete: true };
}

/**
 * Every indexable document under `root`, bounded by the walk limits.
 *
 * `notes` is an optional collector — { skipped: [], unreadable: [] } — that the
 * walk appends to. It is passed in rather than returned because the wrappers a
 * layer may be built with (withGitSync) forward their options argument but
 * return their own object, so a collector reaches the walk where an extra
 * return value or an adapter method would not. Both lists describe documents
 * the caller is NOT getting, and both used to be silent: an unreadable subtree
 * produced a source that reported "ok" with quietly missing content.
 */
export async function walkDocs(root, extensions, limits = null, options = {}) {
  const entries = await walkDocEntries(root, extensions, limits, options);
  return entries.map((entry) => entry.path);
}

// How many dirents one directory may contribute before the walk checks its
// abort signal and yields the event loop. A flat vault — every note in one
// folder, the default Obsidian shape — used to make that whole directory one
// uninterruptible unit: the per-directory abort check never ran again, and a
// timed-out walk kept scanning to the end.
const WALK_BREATH_EVERY = 200;
// Stat batches per chunk, not per directory: Promise.all over a 4,000-entry
// folder is 4,000 in-flight syscalls and one long uninterruptible await.
const WALK_STAT_CHUNK = 64;
const walkYield = () => new Promise((resolve) => setImmediate(resolve));

/**
 * walkDocs with the metadata the walk already paid for: one entry per
 * indexable document — { path, rel, ext, size, mtimeMs }, sorted by path.
 * The stat that enforces MAX_DOC_BYTES is the same stat that yields size and
 * mtime, which is what makes a change-detection fingerprint free at walk time
 * (the incremental index's skip gate reads these fields).
 */
export async function walkDocEntries(root, extensions, limits = null, { signal = null, notes = null } = {}) {
  if (!root) return [];
  const { maxFiles, maxEntries } = { ...defaultWalkLimits(), ...(limits ?? {}) };
  const entries = [];
  let scanned = 0;
  let hiddenSkipped = 0;
  let sinceBreath = 0;
  // The document cap TRUNCATES, it does not throw: a folder with more notes
  // than the cap is a normal thing to point the app at, and "here are the
  // first N, visibly marked partial" beats an error row with nothing behind
  // it. The SCAN cap below still throws — blowing through 150k directory
  // entries means the user pointed at a home directory, and no prefix of
  // that is an answer worth serving.
  let truncated = false;
  const stack = [root];
  while (stack.length > 0 && !truncated) {
    throwIfAborted(signal);
    const current = stack.pop();
    let dirents;
    try {
      dirents = await fsp.readdir(current, { withFileTypes: true });
    } catch (err) {
      // The layer ROOT failing to read is a different fact from an ordinary
      // subdirectory going missing mid-walk: the root is the whole source, so
      // losing it means there is nothing left behind this layer at all — not
      // the empty-folder answer a deleted vault used to get, indistinguishable
      // from one that was simply never populated.
      if (current === root && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
        throw new Error(`Layer folder no longer exists: ${root}`);
      }
      // Skipping is still right for everything else — one locked or vanished
      // subfolder must not fail the whole layer — but a folder we are not
      // ALLOWED to read is a different fact from a folder with nothing in it,
      // and only one of them is worth saying.
      if (err.code === "EACCES" || err.code === "EPERM") {
        notes?.unreadable.push({ rel: relTo(root, current), code: err.code });
      }
      continue;
    }
    const candidates = [];
    for (const dirent of dirents) {
      if (++sinceBreath >= WALK_BREATH_EVERY) {
        sinceBreath = 0;
        throwIfAborted(signal);
        await walkYield();
      }
      if (dirent.name.startsWith(".")) { hiddenSkipped += 1; continue; }
      if (dirent.name === "node_modules") continue;
      scanned += 1;
      if (scanned > maxEntries) {
        throw new Error(
          `This folder is too large to index (scanned over ${maxEntries.toLocaleString("en-US")} entries). ` +
            `Choose a more specific folder, such as your notes or docs directory.`,
        );
      }
      const fullPath = path.join(current, dirent.name);
      if (dirent.isDirectory()) stack.push(fullPath);
      else {
        const ext = extensions.find((candidate) => dirent.name.endsWith(candidate));
        if (ext && dirent.isFile()) candidates.push({ path: fullPath, ext });
      }
    }
    // One stat per candidate, batched in bounded chunks rather than one
    // directory-wide Promise.all, so a flat vault costs rounds of parallel
    // syscalls with abort checks between them instead of one long await.
    for (let start = 0; start < candidates.length && !truncated; start += WALK_STAT_CHUNK) {
      throwIfAborted(signal);
      const chunk = candidates.slice(start, start + WALK_STAT_CHUNK);
      const stats = await Promise.all(chunk.map((c) => fileStat(c.path)));
      for (let i = 0; i < chunk.length; i += 1) {
        const stat = stats[i];
        if (stat === null) continue; // vanished between readdir and stat
        if (stat.size > MAX_DOC_BYTES) {
          notes?.skipped.push({ rel: relTo(root, chunk[i].path), bytes: stat.size });
          continue;
        }
        if (entries.length >= maxFiles) {
          truncated = true;
          if (notes) notes.truncated = { cap: maxFiles };
          break;
        }
        entries.push({
          path: chunk[i].path,
          rel: toPosix(path.relative(root, chunk[i].path)),
          ext: chunk[i].ext,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
        });
      }
    }
  }
  // A skip an entry never mentions is a skip nobody can act on. Counted, not
  // itemized — one number per source is enough to say "this is deliberate",
  // and the walk never descends into a dot-dir to name what is inside it.
  if (notes) notes.hidden = (notes.hidden ?? 0) + hiddenSkipped;
  return entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

async function fileStat(filePath) {
  try {
    const stat = await fsp.stat(filePath);
    return { size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

/**
 * The real path of filePath when it stays inside root, else null. The walk
 * skips symlinks; loadConcept takes an id from its caller, so it checks too.
 * A link that stays inside the root still resolves.
 */
export async function realPathInRoot(root, filePath) {
  let realRoot;
  let real;
  try {
    [realRoot, real] = await Promise.all([fsp.realpath(root), fsp.realpath(filePath)]);
  } catch {
    return null; // missing or unreadable: the caller's miss
  }
  // relative(), not a prefix test: a root of "/" or "D:\\" already ends in a
  // separator, and root + sep would refuse every file under it.
  const rel = path.relative(realRoot, real);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)) ? real : null;
}

/**
 * `{ content, stat }` for a file inside root, or null. The bytes come from the
 * descriptor that was checked: after opening, the path must still resolve to
 * the same place and the same file, so swapping a link in between the check and
 * the read is a miss. Sized before reading, so an oversized file is never
 * allocated. `afterCheck` is a test seam for that swap.
 */
export async function readFileInRoot(root, filePath, maxBytes, { afterCheck = null } = {}) {
  const real = await realPathInRoot(root, filePath);
  if (real === null) return null;
  await afterCheck?.();
  let handle = null;
  try {
    // NONBLOCK: a pipe swapped in must not hang the open.
    handle = await fsp.open(real, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.size > BigInt(maxBytes)) return null;
    if (await realPathInRoot(root, real) !== real) return null;
    const named = await fsp.stat(real, { bigint: true });
    if (named.dev !== opened.dev || named.ino !== opened.ino) return null;
    return { content: await handle.readFile("utf8"), stat: await handle.stat() };
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

function relTo(root, target) {
  return toPosix(path.relative(root, target)) || ".";
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}
