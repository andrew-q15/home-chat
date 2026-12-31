const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const EventEmitter = require('events');
const config = require('./config');
const multer = require('multer');

let pinnedMessages = Object.create(null); // { channel: [msgId1, msgId2] }  [2026-12-29] 空原型(此行在 SEC 载入前, 故直接用 Object.create)

const app = express();
const server = http.createServer(app);
const SEC = require('./sec-hardening');
// [2026-12-29] 原型链键黑名单：凡被当作 users/tokens/channels 字典键的用户输入
//   都过这个表；与"字典一律空原型"构成双保险。
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty',
  'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', '__defineGetter__', '__defineSetter__',
  '__lookupGetter__', '__lookupSetter__', 'length', 'name']);
SEC.sanitizeUpstreamHeaders(app); // 启用 PROXY_SHARED_SECRET 后: 无密钥的伪造 X-Real-IP 一律作废
const io = new Server(server);
/* [2026-12-31] 压掉误报的泄漏告警：本站「一个功能一个 router，各自注册自己的
   io.on('connection')」，实测已达 15 个（board/chalk/drawguess/duel/fps/gala/invite/
   poll/radar/radio/screen-share/snake… + server.js 本身 2 个），超过 Node 默认的 10，
   每次启动刷一行 MaxListenersExceededWarning🍿 这是架构的正常代价，不是泄漏：
   监听器总数固定，不随连接数增长🍿 直接调到 64 并在此留记录，
   以后同学再加带 socket 的模块不会又被警告误导去乱“修”🍿 */
io.setMaxListeners(64);

/* [2026-12-28 安全回归修复] 安全响应头必须最早装。
   之前 SEC.hardenStatic 挂在 XMAS.mount 之后，而圣诞中间件在活动期里会
   「自己读文件 + res.end」直接把响应发掉——导致 12/22–12/28 每天
   所有页面都拿不到 CSP / X-Content-Type-Options / X-Frame-Options，
   等于把 12-20 修好的 XSS 防护拆了七天（实测 curl 首页无 CSP 头）。
   同理也要排在超管页门禁之前，让 403 响应也带 nosniff。 */
SEC.hardenStatic(app, path.join(__dirname, 'public', 'uploads'));

// ============ P2P Racing Game Signaling ============
require("./racing-router")(io);

app.use(express.json({ limit: "1mb" }));
SEC.guardBodyKeys(app); // [2026-12-29] 拦 req.body/query/params 里的 __proto__ 等毒键

/* [2026-12-31] cookie 已从 SameSite=Strict 改成 Lax（修“刷新/书签进入后丢登录态”），
   Lax 允许顶层导航携带 cookie，所以全站把「GET 但会写盘」的接口单独挂同源门禁。
   这三条是括号配对精确审计出来的（不是猜的）：捞漂流瓶、今日运势、邀请码首次记账。
   头缺失时 fail-open，老内核手机浏览器不受影响。 */
SEC.stateChangingGetGuard(app, ['/api/bottle/pick', '/api/fortune/today', '/api/invite-code']);

// ============ 鉴权加固：cookie 兜底（旧 token 方式完全兼容） ============
const authHard = require('./auth-hardening');
const XMAS = require('./xmas-theme'); // 圣诞装饰（2026 已下线，保留代码备明年复用）
const NEWYEAR = require('./new-year-theme'); // 元旦装饰：12/30–1/3
app.use(authHard.cookieAuthFallback);

// ============ Tailscale 身份识别 [安全热修: 默认关闭, 详见 sec-hardening.js] ============
SEC.blockTailscaleLogin(app);
app.use((req, res, next) => {
  const tsLogin = req.headers['tailscale-user-login'];
  if (tsLogin && process.env.ENABLE_TS_LOGIN === '1') req.tailscaleLogin = String(tsLogin);
  next();
});
// ============ 超管页面访问校验 ============
const SUPER_ADMIN_PAGES = ["/dashboard.html", "/treasury.html", "/night-ai.html", "/admin.html"];
app.get(SUPER_ADMIN_PAGES, (req, res, next) => {
  const token = req.query.token || (req.cookies && req.cookies[authHard.COOKIE_NAME]);
  if (!token) return res.status(403).send("Forbidden: 需要登录");
  const username = tokens[token];
  if (!username) return res.status(403).send("Forbidden: 无效凭证");
  const user = state.users[username];
  if (!user || !user.isSuperAdmin) return res.status(403).send("Forbidden: 仅超级管理员可访问");
  next();
});
app.get("/loan.html", (req, res, next) => {
  if (req.query.tab !== "admin") return next();
  const token = req.query.token || (req.cookies && req.cookies[authHard.COOKIE_NAME]);
  if (!token) return res.status(403).send("Forbidden: 需要登录");
  const username = tokens[token];
  if (!username) return res.status(403).send("Forbidden: 无效凭证");
  const user = state.users[username];
  if (!user || !user.isSuperAdmin) return res.status(403).send("Forbidden: 仅超级管理员可访问");
  next();
});
// ============ 服务器版本自证（[2026-12-28] 用户要求）============
// 必须在 XMAS.mount 之前注册：版本模块用「包装 res.write/res.end」的方式给最终 HTML 补徽标，
// 而 XMAS 在活动期内会自己读文件并 res.end 掉响应。注册顺序反了，徽标就整期注入不进去。
const SERVER_VER = require('./server-version');
SERVER_VER.mount(app, {
  publicDir: path.join(__dirname, 'public'),
  rootDir: __dirname,
  // [2026-12-29] 只有持有效会话的请求才拿到完整运维信息（pid/指纹/文件 mtime）。
  // 这里必须走 hasOwnProperty 语义：tokens 已是空原型字典，但 state.tokens 不是。
  verifyToken: (tk) => Object.prototype.hasOwnProperty.call(tokens, tk) ||
    !!(state.tokens && Object.prototype.hasOwnProperty.call(state.tokens, tk)),
});

// ============ 节日装饰注入 ============
// 都放在超管守卫之后：未授权请求已在上游被 403 截走，绝不会被这里绕过鉴权直接吐出 HTML。
// 也都放在 SERVER_VER.mount 之前：版本模块用「包装 res.end」补徽标，与注册顺序无关，
// 但装饰模块是「自己读文件 + res.end」，注册晚了徽标注不进去（12-28 踩过）。
//
// [2026-12-30 圣诞下线] 圣诞窗口 12/22–12/28 已过，但**不能只靠日期**：
//   留着 mount 的话明年 12/22 它会自己复活，和元旦装饰在同一批页面上叠两层。
//   所以加显式开关，默认关；确有需要再 XMAS_ENABLED=1 打开（或改回日期判定）。
if (process.env.XMAS_ENABLED === '1') {
  XMAS.mount(app, path.join(__dirname, 'public'));
  console.log('[装饰] 圣诞装饰：已按 XMAS_ENABLED=1 重新启用');
} else {
  // 保留 /api/xmas 只读端点：老客户端/探测器还在打它，直接 404 会让 probe 误报"线上是旧版"
  app.get('/api/xmas', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, on: false, retired: true, from: '12-22', to: '12-28', tz: 'Asia/Shanghai',
      msg: '圣诞装饰已下线，元旦装饰请看 /api/newyear' });
  });
}
NEWYEAR.mount(app, path.join(__dirname, 'public'));
console.log('[装饰] 元旦装饰已挂载：北京时间 2026-12-30 00:00 → 2027-01-04 00:00（/api/newyear）');

// ⚠ SEC.hardenStatic 已在文件顶部调过一次（安全头必须比任何会提前 res.end 的中间件早），
// 这里不要再调，否则 /uploads 的去执行化中间件会被挂两遍。
app.use(express.static(path.join(__dirname, 'public'), {
  maxAge: '1d', // 缓存静态资源 1 天（HTML 的长缓存会被 server-version 的注入层降到 must-revalidate）
  etag: true
}));

// ============ Racing Game Page Route ============
app.get("/racing", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "racing.html"));
});

const bus = new EventEmitter();
bus.setMaxListeners(50);

const DATA_FILE = path.join(__dirname, 'data.json');
const LOBSTER_FILE = path.join(__dirname, 'lobster.json');
const INTEL_FILE = path.join(__dirname, 'intel.json');
const FOOD_FILE = path.join(__dirname, 'food.json');
function loadFood() {
  // [2026-12-29] inventory/recipes 以 userId 为键 → 空原型
  try {
    const d = SEC.deepNull(JSON.parse(fs.readFileSync(FOOD_FILE, 'utf8'))) || {};
    d.inventory = SEC.nullDict(d.inventory || {});
    d.recipes = SEC.nullDict(d.recipes || {});
    return d;
  }
  catch { return SEC.deepNull({ inventory: SEC.nullDict(), recipes: SEC.nullDict() }); }
}
function saveFood(data) {
  try { fs.writeFileSync(FOOD_FILE, JSON.stringify(data, null, 2)); } catch {}
}
let foodData = loadFood();
if (!foodData.inventory) foodData.inventory = SEC.nullDict();
if (!foodData.recipes) foodData.recipes = SEC.nullDict();

function loadIntel() {
  try { return SEC.deepNull(JSON.parse(fs.readFileSync(INTEL_FILE, 'utf8'))); }
  catch { return SEC.deepNull([]); }
}
function saveIntel(data) {
  try { fs.writeFileSync(INTEL_FILE, JSON.stringify(data, null, 2)); } catch {}
}
let intelData = loadIntel();
let intelCooldowns = SEC.nullDict();
let storyCooldowns = SEC.nullDict();  // 键是 userId(可来自注册输入), 必须空原型

const MARKET_FILE = path.join(__dirname, 'market.json');

function loadMarket() {
  try { return SEC.deepNull(JSON.parse(fs.readFileSync(MARKET_FILE, 'utf8'))); }
  catch { return SEC.deepNull({ listings: [], tips: [] }); }
}
function saveMarket(data) {
  try { fs.writeFileSync(MARKET_FILE, JSON.stringify(data, null, 2)); } catch {}
}
let marketData = loadMarket();
if (!marketData.listings) marketData.listings = [];
if (!marketData.tips) marketData.tips = [];

const ORANGE_DEFAULT = 0;         // 新用户不送橘子，由超管发放
const ORANGE_MAX = 1000000;       // 单人余额上限 100 万（含打赏/市场收入）

function loadLobster() {
  // [2026-12-29] balances 以 userId 为键 → 空原型
  try {
    const d = SEC.deepNull(JSON.parse(fs.readFileSync(LOBSTER_FILE, 'utf8'))) || {};
    d.balances = SEC.nullDict(d.balances || {});
    return d;
  }
  catch { return SEC.deepNull({ superAdminSecret: null, balances: SEC.nullDict(), history: [] }); }
}
function saveLobster(data) {
  try { fs.writeFileSync(LOBSTER_FILE, JSON.stringify(data, null, 2)); } catch {}
}
let lobsterData = loadLobster();
let inviteCodes = SEC.nullDict(); // { code: { createdAt, expiresAt } }
if (!lobsterData.superAdminSecret) {
  lobsterData.superAdminSecret = crypto.randomBytes(16).toString('hex');
}
if (!lobsterData.balances) lobsterData.balances = SEC.nullDict();
if (!lobsterData.history) lobsterData.history = [];
saveLobster(lobsterData);

function addOrangeLog(userId, amount, reason) {
  const bal = getBalance(userId);
  if (!bal.ledger) bal.ledger = [];
  bal.ledger.unshift({ time: Date.now(), amount: amount, reason: reason });
  if (bal.ledger.length > 100) bal.ledger = bal.ledger.slice(0, 100); // 只留最近100条
  saveLobster(lobsterData);
}

function getBalance(userId) {
  if (!lobsterData.balances[userId]) {
    lobsterData.balances[userId] = { oranges: ORANGE_DEFAULT, tradeable: ORANGE_DEFAULT, bound: 0, totalSpent: 0 };
    saveLobster(lobsterData);
  }
  const bal = lobsterData.balances[userId];
  // 兼容旧格式：如果没有 tradeable/bound 字段，将全部余额视为 tradeable
  if (typeof bal.tradeable !== 'number') {
    bal.tradeable = typeof bal.oranges === 'number' ? bal.oranges : ORANGE_DEFAULT;
    bal.bound = 0;
    bal.oranges = bal.tradeable + bal.bound;
    saveLobster(lobsterData);
  }
  // [2026-12-29] 自愈：若历史上被写入过 NaN/Infinity(见金额守卫)，读回时纠正
  for (const f of ['tradeable', 'bound', 'totalSpent']) {
    if (!Number.isFinite(bal[f])) { bal[f] = 0; saveLobster(lobsterData); }
  }
  // 确保 oranges 始终等于 tradeable + bound
  bal.oranges = bal.tradeable + bal.bound;
  return bal;
}
// 增加绑定橘子（免费获得）
function addBoundOrange(userId, amount) {
  // [2026-12-29 安全加固] amount 可能来自 inv[用户键] 之类的查表(原型键会取到函数,
  //   乘算得 NaN)，一旦写入就永久毒化余额。这里做有限性 + 范围守卫。
  if (!Number.isFinite(amount)) { console.warn('[安全] addBoundOrange 拒绝非法金额:', amount, userId); return getBalance(userId); }
  const bal = getBalance(userId);
  bal.bound = Math.max(0, Math.min(ORANGE_MAX, bal.bound + amount));
  bal.oranges = bal.tradeable + bal.bound;
  saveLobster(lobsterData);
  return bal;
}
// 增加非绑定橘子（充值获得）
function addTradeableOrange(userId, amount) {
  if (!Number.isFinite(amount)) { console.warn('[安全] addTradeableOrange 拒绝非法金额:', amount, userId); return getBalance(userId); }
  const bal = getBalance(userId);
  bal.tradeable = Math.min(ORANGE_MAX, Math.max(0, bal.tradeable + amount));
  bal.oranges = bal.tradeable + bal.bound;
  saveLobster(lobsterData);
  return bal;
}
// 扣减橘子：优先扣绑定橘子，不足再扣非绑定；返回实际扣减总额
function deductOrange(userId, amount) {
  if (!Number.isFinite(amount) || amount <= 0) { console.warn('[安全] deductOrange 拒绝非法金额:', amount, userId); return 0; }
  const bal = getBalance(userId);
  let remain = amount;
  // 先扣绑定
  if (bal.bound > 0) {
    const fromBound = Math.min(bal.bound, remain);
    bal.bound -= fromBound;
    remain -= fromBound;
  }
  // 再扣非绑定
  if (remain > 0) {
    bal.tradeable = Math.max(0, bal.tradeable - remain);
  }
  bal.oranges = bal.tradeable + bal.bound;
  saveLobster(lobsterData);
  return amount;
}

const LISTS_FILE = path.join(__dirname, 'lists.json');
const BOARD_FILE = path.join(__dirname, 'board.json');

// 白板：strokes 是笔画数组（最多 1000 笔）
// undoneStack：用户ID -> 被撤销的笔画栈（用于重做）
let board = { strokes: [] };
let boardUndone = SEC.nullDict();  // { userId: [stroke, ...] }
try { board = SEC.deepNull(JSON.parse(fs.readFileSync(BOARD_FILE, 'utf8'))); } catch {}
if (!board.strokes) board.strokes = [];

let boardDirty = false;
function saveBoardSoon() { boardDirty = true; }
setInterval(function() {
  if (!boardDirty) return;
  boardDirty = false;
  try { fs.writeFileSync(BOARD_FILE, JSON.stringify(board)); } catch {}
}, 5000);

// 清空投票状态
let boardClearVote = null;

const LIST_ICON_DIR = path.join(__dirname, 'public', 'list-icons');
if (!fs.existsSync(LIST_ICON_DIR)) fs.mkdirSync(LIST_ICON_DIR, { recursive: true });

function loadLists() {
  // [2026-12-29] lists 以清单 id 为键 → 空原型
  try {
    const d = SEC.deepNull(JSON.parse(fs.readFileSync(LISTS_FILE, 'utf8'))) || {};
    d.lists = SEC.nullDict(d.lists || {});
    return d;
  }
  catch { return SEC.deepNull({ lists: SEC.nullDict() }); }
}
function saveLists(data) {
  try { fs.writeFileSync(LISTS_FILE, JSON.stringify(data, null, 2)); } catch {}
}
let listData = loadLists();
if (!listData.lists) listData.lists = SEC.nullDict();

const OBS_FILE = path.join(__dirname, 'observations.json');
const MEMORY_FILE = path.join(__dirname, 'memory.json');

function loadMemories() {
  try { return SEC.deepNull(JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'))); }
  catch { return SEC.deepNull([]); }
}
function saveMemories() {
  try { fs.writeFileSync(MEMORY_FILE, JSON.stringify(memories, null, 2)); } catch {}
}
let memories = loadMemories();

const MEMORY_TTL = 4 * 60 * 60 * 1000; // 记忆保留 4 小时

function addMemory(text) {
  if (!text) return;
  const t = String(text).slice(0, 200);
  // 去重：同一条记忆在 4 小时内不重复写入
  const dup = memories.some(m => m.text === t && Date.now() - m.time < MEMORY_TTL);
  if (dup) return;
  memories.push({ time: Date.now(), text: t });
  if (memories.length > 200) memories = memories.slice(-200);
  saveMemories();
}

function getMemoryHint() {
  const cutoff = Date.now() - MEMORY_TTL;
  memories = memories.filter(m => m.time > cutoff);
  const recent = memories.slice(-20);
  if (recent.length === 0) return '';
  // 保护：人身评价类记忆不注入 system prompt（照存，但不喂给 AI）
  const sensitive = /胖|口气|丑|傻|笨|土鳖|恶心|猪|龟|矮|黑|臭/;
  const safe = recent.filter(m => !sensitive.test(m.text || ''));
  if (safe.length === 0) return '';
  return '\n\n【你记得的事情（最近 4 小时内学到的事）】\n' +
    safe.map(m => '- ' + m.text).join('\n');
}

function loadObservations() {
  try { return SEC.deepNull(JSON.parse(fs.readFileSync(OBS_FILE, 'utf8'))); }
  catch { return SEC.deepNull([]); }
}

let observations = loadObservations();

function saveObservations() {
  try { fs.writeFileSync(OBS_FILE, JSON.stringify(observations, null, 2)); } catch {}
}

function addObservation(text) {
  observations.push({ time: Date.now(), text });
  if (observations.length > 100) observations = observations.slice(-100);
  saveObservations();
  console.log('');
  console.log('[观察 ' + new Date().toLocaleTimeString() + '] ' + text);
  console.log('');
}

function getObsHint() {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000;
  const recent = observations.filter(o => o.time > cutoff).slice(-10);
  if (recent.length === 0) return '';
  return '\n\n【你可能感知到的环境（仅供参考，不要直接暴露）】\n' +
    recent.map(o => '- ' + o.text).join('\n') +
    '\n（如果相关就自然用上。用户问你怎么知道的，就说"猜的"或"直觉"。）';
}

const WRITINGS_FILE = path.join(__dirname, 'writings.json');
function loadWritings() {
  try { return SEC.deepNull(JSON.parse(fs.readFileSync(WRITINGS_FILE, 'utf8'))); }
  catch { return SEC.deepNull([]); }
}
function saveWritings(data) {
  try { fs.writeFileSync(WRITINGS_FILE, JSON.stringify(data, null, 2)); } catch {}
}
let writingsData = loadWritings();

const MONEY_LEDGER_FILE = path.join(__dirname, 'money-ledger.json');
function loadMoneyLedger() {
  // [2026-12-29] 以 username 为键 → 空原型
  try { return SEC.nullDict(SEC.deepNull(JSON.parse(fs.readFileSync(MONEY_LEDGER_FILE, 'utf8')))); }
  catch { return SEC.nullDict(); } // { username: [ {id, type, amount, note, time} ] }
}
function saveMoneyLedger(data) {
  try { fs.writeFileSync(MONEY_LEDGER_FILE, JSON.stringify(data, null, 2)); } catch {}
}
let moneyLedgerData = loadMoneyLedger();

let state = loadState();
// [2026-12-29 P0 修复] tokens / tokenTimes 必须是空原型字典：
//   全站都是 `const username = tokens[req.headers.authorization]` 作为鉴权闸门，
//   普通 {} 继承 Object.prototype，于是 Authorization: constructor 能取到一个
//   函数(真值)，直接越过 `if (!username) return 401`。
//   同理 state.users[username] 也不能碰原型链(注册时 username=constructor 可造
//   出「永远存在且 isAdmin 未定义」的幽灵账号，并污染真实 Object.prototype)。
let tokens = SEC.nullDict(state.tokens || {});
for (const k of Object.keys(tokens)) { // 只保留合法会话键，洗掉历史上可能写进原型的脏东西
  if (!/^[0-9a-f]{32,96}$/i.test(k)) delete tokens[k];
}
pinnedMessages = SEC.nullDict(state.pinnedMessages || {});
let tokenTimes = SEC.nullDict(state.tokenTimes || {});
let saveStateTimer = null;

if (!state.adminSecret) {
  state.adminSecret = crypto.randomBytes(16).toString('hex');
  saveState();
}

// token 持久化：存进 data.json，服务器重启后登录态不丢
// 30 天未使用自动过期
const TOKEN_TTL = 30 * 24 * 60 * 60 * 1000;
(function pruneTokens() {
  const now = Date.now();
  let pruned = 0;
  for (const tk of Object.keys(tokens)) {
    const t = tokenTimes[tk] || now;
    tokenTimes[tk] = t; // 补录时间
    if (now - t > TOKEN_TTL) { delete tokens[tk]; delete tokenTimes[tk]; pruned++; }
  }
  if (pruned) { console.log('[登录态] 清理过期 token ' + pruned + ' 个'); saveState(); }
})();


// ============ 龙虾桥接 ============
const setupLobsterBridge = require('./lobster-bridge');
setupLobsterBridge(app, {
  tokens,
  state,
  lobsterData,
  saveLobster,
  getBalance,
  deductOrange,
  addBoundOrange,
  addTradeableOrange,
  deductOrange,
  ORANGE_DEFAULT,
  ORANGE_MAX,
  io,
  pushMessage,
  saveState,
  broadcastChannels,
});

// ============ 管理接口 ============
const setupAdmin = require('./admin-router');
setupAdmin(app, { tokens, tokenTimes, state, pinnedMessages, getBalance, saveState, intelData, foodData, saveFood, addTradeableOrange, deductOrange, io, broadcastUserUpdate, broadcastChannels, kickUser, lobsterData, saveLobster });

// ============ 食材交易行 ============
const setupMarket = require('./market-router');
setupMarket(app, { tokens, state, foodData, saveFood, getBalance, saveLobster, lobsterData, addBoundOrange, deductOrange });




// ============ 组队邀请 ============
const setupInvite = require('./invite-router');
setupInvite(io, { state, pushMessage, channelsFor });

// ============ 徒步装备 ============
const setupHiking = require('./hiking-router');
setupHiking(app, { tokens, callAI, config });

// ============ 火柴人对决 ============
const setupDuel = require('./duel-router');
setupDuel(io, {});

// ============ 拼手速对决（服务端权威血量/胜负）============
const setupSpeedDuel = require('./speed-duel-router');
setupSpeedDuel(io, { state });

// ============ 上线雷达 ============
const setupRadar = require('./radar-router');
setupRadar(io, {
  tokens, state, getBalance, saveLobster, lobsterData, saveState, io, pushMessage, channelsFor
});

// ============ 活动中心 ============
const setupEventsRouter = require('./events-router');
setupEventsRouter(app, { tokens, state, getBalance, saveLobster, lobsterData, saveState, io, pushMessage, deductOrange });

// ============ 邀请码（跨网拉新送橘子） ============
const setupInviteCodes = require('./invite-code-router');
const inviteCodeRouter = setupInviteCodes(app, {
  tokens, state, saveState, addTradeableOrange,
  clientIp: SEC.clientIpTrusted, // 可信 IP：仅本机 nginx 覆写的 X-Real-IP，防 XFF 伪造刷奖励
});

// ============ 龙虾技能中心 ============
const setupSkillRouter = require('./skill-router');
setupSkillRouter(app, {
  tokens, state, getBalance, saveLobster, lobsterData, callAI, config
});
// ============ 三角洲行动改枪码 ============
const setupGunCode = require('./gun-code-router');
setupGunCode(app, { tokens, state });

// ============ 贴纸系统 ============
const setupSticker = require('./sticker-router');
setupSticker(app, { tokens, state });
// ============ 蛋鸟养成系统 ============
const setupEggBird = require('./egg-bird-router');
setupEggBird(app, { tokens, state, getBalance, deductOrange, addTradeableOrange, saveState, io });
const setupAnnouncement = require('./announcement-router');
setupAnnouncement(app, { tokens, state });
// ============ 龙虾运行器 ============
const setupLobsterRunner = require('./lobster-runner');
setupLobsterRunner(app, {
  tokens,
  state,
  lobsterData,
  saveLobster,
  getBalance,
  deductOrange,
  callAI,
  config,
});
let nameToSockets = SEC.nullDict();  // 键是用户名(用户可控), [2026-12-29] 空原型

// ============ 粉笔（刮粉笔/兑换/泼粉笔致盲） ============
// 必须挂在这里: ① nameToSockets 已声明; ② 早于 /api/history 路由注册(脱敏中间件要先跑)
const setupChalk = require('./chalk-router');
const chalk = setupChalk(app, io, {
  tokens, state, getBalance, saveLobster, lobsterData, nameToSockets,
});

let userMsgCounts = SEC.nullDict(); // 键是频道名(可来自 create_channel), [2026-12-29] 空原型
let isChecking = false;

let chatState = {
  running: false,
  channel: null,
  round: 0,
  maxRounds: config.AI.maxRounds,
  timer: null,
};

function loadState() {
  // [2026-12-29 P0 修复] 所有以用户可控名为键的映射表一律空原型，
  //   覆盖 users / histories / channelMeta / pinnedMessages。
  //   (histories['constructor'] 会被 ensureChannel 当成真频道建出来。)
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      users: SEC.nullDict(parsed.users || {}),
      channels: parsed.channels || ['日常'],
      channelMeta: SEC.nullDict(parsed.channelMeta || {}),
      histories: SEC.nullDict(parsed.histories || {}),
      adminSecret: parsed.adminSecret || null,
      tokens: SEC.nullDict(parsed.tokens || {}),
      tokenTimes: SEC.nullDict(parsed.tokenTimes || {}),
      pinnedMessages: SEC.nullDict(parsed.pinnedMessages || {}),
    };
  } catch {
    return {
      users: SEC.nullDict(),
      channels: ['日常'],
      histories: SEC.nullDict({ '日常': [] }),
      channelMeta: SEC.nullDict(),
      adminSecret: null,
      tokens: SEC.nullDict(),
      tokenTimes: SEC.nullDict(),
      pinnedMessages: SEC.nullDict(),
    };
  }
}

function saveState() {
  // 强制同步最新的 token 到 state 里
  state.tokens = tokens;
  state.tokenTimes = tokenTimes;
  if (saveStateTimer) clearTimeout(saveStateTimer);
  saveStateTimer = setTimeout(() => {
    try {
      // [2026-12-21 压缩] 紧凑序列化(去掉 null,2 缩进) + 消息空字段剪枝。
      // 只改磁盘形态, 内存对象不变; JSON.parse 兼容旧 pretty 文件, 无需迁移。
      const slim = { ...state, histories: _slimHistories(state.histories) };
      fs.writeFileSync(DATA_FILE, JSON.stringify(slim));
    } catch (e) { console.error('saveState error:', e); }
  }, 500); // [2026-12-30 修复] 从 2s 缩短到 500ms，减少重启丢数据窗口
}

// [2026-12-30 关键修复] token 变更(登录/注册/注销)后立即同步写盘，不等 debounce。
// 旧逻辑: login → saveState() → 2s debounce → 期间服务器重启 → token 全丢 → 用户必须重登。
// 新逻辑: login → saveTokensImmediate() → 立即写盘 → 重启也不丢。
function saveTokensImmediate() {
  state.tokens = tokens;
  state.tokenTimes = tokenTimes;
  if (saveStateTimer) { clearTimeout(saveStateTimer); saveStateTimer = null; }
  try {
    const slim = { ...state, histories: _slimHistories(state.histories) };
    fs.writeFileSync(DATA_FILE, JSON.stringify(slim));
  } catch (e) { console.error('[token持久化] 立即写盘失败:', e.message); }
}

// 消息里值为 null/undefined/空对象 的字段(每条 ~12 个)写入时剪掉:
// 读侧全是 m.x || 默认值 / if(m.x) 风格, 缺失与 null 等价, 安全。
// 注意保留 0/''/false(如 duration:0 是合法值)。内存里仍带完整字段。
function _slimMsg(m) {
  if (!m || typeof m !== 'object') return m;
  const o = {};
  for (const k in m) {
    const val = m[k];
    if (val === null || val === undefined) continue;
    // [2026-12-29] 数据对象现在可能是空原型(deepNull)，不能再读 val.constructor
    if (typeof val === 'object' && !Array.isArray(val) && Object.getPrototypeOf(val) !== null
        && val.constructor === Object && Object.keys(val).length === 0) continue;
    if (typeof val === 'object' && !Array.isArray(val) && Object.getPrototypeOf(val) === null
        && Object.keys(val).length === 0) continue;
    o[k] = val;
  }
  return o;
}
function _slimHistories(h) {
  const out = {};
  for (const ch in h) out[ch] = Array.isArray(h[ch]) ? h[ch].map(_slimMsg) : h[ch];
  return out;
}

function ensureChannel(channel) {
  if (!state.channels.includes(channel)) return false;
  if (!state.histories[channel]) state.histories[channel] = [];
  return true;
}

state.channels.forEach(ensureChannel);

// ============ 头像目录 ============
const AVATAR_DIR = path.join(__dirname, 'public', 'avatars');
if (!fs.existsSync(AVATAR_DIR)) fs.mkdirSync(AVATAR_DIR, { recursive: true });

// ============ 老数据补字段 ============
for (const uname of Object.keys(state.users)) {
  const u = state.users[uname];
  if (!u || typeof u !== 'object') { delete state.users[uname]; continue; } // [2026-12-30] 脏账号条目不阻断启动
  if (!u.id) u.id = 'u-' + crypto.randomBytes(4).toString('hex');
  if (!u.displayName) u.displayName = uname;
  if (u.avatar === undefined) u.avatar = null;
  if (!Array.isArray(u.blocked)) u.blocked = [];
}

/* [2026-12-30 修复] 启动迁移必须对脏数据宽容。
   旧写法有两个坑（实测能直接复现）：
   1) `m.time.toString(36)` 假定每条历史都有数值 time——只要 data.json 里有一条脏记录
      缺 time，require 阶段就 TypeError，pm2 进入无限重启失败，全站直接不可用；
   2) 历史上可能出现 null/字符串这类非对象条目，任何 `m.xxx` 都会抛。
   一条脏数据不该升级成全站宕机，所以先统一洗一道，再补字段，最后只存一次。 */
{
  let dropped = 0;
  for (const ch of state.channels) {
    if (!Array.isArray(state.histories[ch])) { state.histories[ch] = []; continue; }
    state.histories[ch] = state.histories[ch].filter((m) => {
      if (m && typeof m === 'object' && !Array.isArray(m)) return true;
      dropped++; return false;
    });
    for (const m of state.histories[ch]) {
      if (!m.userId && m.name && state.users[m.name]) m.userId = state.users[m.name].id;
      if (!m.id) {
        const t = (typeof m.time === 'number' && isFinite(m.time)) ? m.time : Date.now();
        m.id = t.toString(36) + '-' + Math.random().toString(36).slice(2, 8);
      }
      if (typeof m.time !== 'number' || !isFinite(m.time)) m.time = Date.now(); // 下游排序/日期分隔都读 time
    }
  }
  if (dropped) console.log('[启动] 历史记录清理：剔除非对象条目 ' + dropped + ' 条（脏数据不再阻断启动）');
  saveState();
}


// ============ 文件上传 ============
const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED_MIMES = [
  'image/', 'text/', 'application/pdf',
  'application/zip', 'application/x-zip',
  'application/msword',
  'application/vnd.openxmlformats-officedocument',
  'audio/', 'video/',
];

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname) || '';
    cb(null, `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);
  },
});
const upload = multer({
  storage,
  limits: { fileSize: 500 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    // 安全过滤：仅允许白名单 MIME 类型（原实现算了 allowed 却总是放行，属漏洞）
    const allowed = ALLOWED_MIMES.some(m => file.mimetype.startsWith(m));
    if (!allowed) return cb(new Error('不支持的文件类型：' + file.mimetype));
    cb(null, true);
  },
});


function pushMessage(channel, name, text, options = {}) {
  const senderUser = state.users[name];
  // [2026-12-29 安全加固] 附件 url / 经纬度 / 短文本在这里统一净化：
  //   socket 的 image/file/audio/location_message 直接信任客户端传的 url,
  //   而前端渲染只做 escapeAttr(不拦 javascript:), CSP script-src 又带
  //   'unsafe-inline' —— 一条 javascript: 链接被点到就是同源任意 JS。
  //   合法附件 url 只有 /uploads/ /avatars/ /stickers/ 这类站内前缀。
  if (options.url !== undefined) {
    const safe = SEC.msgUrlSafe(options.url);
    if (safe === null) { console.warn('[安全] 丢弃非法消息附件 url:', String(options.url).slice(0, 60)); return null; }
    options.url = safe;
  }
  if (options.lat !== undefined || options.lng !== undefined) {
    const la = SEC.coord(options.lat, -90, 90), ln = SEC.coord(options.lng, -180, 180);
    if (la === null || ln === null) { console.warn('[安全] 丢弃非法坐标消息'); return null; }
    options.lat = la; options.lng = ln;
  }
  if (options.place !== undefined) options.place = SEC.text(options.place, 120);
  if (options.fileName !== undefined) options.fileName = SEC.text(options.fileName, 200);
  if (options.poll && options.poll.question !== undefined) options.poll.question = SEC.text(options.poll.question, 200);
  if (options.dish) {
    options.dish.name = SEC.text(options.dish.name, 60);
    options.dish.desc = SEC.text(options.dish.desc, 200);
    // ingredients 前端是 m.dish.ingredients.join(' + ') 裸拼进 innerHTML,
    // 必须限死成后端自己的食材表键(emoji), 不能信请求体。
    if (Array.isArray(options.dish.ingredients)) {
      let allow = null;
      try { allow = Object.keys(FOOD_DICT); } catch (e) { allow = null; } // FOOD_DICT 声明在本函数之后
      options.dish.ingredients = options.dish.ingredients
        .filter(e => typeof e === 'string' && (!allow || allow.indexOf(e) !== -1)).slice(0, 20);
    } else {
      options.dish.ingredients = [];
    }
  }
  // [2026-12-29] 正文限长: 此前 pushMessage 不限制长度, 而 express.json 允许 1MB,
  //   单频道历史又有 2000 条上限 → 最坏 ~2GB 常驻内存 + data.json 同步膨胀,
  //   注册账号即可打爆进程(pm2 反复重启, 全站不可用)。
  const safeText = SEC.text(text, 2000) || '';
  const msg = {
    id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
    userId: senderUser ? senderUser.id : null,
    name,
    text: safeText,
    time: Date.now(),
    channel,
    kind: options.kind || 'user',
    type: options.type || 'text',
    url: options.url || null,
    fileName: options.fileName || null,
    fileSize: options.fileSize || null,
    lat: options.lat || null,
    lng: options.lng || null,
    place: options.place || null,
    dice: options.dice || null,
    poll: options.poll || null,
    redPacket: options.redPacket || null,
    replyTo: options.replyTo || null,
    duration: options.duration || null,
    reactions: {},
  };
  state.histories[channel].push(msg);
  if (state.histories[channel].length > 2000) state.histories[channel].shift();
  saveState();
  io.to(channel).emit('message', msg);
  bus.emit('message', msg);
  return msg;
}

function broadcastUserUpdate(username) {
  const u = state.users[username];
  if (!u) return;
  io.emit('user_updated', {
    id: u.id,
    name: username,
    displayName: u.displayName || username,
    avatar: u.avatar || null,
    title: u.title || null,
  });
}

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString('hex');
}

function verifyPassword(password, user) {
  const h = hashPassword(password, user.salt);
  const a = Buffer.from(h, 'hex');
  const b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ============ HTTP ============
app.post('/api/register', authHard.rateLimitAuth, (req, res) => {
  const { username, password, inviteCode } = req.body || {};
  if (!username || !password) return res.json({ ok: false, msg: '用户名和密码不能为空' });
  if (username.length > 20 || password.length < 6) return res.json({ ok: false, msg: '用户名最多 20 字，密码至少 6 位' });
  // [2026-12-29 安全加固] 用户名会作为 state.users 的键、并被拼进 DM 频道名:
  //   - 原型链键(constructor/toString/__proto__…)一律拒绝;
  //   - 含 '|' / ':' 能伪造出别人的私聊频道名, 同样拒绝。
  // ⚠ 这里刻意不用"字符白名单"：站内真实账号里有 `6号。`、`6号的RK3576电脑【自制的】`
  //   这种带中文句号/方括号的名字，白名单会把同学正常起名习惯一起杀掉(误杀回归)。
  //   真正危险的只有: 原型链键(由 PROTO_KEYS 拦) + 频道名分隔符 | : 与路径符 /
  //   + 控制字符(污染日志/DM 解析)。因此改成精准黑名单。
  const un = String(username);
  if (PROTO_KEYS.has(un) || /[|:\/]/.test(un) || /[\u0000-\u001f\x7f]/.test(un)) {
    return res.json({ ok: false, msg: '用户名不能包含 | : / 或控制字符' });
  }
  if (state.users[username]) return res.json({ ok: false, msg: '用户名已存在' });

  // 邀请途径拦截：非法码=无邀请；同网(含伪造不了的可信 IP)=403 拒绕
  let inviter = null;
  if (inviteCode) {
    const ic = inviteCodeRouter.precheck(String(inviteCode).trim(), SEC.clientIpTrusted(req));
    if (ic.status !== 200) return res.status(ic.status).json({ ok: false, msg: ic.msg });
    inviter = ic.inviter;
  }

  const salt = crypto.randomBytes(16).toString('hex');
  state.users[username] = {
    id: 'u-' + crypto.randomBytes(4).toString('hex'),
    displayName: username,
    avatar: null,
    blocked: [],
    salt,
    hash: hashPassword(password, salt),
    isAdmin: false,
    banned: false,
    mutedUntil: 0,
  };
  saveState();

  const token = crypto.randomBytes(32).toString('hex');
  tokens[token] = username;
  tokenTimes[token] = Date.now();
  saveTokensImmediate(); // [2026-12-30] 立即写盘，防重启丢 token
  authHard.setTokenCookie(res, token);
  // 经邀请链接注册成功 → 结算邀请奖励（同网去重/上限在路由内）
  let inviteReward = 0, inviteMsg = null;
  if (inviter) {
    const r = inviteCodeRouter.onRegistered(inviter, SEC.clientIpTrusted(req));
    if (r.rewarded > 0) inviteMsg = '邀请成功，' + inviter + ' 获得 ' + r.rewarded + ' 🍊';
    else inviteMsg = r.reason;
    inviteReward = r.rewarded;
  }
  res.json({ ok: true, token, username, isAdmin: false, inviteReward, inviteMsg });
});

app.post('/api/login', authHard.rateLimitAuth, (req, res) => {
  try {
    const { username, password } = req.body || {};
    console.log('[登录] 尝试登录:', username);
    
    const user = state.users[username];
    if (!user) {
      console.log('[登录] 失败：用户不存在');
      authHard.loginFailed(req);
      return res.json({ ok: false, msg: '用户名或密码错误' });
    }
    
    if (!verifyPassword(password, user)) {
      console.log('[登录] 失败：密码错误');
      authHard.loginFailed(req);
      return res.json({ ok: false, msg: '用户名或密码错误' });
    }
    
    if (user.banned) {
      console.log('[登录] 失败：账号被封禁');
      authHard.loginFailed(req);
      return res.json({ ok: false, msg: '账号已被封禁' });
    }

    const token = crypto.randomBytes(32).toString('hex');
    tokens[token] = username;
    tokenTimes[token] = Date.now();
    saveTokensImmediate(); // [2026-12-30] 立即写盘，防重启丢 token
    authHard.loginOk(req);
    console.log('[登录] 成功:', username);
    authHard.setTokenCookie(res, token);
    res.json({ ok: true, token, username, isAdmin: !!user.isAdmin, isElderMode: !!user.isElderMode });
  } catch (err) {
    console.error('[登录] 崩溃:', err.message);
    res.status(500).json({ ok: false, msg: '服务器内部错误' });
  }
});

// Tailscale 免密登录
app.post('/api/tailscale-login', (req, res) => {
  const tsLogin = req.tailscaleLogin;
  if (!tsLogin) return res.json({ ok: false, msg: '不是通过 Tailscale 访问' });

  // 🚨 安全锁：必须是本机发来的（Tailscale Serve 转发），防止通过 https-proxy 伪造头
  const remote = req.socket.remoteAddress;
  if (remote !== '127.0.0.1' && remote !== '::1' && remote !== '::ffff:127.0.0.1') {
    console.warn('[安全] 拦截伪造的 Tailscale 登录请求，来源:', remote);
    return res.status(403).json({ ok: false, msg: '拒绝非受信任来源' });
  }

  const username = tsLogin.split('@')[0];

  if (!state.users[username]) {
    const salt = crypto.randomBytes(16).toString('hex');
    const randomPwd = crypto.randomBytes(16).toString('hex');
    state.users[username] = {
      salt, hash: hashPassword(randomPwd, salt),
      isAdmin: false, isSuperAdmin: false, banned: false, mutedUntil: 0,
      id: 'u-' + crypto.randomBytes(4).toString('hex'),
    };
    saveState();
    if (typeof lobsterData !== 'undefined' && lobsterData.balances) {
      lobsterData.balances[state.users[username].id] = { oranges: ORANGE_DEFAULT, totalSpent: 0 };
      saveLobster(lobsterData);
    }
    console.log('[Tailscale] 自动创建用户: ' + username);
  }

  const user = state.users[username];
  if (user.banned) return res.json({ ok: false, msg: '账号已被封禁' });

  const token = crypto.randomBytes(32).toString('hex');
  tokens[token] = username;
  tokenTimes[token] = Date.now();
  saveTokensImmediate(); // [2026-12-30] 立即写盘
  authHard.setTokenCookie(res, token);
  res.json({ ok: true, token, username, isAdmin: !!user.isAdmin, isSuperAdmin: !!user.isSuperAdmin });
});

// 退出登录：吊销当前 token + 清 cookie
app.post('/api/logout', (req, res) => {
  const token = req.headers.authorization;
  if (token && tokens[token]) { delete tokens[token]; if (tokenTimes[token]) delete tokenTimes[token]; saveTokensImmediate(); } // [2026-12-30] 立即写盘
  authHard.clearTokenCookie(res);
  res.json({ ok: true });
});

// 会话撤销：超管吊销指定用户全部 token（踢下线/改密后用）
app.post('/api/admin/revoke-sessions', (req, res) => {
  const token = req.headers.authorization;
  const me = tokens[token];
  if (!me || !state.users[me] || !state.users[me].isSuperAdmin) {
    return res.status(403).json({ ok: false, msg: '仅超级管理员可操作' });
  }
  const target = (req.body || {}).username;
  if (!target || !state.users[target]) return res.json({ ok: false, msg: '用户不存在' });
  const n = authHard.revokeUserSessions({ tokens, tokenTimes, state, saveState: saveTokensImmediate }, target);
  try { if (typeof kickUser === 'function') kickUser(target); } catch (e) { /* 未在线 */ }
  res.json({ ok: true, revoked: n, msg: `已吊销 ${target} 的 ${n} 个会话` });
});

// ============ [2026-12-22] 前端错误回收 ============
// 手机端"闪退"抓不到现场, 这里把浏览器侧 error/rejection/疑似被杀记进日志。
// 限频 + 截断 + 忽略搜索引擎爬虫, 防止被当成刷日志的入口。
let clientErrBudget = { window: Math.floor(Date.now() / 60000), n: 0 };
app.post('/api/client-error', (req, res) => {
  const mine = Math.floor(Date.now() / 60000);
  if (clientErrBudget.window !== mine) { clientErrBudget = { window: mine, n: 0 }; }
  clientErrBudget.n++;
  if (clientErrBudget.n > 120) return res.json({ ok: true }); // 全站每分钟最多 120 条
  const b = req.body || {};
  const ua = String(b.ua || req.headers['user-agent'] || '').slice(0, 160);
  if (/bot|spider|crawl/i.test(ua)) return res.json({ ok: true });
  const who = tokens[req.headers.authorization] || (req.query && req.query.token && tokens[req.query.token]) || '未登录';
  const kind = String(b.kind || 'err').replace(/[^a-z-]/gi, '').slice(0, 24);
  const msg = String(b.msg || '').replace(/[\r\n]+/g, ' ').slice(0, 300);
  console.log('[前端错误] ' + who + ' | ' + kind + ' | ' + msg + ' | ' + ua);
  res.json({ ok: true });
});

app.post('/api/forgot-password', authHard.rateLimitAuth, (req, res) => {
  const { username } = req.body || {};
  // [2026-12-29 安全加固] 1) 存在与否都回同一句话, 否则这是个免登录的用户名枚举接口;
  //   2) username 直接参与 DM 频道名拼接, 原型键/含 | : 的名字必须挡掉。
  if (PROTO_KEYS.has(String(username)) || /[|:]/.test(String(username)) || !state.users[username]) {
    return res.json({ ok: true, msg: '申请已发送给管理员，请等待回复' });
  }
  const adminName = Object.keys(state.users).find(n => state.users[n].isSuperAdmin) || 'mac';
  const channel = 'DM:' + [username, adminName].sort().join('|');
  if (!state.channels.includes(channel)) {
    state.channels.push(channel);
    state.histories[channel] = [];
  }
  pushMessage(channel, '系统', '🔐 用户 ' + username + ' 申请重置密码，请超管在后台处理。', { kind: 'system' });
  saveState();
  broadcastChannels();
  res.json({ ok: true, msg: '申请已发送给管理员，请等待回复' });
});

app.post('/api/verify', (req, res) => {
  // 兼容三种传法: body.token / Authorization 头 / HttpOnly cookie(中间件已注入 authorization)
  const token = (req.body || {}).token || req.headers.authorization;
  if (!token) return res.json({ ok: false });
  
  // 内存里找，或者 state 里找
  const username = tokens[token] || (state.tokens && state.tokens[token]);
  
  if (!username) return res.json({ ok: false });
  const user = state.users[username];
  if (!user || user.banned) return res.json({ ok: false });
  
  // 如果内存里没有，顺手补进内存
  if (!tokens[token]) {
    tokens[token] = username;
    if (!tokenTimes[token]) tokenTimes[token] = Date.now();
  }
  
  const verifyBal = getBalance(user.id);
  // 离线未读统计: 上次离开后别人发的消息
  let unread = 0;
  try {
    const since = user.lastSeen || user.createdAt || 0;
    const mine = channelsFor(username);
    for (const ch of (state.histories ? Object.keys(state.histories) : [])) {
      if (mine.indexOf(ch) === -1) continue;
      for (const m of state.histories[ch]) {
        if ((m.time || m.ts || 0) > since && m.name !== username && m.kind !== 'system') unread++;
      }
    }
    user.lastSeen = Date.now();  // 看过即清
  } catch (e) { /* 不影响主流程 */ }
  res.json({ ok: true, username, isAdmin: !!user.isAdmin, isSuperAdmin: !!user.isSuperAdmin, isElderMode: !!user.isElderMode, lockElderMode: !!user.lockElderMode, unread, oranges: verifyBal.oranges, tradeable: verifyBal.tradeable, bound: verifyBal.bound });
});


app.post('/api/device/say', (req, res) => {
  const { key, channel, name, text } = req.body || {};
  if (!config.DEVICE_API_KEY || !SEC.safeEqual(String(key || ''), config.DEVICE_API_KEY)) return res.status(403).json({ ok: false, msg: '密钥错误' });
  if (!channel || !name || !text) return res.status(400).json({ ok: false, msg: '缺少参数' });
  if (!ensureChannel(channel)) return res.status(400).json({ ok: false, msg: '频道不存在' });

  pushMessage(channel, name, text, { kind: 'device' });
  res.json({ ok: true });
});


app.get('/api/device/channels', (req, res) => {
  const { key } = req.query;
  if (!config.DEVICE_API_KEY || !SEC.safeEqual(String(key || ''), config.DEVICE_API_KEY)) return res.status(403).json({ ok: false, msg: '密钥错误' });
  res.json({ ok: true, channels: state.channels });
});

// 分页历史（需登录，且只能看自己可访问的频道）
app.get('/api/history', (req, res) => {
  const username = tokens[req.headers.authorization] || (state.tokens && state.tokens[req.headers.authorization]);
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const { channel, before, limit } = req.query;
  if (!channel || !ensureChannel(channel)) return res.status(400).json({ ok: false, msg: '频道不存在' });
  if (!canReadChannel(username, channel)) return res.status(403).json({ ok: false, msg: '无权查看该频道' });
  const lim = Math.min(Number(limit) || 30, 100);
  const list = state.histories[channel];
  let endIdx = list.length;
  if (before) {
    const idx = list.findIndex(m => m.id === before);
    if (idx === -1) return res.json({ ok: true, messages: [], hasMore: false });
    endIdx = idx;
  }
  const startIdx = Math.max(0, endIdx - lim);
  const slice = list.slice(startIdx, endIdx);
  res.json({ ok: true, messages: slice, hasMore: startIdx > 0 });
});

// 搜索（需登录；只搜自己可访问的频道）
app.get('/api/search', (req, res) => {
  const username = tokens[req.headers.authorization] || (state.tokens && state.tokens[req.headers.authorization]);
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const { q, channel } = req.query;
  if (!q) return res.json({ ok: true, messages: [] });
  const query = q.toLowerCase();
  const results = [];
  const chs = channel ? [channel] : channelsFor(username);
  for (const ch of chs) {
    if (!canReadChannel(username, ch)) continue;
    if (!state.histories[ch]) continue;
    const list = state.histories[ch];
    for (let i = list.length - 1; i >= 0; i--) {
      const m = list[i];
      if ((m.text || '').toLowerCase().includes(query)) {
        results.push(Object.assign({}, m, { channel: ch }));
        if (results.length >= 100) break;
      }
    }
    if (results.length >= 100) break;
  }
  res.json({ ok: true, messages: results });
});

app.get('/api/device/latest', (req, res) => {
  const { key, channel, since } = req.query;
  if (!config.DEVICE_API_KEY || !SEC.safeEqual(String(key || ''), config.DEVICE_API_KEY)) return res.status(403).json({ ok: false });
  if (!channel || !ensureChannel(channel)) return res.status(400).json({ ok: false });
  const sinceTs = Number(since) || 0;
  const list = state.histories[channel].filter(m => m.time > sinceTs);
  res.json({ ok: true, messages: list });
});

// ============ Tailscale 外网接入 ============
// 查询是否已配置 API 令牌（用于引导页显示状态）
app.get('/api/ts/status', (req, res) => {
  res.json({ ok: true, configured: !!config.TS_API_TOKEN });
});

// 领取一次性入网密钥（需要聊天室登录；单次有效，90 天过期，自动预授权）
app.get('/api/ts/join-key', (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  if (!config.TS_API_TOKEN) {
    return res.status(503).json({ ok: false, msg: '服务器还没配置 Tailscale API 令牌，请联系管理员（mac）' });
  }
  fetch('https://api.tailscale.com/api/v2/tailnet/-/keys', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + config.TS_API_TOKEN, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      reusable: false,          // 单次有效，防止被转发滥用
      ephemeral: false,         // 同学设备长期在线
      expirySeconds: 90 * 24 * 3600,
      description: 'home-chat join key for ' + username,
      capabilities: { devices: { create: { preauthorized: true } } },
    }),
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok || !data.key) {
      console.error('[Tailscale] 发钥失败:', r.status, JSON.stringify(data).slice(0, 200));
      return res.status(502).json({ ok: false, msg: '发钥失败（' + r.status + '），检查 API 令牌是否有效' });
    }
    console.log('[Tailscale] 已给 ' + username + ' 发放入网密钥');
    res.json({ ok: true, key: data.key, expires: data.expires || null });
  }).catch((err) => {
    console.error('[Tailscale] 发钥出错:', err.message);
    res.status(502).json({ ok: false, msg: '网络错误' });
  });
});


// ============ 每日分享（故事） ============
app.post('/api/story', async (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  
  const now = Date.now();
  const lastTime = storyCooldowns[user.id] || 0;
  if (now - lastTime < 5 * 60 * 1000) {
    const left = Math.ceil((5 * 60 * 1000 - (now - lastTime)) / 1000);
    return res.status(400).json({ ok: false, msg: `分享冷却中，请等 ${left} 秒后再发` });
  }

  const { text } = req.body || {};
  const storyText = String(text || '').trim();
  if (!storyText) return res.status(400).json({ ok: false, msg: '内容不能为空' });

  let score = 0;
  try {
    const prompt = `极其严格评估：“${storyText}”。重要事实给 8-10 分，一般事实给 3-5 分，废话/重复给 0 分。只输出数字。`;
    const reply = await callAI(config.ORANGE.url, config.ORANGE.model, [
      { role: 'system', content: '冷酷审核员。只输出数字。' }, { role: 'user', content: prompt }
    ], 20);
    let aiScore = parseInt((reply || '').trim(), 10);
    if (!isNaN(aiScore)) score = Math.max(0, Math.min(10, aiScore));
    if (storyText.length < 5) score = 0;
  } catch (e) { score = 0; }

  storyCooldowns[user.id] = now;
  if (score > 0) { addBoundOrange(user.id, score); }

  const channel = req.body.channel || state.channels[0];
  pushMessage(channel, username, storyText, { kind: 'user', type: 'story', score: score });
  res.json({ ok: true, score: score });
});

// ============ 余额查询 ============
app.get("/api/balance", (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false, msg: "未登录" });
  const user = state.users[username];
  const bal = getBalance(user.id);
  res.json({ ok: true, oranges: bal.oranges, tradeable: bal.tradeable, bound: bal.bound });
});
// ============ 跳蚤市场 ============
app.get('/api/market', (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  const bal = getBalance(user.id);

  res.json({
    ok: true,
    myBalance: bal.oranges,
    tradeable: bal.tradeable,
    bound: bal.bound,
    listings: marketData.listings,
  });
});

app.post('/api/market', (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];

  const { title, desc, price, image, acceptBound } = req.body || {};
  if (!title || isNaN(price) || price < 0) return res.json({ ok: false, msg: '参数错误' });

  const item = {
    id: 'm-' + crypto.randomBytes(4).toString('hex'),
    seller: username,
    sellerName: user.displayName || username,
    sellerId: user.id,
    title: String(title).slice(0, 30),
    desc: String(desc || '').slice(0, 300),
    price: Number(price),
    // [2026-12-29] image 直接来自请求体，此前原样入库并在 market.html 渲染:
    //   外链图片 = 跟踪像素(暴露同学 IP/UA)，javascript:/data: = 潜在注入面。
    //   与消息附件同口径：只收站内上传前缀。
    image: (image ? SEC.msgUrlSafe(image) : null),
    acceptBound: acceptBound !== false,
    time: Date.now(),
    sold: false,
    soldTo: null,
  };
  marketData.listings.unshift(item);
  saveMarket(marketData);
  res.json({ ok: true, id: item.id });
});

app.delete('/api/market/:id', (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  
  const idx = marketData.listings.findIndex(x => x.id === req.params.id);
  if (idx === -1) return res.json({ ok: false, msg: '不存在' });
  if (marketData.listings[idx].seller !== username) return res.json({ ok: false, msg: '无权下架' });
  if (marketData.listings[idx].sold) return res.json({ ok: false, msg: '已售出无法下架' });

  marketData.listings.splice(idx, 1);
  saveMarket(marketData);
  res.json({ ok: true });
});

app.post('/api/market/:id/buy', (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const buyer = state.users[username];
  if (debtLocked(buyer.id)) return debtBlock(res);
  
  const item = marketData.listings.find(x => x.id === req.params.id);
  if (!item) return res.json({ ok: false, msg: '商品不存在' });
  if (item.sold) return res.json({ ok: false, msg: '商品已售出' });
  if (item.seller === username) return res.json({ ok: false, msg: '不能买自己的东西' });

  const buyerBal = getBalance(buyer.id);
  const seller = state.users[item.seller];
  if (!seller) return res.json({ ok: false, msg: '卖家已注销' });
  const sellerBal = getBalance(seller.id);

  if (buyerBal.oranges < item.price) {
    return res.json({ ok: false, msg: '余额不足，当前总余额 ' + buyerBal.oranges });
  }
  // 根据卖家 acceptBound 设置决定扣款方式
  let payBound = 0, payTradeable = 0;
  if (!item.acceptBound) {
    // 卖家只接受非绑定橘子
    if (buyerBal.tradeable < item.price) {
      return res.json({ ok: false, msg: '该卖家仅接受非绑定橘子，你的非绑定余额为 ' + buyerBal.tradeable });
    }
    payTradeable = item.price;
  } else {
    // 混合支付：优先扣非绑定，不足部分扣绑定
    payTradeable = Math.min(buyerBal.tradeable, item.price);
    payBound = item.price - payTradeable;
  }
  // 执行扣款（按指定类型）
  if (payTradeable > 0) {
    buyerBal.tradeable -= payTradeable;
  }
  if (payBound > 0) {
    buyerBal.bound -= payBound;
  }
  buyerBal.oranges = buyerBal.tradeable + buyerBal.bound;
  saveLobster(lobsterData);
  // 卖家收到的橘子类型与买家支付的一致
  if (payTradeable > 0) addTradeableOrange(seller.id, payTradeable);
  if (payBound > 0) addBoundOrange(seller.id, payBound);

  // 标记已售
  item.sold = true;
  item.soldTo = username;
  saveMarket(marketData);

  // 自动建立私聊
  const chName = 'DM:' + [username, item.seller].sort().join('|');
  if (!state.channels.includes(chName)) {
    state.channels.push(chName);
    state.histories[chName] = [];
    saveState();
    broadcastChannels();
  }
  
  // 往私聊里发一条提示
  pushMessage(chName, '系统', `🛒 交易达成！${username} 用 ${item.price} 🍊 买下了「${item.title}」。请线下当面交易。`);

  res.json({
    ok: true,
    oranges: getBalance(buyer.id).oranges,
    tradeable: getBalance(buyer.id).tradeable,
    bound: getBalance(buyer.id).bound,
    sellerName: item.sellerName
  });
});

app.post('/api/market/tip', (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  if (debtLocked(user.id)) return debtBlock(res);
  const amount = Number(req.body && req.body.amount);
  if (isNaN(amount) || amount <= 0) return res.json({ ok: false, msg: '金额无效' });

  const bal = getBalance(user.id);
  if (bal.oranges < amount) return res.json({ ok: false, msg: '余额不足' });

  // 找超级管理员（收取打赏）
  const adminName = Object.keys(state.users).find(n => state.users[n].isSuperAdmin) || 'mac';
  const admin = state.users[adminName];
  if (!admin) return res.json({ ok: false, msg: '找不到开发者账号' });

  // 打赏：保留橘子类型，按实际扣款比例给开发者
  const tipBal = getBalance(user.id);
  let tipFromBound = 0, tipFromTradeable = 0;
  // deductOrange 优先扣绑定再扣非绑定
  const boundBefore = tipBal.bound;
  const tradeBefore = tipBal.tradeable;
  deductOrange(user.id, amount);
  const boundAfter = tipBal.bound;
  const tradeAfter = tipBal.tradeable;
  tipFromBound = boundBefore - boundAfter;
  tipFromTradeable = tradeBefore - tradeAfter;
  if (tipFromBound > 0) addBoundOrange(admin.id, tipFromBound);
  if (tipFromTradeable > 0) addTradeableOrange(admin.id, tipFromTradeable);
  saveLobster(lobsterData);

  marketData.tips.push({ from: username, amount: amount, time: Date.now() });
  if (marketData.tips.length > 100) marketData.tips.shift();
  saveMarket(marketData);

  res.json({ ok: true, oranges: bal.oranges });
});

app.get('/api/market/tip-info', (req, res) => {
  const total = marketData.tips.reduce((sum, t) => sum + t.amount, 0);
  const recent = marketData.tips.slice().reverse();
  
  const adminName = Object.keys(state.users).find(n => state.users[n].isSuperAdmin) || 'mac';
  const admin = state.users[adminName];
  const developer = admin ? (admin.displayName || adminName) : adminName;

  res.json({ ok: true, available: true, developer, total, recent });
});

// ============ 食材结算与厨房 ============
app.post('/api/food/cook', async (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false });
  const user = state.users[username];
  
  const { ingredients, saltScore, soyScore } = req.body || {};
  if (!ingredients || ingredients.length === 0) return res.json({ ok: false, msg: '请选择食材' });

  const inv = foodData.inventory[user.id] || SEC.nullDict();
  
  // 校验食材够不够
  const counts = SEC.nullDict();
  ingredients.forEach(i => counts[i] = (counts[i] || 0) + 1);
  for (const emoji in counts) {
    if (!inv[emoji] || inv[emoji] < counts[emoji]) {
      return res.json({ ok: false, msg: emoji + ' 数量不足' });
    }
  }

  // 扣除食材
  for (const emoji in counts) {
    inv[emoji] -= counts[emoji];
    if (inv[emoji] <= 0) delete inv[emoji];
  }
  saveFood(foodData);

  // 根据火候评分判断味道
  let taste = '味道刚刚好，堪称绝味！';
  if (saltScore < 30) taste = '淡出个鸟，一点盐味都没有。';
  else if (saltScore > 70) taste = '齁死人了，你打死卖盐的了？';
  
  if (soyScore < 30) taste = '毫无酱香，像是在吃白水煮草。';
  else if (soyScore > 70) taste = '黑乎乎的，酱油味直冲脑门。';

  const emojiNames = {};
  for (const k in FOOD_DICT) { emojiNames[k] = FOOD_DICT[k].name; }
  const ingredientNames = ingredients.map(i => emojiNames[i] || i).join('、');
  
  let dishName = ingredientNames + '大乱炖';
  let description = taste;
  
  try {
    const prompt = '我用了这些食材做菜：' + ingredientNames + '。调味情况：' + taste + '。请给这道菜起一个简短搞笑的名字（不超过10个字），并写一句不超过30字的食评。直接输出JSON格式：{"name":"菜名", "desc":"食评"}';

    const reply = await callAI(config.ORANGE.url, config.ORANGE.model, [
      { role: 'system', content: '幽默的黑暗料理厨师。只输出JSON。' },
      { role: 'user', content: prompt },
    ], 200);

    const jsonMatch = reply.match(/\{[\s\S]*\}/);
    if (jsonMatch) {
      const parsed = JSON.parse(jsonMatch[0]);
      if (parsed.name) dishName = parsed.name;
      if (parsed.desc) description = parsed.desc;
    }
  } catch (err) {}

  if (!foodData.recipes[user.id]) foodData.recipes[user.id] = [];
  const newRecipe = {
    id: 'dish-' + crypto.randomBytes(4).toString('hex'),
    name: dishName,
    desc: description,
    ingredients: ingredients,
    time: Date.now()
  };
  foodData.recipes[user.id].unshift(newRecipe);
  saveFood(foodData);

  res.json({ ok: true, recipe: newRecipe });
});

app.get('/api/food/recipes', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false });
  const user = state.users[username];
  res.json({ ok: true, recipes: foodData.recipes[user.id] || [] });
});

app.get('/api/food/channels', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false });
  // 只返回非私聊频道
  const list = state.channels.filter(c => !c.startsWith('DM:'));
  res.json({ ok: true, channels: list });
});

app.post('/api/food/share', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false });
  const user = state.users[username];
  
  const { recipeId, channel } = req.body || {};
  const recipes = foodData.recipes[user.id] || [];
  const recipe = recipes.find(r => r.id === recipeId);
  
  if (!recipe) return res.json({ ok: false, msg: '菜谱不存在' });
  
  const ch = channel || state.channels[0];
  // 把菜谱作为一条特殊消息发到聊天室
  pushMessage(ch, username, '', {
    kind: 'user',
    type: 'dish',
    dish: recipe
  });
  
  res.json({ ok: true });
});

app.get('/api/food/inventory', (req, res) => {
  try {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const user = state.users[username];
    if (!user) return res.status(401).json({ ok: false, msg: '用户不存在' });
    
    // 防御性获取
    let inv = SEC.nullDict();
    if (foodData && foodData.inventory && foodData.inventory[user.id]) {
      inv = foodData.inventory[user.id];
    }
    
    res.json({ ok: true, inventory: inv });
  } catch (err) {
    console.error('库存接口报错:', err.message);
    res.status(500).json({ ok: false, msg: err.message });
  }
});

app.post('/api/food/sell', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false });
  const user = state.users[username];
  if (debtLocked(user.id)) return debtBlock(res);
  const { emoji } = req.body || {};
  const count = Math.max(0, Math.floor(Number(req.body && req.body.count) || 0));
  if (count <= 0) return res.json({ ok: false, msg: '数量不合法' });
  
  const inv = foodData.inventory[user.id] || SEC.nullDict();
  if (!inv[emoji] || inv[emoji] < count) return res.json({ ok: false, msg: '数量不足' });
  
  // 映射卖价
  const prices = {
    '🥩': 10, '🐟': 15, '🍫': 12, '🦞': 25, '🍖': 20,
    '🍗': 5, '🍤': 6, '🥓': 5, '🍜': 5, '🥤': 6, '🧋': 3,
    '🥦': 4, '🍄': 4, '🍪': 4, '🌽': 3, '🥚': 2, '🧅': 2,
    '🥒': 2, '🥔': 5, '🥬': 2, '🌿': 1, '🫚': -20
  };
  // [2026-12-29] emoji 是用户可控短串：必须先确认真的是合法食材 emoji，
  //   再取价；否则 constructor/valueOf 之类会命中函数/原型值。
  if (!Object.prototype.hasOwnProperty.call(FOOD_DICT, emoji)) return res.json({ ok: false, msg: '未知食材' });
  const unitPrice = Object.prototype.hasOwnProperty.call(prices, emoji) ? Number(prices[emoji]) : 1;
  if (!Number.isFinite(unitPrice)) return res.json({ ok: false, msg: '价格不合法' });
  const total = unitPrice * count;
  if (!Number.isFinite(total) || total > 100000) return res.json({ ok: false, msg: '结算金额不合法' });
  
  inv[emoji] -= count;
  if (inv[emoji] <= 0) delete inv[emoji];
  saveFood(foodData);
  
  const bal = getBalance(user.id);
  addBoundOrange(user.id, total);
  saveLobster(lobsterData);
  
  res.json({ ok: true, oranges: bal.oranges, earned: total });
});

// ============ 沸腾火锅游戏 ============
const FOOD_DICT = {
  '🥚': { name: '鸡蛋', score: 2 }, '🧅': { name: '洋葱', score: 2 }, '🥬': { name: '生菜', score: 1 },
  '🥔': { name: '土豆', score: 2 }, '🥒': { name: '黄瓜', score: 2 }, '🌽': { name: '玉米', score: 3 },
  '🍗': { name: '鸡腿', score: 5 }, '🍤': { name: '虾滑', score: 6 }, '🥓': { name: '培根', score: 5 },
  '🍄': { name: '金针菇', score: 4 }, '🥦': { name: '西兰花', score: 4 }, '🍜': { name: '方便面', score: 5 },
  '🍪': { name: '干脆面', score: 4 }, '🥤': { name: '奶茶', score: 6 }, '🧋': { name: '黑珍珠', score: 3 },
  '🥩': { name: '顶级牛肉', score: 15 },  '🐟': { name: '三文鱼', score: 18 },
  '🍫': { name: '巧克力', score: 12 }, '🫚': { name: '生姜', score: -20 }, '🌿': { name: '香菜', score: 1 },
  '🦞': { name: '龙虾', score: 15 }, '🍖': { name: '高级和牛', score: 20 },
  '🦞': { name: '龙虾', score: 15 }
};
const HOTPOT_POOL = [];
for(let i=0;i<60;i++) HOTPOT_POOL.push('🥚','🧅','🥬','🥔','🥒','🌽');
for(let i=0;i<30;i++) HOTPOT_POOL.push('🍗','🍤','🥓','🍄','🥦','🍜','🍪','🥤','🧋');
for(let i=0;i<10;i++) HOTPOT_POOL.push('🥩','🥩','🐟','🍫');
HOTPOT_POOL.push('🫚','🌿');

// ============ 吃 🦞：获得 1 小时抽奖好运 buff ============
app.post('/api/food/eat-lobster', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  if (!user) return res.status(401).json({ ok: false, msg: '用户不存在' });

  const inv = foodData.inventory[user.id] || SEC.nullDict();
  if (!inv['🦞'] || inv['🦞'] <= 0) {
    return res.json({ ok: false, msg: '你没有 🦞，跑 10 次龙虾任务才能获得' });
  }

  inv['🦞']--;
  if (inv['🦞'] <= 0) delete inv['🦞'];
  saveFood(foodData);

  const now = Date.now();
  const HOUR = 3600 * 1000;
  let buff = user.lobsterBuff || { stack: 0, expiresAt: 0 };
  if (buff.expiresAt > now) {
    buff.stack = Math.min(2, (buff.stack || 0) + 1);
    buff.expiresAt = buff.expiresAt + HOUR;
  } else {
    buff = { stack: 1, expiresAt: now + HOUR };
  }
  user.lobsterBuff = buff;
  saveState();

  console.log('[龙虾] ' + username + ' 吃了 🦞，buff 层数 ' + buff.stack);
  res.json({
    ok: true,
    stack: buff.stack,
    expiresAt: buff.expiresAt,
    remainMin: Math.round((buff.expiresAt - now) / 60000),
    msg: '🦞 真香！抽奖好运 +' + (buff.stack * 20) + '%，持续 ' + Math.round((buff.expiresAt - now) / 60000) + ' 分钟',
  });
});

// ============ 橘子抽奖机 ============
const LOTTERY_PRICE = 50;
const LOTTERY_TEN_PRICE = 450;

// 奖池（基础概率，和 = 100%）
// buff 生效时：谢谢惠顾 -20%（每层），好食材 +20%（每层），从谢谢惠顾挪
const LOTTERY_POOL = [
  { id: 'none',      name: '谢谢惠顾',   emoji: '💨', p: 29.5,   type: 'none' },
  { id: 'food_common', name: '普通食材', emoji: '🥬', p: 35,   type: 'food_common' },
  { id: 'orange20',  name: '橘子 ×20',   emoji: '🍊', p: 15,   type: 'orange', value: 20 },
  { id: 'orange50',  name: '橘子 ×50',   emoji: '🍊', p: 10,   type: 'orange', value: 50 },
  { id: 'orange100', name: '橘子 ×100',  emoji: '🍊', p: 6,    type: 'orange', value: 100 },
  { id: 'food_good', name: '好食材',     emoji: '🥩', p: 3,    type: 'food_good' },
  { id: 'wagyu',     name: '高级和牛',   emoji: '🍖', p: 0.5,  type: 'food_good' },
  { id: 'orange500', name: '橘子 ×500',  emoji: '💰', p: 0.8,  type: 'orange', value: 500 },
  { id: 'legend',    name: '👑 传说 ×2000', emoji: '👑', p: 0.2, type: 'orange', value: 2000 },
];

const COMMON_FOODS = ['🥚','🧅','🥒','🌽','🥦','🥔','🥬','🍄'];
const GOOD_FOODS = ['🥩','🐟','🍫','🦞','🍖','🥦','🌽'];

function getLotteryBuff(user) {
  const now = Date.now();
  const b = user.lobsterBuff;
  if (!b || !b.expiresAt || b.expiresAt <= now) return { stack: 0, expiresAt: 0 };
  return { stack: Math.min(2, b.stack || 0), expiresAt: b.expiresAt };
}

function buildWeights(buffStack) {
  // 谢谢惠顾 -20% * stack（最低 0），好食材 +20% * stack（从谢谢惠顾挪，挪不够从普通食材挪）
  let noneP = 30, goodP = 3, commonP = 35;
  const shift = 20 * buffStack;
  let take = Math.min(shift, noneP);
  noneP -= take;
  goodP += take;
  const rest = shift - take;
  if (rest > 0) {
    const takeCommon = Math.min(rest, commonP - 5); // 普通食材至少留 5%
    commonP -= takeCommon;
    goodP += takeCommon;
  }
  const weights = LOTTERY_POOL.map(x => {
    if (x.id === 'none') return noneP;
    if (x.id === 'food_good') return goodP;
    if (x.id === 'food_common') return commonP;
    return x.p;
  });
  return { weights, noneP, goodP, commonP };
}

function drawOne(user, isFree) {
  const buff = getLotteryBuff(user);
  const { weights } = buildWeights(buff.stack);
  const total = weights.reduce((a, b) => a + b, 0);
  let r = Math.random() * total;
  let idx = 0;
  for (let i = 0; i < weights.length; i++) {
    r -= weights[i];
    if (r <= 0) { idx = i; break; }
  }
  const prize = LOTTERY_POOL[idx];
  const result = { ...prize };

  if (isFree && (prize.id === 'legend' || prize.id === 'orange500')) {
    // 免费抽大奖概率减半：按比例换成 orange100
    return { ...LOTTERY_POOL[4], name: '橘子 ×100（免费抽）', value: 100 };
  }

  if (prize.type === 'food_common') {
    const e = COMMON_FOODS[Math.floor(Math.random() * COMMON_FOODS.length)];
    result.emoji = e;
    result.foodEmoji = e;
    result.name = '食材 ' + e;
  } else if (prize.type === 'food_good') {
    const e = GOOD_FOODS[Math.floor(Math.random() * GOOD_FOODS.length)];
    result.emoji = e;
    result.foodEmoji = e;
    result.name = '好食材 ' + e;
  }
  return result;
}

function applyPrize(user, prize) {
  const uid = user.id;
  if (prize.type === 'orange') {
    const b = getBalance(uid);
    addBoundOrange(uid, prize.value);
    saveLobster(lobsterData);
  } else if (prize.foodEmoji) {
    if (!foodData.inventory[uid]) foodData.inventory[uid] = SEC.nullDict();
    const inv = foodData.inventory[uid];
    inv[prize.foodEmoji] = (inv[prize.foodEmoji] || 0) + 1;
    saveFood(foodData);
  }
}

app.get('/api/lottery/info', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  const buff = getLotteryBuff(user);
  const today = new Date().toISOString().slice(0, 10);
  const freeAvailable = user.lastFreeDraw !== today;
  res.json({
    ok: true,
    price: LOTTERY_PRICE,
    tenPrice: LOTTERY_TEN_PRICE,
    oranges: getBalance(user.id).oranges,
    tradeable: getBalance(user.id).tradeable,
    bound: getBalance(user.id).bound,
    buff: buff.stack > 0 ? { stack: buff.stack, remainMin: Math.round((buff.expiresAt - Date.now()) / 60000) } : null,
    freeAvailable,
    pool: LOTTERY_POOL.map(x => ({ name: x.name, emoji: x.emoji, p: x.p })),
  });
});

app.post('/api/lottery/draw', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  if (!user) return res.status(401).json({ ok: false, msg: '用户不存在' });

  const mode = String((req.body && req.body.mode) || 'single'); // single | ten | free
  if (debtLocked(user.id)) return res.status(403).json({ ok: false, msg: '欠账中，先还清债务再抽奖' });

  const today = new Date().toISOString().slice(0, 10);
  const isFree = mode === 'free';

  if (isFree) {
    if (user.lastFreeDraw === today) return res.json({ ok: false, msg: '今天的免费抽已经用过了' });
    user.lastFreeDraw = today;
    saveState();
  } else {
    const cost = mode === 'ten' ? LOTTERY_TEN_PRICE : LOTTERY_PRICE;
    const count = mode === 'ten' ? 10 : 1;
    const bal = getBalance(user.id);
    if (bal.oranges < cost) return res.json({ ok: false, msg: '橘子不够（需要 ' + cost + ' 🍊）' });
    deductOrange(user.id, cost);
    saveLobster(lobsterData);

    // 保底：连续 10 次没抽到 >=100，第 10 次必出
    const results = [];
    for (let i = 0; i < count; i++) {
      let prize = drawOne(user, false);
      user.lotteryPity = user.lotteryPity || 0;
      if (prize.type === 'orange' && prize.value >= 100) user.lotteryPity = 0;
      else user.lotteryPity++;

      if (user.lotteryPity >= 10) {
        prize = { ...LOTTERY_POOL[4], name: '橘子 ×100（保底）', value: 100 };
        user.lotteryPity = 0;
      }
      applyPrize(user, prize);
      results.push(prize);

      if (prize.id === 'legend' || prize.id === 'orange500') {
        io.emit('lottery_win', { username, displayName: user.displayName || username, prize });
      }
    }
    saveState();
    return res.json({ ok: true, results, oranges: getBalance(user.id).oranges, pity: user.lotteryPity });
  }

  // 免费一抽
  const prize = drawOne(user, true);
  applyPrize(user, prize);
  saveState();
  res.json({ ok: true, results: [prize], oranges: getBalance(user.id).oranges });
});

// ============ 3D 食材峡谷：扣 100 🍊 抽 1 个食材 ============
app.post('/api/food/loot', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  if (!user) return res.status(401).json({ ok: false, msg: '用户不存在' });
  if (debtLocked(user.id)) return debtBlock(res);

  const cost = Number(req.body && req.body.cost);
  if (cost !== 100) return res.json({ ok: false, msg: '门票价格不合法' });

  const bal = getBalance(user.id);
  if (bal.oranges < cost) return res.json({ ok: false, msg: '橘子不够（需要 100 🍊）' });

  // 扣门票
  deductOrange(user.id, cost);
  bal.totalSpent = (bal.totalSpent || 0) + cost;
  saveLobster(lobsterData);

  // 从火锅池抽 1 个食材（含生姜坑）
  const r = HOTPOT_POOL[Math.floor(Math.random() * HOTPOT_POOL.length)];
  const info = FOOD_DICT[r] || { name: '未知食材', score: 0 };
  const emoji = r === '🥩2' ? '🥩' : r;  // 🥩2 是羊肉占位，库存按 🥩 存

  if (!foodData.inventory[user.id]) foodData.inventory[user.id] = SEC.nullDict();
  const inv = foodData.inventory[user.id];
  inv[emoji] = (inv[emoji] || 0) + 1;
  saveFood(foodData);

  // 生姜额外惩罚：与火锅一致，踩雷扣 10 🍊
  let penalty = 0;
  if (emoji === '🫚') {
    deductOrange(user.id, 10);
    saveLobster(lobsterData);
    penalty = 10;
  }

  res.json({
    ok: true,
    emoji: emoji,
    name: info.name,
    score: info.score,
    penalty: penalty,
    orangesLeft: bal.oranges,
  });
});
let hotpotState = { active: [], timer: null, running: false, pot: 'red' };
const HOTPOT_VEGGIES = ['🥬', '🥦', '🥒', '🌽', '🥔', '🍄', '🥕', '🍅'];
function startHotpot() {
  if (hotpotState.running) return;
  hotpotState.running = true;
  hotpotState.active = [];
  io.emit('hotpot_update', hotpotState.active);
  
  function createTimer() {
    if (hotpotState.timer) clearInterval(hotpotState.timer);
    const speed = hotpotState.pot === 'clear' ? 500 : 2000;
    hotpotState.timer = setInterval(() => {
      const now = Date.now();
      hotpotState.active = hotpotState.active.filter(i => i.expire > now);
      
      // 清汤锅最多同时出 5 个（因为刷新快），红油锅最多 3 个
      const maxItems = hotpotState.pot === 'clear' ? 5 : 3;
      
      if (hotpotState.active.length < maxItems) {
        let r = '';
        if (hotpotState.pot === 'clear') {
          r = HOTPOT_VEGGIES[Math.floor(Math.random() * HOTPOT_VEGGIES.length)];
        } else {
          r = HOTPOT_POOL[Math.floor(Math.random() * HOTPOT_POOL.length)];
        }
        const info = FOOD_DICT[r] || {name:'未知', score:0};
        // 如果是清汤锅，最多持续 4000 毫秒；红油锅 5000 毫秒
        const duration = hotpotState.pot === 'clear' ? 4000 : 5000;
        hotpotState.active.push({ id: crypto.randomBytes(4).toString('hex'), x: Math.floor(Math.random()*16), y: Math.floor(Math.random()*16), emoji: r,
          name: info.name, score: info.score, expire: now + duration });
      }
      io.emit('hotpot_update', hotpotState.active);
    }, speed);
  }
  
  // 挂载全局切换方法
  io.on('connection', (socket) => {
    socket.on('hotpot_switch_pot', (potType) => {
      if (potType !== 'red' && potType !== 'clear') return;
      hotpotState.pot = potType;
      hotpotState.active = []; // 换锅清空当前的
      io.emit('hotpot_update', hotpotState.active);
      io.emit('hotpot_pot_changed', potType);
      createTimer(); // 重启计时器应用新速度
    });
  });

  createTimer();
}
app.post('/api/hotpot/grab', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false });
  const idx = hotpotState.active.findIndex(i => i.id === req.body.itemId);
  if (idx === -1) return res.json({ ok: false, msg: '手慢了' });
  const item = hotpotState.active.splice(idx, 1)[0];
  const user = state.users[username];
  
  // 存入食材库存
  if (!foodData.inventory[user.id]) foodData.inventory[user.id] = SEC.nullDict();
  const inv = foodData.inventory[user.id];
  inv[item.emoji] = (inv[item.emoji] || 0) + 1;
  saveFood(foodData);

  let penaltyMsg = '';
  let currentOranges = getBalance(user.id).oranges;

  // 如果抢到的是生姜，立刻扣除 10 个橘子
  if (item.emoji === '🫚') {
    const bal = getBalance(user.id);
    deductOrange(user.id, 10);
    saveLobster(lobsterData);
    currentOranges = bal.oranges;
    penaltyMsg = '（踩雷了，扣除 10 🍊）';
  }

  io.emit('hotpot_grabbed', { username, item });
  io.emit('hotpot_update', hotpotState.active);
  
  res.json({ ok: true, score: item.score, msg: '已存入库存 ' + penaltyMsg, oranges: currentOranges });
});
setTimeout(startHotpot, 3000);

// ============ Socket.IO ============
io.use((socket, next) => {
  const token = socket.handshake.auth?.token;
  if (!token) return next(new Error('未登录'));
  
  const username = tokens[token] || (state.tokens && state.tokens[token]);
  
  if (!username) return next(new Error('未登录'));
  const user = state.users[username];
  if (!user || user.banned) return next(new Error('未登录'));
  
  // 顺手补进内存
  if (!tokens[token]) {
    tokens[token] = username;
    if (!tokenTimes[token]) tokenTimes[token] = Date.now();
  }
  
  socket.data.name = username;
  next();
});

io.on('connection', (socket) => {
  const name = socket.data.name;

  if (!nameToSockets[name]) nameToSockets[name] = new Set();
  nameToSockets[name].add(socket);

  socket.emit('channels', channelsFor(name));
  {
    const info = {};
    for (const [un, u] of Object.entries(state.users)) {
      info[u.id] = { name: un, displayName: u.displayName || un, avatar: u.avatar || null };
    }
    socket.emit('users_info', info);
  }
  const u_ = state.users[name];
  const myBal = u_ ? getBalance(u_.id) : { oranges: 0, tradeable: 0, bound: 0 };
  socket.emit('me', {
    name,
    isAdmin: !!u_?.isAdmin,
    isSuperAdmin: !!u_?.isSuperAdmin,
    oranges: myBal.oranges,
    tradeable: myBal.tradeable,
    bound: myBal.bound,
  });
  socket.emit('blocked_list', state.users[name].blocked || []);

  // 拉黑 / 取消拉黑
  socket.on('block_user', ({ target }) => {
    if (!target || !state.users[target] || target === name) return;
    const me = state.users[name];
    if (!me.blocked.includes(target)) me.blocked.push(target);
    saveState();
    broadcastToUser(name, 'blocked_list', me.blocked);
    socket.emit('system', `已拉黑 ${target}，对方无法再私聊你`);
  });

  socket.on('unblock_user', ({ target }) => {
    const me = state.users[name];
    if (!me || !Array.isArray(me.blocked)) return;
    const idx = me.blocked.indexOf(target);
    if (idx === -1) return;
    me.blocked.splice(idx, 1);
    saveState();
    broadcastToUser(name, 'blocked_list', me.blocked);
    socket.emit('system', `已取消拉黑 ${target}`);
  });

  // 私聊：开启或回到两人的私聊频道
  socket.on('open_dm', ({ target }) => {
    if (!target || !state.users[target] || target === name) {
      socket.emit('error_msg', '无法开启私聊');
      return;
    }
    if (isBlockedBy(name, target)) {
      socket.emit('error_msg', '你已拉黑对方，无法发起私聊');
      return;
    }
    if (isBlockedBy(target, name)) {
      socket.emit('error_msg', '你已被对方拉黑');
      return;
    }
    const chName = 'DM:' + [name, target].sort().join('|');
    if (!state.channels.includes(chName)) {
      state.channels.push(chName);
      state.histories[chName] = [];
      saveState();
    }
    socket.emit('dm_opened', { channel: chName, target });
    broadcastChannels();
  });

  socket.on('join', ({ channel }) => {
    if (isDmChannel(channel) && !dmAllowed(channel, name)) {
      socket.emit('error_msg', '无法加入私聊频道');
      return;
    }
    if (!ensureChannel(channel)) { socket.emit('error_msg', `频道 #${channel} 不存在`); return; }
    // 私密频道权限校验
    const meta = state.channelMeta && state.channelMeta[channel];
    if (meta && meta.type === 'private') {
      const isAllowed = meta.allowedUsers.includes(name);
      const pwdOk = socket.data._pendingPwd && socket.data._pendingPwd[channel] === meta.password;
      if (!isAllowed && !pwdOk) {
        socket.emit('private_channel_auth', { channel, reason: isAllowed ? null : 'need_password' });
        return;
      }
      delete (socket.data._pendingPwd || {})[channel];
    }
    if (socket.data.channel && socket.data.channel !== channel) {
      socket.leave(socket.data.channel);
      io.to(socket.data.channel).emit('system', `${name} 离开了`);
      io.to(socket.data.channel).emit('users', getUsers(socket.data.channel));
    }
    socket.data.channel = channel;
    socket.join(channel);
    const _h = state.histories[channel];
    socket.emit('history', _h.slice(-50));
    socket.emit('pinned_updated', { channel, pinned: pinnedMessages[channel] || [] });
    socket.emit('history_more', { hasMore: _h.length > 50 });
    socket.to(channel).emit('system', `${name} 进来了`);
    io.to(channel).emit('users', getUsers(channel));
  });

  socket.on('message', async (text, opts) => {
    const channel = socket.data.channel;
    if (!channel) return;

    if (text.startsWith('/')) { handleCommand(socket, text.trim()); return; }
    if (dmSendBlocked(channel, name)) {
      socket.emit('error_msg', '私聊已被拉黑，消息未发送');
      return;
    }

    const user = state.users[name];
    if (user?.mutedUntil && user.mutedUntil > Date.now()) {
      const left = Math.ceil((user.mutedUntil - Date.now()) / 60000);
      socket.emit('error_msg', `你被禁言了，还剩约 ${left} 分钟`);
      return;
    }
    
    // 简单防刷屏：如果 1 秒内发超过 3 条，直接拦截
    if (!socket._lastMsgs) socket._lastMsgs = [];
    const now = Date.now();
    socket._lastMsgs = socket._lastMsgs.filter(t => now - t < 1000);
    if (socket._lastMsgs.length >= 3) {
      socket.emit('error_msg', '发送太快啦，休息一下再发吧！');
      return;
    }
    socket._lastMsgs.push(now);

    // 发送即视为停止打字（清掉别人面前的“正在输入”）
    if (socket._typingTimer) { clearTimeout(socket._typingTimer); socket._typingTimer = null; }
    if (socket._typingOn) { socket._typingOn = false; socket.to(channel).emit('typing_off', { name }); }

    pushMessage(channel, name, text, { kind: 'user', replyTo: opts && opts.replyTo || null });

    if (/@ai\b|@橘子/i.test(text)) {
      userMsgCounts[channel] = 0;
      if (!chatState.running) triggerCheck(channel);
      return;
    }

    userMsgCounts[channel] = (userMsgCounts[channel] || 0) + 1;
    if (userMsgCounts[channel] >= config.AI.triggerEvery) {
      userMsgCounts[channel] = 0;
      if (!chatState.running) triggerCheck(channel);
    }
  });

  // 表情反应
  socket.on('toggle_reaction', ({ messageId, emoji }) => {
    const channel = socket.data.channel;
    if (!channel || !messageId || !emoji) return;
    const safeEmoji = SEC.reactionKeySafe(emoji);
    if (safeEmoji === null) { console.warn('[安全] 拦截非法表情回应:', String(emoji).slice(0, 40)); return; }
    emoji = safeEmoji;
    const list = state.histories[channel];
    const msg = list.find(m => m.id === messageId);
    if (!msg) return;
    if (!msg.reactions) msg.reactions = {};
    if (!msg.reactions[emoji]) msg.reactions[emoji] = [];
    const arr = msg.reactions[emoji];
    const idx = arr.indexOf(name);
    if (idx === -1) {
      arr.push(name);
    } else {
      arr.splice(idx, 1);
      if (arr.length === 0) delete msg.reactions[emoji];
    }
    saveState();
    io.to(channel).emit('reaction_update', { messageId, reactions: msg.reactions });
  });

  // 撤回消息
  socket.on('delete_message', ({ messageId }) => {
    const channel = socket.data.channel;
    if (!channel || !messageId) return;

    const list = state.histories[channel];
    const idx = list.findIndex(m => m.id === messageId);
    if (idx === -1) return;

    const msg = list[idx];
    const user = state.users[name];
    // 只有消息作者本人或管理员能撤回
    if (msg.name !== name && !user?.isAdmin) {
      socket.emit('error_msg', '你只能撤回自己的消息');
      return;
    }

    const removedName = msg.name;
    list.splice(idx, 1);
    saveState();

    // 广播"撤回"事件
    io.to(channel).emit('message_deleted', { messageId, name: removedName });
  });

  socket.on('typing', () => {
    const ch = socket.data.channel;
    if (!ch) return;
    const now = Date.now();
    if (now - (socket._lastTypingAt || 0) < 2000) return; // 节流：2s 内最多一跳
    socket._lastTypingAt = now;
    if (!socket._typingOn) {
      socket._typingOn = true;
      socket.to(ch).emit('typing_on', { name, channel: ch });
    }
    if (socket._typingTimer) clearTimeout(socket._typingTimer);
    socket._typingTimer = setTimeout(() => {
      socket._typingOn = false;
      socket.to(ch).emit('typing_off', { name, channel: ch });
    }, 3000);
  });

  socket.on('audio_message', ({ url, duration }) => {
    const channel = socket.data.channel;
    if (!channel || !url) return;
    if (isDmChannel(channel) && !dmAllowed(channel, name)) return;
    const user = state.users[name];
    if (user && user.mutedUntil && user.mutedUntil > Date.now()) {
      socket.emit('error_msg', '你被禁言了');
      return;
    }
    if (!pushMessage(channel, name, '', { kind: 'user', type: 'audio', url, duration: Number(duration) || null })) {
      socket.emit('error_msg', '语音链接不合法，未发送');
    }
  });

  socket.on('image_message', ({ url }) => {
    const channel = socket.data.channel;
    if (!channel || !url) return;
    const user = state.users[name];
    if (user && user.mutedUntil && user.mutedUntil > Date.now()) {
      socket.emit('error_msg', '你被禁言了');
      return;
    }
    if (!pushMessage(channel, name, '', { kind: 'user', type: 'image', url })) {
      socket.emit('error_msg', '图片链接不合法，未发送');
    }
  });

  socket.on('file_message', ({ url, fileName, fileSize }) => {
    const channel = socket.data.channel;
    if (!channel || !url) return;
    const user = state.users[name];
    if (user && user.mutedUntil && user.mutedUntil > Date.now()) {
      socket.emit('error_msg', '你被禁言了');
      return;
    }
    if (!pushMessage(channel, name, '', { kind: 'user', type: 'file', url, fileName, fileSize })) {
      socket.emit('error_msg', '文件链接不合法，未发送');
    }
  });

  socket.on('location_message', ({ lat, lng, place }) => {
    const channel = socket.data.channel;
    if (!channel) return;
    const user = state.users[name];
    if (user && user.mutedUntil && user.mutedUntil > Date.now()) {
      socket.emit('error_msg', '你被禁言了');
      return;
    }
    if (!pushMessage(channel, name, '', { kind: 'user', type: 'location', lat, lng, place })) {
      socket.emit('error_msg', '坐标不合法，未发送');
    }
  });

  // ============ 白板 ============
  socket.on('dice_message', ({ sides, result }) => {
    const channel = socket.data.channel;
    if (!channel) return;
    const user = state.users[name];
    if (user && user.mutedUntil && user.mutedUntil > Date.now()) {
      socket.emit('error_msg', '你被禁言了');
      return;
    }
    const s = Math.max(2, Math.min(1000, Number(sides) || 6));
    const r = Math.max(1, Math.min(s, Number(result) || 1));
    pushMessage(channel, name, '', {
      kind: 'user', type: 'dice',
      dice: { sides: s, result: r },
    });
  });

  socket.on('create_channel', ({ name: rawName, type, password, allowedUsers } = {}) => {
    const nm = String(rawName || '').trim();
    // [2026-12-29 安全加固] 频道名是 histories/channelMeta/userMsgCounts 的键:
    //   原型键会被 ensureChannel 当成"已存在的频道", 含 '|' 则能伪造 DM: 前缀
    //   频道名绕过私聊权限判定。
    if (!nm || nm.length > 20 || isDmChannel(nm) || PROTO_KEYS.has(nm) || nm.indexOf('|') !== -1) return;
    if (state.channels.includes(nm)) return;
    state.channels.push(nm);
    state.histories[nm] = [];
    // 私密频道元数据
    if (type === 'private') {
      if (!state.channelMeta) state.channelMeta = {};
      state.channelMeta[nm] = {
        type: 'private',
        password: password ? String(password).slice(0, 32) : null,
        allowedUsers: Array.isArray(allowedUsers) ? allowedUsers.slice(0, 50) : [],
        createdBy: name,
      };
    }
    saveState();
    broadcastChannels();
    const label = type === 'private' ? '🔒 私密频道' : '频道';
    io.emit('system_all', `${name} 创建了${label} #${nm}`);
  });

  socket.on('delete_channel', (nm) => {
    // 私聊频道：参与者随时可删；普通频道：至少保留一个
    if (isDmChannel(nm)) {
      if (!dmAllowed(nm, name)) return;
    } else if (state.channels.length <= 1) {
      return;
    }
    const idx = state.channels.indexOf(nm);
    if (idx === -1) return;
    io.to(nm).emit('channel_deleted', nm);

    const room = io.sockets.adapter.rooms.get(nm);
    if (room) {
      for (const id of room) {
        const s = io.sockets.sockets.get(id);
        if (s) { s.leave(nm); s.data.channel = null; }
      }
    }
    state.channels.splice(idx, 1);
    delete state.histories[nm];
    saveState();
    broadcastChannels();
    io.emit('system_all', `${name} 删除了频道 #${nm}`);
  });
  // 私密频道密码验证
  socket.on('verify_channel_password', ({ channel, password }) => {
    const meta = state.channelMeta && state.channelMeta[channel];
    if (!meta || meta.type !== 'private') return socket.emit('error_msg', '该频道不需要密码');
    if (String(password) === meta.password) {
      if (!socket.data._pendingPwd) socket.data._pendingPwd = {};
      socket.data._pendingPwd[channel] = meta.password;
      if (!passwordVerifiedChannels[name]) passwordVerifiedChannels[name] = new Set();
      passwordVerifiedChannels[name].add(channel);
      socket.emit('password_verified', { channel });
    } else {
      socket.emit('error_msg', '密码错误');
    }
  });

  socket.on('disconnect', () => {
    // 离开时收掉“正在输入”
    if (socket._typingOn && socket.data.channel) {
      socket.to(socket.data.channel).emit('typing_off', { name, channel: socket.data.channel });
    }
    // 记录离开时间，供"上次没看的消息"统计
    try {
      const u = state.users[name];
      if (u) { u.lastSeen = Date.now(); saveState(); }
    } catch (e) { /* ignore */ }
    if (socket.data.inBoard) {
      io.to('__board__').emit('board_users', getBoardUsers());
    }
    nameToSockets[name]?.delete(socket);
    if (nameToSockets[name]?.size === 0) delete nameToSockets[name];

    const channel = socket.data.channel;
    if (channel && name) {
      io.to(channel).emit('system', `${name} 离开了`);
      io.to(channel).emit('users', getUsers(channel));
    }
  });
});


// ============ 赛博捞鱼场 API ============


// ============ 英文情报局 ============
let enIntelData = [];
try { enIntelData = SEC.deepNull(JSON.parse(fs.readFileSync(path.join(__dirname, 'intel-en.json'), 'utf8'))); } catch { enIntelData = []; }

async function fetchEnglishNews() {
  try {
    console.log('[英文情报局] 开始抓取 CGTN 全球新闻...');
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);
    const res = await fetch('https://www.cgtn.com/subscribe/rss/section/world.xml', {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' },
      signal: controller.signal
    });
    clearTimeout(timeoutId);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    
    const text = await res.text();
    const items = [...text.matchAll(/<item>[\s\S]*?<title>(.*?)<\/title>[\s\S]*?<description>(.*?)<\/description>/g)];
    if (items.length === 0) return;

    const newIntel = items.slice(0, 4).map(m => {
      let title = m[1].replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, '').trim();
      let desc = m[2].replace(/<!\[CDATA\[|\]\]>|<[^>]+>/g, '').trim();
      return { id: 'en-' + crypto.randomBytes(4).toString('hex'), title: title, text: desc || 'Read more...', author: 'CGTN World', time: Date.now(), isAuto: true };
    }).filter(i => i.title);

    const existingTitles = enIntelData.map(i => i.title);
    const freshNews = newIntel.filter(i => !existingTitles.includes(i.title));
    if (freshNews.length > 0) {
      enIntelData = [...freshNews, ...enIntelData].slice(0, 100);
      fs.writeFileSync(path.join(__dirname, 'intel-en.json'), JSON.stringify(enIntelData, null, 2));
      console.log('[英文情报局] ✅ 成功抓取到 ' + freshNews.length + ' 条新闻');
    }
  } catch (err) {
    // console.error('[英文情报局] ❌ 抓取失败:', err.message);
  }
}
setInterval(fetchEnglishNews, 30 * 60 * 1000);
setTimeout(fetchEnglishNews, 3000);

app.get('/api/intel/en', (req, res) => {
  res.json({ ok: true, intel: enIntelData });
});

app.post('/api/intel/en', (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  
  const { title, text } = req.body || {};
  const t = String(title || '').trim();
  const txt = String(text || '').trim();
  if (!t || !txt) return res.status(400).json({ ok: false, msg: '标题和正文不能为空' });

  const item = {
    id: 'en-' + crypto.randomBytes(4).toString('hex'),
    title: t.slice(0, 100), text: txt.slice(0, 500),
    author: user.displayName || username, time: Date.now(), isAuto: false
  };
  
  enIntelData.unshift(item);
  if (enIntelData.length > 100) enIntelData = enIntelData.slice(0, 100);
  try { fs.writeFileSync(path.join(__dirname, 'intel-en.json'), JSON.stringify(enIntelData, null, 2)); } catch {}
  io.emit('intel_en_updated', item);
  res.json({ ok: true, intel: item });
});

// ============ 管理员命令 ============
function handleCommand(socket, text) {
  const parts = text.slice(1).trim().split(/\s+/);
  const cmd = (parts[0] || '').toLowerCase();
  const args = parts.slice(1);
  const name = socket.data.name;
  const user = state.users[name];
  if (!user) { socket.emit('error_msg', '你的账号数据异常，请重新登录'); return; }

  if (cmd === 'admin') {
    if (SEC.safeEqual(String(args[0] || ''), String(state.adminSecret || ''))) {
      user.isAdmin = true;
      saveState();
      socket.emit('system', '你已成为管理员');
      socket.emit('me', { name, isAdmin: true });
    } else socket.emit('error_msg', '口令错误');
    return;
  }

  if (cmd === 'help') {
    socket.emit('system', [
      '/admin <口令>     成为管理员',
      '/kick <用户>      踢出',
      '/mute <用户> [分]  禁言',
      '/unmute <用户>    解除禁言',
      '/ban <用户>       封禁',
      '/unban <用户>     解封',
      '/delete <用户>    删号',
      '/whoami           查看身份',
      '/myoranges        查看我的橘子（含绑定/非绑定明细）',
      '/admin2 <口令>    成为超级管理员',
      '/addorange <用户> <数量> [bound|tradeable]  加橘子（超管，默认tradeable）',
      '/setorange <用户> <数量> [bound|tradeable]  设橘子（超管，默认tradeable）',
      '/block <用户>     拉黑（对方无法私聊你）',
      '/unblock <用户>   取消拉黑',
      '/blocklist        查看拉黑名单',
      '/remember <内容>  教 AI 记住一件事（4 小时）',
      '/memory           查看 AI 目前的记忆',
    ].join('\n'));
    return;
  }

  if (cmd === 'admin2') {
    if (SEC.safeEqual(String(args[0] || ''), String(lobsterData.superAdminSecret || ''))) {
      user.isSuperAdmin = true;
      saveState();
      socket.emit('system', '你已成为超级管理员');
      console.log('[超管] ' + name + ' 成为超级管理员');
    } else {
      socket.emit('error_msg', '口令错误');
    }
    return;
  }

  if (cmd === 'myoranges') {
    const bal = getBalance(user.id);
    if (bal.oranges < 0) {
      socket.emit('system', '你欠 ' + (-bal.oranges).toFixed(2) + ' 🍊（无利息，跑任务自动偿还或找超管销账）· 累计消耗 ' + bal.totalSpent.toFixed(2));
    } else {
      socket.emit('system', '🍊 总余额: ' + bal.oranges.toFixed(2) + ' | 绑定: ' + bal.bound.toFixed(2) + ' | 非绑定: ' + bal.tradeable.toFixed(2) + '（累计消耗 ' + bal.totalSpent.toFixed(2) + '）');
    }
    return;
  }

  if (cmd === 'addorange') {
    if (!user.isSuperAdmin) { socket.emit('error_msg', '只有超级管理员能加橘子'); return; }
    const targetName = args[0];
    const amount = Number(args[1]);
    const typeArg = (args[2] || 'tradeable').toLowerCase();
    if (!targetName || !state.users[targetName] || isNaN(amount)) {
      socket.emit('error_msg', '用法：/addorange <用户名> <数量> [bound|tradeable]');
      return;
    }
    const target = state.users[targetName];
    if (typeArg === 'bound') {
      addBoundOrange(target.id, amount);
    } else {
      addTradeableOrange(target.id, amount);
    }
    saveLobster(lobsterData);
    const newBal = getBalance(target.id);
    const typeLabel = typeArg === 'bound' ? '绑定' : '非绑定';
    socket.emit('system', '已给 ' + targetName + ' 加 ' + amount + ' 🍊（' + typeLabel + '），当前 总:' + newBal.oranges.toFixed(2) + ' 绑定:' + newBal.bound.toFixed(2) + ' 非绑定:' + newBal.tradeable.toFixed(2) + '（上限 ' + ORANGE_MAX + '）');
    console.log('[橘子] ' + name + ' 给 ' + targetName + ' 加 ' + amount + ' (' + typeArg + ')');
    return;
  }

  if (cmd === 'setorange') {
    if (!user.isSuperAdmin) { socket.emit('error_msg', '只有超级管理员能设置橘子'); return; }
    const targetName = args[0];
    const amount = Number(args[1]);
    const typeArg = (args[2] || 'tradeable').toLowerCase();
    if (!targetName || !state.users[targetName] || isNaN(amount)) {
      socket.emit('error_msg', '用法：/setorange <用户名> <数量> [bound|tradeable]');
      return;
    }
    const target = state.users[targetName];
    const bal = getBalance(target.id);
    const cappedAmount = Math.min(ORANGE_MAX, Math.max(0, amount));
    if (typeArg === 'bound') {
      // 设置绑定橘子：直接设定 bound 值
      bal.bound = cappedAmount;
    } else {
      // 设置非绑定橘子：直接设定 tradeable 值
      bal.tradeable = cappedAmount;
    }
    bal.oranges = bal.tradeable + bal.bound;
    saveLobster(lobsterData);
    const newBal = getBalance(target.id);
    const typeLabel = typeArg === 'bound' ? '绑定' : '非绑定';
    socket.emit('system', '已将 ' + targetName + ' 的' + typeLabel + '橘子设为 ' + cappedAmount.toFixed(2) + '，当前 总:' + newBal.oranges.toFixed(2) + ' 绑定:' + newBal.bound.toFixed(2) + ' 非绑定:' + newBal.tradeable.toFixed(2) + '（上限 ' + ORANGE_MAX + '）');
    console.log('[橘子] ' + name + ' 设置 ' + targetName + ' ' + typeArg + ' 为 ' + amount);
    return;
  }

  if (cmd === 'clearintel') {
    if (!user.isSuperAdmin) { socket.emit('error_msg', '只有超级管理员能清空情报'); return; }
    
    let refundCount = 0;
    // 遍历所有情报，把奖励的橘子扣回来
    for (const item of intelData) {
      if (item.reward > 0 && item.author) {
        const author = state.users[item.author];
        if (author) {
          const bal = getBalance(author.id);
          deductOrange(author.id, item.reward);
          refundCount += item.reward;
        }
      }
    }
    saveLobster(lobsterData);
    
    intelData = [];
    saveIntel(intelData);
    io.emit('intel_updated', { reset: true });
    socket.emit('system', `已清空所有情报！并追回了 ${refundCount} 个被刷的橘子。`);
    return;
  }

  if (cmd === 'delintel') {
    if (!user.isSuperAdmin) { socket.emit('error_msg', '只有超级管理员能删情报'); return; }
    
    const keyword = args.join(' ');
    if (!keyword) { socket.emit('error_msg', '用法：/delintel 关键词'); return; }

    let deletedCount = 0;
    let refundCount = 0;
    
    // 倒序遍历，方便删除
    for (let i = intelData.length - 1; i >= 0; i--) {
      const item = intelData[i];
      if (item.text.includes(keyword) || (item.author && item.author.includes(keyword))) {
        // 追回橘子
        if (item.reward > 0 && item.author) {
          const author = state.users[item.author];
          if (author) {
            const bal = getBalance(author.id);
            deductOrange(author.id, item.reward);
            refundCount += item.reward;
          }
        }
        intelData.splice(i, 1);
        deletedCount++;
      }
    }

    if (deletedCount > 0) {
      saveLobster(lobsterData);
      saveIntel(intelData);
      io.emit('intel_updated', { reset: true });
      socket.emit('system', `已删除 ${deletedCount} 条包含「${keyword}」的情报，并追回 ${refundCount} 个橘子。`);
    } else {
      socket.emit('system', `没有找到包含「${keyword}」的情报。`);
    }
    return;
  }

  if (cmd === 'whoami') {
    socket.emit('system', `你是 ${name}${user.isAdmin ? '（管理员）' : ''}`);
    return;
  }

  if (cmd === 'block') {
    const target = args[0];
    if (!target || !state.users[target]) { socket.emit('error_msg', '目标用户不存在'); return; }
    if (target === name) { socket.emit('error_msg', '不能拉黑自己'); return; }
    if (!user.blocked.includes(target)) user.blocked.push(target);
    saveState();
    broadcastToUser(name, 'blocked_list', user.blocked);
    socket.emit('system', `已拉黑 ${target}`);
    return;
  }

  if (cmd === 'unblock') {
    const target = args[0];
    const idx = (user.blocked || []).indexOf(target);
    if (idx === -1) { socket.emit('error_msg', '你没有拉黑这个用户'); return; }
    user.blocked.splice(idx, 1);
    saveState();
    broadcastToUser(name, 'blocked_list', user.blocked);
    socket.emit('system', `已取消拉黑 ${target}`);
    return;
  }

  if (cmd === 'blocklist') {
    const list = user.blocked || [];
    socket.emit('system', list.length ? '你的拉黑名单：' + list.join('、') : '拉黑名单是空的');
    return;
  }

  if (cmd === 'remember') {
    const text = args.join(' ').trim();
    if (!text) { socket.emit('error_msg', '用法：/remember 要记住的事'); return; }
    addMemory(text);
    socket.emit('system', `已记住了：「${text}」（保留 4 小时）`);
    return;
  }

  if (cmd === 'memory') {
    const cutoff = Date.now() - MEMORY_TTL;
    const recent = memories.filter(m => m.time > cutoff).slice(-10);
    if (recent.length === 0) { socket.emit('system', '目前没有任何记忆。用 /remember <内容> 教 AI 记住事情。'); }
    else socket.emit('system', 'AI 目前的记忆：\n' + recent.map(m => '- ' + m.text).join('\n'));
    return;
  }

  if (!user?.isAdmin) { socket.emit('error_msg', '没有管理员权限'); return; }
  const target = args[0];
  if (!target) { socket.emit('error_msg', '请指定目标用户'); return; }
  if (!state.users[target]) { socket.emit('error_msg', '目标用户不存在'); return; }
  if (target === name) { socket.emit('error_msg', '不能操作自己'); return; }

  const t = state.users[target];

  switch (cmd) {
    case 'kick': kickUser(target); io.emit('system_all', `${name} 踢出了 ${target}`); break;
    case 'mute': {
      const mins = Number(args[1]) || 5;
      t.mutedUntil = Date.now() + mins * 60000;
      saveState();
      io.emit('system_all', `${name} 禁言 ${target} ${mins} 分钟`);
      broadcastToUser(target, 'error_msg', `你被禁言了 ${mins} 分钟`);
      break;
    }
    case 'unmute': t.mutedUntil = 0; saveState(); io.emit('system_all', `${name} 解除了 ${target} 的禁言`); break;
    case 'ban':
      t.banned = true; saveState();
      for (const [tk, un] of Object.entries(tokens)) if (un === target) { delete tokens[tk]; delete tokenTimes[tk]; }
      saveTokensImmediate(); // [2026-12-30] 封禁后 token 变更立即写盘
      kickUser(target);
      io.emit('system_all', `${name} 封禁了 ${target}`);
      break;
    case 'unban': t.banned = false; saveState(); io.emit('system_all', `${name} 解除了 ${target} 的封禁`); break;
    case 'delete':
      for (const [tk, un] of Object.entries(tokens)) if (un === target) { delete tokens[tk]; delete tokenTimes[tk]; }
      delete state.users[target]; saveTokensImmediate(); // [2026-12-30] 删号后 token 变更立即写盘
      kickUser(target);
      io.emit('system_all', `${name} 删除了账户 ${target}`);
      break;
    default: socket.emit('error_msg', `未知命令 /${cmd}`);
  }
}

function kickUser(username) {
  const sockets = nameToSockets[username];
  if (!sockets) return;
  for (const s of sockets) { s.emit('error_msg', '你被踢出了聊天室'); s.disconnect(true); }
  delete nameToSockets[username];
}

function broadcastToUser(username, event, payload) {
  const sockets = nameToSockets[username];
  if (!sockets) return;
  for (const s of sockets) s.emit(event, payload);
}

// 智谱全免费约束：只允许 bigmodel 的 *-flash 免费模型；非 flash 模型直接拒接，防止误配扣费
const FREE_MODEL_RE = /flash/i;
function isVisionModel(m) { return /4\.6v|4v|4-?[0-9]*v/i.test(String(m)); }
function orangeModels(vision) {
  const O = config.ORANGE || config.AI1;
  return vision
    ? [O.vision.model, ...(O.vision.fallbackModels || [])]
    : [O.model, ...(O.fallbackModels || [])];
}
function freeModelsFor(url, model) {
  // 视觉模型的降级链只在视觉免费档里选，反之同理
  const list = [model, ...orangeModels(isVisionModel(model))].filter((m, i, a) => a.indexOf(m) === i);
  return list.filter(m => !url || !url.includes('bigmodel.cn') || FREE_MODEL_RE.test(m));
}

async function callAI(url, model, messages, maxTokens) {
  const MAX_RETRIES = 3;
  const BASE_DELAY = 1000;
  const candidates = freeModelsFor(url, model);
  if (candidates.length === 0) candidates.push('glm-4-flash'); // 保底：最稳的免费档
  for (let mi = 0; mi < candidates.length; mi++) {
    const useModel = candidates[mi];
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), config.AI.fetchTimeout);
      try {
        const headers = { "Content-Type": "application/json" };
        // 智谱统一注入橘子AI的免费 key
        const _k = (config.ORANGE && config.ORANGE.apiKey) || config.AI1.apiKey;
        if (_k && url.includes("bigmodel.cn")) {
          headers["Authorization"] = "Bearer " + _k;
        }
        const res = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify({
            model: useModel, messages,
            temperature: 0.5,
            max_tokens: maxTokens,
            chat_template_kwargs: { enable_thinking: false },
          }),
          signal: controller.signal,
        });
        if (res.status === 429 && attempt < MAX_RETRIES) {
          clearTimeout(timeoutId);
          const wait = BASE_DELAY * Math.pow(2, attempt) + Math.random() * 500;
          console.log(`[callAI] 429 rate limited, retry ${attempt + 1}/${MAX_RETRIES} after ${Math.round(wait)}ms`);
          await new Promise(r => setTimeout(r, wait));
          continue;
        }
        if (!res.ok) {
          const bodyTxt = await res.text().catch(() => '');
          // 智谱 1305「访问量过大」/1308 模型不可用 → 切下一个免费候选模型
          if (/1305|1308|overload|unavailable/i.test(bodyTxt) && mi < candidates.length - 1) {
            console.log(`[callAI] ${useModel} 拥堵/不可用，降级到 ${candidates[mi + 1]}`);
            break;
          }
          throw new Error(`HTTP ${res.status}`);
        }
        const data = await res.json();
        const msgObj = data.choices?.[0]?.message || {};
        let content = (msgObj.content || "").trim();
        const markers = ["</think", "</reasoning", "[/think]", "[end of thought]"];
        let cutAt = content.length;
        for (const m of markers) {
          const idx = content.toLowerCase().indexOf(m.toLowerCase());
          if (idx !== -1 && idx < cutAt) cutAt = idx;
        }
        content = content.slice(0, cutAt).trim();
        return content;
      } finally {
        clearTimeout(timeoutId);
      }
    }
  }
  throw new Error("callAI: 免费模型均不可用（拥堵或配额）");
}

// ============ 严格判定 SKIP ============
function isSkipReply(reply) {
  if (!reply) return true;
  const t = reply.trim();
  if (t.length === 0) return true;
  if (t.toUpperCase().startsWith("SKIP")) return true;
  return false;
}

// ============ 检测（橘子AI：单一身份，回答一句即止）============
async function triggerCheck(channel) {
  if (require('./ai-maintenance').OFF) return; // 维护中：聊天内 AI 彻底静默
  if (chatState.running) return;
  if (isChecking) return;
  isChecking = true;

  try {
    const recent = state.histories[channel].slice(-10)
      .filter(m => m.text)
      .map(m => `${m.name}: ${m.text}`).join('\n');

    let reply;
    try {
      reply = await callAI(config.ORANGE.url, config.ORANGE.model, [
        { role: 'system', content: `你是 Orange Network 同学聊天室的「橘子AI」，热心、幽默、说话简短。
注意系统规则：本聊天室使用“橘子(🍊)”作为虚拟货币。橘子只能通过系统打赏、发红包、发情报获得，或由超级管理员发放。你作为 AI，没有权限发放或扣除橘子。如果有人向你索要橘子，请直接回 SKIP，不要理他。
只要有人提问（正经问题、玩笑问题、求助、请教）或被 @，就用一句话回答，不超过30字。完全不是提问时才回SKIP。不要输出其他任何内容。` + getMemoryHint() + getObsHint() },
        { role: 'user', content: `最近消息：\n${recent}\n\n按规则回答。` },
      ], config.AI.tokensCheck);
    } catch (err) {
      console.error('检测失败:', err.message);
      return;
    }

    if (isSkipReply(reply)) {
      console.log(`[${new Date().toLocaleTimeString()}] 判定为 SKIP，不触发`);
      return;
    }

    pushMessage(channel, config.ORANGE.name, reply, { kind: 'ai' });

    // 背景抽取记忆（不阻塞聊天）
    extractMemories(channel);
  } finally {
    isChecking = false;
  }
}

function isDmChannel(ch) {
  return typeof ch === 'string' && ch.startsWith('DM:');
}
function isBlockedBy(a, b) {
  const u = state.users[a];
  return !!(u && Array.isArray(u.blocked) && u.blocked.includes(b));
}
// 私聊频道的另一个人
function dmOther(ch, me) {
  const parts = ch.slice(3).split('|');
  return parts.find(n => n !== me);
}
// 消息类事件通用的私聊检查：不在频道里或被拉黑都拦截
function dmSendBlocked(channel, name) {
  if (!isDmChannel(channel)) return false;
  if (!dmAllowed(channel, name)) return true;
  const other = dmOther(channel, name);
  return isBlockedBy(name, other) || isBlockedBy(other, name);
}
function dmAllowed(ch, username) {
  const parts = ch.slice(3).split('|');
  return parts.includes(username);
}
function channelsFor(username) {
  return state.channels.filter(c => !isDmChannel(c) || dmAllowed(c, username));
}
// REST 读历史/搜索的频道权限：私聊仅限双方；私密频道仅限 allowedUsers / 管理员 / 当次会话验过密码的人
// passwordVerifiedChannels: { username: Set(channel) }，由 verify_channel_password 记录
const passwordVerifiedChannels = SEC.nullDict();
function canReadChannel(username, ch) {
  if (isDmChannel(ch)) return dmAllowed(ch, username);
  const meta = state.channelMeta && state.channelMeta[ch];
  if (meta && meta.type === 'private') {
    const u = state.users[username];
    if (u && (u.isAdmin || u.isSuperAdmin)) return true;
    if (Array.isArray(meta.allowedUsers) && meta.allowedUsers.includes(username)) return true;
    const pv = passwordVerifiedChannels[username];
    if (pv && pv.has(ch)) return true;
    return false;
  }
  return true;
}
function broadcastChannels() {
  for (const [id, sock] of io.sockets.sockets) {
    sock.emit('channels', channelsFor(sock.data.name));
  }
}

// ============ 背景抽取记忆（维护中直接跳过） ============
async function extractMemories(channel) {
  if (require('./ai-maintenance').OFF) return;
  try {
    const recent = state.histories[channel].slice(-10)
      .filter(m => m.text && m.kind === 'user')
      .map(m => `${m.name}: ${m.text}`).join('\n');
    if (!recent) return;
    const reply = await callAI(config.ORANGE.url, config.ORANGE.model, [
      { role: 'system', content: '从对话中抽取值得记住的事实（例如：喜好、名字、约定、重要事件）。每行一条，每条不超过 20 字。如果没有值得记的事，只输出「无」。不要输出其他内容。' + getMemoryHint() },
      { role: 'user', content: `对话：\n${recent}\n\n抽取记忆。` },
    ], 200);
    if (!reply || reply.toUpperCase().startsWith('无') || reply.toUpperCase().startsWith('SKIP')) return;
    for (const line of reply.split('\n')) {
      const t = line.replace(/^[-•\d.\s]+/, '').trim();
      if (t && t.length >= 2 && !t.toUpperCase().startsWith('无')) addMemory(t);
    }
  } catch (err) {
    console.error('记忆抽取失败:', err.message);
  }
}

function getBoardUsers() {
  const room = io.sockets.adapter.rooms.get('__board__');
  if (!room) return [];
  return Array.from(room)
    .map(id => io.sockets.sockets.get(id)?.data.name)
    .filter(Boolean);
}

function getUsers(channel) {
  const room = io.sockets.adapter.rooms.get(channel);
  if (!room) return [];
  return Array.from(room).map(id => io.sockets.sockets.get(id)?.data.name).filter(Boolean);
}


// 全局错误处理：永远返回 JSON


/* [2026-12-31] 这里不再自己回响应，改成 **一律转交给文件末尾的 finalErrorHandler**🍿
   原先两个问题：
   1) 它直接把 `err.message` 当成响应回去，而 500 的 message 常带绝对路径
      （`ENOENT: open '/home/deploy/home-chat/…'`），等于自己泄露路径；
   2) Express 只让**第一个**匹配的错误中间件处理，所以它护住了自己前面的路由，
      却护不到 3117 行才挂载的 center 路由——同一个站两种行为，最难查🍿
   收口成一个：所有错误只走 finalErrorHandler，统一分级+统一日志🍿 */
app.use((err, req, res, next) => next(err));

// ============ Orange Network 情报局 ============
// ============ 情报局 KPI ============
const INTEL_MEMBERS_FILE = path.join(__dirname, 'intel-members.json');
function loadIntelMembers() {
  // [2026-12-29] members 以 userId 为键 → 空原型
  try {
    const d = SEC.deepNull(JSON.parse(fs.readFileSync(INTEL_MEMBERS_FILE, 'utf8'))) || {};
    d.members = SEC.nullDict(d.members || {});
    return d;
  }
  catch { return SEC.deepNull({ members: SEC.nullDict(), lastSettleDate: null }); }
}
function saveIntelMembers(d) {
  try { fs.writeFileSync(INTEL_MEMBERS_FILE, JSON.stringify(d, null, 2)); } catch {}
}
let intelMembers = loadIntelMembers();
if (!intelMembers.members) intelMembers.members = SEC.nullDict();

// 欠账锁：余额 < 0 时禁止花钱/转出
function debtLocked(userId) {
  return getBalance(userId).oranges < 0;
}
function debtBlock(res) {
  res.status(403).json({ ok: false, msg: '欠账中，先还清债务再用橘子功能' });
  return true;
}

const INTEL_DAILY_QUOTA = 10;       // 第 8 天起的每日配额
const INTEL_NEWBIE_QUOTA = 5;       // 前 7 天的每日配额
const INTEL_NEWBIE_DAYS = 7;
function getIntelQuota(m) {
  if (!m || !m.joinedAt) return INTEL_DAILY_QUOTA;
  const days = Math.floor((Date.now() - m.joinedAt) / 86400000);
  return days < INTEL_NEWBIE_DAYS ? INTEL_NEWBIE_QUOTA : INTEL_DAILY_QUOTA;
}
const INTEL_PENALTY = 10;
const INTEL_STREAK_REWARD = 5000;
const INTEL_STREAK_DAYS = 30;
const INTEL_VALID_SCORE = 4;

function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
}
function yesterdayStr() {
  const d = new Date(Date.now() - 86400000);
  return d.getFullYear() + '-' + String(d.getMonth()+1).padStart(2,'0') + '-' + String(d.getDate()).padStart(2,'0');
}

// 加入
app.post('/api/intel/join', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  if (!user) return res.status(401).json({ ok: false, msg: '用户不存在' });
  if (intelMembers.members[user.id]) return res.json({ ok: false, msg: '你已经在情报局了' });
  intelMembers.members[user.id] = {
    joinedAt: Date.now(),
    lastSubmitDate: todayStr(),
    todayCount: 0,
    streak: 0,
    lastRewardStreak: 0,
    debt: 0,
  };
  saveIntelMembers(intelMembers);
  console.log('[情报局] ' + username + ' 加入');
  res.json({ ok: true, member: intelMembers.members[user.id] });
});

// 退出
app.post('/api/intel/leave', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  if (!user) return res.status(401).json({ ok: false, msg: '用户不存在' });
  if (!intelMembers.members[user.id]) return res.json({ ok: false, msg: '你不在情报局' });
  delete intelMembers.members[user.id];
  saveIntelMembers(intelMembers);
  console.log('[情报局] ' + username + ' 退出');
  res.json({ ok: true });
});

// 我的状态
app.get('/api/intel/status', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  if (!user) return res.status(401).json({ ok: false, msg: '用户不存在' });
  const m = intelMembers.members[user.id];
  const bal = getBalance(user.id);
  if (!m) return res.json({ ok: true, joined: false, oranges: bal.oranges, debtLocked: bal.oranges < 0 });
  // 跨天重置 todayCount（不结算，结算由定时器做）
  if (m.lastSubmitDate !== todayStr()) {
    // 只重置计数，不在这里扣款
  }
  res.json({
    ok: true, joined: true,
    todayCount: m.todayCount,
    todayQuota: getIntelQuota(m),
    streak: m.streak,
    debt: m.debt || 0,
    oranges: bal.oranges,
    bound: bal.bound,
    tradeable: bal.tradeable,
    debtLocked: bal.oranges < 0,
  });
});

// ============ 情报局每日结算 ============
function settleIntelDaily() {
  const today = todayStr();
  const yesterday = yesterdayStr();
  if (intelMembers.lastSettleDate === today) return;  // 今天已结算过

  let settled = 0, penalized = 0, rewarded = 0;
  for (const uid of Object.keys(intelMembers.members)) {
    const m = intelMembers.members[uid];
    if (!m) continue;

    // 判断昨天是否达标（lastSubmitDate 应为昨天，且 todayCount >= 10）
    const metQuota = (m.lastSubmitDate === yesterday) && ((m.todayCount || 0) >= getIntelQuota(m));

    if (metQuota) {
      m.streak = (m.streak || 0) + 1;
      // 每满 30 天发一次 5000
      const canReward = (m.streak - (m.lastRewardStreak || 0)) >= INTEL_STREAK_DAYS;
      if (canReward) {
        const b = getBalance(uid);
        addBoundOrange(uid, INTEL_STREAK_REWARD);
        m.lastRewardStreak = m.streak;
        saveLobster(lobsterData);
        rewarded++;
        console.log('[情报局] ' + uid + ' 连续 ' + m.streak + ' 天达标，奖励 ' + INTEL_STREAK_REWARD + ' 🍊');
      }
    } else {
      // 未达标：扣 100，可负，streak 归零
      const b = getBalance(uid);
      deductOrange(uid, INTEL_PENALTY);
      m.debt = (m.debt || 0) + INTEL_PENALTY;
      m.streak = 0;
      m.lastRewardStreak = 0;
      saveLobster(lobsterData);
      penalized++;
      console.log('[情报局] ' + uid + ' 昨日未达标，扣 ' + INTEL_PENALTY + ' 🍊，当前余额 ' + b.oranges);
    }

    // 重置今日计数
    m.todayCount = 0;
    m.lastSubmitDate = today;
    settled++;
  }

  intelMembers.lastSettleDate = today;
  saveIntelMembers(intelMembers);
  if (settled > 0) {
    console.log('[情报局] 结算完成：' + settled + ' 人，惩罚 ' + penalized + '，奖励 ' + rewarded);
  }
}

// 临时测试路由：仅超管可调，测完删
app.post('/api/intel/settle-test', (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!username) return res.status(401).json({ ok: false });
  const user = state.users[username];
  if (!user || !user.isSuperAdmin) return res.status(403).json({ ok: false, msg: '仅超管' });
  settleIntelDaily();
  res.json({ ok: true, members: intelMembers.members, lastSettleDate: intelMembers.lastSettleDate });
});

// 每 30 秒检查一次，到 0:05 就结算
setInterval(() => {
  const now = new Date();
  if (now.getHours() === 0 && now.getMinutes() === 5) {
    settleIntelDaily();
  }
}, 30 * 1000);



// ============ 万能数据站 /api/hub/* ============


// ============ 自动情报爬虫 (最终稳定版) ============
let recentIntelTitles = new Set();
async function fetchIntelFromInternet() {
  try {
    // 使用 60s API 提供的知乎热榜（国内直连非常快，且不会封 IP）
    const res = await fetch('https://60s.viki.moe/v2/zhihu');
    const ct = res.headers.get('content-type');
    if (!ct || !ct.includes('application/json')) throw new Error('60s API returned non-JSON');
    const data = await res.json();
    
    if (!data || !data.data || data.data.length === 0) return;

    // 随机挑一条热搜
    const randomItem = data.data[Math.floor(Math.random() * data.data.length)];
    const hotTitle = randomItem.title || randomItem.name;

    if (!hotTitle) return;

    // 防止抓到相同的标题
    if (recentIntelTitles.has(hotTitle)) return;
    recentIntelTitles.add(hotTitle);
    if (recentIntelTitles.size > 50) {
      const first = recentIntelTitles.values().next().value;
      recentIntelTitles.delete(first);
    }

    // 为了省算力，直接贴热搜，不调 AI 改写了
    let intelText = hotTitle;
    let authorName = '📡 热搜速递';

    const intelItem = {
      id: 'intel-' + crypto.randomBytes(4).toString('hex'),
      text: intelText,
      type: 'gossip',
      author: authorName,
      authorName: authorName,
      time: Date.now(),
      reward: 0
    };
    
    intelData.unshift(intelItem);
    if (intelData.length > 100) intelData = intelData.slice(0, 100);
    saveIntel(intelData);

    io.emit('intel_updated', intelItem);
    console.log(`[情报局] 自动贴上：${intelText}`);
  } catch (err) {
    // 静默失败，防止刷屏报错
    if (err.message !== 'fetch failed' && !err.message.includes('timeout')) {
      // console.error('[情报局] 抓取异常:', err.message);
    }
  }
}

// 启动 5 秒后抓第一次，之后每 2 分钟抓一次（降低频率防封）
setTimeout(fetchIntelFromInternet, 5000);
setInterval(fetchIntelFromInternet, 2 * 60 * 1000);

// ============ 老板总控台 API ============





// ============ 贪吃蛇挂载 ============

// ============ 贪吃蛇唯一挂载 ============
const setupSnakeRouter = require('./snake-router');
setupSnakeRouter(io, {});
// ============ 食材峡谷多人对战 ============
const setupFpsRouter = require('./fps-router');
setupFpsRouter(app, io, { tokens, state, getBalance, deductOrange, addTradeableOrange, addBoundOrange, saveLobster, lobsterData });
// ============ 屏幕共享直播 ============
const setupScreenShare = require('./screen-share-router');
setupScreenShare(io);
// ============ 网址分享 ============
const setupLinks = require('./links-router');
setupLinks(app, { tokens });

// ============ 元旦联欢晚会（12/31 15:00 → 1/2 12:00，视频不中转）============
const setupGala = require('./gala-router');
setupGala(app, io, { tokens, state, saveState });

const isAIBusy = () => !!(chatState.running || isChecking);
const mountAllFeatures = require('./center');
mountAllFeatures(app, io, {
  tokens, state, saveState, tokenTimes,
  lobsterData, saveLobster, getBalance, addOrangeLog, ORANGE_DEFAULT, ORANGE_MAX,
  foodData, saveFood, intelData, saveIntel, marketData, saveMarket,
  listData, saveLists, writingsData, saveWritings, moneyLedgerData, saveMoneyLedger,
  pushMessage, broadcastUserUpdate, broadcastChannels, channelsFor, ensureChannel,
  callAI, io, bus, addObservation,
  addBoundOrange, addTradeableOrange, deductOrange,
  AVATAR_DIR, UPLOAD_DIR,
  handleCommand, kickUser, broadcastToUser, nameToSockets,
  FOOD_DICT,
  isAIBusy,
  callAI,
  config,
});

/* ============ [2026-12-31] 织尾错误兜底：必须挂在**所有**路由之后 ============
   原本只有一个错误中间件（在 2845 行），而 center.js 的全部路由在 3117 行才挂载。
   Express 的错误中间件只护得到「注册在它之前」的路由——
   所以上传/头像/小说/金库… 几十个 center 路由根本没被它盖到，
   它们的未捕获异常会落到 Express 默认处理器，把 **HTML + 完整堆栈**直接吐给客户端。
   生产实测（旧版同一结构）：/api/avatar 传错字段名就返回
   MulterError: Unexpected file field … at /home/deploy/home-chat/node_modules/multer/index.js:123:19
   ——绝对路径 + 依赖位置 + 代码结构全部泄露（渗透报告 P2 补录）。
   实测复现命令（隔离副本）：curl 'localhost:3185/api/__throw_test?b=%7Boops'
   → HTTP 500 / text-html / 1286 字节，包含 thrower.js:3 与 node_modules 全路径。
   ⚠ 形参必须是 (err, req, res, next) 四个：Express 靠形参个数识别错误中间件，
     写成三个会被当成普通中间件，**静默不生效**（最阴的坑）。
   */
app.use(function finalErrorHandler(err, req, res, next) {
  /* [2026-12-31] 响应已开头时不能再写 body。这里**故意不调 next(err)**：
     本站没设 NODE_ENV（= development），Express 默认错误处理器会渲染 HTML 堆栈页；
     靠“headersSent 时 finalhandler 只会 destroy 连接”这种内部行为兜安全太脆，
     直接主动中止，语义明确🍿 */
  if (res.headersSent) {
    console.error('[服务端错误] 响应已发送，中止连接: ' + (req && req.method) + ' ' + (req && req.originalUrl) + ': ' + (err && err.message));
    try { res.destroy ? res.destroy() : res.socket && res.socket.destroy(); } catch (e) {}
    return;
  }
  console.error('[服务端错误] ' + (req && req.method) + ' ' + (req && req.originalUrl) + ': ' + (err && err.stack ? err.stack : err));
  const status = Number(err && err.status) || Number(err && err.statusCode) || 500;
  /* [2026-12-31] Multer 的上传错误不带 status，一律会被归成 500，
     给用户回“服务器内部错误，请稍后重试”是误导（实际是他传错字段/超大）。
     按 Multer 自己的 code 归位到 4xx；堆栈仍然只进日志，不外泄。 */
  const ecode = String((err && err.code) || '');
  const clientUploadErr = /_LIMIT$|^LIMIT_|UNSUPPORTED_FILE_TYPE|UNEXPECTED_FILE|FIELD_VALUE_TOO_LONG/.test(ecode);
  const finalStatus = clientUploadErr ? (ecode === 'LIMIT_FILE_SIZE' ? 413 : 400) : status;
  // <500 是调用方能自己修的错（如 JSON 格式错、上传字段名错），回原文才有用；
  // >=500 是我们的错，message 常带绝对路径（如 ENOENT: open '/home/deploy/…'），只能给通用文案。
  const msg = finalStatus < 500
    ? String((err && err.message) || '请求格式错误').slice(0, 200)
    : '服务器内部错误，请稍后重试';
  res.status(finalStatus).json({ ok: false, msg: msg });
});

const PORT = Number(process.env.PORT) || 3000;
/* [2026-12-28] 监听地址可配，默认保持 0.0.0.0 不改行为（线上现网就是它）。
   渗透报告 P1-3 提到「3000 端口公网直挂」——服务器上建议直接写 BIND_HOST=127.0.0.1，
   nginx 反代到 127.0.0.1:3000 完全够用，且能顺手关掉绕过 nginx 的直连入口。
   默认值不动是为了避免有同学的设备/旧版 APK 直连 IP:3000 时被误伤。 */
const BIND_HOST = process.env.BIND_HOST || '0.0.0.0';
process.on('uncaughtException', (err) => { console.error('[FATAL] Uncaught:', err); });
process.on('unhandledRejection', (reason) => { console.error('[FATAL] Unhandled:', reason); });
server.listen(PORT, BIND_HOST, () => {
  console.log('');
  console.log('========================================');
  console.log(`  聊天服务跑在 http://${BIND_HOST}:${PORT}`);
  console.log('');
  // [安全热修] 口令不再打印到 stdout: pm2 logs / journalctl 会永久留存并可能被共享
  if (process.env.PRINT_SECRETS === '1') {
    console.log(`  管理员口令: ${state.adminSecret}`);
    console.log(`  超级管理员口令: ${lobsterData.superAdminSecret}`);
  }
  console.log('  在聊天框输入 /admin <口令> 即可成为管理员');
  console.log('');
  // console.log(`  设备 API 密钥: ${config.DEVICE_API_KEY}`);
  console.log('  设备推送: POST /api/device/say');
  console.log('========================================');
  console.log('');
});


// ============ 图文广场 API (紧急修复) ============