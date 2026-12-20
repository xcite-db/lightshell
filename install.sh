#!/usr/bin/env bash
# Sets up a new computer (Linux or macOS) to run lightshell: finds the programs it needs,
# gets the missing ones, then installs the npm packages and builds.
#
# What can be installed for one person goes under ~/.lightshell/tools and needs no
# administrator rights: Node.js, the GitHub CLI and a browser. What only the system's
# package manager provides (git, a C++ compiler, openssl) is installed with sudo, in one
# command, after asking.
#
#   ./install.sh             install what is missing
#   ./install.sh --check     only report; changes nothing
#   ./install.sh --yes       do not ask before running sudo
#   ./install.sh --no-sudo   never run sudo; print the commands that are left instead
#   ./install.sh --no-build  stop before "npm install" and "npm run build"
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
TOOLS=${LIGHTSHELL_TOOLS:-$HOME/.lightshell/tools}
BIN=$TOOLS/bin
NODE_MAJOR=22

CHECK=0 YES=0 NO_SUDO=0 BUILD=1
for a in "$@"; do
  case "$a" in
    --check) CHECK=1 ;;
    --yes | -y) YES=1 ;;
    --no-sudo) NO_SUDO=1 ;;
    --no-build) BUILD=0 ;;
    -h | --help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "install.sh: unknown option $a" >&2; exit 2 ;;
  esac
done

# Programs installed by an earlier run count as found.
PATH="$BIN:$PATH"

REPORT=''  # one line per program, shown at the end
LEFT=''    # commands that were not run and are left to the person
MISSING=0

say() { printf '%s\n' "$*"; }
step() { printf '\n== %s\n' "$*"; }
note() { REPORT="$REPORT$(printf '  %-10s %s' "$1" "$2")"$'\n'; }
lack() { MISSING=1; note "$1" "MISSING: $2"; }
die() { echo "install.sh: $*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

case "$(uname -s)" in
  Linux) OS=linux ;;
  Darwin) OS=darwin ;;
  *) die "this script is for Linux and macOS. On Windows, see the README." ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) ARCH=x64 GHARCH=amd64 ;;
  aarch64 | arm64) ARCH=arm64 GHARCH=arm64 ;;
  *) die "unsupported processor: $(uname -m)" ;;
esac
MUSL=0
if [ $OS = linux ] && ldd --version 2>&1 | grep -qi musl; then MUSL=1; fi

PM=''
if [ $OS = linux ]; then
  for p in apt-get dnf pacman zypper; do
    if have $p; then PM=$p; break; fi
  done
fi

# ---------------------------------------------------------------- helpers

TMP=''
cleanup() { [ -z "$TMP" ] || rm -rf "$TMP"; }
trap cleanup EXIT
tmpdir() { [ -n "$TMP" ] || TMP=$(mktemp -d); }

# download URL FILE
download() {
  if have curl; then curl -fsSL --retry 2 -o "$2" "$1"
  elif have wget; then wget -q -O "$2" "$1"
  else return 1; fi
}

sha256() {
  if have sha256sum; then sha256sum "$1" | cut -d' ' -f1
  else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# verify FILE EXPECTED-SHA256
verify() {
  [ -n "$2" ] || die "no checksum was published for $(basename "$1")"
  [ "$(sha256 "$1")" = "$2" ] || die "checksum of $(basename "$1") does not match; not installing it"
}

confirm() {
  [ $YES = 1 ] && return 0
  [ -r /dev/tty ] && [ -w /dev/tty ] || return 1
  local ans=''
  printf '%s [y/N] ' "$1" >/dev/tty
  read -r ans </dev/tty || return 1
  case "$ans" in y | Y | yes | Yes) return 0 ;; *) return 1 ;; esac
}

# as_root WHY COMMAND: runs a shell command as the administrator, after asking. When it
# may not, or the answer is no, the command is kept for the end and 1 is returned.
as_root() {
  if [ "$(id -u)" = 0 ]; then
    sh -c "$2"
    return
  fi
  if [ $NO_SUDO = 1 ] || ! have sudo; then
    LEFT="$LEFT  sudo sh -c '$2'"$'\n'
    return 1
  fi
  say "$1 This needs administrator rights:"
  say "  sudo sh -c '$2'"
  if confirm 'Run it now?'; then
    sudo sh -c "$2"
  else
    LEFT="$LEFT  sudo sh -c '$2'"$'\n'
    return 1
  fi
}

# The package manager's command to install the given packages.
pm_install() {
  case "$PM" in
    apt-get) echo "apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y $*" ;;
    dnf) echo "dnf install -y $*" ;;
    pacman) echo "pacman -Sy --needed --noconfirm $*" ;;
    zypper) echo "zypper --non-interactive install $*" ;;
  esac
}

# Runs the program with a timeout, for systems without the "timeout" command.
runs_within() {
  local secs=$1 pid watch
  shift
  "$@" >/dev/null 2>&1 &
  pid=$!
  (sleep "$secs" && kill -9 "$pid") >/dev/null 2>&1 &
  watch=$!
  if wait "$pid" 2>/dev/null; then
    kill "$watch" 2>/dev/null || true
    return 0
  fi
  kill "$watch" 2>/dev/null || true
  return 1
}

# ---------------------------------------------------------------- 1. system programs

c_compiler() { have g++ || have c++ || have clang++; }
node_ok() {
  have node && have npm && node -e '
    const [a, b] = process.versions.node.split(".").map(Number);
    process.exit((a === 20 && b >= 19) || (a === 22 && b >= 12) || a > 22 ? 0 : 1);' 2>/dev/null
}

step 'Programs from the system'
SYS=''  # packages to ask the package manager for
want() { SYS="$SYS $*"; }

have git || want git
have openssl || want openssl
have tar || want tar
have gzip || want gzip
have curl || have wget || want curl
if [ "$PM" = apt-get ] && [ ! -e /etc/ssl/certs/ca-certificates.crt ]; then want ca-certificates; fi
if [ $OS = linux ]; then
  # node-pty has no ready-made build for Linux, so "npm install" compiles it.
  if ! c_compiler || ! have make; then
    case "$PM" in
      apt-get) want build-essential ;;
      pacman) want base-devel ;;
      *) want gcc-c++ make ;;
    esac
  fi
  if ! have python3; then
    if [ "$PM" = pacman ]; then want python; else want python3; fi
  fi
fi

if [ $OS = darwin ]; then
  # git and the compiler both come with Apple's command line tools.
  if ! xcode-select -p >/dev/null 2>&1; then
    lack 'git' "Apple's command line tools are not installed. Run: xcode-select --install   then run this script again."
  fi
elif [ -n "$SYS" ]; then
  say "Missing:$SYS"
  if [ $CHECK = 1 ]; then
    :
  elif [ -z "$PM" ]; then
    say 'No known package manager (apt, dnf, pacman, zypper) was found; install these yourself.'
  else
    as_root 'Some programs come only from the system.' "$(pm_install $SYS)" || true
  fi
else
  say 'Nothing missing.'
fi

if have git; then note git "$(command -v git)"; elif [ $OS = linux ]; then lack git 'install the git package'; fi
if have openssl; then note openssl "$(command -v openssl)"; else lack openssl 'only needed for --https with a self-made certificate'; fi
if [ $OS = linux ]; then
  if c_compiler && have make && have python3; then note compiler 'found (C++ compiler, make, python3)'
  else lack compiler 'a C++ compiler, make and python3 are needed by "npm install"'; fi
fi

# ---------------------------------------------------------------- 2. Node.js

install_node() {
  [ $MUSL = 0 ] || { say 'Node.js publishes no build for this kind of Linux (musl); install the nodejs and npm packages.'; return 1; }
  have curl || have wget || { say 'Nothing to download with (curl or wget).'; return 1; }
  have tar || return 1
  tmpdir
  local base="https://nodejs.org/dist/latest-v$NODE_MAJOR.x" line sum file dir
  download "$base/SHASUMS256.txt" "$TMP/node-sums" || { say 'Could not reach nodejs.org.'; return 1; }
  line=$(grep -E "  node-v[0-9.]+-$OS-$ARCH\.tar\.gz\$" "$TMP/node-sums" | head -n 1)
  sum=${line%% *}
  file=${line##* }
  [ -n "$file" ] || { say "nodejs.org lists no build for $OS-$ARCH."; return 1; }
  say "Downloading $file"
  download "$base/$file" "$TMP/$file" || { say 'The download failed.'; return 1; }
  verify "$TMP/$file" "$sum"
  dir=${file%.tar.gz}
  mkdir -p "$TOOLS" "$BIN"
  rm -rf "${TOOLS:?}/$dir"
  tar -xzf "$TMP/$file" -C "$TOOLS"
  rm -f "$TOOLS/node"
  ln -s "$dir" "$TOOLS/node"
  for f in node npm npx; do ln -sf "../node/bin/$f" "$BIN/$f"; done
  hash -r
}

step 'Node.js'
if node_ok; then
  say "Found $(node -v)."
elif [ $CHECK = 0 ]; then
  if have node; then say "Found $(node -v), which is too old (20.19, or 22.12 and later, is needed)."; fi
  install_node || true
fi
if node_ok; then note node "$(node -v) at $(command -v node)"; else lack node 'version 20.19, or 22.12 and later, with npm'; fi

# ---------------------------------------------------------------- 3. GitHub CLI

install_gh() {
  have curl || have wget || return 1
  tmpdir
  local ver file ext=tar.gz plat=linux sum
  if [ $OS = darwin ]; then ext=zip plat=macOS; fi
  download https://api.github.com/repos/cli/cli/releases/latest "$TMP/gh-latest" || { say 'Could not reach github.com.'; return 1; }
  ver=$(sed -n 's/.*"tag_name": *"v\([0-9.]*\)".*/\1/p' "$TMP/gh-latest" | head -n 1)
  [ -n "$ver" ] || { say 'Could not tell the latest version of gh.'; return 1; }
  file="gh_${ver}_${plat}_$GHARCH.$ext"
  local base="https://github.com/cli/cli/releases/download/v$ver"
  say "Downloading $file"
  download "$base/$file" "$TMP/$file" || { say 'The download failed.'; return 1; }
  download "$base/gh_${ver}_checksums.txt" "$TMP/gh-sums" || { say 'The download failed.'; return 1; }
  sum=$(grep -E "  $file\$" "$TMP/gh-sums" | head -n 1)
  verify "$TMP/$file" "${sum%% *}"
  mkdir -p "$TMP/gh" "$BIN"
  if [ $ext = zip ]; then unzip -q "$TMP/$file" -d "$TMP/gh"; else tar -xzf "$TMP/$file" -C "$TMP/gh"; fi
  cp "$TMP/gh/${file%.$ext}/bin/gh" "$BIN/gh"
  chmod +x "$BIN/gh"
  hash -r
}

step 'GitHub CLI (gh)'
if have gh; then
  say 'Found.'
elif [ $CHECK = 0 ]; then
  install_gh || true
fi
if have gh; then note gh "$(command -v gh)"; else lack gh 'only needed for issues, pull requests and making GitHub repositories'; fi

# ---------------------------------------------------------------- 4. npm packages and the build

BUILT=0
if [ $CHECK = 0 ] && [ $BUILD = 1 ]; then
  step 'npm packages and build'
  if node_ok && { [ $OS = darwin ] || { c_compiler && have make && have python3; }; }; then
    (cd "$HERE" && npm install && npm run build)
    BUILT=1
  else
    say 'Skipped: Node.js or the compiler is still missing.'
  fi
fi

# ---------------------------------------------------------------- 5. a browser for Browser tabs

# The same places the server looks in (findBrowser in server/src/browser.ts).
find_browser() {
  if [ -n "${LIGHTSHELL_BROWSER:-}" ]; then echo "$LIGHTSHELL_BROWSER"; return; fi
  if [ -x "$BIN/chrome" ]; then echo "$BIN/chrome"; return; fi
  if [ $OS = darwin ]; then
    for p in '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' \
      '/Applications/Chromium.app/Contents/MacOS/Chromium' \
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'; do
      if [ -x "$p" ]; then echo "$p"; return; fi
    done
  else
    for n in google-chrome google-chrome-stable chromium chromium-browser microsoft-edge chrome; do
      if have $n; then command -v $n; return; fi
    done
    if [ -x /snap/bin/chromium ]; then echo /snap/bin/chromium; return; fi
  fi
  return 1
}

# Whether the browser can start at all here: it needs system libraries, and a way to
# confine its pages that some systems allow only to browsers installed system-wide.
browser_starts() {
  local flags='--headless --disable-gpu --no-first-run'
  if [ "$(id -u)" = 0 ]; then flags="$flags --no-sandbox"; fi  # as the server does for root
  tmpdir
  # shellcheck disable=SC2086
  runs_within 30 "$1" $flags "--user-data-dir=$TMP/profile" --dump-dom about:blank
}

# Chrome for Testing, Google's build of Chrome that is a plain folder.
install_local_chrome() {
  if [ $OS = linux ] && { [ $ARCH != x64 ] || [ $MUSL = 1 ]; }; then return 1; fi
  node_ok || return 1
  local out exe
  say 'Downloading Chrome for Testing'
  # yauzl lets the downloader unpack the archive where there is no unzip program.
  out=$(npx --yes -p @puppeteer/browsers@latest -p yauzl browsers install chrome@stable --path "$TOOLS/chrome" 2>&1) || {
    printf '%s\n' "$out" | sed -n '/^Error/,$p' | head -n 3
    say 'The download failed.'
    return 1
  }
  exe=$(printf '%s\n' "$out" | sed -n 's/^chrome@[^ ]* //p' | tail -n 1)
  [ -n "$exe" ] && [ -x "$exe" ] || { say 'The download failed.'; return 1; }
  if ! browser_starts "$exe"; then
    say 'It does not start on this system (missing libraries, or the system only lets a'
    say 'browser installed system-wide confine its pages), so it was removed again.'
    rm -rf "$TOOLS/chrome"
    return 1
  fi
  mkdir -p "$BIN"
  printf '#!/bin/sh\nexec "%s" "$@"\n' "$exe" >"$BIN/chrome"
  chmod +x "$BIN/chrome"
}

install_system_browser() {
  [ $OS = linux ] && [ -n "$PM" ] || return 1
  local cmd
  if [ "$PM" = apt-get ] && [ $ARCH = x64 ]; then
    # Google's own package: Ubuntu's "chromium" is a snap, and Debian's is not in Ubuntu.
    local deb=/tmp/lightshell-google-chrome.deb
    cmd="$(pm_install "$deb") ; rm -f $deb"
    if [ "$(id -u)" != 0 ] && { [ $NO_SUDO = 1 ] || ! have sudo; }; then
      LEFT="$LEFT  (a browser) download https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb and install it with: sudo apt-get install ./google-chrome-stable_current_amd64.deb"$'\n'
      return 1
    fi
    say 'Downloading Google Chrome'
    download https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb "$deb" || { say 'The download failed.'; return 1; }
    chmod 644 "$deb"
    as_root 'A browser that works here has to be installed system-wide.' "$cmd" || { rm -f "$deb"; return 1; }
  else
    as_root 'A browser that works here has to be installed system-wide.' "$(pm_install chromium)" || return 1
  fi
  hash -r
}

step 'Browser (for Browser tabs)'
if B=$(find_browser); then
  say "Found $B."
elif [ $CHECK = 0 ]; then
  install_local_chrome || install_system_browser || true
fi
if B=$(find_browser); then note browser "$B"; else lack browser 'only needed for Browser tabs: Chrome, Chromium or Edge'; fi

# ---------------------------------------------------------------- report

step 'Result'
printf '%s' "$REPORT"
if [ -n "$LEFT" ]; then
  say ''
  say 'Left for you to run (then run this script again):'
  printf '%s' "$LEFT"
fi
if [ $CHECK = 1 ]; then exit $MISSING; fi
say ''
if [ $BUILT = 1 ]; then
  say 'lightshell is built. Start it with:'
  say "  $HERE/start.sh"
  say ''
  say 'Before the first use:'
  say '  - Claude tabs use the sign-in of Claude Code; see "Sign-in and Anthropic'"'"'s terms" in the README.'
  if have gh && ! gh auth status >/dev/null 2>&1; then
    say '  - GitHub: run "gh auth login" once, in a shell tab or here.'
  fi
elif [ $BUILD = 1 ]; then
  say 'lightshell is not built yet: see what is missing above.'
fi
if [ -d "$BIN" ] && [ -n "$(ls -A "$BIN")" ]; then
  say ''
  say "Programs installed by this script are in $BIN. start.sh and the server"
  say 'find them there. To use them in your own terminal too, add this to your shell profile:'
  say "  export PATH=\"$BIN:\$PATH\""
fi
exit $MISSING
