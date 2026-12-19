#!/usr/bin/env bash
# Run from Git Bash in the ws-monitor folder:  bash deploy/deploy.sh
# Packs server code + production node_modules, uploads to /opt/ws-monitor,
# swaps the app folder and restarts the user service. Touches nothing outside
# /opt/ws-monitor and ~/.config/systemd/user of the wsmon account.
set -euo pipefail

HOST=wsmon@43.142.52.47
KEY="$HOME/.ssh/ws_monitor_ed25519"
SSH=(ssh -i "$KEY" -o IdentitiesOnly=yes "$HOST")
NODE_VER=v24.22.3
NODE_SHA=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb

cd "$(dirname "$0")/.."
[ -f secrets/config.json ] || { echo "secrets/config.json missing: run node tools/make-config.js secrets/secrets.json secrets/config.json"; exit 1; }

stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/app"
cp -r server.js lib package.json package-lock.json "$stage/app/"
(cd "$stage/app" && npm ci --omit=dev --no-audit --no-fund --ignore-scripts >/dev/null)
tar -C "$stage" -czf "$stage/app.tgz" app
echo "package: $(du -h "$stage/app.tgz" | cut -f1)"

# 1. Private Node runtime (once). Downloaded on the server, checksum checked.
"${SSH[@]}" "set -e; cd /opt/ws-monitor; mkdir -p config data; chmod 700 config data
if [ ! -x runtime/bin/node ] || [ \"\$(runtime/bin/node -v)\" != $NODE_VER ]; then
  curl -fsSL -o /tmp/wsmon-node.tar.xz https://nodejs.org/dist/$NODE_VER/node-$NODE_VER-linux-x64.tar.xz
  echo '$NODE_SHA  /tmp/wsmon-node.tar.xz' | sha256sum -c -
  rm -rf runtime.new && mkdir runtime.new && tar -xJf /tmp/wsmon-node.tar.xz -C runtime.new --strip-components=1
  rm -f /tmp/wsmon-node.tar.xz; rm -rf runtime; mv runtime.new runtime
fi
runtime/bin/node -v"

# 2. Code, config and unit file.
scp -q -i "$KEY" -o IdentitiesOnly=yes "$stage/app.tgz" "$HOST:/opt/ws-monitor/app.tgz"
scp -q -i "$KEY" -o IdentitiesOnly=yes secrets/config.json "$HOST:/opt/ws-monitor/config/config.json.new"
scp -q -i "$KEY" -o IdentitiesOnly=yes deploy/ws-monitor.service "$HOST:/tmp/wsmon-ws-monitor.service"

# 3. Swap and restart. The previous app is kept as app.prev for rollback.
"${SSH[@]}" "set -e; cd /opt/ws-monitor
chmod 600 config/config.json.new && mv config/config.json.new config/config.json
rm -rf app.new && mkdir app.new && tar -xzf app.tgz -C app.new --strip-components=1 && rm app.tgz
runtime/bin/node -e \"import('/opt/ws-monitor/app.new/lib/config.js').then(m => m.loadConfig('/opt/ws-monitor/config/config.json'))\"
mkdir -p ~/.config/systemd/user && mv /tmp/wsmon-ws-monitor.service ~/.config/systemd/user/ws-monitor.service
export XDG_RUNTIME_DIR=/run/user/\$(id -u)
systemctl --user stop ws-monitor 2>/dev/null || true
rm -rf app.prev; [ -d app ] && mv app app.prev; mv app.new app
systemctl --user daemon-reload
systemctl --user enable --now ws-monitor
sleep 2
systemctl --user --no-pager status ws-monitor | head -12
journalctl --user -u ws-monitor -n 5 --no-pager"
