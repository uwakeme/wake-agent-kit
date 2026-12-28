import { build } from 'esbuild';

/**
 * Bundle the Mini App Node runtime.
 *
 * The SSH transport is a pure-Node implementation, so the published payload
 * has to carry it. esbuild inlines the dependencies into a single ESM file;
 * the banner gives the inlined CommonJS modules a working `require`,
 * `__filename` and `__dirname`.
 */
await build({
  entryPoints: ['build/server.mjs'],
  outfile: 'miniapp/node/server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node18',
  banner: {
    js: "import { createRequire as __createRequire } from 'node:module'; import { fileURLToPath as __fileURLToPath } from 'node:url'; import { dirname as __pathDirname } from 'node:path'; const require = __createRequire(import.meta.url); const __filename = __fileURLToPath(import.meta.url); const __dirname = __pathDirname(__filename);",
  },
  logLevel: 'info',
});
