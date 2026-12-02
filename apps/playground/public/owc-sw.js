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
/*
 * How long one request waits for the container before the gateway answers 504. A page can take minutes
 * to render in the container (the first request of a Next.js development server compiles and renders
 * for several), so this is the longest a service worker event may run -- Chrome ends one at five
 * minutes -- and not a guess at a healthy response time. The container's own limits are longer
 * (network/virtual/host-http.ts and the API's httpRequest message): this one is the shortest of the three.
 */
const REQUEST_TIMEOUT_MS = 4 * 60 * 1000;
/*
 * A page load that has waited this long shows the waiting page, which reloads itself and joins the
 * request that is still out (see pendingDocuments). The reload is what keeps the tab alive: the page
 * is not lost, it is only no longer a blank tab with a spinner.
 */
const DOCUMENT_WAIT_MS = 25000;
/* A page the container has not answered yet stays asked for, once, for this long: just over the container's own limit. */
const PENDING_DOCUMENT_LIFETIME_MS = 31 * 60 * 1000;
/* An answer that arrives after the page stopped waiting is kept this long for the reload that is due. */
const SETTLED_DOCUMENT_RETENTION_MS = 60 * 1000;
const CLIENT_POLL_MS = 250;
/*
 * When no page claims the port, the request is only probably wrong: a server that has not
 * finished starting, or a page that never advertised, still deserves an answer. Those
 * candidates get a short budget instead of the full deadline, so asking for a port nothing
 * serves fails in seconds rather than after the whole budget.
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
    event.respondWith(handlePreview(event, url));
    return;
  }
  /* A page the preview shows is an ordinary same-origin page to the browser: its files, its fetches
     and its links name paths from the root (/_next/static/x.js), outside the prefix. Those belong to the
     container the page came from, not to the playground that serves the worker. */
  if (url.origin === self.location.origin && !(event.clientId && otherClients.has(event.clientId))) {
    event.respondWith(handleSameOrigin(event, url));
    return;
  }
  /* A request to another origin is not the gateway's. It is the container's own (npm's audit, Next's telemetry and version check go
     out through the worker this service worker controls), and the browser makes it as it would without us: a refusal by CORS is then
     the request's own failure, logged once as such, and not also an uncaught rejection of this worker and a FetchEvent that
     "resulted in a network error response". */
});

/**
 * The pages the preview shows, by client id, with the port and tab their address named. A request from
 * such a page carries the page's own client id and no tab: without this the gateway took the page for
 * the window that serves the port and asked it, which never answers, so every file a preview page
 * asked for ended in a timeout. `otherClients` remembers the ids that are not preview pages (the
 * playground itself) so that its own requests are not looked up again.
 */
const previewDocuments = new Map();
const otherClients = new Set();

function rememberPreviewDocument(clientId, target) {
  if (!clientId) return;
  if (previewDocuments.size >= 200) {
    // forget the pages that have gone; the ones still open are found again from their address
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((open) => {
      const ids = new Set(open.map((client) => client.id));
      for (const id of Array.from(previewDocuments.keys())) if (!ids.has(id)) previewDocuments.delete(id);
    }, () => {});
  }
  previewDocuments.set(clientId, target);
}

/** {port, tab} when `href` is an address under the preview prefix, else null. */
function previewTarget(href) {
  if (!href) return null;
  let url;
  try {
    url = new URL(href, self.location.href);
  } catch (error) {
    return null;
  }
  if (url.origin !== self.location.origin) return null;
  const match = PREVIEW_PATTERN.exec(url.pathname);
  if (!match) return null;
  const port = Number(match[1]);
  if (port < 1 || port > 65535) return null;
  return { port, tab: tabParam(url.search) };
}

/** {port, tab} when the client is a page the preview shows, else null. */
async function previewDocumentOf(clientId) {
  if (!clientId) return null;
  const known = previewDocuments.get(clientId);
  if (known) return known;
  if (otherClients.has(clientId)) return null;
  let client = null;
  try {
    client = await self.clients.get(clientId);
  } catch (error) {
    client = null;
  }
  const named = client ? previewTarget(client.url) : null;
  if (named) {
    rememberPreviewDocument(clientId, named);
  } else {
    if (otherClients.size >= 500) otherClients.clear();
    otherClients.add(clientId);
  }
  return named;
}

/**
 * The addresses outside the prefix that a link of a preview page opened, with the port and tab of the page that
 * opened them: a link of THAT page names it as its referrer, which is not an address under the prefix.
 */
const previewPages = new Map();

function pageKey(href) {
  if (!href) return '';
  try {
    const url = new URL(href, self.location.href);
    return url.origin === self.location.origin ? url.pathname + url.search : '';
  } catch (error) {
    return '';
  }
}

function previewPageAt(href) {
  const key = pageKey(href);
  return key ? previewPages.get(key) || null : null;
}

/** A request from a page the preview shows, for a path outside the prefix. */
async function handleSameOrigin(event, url) {
  const request = event.request;
  let shown = null;
  if (request.mode === 'navigate') {
    /* A link or form of a preview page: the page that followed it is named by the client when the
       navigation is nested, else by the referrer -- an address under the prefix, or the address of a page
       that an earlier link of this kind opened. */
    shown = (event.clientId && await previewDocumentOf(event.clientId)) || previewTarget(request.referrer) || previewPageAt(request.referrer);
    if (shown) {
      if (previewPages.size >= 200) previewPages.delete(previewPages.keys().next().value);
      previewPages.set(url.pathname + url.search, shown);
    }
  } else if (event.clientId) {
    shown = await previewDocumentOf(event.clientId);
  }
  if (!shown) return fetch(request);
  if (event.resultingClientId) rememberPreviewDocument(event.resultingClientId, shown);
  return answerPreview(request, shown.port, url.pathname + url.search, shown.tab, '');
}

async function handlePreview(event, url) {
  const request = event.request;
  const match = PREVIEW_PATTERN.exec(url.pathname);
  if (!match) {
    return textResponse(404, 'Not a preview path.');
  }
  const port = Number(match[1]);
  if (port < 1 || port > 65535) {
    return textResponse(400, 'Invalid preview port.');
  }
  const path = withoutTabParam(url.search, match[2] || '/');
  let tab = tabParam(url.search);
  let requesterId = event.clientId || '';
  /* A page the preview shows is not the window that serves the port, and the tab it came from is in
     its own address, not in the address of its files. */
  const shown = await previewDocumentOf(requesterId);
  if (shown) {
    requesterId = '';
    tab = tab || shown.tab;
  }
  if (!tab && request.mode === 'navigate') {
    // a relative link of a preview page (<a href=about>) lands under the prefix with no tab: it keeps its page's
    const from = previewTarget(request.referrer) || previewPageAt(request.referrer);
    if (from && from.port === port) tab = from.tab;
  }
  if (event.resultingClientId) rememberPreviewDocument(event.resultingClientId, { port, tab });
  return answerPreview(request, port, path, tab, requesterId);
}

function answerPreview(request, port, path, tab, requesterId) {
  if (isDocumentRequest(request)) {
    return documentAnswer(request, port, path, tab, requesterId);
  }
  return forward(request, port, path, tab, requesterId, REQUEST_TIMEOUT_MS);
}

/** A page load: the one kind of request that can wait on a reload, and the one a reload can repeat. */
function isDocumentRequest(request) {
  return request.method === 'GET' && (request.mode === 'navigate' || request.destination === 'document');
}

/**
 * Hands one request to the container and returns what it answered, or the gateway's own answer when it
 * could not: this never throws. The gateway gives up after `limitMs`; the server the request was handed to
 * has its own limit and has no way to be told.
 */
async function forward(request, port, path, tab, requesterId, limitMs, options = {}) {
  const deadline = Date.now() + limitMs;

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
        if (options.onAsk) options.onAsk(client.id);
        const reply = await askClient(client, {
          id: self.crypto.randomUUID(),
          port,
          method: request.method,
          path,
          headers: headersToObject(request.headers),
          body,
        }, Math.min(deadline, budget), limitMs);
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
      return gatewayFailure(request, lastError, options.retryUrl);
    }
    return textResponse(
      502,
      'Preview failed: ' + (lastError && lastError.message ? lastError.message : String(lastError))
    );
  } catch (error) {
    if (error instanceof GatewayError) {
      return gatewayFailure(request, error, options.retryUrl);
    }
    return textResponse(502, 'Preview failed: ' + (error && error.message ? error.message : String(error)));
  }
}

/**
 * Page loads that the container has not answered yet, by port, tab and path. The waiting page reloads
 * itself, and a reload used to hand the container one more copy of the same request every time: the
 * gateway stopped waiting after its own limit, but the server never heard so, and with a container that
 * waits as long as a Next.js first compile takes, the copies would all still be there to render at
 * once when it ended. A page load for a page that already has a request out takes that request's
 * answer instead of making another; once the answer has been taken, the next load asks again, so a
 * reload still shows the page as it is now.
 */
const pendingDocuments = new Map();

/** The address of a page under the prefix, with the tab named: where a waiting page asks again, whatever address it was reached at. */
function previewAddress(port, path, tab) {
  const withTab = path + (tab ? (path.indexOf('?') >= 0 ? '&' : '?') + TAB_PARAM + '=' + encodeURIComponent(tab) : '');
  return PREVIEW_PATH_PREFIX + port + (withTab.charAt(0) === '/' ? '' : '/') + withTab;
}

async function documentAnswer(request, port, path, tab, requesterId) {
  const key = port + ' ' + tab + ' ' + path;
  const retryUrl = previewAddress(port, path, tab);
  let entry = pendingDocuments.get(key);
  if (entry && !entry.settled && entry.askedClientId) {
    /* The window that was asked is the only one that can answer. If it has gone (the playground tab was
       reloaded or closed) the request will never be answered: ask again instead of joining it. */
    let alive = null;
    try {
      alive = await self.clients.get(entry.askedClientId);
    } catch (error) {
      alive = null;
    }
    if (!alive && pendingDocuments.get(key) === entry) {
      pendingDocuments.delete(key);
      entry = undefined;
    }
  }
  if (!entry) {
    const own = { settled: false, response: null, done: null, askedClientId: '' };
    entry = own;
    own.done = forward(request, port, path, tab, requesterId, PENDING_DOCUMENT_LIFETIME_MS, {
      retryUrl,
      onAsk: (id) => { own.askedClientId = id; },
    }).then(
      (response) => { own.response = response; },
      (error) => { own.response = textResponse(502, 'Preview failed: ' + (error && error.message ? error.message : String(error))); }
    ).then(() => {
      own.settled = true;
      setTimeout(() => {
        if (pendingDocuments.get(key) === own) pendingDocuments.delete(key);
      }, SETTLED_DOCUMENT_RETENTION_MS);
    });
    pendingDocuments.set(key, own);
  }
  let timer = 0;
  const gaveUp = new Promise((resolve) => { timer = setTimeout(resolve, DOCUMENT_WAIT_MS); });
  await Promise.race([entry.done, gaveUp]);
  clearTimeout(timer);
  if (!entry.settled) {
    return waitingResponse('no answer after ' + Math.round(DOCUMENT_WAIT_MS / 1000) + ' s.', retryUrl);
  }
  if (pendingDocuments.get(key) === entry) pendingDocuments.delete(key);
  // each load that waited on one answer gets a body of its own: a body can be read once
  return entry.response.clone();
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
  const startedAt = Date.now();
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
      /* A page the preview shows is never the window that serves a port, so it is not a fallback either: asked,
         it would hold the request for the whole budget without ever answering. */
      const rest = (serving.length > 0 ? serving : clients).filter(
        (client) => !requester.includes(client) && !previewDocuments.has(client.id)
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
    if (remaining <= 0 || Date.now() - startedAt >= NO_CLIENT_TIMEOUT_MS) {
      throw new GatewayError(504, 'No OpenWebContainer page is open to serve this preview.');
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(CLIENT_POLL_MS, remaining)));
  }
}

function askClient(client, message, deadline, limitMs) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.onmessage = null;
      reject(new GatewayError(504, 'Preview request timed out after ' + limitMs + ' ms.'));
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
function waitingResponse(message, retryUrl) {
  /* The reload names the page's address under the prefix: a page reached at a root-relative address
     (/about, from a link of a preview page) would otherwise ask the playground's own server for itself. */
  const again = retryUrl ? ';url=' + retryUrl.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;') : '';
  const body = '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="3' + again + '">' +
    '<title>Waiting for the server</title>' +
    '<body style="font:16px system-ui,sans-serif;margin:2rem;line-height:1.5">' +
    '<h1 style="font-size:1.25rem">Still waiting for the server in the container</h1>' +
    '<p>It has not answered yet (' + message.replace(/[<&]/g, '') + ') A development server compiles a page the first ' +
    'time it is asked for, which can take many minutes here. This page keeps asking, and shows the page as soon ' +
    'as the server answers.</p>';
  return new Response(body, {
    status: 504,
    headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/**
 * A timeout of a page navigation waits and asks again; every other failure is the plain answer it always was.
 * Asking again is a GET: a form post that timed out is not repeated by a reload, so it gets the plain 504.
 */
function gatewayFailure(request, error, retryUrl) {
  if (isDocumentRequest(request) && isTimeout(error)) {
    return waitingResponse(error.message, retryUrl);
  }
  return textResponse(error.status, error.message);
}

/**
 * The gateway's own limit is a 504. The limits of the page's API and of the container's HTTP client reach
 * the gateway as a 502 from the page's handler ('Preview handler failed: HTTP request failed: request to
 * port 3000 timed out', 'Preview handler failed: Request timeout after N ms'). All of them mean the server has
 * not answered yet, and for a page load that is a reason to wait again, not to stop at an error page: a
 * first compile on a loaded machine has outlasted thirty minutes.
 */
function isTimeout(error) {
  return (error.status === 504 && /timed out/.test(error.message))
    || (error.status === 502 && /Preview handler failed: .*(timed out|timeout)/i.test(error.message));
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
