# frame.ui Plugin

UI components plugin for Clean Language. Provides DSL blocks for building reactive UI components with SSR and hydration support.

## Blocks

### component

Defines a reusable UI component with inputs, state, functions and an `html:` template.

**Header:** `component Name:` — the only form. Settings after the colon are FRAME-UI-E035.
- The tag comes from a name of two or more words (`component ClockTicker:` → `<clock-ticker>`). A one-word name without a `tag` setting is FRAME-UI-E022. Two components with one tag are FRAME-UI-E036.
- **Settings** are the first lines of the body, `key = "value"`:
  - `tag = "site-header"` overrides the derived tag.
  - `client = "on"` (default `"off"`) — hydration mode, also the default of every tag of the component (a `client` attribute on the tag overrides it): `off`, `on`, `visible`, `idle`, `only`.
  - `css = "..."` is FRAME-UI-E023: link component CSS with `<link rel="stylesheet">` in the page or layout.
- **Body order:** settings, `inputs:`, `state:` (frame.client's `load:` / `form:` / `send:` next to it), `functions:`, `html:`, `fallback:` (out of order: FRAME-UI-E038). `events:`, a component-level `computed:` and `render:` are FRAME-UI-E037: handlers are functions, and computed values are written inside `state:` as `computed:` (`type name` with a body that returns the value).
- **Handlers** are functions named in the template's event attributes (or in `ui.onEvent` / `ui.shortcut` / `ui.setTimeout` calls). A handler takes no parameter or one of its event's type (`Event`, `InputEvent`, `KeyEvent`, `PointerEvent`, `WheelEvent`, `DropEvent`, `ShortcutEvent`); an unknown name is FRAME-UI-E053, another type FRAME-UI-E054.
- **Placeholders** `{name}` / `{!name}` hold a name or a field path (FRAME-UI-E039).

**Example:**
```clean
libraries: ui

component ClickCounter:
	client = "on"

	inputs:
		integer initialValue = 0

	state:
		integer count = 0

	functions:
		void increment()
			count = count + 1

	html:
		<div class="counter">
			<span>{count}</span>
			<button onclick="increment">+</button>
		</div>
```

### page

There is no `page` block (FRAME-UI-E048). A page is an `.html` file under
`app/ui/web/pages/` (its URL comes from the file path) with an optional
companion `.cln` next to it (`load()` / `guard()`) and an optional state
companion `app/state/<page>.cln`. The names a page reads are checked when the
program is built (FRAME-UI-E039, E040, E041, and E056 where a data name's
type does not fit its use). Layouts are `.html` files in
`app/ui/web/layouts/` with a `<slot></slot>`.

## Hydration Modes

| Mode | SSR | Client Hydration | Use Case |
|------|-----|------------------|----------|
| `off` | Yes | No | Static content |
| `on` | Yes | Immediate | Interactive content |
| `visible` | Yes | On visibility | Below-fold content |
| `idle` | Yes | When idle | Low-priority interactivity |
| `only` | No | Immediate | Client-only widgets |

## Generated Code

Components generate a class with:
- Props as read-only fields
- State with getter/setter methods
- `render()` - Returns HTML string
- `renderSSR()` - Returns HTML with hydration attributes
- For a hydrated component, the exports the browser runtime uses: `<n>_render(attrs)`, `<n>_mount()`, `<n>_select(index)`, `<n>_mounted()`, `<n>_unmount()` (when `onUnmount()` is declared) and `<n>_bind(field, value)` (with `cl-bind`), where `n` is the tag without hyphens

## Building

```bash
./build.sh
# or
cln compile src/main.cln -o plugin.wasm
```

## Installation

```bash
cleen plugin install ./
```

## Plugin Contracts

Implements:

- [`lifecycle`](../../../foundation/spec/plugins/contracts/lifecycle.md) —
  - `module_helpers_are_roots = true` keeps the preamble-emitted helpers (the event types' `_ui_event_of_<Type>` builders, `_ui_text`, ...) reachable across the BFS.
  - `client_init = "emit_ui_client_init"` is invoked once per client-mode build; the slot emits instantiation + `onMount()` calls for every component with `client != "off"`. Closes HYDRATE_AUTO.
- [`artifacts`](../../../foundation/spec/plugins/contracts/artifacts.md) — declares `frontend.wasm` as a side-channel build artifact emitted via `from_module = "client_only_build"`, predicated on `has_build_state.frame.ui:components`. Drives BUILD_FRONTEND.
- [`bridge-host-classes`](../../../foundation/spec/plugins/contracts/bridge-host-classes.md) — every `_ui_*` bridge declares `hosts = [...]` (most are `["browser", "server"]` with `browser_impl = "real"` / `server_impl = "stub"`). One `callback=` entry routes `_ui_render_page` through the right host class. Closes SRV001 / SRV004.
