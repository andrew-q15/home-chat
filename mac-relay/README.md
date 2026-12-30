# 元旦联欢晚会 · 把 mac 当视频汇聚服务器

**目标**：同学把视频推给 **mac**，观众从 **mac** 拉，阿里云那台服务器**一个视频字节都不碰**——它只发文本信令（谁上台了、流叫什么名字、临时口令）。

前提：所有设备（手机 5G / 同学电脑 / 这台 mac）都在**同一个 Tailscale 网络**里。mac 就是你说的"一直在线的那台"。

---

## 一条命令搞定（在 mac 上跑）

```bash
cd /home/deploy   # 橘域网代码所在目录，服务器端 git pull 后
bash mac-relay/setup-mac-relay.sh
```

脚本会：装 mediamtx → 生成随机口令 → 写配置 → 自启 → 用 `tailscale serve` 在 Tailnet 内上 HTTPS → 把需要填回服务器 `.env` 的两行打印给你。

---

## 手动版（想看着每一步就跑这个）

### 1. 装 MediaMTX 并改成只监听本机

```bash
brew install mediamtx
```

把仓库里的 `mac-relay/mediamtx.yml` 拷成服务配置（**不要**直接覆盖 brew 默认那份，先备份）：

```bash
# brew 1.23.0 实测路径是「目录形式」，不是 etc/mediamtx.yml
CONF=/opt/homebrew/etc/mediamtx/mediamtx.yml
mkdir -p "$(dirname "$CONF")"
[ -f "$CONF" ] && cp "$CONF" "$CONF.bak-$(date +%s)"
cp mac-relay/mediamtx.yml "$CONF"
```

填两个随机口令（别用示例值，也别贴到群里）：

```bash
PB=$(openssl rand -hex 12); VB=$(openssl rand -hex 12)
/usr/bin/sed -i '' "s|REPLACE_WITH_PUBLISH_PASS|$PB|; s|REPLACE_WITH_VIEW_PASS|$VB|" "$CONF"
chmod 600 "$CONF"
echo "PUBLISH=$PB"; echo "VIEW=$VB"      # 这两行等下要写进服务器 .env
```

查自己的 Tailnet IP 并填进 `webrtcAdditionalHosts`（WebRTC 候选地址，不填手机可能连不上）：

```bash
IP=$(tailscale ip -4)
echo "本机 Tailnet IP = $IP"
/usr/bin/sed -i '' "s|webrtcAdditionalHosts: \[\]|webrtcAdditionalHosts: ['$IP']|" "$CONF"
```

启动并开机自启：

```bash
brew services start mediamtx
sleep 2 && tail -20 /opt/homebrew/var/homebrew/log/*/mediamtx.log 2>/dev/null || log show --last 1m --predicate 'process == "mediamtx"' | tail -20
```

### 2. 在 Tailnet 内给它套上 HTTPS

WHIP/WHEP 是浏览器发起的 fetch，**页面是 https 时必须也是 https**（否则 mixed-content 直接被浏览器拦掉）。`tailscale serve` 正好在 Tailnet 内自动签证书：

```bash
tailscale serve --bg https+insecure://localhost:8445
tailscale serve --bg https+insecure://localhost:8447   # HLS 回退，可选
tailscale serve status
```

> ⚠ 一个**必须知道的技术细节**：`tailscale serve` 只代理 TCP(HTTP)，**不代理 WebRTC 的 UDP 媒体流**。
> 所以手机上的 Tailscale 客户端必须能直接摸到 mac 的 `100.x.x.x:8445/UDP`——
> 同一 Tailnet 内通常没问题（Tailscale 自己打通 UDP），但**手机 5G 的运营商若封 UDP**，
> 就会连不上。真遇到时的两个退路：
> - 让 mediamtx 走 TCP：配置里有 `# webrtcLocalTCPAddress: :8448` 这行注释，去掉 `#` 再 `brew services restart mediamtx`，ICE 会退到 TCP；
> - 或者干脆让同学连 Wi-Fi。

### 3. 让橘域网服务端知道去哪儿取流（在服务器 / 本机 .env 加三行）

```bash
GALA_STREAM_BASE=https://<mac 的 tailnet 域名或 100.x>:8445
GALA_MTX_PUBLISH_PASS=<第 1 步打印的 PUBLISH>
GALA_MTX_VIEW_PASS=<第 1 步打印的 VIEW>
```

`<mac 的 tailnet 域名>` 用 `tailscale serve status` 输出里的 `https://xxx.ts.net` 那一行，或者直接写 `https://100.x.x.x:8445`。

改完重启：`pm2 restart orange-chat`

### 4. 自检（mac 上跑，确认整条链路通）

```bash
# ① mediamtx 在监听吗
lsof -nP -iTCP:8445 -sTCP:LISTEN

# ② WHIP 端点活着吗（下面这行是实测得到的期望值，不是猜的）
curl -s -o /dev/null -w "whip=%{http_code}\n" -X OPTIONS http://localhost:8445/gala-test/whip
#   期望 401（本机拿真实 mediamtx 1.23.0 二进制实测得到的就是这个值）：
#   端点在、且匿名被鉴权拦住。回 000/连接被拒才是服务没起来。

# ②b 口令正确性 + 路径隔离（同样已实测）
curl -s -o /dev/null -w "publisher推gala-=%{http_code}\n" -u publisher:$PB -X POST -H 'Content-Type: application/sdp' --data 'v=0' http://localhost:8445/gala-test/whip   # 期望 400(进到SDP解析=权限通过)
curl -s -o /dev/null -w "publisher推非gala-=%{http_code}\n" -u publisher:$PB -X POST -H 'Content-Type: application/sdp' --data 'v=0' http://localhost:8445/private/whip  # 期望 401(路径收紧生效)
curl -s -o /dev/null -w "viewer拉gala-=%{http_code}\n" -u viewer:$VB -X POST -H 'Content-Type: application/sdp' --data 'v=0' http://localhost:8445/gala-test/whep      # 期望 404(权限通过,只是没人推流)

# ③ 从站点侧确认它把汇聚地址发给了登录用户
curl -s -H "Authorization: <你的token>" https://chat.jmqu.top/api/gala/stream | head -c 400
#    期望 relay:true、base 是 mac 地址、publish.pass 非空（报名后才给）

# ④ 最真实的测试：手机 5G（关掉 Wi-Fi）装好 Tailscale，打开 /gala.html 报名后点「上台」
#    另一台设备同一页面应该能看到你的画面，且 Chrome DevTools Network 里
#    WHIP/WHEP 请求的 Remote Address 是 100.x.x.x（=走 Tailnet，没走阿里云）
```

---

## 拓扑与隐私边界

```
同学手机/电脑 ──WebRTC媒体(加密, 端到 Tailnet 内)──▶ mac (mediamtx:8445) ──▶ 其他同学
      │                                                      ▲
      └── socket.io 文本信令 + 报名/口令 ──▶ 阿里云 orange-chat ┘
```

- 阿里云服务器**只处理文本**：谁上台、流路径名、下发 MediaMTX 口令。
- 流路径名是 `gala-<登录名sha1前12位>`，由服务端生成，前端不自己拼（避免两端算出不同名字拉不到流，也不把用户名直接暴露在 URL 里）。
- 口令只在**已登录**时下发；推流口令还额外要求**已报名**或管理员——没报名的人拿不到 publish 凭证，不能往晚会里塞视频。
- 视频不经 mac 落盘（`record: false`），关掉 mediamtx 就没有录像残留。想要存档再单独开录制。

## 已下线/未做的事（避免误会）

- **没有做 TURN 中继**：如果两台设备 UDP 完全不通且 mac 的 TCP 回退也失败，会连不上。人少时可以退回站内「浏览器两两直连」模式（`GALA_STREAM_BASE` 留空即自动启用），但那模式人一多就吃满手机上行，只适合三四个人小场。
- **没有自动重连**：mac 掉线后页面提示"与 mac 的连接断了"，需要同学重新点上台。
- 晚会窗口写死 **北京时间 2026-12-31 15:00 → 2027-01-02 12:00**（按你说的"这周周四下午 3 点到周六 12 点"，今天 12/30 是周三，所以周四是 12/31）。要改期用环境变量 `GALA_START_TS` / `GALA_END_TS`（Unix 毫秒），不用改代码。
