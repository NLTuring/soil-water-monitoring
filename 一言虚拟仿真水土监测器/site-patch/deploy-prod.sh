#!/usr/bin/env bash
# 线上部署“一言仿真站”：新版本目录（线上当前版本 + 多站点补丁）→ 新配置 → 停服 → 备份 → 登记新站点 → 切换 → 启动。
# 只在确认线上入口文件仍是我打补丁所基于的版本时才会执行；任何一步失败即退出（已停服时需人工回滚）。
# 用法：deploy-prod.sh <补丁基线入口哈希> <线上应用目录> <线上当前配置> <暂存目录>
set -euo pipefail
BASE_SHA="$1"; LIVE="$2"; CFG="$3"; STAGE="$4"
NEW=/opt/ws-monitor/r2-public-app-20261219j-yiyansim
NEWCFG=/home/wsmon/r2-public-private/r2-yiyansim-20261219a.json
DROP="$HOME/.config/systemd/user/r2-public.service.d/99zz-yiyansim-20261219j.conf"

echo "== 0. 前置核对"
[ "$(systemctl --user is-active r2-public.service)" = active ] || { echo "service not active"; exit 1; }
[ "$(sha256sum "$LIVE/tools/r2-public-candidate.mjs" | cut -d' ' -f1)" = "$BASE_SHA" ] || { echo "live entry changed since patch"; exit 1; }
[ ! -e "$NEW" ] && [ ! -e "$NEWCFG" ] && [ ! -e "$DROP" ] || { echo "target already exists"; exit 1; }
echo "active connections on 8883: $(ss -tn state established '( sport = :8883 )' | tail -n +2 | wc -l)"

echo "== 1. 新版本目录"
cp -a "$LIVE" "$NEW"
cp "$STAGE/r2-public-candidate.mjs" "$NEW/tools/r2-public-candidate.mjs"
cp "$STAGE/yiyansim-add-site.mjs" "$NEW/tools/yiyansim-add-site.mjs"
chmod 644 "$NEW/tools/r2-public-candidate.mjs" "$NEW/tools/yiyansim-add-site.mjs"

echo "== 2. 新配置（原配置 + 新站点，原配置不动）"
cd "$NEW"
node tools/yiyansim-add-site.mjs "$CFG" "$NEWCFG" "$STAGE/credentials.json"
chmod 600 "$NEWCFG" "$STAGE/credentials.json"

echo "== 3. 停服 → 备份 DB+authority → 登记新站点"
systemctl --user stop r2-public.service
DB=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).db)" "$NEWCFG")
AUTH=$(node -e "console.log(JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).publicR2.authorityFile)" "$NEWCFG")
BK=/opt/ws-monitor/backups/yiyansim-$(date +%Y%m%d%H%M%S)
install -d -m 700 "$BK"
cp -p "$DB" "$BK/r2-public.sqlite"
cp -p "$AUTH" "$BK/authority.json"
chmod 600 "$BK"/*
( cd "$BK" && sha256sum r2-public.sqlite authority.json > SHA256SUMS && chmod 600 SHA256SUMS && sha256sum -c SHA256SUMS )
echo "backup: $BK"
node tools/r2-public-candidate.mjs --enroll-site-after-owner-authorization "$NEWCFG" ws_dev_yiyansim01 | head -c 700
echo

echo "== 4. 切换 drop-in 并启动"
cat > "$DROP" <<EOF
[Service]
WorkingDirectory=$NEW
ExecStart=
ExecStart=/opt/ws-monitor/runtime/bin/node tools/r2-public-candidate.mjs --start-after-user-authorization $NEWCFG
EnvironmentFile=/home/wsmon/r2-public-private/tokendance.env
MemoryMax=768M
EOF
chmod 600 "$DROP"
systemctl --user daemon-reload
systemctl --user start r2-public.service
sleep 8
echo "service: $(systemctl --user is-active r2-public.service)"
ss -ltn | grep -E ':8883|:13381' || true
echo "active connections on 8883: $(ss -tn state established '( sport = :8883 )' | tail -n +2 | wc -l)"
echo "== 5. 预检"
node tools/r2-public-candidate.mjs --check "$NEWCFG" | head -c 700
echo
echo "DEPLOY_DONE backup=$BK"
