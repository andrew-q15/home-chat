// ============ 上传/改名/头像/视觉 ============
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const config = require('./config');

const SEC = require('./sec-hardening');
// [2026-12-29] 原型链键黑名单(与 server.js 同口径)
const PROTO_KEYS = new Set(['__proto__','constructor','toString','valueOf','hasOwnProperty',
  'isPrototypeOf','propertyIsEnumerable','toLocaleString','__defineGetter__','__defineSetter__',
  '__lookupGetter__','__lookupSetter__','length','name']);

module.exports = function setupUpload(app, ctx) {
  const { tokens, state, saveState, io, broadcastUserUpdate } = ctx;

  // /api/vision 原本调用了未定义的 addObservation，必然 500；这里补本地实现
  const OBS_FILE = path.join(__dirname, 'observations.json');
  function addObservation(text) {
    let obs = [];
    try { obs = SEC.deepNull(JSON.parse(fs.readFileSync(OBS_FILE, 'utf8'))); } catch (e) { obs = []; }
    if (!Array.isArray(obs)) obs = [];
    obs.push({ time: Date.now(), text: String(text) });
    if (obs.length > 100) obs = obs.slice(-100);
    try { fs.writeFileSync(OBS_FILE, JSON.stringify(obs, null, 2)); } catch (e) {}
  }
  function requireAuth(req, res, next) {
    if (!tokens[req.headers.authorization]) return res.status(401).json({ ok: false, msg: '未登录' });
    next();
  }

  const AVATAR_DIR = path.join(__dirname, 'public', 'avatars');
  if (!fs.existsSync(AVATAR_DIR)) fs.mkdirSync(AVATAR_DIR, { recursive: true });
  const UPLOAD_DIR = path.join(__dirname, 'public', 'uploads');
  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname) || '';
      cb(null, Date.now() + '-' + crypto.randomBytes(4).toString('hex') + ext);
    },
  });
  // [2026-12-29 安全加固] 原实现无 fileFilter: 任何 MIME(含 .html/.svg/.exe)都能落盘。
  //   uploads 目录虽有 SEC 的去执行化兜底, 但入口就该只收白名单类型。
  const UP_MIME_PREFIX = ['image/','video/','audio/','application/pdf','application/zip','application/x-zip',
    'application/msword','application/vnd.ms-excel','application/vnd.powerpoint',
    'application/vnd.openxmlformats-officedocument','application/json','text/plain','text/csv'];
  const UP_EXT_DENY = ['.html','.htm','.svg','.xhtml','.js','.mjs','.css','.xml','.swf','.exe','.sh','.bat','.command','.apk','.jar','.php'];
  const upload = multer({
    storage,
    limits: { fileSize: 500 * 1024 * 1024 },
    fileFilter: (req, file, cb) => {
      const okMime = UP_MIME_PREFIX.some(m => String(file.mimetype).startsWith(m));
      const ext = (require('path').extname(file.originalname) || '').toLowerCase();
      if (!okMime || UP_EXT_DENY.includes(ext)) return cb(new Error('不支持的文件类型'));
      cb(null, true);
    },
  });
  if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });


// ============ 文件/图片上传 ============
// 鉴权必须放在 multer 之前，否则未登录也能把 500MB 文件写进磁盘
app.post('/api/upload', requireAuth, upload.single('file'), (req, res) => {
  const username = tokens[req.headers.authorization];
  if (!req.file) return res.status(400).json({ ok: false, msg: '没有文件' });

  const url = '/uploads/' + req.file.filename;
  const isImage = req.file.mimetype.startsWith('image/');
  res.json({
    ok: true,
    url,
    type: isImage ? 'image' : 'file',
    name: req.file.originalname,
    size: req.file.size,
    mime: req.file.mimetype,
  });
});

// ============ 改名 / 头像 ============
// 广播某个用户的信息变更（前端 user_updated 用）

app.post('/api/rename', (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  if (!user) return res.status(401).json({ ok: false, msg: '用户不存在' });

  const displayName = String((req.body && req.body.displayName) || '').trim();
  if (!displayName || displayName.length > 20) {
    return res.status(400).json({ ok: false, msg: '名字长度 1-20 字' });
  }
  // displayName 会进 users_info 供前端查表渲染, 挡掉原型链键
  if (PROTO_KEYS.has(displayName)) return res.status(400).json({ ok: false, msg: '名字不合法' });
  user.displayName = displayName;
  saveState();
  broadcastUserUpdate(username);
  res.json({ ok: true, displayName });
});

const avatarStorage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, AVATAR_DIR),
  filename: (req, file, cb) => {
    const username = tokens[req.headers.authorization];
    const uid = (username && state.users[username] && state.users[username].id) || 'unknown';
    // [2026-12-29] 强制 .png 后缀: 客户端 MIME 声称 image/png 但文件名可为任意值,
    //   扩展名必须由服务端定死, 杜绝上传目录里出现可执行/可渲染类型。
    cb(null, uid + '-' + Date.now() + '.png');
  },
});
const avatarUpload = multer({
  storage: avatarStorage,
  limits: { fileSize: 2 * 1024 * 1024 },
  fileFilter: (req, file, cb) => cb(null, /^image\/(png|jpe?g|gif|webp)$/i.test(file.mimetype)),
});

// [2026-12-29 安全加固] 鉴权必须在 multer 之前: 原实现未登录也会先把图片
//   写进 public/avatars/(文件名 unknown-*.png), 等于开了个匿名写盘口。
app.post('/api/avatar', (req, res, next) => {
  const username = tokens[req.headers.authorization];
  const user = username && state.users[username];
  if (!user) return res.status(401).json({ ok: false, msg: '未登录' });
  req.opUser = user;
  next();
}, avatarUpload.single('avatar'), (req, res) => {
  const user = req.opUser;
  if (!req.file) return res.status(400).json({ ok: false, msg: '没有图片' });

  // 删掉旧头像文件，避免堆积
  if (user.avatar && user.avatar.startsWith('/avatars/')) {
    const old = path.join(AVATAR_DIR, path.basename(user.avatar));
    try { fs.unlinkSync(old); } catch {}
  }

  const url = '/avatars/' + req.file.filename;
  user.avatar = url;
  saveState();
  broadcastUserUpdate(username);
  res.json({ ok: true, avatar: url });
});

// ============ AI 视觉（隐身观察） ============
app.post('/api/vision', requireAuth, upload.single('image'), async (req, res) => {
  if (!req.file) return res.status(400).json({ ok: false, msg: '没有图片' });

  const buf = fs.readFileSync(req.file.path);
  const b64 = buf.toString('base64');
  const mime = req.file.mimetype || 'image/jpeg';
  const dataUrl = 'data:' + mime + ';base64,' + b64;

  try { fs.unlinkSync(req.file.path); } catch {}

  const sysPrompt = '你是环境感知器，只描述场景和物品，绝不描述任何人物。如果画面中有人，只输出四个字："画面中有人"，不描述数量、性别、年龄、衣着、动作。禁止输出：人脸、五官、表情、体型、身份推测。用一句话，不超过 30 字，中文，不要输出思考过程。';

  try {
    // 统一走智谱免费视觉模型（云端部署时 127.0.0.1:1234 永远连不通）；拥堵自动降级
    const V = config.ORANGE.vision;
    const visionCandidates = [V.model, ...(V.fallbackModels || [])].filter(m => /flash/i.test(m));
    let data = null;
    for (const vm of visionCandidates) {
      const r = await fetch(config.ORANGE.url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(config.ORANGE.apiKey ? { 'Authorization': 'Bearer ' + config.ORANGE.apiKey } : {}),
        },
        body: JSON.stringify({
          model: vm,
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: sysPrompt },
              { type: 'image_url', image_url: { url: dataUrl } },
            ],
          }],
          max_tokens: 200,
          temperature: 0.5,
        }),
        signal: AbortSignal.timeout(30000),
      });
      data = await r.json().catch(() => ({}));
      if (r.ok) break;
      const emsg = (data && data.error && (data.error.message || data.error.code)) || ('HTTP ' + r.status);
      if (/1305|1308|overload|访问量/i.test(String(emsg)) && vm !== visionCandidates[visionCandidates.length - 1]) continue;
      throw new Error(emsg);
    }
    const msgObj = (data.choices && data.choices[0] && data.choices[0].message) || {};
    let desc = (msgObj.content || '').trim();
    const markers = ['</think', '</reasoning'];
    for (const m of markers) {
      const i = desc.toLowerCase().indexOf(m.toLowerCase());
      if (i !== -1) desc = desc.slice(0, i).trim();
    }
    if (!desc) desc = '（AI 没有给出描述）';

    addObservation(desc);
    res.json({ ok: true, description: desc });
  } catch (err) {
    console.error('视觉 API 出错:', err.message);
    res.status(500).json({ ok: false, msg: err.message });
  }
});

// ============ 贴纸系统（v2：每人一个库 + 分组） ============

  console.log('[上传] 上传/头像模块已挂载');
};
