// ============ 网址分享 ============
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');

module.exports = function setupLinks(app, ctx) {
  const { tokens } = ctx;
  const LINKS_FILE = path.join(__dirname, 'links.json');

  function loadLinks() {
    try { return JSON.parse(fs.readFileSync(LINKS_FILE, 'utf8')); }
    catch { return []; }
  }

  function saveLinks(data) {
    try { fs.writeFileSync(LINKS_FILE, JSON.stringify(data, null, 2)); } catch {}
  }

  let links = loadLinks();
  if (!Array.isArray(links)) links = [];

  // GET /api/links - 获取所有链接
  app.get('/api/links', (req, res) => {
    res.json({ ok: true, data: links });
  });

  // POST /api/links - 添加链接
  app.post('/api/links', (req, res) => {
    const body = req.body || {};
    const title = String(body.title || '').trim();
    const url = String(body.url || '').trim();
    const description = String(body.description || '').trim();
    const submittedBy = String(body.submittedBy || '').trim();

    if (!title || !url) {
      return res.status(400).json({ ok: false, msg: '标题和链接地址不能为空' });
    }

    const link = {
      id: 'link-' + crypto.randomBytes(4).toString('hex'),
      title: title.slice(0, 100),
      url: url.slice(0, 500),
      description: description.slice(0, 300),
      submittedBy: submittedBy.slice(0, 50) || '匿名',
      createdAt: new Date().toISOString(),
    };

    links.unshift(link);
    saveLinks(links);
    res.json({ ok: true, link });
  });

  // DELETE /api/links/:id - 删除链接
  app.delete('/api/links/:id', (req, res) => {
    const id = req.params.id;
    const idx = links.findIndex(l => l.id === id);
    if (idx === -1) {
      return res.status(404).json({ ok: false, msg: '链接不存在' });
    }
    links.splice(idx, 1);
    saveLinks(links);
    res.json({ ok: true });
  });

  console.log('[网址分享] 模块已挂载');
};
