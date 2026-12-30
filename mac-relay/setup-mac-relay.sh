#!/usr/bin/env bash
# ============================================================
# 元旦联欢晚会 · mac 视频汇聚一键部署
# 在 **mac** 上跑（不是阿里云服务器）。装完会把要回填到
# 橘域网服务端 .env 的三行打印出来。
#
# 安全边界：
#   - mediamtx 只监听 127.0.0.1，端口不对外；靠 tailscale serve 在 Tailnet 内暴露
#   - 口令随机生成，权限 600，全程不写进仓库、不回显到日志文件
#   - 匿名用户零权限（覆盖 mediamtx 默认 any 放行）
# ============================================================
set -euo pipefail

WHIP_PORT="${WHIP_PORT:-8445}"
HLS_PORT="${HLS_PORT:-8447}"
TCP_FALLBACK_PORT="${TCP_FALLBACK_PORT:-8448}"
# brew 版 mediamtx 的默认配置路径（实测 1.23.0 是 etc/mediamtx/mediamtx.yml 这种目录形式，
# 不是 etc/mediamtx.yml）；两个都探测一次，取实际存在的那个，最后再兜底建目录
CAND1="/opt/homebrew/etc/mediamtx/mediamtx.yml"
CAND2="/opt/homebrew/etc/mediamtx.yml"
if [ -n "${CONF:-}" ]; then :
elif [ -f "$CAND1" ]; then CONF="$CAND1"
elif [ -f "$CAND2" ]; then CONF="$CAND2"
else CONF="$CAND1"; fi
SRC="$(cd "$(dirname "$0")" && pwd)/mediamtx.yml"
SUDO=""

say() { printf '\n\033[1;33m== %s\033[0m\n' "$*"; }
ok()  { printf '  \033[32m✔\033[0m %s\n' "$*"; }
die() { printf '  \033[31m✘\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = "Darwin" ] || die "这个脚本是给 mac 用的（Linux 请改包管理部分）"
command -v brew >/dev/null || die "没找到 Homebrew，先装 brew"
[ -f "$SRC" ] || die "找不到 $SRC（请在橘域网仓库根目录下跑，或 cd 到 mac-relay）"
command -v tailscale >/dev/null || die "没装 Tailscale；晚会依赖同一个 tailnet，先 brew install tailscale 并 login"

say "1/6 安装 mediamtx"
if brew list mediamtx >/dev/null 2>&1; then
  ok "已安装：$(brew list --versions mediamtx)"
else
  brew install mediamtx
  ok "安装完成"
fi

say "2/6 备份并写入配置"
if [ -f "$CONF" ]; then
  BAK="$CONF.bak-$(date +%Y%m%d-%H%M%S)"
  cp "$CONF" "$BAK"
  ok "原配置已备份到 $BAK"
fi
# /opt/homebrew/etc 通常当前用户可写；不行才提权；目录不存在要先建
CONFDIR="$(dirname "$CONF")"
[ -d "$CONFDIR" ] || mkdir -p "$CONFDIR" 2>/dev/null || SUDO="sudo"
if ! cp "$SRC" "$CONF" 2>/dev/null; then
  SUDO="sudo"
  $SUDO cp "$SRC" "$CONF"
fi
ok "配置已写入 $CONF"

say "3/6 生成随机口令并注入配置"
PB="$(openssl rand -hex 12)"
VB="$(openssl rand -hex 12)"
$SUDO sed -i '' "s|REPLACE_WITH_PUBLISH_PASS|$PB|; s|REPLACE_WITH_VIEW_PASS|$VB|" "$CONF"
$SUDO chmod 600 "$CONF"
grep -q "$PB" "$CONF" || die "口令替换失败，检查 $CONF 里是否还有 REPLACE_WITH_ 占位"
ok "已生成并写入（仅存于 $CONF，权限 600）"

say "4/6 填入本机 Tailnet IP（WebRTC 候选地址）"
TSIP="$(tailscale ip -4 2>/dev/null | head -1 || true)"
if [ -z "$TSIP" ]; then
  printf '  \033[33m⚠\033[0m 拿不到 Tailnet IP（Tailscale 未登录？）\n'
  printf '    先跑：sudo tailscale up   然后重跑本脚本；\n'
  printf '    否则手机可能连不上 mac 的 WebRTC。\n'
else
  $SUDO sed -i '' "s|webrtcAdditionalHosts: \[\]|webrtcAdditionalHosts: ['$TSIP']|" "$CONF"
  ok "Tailnet IP = $TSIP，已写入 webrtcAdditionalHosts"
fi

say "5/6 启动并校验"
brew services restart mediamtx >/dev/null 2>&1 || brew services start mediamtx
sleep 3
if ! lsof -nP -iTCP:"$WHIP_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  printf '  \033[31m✘\033[0m %s 端口没起来，最近日志：\n' "$WHIP_PORT"
  for L in "$(brew --prefix)/var/homebrew/log/services/mediamtx.out.log" \
           "$(brew --prefix)/var/log/mediamtx.log"; do
    [ -f "$L" ] && tail -25 "$L" && break
  done
  log show --last 2m --predicate 'process == "mediamtx"' 2>/dev/null | tail -15 || true
  die "mediamtx 启动失败，已保留备份配置可回滚"
fi
ok "WHIP/WHEP 监听 :$WHIP_PORT"
# 匿名 OPTIONS 应被鉴权拒掉（401），而不是拒绝连接
CODE="$(curl -s -o /dev/null -w '%{http_code}' -X OPTIONS "http://localhost:$WHIP_PORT/gala-probe/whip" || echo 000)"
if [ "$CODE" = "401" ] || [ "$CODE" = "407" ]; then
  ok "匿名推流被拒（HTTP $CODE）→ 鉴权生效"
elif [ "$CODE" = "200" ] || [ "$CODE" = "204" ]; then
  printf '  \033[31m✘\033[0m 匿名竟然拿到了 %s，鉴权没生效，别上线！\n' "$CODE"
  printf '    检查 %s 里 authInternalUsers 的第一条 any 是否 permissions: []\n' "$CONF"
  exit 1
else
  printf '  \033[33m⚠\033[0m OPTIONS 返回 %s（非预期，但不致命，手动确认一下）\n' "$CODE"
fi

say "6/6 在 Tailnet 内套上 HTTPS"
if tailscale serve status 2>/dev/null | grep -q "$WHIP_PORT"; then
  ok "serve 规则已存在，跳过"
else
  tailscale serve --bg "https+insecure://localhost:$WHIP_PORT" || die "tailscale serve 失败"
  ok "已暴露 https://…:$WHIP_PORT（仅 tailnet 内可见）"
fi
tailscale serve --bg "https+insecure://localhost:$HLS_PORT" 2>/dev/null && ok "HLS 回退端口也已暴露" || printf '  \033[33m⚠\033[0m HLS 端口未暴露（可选，不影响 WebRTC）\n'

DOMAIN="$(tailscale serve status 2>/dev/null | grep -oE 'https://[a-zA-Z0-9._-]+\.ts\.net' | head -1 || true)"
BASE="${DOMAIN:-https://$TSIP}:$WHIP_PORT"

cat <<EOF

============================================================
 完成。把下面三行贴到橘域网服务端的 .env（不要贴到群里）：

   GALA_STREAM_BASE=$BASE
   GALA_MTX_PUBLISH_PASS=$PB
   GALA_MTX_VIEW_PASS=$VB

 然后： pm2 restart orange-chat
 验收： curl -s localhost:3000/api/version   # 确认版本没变
       手机用 5G（关 Wi-Fi）打开 /gala.html → 报名 → 「🎤 上台」
       另一台设备同页面应能看到画面

 回滚： cp ${CONF}.bak-* ${CONF} && brew services restart mediamtx
       停用 serve： tailscale serve reset
 注意： tailscale serve 只代理 TCP，WebRTC 的 UDP 媒体要靠
       Tailscale 直连；若某些同学一直连不上，把配置里的
       配置里 webrtcLocalTCPAddress 那行的注释去掉（:$TCP_FALLBACK_PORT），
       再 brew services restart mediamtx，即可走 TCP 回退。
============================================================
EOF
