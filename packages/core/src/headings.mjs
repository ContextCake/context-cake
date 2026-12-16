// The two rules every heading reader shares: a `#` line inside a fenced code
// block is not a heading, and a repeated section key must not hide the section
// that repeats it. Section parsers (okf-local, files, mcp) and the file editor
// (layer-files) must agree on both, or a write lands in a different section
// from the one that was read.

/**
 * Returns `inCode(line)`, to be called once per line in document order: true
 * for a fence delimiter and for everything between a pair. A fence closes only
 * on the same character, at least as long as it opened, with nothing after it.
 */
export function createFenceTracker() {
  let open = null; // the opening run, e.g. "```" or "~~~~"
  return (line) => {
    const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (!match) return open !== null;
    const run = match[1];
    const rest = line.slice(match[0].length);
    if (open === null) {
      // A backtick fence's info string cannot hold a backtick: "```a```" is inline code.
      if (run[0] === "`" && rest.includes("`")) return false;
      open = run;
    } else if (run[0] === open[0] && run.length >= open.length && rest.trim() === "") {
      open = null;
    }
    return true;
  };
}

/** Returns `unique(key)`: the key itself the first time, then `key~2`, `key~3`. */
export function createKeyAllocator() {
  const used = new Set();
  return (key) => {
    let candidate = key;
    for (let n = 2; used.has(candidate); n += 1) candidate = `${key}~${n}`;
    used.add(candidate);
    return candidate;
  };
}
