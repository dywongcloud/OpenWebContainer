import { IFileSystem } from '../../../filesystem';
import type { PathStat } from '../../../filesystem';
import { NetworkManager } from '../../../network/manager';
import { base64ToBytes } from '../../../utils/bytes';
import { Process, ProcessEvent, ProcessState, ProcessType, processOf } from '../../base';
import { QuickJSAsyncWASMModule, QuickJSContext, QuickJSHandle, QuickJSRuntime, newQuickJSAsyncWASMModuleFromVariant } from 'quickjs-emscripten';
import variant from "@jitl/quickjs-singlefile-browser-release-asyncify"
import { BOOTSTRAP_SRC } from './runtime/bootstrap';
import { installHostBridge } from './runtime/host-bridge';
import { NodeResolver, dirnameOf, isPathSpecifier, joinPaths, normalizeAbsolute, percentDecode, readFileUrl, urlSchemeOf, urlSuffixOf, withoutUrlSuffix } from './runtime/resolver';
import { RuntimeServices } from './runtime/services';
import { CapabilityContext, CapabilityEnvelope } from './runtime/capabilities/types';
import { errorEnvelope, invokeAsync, invokeSync, invokeSyncBytes, invokeSyncBytesOut, invokeSyncMaybe } from './runtime/capabilities/dispatch';
import type { MaybeAsync } from './runtime/capabilities/dispatch';
import { CAPABILITIES } from './runtime/capabilities/index';
import { bindVmRuntime, armVmBudget, cancelVmRuntime, takeVmInterruption, unbindVmRuntime, yieldVmSlice } from './runtime/capabilities/vm';
import { enterSyncRun, leaveSyncRun, nodeSyncRunner, sleepMs, syncRunActive } from './pump';
import type { NodeFlagAnswer, NodeRunOptions } from './flags';
import { NODE_TEST_DISCOVERY_SOURCE, parseNodeOptions } from './flags';
import { NODE_VERSION } from './runtime/guest/globals';
import { parseEnvFile } from './runtime/env-file';
import { CONTAINER_WORKDIR, containerEnv } from '../default-env';
import type { SyncChildRequest, SyncChildResult } from './pump';

const RESERVED_WORDS = new Set([
    'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do', 'else',
    'enum', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in', 'instanceof',
    'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof', 'var', 'void',
    'while', 'with', 'yield', 'let', 'static', 'implements', 'interface', 'package', 'private', 'protected',
    'public', 'await', 'arguments', 'eval'
]);

/** The status node leaves with when it refuses its own options, or the ones `NODE_OPTIONS` carries. */
const BAD_OPTION_EXIT = 9;

/** The status node leaves with when the snapshot `--snapshot-blob` names is one it cannot open. */
const SNAPSHOT_BLOB_EXIT = 14;

/**
 * How often watch mode looks at the files it watches. Node's own watcher debounces a change by
 * 200 ms; this container has no watcher to be told by, so it looks, and the interval is what stands
 * in for the debounce.
 */
const WATCH_POLL_MS = 150;

/** The most files one look at the tree takes in: a walk past it is a walk nothing asked for. */
const WATCH_FILE_LIMIT = 4000;

/** The directories watch mode never walks into, as node's own watcher never does. */
const WATCH_SKIP_DIRECTORIES = new Set(['node_modules', '.git']);

/**
 * What host node writes when `--watch-path` names a path that is not there: the watcher it builds
 * on `fs.watch` throws, and the throw is the whole of the report -- no entry is run at all. Captured
 * from the build NODE_VERSION names, the way the usage block is; the path is the one the line named,
 * resolved the way node resolves it before it watches.
 */
function watchPathMissingText(path: string): string {
    return 'node:internal/fs/watchers:324\n' +
        '    throw error;\n' +
        '    ^\n' +
        '\n' +
        `Error: ENOENT: no such file or directory, watch '${path}'\n` +
        '    at FSWatcher.<computed> (node:internal/fs/watchers:316:19)\n' +
        '    at watch (node:fs:2538:36)\n' +
        '    at FilesWatcher.watchPath (node:internal/watch_mode/files_watcher:117:21)\n' +
        '    at node:internal/main/watch_mode:88:53\n' +
        '    at Array.forEach (<anonymous>)\n' +
        '    at node:internal/main/watch_mode:88:1 {\n' +
        '  errno: -2,\n' +
        "  syscall: 'watch',\n" +
        "  code: 'ENOENT',\n" +
        `  path: '${path}',\n` +
        `  filename: '${path}'\n` +
        '}\n' +
        '\n' +
        `Node.js ${NODE_VERSION}\n`;
}

/**
 * What a source threw when it threw something that is not an Error: node writes such a value with no
 * stack behind it, and a string bare where `inspect` would quote it.
 */
interface ThrownValue {
    /** `typeof` the value, with `null` as a kind of its own: the two shapes node prints differ. */
    kind: string;
    /** The string itself, for a throw of one: node writes `boom` and not `'boom'`. */
    text?: string;
}

/**
 * A failure inside guest code, already formatted the way Node prints it.
 *
 * `whole` marks a message that is the whole of what the run writes -- a preload that is not there,
 * which node reports with the loader's dump and not in the shape of the source that never ran.
 */
class GuestFailure extends Error {
    readonly whole: boolean;
    readonly thrown?: ThrownValue;

    constructor(message: string, whole = false, thrown?: ThrownValue) {
        super(message);
        this.whole = whole;
        this.thrown = thrown;
    }
}

/**
 * The pieces of a QuickJS context the unwind-aware calls need. `quickjs-emscripten` keeps them
 * protected, and the variant that supplies them is pinned in packages/core/package.json.
 */
interface GuestFfi {
    ctx: { value: number };
    rt: { value: number };
    memory: {
        /** The malloc'd cell holding the argument handles: freed once the call has answered. */
        toPointerArray(handles: QuickJSHandle[]): { value: number; dispose(): void };
        newMutablePointerArray(length: number): { value: { ptr: number; typedArray: Int32Array }; dispose(): void };
        heapValueHandle(ptr: number): QuickJSHandle;
    };
    ffi: {
        QTS_ResolveException(ctx: number, valuePtr: number): number;
        QTS_FreeValuePointer(ctx: number, valuePtr: number): void;
    };
    module: {
        /** The fourth argument is what matters: see `unwindAwareCall`. */
        cwrap(name: string, returnType: string, argTypes: string[], opts?: object): (...args: number[]) => number | Promise<number>;
    };
}

/** One guest call, in the shape `context.callFunction` answers with: a value, or the error thrown. */
interface GuestCallResult {
    error?: QuickJSHandle;
    value?: QuickJSHandle;
}

/**
 * An Emscripten export that can unwind, bound through the route that keeps the unwind.
 *
 * The guest runs on an Asyncify build, so a host function a guest called synchronously may suspend:
 * the wasm stack is saved, the host finishes its work, and the stack is rewound so the guest goes on
 * inside the very statement that called. `cwrap` hides that: when every argument of an export is a
 * number it hands back the raw wasm export, which answers a suspended call with a dummy value and
 * drops the promise that would settle when the guest resumes. An options argument -- even an empty
 * one -- keeps the wrapper around the export instead, and that wrapper turns an unwind into a promise
 * while leaving an ordinary call the plain synchronous answer it has always been. (Its `async` option
 * would promise on every call, which is the one thing this cannot have: a guest step that always
 * suspends is a guest that can never be stepped synchronously again.)
 */
function unwindAwareCall(guest: GuestFfi, name: string, argTypes: string[]): (...args: number[]) => number | Promise<number> {
    return guest.module.cwrap(name, 'number', argTypes, {});
}

function guestCallResult(guest: GuestFfi, resultPtr: number): GuestCallResult {
    const errorPtr = guest.ffi.QTS_ResolveException(guest.ctx.value, resultPtr);
    if (errorPtr) {
        guest.ffi.QTS_FreeValuePointer(guest.ctx.value, resultPtr);
        return { error: guest.memory.heapValueHandle(errorPtr) };
    }
    return { value: guest.memory.heapValueHandle(resultPtr) };
}

/** `context.callFunction`, on a route that keeps an unwind: a promise only when the guest suspended. */
function callFunctionMaybe(context: QuickJSContext, fn: QuickJSHandle, thisVal: QuickJSHandle, args: QuickJSHandle[]): MaybeAsync<GuestCallResult> {
    const guest = context as unknown as GuestFfi;
    const call = unwindAwareCall(guest, 'QTS_Call', ['number', 'number', 'number', 'number', 'number']);
    /* The argument cells are freed once the call is answered, not as soon as it returns: a call that
       suspended answers on the rewind, and the guest's own handles have to live that long. */
    const pointers = guest.memory.toPointerArray(args);
    const raw = call(guest.ctx.value, fn.value, thisVal.value, args.length, pointers.value);
    const finish = (resultPtr: number): GuestCallResult => {
        const result = guestCallResult(guest, resultPtr);
        pointers.dispose();
        return result;
    };
    return raw instanceof Promise ? raw.then(finish) : finish(raw);
}

/** `runtime.executePendingJobs`, on the same route: one promise job may itself suspend the guest. */
function executePendingJobsMaybe(context: QuickJSContext, limit: number): MaybeAsync<GuestCallResult> {
    const guest = context as unknown as GuestFfi;
    const run = unwindAwareCall(guest, 'QTS_ExecutePendingJob', ['number', 'number', 'number']);
    const ctxOut = guest.memory.newMutablePointerArray(1);
    const raw = run(guest.rt.value, limit, ctxOut.value.ptr);
    const finish = (valuePtr: number): GuestCallResult => {
        // the cell is malloc'd, so it still reads what the job wrote once the guest has rewound
        const noJobRan = ctxOut.value.typedArray[0] === 0;
        ctxOut.dispose();
        const result = guest.memory.heapValueHandle(valuePtr);
        /* What the job answered is the count of jobs run, and it is the job's exception instead:
           the two are told apart the way `runtime.executePendingJobs` tells them apart. */
        if (noJobRan || context.typeof(result) === 'number') {
            result.dispose();
            return { value: undefined };
        }
        return { error: result };
    };
    return raw instanceof Promise ? raw.then(finish) : finish(raw);
}

/**
 * An ArrayBuffer holding exactly `bytes`, which QuickJS can take as one value: `newArrayBuffer`
 * copies a whole buffer, so a view over part of one is copied into a buffer of its own first.
 */
function exactArrayBuffer(bytes: Uint8Array): ArrayBuffer {
    if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) return bytes.buffer as ArrayBuffer;
    return bytes.slice().buffer;
}

/** The QuickJS module the last boot loaded: a synchronous child boots on it, since it cannot await a new load. */
let lastQuickJs: QuickJSAsyncWASMModule | undefined;

/**
 * How long a guest may run without reaching the host before it is treated as a runaway and stopped.
 * A guest loop blocks the host thread, so no host timer can end it: the QuickJS interrupt handler
 * carries this bound and stops the guest the way Node's `vm` timeout stops a script. A program that
 * reaches the host in bursts -- which is every program that reads a file, writes output or awaits
 * anything -- starts the stretch again each time and is never stopped by it.
 */
const DEFAULT_GUEST_BUDGET_MS = 30_000;
/** How many characters of source the stack-column cache holds before it starts over. */
const COLUMN_SOURCE_CHARS = 64 * 1024 * 1024;

/** Microseconds on the clock V8 writes a profile's timestamps in: whole microseconds since the epoch. */
function profileMicros(): number {
    return Date.now() * 1000;
}

/** The stamp of node's own default profile name -- `20261101.121241`: local date, then local time. */
function profileStamp(now: number = Date.now()): string {
    const at = new Date(now);
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${at.getFullYear()}${pad(at.getMonth() + 1)}${pad(at.getDate())}.` +
        `${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
}

/**
 * The heap profile node writes: the root of a tree with no samples under it, which is what a run
 * too short for one sampling interval to elapse in leaves behind, and what node writes for one.
 */
const HEAP_PROFILE_TEXT = '{"head":{"callFrame":{"functionName":"(root)","scriptId":"0","url":"","lineNumber":-1,' +
    '"columnNumber":-1},"selfSize":0,"id":1,"children":[]},"samples":[]}';

/** The CPU profile node writes: the root and `(program)`, the span of the run, and no samples. */
function cpuProfileText(startUs: number, endUs: number): string {
    return '{"nodes":[' +
        '{"id":1,"callFrame":{"functionName":"(root)","scriptId":"0","url":"","lineNumber":-1,"columnNumber":-1},' +
        '"hitCount":0,"children":[2]},' +
        '{"id":2,"callFrame":{"functionName":"(program)","scriptId":"0","url":"","lineNumber":-1,"columnNumber":-1},"hitCount":0}' +
        `],"startTime":${startUs},"endTime":${endUs},"samples":[],"timeDeltas":[]}`;
}

/** What Node 24 says when require() is asked for an ES module graph with top-level await. */
const REQUIRE_ASYNC_MESSAGE = 'require() cannot be used on an ESM graph with top-level await. Use import() instead.' +
    ' To see where the top-level await comes from, use --experimental-print-required-tla.';

/**
 * What node writes for a `node <entry>` whose entry resolves to nothing: the preamble of the loader
 * line that threw, the name of what it could not find, the eight frames of its CommonJS loader, the
 * error's own `code` and `requireStack`, and the trailer. Captured from the build NODE_VERSION names,
 * as the usage block is: a frame names a file this container does not have, at a line only that build
 * knows, so there is nothing here to read them from.
 *
 * `requireStack` is empty because the run never got as far as a module that requires: the entry is
 * the one module node loads with nothing behind it. A `require()` of a module that is not there,
 * which has a stack of its own, is built in the guest and reads differently.
 */
function entryNotFoundText(named: string): string {
    return 'node:internal/modules/cjs/loader:1479\n' +
        '  throw err;\n' +
        '  ^\n' +
        '\n' +
        `Error: Cannot find module '${named}'\n` +
        '    at Module._resolveFilename (node:internal/modules/cjs/loader:1476:15)\n' +
        '    at wrapResolveFilename (node:internal/modules/cjs/loader:1049:27)\n' +
        '    at defaultResolveImplForCJSLoading (node:internal/modules/cjs/loader:1073:10)\n' +
        '    at resolveForCJSWithHooks (node:internal/modules/cjs/loader:1094:12)\n' +
        '    at Module._load (node:internal/modules/cjs/loader:1262:25)\n' +
        '    at wrapModuleLoad (node:internal/modules/cjs/loader:255:19)\n' +
        '    at Module.executeUserEntryPoint [as runMain] (node:internal/modules/run_main:154:5)\n' +
        '    at node:internal/main/run_main_module:33:47 {\n' +
        "  code: 'MODULE_NOT_FOUND',\n" +
        '  requireStack: []\n' +
        '}\n' +
        '\n' +
        `Node.js ${NODE_VERSION}`;
}

/**
 * What node writes for a `node --check <file>` whose file resolves to nothing: the same loader dump
 * as a missing entry, with the two frames of the check path behind it instead of the run path's.
 */
function checkNotFoundText(named: string): string {
    return 'node:internal/modules/cjs/loader:1479\n' +
        '  throw err;\n' +
        '  ^\n' +
        '\n' +
        `Error: Cannot find module '${named}'\n` +
        '    at node:internal/modules/cjs/loader:1476:15\n' +
        '    at node:internal/main/check_syntax:33:20 {\n' +
        "  code: 'MODULE_NOT_FOUND',\n" +
        '  requireStack: []\n' +
        '}\n' +
        '\n' +
        `Node.js ${NODE_VERSION}`;
}

/**
 * The frames node writes behind a `require()` of a module that is not there: the resolve, the load
 * it is part of, and then the call site -- which is the only frame that is not one of node's own,
 * and the one `at` line the caller supplies.
 */
const REQUIRE_FRAMES = [
    '    at Module._resolveFilename (node:internal/modules/cjs/loader:1476:15)',
    '    at wrapResolveFilename (node:internal/modules/cjs/loader:1049:27)',
    '    at defaultResolveImplForCJSLoading (node:internal/modules/cjs/loader:1073:10)',
    '    at resolveForCJSWithHooks (node:internal/modules/cjs/loader:1094:12)',
    '    at Module._load (node:internal/modules/cjs/loader:1262:25)',
    '    at wrapModuleLoad (node:internal/modules/cjs/loader:255:19)',
    '    at Module.require (node:internal/modules/cjs/loader:1576:12)',
    '    at require (node:internal/modules/helpers:153:16)'
];

/**
 * The dump node writes for a `require()` of a module that is not there: the loader's own dump, with
 * the require stack of the module that asked for it and the frame of the call that asked.
 *
 * `frame` is the call site, in the words node writes it -- `at [eval]:1:1` for a `require` written
 * in a `-e` source, and the line of the file for one written in a module.
 */
function moduleNotFoundText(named: string, requireStack: string[], frame: string): string {
    const asked = requireStack.length === 0
        ? ''
        : `Require stack:\n${requireStack.map((entry) => `- ${entry}`).join('\n')}\n`;
    const tail = [...REQUIRE_FRAMES, frame, '    at runScriptInThisContext (node:internal/vm:219:10) {'];
    return 'node:internal/modules/cjs/loader:1479\n' +
        '  throw err;\n' +
        '  ^\n' +
        '\n' +
        `Error: Cannot find module '${named}'\n` +
        asked +
        tail.join('\n') + '\n' +
        "  code: 'MODULE_NOT_FOUND',\n" +
        `  requireStack: [${requireStack.map((entry) => ` '${entry}'`).join(', ')} ]\n` +
        '}\n' +
        '\n' +
        `Node.js ${NODE_VERSION}`;
}

/**
 * What node writes when a module `-r` / `--require` named is not there: the loader's dump with the
 * preload's own require stack and the frames of the preload path. A preload is loaded before any
 * entry, so nothing of the source the line asked for is on the stack and none of it is quoted back.
 *
 * A preload named without a path in front of it is one of those: node resolves `-r` the way it
 * resolves a `require` from the internal preload module, which is what makes `node -r pre.js` fail
 * with `Cannot find module 'pre.js'` where the file `pre.js` is sitting in the working directory.
 */
function preloadNotFoundText(named: string): string {
    return 'node:internal/modules/cjs/loader:1479\n' +
        '  throw err;\n' +
        '  ^\n' +
        '\n' +
        `Error: Cannot find module '${named}'\n` +
        'Require stack:\n' +
        '- internal/preload\n' +
        '    at Module._resolveFilename (node:internal/modules/cjs/loader:1476:15)\n' +
        '    at wrapResolveFilename (node:internal/modules/cjs/loader:1049:27)\n' +
        '    at defaultResolveImplForCJSLoading (node:internal/modules/cjs/loader:1073:10)\n' +
        '    at resolveForCJSWithHooks (node:internal/modules/cjs/loader:1094:12)\n' +
        '    at Module._load (node:internal/modules/cjs/loader:1262:25)\n' +
        '    at wrapModuleLoad (node:internal/modules/cjs/loader:255:19)\n' +
        '    at Module.require (node:internal/modules/cjs/loader:1576:12)\n' +
        '    at node:internal/modules/cjs/loader:2122:12\n' +
        '    at loadPreloadModules (node:internal/process/pre_execution:711:5)\n' +
        '    at initializeModuleLoaders (node:internal/process/pre_execution:243:5) {\n' +
        "  code: 'MODULE_NOT_FOUND',\n" +
        "  requireStack: [ 'internal/preload' ]\n" +
        '}\n' +
        '\n' +
        `Node.js ${NODE_VERSION}`;
}

/**
 * The frames node writes behind the frame of the source's own on a `-e`/`-p` run that threw: the
 * compile of the source, the wrapper it was run in, and the two internals that got there. Captured
 * from the build NODE_VERSION names, as the usage block is -- a frame names a file this container
 * does not have, at a line only that build knows, so there is nothing here to read them from.
 */
const EVAL_RUNTIME_FRAMES = [
    '    at runScriptInThisContext (node:internal/vm:219:10)',
    '    at node:internal/process/execution:451:12',
    '    at [eval]-wrapper:6:24',
    '    at runScriptInContext (node:internal/process/execution:449:60)',
    '    at evalFunction (node:internal/process/execution:283:30)',
    '    at evalTypeScript (node:internal/process/execution:295:3)',
    '    at node:internal/main/eval_string:71:3'
];

/**
 * The frames node writes behind the body of a CommonJS module that ran as the entry, and the one it
 * writes for a module a `require` loaded. Captured from the build NODE_VERSION names, as the frames
 * of a module that is not there are.
 */
const CJS_RUN_FRAMES = [
    '    at Module._compile (node:internal/modules/cjs/loader:1830:14)',
    '    at Object..js (node:internal/modules/cjs/loader:1961:10)',
    '    at Module.load (node:internal/modules/cjs/loader:1553:32)',
    '    at Module._load (node:internal/modules/cjs/loader:1355:12)',
    '    at wrapModuleLoad (node:internal/modules/cjs/loader:255:19)'
];
const CJS_RUN_TAIL = [
    '    at Module.executeUserEntryPoint [as runMain] (node:internal/modules/run_main:154:5)',
    '    at node:internal/main/run_main_module:33:47'
];

/** The trailer every report node writes on stderr ends with. */
const REPORT_TRAILER = `\n\nNode.js ${NODE_VERSION}`;

/**
 * The eight bits of `code` a process leaves with: all a status the operating system carries, and so
 * all host node 24.15 hands on -- 256 leaves 0, -1 leaves 255 and -3 leaves 253.
 */
function exitStatus(code: number): number {
    return code & 0xff;
}

/** One frame's `path:line:column`, read out of the text the guest reported it as. */
function parseSite(site: string): { path: string; line: number; column: number } | undefined {
    const found = /^(\/[^\s]*):(\d+):(\d+)$/.exec(site);
    if (found === null) return undefined;
    return { path: found[1], line: Number(found[2]), column: Number(found[3]) };
}

/**
 * The frame as node writes it: the same file and line, with the column moved onto the character V8
 * would have named (`nodeColumn`). Undefined for a site that names no line this process can read.
 */
function nodeSite(site: string, sourceOf: (at: string) => string | undefined,
                 recolumn?: (text: string, column: number) => number): string | undefined {
    const at = parseSite(site);
    if (at === undefined) return undefined;
    const source = sourceOf(at.path);
    if (source === undefined) return undefined;
    const line = source.split('\n')[at.line - 1];
    if (line === undefined) return undefined;
    const text = line.replace(/\t/g, ' ');
    const column = recolumn === undefined ? nodeColumn(text, at.column) : recolumn(text, nodeColumn(text, at.column));
    return `${at.path}:${at.line}:${column}`;
}

/**
 * The column node reports for a status written to `process.exitCode`: the `=` of the assignment, and
 * not the property in front of it -- `process.exitCode = 1.7` is reported at the `=`, because that
 * is the expression V8 evaluated. A line with no plain `=` behind the property keeps the column the
 * property has, rather than one guessed at.
 */
function assignColumn(text: string, column: number): number {
    let depth = 0;
    let best = -1;
    for (let at = 0; at < text.length; at++) {
        const ch = text[at] ?? '';
        if (ch === '(' || ch === '[') { depth++; continue; }
        if (ch === ')' || ch === ']') { depth--; continue; }
        if (ch !== '=' || depth > 0) continue;
        /* `==`, `===`, `=>`, `<=`, `>=`, `!=` and the compound assignments are not the write. */
        if ('=!<>+-*/%&|^?:'.includes(text[at - 1] ?? '') || text[at + 1] === '=' || text[at + 1] === '>') continue;
        /* The write node reports is the one nearest the property the engine named, and not one of
           another assignment further along a line that holds two. */
        if (best < 0 || Math.abs(at + 1 - column) < Math.abs(best - column)) best = at + 1;
    }
    return best < 0 ? column : best;
}

/**
 * What node writes for a status that would not validate -- `process.exit(1.7)`, or
 * `process.exitCode = 'abc'`: the block of the internal that raised it, then the error, the setter
 * it came out of, the call that asked, the loader's frames and the error's own `code` in braces.
 *
 * The block is node's own source and not the program's, because the error is raised inside
 * `node:internal/errors` and not at the call: every part of it but the call's own frame is the same
 * whatever the program wrote.
 */
function exitCodeFailureText(note: {
    name: string; code: string; message: string; viaExit: boolean; site: string;
}, sourceOf: (at: string) => string | undefined): string {
    const frames = ['    at process.set [as exitCode] (node:internal/bootstrap/node:119:9)'];
    if (note.viaExit) frames.push('    at process.exit (node:internal/process/per_thread:231:24)');
    /* A status written to the property is reported at the `=` that wrote it; one handed to
       `process.exit` at the call that asked. */
    const site = nodeSite(note.site, sourceOf, note.viaExit ? undefined : assignColumn);
    if (site !== undefined) frames.push(`    at Object.<anonymous> (${site})`);
    frames.push(...CJS_RUN_FRAMES, ...CJS_RUN_TAIL);
    return 'node:internal/errors:542\n' +
        '      throw error;\n' +
        '      ^\n' +
        '\n' +
        `${note.name} [${note.code}]: ${note.message}\n` +
        frames.join('\n') +
        ` {\n  code: '${note.code}'\n}` +
        REPORT_TRAILER;
}

/**
 * What node writes when a `process.on('exit')` handler throws: the line the throw is on, a caret
 * under the `throw`, the error, and the two frames the throw came through -- the handler and the
 * `emit` that called it, which node names after the branch its own `emit` took, one listener being
 * a path of its own. A handler reached from `process.exit` carries that call behind it, and the
 * loader's frames behind that.
 */
function exitHandlerFailureText(note: {
    header: string; site: string; listeners: number; viaExit: boolean; exitSite: string;
}, sourceOf: (at: string) => string | undefined): string | undefined {
    const at = parseSite(note.site);
    if (at === undefined) return undefined;
    const source = sourceOf(at.path);
    if (source === undefined) return undefined;
    const shown = (source.split('\n')[at.line - 1] ?? '').replace(/\t/g, ' ');
    if (shown === undefined) return undefined;
    const marked = caretColumn(shown, nodeColumn(shown, at.column));
    const caret = marked > shown.length ? ' '.repeat(shown.length) : ' '.repeat(marked - 1) + '^';
    const frames = [`    at process.<anonymous> (${at.path}:${at.line}:${nodeColumn(shown, at.column)})`];
    frames.push(note.listeners === 1
        ? '    at process.emit (node:events:509:28)'
        : '    at process.emit (node:events:521:24)');
    if (note.viaExit) {
        frames.push('    at process.exit (node:internal/process/per_thread:236:15)');
        const exit = nodeSite(note.exitSite, sourceOf);
        if (exit !== undefined) frames.push(`    at Object.<anonymous> (${exit})`);
        frames.push(...CJS_RUN_FRAMES, '    at Module.executeUserEntryPoint [as runMain] (node:internal/modules/run_main:154:5)');
    }
    return `${at.path}:${at.line}\n${shown}\n${caret}\n\n${note.header}\n${frames.join('\n')}${REPORT_TRAILER}`;
}

/**
 * The frames node writes for a source it could not compile. There is no frame of the source's own
 * in front of them: a source that did not compile never ran, so nothing of it was ever on the stack.
 */
const EVAL_SYNTAX_FRAMES = [
    '    at makeContextifyScript (node:internal/vm:194:14)',
    '    at compileScript (node:internal/process/execution:388:10)',
    '    at evalTypeScript (node:internal/process/execution:260:22)',
    '    at node:internal/main/eval_string:71:3'
];

/**
 * The column node points at for a failure the engine reported at `column` of `line`.
 *
 * The two engines name different characters of one construct: QuickJS names the parenthesis a
 * function is called with, where V8 names the start of the expression that calls it -- `new` and a
 * member chain in front of it included -- and it names the dot of a property read, where V8 names
 * the property. The dump is the one node writes, so the column is moved onto the character node
 * would have named: back over the callee, or one past the dot. A column that is neither is left
 * where the engine put it rather than guessed at.
 */
/**
 * The index the receiver of the property read the dot at `dot` starts at: the text in front of the
 * dot, up to the boundary the expression it belongs to began after.
 *
 * A `)` and a `]` in front of the dot are part of the receiver -- `f().a`, `o["x"]` -- so the walk
 * keeps count of the nesting it crosses; a `(` in front of one at the top is the call the receiver
 * is an argument of, and the receiver starts behind it.
 */
function receiverStart(text: string, dot: number): number {
    let depth = 0;
    let at = dot - 1;
    for (; at >= 0; at--) {
        const ch = text[at] ?? '';
        if (ch === ')' || ch === ']') { depth++; continue; }
        if (ch === '(' || ch === '[') {
            if (depth === 0) break;
            depth--;
            continue;
        }
        if (depth === 0 && /[;{}=<>!+\-*/%&|^~?:,]/.test(ch)) break;
    }
    let start = at + 1;
    while (start < dot && /\s/.test(text[start] ?? '')) start++;
    return start;
}

/**
 * True for a receiver whose leftmost part is a call -- `f()`, `o.m()`, `f()["a"]` -- or one that
 * holds a call in front of a property read, `f().a` and `o.q().a` alike.
 *
 * V8 names the dot of a property read off such a receiver, where it names the property of a read off
 * a name, a literal, a `new` or a parenthesized expression: `f().a.b` is reported at the dot in
 * front of `b`, and `o.x.y`, `(f()).a.b` and `new Object().a.b` at the `y`, the `b` and the `b`.
 * Parentheses are what tell the two apart -- they close an expression the parser folded into one.
 */
function callRootedReceiver(receiver: string): boolean {
    if (receiver.startsWith('(') || /^new\b/.test(receiver)) return false;
    let depth = 0;
    for (let at = 0; at < receiver.length; at++) {
        const ch = receiver[at] ?? '';
        if (ch === '(') {
            /* A call is a `(` with something callable in front of it; a grouping one has nothing,
               or an operator, which is why `(f()).a` is not call-rooted and `f().a` is. */
            if (depth === 0 && at > 0 && /[A-Za-z0-9_$)\]]/.test(receiver[at - 1] ?? '')) return true;
            depth++;
            continue;
        }
        if (ch === '[' || ch === '{') { depth++; continue; }
        if (ch === ')' || ch === ']' || ch === '}') { depth--; continue; }
    }
    return false;
}

/**
 * The `(` of the one call a `return` starting at `at` hands back, and undefined when the statement
 * holds none or more than one: `return a()` is a call the engine names at the `return` -- the
 * position of the opcode that ran it -- and V8 at the `a`, while which of the two calls of
 * `return a() + b()` is the one in flight is not something the line says, so such a line keeps the
 * column it was given. A word that merely begins with the keyword -- a name `returned` -- is not
 * one, and neither is a `return` inside a string.
 */
function returnedCallParen(text: string, at: number): number | undefined {
    if (text.slice(at, at + 6) !== 'return') return undefined;
    if (/[A-Za-z0-9_$]/.test(text[at + 6] ?? '')) return undefined;
    if (at > 0 && /[A-Za-z0-9_$.]/.test(text[at - 1] ?? '')) return undefined;
    const quoted = literalSpans(text);
    const inside = (index: number): boolean => quoted.some(([from, to]) => index >= from && index <= to);
    let depth = 0;
    let found = -1;
    for (let i = at + 6; i < text.length; i++) {
        const ch = text[i] ?? '';
        if (inside(i)) continue;
        if (ch === ';') break;
        if (ch === '(') {
            /* A call is a `(` with something callable in front of it; a grouping one has nothing. */
            if (depth === 0 && /[A-Za-z0-9_$)\]]/.test(text[i - 1] ?? '')) {
                if (found >= 0) return undefined;
                found = i;
            }
            depth++;
            continue;
        }
        if (ch === ')') { depth--; continue; }
        if (ch === '[' || ch === '{') { depth++; continue; }
        if (ch === ']' || ch === '}') { depth--; continue; }
    }
    return found < 0 ? undefined : found;
}

function nodeColumn(text: string, column: number): number {
    const at = column - 1;
    const ch = text[at];
    if (ch === undefined) return column;
    if (ch === '.') {
        /* The property of a read off a name or a literal, or the dot of one off a call. */
        return callRootedReceiver(text.slice(receiverStart(text, at), at)) ? column : column + 1;
    }
    /* A call that is the whole expression of a `return` is a column the engine named at the
       keyword and not at the parenthesis, so the parenthesis is looked for from there. */
    const paren = ch === '(' ? at : returnedCallParen(text, at);
    if (paren === undefined) return column;
    let end = paren - 1;
    while (end >= 0 && /\s/.test(text[end] ?? '')) end--;
    if (end < 0 || text[end] === ')') return column;
    /* The callee: a name, or names read off one another -- `a.b.c()` -- walked backwards. */
    let start = end;
    let lastDot = -1;
    for (;;) {
        while (start >= 0 && /[A-Za-z0-9_$]/.test(text[start] ?? '')) start--;
        let dot = start;
        while (dot >= 0 && /\s/.test(text[dot] ?? '')) dot--;
        if (dot < 0 || text[dot] !== '.') break;
        lastDot = dot;
        start = dot - 1;
    }
    /* V8 names the property the call is read off, not the receiver in front of it: it reports
       `"abc".toUpperCase().nope()` at the `nope`, so where the walk crossed a dot the head is one
       past the last of them. A callee with no dot in it -- `f()` -- starts where the walk stopped. */
    let head = lastDot >= 0 ? lastDot + 1 : start + 1;
    /* `new` in front of the callee is part of the expression V8 names: `new Error()` is reported at
       the `new`, not at the parenthesis. */
    let word = head - 1;
    while (word >= 0 && /\s/.test(text[word] ?? '')) word--;
    if (word >= 2 && text.slice(word - 2, word + 1) === 'new'
        && !/[A-Za-z0-9_$]/.test(text[word - 3] ?? '')) {
        head = word - 2;
    }
    return head + 1;
}

/**
 * The spans of `text` a string or template literal covers, as `[first, last]` index pairs.
 *
 * A `throw` the caret scan finds is only a statement when the engine is not inside one of these:
 * `const s = "throw", t = s()` holds no `throw` at all, and a scan that does not know a literal
 * from code marks the word inside the string.
 */
function literalSpans(text: string): [number, number][] {
    const spans: [number, number][] = [];
    let quote = '';
    let from = -1;
    for (let at = 0; at < text.length; at++) {
        const ch = text[at] ?? '';
        if (quote !== '') {
            if (ch === '\\') { at++; continue; }
            if (ch === quote) { spans.push([from, at]); quote = ''; }
            continue;
        }
        if (ch === '"' || ch === "'" || ch === '`') { quote = ch; from = at; }
    }
    if (quote !== '') spans.push([from, text.length - 1]);
    return spans;
}

/**
 * The column node points the caret at, which is not always the column of the frame: a `throw` is
 * marked at the `throw` and reported at the expression it throws, so `throw new Error('x')` is a
 * caret under `throw` and a frame at `new`. The `throw` that raised the error is the last one behind
 * it on the line, and one behind a `;`, `{` or `}` belongs to an earlier statement, so the walk
 * stops there. A failure no `throw` raised keeps the column the frame has.
 */
function caretColumn(text: string, column: number): number {
    const quoted = literalSpans(text);
    const inside = (at: number): boolean => quoted.some(([from, to]) => at >= from && at <= to);
    for (let at = column - 1; at >= 0; at--) {
        const ch = text[at];
        if (ch === ';' || ch === '{' || ch === '}') break;
        if (ch === 'w' && at >= 4 && text.slice(at - 4, at + 1) === 'throw'
            && !/[A-Za-z0-9_$]/.test(text[at - 5] ?? '') && !inside(at)) {
            return at - 3;
        }
    }
    return column;
}

/**
 * The index the expression in front of `from` starts at: a walk left that stops at the boundary the
 * expression began after -- a `;`, a `,`, an operator, or the `(` of a call it is an argument of --
 * and carries on over the `&&`, `||`, `??`, `?` and `:` of a short-circuit or conditional chain,
 * which are part of the expression and not a boundary in front of it.
 */
function expressionStart(text: string, from: number): number {
    let depth = 0;
    let at = from;
    for (; at >= 0; at--) {
        const ch = text[at] ?? '';
        if (ch === ')' || ch === ']') { depth++; continue; }
        if (ch === '(' || ch === '[') {
            if (depth === 0) break;
            depth--;
            continue;
        }
        if (depth > 0) continue;
        if (/[;{},=<>!+\-*/%^~]/.test(ch)) break;
    }
    let start = at + 1;
    while (start < text.length && /\s/.test(text[start] ?? '')) start++;
    return start;
}

/**
 * The column node reports for a global name it could not find.
 *
 * V8 names the start of the short circuit or conditional the load sits in, not the name itself:
 * `1 && nosuch()` is reported at the `1` and `a ? nosuch() : 2` at the `a`, because the load of the
 * right operand carries the position of the operator's whole expression. A comma is not one of
 * those -- `1, nosuch()` is reported at the `nosuch` -- and neither is a load that stands on its
 * own, so a name with no operator in front of it keeps the column the engine gave.
 */
function logicalStartOf(text: string, column: number): number {
    let at = column - 1;
    while (at >= 0 && /[A-Za-z0-9_$]/.test(text[at] ?? '')) at--;
    while (at >= 0 && /\s/.test(text[at] ?? '')) at--;
    if (at < 0) return column;
    const ch = text[at] ?? '';
    const shortCircuit = ch === '&' || ch === '|' || ch === '?' || ch === ':';
    if (!shortCircuit) return column;
    return expressionStart(text, at) + 1;
}

/**
 * A failure of a `-e`/`-p` run, in the shape node prints one: the file and the line, the offending
 * line of the source, a caret under it, then the error, the frames of the source's own, and the
 * frames of node's internals behind them.
 *
 * The wording of the error is the engine's and not V8's -- `cannot read property 'x' of null` where
 * node says `Cannot read properties of null (reading 'x')` -- and so is the detail line V8 puts under
 * a syntax error (`Expression expected`): neither is something a QuickJS run can change.
 */
interface EvalFailureOptions {
    /** `--stack-trace-limit=<n>`: the bound the line put on the frames a trace holds. */
    stackTraceLimit?: number;
    /** What the source threw, when it was not an Error: node reports such a throw with no frames. */
    thrown?: ThrownValue;
}

/** The one frame of a `-e`/`-p` source: the line and column it names, and the line as node writes it. */
interface EvalFrame {
    line: number;
    column: number;
    text: string;
}

/** One line of a message, read as a frame of the `-e`/`-p` source, or undefined for any other line. */
function evalFrameOf(text: string, source: string[]): EvalFrame | undefined {
    const match = /^\s*at (?:(.*?) )?\(?\s*(?:<input>|[^\s()]*\[eval\]):(\d+):(\d+)\s*\)?\s*$/.exec(text);
    if (match === null) return undefined;
    const line = Number(match[2]);
    const raw = Number(match[3]);
    /* `<input>` is the indirect eval a `-p` source runs through; `[eval]` is the file a `-e` source
       is compiled as, whose first line carries the CommonJS wrapper in front of the source. */
    const shifted = text.includes('<input>') || line !== 1 ? 0 : EVAL_WRAPPER_PREFIX;
    const name = match[1] === undefined || match[1] === '<anonymous>' || match[1] === '<eval>'
        ? undefined
        : match[1];
    const column = nodeColumn(source[line - 1] ?? '', Math.max(1, raw - shifted));
    return {
        line,
        column,
        text: name === undefined
            ? `    at [eval]:${line}:${column}`
            : `    at ${name} ([eval]:${line}:${column})`
    };
}

/**
 * A `require()` of a module that is not there, read out of the message the guest raised: the name
 * and the require stack. Such a failure is the loader's, not the source's, so it is reported with
 * the loader's own dump and never in the shape of a source that threw.
 */
function moduleNotFoundOf(lines: string[]): { named: string; requireStack: string[] } | undefined {
    const match = /^Error: Cannot find module '(.*)'$/.exec(lines[0] ?? '');
    /* The require stack is the mark of the loader's own failure: a source that throws an error of
       its own with those words in it has no stack of modules behind it. */
    if (match === null || !lines.includes('Require stack:')) return undefined;
    const requireStack: string[] = [];
    for (let at = 1; at < lines.length; at++) {
        if (lines[at] === 'Require stack:') continue;
        const entry = /^- (.*)$/.exec(lines[at] ?? '');
        if (entry === null) break;
        requireStack.push(entry[1]!);
    }
    return { named: match[1]!, requireStack };
}

function evalFailureText(message: string, source: string, options: EvalFailureOptions = {}): string {
    const lines = message.split('\n');
    const first = lines[0] ?? '';
    const sourceLines = source.split('\n');
    /*
     * The frames of the source the line gave, innermost first, up to the first one that is not:
     * behind them come the container's own -- `runEval`, `owc-bootstrap.js`, `(native)` -- and no
     * host node names anything of ours, so they are dropped rather than printed.
     */
    const frames: string[] = [];
    let line = 1;
    let column = 1;
    for (const text of lines.slice(1)) {
        const frame = evalFrameOf(text, sourceLines);
        if (frame === undefined) break;
        if (frames.length === 0) {
            line = frame.line;
            /* A global name node could not find is reported at the short circuit it was loaded in,
               which is not the column the engine named. */
            column = /^ReferenceError\b/.test(first)
                ? logicalStartOf(sourceLines[line - 1] ?? '', frame.column)
                : frame.column;
            frames.push(frame.text.replace(/:(\d+)$/, `:${column}`));
            continue;
        }
        frames.push(frame.text);
    }
    /* A `require` of a module that is not there has its frame behind the loader's own frames, so it
       is looked for in the whole message and not only in front of the first line that is not one. */
    const notFound = moduleNotFoundOf(lines);
    if (notFound !== undefined) {
        const asked = lines.find((text) => /^\s*at (?:(.*?) )?\(?\s*(?:<input>|[^\s()]*\[eval\]):\d+:\d+\s*\)?\s*$/.test(text));
        const frame = asked === undefined ? undefined : evalFrameOf(asked, sourceLines);
        return moduleNotFoundText(
            notFound.named,
            notFound.requireStack,
            frame === undefined ? '    at [eval]:1:1' : `    at [eval]:${frame.line}:${frame.column}`
        );
    }
    const shown = (sourceLines[line - 1] ?? '').replace(/\t/g, ' ');
    const marked = caretColumn(shown, column);
    /* Node points past the end of the line with spaces and no caret -- a syntax error at the end of
       `1+` sits one column past the `+` -- so a column past the text is shown the way it shows one. */
    const caret = marked > shown.length ? ' '.repeat(shown.length) : ' '.repeat(marked - 1) + '^';
    const block = `[eval]:${line}\n${shown}\n${caret}\n`;
    const trailer = `\n\nNode.js ${NODE_VERSION}`;
    const thrown = options.thrown;
    if (thrown !== undefined) {
        /* A throw of something that is not an Error: node writes the value and no frame, and offers
           `--trace-uncaught` for the place it came from -- except for an object, which it inspects
           under the caret the way it inspects an error, with no offer behind it. */
        const value = thrown.kind === 'string' && thrown.text !== undefined ? thrown.text : first;
        if (thrown.kind === 'object' || thrown.kind === 'function') {
            return `${block}\n${first}${trailer}`;
        }
        return `\n${block}${value}\n` +
            '(Use `node --trace-uncaught ...` to show where the exception was thrown)' + trailer;
    }
    /* A source node could not compile is a SyntaxError with no frame of its own: nothing of it ran.
       A stack with no frame of the source in it at all -- a source read as an ES module, which is
       compiled as a module and named after it -- is reported as it always was. */
    if (frames.length === 0) return `${block}\n${first}\n    at [eval]:1:1${trailer}`;
    if (first.startsWith('SyntaxError')) return `${block}\n${first}\n${EVAL_SYNTAX_FRAMES.join('\n')}${trailer}`;
    /* `--stack-trace-limit=<n>` bounds the frames of the trace, the source's own and node's internals
       alike; with none left to print, node brackets the whole dump instead of printing a frame. */
    const all = [...frames, ...EVAL_RUNTIME_FRAMES];
    const kept = options.stackTraceLimit === undefined ? all : all.slice(0, options.stackTraceLimit);
    if (kept.length === 0) return `[${block}\n${first}]${trailer}`;
    return `${block}\n${first}\n${kept.join('\n')}${trailer}`;
}

/** What a frame names a file as: its path, or its URL for a file compiled as an ES module. */
const SITE_FILE = String.raw`(?:file:\/\/[^\s()]*|\/[^\s()]*)`;

/**
 * The `path:line:column` a frame of a script file names, read out of the line the guest wrote, with
 * the name the frame shows the file under.
 *
 * A frame with no name in front of it -- the body of an anonymous callback, the shape host node
 * writes for a `process.nextTick` callback -- names the place with no parentheses at all, so both
 * shapes are read; `bare` says which one it was, because only a named one is rewritten in place.
 *
 * The name is the file's URL for a file the guest compiled as an ES module -- the way host node
 * names one -- and its path for every other file, so `shown` is what a report prints and `path` is
 * what the source of the line is read through.
 */
function scriptSiteOf(text: string):
    { path: string; shown: string; line: number; column: number; bare: boolean } | undefined {
    const match = new RegExp(`^\\s*at (?:(?:.*?) )?\\((${SITE_FILE}):(\\d+):(\\d+)\\)\\s*$`).exec(text);
    const at = match === null
        ? new RegExp(`^\\s*at (${SITE_FILE}):(\\d+):(\\d+)\\s*$`).exec(text)
        : match;
    if (at === null) return undefined;
    const site = parseSite(`${pathOfFileUrl(at[1])}:${at[2]}:${at[3]}`);
    if (site === undefined) return undefined;
    return { path: site.path, shown: at[1], line: site.line, column: site.column, bare: match === null };
}

/** The path inside a `file:` URL, and the name itself for a frame that names a path. */
function pathOfFileUrl(name: string): string {
    if (!name.startsWith('file://')) return name;
    try {
        return decodeURI(name.slice('file://'.length));
    } catch {
        return name;
    }
}

/**
 * One frame of a script file, with the column moved onto the character V8 would have named. The
 * line unchanged for a frame that names no file this process can read -- an internal of node's, or
 * a file that is not there -- because such a column is node's own and not the engine's to move.
 */
function nodeFrame(text: string, sourceOf: (at: string) => string | undefined): string {
    const site = scriptSiteOf(text);
    if (site === undefined) return text;
    const source = sourceOf(site.path);
    if (source === undefined) return text;
    const shown = (source.split('\n')[site.line - 1] ?? '').replace(/\t/g, ' ');
    const column = nodeColumn(shown, site.column);
    if (site.bare) return `    at ${site.shown}:${site.line}:${column}`;
    return text.replace(
        new RegExp(`\\((${SITE_FILE}):(\\d+):(\\d+)\\)\\s*$`),
        `(${site.shown}:${site.line}:${column})`
    );
}

/**
 * The places in node's own internals a builtin raises an error at, keyed by the site the frame the
 * guest wrote names. Each holds the file, line and column the caret goes under and the line of
 * source printed above it, which is not always the place the frame names: an error node builds in
 * `internal/errors` is thrown from there and attributed to the builtin that asked for it, so the
 * report opens with `internal/errors` while the frame names the builtin's own file.
 */
const NODE_INTERNAL_SITES: Record<string, { file: string; line: number; column: number; text: string }> = {
    'node:internal/blob:148:13': { file: 'node:internal/blob', line: 148, column: 13, text: `      throw new ERR_INVALID_ARG_TYPE('sources', 'a sequence', sources);` },
    'node:internal/blob:150:5': { file: 'node:internal/errors', line: 542, column: 13, text: `      throw error;` },
    'node:internal/blob:158:13': { file: 'node:internal/blob', line: 158, column: 13, text: `      throw new ERR_INVALID_ARG_VALUE('options.endings', endings);` },
    'node:internal/blob:220:13': { file: 'node:internal/blob', line: 220, column: 13, text: `      throw new ERR_INVALID_THIS('Blob');` },
    'node:internal/blob:230:13': { file: 'node:internal/blob', line: 230, column: 13, text: `      throw new ERR_INVALID_THIS('Blob');` },
    'node:internal/file:64:13': { file: 'node:internal/file', line: 64, column: 13, text: `      throw new ERR_MISSING_ARGS('fileBits', 'fileName');` },
    'node:internal/file:87:13': { file: 'node:internal/file', line: 87, column: 13, text: `      throw new ERR_INVALID_THIS('File');` },
    'node:internal/file:94:13': { file: 'node:internal/file', line: 94, column: 13, text: `      throw new ERR_INVALID_THIS('File');` },
    'node:buffer:362:9': { file: 'node:buffer', line: 362, column: 9, text: `  throw new ERR_INVALID_ARG_TYPE(` },
    'node:fs:561:18': { file: 'node:fs', line: 561, column: 18, text: `  return binding.open(` },
};

/** The site a frame names, when the frame is one of an internal of node's; undefined for every other. */
function internalSiteOf(text: string): string | undefined {
    const at = /^\s*at (?:(?:.*?) )?\(node:([^\s()]*):(\d+):(\d+)\)\s*$/.exec(text);
    return at === null ? undefined : `node:${at[1]}:${at[2]}:${at[3]}`;
}

/**
 * What node writes when a script file -- not a `-e`/`-p` source -- dies on a fatal error: the file
 * and the line, the offending line of the source, a caret under it, then the error, the frames of
 * the source's own and the version trailer behind them. That block in front and that trailer behind
 * are what this container never wrote for a file, so the run ended on a bare stack.
 *
 * The frames are the guest's own and already in node's shape; only the columns of the ones that
 * name a file this process can read are moved, and nothing else about them is touched. Undefined
 * when the top frame names no line this process can read -- a failure this renderer cannot place is
 * reported exactly as it was rather than shown under a line it did not come from.
 */
function scriptFailureText(message: string, sourceOf: (at: string) => string | undefined): string | undefined {
    /* A message that already ends with node's own trailer is a report node writes whole -- a module
       that is not there, a preload that is not -- and not a stack to put a block in front of. */
    if (message.endsWith(`Node.js ${NODE_VERSION}`)) return undefined;
    const lines = message.split('\n');
    /* A `require` of a module that is not there is the loader's failure and not the source's, so it
       is reported with the loader's own dump and never in the shape of a source that threw. */
    if (moduleNotFoundOf(lines) !== undefined) return undefined;
    /* The `vm` timeout over a runaway guest is a report this container writes itself, over the stack
       the guest's own formatter produced: there is no line it was raised at, and no host node shape
       to put it in, so it is left as it was too. */
    if (/^Error: Script execution timed out after /.test(lines[0] ?? '')) return undefined;
    /* An error a builtin raised is reported where node reports one: at the file, line and column of
       the builtin's own source, with the line of it printed and a caret under the throw, and the
       frames behind it -- the caller's among them -- left as they are. The source is node's own and
       not the program's, so it is read out of the table above and not through `sourceOf`. */
    const raised = internalSiteOf(lines[1] ?? '');
    const internal = raised === undefined ? undefined : NODE_INTERNAL_SITES[raised];
    if (internal !== undefined) {
        const source = internal.text.replace(/\t/g, ' ');
        const marked = caretColumn(source, internal.column);
        const caret = marked > source.length ? ' '.repeat(source.length) : ' '.repeat(marked - 1) + '^';
        const block = `${internal.file}:${internal.line}\n${source}\n${caret}\n`;
        const frames = lines.slice(1).map((text) => nodeFrame(text, sourceOf));
        return `${block}\n${lines[0]}\n${frames.join('\n')}${REPORT_TRAILER}`;
    }
    for (let at = 1; at < lines.length; at++) {
        const site = scriptSiteOf(lines[at] ?? '');
        if (site === undefined) continue;
        const source = sourceOf(site.path);
        if (source === undefined) return undefined;
        const shown = (source.split('\n')[site.line - 1] ?? '').replace(/\t/g, ' ');
        const column = nodeColumn(shown, site.column);
        /* A `throw` in a file compiled as an ES module is marked where the frame names it and not
           where the statement starts: what node points at there is the place the error came from,
           which is the column of the trace and not of the `throw` in front of it. */
        const marked = site.shown.startsWith('file://') ? column : caretColumn(shown, column);
        /* Node points past the end of a line with spaces and no caret, as it does for `-e`. */
        const caret = marked > shown.length ? ' '.repeat(shown.length) : ' '.repeat(marked - 1) + '^';
        const block = `${site.shown}:${site.line}\n${shown}\n${caret}\n`;
        const frames = lines.slice(1).map((text) => nodeFrame(text, sourceOf));
        return `${block}\n${lines[0]}\n${frames.join('\n')}${REPORT_TRAILER}`;
    }
    return undefined;
}

/** What a guest is given to read a CommonJS body with: the wrapper the host compiles it inside. */
const EVAL_WRAPPER_PREFIX = '(function (exports, require, module, __filename, __dirname) {'.length;

/**
 * True for a `-e`/`-p` source only a module can hold: one with `import.meta` in it, or one that
 * begins a line with `import` or `export`.
 *
 * Node reads such a source as a module when `--input-type` never said which -- that is what makes
 * `node -e 'console.log(typeof import.meta)'` print `object` on the host -- so a container that
 * compiled every `-e` source inside the CommonJS wrapper answered `SyntaxError` for a line the
 * host runs. A source that mentions `import` or `export` anywhere else -- `import(` a function
 * call, a name in a string -- is left alone, because a CommonJS body may hold both.
 */
function readsAsModule(source: string): boolean {
    return /\bimport\s*\.\s*meta\b/.test(source) || /(?:^|\n)\s*(?:import|export)\s/.test(source);
}

/** The `vm` timeout error, as Node words it, over the guest's own stack. */
function interruptedMessage(budgetMs: number, formatted: string): string {
    const headline = `Error: Script execution timed out after ${Math.round(budgetMs)}ms`;
    const lines = formatted.split('\n');
    const rest = lines.slice(1).join('\n');
    return rest === '' ? headline : headline + '\n' + rest;
}

/**
 * Guest-side tracking of promise rejections, installed once the bootstrap has built the API.
 * The engine has no promise-rejection tracker to hook (quickjs-emscripten does not expose
 * JS_SetHostPromiseRejectionTracker), so the runtime builds every promise through one subclass
 * whose executor records a rejection, and `then` records that a rejection has a handler. The host
 * asks, once the microtask queue is empty, whether one was left unhandled; that is the point at
 * which Node throws it. A promise the engine builds itself -- the result of an async function --
 * is not seen here, so a rejection only it knows about still goes unreported.
 */
const REJECTION_TRACKER_SRC = String.raw`
(function (api) {
  var Native = Promise;
  var CELLS = new WeakMap();
  var WATCHED = [];

  /* Every promise this runtime builds goes through here: new Promise, Promise.reject, the result
     of then, catch and finally, and the results of all, race, any and allSettled -- the engine
     builds each of them by constructing the species of the constructor it started from. */
  class Tracked extends Native {
    constructor(executor) {
      /* 'new Promise()' with no resolver, or with one that is not a function: the synchronous
         TypeError node raises, and not a rejection. This subclass stands in for 'Promise' and its
         constructor runs before the one under it, so without this the throw happened inside the
         'try' below, became a rejection of a promise nobody was holding, and ended the process
         with exit 1 where host node 24.15 throws and exits 0. */
      if (typeof executor !== 'function') {
        throw new TypeError('Promise resolver ' + String(executor) + ' is not a function');
      }
      var cell = {
        reason: undefined,
        rejected: false,
        handled: false,
        /* The promise itself, kept only from the moment it rejects until a handler takes the rejection
           over: the engine's weak map keeps a value alive for as long as the map lives, so a cell that
           pointed back at its own key kept every promise this runtime ever built -- every await of
           lowered code builds several -- in memory for good. A promise that is not rejected has no
           use for the pointer: the rejection events are the only readers of it. */
        promise: null,
        /* the domain the rejection belongs to, filled in when the promise rejects and not when it
           is built: host node 24.15 hands a rejection to the domain that is active at the moment
           of the rejection, whichever domain was active when the promise was made. Measured with a
           promise built outside every domain and rejected inside d.run(...) -- host prints the
           domain's handler -- and with the two halves the other way round, a promise built inside
           d.run(...) and rejected after it has returned, where host prints a process
           'unhandledRejection' listener instead; a promise built in one domain and rejected in
           another goes to the second. */
        domain: null
      };
      /* the promise under construction, once its constructor has returned: the resolver closures below
         run before that when the executor rejects at once, and the constructor finishes the job then */
      var self = null;
      super(function (resolve, reject) {
        var wrapped = function (reason) {
          /* one rejection per promise: a resolver that rejects and then throws, or a rejection
             this cell has already taken from a promise it adopted, is not a second one */
          if (cell.rejected) return;
          cell.rejected = true;
          cell.reason = reason;
          cell.promise = self;
          var at = globalThis.process;
          cell.domain = at !== undefined && at !== null && at.domain !== undefined && at.domain !== null
            ? at.domain
            : null;
          /*
           * The rejection now carries the domain it belongs to, so a reaction that raised it may
           * leave that domain: host node 24.15 records the rejection as the job fails and runs the
           * async_hooks after() -- an ordinary domain leave -- once it is over. Spending it here and
           * not before is what keeps a reaction's own throw owned by the domain it ran in; see
           * bindInDomain in modules/pure-b.ts.
           */
          if (at !== undefined && at !== null && typeof at._owcLeaveReactionDomain === 'function') {
            at._owcLeaveReactionDomain();
          }
          WATCHED.push(cell);
          reject(reason);
        };
        /*
         * Adoption: a promise resolved with another promise takes that promise's state, so the
         * rejection never comes out through the reject this subclass handed the executor -- it
         * arrives as the inner promise's, and without this the outer promise's cell stays
         * 'rejected: false' forever and the rejection is lost: no domain 'error', no
         * 'unhandledRejection', exit 0. Host node 24.15 reports it -- a reaction that returns a
         * rejecting promise reaches the domain that owns it (b20, c09, c13) or a process
         * 'unhandledRejection' listener when no domain owns it (c10, c14), and only a .catch on
         * the derived promise keeps it quiet (c11, which is why this is the unhandled half alone).
         *
         * The inner promise is marked handled, because that is what taking its state over means:
         * the engine attaches the outer promise's own resolving functions to it, so only the outer
         * one is ever left unhandled, and host node 24.15 reports one rejection and not two.
         */
        function adopt(value) {
          if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return;
          var inner = CELLS.get(value);
          if (inner === undefined || inner === cell || cell.rejected) return;
          if (inner.rejected) {
            cell.rejected = true;
            cell.reason = inner.reason;
            cell.promise = self;
            cell.domain = inner.domain;
            WATCHED.push(cell);
            return;
          }
          inner.handled = true;
          /* the engine's own then, so attaching this costs no domain enter and no second cell */
          try {
            nativeThen.call(value, function () {}, function (reason) {
              if (cell.rejected) return;
              cell.rejected = true;
              cell.reason = reason;
              cell.promise = self;
              cell.domain = inner.domain;
              WATCHED.push(cell);
            });
          } catch (inner2) { /* a value whose then throws is the executor's error, not ours */ }
        }
        try {
          executor(function (value) { adopt(value); resolve(value); }, wrapped);
        } catch (err) {
          wrapped(err);
        }
      });
      CELLS.set(this, cell);
      self = this;
      if (cell.rejected) cell.promise = this;
    }
  }

  Object.defineProperty(Native, Symbol.species, { get: function () { return Tracked; }, configurable: true });
  /* The subclass stands in for Promise everywhere, so it answers to Promise's own name too: host
     node 24.15 reads Promise.name and Promise.reject(x).constructor.name both as 'Promise'. */
  Object.defineProperty(Tracked, 'name', { value: 'Promise', configurable: true });
  Object.defineProperty(globalThis, 'Promise', { value: Tracked, writable: true, configurable: true });
  /* A promise the engine built itself is still a Promise to code that asks one */
  Object.defineProperty(Tracked, Symbol.hasInstance, { value: function (x) { return x instanceof Native; }, configurable: true });

  var HANDLED_LATE = [];
  var nativeThen = Native.prototype.then;
  Native.prototype.then = function (onFulfilled, onRejected) {
    /* a rejection handler on this promise, or a handler that forwards the rejection to the promise
       then returns, means the rejection is not left unhandled */
    if (typeof onRejected === 'function' || typeof onFulfilled === 'function') {
      var cell = CELLS.get(this);
      if (cell !== undefined) {
        /* A handler attached only after the rejection was already reported as unhandled is what
           node answers with a 'rejectionHandled' event; one attached in the same tick, before
           the report, is answered with nothing at all -- measured on host node 24.15. */
        if (cell.rejected && !cell.handled && cell.unhandled) HANDLED_LATE.push(cell.promise);
        cell.handled = true;
        cell.promise = null;
      }
    }
    /* process.exit() ends the process where it is called, and node runs nothing after it. Here it
       unwinds by throwing the exit signal, which the engine turns into a rejection of the promise
       this reaction belongs to: a .catch() on that promise would otherwise see it and could call
       process.exit(1) after the first exit had already chosen its status. The signal is not a
       reason a program's handler may observe, so pass it straight through the reaction. */
    var guardedReject = onRejected;
    if (typeof onRejected === 'function') {
      guardedReject = function (reason) {
        if (typeof api.isExitSignal === 'function' && api.isExitSignal(reason)) throw reason;
        return onRejected(reason);
      };
    }
    return nativeThen.call(this, onFulfilled, guardedReject);
  };

  /* 'Object.getOwnPropertyNames(Promise.prototype)' is 'catch', 'constructor', 'finally', 'then'
     on host Node 24.15 and was 'constructor' alone here: 'Promise' is this subclass, so
     'Promise.prototype' is a fresh object with nothing of its own but its constructor and the
     three a promise answers to are inherited from the prototype under it. They go on it here --
     the same functions under the same flags, so a promise reads them either way and only the list
     of own names changes. */
  ['then', 'catch', 'finally'].forEach(function (key) {
    var desc = Object.getOwnPropertyDescriptor(Native.prototype, key);
    if (desc !== undefined) Object.defineProperty(Tracked.prototype, key, desc);
  });

  function listenerCountOf(emitter, type) {
    if (emitter === null || emitter === undefined) return 0;
    if (typeof emitter.listenerCount === 'function') return emitter.listenerCount(type);
    if (typeof emitter.listeners === 'function') return emitter.listeners(type).length;
    return 0;
  }

  /* What host node 24.15 raises for a rejection whose reason is not an Error: an
     UnhandledPromiseRejection of its own, whose message quotes the reason. A string is quoted
     bare, a number, null and undefined are what they stringify to, and an object is '#<Object>'.
     A reason that is an Error is raised as it is. */
  function quoteUnhandledReason(reason) {
    if (typeof reason === 'string') return reason;
    if (reason !== null && typeof reason === 'object') return '#<Object>';
    return String(reason);
  }
  class UnhandledPromiseRejection extends Error {
    constructor(reason) {
      super('This error originated either by throwing inside of an async function without a catch block, '
        + 'or by rejecting a promise which was not handled with .catch(). The promise rejected with '
        + 'the reason "' + quoteUnhandledReason(reason) + '".');
      this.name = 'UnhandledPromiseRejection';
      this.code = 'ERR_UNHANDLED_REJECTION';
    }
  }
  /* An error of the second realm -- what the code of a vm context makes, and what a context
     leaves unhandled -- is not an Error of this one, so the formatter that asks
     (err instanceof Error) would answer with an inspection of it and none of its frames. Host
     node 24.15 prints the stack of a rejection whatever realm its reason is of, so a reason that
     is tagged [object Error] and is not one of this realm is handed to the formatter as an error
     of this realm wearing the other's name, message and frames. */
  function reasonOf(err) {
    if (err instanceof Error) return api.formatUncaught(err);
    if (err === null || (typeof err !== 'object' && typeof err !== 'function')) return api.formatUncaught(err);
    if (Object.prototype.toString.call(err) !== '[object Error]') return api.formatUncaught(err);
    var twin = new Error(typeof err.message === 'string' ? err.message : '');
    try {
      if (typeof err.name === 'string' && err.name !== '') twin.name = err.name;
      if (typeof err.stack === 'string') twin.stack = err.stack;
    } catch (inner) {
      // a reason whose name or frames will not be read is still the reason
    }
    return api.formatUncaught(twin);
  }

  /* A rejection nothing handled goes to the domain that owns the promise, and only when no domain
     owns it to an unhandledRejection listener on process, and only with neither of those to an
     uncaughtException one, and only then ends the process: the formatted reason of the first one
     that reaches that point, or '' when none does. */
  api.takeUnhandledRejection = function () {
    var proc = globalThis.process;
    /* Node reads a rejection that was reported unhandled and only afterwards caught -- a
       'rejectionHandled' event, one per promise, read before it reports any new unhandled one --
       and a program that counts them counts one that this container never emitted at all. */
    while (HANDLED_LATE.length > 0) proc.emit('rejectionHandled', HANDLED_LATE.shift());
    var found = [];
    for (var i = 0; i < WATCHED.length; i++) {
      if (!WATCHED[i].handled) found.push(WATCHED[i]);
      else WATCHED[i].promise = null;   // a handler already took this rejection: nothing will ask for the promise
    }
    WATCHED = [];
    if (found.length === 0) return '';
    /* the formatted reason of the first rejection that reaches the end of the road */
    var report = '';
    /* What Node does with a rejection no 'unhandledRejection' listener took: it raises it as an
       uncaught exception. That goes first to the callback a caller recorded with
       setUncaughtExceptionCaptureCallback -- host node 24.15 hands a rejection there and runs on,
       and an 'uncaughtException' listener never sees it -- and only then to an
       'uncaughtException' listener, and only with neither does it end the process. */
    function raiseAsUncaught(reason, origin) {
      var err = reason instanceof Error ? reason : new UnhandledPromiseRejection(reason);
      if (typeof api.captureUncaught === 'function' && api.captureUncaught(err)) return;
      /* With no 'uncaughtException' listener Node does not drop the rejection either, it is this
         listener's chance to handle it: it is given the reason with the origin Node passes, and
         the process goes on running. Measured on host node 24.15: Promise.reject(new Error('rej'))
         with only an 'uncaughtException' listener prints UNCAUGHT=rej, runs a timer queued after
         the rejection and exits 0, where this container ended with 1 and nothing on stdout. */
      if (listenerCountOf(proc, 'uncaughtException') > 0) {
        proc.emit('uncaughtException', err, origin);
        return;
      }
      report = reasonOf(err);
    }
    for (var j = 0; j < found.length; j++) {
      var cell = found[j];
      /*
       * Node's emitUnhandledRejection (lib/internal/process/promises.js) is one line -- the
       * domain that owns the promise gets the reason as an 'error' event, and only a rejection no
       * domain owns goes to process as 'unhandledRejection' -- so a domain is not asked whether it
       * listens: emitting 'error' on one that does not is the fatal "Unhandled 'error' event on
       * Domain instance", exit 1 with nothing on stdout, and a process 'unhandledRejection'
       * listener never hears the rejection at all. Measured on host node 24.15 (r03, r10):
       * preferring the process listener instead printed UNHANDLED and kept running, exit 0.
       * Nothing here annotates the reason either -- host node 24.15 reads err.domain undefined and
       * err.domainThrown undefined in the handler a rejection reaches, which is the one route that
       * does not go through Domain.prototype._errorHandler.
       */
      var dom = cell.domain;
      /* it has been reported as unhandled, so a handler attached from here on is a late one */
      cell.unhandled = true;
      if (dom !== null && dom !== undefined) {
        /*
         * The domain gets the reason as an 'error' event whether or not it listens, so the case a
         * listener is missing for is the one host node 24.15's own emitter answers with a throw:
         * an Error reason is thrown as it is and any other is wrapped in ERR_UNHANDLED_ERROR. That
         * throw is an uncaught exception of its own -- host node 24.15 hands it to an
         * 'uncaughtException' listener with origin 'uncaughtException' and runs on, and ends the
         * process only with neither that nor the domain's own listener. Measured over the eight
         * combinations of a domain that listens, an 'uncaughtException' listener and an
         * 'unhandledRejection' listener: with the domain silent and no 'uncaughtException' listener
         * both sides end at exit 1 with nothing after the rejection on stdout, and with an
         * 'uncaughtException' listener the host prints UNCAUGHT and a timer queued after the
         * rejection still runs, which this container did not.
         */
        try {
          dom.emit('error', cell.reason);
        } catch (thrown) {
          raiseAsUncaught(thrown, 'uncaughtException');
          if (report !== '') return report;
        }
        continue;
      }
      if (listenerCountOf(proc, 'unhandledRejection') > 0) {
        try {
          proc.emit('unhandledRejection', cell.reason, cell.promise);
        } catch (thrown) {
          /* A listener that throws does not end the run: Node raises what it threw as an uncaught
             exception of its own -- its origin is 'uncaughtException', not the rejection's -- and
             goes on. Measured on host node 24.15: UR=rej, then UC=ur-threw
             origin=uncaughtException, then a queued timer, exit 0; this container ended the run,
             exit 1, and never reached the timer. */
          raiseAsUncaught(thrown, 'uncaughtException');
        }
        continue;
      }
      raiseAsUncaught(cell.reason, 'unhandledRejection');
      if (report !== '') return report;
    }
    return report;
  };

  /* A rejection of the second realm: the code of a vm context runs there, and that realm has a
     Promise of its own, so a promise it builds is not one this tracker saw. Its own tracker hands
     the cells it records here, and a rejection of a context is then reported as any other is --
     host node 24.15 reports one, with the context's frames above Script.runInContext. */
  api.noteRejection = function (cell) {
    WATCHED.push(cell);
  };
})(globalThis.__owc_api);
`;

/**
 * `process.report`, as node has it: a handle a caller feature-detects (`typeof process.report`) and
 * asks for a diagnostic report through. `getReport` builds one out of what this process really is --
 * its pid, its directory, its command line, its version -- and `writeReport` writes that JSON where
 * it is told to, or to node's own default name when it is not. It is given `fs` rather than reaching
 * for it, because a bootstrap script has no `require` of its own.
 */
const PROCESS_REPORT_SRC = `(function (fs, os) {
  var p = globalThis.process;
  if (p === undefined || p === null || p.report !== undefined) return;
  var seq = 0;
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function pad3(n) { var s = String(n); while (s.length < 3) s = '0' + s; return s; }
  function nodeName() { return '${NODE_VERSION}'; }
  /* Node's own default name for a report file: the LOCAL timestamp, the pid, the thread, and a
     counter of the reports this process has written, in that order. The hour is the one the clock
     on the wall shows, not the one UTC shows, and the counter is three digits wide. */
  function defaultName() {
    var d = new Date();
    seq += 1;
    return 'report.' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.' +
      pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()) + '.' + p.pid + '.0.' + pad3(seq) + '.json';
  }
  /* Node writes the moment a report was taken to the second, in UTC, with no fraction behind it. */
  function isoSecond(d) {
    return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate()) + 'T' +
      pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()) + ':' + pad(d.getUTCSeconds()) + 'Z';
  }
  /* A builtin or a process call that may not be there, or may throw: a report is written on the way
     out of a process that is already dying, and it names what the machine answers, never invented. */
  function ask(obj, name, fallback) {
    if (obj === undefined || obj === null || typeof obj[name] !== 'function') return fallback;
    try { var got = obj[name](); return got === undefined || got === null ? fallback : got; }
    catch (e) { return fallback; }
  }
  function limit(soft) { return { soft: soft, hard: 'unlimited' }; }
  /* The versions of the parts this node was built from, and the release it is: properties of the
     build, not of the machine it runs on, so a container that answers as this build names these. */
  var COMPONENT_VERSIONS = {
    acorn: '8.16.0', ada: '3.4.4', amaro: '1.1.8', ares: '1.34.6', brotli: '1.2.0', cldr: '48.0',
    icu: '78.2', llhttp: '9.3.1', merve: '1.2.2', modules: '137', napi: '10', nbytes: '0.1.3',
    ncrypto: '0.0.1', nghttp2: '1.68.0', node: nodeName().slice(1), openssl: '3.5.5',
    simdjson: '4.5.0', simdutf: '6.4.0', sqlite: '3.51.3', tz: '2026a', undici: '7.24.4',
    unicode: '17.0', uv: '1.51.0', uvwasi: '0.0.23', v8: '13.6.233.17-node.48',
    zlib: '1.3.1-e00f703', zstd: '1.5.7'
  };
  var RELEASE = {
    name: 'node',
    lts: 'Krypton',
    headersUrl: 'https://nodejs.org/download/release/' + nodeName() + '/node-' + nodeName() + '-headers.tar.gz',
    sourceUrl: 'https://nodejs.org/download/release/' + nodeName() + '/node-' + nodeName() + '.tar.gz'
  };
  function cpus() {
    var list = ask(os, 'cpus', []);
    var out = [];
    for (var i = 0; i < list.length; i++) {
      var t = list[i].times || {};
      out.push({ model: list[i].model, speed: list[i].speed, user: t.user || 0, nice: t.nice || 0,
        sys: t.sys || 0, idle: t.idle || 0, irq: t.irq || 0 });
    }
    return out;
  }
  function networkInterfaces() {
    var byName = ask(os, 'networkInterfaces', {});
    var out = [];
    for (var name in byName) {
      if (!Object.prototype.hasOwnProperty.call(byName, name)) continue;
      var list = byName[name] || [];
      for (var i = 0; i < list.length; i++) {
        var one = { name: name, internal: !!list[i].internal, mac: list[i].mac, address: list[i].address,
          netmask: list[i].netmask, family: list[i].family };
        /* Only an IPv6 address is scoped, and only one carries a scope id in the report. */
        if (list[i].family === 'IPv6') one.scopeid = list[i].scopeid === undefined ? 0 : list[i].scopeid;
        out.push(one);
      }
    }
    return out;
  }
  function osRelease() { return ask(os, 'release', '1.0.0'); }
  /* The script as the line wrote it: process.argv names it by the path it was resolved to, which is
     /app/main.js for a line that said main.js, and node reports the name the line gave. */
  function asWritten(path) {
    var base = p.cwd();
    return base !== '/' && path.indexOf(base + '/') === 0 ? path.slice(base.length + 1) : path;
  }
  function commandLine() {
    var argv = p.argv.slice(1);
    var out = ['node'].concat(p.execArgv);
    for (var i = 0; i < argv.length; i++) out.push(i === 0 ? asWritten(String(argv[i])) : argv[i]);
    return out;
  }
  function header() {
    var now = new Date();
    return {
      reportVersion: 5,
      event: 'JavaScript API',
      trigger: 'GetReport',
      filename: p.report.filename === '' ? null : p.report.filename,
      dumpEventTime: isoSecond(now),
      dumpEventTimeStamp: String(now.getTime()),
      processId: p.pid,
      threadId: 0,
      cwd: p.cwd(),
      /* What the process was started with: node, then the options it read and the words behind them. */
      commandLine: commandLine(),
      nodejsVersion: p.version,
      wordSize: 64,
      arch: p.arch,
      platform: p.platform,
      componentVersions: COMPONENT_VERSIONS,
      release: RELEASE,
      osName: ask(os, 'type', 'Linux'),
      osRelease: osRelease(),
      /* The kernel's own version line: this container has no kernel to name one from, so it is
         written in the shape node writes it -- a build mark behind the release it belongs to. */
      osVersion: '#1 SMP ' + osRelease(),
      osMachine: ask(os, 'machine', p.arch),
      cpus: cpus(),
      networkInterfaces: networkInterfaces(),
      host: ask(os, 'hostname', 'localhost')
    };
  }
  /* The argument node's own 'getReport' takes: 'err' has to be an object that is not an array, and
     anything else is refused with the ERR_INVALID_ARG_TYPE node writes for it, node's own words for
     the value it was handed behind them. Measured on host node 24.15: 'true' is "Received type
     boolean (true)", 'null' is "Received null", an array is "Received an instance of Array", a
     function is "Received function " and its name, and 'undefined' is not refused at all -- it asks
     for the synthetic callstack node makes when no error was handed in. */
  function receivedOf(value) {
    if (value === null) return 'null';
    if (Array.isArray(value)) return 'an instance of Array';
    var kind = typeof value;
    if (kind === 'string') return "type string ('" + value + "')";
    if (kind === 'function') return 'function ' + (typeof value.name === 'string' ? value.name : '');
    if (kind === 'symbol') return 'type symbol (' + String(value) + ')';
    if (kind === 'bigint') return 'type bigint (' + String(value) + 'n)';
    return 'type ' + kind + ' (' + String(value) + ')';
  }
  function validateReportErr(err) {
    if (typeof err === 'object' && err !== null && !Array.isArray(err)) return;
    var bad = new TypeError('The "err" argument must be of type object. Received ' + receivedOf(err));
    bad.code = 'ERR_INVALID_ARG_TYPE';
    throw bad;
  }
  /* The line a report puts above the frames: what String(err) says, which for an Error is its name
     and its message, and for one with no message is its name alone. */
  function messageOf(err) {
    var name = typeof err.name === 'string' ? err.name : '';
    var text = typeof err.message === 'string' ? err.message : '';
    if (name !== '' && text !== '') return name + ': ' + text;
    if (name !== '') return name;
    return String(err);
  }
  /* The stack of the error handed in -- its frames and nothing else, the line that names the error
     being the message above them -- or the two words node writes for an object with no stack to
     read: "No stack." over "Unavailable.", which is what host node 24.15 answers for a plain
     object and for a Date. */
  function stackOf(err) {
    var raw = typeof err.stack === 'string' ? err.stack : '';
    if (raw === '') return { message: 'No stack.', stack: ['Unavailable.'], errorProperties: {} };
    var lines = raw.split('\\n');
    var frames = [];
    for (var i = 0; i < lines.length; i++) {
      var line = lines[i].replace(/^\\s+/, '');
      if (line.indexOf('at ') === 0) frames.push(line);
    }
    return { message: messageOf(err), stack: frames, errorProperties: {} };
  }
  p.report = {
    writeReport: function (file) {
      var target = file === undefined || file === '' ? defaultName() : String(file);
      if (p.report.directory !== '' && target.charAt(0) !== '/') target = p.report.directory + '/' + target;
      /* One line when 'compact' asks for it, two spaces of indent when it does not -- and a newline
         behind either, which is where host node 24.15's own report file ends. */
      var body = p.report.getReport();
      var text = p.report.compact ? JSON.stringify(body) + '\\n' : JSON.stringify(body, null, 2) + '\\n';
      fs.writeFileSync(target, text);
      /* Node says what it wrote and where, on stderr, before the call returns the name. */
      p.stderr.write('\\nWriting Node.js report to file: ' + target + '\\nNode.js report completed\\n');
      return target;
    },
    /* 'getReport([err])': one declared argument, as node's own has, validated as node validates it
       and folded into the report -- the error's own message and frames stand where the synthetic
       callstack stands for a call that named none. */
    getReport: function (err) {
      if (err !== undefined) validateReportErr(err);
      var mu = ask(p, 'memoryUsage', {});
      var cu = ask(p, 'cpuUsage', { user: 0, system: 0 });
      var userSeconds = (cu.user || 0) / 1e6;
      var systemSeconds = (cu.system || 0) / 1e6;
      return {
        header: header(),
        javascriptStack: err === undefined
          ? { message: 'Error [ERR_SYNTHETIC]: JavaScript Callstack', stack: [], errorProperties: {} }
          : stackOf(err),
        javascriptHeap: {
          totalMemory: mu.heapTotal || 0,
          executableMemory: 0,
          totalCommittedMemory: 0,
          availableMemory: 0,
          totalGlobalHandlesMemory: 0,
          usedGlobalHandlesMemory: 0,
          usedMemory: mu.heapUsed || 0,
          memoryLimit: 0,
          mallocedMemory: 0,
          externalMemory: mu.external || 0,
          peakMallocedMemory: 0,
          nativeContextCount: 0,
          detachedContextCount: 0,
          doesZapGarbage: false,
          heapSpaces: []
        },
        nativeStack: [],
        resourceUsage: {
          free_memory: 0,
          total_memory: 0,
          rss: mu.rss || 0,
          available_memory: 0,
          userCpuSeconds: userSeconds,
          kernelCpuSeconds: systemSeconds,
          cpuConsumptionPercent: 0,
          userCpuConsumptionPercent: 0,
          kernelCpuConsumptionPercent: 0,
          maxRss: mu.rss || 0,
          pageFaults: { IORequired: 0, IONotRequired: 0 },
          fsActivity: { reads: 0, writes: 0 }
        },
        uvthreadResourceUsage: {
          userCpuSeconds: userSeconds,
          kernelCpuSeconds: systemSeconds,
          cpuConsumptionPercent: 0,
          userCpuConsumptionPercent: 0,
          kernelCpuConsumptionPercent: 0,
          fsActivity: { reads: 0, writes: 0 }
        },
        libuv: [],
        workers: [],
        environmentVariables: p.report.excludeEnv ? {} : p.env,
        /* No rlimit this container puts on a guest is less than unlimited. */
        userLimits: {
          core_file_size_blocks: limit(0),
          data_seg_size_bytes: limit('unlimited'),
          file_size_blocks: limit('unlimited'),
          max_locked_memory_bytes: limit('unlimited'),
          max_memory_size_bytes: limit('unlimited'),
          open_files: limit('unlimited'),
          stack_size_bytes: limit('unlimited'),
          cpu_time_seconds: limit('unlimited'),
          max_user_processes: limit('unlimited'),
          virtual_memory_bytes: limit('unlimited')
        },
        sharedObjects: []
      };
    },
    directory: '',
    filename: '',
    compact: false,
    excludeNetwork: true,
    signal: 'SIGUSR2',
    reportOnFatalError: false,
    reportOnSignal: false,
    reportOnUncaughtException: false,
    excludeEnv: false
  };
})`;

/**
 * One `node` process: a QuickJS guest with a Node-compatible CommonJS/ESM loader, built-in
 * modules and a host-driven event loop. The process lives while anything holds a ref
 * (armed timers, in-flight host operations, open sockets and servers); process.exit, a
 * fatal error or termination ends it.
 */
export class NodeProcess extends Process {
    private fileSystem: IFileSystem;
    private networkManager: NetworkManager;
    private services: RuntimeServices;
    private resolver: NodeResolver;
    private evalSource?: string;
    /** `node` with no file: the run is a REPL on the guest's stdin and stdout. */
    private readonly repl: boolean;
    /** `node -`: the program is what is piped to this process, as it is on the host. */
    private readonly stdinScript: boolean;
    /** `-i`/`--interactive`: the line asked for a REPL even where stdin is not a terminal. */
    private readonly interactive: boolean;
    /** `--test`: the line asked for the test runner, which searches for files when none is named. */
    private readonly test: boolean;
    /**
     * What the REPL reads: true while the terminal behind it can still be typed at. A `node` a user
     * started from a shell has one; one a program spawned `sh -c 'node'` has none, and neither has
     * one when its stdin is a pipe the writer has yet to fill -- in both, the input is at its end,
     * which is what a host `node` finds when its stdin is not a tty.
     */
    private readonly replReadsTerminal: boolean;
    /** A terminal this run can be typed at: a REPL, or a foreground job of an interactive shell. */
    private readonly terminalAttached: boolean;
    /** The input is a pipe a parent writes to and will close: a program arrives on it in pieces. */
    private readonly stdinFromPipe: boolean;
    /** `process.execArgv`: the options the line named, as node reports them. */
    private readonly execArgv: string[];
    /** `--stack-trace-limit=<n>`: the bound put on the frames of a stack trace. */
    private stackTraceLimit?: number;
    /** `--title=<name>`: what `process.title` reads, and what the process is named to the system. */
    private title?: string;
    /** `--watch`: the line asked for watch mode, which runs the entry again when a file changes. */
    private readonly watch: boolean;
    /** `--watch-path=<path>`: the paths watch mode watches, in the order the line named them. */
    private readonly watchPaths: string[];
    /** `--env-file=<file>`: the files whose lines become entries of `process.env`. */
    private readonly envFiles: string[];
    /** `--env-file-if-exists=<file>`: the same, for a file the run goes on without. */
    private readonly envFilesIfExists: string[];
    /** `node --run <script>`: the script of the nearest package.json the line named. */
    private readonly runScript?: string;
    /** The interval watch mode looks at the files it watches on; cleared when the process ends. */
    private watchPoll?: ReturnType<typeof setInterval>;
    /** The modules `NODE_OPTIONS` asked to be loaded before the entry. */
    private optionPreloads: string[] = [];
    /** The `-e`/`-p` source as the line wrote it: the text node quotes back when the run fails. */
    private readonly evalScript?: string;
    /**
     * The `-e`/`-p` source is read as an ES module: `--input-type=module` said so, or the source is
     * one only a module can hold -- `import.meta`, an `import` of a name, an `export` -- which is
     * what makes node read it as one when `--input-type` was never given. A module source runs
     * without the CommonJS wrapper, so it has no `require`, no `module` and no `__dirname`.
     */
    private readonly evalModule: boolean;
    /** The program `node -` has been piped so far, kept until the input ends and it can be run. */
    private stdinScriptText = '';
    /** The piped program has been handed to the guest; it is never run twice. */
    private stdinScriptStarted = false;
    /** A guest that reads one -- a REPL, or a child the parent writes to -- keeps process.stdin open. */
    private readonly stdinPiped: boolean;
    /** Written by the host, not taken by the guest yet: a write can arrive before the guest boots. */
    private stdinQueue: string[] = [];
    /** The host closed the write end; the guest has been told. */
    private stdinEnded = false;
    private stdinClosed = false;
    /** The working directory this process is in: `process.chdir` moves it, and everything that
     * resolves a relative path (require, fs, spawned children) reads it from here. */
    private currentCwd: string;
    private quickJs?: QuickJSAsyncWASMModule;
    private runtime?: QuickJSRuntime;
    private context?: QuickJSContext;
    private api?: QuickJSHandle;
    private builtinNames = new Set<string>();
    /** Host handles that outlive the install and must be freed before the context is: see HostBridgeDeps.onTeardown. */
    private guestTeardown: (() => void)[] = [];
    private timers = new Map<number, ReturnType<typeof setTimeout>>();
    private refs = 0;
    private idleWaiter?: () => void;
    private exitRequested?: number;
    private fatalError?: unknown;
    /** The last resolve failure, with the Node code the error it becomes is raised under. */
    private lastResolveError?: Error & { code?: string };
    /**
     * True while the entry module's own `evalCode` runs: every module the engine loads in that
     * window belongs to the graph the entry point ran, which is what puts
     * `asyncRunEntryPointWithESMLoader` behind a trace out of one.
     */
    private esmEntryLoading = false;
    /**
     * Whether the program has registered module customization hooks -- `module.register` or
     * `module.registerHooks`. Node asks a registered resolve hook before every resolution and a
     * registered load hook before every load; a program that registers none pays nothing for them,
     * so the guest is asked only once this is set.
     */
    private hooksArmed = false;
    private stopped = false;
    private capabilityContext: CapabilityContext;
    /** Set for a run inside a capability call (runToCompletionSync): timers and host operations are stepped there. */
    private syncMode = false;
    private syncTimers = new Map<number, number>();
    private syncSettles: { opId: number; envelope: CapabilityEnvelope }[] = [];
    private syncBlockedBy?: string;
    private syncTimedOut = false;
    /** Deliveries from children that finished inside this run, taken by the pump in order. */
    private syncTasks: (() => void)[] = [];
    /**
     * The guest is suspended: a synchronous capability unwound its stack and the host is finishing
     * the work it asked for. A second call into the module while it is unwound aborts it -- Asyncify
     * rejects a call made in the unwinding state -- so every other step waits here until the guest
     * is rewound, and this process's own wasm module is its own, which is why no other process is
     * held up by it.
     */
    private guestSuspended = false;
    private guestWaiting: (() => void | Promise<void>)[] = [];
    /** Milliseconds of guest execution with no host call in it before the guest is stopped; 0 is none. */
    /** The sources `columnOf` has read: split into lines, with the columns already worked out for them. */
    private columnSources = new Map<string, { size: number; mtimeMs: number; changes: number | undefined; lines: string[]; columns: Map<number, number> }>();
    private columnSourceChars = 0;
    private guestBudgetMs: number;
    /**
     * Milliseconds after which the spawn that started this process kills it, 0 for a spawn with no
     * `timeout`; `killDeadlineAt` is the same bound as a moment in time. A guest that never calls the
     * host blocks the host thread, so the timer the spawning guest armed cannot end it -- only the
     * interrupt handler can, and it is given what is left of this bound every time the guest is
     * running, so the deadline stays the wall-clock one the caller asked for.
     */
    private killDeadlineMs = 0;
    private killDeadlineAt = 0;
    /** The signal the spawn's `timeout` ends this process on. */
    private killSignalName = 'SIGTERM';
    /** Called when the deadline stops this guest, so the parent can report the signal it died of. */
    private onKillDeadline?: () => void;
    /** Set once the deadline has stopped this guest: the run ends as a killed child, not as a runaway. */
    private killDeadlineFired = false;
    /**
     * What `node` answers for a line of flags of its own -- `node --version`, `node --nope`. Such a
     * run never reaches the guest: no QuickJS runtime is built for it, and no file is looked for.
     */
    private readonly flagAnswer?: NodeFlagAnswer;
    /** `--snapshot-blob <file>`: the snapshot this run boots from, opened before anything runs. */
    private readonly snapshotBlob?: string;
    /** What node wrote on stderr for a number it read and went on with: a note, not a refusal. */
    private readonly flagNotes: string[] = [];
    /** The module a synchronous child boots on; see the constructor. Undefined for every other process. */
    private readonly bootModule?: QuickJSAsyncWASMModule;
    /**
     * `--cpu-prof` / `--heap-prof`: the profile this run writes to disk as it leaves, and the
     * directory and name the line asked for. Nothing here samples the guest -- see `writeProfiles`.
     */
    private cpuProf = false;
    private cpuProfDir?: string;
    private cpuProfName?: string;
    private heapProf = false;
    private heapProfDir?: string;
    private heapProfName?: string;
    /** Set once a guest has been booted for this run: only such a run has a profile to write. */
    private guestRan = false;
    /** Microseconds on the monotonic clock when this process started: a profile's `startTime`. */
    private readonly profileStartUs = profileMicros();

    constructor(
        pid: number,
        executablePath: string,
        args: string[],
        fileSystem: IFileSystem,
        networkManager: NetworkManager,
        services: RuntimeServices,
        parentPid?: number,
        cwd?: string,
        env: Record<string, string> = {},
        evalSource?: string,
        flagAnswer?: NodeFlagAnswer,
        /**
         * The QuickJS module a synchronous child boots on: the module of the process that spawned
         * it. Such a child runs to completion inside the capability call that spawned it and cannot
         * await a load of its own.
         */
        bootModule?: QuickJSAsyncWASMModule,
        /** What the line asked for besides the file it runs: `process.execArgv`, and the rest. */
        run: NodeRunOptions = { execArgv: [] }
    ) {
        /* The container's own environment, with the caller's over it; see `containerEnv`. */
        const processEnv = containerEnv(cwd, env);
        super(pid, ProcessType.JAVASCRIPT, executablePath, args, parentPid, cwd, processEnv);
        this.bootModule = bootModule;
        this.interactive = run.interactive === true;
        /* `-i` beside a source is a REPL as well as a run of that source -- host node opens the
           session and evaluates what the line gave it -- so the sentinel alone is not the whole
           answer to whether this run is one. A file named on the line is still just a file: host
           node runs it and starts no session, however many times `-i` was said. */
        this.repl = executablePath === '[repl]' || (this.interactive && executablePath === '[eval]');
        /* `--test` with no file named: the runner searches the working directory itself, and a run
           of a file it found is a run of tests and not of a program the input happens to carry. */
        if (run.test === true && this.repl && evalSource === undefined) evalSource = NODE_TEST_DISCOVERY_SOURCE;
        this.test = run.test === true;
        /* `--watch` and `--watch-path`: the line asked for the entry to be run again whenever a file
           changes, and -- with `--watch-path` -- named the paths to watch instead of the tree the
           entry stands in. */
        this.watch = run.watch === true;
        this.watchPaths = run.watchPaths ?? [];
        this.envFiles = run.envFiles ?? [];
        this.envFilesIfExists = run.envFilesIfExists ?? [];
        this.runScript = run.run;
        /* `--cpu-prof` and `--heap-prof`: what the run writes on its way out, and where. */
        this.cpuProf = run.cpuProf === true;
        this.cpuProfDir = run.cpuProfDir;
        this.cpuProfName = run.cpuProfName;
        this.heapProf = run.heapProf === true;
        this.heapProfDir = run.heapProfDir;
        this.heapProfName = run.heapProfName;
        /* A pipe on fd 0 is a writer, not a person: what it carries is a program, or data for one,
           and it ends when the writer closes it. A terminal is the only thing a REPL prompts at. */
        this.stdinFromPipe = env.OWC_STDIN === 'pipe';
        /* A terminal follows the chain of children a line starts: an interactive shell owns it,
           `npx` inherits it from that shell, and the bin `npx` runs prompts at it. With no TTY a
           prompt library sees end of input (or no isTTY) and takes its default answer at once. */
        this.terminalAttached = this.repl || (!this.stdinFromPipe && this.parentHasTerminal());
        this.replReadsTerminal = this.terminalAttached || this.interactive;
        if (this.terminalAttached) this.env.set('OWC_TERMINAL', '1');
        /*
         * A bare `node` nobody is typing at reads its program from what it is given instead, exactly
         * as a host `node` does when its stdin is not a terminal: `echo 'console.log(7)' | node`
         * prints 7, and `node < /dev/null` runs nothing and leaves with status 0. Only a `node` with
         * a terminal behind it prompts, which is what `node -` asks for on any input at all.
         */
        this.stdinScript = executablePath === '[stdin]' || (this.repl && !this.replReadsTerminal && !this.test);
        /* A piped stdin, a REPL and a `node -` all read what is written to them; a `node -` reads
           the whole program before it runs any of it. */
        this.stdinPiped = env.OWC_STDIN === 'pipe' || this.repl || this.stdinScript || this.terminalAttached;
        this.execArgv = run.execArgv;
        this.stackTraceLimit = run.stackTraceLimit;
        this.title = run.title;
        this.evalScript = run.evalScript;
        this.snapshotBlob = run.snapshotBlob;
        this.flagNotes = run.notes ?? [];
        this.evalModule = evalSource !== undefined
            && (run.inputType === 'module' || (run.inputType === undefined && readsAsModule(evalSource)));
        this.currentCwd = cwd || CONTAINER_WORKDIR;
        this.fileSystem = fileSystem;
        this.networkManager = networkManager;
        this.services = services;
        this.resolver = new NodeResolver(fileSystem);
        /* The resolver detects the module syntax of a `.ts` in the type-stripped source, as node
           does, and the stripper is this file's own. */
        this.resolver.setTypeStripper(stripTsTypes);
        this.evalSource = evalSource;
        this.flagAnswer = flagAnswer;
        this.guestBudgetMs = services.guestBudgetMs ?? DEFAULT_GUEST_BUDGET_MS;
        this.capabilityContext = {
            pid,
            cwd: () => this.currentCwd,
            env: () => Object.fromEntries(this.env),
            fileSystem,
            resolver: this.resolver,
            services,
            deliver: (targetId, name, payload) => {
                if (this.syncMode) {
                    this.syncTasks.push(() => this.deliver(targetId, name, payload));
                    return;
                }
                setTimeout(() => this.deliver(targetId, name, payload), 0);
            },
            deliverBytes: (targetId, name, bytes, meta) => {
                if (this.syncMode) {
                    this.syncTasks.push(() => this.deliverBytes(targetId, name, bytes, meta));
                    return;
                }
                setTimeout(() => this.deliverBytes(targetId, name, bytes, meta), 0);
            },
            holdRef: (delta) => this.holdRef(delta),
            output: (message) => this.emitGuestOutput(message),
            /* Read at the moment a synchronous child is spawned, and handed to that child: a module
               no process still needs is a whole WebAssembly instance nothing would take back. */
            quickJs: () => this.quickJs
        };
    }

    /**
     * process.chdir. Returns '' once the directory is the working one, or the code Node reports:
     * ENOENT when nothing is there, ENOTDIR when what is there is not a directory. Everything that
     * resolves a relative path afterwards -- require, fs, a spawned child -- reads currentCwd.
     */
    private changeDirectory(target: string): string {
        const raw = String(target ?? '');
        const resolved = raw.startsWith('/')
            ? normalizeAbsolute(raw)
            : normalizeAbsolute(joinPaths(this.currentCwd, raw));
        let type: string | undefined;
        try {
            type = this.fileSystem.statPath(resolved)?.type;
        } catch {
            type = undefined;
        }
        if (type === undefined) return 'ENOENT';
        if (type !== 'dir') return 'ENOTDIR';
        this.currentCwd = resolved;
        return '';
    }

    async execute(): Promise<void> {
        let code = 1;
        try {
            if (this.flagAnswer === undefined) {
                /* The environment the run starts from is settled before anything is run: `NODE_OPTIONS`
                   and the files `--env-file` names are read first, and either can refuse the whole
                   line -- with node's message and node's status 9 -- before a file is looked for. */
                /* A snapshot the line names is opened before anything else is read -- before the
                   environment, before a file is looked for -- and a name that cannot be opened is
                   the end of the line, with node's own message and node's own status. */
                const unopened = this.snapshotBlobFailure();
                const refused = unopened !== undefined ? unopened : this.applyEnvironment();
                if (refused !== undefined) {
                    this.emitError(refused);
                    code = unopened !== undefined ? SNAPSHOT_BLOB_EXIT : BAD_OPTION_EXIT;
                } else if (this.runScript !== undefined) {
                    /* `node --run <script>`: what runs is a script out of package.json, in a shell, and
                       no guest of this process's own is booted for it. */
                    code = await this.runPackageScript();
                } else {
                    /* What node said on its way past a value it read: a number outside the bounds of
                       its type is written and the run goes on, which is why it is a note here and not
                       one of the refusals above. */
                    for (const note of this.flagNotes) this.emitError(note);
                    /* What is left of the bound the process that started this one runs under: a shell
                       hands its command line to a child and then only waits, so the child is what holds
                       the host thread, and the caller's `timeout` is what has to end it -- see
                       `ShellProcess.killDeadlineLeft`. */
                    const inherited = this.deadlineFromParent();
                    if (inherited !== undefined) this.armKillDeadline(inherited.ms, inherited.signal);
                    this.claimParentTerminal();
                    /* A profile is a record of a run, so only a run that boots a guest writes one:
                       `node --cpu-prof --version` leaves nothing behind, as the host leaves nothing. */
                    this.guestRan = true;
                    const entryPath = await this.bootGuest();
                    this.installRunOptions();
                    /* Watch mode builds its watcher before it runs anything, as node does: a path it
                       was told to watch that is not there is a failure of the whole line, reported
                       before the entry has been run once. */
                    const unwatchable = this.watchPathsFailure();
                    if (unwatchable !== undefined) {
                        this.emitError(unwatchable);
                        code = 1;
                    } else if (this.stdinScript) {
                        /* What is piped in is the program, and it has not all arrived yet: the ref holds
                           the process open until it has, and `endStdin` starts it. */
                        this.holdRef(1);
                        this.startStdinScript();
                        await this.runEventLoop();
                        code = this.finishProcess();
                    } else {
                        /* What the files watch mode watches read as when the entry starts: it is
                           what the run is compared against once it has left, so a file the run
                           wrote on its way through is a change, exactly as it is to node's own
                           watcher, which is armed before the first run and never disarmed. */
                        const began = this.watching() ? this.watchSnapshot() : undefined;
                        if (began === undefined) {
                            this.startEntryGated(entryPath);
                            await this.runEventLoop();
                            code = this.finishProcess();
                        } else {
                            code = await this.runOnce(entryPath);
                            this.emitOutput(this.watchSettledText(code));
                            code = await this.runWatched(entryPath, began);
                        }
                    }
                }
            } else if (this.flagAnswer.check === undefined) {
                // `node --version`, `node --nope`: the answer is the flags', and no guest is booted
                code = this.answerFlags();
            } else {
                /* `node --check <file>` boots no guest either, but the parse needs an engine, and
                   this one is dropped as soon as the file has been through it. */
                code = this.answerFlags(await newQuickJSAsyncWASMModuleFromVariant(variant));
            }
        } catch (error) {
            code = this.handleFatal(error);
        } finally {
            // peers of this process's sockets and listeners see end/close, as they do when a Node process exits
            this.services.network.releaseOwner(this.pid);
            this.disposeGuest();
        }
        /* The profile is written as the process leaves, the way node writes it before exit. */
        this.writeProfiles();
        if (!this.stopped) {
            this._exitCode = code;
            this._state = code === 0 ? ProcessState.COMPLETED : ProcessState.FAILED;
        }
    }

    /**
     * What is left of the bound the process that started this one runs under, for a parent that only
     * hands a command line on -- a shell -- and waits while a child of it runs that line.
     *
     * A bound put on such a parent ends nothing by itself: the parent is idle in an await and the
     * guest holding the host thread is the child, so the only thing that can interrupt it is the
     * child's own interrupt handler. The bound is one wall-clock moment for the whole line, so what
     * travels is what is left of it, and a line of several commands shares one deadline.
     */
    private deadlineFromParent(): { ms: number; signal: string } | undefined {
        if (this.parentPid === undefined) return undefined;
        const parent = processOf(this.parentPid) as (Process & {
            killDeadlineLeft?: () => { ms: number; signal: string } | undefined;
        }) | undefined;
        return typeof parent?.killDeadlineLeft === 'function' ? parent.killDeadlineLeft() : undefined;
    }

    /**
     * Writes the answer `node` gave for a line of its own flags and returns the status that answer
     * carries. Nothing of the guest exists on such a run: no runtime was built, no file resolved,
     * so there is nothing to boot, to drain or to dispose -- except a `--check`, which borrows an
     * engine to parse the file with and hands it straight back.
     */
    private answerFlags(quickJs?: QuickJSAsyncWASMModule): number {
        const answer = this.flagAnswer!;
        if (answer.stdout !== undefined) this.emitOutput(answer.stdout);
        if (answer.stderr !== undefined) this.emitError(answer.stderr);
        return answer.check === undefined ? answer.exitCode : this.checkSyntax(quickJs, answer.check);
    }

    /**
     * `--cpu-prof` / `--heap-prof`: what the run writes as it leaves, into the directory the line
     * named -- or the working directory, which is where node puts a profile no `--cpu-prof-dir`
     * was given for -- under the name the line named, or node's own default,
     * `CPU.<date>.<time>.<pid>.0.001.cpuprofile` and `Heap.<…>.heapprofile`.
     *
     * This runtime has no sampler: V8's profiler is not here, and nothing reads the guest's stack
     * while it runs. So what the file carries is the span of the run -- the two timestamps V8
     * writes, measured here -- and no samples, which is also what a host run too short for one
     * sampling interval to elapse in leaves behind.
     */
    private writeProfiles(): void {
        if (!this.guestRan) return;
        const endUs = profileMicros();
        if (this.cpuProf) {
            this.writeProfile(this.cpuProfDir, this.cpuProfName, 'CPU', 'cpuprofile', cpuProfileText(this.profileStartUs, endUs));
        }
        if (this.heapProf) {
            this.writeProfile(this.heapProfDir, this.heapProfName, 'Heap', 'heapprofile', HEAP_PROFILE_TEXT);
        }
    }

    /** Writes one profile, making the directory it goes into when that directory is not there. */
    private writeProfile(dir: string | undefined, name: string | undefined, prefix: string, extension: string, text: string): void {
        const directory = this.profileDirectory(dir);
        if (directory === undefined) return;
        const file = name === undefined || name === ''
            ? `${prefix}.${profileStamp()}.${this.pid}.0.001.${extension}`
            : name;
        try {
            this.fileSystem.writeFile(`${directory}/${file}`, text);
        } catch {
            /* A path nothing can be written at -- one a file stands at -- leaves no profile, which
               is what the host leaves when the write fails. */
        }
    }

    /** The directory a profile goes into: the one the line named, resolved against the working one. */
    private profileDirectory(dir: string | undefined): string | undefined {
        const raw = dir === undefined || dir === ''
            ? this.currentCwd
            : dir.startsWith('/') ? dir : `${this.currentCwd.replace(/\/+$/, '')}/${dir}`;
        const path = normalizeAbsolute(raw);
        if (this.directoryThere(path)) return path;
        /* Made a name at a time, the way `--cpu-prof-dir` on a host makes it: one call creates no
           directory whose parent is not there either. */
        let made = '';
        for (const piece of path.split('/').filter((part) => part !== '')) {
            made += `/${piece}`;
            if (this.directoryThere(made)) continue;
            try {
                this.fileSystem.createDirectory(made);
            } catch {
                return undefined;
            }
            if (!this.directoryThere(made)) return undefined;
        }
        return path;
    }

    /** True for a path a directory stands at: this file system throws for one nothing stands at. */
    private directoryThere(path: string): boolean {
        try {
            return this.fileSystem.isDirectory(path);
        } catch {
            return false;
        }
    }

    /**
     * `node --check <file>`: the file is parsed and nothing in it is run, the way node reads it.
     * A file that parses leaves the run silent and exits 0; one that does not is reported the way
     * node reports a syntax error -- the file and line, the offending line, a caret under the
     * token, and the SyntaxError with its stack -- and exits 1.
     *
     * The message is the one the engine that parses here gives, which is QuickJS's wording and not
     * V8's: `unexpected token in expression: ';'` where node says `Unexpected token ';'`. The shape
     * is node's; the words cannot be, short of shipping V8 to parse with.
     */
    private checkSyntax(quickJs: QuickJSAsyncWASMModule | undefined, file: string): number {
        if (quickJs === undefined) throw new Error('no QuickJS module is loaded');
        let found: { path: string; source: string } | undefined;
        try {
            const path = this.resolvePath(file);
            const source = this.fileSystem.readFile(path);
            found = source === undefined ? undefined : { path, source };
        } catch {
            found = undefined;
        }
        if (found === undefined) {
            /* A specifier that is not a path stays as it was written -- node's own message for
               `node -- -e` is `Cannot find module '-e'` -- where a path is named resolved. */
            const named = file.startsWith('-') && !file.includes('/')
                ? file
                : file.startsWith('/') ? normalizeAbsolute(file)
                    : normalizeAbsolute(joinPaths(this.currentCwd, file));
            this.emitError(`${checkNotFoundText(named)}\n`);
            return 1;
        }
        const { path, source } = found;
        /* The body is compiled in the wrapper the loader wraps it in, so a check and a run agree on
           what parses: the wrapper is a function expression, and the engine compiles one without
           calling it -- nothing in the file runs. A `#!` line is commented out rather than cut, so
           every line after it keeps its number. */
        const prefix = '(function (exports, require, module, __filename, __dirname) {';
        const body = source.replace(/^#!.*/, '//');
        const runtime = quickJs.newRuntime();
        const context = runtime.newContext();
        try {
            const result = context.evalCode(prefix + body + '\n})', path, { type: 'global' });
            if (result.error === undefined) {
                result.value.dispose();
                return 0;
            }
            /* A file node reads as an ES module is parsed in the module goal, which this wrapper
               cannot hold: `import` is a syntax error in one goal and the point of the file in the
               other. One that parses there is not a syntax error, whatever the wrapper said. */
            if (this.resolver.isESM(path) && this.moduleGoalParses(quickJs, body, path)) {
                result.error.dispose();
                return 0;
            }
            this.emitError(this.syntaxErrorReport(context, result.error, path, source, prefix.length));
            result.error.dispose();
            return 1;
        } finally {
            context.dispose();
            runtime.dispose();
        }
    }

    /**
     * Whether `source` parses in the module goal, asked without running any of it: a throwaway
     * runtime answers a probe module that imports the file and then one that fails to load, so the
     * probe never links and nothing is evaluated. Only a SyntaxError means the source does not
     * parse -- a module that merely failed to load is the stop the probe asked for.
     */
    private moduleGoalParses(quickJs: QuickJSAsyncWASMModule, source: string, file: string): boolean {
        const stop = 'owc:check-stop';
        const runtime = quickJs.newRuntime();
        runtime.setModuleLoader((name: string) => name === file ? source : name === stop ? { error: new Error(stop) } : '');
        const context = runtime.newContext();
        try {
            const probe = `import ${JSON.stringify(file)};\nimport ${JSON.stringify(stop)};\n`;
            const result = context.evalCode(probe, 'owc-check.js', { type: 'module' });
            const failure = result.error === undefined
                ? undefined
                : context.dump(result.error) as { name?: unknown } | undefined;
            result.dispose();
            return failure?.name !== 'SyntaxError';
        } finally {
            context.dispose();
            runtime.dispose();
        }
    }

    /**
     * A syntax error as node prints one: the file and line, the line, a caret under the token, then
     * the SyntaxError and its stack. `shifted` is what the wrapper the body was compiled in moved
     * the first line's columns by; every line after it stands where the file put it.
     */
    private syntaxErrorReport(context: QuickJSContext, error: QuickJSHandle, path: string, source: string, shifted: number): string {
        const text = (prop: string): string => {
            const handle = context.getProp(error, prop);
            const value = context.typeof(handle) === 'string' ? context.getString(handle) : '';
            handle.dispose();
            return value;
        };
        const number = (prop: string): number => {
            const handle = context.getProp(error, prop);
            const value = context.typeof(handle) === 'number' ? context.getNumber(handle) : 0;
            handle.dispose();
            return value;
        };
        const message = text('message');
        const line = number('lineNumber') || 1;
        const column = (number('columnNumber') || 1) - (line === 1 ? shifted : 0);
        const lines = source.split('\n');
        const shown = lines[Math.min(Math.max(line, 1), lines.length) - 1] ?? '';
        const caret = ' '.repeat(Math.max(column - 1, 0)) + '^';
        /* The frames of a check are node's own two: a file that did not compile never ran, so the
           engine's frame for the file -- one that carries the CommonJS wrapper's column, and so a
           column no line of the file has -- is none of them. */
        const frames = '    at wrapSafe (node:internal/modules/cjs/loader:1763:18)\n' +
            '    at checkSyntax (node:internal/main/check_syntax:76:3)';
        return `${path}:${line}\n${shown}\n${caret}\n\nSyntaxError: ${message}\n${frames}\n\nNode.js ${NODE_VERSION}`;
    }

    protected async onTerminate(): Promise<void> {
        this.stopped = true;
        // a kill stops the guest wherever it is: the interrupt handler is the only thing that still
        // runs while guest code holds the host thread
        cancelVmRuntime(this.capabilityContext);
        for (const handle of this.timers.values()) {
            clearTimeout(handle);
        }
        this.timers.clear();
        /* Watch mode is waiting on an interval of its own, and nothing else ends it: a process being
           killed while it waits would go on looking at files it was told to stop watching. */
        if (this.watchPoll !== undefined) {
            clearInterval(this.watchPoll);
            this.watchPoll = undefined;
        }
        this.wakeIfIdle();
    }

    /**
     * Arms the bound the interrupt handler interrupts this guest on: the runaway guard, or -- when a
     * spawn gave this process a shorter `timeout` -- what is left of that deadline, rearmed at every
     * host call so the bound stays the wall-clock one rather than a stretch of guest execution.
     */
    private armVmBound(): void {
        if (this.deadlineOwnsBudget()) {
            const left = this.killDeadlineAt - Date.now();
            armVmBudget(this.capabilityContext, left > 0 ? left : 1);
            return;
        }
        armVmBudget(this.capabilityContext, this.guestBudgetMs);
    }

    /**
     * True when a spawn's `timeout` is the bound this guest runs under, so an interruption on it is
     * the timeout and not the runaway guard.
     *
     * The guard is only a stand-in for a bound the caller never named, so a deadline longer than the
     * budget still owns this guest: a caller that asked for 40 s is given the 40 s it asked for and
     * not the guard's 30, which is what the host does -- its only bound is the one the caller named.
     */
    private deadlineOwnsBudget(): boolean {
        return this.killDeadlineMs > 0 && !this.killDeadlineFired;
    }

    /**
     * Puts the `timeout` of the spawn that started this process on the guest itself.
     *
     * A guest that never calls the host holds the host thread for as long as it runs, so no host
     * timer -- the one the spawning guest armed for its `timeout` included -- can fire while it does,
     * and a child busy-looping past its deadline would run to the end. The interrupt handler is the
     * only thing that still runs there, so the deadline is handed to it: guest execution that runs
     * past it stops the guest as a killed child, which is what a host `timeout` does. A child that
     * does reach the host is still ended by the caller's own timer, and the deadline never fires.
     */
    armKillDeadline(ms: number, signal: string, onFire?: () => void): void {
        if (!(ms > 0)) return;
        this.killDeadlineMs = ms;
        this.killDeadlineAt = Date.now() + ms;
        this.killSignalName = signal;
        this.onKillDeadline = onFire;
        this.armVmBound();
    }

    /** Delivery into this guest from the virtual network or a capability (VirtualSink). */
    deliver(targetId: number, name: string, payload: unknown): void {
        if (this.stopped || this.exitRequested !== undefined || this.context === undefined) return;
        this.guestOperation('deliver', () => [
            this.context!.newNumber(targetId),
            this.context!.newString(name),
            this.context!.newString(JSON.stringify(payload === undefined ? null : payload))
        ]);
    }

    /**
     * A delivery that carries bytes: the chunk reaches the guest as an ArrayBuffer, and `meta` — when
     * it is not undefined — as the JSON for the rest of the event. This is the route every
     * payload-heavy event takes, so a chunk of a stream crosses the bridge as bytes and not as base64
     * text that both sides would have to encode and decode.
     */
    deliverBytes(targetId: number, name: string, bytes: Uint8Array, meta?: unknown): void {
        if (this.stopped || this.exitRequested !== undefined || this.context === undefined) return;
        this.guestOperation('deliver', () => [
            this.context!.newNumber(targetId),
            this.context!.newString(name),
            this.context!.newString(JSON.stringify(meta === undefined ? null : meta)),
            this.context!.newArrayBuffer(exactArrayBuffer(bytes))
        ]);
    }

    /**
     * `--snapshot-blob <file>`: the snapshot this run boots from, which node opens before anything
     * else exists. A name that is not there, one that is a directory, and one under a path that is
     * not a directory at all are all the same to it -- `Cannot open <name>` on stderr, status 14,
     * and nothing of the line runs.
     *
     * A file that does open is left to the run: what the host does with one is boot from it, and a
     * file that is not a snapshot is an abort of the host's own, which no container has.
     */
    private snapshotBlobFailure(): string | undefined {
        if (this.snapshotBlob === undefined) return undefined;
        const name = this.snapshotBlob;
        try {
            if (this.fileSystem.statPath(this.resolvePath(name))?.type === 'file') return undefined;
        } catch {
            /* A name this process cannot open at all, which is the refusal below. */
        }
        return `Cannot open ${name}`;
    }

    /**
     * What the environment hands this run before anything else is read: the files `--env-file` and
     * `--env-file-if-exists` named, whose lines become entries of `process.env`, and the options
     * `NODE_OPTIONS` carries.
     *
     * Both are settled before a file is looked for, the way node settles them: `NODE_OPTIONS` is read
     * by the host before the script exists, and a file named by `--env-file` that is not there is a
     * refusal of the whole line -- node's message on stderr and status 9 -- where one named by
     * `--env-file-if-exists` is a note and a run that goes on without it.
     *
     * A name the environment already holds is left as it was: `FOO=1 node --env-file=.env` keeps 1,
     * whatever the file says, which is what the host does.
     *
     * Returns the refusal, already ended with its newline, or undefined when the line stands.
     */
    private applyEnvironment(): string | undefined {
        const options = this.env.get('NODE_OPTIONS');
        if (options !== undefined && options !== '') {
            const request = parseNodeOptions(options);
            if (request.refusal !== undefined) return `node: ${request.refusal}\n`;
            if (request.title !== undefined && this.title === undefined) this.title = request.title;
            if (request.stackTraceLimit !== undefined && this.stackTraceLimit === undefined) {
                this.stackTraceLimit = request.stackTraceLimit;
            }
            this.optionPreloads = request.preloads;
        }
        for (const spec of this.envFiles) {
            const text = this.readEnvFile(spec);
            if (text === undefined) return `node: ${spec}: not found\n`;
            this.mergeEnvFile(text);
        }
        for (const spec of this.envFilesIfExists) {
            const text = this.readEnvFile(spec);
            if (text === undefined) {
                /* A file that need not be there and is not: node says so on stderr and runs on. */
                this.emitError(`${spec} not found. Continuing without it.\n`);
                continue;
            }
            this.mergeEnvFile(text);
        }
        return undefined;
    }

    /** The contents of a file `--env-file` named, resolved from the directory the process is in. */
    private readEnvFile(spec: string): string | undefined {
        try {
            const at = this.resolvePath(spec);
            if (!this.fileSystem.fileExists(at)) return undefined;
            return this.fileSystem.readFile(at);
        } catch {
            return undefined;
        }
    }

    /** The pairs of one env file, over the environment, for the names it does not hold yet. */
    private mergeEnvFile(text: string): void {
        for (const [name, value] of parseEnvFile(text)) {
            if (this.env.has(name)) continue;
            this.env.set(name, value);
        }
    }

    /**
     * `node --run <script>`: the script the nearest package.json keeps under that name, run in a
     * shell the way npm runs one -- the command is a whole line, not a file -- with this process's
     * own environment and directory behind it.
     *
     * A directory with no package.json above it, and a script the package does not have, are both
     * reported the way node reports them and leave with status 1; a script that is there leaves with
     * the status the shell left with.
     */
    private async runPackageScript(): Promise<number> {
        const found = this.findPackageJson();
        if (found === undefined) {
            this.emitError(`Can't find package.json for directory ${this.currentCwd}\n`);
            return 1;
        }
        const { dir, text } = found;
        let scripts: Record<string, unknown> = {};
        try {
            const parsed = JSON.parse(text) as { scripts?: unknown };
            if (parsed.scripts !== null && typeof parsed.scripts === 'object') {
                scripts = parsed.scripts as Record<string, unknown>;
            }
        } catch {
            /* A package.json that will not parse names no scripts, and the report below says so. */
        }
        const command = scripts[this.runScript!];
        if (typeof command !== 'string') {
            const names = Object.keys(scripts);
            const listed = names.map((name) => `  ${name}: ${String(scripts[name])}`);
            const at = dir === '/' ? '/package.json' : `${dir}/package.json`;
            this.emitError(`Missing script: "${this.runScript}" for ${at}\n\nAvailable scripts are:\n${listed.join('\n')}\n`);
            return 1;
        }
        const child = await this.spawnChild('sh', ['-c', command], Object.fromEntries(this.env), this.currentCwd);
        return child.exitCode;
    }

    /**
     * The nearest package.json at or above the directory the process is in, which is the one
     * `node --run` reads: a run from a directory of the project finds the project's own.
     */
    private findPackageJson(): { dir: string; text: string } | undefined {
        let dir = this.currentCwd.replace(/\/+$/, '') || '/';
        for (;;) {
            const at = dir === '/' ? '/package.json' : `${dir}/package.json`;
            let text: string | undefined;
            /* A file that is not there is a question this answers with nothing, not a failure: a
               directory with no package.json above it is one this reports in its own words. */
            try {
                text = this.fileSystem.readFile(at);
            } catch {
                text = undefined;
            }
            if (text !== undefined) return { dir, text };
            if (dir === '/') return undefined;
            const next = dir.slice(0, dir.lastIndexOf('/'));
            dir = next === '' ? '/' : next;
        }
    }

    /**
     * What the line asked for that the guest's own `process` carries, set before the entry runs the
     * way node has them before a script of its own starts: `process.execArgv`, the bound
     * `--stack-trace-limit` puts on a trace, and `process.report`.
     */
    private installRunOptions(): void {
        this.setGuestProcessArray('execArgv', this.execArgv);
        if (this.stackTraceLimit !== undefined) this.setGuestStackTraceLimit(this.stackTraceLimit);
        if (this.title !== undefined) this.setGuestString('title', this.title);
        this.installProcessReport();
    }

    /** Puts a string on the guest's `process`, leaving a guest with no process alone. */
    private setGuestString(key: string, value: string): void {
        const context = this.context;
        if (context === undefined) return;
        try {
            const process = context.getProp(context.global, 'process');
            try {
                const text = context.newString(value);
                context.setProp(process, key, text);
                text.dispose();
            } finally {
                process.dispose();
            }
        } catch {
            // a handle already gone, or a process object that takes no property
        }
    }

    /** Puts an array of strings on the guest's `process`, leaving a guest with no process alone. */
    private setGuestProcessArray(key: string, values: string[]): void {
        const context = this.context;
        if (context === undefined) return;
        try {
            const process = context.getProp(context.global, 'process');
            try {
                const array = context.newArray();
                for (let at = 0; at < values.length; at++) {
                    const item = context.newString(values[at]!);
                    context.setProp(array, at, item);
                    item.dispose();
                }
                context.setProp(process, key, array);
                array.dispose();
            } finally {
                process.dispose();
            }
        } catch {
            // a handle already gone, or a process object that takes no property
        }
    }

    /** `Error.stackTraceLimit`, the one option of the line that bounds what a guest's trace holds. */
    private setGuestStackTraceLimit(limit: number): void {
        const context = this.context;
        if (context === undefined) return;
        try {
            const errorCtor = context.getProp(context.global, 'Error');
            try {
                const value = context.newNumber(limit);
                context.setProp(errorCtor, 'stackTraceLimit', value);
                value.dispose();
            } finally {
                errorCtor.dispose();
            }
        } catch {
            // no Error constructor to set it on, or one that takes no property
        }
    }

    /** `process.report`, handed the `fs` and `os` builtins to write a report with: see `PROCESS_REPORT_SRC`. */
    private installProcessReport(): void {
        const context = this.context;
        if (context === undefined) return;
        let fs: QuickJSHandle | undefined;
        let os: QuickJSHandle | undefined;
        let installer: QuickJSHandle | undefined;
        try {
            const fsId = context.newString('fs');
            fs = this.callApi('exportsOf', [fsId, context.true]);
            fsId.dispose();
            const osId = context.newString('os');
            os = this.callApi('exportsOf', [osId, context.true]);
            osId.dispose();
            installer = context.unwrapResult(context.evalCode(PROCESS_REPORT_SRC, 'owc-report.js', { type: 'global' }));
            const called = context.callFunction(installer, context.undefined, [fs, os]);
            if (called.error) called.error.dispose(); else called.value.dispose();
        } catch {
            // a guest with no process object, or one whose fs cannot be reached: no report is put there
        } finally {
            fs?.dispose();
            os?.dispose();
            installer?.dispose();
        }
    }

    /**
     * A foreground job takes over the terminal of the process that started it: the shell hands it
     * every keystroke instead of editing a line of its own. Interactive CLIs (`npx
     * create-next-app`, a `y/n` confirm) need exactly the raw byte stream a REPL does.
     */
    private claimParentTerminal(): void {
        if (!this.terminalAttached || this.parentPid === undefined) return;
        processOf(this.parentPid)?.adoptInteractiveChild(this);
    }

    /** Whether the process that started this run owns a terminal this one can be typed at. */
    private parentHasTerminal(): boolean {
        return this.hasParentTerminal();
    }

    /** A run with a terminal hands it to the children it starts, so a nested CLI prompts too. */
    override hasTerminal(): boolean {
        return this.terminalAttached;
    }

    /**
     * Terminal input for the guest. A run with a stdin pipe -- a REPL, or a child the parent writes
     * to -- reads it: what is written reaches the guest's process.stdin, which is where a REPL and
     * a `process.stdin.on('data')` reader both read from. Any other run keeps the base behaviour, so
     * a child that is written to and never reads is exactly as it was.
     */
    writeInput(input: string): void {
        /* `node -` runs what it is given, so it is kept whole until the input ends: a script is not
           a stream of lines to execute one at a time, and half of one cannot run. */
        if (this.stdinScript) {
            this.stdinScriptText += input;
            return;
        }
        if (!this.repl) {
            if (!this.stdinPiped) {
                super.writeInput(input);
                return;
            }
            /* Ctrl-D on a terminal is end of input, not a byte of the answer. */
            if (this.terminalAttached && input === '\x04') {
                this.endStdin();
                return;
            }
            this.stdinQueue.push(input);
            this.flushStdin();
            return;
        }
        if (this.stopped || this.exitRequested !== undefined || this.context === undefined) return;
        if (input === '\x04') {
            // Ctrl-D ends the input, as it does on a terminal: the REPL sees end of file and closes
            this.pushToGuest('endStdin', []);
            return;
        }
        const text = this.replInput(input);
        if (text === undefined) return;
        this.pushToGuest('pushStdin', [text]);
    }

    /**
     * End of input on a stdin pipe: the parent closed its end, or the process that held it exited.
     * The reader sees end of file, as it does in Node.
     */
    endStdin(): void {
        if (!this.stdinPiped || this.stdinEnded) return;
        this.stdinEnded = true;
        this.flushStdin();
        /* The whole program has been piped in, so it can run now. It may have arrived before the
           guest finished booting, in which case the boot starts it. */
        this.startStdinScript();
    }

    /**
     * Runs the program `node -` was given, once it has all of it and a guest to run it on. The wait
     * holds a ref, so the process stays alive while the input is still arriving.
     */
    private startStdinScript(): void {
        if (!this.stdinScript || this.stdinScriptStarted) return;
        /* A `node -` with a pipe on its input waits for the writer to close it: a half-written
           program cannot run. One with nothing behind it at all is already at its end. */
        if (!this.stdinEnded && this.stdinFromPipe) return;
        if (this.context === undefined || this.stopped || this.exitRequested !== undefined) return;
        this.stdinScriptStarted = true;
        this.evalSource = this.stdinScriptText;
        this.guestStep(() => this.startEntry(undefined));
        this.holdRef(-1);
    }

    /**
     * Hands the guest what the host has written to its stdin. A write can reach a child before its
     * guest has booted -- a parent's `child.stdin.write` right after spawn -- so what arrives early
     * waits here and is pushed the moment the guest can take it.
     */
    private flushStdin(): void {
        if (this.context === undefined || this.stopped || this.exitRequested !== undefined) return;
        while (this.stdinQueue.length > 0) {
            this.pushToGuest('pushStdin', [this.stdinQueue.shift() as string]);
        }
        if (this.stdinEnded && !this.stdinClosed) {
            this.stdinClosed = true;
            this.pushToGuest('endStdin', []);
        }
    }

    /**
     * What of a keystroke a REPL can use: text and newlines. A key that edits a line -- an arrow,
     * Backspace, a function key -- means nothing to a REPL that reads whole lines, so it is dropped
     * rather than echoed into the session.
     */
    private replInput(input: string): string | undefined {
        let text = '';
        for (const ch of input) {
            const code = ch.charCodeAt(0);
            if (code === 0x0d || code === 0x0a) text += '\n';
            else if (code === 0x09 || (code >= 0x20 && code !== 0x7f)) text += ch;
        }
        return text === '' ? undefined : text;
    }

    /** Runs one guest-side input call and drains the jobs it queues. */
    private pushToGuest(name: string, args: string[]): void {
        if (this.context === undefined) return;
        this.guestOperation(name, () => args.map((text) => this.context!.newString(text)));
    }

    /** Keep-alive accounting (VirtualSink): the event loop runs while the count is positive. */
    holdRef(delta: number): void {
        this.refs = Math.max(0, this.refs + delta);
        if (this.refs === 0) this.wakeIfIdle();
    }

    /**
     * The file a script entry resolves to, relative to the working directory; throws what node
     * throws when nothing is there.
     */
    private resolvePath(entry: string): string {
        const spec = entry.startsWith('/') ? entry : './' + entry;
        const found = this.resolver.resolve(spec, this.currentCwd, 'require');
        if (found === undefined) {
            /* An entry that is not a path is named as it was written -- node's own message for
               `node -- -e` is `Cannot find module '-e'` -- where a path is named resolved: an
               absolute one is already resolved, so the working directory is not put in front of
               it (`node /app/nope.js` names `/app/nope.js`, not `/app/app/nope.js`). */
            const named = entry.startsWith('-') && !entry.includes('/')
                ? entry
                : entry.startsWith('/') ? normalizeAbsolute(entry)
                    : normalizeAbsolute(joinPaths(this.currentCwd, entry));
            throw new GuestFailure(entryNotFoundText(named));
        }
        return found;
    }

    /**
     * Next 16's `next dev` and `next build` default to Turbopack, whose project API lives in a native
     * addon this guest cannot load: `createProject` answers ERR_OWC_SWC_NATIVE_UNAVAILABLE, and Next's
     * own message for a platform without native bindings is "Use the --webpack flag instead". When
     * the command line names no bundler, this names webpack, visibly, as that message asks; an
     * explicit --turbopack / --turbo / --rspack, or a bundler variable in the environment, is left
     * alone and meets the honest refusal. Next older than 16 defaults to webpack and has no flag.
     */
    private defaultNextBundler(entryPath: string | undefined, args: string[]): string[] {
        if (entryPath === undefined) return args;
        let nextDir: string | undefined;
        const m = /^(.*\/node_modules\/next)\/dist\/bin\/next$/.exec(entryPath);
        if (m) nextDir = m[1];
        else {
            const b = /^(.*\/node_modules)\/\.bin\/next$/.exec(entryPath);
            if (b) nextDir = b[1] + '/next';
        }
        if (nextDir === undefined) return args;
        const command = args.find((a) => !a.startsWith('-'));
        if (command !== 'dev' && command !== 'build') return args;
        if (args.some((a) => /^--(webpack|turbopack|turbo|rspack)(=|$)/.test(a))) return args;
        for (const name of ['TURBOPACK', 'IS_TURBOPACK_TEST', 'NEXT_RSPACK', 'NEXT_TEST_USE_RSPACK', 'IS_WEBPACK_TEST']) {
            if (this.env.get(name)) return args;
        }
        let major = 0;
        try {
            const text = this.fileSystem.readFile(nextDir + '/package.json');
            const meta = text === undefined ? undefined : (JSON.parse(text) as { name?: string; version?: string });
            if (meta?.name === 'next') major = parseInt(String(meta.version ?? '0'), 10) || 0;
        } catch { /* an unreadable package.json is not a Next to steer */ }
        if (major < 16) return args;
        this.emitGuestOutput({ stdout: 'OpenWebContainer: Next.js ' + major + ' defaults to Turbopack, which needs native bindings this container cannot load; running with --webpack (pass --turbopack to opt out).\n' });
        return [...args, '--webpack'];
    }

    /**
     * Whether this process's modules are compiled with their async functions lowered (see
     * async-lowering): a process of the Next.js runtime keeps request-scoped state in an
     * AsyncLocalStorage, which only survives an await in lowered code. Other processes compile
     * as written, because lowering also changes how a rejected promise nobody handles is
     * reported. The decision is made per process from its entry, so a program the Next.js runtime
     * starts (npm, git) does not inherit it; `OWC_ASYNC_LOWERING=1` or `=0` in the environment
     * the process was started with decides it either way.
     */
    private lowersAsync(entryPath: string | undefined): boolean {
        const set = this.env.get('OWC_ASYNC_LOWERING');
        if (set === '0') return false;
        if (set === '1') return true;
        // the Next.js CLI is reached by its real file or by the link npm makes in node_modules/.bin
        return entryPath !== undefined && /\/node_modules\/(?:next\/dist\/|\.bin\/next$)/.test(entryPath);
    }

    private resolveEntry(): string {
        return this.resolvePath(this.executablePath);
    }

    /**
     * Creates the QuickJS runtime and the guest, and resolves the entry. The first await comes
     * before any failure can happen, so the parent always sees this process's exit events.
     *
     * The QuickJS module this builds is a WebAssembly instance of about 30 MB of host external
     * memory plus the bytes of its binary, and the process keeps no reference to it once the guest
     * is gone: a module held per process is that much memory held for every process the container
     * has ever run, which is a container that only ever grows.
     */
    private async bootGuest(): Promise<string | undefined> {
        const QuickJS = await newQuickJSAsyncWASMModuleFromVariant(variant);
        return this.bootWith(QuickJS);
    }

    /** Everything after the module load has no suspension point, so a synchronous run boots through it too. */
    private bootWith(QuickJS: QuickJSAsyncWASMModule): string | undefined {
        // a REPL has no file to resolve: its input is the terminal, not a script; nor does a `node -`
        const entryPath = this.evalSource === undefined && !this.repl && !this.stdinScript
            ? this.resolveEntry()
            : undefined;
        this.quickJs = QuickJS;
        const runtime = QuickJS.newRuntime();
        this.runtime = runtime;
        runtime.setModuleLoader(
            (moduleName) => this.loadModule(moduleName),
            (baseName, requestedName) => this.normalizeModule(baseName, requestedName)
        );

        const context = runtime.newContext();
        this.context = context;

        const argv = entryPath !== undefined
            ? ['/usr/local/bin/node', entryPath, ...this.defaultNextBundler(entryPath, this.args)]
            : ['/usr/local/bin/node', ...this.args];
        const host = installHostBridge(context, {
            fileSystem: this.fileSystem,
            resolver: this.resolver,
            pid: this.pid,
            argv,
            env: Object.fromEntries(this.env),
            lowerAsync: this.lowersAsync(entryPath),
            /* The guest's `process.env.X = v` lands back here, so a child this process spawns is
               handed the environment its parent has at that moment and not the one it booted with. */
            setEnv: (json) => { this.env = new Map(Object.entries(JSON.parse(json) as Record<string, string>)); },
            cwd: () => this.currentCwd,
            chdir: (path) => this.changeDirectory(path),
            now: () => performance.now(),
            emitStdout: (text) => this.emitGuestOutput({ stdout: text }),
            emitStderr: (text) => this.emitGuestOutput({ stderr: text }),
            exit: (exitCode) => this.requestExit(exitCode),
            setTimer: (id, ms) => this.armTimer(id, ms),
            clearTimer: (id) => this.disarmTimer(id),
            capability: (op, argsJson) => this.invokeCapability(op, argsJson),
            /* Bytes ride along for the payload-heavy calls -- a file write, a socket send -- and none
               of those has host work of its own to wait for, so this route stays a synchronous one. */
            capabilityBytes: (op, argsJson, bytes) => invokeSyncBytes(op, argsJson, bytes, this.capabilityContext),
            /* Only the binary AEAD capabilities use this route: the record body goes out as bytes and
               the ciphertext comes back as bytes, with no base64 codec at either end. */
            capabilityBytesOut: (op, argsJson, bytes) => invokeSyncBytesOut(op, argsJson, bytes, this.capabilityContext),
            startOperation: (op, argsJson, opId) => this.startOperation(op, argsJson, opId),
            holdRef: (delta) => this.holdRef(delta),
            onTeardown: (dispose) => this.guestTeardown.push(dispose),
            loadEsm: (file, token) => this.loadEsmSync(file, token),
            /* A program just registered module customization hooks: every resolve and every load
               asks the guest from here on. */
            onHooksChanged: () => { this.hooksArmed = true; },
            /* The column of a frame of a stack a program reads for itself, which the guest builds
               and this report never sees: the one V8 would have named, read out of the source of
               the line the frame names. A file this process cannot read keeps the column it has. */
            columnOf: (path, line, column) => {
                /* A frame of a `node -e` program names `/app/[eval]`, which is not a file the
                   virtual filesystem holds: `readFile` reports that by throwing, and building an
                   Error must not die in its own stack formatter. Keep the column the engine gave,
                   as the note above says for any file this process cannot read. */
                /* Every Error a program makes asks this for each frame of its stack, and a compile makes thousands, in the
                   same few bundles: reading and splitting a megabyte of source for each frame cost about 11 ms a call and
                   was the most expensive host call of a development server's first request. A file is read and split
                   once for as long as its size and modification time stay what they were -- asked about again only when
                   the file system has changed since they were last checked -- and the column of a frame once worked
                   out is kept with it. */
                const changes = this.fileSystem.changeCount;
                let entry = this.columnSources.get(path);
                if (entry === undefined || changes === undefined || entry.changes !== changes) {
                    let stat: PathStat | undefined;
                    try {
                        stat = this.fileSystem.statPath(path);
                    } catch {
                        return column;
                    }
                    if (stat === undefined || stat.type !== 'file') return column;
                    if (entry === undefined || entry.size !== stat.size || entry.mtimeMs !== stat.mtimeMs) {
                        let source: string | undefined;
                        try {
                            source = this.fileSystem.readFile(path);
                        } catch {
                            return column;
                        }
                        if (source === undefined) return column;
                        if (this.columnSourceChars + source.length > COLUMN_SOURCE_CHARS) {
                            this.columnSources.clear();
                            this.columnSourceChars = 0;
                        }
                        entry = { size: stat.size, mtimeMs: stat.mtimeMs, changes, lines: source.split('\n'), columns: new Map() };
                        this.columnSourceChars += source.length;
                        this.columnSources.set(path, entry);
                    } else {
                        entry.changes = changes;
                    }
                }
                const key = line * 4294967296 + column;
                const known = entry.columns.get(key);
                if (known !== undefined) return known;
                const answered = nodeColumn((entry.lines[line - 1] ?? '').replace(/\t/g, ' '), column);
                if (entry.columns.size < 4096) entry.columns.set(key, answered);
                return answered;
            },
            onHostCall: () => {
                yieldVmSlice(this.capabilityContext);
                // the deadline is a moment in time, not a stretch: what is left of it is rearmed here
                if (this.deadlineOwnsBudget()) this.armVmBound();
            }
        });

        const bootstrap = context.unwrapResult(context.evalCode(BOOTSTRAP_SRC, 'owc-bootstrap.js', { type: 'global' }));
        const api = context.unwrapResult(context.callFunction(bootstrap, context.undefined, [host]));
        bootstrap.dispose();
        host.dispose();
        this.api = api;
        this.installRejectionTracker(context);
        bindVmRuntime(this.capabilityContext, runtime, context, api);
        this.armVmBound();
        this.builtinNames = new Set<string>(JSON.parse(this.callApiString('builtinNames')));
        /* Node 22.12 and later report require_module in process.features where require() loads an
           ES module, which this loader does. Set on the guest's own object, so it is there before
           any entry runs -- a file, a -e script or a REPL line alike. */
        this.setGuestFeature('require_module', true);
        this.setGuestPpid();
        // a parent that wrote before this guest existed is answered now, before the entry runs
        this.flushStdin();
        return entryPath;
    }

    /**
     * Sets one flag of the guest's `process.features`, leaving any flag already there alone. A
     * guest with no process object -- one that failed to boot -- keeps the features it has.
     */
    private setGuestFeature(key: string, value: boolean): void {
        const context = this.context;
        if (context === undefined) return;
        try {
            const process = context.getProp(context.global, 'process');
            try {
                const features = context.getProp(process, 'features');
                try {
                    if (context.typeof(features) !== 'object') return;
                    const flag = value ? context.true : context.false;
                    context.setProp(features, key, flag);
                } finally {
                    features.dispose();
                }
            } finally {
                process.dispose();
            }
        } catch {
            // a handle already gone, or a features object that takes no property
        }
    }

    /**
     * Hands `process.ppid` the pid of the process that spawned this one, which is what node on a
     * host reports and what makes `process.ppid > 1` true for a real child. A process the container
     * started on its own has no parent and keeps the 0 the guest was built with: there is no pid to
     * report, and any number put there would be one nothing in the container owns.
     */
    private setGuestPpid(): void {
        if (this.parentPid === undefined) return;
        const context = this.context;
        if (context === undefined) return;
        const arg = context.newNumber(this.parentPid);
        try {
            this.callApi('setPpid', [arg]).dispose();
        } finally {
            arg.dispose();
        }
    }

    /**
     * Installs the promise-rejection tracker into a freshly booted guest, before anything that
     * can create a promise has run: every module the process loads from here builds its promises
     * through it.
     */
    private installRejectionTracker(context: QuickJSContext): void {
        const tracker = context.unwrapResult(context.evalCode(REJECTION_TRACKER_SRC, 'owc-rejections.js', { type: 'global' }));
        tracker.dispose();
    }

    /** Runs an async capability; its envelope is settled back into the guest on a later macrotask. */
    private startOperation(op: string, argsJson: string, opId: number): void {
        if (this.syncMode) {
            this.startOperationSync(op, argsJson, opId);
            return;
        }
        this.holdRef(1);
        invokeAsync(op, argsJson, this.capabilityContext, (envelope: CapabilityEnvelope) => {
            this.settleOperation(opId, envelope);
        });
    }

    /**
     * Synchronous run: a capability that answers now settles on the next pump step. One that returns a promise has
     * started its work and cannot be awaited here, so it blocks the run.
     */
    private startOperationSync(op: string, argsJson: string, opId: number): void {
        this.holdRef(1);
        const envelope = invokeNow(op, argsJson, this.capabilityContext);
        if (envelope === undefined) {
            this.syncBlockedBy = op;
            return;
        }
        this.syncSettles.push({ opId, envelope });
    }

    /**
     * Runs this process to completion inside the capability call that spawned it (child_process.spawnSync). The guest
     * boots and its entry starts here; the pump then steps guest jobs, due timers and synchronous host operations
     * until nothing refs the process, the deadline passes (the process is killed) or only asynchronous host work is
     * left (blocked names it). Output reaches the caller's MESSAGE listener as the guest writes it.
     */
    runToCompletionSync(deadline: number, killSignal: string): { status: number | null; signal: string | null; timedOut: boolean; blocked?: string } {
        this.syncMode = true;
        enterSyncRun();
        const result: { status: number | null; signal: string | null; timedOut: boolean; blocked?: string } = { status: 1, signal: null, timedOut: false };
        try {
            // a line of node's own flags answers itself here too, as it does in an asynchronous run
            if (this.flagAnswer !== undefined) {
                result.status = this.answerFlags(this.bootModule);
                return result;
            }
            const QuickJS = this.bootModule;
            if (QuickJS === undefined) throw new Error('no QuickJS module is loaded');
            if (this.stdinScript) {
                this.bootWith(QuickJS);
                this.installRunOptions();
                this.holdRef(1);
                this.startStdinScript();
            } else {
                this.startEntry(this.bootWith(QuickJS));
                this.installRunOptions();
            }
            const blocked = this.pumpSync(deadline);
            if (blocked !== undefined) {
                result.blocked = blocked;
            } else if (this.syncTimedOut) {
                result.timedOut = true;
                result.status = null;
                result.signal = killSignal;
            } else {
                if (this.fatalError !== undefined) throw this.fatalError;
                result.status = this.finishProcess();
            }
        } catch (error) {
            result.status = this.handleFatal(error);
        } finally {
            /* A run the spawn's own `timeout` stopped is reported the way Node reports it: no status,
               the signal the caller named, and ETIMEDOUT. The deadline reaches this point only when it
               interrupted the guest, so a run that ended on its own keeps the status it chose. */
            if (this.killDeadlineFired) {
                result.timedOut = true;
                result.status = null;
                result.signal = this.killSignalName;
            }
            this.services.network.releaseOwner(this.pid);
            this.disposeGuest();
            leaveSyncRun();
        }
        return result;
    }

    /**
     * The synchronous event loop, one step at a time. Returns undefined when nothing refs the process any more, the
     * process exited, or the deadline passed (syncTimedOut is set); otherwise the reason it cannot make progress.
     */
    private pumpSync(deadline: number): string | undefined {
        for (;;) {
            if (this.exitRequested !== undefined || this.fatalError !== undefined || this.stopped) return undefined;
            const task = this.syncTasks.shift();
            if (task !== undefined) {
                task();
                continue;
            }
            const settle = this.syncSettles.shift();
            if (settle !== undefined) {
                this.settleOperation(settle.opId, settle.envelope);
                continue;
            }
            if (this.refs === 0) return undefined;
            const now = performance.now();
            if (now >= deadline) {
                this.syncTimedOut = true;
                return undefined;
            }
            let nextId = -1;
            let nextAt = Infinity;
            for (const [id, at] of this.syncTimers) {
                if (at < nextAt) {
                    nextAt = at;
                    nextId = id;
                }
            }
            if (nextId >= 0 && nextAt <= now) {
                this.syncTimers.delete(nextId);
                this.onTimerFired(nextId);
                continue;
            }
            if (nextId >= 0) {
                sleepMs(Math.min(nextAt, deadline) - now);
                continue;
            }
            return this.syncBlockedBy ?? 'a pending host operation';
        }
    }

    private settleOperation(opId: number, envelope: CapabilityEnvelope): void {
        this.holdRef(-1);
        if (this.stopped || this.exitRequested !== undefined || this.context === undefined) return;
        this.guestOperation('settle', () => [
            this.context!.newNumber(opId),
            this.context!.newString(JSON.stringify(envelope))
        ]);
    }

    /** The file a synchronous require() is loading as a module, which is the one the ES module
     *  loader is asked about with require's own rule: a name whose extension the loader does not
     *  know is detected for it, the way require's fallback to the `.js` handler detects, while an
     *  `import` reaching the same name is ERR_UNKNOWN_FILE_EXTENSION, which detects nothing. */
    private requireFile: string | undefined;

    /**
     * require() of an ES module: evaluates it as a module whose namespace is recorded under
     * `token`. Returns '' or a JSON record of the failure, which the guest rebuilds as the error
     * Node itself throws: a graph with top-level await is still pending the moment its evaluation
     * starts, and a module that does not parse or that throws reports its own error -- a SyntaxError
     * stays a SyntaxError -- rather than a blanket ERR_REQUIRE_ESM.
     */
    private loadEsmSync(file: string, token: number): string {
        const context = this.context!;
        /* Percent-escaped, because this is an ES module specifier and the ESM loader decodes one:
           '?' and '#' in the file's own name would otherwise read as a query or a fragment. */
        const specifier = JSON.stringify(escapePathChars(file));
        const source = `import * as __owc_ns from ${specifier};\n` +
            `globalThis.__owc_esm_registry = globalThis.__owc_esm_registry || Object.create(null);\n` +
            `globalThis.__owc_esm_registry[${token}] = __owc_ns;\n`;
        this.requireFile = file;
        const result = context.evalCode(source, `${file}?owc-require`, { type: 'module' });
        this.requireFile = undefined;
        // the engine rebuilds a loader error as a plain Error and drops what was on it, so the code
        // of a failure inside the graph travels through the guest: read it back for the record
        const published = this.takeImportFailureCode();
        if (result.error) {
            const failure = this.requireFailureOf(result.error, published);
            result.error.dispose();
            return failure;
        }
        const promise = result.value;
        let pending = false;
        let failure: string | undefined;
        try {
            const state = context.getPromiseState(promise);
            // A graph with top-level await is still pending the moment its evaluation starts: a
            // synchronous require() cannot load one, and Node says so with ERR_REQUIRE_ASYNC_MODULE.
            if (state.type === 'pending') {
                pending = true;
            } else if (state.type === 'rejected') {
                failure = this.requireFailureOf(state.error, this.takeImportFailureCode());
                state.error.dispose();
            }
            // the fulfilled value is the promise's own; disposing it here frees what the guest reads
        } catch {
            // not a promise at all: a graph with no top-level await finished evaluating at once
        }
        promise.dispose();
        if (failure !== undefined) return failure;
        if (pending) {
            return JSON.stringify({ name: 'Error', code: 'ERR_REQUIRE_ASYNC_MODULE', message: REQUIRE_ASYNC_MESSAGE });
        }
        this.drainJobs();
        return '';
    }

    /**
     * The failure record for a require() of an ES module: the error's own name, message and code,
     * with the code the failing import published when the error itself carries none.
     */
    private requireFailureOf(error: QuickJSHandle, publishedCode = ''): string {
        const context = this.context!;
        /* A module that threw a value that is not an Error -- `throw 'plain string'`, `throw null`,
           `throw undefined` -- threw that value, and Node hands the caller that value and not an
           Error built out of nothing. The engine has already rebuilt an object it threw as a plain
           Error, so only a primitive can be carried as itself: its kind, and the text it is. */
        const kind = context.typeof(error);
        if (kind !== 'object' && kind !== 'function') {
            const description = (): string => {
                const handle = context.getProp(error, 'description');
                try {
                    return context.typeof(handle) === 'string' ? context.getString(handle) : '';
                } finally {
                    handle.dispose();
                }
            };
            const record: { thrown: { kind: string; text?: string } } = { thrown: { kind } };
            if (kind === 'string') record.thrown.text = context.getString(error);
            else if (kind === 'number' || kind === 'boolean') record.thrown.text = String(context.dump(error));
            else if (kind === 'symbol') record.thrown.text = description();
            return JSON.stringify(record);
        }
        /* null reaches the loader as an object the engine has no property to read from, which is how
           it is told from an Error: node hands a caller the null the module threw. A value dump
           cannot carry -- one holding a getter that throws -- keeps the error path it had. */
        let dumped: unknown;
        try {
            dumped = context.dump(error);
        } catch {
            dumped = undefined;
        }
        if (dumped === null) return JSON.stringify({ thrown: { kind: 'null' } });
        /* An object the module threw that carries neither a message nor a name is not an Error at
           all -- `throw { a: 1 }` -- and node hands the caller that object as it stands. Anything
           larger than a record can carry, or a value JSON cannot write, keeps the error it had. */
        const asRecord = dumped as Record<string, unknown> | undefined;
        if (typeof asRecord === 'object' && asRecord !== null
            && !('message' in asRecord) && !('name' in asRecord)) {
            try {
                const json = JSON.stringify(dumped);
                if (typeof json === 'string' && json.length <= 8192) {
                    return JSON.stringify({ thrown: { kind: 'object', json } });
                }
            } catch {
                // not a value JSON can write: the error path it had
            }
        }
        let name = '';
        let message = '';
        let code = '';
        for (const prop of ['name', 'message', 'code']) {
            const handle = context.getProp(error, prop);
            try {
                if (context.typeof(handle) !== 'string') continue;
                const value = context.getString(handle);
                if (prop === 'name') name = value;
                else if (prop === 'message') message = value;
                else code = value;
            } finally {
                handle.dispose();
            }
        }
        /* An Error of a class this container has no constructor for -- a subclass the module itself
           declared -- is rebuilt by name, so the record carries the name of the class as well as the
           name on the error: node hands a caller an object whose constructor is `My` and whose
           `name` is `MyErr`. */
        let ctorName = '';
        const ctor = context.getProp(error, 'constructor');
        try {
            if (context.typeof(ctor) === 'function') {
                const label = context.getProp(ctor, 'name');
                try {
                    if (context.typeof(label) === 'string') ctorName = context.getString(label);
                } finally {
                    label.dispose();
                }
            }
        } finally {
            ctor.dispose();
        }
        return JSON.stringify({
            name: name === '' ? 'Error' : name,
            message,
            code: code === '' ? publishedCode : code,
            ctorName: ctorName === '' ? undefined : ctorName,
        });
    }

    /** The code the last failed import published on the guest, cleared as it is read. */
    private takeImportFailureCode(): string {
        const context = this.context!;
        try {
            const handle = context.getProp(context.global, '__owc_import_failure');
            try {
                return context.typeof(handle) === 'string' ? context.getString(handle) : '';
            } finally {
                handle.dispose();
                const cleared = context.undefined;
                context.setProp(context.global, '__owc_import_failure', cleared);
                cleared.dispose();
            }
        } catch {
            return '';
        }
    }

    /**
     * The modules `-r` / `--require` names, in the order the line named them.
     *
     * They are read out of `process.execArgv`, which holds each option in the words node was given
     * it: `--require=./pre.js` in one word, `--require ./pre.js` in two. The modules `NODE_OPTIONS`
     * named stand in front of them, the way node puts the variable's options in front of the line's.
     */
    private preloadSpecs(): string[] {
        const specs = [...this.optionPreloads];
        for (let i = 0; i < this.execArgv.length; i++) {
            const arg = this.execArgv[i];
            const eq = arg.indexOf('=');
            const name = eq < 0 ? arg : arg.slice(0, eq);
            if (name !== '-r' && name !== '--require') continue;
            if (eq >= 0) { specs.push(arg.slice(eq + 1)); continue; }
            const next = this.execArgv[i + 1];
            if (next === undefined) continue;
            specs.push(next);
            i++;
        }
        return specs;
    }

    /**
     * Loads the modules `-r` / `--require` named, before the entry runs and before the REPL opens,
     * as node loads them: a module the line names is required from the directory the process is in,
     * and one that resolves to no file fails the run before anything else is read.
     */
    private runPreloads(): void {
        const specs = this.preloadSpecs();
        if (specs.length === 0) return;
        const context = this.context!;
        for (const spec of specs) {
            const file = this.resolver.resolve(spec, this.currentCwd, 'require');
            /* Node names the stack of a preload that is not there 'internal/preload', and the
               module it could not find is the name the line wrote, not a path it resolved. A name
               with no path in front of it is one of those wherever the working directory holds a
               file by it: `-r` is resolved from the preload module, not from the program's own. */
            if (file === undefined) throw new GuestFailure(preloadNotFoundText(spec), true);
            const id = context.newString(file);
            let loaded: QuickJSHandle | undefined;
            try {
                loaded = this.callApi('exportsOf', [id, context.false]);
            } finally {
                id.dispose();
                loaded?.dispose();
            }
        }
    }

    private startEntry(entryPath: string | undefined): void | Promise<void> {
        this.runPreloads();
        let started: void | Promise<void>;
        if (this.evalSource !== undefined) {
            /* `-i` beside a source is the one line node answers with both: it opens the session
               first -- banner and prompt -- and what the source writes comes behind them, which is
               the order `node -i -e <source>` prints them in. */
            if (this.interactive) {
                this.startRepl();
                this.drainJobs();
            }
            if (this.evalModule) {
                this.runEsmEval(this.evalSource);
                started = this.drainJobs();
            } else {
                const source = this.context!.newString(this.evalSource);
                started = this.guestCall('runEval', [source]);
            }
        } else if (this.repl) {
            this.startRepl();
            started = this.drainJobs();
        } else if (entryPath !== undefined && this.resolver.isESM(entryPath)) {
            /* The failure of the entry's own body is the guest's to hand out, so what comes back is
               the promise of a run that suspended inside an 'uncaughtException' listener -- one the
               listener's own host work left unwound -- and the jobs behind it are the caller's to
               drain only when nothing suspended. */
            const running = this.runEsmEntry(entryPath);
            started = running instanceof Promise ? running : this.drainJobs();
        } else {
            const file = this.context!.newString(entryPath!);
            started = this.guestCall('runMain', [file]);
        }
        return started;
    }

    /**
     * A capability the guest called synchronously.
     *
     * One whose handler has host work of its own to wait for -- `npm install` reaching the registry
     * -- answers with a promise, and the guest suspends on it rather than refusing: the wasm stack
     * unwinds, the host finishes the work, and the guest resumes inside the statement that called.
     * Inside a synchronous child's own run that is impossible: the child's wasm call sits inside the
     * parent's, one unwind cannot cover both, and the parent's call would have to answer before the
     * child's promise could settle. There the promise stays the refusal it has always been.
     */
    private invokeCapability(op: string, argsJson: string): MaybeAsync<CapabilityEnvelope> {
        return syncRunActive()
            ? invokeSync(op, argsJson, this.capabilityContext)
            : invokeSyncMaybe(op, argsJson, this.capabilityContext);
    }

    /**
     * Sets the entry running on the guest's own gate: a script whose first statement suspends is no
     * different from one that suspends later, and the process's own steps wait behind it either way.
     */
    private startEntryGated(entryPath: string | undefined): void {
        this.guestStep(() => this.startEntry(entryPath));
    }

    /**
     * True when this run is a watch-mode one: `--watch` was given, and what it watches over is an
     * entry that can be run again -- not a program read from the input, not a session, and not a
     * script out of a package.json.
     */
    private watching(): boolean {
        return this.watch && !this.stdinScript && !this.repl && this.runScript === undefined;
    }

    /** The command watch mode names in what it writes: the script and its arguments, as written. */
    private watchCommand(): string {
        return `'${[this.executablePath, ...this.args].join(' ')}'`;
    }

    /** What watch mode writes once the entry has left: it waits for a file to change, and says so. */
    private watchSettledText(code: number): string {
        const word = code === 0 ? 'Completed' : 'Failed';
        return `${word} running ${this.watchCommand()}. Waiting for file changes before restarting...\n`;
    }

    /** What watch mode writes when it runs the entry again. */
    private watchRestartText(): string {
        return `Restarting ${this.watchCommand()}\n`;
    }

    /**
     * A path `--watch-path` named, as the path it stands for: node resolves one against the directory
     * the process is in before it watches it, and it is the resolved path its report names.
     */
    private resolveWatchPath(spec: string): string {
        return spec.startsWith('/')
            ? normalizeAbsolute(spec)
            : normalizeAbsolute(joinPaths(this.currentCwd, spec));
    }

    private watchPathsFailure(): string | undefined {
        if (!this.watching()) return undefined;
        for (const spec of this.watchPaths) {
            const at = this.resolveWatchPath(spec);
            const stat = this.fileSystem.statPath(at);
            if (stat === undefined) return watchPathMissingText(at);
        }
        return undefined;
    }

    /**
     * One run of the entry, as a run of its own: what it writes it writes, and what it leaves with
     * is what the failure behind it wrote -- the same path a run without watch mode takes, fatal
     * errors and all, because what node runs in watch mode is a whole child process, which fails in
     * the child and is reported over there.
     */
    private async runOnce(entryPath: string | undefined): Promise<number> {
        try {
            this.startEntryGated(entryPath);
            await this.runEventLoop();
            return this.finishProcess();
        } catch (error) {
            return this.handleFatal(error);
        }
    }

    /**
     * Watch mode: the entry has left, and this process stays where node's would -- waiting for a file
     * to change, then running the entry again, and again, until something ends it.
     */
    private async runWatched(entryPath: string | undefined, atStart: Map<string, string>): Promise<number> {
        let code = 0;
        let snapshot = atStart;
        for (;;) {
            await this.waitForWatchChange(snapshot);
            if (this.stopped) return code;
            this.emitOutput(this.watchRestartText());
            /* What the run that just left asked for on its way out -- a `process.exit`, a status of
               its own -- is that run's and not this one's: the entry starts again as it started
               before, which is what a new process on the host is. */
            this.exitRequested = undefined;
            this.fatalError = undefined;
            snapshot = this.watchSnapshot();
            code = await this.runOnce(entryPath);
            this.emitOutput(this.watchSettledText(code));
        }
    }

    /** Waits until something under the paths watch mode watches is not as it was. */
    private waitForWatchChange(snapshot: Map<string, string>): Promise<void> {
        return new Promise((resolve) => {
            const stop = (): void => {
                if (this.watchPoll !== undefined) clearInterval(this.watchPoll);
                this.watchPoll = undefined;
                resolve();
            };
            this.watchPoll = setInterval(() => {
                if (this.stopped || this.watchChanged(snapshot)) stop();
            }, WATCH_POLL_MS);
        });
    }

    /** Whether the tree reads differently from `snapshot`: a file added, gone, or written again. */
    private watchChanged(snapshot: Map<string, string>): boolean {
        const now = this.watchSnapshot();
        if (now.size !== snapshot.size) return true;
        for (const [at, mark] of now) {
            if (snapshot.get(at) !== mark) return true;
        }
        return false;
    }

    /**
     * What the paths watch mode watches read as: each file under them with its size and the time it
     * was last written. `--watch` with no `--watch-path` watches the tree the entry stands in, which
     * is what node's own watcher does once it has been told which modules the run loaded.
     */
    private watchSnapshot(): Map<string, string> {
        const seen = new Map<string, string>();
        const roots = this.watchPaths.length > 0
            ? this.watchPaths.map((spec) => this.resolveWatchPath(spec))
            : [this.currentCwd];
        for (const root of roots) this.watchWalk(root, seen);
        return seen;
    }

    /** One path of a watch, whatever stands at it: a file by itself, a directory with all under it. */
    private watchWalk(path: string, into: Map<string, string>): void {
        if (into.size >= WATCH_FILE_LIMIT) return;
        let stat: PathStat | undefined;
        try {
            stat = this.fileSystem.statPath(path);
        } catch {
            return;
        }
        if (stat === undefined) return;
        if (stat.type === 'file') {
            into.set(path, `${stat.size}:${stat.mtimeMs}`);
            return;
        }
        const name = path.split('/').pop() ?? '';
        if (WATCH_SKIP_DIRECTORIES.has(name)) return;
        let names: string[] | undefined;
        try {
            names = this.fileSystem.readdirNames(path);
        } catch {
            return;
        }
        if (names === undefined) return;
        for (const entry of names) {
            this.watchWalk(path === '/' ? `/${entry}` : `${path}/${entry}`, into);
        }
    }

    /**
     * `node` with no file: a REPL on the guest's own stdin and stdout. The session holds a ref, so
     * the event loop waits for it instead of ending the process at once; closing the REPL is what
     * ends the process, with the status the REPL left.
     */
    private startRepl(): void {
        this.holdRef(1);
        /* A REPL driven by a pipe is not a terminal one, and host node says so too: `node -i` with
           a program on its input prints no echo of what it read, because nothing typed it. Only a
           session with a terminal behind it writes back what arrives. */
        const terminal = this.parentHasTerminal();
        this.callApi('startRepl', [terminal ? this.context!.true : this.context!.false]).dispose();
    }

    /**
     * A `-e`/`-p` source node reads as an ES module, run the way it runs a module file: the engine
     * compiles it as one, so it has `import.meta` and no `require`, `module` or `__dirname`.
     *
     * Node names such a source `<cwd>/[eval1]` -- `[eval1]`, `[eval2]` and so on for each module it
     * evaluates on the line -- and `import.meta.url` is that name as a file URL.
     */
    private runEsmEval(source: string): void {
        const file = `${this.currentCwd}/[eval1]`;
        const compiled = this.esmSource(source, file, true);
        const result = this.context!.evalCode(compiled, file, { type: 'module' });
        if (result.error) throw this.guestFailure(result.error);
        const promise = result.value;
        try {
            this.drainJobs();
            const state = this.context!.getPromiseState(promise);
            if (state.type === 'rejected') throw this.guestFailure(state.error);
            /* The same handle runEsmEntry frees, and for the same reason: a fulfilled state the
               host still holds keeps the evaluated module's objects on the runtime's list. */
            if (state.type === 'fulfilled' && state.notAPromise !== true && state.value.alive) state.value.dispose();
        } catch (error) {
            if (error instanceof GuestFailure) throw error;
        } finally {
            promise.dispose();
        }
    }

    private runEsmEntry(entryPath: string): void | Promise<void> {
        const context = this.context!;
        const raw = this.fileSystem.readFile(entryPath) ?? '';
        const source = this.esmSource(raw, entryPath, true);
        /* The whole graph the entry imports is resolved and evaluated inside this one call, so a
           module loaded during it is one the entry point ran -- which is what puts
           asyncRunEntryPointWithESMLoader behind the frames of a trace out of it, and behind no
           module a later dynamic import loads. */
        this.esmEntryLoading = true;
        let result;
        try {
            result = context.evalCode(source, entryPath, { type: 'module' });
        } finally {
            this.esmEntryLoading = false;
        }
        if (result.error) {
            /* A module the engine cannot compile is reported the way node reports one -- the file,
               the line, a caret -- and not as a bare stack: see esmSyntaxFailureText. */
            const report = this.esmSyntaxFailureText(result.error, raw, entryPath);
            if (report !== undefined) {
                result.error.dispose();
                throw new GuestFailure(report, true);
            }
            /* A failure of the graph the entry imports -- a specifier that resolves to nothing, a
               module no loader can read -- is one host node 24.15 reports itself: an
               'uncaughtException' listener registered before it is never given it, measured on
               host node 24.15 with the listener registered by a module the entry imports first.
               What is left is the failure of the entry's own body, which takes the route a
               CommonJS entry's failure takes: see esmEntryFailure. */
            if (!this.esmLoadFailure(result.error)) return this.esmEntryFailure(result.error);
            throw this.guestFailure(result.error);
        }
        const promise = result.value;
        /* The drain can end the process -- an unhandled rejection, a fatal error -- and it throws
           when it does. The module's evaluation promise is a handle the host owns, and one it still
           holds when the runtime is freed keeps its object live, which is what QuickJS asserts on
           at teardown (`list_empty(&rt->gc_obj_list)`): it is freed on the way out either way.
           The state's own value is a second handle the host owns, and the one that keeps an entry
           with a top-level await live: an exported object the module's namespace reads through is
           what the fulfilled value holds, so it is freed here too. */
        try {
            this.drainJobs();
            const state = context.getPromiseState(promise);
            /* A rejected evaluation is the module's own body having failed, and it is handed to the
               guest the way a CommonJS entry's failure is: see esmEntryFailure. */
            if (state.type === 'rejected') return this.esmEntryFailure(state.error);
            if (state.type === 'fulfilled' && state.notAPromise !== true && state.value.alive) state.value.dispose();
        } catch (error) {
            if (error instanceof GuestFailure) throw error;
        } finally {
            promise.dispose();
        }
    }

    /**
     * The failure of an ES module entry's own body, on the route the failure of a CommonJS entry
     * takes: the guest's 'uncaughtException' listener is given the error and the run goes on, and
     * with no listener the guest throws it back, which is what leaves this call as the report the
     * host writes over it. Raised here -- at the host level, as a GuestFailure the guest never saw
     * -- no listener was ever given it and every such run ended in that report, where host node
     * 24.15 hands a top-level throw of an ES module entry to a listener that was registered before
     * it and leaves the run to the handler.
     */
    private esmEntryFailure(errorHandle: QuickJSHandle): void | Promise<void> {
        /* The handle is the host's, and it is freed here on every way out of the call: one the host
           still holds when the runtime is freed keeps the error alive on the engine's list, which
           is what QuickJS asserts on at teardown (`list_empty(&rt->gc_obj_list)`). The call hands
           it to the guest, which throws it back when no listener took it, and the error the host
           reads out of that throw is a second handle to the same error and not this one. */
        let sent: MaybeAsync<QuickJSHandle>;
        try {
            sent = this.callApiMaybe('esmEntryFailure', [errorHandle]);
        } catch (error) {
            errorHandle.dispose();
            throw error;
        }
        if (sent instanceof Promise) {
            return sent.then((value) => {
                value.dispose();
                errorHandle.dispose();
                return this.drainJobs();
            }, (error) => {
                errorHandle.dispose();
                throw error;
            });
        }
        sent.dispose();
        errorHandle.dispose();
        return this.drainJobs();
    }

    /**
     * Whether the error is one of the graph's own and not of the entry's body: the code node's ES
     * module loader puts on a failure to resolve, read or link a module before any of it ran. Such
     * a failure never reaches an 'uncaughtException' listener -- host node 24.15 writes its report
     * and ends the run -- so it is not one the guest's uncaught route is given.
     */
    private esmLoadFailure(error: QuickJSHandle): boolean {
        const context = this.context!;
        try {
            const handle = context.getProp(error, 'code');
            const code = context.typeof(handle) === 'string' ? context.getString(handle) : '';
            handle.dispose();
            return ESM_LOAD_FAILURE_CODES.has(code);
        } catch {
            /* A thrown value that is not an object has no code to read, and it is not one of the
               loader's: what the body threw is the body's. */
            return false;
        }
    }

    /**
     * A SyntaxError the engine raised compiling the entry, as node writes it; undefined for any
     * other error, and for one the engine gave no line for, which is left to the stack it carries.
     * The words are the engine's, not V8's: `variable name expected` where node says
     * `Unexpected token ';'`. Only the shape of the report is node's.
     */
    private esmSyntaxFailureText(error: QuickJSHandle, source: string, file: string): string | undefined {
        const context = this.context!;
        const text = (prop: string): string => {
            const handle = context.getProp(error, prop);
            const value = context.typeof(handle) === 'string' ? context.getString(handle) : '';
            handle.dispose();
            return value;
        };
        const number = (prop: string): number => {
            const handle = context.getProp(error, prop);
            const value = context.typeof(handle) === 'number' ? context.getNumber(handle) : 0;
            handle.dispose();
            return value;
        };
        if (text('name') !== 'SyntaxError') return undefined;
        const line = number('lineNumber');
        if (line === 0) return undefined;
        const column = number('columnNumber') || 1;
        const message = text('message');
        /* The graph the entry imports is compiled inside the entry's own call, so the file the
           engine failed on is not always the entry: a dependency that will not parse fails the
           compilation of the module that imports it, and the line and column it reports are the
           dependency's. The error's own stack is what names that file -- it is the one frame a
           failure to compile has -- so the report is written over that file's source, and over
           that file's frames, which are a linked dependency's and not a load the run started. */
        const failed = syntaxFailureFile(text('stack'), file, (at) => this.fileSystem.readFile(at));
        const failedSource = failed === file ? source : this.fileSystem.readFile(failed) ?? source;
        return esmCompileFailureText(
            failedSource, failed, line, column, message, failed === file,
            unterminatedStringSpan(failedSource, line, column, message)
        );
    }

    private finishProcess(): number {
        /* The handlers are handed the status as it was written -- the whole integer, not the eight
           bits that leave -- and what the process leaves with is read again behind them, because a
           handler may have written one of its own. */
        this.emitExitHandlers(this.readExitEventCode());
        return this.readFinalExitCode();
    }

    /**
     * What the guest recorded of the exit path, read and cleared: a handler that threw, or a status
     * that would not validate. Empty when neither happened.
     */
    private readExitReport(): string {
        if (this.context === undefined || this.api === undefined) return '';
        try {
            const value = this.callApi('exitReport', []);
            const text = this.context.typeof(value) === 'string' ? this.context.getString(value) : '';
            value.dispose();
            return text;
        } catch {
            return '';
        }
    }

    /** The note the guest left, as the report node would write, or undefined for none. */
    private exitReport(): string | undefined {
        const note = this.readExitReport();
        if (note === '') return undefined;
        let parsed: Record<string, unknown>;
        try {
            parsed = JSON.parse(note) as Record<string, unknown>;
        } catch {
            return undefined;
        }
        const sourceOf = (at: string): string | undefined => this.fileSystem.readFile(at);
        if (typeof parsed.header === 'string') {
            return exitHandlerFailureText({
                header: parsed.header,
                site: String(parsed.site ?? ''),
                listeners: Number(parsed.listeners ?? 0),
                viaExit: parsed.viaExit === true,
                exitSite: String(parsed.exitSite ?? '')
            }, sourceOf);
        }
        if (typeof parsed.code === 'string' && parsed.code !== '') {
            return exitCodeFailureText({
                name: String(parsed.name ?? 'Error'),
                code: parsed.code,
                message: String(parsed.message ?? ''),
                viaExit: parsed.viaExit === true,
                site: String(parsed.site ?? '')
            }, sourceOf);
        }
        return undefined;
    }

    /** The `exit` handlers, then the report of what one of them did, if it did anything. */
    private emitExitHandlers(code: number): void {
        this.safeEmitExit(code);
        const reported = this.exitReport();
        if (reported === undefined) return;
        /* The report is the host's own account of a failure, not something the guest wrote, so it
           goes out whether or not the guest is still allowed to: node writes it either way. */
        this.emit(ProcessEvent.MESSAGE, { stderr: reported + '\n' });
    }

    private handleFatal(error: unknown): number {
        /* A status that would not validate is reported the way node reports it, over its own
           internals, rather than as a bare stack of this container's. */
        const statusFailure = this.exitReport();
        /* Written here and not with the rest: a process that was already leaving when the report was
           made -- an 'exit' handler that threw on the way out of `process.exit` -- returns its status
           below without reaching the write that follows, and node writes the report either way. */
        if (statusFailure !== undefined) this.emit(ProcessEvent.MESSAGE, { stderr: statusFailure + '\n' });
        if (this.exitRequested !== undefined) {
            const code = exitStatus(this.exitRequested);
            this.emitExitHandlers(code);
            return code;
        }
        if (this.stopped) return -1;
        /*
         * Only the message is written, never the stack. A fatal error raised here was raised by the
         * host, not by the guest: its frames name the host files this bundle was built from
         * (`.../packages/core/dist/index.js:66431`), which no differential against host Node can
         * ever match and which tell a guest where the machine it runs on keeps its repository. What
         * node puts on such a line is the error's name and its message, so that is what goes out;
         * a guest's own failure is a `GuestFailure`, whose message already holds the guest's stack.
         */
        const message = error instanceof GuestFailure
            ? error.message
            : error instanceof Error ? `${error.name}: ${error.message}` : String(error);
        /* A `-e`/`-p` failure is reported the way node reports one -- the source it was given, a
           caret, the error -- instead of as a bare QuickJS stack naming the container's own frames.
           A failure of the run's own setup -- a preload that is not there -- is already the whole
           of what node writes, and is not a failure of the source at all. */
        const whole = error instanceof GuestFailure && error.whole;
        /* A script file that died is reported the way node reports one -- the file and the line, the
           source line, a caret, the error, its frames and the version trailer -- and not as a bare
           stack with none of them. A failure of the run's own setup is already the whole of what
           node writes, and a failure whose top frame names no line this process can read is left as
           it was rather than shown under a line it did not come from. */
        const sourceOf = (at: string): string | undefined => this.fileSystem.readFile(at);
        const reported = statusFailure ?? (this.evalScript === undefined || whole
            ? (whole ? message : scriptFailureText(message, sourceOf) ?? message)
            : evalFailureText(message, this.evalScript, {
                ...(this.stackTraceLimit === undefined ? {} : { stackTraceLimit: this.stackTraceLimit }),
                ...(error instanceof GuestFailure && error.thrown !== undefined ? { thrown: error.thrown } : {})
            }));
        if (statusFailure === undefined) this.emitGuestOutput({ stderr: reported + '\n' });
        /*
         * The process is dying, and node runs what `process.on('exit')` registered on the way out
         * even when it dies like this: an uncaught throw and an unhandled rejection both reach
         * their exit handlers with status 1 after the error has been written. Nothing of the
         * guest's own follows an exit handler -- the loop is not resumed -- but a handler that
         * writes, which is what the observable difference is, still writes here.
         */
        this.emitExitHandlers(1);
        /* An exit listener may have asked for a status of its own -- `process.exit(7)` inside one,
           which node honours -- and it is that one the process leaves with; otherwise the status of
           a process that died like this is 1, whatever the exit handlers wrote. */
        return this.exitRequested !== undefined ? exitStatus(this.exitRequested) : 1;
    }

    /** Runs until no ref is held, process.exit runs, a fatal error occurs, or the process is stopped.
     *  A suspended guest holds the loop on its own: it is inside a statement that has not finished,
     *  and disposing the runtime under it would free the stack the rewind still needs. */
    private async runEventLoop(): Promise<void> {
        while (this.exitRequested === undefined && this.fatalError === undefined && !this.stopped
               && (this.refs > 0 || this.guestSuspended)) {
            await new Promise<void>((resolve) => {
                this.idleWaiter = resolve;
            });
        }
        if (this.fatalError !== undefined) throw this.fatalError;
    }

    /** Host timers only schedule; guest timers hold refs themselves while armed and ref'd. */
    private armTimer(id: number, ms: number): void {
        if (this.syncMode) {
            this.syncTimers.set(id, performance.now() + Math.max(0, ms));
            return;
        }
        const existing = this.timers.get(id);
        if (existing !== undefined) clearTimeout(existing);
        this.timers.set(id, setTimeout(() => this.onTimerFired(id), ms));
    }

    private disarmTimer(id: number): void {
        this.syncTimers.delete(id);
        const existing = this.timers.get(id);
        if (existing !== undefined) clearTimeout(existing);
        this.timers.delete(id);
    }

    private onTimerFired(id: number): void {
        this.timers.delete(id);
        if (this.stopped || this.exitRequested !== undefined) {
            this.wakeIfIdle();
            return;
        }
        // a timer of a synchronous child fires on the pump's own step, where nothing can suspend
        if (this.syncMode) {
            const idArg = this.context!.newNumber(id);
            try {
                this.callApi('fire', [idArg]).dispose();
            } finally {
                idArg.dispose();
            }
            this.drainJobs();
            return;
        }
        this.guestOperation('fire', () => [this.context!.newNumber(id)]);
    }

    private wakeIfIdle(): void {
        // a suspended guest is not idle: it is inside a statement that has not finished yet
        if (this.guestSuspended) return;
        const done = this.refs === 0 || this.exitRequested !== undefined || this.fatalError !== undefined || this.stopped;
        if (!done) return;
        const waiter = this.idleWaiter;
        this.idleWaiter = undefined;
        waiter?.();
    }

    /**
     * Runs one step that touches the guest. A step can suspend it -- a synchronous capability with
     * host work of its own -- and while it does, every later step queues behind it: the module
     * cannot be called again until the guest is rewound.
     */
    private guestStep(step: () => void | Promise<void>): void {
        if (this.guestSuspended) {
            this.guestWaiting.push(step);
            return;
        }
        let outcome: void | Promise<void>;
        try {
            outcome = step();
        } catch (error) {
            this.fatalError = error;
            this.wakeIfIdle();
            return;
        }
        if (!(outcome instanceof Promise)) {
            this.wakeIfIdle();
            return;
        }
        this.guestSuspended = true;
        outcome.then(
            () => this.resumeGuest(),
            (error) => {
                this.fatalError = error;
                this.resumeGuest();
            }
        );
    }

    /** The suspended step is through: the guest is whole again, and whatever waited on it runs now. */
    private resumeGuest(): void {
        this.guestSuspended = false;
        const next = this.guestWaiting.shift();
        if (next === undefined) {
            this.wakeIfIdle();
            return;
        }
        this.guestStep(next);
    }

    private requestExit(code: number): void {
        // the first process.exit decides the status: a later one cannot change what the process already left with
        if (this.exitRequested !== undefined) return;
        this.exitRequested = code;
        for (const handle of this.timers.values()) {
            clearTimeout(handle);
        }
        this.timers.clear();
        this.wakeIfIdle();
    }

    private emitGuestOutput(message: { stdout?: string; stderr?: string }): void {
        if (this.exitRequested !== undefined || this.stopped) return;
        this.emit(ProcessEvent.MESSAGE, message);
    }

    private safeEmitExit(code: number): void {
        try {
            const arg = this.context!.newNumber(code);
            this.callApi('emitExit', [arg]).dispose();
            arg.dispose();
        } catch {
            // exit listeners that throw must not mask the exit status
        }
    }

    private readFinalExitCode(): number {
        const value = this.callApi('finalExitCode', []);
        const code = this.context!.getNumber(value);
        value.dispose();
        return code;
    }

    /** The status the `exit` handlers are handed: the whole integer, not the eight bits that leave. */
    private readExitEventCode(): number {
        const value = this.callApi('exitEventCode', []);
        const code = this.context!.getNumber(value);
        value.dispose();
        return code;
    }

    /**
     * Runs guest work until nothing is pending: process.nextTick callbacks at each checkpoint, then
     * the promise queue as one batch, as Node orders them. An exception that escaped a callback
     * arrives from the guest as text and ends the process.
     */
    /**
     * The guest's own drain, which may suspend: a promise job that reaches a synchronous capability
     * with host work to do unwinds, and the rest of the drain runs when the guest resumes.
     */
    private drainJobs(): void | Promise<void> {
        return this.drainFrom(false);
    }

    /**
     * One stretch of the drain. `ticked` says the `drainTicks` of this round has already run, so a
     * stretch resumed from a suspension goes on to the jobs it was about to run rather than asking
     * again -- which would never reach them, and would spin forever.
     */
    private drainFrom(ticked: boolean): void | Promise<void> {
        const runtime = this.runtime!;
        for (;;) {
            // process.exit ended the process: nothing of the guest runs after it, exactly as in Node
            if (this.exitRequested !== undefined || this.stopped) return;
            if (!ticked) {
                const pending = this.callApiMaybe('drainTicks', []);
                if (pending instanceof Promise) {
                    return pending.then((handle) => {
                        this.checkDrained(handle);
                        return this.drainFrom(true);
                    });
                }
                this.checkDrained(pending);
            }
            ticked = false;
            if (!runtime.hasPendingJob()) break;
            // the promise queue drains as one batch, as V8 does; ticks queued by those jobs wait for the batch
            const result = executePendingJobsMaybe(this.context!, 10000);
            if (result instanceof Promise) {
                return result.then((settled) => {
                    if (settled.error) throw this.guestFailure(settled.error);
                    return this.drainFrom(false);
                });
            }
            if (result.error) throw this.guestFailure(result.error);
        }
        if (this.exitRequested !== undefined || this.stopped) return;
        // the queue is empty, which is where Node throws a rejection that nothing handled
        const rejection = this.callApiStringMaybe('takeUnhandledRejection');
        if (rejection instanceof Promise) {
            return rejection.then((text) => {
                if (text !== '') throw new GuestFailure(text);
                this.throwUnreadInterruption();
            });
        }
        if (rejection !== '') throw new GuestFailure(rejection);
        this.throwUnreadInterruption();
    }

    /**
     * Ends the run when the runaway guard stopped this guest and nothing has reported it.
     *
     * A loop inside an `async` function is stopped like any other -- the interrupt handler does not
     * care what it interrupts -- but what it leaves behind is the rejection of that function's own
     * promise, and a promise the engine builds is one the rejection tracker never sees: the drain
     * finds no uncaught exception and no unhandled rejection to report, and a program cut short
     * after three seconds of spinning ends as the clean success it never was, with nothing on
     * stderr and a status of 0. The bound that stopped it is this container's own, so it is ended
     * the way a stopped loop anywhere else in the guest is ended: the same `vm` timeout error, and
     * the status of a run that failed. An interruption anything has already accounted for -- the
     * stack the guest's own formatter made, a rejection nothing handled -- is not here to read.
     */
    private throwUnreadInterruption(): void {
        if (takeVmInterruption(this.capabilityContext) !== 'budget') return;
        armVmBudget(this.capabilityContext, 0);
        throw new GuestFailure(interruptedMessage(this.guestBudgetMs, ''));
    }

    /** What `drainTicks` answered: a string is the uncaught exception the guest's own formatter made. */
    private checkDrained(pending: QuickJSHandle): void {
        const uncaught = this.context!.dump(pending);
        pending.dispose();
        if (typeof uncaught === 'string') throw new GuestFailure(uncaught);
    }

    /** The synchronous guest call, for the runs that cannot suspend (boot, and a synchronous child). */
    private callApi(name: string, args: QuickJSHandle[]): QuickJSHandle {
        const context = this.context!;
        const api = this.api!;
        const fn = context.getProp(api, name);
        try {
            const result = context.callFunction(fn, api, args);
            if (result.error) throw this.guestFailure(result.error);
            return result.value;
        } finally {
            fn.dispose();
        }
    }

    /**
     * A guest call that may suspend. The promise only appears when the guest unwound -- a
     * capability answering with host work of its own -- and it settles with the handle the call
     * returns once the guest has resumed inside the statement that made it.
     */
    private callApiMaybe(name: string, args: QuickJSHandle[]): MaybeAsync<QuickJSHandle> {
        const context = this.context!;
        const api = this.api!;
        const fn = context.getProp(api, name);
        let result: MaybeAsync<GuestCallResult>;
        try {
            result = callFunctionMaybe(context, fn, api, args);
        } catch (error) {
            fn.dispose();
            throw error;
        }
        if (!(result instanceof Promise)) {
            fn.dispose();
            if (result.error) throw this.guestFailure(result.error);
            return result.value as QuickJSHandle;
        }
        return result.then(
            (settled) => {
                fn.dispose();
                if (settled.error) throw this.guestFailure(settled.error);
                return settled.value as QuickJSHandle;
            },
            (error) => {
                fn.dispose();
                throw error;
            }
        );
    }

    private callApiString(name: string, args: QuickJSHandle[] = []): string {
        const value = this.callApi(name, args);
        const text = this.context!.getString(value);
        value.dispose();
        return text;
    }

    private callApiStringMaybe(name: string, args: QuickJSHandle[] = []): MaybeAsync<string> {
        const value = this.callApiMaybe(name, args);
        if (!(value instanceof Promise)) {
            const text = this.context!.getString(value);
            value.dispose();
            return text;
        }
        return value.then((handle) => {
            const text = this.context!.getString(handle);
            handle.dispose();
            return text;
        });
    }

    /**
     * One guest call, then the drain of the jobs it queued, with the argument handles held until the
     * call has answered: a call that suspends answers on the rewind, and its handles have to live
     * that long. Returns a promise only when the guest suspended.
     */
    private guestCall(name: string, handles: QuickJSHandle[]): void | Promise<void> {
        const sent = this.callApiMaybe(name, handles);
        const release = () => {
            for (const handle of handles) handle.dispose();
        };
        if (sent instanceof Promise) {
            return sent.then((handle) => {
                handle.dispose();
                release();
                return this.drainJobs();
            }, (error) => {
                release();
                throw error;
            });
        }
        sent.dispose();
        release();
        return this.drainJobs();
    }

    /** One step that touches the guest, run now or queued behind a suspended one: see `guestStep`. */
    private guestOperation(name: string, build: () => QuickJSHandle[]): void {
        if (this.context === undefined) return;
        this.guestStep(() => this.guestCall(name, build()));
    }

    /** Formats a guest exception with the guest's own formatter, then disposes the handle. */
    private guestFailure(errorHandle: QuickJSHandle): GuestFailure {
        const context = this.context!;
        /* A value that is not an Error is reported the way node reports one -- the value, and no
           stack -- so what was thrown is read before the handle goes. */
        const thrown = this.thrownValueOf(errorHandle);
        let message: string;
        try {
            const formatter = context.getProp(this.api!, 'formatUncaught');
            const result = context.callFunction(formatter, this.api!, [errorHandle]);
            formatter.dispose();
            if (result.error) {
                result.error.dispose();
                message = String(context.dump(errorHandle));
            } else {
                message = context.getString(result.value);
                result.value.dispose();
            }
        } catch {
            message = String(context.dump(errorHandle));
        }
        const interruption = takeVmInterruption(this.capabilityContext);
        errorHandle.dispose();
        /* A runaway guest is not a guest bug: report the `vm` timeout error Node reports, over the
           stack the guest's own formatter produced, so a stopped loop reads the way it does on the
           host. A kill leaves the guest's own text: a terminated process reports no error. */
        if (interruption === 'budget') {
            armVmBudget(this.capabilityContext, 0);
            /* It was the spawn's own `timeout` that stopped the guest, not the runaway guard: the
               process ends as a child its caller killed -- no text of its own, no stack, and the
               signal the spawn named -- rather than as a loop that outran its budget. */
            if (this.deadlineOwnsBudget()) {
                this.killDeadlineFired = true;
                this.stopped = true;
                const notify = this.onKillDeadline;
                this.onKillDeadline = undefined;
                notify?.();
                return new GuestFailure('', true);
            }
            return new GuestFailure(interruptedMessage(this.guestBudgetMs, message));
        }
        return new GuestFailure(message, false, thrown);
    }

    /**
     * What the guest threw, for a value that is not an Error; undefined for an Error, and for any
     * handle this cannot ask. Only an Error carries a `stack` in this engine, so that is the mark
     * the two are told apart by -- which is the mark the guest's own formatter uses.
     */
    private thrownValueOf(errorHandle: QuickJSHandle): ThrownValue | undefined {
        const context = this.context;
        if (context === undefined) return undefined;
        try {
            const stack = context.getProp(errorHandle, 'stack');
            const isError = context.typeof(stack) === 'string';
            stack.dispose();
            if (isError) return undefined;
            const kindOf = context.unwrapResult(context.evalCode(
                '(function (v) { return v === null ? "null" : typeof v; })', 'owc-thrown.js', { type: 'global' }
            ));
            try {
                const called = context.callFunction(kindOf, context.undefined, [errorHandle]);
                let kind = 'object';
                if (called.error) called.error.dispose();
                else {
                    kind = context.getString(called.value);
                    called.value.dispose();
                }
                const text = kind === 'string' ? context.getString(errorHandle) : undefined;
                return { kind, ...(text === undefined ? {} : { text }) };
            } finally {
                kindOf.dispose();
            }
        } catch {
            // a handle already gone, or a value the engine will not read: reported as an error's
            return undefined;
        }
    }

    /**
     * Whether the module now being loaded was named by a dynamic import, read from the flag the
     * guest stands for the length of one and cleared here. The answer is false whenever the flag is
     * not there at all -- a load the engine starts while no context is running asks for nothing.
     */
    private takeDynamicLoad(): boolean {
        const context = this.context;
        if (context === null || context === undefined) return false;
        try {
            const flag = context.getProp(context.global, '__owc_dynamic_load');
            let on = false;
            try {
                on = context.typeof(flag) === 'boolean' && context.dump(flag) === true;
            } finally {
                flag.dispose();
            }
            if (on) {
                const cleared = context.false;
                context.setProp(context.global, '__owc_dynamic_load', cleared);
                cleared.dispose();
            }
            return on;
        } catch {
            return false;
        }
    }

    private loadModule(moduleName: string): { value: string } | { error: Error | QuickJSHandle } {
        /* Whether this module is being loaded because a program asked for it by a dynamic import:
           the argument of 'import(spec)' is read before the engine asks for the module it names, so
           the guest has already said so by the time this runs. It is cleared as it is read, so it
           names this one load and not every load after it. */
        const dynamic = this.takeDynamicLoad();
        if (moduleName === '') {
            /* QuickJS loads an empty name only after the normalizer failed, and the error the
               normalizer raised is not the one that surfaces: this one is. It is built in the
               guest for the same reason the normalizer's is, so the code reaches user code. */
            const failure = this.lastResolveError;
            if (failure === undefined) return { error: new Error('Cannot resolve module') };
            const code = failure.code;
            return { error: code === undefined ? failure : this.resolveErrorHandle(failure.message, code) };
        }
        try {
            if (moduleName.startsWith('builtin:')) {
                return { value: this.syntheticModule(moduleName.slice('builtin:'.length), true) };
            }
            if (moduleName.startsWith(ERROR_MODULE_PREFIX)) {
                return { value: errorModuleSource(moduleName) };
            }
            if (moduleName.startsWith(WASM_MODULE_PREFIX)) {
                return this.wasmModule(moduleName.slice(WASM_MODULE_PREFIX.length));
            }
            if (isDataUrl(moduleName)) return this.dataModule(moduleName);
            /* A module name may carry the query and fragment of the specifier that named it, which
               are part of the module's identity but not of the file it is loaded from. */
            const { path: file, suffix } = splitModuleName(moduleName);
            /* A load hook, if the program registered one, is asked before the file is read: see
               hookLoadOf. A url no file stands behind -- one a resolve hook made up -- reaches the
               engine as a module of its own because the hook answered a source for it. */
            if (this.hooksArmed) {
                const hooked = this.hookLoadOf(moduleName, file, suffix, dynamic);
                if (hooked !== undefined) return hooked;
            }
            if (file.endsWith('.json')) {
                return { value: this.jsonModuleSource(this.readRequired(file), file) };
            }
            if (this.resolver.isESM(file, file === this.requireFile)) {
                return { value: this.esmSource(this.readRequired(file), file, false, suffix, dynamic) };
            }
            return { value: this.syntheticModule(file, false) };
        } catch (error) {
            return { error: error as Error };
        }
    }

    /**
     * The ES module source the engine compiles: prepareEsmSource, then the guest's compatibility
     * rewrite (the one the CommonJS loader retries with after a SyntaxError) when the source may hold
     * a class element named get, set or async, or a for-of whose iterable holds a yield. The rewrite
     * is used only when it changes the source and the engine fails to compile the source as it is; a
     * source that compiles reaches the engine unchanged.
     */
    private esmSource(source: string, file: string, isMain: boolean, urlSuffix = '', dynamicLoad = false): string {
        /* A frame the engine names in a file compiled as an ES module is one node names by the
           file's URL and not by its path, so the guest is told which files those are as they are
           compiled: a .js file is a module here or not by the package it sits in, which only the
           resolver knows. */
        this.markEsmFile(file, isMain || this.esmEntryLoading);
        /* Node 24 strips the types out of a `.ts`, `.mts` or `.cts` file before it compiles what
           is left, and so does this: see stripTsTypes. What Node refuses to strip -- an `enum`, a
           `namespace`, a parameter property -- is refused here too, in its own words. */
        let text = source;
        if (TS_EXTENSION.test(file)) {
            try {
                text = stripTsTypes(source);
            } catch (error) {
                if (!(error instanceof TsUnsupported)) throw error;
                /* Node hands the importer of such a file the error itself -- a SyntaxError carrying
                   ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX -- and prints the report only where nothing
                   catches it. A file reached as a dependency therefore evaluates to a module that
                   throws that error and carries the report beside it, which is what an uncaught one
                   is written as; the entry, which has no importer to catch anything, is the report. */
                const info = {
                    ctor: 'SyntaxError',
                    code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
                    message: `TypeScript ${error.what} is not supported in strip-only mode`,
                    whole: tsUnsupportedText(source, file, error),
                    stack: tsUnsupportedFrame(source, file, error),
                };
                if (isMain) throw new GuestFailure(info.whole, true);
                return errorModuleSource(ERROR_MODULE_PREFIX + encodeURIComponent(JSON.stringify(info)));
            }
        }
        const duplicate = duplicateModuleBinding(text);
        if (duplicate !== undefined) {
            /* The same shape as a `.ts` Node refuses to strip: the importer of such a file is handed
               the SyntaxError itself, and only an entry -- which has no importer to catch anything --
               is the report. A dependency therefore evaluates to a module that throws the error and
               carries the report beside it for an uncaught one to be written as. */
            const info = {
                ctor: 'SyntaxError' as const,
                message: `Identifier '${duplicate.name}' has already been declared`,
                whole: esmCompileFailureText(
                    text, file, duplicate.line, duplicate.column,
                    `Identifier '${duplicate.name}' has already been declared`, isMain || dynamicLoad, duplicate.span
                ),
            };
            if (isMain) throw new GuestFailure(info.whole, true);
            return errorModuleSource(ERROR_MODULE_PREFIX + encodeURIComponent(JSON.stringify(info)));
        }
        const prepared = prepareEsmSource(text, file, isMain, urlSuffix, (spec) => {
            const found = this.resolver.resolve(spec, dirnameOf(file), 'import');
            return found === undefined ? undefined : isDataUrl(found) ? found : toFileUrl(found);
        });
        if (!CLASS_ELEMENT_CANDIDATE.test(prepared) && !FOR_OF_YIELD_CANDIDATE.test(prepared)) return prepared;
        const sourceArg = this.context!.newString(prepared);
        let rewritten: string;
        try {
            rewritten = this.callApiString('compatRewrite', [sourceArg]);
        } finally {
            sourceArg.dispose();
        }
        return rewritten === prepared || this.parsesAsModule(prepared, file) ? prepared : rewritten;
    }

    /**
     * Whether the engine parses `source` as an ES module, checked without running it: a module that
     * fails to parse cannot be recompiled. A throwaway runtime compiles a probe module importing
     * `file` (answered with `source`, compiled as any import is; its own imports get empty modules),
     * then a module whose load fails, so nothing links or runs and nothing reaches the guest. Only a
     * SyntaxError means `source` does not parse. Compile-only module evaluation is not used: in
     * quickjs-emscripten 0.32 it reads an uninitialized module pointer.
     */
    private parsesAsModule(source: string, file: string): boolean {
        const runtime = this.quickJs!.newRuntime();
        runtime.setModuleLoader((name: string) => {
            if (name === PARSE_CHECK_STOP) return { error: new Error(PARSE_CHECK_STOP) };
            return name === file ? source : '';
        });
        const context = runtime.newContext();
        try {
            const probe = `import ${JSON.stringify(file)};\nimport ${JSON.stringify(PARSE_CHECK_STOP)};\n`;
            const result = context.evalCode(probe, PARSE_CHECK_ENTRY, { type: 'module' });
            const failure = result.error ? context.dump(result.error) as { name?: unknown } | undefined : undefined;
            result.dispose();
            /* Not only a SyntaxError: QuickJS aborts the compile of a for-of whose iterable holds a
               yield, and that abort is an InternalError ('stack underflow'), so a module that hits
               it read as one that compiles and was handed to the engine unchanged. */
            return failure === undefined || (failure?.name !== 'SyntaxError' && failure?.name !== 'InternalError');
        } finally {
            context.dispose();
            runtime.dispose();
        }
    }

    /**
     * Tells the guest that `file` is compiled as an ES module, so a frame the engine names in it is
     * rendered as node renders one -- `file:///app/main.mjs`, and with the loader's frames behind
     * the module the entry is. A guest that has already gone has no stack left to name.
     */
    private markEsmFile(file: string, inEntryRun: boolean): void {
        const context = this.context;
        if (context === undefined || this.api === undefined || file === '') return;
        const arg = context.newString(file);
        const entry = context.newNumber(inEntryRun ? 1 : 0);
        try {
            this.callApi('markEsmFile', [arg, entry]).dispose();
        } catch {
            // a guest that is gone, or one that has no marker: the frame keeps the path it has
        } finally {
            arg.dispose();
            entry.dispose();
        }
    }

    /**
     * The module name a registered resolve hook answered for `specifier`, or undefined when it left
     * the call to the loader. A url a hook made up -- one no file stands behind, the way a virtual
     * module is one in node -- is the module's own name here; a `file:` url is the file behind it,
     * carrying the query and fragment of the specifier that named it, which are part of a module's
     * identity and not of the file it is read from.
     */
    private hookResolveOf(spec: string, baseName: string | undefined, baseDir: string, suffix: string): string | undefined {
        const defaultPath = this.resolver.resolve(spec, baseDir, 'import');
        const context = this.context!;
        const args = [
            context.newString(spec),
            context.newString(baseName === undefined || !baseName.startsWith('/') ? '' : toFileUrl(baseName)),
            context.newString(defaultPath === undefined ? '' : toFileUrl(defaultPath)),
        ];
        let url = '';
        try {
            url = this.callApiString('hooksResolve', args);
        } finally {
            for (const arg of args) arg.dispose();
        }
        if (url === '') return undefined;
        if (!url.startsWith('file://')) return url;
        return escapePathChars(percentDecode(url.slice('file://'.length))) + suffix;
    }

    /**
     * What a registered load hook answered for the module named `moduleName`: the source it is
     * compiled from and the format it is compiled as, or undefined when the hook left the call to
     * the loader. The file is read first whether or not the hook is asked, so a hook that changes
     * the source it was given is given the real one; a url no file stands behind is an empty source,
     * which is what a hook that answers a module out of nothing needs.
     */
    private hookLoadOf(moduleName: string, file: string, suffix: string, dynamic: boolean)
        : { value: string } | undefined {
        let source = '';
        try { source = this.readRequired(file); } catch { /* no file behind it: a hook may supply it */ }
        let defaultFormat = 'module';
        try {
            defaultFormat = file.endsWith('.json') ? 'json'
                : this.resolver.isESM(file, file === this.requireFile) ? 'module' : 'commonjs';
        } catch { /* a url no file stands behind has no format to detect */ }
        const url = file.startsWith('/') ? toFileUrl(file) : moduleName;
        const context = this.context!;
        const args = [
            context.newString(url),
            context.newString(source),
            context.newString(defaultFormat),
        ];
        let answer = '';
        try {
            answer = this.callApiString('hooksLoad', args);
        } finally {
            for (const arg of args) arg.dispose();
        }
        if (answer === '') return undefined;
        const hooked = JSON.parse(answer) as { source: string | null; format: string | null };
        const text = typeof hooked.source === 'string' ? hooked.source : source;
        if (hooked.format === 'commonjs') return { value: this.syntheticModule(file, false) };
        /* A format of 'json' is a JSON module, which is compiled as one and not as the ES module
           every other answer is compiled as: a hook that answers a JSON source has answered a
           JSON module, the way the file behind one is. */
        if (hooked.format === 'json') return { value: this.jsonModuleSource(text, file) };
        return { value: this.esmSource(text, file, false, suffix, dynamic) };
    }


    /** Maps a specifier to the module name QuickJS will load (a plain string on success). */
    private normalizeModule(baseName: string | undefined, requestedName: string): string | { error: Error | QuickJSHandle } {
        const missingAttribute = requestedName.endsWith(MISSING_ATTRIBUTE_MARK);
        const spec = missingAttribute ? requestedName.slice(0, -MISSING_ATTRIBUTE_MARK.length) : requestedName;
        if (spec.startsWith(ERROR_MODULE_PREFIX)) return spec;
        const bare = spec.startsWith('node:') ? spec.slice('node:'.length) : spec;
        if (this.builtinNames.has(bare)) return `builtin:${bare}`;
        /* A `node:` name no builtin answers is not a package Node looked for and failed to find: it
           is a built-in module it has never heard of, which is ERR_UNKNOWN_BUILTIN_MODULE and not
           ERR_MODULE_NOT_FOUND, and the whole specifier is named -- `node:fs/nope` included. */
        if (spec.startsWith('node:')) {
            this.setImportFailureCode('ERR_UNKNOWN_BUILTIN_MODULE');
            return ERROR_MODULE_PREFIX + encodeURIComponent(JSON.stringify({
                code: 'ERR_UNKNOWN_BUILTIN_MODULE',
                ctor: 'Error',
                message: `No such built-in module: ${spec}`,
            }));
        }
        /* A data URL is its own module: the source is in the specifier, so nothing is resolved. One
           Node cannot read becomes a module that throws the error Node throws, so a rejected import
           carries the code user code branches on. */
        if (isDataUrl(spec)) {
            const failure = dataUrlFailure(spec, missingAttribute);
            return failure === undefined ? spec
                : ERROR_MODULE_PREFIX + encodeURIComponent(JSON.stringify(failure));
        }
        const baseDir = baseName && baseName.startsWith('/') ? dirnameOf(baseName) : this.currentCwd;
        /* A resolve hook, if the program registered one, answers the url this specifier resolves to:
           node asks it before its own resolution, so a specifier the default loader cannot read --
           'virtual:thing' -- is still one a hook can name. The default is resolved first, so a hook
           that hands the call on, or one that changes the url it was given, is answered with it. */
        if (this.hooksArmed) {
            const hooked = this.hookResolveOf(spec, baseName, baseDir, urlSuffixOf(spec));
            if (hooked !== undefined) return hooked;
        }
        const resolved = this.resolver.resolveDetailed(spec, baseDir, 'import');
        /* A require() reaching a name whose extension the ES module loader does not know still
           loads it: require has no handler for such an extension either, but it falls back to the
           handler for `.js`, which detects -- `require('./m.xyz')` holding `export const v = 1`
           loads as a module, as in Node. Only an `import` of that name is
           ERR_UNKNOWN_FILE_EXTENSION, and Node names the extension before it reads a line of the
           file, so the source is never compiled: the same name fails whether it holds `export` or
           `module.exports`. */
        const detail = resolved.kind === 'unknown-extension' && resolved.file === this.requireFile
            ? { kind: 'file' as const, file: resolved.file }
            : resolved;
        /* A `.wasm` name is a module format of its own -- node compiles the bytes -- and not an
           extension no loader knows, so it leaves the resolver's answer here with a name the
           loader reads those bytes behind. */
        if (detail.kind === 'unknown-extension' && detail.ext === '.wasm') return WASM_MODULE_PREFIX + detail.file;
        if (detail.kind !== 'file') {
            if (detail.kind === 'unknown-extension') {
                return ERROR_MODULE_PREFIX + encodeURIComponent(JSON.stringify({
                    code: 'ERR_UNKNOWN_FILE_EXTENSION',
                    ctor: 'TypeError',
                    message: `Unknown file extension "${detail.ext}" for ${detail.file}`,
                }));
            }
            /* A subpath no "exports" map defines is its own failure in Node, not a missing module:
               ERR_PACKAGE_PATH_NOT_EXPORTED, which user code branches on. */
            if (detail.kind === 'not-exported') {
                const where = baseName ? ` imported from ${baseName}` : '';
                const message = `Package subpath '${detail.subpath}' is not defined by "exports" in ${joinPaths(detail.packageDir, 'package.json')}${where}`;
                this.setImportFailureCode('ERR_PACKAGE_PATH_NOT_EXPORTED');
                return { error: this.resolveErrorHandle(message, 'ERR_PACKAGE_PATH_NOT_EXPORTED') };
            }
            /* A `#name` no "imports" map defines is ERR_PACKAGE_IMPORT_NOT_DEFINED in Node, naming
               the package.json that would have defined it; and a `file:` URL no loader can read is
               a TypeError Node raises rather than a module that is missing. Both are raised here as
               modules that throw, so the error keeps the constructor and code Node's has. */
            if (detail.kind === 'import-not-defined' || detail.kind === 'bad-file-url') {
                const isImport = detail.kind === 'import-not-defined';
                const message = isImport
                    ? `Package import specifier "${detail.specifier}" is not defined in package ${joinPaths(detail.packageDir, 'package.json')}${baseName ? ` imported from ${baseName}` : ''}`
                    : detail.message;
                return ERROR_MODULE_PREFIX + encodeURIComponent(JSON.stringify({
                    code: isImport ? 'ERR_PACKAGE_IMPORT_NOT_DEFINED' : detail.code,
                    ctor: isImport ? 'TypeError' : detail.ctor,
                    message,
                }));
            }
            /* An "imports" target naming a node: builtin is invalid: Node reports
               ERR_INVALID_PACKAGE_TARGET and names the package config that holds it. */
            if (detail.kind === 'invalid-package-target') {
                const message = `Invalid "imports" target "${detail.target}" defined for '${detail.specifier}' in the package config ${joinPaths(detail.packageDir, 'package.json')}${baseName ? ` imported from ${baseName}` : ''}`;
                return ERROR_MODULE_PREFIX + encodeURIComponent(JSON.stringify({
                    code: 'ERR_INVALID_PACKAGE_TARGET',
                    ctor: 'Error',
                    message,
                }));
            }
            /* An "exports" target that names a directory: Node refuses the import outright rather
               than reading an index out of it, and names the directory the map pointed at. */
            if (detail.kind === 'dir-target') {
                const message = `Directory import '${detail.dir}' is not supported resolving ES modules imported from ${baseName}`;
                this.setImportFailureCode('ERR_UNSUPPORTED_DIR_IMPORT');
                return { error: this.resolveErrorHandle(message, 'ERR_UNSUPPORTED_DIR_IMPORT') };
            }
            const scheme = unsupportedScheme(spec);
            // Node reports a specifier no loader can read as an unsupported scheme, one that names a
            // directory as a directory import, and one that resolves to no file as
            // ERR_MODULE_NOT_FOUND; the code is what user code branches on.
            const directory = scheme === undefined ? this.directoryImportOf(spec, baseDir) : undefined;
            const code = scheme === undefined
                ? directory === undefined ? 'ERR_MODULE_NOT_FOUND' : 'ERR_UNSUPPORTED_DIR_IMPORT'
                : 'ERR_UNSUPPORTED_ESM_URL_SCHEME';
            // Node names the module it looked for by its absolute path, and a bare specifier by itself
            const target = spec.startsWith('/') ? normalizeAbsolute(spec)
                : spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../')
                    ? normalizeAbsolute(joinPaths(baseDir, spec))
                    : spec;
            /* A package directory that is absent is 'Cannot find package' in Node, a file that is
               absent inside one that is present is 'Cannot find module'. */
            const named = scheme === undefined && directory === undefined && detail.target === 'package'
                ? `Cannot find package '${detail.name ?? target}'`
                : `Cannot find module '${detail.file ?? target}'`;
            /* The scheme list Node reads aloud is not one sentence for every scheme: a network
               scheme -- `http:` and `https:` alone, the two network imports once carried behind a
               flag -- is told that file and data are supported, with no mention of node, while
               every other scheme is told about file, data and node. */
            const network = scheme === 'http:' || scheme === 'https:';
            /* The url Node puts on a module it could not find: the file URL of the absolute path the
               specifier named. A bare specifier has no path behind it and so no url -- `Cannot find
               package 'lodash'` carries a code and a message and nothing else. */
            /* A directory the specifier names is as findable as a file that is not there: the url
               Node puts on the error is the file URL of the directory, which is what a caller that
               reads err.url off a refused directory import gets. */
            const url = scheme === undefined && directory === undefined && code === 'ERR_MODULE_NOT_FOUND'
                && target.startsWith('/') ? toFileUrl(target)
                : directory !== undefined ? toFileUrl(directory) : undefined;
            const message = directory !== undefined
                ? `Directory import '${directory}' is not supported resolving ES modules imported from ${baseName}`
                : scheme === undefined
                    ? `${named}${baseName ? ` imported from ${baseName}` : ''}`
                    : `Only URLs with a scheme in: ${network ? 'file and data' : 'file, data, and node'} are supported by the default ESM loader. Received protocol '${scheme}'`;
            this.setImportFailureCode(code, url);
            return { error: this.resolveErrorHandle(message, code, url) };
        }
        const found = detail.file;
        if (missingAttribute) {
            // a .json import without `with { type: 'json' }`: evaluating the module throws ERR_IMPORT_ATTRIBUTE_MISSING
            return ERROR_MODULE_PREFIX + encodeURIComponent(JSON.stringify({
                code: 'ERR_IMPORT_ATTRIBUTE_MISSING',
                ctor: 'TypeError',
                message: `Module "${isDataUrl(found) ? found : toFileUrl(found)}" needs an import attribute of "type: json"`,
            }));
        }
        /* The query and fragment are part of the module's identity, not of the file it is read from:
           './m.mjs?x=1' and './m.mjs' are two modules of the same file. The path is escaped so the
           two halves can be told apart again in loadModule even when the file's own name holds a
           '?', a '#' or a '%'. */
        return escapePathChars(found) + urlSuffixOf(spec);
    }

    /**
     * A `.wasm` module: the bytes are compiled as WebAssembly and every export the module declares
     * becomes a named export of the ES module, which is what node hands an importer. Bytes that
     * are not a wasm module at all are the CompileError node gives -- the magic word it expected
     * and the four bytes it found there instead -- and not the ERR_UNKNOWN_FILE_EXTENSION an
     * extension no loader knows would give.
     */
    private wasmModule(file: string): { value: string } {
        const compileError = (message: string): string => errorModuleSource(
            ERROR_MODULE_PREFIX + encodeURIComponent(JSON.stringify({ ctor: 'CompileError', message }))
        );
        const bytes = this.fileSystem.readBytes(file);
        if (bytes === undefined) return { value: compileError(`${file}: could not be read`) };
        /* Node names an empty buffer for what it is before it looks for a magic word in it, so a
           zero-byte file is not the `found ` a short one is. */
        if (bytes.length === 0) {
            return { value: compileError(`${file}: WebAssembly.Module(): BufferSource argument is empty`) };
        }
        const found = Array.from(bytes.slice(0, 4)).map((b) => b.toString(16).padStart(2, '0')).join(' ');
        if (bytes.length < 4 || found !== '00 61 73 6d') {
            return { value: compileError(`${file}: WebAssembly.Module(): expected magic word 00 61 73 6d, found ${found} @+0`) };
        }
        let names: string[] = [];
        try {
            names = WebAssembly.Module.exports(new WebAssembly.Module(bytes as BufferSource)).map((e) => e.name);
        } catch (error) {
            return { value: compileError(`${file}: ${error instanceof Error ? error.message : String(error)}`) };
        }
        /* The bytes reach the guest as base64, which is what a bundle of guest source can carry;
           an export whose name is not an identifier is still reachable, off the instance. */
        const body = Buffer.from(bytes).toString('base64');
        /* Every export the module declares is a named export and node adds no `default` beside
           them: `import('./add.wasm')` is `{ add, mem }`, and a module that exports nothing is
           an empty namespace, not one holding `default`. */
        let source = `const __owc_wasm = new WebAssembly.Instance(new WebAssembly.Module(Buffer.from(${JSON.stringify(body)}, 'base64'))).exports;\n`;
        for (const name of names) {
            if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(name) && !RESERVED_WORDS.has(name)) {
                source += `export const ${name} = __owc_wasm[${JSON.stringify(name)}];\n`;
            }
        }
        return { value: source };
    }

    /**
     * The source of a JSON module. Node parses the module's text as JSON and its default export is
     * the parsed value, so the text is parsed and not handed to the engine as JavaScript, which read
     * a trailing comma as a legal one and reported a syntax error of its own for an empty file. A
     * text that is not JSON is the SyntaxError node's JSON parser gives -- naming the file and the
     * position in it -- carried by a module that throws it, so an importer that catches reads the
     * error and one that does not is written the report node writes. A valid text is parsed by the
     * engine when the module evaluates, which keeps the value a parse produces: a `__proto__` key
     * stays an own property, and a key given twice keeps the value it was given last.
     */
    private jsonModuleSource(text: string, file: string): string {
        /* A byte order mark is not part of the text: node drops the one a file starts with before it
           parses, and a file that starts with one is valid here as it is there. */
        const body = text.replace(/^﻿/, '');
        try {
            JSON.parse(body);
        } catch (error) {
            const detail = error instanceof Error ? error.message : String(error);
            return errorModuleSource(ERROR_MODULE_PREFIX + encodeURIComponent(JSON.stringify({
                ctor: 'SyntaxError',
                message: `${file}: ${detail}`,
                whole: jsonModuleFailureText(body, file, detail, false),
            })));
        }
        /* U+2028 and U+2029 are legal in a string since ES2019 and in JSON throughout, so the engine
           that parses this is given them escaped rather than as themselves. */
        const literal = JSON.stringify(body)
            .split(String.fromCharCode(0x2028)).join('\\u2028')
            .split(String.fromCharCode(0x2029)).join('\\u2029');
        return `export default JSON.parse(${literal});`;
    }

    /**
     * The source of a `data:` module, built from the text the URL carries. A base64 URL is decoded
     * as bytes; every other one is percent-decoded, since that is the text of the module.
     */
    private dataModule(moduleName: string): { value: string } {
        const url = withoutUrlSuffix(moduleName);
        const comma = url.indexOf(',');
        const meta = url.slice(url.indexOf(':') + 1, comma).split(';');
        const isBase64 = meta.slice(1).some(part => part.trim().toLowerCase() === 'base64');
        const body = url.slice(comma + 1);
        const source = isBase64
            ? new TextDecoder().decode(base64ToBytes(body))
            : percentDecode(body);
        if (dataUrlMediaType(url) === 'application/json') return { value: this.jsonModuleSource(source, moduleName) };
        return { value: this.esmSource(source, moduleName, false, '') };
    }

    /**
     * The path a specifier names when what it names is a directory: a trailing slash always does --
     * Node reads './m.mjs/' as a directory import even though ./m.mjs is a file -- and so does a path
     * that is one, which is how Node reports './sub?x=1' once the query is dropped. Undefined for a
     * bare specifier, which names a package rather than a path.
     */
    private directoryImportOf(spec: string, baseDir: string): string | undefined {
        const bare = withoutUrlSuffix(spec);
        /* A `file:` URL names a directory the way a path does, and Node reports it the same way. */
        if (urlSchemeOf(bare) === 'file:') {
            const url = readFileUrl(bare);
            if (url.kind !== 'path') return undefined;
            return bare.endsWith('/') ? url.path + '/' : this.fileSystem.statPath(url.path)?.type === 'dir' ? url.path : undefined;
        }
        if (!isPathSpecifier(bare)) return undefined;
        const target = bare.startsWith('/') ? normalizeAbsolute(bare) : normalizeAbsolute(joinPaths(baseDir, bare));
        if (bare.endsWith('/')) return target + '/';
        return this.fileSystem.statPath(target)?.type === 'dir' ? target : undefined;
    }

    /**
     * Publishes the code of the import failure the host just raised. The engine rebuilds a loader
     * error as a plain Error and drops everything else on it, so the code travels through the guest
     * instead: the wrapper the ES module source puts around every dynamic import reads it back and
     * sets it on the rejection.
     */
    private setImportFailureCode(code: string, url?: string): void {
        const context = this.context;
        if (context === undefined) return;
        try {
            const value = context.newString(code);
            context.setProp(context.global, "__owc_import_failure", value);
            value.dispose();
            /* The url travels the same road as the code, and is cleared the same way: a failure with
               no url behind it -- a bare package name that resolves to nothing -- must not leave the
               last one's on the next error that comes through. */
            const urlValue = url === undefined ? context.undefined : context.newString(url);
            context.setProp(context.global, "__owc_import_failure_url", urlValue);
            urlValue.dispose();
        } catch {
            // a guest that is already gone cannot carry the code; the message still reports it
        }
    }

    /**
     * The error the engine raises for a specifier it cannot resolve, built *inside* the guest.
     *
     * `quickjs-emscripten` rebuilds a host `Error` it is handed as a fresh engine Error and keeps
     * only its message, so a `code` set on a host Error never reaches the user code that branches
     * on it -- which is every package that tests `err.code === 'ERR_MODULE_NOT_FOUND'`. A guest
     * handle is thrown exactly as it stands, code and all, and it is the answer for both loaders:
     * an ES module's dynamic import restores a lost code through a wrapper the source carries, but
     * a CommonJS module's is plain compiled code with no wrapper in it, so the code has to ride on
     * the error itself.
     */
    private resolveErrorHandle(message: string, code: string, url?: string): QuickJSHandle | Error {
        this.lastResolveError = url === undefined
            ? Object.assign(new Error(message), { code })
            : Object.assign(new Error(message), { code, url });
        const context = this.context;
        if (context === undefined) return this.lastResolveError;
        try {
            const error = context.newError(message);
            const codeHandle = context.newString(code);
            try {
                context.setProp(error, 'code', codeHandle);
            } finally {
                codeHandle.dispose();
            }
            /* The url rides on the error beside the code, and for the same reason: a program that
               reads err.url after a failed import is reading the one thing a rebuilt host Error
               loses. A specifier with no file behind it -- a bare package name that resolves to
               nothing -- has no url on the host either, so none is written. */
            if (url !== undefined) {
                const urlHandle = context.newString(url);
                try {
                    context.setProp(error, 'url', urlHandle);
                } finally {
                    urlHandle.dispose();
                }
            }
            return error;
        } catch {
            // a context already gone cannot hold the handle; the message is still reported
            return this.lastResolveError;
        }
    }

    /**
     * ES module wrapper for a CommonJS module or built-in: default export is the
     * exports object, and each enumerable export is re-exported by name.
     */
    private syntheticModule(id: string, builtin: boolean): string {
        // a built-in exposes its own enumerable keys; a CommonJS file exposes the names its source declares
        const keys = builtin ? this.builtinExportKeys(id) : [...this.cjsExportNames(id, new Set<string>())];
        let source = `const __owc_m = __owc_api.exportsOf(${JSON.stringify(id)}, ${builtin});\nexport default __owc_m;\n`;
        if (!builtin) {
            /* Node names the exports object in the namespace of a CommonJS module too: a key
               'module.exports' beside default and the named exports. No identifier can spell it, so
               it is exported under its name as a string -- the namespace of a built-in carries no
               such key, which is the one thing that separates the two. */
            source += `export { __owc_m as "module.exports" };\n`;
        }
        let stringExportIndex = 0;
        for (const key of keys) {
            if (key === 'default' || key.startsWith('__owc') || RESERVED_WORDS.has(key)) continue;
            if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) {
                source += `export const ${key} = __owc_m[${JSON.stringify(key)}];\n`;
            } else {
                /* Node's cjs-module-lexer detects bracket-string names such as exports['a-b'],
                   and the ESM namespace carries them under that exact string. A generated
                   identifier bound to the value is exported under a string export name. */
                const alias = `__owc_n${stringExportIndex++}`;
                source += `const ${alias} = __owc_m[${JSON.stringify(key)}];\nexport { ${alias} as ${JSON.stringify(key)} };\n`;
            }
        }
        return source;
    }

    /** Export names of a CommonJS file, scanned from its source (never executed), following its re-exports. */
    private cjsExportNames(file: string, seen: Set<string>): Set<string> {
        const names = new Set<string>();
        if (seen.has(file)) return names;
        seen.add(file);
        const scan = scanCjsExports(this.fileSystem.readFile(file) ?? '');
        scan.names.forEach((name) => names.add(name));
        for (const spec of scan.reexports) {
            const bare = spec.startsWith('node:') ? spec.slice('node:'.length) : spec;
            if (this.builtinNames.has(bare)) {
                this.builtinExportKeys(bare).forEach((key) => names.add(key));
                continue;
            }
            const found = this.resolver.resolve(spec, dirnameOf(file), 'require');
            if (found !== undefined && !found.endsWith('.json')) {
                this.cjsExportNames(found, seen).forEach((name) => names.add(name));
            }
        }
        return names;
    }

    private builtinExportKeys(id: string): string[] {
        const idArg = this.context!.newString(id);
        const builtinArg = this.context!.newNumber(1);
        try {
            return JSON.parse(this.callApiString('keysOf', [idArg, builtinArg])) as string[];
        } finally {
            idArg.dispose();
            builtinArg.dispose();
        }
    }

    private readRequired(file: string): string {
        const text = this.fileSystem.readFile(file);
        if (text === undefined) throw new Error(`Cannot find module '${file}'`);
        return text;
    }

    private disposeGuest(): void {
        for (const handle of this.timers.values()) {
            clearTimeout(handle);
        }
        this.timers.clear();
        /* A handle the host still holds at this point keeps its object alive past the context, and
           QuickJS asserts on the objects still live when the runtime is freed. Freeing them here is
           what keeps the teardown quiet; an absent one must not change the process's result. */
        for (const dispose of this.guestTeardown) {
            try {
                dispose();
            } catch {
                // a handle already gone is nothing to report
            }
        }
        this.guestTeardown = [];
        /* The vm capability keeps the guest context under this process's capability context, and a
           WeakMap entry lives as long as its key does: left bound, it held the context, the runtime
           and the QuickJS module -- about 30 MB of host external memory -- for as long as the
           container still reached the process, which it does for every process it has ever run. */
        unbindVmRuntime(this.capabilityContext);
        if (this.api) {
            this.api.dispose();
            this.api = undefined;
        }
        this.context?.dispose();
        this.context = undefined;
        try {
            // Teardown is best-effort: a leaked guest object must not change the process status
            this.runtime?.dispose();
        } catch {
            // QuickJS asserts on leaked objects at teardown; the process already has its result
        }
        this.runtime = undefined;
        this.quickJs = undefined;
    }
}

// ---------------------------------------------------------------------------
// ES module sources and CommonJS export names, prepared on the host. QuickJS does not
// populate import.meta, does not parse import attributes, and does not export names bound
// by destructuring patterns, so module sources are rewritten by a small tokenizer before
// they compile. CommonJS export names are scanned from source the way cjs-module-lexer
// does, so the module is not executed to find them.
// ---------------------------------------------------------------------------

/** Appended to the specifier of a .json import that has no `with { type: 'json' }` attribute. */
const MISSING_ATTRIBUTE_MARK = '\u0001owc-attr-missing';
/** Module-name prefix of a synthetic module whose evaluation throws a recorded error. */
const ERROR_MODULE_PREFIX = 'owc-error:';
/** Marks a module that is a WebAssembly module: everything after the mark is the file it reads. */
const WASM_MODULE_PREFIX = 'owc-wasm:';
/** The name node's report gives the script a JSON module's text is parsed in. */
const JSON_ANONYMOUS_SCRIPT = '<anonymous_script>';
/**
 * get, set or async followed by a semicolon or a comment: a cheap superset of the class elements the
 * guest's compatibility rewrite quotes, so its slower scan runs only on sources that may hold one.
 */
const CLASS_ELEMENT_CANDIDATE = /\b(?:get|set|async)\s*(?:;|\/[/*])/;
/**
 * A for-of (or for-await) whose iterable holds a yield: the same cheap superset for the rewrite that
 * hoists that iterable out, which QuickJS 0.31 and 0.32 abort the compile of. The header holds no
 * semicolon, so stopping at the first ')' keeps a yield in an enclosing loop's body out of the test.
 */
const FOR_OF_YIELD_CANDIDATE = /\bfor\s*(?:await\s*)?\([^)]*\byield\b/;
/** Module names of parsesAsModule's probe; the scheme prefix keeps them apart from file paths. */
const PARSE_CHECK_ENTRY = 'owc:parse-check';
const PARSE_CHECK_STOP = 'owc:parse-check-stop';

interface JsToken {
    t: 'id' | 'str' | 'num' | 'punc' | 'tpl' | 're';
    v: string;
    s: number;
    e: number;
    nl: boolean;
}

interface SourceEdit {
    start: number;
    end: number;
    text: string;
}

interface CjsExportScan {
    names: Set<string>;
    reexports: string[];
}

class BindingPatternError extends Error {}

const PUNCTUATORS = [
    '>>>=', '...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=',
    '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=',
    '&=', '|=', '^=', '**', '<<', '>>',
];
const REGEX_AFTER_KEYWORDS = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const STATEMENT_KEYWORDS = new Set(['export', 'import', 'const', 'let', 'var', 'function', 'class', 'if', 'for', 'while', 'do', 'return', 'throw', 'try', 'switch']);

function isIdentChar(ch: string): boolean {
    return /[A-Za-z0-9_$\u0080-￿]/.test(ch);
}

function regexAllowedAfter(last: JsToken | undefined): boolean {
    if (last === undefined) return true;
    switch (last.t) {
        case 'punc': return last.v !== ')' && last.v !== ']' && last.v !== '}';
        case 'id': return REGEX_AFTER_KEYWORDS.has(last.v);
        case 'tpl': return last.v === 'head' || last.v === 'middle';
        default: return false;
    }
}

/**
 * Tokenizes JavaScript just far enough for the rewrites below: comments, strings, template
 * literals with their substitutions, regular expressions and punctuators.
 */
function tokenizeJs(src: string): JsToken[] {
    const tokens: JsToken[] = [];
    const braces: string[] = [];
    const n = src.length;
    let i = 0;
    let nl = false;
    if (src.startsWith('#!')) {
        while (i < n && src[i] !== '\n') i++;
    }
    const push = (t: JsToken['t'], v: string, s: number, e: number): void => {
        tokens.push({ t, v, s, e, nl });
        nl = false;
    };
    // a template chunk from `start` (a backtick, or the brace that closes a substitution) to `${` or the closing backtick
    const scanTemplate = (start: number, head: boolean): void => {
        let j = start + 1;
        while (j < n) {
            const ch = src[j];
            if (ch === '\\') {
                j += 2;
            } else if (ch === '`') {
                push('tpl', head ? 'full' : 'tail', start, j + 1);
                i = j + 1;
                return;
            } else if (ch === '$' && src[j + 1] === '{') {
                push('tpl', head ? 'head' : 'middle', start, j + 2);
                braces.push('${');
                i = j + 2;
                return;
            } else {
                j++;
            }
        }
        i = n;
    };
    while (i < n) {
        const ch = src[i];
        if (ch === '\n' || ch === '\r' || ch === ' ' || ch === ' ') {
            nl = true;
            i++;
            continue;
        }
        if (/\s/.test(ch)) {
            i++;
            continue;
        }
        if (ch === '/' && src[i + 1] === '/') {
            while (i < n && src[i] !== '\n' && src[i] !== '\r') i++;
            continue;
        }
        if (ch === '/' && src[i + 1] === '*') {
            const close = src.indexOf('*/', i + 2);
            const stop = close < 0 ? n : close + 2;
            if (/[\n\r]/.test(src.slice(i, stop))) nl = true;
            i = stop;
            continue;
        }
        const start = i;
        if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
            i++;
            while (i < n && (isIdentChar(src[i]) || src[i] === '.' || ((src[i] === '+' || src[i] === '-') && /[eE]/.test(src[i - 1])))) i++;
            push('num', src.slice(start, i), start, i);
            continue;
        }
        if (isIdentChar(ch)) {
            while (i < n && isIdentChar(src[i])) i++;
            push('id', src.slice(start, i), start, i);
            continue;
        }
        if (ch === '"' || ch === "'") {
            i++;
            while (i < n && src[i] !== ch && src[i] !== '\n') i += src[i] === '\\' ? 2 : 1;
            const end = Math.min(i, n);
            push('str', src.slice(start + 1, end), start, Math.min(end + 1, n));
            i = Math.min(end + 1, n);
            continue;
        }
        if (ch === '`') {
            scanTemplate(start, true);
            continue;
        }
        if (ch === '}' && braces[braces.length - 1] === '${') {
            braces.pop();
            scanTemplate(start, false);
            continue;
        }
        if (ch === '/' && regexAllowedAfter(tokens[tokens.length - 1])) {
            i++;
            let inClass = false;
            while (i < n && src[i] !== '\n' && src[i] !== '\r') {
                const c = src[i];
                if (c === '\\') {
                    i += 2;
                    continue;
                }
                if (inClass) {
                    if (c === ']') inClass = false;
                } else if (c === '[') {
                    inClass = true;
                } else if (c === '/') {
                    i++;
                    break;
                }
                i++;
            }
            while (i < n && isIdentChar(src[i])) i++;
            push('re', '', start, i);
            continue;
        }
        let op = ch;
        for (const candidate of PUNCTUATORS) {
            if (src.startsWith(candidate, i)) {
                op = candidate;
                break;
            }
        }
        if (op === '{') braces.push('{');
        else if (op === '}') braces.pop();
        push('punc', op, start, start + op.length);
        i += op.length;
    }
    return tokens;
}

function isPunc(tok: JsToken | undefined, v: string): boolean {
    return tok !== undefined && tok.t === 'punc' && tok.v === v;
}

function isId(tok: JsToken | undefined, v: string): boolean {
    return tok !== undefined && tok.t === 'id' && tok.v === v;
}

/** The value of a string token with simple escapes resolved. */
function cookString(tok: JsToken): string {
    return tok.v.replace(/\\(.)/g, '$1');
}

/** Index of the bracket that closes the opener at `open`, or -1. */
function matchingClose(tokens: JsToken[], open: number): number {
    let depth = 0;
    for (let k = open; k < tokens.length; k++) {
        const tok = tokens[k];
        if (tok.t !== 'punc') continue;
        if (tok.v === '(' || tok.v === '[' || tok.v === '{') {
            depth++;
        } else if (tok.v === ')' || tok.v === ']' || tok.v === '}') {
            depth--;
            if (depth === 0) return k;
        }
    }
    return -1;
}

/** Index of the token that ends the expression starting at `k`: a top-level comma, semicolon, closer or new statement. */
function skipExpression(tokens: JsToken[], k: number): number {
    let depth = 0;
    for (let m = k; m < tokens.length; m++) {
        const tok = tokens[m];
        if (depth === 0 && m > k && tok.nl && tok.t === 'id' && STATEMENT_KEYWORDS.has(tok.v)) return m;
        if (tok.t !== 'punc') continue;
        if (tok.v === '(' || tok.v === '[' || tok.v === '{') {
            depth++;
        } else if (tok.v === ')' || tok.v === ']' || tok.v === '}') {
            if (depth === 0) return m;
            depth--;
        } else if (depth === 0 && (tok.v === ',' || tok.v === ';')) {
            return m;
        }
    }
    return tokens.length;
}

/** Parses a binding identifier or pattern at `k`, pushing the names it binds; returns the index after it. */
function parseBindingTarget(tokens: JsToken[], k: number, names: string[]): number {
    const tok = tokens[k];
    if (tok !== undefined && tok.t === 'id') {
        names.push(tok.v);
        return k + 1;
    }
    if (isPunc(tok, '{')) return parseObjectPattern(tokens, k, names);
    if (isPunc(tok, '[')) return parseArrayPattern(tokens, k, names);
    throw new BindingPatternError(`no binding target at token ${k}`);
}

function parseBindingElement(tokens: JsToken[], k: number, names: string[]): number {
    const after = parseBindingTarget(tokens, k, names);
    return isPunc(tokens[after], '=') ? skipExpression(tokens, after + 1) : after;
}

function parseObjectPattern(tokens: JsToken[], open: number, names: string[]): number {
    let m = open + 1;
    while (!isPunc(tokens[m], '}')) {
        const tok = tokens[m];
        if (tok === undefined) throw new BindingPatternError('unterminated object pattern');
        if (isPunc(tok, ',')) {
            m++;
            continue;
        }
        if (isPunc(tok, '...')) {
            m = parseBindingTarget(tokens, m + 1, names);
            continue;
        }
        let key: JsToken | undefined = tok;
        if (isPunc(tok, '[')) {
            const close = matchingClose(tokens, m);
            if (close < 0) throw new BindingPatternError('unterminated computed key');
            m = close + 1;
            key = undefined;
        } else if (tok.t === 'id' || tok.t === 'str' || tok.t === 'num') {
            m++;
        } else {
            throw new BindingPatternError(`unexpected token in object pattern at ${m}`);
        }
        if (isPunc(tokens[m], ':')) {
            m = parseBindingElement(tokens, m + 1, names);
        } else {
            if (key !== undefined && key.t === 'id') names.push(key.v);
            if (isPunc(tokens[m], '=')) m = skipExpression(tokens, m + 1);
        }
    }
    return m + 1;
}

function parseArrayPattern(tokens: JsToken[], open: number, names: string[]): number {
    let m = open + 1;
    while (!isPunc(tokens[m], ']')) {
        if (tokens[m] === undefined) throw new BindingPatternError('unterminated array pattern');
        if (isPunc(tokens[m], ',')) {
            m++;
            continue;
        }
        if (isPunc(tokens[m], '...')) {
            m = parseBindingTarget(tokens, m + 1, names);
            continue;
        }
        m = parseBindingElement(tokens, m, names);
    }
    return m + 1;
}

/** Walks `export const|let|var <declarators>` from the export token; true when a declarator is a pattern. */
function destructuringDeclaration(tokens: JsToken[], exportIndex: number, names: string[]): boolean {
    let pattern = false;
    let m = exportIndex + 2;
    for (;;) {
        if (isPunc(tokens[m], '{') || isPunc(tokens[m], '[')) pattern = true;
        m = parseBindingTarget(tokens, m, names);
        if (isPunc(tokens[m], '=')) m = skipExpression(tokens, m + 1);
        if (!isPunc(tokens[m], ',')) return pattern;
        m++;
    }
}

/** The `key: 'value'` pairs of an attribute clause, in source order. */
function attributeEntries(tokens: JsToken[], from: number, to: number): { name: string; value: string }[] {
    const entries: { name: string; value: string }[] = [];
    for (let k = from; k < to; k++) {
        const key = tokens[k];
        if (key.t !== 'id' && key.t !== 'str') continue;
        if (!isPunc(tokens[k + 1], ':')) continue;
        const value = tokens[k + 2];
        if (value === undefined || value.t !== 'str') continue;
        entries.push({ name: key.t === 'str' ? cookString(key) : key.v, value: cookString(value) });
        k += 2;
    }
    return entries;
}

/**
 * The Node error an import attribute clause raises: an attribute that is not `type`, or a type the
 * loader does not support, is ERR_IMPORT_ATTRIBUTE_UNSUPPORTED, and `type: 'json'` on a module that
 * is not JSON is ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE. `with { type: 'json' }` on a .json module
 * is accepted, and a specifier that resolves to nothing is left to fail as ERR_MODULE_NOT_FOUND.
 */
function importAttributeFailure(
    attributes: { name: string; value: string }[],
    specText: string,
    url: string | undefined
): { code: string; message: string } | undefined {
    if (url === undefined) return undefined;
    for (const attribute of attributes) {
        if (attribute.name !== 'type') {
            return { code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED', message: `Import attribute "${attribute.name}" with value "${attribute.value}" is not supported in ${url}` };
        }
        if (attribute.value !== 'json') {
            return { code: 'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED', message: `Import attribute "type" with value "${attribute.value}" is not supported in ${url}` };
        }
    }
    if (attributes.some(attribute => attribute.name === 'type') && !specText.endsWith('.json')) {
        return { code: 'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE', message: `Module "${url}" is not of type "json"` };
    }
    return undefined;
}

/** The names an import declaration binds, so a module replacing its specifier still links. */
function importBindingNames(tokens: JsToken[], i: number): string[] {
    const names: string[] = [];
    if (isPunc(tokens[i + 1], '*')) return names;
    const namedFrom = isPunc(tokens[i + 1], '{') ? i + 1
        : isId(tokens[i + 1], 'as') || isPunc(tokens[i + 2], ',') ? (tokens[i + 3] !== undefined && isPunc(tokens[i + 3], '{') ? i + 3 : -1)
        : -1;
    if (tokens[i + 1]?.t === 'id' && !isId(tokens[i + 1], 'from')) names.push(tokens[i + 1].v);
    if (namedFrom < 0) return names;
    const close = matchingClose(tokens, namedFrom);
    if (close < 0) return names;
    for (let k = namedFrom + 1; k < close; k++) {
        const tok = tokens[k];
        if (tok.t !== 'id') continue;
        if (isId(tokens[k + 1], 'as') && tokens[k + 2]?.t === 'id') {
            names.push(tokens[k + 2].v);
            k += 2;
        } else {
            names.push(tok.v);
        }
    }
    return names;
}

/**
 * Rewrites the attribute clause of a static import or export-from declaration at `i`: a
 * `with { type: 'json' }` clause is removed (the engine cannot parse it); a clause Node rejects
 * makes the declaration import a module that throws the Node error, so the failure carries the
 * right code instead of being ignored; a .json specifier without a clause gets the
 * missing-attribute mark. The legacy `assert` clause is left alone, as Node 24 rejects it at parse
 * time.
 */
function rewriteModuleSpecifier(
    tokens: JsToken[],
    src: string,
    i: number,
    edits: SourceEdit[],
    resolveUrl: (spec: string) => string | undefined
): void {
    let specIndex = -1;
    if (tokens[i].v === 'import') {
        if (tokens[i + 1]?.t === 'str') {
            specIndex = i + 1;
        } else {
            for (let k = i + 1; k < tokens.length && k < i + 400 && !isPunc(tokens[k], ';'); k++) {
                if (isId(tokens[k], 'from')) {
                    if (tokens[k + 1]?.t === 'str') specIndex = k + 1;
                    break;
                }
            }
        }
    } else if (isPunc(tokens[i + 1], '*')) {
        const k = isId(tokens[i + 2], 'as') ? i + 4 : i + 2;
        if (isId(tokens[k], 'from') && tokens[k + 1]?.t === 'str') specIndex = k + 1;
    } else {
        const close = matchingClose(tokens, i + 1);
        if (close > 0 && isId(tokens[close + 1], 'from') && tokens[close + 2]?.t === 'str') specIndex = close + 2;
    }
    if (specIndex < 0) return;
    const spec = tokens[specIndex];
    const after = tokens[specIndex + 1];
    if (isId(after, 'with') && isPunc(tokens[specIndex + 2], '{')) {
        const close = matchingClose(tokens, specIndex + 2);
        if (close > 0) {
            const specText = cookString(spec);
            const failure = importAttributeFailure(attributeEntries(tokens, specIndex + 3, close), specText, resolveUrl(specText));
            if (failure === undefined) {
                edits.push({ start: after.s, end: tokens[close].e, text: '' });
            } else {
                const info = {
                    code: failure.code,
                    message: failure.message,
                    ctor: 'TypeError',
                    exports: tokens[i].v === 'import' ? importBindingNames(tokens, i) : [],
                };
                edits.push({
                    start: spec.s,
                    end: tokens[close].e,
                    text: JSON.stringify(ERROR_MODULE_PREFIX + encodeURIComponent(JSON.stringify(info))),
                });
            }
        }
        return;
    }
    if (isId(after, 'assert')) return;
    if (cookString(spec).endsWith('.json')) {
        const quote = src[spec.s];
        edits.push({ start: spec.s, end: spec.e, text: `${quote}${spec.v}\\u0001owc-attr-missing${quote}` });
    }
}

/**
 * `import * as ns from '...'` binds the namespace the engine built, and that object answers an
 * attempt to change it in the engine's words rather than Node's. The binding is renamed and
 * rebound, right after the import, to the view that answers in Node's -- the same view a dynamic
 * `import()` of the module gets, so the two are one object, as they are in Node. Reads still go
 * through to the engine's namespace, so a binding the module later reassigns still reads as new.
 */
function wrapNamespaceImport(tokens: JsToken[], i: number, edits: SourceEdit[]): void {
    if (!isPunc(tokens[i + 1], '*') || !isId(tokens[i + 2], 'as') || tokens[i + 3]?.t !== 'id') return;
    const name = tokens[i + 3];
    if (name.v === 'from' || name.v === 'with' || name.v === 'assert') return;
    if (!isId(tokens[i + 4], 'from') || tokens[i + 5]?.t !== 'str') return;
    const temp = `__owc_ns${i}`;
    let end = tokens[i + 5].e;
    const after = tokens[i + 6];
    if ((isId(after, 'with') || isId(after, 'assert')) && isPunc(tokens[i + 7], '{')) {
        const close = matchingClose(tokens, i + 7);
        if (close > 0 && tokens[close].e > end) end = tokens[close].e;
    }
    edits.push({ start: name.s, end: name.e, text: temp });
    edits.push({ start: end, end: end, text: `;\nconst ${name.v} = globalThis.__owc_moduleView(${temp});` });
}

/**
 * Rewrites one ES module source: `import.meta` becomes a per-module object, dynamic import()
 * arguments pass through the attribute check, static attribute clauses are resolved, and
 * `export const { a } = ...` (a binding pattern the engine does not export) becomes a plain
 * declaration followed by an explicit export list.
 *
 * `urlSuffix` is the query and fragment of the specifier that named this module: `import.meta.url`
 * carries them, the way Node's does, while the module's own imports resolve from the file itself.
 */
function prepareEsmSource(
    source: string,
    file: string,
    isMain: boolean,
    urlSuffix: string,
    resolveUrl: (spec: string) => string | undefined
): string {
    if (!/\b(?:import|export)\b/.test(source)) return source;
    const tokens = tokenizeJs(source);
    const edits: SourceEdit[] = [];
    const exportNames: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok.t !== 'id' || isPunc(tokens[i - 1], '.') || isPunc(tokens[i - 1], '?.')) continue;
        if (tok.v === 'import') {
            const next = tokens[i + 1];
            if (isPunc(next, '.') && isId(tokens[i + 2], 'meta')) {
                const meta = tokens[i + 2];
                edits.push({ start: tok.s, end: meta.e, text: `globalThis.__owc_importMeta(${JSON.stringify(file)}, ${isMain}, ${JSON.stringify(urlSuffix)})` });
                i += 2;
            } else if (isPunc(next, '(')) {
                const close = matchingClose(tokens, i + 1);
                // `import` is a legal class and object method name, so a parameter list followed by
                // a body is a definition, not a dynamic import: rewriting it would break the module.
                if (close > 0 && !isPunc(tokens[close + 1], '{')) {
                    // the wrapper restores the code the engine drops from a loader error
                    edits.push({ start: tok.s, end: tok.s, text: 'globalThis.__owc_importWrap(' });
                    edits.push({ start: next.e, end: next.e, text: 'globalThis.__owc_importArg(' });
                    edits.push({ start: tokens[close].s, end: tokens[close].s, text: `, ${JSON.stringify(file)}))` });
                }
            } else if (next !== undefined && (next.t === 'str' || next.t === 'id' || isPunc(next, '*') || isPunc(next, '{'))) {
                rewriteModuleSpecifier(tokens, source, i, edits, resolveUrl);
                wrapNamespaceImport(tokens, i, edits);
            }
        } else if (tok.v === 'export') {
            const next = tokens[i + 1];
            if (isPunc(next, '*') || isPunc(next, '{')) {
                rewriteModuleSpecifier(tokens, source, i, edits, resolveUrl);
            } else if (isId(next, 'const') || isId(next, 'let') || isId(next, 'var')) {
                const names: string[] = [];
                let pattern = false;
                try {
                    pattern = destructuringDeclaration(tokens, i, names);
                } catch (error) {
                    if (!(error instanceof BindingPatternError)) throw error;
                }
                if (pattern) {
                    edits.push({ start: tok.s, end: next.s, text: '' });
                    exportNames.push(...names);
                }
            }
        }
    }
    edits.sort((a, b) => a.start - b.start || a.end - b.end);
    let out = '';
    let cursor = 0;
    for (const edit of edits) {
        if (edit.start < cursor) continue;
        out += source.slice(cursor, edit.start) + edit.text;
        cursor = edit.end;
    }
    out += source.slice(cursor);
    if (exportNames.length > 0) {
        out += `\nexport { ${[...new Set(exportNames)].join(', ')} };\n`;
    }
    return out;
}

/** True when the token can begin a declaration: at the start of a statement, after `export`, or after a newline ends one. */
function startsDeclaration(tokens: JsToken[], i: number): boolean {
    const prev = tokens[i - 1];
    return prev === undefined || isPunc(prev, ';') || isPunc(prev, '}') || isId(prev, 'export') || isId(prev, 'default') || tokens[i].nl;
}

/** The 1-based line and column of `index` in `source`. */
function lineColumnOf(source: string, index: number): { line: number; column: number } {
    let line = 1;
    let lineStart = 0;
    for (let k = 0; k < index && k < source.length; k++) {
        if (source[k] === '\n') {
            line++;
            lineStart = k + 1;
        }
    }
    return { line, column: index - lineStart + 1 };
}

/**
 * The frames node writes under a module that failed to compile: its own loader reaching the
 * compile, and then either the run that started the entry or the link that pulled a dependency in.
 * Captured from the build NODE_VERSION names, as the usage block is -- a frame names a file this
 * container does not have, at a line only that build knows.
 */
/**
 * The file a failure to compile names, read out of the error's stack: the one frame such a failure
 * carries is `at <file>:<line>:<column>`, and the file in it is the module the engine could not
 * compile. A name that no file answers -- or the entry's own, which is what it is by default -- is
 * answered as the file the caller already had, so a failure in the entry itself reads as it did.
 */
function syntaxFailureFile(stack: string, file: string, read: (at: string) => string | undefined): string {
    if (stack === '') return file;
    const frame = /^\s*at\s+(?:[^\s()]*\s*\()?([^()\s]+):\d+:\d+\)?/m.exec(stack);
    const at = frame === null ? undefined : frame[1];
    if (at === undefined || at === file) return file;
    let text: string | undefined;
    try {
        text = read(at);
    } catch {
        return file;
    }
    return text === undefined ? file : at;
}

/**
 * The frames node's loader contributes to a module it failed to translate, under the frames of the
 * translator that failed: the entry a run started in ends in the loader's own, and a dependency it
 * linked ends in the job that linked it.
 */
function moduleLoaderFrames(head: string[], isMain: boolean, isTs: boolean): string {
    /* A `.ts` entry is stripped by the translator before it is compiled, and the frame of the
       stripper -- in the place TracingChannel.tracePromise has for any other entry -- is part of
       what node prints for it. */
    const stripped = isTs ? ['    at ModuleLoader.<anonymous> (node:internal/modules/esm/translators:642:10)'] : [];
    const after = [
        '    at #translate (node:internal/modules/esm/loader:451:20)',
        '    at afterLoad (node:internal/modules/esm/loader:507:29)',
        '    at ModuleLoader.loadAndTranslate (node:internal/modules/esm/loader:512:12)',
        '    at #getOrCreateModuleJobAfterResolve (node:internal/modules/esm/loader:555:36)',
        '    at afterResolve (node:internal/modules/esm/loader:603:52)',
        '    at ModuleLoader.getOrCreateModuleJob (node:internal/modules/esm/loader:609:12)'
    ];
    const last = isMain
        ? ['    at node:internal/modules/esm/loader:628:32',
            ...(isTs ? [] : ['    at TracingChannel.tracePromise (node:diagnostics_channel:362:14)'])]
        : ['    at ModuleJob.syncLink (node:internal/modules/esm/module_job:162:33)',
            '    at ModuleJob.link (node:internal/modules/esm/module_job:252:17)'];
    return head.concat(stripped, after, last).join('\n');
}

/** The frames of a module the engine failed to compile. */
function esmCompileFrames(isMain: boolean, isTs = false): string {
    return moduleLoaderFrames([
        '    at compileSourceTextModule (node:internal/modules/esm/utils:318:16)',
        '    at ModuleLoader.moduleStrategy (node:internal/modules/esm/translators:90:18)',
    ], isMain, isTs);
}

/** The frames of a module whose JSON the engine's parser refused. */
function jsonModuleFrames(isMain: boolean): string {
    return moduleLoaderFrames([
        '    at parse (<anonymous>)',
        '    at ModuleLoader.jsonStrategy (node:internal/modules/esm/translators:482:21)',
    ], isMain, false);
}

/** The position a JSON error points at, as an offset into the text; undefined when it points at none. */
function jsonErrorPosition(message: string, body: string): number | undefined {
    const at = / at position (\d+) \(line \d+ column \d+\)$/.exec(message);
    if (at !== null) return Number(at[1]);
    /* Two of the messages carry no position of their own: a token the parser did not expect names
       the character it stopped on, and a value it cannot read at all is reported at its first one.
       `Unexpected end of JSON input` names neither, and node prints no caret under it. */
    const token = /^Unexpected token '([\s\S]*?)', /.exec(message);
    if (token !== null) {
        const index = token[1] === '' ? -1 : body.indexOf(token[1]);
        if (index >= 0) return index;
    }
    return /^"[\s\S]*" is not valid JSON$/.test(message) ? 0 : undefined;
}

/**
 * A JSON module whose text is not JSON, as node reports it: the parse runs in a script the engine
 * names `<anonymous_script>`, so the header, the line and the caret are the JSON's own, while the
 * error names the file and the position in it. The frames are the JSON translator's, and then the
 * loader's; a JSON module is reached as a dependency, so the report is the one a linked module gets.
 */
function jsonModuleFailureText(source: string, file: string, detail: string, isMain: boolean): string {
    const position = jsonErrorPosition(detail, source);
    const before = position === undefined ? '' : source.slice(0, position);
    const line = position === undefined ? 1 : before.split('\n').length;
    const column = position === undefined ? 0 : position - before.lastIndexOf('\n');
    const lines = source.split('\n');
    const shown = lines[Math.min(Math.max(line, 1), lines.length) - 1] ?? '';
    /* A caret the width of the run of characters before the position, which keeps a tab a tab the
       way node keeps one. An error with no position to point at -- an empty file, or one that ends
       mid-value -- gets no caret line at all, and not a blank one where a caret would be. */
    const caret = position === undefined ? undefined
        : shown.slice(0, Math.max(column - 1, 0)).replace(/[^\t]/g, ' ') + '^';
    return `${JSON_ANONYMOUS_SCRIPT}:${line}\n${shown}\n${caret === undefined ? '' : `${caret}\n`}` +
        `\nSyntaxError: ${file}: ${detail}\n${jsonModuleFrames(isMain)}\n\nNode.js ${NODE_VERSION}`;
}

/**
 * The codes node's ES module loader puts on a failure of the graph's own -- a specifier that
 * resolves to nothing, a module no loader can read, a subpath no "exports" map defines. Host node
 * 24.15 reports every one of these itself and hands it to no 'uncaughtException' listener, so they
 * are the codes that say an error out of the entry's evaluation is not the entry's own failure.
 */
const ESM_LOAD_FAILURE_CODES = new Set([
    'ERR_MODULE_NOT_FOUND',
    'ERR_UNSUPPORTED_DIR_IMPORT',
    'ERR_PACKAGE_PATH_NOT_EXPORTED',
    'ERR_PACKAGE_IMPORT_NOT_DEFINED',
    'ERR_UNKNOWN_FILE_EXTENSION',
    'ERR_UNKNOWN_MODULE_FORMAT',
    'ERR_UNSUPPORTED_ESM_URL_SCHEME',
    'ERR_UNKNOWN_BUILTIN_MODULE',
    'ERR_INVALID_MODULE_SPECIFIER',
    'ERR_INVALID_PACKAGE_CONFIG',
    'ERR_UNSUPPORTED_RESOLVE_REQUEST',
    'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX',
    'ERR_IMPORT_ATTRIBUTE_UNSUPPORTED',
    'ERR_IMPORT_ATTRIBUTE_MISSING',
    'ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE'
]);

/**
 * A module that does not compile, as node reports it: the file URL and the line, the line of the
 * source, a caret under the token, the SyntaxError, the loader's own frames and the version
 * trailer. Nothing of the module ran, so there is no frame of its own -- only the ones node's
 * loader contributes, which differ between the entry a run started and a dependency it linked.
 */
function esmCompileFailureText(
    source: string, file: string, line: number, column: number, message: string, isMain: boolean,
    span = 1
): string {
    const lines = source.split('\n');
    const shown = lines[Math.min(Math.max(line, 1), lines.length) - 1] ?? '';
    /* Node underlines from the start of the line to the token, and a tab in that run stays a tab --
       the caret under a tab-indented line is indented with it, and not with spaces alone. */
    const caret = shown.slice(0, Math.max(column - 1, 0)).replace(/[^\t]/g, ' ') + '^'.repeat(span);
    return `${toFileUrl(file)}:${line}\n${shown}\n${caret}\n\nSyntaxError: ${message}\n` +
        `${esmCompileFrames(isMain, TS_EXTENSION.test(file))}\n\nNode.js ${NODE_VERSION}`;
}

/**
 * How much of a line node underlines for a string the file never closes: the whole of the token,
 * from the quote that opened it to the last character its line carries, where this engine names
 * the quote alone -- `const s = 'abc;` gets five carets there and one here. Anything else is
 * underlined as the single character this engine pointed at.
 */
function unterminatedStringSpan(source: string, line: number, column: number, message: string): number {
    if (message !== 'unexpected end of string') return 1;
    const lines = source.split('\n');
    const shown = lines[Math.min(Math.max(line, 1), lines.length) - 1] ?? '';
    const quote = shown[column - 1];
    if (quote !== "'" && quote !== '"') return 1;
    return Math.max(shown.length - column + 1, 1);
}

/** The three extensions Node strips types out of before it compiles the file. */
const TS_EXTENSION = /\.[cm]?ts$/;

/**
 * A TypeScript construct Node's stripper refuses to rewrite rather than erasing: an `enum`, a
 * `namespace` and a parameter property, each the subject of its own ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX.
 */
class TsUnsupported {
    constructor(
        /** What Node names it in the message: `enum`, `namespace declaration`, `parameter property`. */
        readonly what: string,
        /** The first character of the span Node underlines, and the one behind its last. */
        readonly start: number,
        readonly end: number
    ) { }
}

/** The words that stand in front of a class member and are no part of the member itself. */
const CLASS_MEMBER_MODIFIERS = new Set([
    'static', 'abstract', 'readonly', 'private', 'protected', 'public', 'override', 'declare',
    'async', 'get', 'set'
]);

/** An identifier a `<` behind it cannot open the type arguments of: one that ends an expression. */
const NO_TYPE_ARGS_AFTER_ID = new Set([
    'return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do',
    'else', 'yield', 'await', 'if', 'for', 'while', 'switch', 'const', 'let', 'var', 'function',
    'class', 'import', 'export', 'extends', 'implements', 'interface', 'type', 'enum', 'namespace'
]);

/** A punctuation a `<` behind it can open type arguments at: the start of an expression. */
const TYPE_ARGS_AFTER_PUNC = new Set([
    '=', '(', ',', '[', ':', '?', ';', '=>', '&&', '||', '??', '!', '+', '-', '*', '/', '%', '~',
    '^', '&', '|', '{', '}', ')', ']'
]);

/**
 * The types of a TypeScript file, erased the way Node's own stripping erases them: an annotation
 * behind a binding, a parameter or a return type is cut, an `interface` or `type` declaration is
 * cut whole, an `import type` is cut with its statement, and an `as` or `satisfies` cast is cut
 * with the type behind it. Nothing else is touched -- no `enum`, no `namespace`, no parameter
 * property -- because Node refuses those rather than rewriting them, and the parse of what is
 * left fails here in the same words it fails there.
 *
 * The cuts are made on the token stream and not on the text: a `:` is only an annotation when the
 * token behind it is a binding and the brackets around it say where a binding can stand, so the
 * `:` of a ternary, of a labelled statement, of an object literal and of a `case` are all left
 * where they are.
 */
function stripTsTypes(source: string): string {
    const tokens = tokenizeJs(source);
    const edits: SourceEdit[] = [];
    const stack: Array<{ open: string; at: number; specifier: boolean; classBody: boolean; params: boolean }> = [];
    let lastParams = false;
    let declLimit = -1;
    /* A `class` opens its body with the `{` behind its name, so the brace that follows a class
       name -- and not the one that follows a block or an object -- is the one marked. */
    let classAhead = false;

    /** The first token of the code behind a type that starts at `k`. A cast -- `as { a: number }`
        -- may carry an object type of its own, so the `{` a body would open is only one there; the
        one behind a return type is the body of the function the type belongs to. */
    function typeEnd(k: number, inCast: boolean): number {
        let depth = 0;
        /* A type that opened a bracket of its own -- a function type, a tuple, an object type --
           owns the `=>` and the `>` behind it, so those do not end it; the bracket that closes
           the group the annotation stands in does. */
        let opened = false;
        for (let j = k; j < tokens.length; j++) {
            const tok = tokens[j]!;
            if (tok.t === 'punc') {
                /* Only a `(` or a `<` can be the head of a function type, so only one of those
                   is followed by an `=>` that belongs to the type; the `=>` behind a tuple or an
                   object type is the arrow of the function the annotation stands on. */
                if (tok.v === '<' || tok.v === '(') { depth++; opened = true; }
                else if (tok.v === '[' || tok.v === '{') depth++;
                else if (tok.v === '>' || tok.v === ')' || tok.v === ']' || tok.v === '}') {
                    if (depth === 0) return j;
                    depth--;
                } else if (depth === 0 && (tok.v === ',' || tok.v === ';' || tok.v === '='
                    || (tok.v === '=>' && !opened))) return j;
                /* A `{` that is not the type's own first token is the body of the function whose
                   return type this is, and so no part of the type. */
                if (!inCast && depth === 1 && tok.v === '{' && j > k) return j;
            }
            if (depth === 0 && tok.nl) return j;
        }
        return tokens.length;
    }

    /** Where the binding of a `const`, `let` or `var` ends: its `=`, its `,` or its `;` at depth
        0 -- a `:` after that is not an annotation but the `:` of a ternary, of an object literal
        or of a `case`, and is left alone. */
    function declEnd(k: number): number {
        let depth = 0;
        for (let j = k; j < tokens.length; j++) {
            const tok = tokens[j]!;
            if (tok.t === 'punc') {
                if (tok.v === '(' || tok.v === '[' || tok.v === '{') depth++;
                else if (tok.v === ')' || tok.v === ']' || tok.v === '}') {
                    if (depth === 0) return j;
                    depth--;
                } else if (depth === 0 && (tok.v === '=' || tok.v === ';' || tok.v === ',')) return j;
            }
            if (depth === 0 && tok.nl) return j;
        }
        return tokens.length;
    }

    /** Where the statement holding `k` ends: its `;` at depth 0, or the line it ends on. */
    function statementEnd(k: number): number {
        let depth = 0;
        for (let j = k; j < tokens.length; j++) {
            const tok = tokens[j]!;
            if (tok.t === 'punc') {
                if (tok.v === '(' || tok.v === '[' || tok.v === '{') depth++;
                else if (tok.v === ')' || tok.v === ']' || tok.v === '}') {
                    if (depth === 0) return j;
                    depth--;
                } else if (tok.v === ';' && depth === 0) return j;
            }
            if (depth === 0 && tok.nl) return j;
        }
        return tokens.length;
    }

    /** The token a cut stops in front of: a token that begins a line keeps its own line. */
    function stopAt(index: number): number {
        const tok = tokens[index];
        if (tok === undefined) return source.length;
        return tok.nl ? tok.s : tok.s;
    }

    /**
     * The `>` that closes the type arguments a `<` at `open` opens, or -1 when the `<` is a
     * comparison. A type argument list is what TypeScript reads there whenever one parses and a
     * `(` follows it -- which is why `a < b > (c)` is a call and not two comparisons -- so the
     * token behind the `<` must be able to end an expression and the one behind its `>` must be
     * the `(` of the argument list.
     */
    function typeArgumentClose(open: number): number {
        const prev = tokens[open - 1];
        if (prev !== undefined) {
            if (prev.t === 'id') {
                if (NO_TYPE_ARGS_AFTER_ID.has(prev.v)) return -1;
            } else if (prev.t === 'punc') {
                if (!TYPE_ARGS_AFTER_PUNC.has(prev.v)) return -1;
            } else return -1;
        }
        let depth = 0;
        for (let j = open; j < tokens.length; j++) {
            const tok = tokens[j]!;
            if (tok.t !== 'punc') continue;
            if (tok.v === '<') depth++;
            else if (tok.v === '>') {
                depth--;
                if (depth === 0) return isPunc(tokens[j + 1], '(') ? j : -1;
            } else if (tok.v === '>>') {
                /* `A<B<C>>` carries two closes in one token. */
                depth -= 2;
                if (depth <= 0) return depth === 0 && isPunc(tokens[j + 1], '(') ? j : -1;
            } else if (tok.v === ';' || tok.v === '{' || tok.v === '}' || tok.v === '=>') return -1;
        }
        return -1;
    }

    /** The first token of the class member whose name stands at `k`: the modifiers in front of
        the name are no part of the member, but they go with it when it is cut. */
    function memberStart(k: number): number {
        let j = k;
        while (j > 0) {
            const before = tokens[j - 1]!;
            if (before.t === 'id' && CLASS_MEMBER_MODIFIERS.has(before.v)) { j--; continue; }
            if (isPunc(before, '*')) { j--; continue; }
            break;
        }
        return j;
    }

    /**
     * The character behind the last of a declaration that opens a body of its own: the `}` that
     * closes it, or the `;` that ends a declaration with no body. Only this much is underlined,
     * and never the statement that follows on the next line.
     */
    function declarationEnd(at: number): number {
        for (let j = at + 1; j < tokens.length; j++) {
            if (isPunc(tokens[j], '{')) {
                const close = matchingClose(tokens, j);
                return (close > 0 ? tokens[close]! : tokens[j]!).e;
            }
            if (isPunc(tokens[j], ';')) return tokens[j]!.e;
            if (tokens[j]!.nl) return tokens[j - 1]!.e;
        }
        return tokens[tokens.length - 1]!.e;
    }

    /** The `;` that ends a `function` declaration with no body -- an overload signature, which
        TypeScript drops whole -- or -1 for one that has a body and so declares something. */
    function bodylessFunctionEnd(at: number): number {
        let k = at + 1;
        if (isPunc(tokens[k], '*')) k++;
        if (tokens[k] !== undefined && tokens[k]!.t === 'id') k++;
        if (!isPunc(tokens[k], '(')) return -1;
        const close = matchingClose(tokens, k);
        if (close < 0) return -1;
        let m = close + 1;
        if (isPunc(tokens[m], ':')) m = typeEnd(m + 1, false);
        return isPunc(tokens[m], ';') ? m : -1;
    }

    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i]!;
        const prev = tokens[i - 1];
        const next = tokens[i + 1];
        const top = stack[stack.length - 1];
        if (tok.t === 'punc') {
            /* The type arguments of a call, of a `new` and of an arrow: `f<number>(1)`,
               `new Map<string, number>()`, `<T,>(x: T) => x`. They are erased with the `<` and
               the `>` that close them, which is what makes `f<number>(1)` run. */
            if (tok.v === '<') {
                const close = typeArgumentClose(i);
                if (close > 0) {
                    edits.push({ start: tok.s, end: tokens[close]!.e, text: '' });
                    i = close;
                    continue;
                }
            }
            if (tok.v === '(' || tok.v === '[' || tok.v === '{') {
                let params = false;
                const openingClass = classAhead;
                classAhead = false;
                if (tok.v === '(') {
                    /* A parameter list, and not a call: its `)` is followed by a body, by a return
                       type or by `=>`, or it is the one `function` opens. */
                    const close = matchingClose(tokens, i);
                    const after = close > 0 ? tokens[close + 1] : undefined;
                    params = close > 0 && (isPunc(after, '{') || isPunc(after, ':') || isPunc(after, '=>')
                        || (isPunc(after, '=') && isPunc(tokens[close + 2], '>'))
                        || isId(tokens[i - 1], 'function') || isId(tokens[i - 2], 'function'));
                    /* A member with a parameter list and no body -- an overload signature, an
                       `abstract m(): void;` -- declares nothing at run time, so it goes whole. */
                    if (close > 0 && top !== undefined && top.classBody && prev !== undefined && prev.t === 'id') {
                        let m = close + 1;
                        if (isPunc(tokens[m], ':')) m = typeEnd(m + 1, false);
                        if (isPunc(tokens[m], ';')) {
                            edits.push({ start: tokens[memberStart(i - 1)]!.s, end: tokens[m]!.e, text: '' });
                            i = m;
                            continue;
                        }
                    }
                }
                /* An index signature -- `[key: string]: unknown;` -- declares nothing either. */
                if (tok.v === '[' && top !== undefined && top.classBody && (prev === undefined
                    || isPunc(prev, '{') || isPunc(prev, ';') || isPunc(prev, '}')
                    || (prev.t === 'id' && CLASS_MEMBER_MODIFIERS.has(prev.v)))) {
                    const close = matchingClose(tokens, i);
                    if (close > 0 && isPunc(tokens[close + 1], ':')) {
                        const end = statementEnd(i);
                        edits.push({
                            start: tok.s,
                            end: tokens[end] !== undefined && !tokens[end]!.nl ? tokens[end]!.e : stopAt(end),
                            text: ''
                        });
                        i = end;
                        continue;
                    }
                }
                stack.push({
                    open: tok.v,
                    at: i,
                    specifier: tok.v === '{' && (isId(prev, 'import') || isId(prev, 'export')),
                    classBody: tok.v === '{' && openingClass,
                    params
                });
                continue;
            }
            if (tok.v === ')' || tok.v === ']' || tok.v === '}') {
                const gone = stack.pop();
                lastParams = gone !== undefined && gone.params;
                continue;
            }
            /* `r?: number`, `m?(x)` and `d!: number` -- the `?` of an optional member or parameter
               and the `!` of a definite assignment are no part of what is left. A `?` or a `!`
               standing anywhere else is: the ternary and the assertion of an expression keep theirs. */
            if (tok.v === '?' || tok.v === '!') {
                const inMember = top !== undefined && (top.params || top.classBody);
                /* `x!: number` stands at the top level of a module too, where no group encloses it. */
                if (tok.v === '?' ? inMember : inMember || tok.v === '!') {
                    const behind = prev !== undefined
                        && (prev.t === 'id' || isPunc(prev, ']') || isPunc(prev, '}'));
                    const ahead = next !== undefined
                        && (isPunc(next, ':') || isPunc(next, '=') || isPunc(next, ',')
                            || isPunc(next, ')') || isPunc(next, ';'));
                    if (behind && ahead) {
                        edits.push({ start: tok.s, end: tok.e, text: '' });
                        continue;
                    }
                }
            }
            if (tok.v !== ':' || top === undefined && prev === undefined) continue;
            if (top !== undefined && top.specifier) continue;
            if (prev === undefined) continue;
            /* An erased `?` or `!` still stands in front of the `:` in the token stream, so the
               binding behind the annotation is the one in front of that. */
            let inFront = i - 1;
            while (inFront >= 0 && (tokens[inFront]!.v === '?' || tokens[inFront]!.v === '!')) inFront--;
            const named = tokens[inFront];
            const behind = prev.t === 'id' || isPunc(prev, ')') || isPunc(prev, ']') || isPunc(prev, '}')
                || prev.v === '...' || (named !== undefined && named.t === 'id');
            if (!behind) continue;
            const inParams = (top !== undefined && top.open === '(' && top.params)
                || (isPunc(prev, ')') && lastParams)
                || (top !== undefined && top.classBody)
                || i < declLimit;
            if (!inParams) continue;
            const end = typeEnd(i + 1, false);
            edits.push({ start: tok.s, end: stopAt(end), text: '' });
            i = end - 1;
            continue;
        }
        if (tok.t !== 'id' || (top !== undefined && top.specifier && tok.v !== 'type')) continue;
        const atStatement = prev === undefined || isPunc(prev, ';') || isPunc(prev, '}') || isId(prev, 'export') || tok.nl;
        /* `export interface` and `export type` declare nothing at run time either, so the
           `export` they stand behind goes with them. */
        const from = isId(prev, 'export') ? prev.s : tok.s;
        /* What Node refuses to rewrite rather than erasing, and says so in its own error: an
           `enum` and a `namespace`, wherever one stands, and not the `enum` of an object key. */
        if ((tok.v === 'enum' || tok.v === 'namespace') && next !== undefined && next.t === 'id'
            && (atStatement || isPunc(prev, '{') || isId(prev, 'const') || isId(prev, 'declare'))) {
            throw new TsUnsupported(
                tok.v === 'enum' ? 'enum' : 'namespace declaration', from, declarationEnd(i)
            );
        }
        /* A `declare` at the top level of a module declares nothing at all -- not the binding
           behind it, which is why `declare const D1: number;` leaves no `D1` to read. */
        if (tok.v === 'declare' && atStatement) {
            const end = statementEnd(i + 1);
            edits.push({
                start: from,
                end: tokens[end] !== undefined && !tokens[end]!.nl ? tokens[end]!.e : stopAt(end),
                text: ''
            });
            i = end;
            continue;
        }
        /* An overload signature: a `function` with no body, which TypeScript drops whole. */
        if (tok.v === 'function' && atStatement) {
            const end = bodylessFunctionEnd(i);
            if (end > 0) {
                edits.push({ start: from, end: tokens[end]!.e, text: '' });
                i = end;
                continue;
            }
        }
        if (tok.v === 'interface' && atStatement) {
            let brace = -1;
            for (let j = i + 1; j < tokens.length; j++) {
                if (isPunc(tokens[j], '{')) { brace = j; break; }
                if (isPunc(tokens[j], ';') || tokens[j]!.nl) break;
            }
            if (brace > 0) {
                const close = matchingClose(tokens, brace);
                const last = close > 0 ? close : brace;
                edits.push({ start: from, end: tokens[last]!.e, text: '' });
                i = last;
                continue;
            }
        }
        if (tok.v === 'type' && atStatement && next !== undefined && next.t === 'id'
            && (isPunc(tokens[i + 2], '=') || isPunc(tokens[i + 2], '<'))) {
            const end = statementEnd(i + 1);
            edits.push({ start: from, end: stopAt(end), text: '' });
            i = end - 1;
            continue;
        }
        /* `import type { A } from './a'` imports nothing, so the whole statement goes. */
        if (tok.v === 'import' && isId(next, 'type')) {
            const end = statementEnd(i + 1);
            edits.push({ start: tok.s, end: tokens[end] !== undefined && !tokens[end]!.nl ? tokens[end]!.e : stopAt(end), text: '' });
            i = end;
            continue;
        }
        /* `import { type A, b }` keeps b and drops the type beside it. */
        if (tok.v === 'type' && top !== undefined && top.specifier && next !== undefined && next.t === 'id') {
            const comma = isPunc(tokens[i + 2], ',');
            edits.push({ start: tok.s, end: comma ? tokens[i + 2]!.e : next.e, text: '' });
            i = comma ? i + 2 : i + 1;
            continue;
        }
        if ((tok.v === 'as' || tok.v === 'satisfies') && prev !== undefined) {
            const end = typeEnd(i + 1, true);
            edits.push({ start: prev.e, end: stopAt(end), text: '' });
            i = end - 1;
            continue;
        }
        /* `private`, `protected`, `public`, `readonly`, `abstract`, `declare` and `override` are
           type-only words in front of a member or a declaration, and a member they stand in front
           of is the member the file declares. */
        if ((tok.v === 'private' || tok.v === 'protected' || tok.v === 'public' || tok.v === 'readonly'
            || tok.v === 'abstract' || tok.v === 'declare' || tok.v === 'override')
            && next !== undefined && (next.t === 'id' || isPunc(next, '['))) {
            /* One of those words inside a parameter list is a parameter property, which Node
               refuses outright; the span it underlines is the parameter behind the word. */
            if (top !== undefined && top.open === '(' && top.params) {
                let last = i + 1;
                let depth = 0;
                for (let j = i + 1; j < tokens.length; j++) {
                    const t = tokens[j]!;
                    if (t.t !== 'punc') { last = j; continue; }
                    if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
                    else if (t.v === ')' || t.v === ']' || t.v === '}') {
                        if (depth === 0) break;
                        depth--;
                    } else if (depth === 0 && t.v === ',') break;
                    last = j;
                }
                throw new TsUnsupported('parameter property', next.s, tokens[last]!.e);
            }
            edits.push({ start: tok.s, end: next.s, text: '' });
            continue;
        }
        /* The type parameters of a function or a class: `function f<T>(x: T)`. Only the ones a
           `function` or a `class` opens are cut, and never a `<` in an expression. */
        if (tok.v === 'class') classAhead = true;
        if (tok.v === 'function' || tok.v === 'class') {
            let at = i + 1;
            if (tokens[at] !== undefined && tokens[at]!.t === 'id') at++;
            if (isPunc(tokens[at], '<')) {
                let depth = 0;
                for (let j = at; j < tokens.length; j++) {
                    const t = tokens[j]!;
                    if (t.t === 'punc' && t.v === '<') depth++;
                    else if (t.t === 'punc' && t.v === '>') {
                        depth--;
                        if (depth === 0) {
                            edits.push({ start: tokens[at]!.s, end: t.e, text: '' });
                            break;
                        }
                    } else if (t.t === 'punc' && (t.v === '(' || t.v === '{')) break;
                }
            }
        }
        if ((tok.v === 'const' || tok.v === 'let' || tok.v === 'var') && atStatement) {
            declLimit = declEnd(i + 1);
            continue;
        }
    }

    /* Two cuts that meet -- the modifier of a member the member's own cut takes whole -- are one
       cut of the wider span, and not a wider one dropped for standing behind a narrower. */
    edits.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: SourceEdit[] = [];
    for (const edit of edits) {
        const last = merged[merged.length - 1];
        if (last !== undefined && edit.start <= last.end) {
            last.end = Math.max(last.end, edit.end);
            continue;
        }
        merged.push({ start: edit.start, end: edit.end, text: edit.text });
    }
    let out = '';
    let cursor = 0;
    for (const edit of merged) {
        if (edit.start < cursor) continue;
        out += source.slice(cursor, edit.start) + edit.text;
        cursor = edit.end;
    }
    out += source.slice(cursor);
    return out;
}

function tsUnsupportedFrame(source: string, file: string, info: TsUnsupported): string {
    const lines = source.split('\n');
    const start = lineColumnOf(source, info.start);
    const end = lineColumnOf(source, Math.max(info.end - 1, info.start));
    let frame = '';
    for (let line = Math.max(start.line - 1, 1); line <= Math.min(start.line + 1, lines.length); line++) {
        frame += `${lines[line - 1] ?? ''}\n`;
        if (line !== start.line) continue;
        frame += ' '.repeat(Math.max(start.column - 1, 0))
            + '^'.repeat(Math.max(end.column - start.column + 1, 1)) + '\n';
    }
    return `${toFileUrl(file)}:${start.line}\n` + frame;
}
/**
 * The report Node gives for a TypeScript construct its stripper will not rewrite: the internal
 * frame it throws through, the file and the line with the offending source underlined, and a
 * SyntaxError carrying ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX.
 */
function tsUnsupportedText(source: string, file: string, info: TsUnsupported): string {
    return 'node:internal/modules/run_main:107\n'
        + '    triggerUncaughtException(\n'
        + '    ^\n\n'
        + tsUnsupportedFrame(source, file, info)
        + `\nSyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]: TypeScript ${info.what} is not supported`
        + ' in strip-only mode\n'
        + '    at parseTypeScript (node:internal/modules/typescript:68:40)\n'
        + '    at processTypeScriptCode (node:internal/modules/typescript:146:42)\n'
        + '    at stripTypeScriptModuleTypes (node:internal/modules/typescript:209:22)\n'
        + '    at ModuleLoader.<anonymous> (node:internal/modules/esm/translators:641:29)\n'
        + '    at #translate (node:internal/modules/esm/loader:451:20)\n'
        + '    at afterLoad (node:internal/modules/esm/loader:507:29)\n'
        + '    at ModuleLoader.loadAndTranslate (node:internal/modules/esm/loader:512:12)\n'
        + '    at #getOrCreateModuleJobAfterResolve (node:internal/modules/esm/loader:555:36)\n'
        + '    at afterResolve (node:internal/modules/esm/loader:603:52)\n'
        + "    at ModuleLoader.getOrCreateModuleJob (node:internal/modules/esm/loader:609:12) {\n"
        + "  code: 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX'\n"
        + '}\n\n'
        + `Node.js ${NODE_VERSION}`;
}

/**
 * The SyntaxError Node gives for a module that binds one name twice, as the name it binds again and
 * where in the source that name stands; undefined when no name is bound twice. QuickJS accepts a
 * name brought in by an import and declared again by the module itself, and accepts a redeclaration
 * inside a block, so every scope -- the module's own, and the body of a function, of a class or of
 * a block -- is counted on its own. `var` redeclaration stays legal, as it is in Node; a `function`
 * declaration is a lexical binding at module scope, as it is there, so a `var` or another `function`
 * of the same name is not, while inside a function it is hoisted as `var` is.
 */
/**
 * Where node underlines a name bound twice: the start of the declaration that binds it a second
 * time, and how much of that declaration it covers. A `function` or a `class` is underlined from
 * its keyword -- and a class the whole way to the `}` that closes it -- where a `const`, a `let`
 * and a `var` are underlined at the binding alone, which in a pattern is the one that repeats.
 */
function duplicateSite(tokens: JsToken[], i: number, name: string): { at: number; span: number } {
    const tok = tokens[i]!;
    if (tok.v === 'function' || tok.v === 'class') {
        let span = 1;
        if (tok.v === 'class') {
            for (let j = i + 1; j < tokens.length; j++) {
                if (isPunc(tokens[j], '{')) {
                    const close = matchingClose(tokens, j);
                    span = (close > 0 ? tokens[close]! : tokens[j]!).e - tok.s;
                    break;
                }
                if (isPunc(tokens[j], ';')) break;
            }
        }
        return { at: tok.s, span };
    }
    let at = tok.s;
    let depth = 0;
    for (let j = i + 1; j < tokens.length; j++) {
        const t = tokens[j]!;
        if (t.t === 'id') {
            if (t.v === name) at = t.s;
            continue;
        }
        if (t.t !== 'punc') continue;
        if (t.v === '(' || t.v === '[' || t.v === '{') depth++;
        else if (t.v === ')' || t.v === ']' || t.v === '}') {
            if (depth === 0) break;
            depth--;
        } else if (depth === 0) {
            if (t.v === ';') break;
            /* The initializer of a declarator is no binding, so the names it holds are not the
               ones being bound: `const [a, a] = [1, 2]` underlines the second `a` of the pattern. */
            if (t.v === '=') {
                const after = skipExpression(tokens, j + 1);
                if (after > j + 1) j = after - 1;
            }
        }
    }
    return { at, span: 1 };
}

/**
 * Whether the `{` at `i` opens a scope that binds names of its own -- the body of a function, of a
 * class or of a block -- and not an object literal or a destructuring pattern, which bind none.
 */
function opensScope(tokens: JsToken[], i: number): boolean {
    const prev = tokens[i - 1];
    if (prev === undefined) return true;
    if (prev.t === 'id') {
        /* `return { a }` returns an object and `of {` is a pattern, but `try`, `do`, `else` and
           `finally` open the block that follows them, and the `{` behind a class's name is its body. */
        if (prev.v === 'return' || prev.v === 'of' || prev.v === 'in' || prev.v === 'new' || prev.v === 'typeof') return false;
        if (prev.v === 'try' || prev.v === 'do' || prev.v === 'else' || prev.v === 'finally' || prev.v === 'class') return true;
        return isId(tokens[i - 2], 'class');
    }
    if (prev.t !== 'punc') return false;
    /* The body of a function, and of everything else whose head ends in a `)`; and a block, which
       stands in a statement's place. */
    if (prev.v === ')' || prev.v === '{' || prev.v === '}' || prev.v === ';') return true;
    /* A block behind a `case` or a `default`, and not the object a `:` of any other kind opens. */
    /* A `case`/`default` clause label is an expression (`case 'x':`, `case 1:`,
       `case N.X:`): the keyword is not necessarily two tokens back. Walk back to it,
       balanced over the label's brackets, stopping at a statement boundary, a ternary
       or another colon. The brace behind a clause label opens a block; the brace behind
       any other colon opens an object literal and binds no names. */
    if (prev.v === ':') {
        let depth = 0;
        for (let k = i - 2; k >= 0 && k > i - 80; k--) {
            const t = tokens[k];
            if (t.t === 'punc') {
                if (t.v === ')' || t.v === ']') { depth++; continue; }
                if (t.v === '(' || t.v === '[') { if (depth === 0) return false; depth--; continue; }
                if (t.v === '{' || t.v === '}') return false;
                if (depth === 0 && (t.v === ';' || t.v === '?' || t.v === ',' || t.v === '=>' || t.v === ':' || t.v === '=')) return false;
            } else if (depth === 0 && t.t === 'id' && (t.v === 'case' || t.v === 'default')) return true;
        }
        return false;
    }
    if (prev.v !== '=>') return false;
    /* Behind an arrow the brace is either the body of the function or an object it returns, and
       what stands inside it tells the two apart: a property name has a `:` behind it -- or a `,`
       or a `}` for the shorthand -- and a spread has `...` in front of it. */
    const first = tokens[i + 1];
    if (first === undefined || isPunc(first, '}') || isPunc(first, '...')) return false;
    if (first.t !== 'id' && first.t !== 'str') return true;
    const second = tokens[i + 2];
    return !(second !== undefined && (isPunc(second, ':') || isPunc(second, ',') || isPunc(second, '}')));
}

/** The names one scope binds: the lexical ones, and the `var` and `function` ones behind them. */
interface BindingScope {
    lexical: Set<string>;
    hoisted: Set<string>;
    /** The module's own scope, where a `function` declaration is a lexical binding, as it is in Node. */
    module: boolean;
    /** False for a brace that binds nothing: an object literal, a destructuring pattern. */
    scope: boolean;
}

function duplicateModuleBinding(source: string)
    : { name: string; line: number; column: number; span: number } | undefined {
    const tokens = tokenizeJs(source);
    const scopes: BindingScope[] = [
        { lexical: new Set(), hoisted: new Set(), module: true, scope: true }
    ];
    let paren = 0;
    /* The scope a binding here belongs to: the innermost brace that is one. */
    const current = (): BindingScope => {
        for (let k = scopes.length - 1; k >= 0; k--) {
            const scope = scopes[k]!;
            if (scope.scope) return scope;
        }
        return scopes[0]!;
    };
    for (let i = 0; i < tokens.length; i++) {
        const tok = tokens[i];
        if (tok.t === 'punc') {
            if (tok.v === '{') {
                scopes.push({
                    lexical: new Set(), hoisted: new Set(), module: false, scope: opensScope(tokens, i)
                });
            } else if (tok.v === '}') {
                if (scopes.length > 1) scopes.pop();
            } else if (tok.v === '(' || tok.v === '[') paren++;
            else if (tok.v === ')' || tok.v === ']') paren--;
            continue;
        }
        if (tok.t !== 'id' || paren !== 0 || !startsDeclaration(tokens, i)) continue;
        if (isPunc(tokens[i - 1], '.') || isPunc(tokens[i - 1], '?.')) continue;
        const names: string[] = [];
        let lexicalBinding = true;
        if (tok.v === 'import') {
            if (isPunc(tokens[i + 1], '(') || isPunc(tokens[i + 1], '.')) continue;
            names.push(...importBindingNames(tokens, i));
        } else if (tok.v === 'function' || tok.v === 'class') {
            const name = tokens[i + 1];
            if (name === undefined || name.t !== 'id') continue;
            names.push(name.v);
            /* A class is a lexical binding wherever it stands; a function is one at module scope,
               where Node treats it as such, and a hoisted one inside a function, as it is there. */
            lexicalBinding = tok.v === 'class' || current().module;
        } else if (tok.v === 'const' || tok.v === 'let' || tok.v === 'var') {
            lexicalBinding = tok.v !== 'var';
            let k = i + 1;
            for (;;) {
                try {
                    k = parseBindingTarget(tokens, k, names);
                } catch (error) {
                    if (!(error instanceof BindingPatternError)) throw error;
                    break;
                }
                if (isPunc(tokens[k], '=')) k = skipExpression(tokens, k + 1);
                if (!isPunc(tokens[k], ',')) break;
                k++;
            }
        } else {
            continue;
        }
        const scope = current();
        for (const name of names) {
            // a lexical name is never rebound; a var or function name is, by another var or function
            if (scope.lexical.has(name) || (lexicalBinding && scope.hoisted.has(name))) {
                const site = duplicateSite(tokens, i, name);
                const where = lineColumnOf(source, site.at);
                return { name, line: where.line, column: where.column, span: site.span };
            }
            if (lexicalBinding) scope.lexical.add(name);
            else scope.hoisted.add(name);
        }
    }
    return undefined;
}

/** The module source for a recorded error: evaluating it throws the error with its Node code. */
/**
 * An error under a name this engine has no constructor for -- QuickJS has no `CompileError` -- as
 * an Error whose prototype carries that name, so `err.name`, `err.constructor.name` and
 * `String(err)` all read the way they do for the real one, and `instanceof Error` still holds.
 */
function namedErrorSource(ctorName: string, message: string): string {
    return '(function () {\n' +
        '  function ' + ctorName + ' (m) {\n' +
        '    var err = new Error(m);\n' +
        '    Object.setPrototypeOf(err, ' + ctorName + '.prototype);\n' +
        '    return err;\n' +
        '  }\n' +
        '  ' + ctorName + '.prototype = Object.create(Error.prototype);\n' +
        "  Object.defineProperty(" + ctorName + ".prototype, 'constructor', { value: " + ctorName + ', writable: true, configurable: true });\n' +
        '  ' + ctorName + '.prototype.name = ' + JSON.stringify(ctorName) + ';\n' +
        '  return new ' + ctorName + '(' + JSON.stringify(message) + ');\n' +
        '})()';
}

function errorModuleSource(name: string): string {
    const info = JSON.parse(decodeURIComponent(name.slice(ERROR_MODULE_PREFIX.length))) as { code: string; message: string; ctor?: string; exports?: string[]; whole?: string; stack?: string };
    /* The constructor Node builds the error with, which user code reads as `err.name`: most loader
       errors are TypeErrors, but an unknown module format is a RangeError and a path a URL cannot
       decode is a URIError, and neither is recoverable from a plain Error. */
    const ctorName = info.ctor === 'TypeError' || info.ctor === 'RangeError' || info.ctor === 'URIError'
        || info.ctor === 'CompileError' || info.ctor === 'SyntaxError' ? info.ctor : 'Error';
    // the default export, and every name the importing declaration binds, exist so that a static
    // import links; evaluation of the module then throws, which is where Node raises these errors
    let source = 'export default undefined;\n';
    for (const key of info.exports ?? []) {
        if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) && !RESERVED_WORDS.has(key) && key !== 'default' && !key.startsWith('__owc')) {
            source += `export const ${key} = undefined;\n`;
        }
    }
    /* An engine with no constructor of that name -- QuickJS has no CompileError -- still throws
       something a caller reads as one: an Error carrying the name, which is what `err.name` is
       read from here. */
    const built = ctorName === 'Error' || ctorName === 'TypeError' || ctorName === 'RangeError' || ctorName === 'URIError'
        || ctorName === 'SyntaxError'
        ? `new ${ctorName}(${JSON.stringify(info.message)})`
        : namedErrorSource(ctorName, info.message);
    /* The report Node writes when nothing catches the error, and the stack Node gives it, both of
       which a module that is only loaded still has to carry: an importer that catches reads the
       error, and one that does not is written as the report, not as a header and a stack. */
    /* An error Node raises with no code -- a module that does not compile -- carries none, so the
       property is left off it entirely rather than put there holding undefined. */
    const extras: string[] = [];
    if (info.code !== undefined && info.code !== '') extras.push(`code: ${JSON.stringify(info.code)}`);
    if (info.whole !== undefined) extras.push(`__owcWhole: ${JSON.stringify(info.whole)}`);
    const marked = extras.length === 0 ? built : `Object.assign(${built}, { ${extras.join(', ')} })`;
    const stacked = info.stack === undefined ? marked
        : `(function (e) { try { Object.defineProperty(e, 'stack',`
            + ` { value: ${JSON.stringify(info.stack)}, configurable: true }); } catch (x) {} return e; }(${marked}))`;
    return source + `throw ${stacked};\n`;
}

/** Whether a specifier is a `data:` URL: the scheme is read case-insensitively, as a URL's is. */
function isDataUrl(specifier: string): boolean {
    return specifier.length >= 5 && specifier.slice(0, 5).toLowerCase() === 'data:';
}

/** The media type of a data URL -- everything between the scheme and the first comma. */
function dataUrlMediaType(url: string): string {
    return url.slice(url.indexOf(':') + 1, url.indexOf(',')).split(';')[0].trim().toLowerCase();
}

/** The media types Node loads a data URL as a JavaScript module for. */
const DATA_MODULE_MEDIA_TYPES = new Set(['text/javascript', 'application/javascript']);

/**
 * Why Node loads no module from a `data:` URL, or undefined when it does. A URL with no comma is
 * not one at all; a media type Node has no loader for -- an empty one included, which Node names
 * `null` -- is ERR_UNKNOWN_MODULE_FORMAT; and JSON without `with { type: 'json' }` is
 * ERR_IMPORT_ATTRIBUTE_MISSING, the same error a .json file without it raises.
 */
function dataUrlFailure(specifier: string, missingAttribute: boolean): { code: string; ctor: string; message: string } | undefined {
    if (specifier.indexOf(',') < 0) return { code: 'ERR_INVALID_URL', ctor: 'TypeError', message: 'Invalid URL' };
    const mediaType = dataUrlMediaType(specifier);
    /* An empty media type is one Node has no loader for either, and it names it `null`. */
    const known = DATA_MODULE_MEDIA_TYPES.has(mediaType) || mediaType === 'application/json';
    if (!known) {
        return {
            code: 'ERR_UNKNOWN_MODULE_FORMAT',
            ctor: 'RangeError',
            message: `Unknown module format: ${mediaType === '' ? 'null' : mediaType} for URL ${specifier}`,
        };
    }
    if (mediaType === 'application/json' && missingAttribute) {
        return {
            code: 'ERR_IMPORT_ATTRIBUTE_MISSING',
            ctor: 'TypeError',
            message: `Module "${specifier}" needs an import attribute of "type: json"`,
        };
    }
    return undefined;
}

/** A URL scheme no ESM loader can read, as Node names it; undefined for a path, a relative specifier or file, data and node. */
function unsupportedScheme(spec: string): string | undefined {
    const match = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(spec);
    if (match === null) return undefined;
    const scheme = match[1].toLowerCase();
    return scheme === 'file' || scheme === 'data' || scheme === 'node' ? undefined : scheme + ':';
}

function toFileUrl(file: string): string {
    return 'file://' + encodeURI(file).replace(/\?/g, '%3F').replace(/#/g, '%23');
}

/**
 * Splits a module name into the file it is read from and the query and fragment that make it its
 * own module. The path is escaped by escapePathChars, so the first '?' or '#' begins the suffix and
 * the text before it is the file's name.
 */
function splitModuleName(moduleName: string): { path: string; suffix: string } {
    const cut = moduleName.search(/[?#]/);
    const before = cut < 0 ? moduleName : moduleName.slice(0, cut);
    return { path: unescapePathChars(before), suffix: cut < 0 ? '' : moduleName.slice(cut) };
}

/** Escapes the characters that would otherwise read as the start of a query or a fragment, and the
 *  escape character itself, so what comes back is the path exactly as it stands. */
function escapePathChars(path: string): string {
    return path.replace(/%/g, '%25').replace(/\?/g, '%3F').replace(/#/g, '%23');
}

/** The inverse, read in this order so a path that itself holds '%3F' comes back unchanged. */
function unescapePathChars(path: string): string {
    return path.replace(/%3F/gi, '?').replace(/%23/gi, '#').replace(/%25/gi, '%');
}

/**
 * Export names of a CommonJS source, with the shapes cjs-module-lexer detects: exports.x = and
 * exports['x'] =, module.exports = { a, b: c, 'd': e, ...require('x') }, module.exports = require('x'),
 * Object.defineProperty(exports, 'x', { value } | { get returning an identifier }), and the
 * __exportStar / __export re-exports TypeScript emits.
 */
function scanCjsExports(src: string): CjsExportScan {
    const names = new Set<string>();
    const reexports: string[] = [];
    if (!/exports|__export/.test(src)) return { names, reexports };
    const t = tokenizeJs(src);

    // j is the `exports` token: exports.name = ... or exports['name'] = ...
    const addAssigned = (j: number): void => {
        const nameTok = t[j + 2];
        if (isPunc(t[j + 1], '.') && nameTok?.t === 'id' && isPunc(t[j + 3], '=')) {
            names.add(nameTok.v);
        } else if (isPunc(t[j + 1], '[') && nameTok?.t === 'str' && isPunc(t[j + 3], ']') && isPunc(t[j + 4], '=')) {
            names.add(cookString(nameTok));
        }
    };

    // module.exports = { ... }: entries are read until the first one that is not a plain export
    const scanLiteral = (start: number): void => {
        let k = start;
        for (;;) {
            const tok = t[k];
            if (tok === undefined) return;
            if (tok.t === 'id') {
                k++;
                if (isPunc(t[k], ':')) {
                    k++;
                    if (t[k]?.t !== 'id') return;
                    k++;
                }
                names.add(tok.v);
            } else if (isPunc(tok, '...')) {
                if (isId(t[k + 1], 'require') && isPunc(t[k + 2], '(') && t[k + 3]?.t === 'str' && isPunc(t[k + 4], ')')) {
                    reexports.push(cookString(t[k + 3]));
                    k += 5;
                } else if (t[k + 1]?.t === 'id') {
                    k += 2;
                } else {
                    return;
                }
            } else if (tok.t === 'str') {
                k++;
                if (isPunc(t[k], ':')) {
                    k++;
                    if (t[k]?.t !== 'id') return;
                    k++;
                    names.add(cookString(tok));
                }
            } else {
                return;
            }
            if (t[k] === undefined || !isPunc(t[k], ',')) return;
            k++;
        }
    };

    // Object.defineProperty(exports, 'name', { ... }) where `open` is the call's parenthesis
    const scanDefine = (open: number): void => {
        let k = open + 1;
        if (isId(t[k], 'exports')) {
            k += 1;
        } else if (isId(t[k], 'module') && isPunc(t[k + 1], '.') && isId(t[k + 2], 'exports')) {
            k += 3;
        } else {
            return;
        }
        if (!isPunc(t[k], ',') || t[k + 1]?.t !== 'str' || !isPunc(t[k + 2], ',') || !isPunc(t[k + 3], '{')) return;
        const name = cookString(t[k + 1]);
        const close = matchingClose(t, k + 3);
        if (close < 0) return;
        let depth = 0;
        let detected = false;
        for (let m = k + 4; m < close && !detected; m++) {
            const tok = t[m];
            if (tok.t === 'punc') {
                if (tok.v === '(' || tok.v === '[' || tok.v === '{') depth++;
                else if (tok.v === ')' || tok.v === ']' || tok.v === '}') depth--;
                continue;
            }
            if (depth !== 0 || tok.t !== 'id') continue;
            if (tok.v === 'value' && isPunc(t[m + 1], ':')) {
                detected = true;
            } else if (tok.v === 'get' && (isPunc(t[m + 1], ':') || isPunc(t[m + 1], '('))) {
                for (let g = m + 1; g < close; g++) {
                    const gt = t[g];
                    if (isId(gt, 'return') && t[g + 1]?.t === 'id' && t[g + 1].v !== 'function') {
                        detected = true;
                        break;
                    }
                    if (isPunc(gt, '=>') && t[g + 1]?.t === 'id' && t[g + 1].v !== 'function') {
                        detected = true;
                        break;
                    }
                }
            }
        }
        if (detected) names.add(name);
    };

    for (let i = 0; i < t.length; i++) {
        const tok = t[i];
        if (tok.t !== 'id') continue;
        if (tok.v === '__exportStar' || tok.v === '__export') {
            if (isPunc(t[i + 1], '(') && isId(t[i + 2], 'require') && isPunc(t[i + 3], '(') && t[i + 4]?.t === 'str') {
                reexports.push(cookString(t[i + 4]));
            }
            continue;
        }
        if (isPunc(t[i - 1], '.') || isPunc(t[i - 1], '?.')) continue;
        if (tok.v === 'exports') {
            addAssigned(i);
        } else if (tok.v === 'module' && isPunc(t[i + 1], '.') && isId(t[i + 2], 'exports')) {
            if (isPunc(t[i + 3], '=')) {
                if (isId(t[i + 4], 'require') && isPunc(t[i + 5], '(') && t[i + 6]?.t === 'str' && isPunc(t[i + 7], ')')) {
                    reexports.push(cookString(t[i + 6]));
                } else if (isPunc(t[i + 4], '{')) {
                    scanLiteral(i + 5);
                }
            } else {
                addAssigned(i + 2);
            }
        } else if (tok.v === 'Object' && isPunc(t[i + 1], '.') && isId(t[i + 2], 'defineProperty') && isPunc(t[i + 3], '(')) {
            scanDefine(i + 3);
        }
    }
    return { names, reexports };
}

/** Runs a synchronous capability now. Undefined when its handler returns a promise: the work has started and cannot be awaited here. */
function invokeNow(op: string, argsJson: string, context: CapabilityContext): CapabilityEnvelope | undefined {
    const handler = CAPABILITIES[op];
    if (!handler) return errorEnvelope(Object.assign(new Error(`unknown capability ${op}`), { code: 'ERR_UNKNOWN_CAPABILITY' }));
    let value: unknown;
    try {
        value = handler(JSON.parse(argsJson), context);
    } catch (error) {
        return errorEnvelope(error);
    }
    if (value instanceof Promise) {
        value.catch(() => undefined);
        return undefined;
    }
    return { ok: true, value: value === undefined ? null : value };
}

/** The node runner behind child_process.spawnSync: a NodeProcess run to completion inside the caller's capability call. */
function runNodeSync(request: SyncChildRequest): SyncChildResult {
    // NodeProcess keeps its NetworkManager and never reads it; a synchronous child reaches the network through services
    const child = new NodeProcess(
        request.pid,
        request.file,
        request.args,
        request.fileSystem,
        undefined as unknown as NetworkManager,
        request.services,
        request.parentPid,
        request.cwd,
        request.env,
        request.evalSource,
        request.flagAnswer,
        request.quickJs,
        { execArgv: [] }
    );
    /* The `timeout` of a spawnSync: a child that never calls the host holds the host thread inside
       this very call, so the pump's own deadline check never runs and only the interrupt handler can
       end it. Handing the bound to the handler is what makes the run answer ETIMEDOUT on time. */
    child.armKillDeadline(request.timeoutMs, request.killSignal);
    let stdout = '';
    let stderr = '';
    child.addEventListener(ProcessEvent.MESSAGE, (data: { stdout?: string; stderr?: string }) => {
        if (data.stdout !== undefined) stdout += data.stdout;
        if (data.stderr !== undefined) stderr += data.stderr;
    });
    const deadline = request.timeoutMs > 0 ? performance.now() + request.timeoutMs : Infinity;
    const run = child.runToCompletionSync(deadline, request.killSignal);
    return { status: run.status, signal: run.signal, stdout, stderr, timedOut: run.timedOut, blocked: run.blocked };
}

nodeSyncRunner.run = runNodeSync;
