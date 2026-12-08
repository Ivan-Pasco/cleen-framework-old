# frame.server Plugin

HTTP server plugin for Clean Language. Provides DSL blocks for building HTTP servers with routing, request handling, and authentication.

**Requires:** clean-server runtime

## Blocks

### endpoints

Defines HTTP endpoint handlers using a declarative syntax.

**Example:**
```clean
import:
    frame.server

endpoints:
    GET "/" -> homePage()
    GET "/api/users" -> listUsers()
    GET "/api/users/:id" -> getUser()
    POST "/api/users" -> createUser()
```

### server

Creates an HTTP server configuration.

**Attributes:**
- `port` (optional, default: 8080) - Port to listen on

**Example:**
```clean
import:
    frame.server

server: port=3000
    route: method="GET" path="/"
        return {"message": "Hello World"}
```

### route

Defines an HTTP route handler.

**Attributes:**
- `method` (required) - HTTP method (GET, POST, PUT, DELETE, PATCH, OPTIONS, HEAD)
- `path` (required) - URL path pattern (must start with /)

**Example:**
```clean
route: method="GET" path="/users/:id"
    id = req.params.id
    return getUserById(id)
```

#### Route metadata

Route metadata sits on the header line only, in this order:
`[roles] cache() csrf() middleware()`. The route sub-blocks (`guard:`, `cache:`,
`middleware:`, `returns:`, `handle:`) were removed (convergence decision
04-libraries SRV-24); an expression check goes in the handler:

```clean
endpoints:
    GET "/api/reports" [admin, analyst] cache("5m") middleware(RateLimit):
        if not auth.can(req, "report.read")
            return server.forbidden()
        return server.json(buildReport())
```

Every role a guard names must be declared in the auth `roles:` block.

With the auth library every POST, PUT, PATCH and DELETE request must carry
the client's CSRF token; a webhook or a bearer-only API route declares
`csrf("exempt")` on its header line (`csrf("enforce")` is the default).

### Requests and responses

The request is read through the fields of `req` (`req.params.id`,
`req.query.q` — a `string?` —, `req.headers`, `req.cookies`, `req.form`,
`req.body` (`bytes`; `req.body.toText()` for text), `req.files()` / `req.file(name)` (uploads), `req.method`, `req.path`, `req.ip`, `req.header(name)`,
`req.json(Type)`). A handler answers with `server.json(data, status)`,
`server.html(text, status)`, `server.redirect(url, status)`,
`server.error(status, message)`, `server.notFound()`, `server.badRequest()`,
`server.unauthorized()`, `server.forbidden()` or `res.text(text, type)`;
`res.header(name, value)` and `res.download(name)` change the response before
the return (decision 4.1). `cln migrate` rewrites the old forms.

### middleware

A middleware is a declaration whose one function returns `none` to let the
request go on or a response to answer it:

```clean
middleware RateLimit
    functions:
        Response? handle(Request req)
            if tooMany(req.ip)
                return server.error(429, "Too many requests")
            return none
```

Use it by name in `middleware()` or `server: middleware: [...]` (every
route). See frame-server-semantics.md SRV-B007..SRV-B009.

## Bridge Functions

Server-specific functions provided by clean-server:

### HTTP Server
- `_http_listen(port)` - Start the HTTP server
- `_http_route(method, path, handler_idx)` - Register a route handler
- `_http_route_protected(method, path, handler_idx, role)` - Register protected route

### Request Context
- `_req_param(name)` - Get path parameter
- `_req_query(name)` - Get query parameter
- `_req_header(name)` - Get request header
- `_req_body()` - Get request body
- `_req_method()` - Get HTTP method
- `_req_path()` - Get request path

### Authentication
- `_auth_get_session()` - Get current session as JSON
- `_auth_require_auth()` - Check if authenticated
- `_auth_require_role(role)` - Check if user has role
- `_auth_can(permission)` - Check permission
- `_auth_has_any_role(roles)` - Check if user has any role

## Building

```bash
./build.sh
```

## Installation

```bash
cp -r . ~/.cleen/plugins/frame.server/1.0.0/
```

## Plugin Contracts

Implements:

- [`lifecycle`](../../../foundation/spec/plugins/contracts/lifecycle.md) — `module_helpers_are_roots = true` so preamble-emitted response helpers (`json`, `redirect`, error builders) survive import-minimality BFS even when only reached through plugin-generated route handler code (closes GEN003).
- [`bridge-host-classes`](../../../foundation/spec/plugins/contracts/bridge-host-classes.md) — every bridge function is tagged `hosts = ["server"]` or `hosts = ["all"]`. Server-only bridges (request context, routing, sessions, SMTP, WebSocket/SSE) are stubbed out of client builds; pure-compute bridges (JSON, URL encoding) are shared.
