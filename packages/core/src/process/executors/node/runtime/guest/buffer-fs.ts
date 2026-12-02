/**
 * Guest-side `buffer` (Buffer on a Uint8Array prototype chain) and `fs` built-ins.
 * fs is sync-first over the host bridge; callback and promise forms wrap the sync
 * implementation. Plain JavaScript inside a String.raw snippet.
 */
export const BUFFER_FS_SRC = String.raw`
/*
 * The frames host node gives an error a builtin raised: the builtin's own, at the file, line and
 * column of node's internal source and under the name node names it there -- 'at new Blob
 * (node:internal/blob:148:13)' -- in front of the frames of the caller. Those were the only frames
 * one of these carried until now, so a report named the line of the program that called the builtin
 * where node names the place inside the builtin that raised. Shared by the two factories below,
 * which is why it stands outside both.
 */
function internalSiteOf(err, sites) {
  var stack = typeof err.stack === 'string' ? err.stack : '';
  var cut = stack.indexOf('\n');
  var head = cut < 0 ? stack : stack.slice(0, cut);
  var rest = cut < 0 ? '' : stack.slice(cut + 1);
  var tail = rest === '' ? [] : rest.split('\n');
  /* The frame of a '.call' or '.apply' a caller reached the builtin through is one node's own stack
     does not carry -- a native frame is never named there -- so it goes out of the frames behind
     the internal ones, which is what leaves the caller's frame next to them. */
  while (tail.length > 0 && /^ {4}at (?:call|apply) \(native\)$/.test(tail[0])) tail.shift();
  var frames = [];
  for (var i = 0; i < sites.length; i++) {
    frames.push('    at ' + sites[i][0] + ' (' + sites[i][1] + ':' + sites[i][2] + ':' + sites[i][3] + ')');
  }
  try { err.stack = [head].concat(frames, tail).join('\n'); } catch (e) { }
  return err;
}

BF.buffer = function () {
  function Buffer(arg, encodingOrOffset, length) {
    /*
     * Node's deprecated Buffer(size) / new Buffer(size): a number is a byte count, not a value to
     * copy, and it allocates zero-filled as Buffer.alloc does. tar 2.2.2 (a tar-pack dependency, on
     * the create-react-app path) allocates its end-of-archive marker with new Buffer(512), so a
     * number here is a length. Buffer.from keeps rejecting it: from() has never taken a size.
     */
    if (typeof arg === 'number') return Buffer.alloc(arg);
    return Buffer.from(arg, encodingOrOffset, length);
  }
  Buffer.prototype = Object.create(Uint8Array.prototype);
  Buffer.prototype.constructor = Buffer;

  function wrapBytes(bytes) {
    Object.setPrototypeOf(bytes, Buffer.prototype);
    return bytes;
  }

  Buffer.from = function (value, encodingOrOffset, length) {
    if (typeof value === 'string') return wrapBytes(encodeString(value, encodingOrOffset || 'utf8'));
    if (value instanceof ArrayBuffer) {
      var offset = encodingOrOffset || 0;
      var len = length === undefined ? value.byteLength - offset : length;
      return wrapBytes(new Uint8Array(value, offset, len));
    }
    if (ArrayBuffer.isView(value)) {
      var copy = new Uint8Array(value.byteLength);
      copy.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
      return wrapBytes(copy);
    }
    if (Array.isArray(value)) {
      var arr = new Uint8Array(value.length);
      for (var i = 0; i < value.length; i++) arr[i] = value[i] & 0xff;
      return wrapBytes(arr);
    }
    if (value && value.type === 'Buffer' && Array.isArray(value.data)) return Buffer.from(value.data);
    /* The code host node's own error carries: an argument of no type Buffer.from takes is
       ERR_INVALID_ARG_TYPE there, which is what puts it in the line the report opens with. The
       sentence is node's whole one and not the half of it that stopped at 'or an Array': the kinds
       a first argument may be end 'or Array or an Array-like Object', and node names what it was
       given behind a 'Received' clause -- 'type number (1)', 'null', 'an instance of Object',
       'function named', 'type symbol (Symbol(s))', 'type bigint (1n)' and 'undefined' among them.
       Measured against host node 24.15 for a number, a boolean, a null, an object, a symbol, an
       anonymous and a named function, a bigint and an undefined. */
    throw internalSiteOf(
      bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The first argument must be of type string or an instance of Buffer, ArrayBuffer, or Array or an Array-like Object. Received ' + describeArg(value)),
      [['Buffer.from', 'node:buffer', 362, 9]]);
  };

  /*
   * The size a Buffer is asked for, refused the way host node 24.15 refuses one: a value that is not
   * a number is a TypeError naming it, and one below 0 or above kMaxLength -- NaN and either
   * infinity among them, because no comparison holds for them -- is a RangeError carrying
   * ERR_OUT_OF_RANGE. Left to the engine, Buffer.alloc(-1) answered RangeError 'invalid array
   * length' with no code at all, and Buffer.alloc('8') and Buffer.alloc(undefined) were answered
   * with a buffer instead of refused. A fractional size is allowed, as there: 1.5 is one byte.
   */
  function checkSize(size) {
    /* The frame host node puts in front of these: Buffer.alloc is where its own source refuses the
       size, at node:buffer:439:3 -- the same line for the type that is not a number and for the value
       out of range, because both are the one call node's Buffer.alloc makes before it allocates. */
    if (typeof size !== 'number') {
      throw internalSiteOf(
        bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "size" argument must be of type number. Received ' + describeArg(size)),
        [['Buffer.alloc', 'node:buffer', 439, 3]]);
    }
    if (!(size >= 0 && size <= MAX_BUFFER_LENGTH)) {
      throw internalSiteOf(
        bufErr(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "size" is out of range. It must be >= 0 && <= ' + MAX_BUFFER_LENGTH + '. Received ' + receivedOf(size)),
        [['Buffer.alloc', 'node:buffer', 439, 3]]);
    }
    return size;
  }

  Buffer.alloc = function (size, fill, encoding) {
    var n = checkSize(size);
    var bytes = wrapBytes(new Uint8Array(n));
    if (fill !== undefined && fill !== 0) bytes.fill(fill, 0, n, encoding);
    return bytes;
  };
  Buffer.allocUnsafe = Buffer.alloc;
  Buffer.allocUnsafeSlow = Buffer.alloc;

  Buffer.isBuffer = function (value) {
    return value instanceof Buffer;
  };
  Buffer.isEncoding = function (encoding) {
    var known = ['utf8', 'utf-8', 'hex', 'base64', 'base64url', 'ascii', 'latin1', 'binary', 'ucs2', 'ucs-2', 'utf16le', 'utf-16le'];
    return typeof encoding === 'string' && known.indexOf(encoding.toLowerCase()) >= 0;
  };
  /* An encoding that is not one node knows is read as utf8 here and only here: Buffer.byteLength
     answers the utf8 count on host node 24.15 -- 1 for Buffer.byteLength('a', 'nope') -- while a
     Buffer.from or a toString with the same name still throws ERR_UNKNOWN_ENCODING, as they do
     there. A caller asking how many bytes a string will take is never refused for naming the
     encoding it will write them in badly. */
  Buffer.byteLength = function (value, encoding) {
    if (typeof value === 'string') {
      var enc = typeof encoding === 'string' ? encoding : 'utf8';
      return encodeString(value, Buffer.isEncoding(enc) ? enc : 'utf8').length;
    }
    /* Anything that carries bytes of its own is measured by them, as there: a Buffer, any view
       over an ArrayBuffer and the ArrayBuffer itself. Anything else is refused, rather than
       answered with the undefined its .byteLength reads as. */
    if (value instanceof Uint8Array || ArrayBuffer.isView(value)
      || (typeof ArrayBuffer === 'function' && value instanceof ArrayBuffer)) {
      return value.byteLength;
    }
    throw bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "string" argument must be of type string or an instance of Buffer or ArrayBuffer. Received ' + describeArg(value));
  };
  Buffer.concat = function (list, totalLength) {
    if (!Array.isArray(list)) {
      throw bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "list" argument must be an instance of Array. Received ' + describeArg(list));
    }
    var total = 0;
    for (var i = 0; i < list.length; i++) {
      /* A string among the pieces used to be copied as its bytes were read -- 'b' contributed one
         zero byte and concat answered a buffer of the wrong length -- where host node 24.15 refuses
         the list outright and names the element that is not a Buffer or Uint8Array. */
      if (!(list[i] instanceof Uint8Array)) {
        throw bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "list[' + i + ']" argument must be an instance of Buffer or Uint8Array. Received ' + describeArg(list[i]));
      }
      total += list[i].length;
    }
    var size = totalLength === undefined ? total : totalLength;
    var out = wrapBytes(new Uint8Array(size));
    var pos = 0;
    for (var j = 0; j < list.length && pos < size; j++) {
      var chunk = list[j];
      var take = Math.min(chunk.length, size - pos);
      /* set() copies the piece in one go; an element at a time costs a loop iteration per byte,
         which is what made joining the chunks of a large body the slowest thing in a read. */
      if (take > 0 && typeof chunk.subarray === 'function') out.set(take === chunk.length ? chunk : chunk.subarray(0, take), pos);
      else for (var k = 0; k < take; k++) out[pos + k] = chunk[k];
      pos += take;
    }
    return out;
  };
  Buffer.compare = function (a, b) {
    /* Node names the argument it refuses: a string where a Buffer belongs is a TypeError on
       buf1 or buf2 and not a length of 1 compared against the bytes of the other. */
    if (!(a instanceof Uint8Array)) {
      throw bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "buf1" argument must be an instance of Buffer or Uint8Array. Received ' + describeArg(a));
    }
    if (!(b instanceof Uint8Array)) {
      throw bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "buf2" argument must be an instance of Buffer or Uint8Array. Received ' + describeArg(b));
    }
    return Buffer.prototype.compare.call(a, b);
  };

  Buffer.prototype.toString = function (encoding, start, end) {
    return decodeBytes(this, encoding || 'utf8', start, end);
  };
  Buffer.prototype.toJSON = function () {
    return { type: 'Buffer', data: Array.from(this) };
  };
  Buffer.prototype.equals = function (other) {
    return this.compare(other) === 0;
  };
  /*
   * Node's own Buffer.prototype.inspect: the very string util.inspect writes for the buffer, which is
   * what buf.inspect() answers there -- '<Buffer 01 02 03>', fifty bytes and then '... N more bytes'
   * -- and what it answered here only through util.inspect, the method itself being absent, so
   * buf.inspect() threw 'not a function' where the host printed the buffer.
   */
  Buffer.prototype.inspect = function inspect(recurseTimes, ctx) {
    return requireBuiltin('util').inspect(this);
  };
  Buffer.prototype.compare = function (other) {
    var n = Math.min(this.length, other.length);
    for (var i = 0; i < n; i++) {
      if (this[i] !== other[i]) return this[i] < other[i] ? -1 : 1;
    }
    if (this.length === other.length) return 0;
    return this.length < other.length ? -1 : 1;
  };
  Buffer.prototype.slice = function (start, end) {
    return wrapBytes(Uint8Array.prototype.subarray.call(this, start, end));
  };
  Buffer.prototype.subarray = Buffer.prototype.slice;
  /* A write() offset or length is validated against the WHOLE buffer, then the length is capped at
     the bytes remaining. Node words these as ERR_OUT_OF_RANGE for a non-integer and for a value
     outside 0..bufferLength, and ERR_INVALID_ARG_TYPE for a non-number; the caller sees the same
     three here. */
  function writeOffsetOf(value, name, max) {
    if (typeof value !== 'number') {
      throw bufErr(TypeError, 'ERR_INVALID_ARG_TYPE',
        'The "' + name + '" argument must be of type number. Received ' + describeArg(value));
    }
    if (!isFinite(value) || value !== Math.floor(value)) {
      throw bufErr(RangeError, 'ERR_OUT_OF_RANGE',
        'The value of "' + name + '" is out of range. It must be an integer. Received ' + receivedOf(value));
    }
    if (value < 0 || value > max) {
      throw bufErr(RangeError, 'ERR_OUT_OF_RANGE',
        'The value of "' + name + '" is out of range. It must be >= 0 && <= ' + max + '. Received ' + receivedOf(value));
    }
  }

  Buffer.prototype.write = function (string, offset, length, encoding) {
    /* Node's signature is write(string[, offset[, length]][, encoding]). A 3-arg call with a
       string in the third slot is the encoding; a 4-arg call has length in the third slot. Next's
       trace reporter calls write(str, offset, capacity, 'utf8'). Treating that number as an
       encoding used to throw "Unknown encoding: 16382". */
    var total = this.length;
    var start, cap, enc;
    if (offset === undefined) {
      start = 0; cap = total; enc = 'utf8';
    } else if (length === undefined && typeof offset === 'string') {
      start = 0; cap = total; enc = offset;
    } else {
      writeOffsetOf(offset, 'offset', total);
      start = offset;
      var remaining = total - start;
      if (length === undefined) { cap = remaining; enc = encoding; }
      else if (typeof length === 'string') { cap = remaining; enc = length; }
      else {
        writeOffsetOf(length, 'length', total);
        cap = Math.min(length, remaining);
        enc = encoding;
      }
    }
    if (typeof string !== 'string') {
      throw bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'argument must be a string');
    }
    var name = String(enc === undefined || enc === null || enc === '' ? 'utf8' : enc).toLowerCase();
    var bytes;
    try {
      bytes = encodeString(string, name);
    } catch (bad) {
      if (String(bad && bad.message).indexOf('Unknown encoding') === 0) bad.code = 'ERR_UNKNOWN_ENCODING';
      throw bad;
    }
    /* utf8Write stops at the last whole character: a multi-byte character that does not fit is
       not half-written. Every other encoding truncates at a byte boundary. */
    var written = 0;
    if (name === 'utf8' || name === 'utf-8') {
      var at = 0;
      while (at < bytes.length) {
        var lead = bytes[at];
        var width = lead < 0x80 ? 1 : lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4;
        if (written + width > cap) break;
        for (var k = 0; k < width; k++) this[start + written + k] = bytes[at + k];
        written += width;
        at += width;
      }
      return written;
    }
    for (var i = 0; i < bytes.length && i < cap; i++) {
      this[start + i] = bytes[i];
      written++;
    }
    return written;
  };
  Buffer.prototype.fill = function (value, offset, end, encoding) {
    var start = typeof offset === 'number' ? offset : 0;
    var stop = typeof end === 'number' ? end : this.length;
    if (typeof offset === 'string') encoding = offset;
    if (typeof value === 'number') {
      /* One byte repeated: the native fill writes the whole range in one pass, where an element at
         a time costs a loop iteration per byte -- filling 16 MiB that way took a second. */
      Uint8Array.prototype.fill.call(this, value & 0xff, start, stop);
      return this;
    }
    var pattern = typeof value === 'string' ? encodeString(value, encoding || 'utf8') : value;
    if (pattern.length === 0) return this;
    for (var i = start, k = 0; i < stop; i++, k = (k + 1) % pattern.length) this[i] = pattern[k];
    return this;
  };
  Buffer.prototype.indexOf = function (value, byteOffset, encoding) {
    var needle = typeof value === 'number' ? Uint8Array.of(value & 0xff)
      : typeof value === 'string' ? encodeString(value, encoding || 'utf8') : value;
    var from = typeof byteOffset === 'number' ? (byteOffset < 0 ? Math.max(0, this.length + byteOffset) : byteOffset) : 0;
    for (var i = from; i + needle.length <= this.length; i++) {
      var match = true;
      for (var j = 0; j < needle.length; j++) {
        if (this[i + j] !== needle[j]) {
          match = false;
          break;
        }
      }
      if (match) return i;
    }
    return -1;
  };
  Buffer.prototype.includes = function (value, byteOffset, encoding) {
    return this.indexOf(value, byteOffset, encoding) !== -1;
  };
  Buffer.prototype.lastIndexOf = function (value, byteOffset, encoding) {
    var needle = typeof value === 'number' ? Uint8Array.of(value & 0xff)
      : typeof value === 'string' ? encodeString(value, encoding || 'utf8') : value;
    var from = typeof byteOffset === 'number' ? byteOffset : this.length - needle.length;
    for (var i = Math.min(from, this.length - needle.length); i >= 0; i--) {
      var match = true;
      for (var j = 0; j < needle.length; j++) {
        if (this[i + j] !== needle[j]) {
          match = false;
          break;
        }
      }
      if (match) return i;
    }
    return -1;
  };
  Buffer.prototype.readUInt8 = function (offset) {
    return this[checkOffset(this, offset, 1)];
  };
  Buffer.prototype.readInt8 = function (offset) {
    var v = this[checkOffset(this, offset, 1)];
    return v > 127 ? v - 256 : v;
  };
  Buffer.prototype.readUInt16BE = function (offset) {
    var o = checkOffset(this, offset, 2);
    return (this[o] << 8) | this[o + 1];
  };
  Buffer.prototype.readUInt16LE = function (offset) {
    var o = checkOffset(this, offset, 2);
    return this[o] | (this[o + 1] << 8);
  };
  Buffer.prototype.readInt16BE = function (offset) {
    var v = this.readUInt16BE(offset);
    return v > 0x7fff ? v - 0x10000 : v;
  };
  Buffer.prototype.readInt16LE = function (offset) {
    var v = this.readUInt16LE(offset);
    return v > 0x7fff ? v - 0x10000 : v;
  };
  Buffer.prototype.writeUInt16BE = function (value, offset) {
    checkWriteValue(value, 0, 65535);
    var o = checkOffset(this, offset, 2);
    this[o] = (value >>> 8) & 0xff;
    this[o + 1] = value & 0xff;
    return o + 2;
  };
  Buffer.prototype.writeUInt16LE = function (value, offset) {
    checkWriteValue(value, 0, 65535);
    var o = checkOffset(this, offset, 2);
    this[o] = value & 0xff;
    this[o + 1] = (value >>> 8) & 0xff;
    return o + 2;
  };
  Buffer.prototype.readInt32BE = function (offset) {
    return this.readUInt32BE(offset) | 0;
  };
  Buffer.prototype.readInt32LE = function (offset) {
    return this.readUInt32LE(offset) | 0;
  };
  Buffer.prototype.writeUInt8 = function (value, offset) {
    checkWriteValue(value, 0, 255);
    var o = checkOffset(this, offset, 1);
    this[o] = value & 0xff;
    return o + 1;
  };
  Buffer.prototype.readUInt32BE = function (offset) {
    var o = checkOffset(this, offset, 4);
    return ((this[o] << 24) >>> 0) + (this[o + 1] << 16) + (this[o + 2] << 8) + this[o + 3];
  };
  Buffer.prototype.readUInt32LE = function (offset) {
    var o = checkOffset(this, offset, 4);
    return ((this[o + 3] << 24) >>> 0) + (this[o + 2] << 16) + (this[o + 1] << 8) + this[o];
  };
  Buffer.prototype.writeUInt32BE = function (value, offset) {
    checkWriteValue(value, 0, 4294967295);
    var o = checkOffset(this, offset, 4);
    this[o] = (value >>> 24) & 0xff;
    this[o + 1] = (value >>> 16) & 0xff;
    this[o + 2] = (value >>> 8) & 0xff;
    this[o + 3] = value & 0xff;
    return o + 4;
  };
  Buffer.prototype.writeUInt32LE = function (value, offset) {
    checkWriteValue(value, 0, 4294967295);
    var o = checkOffset(this, offset, 4);
    this[o] = value & 0xff;
    this[o + 1] = (value >>> 8) & 0xff;
    this[o + 2] = (value >>> 16) & 0xff;
    this[o + 3] = (value >>> 24) & 0xff;
    return o + 4;
  };
  Buffer.poolSize = 8192;

  var MAX_BUFFER_LENGTH = 9007199254740991;
  var MAX_STRING_LENGTH = 536870888;

  function bufErr(Kind, code, message) {
    var err = new Kind(message);
    err.code = code;
    return err;
  }

  function describeArg(value) {
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    if (typeof value === 'function') return 'function ' + value.name;
    if (typeof value === 'object') return 'an instance of ' + ((value.constructor && value.constructor.name) || 'Object');
    if (typeof value === 'string') return "type string ('" + value + "')";
    /* Node writes a bigint with the n it is written with: 'Received type bigint (1n)'. */
    if (typeof value === 'bigint') return 'type bigint (' + value + 'n)';
    return 'type ' + typeof value + ' (' + String(value) + ')';
  }

  /*
   * Node groups the digits of the number a range error names, three from the right over the whole of
   * the number's own string -- exponent included, so 1e+21 comes out '1e_+21' -- but only once the
   * value is past 2 ** 32: -4294967296 is written plain and -4294967297 is '-4_294_967_297'. A NaN,
   * either infinity and every value that is not an integer are left as they are, which is why
   * '-1000' and 'Infinity' carry no separator. Measured on host node 24.15.
   */
  function separatedNumber(value) {
    var str = String(value);
    var i = str.length;
    var start = str.charAt(0) === '-' ? 1 : 0;
    var out = '';
    while (i >= start + 4) {
      i -= 3;
      out = '_' + str.slice(i, i + 3) + out;
    }
    return str.slice(0, i) + out;
  }

  function receivedOf(value) {
    if (typeof value === 'number' && value === Math.floor(value) && isFinite(value) && Math.abs(value) > 4294967296) return separatedNumber(value);
    return String(value);
  }

  /*
   * A value a width cannot hold is refused rather than truncated: host node 24.15 throws
   * "The value of \"value\" is out of range. It must be >= 0 and <= 255. Received 300" where this
   * used to write the low eight bits of it and answer the caller a byte it never meant to write.
   * The comparison is the host's own, odd values and all: NaN is written as 0 there -- it is neither
   * greater than the maximum nor less than the minimum -- and a value of another type is coerced the
   * way the write itself coerces it, so writeUInt8('5') writes 5 and writeUInt8('abc') writes 0.
   */
  function checkWriteValue(value, min, max) {
    var at = typeof value === 'number' ? value : Number(value);
    if (at > max || at < min) {
      throw bufErr(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "value" is out of range. It must be >= ' + min + ' and <= ' + max + '. Received ' + value);
    }
  }

  function checkOffset(buf, offset, size) {
    var o = offset === undefined ? 0 : offset;
    if (typeof o !== 'number') throw bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "offset" argument must be of type number. Received ' + describeArg(o));
    if (o !== Math.floor(o)) throw bufErr(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "offset" is out of range. It must be an integer. Received ' + receivedOf(o));
    if (buf.length - size < 0) throw bufErr(RangeError, 'ERR_BUFFER_OUT_OF_BOUNDS', 'Attempt to access memory outside buffer bounds');
    if (o < 0 || o > buf.length - size) {
      throw bufErr(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "offset" is out of range. It must be >= 0 and <= ' + (buf.length - size) + '. Received ' + receivedOf(o));
    }
    return o;
  }

  function viewOf(buf) {
    return new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  Buffer.prototype.readFloatLE = function (offset) {
    return viewOf(this).getFloat32(checkOffset(this, offset, 4), true);
  };
  Buffer.prototype.readFloatBE = function (offset) {
    return viewOf(this).getFloat32(checkOffset(this, offset, 4), false);
  };
  Buffer.prototype.readDoubleLE = function (offset) {
    return viewOf(this).getFloat64(checkOffset(this, offset, 8), true);
  };
  Buffer.prototype.readDoubleBE = function (offset) {
    return viewOf(this).getFloat64(checkOffset(this, offset, 8), false);
  };
  Buffer.prototype.writeFloatLE = function (value, offset) {
    var o = checkOffset(this, offset, 4);
    viewOf(this).setFloat32(o, value, true);
    return o + 4;
  };
  Buffer.prototype.writeFloatBE = function (value, offset) {
    var o = checkOffset(this, offset, 4);
    viewOf(this).setFloat32(o, value, false);
    return o + 4;
  };
  Buffer.prototype.writeDoubleLE = function (value, offset) {
    var o = checkOffset(this, offset, 8);
    viewOf(this).setFloat64(o, value, true);
    return o + 8;
  };
  Buffer.prototype.writeDoubleBE = function (value, offset) {
    var o = checkOffset(this, offset, 8);
    viewOf(this).setFloat64(o, value, false);
    return o + 8;
  };

  Buffer.prototype.readBigInt64LE = function (offset) {
    return viewOf(this).getBigInt64(checkOffset(this, offset, 8), true);
  };
  Buffer.prototype.readBigInt64BE = function (offset) {
    return viewOf(this).getBigInt64(checkOffset(this, offset, 8), false);
  };
  Buffer.prototype.readBigUInt64LE = function (offset) {
    return viewOf(this).getBigUint64(checkOffset(this, offset, 8), true);
  };
  Buffer.prototype.readBigUInt64BE = function (offset) {
    return viewOf(this).getBigUint64(checkOffset(this, offset, 8), false);
  };
  Buffer.prototype.writeBigInt64LE = function (value, offset) {
    var o = checkOffset(this, offset, 8);
    viewOf(this).setBigInt64(o, value, true);
    return o + 8;
  };
  Buffer.prototype.writeBigInt64BE = function (value, offset) {
    var o = checkOffset(this, offset, 8);
    viewOf(this).setBigInt64(o, value, false);
    return o + 8;
  };
  Buffer.prototype.writeBigUInt64LE = function (value, offset) {
    var o = checkOffset(this, offset, 8);
    viewOf(this).setBigUint64(o, value, true);
    return o + 8;
  };
  Buffer.prototype.writeBigUInt64BE = function (value, offset) {
    var o = checkOffset(this, offset, 8);
    viewOf(this).setBigUint64(o, value, false);
    return o + 8;
  };

  Buffer.prototype.writeInt8 = function (value, offset) {
    checkWriteValue(value, -128, 127);
    var o = checkOffset(this, offset, 1);
    this[o] = value & 0xff;
    return o + 1;
  };
  Buffer.prototype.writeInt16LE = function (value, offset) {
    checkWriteValue(value, -32768, 32767);
    var o = checkOffset(this, offset, 2);
    viewOf(this).setInt16(o, value, true);
    return o + 2;
  };
  Buffer.prototype.writeInt16BE = function (value, offset) {
    checkWriteValue(value, -32768, 32767);
    var o = checkOffset(this, offset, 2);
    viewOf(this).setInt16(o, value, false);
    return o + 2;
  };
  Buffer.prototype.writeInt32LE = function (value, offset) {
    checkWriteValue(value, -2147483648, 2147483647);
    var o = checkOffset(this, offset, 4);
    viewOf(this).setInt32(o, value, true);
    return o + 4;
  };
  Buffer.prototype.writeInt32BE = function (value, offset) {
    checkWriteValue(value, -2147483648, 2147483647);
    var o = checkOffset(this, offset, 4);
    viewOf(this).setInt32(o, value, false);
    return o + 4;
  };

  function byteLengthOf(byteLength) {
    if (typeof byteLength !== 'number' || byteLength !== Math.floor(byteLength) || byteLength < 1 || byteLength > 6) {
      throw bufErr(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "byteLength" is out of range. It must be >= 1 and <= 6. Received ' + byteLength);
    }
    return byteLength;
  }

  function readUintVar(buf, offset, byteLength, little) {
    var bl = byteLengthOf(byteLength);
    var o = checkOffset(buf, offset, bl);
    var val = 0;
    for (var i = 0; i < bl; i++) {
      val = val * 256 + buf[little ? o + bl - 1 - i : o + i];
    }
    return val;
  }

  function readIntVar(buf, offset, byteLength, little) {
    var bl = byteLengthOf(byteLength);
    var val = readUintVar(buf, offset, bl, little);
    var limit = Math.pow(2, 8 * bl - 1);
    return val >= limit ? val - 2 * limit : val;
  }

  function writeUintVar(buf, value, offset, byteLength, little) {
    var bl = byteLengthOf(byteLength);
    var max = Math.pow(2, 8 * bl);
    if (typeof value !== 'number' || value < 0 || value >= max) {
      throw bufErr(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "value" is out of range. It must be >= 0 and <= ' + (max - 1) + '. Received ' + value);
    }
    var o = checkOffset(buf, offset, bl);
    var v = value;
    for (var i = 0; i < bl; i++) {
      buf[little ? o + i : o + bl - 1 - i] = v % 256;
      v = Math.floor(v / 256);
    }
    return o + bl;
  }

  function writeIntVar(buf, value, offset, byteLength, little) {
    var bl = byteLengthOf(byteLength);
    var limit = Math.pow(2, 8 * bl - 1);
    if (typeof value !== 'number' || value < -limit || value >= limit) {
      throw bufErr(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "value" is out of range. It must be >= ' + (-limit) + ' and <= ' + (limit - 1) + '. Received ' + value);
    }
    return writeUintVar(buf, value < 0 ? value + 2 * limit : value, offset, bl, little);
  }

  Buffer.prototype.readUIntLE = function (offset, byteLength) {
    return readUintVar(this, offset, byteLength, true);
  };
  Buffer.prototype.readUIntBE = function (offset, byteLength) {
    return readUintVar(this, offset, byteLength, false);
  };
  Buffer.prototype.readIntLE = function (offset, byteLength) {
    return readIntVar(this, offset, byteLength, true);
  };
  Buffer.prototype.readIntBE = function (offset, byteLength) {
    return readIntVar(this, offset, byteLength, false);
  };
  Buffer.prototype.writeUIntLE = function (value, offset, byteLength) {
    return writeUintVar(this, value, offset, byteLength, true);
  };
  Buffer.prototype.writeUIntBE = function (value, offset, byteLength) {
    return writeUintVar(this, value, offset, byteLength, false);
  };
  Buffer.prototype.writeIntLE = function (value, offset, byteLength) {
    return writeIntVar(this, value, offset, byteLength, true);
  };
  Buffer.prototype.writeIntBE = function (value, offset, byteLength) {
    return writeIntVar(this, value, offset, byteLength, false);
  };

  function swapBytes(buf, size) {
    if (buf.length % size !== 0) {
      throw bufErr(RangeError, 'ERR_INVALID_BUFFER_SIZE', 'Buffer size must be a multiple of ' + (size * 8) + '-bits');
    }
    for (var i = 0; i < buf.length; i += size) {
      for (var a = i, b = i + size - 1; a < b; a++, b--) {
        var t = buf[a];
        buf[a] = buf[b];
        buf[b] = t;
      }
    }
    return buf;
  }
  Buffer.prototype.swap16 = function () {
    return swapBytes(this, 2);
  };
  Buffer.prototype.swap32 = function () {
    return swapBytes(this, 4);
  };
  Buffer.prototype.swap64 = function () {
    return swapBytes(this, 8);
  };

  Buffer.prototype.copy = function (target, targetStart, sourceStart, sourceEnd) {
    var ts = targetStart === undefined ? 0 : targetStart;
    var ss = sourceStart === undefined ? 0 : sourceStart;
    var se = sourceEnd === undefined ? this.length : Math.min(sourceEnd, this.length);
    if (ss >= se || ts >= target.length) return 0;
    var n = Math.min(se - ss, target.length - ts);
    Uint8Array.prototype.set.call(target, Uint8Array.prototype.subarray.call(this, ss, ss + n), ts);
    return n;
  };

  Buffer.prototype.readUint8 = Buffer.prototype.readUInt8;
  Buffer.prototype.readUint16LE = Buffer.prototype.readUInt16LE;
  Buffer.prototype.readUint16BE = Buffer.prototype.readUInt16BE;
  Buffer.prototype.readUint32LE = Buffer.prototype.readUInt32LE;
  Buffer.prototype.readUint32BE = Buffer.prototype.readUInt32BE;
  Buffer.prototype.readUintLE = Buffer.prototype.readUIntLE;
  Buffer.prototype.readUintBE = Buffer.prototype.readUIntBE;
  Buffer.prototype.readBigUint64LE = Buffer.prototype.readBigUInt64LE;
  Buffer.prototype.readBigUint64BE = Buffer.prototype.readBigUInt64BE;
  Buffer.prototype.writeUint8 = Buffer.prototype.writeUInt8;
  Buffer.prototype.writeUint16LE = Buffer.prototype.writeUInt16LE;
  Buffer.prototype.writeUint16BE = Buffer.prototype.writeUInt16BE;
  Buffer.prototype.writeUint32LE = Buffer.prototype.writeUInt32LE;
  Buffer.prototype.writeUint32BE = Buffer.prototype.writeUInt32BE;
  Buffer.prototype.writeUintLE = Buffer.prototype.writeUIntLE;
  Buffer.prototype.writeUintBE = Buffer.prototype.writeUIntBE;
  Buffer.prototype.writeBigUint64LE = Buffer.prototype.writeBigUInt64LE;
  Buffer.prototype.writeBigUint64BE = Buffer.prototype.writeBigUInt64BE;

  function writeEncoded(buf, str, enc, offset, length) {
    var bytes = encodeString(String(str), enc);
    var o = offset === undefined ? 0 : offset;
    var room = buf.length - o;
    var max = length === undefined ? room : Math.min(length, room);
    var n = Math.min(bytes.length, max);
    Uint8Array.prototype.set.call(buf, bytes.subarray(0, n), o);
    return n;
  }

  ['ascii', 'base64', 'base64url', 'hex', 'latin1', 'ucs2', 'utf8'].forEach(function (name) {
    var enc = name === 'ucs2' ? 'utf16le' : name;
    Buffer.prototype[name + 'Slice'] = function (start, end) {
      return decodeBytes(this, enc, start, end);
    };
    Buffer.prototype[name + 'Write'] = function (string, offset, length) {
      return writeEncoded(this, string, enc, offset, length);
    };
  });

  Buffer.prototype.toLocaleString = Buffer.prototype.toString;
  Object.defineProperty(Buffer.prototype, 'parent', {
    enumerable: true,
    configurable: true,
    get: function () {
      return this.buffer;
    }
  });
  Object.defineProperty(Buffer.prototype, 'offset', {
    enumerable: true,
    configurable: true,
    get: function () {
      return this.byteOffset;
    }
  });
  Buffer.of = function () {
    return Buffer.from(Array.prototype.slice.call(arguments));
  };
  Buffer.copyBytesFrom = function (view, offset, length) {
    var size = view.BYTES_PER_ELEMENT || 1;
    var start = offset === undefined ? 0 : offset;
    var count = length === undefined ? view.length - start : length;
    return Buffer.from(new Uint8Array(view.buffer, view.byteOffset + start * size, count * size));
  };

  var kBlobBytes = Symbol('owcBlobBytes');
  var kBlobType = Symbol('owcBlobType');
  var kBlobParts = Symbol('owcBlobParts');

  function makeBlobStream(parts) {
    var Ctor = typeof globalThis !== 'undefined' && typeof globalThis.ReadableStream === 'function'
      ? globalThis.ReadableStream : null;
    if (Ctor !== null) {
      return new Ctor({
        start: function (controller) {
          for (var i = 0; i < parts.length; i++) controller.enqueue(parts[i].slice());
          controller.close();
        }
      });
    }
    var pos = 0;
    function ReadableStream() {}
    Object.defineProperty(ReadableStream, 'name', { value: 'ReadableStream', configurable: true });
    var stream = new ReadableStream();
    stream.getReader = function () {
      return {
        read: function () {
          if (pos >= parts.length) return Promise.resolve({ value: undefined, done: true });
          return Promise.resolve({ value: parts[pos++].slice(), done: false });
        },
        releaseLock: function () {},
        cancel: function () { return Promise.resolve(); }
      };
    };
    stream[Symbol.asyncIterator] = function () {
      return {
        next: function () {
          if (pos >= parts.length) return Promise.resolve({ value: undefined, done: true });
          return Promise.resolve({ value: parts[pos++].slice(), done: false });
        },
        [Symbol.asyncIterator]: function () { return this; }
      };
    };
    return stream;
  }

  function blobType(value) {
    var text = String(value);
    return /^[\x20-\x7e]*$/.test(text) ? text.toLowerCase() : '';
  }

  function blobIndex(value, size, fallback) {
    if (value === undefined) return fallback;
    var n = Math.trunc(Number(value));
    if (Number.isNaN(n)) return 0;
    if (n < 0) return Math.max(size + n, 0);
    return Math.min(n, size);
  }

  /* An error of the two constructors that carries a code, the way node's own do: the code is on the
     error for a caller to read, and it is written into the line a stack opens with as well, which is
     what an uncaught one is reported as -- "TypeError [ERR_INVALID_ARG_TYPE]: ..." -- while the
     error's own name stays the plain one, as it does on the host. */
  function blobErr(Kind, code, message) {
    var err = new Kind(message);
    err.code = code;
    /* Node's own errors answer a toString of their own, one that carries the code where the name it
       is written with does not: 'TypeError [ERR_INVALID_ARG_TYPE]: ...' is what String() gives for
       one, and 'TypeError' is still what its name answers. */
    Object.defineProperty(err, 'toString', {
      value: function () {
        return (this.name === undefined || this.name === null ? 'Error' : String(this.name)) + ' [' + code + ']: ' + String(this.message);
      },
      configurable: true, writable: true
    });
    var stack = typeof err.stack === 'string' ? err.stack : '';
    var cut = stack.indexOf('\n');
    var named = typeof err.name === 'string' && err.name !== '' ? err.name : 'Error';
    var head = cut < 0 ? stack : stack.slice(0, cut);
    if (head === named || head.indexOf(named + ': ') === 0) {
      try { err.stack = named + ' [' + code + ']: ' + message + (cut < 0 ? '' : stack.slice(cut)); } catch (e) { }
    }
    return err;
  }

  /* What a Blob may be made of: nothing at all, or a sequence. A string iterates and is still
     refused, and so is every value with no iterator behind it, each named by what it is. */
  function blobSourcesOf(sources) {
    if (sources === undefined) return [];
    var iterable = typeof sources === 'object' && sources !== null && typeof sources[Symbol.iterator] === 'function';
    if (!iterable) {
      throw internalSiteOf(
        blobErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "sources" argument must be a sequence. Received ' + describeArg(sources)),
        [['new Blob', 'node:internal/blob', 148, 13]]);
    }
    return Array.from(sources);
  }

  /* The options dictionary: absent or null carries nothing, an object or a function is the only
     other thing node will read, and a primitive is refused. Of what it carries, "endings" is either
     of the two names or nothing. */
  function blobOptionsOf(options) {
    if (options === undefined || options === null) return undefined;
    if (typeof options !== 'object' && typeof options !== 'function') {
      throw internalSiteOf(
        blobErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "options" argument must be a dictionary. Received ' + describeArg(options)),
        [['new Blob', 'node:internal/blob', 150, 5]]);
    }
    if (options.endings !== undefined && options.endings !== 'transparent' && options.endings !== 'native') {
      throw internalSiteOf(
        blobErr(TypeError, 'ERR_INVALID_ARG_VALUE', "The property 'options.endings' is invalid. Received '" + String(options.endings) + "'"),
        [['new Blob', 'node:internal/blob', 158, 13]]);
    }
    return options;
  }

  class Blob {
    constructor(sources, options) {
      var list = blobSourcesOf(sources);
      var given = blobOptionsOf(options);
      var parts = [];
      var total = 0;
      for (var i = 0; i < list.length; i++) {
        var item = list[i];
        var bytes;
        if (item instanceof Blob) bytes = item[kBlobBytes];
        else if (ArrayBuffer.isView(item)) bytes = new Uint8Array(item.buffer, item.byteOffset, item.byteLength);
        else if (item instanceof ArrayBuffer) bytes = new Uint8Array(item);
        /* A symbol is the one element a sequence can hold that no text can be made of: it is
           refused, as it is on the host, and not written as the name it prints as. */
        else if (typeof item === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
        else bytes = encodeString(String(item), 'utf8');
        parts.push(bytes);
        total += bytes.length;
      }
      var out = new Uint8Array(total);
      var pos = 0;
      for (var j = 0; j < parts.length; j++) {
        out.set(parts[j], pos);
        pos += parts[j].length;
      }
      this[kBlobBytes] = out;
      this[kBlobParts] = parts.filter(function (part) { return part.length > 0; });
      this[kBlobType] = given !== undefined && given.type !== undefined ? blobType(given.type) : '';
    }
    /* 'this' of every accessor: node refuses a value that is not one of these with ERR_INVALID_THIS,
       raised at the site of the accessor in its own internal source, and not at the line of the
       caller that reached into the accessor behind a descriptor. */
    get size() {
      if (!(this instanceof Blob)) {
        throw internalSiteOf(blobErr(TypeError, 'ERR_INVALID_THIS', 'Value of "this" must be of type Blob'),
          [['get size', 'node:internal/blob', 230, 13]]);
      }
      return this[kBlobBytes].length;
    }
    get type() {
      if (!(this instanceof Blob)) {
        throw internalSiteOf(blobErr(TypeError, 'ERR_INVALID_THIS', 'Value of "this" must be of type Blob'),
          [['get type', 'node:internal/blob', 220, 13]]);
      }
      return this[kBlobType];
    }
    /* Node yields one chunk per non-empty source part; the reader is the web ReadableStream the
       runtime already installs, or a small stand-in with the same surface when it is absent. */
    stream() {
      return makeBlobStream(this[kBlobParts]);
    }
    text() {
      return Promise.resolve(decodeBytes(this[kBlobBytes], 'utf8'));
    }
    arrayBuffer() {
      return Promise.resolve(this[kBlobBytes].slice().buffer);
    }
    bytes() {
      return Promise.resolve(this[kBlobBytes].slice());
    }
    slice(start, end, contentType) {
      var size = this[kBlobBytes].length;
      var s = blobIndex(start, size, 0);
      var e = blobIndex(end, size, size);
      var type = contentType === undefined ? '' : blobType(contentType);
      return makeBlob(this[kBlobBytes].slice(s, Math.max(e, s)), type);
    }
  }
  Object.defineProperty(Blob.prototype, Symbol.toStringTag, { value: 'Blob', configurable: true });
  /* Both of node's are made by webidl, which writes no arity onto a Blob -- a File takes three
     arguments and answers two, the last of them carried by a default. */
  Object.defineProperty(Blob, 'length', { value: 0, configurable: true });

  function makeBlob(bytes, type) {
    var blob = Object.create(Blob.prototype);
    blob[kBlobBytes] = bytes;
    blob[kBlobParts] = bytes.length > 0 ? [bytes] : [];
    blob[kBlobType] = type;
    return blob;
  }

  var TRANSCODE_ENCODINGS = {
    ascii: 'ascii', latin1: 'latin1', binary: 'latin1',
    ucs2: 'utf16le', 'ucs-2': 'utf16le', utf16le: 'utf16le', 'utf-16le': 'utf16le',
    utf8: 'utf8', 'utf-8': 'utf8'
  };

  function transcodeName(enc) {
    var key = String(enc).toLowerCase();
    return Object.prototype.hasOwnProperty.call(TRANSCODE_ENCODINGS, key) ? TRANSCODE_ENCODINGS[key] : null;
  }

  function transcode(source, fromEnc, toEnc) {
    if (!ArrayBuffer.isView(source) && !(source instanceof ArrayBuffer)) {
      throw bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "source" argument must be an instance of Buffer or Uint8Array. Received ' + describeArg(source));
    }
    var from = transcodeName(fromEnc);
    var to = transcodeName(toEnc);
    if (from === null || to === null) {
      throw bufErr(Error, 'U_ILLEGAL_ARGUMENT_ERROR', 'Unable to transcode Buffer [U_ILLEGAL_ARGUMENT_ERROR]');
    }
    var bytes = source instanceof ArrayBuffer ? new Uint8Array(source) : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
    var text = decodeBytes(bytes, from);
    var out;
    if (to === 'utf8' || to === 'utf16le') {
      out = encodeString(text, to);
    } else {
      // latin1 and ascii cannot hold every code point: each unrepresentable one becomes '?', as ICU substitutes it
      var limit = to === 'ascii' ? 128 : 256;
      var points = Array.from(text);
      out = new Uint8Array(points.length);
      for (var i = 0; i < points.length; i++) {
        var cp = points[i].codePointAt(0);
        out[i] = cp < limit ? cp : 63;
      }
    }
    return wrapBytes(out);
  }

  /* Node's isUtf8 and isAscii take an ArrayBuffer, a Buffer or a TypedArray: a DataView is not one,
     even though it is a view, so it is rejected with the same message a string gets. */
  function inputBytes(value) {
    if (value instanceof DataView) {
      throw bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "input" argument must be an instance of ArrayBuffer, Buffer, or TypedArray. Received ' + describeArg(value));
    }
    if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    throw bufErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "input" argument must be an instance of ArrayBuffer, Buffer, or TypedArray. Received ' + describeArg(value));
  }

  // Strict UTF-8: no overlong forms, no surrogates, nothing above U+10FFFF.
  function utf8Valid(bytes) {
    var i = 0;
    var n = bytes.length;
    while (i < n) {
      var b = bytes[i];
      if (b < 0x80) {
        i++;
        continue;
      }
      var need;
      var cp;
      var min;
      if (b >= 0xc2 && b <= 0xdf) {
        need = 1;
        cp = b & 0x1f;
        min = 0x80;
      } else if (b >= 0xe0 && b <= 0xef) {
        need = 2;
        cp = b & 0x0f;
        min = 0x800;
      } else if (b >= 0xf0 && b <= 0xf4) {
        need = 3;
        cp = b & 0x07;
        min = 0x10000;
      } else {
        return false;
      }
      if (i + need >= n) return false;
      for (var k = 1; k <= need; k++) {
        var c = bytes[i + k];
        if ((c & 0xc0) !== 0x80) return false;
        cp = cp * 64 + (c & 0x3f);
      }
      if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return false;
      i += need + 1;
    }
    return true;
  }

  function isUtf8(input) {
    return utf8Valid(inputBytes(input));
  }

  function isAscii(input) {
    var bytes = inputBytes(input);
    for (var i = 0; i < bytes.length; i++) {
      if (bytes[i] > 0x7f) return false;
    }
    return true;
  }

  /* Node's atob and btoa: the web pair, over the base64 a Buffer already reads and writes. btoa
     takes a string of single bytes and atob hands one back, so a character above U+00FF is refused
     here as it is there, and so is a text that is not base64 at all. */
  function b64Error() {
    var err = new Error('Invalid character');
    err.name = 'InvalidCharacterError';
    err.code = 5;
    return err;
  }

  function atobOf(input) {
    /* Node drops ASCII whitespace from the text before it reads it, as the web pair does. */
    var text = String(input).replace(/[\t\n\f\r ]/g, '');
    var body = text.replace(/=+$/, '');
    if (text.length % 4 !== 0 || text.length - body.length > 2 || /[^A-Za-z0-9+/]/.test(body)) throw b64Error();
    return Buffer.from(text, 'base64').toString('latin1');
  }

  function btoaOf(input) {
    var text = String(input);
    for (var i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) > 0xff) throw b64Error();
    }
    return Buffer.from(text, 'latin1').toString('base64');
  }

  /* Node's File: a Blob with the two fields that make one the value of a form field. */
  var kFileName = Symbol('owcFileName');
  var kFileModified = Symbol('owcFileLastModified');

  class File extends Blob {
    constructor(sources, fileName, options) {
      /* The two arguments node insists on, counted before the bits are read: a File made with one is
         refused even when the one it was given is a shape a Blob would have taken. */
      if (arguments.length < 2) {
        throw internalSiteOf(
          blobErr(TypeError, 'ERR_MISSING_ARGS', 'The "fileBits" and "fileName" arguments must be specified'),
          [['new File', 'node:internal/file', 64, 13]]);
      }
      super(sources, options);
      if (typeof fileName === 'symbol') throw new TypeError('Cannot convert a Symbol value to a string');
      this[kFileName] = String(fileName);
      var at = options === undefined || options === null ? undefined : options.lastModified;
      /* What is given is read as a number, and a value no number can be made of leaves none at all;
         a File that was handed nothing keeps the moment it was made. */
      var given = at === undefined ? undefined : Number(at);
      this[kFileModified] = given === undefined ? Date.now() : (given !== given ? 0 : given);
    }
    get name() {
      if (!(this instanceof File)) {
        throw internalSiteOf(blobErr(TypeError, 'ERR_INVALID_THIS', 'Value of "this" must be of type File'),
          [['get name', 'node:internal/file', 87, 13]]);
      }
      return this[kFileName];
    }
    get lastModified() {
      if (!(this instanceof File)) {
        throw internalSiteOf(blobErr(TypeError, 'ERR_INVALID_THIS', 'Value of "this" must be of type File'),
          [['get lastModified', 'node:internal/file', 94, 13]]);
      }
      return this[kFileModified];
    }
  }
  Object.defineProperty(File.prototype, Symbol.toStringTag, { value: 'File', configurable: true });
  Object.defineProperty(File, 'length', { value: 2, configurable: true });

  return {
    Buffer: Buffer,
    kMaxLength: MAX_BUFFER_LENGTH,
    kStringMaxLength: MAX_STRING_LENGTH,
    constants: { MAX_LENGTH: MAX_BUFFER_LENGTH, MAX_STRING_LENGTH: MAX_STRING_LENGTH },
    Blob: Blob,
    File: File,
    /* How much of a Buffer inspect shows before it writes an ellipsis, as on the host. */
    INSPECT_MAX_BYTES: 50,
    atob: atobOf,
    btoa: btoaOf,
    /* The one half of the blob URL store Node keeps: a URL this container never registers, so
       there is nothing for it to resolve, which is what Node answers for one of those too. */
    resolveObjectURL: function () { return undefined; },
    SlowBuffer: function (length) { return Buffer.alloc(Number(length) || 0); },
    transcode: transcode,
    isUtf8: isUtf8,
    isAscii: isAscii
  };
};

BF.fs = function () {
  var P = requireBuiltin('path');
  var Buf = requireBuiltin('buffer').Buffer;

  var DESCRIPTIONS = {
    ENOENT: 'no such file or directory',
    EACCES: 'permission denied',
    EEXIST: 'file already exists',
    EISDIR: 'illegal operation on a directory',
    ENOTDIR: 'not a directory',
    ENOTEMPTY: 'directory not empty',
    EINVAL: 'invalid argument',
    ENOTSUP: 'operation not supported',
    EBADF: 'bad file descriptor',
    ESPIPE: 'illegal seek',
    ELOOP: 'too many symbolic links encountered',
    ENOSYS: 'function not implemented'
  };

  /*
   * The errno a host's own error carries, which a package reads as readily as it reads the code. Node
   * reports the platform's number -- the negative of the one errno.h gives -- and EPERM, 1, is the one
   * the -1 any other code used to fall back to happened to get right.
   */
  var ERRNOS = {
    ENOENT: -2,
    EACCES: -13,
    EEXIST: -17,
    ENOTDIR: -20,
    EISDIR: -21,
    EINVAL: -22,
    EBADF: -9,
    ENOTSUP: -45,
    ENOTEMPTY: -66,
    EPERM: -1,
    ESPIPE: -29,
    ELOOP: -62,
    ENOSYS: -78
  };

  function fsError(code, syscall, path) {
    var err = new Error(code + ': ' + DESCRIPTIONS[code] + ', ' + syscall + " '" + path + "'");
    err.errno = ERRNOS[code] === undefined ? -1 : ERRNOS[code];
    err.code = code;
    err.syscall = syscall;
    err.path = path;
    return err;
  }

  /* The name a diagnostic prints, which is the one the call was made with and not the path it
     resolves to: open 'a' and not open '/app/a', whatever directory the name stands in. */
  function pathName(p) {
    if (typeof p === 'string') return p;
    if (p !== null && typeof p === 'object' && typeof p.href === 'string') {
      return decodeURIComponent(p.href.indexOf('file://') === 0 ? p.href.slice(7) : p.href);
    }
    return String(p);
  }

  function toPathString(p) {
    var s = p && typeof p === 'object' && p.href ? p.href : String(p);
    if (s.indexOf('file://') === 0) s = decodeURIComponent(s.slice(7));
    return P.resolve(s);
  }

  /*
   * utimesSync has no host file system to write its times through to, so the time it sets is kept
   * here and folded into every later stat of that path: that is what Node makes observable, and it
   * is what utimes is for.
   */
  var MTIMES = {};
  /*
   * chmod has no host file system to write its bits through to either, so the mode it sets is kept
   * here beside the times and folded into every later stat of that path. A mode nothing reads back
   * is a no-op that reports success, which is worse than a refusal.
   */
  var MODES = {};

  function statOf(file) {
    var raw = host.statJSON(canonicalOf(file));
    if (raw === null) return null;
    var st = JSON.parse(raw);
    var override = MTIMES[file];
    var withTime = override === undefined ? st : { type: st.type, size: st.size, mtimeMs: override };
    var mode = MODES[file];
    var out = mode === undefined ? withTime
      : { type: withTime.type, size: withTime.size, mtimeMs: withTime.mtimeMs, mode: mode };
    /* A file with a hole in it is the parts it was written as: what the file system holds under the
       name is the empty file the open left, so the size and the blocks a stat of it reports are the
       parts', read here the way a mode and a time set on the name already are. */
    var sparse = sparseAt(file);
    if (sparse !== undefined) {
      out.size = sparse.size;
      out.blocks = sparseBlocks(sparse.parts);
    }
    out.ino = inoOf(file);
    out.nlink = nlinkOf(file);
    return out;
  }

  function optionsEncoding(opts) {
    if (typeof opts === 'string') return opts;
    if (opts && typeof opts === 'object' && opts.encoding) return opts.encoding;
    return undefined;
  }

  // Node checks the type of a range bound first, then that it is an integer within the safe range.
  function describeFsArg(value) {
    if (value === undefined) return 'undefined';
    if (value === null) return 'null';
    if (typeof value === 'function') return 'function ' + value.name;
    if (typeof value === 'object') return 'an instance of ' + ((value.constructor && value.constructor.name) || 'Object');
    if (typeof value === 'string') return "type string ('" + value + "')";
    return 'type ' + typeof value + ' (' + String(value) + ')';
  }

  function fsArgErr(Kind, code, message) {
    var err = new Kind(message);
    err.code = code;
    return err;
  }

  function checkRange(value, name) {
    if (typeof value !== 'number') {
      throw fsArgErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "' + name + '" argument must be of type number. Received ' + describeFsArg(value));
    }
    if (value !== Math.floor(value)) {
      throw fsArgErr(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be an integer. Received ' + value);
    }
    if (value < 0 || value > 9007199254740991) {
      throw fsArgErr(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be >= 0 && <= 9007199254740991. Received ' + value);
    }
    return value;
  }

  function owcRange(name, mustBe, value) {
    return fsArgErr(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "' + name + '" is out of range. It must be ' + mustBe + '. Received ' + value);
  }

  /* The descriptor layer's path based view has no inodes, so a symlink is recorded against the
     path it was created at: lstat reports the link, stat follows it, and readlink names its target.
     The link is a name in the tree of its own -- the node a readdir of the directory holding it
     lists -- and what that node carries is a copy of its target's bytes, so a read that does not
     resolve it still sees data. Every call below that acts on the target resolves first: on a
     host, the link is the target for all but the five calls that name the link itself. */
  var SYMLINKS = {};
  /* readlink hands back the target exactly as symlink wrote it, which is not always the path stat
     follows: a relative target is written verbatim and resolved beside the link. */
  var LINKTARGETS = {};

  /*
   * Hard links, and the inode numbers that come with them. This file system has no inode table of
   * its own, so the two are tables kept here: LINKS names, for a second name of a file, the first
   * name whose bytes it shares, and INODES gives every file a number that survives a write and
   * differs from every other file's -- which is all ino is for. Every read and write of a linked
   * name goes through canonicalOf to the bytes it shares, so a write through one name is read
   * back through the other, and nlink counts the names a file has.
   */
  var LINKS = {};
  var INODES = {};
  var INO_NEXT = 1;

  /* The name a file's bytes live under: itself, unless it is a second name of another file's. */
  function canonicalOf(file) {
    var at = file;
    for (var hop = 0; LINKS[at] !== undefined && hop < 64; hop++) at = LINKS[at];
    return at;
  }

  /*
   * The name a path resolves to: every part of it that is a link is replaced by the name that link
   * carries, the way a kernel walks a path -- a link met part of the way along one is followed as
   * surely as the one the path ends at. It is the walk realpath makes, and it is the one every call
   * that acts on what a name points at has to make. Without it a path under a link to a directory is
   * handed to the file system as a name under the link, which is a file, and every question about
   * it is answered ENOENT: an existsSync, a readdirSync, an accessSync and a statfsSync of a link to
   * a directory were all refused, where a host answers for the directory.
   */
  function resolvePath(file, syscall, name) {
    var resolved = realPathOf(file);
    /*
     * A walk that cannot finish is refused here and not handed back: one that comes back on itself,
     * and one that meets more links than a host follows. Handing the cyclic name back instead, which
     * this did, left a read, a stat, a realpath, an access, an open and a readdir all answering for
     * the link's own empty node -- an empty regular file that is simply there -- where host node
     * 24.15 answers ELOOP for every one of them and false for an exists.
     *
     * The two names after the path are the syscall and the path of the call that asked, and they are
     * the ones the error carries, since a host names both: 'open' for a read, 'scandir' for a
     * listing, 'access' for an access, 'stat' for a stat and for realpath's own walk. A caller that
     * names neither gets 'stat' and the normalised path, which is what every walk above a call raises.
     */
    if (resolved.loop) {
      throw fsError('ELOOP', syscall === undefined ? 'stat' : syscall, name === undefined ? file : name);
    }
    return resolved.path;
  }

  /*
   * The same walk with no refusal in it, for the four callers a host does not resolve on its way to
   * an answer: the module resolver names the path it was given when the walk changes nothing, the
   * diagnostic behind an absent name only asks what the name stands beside, a recursive listing
   * decides whether to descend from the entry and not from what it points at, and a symlink of a
   * name that does not resolve is still made -- a host's own ln -s of a loop is not refused.
   */
  function resolveQuiet(file) {
    return realPathOf(file).path;
  }

  /*
   * The same walk stopped before the last part: the name an entry has in the directory it really
   * sits in. A rename, a unlink, a rm, an lstat, a lutimes and a readdir entry are all of the entry
   * and not of what it points at -- a host's rename of a link renames the link, and its readdir
   * lists the link -- so those are given this and not resolvePath.
   */
  function resolveParentPath(file, syscall, name) {
    return P.join(resolvePath(P.dirname(file), syscall, name), P.basename(file));
  }

  /* The name whose bytes a path carries: a link's are the ones its target carries. */
  function bytesNameOf(file, syscall, name) {
    return canonicalOf(resolvePath(file, syscall, name));
  }

  /*
   * The module resolver is the one caller that reaches the file system without going through this
   * file's own walk: it asks the host, and the host's file system has no links in it at all -- a
   * link is a name recorded here, and the node the host holds for a link to a directory is an empty
   * file, so a path under one was handed to the host as a name under a file. The host read that
   * file as the listing of a directory, and a require through a link to a directory failed with the
   * SyntaxError of that read -- 'Unexpected end of JSON input' -- instead of loading the module.
   *
   * Every path the resolver is asked about is walked here first, the way every call above walks the
   * path it acts on, so the host is given a path with no link in it. That is also the path a host's
   * own require answers: its realpath, which is the __dirname and __filename a module reached
   * through a link carries there.
   *
   * A specifier with no link in it is passed through exactly as it was written -- the walk is only
   * applied when it changes something -- so a trailing slash, a query or a fragment, which the
   * resolver's own rules read, reach it untouched.
   */
  function isPathSpecifierForResolve(spec) {
    if (spec.charAt(0) === '/') return true;
    if (spec === '.' || spec === '..') return true;
    return spec.charAt(0) === '.' &&
      (spec.charAt(1) === '/' || (spec.charAt(1) === '.' && spec.charAt(2) === '/'));
  }

  /* The tail a specifier carries that is no part of the name it resolves: a query or a fragment,
     which the resolver drops, and the slash a specifier ends with, which names a directory. */
  function splitSpecifierTail(spec) {
    var cut = spec.length;
    var query = spec.indexOf('?');
    var hash = spec.indexOf('#');
    if (query >= 0 && (hash < 0 || query < hash)) cut = query;
    else if (hash >= 0) cut = hash;
    var head = spec.slice(0, cut);
    var slashes = /\/+$/.exec(head);
    var slash = slashes === null ? '' : slashes[0];
    return { body: head.slice(0, head.length - slash.length), slash: slash, tail: spec.slice(cut) };
  }

  function walkedSpecifierForResolve(spec, base) {
    var parts = splitSpecifierTail(spec);
    if (parts.body === '') return spec;
    var absolute = P.isAbsolute(parts.body) ? P.resolve(parts.body) : P.resolve(base, parts.body);
    var walked = resolvePath(absolute);
    if (walked === absolute) return spec;
    return walked + parts.slash + parts.tail;
  }

  function walkedDirectoryForResolve(dir) {
    if (typeof dir !== 'string' || dir === '') return dir;
    var absolute = P.resolve(dir);
    var walked = resolvePath(absolute);
    return walked === absolute ? dir : walked;
  }

  var resolveThroughHost = host.resolve;
  host.resolve = function (specifier, fromDir, mode) {
    var spec = typeof specifier === 'string' ? specifier : String(specifier);
    var base = walkedDirectoryForResolve(fromDir);
    var sent = isPathSpecifierForResolve(spec) ? walkedSpecifierForResolve(spec, base) : spec;
    return resolveThroughHost(sent, base, mode);
  };

  function inoOf(file) {
    var canonical = canonicalOf(file);
    if (INODES[canonical] === undefined) INODES[canonical] = INO_NEXT++;
    return INODES[canonical];
  }

  /* How many names a file has: its own, plus every name recorded as a second one of it. */
  function nlinkOf(file) {
    var canonical = canonicalOf(file);
    var count = 1;
    var names = Object.keys(LINKS);
    for (var i = 0; i < names.length; i++) if (LINKS[names[i]] === canonical) count++;
    return count;
  }

  /* stat follows every link a path goes through to the name it ends at, the way the kernel does: a
     path whose last part is a link is read as the target, and so is a directory met part of the way
     along one. */
  function statFollowingLinks(file, syscall, name) {
    return statOf(resolvePath(file, syscall, name));
  }

  /* The same stat with no refusal in it, for the callers a host does not resolve on its way to
     an answer -- see resolveQuiet. */
  function statResolved(file) {
    return statOf(resolveQuiet(file));
  }

  /*
   * The permission bits a name carries, which is what a read or a write of it is checked against. A
   * file system that reports no mode of its own falls back to the one a host's create leaves behind:
   * 0o644 for a file and 0o755 for a directory.
   */
  function modeBitsOf(st) {
    if (!st) return 0;
    return (st.mode !== undefined ? st.mode : (st.type === 'dir' ? 0o755 : 0o644)) & 0o777;
  }

  /*
   * The directory the four character devices live in is the kernel's on a host, not the user's: a
   * name made in it is refused with EPERM rather than EACCES, and the refusal comes from the file
   * system that mounts it, so a mode check here leaves it to that refusal.
   */
  var DEVICE_DIR = '/dev';

  /*
   * A name made in a directory is checked against that directory's bits, and the directory a mkdir
   * names is the nearest one above the path that is already there -- the whole chain when the mkdir
   * is recursive. A mkdir that was not asked for the parents gets no further than the one directory
   * above it: that one being missing is the ENOENT a host reports, where the parents turning up
   * anyway was this file system's createDirectory making a path instead of a directory.
   */
  /*
   * Every helper below is handed the path a call resolved to, because that is the name the file
   * system is asked about, and the name the call was made with beside it, because that is the one a
   * diagnostic prints: a host hands the argument to the kernel verbatim and every refusal it raises
   * carries it back, so an open of './a/../a/b' that is not there is "open './a/../a/b'" and never
   * "open '/app/a/b'". A call that names no argument of its own -- one made through a descriptor --
   * leaves the name off, and the path it resolved to is what the error names.
   */
  function nameOrPath(name, file) {
    return name === undefined ? file : name;
  }

  function directoryToCreateIn(file, recursive, syscall, name) {
    var at = P.dirname(file);
    var dir = statFollowingLinks(at, syscall, nameOrPath(name, file));
    while (!dir && recursive) {
      var up = P.dirname(at);
      if (up === at) break;
      at = up;
      dir = statFollowingLinks(at, syscall, nameOrPath(name, file));
    }
    if (!dir) throw fsError('ENOENT', syscall, nameOrPath(name, file));
    if (dir.type !== 'dir') throw fsError('ENOTDIR', syscall, nameOrPath(name, file));
    if (at !== DEVICE_DIR && (modeBitsOf(dir) & 0o200) === 0) throw fsError('EACCES', syscall, nameOrPath(name, file));
  }

  /*
   * The name a host's kernel stands in after walking the parts of a name one at a time, which is
   * not the name that name resolves to: '..' climbs out of a directory only when that directory is
   * really there, so 'a/../b' is nowhere at all while 'a' is missing and every call naming it is
   * the ENOENT a host gives, where a name resolved on paper is 'b' all along and answers for the
   * directory above the one that is missing. A part that is neither '.' nor '..' is the name it
   * stands for, and the walk is what a recursive mkdir climbs.
   */
  function reachOf(name) {
    var at = name.charAt(0) === '/' ? '/' : P.resolve('.');
    var parts = String(name).split('/');
    for (var i = 0; i < parts.length; i++) {
      var part = parts[i];
      if (part === '' || part === '.') continue;
      if (part === '..') {
        var st = statResolved(at);
        if (!st || st.type !== 'dir') return null;
        at = P.dirname(at);
        continue;
      }
      at = at === '/' ? '/' + part : at + '/' + part;
    }
    return at;
  }

  /*
   * The names a recursive mkdir has to make, deepest first: the one it was handed, then every one
   * above it that is not there, stopping at the first that is. The list is empty when the name it
   * was handed is already there, which is the one recursive mkdir that makes nothing at all.
   */
  function namesToMake(literal) {
    var chain = [];
    var at = literal;
    for (var hop = 0; hop < 64; hop++) {
      var reached = reachOf(at);
      if (reached !== null && statResolved(reached)) break;
      chain.push(at);
      var up = P.dirname(at);
      if (up === at) break;
      at = up;
    }
    return chain;
  }

  /*
   * A name is made or opened through the directory it sits in, and a host checks the bits of that
   * directory when the name is not there yet: a read or a write of a name that is there is checked
   * against the name's own bits. want is the W_OK/R_OK shape fs.constants gives -- 2 to write, 4 to
   * read -- and the check is made at the open alone, which is why a descriptor opened before a chmod
   * still writes afterwards: a host never rechecks a descriptor it has already handed out.
   */
  /*
   * The walk asks the file system about every directory above the name -- a call each, and with each one's own
   * walk over the links on its way -- so a stat of a name eight directories deep paid for nine questions, which
   * is what made every fs call cost a millisecond here: a compile makes tens of thousands of them, nearly all in
   * the same few directories. What the walk can answer is only that a directory above the name is not
   * searchable, so a chain it has just found searchable is not asked about again until something that could
   * change it happens: in this guest (a chmod, a rename, a removal, a new link, a directory made -- the tables it
   * keeps itself), or anywhere else in the file system, which the host's count of changes tells it (another
   * process's chmod, the shell's, a removal; a write moves the count too, which only costs a walk). A walk that
   * ends early, on a name that is not a directory, or that stops at the depth limit, learns nothing and keeps
   * nothing.
   */
  var TRAVERSED = Object.create(null);
  var TRAVERSED_STAMP = -1;
  function forgetTraversed() {
    TRAVERSED = Object.create(null);
  }
  /*
   * A name is reached through every directory above it, and a host needs the search bit -- 0o100 --
   * on each one of them: it is what makes a 0000 directory opaque, so that a stat, an open or a read
   * of a name inside it is refused however readable that name is on its own.
   */
  function requireTraverse(file, syscall, name) {
    var stamp = typeof host.changeCount === 'function' ? host.changeCount() : -1;
    if (stamp < 0 || stamp !== TRAVERSED_STAMP) {
      TRAVERSED = Object.create(null);
      TRAVERSED_STAMP = stamp;
    }
    var at = P.dirname(toPathString(file));
    var walked = [];
    var reachedKnown = false;
    for (var hop = 0; hop < 64; hop++) {
      if (TRAVERSED[at] === true) { reachedKnown = true; break; }
      var st = statFollowingLinks(at, syscall, nameOrPath(name, file));
      if (!st || st.type !== 'dir') return;
      if (at !== DEVICE_DIR && (modeBitsOf(st) & 0o100) === 0) throw fsError('EACCES', syscall, nameOrPath(name, file));
      walked.push(at);
      var up = P.dirname(at);
      if (up === at) { reachedKnown = true; break; }
      at = up;
    }
    if (reachedKnown) for (var i = 0; i < walked.length; i++) TRAVERSED[walked[i]] = true;
  }

  /*
   * A name is put into, or taken out of, the directory it sits in, and what a host checks is that
   * directory's write bit -- not the bits of the name itself. A 0555 directory holds a 0644 file
   * that a unlink, a rename, a rmdir, a rm and a symlink or link made in it are all refused for,
   * which is why this is the check those six make and requireAccess is not. A call that was made
   * with two names raises its refusal with both of them, so a symlink or a link into a directory
   * that is not there is "ENOENT ... symlink 'target' -> 'link'" and not one naming the link alone.
   */
  function requireDirWrite(file, syscall, from, to, name) {
    var dirPath = P.dirname(toPathString(file));
    var dir = statFollowingLinks(dirPath, syscall, nameOrPath(name, file));
    if (!dir) throw from === undefined ? fsError('ENOENT', syscall, nameOrPath(name, file)) : twoEndError('ENOENT', syscall, from, to);
    if (dir.type !== 'dir') throw from === undefined ? fsError('ENOTDIR', syscall, nameOrPath(name, file)) : twoEndError('ENOTDIR', syscall, from, to);
    if (dirPath !== DEVICE_DIR && (modeBitsOf(dir) & 0o200) === 0) {
      throw from === undefined ? fsError('EACCES', syscall, nameOrPath(name, file)) : twoEndError('EACCES', syscall, from, to);
    }
  }

  /*
   * The code a path that is not there is refused with. It is ENOENT, except where a name on the way
   * to it is not a directory: a host's kernel stops at the file it met and answers ENOTDIR, so a
   * stat, an lstat and an rm of a name under a file all report that and not a name that is missing.
   * This file system answers null for both, so the two are told apart by walking up to the nearest
   * name that is there and asking what it is.
   */
  function absentCode(file) {
    var at = P.dirname(toPathString(file));
    for (var hop = 0; hop < 64; hop++) {
      var st = statResolved(at);
      if (st) return st.type === 'dir' ? 'ENOENT' : 'ENOTDIR';
      var up = P.dirname(at);
      if (up === at) break;
      at = up;
    }
    return 'ENOENT';
  }

  function requireAccess(file, want, syscall, from, to, name) {
    requireTraverse(file, syscall, name);
    var st = statFollowingLinks(file, syscall, nameOrPath(name, file));
    var denied = function () {
      return from === undefined ? fsError('EACCES', syscall, nameOrPath(name, file)) : twoEndError('EACCES', syscall, from, to);
    };
    if (st) {
      var bits = modeBitsOf(st);
      if ((want & 2) !== 0 && (bits & 0o200) === 0) throw denied();
      if ((want & 4) !== 0 && (bits & 0o400) === 0) throw denied();
      return;
    }
    var dirPath = P.dirname(file);
    var dir = statFollowingLinks(dirPath, syscall, nameOrPath(name, file));
    if (!dir) throw from === undefined ? fsError('ENOENT', syscall, nameOrPath(name, file)) : twoEndError('ENOENT', syscall, from, to);
    if (dirPath === DEVICE_DIR) return;
    var dirBits = modeBitsOf(dir);
    if ((want & 2) !== 0 && (dirBits & 0o200) === 0) throw denied();
    if ((want & 4) !== 0 && (dirBits & 0o400) === 0) throw denied();
  }

  /* Node's blocks counts 512-byte blocks while the allocation it reports is in 4096-byte ones: a
     1-byte file holds 8, a 4097-byte one 16, and an empty one none. */
  function blocksOf(size) {
    return Math.ceil(size / 4096) * 8;
  }

  /*
   * A hole -- the bytes a write at an offset past the end of a file leaves unwritten -- is a thing
   * a host fills or keeps by its size: measured on the host this engine is compared against, a hole
   * of 16 MiB is filled (its stat charges the file 32776 blocks, the whole of the 16 MiB) and a hole
   * of 17 MiB is kept (40 blocks, the two 4 KiB the writes landed in and no more). The cut is that
   * host's own, and it is the line this file keeps with it: a gap up to it is filled with zero
   * bytes, and a gap past it is left unwritten instead, which is what makes a sparse file cost the
   * bytes written and not the size of the hole. Growing one buffer to the end of the file and then
   * encoding it, which is what this did, is what exhausted the container at the close of a 5-byte
   * write at a 1 GiB offset, where the host wrote the file at once.
   */
  var HOLE_CUT = 16 * 1024 * 1024;

  /*
   * The content of a file with a hole in it: the parts that were written, each carrying the offset
   * it was written at, and the size the file answers to, which is the end of the last of them. Only
   * the bytes written are held -- the gaps between the parts are never held at all -- so a read of
   * a gap answers zero bytes, the way a read of a hole in a host's file does. The file system's own
   * file stays as the open left it, which is empty, and every stat and read of the name reads the
   * parts instead.
   */
  var SPARSE = {};

  function sparseAt(file) {
    return SPARSE[canonicalOf(file)];
  }

  function sparseSet(file, content) {
    SPARSE[canonicalOf(file)] = content;
  }

  /* The parts go when the name does, and so does everything held under a name that is a directory. */
  function sparseDrop(file) {
    delete SPARSE[canonicalOf(file)];
    var under = canonicalOf(file) + '/';
    for (var key in SPARSE) if (key.indexOf(under) === 0) delete SPARSE[key];
  }

  /* The size a descriptor's file answers to, and the bytes it holds from an offset. */
  function sizeOf(rec) {
    return rec.sparse ? rec.size : rec.bytes.length;
  }

  function rangeOf(rec, at, n) {
    return rec.sparse ? partsRead(rec.parts, at, n) : rec.bytes.subarray(at, at + n);
  }

  function partsEnd(parts) {
    var end = 0;
    for (var i = 0; i < parts.length; i++) {
      var e = parts[i].at + parts[i].bytes.length;
      if (e > end) end = e;
    }
    return end;
  }

  /* Bytes out of parts, zero where no part covers the range: a hole reads as zeroes. */
  function partsRead(parts, at, n) {
    var out = new Uint8Array(n);
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      var from = p.at > at ? p.at : at;
      var to = p.at + p.bytes.length < at + n ? p.at + p.bytes.length : at + n;
      for (var j = from; j < to; j++) out[j - at] = p.bytes[j - p.at];
    }
    return out;
  }

  /*
   * Bytes written into parts: what the range covers of them is replaced, a part the write lands
   * inside is cut around it, and parts that end up touching are one part again, so the parts stay
   * sorted, disjoint and few however the writes arrive.
   */
  function partsWrite(parts, at, bytes) {
    var data = new Uint8Array(bytes.length);
    data.set(bytes);
    var kept = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      var end = p.at + p.bytes.length;
      if (end <= at || p.at >= at + bytes.length) { kept.push(p); continue; }
      if (p.at < at) kept.push({ at: p.at, bytes: p.bytes.subarray(0, at - p.at) });
      if (end > at + bytes.length) kept.push({ at: at + bytes.length, bytes: p.bytes.subarray(at + bytes.length - p.at) });
    }
    kept.push({ at: at, bytes: data });
    kept.sort(function (a, b) { return a.at - b.at; });
    var out = [];
    for (var k = 0; k < kept.length; k++) {
      var last = out.length > 0 ? out[out.length - 1] : undefined;
      if (last !== undefined && last.at + last.bytes.length === kept[k].at) {
        var joined = new Uint8Array(last.bytes.length + kept[k].bytes.length);
        joined.set(last.bytes, 0);
        joined.set(kept[k].bytes, last.bytes.length);
        out[out.length - 1] = { at: last.at, bytes: joined };
      } else {
        out.push(kept[k]);
      }
    }
    return out;
  }

  /* A new length: what lies past it is gone, and a part it cuts through is shortened to it. */
  function partsResize(parts, size) {
    var out = [];
    for (var i = 0; i < parts.length; i++) {
      var p = parts[i];
      if (p.at >= size) continue;
      out.push(p.at + p.bytes.length > size ? { at: p.at, bytes: p.bytes.subarray(0, size - p.at) } : p);
    }
    return out;
  }

  /*
   * What a host charges a file whose hole it kept: the 4 KiB each part landed in, and three more
   * 4 KiB for every hole between two of them. Measured on that host: 5 bytes at each end of a hole
   * of a gigabyte is 40 blocks, a third part makes it 72, one part alone is 8, and a head of
   * 100000 bytes with a 5-byte tail past a hole is 232.
   */
  function sparseBlocks(parts) {
    var blocks = 0;
    var holes = 0;
    var covered = 0;
    for (var i = 0; i < parts.length; i++) {
      blocks += Math.ceil(parts[i].bytes.length / 4096) * 8;
      if (i === 0) { if (parts[i].at > 0) holes++; }
      else if (parts[i].at > covered) holes++;
      covered = parts[i].at + parts[i].bytes.length;
    }
    return blocks + holes * 24;
  }

  /* Whether parts cover a file whole, from its first byte to its last: a file with no hole left in
     it is an ordinary file again, and is kept as one. */
  function partsAreWhole(parts, size) {
    if (parts.length === 0) return size === 0;
    return parts.length === 1 && parts[0].at === 0 && parts[0].bytes.length === size;
  }

  /* Node exports fs.Stats, and packages test a stat with instanceof fs.Stats, so a stat is an
     instance of it. Its own properties are the fourteen numeric fields alone, as on host Node
     24.15: the four dates are getters on fs.Stats.prototype above it, and the seven kind tests on
     a prototype above that, so Object.getOwnPropertyNames(fs.statSync(p)) names no date and no
     test. The type the store recorded travels as a symbol, which no own-name list carries, because
     a mode with no format in it still has to fall back to it. */
  var kStatsType = Symbol('owcStatsType');
  var kStatsLink = Symbol('owcStatsLink');

  function Stats() {}
  Object.defineProperty(Stats.prototype, Symbol.toStringTag, { value: 'Stats', configurable: true });

  var STATS_DATES = ['atime', 'mtime', 'ctime', 'birthtime'];
  for (var sd = 0; sd < STATS_DATES.length; sd++) {
    Object.defineProperty(Stats.prototype, STATS_DATES[sd], {
      configurable: true,
      enumerable: true,
      get: (function (name) {
        return function () { return new Date(Number(this[name + 'Ms'])); };
      })(STATS_DATES[sd])
    });
  }
  /* Node's own helper, which is on fs.Stats.prototype on the host too. */
  Stats.prototype._checkModeProperty = function (property) {
    return (Number(this.mode) & S_IFMT) === property;
  };

  /* The bits of st_mode that say what a path is, and the value each kind leaves in them. A mode the
     file system already carries is the authority -- it is what makes a character device a device and
     not a file -- and only a mode with no format in it falls back to the type the store reports. */
  var S_IFMT = 61440;
  var S_IFREG = 32768;
  var S_IFDIR = 16384;
  var S_IFLNK = 40960;
  var S_IFCHR = 8192;
  var S_IFBLK = 24576;
  var S_IFIFO = 4096;
  var S_IFSOCK = 49152;

  /* The seven kind tests, on the prototype above fs.Stats.prototype as they are on the host: a mode
     with a format in it is the authority, and one without falls back to the type the store carries.
     A link is the exception Node makes too -- lstat of one answers isFile() and isDirectory() false
     and isSymbolicLink() true however many bits its mode carries, so the flag lstat was made with
     travels with the stat as a symbol. */
  function statsKind(bit, type, falseForLink) {
    return function () {
      if (falseForLink === true && this[kStatsLink] === true) return false;
      var format = Number(this.mode) & S_IFMT;
      return format === 0 ? this[kStatsType] === type : format === bit;
    };
  }

  var statsKinds = {
    isDirectory: statsKind(S_IFDIR, 'dir', true),
    isFile: statsKind(S_IFREG, 'file', true),
    isBlockDevice: statsKind(S_IFBLK, 'blk', false),
    isCharacterDevice: statsKind(S_IFCHR, 'chr', false),
    isSymbolicLink: function () {
      return this[kStatsLink] === true || (Number(this.mode) & S_IFMT) === S_IFLNK;
    },
    isFIFO: statsKind(S_IFIFO, 'fifo', false),
    isSocket: statsKind(S_IFSOCK, 'sock', false)
  };
  Object.setPrototypeOf(Stats.prototype, statsKinds);

  function makeStats(st, opts, isLink) {
    var bigint = !!(opts && typeof opts === 'object' && opts.bigint);
    // With bigint every numeric field is a BigInt; the four date fields stay Date objects.
    var num = bigint ? function (value) { return BigInt(value); } : function (value) { return value; };
    var mode = st.mode !== undefined ? st.mode : (st.type === 'dir' ? 16877 : (isLink ? 41453 : 33188));
    var out = {
      dev: num(0),
      mode: num(mode),
      nlink: num(st.nlink !== undefined ? st.nlink : 1),
      uid: num(0),
      gid: num(0),
      rdev: num(0),
      blksize: num(4096),
      ino: num(st.ino !== undefined ? st.ino : 0),
      size: num(st.size),
      blocks: num(st.blocks !== undefined ? st.blocks : blocksOf(st.size)),
      atimeMs: num(st.mtimeMs),
      mtimeMs: num(st.mtimeMs),
      ctimeMs: num(st.mtimeMs),
      birthtimeMs: num(st.mtimeMs)
    };
    out[kStatsType] = st.type;
    out[kStatsLink] = isLink === true;
    Object.setPrototypeOf(out, Stats.prototype);
    return out;
  }

  var kDirentType = Symbol('owcDirentType');

  function Dirent(name, parentPath, type) {
    this.name = name;
    this.parentPath = parentPath;
    this[kDirentType] = type;
  }
  Dirent.prototype.isFile = function () { return this[kDirentType] === 'file'; };
  Dirent.prototype.isDirectory = function () { return this[kDirentType] === 'dir'; };
  Dirent.prototype.isSymbolicLink = function () { return this[kDirentType] === 'link'; };
  Dirent.prototype.isBlockDevice = function () { return false; };
  // A character device is its own kind here, as it is in Node: readdir of /dev with file types
  // names every one of the four a character device on a host, and a Dirent that called one a file
  // made isCharacterDevice() of the entries false.
  Dirent.prototype.isCharacterDevice = function () { return this[kDirentType] === 'chr'; };
  Dirent.prototype.isFIFO = function () { return false; };
  Dirent.prototype.isSocket = function () { return false; };
  Object.defineProperty(Dirent.prototype, Symbol.toStringTag, { value: 'Dirent', configurable: true });

  // A path recorded as a symlink is reported as one by readdir and opendir, as Node does.
  function direntStatsOf(abs) {
    var at = resolveParentPath(abs);
    var st = statOf(at) || { type: 'file', size: 0, mtimeMs: 0 };
    return SYMLINKS[at] !== undefined ? { type: 'link', size: st.size, mtimeMs: st.mtimeMs } : st;
  }

  /* The kind the file system recorded is only dir or file; what makes a device a device is the
     S_IFCHR its mode carries, which is how its own Stats tells one apart and how a host reads one. */
  function isCharacterDevice(st) {
    return st !== null && st !== undefined && st.mode !== undefined && (Number(st.mode) & 61440) === 8192;
  }

  function makeDirent(name, st, parentPath) {
    return new Dirent(name, parentPath, st.type === 'link' ? 'link' : (st.type === 'dir' ? 'dir' : isCharacterDevice(st) ? 'chr' : 'file'));
  }

  /*
   * A directory made, a name removed or moved, and a link made each change what the traverse cache above may hold, so
   * every host call that does one empties it first. (A chmod and the link tables do the same where they are written.)
   */
  ['mkdir', 'rm', 'rename', 'setSymlink'].forEach(function (name) {
    var original = host[name];
    if (typeof original !== 'function') return;
    host[name] = function () {
      forgetTraversed();
      return original.apply(host, arguments);
    };
  });

  /*
   * The bytes of a file cross the bridge as an ArrayBuffer: the host copies them into this heap once, and
   * the guest hands its own back the same way. The base64 channel they used to cross on cost a loop over every
   * 3 bytes in this engine in each direction -- about 2 ms per KB, which made every Buffer a compile read or
   * wrote (webpack's sources and its output, Babel's plugins, a package's files) cost more than the work it
   * was read for. A host without the binary channel is still answered through the base64 one.
   */
  function exactBuffer(bytes) {
    return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer
      : bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  }
  function hostReadBytes(name) {
    if (typeof host.readBytes === 'function') {
      var whole = host.readBytes(name);
      if (whole !== null) return new Uint8Array(whole);
    }
    return decodeBase64(host.readBase64(name));
  }
  function hostWriteBytes(name, bytes, mode) {
    return typeof host.writeBytes === 'function'
      ? host.writeBytes(name, exactBuffer(bytes), mode)
      : host.writeBase64(name, encodeBase64(bytes), mode);
  }
  function hostAppendBytes(name, bytes) {
    return typeof host.appendBytes === 'function'
      ? host.appendBytes(name, exactBuffer(bytes))
      : host.appendBase64(name, encodeBase64(bytes));
  }

  function readBytesOf(file) {
    /* A host's readFileSync of a sparse file hands back its size in bytes, zeroes where nothing was
       written, so a whole read of one here is the file and not the parts it is held as. */
    var sparse = sparseAt(file);
    if (sparse !== undefined) return partsRead(sparse.parts, 0, sparse.size);
    return hostReadBytes(bytesNameOf(file));
  }

  function check(code, syscall, file, name) {
    if (code) throw fsError(code, syscall, nameOrPath(name, file));
  }

  var fs = {};

  /*
   * A file request on host node 24.15 is its own async resource -- FSREQCALLBACK -- and node makes it
   * when the call is made, runs the callback inside a before and after pair, and destroys it once the
   * callback has settled: a hook hears init, before, after and destroy in that order, and
   * executionAsyncId() inside the callback reads the request's own id. settleIO stands in for the
   * round trip the request costs here, so the callback handed to it is the request's completion and
   * the resource goes around that. It costs nothing until a hook is enabled, which is the only time
   * asyncWrapResource hands back anything but the function it was given.
   */
  function settleRequest(fn, later) {
    return settleIO(asyncWrapResource('FSREQCALLBACK', fn, true), later);
  }

  fs.readFileSync = function (p, opts) {
    var file = toPathString(p);
    /* The file a read opens is the one the link names, not the link: its type and its access bits
       are the target's, and so are the bytes that come back. */
    var st = statFollowingLinks(file, 'open', pathName(p));
    /* The two frames node's own readFileSync carries: the open that failed is the one the error is
       raised at, and the read the caller asked for is behind it. */
    if (!st) throw internalSiteOf(fsError('ENOENT', 'open', pathName(p)),
      [['Object.openSync', 'node:fs', 561, 18], ['Object.readFileSync', 'node:fs', 445, 35]]);
    /* A read of a directory is EISDIR on host node 24.15, and the error it raises carries the
       syscall alone: no path, and none in its sentence either, where every other rejection this
       file composes names the file it was asked about. */
    if (st.type === 'dir') throw noPathError('EISDIR', 'read');
    requireAccess(file, 4, 'open', undefined, undefined, pathName(p));
    var enc = optionsEncoding(opts);
    if (enc && normalizeEncoding(enc) === 'utf8') return host.readText(bytesNameOf(file, 'open', pathName(p)));
    var bytes = readBytesOf(file);
    if (enc) return decodeBytes(bytes, enc);
    return Buf.from(bytes);
  };

  /*
   * openAsBlob hands the file back as a Blob, which is what a fetch of a file: URL and a browser
   * package both expect of it. This engine has no Blob of its own, so what resolves is an object
   * with the size and type of one and the arrayBuffer, text and slice of one; the promise
   * around it is what Node returns, and a missing file rejects with the ENOENT Node reports.
   */
  function blobOf(data, type) {
    return {
      size: data.length,
      type: type,
      arrayBuffer: function () {
        var copy = new Uint8Array(data.length);
        copy.set(data);
        return Promise.resolve(copy.buffer);
      },
      text: function () { return Promise.resolve(decodeBytes(data, 'utf8')); },
      slice: function (start, end, contentType) {
        var from = start === undefined ? 0 : (start < 0 ? Math.max(0, data.length + start) : start);
        var to = end === undefined ? data.length : (end < 0 ? Math.max(from, data.length + end) : end);
        return blobOf(data.subarray(from, to), typeof contentType === 'string' ? contentType : '');
      }
    };
  }

  fs.openAsBlob = function (p, opts) {
    var file = toPathString(p);
    var type = opts && typeof opts === 'object' && typeof opts.type === 'string' ? opts.type : '';
    return new Promise(function (resolve, reject) {
      var st = statFollowingLinks(file, 'open', pathName(p));
      if (!st) { reject(fsError('ENOENT', 'open', pathName(p))); return; }
      if (st.type === 'dir') { reject(fsError('EISDIR', 'open', pathName(p))); return; }
      resolve(blobOf(readBytesOf(file), type));
    });
  };

  /*
   * The mode a new name gets. Node applies the mode a call asks for once, when the name is created,
   * and masks it with the process umask -- 0o022, the shell's default and this machine's -- so a
   * bare mkdirSync lands 0o755 and a bare writeFileSync 0o644, while 0o600 or 0o750 asked for
   * explicitly survive. Ignoring both, which this did, leaves every file world readable and every
   * directory world writable: writeFileSync with mode 0o600 came back 0o644.
   */
  var UMASK = 0o022;
  /*
   * The mode reaches a call two ways: as the mode of an options object, and as a bare number in the
   * overloads Node kept -- openSync(path, flags, mode) and mkdirSync(path, mode) -- where the number
   * is the whole second or third argument. Both name the same bits, so a number is read here
   * whichever of the two it arrived as.
   */
  var newMode = function (opts, fallback) {
    var asked = typeof opts === 'number' ? opts
      : opts && typeof opts === 'object' && typeof opts.mode === 'number' ? opts.mode : fallback;
    return asked & ~UMASK & 0o7777;
  };

  fs.writeFileSync = function (p, data, opts) {
    var file = toPathString(p);
    var mode = newMode(opts, 0o666);
    var flag = opts && typeof opts === 'object' && opts.flag ? opts.flag : 'w';
    /* A write opens the name for writing, and 'r+' opens it for reading as well: the mode a chmod
       set is checked here, at the open, so a 0444 file is EACCES the way it is on a host. */
    requireAccess(file, (flagLetter(flag) === 'r' || flag.indexOf('+') >= 0 ? 4 : 0) | 2, 'open', undefined, undefined, pathName(p));
    var bytes;
    if (typeof data === 'string') bytes = encodeString(data, optionsEncoding(opts) || 'utf8');
    else if (ArrayBuffer.isView(data)) bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    else if (data instanceof ArrayBuffer) bytes = new Uint8Array(data);
    else bytes = encodeString(String(data), 'utf8');
    /* An append puts the new bytes after the ones already there and leaves those alone. Reading
       the file back to put it in front of them made the cost of one append grow with the file:
       a log that grows by appends paid for every byte it had already written, again, on every
       call, so a 2 MiB log in 512 pieces took minutes where a host takes milliseconds. The file
       system appends, so nothing already written is read or written again. */
    if (flag.charAt(0) === 'a' && statFollowingLinks(file, 'open', pathName(p))) {
      var at = bytesNameOf(file, 'open', pathName(p));
      var held = sparseAt(at);
      /* An append puts its bytes at the end the file answers to, which for one held as parts is the
         end its parts give it and not the end of the empty file the system holds. */
      if (held === undefined) {
        check(hostAppendBytes(at, bytes), 'open', file, pathName(p));
        return;
      }
      var grown = { size: held.size + bytes.length, parts: partsWrite(held.parts, held.size, bytes) };
      if (partsAreWhole(grown.parts, grown.size)) {
        sparseDrop(at);
        check(hostWriteBytes(at, grown.parts[0].bytes, mode), 'open', file, pathName(p));
      } else {
        sparseSet(at, grown);
      }
      return;
    }
    /* A write of a link is a write of what it names: a host opens the target, so the bytes land
       there and the target's own name is the one that carries them, whether or not it was there
       before the call -- a link to a name nothing has made yet is what makes that name. */
    /* The bytes are the whole of the file, so a hole the name had is gone with them. */
    sparseDrop(bytesNameOf(file, 'open', pathName(p)));
    check(hostWriteBytes(bytesNameOf(file, 'open', pathName(p)), bytes, mode), 'open', file, pathName(p));
  };

  fs.appendFileSync = function (p, data, opts) {
    fs.writeFileSync(p, data, Object.assign({}, typeof opts === 'object' ? opts : { encoding: opts }, { flag: 'a' }));
  };

  fs.existsSync = function (p) {
    try {
      /* Whether a name is there is whether what it names is there: a link whose target was never
         made is not, which is what a host answers for a dangling one. */
      return statFollowingLinks(toPathString(p)) !== null;
    } catch (err) {
      return false;
    }
  };

  // stat follows a recorded link to its target; lstat reports the link itself.
  fs.statSync = function (p, opts) {
    var file = toPathString(p);
    /* A stat walks the path, so it is the directories above the name that are checked: a name under
       a directory with no search bit is EACCES however readable the name is. */
    requireTraverse(file, 'stat', pathName(p));
    var st = statFollowingLinks(file, 'stat', pathName(p));
    if (!st) {
      if (opts && opts.throwIfNoEntry === false) return undefined;
      throw fsError(absentCode(file), 'stat', pathName(p));
    }
    return makeStats(st, opts, false);
  };

  fs.lstatSync = function (p, opts) {
    var file = toPathString(p);
    /*
     * lstat is of the entry and not of what it points at -- but the entry it is of is the one that
     * sits in the directory the path really reaches, and a path that gets there through a link to a
     * directory reaches an entry of that link's target. So the walk stops before the last part:
     * every directory above the name is followed, and the name itself is left alone, so a link the
     * path ends at is still reported as a link while a file under a link to a directory is reported
     * as the file. Taking the path as it was handed over asked the file system for a name under the
     * link, which is not an entry of anything, and every lstat of such a path answered ENOENT where
     * a host answers the file's stat.
     */
    var at = resolveParentPath(file);
    var st = statOf(at);
    var linked = SYMLINKS[at] !== undefined;
    /*
     * A link is reported as itself, whatever its target is: its size is the length of the target it
     * names -- the text symlink was handed, which is not always the path stat follows -- and its
     * mode is the one a host's own lstat of a link reads, 0o120755, until an lchmod gives it
     * another. A link whose target is not there yet has no bytes of its own and Node still reports
     * the link.
     */
    if (linked) {
      var named = LINKTARGETS[at] !== undefined ? LINKTARGETS[at] : SYMLINKS[at];
      st = {
        type: 'file',
        size: String(named).length,
        mtimeMs: st ? st.mtimeMs : 0,
        mode: MODES[at] !== undefined ? MODES[at] : 41453
      };
    }
    if (!st) {
      if (opts && opts.throwIfNoEntry === false) return undefined;
      throw fsError(absentCode(file), 'lstat', pathName(p));
    }
    return makeStats(st, opts, linked);
  };

  /*
   * rename, copyfile, link and symlink name both ends of what they were asked for in the error they
   * raise -- "rename 'a' -> 'b'" -- which is the pair a caller recognises its own call in. Which end
   * each of the two fields carries is the host's own: err.path is the first name the call was made
   * with and err.dest the second, so a rename of a name that is not there names the source in path
   * and the destination in dest, and a duplicate symlink names its target in path and the link in
   * dest. Naming the second in path and leaving dest off, which this did, pointed a caller that
   * reads err.path to retry at the end that was asked for and not at the one that was missing.
   */
  function twoEndError(code, syscall, from, to) {
    var err = fsError(code, syscall, from);
    err.dest = to;
    err.message = code + ': ' + DESCRIPTIONS[code] + ', ' + syscall + " '" + from + "' -> '" + to + "'";
    return err;
  }

  // Node names both ends of a symlink in its error: 'symlink '<target>' -> '<link>''.
  function symlinkError(code, from, to) {
    return twoEndError(code, 'symlink', from, to);
  }

  /*
   * Node's rm is its own rimraf walk rather than one binding call, and the error it raises carries the
   * errno number itself where every other call carries its negation, and the path twice: "EACCES,
   * Permission denied: p 'p'".
   */
  function rmAccessError(file) {
    var err = new Error("EACCES, Permission denied: " + file + " '" + file + "'");
    err.errno = 13;
    err.code = 'EACCES';
    err.syscall = 'rm';
    err.path = file;
    return err;
  }

  fs.symlinkSync = function (target, linkPath) {
    var raw = target && typeof target === 'object' && target.href ? target.href : String(target);
    var to = toPathString(linkPath);
    // A relative target names a path beside the link, not one under the working directory: that is
    // where the system resolves it when the link is opened, and where Node leaves it for readlink.
    var from = P.isAbsolute(raw) ? toPathString(raw) : P.resolve(P.dirname(to), raw);
    /* Both ends of a symlink are named as the call wrote them: a host's error carries the target in
       path and the link in dest, and prints "symlink 'target' -> 'link'" of the two arguments and
       not of the paths they resolve to -- a relative target resolved beside the link, which is what
       the tree is walked through, is '/app/fx/fx/a-file' and not the './fx/a-file' it was given. */
    var fromName = pathName(target);
    var toName = pathName(linkPath);
    if (statOf(to)) throw symlinkError('EEXIST', fromName, toName);
    /* The link is a name made in the directory it is put in, and a host refuses one in a directory
       with no write bit for it. */
    requireDirWrite(to, 'symlink', fromName, toName, toName);
    /*
     * The link is a name in the tree whether or not its target is there: the node is what a readdir
     * of the directory holding it lists, what a mkdir or a symlink of the same name is refused for
     * with EEXIST, and what a unlink or a rm takes away. What it carries is a copy of its target's
     * bytes, since that is what a read that does not resolve -- a shell's cat, say -- has always
     * seen; a directory has none, and a target that is not there yet leaves the node empty, which
     * is what a dangling link is. Nothing below reads the target through that copy: every call
     * resolves the link first, so the copy is never what a caller reaches.
     */
    var targetStat = statResolved(from);
    var carried = targetStat && targetStat.type === 'file' ? readBytesOf(from) : new Uint8Array(0);
    var symlinkCode = hostWriteBytes(to, carried, 0o755);
    if (symlinkCode) throw symlinkError(symlinkCode, fromName, toName);
    SYMLINKS[to] = from;
    LINKTARGETS[to] = raw;
    forgetTraversed();
    if (host.setSymlink) host.setSymlink(from, to);
  };

  /*
   * A hard link: a second name for the bytes one name already holds. This file system has no inode
   * for two names to share, so the new name is put in the tree as a file -- which is what makes it
   * visible to a readdir, to the shell and to every lookup that asks whether it is there -- and
   * recorded as a second name of the bytes the first one holds, so a read of either sees what a
   * write to the other put there and stat gives both the same ino and an nlink of 2. What it
   * cannot do is what ext4 does when the last name goes: the hold on the bytes is the first
   * name's, and removing that one leaves the others reading the copy made here.
   */
  fs.linkSync = function (existingPath, newPath) {
    var from = toPathString(existingPath);
    var to = toPathString(newPath);
    /* A link names both of its ends as the call wrote them, exactly as a rename and a copyfile do. */
    var fromName = pathName(existingPath);
    var toName = pathName(newPath);
    var st = statFollowingLinks(from, 'link', fromName);
    if (!st) throw twoEndError('ENOENT', 'link', fromName, toName);
    if (st.type === 'dir') throw twoEndError('EPERM', 'link', fromName, toName);
    if (statOf(to)) throw twoEndError('EEXIST', 'link', fromName, toName);
    /* The second name is made in the directory it is put in, so it is that directory's write bit a
       host checks rather than the bits of the name being linked. */
    requireDirWrite(to, 'link', fromName, toName, toName);
    var canonical = bytesNameOf(from);
    var raw = host.readBase64(canonical);
    if (raw === null) throw twoEndError('ENOENT', 'link', fromName, toName);
    var linkCode = host.writeBase64(to, raw, 0o644);
    if (linkCode) throw twoEndError(linkCode, 'link', fromName, toName);
    LINKS[to] = canonical;
    forgetTraversed();
  };

  fs.readlinkSync = function (p) {
    var file = toPathString(p);
    var target = LINKTARGETS[file];
    if (target === undefined) target = SYMLINKS[file];
    if (target !== undefined) return target;
    if (!statOf(file)) throw fsError('ENOENT', 'readlink', pathName(p));
    throw fsError('EINVAL', 'readlink', pathName(p));
  };

  // The host lists in creation order; Node (scandir with strcmp) lists sorted, so sort here.
  function sortedEntries(dir) {
    return JSON.parse(host.readdirJSON(dir)).slice().sort();
  }

  fs.readdirSync = function (p, opts) {
    var file = toPathString(p);
    /* A listing of a link is a listing of the directory it names: the names it hands back are the
       target's, and the entries carry the link's name above them. */
    var at = resolvePath(file, 'scandir', pathName(p));
    var st = statOf(at);
    if (!st) throw fsError('ENOENT', 'scandir', pathName(p));
    if (st.type !== 'dir') throw fsError('ENOTDIR', 'scandir', pathName(p));
    /* Listing a directory reads it, so a directory with no read bit is EACCES here the way it is on
       a host: the names under it are not readable through it, whatever their own modes are. */
    requireAccess(file, 4, 'scandir', undefined, undefined, pathName(p));
    var withTypes = !!(opts && typeof opts === 'object' && opts.withFileTypes);
    var recursive = !!(opts && typeof opts === 'object' && opts.recursive);
    var base = typeof p === 'string' ? p : file;
    if (!recursive) {
      var names = sortedEntries(at);
      if (!withTypes) return names;
      return names.map(function (name) {
        return makeDirent(name, direntStatsOf(P.join(at, name)), base);
      });
    }
    // Node's recursive listing is breadth first: one directory's entries in sorted order, then the next level.
    var out = [];
    var queue = [{ abs: at, str: base, rel: '' }];
    for (var q = 0; q < queue.length; q++) {
      var cur = queue[q];
      var kids = sortedEntries(cur.abs);
      for (var k = 0; k < kids.length; k++) {
        var childAbs = P.join(cur.abs, kids[k]);
        var childSt = direntStatsOf(childAbs);
        var childRel = cur.rel === '' ? kids[k] : cur.rel + '/' + kids[k];
        out.push(withTypes ? makeDirent(kids[k], childSt, cur.str) : childRel);
        /* A link to a directory is listed as a link, and Node's walk still descends into it: the
           names it hands back carry the link's name above the target's. */
        var followed = statResolved(childAbs);
        if (followed && followed.type === 'dir') queue.push({ abs: resolveQuiet(childAbs), str: P.join(cur.str, kids[k]), rel: childRel });
      }
    }
    return out;
  };

  fs.mkdirSync = function (p, opts) {
    var file = toPathString(p);
    var literal = pathName(p);
    var recursive = !!(opts && typeof opts === 'object' && opts.recursive);
    var mode = newMode(opts, 0o777);
    if (!recursive) {
      if (statOf(file)) throw fsError('EEXIST', 'mkdir', literal);
      directoryToCreateIn(file, false, 'mkdir', literal);
      check(host.mkdir(resolvePath(file, 'mkdir', literal), mode), 'mkdir', file, literal);
      return undefined;
    }
    /*
     * A recursive mkdir of a name that is already there is the one case that is not a failure, and
     * it is not a failure of a link to a directory either: the directory the link names is the one
     * mkdir -p was asked for. A name that is there and is not a directory is still EEXIST.
     */
    var chain = namesToMake(literal);
    if (chain.length === 0) {
      var seen = statFollowingLinks(reachOf(literal));
      if (seen && seen.type === 'dir') return undefined;
      throw fsError('EEXIST', 'mkdir', literal);
    }
    /*
     * The directories are made from the shallowest of them down, the way a host makes them once it
     * has climbed to the first one that is missing: it is the order a name with a '../' in it needs,
     * because the parent that part climbs out of is one of the names this very call is making. A
     * name the walk has already made on the way -- a '../' that now stands for a directory that is
     * there -- is the EEXIST a host meets there and is passed over.
     */
    for (var i = chain.length - 1; i >= 0; i--) {
      var name = chain[i];
      var reached = reachOf(name);
      if (reached !== null && statResolved(reached)) continue;
      var at = toPathString(name);
      directoryToCreateIn(at, true, 'mkdir', name);
      check(host.mkdir(resolvePath(at, 'mkdir', name), mode), 'mkdir', at, name);
    }
    /*
     * What a recursive mkdir hands back is the first directory it made -- the shallowest name on the
     * way to the one it was handed that was not there -- and it hands it back as the caller wrote
     * it: './m3' for a mkdirSync of './m3/a-directory', relative where the call was relative and
     * with every '.' and '..' of the name left in it, because that is the name the caller asked
     * about and not the one it resolves to. Nothing at all comes back when it made no directory,
     * which is what a name that was already there and a mkdir that was not recursive both are.
     */
    return chain[chain.length - 1];
  };

  /* Node refuses to rm a directory without the recursive option before it looks at what is inside
     it: ERR_FS_EISDIR, where a removal that got as far as the entries reports ENOTEMPTY instead. */
  function eisdirError(syscall, file) {
    var err = new Error('Path is a directory: ' + syscall + ' returned EISDIR (is a directory) ' + file);
    err.code = 'ERR_FS_EISDIR';
    /* The errno host node 24.15 pairs this one with is the uv number itself, 21, and not the
       negation every uv errno below carries: probed on the host, an rm of a directory reports 21. */
    err.errno = 21;
    err.syscall = syscall;
    err.path = file;
    return err;
  }

  fs.rmSync = function (p, opts) {
    var file = toPathString(p);
    var recursive = !!(opts && opts.recursive);
    var force = !!(opts && opts.force);
    /*
     * Node's rm lstat's the name it was handed before it decides what to do with it -- it has to, to
     * know whether a directory is what it is looking at -- and the error a caller sees is that
     * lstat's and not the removal's: a name that is not there is "ENOENT ... lstat 'p'", and one
     * standing under a file is "ENOTDIR ... lstat 'p'", both naming lstat where a removal that got
     * as far as the name names rm. force is what turns the first into nothing at all, and with
     * recursive it turns the second into nothing too.
     */
    var st = statOf(file);
    if (!st) {
      var absent = absentCode(file);
      if (force && (absent === 'ENOENT' || recursive)) return;
      throw fsError(absent, 'lstat', pathName(p));
    }
    if (st.type === 'dir' && !recursive) throw eisdirError('rm', pathName(p));
    try { requireDirWrite(file, 'rm', undefined, undefined, pathName(p)); } catch (err) {
      if (err.code === 'EACCES') throw rmAccessError(file);
      throw err;
    }
    check(host.rm(file, recursive), 'rm', file, pathName(p));
    /* The link's record goes with the name the rm took away; what it pointed at stays. */
    delete SYMLINKS[file];
    delete LINKTARGETS[file];
  };

  fs.rmdirSync = function (p, opts) {
    var file = toPathString(p);
    var st = statOf(file);
    if (!st) throw fsError('ENOENT', 'rmdir', pathName(p));
    if (st.type !== 'dir') throw fsError('ENOTDIR', 'rmdir', pathName(p));
    requireDirWrite(file, 'rmdir', undefined, undefined, pathName(p));
    check(host.rm(file, !!(opts && opts.recursive)), 'rmdir', file, pathName(p));
  };

  fs.unlinkSync = function (p) {
    var file = toPathString(p);
    var st = statOf(file);
    if (!st) throw fsError('ENOENT', 'unlink', pathName(p));
    if (st.type === 'dir') throw fsError('EISDIR', 'unlink', pathName(p));
    /* The name goes out of the directory it sits in, and it is that directory a host checks: a 0555
       directory keeps every name in it however writable the name itself is. */
    requireDirWrite(file, 'unlink', undefined, undefined, pathName(p));
    check(host.rm(file, false), 'unlink', file, pathName(p));
    /* A second name of a file is dropped from the table when its own name goes; the bytes it was
       sharing stay under the name they were written to. */
    /* The parts go with the name too: a file with a hole in it is held here and nowhere else. */
    sparseDrop(file);
    delete LINKS[file];
    /* So is the record of a link: what the name pointed at stays, the link itself does not. */
    delete SYMLINKS[file];
    delete LINKTARGETS[file];
  };

  fs.renameSync = function (from, to) {
    var a = toPathString(from);
    var b = toPathString(to);
    /* The names a diagnostic prints are the ones the call was made with, and not the paths they
       resolve to: a host's rename 'a' -> 'b' names the two arguments and not the directory they
       stand in, which is the pair a caller recognises its own call in. */
    var an = pathName(from);
    var bn = pathName(to);
    /* A rename moves the name and not what it points at, so a link is renamed as the link: the walk
       stops before the last part of the path, which is the name being moved. */
    var at = resolveParentPath(a);
    var bt = resolveParentPath(b);
    var st = statOf(at);
    if (!st) throw twoEndError('ENOENT', 'rename', an, bn);
    /* A rename onto the very name it came from moves nothing: POSIX reports success and leaves the
       entry alone, so the name and everything under it are still there afterwards -- where taking
       the name out of its directory and putting it back under the same one deleted both, and
       fs.renameSync('a', 'a') left nothing behind where a host kept the file and its contents. */
    if (at === bt) return;
    var into = statFollowingLinks(P.dirname(bt));
    if (!into) throw twoEndError('ENOENT', 'rename', an, bn);
    if (into.type !== 'dir') throw twoEndError('ENOTDIR', 'rename', an, bn);
    /* The destination decides what a rename may do, and a host refuses before it moves anything:
       a directory goes onto a directory and only an empty one, a file never goes onto a directory
       and a directory never onto a file, and none of them is merged into the name already there. */
    var dest = statOf(bt);
    if (dest) {
      if (st.type === 'dir' && dest.type !== 'dir') throw twoEndError('ENOTDIR', 'rename', an, bn);
      if (st.type !== 'dir' && dest.type === 'dir') throw twoEndError('EISDIR', 'rename', an, bn);
      if (st.type === 'dir' && sortedEntries(resolvePath(b)).length > 0) throw twoEndError('ENOTEMPTY', 'rename', an, bn);
    }
    /* A directory cannot be moved into a directory it carries: the tree it holds would be its own
       destination, which is the EINVAL a host answers for fs.renameSync('d', 'd/sub'). */
    if (st.type === 'dir' && bt.indexOf(at + '/') === 0) throw twoEndError('EINVAL', 'rename', an, bn);
    /* A rename takes a name out of the directory it is in and puts one into the directory it is
       moved to, and a host checks the write bit of both. */
    requireDirWrite(at, 'rename', an, bn, an);
    requireDirWrite(bt, 'rename', an, bn, bn);
    check(host.rename(at, bt), 'rename', a, an);
    /* The record follows the name: a link renamed is the same link, at the name it was moved to. */
    if (SYMLINKS[at] !== undefined) { SYMLINKS[bt] = SYMLINKS[at]; delete SYMLINKS[at]; }
    if (LINKTARGETS[at] !== undefined) { LINKTARGETS[bt] = LINKTARGETS[at]; delete LINKTARGETS[at]; }
    if (LINKS[at] !== undefined) { LINKS[bt] = LINKS[at]; delete LINKS[at]; }
    var movedSparse = sparseAt(at);
    if (movedSparse !== undefined) { sparseSet(bt, movedSparse); sparseDrop(at); }
  };

  /*
   * The third argument of a copy: COPYFILE_EXCL, 1, refuses a destination that is already there;
   * COPYFILE_FICLONE, 2, asks for a copy-on-write clone and takes a byte copy when there is none;
   * COPYFILE_FICLONE_FORCE, 4, asks for one and refuses when there is none. Host node 24.15 calls
   * the argument "mode" in the error it raises for a value it will not take, and takes only an
   * int32 in 0..7: anything else that is not an int32 is a TypeError ERR_INVALID_ARG_TYPE, while
   * an int32 out of that range -- -1, 8, 2**31 -- is a RangeError ERR_OUT_OF_RANGE, and a NaN or an
   * Infinity is the same RangeError without the bounds the message names. 1.5 is inside the range
   * and is taken as 1. The value is settled before a path is looked at, so it is refused even on a
   * source that is not there.
   */
  function copyFlags(value) {
    if (value === undefined || value === null) return 0;
    if (typeof value !== 'number') {
      throw fsArgErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'mode must be int32 or null/undefined');
    }
    var bounded = value === value && value !== Infinity && value !== -Infinity;
    if (!bounded || value < 0 || value > 7) {
      throw fsArgErr(RangeError, 'ERR_OUT_OF_RANGE', bounded
        ? 'mode is out of range: >= 0 && <= 7'
        : 'mode is out of range');
    }
    return value | 0;
  }

  fs.copyFileSync = function (from, to, flags) {
    var mode = copyFlags(flags);
    var src = toPathString(from);
    var dest = toPathString(to);
    /* A copy is a two-ended call, and host node 24.15 names both of its arguments in the error it
       raises -- path the source, dest the destination, and "copyfile 'a' -> 'b'" in the sentence --
       so a source that is not there is refused with the pair and not with the source alone. */
    var srcName = pathName(from);
    var destName = pathName(to);
    if (!statFollowingLinks(src, 'copyfile', srcName)) throw twoEndError('ENOENT', 'copyfile', srcName, destName);
    /* A copy reads one name and writes the other, so both modes are checked: a 0444 destination is
       EACCES the way a host answers it, even though the bytes of it are what the copy replaces. */
    requireAccess(src, 4, 'copyfile', srcName, destName, srcName);
    requireAccess(dest, 2, 'copyfile', srcName, destName, destName);
    /* COPYFILE_EXCL is the O_EXCL a host opens the destination with: a destination that is there is
       refused with EEXIST and its bytes are left alone, and it is refused before the clone below is
       asked for -- EXCL together with FICLONE_FORCE answers EEXIST when the destination is there and
       ENOSYS when it is not, which is the order host node 24.15 answers them in. */
    if (mode & fs.constants.COPYFILE_EXCL && statFollowingLinks(dest, 'copyfile', destName)) {
      throw twoEndError('EEXIST', 'copyfile', srcName, destName);
    }
    /* COPYFILE_FICLONE_FORCE asks for a clone of the bytes rather than a copy of them. This file
       system holds bytes of its own and has nothing to clone into, so the answer is the ENOSYS a
       host gives, raised where the clone would have been attempted: after the source is read and
       the destination opened, which is why a source that is not there is still ENOENT. */
    if (mode & fs.constants.COPYFILE_FICLONE_FORCE) {
      /* A host opens the destination before it asks for the clone and takes the name back out when
         the answer is ENOSYS, so a clone that cannot be made leaves no destination behind: a file
         that was there is gone afterwards, and one that was not is still not there. A name it can
         take back out of its directory is the only case that shows, and ENOSYS is the answer even
         where the directory refuses, so a removal that fails is not what the caller is told. */
      if (statFollowingLinks(dest, 'copyfile', destName)) {
        try { fs.unlinkSync(to); } catch (notRemoved) { }
      }
      throw twoEndError('ENOSYS', 'copyfile', srcName, destName);
    }
    /* The bytes go into what the destination names, not into the link standing there: a copy onto a
       link writes the target and leaves the link a link. */
    sparseDrop(bytesNameOf(dest));
    var copyCode = hostWriteBytes(bytesNameOf(dest), readBytesOf(src));
    if (copyCode) throw twoEndError(copyCode, 'copyfile', srcName, destName);
  };

  /*
   * cpSync is copyFileSync over a tree: recursive for a directory, force to overwrite a
   * destination that is already there (errorOnExist is its opposite, and Node refuses when both
   * are asked for), filter to skip a path, dereference to copy the bytes a symlink points at
   * rather than the link, and mode for what a copied directory is created with. A destination
   * that does not exist is created, and copying a directory without recursive is the EISDIR
   * Node reports rather than a copy of nothing.
   */
  function cpOne(src, dest, opts, seen) {
    if (typeof opts.filter === 'function' && !opts.filter(src, dest)) return;
    var st = statFollowingLinks(src, 'lstat', src);
    if (!st) throw fsError('ENOENT', 'cp', src);
    if (st.type === 'dir') {
      if (!opts.recursive) throw eisdirError('cp', src);
      if (statOf(dest)) {
        if (opts.errorOnExist) throw fsError('EEXIST', 'cp', dest);
      } else {
        check(host.mkdir(resolvePath(dest), opts.mode === undefined ? newMode(null, 0o777) : opts.mode), 'cp', dest);
      }
      var names = sortedEntries(resolvePath(src));
      for (var i = 0; i < names.length; i++) {
        cpOne(P.join(src, names[i]), P.join(dest, names[i]), opts, seen);
      }
      return;
    }
    var linked = SYMLINKS[src] !== undefined;
    if (linked && !opts.dereference) {
      if (!opts.force && statOf(dest)) throw fsError('EEXIST', 'cp', dest);
      fs.symlinkSync(LINKTARGETS[src] !== undefined ? LINKTARGETS[src] : SYMLINKS[src], dest);
      return;
    }
    if (!opts.force && statOf(dest)) throw fsError('EEXIST', 'cp', dest);
    sparseDrop(bytesNameOf(dest));
    check(hostWriteBytes(bytesNameOf(dest), readBytesOf(src), 0o644), 'cp', src);
  }

  fs.cpSync = function (src, dest, opts) {
    var options = opts === undefined || opts === null ? {} : opts;
    if (typeof options !== 'object') throw fsArgErr(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "options" argument must be of type object. Received ' + describeFsArg(options));
    if (options.force && options.errorOnExist) {
      throw fsArgErr(TypeError, 'ERR_INVALID_ARG_VALUE', 'The "options.force" and "options.errorOnExist" options are mutually exclusive');
    }
    cpOne(toPathString(src), toPathString(dest), {
      recursive: !!options.recursive,
      force: !!options.force,
      errorOnExist: !!options.errorOnExist,
      dereference: !!options.dereference,
      filter: typeof options.filter === 'function' ? options.filter : undefined,
      mode: typeof options.mode === 'number' ? options.mode : undefined
    }, {});
  };

  /*
   * access asks whether the mode bits allow what the caller asked for, which is what a host does
   * against one user's own bits: there is no other uid here to be. F_OK is a plain existence test,
   * and a mode of 0 is F_OK however it is spelled.
   */
  fs.accessSync = function (p, mode) {
    var file = toPathString(p);
    /* access asks about what the name points at, not about the link standing there. */
    var st = statFollowingLinks(file, 'access', pathName(p));
    if (!st) throw fsError('ENOENT', 'access', pathName(p));
    var want = mode === undefined || mode === null ? 0 : Number(mode);
    if (want === 0) return;
    var bits = (st.mode !== undefined ? st.mode : (st.type === 'dir' ? 0o755 : 0o644)) & 0o777;
    if (want & 4) { if (!(bits & 0o400)) throw fsError('EACCES', 'access', pathName(p)); }
    if (want & 2) { if (!(bits & 0o200)) throw fsError('EACCES', 'access', pathName(p)); }
    if (want & 1) { if (!(bits & 0o100)) throw fsError('EACCES', 'access', pathName(p)); }
  };

  /*
   * realpath resolves the links a path goes through, which is what the name asks for and what stat
   * already does one hop at a time: a component that is a link is replaced by the target it names and
   * the walk of what is left starts again from there, so a link to a directory carries the names
   * under it and a link to a link is followed to the end. A path with no link in it is the path it
   * was given, normalised, which is all toPathString has already left.
   */
  /*
   * How many links a host's own walk of a name follows before it refuses the next one: node 24.15 on
   * this machine's kernel resolves a chain of 32 plain links and answers ELOOP for 33, measured with
   * the chain in this row's own witness, which is the MAXSYMLINKS that kernel carries. A container
   * whose walk had no bound at all answered for the far end of a chain of 62.
   */
  var MAX_SYMLINKS = 32;

  function realPathOf(file) {
    var out = file;
    var seen = {};
    var linked = false;
    var loop = false;
    var hops = 0;
    for (var pass = 0; pass < MAX_SYMLINKS + 2; pass++) {
      /* A cycle of links is a walk that comes back to a path it already stood on: a host stops there
         with ELOOP rather than going round until the pass count runs out. */
      if (seen['p' + out] !== undefined) { loop = true; break; }
      seen['p' + out] = true;
      var parts = out.split('/').filter(function (s) { return s.length > 0; });
      var replaced = false;
      for (var i = 0; i < parts.length; i++) {
        var link = SYMLINKS['/' + parts.slice(0, i + 1).join('/')];
        if (link === undefined) continue;
        /*
         * A walk that is not a cycle can still be too long: a host's kernel follows MAXSYMLINKS of
         * them and refuses the next one, so a chain of plain links that never comes back on itself
         * is ELOOP from the thirty-third link on and not a file that happens to sit at the end of a
         * long walk. Counting what a walk goes through, which this did not, is what makes the two
         * the same refusal: 32 links resolve here, as they do on the host, and 33 do not.
         */
        if (hops === MAX_SYMLINKS) { loop = true; break; }
        hops++;
        var target = P.resolve(link);
        var tail = parts.slice(i + 1);
        out = tail.length > 0 ? P.resolve(target, tail.join('/')) : target;
        replaced = true;
        linked = true;
        break;
      }
      if (loop || !replaced) break;
    }
    return { path: out, linked: linked, loop: loop };
  }

  /*
   * The error a path that does not resolve carries. A host's realpathScan reaches a name with no link
   * in it through lstat, and the target a link named through the stat of that target -- which is why
   * a dangling link and a cycle are both 'stat' while a plain missing name is 'lstat'. The .native
   * entry point is uv_fs_realpath, and it names realpath in either case. A cycle is ELOOP, not the
   * ENOENT a target that simply is not there is.
   */
  function realPathError(seen, native) {
    if (seen.loop) return fsError('ELOOP', native ? 'realpath' : 'stat', '');
    return fsError('ENOENT', native ? 'realpath' : (seen.linked ? 'stat' : 'lstat'), '');
  }

  function realPathSync(p, native) {
    var file = toPathString(p);
    var resolved = realPathOf(file);
    /*
     * A cycle, and a chain longer than a host follows, are refused before the name the walk ended on
     * is looked at: it ends on a name the tree really holds -- the link's own node -- so a realpath
     * that looked first handed the loop back as a path that is simply there, where host node 24.15
     * answers ELOOP. Which of the two refusals it is, and the syscall each names, is what
     * realPathError reads off the walk.
     */
    if (!resolved.loop && statOf(resolved.path)) return resolved.path;
    var err = realPathError(resolved, native);
    /*
     * Which of the two names the error carries is which entry point raised it: the binding form hands
     * the argument to the kernel and gets it back, so it prints the name the call was made with,
     * while the JavaScript walk names each component it resolved on the way, which is the whole
     * normalised path -- host node 24.15's own realpathSync of './m3/../m3/nope' names
     * '/app/m3/nope' and its .native names './m3/../m3/nope'.
     */
    var named = native ? pathName(p) : file;
    err.path = named;
    err.message = err.code + ': ' + DESCRIPTIONS[err.code] + ', ' + err.syscall + " '" + named + "'";
    throw err;
  }

  fs.realpathSync = function (p) { return realPathSync(p, false); };
  /* Node's .native is the binding entry point behind the JavaScript wrapper: it resolves the same
     path and differs only in the syscall it names when it does not resolve. */
  fs.realpathSync.native = function (p) { return realPathSync(p, true); };

  /*
   * mkdtemp replaces the run of X's at the end of the prefix with random characters -- a template
   * whose X's are still there in the name it hands back is a prefix it never substituted -- and
   * makes the directory 0o700, because a temporary directory is private to the user who asked for
   * it. It is retried while the name is taken, the way mkdtemp(3) is.
   */
  /*
   * mkdtemp hands back the prefix with its run of X's replaced and six more characters after it --
   * the six Node appends to the prefix before it calls mkdtemp(3), which is what makes the template
   * the ENOENT of a missing parent names 'XXXXXX' longer than the prefix was. Substituting only the
   * run the caller wrote is a shorter name: 'three-XXX' comes back with three characters here and
   * with nine on a host.
   */
  var TEMP_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  var TRAILING_XS = /X+$/;
  function randomName(stem, width) {
    var out = stem;
    for (var i = 0; i < width; i++) out += TEMP_ALPHABET.charAt(Math.floor(Math.random() * TEMP_ALPHABET.length));
    return out;
  }
  fs.mkdtempSync = function (prefix) {
    var raw = String(prefix);
    var run = TRAILING_XS.exec(raw);
    var stem = run ? raw.slice(0, run.index) : raw;
    var width = (run ? run[0].length : 0) + 6;
    /* A mkdtemp whose directory is not there is the ENOENT Node reports against the template -- the
       prefix with the six X's it appends still in it -- and not against one of the names it would
       have tried. */
    if (!statFollowingLinks(P.dirname(toPathString(raw)))) {
      throw fsError('ENOENT', 'mkdtemp', raw + 'XXXXXX');
    }
    var name;
    do { name = randomName(stem, width); } while (statOf(name));
    fs.mkdirSync(name, { mode: 0o700 });
    return name;
  };

  /*
   * Descriptors. The file system behind these calls is path based, so a descriptor is a small
   * integer handle over a byte buffer: 'r' starts from the file's bytes, 'w' starts empty and
   * truncates the file at once, 'a' starts from the file's bytes with the position at the end, and
   * a descriptor opened for writing pushes its buffer through the ordinary write path when it is
   * synced and again when it is closed. create-next-app writes every file this way: openSync,
   * writeSync, fsyncSync, closeSync, then chmodSync and chownSync on the temporary file.
   */
  var VALID_FLAGS = ['r', 'r+', 'rs', 'sr', 'rs+', 'sr+', 'w', 'wx', 'w+', 'wx+', 'xw', 'xw+', 'a', 'ax', 'a+', 'ax+', 'xa', 'xa+'];

  function badFlagError(flags) {
    var err = new TypeError("The argument 'flags' is invalid. Received '" + String(flags) + "'");
    err.code = 'ERR_INVALID_ARG_VALUE';
    return err;
  }

  function badFdError(syscall) {
    var err = new Error('EBADF: bad file descriptor, ' + syscall);
    err.errno = -9;
    err.code = 'EBADF';
    err.syscall = syscall;
    return err;
  }

  // Node accepts r, w and a with + (read and write), x (exclusive) and s (sync) modifiers: the
  // first r/w/a letter decides the mode, so 'wx' writes and 'ax+' appends and reads.
  function flagLetter(flags) {
    var f = String(flags);
    return f.charAt(0) === 'r' || f.charAt(0) === 'w' || f.charAt(0) === 'a' ? f.charAt(0) : f.charAt(1);
  }

  /*
   * A number is a set of flags and not the name of one, and Node hands it to open(2) as it stands:
   * fs.openSync(dir, fs.constants.O_DIRECTORY) and fs.openSync(link, fs.constants.O_NOFOLLOW) are
   * both ordinary opens on host node 24.15, and were REFUSED here with "The argument 'flags' is
   * invalid. Received '1048576'" -- the error a string that is not in the table above gets -- because
   * every flag that was not a string was turned into one and looked up in that table.
   *
   * The two low bits are the access mode -- 0 reads, 1 writes, 2 does both, and 3 is not a mode a
   * host will take, which is the EINVAL it answers -- and the rest are the options a program ORs
   * into it: O_CREAT makes a name that is not there, O_EXCL refuses one that already is, O_TRUNC
   * empties it, O_APPEND writes at its end, O_DIRECTORY asks for a directory and nothing else, and
   * O_NOFOLLOW refuses a last part that is a link. A bit no flag stands for is the EINVAL of an
   * open(2) that will not take it either, which is what 3, 999999 and -1 all are. These are the
   * numbers this platform's fs.constants carries -- O_APPEND 8, O_CREAT 512, O_TRUNC 1024,
   * O_EXCL 2048, O_NOFOLLOW 256, O_DIRECTORY 1048576 -- and the table above is their names.
   *
   * Neither O_WRONLY nor O_CREAT alone is the 'w' of the string table: 'w' both makes a name and
   * empties it, and a host's O_WRONLY does neither, so what each of the two asks for is read out of
   * the number separately rather than by mapping the number onto a string.
   */
  var O_APPEND = 8;
  var O_CREAT = 512;
  var O_TRUNC = 1024;
  var O_EXCL = 2048;
  var O_NOFOLLOW = 256;
  var O_DIRECTORY = 1048576;
  var O_SYMLINK = 2097152;
  var O_KNOWN_BITS = 3 | 4 | O_APPEND | 16 | 32 | 64 | 128 | O_NOFOLLOW | O_CREAT | O_TRUNC | O_EXCL | 131072 | O_DIRECTORY | O_SYMLINK | 4194304;

  function parseFlags(flags, name) {
    var f = flags === undefined || flags === null ? 'r' : flags;
    if (typeof f !== 'number') {
      var s = String(f);
      if (VALID_FLAGS.indexOf(s) < 0) throw badFlagError(flags);
      var letter = flagLetter(s);
      return {
        text: s,
        letter: letter,
        plus: s.indexOf('+') >= 0,
        creates: letter === 'w' || letter === 'a',
        truncates: letter === 'w',
        appends: letter === 'a',
        exclusive: s.indexOf('x') >= 0,
        directory: false,
        nofollow: false,
        writes: letter !== 'r',
        symlink: false
      };
    }
    /* A fraction is not a set of flags at all, and Node says so in its own words before it asks the
       kernel anything: "The value of "flags" is out of range. It must be an integer. Received 1.5". */
    if (f !== f || f === Infinity || f === -Infinity || f !== Math.floor(f)) {
      throw fsArgErr(RangeError, 'ERR_OUT_OF_RANGE', 'The value of "flags" is out of range. It must be an integer. Received ' + f);
    }
    if ((f & 3) === 3 || (f & ~O_KNOWN_BITS) !== 0) throw fsError('EINVAL', 'open', name);
    var access = f & 3;
    return {
      text: String(f),
      letter: access === 0 ? 'r' : access === 1 ? 'w' : 'r+',
      plus: access === 2,
      creates: (f & O_CREAT) !== 0,
      truncates: (f & O_TRUNC) !== 0,
      appends: (f & O_APPEND) !== 0,
      exclusive: (f & O_EXCL) !== 0,
      directory: (f & O_DIRECTORY) !== 0,
      nofollow: (f & O_NOFOLLOW) !== 0,
      /* O_WRONLY and O_RDWR are the two access modes that write; O_RDONLY is the one that does not.
         O_SYMLINK names the link itself rather than the name behind it. */
      writes: (f & 3) !== 0,
      symlink: (f & O_SYMLINK) !== 0
    };
  }

  var DESCRIPTORS = {};

  /*
   * The three descriptors every process starts with, and why they are in the table at all: the
   * table held only the descriptors this file system had opened by name, and no name is ever opened
   * for fd 0, 1 or 2, so a program whose synchronous-output idiom is fs.writeSync(1, text) was
   * answered EBADF -- bad file descriptor -- where a host writes the text to its standard output.
   * A host's own three are what the process was started with, which is a pipe here: a write to 1 or
   * 2 goes out through the same sink process.stdout and process.stderr write to, and a read of 0
   * asks a pipe nobody has filled, which is end of input and not an error. None of them names a
   * file, so every call below that would resolve rec.path skips a stdio descriptor instead.
   *
   * A pipe is what libuv hands a child for its stdio, and the mode fstatSync reads off one carries
   * S_IFSOCK in it because libuv backs that pipe with a socketpair: measured against host node
   * 24.15, fstatSync(1) and fstatSync(2) read 49590 (0o140666) and fstatSync(0) 49298 (0o140222).
   */
  var STDIO_MODES = [49298, 49590, 49590];
  /* A stdio descriptor is born with the process, so the four dates its stat reports are one stamp
     read now rather than four that move under a program that stats it twice. */
  var STDIO_BORN = Date.now();

  function stdioDescriptor(fd) {
    return {
      path: null,
      stdio: fd,
      flags: fd === 0 ? 'r' : 'w',
      device: false,
      bytes: new Uint8Array(0),
      position: 0,
      writable: fd !== 0,
      readable: fd === 0,
      isDir: false,
      dirty: false
    };
  }

  for (var stdioAt = 0; stdioAt <= 2; stdioAt++) DESCRIPTORS[stdioAt] = stdioDescriptor(stdioAt);

  /* The sink a write to fd 1 or fd 2 reaches, which is the one process.stdout and process.stderr
     write to: the two are the same channel, and a byte written through either comes out in order. */
  function stdioWrite(fd, bytes) {
    var text = Buf.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
    if (fd === 1) host.stdout(text); else host.stderr(text);
  }

  /*
   * Node hands back the lowest descriptor that is free: a close puts its number back in the pool and
   * the next open takes it again, so a program that opens and closes in a loop stays at one number
   * instead of walking up without bound. A monotonic counter handed out a new number every time and
   * never gave one back.
   */
  function allocateDescriptor() {
    var fd = 3;
    // The pty fds the node-pty shim hands out start at 1000; never hand a file one of those.
    while (DESCRIPTORS[fd] !== undefined || (globalThis.__owcPtyFds && globalThis.__owcPtyFds[fd] !== undefined)) fd++;
    return fd;
  }

  function descriptorOf(fd, syscall) {
    var rec = typeof fd === 'number' ? DESCRIPTORS[fd] : undefined;
    if (rec === undefined) throw badFdError(syscall);
    return rec;
  }

  function writeBytes(data, encoding) {
    if (typeof data === 'string') return encodeString(data, encoding || 'utf8');
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    throw new TypeError('The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView');
  }

  function flushDescriptor(rec, syscall) {
    if (!rec.dirty) return;
    if (rec.sparse) {
      /* Parts that cover the file whole leave no hole in it, so its bytes are the file's and the
         file system takes them; a file that still has a hole is kept as its parts, and the name the
         file system holds stays as the open left it. */
      if (partsAreWhole(rec.parts, rec.size)) {
        var whole = rec.parts.length === 1 ? rec.parts[0].bytes : new Uint8Array(0);
        sparseDrop(rec.path);
        check(hostWriteBytes(rec.path, whole), syscall, rec.path);
      } else {
        sparseSet(rec.path, { size: rec.size, parts: rec.parts });
      }
    } else {
      check(hostWriteBytes(rec.path, rec.bytes), syscall, rec.path);
    }
    rec.dirty = false;
  }

  fs.openSync = function (p, flags, mode) {
    var name = pathName(p);
    var f = parseFlags(flags, name);
    var given = toPathString(p);
    /* An open of a link opens the file the link names, as a host's open(2) does: the descriptor
       that comes back is one on the target, so a write through it reaches the target and the bytes
       it was opened with are the target's. Every part of the path is resolved, so a name under a
       link to a directory opens the file the directory holds. Errors still name the path the caller
       handed over: given is that name, and file is what it resolves to. */
    var file = resolvePath(given, 'open', name);
    /* O_NOFOLLOW is a refusal to open a link: the last part of the name is one, so the open stops
       there with the ELOOP a host's open(2) raises, and the name it prints is the one the caller
       wrote. A name whose last part is not a link is opened as it is, which is why O_NOFOLLOW is no
       refusal of a plain file or of a directory. */
    if (f.nofollow && SYMLINKS[given] !== undefined) throw fsError('ELOOP', 'open', name);
    var st = statOf(file);
    var isDir = !!(st && st.type === 'dir');
    /* O_SYMLINK opens the link itself and not the name it points at: what the descriptor holds is the
       link's own bytes -- the target written inside it, one byte a character -- so a link opened this
       way is as long as the name in it, where the same link opened any other way is as long as the
       file behind it. A host's open(2) does the same, and its fstat answers the link's own size. */
    var linkTarget = f.symlink && SYMLINKS[given] !== undefined
      ? (LINKTARGETS[given] !== undefined ? LINKTARGETS[given] : SYMLINKS[given])
      : undefined;
    /* O_DIRECTORY asks for a directory and for nothing else: a name that is there and is not one is
       the ENOTDIR a host answers, and a name that is not there at all is still the ENOENT below. */
    if (f.directory && st && !isDir && linkTarget === undefined) throw fsError('ENOTDIR', 'open', name);
    /* A directory takes an open that reads it and refuses every one that would change it: O_WRONLY
       and O_RDWR ask to write it and O_TRUNC asks to empty it, and a host answers EISDIR to all
       three rather than hand back a descriptor it will not let be written through. */
    if (isDir && (f.writes || f.truncates)) throw fsError('EISDIR', 'open', name);
    /* What the flags ask for is what the mode is checked against, at the open: 'r' needs the read
       bit, 'w' and 'a' the write bit, and a '+' both. A name that is not there yet is checked
       against the directory it would be made in. */
    requireAccess(file, (f.letter === 'r' || f.plus ? 4 : 0) | (f.letter === 'r' && !f.plus ? 0 : 2), 'open', undefined, undefined, name);
    /* An 'x' in the flags is O_EXCL: the open is the creation of the name and fails when the name is
       already there, which is how a lock file and a cache write both ask for one writer. */
    if (f.creates && f.exclusive && st) throw fsError('EEXIST', 'open', name);
    if (f.creates) {
      /* A mode belongs to the creation and to nothing else: the name a 'w' truncates keeps the bits
         it already has, the way a host's open(2) applies O_CREAT's mode only when it makes the name.
         The default is the one a host leaves -- 0o666 for a file, masked with the umask. */
      if (!st) check(host.writeBase64(file, encodeBase64(new Uint8Array(0)), newMode(mode, 0o666)), 'open', file, name);
      else if (f.truncates) check(host.writeBase64(file, encodeBase64(new Uint8Array(0))), 'open', file, name);
    } else if (!st) {
      throw fsError('ENOENT', 'open', name);
    }
    /* O_TRUNC empties the name whatever else the number carried: the bit is a request of its own and
       a host honours it on a name that is already there as it does on one O_CREAT has just made. */
    if (f.truncates && !f.creates && st && !isDir && linkTarget === undefined) {
      check(host.writeBase64(file, encodeBase64(new Uint8Array(0))), 'open', file, name);
    }
    /* A truncate empties the name, and whatever hole it had goes with the bytes it emptied. */
    if (f.truncates) sparseDrop(file);
    /* A file held as parts is not read whole to open it: the parts are the content, and reading a
       hole of a gigabyte back in to hold it as bytes is the thing the parts are here to avoid. */
    var held = linkTarget === undefined && !f.truncates && st && !isDir ? sparseAt(file) : undefined;
    var bytes = linkTarget !== undefined ? writeBytes(linkTarget)
      : f.truncates || !st || isDir ? new Uint8Array(0)
      : held !== undefined ? new Uint8Array(0) : readBytesOf(file);
    /* A descriptor opened for reading is not one opened for writing, whatever else its number
       carried: O_WRONLY writes though it named no O_CREAT, and O_RDONLY does not write though it
       named every other bit there is. */
    var writable = f.letter !== 'r';
    var fd = allocateDescriptor();
    DESCRIPTORS[fd] = {
      path: file,
      flags: f.text,
      device: !isDir && !!st && isCharacterDevice(st),
      bytes: bytes,
      /* An append starts at the end of what is already there, and only when the open was for
         writing: O_APPEND on a descriptor opened for reading leaves a read at the beginning, which
         is where host node 24.15 leaves it. */
      position: f.appends && writable ? (held !== undefined ? held.size : bytes.length) : 0,
      writable: writable,
      readable: f.letter === 'r' || f.plus,
      isDir: isDir,
      dirty: writable
    };
    if (held !== undefined) {
      DESCRIPTORS[fd].sparse = true;
      DESCRIPTORS[fd].parts = held.parts;
      DESCRIPTORS[fd].size = held.size;
    }
    return fd;
  };

  fs.writeSync = function (fd, data, position, encoding) {
    var rec = descriptorOf(fd, 'write');
    if (!rec.writable) throw badFdError('write');
    var bytes;
    var at;
    var explicit;
    if (typeof data === 'string') {
      bytes = writeBytes(data, typeof encoding === 'string' ? encoding : typeof position === 'string' ? position : 'utf8');
      at = typeof position === 'number' ? position : rec.position;
      explicit = typeof position === 'number';
    } else {
      // writeSync(fd, buffer[, offset[, length[, position]]])
      var view = writeBytes(data);
      var offset = typeof position === 'number' ? position : 0;
      var length = typeof encoding === 'number' ? encoding : view.length - offset;
      bytes = view.subarray(offset, offset + length);
      at = typeof arguments[4] === 'number' ? arguments[4] : rec.position;
      explicit = typeof arguments[4] === 'number';
    }
    if (bytes.length === 0) return 0;
    /* A stdio descriptor is the channel and not a buffer over one: the bytes go out as they are
       written, at no position and with nothing kept behind them, which is what a host's write(2) to
       a pipe does with them. */
    if (rec.stdio !== undefined) {
      stdioWrite(rec.stdio, bytes);
      return bytes.length;
    }
    /* A write past the end leaves the bytes in between unwritten. A gap the size of the cut or
       smaller is filled with zero bytes, the way a host fills it; one past it is left a hole, and
       the file becomes the parts it was written as rather than a buffer the size of its end. */
    if (rec.sparse || at - (rec.sparse ? rec.size : rec.bytes.length) > HOLE_CUT) {
      if (!rec.sparse) {
        rec.sparse = true;
        rec.parts = rec.bytes.length > 0 ? [{ at: 0, bytes: rec.bytes }] : [];
        rec.size = rec.bytes.length;
        rec.bytes = new Uint8Array(0);
      }
      rec.parts = partsWrite(rec.parts, at, bytes);
      var end = partsEnd(rec.parts);
      if (end > rec.size) rec.size = end;
      if (at + bytes.length > rec.size) rec.size = at + bytes.length;
    } else {
      if (at + bytes.length > rec.bytes.length) {
        var grown = new Uint8Array(at + bytes.length);
        grown.set(rec.bytes, 0);
        rec.bytes = grown;
      }
      rec.bytes.set(bytes, at);
    }
    if (!explicit) rec.position = at + bytes.length;
    rec.dirty = true;
    return bytes.length;
  };

  fs.readSync = function (fd, buffer, offset, length, position) {
    var rec = descriptorOf(fd, 'read');
    if (!rec.readable) throw badFdError('read');
    if (rec.isDir) throw noPathError('EISDIR', 'read');
    var opts = offset && typeof offset === 'object' ? offset : null;
    var off = opts ? opts.offset || 0 : typeof offset === 'number' ? offset : 0;
    var len = opts ? (opts.length === undefined ? buffer.length - off : opts.length)
      : (typeof length === 'number' ? length : buffer.length - off);
    var at = opts ? (typeof opts.position === 'number' ? opts.position : rec.position)
      : (typeof position === 'number' ? position : rec.position);
    /*
     * A read of the descriptor 0 takes what the process's standard input carries: it is the read end
     * of the pipe the process was started with, and the same pipe process.stdin reads, so what has
     * been written to it and not taken yet is what a read gets. A read that finds nothing there
     * reports end of input -- 0 bytes, as a host's read of a pipe does -- rather than the EBADF an
     * unopened number would give. The pipe has no position to seek to, so a read that asks for one
     * is ESPIPE, which is what host node 24.15 answers; fd 1 and fd 2 are the write ends and were
     * never readable, so a read of either is the EBADF above.
     */
    if (rec.stdio === 0) {
      if (explicitRead(offset, length, position)) throw noPathError('ESPIPE', 'read');
      var room = Math.max(0, (buffer.length || 0) - off);
      var chunk = stdinTakeBytes(Math.min(len, room));
      var sink = ArrayBuffer.isView(buffer) ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) : buffer;
      for (var s = 0; s < chunk.length; s++) sink[off + s] = chunk[s];
      return chunk.length;
    }
    /* A device has no bytes of its own, so the chunk openSync read of it -- 4096 of them -- was
       all a descriptor ever had: a second readSync past it reported end of file, and a guest that
       looped drawing entropy from /dev/zero or /dev/urandom got one chunk and then stopped, where
       a host never reaches an end at all. Each read asks the device for more. A device that is at
       end of file, /dev/null, hands back nothing, which is the end it really has. */
    if (rec.device) {
      var limit = Math.min(len, (buffer.length || 0) - off);
      var target2 = ArrayBuffer.isView(buffer) ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) : buffer;
      var got = 0;
      var rounds = 0;
      while (got < limit && rounds++ < 64) {
        var chunk = readBytesOf(rec.path);
        if (chunk.length === 0) break;
        var take = Math.min(chunk.length, limit - got);
        for (var j = 0; j < take; j++) target2[off + got + j] = chunk[j];
        got += take;
      }
      if (!explicitRead(offset, length, position)) rec.position = at + got;
      return got;
    }
    var available = sizeOf(rec) - at;
    if (available <= 0 || len <= 0) return 0;
    var n = Math.min(len, available, buffer.length - off);
    var target = ArrayBuffer.isView(buffer) ? new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) : buffer;
    if (n > 0) target.set(rangeOf(rec, at, n), off);
    if (!explicitRead(offset, length, position)) rec.position = at + n;
    return n;
  };

  function explicitRead(offset, length, position) {
    if (offset && typeof offset === 'object') return typeof offset.position === 'number';
    return typeof position === 'number';
  }

  fs.fsyncSync = function (fd) {
    /* A sync of a pipe is not a thing a host can do for it, and it says so: ENOTSUP here, where a
       sync of a file this file system holds is the flush of the buffer behind the descriptor. */
    var rec = descriptorOf(fd, 'fsync');
    if (rec.stdio !== undefined) throw noPathError('ENOTSUP', 'fsync');
    flushDescriptor(rec, 'fsync');
  };

  fs.closeSync = function (fd) {
    var rec = descriptorOf(fd, 'close');
    flushDescriptor(rec, 'close');
    delete DESCRIPTORS[fd];
  };

  /*
   * The rest of the descriptor family. A descriptor's size is the size of the buffer it holds, so
   * fstatSync reports the bytes written so far even before closeSync has pushed them through, and
   * ftruncateSync resizes that buffer: shorten it, or grow it the way Node grows a file, with zero
   * bytes up to the new length. Node refuses to truncate a descriptor that was not opened for
   * writing with EINVAL, and its error carries the syscall but no path.
   */
  function noPathError(code, syscall) {
    var err = new Error(code + ': ' + (DESCRIPTIONS[code] || code) + ', ' + syscall);
    /* The errno a host pairs the code with, which is the one ERRNOS keeps; -1 remains the answer for
       a code the table has none of, as it was. */
    err.errno = ERRNOS[code] !== undefined ? ERRNOS[code] : -1;
    err.code = code;
    err.syscall = syscall;
    return err;
  }

  function descriptorStats(rec) {
    /* A stdio descriptor names no path, so there is no stat of one to fall back on: what it reports
       is the pipe it is, in the one mode a host's fstat of its own stdio reads. */
    if (rec.stdio !== undefined) {
      return makeStats({ type: 'sock', size: 0, mtimeMs: STDIO_BORN, mode: STDIO_MODES[rec.stdio] });
    }
    var st = statOf(rec.path);
    /*
     * A descriptor of a device holds the one chunk a read of it yields -- 4096 bytes of zeroes or of
     * entropy -- and not its size, so the buffer's length is not what to report for it: a host's
     * fstat of an open /dev/zero says 0, and this file system's own statSync of the same path says 0
     * with it. Saying 4096 for one and 0 for the other made the pair contradict each other.
     */
    var size = isCharacterDevice(st) ? st.size : sizeOf(rec);
    return makeStats({
      type: st ? st.type : (rec.isDir ? 'dir' : 'file'),
      size: size,
      blocks: rec.sparse ? sparseBlocks(rec.parts) : undefined,
      mtimeMs: st ? st.mtimeMs : 0,
      mode: st ? st.mode : undefined
    });
  }

  fs.fstatSync = function (fd, opts) {
    return descriptorStats(descriptorOf(fd, 'fstat'));
  };

  function truncateLength(len) {
    if (len === undefined) return 0;
    if (typeof len !== 'number' || len !== Math.floor(len) || len < 0) {
      var err = new RangeError('The value of "len" is out of range. It must be an integer. Received ' + String(len));
      err.code = 'ERR_OUT_OF_RANGE';
      throw err;
    }
    return len;
  }

  function resizedBytes(bytes, size) {
    var next = new Uint8Array(size);
    var keep = Math.min(size, bytes.length);
    for (var i = 0; i < keep; i++) next[i] = bytes[i];
    return next;
  }

  /*
   * A truncate changes the file, not the copy of it a descriptor took when the descriptor was
   * opened: one left open across a truncate kept reading the bytes the truncate had removed,
   * where a host's read through the same descriptor stops at the new end of file. Every
   * descriptor of the name is resized with it -- a grow fills with zero bytes, the way ftruncate
   * does -- so the read that follows ends where the host's ends, and a descriptor that is dirty
   * pushes the shortened bytes rather than the ones it held. A device has no bytes for a truncate
   * to resize and a directory is not truncated at all, so neither is touched here. A stdio
   * descriptor is skipped for the same reason: it holds no bytes of a file's, and it has no name
   * for the comparison to be made against.
   */
  function resizeDescriptors(file, size) {
    var canonical = canonicalOf(resolvePath(file));
    var fds = Object.keys(DESCRIPTORS);
    for (var i = 0; i < fds.length; i++) {
      var rec = DESCRIPTORS[fds[i]];
      if (rec.isDir || rec.device || rec.stdio !== undefined || canonicalOf(rec.path) !== canonical) continue;
      /* A length that grows past the cut leaves a hole behind it: a truncate to a gigabyte is a
         sparse file on a host, and not a gigabyte of memory here. */
      if (rec.sparse) {
        rec.parts = partsResize(rec.parts, size);
        rec.size = size;
      } else if (size - rec.bytes.length > HOLE_CUT) {
        rec.sparse = true;
        rec.parts = rec.bytes.length > 0 ? [{ at: 0, bytes: rec.bytes }] : [];
        rec.size = size;
        rec.bytes = new Uint8Array(0);
      } else {
        rec.bytes = resizedBytes(rec.bytes, size);
      }
      if (rec.position > size) rec.position = size;
    }
  }

  fs.ftruncateSync = function (fd, len) {
    var rec = descriptorOf(fd, 'ftruncate');
    if (!rec.writable) throw noPathError('EINVAL', 'ftruncate');
    /* A host refuses to set the length of a pipe: ftruncate of one is EINVAL, and its error carries
       the syscall and no path, which is the shape noPathError makes. */
    if (rec.stdio !== undefined) throw noPathError('EINVAL', 'ftruncate');
    var size = truncateLength(len);
    resizeDescriptors(rec.path, size);
    rec.dirty = true;
  };

  /* The same truncation by name: truncateSync was the one call of the pair the file system did not
     have, so a package that shortens a file by path threw "not a function" where the host shortened
     it. It is the descriptor form over an 'r+' open, so a path that is not there fails with the
     ENOENT the open gives -- the same error, with the same path, that Node reports. */
  fs.truncateSync = function (p, len) {
    var size = truncateLength(len);
    var fd = fs.openSync(p, 'r+');
    try {
      fs.ftruncateSync(fd, size);
    } finally {
      fs.closeSync(fd);
    }
  };

  fs.fchmodSync = function (fd, mode) {
    var rec = descriptorOf(fd, 'fchmod');
    if (!statOf(rec.path)) throw fsError('ENOENT', 'fchmod', rec.path);
  };

  fs.fdatasyncSync = function (fd) {
    var rec = descriptorOf(fd, 'fdatasync');
    if (rec.stdio !== undefined) throw noPathError('ENOTSUP', 'fdatasync');
    flushDescriptor(rec, 'fdatasync');
  };

  // Node takes a Date, a number of seconds or a numeric string; anything it cannot read is now.
  function timeToMs(value) {
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'number') return Math.floor(value * 1000);
    var n = Number(value);
    if (value === undefined || value === null || (typeof n === 'number' && isNaN(n))) return Date.now();
    return Math.floor(n * 1000);
  }

  fs.utimesSync = function (p, atime, mtime) {
    var file = toPathString(p);
    /* Like a chmod, a utimes is of what the name points at: the times go on the target, and the
       link keeps the ones it was made with until a lutimes moves them. */
    var at = resolvePath(file, 'utime', pathName(p));
    if (!statOf(at)) throw fsError('ENOENT', 'utime', pathName(p));
    MTIMES[at] = timeToMs(mtime);
  };

  // One read across several buffers: the descriptor's position runs on through all of them, and
  // the count is the total, exactly as Node reports it.
  fs.readvSync = function (fd, buffers, position) {
    var rec = descriptorOf(fd, 'read');
    if (!rec.readable) throw badFdError('read');
    if (rec.isDir) throw noPathError('EISDIR', 'read');
    var at = typeof position === 'number' ? position : rec.position;
    var total = 0;
    for (var i = 0; i < buffers.length; i++) {
      var buf = buffers[i];
      var target = ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : buf;
      var available = sizeOf(rec) - (at + total);
      if (available <= 0) break;
      var n = Math.min(target.length, available);
      if (n > 0) target.set(rangeOf(rec, at + total, n), 0);
      total += n;
    }
    if (typeof position !== 'number') rec.position = at + total;
    return total;
  };

  /*
   * writev, the other half of the pair: several buffers written in order to one descriptor, from
   * its position or from the one it was given, and the count is the total written, as in Node.
   */
  fs.writevSync = function (fd, buffers, position) {
    var rec = descriptorOf(fd, 'write');
    if (!rec.writable) throw badFdError('write');
    if (rec.isDir) throw fsError('EISDIR', 'write', rec.path);
    var at = typeof position === 'number' ? position : rec.position;
    var total = 0;
    for (var i = 0; i < buffers.length; i++) {
      var buf = buffers[i];
      if (buf.length === 0) continue;
      total += fs.writeSync(fd, buf, 0, buf.length, at + total);
    }
    if (typeof position !== 'number') rec.position = at + total;
    return total;
  };

  // A mode is kept per path, with the type bits Node puts above it: statSync is what makes the
  // change observable, and a chmod no later stat reports is a no-op that reports success.
  /*
   * A device's kind is the format its mode carries -- S_IFCHR, the bits that make /dev/zero a
   * character device and not a file -- so the mode written here used to overwrite those bits with
   * S_IFREG and leave /dev/zero a regular file that answered isFile() true, where a host refuses the
   * chmod of a node in /dev with EPERM and leaves the device alone. Refusing is what a host does,
   * and it is what keeps the type: no caller reaches the mode it would have overwritten.
   */
  function setModeOf(file, mode, syscall, name) {
    var st = statOf(file);
    if (!st) return null;
    if (isCharacterDevice(st)) throw fsError('EPERM', syscall, nameOrPath(name, file));
    var bits = typeof mode === 'string' ? parseInt(mode, 8) : Number(mode);
    if (!isFinite(bits)) bits = 0;
    MODES[file] = (st.type === 'dir' ? 16384 : 32768) | (bits & 4095);
    forgetTraversed();
    return st;
  }

  fs.chmodSync = function (p, mode) {
    var file = toPathString(p);
    /* A chmod acts on what the name points at, so the mode is recorded against the target: a chmod
       of a link moves the target's bits and leaves the link's own alone, the way a host's does.
       The error still names the path the caller handed over. */
    if (!setModeOf(resolvePath(file, 'chmod', pathName(p)), mode, 'chmod', pathName(p))) throw fsError('ENOENT', 'chmod', pathName(p));
  };

  fs.fchmodSync = function (fd, mode) {
    var rec = descriptorOf(fd, 'fchmod');
    /* The mode of a pipe is not one a caller sets, and a host's fchmod of one is EINVAL. */
    if (rec.stdio !== undefined) throw noPathError('EINVAL', 'fchmod');
    if (!setModeOf(rec.path, mode, 'fchmod')) throw fsError('ENOENT', 'fchmod', rec.path);
  };

  fs.chownSync = function (p, uid, gid) {
    var file = toPathString(p);
    if (!statFollowingLinks(file)) throw fsError('ENOENT', 'chown', pathName(p));
  };

  /* The five calls Node has beside utimes, chown and chmod for the two targets those do not reach:
     a link instead of what it points at, and a descriptor instead of a path. This file system keeps
     no owner of its own, so a chown is the existence check Node makes, and a mode there is no host
     to write through to is kept as chmodSync keeps it. The sweep below gives each its callback and
     promise form, as it does for every other name here that ends in Sync. */
  fs.lutimesSync = function (p, atime, mtime) {
    var file = toPathString(p);
    if (!statOf(file)) throw fsError('ENOENT', 'lutime', pathName(p));
    MTIMES[file] = timeToMs(mtime);
  };

  fs.futimesSync = function (fd, atime, mtime) {
    var rec = descriptorOf(fd, 'futime');
    /* The times of a pipe are not a caller's to set either, and a host's futimens of one is EINVAL. */
    if (rec.stdio !== undefined) throw noPathError('EINVAL', 'futime');
    if (!statOf(rec.path)) throw fsError('ENOENT', 'futime', rec.path);
    MTIMES[rec.path] = timeToMs(mtime);
  };

  fs.fchownSync = function (fd, uid, gid) {
    var rec = descriptorOf(fd, 'fchown');
    /* A pipe has an owner and a mode a caller cannot change; a host's fchown of one is EINVAL. */
    if (rec.stdio !== undefined) throw noPathError('EINVAL', 'fchown');
    if (!statOf(rec.path)) throw fsError('ENOENT', 'fchown', rec.path);
  };

  fs.lchownSync = function (p, uid, gid) {
    var file = toPathString(p);
    if (!statOf(file)) throw fsError('ENOENT', 'lchown', pathName(p));
  };

  fs.lchmodSync = function (p, mode) {
    var file = toPathString(p);
    if (!setModeOf(file, mode, 'lchmod', pathName(p))) throw fsError('ENOENT', 'open', pathName(p));
  };

  /* read streams read the file once and push it in highWaterMark-sized chunks; write streams append each chunk */

  /* Node exports the classes createReadStream and createWriteStream answer with, and the two names
     they carried before, so a stream is an instance of all four. The prototype waits for the first
     stream, because the stream built-in is not loaded when this module is. */
  /* The classes are real constructors, as Node's are: a subclass the way graceful-fs writes one --
     fs.WriteStream.apply(this, arguments) on an object made from a prototype of its own, which
     webpack's file cache goes through -- initializes the object it is handed. Their prototype is
     the object fs.WriteStream.prototype already names, linked to the stream class in place the
     first time a stream is made (the stream built-in is not loaded when this module is), so a
     prototype taken from it earlier reaches the stream class too. */
  function linkStreamProto(Ctor, Base) {
    if (Object.getPrototypeOf(Ctor.prototype) !== Base.prototype) Object.setPrototypeOf(Ctor.prototype, Base.prototype);
  }

  fs.ReadStream = ReadStream;
  fs.FileReadStream = ReadStream;
  fs.WriteStream = WriteStream;
  fs.FileWriteStream = WriteStream;

  function ReadStream(p, opts) {
    if (!(this instanceof ReadStream)) return new ReadStream(p, opts);
    var Readable = requireBuiltin('stream').Readable;
    linkStreamProto(ReadStream, Readable);
    var Buf = requireBuiltin('buffer').Buffer;
    var options = typeof opts === 'string' ? { encoding: opts } : (opts || {});
    /*
     * A descriptor in the options is what makes this a stream over a number the caller already has:
     * createReadStream(null, { fd: 0 }) is the stream a host hands back for the process's own
     * standard input, so there is no name to open and every chunk comes out of a read of that number.
     * Answering it with a stream over a file called 'null' -- which is what a path built out of the
     * null name is -- opened that name and failed ENOENT instead of reading the input.
     */
    var onFd = typeof options.fd === 'number' ? options.fd : null;
    var file = toPathString(p);
    /* The stream's own path is the name the call was made with, as it is on the host, and so is the
       name in the ENOENT a stream over a name that is not there destroys itself with. */
    var given = pathName(p);
    if (onFd !== null) return descriptorReadStream(this, onFd, options);
    var chunkSize = options.highWaterMark || 65536;
    /* Node validates the range when the stream is constructed, so a bad start or end throws before
       a chunk is ever read. */
    var rangeStart = 0;
    var rangeEnd = Infinity;
    if (options.start !== undefined) {
      rangeStart = checkRange(options.start, 'start');
      if (options.end !== undefined && options.end !== Infinity) {
        rangeEnd = checkRange(options.end, 'end');
        if (rangeStart > rangeEnd) {
          throw owcRange('start', '<= "end" (here: ' + rangeEnd + ')', rangeStart);
        }
      }
    } else if (options.end !== undefined && options.end !== Infinity) {
      rangeEnd = checkRange(options.end, 'end');
    }
    var bytes = null;
    var offset = 0;
    var wantsRead = false;
    var stream = this;
    Readable.call(stream, {
      highWaterMark: chunkSize,
      read: function () {
        /* Node's own stream answers no read before its open has run -- the open is a request of its
           own and the read is a second one -- so a chunk reaches nobody in the turn the stream was
           made in, and an immediate armed before the stream still runs first ('ideI' on host node
           24.15, where reading in that turn measured 'deiI'). */
        if (bytes === null) {
          wantsRead = true;
          return;
        }
        if (offset >= bytes.length) {
          stream.push(null);
          return;
        }
        var end = Math.min(offset + chunkSize, bytes.length);
        var chunk = Buf.from(bytes.subarray(offset, end));
        offset = end;
        stream.bytesRead += chunk.length;
        stream.push(chunk);
      }
    });
    stream.path = given;
    // Node reports 0 before the first read and the byte count of the range afterwards.
    stream.bytesRead = 0;
    if (options.encoding) stream.setEncoding(options.encoding);
    // like Node, the file is opened when the stream is created: a missing file is an 'error' even with no reader
    settleRequest(function () {
      if (!statFollowingLinks(file)) {
        stream.destroy(fsError('ENOENT', 'open', given));
        return;
      }
      try {
        bytes = readBytesOf(file);
        if (rangeStart > 0 || rangeEnd !== Infinity) bytes = bytes.subarray(rangeStart, Math.min(rangeEnd + 1, bytes.length));
      } catch (err) {
        stream.destroy(err);
        return;
      }
      stream.emit('open', 3);
      stream.emit('ready');
      /*
       * The read, which is a request of its own and not part of the open: the first chunk reaches the
       * reader in the poll phase of the turn after the one the stream was made in, so an immediate
       * armed with the stream runs before any of it ('ideI' on host node 24.15).
       */
      settleRequest(function () {
        if (!wantsRead) return;
        wantsRead = false;
        /* the read that was turned away is still owed, and it is owed outside the turn that asked:
           the cycle it opened is over, so the state that closed it is reset before the read that
           answers it, which is the only way a stream that has stalled waiting reaches its end. */
        if (stream._readableState) stream._readableState.reading = false;
        stream.read(0);
      }, false);
    }, false);
    return stream;
  }

  fs.createReadStream = function (p, opts) {
    return new ReadStream(p, opts);
  };

  /*
   * A stream over a descriptor the caller already holds: the one a host hands back for
   * createReadStream(null, { fd: 0 }). Nothing is opened -- the number is already open -- so there
   * is no 'open' event and no name on the stream, and each chunk is one read of the number, which
   * on fd 0 is the process's standard input. A read that answers 0 is the end of it, as it is on a
   * pipe a host's stream is reading.
   */
  function descriptorReadStream(stream, fd, options) {
    var Readable = requireBuiltin('stream').Readable;
    var Buf = requireBuiltin('buffer').Buffer;
    var chunkSize = options.highWaterMark || 65536;
    Readable.call(stream, {
      highWaterMark: chunkSize,
      read: function () {
        var buf = Buf.alloc(chunkSize);
        var n;
        try {
          n = fs.readSync(fd, buf, 0, chunkSize);
        } catch (err) {
          stream.destroy(err);
          return;
        }
        if (n <= 0) {
          stream.push(null);
          return;
        }
        stream.bytesRead += n;
        stream.push(Buf.from(buf.subarray(0, n)));
      }
    });
    stream.fd = fd;
    stream.path = undefined;
    // like Node, the byte count starts at 0 and holds what the stream has read out of the number
    stream.bytesRead = 0;
    if (options.encoding) stream.setEncoding(options.encoding);
    /* autoClose is on unless a caller turns it off, so a stream that reaches its end closes the
       number behind it, as a host's does: a later read through that number is EBADF. */
    if (options.autoClose !== false) {
      stream.on('end', function () {
        try { fs.closeSync(fd); } catch (err) { stream.destroy(err); }
      });
    }
    return stream;
  }

  function WriteStream(p, opts) {
    if (!(this instanceof WriteStream)) return new WriteStream(p, opts);
    var Writable = requireBuiltin('stream').Writable;
    linkStreamProto(WriteStream, Writable);
    var options = typeof opts === 'string' ? { encoding: opts } : (opts || {});
    var file = toPathString(p);
    var flags = options.flags || 'w';
    /* A descriptor in the options is what makes this a stream over a number the caller already has:
       createWriteStream(null, { fd: 1 }) is the stream a host hands back for the process's own
       standard output, so there is no name to open or to truncate and every chunk goes through
       fs.writeSync on that number. Answering it with a stream over a file called 'null' -- which is
       what a path built out of the null name is -- wrote the chunk into the file system instead. */
    var onFd = typeof options.fd === 'number' ? options.fd : null;
    var opened = false;
    var waiting = [];
    function writeChunk(chunk, encoding, callback) {
      try {
        if (onFd !== null) {
          stream.bytesWritten += fs.writeSync(onFd, chunk);
        } else {
          fs.appendFileSync(file, chunk);
          stream.bytesWritten += chunk.length;
        }
        callback();
      } catch (err) {
        callback(err);
      }
    }
    var stream = this;
    Writable.call(stream, {
      write: function (chunk, encoding, callback) {
        /* A write is answered the way the file's own requests are: after the open, which is a
           request of its own, so 'close' follows an immediate armed with the stream instead of
           preceding it ('iCI' on host node 24.15, where writing in that turn measured 'CiI'). */
        if (!opened) {
          waiting.push([chunk, encoding, callback]);
          return;
        }
        writeChunk(chunk, encoding, callback);
      }
    });
    stream.path = onFd !== null ? undefined : file;
    stream.bytesWritten = 0;
    /* autoClose is on unless a caller turns it off, so ending a stream over a descriptor closes the
       number behind it, as a host's does: a later write through that number is EBADF. */
    if (onFd !== null && options.autoClose !== false) {
      stream.on('finish', function () {
        try { fs.closeSync(onFd); } catch (err) { stream.destroy(err); }
      });
    }
    /* Like Node, the file is opened when the stream is created and not on the first write: a name the
       mode forbids is an 'error' then, so a caller waiting on 'error' or 'open' is answered instead
       of left waiting on a stream that never opens. A stream over a descriptor has nothing to open,
       because the caller opened it, but the events a caller waits on are still 'open' and 'ready'. */
    settleRequest(function () {
      try {
        if (onFd === null) {
          if (flags.charAt(0) === 'w') fs.writeFileSync(file, '');
          else requireAccess(file, 2, 'open');
        }
      } catch (err) {
        stream.destroy(err);
        return;
      }
      opened = true;
      stream.emit('open', onFd === null ? 3 : onFd);
      stream.emit('ready');
      /* the writes the open was waited for: answered in the turn after it, as the file's own
         requests are, so a caller's 'close' follows the immediate armed with the stream */
      settleRequest(function () {
        var queued = waiting;
        waiting = [];
        for (var i = 0; i < queued.length; i++) writeChunk(queued[i][0], queued[i][1], queued[i][2]);
      }, false);
    }, false);
    return stream;
  }

  /* Node's fs.WriteStream has close([callback]) beside end(): Next.js pipes its WASM SWC
     tarball into a createWriteStream and calls close(cb) when the pipe finishes. Writable has
     only end(), so without this the fallback download dies with 'TypeError: not a function'.
     It is on the prototype, as in Node, so a subclass can override it and call super.close(). */
  WriteStream.prototype.close = function close(callback) {
    var cb = typeof callback === 'function' ? callback : undefined;
    var state = this._writableState;
    if (state && (state.finished || state.destroyed)) {
      if (cb) process.nextTick(cb);
      return;
    }
    this.end(cb);
  };

  /* and fs.ReadStream's close([callback]): destroy, answering the callback once it is closed */
  ReadStream.prototype.close = function close(callback) {
    if (typeof callback === 'function') this.once('close', callback);
    this.destroy();
  };

  fs.createWriteStream = function (p, opts) {
    return new WriteStream(p, opts);
  };

  function dirClosedError() {
    var err = new Error('Directory handle was closed');
    err.code = 'ERR_DIR_CLOSED';
    return err;
  }

  function Dir(dirPath, entries) {
    this.path = dirPath;
    this._entries = entries;
    this._index = 0;
    this._closed = false;
  }

  Dir.prototype.readSync = function () {
    if (this._closed) throw dirClosedError();
    if (this._index >= this._entries.length) return null;
    return this._entries[this._index++];
  };

  Dir.prototype.read = function (callback) {
    var result = null;
    var error = null;
    try {
      result = this.readSync();
    } catch (err) {
      error = err;
    }
    if (typeof callback === 'function') {
      queueMicrotask(function () {
        if (error) callback(error);
        else callback(null, result);
      });
      return undefined;
    }
    return new Promise(function (resolve, reject) {
      if (error) reject(error);
      else resolve(result);
    });
  };

  Dir.prototype.closeSync = function () {
    if (this._closed) throw dirClosedError();
    this._closed = true;
  };

  Dir.prototype.close = function (callback) {
    var error = null;
    try {
      this.closeSync();
    } catch (err) {
      error = err;
    }
    if (typeof callback === 'function') {
      queueMicrotask(function () {
        callback(error);
      });
      return undefined;
    }
    return new Promise(function (resolve, reject) {
      if (error) reject(error);
      else resolve();
    });
  };

  Dir.prototype[Symbol.asyncIterator] = function () {
    var dir = this;
    var it = {
      next: function () {
        return new Promise(function (resolve, reject) {
          try {
            var entry = dir.readSync();
            if (entry === null) {
              dir._closed = true;
              resolve({ value: undefined, done: true });
            } else {
              resolve({ value: entry, done: false });
            }
          } catch (err) {
            reject(err);
          }
        });
      },
      return: function () {
        dir._closed = true;
        return Promise.resolve({ value: undefined, done: true });
      }
    };
    it[Symbol.asyncIterator] = function () {
      return this;
    };
    return it;
  };

  fs.Dir = Dir;
  fs.Dirent = Dirent;
  fs.Stats = Stats;

  fs.opendirSync = function (p) {
    var file = toPathString(p);
    var at = resolvePath(file, 'opendir', pathName(p));
    var st = statOf(at);
    if (!st) throw fsError('ENOENT', 'opendir', pathName(p));
    if (st.type !== 'dir') throw fsError('ENOTDIR', 'opendir', pathName(p));
    var base = typeof p === 'string' ? p : file;
    var entries = sortedEntries(at).map(function (name) {
      return makeDirent(name, direntStatsOf(P.join(at, name)), base);
    });
    return new Dir(base, entries);
  };

  /*
   * Watchers. A browser has no file system events to wait on, so a watcher is a poll of what the path
   * looks like -- which is how Node's own watchFile works, and how fs.watch works on a platform with
   * no inotify to subscribe to. The poll is the guest's own setTimeout, the only clock there is.
   */
  var WATCH_INTERVAL_MS = 32;
  /* Node's own default interval for watchFile: the prime it picked so two watchers of files with the
     same size drift apart rather than poll in lockstep. */
  var WATCH_FILE_INTERVAL_MS = 5007;
  var WATCH_FILES = {};
  var EMPTY_STAT = { type: 'file', size: 0, mtimeMs: 0 };
  /* How deep a 'recursive: true' watch descends. The cap is what stops a link naming a directory
     above it from walking round forever: a host's watcher stops at the mount it meets, and this one
     stops at the depth. */
  var WATCH_RECURSE_DEPTH = 64;

  function watchIntervalOf(opts, fallback) {
    var options = typeof opts === 'object' && opts !== null ? opts : {};
    var n = options.interval;
    if (typeof n !== 'number' || !isFinite(n) || n < 1) return fallback;
    return Math.floor(n);
  }

  var WATCH_EMITTER = (function () {
    var mod = requireBuiltin('events');
    return typeof mod === 'function' ? mod : (mod && mod.EventEmitter);
  })();

  /*
   * A watcher is an EventEmitter named FSWatcher with the close, ref and unref Node's own carries --
   * which is all a package reads of one. A host does not export the class on fs, so neither does this.
   */
  function FSWatcher(target, recursive) {
    if (WATCH_EMITTER) WATCH_EMITTER.call(this);
    this._owcTarget = target;
    this._owcRecursive = !!recursive;
    this._owcTimer = null;
    this._owcClosed = false;
    this._owcAsync = null;
    this._owcLast = watchSnapshotOf(target, this._owcRecursive);
  }
  if (WATCH_EMITTER) {
    FSWatcher.prototype = Object.create(WATCH_EMITTER.prototype);
    FSWatcher.prototype.constructor = FSWatcher;
  }
  FSWatcher.prototype.start = function (interval) {
    var self = this;
    if (self._owcClosed) return;
    self._owcTimer = setTimeout(function tick() {
      if (self._owcClosed) return;
      self._owcTimer = setTimeout(tick, interval);
      var now = watchSnapshotOf(self._owcTarget, self._owcRecursive);
      if (watchSignatureOf(self._owcLast) !== watchSignatureOf(now)) watchEmitDiff(self, self._owcLast, now);
      self._owcLast = now;
    }, interval);
  };
  FSWatcher.prototype.close = function () {
    this._owcClosed = true;
    if (this._owcTimer !== null && typeof clearTimeout === 'function') clearTimeout(this._owcTimer);
    this._owcTimer = null;
    /* The handle stands while the watcher stands and goes when it goes, as a host's does. */
    if (this._owcAsync !== null) {
      this._owcAsync();
      this._owcAsync = null;
    }
    this.emit('close');
  };
  FSWatcher.prototype.ref = function () { return this; };
  FSWatcher.prototype.unref = function () { return this; };

  /* What a watched path looks like, as something two polls can be told apart by. The mode is part of
     the signature because a host reports a chmod as a change: the bytes did not move, but the name
     did, and a watcher that waited for a write alone stayed silent through one. */
  function watchSnapshotOf(file, recursive) {
    var st = statFollowingLinks(file);
    if (!st) return null;
    if (st.type !== 'dir') return { dir: false, sig: st.size + '/' + st.mtimeMs + '/' + modeBitsOf(st), names: null, sigs: null };
    var sigs = {};
    var names;
    if (recursive) {
      /*
       * A 'recursive: true' watch asks for the whole tree under the directory, so the snapshot is
       * one entry for every name under it, keyed by the path relative to it -- sub/old.txt, never
       * old.txt -- which is the shape a host hands a listener. A directory's own entry is its type
       * and nothing else: what a host reports is the name that appeared or moved below it, and a
       * directory whose mtime moved with that name alone is not a second change.
       */
      watchTreeInto(file, '', sigs, WATCH_RECURSE_DEPTH);
      names = Object.keys(sigs).sort();
    } else {
      names = sortedEntries(file);
      for (var i = 0; i < names.length; i++) {
        var child = statFollowingLinks(P.join(file, names[i]));
        sigs[names[i]] = child ? child.type + '/' + child.size + '/' + child.mtimeMs + '/' + modeBitsOf(child) : '-';
      }
    }
    return { dir: true, sig: null, names: names, sigs: sigs };
  }

  /*
   * Every name under a directory, walked depth first. A name that goes away between the stat that
   * found it and the listing that reads it is '-', and a directory the walk cannot list is left as
   * the type it was found to be: the poll after this one sees the tree as it is then.
   */
  function watchTreeInto(dir, prefix, sigs, depth) {
    var names;
    try { names = sortedEntries(dir); } catch (e) { return; }
    for (var i = 0; i < names.length; i++) {
      var name = names[i];
      var rel = prefix === '' ? name : prefix + '/' + name;
      var child = statFollowingLinks(P.join(dir, name));
      if (!child) { sigs[rel] = '-'; continue; }
      if (child.type === 'dir') {
        sigs[rel] = 'dir';
        if (depth > 0) watchTreeInto(P.join(dir, name), rel, sigs, depth - 1);
        continue;
      }
      sigs[rel] = child.type + '/' + child.size + '/' + child.mtimeMs + '/' + modeBitsOf(child);
    }
  }

  function watchSignatureOf(snap) {
    if (!snap) return '-';
    if (!snap.dir) return 'f' + snap.sig;
    var parts = [];
    for (var i = 0; i < snap.names.length; i++) parts.push(snap.names[i] + '=' + snap.sigs[snap.names[i]]);
    return 'd' + parts.join(',');
  }

  /*
   * A file whose bytes moved is 'change'; in a directory a name that appeared or went is 'rename' and
   * a name whose bytes moved is 'change', which is what a host reports for each. The event a watcher
   * emits is always the one named 'change' -- the event type is the first thing the listener is
   * handed, and the filename, never the path it watched, is the second.
   */
  function watchEmitDiff(w, before, after) {
    /* A recursive watch on a host is FSEvents, which does not tell a name whose bytes moved from a
       name that appeared, so node names both 'rename'; a poll here can tell them apart, and names
       them the host's own word when the watch was made with 'recursive: true'. */
    var moved = w._owcRecursive ? 'rename' : 'change';
    if (!before || !after) { w.emit('change', 'rename', P.basename(w._owcTarget)); return; }
    if (!before.dir) { w.emit('change', 'change', P.basename(w._owcTarget)); return; }
    var i;
    var name;
    if (moved === 'rename') {
      /* The name that is no longer there goes first: a rename inside the tree is a name that went
         and a name that came, and a host reports them in that order. */
      for (i = 0; i < before.names.length; i++) {
        name = before.names[i];
        if (after.sigs[name] === undefined) w.emit('change', 'rename', name);
      }
    }
    for (i = 0; i < after.names.length; i++) {
      name = after.names[i];
      if (before.sigs[name] === undefined) w.emit('change', 'rename', name);
      else if (before.sigs[name] !== after.sigs[name]) w.emit('change', moved, name);
    }
    if (moved !== 'rename') {
      for (i = 0; i < before.names.length; i++) {
        name = before.names[i];
        if (after.sigs[name] === undefined) w.emit('change', 'rename', name);
      }
    }
  }

  fs.watch = function (filename, opts, listener) {
    var raw = filename && typeof filename === 'object' && filename.href ? filename.href : filename;
    if (typeof raw !== 'string') {
      throw fsArgErr(TypeError, 'ERR_INVALID_ARG_TYPE',
        'The "path" argument must be of type string or an instance of Buffer or URL. Received ' + describeFsArg(filename));
    }
    /* Node stat's the name before it does anything else, and a name that is not there is the ENOENT
       every other call reports: the platform refusal here came first, so the argument check a host
       makes was never reached at all. */
    if (!statFollowingLinks(toPathString(raw))) throw fsError('ENOENT', 'watch', raw);
    var cb = typeof opts === 'function' ? opts : (typeof listener === 'function' ? listener : undefined);
    /* The recursive option is a directory's, and only the boolean true is it, as on a host: a
       recursive of 1, a recursive of the string true and a watch that never named it all watch
       one level. A recursive watch of a file is a watch of the file, because that is what a host
       makes of it -- the option is one a directory's watcher reads. */
    var watchOptions = typeof opts === 'object' && opts !== null ? opts : {};
    var watcher = new FSWatcher(toPathString(raw), watchOptions.recursive === true);
    if (cb) watcher.on('change', cb);
    /* A host's watcher is one FSEVENTWRAP, and node reports it the moment the watcher is made --
       before the first poll, which is why the handle is opened here and not by start. It is null
       while no hook is enabled, so a watch nobody is watching costs nothing. */
    watcher._owcAsync = asyncOpenResource('FSEVENTWRAP', watcher);
    if (watcher._owcAsync === undefined) watcher._owcAsync = null;
    watcher.start(watchIntervalOf(opts, WATCH_INTERVAL_MS));
    return watcher;
  };

  /*
   * What watchFile hands back is a StatWatcher -- named that, an EventEmitter, and carrying ref and
   * unref the way FSWatcher does -- and not the plain record of a poll. A package that adds a
   * listener with .on, or keeps the process alive with .ref, on what watchFile gave it throws on a
   * plain Object, and the class is the surface Node exports for it.
   */
  function StatWatcher(target) {
    if (WATCH_EMITTER) WATCH_EMITTER.call(this);
    this._owcTarget = target;
    this._owcStopped = false;
  }
  if (WATCH_EMITTER) {
    StatWatcher.prototype = Object.create(WATCH_EMITTER.prototype);
    StatWatcher.prototype.constructor = StatWatcher;
  }
  StatWatcher.prototype.start = function () {};
  StatWatcher.prototype.stop = function () { this._owcStopped = true; };
  StatWatcher.prototype.ref = function () { return this; };
  StatWatcher.prototype.unref = function () { return this; };

  /*
   * watchFile is Node's polling watcher, and a poll is the only watcher there can be: it hands the
   * listener the stat it just took and the one it took before, and it does so when the interval
   * between two polls has passed -- 5007 ms when no interval was asked for, which is Node's own
   * default. A stat that is the same as the last one is not a change, so a listener is called once
   * for a write, however many polls went by while it happened.
   */
  fs.watchFile = function (filename, opts, listener) {
    var raw = filename && typeof filename === 'object' && filename.href ? filename.href : filename;
    if (typeof raw !== 'string') {
      throw fsArgErr(TypeError, 'ERR_INVALID_ARG_TYPE',
        'The "path" argument must be of type string or an instance of Buffer or URL. Received ' + describeFsArg(filename));
    }
    var cb = typeof opts === 'function' ? opts : (typeof listener === 'function' ? listener : undefined);
    var file = toPathString(raw);
    var interval = watchIntervalOf(opts, WATCH_FILE_INTERVAL_MS);
    var previous = statFollowingLinks(file);
    var watcher = new StatWatcher(file);
    /* The listener is the one a caller passed and the one unwatchFile stops, so it rides on the
       watcher where a caller can read it back, and the change itself goes out as an event. */
    watcher.listener = cb;
    if (cb) watcher.on('change', cb);
    WATCH_FILES[file] = (WATCH_FILES[file] || []).concat([watcher]);
    (function poll() {
      if (watcher._owcStopped) return;
      setTimeout(poll, interval);
      var current = statFollowingLinks(file);
      var moved = (previous === null) !== (current === null);
      if (!moved && previous !== null && current !== null) {
        moved = previous.mtimeMs !== current.mtimeMs || previous.size !== current.size ||
          previous.type !== current.type;
      }
      if (!moved) return;
      var before = previous;
      previous = current;
      watcher.emit('change', makeStats(current, undefined, false), makeStats(before === null ? EMPTY_STAT : before, undefined, false));
    })();
    return watcher;
  };

  fs.unwatchFile = function (filename, listener) {
    var raw = filename && typeof filename === 'object' && filename.href ? filename.href : filename;
    if (typeof raw !== 'string') return;
    var file = toPathString(raw);
    var list = WATCH_FILES[file];
    if (!list) return;
    for (var i = 0; i < list.length; i++) {
      if (typeof listener !== 'function' || list[i].listener === listener) list[i].stop();
    }
  };

  // Node's fs.constants on the reference platform, so flag and mode values match exactly.
  fs.constants = {"UV_FS_SYMLINK_DIR":1,"UV_FS_SYMLINK_JUNCTION":2,"O_RDONLY":0,"O_WRONLY":1,"O_RDWR":2,"UV_DIRENT_UNKNOWN":0,"UV_DIRENT_FILE":1,"UV_DIRENT_DIR":2,"UV_DIRENT_LINK":3,"UV_DIRENT_FIFO":4,"UV_DIRENT_SOCKET":5,"UV_DIRENT_CHAR":6,"UV_DIRENT_BLOCK":7,"S_IFMT":61440,"S_IFREG":32768,"S_IFDIR":16384,"S_IFCHR":8192,"S_IFBLK":24576,"S_IFIFO":4096,"S_IFLNK":40960,"S_IFSOCK":49152,"O_CREAT":512,"O_EXCL":2048,"UV_FS_O_FILEMAP":0,"O_NOCTTY":131072,"O_TRUNC":1024,"O_APPEND":8,"O_DIRECTORY":1048576,"O_NOFOLLOW":256,"O_SYNC":128,"O_DSYNC":4194304,"O_SYMLINK":2097152,"O_NONBLOCK":4,"S_IRWXU":448,"S_IRUSR":256,"S_IWUSR":128,"S_IXUSR":64,"S_IRWXG":56,"S_IRGRP":32,"S_IWGRP":16,"S_IXGRP":8,"S_IRWXO":7,"S_IROTH":4,"S_IWOTH":2,"S_IXOTH":1,"F_OK":0,"R_OK":4,"W_OK":2,"X_OK":1,"UV_FS_COPYFILE_EXCL":1,"COPYFILE_EXCL":1,"UV_FS_COPYFILE_FICLONE":2,"COPYFILE_FICLONE":2,"UV_FS_COPYFILE_FICLONE_FORCE":4,"COPYFILE_FICLONE_FORCE":4};
  /* The four access-mode constants Node keeps on fs itself as well as in fs.constants: readable
     there, but not among the names Object.keys(fs) answers, which they are not on the host either. */
  Object.defineProperty(fs, 'F_OK', { value: 0, enumerable: false, configurable: false });
  Object.defineProperty(fs, 'R_OK', { value: 4, enumerable: false, configurable: false });
  Object.defineProperty(fs, 'W_OK', { value: 2, enumerable: false, configurable: false });
  Object.defineProperty(fs, 'X_OK', { value: 1, enumerable: false, configurable: false });

  /*
   * What statfs reports about the file system a path sits on, in the seven numbers Node's own give:
   * a 4096-byte block, a 32 GiB volume with half of it free, and a million inodes with half of
   * those. There is no disk behind this file system to measure, and the numbers a host answers
   * describe its own, so what is reproduced is the shape of the answer -- the keys a package reads
   * -- and a size no package will run out of.
   */
  fs.statfsSync = function (p, opts) {
    var arg = p === undefined ? '/' : p;
    var file = toPathString(arg);
    if (!statFollowingLinks(file, 'statfs', pathName(arg))) throw fsError('ENOENT', 'statfs', pathName(arg));
    var bigint = !!(opts && typeof opts === 'object' && opts.bigint);
    var num = bigint ? function (value) { return BigInt(value); } : function (value) { return value; };
    return {
      type: num(61267),
      bsize: num(4096),
      blocks: num(8388608),
      bfree: num(4194304),
      bavail: num(4194304),
      files: num(1048576),
      ffree: num(524288)
    };
  };

  /*
   * fs.promises.open resolves to one of these and not to the bare integer fs.open hands back: a
   * FileHandle carries its descriptor and reads and writes through it, and its fd reads -1 once the
   * handle is closed, so every use after closeSync is EBADF. Each method is the descriptor call
   * above wrapped in a promise, which is all Node's own handle is.
   */
  function FileHandle(fd) {
    this.fd = fd;
  }

  /*
   * The words a host puts on an operation asked of a handle whose close() has already run: the
   * descriptor is -1 and host node 24.15 answers "file closed" -- EBADF, with the syscall of the
   * operation that was asked for and no path and no errno on it -- where this used to answer the
   * "bad file descriptor, <syscall>" of a number that was never open. The two are different errors
   * to a caller and only one of them is what a host says.
   */
  function closedError(syscall) {
    var err = new Error('file closed');
    err.code = 'EBADF';
    err.syscall = syscall;
    return err;
  }

  function handleCall(handle, syscall, work) {
    try {
      if (handle !== null && handle !== undefined && handle.fd === -1) throw closedError(syscall);
      return Promise.resolve(work());
    } catch (err) {
      return Promise.reject(err);
    }
  }

  function viewFor(buf) {
    return ArrayBuffer.isView(buf) ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : buf;
  }

  FileHandle.prototype.read = function (buffer, offset, length, position) {
    var self = this;
    var opts = buffer && typeof buffer === 'object' && !ArrayBuffer.isView(buffer) ? buffer : null;
    var buf = opts ? opts.buffer : buffer;
    var off = opts ? (opts.offset || 0) : (typeof offset === 'number' ? offset : 0);
    var len = opts ? (opts.length === undefined ? buf.length - off : opts.length)
      : (typeof length === 'number' ? length : buf.length - off);
    var at = opts ? opts.position : position;
    return handleCall(self, 'read', function () {
      var n = at === undefined || at === null
        ? fs.readSync(self.fd, buf, off, len)
        : fs.readSync(self.fd, buf, off, len, at);
      return { bytesRead: n, buffer: buf };
    });
  };

  FileHandle.prototype.readv = function (buffers, position) {
    var self = this;
    return handleCall(self, 'readv', function () {
      var n = position === undefined || position === null
        ? fs.readvSync(self.fd, buffers)
        : fs.readvSync(self.fd, buffers, position);
      return { bytesRead: n, buffers: buffers };
    });
  };

  FileHandle.prototype.write = function (buffer, offset, length, position) {
    var self = this;
    if (typeof buffer === 'string') {
      var enc = typeof offset === 'string' ? offset : typeof length === 'string' ? length : undefined;
      var strAt = typeof offset === 'number' ? offset : typeof length === 'number' ? length
        : typeof position === 'number' ? position : undefined;
      return handleCall(self, 'write', function () {
        var n = strAt === undefined ? fs.writeSync(self.fd, buffer, undefined, enc)
          : fs.writeSync(self.fd, buffer, strAt, enc);
        return { bytesWritten: n, buffer: buffer };
      });
    }
    var off = typeof offset === 'number' ? offset : 0;
    var len = typeof length === 'number' ? length : viewFor(buffer).length - off;
    return handleCall(self, 'write', function () {
      var n = position === undefined || position === null
        ? fs.writeSync(self.fd, buffer, off, len)
        : fs.writeSync(self.fd, buffer, off, len, position);
      return { bytesWritten: n, buffer: buffer };
    });
  };

  FileHandle.prototype.writev = function (buffers, position) {
    var self = this;
    return handleCall(self, 'writev', function () {
      var written = 0;
      var rec = descriptorOf(self.fd, 'write');
      var at = typeof position === 'number' ? position : rec.position;
      for (var i = 0; i < buffers.length; i++) {
        var chunk = viewFor(buffers[i]);
        var n = fs.writeSync(self.fd, chunk, 0, chunk.length, at + written);
        written += n;
      }
      return { bytesWritten: written, buffers: buffers };
    });
  };

  FileHandle.prototype.writeFile = function (data, options) {
    var self = this;
    return handleCall(self, 'writeFile', function () {
      var bytes = writeBytes(data, optionsEncoding(options));
      // Writes from the handle's position and leaves it past what was written, as Node does.
      fs.writeSync(self.fd, bytes, 0, bytes.length);
      return undefined;
    });
  };

  FileHandle.prototype.readFile = function (options) {
    var self = this;
    return handleCall(self, 'readFile', function () {
      var rec = descriptorOf(self.fd, 'read');
      /* A handle opened on a directory reads EISDIR, as a read of one does: the error names the
         read and carries no path. */
      if (rec.isDir) throw noPathError('EISDIR', 'read');
      var bytes = rangeOf(rec, rec.position, Math.max(0, sizeOf(rec) - rec.position));
      rec.position = sizeOf(rec);
      var enc = optionsEncoding(options);
      return enc ? decodeBytes(bytes, enc) : Buf.from(bytes);
    });
  };

  FileHandle.prototype.appendFile = function (data, options) {
    var self = this;
    return handleCall(self, 'writeFile', function () {
      var rec = descriptorOf(self.fd, 'write');
      var bytes = writeBytes(data, optionsEncoding(options));
      fs.writeSync(self.fd, bytes, 0, bytes.length, sizeOf(rec));
      rec.position = sizeOf(rec);
      return undefined;
    });
  };

  FileHandle.prototype.close = function () {
    var self = this;
    /* A close of a handle that has already been closed is the no-op a host's is, as many times as
       it is asked: it resolves, the descriptor stays -1, and it is the one operation a closed handle
       still answers rather than the "file closed" every other one is -- measured against host node
       24.15, whose second and third close() resolve. */
    return handleCall(null, 'close', function () {
      if (self.fd === -1) return undefined;
      fs.closeSync(self.fd);
      self.fd = -1;
      return undefined;
    });
  };

  FileHandle.prototype.stat = function (opts) {
    var self = this;
    return handleCall(self, 'fstat', function () { return fs.fstatSync(self.fd, opts); });
  };

  FileHandle.prototype.truncate = function (len) {
    var self = this;
    return handleCall(self, 'ftruncate', function () { fs.ftruncateSync(self.fd, len === undefined ? 0 : len); });
  };

  FileHandle.prototype.datasync = function () {
    var self = this;
    return handleCall(self, 'fdatasync', function () { fs.fdatasyncSync(self.fd); });
  };

  FileHandle.prototype.sync = function () {
    var self = this;
    return handleCall(self, 'fsync', function () { fs.fsyncSync(self.fd); });
  };

  FileHandle.prototype.chmod = function (mode) {
    var self = this;
    return handleCall(self, 'fchmod', function () { fs.fchmodSync(self.fd, mode); });
  };

  FileHandle.prototype.chown = function (uid, gid) {
    var self = this;
    return handleCall(self, 'fchown', function () { fs.chownSync(descriptorOf(self.fd, 'fchown').path, uid, gid); });
  };

  FileHandle.prototype.utimes = function (atime, mtime) {
    var self = this;
    return handleCall(self, 'futimes', function () { fs.utimesSync(descriptorOf(self.fd, 'futimes').path, atime, mtime); });
  };

  /*
   * The *Sync sweep below would hand promises.open the integer fs.openSync returns; Node hands back
   * a handle, so open is replaced here once the sweep has run. Node has no promise form for the f*
   * descriptor calls or for readv either: those live on the handle alone.
   */
  var HANDLE_ONLY = { fstatSync: 1, fchmodSync: 1, ftruncateSync: 1, fdatasyncSync: 1, readvSync: 1 };
  /* Nor for the calls whose promise form Node has never had, though the callback ones exist: close,
     exists, fchown, fsync, futimes, read, write and writev are all callback-only, and writevSync is
     the pair of the readvSync already named. Without this the promise surface carries eight names a
     host's Object.keys(fs.promises) does not list. */
  var NO_PROMISE = { closeSync: 1, existsSync: 1, fchownSync: 1, fsyncSync: 1, futimesSync: 1, readSync: 1, writeSync: 1, writevSync: 1 };

  /*
   * The calls host node 24.15 answers in more than one round trip, and so settles a turn later than
   * the rest: a readFile opens the file and then reads it, a writeFile opens it and then writes it,
   * and a realpath, a mkdtemp, a cp and the rest each resolve a name or walk a tree before the
   * request that answers the caller. Measured on host node 24.15 against this container, one fresh
   * boot per case and a setImmediate armed before the call: an immediate armed before a readFile
   * runs first there ('iFI') and last here ('FiI'), while a stat, an access, a readdir, a readlink
   * and an open all agree at one turn on both sides ('SiI', 'AiI', 'DiI', 'RiI', 'OiI').
   */
  var CONTENT_SYNC = { readFileSync: 1, writeFileSync: 1, appendFileSync: 1, copyFileSync: 1,
    cpSync: 1, realpathSync: 1, symlinkSync: 1, linkSync: 1, renameSync: 1, truncateSync: 1,
    mkdtempSync: 1, readvSync: 1, mkdirSync: 1, unlinkSync: 1 };
  /*
   * An error the first of those round trips reports comes back on the first turn: a readFile of a
   * path that is not there fails at its open and answers before the immediate ('EiI' on both sides),
   * while one of a directory opens and fails at its read and so still answers after it ('iEI' on
   * host node 24.15). A writeFile onto a read-only directory is the same failure at the same place.
   */
  var OPEN_STAGE = { ENOENT: 1, ENOTDIR: 1, EACCES: 1, EPERM: 1, EROFS: 1, ELOOP: 1,
    ENAMETOOLONG: 1, EMFILE: 1, ENFILE: 1, EBADF: 1, EEXIST: 1, ENOTEMPTY: 1 };
  function contentCost(syncName, error) {
    if (!CONTENT_SYNC[syncName]) return false;
    if (error && OPEN_STAGE[error.code]) return false;
    return true;
  }

  /* Node's async fs calls accept options.signal: one already aborted, or one that aborts before
     the request settles, rejects with its AbortError instead of doing the work. */
  function signalOptionOf(args) {
    for (var i = args.length - 1; i >= 0; i--) {
      var a = args[i];
      if (a && typeof a === 'object' && a.signal && typeof a.signal.aborted === 'boolean') return a.signal;
    }
    return null;
  }
  function abortedError() {
    var e = new Error('The operation was aborted');
    e.name = 'AbortError';
    e.code = 'ABORT_ERR';
    return e;
  }
  /* Node hands a read/write callback the buffer (or the buffers array, or the string) the
     call was given as a third argument; tar's ReadStream takes its chunk from that argument.
     On failure the same four calls pass (err, 0, buffer). Every other async call's callback
     is (err[, result]) with no third value. An options-object second argument carries the
     buffer at .buffer (fs.read(fd, { buffer, ... }, cb)). */
  var BUFFERED_CALLBACK = { read: 1, write: 1, readv: 1, writev: 1 };
  function callbackBufferOf(base, args) {
    var first = args[1];
    if ((base === 'read' || base === 'write') && first && typeof first === 'object'
        && !ArrayBuffer.isView(first) && !Array.isArray(first) && first.buffer !== undefined) {
      return first.buffer;
    }
    return first;
  }
  var names = Object.keys(fs);
  var promises = {};
  fs.promises = promises;
  names.forEach(function (syncName) {
    if (syncName.slice(-4) !== 'Sync') return;
    var base = syncName.slice(0, -4);
    var impl = fs[syncName];
    fs[base] = function () {
      var args = Array.prototype.slice.call(arguments);
      var cb = args.pop();
      if (typeof cb !== 'function') throw new TypeError('The "cb" argument must be of type function');
      var signal = signalOptionOf(args);
      var result;
      var error = signal && signal.aborted ? abortedError() : null;
      if (!error) {
        try {
          result = impl.apply(fs, args);
        } catch (err) {
          error = err;
        }
      }
      settleRequest(function () {
        var buffer = BUFFERED_CALLBACK[base] ? callbackBufferOf(base, args) : undefined;
        if (signal && signal.aborted) cb(abortedError());
        else if (error) {
          if (BUFFERED_CALLBACK[base]) cb(error, 0, buffer);
          else cb(error);
        }
        else if (BUFFERED_CALLBACK[base]) cb(null, result, buffer);
        else cb(null, result);
      }, contentCost(syncName, error));
    };
    if (!HANDLE_ONLY[syncName] && !NO_PROMISE[syncName]) {
      promises[base] = function () {
        var args = Array.prototype.slice.call(arguments);
        return new Promise(function (resolve, reject) {
          var signal = signalOptionOf(args);
          var result;
          var error = signal && signal.aborted ? abortedError() : null;
          if (!error) {
            try {
              result = impl.apply(fs, args);
            } catch (err) {
              error = err;
            }
          }
          /*
           * Only the calls host node 24.15 spends a second turn on are settled late here. The others
           * settle as they always did, because a promise's reaction is a microtask and a microtask
           * lands before the check phase on both sides: an 'await fs.promises.stat' armed with an
           * immediate answers first there ('SiI') and did here, while deferring the resolve pushed
           * the reaction behind the immediate instead ('iSI').
           */
          if (!contentCost(syncName, error)) {
            if (signal && signal.aborted) reject(abortedError());
            else if (error) reject(error);
            else resolve(result);
            return;
          }
          settleRequest(function () {
            if (signal && signal.aborted) reject(abortedError());
            else if (error) reject(error);
            else resolve(result);
          }, true);
        });
      };
    }
  });
  /*
   * A flag a host will not take is refused out of the call itself and not handed to the callback:
   * node reads the argument before it starts the copy, so a copyFile asked for a flag it will not
   * take throws where the caller made the call instead of answering cb with the error -- which is what wrapping the
   * synchronous implementation does for every other refusal, and which is what the promise form
   * still does, a promise having nowhere to throw to. The callback is read first: a third argument
   * that is a function is the callback and not a flag, and a call with no callback at all is the
   * missing-callback error and not a bad flag, whatever the flag in it was.
   */
  var copyFileGeneric = fs.copyFile;
  fs.copyFile = function (from, to, flags, cb) {
    if (typeof flags === 'function') { cb = flags; flags = undefined; }
    if (typeof cb === 'function') copyFlags(flags);
    return arguments.length > 2 && typeof arguments[2] !== 'function'
      ? copyFileGeneric.call(fs, from, to, flags, cb)
      : copyFileGeneric.call(fs, from, to, cb);
  };
  /*
   * fs.read(fd, options, cb): the options-object overload. The generated sweep above hands the
   * options object itself to readSync as the buffer, so an options read wrote into a plain object,
   * reported an undefined byte count and -- once offset or length were named -- threw "not a
   * function" from Uint8Array.prototype.set. Node 24.15 instead takes buffer/offset/length/
   * position out of the object, allocates a 16 KiB buffer when none is named, and hands that
   * buffer back as the callback's third argument. Its validation runs before the request starts,
   * so a bad options object throws from the call instead of reaching the callback.
   */
  function readOptionsError(value) {
    return fsArgErr(TypeError, 'ERR_INVALID_ARG_TYPE',
      'The "options" argument must be of type object. Received ' + describeFsArg(value));
  }
  function readBufferError(value) {
    return fsArgErr(TypeError, 'ERR_INVALID_ARG_TYPE',
      'The "buffer" argument must be an instance of Buffer, TypedArray, or DataView. Received ' + describeFsArg(value));
  }
  function readLengthOf(value, room) {
    if (value < 0) throw fsArgErr(RangeError, 'ERR_OUT_OF_RANGE',
      'The value of "length" is out of range. It must be >= 0. Received ' + value);
    if (value > room) throw fsArgErr(RangeError, 'ERR_OUT_OF_RANGE',
      'The value of "length" is out of range. It must be <= ' + room + '. Received ' + value);
    var n = Math.trunc(Number(value));
    return n !== n ? 0 : n;
  }
  function readPositionOf(value) {
    if (value === null || value === undefined) return null;
    if (typeof value === 'bigint') return Number(value);
    if (typeof value !== 'number') throw fsArgErr(TypeError, 'ERR_INVALID_ARG_TYPE',
      'The "position" argument must be of type bigint or integer. Received ' + describeFsArg(value));
    if (value !== Math.floor(value)) throw fsArgErr(RangeError, 'ERR_OUT_OF_RANGE',
      'The value of "position" is out of range. It must be an integer. Received ' + value);
    return value;
  }
  fs.read = function (fd) {
    var args = Array.prototype.slice.call(arguments);
    var cb = args.pop();
    if (typeof cb !== 'function') {
      throw fsArgErr(TypeError, 'ERR_INVALID_ARG_TYPE',
        'The "cb" argument must be of type function. Received ' + describeFsArg(cb));
    }
    var second = args[1];
    var optionsForm = args.length < 2 || (args.length === 2
      && !ArrayBuffer.isView(second) && !Array.isArray(second));
    var buffer, off, len, at, syncArgs;
    if (optionsForm) {
      var o = second === null || second === undefined ? {} : second;
      if (typeof o !== 'object') throw readOptionsError(o);
      buffer = o.buffer === undefined ? Buf.alloc(16384) : o.buffer;
      if (!ArrayBuffer.isView(buffer)) throw readBufferError(buffer);
      off = o.offset === undefined ? 0 : checkRange(o.offset, 'offset');
      var room = buffer.byteLength - off;
      len = o.length === undefined ? room : readLengthOf(o.length, room);
      at = readPositionOf(o.position);
      /* A view over the same bytes also makes a DataView, which has no .length, readable. */
      syncArgs = [fd, new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength), off, len, at];
    } else {
      syncArgs = args;
      buffer = callbackBufferOf('read', args);
    }
    var signal = signalOptionOf(args);
    var error = null, result = 0;
    if (signal && signal.aborted) {
      settleRequest(function () { cb(null, 0, buffer); }, false);
      return;
    }
    try {
      result = fs.readSync.apply(fs, syncArgs);
    } catch (err) {
      error = err;
    }
    settleRequest(function () {
      if (error) cb(error, 0, buffer);
      else cb(null, result, buffer);
    }, false);
  };
  promises.open = function (p, flags, mode) {
    return new Promise(function (resolve, reject) {
      try {
        resolve(new FileHandle(fs.openSync(p, flags, mode)));
      } catch (err) {
        reject(err);
      }
    });
  };
  fs.exists = function (p, cb) {
    var found = fs.existsSync(p);
    queueMicrotask(function () { cb(found); });
  };

  /* Node's mkdtempDisposableSync: the same directory mkdtempSync makes, in an object a caller can
     leave a using declaration to close, so the block's end removes it and everything under it. Added after the
     sweep so no callback or promise form is generated for it -- Node has none. */
  fs.mkdtempDisposableSync = function (prefix, options) {
    var dir = fs.mkdtempSync(prefix, options);
    var disposable = {
      path: dir,
      remove: function () { fs.rmSync(dir, { recursive: true, force: true }); }
    };
    disposable[Symbol.dispose] = function () { disposable.remove(); };
    return disposable;
  };

  /* Three names the *Sync sweep cannot generate, which Node keeps on the promise surface all the
     same: the constants bag, the promise form of mkdtempDisposableSync, and watch, whose promise form
     is an async iterator rather than the watcher the callback form hands back. The disposable
     carries Symbol.asyncDispose as well as Symbol.dispose, so a caller can await using it. */
  promises.constants = fs.constants;
  promises.mkdtempDisposable = function (prefix, options) {
    return new Promise(function (resolve, reject) {
      try {
        var dir = fs.mkdtempDisposableSync(prefix, options);
        if (typeof Symbol.asyncDispose === 'symbol') {
          dir[Symbol.asyncDispose] = function () {
            return Promise.resolve(dir.remove());
          };
        }
        resolve(dir);
      } catch (err) {
        reject(err);
      }
    });
  };
  promises.watch = function (filename, opts) {
    /* Node's promise form of watch is an async iterator of the events the watcher emits, and the
       watcher behind it is the one fs.watch hands back. */
    var watcher = fs.watch(filename, typeof opts === 'function' ? undefined : opts);
    var queue = [];
    var waiting = null;
    watcher.on('change', function (eventType, name) {
      var item = { eventType: eventType, filename: name };
      if (waiting !== null) {
        var resolve = waiting;
        waiting = null;
        resolve({ value: item, done: false });
        return;
      }
      queue.push(item);
    });
    var iterator = {
      next: function () {
        if (queue.length > 0) return Promise.resolve({ value: queue.shift(), done: false });
        return new Promise(function (resolve) { waiting = resolve; });
      },
      'return': function () {
        watcher.close();
        return Promise.resolve({ value: undefined, done: true });
      },
      'throw': function () {
        watcher.close();
        return Promise.resolve({ value: undefined, done: true });
      }
    };
    iterator[Symbol.asyncIterator] = function () { return iterator; };
    return iterator;
  };

  /* Node's own time conversion, which it exports beside the calls it feeds: a Date or a number of
     seconds to a Unix timestamp, and a type error for anything else. */
  fs._toUnixTimestamp = function (time, name) {
    if (!(time instanceof Date) && typeof time !== 'number') {
      throw fsArgErr(TypeError, 'ERR_INVALID_ARG_TYPE',
        'The "time" argument must be an instance of Date or an Time in seconds. Received ' + describeFsArg(time));
    }
    return Math.floor(timeToMs(time) / 1000);
  };
  /*
   * fs.write by descriptor. The file system here is path based and has no descriptors, except for
   * the pty fds the node-pty shim registers in globalThis.__owcPtyFds: node-pty's
   * lib/unixTerminal.js writes a pty's input with fs.write(fd, buffer, offset, callback), so a
   * write to one of those fds goes to the child's stdin and reports the bytes it took. Any other
   * fd goes through the descriptor layer above, which reports EBADF for one it does not know.
   */
  fs.write = function (fd, buffer, offset, length, position, callback) {
    // The callback is the last argument whatever the form: fs.write(fd, buffer[, offset[, length[,
    // position]]], cb) and fs.write(fd, string[, position[, encoding]], cb).
    var last = arguments.length > 1 ? arguments[arguments.length - 1] : undefined;
    var done = typeof last === 'function' ? last : null;
    var table = globalThis.__owcPtyFds;
    var rec = table && typeof fd === 'number' ? table[fd] : undefined;
    if (rec !== undefined && rec.write !== undefined) {
      var bytes = ArrayBuffer.isView(buffer) ? Buf.from(buffer.buffer, buffer.byteOffset, buffer.byteLength) : Buf.from(String(buffer));
      var from = Number(offset) > 0 ? Number(offset) : 0;
      var written = rec.write(bytes.slice(from).toString('utf8'));
      if (done) queueMicrotask(function () { done(null, written, buffer); });
      return;
    }
    var args = Array.prototype.slice.call(arguments, 1);
    if (done) args.pop();
    var error = null;
    var count = 0;
    try {
      count = fs.writeSync.apply(fs, [fd].concat(args));
    } catch (err) {
      error = err;
    }
    if (done) queueMicrotask(function () { done(error, count, buffer); });
    else if (error) throw error;
  };
  /*
   * Node hangs a .native on realpath and on realpathSync: the binding entry points behind the
   * JavaScript wrappers, which resolve the same path without the cache the wrapper keeps. Both
   * resolve the same path here, so each .native is its own function again. fs-extra reads
   * typeof fs.realpath.native at load time and warns, loudly, when it is not a function.
   *
   * Which of the two shapes each entry point has is measured against host node 24.15: an awaited
   * fs.promises.realpath is uv_fs_realpath, so it names realpath and the argument as written, while
   * the callback fs.realpath and the synchronous fs.realpathSync are node's own JavaScript walk and
   * name lstat or stat and the path that walk resolved. The sweep hands the promise form the walk's
   * answer, so it is replaced here with the binding's; fs.promises.realpath.native is not a function
   * on the host and is not one here either.
   */
  promises.realpath = function (p) {
    return new Promise(function (resolve, reject) {
      var result;
      var error = null;
      try {
        result = realPathSync(p, true);
      } catch (err) {
        error = err;
      }
      if (!contentCost('realpathSync', error)) {
        if (error) reject(error);
        else resolve(result);
        return;
      }
      settleRequest(function () {
        if (error) reject(error);
        else resolve(result);
      }, true);
    });
  };
  fs.realpath.native = function (p, opts, cb) {
    var callback = typeof opts === 'function' ? opts : cb;
    var result;
    var error = null;
    try {
      result = realPathSync(p, true);
    } catch (err) {
      error = err;
    }
    settleRequest(function () {
      if (error) callback(error);
      else callback(null, result);
    }, contentCost('realpathSync', error));
  };
  return fs;
};

BF.constants = function () {
  var fsConstants = requireBuiltin('fs').constants;
  var out = {};
  Object.keys(fsConstants).forEach(function (key) {
    out[key] = fsConstants[key];
  });
  return out;
};

BF['fs/promises'] = function () {
  return requireBuiltin('fs').promises;
};
`;
