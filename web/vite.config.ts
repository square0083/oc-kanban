import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'

const target = process.env.ORCA_BOARD_URL || 'http://127.0.0.1:4317'

export default defineConfig({
  root: path.resolve('web'),
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': { target, changeOrigin: false },
      '/healthz': { target, changeOrigin: false }
    }
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true
  }
})
