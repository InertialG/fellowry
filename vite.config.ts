import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  root: 'web',
  plugins: [react(), tailwindcss()],
  build: { outDir: '../dist', emptyOutDir: true },
  server: {
    host: '127.0.0.1',
    // 服务端会核对 Host，代理时改写为目标地址。
    proxy: { '/api': { target: 'http://127.0.0.1:4310', changeOrigin: true } },
  },
})
