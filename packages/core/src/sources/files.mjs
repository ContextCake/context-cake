// Files source adapter: points at ANY plain directory of docs (.md/.mdx/.txt)
// and turns it into a context layer — no OKF authoring required. Markdown with
// YAML frontmatter gets full OKF parsing (delegated to okf-local); everything
// else gets synthesized frontmatter and sections. Implements the source contract:
//   loadConcept(id) -> { frontmatter, sections } | null
//   listConceptIds() -> string[]
//   close() -> noop

import fsp from "node:fs/promises";
import path from "node:path";
import { splitFrontmatter } from "../frontmatter.mjs";
import { createFenceTracker, createKeyAllocator } from "../headings.mjs";
import {
  parseConcept, parseHeadingAttrs, normalizeConceptId, normalizeHeading,
  matchHeadingLine, stripAttrGroups, walkDocs, walkDocEntries, withDocumentDate, localDate, MAX_DOC_BYTES, realPathInRoot,
} from "./okf-local.mjs";

// loadConcept resolution order on id collision (e.g. notes.md + notes.txt).
export const FILES_EXTENSIONS = Object.freeze([".md", ".mdx", ".txt"]);

// Remote adapters ingest the same document shapes through parseDocument.
// Keep the shared name for those adapters and the settings-facing name used
// by the local service as aliases of one immutable precedence list.
export const DOC_EXTENSIONS = FILES_EXTENSIONS;

export function createFilesSource({ name, level, root, limits = null }) {
  return {
    name,
    level,
    /**
     * `hint.ext` names the extension the walk already matched for this id, so
     * an index pass costs one stat+read instead of trying the precedence list
     * (a `.txt` document paid two ENOENT stats per load without it). Live
     * single-concept reads pass no hint and keep the full fallback walk.
     */
    async loadConcept(id, { ext: extHint = null } = {}) {
      let safeId;
      try {
        safeId = normalizeConceptId(id); // throws on traversal (isTraversal guard)
      } catch {
        return null; // an arbitrary folder is user-facing — a bad id is a miss, not a crash
      }
      const order = extHint && FILES_EXTENSIONS.includes(extHint)
        ? [extHint, ...FILES_EXTENSIONS.filter((known) => known !== extHint)]
        : FILES_EXTENSIONS;
      for (const ext of order) {
        const filePath = path.join(root, `${safeId}${ext}`);
        // A link out of the root is a miss, like okf-local (see realPathInRoot).
        const realFile = await realPathInRoot(root, filePath);
        if (realFile === null) continue;
        let stat;
        try {
          stat = await fsp.stat(realFile);
        } catch {
          continue; // missing under this extension — try the next one
        }
        // Stat first, then read: an oversized document must never be allocated.
        // Falling through to the next extension rather than returning is what
        // keeps this consistent with the walk, which drops only the one file
        // over the cap and leaves any sibling under another extension listed.
        if (stat.size > MAX_DOC_BYTES) continue;
        let content;
        try {
          content = await fsp.readFile(realFile, "utf8");
        } catch {
          continue;
        }
        // localDate, not toISOString: dates are local-calendar days everywhere
        // else in the engine, and UTC slicing shifts them a day near midnight.
        return parseFile(content, localDate(stat.mtime), path.basename(filePath, ext), ext);
      }
      return null;
    },
    async listConceptIds({ signal = null, notes = null } = {}) {
      const files = await walkDocs(root, FILES_EXTENSIONS, limits, { signal, notes });
      const ids = files.map((filePath) =>
        toPosix(path.relative(root, filePath)).replace(/\.(md|mdx|txt)$/, ""),
      );
      return [...new Set(ids)];
    },
    /**
     * The fingerprinted listing (see okf-local's listEntries). An id collision
     * (notes.md + notes.txt) keeps the entry loadConcept's precedence order
     * would win, so the fingerprint always describes the file actually read.
     */
    async listEntries({ signal = null, notes = null } = {}) {
      const walked = await walkDocEntries(root, FILES_EXTENSIONS, limits, { signal, notes });
      const byId = new Map();
      for (const entry of walked) {
        const id = entry.rel.replace(/\.(md|mdx|txt)$/, "");
        const existing = byId.get(id);
        if (!existing || FILES_EXTENSIONS.indexOf(entry.ext) < FILES_EXTENSIONS.indexOf(existing.ext)) {
          byId.set(id, { ...entry, id });
        }
      }
      return [...byId.values()];
    },
    close() {},
  };
}

// Takes bytes rather than a path: the caller already read the file
// asynchronously, and the read path must not block the event loop.
function parseFile(content, mtime, stem, ext) {
  return parseDocument({ content, stem, updated: mtime, ext });
}

// The document-shape rules, independent of where the bytes came from. Remote
// adapters call this with their own `updated` (a commit date rather than an
// mtime) so a GitHub-hosted CLAUDE.md and a local one resolve identically.
export function parseDocument({ content, stem, updated, ext = ".md" }) {
  if (ext === ".txt") return parsePlainText(content, stem, updated);
  // Undated sections inherit the OKF-level date, then this adapter's document
  // date — same rule okf-local applies, so structured docs never lose the
  // per-document staleness metadata that plain documents receive.
  if (hasFrontmatter(content)) return withDocumentDate(parseConcept(content), updated);
  return parsePlainMarkdown(content, stem, updated);
}

// Same fence detection okf-local's parseFrontmatter uses, LF or CRLF.
function hasFrontmatter(content) {
  return splitFrontmatter(content) !== null;
}

// Plain markdown (no frontmatter): first H1 becomes the title (not a section),
// `##` headings delimit sections (deeper headings stay inside their section),
// anything before the first `##` is "overview". OKF heading attrs still win
// when present ({#key updated= override=}); otherwise key = normalizeHeading
// (okf-local's scheme — adapters must derive keys identically or sections stop
// merging across layer kinds) and updated = mtime.
function parsePlainMarkdown(content, stem, mtime) {
  let title = null;
  const sections = [];
  let current = { key: "overview", heading: null, level: 0, lines: [], updated: mtime, override: null };
  const inCode = createFenceTracker();
  const unique = createKeyAllocator();
  for (const line of content.split(/\r?\n/)) {
    const heading = inCode(line) ? null : matchHeadingLine(line);
    if (heading?.level === 1 && title === null) {
      title = stripAttrGroups(heading.text).trim();
      continue;
    }
    if (heading?.level === 2) {
      // A preamble that survives owns "overview", so a later `## Overview` cannot.
      if (pushPlainSection(sections, current) && current.heading === null) unique(current.key);
      const attrs = parseHeadingAttrs(heading.text);
      current = {
        key: unique(attrs.key ?? normalizeHeading(heading.text)),
        heading: line,
        level: 2,
        lines: [],
        updated: attrs.updated ?? mtime,
        override: attrs.override,
      };
    } else {
      current.lines.push(line);
    }
  }
  pushPlainSection(sections, current);
  if (sections.length === 1 && sections[0].heading === null) sections[0].key = "body";
  return { frontmatter: { type: "document", title: title ?? stem }, sections };
}

function parsePlainText(content, stem, mtime) {
  const sections = [];
  pushPlainSection(sections, { key: "body", heading: null, level: 0, lines: content.split(/\r?\n/), updated: mtime, override: null });
  return { frontmatter: { type: "document", title: stem }, sections };
}

// Same posture as okf-local's pushSection: drop a heading-less section with no
// content — and the same retained shape: one contiguous string, never a line
// array (sections.mjs).
function pushPlainSection(sections, section) {
  const hasContent = section.lines.some((line) => line.trim() !== "");
  if (section.heading === null && !hasContent) return false;
  const { lines, ...rest } = section;
  sections.push({ ...rest, text: lines.join("\n") });
  return true;
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}
