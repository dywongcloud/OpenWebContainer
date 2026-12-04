/**
 * Guest source for the child family: child_process, worker_threads and cluster. Host half:
 * ../../capabilities/child.ts.
 *
 * Mechanism. Each child is a container process. Its stdout and stderr reach the parent as events
 * (stdio 'pipe'), are forwarded through the parent's output (stdio 'inherit', the default for fork,
 * worker_threads and cluster workers), or are dropped ('ignore'). The parent holds a ref from spawn
 * until the child exits, so the parent waits for its children as Node does.
 *
 * IPC (fork, cluster workers, worker_threads). A child boots with OWC_IPC_KIND (fork | cluster | worker)
 * and OWC_IPC_DATA (JSON with the spawn token, threadId, workerData or cluster id) in its environment.
 * The bootstrap hook at the end of this source reads them, deletes them from process.env, attaches an IPC
 * target with the child.ipcAttach capability, and installs process.send / process.connected /
 * process.disconnect (fork, cluster) or parentPort (worker). Messages cross as tagged JSON: undefined,
 * bigint, NaN and Infinity, Date, Map, Set and typed arrays keep their type; functions and symbols throw
 * DataCloneError. A fork or cluster child with the default 'json' IPC serialization instead crosses as
 * plain JSON: functions and symbols are dropped and Dates, Buffers and views lose their type. A Buffer is the one view that comes back a Uint8Array; every other kind keeps its own. A forked child or cluster worker holds a ref while it has 'message' or 'disconnect'
 * listeners, as Node's refCounted channel does. An uncaught error in a worker thread is sent to the parent
 * as an 'error' event before the thread exits with code 1.
 *
 * Synchronous family. spawnSync, execSync and execFileSync run the child to completion inside one capability
 * call (child.spawnSync): the host steps the child's jobs, timers and synchronous host calls until it exits. A
 * child that waits on asynchronous host work (network, a grandchild, a promise-returning capability) cannot be
 * stepped there, so the call reports ERR_NOT_SUPPORTED with the output written so far.
 *
 * Known gaps. A child's stdout and stderr are read as a whole after the child ends, not streamed as
 * they are written. There is no SCM_RIGHTS handle passing and no cluster networking (servers are not
 * shared between workers). A BroadcastChannel name reaches the workers of one process and not the
 * channels of another, as it does on a host; a MessagePort transferred to a worker keeps working on
 * the link the two ends share.
 */
export const SRC = String.raw`
var cpState = {
  kind: null,
  data: {},
  serialization: 'json',
  connected: false,
  held: false,
  port: null,
  target: 0,
  exitHooked: false,
  threadCount: 0,
  tokenCount: 0,
  channels: [],
  portClass: null,
  childClass: null,
  broadcastClass: null,
  /* The value handed to a transferList while it is being encoded, so a port inside it crosses as the
     link it names and one outside it is refused the way node refuses it. */
  transfer: null,
  /* The set of threads one BroadcastChannel name reaches: a worker shares its parent's, a forked or
     clustered child has one of its own, which is what node gives a channel in another process. */
  bcDomain: null
};

/* Every signal a host Node 24.15 answers to, and the number each one carries: the set
   os.constants.signals reports, which is also the set a kill validates against. A name outside it
   -- or a number no name carries, 7 and everything above 31 among them -- is ERR_UNKNOWN_SIGNAL on
   a host, raised before anything is signalled, so the child the signal was meant for is still
   running afterwards. A number names one signal: 6 is SIGABRT and not SIGIOT, the way a host
   reports the signal a child died of. */
var CP_SIGNAL_NUMBERS = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGIOT: 6, SIGBUS: 10,
  SIGFPE: 8, SIGKILL: 9, SIGUSR1: 30, SIGSEGV: 11, SIGUSR2: 31, SIGPIPE: 13, SIGALRM: 14,
  SIGTERM: 15, SIGCHLD: 20, SIGCONT: 19, SIGSTOP: 17, SIGTSTP: 18, SIGTTIN: 21, SIGTTOU: 22,
  SIGURG: 16, SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27, SIGWINCH: 28, SIGIO: 23,
  SIGINFO: 29, SIGSYS: 12
};
var cpSignalNames = {
  1: 'SIGHUP', 2: 'SIGINT', 3: 'SIGQUIT', 4: 'SIGILL', 5: 'SIGTRAP', 6: 'SIGABRT', 8: 'SIGFPE',
  9: 'SIGKILL', 10: 'SIGBUS', 11: 'SIGSEGV', 12: 'SIGSYS', 13: 'SIGPIPE', 14: 'SIGALRM',
  15: 'SIGTERM', 16: 'SIGURG', 17: 'SIGSTOP', 18: 'SIGTSTP', 19: 'SIGCONT', 20: 'SIGCHLD',
  21: 'SIGTTIN', 22: 'SIGTTOU', 23: 'SIGIO', 24: 'SIGXCPU', 25: 'SIGXFSZ', 26: 'SIGVTALRM',
  27: 'SIGPROF', 28: 'SIGWINCH', 29: 'SIGINFO', 30: 'SIGUSR1', 31: 'SIGUSR2'
};

/* worker_threads' shared environment data: a map a thread writes and the workers it starts read.
   Host node 24.15 keys it by the value it was handed, not by that value as text:
   setEnvironmentData(9, 'nine') is read back with getEnvironmentData(9) and getEnvironmentData('9')
   answers undefined. A worker is seeded with the keys its parent held when it started it, and a key
   a worker sets is its own -- the parent reads undefined for it, as it does on the host. */
var cpEnvData = new Map();

function cpEnvDataSnapshot() {
  var entries = [];
  cpEnvData.forEach(function (value, key) {
    entries.push([cpEncode(key), cpEncode(value)]);
  });
  return entries;
}

function cpEnvDataSeed(entries) {
  if (!Array.isArray(entries)) return;
  for (var i = 0; i < entries.length; i++) {
    var pair = entries[i];
    if (!Array.isArray(pair) || pair.length < 2) continue;
    cpEnvData.set(cpDecode(pair[0]), cpDecode(pair[1]));
  }
}

/* The one object 'env: SHARE_ENV' names. Host node 24.15 keeps it in the symbol registry --
   'worker_threads.SHARE_ENV === Symbol.for('nodejs.worker_threads.SHARE_ENV')' is true there -- so a
   symbol made with 'Symbol()' over the same words is not the one a program that looks the name up in
   the registry finds, and not the one another realm or another bundle hands over either. A symbol
   with no description of its own would also break the identity two requires of the module must see. */
var CP_SHARE_ENV = typeof Symbol === 'function' ? Symbol.for('nodejs.worker_threads.SHARE_ENV') : {};

/*
 * The environment a worker started with 'env: SHARE_ENV' shares with its parent: one copy the host
 * keeps, which both sides read and write through 'process.env'. The two are container processes with
 * heaps of their own, so the host's copy is the only one both can reach -- the same reason a
 * SharedArrayBuffer keeps its bytes there. A group is made from the environment the parent has when
 * it starts its first SHARE_ENV worker, and every SHARE_ENV worker after it joins that one group, as
 * a thread on a host shares the one object its parent has and not a copy per thread.
 */
var cpEnvShareId = 0;

function cpEnvShareRead(id) {
  var answer = callCap('shared.envRead', { id: id });
  return answer && answer.entries ? answer.entries : {};
}

/* The environment, written back to the host as it is after an ordinary write: what a child this
   process spawns later inherits, which is the same thing 'process.env.X = v' has always published. */
function cpEnvSharePublish(id) {
  host.setEnvJSON(JSON.stringify(cpEnvShareRead(id)));
}

function cpEnvShareInstall(id) {
  var store = {};
  var proto = Object.getPrototypeOf(proc.env);
  if (proto && proto !== Object.prototype) Object.setPrototypeOf(store, proto);
  var refresh = function () {
    var entries = cpEnvShareRead(id);
    Object.keys(store).forEach(function (key) { delete store[key]; });
    Object.keys(entries).forEach(function (key) { store[key] = entries[key]; });
  };
  refresh();
  proc.env = new Proxy(store, {
    /* A read is a read of the shared copy: the other side may have written since this one last
       looked. 'Reflect.get' keeps the prototype the environment already had, so the names an
       ordinary object answers for are still answered here. */
    get: function (target, name) {
      if (typeof name === 'symbol') return Reflect.get(target, name);
      refresh();
      return Reflect.get(target, name);
    },
    set: function (target, name, value) {
      if (typeof name === 'symbol') { target[name] = value; return true; }
      callCap('shared.envSet', { id: id, name: String(name), value: String(value) });
      target[String(name)] = String(value);
      cpEnvSharePublish(id);
      return true;
    },
    deleteProperty: function (target, name) {
      if (typeof name === 'symbol') { delete target[name]; return true; }
      callCap('shared.envDelete', { id: id, name: String(name) });
      delete target[String(name)];
      cpEnvSharePublish(id);
      return true;
    },
    has: function (target, name) {
      if (typeof name === 'symbol') return Reflect.has(target, name);
      refresh();
      return Reflect.has(target, name);
    },
    ownKeys: function (target) {
      refresh();
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor: function (target, name) {
      refresh();
      return Reflect.getOwnPropertyDescriptor(target, name);
    }
  });
}

/* The group of the parent's own side: opened from the environment the process has now, and kept, so
   that every SHARE_ENV worker it starts shares the one copy rather than a copy of its own. */
function cpEnvShareGroup() {
  if (cpEnvShareId === 0) {
    var entries = {};
    Object.keys(proc.env).forEach(function (key) { entries[key] = String(proc.env[key]); });
    cpEnvShareId = Number(callCap('shared.envCreate', { entries: entries }).id);
    cpEnvShareInstall(cpEnvShareId);
  }
  return cpEnvShareId;
}

/* A SharedArrayBuffer that crosses to another thread keeps sharing its memory there, so the bytes
   live on the host and both sides reach them through an id the buffer carries. A buffer that has
   never crossed answers for no id, and its atomics stay the local ones. */
var CP_SLAB = '__owcSlabId';

function cpSlabOf(buffer) {
  if (buffer === null || typeof buffer !== 'object') return null;
  var id = buffer[CP_SLAB];
  return typeof id === 'number' ? id : null;
}

function cpSlabMark(buffer, id) {
  try {
    Object.defineProperty(buffer, CP_SLAB, { value: id, writable: true, enumerable: false, configurable: true });
  } catch (ignored) {
    /* a buffer that will not carry the id keeps its own local memory, which is the old behaviour */
  }
}

function cpEE() {
  return requireBuiltin('events');
}

function cpError(message, code) {
  var err = new Error(message);
  if (code) err.code = code;
  return err;
}

function cpErrorJson(err) {
  var isObject = err !== null && typeof err === 'object';
  return {
    name: isObject && err.name ? String(err.name) : 'Error',
    message: isObject && err.message !== undefined ? String(err.message) : String(err),
    code: isObject && err.code !== undefined ? String(err.code) : undefined,
    stack: isObject && err.stack ? String(err.stack) : undefined
  };
}

function cpErrorFrom(json) {
  var err = new Error(json.message);
  if (json.name) err.name = json.name;
  if (json.code) err.code = json.code;
  if (json.stack) err.stack = json.stack;
  return err;
}

/* The typed array kinds a clone can hand back, in the order a Buffer is found in: a Buffer is a
   Uint8Array subclass, so its base class is the one its clone gets. */
var CP_VIEWS = ['Int8Array', 'Uint8Array', 'Uint8ClampedArray', 'Int16Array', 'Uint16Array',
  'Int32Array', 'Uint32Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'];

function cpViewClass(value) {
  for (var i = 0; i < CP_VIEWS.length; i++) {
    var Ctor = globalThis[CP_VIEWS[i]];
    if (typeof Ctor === 'function' && value instanceof Ctor) return CP_VIEWS[i];
  }
  return 'Uint8Array';
}

function cpEncode(value) {
  if (value === undefined) return { $t: 'u' };
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    return value === value && value !== Infinity && value !== -Infinity ? value : { $t: 'x', v: String(value) };
  }
  if (typeof value === 'bigint') return { $t: 'n', v: value.toString() };
  if (typeof value === 'function' || typeof value === 'symbol') {
    var cloneError = cpError(String(value) + ' could not be cloned.', 'ERR_DATA_CLONE');
    cloneError.name = 'DataCloneError';
    throw cloneError;
  }
  if (value instanceof Date) return { $t: 'd', v: value.getTime() };
  if (value instanceof Map) {
    var entries = [];
    value.forEach(function (item, key) {
      entries.push([cpEncode(key), cpEncode(item)]);
    });
    return { $t: 'M', v: entries };
  }
  if (value instanceof Set) {
    var members = [];
    value.forEach(function (item) {
      members.push(cpEncode(item));
    });
    return { $t: 'S', v: members };
  }
  if (value instanceof DataView) {
    /* A structured clone keeps the class of a view: host Node 24.15 answers DataView for a DataView
       and Int32Array for an Int32Array, and Uint8Array only for a Buffer. */
    return { $t: 'B', c: 'DataView', v: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  }
  if (ArrayBuffer.isView(value)) {
    /* Only the bytes cross, but the class does too: a Buffer is the one view whose clone is a
       Uint8Array, and a view of any other kind comes back as the kind it was posted as. A subclass
       answers the base class it extends, as it does on the host. */
    return {
      $t: 'B', c: cpViewClass(value),
      v: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64')
    };
  }
  /* A SharedArrayBuffer is the one buffer whose clone shares memory with the value it was cloned
     from, so its bytes are put on the host under an id and the clone is another window onto them:
     the constructor, the instanceof and byteLength a host answers, and a write either side made
     through Atomics is visible to the other. */
  if (typeof SharedArrayBuffer === 'function' && value instanceof SharedArrayBuffer) {
    var slabId = cpSlabOf(value);
    if (slabId === null) {
      slabId = Number(callCap('shared.create', {
        n: value.byteLength,
        bytes: Buffer.from(new Uint8Array(value)).toString('base64')
      }).id);
      cpSlabMark(value, slabId);
    }
    return { $t: 'SB', id: slabId, n: value.byteLength };
  }
  if (value instanceof ArrayBuffer) return { $t: 'AB', v: Buffer.from(value).toString('base64') };
  /* A MessagePort is not a value a clone copies, it is one a clone moves. Named in the transferList
     it crosses as the link its two ends share and the port itself is left detached, as on the host;
     not named there, node refuses the whole message with the words it uses for that refusal, and
     not with the text of some function the port happens to hold. */
  if (value instanceof cpPortClass()) {
    if (cpState.transfer !== null && cpState.transfer.indexOf(value) >= 0) return cpPortTransfer(value);
    var untransferred = cpError('Object that needs transfer was found in message but not listed in transferList', 'ERR_DATA_CLONE');
    untransferred.name = 'DataCloneError';
    throw untransferred;
  }
  if (Array.isArray(value)) {
    return value.map(function (item) {
      return cpEncode(item);
    });
  }
  var out = {};
  var keys = Object.keys(value);
  var tagged = false;
  for (var i = 0; i < keys.length; i++) {
    if (keys[i] === '$t') tagged = true;
    out[keys[i]] = cpEncode(value[keys[i]]);
  }
  return tagged ? { $t: 'o', v: out } : out;
}

function cpDecode(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map(function (item) {
      return cpDecode(item);
    });
  }
  if (Object.prototype.hasOwnProperty.call(value, '$t')) {
    switch (value.$t) {
      case 'u': return undefined;
      case 'x': return Number(value.v);
      case 'n': return BigInt(value.v);
      case 'd': return new Date(value.v);
      case 'M':
        return new Map(value.v.map(function (pair) {
          return [cpDecode(pair[0]), cpDecode(pair[1])];
        }));
      case 'S':
        return new Set(value.v.map(function (item) {
          return cpDecode(item);
        }));
      case 'B': {
        /* A structured clone keeps the class of a view: host Node 24.15 answers Int32Array for an
           Int32Array and DataView for a DataView, and Uint8Array only for a Buffer, so the class
           the value had where it was posted is part of the clone after all. */
        var raw = Buffer.from(value.v, 'base64');
        var bytes = new Uint8Array(raw.length);
        bytes.set(raw);
        var cls = value.c;
        if (cls === 'DataView') return new DataView(bytes.buffer, 0, bytes.byteLength);
        if (CP_VIEWS.indexOf(cls) < 0) return bytes;
        var Ctor = globalThis[cls];
        if (typeof Ctor !== 'function') return bytes;
        return new Ctor(bytes.buffer, 0, raw.length / Ctor.BYTES_PER_ELEMENT);
      }
      case 'SB': {
        var shared = new SharedArrayBuffer(value.n);
        cpSlabMark(shared, value.id);
        var slabBytes = Buffer.from(callCap('shared.read', { id: value.id, off: 0, len: value.n }), 'base64');
        new Uint8Array(shared).set(slabBytes);
        return shared;
      }
      /* A transferred port arrives as the link it was sent on: the port built here is the other end
         of the one that was transferred, and what either posts on it reaches the other. */
      case 'P': {
        var linked = new (cpPortClass())();
        cpPortJoin(linked, Number(value.id));
        return linked;
      }
      case 'AB': {
        var decoded = Buffer.from(value.v, 'base64');
        var buffer = new ArrayBuffer(decoded.length);
        new Uint8Array(buffer).set(decoded);
        return buffer;
      }
      case 'o': {
        var inner = {};
        var innerKeys = Object.keys(value.v);
        for (var j = 0; j < innerKeys.length; j++) {
          inner[innerKeys[j]] = cpDecode(value.v[innerKeys[j]]);
        }
        return inner;
      }
      default: break;
    }
  }
  var plain = {};
  var plainKeys = Object.keys(value);
  for (var k = 0; k < plainKeys.length; k++) {
    plain[plainKeys[k]] = cpDecode(value[plainKeys[k]]);
  }
  return plain;
}

/* The value a transferList holds while it is being encoded, so a port inside it crosses as a link
   and one outside it is refused: cpEncode reads it, and it is put back when the encode ends. */
function cpEncodeWith(value, list) {
  var previous = cpState.transfer;
  cpState.transfer = Array.isArray(list) ? list : null;
  try {
    return cpEncode(value);
  } finally {
    cpState.transfer = previous;
  }
}

/* Host child_process IPC defaults to serialization:'json': JSON.stringify drops function, symbol
   and undefined own properties, puts null in their array slots, converts Date/Buffer/typed arrays
   and NaN/Infinity/-0, and refuses nested BigInt and circular values with TypeError. Because
   cpJsonMessage returns JSON.parse(JSON.stringify(message)), a json-channel value reaching
   cpEncode is acyclic by construction and can never abort it with a cycle. Only worker_threads
   and a channel explicitly asked for 'advanced' (spawn/exec/execFile opts, fork, cluster,
   _forkChild's serializationMode) hand cpEncode the raw message; cpEncode has NO cycle
   detection, so a circular value on an advanced channel aborts the whole QuickJS runtime.
   That abort is PRE-EXISTING on the published tree, which used cpEncode on EVERY channel. */
function cpJsonMessage(message) {
  if (message === undefined) {
    var missing = new TypeError('The "message" argument must be specified');
    missing.code = 'ERR_MISSING_ARGS';
    throw missing;
  }
  var kind = typeof message;
  if (kind === 'function' || kind === 'symbol' || kind === 'bigint') {
    var shown = kind === 'function' ? 'function ' + String(message.name || '')
      : 'type ' + kind + ' (' + (kind === 'bigint' ? String(message) + 'n' : String(message)) + ')';
    var invalid = new TypeError('The "message" argument must be one of type string, object, number, or boolean. Received ' + shown);
    invalid.code = 'ERR_INVALID_ARG_TYPE';
    throw invalid;
  }
  var text = JSON.stringify(message);
  if (text === undefined) return undefined;
  return JSON.parse(text);
}

/* The bus: what a BroadcastChannel name and a transferred port's link are on the host, which is the
   only place two container processes meet -- they share no heap and no descriptor, and a worker is a
   process of its own here. An endpoint opens a key and every other endpoint open on it is reached by
   a post, in this process or in another. The frames one turn posted travel together in one delivery
   per process, and a process hands its own out in the order it made them, which is the order node
   hands them out in. */
var cpBus = { target: 0, sinks: Object.create(null), order: [], next: 1, flush: false };

/* Endpoint ids are made out of the pid so that two processes never make the same one: the host tells
   one post from another by this number alone. */
function cpBusNext() {
  return Number(proc.pid) * 1000000 + cpBus.next++;
}

function cpBusTarget() {
  if (cpBus.target === 0) cpBus.target = createTarget(cpOnBusFrame);
  return cpBus.target;
}

function cpBusOpen(key, id, sink) {
  cpBus.sinks[id] = sink;
  cpBus.order.push(id);
  callCap('shared.busOpen', { key: key, id: id, target: cpBusTarget() });
}

function cpBusClose(id) {
  if (cpBus.sinks[id] === undefined) return;
  delete cpBus.sinks[id];
  var at = cpBus.order.indexOf(id);
  if (at >= 0) cpBus.order.splice(at, 1);
  callCap('shared.busClose', { id: id });
}

function cpBusPost(key, id, frame) {
  callCap('shared.busPost', { key: key, from: id, frame: frame });
}

function cpBusFlush() {
  cpBus.flush = false;
  for (var i = 0; i < cpBus.order.length; i++) {
    var sink = cpBus.sinks[cpBus.order[i]];
    if (sink && typeof sink._flush === 'function') sink._flush();
  }
}

function cpOnBusFrame(name, payload) {
  if (name !== 'bus' || !payload || !Array.isArray(payload.items)) return;
  var items = payload.items;
  for (var i = 0; i < items.length; i++) {
    if (!Array.isArray(items[i])) continue;
    var sink = cpBus.sinks[items[i][0]];
    if (sink && typeof sink._receive === 'function') sink._receive(items[i][1]);
  }
  /* Everything this turn brought is queued now, so one flush hands it out: a channel's own messages
     in the order it was given them, and every channel before the one made after it. */
  if (!cpBus.flush) {
    cpBus.flush = true;
    queueMicrotask(cpBusFlush);
  }
}

/* The set of threads one BroadcastChannel name is open across: a worker shares its parent's, and a
   forked or clustered child has one of its own -- which is what node has, where a channel reaches the
   threads of one process and not the channels of another. */
function cpBusDomain() {
  if (cpState.bcDomain === null) cpState.bcDomain = String(proc.pid);
  return cpState.bcDomain;
}

/* MessagePort: messages are delivered asynchronously (setImmediate), and a port with 'message' listeners
   holds a ref until it is closed or unref'd, as Node does. A port with a _remote sender sends over IPC. */
function cpPortClass() {
  if (cpState.portClass) return cpState.portClass;
  var EE = cpEE();
  function MessagePort() {
    EE.call(this);
    this._q = [];
    this._started = false;
    this._closed = false;
    this._peer = null;
    this._remote = null;
    this._link = null;
    this._eid = 0;
    this._detached = false;
    this._refed = true;
    this._held = false;
    this._scheduled = false;
    var self = this;
    this.on('newListener', function (ev) {
      if (ev !== 'message') return;
      self._started = true;
      self._sync(true);
      self._schedule();
    });
    this.on('removeListener', function (ev) {
      if (ev === 'message') self._sync(false);
    });
  }
  MessagePort.prototype = Object.create(EE.prototype);
  MessagePort.prototype.constructor = MessagePort;
  MessagePort.prototype._sync = function (adding) {
    var live = !this._closed && this._started && this._refed;
    var want = live && (adding === true || this.listenerCount('message') > 0);
    if (want !== this._held) {
      this._held = want;
      holdRef(want ? 1 : -1);
    }
  };
  MessagePort.prototype._enqueue = function (value) {
    if (this._closed) return;
    this._q.push(value);
    this._schedule();
  };
  MessagePort.prototype._schedule = function () {
    if (this._scheduled || !this._started || this._closed || this._q.length === 0) return;
    this._scheduled = true;
    var self = this;
    setImmediate(function () {
      self._scheduled = false;
      while (self._started && !self._closed && self._q.length > 0) {
        self.emit('message', self._q.shift());
      }
    });
  };
  MessagePort.prototype.postMessage = function (value, transferList) {
    /* A detached port is the one that was transferred away: it has no end to reach any more, and on
       the host using it is silently nothing rather than an error. */
    if (this._closed || this._detached) return;
    var encoded = cpEncodeWith(value, transferList);
    /* A link is ahead of the peer: a transferred port's messages travel over the host, which is the
       only place this process and the one holding the other end meet. */
    if (this._link !== null) {
      cpBusPost('port:' + this._link, this._eid, encoded);
      return;
    }
    if (this._remote) {
      this._remote(encoded);
      return;
    }
    var peer = this._peer;
    if (peer && !peer._closed) peer._enqueue(cpDecode(encoded));
  };
  /* A frame the host handed this end of a link: queued, and handed out when the port is started, as
     a message from the port's own peer is. */
  MessagePort.prototype._receive = function (frame) {
    this._enqueue(cpDecode(frame));
  };
  MessagePort.prototype.start = function () {
    if (this._closed) return;
    this._started = true;
    this._sync(false);
    this._schedule();
  };
  MessagePort.prototype.close = function () {
    if (this._closed) return;
    this._closed = true;
    this._q = [];
    this._sync(false);
    var self = this;
    var peer = this._peer;
    setImmediate(function () {
      self.emit('close');
      if (peer && !peer._closed) peer.close();
    });
  };
  MessagePort.prototype.ref = function () {
    this._refed = true;
    this._sync(false);
    return this;
  };
  MessagePort.prototype.unref = function () {
    this._refed = false;
    this._sync(false);
    return this;
  };
  MessagePort.prototype.hasRef = function () {
    return this._held;
  };
  cpState.portClass = MessagePort;
  return MessagePort;
}

function cpMakeChannel() {
  var Port = cpPortClass();
  var a = new Port();
  var b = new Port();
  a._peer = b;
  b._peer = a;
  return { port1: a, port2: b };
}

/* A transferred port crosses as a link: an id on the host's bus that both the end it reaches and the
   end that stayed behind are open on, so what either posts arrives at the other. The port that
   crosses is detached -- it has no end of its own any more, which is what node leaves behind -- and
   the peer it had here, if it had one, moves onto the link in its place. */
function cpPortTransfer(port) {
  var id = port._link;
  if (id === null) {
    id = Number(callCap('shared.busLink', {}).id);
    var peer = port._peer;
    if (peer && !peer._closed) {
      peer._peer = null;
      peer._link = id;
      peer._eid = cpBusNext();
      cpBusOpen('port:' + id, peer._eid, peer);
    }
  }
  cpPortDetach(port);
  return { $t: 'P', id: id };
}

function cpPortDetach(port) {
  if (port._eid !== 0) cpBusClose(port._eid);
  port._eid = 0;
  port._link = null;
  port._peer = null;
  port._remote = null;
  port._q = [];
  port._detached = true;
  port._sync(false);
}

/* The end a transferred port is where it arrives: open on the link it came over. */
function cpPortJoin(port, id) {
  port._link = id;
  port._eid = cpBusNext();
  cpBusOpen('port:' + id, port._eid, port);
}

/* BroadcastChannel: a message posted on a name reaches every other channel open on that name and not
   the one that posted it, in this process or in a worker of it -- which is what node delivers across
   the threads of one process, and a worker is a process of its own here. Node's channel is an
   EventTarget and not an emitter: 'message' reaches onmessage and addEventListener as a MessageEvent,
   and an open channel holds a ref until it is closed or unref'd, which is why a host waits for one. */
function cpBroadcastClass() {
  if (cpState.broadcastClass) return cpState.broadcastClass;
  function cpBusKey(name) {
    return 'bc:' + cpBusDomain() + ':' + name;
  }
  function cpBusRef(state) {
    var want = !state.closed && state.refed;
    if (want === state.held) return;
    state.held = want;
    holdRef(want ? 1 : -1);
  }
  function BroadcastChannel(name) {
    if (!(this instanceof BroadcastChannel)) throw new TypeError("Constructor BroadcastChannel requires 'new'");
    var self = this;
    var eid = cpBusNext();
    var state = {
      name: String(name),
      closed: false,
      refed: true,
      held: false,
      queue: [],
      target: typeof EventTarget === 'function' ? new EventTarget() : null,
      onmessage: null,
      onmessageerror: null
    };
    Object.defineProperty(this, '_bcState', { value: state, enumerable: false });
    Object.defineProperty(this, '_bcId', { value: eid, enumerable: false });
    state._receive = function (frame) {
      if (state.closed) return;
      state.queue.push(frame);
    };
    state._flush = function () {
      while (state.queue.length > 0) {
        var data = cpDecode(state.queue.shift());
        if (state.closed) return;
        var event = null;
        if (typeof MessageEvent === 'function') {
          try {
            event = new MessageEvent('message', { data: data });
          } catch (ignored) {
            event = null;
          }
        }
        if (event === null) event = { type: 'message', data: data };
        if (typeof state.onmessage === 'function') state.onmessage.call(self, event);
        if (state.target !== null) state.target.dispatchEvent(event);
      }
    };
    cpBusOpen(cpBusKey(state.name), eid, state);
    cpBusRef(state);
  }
  BroadcastChannel.prototype.constructor = BroadcastChannel;
  Object.defineProperty(BroadcastChannel.prototype, 'name', {
    get: function () { return this._bcState.name; },
    enumerable: true, configurable: true
  });
  Object.defineProperty(BroadcastChannel.prototype, 'onmessage', {
    get: function () { return this._bcState.onmessage; },
    set: function (fn) { this._bcState.onmessage = typeof fn === 'function' ? fn : null; },
    enumerable: true, configurable: true
  });
  Object.defineProperty(BroadcastChannel.prototype, 'onmessageerror', {
    get: function () { return this._bcState.onmessageerror; },
    set: function (fn) { this._bcState.onmessageerror = typeof fn === 'function' ? fn : null; },
    enumerable: true, configurable: true
  });
  BroadcastChannel.prototype.postMessage = function (value) {
    var state = this._bcState;
    if (state.closed) throw new DOMException('This BroadcastChannel is already closed', 'InvalidStateError');
    cpBusPost(cpBusKey(state.name), this._bcId, cpEncode(value));
  };
  BroadcastChannel.prototype.close = function () {
    var state = this._bcState;
    if (state.closed) return;
    state.closed = true;
    state.queue = [];
    cpBusClose(this._bcId);
    cpBusRef(state);
  };
  BroadcastChannel.prototype.ref = function () {
    this._bcState.refed = true;
    cpBusRef(this._bcState);
    return this;
  };
  BroadcastChannel.prototype.unref = function () {
    this._bcState.refed = false;
    cpBusRef(this._bcState);
    return this;
  };
  /* Node reads these off EventTarget's prototype; this channel is not one, so they sit here. */
  BroadcastChannel.prototype.addEventListener = function () {
    var target = this._bcState.target;
    return target === null ? undefined : target.addEventListener.apply(target, arguments);
  };
  BroadcastChannel.prototype.removeEventListener = function () {
    var target = this._bcState.target;
    return target === null ? undefined : target.removeEventListener.apply(target, arguments);
  };
  BroadcastChannel.prototype.dispatchEvent = function () {
    var target = this._bcState.target;
    return target === null ? false : target.dispatchEvent.apply(target, arguments);
  };
  cpState.broadcastClass = BroadcastChannel;
  return BroadcastChannel;
}

function cpMode(value) {
  if (value === 'inherit' || value === 'ignore' || value === 'pipe') return value;
  if (value === 0 || value === 1 || value === 2 || (value !== null && typeof value === 'object')) return 'inherit';
  return 'pipe';
}

function cpStdio(stdio) {
  var list = typeof stdio === 'string' ? [stdio, stdio, stdio] : (Array.isArray(stdio) ? stdio : []);
  var ipc = false;
  for (var i = 0; i < list.length; i++) {
    if (list[i] === 'ipc') ipc = true;
  }
  return { modes: [cpMode(list[0]), cpMode(list[1]), cpMode(list[2])], ipc: ipc };
}

/* A host's spawn gives the child the environment it was handed and nothing of its own, and then
   fills in a PATH and a TERM the environment did not name: spawnSync of sh -c 'echo [$PATH]' with
   env { MYVAR: 'v' } reads /usr/gnu/bin:/usr/local/bin:/bin:/usr/bin:. on a host, not an empty
   string, and reads dumb for $TERM. */
var CP_DEFAULT_PATH = '/usr/gnu/bin:/usr/local/bin:/bin:/usr/bin:.';
var CP_DEFAULT_TERM = 'dumb';

function cpEnvObject(env) {
  var out = {};
  Object.keys(env).forEach(function (key) {
    if (env[key] !== undefined) out[key] = String(env[key]);
  });
  if (out.PATH === undefined) out.PATH = CP_DEFAULT_PATH;
  if (out.TERM === undefined) out.TERM = CP_DEFAULT_TERM;
  return out;
}

function cpCallbackFrom(args) {
  for (var i = args.length - 1; i >= 0; i--) {
    if (typeof args[i] === 'function') return args[i];
  }
  return null;
}

/* exec-style argument parsing: (args?, options?, callback?) after the file or command */
function cpParseCall(rest) {
  var list = Array.prototype.slice.call(rest);
  var callback = null;
  if (list.length > 0 && typeof list[list.length - 1] === 'function') callback = list.pop();
  var args = [];
  var opts = {};
  if (list.length > 0 && Array.isArray(list[0])) {
    args = list[0];
    if (list[1] && typeof list[1] === 'object') opts = list[1];
  } else if (list.length > 0 && list[0] && typeof list[0] === 'object') {
    opts = list[0];
  }
  return { args: args, opts: opts, cb: callback };
}

/* the guest's own IPC ref (process channel), held while a 'message' or 'disconnect' listener exists */
function cpSetRef(on) {
  if (on === cpState.held) return;
  cpState.held = on;
  holdRef(on ? 1 : -1);
}

function cpRefChild(child, on) {
  if (on) {
    if (!child._cpRef && !child._cpExited) {
      child._cpRef = true;
      holdRef(1);
    }
  } else if (child._cpRef) {
    child._cpRef = false;
    holdRef(-1);
  }
}

/* runs an action now if the child has started on the host, otherwise after its spawn settles */
function cpPost(child, action) {
  if (child._cpSpawned) action();
  else child._cpPending.push(action);
}

function cpClusterEmit(child, event, extra) {
  if (!child._cpCluster) return;
  var args = [event, child].concat(extra || []);
  child._cpCluster.emit.apply(child._cpCluster, args);
}

function cpEmitDisconnect(child) {
  child.emit('disconnect');
  cpClusterEmit(child, 'disconnect', []);
}

/* node's own diagnostics channels: the publish path lives in the diagnostics_channel family,
   whose snippet is an IIFE of its own, so it reaches this one through a global name. */
function dcPublish(name, data) {
  var publish = globalThis.__owcDcPublish;
  if (publish !== undefined) publish(name, data);
}

function cpSpawnCore(child, file, argv, options, extra) {
  var opts = options || {};
  var exe = String(file);
  var list = (argv || []).map(function (item) {
    return String(item);
  });
  var spawnfile = exe;
  if (opts.shell) {
    spawnfile = '/bin/sh';
    list = ['-c', [exe].concat(list).join(' ')];
    exe = 'sh';
  }
  var stdio = cpStdio(opts.stdio);
  var ipc = stdio.ipc || extra.ipc === true;
  var cwd = opts.cwd === undefined || opts.cwd === null ? undefined : String(opts.cwd);
  if (cwd !== undefined && cwd.charAt(0) !== '/') cwd = proc.cwd().replace(/\/$/, '') + '/' + cwd;
  cpState.tokenCount += 1;
  var token = proc.pid + ':' + cpState.tokenCount;
  child.spawnfile = spawnfile;
  child.spawnargs = [spawnfile].concat(list);
  child.connected = ipc;
  /* The channel a host's child carries on an IPC stdio and nothing otherwise: an object a program
     can test and hang ref/unref or listeners on. A worker thread is not a channel child, so it
     has none -- and a child with no IPC stdio leaves the property undefined, as a host does. */
  child.channel = ipc && extra.kind !== 'worker' ? new (cpEE())() : undefined;
  child._cpWorker = extra.kind === 'worker';
  /* All six spawn paths meet here. An advanced fork/cluster, or spawn/exec/execFile
     with options.serialization:'advanced', keeps the structured clone; everything
     else uses the host's default json IPC. The child reads the same mode from ipcData. */
  var cpSerialization = extra.kind === 'worker'
    || extra.serialization === 'advanced'
    || opts.serialization === 'advanced' ? 'advanced' : 'json';
  child._cpSerialization = cpSerialization;
  child._cpCluster = extra.cluster || null;
  child._cpSpawned = false;
  child._cpExited = false;
  child._cpRef = false;
  child._cpTimer = null;
  child._cpPending = [];
  child._cpQueue = [];
  /* Node gives a child its pid the moment spawn returns; the container's own spawn settles on a later
     turn, so the pid is taken from the host now and the child is registered under it when it starts. */
  var reserved = callCap('child.reservePid', {});
  child.pid = Number(reserved.pid);
  /* A host's spawn is one process handle and one pipe for every stdio it was asked to pipe, and node
     reports both before spawn returns: PROCESSWRAP for the child itself, then a PIPEWRAP per pipe.
     The pipes are numbered the way the descriptors are, so they are opened below, once the streams
     exist. Both are null while no hook is enabled, which is what leaves an ordinary spawn as it was. */
  child._cpAsyncProcess = asyncOpenResource('PROCESSWRAP', child);
  child._cpAsyncPipes = [null, null, null];
  var stream = requireBuiltin('stream');
  /* A Worker reads its two streams off the prototype, so the stream is kept under a name of its own
     as well as on the child: an own property cannot shadow an accessor that has no setter. */
  if (stdio.modes[1] === 'pipe') {
    var outPipe = new stream.Readable({ read: function () {} });
    child._cpStdout = outPipe;
    child.stdout = outPipe;
  }
  if (stdio.modes[2] === 'pipe') {
    var errPipe = new stream.Readable({ read: function () {} });
    child._cpStderr = errPipe;
    child.stderr = errPipe;
  }
  if (stdio.modes[0] === 'pipe') {
    child.stdin = new stream.Writable({
      write: function (chunk, encoding, done) {
        var text = String(chunk);
        cpPost(child, function () {
          callCap('child.stdin', { pid: child.pid, data: text });
        });
        done();
      },
      /* The parent's end of file is the child's: a reader there sees end of input, as in Node. */
      final: function (done) {
        cpPost(child, function () {
          callCap('child.stdinEnd', { pid: child.pid });
        });
        done();
      }
    });
  }
  child.stdio = [child.stdin, child.stdout, child.stderr];
  /* The three pipes, in the order a host numbers them: fd 0, then 1, then 2. The two the child writes
     are closed by the streams themselves, when a reader has read them to their end; the one the
     parent writes dies with the child, as a host's does, which is cpAsyncGone below. */
  var piped = child.stdio;
  for (var pfd = 0; pfd < 3; pfd++) {
    if (!piped[pfd]) continue;
    cpOpenPipe(child, pfd, piped[pfd]);
  }
  child._cpTarget = createTarget(function (name, payload) {
    cpOnEvent(child, payload);
  });
  if (Number(opts.timeout) > 0) {
    child._cpTimer = setTimeout(function () {
      cpKill(child, opts.killSignal);
    }, Number(opts.timeout));
  }
  cpRefChild(child, true);
  if (ipc || extra.kind === 'worker') cpHookParentExit();
  /* The child_process channel: one publish per child spawned -- a worker thread is not one, and
     node names the object it hands over process, not child. */
  if (extra.kind === 'child') dcPublish('child_process', { process: child });
  callOp('child.spawn', {
    pid: child.pid,
    file: exe,
    args: list,
    cwd: cwd,
    env: opts.env && typeof opts.env === 'object' ? cpEnvObject(opts.env) : null,
    stdio: stdio.modes,
    ipc: ipc,
    ipcKind: extra.ipcKind || null,
    ipcData: Object.assign({}, extra.ipcData || {}, { serialization: cpSerialization }),
    token: token,
    kind: extra.kind,
    target: child._cpTarget,
    /* The host arms the deadline a guest timer cannot keep: a child that never calls the host holds
       the host thread, and a timer armed for this timeout would not fire until the child had gone. */
    timeout: Number(opts.timeout) > 0 ? Number(opts.timeout) : 0,
    killSignal: cpKillName(opts.killSignal)
  }).then(function (result) {
    cpSpawnedOk(child, result.pid);
  }, function (error) {
    cpSpawnFailed(child, error);
  });
  return child;
}

function cpSpawnedOk(child, pid) {
  child.pid = pid;
  child._cpSpawned = true;
  if (child._cpWorker) child.emit('online');
  else child.emit('spawn');
  if (child._cpCluster) cpClusterEmit(child, 'online', []);
  var actions = child._cpPending.splice(0);
  for (var i = 0; i < actions.length; i++) actions[i]();
  var events = child._cpQueue.splice(0);
  for (var j = 0; j < events.length; j++) cpOnEvent(child, events[j]);
}

function cpSpawnFailed(child, error) {
  child._cpExited = true;
  child.connected = false;
  // a child that never started has no pid, as in Node
  child.pid = undefined;
  if (child._cpTimer) clearTimeout(child._cpTimer);
  cpRefChild(child, false);
  var errno = error && typeof error.errno === 'number' ? error.errno : -2;
  child.emit('error', error);
  proc.nextTick(function () {
    child.emit('close', errno, null);
    cpAsyncGone(child);
  });
}

function cpOnEvent(child, ev) {
  if (!child._cpSpawned) {
    child._cpQueue.push(ev);
    return;
  }
  if (ev.k === 'out') {
    var stream = ev.fd === 2 ? child.stderr : child.stdout;
    if (stream) stream.push(Buffer.from(ev.s, 'utf8'));
    /* A worker's console output is read off w.stdout and w.stderr, and it also reaches the parent's
       own output unless the option that stops that was given -- which is what makes one
       console.log in a worker print on both, as it does on host node 24.15. */
    if (child._cpWorker) {
      var forward = ev.fd === 2 ? child._cpForwardErr : child._cpForwardOut;
      if (forward === undefined || forward === true) {
        if (ev.fd === 2) host.stderr(ev.s);
        else host.stdout(ev.s);
      }
    }
  } else if (ev.k === 'exit') {
    cpExit(child, ev.code, ev.signal, ev.timedOut === true);
  } else if (ev.k === 'error') {
    /* A worker the parent has terminated reports nothing more: host node 24.15 emits no 'error' for
       a thread it stopped, and the abort that ends a terminated worker is not the caller's event. */
    if (child._cpWorker && child._cpTerminated) return;
    child.emit('error', cpErrorFrom(ev.e));
  } else if (ev.k === 'ipc') {
    cpIpc(child, ev.f);
  } else if (ev.k === 'ipcdown') {
    if (child.connected) {
      child.connected = false;
      cpEmitDisconnect(child);
    }
  }
}

/* One PIPEWRAP for one pipe of a spawned child: node reports it when the pipe is made and destroys
   it when the pipe closes. The write end (fd 0) is not one a stream closes on its own -- it goes when
   the child goes -- so only the two read ends are tied to their stream's 'close'. */
function cpOpenPipe(child, fd, pipe) {
  var close = asyncOpenResource('PIPEWRAP', pipe);
  if (close === null) return;
  child._cpAsyncPipes[fd] = function cpClosedPipe() {
    if (child._cpAsyncPipes[fd] === null) return;
    child._cpAsyncPipes[fd] = null;
    close();
  };
  if (fd !== 0) pipe.once('close', child._cpAsyncPipes[fd]);
}

/* The child's own handle and the pipe the parent wrote to it: both are gone once the child's 'close'
   has been emitted, the handle first, as a host reports them. */
function cpAsyncGone(child) {
  if (child._cpAsyncProcess) {
    child._cpAsyncProcess();
    child._cpAsyncProcess = null;
  }
  if (!child._cpAsyncPipes) return;
  /* What nothing read to its end goes with the child: the two read ends when no reader ever closed
     them, and the write end last, which is the order a host destroys them in. */
  for (var fd = 1; fd < 3; fd++) {
    if (child._cpAsyncPipes[fd]) child._cpAsyncPipes[fd]();
  }
  if (child._cpAsyncPipes[0]) child._cpAsyncPipes[0]();
}

/* A host shuts the read end of each pipe it made for a child as that child goes, and node reports
   every one of them: a SHUTDOWNWRAP, triggered by the pipe it shut, with a before and an after
   around the shutdown and a destroy once it has settled. */
function cpShutPipe(pipe) {
  asyncWrapResource('SHUTDOWNWRAP', function () { pipe.push(null); }, true)();
}

function cpExit(child, code, signal, timedOut) {
  if (child._cpExited) return;
  child._cpExited = true;
  if (child._cpTimer) clearTimeout(child._cpTimer);
  /* The spawn's own timeout ended this child on the host: the kill a caller reads on "killed"
     happened, even though the timer above never got a turn to make it. */
  if (timedOut) child.killed = true;
  /* A worker that was stopped ends with status 1: the thread did not choose to exit. A worker that
     ended on its own keeps the status it chose, and one with no status keeps 0 -- including one
     'terminate()' reached only after its own end was already under way, which is why host node
     24.15 answers 0 for a worker terminated the moment its message arrived. 'signal' is the mark of
     the kill that landed: a worker no kill reached carries none. */
  var exitCode = child._cpWorker
    ? (signal !== null && signal !== undefined ? 1 : (code === null ? 0 : code))
    : code;
  child.exitCode = exitCode;
  child.signalCode = signal;
  cpRefChild(child, false);
  if (child.connected) {
    child.connected = false;
    cpEmitDisconnect(child);
  }
  cpCloseWhenDone(child, exitCode, signal);
}

function cpEmitExit(child, code, signal) {
  child.emit('exit', code, signal);
  cpClusterEmit(child, 'exit', [code, signal]);
}

/* 'exit' and 'close' follow the child's end once every piped stream that is being read has ended
   and closed; unread streams do not hold them. A host reads a child's pipe and reaches its end
   before it reaps the child, so by the time the host reports the child's exit and close, a
   destination the child's stdout was piped into has ended, finished, been unpiped and closed. The
   container hands a piped stream its output in one turn, which left 'close' ahead of a destination
   that had not ended yet; waiting for the read side's own close and then for one turn of the loop
   puts the destination's close first, as it comes first on a host. */
function cpCloseWhenDone(child, code, signal) {
  var waiting = [];
  /* stderr before stdout, which is the order a host shuts them in. */
  var streams = [child.stderr, child.stdout];
  for (var i = 0; i < streams.length; i++) {
    var stream = streams[i];
    if (!stream) continue;
    cpShutPipe(stream);
    if (stream.listenerCount('data') > 0 || stream.readableFlowing === true) waiting.push(stream);
  }
  if (waiting.length === 0) {
    cpEmitExit(child, code, signal);
    proc.nextTick(function () {
      child.emit('close', code, signal);
      cpAsyncGone(child);
    });
    return;
  }
  var left = waiting.length;
  waiting.forEach(function (stream) {
    stream.once('close', function () {
      left -= 1;
      if (left > 0) return;
      setImmediate(function () {
        cpEmitExit(child, code, signal);
        child.emit('close', code, signal);
        cpAsyncGone(child);
      });
    });
  });
}

function cpIpc(child, frame) {
  if (frame.t === 'm') {
    var message = cpDecode(frame.v);
    child.emit('message', message, undefined);
    cpClusterEmit(child, 'message', [message]);
  } else if (frame.t === 'e') {
    /* An uncaught error in a worker is an 'error' event on the Worker, and with no listener left
       on it host node 24.15 does not swallow it: emitting at a listener-less Worker throws, the
       throw leaves the message callback that carried the error, and that is the route a throw
       out of any other callback takes -- the parent's own 'uncaughtException' listener is given
       the error and the parent runs on, or, with none at all, the report is written and the
       process ends with status 1. Emitting it straight at a Worker that had stopped listening
       threw out of the delivery instead, which is a fault the host's own route does not have: it
       ended the parent with status 1, printed the worker's frame on stderr and asked no listener
       at all. A Worker that is still listening is left exactly as it was. */
    var failed = cpErrorFrom(frame.v);
    if (child.listenerCount('error') > 0) child.emit('error', failed);
    else uncaughtFromCallback(failed);
  }
}

function cpKillName(signal) {
  if (typeof signal === 'number') return cpSignalNames[signal] || 'SIGTERM';
  return String(signal === undefined || signal === null ? 'SIGTERM' : signal);
}

/* The words a host writes for a signal it does not know: 'Unknown signal: NOPE' for a name, and
   the value as Node renders it for anything else -- '{}' for an object, which String() would make
   '[object Object]'. The code rides in String() of the error as well as in 'code', the way a host
   TypeError carries it. */
function cpSignalUnknown(signal) {
  var shown = String(signal);
  if (signal !== null && typeof signal === 'object') {
    var util = requireBuiltin('util');
    if (util !== undefined && util !== null && typeof util.inspect === 'function') {
      shown = util.inspect(signal);
    }
  }
  var bad = new TypeError('Unknown signal: ' + shown);
  bad.code = 'ERR_UNKNOWN_SIGNAL';
  bad.toString = function () {
    return 'TypeError [ERR_UNKNOWN_SIGNAL]: ' + String(this.message);
  };
  return bad;
}

/* The one signal a kill sends. undefined is SIGTERM; 0 is not a signal at all but the question
   whether the child is still there, and it is the one number a host answers true without ending
   anything; a name is read the way a host reads it, upper-cased, so 'sigterm' ends a child of
   SIGTERM; and a number is the name that number carries. Everything else -- null, a boolean, a
   fraction, a name no signal has -- throws before the child is looked at, which is what leaves a
   child that cannot be signalled running and makes kill of a child that has already left answer
   false for a real signal and throw for a made-up one. */
function cpKillSignalOf(signal) {
  if (signal === undefined) return 'SIGTERM';
  if (typeof signal === 'number') {
    if (signal === 0) return 0;
    if (signal !== signal || signal % 1 !== 0) throw cpSignalUnknown(signal);
    var named = cpSignalNames[signal];
    if (named === undefined) throw cpSignalUnknown(signal);
    return named;
  }
  if (typeof signal === 'string') {
    var upper = signal.toUpperCase();
    if (CP_SIGNAL_NUMBERS[upper] === undefined) throw cpSignalUnknown(signal);
    return upper;
  }
  throw cpSignalUnknown(signal);
}

function cpKill(child, signal) {
  var name = cpKillSignalOf(signal);
  if (!child._cpSpawned || child._cpExited) return false;
  if (name === 0) return true;
  var ok = callCap('child.kill', { pid: child.pid, signal: name });
  if (ok) child.killed = true;
  return ok === true;
}

function cpSendToChild(child, message, callback, transferList) {
  if (!child.connected) {
    var closed = cpError('Channel closed', 'ERR_IPC_CHANNEL_CLOSED');
    if (typeof callback === 'function') proc.nextTick(callback, closed);
    else proc.nextTick(function () {
      child.emit('error', closed);
    });
    return false;
  }
  if (child._cpSerialization !== 'advanced') {
    message = cpJsonMessage(message);
    /* A toJSON that answers undefined makes JSON.stringify answer undefined. This
       is a DELIBERATE divergence from Node, not host parity: host Node serializes
       this as the literal undefined frame, which the child cannot parse and dies
       with SyntaxError: "undefined" is not valid JSON (and ERR_IPC_CHANNEL_CLOSED
       for the parent). Here the send succeeds and NO frame is posted, so the child
       stays alive. We choose the silent drop over killing the container process;
       witness and document it rather than claiming parity. */
    if (message === undefined) {
      if (typeof callback === 'function') proc.nextTick(callback, null);
      return true;
    }
  }
  var frame = { t: 'm', v: cpEncodeWith(message, transferList) };
  cpPost(child, function () {
    callCap('child.sendToChild', { pid: child.pid, frame: frame });
  });
  if (typeof callback === 'function') proc.nextTick(callback, null);
  return true;
}

function cpDisconnectChild(child) {
  if (!child.connected) return;
  child.connected = false;
  cpPost(child, function () {
    callCap('child.disconnectChild', { pid: child.pid });
  });
  proc.nextTick(function () {
    cpEmitDisconnect(child);
  });
}

function cpChannelSend(message, callback) {
  if (!cpState.connected) {
    var closed = cpError('Channel closed', 'ERR_IPC_CHANNEL_CLOSED');
    if (typeof callback === 'function') proc.nextTick(callback, closed);
    else proc.nextTick(function () {
      proc.emit('error', closed);
    });
    return false;
  }
  if (cpState.serialization !== 'advanced') {
    message = cpJsonMessage(message);
    if (message === undefined) {
      if (typeof callback === 'function') proc.nextTick(callback, null);
      return true;
    }
  }
  callCap('child.sendToParent', { frame: { t: 'm', v: cpEncode(message) } });
  if (typeof callback === 'function') proc.nextTick(callback, null);
  return true;
}

function cpChildClass() {
  if (cpState.childClass) return cpState.childClass;
  var EE = cpEE();
  function ChildProcess() {
    EE.call(this);
    this.pid = undefined;
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.connected = false;
    this.spawnfile = undefined;
    this.spawnargs = [];
    this.stdin = null;
    this.stdout = null;
    this.stderr = null;
    this.stdio = [null, null, null];
  }
  ChildProcess.prototype = Object.create(EE.prototype);
  ChildProcess.prototype.constructor = ChildProcess;
  ChildProcess.prototype.kill = function (signal) {
    return cpKill(this, signal);
  };
  ChildProcess.prototype.send = function (message) {
    return cpSendToChild(this, message, cpCallbackFrom(arguments));
  };
  ChildProcess.prototype.disconnect = function () {
    cpDisconnectChild(this);
  };
  ChildProcess.prototype.ref = function () {
    cpRefChild(this, true);
    return this;
  };
  ChildProcess.prototype.unref = function () {
    cpRefChild(this, false);
    return this;
  };
  cpState.childClass = ChildProcess;
  return ChildProcess;
}

/* The instance surface host node 24.15 gives a Worker: the four numbers of its resource limits, a
   performance object of its own, the cpu and heap calls, and the two streams its console output can
   be read off. The worker's stdout and stderr are piped to the parent here, so they exist to be
   read; what is read off them is carried to the parent's own output too unless the option that stops
   that was given, which is the same two places a worker's console.log reaches on a host. */
var CP_WORKER_LIMIT_NAMES = ['maxYoungGenerationSizeMb', 'maxOldGenerationSizeMb', 'codeRangeSizeMb', 'stackSizeMb'];
/* The four numbers a thread reads as its own when its parent asked for none of them: the heap the
   runtime gives a worker of its own accord, measured on host node 24.15 -- 192 MB of young
   generation, 4096 MB of old, a code range it does not cap and a 4 MB stack. */
var CP_WORKER_LIMITS = { maxYoungGenerationSizeMb: 192, maxOldGenerationSizeMb: 4096, codeRangeSizeMb: 0, stackSizeMb: 4 };
/* What a parent's handle reads on the turn it started the worker, before the thread has answered
   for itself: the limits it asked for are the ones it knows, the ones it did not ask for are -1,
   and the stack is the one the thread was given, because node gives a thread its stack as it
   starts it. Measured on host node 24.15, where the same handle reads the four numbers from the
   next turn on and '{}' once the thread is gone. */
var CP_WORKER_LIMITS_UNKNOWN = { maxYoungGenerationSizeMb: -1, maxOldGenerationSizeMb: -1, codeRangeSizeMb: -1, stackSizeMb: 4 };

/* A stack is the one limit a host keeps a floor under: a 'stackSizeMb' of 0 or of -1 leaves the
   4 MB default standing, where a heap limit of 0 is taken as it was given. */
function cpWorkerStack(options) {
  var asked = options && typeof options === 'object' ? options.stackSizeMb : undefined;
  return typeof asked === 'number' && asked > 0 ? asked : CP_WORKER_LIMITS.stackSizeMb;
}

/* The four numbers the thread reports as its own: the defaults above, over which the limits the
   parent asked for are written. */
function cpWorkerLimits(options) {
  var limits = {};
  for (var i = 0; i < CP_WORKER_LIMIT_NAMES.length; i++) {
    var name = CP_WORKER_LIMIT_NAMES[i];
    limits[name] = CP_WORKER_LIMITS[name];
  }
  if (options && typeof options === 'object') {
    for (var j = 0; j < CP_WORKER_LIMIT_NAMES.length; j++) {
      var key = CP_WORKER_LIMIT_NAMES[j];
      if (typeof options[key] !== 'number') continue;
      limits[key] = options[key];
    }
  }
  limits.stackSizeMb = cpWorkerStack(options);
  return limits;
}

/* The same four as the parent's handle reads them on the turn the worker started: the ones it
   asked for, -1 beside them, and the stack the thread was given. */
function cpWorkerLimitsPending(options) {
  var limits = {};
  for (var i = 0; i < CP_WORKER_LIMIT_NAMES.length; i++) {
    var name = CP_WORKER_LIMIT_NAMES[i];
    limits[name] = CP_WORKER_LIMITS_UNKNOWN[name];
  }
  if (options && typeof options === 'object') {
    for (var j = 0; j < CP_WORKER_LIMIT_NAMES.length; j++) {
      var key = CP_WORKER_LIMIT_NAMES[j];
      if (key === 'stackSizeMb') continue;
      if (typeof options[key] !== 'number') continue;
      limits[key] = options[key];
    }
  }
  limits.stackSizeMb = cpWorkerStack(options);
  return limits;
}

/* The 'execArgv' a Worker may be started with: the options of host node 24.15 that belong to a
   thread rather than to the process, measured on that host -- one
   'new Worker('', { eval: true, execArgv: [name + '=v'] })' for each of the 271 names
   'process.allowedNodeEnvironmentFlags' reports, of which 195 are accepted and 76 are refused
   with ERR_WORKER_INVALID_EXEC_ARGV. The refused ones are the options of the process and not of an
   isolate: '--max-old-space-size', '--expose-gc', '--stack-trace-limit', '--use-largepages', and
   '--title' among them although NODE_OPTIONS allows it -- which is why the set is not
   'process.allowedNodeEnvironmentFlags' and had to be measured. */
var CP_WORKER_EXEC_ARGV_ALLOWED = (
  '--addons --allow-addons --allow-child-process --allow-fs-read --allow-fs-write --allow-inspector ' +
  '--allow-wasi --allow-worker --async-context-frame --conditions --cpu-prof --debug-port ' +
  '--deprecation --diagnostic-dir --disable-sigusr1 --disable-warning --dns-result-order ' +
  '--enable-network-family-autoselection --enable-source-maps --entry-url ' +
  '--es-module-specifier-resolution --experimental-abortcontroller --experimental-addon-modules ' +
  '--experimental-detect-module --experimental-eventsource --experimental-fetch ' +
  '--experimental-global-customevent --experimental-global-navigator --experimental-global-webcrypto ' +
  '--experimental-import-meta-resolve --experimental-json-modules --experimental-loader ' +
  '--experimental-modules --experimental-print-required-tla --experimental-quic ' +
  '--experimental-repl-await --experimental-report --experimental-require-module ' +
  '--experimental-specifier-resolution --experimental-sqlite --experimental-strip-types ' +
  '--experimental-test-isolation --experimental-top-level-await --experimental-transform-types ' +
  '--experimental-vm-modules --experimental-wasi-unstable-preview1 --experimental-wasm-modules ' +
  '--experimental-websocket --experimental-webstorage --experimental-worker ' +
  '--extra-info-on-fatal-exception --force-async-hooks-checks --force-context-aware ' +
  '--force-node-api-uncaught-exceptions-policy --frozen-intrinsics --global-search-paths ' +
  '--heap-prof --heapsnapshot-near-heap-limit --heapsnapshot-signal --http-parser --import ' +
  '--insecure-http-parser --inspect --inspect-brk --inspect-port --inspect-wait --loader ' +
  '--localstorage-file --max-http-header-size --napi-modules --network-family-autoselection ' +
  '--network-family-autoselection-attempt-timeout --no-addons --no-allow-addons ' +
  '--no-allow-child-process --no-allow-inspector --no-allow-wasi --no-allow-worker ' +
  '--no-async-context-frame --no-cpu-prof --no-deprecation --no-disable-sigusr1 ' +
  '--no-enable-source-maps --no-entry-url --no-experimental-addon-modules ' +
  '--no-experimental-detect-module --no-experimental-eventsource ' +
  '--no-experimental-global-navigator --no-experimental-import-meta-resolve ' +
  '--no-experimental-print-required-tla --no-experimental-repl-await --no-experimental-require-module ' +
  '--no-experimental-shadow-realm --no-experimental-sqlite --no-experimental-transform-types ' +
  '--no-experimental-vm-modules --no-experimental-websocket --no-experimental-webstorage ' +
  '--no-extra-info-on-fatal-exception --no-force-async-hooks-checks --no-force-context-aware ' +
  '--no-force-node-api-uncaught-exceptions-policy --no-frozen-intrinsics --no-global-search-paths ' +
  '--no-heap-prof --no-insecure-http-parser --no-network-family-autoselection ' +
  '--no-pending-deprecation --no-permission --no-preserve-symlinks --no-preserve-symlinks-main ' +
  '--no-report-exclude-env --no-report-exclude-network --no-report-on-signal ' +
  '--no-report-uncaught-exception --no-require-module --no-strip-types --no-test-only ' +
  '--no-throw-deprecation --no-tls-max-v1.2 --no-tls-max-v1.3 --no-tls-min-v1.0 --no-tls-min-v1.1 ' +
  '--no-tls-min-v1.2 --no-tls-min-v1.3 --no-trace-deprecation --no-trace-env --no-trace-env-js-stack ' +
  '--no-trace-env-native-stack --no-trace-exit --no-trace-promises --no-trace-sync-io --no-trace-tls ' +
  '--no-trace-uncaught --no-trace-warnings --no-track-heap-objects --no-use-env-proxy ' +
  '--no-verify-base-objects --no-warnings --no-watch --no-watch-preserve-output --pending-deprecation ' +
  '--permission --preserve-symlinks --preserve-symlinks-main --prof-process --redirect-warnings ' +
  '--report-exclude-env --report-exclude-network --report-on-signal --report-signal ' +
  '--report-uncaught-exception --require --require-module --strip-types --test-coverage-branches ' +
  '--test-coverage-exclude --test-coverage-functions --test-coverage-include --test-coverage-lines ' +
  '--test-global-setup --test-isolation --test-name-pattern --test-only --test-reporter ' +
  '--test-reporter-destination --test-rerun-failures --test-shard --test-skip-pattern ' +
  '--throw-deprecation --tls-keylog --tls-max-v1.2 --tls-max-v1.3 --tls-min-v1.0 --tls-min-v1.1 ' +
  '--tls-min-v1.2 --tls-min-v1.3 --trace-deprecation --trace-env --trace-env-js-stack ' +
  '--trace-env-native-stack --trace-exit --trace-promises --trace-sync-io --trace-tls ' +
  '--trace-uncaught --trace-warnings --track-heap-objects --use-env-proxy --verify-base-objects ' +
  '--warnings --watch --watch-kill-signal --watch-path --watch-preserve-output'
).split(' ');

/* Of those, the ones a value belongs to: node refuses a bare '--require' -- one given without its
   module -- in the same sentence it refuses a flag it does not allow. */
var CP_WORKER_EXEC_ARGV_VALUED = (
  '--allow-fs-read --allow-fs-write --conditions --debug-port --diagnostic-dir --disable-warning ' +
  '--dns-result-order --experimental-loader --experimental-test-isolation ' +
  '--heapsnapshot-near-heap-limit --heapsnapshot-signal --import --inspect-port --loader ' +
  '--localstorage-file --max-http-header-size --network-family-autoselection-attempt-timeout ' +
  '--redirect-warnings --report-signal --require --test-coverage-branches --test-coverage-exclude ' +
  '--test-coverage-functions --test-coverage-include --test-coverage-lines --test-global-setup ' +
  '--test-isolation --test-name-pattern --test-reporter --test-reporter-destination ' +
  '--test-rerun-failures --test-shard --test-skip-pattern --tls-keylog --watch-kill-signal ' +
  '--watch-path'
).split(' ');

/**
 * The 'execArgv' of a Worker, as host node 24.15 reads it: a list of options it allows, every one of
 * them refused before a thread is started, in the words and the order node writes them.
 */
function cpWorkerExecArgv(given) {
  var list = [];
  if (!Array.isArray(given)) return list;
  var refused = [];
  for (var i = 0; i < given.length; i++) {
    var arg = String(given[i]);
    var at = arg.indexOf('=');
    var name = at < 0 ? arg : arg.slice(0, at);
    if (CP_WORKER_EXEC_ARGV_ALLOWED.indexOf(name) < 0) {
      refused.push(arg);
      continue;
    }
    if (at < 0 && CP_WORKER_EXEC_ARGV_VALUED.indexOf(name) >= 0) {
      refused.push(arg + ' requires an argument');
      continue;
    }
    list.push(arg);
  }
  if (refused.length > 0) {
    var err = cpError('Initiated Worker with invalid execArgv flags: ' + refused.join(', '));
    err.code = 'ERR_WORKER_INVALID_EXEC_ARGV';
    /* Node names an error it built with its own helper after the code it carries, and that name is
       the line an uncaught one prints: "Error [ERR_WORKER_INVALID_EXEC_ARGV]: ...". */
    err.name = 'Error [ERR_WORKER_INVALID_EXEC_ARGV]';
    throw err;
  }
  return list;
}

function cpWorkerClass() {
  var Child = cpChildClass();
  function Worker(filename, options) {
    Child.call(this);
    var opts = options || {};
    cpState.threadCount += 1;
    var threadId = cpState.threadCount;
    this._cpThreadId = threadId;
    this._cpThreadName = 'WorkerThread';
    this._cpLimits = cpWorkerLimits(opts.resourceLimits);
    /* The handle's own reading changes with the thread: what the parent asked for and -1 beside
       it on the turn the worker was started, the four numbers from the next turn on, and '{}'
       once the thread has gone -- the three host node 24.15 answers, in that order. */
    this._cpLimitsPending = cpWorkerLimitsPending(opts.resourceLimits);
    this._cpLimitsKnown = false;
    var limitsSelf = this;
    proc.nextTick(function () { limitsSelf._cpLimitsKnown = true; });
    /* stdout: true and stderr: true are the two that stop the worker's output reaching the parent's
       own, and only those: every other shape leaves it reaching both, as on the host. */
    this._cpForwardOut = opts.stdout !== true;
    this._cpForwardErr = opts.stderr !== true;
    /* An object of the worker's own and not the process-wide performance: host node 24.15 reads
       'performance' off the instance and not off the prototype, and its own keys are one name. */
    this.performance = {
      eventLoopUtilization: function () {
        return { idle: 0, active: 0, utilization: 0 };
      }
    };
    /* The options the worker's own 'process.execArgv' is: validated here, where host node 24.15
       validates them -- inside 'new Worker', before a thread exists to be given them. */
    var execArgv = cpWorkerExecArgv(opts.execArgv);
    var argv = execArgv.concat(opts.eval === true ? ['-e', String(filename)] : [String(filename)]);
    /* 'env: SHARE_ENV' is the parent's own environment and not a copy of it: the group is opened
       here, where 'new Worker' reads the option, and the thread is told which one to join. */
    var envGroup = opts.env === CP_SHARE_ENV ? cpEnvShareGroup() : 0;
    cpSpawnCore(this, 'node', argv, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['ignore', 'pipe', 'pipe']
    }, {
      kind: 'worker',
      ipc: true,
      ipcKind: 'worker',
      ipcData: {
        threadId: threadId,
        /* No 'workerData' at all is 'undefined' inside the thread, as on the host: it is the
           undefined itself that crosses, and not a null standing in for it. */
        workerData: cpEncodeWith(opts.workerData, opts.transferList),
        /* The four numbers the thread reports as its own, computed here where 'new Worker' reads
           the option they came from: the only place host node 24.15 reports them. */
        resourceLimits: this._cpLimits,
        envData: cpEnvDataSnapshot(),
        /* 0 when the worker was not started with SHARE_ENV, and then the thread keeps an
           environment of its own, as one does on the host. */
        envGroup: envGroup,
        /* The options the worker reports as its own: the list above, in the words it was given. */
        execArgv: execArgv,
        /* An eval worker's source is its program and not one of the options of its line, and node
           names it in 'process.argv' as '[worker eval]'. */
        evalWorker: opts.eval === true,
        /* The set of threads a BroadcastChannel name reaches: a worker shares its parent's. */
        bcDomain: cpBusDomain()
      }
    });
  }
  Worker.prototype = Object.create(Child.prototype);
  Worker.prototype.constructor = Worker;
  Worker.prototype.postMessage = function (value, transferList) {
    cpSendToChild(this, value, null, transferList);
  };
  Worker.prototype.terminate = function () {
    var self = this;
    /* Node ends a terminated worker with status 1: the thread did not choose to exit, it was stopped.
       A worker that ends on its own keeps the status it chose. */
    self._cpTerminated = true;
    return new Promise(function (resolve) {
      if (self._cpExited) {
        resolve(self.exitCode === null ? 0 : self.exitCode);
        return;
      }
      self.once('exit', function (code) {
        resolve(code);
      });
      cpPost(self, function () {
        cpKill(self, 'SIGTERM');
      });
    });
  };
  Worker.prototype.ref = function () {
    Child.prototype.ref.call(this);
    return this;
  };
  Worker.prototype.unref = function () {
    Child.prototype.unref.call(this);
    return this;
  };
  /* Node reads these off the prototype, so the names a program finds on it are these and not the
     child-process ones a Worker used to answer with. */
  Object.defineProperty(Worker.prototype, 'threadId', {
    get: function () { return this._cpThreadId; },
    enumerable: true, configurable: true
  });
  Object.defineProperty(Worker.prototype, 'threadName', {
    get: function () { return this._cpThreadName; },
    set: function (name) { this._cpThreadName = String(name); },
    enumerable: true, configurable: true
  });
  Object.defineProperty(Worker.prototype, 'stdin', {
    get: function () { return null; },
    enumerable: true, configurable: true
  });
  Object.defineProperty(Worker.prototype, 'stdout', {
    get: function () { return this._cpStdout === undefined ? null : this._cpStdout; },
    enumerable: true, configurable: true
  });
  Object.defineProperty(Worker.prototype, 'stderr', {
    get: function () { return this._cpStderr === undefined ? null : this._cpStderr; },
    enumerable: true, configurable: true
  });
  Object.defineProperty(Worker.prototype, 'resourceLimits', {
    get: function () {
      if (this._cpExited) return {};
      return this._cpLimitsKnown ? this._cpLimits : this._cpLimitsPending;
    },
    enumerable: true, configurable: true
  });
  Worker.prototype.getHeapSnapshot = function () {
    /* The host this answers to has no heap of its own to dump: it hands back a promise of nothing,
       which is what host node 24.15 answers for a worker's heap calls. */
    return Promise.resolve({});
  };
  Worker.prototype.getHeapStatistics = function () {
    return {};
  };
  Worker.prototype.cpuUsage = function () {
    return {};
  };
  Worker.prototype.startCpuProfile = function () {
    return Promise.resolve({});
  };
  Worker.prototype.startHeapProfile = function () {
    return Promise.resolve({});
  };
  return Worker;
}

function cpSpawnApi(file, args, options) {
  var list = [];
  var opts = {};
  if (Array.isArray(args)) {
    list = args;
    if (options && typeof options === 'object') opts = options;
  } else if (args && typeof args === 'object') {
    opts = args;
  }
  return cpSpawnCore(new (cpChildClass())(), file, list, opts, { kind: 'child' });
}

/* collects stdout and stderr, then calls back once: on spawn failure, or on close after exit */
function cpCollect(child, opts, cmdText, callback) {
  var encoding = opts.encoding === undefined ? 'utf8' : opts.encoding;
  var outs = [];
  var errs = [];
  var done = false;
  /* maxBuffer: the most either stream may hold. A host's default is a megabyte, and a run that
     writes more ends on a RangeError named ERR_CHILD_PROCESS_STDIO_MAXBUFFER with that stream cut
     back to the limit, which is what exec and execFile report. */
  var maxBuffer = opts.maxBuffer === undefined || opts.maxBuffer === null ? 1024 * 1024 : Number(opts.maxBuffer);
  var over = null;
  function take(arr, chunk, name) {
    arr.push(chunk);
    if (over !== null || !(maxBuffer > 0)) return;
    var total = 0;
    for (var i = 0; i < arr.length; i++) total += arr[i].length;
    if (total > maxBuffer) over = name;
  }
  function cut(arr) {
    var kept = [];
    var left = maxBuffer;
    for (var i = 0; i < arr.length && left > 0; i++) {
      kept.push(arr[i].length > left ? arr[i].slice(0, left) : arr[i]);
      left -= arr[i].length;
    }
    return kept;
  }
  if (child.stdout) child.stdout.on('data', function (chunk) {
    take(outs, chunk, 'stdout');
    if (over !== null) overflown();
  });
  if (child.stderr) child.stderr.on('data', function (chunk) {
    take(errs, chunk, 'stderr');
    if (over !== null) overflown();
  });
  function overflown() {
    if (done) return;
    if (over === 'stdout') outs = cut(outs);
    else errs = cut(errs);
    /* A host ends the child that overran the buffer, then reports the limit. */
    cpKill(child, undefined);
    var error = cpError(over + ' maxBuffer length exceeded');
    error.name = 'RangeError';
    error.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    error.cmd = cmdText;
    finish(error);
  }
  function finish(error) {
    if (done) return;
    done = true;
    if (typeof callback !== 'function') return;
    var out = Buffer.concat(outs);
    var err = Buffer.concat(errs);
    var asBuffer = encoding === 'buffer' || encoding === null;
    callback(error, asBuffer ? out : out.toString(encoding), asBuffer ? err : err.toString(encoding));
  }
  child.on('error', function (error) {
    finish(error);
  });
  child.on('close', function (code, signal) {
    if (code === 0 && !signal) {
      finish(null);
      return;
    }
    var error = cpError('Command failed: ' + cmdText + '\n' + Buffer.concat(errs).toString('utf8'));
    error.code = code;
    error.killed = child.killed;
    error.signal = signal;
    error.cmd = cmdText;
    finish(error);
  });
}

function cpExec(command, rest) {
  var call = cpParseCall(rest);
  var cmd = String(command);
  /* /bin/sh, the path a host's node runs an exec through: $0 inside the command reads that path, as
     it does on a host. execSync was given the same path; the asynchronous exec had been left on the
     bare name, which is what made exec('echo $0') print sh where a host prints /bin/sh.

     A shell option names the shell instead, and the line is handed to it once. It used to be handed
     twice: this call spawned '/bin/sh -c <line>' and the option then wrapped that whole command in
     the shell again, so sh -c '/bin/sh -c <line>' ran -- and since the inner path was not one the
     shell recognised, every exec with a shell option printed nothing and 'exit 4' came back 0. */
  var shell = typeof call.opts.shell === 'string' && call.opts.shell !== '' ? call.opts.shell : '/bin/sh';
  var opts = call.opts;
  if (opts.shell !== undefined) {
    opts = {};
    Object.keys(call.opts).forEach(function (key) { opts[key] = call.opts[key]; });
    delete opts.shell;
  }
  var child = cpSpawnCore(new (cpChildClass())(), shell, ['-c', cmd], opts, { kind: 'child' });
  cpCollect(child, opts, cmd, call.cb);
  return child;
}

function cpExecFile(file, rest) {
  var call = cpParseCall(rest);
  var list = call.args.map(function (item) {
    return String(item);
  });
  var child = cpSpawnCore(new (cpChildClass())(), String(file), list, call.opts, { kind: 'child' });
  cpCollect(child, call.opts, [String(file)].concat(list).join(' '), call.cb);
  return child;
}

function cpForkApi(modulePath, args, options) {
  var list = [];
  var opts = {};
  if (Array.isArray(args)) {
    list = args;
    if (options && typeof options === 'object') opts = options;
  } else if (args && typeof args === 'object') {
    opts = args;
  }
  var serialization = opts.serialization === 'advanced' ? 'advanced' : 'json';
  var silent = opts.silent === true;
  var stdio = opts.stdio !== undefined
    ? opts.stdio
    : (silent ? ['pipe', 'pipe', 'pipe'] : ['inherit', 'inherit', 'inherit']);
  return cpSpawnCore(new (cpChildClass())(), 'node', [String(modulePath)].concat(list.map(function (item) {
    return String(item);
  })), {
    cwd: opts.cwd,
    env: opts.env,
    stdio: stdio,
    timeout: opts.timeout,
    killSignal: opts.killSignal
  }, { kind: 'fork', ipc: true, ipcKind: 'fork', serialization: serialization,
       ipcData: { serialization: serialization } });
}

/* synchronous family: the host runs the child to completion inside one call (child.spawnSync) */
function cpSyncCall(file, args, options) {
  var list = [];
  var opts = {};
  if (Array.isArray(args)) {
    list = args;
    if (options && typeof options === 'object') opts = options;
  } else if (args && typeof args === 'object') {
    opts = args;
  }
  return {
    file: String(file),
    list: list.map(function (item) {
      return String(item);
    }),
    opts: opts
  };
}

function cpSyncKillName(signal) {
  if (typeof signal === 'number') return cpSignalNames[signal] || 'SIGTERM';
  return String(signal === undefined || signal === null ? 'SIGTERM' : signal);
}

/* A synchronous pipe is byte-transparent: it carries what the child wrote, byte for byte. The shell
   holds text, so text every character of which is a byte -- what printf writes for a \377 escape,
   61 ff 62 -- is handed back as those bytes, where UTF-8 made four bytes of it (61 c3 bf 62). A
   character no byte holds has no byte form, so such text keeps the UTF-8 it always had. */
function cpBytesOf(text) {
  var binary = true;
  for (var i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 255) {
      binary = false;
      break;
    }
  }
  return Buffer.from(text, binary ? 'latin1' : 'utf8');
}

/* The mark a host cuts an overlong output back to. A host reads a child's pipe a read unit at a
   time and ends the child on the read that crosses the limit, so it hands back that whole read:
   4096 of limit and 65536 of output where the child wrote 65536 in one write, 1048576 and 1114112
   where it wrote two mebibytes. The container reads a synchronous child's output as one piece after
   the child has gone, so the unit is the 64 KiB one a host's pipe is read in. */
function cpMaxBufferMark(maxBuffer) {
  var unit = 65536;
  return Math.ceil((maxBuffer + 1) / unit) * unit;
}

/* The error a host reports for a child that overran maxBuffer: no status, the signal it ended the
   child with, and ENOBUFS. */
function cpMaxBufferError(exe, argv) {
  var error = cpError('spawnSync ' + exe + ' ENOBUFS', 'ENOBUFS');
  error.errno = -55;
  error.syscall = 'spawnSync ' + exe;
  error.path = exe;
  error.spawnargs = argv;
  return error;
}

/* one run, shaped as Node's spawnSync result: status, signal, output, pid, stdout, stderr and error */
function cpSyncRun(file, list, opts) {
  var exe = file;
  var argv = list;
  if (opts.shell) {
    argv = ['-c', [exe].concat(list).join(' ')];
    /* /bin/sh, the path a host runs its shell by, because that path is what a script of the
       command reads out of $0: sh -c 'echo $0' prints /bin/sh on a host, not sh. */
    exe = '/bin/sh';
  }
  var stdio = cpStdio(opts.stdio);
  var cwd = opts.cwd === undefined || opts.cwd === null ? undefined : String(opts.cwd);
  if (cwd !== undefined && cwd.charAt(0) !== '/') cwd = proc.cwd().replace(/\/$/, '') + '/' + cwd;
  var input = null;
  if (opts.input !== undefined && opts.input !== null) {
    input = typeof opts.input === 'string' ? opts.input : Buffer.from(opts.input).toString('utf8');
  }
  var raw = callCap('child.spawnSync', {
    file: exe,
    args: argv,
    cwd: cwd,
    env: opts.env && typeof opts.env === 'object' ? cpEnvObject(opts.env) : null,
    stdio: stdio.modes,
    input: input,
    timeout: Number(opts.timeout) > 0 ? Number(opts.timeout) : 0,
    killSignal: cpSyncKillName(opts.killSignal)
  });
  var encoding = opts.encoding === undefined ? null : opts.encoding;
  /* maxBuffer: the most either stream may hold, a megabyte when the caller names none and no check
     at all when it names zero. A host ends the child that writes more, and reports no status, the
     SIGTERM it ended it with and ENOBUFS, with the stream cut back to the mark. */
  var maxBuffer = opts.maxBuffer === undefined || opts.maxBuffer === null ? 1024 * 1024 : Number(opts.maxBuffer);
  var over = null;
  function shaped(text, fd) {
    if (stdio.modes[fd] !== 'pipe' || text === null || text === undefined) return null;
    var buffer = cpBytesOf(text);
    if (maxBuffer > 0 && buffer.length > maxBuffer) {
      if (over === null) over = fd === 1 ? 'stdout' : 'stderr';
      buffer = buffer.slice(0, Math.min(buffer.length, cpMaxBufferMark(maxBuffer)));
    }
    return encoding === null || encoding === 'buffer' ? buffer : buffer.toString(encoding);
  }
  var output = raw.spawned ? [null, shaped(raw.stdout, 1), shaped(raw.stderr, 2)] : undefined;
  var result = {
    status: raw.status,
    signal: raw.signal,
    output: output,
    pid: raw.pid,
    stdout: output ? output[1] : undefined,
    stderr: output ? output[2] : undefined
  };
  if (raw.error) {
    var error = new Error(raw.error.message);
    error.code = raw.error.code;
    if (raw.error.errno !== undefined) error.errno = raw.error.errno;
    if (raw.error.syscall !== undefined) error.syscall = raw.error.syscall;
    if (raw.error.path !== undefined) error.path = raw.error.path;
    if (raw.error.spawnargs !== undefined) error.spawnargs = raw.error.spawnargs;
    result.error = error;
  }
  if (over !== null && !raw.error) {
    result.status = null;
    result.signal = 'SIGTERM';
    result.error = cpMaxBufferError(exe, argv);
  }
  return result;
}

/* a failed run as the call site throws it: the run's error, or 'Command failed', with the run's fields attached */
function cpSyncFailure(ret, cmdText) {
  var failure = null;
  if (ret.error) {
    failure = ret.error;
  } else if (ret.status !== 0) {
    var message = 'Command failed: ' + cmdText;
    if (ret.stderr && ret.stderr.length > 0) message += '\n' + String(ret.stderr);
    failure = cpError(message);
  } else {
    return null;
  }
  failure.status = ret.status;
  failure.signal = ret.signal;
  failure.output = ret.output;
  failure.pid = ret.pid;
  failure.stdout = ret.stdout;
  failure.stderr = ret.stderr;
  return failure;
}

function cpSpawnSyncApi(file, args, options) {
  var call = cpSyncCall(file, args, options);
  return cpSyncRun(call.file, call.list, call.opts);
}

function cpExecSyncApi(command, options) {
  var opts = options && typeof options === 'object' ? options : {};
  var cmd = String(command);
  /* execSync runs the command through /bin/sh, the path a host's node runs it by: $0 inside the
     command reads that path, as it does on a host. */
  var ret = cpSyncRun('/bin/sh', ['-c', cmd], opts);
  if (opts.stdio === undefined && ret.stderr) proc.stderr.write(ret.stderr);
  var failure = cpSyncFailure(ret, cmd);
  if (failure) throw failure;
  return ret.stdout;
}

function cpExecFileSyncApi(file, args, options) {
  var call = cpSyncCall(file, args, options);
  var ret = cpSyncRun(call.file, call.list, call.opts);
  if (call.opts.stdio === undefined && ret.stderr) proc.stderr.write(ret.stderr);
  var failure = cpSyncFailure(ret, [call.file].concat(call.list).join(' '));
  if (failure) throw failure;
  return ret.stdout;
}

/* the parent exits: worker threads are terminated and IPC children are disconnected, as in Node */
function cpHookParentExit() {
  if (cpState.exitHooked) return;
  cpState.exitHooked = true;
  proc.once('exit', function () {
    try {
      callCap('child.parentExit', {});
    } catch (ignored) {
      // the process is exiting: nothing is left to notify
    }
  });
}

/* the child side of fork and cluster: process.send, process.connected, process.disconnect and the ref */
function cpWireProcess() {
  proc.connected = true;
  proc.send = function (message) {
    return cpChannelSend(message, cpCallbackFrom(arguments));
  };
  proc.disconnect = function () {
    if (!cpState.connected) return;
    cpState.connected = false;
    proc.connected = false;
    cpSetRef(false);
    callCap('child.disconnectSelf', {});
    proc.nextTick(function () {
      proc.emit('disconnect');
    });
  };
  proc.on('newListener', function (ev) {
    if (cpState.connected && (ev === 'message' || ev === 'disconnect')) cpSetRef(true);
  });
  proc.on('removeListener', function (ev) {
    if (ev !== 'message' && ev !== 'disconnect') return;
    cpSetRef(cpState.connected && proc.listenerCount('message') + proc.listenerCount('disconnect') > 0);
  });
}

/* frames from the parent: 'm' carries a message, 'd' closes the channel */
function cpOnFrame(name, frame) {
  if (name !== 'ipc' || !frame) return;
  if (frame.t === 'm') {
    var message = cpDecode(frame.v);
    if (cpState.kind === 'worker') cpState.port._enqueue(message);
    else proc.emit('message', message, undefined);
  } else if (frame.t === 'd' && cpState.connected) {
    cpState.connected = false;
    proc.connected = false;
    cpSetRef(false);
    proc.nextTick(function () {
      proc.emit('disconnect');
    });
  }
}

/* The name of every file the host compiles as an ES module, asked of the guest so a frame the engine
   names in it can be rendered the way node renders one, as a file URL. The guest has never answered
   it, so the call failed with the engine's bare 'not a function' once per module compiled, and a
   failure the engine raises is one the host formats through api.formatUncaught: in a worker that
   formatter is also the thread's reporter, so a Worker whose entry was an ES module emitted one
   'error' event per module in its graph -- before it ran, and for a run that then succeeded. The
   guest has no frame marker to hand the name to, so it answers the call and keeps nothing. */
if (typeof api.markEsmFile !== 'function') {
  api.markEsmFile = function () { return undefined; };
}

/* a worker thread reports an uncaught error to its parent before the error text ends the thread */
function cpWireWorkerErrors() {
  var base = api.formatUncaught;
  api.formatUncaught = function (err) {
    /* process.exit unwinds the thread it is called on by throwing, and the throw is what reaches
       here: it is the exit, not an error. A worker that left on its own reports no 'error' to its
       parent -- only its 'exit', with the status it chose -- and reporting one made a worker run
       from process.exit(5) emit an 'error' no host emits. */
    if (!(typeof api.isExitSignal === 'function' && api.isExitSignal(err))) {
      try {
        callCap('child.sendToParent', { frame: { t: 'e', v: cpErrorJson(err) } });
      } catch (ignored) {
        // the parent may already be gone
      }
    }
    return base(err);
  };
}

/* Atomics over a SharedArrayBuffer another thread holds too: the read-modify-write runs against the
   host's copy of the bytes, which is the one memory both sides share, and the local window is brought
   back in line with it either side of the operation. A wait is the one call that cannot answer at
   once -- the host keeps the waiter until another thread notifies it or its timeout runs out, and the
   guest resumes inside the statement that called, as it does for any host work that has to wait. A
   buffer that never crossed a thread keeps the atomics it already had. */
(function cpWireSharedAtomics() {
  var atoms = globalThis.Atomics;
  if (!atoms || typeof SharedArrayBuffer !== 'function') return;
  var CODES = { Int8Array: 'i8', Uint8Array: 'u8', Int16Array: 'i16', Uint16Array: 'u16',
    Int32Array: 'i32', Uint32Array: 'u32', BigInt64Array: 'i64', BigUint64Array: 'u64' };
  function slabOfArray(array) {
    if (array === null || typeof array !== 'object') return null;
    return cpSlabOf(array.buffer);
  }
  function kindCode(array) {
    for (var name in CODES) {
      var Ctor = globalThis[name];
      if (typeof Ctor === 'function' && array instanceof Ctor) return CODES[name];
    }
    return 'u8';
  }
  function pull(array) {
    var id = slabOfArray(array);
    if (id === null) return;
    var bytes = Buffer.from(callCap('shared.read', { id: id, off: 0, len: array.buffer.byteLength }), 'base64');
    new Uint8Array(array.buffer).set(bytes);
  }
  function push(array) {
    var id = slabOfArray(array);
    if (id === null) return;
    callCap('shared.write', { id: id, off: 0, bytes: Buffer.from(new Uint8Array(array.buffer)).toString('base64') });
  }
  function elementIndex(index) {
    var at = Number(index);
    if (at !== at) return 0;
    if (at === Infinity || at === -Infinity) return at;
    return at < 0 ? -Math.floor(-at) : Math.floor(at);
  }
  function expectedAs(seen, expected) {
    if (typeof seen === 'bigint') {
      try { return BigInt(expected); } catch (ignored) { return expected; }
    }
    return Number(expected);
  }
  function rewrap(name, impl) {
    var base = atoms[name];
    if (typeof base !== 'function') return;
    Object.defineProperty(atoms, name, {
      value: function () {
        var array = arguments[0];
        if (slabOfArray(array) === null) return base.apply(undefined, arguments);
        return impl(base, array, Array.prototype.slice.call(arguments, 1));
      },
      writable: true, enumerable: false, configurable: true
    });
  }
  ['add', 'sub', 'and', 'or', 'xor', 'exchange', 'compareExchange'].forEach(function (name) {
    rewrap(name, function (base, array, rest) {
      pull(array);
      var answer = base.apply(undefined, [array].concat(rest));
      push(array);
      return answer;
    });
  });
  rewrap('load', function (base, array, rest) {
    pull(array);
    return base.apply(undefined, [array].concat(rest));
  });
  rewrap('store', function (base, array, rest) {
    pull(array);
    var answer = base.apply(undefined, [array].concat(rest));
    push(array);
    return answer;
  });
  rewrap('notify', function (base, array, rest) {
    pull(array);
    push(array);
    var count = rest[1];
    return callCap('shared.notify', {
      id: slabOfArray(array),
      index: elementIndex(rest[0]),
      count: count === undefined ? null : Number(count)
    });
  });
  rewrap('wait', function (base, array, rest) {
    pull(array);
    var at = elementIndex(rest[0]);
    var seen = array[at];
    if (seen !== expectedAs(seen, rest[1])) return 'not-equal';
    var answer = callCap('shared.wait', {
      id: slabOfArray(array),
      index: at,
      kind: kindCode(array),
      expected: typeof seen === 'bigint' ? seen.toString() : Number(seen),
      timeout: rest[2] === undefined || rest[2] === null ? null : Number(rest[2])
    });
    pull(array);
    return answer;
  });
  rewrap('waitAsync', function (base, array, rest) {
    pull(array);
    return base.apply(undefined, [array].concat(rest));
  });
})();

BF['child_process'] = function () {
  var ChildProcess = cpChildClass();
  return {
    ChildProcess: ChildProcess,
    spawn: function (file, args, options) {
      return cpSpawnApi(file, args, options);
    },
    exec: function (command) {
      return cpExec(command, Array.prototype.slice.call(arguments, 1));
    },
    execFile: function (file) {
      return cpExecFile(file, Array.prototype.slice.call(arguments, 1));
    },
    fork: function (modulePath, args, options) {
      return cpForkApi(modulePath, args, options);
    },
    spawnSync: function (file, args, options) {
      return cpSpawnSyncApi(file, args, options);
    },
    execSync: function (command, options) {
      return cpExecSyncApi(command, options);
    },
    execFileSync: function (file, args, options) {
      return cpExecFileSyncApi(file, args, options);
    },
    /* Node's child bootstrap calls this at the top of a forked child to hang process.send,
       process.connected and process.disconnect off the channel its parent passed: the file
       descriptor Node reads the channel from is one this container has already attached, so what
       the name does here is the wiring itself. */
    _forkChild: function (fd, serializationMode) {
      if (serializationMode !== undefined) {
        cpState.serialization = serializationMode === 'advanced' ? 'advanced' : 'json';
      }
      cpWireProcess();
    }
  };
};

BF['worker_threads'] = function () {
  var Worker = cpWorkerClass();
  var Port = cpPortClass();
  var BroadcastChannel = cpBroadcastClass();
  function MessageChannel() {
    var pair = cpMakeChannel();
    this.port1 = pair.port1;
    this.port2 = pair.port2;
  }
  var isWorker = cpState.kind === 'worker';
  /* The name a program gave this thread, empty until it gives one, as it is in Node: the name is
     read and written through the module, not through an object of its own. */
  var threadName = '';
  var workerThreads = {
    isMainThread: !isWorker,
    parentPort: isWorker ? cpState.port : null,
    workerData: isWorker ? cpDecode(cpState.data.workerData) : null,
    threadId: isWorker ? cpState.data.threadId : 0,
    /* The limits this thread runs under: the ones its parent asked 'new Worker' for, written over
       the runtime's own four, which is the only place host node 24.15 reports them. The main
       thread has none to report and answers the empty object it answers there. */
    resourceLimits: isWorker ? cpWorkerLimits(cpState.data.resourceLimits) : {},
    /* The option 'env: SHARE_ENV' names, read out of the symbol registry as it is on the host. */
    SHARE_ENV: CP_SHARE_ENV,
    Worker: Worker,
    MessageChannel: MessageChannel,
    MessagePort: Port,
    BroadcastChannel: BroadcastChannel,
    /* A thread reached through this module is never one Node started for its own work, which is
       the only kind the name marks. */
    isInternalThread: false,
    receiveMessageOnPort: function (port) {
      if (!port || !port._q || port._q.length === 0) return undefined;
      return { message: port._q.shift() };
    },
    markAsUntransferable: function () {},
    isMarkedAsUntransferable: function () {
      return false;
    },
    getEnvironmentData: function (key) {
      return cpEnvData.has(key) ? cpEnvData.get(key) : undefined;
    },
    setEnvironmentData: function (key, value) {
      cpEnvData.set(key, value);
    }
  };
  Object.defineProperty(workerThreads, 'threadName', {
    get: function () { return threadName; },
    set: function (name) { threadName = String(name); },
    enumerable: true,
    configurable: true
  });
  return workerThreads;
};

BF['cluster'] = function () {
  var EE = cpEE();
  var cluster = Object.create(EE.prototype);
  EE.call(cluster);
  var Child = cpChildClass();
  var isWorker = cpState.kind === 'cluster';
  var nextId = 1;
  cluster.isWorker = isWorker;
  cluster.isPrimary = !isWorker;
  cluster.isMaster = !isWorker;
  cluster.workers = {};
  cluster.settings = {};
  cluster.schedulingPolicy = 2;
  cluster.SCHED_NONE = 1;
  cluster.SCHED_RR = 2;
  /* Host node 24 exports the class of a cluster worker as 'Worker'; 'worker' is the instance
     a worker process reads as its own. The historical lower-case key stays where it is. */
  cluster.Worker = Child;
  cluster.worker = undefined;
  cluster.setupPrimary = function (settings) {
    Object.assign(cluster.settings, settings || {});
  };
  cluster.setupMaster = cluster.setupPrimary;
  cluster.fork = function (env) {
    var id = nextId++;
    var workerEnv = {};
    Object.keys(proc.env).forEach(function (key) {
      workerEnv[key] = proc.env[key];
    });
    if (env && typeof env === 'object') {
      Object.keys(env).forEach(function (key) {
        workerEnv[key] = String(env[key]);
      });
    }
    workerEnv.NODE_UNIQUE_ID = String(id);
    var worker = new Child();
    worker.id = id;
    worker.process = worker;
    worker.exitedAfterDisconnect = false;
    worker.isDead = function () {
      return worker._cpExited === true;
    };
    worker.isConnected = function () {
      return worker.connected;
    };
    worker.disconnect = function () {
      worker.exitedAfterDisconnect = true;
      cpDisconnectChild(worker);
    };
    cluster.workers[id] = worker;
    var serialization = cluster.settings.serialization === 'advanced' ? 'advanced' : 'json';
    cpSpawnCore(worker, 'node', [proc.argv[1]].concat(proc.argv.slice(2)), {
      env: workerEnv,
      stdio: ['inherit', 'inherit', 'inherit']
    }, { kind: 'cluster', cluster: cluster, ipc: true, ipcKind: 'cluster',
         serialization: serialization, ipcData: { id: id, serialization: serialization } });
    cluster.emit('fork', worker);
    return worker;
  };
  cluster.disconnect = function (callback) {
    Object.keys(cluster.workers).forEach(function (id) {
      cluster.workers[id].disconnect();
    });
    if (typeof callback === 'function') proc.nextTick(callback);
  };
  cluster.on('exit', function (worker) {
    delete cluster.workers[worker.id];
  });
  if (isWorker) {
    cluster.worker = {
      id: Number(cpState.data.id),
      process: proc,
      send: function (message, callback) {
        return proc.send(message, callback);
      },
      disconnect: function () {
        proc.disconnect();
      },
      isConnected: function () {
        return cpState.connected;
      },
      isDead: function () {
        return false;
      }
    };
  }
  return cluster;
};

(function cpBootChild() {
  var env = proc.env;
  if (!env || env.OWC_IPC_KIND === undefined) return;
  cpState.kind = String(env.OWC_IPC_KIND);
  cpState.data = JSON.parse(env.OWC_IPC_DATA || '{}');
  cpState.serialization = cpState.kind === 'worker' || cpState.data.serialization === 'advanced' ? 'advanced' : 'json';
  delete env.OWC_IPC_KIND;
  delete env.OWC_IPC_DATA;
  if (cpState.kind === 'cluster') delete env.NODE_UNIQUE_ID;
  cpState.connected = true;
  /* A forked or clustered child runs with a channel, as one does on a host: typeof
     process.channel is 'object' there, and a program that tests for it before sending sees it. A
     worker thread is not a channel child and keeps none. */
  if (cpState.kind !== 'worker') proc.channel = new (cpEE())();
  cpState.target = createTarget(cpOnFrame);
  if (cpState.kind === 'worker') {
    /* The 'process.execArgv' a worker reports is the list 'new Worker' was given, which this child
       was spawned with ahead of its file or of its '-e'. An eval worker's source rides in the options
       of the line this child was started with and is none of them: host node 24.15 reports '[]' for
       a worker whose source came in 'new Worker', not the '-e' and the source. The options are
       written onto the process after this bootstrap runs, so what is filtered is the array the host
       hands over, through an accessor a program can still write to. */
    var cpWorkerExecArgv = [];
    function cpWorkerExecArgvTake(values) {
      var list = [];
      if (Array.isArray(values)) {
        for (var eai = 0; eai < values.length; eai++) {
          if (cpState.data.evalWorker === true && String(values[eai]) === '-e') { eai += 1; continue; }
          list.push(String(values[eai]));
        }
      }
      cpWorkerExecArgv = list;
    }
    Object.defineProperty(proc, 'execArgv', {
      configurable: true,
      enumerable: true,
      get: function () { return cpWorkerExecArgv; },
      set: cpWorkerExecArgvTake
    });
    cpWorkerExecArgvTake(proc.execArgv);
    /* Node names an eval worker's source in 'process.argv' as '[worker eval]'. */
    if (cpState.data.evalWorker === true && Array.isArray(proc.argv) && proc.argv.length < 2) {
      proc.argv.push('[worker eval]');
    }
    /* The environment data its parent held when it started it: a worker reads the keys its parent
       had, and a key it sets of its own is its own, as on host node 24.15. */
    cpEnvDataSeed(cpState.data.envData);
    /* The environment this thread shares with its parent, when it was started with SHARE_ENV. It is
       opened after the bootstrap has taken its own two keys out of the environment, so the keys that
       wired the channel up are not handed to the copy the two sides share. */
    if (Number(cpState.data.envGroup) > 0) cpEnvShareInstall(Number(cpState.data.envGroup));
    /* The threads one BroadcastChannel name is open across: a worker shares its parent's set. A
       forked or clustered child keeps its own, which is what node gives a channel in a process of
       its own -- a name does not reach across processes there. */
    cpState.bcDomain = cpState.data.bcDomain === undefined ? String(proc.pid) : String(cpState.data.bcDomain);
    var Port = cpPortClass();
    cpState.port = new Port();
    cpState.port._remote = function (encoded) {
      callCap('child.sendToParent', { frame: { t: 'm', v: encoded } });
    };
    cpWireWorkerErrors();
  } else {
    cpWireProcess();
  }
  callCap('child.ipcAttach', {
    targetId: cpState.target,
    token: cpState.data.token === undefined ? null : cpState.data.token
  });
})();

/* BroadcastChannel without a require: node's global and worker_threads' are the same class, and the
   one above is it -- a channel open on a name reaches the workers of this process, not only the
   channels open in it. */
globalThis.BroadcastChannel = cpBroadcastClass();
`;
