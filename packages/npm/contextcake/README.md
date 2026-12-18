# ContextCake CLI

The supported Node 22+ command-line distribution of ContextCake. It has no
runtime dependencies, lifecycle scripts, or account requirement.

On a fresh interactive `contextcake init`, the CLI can ask to share a weekly
retrieval count. After the notice and choice, the first successful retrieval
each UTC week downloads a small GitHub release asset for the npm version and
platform. Set `CONTEXTCAKE_NO_METRICS=1` in the CLI or MCP environment to
disable it. See [what ContextCake sends](https://contextcake.com/docs/reference/updates-and-privacy/).

```sh
npx contextcake@<version> --help
contextcake init
contextcake mcp --manifest /absolute/path/to/manifest.json
contextcake help --json   # the machine-readable command contract
```

For the signed Mac app and other verified install methods, visit
<https://contextcake.com/install>.
