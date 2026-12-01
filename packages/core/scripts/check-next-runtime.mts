/*
 * Checks the guest behaviours the Next.js 16 runtime stands on, each against a fresh container:
 *
 *   - async lowering keeps an AsyncLocalStorage store across `await` (two requests that overlap never see
 *     each other's store), reaches code that is `eval`ed from a string, and is scoped to the Next.js CLI;
 *   - a module the engine refuses after lowering is reported, and still runs;
 *   - timers carry `_idleStart`, and Next's atomic timer group (later timers get the first one's
 *     `_idleStart`) runs in one timers phase, ahead of an immediate the first timer armed;
 *   - `fs.WriteStream` / `fs.ReadStream` can be subclassed the way graceful-fs (webpack's file cache) does;
 *   - the `next/font` transform rewrites a font call into the stylesheet import next-font-loader reads.
 *
 * Usage (in packages/core): pnpm check:next-runtime       exits 1 when a check fails.
 */
import { transformSync } from '@babel/core';
import { OpenWebContainer, setAsyncLowerer } from '../src/index';
import { createBabelLowerer } from '../src/process/executors/node/runtime/babel-lowerer';
import { createNextFontPlugin } from '../src/napi/next-swc/next-font';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (!ok) failures.push(name);
}

const skipped: string[] = [];
const outcomes: Array<[string, string]> = [];
const babel = createBabelLowerer();
const lowerer = Object.assign(
    (script: string, file: string): string => (file.endsWith('/refuse.js') ? 'this is ( not javascript' : babel(script, file)),
    { id: babel.id }
);
setAsyncLowerer(lowerer, (file, reason) => { skipped.push(file + ': ' + reason); }, (file, outcome) => { outcomes.push([file, outcome]); });

/** Runs one guest script in its own container and answers what it printed before it said GUEST_DONE. */
async function guest(files: Record<string, string>, entry: string, env: Record<string, string> = {}, bound = 120000): Promise<string> {
    const out: string[] = [];
    const container = new OpenWebContainer({ guestBudgetMs: bound + 60000 });
    container.onOutput((chunk: string) => { out.push(chunk); });
    for (const [path, content] of Object.entries(files)) {
        const parts = path.split('/').slice(1, -1);
        let dir = '';
        for (const part of parts) { dir += '/' + part; try { container.createDirectory(dir); } catch { /* already there */ } }
        container.writeFile(path, content);
    }
    await container.spawn('node', [entry], undefined, { env });
    const end = Date.now() + bound;
    while (Date.now() < end && !/GUEST_DONE/.test(out.join(''))) await new Promise((resolve) => setTimeout(resolve, 100));
    await container.dispose();
    return out.join('');
}

const ALS_REQUESTS = `
const { AsyncLocalStorage } = require('async_hooks');
const als = new AsyncLocalStorage();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function handle(id) {
  return als.run({ id }, async () => {
    const seen = [];
    for (let i = 0; i < 4; i++) { await sleep(1 + id); const s = als.getStore(); seen.push(s === undefined ? 'x' : s.id); await null; }
    return seen.join('');
  });
}
Promise.all([handle(1), handle(2), handle(3)]).then((rows) => { console.log('RESULT ' + rows.join(',')); console.log('GUEST_DONE'); });
`;
const result = (text: string) => (/RESULT (\S+)/.exec(text) || [])[1];

// 1. lowering keeps the store across await; overlapping requests never see each other's
{
    const native = result(await guest({ '/t/als.js': ALS_REQUESTS }, '/t/als.js', { OWC_ASYNC_LOWERING: '0' }));
    const lowered = result(await guest({ '/t/als.js': ALS_REQUESTS }, '/t/als.js', { OWC_ASYNC_LOWERING: '1' }));
    check('als: native await loses the store (the gap)', native === 'xxxx,xxxx,xxxx', String(native));
    check('als: lowered await keeps each request its own store', lowered === '1111,2222,3333', String(lowered));
}

// 2. scoping: the Next.js CLI is lowered by default, a plain script is not, OWC_ASYNC_LOWERING decides it either way
{
    const probe = `const { AsyncLocalStorage } = require('async_hooks'); const als = new AsyncLocalStorage();
als.run(7, async () => { await null; console.log('STORE ' + als.getStore()); console.log('GUEST_DONE'); });`;
    const at = async (entry: string, env: Record<string, string>) => (/STORE (\S+)/.exec(await guest({ [entry]: probe }, entry, env)) || [])[1];
    check('scope: next/dist/bin/next is lowered by default', (await at('/t/node_modules/next/dist/bin/next', {})) === '7');
    check('scope: node_modules/.bin/next is lowered by default', (await at('/t/node_modules/.bin/next', {})) === '7');
    check('scope: a plain script is not', (await at('/t/plain.js', {})) === 'undefined');
    check('scope: OWC_ASYNC_LOWERING=0 turns the Next.js CLI off', (await at('/t/node_modules/next/dist/bin/next', { OWC_ASYNC_LOWERING: '0' })) === 'undefined');
}

// 3. lowering reaches code evaluated from a string, and the constructs QuickJS cannot compile as lowered
{
    const eval1 = `const { AsyncLocalStorage } = require('async_hooks'); const als = new AsyncLocalStorage();
als.run(9, () => eval("(async () => { await null; return als.getStore(); })()")).then((s) => { console.log('EVAL ' + s); console.log('GUEST_DONE'); });`;
    check('eval: an async function built by direct eval keeps the store', /EVAL 9/.test(await guest({ '/t/e.js': eval1 }, '/t/e.js', { OWC_ASYNC_LOWERING: '1' })));
    const shapes = `
const sleep = (v) => new Promise((resolve) => resolve(v));
(async () => {
  let sum = 0; for (const x of await sleep([1, 2, 3])) sum += x;
  const seen = []; outer: for (const a of await sleep([1, 2, 3])) { for (const b of await sleep([1, 2])) { if (b === 2) continue outer; seen.push(a * 10 + b); } }
  class A { async *gen() { yield 1; await null; yield 2; } async total() { let t = 0; for await (const v of this.gen()) t += v; return t; } }
  console.log('SHAPES ' + sum + ' ' + seen.join('.') + ' ' + await new A().total()); console.log('GUEST_DONE');
})();`;
    const newFn = `const { AsyncLocalStorage } = require('async_hooks'); const als = new AsyncLocalStorage(); globalThis.als = als;
setTimeout(() => { const later = new Function('x', 'return (async () => { await null; return x + String(als.getStore()); })()');
  als.run('T', () => later('v')).then((r) => { console.log('NEWFN ' + r); console.log('GUEST_DONE'); }); }, 5);`;
    check('eval: a new Function built after its module loaded keeps the store', /NEWFN vT/.test(await guest({ '/t/nf.js': newFn }, '/t/nf.js', { OWC_ASYNC_LOWERING: '1' })));
    // minified code writes the iterable right behind `of`, and a plain async function of a strict module is called with no this
    const minified = `"use strict";const{AsyncLocalStorage:A}=require("async_hooks"),als=new A;
async function f(e){let t=0;for(let a of[await e,2])t+=a;return t+":"+als.getStore()+":"+typeof this}
als.run("S",()=>f(1)).then((r)=>{console.log("MIN "+r);console.log("GUEST_DONE")});`;
    check('lowering: minified for(a of[await x]) head and a strict module\'s own this', /MIN 3:S:undefined/.test(await guest({ '/t/min.js': minified }, '/t/min.js', { OWC_ASYNC_LOWERING: '1' })));
    const stack = "function where() { return new Error('x').stack.split('\\n')[1]; }\nconsole.log('LINE ' + /:(\\d+):\\d+\\)?$/.exec(where())[1]);\n(async () => { await null; console.log('GUEST_DONE'); })();";
    check('lowering: the lines of a lowered module are those of its source', /LINE 1\b/.test(await guest({ '/t/where.js': stack }, '/t/where.js', { OWC_ASYNC_LOWERING: '1' })), (/LINE \d+/.exec(await guest({ '/t/where.js': stack }, '/t/where.js', { OWC_ASYNC_LOWERING: '1' })) || ['no line'])[0]);
    check('lowering: for-of head with await, labeled loops, async generators', /SHAPES 6 11\.21\.31 3/.test(await guest({ '/t/s.js': shapes }, '/t/s.js', { OWC_ASYNC_LOWERING: '1' })));
}

// 4. fail open, loudly: a module whose lowered text the engine refuses runs as written and is reported as skipped
{
    const refuse = `console.log('RAN'); (async () => { await null; console.log('GUEST_DONE'); })();`;
    const text = await guest({ '/t/refuse.js': refuse }, '/t/refuse.js', { OWC_ASYNC_LOWERING: '1' });
    check('fail-open: the module still runs', /RAN/.test(text));
    check('fail-open: the refusal is reported', skipped.some((line) => line.startsWith('/t/refuse.js: engine refused lowered text')), skipped.join(' | '));
    check('fail-open: the last outcome of the module is skipped', outcomes.filter(([file]) => file === '/t/refuse.js').pop()?.[1] === 'skipped');
}

// 5. timers: _idleStart, and Next's atomic timer group
{
    const timers = `
let late = 0; const runs = 30; let n = 0;
console.log('IDLE ' + typeof setTimeout(() => {}, 1)._idleStart);
(function round() {
  if (n++ === runs) { console.log('GROUP late=' + late); console.log('GUEST_DONE'); return; }
  const log = [];
  const t1 = setTimeout(() => { log.push('t1'); setImmediate(() => log.push('i')); }, 0);
  const end = Date.now() + 2; while (Date.now() < end) {}
  const t2 = setTimeout(() => log.push('t2'), 0);
  t2._idleStart = t1._idleStart;
  setTimeout(() => { if (log.join(' ') !== 't1 t2 i') late++; round(); }, 20);
})();`;
    const order = `
const seen = []; const N = 600;
for (let i = 0; i < N; i++) setTimeout(() => { seen.push(i); if (seen.length === N) { let ok = true; for (let k = 0; k < N; k++) if (seen[k] !== k) ok = false; console.log('FIFO ' + ok); } }, 1);
// Next.js's createAtomicTimerGroup, armed back to back with the host busy in between, 60 times
let late = 0, rounds = 0;
function schedule(cb, group) { const t = setTimeout(group.first ? () => { group.first = false; setImmediate(() => { group.immediate = true; }); cb(); } : () => { if (group.immediate) late++; cb(); }, 0); if (group.start === undefined) group.start = t._idleStart; else t._idleStart = group.start; return t; }
function round() {
  if (rounds++ === 60) { console.log('NEXTGROUP late=' + late); console.log('GUEST_DONE'); return; }
  const group = { first: true }; let ran = 0; const done = () => { if (++ran === 3) setTimeout(round, 0); };
  schedule(done, group); const a = Date.now() + (rounds % 3); while (Date.now() < a) {} schedule(done, group); schedule(done, group);
}
setTimeout(round, 50);`;
    const orderText = await guest({ '/t/order.js': order }, '/t/order.js', {}, 240000);
    check('timers: 600 timers of one delay fire in the order they were armed', /FIFO true/.test(orderText));
    check('timers: Next.js\'s atomic group never lets an immediate in (60 of 60)', /NEXTGROUP late=0/.test(orderText), (/NEXTGROUP late=\d+/.exec(orderText) || [''])[0]);
    const text = await guest({ '/t/timers.js': timers }, '/t/timers.js', {}, 240000);
    check('timers: a timer carries a numeric _idleStart', /IDLE number/.test(text));
    check('timers: an atomic group runs ahead of the immediate its first timer armed (30 of 30)', /GROUP late=0/.test(text), (/GROUP late=\d+/.exec(text) || [''])[0]);
}

// 6. graceful-fs subclasses fs.WriteStream / fs.ReadStream by applying the constructor to an object of its own
{
    const streams = `
const fs = require('fs'); const zlib = require('zlib'); const { pipeline } = require('stream');
function WS(p, o) { if (this instanceof WS) return fs.WriteStream.apply(this, arguments), this; return WS.apply(Object.create(WS.prototype), arguments); }
WS.prototype = Object.create(fs.WriteStream.prototype);
function RS(p, o) { if (this instanceof RS) return fs.ReadStream.apply(this, arguments), this; return RS.apply(Object.create(RS.prototype), arguments); }
RS.prototype = Object.create(fs.ReadStream.prototype);
const gz = zlib.createGzip(); const ws = new WS('/t/out.gz');
pipeline(gz, ws, (err) => {
  if (err) { console.log('STREAMS ' + err.message); console.log('GUEST_DONE'); return; }
  const chunks = []; const rs = new RS('/t/out.gz');
  rs.on('data', (c) => chunks.push(c)).on('end', () => { console.log('STREAMS ' + zlib.gunzipSync(Buffer.concat(chunks)).toString()); console.log('GUEST_DONE'); });
});
gz.end('hello streams');`;
    check('fs streams: a graceful-fs style subclass writes and reads', /STREAMS hello streams/.test(await guest({ '/t/streams.js': streams }, '/t/streams.js')));
}

// 7. next/font: a font call becomes the import next-font-loader reads
{
    const run = (source: string) => transformSync(source, {
        filename: '/app/app/layout.js', sourceType: 'module', configFile: false, babelrc: false, browserslistConfigFile: false,
        plugins: [createNextFontPlugin({ loaders: ['next/font/google', 'next/font/local'], relativeFilePathFromRoot: 'app/layout.js' })]
    })?.code ?? '';
    const code = run(`import { Geist, Geist_Mono } from 'next/font/google';
const a = Geist({ variable: '--font-geist-sans', subsets: ['latin'] });
const b = Geist_Mono({ weight: ['400', 700], subsets: ['latin'] });
export default function L() { return a.className + b.variable; }`).replace(/\\"/g, '"');
    check('next/font: calls become target.css imports with the call as the query',
        /import a from "next\/font\/google\/target\.css\?\{"path":"app\/layout\.js","import":"Geist","arguments":\[\{"variable":"--font-geist-sans","subsets":\["latin"\]\}\],"variableName":"a"\}"/.test(code)
        && /"import":"Geist_Mono"/.test(code) && !/from 'next\/font\/google'/.test(code), code.split('\n')[0]);
    let nonLiteral = '';
    try { run(`import { Inter } from 'next/font/google'; const w = '400'; const i = Inter({ weight: w });`); } catch (error) { nonLiteral = String((error as Error).message); }
    check('next/font: a value that is not a literal is refused', /explicitly written literals/.test(nonLiteral));
    let inFunction = '';
    try { run(`import { Inter } from 'next/font/google'; export function f() { return Inter({}); }`); } catch (error) { inFunction = String((error as Error).message); }
    check('next/font: a call outside the module scope is refused', /assigned to a const in the module scope/.test(inFunction));
}

// 8. a child of a compound line writes its output as it runs (cd app && npm run dev shows the server's output while it is up)
{
    const container = new OpenWebContainer({ guestBudgetMs: 120000 });
    const arrivals: Array<{ at: number; text: string }> = [];
    const t0 = Date.now();
    // the shell marks its prompt with escape sequences: only the text is compared
    container.onOutput((chunk: string) => { arrivals.push({ at: Date.now() - t0, text: chunk.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\r/g, '') }); });
    container.createDirectory('/t');
    container.writeFile('/t/slow.js', "console.log('first'); setTimeout(() => console.log('second'), 2500);");
    const shell = await container.spawn('sh', ['--osc']);
    shell.writeInput('echo a; cd /t && node slow.js; echo done\r');
    const end = Date.now() + 60000;
    // the echo of the typed line contains "done" too: wait for the one the line's last step writes
    while (Date.now() < end && !/second[\s\S]*\ndone/.test(arrivals.map((a) => a.text).join(''))) await new Promise((resolve) => setTimeout(resolve, 100));
    await container.dispose();
    const at = (word: string) => arrivals.find((a) => a.text.includes(word))?.at ?? -1;
    const all = arrivals.map((a) => a.text).join('');
    check('shell: the first line of a compound line\'s child arrives before the child ends', at('first') >= 0 && at('second') - at('first') > 1500, 'first at ' + at('first') + ' ms, second at ' + at('second') + ' ms');
    check('shell: the steps around the child are written once, in order', /\na\r?\n[\s\S]*first[\s\S]*second[\s\S]*\ndone/.test(all) && (all.match(/\ndone\r?\n/g) || []).length === 1);
}

console.log(failures.length === 0 ? 'ALL CHECKS PASSED' : 'FAILED: ' + failures.join('; '));
process.exit(failures.length === 0 ? 0 : 1);
