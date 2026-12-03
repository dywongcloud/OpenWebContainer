/*
 * Checks of the gateway: `pnpm check:gateway` in packages/gateway (exits 1 when a check fails).
 * Each section protects one property; a failure prints what was expected and what came back.
 */
import { classifyAddress, parseRule, Policy, ruleMatches } from '../src/policy.ts';
import { checkRequest, hostAllowed, isLoopbackPeer, newToken, originAllowed, parseHostHeader, tokenMatches } from '../src/access.ts';
import { optionsFromEnvironment } from '../src/config.ts';
import { createGateway } from '../src/server.ts';

const failures: string[] = [];
function check(name: string, ok: boolean, detail = ''): void {
	console.log(`CHECK ${ok ? 'PASS' : 'FAIL'} ${name}${detail === '' ? '' : ' -- ' + detail}`);
	if (!ok) failures.push(name);
}
function same(name: string, got: unknown, want: unknown): void {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	check(name, ok, ok ? '' : `got ${JSON.stringify(got)} want ${JSON.stringify(want)}`);
}

// ---- address classes: the decision is made on addresses, in every spelling an address has
const classes: Array<[string, string | null]> = [
	['8.8.8.8', 'public'], ['1.1.1.1', 'public'], ['93.184.216.34', 'public'], ['172.32.0.1', 'public'], ['172.15.255.255', 'public'], ['100.128.0.1', 'public'],
	['127.0.0.1', 'loopback'], ['127.1.2.3', 'loopback'],
	['10.1.2.3', 'private'], ['172.16.0.1', 'private'], ['172.31.255.255', 'private'], ['192.168.1.1', 'private'],
	['100.64.0.1', 'cgnat'], ['100.127.255.255', 'cgnat'],
	['169.254.169.254', 'metadata'], ['169.254.170.2', 'metadata'], ['169.254.170.23', 'metadata'], ['fd20:ce::254', 'metadata'], ['2001:2::1', 'reserved'], ['2001:20::1', 'reserved'], ['3fff::1', 'reserved'], ['5f00::1', 'reserved'], ['100.100.100.200', 'metadata'], ['168.63.129.16', 'metadata'], ['192.0.0.192', 'metadata'],
	['169.254.1.1', 'link-local'],
	['0.0.0.0', 'unspecified'], ['0.1.2.3', 'unspecified'],
	['224.0.0.1', 'multicast'], ['239.255.255.255', 'multicast'],
	['255.255.255.255', 'reserved'], ['240.0.0.1', 'reserved'], ['192.0.2.5', 'reserved'], ['198.51.100.7', 'reserved'], ['203.0.113.9', 'reserved'], ['198.18.0.1', 'reserved'], ['198.19.255.255', 'reserved'],
	['::1', 'loopback'], ['::', 'unspecified'],
	['::ffff:127.0.0.1', 'loopback'], ['::ffff:7f00:1', 'loopback'], ['0:0:0:0:0:ffff:7f00:1', 'loopback'], ['::ffff:10.0.0.1', 'private'], ['::ffff:8.8.8.8', 'public'], ['::ffff:169.254.169.254', 'metadata'], ['::ffff:a9fe:a9fe', 'metadata'],
	['64:ff9b::7f00:1', 'loopback'], ['64:ff9b::a00:1', 'private'], ['64:ff9b::808:808', 'public'], ['64:ff9b:1::1', 'private'],
	['2002:7f00:1::1', 'loopback'], ['2002:a00:1::1', 'private'], ['2002:808:808::1', 'reserved'],
	['::127.0.0.1', 'loopback'], ['::8.8.8.8', 'reserved'],
	['fe80::1', 'link-local'], ['fe80::1%en0', 'link-local'], ['febf::1', 'link-local'], ['fec0::1', 'private'],
	['fc00::1', 'private'], ['fd12:3456::1', 'private'], ['fd00:ec2::254', 'metadata'],
	['ff02::1', 'multicast'], ['2001:db8::1', 'reserved'], ['2001:0:4136:e378:8000:63bf:3fff:fdd2', 'reserved'], ['100::1', 'reserved'],
	['2606:4700:4700::1111', 'public'], ['2001:4860:4860::8888', 'public'], ['2a00:1450:4001:81b::200e', 'public'],
	['example.com', null], ['2130706433', null], ['0x7f.1', null], ['127.1', null], ['010.0.0.1', null], ['1.2.3', null], ['999.1.1.1', null], ['', null], ['::g', null],
];
for (const [address, want] of classes) same(`classify ${address || '(empty)'}`, classifyAddress(address), want);

// ---- policy decisions
const ok = (name: string, port: number, ...addresses: string[]) => ({ name, port, resolved: addresses.map((address) => ({ address, family: (address.includes(':') ? 6 : 4) as 4 | 6 })) });
function verdict(policy: Policy, request: ReturnType<typeof ok>): string {
	const result = policy.evaluate(request.name, request.port, request.resolved);
	return result.ok ? 'ok:' + result.candidates.map((candidate) => candidate.address).join(',') : 'no:' + result.code;
}
const open = new Policy();
same('default policy: a public address passes', verdict(open, ok('db.example.com', 5432, '8.8.8.8')), 'ok:8.8.8.8');
same('default policy: loopback is refused', verdict(open, ok('localhost', 5432, '127.0.0.1')), 'no:EPOLICY');
same('default policy: a private address is refused', verdict(open, ok('db.internal', 5432, '10.0.0.5')), 'no:EPOLICY');
same('default policy: a public name that resolves to metadata is refused', verdict(open, ok('rebind.example.com', 80, '169.254.169.254')), 'no:EPOLICY');
same('default policy: a name with a private and a public address keeps only the public one', verdict(open, ok('x.example.com', 443, '10.0.0.1', '8.8.8.8')), 'ok:8.8.8.8');
same('default policy: IPv4-mapped loopback is refused', verdict(open, ok('x', 80, '::ffff:127.0.0.1')), 'no:EPOLICY');
same('default policy: NAT64 of loopback is refused', verdict(open, ok('x', 80, '64:ff9b::7f00:1')), 'no:EPOLICY');
same('default policy: port 25 is refused', verdict(open, ok('mail.example.com', 25, '8.8.8.8')), 'no:EPOLICY');
same('default policy: port 0 is refused', verdict(open, ok('x.example.com', 0, '8.8.8.8')), 'no:EPOLICY');
same('default policy: port 65536 is refused', verdict(open, ok('x.example.com', 65536, '8.8.8.8')), 'no:EPOLICY');
same('default policy: NaN port is refused', verdict(open, ok('x.example.com', NaN, '8.8.8.8')), 'no:EPOLICY');
same('default policy: no addresses is refused', verdict(open, ok('x.example.com', 80)), 'no:EPOLICY');
same('default policy: a non-IP "address" is refused', verdict(open, ok('x.example.com', 80, '2130706433')), 'no:EPOLICY');

const local = new Policy({ allow: ['127.0.0.1:5432', 'localhost:6379', '10.0.0.0/8:*', '[fd00::/8]:5432', '*.corp.example:3306'], deny: ['10.0.0.5:*'] });
same('allow rule: 127.0.0.1:5432 opens that port', verdict(local, ok('127.0.0.1', 5432, '127.0.0.1')), 'ok:127.0.0.1');
same('allow rule: ... and only that port', verdict(local, ok('127.0.0.1', 5433, '127.0.0.1')), 'no:EPOLICY');
same('allow rule: a name rule matches the name', verdict(local, ok('localhost', 6379, '127.0.0.1')), 'ok:127.0.0.1');
same('allow rule: ... not another name for the same address', verdict(local, ok('other', 6379, '127.0.0.1')), 'no:EPOLICY');
same('allow rule: a CIDR rule covers its range', verdict(local, ok('db', 1234, '10.9.8.7')), 'ok:10.9.8.7');
same('allow rule: ... also spelled as an IPv4-mapped address', verdict(local, ok('db', 1234, '::ffff:10.9.8.7')), 'ok:::ffff:10.9.8.7');
same('deny rule wins over an allow rule', verdict(local, ok('db', 1234, '10.0.0.5')), 'no:EPOLICY');
same('allow rule: an IPv6 CIDR rule', verdict(local, ok('db', 5432, 'fd12::1')), 'ok:fd12::1');
same('allow rule: a suffix rule opens the names it covers, whatever private address they resolve to', verdict(local, ok('db.corp.example', 3306, '192.168.1.9')), 'ok:192.168.1.9');
same('allow rule: ... and no other name', verdict(local, ok('db.other.example', 3306, '192.168.1.9')), 'no:EPOLICY');
same('allow rule: ... and no other port', verdict(local, ok('db.corp.example', 3307, '192.168.1.9')), 'no:EPOLICY');
same('allow rule: a name rule still cannot open metadata', verdict(local, ok('db.corp.example', 3306, '169.254.169.254')), 'no:EPOLICY');
const constrained = new Policy({ allow: ['*.corp.example:3306@10.0.0.0/8|192.168.0.0/16', 'host.docker.internal:5432@127.0.0.1'] });
same('via: a name that resolves into the range passes', verdict(constrained, ok('db.corp.example', 3306, '10.2.3.4')), 'ok:10.2.3.4');
same('via: ... or into the other range', verdict(constrained, ok('db.corp.example', 3306, '192.168.7.7')), 'ok:192.168.7.7');
same('via: a DNS answer that steers the name to loopback is refused', verdict(constrained, ok('db.corp.example', 3306, '127.0.0.1')), 'no:EPOLICY');
same('via: ... or to another private range', verdict(constrained, ok('db.corp.example', 3306, '172.16.0.9')), 'no:EPOLICY');
same('via: ... or to a range written as an IPv4-mapped address that is outside it', verdict(constrained, ok('db.corp.example', 3306, '::ffff:127.0.0.1')), 'no:EPOLICY');
same('via: an alias rule pinned to the address it maps to', verdict(constrained, ok('host.docker.internal', 5432, '127.0.0.1')), 'ok:127.0.0.1');
same('via: ... and not to another loopback address', verdict(constrained, ok('host.docker.internal', 5432, '127.0.0.2')), 'no:EPOLICY');
const linkLocal = new Policy({ allow: ['169.254.1.1:*', '[fe80::1]:*'] });
same('link-local is not overridable by default', verdict(linkLocal, ok('169.254.1.1', 80, '169.254.1.1')), 'no:EPOLICY');
same('... for IPv6 either', verdict(linkLocal, ok('fe80::1', 80, 'fe80::1')), 'no:EPOLICY');
same('a shared policy can make every private class unreachable', verdict(new Policy({ allow: ['10.0.0.0/8:*'], overridable: [] }), ok('db', 5432, '10.1.1.1')), 'no:EPOLICY');
const own = new Policy({ allow: ['127.0.0.1:*'] });
own.denyOwnPort(5173);
same('the gateway\'s own web server port is not reachable on loopback even with a wildcard rule', verdict(own, ok('127.0.0.1', 5173, '127.0.0.1')), 'no:EPOLICY');
same('... while other loopback ports are', verdict(own, ok('127.0.0.1', 5432, '127.0.0.1')), 'ok:127.0.0.1');
same('... and a public host on that port is fine', verdict(own, ok('db.example.com', 5173, '8.8.8.8')), 'ok:8.8.8.8');
same('suffix rule does not match the bare domain', ruleMatches(parseRule('*.corp.example:3306'), 'corp.example', '1.2.3.4', 3306), false);
same('suffix rule does not match a look-alike', ruleMatches(parseRule('*.corp.example:3306'), 'evilcorp.example', '1.2.3.4', 3306), false);
same('suffix rule does not match a longer look-alike', ruleMatches(parseRule('*.corp.example:3306'), 'a.evilcorp.example', '1.2.3.4', 3306), false);
same('suffix rule matches a subdomain', ruleMatches(parseRule('*.corp.example:3306'), 'a.b.corp.example', '1.2.3.4', 3306), true);
const everything = new Policy({ allowClasses: ['public', 'loopback', 'private', 'cgnat', 'link-local', 'metadata'], allow: ['*:*'] });
same('metadata is refused even when every class and every rule is open', verdict(everything, ok('x', 80, '169.254.169.254')), 'no:EPOLICY');
same('metadata over IPv4-mapped IPv6 is refused too', verdict(everything, ok('x', 80, '::ffff:169.254.169.254')), 'no:EPOLICY');
same('multicast is refused even with a wildcard allow rule', verdict(everything, ok('x', 80, '224.0.0.1')), 'no:EPOLICY');
same('unspecified is refused even with a wildcard allow rule', verdict(everything, ok('x', 80, '0.0.0.0')), 'no:EPOLICY');
const onlyDb = new Policy({ allowPorts: [5432, 6379] });
same('allowPorts: a listed port passes', verdict(onlyDb, ok('x.example.com', 6379, '8.8.8.8')), 'ok:8.8.8.8');
same('allowPorts: another port is refused', verdict(onlyDb, ok('x.example.com', 443, '8.8.8.8')), 'no:EPOLICY');
const aliased = new Policy({ aliases: { 'host.docker.internal': '127.0.0.1' }, allow: ['host.docker.internal:5432'] });
same('alias: answered by the policy', aliased.alias('Host.Docker.Internal.'), '127.0.0.1');
same('alias: still needs an allow rule', verdict(new Policy({ aliases: { 'host.docker.internal': '127.0.0.1' } }), ok('host.docker.internal', 5432, '127.0.0.1')), 'no:EPOLICY');
same('alias: with its rule it passes', verdict(aliased, ok('host.docker.internal', 5432, '127.0.0.1')), 'ok:127.0.0.1');
let threw = '';
try { parseRule('bad host:5432'); } catch (error) { threw = (error as Error).message; }
check('a rule with a bad host is rejected when the policy is built', threw.includes('invalid host'), threw);
threw = '';
try { new Policy({ allow: ['10.0.0.0/33:5432'] }); } catch (error) { threw = (error as Error).message; }
check('a rule with a bad prefix length is rejected', threw !== '', threw);
threw = '';
try { new Policy({ allow: ['db.example.com:70000'] }); } catch (error) { threw = (error as Error).message; }
check('a rule with a bad port is rejected', threw !== '', threw);

// ---- rules mean what the operator wrote: a malformed one is an error at start-up, never a wider rule
function throws(run: () => unknown): string { try { run(); return ''; } catch (error) { return (error as Error).message; } }
check('rule: an empty prefix length ("10.0.0.0/") is refused, not read as /0 (every address)', throws(() => parseRule('10.0.0.0/:5432')).includes('prefix length'), throws(() => parseRule('10.0.0.0/:5432')));
check('rule: a non-numeric prefix length is refused', throws(() => parseRule('10.0.0.0/x:5432')).includes('prefix length'));
check('rule: a bare number ("2222", what a comma list in an environment variable leaves) is refused as a host', throws(() => parseRule('2222')).includes('is a number'), throws(() => parseRule('2222')));
check('rule: a deny list cut at a comma fails the policy instead of leaving a port open', throws(() => new Policy({ deny: '10.0.0.5:22,2222'.split(',') })) !== '');
const plus = parseRule('10.0.0.5:22+2222');
same('rule: ports of one rule are separated by "+" (22, 2222, not 23)', [ruleMatches(plus, 'x', '10.0.0.5', 22), ruleMatches(plus, 'x', '10.0.0.5', 2222), ruleMatches(plus, 'x', '10.0.0.5', 23)], [true, true, false]);
for (const token of ['abc/def==', 'short', 'has space has space has space', 'a:b:c:d:a:b:c:d:a:b:c:d:a:b:c:d']) {
	check(`token: "${token.slice(0, 18)}" cannot be offered as a WebSocket subprotocol, so the gateway refuses to start with it`, throws(() => createGateway({ token })).includes('WebSocket subprotocol'));
}
check('token: a base64url token of 43 characters is accepted', throws(() => createGateway({ token: newToken() })) === '');

// ---- the machine's own addresses are the machine, whatever class they look like
const mine = new Policy({ ownAddresses: () => ['93.184.216.34', '2606:4700:4700::1111'] });
same('own address: a public-looking address of the gateway host is refused', verdict(mine, ok('self.example.com', 5432, '93.184.216.34')), 'no:EPOLICY');
same('own address: ... in any spelling (IPv4-mapped)', verdict(mine, ok('self.example.com', 5432, '::ffff:93.184.216.34')), 'no:EPOLICY');
same('own address: ... IPv6 written out in full', verdict(mine, ok('self.example.com', 5432, '2606:4700:4700:0:0:0:0:1111')), 'no:EPOLICY');
same('own address: another public address is fine', verdict(mine, ok('db.example.com', 5432, '8.8.8.8')), 'ok:8.8.8.8');
same('own address: an allow rule can open it, like any local address', verdict(new Policy({ ownAddresses: () => ['93.184.216.34'], allow: ['93.184.216.34:5432'] }), ok('93.184.216.34', 5432, '93.184.216.34')), 'ok:93.184.216.34');
same('own address: it is not shown to a lookup either', mine.visible('self.example.com', '93.184.216.34'), false);

// ---- Host header, Origin header, token
same('host: name and port', parseHostHeader('localhost:5173'), { hostname: 'localhost', port: 5173 });
same('host: upper case and trailing dot', parseHostHeader('LocalHost.:80'), { hostname: 'localhost', port: 80 });
same('host: IPv6 with port', parseHostHeader('[::1]:5173'), { hostname: '[::1]', port: 5173 });
same('host: userinfo is not a Host value', parseHostHeader('user@localhost'), null);
same('host: a path is not a Host value', parseHostHeader('localhost/x'), null);
same('host: a space is not a Host value', parseHostHeader('local host'), null);
same('host: port out of range', parseHostHeader('localhost:99999'), null);
same('host: an empty value', parseHostHeader(''), null);
same('host: bare IPv6 without brackets', parseHostHeader('::1'), null);
for (const [host, want] of [['localhost:5173', true], ['127.0.0.1:5173', true], ['[::1]:5173', true], ['app.localhost:5173', false], ['3000-abc.localhost:5173', false], ['evil.com', false], ['localhost.evil.com', false], ['127.0.0.1.evil.com', false], ['0.0.0.0:5173', false], ['evil.com:5173', false], [undefined, false]] as Array<[string | undefined, boolean]>) {
	same(`hostAllowed ${String(host)}`, hostAllowed(host), want);
}
const page = 'localhost:5173';
same('origin: the page itself', originAllowed('http://localhost:5173', page), true);
same('origin: another port', originAllowed('http://localhost:5174', page), false);
same('origin: another host', originAllowed('http://evil.com', page), false);
same('origin: the string null', originAllowed('null', page), false);
same('origin: a look-alike', originAllowed('http://localhost.evil.com:5173', page), false);
same('origin: a listed origin', originAllowed('https://app.example.com', page, { allowedOrigins: ['https://app.example.com'] }), true);
same('origin: a listed origin with another scheme', originAllowed('http://app.example.com', page, { allowedOrigins: ['https://app.example.com'] }), false);
same('origin: a path is not an origin', originAllowed('http://localhost:5173/x', page), false);
same('request: no origin, served host', checkRequest({ host: 'localhost:5173' }), { ok: true, browser: false });
same('request: same origin', checkRequest({ host: 'localhost:5173', origin: 'http://localhost:5173', 'sec-fetch-site': 'same-origin' }), { ok: true, browser: true });
same('request: cross-site origin', (checkRequest({ host: 'localhost:5173', origin: 'https://evil.com', 'sec-fetch-site': 'cross-site' }) as { status: number }).status, 403);
same('request: rebinding host', (checkRequest({ host: 'rebind.evil.com:5173', origin: 'http://rebind.evil.com:5173' }) as { status: number }).status, 421);
same('request: cross-site fetch without an origin', (checkRequest({ host: 'localhost:5173', 'sec-fetch-site': 'cross-site' }) as { status: number }).status, 403);
for (const [peer, want] of [['127.0.0.1', true], ['127.5.5.5', true], ['::1', true], ['::ffff:127.0.0.1', true], ['192.168.1.76', false], ['10.0.0.2', false], ['::ffff:192.168.1.1', false], ['2606:4700::1', false], [undefined, false]] as Array<[string | undefined, boolean]>) {
	same(`peer ${String(peer)} is ${want ? '' : 'not '}on this machine`, isLoopbackPeer(peer), want);
}
same('request: another machine forging Host: localhost is refused (403)', (checkRequest({ host: 'localhost:5173' }, {}, '192.168.1.76') as { status: number }).status, 403);
same('request: ... unless the operator serves remote peers', checkRequest({ host: 'localhost:5173' }, { allowRemote: true }, '192.168.1.76'), { ok: true, browser: false });
same('request: a loopback peer is served', checkRequest({ host: 'localhost:5173' }, {}, '::ffff:127.0.0.1'), { ok: true, browser: false });
const shared = optionsFromEnvironment({ OWC_GATEWAY_SHARED: '1', OWC_GATEWAY_ALLOW: '10.0.0.0/8:5432' });
same('shared mode: no rule can open a private address, refusals do not describe the network', verdict(new Policy(shared.policy), ok('db', 5432, '10.1.1.1')) + ' ' + shared.errorDetail, 'no:EPOLICY generic');
same('environment: OWC_GATEWAY_ALLOW_REMOTE serves remote peers', optionsFromEnvironment({ OWC_GATEWAY_ALLOW_REMOTE: '1' }).access?.allowRemote, true);
same('environment: remote peers are refused unless asked for', optionsFromEnvironment({}).access?.allowRemote, undefined);
const token = newToken();
check('token: 43 characters of base64url', /^[A-Za-z0-9_-]{43}$/.test(token), token.length + ' chars');
check('token: two tokens differ', token !== newToken());
check('token: matches itself', tokenMatches(token, token));
check('token: a different token does not match', !tokenMatches(newToken(), token));
check('token: empty does not match', !tokenMatches('', token));
check('token: missing does not match', !tokenMatches(undefined, token));

console.log(failures.length === 0 ? '\nall checks passed' : `\n${failures.length} check(s) failed: ${failures.join('; ')}`);
process.exit(failures.length === 0 ? 0 : 1);
