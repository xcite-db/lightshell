#!/bin/sh
# Starts lightshell, also finding a Node.js that install.sh put under ~/.lightshell/tools.
# Options are passed on, for example: ./start.sh --port 8000
HERE=$(cd "$(dirname "$0")" && pwd)
PATH="${LIGHTSHELL_TOOLS:-$HOME/.lightshell/tools}/bin:$PATH"
export PATH
exec node "$HERE/server/dist/index.js" "$@"
