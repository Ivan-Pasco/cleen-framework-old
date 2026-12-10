/**
 * client-runtime.test.mjs — frame.client's browser bridges (runtime/bridge.js)
 * and the load: / form: / send: sections of a component, end to end in the
 * browser runtime (client library slice 5.6).
 *
 * Each fixture (fixtures/client_*.cln) is compiled for the browser with the
 * installed plugins; frame.ui's runtime/loader.js and this plugin's
 * runtime/bridge.js are loaded, in the page order (loader first), into a
 * minimal DOM (frame.ui/scripts/lib/dom_shim.mjs). fetch is answered from a
 * table and every request is recorded, so the tests read the URL and body
 * the generated code sends and the state its callbacks see.
 *
 * Compiler: $CLEEN_CLN, else ~/.cleen/bin/cln.
 * Exit 0 if all tests pass, 1 otherwise.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGINS = path.resolve(HERE, '..', '..', '..');
const { createWindow, Event, CustomEvent, MutationObserver, MouseEvent, DOMParser } = await import(path.join(PLUGINS, 'frame.ui', 'scripts', 'lib', 'dom_shim.mjs'));
const LOADER = path.join(PLUGINS, 'frame.ui', 'runtime', 'loader.js');
const BRIDGE = path.join(HERE, '..', 'bridge.js');
const CLN = process.env.CLEEN_CLN || path.join(os.homedir(), '.cleen', 'bin', 'cln');
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-client-runtime-'));

function compile(name) {
	const out = path.join(WORK, name + '.wasm');
	try {
		execFileSync(CLN, ['compile', path.join(HERE, 'fixtures', name + '.cln'), '-o', out, '--target', 'browser'], { cwd: WORK, stdio: 'pipe' });
	} catch (err) {
		throw new Error('compile failed: ' + name + '\n' + String(err.stdout || '') + String(err.stderr || ''));
	}
	return fs.readFileSync(out);
}

class TestFile {
	constructor(name) { this.name = name; }
}

// FormData over the shim's form controls: [name, value] in document order,
// a file input contributing the File objects in its `files`. Without a form
// it starts empty and takes append().
class ShimFormData {
	constructor(form) {
		this.entries = [];
		if (!form) return;
		for (const el of form.querySelectorAll('[name]')) {
			const name = el.getAttribute('name');
			if (el.getAttribute('type') === 'file') {
				for (const f of el.files || []) this.entries.push([name, f]);
			} else {
				this.entries.push([name, el.value]);
			}
		}
	}
	append(name, value) { this.entries.push([name, value]); }
	forEach(fn) { for (const [k, v] of this.entries) fn(v, k); }
}

// WebSocket / EventSource stand-ins the tests drive by hand.
const sockets = [];
class FakeWebSocket {
	constructor(url) { this.url = url; this.readyState = 0; this.sent = []; this.listeners = {}; sockets.push(this); }
	addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
	fire(type, e) { for (const fn of this.listeners[type] || []) fn(e || {}); }
	open() { this.readyState = 1; this.fire('open'); }
	receive(data) { this.fire('message', { data }); }
	send(data) { this.sent.push(data); }
	close(code, reason) { this.readyState = 3; this.fire('close', { code: code || 1000, reason: reason || '' }); }
}
const sources = [];
class FakeEventSource {
	constructor(url) { this.url = url; this.readyState = 1; this.listeners = {}; sources.push(this); }
	addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); }
	emit(type, data) { if (this.readyState === 2) return; for (const fn of this.listeners[type] || []) fn({ data }); }
	close() { this.readyState = 2; }
}

async function boot(bodyHtml, wasmBytes, responses, search) {
	const win = createWindow(bodyHtml);
	if (search) {
		win.location.search = search;
		win.location.href = 'http://localhost/' + search;
	}
	const doc = win.document;
	const script = doc.createElement('script');
	script.setAttribute('data-wasm', 'frontend.wasm');
	doc.currentScript = script;
	const errors = [];
	const requests = [];
	const sandbox = {
		window: win,
		document: doc,
		console: { error: (...a) => errors.push(a.map(String).join(' ')), warn: () => {}, log: () => {}, info: () => {}, debug: () => {} },
		fetch: async (url, init) => {
			if (url === 'frontend.wasm') {
				return { ok: true, arrayBuffer: async () => wasmBytes.buffer.slice(wasmBytes.byteOffset, wasmBytes.byteOffset + wasmBytes.byteLength) };
			}
			requests.push({ url, method: init && init.method, body: init && init.body, headers: (init && init.headers) || {} });
			const r = responses[url] || { status: 404, body: '{"error":"not found"}' };
			if (r.fail) throw new TypeError(r.fail);
			return { status: r.status, ok: r.status >= 200 && r.status < 300, text: async () => r.body, headers: new Map(Object.entries(Object.assign({ 'content-type': 'application/json' }, r.headers || {}))) };
		},
		FormData: ShimFormData,
		File: TestFile,
		AbortController,
		WebAssembly,
		DOMParser,
		TextEncoder,
		TextDecoder,
		setTimeout,
		clearTimeout,
		queueMicrotask,
		MutationObserver,
		Event,
		CustomEvent,
		MouseEvent,
		WebSocket: FakeWebSocket,
		EventSource: FakeEventSource,
		URL,
		URLSearchParams,
	};
	vm.createContext(sandbox);
	vm.runInContext(fs.readFileSync(LOADER, 'utf8'), sandbox, { filename: 'loader.js' });
	vm.runInContext(fs.readFileSync(BRIDGE, 'utf8'), sandbox, { filename: 'frame-client.js' });
	for (let i = 0; i < 200 && !(win.__cleanRuntime && win.__cleanRuntime.getInstance); i++) {
		await new Promise((r) => setTimeout(r, 5));
	}
	if (!(win.__cleanRuntime && win.__cleanRuntime.getInstance)) throw new Error('loader did not finish: ' + errors.join('\n'));
	await wait(20);
	return { win, doc, errors, requests, exports: win.__cleanRuntime.getInstance().exports };
}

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
const text = (doc, sel) => doc.querySelector(sel).textContent;

async function main() {
	console.log('frame.client runtime:');

	await test('api: text, data(), status, header; headers argument; a 404 is a response; no response runs onError: or raises at the first read', async () => {
		const { doc, requests, errors } = await boot('<div id="out"></div>', compile('client_api'), {
			'/api/user': { status: 200, body: '{"name":"Ann"}', headers: { 'x-id': '7' } },
			'/api/missing': { status: 404, body: '{"ok":false,"err":{"code":"NOT_FOUND","message":"no such post"}}' },
			'/api/offline': { fail: 'Failed to fetch' },
			'/api/down': { fail: 'Network down' },
		});
		await wait(30);
		const user = requests.find((r) => r.url === '/api/user');
		eq(user.method, 'GET', 'GET method');
		eq(user.headers.Authorization, 'Bearer t1', 'headers argument sent');
		eq(requests.find((r) => r.url === '/api/missing').method, 'DELETE', 'DELETE method');
		const down = requests.find((r) => r.url === '/api/down');
		eq(down.body, '{}', 'POST body');
		eq(down.headers['Content-Type'], 'application/json', 'JSON content type');
		const entries = text(doc, '#out').split(';').filter((e) => e !== '').sort();
		eq(entries.join(' | '), [
			'before read',
			'missing ok=false status=404 error=no such post',
			'offline: Failed to fetch',
			'read raised, ok=false',
			'user 200 Ann 7 {"name":"Ann"}',
		].join(' | '), 'log ' + errors.join(' / '));
	});

	await test('api.upload: the files of a file input, every field of a form, one field, and a wrong element', async () => {
		const page = '<input id="avatar" type="file" name="avatar"><form id="profile"><input name="title" value="t"><input id="doc" type="file" name="doc"></form><div id="out"></div>';
		const ok = { status: 201, body: '{}' };
		const { doc, requests, exports } = await boot(page, compile('client_upload'), { '/api/avatar': ok, '/api/profile': ok });
		doc.querySelector('#avatar').files = [new TestFile('me.png')];
		doc.querySelector('#doc').files = [new TestFile('cv.pdf')];
		exports.sendAvatar();
		exports.sendNamed();
		exports.sendForm();
		exports.sendField();
		exports.sendWrong();
		await wait(30);
		const bodies = requests.map((r) => r.body.entries.map(([k, v]) => k + '=' + (v instanceof TestFile ? v.name : v)).join(','));
		eq(bodies.join(' | '), 'avatar=me.png | picture=me.png | title=t,doc=cv.pdf | doc=cv.pdf', 'multipart bodies');
		eq(requests[2].headers['X-Token'], 'k', 'headers argument');
		eq(requests[2].headers['Content-Type'], undefined, 'multipart content type left to the browser');
		eq(requests.every((r) => r.method === 'POST'), true, 'POST');
		const entries = text(doc, '#out').split(';').filter((e) => e !== '').sort();
		eq(entries.join(' | '), 'avatar 201 | field 201 | form 201 | named 201 | wrong: api.upload: "#out" is not a file input or a form (wrong-element)', 'log');
	});

	await test('live.client: one connection per URL, handlers get the message, close code and reason; send to a closed URL raises', async () => {
		sockets.length = 0;
		sources.length = 0;
		const { doc, exports, errors } = await boot('<div id="out"></div>', compile('client_live'), {});
		eq(sockets.length, 1, 'one socket');
		eq(sockets[0].url, 'ws://localhost/ws/chat', 'relative URL made absolute');
		sockets[0].open();
		sockets[0].receive('hi');
		eq(sockets[0].sent.join(','), 'echo hi', 'send in the handler');
		exports.sendNowhere();
		sockets[0].close(4001, 'bye');
		exports.reconnectChat();
		await wait(30);
		eq(sockets.length, 2, 'reconnect opens a new socket');
		eq(text(doc, '#out'), 'chat hi connected=true;send failed: live.client.send: the connection to /ws/other is not open;closed 4001 bye connected=false;', '#out ' + errors.join(' / '));
	});

	await test('stream.client: unnamed and named events reach their handlers; isOpen and close', async () => {
		sockets.length = 0;
		sources.length = 0;
		const { doc } = await boot('<div id="out"></div>', compile('client_live'), {});
		eq(sources.length, 1, 'one event source');
		eq(sources[0].url, '/api/feed', 'url');
		sources[0].emit('message', 'tick 1');
		sources[0].emit('done', 'all');
		sources[0].emit('message', 'after close');
		eq(text(doc, '#out'), 'feed tick 1;done all open=true;closed=false;', '#out');
	});

	await test('component: load: runs on mount, the handlers get the body; send: sends the listed state as JSON with a percent-encoded URL; form: posts its fields; each response renders the component again', async () => {
		const island = "<div data-island='posts-panel' data-client='on'></div>";
		const { doc, requests, errors } = await boot(island, compile('client_component'), {
			'/api/posts': { status: 200, body: '["p1"]' },
			'/api/posts/a%2Fb/like': { status: 409, body: '{"error":"already liked"}' },
			'/api/notes': { status: 201, body: '{"id":3}' },
		});
		await wait(30);
		const q = (sel) => doc.querySelector('[data-island] ' + sel).textContent;
		eq(requests[0] && requests[0].url, '/api/posts', 'load on mount ' + errors.join(' / '));
		eq(q('.loading'), 'false', 'postsLoading');
		eq(q('.data'), '["p1"]', 'postsData');
		eq(q('.seen'), 'loaded ["p1"];', 'onSuccess got the body');
		doc.querySelector('[data-island] .like').dispatchEvent(new MouseEvent('click', { bubbles: true }));
		await wait(30);
		const like = requests.find((r) => r.url.startsWith('/api/posts/'));
		eq(like.url, '/api/posts/a%2Fb/like', 'placeholder percent-encoded');
		eq(like.method, 'PATCH', 'method');
		eq(like.body, '{"title":"T \\"q\\"","done":true}', 'body with the state\'s own types');
		eq(q('.like-error'), 'already liked', 'likeError from the response');
		eq(q('.pending'), 'false', 'likePending cleared');
		doc.querySelector('[data-island] .save').dispatchEvent(new MouseEvent('click', { bubbles: true }));
		await wait(30);
		const note = requests.find((r) => r.url === '/api/notes');
		eq(note.method, 'POST', 'form method');
		eq(note.body, '{"body":"","author":""}', 'form fields');
		eq(q('.seen'), 'loaded ["p1"];like failed already liked;saved {"id":3};', 'handlers in order');
	});

	await test('a response handler that fails runs once and is reported', async () => {
		const { doc, errors } = await boot('<div id="out"></div>', compile('client_handler_throw'), { '/api/ping': { status: 200, body: '{}' } });
		await wait(20);
		eq(text(doc, '#out'), 'pinged;', '#out');
		if (!errors.some((e) => e.includes('failed'))) throw new Error('failure not reported: ' + errors.join(' | '));
	});

	await test('later: parameters and locals stay in scope, a while loop waits each time, each response is its own', async () => {
		const { doc, requests } = await boot('<div id="out"></div>', compile('client_later'), {
			'/api/a': { status: 200, body: 'A' },
			'/api/b': { status: 200, body: 'B' },
			'/api/x': { status: 200, body: 'X' },
		});
		await wait(50);
		eq(requests.length, 6, 'requests (two loads, three iterations, two requests each)');
		const entries = text(doc, '#out').split(';').filter((e) => e !== '').sort().join(',');
		eq(entries, 'a-A+X,a-A+X,b-B+X', 'log');
	});

	console.log('\n' + passed + ' passed, ' + failures.length + ' failed');
	fs.rmSync(WORK, { recursive: true, force: true });
	process.exit(failures.length ? 1 : 0);
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
