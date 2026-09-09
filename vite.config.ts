import { defineConfig } from 'vite';
export default defineConfig(({ mode }) => ({
  clearScreen: false,
  server: { host: '127.0.0.1', port: 1420, strictPort: true, ...(mode === 'verification' ? { proxy: { '/__test': 'http://127.0.0.1:1421' } } : {}) },
  build: { target: 'es2022' },
}));
