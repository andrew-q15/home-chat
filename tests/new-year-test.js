// ============ 元旦装饰 + 蛋鸟换装 + 联欢晚会 回归测试 ============
// [2026-12-30] 本轮功能：圣诞下线、元旦上线、蛋鸟换装(50🍊/套)、
//   联欢晚会报名/汇聚参数下发、水体发散修复的静态护栏。
// 跑法：node tests/run-all.js（本文件已登记）或 SMOKE_PORT=3100 node tests/new-year-test.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const BASE = 'http://localhost:' + (process.env.SMOKE_PORT || '3000');

let pass = 0, fail = 0;
const t = (name, ok, extra) => {
  ok ? pass++ : fail++;
  console.log((ok ? '✔' : '✘') + ' ' + name + (ok ? '' : ' | ' + JSON.stringify(extra === undefined ? null : extra).slice(0, 170)));
};
function req(method, p, headers, body) {
  return new Promise((resolve) => {
    const u = new URL(BASE + p);
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: headers || {} }, (res) => {
      let b = ''; res.setEncoding('utf8');
      res.on('data', (d) => b += d);
      res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch (e) {} resolve({ code: res.statusCode, headers: res.headers, body: b, j }); });
    });
    r.on('error', (e) => resolve({ code: 0, headers: {}, body: '', j: null, err: e.message }));
    if (body) r.write(body);
    r.end();
  });
}
const rnd = (n) => Math.random().toString(36).slice(2, 2 + n);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 授权链：注册一个"老板"号 → /admin2 提超管 → /addorange 给测试号发橘子
// （新用户 ORANGE_DEFAULT=0 是产品设计，所以经济类用例必须先发钱，与 novels-test 同口径）
async function openSession(token) {
  const { io } = require(path.join(ROOT, 'node_modules', 'socket.io-client'));
  return await new Promise((resolve) => {
    const s = io(BASE, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 6000, forceNew: true });
    const bail = setTimeout(() => { try { s.close(); } catch (e) {} resolve(null); }, 8000);
    const wait = (ev, ms) => new Promise((res) => { s.once(ev, res); setTimeout(() => res(null), ms || 4000); });
    s.on('connect_error', () => { clearTimeout(bail); resolve(null); });
    s.on('connect', async () => {
      clearTimeout(bail);
      // 关键：聊天命令要求 socket 已进频道（handleCommand 之前有 `if (!channel) return`），
      // 不 join 的话 /admin2、/addorange 会被静默丢弃 —— 上一版就是这么失败的。
      const list = (await wait('channels')) || [];
      let ch = list.find((c) => !String(c).startsWith('DM:')) || '';
      if (!ch) {
        ch = 'nyt' + rnd(3);
        s.emit('create_channel', { name: ch });
        await sleep(400);
      }
      s.emit('join', { channel: ch });
      await wait('history');
      resolve({ s, ch });
    });
  });
}
async function runAs(token, cmds) {
  const sess = await openSession(token);
  if (!sess) return [];
  const replies = [];
  for (const cmd of cmds) {
    replies.push(await sendCmd(sess.s, cmd));
    await sleep(200);
  }
  try { sess.s.close(); } catch (e) {}
  return replies;
}
/* [2026-12-30] 不能把「下一条 system 消息」当作命令回复：服务端还会往频道推
   「xxx 进来了」这类 system 广播，一旦错位，/admin2 的成功回复就会被后一条命令吃掉，
   表现为「只有超级管理员能加橘子」这种**假失败**（本机抖到两次，与产品代码无关）。
   改成按关键字匹配 + 最多重发 3 次；error_msg 仍作为可诊断的失败信号返回。 */
async function sendCmd(sock, cmd, match) {
  match = match || null;
  let last = null;   // 记住最后一次的 error_msg 文本，失败时能看出真实原因而不是 null
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await new Promise((resolve) => {
      let done = false;
      const fin = (v) => { if (done) return; done = true; cleanup(); resolve(v); };
      const onSystem = (m) => { if (!match || String(m).indexOf(match) !== -1) fin(m); };
      const onErr = (m) => fin({ error: m });
      const timer = setTimeout(() => fin(null), 4000);
      function cleanup() {
        clearTimeout(timer);
        try { sock.removeListener('system', onSystem); sock.removeListener('error_msg', onErr); } catch (e) {}
      }
      sock.on('system', onSystem);
      sock.on('error_msg', onErr);
      sock.emit('message', cmd);
    });
    if (r && !r.error) return r;
    if (r) last = r;
    await sleep(400);
  }
  return last;
}

(async () => {
  // ---------- 1. 模块本体（纯函数，不起服务也能测） ----------
  const NY = require(path.join(ROOT, 'new-year-theme.js'));
  const bj = (y, m, d, hh, mm) => new Date(Date.UTC(y, m - 1, d, (hh || 0) - 8, mm || 0));
  console.log('\n[1] 元旦活动期门控（北京时间）');
  [[bj(2026, 12, 29, 23, 59), false, '12/29 还不开'],
   [bj(2026, 12, 30, 0, 0), true, '12/30 起生效'],
   [bj(2026, 12, 31, 23, 59), true, '12/31 跨年夜仍在'],
   [bj(2027, 1, 1, 0, 0), true, '1/1 元旦当天（跨年边界必须安全）'],
   [bj(2027, 1, 3, 23, 59), true, '1/3 末日仍生效'],
   [bj(2027, 1, 4, 0, 0), false, '1/4 起自动下线'],
   [bj(2027, 6, 1, 12, 0), false, '半年后绝不开'],
   [bj(2026, 12, 25, 12, 0), false, '圣诞当天不会误触发元旦'],
  ].forEach(([d, want, msg]) => t(msg, NY.isSeasonOn(d) === want, NY.isSeasonOn(d)));

  console.log('\n[2] 注入片段与路径白名单（安全项）');
  const inj = NY.injectInto('<html><head></head><body>b</body></html>');
  t('注入含 marker', /orange-newyear/.test(inj), '');
  t('注入幂等（重复调不叠加）', NY.injectInto(inj) === inj, '');
  const frag = inj.slice(0, inj.indexOf('</head>'));
  t('注入片段引号成对（不重演 onclick 裸双引号那类破坏）',
    (frag.match(/"/g) || []).length % 2 === 0 && /href="\/ny\.css\?v=1"/.test(frag), frag);
  t('注入只用外链 script（不含内联 JS，CSP 无关）',
    (frag.match(/<script src="/g) || []).length === 1 && !/<script>[^<]/.test(frag), frag);
  const probe = (p) => NY.resolveHtml(path.join(ROOT, 'public'), p);
  t('/index.html 命中', probe('/index.html') !== null, '');
  t('/ 命中 index', probe('/') !== null, '');
  t('❗/uploads/x.html 被拒（防同源 XSS）', probe('/uploads/x.html') === null, '');
  t('❗/../server.js 被拒', probe('/../server.js') === null, '');
  t('❗/.env 被拒', probe('/.env') === null, '');
  t('❗/api/ 不被 HTML 中间件截走', probe('/api/login') === null, '');
  t('❗NUL 字节被拒', probe('/index.html%00.png') === null, '');

  // ---------- 2. 真实服务 ----------
  console.log('\n[3] HTTP：装饰注入与圣诞下线');
  const idx = await req('GET', '/index.html');
  t('首页 200', idx.code === 200, idx.code);
  // 今天(12/30)在活动期内；若非活动期则只验证不注入圣诞
  const st = await req('GET', '/api/newyear');
  const on = !!(st.j && st.j.on);
  t('/api/newyear 返回 on 字段且 no-store', st.code === 200 && typeof st.j.on === 'boolean' && /no-store/.test(st.headers['cache-control'] || ''), st.code);
  t('/api/newyear 带 newYearAt（前端倒计时用）', on ? typeof st.j.newYearAt === 'number' : true, st.j && st.j.newYearAt);
  t('首页不含圣诞注入（圣诞已下线）', !/orange-xmas/.test(idx.body) && !/xmas\.css/.test(idx.body), (idx.body.match(/xmas[^"']{0,20}/g) || []).slice(0, 3));
  t('活动期内页面已注入元旦', !on ? true : (/orange-newyear/.test(idx.body) && /ny\.css/.test(idx.body)), '');
  t('注入位置在 </head> 前', !on ? true : idx.body.indexOf('ny.css') < idx.body.indexOf('</head>'), '');
  const xm = await req('GET', '/api/xmas');
  t('/api/xmas 保留但明确 on:false + retired', xm.code === 200 && xm.j.on === false && xm.j.retired === true, xm.j);
  const css = await req('GET', '/ny.css?v=1');
  t('ny.css 可访问且含装饰类', css.code === 200 && /\.oy-banner/.test(css.body), css.code);
  const js = await req('GET', '/ny.js?v=1');
  t('ny.js 可访问', js.code === 200 && /orange_ny/.test(js.body), js.code);

  console.log('\n[4] 流体修复的静态护栏（防发散回退）');
  // 这三条是本次"波纹越来越大"的修复要点，任何一条被改回去都可能让问题复发
  t('① 粒子注入有每帧总预算', /splashBudget/.test(idx.body), '');
  t('② 钳位时同向速度被清零（旧版只钳 h → 储能极限环）', /if \(v\[i\] > 0\) v\[i\] = 0/.test(idx.body), '');
  t('③ 存在速度硬上限', /vi >\s*14/.test(idx.body), '');
  t('④ 旧的危险写法已消失（只钳高度不动速度）', !/if \(h\[i\]>cap\) h\[i\]=cap; else if \(h\[i\]<-cap\) h\[i\]=-cap;/.test(idx.body), '');

  // ---------- 3. 蛋鸟换装 ----------
  console.log('\n[5] 蛋鸟换装');
  const uname = 'ny' + rnd(5);
  const reg = await req('POST', '/api/register', { 'Content-Type': 'application/json' }, JSON.stringify({ username: uname, password: 'Ny' + rnd(6) + 'x1A' }));
  t('注册测试号', reg.code === 200 && reg.j && reg.j.ok, reg.body && reg.body.slice(0, 80));
  const TK = reg.j && reg.j.token;
  const H = { Authorization: TK };
  const HJ = { 'Content-Type': 'application/json', Authorization: TK };

  t('未登录看不到套装目录', (await req('GET', '/api/egg-bird/skins')).code === 401, '');
  t('没有蛋鸟时不能买套装', (await req('POST', '/api/egg-bird/skin/buy', HJ, JSON.stringify({ id: 'frog' }))).j.ok === false, '');
  // 超管发 1000🍊（够买 8 套），再领养蛋鸟
  let secret = '';
  try { secret = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'lobster.json'), 'utf8')).superAdminSecret || ''; } catch (e) {}
  let funded = false;
  if (!secret) t('读不到 superAdminSecret，跳过经济用例', true, '');
  else {
    // 以 /api/balance 的**实际结果**判定发放是否成功，不靠聊天回复文本配对
    const boss = 'nyboss' + rnd(4);
    const rBoss = await req('POST', '/api/register', { 'Content-Type': 'application/json' }, JSON.stringify({ username: boss, password: 'B' + rnd(7) + 'x1A' }));
    const sess = await openSession(rBoss.j && rBoss.j.token);
    if (!sess) t('建立超管会话', false, 'socket 连不上');
    else {
      const up = await sendCmd(sess.s, '/admin2 ' + secret, '超级管理员');
      t('超管提权可用', up != null && !up.error, up);
      const gnt = await sendCmd(sess.s, '/addorange ' + uname + ' 1000 tradeable', '加 1000');
      try { sess.s.close(); } catch (e) {}
      const bal = await req('GET', '/api/balance', { Authorization: TK });
      funded = !!(bal.j && bal.j.ok && Number(bal.j.oranges) >= 1000);
      t('超管可发橘子（按余额实测判定）', funded, { reply: gnt, oranges: bal.j && bal.j.oranges });
    }
  }

  const bal0 = await req('GET', '/api/balance', H);
  t('测试号已有余额', funded ? bal0.j.oranges >= 1000 : true, bal0.j && bal0.j.oranges);
  const buy = await req('POST', '/api/egg-bird/buy', HJ, JSON.stringify({}));
  t('领养老蛋鸟', buy.j && buy.j.ok === true, buy.j && buy.j.msg);
  if (!buy.j || !buy.j.ok) { t('（领养失败，换装断言跳过）', false, ''); } else {
    const dir = await req('GET', '/api/egg-bird/skins', H);
    t('目录有 8 套且含元旦限定', dir.j.skins.length === 8 && dir.j.skins.some(k => k.id === 'ny2027' && k.limited), dir.j.skins.map(k => k.id));
    t('每套定价 50🍊', dir.j.cost === 50, dir.j.cost);
    const b1 = await req('GET', '/api/balance', H);
    const p1 = await req('POST', '/api/egg-bird/skin/buy', HJ, JSON.stringify({ id: 'frog' }));
    const b2 = await req('GET', '/api/balance', H);
    t('买套装成功并自动穿上', p1.j.ok === true && p1.j.wearing === 'frog', p1.j);
    t('扣款正好 50🍊（走双轨口径）', b2.j.oranges === b1.j.oranges - 50, [b1.j.oranges, b2.j.oranges]);
    t('重复购买同一套被拒', (await req('POST', '/api/egg-bird/skin/buy', HJ, JSON.stringify({ id: 'frog' }))).j.ok === false, '');
    t('原型键套装被拒', (await req('POST', '/api/egg-bird/skin/buy', HJ, JSON.stringify({ id: 'constructor' }))).j.ok === false, '');
    t('不存在的套装被拒', (await req('POST', '/api/egg-bird/skin/buy', HJ, JSON.stringify({ id: '__proto__' }))).j.ok === false, '');
    t('未解锁的套装不能穿', (await req('POST', '/api/egg-bird/skin/wear', HJ, JSON.stringify({ id: 'elite' }))).j.ok === false, '');
    const b3 = await req('GET', '/api/balance', H);
    const w1 = await req('POST', '/api/egg-bird/skin/wear', HJ, JSON.stringify({ id: 'frog' }));
    const b4 = await req('GET', '/api/balance', H);
    t('已解锁后随便换且免费', w1.j.ok === true && b3.j.oranges === b4.j.oranges, [b3.j.oranges, b4.j.oranges]);
    t('可卸下装扮', (await req('POST', '/api/egg-bird/skin/wear', HJ, JSON.stringify({ id: null }))).j.ok === true, '');
    t('mine 回传 wearing 字段', 'wearing' in ((await req('GET', '/api/egg-bird/mine', H)).j.bird || {}), '');
    t('skin-parts 供前端渲染配件', (await req('GET', '/api/egg-bird/skin-parts')).j.ok === true, '');
  }

  // ---------- 4. 联欢晚会 ----------
  console.log('\n[6] 联欢晚会');
  const gs = await req('GET', '/api/gala/status');
  t('status 返回阶段与时间窗', gs.code === 200 && ['before', 'live', 'ended'].indexOf(gs.j.phase) !== -1 && gs.j.startAt && gs.j.endAt, gs.j && gs.j.phase);
  t('匿名看不到节目单（隐私）', Array.isArray(gs.j.lineup) && gs.j.lineup.length === 0, gs.j.lineup);
  t('未登录取汇聚参数 → 401', (await req('GET', '/api/gala/stream')).code === 401, '');
  const str = await req('GET', '/api/gala/stream', H);
  t('登录后可取汇聚参数', str.code === 200 && str.j.ok === true, str.code);
  if (str.j && str.j.relay) {
    t('stream 路径名是纯 ASCII（中文名不进气路径）', /^gala-[0-9a-f]{12}$/.test(str.j.stream), str.j.stream);
    t('gala 页 CSP 放行了汇聚源（否则 WHIP 被 connect-src 拦死）',
      /connect-src[^;]*https:/.test((await req('GET', '/gala.html')).headers['content-security-policy'] || ''), '');
    t('其他页 CSP 不含汇聚源', !/ts\.net|:8445/.test((await req('GET', '/index.html')).headers['content-security-policy'] || ''), '');
  } else {
    t('未配置 GALA_STREAM_BASE 时退回直连模式（relay:false）', str.j.relay === false, str.j && str.j.note);
  }
  const su = await req('POST', '/api/gala/signup', HJ, JSON.stringify({ act: '测试节目' }));
  t('报名接口可用（活动期外应礼貌拒绝而非报错）', su.code === 200 && typeof su.j.ok === 'boolean', su.j);
  if (su.j && su.j.ok) {
    const again = await req('GET', '/api/gala/status', H);
    t('报名后节目单对登录用户可见', again.j.lineup.some(x => x.act === '测试节目'), again.j.lineup);
    await req('POST', '/api/gala/quit', HJ, JSON.stringify({}));
  }
  t('gala.html 可访问', (await req('GET', '/gala.html')).code === 200, '');
  t('晚会页含上台/观看/报名三块', /btnPub|btnSignup/.test((await req('GET', '/gala.html')).body), '');
  t('❗晚会页不出现服务端口令字面量', !/GALA_MTX|process\.env/.test((await req('GET', '/gala.html')).body), '');

  console.log('\n[7] 对战链契约（守住 2026-12-30 那个「一直提示请选择有效对手」的 bug）');
  {
    // 根因复盘：/api/verify 的返回字段是 username，而 egg-bird.html 读的是 u.user，
    // 于是 myUser 恒为 undefined → 对手下拉里过滤不掉自己 → 选中即命中服务端
    // target===username 分支，用户看到「请选择有效的对手」。
    // 这三条断言分别钉住：契约字段名、服务端确实拒绝打自己、以及 ranking 必然含自己
    // （所以前端**必须**过滤，不能指望服务端替它剔除）。
    const v = await req('POST', '/api/verify', { 'Content-Type': 'application/json' }, JSON.stringify({ token: TK }));
    t('★ /api/verify 返回字段名是 username（前端契约，改名即挂）',
      v.code === 200 && v.j.ok === true && typeof v.j.username === 'string' && v.j.username.length > 0, Object.keys(v.j || {}));
    // ranking 含自己这条要求本号确实有鸟；若前置领养因环境没成，
    // 记为「跳过」而不是失败，避免把前置问题误报成契约回归。
    if (buy.j && buy.j.ok) {
      t('★ ranking 会包含自己（前端必须自行过滤，不能依赖服务端剔除）',
        (await req('GET', '/api/egg-bird/ranking')).j.ranking.some(x => x.owner === uname), '');
    } else {
      console.log('ℹ️ 未领养老蛋鸟，跳过 ranking 自含性检查');
    }
    const self = await req('POST', '/api/egg-bird/battle', HJ, JSON.stringify({ target: uname }));
    t('★ 打自己被服务端拒绝（提示语保持可诊断）',
      self.j && self.j.ok === false && /对手/.test(self.j.msg || ''), self.j);
    const proto = await req('POST', '/api/egg-bird/battle', HJ, JSON.stringify({ target: 'constructor' }));
    t('★ 原型键对手被拒且不越权', proto.j && proto.j.ok === false, proto.j);
  }

  console.log('\n[8] 元旦限定的时间门控（纯逻辑，不依赖服务是否活动期）');
  {
    // 复刻路由里的判定：limited 套装只在 NEWYEAR.isSeasonOn 时可购买
    const NYm = require(path.join(ROOT, 'new-year-theme.js'));
    const inSeason = (d) => NYm.isSeasonOn(d);
    t('活动期内 ny2027 可购', inSeason(bj(2027, 1, 1, 10, 0)) === true, '');
    t('活动期外 ny2027 绝版', inSeason(bj(2027, 2, 1, 10, 0)) === false, '');
    // 常驻套装的可购买性由目录字段表达，这里直接断言数据结构本身
    const dir0 = await req('GET', '/api/egg-bird/skins', H);
    const perma = (dir0.j.skins || []).filter(k => !k.limited);
    t('非限定套装存在且都标记 purchasable', perma.length >= 5 && perma.every(k => k.purchasable === true), perma.map(k => k.id + ':' + k.purchasable));
    t('限定套装只有元旦那套', (dir0.j.skins || []).filter(k => k.limited).map(k => k.id).join(',') === 'ny2027', (dir0.j.skins || []).filter(k => k.limited).map(k => k.id));
  }

  console.log('\n===== 元旦/换装/晚会测试: ' + pass + '/' + (pass + fail) + ' 通过 =====');
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(2); });
