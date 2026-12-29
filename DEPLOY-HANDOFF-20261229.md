# 部署交接 · 2026-12-29 安全加固包

**给谁**：服务器上的 AI / 你本人（SSH 到 123.57.178.213 执行）
**代码来源**：本机 `~/.openclaw/workspace/orange-chat`，分支 `docker-trial`，本次提交见 `git log -1`
**线上当前版本**：`33efae7`（⚠ 该版本 P0 仍有效，请尽快部署）
**修复后版本**：见包内 `COMMIT` 文件（加固主体 `cef5ac9` + 消除用户名误杀 `45d4e0e` + 文档 `8439925`/`73da54a`）
**部署包**：`~/orange-chat-deploy-20261229.tar.gz`（本机已解包实测：安全回归 64/64、probe 97/0/1）
**本包要解决**：P0 原型链鉴权绕过（未登录可读全站聊天/搜索/上传/投放链接）+ 5 项 P1 + 7 项 P2

---

## 0. 动手前必读（红线）

1. **`rsync --delete` 的 exclude 必须完整**，否则会把服务器上的真实数据/依赖删掉：
   ```
   --exclude node_modules --exclude .git --exclude .env
   --exclude data.json --exclude lobster.json --exclude intel.json --exclude food.json
   --exclude market.json --exclude lists.json --exclude board.json --exclude stickers.json
   --exclude writings.json --exclude money-ledger.json --exclude intel-members.json
   --exclude intel-en.json --exclude quiz.json --exclude links.json --exclude posts.json
   --exclude wall.json --exclude wishes.json --exclude bottles.json --exclude treasury.json
   --exclude state.json --exclude observations.json --exclude memory.json --exclude garden.json
   --exclude stocks.json --exclude auction.json --exclude announcement.json --exclude egg-bird.json
   --exclude koi.json --exclude fortune.json --exclude snacks.json --exclude vault.json
   --exclude sonar.json --exclude calendar.json --exclude drawguess.json --exclude chalk.json
   --exclude hiking.json --exclude night-ai.json --exclude lottery-game.json --exclude profile.json
   --exclude achievements.json --exclude group.json --exclude stock.json --exclude gun-codes.json
   --exclude public/uploads --exclude public/avatars --exclude public/stickers
   --exclude public/list-icons --exclude backups --exclude night-outputs --exclude lobster-workspace
   --exclude certs
   ```
   不确定就**别用 `--delete`**，直接覆盖（本次改动没有新增需要删除的文件）。
2. **先备份再动**：`cp data.json data.json.bak-sec-$(date +%Y%m%d-%H%M)`（`lobster.json` 同样备份一份，本次动了钱袋逻辑）。
3. 杀进程前先核 cwd（`pm2 describe orange-chat`），历史上发生过 `pkill -f "node server.js"` 误杀同名进程。

## 1. 部署

```bash
cd /home/deploy/home-chat
git fetch origin docker-trial && git stash list   # 先看有没有服务器手改的未提交内容
git pull origin docker-trial

# 依赖没有变化（本次零新增依赖），但保险起见确认一次
[ -d node_modules/express ] || npm install --omit=dev

pm2 restart orange-chat --update-env
sleep 3
pm2 logs orange-chat --lines 30 --nostream      # 必须看到「上传/头像模块已挂载」等挂载日志，且无 FATAL
```

## 2. 验收（按顺序，每条都要过）

```bash
# ① 版本自证：应回包内 COMMIT 文件记录的提交号
curl -s localhost:3000/api/version | head -c 300

# ② 本次核心修复：原型链键必须全部 401（修复前是 400/200）
# ⚠ 频道名一定要 URL 编码！curl 里直接写中文会把裸 UTF-8 字节塞进请求行，
#   被 Node 的 HTTP 解析器当场判 400 Bad Request（空响应体，根本没进应用），
#   看起来像"鉴权还是被绕过了"，其实是假警报（这个坑本机踩过两次）。
CH=$(python3 -c "import urllib.parse;print(urllib.parse.quote('日常'))")   # 或直接用 ASCII 频道名
for k in constructor toString valueOf hasOwnProperty __proto__; do
  printf "%-18s history=%s search=%s balance=%s\n" "$k" \
    "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: $k" "localhost:3000/api/history?channel=$CH")" \
    "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: $k" 'localhost:3000/api/search?q=a')" \
    "$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: $k" localhost:3000/api/balance)"
done
# 期望：三列全是 401
# 复核判据（不要只看状态码，要看响应体）：
#   curl -s -H "Authorization: constructor" "localhost:3000/api/history?channel=$CH"
#   → 必须是 {"ok":false,"msg":"未登录"}；若返回 {"ok":true,...} 说明没修好

# ③ 未登录 version 不再泄露 pid/fingerprint（部署验收字段仍在）
curl -s localhost:3000/api/version | grep -o '"pid":[0-9]*\|"fingerprint":"[^"]*"' || echo "OK: 未登录已剪掉 pid/fingerprint"
curl -s localhost:3000/api/version | grep -o '"version":"[^"]*"\|"bootISO":"[^"]*"'   # 期望仍存在

# ④ 正常链路没被打死
curl -s -o /dev/null -w 'index=%{http_code}\n' localhost:3000/
curl -s -o /dev/null -w 'login_ok=%{http_code}\n' -X POST -H 'Content-Type: application/json' \
     -d '{"username":"<任一真实同学账号>","password":"<其密码>"}' localhost:3000/api/login
# 用拿到的 token 复查完整运维信息
curl -s -H "Authorization: <token>" localhost:3000/api/version | grep -o '"pid":[0-9]*'   # 期望能看到

# ⑤ 全量探测器（服务器上跑最准，能绕开本机到 443 的 SNI 干扰）
node tools/probe.js --local --mutate --heartbeat=31
# 期望：0 失败；警告里可能仍有「未开 gzip」（见第 3 节）
```

## 3. 可选但强烈建议（非本次修复必需）

```bash
# A. 把 3000 端口从公网收回来（实测 http://123.57.178.213:3000/ 现在直接 200，
#    任何人都能绕过 nginx 的安全头与登录限速直连 node）
#    先确认 nginx 反代目标是 127.0.0.1:3000，再改：
grep -n "proxy_pass" /etc/nginx/conf.d/*.conf /etc/nginx/sites-enabled/* 2>/dev/null | grep 3000
echo "BIND_HOST=127.0.0.1" >> /home/deploy/home-chat/.env
pm2 restart orange-chat --update-env
curl -s -o /dev/null -w 'local=%{http_code}\n' localhost:3000/          # 期望 200
# 然后从外网验证 https://chat.jmqu.top 仍正常，3000 直连应超时/拒绝
# ⚠ 若有同学的旧版 APK 直连 IP:3000，改完会误伤，先确认再动

# B. nginx 开 gzip（probe 实测首页 227KB 原文下发）
#    http {} 段加：
#      gzip on; gzip_vary on; gzip_min_length 1024;
#      gzip_types text/html text/css application/javascript application/json image/svg+xml;
#    /images 与 /uploads 加：expires 30d; add_header Cache-Control "public, immutable";
nginx -t && systemctl reload nginx

# C. 轮换管理员口令（历史上曾打印进 pm2 日志）
#    /admin <口令> 用的是 data.json 里的 state.adminSecret；
#    超管口令是 lobster.json 的 superAdminSecret。改完重启即可，旧会话不受影响。

# D. 清理遗留账号：probe 上一轮留下的 __probe__、以及 测 / _test_debug 等待核对归属的账号
```

## 4. 需要回传给本机 AI 的清单

1. `git log -1 --format=%h`（确认线上提交号）+ `curl -s localhost:3000/api/version` 完整输出；
2. 第 2 节 ② 的 5 行状态码（应全 401）；
3. `node tools/probe.js --local --mutate --heartbeat=31` 的结尾汇总行（通过/失败/警告数）；
4. `pm2 logs orange-chat --lines 60 --nostream` 里出现的 `[安全]` 开头的告警行（这些是加固在真实流量上的命中记录，**很有价值**：说明有人正在试探）；
5. 是否执行了第 3 节的 A/B/C，以及执行后站点是否正常。

## 5. 回滚

```bash
cd /home/deploy/home-chat
git reset --hard 33efae7
cp data.json.bak-sec-<时间戳> data.json
cp lobster.json.bak-sec-<时间戳> lobster.json
pm2 restart orange-chat
```
回滚会重新打开 P0 漏洞，仅作应急；回滚后请立刻告知本机。
