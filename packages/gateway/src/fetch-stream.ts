/**
 * The streaming HTTP exchange on one owc-gw.v1 stream (see protocol.ts).
 *
 * FETCH opens an even client stream; its request body arrives as DATA frames followed by END, and
 * FETCH_HEAD, the response DATA frames, END and CLOSE(Ok) go back on that SAME stream. Both
 * directions use the same window/CREDIT byte pump as a TCP relay: a slow reader stalls only this
 * exchange. The upstream request itself is the gateway's existing policy-judged executeFetch
 * kernel, so the request/redirect/credential rules are identical to the buffered JSON endpoint;
 * only the wire transport is new. All state lives on the one FetchStream instance, whose session
 * and dependencies are passed in explicitly: no module-level registry, cache or ambient token.
 */
import { executeFetch, type FetchDeps } from './fetch.js';
import { CreditBatcher } from './inbound.js';
import * as P from './protocol.js';
import type { Limits, Stream } from './server.js';

/** The bit of a session one streaming exchange needs; everything it may call is explicit. */
export interface FetchSession {
	readonly limits: Limits;
	send(type: number, stream: number, payload?: Uint8Array | string): void;
	forget(id: number): void;
	violation(stream: number, detail: string): void;
	congested(): boolean;
	whenDrained(resume: () => void): void;
	/** The policy-judged fetch kernel, with this session's own lookup owner and limits. */
	fetchDeps(): FetchDeps;
	/** Releases the session's count of live streaming exchanges, exactly once per exchange. */
	releaseFetch(): void;
	log(event: Record<string, unknown>): void;
}

function reasonOf(error: unknown): number {
	const code = (error as { code?: string } | null)?.code;
	switch (code) {
		case 'EINVAL': return P.Reason.BadRequest;
		case 'EACCES':
		case 'EPOLICY': return P.Reason.Policy;
		case 'ENOBUFS': return P.Reason.Limit;
		case 'ETIMEDOUT': return P.Reason.Timeout;
		case 'ENOTFOUND':
		case 'ENODATA': return P.Reason.NotFound;
		case 'ECONNREFUSED': return P.Reason.Refused;
		case 'ECONNRESET': return P.Reason.Reset;
		default: return P.Reason.NetworkError;
	}
}

/** An errno label may be reported; the error message may carry the URL or a header value, so it is not. */
function detailOf(error: unknown): string {
	const code = (error as { code?: string } | null)?.code;
	return `${typeof code === 'string' ? code : 'ECONNRESET'} the fetch could not be completed`;
}

function concat(parts: Uint8Array[], length: number): Uint8Array {
	const out = new Uint8Array(length);
	let offset = 0;
	for (const part of parts) {
		out.set(part, offset);
		offset += part.length;
	}
	return out;
}

export class FetchStream implements Stream {
	private state: 'request' | 'running' | 'answering' | 'closed' = 'request';
	private request: P.FetchRequest | null = null;
	private readonly incoming: Uint8Array[] = [];
	private incomingBytes = 0;
	/** Bytes the client may still take of the response; DATA beyond this waits in `queue`. */
	private sendCredit: number;
	private queue: Uint8Array[] = [];
	private queued = 0;
	private endQueued = false;
	private waitingDrain = false;
	private released = false;
	private requestTimer: ReturnType<typeof setTimeout> | null = null;
	private readonly abort = new AbortController();
	private readonly credit: CreditBatcher;

	constructor(private readonly session: FetchSession, readonly id: number) {
		this.sendCredit = session.limits.window;
		this.credit = new CreditBatcher((bytes) => {
			if (this.state !== 'closed') this.session.send(P.Type.Credit, this.id, P.encodeCredit(bytes));
		});
	}

	/** `body: false` needs no END: the exchange starts as soon as FETCH was validated. */
	start(request: P.FetchRequest): void {
		if (this.state !== 'request') return;
		this.request = request;
		if (request.body) this.armRequestTimer();
		else void this.run();
	}

	/** A client that opens a body and never sends END cannot hold a stream slot or its bytes forever. */
	private armRequestTimer(): void {
		const limit = this.session.limits.fetchRequestTimeoutMs;
		const ms = Math.max(1, Math.min(this.request?.timeoutMs ?? limit, limit));
		this.requestTimer = setTimeout(() => {
			this.requestTimer = null;
			if (this.state === 'request') this.fail(P.Reason.Timeout, 'ETIMEDOUT the streaming request body did not end');
		}, ms);
	}

	private clearRequestTimer(): void {
		if (this.requestTimer !== null) clearTimeout(this.requestTimer);
		this.requestTimer = null;
	}

	onFrame(frame: P.Frame): void {
		if (this.state === 'closed') return;
		switch (frame.type) {
			case P.Type.Data: {
				if (this.state !== 'request' || this.request === null || !this.request.body) {
					return this.session.violation(this.id, 'data after the fetch request started');
				}
				const length = frame.payload.length;
				if (length > this.session.limits.maxFrame) return this.session.violation(this.id, 'data frame larger than maxFrame');
				const cap = Math.min(P.MAX_FETCH_BODY_BYTES, this.session.limits.maxFetchBodyBytes);
				if (this.incomingBytes + length > cap) return this.fail(P.Reason.Limit, 'the streaming request body exceeds the fetch cap');
				this.incoming.push(new Uint8Array(frame.payload));
				this.incomingBytes += length;
				/* The bytes are in this bounded buffer: the client may send that many more. */
				this.credit.add(length);
				return;
			}
			case P.Type.End: {
				if (this.state !== 'request') return;
				void this.run();
				return;
			}
			case P.Type.Credit: {
				const granted = P.decodeCredit(frame.payload);
				if (this.sendCredit + granted > this.session.limits.window) return this.session.violation(this.id, 'credit above the window');
				this.sendCredit += granted;
				this.flushQueue();
				return;
			}
			case P.Type.Close: {
				const reason = P.decodeReason(frame.payload).reason;
				this.destroy(reason === P.Reason.Reset ? P.Reason.Reset : P.Reason.Voluntary, '', false);
				return;
			}
			default:
				return;
		}
	}

	private async run(): Promise<void> {
		if (this.state !== 'request' || this.request === null) return;
		this.clearRequestTimer();
		this.state = 'running';
		const request = this.request;
		const body = concat(this.incoming, this.incomingBytes);
		this.incoming.length = 0;
		this.incomingBytes = 0;
		let head: P.FetchHead;
		let response: Uint8Array;
		try {
			const result = await executeFetch(this.session.fetchDeps(), request, body, this.abort.signal);
			if (this.state !== 'running') return;
			head = result.head;
			response = result.body;
		} catch (error) {
			if (this.state !== 'running') return;
			this.session.log({ event: 'fetch-stream-error', code: (error as { code?: string } | null)?.code ?? '' });
			return this.fail(reasonOf(error), detailOf(error));
		}
		let headBytes: Uint8Array;
		try { headBytes = P.encodeFetchHead(head); }
		catch { return this.fail(P.Reason.NetworkError, 'ECONNRESET the fetch head could not be encoded'); }
		if (headBytes.length > Math.min(this.session.limits.maxFrame, P.MAX_FETCH_HEAD_BYTES)) {
			return this.fail(P.Reason.Limit, 'the upstream response headers exceed the fetch head cap');
		}
		this.state = 'answering';
		this.session.send(P.Type.FetchHead, this.id, headBytes);
		if (response.length > 0) {
			this.queue.push(response);
			this.queued += response.length;
		}
		this.endQueued = true;
		this.flushQueue();
	}

	/** Sends what the credit and the WebSocket queue allow; one END and one CLOSE end the exchange. */
	private flushQueue(): void {
		if (this.state !== 'answering') return;
		const maxFrame = this.session.limits.maxFrame;
		while (this.queue.length > 0 && this.sendCredit > 0) {
			if (this.session.congested()) {
				if (!this.waitingDrain) {
					this.waitingDrain = true;
					this.session.whenDrained(() => {
						this.waitingDrain = false;
						this.flushQueue();
					});
				}
				return;
			}
			const head = this.queue[0];
			const take = Math.min(head.length, maxFrame, this.sendCredit);
			this.session.send(P.Type.Data, this.id, take === head.length ? head : head.subarray(0, take));
			this.sendCredit -= take;
			this.queued -= take;
			if (take === head.length) this.queue.shift();
			else this.queue[0] = head.subarray(take);
		}
		if (this.queue.length === 0 && this.endQueued) {
			this.endQueued = false;
			this.session.send(P.Type.End, this.id);
			this.session.send(P.Type.Close, this.id, P.encodeReason(P.Reason.Ok, ''));
			this.destroy(P.Reason.Ok, '', false);
		}
	}

	/** One FAIL ends either phase; no DATA, FETCH_HEAD or CLOSE follows it. */
	private fail(reason: number, detail: string): void {
		if (this.state === 'closed') return;
		this.destroy(reason, detail, false);
		this.session.send(P.Type.Fail, this.id, P.encodeReason(reason, detail));
	}

	private release(): void {
		if (this.released) return;
		this.released = true;
		this.session.releaseFetch();
	}

	destroy(reason: number, _detail = '', notify = true): void {
		if (this.state === 'closed') return;
		this.clearRequestTimer();
		this.state = 'closed';
		this.abort.abort();
		this.queue.length = 0;
		this.queued = 0;
		this.endQueued = false;
		this.incoming.length = 0;
		this.incomingBytes = 0;
		this.release();
		if (notify) this.session.send(P.Type.Close, this.id, P.encodeReason(reason, _detail));
		this.session.forget(this.id);
	}
}
