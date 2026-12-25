import { forkBuildIdentity } from "@t3tools/shared/forkBuildIdentity";

import { shellSingleQuote } from "./command.ts";

export const forkSshRecovery =
  "Install the audited fork package on the SSH host, or pin its audited standalone CLI with T3CODE_SSH_FORK_CLI_SHA256. See https://github.com/soupslurpr/t3code/blob/main/docs/operations/local-arch-package.md#desktop-ssh. For another running installation, use its own pairing URL.";

export interface RunningForkBuild {
  readonly version: string;
  readonly revision: string | null;
}

export function buildForkRunner(input: {
  readonly nodeEnv: string;
  readonly nodeScriptPath: string;
  readonly version: string;
  readonly runningBuild?: RunningForkBuild | undefined;
}) {
  const identity = `${forkBuildIdentity.repository} ${forkBuildIdentity.channel}`;
  const expectedVersion = input.runningBuild?.version ?? input.version;
  const sourceCheck = expectedVersion
    ? `[ "$T3_ID" = ${shellSingleQuote(`${identity} ${expectedVersion}`)} ]`
    : `[ "\${T3_ID% *}" = ${shellSingleQuote(identity)} ]`;
  const revisionArgument = input.runningBuild?.revision
    ? ` ${shellSingleQuote(input.runningBuild.revision)}`
    : "";
  const select = input.nodeScriptPath
    ? `ensure_remote_node_path || return 1
  T3_EXE=node
  T3_ENTRY=${shellSingleQuote(input.nodeScriptPath)}
  matches_fork_build`
    : `T3_PACKAGE=t3code-soupslurpr-bin
  T3_ROOT="$(pacman -Qlq "$T3_PACKAGE" 2>/dev/null | sed -n 's,/resources/app[.]asar$,,p')"
  T3_EXE="$T3_ROOT/t3code"
  T3_ASAR="$T3_ROOT/resources/app.asar"
  if [ -n "$T3_ROOT" ] && [ "$(pacman -Qqo "$T3_EXE" 2>/dev/null)" = "$T3_PACKAGE" ] &&
     [ "$(pacman -Qqo "$T3_ASAR" 2>/dev/null)" = "$T3_PACKAGE" ]; then
    export ELECTRON_RUN_AS_NODE=1
    T3_ENTRY="$T3_ASAR/apps/server/dist/bin.mjs"
    if matches_fork_build; then
      unset T3CODE_CLI_PATH T3CODE_NPM_LAUNCHER_PATH
      export T3CODE_RESOURCE_MONITOR_PATH="$T3_ROOT/resources/resource-monitor/t3-resource-monitor"
      return 0
    fi
    unset ELECTRON_RUN_AS_NODE
  fi
  T3_PIN="\${T3CODE_SSH_FORK_CLI_SHA256:-}"
  [ "\${#T3_PIN}" -eq 64 ] || return 1
  case "$T3_PIN" in
    *[!0-9a-f]*) return 1 ;;
  esac
  T3_ENTRY=""
  T3_VERSION=${shellSingleQuote(expectedVersion)}
  T3_PIN_ROOT="$HOME/.t3/ssh-pinned"
  T3_STAGE_DIR="$T3_PIN_ROOT/$T3_PIN"
  for T3_CANDIDATE in "$(command -v t3 2>/dev/null || :)" "$HOME/.t3/runtime/versions/$T3_VERSION/t3"; do
    [ -f "$T3_CANDIDATE" ] && [ -x "$T3_CANDIDATE" ] || continue
    T3_REAL="$T3_CANDIDATE"
    T3_DEPTH=0
    while [ -L "$T3_REAL" ] && [ "$T3_DEPTH" -lt 40 ]; do
      T3_LINK="$(readlink "$T3_REAL")" || break
      case "$T3_LINK" in
        /*) T3_REAL="$T3_LINK" ;;
        *) T3_REAL="$(dirname "$T3_REAL")/$T3_LINK" ;;
      esac
      T3_DEPTH=$((T3_DEPTH + 1))
    done
    T3_REAL_DIR="$(cd "$(dirname "$T3_REAL")" 2>/dev/null && pwd -P)" || continue
    # Stage a private copy beside symlinks to the archive siblings so both Linux and Darwin keep a
    # non-deleted executable path, offset-0 hashing, execute bits, and client/native asset lookup.
    [ ! -L "$HOME/.t3" ] && [ ! -L "$T3_PIN_ROOT" ] && [ ! -L "$T3_STAGE_DIR" ] || continue
    if [ ! -e "$T3_PIN_ROOT" ]; then (umask 077 && mkdir -p "$T3_PIN_ROOT") || continue; fi
    [ ! -L "$HOME/.t3" ] && [ ! -L "$T3_PIN_ROOT" ] && [ -d "$T3_PIN_ROOT" ] || continue
    chmod 0700 "$T3_PIN_ROOT" || continue
    if [ ! -e "$T3_STAGE_DIR" ]; then (umask 077 && mkdir "$T3_STAGE_DIR" 2>/dev/null) || [ -d "$T3_STAGE_DIR" ] || continue; fi
    [ ! -L "$T3_STAGE_DIR" ] && [ -d "$T3_STAGE_DIR" ] || continue
    chmod 0700 "$T3_STAGE_DIR" || continue
    T3_TMP="$(umask 077 && mktemp "$T3_STAGE_DIR/.tmp.XXXXXX")" || continue
    cat < "$T3_REAL" > "$T3_TMP" || { rm -f "$T3_TMP"; continue; }
    # A checksum of a shell or npm shim would leave the runtime it dispatches to unverified.
    case "$( (od -An -N4 -tx1 "$T3_TMP" 2>/dev/null || :) | tr -d '[:space:]')" in
      7f454c46|cffaedfe|feedfacf|cafebabe|bebafeca|cafebabf|bfbafeca) ;;
      *) rm -f "$T3_TMP"; continue ;;
    esac
    if command -v sha256sum >/dev/null 2>&1; then
      T3_SUM="$(sha256sum < "$T3_TMP")" || { rm -f "$T3_TMP"; continue; }
    else
      T3_SUM="$(shasum -a 256 < "$T3_TMP")" || { rm -f "$T3_TMP"; continue; }
    fi
    if [ "\${T3_SUM%% *}" = "$T3_PIN" ] && chmod 0700 "$T3_TMP"; then
      if [ "$T3_REAL_DIR" != "$T3_STAGE_DIR" ]; then
        for T3_SIBLING in client resource-monitor node_modules resources desktop-native lib; do
          if [ -e "$T3_REAL_DIR/$T3_SIBLING" ]; then
            if [ "$(readlink "$T3_STAGE_DIR/$T3_SIBLING" 2>/dev/null || :)" != "$T3_REAL_DIR/$T3_SIBLING" ] &&
               { [ ! -d "$T3_STAGE_DIR/$T3_SIBLING" ] || [ -L "$T3_STAGE_DIR/$T3_SIBLING" ]; }; then
              ln -sfn "$T3_REAL_DIR/$T3_SIBLING" "$T3_STAGE_DIR/$T3_SIBLING"
            fi
          elif [ -L "$T3_STAGE_DIR/$T3_SIBLING" ]; then
            rm -f "$T3_STAGE_DIR/$T3_SIBLING"
          fi
        done
      fi
      T3_EXE="$T3_TMP"
      if matches_fork_build; then
        T3_PUBLISHED=""
        for T3_SLOT in t3 t3.1 t3.2 t3.3 t3.4 t3.5 t3.6 t3.7 t3.8; do
          T3_DEST="$T3_STAGE_DIR/$T3_SLOT"
          if [ ! -d "$T3_DEST" ] && [ ! -L "$T3_DEST" ] && ln "$T3_TMP" "$T3_DEST" 2>/dev/null; then
            rm -f "$T3_TMP"
            T3_PUBLISHED="$T3_DEST"
            break
          fi
          T3_EXISTING_SUM=""
          if [ -f "$T3_DEST" ] && [ ! -L "$T3_DEST" ] && [ -x "$T3_DEST" ]; then
            if command -v sha256sum >/dev/null 2>&1; then
              T3_EXISTING_SUM="$(sha256sum < "$T3_DEST" 2>/dev/null || :)"
            else
              T3_EXISTING_SUM="$(shasum -a 256 < "$T3_DEST" 2>/dev/null || :)"
            fi
          fi
          if [ "\${T3_EXISTING_SUM%% *}" = "$T3_PIN" ]; then
            rm -f "$T3_TMP"
            T3_PUBLISHED="$T3_DEST"
            break
          fi
        done
        if [ -z "$T3_PUBLISHED" ]; then
          rm -f "$T3_TMP"
          continue
        fi
        T3_EXE="$T3_PUBLISHED"
        unset T3CODE_CLI_PATH T3CODE_NPM_LAUNCHER_PATH
        return 0
      fi
    fi
    rm -f "$T3_TMP"
  done
  return 1`;
  return `#!/bin/sh
set -eu
${input.nodeScriptPath ? input.nodeEnv : ""}
fork_cli() {
  if [ -n "$T3_ENTRY" ]; then set -- "$T3_ENTRY" "$@"; fi
  exec "$T3_EXE" "$@"
}
matches_fork_build() {
  T3_ID="$(T3CODE_HOME=/dev/null fork_cli __ssh-fork-identity${revisionArgument} 2>/dev/null)" && ${sourceCheck}
}
select_fork_cli() {
  ${select}
}
if [ "$#" -gt 0 ]; then
  if select_fork_cli; then fork_cli "$@"; fi
  printf '%s\\n' ${shellSingleQuote(forkSshRecovery)} >&2
  exit 1
fi`;
}
