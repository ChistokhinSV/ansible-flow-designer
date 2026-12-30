// Builds the extension host bundle (esbuild) and the webview bundle (Vite).
// Flags: --production (minify, no sourcemaps), --watch, --tests (integration test bundles only).
import { cpSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as esbuild from 'esbuild';
import { build as viteBuild } from 'vite';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');
const testsOnly = process.argv.includes('--tests');
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
// The MCP server for terminal agents (AFD-19) starts per agent session: keep it small. AFD-27 raised
// it from 900 KB for the import tools (the reader and mappers, about 60 KB; a lazy chunk would carry
// its own copy of yaml and the flow model). At 954 KB after wave 2, the product owner raised it to
// 1,088 KB for wave 4's core (migration, statuses, decisions); the MCP SDK is 267 KB of it.
// AFD-197 crossed it at 1,100 KB (import fixes, checker scopes, paging, dissolve and replace ops):
// raised to 1,152 KB. AFD-261 (the inventory tool and its edit engine) crossed it at 1,161 KB: the
// product owner raised it to 1,216 KB. AFD-340 (the repository's variables for where a value comes
// from) crossed it at 1,249 KB: the product owner raised it to 1,280 KB. The fixes of
// 2.0's first test round (AFD-500) crossed it at 1,303 KB: the product owner raised it to 1,344 KB.
const MCP_BUDGET = 1344 * 1024;
// AFD-37: the extension host bundle (activation loads it in every window) and the webview, which
// loads with each designer. Measured at 0.24.x: 697 KB and 963 KB; the budgets leave room for a wave.
// At 765 KB after wave 5, the product owner raised the host's to 832 KB (AFD-63). Wave 8's plan
// raises the webview's to 1,152 KB (approved with the wave); AFD-80 left it at 1,087 of 1,088.
// AFD-92 (wave 9) crossed the host's at 835 KB: raised to 864 KB, as wave 8's plan allowed.
// AFD-115 (wave 11) crossed it at 869 KB with the scenario simulator and the live check: the product
// owner raised it to 928 KB, room for the rest of wave 11 (canvas authoring, the scenario tool).
// AFD-171 (VS Code forks) raised it to 960 KB; AFD-197 (the same core as the MCP server) crossed it
// at 968 KB: raised to 1,024 KB. AFD-254 (the inventory pane: switches, editing, the agents' tool)
// crossed it at 1,029 KB with wave 1: the product owner raised it to 1,088 KB for the epic.
// AFD-276 (Run on Server) left 0.7 KB of it: the product owner raised it to 1,120 KB. AFD-287
// (set_fact facts as data) crossed it at 1,121 KB: the product owner raised it to 1,184 KB, room for
// AFD-284 and AFD-285 (the server's change notice and live sessions in VS Code). CI checks the
// budgets on every push since (AFD-288). AFD-309 (flow outputs) crossed it at 1,188 KB: the product
// owner raised it to 1,248 KB. AFD-340 and AFD-341 (where a value comes from: the repository's
// variables, a run's values) crossed it at 1,268 KB: the product owner raised it to 1,312 KB. The 1.2
// round-1 debugger fixes crossed it at 1,315 KB: the product owner raised it to 1,344 KB. The 1.3
// round-3 fixes (AFD-406) had 10 bytes left: the product owner raised it to 1,360 KB. Collection
// roles and the Expand Role variables (AFD-427, AFD-436) had 83 bytes left: raised to 1,400 KB.
// End result labels and recovery (AFD-459) had 32 bytes left: the product owner raised it to
// 1,440 KB for the End that stops a run (AFD-460). The fixes of 2.0's first test round (AFD-500)
// crossed it at 1,477 KB: the product owner raised it to 1,536 KB.
const EXTENSION_BUDGET = 1536 * 1024;
// AFD-464: summaries rendered as the server's pages do (marked and DOMPurify, about 62 KB) took
// the webview to 1,262 KB: the product owner raised its budget to 1,280 KB. Keeping typed text when
// a save is refused (AFD-505) crossed it at 1,284 KB: the product owner raised it to 1,312 KB.
const WEBVIEW_BUDGET = 1312 * 1024;

/** Fails a production build when a bundle grew past its budget. */
function checkBudget(file, budget) {
  const size = statSync(file).size;
  if (production && size > budget)
    throw new Error(
      `${file} is ${Math.round(size / 1024)} KB, over the ${budget / 1024} KB budget`,
    );
}

/**
 * ELK is most of the host code: the extension loads it on first use (src/node/autoLayout.ts), from its
 * own file dist/elk.js, so activation and the debugger's source maps skip it.
 * @type {import('esbuild').Plugin}
 */
const elkApart = {
  name: 'elk-apart',
  setup(build) {
    build.onResolve({ filter: /^elkjs\/lib\/elk\.bundled\.js$/ }, (args) =>
      args.kind === 'dynamic-import' ? { path: './elk.js', external: true } : undefined,
    );
  },
};

/**
 * AFD-398: the run tools' code (registry, words, runner glue) is a bundle of its own, loaded on the
 * first run tool call: VS Code's (dist/chat-runs.js) and the MCP server's (dist/mcp-runs.js, copied
 * beside mcp.js). So is merging a flow by its steps (dist/flow-merge.js), loaded when an open flow has
 * a merge waiting, and by Re-import from Source for its comparison, and what copies a folder to an
 * SSH host (dist/ssh-copy.js), loaded by all of them at the first such copy, and reading and writing
 * a role as a flow (dist/role-flow.js, AFD-544), when one is opened. The dynamic import of
 * the source module becomes a require of that file.
 * @type {import('esbuild').Plugin}
 */
const runsApart = {
  name: 'runs-apart',
  setup(build) {
    const parts = {
      './ai/chatRuns': './chat-runs.js',
      './runBackend': './mcp-runs.js',
      './mergeParts': './flow-merge.js',
      '../mergeParts': './flow-merge.js',
      './hostCopy': './ssh-copy.js',
      '../ssh/hostCopy': './ssh-copy.js',
      '../../core/role/roleFlow': './role-flow.js',
    };
    const filter =
      /^(\.\/ai\/chatRuns|\.\/runBackend|\.\.?\/mergeParts|\.\/hostCopy|\.\.\/ssh\/hostCopy|\.\.\/\.\.\/core\/role\/roleFlow)$/;
    build.onResolve({ filter }, (args) =>
      args.kind === 'dynamic-import' ? { path: parts[args.path], external: true } : undefined,
    );
  },
};

/**
 * ajv (with fast-uri, about 130 KB) checks flows against the schema: extension.js and mcp.js load it
 * from its own file dist/ajv.js when the first flow is checked. The import becomes a class whose
 * `new` requires that file, so the callers stay synchronous and the source, which the npm packages
 * and the tests share, imports ajv as usual. A server copied without the file still starts; a check
 * then fails by name instead of passing a flow nobody checked.
 * The CLI files people copy on their own (afd-scenarios, afd-merge) do not use ajv.
 * @type {import('esbuild').Plugin}
 */
const ajvApart = {
  name: 'ajv-apart',
  setup(build) {
    build.onResolve({ filter: /^ajv\/dist\/2020\.js$/ }, (args) =>
      args.kind === 'import-statement' ? { path: args.path, namespace: 'ajv-apart' } : undefined,
    );
    build.onResolve({ filter: /.*/, namespace: 'ajv-apart' }, (args) => ({
      path: args.path,
      external: true,
    }));
    build.onLoad({ filter: /.*/, namespace: 'ajv-apart' }, () => ({
      contents: `
        function load() {
          try {
            return require('./ajv.js').default;
          } catch (e) {
            if (e.code !== 'MODULE_NOT_FOUND') throw e;
            throw new Error('Flows cannot be checked: ajv.js is missing in ' + __dirname +
              '. Install the extension again, or run Set Up AI Assistants again.');
          }
        }
        export default class {
          constructor(options) {
            return new (load())(options);
          }
        }`,
      loader: 'js',
    }));
  },
};

/**
 * The words that explain each problem code (about 31 KB) are read only by an agent's flow_describe
 * and flow_reference: extension.js and mcp.js load them from dist/finding-codes.js at the first
 * look. A server copied without the file still works; it then gives the codes without the words.
 * @type {import('esbuild').Plugin}
 */
const codesApart = {
  name: 'codes-apart',
  setup(build) {
    build.onResolve({ filter: /\/findingCodes$/ }, (args) =>
      args.kind === 'import-statement' ? { path: 'codes', namespace: 'codes-apart' } : undefined,
    );
    build.onResolve({ filter: /.*/, namespace: 'codes-apart' }, (args) => ({
      path: args.path,
      external: true,
    }));
    build.onLoad({ filter: /.*/, namespace: 'codes-apart' }, () => ({
      contents: `
        let codes;
        function load() {
          if (!codes) {
            try {
              codes = require('./finding-codes.js').FINDING_CODES;
            } catch (e) {
              if (e.code !== 'MODULE_NOT_FOUND') throw e;
              codes = {};
            }
          }
          return codes;
        }
        export const FINDING_CODES = new Proxy({}, {
          get: (_, key) => load()[key],
          has: (_, key) => key in load(),
          ownKeys: () => Reflect.ownKeys(load()),
          getOwnPropertyDescriptor: (_, key) => Object.getOwnPropertyDescriptor(load(), key),
        });`,
      loader: 'js',
    }));
  },
};

/**
 * Exports route wires with React Flow's getSmoothStepPath from @xyflow/system (AFD-25). That
 * package also imports d3's zoom and drag, which declare side effects and so stay in a bundle
 * unused (about 40 KB). The host and the MCP server never pan or drag: d3 is an empty module there.
 * @type {import('esbuild').Plugin}
 */
const noD3 = {
  name: 'no-d3',
  setup(build) {
    build.onResolve({ filter: /^d3-/ }, (args) => ({ path: args.path, namespace: 'no-d3' }));
    build.onLoad({ filter: /.*/, namespace: 'no-d3' }, () => ({
      contents: 'module.exports = {};',
      loader: 'js',
    }));
  },
};

/**
 * AFD-494: yaml looks up an environment variable (a debug print) for every token it reads. Node asks
 * the system each time, which on Windows was a third to a half of parsing; an edit parses the flow
 * again, so a batch of a thousand spent seconds there. The print is left out of the bundles.
 * @type {import('esbuild').Plugin}
 */
const yamlWithoutDebug = {
  name: 'yaml-without-debug',
  setup(build) {
    build.onLoad({ filter: /[\\/]yaml[\\/]dist[\\/]parse[\\/]parser\.js$/ }, (args) => ({
      contents: readFileSync(args.path, 'utf8').replaceAll('node_process.env.LOG_TOKENS', 'false'),
      loader: 'js',
    }));
  },
};

/** @type {import('esbuild').BuildOptions} */
const hostOptions = {
  // The catalog index is built in a worker thread (node:sqlite is synchronous, M5).
  entryPoints: {
    extension: 'src/extension/extension.ts',
    catalogWorker: 'src/node/catalog/catalogWorker.ts',
    elk: 'elkjs/lib/elk.bundled.js',
    ajv: 'ajv/dist/2020.js',
    'finding-codes': 'src/core/flow/findingCodes.ts',
    mcp: 'src/mcp/main.ts',
    'chat-runs': 'src/extension/ai/chatRuns.ts',
    'mcp-runs': 'src/mcp/runBackend.ts',
    'flow-merge': 'src/extension/mergeParts.ts',
    'ssh-copy': 'src/node/ssh/hostCopy.ts',
    'role-flow': 'src/core/role/roleFlow.ts',
    // Scenario tests for CI (AFD-58): one file, the routing callback inside.
    'afd-scenarios': 'src/cli/scenarios.ts',
    // AFD-283: the git merge driver for flow files, copied into a repository.
    'afd-merge': 'src/cli/merge.ts',
    // AFD-247: starts a run's ssh with the run's secrets on its input (plain Node, a few KB).
    'afd-ssh-run': 'src/node/ssh/sshRun.ts',
  },
  loader: { '.py': 'text' },
  plugins: [elkApart, ajvApart, codesApart, runsApart, noD3, yamlWithoutDebug],
  // jsonc-parser's default (UMD) build requires its parts at run time; the ESM build bundles.
  alias: { 'jsonc-parser': './node_modules/jsonc-parser/lib/esm/main.js' },
  outdir: 'dist',
  bundle: true,
  // Node reads its files as UTF-8, so no character needs an escape of six bytes.
  charset: 'utf8',
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode'],
  sourcemap: !production,
  minify: production,
  legalComments: 'none',
  define: {
    'process.env.NODE_ENV': JSON.stringify(production ? 'production' : 'development'),
    __AFD_VERSION__: JSON.stringify(version),
  },
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions} */
const testOptions = {
  entryPoints: readdirSync('test/integration')
    .filter((f) => f.endsWith('.test.ts'))
    .map((f) => join('test/integration', f)),
  outdir: 'out/test/integration',
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  external: ['vscode', 'mocha'],
  sourcemap: true,
  logLevel: 'info',
};

/** The probe ships inside the VSIX as plain Python sources (ADR-0005): dist/probe/{afd_probe,afd_lib,callback_plugins,vars_plugins,strategy_plugins}. */
function copyProbe() {
  rmSync('dist/probe', { recursive: true, force: true });
  // ADR-0040: afd_lib, the debugger's library, beside the strategy that loads it.
  for (const dir of [
    'afd_probe',
    'afd_lib',
    'callback_plugins',
    'vars_plugins',
    'strategy_plugins',
  ]) {
    cpSync(join('probe', dir), join('dist/probe', dir), {
      recursive: true,
      filter: (src) => !src.includes('__pycache__') && !src.endsWith('.pyc'),
    });
  }
}

async function buildWebview() {
  await viteBuild({
    configFile: 'vite.config.mts',
    mode: production ? 'production' : 'development',
    build: watch ? { watch: {} } : {},
    logLevel: 'warn',
  });
  if (production && !watch) minifyWebview();
}

/**
 * AFD-223: Vite's library mode keeps the whitespace and comments of an ES bundle, even minified
 * (it keeps pure annotations for a later bundler). The webview's bundle is the end of the line: a
 * second pass takes it from about 1,200 KB to about 890 KB, with the same code. Legal comments stay.
 */
function minifyWebview() {
  const file = 'dist/webview/index.js';
  const { code } = esbuild.transformSync(readFileSync(file, 'utf8'), {
    minify: true,
    format: 'esm',
    target: 'es2023',
    // A module is always read as UTF-8, so no character needs an escape of six bytes.
    charset: 'utf8',
  });
  writeFileSync(file, code);
}

if (testsOnly) {
  await esbuild.build(testOptions);
} else if (watch) {
  copyProbe();
  const ctx = await esbuild.context(hostOptions);
  await ctx.watch();
  await buildWebview();
} else {
  copyProbe();
  await esbuild.build(hostOptions);
  checkBudget('dist/mcp.js', MCP_BUDGET);
  checkBudget('dist/extension.js', EXTENSION_BUDGET);
  await buildWebview();
  checkBudget('dist/webview/index.js', WEBVIEW_BUDGET);
}
