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
        try {
          this.socket.end();
        } catch (_) {}
        try {
          this.socket.destroy();
        } catch (_) {}
      }
      if (this.handlers.onClose)
        this.handlers.onClose();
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
  async function buildFrames(buffer, rawOptions, layout, hooks) {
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
    const tileCount = panel.tiles.length;
    let cacheBytes = 0;
    let durationMs = 0;
    let processed = 0;
    for await (const composite of iterateCompositeFrames(reader, width, height, hooks)) {
      const { canvas, index, info, baseDelayMs } = composite;
      const delayMs = speedDelay(baseDelayMs, options.speed);
      const tiles = new Array(tileCount);
      for (let t = 0;t < tileCount; t++) {
        const tile = panel.tiles[t];
        const rgb = new Uint8Array(tile.size * tile.size * 3);
        renderTile(canvas, width, sampler.cols[tile.col], sampler.rows[tile.row], tile.size, rgb);
        const png = encodePngRgb(tile.size, tile.size, rgb, 6);
        const url = "data:image/png;base64," + png.toString("base64");
        cacheBytes += url.length;
        if (cacheBytes > LIMITS.maxCacheBytes) {
          throw new GifError("too_much_memory", "This GIF has too much detail to prepare. Try a smaller size, fewer frames, or a shorter loop.");
        }
        tiles[t] = url;
      }
      frames.push({ tiles, delayMs, baseDelayMs });
      durationMs += delayMs;
      processed = index + 1;
      if (hooks && hooks.onProgress)
        hooks.onProgress(processed / frameCount);
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (!frames.length)
      throw new GifError("no_frames", "This GIF has no frames.");
    return {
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
    buildFrames
  };
});

// src/plugin/index.js
var __dirname = "C:\\Users\\rodsi\\.config\\freebuff-desktop\\local-projects\\a280927d-ac92-499b-a0b7-ba93737bd6f2\\gif-deck\\src\\plugin";
var fs = require("fs");
var path = require("path");
var os = require("os");
var crypto = require("crypto");
var { WSClient } = require_ws_client();
var {
  LIMITS,
  normalizeOptions,
  inspectGif,
  formatBytes,
  buildFrames
} = require_gif_engine();
var VERSION = "1.0.0";
var TILE_UUID = "com.freebuff.streamdock.gifdeck.tile";
var FALLBACK_PLUGIN_UUID = "com.freebuff.streamdock.gifdeck";
var DEMO_NAME = "Demo animation";
var MAX_SPEEDS = LIMITS.speeds;
var UPLOAD_CHUNK_LIMIT = 128 * 1024;
var STALE_UPLOAD_MS = 120000;
var PLUGIN_ROOT = process.env.GIFDECK_PLUGIN_ROOT ? path.resolve(process.env.GIFDECK_PLUGIN_ROOT) : path.resolve(__dirname, "..");
var LOG_DIR = path.join(PLUGIN_ROOT, "plugin", "log");
var LOG_FILE = path.join(LOG_DIR, "plugin.log");
var STATIC_DIR = path.join(PLUGIN_ROOT, "static");
var DEMO_FILE = path.join(STATIC_DIR, "demo.gif");
var SPLASH_DIR = path.join(STATIC_DIR, "tiles");
var FALLBACK_TILE = path.join(STATIC_DIR, "tile.png");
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
var STATE_FILE = path.join(DATA_DIR, "state.json");
function cleanName(name) {
  let s = String(name === undefined || name === null ? "" : name).replace(/[\u0000-\u001f\u007f]/g, " ").replace(/[\\/]/g, " ").replace(/\s+/g, " ").trim();
  if (s.length > 90)
    s = s.slice(0, 87) + "...";
  return s || "My GIF";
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
    version: 1,
    gifId: "",
    gifName: DEMO_NAME,
    gifSize: 0,
    options: { fit: "fill", gaps: true, speed: 1 }
  };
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
    if (parsed && parsed.version === 1)
      return normalizeStored(parsed);
  } catch (_) {}
  return null;
}
var state = freshState();
var diskStateExisted = false;
var loadedDiskState = loadDiskState();
if (loadedDiskState) {
  state = loadedDiskState;
  diskStateExisted = true;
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
  return {
    type: "status",
    version: VERSION,
    phase,
    note: statusNote || "",
    error: lastError || "",
    progress: Math.max(0, Math.min(1, buildProgress)),
    paused: runtimePaused,
    canPause: !!(frameSet && frameSet.frames.length > 1 && phase === "ready"),
    uploadBusy,
    upload: upload ? { name: upload.name, received: upload.received, size: upload.size } : null,
    options: { fit: state.options.fit, gaps: state.options.gaps, speed: state.options.speed },
    gif,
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
function sendSplash(inst) {
  if (!inst || !inst.isKeypad)
    return;
  const url = loadSplashUrl(inst);
  if (url)
    sendImage(inst.context, url);
}
function paintContext(inst, frameIdx) {
  if (!inst || !inst.isKeypad || !frameSet)
    return false;
  const panel = frameSet.panel;
  if (inst.col < 0 || inst.col >= panel.cols || inst.row < 0 || inst.row >= panel.rows)
    return false;
  if (inst.tileSize !== panel.tileSize)
    return false;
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
  if (!frameSet || phase !== "ready" || runtimePaused || frameSet.frames.length <= 1 || !hasPlayableInstances())
    return;
  const wait = Math.max(4, frameDueAt - Date.now());
  playTimer = setTimeout(tick, wait);
}
function tick() {
  playTimer = null;
  if (!frameSet || phase !== "ready" || runtimePaused || !hasPlayableInstances())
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
function startPlayback(paint) {
  stopTimer();
  if (!frameSet || phase !== "ready" || runtimePaused || !hasPlayableInstances())
    return;
  if (paint !== false)
    paintAll(currentFrameIndex);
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
  return "Could not prepare this GIF. Try a smaller or simpler GIF.";
}
function resolveSource() {
  if (state.gifId) {
    const file = path.join(GIFS_DIR, `${state.gifId}.gif`);
    if (fs.existsSync(file)) {
      return {
        buffer: fs.readFileSync(file),
        meta: { demo: false, name: state.gifName || "My GIF", gifId: state.gifId },
        note: ""
      };
    }
    return {
      buffer: fs.readFileSync(DEMO_FILE),
      meta: { demo: true, name: DEMO_NAME, gifId: "" },
      note: "Your saved GIF file was missing, so the demo is showing. Choose a GIF again."
    };
  }
  return {
    buffer: fs.readFileSync(DEMO_FILE),
    meta: { demo: true, name: DEMO_NAME, gifId: "" },
    note: ""
  };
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
async function rebuild(reason) {
  if (!connected)
    return { ok: false, message: "Not connected to Stream Controller." };
  if (buildHandle)
    buildHandle.cancelled = true;
  const seq = ++buildSeq;
  const handle = { cancelled: false };
  buildHandle = handle;
  stopTimer();
  if (geometryTimer) {
    clearTimeout(geometryTimer);
    geometryTimer = null;
  }
  phase = "loading";
  lastError = "";
  buildProgress = 0;
  lastProgressBroadcast = 0;
  statusNote = reason === "upload" ? "Preparing frames…" : "Loading GIF…";
  broadcastStatus();
  try {
    const source = resolveSource();
    const cfg = computeDeckConfig();
    const result = await buildFrames(source.buffer, state.options, { cols: cfg.cols, rows: cfg.rows, tileSize: cfg.tileSize }, {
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
    });
    if (seq !== buildSeq || handle.cancelled) {
      return { ok: false, cancelled: true, message: "Cancelled" };
    }
    frameSet = result;
    activeMeta = source.meta;
    currentFrameIndex = 0;
    phase = "ready";
    buildProgress = 1;
    lastError = "";
    statusNote = source.note || "";
    if (frameSet.options.speed !== state.options.speed)
      retimeFrames(state.options.speed);
    if (buildHandle === handle)
      buildHandle = null;
    const cfgNow = computeDeckConfig();
    if (!panelMatchesConfig(result.panel, cfgNow)) {
      geometryRebuildPending = true;
      for (const inst of instances.values())
        sendSplash(inst);
    }
    if (geometryRebuildPending) {
      geometryRebuildPending = false;
      scheduleGeometryRebuild(0);
    } else if (!runtimePaused) {
      startPlayback(true);
    } else {
      paintAll(currentFrameIndex);
    }
    broadcastStatus();
    log(`Ready: ${activeMeta.name} (${result.width}x${result.height}, ${result.frames.length} frames, ` + `${result.panel.cols}x${result.panel.rows} keys at ${result.panel.tileSize}px, ` + `${Math.round(result.durationMs)} ms loop, ${formatBytes(result.cacheBytes)} cached)`);
    return { ok: true };
  } catch (err) {
    if (seq !== buildSeq || err && err.cancelled) {
      return { ok: false, cancelled: true, message: "Cancelled" };
    }
    lastError = humanizeError(err);
    log("Could not prepare GIF:", err && err.stack ? err.stack : err);
    if (buildHandle === handle)
      buildHandle = null;
    if (frameSet) {
      phase = "ready";
      statusNote = "";
      if (!runtimePaused)
        startPlayback(false);
      else
        paintAll(currentFrameIndex);
    } else {
      phase = "error";
    }
    if (geometryRebuildPending && phase !== "loading") {
      geometryRebuildPending = false;
      scheduleGeometryRebuild(0);
    }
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
function onGlobalSettings(rawSettings) {
  const incoming = rawSettings && typeof rawSettings === "object" ? rawSettings : null;
  const hasValid = !!(incoming && incoming.version === 1);
  if (!globalSettingsLoaded) {
    globalSettingsLoaded = true;
    if (hasValid) {
      const next = normalizeStored(incoming);
      if (!stateEquals(next, state)) {
        state = next;
        runtimePaused = false;
        saveDiskState(state);
        rebuild("settings");
      }
    } else if (diskStateExisted) {
      persistState();
    }
    return;
  }
  if (hasValid) {
    const next = normalizeStored(incoming);
    if (!stateEquals(next, state)) {
      state = next;
      runtimePaused = false;
      saveDiskState(state);
      rebuild("external");
    }
  }
}
function handleSetOptions(msg, action) {
  if (upload || uploadBusy) {
    replyError(action, "Wait for the GIF to finish first.");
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
  if (upload || uploadBusy) {
    replyError(action, "Wait for the GIF to finish first.");
    return;
  }
  const finish = (ok, message) => {
    uploadBusy = false;
    sendToPI(action, { type: "demoDone", ok, message: message || "" });
    broadcastStatus();
  };
  if (!state.gifId && phase !== "error") {
    finish(true);
    return;
  }
  const previous = { ...state, options: { ...state.options } };
  uploadBusy = true;
  runtimePaused = false;
  state = { version: 1, gifId: "", gifName: DEMO_NAME, gifSize: 0, options: { ...state.options } };
  persistState();
  try {
    const result = await rebuild("demo");
    if (result.ok) {
      pruneGifs("");
      finish(true);
    } else if (result.cancelled) {
      finish(false, "The demo switch was interrupted. Try again.");
    } else {
      state = previous;
      persistState();
      finish(false, result.message || "Could not load the demo GIF.");
    }
  } catch (err) {
    state = previous;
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
  const p = msg.payload || {};
  const uploadId = typeof p.uploadId === "string" ? p.uploadId.slice(0, 80) : "";
  if (uploadBusy) {
    replyError(action, "Another GIF is still being prepared. Wait for it to finish.");
    return;
  }
  if (upload) {
    replyError(action, "Another upload is already in progress.");
    return;
  }
  const size = Math.floor(Number(p.size));
  const name = cleanName(p.name);
  if (!uploadId) {
    replyError(action, "The upload could not be started.");
    return;
  }
  if (!Number.isFinite(size) || size <= 0) {
    replyError(action, "The selected GIF is empty.");
    return;
  }
  if (size > LIMITS.maxSourceBytes) {
    replyError(action, `This GIF is ${formatBytes(size)}. The maximum is 32 MB.`);
    return;
  }
  upload = {
    id: uploadId,
    name,
    size,
    received: 0,
    chunks: [],
    action: action || TILE_UUID,
    startedAt: Date.now()
  };
  sendToPI(upload.action, { type: "uploadReady", uploadId, size });
  broadcastStatus();
}
function abortUpload(message) {
  const job = upload;
  upload = null;
  if (job)
    sendToPI(job.action, { type: "uploadDone", uploadId: job.id, ok: false, message });
  broadcastStatus();
}
function handleUploadChunk(msg, action) {
  const p = msg.payload || {};
  if (!upload || p.uploadId !== upload.id) {
    replyError(action, "The upload expired. Choose the GIF again.");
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
    replyError(action, "The upload expired. Choose the GIF again.");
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
      outcome = { ok: false, message: "Could not prepare this GIF." };
    }
    uploadBusy = false;
    sendToPI(job.action, {
      type: "uploadDone",
      uploadId: job.id,
      ok: !!outcome.ok,
      message: outcome.ok ? "" : outcome.message || ""
    });
    if (outcome.ok)
      log(`Uploaded GIF: ${job.name} (${formatBytes(job.size)})`);
    broadcastStatus();
  })();
}
async function finishUpload(job) {
  const fail = (message) => ({ ok: false, message });
  if (job.received !== job.size)
    return fail("The upload was incomplete. Choose the GIF again.");
  const buffer = Buffer.concat(job.chunks);
  job.chunks = null;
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
  const previous = { ...state, options: { ...state.options } };
  state = {
    version: 1,
    gifId,
    gifName: job.name,
    gifSize: buffer.length,
    options: { ...state.options }
  };
  runtimePaused = false;
  persistState();
  const result = await rebuild("upload");
  if (result.ok) {
    pruneGifs(gifId);
    return { ok: true, message: "" };
  }
  const stillCurrent = state.gifId === gifId;
  if (stillCurrent) {
    state = previous;
    persistState();
  }
  try {
    if (state.gifId !== gifId && fs.existsSync(file))
      fs.unlinkSync(file);
  } catch (_) {}
  return fail(result.message || "Could not prepare this GIF.");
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
function handlePiMessage(msg) {
  if (typeof msg.context === "string" && msg.context) {
    piRequestContexts.add(msg.context);
    if (piRequestContexts.size > 40)
      piRequestContexts.delete(piRequestContexts.values().next().value);
  }
  const action = msg.action || TILE_UUID;
  const payload = msg.payload && typeof msg.payload === "object" ? msg.payload : {};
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
  if (upload) {
    abortUpload("The settings panel closed before the upload finished. Choose the GIF again.");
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
  if (newInstance)
    paintOrSplash(newInstance);
  if (hasPlayableInstances()) {
    if (!runtimePaused && !playTimer)
      startPlayback(false);
    else if (runtimePaused)
      paintAll(currentFrameIndex);
  } else {
    stopTimer();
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
  if (geometryTimer) {
    clearTimeout(geometryTimer);
    geometryTimer = null;
  }
  syncDeck(inst);
  broadcastStatus();
}
function onWillDisappear(msg) {
  if (!msg.context)
    return;
  if (!instances.delete(String(msg.context)))
    return;
  syncDeck(null);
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
      if (!msg.action || msg.action === TILE_UUID)
        togglePause();
      break;
    case "keyDown":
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
      if (frameSet && phase === "ready" && !runtimePaused) {
        frameDueAt = Date.now() + frameSet.frames[currentFrameIndex].delayMs;
        scheduleTick();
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
  if (geometryTimer)
    clearTimeout(geometryTimer);
  if (buildHandle)
    buildHandle.cancelled = true;
  try {
    if (ws)
      ws.close();
  } catch (_) {}
  setTimeout(() => process.exit(0), 30);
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
  } catch (err) {
    log("Could not create data folder:", err.message);
  }
  pruneGifs(state.gifId);
  ws = new WSClient(PORT, "127.0.0.1", {
    onOpen: () => {
      connected = true;
      ws.send(JSON.stringify({ event: REGISTER_EVENT, uuid: PLUGIN_UUID }));
      ws.send(JSON.stringify({ event: "getGlobalSettings", context: PLUGIN_UUID }));
      log(`Connected on port ${PORT} as ${PLUGIN_UUID}; saved state: ${state.gifId ? state.gifName : DEMO_NAME}`);
      if (!startupStarted) {
        startupStarted = true;
        rebuild("startup");
      }
    },
    onMessage,
    onError: (err) => log("WebSocket error:", err && err.message ? err.message : err),
    onClose: () => shutdown()
  });
  ws.connect();
  const uploadGuard = setInterval(() => {
    if (upload && Date.now() - upload.startedAt > STALE_UPLOAD_MS) {
      abortUpload("The upload timed out. Choose the GIF again.");
    }
  }, 30000);
  if (uploadGuard.unref)
    uploadGuard.unref();
}
start();
