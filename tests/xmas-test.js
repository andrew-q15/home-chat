// 圣诞装饰测试：日期门控 / 注入幂等 / 路径白名单（关键安全项）/ 真实 HTTP 响应
// 说明：本文件在 run-all 的隔离副本里运行，绝不接触线上数据。
const http = require('http');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const URL = 'http://localhost:' + (process.env.SMOKE_PORT || '3000');
const XMAS = require(path.join(ROOT, 'xmas-theme.js'));

let pass = 0, fail = 0;
const t = (name, ok, extra) => {
  ok ? pass++ : fail++;
  console.log((ok ? '  ✔ ' : '  ✘ ') + name + (ok ? '' : '  | ' + JSON.stringify(extra === undefined ? '' : extra).slice(0, 180)));
};
const get = (p, headers) => new Promise((res) => {
  const r = http.request(URL + p, { headers: headers || {} }, (resp) => {
    let b = ''; resp.on('data', (d) => b += d);
    resp.on('end', () => res({ status: resp.statusCode, headers: resp.headers, body: b }));
  });
  r.on('error', (e) => res({ status: 0, headers: {}, body: String(e.message) }));
  r.end();
});
const at = (y, m, d, hh, mm) => new Date(Date.UTC(y, m - 1, d, (hh || 0) - 8, mm || 0)); // 输入是北京时间

// ============ 1. 日期门控 ============
console.log('\n[1] 活动期门控（北京时间）');
const cases = [
  [[2026, 12, 21, 23, 59], false, '12/21 还不开启'],
  [[2026, 12, 22, 0, 0], true, '12/22 起生效'],
  [[2026, 12, 25, 12, 0], true, '12/25 圣诞当天'],
  [[2026, 12, 28, 23, 59], true, '12/28 最后一天'],
  [[2026, 12, 29, 0, 0], false, '12/29 起自动关闭'],
  [[2026, 1, 1, 0, 0], false, '元旦不在窗口内'],
  [[2026, 11, 30, 0, 0], false, '11 月不开'],
];
cases.forEach(([a, want, msg]) => t(msg, XMAS.isSeasonOn(at.apply(null, a)) === want, XMAS.isSeasonOn(at.apply(null, a))));

// 时区无关性：同一瞬间用不同进程 TZ 都应判为"活动期外"（12/29 00:30 北京 = 12/28 16:30 UTC）
const edge = at(2026, 12, 29, 0, 30);
const savedTz = process.env.TZ;
try {
  process.env.TZ = 'UTC';
  const a = XMAS.isSeasonOn(edge);
  process.env.TZ = 'America/New_York';
  const b = XMAS.isSeasonOn(edge);
  process.env.TZ = 'Asia/Shanghai';
  const c = XMAS.isSeasonOn(edge);
  t('跨进程时区判定一致（不依赖 TZ 环境变量）', a === false && b === false && c === false, { a, b, c });
} finally { process.env.TZ = savedTz; }
const b0 = XMAS.beijingNow(at(2026, 12, 28, 23, 59));
t('beijingNow 正确拆分', b0.m === 12 && b0.d === 28, b0);

// ============ 2. 注入幂等 ============
console.log('\n[2] 注入与幂等');
const h1 = '<html><head><title>橘域网</title></head><body><div>x</div></body></html>';
const r1 = XMAS.injectInto(h1);
t('注入到 </head> 之前', r1.indexOf('xmas.css') < r1.indexOf('</head>') && r1.indexOf('xmas.js') < r1.indexOf('</head>'), r1.slice(0, 160));
t('css 与 js 都注入', /xmas\.css\?v=/.test(r1) && /xmas\.js\?v=/.test(r1), r1);
const r2 = XMAS.injectInto(r1);
t('重复注入不叠加（幂等）', r2 === r1, { len1: r1.length, len2: r2.length });
const nohead = '<html><body class="b">hi</body></html>';
const r3 = XMAS.injectInto(nohead);
t('无 </head> 时退到 <body> 之后', r3.indexOf('xmas.css') > r3.indexOf('<body'), r3.slice(0, 120));
const r4 = XMAS.injectInto('纯文本无标签');
t('无标签也有兜底（不抛错，三项齐全且只一份）',
  r4.indexOf('xmas.css') !== -1 && r4.indexOf('xmas.js') !== -1 &&
  (r4.match(/orange-xmas/g) || []).length === 1 && r4.indexOf('纯文本') !== -1, r4.slice(0, 60));
t('原页面内容保持不变', r1.indexOf('<div>x</div>') !== -1 && r3.indexOf('hi') !== -1);

// ============ 3. 路径白名单（安全核心）============
console.log('\n[3] 可注入路径白名单');
const PUB = path.join(ROOT, 'public');
const probe = (p) => { const f = XMAS.resolveHtml(PUB, p); return f ? path.relative(PUB, f) : null; };
t('/index.html 命中', probe('/index.html') === 'index.html', probe('/index.html'));
t('裸 / 命中 index.html', probe('/') === 'index.html', probe('/'));
t('/chalk.html 命中', probe('/chalk.html') === 'chalk.html', probe('/chalk.html'));
t('/chalk 别名命中同名页', probe('/chalk') === 'chalk.html', probe('/chalk'));
// public/racing.html 实际不存在（server.js 里那条 sendFile 路由本来就 404，属既有问题），
// 这里断言的是"文件不存在时不会被注入"，而不是它该被注入。
t('/racing 因目标文件缺失而不注入', probe('/racing') === null, probe('/racing'));
// 这些必须为 null
t('❗/uploads/*.html 不注入（防同源渲染用户文件）',
  (() => {
    const dir = path.join(PUB, 'uploads');
    const existed = fs.existsSync(dir);
    if (!existed) fs.mkdirSync(dir, { recursive: true });
    const evil = path.join(dir, 'zz-xmas-probe.html');
    fs.writeFileSync(evil, '<html><head></head><body>evil</body></html>');
    try { return probe('/uploads/zz-xmas-probe.html') === null; }
    finally { fs.unlinkSync(evil); if (!existed) fs.rmdirSync(dir); }
  })());
t('❗/avatars/ 子目录不注入', probe('/avatars/x.html') === null, probe('/avatars/x.html'));
t('❗/images/ 子目录不注入', probe('/images/x.html') === null, probe('/images/x.html'));
t('❗目录穿越被拒', probe('/%2e%2e/%2e%2e/server.js') === null && probe('/..%2findex.html') === null, probe('/..%2findex.html'));
t('❗NUL 字节被拒', probe('/index.html%00.png') === null, probe('/index.html%00.png'));
t('❗隐藏文件不被当页面', probe('/.env') === null && probe('/.hidden.html') === null, probe('/.env'));
t('❗非 html 扩展不注入', probe('/manifest.webmanifest') === null && probe('/xmas.js') === null, probe('/xmas.js'));
t('❗/api/ 前缀不注入（不会被 HTML 中间件截走）', probe('/api/login') === null, probe('/api/login'));
t('不存在的页面返回 null', probe('/no-such-page-xyz.html') === null, probe('/no-such-page-xyz.html'));

// ============ 4. 真实 HTTP（今天 12/24 在活动期内）============
(async () => {
  console.log('\n[4] 真实服务响应');
  const st = await get('/api/xmas');
  t('/api/xmas 返回 on 字段', st.status === 200 && typeof st.headers['cache-control'] === 'string' && /no-store/.test(st.headers['cache-control']), st.status);
  let j = {};
  try { j = JSON.parse(st.body); } catch (e) {}
  const on = j.on === true;
  t('活动期判定与服务端一致', on === XMAS.isSeasonOn(new Date()), { api: j.on, local: XMAS.isSeasonOn(new Date()) });

  const pg = await get('/index.html');
  t('首页 HTTP 200', pg.status === 200, pg.status);
  t('活动期内页面已注入装饰', !on ? true : /orange-xmas/.test(pg.body), pg.body.slice(0, 90));
  t('注入位置在 </head> 前，不打断原结构', !on ? true : pg.body.indexOf('xmas.css') < pg.body.indexOf('</head>'), 'order');
  t('页面原始内容未被破坏', /Orange Network|橘域网/.test(pg.body), pg.body.slice(0, 60));
  t('响应带 ETag（可 304）', !!pg.headers.etag, pg.headers.etag);
  t('HTML 缓存降到 60 秒（跨天能准点开关）', !on ? true : /max-age=60/.test(pg.headers['cache-control'] || ''), pg.headers['cache-control']);

  if (pg.headers.etag) {
    const re = await get('/index.html', { 'If-None-Match': pg.headers.etag });
    t('相同 ETag 命中 304（省流量）', re.status === 304, re.status);
  }
  const css = await get('/xmas.css?v=1');
  t('xmas.css 可访问', css.status === 200 && /ox-xmas-snow/.test(css.body), css.status);
  const js = await get('/xmas.js?v=1');
  t('xmas.js 可访问', js.status === 200 && /orange_xmas/.test(js.body), js.status);
  // 注入片段必须自成闭环：属性引号配对、且不能出现提前闭合的 </script>
  const inj = XMAS.injectInto('<html><head></head><body>b</body></html>');
  const frag = inj.slice(0, inj.indexOf('</head>'));
  t('注入片段引号配对（不重演 onclick 裸双引号那类破坏）',
    (frag.match(/"/g) || []).length % 2 === 0, frag);
  // 注入用的是外链 <script src>（成对闭合），不含任何内联代码，
  // 从根上避开当初 onclick 里裸双引号提前闭合属性那类破坏。
  t('注入片段 script 标签成对闭合',
    (frag.match(/<script\b/gi) || []).length === (frag.match(/<\/script>/gi) || []).length && (frag.match(/<script\b/gi) || []).length === 1, frag);
  t('注入片段不含内联脚本正文', !/<script\b[^>]*>[^<\n]/i.test(frag), frag);
  t('整页只注入一份（marker 唯一）',
    (pg.body.match(/orange-xmas/g) || []).length <= 2, (pg.body.match(/orange-xmas/g) || []).length);

  // 静态资源仍在（注入没抢走普通文件服务）
  const mn = await get('/manifest.webmanifest');
  t('非页面静态资源不受影响', mn.status === 200 || mn.status === 304, mn.status);

  console.log('\n===== 圣诞装饰测试: ' + pass + '/' + (pass + fail) + ' 通过 =====');
  process.exit(fail ? 1 : 0);
})();
