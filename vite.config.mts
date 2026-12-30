import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';

/**
 * React's JSX functions come from a CommonJS module, so a bundle calls them through it, as
 * `(0,d.jsx)(…)`, at each of its 2,500 elements. Taken from it once, they are plain names the
 * minifier shortens: about 14 KB less of the webview, with the same functions called.
 */
const plainJsx: Plugin = {
  name: 'afd-plain-jsx',
  apply: 'build',
  enforce: 'pre',
  resolveId: (id, importer) =>
    id === 'react/jsx-runtime' && importer !== '\0afd-jsx' ? '\0afd-jsx' : undefined,
  load: (id) =>
    id === '\0afd-jsx'
      ? `import * as runtime from 'react/jsx-runtime';
export const jsx = runtime.jsx;
export const jsxs = runtime.jsxs;
export const Fragment = runtime.Fragment;`
      : undefined,
};

// The webview is built in library mode: one ES module (index.js) and one stylesheet (index.css)
// with stable names, so the extension host can reference them under a strict CSP.
// Mode "harness" serves src/webview/harness/index.html with a fake host for visual checks.
export default defineConfig(({ mode }) => ({
  root: 'src/webview',
  plugins: [plainJsx, react()],
  define: {
    'process.env.NODE_ENV': JSON.stringify(mode === 'production' ? 'production' : 'development'),
  },
  server: { port: 5178, strictPort: true, open: false },
  build: {
    outDir: '../../dist/webview',
    emptyOutDir: true,
    target: 'es2023',
    sourcemap: mode !== 'production',
    minify: mode === 'production',
    lib: {
      entry: 'main.tsx',
      formats: ['es'],
      fileName: () => 'index.js',
      cssFileName: 'index',
    },
  },
}));
