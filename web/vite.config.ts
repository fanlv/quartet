import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const localMemory = process.env.LOCAL_MEMORY?.trim()
const certsDir = (process.env.SOPHIA_CERTS_DIR ?? process.env.QUARTET_CERTS_DIR)?.trim()
  || (localMemory ? path.join(localMemory, 'apps', 'fanlv.fun') : '')
const certPath = path.resolve(__dirname, '..', certsDir, 'cert.pem')
const keyPath = path.resolve(__dirname, '..', certsDir, 'key.pem')
const enableHTTPS = ['1', 'true', 'yes'].includes((process.env.SOPHIA_ENABLE_HTTPS ?? process.env.QUARTET_ENABLE_HTTPS ?? '').trim().toLowerCase())
const e2eBackendURL = process.env.VITE_E2E_BACKEND_URL?.trim()
const e2ePortRaw = process.env.VITE_E2E_PORT?.trim()
const viteCacheDir = process.env.VITE_CACHE_DIR?.trim()
const buildOutDir = process.env.VITE_BUILD_OUT_DIR?.trim() || '../static'
const isE2EMode = Boolean(e2eBackendURL || e2ePortRaw)
const useHTTPS = !isE2EMode && enableHTTPS && certsDir !== ''
  && fs.existsSync(certPath) && fs.existsSync(keyPath)
const e2ePort = (() => {
  if (!e2ePortRaw) {
    return undefined
  }
  const port = Number(e2ePortRaw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid VITE_E2E_PORT: ${e2ePortRaw}`)
  }
  return port
})()

export default defineConfig(({ command }) => ({
  plugins: [react()],
  ...(viteCacheDir ? { cacheDir: viteCacheDir } : {}),
  // Production build (`vite build`) output. The backend serves this directory
  // as the web UI root, so it goes to the repo root `static/` (one level up
  // from this `web/` root). emptyOutDir clears it before each build and, since
  // it sits outside the vite root, also silences Vite's out-of-root warning.
  // Only affects `vite build`; the dev server (`npm run dev`) is untouched.
  build: {
    outDir: buildOutDir,
    emptyOutDir: true,
  },
  server: {
    host: '0.0.0.0',
    port: e2ePort ?? (useHTTPS ? 443 : 5173),
    strictPort: true,
    headers: {
      'Cache-Control': 'no-store',
    },
    ...(command === 'serve' && useHTTPS && {
      https: {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
      },
    }),
    allowedHosts: ['.fanlv.fun'],
    fs: {
      deny: ['.env', '.env.*', '*.{crt,pem}', '*.key', '**/.git/**', '/etc/**'],
    },
    proxy: {
      '^/api/v1/terminal/': {
        target: e2eBackendURL || 'http://localhost:8090',
        ws: true,
        // Preserve the browser-facing Host for the WebSocket Origin check.
        changeOrigin: false,
      },
      '/api': {
        target: e2eBackendURL || 'http://localhost:8090',
        changeOrigin: true,
      },
    },
  },
}))
