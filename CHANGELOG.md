# 变更记录

## 2026-10-31 之前（首次 commit 7e855a9 收录）

- [员工A] 卡 1：每日一题去重（quiz-router.js，newQuiz 过滤最近 5 个不同日期出过的全部题面，池空回退全池；验证 10 次连抽重复数 0）
- [员工A] 卡 2：每日一题补偿（quiz-compensate.js，跨天重复出题日给答对者补 100🍊/天，按日期去重、无 winner 跳过；组长已清，脚本保留待定）
- [员工A] 卡 3：留言墙撤回（wall-router.js + public/wall.html，DELETE /api/wall/:id，发布者本人或超管可删，io.emit('wall_deleted') 广播，前端有权限才显示删除按钮并监听刷新；验收 403/200/200）
- [员工A] 卡 4：侧栏分类调整（public/index.html，游戏大厅留 9 个游戏按钮，其余挪实用工具，数据大屏挪超级管理，跳蚤市场原位不动，writing-btn 去重；68 个 -btn 零重复，164 个静态 id 零重复）
- [员工A] 卡 5：修 dashboard.html 字段路径（stats-router.js 改平铺返回并兼容 stats/focus 嵌套，dashboard.html 的 d.stats.xxx → d.xxx、d.focus.xxx → d.xxx；验收四卡三焦点卡数据全通）
- [员工A] 卡 6：修 market.html myName 被置 null（删除 load() 里 myName = null 置空行，卖家能看到「下架」按钮）

## 2026-12-28 小说修复 + 服务器版本自证 + 全功能探测器（目录改名 orange-chat）

### 改名
- 工作区目录 `workspace/home-chat` → `workspace/orange-chat`（品牌统一 Orange Network）。
  服务器目录仍叫 `/home/deploy/home-chat`：代码全部基于 `__dirname`，改名不影响运行；
  若要一并改，`mv` 后更新 pm2 脚本路径即可，nginx 不需要动。

### 修：小说发表完全不可用（根因＝后端接口从来没实现）
- 症状：创作空间写完点「公开发布」，内容直接清空，小说中心永远空着。
- 根因：`public/writing.html` / `public/novels.html` 调 4 个接口
  （`GET /api/writings`、`POST /api/writings/save`、`POST /api/writings/publish`、`DELETE /api/writings/:id`），
  但 `writings-router.js` **只有 coin/like 两条**——另外 4 条在任何版本代码里都不存在
  （已核 git 全历史 + server-check.js 旧副本，不是「被删了」而是「没写过」）。
  表现链：请求 404 → `r.json()` 解析 express 的 HTML 错误页抛异常 → 后续渲染不执行 → 编辑器内容丢失。
  副作用：`writings.json` 一直是 0 字节，`profile-router` / `achievement-router` 读它算
  「已发布小说数」成就，所以 novel-writer / novel-coin 成就永远为 0。
- 修法：补齐 list / save / publish / unpublish / delete，字段与前端严格对齐
  （`mine`+`published` 两个桶、`authorName`/`wordCount`/`likes`/`coins`/`isPublished`）。
  草稿只有作者可见；`temp-` 前端的本地 id 会自动落成真实 id；删除幂等。
- 顺带修同类坑（12-21 情报局那个）：投币原先直改 `bal.oranges`，会被
  `getBalance()` 的恒等式 `oranges = tradeable + bound` 覆盖掉，等于加减全失效。
  现改走 `deductOrange` / `addBoundOrange` 双轨口，并补余额不足回滚、作者已注销退款。
- 新增守卫：单篇正文上限 `NOVEL_MAX_CHARS`（默认 60000），标题裁到 60 字，非数字/负数/零额投币全拒。
- 测试：`tests/novels-test.js` 50/50（含未登录 401、temp- id 落库、读者不可见、重复发布幂等、
  点赞可逆、越权改/删/撤回三拒、余额精确 ±5、超长被拒）。

### 新增：服务器版本自证（用户要求「自动程序访问特定 JSON 时返回含服务器版本的 JSON」）
- 新文件 `server-version.js`：
  - `GET /api/version` → JSON：`version / versionSource / appVersion / branch / commitDate /
     bootISO / uptimeSec / node / pid / pm2 / serverTimeISO / tz / files(data,writings,lobster) / fingerprint`。
  - 所有响应加 `X-Orange-Version` 头（`curl -I` 就能判断线上是哪版，不必开页面）。
  - 版本来源优先级：`SERVER_VERSION`(env) > 根目录 `COMMIT` 文件 > git 提交号 > `package.json`。
    tar 包里没有 `.git`，所以打包脚本会写 `COMMIT` 文件，保证「无 git 部署」也能自证。
- 界面左下角显示服务器版本：服务端注入（`public/version-badge.js` + `.css`），**79 个页面零改动**，
  新增页面自动覆盖。带运行时长/Node 版本/指纹 tooltip，点击可收起（状态存 localStorage 全站共享），
  主聊天界面自动嵌进侧栏避免压住输入框，窄屏自动抬高。整段包 try/catch，绝不可能弄坏宿主页面。
- 中间件顺序（两处坑，都已实测）：
  1. 版本模块**必须**注册在 `XMAS.mount` 之前——圣诞中间件在活动期里自己 `res.end` 掉响应，
     顺序反了徽标整期注入不进去。且版本模块采用「包装 res.write/res.end 做后处理」而非自己读文件，
     所以与顺序无关地兼容任何 HTML 来源。
  2. 注入后正文变长，必须 `removeHeader('Content-Length')`，否则浏览器按旧长度截断整页。
- 缓存修正：`express.static` 原先给 HTML 打 `max-age=1d`，这是「部署完用户还是旧页面」的根源。
  注入层把 HTML 降到 `max-age=0, must-revalidate` + 按最终字节算 ETag（304 仍生效，不额外费流量）。
- `public/sw.js` 缓存名 v5 → v6（否则 SW 继续喂旧 index）。
- 测试：`tests/version-test.js` 58/58（含注入幂等、`/uploads/*.html` 不被注入的 XSS 面、
  与圣诞注入共存、304、Content-Length 一致性、徽标脚本可编译）。

### 修（探测器顺手挖出的两个真 bug）
- **`public/snake.html` 贪吃蛇整页是坏的**：同一个 `<script type="module">` 里
  `const isMobile` 声明了两次（第 75 行与 278 行）。ES Module 顶层重复 const = SyntaxError，
  后果不是「摇杆没了」而是**整段脚本一行都不执行**。删掉第二处重复声明，复用同值常量。
- **圣诞活动期里全站安全响应头丢失（P1 级回归）**：`SEC.hardenStatic` 原先挂在 `XMAS.mount` 之后，
  而圣诞中间件在活动期内直接 `res.end`，导致 12/22–12/28 每天**所有页面都没有
  CSP / X-Content-Type-Options / X-Frame-Options / Referrer-Policy**——等于把 12-20 修好的
  XSS 防护拆了七天。现已把 `SEC.hardenStatic` 上移到文件顶部（早于超管门禁与任何提前 end 的中间件），
  实测活动期内首页与 403 响应均恢复带 CSP。

### 新增：全功能真实客户端探测器 `tools/probe.js`
- 定位：每次干完一件事跑一遍，像真浏览器一样验证服务器**所有功能是否可用**，
  而不是只看首页 200。退出码 0/1，可直接挂 cron/CI。
- 10 个阶段：连通性/TLS → 版本自证 → 首页 HTML 解析 → 全站页面与静态资源 →
  鉴权门与安全回归 → 只读接口全量体检 → 小说契约 → WebSocket/心跳 → 性能与传输 → 错误上报通道。
- **HTML 解析**：逐字符扫描（不能用正则——首页头像 `src="data:image/svg+xml;utf8,<svg …>"`
  里带 `>`，正则版会满屏假阳性，上一版就因此误报 80 处）判定「标签未闭合 / 属性引号悬空 /
  裸 JS 漏成可见文本」；内联脚本逐个「只编译不执行」，`type="module"` 特殊处理
  （剥模块语句 + 包 async 以容忍顶层 await；有 `--experimental-vm-modules` 时用真模块解析器）。
- **WebSocket 心跳**：`transports:['websocket']` 强制不用轮询降级，实测传输层名字与 socket.id；
  窗口内每秒打应用层 `typing` + HTTP `/api/version`，并同时观测 engine 层 `ping/heartbeat`。
  两个坑：①engine 事件必须在 `connect` 之后再挂（engine 对象每次连接新建，挂早了永远数不到，
  一度误判「服务端不发心跳」）；②`heartbeat` 是「收到任意入站包」计数，`ping` 才是服务端 25s 周期那个。
  30s 窗口实测 heartbeat=25 / ping=1，与 socket.io 默认 pingInterval=25000 吻合。
- **覆盖是自动的**：`tools/gen-route-inventory.js` 静态扫描源码得 HTTP 226 条路由 /
  socket 入 60 事件 / 出 115 事件 / 页面 60 个，探测器按清单打，新增路由自动进入范围。
- 安全回归内建：伪造 `Tailscale-User-Login` 拿会话（P0-1）、恶意表情 key 写库（P0-2）、
  `/uploads` HTML 同源渲染（P1）、假 `X-Real-IP`（P1-2/XFF）、超管页未登录 403、注册参数校验。
- 生产网络已知坑内建处理：`chat.jmqu.top` 带 SNI 的 TLS 握手会被中间网络 RST，直连 IP 反而 200。
  探测器自动降级为「TCP 连 IP + 保留 SNI/证书校验/Host」（等价 `curl --connect-to`），
  并把这条判定写进报告，不当成站点故障。
- 探测身份：服务端 `io.use` 要求 socket 必须带 token（12-20 加固后的正确行为），
  所以默认注册一次性临时号；`--super=<token>` 才能测投币（新用户余额 0 是产品设计，`ORANGE_DEFAULT=0`）。
- 自查修正过的三处假结论：①默认爆破登录接口会把自己 IP 锁 10 分钟、连带打死后续用例（改为 `--brute` 才测）；
  ②注册被限速后退化成「同一账号自己测自己越权」，全绿但毫无意义（改为拿不到第二身份就显式 skip）；
  ③503 优雅降级（未配外部密钥）被误归 5xx（已单独归类）。
- 输出：控制台 + `tools/probe-report.json`（机读，含每项 level/detail 与耗时）。
- 用法：`npm run probe` / `--local` / `--mutate` / `--deep` / `--heartbeat=31` / `--loop=120`。

### 新增：部署打包 `tools/pack-deploy.sh`（npm run pack）
- 流程：语法自检 → 生成路由清单 → 写 `COMMIT` 版本戳 → rsync 暂存 → **校验包内容** → tar。
- 先 rsync 再 tar 的原因：macOS 自带 bsdtar 的 `--exclude` 模式匹配与 GNU tar 语义不一致，
  容易漏排除；暂存目录可以「打完真解开看一遍」。
- 铁律：必须排除 `node_modules`（12-23 漏写导致 `rsync --delete` 把线上依赖删光、进程起不来）；
  必须排除 `data.json / .env / certs / uploads / avatars / stickers` 与各状态 `*.json`（同学真实数据与密钥）。
- 已验证：解包后 `node server.js` 直接起服、`/api/version` 回显 COMMIT、页面 200、探测 98/0 全绿。

### 其他（探测/排查中发现）
- `localStorage.getItem('username')` 从来没被写过，而 `novels/square/wish/intel` 四页都在读它
  → 小说中心「我已点赞」高亮等本人判定一直失效。在 `enterChat()`（三条登录路径的唯一汇合点）补写。
- `GET /api/stats/dashboard` 补登录（渗透报告 P1：无凭证即可拿用户数/在线数/消息量/橘子总量）。
  实测 `dashboard.html` 本就带 Authorization 头，真实客户端不受影响；`tests/stats-test.js` 同步改为先登录，
  并新增「未登录被拒」断言（23/23）。
- `tests/run-all.js` 修正：原 `if (!fs.existsSync(...))` 判断在复制循环已经把仓库里的
  `data.json/lobster.json` 搬进暂存目录之后才跑，于是「隔离冒烟」实际跑在真实数据副本上，
  测试号会写进同学数据且用例互相串味（novels 提权用例因此在不同批次结果不一致）。
  改为无条件覆盖成空壳；并把失败时的输出从「尾巴 6 行」改成列出全部 ✘ 项。
- `server.js` 监听地址改为可配 `BIND_HOST`，**默认仍是 `0.0.0.0` 不改现网行为**；
  建议服务器上设 `127.0.0.1`（nginx 反代 `127.0.0.1:3000`，实测足够）以关掉绕过 nginx 的公网直连口（P1-3）。
- `package.json`：`name` 由 `desktop` 改为 `orange-chat`，`version` 1.0.0 → 1.3.0，新增 probe/pack 等脚本。
- `.gitignore`：`*.json` 历史规则吞掉了 `tools/route-inventory.json`，补 `!tools/` 白名单；
  忽略 `tools/probe-report.json` 与临时 `COMMIT`。

### 线上现状与待办
- 生产实测（2026-12-28）：`nginx/1.30.4`，首页 226889 字节 = **da4a905**；
  `GET /api/version` → 404，说明 12-24 的圣诞包 `2c73ba7` **仍未部署**。
- 服务器需执行（本包已含以上全部改动）：解包 → `rsync -a --delete`（exclude 必含 `node_modules/`）
  → `pm2 restart orange-chat` → `curl -s localhost:3000/api/version` 看版本是否变为新 COMMIT。
- 服务器 `.env` 建议补：`SERVER_VERSION`（可选，钉一个标识）、`BIND_HOST=127.0.0.1`（可选，关公网直连）。
- nginx 建议：开 `gzip on`（探测器实测首页 227KB 未压缩全量下发，手机流量偏高）+ `/images` 长缓存 immutable。

## 2026-12-24 圣诞装饰（全界面，服务端门控 12/22–12/28）

- [助手] 新增 xmas-theme.js + public/xmas.css + public/xmas.js；**60 个页面文件零改动**，由服务端中间件在活动期向 HTML 注入两行外链（`</head>` 前），活动期外中间件完全透传、行为与改动前一致
- [助手] 日期门控按北京时间 UTC+8 计算（不依赖服务器 TZ 环境变量），测试覆盖 12/21→false、12/22→true、12/28→true、12/29→false 及三种 TZ 一致性
- [助手] 装饰内容：飘雪画布（出屏回收、粒子数按视口与移动端封顶、DPR≤2、页面隐藏停 rAF）+ 顶部彩灯串 + 右下「🌲🍊🎅」品牌角饰 + 标题加 🎄；悬浮件抬高到 bottom:66px 避开 #input-bar
- [助手] 用户可在任意页面「🎄 关闭装饰 / 恢复装饰」，写 localStorage 全站共享；**关闭态仍保留按钮**（否则在 A 页关掉后 B 页就没恢复入口）；尊重 prefers-reduced-motion
- [助手] 安全：注入中间件只认 **public 根目录 *.html**——它是硬白名单，因为该中间件位于 SEC.hardenStatic 之前，若不限制则 /uploads/x.html 会被我们以本站 CSP 同源渲染（等于把已修的存储型 XSS 放回来）；实测超管页未登录仍 403 且响应零注入痕迹，目录穿越/NUL/隐藏文件/非 html 均返回 null
- [助手] 幂等：注入带 marker 判重；ETag+304 已验；活动期 HTML 缓存降为 max-age=60（跨天准点开关）；sw 缓存 v4→v5
- [助手] tests/xmas-test.js 45 条（入 BLOCKING 队列）；全量 npm test 通过；socket-test 经 A/B 对照确认是既有抖动（挂不挂载同为 33/40），仍归 INFO_ONLY 不阻塞

## 2026-10-31 之后

- [员工A] 卡 0：初始化 git 仓库（211 → 116 文件，数据文件/证书/依赖/备份/生成目录全排除）
- [员工A] 卡 0 修复：排除误入的 .git.old 旧仓库目录
- [员工A] 卡 0 清理：排除非标准备份残留（*.bak/*.bak2/*.new/*.KNOWN-GOOD-*/*.broken-*）和 public/downloads/ 安装包
- [员工A] 卡 0.7：补记卡 1–6 完成记录（本文件）


## 2026-11-11 CEO 体检补丁（一次性）

- center.js：零食展示柜挂载补 try/catch，消除单点失败导致全站模块不挂
- intel-router.js：INTEL_VALID_SCORE 5 → 4，与 guide.html 公示的「AI > 3 有效」对齐
- auction-router.js：成交结算改为「先扣金库、成功再给卖家入账」，杜绝超发
- bottle-router.js：扔瓶记录 throwerId，捞瓶过滤自己扔的（兼容无字段旧瓶）
- 前端转义：profile / vault / novels / group / invite.js 补 esc 并移除 onclick 字符串拼接；新增 public/esc.js 全域工具并注入各页
- 文档：CONTRIBUTING 验收流程加入 security-check.js；HANDOFF 待办打勾数据大屏/电台并补记已上线模块
- 新增工具：audit-treasury.js（只读对账）、fix-lottery-round20.js（第20期检测，干跑）、cleanup-testdata.js（测试数据，默认干跑不执行）
- 按老板指令：夜间 AI 整块略过，night-ai.json 与 night-ai.html 均未改动

## 2026-11-11 收尾：橘语解释器修复 + 彩票第 20 期平反

- orange-lang.py（既有缺陷，非 11-11 补丁引入，第 6 节只扫 .js 故一直漏检）：
  - 赋值正则 `(.*);?` 贪婪吃掉行尾分号 → `ast.parse('10;', mode='eval')` 报 invalid syntax
  - 错误文本被 `except` 兜底存进变量表 → `打印(甲*2)` 变成字符串重复，`20` 永远出不来
  - 修：赋值/打印表达式显式剥分号；赋值失败不再写变量表；注释剥离保留 `//` 整除与字符串内 `//`
  - `evaluate/walk()` 白名单一字未动，沙箱逃逸防护不变
- 彩票第 20 期：核对 lottery-game-router.js 18-29 / 84-87 行，确认 createNewRound 开售时即
  预生成 winning 并置 drawnAt:null，开奖只补 drawnAt 后直接兑奖 —— 属正常设计，此前 P0 误判平反
  fix-lottery-round20.js 已加护栏：即使 --apply 也拒绝清空 winning（清空会导致本期 0 命中）
- 按老板指令：夜间 AI 整块略过，night-ai.json / night-ai-router.js 保持原样

## 2026-11-11 新模块：你画我猜擂台（B）

- 新增 drawguess-router.js + public/drawguess.html + drawguess.json，挂进 center.js，server.js 一行未动
- 玩法：90 秒一轮，轮换画手，Socket.IO 同步笔画（固定 900×560 逻辑坐标），猜中者 +8🍊、画手 +3🍊
- 赏金：ctx.treasury.spend 先扣金库、成功再读最新 lobster.json 写余额；金库不足只挂账不超发
- 自定义题词：本地黑名单必过 + config.AI1.url 的 AI 复审（2s 超时）；AI 不可用静默降级，绝不阻塞投稿
- 防泄漏：笔画数组上限 800 且 shift 淘汰；轮次切换先 clearTimeout；finishRound 防重复结算
- 所有 HTTP 接口 / Socket 事件均校验 token；前端聊天、昵称、榜单全部 esc()
- 入口：/drawguess.html（首页导航未改，需 index.html 全文再挂链接）

## 2026-11-11 新模块：你画我猜擂台（B）

- 新增 drawguess-router.js + public/drawguess.html + drawguess.json，挂进 center.js，server.js 一行未动
- 玩法：90 秒一轮，轮换画手，Socket.IO 同步笔画（固定 900×560 逻辑坐标），猜中者 +8🍊、画手 +3🍊
- 赏金：ctx.treasury.spend 先扣金库、成功再读最新 lobster.json 写余额；金库不足只挂账不超发
- 自定义题词：本地黑名单必过 + config.AI1.url 的 AI 复审（2s 超时）；AI 不可用静默降级，绝不阻塞投稿
- 防泄漏：笔画数组上限 800 且 shift 淘汰；轮次切换先 clearTimeout；finishRound 防重复结算
- 所有 HTTP 接口 / Socket 事件均校验 token；前端聊天、昵称、榜单全部 esc()
- 入口：/drawguess.html（首页导航未改，需 index.html 全文再挂链接）

## 2026-11-11 新模块：你画我猜擂台（B）上线

- 新增 drawguess-router.js + public/drawguess.html + drawguess.json，挂进 center.js，server.js 一行未动
- 新增 public/drawguess-entry.js：运行时探测 #input-bar / 侧栏注入首页入口，幂等双兜底；index.html 只注入一行 script，不改结构
- 玩法：90 秒一轮轮换画手，Socket.IO 同步笔画（900×560 逻辑坐标），猜中 +8🍊、画手 +3🍊
- 赏金：ctx.treasury.spend 先扣金库、成功再重读 lobster.json 写余额并回读校验；金库不足只挂账不超发
- 自定义题词：本地黑名单必过 + config.AI1.url 的 AI 复审（2s 超时）；AI 不可用静默降级，绝不阻塞投稿
- 对齐全站：io({auth:{token}}) 鉴权三路兼容；引入 /invite.js 并暴露 window.socket（与 stickman.html 一致）
- 防泄漏：笔画上限 800 且 shift 淘汰；轮次切换先 clearTimeout；finishRound 防重复结算
- 已知边界：若 lobster-router 持有 balances 内存副本，其下次 save 可能覆盖本次发放，需改走统一 balance 接口
- 按老板指令：夜间 AI 整块略过，night-ai.html / night-ai-router.js / night-ai.json 均未改动

## 2026-11-12 pm2 日志复盘（修正版）

- 更正：backup / report / watchdog / ip-watch 均为 online 常驻进程（uptime 22h、restarts 0），3:00 备份 / 7:00 早报是进程内定时触发，非「跑完即停」；v2 时的 stopped 快照为当时真实状态，之后已恢复
- P0：pm2 namespace 中 chat 缺席，watchdog 持续探测无响应且 `pm2 restart chat` 报 not found，https-proxy 在线刷空 `代理错误: `（8443→3000 无监听）。已用 restart-chat.sh 幂等拉起
- 新增 restart-chat.sh：在则 restart、不在才 start、末尾 pm2 save；替代补丁链里的 `pm2 delete chat && pm2 start`
- CONTRIBUTING.md 同步禁止 delete 并说明空窗后果
- 待查：https-proxy 空错误打印的是空字段（需补 err.code / req.url）；backup 3:00:14 与 3:00:44 双份产物是否双触发
- 按老板指令：夜间 AI 整块略过，未改动
## 2026-12-21 新模块：邀请码（跨网拉新送橘子）

- invite-code-router.js：登录用户 GET /api/invite-code 懒生成专属 8hex 邀请码并返回分享链接（/?inv=xxx，首次领取时记录邀请者 IP 作为"同网"基线）
- 规则：跨网访客经邀请链接【注册成功】→ 邀请者 +100 非绑定🍊；与邀请者同 IP 走邀请途径（/api/invite/check 或带 inviteCode 注册）→ 403 拒绝；同网但不带邀请码的正常注册/登录不受影响
- 防刷：按访客 IP 去重（同网第二人不重复计奖）、每人上限 INVITE_MAX=10 次、额度 INVITE_REWARD=100 可配；访客 IP 用 SEC.clientIpTrusted（仅本机 nginx 覆写的 X-Real-IP 可信，直连时取 socket 真实 IP），XFF/X-Real-IP 伪造刷奖励不可行
- 前端 index.html：侧栏"实用工具"新增 🎁 邀请同学按钮（clipboard 复制，非安全上下文退化 prompt）；?inv= 解析存 sessionStorage，预检 403 则 toast 提示并丢弃、通过后自动切注册界面，注册响应回显奖励结算结果
- 数据：inviteCode/inviteIp/inviteRewarded/inviteRewardIps 存在 state.users[username]，随 data.json 走既有备份
- 验证：tests/invite-code-test.js 18/18；npm test 冒烟全过 + auth 9/9（38/40）；9 个内联 script 块 node --check 全过
- 设计取舍（待老板确认口径）：「拒绝访问」限定为拒绝【邀请途径】而非整站 403——同 NAT（校园网/家庭路由出口）下的同学正常进站不受误伤；「进入」落地为注册成功而非打开页面，避免邀请者自刷链接领橘子

## 2026-12-21 新模块：总控台账户管理（改昵称 / 一键删号）

- [本地AI] admin-router.js 新增 POST /api/admin/rename、POST /api/admin/delete-user（均仅超管）；reset-pwd 补"不能重置其他超管密码"闸门
- [本地AI] 删号语义=吊销全部token+踢下线+清DM频道历史+清余额记录，公共频道消息保留；confirm 需与用户名完全一致，不可删自己/其他超管
- [本地AI] public/admin.html 特权面板加"🏷️改昵称"与"⚠️一键删号"（prompt 输入用户名二次确认）
- [验证] tests/admin-plus-test.js 19/19；npm test 冒烟全过+auth 9/9；提交 2026-12-21 已推 docker-trial

## 2026-12-21 三修：水面物理 / 情报局橘子 / data.json 压缩

- [本地AI] index.html 流体水面重写迭代参数：旧版 kp=.014/damp=.93+粒子单格 2.6 强冲量，数值仿真持续晃动下发散到 Infinity（=晃动时波纹越来越大），且回复太弱跟不上倾角（水不随手机方向）；新版 kp=.10/kc=.12/damp=.82 + 倾角 EMA(.12) + 零漂移 + 邻域平滑 + 冲量局部化封顶(.6)，仿真稳态峰幅 30.1px≈物理值 31.7px，PASS；HTML 层 --tilt 同步改走 EMA（CSS transition 保留）
- [本地AI] intel-router 情报局两处必死 bug：①`intelData = intelData.slice()` 对解构 const 重新赋值 → 发情报 500（Assignment to constant variable）；改原地 length=100 截断。②发奖/欠账扣款直改 bal.oranges，被 getBalance 的 oranges=tradeable+bound 恒等式下次覆盖回丢 → 加减全无效；改走 addBoundOrange（免费=绑定轨）+ 欠账期扣回走双轨口径（对齐 loan-router）
- [本地AI] saveState 磁盘压缩：紧凑 JSON + 消息 null/undefined/空对象字段剪枝（438KB→177KB，-60%）；内存对象不变，JSON.parse 天然兼容旧格式，重启读回验证过（token 有效、/api/history 200 且消息字段完整）；sw 缓存 v3→v4 防旧页残留
- [验证] 实测发情报 reward=3 → 余额 0→3（bound=3）；npm test 全量绿（market 11/11、stats 21/21、wall 10/10、邀请码 20/20、管理增强 19/19、auth 9/9）；9 个内联 script 块 node --check 全过

## 2026-12-22 新模块：拼手速对决（1v1 服务端权威）

- [本地AI] speed-duel-router.js：排队配对 → 每回合"变红别按→随机1.2~3.5s变绿抢按"，先按者赢下回合、对方掉血；**败方血量 ≤ 上限一半（10 血时 ≤5）后每回合多扣 1（进入重伤期 -2）**，扣到 0 对方获胜；血量 100% 服务端计算
- [本地AI] 不复用旧 duel-router：它的 duel_sync 直接接受客户端上报 hp（可任意伪造），与 2026-12-20 渗透测试结论冲突；新模块协议只有 sd_join/sd_leave/sd_tap{round}
- [本地AI] 反作弊：抢跑用服务端时钟判（goAt 不下发，客户端无法提前 1ms）；回合号绑定，跨局/过期/重复 tap 一律丢弃；同账号双窗口禁止自我配对送连胜；掉线/认输判对方赢；未接橘子支付（无经济收益 → 脚本抢赢无利可图），加赌注需同时启用 SD_MIN_REACT 下限
- [本地AI] public/speed-duel.html：大色块状态机（红=别按 / 绿=抢）、双血条+重伤标记、反应毫秒回显、震动反馈、战绩榜、双方确认再来一局；侧栏"游戏大厅"加 ⚡ 入口
- [数据] speed-duel.json（战绩）已加入 .gitignore；顺带补漏 bounties.json（此前悬赏数据文件竟然没进 ignore，有入库风险）
- [验证] tests/speed-duel-test.js 22/22（含 5 类反作弊与伤害节奏 5×1血→6×2血）；全量 npm test 绿（market 11/11 stats 21/21 wall 10/10 邀请码 20/20 管理 19/19 auth 9/9）

## 2026-12-22 新模块：粉笔盒 + 防闪退 + 全站返回主页按钮

- [本地AI] chalk-router.js：刮粉笔（每下 0.1g，服务端结算，最小间隔 CHALK_STROKE_MS + 每小时 30g / 每日 120g 上限）→ 10g 换 10🍊（可选，零头可留着）→ 选在线同学泼粉笔，1g=1 秒失明
- [本地AI] 失明为服务端裁决：包 io.emit/io.to 过滤消息类事件 + 包 socket.emit 拦 history 回放 + /api/history、/api/search 返回脱敏内容；单次封顶 10 秒、每人每日 60 秒、同一目标冷却 60 秒、不可泼自己/管理员/超管/离线者（防霸凌）
- [本地AI] public/chalk.html：黑板+尺子刮擦交互（按住来回拖，累计位移出灰）、存量/今日/已泼三卡、兑换区、在线目标下拉、toast 与操作日志
- [本地AI] 防闪退（手机端"老是闪退"，实测本机 pm2 chat 历史 4642 次重启全为旧副本 SyntaxError，属部署问题；页面侧真因是内存压力）：
  * 消息 DOM 封顶（超 300 裁到 240，双阈值防抖；仅在用户位于底部时裁，翻页中不动；老消息靠 before= 分页可随时取回，jumpTo 有降级提示）
  * 头像/图片消息加 loading=lazy + decoding=async（此前整屏图片一次性解码）
  * visibilitychange 时暂停流体 rAF，回前台恢复（后台继续跑 canvas 是 iOS jetsam 常见诱因）
  * 新增 POST /api/client-error + 前端全局 error/unhandledrejection 捕获，落 [前端错误] 日志；限长 300 字、每分钟 120 条、丢弃爬虫 UA、拒绝 sendBeacon（避免把 token 拼进 URL 落访问日志）；alive_probe 标记正常退出，异常缺失时上报 killed-suspect
- [本地AI] 返回主页按钮补齐 14 页（其余 45 页原本已有）：有 header 的插进 header（auction/dashboard/garden/loan/treasury/vision），无 header 的用右上浮标（board/fps/gun-codes/links/screen-share/snacks/sonar/writing）；zodiac 原就有返回按钮，扫描口径修正后排除
- [验证] tests/chalk-test.js 27/27（含失明期间收不到广播/history 脱敏/搜索脱敏/到点自动恢复/狂点限流/冷却/权限面）；全量 npm test 绿（market 11/11 stats 21/21 wall 10/10 邀请码 20/20 管理 19/19 拼手速 22/22 auth 9/9）；9 个内联 script 块 node --check 全过；页面 6 个路由 200 实测
- [待办] 粉笔/失明属于游戏规则，改过包的手机仍能抓到原文（服务端只保证正常客户端不可见）；若要硬隔离需按用户拆房间
