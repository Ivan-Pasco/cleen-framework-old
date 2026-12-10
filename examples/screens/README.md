# Clean UI Components Example

This example places hydrated components on an HTML page. A component is a
`component Name:` block in `app/ui/web/components/`: its state, its
functions (the event handlers among them) and its `html:` template. The page
places it with its tag. (The folder keeps its old name: before the
convergence decisions lib-ui UI-09 and UI-23 it showed core `screen` blocks
placed with a `<screen>` tag, which are removed.)

## Project Structure

```
screens/
├── main.cln                          # Package manifest (target: server)
├── app/
│   └── ui/
│       └── web/
│           ├── pages/
│           │   └── index.html        # HTML page that places the components
│           └── components/
│               ├── CounterPanel.cln  # <counter-panel>
│               └── TodoPanel.cln     # <todo-panel>
├── public/css/style.css
└── README.md
```

## Component Syntax

The header is `component Name:`; the tag comes from the name
(`CounterPanel` → `<counter-panel>`). Settings are the first lines of the
body (`client = "on"` hydrates every element of the component), then
`state:`, `functions:` and `html:`, in that order. An event attribute names a
function of the component; a handler that reads its event takes one
parameter of the event's type:

```clean
// app/ui/web/components/TodoPanel.cln (excerpt)
component TodoPanel:
	client = "on"

	state:
		string draft = ""

	functions:
		void typed(InputEvent e)
			draft = e.value default ""

	html:
		<input type="text" oninput="typed">
```

A `{...}` placeholder in the template holds a name or a field path
(`{count}`, `{user.name}`); a value that needs more is prepared in the state
(`state:` → `computed:`).

## Placing Components

```html
<counter-panel></counter-panel>
<todo-panel client="visible"></todo-panel>
```

A `client` attribute on the tag overrides the component's own setting.

### Hydration Modes

| Mode | Description |
|------|-------------|
| `off` | Server-side render only (default) |
| `on` | Immediate hydration on page load |
| `visible` | Hydrate when element scrolls into viewport |
| `idle` | Hydrate when browser is idle |
| `only` | No server render; the browser renders it |

## Running the Example

Plugins come from `~/.cleen/plugins` (installed with `cleen frame install latest`).

```bash
cd examples/screens
~/.cleen/bin/cln compile main.cln -o screens.wasm --plugins
~/.cleen/bin/clean-server screens.wasm --port 3000
```

Start the server from the example folder: `./public` is the web root (`public/css/style.css` answers at `/css/style.css`), which is where the pages link their stylesheets.

Page URLs follow the file path under `app/ui/web/pages/` (`index.html` → `/`).

To compile, start and request every route in one step, run `./scripts/smoke-examples.sh screens` from the framework root.

## Generated Output

Each hydrated component tag renders as its markup inside an island
wrapper, which the browser runtime hydrates with its own instance:

```html
<div data-island='counter-panel' data-client='on'>
	<!-- the component's html: markup -->
</div>
```
