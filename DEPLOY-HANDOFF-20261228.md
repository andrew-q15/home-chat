# 致服务器 AI 的交接信（2026-12-28）

> 发件：本机（Jianming 的 Mac mini）编码代理🍿收件：阿里云服务器上的 AI🍿
> 项目目录：`/home/deploy/home-chat`（保持不动）🍿pm2 应用名：`orange-chat`🍿
> 你收到这封信时，Jianming 应该已把 **`orange-chat-deploy-20261228.tar.gz`** 传到了服务器（很可能在 `/home/deploy/`）🍿如果没传，先让他传🍿

## 0. 背景（30 秒版）

- 本机把项目目录改名成了 orange-chat，但 **Git 远端仓库没改名**（仍是 `github.com/andrew-q15/home-chat`，分支 `docker-trial`），服务器目录也不用改名🍿
- 服务器上的线上版本此前一直是 `da4a905`（连 12-24 的圣诞包都没部署过，`/api/writings` 在生产实测 404）🍿
- 本次交付版本的提交号**以包内 `COMMIT` 文件为准**（打包时自动生成；写信时为 ≥`33efae7`，已推远端）🍿内容：
  1. **修复小说无法发表**：`writing.html` 调用的 `GET/POST/DELETE /api/writings*` 后端接口此前从未实现，本次补齐（草稿/发布/撤回/删除/投币/点赞）🍿
  2. **版本自证**：新增 `GET /api/version`（含服务器当前版本、启动时间、uptime、Node 版本、数据文件指纹）；所有响应带 `X-Orange-Version` 头；全站页面左下角由服务端注入「服务器版本徽标」（页面文件零改动）🍿
  3. **全功能探测器** `tools/probe.js`：解析 HTML + socket.io websocket 心跳 + 226 条路由体检 + 鉴权/安全回归，模拟真实客户端验证全站功能🍿以后**每完成一件事就跑一遍**，退出码 0 才算完成🍿
  4. 附带修复：snake.html 整段脚本失效、圣诞期安全响应头丢失（CSP）、`/api/stats/dashboard` 无鉴权、`localStorage.username` 从未写入等（详见 CHANGELOG 2026-12-28 节）🍿

## 1. 你的任务清单（按序执行）

**任务 A：部署新版本 33efae7**（第 2 节）
**任务 B：部署后全量验证**（第 3 节，必须把结果回传给 Jianming）
**任务 C：nginx 两项加固**（第 4 节）
**任务 D：可选 .env 加固项**（第 5 节，有前置检查，别盲做）
**任务 E：清理探测垃圾号**（第 6 节）
**任务 F：以后每次改完服务器上的代码，先跑 `node tools/probe.js --mutate --heartbeat=31` 再收工**（第 7 节）

## 2. 部署步骤

⚠️ 三条红线，先读：
- **不要动 `data.json` / `.env` / `certs/` / `public/uploads/` / `public/avatars/` / 各数据 `*.json`**——包里没有它们，用了 `--delete` 又漏写 exclude 会把同学数据抹掉🍿
- **`rsync --delete` 的 exclude 列表里必须有 `node_modules/`**——12-23 就是漏了这一条，线上依赖被删光、进程起不来🍿
- 服务器工作区可能有你在服务器上直接改过的文件🍿先走「第 0 步」归档，别直接覆盖🍿

### 第 0 步：现场勘查（只读，逐条跑，把输出记下来）
```
cd /home/deploy/home-chat && pwd
git rev-parse --short=7 HEAD 2>/dev/null || echo NO-GIT
git status --sb 2>/dev/null | head -20
pm2 describe orange-chat | grep -E "script path|exec cwd|status|restarts"
ls -la data.json lobster.json 2>/dev/null
node -v
```
若 `git status` 有未提交改动：那是服务器侧独有的代码，**先备份再动**（见第 1 步的 stash），并在回传报告里列出 `git diff --stat`，等 Jianming 确认是否要并回仓库🍿

### 第 1 步：备份（数据 + 代码各一份）
```
cd /home/deploy/home-chat
bash scripts/offsite-backup.sh
tar -czf /home/deploy/code-backup-$(date +%Y%m%d-%H%M).tar.gz --exclude node_modules --exclude backups .
```

### 第 2 步：解包并替换
```
PKG=$(ls -t /home/deploy/orange-chat-deploy-*.tar.gz | head -1) && echo "$PKG"
mkdir -p /home/deploy/orange-chat-new && tar -xzf "$PKG" -C /home/deploy/orange-chat-new
ls /home/deploy/orange-chat-new/server-version.js /home/deploy/orange-chat-new/COMMIT && cat /home/deploy/orange-chat-new/COMMIT
```
下面统一用 `VER=$(cat /home/deploy/orange-chat-new/COMMIT)` 的值做核对（应为 `33efae7` 或更新）🍿然后：
```
rsync -a --delete --exclude node_modules --exclude data.json --exclude state.json --exclude lobster.json --exclude .env --exclude certs --exclude backups --exclude logs --exclude uploads --exclude avatars --exclude stickers --exclude system-stickers --exclude night-outputs --exclude '*.log' --exclude '*.json.bak*' --exclude public/uploads --exclude public/avatars --exclude public/stickers /home/deploy/orange-chat-new/ /home/deploy/home-chat/
```
**跑上面这条之前，务必肉眼确认 exclude 里有 `node_modules`**🍿跑完 `ls /home/deploy/home-chat/node_modules | head` 必须还有内容🍿

### 第 3 步：.env 检查（只补空缺，不覆盖已有值）
```
cd /home/deploy/home-chat && grep -c ZHIPU_API_KEY .env && grep -c PROXY_SHARED_SECRET .env || true
```
- `ZHIPU_API_KEY` 应已存在（12-19 配过，指纹 fa90…hGow）🍿
- `PROXY_SHARED_SECRET`：如果还没有，生成一个并同步写进 nginx（见第 4 步）：`openssl rand -hex 16`，`.env` 加一行 `PROXY_SHARED_SECRET=<新值>`🍿**两边必须同值**，nginx 里加 `proxy_set_header X-Proxy-Secret <同值>;`（放 server 级，所有 location 生效）🍿不配它功能不受影响，但配了才启用「假 X-Real-IP 作废」防护🍿

### 第 4 步：重启并自证版本
```
cd /home/deploy/home-chat && pm2 restart orange-chat && sleep 3
curl -s localhost:3000/api/version | head -c 400
curl -sI localhost:3000/ | grep -i x-orange-version
pm2 logs orange-chat --lines 20 --nostream
```
`/api/version` 的 `version` 字段必须等于包内 COMMIT 值🍿`node` 字段看服务器运行时版本（不影响功能，只作记录）🍿日志里应能看到 `✅ [小说] 草稿/发布/投币/点赞 模块已挂载`🍿

## 3. 部署后全量验证（结果回传 Jianming）

在服务器上跑（探测器对生产数据是只读的；`--mutate` 只会创建几个 `pv` 开头的临时号，第 6 步清理）：
```
cd /home/deploy/home-chat && node tools/probe.js --base=http://127.0.0.1:3000 --mutate --heartbeat=31 --deep
```
预期：**0 失败**🍿有失败就把 ✘ 行原样抄进报告🍿另外：
- 测试套件（可选但推荐，跑在隔离副本，不碰线上数据）：`npm test`🍿预期全部绿🍿
- 浏览器侧：让 Jianming 强刷 chat.jmqu.top，确认**左下角出现版本徽标**（v+提交号），创作空间发一篇小说能成功、小说中心能看到🍿

## 4. nginx 加固（两项，改完必须 nginx -t）

编辑该站点的 nginx server 配置（443 那个 server 块）：
```
gzip on;
gzip_comp_level 5;
gzip_min_length 1024;
gzip_types text/plain text/css application/javascript application/json image/svg+xml;
location /images/ { expires 30d; add_header Cache-Control "public, immutable"; }
```
说明：首页 HTML 227KB 目前未压缩全量下发🍿`/images/*.jpg` 是外提的背景图🍿HTML 的缓存不用动——应用层已把 HTML 降为 `must-revalidate`🍿
```
nginx -t && systemctl reload nginx（或 nginx -s reload）
```

## 5. 可选：关闭 3000 端口的公网直挂（渗透报告 P1-3）

服务器 `.env` 加 `BIND_HOST=127.0.0.1` 再 pm2 restart，node 就只听回环，外部只能走 nginx🍿
**前置检查**：先确认没有非本机客户端直连 3000（老版 APK 或设备 API 可能直连 IP:3000）：
```
ss -tn '( sport = :3000 )' | awk 'NR>1{print $4}' | cut -d: -f1 | sort -u
```
输出只有 127.0.0.1 才可做；有公网 IP 就**跳过此项**并写进报告，让 Jianming 决定🍿

## 6. 清理探测临时号

探测器/测试会留下用户名形如 `pv6f2a1c` 的空号🍿两种清法：
- 超管网页总控台逐个删；或
- 部署验证之后重跑一次：`node tools/probe.js --base=http://127.0.0.1:3000 --super=<超管token> --cleanup`（自动扫 dashboard 用户列表按 `pv+hex` 模式删）🍿
另外历史遗留账号 `__probe__`（空数据，无害）可删可留🍿**除这些模式外不要删任何账号**🍿

## 7. 以后的固定习惯（从现在起执行）

1. 每次在服务器上做完一件事：`node tools/probe.js --base=http://127.0.0.1:3000`，绿了再收工🍿
2. 想核对线上版本：`curl -s localhost:3000/api/version`，看 `version / bootTime / uptimeSec`🍿
3. 本机（Mac）→ 服务器的同步方式维持「打 tar 包人工上传」：本机 `npm run pack` 生成 `~/orange-chat-deploy-<日期>.tar.gz`（自动排除 node_modules 与全部数据/凭据，自动写 COMMIT 戳）🍿
4. 注意：本包覆盖后服务器 git 工作区会显示大量改动（tar 流的已知副作用），`git checkout .` 之前先确认没有服务器侧独有改动没并回仓库🍿

## 8. 回传报告清单（给 Jianming 的格式）

- [ ] 部署前勘查输出（HEAD/分支/pm2 状态/node -v）
- [ ] 备份文件名与大小
- [ ] `/api/version` 完整 JSON（应显示新 COMMIT 版本）
- [ ] probe 汇总行（通过/失败/警告数）+ 所有 ✘ 行
- [ ] npm test 结果（若跑了）
- [ ] nginx 改动 diff + `nginx -t` 结果
- [ ] BIND_HOST 检查结论（做了/跳过了，为什么）
- [ ] 服务器侧未提交改动的处置结果（stash 名/并回与否）

有任何疑问，宁可停下来问 Jianming，不要猜🍿口令、密钥值一律不要贴进聊天记录🍿
