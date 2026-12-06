/**
 * test_i64_boundary.mjs — the 64-bit integer boundary of the browser
 * runtimes (createI64Boundary in frame.ui/runtime/loader.js and
 * frame.canvas/runtime/loader.js).
 *
 * A Clean `integer` is a WASM i64, which JavaScript sees as a BigInt. The
 * runtimes convert every i64 crossing from the module's own signatures.
 * Checked here against a small WASM module assembled byte by byte (no
 * compiler needed):
 *   - both loaders carry the same helper;
 *   - an i64-param import receiving 2^40 gets the Number 1099511627776;
 *   - an i64-returning import returning 5 / true / undefined sends 5n / 1n / 0n;
 *   - an export taking i64 can be called with a Number, and its i64 result
 *     comes back as a Number; table functions convert the same way;
 *   - a value above 2^53 converts to the nearest double;
 *   - a bridge marked cleanI64Raw keeps its BigInt;
 *   - the real frame.ui loader (DOM shim) and frame.canvas loader wire it.
 *
 * Run: node plugins/frame.ui/scripts/test_i64_boundary.mjs
 * Exit 0 if all tests pass, 1 otherwise.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createWindow, Event, CustomEvent, MutationObserver } from './lib/dom_shim.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGINS = path.join(HERE, '..', '..');
const UI_LOADER = path.join(PLUGINS, 'frame.ui', 'runtime', 'loader.js');
const CANVAS_DIR = path.join(PLUGINS, 'frame.canvas', 'runtime');

// ---------------------------------------------------------------------------
// The helper, as each loader ships it
// ---------------------------------------------------------------------------

function helperSource(file) {
	const text = fs.readFileSync(file, 'utf8');
	const start = text.indexOf('// >>> clean-i64-boundary');
	const end = text.indexOf('// <<< clean-i64-boundary');
	if (start < 0 || end < 0) throw new Error('no clean-i64-boundary block in ' + file);
	return text.slice(start, end).split('\n').map((l) => l.trim()).join('\n');
}

function loadHelper(source) {
	return new Function(source + '\nreturn createI64Boundary;')();
}

// ---------------------------------------------------------------------------
// A WASM module assembled by hand
// ---------------------------------------------------------------------------

const I32 = 0x7f, I64 = 0x7e;

function uleb(n) {
	const out = [];
	do {
		let byte = n & 0x7f;
		n >>>= 7;
		if (n !== 0) byte |= 0x80;
		out.push(byte);
	} while (n !== 0);
	return out;
}
const str = (s) => [...uleb(s.length), ...Buffer.from(s, 'utf8')];
const vec = (items) => [...uleb(items.length), ...items.flat()];
const section = (id, body) => [id, ...uleb(body.length), ...body];
const functype = (params, results) => [0x60, ...vec(params.map((p) => [p])), ...vec(results.map((r) => [r]))];

// Imports (function indices 0..2):
//   env.take_i64 (i64) -> ()      env.give_i64 () -> i64
//   env.raw_i64  (i64) -> i64
// Functions (indices 3..8), all exported:
//   call_take(i64)        -> ()   calls take_i64
//   call_give()           -> i64  calls give_i64
//   add(i64, i32)         -> i64  a + extend(b)
//   plain(i32)            -> i32  identity (no i64: left as it is)
//   call_raw(i64)         -> i64  calls raw_i64
//   _start()              -> ()
// Table: [add, plain] exported as __indirect_function_table.
// Memory 1 page exported; __heap_ptr a mutable i32 global = 1024.
function buildModule() {
	const types = [
		functype([I64], []),         // 0
		functype([], [I64]),         // 1
		functype([I64], [I64]),      // 2
		functype([I64, I32], [I64]), // 3
		functype([I32], [I32]),      // 4
		functype([], []),            // 5
	];
	const imports = [
		[...str('env'), ...str('take_i64'), 0x00, 0],
		[...str('env'), ...str('give_i64'), 0x00, 1],
		[...str('env'), ...str('raw_i64'), 0x00, 2],
	];
	const funcTypes = [0, 1, 3, 4, 2, 5];
	const bodies = [
		[0x20, 0, 0x10, 0, 0x0b],                   // call_take
		[0x10, 1, 0x0b],                            // call_give
		[0x20, 0, 0x20, 1, 0xac, 0x7c, 0x0b],       // add: i64.extend_i32_s, i64.add
		[0x20, 0, 0x0b],                            // plain
		[0x20, 0, 0x10, 2, 0x0b],                   // call_raw
		[0x0b],                                     // _start
	].map((code) => [...uleb(code.length + 1), 0x00, ...code]);
	const exports = [
		[...str('call_take'), 0x00, 3],
		[...str('call_give'), 0x00, 4],
		[...str('add'), 0x00, 5],
		[...str('plain'), 0x00, 6],
		[...str('call_raw'), 0x00, 7],
		[...str('_start'), 0x00, 8],
		[...str('memory'), 0x02, 0],
		[...str('__heap_ptr'), 0x03, 0],
		[...str('__indirect_function_table'), 0x01, 0],
	];
	return new Uint8Array([
		0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
		...section(1, vec(types)),
		...section(2, vec(imports)),
		...section(3, vec(funcTypes.map((t) => uleb(t)))),
		...section(4, vec([[0x70, 0x00, 2]])),
		...section(5, vec([[0x00, 1]])),
		...section(6, vec([[I32, 0x01, 0x41, ...uleb(1024), 0x0b]])),
		...section(7, vec(exports)),
		...section(9, vec([[0x00, 0x41, 0x00, 0x0b, ...vec([[5], [6]])]])),
		...section(10, vec(bodies)),
	]);
}

const BYTES = buildModule();

// The env a test module is linked against; records what the imports saw.
function makeEnv(seen, giveValue) {
	const raw = (v) => {
		seen.raw = v;
		return v;
	};
	raw.cleanI64Raw = true;
	return {
		take_i64: (v) => { seen.take = v; },
		give_i64: () => giveValue.value,
		raw_i64: raw,
	};
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

let passed = 0;
const failures = [];
async function test(name, fn) {
	try {
		await fn();
		passed++;
		console.log('  ok   ' + name);
	} catch (err) {
		failures.push(name);
		console.log('  FAIL ' + name + '\n       ' + (err && err.message ? err.message : err));
	}
}
function eq(actual, expected, what) {
	if (!Object.is(actual, expected)) {
		throw new Error(what + ': expected ' + String(expected) + ' (' + typeof expected + '), got ' + String(actual) + ' (' + typeof actual + ')');
	}
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const uiSource = helperSource(UI_LOADER);
const canvasSource = helperSource(path.join(CANVAS_DIR, 'loader.js'));

await test('frame.ui and frame.canvas ship the same boundary helper', () => {
	if (uiSource !== canvasSource) throw new Error('the clean-i64-boundary blocks differ');
});

for (const [label, source] of [['frame.ui', uiSource], ['frame.canvas', canvasSource]]) {
	const createI64Boundary = loadHelper(source);

	async function link() {
		const seen = {};
		const give = { value: 0 };
		const boundary = createI64Boundary(BYTES.buffer);
		const { instance } = await WebAssembly.instantiate(BYTES, boundary.wrapImports({ env: makeEnv(seen, give) }));
		return { seen, give, boundary, raw: instance, inst: boundary.wrapInstance(instance) };
	}

	await test(label + ': an i64 import parameter of 2^40 arrives as the Number 1099511627776', async () => {
		const { seen, inst } = await link();
		inst.exports.call_take(2 ** 40);
		eq(seen.take, 1099511627776, 'take_i64 argument');
	});

	await test(label + ': an i64 import result of 5 / true / undefined is sent as 5n / 1n / 0n', async () => {
		const { give, raw } = await link();
		// The raw export shows what crossed the boundary as an i64.
		give.value = 5;
		eq(raw.exports.call_give(), 5n, 'result of 5');
		give.value = true;
		eq(raw.exports.call_give(), 1n, 'result of true');
		give.value = undefined;
		eq(raw.exports.call_give(), 0n, 'result of undefined');
		give.value = false;
		eq(raw.exports.call_give(), 0n, 'result of false');
		give.value = null;
		eq(raw.exports.call_give(), 0n, 'result of null');
		give.value = NaN;
		eq(raw.exports.call_give(), 0n, 'result of NaN');
		give.value = -7.9;
		eq(raw.exports.call_give(), -7n, 'result of -7.9 (truncated)');
		give.value = 12n;
		eq(raw.exports.call_give(), 12n, 'result of a BigInt');
	});

	await test(label + ': an export taking i64 is called with Numbers and returns a Number', async () => {
		const { inst, give } = await link();
		eq(inst.exports.add(2 ** 40, 1), 1099511627777, 'add(2^40, 1)');
		eq(inst.exports.add(-3, 1), -2, 'add(-3, 1)');
		eq(inst.exports.add(4n, 1), 5, 'add(4n, 1)');
		eq(inst.exports.add(), 0, 'add() — missing arguments are 0');
		give.value = 41;
		eq(inst.exports.call_give(), 41, 'call_give()');
		eq(inst.exports.add.length, 2, 'wrapped export keeps its arity');
	});

	await test(label + ': a value above 2^53 converts to the nearest double', async () => {
		const { inst, seen } = await link();
		const big = 2n ** 53n + 1n; // 9007199254740993, not a double
		eq(inst.exports.add(big, 0), 9007199254740992, 'export result 2^53 + 1');
		inst.exports.call_take(big);
		eq(seen.take, 9007199254740992, 'import argument 2^53 + 1');
		eq(inst.exports.add(Number.MAX_SAFE_INTEGER, 0), Number.MAX_SAFE_INTEGER, 'MAX_SAFE_INTEGER is exact');
	});

	await test(label + ': functions without i64 are passed through unchanged', async () => {
		const { inst, raw } = await link();
		eq(inst.exports.plain, raw.exports.plain, 'plain export identity');
		eq(inst.exports.memory, raw.exports.memory, 'memory');
		eq(inst.exports.__heap_ptr.value, 1024, '__heap_ptr');
		if (!(inst.exports.memory instanceof WebAssembly.Memory)) throw new Error('memory is not a WebAssembly.Memory');
	});

	await test(label + ': __indirect_function_table functions convert by their signature', async () => {
		const { inst } = await link();
		const table = inst.exports.__indirect_function_table;
		if (!(table instanceof WebAssembly.Table)) throw new Error('table is not a WebAssembly.Table');
		eq(table.length, 2, 'table length');
		eq(table.get(0)(2 ** 40, 2), 1099511627778, 'table add');
		eq(table.get(1)(7), 7, 'table plain');
		eq(table.get(0), table.get(0), 'wrapped table entries are cached');
	});

	await test(label + ': a bridge marked cleanI64Raw keeps the BigInt', async () => {
		const { inst, seen, raw } = await link();
		const big = 2n ** 62n + 3n;
		eq(raw.exports.call_raw(big), big, 'raw round trip');
		eq(seen.raw, big, 'raw import argument');
		eq(inst.exports.call_raw(5), 5, 'raw import through a wrapped export');
	});

	await test(label + ': Number -> BigInt wraps modulo 2^64 outside the i64 range', () => {
		const b = createI64Boundary(BYTES);
		eq(b.toBigInt(2 ** 64), 0n, '2^64');
		eq(b.toBigInt(2n ** 63n), -(2n ** 63n), '2^63n');
		eq(b.toBigInt(Infinity), 0n, 'Infinity');
		eq(b.toNumber(5n), 5, 'toNumber');
	});
}

// --- frame.ui: the real loader.js (DOM shim), env from a companion script ---

await test('frame.ui loader: companion env imports and exports cross through the boundary', async () => {
	const seen = {};
	const give = { value: 9 };
	const win = createWindow('<main></main>');
	const doc = win.document;
	const script = doc.createElement('script');
	script.setAttribute('data-wasm', 'frontend.wasm');
	doc.currentScript = script;
	const errors = [];
	// A companion (frame.client style) registered its env before the loader ran.
	win.__cleanRuntime = {
		_pendingEnv: makeEnv(seen, give),
		_providers: [],
		registerEnv(obj) { Object.assign(this._pendingEnv, obj); },
	};
	const sandbox = {
		window: win,
		document: doc,
		console: { error: (...a) => errors.push(a.map(String).join(' ')), warn() {}, log() {}, info() {}, debug() {} },
		fetch: async () => ({ ok: true, arrayBuffer: async () => BYTES.buffer.slice(0) }),
		WebAssembly,
		TextEncoder,
		TextDecoder,
		setTimeout,
		clearTimeout,
		queueMicrotask,
		MutationObserver,
		Event,
		CustomEvent,
		URL,
	};
	vm.createContext(sandbox);
	vm.runInContext(fs.readFileSync(UI_LOADER, 'utf8'), sandbox, { filename: 'loader.js' });
	for (let i = 0; i < 200 && !win.__cleanRuntime.getInstance; i++) await new Promise((r) => setTimeout(r, 5));
	if (!win.__cleanRuntime.getInstance) throw new Error('loader did not finish: ' + errors.join('\n'));
	const exp = win.__cleanRuntime.getInstance().exports;
	exp.call_take(2 ** 40);
	eq(seen.take, 1099511627776, 'companion import argument');
	eq(exp.call_give(), 9, 'companion import result through an export');
	eq(exp.add(2 ** 40, 5), 1099511627781, 'export add');
	eq(errors.length, 0, 'loader errors (' + errors.join(' | ') + ')');
});

// --- frame.canvas: the real CleanCanvasLoader.instantiate ---

await test('frame.canvas loader: instantiate() wires the boundary', async () => {
	const require = createRequire(import.meta.url);
	const { CanvasBridge } = require(path.join(CANVAS_DIR, 'canvas-bridge.js'));
	globalThis.CanvasBridge = CanvasBridge;
	const { CleanCanvasLoader } = require(path.join(CANVAS_DIR, 'loader.js'));
	const seen = {};
	const give = { value: true };
	const loader = new CleanCanvasLoader();
	const stdlib = loader.createStdlibImports.bind(loader);
	loader.createStdlibImports = () => ({ ...stdlib(), ...makeEnv(seen, give) });
	const quiet = console.log;
	console.log = () => {};
	let app;
	try {
		app = await loader.instantiate(BYTES.buffer.slice(0));
	} finally {
		console.log = quiet;
	}
	app.exports.call_take(2 ** 40);
	eq(seen.take, 1099511627776, 'import argument');
	eq(app.exports.call_give(), 1, 'import result true -> 1');
	eq(app.call('add', 2 ** 40, 1), 1099511627777, 'app.call(add)');
	eq(loader.bridge.wasmInstance.exports.add(1, 1), 2, 'bridge callbacks use the wrapped exports');
	eq(loader._asyncTask(0)(3, 4), 7, 'async task slots convert');
	if (!loader.createStdlibImports().int_to_string.cleanI64Raw) throw new Error('int_to_string is not raw');
});

console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
process.exit(failures.length === 0 ? 0 : 1);
