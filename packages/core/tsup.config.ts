import { defineConfig } from 'tsup';
import fs from'fs';
import path from 'path';

/* Babel carries the async lowering the guest needs (see async-lowering.ts). It is written for Node:
   it imports node builtins it never reaches with configFile and babelrc off, and it reads
   process.env / process.versions while it picks targets. The worker is a browser bundle, so those
   builtins resolve to inert stand-ins and `process` is given to the files of Babel's import graph --
   and ONLY to those: an alias or a global `process` would reach the rest of the bundle too (the
   readable-stream copy under @zenfs/core requires the `process` polyfill package and must keep it),
   and would make the code around it believe it runs in Node. */
const STUBS = path.resolve('scripts/browser-stubs');
const NODE_BUILTINS = ['fs', 'path', 'url', 'module', 'os', 'util', 'assert', 'crypto', 'process', 'v8', 'vm', 'worker_threads', 'child_process'];
const babelBrowserShims = {
    name: 'babel-browser-shims',
    setup(build: any) {
        const zone = new Set<string>();
        build.onResolve({ filter: /.*/ }, async (args: any) => {
            if (args.pluginData === 'babel-browser-shims' || args.kind === 'entry-point') return undefined;
            const inZone = /babel-lowerer\.[tj]s$/.test(args.importer) || zone.has(args.importer);
            if (!inZone) return undefined;
            if (NODE_BUILTINS.indexOf(args.path.replace(/^node:/, '')) >= 0) return { path: path.join(STUBS, 'node-builtins.mjs') };
            const resolved = await build.resolve(args.path, { importer: args.importer, resolveDir: args.resolveDir, kind: args.kind, pluginData: 'babel-browser-shims' });
            if (resolved.errors.length === 0 && !resolved.external) zone.add(resolved.path);
            return resolved.errors.length === 0 ? resolved : undefined;
        });
        build.onLoad({ filter: /\.(?:[cm]?js)$/ }, async (args: any) => {
            if (!zone.has(args.path) || args.path.startsWith(STUBS)) return undefined;
            const text = await fs.promises.readFile(args.path, 'utf8');
            return { contents: 'import { process } from ' + JSON.stringify(path.join(STUBS, 'process-shim.mjs')) + ';\n' + text, loader: 'js', resolveDir: path.dirname(args.path) };
        });
    }
};
// Identify which build we're running using an environment variable
const isWorkerBuild = process.env.BUILD_TARGET === 'worker';

let config: any = undefined
if (isWorkerBuild) {

    config = defineConfig(
        // First config for worker
        {
            entry: {
                worker: 'src/worker-entry.ts'
            },
            format: ['iife'],
            globalName: 'OpenWebContainer',
            // minify: true,
            platform: 'browser',
            bundle: true,
            sourcemap: true,
            outDir: 'dist',
            tsconfig: 'tsconfig.worker.json',
            esbuildPlugins: [babelBrowserShims],
            onSuccess: async () => {
                const workerCode = fs.readFileSync('dist/worker.global.js', 'utf-8');
                /* The guest snippets are joined into one IIFE. A bundle built
                   from two source revisions can join a loader that lacks
                   settleIO to a buffer-fs and globals that call it; the first
                   async readdir then dies inside a package the user installed
                   with a bare ReferenceError, far from the mixed join that
                   caused it. Refuse to emit that bundle and name the missing
                   piece before src/generated/worker-code.ts is written. */
                const settleIODefinitions = (workerCode.match(/function settleIO\(/g) ?? []).length;
                if (settleIODefinitions !== 1) {
                    process.stderr.write(
                        'mixed guest bundle: expected exactly one function settleIO( definition in dist/worker.global.js, found ' +
                        settleIODefinitions + '\n' +
                        'Rebuild every guest snippet from one source revision: pnpm build:worker && pnpm build:main in packages/core.\n'
                    );
                    process.exit(1);
                }
                fs.writeFileSync(
                    'src/generated/worker-code.ts',
                    `// Generated file - do not edit\nexport default ${JSON.stringify(workerCode)};\n`
                );
            }
        })
} else {
    // Second config for main package
    config = defineConfig(
        {
            entry: {
                index: 'src/index.ts',
                'worker-code': 'src/generated/worker-code.ts'
            },
            format: ['esm', 'cjs'],
            dts: true,
            clean: false,
            sourcemap: true
        }
    )
}
export default config;
