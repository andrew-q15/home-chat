// ============ 服务器版本自证 + 徽标注入 回归测试 ============
// [2026-12-28] 新增：/api/version 必须回真 JSON；每个页面左下角必须注入版本徽标；
// 注入不得破坏原有 HTML/CSP/鉴权，也不得抢掉 XMAS 已经设好的缓存头。
const http = require('http');
const fs = require('fs');
const path = require('path');
const PORT = process.env.SMOKE_PORT || '3000';
const BASE = 'http://localhost:' + PORT;
const ROOT = process.cwd();

let pass = 0, fail = 0;
function t(name, ok, extra) {
  ok ? pass++ : fail++;
  console.log((ok ? '✔' : '✘') + ' ' + name + (ok ? '' : ' | ' + String(extra === undefined ? '' : JSON.stringify(extra)).slice(0, 180)));
}
function raw(method, p, headers) {
  return new Promise((res) => {
    const u = new URL(BASE + p);
    const r = http.request({ hostname: u.hostname, port: u.port, path: u.pathname + u.search, method, headers: headers || {} }, (resp) => {
      let b = ''; resp.setEncoding('utf8');
      resp.on('data', (d) => b += d);
      resp.on('end', () => res({ status: resp.statusCode, headers: resp.headers, body: b }));
    });
    r.on('error', (e) => res({ status: 0, headers: {}, body: '', err: e.message }));
    r.end();
  });
}

(async () => {
  // ---- 1. 纯函数层 ----
  const SV = require(path.join(ROOT, 'server-version.js'));
  const info = SV.info(ROOT);
  t('info() 返回 version', !!info.version, info.version);
  t('info() 返回 versionSource', !!info.versionSource, info.versionSource);
  t('bootISO 是 ISO 串', /^\d{4}-\d{2}-\d{2}T/.test(info.bootISO || ''), info.bootISO);
  t('node 版本等于运行时', info.node === process.version, info.node);
  t('fingerprint 12 位十六进制', /^[0-9a-f]{12}$/.test(info.fingerprint || ''), info.fingerprint);
  const live = SV.liveInfo(ROOT);
  t('uptimeSec 单调不减', live.uptimeSec >= info.uptimeSec, info.uptimeSec + '→' + live.uptimeSec);

  // 注入幂等 + 位置
  const h1 = '<html><head><title>x</title></head><body>b</body></html>';
  const r1 = SV.injectInto(h1, info);
  t('注入发生在 </head> 之前', r1.indexOf('orange-version-badge') < r1.indexOf('</head>'));
  const r2 = SV.injectInto(r1, info);
  t('二次注入不产生双份（幂等）', (r2.match(/orange-version-badge/g) || []).length <= 2, (r2.match(/orange-version-badge/g) || []).length);
  const r3 = SV.injectInto('<body>x</body>', info);
  t('无 head 时注入到 body 后仍完整', /<body[^>]*>[\s\S]*orange-version-badge/.test(r3), r3.slice(0, 90));
  // MARKER 本身以 '<!-- ' 开头，所以徽标名出现在 index 5，不是 0
  t('无标签时整体前置且不报错', SV.injectInto('纯文本', info).startsWith('<!-- orange-version-badge-->') === false &&
    SV.injectInto('纯文本', info).startsWith('<!-- orange-version-badge -->'), SV.injectInto('纯文本', info).slice(0, 40));
  // 注入片段自身必须干净：引号配对、script 成对、无内联正文（避开 12-20 裸双引号事故）
  const frag = SV.snippet({ version: 'abc1234', bootISO: '2026-01-01T00:00:00.000Z' });
  t('注入片段引号成对', (frag.match(/"/g) || []).length % 2 === 0, frag);
  t('注入片段 script 标签成对', (frag.match(/<script\b/gi) || []).length === (frag.match(/<\/script>/gi) || []).length, frag);
  t('注入片段不含内联 JS 正文', !/<script\b[^>]*>[^<\n]/i.test(frag), frag);
  t('版本号里的特殊字符被清洗', SV.snippet({ version: "a'b<c>\"d" }).indexOf('abc') !== -1 && !/onerror/i.test(SV.snippet({ version: 'x" onload="evil(' })),
    SV.snippet({ version: 'x" onload="evil(' }));

  // 注入范围（安全）：上传目录/子目录/非 html 一律不进
  const pub = path.join(ROOT, 'public');
  t('/index.html 命中', SV.isInjectablePath(pub, '/index.html') === true);
  t('/ 命中 index', SV.isInjectablePath(pub, '/') === true);
  t('/novels 别名命中', SV.isInjectablePath(pub, '/novels') === true);
  t('/uploads/x.html 被拒（防同源 XSS）', SV.isInjectablePath(pub, '/uploads/x.html') === false);
  t('/avatars/../x 被拒', SV.isInjectablePath(pub, '/../server.js') === false);
  t('/.env 被拒', SV.isInjectablePath(pub, '/.env') === false);
  t('/api/login 不被 HTML 中间件截走', SV.isInjectablePath(pub, '/api/login') === false);
  t('/sw.js 不被注入', SV.isInjectablePath(pub, '/sw.js') === false);
  t('NUL 字节被拒', SV.isInjectablePath(pub, '/index.html%00.png') === false);

  // ---- 2. HTTP 层 ----
  const v = await raw('GET', '/api/version');
  t('GET /api/version → 200', v.status === 200, v.status);
  let vj = null; try { vj = JSON.parse(v.body); } catch (e) {}
  t('返回 JSON 不是 HTML', !!vj && !/^\s*</.test(v.body), v.body.slice(0, 60));
  t('含 version/bootISO/node/uptimeSec/files', !!(vj && vj.version && vj.bootISO && vj.node && typeof vj.uptimeSec === 'number' && vj.files), vj && Object.keys(vj));
  t('头里有 X-Orange-Version', !!v.headers['x-orange-version'], v.headers['x-orange-version']);
  t('接口 no-store', /no-store/.test(v.headers['cache-control'] || ''), v.headers['cache-control']);
  const v2 = await raw('GET', '/api/version');
  t('第二次调用 bootTime 一致（同进程）', vj && JSON.parse(v2.body).bootTime === vj.bootTime);

  // 全站响应都带版本头
  const hp = await raw('GET', '/novels.html');
  t('页面响应也带 X-Orange-Version', !!hp.headers['x-orange-version'], hp.headers['x-orange-version']);
  const nf = await raw('GET', '/no-such-page-xyz.html');
  t('404 也带版本头（便于排查线上版本）', !!nf.headers['x-orange-version'], nf.status);

  // ---- 3. 页面注入实况 ----
  const pages = ['index.html', 'novels.html', 'writing.html', 'wall.html', 'snake.html'];
  for (const p of pages) {
    const r = await raw('GET', '/' + p);
    t(p + ' 已注入徽标', r.status === 200 && /orange-version-badge/.test(r.body), r.status);
    if (r.status === 200) {
      // 注入不能改变原页面主体：关键标记仍在
      const marker = p === 'snake.html' ? /<canvas|THREE/ : /<html/i;
      t(p + ' 原始结构未被破坏', marker.test(r.body), r.body.slice(0, 60));
      t(p + ' 只注入一份', (r.body.match(/orange-version-badge/g) || []).length <= 2, (r.body.match(/orange-version-badge/g) || []).length);
    }
  }
  const idx = await raw('GET', '/index.html');
  t('首页注入版仍小于 400KB（没被翻倍）', idx.body.length < 400000, idx.body.length);
  t('首页 CSP 头未被注入过程丢掉', /content-security-policy/i.test(JSON.stringify(Object.keys(idx.headers))), Object.keys(idx.headers));

  // HTML 必须能被回源校验（否则部署新包用户还看旧页面）
  const cc = idx.headers['cache-control'] || '';
  const ma = /max-age=(\d+)/.exec(cc);
  t('HTML 缓存不超过 60s（新包能及时生效）', !ma || Number(ma[1]) <= 60, cc);
  t('HTML 有 ETag（可 304 省流量）', !!idx.headers.etag, idx.headers.etag);
  if (idx.headers.etag) {
    const re = await raw('GET', '/index.html', { 'If-None-Match': idx.headers.etag });
    t('同 ETag 命中 304', re.status === 304, re.status);
  }
  t('Content-Length 与实际长度一致（没被截断）',
    !idx.headers['content-length'] || Number(idx.headers['content-length']) === Buffer.byteLength(idx.body),
    idx.headers['content-length'] + ' vs ' + Buffer.byteLength(idx.body));

  // 徽标资产可取
  for (const a of ['/version-badge.js', '/version-badge.css']) {
    const r = await raw('GET', a);
    t(a + ' 200 且有内容', r.status === 200 && r.body.length > 200, r.status);
  }
  const js = await raw('GET', '/version-badge.js');
  let compOk = true, compMsg = '';
  try { new Function(js.body); } catch (e) { compOk = false; compMsg = e.message; }
  t('徽标脚本语法正确', compOk, compMsg);
  t('徽标脚本包了 try/catch（不可能弄坏宿主页面）', /try\s*\{/.test(js.body) && /catch/.test(js.body));
  t('徽标脚本会读注入的兜底版本号', /data-version/.test(js.body));

  // ---- 4. 与圣诞注入共存（两个中间件都改 HTML，必须互相不踩）----
  const XM = SV.injectInto((await raw('GET', '/index.html')).body, info);
  t('版本注入对已含标记的页面幂等', XM.indexOf('orange-version-badge') !== -1 &&
    (XM.match(/orange-version-badge/g) || []).length <= 2);

  console.log('\n版本自证测试 ' + pass + '/' + (pass + fail) + ' 通过 =====');
  process.exit(fail ? 1 : 0);
})();
