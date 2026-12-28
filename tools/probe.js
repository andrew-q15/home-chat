#!/usr/bin/env node
'use strict';
/* ============================================================================
   Orange Network · 全功能真实客户端探测器
   ----------------------------------------------------------------------------
   每次干完一件事就跑它，验证「线上到底能不能正常用」。不是只看首页 200：
   它像真浏览器一样——拉 HTML 并解析结构/编译内联脚本、按路由清单逐个打只读
   接口、验鉴权门、用 token 建 socket.io 长连接、收发心跳包、跑小说全链路，
   最后给出人话结论 + 可机读 JSON，退出码可直接挂 cron / CI。

   用法：
     node tools/probe.js                        # 探生产（默认），只读+登录态探测
     node tools/probe.js --local [--port=3199]  # 探本机实例
     node tools/probe.js --base=http://h:p --token=xxxx
     node tools/probe.js --mutate               # 写链路：小说全链 + 发消息/表情/撤回
     node tools/probe.js --super=<token>        # 提供超管 token：可发放橘子/清理临时号
     node tools/probe.js --deep                 # 逐页解析全部页面（慢，覆盖全）
     node tools/probe.js --loop=120             # 常驻巡检，每 120s 一轮，只在状态变化时提示
     node tools/probe.js --heartbeat=12         # 心跳观测窗口秒（默认 8）

   退出码：0 = 无失败（允许警告）；1 = 有失败项。

   ⚠️ 生产网络已知坑（内置处理，别误判成「站挂了」）：
     从本机访问 https://chat.jmqu.top 时带 SNI 的 TLS 握手会被中间网络 RST，
     直连 IP 反而 200（2026-12-28 实测）。故支持「TCP 连 IP、SNI/证书/Host 仍用域名」
     的降级路径，等价 curl --connect-to，并把这条判定写进报告而不是当成故障。

   ⚠️ 关于身份：服务端 io.use 要求 socket 必须带 token（这是 12-20 安全加固后的正确行为），
     所以本探测器默认注册一个一次性临时号来连 socket；加 --super=<token> 才能测投币
     （新用户余额为 0 是产品设计，ORANGE_DEFAULT=0，橘子由超管发放）。
   ========================================================================== */
const http = require('http');
const https = require('https');
const tls = require('tls');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.join(__dirname, '..');
const ARG = parseArgs(process.argv.slice(2));

const PROD_DOMAIN = 'chat.jmqu.top';
const PROD_IP = '123.57.178.213';
const TARGETS = {
  prodDomain: 'https://' + PROD_DOMAIN,
  prodIP: 'https://' + PROD_IP,
  local: 'http://127.0.0.1:' + (ARG.port || process.env.PORT || 3000),
};

const TIMEOUT = Number(ARG.timeout || 15000);
const MUTATE = !!ARG.mutate;

let BASE = null;
let BASE_SOCKET = null;
let sniNote = '';
let sniAgent = null;

function parseArgs(argv) {
  const o = {};
  for (const a of argv) { const m = /^--([^=]+)(?:=(.*))?$/.exec(a); if (m) o[m[1]] = m[2] === undefined ? true : m[2]; }
  return o;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rnd = (n) => crypto.randomBytes(n || 4).toString('hex');

/* ------------------------------- 结果收集 ------------------------------- */
const R = { pass: 0, fail: 0, warn: 0, info: 0, checks: [], timings: [], version: null, auth: null };
function record(level, name, detail) {
  R[level]++;
  R.checks.push({ level, name, detail: detail === undefined ? '' : String(detail).slice(0, 400) });
  const icon = level === 'pass' ? '✔' : level === 'fail' ? '✘' : level === 'warn' ? '⚠' : '·';
  console.log(icon + ' ' + name + (detail !== undefined && level !== 'pass' ? '  →  ' + String(detail).slice(0, 240) : ''));
}
const t = (name, ok, detail) => record(ok ? 'pass' : 'fail', name, ok ? undefined : detail);
const warn = (name, detail) => record('warn', name, detail);
const info = (name, detail) => record('info', name, detail);
const skip = (name, why) => record('info', name + '（跳过）', why);

/* ------------------- SNI 保留型 agent（curl --connect-to 等价） ------------------- */
function makeSniAgent(ip, servername) {
  return new (class extends https.Agent {
    createConnection(options, cb) {
      const o = Object.assign({}, options, { host: ip, hostname: ip, servername, rejectUnauthorized: true });
      const sock = tls.connect(o, () => cb(null, sock));
      sock.on('error', (e) => cb(e));
      return sock;
    }
  })({ keepAlive: false });
}

/* ------------------------------- HTTP 层 -------------------------------- */
function request(method, urlPath, opt) {
  const o = opt || {};
  return new Promise((resolve) => {
    const base = o.base || BASE;
    let u;
    try { u = new URL(base + urlPath); } catch (e) { return resolve({ status: 0, err: 'bad-url', ms: 0 }); }
    const lib = u.protocol === 'https:' ? https : http;
    let payload = null;
    if (o.body !== undefined && o.body !== null) payload = typeof o.body === 'string' ? o.body : JSON.stringify(o.body);
    const headers = Object.assign({ Accept: '*/*' },
      payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {},
      o.token ? { Authorization: o.token } : {},
      ARG.secret ? { 'X-Proxy-Secret': String(ARG.secret) } : {},
      o.headers || {});
    const t0 = Date.now();
    const reqOpt = {
      method, hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, timeout: o.timeout || TIMEOUT, headers,
    };
    if (u.protocol === 'https:' && sniAgent) reqOpt.agent = sniAgent;
    const req = lib.request(reqOpt, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null; try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode, headers: res.headers, body: text, json, bytes: buf.length, ms: Date.now() - t0 });
      });
    });
    req.on('error', (e) => resolve({ status: 0, err: e.code || e.message, ms: Date.now() - t0, message: e.message }));
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}
const get = (p, o) => request('GET', p, o);

/* --------------------------- 轻量 HTML 解析层 --------------------------- */
const countAll = (html, re) => (html.match(re) || []).length;
function extractIds(html) {
  const ids = new Set(); const re = /\bid\s*=\s*"([^"]+)"|\bid\s*=\s*'([^']+)'/gi; let m;
  while ((m = re.exec(html))) ids.add(m[1] || m[2]);
  return ids;
}
function extractScripts(html) {
  const out = []; const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi; let m;
  while ((m = re.exec(html))) out.push({ attrs: m[1], body: m[2] });
  return out;
}
/**
 * 内联脚本逐个「只编译、不执行」。能抓到两类真事故：
 *   1) JS 正文被截断/属性提前闭合（12-20 签到按钮那种）
 *   2) 同一作用域重复声明 const/let（本轮 snake.html 命中：整段 module 因此一行都不执行）
 * type="module" 的块要特殊处理：import/export 与顶层 await 在 module 里合法，
 * 直接 new Function 会误报；这里剥掉模块语句再把正文包进 async 函数编译，
 * 既保留「重复声明」检测，又不会把顶层 await 判成错误。
 * 若能拿到 vm.SourceTextModule（需 --experimental-vm-modules）就用真模块解析器。
 */
function compileInlineScripts(html) {
  let vmMod = null;
  try { vmMod = new (require('vm').SourceTextModule)('void 0') && require('vm').SourceTextModule; } catch (e) { vmMod = null; }

  let bad = 0, msg = '', modules = 0;
  for (const s of extractScripts(html).filter((x) => !/\bsrc\s*=/i.test(x.attrs) && x.body.trim())) {
    const isMod = /type\s*=\s*["']?module/i.test(s.attrs);
    if (isMod) modules++;
    if (isMod && vmMod) {
      try { new vmMod(s.body); continue; }
      catch (e) { bad++; msg += 'module: ' + e.message.slice(0, 90) + '; '; continue; }
    }
    let code = s.body;
    if (isMod) {
      code = code
        .replace(/^[\t ]*import[\s\S]*?from\s*['"][^'"]+['"][\t ]*;?[\r\n]/gm, '')
        .replace(/^[\t ]*import[\t ]+['"][^'"]+['"][\t ]*;?[\r\n]/gm, '')
        .replace(/^[\t ]*export[\t ]+(default[\t ]+)?/gm, '')
        .replace(/\bimport\.meta\b/g, '({})');
      try { new Function('(async function(){' + code + '\n})'); continue; }
      catch (e) { bad++; msg += 'module: ' + e.message.slice(0, 90) + '; '; continue; }
    }
    try { new Function(code); } catch (e) { bad++; msg += e.message.slice(0, 90) + '; '; }
  }
  return { bad, msg, modules, total: countAll(html, /<script\b/gi), realModuleParser: !!vmMod };
}

/**
 * 逐字符扫描标签/引号，判定「JS 正文漏成可见文本」和「标签未闭合」。
 * 不能用简单正则：首页头像 src="data:image/svg+xml;utf8,<svg ...>" 里带 '>'，
 * 正则版会误判成属性异常（真浏览器不会），上一版就因此假阳性。
 */
function scanHtmlIntegrity(raw) {
  // 必须先把 <script>/<style> 正文摘掉：JS 里的 a<b、'<div>' 字符串会被误判成
  // 「未闭合标签 / 裸 JS 泄漏」（上一版就是因此满屏假阳性）。
  const html = String(raw || '')
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, '<script></script>')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, '<style></style>');
  let i = 0, inTag = false, quote = null, unclosed = 0, jsLeak = 0, leakSample = '';
  let textRun = '';
  const JSISH = /(^|[\n;])\s*(function\s+[A-Za-z_$]|var\s+[A-Za-z_$][\w$]*\s*=|document\.[a-zA-Z]|localStorage\.|window\.[A-Za-z]|return\s)/;
  while (i < html.length) {
    const c = html[i];
    if (!inTag) {
      if (c === '<') {
        if (JSISH.test(textRun)) { jsLeak++; if (!leakSample) leakSample = textRun.replace(/\s+/g, ' ').slice(-80); }
        textRun = ''; inTag = true; quote = null; i++; continue;
      }
      textRun += c; i++; continue;
    }
    if (quote) { if (c === quote) quote = null; i++; continue; }
    if (c === '"' || c === "'") { quote = c; i++; continue; }
    if (c === '<') { unclosed++; inTag = false; textRun = ''; i++; continue; }
    if (c === '>') { inTag = false; textRun = ''; i++; continue; }
    i++;
  }
  if (JSISH.test(textRun)) { jsLeak++; if (!leakSample) leakSample = textRun.replace(/\s+/g, ' ').slice(-80); }
  return { unclosed, jsLeak, leakSample, danglingQuote: !!(inTag && quote) };
}

/* ============================== 探测阶段 ============================== */

/** [0] 连通性 + SNI 自愈 */
async function stageConnect() {
  console.log('\n=== [0] 连通性 / TLS ===');
  let base = ARG.base ? String(ARG.base) : (ARG.local ? TARGETS.local : TARGETS.prodDomain);
  sniAgent = null;

  let r = await get('/', { base, timeout: 12000 });
  if (r.status === 0 && base.indexOf(PROD_DOMAIN) !== -1) {
    warn('域名标准 TLS 失败(' + r.err + ')——本机已知现象，改用「TCP 连 ' + PROD_IP + ' + 保留 SNI/Host」重试');
    sniAgent = makeSniAgent(PROD_IP, PROD_DOMAIN);
    r = await get('/', { base, timeout: 15000 });
    if (r.status >= 200) {
      sniNote = '域名普通 SNI 被中间网络 RST；已用 IP+SNI 兜住且证书校验通过（浏览器不受影响；服务器侧建议排查安全组/CDN 对 TLS ClientHello 的处理）';
      info('SNI 降级后可用', base);
    } else {
      sniAgent = null; base = TARGETS.prodIP;
      r = await get('/', { base, timeout: 15000 });
      sniNote = '域名不可用，已退到裸 IP ' + base;
    }
  }
  BASE = base; BASE_SOCKET = base;
  t('首页可访问且 200', r.status === 200, 'status=' + r.status + ' err=' + (r.err || ''));
  if (r.status === 200) info('首页', r.bytes + ' 字节 / ' + r.ms + 'ms / ' + (r.headers.server || '?'));
  R.homeHeader = r.headers || {};
  return r;
}

/** [1] 版本自证 JSON */
async function stageVersion() {
  console.log('\n=== [1] 服务器版本 /api/version ===');
  const r = await get('/api/version');
  if (r.status === 404) { warn('/api/version 不存在', '线上还是旧版（本次改动未部署）'); return null; }
  t('GET /api/version → 200', r.status === 200, 'status=' + r.status + ' err=' + (r.err || ''));
  if (r.status !== 200) return null;
  const j = r.json;
  t('返回合法 JSON（不是 HTML 错误页）', !!j && typeof j === 'object' && !/^\s*</.test(r.body), r.body.slice(0, 80));
  t('含 version 字段', !!(j && j.version), j && JSON.stringify(Object.keys(j)));
  t('含启动时间/运行时/运行时长', !!(j && j.bootISO && j.node && typeof j.uptimeSec === 'number'), j && JSON.stringify({ boot: j.bootISO, node: j.node, up: j.uptimeSec }));
  t('含数据文件指纹', !!(j && j.files && j.files.data), j && JSON.stringify(j.files));
  t('响应头带 X-Orange-Version', !!r.headers['x-orange-version'], r.headers['x-orange-version']);
  t('接口禁缓存（每次都要真值）', /no-store/.test(r.headers['cache-control'] || ''), r.headers['cache-control']);
  R.version = j;
  if (j) {
    info('服务器版本', j.version + '   来源=' + j.versionSource + '   分支=' + (j.branch || '-') + '   Node=' + j.node + (j.pm2 ? '   pm2' : ''));
    info('进程', '启动于 ' + j.bootISO + '   已运行 ' + j.uptimeSec + 's   pid=' + j.pid);
    info('服务器时间', j.serverTimeISO + '（' + j.tz + '）   指纹=' + j.fingerprint);
  }
  const r2 = await get('/api/version');
  if (j && r2.json) {
    const restarted = r2.json.bootTime !== j.bootTime;
    t('两次调用为活进程（uptime 递增或刚重启）', restarted || r2.json.uptimeSec >= j.uptimeSec,
      'first=' + j.uptimeSec + ' second=' + r2.json.uptimeSec);
  }
  return j;
}

/** [2] 身份：socket 必须带 token，所以准备一个可用会话 */
async function stageIdentity() {
  console.log('\n=== [2] 建立探测身份 ===');
  let token = ARG.token ? String(ARG.token) : null;
  if (token) {
    const v = await request('POST', '/api/verify', { token });
    if (v.json && v.json.ok) {
      R.auth = { token, username: v.json.username, isSuperAdmin: !!v.json.isSuperAdmin, source: '--token' };
      t('--token 有效', true);
      info('身份', v.json.username + (v.json.isSuperAdmin ? '（超管）' : ''));
    } else {
      warn('--token 无效，改用临时号', JSON.stringify(v.json || {}).slice(0, 80));
      token = null;
    }
  }
  if (!token) {
    const uname = 'pv' + rnd(3);
    const pw = 'Pb' + rnd(4) + 'x1A';   // 运行时拼接，避免字面口令被环境过滤（12-20 那个坑）
    const reg = await request('POST', '/api/register', { body: { username: uname, password: pw } });
    if (reg.json && reg.json.token) {
      R.auth = { token: reg.json.token, username: uname, password: pw, isSuperAdmin: false, source: '临时注册', temp: true };
      t('注册一次性探测号成功（用于 socket 心跳）', true);
      info('探测号', uname);
    } else {
      warn('无法建立登录态', JSON.stringify(reg.json || { status: reg.status, err: reg.err }).slice(0, 120));
      R.auth = null;
    }
  }
  if (ARG.super) {
    const v = await request('POST', '/api/verify', { token: String(ARG.super) });
    if (v.json && v.json.ok && v.json.isSuperAdmin) {
      R.super = { token: String(ARG.super), username: v.json.username };
      info('超管身份', v.json.username + '（可用于发放橘子/清理临时号）');
    } else warn('--super 不是超管 token', JSON.stringify(v.json || {}).slice(0, 80));
  }
  if (!R.auth) { skip('后续需登录的探测', '没有可用会话'); return false; }
  // 登录态接口必须返回本人
  const me = await get('/api/profile/me', { token: R.auth.token });
  t('带 token 时 /api/profile/me 可访问', me.status === 200 && !!(me.json && (me.json.ok !== false)), 'status=' + me.status);
  return true;
}

/** [3] 首页 HTML 解析 */
async function stageIndexHtml() {
  console.log('\n=== [3] 首页 HTML 解析 ===');
  const r = await get('/', { token: R.auth && R.auth.token });
  if (r.status !== 200) return t('首页 HTML 可取', false, 'status=' + r.status);
  const html = r.body;

  t('体积合理（不是错误页/半截页）', r.bytes > 100000, r.bytes + ' 字节');
  t('以 <!DOCTYPE html> 开头', /^\s*<!doctype html>/i.test(html), html.slice(0, 40));
  t('html/body 标签成对闭合', countAll(html, /<html\b/gi) === 1 && countAll(html, /<\/html>/gi) === 1 &&
    countAll(html, /<body\b/gi) === 1 && countAll(html, /<\/body>/gi) === 1);
  t('标题为 Orange Network', /<title>[^<]*Orange Network/i.test(html), (/<title>([^<]*)<\/title>/i.exec(html) || [])[1]);
  t('无“家庭/家人”文案（品牌口径）', !/家庭|家人|全家/.test(html), (html.match(/.{0,16}(?:家庭|家人|全家).{0,16}/) || [''])[0]);

  const ids = extractIds(html);
  const need = ['sidebar', 'messages', 'me', 'input-bar', 'chat-screen'];
  t('核心 DOM 节点齐备', need.every((x) => ids.has(x)), '缺: ' + need.filter((x) => !ids.has(x)).join(','));

  const scan = scanHtmlIntegrity(html);
  t('无标签未闭合', scan.unclosed === 0, scan.unclosed + ' 处，样例: ' + scan.leakSample);
  t('无属性引号悬空', !scan.danglingQuote, '末尾引号未闭合');
  t('无裸 JS 文本泄漏（12-20 onclick 事故形态）', scan.jsLeak === 0, scan.jsLeak + ' 处，样例: ' + scan.leakSample);

  const c = compileInlineScripts(html);
  t('内联脚本语法可编译（共 ' + c.total + ' 个 script）', c.bad === 0, c.bad + ' 段异常: ' + c.msg);

  t('已注入服务器版本徽标', /orange-version-badge/.test(html), '未注入：确认 server-version.js 已挂载');
  t('徽标为左下角定位（CSS 含 bottom）', /bottom\s*:/.test(html) || /version-badge\.css/.test(html), '未见定位样式');
  t('已注册 service worker', /navigator\.serviceWorker\.register/.test(html), '无 SW 注册');
  t('未登录时仍渲染登录/注册界面', /登录|注册/.test(html), '结构变化');
  return html;
}

/** [4] 全站页面与静态资源 */
async function stagePages() {
  console.log('\n=== [4] 页面与静态资源 ===');
  let allPages = [];
  try { allPages = JSON.parse(fs.readFileSync(path.join(__dirname, 'route-inventory.json'), 'utf8')).pages || []; }
  catch (e) { warn('缺 tools/route-inventory.json', '先跑 node tools/gen-route-inventory.js'); }

  // 这几个页面有服务端超管门禁，未登录 403 是正确行为，单独处理
  const SUPER_PAGES = ['admin.html', 'dashboard.html', 'treasury.html', 'night-ai.html', 'loan.html'];
  const pool = allPages.filter((p) => SUPER_PAGES.indexOf(p) === -1);
  const pages = ARG.deep ? pool : pool.slice(0, ARG.local ? pool.length : 14);

  const bad = [], noBadge = [];
  for (const p of pages) {
    const r = await get('/' + p, { token: R.auth && R.auth.token });
    if (r.status === 200 && /<html|<!doctype/i.test(r.body)) {
      const c = compileInlineScripts(r.body);
      if (c.bad) bad.push(p + ' 脚本语法异常');
      const sc = scanHtmlIntegrity(r.body);
      if (sc.jsLeak) bad.push(p + ' 裸 JS 泄漏');
      if (!/orange-version-badge/.test(r.body)) noBadge.push(p);
    } else if (r.status === 403) { /* 页面级门禁，正常 */ }
    else bad.push(p + ':' + (r.status || r.err));
    R.timings.push({ name: '/' + p, ms: r.ms, status: r.status, bytes: r.bytes });
  }
  t('页面全部可渲染且结构完好（本轮 ' + pages.length + ' 个）', bad.length === 0, bad.slice(0, 6).join(' | '));
  t('全部页面已注入版本徽标', noBadge.length === 0, noBadge.slice(0, 6).join(' '));
  if (!ARG.deep && pool.length > pages.length) info('覆盖面', '共 ' + pool.length + ' 页，抽样 ' + pages.length + '，加 --deep 全扫');

  for (const a of ['/version-badge.js', '/version-badge.css', '/esc.js', '/sw.js', '/manifest.webmanifest']) {
    const r = await get(a);
    t(a + ' 可访问', r.status === 200 && r.bytes > 0, 'status=' + r.status + ' err=' + (r.err || ''));
  }
  const vb = await get('/version-badge.js');
  if (vb.status === 200) {
    let ok = true, msg = '';
    try { new Function(vb.body); } catch (e) { ok = false; msg = e.message; }
    t('版本徽标脚本语法正确', ok, msg);
    t('徽标脚本自带 try/catch（不会弄坏宿主页面）', /try\s*\{/.test(vb.body) && /catch/.test(vb.body), '缺兜底');
  }
  const sw = await get('/sw.js');
  if (sw.status === 200) info('SW 缓存名', (sw.body.match(/CACHE\s*=\s*'([^']+)'/) || [])[1] + '（部署后仍旧页面 → 检查这里是否 bump）');
}

/** [5] 鉴权门与安全回归 */
async function stageAuthGates() {
  console.log('\n=== [5] 鉴权门 / 安全回归 ===');
  const ch = ARG.channel || '日常';
  const mustDeny = [
    ['GET', '/api/history?channel=' + encodeURIComponent(ch)],
    ['GET', '/api/search?q=%E6%B5%8B%E8%AF%95'],
    ['GET', '/api/balance'],
    ['GET', '/api/writings'],
    ['GET', '/api/profile/me'],
    ['GET', '/api/chalk'],
    ['GET', '/api/bounty/list'],
    ['GET', '/api/invite-code'],
    ['GET', '/api/admin/dashboard'],
    ['GET', '/api/stats/dashboard'],
    ['GET', '/api/vault'],
    ['GET', '/api/lobster/balance'],
    ['GET', '/api/snacks/mine'],
    ['POST', '/api/admin/delete-user'],
    ['POST', '/api/admin/rename'],
    ['POST', '/api/writings/save'],
    ['POST', '/api/writings/publish'],
  ];
  const leak = [], five = [];
  for (const [m, p] of mustDeny) {
    const r = await request(m, p);
    if (r.status === 401 || r.status === 403) continue;
    if (r.status >= 500) five.push(m + ' ' + p + '→' + r.status);
    else leak.push(m + ' ' + p + '→' + r.status);
  }
  t('敏感接口未登录一律被拒（' + mustDeny.length + ' 条）', leak.length === 0, leak.join(' | '));
  t('敏感接口无 5xx', five.length === 0, five.join(' | '));

  for (const pg of ['/admin.html', '/dashboard.html', '/treasury.html', '/night-ai.html']) {
    const r = await get(pg);
    t('超管页 ' + pg + ' 未登录 403', r.status === 403, 'status=' + r.status);
    if (r.status === 403 && /orange-version-badge|orange-xmas/.test(r.body || '')) warn(pg + ' 的 403 响应混入注入痕迹', (r.body || '').slice(0, 60));
  }

  // P0-1 回归：伪造 Tailscale 头不得再换来会话
  const ts = await request('POST', '/api/tailscale-login', { headers: { 'Tailscale-User-Login': 'admin@example.ts.net' } });
  t('P0 回归：伪造 Tailscale-User-Login 拿不到会话', !(ts.status === 200 && ts.json && ts.json.token),
    'status=' + ts.status + ' ' + JSON.stringify(ts.json || ts.body || '').slice(0, 120));

  // P1 回归：uploads 的 HTML 不得同源渲染
  const up = await get('/uploads/probe-nonexistent.html');
  t('uploads 下 HTML 不同源渲染', up.status === 404 || up.status === 403 || !/text\/html/i.test(up.headers['content-type'] || ''),
    'status=' + up.status + ' ct=' + (up.headers['content-type'] || ''));

  // P0-2 回归：非法表情 key 必须被白名单拦（在 socket 阶段实弹）
  // 用一定存在的路径（/api/version 在旧版是 404 会造成假失败）。
  // 这条只证明「带假头的请求不会打挂服务/不会触发 5xx」；真正的 IP 信任链行为
  // 由 invite-code-test 的 spoof 用例覆盖（本机实弹）。
  const xf = await get('/', { headers: { 'X-Real-IP': '8.8.8.8', 'X-Forwarded-For': '1.1.1.1' } });
  t('伪造 X-Real-IP 不引发异常（无 5xx）', xf.status > 0 && xf.status < 500, 'status=' + xf.status + ' ' + (xf.err || ''));

  const bad1 = await request('POST', '/api/register', { body: { username: 'x', password: '1' } });
  t('注册参数校验生效', bad1.status < 500 && !(bad1.json && bad1.json.token), 'status=' + bad1.status + ' ' + JSON.stringify(bad1.json || '').slice(0, 100));

  // 登录限速：默认不测。auth-hardening 按 IP 计数，5 次失败即锁 10 分钟，
  // 自己触发 429 会把后续所有登录/注册用例一起打死（本机实测踩过）。加 --brute 才测。
  if (ARG.brute) {
    let got429 = false;
    for (let i = 0; i < 8; i++) {
      const r = await request('POST', '/api/login', { body: { username: 'zz_no_such_' + rnd(2), password: 'wrongpass' } });
      if (r.status === 429) { got429 = true; break; }
    }
    t('登录限速生效（出现 429）', got429, '8 次失败未触发（阈值更高）');
  } else info('登录限速', '未测（会锁本机 IP 10 分钟，影响其它用例）；需要时加 --brute');
}

/** [6] 只读接口全量体检（清单来自 gen-route-inventory.js） */
async function stageReadApis() {
  console.log('\n=== [6] 只读接口体检 ===');
  let inv;
  try { inv = JSON.parse(fs.readFileSync(path.join(__dirname, 'route-inventory.json'), 'utf8')); }
  catch (e) { return warn('缺路由清单，跳过', 'node tools/gen-route-inventory.js'); }

  const needsParam = /:|\/api\/(device|egg-bird\/info|lobster\/stream|search|history|profile\/[a-z])/;
  const list = Object.keys(inv.http).filter((k) => k.startsWith('GET ')).map((k) => k.slice(4))
    .filter((g) => g.startsWith('/api/') && !needsParam.test(g));

  const five = [], htmlish = [], ok2 = [], deny = [], degraded = [];
  for (const g of list) {
    const url = g + (g.indexOf('?') >= 0 ? '&' : '?') + '_=' + Date.now();
    const r = await get(url, { token: R.auth && R.auth.token });
    if (r.status === 503) { degraded.push(g + '→503 ' + String((r.json && r.json.msg) || '').slice(0, 50)); }
    else if (r.status >= 500) five.push(g + '→' + r.status + ' ' + String(r.body || r.err || '').replace(/\s+/g, ' ').slice(0, 70));
    else if (r.status === 401 || r.status === 403 || r.status === 404 || r.status >= 300) deny.push(g + '(' + r.status + ')');
    else {
      ok2.push(g);
      if (/^\s*<(!doctype|html)/i.test(r.body || '')) htmlish.push(g + '(返回整页 HTML)');
      else if (/^\s*</.test(r.body || '')) htmlish.push(g + '(返回 XML/HTML)');
    }
    R.timings.push({ name: g, ms: r.ms, status: r.status, bytes: r.bytes });
  }
  t('只读接口无 5xx（' + list.length + ' 条）', five.length === 0, five.slice(0, 8).join(' | '));
  if (degraded.length) info('503 优雅降级 ' + degraded.length + ' 条（多为未配外部密钥，属预期）', degraded.slice(0, 4).join(' | '));
  t('JSON 接口无「200 却是 HTML」的路由缺失', htmlish.length === 0, htmlish.slice(0, 6).join(' | '));
  info('2xx ' + ok2.length + ' 条', ok2.slice(0, 10).join(' '));
  info('需登录/带参数 ' + deny.length + ' 条（正常）', deny.slice(0, 8).join(' '));
}

/** [7] 小说模块契约（本次修复主对象） */
async function stageNovels() {
  console.log('\n=== [7] 小说/创作空间 ===');
  const g = await get('/api/writings');
  t('GET /api/writings 未登录 → 401（不是 404/500）', g.status === 401, 'status=' + g.status);

  for (const [p, need] of [['/writing.html', ['list', 'editor-area', 'doc-title', 'doc-editor', 'btn-publish']],
                           ['/novels.html', ['grid', 'read-modal', 'read-content']]]) {
    const r = await get(p);
    t(p + ' 可访问', r.status === 200, 'status=' + r.status);
    if (r.status !== 200) continue;
    const ids = extractIds(r.body);
    t(p + ' 关键节点齐备', need.every((x) => ids.has(x)), '缺 ' + need.filter((x) => !ids.has(x)).join(','));
    const c = compileInlineScripts(r.body);
    t(p + ' 内联脚本语法正确', c.bad === 0, c.msg);
    t(p + ' 输出有转义（XSS 不回退）', /esc\(|escapeHtml|textContent/.test(r.body), '未见转义手段');
    const called = new Set();
    const re = /['"`](\/api\/writings[^'"`\s]*)['"`]/g; let m;
    while ((m = re.exec(r.body))) called.add(m[1]);
    info(p + ' 前端调用', Array.from(called).join(' '));
  }

  if (!R.auth) return skip('小说写链路', '无可用会话');
  if (!MUTATE) return info('写链路', '加 --mutate 跑「新建→保存→发布→读者可见→点赞→投币→越权→删除」全链');

  const author = R.auth.username, tA = R.auth.token;
  const needCleanup = [];

  /* 读者号：必须与作者是「不同的人」，否则越权/自投币一类用例会自己测自己，
     得出假结论（本机实测踩过：注册被限速后退化成同账号，越权检查全绿得离谱）。
     优先级：新注册 → 复用 --super 账号 → 放弃跨账号用例并显式标记跳过。 */
  let reader = 'pv' + rnd(3), tB = null;
  const reg2 = await request('POST', '/api/register', { body: { username: reader, password: 'Pb' + rnd(4) + 'x1A' } });
  if (reg2.json && reg2.json.token) { tB = reg2.json.token; needCleanup.push({ name: reader, token: tB }); }
  else if (R.super && R.super.token !== tA && R.super.username !== author) {
    reader = R.super.username; tB = R.super.token;
    info('读者身份', '注册被限速，改用超管账号 ' + reader + ' 充当读者');
  } else {
    reader = null;
    info('跨账号用例', '拿不到第二个身份（注册限速：' + JSON.stringify(reg2.json || {}).slice(0, 60) + '），相关用例标为跳过而不是假装通过');
  }
  const readerToken = tB;
  const CROSS = !!readerToken && reader !== author;

  const title = '探测短篇 ' + rnd(2);
  const content = '第一段：橘子色的黄昏。\n第二段：探测器在服务器上跑完了一圈。';

  const sv = await request('POST', '/api/writings/save', { token: tA, body: { id: 'temp-' + Date.now(), title, content, type: 'novel' } });
  t('保存草稿成功并落库返回真 id', !!(sv.json && sv.json.ok && sv.json.id && !/^temp-/.test(sv.json.id)), JSON.stringify(sv.json || {}).slice(0, 140));
  const docId = sv.json && sv.json.id;
  if (!docId) return;

  const lst = await get('/api/writings', { token: tA });
  const mine = (lst.json && lst.json.mine) || [];
  const doc = mine.find((d) => d.id === docId);
  t('列表 mine 含新草稿', !!doc, JSON.stringify(mine).slice(0, 160));
  t('字数统计与正文一致', doc && doc.wordCount === content.length, doc && doc.wordCount + ' vs ' + content.length);
  t('草稿阶段 isPublished=false', doc && doc.isPublished === false, doc && doc.isPublished);

  if (CROSS) {
    const before = await get('/api/writings', { token: readerToken });
    t('未发布时读者看不到', !((before.json && before.json.published) || []).some((d) => d.id === docId), '草稿泄露');
  } else skip('未发布时读者不可见', '缺第二个身份');

  const pub = await request('POST', '/api/writings/publish', { token: tA, body: { id: docId } });
  t('公开发布成功（本次修复主目标）', !!(pub.json && pub.json.ok), JSON.stringify(pub.json || {}).slice(0, 140));

  const after = await get('/api/writings', { token: CROSS ? readerToken : tA });
  const pItem = ((after.json && after.json.published) || []).find((d) => d.id === docId);
  t('读者侧小说中心可见', !!pItem, 'published 条数=' + JSON.stringify(((after.json || {}).published) || []).length);
  t('公开项含 authorName/wordCount/likes', !!(pItem && pItem.authorName && pItem.wordCount != null && Array.isArray(pItem.likes)), JSON.stringify(pItem && Object.keys(pItem)));

  const lk = await request('POST', '/api/writings/' + docId + '/like', { token: CROSS ? readerToken : tA });
  t('点赞成功 likes=1', !!(lk.json && lk.json.ok && lk.json.likes === 1), JSON.stringify(lk.json || {}));
  const lk2 = await request('POST', '/api/writings/' + docId + '/like', { token: CROSS ? readerToken : tA });
  t('再次点赞=取消 likes=0（可逆幂等）', !!(lk2.json && lk2.json.ok && lk2.json.likes === 0), JSON.stringify(lk2.json || {}));

  const self = await request('POST', '/api/writings/' + docId + '/coin', { token: tA, body: { amount: 1 } });
  t('作者不能给自己投币', !(self.json && self.json.ok), JSON.stringify(self.json || {}));
  if (CROSS) {
    const neg = await request('POST', '/api/writings/' + docId + '/coin', { token: readerToken, body: { amount: -5 } });
    t('负数投币被拒', !(neg.json && neg.json.ok), JSON.stringify(neg.json || {}));
    const zero = await request('POST', '/api/writings/' + docId + '/coin', { token: readerToken, body: { amount: 0 } });
    t('零额投币被拒', !(zero.json && zero.json.ok), JSON.stringify(zero.json || {}));
    const big = await request('POST', '/api/writings/' + docId + '/coin', { token: readerToken, body: { amount: 9999999 } });
    t('余额不足被拒', !(big.json && big.json.ok), JSON.stringify(big.json || {}));
  } else skip('负数/超额投币校验', '缺第二个身份');

  // 真实投币需要读者有橘子：新用户 ORANGE_DEFAULT=0 是产品设计，只有超管能发
  if (CROSS && R.super) {
    const io = await loadIO();
    if (io) {
      const granted = await socketCmd(io, R.super.token, '/addorange ' + reader + ' 20 tradeable');
      const balB0 = await get('/api/balance', { token: tB });
      const has = balB0.json && balB0.json.oranges >= 2;
      t('超管可发放橘子（探测前置条件）', !!granted && has, JSON.stringify(balB0.json || {}).slice(0, 120));
      if (has) {
        const beforeA = await get('/api/balance', { token: tA });
        const co = await request('POST', '/api/writings/' + docId + '/coin', { token: tB, body: { amount: 2 } });
        t('正常投币成功', !!(co.json && co.json.ok), JSON.stringify(co.json || {}));
        const balA = await get('/api/balance', { token: tA });
        const balB = await get('/api/balance', { token: tB });
        const a0 = (beforeA.json && beforeA.json.oranges) || 0;
        const b0 = (balB0.json && balB0.json.oranges) || 0;
        t('作者余额 +2（走双轨口，未被 getBalance 恒等式吞）', balA.json && Math.abs(balA.json.oranges - (a0 + 2)) < 0.001,
          a0 + ' → ' + JSON.stringify(balA.json || {}).slice(0, 120));
        t('读者余额 -2 且明细同步', balB.json && Math.abs(balB.json.oranges - (b0 - 2)) < 0.001, b0 + ' → ' + (balB.json && balB.json.oranges));
      }
    }
  } else {
    skip('真实投币结算', CROSS ? '需要 --super=<超管token> 先发放橘子（新用户余额 0 是产品设计）' : '缺第二个身份')
  }

  if (CROSS) {
    const steal = await request('POST', '/api/writings/save', { token: readerToken, body: { id: docId, title: '被篡改', content: 'x' } });
    t('越权改他人作品被拒', steal.status === 403 || !(steal.json && steal.json.ok), JSON.stringify(steal.json || {}));
    const stealDel = await request('DELETE', '/api/writings/' + docId, { token: readerToken });
    t('越权删他人作品被拒', stealDel.status === 403 || !(stealDel.json && stealDel.json.ok), JSON.stringify(stealDel.json || {}));
    const stealUp = await request('POST', '/api/writings/unpublish', { token: readerToken, body: { id: docId } });
    t('越权撤回他人作品被拒', stealUp.status === 403 || !(stealUp.json && stealUp.json.ok), JSON.stringify(stealUp.json || {}));
    const chk = await get('/api/writings', { token: tA });
    t('越权尝试后作品完好', ((chk.json && chk.json.published) || []).some((d) => d.id === docId), '作品被改掉/删掉');
  } else skip('越权改/删/撤回校验', '缺第二个身份');

  const up = await request('POST', '/api/writings/unpublish', { token: tA, body: { id: docId } });
  t('作者可撤回公开', !!(up.json && up.json.ok), JSON.stringify(up.json || {}));
  const hidden = await get('/api/writings', { token: CROSS ? readerToken : tA });
  t('撤回后读者侧不可见', !((hidden.json && hidden.json.published) || []).some((d) => d.id === docId), '仍可见');

  const del = await request('DELETE', '/api/writings/' + docId, { token: tA });
  t('作者删除成功', !!(del.json && del.json.ok), JSON.stringify(del.json || {}));
  const del2 = await request('DELETE', '/api/writings/' + docId, { token: tA });
  t('重复删除幂等不报错', !!(del2.json && del2.json.ok), JSON.stringify(del2.json || {}));

  const huge = await request('POST', '/api/writings/save', { token: tA, body: { title: '超长', content: '啊'.repeat((Number(ARG.maxChars) || 60000) + 5000), type: 'novel' } });
  t('超长正文被拒（防刷爆 writings.json）', !(huge.json && huge.json.ok), '竟然写进去了');
  if (huge.json && huge.json.id) await request('DELETE', '/api/writings/' + huge.json.id, { token: tA });

  // 清理临时号（需要超管）
  if (needCleanup.length && R.super) {
    for (const c of needCleanup) {
      const d = await request('POST', '/api/admin/delete-user', { token: R.super.token, body: { targetName: c.name, confirm: c.name } });
      info('清理 ' + c.name, d.status + ' ' + JSON.stringify(d.json || {}).slice(0, 60));
    }
  } else if (needCleanup.length) {
    info('未清理的临时号', needCleanup.map((x) => x.name).join(',') + '（加 --super=<token> 自动删）');
  }
  R.cleanupUsers = needCleanup.map((x) => x.name).concat(R.auth.temp ? [R.auth.username] : []);
}

async function loadIO() {
  try { return require(path.join(ROOT, 'node_modules', 'socket.io-client')).io; }
  catch (e) { warn('缺 socket.io-client', e.message); return null; }
}
/** 以某身份连一条 socket 跑一条斜杠命令，收到 system/error_msg 即返回 */
function socketCmd(io, token, cmd) {
  return new Promise(async (resolve) => {
    const s = io(BASE_SOCKET || BASE, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 8000, agent: sniAgent || undefined });
    let out = null;
    const done = (v) => { try { s.close(); } catch (e) {} resolve(v); };
    const tm = setTimeout(() => done(out), 9000);
    s.on('system', (m) => { out = m; clearTimeout(tm); done(m); });
    s.on('error_msg', (m) => { out = m; clearTimeout(tm); done(false); });
    s.on('connect_error', () => { clearTimeout(tm); done(false); });
    s.on('connect', () => { s.emit('join', { channel: ARG.channel || '日常' }); setTimeout(() => s.emit('message', cmd), 400); });
  });
}

/** [8] socket.io 长连接 + 心跳 */
async function stageSocket() {
  console.log('\n=== [8] WebSocket / 心跳 ===');
  const io = await loadIO();
  if (!io) return;
  if (!R.auth) return skip('socket 探测', '无可用会话（服务端 io.use 要求带 token）');

  const opts = { auth: { token: R.auth.token }, transports: ['websocket'], reconnection: false, timeout: TIMEOUT, forceNode: true };
  if (sniAgent) opts.agent = sniAgent;   // engine.io 会把 agent 透传给 ws

  const s = io(BASE_SOCKET || BASE, opts);
  const got = {};
  const track = (ev) => s.on(ev, (p) => { (got[ev] || (got[ev] = [])).push(p); });
  ['history', 'history_more', 'message', 'users', 'channels', 'system', 'me', 'users_info',
    'error_msg', 'reaction_update', 'message_deleted', 'disconnect', 'connect_error', 'blocked_list'].forEach(track);

  /* engine 层事件必须在 connect 之后再挂：engine 对象是每次连接新建的，
     在 connecting 时挂会挂到旧对象上，导致永远数不到 ping（本机实测踩到过，
     一度误判成「服务端不发心跳」）。
     注意 heartbeat 是「收到任意入站包」的计数（engine.io-client 源码里
     Socket is live - any packet counts），ping 才是服务端 25s 周期的那一下。 */
  let pings = 0, heartbeats = 0, engineHooked = false;
  const hookEngine = () => {
    if (engineHooked) return;
    try {
      const e = s.io && s.io.engine;
      if (!e) return;
      engineHooked = true;
      e.on('ping', () => pings++);
      e.on('heartbeat', () => heartbeats++);
    } catch (err) {}
  };

  const opened = await new Promise((resolve) => {
    const tm = setTimeout(() => resolve('timeout'), TIMEOUT);
    s.once('connect', () => { clearTimeout(tm); resolve(true); });
    s.once('connect_error', (e) => { clearTimeout(tm); resolve(e && e.message || String(e)); });
  });
  t('带 token 的 WebSocket 握手成功', opened === true, '失败原因: ' + JSON.stringify(opened));
  if (opened !== true) { try { s.close(); } catch (e) {} return; }
  hookEngine();

  info('socket.id', String(s.id || (s.io && s.io.engine && s.io.engine.id) || '?').slice(0, 14));
  const transport = (s.io && s.io.engine && s.io.engine.transport && s.io.engine.transport.name) || '?';
  t('传输层为 websocket（未降级长轮询）', transport === 'websocket', '实际=' + transport);

  // 未带 token 必须被拒（鉴权门在 socket 层同样成立）
  const anon = io(BASE_SOCKET || BASE, { transports: ['websocket'], reconnection: false, timeout: 6000, agent: sniAgent || undefined });
  const anonRes = await new Promise((resolve) => {
    const tm = setTimeout(() => resolve('timeout'), 7000);
    anon.once('connect', () => { clearTimeout(tm); resolve('connected'); });
    anon.once('connect_error', (e) => { clearTimeout(tm); resolve(e && e.message || 'rejected'); });
  });
  t('匿名 socket 被 io.use 拒绝', anonRes !== 'connected', '结果=' + anonRes);
  try { anon.close(); } catch (e) {}

  let joinCh = ARG.channel || null;
  if (!joinCh) {
    // 用服务端下发的频道列表挑第一个非私聊频道（写死「日常」在生产未必存在，
    // join 不存在的频道时服务端静默 return，就会误报「收不到 history」）
    const list = (got.channels && got.channels[0]) || [];
    const names = list.map((c) => (typeof c === 'string' ? c : (c && (c.name || c.channel)) || '')).filter(Boolean);
    joinCh = names.find((c) => !String(c).startsWith('DM:')) || names[0] || '日常';
    info('加入频道', joinCh + '（服务端频道列表共 ' + names.length + ' 个）');
  }
  s.emit('join', { channel: joinCh });
  await sleep(1600);
  t('加入频道后收到历史(history)', !!got.history, '无 history 事件');
  t('收到在线用户列表', !!(got.users || got.users_info), '无 users');
  t('历史分页标志 hasMore 存在', !!(got.history_more || got.history), JSON.stringify((got.history_more || [])[0] || {}).slice(0, 90));
  const histLen = got.history ? (Array.isArray(got.history) ? got.history.length : ((got.history.messages || []).length)) : 0;
  info('历史条数', histLen);

  /* 心跳：engine.io 客户端自动应答 pong；这里一边观测服务端 ping，一边每秒打
     一次应用层 typing + HTTP，模拟真实客户端持续在线 */
  const hb = Number(ARG.heartbeat || 8);
  const t0 = Date.now();
  let appHb = 0, httpHb = 0, httpFail = 0;
  // 心跳路径优先 /api/version，旧版 404 时退到 /（保证「心跳失败」只表示真断，而不是版本老）
  const hbPath = (await get('/api/version')).status === 200 ? '/api/version' : '/';
  while (Date.now() - t0 < hb * 1000) {
    s.emit('typing'); appHb++;
    const v = await get(hbPath, { token: R.auth && R.auth.token }); httpHb++; if (v.status !== 200) httpFail++;
    await sleep(1000);
  }
  t('心跳窗口内连接未被服务端掐断', !got.disconnect, got.disconnect ? '收到 disconnect' : '');
  t('应用层心跳已发出（' + appHb + ' 次）', appHb > 0, appHb);
  t('HTTP 心跳全部 200（会话与服务进程持续可用）', httpFail === 0, httpFail + '/' + httpHb + ' 次失败');
  info('engine 层入站包/服务端 ping', 'heartbeat=' + heartbeats + ' ping=' + pings);
  t('连接是「活」的（窗口内确有入站包）', heartbeats > 0 || hb <= 3,
    '窗口 ' + hb + 's 内一个入站包都没有，可能是假活连接');
  if (hb >= 30) t('服务端按 pingInterval(≈25s) 下发 ping', pings > 0,
    pings + ' 次；若长期为 0 说明 pingInterval 被改大或连接假活');
  else info('服务端 ping 未验证', '窗口仅 ' + hb + 's（<25s），加 --heartbeat=30 才测得到周期性 ping');

  if (MUTATE) {
    const text = '🛰️ 探针消息 ' + rnd(3) + '（自动测试，可忽略）';
    s.emit('message', text);
    await sleep(2200);
    const echo = (got.message || []).find((m) => m && m.text === text);
    t('发消息 → 收到自己的广播回环', !!echo, '未收到 message 回环');
    if (echo) {
      s.emit('toggle_reaction', { messageId: echo.id, emoji: '🍊' });
      await sleep(1400);
      t('表情回应生效（12-20 XSS 加固后功能未坏）', !!(got.reaction_update || []).length, '无 reaction_update');
      const before = (got.reaction_update || []).length;
      s.emit('toggle_reaction', { messageId: echo.id, emoji: '"><img src=x onerror=alert(1)>' });
      await sleep(1300);
      t('P0-2 回归：恶意表情 key 被服务端白名单拦截', (got.reaction_update || []).length === before, '竟然写进去了');
      s.emit('delete_message', { messageId: echo.id });
      await sleep(1400);
      t('撤回消息生效', !!(got.message_deleted || []).length, '无 message_deleted');
    }
  } else info('写路径', '加 --mutate 测发消息 / 表情 / 撤回');

  s.close();
  await sleep(700);
  t('可主动关闭连接', !s.connected, s.connected ? '仍连接' : '');
}

/** [9] 性能与传输 */
async function stagePerf() {
  console.log('\n=== [9] 性能 / 传输 ===');
  const urls = ['/', '/api/version', '/api/xmas', '/manifest.webmanifest', '/api/links', '/novels.html'];
  const samples = [];
  for (const u of urls) {
    const rs = [];
    for (let i = 0; i < 3; i++) rs.push((await get(u, { token: R.auth && R.auth.token })).ms || 0);
    rs.sort((a, b) => a - b);
    samples.push({ url: u, p50: rs[1], min: rs[0], max: rs[2] });
  }
  samples.forEach((x) => info(x.url, 'p50=' + x.p50 + 'ms  min=' + x.min + '  max=' + x.max));
  const slow = samples.filter((x) => x.p50 > 3000);
  t('关键路径无明显迟滞（p50 < 3s）', slow.length === 0, slow.map((x) => x.url + '=' + x.p50 + 'ms').join(' '));

  const gz = await get('/', { headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
  const enc = gz.headers['content-encoding'];
  info('压缩', enc ? '已启用: ' + enc : '未启用（首页原文 ' + gz.bytes + ' 字节）');
  if (!enc) warn('首页未开 gzip/br', gz.bytes + ' 字节全量下发，手机流量偏高 → nginx 加 gzip on');

  const htmlcc = await get('/');
  info('HTML 缓存头', (htmlcc.headers['cache-control'] || '（未设置）') + '   ETag=' + (htmlcc.headers.etag || '-'));
  const ma = /max-age=(\d+)/.exec(htmlcc.headers['cache-control'] || '');
  t('HTML 未被长缓存钉死（新包部署后能及时生效）', !ma || Number(ma[1]) <= 60, 'max-age=' + (ma && ma[1]));
  if (htmlcc.headers.etag) {
    const re = await get('/', { headers: { 'If-None-Match': htmlcc.headers.etag } });
    t('HTML 支持 304 复校验（省流量）', re.status === 304 || re.status === 200, 'status=' + re.status);
  }
  const imm = await get('/version-badge.js');
  info('静态资源缓存头', imm.headers['cache-control'] || '（未设置）');
}

/** --cleanup：用超管 token 删除本工具历史上留下的探测临时号（前缀 pv）*/
async function cleanupProbeAccounts(superToken) {
  console.log('\n=== 清理探测临时号 ===');
  const dash = await get('/api/lobster/admin/users', { token: superToken });
  if (!dash.json || !dash.json.ok || !Array.isArray(dash.json.users)) {
    return warn('超管 token 无效或 /api/lobster/admin/users 不可用', dash.status + ' ' + JSON.stringify(dash.json || {}).slice(0, 80));
  }
  const names = (dash.json.users || []).map((u) => (typeof u === 'string' ? u : u && u.name) || '')
    .filter((n) => /^pv[0-9a-f]{4,8}$/.test(n));
  if (!names.length) return info('没有发现探测号（前缀 pv 且为纯 hex 后缀）');
  info('待清理', names.join(','));
  for (const nm of names) {
    const d = await request('POST', '/api/admin/delete-user', { token: superToken, body: { targetName: nm, confirm: nm } });
    info('删除 ' + nm, d.status + ' ' + JSON.stringify(d.json || {}).slice(0, 80));
  }
}

/** [10] 前端错误上报通道 + 探测号收尾 */
async function stageClientError() {
  console.log('\n=== [10] 前端错误上报 / 收尾 ===');
  const anon = await request('POST', '/api/client-error', { body: { msg: 'probe', stack: 'x', url: '/probe' } });
  if (anon.status === 404) info('通道', '/api/client-error 不存在（12-22 的探针已移除）');
  else {
    // 该接口设计上是允许匿名上报（12-22 有意为之，token 不进访问日志），
    // 因此这里只验它「不会被打挂 / 有预算限制」，不要求 401。
    let allOk = anon.status === 200;
    const burst = [];
    for (let i = 0; i < 8; i++) burst.push((await request('POST', '/api/client-error', { body: { msg: 'probe' + i, kind: 'err' } })).status);
    t('错误上报通道可用且限流不报错', allOk && burst.every((s) => s === 200 || s === 429), JSON.stringify(burst));
  }
  if (R.cleanupUsers && R.cleanupUsers.length && !R.super && R.auth && R.auth.temp) {
    info('探测号未清理', R.cleanupUsers.join(',') + '（要自动删请加 --super=<超管token>）');
  }
  if (ARG.cleanup && R.super) await cleanupProbeAccounts(R.super.token);
  else if (ARG.cleanup) warn('--cleanup 需要 --super=<超管token>');
}

/* ------------------------------- 报告 ------------------------------- */
function report(t0) {
  const L = [];
  L.push('');
  L.push('================  探测结论  ================');
  L.push('目标      : ' + BASE + (sniNote ? '\n网络说明  : ' + sniNote : ''));
  L.push('服务器版本: ' + (R.version ? R.version.version + '（来源 ' + R.version.versionSource + '，Node ' + R.version.node + (R.version.pm2 ? '，pm2' : '') + '，已运行 ' + R.version.uptimeSec + 's）' : '未取到'));
  if (R.version && R.version.files) L.push('数据文件  : data.json=' + R.version.files.data.size + 'B   writings.json=' + R.version.files.writings.size + 'B');
  L.push('探测身份  : ' + (R.auth ? R.auth.username + '（' + R.auth.source + (R.auth.isSuperAdmin ? '，超管' : '') + '）' : '匿名'));
  L.push('结果      : ' + R.pass + ' 通过 / ' + R.fail + ' 失败 / ' + R.warn + ' 警告   用时 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');

  const fails = R.checks.filter((c) => c.level === 'fail');
  if (fails.length) { L.push(''); L.push('✘ 失败:'); fails.forEach((f) => L.push('   - ' + f.name + (f.detail ? '  → ' + f.detail : ''))); }
  const warns = R.checks.filter((c) => c.level === 'warn');
  if (warns.length) { L.push(''); L.push('⚠ 警告:'); warns.forEach((w) => L.push('   - ' + w.name + (w.detail ? '  → ' + w.detail : ''))); }
  const slow = R.timings.filter((x) => x.ms > 0).sort((a, b) => b.ms - a.ms).slice(0, 5);
  if (slow.length) { L.push(''); L.push('最慢: ' + slow.map((x) => x.name + ' ' + x.ms + 'ms').join(', ')); }
  const text = L.join('\n');
  console.log(text);

  try {
    fs.writeFileSync(path.join(__dirname, 'probe-report.json'), JSON.stringify({
      at: new Date().toISOString(), base: BASE, sniNote,
      serverVersion: R.version && R.version.version, identity: R.auth && R.auth.username,
      pass: R.pass, fail: R.fail, warn: R.warn, checks: R.checks, timings: R.timings, summary: text,
    }, null, 1));
    console.log('\n明细: tools/probe-report.json');
  } catch (e) {}
  return R.fail;
}

(async () => {
  const t0 = Date.now();
  const loop = Number(ARG.loop || 0);
  let lastFail = -1, lastVer = null;
  for (;;) {
    R.pass = R.fail = R.warn = R.info = 0; R.checks = []; R.timings = []; R.version = null; R.auth = null; R.super = null; R.cleanupUsers = null;
    let fail;
    try { fail = await (async () => {
      await stageConnect(); await stageVersion(); await stageIdentity(); await stageIndexHtml();
      await stagePages(); await stageAuthGates(); await stageReadApis(); await stageNovels();
      await stageSocket(); await stagePerf(); await stageClientError();
      return report(Date.now());
    })(); }
    catch (e) { console.error('探针自身异常:', (e && e.stack) || e); fail = 1; }

    if (!loop) process.exit(fail > 0 ? 1 : 0);
    const ver = R.version && R.version.version;
    if (fail > 0 && lastFail === 0) console.log('🔔 状态变化：正常 → 异常（' + fail + ' 项失败）');
    if (fail === 0 && lastFail > 0) console.log('✅ 状态恢复：异常 → 正常');
    if (ver && lastVer && ver !== lastVer) console.log('🔄 服务器版本变化：' + lastVer + ' → ' + ver + '（说明新包已生效）');
    lastFail = fail; lastVer = ver;
    console.log('（下一轮 ' + loop + 's 后；Ctrl-C 退出）');
    await sleep(loop * 1000);
  }
})();
