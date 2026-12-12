import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// Dev-only proxy targets. Override with env vars when your servers live elsewhere.
const GANYMEDE = process.env.JOVIAL_GANYMEDE_URL ?? 'http://localhost:4800'
const SYNC = process.env.JOVIAL_SYNC_URL ?? 'http://localhost:4810'
// The token is injected by the dev proxy only; it is never bundled into the app.
const TOKEN = process.env.JOVIAL_DEV_TOKEN

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: GANYMEDE, changeOrigin: true },
      '/data': { target: GANYMEDE, changeOrigin: true },
      '/sync': {
        target: SYNC,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/sync/, ''),
        headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {},
      },
    },
  },
})
