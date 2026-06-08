import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [react()],
  server: {
    allowedHosts: ['track.jasonmrowe.com'],
    host: true,   // optional — only if you also want LAN access (binds 0.0.0.0)
    proxy: {
      '/api': 'http://localhost:3001',
    }
  },
})