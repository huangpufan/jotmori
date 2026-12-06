import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { defineConfig, type Plugin } from 'vite';

// Keep translator files keyed in source. Production builds use TypeScript's type checker to
// replace every verified MessageKey lookup with a dense integer index (fail-closed on dynamic keys).
function compactLocaleTables(): Plugin {
  const packed = (entries: string[]) => entries.length && entries.every(entry => !entry.includes('|'))
    ? `${JSON.stringify(entries.join('|'))}.split('|')`
    : JSON.stringify(entries);
  const srcRoot = resolve(__dirname, 'src').replaceAll('\\', '/') + '/';
  const enPath = srcRoot + 'i18n/en-US.ts';
  const zhPath = srcRoot + 'i18n/zh-CN.ts';
  const indexPath = srcRoot + 'i18n/index.ts';
  const catalogPath = srcRoot + 'i18n/command-catalog.ts';
  const settingsPath = srcRoot + 'panels/settings-panel.ts';
  const extract = (file: string) => {
    const src = readFileSync(file, 'utf8');
    const eq = src.search(/=\s*\{/);
    const start = src.indexOf('{', eq);
    const body = src.slice(start, src.lastIndexOf('}') + 1);
    return new Function(`return (${body})`)() as Record<string, string>;
  };
  let zh: Record<string, string>, en: Record<string, string>, keyIndex: Map<string, number>;
  let program: ts.Program, checker: ts.TypeChecker;
  const loadTables = () => {
    zh = extract(zhPath);
    en = extract(enPath);
    const zhKeys = Object.keys(zh);
    const enKeys = Object.keys(en);
    if (zhKeys.length !== enKeys.length || zhKeys.some(k => !Object.hasOwn(en, k))) {
      throw new Error('Locale key mismatch between zh-CN.ts and en-US.ts');
    }
    keyIndex = new Map(zhKeys.map((k, i) => [k, i]));
    return zhKeys;
  };
  const isMessageKeyType = (type: ts.Type | undefined) =>
    !!type && type.isUnion() && type.types.length === keyIndex.size &&
    type.types.every(member => member.isStringLiteral() && keyIndex.has(member.value));
  return {
    name: 'compact-locale-tables',
    apply: 'build',
    enforce: 'pre',
    buildStart() {
      loadTables();
      const cfg = ts.readConfigFile(resolve(__dirname, 'tsconfig.json'), p => readFileSync(p, 'utf8'));
      const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, __dirname);
      program = ts.createProgram(parsed.fileNames, parsed.options);
      checker = program.getTypeChecker();
    },
    transform(code, id) {
      const path = id.replaceAll('\\', '/');
      if (!path.startsWith(srcRoot) || !path.endsWith('.ts')) return null;
      if (path === enPath || path === zhPath) {
        this.addWatchFile(zhPath);
        this.addWatchFile(enPath);
        const keys = loadTables();
        const english = path === enPath;
        const values = packed(keys.map(key => (english ? en : zh)[key]));
        return { code: `export const ${english ? 'enUS' : 'zhCN'} = ${values};`, map: null };
      }
      if (path === catalogPath) {
        this.addWatchFile(zhPath);
        const sf = ts.createSourceFile(path, code, ts.ScriptTarget.Latest, true);
        let specsInit: ts.Expression | undefined;
        const findSpecs = (n: ts.Node) => {
          if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'specs' && n.initializer) {
            specsInit = n.initializer;
          }
          ts.forEachChild(n, findSpecs);
        };
        findSpecs(sf);
        while (specsInit && (ts.isAsExpression(specsInit) || ts.isSatisfiesExpression(specsInit) || ts.isParenthesizedExpression(specsInit))) {
          specsInit = specsInit.expression;
        }
        if (!specsInit || !ts.isArrayLiteralExpression(specsInit)) {
          throw new Error('Could not locate specs array in command-catalog.ts');
        }
        const specs = new Function(`return (${specsInit.getText(sf)})`)() as string[][];
        if (specs.some(row => row.some(cell => cell.includes('\t') || cell.includes('\n')))) {
          throw new Error('Command catalog entry contains reserved tab or newline separator');
        }
        const rows = JSON.stringify(specs.map(([cid, key, aliases, shortcut]) => {
          const idx = keyIndex.get(key);
          if (idx === undefined) throw new Error(`Unknown command-catalog locale key: ${key}`);
          return [cid, String(idx), aliases, ...(shortcut ? [shortcut] : [])].join('\t');
        }).join('\n'));
        return {
          code: `import { zhCN } from './zh-CN';
import { enUS } from './en-US';
export const catalog = Object.fromEntries(${rows}.split('\\n').map(r => {
  const [id, key, aliases, shortcut] = r.split('\\t');
  return [id, { zh: zhCN[+key], en: enUS[+key], aliases, shortcut }];
}));`,
          map: null,
        };
      }
      const sf = program.getSourceFile(path);
      if (!sf || sf.getFullText() !== code) {
        throw new Error(`Locale indexer cannot verify source file ${path}`);
      }
      const edits: { start: number; end: number; text: string }[] = [];
      const rewriteKey = (arg: ts.Expression) => {
        if (ts.isStringLiteral(arg)) {
          const idx = keyIndex.get(arg.text);
          if (idx === undefined) throw new Error(`Unknown i18n key ${JSON.stringify(arg.text)} in ${path}`);
          edits.push({ start: arg.getStart(sf), end: arg.getEnd(), text: String(idx) });
          return;
        }
        if (ts.isConditionalExpression(arg)) {
          rewriteKey(arg.whenTrue);
          rewriteKey(arg.whenFalse);
          return;
        }
        if (path === indexPath && ts.isIdentifier(arg) && arg.text === 'key') return;
        if (path === settingsPath && arg.getText(sf).startsWith('el.dataset.label')) return;
        throw new Error(`Non-literal i18n key ${arg.getText(sf)} in ${path} cannot be indexed`);
      };
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          const sig = checker.getResolvedSignature(node);
          if (sig) {
            sig.parameters.forEach((param, i) => {
              if (i < node.arguments.length && isMessageKeyType(checker.getTypeOfSymbolAtLocation(param, node))) {
                rewriteKey(node.arguments[i]);
              }
            });
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
      let out = code;
      for (const edit of edits.sort((a, b) => b.start - a.start)) {
        out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
      }
      if (path === settingsPath) {
        out = out.replace(/data-label=(["'])([\w.]+)\1/g, (_m, q: string, key: string) => {
          const idx = keyIndex.get(key);
          if (idx === undefined) throw new Error(`Unknown data-label key ${key} in ${path}`);
          return `data-label=${q}${idx}${q}`;
        });
      }
      return out === code ? null : { code: out, map: null };
    },
  };
}

// Collapse insignificant inter-tag indentation inside static UI HTML templates in production builds.
function trimHtmlTemplates(): Plugin {
  return {
    name: 'trim-html-templates',
    apply: 'build',
    transform(code, id) {
      if (!/src\/(?:panels\/(?:settings|history|notes)-panel|shell\/chrome-view)\.ts$/.test(id.replaceAll('\\', '/'))) return null;
      return { code: code.replace(/>\s*\n\s*</g, '><'), map: null };
    },
  };
}

const thirdPartyNotices = '/*! @license marked 18.4.0 | (c) 2018-2026 MarkedJS, 2011-2018 Christopher Jeffrey | MIT; @tauri-apps/api | MIT OR Apache-2.0 */\n';

export default defineConfig(({ mode }) => ({
  clearScreen: false,
  plugins: [compactLocaleTables(), trimHtmlTemplates()],
  esbuild: { legalComments: 'eof' },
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
    rollupOptions: { output: { banner: thirdPartyNotices } },
  },
}));
