import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import pkg from './package.json' with { type: 'json' }

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  // MAGI's version (web/package.json), shown on the Info page.
  define: { __MAGI_VERSION__: JSON.stringify(pkg.version) },
  // /api: the MAGI server (server/). /live: the throwaway bridge in prototypes/live-magi-throwaway, until it is retired.
  // The dev page may not be framed by another page (clickjacking), like the MAGI server's own pages.
  server: {
    proxy: { '/api': 'http://127.0.0.1:5175', '/live': 'http://127.0.0.1:5174' },
    headers: { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" },
  },
})
