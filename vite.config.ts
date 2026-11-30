import { defineConfig } from 'vite';
export default defineConfig(({ mode }) => ({
  clearScreen: false,
  server: {
    host: '127.0.0.1',
    port: mode === 'verification' ? Number(process.env.JOTMORI_TEST_UI_PORT || 1420) : 1420,
    strictPort: true,
    watch: mode === 'verification'
      ? null
      : { ignored: ['**/target/**', '**/artifacts/**', '**/test-results/**', '**/crates/**', '**/src-tauri/**'] },
    ...(mode === 'verification' ? { proxy: { '/__test': `http://127.0.0.1:${process.env.JOTMORI_TEST_BRIDGE_PORT || 1421}` } } : {}),
  },
  build: { target: 'es2022' },
}));
