# 部署交接 · 2026-12-30（安全加固 + 元旦六项功能，合并上线）

**线上当前版本**：`33efae7`（⚠ 12-29 发现的 P0 仍未关闭；⚠ 另含 3 个「静默部分失效」的路由级 bug，本包已修，见 §0.0）
**本包版本**：以包内 `COMMIT` 文件为准（部署后用 `/api/version` 对账）
**包**：`~/orange-chat-deploy-20261230.tar.gz`（以重打后包内 `COMMIT` 文件为准；已核实不含 data.json / .env / 头像 / 上传）
**一次部署同时带上**：12-29 的安全修复（P0 原型链鉴权绕过等 12 项）+ 本轮元旦功能🍿

## 0.0 本包额外修掉的 3 个「静默部分失效」bug（重要：它们不会让服务起不来，但会让部分功能悄悄 404/500）
这三个都是**模块加载阶段抛错被 center.js 的 try/catch 吞掉**或**未捕获 ReferenceError**，服务照常监听、聊天主功能完全正常，所以极易被漏掉。**本包已全部修复**，正常走 §1 部署即可，无需额外步骤。这里列出来是为了让你部署后知道该验什么。

1. **`intel-router.js` 悬赏加载作用域 bug**：`const d` 声明在 `try{}` 块内、块外 `return d` → 一旦 `bounties.json` 是数组就 `ReferenceError: d is not defined`。而 `loadBounties()` 在 `setupIntel()` 里被调用，抛错后 center.js 打印 `❌ [情报局] 挂载失败`，**该行之后注册的 10 个 `/api/bounty/*` 全部不注册（静默 404）**，但前面的 `/api/intel`、`/api/intel/list` 仍在。`bounties.json` 只在同学发过第一条悬赏后才产生 → 线上当前 `/api/bounty/list` 回 **401（路由在）**，说明坑尚未触发，但**第一条悬赏发出后即自动埋上**。修法：`let d=null; try{...}catch{return deepNull([])}; return Array.isArray(d)?d:deepNull([])`。

2. **`legacy-features-router.js` 的 SEC 声明在文件靠后（急救站那段），但顶部 `loadPosts()` 已用 `SEC.deepNull` → TDZ（Cannot access 'SEC' before initialization）**。这个 TDZ 自 12-29 `cef5ac9` 就存在，但当时 catch 返回的是普通 `[]`，把 TDZ 吞掉 → 表现为「图文广场 posts 永远读成空」（静默数据丢失，不崩）。**⚠ 本轮我把 catch 也改成 `SEC.deepNull([])` 后，TDZ 变成未捕获 → 硬崩溃 → 整个「补丁块」（图文广场 `/api/posts`、三角洲 `/api/delta/*`、捞鱼场 `/api/fishing/catch`、急救站 `/api/doctor/upload`、橘语 `/api/orange/run`）静默不挂载（全 404），日志只有一行 `❌ [补丁块] 挂载失败`。** 这是我本轮差点交付的一个回归，被新加的「带数据重启自检」当场抓住。修法：把 `const SEC = require('./sec-hardening')` 提到函数顶部——**同时解决「静默读空」和「硬崩溃」两个问题**（修复后 posts.json 能正常读到真实图文数据）。
   - 注：线上 `33efae7` 早于 `cef5ac9`，其 legacy 文件根本没有 `SEC.deepNull`，所以**线上图文广场目前是正常的**；这个 bug 只存在于待部署的代码里，本包已修。

3. **`admin-router.js` 从没 `require` 过 `SEC`，却在 `/api/admin/food` 里用 `SEC.nullDict()`** → 管理员给「还没有零食库存」的用户发表情时 `ReferenceError: SEC is not defined`，该请求 500。这个路径从未被测试覆盖。修法：文件顶部补 `require`。

**部署后请验（三条都应非 404）**：
```bash
for p in /api/bounty/list /api/posts /api/delta/whitelist; do
  printf '%-22s %s\n' "$p" "$(curl -s -o /dev/null -w '%{http_code}' localhost:3000$p)"
done   # 期望：401（未登录，路由在）。若仍是 404 → 对应模块没挂上，看 pm2 logs 里的 ❌ 挂载失败
pm2 logs orange-chat --lines 40 --nostream | grep -E '挂载失败|已挂载'   # 期望 0 条「挂载失败」
```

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
必须看到这 6 行挂载日志：
```
[蛋鸟] 蛋鸟养成系统已挂载（含换装 8 套）
[联欢晚会] 已挂载：北京时间 2026-12-31 15:00 → 2027-01-02 12:00（信令走 socket.io，视频不经过服务器）
[装饰] 元旦装饰已挂载：北京时间 2026-12-30 00:00 → 2027-01-04 00:00（/api/newyear）
[情报局] 悬赏模块已挂载（托管/采纳/争议/超管裁决）
[补丁块] 图文/三角洲/捞鱼/急救/橘语 已挂载
[上传] 上传/头像模块已挂载
```
⚠ **情报局这一行要看准**：必须是 `[情报局] 悬赏模块已挂载（…）`（intel-router 末尾、所有 `/api/bounty/*` 注册完之后才打印）。**不要**拿 `[情报局] Orange Network 情报局模块已挂载` 当成功信号——那行在崩溃点（`loadBounties()`）**之前**就打印，带 bug 时它照样出现，会误判成正常。同理 `[补丁块]…已挂载` 在 legacy 模块最末尾，只有整块没抛 TDZ 才会出现。
⚠ 关键反向检查：**绝不能**出现任何 `❌ [...] 挂载失败`。若看到 `❌ [情报局]` 或 `❌ [补丁块]` 挂载失败，说明 §0.0 的修复没生效（多半是 git pull 没干净或代码没覆盖全）。
可能多出一行，属正常且是好事（说明本包新加的启动容错生效了）：
```
[启动] 历史记录清理：剔除非对象条目 N 条（脏数据不再阻断启动）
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
