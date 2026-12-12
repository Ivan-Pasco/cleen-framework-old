#!/usr/bin/env python3
"""Fail when the text the MCP server hands to AI clients names a removed form.

`list_plugins` / `get_plugin_examples` read each plugin's plugin.toml and its
patterns/*.cln. An AI that follows a removed name there writes code the
plugin rejects (cleen-framework-old #98: the live-feed pattern still said
FEED, which frame.server rejects naming STREAM, foundation/docs/libraries/
server.md section 3.10).

Usage: scripts/check-ai-text.py [framework-root]
"""
import pathlib
import re
import sys

# (pattern, what to write instead)
REMOVED = [
    (re.compile(r"\bFEED\b"), "STREAM (FEED was renamed, server.md 3.10)"),
    (re.compile(r"\bfeed\.(emit|emitEvent|close|retry|isConnected)\b"),
     "stream.<method> (feed.* was renamed, server.md 3.10)"),
]


def main() -> int:
    root = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else ".").resolve()
    files = sorted(root.glob("plugins/*/plugin.toml")) + sorted(
        root.glob("plugins/*/patterns/*.cln")
    )
    problems = []
    for path in files:
        for number, line in enumerate(path.read_text().splitlines(), 1):
            # An entry that records a removed name (`removed = "..."`) is
            # how the plugin names the replacement; it is meant to say it.
            if re.search(r"\bremoved\s*=", line):
                continue
            for pattern, instead in REMOVED:
                if pattern.search(line):
                    problems.append(
                        f"{path.relative_to(root)}:{number}: names a removed form; write {instead}\n    {line.strip()}"
                    )
    for problem in problems:
        print(problem)
    if problems:
        print(f"{len(problems)} line(s) of AI-facing text name removed forms")
        return 1
    print(f"AI-facing text: {len(files)} files clean")
    return 0


if __name__ == "__main__":
    sys.exit(main())
