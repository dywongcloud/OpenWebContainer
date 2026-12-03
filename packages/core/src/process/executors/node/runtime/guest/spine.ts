/**
 * Guest-side runtime spine: synchronous host capability calls, asynchronous host operations
 * settled by the host, event targets that the host delivers to, and keep-alive holds.
 * Module snippets build on these helpers. Plain JavaScript, no template interpolation.
 */
export const SPINE_SRC = String.raw`
var PENDING_OPS = Object.create(null);
var nextOpId = 1;
var TARGETS = Object.create(null);
var nextTargetId = 1;

function operationError(envelope) {
  var err = new Error(envelope.message || envelope.code || 'operation failed');
  if (envelope.code) err.code = envelope.code;
  if (envelope.errno !== undefined) err.errno = envelope.errno;
  if (envelope.syscall) err.syscall = envelope.syscall;
  if (envelope.props) {
    var keys = Object.keys(envelope.props);
    for (var i = 0; i < keys.length; i++) err[keys[i]] = envelope.props[keys[i]];
  }
  return err;
}

function callCap(op, args) {
  var envelope = JSON.parse(host.cap(op, JSON.stringify(args === undefined ? {} : args)));
  if (!envelope.ok) throw operationError(envelope);
  return envelope.value;
}

/**
 * The ArrayBuffer behind a chunk of bytes. quickjs-emscripten reads an ArrayBuffer and not a view,
 * so a Buffer that is a window into a bigger buffer is copied into one of exactly its own length.
 */
function bytesBufferOf(chunk) {
  if (chunk.byteOffset === 0 && chunk.byteLength === chunk.buffer.byteLength) return chunk.buffer;
  var copy = new Uint8Array(chunk.byteLength);
  copy.set(chunk);
  return copy.buffer;
}

/* A capability over the binary channel: the payload goes as an ArrayBuffer and the JSON carries
   metadata only, so no codec runs over the bytes at either end. */
function callCapBytes(op, args, bytes) {
  var envelope = JSON.parse(host.capBytes(op, JSON.stringify(args === undefined ? {} : args), bytesBufferOf(bytes)));
  if (!envelope.ok) throw operationError(envelope);
  return envelope.value;
}

/* A capability whose answer is bytes too: host.capBytesOut hands back an ArrayBuffer, or a JSON
   error envelope string when the capability refused. The bytes are the whole point -- no codec.
   An older host bridge has no capBytesOut; fall back to the equivalent base64 capability so a
   mixed bundle still completes TLS records instead of breaking every one of them. */
function callCapBytesResult(op, args, bytes) {
  if (typeof host.capBytesOut !== 'function') {
    var legacy = op === 'tls.aead.sealBytes' ? 'tls.aead.seal'
      : op === 'tls.aead.openBytes' ? 'tls.aead.open' : null;
    if (legacy === null) throw new Error('an unsupported binary capability was requested');
    var copy = {}, keys = Object.keys(args || {});
    for (var k = 0; k < keys.length; k++) copy[keys[k]] = args[keys[k]];
    if (legacy === 'tls.aead.seal') copy.plaintext = encodeBase64(bytes);
    else copy.ciphertext = encodeBase64(bytes);
    var value = callCap(legacy, copy);
    return decodeBase64(legacy === 'tls.aead.seal' ? value.ciphertext : value.plaintext);
  }
  var answer = host.capBytesOut(op, JSON.stringify(args === undefined ? {} : args), bytesBufferOf(bytes));
  if (typeof answer === 'string') {
    var envelope = JSON.parse(answer);
    if (!envelope.ok) throw operationError(envelope);
    throw new Error(op + ' returned no bytes');
  }
  return new Uint8Array(answer);
}

function callOp(op, args) {
  var opId = nextOpId++;
  return new Promise(function (resolve, reject) {
    PENDING_OPS[opId] = { resolve: resolve, reject: reject };
    host.start(op, JSON.stringify(args === undefined ? {} : args), opId);
  });
}

function createTarget(handler) {
  var id = nextTargetId++;
  TARGETS[id] = handler;
  return id;
}

function deleteTarget(id) {
  delete TARGETS[id];
}

function holdRef(delta) {
  host.ref(delta);
}

api.settle = function (opId, envelopeJson) {
  var waiter = PENDING_OPS[opId];
  if (!waiter) return;
  delete PENDING_OPS[opId];
  var envelope = JSON.parse(envelopeJson);
  if (envelope.ok) waiter.resolve(envelope.value);
  else waiter.reject(operationError(envelope));
};

api.deliver = function (targetId, name, payloadJson, bytes) {
  var handler = TARGETS[targetId];
  if (!handler) return;
  handler(name, payloadJson === null || payloadJson === undefined ? undefined : JSON.parse(payloadJson), bytes);
};
`;
