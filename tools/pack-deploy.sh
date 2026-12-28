#!/usr/bin/env bash
# ============ 部署打包（tar.gz） ============
# 背景：服务器不能用 ssh 从 git 拉文件，所以每次大工程结束打整包，
#       由用户上传 + 解压替换原目录。
#
# 为什么先 rsync 到暂存目录再 tar，而不是 tar --exclude 一长串：
#   macOS 自带 bsdtar，--exclude 的模式匹配语义与 GNU tar 不一致，
#   写 './tests/x.json' 这种路径很容易漏排除或误排除。暂存目录的做法
#   结果可校验——打完包我会真的解开看一遍，不靠"应该没问题"。
#
# 三条铁律（都踩过坑）：
#   1) 必须排除 node_modules —— 线上依赖已装好；配合 rsync --delete 漏写会把线上依赖删光（12-23 事故）。
#   2) 必须排除一切数据/凭据 —— data.json / .env / certs / uploads / avatars / 各状态 *.json，
#      那是同学的真实数据，不能被本地副本覆盖。
#   3) 必须写入 COMMIT —— tar 包里没有 .git，/api/version 靠它自证版本；
#      不写就只能退回 package.json 版本，失去「线上到底跑的哪份代码」的证据。
#
# 用法: bash tools/pack-deploy.sh [输出路径]
set -euo pipefail
cd "$(dirname "$0")/.."

STAMP=$(date +%Y%m%d)
OUT="${1:-$HOME/orange-chat-deploy-$STAMP.tar.gz}"
COMMIT=$(git rev-parse --short=7 HEAD 2>/dev/null || echo "nogit-$(date +%Y%m%d-%H%M)")
BRANCH=$(git rev-parse --abbrev-ref HEAD 2>/dev/null || echo "-")
STAGE=$(mktemp -d /tmp/orange-pack-XXXX)
cleanup() { rm -rf "$STAGE"; rm -f COMMIT; }
trap cleanup EXIT

echo "[1/5] 语法自检（宁可不打包，也不把语法错误送上服务器）"
FAIL=0
for f in server.js center.js server-version.js writings-router.js stats-router.js sec-hardening.js \
         invite-code-router.js xmas-theme.js auth-hardening.js tools/probe.js tools/gen-route-inventory.js \
         public/version-badge.js; do
  node --check "$f" 2>/dev/null || { echo "  ✘ $f 语法错误"; FAIL=1; }
done
[ "$FAIL" = 0 ] || { echo "❌ 语法自检未过，中止"; exit 1; }
echo "  ✔ 全部通过"

echo "[2/5] 生成路由清单（探测器/审计依赖它）"
node tools/gen-route-inventory.js

echo "[3/5] 打版本戳 COMMIT=$COMMIT (分支 $BRANCH)"
echo "$COMMIT" > COMMIT

echo "[4/5] 暂存 + 校验"
# 只带运行必需的东西：代码 + 前端 + 探测/测试工具
rsync -a \
  --exclude 'node_modules/' --exclude '.git/' --exclude '.github/' --exclude '.pm2/' \
  --exclude 'backups/' --exclude 'night-outputs/' --exclude 'lobster-workspace/' \
  --exclude 'orange-host-apk/' --exclude 'screen-capture-app/' --exclude 'switch_hack/' \
  --exclude 'camera-rtsp/' --exclude 'logs/' --exclude 'docs/' --exclude 'public/downloads/' \
  --exclude '.env' --exclude 'certs/' --exclude '.DS_Store' --exclude '__pycache__/' \
  --exclude '*.log' --exclude '*.bak*' --exclude '*.new' --exclude '*.fixed' \
  --exclude '*.KNOWN-GOOD-*' --exclude '*.broken-*' --exclude '*.security-backup.*' \
  --exclude 'probe-report.json' --exclude 'tools/oneoff/' \
  --exclude 'data.json' --exclude 'state.json' --exclude 'lobster.json' --exclude 'memory.json' \
  --exclude 'money-ledger.json' --exclude 'writings.json' --exclude 'posts.json' --exclude 'food.json' \
  --exclude 'intel*.json' --exclude 'bounties.json' --exclude 'market.json' --exclude 'board.json' \
  --exclude 'bottles.json' --exclude 'garden.json' --exclude 'auction.json' --exclude 'treasury.json' \
  --exclude 'quiz.json' --exclude 'koi.json' --exclude 'fortune.json' --exclude 'wall.json' \
  --exclude 'wishes.json' --exclude 'lists.json' --exclude 'links.json' --exclude 'sonar.json' \
  --exclude 'stickers.json' --exclude 'observations.json' --exclude 'announcement.json' \
  --exclude 'achievements.json' --exclude 'calendar.json' --exclude 'drawguess.json' \
  --exclude 'duel.json' --exclude 'egg-bird.json' --exclude 'hiking.json' --exclude 'lottery-game.json' \
  --exclude 'night-ai.json' --exclude 'speed-duel.json' --exclude 'stock.json' --exclude 'vault.json' \
  --exclude 'api-hub.json' --exclude 'chalk.json' --exclude 'data-*.json' --exclude '*.zip' \
  --exclude 'public/uploads/' --exclude 'public/avatars/' --exclude 'public/stickers/' \
  --exclude 'public/system-stickers/' --exclude 'public/list-icons/' \
  --exclude '*.apk' --exclude 'server-check.js' --exclude 'server.js.bak*' \
  . "$STAGE/"

# 校验：该有的必须在
for need in server.js center.js server-version.js writings-router.js COMMIT package.json \
           public/index.html public/writing.html public/novels.html public/version-badge.js \
           public/version-badge.css tools/probe.js tools/gen-route-inventory.js \
           tools/route-inventory.json tests/run-all.js tests/novels-test.js tests/version-test.js \
           .env.example restart.sh; do
  [ -e "$STAGE/$need" ] || { echo "❌ 包内缺 $need"; exit 1; }
done
# 校验：不该有的绝不能有（隐私/凭据/依赖）
LEAK=$(find "$STAGE" \( -name 'data.json' -o -name '.env' -o -name 'lobster.json' -o -name 'node_modules' \
        -o -name 'writings.json' -o -name '*.apk' -o -name 'intel.json' \) -print | head -5)
[ -z "$LEAK" ] || { echo "❌ 包内混入敏感/冗余文件: $LEAK"; exit 1; }
echo "  ✔ 必需文件齐全，敏感文件已排除"

echo "[5/5] 打包"
tar -czf "$OUT" -C "$STAGE" .
SIZE=$(wc -c < "$OUT" | tr -d ' ')   # 用精确字节数：du 会按块取整，曾把 1.1MB 显示成 2.0M 引起误判
COUNT=$(tar -tzf "$OUT" | grep -vc '/$' || true)
echo ""
echo "✅ 包: $OUT   ($(awk -v b=$SIZE 'BEGIN{printf "%.1f MB", b/1048576}'), $COUNT 个文件)   版本戳: $COMMIT"
echo ""
echo "部署（在服务器上执行）:"
echo "  cd /home/deploy && mkdir -p orange-chat-new && tar -xzf orange-chat-deploy-$STAMP.tar.gz -C orange-chat-new"
echo "  rsync -a --delete --exclude node_modules --exclude data.json --exclude .env --exclude certs \\"
echo "    --exclude uploads --exclude avatars --exclude stickers --exclude backups --exclude '*.log' \\"
echo "    /home/deploy/orange-chat-new/ /home/deploy/home-chat/"
echo "  cd /home/deploy/home-chat && pm2 restart orange-chat"
echo ""
echo "验证（必须看到 version=$COMMIT）:"
echo "  curl -s localhost:3000/api/version | head -c 260"
echo "  node tools/probe.js --base=http://127.0.0.1:3000 --mutate --heartbeat=31   # 全功能回归"
echo ""
echo "注: 服务器目录名仍叫 home-chat 不影响运行（代码全用 __dirname）。"
echo "    若也想统一成 orange-chat，就 mv 后改 pm2 脚本路径与 nginx 无关，改完 pm2 restart 即可。"
