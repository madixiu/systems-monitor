#!/usr/bin/env bash
set -Eeuo pipefail

ROOT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
DEPLOY_TARGET="${DEPLOY_TARGET:-pak@192.168.12.200}"
SERVER_BINARY="$ROOT_DIR/server/target/release/pak-monitor-server"
UPDATER_BINARY="$ROOT_DIR/agent/target/x86_64-pc-windows-gnu/release/pak-monitor-updater.exe"
REMOTE_STAGE=""
REMOTE_SCRIPT=""
DEPLOY_DONE=0

cleanup() {
  local status=$?
  trap - EXIT

  if [[ -n "$REMOTE_STAGE" ]] && (( DEPLOY_DONE )); then
    ssh "$DEPLOY_TARGET" "rm -rf -- '$REMOTE_STAGE'" >/dev/null 2>&1 ||
      printf 'Warning: could not remove remote staging directory %s\n' "$REMOTE_STAGE" >&2
  elif [[ -n "$REMOTE_STAGE" ]]; then
    printf 'Remote staging kept for diagnosis: %s\n' "$REMOTE_STAGE" >&2
  fi
  if [[ -n "$REMOTE_SCRIPT" ]]; then
    rm -f -- "$REMOTE_SCRIPT"
  fi
  exit "$status"
}
trap cleanup EXIT

for command in cargo rsync ssh; do
  if ! command -v "$command" >/dev/null 2>&1; then
    printf 'Required command not found: %s\n' "$command" >&2
    exit 1
  fi
done

printf 'Building backend server...\n'
cargo build --manifest-path "$ROOT_DIR/server/Cargo.toml" --release

printf 'Building Windows x64 updater artifact...\n'
cargo build --manifest-path "$ROOT_DIR/agent/Cargo.toml" \
  --release --target x86_64-pc-windows-gnu --bin pak-monitor-updater

for binary in "$SERVER_BINARY" "$UPDATER_BINARY"; do
  if [[ ! -x "$binary" ]]; then
    printf 'Required binary was not produced: %s\n' "$binary" >&2
    exit 1
  fi
done

printf 'Creating remote staging directory on %s...\n' "$DEPLOY_TARGET"
REMOTE_STAGE="$(ssh "$DEPLOY_TARGET" 'mkdir -p "$HOME/.cache" && mktemp -d "$HOME/.cache/pak-monitor-backend.XXXXXXXX"')"
if [[ ! "$REMOTE_STAGE" =~ ^/[A-Za-z0-9._/-]*/\.cache/pak-monitor-backend\.[A-Za-z0-9]{8}$ ]] ||
  [[ "$REMOTE_STAGE" == *"/../"* ]]; then
  printf 'Unexpected remote staging path: %s\n' "$REMOTE_STAGE" >&2
  REMOTE_STAGE=""
  exit 1
fi

printf 'Transferring backend and updater artifact...\n'
rsync -az -- "$SERVER_BINARY" "$UPDATER_BINARY" "$DEPLOY_TARGET:$REMOTE_STAGE/"

REMOTE_SCRIPT="$(mktemp)"
cat > "$REMOTE_SCRIPT" <<'REMOTE_DEPLOY'
#!/usr/bin/env bash
set -Eeuo pipefail

stage="$1"
server_binary="/opt/pak-monitor/pak-monitor-server"
updater_dir="$HOME/Desktop/pak-monitor-windows"
updater_binary="$updater_dir/pak-monitor-updater.exe"
server_service="pak-monitor"
server_backup="$stage/pak-monitor-server.previous"
updater_backup="$stage/pak-monitor-updater.exe.previous"
server_had_binary=0
updater_had_binary=0
server_stopped=0
server_updated=0
updater_updated=0

report_error() {
  local line="$1"
  local command="$2"
  printf 'Remote deployment failed at line %s: %s\n' "$line" "$command" >&2
}
trap 'report_error "$LINENO" "$BASH_COMMAND"' ERR

recover() {
  local status=$?
  trap - EXIT ERR

  if (( status != 0 )); then
    printf 'Deployment failed; restoring previous files where possible.\n' >&2
    if (( server_updated )); then
      sudo systemctl stop "$server_service" >/dev/null 2>&1 || true
      if (( server_had_binary )); then
        sudo install -o root -g pak -m 755 "$server_backup" "$server_binary" || true
      fi
    fi
    if (( updater_updated && updater_had_binary )); then
      install -m 755 "$updater_backup" "$updater_binary" || true
    elif (( updater_updated )); then
      rm -f -- "$updater_binary" || true
    fi
    if (( server_stopped )); then
      sudo systemctl start "$server_service" || true
    fi
    printf '\nRecent %s service log:\n' "$server_service" >&2
    sudo journalctl -u "$server_service" -n 30 --no-pager >&2 || true
  fi
  exit "$status"
}
trap recover EXIT

test -s "$stage/pak-monitor-server"
test -s "$stage/pak-monitor-updater.exe"
command -v curl >/dev/null
sudo -v

if [[ -f "$server_binary" ]]; then
  cp -p "$server_binary" "$server_backup"
  server_had_binary=1
fi
mkdir -p "$updater_dir"
if [[ -f "$updater_binary" ]]; then
  cp -p "$updater_binary" "$updater_backup"
  updater_had_binary=1
fi

sudo systemctl stop "$server_service"
server_stopped=1

server_updated=1
sudo install -o root -g pak -m 755 "$stage/pak-monitor-server" "$server_binary"
updater_updated=1
install -m 755 "$stage/pak-monitor-updater.exe" "$updater_binary"

sudo systemctl start "$server_service"
for attempt in {1..30}; do
  if curl --fail --silent --show-error --max-time 2 \
    http://127.0.0.1:8080/health >/dev/null 2>&1; then
    break
  fi
  if (( attempt == 30 )); then
    printf 'Backend health check failed after restart.\n' >&2
    sudo systemctl status "$server_service" --no-pager >&2 || true
    sudo journalctl -u "$server_service" -n 50 --no-pager >&2 || true
    exit 1
  fi
  sleep 1
done

sudo systemctl is-active --quiet "$server_service"
server_stopped=0
server_updated=0
updater_updated=0
printf 'Backend deployment successful. Updater artifact: %s\n' "$updater_binary"
REMOTE_DEPLOY

chmod 700 "$REMOTE_SCRIPT"
rsync -az -- "$REMOTE_SCRIPT" "$DEPLOY_TARGET:$REMOTE_STAGE/deploy-remote.sh"
printf 'Deploying backend to %s (sudo may prompt for the server password)...\n' "$DEPLOY_TARGET"
ssh -tt "$DEPLOY_TARGET" \
  "bash '$REMOTE_STAGE/deploy-remote.sh' '$REMOTE_STAGE'"
DEPLOY_DONE=1
