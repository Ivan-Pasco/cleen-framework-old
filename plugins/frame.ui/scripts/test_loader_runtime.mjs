/**
 * test_loader_runtime.mjs — browser runtime (runtime/loader.js) behaviour:
 * the shared heap, the length-prefixed string bridges, HMAC, list pushes,
 * ui.onEvent delegation, callback error handling, iframe messages, the
 * startup error boundary, client-side navigation, companion scripts,
 * per-element component hydration (client modes, onUnmount) and toasts.
 *
 * The real loader.js runs in a minimal DOM (lib/dom_shim.mjs) against real
 * compiled WASM (fixtures/loader_*.cln, browser target); the env import
 * object it instantiates the module with is captured so single bridges can
 * also be called the way compiled code calls them.
 *
 * Compiler: $CLEEN_CLN, else ~/.cleen/bin/cln.
 * Exit 0 if all tests pass, 1 otherwise.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { ReadableStream } from 'node:stream/web';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createWindow, Event, CustomEvent, MouseEvent, MutationObserver, DOMParser as ShimDOMParser } from './lib/dom_shim.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOADER = path.join(HERE, '..', 'runtime', 'loader.js');
const FIXTURES = path.join(HERE, 'fixtures');
const CLN = process.env.CLEEN_CLN || path.join(os.homedir(), '.cleen', 'bin', 'cln');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-ui-loader-'));

function compile(name) {
	const out = path.join(WORK, name + '.wasm');
	try {
		execFileSync(CLN, ['compile', path.join(FIXTURES, name + '.cln'), '-o', out, '--target', 'browser'], { cwd: WORK, stdio: 'pipe' });
	} catch (err) {
		throw new Error('compile failed: ' + name + '\n' + String(err.stdout || '') + String(err.stderr || ''));
	}
	return fs.readFileSync(out);
}

// Build the fixture project fixtures/<name>/ (a main.cln manifest) and
// return its frontend.wasm — the client build with client_init.
function compileProject(name) {
	const dir = path.join(WORK, name);
	fs.cpSync(path.join(FIXTURES, name), dir, { recursive: true });
	try {
		execFileSync(CLN, ['compile', 'main.cln', '-o', 'app.wasm', '--plugins'], { cwd: dir, stdio: 'pipe' });
	} catch (err) {
		throw new Error('compile failed: ' + name + '\n' + String(err.stdout || '') + String(err.stderr || ''));
	}
	return fs.readFileSync(path.join(dir, 'frontend.wasm'));
}


// Boot loader.js. opts.fetch serves non-WASM URLs; opts.loading starts the
// document in readyState "loading" (the caller fires DOMContentLoaded).
async function boot(bodyHtml, wasmBytes, opts = {}) {
	const win = createWindow(bodyHtml);
	const doc = win.document;
	if (opts.loading) doc.readyState = 'loading';
	const script = doc.createElement('script');
	script.setAttribute('data-wasm', 'frontend.wasm');
	doc.currentScript = script;
	const logs = { error: [], warn: [], log: [] };
	const fetches = [];
	const pushed = [];
	win.history = { pushState: (s, t, url) => pushed.push(url), replaceState: (s, t, url) => pushed.push(url) };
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
	const sandbox = {
		window: win,
		document: doc,
		console: {
			error: (...a) => logs.error.push(a.map(String).join(' ')),
			warn: (...a) => logs.warn.push(a.map(String).join(' ')),
			log: (...a) => logs.log.push(a.map(String).join(' ')),
			info: () => {},
			debug: () => {},
		},
		fetch: async (url, init) => {
			if (url === 'frontend.wasm') {
				return { ok: true, arrayBuffer: async () => wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength) };
			}
			fetches.push(url);
			if (!opts.fetch) throw new Error('unexpected fetch ' + url);
			return opts.fetch(url, init);
		},
		DOMParser: ShimDOMParser,
		WebAssembly: wasm,
		TextEncoder,
		TextDecoder,
		setTimeout,
		clearTimeout,
		setInterval,
		clearInterval,
		queueMicrotask,
		MutationObserver,
		Event,
		CustomEvent,
		URL,
		AbortController,
		...(opts.globals || {}),
	};
	if (opts.setup) opts.setup(win, doc);
	vm.createContext(sandbox);
	vm.runInContext(fs.readFileSync(LOADER, 'utf8'), sandbox, { filename: 'loader.js' });
	const ready = async () => {
		for (let i = 0; i < 200 && !(win.__cleanRuntime && win.__cleanRuntime.getInstance); i++) {
			await new Promise((r) => setTimeout(r, 5));
		}
		if (!(win.__cleanRuntime && win.__cleanRuntime.getInstance)) {
			throw new Error('loader did not finish: ' + logs.error.join('\n'));
		}
		await settle();
	};
	if (!opts.loading) await ready();
	return { win, doc, logs, fetches, pushed, ready, sandbox, imports: () => imports };
}

const settle = () => new Promise((r) => setTimeout(r, 0));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failures = [];
async function test(name, fn) {
	try {
		await fn();
		passed++;
		console.log('  ok   ' + name);
	} catch (err) {
		failures.push(name + ': ' + (err && err.message ? err.message : String(err)));
		console.log('  FAIL ' + name + '\n       ' + (err && err.message ? err.message : String(err)));
	}
}
function eq(actual, expected, what) {
	if (actual !== expected) throw new Error(what + ': expected ' + JSON.stringify(expected) + ', got ' + JSON.stringify(actual));
}

// (ptr, len) of a host-written string, as compiled code passes it.
function arg(rt, s) {
	const lp = rt.writeString(s);
	return [lp + 4, new DataView(rt.getMemory().buffer).getUint32(lp, true)];
}
function lpText(rt, lp) {
	const len = new DataView(rt.getMemory().buffer).getUint32(lp, true);
	return rt.readString(lp + 4, len);
}

async function main() {
	const heapWasm = compile('loader_heap');
	const stringsWasm = compile('loader_strings');
	const eventsWasm = compile('loader_events');
	const startErrorWasm = compile('loader_start_error');
	const bindWasm = compileProject('loader_bind');
	const asyncWasm = compile('loader_async');
	const islandsWasm = compileProject('loader_islands');
	const boundaryWasm = compileProject('loader_boundary');
	const toastWasm = compile('loader_toast');
	const localeWasm = compile('loader_locale');
	const domWasm = compile('loader_dom_api');

	console.log('loader runtime:');

	await test('host strings and module allocations do not overlap (shared __heap_ptr)', async () => {
		const a = 'hello-from-host-string-0123456789';
		const { doc } = await boot('<div id="src">' + a + '</div><div id="src2">second</div><div id="out"></div>', heapWasm);
		const expected = a + '|' + a + '-tail-from-wasm-concat|second|' + a.substring(0, 10) + a.toUpperCase();
		eq(doc.querySelector('#out').textContent, expected, '#out');
	});

	await test('host allocations advance the module __heap_ptr; mem_alloc is (type_id, size), 8-aligned', async () => {
		const { win, imports } = await boot('<div id="src">x</div><div id="num">1</div><div id="out"></div>', stringsWasm);
		const rt = win.__cleanRuntime;
		const heap = rt.getInstance().exports.__heap_ptr;
		const before = heap.value;
		const s = rt.writeString('abc');
		if (s < before) throw new Error('writeString below __heap_ptr: ' + s + ' < ' + before);
		if (heap.value < s + 7) throw new Error('__heap_ptr not advanced past the host string');
		const p = imports().memory_runtime.mem_alloc(5, 13);
		eq(p % 8, 0, 'mem_alloc alignment');
		if (p < s + 7) throw new Error('mem_alloc overlaps the previous host string');
		if (heap.value < p + 13) throw new Error('mem_alloc did not reserve `size` bytes (type_id taken as size?)');
		const next = rt.writeString('z');
		if (next < p + 13) throw new Error('next allocation overlaps the mem_alloc block');
	});

	await test('.replace and .toNumber read length-prefixed arguments', async () => {
		const { doc } = await boot('<div id="src">banana</div><div id="num">12.5</div><div id="out"></div>', stringsWasm);
		eq(doc.querySelector('#out').textContent, 'bXnXnX|12.5|0', '#out');
	});

	await test('_crypto_hmac works on bytes (sha256, sha512, long key)', async () => {
		const { win, imports } = await boot('<div id="src">x</div><div id="num">1</div><div id="out"></div>', stringsWasm);
		const rt = win.__cleanRuntime;
		const env = imports().env;
		const cases = [['sha256', 'key', 'The quick brown fox'], ['sha512', 'key', 'data'], ['sha256', 'k'.repeat(100), 'msg'], ['sha512', 'é'.repeat(80), 'ü']];
		for (const [alg, key, data] of cases) {
			const got = lpText(rt, env._crypto_hmac(...arg(rt, data), ...arg(rt, key), ...arg(rt, alg)));
			const want = crypto.createHmac(alg, key).update(data).digest('hex');
			eq(got, want, 'hmac ' + alg + ' key length ' + key.length);
		}
	});

	await test('password hashing is not a browser bridge (server-only bcrypt)', async () => {
		// function-registry.toml: _crypto_hash_password / _crypto_verify_password
		// are hosts = ["server"]; a browser build calling them fails at compile
		// time, so the runtime must not offer a different (non-bcrypt) hash.
		const { imports } = await boot('<div id="src">x</div><div id="num">1</div><div id="out"></div>', stringsWasm);
		const env = imports().env;
		eq(typeof env._crypto_hash_password, 'undefined', 'env._crypto_hash_password');
		eq(typeof env._crypto_verify_password, 'undefined', 'env._crypto_verify_password');
	});

	await test('cl-bind: edits in a hydrated island update the component state and its render', async () => {
		const { doc, win, logs } = await boot("<div data-island='ui-profile' data-client='on'></div><input id='loose' data-cl-bind='name'>", bindWasm);
		const out = () => doc.querySelector('#out').textContent;
		eq(out(), '/false/0/', 'initial render');
		const name = doc.querySelector('#name');
		name.value = 'bob';
		name.dispatchEvent(new Event('input', { bubbles: true }));
		eq(out(), 'bob/false/0/', 'text input');
		eq(doc.querySelector('#name2').value, 'bob', 'other control bound to the same field');
		const agree = doc.querySelector('#agree');
		agree.checked = true;
		agree.dispatchEvent(new Event('change', { bubbles: true }));
		eq(out(), 'bob/true/0/', 'checkbox');
		const radio = doc.querySelector('#s2');
		radio.checked = true;
		radio.dispatchEvent(new Event('change', { bubbles: true }));
		eq(out(), 'bob/true/2/', 'radio');
		const color = doc.querySelector('#color');
		color.value = 'blue';
		color.dispatchEvent(new Event('change', { bubbles: true }));
		eq(out(), 'bob/true/2/blue', 'select');
		eq(doc.querySelector('#color').getAttribute('data-cl-value'), 'blue', 'select data-cl-value');
		// A text control does not commit on 'change' a second time, and a
		// bound control outside an island (not hydrated) does nothing.
		const loose = doc.querySelector('#loose');
		loose.value = 'zed';
		loose.dispatchEvent(new Event('input', { bubbles: true }));
		eq(out(), 'bob/true/2/blue', 'control outside the island');
		eq(logs.error.length, 0, 'console errors: ' + logs.error.join(' | '));
	});

	await test('hydration: one instance per element; on / visible / idle / only modes; onUnmount on removal', async () => {
		// The server render of fixtures/loader_islands' page: each
		// <click-counter> in its island wrapper; client="only" has no
		// server render.
		const ssr = (mode) => "<div data-island='click-counter' data-client='" + mode + "'><button class='b' onclick='bump'>0</button></div>";
		const observed = [];
		class FakeIntersectionObserver {
			constructor(cb) { this.cb = cb; this.els = []; observed.push(this); }
			observe(el) { this.els.push(el); }
			disconnect() { this.els = []; }
			fire() { this.cb(this.els.map((target) => ({ target, isIntersecting: true }))); }
		}
		const idle = [];
		const body = '<section id="a">' + ssr('on') + '</section>' + ssr('on') + ssr('visible') + ssr('idle') +
			"<div data-island='click-counter' data-client='only'></div>" + ssr('off') + '<p id="log"></p>';
		const { win, doc, logs } = await boot(body, islandsWasm, {
			globals: { IntersectionObserver: FakeIntersectionObserver, requestIdleCallback: (fn) => idle.push(fn) },
		});
		const islands = doc.querySelectorAll('[data-island]');
		const log = () => doc.querySelector('#log').textContent;
		const button = (i) => islands[i].querySelector('button');
		const click = (i) => button(i).dispatchEvent(new MouseEvent('click', { bubbles: true }));
		await wait(5);
		// on + only hydrate at start: three elements, three instances, three
		// onMount() calls, three timers each ticking its own instance.
		eq(islands[0].__clIndex, 0, 'first on island mounted');
		eq(islands[1].__clIndex, 1, 'second on island mounted');
		eq(islands[4].__clIndex, 2, 'only island mounted');
		eq(button(4) ? button(4).textContent : null, '0', 'only: rendered by the client');
		eq(islands[2].__clIndex, undefined, 'visible: waits for the viewport');
		eq(islands[3].__clIndex, undefined, 'idle: waits for idle time');
		eq(islands[5].__clIndex, undefined, 'off: never hydrated');
		eq(log(), 't1;t1;t1;', 'each timer ticks its own instance');
		// Clicks reach the clicked element's own instance (onMount added 5).
		click(0); click(0); click(1);
		eq(log(), 't1;t1;t1;b6;b7;b6;', 'separate state per element');
		// visible: hydrates when it intersects.
		eq(observed.length, 1, 'one IntersectionObserver for the visible island');
		observed[0].fire();
		await wait(5);
		eq(islands[2].__clIndex, 3, 'visible island mounted on intersection');
		// idle: hydrates from requestIdleCallback.
		eq(idle.length, 1, 'idle island scheduled');
		idle[0]();
		await wait(5);
		eq(islands[3].__clIndex, 4, 'idle island mounted when idle');
		click(3);
		eq(log(), 't1;t1;t1;b6;b7;b6;t1;t1;b6;', 'visible / idle islands run their own instances');
		// Every mounted element registered one shortcut from onMount().
		const shortcutsOf = (el) => [...win.__cleanShortcuts.values()].filter((reg) => reg.island === el).length;
		eq(win.__cleanShortcuts.size, 5, 'one shortcut per mounted element');
		eq(shortcutsOf(islands[0]), 1, 'the first element has its shortcut');
		// Removing an element calls onUnmount() on its instance only, and
		// removes the shortcuts that instance registered.
		const removed = islands[0];
		islands[0].parentNode.removeChild(islands[0]);
		await wait(5);
		eq(log(), 't1;t1;t1;b6;b7;b6;t1;t1;b6;u7;', 'onUnmount on removal');
		eq(shortcutsOf(removed), 0, 'the removed element\'s shortcut is gone');
		eq(win.__cleanShortcuts.size, 4, 'the other elements keep their shortcuts');
		click(1);
		eq(log(), 't1;t1;t1;b6;b7;b6;t1;t1;b6;u7;b7;', 'other elements keep their state');
		eq(logs.error.length, 0, 'console errors: ' + logs.error.join(' | '));
	});

	await test('error boundary: a cl-boundary element shows the failing component\'s fallback with cl-error; the component recovers when a handler makes its render succeed (UI-30, UI-31)', async () => {
		const body = "<section id='b' data-cl-boundary='true'><p id='keep'>around</p><div data-island='widget-card' data-client='only'></div></section>";
		const { doc, logs } = await boot(body, boundaryWasm);
		const b = doc.querySelector('#b');
		const island = doc.querySelector('[data-island]');
		const press = (sel) => doc.querySelector(sel).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
		eq(doc.querySelector('.w').textContent, 'ok 0', 'first render');
		press('.w');
		await settle();
		eq(b.classList.contains('cl-error'), true, 'cl-error on the boundary');
		eq(doc.querySelector('.oops') !== null && doc.querySelector('#keep') === null, true, 'the fallback replaced the boundary content');
		eq(logs.error.length, 1, 'one log line');
		if (!logs.error[0].startsWith('[ui] Error boundary caught in WidgetCard: ')) throw new Error('log: ' + logs.error[0]);
		press('.again');
		await settle();
		eq(doc.querySelector('.oops') !== null && b.classList.contains('cl-error'), true, 'a render that fails again keeps the fallback');
		press('.fix');
		await settle();
		eq(b.classList.contains('cl-error'), false, 'cl-error removed');
		eq(doc.querySelector('.oops'), null, 'fallback removed');
		eq(doc.querySelector('#keep') ? doc.querySelector('#keep').textContent : null, 'around', 'boundary content back');
		eq(doc.querySelector('.w') ? doc.querySelector('.w').textContent : null, 'ok 1', 'the same component instance renders again');
		eq(doc.querySelector('[data-island]'), island, 'the island element is kept');
		eq(island.__clUnmounted, undefined, 'not unmounted');
	});

	await test('error boundary: without a cl-boundary ancestor the component\'s own element shows its fallback', async () => {
		const { doc } = await boot("<div id='i' data-island='widget-card' data-client='only'></div>", boundaryWasm);
		const press = (sel) => doc.querySelector(sel).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
		press('.w');
		await settle();
		const island = doc.querySelector('#i');
		eq(island.classList.contains('cl-error') && island.querySelector('.oops') !== null, true, 'fallback in the island');
		press('.fix');
		await settle();
		eq(island.classList.contains('cl-error'), false, 'recovered');
		eq(island.querySelector('.w') ? island.querySelector('.w').textContent : null, 'ok 1', 'render back');
	});

	await test('toast shortcuts: toast.success(text); unknown variant or position is an error', async () => {
		const { doc, logs } = await boot('<button id="ok" onclick="saved">s</button><button id="bad" onclick="badVariant">v</button><button id="pos" onclick="badPosition">p</button>', toastWasm);
		doc.querySelector('#ok').dispatchEvent(new MouseEvent('click', { bubbles: true }));
		const toast = doc.querySelector('.toast');
		eq(toast ? toast.className : null, 'toast toast--success', 'success toast');
		eq(toast.querySelector('span').textContent, 'Saved', 'toast text');
		eq(doc.querySelector('#toast-container').className, 'bottom-right', 'default position');
		doc.querySelector('#bad').dispatchEvent(new MouseEvent('click', { bubbles: true }));
		doc.querySelector('#pos').dispatchEvent(new MouseEvent('click', { bubbles: true }));
		eq(doc.querySelectorAll('.toast').length, 1, 'no toast for bad arguments');
		eq(logs.error.length, 2, 'two errors: ' + logs.error.join(' | '));
		if (!/unknown variant "loud"/.test(logs.error[0])) throw new Error('variant error: ' + logs.error[0]);
		if (!/unknown position "middle"/.test(logs.error[1])) throw new Error('position error: ' + logs.error[1]);
	});

	// Element functions (gaps UI-14, UI-48, UI-49, UI-56 to UI-61, UI-63).
	const domBody = '<a id="link" href="/old" title="t">l</a><div id="box">b</div><input id="name" value="x"><input id="agree" type="checkbox">' +
		'<form id="f"></form><iframe id="frame"></iframe><p class="item" id="i1" data-name="Apple" data-desc="red"></p><p class="item" data-name="Pear" data-desc="green"></p>' +
		'<p class="item" id="i3" data-name="Plum" data-desc="grape"></p><div id="log"></div>';
	const domLog = (doc) => doc.querySelector('#log').textContent.split(';').filter(Boolean);
	const domCall = (win, name) => win.__cleanRuntime.getInstance().exports[name]();

	await test('element functions raise the error case: no-match, invalid-selector, forbidden-attribute, unsafe-url, wrong-element, invalid-origin, invalid-argument', async () => {
		const { win, doc, logs } = await boot(domBody, domWasm);
		domCall(win, 'errors');
		const log = domLog(doc);
		eq(log[0], 'ui.addClass: no-match: no element matches "#nope"', 'no match');
		eq(log[1], 'ui.addClass: invalid-selector: "##bad" is not a valid CSS selector', 'invalid selector');
		eq(log[2], 'ui.setAttr: forbidden-attribute: an event attribute (on...) cannot be set: attach the handler with ui.onEvent', 'on* attribute');
		eq(log[3], 'ui.setAttr: unsafe-url: a javascript:, vbscript: or non-image data: URL cannot be set', 'javascript: URL');
		eq(log[4], 'ui.checked: wrong-element: the element matching "#name" is not a checkbox or radio button', 'checked on a text input');
		eq(log[5], 'ui.inputValue: wrong-element: the element matching "#box" is not an input, textarea or select', 'inputValue on a div');
		eq(log[6], 'ui.formJson: wrong-element: the element matching "#name" is not a form', 'formJson on an input');
		eq(log[7], 'ui.focus: no-match: no element matches "#nope"', 'focus');
		if (!/^ui\.iframeSend: invalid-origin: /.test(log[8])) throw new Error('iframeSend "*": ' + log[8]);
		eq(log[9], 'ui.setTimeout: invalid-argument: the delay is negative', 'negative delay');
		eq(log.length, 10, 'every call raised once');
		eq(doc.querySelector('#link').getAttribute('onclick'), null, 'onclick not set');
		eq(doc.querySelector('#link').getAttribute('href'), '/old', 'href kept');
		eq(logs.error.length, 0, 'console errors: ' + logs.error.join(' | '));
	});

	await test('actions return nothing and act on the first match; setAttr / removeAttr; checked is a boolean', async () => {
		const { win, doc, logs } = await boot(domBody, domWasm);
		doc.querySelector('#agree').checked = true;
		domCall(win, 'actions');
		const link = doc.querySelector('#link');
		eq(link.getAttribute('href'), '/next', 'href set');
		eq(link.getAttribute('data-kind'), 'page', 'data-kind set');
		eq(link.getAttribute('title'), null, 'title removed');
		eq(doc.querySelector('#box').className, 'on open', 'classes');
		eq(doc.querySelector('#box').style.color, 'red', 'style');
		eq(domLog(doc).join(';'), 'checked=true value=Ana href=/next', 'reads');
		eq(logs.error.length, 0, 'console errors: ' + logs.error.join(' | '));
	});

	await test('inserted markup is made safe: bare handler names stay, other on* attributes, javascript: URLs and <script> go', async () => {
		const { win, doc } = await boot(domBody, domWasm);
		domCall(win, 'insert');
		const box = doc.querySelector('#box');
		const button = box.querySelector('button');
		eq(button ? button.getAttribute('data-on-click') : null, 'save', 'bare handler kept (as the delegation marker)');
		eq(box.querySelector('a').getAttribute('href'), null, 'javascript: href dropped');
		eq(box.querySelector('img').getAttribute('onerror'), null, 'onerror dropped');
		eq(box.querySelector('img').getAttribute('src'), 'x', 'plain src kept');
		eq(box.querySelector('script'), null, 'script removed');
	});

	await test('queryAll gives "#id" per match ("" without id); BoundsResult / ScrollResult are typed; getFocus is "#id" or ""', async () => {
		const { win, doc } = await boot(domBody, domWasm);
		const box = doc.querySelector('#box');
		box.getBoundingClientRect = () => ({ x: 10, y: 20.5, width: 100, height: 50, top: 20.5, left: 10, right: 110, bottom: 70.5 });
		box.scrollLeft = 3;
		box.scrollTop = 40;
		doc.querySelector('#name').focus();
		domCall(win, 'queries');
		eq(domLog(doc).join(';'), 'n=3 #i1||#i3;empty=0;box=10,20.5,100,50 right=110 bottom=70.5;scroll=3,40;focus=#name', 'results');
	});

	await test('ui.filterByText shows the matches holding the query and hides the others', async () => {
		const { win, doc } = await boot(domBody, domWasm);
		domCall(win, 'filter');
		const items = doc.querySelectorAll('.item');
		eq(items.map((el) => el.hasAttribute('hidden')).join(','), 'false,true,false', 'hidden flags (Plum matches by its description, grape)');
	});

	await test('timers: setTimeout / setInterval return ids; clearTimeout / clearInterval cancel them', async () => {
		const { win, doc } = await boot(domBody, domWasm);
		domCall(win, 'timers');
		await wait(30);
		const log = domLog(doc);
		eq(log[0], 'ids=1,2,3', 'ids');
		eq(log.filter((l) => l === 'tick').length, 1, 'one tick: the cancelled timeout never ran');
		const ticks = (doc.querySelector('#log').getAttribute('data-ticks') || '').length;
		if (ticks < 3) throw new Error('interval ran ' + ticks + ' times');
		domCall(win, 'stopTicks');
		const after = (doc.querySelector('#log').getAttribute('data-ticks') || '').length;
		await wait(20);
		eq((doc.querySelector('#log').getAttribute('data-ticks') || '').length, after, 'interval stopped');
	});

	await test('ui.iframeOnMessage delivers messages from the listed exact origins only', async () => {
		const { win, doc } = await boot(domBody, domWasm);
		win.dispatchEvent(new Event('message', { origin: 'https://evil.example', data: 'steal' }));
		win.dispatchEvent(new Event('message', { origin: 'https://preview.example', data: 'hi' }));
		win.dispatchEvent(new Event('message', { origin: 'null', data: 'srcdoc' }));
		win.dispatchEvent(new Event('message', { origin: 'http://localhost', data: 'own' }));
		eq(domLog(doc).join(';'), 'msg:https://preview.example:hi;msg:null:srcdoc', '#log');
	});

	await test('clipboard: onError gets permission-denied, needs-user-gesture or not-supported (UI-65)', async () => {
		const denied = () => Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
		const run = async (navigator) => {
			const { win, doc } = await boot(domBody, domWasm, { globals: { navigator } });
			domCall(win, 'copy');
			await wait(5);
			return domLog(doc).join(';');
		};
		eq(await run({}), 'copy:not-supported', 'no clipboard API');
		eq(await run({ clipboard: { writeText: denied }, userActivation: { isActive: false } }), 'copy:needs-user-gesture', 'no gesture');
		eq(await run({ clipboard: { writeText: denied }, userActivation: { isActive: true } }), 'copy:permission-denied', 'denied');
	});

	// A localStorage stand-in; full=true makes setItem throw QuotaExceededError.
	function fakeStorage(entries = {}, full = false) {
		const m = new Map(Object.entries(entries));
		return {
			get length() { return m.size; },
			key: (i) => Array.from(m.keys())[i] ?? null,
			getItem: (k) => (m.has(k) ? m.get(k) : null),
			setItem: (k, v) => { if (full) { const e = new Error('full'); e.name = 'QuotaExceededError'; throw e; } m.set(k, String(v)); },
			removeItem: (k) => { m.delete(k); },
			map: m,
		};
	}

	await test('storage: keys under "clean:", get is none when unset, remove tells whether the key existed, clear keeps other keys', async () => {
		const local = fakeStorage({ 'other-app': 'keep' });
		const { win, doc } = await boot(domBody, domWasm, { setup: (w) => { w.localStorage = local; } });
		domCall(win, 'store');
		eq(domLog(doc).join(';'), 'theme=dark missing=none removed=true,false', 'results');
		eq(Array.from(local.map.keys()).join(','), 'other-app', 'clear removed only the clean: keys');
	});

	await test('storage: a full quota raises quota-exceeded; disabled storage raises unavailable', async () => {
		const { win, doc } = await boot(domBody, domWasm, {
			setup: (w) => {
				w.localStorage = fakeStorage({}, true);
				Object.defineProperty(w, 'sessionStorage', { get() { const e = new Error('denied'); e.name = 'SecurityError'; throw e; } });
			},
		});
		domCall(win, 'storeFull');
		domCall(win, 'storeOff');
		eq(domLog(doc).join(';'), 'storage.local.set: quota-exceeded: browser storage is full;storage.session.get: unavailable: browser storage is disabled (private mode or blocked site data)', 'errors');
	});

	await test('list.push_f64 never writes past the list capacity', async () => {
		const { win, imports } = await boot('<div id="src">x</div><div id="num">1</div><div id="out"></div>', stringsWasm);
		const rt = win.__cleanRuntime;
		const mem = imports().memory_runtime;
		const list = mem.mem_alloc(0, 16 + 2 * 8 + 8);
		let dv = new DataView(rt.getMemory().buffer);
		// Updated: #145 — the header holds the address of the elements at
		// offset 8, and capacity counts 4-byte slots (two per f64).
		dv.setInt32(list, 2, true); dv.setInt32(list + 4, 4, true); dv.setInt32(list + 8, list + 16, true);
		dv.setFloat64(list + 16 + 16, 99.5, true); // the bytes after the list
		imports().env['list.push_f64'](list, 1.25);
		dv = new DataView(rt.getMemory().buffer);
		eq(dv.getInt32(list, true), 2, 'length of a full list');
		eq(dv.getFloat64(list + 32, true), 99.5, 'bytes after the list');
		dv.setInt32(list + 4, 6, true);
		imports().env['list.push_f64'](list, 1.25);
		dv = new DataView(rt.getMemory().buffer);
		eq(dv.getInt32(list, true), 3, 'length after a push with room');
		eq(dv.getFloat64(list + 32, true), 1.25, 'pushed value');
	});

	const eventsBody = '<div class="area" id="area"><span id="inner">text</span></div><div id="log"></div>';

	await test('ui.onEvent: a type registered passive and non-passive runs each handler once', async () => {
		const { doc } = await boot(eventsBody, eventsWasm);
		await wait(20);
		doc.querySelector('#log').textContent = '';
		doc.querySelector('#inner').dispatchEvent(new Event('wheel', { bubbles: true, cancelable: true }));
		const log = doc.querySelector('#log').textContent.split(';').filter(Boolean).sort().join(',');
		eq(log, 'passive,wheel', 'handlers run');
	});

	await test('ui.onEvent: an event on a text node reaches the element handler', async () => {
		const { doc, logs } = await boot(eventsBody, eventsWasm);
		await wait(20);
		doc.querySelector('#log').textContent = '';
		const text = doc.querySelector('#inner').childNodes[0];
		text.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));
		eq(doc.querySelector('#log').textContent, 'click;', '#log');
		eq(logs.error.filter((l) => l.includes('closest')).length, 0, 'closest errors');
	});

	await test('a failing timer handler is reported and later callbacks still run', async () => {
		const { doc, logs } = await boot(eventsBody, eventsWasm);
		await wait(30);
		if (!logs.error.some((l) => l.includes('failingTimer') && l.includes('failed'))) throw new Error('no report: ' + logs.error.join(' | '));
		if (!doc.querySelector('#log').textContent.includes('later;')) throw new Error('later timer did not run');
	});

	await test('iframe messages from another origin do not reach the handler', async () => {
		const { win, doc } = await boot(eventsBody, eventsWasm);
		await wait(20);
		doc.querySelector('#log').textContent = '';
		win.dispatchEvent(new Event('message', { origin: 'https://evil.example', data: 'steal' }));
		win.dispatchEvent(new Event('message', { origin: 'http://localhost', data: 'hi' }));
		eq(doc.querySelector('#log').textContent, 'msg:hi;', '#log');
	});

	await test('ui.iframeSend posts only to an explicit target origin; there is no script injection', async () => {
		// Gaps UI-61 / UI-62, cleen-framework-old #83.
		const { win, doc, logs, imports } = await boot(eventsBody + '<iframe id="f"></iframe>', eventsWasm);
		await wait(20);
		const rt = win.__cleanRuntime;
		const env = imports().env;
		const posted = [];
		doc.querySelector('#f').contentWindow = { postMessage: (msg, origin) => posted.push(origin + '|' + msg) };
		// Updated: convergence decision lib-ui UI-14 / UI-49 — the bridge
		// answers 0 when posted and a negative case the ui.iframeSend helper
		// raises (-6 invalid argument, -2 no match); no console message.
		eq(env._ui_iframe_send(...arg(rt, '#f'), ...arg(rt, 'hi'), ...arg(rt, '*')), -6, 'send to "*"');
		eq(env._ui_iframe_send(...arg(rt, '#f'), ...arg(rt, 'hi'), ...arg(rt, '')), -6, 'send without origin');
		eq(posted.length, 0, 'messages posted without an origin');
		eq(env._ui_iframe_send(...arg(rt, '#f'), ...arg(rt, 'hi'), ...arg(rt, 'https://preview.example')), 0, 'send to an origin');
		eq(posted.join(','), 'https://preview.example|hi', 'posted');
		eq(env._ui_iframe_send(...arg(rt, '#nope'), ...arg(rt, 'hi'), ...arg(rt, 'https://preview.example')), -2, 'send to a missing iframe');
		eq(typeof env._ui_iframe_inject, 'undefined', 'env._ui_iframe_inject');
		eq(typeof env._ui_iframe_get_bounds, 'undefined', 'env._ui_iframe_get_bounds (gap UI-62)');
		eq(logs.error.filter((l) => l.includes('iframe')).length, 0, 'console errors: ' + logs.error.join(' | '));
	});

	await test('an error in start: shows the fallback of the page error boundaries', async () => {
		const { doc } = await boot('<div id="out"></div><section id="b" data-fallback="Something went wrong"><p>content</p></section>', startErrorWasm);
		const b = doc.querySelector('#b');
		eq(b.innerHTML, 'Something went wrong', 'boundary content');
		eq(b.classList.contains('cl-error'), true, 'cl-error class');
	});

	const navBody = '<main id="m"><a id="next" href="/next">n</a><a id="pdf" href="/report.pdf">p</a><a id="api" href="/api/data">a</a><a id="old" href="/old">o</a></main>';
	const navFetch = async (url) => {
		const html = (body) => ({ ok: true, status: 200, redirected: false, url, headers: new Map([['content-type', 'text/html; charset=utf-8']]), text: async () => body });
		if (url === '/next') return html('<html><body><main>NEXT</main></body></html>');
		if (url === '/old') return { ...html('<html><body><main>LOGIN</main></body></html>'), redirected: true, url: 'http://localhost/login' };
		if (url === '/api/data') return { ok: true, status: 200, redirected: false, url, headers: new Map([['content-type', 'application/json']]), text: async () => '{}' };
		throw new Error('unexpected ' + url);
	};
	const click = (el, init = {}) => {
		const ev = new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...init });
		el.dispatchEvent(ev);
		return ev;
	};

	await test('navigation leaves modified, non-primary and already-handled clicks to the browser', async () => {
		const { doc, fetches } = await boot(navBody, startErrorWasm, { fetch: navFetch });
		const link = doc.querySelector('#next');
		eq(click(link, { ctrlKey: true }).defaultPrevented, false, 'ctrl-click prevented');
		eq(click(link, { metaKey: true }).defaultPrevented, false, 'meta-click prevented');
		eq(click(link, { button: 1 }).defaultPrevented, false, 'middle click prevented');
		const handled = (e) => e.preventDefault();
		link.addEventListener('click', handled);
		click(link);
		link.removeEventListener('click', handled);
		await settle();
		eq(fetches.length, 0, 'fetches');
	});

	await test('navigation does not intercept links to files', async () => {
		const { doc, fetches } = await boot(navBody, startErrorWasm, { fetch: navFetch });
		eq(click(doc.querySelector('#pdf')).defaultPrevented, false, 'pdf link prevented');
		await settle();
		eq(fetches.length, 0, 'fetches');
	});

	await test('navigation swaps an HTML page in with one request; a redirect lands on its URL', async () => {
		const { win, doc, fetches, pushed } = await boot(navBody, startErrorWasm, { fetch: navFetch });
		eq(click(doc.querySelector('#next')).defaultPrevented, true, 'page link prevented');
		await wait(10);
		eq(doc.querySelector('#m').textContent, 'NEXT', 'main content');
		eq(fetches.join(','), '/next', 'requests');
		eq(pushed.join(','), '/next', 'history');
		doc.querySelector('#m').innerHTML = '<a id="old" href="/old">o</a>';
		click(doc.querySelector('#old'));
		await wait(10);
		eq(doc.querySelector('#m').textContent, 'LOGIN', 'redirected content');
		eq(pushed[pushed.length - 1], '/login', 'history after a redirect');
		eq(win.location.href, 'http://localhost/', 'no full navigation');
	});

	await test('navigation: data-reload and other targets are left to the browser; target="_self" is intercepted (UI-66)', async () => {
		const body = '<main id="m"><a id="reload" href="/next" data-reload>r</a><a id="blank" href="/next" target="_blank">b</a>' +
			'<a id="self" href="/next" target="_self">s</a><a id="ext" href="/next" cl-external>e</a></main>';
		const { doc, fetches } = await boot(body, startErrorWasm, { fetch: navFetch });
		eq(click(doc.querySelector('#reload')).defaultPrevented, false, 'data-reload prevented');
		eq(click(doc.querySelector('#blank')).defaultPrevented, false, '_blank prevented');
		await settle();
		eq(fetches.length, 0, 'fetches for opted-out links');
		eq(click(doc.querySelector('#self')).defaultPrevented, true, '_self intercepted');
		await wait(10);
		eq(doc.querySelector('#m').textContent, 'NEXT', 'main content');
	});

	await test('navigation: cl-transition names the element view-transition; each navigation runs in document.startViewTransition', async () => {
		const body = '<main id="m"><img id="hero" src="/a.jpg" data-cl-transition="hero-image"><a id="next" href="/hero">n</a></main>';
		const heroFetch = async (url) => ({ ok: true, status: 200, redirected: false, url, headers: new Map([['content-type', 'text/html']]),
			text: async () => '<html><body><main><img id="big" src="/b.jpg" data-cl-transition="hero-image"></main></body></html>' });
		const transitions = [];
		const { doc } = await boot(body, startErrorWasm, {
			fetch: heroFetch,
			setup: (w, d) => {
				d.startViewTransition = (update) => {
					transitions.push(d.querySelector('#hero') ? 'old-present' : 'old-gone');
					const done = Promise.resolve().then(update);
					return { updateCallbackDone: done, finished: done };
				};
			},
		});
		eq(doc.querySelector('#hero').style.viewTransitionName, 'hero-image', 'name on the current page');
		click(doc.querySelector('#next'));
		await wait(10);
		eq(transitions.join(','), 'old-present', 'one view transition, started before the swap');
		const big = doc.querySelector('#big');
		eq(big ? big.style.viewTransitionName : null, 'hero-image', 'name on the new page');
	});

	await test('a non-HTML answer is opened by the browser (no second request from the runtime)', async () => {
		const { win, doc, fetches } = await boot(navBody, startErrorWasm, { fetch: navFetch });
		click(doc.querySelector('#api'));
		await wait(10);
		eq(fetches.join(','), '/api/data', 'runtime requests');
		eq(win.location.href, '/api/data', 'location');
	});

	// A text/event-stream answer whose body the test writes to.
	function sseResponse(url, init) {
		let ctrl;
		const body = new ReadableStream({ start(c) { ctrl = c; } });
		const enc = new TextEncoder();
		const conn = { url, init, aborted: false, closed: false };
		if (init && init.signal) init.signal.addEventListener('abort', () => { conn.aborted = true; try { ctrl.error(new Error('aborted')); } catch (_) {} });
		conn.send = (text) => ctrl.enqueue(enc.encode(text));
		conn.end = () => { conn.closed = true; ctrl.close(); };
		conn.response = { ok: true, status: 200, headers: new Map([['content-type', 'text/event-stream']]), body };
		return conn;
	}

	await test('cl-stream: data replaces the content (made safe); named events are CustomEvents (cl-stream-<name> without a hyphen); reconnect after retry: with Last-Event-ID; cl-close ends it (UI-29)', async () => {
		const conns = [];
		const { doc } = await boot('<div id="feed" data-cl-stream="/api/feed">Loading</div>', startErrorWasm, {
			fetch: async (url, init) => { const c = sseResponse(url, init); conns.push(c); return c.response; },
		});
		const feed = doc.querySelector('#feed');
		const seen = [];
		feed.addEventListener('cl-stream-progress', (e) => seen.push('progress=' + e.detail));
		feed.addEventListener('job-done', (e) => seen.push('job-done=' + e.detail));
		await wait(5);
		eq(conns.length, 1, 'connected');
		eq(conns[0].init.headers.Accept, 'text/event-stream', 'Accept header');
		conns[0].send('retry: 5\n\nid: 7\ndata: <b onclick="alert(1)">one</b>\n\n');
		conns[0].send('event: progress\ndata: 50\n\nevent: job-done\ndata: ok\n\n');
		await wait(5);
		eq(feed.innerHTML, '<b>one</b>', 'content (onclick dropped)');
		eq(seen.join(','), 'progress=50,job-done=ok', 'named events');
		conns[0].end();
		await wait(30);
		eq(conns.length, 2, 'reconnected after the retry: interval');
		eq(conns[1].init.headers['Last-Event-ID'], '7', 'Last-Event-ID');
		conns[1].send('data: two\n\nevent: cl-close\ndata: end\n\n');
		await wait(30);
		eq(feed.innerHTML, 'two', 'second connection content');
		eq(conns[1].aborted, true, 'cl-close closed the connection');
		eq(conns.length, 2, 'no reconnect after cl-close');
	});

	await test('cl-stream: removing the element closes its stream', async () => {
		const conns = [];
		const { doc } = await boot('<section id="s"><div id="feed" data-cl-stream="/api/feed">Loading</div></section>', startErrorWasm, {
			fetch: async (url, init) => { const c = sseResponse(url, init); conns.push(c); return c.response; },
		});
		await wait(5);
		eq(conns.length, 1, 'connected');
		doc.querySelector('#s').removeChild(doc.querySelector('#feed'));
		await wait(10);
		eq(conns[0].aborted, true, 'stream closed on removal');
		await wait(20);
		eq(conns.length, 1, 'no reconnect');
	});

	await test('the WASM is instantiated only after the document is parsed (companion scripts first)', async () => {
		const booted = await boot('<div id="src">a</div><div id="num">1</div><div id="out"></div>', stringsWasm, { loading: true });
		await wait(20);
		if (booted.win.__cleanRuntime.getInstance) throw new Error('instantiated while the document was still loading');
		let called = false;
		booted.win.__cleanRuntime.registerEnv({ string_to_float: () => { called = true; return 7; } });
		booted.doc.readyState = 'interactive';
		booted.doc.dispatchEvent(new Event('DOMContentLoaded'));
		await booted.ready();
		eq(called, true, 'companion import used');
		// Changed in compiler 0.33.184: invalid text raises; onError gives the fallback.
		// "a".toNumber() is rejected inside the WASM before string_to_float is
		// called, so the companion only sees the valid "1" and the "a" falls back to 0.
		eq(booted.doc.querySelector('#out').textContent, 'X|7|0', '#out');
	});

	await test('background runs after start returns; later runs when read (HOST_BRIDGE.md §Async)', async () => {
		const { logs } = await boot('<div id="out"></div>', asyncWasm);
		const order = logs.log.filter((l) => /^(start|read|ran|describing)/.test(l));
		eq(order.join(' / '), 'start begins / describing value / read described value / start ends / ran task', 'console order');
		eq(logs.error.length, 0, 'errors: ' + logs.error.join(' | '));
	});

	await test('locale: t / tc from the page catalogs with pairs params; plurals from one locale; locale.set only for a loaded locale sets lang / dir, fires cl-locale-change and re-renders; formatting with the tag left out; "" fails', async () => {
		const catalogs = {
			en: { 'users.greeting': 'Hello, {name}!', 'users.count_zero': 'No users', 'users.count_one': 'One user', 'users.count_other': '{count} users', 'only.en': 'English only' },
			fr: { 'users.greeting': 'Bonjour, {name} !', 'users.count_one': '{count} utilisateur', 'users.count_other': '{count} utilisateurs' },
		};
		const { win, doc, logs } = await boot('<div id="out"></div><div id="err"></div><div id="fmt"></div>', localeWasm, {
			setup: (w, d) => {
				w.__CLEAN_I18N__ = catalogs;
				w.__CLEAN_I18N_FALLBACK__ = 'en';
				d.documentElement.lang = 'en';
			},
		});
		const out = () => doc.querySelector('#out').textContent;
		eq(out(), 'Hello, Ana!|No users|One user|5 users|English only|no.such.key|en', 'en ' + logs.error.join(' | '));
		const events = [];
		win.addEventListener('cl-locale-change', (e) => events.push(e.detail.locale));
		const ex = win.__cleanRuntime.getInstance().exports;
		ex.switchFr();
		// fr has no _zero: CLDR "one" for 0 in French, never the English text.
		eq(out(), 'Bonjour, Ana !|0 utilisateur|1 utilisateur|5 utilisateurs|English only|no.such.key|fr-CA', 'fr');
		eq(doc.documentElement.lang, 'fr-CA', 'lang');
		eq(doc.documentElement.dir, 'ltr', 'dir');
		eq(events.join(','), 'fr-CA', 'cl-locale-change');
		ex.switchUnknown();
		eq(doc.querySelector('#err').textContent, 'locale.set: no translations are loaded for "xx"', 'unknown locale raises');
		eq(doc.documentElement.lang, 'fr-CA', 'lang unchanged');
		ex.formats();
		const fmt = doc.querySelector('#fmt').textContent.split('|');
		eq(fmt[0].replace(/\s/g, ' '), '1 234,50', 'number in the active locale (fr-CA)');
		eq(fmt[1].replace(/\s/g, ' '), '50 %', 'percent');
		eq(fmt[2], '0.123', 'digits with an explicit tag');
		eq(fmt[3].replace(/\s/g, ' '), '1.299,00 €', 'EUR in de-DE');
		eq(fmt[4], '2 juin 2026', 'date in milliseconds, active locale');
		eq(fmt[5], 'empty tag fails', '"" is an error');
		eq(fmt[6], 'bad option fails', 'unknown option is an error');
	});

	console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
	fs.rmSync(WORK, { recursive: true, force: true });
	process.exit(failures.length ? 1 : 0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
