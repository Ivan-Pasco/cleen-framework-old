# frame.auth

Authentication and authorization for Clean Language: sessions, JWT, roles and
permissions, CSRF protection, password hashing and reset tokens. The library
reference is `foundation/docs/libraries/auth.md`; the formal rules are
`foundation/spec/framework/frame-auth-semantics.md` and
`foundation/spec/framework/grammar/frame-auth.ebnf`.

Version 3.0.0 needs compiler 0.33.217 and clean-server 1.9.140.

## The `auth:` block

```clean
libraries: server, auth

auth:
	session:
		cookie = "app.sid"        // default "frame.sid"
		sameSite = "lax"          // "lax" | "strict" | "none"
		secure = true             // HTTPS-only cookie (default true)
		domain = "example.com"    // share the session with subdomains (default: exact host)
		timeoutMinutes = 60       // idle timeout
	jwt:                          // JWT is on when this section is present
		secret = env.get("JWT_SECRET")
		alg = "HS256"             // HS256 | HS384 | HS512
		ttlMinutes = 15           // access token lifetime
		refreshTtlMinutes = 43200 // refresh token lifetime
		issuer = "my-app"         // optional: set as iss, checked on verify
		audience = "my-api"       // optional: set as aud, checked on verify
	roles:
		admin: ["*"]
		editor: ["post.create", "post.edit"]
```

The session cookie is always `HttpOnly` with `Path=/`. Role names are lower
case (`[a-z][a-z0-9._-]{0,63}`). The roles table may instead be a top-level
`roles:` block, never both. The block emits the classes `Identity` and
`TokenPair` and the helpers behind the `auth.*` functions.

## Functions

Every function that answers a request takes it first, written `req`.
Failures raise errors that `onError` handles.

| Function | Returns |
|---|---|
| `auth.login(req, userId, roles: [...], claims: {...})` | — ends the request's session, starts a new one, sets its cookie, rotates the CSRF token |
| `auth.logout(req)` | — ends the session, clears its cookie |
| `auth.user(req)` | `Identity?` — the signed-in user (session or bearer token) |
| `auth.require(req)` | `Identity`; raises when nobody is signed in |
| `auth.can(req, permission)` | `boolean`; raises when nobody is signed in |
| `auth.hasPermission(identity, permission)` | `boolean` — for policy functions |
| `auth.hashPassword(password)` | Argon2id hash |
| `auth.verifyPassword(password, hash)` | `boolean`; `hash` is `string?`: none (no such user) checks a dummy hash and answers false, so an unknown user takes as long as a wrong password |
| `auth.jwt.issue(userId, roles: [...], claims: {...})` | `TokenPair`; the refresh token goes to the HttpOnly `frame.refresh` cookie |
| `auth.jwt.verify(token)` | `Identity` of a valid access token |
| `auth.jwt.refresh(req)` | `TokenPair`; uses the refresh cookie once and sets the rotated one; a reused token revokes its whole family |
| `auth.jwt.revoke(req)` | — revokes the refresh cookie's family, clears the cookie |
| `auth.csrf.token(req)` / `rotate(req)` / `validate(req, token)` | the client's CSRF token / a new one / whether `token` is it |
| `auth.tenant.getId(req)` / `require(req)` / `matches(req, id)` | the `tenantId` claim as `string?` / `string` (raises) / `boolean` |
| `auth.createResetToken(userId, ttlSeconds)` / `auth.consumeResetToken(token)` | a single-use reset token / its user id (raises when unknown, used or expired) |

`Identity` has `userId` (string), `roles` (list<string>), `claims`
(pairs<string, string>) and `method` (`"session"` or `"token"`). `TokenPair`
has `accessToken` and `expiresAt` (Unix seconds).

## Guards and CSRF

A `[role, role]` guard on a route line lets a user holding one of the roles
in: 401 without a signed-in user, 403 for a user without the role. Every
POST / PUT / PATCH / DELETE request must carry the client's CSRF token (the
`_csrf` form field frame.ui adds, or the `X-CSRF-Token` header); a webhook or
a bearer-only route declares `csrf("exempt")` on its route line.

## Building and testing

```bash
CLN_COMPILER=~/.cleen/bin/cln bash build.sh
bash ../../scripts/test-plugins.sh frame.auth          # helper tests + tests/framework/unit/plugins/auth
bash ../../tests/framework/integration/web_auth/auth-security-test.sh
```

## Changes in 3.0.0

Phase 5 slice 5.2 (convergence decisions 04-libraries Group 1, gaps AUT-*):
typed `Identity` / `TokenPair`; calls take `req`; `auth.login` / `auth.logout`
replace `auth.session.*`, `auth.setSession` and the `login:` block; text user
ids and a list of roles; claims are a pairs literal; failures raise; the
library owns the refresh cookie, and a reused refresh token revokes its
family; `issuer` / `audience` / `nbf`; one CSRF token per client, checked on
anonymous forms too; `csrf:`, `tenant:`, `httpOnly`, `path` and
`jwt: enabled` settings removed; lower-case `sameSite`; role names checked;
`crypto.*`, raw `jwt.*`, `session.*` and the old `auth.*` shortcuts removed
(`cln migrate` rules `auth-config` and `auth-calls`). The unused `jwt_verify`
forwarder is gone (framework #95).
