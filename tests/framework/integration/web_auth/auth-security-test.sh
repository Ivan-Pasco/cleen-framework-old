#!/bin/bash
# Integration test: the auth library's security guarantees over real HTTP
# (Phase 5 slice 5.2, convergence decisions 04-libraries Group 1, gaps AUT-*).
#
#   1. Route guards: anonymous 401 AUTH_ERROR, wrong role 403 PERMISSION_DENIED,
#      right role 200, bearer token honoured (AUT-03, AUT-34).
#   2. CSRF on anonymous and signed-in forms, double submit against the
#      cl_csrf cookie, rotation on login, csrf("exempt") routes, bearer
#      requests exempt (AUT-14, AUT-32).
#   3. Refresh rotation through the library-owned frame.refresh cookie;
#      rotation never signs the user out; a reused refresh token revokes its
#      whole family; auth.jwt.revoke ends the family (AUT-26, AUT-27, F-3).
#   4. Timing-safe login: an unknown email takes as long as a wrong password
#      (F-4).
#   5. Cookie flags: session, refresh and CSRF cookies are HttpOnly, Secure,
#      SameSite, Path=/; logout clears the session cookie; login replaces the
#      session id (AUT-08, AUT-21).
#
# Requires curl, python3, a cln compiler and clean-server. The last line is a
# PASS:/FAIL: verdict (a SKIP: line means a prerequisite is missing).

set -u

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORK_DIR="$(mktemp -d)"
SERVER_PID=""
trap 'rm -rf "$WORK_DIR"; [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null' EXIT

CLEAN_SERVER="${CLEAN_SERVER:-${CLEEN_SERVER:-$HOME/.cleen/bin/clean-server}}"
CLN="${CLN:-${CLEEN_CLN:-$HOME/.cleen/bin/cln}}"
PORT="${CLEEN_TEST_PORT:-${PORT:-3476}}"
export JWT_SECRET="${JWT_SECRET:-$(python3 -c 'import secrets; print(secrets.token_hex(32))')}"

PASS_COUNT=0
FAIL_COUNT=0
pass() { echo "  PASS: $1"; PASS_COUNT=$((PASS_COUNT + 1)); }
fail() { echo "  FAIL: $1"; FAIL_COUNT=$((FAIL_COUNT + 1)); }
section() { echo; echo "== $1 =="; }
check() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected $3, got $2)"; fi; }

if ! command -v curl >/dev/null; then echo "SKIP: curl not installed"; exit 0; fi
if ! command -v python3 >/dev/null; then echo "SKIP: python3 not installed"; exit 0; fi
if [ ! -x "$CLEAN_SERVER" ]; then echo "SKIP: clean-server binary not found at $CLEAN_SERVER"; exit 0; fi
if [ ! -x "$CLN" ]; then echo "SKIP: cln compiler not found at $CLN"; exit 0; fi

# The one account's stored Argon2id hash (password "correct-horse") is a
# literal, so the test needs no database.
cat > "$WORK_DIR/main.cln" <<'EOF'
libraries: server, auth

auth:
	session:
		cookie = "app.sid"
		sameSite = "lax"
		secure = true
		timeoutMinutes = 30
	jwt:
		secret = env.get("JWT_SECRET")
		ttlMinutes = 5
		refreshTtlMinutes = 60
		issuer = "sec-test"
		audience = "sec-api"
	roles:
		admin: ["*"]
		editor: ["post.edit"]

start:
	print("[boot] auth-security ready")

endpoints:
	GET "/csrf":
		return server.json({token: auth.csrf.token(req)})

	POST "/login":
		string email = req.form["email"] default ""
		string password = req.form["password"] default ""
		string? stored = none
		if email == "ann@example.com"
			stored = "$argon2id$v=19$m=19456,t=2,p=1$WrPhEh6xCtJhWWrbK1eg+g$e83hx8RcBldqLZIAo0zlfhd6coK0DrSPxGxPUYVhGEA"
		if not auth.verifyPassword(password, stored)
			return server.unauthorized()
		auth.login(req, "u-ann", roles: ["editor"], claims: {email: email})
		return server.json({ok: true})

	POST "/logout":
		auth.logout(req)
		return server.json({ok: true})

	GET "/me":
		Identity me = auth.require(req) onError:
			return server.unauthorized()
		return server.json({id: me.userId, method: me.method})

	POST "/edit" [editor]:
		return server.json({edited: true})

	POST "/admin" [admin]:
		return server.json({admin: true})

	POST "/hooks/pay" csrf("exempt"):
		return server.json({hook: true})

	POST "/token":
		TokenPair pair = auth.jwt.issue("u-ann", roles: ["editor"])
		return server.json({access: pair.accessToken})

	POST "/refresh":
		TokenPair pair = auth.jwt.refresh(req) onError:
			return server.unauthorized()
		return server.json({access: pair.accessToken})

	POST "/revoke":
		auth.jwt.revoke(req)
		return server.json({ok: true})
EOF

if ! "$CLN" compile "$WORK_DIR/main.cln" -o "$WORK_DIR/main.wasm" --plugins > "$WORK_DIR/compile.log" 2>&1; then
    cat "$WORK_DIR/compile.log"
    echo "FAIL: auth-security (the test app does not compile)"
    exit 1
fi
"$CLEAN_SERVER" "$WORK_DIR/main.wasm" --port "$PORT" < /dev/null > "$WORK_DIR/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 100); do
    grep -q "Server listening" "$WORK_DIR/server.log" 2>/dev/null && break
    sleep 0.1
done
B="http://127.0.0.1:$PORT"

# status <out-body-file> <curl args...> — the HTTP status of a request.
status() {
    local body="$1"; shift
    curl -s -o "$body" -w "%{http_code}" "$@"
}
# cookie <headers-file> <name> — the value a Set-Cookie header gives <name>.
cookie() {
    tr -d '\r' < "$1" | grep -i "^set-cookie: $2=" | tail -1 | sed "s/^[Ss]et-[Cc]ookie: $2=\([^;]*\).*/\1/"
}
# cookie_line <headers-file> <name> — the whole Set-Cookie line for <name>.
cookie_line() {
    tr -d '\r' < "$1" | grep -i "^set-cookie: $2=" | tail -1
}
json_field() {
    python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' "$1" "$2" 2>/dev/null
}
R="$WORK_DIR/r.json"; H="$WORK_DIR/h.txt"

# ── 1. A visitor gets a CSRF token (cookie + value) ─────────────────────
section "CSRF on anonymous forms"
curl -s -D "$H" -o "$R" "$B/csrf"
CSRF0=$(json_field "$R" token)
check "a visitor's token is the cl_csrf cookie" "$(cookie "$H" cl_csrf)" "$CSRF0"
CSRF_LINE=$(cookie_line "$H" cl_csrf)
case "$CSRF_LINE" in *HttpOnly*Secure*|*Secure*HttpOnly*) pass "cl_csrf is HttpOnly and Secure";; *) fail "cl_csrf flags: $CSRF_LINE";; esac
case "$CSRF_LINE" in *"SameSite=Lax"*) pass "cl_csrf is SameSite=Lax";; *) fail "cl_csrf SameSite: $CSRF_LINE";; esac
ANON="cl_csrf=$CSRF0"

check "anonymous login form without the token: 403" \
    "$(status "$R" -X POST -H "Cookie: $ANON" -d "email=ann@example.com&password=correct-horse" "$B/login")" 403
check "the refusal is CSRF_FAIL" "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["err"]["code"])' "$R")" CSRF_FAIL
check "anonymous login form with a wrong token: 403" \
    "$(status "$R" -X POST -H "Cookie: $ANON" -d "email=ann@example.com&password=correct-horse&_csrf=0000" "$B/login")" 403
check "cross-site request without the cookie: 403" \
    "$(status "$R" -X POST -H "Sec-Fetch-Site: cross-site" -d "email=ann@example.com&password=correct-horse" "$B/login")" 403
check "cross-site request with an Origin of another site: 403" \
    "$(status "$R" -X POST -H "Origin: https://evil.example" -H "Host: 127.0.0.1:$PORT" -d "email=x" "$B/login")" 403
check "wrong password with the token: the handler answers 401" \
    "$(status "$R" -X POST -H "Cookie: $ANON" -d "email=ann@example.com&password=wrong&_csrf=$CSRF0" "$B/login")" 401
check "webhook route csrf(\"exempt\"), cross-site and without a token: 200" \
    "$(status "$R" -X POST -H "Sec-Fetch-Site: cross-site" -d "{}" "$B/hooks/pay")" 200

# ── 2. Login: session cookie flags, rotation, fixation ──────────────────
section "Login, cookie flags and signed-in forms"
# A stale session id the attacker planted must not survive the login.
check "login with the token in the header: 200" \
    "$(status "$R" -D "$H" -X POST -H "Cookie: app.sid=planted-by-attacker; $ANON" -H "X-CSRF-Token: $CSRF0" -d "email=ann@example.com&password=correct-horse" "$B/login")" 200
SID=$(cookie "$H" app.sid)
SID_LINE=$(cookie_line "$H" app.sid)
CSRF1=$(cookie "$H" cl_csrf)
[ -n "$SID" ] && [ "$SID" != "planted-by-attacker" ] && [ ${#SID} -eq 64 ] && pass "login sets a new 64-hex session id" || fail "session id after login: '$SID'"
for flag in "HttpOnly" "Secure" "SameSite=Lax" "Path=/" "Max-Age=1800"; do
    case "$SID_LINE" in *"$flag"*) pass "session cookie has $flag";; *) fail "session cookie lacks $flag: $SID_LINE";; esac
done
[ -n "$CSRF1" ] && [ "$CSRF1" != "$CSRF0" ] && pass "login rotates the CSRF token" || fail "CSRF token after login: '$CSRF1'"
USER="app.sid=$SID; cl_csrf=$CSRF1"
check "the session identifies the user" "$(status "$R" -H "Cookie: $USER" "$B/me"; echo -n " "; json_field "$R" id)" "200 u-ann"

check "signed-in form without a token: 403" \
    "$(status "$R" -X POST -H "Cookie: $USER" "$B/edit")" 403
check "signed-in form with the pre-login token: 403" \
    "$(status "$R" -X POST -H "Cookie: $USER" -H "X-CSRF-Token: $CSRF0" "$B/edit")" 403
check "signed-in session without the CSRF cookie: 403" \
    "$(status "$R" -X POST -H "Cookie: app.sid=$SID" -H "X-CSRF-Token: $CSRF1" "$B/edit")" 403
check "signed-in form with the current token (form field): 200" \
    "$(status "$R" -X POST -H "Cookie: $USER" -d "_csrf=$CSRF1" "$B/edit")" 200

# ── 3. Guards ───────────────────────────────────────────────────────────
section "Route guards"
check "anonymous on a guarded route: 401" \
    "$(status "$R" -X POST -H "Cookie: $ANON" -H "X-CSRF-Token: $CSRF0" "$B/admin")" 401
check "anonymous refusal is AUTH_ERROR" "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["err"]["code"])' "$R")" AUTH_ERROR
check "signed in without the role: 403" \
    "$(status "$R" -X POST -H "Cookie: $USER" -H "X-CSRF-Token: $CSRF1" "$B/admin")" 403
check "wrong-role refusal is PERMISSION_DENIED" "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["err"]["code"])' "$R")" PERMISSION_DENIED

# ── 4. Logout ───────────────────────────────────────────────────────────
section "Logout"
check "logout: 200" "$(status "$R" -D "$H" -X POST -H "Cookie: $USER" -H "X-CSRF-Token: $CSRF1" "$B/logout")" 200
case "$(cookie_line "$H" app.sid)" in *"Max-Age=0"*) pass "logout clears the session cookie";; *) fail "logout cookie: $(cookie_line "$H" app.sid)";; esac
check "the old session id no longer identifies anyone" "$(status "$R" -H "Cookie: $USER" "$B/me")" 401

# ── 5. Tokens: bearer, refresh rotation, reuse, revoke ──────────────────
section "Bearer tokens and refresh rotation"
check "issue a token pair: 200" "$(status "$R" -D "$H" -X POST -H "Cookie: $ANON" -H "X-CSRF-Token: $CSRF0" "$B/token")" 200
ACCESS=$(json_field "$R" access)
R1=$(cookie "$H" frame.refresh)
REF_LINE=$(cookie_line "$H" frame.refresh)
for flag in "HttpOnly" "Secure" "SameSite=Lax" "Path=/" "Max-Age=3600"; do
    case "$REF_LINE" in *"$flag"*) pass "refresh cookie has $flag";; *) fail "refresh cookie lacks $flag: $REF_LINE";; esac
done
check "the access token authenticates a request" "$(status "$R" -H "Authorization: Bearer $ACCESS" "$B/me"; echo -n " "; json_field "$R" method)" "200 token"
check "a bearer request with the role passes the guard (no CSRF token needed)" \
    "$(status "$R" -X POST -H "Authorization: Bearer $ACCESS" "$B/edit")" 200
check "a bearer request without the role: 403" \
    "$(status "$R" -X POST -H "Authorization: Bearer $ACCESS" "$B/admin")" 403
check "a refresh token is not an access token" "$(status "$R" -H "Authorization: Bearer $R1" "$B/me")" 401

check "refresh with the cookie: 200" "$(status "$R" -D "$H" -X POST -H "Cookie: frame.refresh=$R1" "$B/refresh")" 200
R2=$(cookie "$H" frame.refresh)
[ -n "$R2" ] && [ "$R2" != "$R1" ] && pass "refresh rotates the refresh cookie" || fail "rotated refresh token: '$R2'"
check "the new access token works" "$(status "$R" -H "Authorization: Bearer $(json_field "$R" access)" "$B/me")" 200
check "the rotated token refreshes again (rotation keeps the user signed in)" \
    "$(status "$R" -D "$H" -X POST -H "Cookie: frame.refresh=$R2" "$B/refresh")" 200
R3=$(cookie "$H" frame.refresh)

check "reusing an already used refresh token: 401" \
    "$(status "$R" -D "$H" -X POST -H "Cookie: frame.refresh=$R1" "$B/refresh")" 401
case "$(cookie_line "$H" frame.refresh)" in *"Max-Age=0"*) pass "a refused refresh clears the cookie";; *) fail "refused refresh cookie: $(cookie_line "$H" frame.refresh)";; esac
check "reuse revoked the whole family: the latest token is refused too" \
    "$(status "$R" -X POST -H "Cookie: frame.refresh=$R3" "$B/refresh")" 401

check "a new sign-in issues a new family" "$(status "$R" -D "$H" -X POST -H "Cookie: $ANON" -H "X-CSRF-Token: $CSRF0" "$B/token")" 200
F1=$(cookie "$H" frame.refresh)
check "revoke: 200" "$(status "$R" -X POST -H "Cookie: frame.refresh=$F1; $ANON" -H "X-CSRF-Token: $CSRF0" "$B/revoke")" 200
check "a revoked family no longer refreshes" "$(status "$R" -X POST -H "Cookie: frame.refresh=$F1" "$B/refresh")" 401

# ── 6. Timing-safe login ─────────────────────────────────────────────────
section "Timing-safe login"
TIMES=$(python3 - "$B" "$CSRF0" <<'PY'
import sys, time, urllib.request
base, token = sys.argv[1], sys.argv[2]
def attempt(email):
    data = ("email=%s&password=not-the-password&_csrf=%s" % (email, token)).encode()
    req = urllib.request.Request(base + "/login", data=data, method="POST",
                                 headers={"Cookie": "cl_csrf=" + token})
    t = time.perf_counter()
    try:
        urllib.request.urlopen(req)
    except urllib.error.HTTPError:
        pass
    return time.perf_counter() - t
attempt("warm@example.com")
known = sorted(attempt("ann@example.com") for _ in range(7))[3]
unknown = sorted(attempt("nobody@example.com") for _ in range(7))[3]
print("%.4f %.4f" % (known, unknown))
PY
)
KNOWN=${TIMES% *}; UNKNOWN=${TIMES#* }
if python3 -c "import sys; k,u=float(sys.argv[1]),float(sys.argv[2]); sys.exit(0 if u >= 0.5*k and u <= 2.0*k else 1)" "$KNOWN" "$UNKNOWN"; then
    pass "an unknown email takes as long as a wrong password (median ${KNOWN}s vs ${UNKNOWN}s)"
else
    fail "login timing reveals unknown emails (wrong password ${KNOWN}s, unknown email ${UNKNOWN}s)"
fi

echo
if [ "$FAIL_COUNT" -eq 0 ]; then
    echo "PASS: auth-security ($PASS_COUNT checks)"
    exit 0
fi
echo "FAIL: auth-security ($FAIL_COUNT of $((PASS_COUNT + FAIL_COUNT)) checks failed)"
exit 1
