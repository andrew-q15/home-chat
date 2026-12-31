'use strict';
/* ============================================================
   Orange Network · 服务器版本自证模块
   [2026-12-28 新增] 两个用途：
   1) GET /api/version —— 给自动程序/探针用的「另一个 JSON」，回服务器当前版本、
      启动时间、运行时、数据文件指纹。部署后只要比对这个 JSON 就能确定
      「线上跑的到底是哪一份代码」，不必翻页面、不必 SSH。
   2) 界面左下角显示服务器版本 —— 服务端注入，79 个页面零改动，新增页面自动覆盖。

   版本号来源优先级（tar 包部署里没有 .git，必须还能自证）：
     env SERVER_VERSION > 根目录 COMMIT 文件 > git 提交号 > package.json > unknown

   ⚠️ 中间件顺序说明：server.js 里已有 XMAS.mount 会「自己读文件 + res.end」，
   它排在 express.static 之前抢走 HTML 响应。若本模块也走「读文件+自己响应」，
   两者就会争先后顺序——先注册的赢，另一个整期失效。所以这里改成
   「包装 res.write/res.end 做后处理」：与注册顺序无关，谁的 HTML 都补上徽标，
   并且原样保留下游已经设好的 ETag / Cache-Control（xmas 的 max-age=60 不能被踩）。
   ============================================================ */
const fs = require('fs');
const SEC = require('./sec-hardening'); // [2026-12-29] 深空原型化数据加载
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');

const MARKER = '<!-- orange-version-badge -->';
const BOOT_TIME = Date.now();

let cached = null;

function readGit() {
  const out = { commit: null, commitDate: null, branch: null };
  const run = (cmd) => {
    try {
      return execSync(cmd, { cwd: __dirname, timeout: 1500, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    } catch (e) { return null; }
  };
  out.commit = run('git rev-parse --short=7 HEAD');
  out.commitDate = run('git log -1 --date=iso --pretty=%cd');
  out.branch = run('git rev-parse --abbrev-ref HEAD');
  return out;
}

/** 数据文件指纹：探针据此判断「线上数据文件是不是我预期的那一份」 */
function fileStamp(root, rel) {
  try {
    const st = fs.statSync(path.join(root, rel));
    return { exists: true, size: st.size, mtime: Math.round(st.mtimeMs) };
  } catch (e) { return SEC.deepNull({ exists: false, size: 0, mtime: 0 }); }
}

/** 计算版本信息（进程内缓存：版本随进程重启才会变） */
function info(rootDir) {
  if (cached) return cached;
  const root = rootDir || __dirname;
  const git = readGit();

  let version = git.commit;
  let source = version ? 'git' : null;

  // COMMIT 文件：tar 部署包里没有 .git，靠这个文件自证
  if (!version) {
    try {
      const f = fs.readFileSync(path.join(root, 'COMMIT'), 'utf8').trim();
      if (f) { version = f; source = 'COMMIT-file'; }
    } catch (e) {}
  }

  let appVersion = null;
  try { appVersion = SEC.deepNull(JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))).version || null; } catch (e) {}

  // 手工指定最高优先级（服务器上想钉一个标识时用）
  if (process.env.SERVER_VERSION) { version = String(process.env.SERVER_VERSION).trim(); source = 'env'; }

  if (!version && appVersion) { version = 'pkg-' + appVersion; source = 'package.json'; }
  if (!version) { version = 'unknown'; source = 'unknown'; }

  cached = {
    ok: true,
    name: 'Orange Network',
    version: version,                    // 前端左下角显示这个
    versionSource: source,
    appVersion: appVersion || '0.0.0',
    branch: git.branch || null,
    commitDate: git.commitDate || null,
    bootTime: BOOT_TIME,
    bootISO: new Date(BOOT_TIME).toISOString(),
    uptimeSec: Math.round((Date.now() - BOOT_TIME) / 1000),
    node: process.version,
    pid: process.pid,
    pm2: !!(process.env.NODE_APP_INSTANCE || process.env.PM2_HOME || process.env.pm_id),
    env: process.env.NODE_ENV || 'default',
    serverTime: Date.now(),
    serverTimeISO: new Date().toISOString(),
    tz: 'Asia/Shanghai (UTC+8)',
    files: {
      data: fileStamp(root, 'data.json'),
      writings: fileStamp(root, 'writings.json'),
      lobster: fileStamp(root, 'lobster.json'),
    },
    // 探针摘要：任一项变化都说明「服务被重启 / 代码或运行时变了」
    fingerprint: crypto.createHash('sha1')
      .update([version, BOOT_TIME, appVersion, process.version].join('|')).digest('hex').slice(0, 12),
  };
  return cached;
}

/**
 * uptime / serverTime / files 每次现算，让 /api/version 的运行时字段是活的。
 *
 * [2026-12-31 修复] 原来只有 uptime/serverTime 现算，files 直接继承 info() 的
 * 进程内永久缓存 → 报告的是「开机后第一次调用那一刻」的 mtime/size，冻结至进程结束。
 * 实测后果：我据此误报了一次「data.json 2.6 天未写盘 = P0 数据事故」，
 * 而它只是缓存快照；真实写盘一直正常。诊断工具自己说谎比 bug 更危险。
 * 版本/git 等真·不变量仍走缓存（它们只在重启后才变）。
 */
function liveInfo(rootDir) {
  const base = info(rootDir);
  const now = Date.now();
  const root = rootDir || __dirname;
  return Object.assign({}, base, {
    uptimeSec: Math.round((now - base.bootTime) / 1000),
    serverTime: now,
    serverTimeISO: new Date(now).toISOString(),
    files: {
      data: fileStamp(root, 'data.json'),
      writings: fileStamp(root, 'writings.json'),
      lobster: fileStamp(root, 'lobster.json'),
    },
  });
}

/* ---------- 注入片段：属性一律单引号、标签成对闭合（避开 12-20 onclick 裸双引号那类破坏） ---------- */
function safeVer(v) { return (String(v || 'dev').replace(/[^0-9A-Za-z._-]/g, '') || 'dev').slice(0, 24); }

function snippet(v) {
  const badge = safeVer(v.version);
  const boot = String(v.bootISO || '').replace(/[^0-9T:.\-+Z]/g, '');
  return MARKER +
    '<link rel="stylesheet" href="/version-badge.css?v=' + badge + '">' +
    '<script src="/version-badge.js?v=' + badge + '" defer' +
    " data-version='" + badge + "'" +
    " data-boot='" + boot + "'" +
    '></script>';
}

/** 幂等注入：优先 </head> 前；没 </head> 就 <body> 后；都没有就整体前置。绝不改写已有标签。 */
function injectInto(html, v) {
  if (!html || html.indexOf('orange-version-badge') !== -1) return html;
  const frag = snippet(v);
  if (html.indexOf('</head>') !== -1) return html.replace('</head>', frag + '\n</head>');
  const m = /<body[^>]*>/i.exec(html);
  if (m) { const end = m.index + m[0].length; return html.slice(0, end) + '\n' + frag + html.slice(end); }
  return frag + '\n' + html;
}

/**
 * 只允许 public 根目录的 *.html 被注入。
 * 这条是安全要求不是省事：/uploads/ 里的 HTML 一旦以本站 CSP、本站同源渲染，
 * 等于把 2026-12-20 修掉的存储型 XSS 重新打开。上传目录一律排除。
 */
function isInjectablePath(publicDir, pathname) {
  let p;
  try { p = decodeURIComponent(pathname || ''); } catch (e) { return false; }
  if (!p || p.indexOf('\0') !== -1 || p.indexOf('\\') !== -1 || p.indexOf('..') !== -1) return false;
  if (p.indexOf('/api/') === 0 || p.indexOf('/socket.io') === 0) return false;
  const BLOCKED = ['/uploads/', '/avatars/', '/stickers/', '/system-stickers/', '/list-icons/', '/images/', '/icons/', '/night-outputs/'];
  if (BLOCKED.some((b) => p.indexOf(b) === 0)) return false;

  const root = path.resolve(publicDir);
  const cands = (p === '/' || p.endsWith('/')) ? [path.join(root, 'index.html')]
    : (/\.html?$/i.test(p) ? [path.join(root, p)] : [path.join(root, p + '.html')]);
  for (const c of cands) {
    const abs = path.resolve(c);
    if (path.dirname(abs) !== root) continue;
    const base = path.basename(abs);
    if (base.charAt(0) === '.') continue;
    if (!/\.html?$/i.test(base)) continue;
    try { if (fs.statSync(abs).isFile()) return true; } catch (e) {}
  }
  return false;
}

/** 挂载 @param {{publicDir?:string, rootDir?:string}} opts */
function mount(app, opts) {
  const o = opts || {};
  const publicDir = o.publicDir || path.join(__dirname, 'public');
  const rootDir = o.rootDir || __dirname;
  const BADGE_OFF = process.env.VERSION_BADGE === '0';
  // 判定是否已登录：仅当调用方注入了 verifyToken 且返回真才算可信。
  // 没注入时一律当未登录(最小披露)，失败方向是安
  const verifyToken = typeof o.verifyToken === 'function' ? o.verifyToken : null;
  const isAuthed = (req) => {
    if (!verifyToken) return false;
    try {
      const tk = (req.headers && req.headers.authorization) ||
        (req.query && req.query.token) || '';
      return !!tk && !!verifyToken(String(tk));
    } catch (e) { return false; }
  };

  const head = (req, res) => {
    const v = liveInfo(rootDir);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Orange-Version', String(v.version));
    // [2026-12-29 安全加固] /api/version 此前完全公开，等于向任何人广播
    //   启动时间/pid/node 版本/数据文件体积与指纹（供碰撞与定向攻击）。
    //   保留版本自证能力(version / uptimeSec / bootISO / files 存在性)与
    //   tools/probe.js 的全部断言(bootISO/node/uptimeSec/files.data)，
    //   仅对未登录请求剪掉可直接滥用的运维细节：pid / fingerprint / 文件体积。
    //   ⚠ 不要在这里删 bootISO 或 files —— probe 与 version-test 依赖它们。
    if (!isAuthed(req)) {
      delete v.pid;
      delete v.fingerprint;
      delete v.branch;
      if (v.files) {
        // 保留 exists/size 让 tools/probe.js 的报告行不变成 undefined；
        // 剪掉 mtime（数据文件最后写入时间 = 站内活跃度侧漏）。
        for (const k of Object.keys(v.files)) {
          v.files[k] = { exists: !!v.files[k].exists, size: v.files[k].size || 0 };
        }
      }
    }
    return v;
  };
  app.get('/api/version', (req, res) => res.json(head(req, res)));
  app.head('/api/version', (req, res) => { head(req, res); res.status(200).end(); });

  // 所有响应带版本头：不开页面也能 curl -I 看出线上是哪一版
  app.use((req, res, next) => {
    try { res.setHeader('X-Orange-Version', String(info(rootDir).version)); } catch (e) {}
    next();
  });

  if (!BADGE_OFF) {
    app.use((req, res, next) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (!isInjectablePath(publicDir, req.path)) return next();

      const chunks = [];
      let done = false;
      const isHtml = () => /text\/html/i.test(String(res.getHeader('Content-Type') || ''));
      const collect = (chunk, enc) => {
        if (chunk == null) return;
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), (typeof enc === 'string' ? enc : 'utf8')));
      };
      const callOrIgnore = (f) => { try { return f(); } catch (e) { return undefined; } };

      const ow = res.write.bind(res);
      const oe = res.end.bind(res);

      res.write = function (chunk, enc, cb) {
        if (res.statusCode !== 200 || !isHtml() || callOrIgnore(() => res.headersSent)) return ow.apply(res, arguments);
        collect(chunk, enc);
        if (typeof enc === 'function') enc(); else if (typeof cb === 'function') cb();
        return true;
      };

      res.end = function (chunk, enc, cb) {
        if (done) return undefined;
        const htmlish = res.statusCode === 200 && isHtml();
        if (!htmlish) return oe.apply(res, arguments);
        collect(chunk, typeof enc === 'function' ? undefined : enc);
        done = true;
        if (chunks.length === 0) return oe(null);

        let html;
        try { html = Buffer.concat(chunks).toString('utf8'); } catch (e) { return oe(null); }
        let out = html;
        try { out = injectInto(html, info(rootDir)); } catch (e) { return oe(html); }

        // 正文变长了，原来的 Content-Length 必须摘掉，否则浏览器按旧长度截断页面
        try { res.removeHeader('Content-Length'); } catch (e) {}
        try {
          // ETag 按「最终发出去的字节」算：不能沿用下游（如 XMAS）那个——
          // 它描述的是没插徽标的正文，沿用会让用户命中 304 后长期留着无徽标副本。
          const mine = '"' + crypto.createHash('md5').update(out).digest('hex') + '"';
          const downstream = res.getHeader('ETag') ? String(res.getHeader('ETag')) : null;
          const inm = req.headers['if-none-match'];
          res.setHeader('ETag', mine);
          // 命中自己或下游的 ETag 都可 304：两者对应的客户端副本都已带徽标
          if (inm && (inm === mine || (downstream && inm === downstream))) { res.statusCode = 304; return oe(null); }
          // 缓存：静态服务默认给 HTML 打了一天 max-age，这就是「部署完用户还是旧页面」的根源。
          // 注入后一律降到必须回源校验；内容没变时 ETag 仍走 304，几乎不多花流量。
          // 已是短缓存（如 XMAS 的 max-age=60）则尊重它，不抢。
          const cc = String(res.getHeader('Cache-Control') || '');
          const ma = /max-age=(\d+)/.exec(cc);
          if (!ma || Number(ma[1]) > 60) res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
        } catch (e) {}
        try { res.setHeader('X-Orange-Badge', out !== html ? 'injected' : 'present'); } catch (e) {}
        return oe(out);
      };
      next();
    });
  }

  return { info: () => info(rootDir), live: () => liveInfo(rootDir), injectInto, snippet, isInjectablePath, MARKER };
}

module.exports = { mount, info, liveInfo, injectInto, snippet, isInjectablePath, MARKER, BOOT_TIME };
