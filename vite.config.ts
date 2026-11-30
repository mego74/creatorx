import { fileURLToPath } from 'node:url'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

const at = (p: string) => fileURLToPath(new URL(p, import.meta.url))
const apiPort = Number(process.env.API_PORT ?? 8787)

export default defineConfig({
  root: at('./web'),
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: { '@': at('./web/src'), '@shared': at('./shared') },
  },
  server: {
    port: Number(process.env.WEB_PORT ?? 5173),
    strictPort: true,
    fs: { allow: [at('.')] },
    proxy: {
      '/api': { target: `http://127.0.0.1:${apiPort}`, changeOrigin: false },
    },
  },
  build: {
    outDir: at('./dist/web'),
    emptyOutDir: true,
  },
})
