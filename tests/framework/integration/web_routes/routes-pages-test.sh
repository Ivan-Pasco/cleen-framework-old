#!/bin/bash
# Integration test: routes: error: and rewrite: with resolve: over real HTTP
# (Phase 5, gap SRV-50, decided New).
#
#   1. error: 404 to "pages/not-found.html" — a page request (Accept:
#      text/html) to a URL nothing serves gets the page with status 404; an
#      API client keeps the JSON envelope.
#   2. error: 500 to "pages/oops.html" — an unhandled failure in an endpoint
#      answers a page request with that page and status 500.
#   3. rewrite: "/u/:username" to "pages/profile.html" with
#      resolve: username to findUser(username) — the page renders with the
#      resolved value in req.params.username; a resolved none answers 404
#      with the 404 error page.
#
# Requires curl, a cln compiler and clean-server. The last line is a
# PASS:/FAIL: verdict (a SKIP: line means a prerequisite is missing).

set -u

WORK_DIR="$(mktemp -d)"
SERVER_PID=""
trap 'rm -rf "$WORK_DIR"; [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null' EXIT

CLEAN_SERVER="${CLEAN_SERVER:-${CLEEN_SERVER:-$HOME/.cleen/bin/clean-server}}"
CLN="${CLN:-${CLEEN_CLN:-$HOME/.cleen/bin/cln}}"
PORT="${CLEEN_TEST_PORT:-${PORT:-3477}}"

PASS_COUNT=0
FAIL_COUNT=0
pass() { echo "  PASS: $1"; PASS_COUNT=$((PASS_COUNT + 1)); }
fail() { echo "  FAIL: $1"; FAIL_COUNT=$((FAIL_COUNT + 1)); }
check() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected $3, got $2)"; fi; }
contains() { if grep -q "$3" "$2"; then pass "$1"; else fail "$1 (no '$3' in $(head -c 200 "$2"))"; fi; }

if ! command -v curl >/dev/null; then echo "SKIP: curl not installed"; exit 0; fi
if [ ! -x "$CLEAN_SERVER" ]; then echo "SKIP: clean-server binary not found at $CLEAN_SERVER"; exit 0; fi
if [ ! -x "$CLN" ]; then echo "SKIP: cln compiler not found at $CLN"; exit 0; fi

mkdir -p "$WORK_DIR/app/server" "$WORK_DIR/app/ui/web/pages"
cat > "$WORK_DIR/main.cln" <<'EOF'
package: RoutesPages
	version: "1.0.0"

	target: server
		plugins: [frame.ui, frame.server]
		entry: app/server/main.cln
EOF
cat > "$WORK_DIR/app/server/main.cln" <<EOF
libraries: server, ui

server:
	port: $PORT

start:
	print("ready")

endpoints:
	GET "/boom" :
		error("the endpoint failed")
		return server.json({ ok: true })
EOF
cat > "$WORK_DIR/app/server/routes.cln" <<'EOF'
libraries: server

routes:
	error: 404 to "pages/not-found.html"
	error: 500 to "pages/oops.html"
	rewrite: "/u/:username" to "pages/profile.html"
		resolve: username to findUser(username)

functions:
	string? findUser(string handle)
		if handle == "ann"
			return "Ann Lee"
		return none
EOF
printf '<!DOCTYPE html>\n<html><body><h1>Nothing here</h1></body></html>\n' > "$WORK_DIR/app/ui/web/pages/not-found.html"
printf '<!DOCTYPE html>\n<html><body><h1>Something broke</h1></body></html>\n' > "$WORK_DIR/app/ui/web/pages/oops.html"
printf '<!DOCTYPE html>\n<html><body><h1>Profile of {name}</h1></body></html>\n' > "$WORK_DIR/app/ui/web/pages/profile.html"
printf 'functions:\n\tany load(Request req)\n\t\treturn { name: req.params.username }\n' > "$WORK_DIR/app/ui/web/pages/profile.cln"

if ! (cd "$WORK_DIR" && "$CLN" compile main.cln -o app.wasm > compile.log 2>&1); then
    cat "$WORK_DIR/compile.log"
    echo "FAIL: routes-pages (compile)"
    exit 1
fi
(cd "$WORK_DIR" && exec "$CLEAN_SERVER" app.wasm --port "$PORT") > "$WORK_DIR/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
    curl -s -o /dev/null "http://127.0.0.1:$PORT/u/ann" && break
    sleep 0.1
done

get() { curl -s -o "$WORK_DIR/body" -w "%{http_code}" "$@"; }

echo "== error pages =="
check "unknown URL, page request: 404" "$(get -H 'Accept: text/html' "http://127.0.0.1:$PORT/nope")" "404"
contains "unknown URL renders the 404 page" "$WORK_DIR/body" "Nothing here"
check "unknown URL, API client: 404" "$(get -H 'Accept: application/json' "http://127.0.0.1:$PORT/nope")" "404"
contains "API client keeps the JSON envelope" "$WORK_DIR/body" "NOT_FOUND"
check "failing endpoint, page request: 500" "$(get -H 'Accept: text/html' "http://127.0.0.1:$PORT/boom")" "500"
contains "failing endpoint renders the 500 page" "$WORK_DIR/body" "Something broke"

echo "== rewrite and resolve =="
check "rewrite with a resolved value: 200" "$(get -H 'Accept: text/html' "http://127.0.0.1:$PORT/u/ann")" "200"
contains "the page reads the resolved value" "$WORK_DIR/body" "Profile of Ann Lee"
check "rewrite whose resolve: finds none: 404" "$(get -H 'Accept: text/html' "http://127.0.0.1:$PORT/u/bob")" "404"
contains "a resolved none renders the 404 page" "$WORK_DIR/body" "Nothing here"

echo
if [ "$FAIL_COUNT" -eq 0 ]; then
    echo "PASS: routes-pages ($PASS_COUNT checks)"
else
    tail -20 "$WORK_DIR/server.log"
    echo "FAIL: routes-pages ($FAIL_COUNT of $((PASS_COUNT + FAIL_COUNT)) checks failed)"
    exit 1
fi
