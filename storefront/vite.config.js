import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwind from '@tailwindcss/vite';
import { fileURLToPath } from 'node:url';
import { thirdPartyNotices } from './third-party-notices.js';

const gateway = process.env.GATEWAY_URL || 'http://127.0.0.1:8080';
export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  plugins: [react(), tailwind(), thirdPartyNotices()],
  server: {
    host: '127.0.0.1', port: 5173, strictPort: true,
    proxy: { '/api/': gateway }
  }
});
