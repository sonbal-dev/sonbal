#!/bin/sh
# Sonbal installer for macOS and Linux. No root needed.
#   curl -fsSL <address>/install.sh | sh
# It uses Node 22+ that an earlier run downloaded or that is on PATH, else downloads the newest Node LTS from nodejs.org
# (checked against its SHASUMS256.txt) into <home>/node; installs Sonbal into <home>/app; writes the launcher <home>/bin/sonbal
# and links it from ~/.local/bin; then runs `sonbal setup`. Running it again updates Sonbal. Keys are never asked for here.
# Settings (environment variables): SONBAL_FROM (bundle path or https address; default: the latest release), SONBAL_HOME
# (default ~/.sonbal), SONBAL_NO_PATH=1 (no ~/.local/bin link), SONBAL_SETUP_ARGS (arguments for `sonbal setup`).
# Every step prints one line: "ok   <step>: <detail>" or "fail <step>: <cause> -> <fix>", and the first failure stops it.
set -u

ok() { printf 'ok   %s: %s\n' "$1" "$2"; }
fail() { printf 'fail %s: %s -> %s\n' "$1" "$2" "$3"; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "$2" "$1 was not found" "install $1, then run this again"; }
sha256() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
node_major() { "$1" -v 2>/dev/null | sed -n 's/^v\([0-9][0-9]*\)\..*/\1/p'; }

main() {
  need curl download
  need tar unpack
  SB_HOME="${SONBAL_HOME:-$HOME/.sonbal}"
  FROM="${SONBAL_FROM:-https://github.com/sonbal-dev/sonbal/releases/latest/download/sonbal.tar.gz}"
  TMP="$(mktemp -d 2>/dev/null || mktemp -d -t sonbal)"
  trap 'rm -rf "$TMP"' EXIT
  mkdir -p "$SB_HOME"

  # 1. Node
  NODE=""
  OWN="$SB_HOME/node/bin/node"
  if [ -x "$OWN" ] && [ "$(node_major "$OWN")" -ge 22 ] 2>/dev/null; then NODE="$OWN"; ok node "using $OWN ($("$OWN" -v))"; fi
  if [ -z "$NODE" ] && command -v node >/dev/null 2>&1; then
    P="$(command -v node)"
    if [ "$(node_major "$P")" -ge 22 ] 2>/dev/null; then NODE="$P"; ok node "using $P ($("$P" -v))"; fi
  fi
  if [ -z "$NODE" ]; then
    case "$(uname -s)" in Darwin) OS=darwin ;; Linux) OS=linux ;; *) fail node "this system ($(uname -s)) has no Node build here" "install Node 22 or later yourself and run this again" ;; esac
    case "$(uname -m)" in x86_64|amd64) ARCH=x64 ;; arm64|aarch64) ARCH=arm64 ;; *) fail node "no Node build for $(uname -m)" "install Node 22 or later yourself and run this again" ;; esac
    # index.tab: version, date, files, npm, v8, uv, zlib, openssl, modules, lts, security; newest first.
    curl -fsSL https://nodejs.org/dist/index.tab -o "$TMP/index.tab" || fail node "could not read nodejs.org/dist/index.tab" "check the internet connection"
    VER="$(awk -F'\t' -v k="$OS-$ARCH" 'NR>1 && $10!="-" && index(","$3",", ","k",") {print $1; exit}' "$TMP/index.tab")"
    [ -n "$VER" ] || fail node "no Node LTS build for $OS-$ARCH was listed" "install Node 22 or later yourself and run this again"
    NAME="node-$VER-$OS-$ARCH.tar.gz"
    curl -fsSL "https://nodejs.org/dist/$VER/$NAME" -o "$TMP/$NAME" || fail node "the Node download failed" "check the internet connection and run this again"
    WANT="$(curl -fsSL "https://nodejs.org/dist/$VER/SHASUMS256.txt" | awk -v n="$NAME" '$2==n {print $1}')"
    [ -n "$WANT" ] && [ "$(sha256 "$TMP/$NAME")" = "$WANT" ] || fail node "$NAME does not match nodejs.org's SHASUMS256.txt" "run this again; if it fails the same way, install Node 22 or later yourself"
    mkdir -p "$TMP/node" && tar -xzf "$TMP/$NAME" -C "$TMP/node" || fail node "could not unpack $NAME" "run this again"
    rm -rf "$SB_HOME/node" && mv "$TMP/node/node-$VER-$OS-$ARCH" "$SB_HOME/node"
    NODE="$OWN"
    RUN="$("$NODE" -v 2>&1)" || fail node "the downloaded Node does not start: $RUN" "install the library it names (on Debian/Ubuntu: sudo apt install libatomic1), or Node 22 or later yourself, then run this again"
    ok node "downloaded Node $VER (checksum ok) to $SB_HOME/node"
  fi

  # 2. The release bundle
  BUNDLE="$TMP/sonbal.tar.gz"
  SUM=""
  case "$FROM" in
    http://*|https://*)
      curl -fsSL "$FROM" -o "$BUNDLE" || fail download "could not download $FROM" "check the address and the internet connection"
      SUM="$(curl -fsSL "$FROM.sha256")" || fail download "could not download $FROM.sha256" "the release must carry its .sha256 file; check the address" ;;
    *)
      [ -f "$FROM" ] || fail download "$FROM was not found" "set SONBAL_FROM to the bundle file or address"
      cp "$FROM" "$BUNDLE"
      [ -f "$FROM.sha256" ] && SUM="$(cat "$FROM.sha256")" ;;
  esac
  if [ -n "$SUM" ]; then
    [ "$(sha256 "$BUNDLE")" = "$(printf '%s' "$SUM" | awk '{print $1}')" ] || fail download "the bundle does not match its .sha256" "download it again"
    ok download "$FROM (checksum ok)"
  else
    ok download "$FROM (local file without a .sha256: not checked)"
  fi

  # 3. Stop a running Sonbal of this home before replacing its files
  APP="$SB_HOME/app"
  CLI="$APP/dist/cli.mjs"
  if [ -f "$CLI" ]; then SONBAL_HOME="$SB_HOME" "$NODE" "$CLI" stop >/dev/null 2>&1; ok stop "stopped the running Sonbal (if any)"; fi

  # 4. Unpack
  mkdir -p "$TMP/x" && tar -xzf "$BUNDLE" -C "$TMP/x" && [ -f "$TMP/x/sonbal/dist/cli.mjs" ] || fail unpack "the bundle could not be unpacked or has no dist/cli.mjs" "download it again"
  rm -rf "$APP" && mv "$TMP/x/sonbal" "$APP" || fail unpack "could not replace $APP" "close programs using Sonbal, then run this again"
  VERSION="$("$NODE" -e 'process.stdout.write(require(process.argv[1]).version)' "$APP/package.json" 2>/dev/null)"
  ok install "Sonbal $VERSION in $APP"

  # 5. Launcher
  mkdir -p "$SB_HOME/bin"
  # Absolute paths: the launcher is also run through the ~/.local/bin link, where its own folder is not the home.
  q() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
  {
    echo '#!/bin/sh'
    [ -n "${SONBAL_HOME:-}" ] && echo "export SONBAL_HOME=$(q "$SB_HOME")"
    echo "exec $(q "$NODE") $(q "$CLI") \"\$@\""
  } > "$SB_HOME/bin/sonbal"
  chmod +x "$SB_HOME/bin/sonbal"
  ok launcher "$SB_HOME/bin/sonbal"

  # 6. PATH: a link in ~/.local/bin
  if [ -n "${SONBAL_NO_PATH:-}" ]; then ok path "left unchanged (SONBAL_NO_PATH)"
  else
    mkdir -p "$HOME/.local/bin" && ln -sf "$SB_HOME/bin/sonbal" "$HOME/.local/bin/sonbal"
    case ":$PATH:" in *":$HOME/.local/bin:"*) ok path "linked $HOME/.local/bin/sonbal" ;;
      *) ok path "linked $HOME/.local/bin/sonbal; add $HOME/.local/bin to your PATH (or run $SB_HOME/bin/sonbal)" ;; esac
  fi

  # 7. Setup
  # shellcheck disable=SC2086
  if SONBAL_HOME="$SB_HOME" "$NODE" "$CLI" setup ${SONBAL_SETUP_ARGS:-}; then
    echo "done: Sonbal $VERSION is installed. Run 'sonbal status' to check it."
  else
    echo "fail setup: a step above failed -> fix it, then run: sonbal setup"; exit 1
  fi
}

main "$@"
