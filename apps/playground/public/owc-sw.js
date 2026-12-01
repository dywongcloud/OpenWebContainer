/*
 * OpenWebContainer preview gateway (service worker).
 *
 * HTTP ingress only. A browser cannot provide raw TCP or UDP sockets to the outside,
 * so the container's virtual TCP/UDP stays inside the container. This worker takes a
 * request for /__owc/preview/<port>/<path> and hands it to a window client (the page
 * that owns the container). That page forwards it through the worker bridge to the
 * HTTP server listening on <port>; the response comes back here and is answered to
 * the browser. Request and response bodies cross the message channel as base64.
 */

const PREVIEW_PATH_PREFIX = '/__owc/preview/';
const PREVIEW_PATTERN = /^\/__owc\/preview\/(\d+)(\/.*)?$/;
const REQUEST_MESSAGE = 'owc-preview-request';
const PORTS_MESSAGE = 'owc-preview-ports';
/* The page names the tab a preview link came from; it travels in the URL because a navigation
   carries no client id, and is taken out again before the guest server sees the request. */
const TAB_PARAM = '__owc-tab';
const REQUEST_TIMEOUT_MS = 25000;
const CLIENT_POLL_MS = 250;
/*
 * When no page claims the port, the request is only probably wrong: a server that has not
 * finished starting, or a page that never advertised, still deserves an answer. Those
 * candidates get a short budget instead of the full deadline, so asking for a port nothing
 * serves fails in seconds rather than after 25 of them.
 */
const FALLBACK_TIMEOUT_MS = 4000;
const NO_CLIENT_TIMEOUT_MS = 10000;
const NULL_BODY_STATUSES = [204, 205, 304];
const DROPPED_RESPONSE_HEADERS = ['connection', 'keep-alive', 'transfer-encoding', 'content-length'];

/**
 * Which window is serving which ports, and which tab each window is. Several tabs can each run
 * their own container, and two of them may well listen on the same port number, so a request has
 * to reach the page that actually owns the listener rather than whichever window happens to be
 * focused. Each page advertises its live ports and its tab; entries are dropped when the client
 * disappears and replaced on every advertisement.
 */
const clientPorts = new Map();

self.addEventListener('message', (event) => {
  const data = event.data || {};
  if (data.type !== PORTS_MESSAGE) return;
  const ports = Array.isArray(data.ports) ? data.ports.filter((port) => Number.isInteger(port)) : [];
  if (event.source && typeof event.source.id === 'string') {
    clientPorts.set(event.source.id, {
      ports: new Set(ports),
      tab: typeof data.tab === 'string' ? data.tab : ''
    });
  }
});

/**
 * The window whose page carries `tab`. A navigation has no client id -- the window that opened it
 * is not the window being navigated -- so the page put its own tab id in the URL instead, and this
 * maps it back to the window that advertised it.
 */
function clientIdForTab(tab) {
  if (!tab) return '';
  for (const [id, entry] of clientPorts) {
    if (entry.tab && entry.tab === tab) {
      return id;
    }
  }
  return '';
}

class GatewayError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith(PREVIEW_PATH_PREFIX)) {
    event.respondWith(handlePreview(event.request, url, event.clientId || ''));
    return;
  }
  event.respondWith(fetch(event.request));
});

async function handlePreview(request, url, requesterId) {
  const match = PREVIEW_PATTERN.exec(url.pathname);
  if (!match) {
    return textResponse(404, 'Not a preview path.');
  }
  const port = Number(match[1]);
  if (port < 1 || port > 65535) {
    return textResponse(400, 'Invalid preview port.');
  }
  const path = withoutTabParam(url.search, match[2] || '/');
  const tab = tabParam(url.search);
  const deadline = Date.now() + REQUEST_TIMEOUT_MS;

  try {
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const body = hasBody ? bytesToBase64(new Uint8Array(await request.arrayBuffer())) : null;
    const found = await findClients(port, deadline, requesterId || clientIdForTab(tab));
    let lastError = null;
    let unavailable = null;
    const budget = found.advertised ? deadline : Math.min(deadline, Date.now() + FALLBACK_TIMEOUT_MS);
    for (const client of found.clients) {
      if (Date.now() >= budget) break;
      try {
        const reply = await askClient(client, {
          id: self.crypto.randomUUID(),
          port,
          method: request.method,
          path,
          headers: headersToObject(request.headers),
          body,
        }, Math.min(deadline, budget));
        const response = responseFromReply(reply, port, tab);
        /* 503 is what a container answers for a port nothing in it is listening on: this window
           is not the one serving the port, and answering with its 503 would hide the window that
           is. It is kept as the answer of last resort. */
        if (response.status !== 503) return response;
        unavailable = response;
      } catch (error) {
        // Another page may serve the same port; keep going until the deadline.
        lastError = error;
      }
    }
    if (unavailable) return unavailable;
    if (lastError instanceof GatewayError) {
      return gatewayFailure(request, lastError);
    }
    return textResponse(
      502,
      'Preview failed: ' + (lastError && lastError.message ? lastError.message : String(lastError))
    );
  } catch (error) {
    if (error instanceof GatewayError) {
      return gatewayFailure(request, error);
    }
    return textResponse(502, 'Preview failed: ' + (error && error.message ? error.message : String(error)));
  }
}

/**
 * Windows that advertise `port`, the one that asked first, then the rest. When no page claims the
 * port, fall back to any window so an unadvertised or still-starting server is not
 * answered with an immediate failure -- `advertised` says which of the two came back, so
 * the caller can give the fallback a shorter budget. If there is no window at all, wait
 * for one, so a page that is reloading still gets the request.
 *
 * `requesterId` is the window the request came from. Two tabs routinely listen on the same
 * port number -- both run the boot server on 3000 -- so which tab advertised the port does
 * not decide which tab is asking: the focused window used to win, and the other tab's own
 * server was unreachable from the tab that started it. Asking tab answers its own tab.
 */
async function findClients(port, deadline, requesterId) {
  for (;;) {
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    // Drop the ports of pages that have gone: a client id that is no longer open would
    // otherwise keep claiming its ports forever.
    const open = new Set(clients.map((client) => client.id));
    for (const id of Array.from(clientPorts.keys())) {
      if (!open.has(id)) clientPorts.delete(id);
    }
    if (clients.length > 0) {
      const serving = clients.filter((client) => {
        const entry = clientPorts.get(client.id);
        return entry !== undefined && entry.ports.has(port);
      });
      /* The tab that asked is served by the tab that asked, whether or not that tab has said it
         serves the port yet: an advertisement that is a heartbeat late must not hand the request
         to another tab's container. */
      const requester = requesterId ? clients.filter((client) => client.id === requesterId) : [];
      const rest = (serving.length > 0 ? serving : clients).filter(
        (client) => !requester.includes(client)
      );
      const pool = requester.concat(rest);
      const isRequester = (client) => (requesterId && client.id === requesterId ? 0 : 1);
      return {
        clients: [...pool].sort(
          (left, right) =>
            isRequester(left) - isRequester(right) || Number(right.focused) - Number(left.focused)
        ),
        advertised: serving.length > 0
      };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0 || REQUEST_TIMEOUT_MS - remaining >= NO_CLIENT_TIMEOUT_MS) {
      throw new GatewayError(504, 'No OpenWebContainer page is open to serve this preview.');
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(CLIENT_POLL_MS, remaining)));
  }
}

function askClient(client, message, deadline) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.onmessage = null;
      reject(new GatewayError(504, 'Preview request timed out after ' + REQUEST_TIMEOUT_MS + ' ms.'));
    }, Math.max(0, deadline - Date.now()));

    channel.port1.onmessage = (event) => {
      clearTimeout(timer);
      channel.port1.onmessage = null;
      const data = event.data || {};
      if (data.error) {
        reject(new GatewayError(502, 'Preview handler failed: ' + data.error));
      } else {
        resolve(data);
      }
    };

    try {
      client.postMessage({ type: REQUEST_MESSAGE, ...message }, [channel.port2]);
    } catch (error) {
      clearTimeout(timer);
      channel.port1.onmessage = null;
      reject(new GatewayError(502, 'The preview page did not accept the request.'));
    }
  });
}

function responseFromReply(reply, port, tab) {
  const status = Number(reply.status);
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    throw new GatewayError(502, 'Preview handler returned an invalid status.');
  }

  const headers = new Headers();
  for (const [name, value] of Object.entries(reply.headers || {})) {
    const key = name.toLowerCase();
    if (DROPPED_RESPONSE_HEADERS.includes(key)) {
      continue;
    }
    headers.set(key, String(value));
  }
  // Absolute-path redirects must stay inside the gateway prefix, and must keep naming the tab,
  // or the follow-up navigation would be routed by focus again.
  const location = headers.get('location');
  if (location && location.startsWith('/') && !location.startsWith('//')) {
    const [target, query] = location.split('?');
    const params = new URLSearchParams(query || '');
    if (tab) params.set(TAB_PARAM, tab);
    const search = params.toString();
    headers.set('location', '/__owc/preview/' + port + target + (search ? '?' + search : ''));
  }
  // Preview output changes between runs; never let the browser keep it.
  headers.set('cache-control', 'no-store');

  const bytes = reply.body ? base64ToBytes(reply.body) : new Uint8Array(0);
  const body = NULL_BODY_STATUSES.includes(status) ? null : bytes;
  return new Response(body, {
    status,
    statusText: String(reply.statusText || '').replace(/[^\x20-\x7e]/g, '').trim(),
    headers,
  });
}

/**
 * What a document request gets when the server did not answer in time. A development server compiles
 * a page the first time it is asked for -- many minutes in the container for a Next.js app -- so a
 * bare 504 is the wrong answer to a page that will be ready later: this one asks again by itself.
 * Only a navigation can use it; any other request keeps the plain 504.
 */
function waitingResponse(message) {
  const body = '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="3">' +
    '<title>Waiting for the server</title>' +
    '<body style="font:16px system-ui,sans-serif;margin:2rem;line-height:1.5">' +
    '<h1 style="font-size:1.25rem">Still waiting for the server in the container</h1>' +
    '<p>It has not answered yet (' + message.replace(/[<&]/g, '') + ') A development server compiles a page the first ' +
    'time it is asked for, which can take many minutes here. This page asks again every few seconds.</p>';
  return new Response(body, {
    status: 504,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** A timeout of a page navigation waits and asks again; every other failure is the plain answer it always was. */
function gatewayFailure(request, error) {
  const navigation = request.mode === 'navigate' || request.destination === 'document';
  if (navigation && error.status === 504 && /timed out/.test(error.message)) return waitingResponse(error.message);
  return textResponse(error.status, error.message);
}

function textResponse(status, message) {
  return new Response(message + '\n', {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    },
  });
}

/** The tab a preview URL names, which is the tab that has to answer it. */
function tabParam(search) {
  return new URLSearchParams(search).get(TAB_PARAM) || '';
}

/** The path and query the guest server sees: the tab marker is this gateway's, not the guest's. */
function withoutTabParam(search, path) {
  const params = new URLSearchParams(search);
  params.delete(TAB_PARAM);
  const query = params.toString();
  return path + (query ? '?' + query : '');
}

function headersToObject(headers) {
  const out = {};
  headers.forEach((value, name) => {
    out[name] = value;
  });
  return out;
}

function bytesToBase64(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
