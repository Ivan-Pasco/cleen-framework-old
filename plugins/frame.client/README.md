# frame.client

Client-side communication plugin for Clean Language (2.0.0, client library slice 5.6). Provides HTTP requests, WebSocket connections and server-sent event streams in the browser, and the `load:`, `form:` and `send:` sections of a component.

## Namespaces

| Namespace | Protocol | Purpose |
|-----------|----------|---------|
| `api.*` | HTTP | Requests and their responses |
| `live.client.*` | WebSocket | Two-way connections, one per URL |
| `stream.client.*` | SSE | Server-push event streams, one per URL |

## Requests

A request is the started value of a `later` line; the lines after it run when the response has arrived, and the response is read on the variable. A plain call (`api.get(url)` on its own) is a compile error.

```clean
libraries: ui, client

start:
	integer s = ui.onEvent("#load-btn", "click", "loadUser")

functions:
	void loadUser()
		later ApiResponse res = start api.get("/api/users/1", {Authorization: "Bearer " + token}) onError:
			integer s = ui.updateElement("#user-name", "No connection: " + error)
			return
		if res.ok
			string name = res.data().name.asString() onError "?"
			integer s = ui.updateElement("#user-name", name)
		else
			integer s = ui.updateElement("#user-name", "Could not load the user: " + res.error)
```

| Request | Description |
|---------|-------------|
| `api.get(url, headers = {})` | GET |
| `api.post(url, body, headers = {})` | POST with a text body (JSON unless a `Content-Type` header says otherwise) |
| `api.put(url, body, headers = {})` | PUT |
| `api.patch(url, body, headers = {})` | PATCH |
| `api.delete(url, headers = {})` | DELETE |
| `api.upload(url, selector, field = "", headers = {})` | The files of a file input, or every field of a form, as `multipart/form-data` |

`headers` is `pairs<string, string>`. There is no hidden request state: no "next request" header, timeout or stored credential.

### Response (on the `later` variable)

| Member | Description |
|--------|-------------|
| `res.ok` | `true` for a 2xx status |
| `res.status` | HTTP status code |
| `res.text` | Body as text |
| `res.error` | `""` for 2xx; otherwise the message the server sent (`err.message`, `error` or `message` of a JSON body), else `HTTP <status>` |
| `res.data()` | The body parsed as JSON (`any`, read with `.asX()`) |
| `res.header(name)` | A response header (case-insensitive), until the next `later` |

Any HTTP status is a response. No response at all (network, DNS, CORS, an `api.upload` selector that is neither a file input nor a form) is a failure: an `onError:` block on the `later` line runs instead of the lines after it, with `error` holding the reason; without one, the first read of the response raises it.

## Component Sections

```clean
component TaskPanel:
	client = "on"

	load: "/api/tasks" as tasks
		onSuccess = tasksLoaded

	form: "/api/tasks" as task
		method = "POST"
		fields = [title, note]
		rules = TaskRules
		onError = taskFailed

	send: "/api/tasks/{taskId}/archive" as archive
		method = "PATCH"
		body = [reason]
```

- `load:` — state `<name>Loading` (true), `<name>Error`, `<name>Data` (the body text) and `load<Name>()`, called from `onMount()`. Method GET (default) or POST.
- `form:` — one text state per field, `<name>Submitting`, `<name>FormError`, `<name>FormSuccess`, with `rules` also `<name>Errors` (`pairs<string, string>`, the first message of each failing field), and the event handler `submit<Name>()`: it checks the rules first, then sends the fields as a JSON object (GET / DELETE: as query parameters).
- `send:` — state `<name>Pending`, `<name>Success`, `<name>Error` and the event handler `<name>()`; `body = [a, b]` sends that state as JSON with its own types.
- `onSuccess` handlers take the response body (`void h(string response)`), `onError` handlers the message (`void h(string message)`); both must be methods of the component (FRAME-UI-E033). Names are written bare.
- `{name}` in a URL is a name in scope, percent-encoded.
- frame.ui writes the code of these sections; at the top level of a file they are FRAME-CLIENT-E206. After a response handler runs, the browser renders the component again.

## Live Functions (WebSocket)

| Function | Description |
|----------|-------------|
| `live.client.connect(url)` | Open the connection of `url` (one per URL) |
| `live.client.disconnect(url)` | Close it |
| `live.client.send(url, message)` | Send a text message; raises when the connection is not open |
| `live.client.onMessage(url, "handler")` | `void handler(string message)` for each message |
| `live.client.onClose(url, "handler")` | `void handler(integer code, string reason)` when it closes |
| `live.client.isConnected(url)` | `true` while open |
| `live.client.reconnect(url, delayMs)` | Connect again after `delayMs` milliseconds |

## Stream Functions (SSE)

| Function | Description |
|----------|-------------|
| `stream.client.open(url)` | Open the event stream of `url` (the browser reconnects by itself) |
| `stream.client.close(url)` | Close it |
| `stream.client.onMessage(url, "handler")` | `void handler(string data)` for each unnamed event |
| `stream.client.on(url, eventName, "handler")` | `void handler(string data)` for each event named `eventName` |
| `stream.client.isOpen(url)` | `true` while open |

Handler names are checked at compile time (FRAME-CLIENT-E204 unknown, E205 wrong parameters). A handler may be a method of a hydrated component; it runs on the instance that registered it.

## Form Helpers

Form reading helpers are in **frame.ui** (not frame.client), since reading DOM inputs is a UI operation: `ui.inputValue(selector)`, `ui.formJson(selector)` (send with `api.post`), `ui.formData(selector)`, `ui.checked(selector)`, `ui.setInput(selector, value)`.

## Runtime Architecture

`src/main.cln` (built to `plugin.wasm`) emits one helper per library function; each calls one bridge. The browser side of the bridges is `runtime/bridge.js`: the build writes it next to the output as the `frame-client.js` artifact, clean-server serves it at `/frame-client.js`, and frame.ui adds it to the pages that load the browser runtime, right after the loader:

```html
<script src="/loader.js" data-wasm="/frontend.wasm"></script>
<script src="/frame-client.js"></script>
```

The bridges are declared for the server too, because components are rendered there; clean-server links stubs that answer 0, and the helpers raise "<name> runs in the browser only".

Tests: `runtime/tests/client-runtime.test.mjs` (browser runtime) and `tests/test_expand.cln` (run by `scripts/test-plugins.sh`).

## Specification

Grammar: `foundation/spec/framework/grammar/frame-client.ebnf`. Prose: `foundation/docs/framework/plugins/client.md`, `foundation/docs/libraries/client.md`.
