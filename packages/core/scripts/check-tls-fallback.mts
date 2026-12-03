/*
 * Witness for the two guest-spine branches of callCapBytesResult.
 *
 * Runs the real CODEC_SRC and SPINE_SRC snippets in a Node vm context (they are plain ES5-style
 * JavaScript with no imports) against a host that does NOT offer capBytesOut. In that mixed-bundle
 * case the helper must fall back to the equivalent base64 capability and still return identical
 * bytes. With capBytesOut present it must use the ArrayBuffer path and not touch the JSON channel.
 */
import vm from 'node:vm';
import { CODEC_SRC } from '../src/process/executors/node/runtime/guest/codec.ts';
import { SPINE_SRC } from '../src/process/executors/node/runtime/guest/spine.ts';

function run(offersBinary: boolean): { result: number[]; jsonCalls: string[]; binaryCalls: number; usedFallback: boolean } {
    const jsonCalls: string[] = [];
    let binaryCalls = 0;
    const plain = new Uint8Array(16384);
    for (let i = 0; i < plain.length; i++) plain[i] = (i * 7 + 3) & 255;
    const sealed = new Uint8Array(plain.length + 16);
    sealed.set(plain);
    sealed[0] = 249;
    const host: Record<string, unknown> = {
        cap: (op: string, argsJson: string) => {
            jsonCalls.push(op);
            const args = JSON.parse(argsJson);
            /* A minimal stand-in for tls.aead.seal: the ciphertext is the plaintext plus a tag.
               Only the routing matters here; cipher correctness is checked elsewhere. */
            const bytes = Buffer.from(args.plaintext, 'base64');
            const answer = Buffer.concat([bytes, Buffer.alloc(16)]);
            return JSON.stringify({ ok: true, value: { ciphertext: answer.toString('base64') } });
        },
        capBytes: () => JSON.stringify({ ok: true, value: null }),
        start: () => undefined,
        ref: () => undefined,
    };
    if (offersBinary) {
        host.capBytesOut = (_op: string, _argsJson: string, bytes: ArrayBuffer) => {
            binaryCalls += 1;
            const answer = new Uint8Array(new Uint8Array(bytes).length + 16);
            answer.set(new Uint8Array(bytes));
            return answer.buffer;
        };
    }
    const sandbox: Record<string, unknown> = { host, api: {}, Uint8Array, ArrayBuffer, JSON, Object, Error, Promise, Math, Buffer };
    vm.createContext(sandbox);
    vm.runInContext(CODEC_SRC + '\n' + SPINE_SRC, sandbox);
    const helper = (sandbox as unknown as { callCapBytesResult: (op: string, args: unknown, bytes: Uint8Array) => Uint8Array }).callCapBytesResult;
    const result = helper('tls.aead.sealBytes', { alg: 'aes-128-gcm', key: 'AA==', nonce: 'AA==', aad: 'AA==' }, plain);
    return {
        result: Array.from(result.slice(0, 4)).concat(result.length),
        jsonCalls,
        binaryCalls,
        usedFallback: jsonCalls.includes('tls.aead.seal')
    };
}

const without = run(false);
if (!without.usedFallback || without.binaryCalls !== 0 || without.result[4] !== 16400) {
    throw new Error('mixed-bridge fallback did not use the base64 capability: ' + JSON.stringify(without));
}
console.log('CHECK PASS a host without capBytesOut falls back to the base64 capability -- bytes=' + without.result[4]);

const withBinary = run(true);
if (withBinary.usedFallback || withBinary.binaryCalls !== 1 || withBinary.result[4] !== 16400) {
    throw new Error('binary host did not use the ArrayBuffer path: ' + JSON.stringify(withBinary));
}
console.log('CHECK PASS a host with capBytesOut uses the ArrayBuffer path -- calls=' + withBinary.binaryCalls);

/* The corpus of the two snippets must stay free of backticks and template interpolation:
   either would break the String.raw host source these snippets are embedded in. */
for (const [name, text] of [['codec', CODEC_SRC], ['spine', SPINE_SRC]] as const) {
    if (text.includes('`') || text.includes('${')) throw new Error(name + ' snippet contains a template hazard');
}
console.log('CHECK PASS codec and spine snippets contain no backtick or template interpolation');
