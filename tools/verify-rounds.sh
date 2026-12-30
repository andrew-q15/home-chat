#!/usr/bin/env bash
# 单文件回归驱动器：把测试跑在与被测服务同一个临时目录里（此前手工试跑时
# 服务和测试的 cwd 不一致，lobster.json 的 superAdminSecret 对不上，
# /admin2 必然「口令错误」——那是驱动写错，不是产品问题）。
set -u
cd "$(dirname "$0")/.." || exit 1
SRC="$PWD"
ROUNDS="${1:-3}"
BASE_PORT="${BASE_PORT:-3211}"
overall=0
for r in $(seq 1 "$ROUNDS"); do
  T="$(mktemp -d "${TMPDIR:-/tmp}/ny-verify-XXXXXX")"
  PORT=$((BASE_PORT + r))
  cp -R "$SRC"/*.js "$SRC"/package.json "$T"/ 2>/dev/null
  cp -R "$SRC"/public "$SRC"/tests "$T"/ 2>/dev/null
  ln -s "$SRC"/node_modules "$T"/node_modules
  # 空库：绝不允许带真实数据
  echo '{"users":{},"channels":[],"histories":{},"tokens":{}}' > "$T/data.json"
  echo '{"balances":{}}' > "$T/lobster.json"
  echo '[]' > "$T/writings.json"
  echo '{"birds":{}}' > "$T/egg-bird.json"
  echo '{"inventory":{},"recipes":{}}' > "$T/food.json"
  rm -rf "$T/public/uploads" "$T/public/avatars" "$T/public/stickers"
  # 注意：不能写成 `( cd ... & echo $! )`，那样 $! 是子 shell 的 pid，
  # 收尾 kill 打不到 node，会留下监听进程（本轮就漏了两个）。
  ( cd "$T" && exec node server.js > "$T/server.log" 2>&1 ) &
  echo $! > "$T/pid"
  up=0
  for _ in $(seq 1 40); do
    if curl -s -o /dev/null -m 1 "http://127.0.0.1:$PORT/"; then up=1; break; fi
    sleep 1
  done
  echo "===== 第 $r 轮 (port $PORT, up=$up, cwd 一致) ====="
  if [ "$up" != 1 ]; then
    echo "✘ 服务没起来，日志尾部："; tail -15 "$T/server.log"; overall=1
  else
    # 关键：测试的 cwd 必须等于服务的 cwd，才能读到同一个 lobster.json
    ( cd "$T" && SMOKE_PORT=$PORT node tests/new-year-test.js 2>&1 | grep -E "^✘|通过 ====" )
    ( cd "$T" && SMOKE_PORT=$PORT node tests/security-regression-test.js 2>&1 | grep -E "^✘|通过 ====" ) || overall=1
  fi
  kill "$(cat "$T/pid")" 2>/dev/null
  rm -rf "$T"
done
lsof -nP -iTCP -sTCP:LISTEN 2>/dev/null | grep -E ":$BASE_PORT" >/dev/null && echo "⚠ 仍有残留监听" || echo "✔ 端口已释放"
exit $overall
