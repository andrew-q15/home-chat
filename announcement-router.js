// ============ 公告系统 ============
const fs = require('fs');
const SEC = require('./sec-hardening'); // [2026-12-29] 深空原型化数据加载
const path = require('path');

const DATA_FILE = path.join(__dirname, 'announcement.json');

function loadData() {
  try {
    return SEC.deepNull(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
  } catch (e) {
    return SEC.deepNull({ announcements: [] });
  }
}

function saveData(data) {
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

module.exports = function setupAnnouncement(app, ctx) {
  const { tokens, state } = ctx;

  // 获取所有公告（公开接口，聊天室首页用）
  app.get('/api/announcements', (req, res) => {
    const data = loadData();
    // 只返回已发布的公告，按时间倒序
    const list = data.announcements
      .filter(a => a.published)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    res.json({ ok: true, announcements: list });
  });

  // 管理员获取全部公告（含草稿）
  app.get('/api/admin/announcements', (req, res) => {
    const token = req.headers.authorization;
    const username = tokens[token];
    if (!username) return res.status(401).json({ ok: false });
    const user = state.users[username];
    if (!user || !user.isSuperAdmin) return res.status(403).json({ ok: false, msg: '仅超管可操作' });
    const data = loadData();
    const list = data.announcements.sort((a, b) => b.updatedAt - a.updatedAt);
    res.json({ ok: true, announcements: list });
  });

  // 新增/编辑公告
  app.post('/api/admin/announcements', (req, res) => {
    const token = req.headers.authorization;
    const username = tokens[token];
    if (!username) return res.status(401).json({ ok: false });
    const user = state.users[username];
    if (!user || !user.isSuperAdmin) return res.status(403).json({ ok: false, msg: '仅超管可操作' });

    const { id, title, content, published } = req.body || {};
    if (!title || !content) return res.status(400).json({ ok: false, msg: '标题和内容不能为空' });

    const data = loadData();
    const now = Date.now();

    if (id) {
      // 编辑已有公告
      const idx = data.announcements.findIndex(a => a.id === id);
      if (idx === -1) return res.status(404).json({ ok: false, msg: '公告不存在' });
      data.announcements[idx].title = title;
      data.announcements[idx].content = content;
      data.announcements[idx].published = !!published;
      data.announcements[idx].updatedAt = now;
      data.announcements[idx].author = username;
    } else {
      // 新增公告
      data.announcements.push({
        id: 'ann_' + now + '_' + Math.random().toString(36).slice(2, 8),
        title,
        content,
        published: !!published,
        createdAt: now,
        updatedAt: now,
        author: username
      });
    }

    saveData(data);
    res.json({ ok: true, msg: id ? '公告已更新' : '公告已创建' });
  });

  // 删除公告
  app.delete('/api/admin/announcements/:id', (req, res) => {
    const token = req.headers.authorization;
    const username = tokens[token];
    if (!username) return res.status(401).json({ ok: false });
    const user = state.users[username];
    if (!user || !user.isSuperAdmin) return res.status(403).json({ ok: false, msg: '仅超管可操作' });

    const data = loadData();
    const idx = data.announcements.findIndex(a => a.id === req.params.id);
    if (idx === -1) return res.status(404).json({ ok: false, msg: '公告不存在' });
    data.announcements.splice(idx, 1);
    saveData(data);
    res.json({ ok: true, msg: '公告已删除' });
  });

  console.log('[公告] announcement 接口模块已挂载');
};
