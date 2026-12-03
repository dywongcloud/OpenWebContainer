# API reference

Two packages, two surfaces. Both are real on `origin/main`. Every signature below was read from the source, not from the old Readme.

- `@open-web-container/core` exports `OpenWebContainer` (worker-side, **synchronous** filesystem calls) plus `Process`, `ProcessRegistry`, `ProcessManager`, `ProcessEvent`, `ProcessState`, `ShellProcess` and the type `ProcessExecutor`.
- `@open-web-container/api` exports `ContainerManager` (page-side, **asynchronous**, talks to the worker), `VirtualProcess`, `BrowserEventEmitter`, `ContainerOptions`, `ProcessOptions` and `WorkerBridge` (`src/index.ts` re-exports `./container`, `./process` and `./worker`). It does **not** re-export `OpenWebContainer`, and `IframeBridge` / `HostRequest` in `src/iframe/bridge.ts` are internal types imported by `ContainerManager`, not public exports.

## Lifecycle diagrams

Three surfaces, one page-side lifecycle. The diagrams are fenced Mermaid; GitHub renders them in light and dark colour modes. No block uses a categorical palette, so no class or state is encoded by colour alone. Every block is followed by a **Text alternative**. All labels are ASCII. See [Architecture diagrams](architecture.md#diagrams) for the runtime path and [State machines](reference/state-machines.md) for the complete lifecycle tables.

```mermaid
sequenceDiagram
  participant App as Browser page
  participant CM as ContainerManager
  participant WB as WorkerBridge
  participant W as Blob Web Worker
  participant VP as VirtualProcess
  App->>CM: new ContainerManager()
  CM->>WB: initialize(options)
  WB->>W: Blob URL, new Worker, initialize
  W-->>CM: initialized
  App->>CM: await waitForReady()
  App->>CM: await writeFile("/app/hello.js", source)
  App->>CM: await spawn("node", ["/app/hello.js"])
  CM->>WB: sendMessage spawn with request id
  WB->>W: postMessage spawn
  W-->>CM: spawned with pid
  CM->>VP: new VirtualProcess(pid)
  VP-->>App: on("output", handler)
  W-->>CM: processOutput and processExit
  CM-->>VP: emit output, then emit exit
  VP-->>App: exit event with exitCode
  App->>CM: await dispose()
  CM->>WB: dispose
  WB->>W: dispose then terminate
```

**Text alternative.** The page constructs `ContainerManager` and waits for `waitForReady()`. It writes a file, then calls `spawn` with an **array** of arguments. The manager sends a numbered `spawn` request through `WorkerBridge`; the worker replies with the pid and the manager creates a `VirtualProcess`. Output and exit arrive as worker messages and are emitted on that `VirtualProcess`, which exposes `on`, `once`, `off` and `emit` but not `addEventListener`. `dispose()` tears down the worker. Sources: `packages/api/src/container/container.ts:19-60,62-95`, `packages/api/src/worker/bridge.ts:61-92,101-119`, `packages/core/src/worker-entry.ts:28-52`, `docs/api.md` ContainerManager and VirtualProcess sections.

```mermaid
classDiagram
  class ContainerManager {
    +waitForReady() Promise~void~
    +writeFile(path, content) Promise~void~
    +readFile(path) Promise~string~
    +spawn(command, args, options) Promise~VirtualProcess~
    +createPreview(options)
    +getStats() Promise~ContainerStats~
    +dispose() Promise~void~
    +isReady
    +isDisposed
  }
  class WorkerBridge {
    +initialize(options) Promise~void~
    +sendMessage(message, timeout)
    +onMessage(handler)
    +dispose() Promise~void~
  }
  class VirtualProcess {
    +pid
    +command
    +args
    +write(input) Promise~void~
    +kill() Promise~void~
    +on(event, handler)
    +once(event, handler)
  }
  class BrowserEventEmitter {
    +on(event, handler)
    +once(event, handler)
    +off(event, handler)
    +emit(event, data)
  }
  ContainerManager --> WorkerBridge : owns one
  ContainerManager --> VirtualProcess : creates
  VirtualProcess --|> BrowserEventEmitter : extends
```

**Text alternative.** `ContainerManager` owns one `WorkerBridge` and creates `VirtualProcess` instances. `VirtualProcess` extends `BrowserEventEmitter`, which is why it has `on`, `once`, `off` and `emit` and why its event map has exactly `output`, `exit` and `error`. The **core** `Process` class is a different surface: it adds typed `addEventListener` overloads for `start`, `exit`, `error`, `message` and `spawn_child`, and file calls there are synchronous. The manager has no `deleteDirectory`, `readFileBytes` or `listFilesPaced`; core has all three. Sources: `docs/api.md` method and event tables, `packages/api/src/process/process.ts`, `packages/core/src/process/base/process.ts:292-300`, `packages/api/src/container/types.ts`, `packages/api/src/process/types.ts`.

```mermaid
stateDiagram-v2
  [*] --> Spawned: spawn returns a VirtualProcess
  Spawned --> Streaming: output event, output and isError
  Streaming --> Streaming: another output event
  Streaming --> Exited: exit event with exitCode
  Spawned --> Exited: exit event with no prior output
  Streaming --> Errored: error event with Error
  Spawned --> Errored: error event with Error
  Exited --> [*]
  Errored --> [*]
```

**Text alternative.** `VirtualProcess` has only three events. `output` carries `{ output, isError }` and may repeat; `exit` carries `{ exitCode: number | null }`; `error` carries `{ error: Error }`. There is no `start` or `message` event on this class. `isRunning`, `exitCode`, `startTime`, `endTime` and `uptime` are getters over the same process record. Sources: `packages/api/src/process/types.ts:17-21`, `packages/api/src/process/process.ts:12-15,64-67,89-116`, and the ProcessEventMap table on this page.

**Transition table.**

| From | Event | To |
| --- | --- | --- |
| start | spawn returns a VirtualProcess | Spawned |
| Spawned | output event | Streaming |
| Streaming | another output event | Streaming |
| Spawned | exit with no prior output | Exited |
| Streaming | exit event | Exited |
| Spawned | error event | Errored |
| Streaming | error event | Errored |
| Exited | terminal | end |
| Errored | terminal | end |

## `OpenWebContainer` (`packages/core/src/container.ts`)

```ts
import { OpenWebContainer } from '@open-web-container/core';

const core = new OpenWebContainer(); // constructor(options: ContainerOptions = {})
await core.dispose();                // async dispose(): Promise<void>
```

`core.ContainerOptions` (`packages/core/src/container.ts:28-38`):

| Field | Type | Meaning |
| --- | --- | --- |
| `debug?` | `boolean` | Debug logging |
| `onServerListen?` | `(port: number) => void` | A guest server began listening |
| `onServerClose?` | `(port: number) => void` | A guest server closed |
| `guestBudgetMs?` | `number` | Uninterrupted guest-execution budget; default 30000, `0` disarms the runaway guard |
| `uplink?` | `{ url, token, retryMs? }` or `() => Promise<UplinkOption \| undefined>` (`packages/api/src/container/types.ts:1-7,22`) | The gateway used for `net`/`tls` egress, guest-asked inbound exposure and the routed REST/fetch proxy (`discoverGateway()` finds the page's own server's). Without one those three routes are unavailable, but CORS-allowed page-side `fetch` still works (`docs/external-databases.md:3`). The G5 wiring extends the option with an optional `gatewayFetchUrl` and a `configureGateway` worker message (`packages/core/src/worker-entry.ts`, `packages/api/src/worker/bridge.ts`, implementation contract G5); exact signatures live in those files. See [External databases](external-databases.md) |

`SpawnOptions` (`:40-47`): `cwd?`, `env?`, `pid?`, `beforeStart?`.

`setAsyncLowerer(lowerer?, onSkip?, onModule?)` (`packages/core/src/process/executors/node/runtime/async-lowering.ts`, exported from `@open-web-container/core`) turns async lowering on for the container of the worker it runs in, with a synchronous source transform `(script, file) => string`, or off with `undefined`. The playground's worker turns it on with Babel (`babel-lowerer.ts`). `onSkip(file, reason)` hears of every file the lowering could not handle and of every lowered text the engine refused, and `onModule(file, outcome)` of what became of each module and `eval` that holds async code (`lowered`, `unchanged`, `denied`, `oversize`, `skipped`). Which processes are lowered is decided per process by its entry: the Next.js CLI (`node_modules/next/dist/**` or `node_modules/.bin/next`), and a child started from inside `node_modules/next/dist`, unless its environment says `OWC_ASYNC_LOWERING=0`; any other entry, children of the CLI included, only with `OWC_ASYNC_LOWERING=1`. Why, and what it changes, is in [known limitations](known-limitations.md#nextjs-16-runs-on-webpack-with-its-async-code-lowered).

### Files and directories (synchronous)

| Method | Signature |
| --- | --- |
| `writeFile` | `(path: string, content: string \| Uint8Array): void` |
| `readFile` | `(path: string): string \| undefined` |
| `readFileBytes` | `(path: string): Uint8Array \| undefined` |
| `deleteFile` | `(path: string): void` |
| `listFiles` | `(basePath: string = '/'): string[]` |
| `listFilesPaced` | `(basePath: string = '/'): Promise<string[]>` — slices the walk so a foreground child keeps the one thread |
| `createDirectory` | `(path: string): void` |
| `deleteDirectory` | `(path: string): void` |
| `listDirectory` | `(path: string): string[]` |

`writeFile` stores a `Uint8Array` as its bytes. The text form is lossy on binary: a `.wasm` written as text comes back longer and WebAssembly rejects it. Use `readFileBytes` to check a byte write.

### Processes

```ts
spawn(
    executablePath: string,
    args: string[] = [],
    parentPid?: number,
    options: SpawnOptions = {}
): Promise<Process>
```

`args` is an **array**. `spawn('node', ['/app/hello.js'])`, not `spawn('node', '/app/hello.js')`.

Other process methods: `getProcess(pid): Process | undefined`, `listProcesses(): Process[]`, `getProcessInfo(process): ProcessInfo`, `getChildProcesses(parentPid): Process[]`, `getProcessTree(pid): ProcessTree`, `getFullProcessTree(): ProcessTree[]`, `printProcessTree(tree, indent = ''): string`, `terminateProcessTree(pid): Promise<void>`, `registerProcessExecutor(type, executor): void`, `onOutput(callback): () => void`, `readonly networkManager: NetworkManager`.

Network helpers: `handleHttpRequest(request: HostRequest, port: number): Promise<Response>`, `registerServer(pid, port, type, options?): string`, `unregisterServer(port, type): void`, `getNetworkStats(): NetworkStats`, `listServers(): VirtualServer[]`. Internal to the network package, not re-exported from `@open-web-container/core`, the G3 wiring adds `registerHostTarget`, `openHostConnection` and `watchHostListeners` plus the `ListenerInfo`/`ListenerEvent`/`ListenerObserver` observer surface so an inbound connection can be attached to a guest listener and its listen/close/release events observed (`packages/core/src/network/virtual/host-http.ts`, `packages/core/src/network/virtual/hub.ts`, implementation contract G3). These are declared surfaces, not a claim that a check passed.

### Process events (core)

`ProcessEvent` (`packages/core/src/process/base/types.ts`):

| Value | Literal |
| --- | --- |
| `START` | `'start'` |
| `EXIT` | `'exit'` |
| `ERROR` | `'error'` |
| `MESSAGE` | `'message'` |
| `SPAWN_CHILD` | `'spawn_child'` |

`Process` extends `BrowserEventEmitter` and provides typed `addEventListener` overloads for all five (`packages/core/src/process/base/process.ts:292-300`), and inherits `on`, `off` and `emit`. `MESSAGE` data is `{ stdout?: string; stderr?: string }`; `EXIT` data is `{ pid, exitCode, uptime }`.

```ts
const proc = await core.spawn('node', ['/app/hello.js']);
proc.addEventListener('message', (d) => console.log(d.stdout));
proc.addEventListener('error', (d) => console.error(d.error));
proc.addEventListener('exit', (d) => console.log(d.exitCode));
```

## `ContainerManager` (`packages/api/src/container/container.ts`)

```ts
import { ContainerManager } from '@open-web-container/api';

const container = new ContainerManager();          // constructor(options: ContainerOptions = {})
await container.waitForReady();                     // waitForReady(): Promise<void>
```

`api.ContainerOptions` (`packages/api/src/container/types.ts`): `debug?`, `maxProcesses?`, `memoryLimit?`, `coep?: 'require-corp' | 'credentialless' | 'none'`, `asyncLowering?: boolean` (`false` leaves every async function as written, so a Next.js server loses its request state at the first `await`), `onServerListen?`, `onServerClose?`, and `uplink?: UplinkOption | (() => Promise<UplinkOption | undefined>)` (`types.ts:1-7,22`). Defaults (`container.ts:19-26`): `debug=false`, `maxProcesses=10`, `memoryLimit=512 * 1024 * 1024`, `coep='none'`. `WorkerBridge` fixes `coep` at first boot. The G5 wiring extends `UplinkOption` with an optional `gatewayFetchUrl` and adds a `configureGateway` worker message that calls `Uplink.reconfigure` on gateway restart; `discoverGateway()` returns `{url, token, fetchUrl}` (`packages/api/src/gateway.ts`, `packages/api/src/worker/bridge.ts`, `packages/core/src/worker-entry.ts`, `packages/core/src/network/uplink/types.ts`, implementation contract G2/G5). Exact TypeScript signatures are in those files after the main thread's writes; no browser witness for token refresh is claimed here.

`ProcessOptions` (`packages/api/src/process/types.ts`): `cwd?`, `env?`.

### Files and directories (asynchronous)

| Method | Signature |
| --- | --- |
| `writeFile` | `(path: string, content: string): Promise<void>` |
| `readFile` | `(path: string): Promise<string>` |
| `deleteFile` | `(path: string, recursive?: boolean): Promise<void>` |
| `listFiles` | `(path?: string): Promise<string[]>` |
| `createDirectory` | `(path: string): Promise<void>` |
| `listDirectory` | `(path: string): Promise<string[]>` |

There is **no `deleteDirectory`**, no `readFileBytes` and no `listFilesPaced` on `ContainerManager`. `listFiles` uses a 180000 ms request budget because a whole-tree walk shares the worker's one thread.

### Processes

```ts
spawn(
    command: string,
    args: string[] = [],
    options: ProcessOptions = {}
): Promise<VirtualProcess>
```

Also: `getProcess(pid): VirtualProcess | undefined`, `listProcesses(): VirtualProcess[]`, `getStats(): Promise<ContainerStats>`, `handleHttpRequest(request, port): Promise<Response>`, `listActiveServers()`, `createPreview(options: { port: number; styles?: Partial<CSSStyleDeclaration> })`, `dispose(): Promise<void>`, and the getters `isReady`, `isDisposed`, `processCount`, `containerOptions`.

The G5 wiring declares a typed `expose(port, kind)` path from `ContainerManager` through the worker back with the `Exposed` result, an `onExposure` event and a visible indicator listing active exposure URLs (`packages/api/src/container/container.ts`, `packages/api/src/worker/bridge.ts`, `packages/core/src/worker-entry.ts`, `apps/playground/src/App.tsx`, implementation contract G5). `Exposed`, `ExposeRequest`, `UplinkExposure` and `UplinkExposureHandlers` are the contract's names (`packages/gateway/src/protocol.ts:234-258`, `packages/core/src/network/uplink/types.ts`, implementation contract G2/G5). Every value is passed explicitly and no ambient state is used; the gateway mints the label, port and id (`protocol.ts:239-245`). Read those source files for the exact signatures after the writes land; this page does not claim a check or browser witness for them. The bearer token is passed in a HEADER from explicit config, never in a URL (implementation contract G4/G5).

`VirtualProcess` (`packages/api/src/process/process.ts`): `readonly pid`, `command`, `args`; `write(input): Promise<void>`, `kill(): Promise<void>`, `getStats(): ProcessStats`; getters `isRunning`, `exitCode`, `startTime`, `endTime`, `uptime`. It extends `BrowserEventEmitter` and exposes `on`, `once`, `off` and `emit` — **there is no `addEventListener`** on this class.

`ProcessEventMap` (`packages/api/src/process/types.ts`) has three entries:

| Event | Payload |
| --- | --- |
| `'output'` | `{ output: string; isError: boolean }` |
| `'exit'` | `{ exitCode: number \| null }` |
| `'error'` | `{ error: Error }` |

`ProcessEvent` in the api package lists `OUTPUT='output'`, `EXIT='exit'`, `ERROR='error'`, `SPAWN_CHILD='spawn_child'`. **There is no `'start'` or `'message'` event on `VirtualProcess`** — use `'output'`.

```ts
const proc = await container.spawn('sh', ['-c', 'echo hello']);
proc.on('output', ({ output, isError }) => (isError ? console.error : console.log)(output));
proc.once('exit', ({ exitCode }) => console.log('exit', exitCode));
```

## What the old Readme's examples got wrong

The former chronological Readme imported `OpenWebContainer` from `@open-web-container/core` (`docs/reference/compatibility-notes.md:1287`), so most of its Usage calls are **real on the core class** and are kept above: `writeFile`/`readFile`/`deleteDirectory` are synchronous there, and `shell.addEventListener('exit', ...)` is valid on the core `Process` (`base/process.ts:292-298`). Two calls in those examples are not usable as written, and the api class is a different surface:

| Old Readme text | Corrected form |
| --- | --- |
| `container.spawn('node', '/app/hello.js')` | `args` is `string[] = []`, never a bare string: `spawn('node', ['/app/hello.js'])`. This is the **only** argument-shape error in the old examples. |
| `if (shell instanceof ShellProcess) { await shell.executeCommand('mkdir /app'); }` | **Dropped.** `executeCommand` is a private method of `ShellProcess` (`packages/core/src/process/executors/shell/process.ts:848`), not public API. Use `container.spawn('sh', ['-c', 'mkdir /app'])`. |
| `process.addEventListener('start' \| 'message' \| 'error' \| 'exit', ...)` | Valid on the **core** `Process`. If you copied it onto a page-side `VirtualProcess`, it will not work: that class has `on`/`once`/`off`/`emit` and only `output`/`exit`/`error`. |
| `container.deleteDirectory('/app')`, `container.writeFile(...)`, `container.readFile(...)` | Real on the **core** class, absent from `ContainerManager`. On the api class use `await container.createDirectory(...)`, `await container.writeFile(...)`, `await container.readFile(...)`; there is no `deleteDirectory` there. |

The old Readme also listed `pnpm core:dev`, `pnpm core:build`, `pnpm format`, `pnpm changeset`, `pnpm version-packages` and `pnpm release` as development commands, plus `pnpm lint` and `pnpm test` at the root. None of the first six exists in any of the four manifests. `lint` exists in **none** of the four manifests: the `lint` scripts in `packages/core`, `packages/api` and `apps/playground` were all removed by the owc-git8 fix, and none is declared at the root, so `pnpm lint` at the repo root is undefined; root `test` is a failing placeholder, not a test runner. See [Development](development.md) for the scripts that do exist.

`CONTRIBUTING.md` is corrected in place, not left verbatim: the clone URL now matches the repository `clone_url`, the prerequisite names host Node v24.15.0 used by the differential harness (no `engines` field exists), the root `pnpm test` / `pnpm lint` placeholders are NOT replaced by working test commands: this repository ships no test files, no test runner and no working ESLint gate, and `CONTRIBUTING.md` now names the commands that do work (`pnpm build` and `pnpm turbo run check-types --force`), `setDebugMode` (not exported by `@open-web-container/core`) is replaced by `new OpenWebContainer({ debug: true })`, and the Code of Conduct and issue-tracker claims were removed because the tree has no CODE_OF_CONDUCT file and `has_issues=false`. Use this page and [Development](development.md) as the authoritative command list.

## Next

- [Getting started](getting-started.md) for a working end-to-end example.
- [Architecture](architecture.md) for what each layer does and the nine system diagrams.
- [State machines](reference/state-machines.md) for container and process lifecycle tables.
- [Known limitations](known-limitations.md) before designing around `fetch` or raw sockets.
