import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { parse } from 'acorn';

/**
 * Async lowering: a native `await` in the guest engine resumes through the engine's own promise
 * reaction, which never consults a patched `Promise.prototype.then`, so a context the guest keeps
 * for an async chain (AsyncLocalStorage) is lost at the first await. A function lowered to a
 * generator driven by `Promise.resolve(x).then(...)` resumes through a `then` the guest can see,
 * and keeps it. This module decides what to lower and prepares the text; the transform itself is
 * handed in, so the same plan runs with whichever sync transformer the host has.
 *
 * Two engine facts shape the preparation. QuickJS cannot compile a `yield` inside a `for...of`
 * head ("stack underflow"), and that is exactly what lowering `for (x of await y)` writes, so such
 * a head is hoisted into a temporary first. And a function that came from a string reaches the
 * engine through `eval`, which no module compile ever sees, so a direct `eval(code)` call is
 * rewritten to hand its code through the same lowering before the engine compiles it.
 */

/** A synchronous source transform. It receives a script and answers the script with its async
 *  constructs lowered, or throws; it does not wrap, bundle or rename anything else. Its `id`, when
 *  it has one, names the transform and its version: the cache keeps the results of two apart. */
export type AsyncLowerer = ((script: string, file: string) => string) & { id?: string };

/** What the host gives the guest for a direct `eval`: the code in, the code to run out. */
export interface AsyncLowering {
    /** Lowers one CommonJS wrapper expression, or answers it unchanged when there is nothing to lower. */
    lowerModule(wrapped: string, file: string): string;
    /** Lowers the code of an `eval` call, or answers it unchanged. */
    lowerEval(code: string): string;
    /** The engine refused the text `lowerModule` answered for `original`: the module runs as it was
     *  written, so the file is reported as skipped, and the original is what the cache answers next time. */
    refused(original: string, file: string, reason: string): void;
}

/** Vendor trees whose async code no request-scoped context crosses, or that read their own
 *  function source, and so gain nothing from the cost of lowering. */
const DENIED = [
    /\/node_modules\/next\/dist\/compiled\/(?:util|assert|babel|babel-packages|@babel|webpack|webpack-sources[0-9]*|schema-utils[0-9]*|terser|@vercel\/nft|regenerator-runtime|acorn|comment-json|typescript)\//,
    /\/node_modules\/typescript\/lib\//,
    /\/node_modules\/@babel\//,
    /\/node_modules\/webpack\/lib\//
];

/** A file larger than this is a vendor bundle, or a development bundle that carries source maps: the transform needs
 *  150 to 300 bytes of memory per byte of source (measured with Babel), which is a gigabyte or more of the worker's
 *  heap at this size, so it is not run over such a file (its `eval`s are still routed). */
const MAX_BYTES = 4 * 1024 * 1024;

/** The characters a regular expression's `\s` matches. */
function isSpaceCode(code: number): boolean {
    return (code >= 9 && code <= 13) || code === 32 || code === 0xa0 || code === 0x1680 || (code >= 0x2000 && code <= 0x200a)
        || code === 0x2028 || code === 0x2029 || code === 0x202f || code === 0x205f || code === 0x3000 || code === 0xfeff;
}

/**
 * Whether a CommonJS wrapper's body opens with the 'use strict' directive: the wrapper's header, then white space and
 * comments, then the directive. It is a scan, in time linear in the length of what it skips. The regular expression this
 * replaces -- `^\(function \([^)]*\) \{(?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*(?:'use strict'|"use strict")` -- backtracked through every
 * way the `/***\/` marks of a bundled file could end a comment when the body did not open with the directive, and one 94 KB
 * development bundle (`source-map08`) kept the host thread for more than three minutes. The two agree wherever the directive
 * opens the body. They differ where the regex over-matched: a file that opens with a comment may have a later `*\/` followed by
 * white space and a directive (inside an inner function, say), and the regex took that comment to end there and answered true;
 * the scan answers false, which is what the question asks (6 such files among 32,489 in four `node_modules` trees, none in a
 * stock Next.js app).
 */
export function opensStrict(script: string): boolean {
    if (!script.startsWith('(function (')) return false;
    const close = script.indexOf(')', 11);
    if (close < 0 || !script.startsWith(') {', close)) return false;
    let at = close + 3;
    const end = script.length;
    while (at < end) {
        const code = script.charCodeAt(at);
        if (isSpaceCode(code)) { at++; continue; }
        if (code === 47) {
            const next = script.charCodeAt(at + 1);
            if (next === 42) {
                const stop = script.indexOf('*/', at + 2);
                if (stop < 0) return false;
                at = stop + 2;
                continue;
            }
            if (next === 47) {
                const stop = script.indexOf('\n', at + 2);
                if (stop < 0) return false;
                at = stop + 1;
                continue;
            }
        }
        break;
    }
    return script.startsWith("'use strict'", at) || script.startsWith('"use strict"', at);
}

const ASYNC_WORD = /\basync\b|\bawait\b/;
const EVAL_WORD = /\beval\b/;

interface Edit {
    start: number;
    end: number;
    text: string;
}

type AnyNode = { type: string; start: number; end: number; [key: string]: unknown };

function isNode(value: unknown): value is AnyNode {
    return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

function children(node: AnyNode): AnyNode[] {
    const out: AnyNode[] = [];
    for (const key in node) {
        if (key === 'type' || key === 'start' || key === 'end') continue;
        const value = node[key];
        if (Array.isArray(value)) {
            for (const item of value) if (isNode(item)) out.push(item);
        } else if (isNode(value)) out.push(value);
    }
    return out;
}

function containsAwait(node: AnyNode): boolean {
    if (node.type === 'AwaitExpression') return true;
    for (const child of children(node)) if (containsAwait(child)) return true;
    return false;
}

interface Plan {
    hasAsync: boolean;
    edits: Edit[];
}

/** Reads the parse once: whether anything is async, which for-of heads to hoist, which evals to route. */
function plan(source: string, withEval: boolean, withHeads: boolean): Plan | undefined {
    let ast: AnyNode;
    try {
        ast = parse(source, { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true, allowHashBang: true }) as unknown as AnyNode;
    } catch {
        return undefined;
    }
    let hasAsync = false;
    const edits: Edit[] = [];
    let counter = 0;
    const heads: Array<{ wrap: AnyNode; loop: AnyNode }> = [];
    const visit = (node: AnyNode, label: AnyNode | null): void => {
        switch (node.type) {
            case 'FunctionDeclaration':
            case 'FunctionExpression':
            case 'ArrowFunctionExpression':
                if (node.async === true) hasAsync = true;
                break;
            case 'AwaitExpression':
                hasAsync = true;
                break;
            case 'ForOfStatement':
                if (node.await === true) hasAsync = true;
                else if (containsAwait(node.right as AnyNode)) heads.push({ wrap: label ?? node, loop: node });
                break;
            case 'CallExpression': {
                const callee = node.callee as AnyNode;
                const args = node.arguments as AnyNode[];
                if (withEval && callee.type === 'Identifier' && callee.name === 'eval' && args.length > 0 && args[0]!.type !== 'SpreadElement') {
                    edits.push({ start: args[0]!.start, end: args[0]!.start, text: '__owcLowerEval(' });
                    edits.push({ start: args[0]!.end, end: args[0]!.end, text: ')' });
                }
                break;
            }
            default:
        }
        // a label belongs to the statement it prefixes: keep it attached to the loop it names
        const next = node.type === 'LabeledStatement' ? (label ?? node) : null;
        for (const child of children(node)) visit(child, node.type === 'LabeledStatement' || node.type === 'ForOfStatement' ? next : null);
    };
    visit(ast, null);
    for (const { wrap, loop } of withHeads ? heads : []) {
        const right = loop.right as AnyNode;
        const temp = '__owcFo' + (++counter);
        // the head's text moves in front of the loop; the loop reads the temporary
        edits.push({ start: wrap.start, end: wrap.start, text: '{ const ' + temp + ' = (' + source.slice(right.start, right.end) + '); ' });
        // spaces keep the temporary a word of its own when the head was written without any (minified `of[...]`)
        edits.push({ start: right.start, end: right.end, text: ' ' + temp + ' ' });
        edits.push({ start: wrap.end, end: wrap.end, text: ' }' });
    }
    return { hasAsync, edits };
}

/** Applies edits that never overlap except where a head's text is replaced inside text another
 *  edit inserted around: the nested ones are resolved by running the plan again on the result. */
function apply(source: string, edits: Edit[]): string {
    const ordered = edits.map((edit, index) => ({ edit, index }))
        .sort((a, b) => a.edit.start - b.edit.start || a.edit.end - b.edit.end || a.index - b.index);
    let out = '';
    let cursor = 0;
    for (const { edit } of ordered) {
        if (edit.start < cursor) continue;
        out += source.slice(cursor, edit.start) + edit.text;
        cursor = edit.end;
    }
    return out + source.slice(cursor);
}

/** Hoists every for-of head that holds an await, one nesting level per pass, until none is left. */
function prepare(source: string, withEval: boolean, withHeads: boolean): { code: string; hasAsync: boolean } | undefined {
    let code = source;
    let hasAsync = false;
    for (let pass = 0; pass < 8; pass++) {
        const planned = plan(code, withEval && pass === 0, withHeads);
        if (planned === undefined) return pass === 0 ? undefined : { code, hasAsync };
        hasAsync = hasAsync || planned.hasAsync;
        if (planned.edits.length === 0) return { code, hasAsync };
        code = apply(code, planned.edits);
    }
    return { code, hasAsync };
}

/** What the lowering did with a module that has async code in it. */
export type LoweringOutcome = 'lowered' | 'unchanged' | 'denied' | 'oversize' | 'skipped';

export interface AsyncLoweringOptions {
    lowerer: AsyncLowerer;
    /** Content-addressed cache shared by every process of the container. */
    cache?: Map<string, string>;
    /** Hash of a source text, for the cache key. */
    hash?: (text: string) => string;
    /** Told once per file the lowering could not handle, with the reason. */
    onSkip?: (file: string, reason: string) => void;
    /** Told what became of every module and `eval` that holds async code, for a trace of which of them run lowered. */
    onModule?: (file: string, outcome: LoweringOutcome) => void;
}

/** The cache key of a text: its SHA-256, so that two different sources never share a lowered result. */
export function hashText(text: string): string {
    return bytesToHex(sha256(utf8ToBytes(text)));
}

let configured: AsyncLowering | undefined;
const sharedCache = new Map<string, string>();

/** Turns lowering on with the given transform, or off with `undefined`. One container per worker, so this is process-wide. */
export function setAsyncLowerer(
    lowerer: AsyncLowerer | undefined,
    onSkip?: (file: string, reason: string) => void,
    onModule?: (file: string, outcome: LoweringOutcome) => void
): void {
    sharedCache.clear();
    configured = lowerer === undefined ? undefined : createAsyncLowering({ lowerer, cache: sharedCache, onSkip, onModule });
}

/** The lowering the guest compiles through, or undefined when it compiles modules as they are written. */
export function getAsyncLowering(): AsyncLowering | undefined {
    return configured;
}

export function createAsyncLowering(options: AsyncLoweringOptions): AsyncLowering {
    const cache = options.cache ?? new Map<string, string>();
    const salt = options.lowerer.id === undefined ? '' : options.lowerer.id + '\u0000';
    const hash = options.hash ?? ((text: string) => hashText(salt + text));
    const skip = (file: string, reason: string): void => { options.onSkip?.(file, reason); };
    const note = (file: string, outcome: LoweringOutcome): void => { options.onModule?.(file, outcome); };

    /** Lowers `script` and keeps the helpers the transform emitted local to it. */
    const lowerScoped = (script: string, file: string): string => {
        // the transform may place helper declarations at the top of the script; running the whole
        // result inside one function keeps them from becoming globals of the guest
        const lowered = options.lowerer('var __owcLowered = (' + script + '\n);', file);
        // no line break after the brace, so a lowered module keeps the lines of its source; and the helpers are
        // strict when the module is, or a plain async function would see the global object as its this
        return '(function () {' + (opensStrict(script) ? '"use strict";' : '') + lowered + '\nreturn __owcLowered;\n})()';
    };

    return {
        lowerModule(wrapped, file) {
            const asyncWord = ASYNC_WORD.test(wrapped);
            const evalWord = EVAL_WORD.test(wrapped);
            if (!asyncWord && !evalWord) return wrapped;
            for (const pattern of DENIED) if (pattern.test(file)) { note(file, 'denied'); return wrapped; }
            // A file past the size cap is not run through the transform. A development server bundle is the case that
            // matters: webpack's eval-source-map keeps each module as the string of an `eval`, and the bundle is
            // large because every string carries its source map. Its own code has nothing async to lower, but its
            // `eval`s still have to be routed, so that each module's code is lowered when it is evaluated.
            const oversize = wrapped.length > MAX_BYTES;
            if (oversize && !evalWord) {
                skip(file, 'larger than the ' + MAX_BYTES + ' byte limit: its async functions run as written');
                note(file, 'oversize');
                return wrapped;
            }
            const key = 'm' + hash(wrapped);
            const cached = cache.get(key);
            if (cached !== undefined) { note(file, oversize ? 'oversize' : cached === wrapped ? 'unchanged' : 'lowered'); return cached; }
            let out = wrapped;
            try {
                const prepared = prepare(wrapped, true, !oversize);
                if (prepared === undefined) { skip(file, 'unparsable'); note(file, 'skipped'); return wrapped; }
                if (oversize) out = prepared.code;
                else if (prepared.hasAsync) out = lowerScoped(prepared.code, file);
                else if (prepared.code !== wrapped) out = prepared.code;
            } catch (error) {
                skip(file, 'transform failed: ' + (error instanceof Error ? error.message : String(error)));
                note(file, 'skipped');
                out = wrapped;
            }
            note(file, oversize ? 'oversize' : out === wrapped ? 'unchanged' : 'lowered');
            cache.set(key, out);
            return out;
        },
        refused(original, file, reason) {
            cache.set('m' + hash(original), original);
            skip(file, 'engine refused lowered text: ' + reason);
            note(file, 'skipped');
        },
        lowerEval(code) {
            if (!ASYNC_WORD.test(code)) return code;
            if (code.length > MAX_BYTES) {
                skip('<eval>', 'larger than the ' + MAX_BYTES + ' byte limit: its async functions run as written');
                note('<eval>', 'oversize');
                return code;
            }
            const key = 'e' + hash(code);
            const cached = cache.get(key);
            if (cached !== undefined) { note('<eval>', cached === code ? 'unchanged' : 'lowered'); return cached; }
            let out = code;
            try {
                const prepared = prepare(code, false, true);
                if (prepared === undefined) { skip('<eval>', 'unparsable'); note('<eval>', 'skipped'); return code; }
                if (prepared.hasAsync) {
                    // an eval'd program keeps its own completion value, so its helpers cannot sit in a wrapper
                    // function the way a module's do: they are declared in the eval's own scope
                    out = options.lowerer(prepared.code, '<eval>');
                }
            } catch (error) {
                skip('<eval>', 'transform failed: ' + (error instanceof Error ? error.message : String(error)));
                note('<eval>', 'skipped');
                out = code;
            }
            note('<eval>', out === code ? 'unchanged' : 'lowered');
            cache.set(key, out);
            return out;
        }
    };
}
