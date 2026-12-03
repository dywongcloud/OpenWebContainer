/*
 * Witness for the bridge-level size bound on the binary-answer channel. Installs the real
 * host bridge against a minimal mock QuickJS context, then calls the real capBytesOut host
 * function with an oversize guest ArrayBuffer. The capability must not be reached.
 */
import { installHostBridge } from '../src/process/executors/node/runtime/host-bridge.ts';
import { MAX_BYTES_OUT_ARGS, MAX_BYTES_OUT_PAYLOAD } from '../src/process/executors/node/runtime/capabilities/types.ts';

type Impl = (...args: unknown[]) => unknown;
const impls = new Map<string, Impl>();
const handle = (value: unknown) => ({ value, dispose() { /* mock handle */ } });
const mockContext = {
    newObject: () => handle({}),
    newFunction: (name: string, fn: Impl) => { impls.set(name, fn); return handle(fn); },
    setProp: () => undefined,
    getString: (h: { value: unknown }) => String(h.value),
    getNumber: (h: { value: unknown }) => Number(h.value),
    getProp: () => handle(undefined),
    typeof: () => 'string',
    dump: (h: { value: unknown }) => h.value,
    newString: (s: string) => handle(s),
    newNumber: (n: number) => handle(n),
    newArrayBuffer: (b: ArrayBuffer) => handle(b),
    getArrayBuffer: (h: { value: unknown }) => ({ value: h.value, dispose() { /* mock lifetime */ } }),
    evalCode: () => handle(''),
    null: handle(null),
    undefined: handle(undefined),
    true: handle(true),
    false: handle(false),
};

let reached = 0;
const envelope = { ok: true as const, bytes: new Uint8Array(1) };
installHostBridge(mockContext as never, {
    capabilityBytesOut: () => { reached += 1; return envelope; },
    onTeardown: () => undefined,
} as never);

const capBytesOut = impls.get('capBytesOut');
if (typeof capBytesOut !== 'function') throw new Error('capBytesOut was not installed');
const op = handle('tls.aead.sealBytes');
const args = handle('{}');
const tooBig = handle(new Uint8Array(MAX_BYTES_OUT_PAYLOAD + 1));
const answer = capBytesOut(op, args, tooBig) as { value: unknown };
const parsed = JSON.parse(String(answer.value));
if (parsed.ok !== false || parsed.code !== 'ERR_TLS_INVALID_ARG' || reached !== 0) {
    throw new Error('oversize payload was not refused at the bridge: ' + JSON.stringify(parsed) + ' reached=' + reached);
}
console.log('CHECK PASS the bridge refuses an oversize binary payload before copying it -- code=' + parsed.code + ' capabilityReached=' + reached);

const tooManyArgs = capBytesOut(op, handle('x'.repeat(MAX_BYTES_OUT_ARGS + 1)), handle(new Uint8Array(8))) as { value: unknown };
const argsParsed = JSON.parse(String(tooManyArgs.value));
if (argsParsed.ok !== false || argsParsed.code !== 'ERR_TLS_INVALID_ARG' || reached !== 0) {
    throw new Error('oversize JSON metadata was not refused at the bridge: ' + JSON.stringify(argsParsed));
}
console.log('CHECK PASS the bridge refuses oversize JSON metadata before parsing it -- code=' + argsParsed.code);
