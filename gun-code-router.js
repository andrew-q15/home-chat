// ============ 三角洲行动改枪码管理 ============
const path = require('path');
const SEC = require('./sec-hardening'); // [2026-12-29] 深空原型化数据加载
const fs = require('fs');

module.exports = function setupGunCode(app, ctx) {
  const { tokens, state } = ctx;
  const FILE = path.join(__dirname, 'gun-codes.json');

  function load() {
    try { return SEC.deepNull(JSON.parse(fs.readFileSync(FILE, 'utf8'))); }
    catch { return SEC.deepNull([]); }
  }
  function save(data) {
    try { fs.writeFileSync(FILE, JSON.stringify(data, null, 2)); } catch {}
  }

  // 获取列表
  app.get('/api/gun-codes', (req, res) => {
    const token = req.headers.authorization;
    if (!tokens[token]) return res.status(401).json({ ok: false, msg: '未登录' });
    res.json({ ok: true, list: load() });
  });

  // 新增
  app.post('/api/gun-codes', (req, res) => {
    const token = req.headers.authorization;
    const username = tokens[token];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const { code, gunName, note } = req.body || {};
    const c = String(code || '').trim();
    const g = String(gunName || '').trim();
    const n = String(note || '').trim();
    if (!c) return res.status(400).json({ ok: false, msg: '改枪码不能为空' });
    if (!g) return res.status(400).json({ ok: false, msg: '枪名不能为空' });
    const user = state.users[username];
    const list = load();
    const item = {
      id: 'gc-' + require('crypto').randomBytes(4).toString('hex'),
      code: c,
      gunName: g,
      note: n,
      author: user ? (user.displayName || username) : username,
      time: Date.now()
    };
    list.unshift(item);
    save(list);
    res.json({ ok: true, item });
  });

  // 删除
  app.delete('/api/gun-codes/:id', (req, res) => {
    const token = req.headers.authorization;
    if (!tokens[token]) return res.status(401).json({ ok: false, msg: '未登录' });
    const id = req.params.id;
    let list = load();
    const idx = list.findIndex(x => x.id === id);
    if (idx === -1) return res.status(404).json({ ok: false, msg: '不存在' });
    list.splice(idx, 1);
    save(list);
    res.json({ ok: true });
  });

  console.log('[改枪码] 模块已挂载');
};
