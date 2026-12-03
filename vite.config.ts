import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';

// Validate identical locale key sets and emit en-US values in zh-CN key order in production builds,
// avoiding ~3.5 KB of duplicated property names while keeping keyed source files for translators.
function compactLocaleTables(): Plugin {
  const enPath = resolve(__dirname, 'src/i18n/en-US.ts').replaceAll('\\', '/');
  const zhPath = resolve(__dirname, 'src/i18n/zh-CN.ts');
  const extract = (file: string) => {
    const src = readFileSync(file, 'utf8');
    const eq = src.search(/=\s*\{/);
    const start = src.indexOf('{', eq);
    const body = src.slice(start, src.lastIndexOf('}') + 1);
    return new Function(`return (${body})`)() as Record<string, string>;
  };
  return {
    name: 'compact-locale-tables',
    apply: 'build',
    transform(_code, id) {
      if (id.replaceAll('\\', '/') !== enPath) return null;
      const zh = extract(zhPath);
      const en = extract(enPath);
      const zhKeys = Object.keys(zh);
      const enKeys = Object.keys(en);
      if (zhKeys.length !== enKeys.length || zhKeys.some(k => !Object.hasOwn(en, k))) {
        throw new Error('Locale key mismatch between zh-CN.ts and en-US.ts');
      }
      const values = zhKeys.map(k => en[k]);
      return {
        code: `import { zhCN } from './zh-CN';\nconst v = ${JSON.stringify(values)};\nexport const enUS = Object.fromEntries(Object.keys(zhCN).map((k, i) => [k, v[i]]));\n`,
        map: null,
      };
    },
  };
}

export default defineConfig(({ mode }) => ({
  clearScreen: false,
  plugins: [compactLocaleTables()],
  server: {
    host: '127.0.0.1',
    port: mode === 'verification' ? Number(process.env.JOTMORI_TEST_UI_PORT || 1420) : 1420,
    strictPort: true,
    watch: mode === 'verification'
      ? null
      : { ignored: ['**/target/**', '**/artifacts/**', '**/test-results/**', '**/crates/**', '**/src-tauri/**'] },
    ...(mode === 'verification' ? { proxy: { '/__test': `http://127.0.0.1:${process.env.JOTMORI_TEST_BRIDGE_PORT || 1421}` } } : {}),
  },
  build: {
    target: 'es2022',
    modulePreload: { polyfill: false },
  },
}));
