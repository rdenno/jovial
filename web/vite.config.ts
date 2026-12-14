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
    // Dev only: lets the Dockerised Playwright browsers reach the dev server (run vite with --host).
    allowedHosts: ['host.docker.internal'],
    proxy: {
      '/api': { target: GANYMEDE, changeOrigin: true },
      '/data': { target: GANYMEDE, changeOrigin: true },
      // YouTube media (videos, thumbnails) and lower-quality HLS: must come before /media and /hls.
      '/media/youtube': {
        target: SYNC,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/media\/youtube/, '/v1/media/youtube'),
        headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {},
      },
      '/hls/youtube': {
        target: SYNC,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/hls\/youtube/, '/v1/hls/youtube'),
        headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {},
      },
      // jovial-server's media route (patched MP4 headers); the real proxy maps /media/ the same way.
      '/media': {
        target: SYNC,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/media/, '/v1/media/ganymede'),
        headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {},
      },
      // jovial-server's on-demand 360p / audio-only HLS transcodes; the real proxy maps /hls/ the same way.
      '/hls': {
        target: SYNC,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/hls/, '/v1/hls/ganymede'),
        headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {},
      },
      '/sync': {
        target: SYNC,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/sync/, ''),
        headers: TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {},
      },
    },
  },
})
