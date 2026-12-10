# Frame UI Runtime

This directory contains the browser runtime for Frame UI applications.

## Files

- `shell.html` - HTML template that hosts the application
- `loader.js` - WASM loader with plugin-extensible bridge (v3.0)

## Architecture: Plugin-Extensible Runtime

The loader uses a **shared runtime pattern** that allows multiple plugins to contribute bridge functions to a single WASM instance.

### Load Order

```html
<script src="loader.js" data-wasm="app.wasm"></script>  <!-- frame.ui (always first) -->
<script src="frame-client.js"></script>                 <!-- frame.client (optional) -->
```

frame.ui writes both tags into an HTML entry page that loads the runtime when the build includes frame.client (`frame-client.js` is frame.client's `runtime/bridge.js`, emitted as a build artifact and served at `/frame-client.js`).

### How It Works

1. `loader.js` creates `window.__cleanRuntime` (with `registerEnv()`) as soon as it runs
2. Companion runtimes after it (e.g. `frame-client.js`) register their bridge functions via `registerEnv()`
3. `loader.js` waits until the document is parsed (so every companion has run), merges the registered functions into its own and instantiates the WASM
5. Calls `_start()` -- the WASM module registers event handlers
6. Events dispatch to named handler functions via internal indices

### Shared Runtime API (`window.__cleanRuntime`)

| Method | Description |
|--------|-------------|
| `readString(ptr, len)` | Read string from WASM memory |
| `writeString(str)` | Write string to WASM memory, returns pointer |
| `getMemory()` | Get the WASM memory (available after loading) |
| `getInstance()` | Get WASM instance (available after loading) |
| `registerEnv(fns)` | Register bridge functions (call before WASM loads) |

### 64-bit integers

A Clean `integer` is a WASM i64, which JavaScript sees as a `BigInt`. The loader
converts every crossing from the module's own signatures (`createI64Boundary`):
bridges (including companion `registerEnv` functions) receive i64 parameters as
Numbers and may return a Number, boolean, `undefined` / `null` or `BigInt` for an
i64 result; exports, `getInstance().exports` and `__indirect_function_table`
functions take Numbers and return Numbers.

**Browser rule:** a Clean integer is exact in JavaScript within ±(2^53 − 1)
(`Number.MAX_SAFE_INTEGER`); outside that range BigInt → Number gives the nearest
double. Number → BigInt truncates fractions toward zero, maps `true` to 1 and
`false` / `undefined` / `null` / NaN / ±Infinity to 0, and wraps values outside
the i64 range modulo 2^64. `int_to_string` / `int64_to_string` take the BigInt
itself, so integer text is exact over the whole i64 range.

Tests: `node plugins/frame.ui/scripts/test_i64_boundary.mjs`.

## Bridge Functions

All bridge functions use WASM pointer+length format for strings. Handler parameters accept the exported function name as a string (looked up via `instance.exports[name]`).

### Event Registration

| Function | Params | Returns | Description |
|----------|--------|---------|-------------|
| `_ui_onEvent` | selector, event_type, handler_name | integer | Register event handler via document-level delegation. `handler_name` must match a top-level function export. |

### Declarative Event Attributes (UI-B006 / UI-B007)

Event attributes in templates need no `ui.onEvent` call. The loader reads both forms frame.ui emits:

- page mode (`page` blocks, HTML entry pages): `data-on-click='save'` plus one `data-on-click-<modifier>='true'` marker (several modifiers may share one marker: `data-on-click-stop.prevent`).
- `html:` blocks, component and screen templates: `onclick="save"` / `onsubmit.prevent="save"` as written. The loader rewrites these to the `data-on-*` form before the module loads, so the browser never runs the handler name as inline script.

One document-level listener per event type dispatches to `instance.exports[name]`; inside a `data-screen` / `data-component` wrapper the scoped export (`Counter.increment`) is used when the plain name is not exported. Handlers take no parameters (read event data with the event-context functions below). A missing export is a console error when the event fires. Markup inserted later (bridge calls, navigation, any DOM insertion) is picked up automatically.

Modifiers: `.prevent`, `.stop` (no ancestor handlers run), `.once`, `.passive` (no `preventDefault`), `.enter` / `.escape` / `.space` (key filter), `.left` / `.right` (mouse button filter). `focus`, `blur`, `mouseenter`, `mouseleave`, `pointerenter`, `pointerleave` and `scroll` do not bubble: only the element's own handler runs.

### Component islands (hydration)

A hydrated component is rendered inside `<div data-island='tag' data-client='mode'>`. Each such element gets its own component instance: the runtime calls the export `<n>_mount()` (`n` = the tag without hyphens), which creates the instance and returns its render, and patches it into the element. The element keeps the instance's index (mount order); before the module runs code for an element (an event handler inside it, a `cl-bind` edit, a timer or callback registered while it was active, `onMount()` / `onUnmount()`) the runtime makes that instance current with `<n>_select(index)`.

| `data-client` | Hydrated |
|---|---|
| `on` | at start |
| `visible` | when the element first intersects the viewport (an event inside it hydrates it first) |
| `idle` | when the browser is idle (`requestIdleCallback`; an event inside it hydrates it first) |
| `only` | at start; the server renders an empty element and the client render fills it |
| `off` | never |

After the element holds the client render, `<n>_mounted()` runs the instance's `onMount()`. When the element leaves the document, `<n>_unmount()` runs its `onUnmount()` (exported only when the component declares it). Islands added later (navigation, DOM updates) are hydrated by their mode. Tests: `node scripts/test_loader_runtime.mjs`.

### Two-way binding (`cl-bind`, UI-B005)

frame.ui renders a bound control with `data-cl-bind='field'` and the field's current value (`value`, `checked`, textarea text, or `data-cl-value` plus a `selected` option for a select). Inside a hydrated component island (`data-island='tag'`) an edit calls the export `<tag without hyphens>_bind(field, value)` on that element's own instance: text controls on every `input` event, checkboxes (`"true"` / `"false"`), radios (their value, once checked) and selects on `change`. The export sets the component's field and returns the new render, which the runtime patches into that island; the other bound controls in the island are then set to the rendered values. Outside an island `cl-bind` does nothing (the component is not hydrated).

Tests: `node scripts/test_event_dispatch.mjs` (compiles `scripts/fixtures/*.cln` with `$CLEEN_CLN` or `~/.cleen/bin/cln`).

### Event Context (inside handler)

| Function | Params | Returns | Description |
|----------|--------|---------|-------------|
| `_ui_eventAttr` | attr_name | string | Get attribute from event target |
| `_ui_eventValue` | -- | string | Get value (inputs) or textContent of event target |
| `_ui_eventClosestAttr` | selector, attr_name | string | Find closest ancestor, get its attribute |
| `_ui_eventType` | -- | string | Get event type (click, input, etc.) |

### Element functions (gaps UI-14, UI-49, UI-56 to UI-63)

The language names (`ui.addClass`, `storage.local.get`, ...) map to helpers the plugin emits (`emit_ui_api_helpers` in `src/main.cln`); the helpers call these bridges and turn their status into a Clean error the caller handles with `onError` (`"<function>: <case>: <detail>"`). Integer bridges answer 0 or more when done and a negative case otherwise; string bridges answer `"=" + value`, `"!" + case`, or `"-"` for none (storage get). Cases: -1 `invalid-selector`, -2 `no-match`, -3 `wrong-element`, -4 `forbidden-attribute`, -5 `unsafe-url`, -6 `invalid-argument`, -7 `unavailable`, -8 `quota-exceeded`. The server stubs answer 0 / `""`.

| Bridge | Params | Answer | Used by |
|--------|--------|--------|---------|
| `_ui_update_element` | selector, html | status | `ui.updateElement` (markup made safe) |
| `_ui_patch` | selector, html | status | `ui.patch` (markup made safe) |
| `_ui_update_attr` | selector, name, value | status | `ui.setAttr`; name `"-" + name` removes (`ui.removeAttr`) |
| `_ui_add_class`, `_ui_remove_class`, `_ui_toggle_class` | selector, class | status | `ui.addClass` / `removeClass` / `toggleClass` |
| `_ui_set_style` | selector, property, value | status | `ui.setStyle` |
| `_ui_get_text`, `_ui_get_attr`, `_ui_get_computed_style` | selector (, name) | text | `ui.getText` / `getAttr` / `getComputedStyle` |
| `_ui_get_bounds`, `_ui_get_offset_bounds` | selector | `=x,y,width,height` | `ui.getBounds` / `getOffsetBounds` (BoundsResult) |
| `_ui_get_scroll`, `_ui_set_scroll` | selector (, x, y) | `=scrollX,scrollY` / status | `ui.getScroll` (ScrollResult) / `ui.setScroll` |
| `_ui_query_all` | selector | `=` then `"\n#id"` (or `"\n"`) per match | `ui.queryAll`; also the selector check of `ui.focus`, `ui.blur`, `ui.setCssVarOn` |
| `_ui_filter_by_text` | selector, nameAttr, descAttr, query | status | `ui.filterByText` (the `hidden` attribute) |
| `_ui_input_value`, `_ui_form_json`, `_ui_form_data` | selector | text | `ui.inputValue` / `formJson` / `formData` |
| `_ui_checked`, `_ui_set_input` | selector (, value) | 1 / 0 / status | `ui.checked` (boolean) / `ui.setInput` |
| `_ui_set_timeout` | handler, delay | timer id | `ui.setTimeout` (delay >= 0), `ui.setInterval` (delay < 0: every -delay ms), `ui.clearTimeout` / `clearInterval` (handler `""`, the id as delay) |
| `_ui_iframe_send` | selector, message, origin | status | `ui.iframeSend` |
| `_ui_iframe_on_message` | handler and origins, one per line | 0 | `ui.iframeOnMessage` |
| `_storage_<area>_get/set/remove/clear` | key (, value) | text / none | `storage.local.*`, `storage.session.*` (keys stored under `clean:`) |

Inserted markup (`ui.updateElement`, `ui.patch`, component renders, navigation, `cl-stream`, fallbacks) is parsed in an inert document first: an `on*` attribute stays only when its value is a bare handler name, `javascript:` / `vbscript:` / non-image `data:` URLs are dropped and `<script>` is removed.

## Usage

### Compile

```bash
cln compile app/client/main.cln -o dist/app.wasm --plugins
```

### Deploy

Copy runtime files to your dist folder:

```html
<script src="loader.js" data-wasm="app.wasm"></script>
<script src="frame-client.js"></script>
```

### Example

```clean
libraries: ui, client

start:
    ui.onEvent(".copy-btn", "click", "copyCode")
    ui.onEvent(".search-input", "input", "searchCards")
    loadData()

functions:
    // A handler reads its event through one typed parameter (Event,
    // InputEvent, KeyEvent, PointerEvent, WheelEvent, DropEvent,
    // ShortcutEvent): targetId and dataset (data-* without the prefix) of
    // the element the handler is attached to, plus the event's own fields.
    void copyCode(Event e)
        string code = e.dataset["code"] default ""
        ui.clipboardWrite(code, "", "")
        ui.updateElement("#" + e.targetId, "Copied!")
        integer timer = ui.setTimeout("resetCopyBtn", 2000)

    void resetCopyBtn()
        ui.updateElement(".copy-btn", "Copy")

    void searchCards(InputEvent e)
        string query = e.value default ""
        ui.filterByText(".card", "data-name", "data-desc", query)

    loadData()
        later ApiResponse res = start api.get("/api/data")
        if res.ok
            ui.updateElement("#content", res.text)
```

## Fullstack Apps

Fullstack apps produce two WASM files:

```
dist/
    index.html      (shell + loader)
    frame-client.js (frame.client runtime)
    loader.js       (frame.ui runtime + WASM loader)
    frontend.wasm   (browser - UI + client)
    backend.wasm    (server - API endpoints)
```

Run the backend with clean-server:
```bash
clean-server backend.wasm -p 3000
```
