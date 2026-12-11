/**
 * test_json_conformance.mjs — JSONTestSuite corpus conformance for the
 * _json_decode_v2 bridge of both browser runtimes: frame.ui's
 * runtime/loader.js and frame.canvas's runtime/loader.js.
 *
 * The real loaders are run (frame.ui booted in a minimal DOM like
 * test_time_bridges.mjs, frame.canvas required like its runtime tests), and
 * every .json file under JSONTestSuite/test_parsing/ goes through
 * env._json_decode_v2 the way compiled code calls it. The outcome must be
 * clean-server's (decisions STD-50..STD-53):
 *
 *   y_*  — MUST parse.
 *   n_*  — MUST fail with a code in -6..-10 (RUN006..RUN010).
 *   i_*  — MUST match json_implementation_defined.md: outcome and code.
 *
 * Exit 0 when both runtimes conform, 1 otherwise.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createWindow, Event, CustomEvent, MutationObserver } from './lib/dom_shim.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORPUS = path.join(HERE, 'JSONTestSuite', 'test_parsing');
const DECISIONS = path.join(HERE, 'json_implementation_defined.md');
const UI_LOADER = path.join(HERE, '..', 'runtime', 'loader.js');
const CANVAS_RUNTIME = path.join(HERE, '..', '..', 'frame.canvas', 'runtime');

// (module (memory (export "memory") 1)
//         (global (export "__heap_ptr") (mut i32) (i32.const 4096)))
const MODULE_BYTES = new Uint8Array([
	0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
	0x05, 0x03, 0x01, 0x00, 0x01,
	0x06, 0x07, 0x01, 0x7f, 0x01, 0x41, 0x80, 0x20, 0x0b,
	0x07, 0x17, 0x02,
	0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
	0x0a, 0x5f, 0x5f, 0x68, 0x65, 0x61, 0x70, 0x5f, 0x70, 0x74, 0x72, 0x03, 0x00,
]);

// frame.ui: boot the loader; the env imports it instantiates the module with.
async function bootUi() {
	const win = createWindow('<div id="app"></div>');
	const doc = win.document;
	const script = doc.createElement('script');
	script.setAttribute('data-wasm', 'frontend.wasm');
	doc.currentScript = script;
	let imports = null;
	const wasm = new Proxy(WebAssembly, {
		get(target, prop) {
			if (prop === 'instantiate') {
				return (bytes, importObject) => {
					imports = importObject;
					return target.instantiate(bytes, importObject);
				};
			}
			return target[prop];
		},
	});
	const errors = [];
	const sandbox = {
		window: win,
		document: doc,
		console: { error: (...a) => errors.push(a.map(String).join(' ')), warn: () => {}, log: () => {}, info: () => {}, debug: () => {} },
		fetch: async () => ({ ok: true, arrayBuffer: async () => MODULE_BYTES.slice().buffer }),
		WebAssembly: wasm,
		Intl,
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
	for (let i = 0; i < 200 && !(win.__cleanRuntime && win.__cleanRuntime.getInstance); i++) {
		await new Promise((r) => setTimeout(r, 5));
	}
	if (!(win.__cleanRuntime && win.__cleanRuntime.getInstance)) {
		throw new Error('frame.ui loader did not finish: ' + errors.join('\n'));
	}
	const memory = win.__cleanRuntime.getMemory();
	let scratch = 32768;
	return (bytes) => {
		// The text sits past the heap the decoder allocates from; fresh
		// memory each time keeps one file from crowding the next.
		const need = scratch + bytes.length + 8;
		if (need > memory.buffer.byteLength) {
			memory.grow(Math.ceil((need - memory.buffer.byteLength) / 65536));
		}
		new Uint8Array(memory.buffer, scratch, bytes.length).set(bytes);
		return imports.env._json_decode_v2(scratch, bytes.length);
	};
}

// frame.canvas: a loader wired to a fake module instance per file.
function bootCanvas() {
	const require = createRequire(import.meta.url);
	const { CanvasBridge } = require(path.join(CANVAS_RUNTIME, 'canvas-bridge.js'));
	globalThis.CanvasBridge = CanvasBridge;
	const { CleanCanvasLoader } = require(path.join(CANVAS_RUNTIME, 'loader.js'));
	return (bytes) => {
		const memory = new WebAssembly.Memory({ initial: 1, maximum: 512 });
		const heap = new WebAssembly.Global({ value: 'i32', mutable: true }, 4096);
		const loader = new CleanCanvasLoader();
		loader.attachInstance({ exports: { memory, __heap_ptr: heap } });
		const env = loader.createStdlibImports();
		const ptr = loader._heapAlloc(bytes.length || 1);
		new Uint8Array(loader.memory.buffer, ptr, bytes.length).set(bytes);
		return env._json_decode_v2(ptr, bytes.length);
	};
}

/** `file -> { accept, code }` from the decisions table. */
function decisions() {
	const out = new Map();
	for (const line of fs.readFileSync(DECISIONS, 'utf8').split('\n')) {
		const cells = line.split('|').map((c) => c.trim());
		if (cells.length < 5 || !cells[1].startsWith('i_')) continue;
		out.set(cells[1], { accept: cells[2] === 'accept', code: cells[3] });
	}
	return out;
}

const codeName = (result) => 'RUN' + String(-result).padStart(3, '0');

function check(name, decode, files, decided) {
	const wrong = [];
	const counts = { y: 0, n: 0, i: 0 };
	for (const [file, bytes] of files) {
		let result;
		try {
			result = decode(bytes);
		} catch (err) {
			wrong.push(file + ': the bridge threw ' + (err && err.message ? err.message : err));
			continue;
		}
		const failed = result < 0;
		if (failed && (result < -10 || result > -6)) {
			wrong.push(file + ': failure code ' + result + ' is outside -6..-10');
			continue;
		}
		if (file.startsWith('y_')) {
			counts.y++;
			if (failed) wrong.push(file + ': rejected with ' + codeName(result));
		} else if (file.startsWith('n_')) {
			counts.n++;
			if (!failed) wrong.push(file + ': accepted');
		} else if (file.startsWith('i_')) {
			counts.i++;
			const decision = decided.get(file);
			if (!decision) {
				wrong.push(file + ': no decision in json_implementation_defined.md');
			} else if (decision.accept && failed) {
				wrong.push(file + ': rejected with ' + codeName(result) + ', decided accept');
			} else if (!decision.accept && !failed) {
				wrong.push(file + ': accepted, decided reject with ' + decision.code);
			} else if (!decision.accept && codeName(result) !== decision.code) {
				wrong.push(file + ': rejected with ' + codeName(result) + ', decided ' + decision.code);
			}
		}
	}
	console.log(name + ': y_ ' + counts.y + ', n_ ' + counts.n + ', i_ ' + counts.i + ' files, ' + wrong.length + ' wrong');
	for (const w of wrong) console.log('  ' + w);
	return wrong.length === 0;
}

async function main() {
	let names;
	try {
		names = fs.readdirSync(CORPUS).filter((f) => f.endsWith('.json')).sort();
	} catch (_) {
		console.error('FATAL: cannot read corpus at ' + CORPUS);
		console.error('Run: git submodule update --init --recursive');
		process.exit(2);
	}
	if (names.length < 300) {
		console.error('FATAL: the JSONTestSuite corpus is incomplete (' + names.length + ' files)');
		process.exit(2);
	}
	const files = names.map((f) => [f, fs.readFileSync(path.join(CORPUS, f))]);
	const decided = decisions();
	console.log('JSONTestSuite conformance — _json_decode_v2 in the browser runtimes');
	const ui = check('frame.ui', await bootUi(), files, decided);
	const canvas = check('frame.canvas', bootCanvas(), files, decided);
	if (!ui || !canvas) process.exit(1);
	console.log('Conformance OK.');
	process.exit(0);
}

main().catch((err) => {
	console.error(err && err.stack ? err.stack : err);
	process.exit(1);
});
