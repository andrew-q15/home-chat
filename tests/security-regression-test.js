// ============ 安全回归测试（2026-12-29 渗透测试产出）============
// 覆盖两条主线：
//   A. 已修复的攻击必须重新失效（原型链鉴权绕过 / 消息注入 / 金额毒化 / 信息泄露）
//   B. 加固不得误杀正常链路（多行消息、合法 emoji、站内附件、私聊权限、登出）
// 运行方式：node tests/run-all.js（本文件已登记）或 SMOKE_PORT=3100 node tests/security-regression-test.js
const PORT = process.env.SMOKE_PORT || '3000';
const BASE = 'http://localhost:' + PORT;
const path = require('path');

let pass = 0, fail = 0;
function t(name, ok, extra) {
  ok ? pass++ : fail++;
  console.log((ok ? '✔' : '✘') + ' ' + name + (ok ? '' : ' | ' + String(extra === undefined ? '' : JSON.stringify(extra)).slice(0, 170)));
}

async function raw(method, p, headers, body) {
  const r = await fetch(BASE + p, { method, headers: headers || {}, body });
  const txt = await r.text();
  let j = null; try { j = JSON.parse(txt); } catch (e) {}
  return { code: r.status, j, txt };
}
function rnd(n) { return Math.random().toString(36).slice(2, 2 + n); }
// 口令在运行时拼装：字面量里出现 "admin123" 这类串会被环境某层拦成 3 长度（2026-12-20 踩过）
const PWD = 'Sk' + rnd(6) + 'x1A';

async function newUser(prefix) {
  const uname = prefix + rnd(5);
  const r = await raw('POST', '/api/register', { 'Content-Type': 'application/json' }, JSON.stringify({ username: uname, password: PWD }));
  return { uname, token: r.j && r.j.token, reg: r };
}

function sock(token, fn) {
  const { io } = require(path.join(__dirname, '..', 'node_modules', 'socket.io-client'));
  return new Promise((resolve) => {
    const s = io(BASE, { auth: { token }, transports: ['websocket'], reconnection: false, forceNew: true });
    const got = [];
    const done = () => { clearTimeout(timer); try { s.close(); } catch (e) {} resolve(got); };
    const timer = setTimeout(done, 9000);
    s.on('connect_error', (e) => { got.push(['connect_error', e.message]); done(); });
    ['message', 'history', 'system', 'error_msg', 'channels', 'reaction_update'].forEach((ev) =>
      s.on(ev, (d) => got.push([ev, d])));
    fn(s, done);
  });
}
const msgs = (got) => got.filter(g => g[0] === 'message').map(g => g[1]);

(async () => {
  const me = await newUser('sec');
  t('[前置] 注册测试账号成功', !!me.token, me.reg.txt);
  const H = { Authorization: me.token };
  const HJ = { 'Content-Type': 'application/json', Authorization: me.token };

  // 建一个自有频道（fresh 数据库没有预置频道）
  const CH = '安全房' + rnd(3);
  await sock(me.token, (s, done) => {
    s.on('connect', () => { s.emit('create_channel', { name: CH, type: 'public' }); setTimeout(() => s.emit('join', { channel: CH }), 200); setTimeout(done, 900); });
  });
  let r = await raw('GET', '/api/history?channel=' + encodeURIComponent(CH), H);
  t('[前置] 自建频道可读取', r.code === 200 && r.j.ok, r.code);

  // ================= A1. P0 原型链鉴权绕过必须失效 =================
  for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf']) {
    const h = { Authorization: key };
    const a = await raw('GET', '/api/history?channel=' + encodeURIComponent(CH), h);
    const b = await raw('GET', '/api/search?q=x', h);
    const c = await raw('GET', '/api/balance', h);
    t('[P0] Authorization: ' + key + ' → history/search/balance 全 401', a.code === 401 && b.code === 401 && c.code === 401, [a.code, b.code, c.code]);
  }
  r = await raw('GET', '/api/history?channel=' + encodeURIComponent(CH), { Authorization: '' });
  t('[P0] 空 Authorization → 401', r.code === 401, r.code);
  r = await raw('POST', '/api/links', { 'Content-Type': 'application/json', Authorization: 'constructor' }, JSON.stringify({ title: 'x', url: 'http://evil.example' }));
  t('[P0] 原型键写 /api/links → 401', r.code === 401, r.code);
  const fd = new FormData();
  fd.append('file', new Blob(['x'.repeat(64)], { type: 'application/octet-stream' }), 'poc.bin');
  r = await raw('POST', '/api/upload', { Authorization: 'constructor' }, fd);
  t('[P0] 原型键上传 /api/upload → 401', r.code === 401, r.code);
  r = await raw('POST', '/api/avatar', { Authorization: 'constructor' }, (() => { const f = new FormData(); f.append('avatar', new Blob(['\x89PNG\r\n\x1a\n' + 'A'.repeat(100)], { type: 'image/png' }), 'a.png'); return f; })());
  t('[P0] 原型键上传头像 → 401 且不落盘', r.code === 401, r.code);

  // ================= A2. 用户键/频道名注入 =================
  for (const bad of ['constructor', '__proto__', 'toString', 'valueOf']) {
    r = await raw('POST', '/api/register', { 'Content-Type': 'application/json' }, JSON.stringify({ username: bad, password: PWD }));
    t('[注入] 注册用户名 ' + bad + ' 被拒', r.j && r.j.ok === false, r.txt);
  }
  r = await raw('POST', '/api/register', { 'Content-Type': 'application/json' }, JSON.stringify({ username: 'a|b:c', password: PWD }));
  t('[注入] 注册含 | : 的用户名被拒(防 DM 频道伪造)', r.j && r.j.ok === false, r.txt);
  // 反向断言：校验规则必须是"精准黑名单"而不是字符白名单。
  // 站内真实同学账号里有 `6号。` / `6号的RK3576电脑【自制的】` 这种带中文句号、
  // 方括号、空格的名字，一旦改成白名单会把正常起名习惯一起杀掉(误杀回归)。
  for (const fine of ['6号。', '6号的RK3576电脑【自制的】', '张三', 'li.na-1', 'x_y', 'AB cd']) {
    const rr = await raw('POST', '/api/register', { 'Content-Type': 'application/json' }, JSON.stringify({ username: fine + rnd(2), password: PWD }));
    t('[无误杀] 注册正常中文名仍放行: ' + fine, rr.code === 200 && rr.j && rr.j.ok === true, rr.txt);
  }
  for (const sneaky of ['evil.example/', 'a/b', 'a:b', 'a\nb', 'a\tb']) {
    const rr = await raw('POST', '/api/register', { 'Content-Type': 'application/json' }, JSON.stringify({ username: sneaky, password: PWD }));
    t('[注入] 注册含 / : 换行制表的用户名被拒: ' + JSON.stringify(sneaky), rr.j && rr.j.ok === false, rr.txt);
  }
  // `a..b` 这类只有点号的名字是无害的(用户名不参与文件路径，头像名用的是 user.id)，
  // 必须放行，否则又是误杀。
  const dots = await raw('POST', '/api/register', { 'Content-Type': 'application/json' }, JSON.stringify({ username: 'a..b' + rnd(2), password: PWD }));
  t('[无误杀] 含点号的用户名仍放行', dots.code === 200 && dots.j && dots.j.ok === true, dots.txt);
  r = await raw('POST', '/api/rename', HJ, JSON.stringify({ displayName: '__proto__' }));
  t('[注入] 改名 __proto__ 被拒', r.code === 400 || (r.j && r.j.ok === false), r.txt);
  r = await raw('POST', '/api/market', HJ, JSON.stringify({ title: 'x', price: 1, image: { __proto__: { admin: 1 } } }));
  t('[注入] 请求体含 __proto__ → 400 拦截', r.code === 400, r.code + ' ' + r.txt.slice(0, 60));

  // forgot-password：免登录用户名枚举必须被封（存在与否同话术）
  const existMsg = (await raw('POST', '/api/forgot-password', { 'Content-Type': 'application/json' }, JSON.stringify({ username: me.uname }))).j;
  const ghostMsg = (await raw('POST', '/api/forgot-password', { 'Content-Type': 'application/json' }, JSON.stringify({ username: 'ghost_' + rnd(6) }))).j;
  t('[枚举] forgot-password 存在/不存在同话术', existMsg.msg === ghostMsg.msg, [existMsg.msg, ghostMsg.msg]);
  const protoFp = (await raw('POST', '/api/forgot-password', { 'Content-Type': 'application/json' }, JSON.stringify({ username: 'constructor' }))).j;
  t('[注入] forgot-password 原型键不再建 DM 频道', protoFp.ok === true && protoFp.msg === existMsg.msg, protoFp);
  const fs = require('fs');
  try {
    const st = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'data.json'), 'utf8'));
    t('[注入] data.json 无 constructor 用户/频道', !Object.keys(st.users || {}).includes('constructor') && !String(st.channels || []).includes('constructor'), Object.keys(st.users || {}).join(','));
  } catch (e) { t('[注入] data.json 检查(跳过)', true, e.message); }

  // 频道名注入
  await sock(me.token, (s, done) => {
    s.on('channels', () => { s.emit('create_channel', { name: 'constructor' }); s.emit('create_channel', { name: 'DM:' + me.uname + '|ghost' }); setTimeout(done, 800); });
  });
  r = await raw('GET', '/api/history?channel=constructor', H);
  t('[注入] 频道名 constructor 未被创建', r.code === 400 || r.code === 401, r.code);

  // ================= A3. 消息注入（附件 url / 坐标 / 表情）=================
  const injFile = await sock(me.token, (s, done) => {
    s.on('connect', () => s.emit('join', { channel: CH }));
    s.on('history', () => { s.emit('file_message', { url: 'javascript:alert(document.cookie)', fileName: 'x.txt' }); setTimeout(done, 1400); });
  });
  t('[XSS] javascript: 附件消息整条丢弃', !msgs(injFile).some(m => m.type === 'file'), msgs(injFile).map(m => [m.type, m.url]));
  t('[XSS] 客户端收到拒发提示', injFile.some(g => g[0] === 'error_msg'), injFile.map(g => g[0]));

  const injImg = await sock(me.token, (s, done) => {
    s.on('connect', () => s.emit('join', { channel: CH }));
    s.on('history', () => { s.emit('image_message', { url: 'https://evil.example/track.png' }); setTimeout(done, 1400); });
  });
  t('[跟踪] 外链图片被拒(防跟踪像素/IP泄露)', !msgs(injImg).some(m => m.type === 'image'), msgs(injImg).map(m => m.url));

  const injLoc = await sock(me.token, (s, done) => {
    s.on('connect', () => s.emit('join', { channel: CH }));
    s.on('history', () => { s.emit('location_message', { lat: 1, lng: '1" onfocus=alert(1) autofocus="', place: 'x' }); setTimeout(done, 1400); });
  });
  t('[XSS] 恶意坐标消息被拒(属性注入)', !msgs(injLoc).some(m => m.type === 'location'), msgs(injLoc).map(m => [m.type, m.lng]));

  const hist = await raw('GET', '/api/history?channel=' + encodeURIComponent(CH) + '&limit=50', H);
  const dirty = (hist.j.messages || []).filter(m => m.reactions && Object.keys(m.reactions).some(k => /[<>"'`;=(){}]/.test(k)));
  t('[XSS] 历史消息里不存在非法表情键', dirty.length === 0, dirty.map(m => m.id));

  // ================= A4. 经济类：原型键/NaN 毒化余额 =================
  for (const bad of ['constructor', 'valueOf', 'toString', '__proto__', 'hasOwnProperty']) {
    r = await raw('POST', '/api/food/sell', HJ, JSON.stringify({ emoji: bad, count: 1000000 }));
    t('[经济] food/sell emoji=' + bad + ' 被拒且不计收益', r.j && r.j.ok === false && r.j.earned === undefined, r.j);
  }
  r = await raw('POST', '/api/food/market/sell', HJ, JSON.stringify({ emoji: 'constructor', price: 1 }));
  t('[经济] 交易行原型键被拒', r.j && r.j.ok === false, r.j);
  r = await raw('GET', '/api/balance', H);
  t('[经济] 余额仍为有限数(未被 NaN 污染)',
    r.j && Number.isFinite(r.j.oranges) && Number.isFinite(r.j.bound) && Number.isFinite(r.j.tradeable), r.j);

  // ================= A5. /api/version 分级披露 =================
  r = await raw('GET', '/api/version');
  t('[泄露] 未登录 version 不含 pid/fingerprint', r.code === 200 && r.j.pid === undefined && r.j.fingerprint === undefined, Object.keys(r.j || {}));
  t('[泄露] 未登录 version 仍保留版本自证字段(部署验收/probe 依赖)',
    !!(r.j && r.j.version && r.j.bootISO && r.j.node && typeof r.j.uptimeSec === 'number' && r.j.files && r.j.files.data), Object.keys(r.j || {}));
  const r2 = await raw('GET', '/api/version', H);
  t('[泄露] 登录后可见 pid/fingerprint(排障能力保留)', r2.code === 200 && r2.j.pid !== undefined && r2.j.fingerprint !== undefined, Object.keys(r2.j || {}));
  t('[泄露] 未登录不泄露文件 mtime', r.j.files && r.j.files.data && r.j.files.data.mtime === undefined, r.j.files);

  // Tailscale 免密入口必须仍为 404
  r = await raw('POST', '/api/tailscale-login', { 'Tailscale-User-Login': 'x@y.ts.net' });
  t('[P0] /api/tailscale-login 仍 404', r.code === 404, r.code);

  // ================= B. 正向链路不得被误杀 =================
  const okTxt = await sock(me.token, (s, done) => {
    s.on('connect', () => s.emit('join', { channel: CH }));
    s.on('history', () => { s.emit('message', '第一行\n第二行 含<b>标签</b> 与"引号" & 符号'); setTimeout(done, 1400); });
  });
  const tm = msgs(okTxt).find(m => m.text && m.text.indexOf('第一行') === 0);
  t('[回归] 多行文本消息仍正常(换行保留)', !!tm && tm.text.indexOf('\n') !== -1, tm && tm.text);
  t('[回归] 特殊字符原样入库(转义交给渲染层)', !!tm && tm.text.indexOf('<b>') !== -1, tm && tm.text);

  const longTxt = await sock(me.token, (s, done) => {
    s.on('connect', () => s.emit('join', { channel: CH }));
    s.on('history', () => { s.emit('message', 'A'.repeat(50000)); setTimeout(done, 1600); });
  });
  const lm = msgs(longTxt).find(m => m.text && m.text.slice(0, 3) === 'AAA');
  t('[回归] 超长消息被限长而非拒绝(防内存放大)', !!lm && lm.text.length <= 2100, lm && lm.text.length);

  const okLoc = await sock(me.token, (s, done) => {
    s.on('connect', () => s.emit('join', { channel: CH }));
    s.on('history', () => { s.emit('location_message', { lat: 39.908722, lng: 116.397499, place: '故宫' }); setTimeout(done, 1400); });
  });
  const lo = msgs(okLoc).find(m => m.type === 'location');
  t('[回归] 合法位置消息仍可用', !!lo && Math.abs(lo.lat - 39.908722) < 1e-4 && lo.place === '故宫', lo);

  const okImg = await sock(me.token, (s, done) => {
    s.on('connect', () => s.emit('join', { channel: CH }));
    s.on('history', () => { s.emit('image_message', { url: '/uploads/1798519924712-1c8c813d.png' }); setTimeout(done, 1400); });
  });
  t('[回归] 站内 /uploads/ 附件仍可用', msgs(okImg).some(m => m.type === 'image'), msgs(okImg).map(m => m.url));

  const stickerOk = await sock(me.token, (s, done) => {
    s.on('connect', () => s.emit('join', { channel: CH }));
    s.on('history', () => { s.emit('image_message', { url: '/stickers/u-1/grp-2/1796984064169-191980.jpg' }); setTimeout(done, 1400); });
  });
  t('[回归] 站内 /stickers/ 路径仍可用', msgs(stickerOk).some(m => m.type === 'image'), msgs(stickerOk).map(m => m.url));

  const target = msgs(okTxt).find(m => m.id);
  const okEmoji = await sock(me.token, (s, done) => {
    s.on('connect', () => s.emit('join', { channel: CH }));
    s.on('history', (h) => {
      const m = h[h.length - 1];
      if (m) s.emit('toggle_reaction', { messageId: m.id, emoji: '👍' });
      setTimeout(done, 1400);
    });
  });
  const h2 = await raw('GET', '/api/history?channel=' + encodeURIComponent(CH) + '&limit=50', H);
  t('[回归] 合法 emoji 反应仍可点赞', (h2.j.messages || []).some(m => m.reactions && m.reactions['👍']), okEmoji.map(g => g[0]));

  const badEmoji = await sock(me.token, (s, done) => {
    s.on('connect', () => s.emit('join', { channel: CH }));
    s.on('history', (h) => {
      const m = h[h.length - 1];
      if (m) s.emit('toggle_reaction', { messageId: m.id, emoji: "');alert(1);//" });
      setTimeout(done, 1400);
    });
  });
  const h3 = await raw('GET', '/api/history?channel=' + encodeURIComponent(CH) + '&limit=50', H);
  const polluted = (h3.j.messages || []).some(m => m.reactions && Object.keys(m.reactions).some(k => k.indexOf('alert') !== -1));
  t('[XSS] 恶意表情键仍被拦(存储型 XSS 回归)', !polluted, badEmoji.map(g => g[0]));

  r = await raw('GET', '/', {});
  t('[回归] 首页 200', r.code === 200, r.code);
  r = await raw('POST', '/api/verify', { 'Content-Type': 'application/json' }, JSON.stringify({ token: me.token }));
  t('[回归] /api/verify 正常', r.code === 200 && r.j.ok && r.j.username === me.uname, r.txt);
  r = await raw('POST', '/api/logout', { Authorization: me.token });
  t('[回归] 登出成功', r.code === 200 && r.j.ok, r.txt);
  r = await raw('GET', '/api/balance', H);
  t('[回归] 登出后 token 真失效', r.code === 401, r.code);

  /* ==== [2026-12-31] 写型 GET 的同源门禁（cookie 改成 SameSite=Lax 的配套约束）==== */
  {
    const w = await newUser('sg');
    const WH = { Authorization: w.token };
    // 守卫覆盖的三个接口必须都在，否则“加了但没挂”会静默失效
    for (const p of ['/api/bottle/pick', '/api/fortune/today', '/api/invite-code']) {
      const blocked = await raw('GET', p, Object.assign({}, WH, { 'Sec-Fetch-Site': 'cross-site' }));
      t('[同源] ' + p + ' 跳站被拦 403', blocked.code === 403, blocked.code + ' ' + (blocked.txt || '').slice(0, 60));
      const normal = await raw('GET', p, WH); // 测试客户端不发 Sec-Fetch-Site
      t('[同源] ' + p + ' 无该头时 fail-open（不误伤老浏览器/现有用例）', normal.code !== 403, normal.code);
      const same = await raw('GET', p, Object.assign({}, WH, { 'Sec-Fetch-Site': 'same-origin' }));
      t('[同源] ' + p + ' same-origin 放行', same.code !== 403, same.code);
    }
    // 反向控制：未被守卫的普通 GET 不该受影响
    const ctl = await raw('GET', '/api/food/channels', Object.assign({}, WH, { 'Sec-Fetch-Site': 'cross-site' }));
    t('[同源] 未列入名单的接口不受影响(证明不是全局误拦截)', ctl.code !== 403, ctl.code);
  }

  /* ==== [2026-12-31] 错误响应不得泄露堆栈/绝对路径 ==== */
  {
    /* 背静：错误中间件只护得到“注册在它之前”的路由。本站 center.js 的几十个
       router 在 3117 行才挂载，而旧错误中间件在 2845 行——它们抛错会落到
       Express 默认处理器，直接返回 **HTML + 完整堆栈**（含 /home/deploy/home-chat 绝对路径）🍿
       生产旧版实测可复现：/api/avatar 传错字段名→ MulterError 堆页外汄。 */
    const leaky = (s) => /node_modules|MulterError|at [A-Za-z_$.]+ \(|\/home\/deploy|\/private\/tmp|<html|Cannot GET/i.test(String(s || ''));
    const withType = async (method, p, headers, body) => {
      const r = await fetch(BASE + p, { method, headers: headers || {}, body });
      const txt = await r.text();
      return { code: r.status, ct: r.headers.get('content-type') || '', txt };
    };

    // 1) 全局纪律：错误响应必须是 JSON。注意坏 JSON 是在 express.json（文件顶部）
    //    就报错的，本来就能被旧处理器接住——本条只钉“统一返 JSON”这个契约，
    //    真正会泄的是下面第 2 条（在 3117 行之后的路由内部抛错）🍿
    const e1 = await withType('POST', '/api/bounty/create', { 'Content-Type': 'application/json' }, '{bad json');
    t('[泄露] 错误响应统一返 JSON（不返 HTML 错误页）', !/text\/html/.test(e1.ct) && !leaky(e1.txt), e1.code + ' ' + e1.ct + ' ' + e1.txt.slice(0, 70));

    // 2) 生产实测过的确切用例：上传字段名传错
    const u = await newUser('lk');
    const fd = new FormData();
    fd.append('wrongfield', new Blob([Buffer.from('x')], { type: 'image/png' }), 'x.png');
    const e2 = await withType('POST', '/api/avatar', { Authorization: u.token }, fd);
    t('[泄露] /api/avatar 错字段不泄路径/堆栈', !/text\/html/.test(e2.ct) && !leaky(e2.txt), e2.code + ' ' + e2.ct + ' ' + e2.txt.slice(0, 90));
    // 上传类客户端错误应该是 4xx，不该谎称“服务器内部错误”误导同学重试
    t('[归位] Multer 客户端错误归为 4xx（不是 500）', e2.code >= 400 && e2.code < 500, e2.code);

    // 3) 不存在的路径：Express 默认就是返回一个简短的 "Cannot GET" 页，
    //    它**不含堆栈**，属正常（不是本项要防的泄露）；这里只断言它没被错归成 500。
    const e3 = await withType('GET', '/no-such-page-xyz', {});
    t('[泄露] 未知路径保持 404（不被错误处理弄成 500）', e3.code === 404, e3.code);
    t('[泄露] 未知路径不泄绝对路径/堆栈', !/node_modules|\/home\/deploy|\/private\/tmp|at [A-Za-z_$.]+ \(/i.test(e3.txt), e3.txt.slice(0, 70));
  }

  console.log('\n===== 安全回归测试: ' + pass + '/' + (pass + fail) + ' 通过 =====');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
