#!/bin/bash
# Integration test: a STREAM endpoint owns its URL over a page of the same
# URL, as a GET endpoint does (server.md §3.10: STREAM routes are registered
# as GET; frame.ui Phase 1b: an endpoint's URL is not routed as a page).
#
#   1. pages/live.html and `STREAM "/live"` — GET /live answers the event
#      stream, not the page.
#   2. pages/about.html with no endpoint — GET /about still renders the page.
#
# Requires curl, a cln compiler and clean-server. The last line is a
# PASS:/FAIL: verdict (a SKIP: line means a prerequisite is missing).

set -u

WORK_DIR="$(mktemp -d)"
SERVER_PID=""
trap 'rm -rf "$WORK_DIR"; [ -n "$SERVER_PID" ] && kill "$SERVER_PID" 2>/dev/null' EXIT

CLEAN_SERVER="${CLEAN_SERVER:-${CLEEN_SERVER:-$HOME/.cleen/bin/clean-server}}"
CLN="${CLN:-${CLEEN_CLN:-$HOME/.cleen/bin/cln}}"
PORT="${CLEEN_TEST_PORT:-${PORT:-3478}}"

PASS_COUNT=0
FAIL_COUNT=0
pass() { echo "  PASS: $1"; PASS_COUNT=$((PASS_COUNT + 1)); }
fail() { echo "  FAIL: $1"; FAIL_COUNT=$((FAIL_COUNT + 1)); }
check() { if [ "$2" = "$3" ]; then pass "$1"; else fail "$1 (expected $3, got $2)"; fi; }
contains() { if grep -q "$3" "$2"; then pass "$1"; else fail "$1 (no '$3' in $(head -c 200 "$2"))"; fi; }
lacks() { if grep -q "$3" "$2"; then fail "$1 (found '$3')"; else pass "$1"; fi; }

if ! command -v curl >/dev/null; then echo "SKIP: curl not installed"; exit 0; fi
if [ ! -x "$CLEAN_SERVER" ]; then echo "SKIP: clean-server binary not found at $CLEAN_SERVER"; exit 0; fi
if [ ! -x "$CLN" ]; then echo "SKIP: cln compiler not found at $CLN"; exit 0; fi

mkdir -p "$WORK_DIR/app/server" "$WORK_DIR/app/ui/web/pages"
cat > "$WORK_DIR/main.cln" <<'EOF'
package: StreamOwnsUrl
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
	STREAM "/live" :
		stream.emit("tick from the stream")
		stream.close()
EOF
printf '<!DOCTYPE html>\n<html><body><h1>Live page</h1></body></html>\n' > "$WORK_DIR/app/ui/web/pages/live.html"
printf '<!DOCTYPE html>\n<html><body><h1>About page</h1></body></html>\n' > "$WORK_DIR/app/ui/web/pages/about.html"

if ! (cd "$WORK_DIR" && "$CLN" compile main.cln -o app.wasm > compile.log 2>&1); then
    cat "$WORK_DIR/compile.log"
    echo "FAIL: stream-owns-url (compile)"
    exit 1
fi
(cd "$WORK_DIR" && exec "$CLEAN_SERVER" app.wasm --port "$PORT") > "$WORK_DIR/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 50); do
    curl -s -o /dev/null "http://127.0.0.1:$PORT/about" && break
    sleep 0.1
done

get() { curl -s --max-time 5 -o "$WORK_DIR/body" -w "%{http_code}" "$@"; }

echo "== STREAM endpoint owns its URL =="
check "GET /live: 200" "$(get "http://127.0.0.1:$PORT/live")" "200"
contains "GET /live answers the event stream" "$WORK_DIR/body" "tick from the stream"
lacks "GET /live does not render the page" "$WORK_DIR/body" "Live page"

echo "== a page with no endpoint is still routed =="
check "GET /about: 200" "$(get "http://127.0.0.1:$PORT/about")" "200"
contains "GET /about renders the page" "$WORK_DIR/body" "About page"

echo
if [ "$FAIL_COUNT" -eq 0 ]; then
    echo "PASS: stream-owns-url ($PASS_COUNT checks)"
else
    tail -20 "$WORK_DIR/server.log"
    echo "FAIL: stream-owns-url ($FAIL_COUNT of $((PASS_COUNT + FAIL_COUNT)) checks failed)"
    exit 1
fi
