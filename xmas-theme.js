'use strict';
/* ============================================================
   Orange Network · 圣诞装饰服务端门控
   - 只在活动期（北京时间 12/22 00:00 – 12/28 23:59）生效；
   - 活动期外本模块完全透传，静态服务行为与改动前一致；
   - 活动期内对 HTML 响应注入 xmas.css / xmas.js，页面文件本身不改写，
     因此 60 个界面无需逐个修改，也不会因合并冲突互相踩。
   时钟统一按 UTC+8 计算，不依赖服务器 TZ 环境变量（阿里云常为 CST，
   但本机/CI 未必），保证判定结果一致。
   ============================================================ */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const START_MD = [12, 22]; // 月/日 起始（含）
const END_MD = [12, 28];   // 月/日 结束（含）
const MARKER = '<!-- orange-xmas -->';

/** 北京时间分解（返回 {m,d}） */
function beijingNow(now) {
  const t = (now || new Date()).getTime() + 8 * 3600 * 1000;
  const u = new Date(t);
  return { m: u.getUTCMonth() + 1, d: u.getUTCDate() };
}

/** 活动期判定（跨年安全：只认 12 月，故 12/22–12/28 不会跨年到 1 月） */
function isSeasonOn(now) {
  const { m, d } = beijingNow(now);
  if (m !== 12) return false;
  return d >= START_MD[1] && d <= END_MD[1];
}

/**
 * 只允许 public 根目录下的页面被注入。
 * 这条限制是安全要求，不只是省事：本中间件挂在 SEC.hardenStatic 之前，
 * 若不限制，攻击者把 evil.html 传进 /uploads/ 后，我们就会用站点自身的 CSP
 * 把它当本站页面渲染（同源执行），等于把已修掉的存储型 XSS 又放回来；
 * 同理 /avatars/、/stickers/ 等用户上传目录也一并被排除在注入范围之外。
 * 60 个界面都在 public 根目录，所以白名单没有功能损失。
 */
function resolveHtml(publicDir, pathname) {
  let p;
  try { p = decodeURIComponent(pathname); } catch (e) { return null; }
  if (!p || p.indexOf('\0') !== -1) return null;
  if (p.startsWith('/api/') || p.startsWith('/socket.io')) return null;

  const root = path.resolve(publicDir);
  const cands = [];
  if (p === '/' || p.endsWith('/')) cands.push(path.join(root, 'index.html'));
  else if (/\.html?$/i.test(p)) cands.push(path.join(root, p));
  else cands.push(path.join(root, p + '.html')); // 别名路由（如 /racing）也只取根目录同名页

  for (const abs0 of cands) {
    const abs = path.resolve(abs0);
    // 必须正好落在根目录：既防 ../ 穿越，也天然排除所有子目录
    if (path.dirname(abs) !== root) continue;
    const base = path.basename(abs);
    if (base.charAt(0) === '.') continue;      // 不吃 .env 之类的隐藏文件
    if (!/\.html?$/i.test(base)) continue;      // 只处理 html
    try { if (fs.statSync(abs).isFile()) return abs; } catch (e) {}
  }
  return null;
}

function snippet() {
  // 带版本参数，配合 sw 缓存版本号一起失效旧副本
  return MARKER +
    '<link rel="stylesheet" href="/xmas.css?v=1">' +
    '<script src="/xmas.js?v=1" defer></script>';
}

/** 注入：优先 </head> 前；没有则插到 <body> 后；都没有就前置 */
function injectInto(html) {
  if (html.indexOf('orange-xmas') !== -1) return html; // 幂等
  if (html.indexOf('</head>') !== -1) return html.replace('</head>', snippet() + '\n</head>');
  const m = /<body[^>]*>/i.exec(html);
  if (m) { const end = m.index + m[0].length; return html.slice(0, end) + '\n' + snippet() + html.slice(end); }
  return snippet() + '\n' + html;
}

/**
 * 挂载
 * @param {express.Application} app
 * @param {string} publicDir 绝对路径
 * @param {{now?:()=>Date, force?:boolean}} opts 测试可用 now/force 覆盖
 */
function mount(app, publicDir, opts) {
  const o = opts || {};
  const on = () => (o.force !== undefined ? !!o.force : isSeasonOn(o.now ? o.now() : new Date()));

  // 前端据此决定是否注入 DOM（也便于以后做"活动期公告"复用）
  app.get('/api/xmas', (req, res) => {
    const active = on();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true, on: active, from: '12-22', to: '12-28', tz: 'Asia/Shanghai' });
  });

  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!on()) return next(); // 活动期外零干预

    const file = resolveHtml(publicDir, req.path);
    if (!file) return next();

    let buf;
    try { buf = fs.readFileSync(file); } catch (e) { return next(); }
    let out;
    try { out = injectInto(buf.toString('utf8')); } catch (e) { return next(); }

    const etag = 'W/"' + crypto.createHash('sha1').update(out).digest('base64').slice(0, 20) + '"';
    if (req.headers['if-none-match'] === etag) return res.status(304).end();

    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('ETag', etag);
    // HTML 只在活动期降为 60 秒：跨天时装饰能按时出现/退场，又不至于每次都回源整个页面
    res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
    res.setHeader('X-Orange-Xmas', 'on');
    if (req.method === 'HEAD') return res.end();
    return res.end(out);
  });

  return { isSeasonOn: on, injectInto, resolveHtml };
}

module.exports = { mount, isSeasonOn, injectInto, resolveHtml, beijingNow, MARKER };
