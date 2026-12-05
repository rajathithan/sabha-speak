import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// Override with BACKEND_PORT=8010 npm run dev if 8000 is taken.
const backend = `localhost:${process.env.BACKEND_PORT || 8000}`

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5175,
    strictPort: true,
    proxy: {
      '/ws': { target: `ws://${backend}`, ws: true },
      '/api': `http://${backend}`,
    },
  },
})
