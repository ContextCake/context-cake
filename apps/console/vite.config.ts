import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import desktopPackage from '../desktop/package.json' with { type: 'json' }

// `--mode live` (build:live) is the build the Mac app and playground serve. They
// read an engine, so the demo snapshot is swapped for an empty file.
const noDemo = fileURLToPath(new URL('./src/no-demo.json', import.meta.url))

export default defineConfig(({ mode }) => ({
  plugins: [react()],
  resolve: {
    alias: mode === 'live' ? [{ find: /^\.\/generated\/demo-(cascade|files)\.json$/, replacement: noDemo }] : [],
  },
  server: { host: true, port: 5173 },
  // The renderer has no independent product version. Both the hosted Web Demo
  // and packaged app identify with the coordinated desktop release version.
  define: { __APP_VERSION__: JSON.stringify(desktopPackage.version) },
}))
