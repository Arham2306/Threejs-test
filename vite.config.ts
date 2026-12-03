import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 3100,
    strictPort: false,
    host: '127.0.0.1',
  },
  build: {
    target: 'es2022',
    chunkSizeWarningLimit: 2000,
  },
});
