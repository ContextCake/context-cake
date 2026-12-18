// The version the engine reports over MCP. A release build injects its own;
// a checkout uses the constant, which version.test.mjs holds to package.json.
export const PACKAGE_VERSION = "0.10.5";

export const ENGINE_VERSION = /^\d+\.\d+\.\d+$/.test(process.env.CONTEXTCAKE_RELEASE_VERSION ?? "")
  ? process.env.CONTEXTCAKE_RELEASE_VERSION
  : PACKAGE_VERSION;
