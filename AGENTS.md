# Agent notes

- `:5173` loads the container worker from `packages/core/dist/worker-code.js` (the
  `@open-web-container/core/worker-code` export), not from `src/`. After editing any
  guest runtime snippet under `packages/core/src/process/executors/node/runtime/guest/`
  or the worker bundle's inputs (`tsup.config.ts`, `scripts/browser-stubs/`, `worker-entry.ts`),
  rebuild both steps from one revision in `packages/core` (`BUILD_TARGET=worker tsup`,
  then `tsup`) and restart Vite with `--force`. A stale bundle keeps the old behavior
  even after the source is fixed; this made an interactive-prompt fix look ineffective
  until the bundle was rebuilt (and a worker bundle built before a scratch edit was
  removed still read `process.env` at boot: `ReferenceError: process is not defined`).
  `tsup.config.ts` refuses a mixed bundle when `dist/worker.global.js` has other than one
  `function settleIO(`. `packages/core/dist` is gitignored (`DIST_TRACKED_FILES: 0`), so a
  fresh clone of `origin/main` does NOT carry the served bundle; rebuild it before any
  browser witness.

- The playground resolves `@open-web-container/api` from `packages/api/dist/*.js`, not from
  `packages/api/src`. After editing an API source file, run `tsc` in `packages/api` and restart
  Vite with `--force`; otherwise the edit is invisible at runtime. `packages/api/tsconfig.tsbuildinfo`
  is a build output: do not commit it.

- The shared checkout can be a mixed source revision (it also lacks `node_modules` and tracked
  files such as `guest/modules/napi-next-swc.ts`): a JIT run that imports
  `packages/core/src/index.ts` directly once failed with
  `ReferenceError: 'settleIO' is not defined` while the built worker was fine. When a
  source-level JIT witness must be trusted, export a clean tree from `origin/main`
  (`git archive` or `gh api .../git/trees/main?recursive=1` + blobs), `pnpm install` there,
  and witness against that. `.gm/witness-log.md` in the checkout is a local 170 KB log; the
  tracked one is a 3 KB stub, so publish witnesses in commit bodies and here, not as a file.

- Core has no unit-test runner. `pnpm check:next-runtime` (`scripts/check-next-runtime.mts`,
  about 30 s) is the regression guard for what Next.js needs from the guest: ALS isolation of
  overlapping requests native vs lowered, the lowering scope and kill switch, eval routing,
  fail-open reporting, `_idleStart` and Next's atomic timer group, graceful-fs stream
  subclassing, the `next/font` transform, shell streaming, the first-request fixes, and Tailwind under webpack (section 10). Run it
  after touching any of those; make a failing change fail it first. `apps/playground`: `pnpm check:persist` (what a reload keeps and re-runs). Scratch harnesses (`h/guest-eval.mts` runs one
  guest file and prints what it logged; a node-free `vm` smoke of the built worker bundle) are
  not in the repo.

- A webpack `next build --webpack` inside the QuickJS guest is SLOW, not deadlocked. A
  witness that logged only `buildModule`/`succeedModule` for the first 5 modules and then
  every 200th made 150+ modules of steady progress look like a frozen build (`chars=744`
  constant); log every module, or every 25th, before diagnosing a hang. Absolute timings
  are unusable when the host is loaded: at load average 58-207 the harness's own 1-second
  timers took 37-130 s of wall time, and guest time ran ~0.5x wall time. Judge only
  within-run ratios. On a loaded 11-core host the Node-hosted harness took ~17 min for the first `next dev`
  request of a stock scaffold and 3643 s for its `next build`.

- Harness traps that cost hours: (1) a harness that types `cmd; echo EXIT=$?` into the guest
  shell saw NOTHING until `cmd` ended, because the shell used to collect the output of every step
  of a typed list (fixed in `shell/process.ts executeSteps`, but older harnesses and `-c`
  callers still show it): wait for the prompt instead and ask for `$?` on a line of its own.
  (2) `TaskStop` on a harness task leaves its `node` child running: read the PID from `ps` and
  kill it. (3) A harness JIT guest with `guestBudgetMs` in the millions hides the 30 s runaway
  guard the browser applies: run one witness with `OWC_GUEST_BUDGET=30000`. (4) `bsk` (the
  browser skill) closes the Agent Window, and the in-memory container with it, after 5 idle
  minutes: keep the session busy. Type into the terminal with
  `bsk fill textarea.xterm-helper-textarea --value '...'` and press Enter with
  `bsk press Enter --selector textarea.xterm-helper-textarea` (the first Enter after a fill may
  not run the line: press twice, an extra Enter is harmless). A first `node` boot took 7 minutes
  at host load 40-118.

- JIT build/dev harnesses write their own `/app/next.config.js` with `config.cache = false`
  and `experimental.webpackBuildWorker = false`. A stock `npx create-next-app@latest` app has
  neither, so a build or a rendered dev page from such a harness does not prove the stock app
  behaves the same, and the persistent webpack cache (which uses `fs.WriteStream`, see below)
  was never exercised by them. The stock Next 16.4.6 scaffold (`create-next-app --yes`) sets
  `cacheComponents: true`, `partialPrefetching: true` and a `turbopack.rules` Tailwind loader in
  `next.config.ts`, drops `postcss.config.mjs` and installs `@tailwindcss/turbopack` (the container runs that rule on webpack, see
  Tailwind below): stock
  dev/build use staged rendering (`runInSequentialTasks`, atomic timer groups, Date/Math.random
  trapping), which a non-stock harness never reaches. Witness the stock scaffold separately.

- A terminal-attached guest stdio stream (`OWC_TERMINAL=1`) must carry the four
  `tty.WriteStream.prototype` cursor helpers `clearLine`, `clearScreenDown`, `cursorTo`
  and `moveCursor`. Host Node 24 has all four; a piped host stream has none. The real bundled `ora`
  spinner threw `TypeError: not a function` at `clear -> stop -> stopAndPersist`, and in DEFAULT
  `next build --webpack` that throw is swallowed by `startTypeChecking`'s bare
  `.catch(() => process.exit(1))`, so the build printed only `Running TypeScript .` and
  returned to the shell with NO error text. `a4845d9` installs the four methods inside the
  `owcTerminalAttached` guard, each resolving `requireBuiltin('readline')` at CALL TIME (that
  builtin is registered after `GLOBALS_SRC`; eager capture holds `undefined`). Piped runs keep none.

- **Bundler.** Next 16.4.6 defaults to Turbopack (`dist/lib/bundler.js parseBundlerArgs()`),
  whose project API needs a native `createProject`: the `napi/next-swc` shim refuses it
  (`ERR_OWC_SWC_NATIVE_UNAVAILABLE`, printed AFTER `✓ Ready`). `process.ts defaultNextBundler`
  appends `--webpack` (and says so on stdout) to `next dev|build` of major >= 16 run through
  `next/dist/bin/next` or `node_modules/.bin/next` when no bundler flag or bundler variable is
  present; explicit `--turbopack` is left alone and meets the refusal (read from the code, not run on this tree). Refuted routes, do not retry: container-wide
  `IS_WEBPACK_TEST` (test-only, hard-exits beside a competing flag, same webpack path), a
  `.env` `TURBOPACK=1` (silent parent/child split), the official WASM fallback (`wasm.js` exports
  10 names, none is `projectNew`; Next refuses Turbopack when `bindings.isWasm`),
  `next-swc-wasm@16.4.6-build.1` (fails the ELF check, needs memory64 and a 159-name private ABI),
  `__INTERNAL_CUSTOM_TURBOPACK_BINDINGS` (25 raw binding functions, 19 Project and 3 Endpoint
  methods, re-requireable chunks). The project API Next consumes after `createProject` is 11+
  methods; it cannot be a Babel shim. Any claim must say "webpack under the hood".

- **Tailwind under webpack.** The stock scaffold's only Tailwind wiring is `turbopack.rules` (`*.css` -> `@tailwindcss/turbopack`), which webpack
  ignores: real Node 24 on `next dev --webpack` serves the stylesheet as written (38,756 bytes, `@import "tailwindcss"`, no utility), so the
  container did too (the user's unstyled screenshot). Three parts make it work. (1) `source-patches.ts` adds the `turbopack.rules` items that name
  loaders, have no `condition` and yield CSS (`as` absent or `*.css`) as `enforce: 'pre'` rules in `next/dist/build/webpack-config.js`, AFTER
  `hasUserCssConfig` is decided (a user rule that matches CSS before that turns Next's own CSS support off). (2) `src/napi/tailwind-oxide` is
  oxide's `Scanner` in JavaScript. (3) `src/napi/lightningcss` returns the CSS unchanged. Both are registered for the gnu and musl linux x64
  packages (npm installs the gnu ones). Tailwind's own compiler runs unchanged in the guest (load 1.6 s, the scaffold's `globals.css` 0.2 s).
  Do not judge the extractor by reading it: run the native Scanner and this one on the same project and diff the two CSS outputs (real Node,
  `@tailwindcss/node` `compile`). That found `[&>*]:p-2` (`>` ended a word) and `{\"display\":\"inline-block\"}` (escaped JSON) missed; guard
  section 10 holds both. `build-napi-guest.mjs` run through a symlinked `node_modules` rewrites only the path comments of `napi-canvas/sharp/sodium.ts`:
  put those three back. Witnessed: Node-hosted `h/stock-serve.mts` on the container-made scaffold (`GET /` 200, `layout.css` 21,725 bytes with
  `.flex`, no `@import`) and real Chrome (`main` `display: flex`, `h1` 30px/600, logo 100 px, 0 failed resources). Not run: `next build`, the
  `@tailwindcss/postcss` route.

- **Reloading :5173 restores a lossy copy.** The playground saves the container to IndexedDB per tab (`usePersistence.ts`, `persist/snapshot.ts`: text,
  at most 2,000,000 characters, 120 files per 2 s pass in path order) and on reload writes it back and types each saved server's start line
  again. In real Chrome: the copy of a scaffold (21,765 files) took ~14 min and `package.json` sorts after `node_modules`, so an early reload restored a
  project with no `package.json`; after a COMPLETE copy `next dev` printed `Downloading swc package @next/swc-linux-x64-gnu` and died with `Script
  execution timed out after 30000ms` (the 100 MB `.node` is over the limit, fonts and `.wasm` come back with other bytes); and the saved line
  `npx create-next-app ... && cd my-app && npm run dev` re-ran the scaffold and stopped at `The directory my-app contains files that could conflict`.
  Now `isBulk` paths (node_modules, .next, .cache, /.npm) are neither saved nor restored, the saver waits for the restore (it deleted stored files the
  restore had not written yet), and the line typed again is `restartLine` (last command plus `cd`/`export`) with `npm install` in front when its
  directory has a `package.json` (`persist/restartLine.ts`). Real Chrome: server back 41 s after a reload (28 s of it the install). `bsk` traps: `reload`
  needs `--observation <id>` from `sync --json`; a hidden Agent Window leaves xterm's DOM rows empty, so read `term.buffer` through the React fiber; the
  terminal is 21 columns wide there, so a text match on a typed line fails across a wrap.

- `next build` history that still explains behavior: the static-generation worker is sent
  `nextConfig` through `child_process.fork().send()`, which defaults to `serialization:'json'` and
  silently DROPS functions (Next itself injects `exportPathMap` at `dist/build/index.js:1814-1820`);
  the guest threw `ERR_DATA_CLONE`. `e581bb6` made guest IPC json-faithful (`child.ts cpEncode`).
  Residual gaps there: no cycle detection (a circular `advanced` message aborts the VM), an own
  `__proto__` key is lost, a top-level `toJSON()` returning undefined posts no frame where host Node
  kills the child. Compile-mode builds (`--experimental-build-mode compile`) skip static generation
  (`build/index.js:1799`) and are not a green default build.

- **The ALS gap and its fix: async lowering.** The guest `async_hooks` shim
  (`guest/modules/pure-a.ts`) tracks context by patching `Promise.prototype.then`, but QuickJS resumes a
  native `await` through the engine's intrinsic `PerformPromiseThen`, which never consults it
  (`await 1`, `await "x"`, `await {then}` fire zero JS-visible hooks; no promise-job hook exists in
  quickjs-emscripten 0.32.0). Next 16 checks `workAsyncStorage`/`workUnitAsyncStorage` (18 dist files)
  and throws `Invariant: Expected workStore to be initialized` where the store is lost (the
  metadata chain `getRSCPayload` -> `createMetadataComponents` -> `createServerSearchParamsForMetadata`
  is the first reader). Refuted, do not retry: a default `getStore()` object (fabricates request
  identity), sticky/reenter/contiguous-job/per-promise-WeakMap frames (all cross-contaminate
  overlapping requests), a guest `await X -> await __owcAwait(X)` source transform (`for await` has no
  AwaitExpression; touches CJS/`new Function`/ESM/eval paths), an engine hook (no vendored QuickJS
  C tree, quickjs-ng wrapper does not expose `JS_SetPromiseHook`), a separate VM per request.
  What works: lower the async functions at the HOST, synchronously, where a module reaches the engine
  (`host-bridge.ts compileCjs`/`compileFunction`; asyncify suspension there skips `process.on('exit')`
  handlers and `-r` preloads and aborts near 34 nested requires). `runtime/async-lowering.ts` plans,
  `babel-lowerer.ts` (Babel 8 async-to-generator + async-generator-functions, `retainLines`) transforms;
  the helpers call `Promise.resolve(x).then(...)`, which hits the patched `then`. Facts to keep:
  QuickJS cannot compile a `yield` inside a for-of HEAD (`stack underflow (op=110)`), so a head holding
  an await is hoisted into a temporary first (acorn; `of __owcFo1 ` keeps a space for minified `of[`);
  a direct `eval(x)` is rewritten to `eval(__owcLowerEval(x))` because a dev bundle keeps every module
  as an eval string (`eval-source-map` is set for ALL dev compilers); the helpers live in a wrapper
  that is strict when the module is; the cache key is SHA-256 of the transformer id plus the text.
  Scope is per PROCESS by entry (`process.ts lowersAsync`: `node_modules/next/dist/**` or
  `.bin/next`, children decide for themselves; `OWC_ASYNC_LOWERING=1|0` overrides; `asyncLowering:false`
  in the API options disables the worker's lowerer). Unlowered: files over 4 MiB (warned, memory is
  150-300 B per source byte; their evals are routed), `DENIED` vendor trees (webpack, Babel, terser,
  TypeScript, nft: no ALS consumers, and lowering them was the prime suspect of earlier `[object Object]`
  exit-1 builds that was never isolated), indirect eval, `vm.*`, ESM, AsyncFunction constructor. An
  engine refusal of lowered text falls back to the original text and is reported
  (`onSkip`, worker `console.warn`) only if the original compiles. Never publish a module allowlist
  (a chain lowered -> native -> callback loses the store). Accepted divergences are in
  `docs/known-limitations.md`; unhandledRejection for lowered code is Node-faithful (exit 1) but its
  handler runs without the promise's ALS frame.

- Guest runtime facts found with the stock scaffold (the streams, timers and shell items have a check in
  `check-next-runtime`; the fetch watchdog and the promise-tracker leak were measured with scratch harnesses
  that are not in the repo):
  `fs.WriteStream`/`ReadStream` were empty stubs, so graceful-fs inside webpack
  (`fs.WriteStream.apply(this, arguments)`) built an uninitialized stream and the persistent file cache
  failed with `The "body" argument must be of type function ... Received an instance of WriteStream`;
  they are real constructors now. Timer handles lacked `_idleStart`: Next 16's `createAtomicTimerGroup`
  needs it numeric and writes the first timer's value onto later ones so a group runs in one timers phase
  ahead of an immediate the first one armed; `timerStartOf` honors an EARLIER written value and an
  immediate armed inside a timer callback is stamped after that timer's due time (`RUNNING_DUE`), because
  a host timer can fire a fraction of a ms early. Batching due timers on fresh host timers was tried and
  reordered timers (513 equal-delay timers fired 0,512,1,2...): do not. The host fetch watchdog
  (`capabilities/http.ts FETCH_TIMEOUT_MS`) is a host timer, and host and guest share one thread:
  a guest that computes 30 s without yielding (Next's Babel in QuickJS) times the font request out
  with its response already waiting, so it is 300 s (undici's own default). The promise tracker's
  `cell.promise = this` in a WeakMap value kept every promise alive (QuickJS weak maps hold values),
  ~750 B per lowered await; the pointer now exists only while a rejection is unhandled. The shell now
  streams a child of a typed compound line (`cd app && npm run dev`) instead of printing it when it ends.

- `next/font` needs SWC's `next_font` transform, which the Babel shim lacked (without it a font function is the
  proxy `next/font/google` exports; the failure it caused was not recorded before the plugin existed). `napi/next-swc/next-font.ts` is that transform as a Babel plugin run
  next to `next/babel`: font calls become `import x from 'next/font/google/target.css?{"path","import",
  "arguments","variableName"}'` (the contract of `next-font-loader`), placed first, arguments must be literals,
  any other use of a font function is a build error as in SWC. After editing it run
  `node scripts/build-napi-guest.mjs` (the guest module is generated and tracked).

- Minor gaps the last review (wf_25c9d17c-058: 11 confirmed, all low or medium and fixed or documented except these)
  left open: a direct `eval` inside a for-of head that holds an await is not routed through `__owcLowerEval`; a
  block-level `async function` declaration is var-hoisted (Annex B) once lowered; a subclass of `fs.ReadStream` or
  `WriteStream` that overrides `_read`/`_write` is shadowed by the instance's own options-based methods (`close`
  is on the prototype and can be overridden); `new AsyncFunction(...)` built from a lowered function's constructor
  throws.

- **Preview gateway (`apps/playground/public/owc-sw.js`) and its limits.** A Next.js dev page takes minutes to answer in the
  guest, and three limits cut every request that long: the gateway (25 s), the API's `httpRequest` message (the worker
  bridge's 30 s default) and `network/virtual/host-http.ts REQUEST_TIMEOUT_MS` (30 s, then the host destroys its
  connection and answers `request to port N timed out`). They are now 4 min per request in the gateway (a service-worker
  event must not outlive Chrome's five), 30 min 30 s in the API and 30 min in the container; a page LOAD shows the waiting
  page after 25 s and its reloads JOIN the one request still out (`pendingDocuments`). Do not drop that: with a long
  container limit each 28 s reload would otherwise queue another copy in the guest (the old 30 s limit hid it by killing
  every copy). A second, older defect: a request made by a page the preview SHOWS carries that page's client id, which
  `findClients` took for the playground window serving the port, so relative files hung to the deadline and root-relative
  paths (`/_next/static/...`) never entered the `/__owc/preview/<port>/` prefix. The worker records preview pages
  (navigation `resultingClientId`, else `clients.get(id).url`) and routes their same-origin requests, links (by referrer)
  and fetches to the container and tab they came from; the playground's own requests are cached as `otherClients` and
  untouched. Real Chrome, same page on the published worker vs this one: the guest logged `REQ /` only vs all five
  (`/`, `/rel.css`, `/rel.js`, `/root.css`, `/root.js`), `p` stayed `js:` vs `js:2`, and a server answering after 70 s
  delivered once with exactly one `REQ`. The vm checks (a scratch harness, `h/sw-test2.mjs`) are not in the repo.
- **Playground terminal traps (real Chrome).** `VAR=value npm run build` is refused (`npm: cannot run here: it can only be run on a line of its own`):
  `export VAR=value` on its own line, then `npm ...`. `bsk press Ctrl+C` does not stop a running node process there (the build ran on), so a
  config change needs the run to end. A `NODE_OPTIONS=--require` preload that replaced `os.cpus` did not change Next's worker count (still 5).
  `bsk` sessions close after 5 idle minutes with their container: a driver script that polls (`/private/tmp/.../nextrun.py` style) keeps one open.
- **A hidden or covered browser tab shows a stale terminal.** `bsk read` of `.xterm-rows` returns the last painted rows: in
  a real-Chrome run on the published revision it showed `○ Compiling /page ...` for an hour while the first request had already
  finished (`GET / 200 in 3.0min (next.js: 12.8s, application-code: 2.8min)`: Next's own clock, not the wall time since the
  request, which was longer). Take a screenshot first (it forces a paint) and read
  the scrollback by wheel-scrolling `.xterm-screen`. `bsk press Ctrl+C` needs a fresh `sync --json` observation and context.

- **First-request cost of `next dev` (measured 2026-12-01, host load 50 to 200; the fixes and `check:next-runtime` section 9 ship with this bullet).**
  Published ea2baf8, stock scaffold, Node harness, no profiler: `✓ Ready` at 270 s, 508 s inside ONE `compileCjs` call (`lowerModule` of
  `next/dist/compiled/source-map08/source-map.js`, 94 KB: `STRICT_MODULE` backtracked over its `/***/` marks, and the host thread, so the whole
  container, is frozen while it runs) before `○ Compiling /page` at 902 s; the request was then ended by the container's own 30-minute limit
  (`host-http.ts REQUEST_TIMEOUT_MS`: a 500 with the 30-byte body `request to port 3000 timed out`, at 1,855 s and 1,586 CPU seconds) with the guest
  still compiling. The same harness on the fixed tree answered `GET /` 200 (13,885 bytes) 340 s after the request, in 142 CPU seconds.
  Rules: (1) a regular expression run over module source must be linear (`opensStrict` in `async-lowering.ts` is a scan; it agrees with the old regex
  wherever the directive opens the body, and answers false where the regex over-matched: 6 files of 32,489 in four `node_modules` trees, none in a stock
  app); (2) do NOT profile with a guest stack sampler: `new Error().stack` asks the host `columnOf` per frame, so a sampled run spent about two thirds
  of its CPU in the profiler; use `node --cpu-prof` plus per-host-call counters (a `globalThis.__owcHostStats` wrapper in `host-bridge.ts define()`),
  run baseline and change at the same time, compare phases and CPU seconds, not wall totals; (3) ZenFS decodes a directory's whole JSON listing for every
  path component (a `statPath` of a deep file in a 350-package `node_modules` was 9.7 ms): `zenfs-listing.ts` keeps the decode per stored array, valid
  because every write this project makes replaces the array (ZenFS's own `r+` descriptor can overwrite one in place; none is opened over a directory or
  inode here); `OWC_NO_LISTING_CACHE=1` is the A/B switch; (4) `columnOf` (process.ts) keeps each file's lines and frame columns while
  `IFileSystem.changeCount` (a process-wide count of ZenFS mutations) is unchanged; a file system without one is asked for size and mtime on every call;
  (5) `next/dist` files are returned unchanged by `NAPI_HOST.babel.transform` (the shim still labels `use client` modules) unless the app's browser targets
  reach back before chrome/edge 94, firefox 93 or safari 16.4, or the file has a dynamic `import()` of a string (Babel turns it into a require, as SWC does);
  Next's loader sends 449 files, 4.9 MB, per stock compile and the guest Babel costs 1 to 5 s a call; the gate is the `OWC_NEXT_DIST` snippet in
  `guest/globals.ts`, which the guard evaluates; (6) file bytes cross the bridge as `ArrayBuffer` (`host.readBytes/writeBytes/appendBytes`; base64 loops in
  QuickJS cost about 2 ms per KB), and `requireTraverse` keeps the directories it found searchable while the guest's own tables and `host.changeCount()` are
  unchanged; (7) `source-patches.ts` is the one place that edits Next's files (exact text, once): `experimental.mcpServer` is false by default there;
  `useTypeScriptCli: true` (a `tsc --showConfig` child, about 8 CPU-seconds) is left alone. Real-Chrome drivers: a hidden Agent Window stops repainting xterm
  and `bsk screenshot` times out, so type ONE line (`... create-next-app ... && cd my-app && npm run dev`), read the header's `running servers: N` and the
  `Preview :3000` link from `bsk sync`, the preview tab's title from `bsk tab list`, and parse `bsk sync --json` with `strict=False`; pre-warm Vite
  (`--force` reloads the first page and swallows typed text).

- **Status, only what was witnessed** (details in the commit bodies). Harness app, non-stock config, JIT source
  import: default `next build` with no flag exits 0 with a `Route (app)` table (2963 s), `next start` on that output
  serves `/` 200 and `/nope` 404. Stock `create-next-app --yes` scaffold (`cacheComponents: true`), JIT source import in
  Node 24, commands typed alone: `npm run build` exits 0 with the `Route (app)` table (3643 s: compile 23.7 min, static
  pages 16.7 min after two 60 s retries); `npm start` on that output serves `/` 200 (10866 bytes) and
  `/nope` 404; `npm run dev` prints the `--webpack` notice and `✓ Ready` and `GET /` answers 200 with the same 13885 bytes
  real Node 24 returns for that scaffold (equal length only, no content diff; first request ~17 min, second ~2 min), also under the browser's default 30 s
  guest budget, with no workStore invariant, no webpack cache failure and no atomic-timer warning. Both runs also printed
  `getaddrinfo ENOTFOUND fonts.googleapis.com` + `Retrying 1/3...` (5 blocks in the build, 2 in the dev run: the Node
  harness's undici 10 s connect timeout while the guest held the thread, by the harness's own log, not proven; neither failed). Open in dev:
  `Error: Route "/": Next.js encountered the unstable value Date.now() while prerendering` from the dev validation render
  (real Node prints nothing; the page is still served), and an immediate `socket hang up` on the harness client's second
  request (a plain sequential `http.get` loop works). Real Chrome (bsk, rebuilt bundle from the scratch tree): the lowering
  program (`STORE={"id":7}` vs `undefined`), `create-next-app --yes` (362 packages, `Success! Created my-app`), and
  `cd my-app && npm run dev` reaching `✓ Ready in 7.2s` with the preview link `:3000`, and the first `GET / 200` printed (3.0 min and
  2.8 min of Next's clock in two runs); and with the gateway changes above the stock page rendered in the preview tab (title `Create Next App`, 8 scripts, hydrated,
  0 failed resources, `layout.css` loaded; the request at 04:25:26 was answered at 05:06:12, `GET / 200 in 2.6min` by Next's clock;
  Tailwind utilities not applied before the Tailwind bullet below, Fast Refresh's WebSocket to `/_next/hmr` fails). Build in a browser: it FAILS at static generation with the stock config (see known-limitations: three runs, 5 and 1 workers, every page over
  Next's 60 s `staticPageGenerationTimeout`) and PASSES with `experimental.cpus: 1` + `staticPageGenerationTimeout: 1800` (route table, ~92 min,
  warm cache); `npm start` of it rendered the page in the preview in ~3 min (hydrated, 0 failed resources).
  Final tree (the bytes published with the bullet above), served on :5173, real Chrome, one typed line, host load average about 25 to 50 (the 15-minute average read 47 afterwards): `running servers: 1` 55 s after the line,
  Preview clicked at 55 s, title `Create Next App` at 141 s (85 s after the click); `layout.css` and two fonts 49 s into the page's life, `webpack.js` 58 s,
  `page.js` and `main-app.js` 73 s; at 229 s `window.next.router` was set, React's `_reactListening` marker was on `document` and the dev overlay was present;
  one failed resource, `/__nextjs_font/geist-latin.woff2` 403 at 229 s, NOT diagnosed (Next's `block-cross-site-dev.js` is where a dev resource gets a 403, but
  a same-origin font GET sends no `Origin`; Vite answers that URL 200 text/html, so the 403 came from the container's server; overlay font only). The earlier "hydrated" flags above came from a weak check
  (`window.next` or `__next_f` present), not from these markers. Do not claim more.

- Gateway (`packages/gateway`, Node + `ws`; uplink `core/src/network/uplink`) is opt-in (`OWC_GATEWAY=1` in playground Vite). `host.docker.internal` needs `OWC_GATEWAY_ALLOW_HOST=5432`. Inbound exposure releases OS-assigned loopback ports on UNEXPOSE; per-session `publicBase` comes from `request.socket.localPort`, NEVER a client Host port. `FETCH`/`FETCH_HEAD` frames are RESERVED, NOT IMPLEMENTED; `POST <path>/fetch` is unary. Gates: `pnpm check:gateway`, `pnpm check:uplink` (14 suites; missing `openssl` FAILS). `check-container-bridge.mts` witnesses `container.expose()` and a NEW-token restart without recreating the container; `docs/VALIDATION_WITNESSES.md` W9 is the full real-Chrome witness on the corrected bundle, W10 a bounded gateway-ONLY restart that keeps a page. TRAP: two absolute workspace links under `apps/playground/node_modules` and `packages/api/node_modules` once pointed at an older `impl` checkout, so W2/W3 and the earlier T3 runs loaded a stale worker bundle. Repoint both at `packages/core`/`packages/api`, restart Vite `--force`, and verify `require.resolve('@open-web-container/core/worker-code')` carries the published-fix markers before any browser witness. Restarting the Vite process hosting the plugin always reloads the page (`/@vite/client` is injected even with `server.hmr:false`). Open: TLS 1.2, UDP, hosted public exposure, ALS invariant, >=95% corpus gate, Fast Refresh `/_next/hmr`.
- Guest TLS is TLS 1.3 only, 145 bundled Node 24.15 roots fetched lazily; a TLS-1.2-only server fails `ERR_SSL_TLSV1_ALERT_PROTOCOL_VERSION`; bulk TLS is about 1 MB/s (details: docs/external-databases.md).
- A `guest/modules/*.ts` snippet is a `String.raw` template: a backtick in a guest comment ends it and tsc reports errors far away.
