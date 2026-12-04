/*
 * Bounded, deterministic offline checks of one browser tab's virtual NIC: name resolution, a proxy
 * built only from gateway-minted values, disjoint NIC state, total failure shapes, and the hub's
 * existing wildcard/loopback semantics. No network, no browser, no gateway process, no secrets:
 * the uplink and exposure here are in-memory capabilities, and the minted host/URL are literals.
 */
import type { Exposed, ExposeRequest } from '../src/network/uplink/protocol.ts';
import type { Uplink, UplinkExposure, UplinkExposureHandlers, UplinkStream } from '../src/network/uplink/types.ts';
import { VirtualNetwork } from '../src/network/virtual/hub.ts';
import {
    attachNicToNetwork, bindProxyNic, createVirtualNic, lookupNicName, normalizeNicName,
    proxyNicFromExposed, readExposedInfo,
} from '../src/network/virtual/nic.ts';
import { NetworkManager } from '../src/network/manager.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
    console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
    if (!ok) failures.push(name);
}
const HOST = 'abcdefghijklmnop.localhost';
const PORT = 5173;
const URL_TEXT = `http://${HOST}:${PORT}/`;
const TARGET_PORT = 3100;
const OTHER_HOST = 'bbbbbbbbbbbbbbbb.localhost';
const OTHER_URL = `http://${OTHER_HOST}:${PORT}/`;
const OTHER_TARGET_PORT = 3200;

function minted(): Exposed {
    return { id: 7, kind: 'http', targetPort: TARGET_PORT, host: HOST, port: PORT, url: URL_TEXT };
}
const sink = { deliver: () => {}, holdRef: () => {} };
const hub = (): VirtualNetwork => new VirtualNetwork({ sinkFor: () => sink });
const handlers = (): UplinkExposureHandlers => ({
    onInbound: () => {}, onExposed: () => {}, onClose: () => {},
});
const record = (value: unknown): string => JSON.stringify(value);

/** An in-memory uplink: it records the EXPOSE request and answers with the given gateway-shaped info. */
function stubUplink(info: Exposed | unknown, seen: ExposeRequest[], calls: { handlerCalls: number; unexposed: number }, reject = false): Uplink {
    const exposure: UplinkExposure = {
        info: info as Exposed,
        unexpose: async () => { calls.unexposed++; },
    };
    return {
        expose: async (request: ExposeRequest, given: UplinkExposureHandlers): Promise<UplinkExposure> => {
            seen.push({ ...request });
            if (reject) throw new Error('refused');
            given.onExposed(exposure.info);
            calls.handlerCalls++;
            return exposure;
        },
    } as unknown as Uplink;
}

async function main(): Promise<void> {
    // ---- normalisation, construction, total operations
    check('names: lower case and one trailing dot are folded', normalizeNicName('TaB-A.LOCALHOST.') === 'tab-a.localhost'
        && normalizeNicName('TAB') === 'tab' && normalizeNicName('..') === undefined && normalizeNicName(undefined) === undefined);

    const tab = createVirtualNic({ name: 'Tab-A', addresses: ['127.0.0.1', '::1'], aliases: ['TAB'] });
    check('createVirtualNic: one explicit frozen value with its own addresses and aliases',
        tab !== undefined && tab.name === 'tab-a' && record(tab.addresses) === '["127.0.0.1","::1"]'
        && record(tab.aliases) === '["tab"]' && tab.proxy === undefined && Object.isFrozen(tab), record(tab));
    check('createVirtualNic: public addresses, empty tables and duplicate aliases are refused',
        createVirtualNic({ name: 'x', addresses: ['8.8.8.8'] }) === undefined
        && createVirtualNic({ name: 'x', addresses: [] }) === undefined
        && createVirtualNic({ name: 'x', addresses: ['127.0.0.1'], aliases: ['x'] }) === undefined
        && createVirtualNic({ name: 'x', addresses: ['127.0.0.1', '127.0.0.1'] }) === undefined);

    // ---- name resolution
    const byName = tab === undefined ? undefined : lookupNicName(tab, 'TAB-A.');
    const byAlias = tab === undefined ? undefined : lookupNicName(tab, 'TaB.');
    check('lookupNicName: its own name and aliases resolve case-insensitively with a trailing dot',
        byName?.name === 'tab-a' && byAlias?.name === 'tab' && byName?.address === '127.0.0.1'
        && byAlias?.address === '127.0.0.1' && byName?.proxy === false && byAlias?.proxy === false,
        `${record(byName)} ${record(byAlias)}`);
    check('lookupNicName: unregistered, loopback and malformed names resolve to undefined',
        tab !== undefined && lookupNicName(tab, 'localhost') === undefined
        && lookupNicName(tab, HOST) === undefined && lookupNicName(tab, 'missing.invalid') === undefined
        && lookupNicName(tab, '') === undefined && lookupNicName(tab, undefined) === undefined
        && lookupNicName(tab, 'tab-a..') === undefined && lookupNicName(tab, 42) === undefined);
    check('lookupNicName: a malformed NIC is a total undefined, not an exception',
        lookupNicName(undefined as unknown as ReturnType<typeof createVirtualNic>, 'tab-a') === undefined
        && lookupNicName({} as never, 'tab-a') === undefined);

    // ---- a NIC never invents a gateway hostname or URL
    check('no invention: an unbound NIC has no proxy host and no URL',
        tab !== undefined && tab.proxy === undefined && lookupNicName(tab, HOST) === undefined
        && proxyNicFromExposed(tab, { ...minted(), host: undefined }) === undefined
        && proxyNicFromExposed(tab, { ...minted(), url: null }) === undefined
        && proxyNicFromExposed(tab, { ...minted(), url: 'http://fabricated.localhost:5173/' }) === undefined
        && proxyNicFromExposed(tab, { ...minted(), host: '127.0.0.1', url: null, kind: 'tcp' }) === undefined
        && proxyNicFromExposed(tab, null) === undefined);
    check('readExposedInfo: only a gateway-shaped http answer is accepted, defensively copied', (() => {
        const answer = minted();
        const copy = readExposedInfo(answer);
        answer.host = 'changed.example';
        return copy !== undefined && copy.host === HOST && copy.url === URL_TEXT && readExposedInfo(null) === undefined
            && readExposedInfo({ ...minted(), id: 0 }) === undefined;
    })());

    const bound = tab === undefined ? undefined : proxyNicFromExposed(tab, minted());
    check('proxyNicFromExposed: the NIC keeps its own name and never became the gateway host',
        bound !== undefined && bound.name === 'tab-a' && bound.proxy !== undefined
        && bound.proxy.host === HOST && bound.proxy.url === URL_TEXT
        && bound !== tab && tab?.proxy === undefined && proxyNicFromExposed(bound, minted()) === undefined);
    check('proxy: bound to the NIC own address, minted port and exposure targetPort',
        bound?.proxy?.kind === 'http' && bound?.proxy?.address === tab?.addresses[0]
        && bound?.proxy?.port === PORT && bound?.proxy?.targetPort === TARGET_PORT, record(bound?.proxy));
    const proxyRecord = bound === undefined ? undefined : lookupNicName(bound, `${HOST.toUpperCase()}.`);
    check('lookupNicName: the minted host resolves to the NIC address, port, targetPort and URL',
        proxyRecord?.name === HOST && proxyRecord?.proxy === true && proxyRecord?.address === tab?.addresses[0]
        && proxyRecord?.port === PORT && proxyRecord?.targetPort === TARGET_PORT && proxyRecord?.url === URL_TEXT,
        record(proxyRecord));
    check('lookupNicName: the proxy NIC still refuses unknown names',
        bound !== undefined && lookupNicName(bound, 'not-registered.invalid') === undefined
        && lookupNicName(bound, 'localhost') === undefined && lookupNicName(bound, OTHER_HOST) === undefined);

    // ---- the live builder: only kind and targetPort go out; host/url come back from the gateway
    const seen: ExposeRequest[] = [];
    const calls = { handlerCalls: 0, unexposed: 0 };
    const boundResult = tab === undefined
        ? { ok: false as const, reason: 'no nic' }
        : await bindProxyNic({ nic: tab, uplink: stubUplink(minted(), seen, calls), targetPort: TARGET_PORT, handlers: handlers() });
    check('bindProxyNic: EXPOSE carries only kind and targetPort', seen.length === 1
        && record(seen[0]) === '{"kind":"http","targetPort":3100}'
        && !('bind' in seen[0]) && !('port' in seen[0]) && !('label' in seen[0]), record(seen));
    check('bindProxyNic: the proxy is built from the gateway-minted answer only',
        boundResult.ok === true && boundResult.binding.nic.name === 'tab-a'
        && boundResult.binding.nic.proxy?.host === HOST && boundResult.binding.nic.proxy?.url === URL_TEXT
        && boundResult.binding.nic.proxy?.targetPort === TARGET_PORT
        && boundResult.binding.exposed.host === HOST && boundResult.binding.exposed.url === URL_TEXT);
    check('bindProxyNic: the caller handlers are used and a live exposure is not unexposed',
        calls.handlerCalls === 1 && calls.unexposed === 0 && boundResult.ok === true
        && boundResult.binding.exposure.info.host === HOST);

    const rejectedSeen: ExposeRequest[] = [];
    const rejectedCalls = { handlerCalls: 0, unexposed: 0 };
    const rejected = tab === undefined ? { ok: false as const, reason: 'no nic' }
        : await bindProxyNic({ nic: tab, uplink: stubUplink(minted(), rejectedSeen, rejectedCalls, true), targetPort: TARGET_PORT, handlers: handlers() });
    check('bindProxyNic: a refused exposure is a total failure result', rejected.ok === false
        && typeof rejected.reason === 'string' && tab?.proxy === undefined);
    const badSeen: ExposeRequest[] = [];
    const badCalls = { handlerCalls: 0, unexposed: 0 };
    const bad = tab === undefined ? { ok: false as const, reason: 'no nic' }
        : await bindProxyNic({ nic: tab, uplink: stubUplink({ ...minted(), url: 'http://fabricated.localhost:5173/' }, badSeen, badCalls), targetPort: TARGET_PORT, handlers: handlers() });
    check('bindProxyNic: a fabricated URL is refused and the exposure capability is disposed',
        bad.ok === false && badCalls.unexposed === 1 && tab?.proxy === undefined);
    const invalid = await bindProxyNic({ nic: undefined as unknown as ReturnType<typeof createVirtualNic>, uplink: stubUplink(minted(), [], calls), targetPort: 0, handlers: handlers() });
    check('bindProxyNic: invalid options answer a failure result without calling the uplink', invalid.ok === false);
    const absent = tab === undefined ? { ok: false as const, reason: 'no nic' } : await bindProxyNic({
        nic: tab,
        uplink: { expose: async () => undefined } as unknown as Uplink,
        targetPort: TARGET_PORT,
        handlers: handlers(),
    });
    check('bindProxyNic: an uplink answer with no exposure is a total failure result', absent.ok === false);

    // ---- a second NIC with disjoint state
    const other = createVirtualNic({ name: 'tab-b', addresses: ['127.0.0.2'], aliases: ['second'] });
    const otherBound = other === undefined ? undefined
        : proxyNicFromExposed(other, { ...minted(), id: 8, host: OTHER_HOST, url: OTHER_URL, targetPort: OTHER_TARGET_PORT });
    check('two NICs: disjoint names, addresses and proxy targets',
        otherBound !== undefined && bound !== undefined && tab !== undefined
        && otherBound.name === 'tab-b' && otherBound.addresses[0] === '127.0.0.2'
        && otherBound.proxy?.host === OTHER_HOST && otherBound.proxy?.address === '127.0.0.2'
        && otherBound.proxy?.targetPort === OTHER_TARGET_PORT
        && bound.proxy?.host === HOST && bound.proxy?.targetPort === TARGET_PORT
        && bound.addresses[0] === '127.0.0.1' && tab.proxy === undefined);
    check('two NICs: neither resolves the other names or invents the other gateway host',
        other !== undefined && otherBound !== undefined && bound !== undefined && tab !== undefined
        && lookupNicName(other, 'tab-a') === undefined && lookupNicName(tab, 'tab-b') === undefined
        && lookupNicName(tab, OTHER_HOST) === undefined && lookupNicName(bound, OTHER_HOST) === undefined
        && lookupNicName(otherBound, HOST) === undefined
        && lookupNicName(bound, 'second') === undefined);

    // ---- attach: the NIC's own names enter the table; the minted host is a gateway name
    const hubA = hub();
    const hubB = hub();
    const attachmentA = bound === undefined ? undefined : attachNicToNetwork(hubA, bound);
    const attachmentB = otherBound === undefined ? undefined : attachNicToNetwork(hubB, otherBound);
    check('attachNicToNetwork: names registered at each NIC own address, minted hosts not invented locally',
        attachmentA?.attached === true && attachmentA.address === '127.0.0.1'
        && record(attachmentA.names) === '["tab-a","tab"]' && record(attachmentA.gatewayNames) === `[${JSON.stringify(HOST)}]`
        && attachmentB?.attached === true && attachmentB.address === '127.0.0.2'
        && record(attachmentB.names) === '["tab-b","second"]'
        && record(attachmentB.gatewayNames) === `[${JSON.stringify(OTHER_HOST)}]`
        && hubA.resolveHost('tab-a') === '127.0.0.1' && hubA.resolveHost('TAB') === '127.0.0.1'
        && hubB.resolveHost('tab-b') === '127.0.0.2' && hubB.resolveHost('second') === '127.0.0.2'
        && hubA.resolveHost('tab-b') === undefined && hubB.resolveHost('tab-a') === undefined
        && hubA.resolveHost(HOST) === undefined && hubB.resolveHost(OTHER_HOST) === undefined);
    check('attachNicToNetwork: invalid NIC or hub is a total refusal',
        attachNicToNetwork(undefined as unknown as VirtualNetwork, tab as never).attached === false
        && attachNicToNetwork(hub(), {} as never).attached === false
        && attachNicToNetwork(hub(), {} as never).reason !== '');

    const dials: Array<{ host: string; port: number; family: 0 | 4 | 6 }> = [];
    const capture: Uplink = {
        available: () => true,
        connect: (host: string, port: number, family: 0 | 4 | 6): UplinkStream => {
            dials.push({ host, port, family });
            return { write: () => {}, end: () => {}, destroy: () => {}, consumed: () => {}, queued: 0 };
        },
    } as unknown as Uplink;
    hubA.setUplink(capture);
    let dialResult = '';
    try {
        const result = hubA.connect({ ownerPid: 2, address: '127.0.0.1', port: PORT, targetId: 8, hostname: HOST });
        dialResult = `${result.remoteAddress}:${result.remotePort}`;
    } catch (error) {
        dialResult = `threw ${error instanceof Error ? error.message : String(error)}`;
    }
    check('attachNicToNetwork: the minted host is marked as a gateway-answered name',
        dials.length === 1 && dials[0].host === HOST && dials[0].port === PORT && dials[0].family === 0
        && dialResult === `127.0.0.1:${PORT}`, `${record(dials)} ${dialResult}`);

    // ---- hub semantics for callers that never use a NIC are unchanged
    const plain = hub();
    const wildcard = plain.listen({ ownerPid: 1, protocol: 'tcp', address: '0.0.0.0', port: 0, targetId: 3 });
    let loopback = '';
    try {
        const result = plain.connect({ ownerPid: 2, address: '127.0.0.1', port: wildcard.port, targetId: 4 });
        loopback = `${result.remoteAddress}:${result.remotePort}:${typeof result.localPort}`;
    } catch (error) {
        loopback = `threw ${error instanceof Error ? error.message : String(error)}`;
    }
    let conflict = '';
    try { plain.listen({ ownerPid: 1, protocol: 'tcp', address: '0.0.0.0', port: wildcard.port, targetId: 3 }); }
    catch (error) { conflict = (error as { code?: unknown }).code === 'EADDRINUSE' ? 'EADDRINUSE' : 'other'; }
    check('hub unchanged: wildcard bind, loopback connect and EADDRINUSE',
        wildcard.address === '0.0.0.0' && wildcard.port >= 49152 && wildcard.port <= 65535
        && loopback === `127.0.0.1:${wildcard.port}:number` && conflict === 'EADDRINUSE'
        && record(plain.hubState().listeners) === record([{ protocol: 'tcp', address: '0.0.0.0', port: wildcard.port }]),
        `${record(wildcard)} ${loopback} ${conflict}`);
    check('hub unchanged: loopback name folding and the existing name table',
        plain.resolveHost('localhost') === '::1' && plain.resolveHost('127.0.0.1') === '127.0.0.1'
        && plain.resolveHost('unknown.invalid') === undefined
        && (plain.registerHost('HOST.Docker.Internal', '127.0.0.1'), plain.resolveHost('host.docker.internal') === '127.0.0.1')
        && plain.hubState().addresses.includes('0.0.0.0') && plain.hubState().addresses.includes('127.0.0.1'));
    const v6 = plain.listen({ ownerPid: 1, protocol: 'tcp', address: '::1', port: 0, targetId: 3 });
    check('hub unchanged: an IPv6 loopback bind keeps its own family',
        v6.address === '::1' && plain.connect({ ownerPid: 2, address: '::1', port: v6.port, targetId: 4 }).remoteAddress === '::1');

    const withNic = hub();
    if (bound !== undefined) withNic.attachNic(bound);
    const attachedWildcard = withNic.listen({ ownerPid: 1, protocol: 'tcp', address: '0.0.0.0', port: 0, targetId: 3 });
    const attachedConnect = withNic.connect({ ownerPid: 2, address: '127.0.0.1', port: attachedWildcard.port, targetId: 4 });
    check('attachNic does not change wildcard/loopback bind and connect semantics',
        attachedWildcard.address === '0.0.0.0' && attachedConnect.remoteAddress === '127.0.0.1'
        && attachedConnect.remotePort === attachedWildcard.port
        && record(withNic.hubState().hosts) === '[{"name":"tab","address":"127.0.0.1"},{"name":"tab-a","address":"127.0.0.1"}]'
        && withNic.resolveHost(HOST) === undefined);

    const manager = new NetworkManager({ getProcess: () => undefined, network: hub() });
    const viaManager = bound === undefined ? undefined : manager.attachNic(bound);
    check('NetworkManager.attachNic: additive passthrough to its own hub',
        viaManager?.attached === true && viaManager.address === '127.0.0.1'
        && manager.network.resolveHost('tab-a') === '127.0.0.1'
        && manager.network.resolveHost(HOST) === undefined);
    manager.dispose();
}

main().then(() => {
    console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
    process.exit(failures.length === 0 ? 0 : 1);
}).catch((error: unknown) => {
    console.log(`CHECK FAIL harness: no uncaught exception -- ${error instanceof Error ? error.message : String(error)}`);
    console.log(`\n${failures.length + 1} check(s) failed`);
    process.exit(1);
});
