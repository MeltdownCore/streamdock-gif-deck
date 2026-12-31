"use strict";
var __commonJS = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports);

// src/plugin/ws-client.js
var require_ws_client = __commonJS(function(exports2, module2) {
  var net = require("net");
  var crypto = require("crypto");
  var MAX_INCOMING_FRAME = 32 * 1024 * 1024;

  class WSClient {
    constructor(port, host, handlers) {
      this.port = port;
      this.host = host || "127.0.0.1";
      this.handlers = handlers || {};
      this.socket = null;
      this.buffer = Buffer.alloc(0);
      this.headerBuffer = Buffer.alloc(0);
      this.handshakeDone = false;
      this.fragments = [];
      this.fragmentOpcode = 0;
      this.closed = false;
      this.errorNotified = false;
      this.closeNotified = false;
    }
    connect() {
      const key = crypto.randomBytes(16).toString("base64");
      this.socket = net.createConnection({ port: this.port, host: this.host });
      this.socket.setNoDelay(true);
      this.socket.on("connect", () => {
        const req = `GET / HTTP/1.1\r
` + `Host: ${this.host}:${this.port}\r
` + `Upgrade: websocket\r
` + `Connection: Upgrade\r
` + `Sec-WebSocket-Key: ${key}\r
` + `Sec-WebSocket-Version: 13\r
\r
`;
        this.socket.write(req);
      });
      this.socket.on("data", (chunk) => this._onData(chunk));
      this.socket.on("error", (err) => {
        if (!this.errorNotified) {
          this.errorNotified = true;
          if (this.handlers.onError)
            this.handlers.onError(err);
        }
        this.close();
      });
      this.socket.on("close", () => this.close());
    }
    _onData(chunk) {
      if (!this.handshakeDone) {
        this.headerBuffer = Buffer.concat([this.headerBuffer, chunk]);
        const end = this.headerBuffer.indexOf(`\r
\r
`);
        if (end < 0) {
          if (this.headerBuffer.length > 65536)
            this._fail(new Error("WebSocket handshake is too large"));
          return;
        }
        const header = this.headerBuffer.subarray(0, end).toString("latin1");
        const rest = this.headerBuffer.subarray(end + 4);
        this.headerBuffer = Buffer.alloc(0);
        const statusLine = header.split(`\r
`)[0] || "";
        if (!/^HTTP\/1\.1 101\b/.test(statusLine)) {
          this._fail(new Error("WebSocket upgrade rejected: " + statusLine));
          return;
        }
        this.handshakeDone = true;
        if (this.handlers.onOpen)
          this.handlers.onOpen();
        if (rest.length)
          this._onFrames(rest);
        return;
      }
      this._onFrames(chunk);
    }
    _onFrames(chunk) {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      while (true) {
        const buf = this.buffer;
        if (buf.length < 2)
          return;
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 128) !== 0;
        const opcode = b0 & 15;
        const masked = (b1 & 128) !== 0;
        let len = b1 & 127;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4)
            return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10)
            return;
          const high = buf.readUInt32BE(2);
          const low = buf.readUInt32BE(6);
          if (high !== 0) {
            this._fail(new Error("WebSocket frame is too large"));
            return;
          }
          len = low;
          offset = 10;
        }
        let mask = null;
        if (masked) {
          if (buf.length < offset + 4)
            return;
          mask = buf.subarray(offset, offset + 4);
          offset += 4;
        }
        if (len > MAX_INCOMING_FRAME) {
          this._fail(new Error("WebSocket frame is too large"));
          return;
        }
        if (buf.length < offset + len)
          return;
        const payload = Buffer.from(buf.subarray(offset, offset + len));
        if (mask)
          for (let i = 0;i < payload.length; i++)
            payload[i] ^= mask[i & 3];
        this.buffer = buf.subarray(offset + len);
        this._handleFrame(fin, opcode, payload);
      }
    }
    _handleFrame(fin, opcode, payload) {
      if (opcode === 8) {
        try {
          this._sendFrame(Buffer.alloc(0), 8);
        } catch (_) {}
        this.close();
        return;
      }
      if (opcode === 9) {
        try {
          this._sendFrame(payload, 10);
        } catch (_) {}
        return;
      }
      if (opcode === 10)
        return;
      if (opcode === 1 || opcode === 2) {
        this.fragmentOpcode = opcode;
        this.fragments = [];
        if (fin)
          this._deliver(opcode, payload);
        else
          this.fragments.push(payload);
        return;
      }
      if (opcode === 0) {
        if (!this.fragmentOpcode)
          return;
        this.fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const op = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = 0;
          this._deliver(op, full);
        }
      }
    }
    _deliver(opcode, payload) {
      if (opcode !== 1)
        return;
      if (this.handlers.onMessage)
        this.handlers.onMessage(payload.toString("utf8"));
    }
    _fail(err) {
      if (!this.errorNotified) {
        this.errorNotified = true;
        if (this.handlers.onError)
          this.handlers.onError(err);
      }
      this.close();
    }
    _sendFrame(payload, opcode) {
      if (!this.socket || this.socket.destroyed)
        throw new Error("WebSocket is closed");
      const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
      const len = data.length;
      let header;
      if (len < 126) {
        header = Buffer.alloc(2);
        header[1] = 128 | len;
      } else if (len <= 65535) {
        header = Buffer.alloc(4);
        header[1] = 128 | 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.alloc(10);
        header[1] = 128 | 127;
        header.writeUInt32BE(0, 2);
        header.writeUInt32BE(len, 6);
      }
      header[0] = 128 | opcode & 15;
      const mask = crypto.randomBytes(4);
      const masked = Buffer.allocUnsafe(len);
      for (let i = 0;i < len; i++)
        masked[i] = data[i] ^ mask[i & 3];
      this.socket.write(Buffer.concat([header, mask, masked]));
    }
    send(text) {
      if (this.closed)
        return false;
      try {
        this._sendFrame(Buffer.from(String(text), "utf8"), 1);
        return true;
      } catch (_) {
        return false;
      }
    }
    close() {
      if (this.closeNotified)
        return;
      this.closeNotified = true;
      this.closed = true;
      if (this.socket) {
        const sock = this.socket;
        try {
          sock.end();
        } catch (_) {}
        const timer = setTimeout(() => {
          try {
            sock.destroy();
          } catch (_) {}
        }, 200);
        if (timer.unref)
          timer.unref();
        sock.once("close", () => clearTimeout(timer));
      }
      if (this.handlers.onClose)
        this.handlers.onClose();
    }
    closeAfterFlush(timeoutMs, cb) {
      if (this.closeNotified) {
        if (cb)
          cb();
        return;
      }
      const sock = this.socket;
      this.closed = true;
      let done = false;
      const finish = () => {
        if (done)
          return;
        done = true;
        clearTimeout(timer);
        try {
          this.close();
        } catch (_) {}
        if (cb)
          cb();
      };
      if (!sock || sock.destroyed) {
        finish();
        return;
      }
      const timer = setTimeout(() => {
        try {
          sock.destroy();
        } catch (_) {}
        finish();
      }, Math.max(10, timeoutMs || 250));
      if (timer.unref)
        timer.unref();
      sock.once("close", finish);
      try {
        sock.end();
      } catch (_) {
        finish();
      }
    }
  }
  module2.exports = { WSClient };
});

// node_modules/omggif/omggif.js
var require_omggif = __commonJS(function(exports2) {
  function GifWriter(buf, width, height, gopts) {
    var p = 0;
    var gopts = gopts === undefined ? {} : gopts;
    var loop_count = gopts.loop === undefined ? null : gopts.loop;
    var global_palette = gopts.palette === undefined ? null : gopts.palette;
    if (width <= 0 || height <= 0 || width > 65535 || height > 65535)
      throw new Error("Width/Height invalid.");
    function check_palette_and_num_colors(palette) {
      var num_colors = palette.length;
      if (num_colors < 2 || num_colors > 256 || num_colors & num_colors - 1) {
        throw new Error("Invalid code/color length, must be power of 2 and 2 .. 256.");
      }
      return num_colors;
    }
    buf[p++] = 71;
    buf[p++] = 73;
    buf[p++] = 70;
    buf[p++] = 56;
    buf[p++] = 57;
    buf[p++] = 97;
    var gp_num_colors_pow2 = 0;
    var background = 0;
    if (global_palette !== null) {
      var gp_num_colors = check_palette_and_num_colors(global_palette);
      while (gp_num_colors >>= 1)
        ++gp_num_colors_pow2;
      gp_num_colors = 1 << gp_num_colors_pow2;
      --gp_num_colors_pow2;
      if (gopts.background !== undefined) {
        background = gopts.background;
        if (background >= gp_num_colors)
          throw new Error("Background index out of range.");
        if (background === 0)
          throw new Error("Background index explicitly passed as 0.");
      }
    }
    buf[p++] = width & 255;
    buf[p++] = width >> 8 & 255;
    buf[p++] = height & 255;
    buf[p++] = height >> 8 & 255;
    buf[p++] = (global_palette !== null ? 128 : 0) | gp_num_colors_pow2;
    buf[p++] = background;
    buf[p++] = 0;
    if (global_palette !== null) {
      for (var i = 0, il = global_palette.length;i < il; ++i) {
        var rgb = global_palette[i];
        buf[p++] = rgb >> 16 & 255;
        buf[p++] = rgb >> 8 & 255;
        buf[p++] = rgb & 255;
      }
    }
    if (loop_count !== null) {
      if (loop_count < 0 || loop_count > 65535)
        throw new Error("Loop count invalid.");
      buf[p++] = 33;
      buf[p++] = 255;
      buf[p++] = 11;
      buf[p++] = 78;
      buf[p++] = 69;
      buf[p++] = 84;
      buf[p++] = 83;
      buf[p++] = 67;
      buf[p++] = 65;
      buf[p++] = 80;
      buf[p++] = 69;
      buf[p++] = 50;
      buf[p++] = 46;
      buf[p++] = 48;
      buf[p++] = 3;
      buf[p++] = 1;
      buf[p++] = loop_count & 255;
      buf[p++] = loop_count >> 8 & 255;
      buf[p++] = 0;
    }
    var ended = false;
    this.addFrame = function(x, y, w, h, indexed_pixels, opts) {
      if (ended === true) {
        --p;
        ended = false;
      }
      opts = opts === undefined ? {} : opts;
      if (x < 0 || y < 0 || x > 65535 || y > 65535)
        throw new Error("x/y invalid.");
      if (w <= 0 || h <= 0 || w > 65535 || h > 65535)
        throw new Error("Width/Height invalid.");
      if (indexed_pixels.length < w * h)
        throw new Error("Not enough pixels for the frame size.");
      var using_local_palette = true;
      var palette = opts.palette;
      if (palette === undefined || palette === null) {
        using_local_palette = false;
        palette = global_palette;
      }
      if (palette === undefined || palette === null)
        throw new Error("Must supply either a local or global palette.");
      var num_colors = check_palette_and_num_colors(palette);
      var min_code_size = 0;
      while (num_colors >>= 1)
        ++min_code_size;
      num_colors = 1 << min_code_size;
      var delay = opts.delay === undefined ? 0 : opts.delay;
      var disposal = opts.disposal === undefined ? 0 : opts.disposal;
      if (disposal < 0 || disposal > 3)
        throw new Error("Disposal out of range.");
      var use_transparency = false;
      var transparent_index = 0;
      if (opts.transparent !== undefined && opts.transparent !== null) {
        use_transparency = true;
        transparent_index = opts.transparent;
        if (transparent_index < 0 || transparent_index >= num_colors)
          throw new Error("Transparent color index.");
      }
      if (disposal !== 0 || use_transparency || delay !== 0) {
        buf[p++] = 33;
        buf[p++] = 249;
        buf[p++] = 4;
        buf[p++] = disposal << 2 | (use_transparency === true ? 1 : 0);
        buf[p++] = delay & 255;
        buf[p++] = delay >> 8 & 255;
        buf[p++] = transparent_index;
        buf[p++] = 0;
      }
      buf[p++] = 44;
      buf[p++] = x & 255;
      buf[p++] = x >> 8 & 255;
      buf[p++] = y & 255;
      buf[p++] = y >> 8 & 255;
      buf[p++] = w & 255;
      buf[p++] = w >> 8 & 255;
      buf[p++] = h & 255;
      buf[p++] = h >> 8 & 255;
      buf[p++] = using_local_palette === true ? 128 | min_code_size - 1 : 0;
      if (using_local_palette === true) {
        for (var i = 0, il = palette.length;i < il; ++i) {
          var rgb = palette[i];
          buf[p++] = rgb >> 16 & 255;
          buf[p++] = rgb >> 8 & 255;
          buf[p++] = rgb & 255;
        }
      }
      p = GifWriterOutputLZWCodeStream(buf, p, min_code_size < 2 ? 2 : min_code_size, indexed_pixels);
      return p;
    };
    this.end = function() {
      if (ended === false) {
        buf[p++] = 59;
        ended = true;
      }
      return p;
    };
    this.getOutputBuffer = function() {
      return buf;
    };
    this.setOutputBuffer = function(v) {
      buf = v;
    };
    this.getOutputBufferPosition = function() {
      return p;
    };
    this.setOutputBufferPosition = function(v) {
      p = v;
    };
  }
  function GifWriterOutputLZWCodeStream(buf, p, min_code_size, index_stream) {
    buf[p++] = min_code_size;
    var cur_subblock = p++;
    var clear_code = 1 << min_code_size;
    var code_mask = clear_code - 1;
    var eoi_code = clear_code + 1;
    var next_code = eoi_code + 1;
    var cur_code_size = min_code_size + 1;
    var cur_shift = 0;
    var cur = 0;
    function emit_bytes_to_buffer(bit_block_size) {
      while (cur_shift >= bit_block_size) {
        buf[p++] = cur & 255;
        cur >>= 8;
        cur_shift -= 8;
        if (p === cur_subblock + 256) {
          buf[cur_subblock] = 255;
          cur_subblock = p++;
        }
      }
    }
    function emit_code(c) {
      cur |= c << cur_shift;
      cur_shift += cur_code_size;
      emit_bytes_to_buffer(8);
    }
    var ib_code = index_stream[0] & code_mask;
    var code_table = {};
    emit_code(clear_code);
    for (var i = 1, il = index_stream.length;i < il; ++i) {
      var k = index_stream[i] & code_mask;
      var cur_key = ib_code << 8 | k;
      var cur_code = code_table[cur_key];
      if (cur_code === undefined) {
        cur |= ib_code << cur_shift;
        cur_shift += cur_code_size;
        while (cur_shift >= 8) {
          buf[p++] = cur & 255;
          cur >>= 8;
          cur_shift -= 8;
          if (p === cur_subblock + 256) {
            buf[cur_subblock] = 255;
            cur_subblock = p++;
          }
        }
        if (next_code === 4096) {
          emit_code(clear_code);
          next_code = eoi_code + 1;
          cur_code_size = min_code_size + 1;
          code_table = {};
        } else {
          if (next_code >= 1 << cur_code_size)
            ++cur_code_size;
          code_table[cur_key] = next_code++;
        }
        ib_code = k;
      } else {
        ib_code = cur_code;
      }
    }
    emit_code(ib_code);
    emit_code(eoi_code);
    emit_bytes_to_buffer(1);
    if (cur_subblock + 1 === p) {
      buf[cur_subblock] = 0;
    } else {
      buf[cur_subblock] = p - cur_subblock - 1;
      buf[p++] = 0;
    }
    return p;
  }
  function GifReader(buf) {
    var p = 0;
    if (buf[p++] !== 71 || buf[p++] !== 73 || buf[p++] !== 70 || buf[p++] !== 56 || (buf[p++] + 1 & 253) !== 56 || buf[p++] !== 97) {
      throw new Error("Invalid GIF 87a/89a header.");
    }
    var width = buf[p++] | buf[p++] << 8;
    var height = buf[p++] | buf[p++] << 8;
    var pf0 = buf[p++];
    var global_palette_flag = pf0 >> 7;
    var num_global_colors_pow2 = pf0 & 7;
    var num_global_colors = 1 << num_global_colors_pow2 + 1;
    var background = buf[p++];
    buf[p++];
    var global_palette_offset = null;
    var global_palette_size = null;
    if (global_palette_flag) {
      global_palette_offset = p;
      global_palette_size = num_global_colors;
      p += num_global_colors * 3;
    }
    var no_eof = true;
    var frames = [];
    var delay = 0;
    var transparent_index = null;
    var disposal = 0;
    var loop_count = null;
    this.width = width;
    this.height = height;
    while (no_eof && p < buf.length) {
      switch (buf[p++]) {
        case 33:
          switch (buf[p++]) {
            case 255:
              if (buf[p] !== 11 || buf[p + 1] == 78 && buf[p + 2] == 69 && buf[p + 3] == 84 && buf[p + 4] == 83 && buf[p + 5] == 67 && buf[p + 6] == 65 && buf[p + 7] == 80 && buf[p + 8] == 69 && buf[p + 9] == 50 && buf[p + 10] == 46 && buf[p + 11] == 48 && buf[p + 12] == 3 && buf[p + 13] == 1 && buf[p + 16] == 0) {
                p += 14;
                loop_count = buf[p++] | buf[p++] << 8;
                p++;
              } else {
                p += 12;
                while (true) {
                  var block_size = buf[p++];
                  if (!(block_size >= 0))
                    throw Error("Invalid block size");
                  if (block_size === 0)
                    break;
                  p += block_size;
                }
              }
              break;
            case 249:
              if (buf[p++] !== 4 || buf[p + 4] !== 0)
                throw new Error("Invalid graphics extension block.");
              var pf1 = buf[p++];
              delay = buf[p++] | buf[p++] << 8;
              transparent_index = buf[p++];
              if ((pf1 & 1) === 0)
                transparent_index = null;
              disposal = pf1 >> 2 & 7;
              p++;
              break;
            case 254:
              while (true) {
                var block_size = buf[p++];
                if (!(block_size >= 0))
                  throw Error("Invalid block size");
                if (block_size === 0)
                  break;
                p += block_size;
              }
              break;
            default:
              throw new Error("Unknown graphic control label: 0x" + buf[p - 1].toString(16));
          }
          break;
        case 44:
          var x = buf[p++] | buf[p++] << 8;
          var y = buf[p++] | buf[p++] << 8;
          var w = buf[p++] | buf[p++] << 8;
          var h = buf[p++] | buf[p++] << 8;
          var pf2 = buf[p++];
          var local_palette_flag = pf2 >> 7;
          var interlace_flag = pf2 >> 6 & 1;
          var num_local_colors_pow2 = pf2 & 7;
          var num_local_colors = 1 << num_local_colors_pow2 + 1;
          var palette_offset = global_palette_offset;
          var palette_size = global_palette_size;
          var has_local_palette = false;
          if (local_palette_flag) {
            var has_local_palette = true;
            palette_offset = p;
            palette_size = num_local_colors;
            p += num_local_colors * 3;
          }
          var data_offset = p;
          p++;
          while (true) {
            var block_size = buf[p++];
            if (!(block_size >= 0))
              throw Error("Invalid block size");
            if (block_size === 0)
              break;
            p += block_size;
          }
          frames.push({
            x,
            y,
            width: w,
            height: h,
            has_local_palette,
            palette_offset,
            palette_size,
            data_offset,
            data_length: p - data_offset,
            transparent_index,
            interlaced: !!interlace_flag,
            delay,
            disposal
          });
          break;
        case 59:
          no_eof = false;
          break;
        default:
          throw new Error("Unknown gif block: 0x" + buf[p - 1].toString(16));
          break;
      }
    }
    this.numFrames = function() {
      return frames.length;
    };
    this.loopCount = function() {
      return loop_count;
    };
    this.frameInfo = function(frame_num) {
      if (frame_num < 0 || frame_num >= frames.length)
        throw new Error("Frame index out of range.");
      return frames[frame_num];
    };
    this.decodeAndBlitFrameBGRA = function(frame_num, pixels) {
      var frame = this.frameInfo(frame_num);
      var num_pixels = frame.width * frame.height;
      var index_stream = new Uint8Array(num_pixels);
      GifReaderLZWOutputIndexStream(buf, frame.data_offset, index_stream, num_pixels);
      var palette_offset = frame.palette_offset;
      var trans = frame.transparent_index;
      if (trans === null)
        trans = 256;
      var framewidth = frame.width;
      var framestride = width - framewidth;
      var xleft = framewidth;
      var opbeg = (frame.y * width + frame.x) * 4;
      var opend = ((frame.y + frame.height) * width + frame.x) * 4;
      var op = opbeg;
      var scanstride = framestride * 4;
      if (frame.interlaced === true) {
        scanstride += width * 4 * 7;
      }
      var interlaceskip = 8;
      for (var i = 0, il = index_stream.length;i < il; ++i) {
        var index = index_stream[i];
        if (xleft === 0) {
          op += scanstride;
          xleft = framewidth;
          if (op >= opend) {
            scanstride = framestride * 4 + width * 4 * (interlaceskip - 1);
            op = opbeg + (framewidth + framestride) * (interlaceskip << 1);
            interlaceskip >>= 1;
          }
        }
        if (index === trans) {
          op += 4;
        } else {
          var r = buf[palette_offset + index * 3];
          var g = buf[palette_offset + index * 3 + 1];
          var b = buf[palette_offset + index * 3 + 2];
          pixels[op++] = b;
          pixels[op++] = g;
          pixels[op++] = r;
          pixels[op++] = 255;
        }
        --xleft;
      }
    };
    this.decodeAndBlitFrameRGBA = function(frame_num, pixels) {
      var frame = this.frameInfo(frame_num);
      var num_pixels = frame.width * frame.height;
      var index_stream = new Uint8Array(num_pixels);
      GifReaderLZWOutputIndexStream(buf, frame.data_offset, index_stream, num_pixels);
      var palette_offset = frame.palette_offset;
      var trans = frame.transparent_index;
      if (trans === null)
        trans = 256;
      var framewidth = frame.width;
      var framestride = width - framewidth;
      var xleft = framewidth;
      var opbeg = (frame.y * width + frame.x) * 4;
      var opend = ((frame.y + frame.height) * width + frame.x) * 4;
      var op = opbeg;
      var scanstride = framestride * 4;
      if (frame.interlaced === true) {
        scanstride += width * 4 * 7;
      }
      var interlaceskip = 8;
      for (var i = 0, il = index_stream.length;i < il; ++i) {
        var index = index_stream[i];
        if (xleft === 0) {
          op += scanstride;
          xleft = framewidth;
          if (op >= opend) {
            scanstride = framestride * 4 + width * 4 * (interlaceskip - 1);
            op = opbeg + (framewidth + framestride) * (interlaceskip << 1);
            interlaceskip >>= 1;
          }
        }
        if (index === trans) {
          op += 4;
        } else {
          var r = buf[palette_offset + index * 3];
          var g = buf[palette_offset + index * 3 + 1];
          var b = buf[palette_offset + index * 3 + 2];
          pixels[op++] = r;
          pixels[op++] = g;
          pixels[op++] = b;
          pixels[op++] = 255;
        }
        --xleft;
      }
    };
  }
  function GifReaderLZWOutputIndexStream(code_stream, p, output, output_length) {
    var min_code_size = code_stream[p++];
    var clear_code = 1 << min_code_size;
    var eoi_code = clear_code + 1;
    var next_code = eoi_code + 1;
    var cur_code_size = min_code_size + 1;
    var code_mask = (1 << cur_code_size) - 1;
    var cur_shift = 0;
    var cur = 0;
    var op = 0;
    var subblock_size = code_stream[p++];
    var code_table = new Int32Array(4096);
    var prev_code = null;
    while (true) {
      while (cur_shift < 16) {
        if (subblock_size === 0)
          break;
        cur |= code_stream[p++] << cur_shift;
        cur_shift += 8;
        if (subblock_size === 1) {
          subblock_size = code_stream[p++];
        } else {
          --subblock_size;
        }
      }
      if (cur_shift < cur_code_size)
        break;
      var code = cur & code_mask;
      cur >>= cur_code_size;
      cur_shift -= cur_code_size;
      if (code === clear_code) {
        next_code = eoi_code + 1;
        cur_code_size = min_code_size + 1;
        code_mask = (1 << cur_code_size) - 1;
        prev_code = null;
        continue;
      } else if (code === eoi_code) {
        break;
      }
      var chase_code = code < next_code ? code : prev_code;
      var chase_length = 0;
      var chase = chase_code;
      while (chase > clear_code) {
        chase = code_table[chase] >> 8;
        ++chase_length;
      }
      var k = chase;
      var op_end = op + chase_length + (chase_code !== code ? 1 : 0);
      if (op_end > output_length) {
        console.log("Warning, gif stream longer than expected.");
        return;
      }
      output[op++] = k;
      op += chase_length;
      var b = op;
      if (chase_code !== code)
        output[op++] = k;
      chase = chase_code;
      while (chase_length--) {
        chase = code_table[chase];
        output[--b] = chase & 255;
        chase >>= 8;
      }
      if (prev_code !== null && next_code < 4096) {
        code_table[next_code++] = prev_code << 8 | k;
        if (next_code >= code_mask + 1 && cur_code_size < 12) {
          ++cur_code_size;
          code_mask = code_mask << 1 | 1;
        }
      }
      prev_code = code;
    }
    if (op !== output_length) {
      console.log("Warning, gif stream shorter than expected.");
    }
    return output;
  }
  try {
    exports2.GifWriter = GifWriter;
    exports2.GifReader = GifReader;
  } catch (e) {}
});

// src/plugin/png.js
var require_png = __commonJS(function(exports2, module2) {
  var zlib = require("zlib");
  var SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  var CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0;n < 256; n++) {
      let c = n;
      for (let k = 0;k < 8; k++)
        c = c & 1 ? 3988292384 ^ c >>> 1 : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();
  function crc32(buffer) {
    let c = 4294967295;
    for (let i = 0;i < buffer.length; i++)
      c = CRC_TABLE[(c ^ buffer[i]) & 255] ^ c >>> 8;
    return (c ^ 4294967295) >>> 0;
  }
  function chunk(type, data) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length, 0);
    const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typeAndData), 0);
    return Buffer.concat([length, typeAndData, crc]);
  }
  function encodePngRgb(width, height, rgb, level) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
      throw new Error("PNG size is invalid");
    }
    const stride = width * 3;
    if (rgb.length < stride * height)
      throw new Error("PNG pixel buffer is too short");
    const raw = Buffer.allocUnsafe((stride + 1) * height);
    for (let y = 0;y < height; y++) {
      const dst = y * (stride + 1);
      raw[dst] = 0;
      const src = y * stride;
      for (let i = 0;i < stride; i++)
        raw[dst + 1 + i] = rgb[src + i];
    }
    const compressed = zlib.deflateSync(raw, { level: level === undefined ? 6 : level });
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    return Buffer.concat([
      SIGNATURE,
      chunk("IHDR", ihdr),
      chunk("IDAT", compressed),
      chunk("IEND", Buffer.alloc(0))
    ]);
  }
  module2.exports = { encodePngRgb, crc32 };
});

// src/plugin/gif-engine.js
var require_gif_engine = __commonJS(function(exports2, module2) {
  var { GifReader } = require_omggif();
  var { encodePngRgb } = require_png();
  var LIMITS = Object.freeze({
    maxSourceBytes: 32 * 1024 * 1024,
    maxDimension: 2048,
    maxFrames: 240,
    maxPixelsTotal: 240 * 1000 * 1000,
    maxCacheBytes: 160 * 1024 * 1024,
    minTile: 48,
    maxTile: 192,
    defaultTile: 144,
    cols: 5,
    rows: 3,
    gapRatio: 56 / 144,
    speeds: Object.freeze([0.5, 0.75, 1, 1.25, 1.5, 2]),
    minDelayMs: 33
  });

  class GifError extends Error {
    constructor(code, message) {
      super(message);
      this.name = "GifError";
      this.code = code;
    }
  }

  class CancelledError extends Error {
    constructor() {
      super("Cancelled");
      this.name = "CancelledError";
      this.cancelled = true;
      this.code = "cancelled";
    }
  }
  function normalizeOptions(input) {
    const src = input && typeof input === "object" ? input : {};
    const speed = Number(src.speed);
    return {
      fit: src.fit === "fit" ? "fit" : "fill",
      gaps: src.gaps === undefined ? true : !!src.gaps,
      speed: LIMITS.speeds.includes(speed) ? speed : 1
    };
  }
  function normalizeDelay(delayCs) {
    const cs = Number(delayCs) || 0;
    let ms = cs <= 1 ? 100 : cs * 10;
    if (!Number.isFinite(ms))
      ms = 100;
    return Math.max(LIMITS.minDelayMs, Math.min(60000, Math.round(ms)));
  }
  function speedDelay(baseDelayMs, speed) {
    const s = LIMITS.speeds.includes(Number(speed)) ? Number(speed) : 1;
    return Math.max(LIMITS.minDelayMs, Math.round(baseDelayMs / s));
  }
  function isGifBuffer(buffer) {
    return Buffer.isBuffer(buffer) && buffer.length >= 14 && buffer[0] === 71 && buffer[1] === 73 && buffer[2] === 70 && buffer[3] === 56 && (buffer[4] === 55 || buffer[4] === 57) && buffer[5] === 97;
  }
  function formatBytes(bytes) {
    if (bytes >= 1024 * 1024)
      return (bytes / (1024 * 1024)).toFixed(1) + " MB";
    if (bytes >= 1024)
      return Math.round(bytes / 1024) + " KB";
    return bytes + " B";
  }
  function inspectGif(buffer) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new GifError("empty", "The GIF file is empty.");
    }
    if (buffer.length > LIMITS.maxSourceBytes) {
      throw new GifError("too_large", `This GIF is ${formatBytes(buffer.length)}. The maximum is 32 MB.`);
    }
    if (!isGifBuffer(buffer)) {
      throw new GifError("not_gif", "This file is not a GIF. Choose a .gif file.");
    }
    let reader;
    try {
      reader = new GifReader(buffer);
    } catch (_) {
      throw new GifError("corrupt", "This GIF is damaged or uses a format the plugin cannot read.");
    }
    const width = Number(reader.width);
    const height = Number(reader.height);
    const frameCount = Number(reader.numFrames());
    if (!width || !height) {
      throw new GifError("corrupt", "This GIF has no picture size.");
    }
    if (width > LIMITS.maxDimension || height > LIMITS.maxDimension) {
      throw new GifError("too_big", `This GIF is ${width} × ${height} pixels. The maximum is 2048 × 2048.`);
    }
    if (!frameCount) {
      throw new GifError("no_frames", "This GIF has no frames.");
    }
    if (frameCount > LIMITS.maxFrames) {
      throw new GifError("too_many_frames", `This GIF has ${frameCount} frames. The maximum is ${LIMITS.maxFrames}.`);
    }
    if (width * height * frameCount > LIMITS.maxPixelsTotal) {
      throw new GifError("too_much_work", `This GIF is too large to prepare (${frameCount} frames at ${width} × ${height}). Try a smaller or shorter GIF.`);
    }
    return {
      width,
      height,
      frameCount,
      loopCount: typeof reader.loopCount === "function" ? reader.loopCount() : null,
      reader
    };
  }
  async function* iterateCompositeFrames(reader, width, height, hooks) {
    const frameCount = reader.numFrames();
    const canvas = new Uint8Array(width * height * 4);
    let previousCanvas = null;
    let previousInfo = null;
    for (let index = 0;index < frameCount; index++) {
      if (hooks && hooks.isCancelled && hooks.isCancelled())
        throw new CancelledError;
      if (previousInfo) {
        if (previousInfo.disposal === 2) {
          clearRect(canvas, width, height, previousInfo.x, previousInfo.y, previousInfo.width, previousInfo.height);
        } else if (previousInfo.disposal === 3 && previousCanvas) {
          canvas.set(previousCanvas);
          previousCanvas = null;
        }
      }
      const info = reader.frameInfo(index);
      if (info.disposal === 3)
        previousCanvas = canvas.slice();
      try {
        reader.decodeAndBlitFrameRGBA(index, canvas);
      } catch (_) {
        throw new GifError("corrupt_frame", `Frame ${index + 1} of this GIF could not be read. The GIF may be damaged.`);
      }
      yield {
        canvas,
        info,
        index,
        baseDelayMs: normalizeDelay(info.delay)
      };
      previousInfo = info;
    }
  }
  function clearRect(canvas, canvasWidth, canvasHeight, x, y, w, h) {
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(canvasWidth, x + w);
    const y1 = Math.min(canvasHeight, y + h);
    if (x1 <= x0)
      return;
    for (let row = y0;row < y1; row++) {
      canvas.fill(0, (row * canvasWidth + x0) * 4, (row * canvasWidth + x1) * 4);
    }
  }
  function clampInt(value, min, max, fallback) {
    const n = Number(value);
    if (!Number.isFinite(n))
      return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
  }
  function buildPanel(opts) {
    const o = opts || {};
    const cols = clampInt(o.cols, 1, 8, LIMITS.cols);
    const rows = clampInt(o.rows, 1, 8, LIMITS.rows);
    const tileSize = clampInt(o.tileSize, LIMITS.minTile, LIMITS.maxTile, LIMITS.defaultTile);
    const gaps = o.gaps === undefined ? true : !!o.gaps;
    const gapRatio = gaps ? Math.max(0, Number(o.gapRatio) || LIMITS.gapRatio) : 0;
    const pitch = tileSize * (1 + gapRatio);
    const panelW = Math.round((cols - 1) * pitch + tileSize);
    const panelH = Math.round((rows - 1) * pitch + tileSize);
    const tiles = [];
    for (let row = 0;row < rows; row++) {
      for (let col = 0;col < cols; col++) {
        tiles.push({
          col,
          row,
          x: Math.round(col * pitch),
          y: Math.round(row * pitch),
          size: tileSize
        });
      }
    }
    return {
      cols,
      rows,
      tileSize,
      gaps,
      gapRatio,
      pitch,
      panelW,
      panelH,
      tiles,
      index: (col, row) => row >= 0 && row < rows && col >= 0 && col < cols ? row * cols + col : -1
    };
  }
  function buildAxisMap(start, count, scale, offset, srcSize) {
    const i0 = new Int32Array(count);
    const i1 = new Int32Array(count);
    const weight = new Float32Array(count);
    const valid = new Uint8Array(count);
    for (let k = 0;k < count; k++) {
      const destCenter = start + k + 0.5;
      let s = (destCenter - offset) / scale - 0.5;
      if (s < -0.5 || s > srcSize - 0.5)
        continue;
      valid[k] = 1;
      if (s < 0)
        s = 0;
      if (s > srcSize - 1)
        s = srcSize - 1;
      const a = Math.floor(s);
      i0[k] = a;
      i1[k] = Math.min(a + 1, srcSize - 1);
      weight[k] = s - a;
    }
    return { i0, i1, weight, valid };
  }
  function buildSampler(panel, srcW, srcH, fit) {
    const mode = fit === "fit" ? "fit" : "fill";
    const scale = mode === "fit" ? Math.min(panel.panelW / srcW, panel.panelH / srcH) : Math.max(panel.panelW / srcW, panel.panelH / srcH);
    const drawW = srcW * scale;
    const drawH = srcH * scale;
    const offX = (panel.panelW - drawW) / 2;
    const offY = (panel.panelH - drawH) / 2;
    const cols = [];
    for (let col = 0;col < panel.cols; col++) {
      const tile = panel.tiles[col];
      cols.push(buildAxisMap(tile.x, panel.tileSize, scale, offX, srcW));
    }
    const rows = [];
    for (let row = 0;row < panel.rows; row++) {
      const tile = panel.tiles[row * panel.cols];
      rows.push(buildAxisMap(tile.y, panel.tileSize, scale, offY, srcH));
    }
    return { mode, srcW, srcH, scale, drawW, drawH, offX, offY, cols, rows };
  }
  function renderTile(rgba, srcW, xMap, yMap, size, out) {
    const xI0 = xMap.i0;
    const xI1 = xMap.i1;
    const xW = xMap.weight;
    const xValid = xMap.valid;
    const yI0 = yMap.i0;
    const yI1 = yMap.i1;
    const yW = yMap.weight;
    const yValid = yMap.valid;
    const rowBytes = srcW * 4;
    for (let py = 0;py < size; py++) {
      const outRow = py * size * 3;
      if (!yValid[py])
        continue;
      const wy = yW[py];
      const wy0 = 1 - wy;
      const r0 = yI0[py] * rowBytes;
      const r1 = yI1[py] * rowBytes;
      for (let px = 0;px < size; px++) {
        if (!xValid[px])
          continue;
        const wx = xW[px];
        const wx0 = 1 - wx;
        const x0 = xI0[px] * 4;
        const x1 = xI1[px] * 4;
        const a00 = r0 + x0;
        const a10 = r0 + x1;
        const a01 = r1 + x0;
        const a11 = r1 + x1;
        const w00 = wx0 * wy0;
        const w10 = wx * wy0;
        const w01 = wx0 * wy;
        const w11 = wx * wy;
        const alpha = rgba[a00 + 3] * w00 + rgba[a10 + 3] * w10 + rgba[a01 + 3] * w01 + rgba[a11 + 3] * w11;
        if (alpha <= 0.5)
          continue;
        const r = rgba[a00] * w00 + rgba[a10] * w10 + rgba[a01] * w01 + rgba[a11] * w11;
        const g = rgba[a00 + 1] * w00 + rgba[a10 + 1] * w10 + rgba[a01 + 1] * w01 + rgba[a11 + 1] * w11;
        const b = rgba[a00 + 2] * w00 + rgba[a10 + 2] * w10 + rgba[a01 + 2] * w01 + rgba[a11 + 2] * w11;
        const k = alpha / 255;
        const o = outRow + px * 3;
        out[o] = Math.min(255, Math.round(r * k));
        out[o + 1] = Math.min(255, Math.round(g * k));
        out[o + 2] = Math.min(255, Math.round(b * k));
      }
    }
  }
  function tileRgbaFrame(rgba, srcW, sampler, panel, buildOptions) {
    const tileCount = panel.tiles.length;
    const tiles = new Array(tileCount);
    const wantPanel = !!(buildOptions && buildOptions.panelImage);
    const panelRgb = wantPanel ? new Uint8Array(panel.panelW * panel.panelH * 3) : null;
    let bytes = 0;
    for (let t = 0;t < tileCount; t++) {
      const tile = panel.tiles[t];
      const rgb = new Uint8Array(tile.size * tile.size * 3);
      renderTile(rgba, srcW, sampler.cols[tile.col], sampler.rows[tile.row], tile.size, rgb);
      if (panelRgb) {
        const rowBytes = tile.size * 3;
        for (let py = 0;py < tile.size; py++) {
          const dst = ((tile.y + py) * panel.panelW + tile.x) * 3;
          const src = py * rowBytes;
          panelRgb.set(rgb.subarray(src, src + rowBytes), dst);
        }
      }
      const png = encodePngRgb(tile.size, tile.size, rgb, 6);
      const url = "data:image/png;base64," + png.toString("base64");
      bytes += url.length;
      tiles[t] = url;
    }
    let panelImage = "";
    if (panelRgb) {
      const png = encodePngRgb(panel.panelW, panel.panelH, panelRgb, 1);
      panelImage = "data:image/png;base64," + png.toString("base64");
      bytes += panelImage.length;
    }
    return { tiles, bytes, panelImage };
  }
  async function buildFrames(buffer, rawOptions, layout, hooks, buildOptions) {
    const options = normalizeOptions(rawOptions);
    const inspect = inspectGif(buffer);
    const { reader, width, height, frameCount } = inspect;
    const l = layout || {};
    const panel = buildPanel({
      cols: l.cols === undefined ? LIMITS.cols : l.cols,
      rows: l.rows === undefined ? LIMITS.rows : l.rows,
      tileSize: l.tileSize === undefined ? LIMITS.defaultTile : l.tileSize,
      gaps: options.gaps
    });
    const sampler = buildSampler(panel, width, height, options.fit);
    const frames = [];
    let cacheBytes = 0;
    let durationMs = 0;
    let processed = 0;
    for await (const composite of iterateCompositeFrames(reader, width, height, hooks)) {
      const { canvas, index, baseDelayMs } = composite;
      const delayMs = speedDelay(baseDelayMs, options.speed);
      const { tiles, bytes, panelImage } = tileRgbaFrame(canvas, width, sampler, panel, buildOptions);
      cacheBytes += bytes;
      if (cacheBytes > LIMITS.maxCacheBytes) {
        throw new GifError("too_much_memory", "This GIF has too much detail to prepare. Try a smaller size, fewer frames, or a shorter loop.");
      }
      const frame = { tiles, delayMs, baseDelayMs };
      if (panelImage)
        frame.panelImage = panelImage;
      frames.push(frame);
      durationMs += delayMs;
      processed = index + 1;
      if (hooks && hooks.onProgress)
        hooks.onProgress(processed / frameCount);
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (!frames.length)
      throw new GifError("no_frames", "This GIF has no frames.");
    return {
      kind: "gif",
      format: "gif",
      width,
      height,
      loopCount: inspect.loopCount,
      frameCount,
      panel,
      frames,
      durationMs,
      sourceBytes: buffer.length,
      cacheBytes,
      options: { fit: options.fit, gaps: options.gaps, speed: options.speed }
    };
  }
  module2.exports = {
    LIMITS,
    GifError,
    CancelledError,
    normalizeOptions,
    normalizeDelay,
    speedDelay,
    isGifBuffer,
    formatBytes,
    inspectGif,
    iterateCompositeFrames,
    buildPanel,
    buildSampler,
    renderTile,
    tileRgbaFrame,
    buildFrames
  };
});

// node_modules/pngjs/lib/chunkstream.js
var require_chunkstream = __commonJS(function(exports2, module2) {
  var util = require("util");
  var Stream = require("stream");
  var ChunkStream = module2.exports = function() {
    Stream.call(this);
    this._buffers = [];
    this._buffered = 0;
    this._reads = [];
    this._paused = false;
    this._encoding = "utf8";
    this.writable = true;
  };
  util.inherits(ChunkStream, Stream);
  ChunkStream.prototype.read = function(length, callback) {
    this._reads.push({
      length: Math.abs(length),
      allowLess: length < 0,
      func: callback
    });
    process.nextTick(function() {
      this._process();
      if (this._paused && this._reads && this._reads.length > 0) {
        this._paused = false;
        this.emit("drain");
      }
    }.bind(this));
  };
  ChunkStream.prototype.write = function(data, encoding) {
    if (!this.writable) {
      this.emit("error", new Error("Stream not writable"));
      return false;
    }
    let dataBuffer;
    if (Buffer.isBuffer(data)) {
      dataBuffer = data;
    } else {
      dataBuffer = Buffer.from(data, encoding || this._encoding);
    }
    this._buffers.push(dataBuffer);
    this._buffered += dataBuffer.length;
    this._process();
    if (this._reads && this._reads.length === 0) {
      this._paused = true;
    }
    return this.writable && !this._paused;
  };
  ChunkStream.prototype.end = function(data, encoding) {
    if (data) {
      this.write(data, encoding);
    }
    this.writable = false;
    if (!this._buffers) {
      return;
    }
    if (this._buffers.length === 0) {
      this._end();
    } else {
      this._buffers.push(null);
      this._process();
    }
  };
  ChunkStream.prototype.destroySoon = ChunkStream.prototype.end;
  ChunkStream.prototype._end = function() {
    if (this._reads.length > 0) {
      this.emit("error", new Error("Unexpected end of input"));
    }
    this.destroy();
  };
  ChunkStream.prototype.destroy = function() {
    if (!this._buffers) {
      return;
    }
    this.writable = false;
    this._reads = null;
    this._buffers = null;
    this.emit("close");
  };
  ChunkStream.prototype._processReadAllowingLess = function(read) {
    this._reads.shift();
    let smallerBuf = this._buffers[0];
    if (smallerBuf.length > read.length) {
      this._buffered -= read.length;
      this._buffers[0] = smallerBuf.slice(read.length);
      read.func.call(this, smallerBuf.slice(0, read.length));
    } else {
      this._buffered -= smallerBuf.length;
      this._buffers.shift();
      read.func.call(this, smallerBuf);
    }
  };
  ChunkStream.prototype._processRead = function(read) {
    this._reads.shift();
    let pos = 0;
    let count = 0;
    let data = Buffer.alloc(read.length);
    while (pos < read.length) {
      let buf = this._buffers[count++];
      let len = Math.min(buf.length, read.length - pos);
      buf.copy(data, pos, 0, len);
      pos += len;
      if (len !== buf.length) {
        this._buffers[--count] = buf.slice(len);
      }
    }
    if (count > 0) {
      this._buffers.splice(0, count);
    }
    this._buffered -= read.length;
    read.func.call(this, data);
  };
  ChunkStream.prototype._process = function() {
    try {
      while (this._buffered > 0 && this._reads && this._reads.length > 0) {
        let read = this._reads[0];
        if (read.allowLess) {
          this._processReadAllowingLess(read);
        } else if (this._buffered >= read.length) {
          this._processRead(read);
        } else {
          break;
        }
      }
      if (this._buffers && !this.writable) {
        this._end();
      }
    } catch (ex) {
      this.emit("error", ex);
    }
  };
});

// node_modules/pngjs/lib/interlace.js
var require_interlace = __commonJS(function(exports2) {
  var imagePasses = [
    {
      x: [0],
      y: [0]
    },
    {
      x: [4],
      y: [0]
    },
    {
      x: [0, 4],
      y: [4]
    },
    {
      x: [2, 6],
      y: [0, 4]
    },
    {
      x: [0, 2, 4, 6],
      y: [2, 6]
    },
    {
      x: [1, 3, 5, 7],
      y: [0, 2, 4, 6]
    },
    {
      x: [0, 1, 2, 3, 4, 5, 6, 7],
      y: [1, 3, 5, 7]
    }
  ];
  exports2.getImagePasses = function(width, height) {
    let images = [];
    let xLeftOver = width % 8;
    let yLeftOver = height % 8;
    let xRepeats = (width - xLeftOver) / 8;
    let yRepeats = (height - yLeftOver) / 8;
    for (let i = 0;i < imagePasses.length; i++) {
      let pass = imagePasses[i];
      let passWidth = xRepeats * pass.x.length;
      let passHeight = yRepeats * pass.y.length;
      for (let j = 0;j < pass.x.length; j++) {
        if (pass.x[j] < xLeftOver) {
          passWidth++;
        } else {
          break;
        }
      }
      for (let j = 0;j < pass.y.length; j++) {
        if (pass.y[j] < yLeftOver) {
          passHeight++;
        } else {
          break;
        }
      }
      if (passWidth > 0 && passHeight > 0) {
        images.push({ width: passWidth, height: passHeight, index: i });
      }
    }
    return images;
  };
  exports2.getInterlaceIterator = function(width) {
    return function(x, y, pass) {
      let outerXLeftOver = x % imagePasses[pass].x.length;
      let outerX = (x - outerXLeftOver) / imagePasses[pass].x.length * 8 + imagePasses[pass].x[outerXLeftOver];
      let outerYLeftOver = y % imagePasses[pass].y.length;
      let outerY = (y - outerYLeftOver) / imagePasses[pass].y.length * 8 + imagePasses[pass].y[outerYLeftOver];
      return outerX * 4 + outerY * width * 4;
    };
  };
});

// node_modules/pngjs/lib/paeth-predictor.js
var require_paeth_predictor = __commonJS(function(exports2, module2) {
  module2.exports = function paethPredictor(left, above, upLeft) {
    let paeth = left + above - upLeft;
    let pLeft = Math.abs(paeth - left);
    let pAbove = Math.abs(paeth - above);
    let pUpLeft = Math.abs(paeth - upLeft);
    if (pLeft <= pAbove && pLeft <= pUpLeft) {
      return left;
    }
    if (pAbove <= pUpLeft) {
      return above;
    }
    return upLeft;
  };
});

// node_modules/pngjs/lib/filter-parse.js
var require_filter_parse = __commonJS(function(exports2, module2) {
  var interlaceUtils = require_interlace();
  var paethPredictor = require_paeth_predictor();
  function getByteWidth(width, bpp, depth) {
    let byteWidth = width * bpp;
    if (depth !== 8) {
      byteWidth = Math.ceil(byteWidth / (8 / depth));
    }
    return byteWidth;
  }
  var Filter = module2.exports = function(bitmapInfo, dependencies) {
    let width = bitmapInfo.width;
    let height = bitmapInfo.height;
    let interlace = bitmapInfo.interlace;
    let bpp = bitmapInfo.bpp;
    let depth = bitmapInfo.depth;
    this.read = dependencies.read;
    this.write = dependencies.write;
    this.complete = dependencies.complete;
    this._imageIndex = 0;
    this._images = [];
    if (interlace) {
      let passes = interlaceUtils.getImagePasses(width, height);
      for (let i = 0;i < passes.length; i++) {
        this._images.push({
          byteWidth: getByteWidth(passes[i].width, bpp, depth),
          height: passes[i].height,
          lineIndex: 0
        });
      }
    } else {
      this._images.push({
        byteWidth: getByteWidth(width, bpp, depth),
        height,
        lineIndex: 0
      });
    }
    if (depth === 8) {
      this._xComparison = bpp;
    } else if (depth === 16) {
      this._xComparison = bpp * 2;
    } else {
      this._xComparison = 1;
    }
  };
  Filter.prototype.start = function() {
    this.read(this._images[this._imageIndex].byteWidth + 1, this._reverseFilterLine.bind(this));
  };
  Filter.prototype._unFilterType1 = function(rawData, unfilteredLine, byteWidth) {
    let xComparison = this._xComparison;
    let xBiggerThan = xComparison - 1;
    for (let x = 0;x < byteWidth; x++) {
      let rawByte = rawData[1 + x];
      let f1Left = x > xBiggerThan ? unfilteredLine[x - xComparison] : 0;
      unfilteredLine[x] = rawByte + f1Left;
    }
  };
  Filter.prototype._unFilterType2 = function(rawData, unfilteredLine, byteWidth) {
    let lastLine = this._lastLine;
    for (let x = 0;x < byteWidth; x++) {
      let rawByte = rawData[1 + x];
      let f2Up = lastLine ? lastLine[x] : 0;
      unfilteredLine[x] = rawByte + f2Up;
    }
  };
  Filter.prototype._unFilterType3 = function(rawData, unfilteredLine, byteWidth) {
    let xComparison = this._xComparison;
    let xBiggerThan = xComparison - 1;
    let lastLine = this._lastLine;
    for (let x = 0;x < byteWidth; x++) {
      let rawByte = rawData[1 + x];
      let f3Up = lastLine ? lastLine[x] : 0;
      let f3Left = x > xBiggerThan ? unfilteredLine[x - xComparison] : 0;
      let f3Add = Math.floor((f3Left + f3Up) / 2);
      unfilteredLine[x] = rawByte + f3Add;
    }
  };
  Filter.prototype._unFilterType4 = function(rawData, unfilteredLine, byteWidth) {
    let xComparison = this._xComparison;
    let xBiggerThan = xComparison - 1;
    let lastLine = this._lastLine;
    for (let x = 0;x < byteWidth; x++) {
      let rawByte = rawData[1 + x];
      let f4Up = lastLine ? lastLine[x] : 0;
      let f4Left = x > xBiggerThan ? unfilteredLine[x - xComparison] : 0;
      let f4UpLeft = x > xBiggerThan && lastLine ? lastLine[x - xComparison] : 0;
      let f4Add = paethPredictor(f4Left, f4Up, f4UpLeft);
      unfilteredLine[x] = rawByte + f4Add;
    }
  };
  Filter.prototype._reverseFilterLine = function(rawData) {
    let filter = rawData[0];
    let unfilteredLine;
    let currentImage = this._images[this._imageIndex];
    let byteWidth = currentImage.byteWidth;
    if (filter === 0) {
      unfilteredLine = rawData.slice(1, byteWidth + 1);
    } else {
      unfilteredLine = Buffer.alloc(byteWidth);
      switch (filter) {
        case 1:
          this._unFilterType1(rawData, unfilteredLine, byteWidth);
          break;
        case 2:
          this._unFilterType2(rawData, unfilteredLine, byteWidth);
          break;
        case 3:
          this._unFilterType3(rawData, unfilteredLine, byteWidth);
          break;
        case 4:
          this._unFilterType4(rawData, unfilteredLine, byteWidth);
          break;
        default:
          throw new Error("Unrecognised filter type - " + filter);
      }
    }
    this.write(unfilteredLine);
    currentImage.lineIndex++;
    if (currentImage.lineIndex >= currentImage.height) {
      this._lastLine = null;
      this._imageIndex++;
      currentImage = this._images[this._imageIndex];
    } else {
      this._lastLine = unfilteredLine;
    }
    if (currentImage) {
      this.read(currentImage.byteWidth + 1, this._reverseFilterLine.bind(this));
    } else {
      this._lastLine = null;
      this.complete();
    }
  };
});

// node_modules/pngjs/lib/filter-parse-async.js
var require_filter_parse_async = __commonJS(function(exports2, module2) {
  var util = require("util");
  var ChunkStream = require_chunkstream();
  var Filter = require_filter_parse();
  var FilterAsync = module2.exports = function(bitmapInfo) {
    ChunkStream.call(this);
    let buffers = [];
    let that = this;
    this._filter = new Filter(bitmapInfo, {
      read: this.read.bind(this),
      write: function(buffer) {
        buffers.push(buffer);
      },
      complete: function() {
        that.emit("complete", Buffer.concat(buffers));
      }
    });
    this._filter.start();
  };
  util.inherits(FilterAsync, ChunkStream);
});

// node_modules/pngjs/lib/constants.js
var require_constants = __commonJS(function(exports2, module2) {
  module2.exports = {
    PNG_SIGNATURE: [137, 80, 78, 71, 13, 10, 26, 10],
    TYPE_IHDR: 1229472850,
    TYPE_IEND: 1229278788,
    TYPE_IDAT: 1229209940,
    TYPE_PLTE: 1347179589,
    TYPE_tRNS: 1951551059,
    TYPE_gAMA: 1732332865,
    COLORTYPE_GRAYSCALE: 0,
    COLORTYPE_PALETTE: 1,
    COLORTYPE_COLOR: 2,
    COLORTYPE_ALPHA: 4,
    COLORTYPE_PALETTE_COLOR: 3,
    COLORTYPE_COLOR_ALPHA: 6,
    COLORTYPE_TO_BPP_MAP: {
      0: 1,
      2: 3,
      3: 1,
      4: 2,
      6: 4
    },
    GAMMA_DIVISION: 1e5
  };
});

// node_modules/pngjs/lib/crc.js
var require_crc = __commonJS(function(exports2, module2) {
  var crcTable = [];
  (function() {
    for (let i = 0;i < 256; i++) {
      let currentCrc = i;
      for (let j = 0;j < 8; j++) {
        if (currentCrc & 1) {
          currentCrc = 3988292384 ^ currentCrc >>> 1;
        } else {
          currentCrc = currentCrc >>> 1;
        }
      }
      crcTable[i] = currentCrc;
    }
  })();
  var CrcCalculator = module2.exports = function() {
    this._crc = -1;
  };
  CrcCalculator.prototype.write = function(data) {
    for (let i = 0;i < data.length; i++) {
      this._crc = crcTable[(this._crc ^ data[i]) & 255] ^ this._crc >>> 8;
    }
    return true;
  };
  CrcCalculator.prototype.crc32 = function() {
    return this._crc ^ -1;
  };
  CrcCalculator.crc32 = function(buf) {
    let crc = -1;
    for (let i = 0;i < buf.length; i++) {
      crc = crcTable[(crc ^ buf[i]) & 255] ^ crc >>> 8;
    }
    return crc ^ -1;
  };
});

// node_modules/pngjs/lib/parser.js
var require_parser = __commonJS(function(exports2, module2) {
  var constants = require_constants();
  var CrcCalculator = require_crc();
  var Parser = module2.exports = function(options, dependencies) {
    this._options = options;
    options.checkCRC = options.checkCRC !== false;
    this._hasIHDR = false;
    this._hasIEND = false;
    this._emittedHeadersFinished = false;
    this._palette = [];
    this._colorType = 0;
    this._chunks = {};
    this._chunks[constants.TYPE_IHDR] = this._handleIHDR.bind(this);
    this._chunks[constants.TYPE_IEND] = this._handleIEND.bind(this);
    this._chunks[constants.TYPE_IDAT] = this._handleIDAT.bind(this);
    this._chunks[constants.TYPE_PLTE] = this._handlePLTE.bind(this);
    this._chunks[constants.TYPE_tRNS] = this._handleTRNS.bind(this);
    this._chunks[constants.TYPE_gAMA] = this._handleGAMA.bind(this);
    this.read = dependencies.read;
    this.error = dependencies.error;
    this.metadata = dependencies.metadata;
    this.gamma = dependencies.gamma;
    this.transColor = dependencies.transColor;
    this.palette = dependencies.palette;
    this.parsed = dependencies.parsed;
    this.inflateData = dependencies.inflateData;
    this.finished = dependencies.finished;
    this.simpleTransparency = dependencies.simpleTransparency;
    this.headersFinished = dependencies.headersFinished || function() {};
  };
  Parser.prototype.start = function() {
    this.read(constants.PNG_SIGNATURE.length, this._parseSignature.bind(this));
  };
  Parser.prototype._parseSignature = function(data) {
    let signature = constants.PNG_SIGNATURE;
    for (let i = 0;i < signature.length; i++) {
      if (data[i] !== signature[i]) {
        this.error(new Error("Invalid file signature"));
        return;
      }
    }
    this.read(8, this._parseChunkBegin.bind(this));
  };
  Parser.prototype._parseChunkBegin = function(data) {
    let length = data.readUInt32BE(0);
    let type = data.readUInt32BE(4);
    let name = "";
    for (let i = 4;i < 8; i++) {
      name += String.fromCharCode(data[i]);
    }
    let ancillary = Boolean(data[4] & 32);
    if (!this._hasIHDR && type !== constants.TYPE_IHDR) {
      this.error(new Error("Expected IHDR on beggining"));
      return;
    }
    this._crc = new CrcCalculator;
    this._crc.write(Buffer.from(name));
    if (this._chunks[type]) {
      return this._chunks[type](length);
    }
    if (!ancillary) {
      this.error(new Error("Unsupported critical chunk type " + name));
      return;
    }
    this.read(length + 4, this._skipChunk.bind(this));
  };
  Parser.prototype._skipChunk = function() {
    this.read(8, this._parseChunkBegin.bind(this));
  };
  Parser.prototype._handleChunkEnd = function() {
    this.read(4, this._parseChunkEnd.bind(this));
  };
  Parser.prototype._parseChunkEnd = function(data) {
    let fileCrc = data.readInt32BE(0);
    let calcCrc = this._crc.crc32();
    if (this._options.checkCRC && calcCrc !== fileCrc) {
      this.error(new Error("Crc error - " + fileCrc + " - " + calcCrc));
      return;
    }
    if (!this._hasIEND) {
      this.read(8, this._parseChunkBegin.bind(this));
    }
  };
  Parser.prototype._handleIHDR = function(length) {
    this.read(length, this._parseIHDR.bind(this));
  };
  Parser.prototype._parseIHDR = function(data) {
    this._crc.write(data);
    let width = data.readUInt32BE(0);
    let height = data.readUInt32BE(4);
    let depth = data[8];
    let colorType = data[9];
    let compr = data[10];
    let filter = data[11];
    let interlace = data[12];
    if (depth !== 8 && depth !== 4 && depth !== 2 && depth !== 1 && depth !== 16) {
      this.error(new Error("Unsupported bit depth " + depth));
      return;
    }
    if (!(colorType in constants.COLORTYPE_TO_BPP_MAP)) {
      this.error(new Error("Unsupported color type"));
      return;
    }
    if (compr !== 0) {
      this.error(new Error("Unsupported compression method"));
      return;
    }
    if (filter !== 0) {
      this.error(new Error("Unsupported filter method"));
      return;
    }
    if (interlace !== 0 && interlace !== 1) {
      this.error(new Error("Unsupported interlace method"));
      return;
    }
    this._colorType = colorType;
    let bpp = constants.COLORTYPE_TO_BPP_MAP[this._colorType];
    this._hasIHDR = true;
    this.metadata({
      width,
      height,
      depth,
      interlace: Boolean(interlace),
      palette: Boolean(colorType & constants.COLORTYPE_PALETTE),
      color: Boolean(colorType & constants.COLORTYPE_COLOR),
      alpha: Boolean(colorType & constants.COLORTYPE_ALPHA),
      bpp,
      colorType
    });
    this._handleChunkEnd();
  };
  Parser.prototype._handlePLTE = function(length) {
    this.read(length, this._parsePLTE.bind(this));
  };
  Parser.prototype._parsePLTE = function(data) {
    this._crc.write(data);
    let entries = Math.floor(data.length / 3);
    for (let i = 0;i < entries; i++) {
      this._palette.push([data[i * 3], data[i * 3 + 1], data[i * 3 + 2], 255]);
    }
    this.palette(this._palette);
    this._handleChunkEnd();
  };
  Parser.prototype._handleTRNS = function(length) {
    this.simpleTransparency();
    this.read(length, this._parseTRNS.bind(this));
  };
  Parser.prototype._parseTRNS = function(data) {
    this._crc.write(data);
    if (this._colorType === constants.COLORTYPE_PALETTE_COLOR) {
      if (this._palette.length === 0) {
        this.error(new Error("Transparency chunk must be after palette"));
        return;
      }
      if (data.length > this._palette.length) {
        this.error(new Error("More transparent colors than palette size"));
        return;
      }
      for (let i = 0;i < data.length; i++) {
        this._palette[i][3] = data[i];
      }
      this.palette(this._palette);
    }
    if (this._colorType === constants.COLORTYPE_GRAYSCALE) {
      this.transColor([data.readUInt16BE(0)]);
    }
    if (this._colorType === constants.COLORTYPE_COLOR) {
      this.transColor([
        data.readUInt16BE(0),
        data.readUInt16BE(2),
        data.readUInt16BE(4)
      ]);
    }
    this._handleChunkEnd();
  };
  Parser.prototype._handleGAMA = function(length) {
    this.read(length, this._parseGAMA.bind(this));
  };
  Parser.prototype._parseGAMA = function(data) {
    this._crc.write(data);
    this.gamma(data.readUInt32BE(0) / constants.GAMMA_DIVISION);
    this._handleChunkEnd();
  };
  Parser.prototype._handleIDAT = function(length) {
    if (!this._emittedHeadersFinished) {
      this._emittedHeadersFinished = true;
      this.headersFinished();
    }
    this.read(-length, this._parseIDAT.bind(this, length));
  };
  Parser.prototype._parseIDAT = function(length, data) {
    this._crc.write(data);
    if (this._colorType === constants.COLORTYPE_PALETTE_COLOR && this._palette.length === 0) {
      throw new Error("Expected palette not found");
    }
    this.inflateData(data);
    let leftOverLength = length - data.length;
    if (leftOverLength > 0) {
      this._handleIDAT(leftOverLength);
    } else {
      this._handleChunkEnd();
    }
  };
  Parser.prototype._handleIEND = function(length) {
    this.read(length, this._parseIEND.bind(this));
  };
  Parser.prototype._parseIEND = function(data) {
    this._crc.write(data);
    this._hasIEND = true;
    this._handleChunkEnd();
    if (this.finished) {
      this.finished();
    }
  };
});

// node_modules/pngjs/lib/bitmapper.js
var require_bitmapper = __commonJS(function(exports2) {
  var interlaceUtils = require_interlace();
  var pixelBppMapper = [
    function() {},
    function(pxData, data, pxPos, rawPos) {
      if (rawPos === data.length) {
        throw new Error("Ran out of data");
      }
      let pixel = data[rawPos];
      pxData[pxPos] = pixel;
      pxData[pxPos + 1] = pixel;
      pxData[pxPos + 2] = pixel;
      pxData[pxPos + 3] = 255;
    },
    function(pxData, data, pxPos, rawPos) {
      if (rawPos + 1 >= data.length) {
        throw new Error("Ran out of data");
      }
      let pixel = data[rawPos];
      pxData[pxPos] = pixel;
      pxData[pxPos + 1] = pixel;
      pxData[pxPos + 2] = pixel;
      pxData[pxPos + 3] = data[rawPos + 1];
    },
    function(pxData, data, pxPos, rawPos) {
      if (rawPos + 2 >= data.length) {
        throw new Error("Ran out of data");
      }
      pxData[pxPos] = data[rawPos];
      pxData[pxPos + 1] = data[rawPos + 1];
      pxData[pxPos + 2] = data[rawPos + 2];
      pxData[pxPos + 3] = 255;
    },
    function(pxData, data, pxPos, rawPos) {
      if (rawPos + 3 >= data.length) {
        throw new Error("Ran out of data");
      }
      pxData[pxPos] = data[rawPos];
      pxData[pxPos + 1] = data[rawPos + 1];
      pxData[pxPos + 2] = data[rawPos + 2];
      pxData[pxPos + 3] = data[rawPos + 3];
    }
  ];
  var pixelBppCustomMapper = [
    function() {},
    function(pxData, pixelData, pxPos, maxBit) {
      let pixel = pixelData[0];
      pxData[pxPos] = pixel;
      pxData[pxPos + 1] = pixel;
      pxData[pxPos + 2] = pixel;
      pxData[pxPos + 3] = maxBit;
    },
    function(pxData, pixelData, pxPos) {
      let pixel = pixelData[0];
      pxData[pxPos] = pixel;
      pxData[pxPos + 1] = pixel;
      pxData[pxPos + 2] = pixel;
      pxData[pxPos + 3] = pixelData[1];
    },
    function(pxData, pixelData, pxPos, maxBit) {
      pxData[pxPos] = pixelData[0];
      pxData[pxPos + 1] = pixelData[1];
      pxData[pxPos + 2] = pixelData[2];
      pxData[pxPos + 3] = maxBit;
    },
    function(pxData, pixelData, pxPos) {
      pxData[pxPos] = pixelData[0];
      pxData[pxPos + 1] = pixelData[1];
      pxData[pxPos + 2] = pixelData[2];
      pxData[pxPos + 3] = pixelData[3];
    }
  ];
  function bitRetriever(data, depth) {
    let leftOver = [];
    let i = 0;
    function split() {
      if (i === data.length) {
        throw new Error("Ran out of data");
      }
      let byte = data[i];
      i++;
      let byte8, byte7, byte6, byte5, byte4, byte3, byte2, byte1;
      switch (depth) {
        default:
          throw new Error("unrecognised depth");
        case 16:
          byte2 = data[i];
          i++;
          leftOver.push((byte << 8) + byte2);
          break;
        case 4:
          byte2 = byte & 15;
          byte1 = byte >> 4;
          leftOver.push(byte1, byte2);
          break;
        case 2:
          byte4 = byte & 3;
          byte3 = byte >> 2 & 3;
          byte2 = byte >> 4 & 3;
          byte1 = byte >> 6 & 3;
          leftOver.push(byte1, byte2, byte3, byte4);
          break;
        case 1:
          byte8 = byte & 1;
          byte7 = byte >> 1 & 1;
          byte6 = byte >> 2 & 1;
          byte5 = byte >> 3 & 1;
          byte4 = byte >> 4 & 1;
          byte3 = byte >> 5 & 1;
          byte2 = byte >> 6 & 1;
          byte1 = byte >> 7 & 1;
          leftOver.push(byte1, byte2, byte3, byte4, byte5, byte6, byte7, byte8);
          break;
      }
    }
    return {
      get: function(count) {
        while (leftOver.length < count) {
          split();
        }
        let returner = leftOver.slice(0, count);
        leftOver = leftOver.slice(count);
        return returner;
      },
      resetAfterLine: function() {
        leftOver.length = 0;
      },
      end: function() {
        if (i !== data.length) {
          throw new Error("extra data found");
        }
      }
    };
  }
  function mapImage8Bit(image, pxData, getPxPos, bpp, data, rawPos) {
    let imageWidth = image.width;
    let imageHeight = image.height;
    let imagePass = image.index;
    for (let y = 0;y < imageHeight; y++) {
      for (let x = 0;x < imageWidth; x++) {
        let pxPos = getPxPos(x, y, imagePass);
        pixelBppMapper[bpp](pxData, data, pxPos, rawPos);
        rawPos += bpp;
      }
    }
    return rawPos;
  }
  function mapImageCustomBit(image, pxData, getPxPos, bpp, bits, maxBit) {
    let imageWidth = image.width;
    let imageHeight = image.height;
    let imagePass = image.index;
    for (let y = 0;y < imageHeight; y++) {
      for (let x = 0;x < imageWidth; x++) {
        let pixelData = bits.get(bpp);
        let pxPos = getPxPos(x, y, imagePass);
        pixelBppCustomMapper[bpp](pxData, pixelData, pxPos, maxBit);
      }
      bits.resetAfterLine();
    }
  }
  exports2.dataToBitMap = function(data, bitmapInfo) {
    let width = bitmapInfo.width;
    let height = bitmapInfo.height;
    let depth = bitmapInfo.depth;
    let bpp = bitmapInfo.bpp;
    let interlace = bitmapInfo.interlace;
    let bits;
    if (depth !== 8) {
      bits = bitRetriever(data, depth);
    }
    let pxData;
    if (depth <= 8) {
      pxData = Buffer.alloc(width * height * 4);
    } else {
      pxData = new Uint16Array(width * height * 4);
    }
    let maxBit = Math.pow(2, depth) - 1;
    let rawPos = 0;
    let images;
    let getPxPos;
    if (interlace) {
      images = interlaceUtils.getImagePasses(width, height);
      getPxPos = interlaceUtils.getInterlaceIterator(width, height);
    } else {
      let nonInterlacedPxPos = 0;
      getPxPos = function() {
        let returner = nonInterlacedPxPos;
        nonInterlacedPxPos += 4;
        return returner;
      };
      images = [{ width, height }];
    }
    for (let imageIndex = 0;imageIndex < images.length; imageIndex++) {
      if (depth === 8) {
        rawPos = mapImage8Bit(images[imageIndex], pxData, getPxPos, bpp, data, rawPos);
      } else {
        mapImageCustomBit(images[imageIndex], pxData, getPxPos, bpp, bits, maxBit);
      }
    }
    if (depth === 8) {
      if (rawPos !== data.length) {
        throw new Error("extra data found");
      }
    } else {
      bits.end();
    }
    return pxData;
  };
});

// node_modules/pngjs/lib/format-normaliser.js
var require_format_normaliser = __commonJS(function(exports2, module2) {
  function dePalette(indata, outdata, width, height, palette) {
    let pxPos = 0;
    for (let y = 0;y < height; y++) {
      for (let x = 0;x < width; x++) {
        let color = palette[indata[pxPos]];
        if (!color) {
          throw new Error("index " + indata[pxPos] + " not in palette");
        }
        for (let i = 0;i < 4; i++) {
          outdata[pxPos + i] = color[i];
        }
        pxPos += 4;
      }
    }
  }
  function replaceTransparentColor(indata, outdata, width, height, transColor) {
    let pxPos = 0;
    for (let y = 0;y < height; y++) {
      for (let x = 0;x < width; x++) {
        let makeTrans = false;
        if (transColor.length === 1) {
          if (transColor[0] === indata[pxPos]) {
            makeTrans = true;
          }
        } else if (transColor[0] === indata[pxPos] && transColor[1] === indata[pxPos + 1] && transColor[2] === indata[pxPos + 2]) {
          makeTrans = true;
        }
        if (makeTrans) {
          for (let i = 0;i < 4; i++) {
            outdata[pxPos + i] = 0;
          }
        }
        pxPos += 4;
      }
    }
  }
  function scaleDepth(indata, outdata, width, height, depth) {
    let maxOutSample = 255;
    let maxInSample = Math.pow(2, depth) - 1;
    let pxPos = 0;
    for (let y = 0;y < height; y++) {
      for (let x = 0;x < width; x++) {
        for (let i = 0;i < 4; i++) {
          outdata[pxPos + i] = Math.floor(indata[pxPos + i] * maxOutSample / maxInSample + 0.5);
        }
        pxPos += 4;
      }
    }
  }
  module2.exports = function(indata, imageData, skipRescale = false) {
    let depth = imageData.depth;
    let width = imageData.width;
    let height = imageData.height;
    let colorType = imageData.colorType;
    let transColor = imageData.transColor;
    let palette = imageData.palette;
    let outdata = indata;
    if (colorType === 3) {
      dePalette(indata, outdata, width, height, palette);
    } else {
      if (transColor) {
        replaceTransparentColor(indata, outdata, width, height, transColor);
      }
      if (depth !== 8 && !skipRescale) {
        if (depth === 16) {
          outdata = Buffer.alloc(width * height * 4);
        }
        scaleDepth(indata, outdata, width, height, depth);
      }
    }
    return outdata;
  };
});

// node_modules/pngjs/lib/parser-async.js
var require_parser_async = __commonJS(function(exports2, module2) {
  var util = require("util");
  var zlib = require("zlib");
  var ChunkStream = require_chunkstream();
  var FilterAsync = require_filter_parse_async();
  var Parser = require_parser();
  var bitmapper = require_bitmapper();
  var formatNormaliser = require_format_normaliser();
  var ParserAsync = module2.exports = function(options) {
    ChunkStream.call(this);
    this._parser = new Parser(options, {
      read: this.read.bind(this),
      error: this._handleError.bind(this),
      metadata: this._handleMetaData.bind(this),
      gamma: this.emit.bind(this, "gamma"),
      palette: this._handlePalette.bind(this),
      transColor: this._handleTransColor.bind(this),
      finished: this._finished.bind(this),
      inflateData: this._inflateData.bind(this),
      simpleTransparency: this._simpleTransparency.bind(this),
      headersFinished: this._headersFinished.bind(this)
    });
    this._options = options;
    this.writable = true;
    this._parser.start();
  };
  util.inherits(ParserAsync, ChunkStream);
  ParserAsync.prototype._handleError = function(err) {
    this.emit("error", err);
    this.writable = false;
    this.destroy();
    if (this._inflate && this._inflate.destroy) {
      this._inflate.destroy();
    }
    if (this._filter) {
      this._filter.destroy();
      this._filter.on("error", function() {});
    }
    this.errord = true;
  };
  ParserAsync.prototype._inflateData = function(data) {
    if (!this._inflate) {
      if (this._bitmapInfo.interlace) {
        this._inflate = zlib.createInflate();
        this._inflate.on("error", this.emit.bind(this, "error"));
        this._filter.on("complete", this._complete.bind(this));
        this._inflate.pipe(this._filter);
      } else {
        let rowSize = (this._bitmapInfo.width * this._bitmapInfo.bpp * this._bitmapInfo.depth + 7 >> 3) + 1;
        let imageSize = rowSize * this._bitmapInfo.height;
        let chunkSize = Math.max(imageSize, zlib.Z_MIN_CHUNK);
        this._inflate = zlib.createInflate({ chunkSize });
        let leftToInflate = imageSize;
        let emitError = this.emit.bind(this, "error");
        this._inflate.on("error", function(err) {
          if (!leftToInflate) {
            return;
          }
          emitError(err);
        });
        this._filter.on("complete", this._complete.bind(this));
        let filterWrite = this._filter.write.bind(this._filter);
        this._inflate.on("data", function(chunk) {
          if (!leftToInflate) {
            return;
          }
          if (chunk.length > leftToInflate) {
            chunk = chunk.slice(0, leftToInflate);
          }
          leftToInflate -= chunk.length;
          filterWrite(chunk);
        });
        this._inflate.on("end", this._filter.end.bind(this._filter));
      }
    }
    this._inflate.write(data);
  };
  ParserAsync.prototype._handleMetaData = function(metaData) {
    this._metaData = metaData;
    this._bitmapInfo = Object.create(metaData);
    this._filter = new FilterAsync(this._bitmapInfo);
  };
  ParserAsync.prototype._handleTransColor = function(transColor) {
    this._bitmapInfo.transColor = transColor;
  };
  ParserAsync.prototype._handlePalette = function(palette) {
    this._bitmapInfo.palette = palette;
  };
  ParserAsync.prototype._simpleTransparency = function() {
    this._metaData.alpha = true;
  };
  ParserAsync.prototype._headersFinished = function() {
    this.emit("metadata", this._metaData);
  };
  ParserAsync.prototype._finished = function() {
    if (this.errord) {
      return;
    }
    if (!this._inflate) {
      this.emit("error", "No Inflate block");
    } else {
      this._inflate.end();
    }
  };
  ParserAsync.prototype._complete = function(filteredData) {
    if (this.errord) {
      return;
    }
    let normalisedBitmapData;
    try {
      let bitmapData = bitmapper.dataToBitMap(filteredData, this._bitmapInfo);
      normalisedBitmapData = formatNormaliser(bitmapData, this._bitmapInfo, this._options.skipRescale);
      bitmapData = null;
    } catch (ex) {
      this._handleError(ex);
      return;
    }
    this.emit("parsed", normalisedBitmapData);
  };
});

// node_modules/pngjs/lib/bitpacker.js
var require_bitpacker = __commonJS(function(exports2, module2) {
  var constants = require_constants();
  module2.exports = function(dataIn, width, height, options) {
    let outHasAlpha = [constants.COLORTYPE_COLOR_ALPHA, constants.COLORTYPE_ALPHA].indexOf(options.colorType) !== -1;
    if (options.colorType === options.inputColorType) {
      let bigEndian = function() {
        let buffer = new ArrayBuffer(2);
        new DataView(buffer).setInt16(0, 256, true);
        return new Int16Array(buffer)[0] !== 256;
      }();
      if (options.bitDepth === 8 || options.bitDepth === 16 && bigEndian) {
        return dataIn;
      }
    }
    let data = options.bitDepth !== 16 ? dataIn : new Uint16Array(dataIn.buffer);
    let maxValue = 255;
    let inBpp = constants.COLORTYPE_TO_BPP_MAP[options.inputColorType];
    if (inBpp === 4 && !options.inputHasAlpha) {
      inBpp = 3;
    }
    let outBpp = constants.COLORTYPE_TO_BPP_MAP[options.colorType];
    if (options.bitDepth === 16) {
      maxValue = 65535;
      outBpp *= 2;
    }
    let outData = Buffer.alloc(width * height * outBpp);
    let inIndex = 0;
    let outIndex = 0;
    let bgColor = options.bgColor || {};
    if (bgColor.red === undefined) {
      bgColor.red = maxValue;
    }
    if (bgColor.green === undefined) {
      bgColor.green = maxValue;
    }
    if (bgColor.blue === undefined) {
      bgColor.blue = maxValue;
    }
    function getRGBA() {
      let red;
      let green;
      let blue;
      let alpha = maxValue;
      switch (options.inputColorType) {
        case constants.COLORTYPE_COLOR_ALPHA:
          alpha = data[inIndex + 3];
          red = data[inIndex];
          green = data[inIndex + 1];
          blue = data[inIndex + 2];
          break;
        case constants.COLORTYPE_COLOR:
          red = data[inIndex];
          green = data[inIndex + 1];
          blue = data[inIndex + 2];
          break;
        case constants.COLORTYPE_ALPHA:
          alpha = data[inIndex + 1];
          red = data[inIndex];
          green = red;
          blue = red;
          break;
        case constants.COLORTYPE_GRAYSCALE:
          red = data[inIndex];
          green = red;
          blue = red;
          break;
        default:
          throw new Error("input color type:" + options.inputColorType + " is not supported at present");
      }
      if (options.inputHasAlpha) {
        if (!outHasAlpha) {
          alpha /= maxValue;
          red = Math.min(Math.max(Math.round((1 - alpha) * bgColor.red + alpha * red), 0), maxValue);
          green = Math.min(Math.max(Math.round((1 - alpha) * bgColor.green + alpha * green), 0), maxValue);
          blue = Math.min(Math.max(Math.round((1 - alpha) * bgColor.blue + alpha * blue), 0), maxValue);
        }
      }
      return { red, green, blue, alpha };
    }
    for (let y = 0;y < height; y++) {
      for (let x = 0;x < width; x++) {
        let rgba = getRGBA(data, inIndex);
        switch (options.colorType) {
          case constants.COLORTYPE_COLOR_ALPHA:
          case constants.COLORTYPE_COLOR:
            if (options.bitDepth === 8) {
              outData[outIndex] = rgba.red;
              outData[outIndex + 1] = rgba.green;
              outData[outIndex + 2] = rgba.blue;
              if (outHasAlpha) {
                outData[outIndex + 3] = rgba.alpha;
              }
            } else {
              outData.writeUInt16BE(rgba.red, outIndex);
              outData.writeUInt16BE(rgba.green, outIndex + 2);
              outData.writeUInt16BE(rgba.blue, outIndex + 4);
              if (outHasAlpha) {
                outData.writeUInt16BE(rgba.alpha, outIndex + 6);
              }
            }
            break;
          case constants.COLORTYPE_ALPHA:
          case constants.COLORTYPE_GRAYSCALE: {
            let grayscale = (rgba.red + rgba.green + rgba.blue) / 3;
            if (options.bitDepth === 8) {
              outData[outIndex] = grayscale;
              if (outHasAlpha) {
                outData[outIndex + 1] = rgba.alpha;
              }
            } else {
              outData.writeUInt16BE(grayscale, outIndex);
              if (outHasAlpha) {
                outData.writeUInt16BE(rgba.alpha, outIndex + 2);
              }
            }
            break;
          }
          default:
            throw new Error("unrecognised color Type " + options.colorType);
        }
        inIndex += inBpp;
        outIndex += outBpp;
      }
    }
    return outData;
  };
});

// node_modules/pngjs/lib/filter-pack.js
var require_filter_pack = __commonJS(function(exports2, module2) {
  var paethPredictor = require_paeth_predictor();
  function filterNone(pxData, pxPos, byteWidth, rawData, rawPos) {
    for (let x = 0;x < byteWidth; x++) {
      rawData[rawPos + x] = pxData[pxPos + x];
    }
  }
  function filterSumNone(pxData, pxPos, byteWidth) {
    let sum = 0;
    let length = pxPos + byteWidth;
    for (let i = pxPos;i < length; i++) {
      sum += Math.abs(pxData[i]);
    }
    return sum;
  }
  function filterSub(pxData, pxPos, byteWidth, rawData, rawPos, bpp) {
    for (let x = 0;x < byteWidth; x++) {
      let left = x >= bpp ? pxData[pxPos + x - bpp] : 0;
      let val = pxData[pxPos + x] - left;
      rawData[rawPos + x] = val;
    }
  }
  function filterSumSub(pxData, pxPos, byteWidth, bpp) {
    let sum = 0;
    for (let x = 0;x < byteWidth; x++) {
      let left = x >= bpp ? pxData[pxPos + x - bpp] : 0;
      let val = pxData[pxPos + x] - left;
      sum += Math.abs(val);
    }
    return sum;
  }
  function filterUp(pxData, pxPos, byteWidth, rawData, rawPos) {
    for (let x = 0;x < byteWidth; x++) {
      let up = pxPos > 0 ? pxData[pxPos + x - byteWidth] : 0;
      let val = pxData[pxPos + x] - up;
      rawData[rawPos + x] = val;
    }
  }
  function filterSumUp(pxData, pxPos, byteWidth) {
    let sum = 0;
    let length = pxPos + byteWidth;
    for (let x = pxPos;x < length; x++) {
      let up = pxPos > 0 ? pxData[x - byteWidth] : 0;
      let val = pxData[x] - up;
      sum += Math.abs(val);
    }
    return sum;
  }
  function filterAvg(pxData, pxPos, byteWidth, rawData, rawPos, bpp) {
    for (let x = 0;x < byteWidth; x++) {
      let left = x >= bpp ? pxData[pxPos + x - bpp] : 0;
      let up = pxPos > 0 ? pxData[pxPos + x - byteWidth] : 0;
      let val = pxData[pxPos + x] - (left + up >> 1);
      rawData[rawPos + x] = val;
    }
  }
  function filterSumAvg(pxData, pxPos, byteWidth, bpp) {
    let sum = 0;
    for (let x = 0;x < byteWidth; x++) {
      let left = x >= bpp ? pxData[pxPos + x - bpp] : 0;
      let up = pxPos > 0 ? pxData[pxPos + x - byteWidth] : 0;
      let val = pxData[pxPos + x] - (left + up >> 1);
      sum += Math.abs(val);
    }
    return sum;
  }
  function filterPaeth(pxData, pxPos, byteWidth, rawData, rawPos, bpp) {
    for (let x = 0;x < byteWidth; x++) {
      let left = x >= bpp ? pxData[pxPos + x - bpp] : 0;
      let up = pxPos > 0 ? pxData[pxPos + x - byteWidth] : 0;
      let upleft = pxPos > 0 && x >= bpp ? pxData[pxPos + x - (byteWidth + bpp)] : 0;
      let val = pxData[pxPos + x] - paethPredictor(left, up, upleft);
      rawData[rawPos + x] = val;
    }
  }
  function filterSumPaeth(pxData, pxPos, byteWidth, bpp) {
    let sum = 0;
    for (let x = 0;x < byteWidth; x++) {
      let left = x >= bpp ? pxData[pxPos + x - bpp] : 0;
      let up = pxPos > 0 ? pxData[pxPos + x - byteWidth] : 0;
      let upleft = pxPos > 0 && x >= bpp ? pxData[pxPos + x - (byteWidth + bpp)] : 0;
      let val = pxData[pxPos + x] - paethPredictor(left, up, upleft);
      sum += Math.abs(val);
    }
    return sum;
  }
  var filters = {
    0: filterNone,
    1: filterSub,
    2: filterUp,
    3: filterAvg,
    4: filterPaeth
  };
  var filterSums = {
    0: filterSumNone,
    1: filterSumSub,
    2: filterSumUp,
    3: filterSumAvg,
    4: filterSumPaeth
  };
  module2.exports = function(pxData, width, height, options, bpp) {
    let filterTypes;
    if (!("filterType" in options) || options.filterType === -1) {
      filterTypes = [0, 1, 2, 3, 4];
    } else if (typeof options.filterType === "number") {
      filterTypes = [options.filterType];
    } else {
      throw new Error("unrecognised filter types");
    }
    if (options.bitDepth === 16) {
      bpp *= 2;
    }
    let byteWidth = width * bpp;
    let rawPos = 0;
    let pxPos = 0;
    let rawData = Buffer.alloc((byteWidth + 1) * height);
    let sel = filterTypes[0];
    for (let y = 0;y < height; y++) {
      if (filterTypes.length > 1) {
        let min = Infinity;
        for (let i = 0;i < filterTypes.length; i++) {
          let sum = filterSums[filterTypes[i]](pxData, pxPos, byteWidth, bpp);
          if (sum < min) {
            sel = filterTypes[i];
            min = sum;
          }
        }
      }
      rawData[rawPos] = sel;
      rawPos++;
      filters[sel](pxData, pxPos, byteWidth, rawData, rawPos, bpp);
      rawPos += byteWidth;
      pxPos += byteWidth;
    }
    return rawData;
  };
});

// node_modules/pngjs/lib/packer.js
var require_packer = __commonJS(function(exports2, module2) {
  var constants = require_constants();
  var CrcStream = require_crc();
  var bitPacker = require_bitpacker();
  var filter = require_filter_pack();
  var zlib = require("zlib");
  var Packer = module2.exports = function(options) {
    this._options = options;
    options.deflateChunkSize = options.deflateChunkSize || 32 * 1024;
    options.deflateLevel = options.deflateLevel != null ? options.deflateLevel : 9;
    options.deflateStrategy = options.deflateStrategy != null ? options.deflateStrategy : 3;
    options.inputHasAlpha = options.inputHasAlpha != null ? options.inputHasAlpha : true;
    options.deflateFactory = options.deflateFactory || zlib.createDeflate;
    options.bitDepth = options.bitDepth || 8;
    options.colorType = typeof options.colorType === "number" ? options.colorType : constants.COLORTYPE_COLOR_ALPHA;
    options.inputColorType = typeof options.inputColorType === "number" ? options.inputColorType : constants.COLORTYPE_COLOR_ALPHA;
    if ([
      constants.COLORTYPE_GRAYSCALE,
      constants.COLORTYPE_COLOR,
      constants.COLORTYPE_COLOR_ALPHA,
      constants.COLORTYPE_ALPHA
    ].indexOf(options.colorType) === -1) {
      throw new Error("option color type:" + options.colorType + " is not supported at present");
    }
    if ([
      constants.COLORTYPE_GRAYSCALE,
      constants.COLORTYPE_COLOR,
      constants.COLORTYPE_COLOR_ALPHA,
      constants.COLORTYPE_ALPHA
    ].indexOf(options.inputColorType) === -1) {
      throw new Error("option input color type:" + options.inputColorType + " is not supported at present");
    }
    if (options.bitDepth !== 8 && options.bitDepth !== 16) {
      throw new Error("option bit depth:" + options.bitDepth + " is not supported at present");
    }
  };
  Packer.prototype.getDeflateOptions = function() {
    return {
      chunkSize: this._options.deflateChunkSize,
      level: this._options.deflateLevel,
      strategy: this._options.deflateStrategy
    };
  };
  Packer.prototype.createDeflate = function() {
    return this._options.deflateFactory(this.getDeflateOptions());
  };
  Packer.prototype.filterData = function(data, width, height) {
    let packedData = bitPacker(data, width, height, this._options);
    let bpp = constants.COLORTYPE_TO_BPP_MAP[this._options.colorType];
    let filteredData = filter(packedData, width, height, this._options, bpp);
    return filteredData;
  };
  Packer.prototype._packChunk = function(type, data) {
    let len = data ? data.length : 0;
    let buf = Buffer.alloc(len + 12);
    buf.writeUInt32BE(len, 0);
    buf.writeUInt32BE(type, 4);
    if (data) {
      data.copy(buf, 8);
    }
    buf.writeInt32BE(CrcStream.crc32(buf.slice(4, buf.length - 4)), buf.length - 4);
    return buf;
  };
  Packer.prototype.packGAMA = function(gamma) {
    let buf = Buffer.alloc(4);
    buf.writeUInt32BE(Math.floor(gamma * constants.GAMMA_DIVISION), 0);
    return this._packChunk(constants.TYPE_gAMA, buf);
  };
  Packer.prototype.packIHDR = function(width, height) {
    let buf = Buffer.alloc(13);
    buf.writeUInt32BE(width, 0);
    buf.writeUInt32BE(height, 4);
    buf[8] = this._options.bitDepth;
    buf[9] = this._options.colorType;
    buf[10] = 0;
    buf[11] = 0;
    buf[12] = 0;
    return this._packChunk(constants.TYPE_IHDR, buf);
  };
  Packer.prototype.packIDAT = function(data) {
    return this._packChunk(constants.TYPE_IDAT, data);
  };
  Packer.prototype.packIEND = function() {
    return this._packChunk(constants.TYPE_IEND, null);
  };
});

// node_modules/pngjs/lib/packer-async.js
var require_packer_async = __commonJS(function(exports2, module2) {
  var util = require("util");
  var Stream = require("stream");
  var constants = require_constants();
  var Packer = require_packer();
  var PackerAsync = module2.exports = function(opt) {
    Stream.call(this);
    let options = opt || {};
    this._packer = new Packer(options);
    this._deflate = this._packer.createDeflate();
    this.readable = true;
  };
  util.inherits(PackerAsync, Stream);
  PackerAsync.prototype.pack = function(data, width, height, gamma) {
    this.emit("data", Buffer.from(constants.PNG_SIGNATURE));
    this.emit("data", this._packer.packIHDR(width, height));
    if (gamma) {
      this.emit("data", this._packer.packGAMA(gamma));
    }
    let filteredData = this._packer.filterData(data, width, height);
    this._deflate.on("error", this.emit.bind(this, "error"));
    this._deflate.on("data", function(compressedData) {
      this.emit("data", this._packer.packIDAT(compressedData));
    }.bind(this));
    this._deflate.on("end", function() {
      this.emit("data", this._packer.packIEND());
      this.emit("end");
    }.bind(this));
    this._deflate.end(filteredData);
  };
});

// node_modules/pngjs/lib/sync-inflate.js
var require_sync_inflate = __commonJS(function(exports2, module2) {
  var assert = require("assert").ok;
  var zlib = require("zlib");
  var util = require("util");
  var kMaxLength = require("buffer").kMaxLength;
  function Inflate(opts) {
    if (!(this instanceof Inflate)) {
      return new Inflate(opts);
    }
    if (opts && opts.chunkSize < zlib.Z_MIN_CHUNK) {
      opts.chunkSize = zlib.Z_MIN_CHUNK;
    }
    zlib.Inflate.call(this, opts);
    this._offset = this._offset === undefined ? this._outOffset : this._offset;
    this._buffer = this._buffer || this._outBuffer;
    if (opts && opts.maxLength != null) {
      this._maxLength = opts.maxLength;
    }
  }
  function createInflate(opts) {
    return new Inflate(opts);
  }
  function _close(engine, callback) {
    if (callback) {
      process.nextTick(callback);
    }
    if (!engine._handle) {
      return;
    }
    engine._handle.close();
    engine._handle = null;
  }
  Inflate.prototype._processChunk = function(chunk, flushFlag, asyncCb) {
    if (typeof asyncCb === "function") {
      return zlib.Inflate._processChunk.call(this, chunk, flushFlag, asyncCb);
    }
    let self = this;
    let availInBefore = chunk && chunk.length;
    let availOutBefore = this._chunkSize - this._offset;
    let leftToInflate = this._maxLength;
    let inOff = 0;
    let buffers = [];
    let nread = 0;
    let error;
    this.on("error", function(err) {
      error = err;
    });
    function handleChunk(availInAfter, availOutAfter) {
      if (self._hadError) {
        return;
      }
      let have = availOutBefore - availOutAfter;
      assert(have >= 0, "have should not go down");
      if (have > 0) {
        let out = self._buffer.slice(self._offset, self._offset + have);
        self._offset += have;
        if (out.length > leftToInflate) {
          out = out.slice(0, leftToInflate);
        }
        buffers.push(out);
        nread += out.length;
        leftToInflate -= out.length;
        if (leftToInflate === 0) {
          return false;
        }
      }
      if (availOutAfter === 0 || self._offset >= self._chunkSize) {
        availOutBefore = self._chunkSize;
        self._offset = 0;
        self._buffer = Buffer.allocUnsafe(self._chunkSize);
      }
      if (availOutAfter === 0) {
        inOff += availInBefore - availInAfter;
        availInBefore = availInAfter;
        return true;
      }
      return false;
    }
    assert(this._handle, "zlib binding closed");
    let res;
    do {
      res = this._handle.writeSync(flushFlag, chunk, inOff, availInBefore, this._buffer, this._offset, availOutBefore);
      res = res || this._writeState;
    } while (!this._hadError && handleChunk(res[0], res[1]));
    if (this._hadError) {
      throw error;
    }
    if (nread >= kMaxLength) {
      _close(this);
      throw new RangeError("Cannot create final Buffer. It would be larger than 0x" + kMaxLength.toString(16) + " bytes");
    }
    let buf = Buffer.concat(buffers, nread);
    _close(this);
    return buf;
  };
  util.inherits(Inflate, zlib.Inflate);
  function zlibBufferSync(engine, buffer) {
    if (typeof buffer === "string") {
      buffer = Buffer.from(buffer);
    }
    if (!(buffer instanceof Buffer)) {
      throw new TypeError("Not a string or buffer");
    }
    let flushFlag = engine._finishFlushFlag;
    if (flushFlag == null) {
      flushFlag = zlib.Z_FINISH;
    }
    return engine._processChunk(buffer, flushFlag);
  }
  function inflateSync(buffer, opts) {
    return zlibBufferSync(new Inflate(opts), buffer);
  }
  module2.exports = exports2 = inflateSync;
  exports2.Inflate = Inflate;
  exports2.createInflate = createInflate;
  exports2.inflateSync = inflateSync;
});

// node_modules/pngjs/lib/sync-reader.js
var require_sync_reader = __commonJS(function(exports2, module2) {
  var SyncReader = module2.exports = function(buffer) {
    this._buffer = buffer;
    this._reads = [];
  };
  SyncReader.prototype.read = function(length, callback) {
    this._reads.push({
      length: Math.abs(length),
      allowLess: length < 0,
      func: callback
    });
  };
  SyncReader.prototype.process = function() {
    while (this._reads.length > 0 && this._buffer.length) {
      let read = this._reads[0];
      if (this._buffer.length && (this._buffer.length >= read.length || read.allowLess)) {
        this._reads.shift();
        let buf = this._buffer;
        this._buffer = buf.slice(read.length);
        read.func.call(this, buf.slice(0, read.length));
      } else {
        break;
      }
    }
    if (this._reads.length > 0) {
      throw new Error("There are some read requests waitng on finished stream");
    }
    if (this._buffer.length > 0) {
      throw new Error("unrecognised content at end of stream");
    }
  };
});

// node_modules/pngjs/lib/filter-parse-sync.js
var require_filter_parse_sync = __commonJS(function(exports2) {
  var SyncReader = require_sync_reader();
  var Filter = require_filter_parse();
  exports2.process = function(inBuffer, bitmapInfo) {
    let outBuffers = [];
    let reader = new SyncReader(inBuffer);
    let filter = new Filter(bitmapInfo, {
      read: reader.read.bind(reader),
      write: function(bufferPart) {
        outBuffers.push(bufferPart);
      },
      complete: function() {}
    });
    filter.start();
    reader.process();
    return Buffer.concat(outBuffers);
  };
});

// node_modules/pngjs/lib/parser-sync.js
var require_parser_sync = __commonJS(function(exports2, module2) {
  var hasSyncZlib = true;
  var zlib = require("zlib");
  var inflateSync = require_sync_inflate();
  if (!zlib.deflateSync) {
    hasSyncZlib = false;
  }
  var SyncReader = require_sync_reader();
  var FilterSync = require_filter_parse_sync();
  var Parser = require_parser();
  var bitmapper = require_bitmapper();
  var formatNormaliser = require_format_normaliser();
  module2.exports = function(buffer, options) {
    if (!hasSyncZlib) {
      throw new Error("To use the sync capability of this library in old node versions, please pin pngjs to v2.3.0");
    }
    let err;
    function handleError(_err_) {
      err = _err_;
    }
    let metaData;
    function handleMetaData(_metaData_) {
      metaData = _metaData_;
    }
    function handleTransColor(transColor) {
      metaData.transColor = transColor;
    }
    function handlePalette(palette) {
      metaData.palette = palette;
    }
    function handleSimpleTransparency() {
      metaData.alpha = true;
    }
    let gamma;
    function handleGamma(_gamma_) {
      gamma = _gamma_;
    }
    let inflateDataList = [];
    function handleInflateData(inflatedData) {
      inflateDataList.push(inflatedData);
    }
    let reader = new SyncReader(buffer);
    let parser = new Parser(options, {
      read: reader.read.bind(reader),
      error: handleError,
      metadata: handleMetaData,
      gamma: handleGamma,
      palette: handlePalette,
      transColor: handleTransColor,
      inflateData: handleInflateData,
      simpleTransparency: handleSimpleTransparency
    });
    parser.start();
    reader.process();
    if (err) {
      throw err;
    }
    let inflateData = Buffer.concat(inflateDataList);
    inflateDataList.length = 0;
    let inflatedData;
    if (metaData.interlace) {
      inflatedData = zlib.inflateSync(inflateData);
    } else {
      let rowSize = (metaData.width * metaData.bpp * metaData.depth + 7 >> 3) + 1;
      let imageSize = rowSize * metaData.height;
      inflatedData = inflateSync(inflateData, {
        chunkSize: imageSize,
        maxLength: imageSize
      });
    }
    inflateData = null;
    if (!inflatedData || !inflatedData.length) {
      throw new Error("bad png - invalid inflate data response");
    }
    let unfilteredData = FilterSync.process(inflatedData, metaData);
    inflateData = null;
    let bitmapData = bitmapper.dataToBitMap(unfilteredData, metaData);
    unfilteredData = null;
    let normalisedBitmapData = formatNormaliser(bitmapData, metaData, options.skipRescale);
    metaData.data = normalisedBitmapData;
    metaData.gamma = gamma || 0;
    return metaData;
  };
});

// node_modules/pngjs/lib/packer-sync.js
var require_packer_sync = __commonJS(function(exports2, module2) {
  var hasSyncZlib = true;
  var zlib = require("zlib");
  if (!zlib.deflateSync) {
    hasSyncZlib = false;
  }
  var constants = require_constants();
  var Packer = require_packer();
  module2.exports = function(metaData, opt) {
    if (!hasSyncZlib) {
      throw new Error("To use the sync capability of this library in old node versions, please pin pngjs to v2.3.0");
    }
    let options = opt || {};
    let packer = new Packer(options);
    let chunks = [];
    chunks.push(Buffer.from(constants.PNG_SIGNATURE));
    chunks.push(packer.packIHDR(metaData.width, metaData.height));
    if (metaData.gamma) {
      chunks.push(packer.packGAMA(metaData.gamma));
    }
    let filteredData = packer.filterData(metaData.data, metaData.width, metaData.height);
    let compressedData = zlib.deflateSync(filteredData, packer.getDeflateOptions());
    filteredData = null;
    if (!compressedData || !compressedData.length) {
      throw new Error("bad png - invalid compressed data response");
    }
    chunks.push(packer.packIDAT(compressedData));
    chunks.push(packer.packIEND());
    return Buffer.concat(chunks);
  };
});

// node_modules/pngjs/lib/png-sync.js
var require_png_sync = __commonJS(function(exports2) {
  var parse = require_parser_sync();
  var pack = require_packer_sync();
  exports2.read = function(buffer, options) {
    return parse(buffer, options || {});
  };
  exports2.write = function(png, options) {
    return pack(png, options);
  };
});

// node_modules/pngjs/lib/png.js
var require_png2 = __commonJS(function(exports2) {
  var util = require("util");
  var Stream = require("stream");
  var Parser = require_parser_async();
  var Packer = require_packer_async();
  var PNGSync = require_png_sync();
  var PNG = exports2.PNG = function(options) {
    Stream.call(this);
    options = options || {};
    this.width = options.width | 0;
    this.height = options.height | 0;
    this.data = this.width > 0 && this.height > 0 ? Buffer.alloc(4 * this.width * this.height) : null;
    if (options.fill && this.data) {
      this.data.fill(0);
    }
    this.gamma = 0;
    this.readable = this.writable = true;
    this._parser = new Parser(options);
    this._parser.on("error", this.emit.bind(this, "error"));
    this._parser.on("close", this._handleClose.bind(this));
    this._parser.on("metadata", this._metadata.bind(this));
    this._parser.on("gamma", this._gamma.bind(this));
    this._parser.on("parsed", function(data) {
      this.data = data;
      this.emit("parsed", data);
    }.bind(this));
    this._packer = new Packer(options);
    this._packer.on("data", this.emit.bind(this, "data"));
    this._packer.on("end", this.emit.bind(this, "end"));
    this._parser.on("close", this._handleClose.bind(this));
    this._packer.on("error", this.emit.bind(this, "error"));
  };
  util.inherits(PNG, Stream);
  PNG.sync = PNGSync;
  PNG.prototype.pack = function() {
    if (!this.data || !this.data.length) {
      this.emit("error", "No data provided");
      return this;
    }
    process.nextTick(function() {
      this._packer.pack(this.data, this.width, this.height, this.gamma);
    }.bind(this));
    return this;
  };
  PNG.prototype.parse = function(data, callback) {
    if (callback) {
      let onParsed, onError;
      onParsed = function(parsedData) {
        this.removeListener("error", onError);
        this.data = parsedData;
        callback(null, this);
      }.bind(this);
      onError = function(err) {
        this.removeListener("parsed", onParsed);
        callback(err, null);
      }.bind(this);
      this.once("parsed", onParsed);
      this.once("error", onError);
    }
    this.end(data);
    return this;
  };
  PNG.prototype.write = function(data) {
    this._parser.write(data);
    return true;
  };
  PNG.prototype.end = function(data) {
    this._parser.end(data);
  };
  PNG.prototype._metadata = function(metadata) {
    this.width = metadata.width;
    this.height = metadata.height;
    this.emit("metadata", metadata);
  };
  PNG.prototype._gamma = function(gamma) {
    this.gamma = gamma;
  };
  PNG.prototype._handleClose = function() {
    if (!this._parser.writable && !this._packer.readable) {
      this.emit("close");
    }
  };
  PNG.bitblt = function(src, dst, srcX, srcY, width, height, deltaX, deltaY) {
    srcX |= 0;
    srcY |= 0;
    width |= 0;
    height |= 0;
    deltaX |= 0;
    deltaY |= 0;
    if (srcX > src.width || srcY > src.height || srcX + width > src.width || srcY + height > src.height) {
      throw new Error("bitblt reading outside image");
    }
    if (deltaX > dst.width || deltaY > dst.height || deltaX + width > dst.width || deltaY + height > dst.height) {
      throw new Error("bitblt writing outside image");
    }
    for (let y = 0;y < height; y++) {
      src.data.copy(dst.data, (deltaY + y) * dst.width + deltaX << 2, (srcY + y) * src.width + srcX << 2, (srcY + y) * src.width + srcX + width << 2);
    }
  };
  PNG.prototype.bitblt = function(dst, srcX, srcY, width, height, deltaX, deltaY) {
    PNG.bitblt(this, dst, srcX, srcY, width, height, deltaX, deltaY);
    return this;
  };
  PNG.adjustGamma = function(src) {
    if (src.gamma) {
      for (let y = 0;y < src.height; y++) {
        for (let x = 0;x < src.width; x++) {
          let idx = src.width * y + x << 2;
          for (let i = 0;i < 3; i++) {
            let sample = src.data[idx + i] / 255;
            sample = Math.pow(sample, 1 / 2.2 / src.gamma);
            src.data[idx + i] = Math.round(sample * 255);
          }
        }
      }
      src.gamma = 0;
    }
  };
  PNG.prototype.adjustGamma = function() {
    PNG.adjustGamma(this);
  };
});

// node_modules/jpeg-js/lib/encoder.js
var require_encoder = __commonJS(function(exports2, module2) {
  var btoa = btoa || function(buf) {
    return Buffer.from(buf).toString("base64");
  };
  function JPEGEncoder(quality) {
    var self = this;
    var fround = Math.round;
    var ffloor = Math.floor;
    var YTable = new Array(64);
    var UVTable = new Array(64);
    var fdtbl_Y = new Array(64);
    var fdtbl_UV = new Array(64);
    var YDC_HT;
    var UVDC_HT;
    var YAC_HT;
    var UVAC_HT;
    var bitcode = new Array(65535);
    var category = new Array(65535);
    var outputfDCTQuant = new Array(64);
    var DU = new Array(64);
    var byteout = [];
    var bytenew = 0;
    var bytepos = 7;
    var YDU = new Array(64);
    var UDU = new Array(64);
    var VDU = new Array(64);
    var clt = new Array(256);
    var RGB_YUV_TABLE = new Array(2048);
    var currentQuality;
    var ZigZag = [
      0,
      1,
      5,
      6,
      14,
      15,
      27,
      28,
      2,
      4,
      7,
      13,
      16,
      26,
      29,
      42,
      3,
      8,
      12,
      17,
      25,
      30,
      41,
      43,
      9,
      11,
      18,
      24,
      31,
      40,
      44,
      53,
      10,
      19,
      23,
      32,
      39,
      45,
      52,
      54,
      20,
      22,
      33,
      38,
      46,
      51,
      55,
      60,
      21,
      34,
      37,
      47,
      50,
      56,
      59,
      61,
      35,
      36,
      48,
      49,
      57,
      58,
      62,
      63
    ];
    var std_dc_luminance_nrcodes = [0, 0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
    var std_dc_luminance_values = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    var std_ac_luminance_nrcodes = [0, 0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 125];
    var std_ac_luminance_values = [
      1,
      2,
      3,
      0,
      4,
      17,
      5,
      18,
      33,
      49,
      65,
      6,
      19,
      81,
      97,
      7,
      34,
      113,
      20,
      50,
      129,
      145,
      161,
      8,
      35,
      66,
      177,
      193,
      21,
      82,
      209,
      240,
      36,
      51,
      98,
      114,
      130,
      9,
      10,
      22,
      23,
      24,
      25,
      26,
      37,
      38,
      39,
      40,
      41,
      42,
      52,
      53,
      54,
      55,
      56,
      57,
      58,
      67,
      68,
      69,
      70,
      71,
      72,
      73,
      74,
      83,
      84,
      85,
      86,
      87,
      88,
      89,
      90,
      99,
      100,
      101,
      102,
      103,
      104,
      105,
      106,
      115,
      116,
      117,
      118,
      119,
      120,
      121,
      122,
      131,
      132,
      133,
      134,
      135,
      136,
      137,
      138,
      146,
      147,
      148,
      149,
      150,
      151,
      152,
      153,
      154,
      162,
      163,
      164,
      165,
      166,
      167,
      168,
      169,
      170,
      178,
      179,
      180,
      181,
      182,
      183,
      184,
      185,
      186,
      194,
      195,
      196,
      197,
      198,
      199,
      200,
      201,
      202,
      210,
      211,
      212,
      213,
      214,
      215,
      216,
      217,
      218,
      225,
      226,
      227,
      228,
      229,
      230,
      231,
      232,
      233,
      234,
      241,
      242,
      243,
      244,
      245,
      246,
      247,
      248,
      249,
      250
    ];
    var std_dc_chrominance_nrcodes = [0, 0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
    var std_dc_chrominance_values = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    var std_ac_chrominance_nrcodes = [0, 0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 119];
    var std_ac_chrominance_values = [
      0,
      1,
      2,
      3,
      17,
      4,
      5,
      33,
      49,
      6,
      18,
      65,
      81,
      7,
      97,
      113,
      19,
      34,
      50,
      129,
      8,
      20,
      66,
      145,
      161,
      177,
      193,
      9,
      35,
      51,
      82,
      240,
      21,
      98,
      114,
      209,
      10,
      22,
      36,
      52,
      225,
      37,
      241,
      23,
      24,
      25,
      26,
      38,
      39,
      40,
      41,
      42,
      53,
      54,
      55,
      56,
      57,
      58,
      67,
      68,
      69,
      70,
      71,
      72,
      73,
      74,
      83,
      84,
      85,
      86,
      87,
      88,
      89,
      90,
      99,
      100,
      101,
      102,
      103,
      104,
      105,
      106,
      115,
      116,
      117,
      118,
      119,
      120,
      121,
      122,
      130,
      131,
      132,
      133,
      134,
      135,
      136,
      137,
      138,
      146,
      147,
      148,
      149,
      150,
      151,
      152,
      153,
      154,
      162,
      163,
      164,
      165,
      166,
      167,
      168,
      169,
      170,
      178,
      179,
      180,
      181,
      182,
      183,
      184,
      185,
      186,
      194,
      195,
      196,
      197,
      198,
      199,
      200,
      201,
      202,
      210,
      211,
      212,
      213,
      214,
      215,
      216,
      217,
      218,
      226,
      227,
      228,
      229,
      230,
      231,
      232,
      233,
      234,
      242,
      243,
      244,
      245,
      246,
      247,
      248,
      249,
      250
    ];
    function initQuantTables(sf) {
      var YQT = [
        16,
        11,
        10,
        16,
        24,
        40,
        51,
        61,
        12,
        12,
        14,
        19,
        26,
        58,
        60,
        55,
        14,
        13,
        16,
        24,
        40,
        57,
        69,
        56,
        14,
        17,
        22,
        29,
        51,
        87,
        80,
        62,
        18,
        22,
        37,
        56,
        68,
        109,
        103,
        77,
        24,
        35,
        55,
        64,
        81,
        104,
        113,
        92,
        49,
        64,
        78,
        87,
        103,
        121,
        120,
        101,
        72,
        92,
        95,
        98,
        112,
        100,
        103,
        99
      ];
      for (var i = 0;i < 64; i++) {
        var t = ffloor((YQT[i] * sf + 50) / 100);
        if (t < 1) {
          t = 1;
        } else if (t > 255) {
          t = 255;
        }
        YTable[ZigZag[i]] = t;
      }
      var UVQT = [
        17,
        18,
        24,
        47,
        99,
        99,
        99,
        99,
        18,
        21,
        26,
        66,
        99,
        99,
        99,
        99,
        24,
        26,
        56,
        99,
        99,
        99,
        99,
        99,
        47,
        66,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99,
        99
      ];
      for (var j = 0;j < 64; j++) {
        var u = ffloor((UVQT[j] * sf + 50) / 100);
        if (u < 1) {
          u = 1;
        } else if (u > 255) {
          u = 255;
        }
        UVTable[ZigZag[j]] = u;
      }
      var aasf = [
        1,
        1.387039845,
        1.306562965,
        1.175875602,
        1,
        0.785694958,
        0.5411961,
        0.275899379
      ];
      var k = 0;
      for (var row = 0;row < 8; row++) {
        for (var col = 0;col < 8; col++) {
          fdtbl_Y[k] = 1 / (YTable[ZigZag[k]] * aasf[row] * aasf[col] * 8);
          fdtbl_UV[k] = 1 / (UVTable[ZigZag[k]] * aasf[row] * aasf[col] * 8);
          k++;
        }
      }
    }
    function computeHuffmanTbl(nrcodes, std_table) {
      var codevalue = 0;
      var pos_in_table = 0;
      var HT = new Array;
      for (var k = 1;k <= 16; k++) {
        for (var j = 1;j <= nrcodes[k]; j++) {
          HT[std_table[pos_in_table]] = [];
          HT[std_table[pos_in_table]][0] = codevalue;
          HT[std_table[pos_in_table]][1] = k;
          pos_in_table++;
          codevalue++;
        }
        codevalue *= 2;
      }
      return HT;
    }
    function initHuffmanTbl() {
      YDC_HT = computeHuffmanTbl(std_dc_luminance_nrcodes, std_dc_luminance_values);
      UVDC_HT = computeHuffmanTbl(std_dc_chrominance_nrcodes, std_dc_chrominance_values);
      YAC_HT = computeHuffmanTbl(std_ac_luminance_nrcodes, std_ac_luminance_values);
      UVAC_HT = computeHuffmanTbl(std_ac_chrominance_nrcodes, std_ac_chrominance_values);
    }
    function initCategoryNumber() {
      var nrlower = 1;
      var nrupper = 2;
      for (var cat = 1;cat <= 15; cat++) {
        for (var nr = nrlower;nr < nrupper; nr++) {
          category[32767 + nr] = cat;
          bitcode[32767 + nr] = [];
          bitcode[32767 + nr][1] = cat;
          bitcode[32767 + nr][0] = nr;
        }
        for (var nrneg = -(nrupper - 1);nrneg <= -nrlower; nrneg++) {
          category[32767 + nrneg] = cat;
          bitcode[32767 + nrneg] = [];
          bitcode[32767 + nrneg][1] = cat;
          bitcode[32767 + nrneg][0] = nrupper - 1 + nrneg;
        }
        nrlower <<= 1;
        nrupper <<= 1;
      }
    }
    function initRGBYUVTable() {
      for (var i = 0;i < 256; i++) {
        RGB_YUV_TABLE[i] = 19595 * i;
        RGB_YUV_TABLE[i + 256 >> 0] = 38470 * i;
        RGB_YUV_TABLE[i + 512 >> 0] = 7471 * i + 32768;
        RGB_YUV_TABLE[i + 768 >> 0] = -11059 * i;
        RGB_YUV_TABLE[i + 1024 >> 0] = -21709 * i;
        RGB_YUV_TABLE[i + 1280 >> 0] = 32768 * i + 8421375;
        RGB_YUV_TABLE[i + 1536 >> 0] = -27439 * i;
        RGB_YUV_TABLE[i + 1792 >> 0] = -5329 * i;
      }
    }
    function writeBits(bs) {
      var value = bs[0];
      var posval = bs[1] - 1;
      while (posval >= 0) {
        if (value & 1 << posval) {
          bytenew |= 1 << bytepos;
        }
        posval--;
        bytepos--;
        if (bytepos < 0) {
          if (bytenew == 255) {
            writeByte(255);
            writeByte(0);
          } else {
            writeByte(bytenew);
          }
          bytepos = 7;
          bytenew = 0;
        }
      }
    }
    function writeByte(value) {
      byteout.push(value);
    }
    function writeWord(value) {
      writeByte(value >> 8 & 255);
      writeByte(value & 255);
    }
    function fDCTQuant(data, fdtbl) {
      var d0, d1, d2, d3, d4, d5, d6, d7;
      var dataOff = 0;
      var i;
      var I8 = 8;
      var I64 = 64;
      for (i = 0;i < I8; ++i) {
        d0 = data[dataOff];
        d1 = data[dataOff + 1];
        d2 = data[dataOff + 2];
        d3 = data[dataOff + 3];
        d4 = data[dataOff + 4];
        d5 = data[dataOff + 5];
        d6 = data[dataOff + 6];
        d7 = data[dataOff + 7];
        var tmp0 = d0 + d7;
        var tmp7 = d0 - d7;
        var tmp1 = d1 + d6;
        var tmp6 = d1 - d6;
        var tmp2 = d2 + d5;
        var tmp5 = d2 - d5;
        var tmp3 = d3 + d4;
        var tmp4 = d3 - d4;
        var tmp10 = tmp0 + tmp3;
        var tmp13 = tmp0 - tmp3;
        var tmp11 = tmp1 + tmp2;
        var tmp12 = tmp1 - tmp2;
        data[dataOff] = tmp10 + tmp11;
        data[dataOff + 4] = tmp10 - tmp11;
        var z1 = (tmp12 + tmp13) * 0.707106781;
        data[dataOff + 2] = tmp13 + z1;
        data[dataOff + 6] = tmp13 - z1;
        tmp10 = tmp4 + tmp5;
        tmp11 = tmp5 + tmp6;
        tmp12 = tmp6 + tmp7;
        var z5 = (tmp10 - tmp12) * 0.382683433;
        var z2 = 0.5411961 * tmp10 + z5;
        var z4 = 1.306562965 * tmp12 + z5;
        var z3 = tmp11 * 0.707106781;
        var z11 = tmp7 + z3;
        var z13 = tmp7 - z3;
        data[dataOff + 5] = z13 + z2;
        data[dataOff + 3] = z13 - z2;
        data[dataOff + 1] = z11 + z4;
        data[dataOff + 7] = z11 - z4;
        dataOff += 8;
      }
      dataOff = 0;
      for (i = 0;i < I8; ++i) {
        d0 = data[dataOff];
        d1 = data[dataOff + 8];
        d2 = data[dataOff + 16];
        d3 = data[dataOff + 24];
        d4 = data[dataOff + 32];
        d5 = data[dataOff + 40];
        d6 = data[dataOff + 48];
        d7 = data[dataOff + 56];
        var tmp0p2 = d0 + d7;
        var tmp7p2 = d0 - d7;
        var tmp1p2 = d1 + d6;
        var tmp6p2 = d1 - d6;
        var tmp2p2 = d2 + d5;
        var tmp5p2 = d2 - d5;
        var tmp3p2 = d3 + d4;
        var tmp4p2 = d3 - d4;
        var tmp10p2 = tmp0p2 + tmp3p2;
        var tmp13p2 = tmp0p2 - tmp3p2;
        var tmp11p2 = tmp1p2 + tmp2p2;
        var tmp12p2 = tmp1p2 - tmp2p2;
        data[dataOff] = tmp10p2 + tmp11p2;
        data[dataOff + 32] = tmp10p2 - tmp11p2;
        var z1p2 = (tmp12p2 + tmp13p2) * 0.707106781;
        data[dataOff + 16] = tmp13p2 + z1p2;
        data[dataOff + 48] = tmp13p2 - z1p2;
        tmp10p2 = tmp4p2 + tmp5p2;
        tmp11p2 = tmp5p2 + tmp6p2;
        tmp12p2 = tmp6p2 + tmp7p2;
        var z5p2 = (tmp10p2 - tmp12p2) * 0.382683433;
        var z2p2 = 0.5411961 * tmp10p2 + z5p2;
        var z4p2 = 1.306562965 * tmp12p2 + z5p2;
        var z3p2 = tmp11p2 * 0.707106781;
        var z11p2 = tmp7p2 + z3p2;
        var z13p2 = tmp7p2 - z3p2;
        data[dataOff + 40] = z13p2 + z2p2;
        data[dataOff + 24] = z13p2 - z2p2;
        data[dataOff + 8] = z11p2 + z4p2;
        data[dataOff + 56] = z11p2 - z4p2;
        dataOff++;
      }
      var fDCTQuant;
      for (i = 0;i < I64; ++i) {
        fDCTQuant = data[i] * fdtbl[i];
        outputfDCTQuant[i] = fDCTQuant > 0 ? fDCTQuant + 0.5 | 0 : fDCTQuant - 0.5 | 0;
      }
      return outputfDCTQuant;
    }
    function writeAPP0() {
      writeWord(65504);
      writeWord(16);
      writeByte(74);
      writeByte(70);
      writeByte(73);
      writeByte(70);
      writeByte(0);
      writeByte(1);
      writeByte(1);
      writeByte(0);
      writeWord(1);
      writeWord(1);
      writeByte(0);
      writeByte(0);
    }
    function writeAPP1(exifBuffer) {
      if (!exifBuffer)
        return;
      writeWord(65505);
      if (exifBuffer[0] === 69 && exifBuffer[1] === 120 && exifBuffer[2] === 105 && exifBuffer[3] === 102) {
        writeWord(exifBuffer.length + 2);
      } else {
        writeWord(exifBuffer.length + 5 + 2);
        writeByte(69);
        writeByte(120);
        writeByte(105);
        writeByte(102);
        writeByte(0);
      }
      for (var i = 0;i < exifBuffer.length; i++) {
        writeByte(exifBuffer[i]);
      }
    }
    function writeSOF0(width, height) {
      writeWord(65472);
      writeWord(17);
      writeByte(8);
      writeWord(height);
      writeWord(width);
      writeByte(3);
      writeByte(1);
      writeByte(17);
      writeByte(0);
      writeByte(2);
      writeByte(17);
      writeByte(1);
      writeByte(3);
      writeByte(17);
      writeByte(1);
    }
    function writeDQT() {
      writeWord(65499);
      writeWord(132);
      writeByte(0);
      for (var i = 0;i < 64; i++) {
        writeByte(YTable[i]);
      }
      writeByte(1);
      for (var j = 0;j < 64; j++) {
        writeByte(UVTable[j]);
      }
    }
    function writeDHT() {
      writeWord(65476);
      writeWord(418);
      writeByte(0);
      for (var i = 0;i < 16; i++) {
        writeByte(std_dc_luminance_nrcodes[i + 1]);
      }
      for (var j = 0;j <= 11; j++) {
        writeByte(std_dc_luminance_values[j]);
      }
      writeByte(16);
      for (var k = 0;k < 16; k++) {
        writeByte(std_ac_luminance_nrcodes[k + 1]);
      }
      for (var l = 0;l <= 161; l++) {
        writeByte(std_ac_luminance_values[l]);
      }
      writeByte(1);
      for (var m = 0;m < 16; m++) {
        writeByte(std_dc_chrominance_nrcodes[m + 1]);
      }
      for (var n = 0;n <= 11; n++) {
        writeByte(std_dc_chrominance_values[n]);
      }
      writeByte(17);
      for (var o = 0;o < 16; o++) {
        writeByte(std_ac_chrominance_nrcodes[o + 1]);
      }
      for (var p = 0;p <= 161; p++) {
        writeByte(std_ac_chrominance_values[p]);
      }
    }
    function writeCOM(comments) {
      if (typeof comments === "undefined" || comments.constructor !== Array)
        return;
      comments.forEach((e) => {
        if (typeof e !== "string")
          return;
        writeWord(65534);
        var l = e.length;
        writeWord(l + 2);
        var i;
        for (i = 0;i < l; i++)
          writeByte(e.charCodeAt(i));
      });
    }
    function writeSOS() {
      writeWord(65498);
      writeWord(12);
      writeByte(3);
      writeByte(1);
      writeByte(0);
      writeByte(2);
      writeByte(17);
      writeByte(3);
      writeByte(17);
      writeByte(0);
      writeByte(63);
      writeByte(0);
    }
    function processDU(CDU, fdtbl, DC, HTDC, HTAC) {
      var EOB = HTAC[0];
      var M16zeroes = HTAC[240];
      var pos;
      var I16 = 16;
      var I63 = 63;
      var I64 = 64;
      var DU_DCT = fDCTQuant(CDU, fdtbl);
      for (var j = 0;j < I64; ++j) {
        DU[ZigZag[j]] = DU_DCT[j];
      }
      var Diff = DU[0] - DC;
      DC = DU[0];
      if (Diff == 0) {
        writeBits(HTDC[0]);
      } else {
        pos = 32767 + Diff;
        writeBits(HTDC[category[pos]]);
        writeBits(bitcode[pos]);
      }
      var end0pos = 63;
      for (;end0pos > 0 && DU[end0pos] == 0; end0pos--) {}
      if (end0pos == 0) {
        writeBits(EOB);
        return DC;
      }
      var i = 1;
      var lng;
      while (i <= end0pos) {
        var startpos = i;
        for (;DU[i] == 0 && i <= end0pos; ++i) {}
        var nrzeroes = i - startpos;
        if (nrzeroes >= I16) {
          lng = nrzeroes >> 4;
          for (var nrmarker = 1;nrmarker <= lng; ++nrmarker)
            writeBits(M16zeroes);
          nrzeroes = nrzeroes & 15;
        }
        pos = 32767 + DU[i];
        writeBits(HTAC[(nrzeroes << 4) + category[pos]]);
        writeBits(bitcode[pos]);
        i++;
      }
      if (end0pos != I63) {
        writeBits(EOB);
      }
      return DC;
    }
    function initCharLookupTable() {
      var sfcc = String.fromCharCode;
      for (var i = 0;i < 256; i++) {
        clt[i] = sfcc(i);
      }
    }
    this.encode = function(image, quality) {
      var time_start = new Date().getTime();
      if (quality)
        setQuality(quality);
      byteout = new Array;
      bytenew = 0;
      bytepos = 7;
      writeWord(65496);
      writeAPP0();
      writeCOM(image.comments);
      writeAPP1(image.exifBuffer);
      writeDQT();
      writeSOF0(image.width, image.height);
      writeDHT();
      writeSOS();
      var DCY = 0;
      var DCU = 0;
      var DCV = 0;
      bytenew = 0;
      bytepos = 7;
      this.encode.displayName = "_encode_";
      var imageData = image.data;
      var width = image.width;
      var height = image.height;
      var quadWidth = width * 4;
      var tripleWidth = width * 3;
      var x, y = 0;
      var r, g, b;
      var start, p, col, row, pos;
      while (y < height) {
        x = 0;
        while (x < quadWidth) {
          start = quadWidth * y + x;
          p = start;
          col = -1;
          row = 0;
          for (pos = 0;pos < 64; pos++) {
            row = pos >> 3;
            col = (pos & 7) * 4;
            p = start + row * quadWidth + col;
            if (y + row >= height) {
              p -= quadWidth * (y + 1 + row - height);
            }
            if (x + col >= quadWidth) {
              p -= x + col - quadWidth + 4;
            }
            r = imageData[p++];
            g = imageData[p++];
            b = imageData[p++];
            YDU[pos] = (RGB_YUV_TABLE[r] + RGB_YUV_TABLE[g + 256 >> 0] + RGB_YUV_TABLE[b + 512 >> 0] >> 16) - 128;
            UDU[pos] = (RGB_YUV_TABLE[r + 768 >> 0] + RGB_YUV_TABLE[g + 1024 >> 0] + RGB_YUV_TABLE[b + 1280 >> 0] >> 16) - 128;
            VDU[pos] = (RGB_YUV_TABLE[r + 1280 >> 0] + RGB_YUV_TABLE[g + 1536 >> 0] + RGB_YUV_TABLE[b + 1792 >> 0] >> 16) - 128;
          }
          DCY = processDU(YDU, fdtbl_Y, DCY, YDC_HT, YAC_HT);
          DCU = processDU(UDU, fdtbl_UV, DCU, UVDC_HT, UVAC_HT);
          DCV = processDU(VDU, fdtbl_UV, DCV, UVDC_HT, UVAC_HT);
          x += 32;
        }
        y += 8;
      }
      if (bytepos >= 0) {
        var fillbits = [];
        fillbits[1] = bytepos + 1;
        fillbits[0] = (1 << bytepos + 1) - 1;
        writeBits(fillbits);
      }
      writeWord(65497);
      if (typeof module2 === "undefined")
        return new Uint8Array(byteout);
      return Buffer.from(byteout);
      var jpegDataUri = "data:image/jpeg;base64," + btoa(byteout.join(""));
      byteout = [];
      var duration = new Date().getTime() - time_start;
      return jpegDataUri;
    };
    function setQuality(quality) {
      if (quality <= 0) {
        quality = 1;
      }
      if (quality > 100) {
        quality = 100;
      }
      if (currentQuality == quality)
        return;
      var sf = 0;
      if (quality < 50) {
        sf = Math.floor(5000 / quality);
      } else {
        sf = Math.floor(200 - quality * 2);
      }
      initQuantTables(sf);
      currentQuality = quality;
    }
    function init() {
      var time_start = new Date().getTime();
      if (!quality)
        quality = 50;
      initCharLookupTable();
      initHuffmanTbl();
      initCategoryNumber();
      initRGBYUVTable();
      setQuality(quality);
      var duration = new Date().getTime() - time_start;
    }
    init();
  }
  if (typeof module2 !== "undefined") {
    module2.exports = encode;
  } else if (typeof window !== "undefined") {
    window["jpeg-js"] = window["jpeg-js"] || {};
    window["jpeg-js"].encode = encode;
  }
  function encode(imgData, qu) {
    if (typeof qu === "undefined")
      qu = 50;
    var encoder = new JPEGEncoder(qu);
    var data = encoder.encode(imgData, qu);
    return {
      data,
      width: imgData.width,
      height: imgData.height
    };
  }
});

// node_modules/jpeg-js/lib/decoder.js
var require_decoder = __commonJS(function(exports2, module2) {
  var JpegImage = function jpegImage() {
    var dctZigZag = new Int32Array([
      0,
      1,
      8,
      16,
      9,
      2,
      3,
      10,
      17,
      24,
      32,
      25,
      18,
      11,
      4,
      5,
      12,
      19,
      26,
      33,
      40,
      48,
      41,
      34,
      27,
      20,
      13,
      6,
      7,
      14,
      21,
      28,
      35,
      42,
      49,
      56,
      57,
      50,
      43,
      36,
      29,
      22,
      15,
      23,
      30,
      37,
      44,
      51,
      58,
      59,
      52,
      45,
      38,
      31,
      39,
      46,
      53,
      60,
      61,
      54,
      47,
      55,
      62,
      63
    ]);
    var dctCos1 = 4017;
    var dctSin1 = 799;
    var dctCos3 = 3406;
    var dctSin3 = 2276;
    var dctCos6 = 1567;
    var dctSin6 = 3784;
    var dctSqrt2 = 5793;
    var dctSqrt1d2 = 2896;
    function constructor() {}
    function buildHuffmanTable(codeLengths, values) {
      var k = 0, code = [], i, j, length = 16;
      while (length > 0 && !codeLengths[length - 1])
        length--;
      code.push({ children: [], index: 0 });
      var p = code[0], q;
      for (i = 0;i < length; i++) {
        for (j = 0;j < codeLengths[i]; j++) {
          p = code.pop();
          p.children[p.index] = values[k];
          while (p.index > 0) {
            if (code.length === 0)
              throw new Error("Could not recreate Huffman Table");
            p = code.pop();
          }
          p.index++;
          code.push(p);
          while (code.length <= i) {
            code.push(q = { children: [], index: 0 });
            p.children[p.index] = q.children;
            p = q;
          }
          k++;
        }
        if (i + 1 < length) {
          code.push(q = { children: [], index: 0 });
          p.children[p.index] = q.children;
          p = q;
        }
      }
      return code[0].children;
    }
    function decodeScan(data, offset, frame, components, resetInterval, spectralStart, spectralEnd, successivePrev, successive, opts) {
      var precision = frame.precision;
      var samplesPerLine = frame.samplesPerLine;
      var scanLines = frame.scanLines;
      var mcusPerLine = frame.mcusPerLine;
      var progressive = frame.progressive;
      var { maxH, maxV } = frame;
      var startOffset = offset, bitsData = 0, bitsCount = 0;
      function readBit() {
        if (bitsCount > 0) {
          bitsCount--;
          return bitsData >> bitsCount & 1;
        }
        bitsData = data[offset++];
        if (bitsData == 255) {
          var nextByte = data[offset++];
          if (nextByte) {
            throw new Error("unexpected marker: " + (bitsData << 8 | nextByte).toString(16));
          }
        }
        bitsCount = 7;
        return bitsData >>> 7;
      }
      function decodeHuffman(tree) {
        var node = tree, bit;
        while ((bit = readBit()) !== null) {
          node = node[bit];
          if (typeof node === "number")
            return node;
          if (typeof node !== "object")
            throw new Error("invalid huffman sequence");
        }
        return null;
      }
      function receive(length) {
        var n = 0;
        while (length > 0) {
          var bit = readBit();
          if (bit === null)
            return;
          n = n << 1 | bit;
          length--;
        }
        return n;
      }
      function receiveAndExtend(length) {
        var n = receive(length);
        if (n >= 1 << length - 1)
          return n;
        return n + (-1 << length) + 1;
      }
      function decodeBaseline(component, zz) {
        var t = decodeHuffman(component.huffmanTableDC);
        var diff = t === 0 ? 0 : receiveAndExtend(t);
        zz[0] = component.pred += diff;
        var k = 1;
        while (k < 64) {
          var rs = decodeHuffman(component.huffmanTableAC);
          var s = rs & 15, r = rs >> 4;
          if (s === 0) {
            if (r < 15)
              break;
            k += 16;
            continue;
          }
          k += r;
          var z = dctZigZag[k];
          zz[z] = receiveAndExtend(s);
          k++;
        }
      }
      function decodeDCFirst(component, zz) {
        var t = decodeHuffman(component.huffmanTableDC);
        var diff = t === 0 ? 0 : receiveAndExtend(t) << successive;
        zz[0] = component.pred += diff;
      }
      function decodeDCSuccessive(component, zz) {
        zz[0] |= readBit() << successive;
      }
      var eobrun = 0;
      function decodeACFirst(component, zz) {
        if (eobrun > 0) {
          eobrun--;
          return;
        }
        var k = spectralStart, e = spectralEnd;
        while (k <= e) {
          var rs = decodeHuffman(component.huffmanTableAC);
          var s = rs & 15, r = rs >> 4;
          if (s === 0) {
            if (r < 15) {
              eobrun = receive(r) + (1 << r) - 1;
              break;
            }
            k += 16;
            continue;
          }
          k += r;
          var z = dctZigZag[k];
          zz[z] = receiveAndExtend(s) * (1 << successive);
          k++;
        }
      }
      var successiveACState = 0, successiveACNextValue;
      function decodeACSuccessive(component, zz) {
        var k = spectralStart, e = spectralEnd, r = 0;
        while (k <= e) {
          var z = dctZigZag[k];
          var direction = zz[z] < 0 ? -1 : 1;
          switch (successiveACState) {
            case 0:
              var rs = decodeHuffman(component.huffmanTableAC);
              var s = rs & 15, r = rs >> 4;
              if (s === 0) {
                if (r < 15) {
                  eobrun = receive(r) + (1 << r);
                  successiveACState = 4;
                } else {
                  r = 16;
                  successiveACState = 1;
                }
              } else {
                if (s !== 1)
                  throw new Error("invalid ACn encoding");
                successiveACNextValue = receiveAndExtend(s);
                successiveACState = r ? 2 : 3;
              }
              continue;
            case 1:
            case 2:
              if (zz[z])
                zz[z] += (readBit() << successive) * direction;
              else {
                r--;
                if (r === 0)
                  successiveACState = successiveACState == 2 ? 3 : 0;
              }
              break;
            case 3:
              if (zz[z])
                zz[z] += (readBit() << successive) * direction;
              else {
                zz[z] = successiveACNextValue << successive;
                successiveACState = 0;
              }
              break;
            case 4:
              if (zz[z])
                zz[z] += (readBit() << successive) * direction;
              break;
          }
          k++;
        }
        if (successiveACState === 4) {
          eobrun--;
          if (eobrun === 0)
            successiveACState = 0;
        }
      }
      function decodeMcu(component, decode, mcu, row, col) {
        var mcuRow = mcu / mcusPerLine | 0;
        var mcuCol = mcu % mcusPerLine;
        var blockRow = mcuRow * component.v + row;
        var blockCol = mcuCol * component.h + col;
        if (component.blocks[blockRow] === undefined && opts.tolerantDecoding)
          return;
        decode(component, component.blocks[blockRow][blockCol]);
      }
      function decodeBlock(component, decode, mcu) {
        var blockRow = mcu / component.blocksPerLine | 0;
        var blockCol = mcu % component.blocksPerLine;
        if (component.blocks[blockRow] === undefined && opts.tolerantDecoding)
          return;
        decode(component, component.blocks[blockRow][blockCol]);
      }
      var componentsLength = components.length;
      var component, i, j, k, n;
      var decodeFn;
      if (progressive) {
        if (spectralStart === 0)
          decodeFn = successivePrev === 0 ? decodeDCFirst : decodeDCSuccessive;
        else
          decodeFn = successivePrev === 0 ? decodeACFirst : decodeACSuccessive;
      } else {
        decodeFn = decodeBaseline;
      }
      var mcu = 0, marker;
      var mcuExpected;
      if (componentsLength == 1) {
        mcuExpected = components[0].blocksPerLine * components[0].blocksPerColumn;
      } else {
        mcuExpected = mcusPerLine * frame.mcusPerColumn;
      }
      if (!resetInterval)
        resetInterval = mcuExpected;
      var h, v;
      while (mcu < mcuExpected) {
        for (i = 0;i < componentsLength; i++)
          components[i].pred = 0;
        eobrun = 0;
        if (componentsLength == 1) {
          component = components[0];
          for (n = 0;n < resetInterval; n++) {
            decodeBlock(component, decodeFn, mcu);
            mcu++;
          }
        } else {
          for (n = 0;n < resetInterval; n++) {
            for (i = 0;i < componentsLength; i++) {
              component = components[i];
              h = component.h;
              v = component.v;
              for (j = 0;j < v; j++) {
                for (k = 0;k < h; k++) {
                  decodeMcu(component, decodeFn, mcu, j, k);
                }
              }
            }
            mcu++;
            if (mcu === mcuExpected)
              break;
          }
        }
        if (mcu === mcuExpected) {
          do {
            if (data[offset] === 255) {
              if (data[offset + 1] !== 0) {
                break;
              }
            }
            offset += 1;
          } while (offset < data.length - 2);
        }
        bitsCount = 0;
        marker = data[offset] << 8 | data[offset + 1];
        if (marker < 65280) {
          throw new Error("marker was not found");
        }
        if (marker >= 65488 && marker <= 65495) {
          offset += 2;
        } else
          break;
      }
      return offset - startOffset;
    }
    function buildComponentData(frame, component) {
      var lines = [];
      var blocksPerLine = component.blocksPerLine;
      var blocksPerColumn = component.blocksPerColumn;
      var samplesPerLine = blocksPerLine << 3;
      var R = new Int32Array(64), r = new Uint8Array(64);
      function quantizeAndInverse(zz, dataOut, dataIn) {
        var qt = component.quantizationTable;
        var v0, v1, v2, v3, v4, v5, v6, v7, t;
        var p = dataIn;
        var i;
        for (i = 0;i < 64; i++)
          p[i] = zz[i] * qt[i];
        for (i = 0;i < 8; ++i) {
          var row = 8 * i;
          if (p[1 + row] == 0 && p[2 + row] == 0 && p[3 + row] == 0 && p[4 + row] == 0 && p[5 + row] == 0 && p[6 + row] == 0 && p[7 + row] == 0) {
            t = dctSqrt2 * p[0 + row] + 512 >> 10;
            p[0 + row] = t;
            p[1 + row] = t;
            p[2 + row] = t;
            p[3 + row] = t;
            p[4 + row] = t;
            p[5 + row] = t;
            p[6 + row] = t;
            p[7 + row] = t;
            continue;
          }
          v0 = dctSqrt2 * p[0 + row] + 128 >> 8;
          v1 = dctSqrt2 * p[4 + row] + 128 >> 8;
          v2 = p[2 + row];
          v3 = p[6 + row];
          v4 = dctSqrt1d2 * (p[1 + row] - p[7 + row]) + 128 >> 8;
          v7 = dctSqrt1d2 * (p[1 + row] + p[7 + row]) + 128 >> 8;
          v5 = p[3 + row] << 4;
          v6 = p[5 + row] << 4;
          t = v0 - v1 + 1 >> 1;
          v0 = v0 + v1 + 1 >> 1;
          v1 = t;
          t = v2 * dctSin6 + v3 * dctCos6 + 128 >> 8;
          v2 = v2 * dctCos6 - v3 * dctSin6 + 128 >> 8;
          v3 = t;
          t = v4 - v6 + 1 >> 1;
          v4 = v4 + v6 + 1 >> 1;
          v6 = t;
          t = v7 + v5 + 1 >> 1;
          v5 = v7 - v5 + 1 >> 1;
          v7 = t;
          t = v0 - v3 + 1 >> 1;
          v0 = v0 + v3 + 1 >> 1;
          v3 = t;
          t = v1 - v2 + 1 >> 1;
          v1 = v1 + v2 + 1 >> 1;
          v2 = t;
          t = v4 * dctSin3 + v7 * dctCos3 + 2048 >> 12;
          v4 = v4 * dctCos3 - v7 * dctSin3 + 2048 >> 12;
          v7 = t;
          t = v5 * dctSin1 + v6 * dctCos1 + 2048 >> 12;
          v5 = v5 * dctCos1 - v6 * dctSin1 + 2048 >> 12;
          v6 = t;
          p[0 + row] = v0 + v7;
          p[7 + row] = v0 - v7;
          p[1 + row] = v1 + v6;
          p[6 + row] = v1 - v6;
          p[2 + row] = v2 + v5;
          p[5 + row] = v2 - v5;
          p[3 + row] = v3 + v4;
          p[4 + row] = v3 - v4;
        }
        for (i = 0;i < 8; ++i) {
          var col = i;
          if (p[1 * 8 + col] == 0 && p[2 * 8 + col] == 0 && p[3 * 8 + col] == 0 && p[4 * 8 + col] == 0 && p[5 * 8 + col] == 0 && p[6 * 8 + col] == 0 && p[7 * 8 + col] == 0) {
            t = dctSqrt2 * dataIn[i + 0] + 8192 >> 14;
            p[0 * 8 + col] = t;
            p[1 * 8 + col] = t;
            p[2 * 8 + col] = t;
            p[3 * 8 + col] = t;
            p[4 * 8 + col] = t;
            p[5 * 8 + col] = t;
            p[6 * 8 + col] = t;
            p[7 * 8 + col] = t;
            continue;
          }
          v0 = dctSqrt2 * p[0 * 8 + col] + 2048 >> 12;
          v1 = dctSqrt2 * p[4 * 8 + col] + 2048 >> 12;
          v2 = p[2 * 8 + col];
          v3 = p[6 * 8 + col];
          v4 = dctSqrt1d2 * (p[1 * 8 + col] - p[7 * 8 + col]) + 2048 >> 12;
          v7 = dctSqrt1d2 * (p[1 * 8 + col] + p[7 * 8 + col]) + 2048 >> 12;
          v5 = p[3 * 8 + col];
          v6 = p[5 * 8 + col];
          t = v0 - v1 + 1 >> 1;
          v0 = v0 + v1 + 1 >> 1;
          v1 = t;
          t = v2 * dctSin6 + v3 * dctCos6 + 2048 >> 12;
          v2 = v2 * dctCos6 - v3 * dctSin6 + 2048 >> 12;
          v3 = t;
          t = v4 - v6 + 1 >> 1;
          v4 = v4 + v6 + 1 >> 1;
          v6 = t;
          t = v7 + v5 + 1 >> 1;
          v5 = v7 - v5 + 1 >> 1;
          v7 = t;
          t = v0 - v3 + 1 >> 1;
          v0 = v0 + v3 + 1 >> 1;
          v3 = t;
          t = v1 - v2 + 1 >> 1;
          v1 = v1 + v2 + 1 >> 1;
          v2 = t;
          t = v4 * dctSin3 + v7 * dctCos3 + 2048 >> 12;
          v4 = v4 * dctCos3 - v7 * dctSin3 + 2048 >> 12;
          v7 = t;
          t = v5 * dctSin1 + v6 * dctCos1 + 2048 >> 12;
          v5 = v5 * dctCos1 - v6 * dctSin1 + 2048 >> 12;
          v6 = t;
          p[0 * 8 + col] = v0 + v7;
          p[7 * 8 + col] = v0 - v7;
          p[1 * 8 + col] = v1 + v6;
          p[6 * 8 + col] = v1 - v6;
          p[2 * 8 + col] = v2 + v5;
          p[5 * 8 + col] = v2 - v5;
          p[3 * 8 + col] = v3 + v4;
          p[4 * 8 + col] = v3 - v4;
        }
        for (i = 0;i < 64; ++i) {
          var sample = 128 + (p[i] + 8 >> 4);
          dataOut[i] = sample < 0 ? 0 : sample > 255 ? 255 : sample;
        }
      }
      requestMemoryAllocation(samplesPerLine * blocksPerColumn * 8);
      var i, j;
      for (var blockRow = 0;blockRow < blocksPerColumn; blockRow++) {
        var scanLine = blockRow << 3;
        for (i = 0;i < 8; i++)
          lines.push(new Uint8Array(samplesPerLine));
        for (var blockCol = 0;blockCol < blocksPerLine; blockCol++) {
          quantizeAndInverse(component.blocks[blockRow][blockCol], r, R);
          var offset = 0, sample = blockCol << 3;
          for (j = 0;j < 8; j++) {
            var line = lines[scanLine + j];
            for (i = 0;i < 8; i++)
              line[sample + i] = r[offset++];
          }
        }
      }
      return lines;
    }
    function clampTo8bit(a) {
      return a < 0 ? 0 : a > 255 ? 255 : a;
    }
    constructor.prototype = {
      load: function load(path) {
        var xhr = new XMLHttpRequest;
        xhr.open("GET", path, true);
        xhr.responseType = "arraybuffer";
        xhr.onload = function() {
          var data = new Uint8Array(xhr.response || xhr.mozResponseArrayBuffer);
          this.parse(data);
          if (this.onload)
            this.onload();
        }.bind(this);
        xhr.send(null);
      },
      parse: function parse(data) {
        var maxResolutionInPixels = this.opts.maxResolutionInMP * 1000 * 1000;
        var offset = 0, length = data.length;
        function readUint16() {
          var value = data[offset] << 8 | data[offset + 1];
          offset += 2;
          return value;
        }
        function readDataBlock() {
          var length = readUint16();
          var array = data.subarray(offset, offset + length - 2);
          offset += array.length;
          return array;
        }
        function prepareComponents(frame) {
          var maxH = 1, maxV = 1;
          var component, componentId;
          for (componentId in frame.components) {
            if (frame.components.hasOwnProperty(componentId)) {
              component = frame.components[componentId];
              if (maxH < component.h)
                maxH = component.h;
              if (maxV < component.v)
                maxV = component.v;
            }
          }
          var mcusPerLine = Math.ceil(frame.samplesPerLine / 8 / maxH);
          var mcusPerColumn = Math.ceil(frame.scanLines / 8 / maxV);
          for (componentId in frame.components) {
            if (frame.components.hasOwnProperty(componentId)) {
              component = frame.components[componentId];
              var blocksPerLine = Math.ceil(Math.ceil(frame.samplesPerLine / 8) * component.h / maxH);
              var blocksPerColumn = Math.ceil(Math.ceil(frame.scanLines / 8) * component.v / maxV);
              var blocksPerLineForMcu = mcusPerLine * component.h;
              var blocksPerColumnForMcu = mcusPerColumn * component.v;
              var blocksToAllocate = blocksPerColumnForMcu * blocksPerLineForMcu;
              var blocks = [];
              requestMemoryAllocation(blocksToAllocate * 256);
              for (var i = 0;i < blocksPerColumnForMcu; i++) {
                var row = [];
                for (var j = 0;j < blocksPerLineForMcu; j++)
                  row.push(new Int32Array(64));
                blocks.push(row);
              }
              component.blocksPerLine = blocksPerLine;
              component.blocksPerColumn = blocksPerColumn;
              component.blocks = blocks;
            }
          }
          frame.maxH = maxH;
          frame.maxV = maxV;
          frame.mcusPerLine = mcusPerLine;
          frame.mcusPerColumn = mcusPerColumn;
        }
        var jfif = null;
        var adobe = null;
        var pixels = null;
        var frame, resetInterval;
        var quantizationTables = [], frames = [];
        var huffmanTablesAC = [], huffmanTablesDC = [];
        var fileMarker = readUint16();
        var malformedDataOffset = -1;
        this.comments = [];
        if (fileMarker != 65496) {
          throw new Error("SOI not found");
        }
        fileMarker = readUint16();
        while (fileMarker != 65497) {
          var i, j, l;
          switch (fileMarker) {
            case 65280:
              break;
            case 65504:
            case 65505:
            case 65506:
            case 65507:
            case 65508:
            case 65509:
            case 65510:
            case 65511:
            case 65512:
            case 65513:
            case 65514:
            case 65515:
            case 65516:
            case 65517:
            case 65518:
            case 65519:
            case 65534:
              var appData = readDataBlock();
              if (fileMarker === 65534) {
                var comment = String.fromCharCode.apply(null, appData);
                this.comments.push(comment);
              }
              if (fileMarker === 65504) {
                if (appData[0] === 74 && appData[1] === 70 && appData[2] === 73 && appData[3] === 70 && appData[4] === 0) {
                  jfif = {
                    version: { major: appData[5], minor: appData[6] },
                    densityUnits: appData[7],
                    xDensity: appData[8] << 8 | appData[9],
                    yDensity: appData[10] << 8 | appData[11],
                    thumbWidth: appData[12],
                    thumbHeight: appData[13],
                    thumbData: appData.subarray(14, 14 + 3 * appData[12] * appData[13])
                  };
                }
              }
              if (fileMarker === 65505) {
                if (appData[0] === 69 && appData[1] === 120 && appData[2] === 105 && appData[3] === 102 && appData[4] === 0) {
                  this.exifBuffer = appData.subarray(5, appData.length);
                }
              }
              if (fileMarker === 65518) {
                if (appData[0] === 65 && appData[1] === 100 && appData[2] === 111 && appData[3] === 98 && appData[4] === 101 && appData[5] === 0) {
                  adobe = {
                    version: appData[6],
                    flags0: appData[7] << 8 | appData[8],
                    flags1: appData[9] << 8 | appData[10],
                    transformCode: appData[11]
                  };
                }
              }
              break;
            case 65499:
              var quantizationTablesLength = readUint16();
              var quantizationTablesEnd = quantizationTablesLength + offset - 2;
              while (offset < quantizationTablesEnd) {
                var quantizationTableSpec = data[offset++];
                requestMemoryAllocation(64 * 4);
                var tableData = new Int32Array(64);
                if (quantizationTableSpec >> 4 === 0) {
                  for (j = 0;j < 64; j++) {
                    var z = dctZigZag[j];
                    tableData[z] = data[offset++];
                  }
                } else if (quantizationTableSpec >> 4 === 1) {
                  for (j = 0;j < 64; j++) {
                    var z = dctZigZag[j];
                    tableData[z] = readUint16();
                  }
                } else
                  throw new Error("DQT: invalid table spec");
                quantizationTables[quantizationTableSpec & 15] = tableData;
              }
              break;
            case 65472:
            case 65473:
            case 65474:
              readUint16();
              frame = {};
              frame.extended = fileMarker === 65473;
              frame.progressive = fileMarker === 65474;
              frame.precision = data[offset++];
              frame.scanLines = readUint16();
              frame.samplesPerLine = readUint16();
              frame.components = {};
              frame.componentsOrder = [];
              var pixelsInFrame = frame.scanLines * frame.samplesPerLine;
              if (pixelsInFrame > maxResolutionInPixels) {
                var exceededAmount = Math.ceil((pixelsInFrame - maxResolutionInPixels) / 1e6);
                throw new Error(`maxResolutionInMP limit exceeded by ${exceededAmount}MP`);
              }
              var componentsCount = data[offset++], componentId;
              var maxH = 0, maxV = 0;
              for (i = 0;i < componentsCount; i++) {
                componentId = data[offset];
                var h = data[offset + 1] >> 4;
                var v = data[offset + 1] & 15;
                var qId = data[offset + 2];
                if (h <= 0 || v <= 0) {
                  throw new Error("Invalid sampling factor, expected values above 0");
                }
                frame.componentsOrder.push(componentId);
                frame.components[componentId] = {
                  h,
                  v,
                  quantizationIdx: qId
                };
                offset += 3;
              }
              prepareComponents(frame);
              frames.push(frame);
              break;
            case 65476:
              var huffmanLength = readUint16();
              for (i = 2;i < huffmanLength; ) {
                var huffmanTableSpec = data[offset++];
                var codeLengths = new Uint8Array(16);
                var codeLengthSum = 0;
                for (j = 0;j < 16; j++, offset++) {
                  codeLengthSum += codeLengths[j] = data[offset];
                }
                requestMemoryAllocation(16 + codeLengthSum);
                var huffmanValues = new Uint8Array(codeLengthSum);
                for (j = 0;j < codeLengthSum; j++, offset++)
                  huffmanValues[j] = data[offset];
                i += 17 + codeLengthSum;
                (huffmanTableSpec >> 4 === 0 ? huffmanTablesDC : huffmanTablesAC)[huffmanTableSpec & 15] = buildHuffmanTable(codeLengths, huffmanValues);
              }
              break;
            case 65501:
              readUint16();
              resetInterval = readUint16();
              break;
            case 65500:
              readUint16();
              readUint16();
              break;
            case 65498:
              var scanLength = readUint16();
              var selectorsCount = data[offset++];
              var components = [], component;
              for (i = 0;i < selectorsCount; i++) {
                component = frame.components[data[offset++]];
                var tableSpec = data[offset++];
                component.huffmanTableDC = huffmanTablesDC[tableSpec >> 4];
                component.huffmanTableAC = huffmanTablesAC[tableSpec & 15];
                components.push(component);
              }
              var spectralStart = data[offset++];
              var spectralEnd = data[offset++];
              var successiveApproximation = data[offset++];
              var processed = decodeScan(data, offset, frame, components, resetInterval, spectralStart, spectralEnd, successiveApproximation >> 4, successiveApproximation & 15, this.opts);
              offset += processed;
              break;
            case 65535:
              if (data[offset] !== 255) {
                offset--;
              }
              break;
            default:
              if (data[offset - 3] == 255 && data[offset - 2] >= 192 && data[offset - 2] <= 254) {
                offset -= 3;
                break;
              } else if (fileMarker === 224 || fileMarker == 225) {
                if (malformedDataOffset !== -1) {
                  throw new Error(`first unknown JPEG marker at offset ${malformedDataOffset.toString(16)}, second unknown JPEG marker ${fileMarker.toString(16)} at offset ${(offset - 1).toString(16)}`);
                }
                malformedDataOffset = offset - 1;
                const nextOffset = readUint16();
                if (data[offset + nextOffset - 2] === 255) {
                  offset += nextOffset - 2;
                  break;
                }
              }
              throw new Error("unknown JPEG marker " + fileMarker.toString(16));
          }
          fileMarker = readUint16();
        }
        if (frames.length != 1)
          throw new Error("only single frame JPEGs supported");
        for (var i = 0;i < frames.length; i++) {
          var cp = frames[i].components;
          for (var j in cp) {
            cp[j].quantizationTable = quantizationTables[cp[j].quantizationIdx];
            delete cp[j].quantizationIdx;
          }
        }
        this.width = frame.samplesPerLine;
        this.height = frame.scanLines;
        this.jfif = jfif;
        this.adobe = adobe;
        this.components = [];
        for (var i = 0;i < frame.componentsOrder.length; i++) {
          var component = frame.components[frame.componentsOrder[i]];
          this.components.push({
            lines: buildComponentData(frame, component),
            scaleX: component.h / frame.maxH,
            scaleY: component.v / frame.maxV
          });
        }
      },
      getData: function getData(width, height) {
        var scaleX = this.width / width, scaleY = this.height / height;
        var component1, component2, component3, component4;
        var component1Line, component2Line, component3Line, component4Line;
        var x, y;
        var offset = 0;
        var Y, Cb, Cr, K, C, M, Ye, R, G, B;
        var colorTransform;
        var dataLength = width * height * this.components.length;
        requestMemoryAllocation(dataLength);
        var data = new Uint8Array(dataLength);
        switch (this.components.length) {
          case 1:
            component1 = this.components[0];
            for (y = 0;y < height; y++) {
              component1Line = component1.lines[0 | y * component1.scaleY * scaleY];
              for (x = 0;x < width; x++) {
                Y = component1Line[0 | x * component1.scaleX * scaleX];
                data[offset++] = Y;
              }
            }
            break;
          case 2:
            component1 = this.components[0];
            component2 = this.components[1];
            for (y = 0;y < height; y++) {
              component1Line = component1.lines[0 | y * component1.scaleY * scaleY];
              component2Line = component2.lines[0 | y * component2.scaleY * scaleY];
              for (x = 0;x < width; x++) {
                Y = component1Line[0 | x * component1.scaleX * scaleX];
                data[offset++] = Y;
                Y = component2Line[0 | x * component2.scaleX * scaleX];
                data[offset++] = Y;
              }
            }
            break;
          case 3:
            colorTransform = true;
            if (this.adobe && this.adobe.transformCode)
              colorTransform = true;
            else if (typeof this.opts.colorTransform !== "undefined")
              colorTransform = !!this.opts.colorTransform;
            component1 = this.components[0];
            component2 = this.components[1];
            component3 = this.components[2];
            for (y = 0;y < height; y++) {
              component1Line = component1.lines[0 | y * component1.scaleY * scaleY];
              component2Line = component2.lines[0 | y * component2.scaleY * scaleY];
              component3Line = component3.lines[0 | y * component3.scaleY * scaleY];
              for (x = 0;x < width; x++) {
                if (!colorTransform) {
                  R = component1Line[0 | x * component1.scaleX * scaleX];
                  G = component2Line[0 | x * component2.scaleX * scaleX];
                  B = component3Line[0 | x * component3.scaleX * scaleX];
                } else {
                  Y = component1Line[0 | x * component1.scaleX * scaleX];
                  Cb = component2Line[0 | x * component2.scaleX * scaleX];
                  Cr = component3Line[0 | x * component3.scaleX * scaleX];
                  R = clampTo8bit(Y + 1.402 * (Cr - 128));
                  G = clampTo8bit(Y - 0.3441363 * (Cb - 128) - 0.71413636 * (Cr - 128));
                  B = clampTo8bit(Y + 1.772 * (Cb - 128));
                }
                data[offset++] = R;
                data[offset++] = G;
                data[offset++] = B;
              }
            }
            break;
          case 4:
            if (!this.adobe)
              throw new Error("Unsupported color mode (4 components)");
            colorTransform = false;
            if (this.adobe && this.adobe.transformCode)
              colorTransform = true;
            else if (typeof this.opts.colorTransform !== "undefined")
              colorTransform = !!this.opts.colorTransform;
            component1 = this.components[0];
            component2 = this.components[1];
            component3 = this.components[2];
            component4 = this.components[3];
            for (y = 0;y < height; y++) {
              component1Line = component1.lines[0 | y * component1.scaleY * scaleY];
              component2Line = component2.lines[0 | y * component2.scaleY * scaleY];
              component3Line = component3.lines[0 | y * component3.scaleY * scaleY];
              component4Line = component4.lines[0 | y * component4.scaleY * scaleY];
              for (x = 0;x < width; x++) {
                if (!colorTransform) {
                  C = component1Line[0 | x * component1.scaleX * scaleX];
                  M = component2Line[0 | x * component2.scaleX * scaleX];
                  Ye = component3Line[0 | x * component3.scaleX * scaleX];
                  K = component4Line[0 | x * component4.scaleX * scaleX];
                } else {
                  Y = component1Line[0 | x * component1.scaleX * scaleX];
                  Cb = component2Line[0 | x * component2.scaleX * scaleX];
                  Cr = component3Line[0 | x * component3.scaleX * scaleX];
                  K = component4Line[0 | x * component4.scaleX * scaleX];
                  C = 255 - clampTo8bit(Y + 1.402 * (Cr - 128));
                  M = 255 - clampTo8bit(Y - 0.3441363 * (Cb - 128) - 0.71413636 * (Cr - 128));
                  Ye = 255 - clampTo8bit(Y + 1.772 * (Cb - 128));
                }
                data[offset++] = 255 - C;
                data[offset++] = 255 - M;
                data[offset++] = 255 - Ye;
                data[offset++] = 255 - K;
              }
            }
            break;
          default:
            throw new Error("Unsupported color mode");
        }
        return data;
      },
      copyToImageData: function copyToImageData(imageData, formatAsRGBA) {
        var { width, height } = imageData;
        var imageDataArray = imageData.data;
        var data = this.getData(width, height);
        var i = 0, j = 0, x, y;
        var Y, K, C, M, R, G, B;
        switch (this.components.length) {
          case 1:
            for (y = 0;y < height; y++) {
              for (x = 0;x < width; x++) {
                Y = data[i++];
                imageDataArray[j++] = Y;
                imageDataArray[j++] = Y;
                imageDataArray[j++] = Y;
                if (formatAsRGBA) {
                  imageDataArray[j++] = 255;
                }
              }
            }
            break;
          case 3:
            for (y = 0;y < height; y++) {
              for (x = 0;x < width; x++) {
                R = data[i++];
                G = data[i++];
                B = data[i++];
                imageDataArray[j++] = R;
                imageDataArray[j++] = G;
                imageDataArray[j++] = B;
                if (formatAsRGBA) {
                  imageDataArray[j++] = 255;
                }
              }
            }
            break;
          case 4:
            for (y = 0;y < height; y++) {
              for (x = 0;x < width; x++) {
                C = data[i++];
                M = data[i++];
                Y = data[i++];
                K = data[i++];
                R = 255 - clampTo8bit(C * (1 - K / 255) + K);
                G = 255 - clampTo8bit(M * (1 - K / 255) + K);
                B = 255 - clampTo8bit(Y * (1 - K / 255) + K);
                imageDataArray[j++] = R;
                imageDataArray[j++] = G;
                imageDataArray[j++] = B;
                if (formatAsRGBA) {
                  imageDataArray[j++] = 255;
                }
              }
            }
            break;
          default:
            throw new Error("Unsupported color mode");
        }
      }
    };
    var totalBytesAllocated = 0;
    var maxMemoryUsageBytes = 0;
    function requestMemoryAllocation(increaseAmount = 0) {
      var totalMemoryImpactBytes = totalBytesAllocated + increaseAmount;
      if (totalMemoryImpactBytes > maxMemoryUsageBytes) {
        var exceededAmount = Math.ceil((totalMemoryImpactBytes - maxMemoryUsageBytes) / 1024 / 1024);
        throw new Error(`maxMemoryUsageInMB limit exceeded by at least ${exceededAmount}MB`);
      }
      totalBytesAllocated = totalMemoryImpactBytes;
    }
    constructor.resetMaxMemoryUsage = function(maxMemoryUsageBytes_) {
      totalBytesAllocated = 0;
      maxMemoryUsageBytes = maxMemoryUsageBytes_;
    };
    constructor.getBytesAllocated = function() {
      return totalBytesAllocated;
    };
    constructor.requestMemoryAllocation = requestMemoryAllocation;
    return constructor;
  }();
  if (typeof module2 !== "undefined") {
    module2.exports = decode;
  } else if (typeof window !== "undefined") {
    window["jpeg-js"] = window["jpeg-js"] || {};
    window["jpeg-js"].decode = decode;
  }
  function decode(jpegData, userOpts = {}) {
    var defaultOpts = {
      colorTransform: undefined,
      useTArray: false,
      formatAsRGBA: true,
      tolerantDecoding: true,
      maxResolutionInMP: 100,
      maxMemoryUsageInMB: 512
    };
    var opts = { ...defaultOpts, ...userOpts };
    var arr = new Uint8Array(jpegData);
    var decoder = new JpegImage;
    decoder.opts = opts;
    JpegImage.resetMaxMemoryUsage(opts.maxMemoryUsageInMB * 1024 * 1024);
    decoder.parse(arr);
    var channels = opts.formatAsRGBA ? 4 : 3;
    var bytesNeeded = decoder.width * decoder.height * channels;
    try {
      JpegImage.requestMemoryAllocation(bytesNeeded);
      var image = {
        width: decoder.width,
        height: decoder.height,
        exifBuffer: decoder.exifBuffer,
        data: opts.useTArray ? new Uint8Array(bytesNeeded) : Buffer.alloc(bytesNeeded)
      };
      if (decoder.comments.length > 0) {
        image["comments"] = decoder.comments;
      }
    } catch (err) {
      if (err instanceof RangeError) {
        throw new Error("Could not allocate enough memory for the image. " + "Required: " + bytesNeeded);
      }
      if (err instanceof ReferenceError) {
        if (err.message === "Buffer is not defined") {
          throw new Error("Buffer is not globally defined in this environment. " + "Consider setting useTArray to true");
        }
      }
      throw err;
    }
    decoder.copyToImageData(image, opts.formatAsRGBA);
    return image;
  }
});

// node_modules/jpeg-js/index.js
var require_jpeg_js = __commonJS(function(exports2, module2) {
  var encode = require_encoder();
  var decode = require_decoder();
  module2.exports = {
    encode,
    decode
  };
});

// src/plugin/image-engine.js
var require_image_engine = __commonJS(function(exports2, module2) {
  var { PNG } = require_png2();
  var jpeg = require_jpeg_js();
  var {
    LIMITS,
    GifError,
    normalizeOptions,
    buildPanel,
    buildSampler,
    tileRgbaFrame,
    formatBytes
  } = require_gif_engine();
  var PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  function detectMediaFormat(buffer) {
    if (!Buffer.isBuffer(buffer) || !buffer.length)
      return "";
    if (buffer.length >= 6) {
      const head = buffer.toString("ascii", 0, 6);
      if (head === "GIF87a" || head === "GIF89a")
        return "gif";
    }
    if (buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIG))
      return "png";
    if (buffer.length >= 3 && buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255)
      return "jpeg";
    return "";
  }
  function readPngSize(buffer) {
    if (buffer.length < 24 || buffer.toString("ascii", 12, 16) !== "IHDR") {
      throw new GifError("corrupt", "This PNG image is damaged or uses a format the plugin cannot read.");
    }
    return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
  }
  function readJpegSize(buffer) {
    let offset = 2;
    while (offset + 3 < buffer.length) {
      if (buffer[offset] !== 255) {
        offset++;
        continue;
      }
      while (offset < buffer.length && buffer[offset] === 255)
        offset++;
      if (offset >= buffer.length)
        break;
      const marker = buffer[offset++];
      if (marker === 216 || marker === 1 || marker >= 208 && marker <= 215)
        continue;
      if (marker === 217 || marker === 218)
        break;
      if (offset + 1 >= buffer.length)
        break;
      const length = buffer.readUInt16BE(offset);
      if (length < 2)
        break;
      const isSof = marker >= 192 && marker <= 207 && marker !== 196 && marker !== 200 && marker !== 204;
      if (isSof) {
        if (offset + 7 > buffer.length)
          break;
        return { height: buffer.readUInt16BE(offset + 3), width: buffer.readUInt16BE(offset + 5) };
      }
      offset += length;
    }
    throw new GifError("corrupt", "This JPEG image is damaged or uses a format the plugin cannot read.");
  }
  function checkDimensions(width, height, what) {
    if (!width || !height) {
      throw new GifError("corrupt", `This ${what} has no picture size.`);
    }
    if (width > LIMITS.maxDimension || height > LIMITS.maxDimension) {
      throw new GifError("too_big", `This ${what} is ${width} × ${height} pixels. The maximum is 2048 × 2048.`);
    }
  }
  function inspectImage(buffer) {
    if (!Buffer.isBuffer(buffer) || !buffer.length) {
      throw new GifError("empty", "This file is empty.");
    }
    if (buffer.length > LIMITS.maxSourceBytes) {
      throw new GifError("too_large", `This file is ${formatBytes(buffer.length)}. The maximum is 32 MB.`);
    }
    const format = detectMediaFormat(buffer);
    if (format === "png") {
      const size = readPngSize(buffer);
      checkDimensions(size.width, size.height, "PNG");
      let png;
      try {
        png = PNG.sync.read(buffer);
      } catch (_) {
        throw new GifError("corrupt", "This PNG image is damaged or uses a format the plugin cannot read. Try a standard PNG.");
      }
      checkDimensions(png.width, png.height, "PNG");
      return { format: "png", width: png.width, height: png.height, data: png.data, bytes: buffer.length };
    }
    if (format === "jpeg") {
      const size = readJpegSize(buffer);
      checkDimensions(size.width, size.height, "image");
      let decoded;
      try {
        decoded = jpeg.decode(buffer, { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 256 });
      } catch (_) {
        throw new GifError("corrupt", "This JPEG image is damaged or uses a format the plugin cannot read. Try a standard JPEG.");
      }
      checkDimensions(decoded.width, decoded.height, "image");
      return { format: "jpeg", width: decoded.width, height: decoded.height, data: decoded.data, bytes: buffer.length };
    }
    throw new GifError("not_image", "This file is not a PNG or JPEG image.");
  }
  function buildStillFrames(image, rawOptions, layout, buildOptions) {
    const options = normalizeOptions(rawOptions);
    const l = layout || {};
    const panel = buildPanel({
      cols: l.cols === undefined ? LIMITS.cols : l.cols,
      rows: l.rows === undefined ? LIMITS.rows : l.rows,
      tileSize: l.tileSize === undefined ? LIMITS.defaultTile : l.tileSize,
      gaps: options.gaps
    });
    const sampler = buildSampler(panel, image.width, image.height, options.fit);
    const { tiles, bytes, panelImage } = tileRgbaFrame(image.data, image.width, sampler, panel, buildOptions);
    if (bytes > LIMITS.maxCacheBytes) {
      throw new GifError("too_much_memory", "This image has too much detail to prepare. Try a smaller image.");
    }
    const frame = { tiles, delayMs: 0, baseDelayMs: 0 };
    if (panelImage)
      frame.panelImage = panelImage;
    return {
      kind: "image",
      format: image.format,
      width: image.width,
      height: image.height,
      loopCount: null,
      frameCount: 1,
      panel,
      frames: [frame],
      durationMs: 0,
      sourceBytes: Number(image.bytes) || 0,
      cacheBytes: bytes,
      options: { fit: options.fit, gaps: options.gaps, speed: options.speed }
    };
  }
  module2.exports = {
    detectMediaFormat,
    inspectImage,
    buildStillFrames
  };
});

// src/plugin/index.js
var fs = require("fs");
var path = require("path");
var os = require("os");
var crypto = require("crypto");
var { WSClient } = require_ws_client();
var {
  LIMITS,
  GifError,
  normalizeOptions,
  normalizeDelay,
  inspectGif,
  formatBytes,
  buildFrames
} = require_gif_engine();
var { detectMediaFormat, inspectImage, buildStillFrames } = require_image_engine();
var { PNG } = require_png2();
var { encodePngRgb } = require_png();
var VERSION = "1.8.0";
var STATE_VERSION = 7;
var SUPPORTED_STATE_VERSIONS = Object.freeze([1, 2, 3, 4, 5, 6, 7]);
var TILE_UUID = "com.freebuff.streamdock.gifdeck.tile";
var FALLBACK_PLUGIN_UUID = "com.freebuff.streamdock.gifdeck";
var DEMO_NAME = "Demo animation";
var MAX_SPEEDS = LIMITS.speeds;
var UPLOAD_CHUNK_LIMIT = 128 * 1024;
var STALE_UPLOAD_MS = 120000;
var MAX_SAVER_ITEMS = 200;
var SAVER_INTERVALS_SEC = Object.freeze([30, 60, 120, 300]);
var DEFAULT_SAVER_INTERVAL_SEC = 60;
var SAVER_IDLE_MINUTES = Object.freeze([1, 2, 3, 4, 5]);
var DEFAULT_SAVER_IDLE_MINUTES = 2;
var MAX_SAVER_SCREEN_OFF_MINUTES = 1440;
var DEFAULT_SAVER_SCREEN_OFF_MINUTES = 15;
var FADE_MS_CHOICES = Object.freeze([0, 250, 500, 1000, 2000]);
var DEFAULT_SAVER_FADE_MS = 500;
var DEFAULT_SAVER_WAKE_FADE_MS = 0;
var FADE_FRAME_MS = 35;
var FADE_MAX_STEPS = 24;
var SAVER_PRESSES_TO_STOP = 2;
var DOUBLE_PRESS_MS = 700;
var SIGNAL_DEDUPE_MS = 120;
var WAKE_GUARD_MS = 250;
var WAKE_PRESS_MAX_MS = 2000;
var TAKEOVER_TIMEOUT_MS = 1500;
var TAKEOVER_KICK_MS = 120;
var RESTORE_RETRY_MS = 700;
var RESTORE_MAX_ATTEMPTS = 3;
var SCREENSAVER_PROFILE_NAME = "GIF Deck Screensaver";
var MEDIA_EXT = Object.freeze({ gif: "gif", png: "png", jpeg: "jpg" });
var BACKUP_FORMAT = "gifdeck-backup";
var BACKUP_VERSION = 1;
var BACKUP_MAGIC = Buffer.from("GFDBKUP1", "ascii");
var BACKUP_HEADER_LIMIT = 1024 * 1024;
var MAX_BACKUP_BYTES = 256 * 1024 * 1024;
var BACKUP_CHUNK_SIZE = 48 * 1024;
var BACKUP_EXPORT_EXT = ".gifdeck-backup";
function findPluginRoot() {
  if (process.env.GIFDECK_PLUGIN_ROOT)
    return path.resolve(process.env.GIFDECK_PLUGIN_ROOT);
  const script = process.argv[1] ? path.resolve(process.argv[1]) : "";
  if (script) {
    const dir = path.dirname(script);
    if (path.basename(dir).toLowerCase() === "plugin")
      return path.dirname(dir);
    if (fs.existsSync(path.join(dir, "manifest.json")))
      return dir;
    return path.dirname(dir);
  }
  return path.resolve(".");
}
var PLUGIN_ROOT = findPluginRoot();
var LOG_DIR = path.join(PLUGIN_ROOT, "plugin", "log");
var LOG_FILE = path.join(LOG_DIR, "plugin.log");
var STATIC_DIR = path.join(PLUGIN_ROOT, "static");
var DEMO_FILE = path.join(STATIC_DIR, "demo.gif");
var SPLASH_DIR = path.join(STATIC_DIR, "tiles");
var FALLBACK_TILE = path.join(STATIC_DIR, "tile.png");
var PLUGIN_ICON_FILE = path.join(STATIC_DIR, "key-icon.png");
function initLog() {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    if (fs.existsSync(LOG_FILE) && fs.statSync(LOG_FILE).size > 2 * 1024 * 1024) {
      fs.renameSync(LOG_FILE, LOG_FILE + ".old");
    }
  } catch (_) {}
}
function log(...args) {
  const line = `[${new Date().toISOString()}] ` + args.map((a) => {
    if (a instanceof Error)
      return a.stack || a.message;
    if (typeof a === "string")
      return a;
    try {
      return JSON.stringify(a);
    } catch (_) {
      return String(a);
    }
  }).join(" ");
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, line + `
`, "utf8");
  } catch (_) {}
  try {
    console.error(line);
  } catch (_) {}
}
function argValue(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length)
    return process.argv[idx + 1];
  const pref = flag + "=";
  const found = process.argv.find((a) => a.startsWith(pref));
  return found ? found.slice(pref.length) : undefined;
}
var PORT = Number(argValue("-port"));
var PLUGIN_UUID = argValue("-pluginUUID") || FALLBACK_PLUGIN_UUID;
var REGISTER_EVENT = argValue("-registerEvent") || "registerPlugin";
var launchInfo = {};
try {
  launchInfo = JSON.parse(argValue("-info") || "{}");
} catch (_) {
  launchInfo = {};
}
function defaultDataDir() {
  const home = os.homedir();
  if (process.env.APPDATA) {
    return path.join(process.env.APPDATA, "HotSpot", "StreamDock", "pluginData", "com.freebuff.streamdock.gifdeck");
  }
  if (process.platform === "darwin") {
    return path.join(home, "Library", "Application Support", "HotSpot", "StreamDock", "pluginData", "com.freebuff.streamdock.gifdeck");
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, ".local", "share"), "HotSpot", "StreamDock", "pluginData", "com.freebuff.streamdock.gifdeck");
}
var DATA_DIR = process.env.GIFDECK_DATA_DIR ? path.resolve(process.env.GIFDECK_DATA_DIR) : defaultDataDir();
var GIFS_DIR = path.join(DATA_DIR, "gifs");
var MEDIA_DIR = path.join(DATA_DIR, "media");
var STATE_FILE = path.join(DATA_DIR, "state.json");
var RECOVERY_FILE = path.join(DATA_DIR, "recovery.json");
function cleanName(name, fallback) {
  let s = String(name === undefined || name === null ? "" : name).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[\\/]/g, " ").replace(/\s+/g, " ").trim();
  if (s.length > 90)
    s = s.slice(0, 87) + "...";
  return s || fallback || "My GIF";
}
function toNonNegativeInt(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}
function atomicWrite(file, data) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, data);
  try {
    fs.renameSync(tmp, file);
  } catch (_) {
    try {
      fs.copyFileSync(tmp, file);
    } finally {
      try {
        fs.unlinkSync(tmp);
      } catch (__) {}
    }
  }
}
function freshState() {
  return {
    version: STATE_VERSION,
    gifId: "",
    gifName: DEMO_NAME,
    gifSize: 0,
    options: { fit: "fill", gaps: true, speed: 1 },
    saver: {
      running: false,
      intervalSec: DEFAULT_SAVER_INTERVAL_SEC,
      autoStart: true,
      shuffle: false,
      idleMinutes: DEFAULT_SAVER_IDLE_MINUTES,
      screenOffMinutes: DEFAULT_SAVER_SCREEN_OFF_MINUTES,
      fadeMs: DEFAULT_SAVER_FADE_MS,
      wakeFadeMs: DEFAULT_SAVER_WAKE_FADE_MS,
      items: []
    }
  };
}
function normalizeMediaItem(input) {
  if (!input || typeof input !== "object")
    return null;
  const id = typeof input.id === "string" && /^[a-f0-9]{8,64}$/.test(input.id) ? input.id : "";
  const format = ["gif", "png", "jpeg"].includes(input.format) ? input.format : "";
  if (!id || !format)
    return null;
  const kind = format === "gif" ? "gif" : "image";
  const intIn = (value, min, max, fallback) => {
    const n = Math.floor(Number(value));
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
  };
  const item = {
    id,
    name: cleanName(input.name, kind === "gif" ? "Animation" : "Image"),
    kind,
    format,
    size: intIn(input.size, 0, LIMITS.maxSourceBytes, 0),
    width: intIn(input.width, 1, LIMITS.maxDimension, 1),
    height: intIn(input.height, 1, LIMITS.maxDimension, 1),
    frames: kind === "gif" ? intIn(input.frames, 1, LIMITS.maxFrames, 1) : 1,
    durationMs: kind === "gif" ? intIn(input.durationMs, 0, 3600000, 0) : 0
  };
  const intervalOverride = Number(input.intervalSec);
  if (SAVER_INTERVALS_SEC.includes(intervalOverride))
    item.intervalSec = intervalOverride;
  if (input.fit === "fill" || input.fit === "fit")
    item.fit = input.fit;
  return item;
}
function normalizeSaver(input) {
  const src = input && typeof input === "object" ? input : {};
  const interval = Number(src.intervalSec);
  const intervalSec = SAVER_INTERVALS_SEC.includes(interval) ? interval : DEFAULT_SAVER_INTERVAL_SEC;
  const idle = Number(src.idleMinutes);
  const idleMinutes = SAVER_IDLE_MINUTES.includes(idle) ? idle : DEFAULT_SAVER_IDLE_MINUTES;
  const screenOff = src.screenOffMinutes === undefined ? DEFAULT_SAVER_SCREEN_OFF_MINUTES : Number(src.screenOffMinutes);
  const screenOffMinutes = Number.isInteger(screenOff) && screenOff >= 0 && screenOff <= MAX_SAVER_SCREEN_OFF_MINUTES ? screenOff : DEFAULT_SAVER_SCREEN_OFF_MINUTES;
  const fade = src.fadeMs === undefined ? DEFAULT_SAVER_FADE_MS : Number(src.fadeMs);
  const fadeMs = FADE_MS_CHOICES.includes(fade) ? fade : DEFAULT_SAVER_FADE_MS;
  const wakeFade = src.wakeFadeMs === undefined ? DEFAULT_SAVER_WAKE_FADE_MS : Number(src.wakeFadeMs);
  const wakeFadeMs = FADE_MS_CHOICES.includes(wakeFade) ? wakeFade : DEFAULT_SAVER_WAKE_FADE_MS;
  const autoStart = src.autoStart === undefined ? true : !!src.autoStart;
  const shuffle = !!src.shuffle;
  const items = [];
  const seen = new Set;
  if (Array.isArray(src.items)) {
    for (const raw of src.items) {
      const item = normalizeMediaItem(raw);
      if (!item || seen.has(item.id))
        continue;
      seen.add(item.id);
      items.push(item);
      if (items.length >= MAX_SAVER_ITEMS)
        break;
    }
  }
  return { running: !!src.running && items.length > 0, intervalSec, autoStart, shuffle, idleMinutes, screenOffMinutes, fadeMs, wakeFadeMs, items };
}
function normalizeStored(input) {
  const out = freshState();
  if (!input || typeof input !== "object")
    return out;
  const id = typeof input.gifId === "string" && /^[a-f0-9]{8,64}$/.test(input.gifId) ? input.gifId : "";
  out.gifId = id;
  out.gifName = id ? cleanName(input.gifName) : DEMO_NAME;
  out.gifSize = id ? Math.max(0, Math.min(LIMITS.maxSourceBytes, Math.floor(Number(input.gifSize) || 0))) : 0;
  out.options = normalizeOptions(input.options);
  out.saver = normalizeSaver(input.saver);
  return out;
}
function stateEquals(a, b) {
  return JSON.stringify(normalizeStored(a)) === JSON.stringify(normalizeStored(b));
}
function saveDiskState(snapshot) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    atomicWrite(STATE_FILE, JSON.stringify(normalizeStored(snapshot), null, 2));
  } catch (err) {
    log("Could not save state.json:", err.message);
  }
}
function loadDiskState() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (parsed && SUPPORTED_STATE_VERSIONS.includes(parsed.version)) {
      return { state: normalizeStored(parsed), migrated: parsed.version !== STATE_VERSION };
    }
  } catch (_) {}
  return null;
}
var state = freshState();
var diskStateExisted = false;
var diskUpgraded = false;
var loadedDiskState = loadDiskState();
if (loadedDiskState) {
  state = loadedDiskState.state;
  diskStateExisted = true;
  diskUpgraded = loadedDiskState.migrated;
}
var ws = null;
var connected = false;
var globalSettingsLoaded = false;
var startupStarted = false;
var instances = new Map;
var devices = new Map;
var phase = "loading";
var statusNote = "";
var lastError = "";
var frameSet = null;
var activeMeta = { demo: true, name: DEMO_NAME, gifId: "" };
var currentFrameIndex = 0;
var runtimePaused = false;
var playTimer = null;
var frameDueAt = 0;
var screensaverActive = false;
var saverIndex = 0;
var saverTimer = null;
var saverDueAt = 0;
var displayOff = false;
var screenOffTimer = null;
var saverActivityAt = 0;
var saverRemainingMs = 0;
var fadeActive = false;
var fadeTiles = null;
var fadeBrightness = 0;
var wakeFadeToken = 0;
var wakeGuardUntil = 0;
var wakePressOpen = false;
var wakePressAt = 0;
var saverPresses = 0;
var saverPressResetTimer = null;
var lastSaverPressAt = 0;
var lastSaverSignalAt = 0;
var lastSaverSignalSource = "";
var takeoverState = "off";
var takeoverTimer = null;
var takeoverKickTimer = null;
var takeoverDevices = new Set;
var takeoverOldGone = false;
var takeoverOldContexts = new Set;
var restorePending = false;
var restoreDevices = new Set;
var restoreExpectedContexts = new Set;
var restoreAttempts = 0;
var restoreRetryTimer = null;
var saverBlocked = false;
var shuffleOrder = [];
var backupJob = null;
var backupLastBroadcast = 0;
var recoveryMarker = null;
var sceneRecovery = "";
var recoveryWatchTimer = null;
var recoveryRetryTimer = null;
var recoveryTargets = new Set;
var recoverySaverContexts = new Set;
var recoveryOldContexts = new Set;
var recoveryAttempts = 0;
var registeredDevices = new Set;
var saverRegistration = new Map;
var lastActivityAt = Date.now();
var idleTimer = null;
var buildSeq = 0;
var buildHandle = null;
var buildProgress = 0;
var lastProgressBroadcast = 0;
var geometryTimer = null;
var geometryRebuildPending = false;
var upload = null;
var uploadBusy = false;
var lastUploadBroadcast = 0;
var piActionContexts = new Set;
var piRequestContexts = new Set;
var piAppearSeen = false;
var splashUrls = new Map;
var blackTileUrls = new Map;
var pluginIconUrl = null;
var pluginIconLoadLogged = false;
function registerDevice(id, info) {
  if (!id || !info || typeof info !== "object")
    return;
  const size = info.size && typeof info.size === "object" ? info.size : {};
  const columns = Number(size.columns || info.columns || 0);
  const rows = Number(size.rows || info.rows || 0);
  devices.set(String(id), {
    name: String(info.name || ""),
    type: info.type,
    columns: Number.isFinite(columns) && columns > 0 ? Math.floor(columns) : 0,
    rows: Number.isFinite(rows) && rows > 0 ? Math.floor(rows) : 0
  });
}
if (launchInfo && Array.isArray(launchInfo.devices)) {
  for (const d of launchInfo.devices)
    registerDevice(d && d.id, d);
}
function computeDeckConfig() {
  const keys = [...instances.values()].filter((i) => i.isKeypad);
  const deviceCounts = new Map;
  for (const inst of keys)
    deviceCounts.set(inst.device, (deviceCounts.get(inst.device) || 0) + 1);
  let deviceId = null;
  let bestCount = 0;
  for (const [dev, count] of deviceCounts) {
    if (count > bestCount) {
      bestCount = count;
      deviceId = dev;
    }
  }
  const info = deviceId ? devices.get(deviceId) : null;
  let cols = info && info.columns > 0 ? info.columns : 5;
  let rows = info && info.rows > 0 ? info.rows : 3;
  if (cols * rows > 15) {
    if (rows === 3)
      cols = 5;
    else if (cols === 3)
      rows = 5;
    else {
      cols = Math.min(cols, 5);
      rows = Math.min(rows, 3);
    }
  }
  const ident = `${deviceId || ""} ${info && info.name ? info.name : ""}`.toLowerCase();
  if (/cn001|xf-cn001|stream controller|soomfon/.test(ident)) {
    cols = 5;
    rows = 3;
  }
  cols = Math.max(1, Math.min(6, cols));
  rows = Math.max(1, Math.min(6, rows));
  let tileSize = LIMITS.defaultTile;
  const sizeCounts = new Map;
  for (const inst of keys) {
    if (deviceId && inst.device !== deviceId)
      continue;
    sizeCounts.set(inst.tileSize, (sizeCounts.get(inst.tileSize) || 0) + 1);
  }
  let bestSizeCount = 0;
  for (const [size, count] of sizeCounts) {
    if (count > bestSizeCount) {
      bestSizeCount = count;
      tileSize = size;
    }
  }
  return { deviceId, cols, rows, tileSize, total: cols * rows };
}
function computeCoverage(cfg) {
  const present = new Set;
  for (const inst of instances.values()) {
    if (!inst.isKeypad)
      continue;
    if (cfg.deviceId !== null && inst.device !== cfg.deviceId)
      continue;
    if (inst.col < cfg.cols && inst.row < cfg.rows)
      present.add(`${inst.col},${inst.row}`);
  }
  const keys = [];
  const missing = [];
  for (let row = 0;row < cfg.rows; row++) {
    for (let col = 0;col < cfg.cols; col++) {
      const has = present.has(`${col},${row}`);
      keys.push({ col, row, present: has });
      if (!has)
        missing.push({ col, row });
    }
  }
  return { used: present.size, total: cfg.total, missing, keys };
}
function buildStatus() {
  const cfg = computeDeckConfig();
  const coverage = computeCoverage(cfg);
  const gif = frameSet ? {
    name: activeMeta.name || DEMO_NAME,
    demo: !!activeMeta.demo,
    kind: activeMeta.kind || "gif",
    format: activeMeta.format || frameSet.format || "gif",
    width: frameSet.width,
    height: frameSet.height,
    frames: frameSet.frames.length,
    durationMs: frameSet.durationMs,
    bytes: frameSet.sourceBytes,
    tileSize: frameSet.panel.tileSize,
    fit: frameSet.options.fit,
    gaps: frameSet.options.gaps,
    speed: frameSet.options.speed
  } : null;
  const saver = state.saver;
  const saverOn = screensaverActive && saver.items.length > 0;
  const currentSaver = saverOn && saver.items[saverIndex] ? saver.items[saverIndex] : null;
  return {
    type: "status",
    version: VERSION,
    phase,
    note: statusNote || "",
    error: lastError || "",
    progress: Math.max(0, Math.min(1, buildProgress)),
    paused: runtimePaused,
    canPause: !!(frameSet && frameSet.frames.length > 1 && phase === "ready" && !screensaverActive),
    uploadBusy,
    backupBusy: !!backupJob,
    backup: backupJob ? {
      kind: backupJob.kind,
      name: backupJob.name,
      sent: backupJob.kind === "export" ? backupJob.sent : backupJob.received,
      size: backupJob.size
    } : null,
    sceneRecovery,
    upload: upload ? {
      name: upload.name,
      received: upload.received,
      size: upload.size,
      target: upload.target
    } : null,
    options: { fit: state.options.fit, gaps: state.options.gaps, speed: state.options.speed },
    gif,
    main: { name: state.gifName || DEMO_NAME, demo: !state.gifId },
    screensaver: {
      active: saverOn,
      running: !!saver.running,
      intervalSec: saver.intervalSec,
      autoStart: !!saver.autoStart,
      shuffle: !!saver.shuffle,
      autoStartBlocked: !!saverBlocked,
      idleMinutes: saver.idleMinutes,
      idleMinutesChoices: [...SAVER_IDLE_MINUTES],
      idleArmed: !screensaverActive && !!idleTimer,
      idleRemainingMs: !screensaverActive && saver.autoStart && idleTimer ? Math.max(0, lastActivityAt + idleTimeoutMs() - Date.now()) : 0,
      pressCount: saverOn ? saverPresses : 0,
      pressesToStop: SAVER_PRESSES_TO_STOP,
      doublePressMs: DOUBLE_PRESS_MS,
      profileTakeover: !screensaverActive ? "off" : takeoverState,
      fullDeckProfile: saverOn && (takeoverState === "pending" || takeoverState === "active"),
      items: saver.items.map((it) => {
        const out = {
          id: it.id,
          name: it.name,
          kind: it.kind,
          format: it.format,
          width: it.width,
          height: it.height,
          frames: it.frames,
          durationMs: it.durationMs,
          size: it.size
        };
        if (it.intervalSec)
          out.intervalSec = it.intervalSec;
        if (it.fit)
          out.fit = it.fit;
        return out;
      }),
      index: saverOn ? saverIndex : -1,
      currentId: currentSaver ? currentSaver.id : "",
      nextChangeMs: saverOn && saverDueAt ? Math.max(0, saverDueAt - Date.now()) : 0,
      screenOffMinutes: saver.screenOffMinutes,
      maxScreenOffMinutes: MAX_SAVER_SCREEN_OFF_MINUTES,
      fadeMs: saver.fadeMs,
      wakeFadeMs: saver.wakeFadeMs,
      fadeChoices: [...FADE_MS_CHOICES],
      displayOff: saverOn && displayOff,
      screenOffInMs: saverOn && !displayOff && screenOffTimer ? Math.max(0, saverActivityAt + screenOffTimeoutMs() - Date.now()) : 0,
      maxItems: MAX_SAVER_ITEMS,
      intervals: [...SAVER_INTERVALS_SEC]
    },
    coverage: {
      used: coverage.used,
      total: coverage.total,
      missing: coverage.missing,
      cols: cfg.cols,
      rows: cfg.rows,
      keys: coverage.keys,
      device: cfg.deviceId || ""
    }
  };
}
function getPiTargets() {
  if (piActionContexts.size)
    return [...piActionContexts];
  if (piAppearSeen)
    return [];
  return [...piRequestContexts];
}
function sendToPI(action, payload) {
  if (!ws || ws.closed)
    return;
  for (const context of getPiTargets()) {
    ws.send(JSON.stringify({
      event: "sendToPropertyInspector",
      action: action || TILE_UUID,
      context,
      payload
    }));
  }
}
function replyError(action, message) {
  sendToPI(action, { type: "error", message });
}
function rejectBackupBusy(action) {
  if (!backupJob)
    return false;
  replyError(action, "Wait for the backup to finish first.");
  return true;
}
function broadcastStatus() {
  if (!ws || ws.closed || !getPiTargets().length)
    return;
  sendToPI(TILE_UUID, buildStatus());
}
function sendImage(context, dataUrl) {
  if (!ws || ws.closed || !context || !dataUrl)
    return;
  ws.send(JSON.stringify({
    event: "setImage",
    context,
    payload: { image: dataUrl, target: 0 }
  }));
}
function loadSplashUrl(inst) {
  let file = null;
  if (inst && inst.row < 3 && inst.col < 5)
    file = path.join(SPLASH_DIR, `tile-${inst.col}-${inst.row}.png`);
  if (!file || !fs.existsSync(file))
    file = FALLBACK_TILE;
  if (splashUrls.has(file))
    return splashUrls.get(file);
  let url = "";
  try {
    url = "data:image/png;base64," + fs.readFileSync(file).toString("base64");
  } catch (err) {
    log("Could not read placeholder tile:", err.message);
  }
  splashUrls.set(file, url);
  return url;
}
function blackImageUrl(tileSize) {
  const raw = Math.floor(Number(tileSize) || LIMITS.defaultTile);
  const size = Math.max(LIMITS.minTile, Math.min(LIMITS.maxTile, raw));
  if (blackTileUrls.has(size))
    return blackTileUrls.get(size);
  const png = new PNG({ width: size, height: size });
  png.data.fill(0);
  for (let i = 3;i < png.data.length; i += 4)
    png.data[i] = 255;
  const url = "data:image/png;base64," + PNG.sync.write(png).toString("base64");
  blackTileUrls.set(size, url);
  return url;
}
function loadPluginIconUrl() {
  if (pluginIconUrl !== null)
    return pluginIconUrl;
  let url = "";
  try {
    url = "data:image/png;base64," + fs.readFileSync(PLUGIN_ICON_FILE).toString("base64");
  } catch (err) {
    if (!pluginIconLoadLogged) {
      pluginIconLoadLogged = true;
      log("Could not read the plugin key icon:", err.message);
    }
  }
  pluginIconUrl = url;
  return url;
}
function isRecoverySaverKey(inst) {
  return sceneRecovery === "pending" && !!inst && inst.isKeypad && recoverySaverContexts.has(inst.context);
}
function showsTriggerIcon(inst) {
  if (!inst || !inst.isKeypad)
    return false;
  if (isRecoverySaverKey(inst))
    return false;
  if (hasFullOwnCoverage())
    return false;
  if (!screensaverActive)
    return true;
  if (takeoverState === "pending")
    return takeoverOldContexts.has(inst.context);
  if (takeoverState === "off")
    return !recoveryPreventsTakeover();
  return false;
}
function hasTriggerIconInstances() {
  for (const inst of instances.values()) {
    if (showsTriggerIcon(inst))
      return true;
  }
  return false;
}
function sendSplash(inst) {
  if (!inst || !inst.isKeypad)
    return;
  if (displayOff) {
    sendImage(inst.context, blackImageUrl(inst.tileSize));
    return;
  }
  if (isRecoverySaverKey(inst))
    return;
  if (showsTriggerIcon(inst)) {
    const icon = loadPluginIconUrl();
    if (icon) {
      sendImage(inst.context, icon);
      return;
    }
    const fallback = loadSplashUrl(inst);
    if (fallback)
      sendImage(inst.context, fallback);
    return;
  }
  if (screensaverActive) {
    sendImage(inst.context, blackImageUrl(inst.tileSize));
    return;
  }
  const url = loadSplashUrl(inst);
  if (url)
    sendImage(inst.context, url);
}
function paintContext(inst, frameIdx) {
  if (!inst || !inst.isKeypad)
    return false;
  if (displayOff) {
    sendImage(inst.context, blackImageUrl(inst.tileSize));
    return true;
  }
  if (isRecoverySaverKey(inst))
    return false;
  if (showsTriggerIcon(inst)) {
    sendSplash(inst);
    return true;
  }
  if (!frameSet)
    return false;
  if (screensaverActive && (!activeMeta || !activeMeta.saver))
    return false;
  const panel = frameSet.panel;
  if (inst.col < 0 || inst.col >= panel.cols || inst.row < 0 || inst.row >= panel.rows)
    return false;
  if (inst.tileSize !== panel.tileSize)
    return false;
  if (fadeActive && fadeTiles && fadeTiles.length) {
    const fading = fadeTiles[inst.row * panel.cols + inst.col];
    if (fading) {
      sendImage(inst.context, fading);
      return true;
    }
  }
  const frame = frameSet.frames[frameIdx];
  if (!frame)
    return false;
  const image = frame.tiles[inst.row * panel.cols + inst.col];
  if (!image)
    return false;
  sendImage(inst.context, image);
  return true;
}
function paintAll(frameIdx) {
  if (!frameSet)
    return;
  for (const inst of instances.values())
    paintContext(inst, frameIdx);
}
function paintOrSplash(inst) {
  if (!paintContext(inst, currentFrameIndex))
    sendSplash(inst);
}
function hasPlayableInstances() {
  if (!frameSet)
    return false;
  const panel = frameSet.panel;
  for (const inst of instances.values()) {
    if (!inst.isKeypad)
      continue;
    if (showsTriggerIcon(inst) || isRecoverySaverKey(inst))
      continue;
    if (inst.tileSize === panel.tileSize && inst.col < panel.cols && inst.row < panel.rows)
      return true;
  }
  return false;
}
function panelMatchesConfig(panel, cfg) {
  return panel.cols === cfg.cols && panel.rows === cfg.rows && panel.tileSize === cfg.tileSize;
}
function stopTimer() {
  if (playTimer) {
    clearTimeout(playTimer);
    playTimer = null;
  }
}
function scheduleTick() {
  stopTimer();
  if (!frameSet || phase !== "ready" || runtimePaused || displayOff || frameSet.frames.length <= 1 || !hasPlayableInstances())
    return;
  const wait = Math.max(4, frameDueAt - Date.now());
  playTimer = setTimeout(tick, wait);
}
function tick() {
  playTimer = null;
  if (!frameSet || phase !== "ready" || runtimePaused || displayOff || !hasPlayableInstances())
    return;
  const now = Date.now();
  if (now + 1 >= frameDueAt) {
    currentFrameIndex = (currentFrameIndex + 1) % frameSet.frames.length;
    paintAll(currentFrameIndex);
    frameDueAt += frameSet.frames[currentFrameIndex].delayMs;
    if (frameDueAt <= now - 200)
      frameDueAt = now + frameSet.frames[currentFrameIndex].delayMs;
  }
  scheduleTick();
}
function startPlayback(paint, opts) {
  stopTimer();
  if (displayOff) {
    if (paint !== false && frameSet && phase === "ready")
      paintAll(currentFrameIndex);
    return;
  }
  if (!frameSet || phase !== "ready" || runtimePaused)
    return;
  if (!hasPlayableInstances()) {
    if (paint !== false && hasTriggerIconInstances())
      paintAll(currentFrameIndex);
    return;
  }
  if (paint !== false)
    paintAll(currentFrameIndex, opts);
  if (frameSet.frames.length <= 1)
    return;
  frameDueAt = Date.now() + frameSet.frames[currentFrameIndex].delayMs;
  scheduleTick();
}
function retimeFrames(speed) {
  if (!frameSet)
    return;
  const s = normalizeOptions({ ...state.options, speed }).speed;
  let total = 0;
  for (const frame of frameSet.frames) {
    frame.delayMs = Math.max(LIMITS.minDelayMs, Math.round(frame.baseDelayMs / s));
    total += frame.delayMs;
  }
  frameSet.durationMs = total;
  frameSet.options.speed = s;
}
function togglePause() {
  if (screensaverActive)
    return;
  if (!frameSet || phase !== "ready" || frameSet.frames.length <= 1)
    return;
  runtimePaused = !runtimePaused;
  if (runtimePaused) {
    stopTimer();
  } else {
    frameDueAt = Date.now() + frameSet.frames[currentFrameIndex].delayMs;
    startPlayback(true);
  }
  broadcastStatus();
}
function humanizeError(err) {
  if (err && err.name === "GifError" && err.message)
    return err.message;
  if (err && err.code === "ENOENT" && String(err.message).includes("demo.gif")) {
    return "The bundled demo GIF is missing. Reinstall the plugin.";
  }
  if (err && /demo\.gif/.test(String(err.message))) {
    return "The bundled demo GIF is missing. Reinstall the plugin.";
  }
  return "Could not prepare this GIF or image. Try a smaller or simpler file.";
}
function clearFadeState() {
  fadeActive = false;
  fadeTiles = null;
  fadeBrightness = 0;
}
function mediaIdentity(meta) {
  if (!meta)
    return "";
  if (meta.saver)
    return "saver:" + (meta.mediaId || meta.gifId || meta.name || "");
  if (meta.gifId)
    return "main:" + meta.gifId;
  return "main:demo";
}
function fadeCurve(t) {
  const x = Math.max(0, Math.min(1, t));
  return x * x * (3 - 2 * x);
}
function decodeFrameTilesForFade(set, frameIdx) {
  const frame = set && set.frames ? set.frames[frameIdx] : null;
  if (!frame || !Array.isArray(frame.tiles))
    return null;
  const size = set.panel.tileSize;
  const raw = new Array(frame.tiles.length);
  for (let i = 0;i < frame.tiles.length; i++) {
    const url = frame.tiles[i];
    if (typeof url !== "string")
      return null;
    const comma = url.indexOf(",");
    if (comma < 0)
      return null;
    const png = PNG.sync.read(Buffer.from(url.slice(comma + 1), "base64"));
    if (png.width !== size || png.height !== size)
      return null;
    const rgb = new Uint8Array(size * size * 3);
    const data = png.data;
    for (let src = 0, dst = 0;src < data.length; src += 4) {
      rgb[dst++] = data[src];
      rgb[dst++] = data[src + 1];
      rgb[dst++] = data[src + 2];
    }
    raw[i] = rgb;
  }
  return raw;
}
function buildFadeTileUrls(rawTiles, size, brightness) {
  const urls = new Array(rawTiles.length);
  const level = Math.max(0, Math.min(1, brightness));
  if (level <= 0.001) {
    const black = blackImageUrl(size);
    urls.fill(black);
    return urls;
  }
  const lut = new Uint8Array(256);
  for (let v = 0;v < 256; v++)
    lut[v] = Math.round(v * level);
  const rgb = new Uint8Array(size * size * 3);
  for (let t = 0;t < rawTiles.length; t++) {
    const src = rawTiles[t];
    for (let i = 0;i < src.length; i++)
      rgb[i] = lut[src[i]];
    const png = encodePngRgb(size, size, rgb, 1);
    urls[t] = "data:image/png;base64," + png.toString("base64");
  }
  return urls;
}
function fadeStepCount(duration) {
  return Math.max(2, Math.min(FADE_MAX_STEPS, Math.round(duration / FADE_FRAME_MS)));
}
function fadeCancelled(seq, handle) {
  return seq !== buildSeq || handle && handle.cancelled || shuttingDown || displayOff;
}
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
}
function paintBlackForFade(count, size, frameIdx) {
  fadeActive = true;
  fadeBrightness = 0;
  fadeTiles = new Array(count).fill(blackImageUrl(size));
  paintAll(frameIdx);
}
async function fadeOutToBlack(seq, handle, startBrightness) {
  if (!frameSet || !hasPlayableInstances() || displayOff)
    return true;
  const size = frameSet.panel.tileSize;
  const count = frameSet.panel.tiles.length;
  const startLevel = Math.max(0, Math.min(1, Number(startBrightness) || 0));
  if (startLevel <= 0.001) {
    paintBlackForFade(count, size, currentFrameIndex);
    return true;
  }
  let raw = null;
  try {
    raw = decodeFrameTilesForFade(frameSet, currentFrameIndex);
  } catch (err) {
    log("Fade out skipped:", err && err.message ? err.message : err);
  }
  if (!raw) {
    paintBlackForFade(count, size, currentFrameIndex);
    return true;
  }
  const duration = Math.max(1, Math.round(state.saver.fadeMs / 2));
  const steps = fadeStepCount(duration);
  const startedAt = Date.now();
  fadeActive = true;
  for (let step = 1;step <= steps; step++) {
    const wait = startedAt + duration * step / steps - Date.now();
    if (wait > 0)
      await sleepMs(wait);
    if (fadeCancelled(seq, handle))
      return false;
    const t = step / steps;
    fadeBrightness = startLevel * (1 - fadeCurve(t));
    try {
      fadeTiles = buildFadeTileUrls(raw, size, fadeBrightness);
    } catch (err) {
      log("Fade out skipped:", err && err.message ? err.message : err);
      paintBlackForFade(count, size, currentFrameIndex);
      return true;
    }
    paintAll(currentFrameIndex);
  }
  return true;
}
async function fadeInFromBlack(seq, handle, set, options) {
  const opts = options && typeof options === "object" ? options : {};
  if (!set || !Array.isArray(set.frames) || !set.frames.length || displayOff) {
    return { ok: true, painted: false };
  }
  const frameIdx = Number.isInteger(opts.frameIdx) && opts.frameIdx >= 0 && opts.frameIdx < set.frames.length ? opts.frameIdx : 0;
  const durationOpt = Number(opts.durationMs);
  const duration = Math.max(1, Math.round(Number.isFinite(durationOpt) && durationOpt > 0 ? durationOpt : state.saver.fadeMs / 2));
  const isCancelled = typeof opts.isCancelled === "function" ? opts.isCancelled : () => fadeCancelled(seq, handle);
  const size = set.panel.tileSize;
  const count = set.panel.tiles.length;
  let raw = null;
  try {
    raw = decodeFrameTilesForFade(set, frameIdx);
  } catch (err) {
    log("Fade in skipped:", err && err.message ? err.message : err);
  }
  if (!raw) {
    clearFadeState();
    paintAll(frameIdx);
    return { ok: true, painted: true };
  }
  const steps = fadeStepCount(duration);
  const startedAt = Date.now();
  fadeActive = true;
  fadeBrightness = 0;
  fadeTiles = new Array(count).fill(blackImageUrl(size));
  for (let step = 1;step < steps; step++) {
    const wait = startedAt + duration * step / steps - Date.now();
    if (wait > 0)
      await sleepMs(wait);
    if (isCancelled())
      return { ok: false, painted: false };
    fadeBrightness = fadeCurve(step / steps);
    try {
      fadeTiles = buildFadeTileUrls(raw, size, fadeBrightness);
    } catch (err) {
      log("Fade in skipped:", err && err.message ? err.message : err);
      clearFadeState();
      paintAll(frameIdx);
      return { ok: true, painted: true };
    }
    paintAll(frameIdx);
  }
  const wait = startedAt + duration - Date.now();
  if (wait > 0)
    await sleepMs(wait);
  if (isCancelled())
    return { ok: false, painted: false };
  clearFadeState();
  paintAll(frameIdx);
  return { ok: true, painted: true };
}
function startWakeFade() {
  if (!screensaverActive || displayOff || shuttingDown || runtimePaused)
    return false;
  if (!frameSet || phase !== "ready" || !hasPlayableInstances())
    return false;
  const duration = state.saver.wakeFadeMs;
  if (!(duration > 0))
    return false;
  const set = frameSet;
  const frameIdx = currentFrameIndex >= 0 && currentFrameIndex < set.frames.length ? currentFrameIndex : 0;
  const seq = buildSeq;
  const token = wakeFadeToken;
  const isCancelled = () => token !== wakeFadeToken || seq !== buildSeq || !screensaverActive || displayOff || shuttingDown;
  paintBlackForFade(set.panel.tiles.length, set.panel.tileSize, frameIdx);
  (async () => {
    let result = { ok: true, painted: false };
    try {
      result = await fadeInFromBlack(seq, null, set, { frameIdx, durationMs: duration, isCancelled });
    } catch (err) {
      log("Wake fade skipped:", err && err.message ? err.message : err);
      if (!isCancelled()) {
        clearFadeState();
        paintAll(frameIdx);
        result = { ok: true, painted: true };
      }
    }
    if (isCancelled())
      return;
    if (result && result.ok)
      startPlayback(false);
  })();
  return true;
}
function resolveMainSource() {
  if (state.gifId) {
    const file = path.join(GIFS_DIR, `${state.gifId}.gif`);
    if (fs.existsSync(file)) {
      return {
        buffer: fs.readFileSync(file),
        meta: { demo: false, name: state.gifName || "My GIF", kind: "gif", format: "gif", gifId: state.gifId },
        note: ""
      };
    }
    return {
      buffer: fs.readFileSync(DEMO_FILE),
      meta: { demo: true, name: DEMO_NAME, kind: "gif", format: "gif", gifId: "" },
      note: "Your saved GIF file was missing, so the demo is showing. Choose a GIF again."
    };
  }
  return {
    buffer: fs.readFileSync(DEMO_FILE),
    meta: { demo: true, name: DEMO_NAME, kind: "gif", format: "gif", gifId: "" },
    note: ""
  };
}
function saverFile(item) {
  return path.join(MEDIA_DIR, `${item.id}.${MEDIA_EXT[item.format] || "bin"}`);
}
function hasPlayableSaverItems() {
  return state.saver.items.some((item) => fs.existsSync(saverFile(item)));
}
function hasKeypadInstances() {
  for (const inst of instances.values())
    if (inst.isKeypad)
      return true;
  return false;
}
function saverDeviceIds() {
  const ids = new Set;
  for (const inst of instances.values()) {
    if (inst.isKeypad && inst.device)
      ids.add(inst.device);
  }
  return [...ids];
}
function deckCoverage() {
  const cfg = computeDeckConfig();
  return computeCoverage(cfg);
}
function hasFullOwnCoverage() {
  const cov = deckCoverage();
  return cov.total > 0 && cov.used >= cov.total;
}
function isOurDeckMsg(msg) {
  if (!msg || !msg.device)
    return true;
  const device = String(msg.device);
  for (const inst of instances.values()) {
    if (inst.isKeypad && inst.device === device)
      return true;
  }
  return false;
}
function instanceContextForDevice(device) {
  for (const inst of instances.values()) {
    if (inst.isKeypad && inst.device === device)
      return inst.context;
  }
  return "";
}
function registerSaverDevice(device) {
  if (!device || saverBlocked || !ws || ws.closed || registeredDevices.has(device))
    return;
  const context = instanceContextForDevice(device);
  if (!context)
    return;
  registeredDevices.add(device);
  saverRegistration.set(device, context);
  ws.send(JSON.stringify({ event: "registrationScreenSaverEvent", device, context }));
}
function registerSaverDevicesForActive() {
  if (!screensaverActive)
    return;
  if (takeoverState === "off" && hasFullOwnCoverage())
    return;
  for (const device of saverDeviceIds())
    registerSaverDevice(device);
}
function takeoverTimeoutMs() {
  const override = Number(process.env.GIFDECK_TEST_TAKEOVER_MS);
  if (Number.isFinite(override) && override >= 50)
    return Math.floor(override);
  return TAKEOVER_TIMEOUT_MS;
}
function clearTakeoverTimer() {
  if (takeoverTimer) {
    clearTimeout(takeoverTimer);
    takeoverTimer = null;
  }
}
function clearTakeoverKick() {
  if (takeoverKickTimer) {
    clearTimeout(takeoverKickTimer);
    takeoverKickTimer = null;
  }
}
function clearTakeoverState() {
  clearTakeoverTimer();
  clearTakeoverKick();
  takeoverState = "off";
  takeoverDevices = new Set;
  takeoverOldGone = false;
  takeoverOldContexts = new Set;
}
function resetSaverPressState() {
  saverPresses = 0;
  lastSaverPressAt = 0;
  lastSaverSignalAt = 0;
  lastSaverSignalSource = "";
  wakePressOpen = false;
  wakePressAt = 0;
  if (saverPressResetTimer) {
    clearTimeout(saverPressResetTimer);
    saverPressResetTimer = null;
  }
}
function readRecoveryMarker() {
  try {
    const parsed = JSON.parse(fs.readFileSync(RECOVERY_FILE, "utf8"));
    if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.devices))
      return null;
    const devices = parsed.devices.map(String).filter(Boolean);
    if (!devices.length)
      return null;
    return {
      version: 1,
      at: Number(parsed.at) || Date.now(),
      devices,
      contexts: Array.isArray(parsed.contexts) ? parsed.contexts.map(String).filter(Boolean) : [],
      oldContexts: Array.isArray(parsed.oldContexts) ? parsed.oldContexts.map(String).filter(Boolean) : []
    };
  } catch (_) {
    return null;
  }
}
function writeRecoveryMarker(devices, contexts, oldContexts) {
  try {
    const list = [...new Set(devices)].filter(Boolean);
    if (!list.length)
      return;
    const marker = {
      version: 1,
      at: Date.now(),
      devices: list,
      contexts: [...new Set(contexts)].filter(Boolean),
      oldContexts: [...new Set(oldContexts)].filter(Boolean)
    };
    fs.mkdirSync(DATA_DIR, { recursive: true });
    atomicWrite(RECOVERY_FILE, JSON.stringify(marker, null, 2));
    recoveryMarker = marker;
  } catch (err) {
    log("Could not write scene recovery marker:", err.message);
  }
}
function clearRecoveryMarker(reason) {
  const had = !!recoveryMarker || fs.existsSync(RECOVERY_FILE);
  recoveryMarker = null;
  try {
    fs.unlinkSync(RECOVERY_FILE);
  } catch (_) {}
  if (had && reason)
    log(`Scene recovery marker cleared (${reason})`);
}
function recoveryTestMs() {
  const override = Number(process.env.GIFDECK_TEST_RECOVERY_MS);
  if (Number.isFinite(override) && override >= 50)
    return Math.floor(override);
  return 0;
}
function recoveryCheckMs() {
  return recoveryTestMs() || 8000;
}
function recoveryRetryMs() {
  return recoveryTestMs() || RESTORE_RETRY_MS;
}
function recoveryBlocking() {
  return sceneRecovery === "pending";
}
function recoveryPreventsTakeover() {
  return sceneRecovery === "pending" || sceneRecovery === "failed";
}
function clearRecoveryTimers() {
  if (recoveryWatchTimer) {
    clearTimeout(recoveryWatchTimer);
    recoveryWatchTimer = null;
  }
  if (recoveryRetryTimer) {
    clearTimeout(recoveryRetryTimer);
    recoveryRetryTimer = null;
  }
}
function createStartupRecovery(marker) {
  recoveryOldContexts = new Set(marker.oldContexts);
  recoverySaverContexts = new Set(marker.contexts);
  recoveryTargets = new Set(marker.devices.length ? marker.devices : devices.keys());
  recoveryAttempts = 0;
  sceneRecovery = "pending";
  log(`Scene recovery pending: checking the scene after an unclean exit (${[...recoveryTargets].join(", ")})`);
}
function startStartupRecoveryWatch() {
  clearTimeout(recoveryWatchTimer);
  recoveryWatchTimer = setTimeout(() => {
    recoveryWatchTimer = null;
    if (sceneRecovery !== "pending" || recoveryAttempts > 0)
      return;
    log("Scene recovery saw no deck keys at startup; keeping the marker and skipping scene changes");
    finishStartupRecovery("failed");
  }, recoveryCheckMs());
}
function recoveryLooksRestored(context) {
  if (recoveryOldContexts.size)
    return recoveryOldContexts.has(context);
  return recoverySaverContexts.size > 0 && !recoverySaverContexts.has(context);
}
function updateTakeoverMarkerFromInstances() {
  if (!takeoverDevices.size)
    return;
  if (takeoverState !== "pending" && takeoverState !== "active" && takeoverState !== "unavailable")
    return;
  const contexts = [...instances.keys()].filter((ctx) => !takeoverOldContexts.has(ctx));
  if (!contexts.length)
    return;
  const same = !!recoveryMarker && contexts.length === recoveryMarker.contexts.length && contexts.every((ctx) => recoveryMarker.contexts.includes(ctx));
  if (!same)
    writeRecoveryMarker([...takeoverDevices], contexts, [...takeoverOldContexts]);
}
function sendStartupRestoreAttempt() {
  if (sceneRecovery !== "pending")
    return;
  recoveryAttempts += 1;
  for (const device of recoveryTargets)
    sendProfileSwitch(device, "");
  log(`Scene recovery restore requested for ${[...recoveryTargets].join(", ")} (attempt ${recoveryAttempts}/${RESTORE_MAX_ATTEMPTS})`);
  if (recoveryRetryTimer) {
    clearTimeout(recoveryRetryTimer);
    recoveryRetryTimer = null;
  }
  recoveryRetryTimer = setTimeout(() => {
    recoveryRetryTimer = null;
    if (sceneRecovery !== "pending")
      return;
    if (recoveryAttempts < RESTORE_MAX_ATTEMPTS) {
      sendStartupRestoreAttempt();
      return;
    }
    recoveryRetryTimer = setTimeout(() => {
      recoveryRetryTimer = null;
      if (sceneRecovery !== "pending")
        return;
      finishStartupRecovery("failed");
    }, recoveryRetryMs());
  }, recoveryRetryMs());
}
function beginStartupRestore(reason) {
  if (sceneRecovery !== "pending")
    return;
  if (recoveryWatchTimer) {
    clearTimeout(recoveryWatchTimer);
    recoveryWatchTimer = null;
  }
  if (!recoverySaverContexts.size) {
    recoverySaverContexts = new Set([...instances.keys()].filter((ctx) => !recoveryOldContexts.has(ctx)));
  }
  if (!recoveryTargets.size) {
    const ids = saverDeviceIds();
    recoveryTargets = new Set(ids.length ? ids : [...devices.keys()]);
  }
  if (!recoveryTargets.size) {
    finishStartupRecovery("failed");
    return;
  }
  log(`Scene recovery: restoring the previous scene (${reason || "screensaver scene keys"})`);
  sendStartupRestoreAttempt();
}
function resumeSaverAfterRecovery() {
  if (shuttingDown || screensaverActive)
    return;
  if (!state.saver.running) {
    refreshIdleTimer("scene-recovery");
    broadcastStatus();
    return;
  }
  const first = pickStartSaverIndex();
  if (first < 0) {
    state = normalizeStored({ ...state, saver: { ...state.saver, running: false } });
    persistState();
    refreshIdleTimer("scene-recovery");
    broadcastStatus();
    return;
  }
  screensaverActive = true;
  saverIndex = first;
  runtimePaused = false;
  resetSaverPressState();
  clearTakeoverState();
  clearRestoreState();
  resetScreenOffState();
  saverActivityAt = Date.now();
  stopIdleTimer();
  refreshScreenOffTimer();
  log("Screensaver resumed after scene recovery");
  scheduleTakeoverCheck();
  rebuild("screensaver-resume");
}
function finishStartupRecovery(outcome) {
  clearRecoveryTimers();
  if (outcome === "failed") {
    sceneRecovery = "failed";
    log("Scene recovery failed: the previous scene was not restored automatically; retry on the next start");
    broadcastStatus();
    resumeSaverAfterRecovery();
    return;
  }
  sceneRecovery = "";
  clearRecoveryMarker(outcome === "stale" ? "user scene already active" : "previous scene restored");
  log(outcome === "stale" ? "Scene recovery: user scene is active; no switch needed" : "Scene recovery: previous scene restored");
  resumeSaverAfterRecovery();
  broadcastStatus();
}
function sendProfileSwitch(device, profile) {
  if (!ws || ws.closed || !device)
    return false;
  ws.send(JSON.stringify({
    event: "switchToProfile",
    context: PLUGIN_UUID,
    device,
    payload: { profile: profile || "" }
  }));
  return true;
}
function requestDeckTakeover() {
  clearTakeoverKick();
  if (recoveryPreventsTakeover())
    return false;
  if (!screensaverActive || takeoverState !== "off")
    return false;
  if (!ws || ws.closed)
    return false;
  if (hasFullOwnCoverage())
    return false;
  const devices = [];
  for (const device of saverDeviceIds()) {
    if (instanceContextForDevice(device))
      devices.push(device);
  }
  if (!devices.length)
    return false;
  const before = new Set(instances.keys());
  writeRecoveryMarker(devices, [], [...before]);
  let sent = 0;
  for (const device of devices) {
    if (sendProfileSwitch(device, SCREENSAVER_PROFILE_NAME))
      sent++;
  }
  if (!sent) {
    clearRecoveryMarker("profile switch was not sent");
    return false;
  }
  takeoverState = "pending";
  takeoverDevices = new Set(devices);
  takeoverOldGone = false;
  takeoverOldContexts = before;
  clearTakeoverTimer();
  takeoverTimer = setTimeout(() => {
    takeoverTimer = null;
    if (!screensaverActive || takeoverState !== "pending")
      return;
    takeoverState = "unavailable";
    clearRecoveryMarker("profile switch was not applied");
    log(`Screensaver profile was not applied (${SCREENSAVER_PROFILE_NAME}); the saver covers GIF Deck keys only`);
    resumeMediaAfterTakeoverChange();
    broadcastStatus();
  }, takeoverTimeoutMs());
  log(`Screensaver profile switch requested (${SCREENSAVER_PROFILE_NAME}) for ${devices.join(", ")}`);
  return true;
}
function resumeMediaAfterTakeoverChange() {
  if (!screensaverActive || displayOff || !frameSet || phase !== "ready")
    return;
  if (!hasPlayableInstances())
    return;
  startPlayback(true);
  if (!saverTimer)
    scheduleSaverTick();
}
function scheduleTakeoverCheck() {
  if (recoveryPreventsTakeover())
    return;
  if (!screensaverActive || takeoverState !== "off")
    return;
  if (hasFullOwnCoverage())
    return;
  clearTakeoverKick();
  takeoverKickTimer = setTimeout(() => {
    takeoverKickTimer = null;
    if (!screensaverActive || takeoverState !== "off")
      return;
    if (phase !== "ready")
      return;
    if (hasFullOwnCoverage())
      return;
    if (!requestDeckTakeover())
      resumeMediaAfterTakeoverChange();
  }, TAKEOVER_KICK_MS);
}
function markDeckTakeoverActive(reason) {
  if (!screensaverActive || takeoverState !== "pending" && takeoverState !== "unavailable")
    return;
  clearTakeoverTimer();
  takeoverState = "active";
  takeoverOldGone = false;
  updateTakeoverMarkerFromInstances();
  for (const device of takeoverDevices)
    registeredDevices.delete(device);
  log(`Screensaver profile is active (${reason || "host switched"})`);
  registerSaverDevicesForActive();
  broadcastStatus();
}
function clearRestoreRetry() {
  if (restoreRetryTimer) {
    clearTimeout(restoreRetryTimer);
    restoreRetryTimer = null;
  }
}
function clearRestoreState() {
  clearRestoreRetry();
  restorePending = false;
  restoreDevices = new Set;
  restoreExpectedContexts = new Set;
  restoreAttempts = 0;
}
function confirmRestore(reason) {
  if (!restorePending)
    return;
  log(`Screensaver profile restored (${reason || "user keys returned"})`);
  clearRecoveryMarker("previous scene restored");
  clearRestoreState();
}
function sendRestoreAttempt() {
  if (!restorePending)
    return;
  restoreAttempts += 1;
  for (const device of restoreDevices)
    sendProfileSwitch(device, "");
  log(`Screensaver profile restore requested for ${[...restoreDevices].join(", ")} (attempt ${restoreAttempts}/${RESTORE_MAX_ATTEMPTS})`);
  clearRestoreRetry();
  restoreRetryTimer = setTimeout(() => {
    restoreRetryTimer = null;
    if (!restorePending)
      return;
    if (restoreAttempts < RESTORE_MAX_ATTEMPTS) {
      sendRestoreAttempt();
      return;
    }
    restoreRetryTimer = setTimeout(() => {
      restoreRetryTimer = null;
      if (!restorePending)
        return;
      log("Screensaver profile restore was not confirmed; clear the pending restore");
      clearRestoreState();
    }, RESTORE_RETRY_MS);
  }, RESTORE_RETRY_MS);
}
function beginRestore() {
  if (takeoverState !== "pending" && takeoverState !== "active")
    return false;
  if (!takeoverDevices.size)
    return false;
  clearRestoreRetry();
  restorePending = true;
  restoreDevices = new Set(takeoverDevices);
  restoreExpectedContexts = new Set(takeoverOldContexts);
  restoreAttempts = 0;
  sendRestoreAttempt();
  return true;
}
function endSaverDisplay() {
  const wasActive = screensaverActive;
  const wasDark = displayOff;
  wakeFadeToken += 1;
  screensaverActive = false;
  resetScreenOffState();
  resetSaverPressState();
  if (wasActive) {
    beginRestore();
    registeredDevices.clear();
  }
  clearTakeoverState();
  shuffleOrder = [];
  if (wasDark && frameSet) {
    fadeActive = true;
    fadeBrightness = 0;
    fadeTiles = new Array(frameSet.panel.tiles.length).fill(blackImageUrl(frameSet.panel.tileSize));
  }
}
function pruneMedia() {
  try {
    if (!fs.existsSync(MEDIA_DIR))
      return;
    const keep = new Set(state.saver.items.map((item) => `${item.id}.${MEDIA_EXT[item.format] || "bin"}`));
    for (const entry of fs.readdirSync(MEDIA_DIR)) {
      if (keep.has(entry))
        continue;
      if (!/\.(gif|png|jpg)(\.tmp[^/]*)?$/i.test(entry))
        continue;
      try {
        fs.unlinkSync(path.join(MEDIA_DIR, entry));
      } catch (_) {}
    }
  } catch (_) {}
}
function pickSaverSource(startIndex) {
  const items = state.saver.items;
  if (!items.length)
    return null;
  const from = (Math.floor(Number(startIndex) || 0) % items.length + items.length) % items.length;
  for (let step = 0;step < items.length; step++) {
    const idx = (from + step) % items.length;
    const item = items[idx];
    let buffer;
    try {
      if (!fs.existsSync(saverFile(item)))
        continue;
      buffer = fs.readFileSync(saverFile(item));
    } catch (_) {
      continue;
    }
    const fmt = detectMediaFormat(buffer);
    if (!fmt)
      continue;
    return {
      buffer,
      meta: {
        demo: false,
        saver: true,
        name: item.name,
        kind: fmt === "gif" ? "gif" : "image",
        format: fmt,
        gifId: item.id,
        mediaId: item.id
      },
      itemIndex: idx,
      note: ""
    };
  }
  return null;
}
function inspectPlaylistMedia(buffer) {
  const format = detectMediaFormat(buffer);
  if (!format)
    throw new GifError("not_media", "This file is not a GIF, PNG, or JPEG image.");
  if (format === "gif") {
    const info = inspectGif(buffer);
    let durationMs = 0;
    try {
      for (let i = 0;i < info.frameCount; i++)
        durationMs += normalizeDelay(info.reader.frameInfo(i).delay);
    } catch (_) {
      throw new GifError("corrupt", "This GIF is damaged or uses a format the plugin cannot read.");
    }
    return {
      kind: "gif",
      format: "gif",
      width: info.width,
      height: info.height,
      frames: info.frameCount,
      durationMs: Math.round(durationMs),
      size: buffer.length
    };
  }
  const image = inspectImage(buffer);
  return {
    kind: "image",
    format: image.format,
    width: image.width,
    height: image.height,
    frames: 1,
    durationMs: 0,
    size: buffer.length
  };
}
async function buildMediaFrames(buffer, options, layout, hooks, buildOptions) {
  const format = detectMediaFormat(buffer);
  if (format === "gif")
    return buildFrames(buffer, options, layout, hooks, buildOptions);
  if (format === "png" || format === "jpeg") {
    const image = inspectImage(buffer);
    const result = buildStillFrames(image, options, layout, buildOptions);
    result.sourceBytes = buffer.length;
    if (hooks && hooks.onProgress)
      hooks.onProgress(1);
    return result;
  }
  throw new GifError("not_media", "This file is not a GIF, PNG, or JPEG image.");
}
function currentSaverItem() {
  if (!screensaverActive)
    return null;
  return state.saver.items[saverIndex] || null;
}
function saverIntervalMs(item) {
  if (item && item.intervalSec) {
    const itemOverride = Number(process.env.GIFDECK_TEST_SAVER_ITEM_MS);
    if (Number.isFinite(itemOverride) && itemOverride >= 100)
      return Math.floor(itemOverride);
    return item.intervalSec * 1000;
  }
  const override = Number(process.env.GIFDECK_TEST_SAVER_MS);
  if (Number.isFinite(override) && override >= 200)
    return Math.floor(override);
  return state.saver.intervalSec * 1000;
}
function randomIndex(n) {
  if (n <= 1)
    return 0;
  try {
    return crypto.randomInt(n);
  } catch (_) {
    return Math.floor(Math.random() * n);
  }
}
function validSaverIndexes(exclude) {
  const out = [];
  for (let i = 0;i < state.saver.items.length; i++) {
    if (i === exclude)
      continue;
    if (fs.existsSync(saverFile(state.saver.items[i])))
      out.push(i);
  }
  return out;
}
function shuffledValues(values) {
  const out = [...values];
  for (let i = out.length - 1;i > 0; i--) {
    const j = randomIndex(i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}
function resetShuffleQueue(currentIndex) {
  shuffleOrder = state.saver.shuffle ? shuffledValues(validSaverIndexes(currentIndex)) : [];
}
function pickStartSaverIndex() {
  const valid = validSaverIndexes(-1);
  if (!valid.length)
    return -1;
  if (!state.saver.shuffle) {
    shuffleOrder = [];
    return valid[0];
  }
  const idx = valid[randomIndex(valid.length)];
  resetShuffleQueue(idx);
  return idx;
}
function nextShuffleIndex() {
  while (shuffleOrder.length) {
    const idx = shuffleOrder.shift();
    if (idx >= 0 && idx < state.saver.items.length && fs.existsSync(saverFile(state.saver.items[idx])))
      return idx;
  }
  const valid = shuffledValues(validSaverIndexes(saverIndex));
  if (!valid.length)
    return saverIndex;
  const idx = valid.shift();
  shuffleOrder = valid;
  return idx;
}
function stopSaverTimer() {
  if (saverTimer) {
    clearTimeout(saverTimer);
    saverTimer = null;
  }
}
function screenOffTestOverrideMs() {
  const override = Number(process.env.GIFDECK_TEST_SCREEN_OFF_MS);
  if (Number.isFinite(override) && override >= 50)
    return Math.floor(override);
  return 0;
}
function screenOffTimeoutMs() {
  if (!state.saver.screenOffMinutes)
    return 0;
  return screenOffTestOverrideMs() || state.saver.screenOffMinutes * 60000;
}
function stopScreenOffTimer() {
  if (screenOffTimer) {
    clearTimeout(screenOffTimer);
    screenOffTimer = null;
  }
}
function resetScreenOffState() {
  stopScreenOffTimer();
  displayOff = false;
  saverActivityAt = 0;
  saverRemainingMs = 0;
  wakeGuardUntil = 0;
  wakePressOpen = false;
  wakePressAt = 0;
}
function refreshScreenOffTimer() {
  stopScreenOffTimer();
  if (!screensaverActive || displayOff || shuttingDown)
    return;
  const timeout = screenOffTimeoutMs();
  if (!timeout)
    return;
  if (!saverActivityAt)
    saverActivityAt = Date.now();
  const wait = Math.max(0, saverActivityAt + timeout - Date.now());
  screenOffTimer = setTimeout(screenOffTick, wait + 5);
}
function screenOffTick() {
  screenOffTimer = null;
  if (!screensaverActive || shuttingDown)
    return;
  const timeout = screenOffTimeoutMs();
  if (!timeout)
    return;
  if (Date.now() + 2 < saverActivityAt + timeout) {
    refreshScreenOffTimer();
    return;
  }
  if (displayOff)
    return;
  if (phase !== "ready" || !hasPlayableInstances()) {
    screenOffTimer = setTimeout(screenOffTick, 250);
    return;
  }
  enterDisplayOff("timer");
}
function enterDisplayOff(reason) {
  if (!screensaverActive || displayOff || phase !== "ready" || !hasPlayableInstances())
    return false;
  stopScreenOffTimer();
  displayOff = true;
  const now = Date.now();
  saverRemainingMs = saverDueAt ? Math.max(0, saverDueAt - now) : saverIntervalMs(currentSaverItem());
  stopTimer();
  stopSaverTimer();
  resetSaverPressState();
  wakeFadeToken += 1;
  clearFadeState();
  paintAll(currentFrameIndex);
  log(`Screensaver screen off (${reason || "timer"}); tap any deck key to wake`);
  broadcastStatus();
  return true;
}
function wakeDisplayFromOff(reason) {
  if (!displayOff)
    return false;
  displayOff = false;
  const now = Date.now();
  saverActivityAt = now;
  resetSaverPressState();
  lastSaverSignalAt = now;
  lastSaverSignalSource = reason || "wake";
  wakeGuardUntil = now + WAKE_GUARD_MS;
  wakePressOpen = reason === "keyDown" || reason === "keyDownCord";
  wakePressAt = now;
  wakeFadeToken += 1;
  clearFadeState();
  let fading = false;
  if (screensaverActive && phase === "ready" && hasPlayableInstances() && frameSet) {
    if (!runtimePaused && reason !== "settings")
      fading = startWakeFade();
    if (!fading) {
      if (!runtimePaused)
        startPlayback(true);
      else
        paintAll(currentFrameIndex);
    }
    saverDueAt = Date.now() + (saverRemainingMs > 0 ? saverRemainingMs : saverIntervalMs(currentSaverItem()));
    saverRemainingMs = 0;
    scheduleSaverTick();
  }
  refreshScreenOffTimer();
  log(`Screensaver screen on (${reason || "tap"})${fading ? `, fading in ${state.saver.wakeFadeMs} ms` : ""}`);
  broadcastStatus();
  return true;
}
function idleTestOverrideMs() {
  const override = Number(process.env.GIFDECK_TEST_IDLE_MS);
  if (Number.isFinite(override) && override >= 100)
    return Math.floor(override);
  return 0;
}
function idleTimeoutMs() {
  return idleTestOverrideMs() || state.saver.idleMinutes * 60000;
}
function stopIdleTimer() {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}
function canAutoStartNow() {
  return !!state.saver.autoStart && !screensaverActive && !saverBlocked && !shuttingDown && !backupJob && sceneRecovery !== "pending" && state.saver.items.length > 0 && hasPlayableSaverItems() && hasKeypadInstances();
}
function refreshIdleTimer(reason) {
  stopIdleTimer();
  if (!canAutoStartNow())
    return;
  if (phase !== "ready" && phase !== "error")
    return;
  if (upload || uploadBusy)
    return;
  const wait = Math.max(0, lastActivityAt + idleTimeoutMs() - Date.now());
  idleTimer = setTimeout(idleTick, wait);
}
function idleTick() {
  idleTimer = null;
  if (screensaverActive || shuttingDown)
    return;
  if (!canAutoStartNow())
    return;
  if (phase !== "ready" && phase !== "error") {
    refreshIdleTimer("idle-wait");
    return;
  }
  if (upload || uploadBusy) {
    idleTimer = setTimeout(idleTick, 500);
    return;
  }
  if (Date.now() + 2 < lastActivityAt + idleTimeoutMs()) {
    refreshIdleTimer("idle-early");
    return;
  }
  const result = startScreensaver("idle");
  if (!result.ok && result.retry && canAutoStartNow())
    idleTimer = setTimeout(idleTick, 500);
}
function resetIdle(reason) {
  lastActivityAt = Date.now();
  refreshIdleTimer(reason || "activity");
}
function scheduleSaverTick() {
  stopSaverTimer();
  if (!screensaverActive || displayOff || phase !== "ready" || !hasPlayableInstances())
    return;
  if (!state.saver.items.length)
    return;
  const wait = Math.max(4, saverDueAt - Date.now());
  saverTimer = setTimeout(saverTick, wait);
}
function saverTick() {
  saverTimer = null;
  if (!screensaverActive || displayOff || phase !== "ready")
    return;
  if (!hasPlayableInstances())
    return;
  if (upload || uploadBusy) {
    saverDueAt = Date.now() + 250;
    scheduleSaverTick();
    return;
  }
  if (Date.now() + 1 >= saverDueAt) {
    advanceSaver();
    return;
  }
  scheduleSaverTick();
}
function advanceSaver() {
  if (!screensaverActive || displayOff)
    return;
  stopSaverTimer();
  const count = state.saver.items.length;
  if (!count) {
    stopScreensaverInternal("screensaver-empty");
    return;
  }
  saverIndex = state.saver.shuffle ? nextShuffleIndex() : (saverIndex + 1) % count;
  rebuild("screensaver-next");
}
function stopScreensaverInternal(reason) {
  const wasActive = screensaverActive;
  endSaverDisplay();
  stopSaverTimer();
  stopIdleTimer();
  runtimePaused = false;
  if (state.saver.running) {
    state = normalizeStored({ ...state, saver: { ...state.saver, running: false } });
    persistState();
  }
  if (wasActive) {
    lastActivityAt = Date.now();
    rebuild(reason || "screensaver-stop");
  } else {
    broadcastStatus();
  }
  refreshIdleTimer(reason || "screensaver-stop");
}
function scheduleGeometryRebuild(delay) {
  if (phase === "loading") {
    geometryRebuildPending = true;
    return;
  }
  if (geometryTimer)
    clearTimeout(geometryTimer);
  const wait = Math.max(0, Number(delay) || 0);
  geometryTimer = setTimeout(() => {
    geometryTimer = null;
    if (phase === "loading") {
      geometryRebuildPending = true;
      return;
    }
    const cfg = computeDeckConfig();
    if (!frameSet || !panelMatchesConfig(frameSet.panel, cfg))
      rebuild("geometry");
  }, wait);
}
function scheduleRebuildRetry(seq, reason) {
  setTimeout(() => {
    if (seq !== buildSeq || shuttingDown || !connected)
      return;
    rebuild(reason);
  }, 30);
}
async function rebuild(reason) {
  if (!connected)
    return { ok: false, message: "Not connected to Stream Controller." };
  if (buildHandle)
    buildHandle.cancelled = true;
  const seq = ++buildSeq;
  const handle = { cancelled: false };
  buildHandle = handle;
  const fadeStartBrightness = displayOff ? 0 : fadeActive ? fadeBrightness : 1;
  wakeFadeToken += 1;
  clearFadeState();
  stopTimer();
  stopSaverTimer();
  if (geometryTimer) {
    clearTimeout(geometryTimer);
    geometryTimer = null;
  }
  phase = "loading";
  lastError = "";
  buildProgress = 0;
  lastProgressBroadcast = 0;
  statusNote = reason === "upload" ? "Preparing frames…" : "Loading…";
  broadcastStatus();
  let source = null;
  let showingSaver = false;
  let fallbackNote = "";
  let saverRenderItem = null;
  try {
    if (screensaverActive) {
      source = pickSaverSource(saverIndex);
      if (source) {
        saverIndex = source.itemIndex;
        showingSaver = true;
        saverRenderItem = state.saver.items[saverIndex] || null;
      } else {
        endSaverDisplay();
        if (state.saver.running) {
          state.saver.running = false;
          persistState();
        }
        fallbackNote = "The screensaver playlist files were missing, so the main GIF is showing.";
      }
    }
    if (!source)
      source = resolveMainSource();
    const cfg = computeDeckConfig();
    const previousIdentity = frameSet ? mediaIdentity(activeMeta) : "";
    const nextIdentity = mediaIdentity(source.meta);
    const fadeWanted = state.saver.fadeMs > 0 && !displayOff && !!frameSet && !!previousIdentity && previousIdentity !== nextIdentity && hasPlayableInstances() && panelMatchesConfig(frameSet.panel, cfg);
    let fadePainted = false;
    if (fadeWanted) {
      const fadedOut = await fadeOutToBlack(seq, handle, fadeStartBrightness);
      if (!fadedOut || seq !== buildSeq || handle.cancelled) {
        return { ok: false, cancelled: true, message: "Cancelled" };
      }
    }
    const renderOptions = showingSaver && saverRenderItem && saverRenderItem.fit ? normalizeOptions({ ...state.options, fit: saverRenderItem.fit }) : state.options;
    const result = await buildMediaFrames(source.buffer, renderOptions, { cols: cfg.cols, rows: cfg.rows, tileSize: cfg.tileSize }, {
      onProgress: (fraction) => {
        if (seq !== buildSeq)
          return;
        buildProgress = fraction;
        const now = Date.now();
        if (now - lastProgressBroadcast > 160 || fraction >= 1) {
          lastProgressBroadcast = now;
          broadcastStatus();
        }
      },
      isCancelled: () => handle.cancelled || seq !== buildSeq
    }, {});
    if (seq !== buildSeq || handle.cancelled) {
      return { ok: false, cancelled: true, message: "Cancelled" };
    }
    frameSet = result;
    activeMeta = source.meta;
    currentFrameIndex = 0;
    buildProgress = 1;
    lastError = "";
    const cfgNow = computeDeckConfig();
    const geometryMismatch = !panelMatchesConfig(result.panel, cfgNow);
    if (fadeWanted) {
      if (geometryMismatch) {
        clearFadeState();
        paintAll(0);
      } else {
        const fadedIn = await fadeInFromBlack(seq, handle, result);
        if (!fadedIn.ok)
          return { ok: false, cancelled: true, message: "Cancelled" };
        fadePainted = fadedIn.painted;
        if (seq !== buildSeq || handle.cancelled) {
          return { ok: false, cancelled: true, message: "Cancelled" };
        }
      }
    }
    phase = "ready";
    statusNote = showingSaver ? "" : source.note || fallbackNote || "";
    if (showingSaver) {
      const dueItem = state.saver.items[saverIndex] || null;
      saverDueAt = Date.now() + saverIntervalMs(dueItem);
      if (displayOff)
        saverRemainingMs = saverIntervalMs(dueItem);
    }
    if (frameSet.options.speed !== state.options.speed)
      retimeFrames(state.options.speed);
    if (buildHandle === handle)
      buildHandle = null;
    let deferTimers = false;
    if (geometryMismatch) {
      geometryRebuildPending = true;
      for (const inst of instances.values())
        sendSplash(inst);
    }
    if (geometryRebuildPending) {
      geometryRebuildPending = false;
      deferTimers = true;
      scheduleGeometryRebuild(0);
    } else if (!runtimePaused) {
      startPlayback(!fadePainted);
    } else if (!fadePainted) {
      paintAll(currentFrameIndex);
    }
    if (showingSaver) {
      stopIdleTimer();
      registerSaverDevicesForActive();
      scheduleTakeoverCheck();
      if (!deferTimers)
        scheduleSaverTick();
      refreshScreenOffTimer();
    } else {
      refreshIdleTimer("rebuild");
    }
    broadcastStatus();
    const label = showingSaver ? `Screensaver ${saverIndex + 1}/${state.saver.items.length}: ${activeMeta.name}` : activeMeta.name;
    log(`Ready: ${label} (${result.kind === "image" ? "image" : "GIF"} ${result.width}x${result.height}, ` + `${result.frames.length} ${result.frames.length === 1 ? "frame" : "frames"}, ` + `${result.panel.cols}x${result.panel.rows} keys at ${result.panel.tileSize}px, ` + `${result.kind === "image" ? "still" : `${Math.round(result.durationMs)} ms loop`}, ` + `${formatBytes(result.cacheBytes)} cached)`);
    return { ok: true };
  } catch (err) {
    if (seq !== buildSeq || err && err.cancelled) {
      return { ok: false, cancelled: true, message: "Cancelled" };
    }
    lastError = humanizeError(err);
    log("Could not prepare media:", err && err.stack ? err.stack : err);
    if (buildHandle === handle)
      buildHandle = null;
    if (showingSaver) {
      const badId = source && source.meta ? source.meta.mediaId : "";
      log("Screensaver item failed:", badId, err && err.message ? err.message : err);
      if (badId) {
        const remaining = state.saver.items.filter((item) => item.id !== badId);
        const canContinue = remaining.some((item) => fs.existsSync(saverFile(item)));
        state = normalizeStored({
          ...state,
          saver: { ...state.saver, items: remaining, running: canContinue ? state.saver.running : false }
        });
        saveDiskState(state);
        if (ws && !ws.closed) {
          ws.send(JSON.stringify({ event: "setGlobalSettings", context: PLUGIN_UUID, payload: state }));
        }
        pruneMedia();
        if (canContinue) {
          saverIndex = saverIndex % state.saver.items.length;
          statusNote = "A playlist file could not be read and was removed. Loading the next item…";
          broadcastStatus();
          scheduleRebuildRetry(seq, "screensaver-next");
          return { ok: false, message: lastError };
        }
      }
      endSaverDisplay();
      stopSaverTimer();
      if (state.saver.running) {
        state = normalizeStored({ ...state, saver: { ...state.saver, running: false } });
        saveDiskState(state);
        if (ws && !ws.closed) {
          ws.send(JSON.stringify({ event: "setGlobalSettings", context: PLUGIN_UUID, payload: state }));
        }
      }
      statusNote = "The screensaver stopped because its files could not be read.";
      broadcastStatus();
      scheduleRebuildRetry(seq, "screensaver-stop");
      return { ok: false, message: lastError };
    }
    if (frameSet) {
      phase = "ready";
      statusNote = "";
      clearFadeState();
      if (!runtimePaused)
        startPlayback(true);
      else
        paintAll(currentFrameIndex);
    } else {
      phase = "error";
    }
    if (geometryRebuildPending && phase !== "loading") {
      geometryRebuildPending = false;
      scheduleGeometryRebuild(0);
    }
    refreshIdleTimer("rebuild-error");
    broadcastStatus();
    return { ok: false, message: lastError };
  }
}
function persistState() {
  state = normalizeStored(state);
  saveDiskState(state);
  if (ws && !ws.closed) {
    ws.send(JSON.stringify({ event: "setGlobalSettings", context: PLUGIN_UUID, payload: state }));
  }
}
function applyStoredState(next, reason) {
  state = next;
  runtimePaused = false;
  saveDiskState(state);
  const wasActive = screensaverActive;
  const canRun = state.saver.running && hasPlayableSaverItems();
  if (canRun && recoveryBlocking()) {
    screensaverActive = false;
    saverIndex = 0;
    shuffleOrder = [];
  } else if (canRun) {
    let idx = wasActive ? saverIndex : pickStartSaverIndex();
    if (idx < 0 || idx >= state.saver.items.length)
      idx = 0;
    if (!wasActive) {
      screensaverActive = true;
      saverIndex = idx;
      resetSaverPressState();
      clearTakeoverState();
      resetScreenOffState();
      saverActivityAt = Date.now();
      if (state.saver.shuffle)
        resetShuffleQueue(saverIndex);
    } else {
      saverIndex = idx;
      if (state.saver.shuffle)
        resetShuffleQueue(saverIndex);
      else
        shuffleOrder = [];
      if (displayOff && !state.saver.screenOffMinutes)
        wakeDisplayFromOff("settings");
    }
  } else {
    endSaverDisplay();
    stopSaverTimer();
    if (state.saver.running) {
      state = normalizeStored({ ...state, saver: { ...state.saver, running: false } });
      saveDiskState(state);
      if (ws && !ws.closed) {
        ws.send(JSON.stringify({ event: "setGlobalSettings", context: PLUGIN_UUID, payload: state }));
      }
    }
  }
  pruneMedia();
  rebuild(reason);
}
function onGlobalSettings(rawSettings) {
  const incoming = rawSettings && typeof rawSettings === "object" ? rawSettings : null;
  const hasValid = !!(incoming && SUPPORTED_STATE_VERSIONS.includes(incoming.version));
  if (!globalSettingsLoaded) {
    globalSettingsLoaded = true;
    if (hasValid) {
      const next = normalizeStored(incoming);
      if (!stateEquals(next, state)) {
        applyStoredState(next, "settings");
      } else {
        pruneMedia();
        if (incoming.version !== STATE_VERSION)
          persistState();
      }
    } else if (diskStateExisted) {
      pruneMedia();
      persistState();
    } else {
      pruneMedia();
    }
    return;
  }
  if (hasValid) {
    const next = normalizeStored(incoming);
    if (!stateEquals(next, state))
      applyStoredState(next, "external");
  }
}
function handleSetOptions(msg, action) {
  if (rejectBackupBusy(action))
    return;
  if (upload || uploadBusy) {
    replyError(action, "Wait for the current file to finish first.");
    return;
  }
  const payload = msg.payload || {};
  const opt = payload.options && typeof payload.options === "object" ? payload.options : {};
  const prev = { ...state.options };
  const next = { ...prev };
  if ("fit" in opt)
    next.fit = opt.fit === "fit" ? "fit" : "fill";
  if ("gaps" in opt)
    next.gaps = !!opt.gaps;
  if ("speed" in opt) {
    const sp = Number(opt.speed);
    next.speed = MAX_SPEEDS.includes(sp) ? sp : 1;
  }
  if (prev.fit === next.fit && prev.gaps === next.gaps && prev.speed === next.speed) {
    replyStatus(action);
    return;
  }
  state.options = normalizeOptions(next);
  persistState();
  const geometryChanged = prev.fit !== next.fit || prev.gaps !== next.gaps;
  const speedChanged = prev.speed !== next.speed;
  if (geometryChanged) {
    rebuild("options");
  } else if (speedChanged) {
    retimeFrames(state.options.speed);
    if (frameSet && phase === "ready") {
      if (!runtimePaused)
        startPlayback(true);
      else
        paintAll(currentFrameIndex);
    }
    broadcastStatus();
  }
}
async function handleUseDemo(msg, action) {
  if (rejectBackupBusy(action))
    return;
  if (upload || uploadBusy) {
    replyError(action, "Wait for the current file to finish first.");
    return;
  }
  const finish = (ok, message) => {
    uploadBusy = false;
    resetIdle("demo");
    sendToPI(action, { type: "demoDone", ok, message: message || "" });
    broadcastStatus();
  };
  if (!state.gifId && !screensaverActive && phase !== "error") {
    finish(true);
    return;
  }
  const previous = normalizeStored(state);
  uploadBusy = true;
  endSaverDisplay();
  stopSaverTimer();
  runtimePaused = false;
  state = normalizeStored({
    ...state,
    gifId: "",
    gifName: DEMO_NAME,
    gifSize: 0,
    saver: { ...state.saver, running: false }
  });
  persistState();
  try {
    const result = await rebuild("demo");
    if (result.ok) {
      pruneGifs("");
      finish(true);
    } else if (result.cancelled) {
      finish(false, "The demo switch was interrupted. Try again.");
    } else {
      state = normalizeStored({ ...previous, saver: { ...previous.saver, running: false } });
      endSaverDisplay();
      persistState();
      finish(false, result.message || "Could not load the demo GIF.");
    }
  } catch (err) {
    state = normalizeStored({ ...previous, saver: { ...previous.saver, running: false } });
    endSaverDisplay();
    persistState();
    finish(false, "Could not load the demo GIF.");
  } finally {
    uploadBusy = false;
  }
}
function replyStatus(action) {
  sendToPI(action, buildStatus());
}
function handleUploadStart(msg, action) {
  if (rejectBackupBusy(action))
    return;
  const p = msg.payload || {};
  const uploadId = typeof p.uploadId === "string" ? p.uploadId.slice(0, 80) : "";
  const target = p.target === "playlist" ? "playlist" : "main";
  if (uploadBusy) {
    replyError(action, "Another file is still being prepared. Wait for it to finish.");
    return;
  }
  if (upload) {
    replyError(action, "Another upload is already in progress.");
    return;
  }
  const size = Math.floor(Number(p.size));
  const name = cleanName(p.name, target === "playlist" ? "Image" : "My GIF");
  if (!uploadId) {
    replyError(action, "The upload could not be started.");
    return;
  }
  if (!Number.isFinite(size) || size <= 0) {
    replyError(action, target === "playlist" ? "The selected file is empty." : "The selected GIF is empty.");
    return;
  }
  if (size > LIMITS.maxSourceBytes) {
    replyError(action, `${target === "playlist" ? "This file is" : "This GIF is"} ${formatBytes(size)}. The maximum is 32 MB.`);
    return;
  }
  if (target === "playlist" && state.saver.items.length >= MAX_SAVER_ITEMS) {
    replyError(action, `The playlist is full (${MAX_SAVER_ITEMS} items). Remove an item first.`);
    return;
  }
  upload = {
    id: uploadId,
    name,
    size,
    received: 0,
    chunks: [],
    action: action || TILE_UUID,
    target,
    startedAt: Date.now()
  };
  sendToPI(upload.action, { type: "uploadReady", uploadId, size, target });
  broadcastStatus();
}
function abortUpload(message) {
  const job = upload;
  upload = null;
  refreshIdleTimer("upload-abort");
  if (job)
    sendToPI(job.action, { type: "uploadDone", uploadId: job.id, ok: false, message });
  broadcastStatus();
}
function handleUploadChunk(msg, action) {
  const p = msg.payload || {};
  if (!upload || p.uploadId !== upload.id) {
    replyError(action, "The upload expired. Try again.");
    return;
  }
  if (typeof p.data !== "string") {
    abortUpload("The upload data was not valid.");
    return;
  }
  let chunk;
  try {
    chunk = Buffer.from(p.data, "base64");
  } catch (_) {
    chunk = Buffer.alloc(0);
  }
  if (!chunk.length) {
    abortUpload("The upload data was not valid.");
    return;
  }
  if (chunk.length > UPLOAD_CHUNK_LIMIT) {
    abortUpload("The upload chunk was too large.");
    return;
  }
  if (upload.received + chunk.length > upload.size) {
    abortUpload("The upload size did not match the file.");
    return;
  }
  upload.chunks.push(chunk);
  upload.received += chunk.length;
  sendToPI(upload.action, {
    type: "uploadAck",
    uploadId: upload.id,
    received: upload.received,
    size: upload.size
  });
  const now = Date.now();
  if (now - lastUploadBroadcast > 200 || upload.received === upload.size) {
    lastUploadBroadcast = now;
    broadcastStatus();
  }
}
function handleUploadEnd(msg, action) {
  const p = msg.payload || {};
  if (!upload || p.uploadId !== upload.id) {
    replyError(action, "The upload expired. Try again.");
    return;
  }
  const job = upload;
  upload = null;
  uploadBusy = true;
  (async () => {
    let outcome;
    try {
      outcome = await finishUpload(job);
    } catch (err) {
      log("Upload failed:", err && err.stack ? err.stack : String(err));
      outcome = { ok: false, message: "Could not prepare this file." };
    }
    uploadBusy = false;
    resetIdle("upload-end");
    sendToPI(job.action, {
      type: "uploadDone",
      uploadId: job.id,
      ok: !!outcome.ok,
      message: outcome.ok ? "" : outcome.message || ""
    });
    if (outcome.ok) {
      log(job.target === "playlist" ? `Added to screensaver playlist: ${job.name} (${formatBytes(job.size)})` : `Uploaded GIF: ${job.name} (${formatBytes(job.size)})`);
    }
    broadcastStatus();
  })();
}
async function finishPlaylistUpload(job, buffer) {
  const fail = (message) => ({ ok: false, message });
  if (state.saver.items.length >= MAX_SAVER_ITEMS) {
    return fail(`The playlist is full (${MAX_SAVER_ITEMS} items). Remove an item first.`);
  }
  let meta;
  try {
    meta = inspectPlaylistMedia(buffer);
  } catch (err) {
    return fail(humanizeError(err));
  }
  const id = crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 24);
  if (state.saver.items.some((item) => item.id === id)) {
    return fail("That file is already in the screensaver playlist.");
  }
  const item = { id, name: job.name, ...meta };
  try {
    const cfg = computeDeckConfig();
    await buildMediaFrames(buffer, state.options, { cols: cfg.cols, rows: cfg.rows, tileSize: cfg.tileSize }, {});
  } catch (err) {
    return fail(humanizeError(err));
  }
  if (state.saver.items.length >= MAX_SAVER_ITEMS) {
    return fail(`The playlist is full (${MAX_SAVER_ITEMS} items). Remove an item first.`);
  }
  if (state.saver.items.some((entry) => entry.id === id)) {
    return fail("That file is already in the screensaver playlist.");
  }
  const file = path.join(MEDIA_DIR, `${id}.${MEDIA_EXT[item.format]}`);
  try {
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    atomicWrite(file, buffer);
  } catch (err) {
    log("Could not save playlist file:", err.message);
    return fail("The file could not be saved to disk.");
  }
  state = normalizeStored({
    ...state,
    saver: { ...state.saver, items: [...state.saver.items, item] }
  });
  persistState();
  if (screensaverActive && state.saver.shuffle)
    resetShuffleQueue(saverIndex);
  resetIdle("playlist-add");
  return { ok: true, message: "" };
}
async function finishUpload(job) {
  const fail = (message) => ({ ok: false, message });
  if (job.received !== job.size)
    return fail("The upload was incomplete. Try again.");
  const buffer = Buffer.concat(job.chunks);
  job.chunks = null;
  if (job.target === "playlist")
    return finishPlaylistUpload(job, buffer);
  try {
    inspectGif(buffer);
  } catch (err) {
    return fail(humanizeError(err));
  }
  const gifId = crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 24);
  const file = path.join(GIFS_DIR, `${gifId}.gif`);
  try {
    fs.mkdirSync(GIFS_DIR, { recursive: true });
    atomicWrite(file, buffer);
  } catch (err) {
    log("Could not save uploaded GIF:", err.message);
    return fail("The GIF could not be saved to disk.");
  }
  const previous = normalizeStored(state);
  endSaverDisplay();
  stopSaverTimer();
  state = normalizeStored({
    ...state,
    gifId,
    gifName: job.name,
    gifSize: buffer.length,
    saver: { ...state.saver, running: false }
  });
  runtimePaused = false;
  persistState();
  const result = await rebuild("upload");
  if (result.ok) {
    pruneGifs(gifId);
    return { ok: true, message: "" };
  }
  const stillCurrent = state.gifId === gifId;
  if (stillCurrent) {
    state = normalizeStored({ ...previous, saver: { ...previous.saver, running: false } });
    endSaverDisplay();
    persistState();
  }
  try {
    if (state.gifId !== gifId && fs.existsSync(file))
      fs.unlinkSync(file);
  } catch (_) {}
  return fail(result.message || "Could not prepare this GIF.");
}
function startScreensaver(source) {
  if (upload || uploadBusy) {
    return { ok: false, retry: true, message: "Wait for the current file to finish first." };
  }
  if (backupJob) {
    return { ok: false, retry: true, message: "Wait for the backup to finish first." };
  }
  if (recoveryBlocking()) {
    return { ok: false, retry: true, message: "Restoring your previous scene. Try again in a moment." };
  }
  if (screensaverActive)
    return { ok: true, already: true };
  if (!state.saver.items.length) {
    return { ok: false, message: "Add at least one GIF or image to the playlist first." };
  }
  const first = pickStartSaverIndex();
  if (first < 0) {
    return { ok: false, message: "The playlist files are missing. Add them again." };
  }
  state.saver.running = true;
  persistState();
  screensaverActive = true;
  runtimePaused = false;
  saverIndex = first;
  resetSaverPressState();
  clearTakeoverState();
  resetScreenOffState();
  saverActivityAt = Date.now();
  if (source === "deck") {
    lastSaverSignalAt = Date.now();
    lastSaverSignalSource = "keyUp";
  }
  stopIdleTimer();
  clearRestoreState();
  registerSaverDevicesForActive();
  refreshScreenOffTimer();
  log(`Screensaver started (${source || "panel"})`);
  scheduleTakeoverCheck();
  rebuild("screensaver-start");
  return { ok: true };
}
function handleStartScreensaver(action) {
  if (rejectBackupBusy(action))
    return;
  const result = startScreensaver("panel");
  if (!result.ok)
    replyError(action, result.message);
  else if (result.already)
    replyStatus(action);
}
function handleStopScreensaver(action) {
  if (!screensaverActive && !state.saver.running) {
    replyStatus(action);
    return;
  }
  stopScreensaverInternal("screensaver-stop");
}
function handleSetSaverOptions(msg, action) {
  if (rejectBackupBusy(action))
    return;
  const p = msg.payload || {};
  const hasInterval = "intervalSec" in p;
  const hasIdle = "idleMinutes" in p;
  const hasAuto = "autoStart" in p;
  const hasShuffle = "shuffle" in p;
  const hasScreenOff = "screenOffMinutes" in p;
  const hasFade = "fadeMs" in p;
  const hasWakeFade = "wakeFadeMs" in p;
  if (!hasInterval && !hasIdle && !hasAuto && !hasShuffle && !hasScreenOff && !hasFade && !hasWakeFade) {
    replyStatus(action);
    return;
  }
  let intervalSec = state.saver.intervalSec;
  let idleMinutes = state.saver.idleMinutes;
  let autoStart = state.saver.autoStart;
  let shuffle = state.saver.shuffle;
  let screenOffMinutes = state.saver.screenOffMinutes;
  let fadeMs = state.saver.fadeMs;
  let wakeFadeMs = state.saver.wakeFadeMs;
  if (hasInterval) {
    const sec = Number(p.intervalSec);
    if (!SAVER_INTERVALS_SEC.includes(sec)) {
      replyError(action, "Choose a screensaver time of 30 seconds, 1 minute, 2 minutes, or 5 minutes.");
      return;
    }
    intervalSec = sec;
  }
  if (hasIdle) {
    const minutes = Number(p.idleMinutes);
    if (!SAVER_IDLE_MINUTES.includes(minutes)) {
      replyError(action, "Choose an idle time from 1 to 5 minutes.");
      return;
    }
    idleMinutes = minutes;
  }
  if (hasAuto) {
    if (typeof p.autoStart !== "boolean") {
      replyError(action, "Auto-start must be on or off.");
      return;
    }
    autoStart = p.autoStart;
  }
  if (hasShuffle) {
    if (typeof p.shuffle !== "boolean") {
      replyError(action, "Shuffle must be on or off.");
      return;
    }
    shuffle = p.shuffle;
  }
  if (hasScreenOff) {
    const minutes = Number(p.screenOffMinutes);
    if (!Number.isInteger(minutes) || minutes < 0 || minutes > MAX_SAVER_SCREEN_OFF_MINUTES) {
      replyError(action, "Choose a screen-off time from 0 (Never) to 1440 minutes.");
      return;
    }
    screenOffMinutes = minutes;
  }
  if (hasFade) {
    const chosenFade = Number(p.fadeMs);
    if (!Number.isInteger(chosenFade) || !FADE_MS_CHOICES.includes(chosenFade)) {
      replyError(action, "Choose a fade time from Off, 0.25 seconds, 0.5 seconds, 1 second, or 2 seconds.");
      return;
    }
    fadeMs = chosenFade;
  }
  if (hasWakeFade) {
    const chosenWakeFade = Number(p.wakeFadeMs);
    if (!Number.isInteger(chosenWakeFade) || !FADE_MS_CHOICES.includes(chosenWakeFade)) {
      replyError(action, "Choose a wake fade time from Off, 0.25 seconds, 0.5 seconds, 1 second, or 2 seconds.");
      return;
    }
    wakeFadeMs = chosenWakeFade;
  }
  const intervalChanged = intervalSec !== state.saver.intervalSec;
  const idleChanged = idleMinutes !== state.saver.idleMinutes || autoStart !== state.saver.autoStart || shuffle !== state.saver.shuffle;
  const shuffleChanged = shuffle !== state.saver.shuffle;
  const screenOffChanged = screenOffMinutes !== state.saver.screenOffMinutes;
  const fadeChanged = fadeMs !== state.saver.fadeMs;
  const wakeFadeChanged = wakeFadeMs !== state.saver.wakeFadeMs;
  if (!intervalChanged && !idleChanged && !screenOffChanged && !fadeChanged && !wakeFadeChanged) {
    replyStatus(action);
    return;
  }
  state.saver.intervalSec = intervalSec;
  state.saver.idleMinutes = idleMinutes;
  state.saver.autoStart = autoStart;
  state.saver.shuffle = shuffle;
  state.saver.screenOffMinutes = screenOffMinutes;
  state.saver.fadeMs = fadeMs;
  state.saver.wakeFadeMs = wakeFadeMs;
  persistState();
  if (shuffleChanged) {
    if (shuffle)
      resetShuffleQueue(screensaverActive ? saverIndex : -1);
    else
      shuffleOrder = [];
  }
  const currentItem = currentSaverItem();
  if (intervalChanged && screensaverActive && phase === "ready" && !(currentItem && currentItem.intervalSec)) {
    if (displayOff)
      saverRemainingMs = saverIntervalMs(currentItem);
    else {
      saverDueAt = Date.now() + saverIntervalMs(currentItem);
      scheduleSaverTick();
    }
  }
  if (screenOffChanged) {
    if (!screenOffMinutes && displayOff)
      wakeDisplayFromOff("settings");
    else if (screensaverActive && !displayOff)
      refreshScreenOffTimer();
  }
  if (idleChanged)
    resetIdle("saver-options");
  broadcastStatus();
}
function handleRemoveSaverItem(msg, action) {
  if (rejectBackupBusy(action))
    return;
  if (upload || uploadBusy) {
    replyError(action, "Wait for the current file to finish first.");
    return;
  }
  const p = msg.payload || {};
  const id = typeof p.id === "string" ? p.id : "";
  const idx = state.saver.items.findIndex((item) => item.id === id);
  if (idx < 0) {
    replyStatus(action);
    return;
  }
  const wasCurrent = screensaverActive && idx === saverIndex;
  state.saver.items.splice(idx, 1);
  if (screensaverActive) {
    if (!state.saver.items.length) {
      stopScreensaverInternal("screensaver-empty");
      pruneMedia();
      return;
    }
    if (wasCurrent) {
      saverIndex = saverIndex % state.saver.items.length;
      state = normalizeStored(state);
      if (state.saver.shuffle)
        resetShuffleQueue(saverIndex);
      else
        shuffleOrder = [];
      persistState();
      pruneMedia();
      rebuild("screensaver-next");
      return;
    }
    if (idx < saverIndex)
      saverIndex--;
    if (state.saver.shuffle)
      resetShuffleQueue(saverIndex);
    else
      shuffleOrder = [];
  }
  state = normalizeStored(state);
  persistState();
  pruneMedia();
  refreshIdleTimer("playlist-edit");
  broadcastStatus();
}
function handleMoveSaverItem(msg, action) {
  if (rejectBackupBusy(action))
    return;
  if (upload || uploadBusy) {
    replyError(action, "Wait for the current file to finish first.");
    return;
  }
  const p = msg.payload || {};
  const id = typeof p.id === "string" ? p.id : "";
  const delta = p.direction === "up" ? -1 : p.direction === "down" ? 1 : 0;
  const idx = state.saver.items.findIndex((item) => item.id === id);
  const target = idx + delta;
  if (!delta || idx < 0 || target < 0 || target >= state.saver.items.length) {
    replyStatus(action);
    return;
  }
  const currentId = screensaverActive && state.saver.items[saverIndex] ? state.saver.items[saverIndex].id : "";
  const items = [...state.saver.items];
  [items[idx], items[target]] = [items[target], items[idx]];
  state = normalizeStored({ ...state, saver: { ...state.saver, items } });
  if (currentId) {
    const nextIndex = state.saver.items.findIndex((item) => item.id === currentId);
    if (nextIndex >= 0)
      saverIndex = nextIndex;
  }
  if (screensaverActive) {
    if (state.saver.shuffle)
      resetShuffleQueue(saverIndex);
    else
      shuffleOrder = [];
  }
  persistState();
  broadcastStatus();
}
function handleSetSaverItemOptions(msg, action) {
  if (rejectBackupBusy(action))
    return;
  if (upload || uploadBusy) {
    replyError(action, "Wait for the current file to finish first.");
    return;
  }
  const p = msg.payload || {};
  const id = typeof p.id === "string" ? p.id : "";
  const idx = state.saver.items.findIndex((item) => item.id === id);
  if (idx < 0) {
    replyError(action, "That playlist item is no longer in the playlist.");
    return;
  }
  const item = state.saver.items[idx];
  const hasInterval = "intervalSec" in p;
  const hasFit = "fit" in p;
  if (!hasInterval && !hasFit) {
    replyStatus(action);
    return;
  }
  const next = { ...item };
  if (hasInterval) {
    const value = p.intervalSec;
    if (value === null || value === "" || value === "default")
      delete next.intervalSec;
    else {
      const sec = Number(value);
      if (!SAVER_INTERVALS_SEC.includes(sec)) {
        replyError(action, "Choose a slide time of Default, 30 seconds, 1 minute, 2 minutes, or 5 minutes.");
        return;
      }
      next.intervalSec = sec;
    }
  }
  if (hasFit) {
    const value = p.fit;
    if (value === null || value === "" || value === "default")
      delete next.fit;
    else if (value === "fill" || value === "fit")
      next.fit = value;
    else {
      replyError(action, "Choose a picture fit of Default, Fill, or Fit.");
      return;
    }
  }
  const intervalChanged = next.intervalSec !== item.intervalSec;
  const fitChanged = next.fit !== item.fit;
  if (!intervalChanged && !fitChanged) {
    replyStatus(action);
    return;
  }
  const items = state.saver.items.map((entry, i) => i === idx ? next : entry);
  state = normalizeStored({ ...state, saver: { ...state.saver, items } });
  persistState();
  const isCurrent = screensaverActive && idx === saverIndex;
  if (isCurrent && intervalChanged) {
    const ms = saverIntervalMs(state.saver.items[saverIndex]);
    if (displayOff)
      saverRemainingMs = ms;
    else if (phase === "ready") {
      saverDueAt = Date.now() + ms;
      scheduleSaverTick();
    }
  }
  if (isCurrent && fitChanged && phase === "ready")
    rebuild("screensaver-item-options");
  broadcastStatus();
}
function pruneGifs(activeId) {
  try {
    if (!fs.existsSync(GIFS_DIR))
      return;
    const keep = activeId ? `${activeId}.gif` : "";
    for (const entry of fs.readdirSync(GIFS_DIR)) {
      if (entry === keep)
        continue;
      if (!/\.gif$/.test(entry) && !/\.tmp/.test(entry))
        continue;
      try {
        fs.unlinkSync(path.join(GIFS_DIR, entry));
      } catch (_) {}
    }
  } catch (_) {}
}
function backupChunkSize() {
  const override = Number(process.env.GIFDECK_TEST_BACKUP_CHUNK);
  if (Number.isFinite(override) && override >= 1024 && override <= 512 * 1024)
    return Math.floor(override);
  return BACKUP_CHUNK_SIZE;
}
function newTransferId() {
  return crypto.randomBytes(8).toString("hex");
}
function cleanTransferId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{4,80}$/.test(value) ? value : "";
}
function backupFileName() {
  const d = new Date;
  const p = (n) => String(n).padStart(2, "0");
  return `GIF-Deck-Backup-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}${BACKUP_EXPORT_EXT}`;
}
function closeBackupFd(job) {
  if (job && typeof job.fd === "number") {
    try {
      fs.closeSync(job.fd);
    } catch (_) {}
    job.fd = null;
  }
}
function removeIfExists(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (_) {}
}
function cleanupBackupJobFiles(job) {
  if (!job)
    return;
  closeBackupFd(job);
  if (job.kind === "import") {
    if (job.tmpFile)
      removeIfExists(job.tmpFile);
    if (job.stagingDir)
      removeIfExists(job.stagingDir);
  }
}
function cleanupStaleBackupFiles() {
  try {
    if (!fs.existsSync(DATA_DIR))
      return;
    for (const entry of fs.readdirSync(DATA_DIR)) {
      if (/^backup-import-[A-Za-z0-9_-]+\.tmp$/.test(entry) || /^backup-import-[A-Za-z0-9_-]+$/.test(entry)) {
        removeIfExists(path.join(DATA_DIR, entry));
      }
    }
  } catch (_) {}
}
function releaseBackupJob(job, reason) {
  if (!job)
    return;
  cleanupBackupJobFiles(job);
  if (backupJob === job)
    backupJob = null;
  if (reason)
    log(`Backup job cleared (${reason})`);
  refreshIdleTimer("backup-end");
  broadcastStatus();
}
function abortBackupJob(reason) {
  const job = backupJob;
  if (!job || job.finalizing)
    return;
  releaseBackupJob(job, reason || "cancelled");
}
function buildBackupPlan() {
  if (!state.saver.items.length) {
    throw new GifError("backup_empty", "Add at least one item to the playlist before you make a backup.");
  }
  const segments = [];
  const items = [];
  let mediaBytes = 0;
  for (const item of state.saver.items) {
    const file = saverFile(item);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch (_) {
      stat = null;
    }
    if (!stat || !stat.isFile() || stat.size <= 0) {
      throw new GifError("backup_missing", `The playlist file for "${item.name}" is missing.`);
    }
    const meta = {
      id: item.id,
      name: item.name,
      kind: item.kind,
      format: item.format,
      size: stat.size,
      width: item.width,
      height: item.height,
      frames: item.frames,
      durationMs: item.durationMs
    };
    if (item.intervalSec)
      meta.intervalSec = item.intervalSec;
    if (item.fit)
      meta.fit = item.fit;
    items.push(meta);
    segments.push({ file, size: stat.size });
    mediaBytes += stat.size;
  }
  const header = {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    createdAt: new Date().toISOString(),
    appVersion: VERSION,
    saver: {
      intervalSec: state.saver.intervalSec,
      autoStart: !!state.saver.autoStart,
      shuffle: !!state.saver.shuffle,
      idleMinutes: state.saver.idleMinutes,
      screenOffMinutes: state.saver.screenOffMinutes,
      fadeMs: state.saver.fadeMs,
      wakeFadeMs: state.saver.wakeFadeMs
    },
    items
  };
  const headerJson = Buffer.from(JSON.stringify(header), "utf8");
  if (headerJson.length > BACKUP_HEADER_LIMIT) {
    throw new GifError("backup_large", "The playlist details are too large for a backup.");
  }
  const prefix = Buffer.alloc(BACKUP_MAGIC.length + 4);
  BACKUP_MAGIC.copy(prefix, 0);
  prefix.writeUInt32BE(headerJson.length, BACKUP_MAGIC.length);
  const headerBuffer = Buffer.concat([prefix, headerJson]);
  const total = headerBuffer.length + mediaBytes;
  if (total > MAX_BACKUP_BYTES) {
    throw new GifError("backup_large", `This backup would be ${formatBytes(total)}. The maximum is 256 MB.`);
  }
  return { headerBuffer, segments, total, itemCount: items.length, name: backupFileName() };
}
function handleBackupExportStart(msg, action) {
  if (backupJob) {
    replyError(action, "Wait for the current backup to finish first.");
    return;
  }
  if (upload || uploadBusy) {
    replyError(action, "Wait for the current file to finish first.");
    return;
  }
  const p = msg.payload || {};
  let plan;
  try {
    plan = buildBackupPlan();
  } catch (err) {
    replyError(action, err instanceof GifError ? err.message : "The backup could not be prepared.");
    return;
  }
  const transferId = cleanTransferId(p.transferId) || newTransferId();
  backupJob = {
    kind: "export",
    id: transferId,
    action,
    name: plan.name,
    size: plan.total,
    sent: 0,
    headerBuffer: plan.headerBuffer,
    headerPos: 0,
    segments: plan.segments,
    segIndex: 0,
    segOffset: 0,
    fd: null,
    itemCount: plan.itemCount,
    startedAt: Date.now(),
    lastAt: Date.now()
  };
  stopIdleTimer();
  log(`Backup export started: ${plan.itemCount} playlist items, ${formatBytes(plan.total)}`);
  sendToPI(action, { type: "backupReady", transferId, name: plan.name, size: plan.total, itemCount: plan.itemCount });
  broadcastStatus();
}
function handleBackupExportPull(msg, action) {
  const p = msg.payload || {};
  const job = backupJob;
  if (!job || job.kind !== "export" || p.transferId !== job.id) {
    replyError(action, "The backup is no longer ready. Start again.");
    return;
  }
  job.lastAt = Date.now();
  try {
    const chunkSize = backupChunkSize();
    const out = Buffer.allocUnsafe(chunkSize);
    let filled = 0;
    while (filled < chunkSize && job.sent + filled < job.size) {
      if (job.headerPos < job.headerBuffer.length) {
        const n = Math.min(chunkSize - filled, job.headerBuffer.length - job.headerPos);
        job.headerBuffer.copy(out, filled, job.headerPos, job.headerPos + n);
        job.headerPos += n;
        filled += n;
        continue;
      }
      while (job.segIndex < job.segments.length && job.segOffset >= job.segments[job.segIndex].size) {
        closeBackupFd(job);
        job.segIndex += 1;
        job.segOffset = 0;
      }
      if (job.segIndex >= job.segments.length)
        break;
      const seg = job.segments[job.segIndex];
      if (typeof job.fd !== "number")
        job.fd = fs.openSync(seg.file, "r");
      const n = fs.readSync(job.fd, out, filled, Math.min(chunkSize - filled, seg.size - job.segOffset), job.segOffset);
      if (n <= 0)
        throw new Error("Unexpected end of playlist file");
      job.segOffset += n;
      filled += n;
    }
    if (!filled)
      throw new Error("No backup data");
    job.sent += filled;
    const done = job.sent >= job.size;
    if (done)
      closeBackupFd(job);
    sendToPI(job.action, {
      type: "backupChunk",
      transferId: job.id,
      data: out.subarray(0, filled).toString("base64"),
      sent: job.sent,
      size: job.size,
      done
    });
    if (done) {
      log(`Backup export finished: ${formatBytes(job.size)}`);
      releaseBackupJob(job, "");
    } else {
      const now = Date.now();
      if (now - backupLastBroadcast > 250) {
        backupLastBroadcast = now;
        broadcastStatus();
      }
    }
  } catch (err) {
    log("Backup export failed:", err && err.message ? err.message : String(err));
    releaseBackupJob(job, "export failed");
    replyError(action, "The backup could not be read. Try again.");
  }
}
function handleBackupImportStart(msg, action) {
  if (backupJob) {
    replyError(action, "Wait for the current backup to finish first.");
    return;
  }
  if (upload || uploadBusy) {
    replyError(action, "Wait for the current file to finish first.");
    return;
  }
  const p = msg.payload || {};
  const name = cleanName(p.name, "Backup");
  const size = Math.floor(Number(p.size));
  if (!Number.isFinite(size) || size <= 0) {
    replyError(action, "The backup file is empty.");
    return;
  }
  if (size > MAX_BACKUP_BYTES) {
    replyError(action, `This backup is ${formatBytes(size)}. The maximum is 256 MB.`);
    return;
  }
  if (size < BACKUP_MAGIC.length + 4 + 2) {
    replyError(action, "This is not a GIF Deck backup file.");
    return;
  }
  const transferId = cleanTransferId(p.transferId) || newTransferId();
  const tmpFile = path.join(DATA_DIR, `backup-import-${transferId}.tmp`);
  let fd;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fd = fs.openSync(tmpFile, "w");
  } catch (err) {
    log("Could not start backup import:", err.message);
    replyError(action, "The backup could not be started.");
    return;
  }
  backupJob = {
    kind: "import",
    id: transferId,
    action,
    name,
    size,
    received: 0,
    fd,
    tmpFile,
    stagingDir: path.join(DATA_DIR, `backup-import-${transferId}`),
    startedAt: Date.now(),
    lastAt: Date.now(),
    finalizing: false
  };
  stopIdleTimer();
  log(`Backup import started: ${name} (${formatBytes(size)})`);
  sendToPI(action, { type: "backupImportReady", transferId, name, size });
  broadcastStatus();
}
function handleBackupImportChunk(msg, action) {
  const p = msg.payload || {};
  const job = backupJob;
  if (!job || job.kind !== "import" || p.transferId !== job.id) {
    replyError(action, "The backup upload expired. Try again.");
    return;
  }
  job.lastAt = Date.now();
  if (typeof p.data !== "string") {
    releaseBackupJob(job, "invalid chunk");
    replyError(action, "The backup data was not valid.");
    return;
  }
  let chunk;
  try {
    chunk = Buffer.from(p.data, "base64");
  } catch (_) {
    chunk = Buffer.alloc(0);
  }
  if (!chunk.length || chunk.length > 128 * 1024) {
    releaseBackupJob(job, "invalid chunk");
    replyError(action, "The backup data was not valid.");
    return;
  }
  if (job.received + chunk.length > job.size) {
    releaseBackupJob(job, "oversize");
    replyError(action, "The backup upload size did not match the file.");
    return;
  }
  try {
    let written = 0;
    while (written < chunk.length) {
      const n = fs.writeSync(job.fd, chunk, written, chunk.length - written, job.received + written);
      if (n <= 0)
        throw new Error("write failed");
      written += n;
    }
  } catch (err) {
    log("Backup import write failed:", err.message);
    releaseBackupJob(job, "write failed");
    replyError(action, "The backup could not be saved. Try again.");
    return;
  }
  job.received += chunk.length;
  sendToPI(job.action, { type: "backupImportAck", transferId: job.id, received: job.received, size: job.size });
  const now = Date.now();
  if (now - backupLastBroadcast > 250 || job.received === job.size) {
    backupLastBroadcast = now;
    broadcastStatus();
  }
}
function readExactFd(fd, buf, length, position) {
  let got = 0;
  while (got < length) {
    const n = fs.readSync(fd, buf, got, length - got, position + got);
    if (n <= 0)
      throw new Error("unexpected end of backup");
    got += n;
  }
}
async function finishBackupImport(job) {
  const fail = (message) => ({ ok: false, message });
  let fd;
  try {
    fd = fs.openSync(job.tmpFile, "r");
  } catch (_) {
    return fail("The backup file could not be read.");
  }
  try {
    if (job.size < 14)
      return fail("This is not a GIF Deck backup file.");
    const prefix = Buffer.alloc(BACKUP_MAGIC.length + 4);
    readExactFd(fd, prefix, prefix.length, 0);
    if (!prefix.subarray(0, BACKUP_MAGIC.length).equals(BACKUP_MAGIC))
      return fail("This is not a GIF Deck backup file.");
    const headerLen = prefix.readUInt32BE(BACKUP_MAGIC.length);
    if (headerLen <= 0 || headerLen > BACKUP_HEADER_LIMIT || prefix.length + headerLen > job.size) {
      return fail("The backup file is damaged.");
    }
    const headerBuf = Buffer.alloc(headerLen);
    readExactFd(fd, headerBuf, headerLen, prefix.length);
    let header;
    try {
      header = JSON.parse(headerBuf.toString("utf8"));
    } catch (_) {
      return fail("The backup file is damaged.");
    }
    if (!header || header.format !== BACKUP_FORMAT)
      return fail("This is not a GIF Deck backup file.");
    if (header.version !== BACKUP_VERSION) {
      return fail("This backup was made by a newer GIF Deck version. Update GIF Deck and try again.");
    }
    if (!header.saver || typeof header.saver !== "object")
      return fail("The backup file is damaged.");
    if (!Array.isArray(header.items) || !header.items.length)
      return fail("The backup has no playlist items.");
    if (header.items.length > MAX_SAVER_ITEMS)
      return fail(`The backup has more than ${MAX_SAVER_ITEMS} playlist items.`);
    let dataOffset = prefix.length + headerLen;
    const staged = [];
    const seen = new Set;
    const cfg = computeDeckConfig();
    try {
      fs.mkdirSync(job.stagingDir, { recursive: true });
    } catch (_) {
      return fail("The backup could not be restored.");
    }
    for (const raw of header.items) {
      if (!raw || typeof raw !== "object")
        return fail("The backup file is damaged.");
      const format = ["gif", "png", "jpeg"].includes(raw.format) ? raw.format : "";
      const size = Number(raw.size);
      if (!format || !Number.isInteger(size) || size <= 0 || size > LIMITS.maxSourceBytes) {
        return fail("The backup contains an item with an invalid file size.");
      }
      if (dataOffset + size > job.size)
        return fail("The backup file is cut off.");
      const buf = Buffer.alloc(size);
      readExactFd(fd, buf, size, dataOffset);
      dataOffset += size;
      const detected = detectMediaFormat(buf);
      if (!detected || detected !== format) {
        return fail("The backup contains a file that is not a valid GIF, PNG, or JPEG image.");
      }
      let meta;
      try {
        meta = inspectPlaylistMedia(buf);
      } catch (err) {
        return fail(humanizeError(err));
      }
      if (meta.format !== format)
        return fail("The backup contains a file that is not a valid GIF, PNG, or JPEG image.");
      const id = crypto.createHash("sha256").update(buf).digest("hex").slice(0, 24);
      if (seen.has(id))
        return fail("The backup contains the same file more than once.");
      try {
        await buildMediaFrames(buf, state.options, { cols: cfg.cols, rows: cfg.rows, tileSize: cfg.tileSize }, {});
      } catch (err) {
        return fail(humanizeError(err));
      }
      seen.add(id);
      const item = { id, name: cleanName(raw.name, meta.kind === "gif" ? "Animation" : "Image"), ...meta };
      const interval = Number(raw.intervalSec);
      if (SAVER_INTERVALS_SEC.includes(interval))
        item.intervalSec = interval;
      if (raw.fit === "fill" || raw.fit === "fit")
        item.fit = raw.fit;
      fs.writeFileSync(path.join(job.stagingDir, `${id}.${MEDIA_EXT[format]}`), buf);
      staged.push(item);
    }
    if (dataOffset !== job.size)
      return fail("The backup file has extra data at the end.");
    const settings = normalizeSaver({ ...header.saver, running: false, items: staged });
    try {
      fs.mkdirSync(MEDIA_DIR, { recursive: true });
      for (const item of staged) {
        const name = `${item.id}.${MEDIA_EXT[item.format]}`;
        const src = path.join(job.stagingDir, name);
        const dest = path.join(MEDIA_DIR, name);
        try {
          fs.renameSync(src, dest);
        } catch (_) {
          fs.copyFileSync(src, dest);
          try {
            fs.unlinkSync(src);
          } catch (__) {}
        }
      }
    } catch (err) {
      log("Could not store restored playlist files:", err && err.message ? err.message : String(err));
      return fail("The backup could not be restored.");
    }
    if (screensaverActive || state.saver.running) {
      endSaverDisplay();
      stopSaverTimer();
      stopIdleTimer();
      runtimePaused = false;
      clearFadeState();
    }
    state = normalizeStored({ ...state, saver: { ...settings, running: false } });
    shuffleOrder = [];
    persistState();
    pruneMedia();
    rebuild("backup-import");
    return { ok: true, itemCount: staged.length };
  } catch (err) {
    log("Could not read backup:", err && err.message ? err.message : String(err));
    return fail("The backup file is damaged.");
  } finally {
    try {
      fs.closeSync(fd);
    } catch (_) {}
  }
}
function handleBackupImportEnd(msg, action) {
  const p = msg.payload || {};
  const job = backupJob;
  if (!job || job.kind !== "import" || p.transferId !== job.id) {
    replyError(action, "The backup upload expired. Try again.");
    return;
  }
  if (job.received !== job.size) {
    releaseBackupJob(job, "incomplete");
    replyError(action, "The backup upload was incomplete. Try again.");
    return;
  }
  closeBackupFd(job);
  job.finalizing = true;
  (async () => {
    let outcome;
    try {
      outcome = await finishBackupImport(job);
    } catch (err) {
      log("Backup import failed:", err && err.stack ? err.stack : String(err));
      outcome = { ok: false, message: "The backup could not be restored." };
    }
    const message = outcome.ok ? "" : outcome.message || "The backup could not be restored.";
    const itemCount = outcome.ok ? outcome.itemCount : 0;
    releaseBackupJob(job, outcome.ok ? "" : "import failed");
    resetIdle("backup-import");
    sendToPI(job.action, { type: "backupImportDone", transferId: job.id, ok: !!outcome.ok, message, itemCount });
    if (outcome.ok)
      log(`Backup restored: ${itemCount} playlist items and saver settings`);
    broadcastStatus();
  })();
}
function handleBackupCancel(msg, action) {
  const p = msg.payload || {};
  if (!backupJob || p.transferId && p.transferId !== backupJob.id || backupJob.finalizing) {
    replyStatus(action);
    return;
  }
  abortBackupJob("cancelled by panel");
}
function handlePiMessage(msg) {
  if (typeof msg.context === "string" && msg.context) {
    piRequestContexts.add(msg.context);
    if (piRequestContexts.size > 40)
      piRequestContexts.delete(piRequestContexts.values().next().value);
  }
  const action = msg.action || TILE_UUID;
  const payload = msg.payload && typeof msg.payload === "object" ? msg.payload : {};
  if (payload.type !== "getStatus" && payload.type !== "backupExportPull" && payload.type !== "backupImportChunk")
    resetIdle("panel");
  switch (payload.type) {
    case "getStatus":
      replyStatus(action);
      break;
    case "setOptions":
      handleSetOptions(msg, action);
      break;
    case "togglePause":
      togglePause();
      break;
    case "useDemo":
      handleUseDemo(msg, action);
      break;
    case "uploadStart":
      handleUploadStart(msg, action);
      break;
    case "uploadChunk":
      handleUploadChunk(msg, action);
      break;
    case "uploadEnd":
      handleUploadEnd(msg, action);
      break;
    case "startScreensaver":
      handleStartScreensaver(action);
      break;
    case "stopScreensaver":
      handleStopScreensaver(action);
      break;
    case "setSaverOptions":
      handleSetSaverOptions(msg, action);
      break;
    case "removeSaverItem":
      handleRemoveSaverItem(msg, action);
      break;
    case "moveSaverItem":
      handleMoveSaverItem(msg, action);
      break;
    case "setSaverItemOptions":
      handleSetSaverItemOptions(msg, action);
      break;
    case "backupExportStart":
      handleBackupExportStart(msg, action);
      break;
    case "backupExportPull":
      handleBackupExportPull(msg, action);
      break;
    case "backupImportStart":
      handleBackupImportStart(msg, action);
      break;
    case "backupImportChunk":
      handleBackupImportChunk(msg, action);
      break;
    case "backupImportEnd":
      handleBackupImportEnd(msg, action);
      break;
    case "backupCancel":
      handleBackupCancel(msg, action);
      break;
    default:
      replyError(action, "Unknown request.");
  }
}
function onPropertyInspectorDidAppear(msg) {
  if (msg.action && msg.action !== TILE_UUID)
    return;
  const context = typeof msg.context === "string" ? msg.context : "";
  if (!context)
    return;
  piAppearSeen = true;
  piActionContexts.add(context);
  if (piActionContexts.size > 16)
    piActionContexts.delete(piActionContexts.values().next().value);
  replyStatus(TILE_UUID);
}
function onPropertyInspectorDidDisappear(msg) {
  if (msg.action && msg.action !== TILE_UUID)
    return;
  const context = typeof msg.context === "string" ? msg.context : "";
  const had = context ? piActionContexts.delete(context) : false;
  if (backupJob && !backupJob.finalizing)
    abortBackupJob("settings panel closed");
  if (upload) {
    abortUpload("The settings panel closed before the upload finished. Try again.");
    return;
  }
  if (had)
    broadcastStatus();
}
function tileSizeFromPayload(payload) {
  const w = toNonNegativeInt(payload && payload.width, 0);
  const h = toNonNegativeInt(payload && payload.height, 0);
  let size = w > 0 ? w : h > 0 ? h : LIMITS.defaultTile;
  if (w > 0 && h > 0)
    size = Math.min(w, h);
  return Math.max(LIMITS.minTile, Math.min(LIMITS.maxTile, size));
}
function scheduleSaverPressReset() {
  if (saverPressResetTimer) {
    clearTimeout(saverPressResetTimer);
    saverPressResetTimer = null;
  }
  if (!screensaverActive || saverPresses <= 0)
    return;
  const wait = Math.max(0, lastSaverPressAt + DOUBLE_PRESS_MS - Date.now());
  saverPressResetTimer = setTimeout(() => {
    saverPressResetTimer = null;
    if (!screensaverActive)
      return;
    if (Date.now() < lastSaverPressAt + DOUBLE_PRESS_MS) {
      scheduleSaverPressReset();
      return;
    }
    saverPresses = 0;
    broadcastStatus();
  }, wait + 10);
}
function handleSaverPress(source) {
  if (!screensaverActive)
    return false;
  const now = Date.now();
  if (displayOff) {
    wakeDisplayFromOff(source);
    return true;
  }
  if (wakePressOpen) {
    lastSaverSignalAt = now;
    lastSaverSignalSource = source;
    if (source === "keyUp" || now - wakePressAt > WAKE_PRESS_MAX_MS) {
      wakePressOpen = false;
      wakeGuardUntil = now + WAKE_GUARD_MS;
    }
    return true;
  }
  if (now < wakeGuardUntil) {
    lastSaverSignalAt = now;
    lastSaverSignalSource = source;
    return true;
  }
  if (lastSaverSignalAt && now - lastSaverSignalAt < SIGNAL_DEDUPE_MS && source !== lastSaverSignalSource) {
    lastSaverSignalAt = now;
    return false;
  }
  lastSaverSignalAt = now;
  lastSaverSignalSource = source;
  saverActivityAt = now;
  refreshScreenOffTimer();
  if (saverPresses > 0 && now - lastSaverPressAt > DOUBLE_PRESS_MS)
    saverPresses = 0;
  saverPresses += 1;
  lastSaverPressAt = now;
  if (saverPresses >= SAVER_PRESSES_TO_STOP) {
    log(`Screensaver stop press (${source})`);
    stopScreensaverInternal("screensaver-wake");
    return true;
  }
  scheduleSaverPressReset();
  log(`Screensaver press ${saverPresses}/${SAVER_PRESSES_TO_STOP} (${source})`);
  broadcastStatus();
  return true;
}
function onUnregistrationScreenSaverEvent(msg) {
  if (msg && msg.device && !isOurDeckMsg(msg))
    return;
  const device = msg && msg.device ? String(msg.device) : "";
  const context = msg && typeof msg.context === "string" ? msg.context : "";
  const current = device ? saverRegistration.get(device) : "";
  if (current && context && context !== current) {
    log("Ignored screen saver unregistration for an old key context");
    return;
  }
  saverBlocked = true;
  registeredDevices.clear();
  log("Host gave screen saver control to another plugin");
  if (screensaverActive) {
    stopScreensaverInternal("screensaver-unregistered");
  } else {
    refreshIdleTimer("unregistered");
    broadcastStatus();
  }
}
function syncDeck(newInstance) {
  const cfg = computeDeckConfig();
  if (!frameSet) {
    if (newInstance)
      sendSplash(newInstance);
    return;
  }
  if (!panelMatchesConfig(frameSet.panel, cfg)) {
    if (newInstance)
      sendSplash(newInstance);
    scheduleGeometryRebuild(70);
    return;
  }
  if (phase !== "ready") {
    if (newInstance)
      paintOrSplash(newInstance);
    return;
  }
  if (newInstance) {
    paintOrSplash(newInstance);
    if (!screensaverActive && hasPlayableInstances()) {
      paintAll(currentFrameIndex);
    }
  }
  if (screensaverActive)
    registerSaverDevicesForActive();
  if (hasPlayableInstances()) {
    if (!runtimePaused && !playTimer && frameSet.frames.length > 1)
      startPlayback(false);
    else if (runtimePaused)
      paintAll(currentFrameIndex);
    if (screensaverActive && !saverTimer)
      scheduleSaverTick();
  } else {
    stopTimer();
    stopSaverTimer();
    if (!newInstance && phase === "ready" && !displayOff && hasTriggerIconInstances()) {
      paintAll(currentFrameIndex);
    }
  }
}
function onWillAppear(msg) {
  if (msg.action && msg.action !== TILE_UUID)
    return;
  const payload = msg.payload || {};
  const rawController = payload.controller;
  if (rawController !== undefined && rawController !== null && rawController !== "Keypad")
    return;
  const coords = payload.coordinates || {};
  const col = toNonNegativeInt(coords.column !== undefined ? coords.column : coords.col, -1);
  const row = toNonNegativeInt(coords.row, -1);
  if (col < 0 || row < 0)
    return;
  if (col > 4 || row > 2)
    return;
  if (!msg.context)
    return;
  const inst = {
    context: String(msg.context),
    device: String(msg.device || ""),
    col,
    row,
    tileSize: tileSizeFromPayload(payload),
    isKeypad: true
  };
  instances.set(inst.context, inst);
  if (sceneRecovery === "pending") {
    const ctx = inst.context;
    if (recoveryAttempts > 0) {
      if (recoveryLooksRestored(ctx))
        finishStartupRecovery("restored");
    } else if (recoveryOldContexts.has(ctx)) {
      finishStartupRecovery("stale");
    } else if (recoverySaverContexts.has(ctx) || !recoverySaverContexts.size && !recoveryOldContexts.has(ctx)) {
      beginStartupRestore("screensaver scene keys");
    } else if (recoverySaverContexts.size) {
      finishStartupRecovery("restored");
    }
  } else if (sceneRecovery === "failed" && recoveryOldContexts.has(inst.context)) {
    log("Scene recovery: user scene key returned; marker cleared");
    sceneRecovery = "";
    clearRecoveryMarker("user scene key returned");
  }
  if (restorePending && restoreExpectedContexts.has(inst.context))
    confirmRestore("user keys returned");
  updateTakeoverMarkerFromInstances();
  if (geometryTimer) {
    clearTimeout(geometryTimer);
    geometryTimer = null;
  }
  syncDeck(inst);
  if (screensaverActive) {
    registerSaverDevice(inst.device);
    const newDuringPending = takeoverState === "pending" && !takeoverOldContexts.has(inst.context);
    const lateSwitch = takeoverState === "unavailable" && takeoverOldGone && !takeoverOldContexts.has(inst.context);
    if (newDuringPending || lateSwitch)
      markDeckTakeoverActive("host switched");
    else
      scheduleTakeoverCheck();
  }
  resetIdle("key-appear");
  broadcastStatus();
}
function onWillDisappear(msg) {
  if (!msg.context)
    return;
  const context = String(msg.context);
  if (!instances.delete(context))
    return;
  if ((takeoverState === "pending" || takeoverState === "unavailable") && takeoverOldContexts.has(context)) {
    takeoverOldGone = true;
  }
  syncDeck(null);
  resetIdle("key-remove");
  broadcastStatus();
}
function onMessage(raw) {
  let msg;
  try {
    msg = JSON.parse(raw);
  } catch (_) {
    return;
  }
  if (!msg || typeof msg !== "object" || typeof msg.event !== "string")
    return;
  switch (msg.event) {
    case "willAppear":
      onWillAppear(msg);
      break;
    case "willDisappear":
      onWillDisappear(msg);
      break;
    case "keyUp":
      if (!msg.action || msg.action === TILE_UUID) {
        if (screensaverActive) {
          handleSaverPress("keyUp");
        } else {
          resetIdle("keyUp");
          const started = startScreensaver("deck");
          if (!started.ok)
            togglePause();
        }
      }
      break;
    case "keyDown":
      if (screensaverActive) {
        if (displayOff)
          wakeDisplayFromOff("keyDown");
      } else {
        resetIdle("keyDown");
      }
      break;
    case "keyDownCord":
      if (screensaverActive) {
        if (displayOff)
          wakeDisplayFromOff("keyDownCord");
      } else {
        resetIdle("keyDownCord");
      }
      break;
    case "keyUpCord":
      if (screensaverActive) {
        if (isOurDeckMsg(msg))
          handleSaverPress("keyUpCord");
      } else {
        resetIdle("keyUpCord");
      }
      break;
    case "stopBackground":
      if (screensaverActive) {
        if (isOurDeckMsg(msg))
          handleSaverPress("stopBackground");
      } else {
        resetIdle("stopBackground");
      }
      break;
    case "unRegistrationScreenSaverEvent":
      onUnregistrationScreenSaverEvent(msg);
      break;
    case "lockScreen":
      break;
    case "unLockScreen":
      resetIdle("unlock-screen");
      break;
    case "didReceiveSettings":
      break;
    case "didReceiveGlobalSettings":
      onGlobalSettings(msg.payload && msg.payload.settings);
      break;
    case "deviceDidConnect":
      registerDevice(msg.device, msg.deviceInfo);
      break;
    case "deviceDidDisconnect":
      if (msg.device)
        registeredDevices.delete(String(msg.device));
      break;
    case "propertyInspectorDidAppear":
      onPropertyInspectorDidAppear(msg);
      break;
    case "propertyInspectorDidDisappear":
      onPropertyInspectorDidDisappear(msg);
      break;
    case "sendToPlugin":
      handlePiMessage(msg);
      break;
    case "systemDidWakeUp":
      if (!screensaverActive)
        resetIdle("system-wake");
      if (frameSet && phase === "ready" && !runtimePaused && !displayOff) {
        frameDueAt = Date.now() + frameSet.frames[currentFrameIndex].delayMs;
        scheduleTick();
      }
      if (screensaverActive && !displayOff && phase === "ready" && frameSet) {
        saverDueAt = Date.now() + saverIntervalMs(currentSaverItem());
        scheduleSaverTick();
      }
      break;
    default:
      break;
  }
}
var shuttingDown = false;
function shutdown() {
  if (shuttingDown)
    return;
  shuttingDown = true;
  stopTimer();
  stopSaverTimer();
  stopIdleTimer();
  stopScreenOffTimer();
  clearRecoveryTimers();
  abortBackupJob("shutdown");
  wakeFadeToken += 1;
  clearFadeState();
  resetSaverPressState();
  const restoreIds = new Set;
  if (screensaverActive && (takeoverState === "pending" || takeoverState === "active")) {
    for (const device of takeoverDevices)
      restoreIds.add(device);
  }
  if (restorePending) {
    for (const device of restoreDevices)
      restoreIds.add(device);
  }
  let restoreSent = false;
  for (const device of restoreIds) {
    if (sendProfileSwitch(device, ""))
      restoreSent = true;
  }
  if (restoreSent)
    log(`Screensaver profile restore requested on shutdown for ${[...restoreIds].join(", ")}`);
  clearTakeoverState();
  clearRestoreState();
  if (geometryTimer)
    clearTimeout(geometryTimer);
  if (buildHandle)
    buildHandle.cancelled = true;
  const exitNow = () => setTimeout(() => process.exit(0), 0);
  if (ws) {
    if (restoreSent)
      ws.closeAfterFlush(250, exitNow);
    else {
      try {
        ws.close();
      } catch (_) {}
      exitNow();
    }
  } else {
    exitNow();
  }
}
process.on("uncaughtException", (err) => log("Uncaught exception:", err));
process.on("unhandledRejection", (err) => log("Unhandled rejection:", err));
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
function start() {
  initLog();
  log(`Starting GIF Deck ${VERSION} (platform=${process.platform}, node=${process.version})`);
  if (!Number.isFinite(PORT) || PORT <= 0) {
    log("Missing or invalid -port argument.");
    process.exit(1);
    return;
  }
  try {
    fs.mkdirSync(GIFS_DIR, { recursive: true });
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
  } catch (err) {
    log("Could not create data folder:", err.message);
  }
  if (diskUpgraded) {
    saveDiskState(state);
    diskUpgraded = false;
  }
  cleanupStaleBackupFiles();
  lastActivityAt = Date.now();
  pruneGifs(state.gifId);
  recoveryMarker = readRecoveryMarker();
  if (recoveryMarker) {
    createStartupRecovery(recoveryMarker);
  } else if (state.saver.running) {
    const first = pickStartSaverIndex();
    if (first >= 0) {
      screensaverActive = true;
      saverIndex = first;
      if (state.saver.shuffle)
        resetShuffleQueue(first);
      resetScreenOffState();
      saverActivityAt = Date.now();
    } else {
      state = normalizeStored({ ...state, saver: { ...state.saver, running: false } });
      saveDiskState(state);
    }
  }
  pruneMedia();
  ws = new WSClient(PORT, "127.0.0.1", {
    onOpen: () => {
      connected = true;
      ws.send(JSON.stringify({ event: REGISTER_EVENT, uuid: PLUGIN_UUID }));
      ws.send(JSON.stringify({ event: "getGlobalSettings", context: PLUGIN_UUID }));
      const savedLabel = screensaverActive ? `screensaver (${state.saver.items.length} playlist ${state.saver.items.length === 1 ? "item" : "items"})` : state.gifId ? state.gifName : DEMO_NAME;
      log(`Connected on port ${PORT} as ${PLUGIN_UUID}; saved state: ${savedLabel}`);
      if (!startupStarted) {
        startupStarted = true;
        rebuild("startup");
        if (recoveryMarker && sceneRecovery === "pending")
          startStartupRecoveryWatch();
      }
    },
    onMessage,
    onError: (err) => log("WebSocket error:", err && err.message ? err.message : err),
    onClose: () => shutdown()
  });
  ws.connect();
  const uploadGuard = setInterval(() => {
    if (upload && Date.now() - upload.startedAt > STALE_UPLOAD_MS) {
      abortUpload("The upload timed out. Try again.");
    }
    if (backupJob && !backupJob.finalizing && Date.now() - (backupJob.lastAt || backupJob.startedAt) > STALE_UPLOAD_MS) {
      abortBackupJob("timed out");
    }
  }, 30000);
  if (uploadGuard.unref)
    uploadGuard.unref();
}
start();
