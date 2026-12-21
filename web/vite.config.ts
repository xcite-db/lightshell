import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In development the client runs on Vite's port and proxies the WebSocket
// to a lightshell server on its default port, or the one named in LIGHTSHELL_PORT.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/ws': { target: `ws://127.0.0.1:${process.env.LIGHTSHELL_PORT ?? 7433}`, ws: true },
      // File contents for previews, and uploads, come over plain HTTP.
      '/fs': `http://127.0.0.1:${process.env.LIGHTSHELL_PORT ?? 7433}`,
      '/upload': `http://127.0.0.1:${process.env.LIGHTSHELL_PORT ?? 7433}`,
    },
  },
});
