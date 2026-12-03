import { QuickJSContext, QuickJSHandle } from 'quickjs-emscripten';
import { IFileSystem } from '../../../../filesystem';
import { NodeResolver, ResolveMode, dirnameOf } from './resolver';
import { base64ToBytes, bytesToBase64 } from '../../../../utils/bytes';
import { BytesCapabilityEnvelope, CapabilityEnvelope, MAX_BYTES_OUT_ARGS, MAX_BYTES_OUT_PAYLOAD } from './capabilities/types';
import type { MaybeAsync } from './capabilities/dispatch';
import { installWasmBridge } from './wasm-host';

import { getAsyncLowering } from './async-lowering';
import { patchSource } from './source-patches';

export interface HostBridgeDeps {
    fileSystem: IFileSystem;
    resolver: NodeResolver;
    pid: number;
    argv: string[];
    env: Record<string, string>;
    /** Whether this process compiles its modules with their async functions lowered (see async-lowering). */
    lowerAsync?: boolean;
    /**
     * Publishes the environment the guest has made its own back to the host, so a child this process
     * spawns inherits it: `process.env.X = v` at run time is a change to this process's environment,
     * and on the host a later spawn hands that value down. `setEnvJSON` is the guest's side of it.
     */
    setEnv: (json: string) => void;
    cwd: () => string;
    /** Changes the process's working directory; returns '' or an fs error code. */
    chdir: (path: string) => string;
    now: () => number;
    emitStdout: (text: string) => void;
    emitStderr: (text: string) => void;
    exit: (code: number) => void;
    setTimer: (id: number, ms: number) => void;
    clearTimer: (id: number) => void;
    /**
     * Synchronous capability call; returns an envelope -- or a promise of one, when the capability has
     * to wait on host work of its own and the guest is meant to suspend on it. QuickJS hands a promise
     * a host function returns to Asyncify, which unwinds the guest's stack and rewinds it when the
     * promise settles, so the guest stays inside the statement that called.
     */
    capability: (op: string, argsJson: string) => MaybeAsync<CapabilityEnvelope>;
    /**
     * Synchronous capability call over the binary channel: `bytes` is the payload, taken straight out
     * of the guest heap, so nothing encodes or decodes it. The JSON arguments carry metadata only.
     */
    capabilityBytes: (op: string, argsJson: string, bytes: Uint8Array) => CapabilityEnvelope;
    /**
     * A capability whose payload AND answer are bytes. Success must come back as an ArrayBuffer the
     * guest can read without a codec; failure comes back as the ordinary JSON error envelope string.
     */
    capabilityBytesOut: (op: string, argsJson: string, bytes: Uint8Array) => BytesCapabilityEnvelope;
    /** Asynchronous capability; the guest's pending operation `opId` is settled later. */
    startOperation: (op: string, argsJson: string, opId: number) => void;
    holdRef: (delta: number) => void;
    /**
     * Registers work that must run before the context is freed: a handle the host still holds then
     * keeps its object alive, and QuickJS asserts on the objects still live when the runtime is freed.
     */
    onTeardown: (dispose: () => void) => void;
    /** Evaluates an ES module synchronously for require(); returns '' or the failure text. */
    loadEsm: (file: string, token: number) => string;
    /**
     * Called once when a program registers module customization hooks, so the host knows there is a
     * resolve and a load hook to ask on every resolution from then on. A program that registers none
     * pays nothing for them.
     */
    onHooksChanged: () => void;
    /**
     * Called on every call the guest makes into the host. A guest that reaches the host is not
     * running a runaway loop, so the runaway guard's clock starts again here.
     */
    onHostCall?: () => void;
    /**
     * The column host node names for a frame of the source of `path` at `line`, which is not the
     * column this engine names: V8 names the start of a call -- the `new` of a construct, the
     * property a call is read off, the name of a plain one -- where the engine names the parenthesis
     * behind the callee. The start is read out of the source of that line, which is the host's to
     * read, and a line no source stands behind is answered with the column it was given.
     */
    columnOf: (path: string, line: number, column: number) => number;
}

class FsCodeError extends Error {
    constructor(readonly code: string) {
        super(code);
    }
}

/**
 * How many cpus the machine running the container has, which is what `os.cpus()` and
 * `os.availableParallelism()` count. A container is not given cpus of its own: it sees the ones
 * under it, and `navigator.hardwareConcurrency` is the number both a browser worker and a host
 * Node process answer. One is the floor when neither will say.
 */
const CPU_COUNT: number = (() => {
    const nav = (globalThis as { navigator?: { hardwareConcurrency?: unknown } }).navigator;
    const n = nav === undefined ? undefined : nav.hardwareConcurrency;
    return typeof n === 'number' && n > 0 && isFinite(n) ? Math.floor(n) : 1;
})();

/** getRandomValues will not fill more than this in one call; a bigger ask is chunked. */
const RANDOM_CHUNK = 65536;

/**
 * Builds the `host` object the guest bootstrap receives. Every function returns a
 * fresh handle (quickjs-emscripten disposes returned handles) and reports fs
 * failures as an error code string, which the guest turns into a Node-style error.
 */
export function installHostBridge(context: QuickJSContext, deps: HostBridgeDeps): QuickJSHandle {
    const host = context.newObject();
    const errorMessage = (error: QuickJSHandle): string => {
        const handle = context.getProp(error, 'message');
        const message = context.typeof(handle) === 'string' ? context.getString(handle) : '';
        handle.dispose();
        return message;
    };
    const lowersHere = deps.lowerAsync === true;
    const define = (name: string, impl: (...args: QuickJSHandle[]) => QuickJSHandle) => {
        const fn = context.newFunction(name, (...args: QuickJSHandle[]) => {
            deps.onHostCall?.();
            return impl(...args);
        });
        context.setProp(host, name, fn);
        fn.dispose();
    };
    /**
     * The one host call that can suspend. QuickJS takes a promise a host function returns as a request
     * to unwind: `newAsyncifiedFunction` is `newFunction` at runtime, and its type admits only a
     * function that always promises, which would suspend on every call. This one promises only when
     * the capability does, so the ordinary synchronous answer stays synchronous.
     */
    const defineSuspendable = (name: string, impl: (...args: QuickJSHandle[]) => QuickJSHandle | Promise<QuickJSHandle>) => {
        const asyncified = context as unknown as {
            newFunction(name: string, impl: (...args: QuickJSHandle[]) => QuickJSHandle | Promise<QuickJSHandle>): QuickJSHandle;
        };
        const fn = asyncified.newFunction(name, (...args: QuickJSHandle[]) => {
            deps.onHostCall?.();
            return impl(...args);
        });
        context.setProp(host, name, fn);
        fn.dispose();
    };
    const text = (handle: QuickJSHandle) => context.getString(handle);
    const nullable = (value: string | undefined | null) => (value === undefined || value === null ? context.null : context.newString(value));
    /*
     * The file system under this bridge has an errno class of its own -- ZenFS's `ErrnoError`, which
     * the device mount raises when a name is made in `/dev`, a device is moved or removed, or a
     * device that takes no write is written -- and every one of those used to reach the guest as
     * `EIO`, so `mkdirSync('/dev/sub')` reported EIO where a host reports EPERM. A code the file
     * system itself named is the code to report; EIO is for an error that named none at all, and the
     * errno shape is what tells the two apart from a JavaScript error carrying some other `code`.
     */
    const fsCodeOf = (error: unknown): string => {
        if (error instanceof FsCodeError) return error.code;
        const code = (error as { code?: unknown } | null | undefined)?.code;
        return typeof code === 'string' && /^E[A-Z][A-Z0-9]*$/.test(code) ? code : 'EIO';
    };
    const guardFs = (action: () => void): string => {
        try {
            action();
            return '';
        } catch (error) {
            return fsCodeOf(error);
        }
    };
    const requireParentDirectory = (file: string) => {
        if (deps.fileSystem.statPath(dirnameOf(file))?.type !== 'dir') throw new FsCodeError('ENOENT');
    };

    define('resolve', (specifier, fromDir, mode) => {
        const found = deps.resolver.resolve(text(specifier), text(fromDir), text(mode) as ResolveMode);
        return context.newString(found ?? '');
    });
    /* Why a resolve that found nothing found nothing, as JSON, or '' for a plain missing module.
       require() of a subpath no "exports" map defines throws ERR_PACKAGE_PATH_NOT_EXPORTED in Node,
       not MODULE_NOT_FOUND, and Node names the path that map named rather than the specifier. */
    define('resolveFailure', (specifier, fromDir, mode) => {
        const detail = deps.resolver.resolveDetailed(text(specifier), text(fromDir), text(mode) as ResolveMode);
        return context.newString(detail.kind === 'file' ? '' : JSON.stringify(detail));
    });
    /* The URL import.meta.resolve reports, or '' when the specifier names no URL at all. It does
       not look at the file system, the way Node's does not: './nope.mjs' names a URL whether or not
       the file is there. */
    define('resolveMeta', (specifier, fromDir) => {
        const url = deps.resolver.resolveUrlForMeta(text(specifier), text(fromDir));
        return context.newString(url ?? '');
    });
    /* Only the CommonJS loader asks, so this is the require answer: a name whose extension the
       loader does not know is detected here, the way require's fallback to the `.js` handler does. */
    define('isESM', (file) => (deps.resolver.isESM(text(file), true) ? context.true : context.false));
    define('readText', (path) => nullable(safeRead(() => deps.fileSystem.readFile(text(path)))));
    define('readBase64', (path) => nullable(safeRead(() => {
        const bytes = deps.fileSystem.readBytes(text(path));
        return bytes ? bytesToBase64(bytes) : undefined;
    })));
    /*
     * The same bytes as a guest ArrayBuffer: `newArrayBuffer` copies them into the guest heap once, in place of a
     * base64 encode here and a decode loop in the guest engine, which cost about 2 ms per KB in the direction that
     * matters. Null when there is nothing to read, as readBase64 answers.
     */
    define('readBytes', (path) => {
        const bytes = safeRead(() => deps.fileSystem.readBytes(text(path)));
        if (!bytes) return context.null;
        const whole = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
            ? bytes.buffer as ArrayBuffer
            : bytes.slice().buffer as ArrayBuffer;
        return context.newArrayBuffer(whole);
    });
    /** The bytes of a guest ArrayBuffer, copied out of the guest heap into a host buffer the file system may keep. */
    const bytesOf = (handle: QuickJSHandle): Uint8Array => {
        const lifetime = context.getArrayBuffer(handle);
        const copy = new Uint8Array(lifetime.value.length);
        copy.set(lifetime.value);
        lifetime.dispose();
        return copy;
    };
    define('writeBytes', (path, data, mode) => {
        const bytes = bytesOf(data);
        return context.newString(guardFs(() => {
            const file = text(path);
            requireParentDirectory(file);
            if (deps.fileSystem.statPath(file)?.type === 'dir') throw new FsCodeError('EISDIR');
            deps.fileSystem.writeBytes(file, bytes, optionalMode(mode));
        }));
    });
    define('appendBytes', (path, data, mode) => {
        const bytes = bytesOf(data);
        return context.newString(guardFs(() => {
            const file = text(path);
            if (deps.fileSystem.statPath(file)?.type === 'dir') throw new FsCodeError('EISDIR');
            if (deps.fileSystem.appendBytes) {
                deps.fileSystem.appendBytes(file, bytes, optionalMode(mode));
                return;
            }
            const existing = deps.fileSystem.readBytes(file) ?? new Uint8Array(0);
            const merged = new Uint8Array(existing.length + bytes.length);
            merged.set(existing, 0);
            merged.set(bytes, existing.length);
            deps.fileSystem.writeBytes(file, merged, optionalMode(mode));
        }));
    });
    define('statJSON', (path) => nullable(safeRead(() => {
        const stat = deps.fileSystem.statPath(text(path));
        return stat ? JSON.stringify(stat) : undefined;
    })));
    define('readdirJSON', (path) => context.newString(JSON.stringify(deps.fileSystem.readdirNames(text(path)) ?? [])));
    /*
     * The file system's count of changes, or -1 when it keeps none. The guest keeps the directories it has found searchable only
     * while this number is what it was when it looked, so a mode, a name or a link changed from outside this guest -- another
     * process, the shell, the host -- is seen at once and not after a timer.
     */
    define('changeCount', () => context.newNumber(typeof deps.fileSystem.changeCount === 'number' ? deps.fileSystem.changeCount : -1));
    /*
     * The mode a new name is created with, when the guest asked for one. Node masks a mode with the
     * process umask and applies it only when the name is created, never to one already there, and
     * the guest has already done the masking; a call that names no mode leaves the file system's
     * own default alone.
     */
    const optionalMode = (handle: QuickJSHandle): number | undefined => {
        if (handle === undefined) return undefined;
        const value = context.dump(handle);
        return typeof value === 'number' ? value : undefined;
    };
    define('writeBase64', (path, data, mode) => context.newString(guardFs(() => {
        const file = text(path);
        requireParentDirectory(file);
        if (deps.fileSystem.statPath(file)?.type === 'dir') throw new FsCodeError('EISDIR');
        deps.fileSystem.writeBytes(file, base64ToBytes(text(data)), optionalMode(mode));
    })));
    /*
     * The append half of the pair: the guest sends only the bytes to add, and the file system puts
     * them after the ones already there. Without it the guest read the file back and wrote the
     * whole of it, so an append cost the file's whole size and a log that grows by appends took
     * minutes where a host takes milliseconds.
     */
    define('appendBase64', (path, data, mode) => context.newString(guardFs(() => {
        const file = text(path);
        if (deps.fileSystem.statPath(file)?.type === 'dir') throw new FsCodeError('EISDIR');
        const bytes = base64ToBytes(text(data));
        if (deps.fileSystem.appendBytes) {
            deps.fileSystem.appendBytes(file, bytes, optionalMode(mode));
            return;
        }
        const existing = deps.fileSystem.readBytes(file) ?? new Uint8Array(0);
        const merged = new Uint8Array(existing.length + bytes.length);
        merged.set(existing, 0);
        merged.set(bytes, existing.length);
        deps.fileSystem.writeBytes(file, merged, optionalMode(mode));
    })));
    /* A symlink the guest made is a name in the file system, so resolution has to be told where
       it points: the guest's own table lives in another realm and the resolver reads this one. */
    define('setSymlink', (target, linkPath) => context.newString(guardFs(() => {
        deps.fileSystem.setSymlink?.(text(target), text(linkPath));
    })));
    define('mkdir', (path, mode) => context.newString(guardFs(() => {
        deps.fileSystem.createDirectory(text(path), optionalMode(mode));
    })));
    define('rm', (path, recursive) => context.newString(guardFs(() => {
        const file = text(path);
        const recursiveRemoval = context.dump(recursive) === true;
        if (!recursiveRemoval && deps.fileSystem.statPath(file)?.type === 'dir' && (deps.fileSystem.readdirNames(file)?.length ?? 0) > 0) {
            throw new FsCodeError('ENOTEMPTY');
        }
        deps.fileSystem.removePath(file, recursiveRemoval);
    })));
    define('rename', (from, to) => context.newString(guardFs(() => {
        deps.fileSystem.renamePath(text(from), text(to));
    })));

    define('cwd', () => context.newString(deps.cwd()));
    /**
     * process.chdir: the working directory lives on the host, so the guest asks for the change
     * and gets back '' or the error code Node would report (ENOENT, ENOTDIR).
     */
    define('chdir', (path) => context.newString(deps.chdir(text(path))));
    define('pid', () => context.newNumber(deps.pid));
    define('argvJSON', () => context.newString(JSON.stringify(deps.argv)));
    define('envJSON', () => context.newString(JSON.stringify(deps.env)));
    /**
     * The guest's environment, written back: `process.env.X = v` (and `delete process.env.X`) lands
     * here, on the object `envJSON` hands out and on the process's own record of it, which is what a
     * spawn reads. A child therefore inherits the environment its parent has at the moment it is
     * spawned, as it does on the host, rather than the one the container booted with.
     */
    define('setEnvJSON', (json) => {
        const next: Record<string, string> = JSON.parse(text(json));
        for (const name of Object.keys(deps.env)) delete deps.env[name];
        Object.assign(deps.env, next);
        deps.setEnv(text(json));
        return context.undefined;
    });
    define('now', () => context.newNumber(deps.now()));
    /**
     * One frame's column, moved onto the character V8 would have named. A stack a program reads for
     * itself -- `err.stack`, `Error.captureStackTrace` -- is built on the guest's side, so its frames
     * are the ones the host's own report never passes through, and the host is asked here for the
     * column it would have written over them.
     */
    define('columnOf', (pathArg, lineArg, columnArg) =>
        context.newNumber(deps.columnOf(text(pathArg), context.getNumber(lineArg), context.getNumber(columnArg))));
    define('cpuCount', () => context.newNumber(CPU_COUNT));
    define('randomBase64', (size) => {
        /* getRandomValues refuses more than 64 KiB at a call, so a larger ask is filled in pieces. */
        const total = context.getNumber(size);
        const bytes = new Uint8Array(total);
        for (let at = 0; at < total; at += RANDOM_CHUNK) {
            crypto.getRandomValues(bytes.subarray(at, Math.min(at + RANDOM_CHUNK, total)));
        }
        return context.newString(bytesToBase64(bytes));
    });
    define('stdout', (chunk) => {
        deps.emitStdout(text(chunk));
        return context.undefined;
    });
    define('stderr', (chunk) => {
        deps.emitStderr(text(chunk));
        return context.undefined;
    });
    define('exit', (code) => {
        deps.exit(context.getNumber(code));
        return context.undefined;
    });
    define('setTimer', (id, ms) => {
        deps.setTimer(context.getNumber(id), context.getNumber(ms));
        return context.undefined;
    });
    define('clearTimer', (id) => {
        deps.clearTimer(context.getNumber(id));
        return context.undefined;
    });
    /**
     * A synchronous capability. One that answers a promise instead of an envelope has host work of its
     * own to wait for, and the promise is handed to QuickJS as this function's result: Asyncify unwinds
     * the guest's stack there and rewinds it when the promise settles, so the guest stays inside the
     * statement that called and sees the envelope as the call's own answer.
     */
    defineSuspendable('cap', (op, args) => {
        const envelope = deps.capability(text(op), text(args));
        if (envelope instanceof Promise) {
            return envelope.then((settled) => context.newString(JSON.stringify(settled)));
        }
        return context.newString(JSON.stringify(envelope));
    });
    /**
     * The binary channel. The third argument is a guest ArrayBuffer: `getArrayBuffer` hands back a
     * view over the bytes the runtime copied out of the guest heap, and it is freed with its
     * lifetime, so the payload is copied into a host buffer here -- the one copy this direction pays,
     * in place of a base64 encode in the guest and a decode on this side.
     */
    define('capBytes', (op, args, bytes) => {
        const lifetime = context.getArrayBuffer(bytes);
        const view = lifetime.value;
        const copy = new Uint8Array(view.length);
        copy.set(view);
        lifetime.dispose();
        return context.newString(JSON.stringify(deps.capabilityBytes(text(op), text(args), copy)));
    });
    /**
     * The same binary channel with a binary answer. The payload is copied out of the guest heap once;
     * on success `newArrayBuffer` copies the answer into the guest heap once. Both copies are typed
     * arrays, not strings, so a 16 KiB TLS record no longer crosses the boundary as base64 in JSON.
     * Failure is a JSON string, which the guest helper turns back into an Error.
     */
    define('capBytesOut', (op, args, bytes) => {
        const lifetime = context.getArrayBuffer(bytes);
        const view = lifetime.value;
        /* Bound the allocation BEFORE copying out of the guest heap: an unbounded new Uint8Array
           here would let any caller of the binary channel ask the host for an arbitrary heap
           allocation, whatever the capability later decides. */
        if (view.length > MAX_BYTES_OUT_PAYLOAD) {
            lifetime.dispose();
            return context.newString(JSON.stringify({
                ok: false,
                code: 'ERR_TLS_INVALID_ARG',
                message: 'binary capability payload exceeds the size limit'
            }));
        }
        const copy = new Uint8Array(view.length);
        copy.set(view);
        lifetime.dispose();
        /* The JSON metadata is small by contract (algorithm, key, nonce, AAD). Bound it as well
           so a guest cannot make JSON.parse allocate an unbounded string either. */
        const argsJson = text(args);
        if (argsJson.length > MAX_BYTES_OUT_ARGS) {
            return context.newString(JSON.stringify({
                ok: false,
                code: 'ERR_TLS_INVALID_ARG',
                message: 'binary capability arguments exceed the size limit'
            }));
        }
        const envelope = deps.capabilityBytesOut(text(op), argsJson, copy);
        if (!envelope.ok) return context.newString(JSON.stringify(envelope));
        const whole = envelope.bytes.byteOffset === 0 && envelope.bytes.byteLength === envelope.bytes.buffer.byteLength
            ? envelope.bytes.buffer as ArrayBuffer
            : envelope.bytes.slice().buffer as ArrayBuffer;
        return context.newArrayBuffer(whole);
    });
    define('start', (op, args, opId) => {
        deps.startOperation(text(op), text(args), context.getNumber(opId));
        return context.undefined;
    });
    /**
     * Compiles one CommonJS module body into its wrapper function. The host compiles it rather
     * than an in-guest eval so the engine records `file` as the script name: eval'd code is named
     * `<input>`, which leaves every module's stack frames without a path and breaks packages that
     * find their binary from a stack frame (`bindings`, and anything built on it). Returns the
     * wrapper, or the compile failure's message as a string when the source does not parse.
     */
    define('compileCjs', (src, file) => {
        const name = text(file);
        /* A `.ts` is compiled as the source Node compiles: its types are erased first, in require()
           as in import. Every other name is compiled exactly as it was written. */
        const body = patchSource(name, deps.resolver.stripTypes(text(src), name));
        const wrapped = '(function (exports, require, module, __filename, __dirname) {' + body + '\n})';
        const lowering = lowersHere ? getAsyncLowering() : undefined;
        const lowered = lowering === undefined ? wrapped : lowering.lowerModule(wrapped, name);
        let result = context.evalCode(lowered, name, { type: 'global' });
        if (result.error && lowered !== wrapped) {
            /* The engine refused the lowered text: run the module as it was written, which keeps the
               module working and only costs the context its await continuations -- and say so, because
               one such module on the path of a request is where the request's state is lost. A module the
               engine refuses as it was written too is not the lowering's: the guest rewrites it and asks again. */
            const reason = errorMessage(result.error);
            result.error.dispose();
            result = context.evalCode(wrapped, name, { type: 'global' });
            if (!result.error) lowering?.refused(wrapped, name, reason);
        }
        if (result.error) {
            const messageHandle = context.getProp(result.error, 'message');
            const message = context.typeof(messageHandle) === 'string' ? context.getString(messageHandle) : '';
            messageHandle.dispose();
            result.error.dispose();
            return context.newString(message);
        }
        return result.value;
    });
    /**
     * Compiles the body of a `new Function(...)` call into a function. The host compiles it for the
     * same reason it compiles a CommonJS body, and for one more: the engine names eval'd code
     * `<input>`, and a dynamic import written in a body with no path of its own is resolved from the
     * working directory, where Node resolves it from the file that created the function -- which is
     * why prettier's bin, whose `import()` sits in a `new Function` body, looked for its CLI in
     * `/internal/legacy-cli.mjs`. Returns the function, or the compile failure's message as a string.
     */
    define('compileFunction', (src, file) => {
        const source = text(src);
        const lowering = lowersHere ? getAsyncLowering() : undefined;
        const lowered = lowering === undefined ? source : lowering.lowerModule(source, text(file));
        let result = context.evalCode(lowered, text(file), { type: 'global' });
        if (result.error && lowered !== source) {
            const reason = errorMessage(result.error);
            result.error.dispose();
            result = context.evalCode(source, text(file), { type: 'global' });
            if (!result.error) lowering?.refused(source, text(file), reason);
        }
        if (result.error) {
            const messageHandle = context.getProp(result.error, 'message');
            const message = context.typeof(messageHandle) === 'string' ? context.getString(messageHandle) : '';
            messageHandle.dispose();
            result.error.dispose();
            return context.newString(message);
        }
        return result.value;
    });
    /* A direct `eval(code)` in a lowered module asks for its code here first, so an async function
       built from a string keeps its await continuations the way a module's do. */
    define('lowerEval', (code) => {
        const source = text(code);
        const lowering = lowersHere ? getAsyncLowering() : undefined;
        return context.newString(lowering === undefined ? source : lowering.lowerEval(source));
    });
    define('esmLoad', (file, token) => context.newString(deps.loadEsm(text(file), context.getNumber(token))));
    /* Module customization hooks: the guest has just been given a resolve hook, a load hook or both,
       and from here every resolution and every load asks it. */
    define('hooksChanged', () => {
        deps.onHooksChanged();
        return context.undefined;
    });
    define('ref', (delta) => {
        deps.holdRef(context.getNumber(delta));
        return context.undefined;
    });

    // WebAssembly: the guest engine has none, so modules compile and run here.
    const wasm = installWasmBridge(context);
    context.setProp(host, 'wasm', wasm.api);
    deps.onTeardown(wasm.dispose);
    wasm.api.dispose();

    return host;
}

function safeRead<T>(read: () => T | undefined): T | undefined {
    try {
        return read();
    } catch {
        return undefined;
    }
}

