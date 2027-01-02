#!/usr/bin/env bash
set -euo pipefail
[[ "$GITHUB_ACTIONS" == true && "$GITHUB_REF" == refs/heads/experiment/address-observer-proxy ]] || exit 1
exec 3>&1 >/dev/null 2>&1
umask 077
key=/usr/share/keyrings/relectric-cloudflare.gpg
repo=/etc/apt/sources.list.d/relectric-cloudflare.list
started=$(date +%s%3N)
stage=$1

# Only fixed labels and public measurements reach the workflow log.
report() {
  printf 'warp_probe %s\n' "$*" | sed -E 's/([0-9])/~\1/g' | tr '0-9' 'A-J' >&3
}
finish() {
  local rc=$?
  report "stage=$stage exit=$rc started=$started duration=$(( $(date +%s%3N) - started ))"
}
trap finish EXIT
warp() {
  local reply rc=0 reason=cli_error
  if [[ "$WARP_TERMS_ACCEPTED" == true ]]; then set -- --accept-tos "$@"; fi
  reply=$(timeout 12s warp-cli "$@" </dev/null 2>&1 | head -c 8192) || rc=$?
  if grep -Eiq 'accept-tos|terms of service|do you agree|privacy policy' <<< "$reply"; then
    report "stage=$stage reason=consent_prompt"
    return 1
  fi
  if [[ $rc == 0 ]]; then
    printf '%s\n' "$reply"
    return
  fi
  case "$reply" in
    *429*|*"Too Many Requests"*) reason=rate_limited ;;
    *403*|*"Forbidden"*) reason=forbidden ;;
    *"timed out"*|*"Timeout"*) reason=timeout ;;
    *"IPC"*|*"daemon"*) reason=daemon_unavailable ;;
    *"unrecognized"*|*"invalid value"*) reason=unsupported_command ;;
  esac
  report "stage=$stage reason=$reason"
  return 1
}

if [[ "$1" == cleanup ]]; then
  failed=0
  if [[ -e "$RUNNER_TEMP/warp-installed" ]]; then
    if [[ -e "$RUNNER_TEMP/warp-registered" ]]; then
      warp disconnect || failed=1
      warp registration delete || failed=1
    fi
    sudo systemctl stop warp-svc || failed=1
    sudo dpkg --purge cloudflare-warp || failed=1
  fi
  for path in "$repo" "$key"; do
    if [[ -e "$path" ]]; then sudo unlink "$path" || failed=1; fi
  done
  exit "$failed"
fi

[[ "$1" == setup && ! -e "$repo" && ! -e "$key" ]] || exit 1
if command -v warp-cli; then exit 1; fi
ordinary=$(ip -4 route show default)
stage=signing_key
curl -q -fsSL --proto '=https' --max-time 15 https://pkg.cloudflareclient.com/pubkey.gpg -o "$RUNNER_TEMP/warp-key"
gpg --batch --dearmor -o "$RUNNER_TEMP/warp-key.gpg" "$RUNNER_TEMP/warp-key"
sudo install -m 0644 "$RUNNER_TEMP/warp-key.gpg" "$key"
stage=repository
printf 'deb [signed-by=%s] https://pkg.cloudflareclient.com/ noble main\n' "$key" | sudo tee "$repo"
sudo apt-get -o Acquire::Retries=1 update -qq
stage=installation
sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends cloudflare-warp
touch "$RUNNER_TEMP/warp-installed"
stage=cli_help
version=$(warp-cli --version | grep -Eo '[0-9]+(\.[0-9]+){2,}' | head -1)
report "version=$version"
warp-cli --help | grep -F -- '--accept-tos'
warp-cli mode --help | grep -iw proxy
warp-cli proxy --help | grep -iw port
warp-cli registration --help | grep -iw new
warp-cli registration --help | grep -iw delete
report 'help=accept_tos,mode_proxy,proxy_port,registration_new,registration_delete'
stage=service
sudo systemctl start warp-svc
sleep 2
sudo systemctl is-active --quiet warp-svc
stage=registration
warp registration new
touch "$RUNNER_TEMP/warp-registered"
stage=free_account
warp registration show | grep -Ei 'account type:[[:space:]]*free'
stage=proxy_mode
warp mode proxy
warp proxy port 40000
stage=tunnel
warp connect
for attempt in {1..12}; do
  if warp status | grep -Ei 'status update: *connected'; then break; fi
  sleep 2
done
warp status | grep -Ei 'status update: *connected'
stage=runner_route
[[ -n "$ordinary" && "$ordinary" == "$(ip -4 route show default)" ]] || exit 1
stage=listener
sudo ss -H -lntp 'sport = :40000' | grep -E '127\.0\.0\.1:40000 .*warp-svc'
stage=socks_handshake
python3 - <<'PY'
import socket
with socket.create_connection(('127.0.0.1', 40000), timeout=3) as client:
    client.sendall(b'\x05\x01\x00')
    if client.recv(2, socket.MSG_WAITALL) != b'\x05\x00':
        raise SystemExit(1)
PY
report 'account=free mode=proxy listener=127.0.0.1:40000 protocol=socks5 auth=none default_route=unchanged'
stage=ready
