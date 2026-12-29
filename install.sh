#!/bin/sh
# Installs or updates mctap for this user:
#   curl -fsSL https://raw.githubusercontent.com/unknownnf/mctap/main/install.sh | sh
set -eu

# In a function, so a download that breaks off halfway runs nothing.
main() {
  ref=${1:-main}
  from=https://raw.githubusercontent.com/unknownnf/mctap/$ref
  lib="${XDG_DATA_HOME:-$HOME/.local/share}/mctap"
  bin="$HOME/.local/bin"

  if ! node -e 'process.exit(parseInt(process.versions.node) < 22 ? 1 : 0)' 2>/dev/null; then
    echo 'mctap needs Node 22 or newer: https://nodejs.org' >&2
    exit 1
  fi

  if [ "$ref" != main ] && ! node -e 'process.exit(/^v[0-9]+[.][0-9]+[.][0-9]+$/.test(process.argv[1]) ? 0 : 1)' -- "$ref"; then
    echo 'Expected a release tag such as v0.1.0' >&2
    exit 1
  fi

  mkdir -p "$lib" "$bin"
  new=$(mktemp -d "$lib/new.XXXXXX")
  trap 'rm -rf "$new"' EXIT
  for file in mctap.mjs client.mjs login.mjs stats.mjs package.json; do
    if [ "$ref" = v0.1.0 ] && [ "$file" = stats.mjs ]; then continue; fi
    curl -fsSL "$from/$file" > "$new/$file"
  done
  chmod 755 "$new/mctap.mjs"
  mv -f "$new"/*.mjs "$new/package.json" "$lib/" # only once all of them are here

  # Git Bash can misinterpret quotes when converting paths for native Windows programs.
  case "$(uname -s)" in MINGW*|MSYS*) lib=$(cygpath -m "$lib") ;; esac
  # Quote the path for the launcher, including single quotes in directory names.
  entry=$(printf '%s' "$lib/mctap.mjs" | sed "s/'/'\\\\''/g")
  rm -f "$bin/mctap"
  cat > "$bin/mctap" <<END
#!/bin/sh
# Git Bash turns arguments that look like paths into Windows paths. Not in JSON, please.
export MSYS2_ARG_CONV_EXCL='{'
exec node '$entry' "\$@"
END
  chmod 755 "$bin/mctap"

  echo "Installed $bin/mctap"
  case ":$PATH:" in *":$bin:"*) ;; *) echo "To use it, add this to your shell's startup file, such as ~/.bashrc: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;; esac
}

main "$@"
