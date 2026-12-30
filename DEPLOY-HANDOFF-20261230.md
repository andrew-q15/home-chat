# 部署交接 · 2026-12-30（安全加固 + 元旦六项功能，合并上线）

**线上当前版本**：`33efae7`（⚠ 12-29 发现的 P0 仍未关闭）
**本包版本**：`81c5baf`（= 包内 COMMIT 文件）
**包**：`~/orange-chat-deploy-20261230.tar.gz`（214 文件，已核实不含 data.json / .env / 头像 / 上传）
**一次部署同时带上**：12-29 的安全修复（P0 原型链鉴权绕过等 12 项）+ 本轮元旦功能🍿

## 0. 红线（与 12-29 那份相同，别跳过）
- 先备份：`cp data.json data.json.bak-$(date +%H%M); cp lobster.json lobster.json.bak-$(date +%H%M); cp egg-bird.json egg-bird.json.bak-$(date +%H%M)`
- `rsync --delete` 的 exclude 必须包含**全部**数据 json 与 `public/uploads public/avatars public/stickers public/list-icons node_modules .env`。不确定就别用 `--delete`（本轮没有需要删除的文件）。
- 杀进程前核 cwd（`pm2 describe orange-chat`），别 `pkill -f "node server.js"`。

## 1. 部署
```bash
cd /home/deploy/home-chat && git pull origin docker-trial
[ -d node_modules/express ] || npm install --omit=dev
pm2 restart orange-chat --update-env && sleep 3
pm2 logs orange-chat --lines 30 --nostream
```
必须看到这 4 行挂载日志：
```
[蛋鸟] 蛋鸟养成系统已挂载（含换装 8 套）
[联欢晚会] 已挂载：北京时间 2026-12-31 15:00 → 2027-01-02 12:00（信令走 socket.io，视频不经过服务器）
[上传] 上传/头像模块已挂载
```

## 2. 验收（逐条）
```bash
curl -s localhost:3000/api/version | head -c 200        # version 必须 = 包内 COMMIT

# ① P0 修复：原型键必须全 401（频道名要 URL 编码，否则 Node 判 400 是假阳性）
CH=$(python3 -c "import urllib.parse;print(urllib.parse.quote('日常'))")
for k in constructor toString valueOf __proto__; do
  printf "%-14s hist=%s search=%s bal=%s\n" "$k" \
   "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: $k" "localhost:3000/api/history?channel=$CH")" \
   "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: $k" localhost:3000/api/search?q=a)" \
   "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: $k" localhost:3000/api/balance)"
done   # 期望三列全 401

# ② 元旦上线 / 圣诞下线
curl -s localhost:3000/api/newyear | head -c 160        # 今天 12/30 应 "on":true
curl -s localhost:3000/api/xmas                         # 应 "on":false,"retired":true
curl -s localhost:3000/ | grep -c "orange-newyear"      # 1（已注入）
curl -s localhost:3000/ | grep -c "xmas.css"            # 0（圣诞已摘）

# ③ 蛋鸟换装 + 对战
curl -s -o /dev/null -w "skins=%{http_code}\n" -H "Authorization: constructor" localhost:3000/api/egg-bird/skins   # 401
curl -s -H "Authorization: <真人token>" localhost:3000/api/egg-bird/skins | head -c 200   # 8 套、cost:50、ny2027 limited

# ④ 晚会 + CSP 定向放行（关键：不配 GALA_STREAM_BASE 时 gala 页 CSP 不该多出任何源）
curl -s -D - -o /dev/null localhost:3000/gala.html | grep -o "connect-src[^;]*"
curl -s -D - -o /dev/null localhost:3000/index.html | grep -o "connect-src[^;]*"
#   未配置：两行应完全相同；配了 mac 地址后：只有 gala 那行多出 https://mac…:8445

node tools/probe.js --base=http://127.0.0.1:3000 --mutate --heartbeat=31   # 期望 0 失败
```

## 3. 晚会要能真的开视频，还需要两步（不在服务器上）
1. **在 mac 上**跑 `bash mac-relay/setup-mac-relay.sh`（详见 `mac-relay/README.md`），它会打印三行环境变量。
2. 把这三行写进**服务端** `.env` 后 `pm2 restart orange-chat`：
   `GALA_STREAM_BASE` / `GALA_MTX_PUBLISH_PASS` / `GALA_MTX_VIEW_PASS`
   不配也能上线——页面会自动退回浏览器两两直连（人少时可用）。

⚠ 已知限制（写进代码注释了）：`tailscale serve` 只代理 TCP，**WebRTC 的 UDP 媒体不由它转发**，靠 Tailnet 内直连。有同学 5G 连不上时，去掉 mediamtx.yml 里 `# webrtcLocalTCPAddress: :8448` 的注释走 TCP 回退。

## 4. 建议同批做掉（非本次必需）
- `.env` 加 `BIND_HOST=127.0.0.1`（实测 3000 端口现在公网直挂 200，可绕过 nginx 安全头与限速）
- nginx 开 gzip（probe 报首页 232KB 原文下发）
- 轮换管理员口令（历史上曾进 pm2 日志）
- 核对 `测` / `_test_debug` / `__probe__` 遗留账号归属

## 5. 回滚
`git reset --hard 33efae7` + 还原第 0 步的 3 个备份 + `pm2 restart orange-chat`。
回滚会重新打开 P0，仅作应急。
