'use strict';
/* ============================================================
   Orange Network · 元旦（2027 跨年）装饰服务端门控
   设计完全镜像 xmas-theme.js（那套已被验证过：页面注入、
   只允许 public 根目录、路径穿越/上传目录一律拒绝、ETag 复用）。

   活动期（北京时间）：2026-12-30 00:00 → 2027-01-03 23:59
   跨年安全：判定用「绝对时间戳区间」而不是「月/日区间」，
   因此 12/31 → 1/1 这种跨年边界不会像圣诞那样误判或漏判。
   ============================================================ */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// 北京时间 2026-12-30 00:00:00 = UTC 2026-12-29 16:00:00
const SEASON_START_UTC = Date.UTC(2026, 11, 29, 16, 0, 0);
// 北京时间 2027-01-04 00:00:00 = UTC 2027-01-03 16:00:00（右开）
const SEASON_END_UTC = Date.UTC(2027, 0, 3, 16, 0, 0);
const MARKER = '<!-- orange-newyear -->';

/** 活动期判定（含首末日） */
function isSeasonOn(now) {
  const t = (now || new Date()).getTime();
  return t >= SEASON_START_UTC && t < SEASON_END_UTC;
}

/** 只允许 public 根目录下的 *.html 被注入（安全要求，与 xmas 同源） */
function resolveHtml(publicDir, pathname) {
  let p;
  try { p = decodeURIComponent(pathname); } catch (e) { return null; }
  if (!p || p.indexOf('\0') !== -1) return null;
  if (p.startsWith('/api/') || p.startsWith('/socket.io')) return null;

  const root = path.resolve(publicDir);
  const cands = [];
  if (p === '/' || p.endsWith('/')) cands.push(path.join(root, 'index.html'));
  else if (/\.html?$/i.test(p)) cands.push(path.join(root, p));
  else cands.push(path.join(root, p + '.html'));

  for (const abs0 of cands) {
    const abs = path.resolve(abs0);
    if (path.dirname(abs) !== root) continue;
    const base = path.basename(abs);
    if (base.charAt(0) === '.') continue;
    if (!/\.html?$/i.test(base)) continue;
    try { if (fs.statSync(abs).isFile()) return abs; } catch (e) {}
  }
  return null;
}

function snippet() {
  return MARKER +
    '<link rel="stylesheet" href="/ny.css?v=1">' +
    '<script src="/ny.js?v=1" defer></script>';
}

function injectInto(html) {
  if (html.indexOf('orange-newyear') !== -1) return html; // 幂等
  if (html.indexOf('</head>') !== -1) return html.replace('</head>', snippet() + '\n</head>');
  const m = /<body[^>]*>/i.exec(html);
  if (m) { const end = m.index + m[0].length; return html.slice(0, end) + '\n' + snippet() + html.slice(end); }
  return snippet() + html;
}

/**
 * @param {express.Application} app
 * @param {string} publicDir
 * @param {{now?:()=>Date, force?:boolean}} opts
 */
function mount(app, publicDir, opts) {
  const o = opts || {};
  const on = () => (o.force !== undefined ? !!o.force : isSeasonOn(o.now ? o.now() : new Date()));

  app.get('/api/newyear', (req, res) => {
    const active = on();
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true, on: active,
      from: '2026-12-30', to: '2027-01-03', tz: 'Asia/Shanghai',
      // 前端倒计时用（北京时间 1/1 00:00 = UTC 2026-12-31 16:00）
      newYearAt: Date.UTC(2026, 11, 31, 16, 0, 0),
      serverTime: Date.now(),
    });
  });

  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (!on()) return next();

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
    res.setHeader('Cache-Control', 'public, max-age=60, must-revalidate');
    res.setHeader('X-Orange-NewYear', 'on');
    if (req.method === 'HEAD') return res.end();
    return res.end(out);
  });

  return { isSeasonOn: on, injectInto, resolveHtml };
}

module.exports = { mount, isSeasonOn, injectInto, resolveHtml, snippet, MARKER, SEASON_START_UTC, SEASON_END_UTC };
