'use strict';
// ============ 鉴权加固层 ============
// 1) cookie 兜底：有 HttpOnly cookie 时自动补 Authorization 头（旧 ?token= / header 方式完全兼容）
// 2) 登录限速：同 IP 失败 N 次锁定 M 分钟
// 3) 会话撤销：按用户吊销全部 token
// 零依赖（不引 cookie-parser）。

const COOKIE_NAME = 'oc_token';
const COOKIE_MAX_AGE_DAYS = 30;

// ---- cookie 解析/签发 ----
function parseCookies(req) {
  const raw = req.headers.cookie;
  const out = {};
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    let v = part.slice(i + 1).trim();
    try { v = decodeURIComponent(v); } catch (e) { /* 原样 */ }
    out[k] = v;
  }
  return out;
}

function setTokenCookie(res, token) {
  const parts = [
    `${COOKIE_NAME}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',      // [2026-12-30 修复] Strict → Lax：Strict 在部分跨站跳转(如从书签/外链进入)时不携带 cookie，导致刷新后丢登录态
    'Path=/',
    `Max-Age=${COOKIE_MAX_AGE_DAYS * 86400}`,
  ];
  // [2026-12-30 修复] nginx 反代场景：Node.js 看到的是 HTTP 连接，必须信任 X-Forwarded-Proto。
  // 同时增加 X-Forwarded-Ssl 检测，兼容更多反代配置。
  const req = res.req;
  const isHttps = !!(req && (
    req.secure ||
    (req.headers['x-forwarded-proto'] || '').includes('https') ||
    req.headers['x-forwarded-ssl'] === 'on'
  ));
  if (isHttps) {
    parts.push('Secure');
  }
  const prev = res.getHeader('Set-Cookie');
  const arr = Array.isArray(prev) ? prev.slice() : (prev ? [prev] : []);
  arr.push(parts.join('; '));
  res.setHeader('Set-Cookie', arr);
}

function clearTokenCookie(res) {
  const prev = res.getHeader('Set-Cookie');
  const arr = Array.isArray(prev) ? prev.slice() : (prev ? [prev] : []);
  arr.push(`${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`);
  res.setHeader('Set-Cookie', arr);
}

// ---- 中间件：cookie → Authorization 兜底 ----
function cookieAuthFallback(req, res, next) {
  req.cookies = parseCookies(req);
  if (!req.headers.authorization && req.cookies[COOKIE_NAME]) {
    req.headers.authorization = req.cookies[COOKIE_NAME];
    req.authFromCookie = true;
  }
  next();
}

// ---- 登录限速 ----
const FAIL_MAX = 5;
const LOCK_MS = 10 * 60 * 1000;
const WINDOW_MS = 15 * 60 * 1000;
const attempts = new Map(); // ip -> { n, first, lockedUntil }

let SEC = null;
try { SEC = require('./sec-hardening'); } catch (e) { SEC = null; }

function clientIp(req) {
  // P1-2 [安全热修] 原实现取 XFF 首值, 攻击者自填假 IP 即可无限爆破(实测 8 连错未被锁)。
  // [2026-12-29] 统一改用 SEC.clientIpTrusted: 它在配置了 PROXY_SHARED_SECRET 时
  //   会作废无密钥的伪造 X-Real-IP, 优先级高于"最后一跳"这种弱判定。
  if (SEC && typeof SEC.clientIpTrusted === 'function') {
    try { return SEC.clientIpTrusted(req); } catch (e) { /* 退回本地实现 */ }
  }
  const sock = req.socket.remoteAddress || 'unknown';
  const localProxy = sock === '127.0.0.1' || sock === '::1' || sock === '::ffff:127.0.0.1';
  const xf = req.headers['x-forwarded-for'];
  if (localProxy && xf) {
    const hops = String(xf).split(',').map(s => s.trim()).filter(Boolean);
    return hops[hops.length - 1] || sock;
  }
  return sock;
}

function loginBlocked(req) {
  const a = attempts.get(clientIp(req));
  if (!a) return null;
  if (a.lockedUntil && Date.now() < a.lockedUntil) {
    return Math.ceil((a.lockedUntil - Date.now()) / 60000);
  }
  return null;
}

function loginFailed(req) {
  const ip = clientIp(req);
  const now = Date.now();
  let a = attempts.get(ip);
  if (!a || now - a.first > WINDOW_MS) a = { n: 0, first: now, lockedUntil: 0 };
  a.n++;
  if (a.n >= FAIL_MAX) { a.lockedUntil = now + LOCK_MS; a.n = 0; a.first = now; }
  attempts.set(ip, a);
}

function loginOk(req) { attempts.delete(clientIp(req)); }

// 限速中间件（挂在 /api/login /api/register /api/forgot-password 前）
function rateLimitAuth(req, res, next) {
  const mins = loginBlocked(req);
  if (mins) return res.status(429).json({ ok: false, msg: `失败次数过多，请 ${mins} 分钟后再试` });
  next();
}

// ---- 会话撤销 ----
// revokeUserSessions(tokens, tokenTimes, state, saveState, username) → 吊销数量
function revokeUserSessions(ctx, username) {
  const { tokens, tokenTimes, state, saveState } = ctx;
  let n = 0;
  for (const tk of Object.keys(tokens)) {
    if (tokens[tk] === username) { delete tokens[tk]; if (tokenTimes) delete tokenTimes[tk]; n++; }
  }
  if (state && state.tokens) {
    for (const tk of Object.keys(state.tokens)) {
      if (state.tokens[tk] === username) { delete state.tokens[tk]; n++; }
    }
  }
  if (typeof saveState === 'function') saveState();
  return n;
}

module.exports = {
  COOKIE_NAME,
  parseCookies,
  setTokenCookie,
  clearTokenCookie,
  cookieAuthFallback,
  rateLimitAuth,
  loginFailed,
  loginOk,
  loginBlocked,
  revokeUserSessions,
  clientIp,
};
