/**
 * Clean Canvas WASM Loader
 * Version: 2.4.0
 *
 * 2.4.0 (2026-12-07): _json_get removed — JSON is read with dots and
 *   brackets on an `any`, compiled into the module (STD-40); no module
 *   imports _json_get any more.
 *
 * 2.3.0 (2026-12-06): 64-bit integers — a Clean `integer` is a WASM i64
 *   (BigInt in JavaScript). createI64Boundary converts every i64 crossing
 *   (imports, exports, table functions) from the module's signatures;
 *   bridges and callers keep working with Numbers.
 *
 * 2.2.0 (2026-11-04): time.* bridges (stdlib-reference §12) — _time_now is
 *   Unix seconds as an i64 (BigInt; it returned milliseconds as a number),
 *   plus _time_format, _time_relative, _time_parse, _time_parts, _time_add
 *   and _time_diff on Unix seconds with IANA zones through Intl.
 *
 * 2.1.0 (2026-11-04): JSON bridges — _json_encode_v2, _json_encode_pretty_v2,
 *   _json_decode_v2 (and _json_get, removed in 2.4.0) (stdlib-reference §8). Every json.* call,
 *   and the text of an `any` array or object, goes through them.
 *
 * Loads and runs Clean Language WASM modules with canvas bridge support.
 *
 * Usage:
 *   <script src="canvas-bridge.js"></script>
 *   <script src="loader.js"></script>
 *   <script>
 *     CleanCanvas.load('app.wasm').then(app => {
 *       app.start();
 *     });
 *   </script>
 */

(function() {
  'use strict';

  const WASM_PAGE_SIZE = 65536;

  // string_matches pattern table (function-registry.toml string_matches).
  const STRING_PATTERNS = [
    /^[^\s@]+@[^\s@]+\.[^\s@]+$/,                                   // 0 email
    /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s]+$/,                            // 1 url
    /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, // 2 uuid
    /^\+?[0-9][0-9 ()-]{5,}[0-9]$/,                                     // 3 phone
    /^\d{4}-\d{2}-\d{2}$/,                                             // 4 date
    /^[+-]?\d+$/,                                                       // 5 integer
    /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/,                          // 6 number
    /^[a-zA-Z0-9]+$/,                                                   // 7 alphanumeric
  ];

  // Standard tier fallback per platform-architecture/MEMORY_POLICY.md §3
  const CANVAS_TIER_INITIAL_PAGES = 256;
  const CANVAS_TIER_MAX_PAGES = 1024;

  // --- WASM binary parsing (reads module's declared memory) ---
  // See platform-architecture/MEMORY_POLICY.md §6.2

  function _readULEB128(bytes, ref) {
    let result = 0, shift = 0, byte;
    do {
      if (ref.offset >= bytes.length) throw new Error('ULEB128 truncated');
      byte = bytes[ref.offset++];
      result |= (byte & 0x7f) << shift;
      shift += 7;
      if (shift > 35) throw new Error('ULEB128 overflow');
    } while (byte & 0x80);
    return result >>> 0;
  }

  function _readWasmString(bytes, ref) {
    const len = _readULEB128(bytes, ref);
    const str = new TextDecoder().decode(bytes.subarray(ref.offset, ref.offset + len));
    ref.offset += len;
    return str;
  }

  function _readMemoryLimits(bytes, ref) {
    const flags = _readULEB128(bytes, ref);
    const initial = _readULEB128(bytes, ref);
    const max = (flags & 0x01) ? _readULEB128(bytes, ref) : null;
    return { initial, max };
  }

  function parseWasmMemoryDecl(wasmBuffer) {
    const bytes = new Uint8Array(wasmBuffer);
    if (bytes.length < 8) return null;
    if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) return null;

    const ref = { offset: 8 };
    let fromCustom = null, fromImport = null, fromMemory = null;

    while (ref.offset < bytes.length) {
      const sectionId = bytes[ref.offset++];
      const sectionSize = _readULEB128(bytes, ref);
      const sectionEnd = ref.offset + sectionSize;

      try {
        if (sectionId === 0) {
          const name = _readWasmString(bytes, ref);
          if (name === 'clean:memory') {
            // MEMORY_POLICY.md: a JSON object { tier, initial_pages,
            // max_pages }.
            const text = new TextDecoder().decode(bytes.subarray(ref.offset, sectionEnd));
            const decl = JSON.parse(text);
            if (Number.isInteger(decl.initial_pages) && decl.initial_pages > 0) {
              const max = Number.isInteger(decl.max_pages) && decl.max_pages >= decl.initial_pages ? decl.max_pages : null;
              fromCustom = { initial: decl.initial_pages, max, source: 'clean:memory' };
            }
          }
        } else if (sectionId === 2) {
          const count = _readULEB128(bytes, ref);
          for (let i = 0; i < count; i++) {
            _readWasmString(bytes, ref); // module
            _readWasmString(bytes, ref); // name
            const kind = bytes[ref.offset++];
            if (kind === 0) {
              _readULEB128(bytes, ref); // typeidx
            } else if (kind === 1) {
              ref.offset++; // reftype
              _readMemoryLimits(bytes, ref);
            } else if (kind === 2) {
              const limits = _readMemoryLimits(bytes, ref);
              if (!fromImport) fromImport = { ...limits, source: 'import' };
            } else if (kind === 3) {
              ref.offset += 2; // valtype + mut
            }
          }
        } else if (sectionId === 5) {
          const count = _readULEB128(bytes, ref);
          if (count > 0 && !fromMemory) {
            fromMemory = { ..._readMemoryLimits(bytes, ref), source: 'memory-section' };
          }
        }
      } catch (_) {
        // tolerate malformed section — fall through to next
      }

      ref.offset = sectionEnd;
    }

    return fromCustom || fromImport || fromMemory;
  }

  // --- window.__cleanRuntime registration (MEMORY_POLICY.md §9.3) ---

  // URL of a module to load: only a relative path ("app.wasm",
  // "build/app.wasm", "/static/app.wasm") that resolves to the page's own
  // origin. The shell takes the path from its ?wasm= query parameter, so an
  // absolute or protocol-relative URL ("https://…", "//host/…", "data:…")
  // would let any link run any module in this page.
  function sameOriginModuleUrl(url, pageHref) {
    if (typeof url !== 'string' || url.trim() === '') {
      throw new Error('module path must be a non-empty relative path');
    }
    const text = url.trim();
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text) || text.startsWith('//') || /[\\\u0000-\u001f]/.test(text)) {
      throw new Error(`refusing to load "${url}": only same-origin relative paths can be loaded`);
    }
    const page = new URL(pageHref);
    const resolved = new URL(text, page);
    if (resolved.origin !== page.origin) {
      throw new Error(`refusing to load "${url}": it resolves to another origin (${resolved.origin})`);
    }
    return resolved.href;
  }

  // >>> clean-i64-boundary (identical copy in frame.ui/runtime/loader.js and
  // frame.canvas/runtime/loader.js; frame.ui/scripts/test_i64_boundary.mjs
  // checks that both copies match)
  //
  // 64-bit integer boundary. A Clean `integer` is a WASM i64, and every bridge
  // declared "integer" (function-registry.toml, plugin.toml [bridge]) crosses
  // as i64, which JavaScript sees as a BigInt. The bridges and callers in this
  // runtime work with Numbers, so every crossing is converted here, from the
  // signatures in the module's own type / import / function / export sections:
  //   - imports (every module of the import object): i64 parameters arrive as
  //     Numbers; an i64 result may be a Number, boolean, undefined / null or
  //     BigInt and is sent as a BigInt.
  //   - exports and the functions of __indirect_function_table: i64 parameters
  //     take a Number (or BigInt) and i64 results come back as Numbers.
  // Browser rule: a Clean integer is exact in JavaScript within +/-(2^53 - 1)
  // (Number.MAX_SAFE_INTEGER); outside that range BigInt -> Number gives the
  // nearest double. Number -> BigInt: fractions are truncated toward zero,
  // true is 1, false / undefined / null / NaN / +-Infinity are 0, and values
  // outside the i64 range wrap modulo 2^64.
  // A bridge marked `cleanI64Raw = true` (int_to_string, int64_to_string) gets
  // its i64 arguments as BigInts, so integer text is exact over the full range.
  // Functions without an i64 in their signature are passed through unchanged.
  function createI64Boundary(wasmBytes) {
    const I64 = 0x7e;
    const toNumber = (v) => (typeof v === 'bigint' ? Number(v) : v);
    const toBigInt = (v) => {
      if (typeof v === 'bigint') return BigInt.asIntN(64, v);
      if (typeof v === 'boolean') return v ? 1n : 0n;
      if (v === undefined || v === null) return 0n;
      const n = typeof v === 'number' ? v : Number(v);
      if (!Number.isFinite(n)) return 0n;
      return BigInt.asIntN(64, BigInt(Math.trunc(n)));
    };
    const hasI64 = (sig) => sig.params.includes(I64) || sig.results.includes(I64);
    const sameShape = (wrapper, fn) => {
      try {
        Object.defineProperty(wrapper, 'length', { value: fn.length, configurable: true });
        Object.defineProperty(wrapper, 'name', { value: fn.name, configurable: true });
      } catch (_) { /* cosmetic only */ }
      return wrapper;
    };

    // Signatures: types[], imported function signatures by "module\0name",
    // every function's signature by function index, export signatures by name.
    const types = [];
    const importSigs = new Map();
    const funcSigs = [];
    const exportSigs = new Map();
    (function parse() {
      const bytes = wasmBytes instanceof Uint8Array ? wasmBytes : new Uint8Array(wasmBytes);
      if (bytes.length < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
        throw new Error('not a WASM module');
      }
      let at = 8;
      const u = () => {
        let result = 0, mul = 1, byte;
        do {
          if (at >= bytes.length) throw new Error('truncated LEB128');
          byte = bytes[at++];
          result += (byte & 0x7f) * mul;
          mul *= 128;
        } while (byte & 0x80);
        return result;
      };
      const name = () => {
        const len = u();
        const s = new TextDecoder().decode(bytes.subarray(at, at + len));
        at += len;
        return s;
      };
      const limits = () => {
        const flags = u();
        u();
        if (flags & 0x01) u();
      };
      while (at < bytes.length) {
        const id = bytes[at++];
        const size = u();
        const end = at + size;
        if (id === 1) {
          for (let n = u(); n > 0; n--) {
            const form = bytes[at++];
            if (form !== 0x60) throw new Error('unsupported type form 0x' + form.toString(16));
            const params = [];
            for (let p = u(); p > 0; p--) params.push(bytes[at++]);
            const results = [];
            for (let r = u(); r > 0; r--) results.push(bytes[at++]);
            types.push({ params, results });
          }
        } else if (id === 2) {
          for (let n = u(); n > 0; n--) {
            const mod = name();
            const field = name();
            const kind = bytes[at++];
            if (kind === 0) {
              const sig = types[u()];
              importSigs.set(mod + '\0' + field, sig);
              funcSigs.push(sig);
            } else if (kind === 1) {
              at++;
              limits();
            } else if (kind === 2) {
              limits();
            } else if (kind === 3) {
              at += 2;
            } else if (kind === 4) {
              at++;
              u();
            } else {
              throw new Error('unknown import kind ' + kind);
            }
          }
        } else if (id === 3) {
          for (let n = u(); n > 0; n--) funcSigs.push(types[u()]);
        } else if (id === 7) {
          for (let n = u(); n > 0; n--) {
            const exportName = name();
            const kind = bytes[at++];
            const index = u();
            if (kind === 0) exportSigs.set(exportName, funcSigs[index]);
          }
        }
        at = end;
      }
    })();

    // An import implemented in JavaScript.
    function wrapImport(fn, sig) {
      if (typeof fn !== 'function' || !sig || !hasI64(sig) || fn.cleanI64Raw === true) return fn;
      const i64Params = [];
      sig.params.forEach((t, i) => { if (t === I64) i64Params.push(i); });
      const results = sig.results;
      return sameShape(function (...args) {
        for (const i of i64Params) {
          if (typeof args[i] === 'bigint') args[i] = Number(args[i]);
        }
        const r = fn.apply(this, args);
        if (results.length === 1) return results[0] === I64 ? toBigInt(r) : r;
        if (results.length > 1) return Array.from(r, (v, i) => (results[i] === I64 ? toBigInt(v) : v));
        return r;
      }, fn);
    }

    // A function of the module, called from JavaScript.
    function wrapWasm(fn, sig) {
      if (typeof fn !== 'function' || !sig || !hasI64(sig)) return fn;
      const params = sig.params;
      const results = sig.results;
      return sameShape(function (...args) {
        for (let i = 0; i < params.length; i++) {
          if (params[i] === I64) args[i] = toBigInt(args[i]);
        }
        const r = fn.apply(this, args);
        if (results.length === 1) return toNumber(r);
        if (results.length > 1) return Array.from(r, toNumber);
        return r;
      }, fn);
    }

    // A function read from a table: a module function's `name` is its
    // function index (WebAssembly JS API); anything else came from JavaScript.
    const tableCache = new WeakMap();
    function wrapTableEntry(fn) {
      if (typeof fn !== 'function' || !/^\d+$/.test(fn.name)) return fn;
      if (!tableCache.has(fn)) tableCache.set(fn, wrapWasm(fn, funcSigs[Number(fn.name)]));
      return tableCache.get(fn);
    }

    function wrapTable(table) {
      return new Proxy(table, {
        get(target, prop) {
          if (prop === 'get') return (index) => wrapTableEntry(target.get(index));
          const v = Reflect.get(target, prop, target);
          return typeof v === 'function' ? v.bind(target) : v;
        },
      });
    }

    return {
      toNumber,
      toBigInt,
      // A copy of `importObject` whose i64 functions convert.
      wrapImports(importObject) {
        const out = {};
        for (const mod of Object.keys(importObject || {})) {
          const src = importObject[mod];
          if (!src || typeof src !== 'object') {
            out[mod] = src;
            continue;
          }
          const dst = {};
          for (const field of Object.keys(src)) {
            dst[field] = wrapImport(src[field], importSigs.get(mod + '\0' + field));
          }
          out[mod] = dst;
        }
        return out;
      },
      // An instance whose exports (and exported tables) convert.
      wrapInstance(instance) {
        const exports = {};
        for (const key of Object.keys(instance.exports)) {
          const v = instance.exports[key];
          if (typeof v === 'function') exports[key] = wrapWasm(v, exportSigs.get(key));
          else if (typeof WebAssembly !== 'undefined' && v instanceof WebAssembly.Table) exports[key] = wrapTable(v);
          else exports[key] = v;
        }
        Object.freeze(exports);
        const facade = Object.create(Object.getPrototypeOf(instance));
        Object.defineProperty(facade, 'exports', { value: exports, enumerable: true });
        Object.defineProperty(facade, 'raw', { value: instance });
        return facade;
      },
    };
  }
  // <<< clean-i64-boundary

  // The skeleton has the shape frame.ui's runtime creates (registerEnv for
  // companion scripts, pageState for page.set / page.get), so whichever
  // runtime starts first, the other finds what it needs.
  function registerCleanRuntime(statsProvider) {
    if (typeof window === 'undefined') return;
    if (!window.__cleanRuntime) {
      window.__cleanRuntime = {
        _pendingEnv: {},
        _providers: [],
        pageState: new Map(),
        registerEnv(obj) {
          if (obj && typeof obj === 'object') Object.assign(this._pendingEnv, obj);
        },
        memoryStats() {
          const p = this._providers[this._providers.length - 1];
          return p ? p() : null;
        }
      };
    }
    if (!Array.isArray(window.__cleanRuntime._providers)) window.__cleanRuntime._providers = [];
    window.__cleanRuntime._providers.push(statsProvider);
  }

  /**
   * Clean Canvas Application Loader
   */
  // --- time.* (stdlib-reference §12) ---
  // Pure helpers behind the _time_format / _time_relative / _time_parse /
  // _time_parts / _time_add / _time_diff bridges. Timestamps are Unix SECONDS
  // (f64). A time zone is an IANA name ("" = the local zone; an unknown name
  // falls back to UTC). Results match clean-server's host bridge
  // (host-bridge/src/wasm_linker/env_time.rs).
  const cleanTime = (() => {
    const WEEKDAYS = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const FIXED_UNITS = { seconds: 1, minutes: 60, hours: 3600, days: 86400, weeks: 604800 };
    const zoneFormats = new Map();

    // Intl formatter for an IANA zone, or null when the zone is unknown.
    function zoneFormat(zone) {
      if (!zoneFormats.has(zone)) {
        let fmt = null;
        try {
          fmt = new Intl.DateTimeFormat('en-US', {
            timeZone: zone, hourCycle: 'h23', weekday: 'short',
            year: 'numeric', month: 'numeric', day: 'numeric',
            hour: 'numeric', minute: 'numeric', second: 'numeric',
          });
        } catch (_) {
          fmt = null;
        }
        zoneFormats.set(zone, fmt);
      }
      return zoneFormats.get(zone);
    }

    // Calendar fields of `ts` in `tz`; null for a non-finite or out-of-range ts.
    function fields(ts, tz) {
      if (!Number.isFinite(ts)) return null;
      const d = new Date(Math.floor(ts) * 1000);
      if (Number.isNaN(d.getTime())) return null;
      const zone = String(tz || '').trim();
      if (zone === '') {
        return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds(), weekday: d.getDay() };
      }
      const fmt = zoneFormat(zone);
      if (!fmt) {
        return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate(), hour: d.getUTCHours(), minute: d.getUTCMinutes(), second: d.getUTCSeconds(), weekday: d.getUTCDay() };
      }
      const p = {};
      for (const part of fmt.formatToParts(d)) p[part.type] = part.value;
      return { year: Number(p.year), month: Number(p.month), day: Number(p.day), hour: Number(p.hour) % 24, minute: Number(p.minute), second: Number(p.second), weekday: WEEKDAYS[p.weekday] };
    }

    const pad = (n, width) => String(n).padStart(width, '0');

    // time.format: tokens YYYY MM DD HH mm ss h A a; every other character
    // is copied. "" for a non-finite timestamp.
    function format(ts, pattern, tz) {
      const f = fields(ts, tz);
      if (!f) return '';
      const hour12 = f.hour % 12 === 0 ? 12 : f.hour % 12;
      const pm = f.hour >= 12;
      const text = String(pattern);
      let out = '';
      let i = 0;
      while (i < text.length) {
        if (text.startsWith('YYYY', i)) { out += pad(f.year, 4); i += 4; }
        else if (text.startsWith('MM', i)) { out += pad(f.month, 2); i += 2; }
        else if (text.startsWith('DD', i)) { out += pad(f.day, 2); i += 2; }
        else if (text.startsWith('HH', i)) { out += pad(f.hour, 2); i += 2; }
        else if (text.startsWith('mm', i)) { out += pad(f.minute, 2); i += 2; }
        else if (text.startsWith('ss', i)) { out += pad(f.second, 2); i += 2; }
        else if (text[i] === 'h') { out += String(hour12); i += 1; }
        else if (text[i] === 'A') { out += pm ? 'PM' : 'AM'; i += 1; }
        else if (text[i] === 'a') { out += pm ? 'pm' : 'am'; i += 1; }
        else {
          const ch = String.fromCodePoint(text.codePointAt(i));
          out += ch;
          i += ch.length;
        }
      }
      return out;
    }

    function daysInMonth(year, month) {
      const d = new Date(0);
      d.setUTCFullYear(year, month, 0);
      return d.getUTCDate();
    }

    function validDate(year, month, day) {
      return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
    }

    // Unix seconds of a UTC calendar date-time (years below 100 included).
    function utcSeconds(year, month, day, hour, minute, second) {
      const d = new Date(0);
      d.setUTCFullYear(year, month - 1, day);
      d.setUTCHours(hour, minute, second, 0);
      return d.getTime() / 1000;
    }

    // time.parse: ISO 8601 to fractional Unix seconds; -1 when invalid.
    // RFC 3339 with an offset; a date-only string is UTC midnight; a
    // date-time without an offset is local time (-1 inside a DST gap).
    function parse(input) {
      const s = String(input).trim();
      let m = /^(\d{4})-(\d{2})-(\d{2})[Tt ](\d{2}):(\d{2}):(\d{2})(\.\d+)?([Zz]|[+-]\d{2}:\d{2})$/.exec(s);
      if (m) {
        const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number);
        if (!validDate(y, mo, d) || h > 23 || mi > 59 || sec > 59) return -1;
        let offset = 0;
        if (m[8] !== 'Z' && m[8] !== 'z') {
          const oh = Number(m[8].slice(1, 3));
          const om = Number(m[8].slice(4, 6));
          if (oh > 23 || om > 59) return -1;
          offset = (m[8][0] === '-' ? -1 : 1) * (oh * 3600 + om * 60);
        }
        return utcSeconds(y, mo, d, h, mi, sec) - offset + (m[7] ? Number('0' + m[7]) : 0);
      }
      m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
      if (m) {
        const [y, mo, d] = m.slice(1, 4).map(Number);
        return validDate(y, mo, d) ? utcSeconds(y, mo, d, 0, 0, 0) : -1;
      }
      m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?$/.exec(s);
      if (m) {
        const [y, mo, d, h, mi] = m.slice(1, 6).map(Number);
        const sec = m[6] ? Number(m[6]) : 0;
        if (!validDate(y, mo, d) || h > 23 || mi > 59 || sec > 59) return -1;
        const local = new Date(2000, 0, 1);
        local.setFullYear(y, mo - 1, d);
        local.setHours(h, mi, sec, 0);
        if (local.getFullYear() !== y || local.getMonth() !== mo - 1 || local.getDate() !== d ||
          local.getHours() !== h || local.getMinutes() !== mi) return -1;
        return local.getTime() / 1000 + (m[7] ? Number('0' + m[7]) : 0);
      }
      return -1;
    }

    // time.parts: calendar components of `ts` in `tz` as JSON.
    function parts(ts, tz) {
      const f = fields(ts, tz);
      if (!f) return '{}';
      return JSON.stringify({ year: f.year, month: f.month, day: f.day, hour: f.hour, minute: f.minute, second: f.second, dayOfWeek: f.weekday, timestamp: ts });
    }

    // `ts` moved by `months` calendar months (UTC), the day clamped to the
    // target month's last day (2026-01-31 + 1 month = 2026-02-28).
    function addMonths(ts, months) {
      if (!Number.isFinite(ts)) return NaN;
      const secs = Math.floor(ts);
      const nanos = Math.min(Math.round((ts - secs) * 1e9), 999999999);
      const d = new Date(secs * 1000);
      if (Number.isNaN(d.getTime())) return NaN;
      const total = d.getUTCFullYear() * 12 + d.getUTCMonth() + months;
      const year = Math.floor(total / 12);
      const month = total - year * 12 + 1;
      const day = Math.min(d.getUTCDate(), daysInMonth(year, month));
      return utcSeconds(year, month, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds()) + nanos / 1e9;
    }

    // time.add: `ts` plus `amount` units; NaN for an unknown unit.
    function add(ts, amount, unit) {
      const u = String(unit).trim().toLowerCase();
      if (Object.prototype.hasOwnProperty.call(FIXED_UNITS, u)) return ts + amount * FIXED_UNITS[u];
      if (u === 'months') return addMonths(ts, amount);
      if (u === 'years') return addMonths(ts, amount * 12);
      return NaN;
    }

    // Calendar months from `from` to `to` (to >= from): whole months by
    // calendar stepping plus the elapsed share of the next month.
    function monthsBetween(from, to) {
      let whole = 0;
      while (addMonths(from, whole + 1) <= to) whole++;
      const start = addMonths(from, whole);
      const span = addMonths(from, whole + 1) - start;
      return whole + (span > 0 ? (to - start) / span : 0);
    }

    // time.diff: `to - from` in `unit`, fractional; NaN for an unknown unit.
    function diff(from, to, unit) {
      const u = String(unit).trim().toLowerCase();
      if (Object.prototype.hasOwnProperty.call(FIXED_UNITS, u)) return (to - from) / FIXED_UNITS[u];
      const months = () => (to >= from ? monthsBetween(from, to) : -monthsBetween(to, from));
      if (u === 'months') return months();
      if (u === 'years') return months() / 12;
      return NaN;
    }

    const RELATIVE_WORDS = {
      es: { now: 'ahora mismo', units: [['minuto', 'minutos'], ['hora', 'horas'], ['día', 'días'], ['mes', 'meses'], ['año', 'años']], past: (n, w) => `hace ${n} ${w}`, future: (n, w) => `dentro de ${n} ${w}` },
      fr: { now: "à l'instant", units: [['minute', 'minutes'], ['heure', 'heures'], ['jour', 'jours'], ['mois', 'mois'], ['an', 'ans']], past: (n, w) => `il y a ${n} ${w}`, future: (n, w) => `dans ${n} ${w}` },
      de: { now: 'gerade eben', units: [['Minute', 'Minuten'], ['Stunde', 'Stunden'], ['Tag', 'Tagen'], ['Monat', 'Monaten'], ['Jahr', 'Jahren']], past: (n, w) => `vor ${n} ${w}`, future: (n, w) => `in ${n} ${w}` },
      pt: { now: 'agora mesmo', units: [['minuto', 'minutos'], ['hora', 'horas'], ['dia', 'dias'], ['mês', 'meses'], ['ano', 'anos']], past: (n, w) => `há ${n} ${w}`, future: (n, w) => `em ${n} ${w}` },
      en: { now: 'just now', units: [['minute', 'minutes'], ['hour', 'hours'], ['day', 'days'], ['month', 'months'], ['year', 'years']], past: (n, w) => `${n} ${w} ago`, future: (n, w) => `in ${n} ${w}` },
    };

    // time.relative: wording of `ts` relative to `now` (Unix seconds), with
    // the common Intl.RelativeTimeFormat breakpoints. English, Spanish,
    // French, German and Portuguese are worded natively; other locales
    // use English.
    function relative(ts, now, locale) {
      const lang = String(locale || '').split(/[-_]/)[0].toLowerCase();
      const words = RELATIVE_WORDS[lang] || RELATIVE_WORDS.en;
      const delta = ts - now;
      const abs = Math.abs(delta);
      if (abs < 45) return words.now;
      let unit;
      let n;
      if (abs < 45 * 60) { unit = 0; n = Math.round(abs / 60); }
      else if (abs < 22 * 3600) { unit = 1; n = Math.round(abs / 3600); }
      else if (abs < 26 * 86400) { unit = 2; n = Math.round(abs / 86400); }
      else if (abs < 320 * 86400) { unit = 3; n = Math.round(abs / (30.4375 * 86400)); }
      else { unit = 4; n = Math.round(abs / (365.25 * 86400)); }
      if (!(n >= 1)) n = 1;
      const word = words.units[unit][n === 1 ? 0 : 1];
      return delta < 0 ? words.past(n, word) : words.future(n, word);
    }

    return { format, relative, parse, parts, add, diff };
  })();

  // Deepest [ / { nesting of a JSON text outside strings.
  function jsonNestingDepth(text) {
    let depth = 0, max = 0, inString = false, escaped = false;
    for (let i = 0; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (inString) {
        if (escaped) escaped = false;
        else if (c === 92) escaped = true;
        else if (c === 34) inString = false;
      } else if (c === 34) inString = true;
      else if (c === 91 || c === 123) { if (++depth > max) max = depth; }
      else if (c === 93 || c === 125) { if (depth > 0) depth--; }
    }
    return max;
  }

  // The JSON text of a _json_decode_v2 call, or its failure code, with the
  // same outcome as clean-server (HOST_BRIDGE.md _json_decode_v2; the i_
  // cases are decided in the compiler's
  // tests/cln/stdlib/json/implementation-defined.md): `{ text }` for a
  // valid RFC 8259 text, `{ code }` otherwise — 6 malformed (RUN006),
  // 7 invalid number or one out of the 64-bit float range (RUN007),
  // 8 invalid string or bytes that are not UTF-8 (RUN008), 9 invalid
  // structure (RUN009), 10 nesting deeper than 1000 levels (RUN010).
  // JSON.parse alone accepts lone surrogates and numbers that overflow to
  // Infinity, and its errors carry no code, so the text is checked here
  // first and only a valid text is handed to JSON.parse.
  function jsonCheckText(bytes) {
    let text;
    try {
      // A byte order mark is kept, not stripped: it is not JSON.
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch (_) {
      return { code: 8 };
    }
    const n = text.length;
    let i = 0;
    let depth = 0;
    const fail = (code) => { throw { jsonFailure: code }; };
    const skipSpace = () => {
      while (i < n) {
        const c = text.charCodeAt(i);
        if (c === 32 || c === 9 || c === 10 || c === 13) i++;
        else break;
      }
    };
    const isDigit = (c) => c >= 48 && c <= 57;
    const hex4 = () => {
      if (i + 4 > n) fail(8);
      let v = 0;
      for (let k = 0; k < 4; k++) {
        const c = text.charCodeAt(i + k);
        let d;
        if (c >= 48 && c <= 57) d = c - 48;
        else if (c >= 65 && c <= 70) d = c - 55;
        else if (c >= 97 && c <= 102) d = c - 87;
        else fail(8);
        v = v * 16 + d;
      }
      i += 4;
      return v;
    };
    const string = () => {
      i++; // opening quote
      for (;;) {
        if (i >= n) fail(8);
        const c = text.charCodeAt(i);
        if (c === 34) { i++; return; }
        if (c < 0x20) fail(8);
        if (c !== 92) { i++; continue; }
        i++;
        if (i >= n) fail(8);
        const e = text.charCodeAt(i);
        i++;
        if (e === 34 || e === 92 || e === 47 || e === 98 || e === 102 || e === 110 || e === 114 || e === 116) continue;
        if (e !== 117) fail(8);
        const unit = hex4();
        if (unit >= 0xDC00 && unit <= 0xDFFF) fail(8);
        if (unit >= 0xD800 && unit <= 0xDBFF) {
          if (text.charCodeAt(i) !== 92 || text.charCodeAt(i + 1) !== 117) fail(8);
          i += 2;
          const low = hex4();
          if (low < 0xDC00 || low > 0xDFFF) fail(8);
        }
      }
    };
    const number = () => {
      const start = i;
      if (text.charCodeAt(i) === 45) i++;
      if (i >= n || !isDigit(text.charCodeAt(i))) fail(7);
      if (text.charCodeAt(i) === 48) {
        i++;
        if (i < n && isDigit(text.charCodeAt(i))) fail(7);
      } else {
        while (i < n && isDigit(text.charCodeAt(i))) i++;
      }
      if (text.charCodeAt(i) === 46) {
        i++;
        if (i >= n || !isDigit(text.charCodeAt(i))) fail(7);
        while (i < n && isDigit(text.charCodeAt(i))) i++;
      }
      const e = text.charCodeAt(i);
      if (e === 101 || e === 69) {
        i++;
        const sign = text.charCodeAt(i);
        if (sign === 43 || sign === 45) i++;
        if (i >= n || !isDigit(text.charCodeAt(i))) fail(7);
        while (i < n && isDigit(text.charCodeAt(i))) i++;
      }
      if (!Number.isFinite(Number(text.slice(start, i)))) fail(7);
    };
    const literal = (word) => {
      if (text.startsWith(word, i)) i += word.length;
      else fail(6);
    };
    const value = () => {
      if (i >= n) fail(6);
      const c = text.charCodeAt(i);
      if (c === 123) return object();
      if (c === 91) return array();
      if (c === 34) return string();
      if (c === 45 || isDigit(c)) return number();
      if (c === 116) return literal('true');
      if (c === 102) return literal('false');
      if (c === 110) return literal('null');
      // `+1`, `.5`, `e1`: a number malformed at its first character.
      if (c === 43 || c === 46 || c === 101 || c === 69) fail(7);
      fail(6);
    };
    const array = () => {
      if (++depth > 1000) fail(10);
      i++;
      skipSpace();
      if (text.charCodeAt(i) === 93) { i++; depth--; return; }
      for (;;) {
        skipSpace();
        value();
        skipSpace();
        const c = text.charCodeAt(i);
        if (c === 93) { i++; depth--; return; }
        if (c !== 44) fail(9);
        i++;
        skipSpace();
        if (text.charCodeAt(i) === 93) fail(9); // trailing comma
      }
    };
    const object = () => {
      if (++depth > 1000) fail(10);
      i++;
      skipSpace();
      if (text.charCodeAt(i) === 125) { i++; depth--; return; }
      for (;;) {
        skipSpace();
        if (text.charCodeAt(i) !== 34) fail(9); // a key must be a string
        string();
        skipSpace();
        if (text.charCodeAt(i) !== 58) fail(9);
        i++;
        skipSpace();
        value();
        skipSpace();
        const c = text.charCodeAt(i);
        if (c === 125) { i++; depth--; return; }
        if (c !== 44) fail(9);
        i++;
        skipSpace();
        if (text.charCodeAt(i) === 125) fail(9); // trailing comma
      }
    };
    // Nesting is checked before anything else, as on the server.
    if (jsonNestingDepth(text) > 1000) return { code: 10 };
    try {
      skipSpace();
      value();
      skipSpace();
      if (i < n) fail(9); // text after the value
    } catch (e) {
      if (e && typeof e.jsonFailure === 'number') return { code: e.jsonFailure };
      throw e;
    }
    return { text };
  }

  class CleanCanvasLoader {
    constructor() {
      this.bridge = new CanvasBridge();
      this.memory = null;
      this.instance = null;
      // background / later tasks waiting to run, as [slot, env]
      this._asyncTasks = [];
      this._asyncTasksScheduled = false;
      this._initialPages = 0;
      this._maxPages = 0;
      this._growCount = 0;
      this._lastBufferSize = 0;
      this._heapPtr = 0;
    }

    _checkMemoryGrowth() {
      if (!this.memory) return;
      const size = this.memory.buffer.byteLength;
      if (size !== this._lastBufferSize) {
        const fromPages = this._lastBufferSize / WASM_PAGE_SIZE;
        const toPages = size / WASM_PAGE_SIZE;
        const fromMB = (this._lastBufferSize / (1024 * 1024)).toFixed(1);
        const toMB = (size / (1024 * 1024)).toFixed(1);
        console.warn(`[clean] Memory grew: ${fromPages} → ${toPages} pages (${fromMB} MB → ${toMB} MB)`);
        this._growCount++;
        this._lastBufferSize = size;
      }
    }

    _memoryStats() {
      const size = this.memory ? this.memory.buffer.byteLength : 0;
      return {
        currentPages: size / WASM_PAGE_SIZE,
        currentBytes: size,
        maxPages: this._maxPages,
        growCount: this._growCount,
        heapPtr: this._heapPtr,
      };
    }

    /**
     * Load a WASM module
     * @param {string} url - URL to the .wasm file
     * @param {Object} options - Load options
     * @returns {Promise<CleanCanvasApp>} Application instance
     */
    async load(url, options = {}) {
      if (typeof location !== 'undefined' && location.href) {
        url = sameOriginModuleUrl(url, location.href);
      }
      console.log(`[CleanCanvas] Loading ${url}...`);

      // Fetch WASM first so we can inspect its memory declaration
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Failed to fetch ${url}: ${response.status}`);
      }
      return this.instantiate(await response.arrayBuffer(), options);
    }

    /**
     * Instantiate module bytes with the canvas bridge and stdlib imports
     * @param {ArrayBuffer|Uint8Array} wasmBuffer - Module bytes
     * @param {Object} options - Load options (memoryPages, memoryMaxPages)
     * @returns {Promise<CleanCanvasApp>} Application instance
     */
    async instantiate(wasmBuffer, options = {}) {

      // Resolve initial/max pages per MEMORY_POLICY.md §6.2:
      //   1. Caller override (options.memoryPages)
      //   2. Module declaration (clean:memory custom section, then import descriptor, then memory section)
      //   3. Canvas tier defaults (256 / 1024)
      const decl = parseWasmMemoryDecl(wasmBuffer);
      let initialPages, maxPages;
      if (options.memoryPages) {
        initialPages = options.memoryPages;
        maxPages = options.memoryMaxPages || options.memoryPages * 4;
      } else if (decl) {
        initialPages = decl.initial;
        maxPages = decl.max != null ? decl.max : CANVAS_TIER_MAX_PAGES;
        console.log(`[CleanCanvas] Memory from WASM ${decl.source}: initial=${initialPages} max=${maxPages}`);
      } else {
        initialPages = CANVAS_TIER_INITIAL_PAGES;
        maxPages = CANVAS_TIER_MAX_PAGES;
        console.log(`[CleanCanvas] No memory declaration found; using canvas tier defaults (${initialPages}/${maxPages})`);
      }

      this._initialPages = initialPages;
      this._maxPages = maxPages;
      this.memory = new WebAssembly.Memory({ initial: initialPages, maximum: maxPages });
      this._lastBufferSize = this.memory.buffer.byteLength;

      // Get bridge imports
      const bridgeImports = this.bridge.getImports(this.memory);

      // Create standard library imports
      const stdlibImports = this.createStdlibImports();

      // Merge all imports
      const imports = {
        env: {
          memory: this.memory,
          ...bridgeImports.env,
          ...stdlibImports
        },
        memory_runtime: this.createMemoryRuntimeImports()
      };

      try {
        // Every i64 crossing (Clean integer) converts between BigInt and
        // Number here — see createI64Boundary.
        const i64 = createI64Boundary(wasmBuffer);
        const instantiated = await WebAssembly.instantiate(wasmBuffer, i64.wrapImports(imports));
        const instance = i64.wrapInstance(instantiated.instance);
        this.attachInstance(instance);

        if (instance.exports.__heap_ptr && typeof instance.exports.__heap_ptr.value === 'number') {
          this._heapPtr = instance.exports.__heap_ptr.value;
        }

        // Check for module-initiated growth during instantiation/start
        this._checkMemoryGrowth();

        registerCleanRuntime(() => this._memoryStats());

        console.log('[CleanCanvas] WASM loaded successfully');
        console.log('[CleanCanvas] Exports:', Object.keys(instance.exports));

        return new CleanCanvasApp(this);
      } catch (err) {
        console.error('[CleanCanvas] Failed to load WASM:', err);
        throw err;
      }
    }

    /**
     * Wire an instantiated module: a module that defines its own memory
     * (what the compiler emits) is read and written through that memory, and
     * every host allocation comes from the module heap.
     */
    attachInstance(instance) {
      this.instance = instance;
      if (instance.exports.memory instanceof WebAssembly.Memory) {
        this.memory = instance.exports.memory;
        this._lastBufferSize = this.memory.buffer.byteLength;
      }
      this.bridge.setWasmInstance(instance, (size) => this._heapAlloc(size));
    }

    /**
     * Allocate `size` bytes on the module heap (HOST_BRIDGE / BOXED_ANY_ABI §6:
     * the module's malloc export, else its `__heap_ptr` bump pointer, kept in
     * sync so module and host allocations never overlap). 8-byte aligned;
     * grows memory when needed.
     */
    _heapAlloc(size) {
      const exports = this.instance ? this.instance.exports : {};
      if (typeof exports.malloc === 'function') {
        const p = exports.malloc(size);
        if (!p) throw new Error('malloc(' + size + ') failed');
        return p;
      }
      const heap = exports.__heap_ptr;
      if (!heap || typeof heap.value !== 'number') {
        throw new Error('module exports neither malloc nor __heap_ptr; the host cannot allocate');
      }
      const ptr = (heap.value + 7) & ~7;
      const end = ptr + Math.max(size, 0);
      const have = this.memory.buffer.byteLength;
      if (end > have) {
        this.memory.grow(Math.ceil((end - have) / WASM_PAGE_SIZE));
      }
      heap.value = end;
      this._heapPtr = end;
      this._checkMemoryGrowth();
      return ptr;
    }

    /**
     * memory_runtime imports (HOST_BRIDGE "Memory Runtime"). The compiler
     * passes (type_id, size) to mem_alloc — the same reading clean-server
     * uses; the module heap is a bump arena, so retain / release / scopes
     * have nothing to free.
     */
    createMemoryRuntimeImports() {
      const self = this;
      return {
        mem_alloc(typeId, size) {
          void typeId;
          return self._heapAlloc(size);
        },
        mem_retain(ptr) { void ptr; },
        mem_release(ptr) { void ptr; },
        mem_scope_push() {},
        mem_scope_pop() {},
      };
    }

    /**
     * Create standard library imports (print, string operations, etc.)
     */
    createStdlibImports() {
      const self = this;

      const stdlib = {
        // ================================================================
        // JSON (stdlib-reference §8) — boxed-Any values per BOXED_ANY_ABI.md
        // ================================================================

        // A value holding `bytes` (box tag 7, decision TYP-02) has no JSON
        // form: the failure result 0, which the compiled code raises.
        _json_encode_v2(boxedPtr) {
          try {
            return self._jsonAllocString(JSON.stringify(self._jsonRead(boxedPtr)));
          } catch (e) {
            if (e && e.bytesHaveNoJson) return 0;
            throw e;
          }
        },

        _json_encode_pretty_v2(boxedPtr) {
          try {
            return self._jsonAllocString(JSON.stringify(self._jsonRead(boxedPtr), null, 2));
          } catch (e) {
            if (e && e.bytesHaveNoJson) return 0;
            throw e;
          }
        },

        // Returns the negative failure code -6..-10 (RUN006..RUN010)
        // clean-server gives (HOST_BRIDGE.md _json_decode_v2;
        // jsonCheckText). The compiler turns it into a raise with that code.
        _json_decode_v2(ptr, len) {
          const checked = jsonCheckText(self.readBytes(ptr, len));
          if (checked.code) return -checked.code;
          return self._jsonWrite(JSON.parse(checked.text));
        },

        // ================================================================
        // CONSOLE / PRINT
        // ================================================================

        print(ptr, len) {
          const str = self.readString(ptr, len);
          console.log(str);
          return 0;
        },

        print_integer(value) {
          console.log(value);
          return 0;
        },

        print_float(value) {
          console.log(value);
          return 0;
        },

        print_boolean(value) {
          console.log(value ? 'true' : 'false');
        },

        // Runtime error handler: LP message; logs and returns 0 (registry).
        error(msgPtr) {
          console.error('[CleanCanvas] ' + self._readLP(msgPtr));
          return 0;
        },

        // input(prompt): LP prompt, LP result ('' when the page cannot prompt).
        input(promptPtr) {
          const promptText = self._readLP(promptPtr);
          const answer = (typeof window !== 'undefined' && typeof window.prompt === 'function')
            ? window.prompt(promptText) : null;
          return self._writeLP(answer == null ? '' : answer);
        },

        printl(ptr, len) {
          const str = self.readString(ptr, len);
          console.log(str);
          return 0;
        },

        console_log(ptr, len) {
          const str = self.readString(ptr, len);
          console.log(str);
          return 0;
        },

        _console_info(ptr, len) {
          const str = self.readString(ptr, len);
          console.info(str);
          return 0;
        },

        console_warn(ptr, len) {
          const str = self.readString(ptr, len);
          console.warn(str);
          return 0;
        },

        console_error(ptr, len) {
          const str = self.readString(ptr, len);
          console.error(str);
          return 0;
        },

        // ================================================================
        // STRING ALLOCATION
        // ================================================================

        _alloc_string(len) {
          return self._heapAlloc(len);
        },

        // LP-pointer convention (HOST_BRIDGE "String Operations").
        string_concat(aPtr, bPtr) {
          return self._writeLP(self._readLP(aPtr) + self._readLP(bPtr));
        },

        'string.concat'(aPtr, bPtr) {
          return self._writeLP(self._readLP(aPtr) + self._readLP(bPtr));
        },

        // -1 / 0 / 1; 0 means equal (codegen tests it with i32.eqz).
        string_compare(aPtr, bPtr) {
          const a = self._readLP(aPtr);
          const b = self._readLP(bPtr);
          return a < b ? -1 : (a > b ? 1 : 0);
        },

        _state_reset_all() {},

        _state_reset_named(namePtr) {
          void namePtr;
        },

        // ================================================================
        // MATH FUNCTIONS
        // ================================================================

        math_sin(x) { return Math.sin(x); },
        math_cos(x) { return Math.cos(x); },
        math_tan(x) { return Math.tan(x); },
        math_asin(x) { return Math.asin(x); },
        math_acos(x) { return Math.acos(x); },
        math_atan(x) { return Math.atan(x); },
        math_atan2(y, x) { return Math.atan2(y, x); },
        math_sinh(x) { return Math.sinh(x); },
        math_cosh(x) { return Math.cosh(x); },
        math_tanh(x) { return Math.tanh(x); },
        math_sqrt(x) { return Math.sqrt(x); },
        math_pow(x, y) { return Math.pow(x, y); },
        math_exp(x) { return Math.exp(x); },
        math_ln(x) { return Math.log(x); },
        math_log10(x) { return Math.log10(x); },
        math_log2(x) { return Math.log2(x); },
        math_abs(x) { return Math.abs(x); },
        math_floor(x) { return Math.floor(x); },
        math_ceil(x) { return Math.ceil(x); },
        math_round(x) { return Math.round(x); },
        math_trunc(x) { return Math.trunc(x); },
        math_sign(x) { return Math.sign(x); },
        math_min(x, y) { return Math.min(x, y); },
        math_max(x, y) { return Math.max(x, y); },
        math_random() { return Math.random(); },

        // Constants
        math_pi() { return Math.PI; },
        math_e() { return Math.E; },

        // ================================================================
        // TIME FUNCTIONS
        // ================================================================

        // Unix seconds as i64 (a BigInt across the JS-WASM boundary).
        _time_now() {
          return BigInt(Math.floor(Date.now() / 1000));
        },

        _time_now_seconds() {
          return Date.now() / 1000;
        },

        _time_performance_now() {
          return performance.now();
        },

        // Calendar bridges (stdlib-reference §12): see cleanTime.
        _time_format(ts, patternPtr, patternLen, localePtr, localeLen, tzPtr, tzLen) {
          return self._writeLP(cleanTime.format(ts, self.readString(patternPtr, patternLen), self.readString(tzPtr, tzLen)));
        },

        _time_relative(ts, localePtr, localeLen) {
          return self._writeLP(cleanTime.relative(ts, Date.now() / 1000, self.readString(localePtr, localeLen)));
        },

        _time_parse(isoPtr, isoLen) {
          return cleanTime.parse(self.readString(isoPtr, isoLen));
        },

        _time_parts(ts, tzPtr, tzLen) {
          return self._writeLP(cleanTime.parts(ts, self.readString(tzPtr, tzLen)));
        },

        _time_add(ts, amount, unitPtr, unitLen) {
          return cleanTime.add(ts, amount, self.readString(unitPtr, unitLen));
        },

        _time_diff(from, to, unitPtr, unitLen) {
          return cleanTime.diff(from, to, self.readString(unitPtr, unitLen));
        },

        // ================================================================
        // LOGGING
        // ================================================================

        _log_info(ptr, len) {
          const str = self.readString(ptr, len);
          console.info('[INFO]', str);
          return 0;
        },

        _log_warn(ptr, len) {
          const str = self.readString(ptr, len);
          console.warn('[WARN]', str);
          return 0;
        },

        _log_error(ptr, len) {
          const str = self.readString(ptr, len);
          console.error('[ERROR]', str);
          return 0;
        },

        _log_debug(ptr, len) {
          const str = self.readString(ptr, len);
          console.debug('[DEBUG]', str);
          return 0;
        },

        // ================================================================
        // TYPE CONVERSION
        // ================================================================

        // Conversions return / take LP strings (registry).
        int_to_string(value) {
          return self._writeLP(String(value));
        },

        // i64 parameters arrive as BigInt.
        int64_to_string(value) {
          return self._writeLP((typeof value === 'bigint' ? value : BigInt(value)).toString());
        },

        float_to_string(value) {
          return self._writeLP(self._formatFloat(value));
        },

        string_to_int(ptr) {
          const v = parseInt(self._readLP(ptr).trim(), 10);
          return Number.isFinite(v) ? Math.trunc(v) : 0;
        },

        string_to_float(ptr) {
          const v = parseFloat(self._readLP(ptr).trim());
          return Number.isFinite(v) ? v : 0.0;
        },

        // ================================================================
        // MEMORY
        // ================================================================

        _memory_copy(dest, src, len) {
          const view = new Uint8Array(self.memory.buffer);
          view.copyWithin(dest, src, src + len);
          return 0;
        },

        _memory_fill(ptr, value, len) {
          const view = new Uint8Array(self.memory.buffer);
          view.fill(value, ptr, ptr + len);
          return 0;
        },

        // ================================================================
        // ASSERTIONS (for debugging)
        // ================================================================

        _assert(condition, msgPtr, msgLen) {
          if (!condition) {
            const msg = self.readString(msgPtr, msgLen);
            console.error('[ASSERT FAILED]', msg);
            throw new Error(`Assertion failed: ${msg}`);
          }
          return 0;
        },

        _panic(msgPtr, msgLen) {
          const msg = self.readString(msgPtr, msgLen);
          console.error('[PANIC]', msg);
          throw new Error(`Panic: ${msg}`);
        },

        // ================================================================
        // STRING STDLIB (registry hosts="all")
        // ================================================================
        // For these functions, registry says "param is length-prefixed
        // pointer" — the WASM passes a single i32 pointing to a [u32 length
        // | UTF-8 bytes] layout. Returns are length-prefixed pointers.

        bool_to_string(value) {
          return self._writeLP(value ? 'true' : 'false');
        },

        print_string(ptr, len) {
          // Registry says "Print raw string without newline" — matches the
          // existing print() behavior since the JS console always appends a
          // newline; no separate handling possible here.
          console.log(self.readString(ptr, len));
          return 0;
        },

        string_index_of(haystackPtr, needlePtr) {
          const haystack = self._readLP(haystackPtr);
          const needle = self._readLP(needlePtr);
          return haystack.indexOf(needle);
        },

        // (str_ptr, str_len, pattern_id) — registry pattern table:
        // 0=email 1=url 2=uuid 3=phone 4=date 5=integer 6=number 7=alphanumeric.
        string_matches(strPtr, strLen, patternId) {
          const pattern = STRING_PATTERNS[patternId];
          if (!pattern) return 0;
          return pattern.test(self.readString(strPtr, strLen)) ? 1 : 0;
        },

        string_repeat(strPtr, strLen, count) {
          // strLen is "raw length (ignored)" per registry — strPtr is LP.
          void strLen;
          const str = self._readLP(strPtr);
          return self._writeLP(str.repeat(Math.max(0, count | 0)));
        },

        string_substring(strPtr, start, end) {
          const str = self._readLP(strPtr);
          const s = Math.max(0, start | 0);
          const e = Math.min(str.length, Math.max(s, end | 0));
          return self._writeLP(str.substring(s, e));
        },

        string_to_bool(strPtr) {
          const v = self._readLP(strPtr).trim().toLowerCase();
          return (v === 'true' || v === '1' || v === 'yes') ? 1 : 0;
        },

        string_to_lower(strPtr) {
          return self._writeLP(self._readLP(strPtr).toLowerCase());
        },

        string_to_upper(strPtr) {
          return self._writeLP(self._readLP(strPtr).toUpperCase());
        },

        string_trim(strPtr) {
          return self._writeLP(self._readLP(strPtr).trim());
        },

        string_trim_end(strPtr) {
          return self._writeLP(self._readLP(strPtr).trimEnd());
        },

        string_trim_start(strPtr) {
          return self._writeLP(self._readLP(strPtr).trimStart());
        },

        _parse_int(ptr, len) {
          const v = parseInt(self.readString(ptr, len), 10);
          return Number.isFinite(v) ? v : 0;
        },

        _parse_float(ptr, len) {
          const v = parseFloat(self.readString(ptr, len));
          return Number.isFinite(v) ? v : 0;
        },

        math_exp2(x) {
          return Math.pow(2, x);
        },

        // ================================================================
        // CRYPTO (sync JS — registry hosts="all")
        // ================================================================
        // Browser-side SHA/HMAC use synchronous JS implementations rather
        // than crypto.subtle (which is Promise-based and can't be wrapped
        // in a sync WASM bridge call). For bytes-of-randomness functions
        // we use crypto.getRandomValues which is synchronous and built-in.
        //
        // bcrypt-based password hashing isn't natively sync-available in
        // the browser — we fall back to a PBKDF2-via-getRandomValues
        // marker scheme (hash="pbkdf2:<salt>:<digest>"). Verification
        // works against any hash produced by the same scheme. This isn't
        // bcrypt-compatible — callers should hash passwords server-side
        // for cross-host compatibility.

        _crypto_hash_sha256(ptr, len) {
          return self._writeLP(self._sha256Hex(self.readString(ptr, len)));
        },

        // SHA-256 of a `bytes` value (decision TYP-02): one pointer to
        // [4-byte LE length][bytes], read verbatim. Returns a length-prefixed
        // lowercase hex string (64 chars). Companion to _crypto_hash_sha256
        // for binary inputs that must not go through UTF-8 decode/re-encode.
        // Registry entry: function-registry.toml §_crypto_sha256_bytes.
        _crypto_sha256_bytes(data) {
          const bytes = self._readLPBytes(data);
          return self._writeLP(self._sha256Hex(bytes));
        },

        _crypto_hash_sha512(ptr, len) {
          return self._writeLP(self._sha512Hex(self.readString(ptr, len)));
        },

        _crypto_hmac(dataPtr, dataLen, keyPtr, keyLen, algPtr, algLen) {
          const data = self.readString(dataPtr, dataLen);
          const key = self.readString(keyPtr, keyLen);
          const alg = self.readString(algPtr, algLen).toLowerCase();
          const hex = alg === 'sha512'
            ? self._hmacHex(key, data, 'sha512')
            : self._hmacHex(key, data, 'sha256');
          return self._writeLP(hex);
        },

        _crypto_random_bytes(count) {
          const n = Math.max(0, count | 0);
          const bytes = new Uint8Array(n);
          if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
            crypto.getRandomValues(bytes);
          } else {
            for (let i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256);
          }
          // base64-encode (browser-safe binary -> base64)
          let bin = '';
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          const b64 = typeof btoa !== 'undefined' ? btoa(bin) : Buffer.from(bytes).toString('base64');
          return self._writeLP(b64);
        },

        _crypto_random_hex(count) {
          const n = Math.max(0, count | 0);
          const bytes = new Uint8Array(n);
          if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
            crypto.getRandomValues(bytes);
          } else {
            for (let i = 0; i < n; i++) bytes[i] = Math.floor(Math.random() * 256);
          }
          let hex = '';
          for (let i = 0; i < bytes.length; i++) hex += bytes[i].toString(16).padStart(2, '0');
          return self._writeLP(hex);
        },

        _crypto_hash_password(ptr, len) {
          const pw = self.readString(ptr, len);
          // Cross-host bcrypt is not available sync in the browser. We use
          // a PBKDF2-style sync construction (SHA-256 over salt|password,
          // iterated) so produced hashes can at least be self-consistent
          // across browser sessions. Callers needing bcrypt compatibility
          // must hash server-side.
          const salt = self._cryptoRandomHex(16);
          const digest = self._pbkdf2Hex(pw, salt, 10000);
          return self._writeLP(`pbkdf2:${salt}:${digest}`);
        },

        _crypto_verify_password(pwPtr, pwLen, hashPtr, hashLen) {
          const pw = self.readString(pwPtr, pwLen);
          const hash = self.readString(hashPtr, hashLen);
          const parts = hash.split(':');
          if (parts.length !== 3 || parts[0] !== 'pbkdf2') return 0;
          const digest = self._pbkdf2Hex(pw, parts[1], 10000);
          return digest === parts[2] ? 1 : 0;
        },

        // ================================================================
        // HTTP CLIENT (registry hosts="all")
        // ================================================================
        // The "currently no-op" functions are documented as such in the
        // registry. decode_url is a pure string op.
        // get_response_body returns the last fetch() body if one is
        // available (we don't currently model fetch state in the browser
        // bridge — returns 0 for "no response").

        http_decode_url(ptr, len) {
          try {
            return self._writeLP(decodeURIComponent(self.readString(ptr, len)));
          } catch {
            return self._writeLP('');
          }
        },

        http_enable_cookies() { return 0; },
        http_set_max_redirects() { return 0; },
        http_set_timeout() { return 0; },
        http_get_response_body() {
          // No response state is tracked in this host. Return 0 ("no
          // response available") per the registry contract.
          return 0;
        },

        // ================================================================
        // BUILD STATE (in-memory keystore; persists for the session only)
        // ================================================================

        _build_state_get(keyPtr, keyLen) {
          const k = self.readString(keyPtr, keyLen);
          if (!self.buildState) self.buildState = new Map();
          return self._writeLP(self.buildState.get(k) || '');
        },

        _build_state_set(keyPtr, keyLen, valPtr, valLen) {
          const k = self.readString(keyPtr, keyLen);
          const v = self.readString(valPtr, valLen);
          if (!self.buildState) self.buildState = new Map();
          self.buildState.set(k, v);
          return 0;
        },

        // ================================================================
        // BACKGROUND / LATER TASKS (HOST_BRIDGE.md §Async)
        // ================================================================
        // A task is the compiler-generated function (env) -> i32 at `slot`
        // of __indirect_function_table plus its environment block. Fired
        // tasks run in order in a macrotask after the export that started
        // them returns; awaiting one runs it now (it runs its call once).

        _async_fire_slot(slot, env) {
          self._queueAsyncTask(slot, env);
        },

        _async_await_slot(slot, env) {
          return self._asyncTask(slot)(env);
        },

        // A background / later task whose call failed with no onError
        // (HOST_BRIDGE.md § Async): never silent.
        _async_task_failed(namePtr, nameLen, messagePtr, messageLen) {
          console.error("[ERROR] background task '" + self.readString(namePtr, nameLen) +
            "' failed: " + self.readString(messagePtr, messageLen));
        },

        // ================================================================
        // TEST INFRASTRUCTURE
        // ================================================================
        // Browser hosts don't run in-process HTTP route dispatch (that's a
        // server-side concept). These are honest stubs returning empty
        // results; tests that depend on them should run on a server host.

        _test_http_request() {
          console.warn('[frame.canvas/loader] _test_http_request is not available in browser host');
          return 0;
        },

        _test_response_body() { return self._writeLP(''); },
        _test_response_status() { return 0; },
      };
      // Integer text is exact over the whole i64 range: these two take their
      // i64 argument as a BigInt (createI64Boundary).
      stdlib.int_to_string.cleanI64Raw = true;
      stdlib.int64_to_string.cleanI64Raw = true;
      return stdlib;
    }

    /**
     * Read string from WASM memory
     */
    // The task function at `slot` of the module's __indirect_function_table.
    _asyncTask(slot) {
      const table = this.instance && this.instance.exports.__indirect_function_table;
      const task = table ? table.get(slot) : null;
      if (typeof task !== 'function') {
        throw new Error(`[frame.canvas/loader] async task slot ${slot} holds no function`);
      }
      return task;
    }

    _queueAsyncTask(slot, env) {
      this._asyncTasks.push([slot, env]);
      if (this._asyncTasksScheduled) return;
      this._asyncTasksScheduled = true;
      setTimeout(() => this._runAsyncTasks(), 0);
    }

    // Run the queued tasks in order, including the ones they queue. A task
    // that fails is logged; it does not reach the code that started it.
    _runAsyncTasks() {
      this._asyncTasksScheduled = false;
      while (this._asyncTasks.length > 0) {
        const [slot, env] = this._asyncTasks.shift();
        try {
          this._asyncTask(slot)(env);
        } catch (err) {
          console.error('[frame.canvas/loader] background task failed:', err);
        }
      }
    }

    readString(ptr, len) {
      if (!this.memory) return '';
      this._checkMemoryGrowth();
      const bytes = new Uint8Array(this.memory.buffer, ptr, len);
      return new TextDecoder().decode(bytes);
    }

    // A copy of the bytes at ptr..ptr+len.
    readBytes(ptr, len) {
      if (!this.memory) return new Uint8Array(0);
      this._checkMemoryGrowth();
      return new Uint8Array(this.memory.buffer, ptr, len).slice();
    }

    /**
     * Write string to WASM memory
     */
    writeString(str, ptr) {
      if (!this.memory) return 0;
      this._checkMemoryGrowth();
      const bytes = new TextEncoder().encode(str);
      const view = new Uint8Array(this.memory.buffer, ptr, bytes.length);
      view.set(bytes);
      return bytes.length;
    }

    // ======================================================================
    // LENGTH-PREFIXED STRING HELPERS
    // ======================================================================
    // The new-convention string stdlib functions read inputs as a single
    // pointer to [u32 length | bytes] and return the same layout. These
    // helpers handle both directions.

    _readLP(ptr) {
      if (!this.memory) return '';
      this._checkMemoryGrowth();
      const dv = new DataView(this.memory.buffer);
      const len = dv.getUint32(ptr, true);
      const bytes = new Uint8Array(this.memory.buffer, ptr + 4, len);
      return new TextDecoder().decode(bytes);
    }

    // Raw-bytes variant of _readLP. Returns a copy of the payload of a
    // `bytes` value (decision TYP-02) without any UTF-8 decoding. Required by binary-input
    // bridges (e.g. _crypto_sha256_bytes) whose consumers must see the exact
    // wire bytes.
    _readLPBytes(ptr) {
      if (!this.memory) return new Uint8Array(0);
      this._checkMemoryGrowth();
      const dv = new DataView(this.memory.buffer);
      const len = dv.getUint32(ptr, true);
      // Copy out of the WASM buffer — the caller may hold this after
      // subsequent allocations that could grow / relocate memory.
      return new Uint8Array(this.memory.buffer, ptr + 4, len).slice();
    }

    // Length-prefixed string on the module heap; returns its pointer.
    _writeLP(str) {
      const bytes = new TextEncoder().encode(str || '');
      const ptr = this._heapAlloc(4 + bytes.length);
      new DataView(this.memory.buffer).setUint32(ptr, bytes.length, true);
      new Uint8Array(this.memory.buffer, ptr + 4, bytes.length).set(bytes);
      return ptr;
    }

    // Same text as clean-server's float_to_string (Rust f64 Display):
    // 3 -> "3", 0.5 -> "0.5", infinities -> "inf" / "-inf".
    _formatFloat(value) {
      if (value === Infinity) return 'inf';
      if (value === -Infinity) return '-inf';
      return String(value);
    }

    // ======================================================================
    // BOXED-ANY JSON VALUES (BOXED_ANY_ABI.md §1-§3)
    // ======================================================================
    // A box is 12 bytes: [tag:i32][payload:8 bytes]. Arrays and objects
    // point at JSON-tree fragments: [count][elem_ptr x count] and
    // [count][(key_ptr, val_ptr) x count]. Everything the JSON bridges hand
    // back is allocated with the module's exported malloc (§6), so it lives
    // on the module's heap. Each access re-reads memory.buffer because malloc
    // can grow memory.

    _jsonView() {
      this._checkMemoryGrowth();
      return new DataView(this.memory.buffer);
    }

    _jsonMalloc(size) {
      return this._heapAlloc(size);
    }

    _jsonAllocString(str) {
      return this._writeLP(str);
    }

    // Throws on an invalid tag — no silent "null" fallback (D5).
    _jsonRead(ptr) {
      const tag = this._jsonView().getInt32(ptr, true);
      switch (tag) {
        case 0:
          return null;
        case 1: // i64 across offsets 4..12
          return Number(this._jsonView().getBigInt64(ptr + 4, true));
        case 2:
          return this._jsonView().getInt32(ptr + 4, true) !== 0;
        case 3:
          return this._jsonView().getFloat64(ptr + 4, true);
        case 4:
          return this._readLP(this._jsonView().getInt32(ptr + 4, true));
        case 5: {
          const arr = this._jsonView().getInt32(ptr + 4, true);
          const count = this._jsonView().getInt32(arr, true);
          const out = [];
          for (let i = 0; i < count; i++) {
            out.push(this._jsonRead(this._jsonView().getInt32(arr + 4 + i * 4, true)));
          }
          return out;
        }
        case 6: {
          const obj = this._jsonView().getInt32(ptr + 4, true);
          const count = this._jsonView().getInt32(obj, true);
          const out = {};
          for (let i = 0; i < count; i++) {
            const entry = obj + 4 + i * 8;
            const key = this._readLP(this._jsonView().getInt32(entry, true));
            out[key] = this._jsonRead(this._jsonView().getInt32(entry + 4, true));
          }
          return out;
        }
        case 7: {
          const e = new Error('a bytes value has no JSON form');
          e.bytesHaveNoJson = true;
          throw e;
        }
        default:
          throw new Error('invalid boxed-Any tag ' + tag + ' at ptr ' + ptr);
      }
    }

    // Writes a JSON value as a boxed-Any tree; returns the box pointer.
    _jsonWrite(value) {
      let tag = 0;
      let word = 0;
      let integer = null;
      let float = null;
      if (value === null) {
        tag = 0;
      } else if (typeof value === 'boolean') {
        tag = 2;
        word = value ? 1 : 0;
      } else if (typeof value === 'number') {
        // Safe-range integers are tag 1 (i64), everything else tag 3 (§5.2).
        if (Number.isInteger(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER) {
          tag = 1;
          integer = BigInt(value);
        } else {
          tag = 3;
          float = value;
        }
      } else if (typeof value === 'string') {
        tag = 4;
        word = this._jsonAllocString(value);
      } else if (Array.isArray(value)) {
        const elems = value.map((v) => this._jsonWrite(v));
        const arr = this._jsonMalloc(4 + elems.length * 4);
        this._jsonView().setInt32(arr, elems.length, true);
        elems.forEach((e, i) => this._jsonView().setInt32(arr + 4 + i * 4, e, true));
        tag = 5;
        word = arr;
      } else {
        // Object.entries keeps insertion order for string keys (D3).
        const entries = Object.entries(value).map(([k, v]) => [this._jsonAllocString(k), this._jsonWrite(v)]);
        const obj = this._jsonMalloc(4 + entries.length * 8);
        this._jsonView().setInt32(obj, entries.length, true);
        entries.forEach(([k, v], i) => {
          this._jsonView().setInt32(obj + 4 + i * 8, k, true);
          this._jsonView().setInt32(obj + 8 + i * 8, v, true);
        });
        tag = 6;
        word = obj;
      }
      const ptr = this._jsonMalloc(12);
      const dv = this._jsonView();
      dv.setInt32(ptr, tag, true);
      if (integer !== null) {
        dv.setBigInt64(ptr + 4, integer, true);
      } else if (float !== null) {
        dv.setFloat64(ptr + 4, float, true);
      } else {
        dv.setInt32(ptr + 4, word, true);
        dv.setInt32(ptr + 8, 0, true);
      }
      return ptr;
    }

    // ======================================================================
    // SYNCHRONOUS SHA-256 (FIPS-180-4, ~80 lines)
    // ======================================================================

    _sha256Hex(input) {
      const K = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
      ];
      // Accept string (UTF-8 encode) or Uint8Array (use as-is). The bytes
      // variant is what _crypto_sha256_bytes needs — the caller reads raw
      // bytes from a length-prefixed buffer and the hash must operate on
      // those bytes without UTF-8 round-tripping.
      const enc = (input instanceof Uint8Array) ? input : new TextEncoder().encode(input);
      const bitLen = enc.length * 8;
      // pad: 0x80, zeros, 64-bit big-endian length
      const padLen = (Math.floor((enc.length + 9 + 63) / 64) * 64) - enc.length;
      const msg = new Uint8Array(enc.length + padLen);
      msg.set(enc, 0);
      msg[enc.length] = 0x80;
      const dv = new DataView(msg.buffer);
      // length in bits as 64-bit big-endian (JS numbers can't hold 64-bit; we
      // split into hi/lo using 32-bit halves — Clean inputs in practice fit)
      dv.setUint32(msg.length - 8, Math.floor(bitLen / 0x100000000), false);
      dv.setUint32(msg.length - 4, bitLen >>> 0, false);

      let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
      let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;

      const w = new Uint32Array(64);
      const rotr = (x, n) => ((x >>> n) | (x << (32 - n))) >>> 0;

      for (let i = 0; i < msg.length; i += 64) {
        for (let t = 0; t < 16; t++) w[t] = dv.getUint32(i + t * 4, false);
        for (let t = 16; t < 64; t++) {
          const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
          const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
          w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, hh = h7;
        for (let t = 0; t < 64; t++) {
          const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
          const ch = (e & f) ^ (~e & g);
          const t1 = (hh + S1 + ch + K[t] + w[t]) >>> 0;
          const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
          const maj = (a & b) ^ (a & c) ^ (b & c);
          const t2 = (S0 + maj) >>> 0;
          hh = g; g = f; f = e; e = (d + t1) >>> 0;
          d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + hh) >>> 0;
      }
      const toHex = (n) => n.toString(16).padStart(8, '0');
      return toHex(h0) + toHex(h1) + toHex(h2) + toHex(h3) + toHex(h4) + toHex(h5) + toHex(h6) + toHex(h7);
    }

    _sha256Bytes(input) {
      const hex = this._sha256Hex(input);
      const out = new Uint8Array(32);
      for (let i = 0; i < 32; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
      return out;
    }

    // ======================================================================
    // SYNCHRONOUS SHA-512 — same algorithm with 64-bit words, expressed as
    // hi/lo 32-bit pairs since JS numbers are 53-bit safe-int.
    // ======================================================================

    _sha512Hex(input) {
      // Use BigInt for clarity; sha512 isn't called in hot paths in the
      // typical browser-side Clean app.
      const K = [
        0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
        0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
        0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
        0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
        0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
        0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
        0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
        0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
        0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
        0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
        0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
        0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
        0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
        0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
        0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
        0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
        0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
        0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
        0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
        0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
      ];
      const enc = new TextEncoder().encode(input);
      const bitLen = BigInt(enc.length) * 8n;
      const padLen = (Math.floor((enc.length + 17 + 127) / 128) * 128) - enc.length;
      const msg = new Uint8Array(enc.length + padLen);
      msg.set(enc, 0);
      msg[enc.length] = 0x80;
      // 128-bit length big-endian — upper 64 bits are zero for any realistic input
      const dv = new DataView(msg.buffer);
      dv.setBigUint64(msg.length - 8, bitLen, false);

      const MASK64 = 0xffffffffffffffffn;
      let h = [
        0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
        0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
      ];
      const rotr = (x, n) => ((x >> n) | ((x << (64n - n)) & MASK64)) & MASK64;

      const w = new Array(80);
      for (let i = 0; i < msg.length; i += 128) {
        for (let t = 0; t < 16; t++) {
          w[t] = dv.getBigUint64(i + t * 8, false);
        }
        for (let t = 16; t < 80; t++) {
          const s0 = rotr(w[t - 15], 1n) ^ rotr(w[t - 15], 8n) ^ (w[t - 15] >> 7n);
          const s1 = rotr(w[t - 2], 19n) ^ rotr(w[t - 2], 61n) ^ (w[t - 2] >> 6n);
          w[t] = (w[t - 16] + s0 + w[t - 7] + s1) & MASK64;
        }
        let [a, b, c, d, e, f, g, hh] = h;
        for (let t = 0; t < 80; t++) {
          const S1 = rotr(e, 14n) ^ rotr(e, 18n) ^ rotr(e, 41n);
          const ch = (e & f) ^ ((~e) & MASK64 & g);
          const t1 = (hh + S1 + ch + K[t] + w[t]) & MASK64;
          const S0 = rotr(a, 28n) ^ rotr(a, 34n) ^ rotr(a, 39n);
          const maj = (a & b) ^ (a & c) ^ (b & c);
          const t2 = (S0 + maj) & MASK64;
          hh = g; g = f; f = e; e = (d + t1) & MASK64;
          d = c; c = b; b = a; a = (t1 + t2) & MASK64;
        }
        h = [
          (h[0] + a) & MASK64, (h[1] + b) & MASK64, (h[2] + c) & MASK64, (h[3] + d) & MASK64,
          (h[4] + e) & MASK64, (h[5] + f) & MASK64, (h[6] + g) & MASK64, (h[7] + hh) & MASK64,
        ];
      }
      return h.map(x => x.toString(16).padStart(16, '0')).join('');
    }

    _sha512Bytes(input) {
      const hex = this._sha512Hex(input);
      const out = new Uint8Array(64);
      for (let i = 0; i < 64; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
      return out;
    }

    // ======================================================================
    // HMAC (sha256 or sha512)
    // ======================================================================

    _hmacHex(key, data, alg) {
      const blockSize = alg === 'sha512' ? 128 : 64;
      const hash = alg === 'sha512' ? (s) => this._sha512Bytes(s) : (s) => this._sha256Bytes(s);
      const hashHex = alg === 'sha512' ? (s) => this._sha512Hex(s) : (s) => this._sha256Hex(s);

      let keyBytes = new TextEncoder().encode(key);
      if (keyBytes.length > blockSize) keyBytes = hash(key);
      if (keyBytes.length < blockSize) {
        const padded = new Uint8Array(blockSize);
        padded.set(keyBytes);
        keyBytes = padded;
      }
      const oKey = new Uint8Array(blockSize);
      const iKey = new Uint8Array(blockSize);
      for (let i = 0; i < blockSize; i++) {
        oKey[i] = keyBytes[i] ^ 0x5c;
        iKey[i] = keyBytes[i] ^ 0x36;
      }
      const dataBytes = new TextEncoder().encode(data);
      const inner = new Uint8Array(iKey.length + dataBytes.length);
      inner.set(iKey, 0); inner.set(dataBytes, iKey.length);
      const innerHash = hash(new TextDecoder().decode(inner));
      const outer = new Uint8Array(oKey.length + innerHash.length);
      outer.set(oKey, 0); outer.set(innerHash, oKey.length);
      return hashHex(new TextDecoder().decode(outer));
    }

    _cryptoRandomHex(byteCount) {
      const n = Math.max(0, byteCount | 0);
      const b = new Uint8Array(n);
      if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(b);
      else for (let i = 0; i < n; i++) b[i] = Math.floor(Math.random() * 256);
      let hex = '';
      for (let i = 0; i < n; i++) hex += b[i].toString(16).padStart(2, '0');
      return hex;
    }

    _pbkdf2Hex(pw, salt, iter) {
      // Minimal sync PBKDF2 over SHA-256, single-block output (32 bytes).
      // Good-enough deterministic password digest for browser fallback when
      // bcrypt isn't available. Not exposed as a general-purpose API.
      let prev = this._sha256Hex(salt + pw);
      let acc = prev;
      for (let i = 1; i < iter; i++) {
        prev = this._sha256Hex(prev);
        // XOR the hex strings as bytes
        const a = acc, b = prev;
        let out = '';
        for (let j = 0; j < a.length; j += 2) {
          const x = parseInt(a.substr(j, 2), 16) ^ parseInt(b.substr(j, 2), 16);
          out += x.toString(16).padStart(2, '0');
        }
        acc = out;
      }
      return acc;
    }

    /**
     * Clean up resources
     */
    destroy() {
      this.bridge.destroy();
      this.instance = null;
      this.memory = null;
    }
  }

  // ============================================================================
  // SCENE MANAGER
  // ============================================================================
  // A canvas app is a stack of scenes (CVS-S001, CVS-S002). Each scene file
  // compiles to its own module, and scene "Name" is the module Name.wasm next
  // to the first scene's module (scene.change "levels/Two" -> levels/Two.wasm).
  // A fresh module per scene is what makes scene.change start the next scene
  // with its declared state (CVS-S001, CVS-S012), while scene.push keeps the
  // covered scene, state and all, running underneath (CVS-S007).
  //
  // The manager runs one frame loop for the whole stack: every scene runs its
  // frame, only the top scene receives input, and the recorded frames are
  // composited bottom to top on each page canvas — through the changeTo
  // transition while one runs. Scene requests made by a frame or a handler
  // run after it returns.

  // The scene transitions (scenes.md §23); `none` changes at once.
  const TRANSITIONS = new Set(['none', 'fadeOut', 'slideLeft', 'slideRight', 'slideUp', 'slideDown']);

  function sceneNameOf(url) {
    const path = new URL(url).pathname;
    const file = path.slice(path.lastIndexOf('/') + 1);
    return decodeURIComponent(file.replace(/\.wasm$/i, ''));
  }

  class CleanCanvasScenes {
    /**
     * @param {Object} options - Load options for every scene module, plus
     *   `fetchBytes(url) -> Promise<ArrayBuffer>` to replace fetch()
     */
    constructor(options = {}) {
      this.options = options;
      this.stack = [];            // CleanCanvasLoader per scene, bottom -> top
      this.params = new Map();    // scene.set values for the next scene's init:
      this.modules = new Map();   // url -> Promise<ArrayBuffer>
      this.baseUrl = null;
      this.transition = null;     // { from, kind, duration, start } while one runs
      this.queue = Promise.resolve();
      this.running = new Set();   // bridges whose frame loop was requested
      this.rafId = 0;
      this.hidden = false;
      this.paused = false;
      this.lastError = null;
      this._loop = this._loop.bind(this);
      this.fetchBytes = options.fetchBytes || (async (url) => {
        const response = await fetch(url);
        if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.status}`);
        return response.arrayBuffer();
      });
      // CVS-S009: a hidden tab pauses the top scene, showing it resumes it.
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('visibilitychange', () => this.setHidden(!!document.hidden));
      }
    }

    get top() {
      return this.stack.length ? this.stack[this.stack.length - 1] : null;
    }

    /** URL of the module of scene `name`. */
    sceneUrl(name) {
      return sameOriginModuleUrl(`${name}.wasm`, this.baseUrl);
    }

    /**
     * Load and instantiate the first scene from `url`.
     * @returns {Promise<CleanCanvasApp>}
     */
    async open(url) {
      const href = typeof location !== 'undefined' && location.href ? sameOriginModuleUrl(url, location.href) : url;
      this.baseUrl = href;
      const loader = await this._instantiate(sceneNameOf(href), href);
      this._push(loader);
      return new CleanCanvasApp(loader);
    }

    async _instantiate(name, url) {
      if (!this.modules.has(url)) this.modules.set(url, this.fetchBytes(url));
      const bytes = await this.modules.get(url);
      const loader = new CleanCanvasLoader();
      loader.bridge.manager = this;
      loader.bridge.composited = true;
      loader.bridge.sceneName = name;
      loader.scenes = this;
      await loader.instantiate(bytes.slice ? bytes.slice(0) : bytes, this.options);
      return loader;
    }

    // Put `loader` on top of the stack; it alone receives input.
    _push(loader) {
      for (const below of this.stack) below.bridge.inputActive = false;
      loader.bridge.inputActive = true;
      this.stack.push(loader);
    }

    // Run the scene's start: (canvas, registrations, state, init:). The
    // scene.set values were for this init: — they are dropped after it.
    _start(loader) {
      try {
        new CleanCanvasApp(loader).start();
      } finally {
        this.params.clear();
      }
    }

    // Take `loader` out of the frame loop and release its canvases' input.
    _stop(loader) {
      this.running.delete(loader.bridge);
      loader.bridge.inputActive = false;
      loader.destroy();
    }

    /** Called by a bridge: scene.change / changeTo / push / pop. */
    request(bridge, req) {
      if (!this.stack.some((l) => l.bridge === bridge)) return -1;
      if (req.op === 'pop' && this.stack.length <= 1) {
        // CVS-X009: the stack keeps its last scene.
        console.error('[CleanCanvas] scene.pop: no scene was pushed — the stack keeps its last scene (CVS-X009)');
        return -1;
      }
      if (req.op !== 'pop' && !req.name) return -1;
      this.queue = this.queue
        .then(() => this._run(req))
        .catch((err) => {
          this.lastError = err;
          console.error(`[CleanCanvas] scene.${req.op}${req.name ? ` "${req.name}"` : ''} failed:`, err);
        });
      return 0;
    }

    /** Resolves once every scene request made so far has run. */
    settled() {
      return this.queue;
    }

    async _run(req) {
      if (req.op === 'change') return this._change(req);
      if (req.op === 'push') return this._pushScene(req.name);
      if (req.op === 'pop') return this._pop();
      return undefined;
    }

    // scene.change / changeTo: every scene of the stack exits (CVS-S001,
    // CVS-S002, CVS-S008) and the named scene starts as the only one. What
    // was on screen stays there until it is ready, then the transition runs.
    async _change(req) {
      const from = this._snapshot();
      const leaving = this.stack.slice().reverse();
      this.stack = [];
      for (const loader of leaving) {
        loader.bridge._fireLifecycle('exit');
        this._stop(loader);
      }
      this.transition = { from, kind: 'hold', duration: 0, start: 0 };
      this._ensureLoop();
      const url = this.sceneUrl(req.name);
      let loader;
      try {
        loader = await this._instantiate(req.name, url);
      } catch (err) {
        this.transition = null;
        throw err;
      }
      this._push(loader);
      const kind = TRANSITIONS.has(req.transition) ? req.transition : 'none';
      if (!TRANSITIONS.has(req.transition)) {
        console.error(`[CleanCanvas] scene.changeTo: unknown transition "${req.transition}" — expected ${[...TRANSITIONS].join(', ')}`);
      }
      this.transition = kind === 'none' || !(req.duration > 0)
        ? null
        : { from, kind, duration: req.duration, start: null };
      this._start(loader);
    }

    // scene.push: the named scene starts on top; the covered scene keeps
    // running underneath without input and gets onPause (CVS-S007).
    async _pushScene(name) {
      const loader = await this._instantiate(name, this.sceneUrl(name));
      const covered = this.top;
      if (covered) covered.bridge._fireLifecycle('pause');
      this._push(loader);
      this._start(loader);
    }

    // scene.pop: the top scene exits (CVS-S008); the one below gets input
    // back and onResume.
    _pop() {
      if (this.stack.length <= 1) {
        console.error('[CleanCanvas] scene.pop: no scene was pushed — the stack keeps its last scene (CVS-X009)');
        return;
      }
      const leaving = this.stack.pop();
      leaving.bridge._fireLifecycle('exit');
      this._stop(leaving);
      const uncovered = this.top;
      uncovered.bridge.inputActive = true;
      uncovered.bridge._fireLifecycle('resume');
      this._ensureLoop();
    }

    /** Called by a bridge from _canvas_init. */
    canvasCreated(bridge, canvasId) {
      void bridge;
      void canvasId;
    }

    /** Called by a bridge from _canvas_request_frame. */
    requestFrames(bridge, canvasId) {
      if (!bridge.frameCanvases) bridge.frameCanvases = new Set();
      bridge.frameCanvases.add(canvasId);
      this.running.add(bridge);
      this._ensureLoop();
    }

    cancelFrames(bridge) {
      this.running.delete(bridge);
    }

    /** Stop or restart the frame loop for a hidden / shown tab (CVS-S009). */
    setHidden(hidden) {
      if (hidden === this.hidden) return;
      this.hidden = hidden;
      const top = this.top;
      if (top) top.bridge._fireLifecycle(hidden ? 'pause' : 'resume');
      if (hidden) this._cancelLoop();
      else this._ensureLoop();
    }

    pause() {
      this.paused = true;
      this._cancelLoop();
    }

    resume() {
      this.paused = false;
      this._ensureLoop();
    }

    _ensureLoop() {
      if (this.rafId || this.hidden || this.paused) return;
      if (this.running.size === 0 && !this.transition) return;
      this.rafId = requestAnimationFrame(this._loop) || -1;
    }

    _cancelLoop() {
      if (this.rafId > 0) cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }

    _loop(timestamp) {
      this.rafId = 0;
      if (this.hidden || this.paused) return;
      this.frame(timestamp);
      this._ensureLoop();
    }

    /** One frame of the stack at `timestamp` (ms). */
    frame(timestamp) {
      let drew = false;
      for (const loader of this.stack.slice()) {
        const bridge = loader.bridge;
        if (!this.running.has(bridge) || !bridge.frameCanvases) continue;
        for (const id of bridge.frameCanvases) {
          if (bridge._tick(id, timestamp)) drew = true;
        }
      }
      if (drew || this.transition) this.composite(timestamp);
    }

    // Recorded frames per page canvas: [{ bridge, entry, frame }] bottom to top.
    _snapshot() {
      const byElement = new Map();
      for (const loader of this.stack) {
        const bridge = loader.bridge;
        for (const [, entry] of bridge.canvases) {
          if (!byElement.has(entry.element)) byElement.set(entry.element, []);
          byElement.get(entry.element).push({ bridge, entry, frame: entry.lastFrame });
        }
      }
      return byElement;
    }

    /** Draw the stack's latest frames (and the running transition). */
    composite(timestamp) {
      const current = this._snapshot();
      const tr = this.transition;
      const elements = new Set(current.keys());
      if (tr) for (const el of tr.from.keys()) elements.add(el);
      const draw = (list, ctx, matrix, alpha) => {
        for (const item of list || []) item.bridge._replayFrame(item.entry, item.frame, ctx, matrix, alpha);
      };
      let done = true;
      for (const element of elements) {
        const to = current.get(element) || [];
        const from = tr ? tr.from.get(element) || [] : [];
        const any = to[0] || from[0];
        const ctx = any.entry.real;
        const w = any.entry.width;
        const h = any.entry.height;
        if (!tr || (from.length === 0 && tr.kind !== 'hold')) {
          draw(to, ctx, [1, 0, 0, 1, 0, 0], 1);
          continue;
        }
        if (tr.kind === 'hold') {
          draw(from, ctx, [1, 0, 0, 1, 0, 0], 1);
          done = false;
          continue;
        }
        if (tr.start === null) tr.start = timestamp;
        const t = Math.max(0, Math.min(1, (timestamp - tr.start) / (tr.duration * 1000)));
        if (t >= 1) {
          draw(to, ctx, [1, 0, 0, 1, 0, 0], 1);
          continue;
        }
        done = false;
        ctx.save();
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, w, h);
        ctx.restore();
        const I = [1, 0, 0, 1, 0, 0];
        const shift = (x, y) => [1, 0, 0, 1, x, y];
        switch (tr.kind) {
          case 'fadeOut': {
            // The old scene fades to black, then the new one fades in.
            const dark = t < 0.5 ? t * 2 : (1 - t) * 2;
            draw(t < 0.5 ? from : to, ctx, I, 1);
            ctx.save();
            ctx.setTransform(1, 0, 0, 1, 0, 0);
            ctx.globalAlpha = Math.max(0, Math.min(1, dark));
            ctx.fillStyle = 'black';
            ctx.fillRect(0, 0, w, h);
            ctx.restore();
            break;
          }
          case 'slideLeft':
            draw(from, ctx, shift(-w * t, 0), 1);
            draw(to, ctx, shift(w * (1 - t), 0), 1);
            break;
          case 'slideRight':
            draw(from, ctx, shift(w * t, 0), 1);
            draw(to, ctx, shift(-w * (1 - t), 0), 1);
            break;
          case 'slideUp':
            draw(from, ctx, shift(0, -h * t), 1);
            draw(to, ctx, shift(0, h * (1 - t)), 1);
            break;
          case 'slideDown':
            draw(from, ctx, shift(0, h * t), 1);
            draw(to, ctx, shift(0, -h * (1 - t)), 1);
            break;
          default:
            draw(to, ctx, I, 1);
        }
      }
      if (tr && done) this.transition = null;
    }
  }

  /**
   * Clean Canvas Application instance
   */
  class CleanCanvasApp {
    constructor(loader) {
      this.loader = loader;
      this.instance = loader.instance;
      this.exports = loader.instance.exports;
      this.paused = false;
    }

    /**
     * Call the start() function
     */
    start() {
      if (this.exports.start) {
        console.log('[CleanCanvas] Calling start()...');
        this.exports.start();
      } else if (this.exports._start) {
        console.log('[CleanCanvas] Calling _start()...');
        this.exports._start();
      } else if (this.exports.main) {
        console.log('[CleanCanvas] Calling main()...');
        this.exports.main();
      } else {
        console.warn('[CleanCanvas] No start(), _start(), or main() function found');
      }
      return this;
    }

    /**
     * Pause the animation loop
     */
    pause() {
      if (!this.paused) {
        this.paused = true;
        if (this.loader.scenes) {
          this.loader.scenes.pause();
        } else {
          const bridge = this.loader.bridge;
          for (const [, rafId] of bridge.animationFrames) {
            if (rafId) cancelAnimationFrame(rafId);
          }
          bridge.animationFrames.clear();
        }
        console.log('[CleanCanvas] Paused');
      }
      return this;
    }

    /**
     * Resume the animation loop
     */
    resume() {
      if (this.paused) {
        this.paused = false;
        if (this.loader.scenes) {
          this.loader.scenes.resume();
        } else {
          const bridge = this.loader.bridge;
          const imports = bridge.getImports(this.loader.memory);
          // Re-request animation frames for all canvases
          for (const canvasId of bridge.canvases.keys()) {
            imports.env._canvas_request_frame(canvasId);
          }
        }
        console.log('[CleanCanvas] Resumed');
      }
      return this;
    }

    /**
     * Toggle pause/resume
     */
    togglePause() {
      return this.paused ? this.resume() : this.pause();
    }

    /**
     * Get current FPS
     */
    getFPS() {
      return this.loader.bridge.fps;
    }

    /**
     * Get delta time
     */
    getDeltaTime() {
      return this.loader.bridge.deltaTime;
    }

    /**
     * Get elapsed time since start
     */
    getTime() {
      return (performance.now() - this.loader.bridge.startTime) / 1000;
    }

    /**
     * Call a named export function
     */
    call(name, ...args) {
      if (this.exports[name]) {
        return this.exports[name](...args);
      }
      console.warn(`[CleanCanvas] Function not found: ${name}`);
      return undefined;
    }

    /**
     * Check if function exists
     */
    hasFunction(name) {
      return typeof this.exports[name] === 'function';
    }

    /**
     * Get canvas bridge
     */
    get canvas() {
      return this.loader.bridge;
    }

    /**
     * Get canvas element by ID
     */
    getCanvasElement(id = 1) {
      return this.loader.bridge.getCanvasElement(id);
    }

    /**
     * Set master volume
     */
    setVolume(volume) {
      this.loader.bridge.masterVolume = volume;
      if (this.loader.bridge.currentMusicElement) {
        this.loader.bridge.currentMusicElement.volume =
          volume * this.loader.bridge.musicVolume *
          (this.loader.bridge.isMuted ? 0 : 1);
      }
      return this;
    }

    /**
     * Mute all audio
     */
    mute() {
      this.loader.bridge.isMuted = true;
      if (this.loader.bridge.currentMusicElement) {
        this.loader.bridge.currentMusicElement.volume = 0;
      }
      return this;
    }

    /**
     * Unmute all audio
     */
    unmute() {
      this.loader.bridge.isMuted = false;
      if (this.loader.bridge.currentMusicElement) {
        this.loader.bridge.currentMusicElement.volume =
          this.loader.bridge.musicVolume * this.loader.bridge.masterVolume;
      }
      return this;
    }

    /**
     * Toggle mute
     */
    toggleMute() {
      return this.loader.bridge.isMuted ? this.unmute() : this.mute();
    }

    /**
     * Destroy the application
     */
    destroy() {
      this.loader.destroy();
    }
  }

  // ============================================================================
  // GLOBAL API
  // ============================================================================

  const CleanCanvas = {
    /**
     * Load a WASM module
     * @param {string} url - URL to the .wasm file
     * @param {Object} options - Load options
     * @returns {Promise<CleanCanvasApp>} Application instance
     */
    async load(url, options = {}) {
      const scenes = new CleanCanvasScenes(options);
      const app = await scenes.open(url);

      // Auto-start unless disabled
      if (options.autoStart !== false) {
        scenes._start(app.loader);
      }

      return app;
    },

    /**
     * Start every page canvas that names its scene module with data-scene
     * (`<canvas id="game" data-scene="/game/Menu.wasm">`). Runs by itself
     * when this script is on a page.
     */
    boot(root) {
      const scope = root || (typeof document !== 'undefined' ? document : null);
      if (!scope || typeof scope.querySelectorAll !== 'function') return [];
      const started = [];
      for (const el of scope.querySelectorAll('canvas[data-scene]')) {
        if (el.__cleanCanvasScene) continue;
        el.__cleanCanvasScene = true;
        started.push(CleanCanvas.load(el.getAttribute('data-scene')).catch((err) => {
          console.error(`[CleanCanvas] canvas#${el.id} data-scene="${el.getAttribute('data-scene')}" did not start:`, err);
        }));
      }
      return started;
    },

    /**
     * Create a new loader instance (for advanced use)
     */
    createLoader() {
      return new CleanCanvasLoader();
    },

    /**
     * Resolve a module path against the page; throws unless it is a
     * same-origin relative path (see sameOriginModuleUrl)
     */
    sameOriginModuleUrl,

    /**
     * Get version
     */
    version: '2.0.0'
  };

  // Export globally
  if (typeof window !== 'undefined') {
    window.CleanCanvas = CleanCanvas;
    window.CleanCanvasLoader = CleanCanvasLoader;
    window.CleanCanvasApp = CleanCanvasApp;
    window.CleanCanvasScenes = CleanCanvasScenes;
    if (typeof document !== 'undefined' && typeof document.querySelectorAll === 'function') {
      if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => CleanCanvas.boot(), { once: true });
      } else {
        CleanCanvas.boot();
      }
    }
  }

  // Export for module systems
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { CleanCanvas, CleanCanvasLoader, CleanCanvasApp, CleanCanvasScenes, createI64Boundary };
  }

})();
