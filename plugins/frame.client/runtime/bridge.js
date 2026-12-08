// Frame Client Bridge
// Registers the api.*, live.client.* and stream.client.* bridge functions
// into __cleanRuntime.
// Version: 2.0.0 (client library slice 5.6)
//
// Served as /frame-client.js (plugin.toml [[artifacts]]). Load it AFTER
// frame.ui's loader.js: loader.js defines window.__cleanRuntime when it
// starts and instantiates the WASM only once the document has been parsed,
// so the functions registered here are in its imports. This file does NOT
// load WASM -- it only registers bridge functions.
//
// Requests. A module compiled with `later ApiResponse r = start api.get(..)`
// exports __later_entry() (the name of the response handler) and
// __later_token() (the token under which the compiler stored the variables
// the `later` keeps in scope); both are read when the request starts. The
// handler runs once, with the response readable through _api_ok,
// _api_status, _api_text, _api_error and _api_responseHeader. Any HTTP
// status is a response; no response at all (network, CORS, a bad upload
// element) runs the handler with status 0 and the reason in _api_error, which
// the compiled code raises as a failure (gap CLI-05).
//
// Components. A request, connection handler or stream handler started while
// frame.ui runs code of a hydrated component (onMount, an event handler)
// runs its handler on that component again, and the component is rendered
// again afterwards, so its state changes show (frame.ui's runInIsland /
// refreshIsland).
//
// Every bridge answers 1 when it did its work. The server links stubs that
// answer 0; the library's helpers raise "<name> runs in the browser only" on
// that answer.

(function() {
	const rt = window.__cleanRuntime;
	if (!rt) {
		console.error('frame.client: __cleanRuntime not found. Ensure loader.js defines it before bridge.js runs.');
		return;
	}

	const exportsOf = () => rt.getInstance().exports;
	const text = (ptr, len) => rt.readString(ptr, len);

	// A length-prefixed string returned by an export: [u32 length][bytes].
	function readExportString(ptr) {
		const p = Number(ptr);
		if (!p) return '';
		const buffer = rt.getMemory().buffer;
		const len = new DataView(buffer).getUint32(p, true);
		return new TextDecoder().decode(new Uint8Array(buffer, p + 4, len));
	}

	function laterToken() {
		const fn = exportsOf().__later_token;
		return typeof fn === 'function' ? Number(fn()) : 0;
	}

	function laterEntry() {
		const fn = exportsOf().__later_entry;
		return typeof fn === 'function' ? readExportString(fn()) : '';
	}

	// The hydrated component whose code is running, if any (frame.ui).
	function currentIsland() {
		return typeof rt.currentIsland === 'function' ? rt.currentIsland() : null;
	}

	function inIsland(island, fn) {
		if (island && typeof rt.runInIsland === 'function') return rt.runInIsland(island, fn);
		return fn();
	}

	function refresh(island) {
		if (island && typeof rt.refreshIsland === 'function') rt.refreshIsland(island);
	}

	// Run the exported handler `name` once with `args`, inside `island`, then
	// render the island again. A failure inside the handler is reported here.
	function callHandler(name, context, island, args) {
		const fn = exportsOf()[name];
		if (typeof fn !== 'function') {
			console.error('[frame.client] ' + context + ' handler export "' + name + '" not found. Declare it as a function of your Clean source.');
			return;
		}
		try {
			inIsland(island, () => fn(...args));
		} catch (err) {
			console.error('[frame.client] ' + context + ' handler "' + name + '" failed: ' + (err && err.message ? err.message : String(err)));
		}
		refresh(island);
	}

	function hasHeader(headers, name) {
		const lower = name.toLowerCase();
		return Object.keys(headers).some((k) => k.toLowerCase() === lower);
	}

	function parseHeaders(json) {
		try {
			const h = JSON.parse(json || '{}');
			if (h && typeof h === 'object' && !Array.isArray(h)) {
				const out = {};
				for (const k of Object.keys(h)) out[k] = String(h[k]);
				return out;
			}
		} catch (_) { /* the compiled code always sends a JSON object */ }
		return {};
	}

	// The message of a non-2xx response: the server's error text when the
	// body is a JSON error envelope, else "HTTP <status>".
	function errorMessage(status, statusText, body) {
		try {
			const d = JSON.parse(body);
			if (d && typeof d === 'object') {
				if (d.err && typeof d.err.message === 'string' && d.err.message) return d.err.message;
				if (typeof d.error === 'string' && d.error) return d.error;
				if (d.error && typeof d.error.message === 'string' && d.error.message) return d.error.message;
				if (typeof d.message === 'string' && d.message) return d.message;
			}
		} catch (_) { /* not JSON */ }
		return 'HTTP ' + status + (statusText ? ' ' + statusText : '');
	}

	// ========== API: the response being handled ==========

	let current = null;

	function respond(entry, token, island, response) {
		const previous = current;
		current = response;
		try {
			callHandler(entry, 'api', island, [token]);
		} finally {
			current = previous;
		}
	}

	function noResponse(entry, token, island, message) {
		respond(entry, token, island, { status: 0, ok: false, text: '', error: message || 'no response', headers: {} });
	}

	function startRequest(method, url, body, headersJson) {
		const entry = laterEntry();
		const token = laterToken();
		const island = currentIsland();
		const headers = parseHeaders(headersJson);
		const options = { method, headers };
		if (body !== null && body !== undefined) {
			options.body = body;
			// A FormData body carries its own multipart content type.
			const isFormData = typeof FormData !== 'undefined' && body instanceof FormData;
			if (!isFormData && !hasHeader(headers, 'Content-Type')) headers['Content-Type'] = 'application/json';
		}
		if (!hasHeader(headers, 'Accept')) headers['Accept'] = 'application/json';
		let request;
		try {
			request = fetch(url, options);
		} catch (err) {
			queueMicrotask(() => noResponse(entry, token, island, err && err.message ? err.message : String(err)));
			return 1;
		}
		request
			.then((resp) => resp.text().then((body) => ({ resp, body })))
			.then(({ resp, body }) => {
				const headers = {};
				if (resp.headers && typeof resp.headers.forEach === 'function') {
					resp.headers.forEach((v, k) => { headers[String(k).toLowerCase()] = v; });
				}
				respond(entry, token, island, {
					status: resp.status,
					ok: resp.ok,
					text: body,
					error: resp.ok ? '' : errorMessage(resp.status, resp.statusText, body),
					headers,
				});
			}, (err) => noResponse(entry, token, island, err && err.message ? err.message : String(err)));
		// The lines before the `later` may have changed the component's
		// state (a pending flag): show it once the handler has returned.
		if (island) queueMicrotask(() => refresh(island));
		return 1;
	}

	// A request that cannot be sent: its handler runs with no response.
	function failRequest(message) {
		const entry = laterEntry();
		const token = laterToken();
		const island = currentIsland();
		queueMicrotask(() => noResponse(entry, token, island, message));
		return 1;
	}

	const isFile = (v) => typeof File !== 'undefined' && v instanceof File;

	// The multipart body of api.upload: the files of a file input (under
	// `field`, else the input's name), or every field of a form (only the
	// files of `field` when it is given).
	function uploadBody(selector, field) {
		const el = document.querySelector(selector);
		if (!el) return { problem: 'api.upload: no element matches "' + selector + '"' };
		const tag = String(el.tagName || '').toLowerCase();
		if (tag === 'form') {
			const all = new FormData(el);
			if (!field) return { data: all };
			const data = new FormData();
			all.forEach((v, k) => { if (k === field && isFile(v)) data.append(k, v); });
			return { data };
		}
		if (tag === 'input' && String(el.getAttribute('type') || '').toLowerCase() === 'file') {
			const data = new FormData();
			const name = field || el.getAttribute('name') || 'file';
			for (const f of Array.from(el.files || [])) data.append(name, f);
			return { data };
		}
		return { problem: 'api.upload: "' + selector + '" is not a file input or a form (wrong-element)' };
	}

	// ========== live.client: one WebSocket per URL ==========

	const lives = new Map();

	function liveRecord(url) {
		let rec = lives.get(url);
		if (!rec) {
			rec = { ws: null, onMessage: null, onClose: null, messageIsland: null, closeIsland: null, timer: null };
			lives.set(url, rec);
		}
		return rec;
	}

	function socketUrl(url) {
		if (/^wss?:\/\//i.test(url)) return url;
		if (/^https?:\/\//i.test(url)) return url.replace(/^http/i, 'ws');
		const loc = window.location || {};
		const scheme = loc.protocol === 'https:' ? 'wss://' : 'ws://';
		return scheme + (loc.host || 'localhost') + (url.startsWith('/') ? url : '/' + url);
	}

	function openLive(url, rec) {
		if (rec.ws && (rec.ws.readyState === 0 || rec.ws.readyState === 1)) return;
		let ws;
		try {
			ws = new WebSocket(socketUrl(url));
		} catch (err) {
			console.error('[frame.client] live connection to ' + url + ' failed: ' + (err && err.message ? err.message : String(err)));
			return;
		}
		rec.ws = ws;
		ws.addEventListener('message', (e) => {
			if (rec.onMessage) callHandler(rec.onMessage, 'live.client.onMessage', rec.messageIsland, [rt.writeString(typeof e.data === 'string' ? e.data : '')]);
		});
		ws.addEventListener('close', (e) => {
			if (rec.ws === ws) rec.ws = null;
			if (rec.onClose) callHandler(rec.onClose, 'live.client.onClose', rec.closeIsland, [e && e.code ? e.code : 0, rt.writeString((e && e.reason) || '')]);
		});
		ws.addEventListener('error', () => {
			console.error('[frame.client] live connection to ' + url + ' reported an error');
		});
	}

	// ========== stream.client: one EventSource per URL ==========

	const streams = new Map();

	function streamRecord(url) {
		let rec = streams.get(url);
		if (!rec) {
			rec = { source: null, onMessage: null, messageIsland: null, named: new Map(), attached: new Set() };
			streams.set(url, rec);
		}
		return rec;
	}

	function attachNamed(rec, eventName) {
		if (!rec.source || rec.attached.has(eventName)) return;
		rec.attached.add(eventName);
		rec.source.addEventListener(eventName, (e) => {
			const h = rec.named.get(eventName);
			if (h) callHandler(h.handler, 'stream.client.on ' + eventName, h.island, [rt.writeString((e && e.data) || '')]);
		});
	}

	// ========== Register All Bridge Functions ==========

	rt.registerEnv({

		// ========== API: HTTP Requests ==========

		_api_request: (mPtr, mLen, urlPtr, urlLen, bPtr, bLen, hPtr, hLen) => {
			const method = text(mPtr, mLen).toUpperCase();
			const body = method === 'GET' || method === 'DELETE' ? null : text(bPtr, bLen);
			return startRequest(method, text(urlPtr, urlLen), body, text(hPtr, hLen));
		},

		_api_send_files: (urlPtr, urlLen, selPtr, selLen, fieldPtr, fieldLen, hPtr, hLen) => {
			const body = uploadBody(text(selPtr, selLen), text(fieldPtr, fieldLen));
			if (body.problem) {
				console.error('[frame.client] ' + body.problem);
				return failRequest(body.problem);
			}
			return startRequest('POST', text(urlPtr, urlLen), body.data, text(hPtr, hLen));
		},

		// ========== API: the response being handled ==========

		_api_ok: () => (current && current.ok ? 1 : 0),
		_api_status: () => (current ? current.status : 0),
		_api_text: () => rt.writeString(current ? current.text : ''),
		_api_error: () => rt.writeString(current ? current.error : 'no response'),
		_api_responseHeader: (namePtr, nameLen) => {
			if (!current) return rt.writeString('');
			const name = text(namePtr, nameLen).toLowerCase();
			return rt.writeString(current.headers[name] || '');
		},

		// ========== live.client ==========

		_live_connect: (urlPtr, urlLen) => {
			const url = text(urlPtr, urlLen);
			const rec = liveRecord(url);
			if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
			openLive(url, rec);
			return 1;
		},

		_live_disconnect: (urlPtr, urlLen) => {
			const rec = lives.get(text(urlPtr, urlLen));
			if (rec) {
				if (rec.timer) { clearTimeout(rec.timer); rec.timer = null; }
				if (rec.ws) rec.ws.close();
			}
			return 1;
		},

		_live_send: (urlPtr, urlLen, msgPtr, msgLen) => {
			const rec = lives.get(text(urlPtr, urlLen));
			if (!rec || !rec.ws || rec.ws.readyState !== 1) return 2;
			rec.ws.send(text(msgPtr, msgLen));
			return 1;
		},

		_live_on_message: (urlPtr, urlLen, hPtr, hLen) => {
			const rec = liveRecord(text(urlPtr, urlLen));
			rec.onMessage = text(hPtr, hLen);
			rec.messageIsland = currentIsland();
			return 1;
		},

		_live_on_close: (urlPtr, urlLen, hPtr, hLen) => {
			const rec = liveRecord(text(urlPtr, urlLen));
			rec.onClose = text(hPtr, hLen);
			rec.closeIsland = currentIsland();
			return 1;
		},

		_live_is_connected: (urlPtr, urlLen) => {
			const rec = lives.get(text(urlPtr, urlLen));
			return rec && rec.ws && rec.ws.readyState === 1 ? 1 : 0;
		},

		_live_reconnect: (urlPtr, urlLen, delay) => {
			const url = text(urlPtr, urlLen);
			const rec = liveRecord(url);
			if (rec.timer) clearTimeout(rec.timer);
			rec.timer = setTimeout(() => {
				rec.timer = null;
				if (rec.ws) {
					const old = rec.ws;
					rec.ws = null;
					old.close();
				}
				openLive(url, rec);
			}, Math.max(0, Number(delay)));
			return 1;
		},

		// ========== stream.client ==========

		_stream_open: (urlPtr, urlLen) => {
			const url = text(urlPtr, urlLen);
			const rec = streamRecord(url);
			if (rec.source && rec.source.readyState !== 2) return 1;
			let source;
			try {
				source = new EventSource(url);
			} catch (err) {
				console.error('[frame.client] event stream ' + url + ' failed: ' + (err && err.message ? err.message : String(err)));
				return 1;
			}
			rec.source = source;
			rec.attached = new Set();
			source.addEventListener('message', (e) => {
				if (rec.onMessage) callHandler(rec.onMessage, 'stream.client.onMessage', rec.messageIsland, [rt.writeString((e && e.data) || '')]);
			});
			for (const eventName of rec.named.keys()) attachNamed(rec, eventName);
			return 1;
		},

		_stream_close: (urlPtr, urlLen) => {
			const rec = streams.get(text(urlPtr, urlLen));
			if (rec && rec.source) {
				rec.source.close();
				rec.source = null;
			}
			return 1;
		},

		_stream_on_message: (urlPtr, urlLen, hPtr, hLen) => {
			const rec = streamRecord(text(urlPtr, urlLen));
			rec.onMessage = text(hPtr, hLen);
			rec.messageIsland = currentIsland();
			return 1;
		},

		_stream_on: (urlPtr, urlLen, evPtr, evLen, hPtr, hLen) => {
			const rec = streamRecord(text(urlPtr, urlLen));
			const eventName = text(evPtr, evLen);
			rec.named.set(eventName, { handler: text(hPtr, hLen), island: currentIsland() });
			attachNamed(rec, eventName);
			return 1;
		},

		_stream_is_open: (urlPtr, urlLen) => {
			const rec = streams.get(text(urlPtr, urlLen));
			return rec && rec.source && rec.source.readyState === 1 ? 1 : 0;
		},
	});
})();
