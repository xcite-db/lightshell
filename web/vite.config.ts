import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

// In development the client runs on Vite's port and proxies the WebSocket
// to a lightshell server on its default port.
export default defineConfig({
  plugins: [react()],
  server: {
    proxy: {
      '/ws': { target: 'ws://127.0.0.1:7433', ws: true },
    },
  },
});
