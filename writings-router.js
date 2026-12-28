// ============ 小说/杂记：草稿、发布、投币、点赞 ============
/* [2026-12-28 修复] 前端 public/writing.html 与 public/novels.html 一直在调
   GET /api/writings、POST /api/writings/save、POST /api/writings/publish、
   DELETE /api/writings/:id 四个接口，但这四个接口从来没有被实现过（本文件
   原本只有 coin/like）。所以「发表小说」必然 404 → 前端 .then(r=>r.json())
   拿到 express 的 HTML 错误页 → JSON 解析抛异常 → 后续渲染不执行，
   用户看到的就是「写完点发布，内容没了，小说中心也空着」。
   本次补齐 CRUD，并把橘子结算统一走 deductOrange/addBoundOrange 双轨口径
   （直改 bal.oranges 会被 getBalance 的恒等式覆盖，见 2026-12-21 情报局同类坑）。 */
const crypto = require('crypto');

/* 正文长度上限（防刷爆 writings.json / 内存）：可用 NOVEL_MAX_CHARS 调 */
const MAX_CONTENT = Number(process.env.NOVEL_MAX_CHARS) || 60000;
const MAX_TITLE = 60;

module.exports = function setupWritings(app, ctx) {
  const {
    tokens, state, getBalance, addOrangeLog, saveLobster, lobsterData,
    pushMessage, saveWritings, deductOrange, addBoundOrange,
  } = ctx;

  /* 必须读写 ctx.writingsData：
     - server.js 注入的是「数组引用」，写回 ctx 才能让其它模块（profile/achievement）看到；
     - 解构出来的 const 变量不能再赋值（会 TypeError），所以这里不引入 writingsData 局部名。
     writings.json 历史上是 0 字节/半截 JSON，loadWritings 兜底成 []，这里再兜一层非数组。 */
  function docs() {
    if (!Array.isArray(ctx.writingsData)) ctx.writingsData = [];
    return ctx.writingsData;
  }
  function me(req) {
    const username = tokens[req.headers.authorization];
    if (!username) return null;
    const user = state.users[username];
    if (!user || user.banned) return null;
    return { username, user };
  }
  function findDoc(id) { return docs().find(w => w && w.id === id); }
  function refreshWordCount(item) {
    const plain = String(item.content || '').replace(/<[^>]+>/g, '');
    item.wordCount = plain.length;
    return item.wordCount;
  }
  // 输出裁剪：草稿只给作者看全文，公开作品谁都看不到别人的未发布内容
  function shape(item, forOwner) {
    const out = {
      id: item.id,
      title: item.title || '',
      type: item.type === 'note' ? 'note' : 'novel',
      author: item.author,
      authorName: item.authorName || item.author,
      wordCount: item.wordCount || 0,
      isPublished: !!item.isPublished,
      time: item.time || 0,
      updatedAt: item.updatedAt || item.time || 0,
      likes: item.likes || [],
      coins: item.coins || [],
    };
    if (forOwner || item.isPublished) out.content = item.content || '';
    return out;
  }
  function broadcast(ch, text) {
    try { pushMessage(ch, '系统', text, { kind: 'system' }); } catch (e) { /* 广播失败不影响主流程 */ }
  }
  function firstChannel(stateRef) {
    return (stateRef.channels && stateRef.channels[0]) || '日常';
  }

  // ---------- 列表：GET /api/writings ----------
  app.get('/api/writings', (req, res) => {
    const m = me(req);
    if (!m) return res.status(401).json({ ok: false, msg: '未登录' });

    const all = docs();
    const mine = all
      .filter(w => w && w.author === m.username)
      .sort((a, b) => (b.updatedAt || b.time || 0) - (a.updatedAt || a.time || 0))
      .map(w => shape(w, true));
    const published = all
      .filter(w => w && w.isPublished)
      .sort((a, b) => (b.publishTime || b.time || 0) - (a.publishTime || a.time || 0))
      .map(w => shape(w, w.author === m.username));

    res.json({ ok: true, mine, published, total: all.length });
  });

  // ---------- 存草稿：POST /api/writings/save ----------
  // 必须在 /:id 之前注册，语义上更明确（express 按注册顺序匹配）。
  app.post('/api/writings/save', (req, res) => {
    const m = me(req);
    if (!m) return res.status(401).json({ ok: false, msg: '未登录' });

    const body = req.body || {};
    const id = String(body.id || '').trim();
    const title = String(body.title || '').trim().slice(0, MAX_TITLE);
    const content = String(body.content || '');
    const type = body.type === 'note' ? 'note' : 'novel';

    if (!title && !content.trim()) return res.json({ ok: false, msg: '标题和内容不能同时为空' });
    if (content.length > MAX_CONTENT) return res.json({ ok: false, msg: '太长了，单篇最多 ' + MAX_CONTENT + ' 字' });

    const all = docs();
    let item = id ? all.find(w => w && w.id === id) : null;

    // 前端新建时传回的是本地 'temp-xxx'（尚未落库），id 找不到就按新建处理，
    // 不能报错，否则「第一篇永远存不进去」。
    if (item && item.author !== m.username) return res.status(403).json({ ok: false, msg: '不是你的作品' });

    if (!item) {
      item = {
        id: 'w-' + crypto.randomBytes(6).toString('hex'),
        author: m.username,
        authorName: m.user.displayName || m.username,
        title: '',
        content: '',
        type: 'novel',
        wordCount: 0,
        isPublished: false,
        time: Date.now(),
        updatedAt: Date.now(),
        likes: [],
        coins: [],
      };
      all.push(item);
    }

    item.title = title || item.title;
    item.content = content;
    item.type = type;
    item.authorName = m.user.displayName || m.username;
    item.updatedAt = Date.now();
    refreshWordCount(item);
    saveWritings(all);

    res.json({ ok: true, id: item.id, wordCount: item.wordCount, isPublished: !!item.isPublished });
  });

  // ---------- 发布：POST /api/writings/publish ----------
  app.post('/api/writings/publish', (req, res) => {
    const m = me(req);
    if (!m) return res.status(401).json({ ok: false, msg: '未登录' });

    const item = findDoc(String((req.body || {}).id || '').trim());
    if (!item) return res.json({ ok: false, msg: '草稿不存在，请先点「保存草稿」再发布' });
    if (item.author !== m.username) return res.status(403).json({ ok: false, msg: '不是你的作品' });
    if (!String(item.content || '').trim()) return res.json({ ok: false, msg: '正文是空的，写点内容再发布' });

    if (item.isPublished) return res.json({ ok: true, id: item.id, already: true, msg: '这本已经发布过啦' });

    item.isPublished = true;
    item.publishTime = Date.now();
    refreshWordCount(item);
    saveWritings(docs());

    const label = item.type === 'note' ? '📝 杂记' : '📖 小说';
    broadcast(firstChannel(state), `🎉 【${item.authorName || m.username}】发布了${label}《${item.title || '无标题'}》(${item.wordCount} 字)，去小说中心围观！`);

    res.json({ ok: true, id: item.id, title: item.title, wordCount: item.wordCount });
  });

  // ---------- 撤回公开：POST /api/writings/unpublish ----------
  app.post('/api/writings/unpublish', (req, res) => {
    const m = me(req);
    if (!m) return res.status(401).json({ ok: false, msg: '未登录' });
    const item = findDoc(String((req.body || {}).id || '').trim());
    if (!item) return res.json({ ok: false, msg: '作品不存在' });
    if (item.author !== m.username && !m.user.isAdmin && !m.user.isSuperAdmin)
      return res.status(403).json({ ok: false, msg: '不是你的作品' });
    item.isPublished = false;
    item.updatedAt = Date.now();
    saveWritings(docs());
    res.json({ ok: true });
  });

  // ---------- 投币（必须在 /:id 通配之前，避免被抢匹配）----------
  app.post('/api/writings/:id/coin', (req, res) => {
    const m = me(req);
    if (!m) return res.status(401).json({ ok: false, msg: '未登录' });
    const user = m.user;

    const item = findDoc(req.params.id);
    if (!item || !item.isPublished) return res.status(404).json({ ok: false, msg: '作品不存在' });
    if (item.author === m.username) return res.json({ ok: false, msg: '不能给自己投币哦' });

    const raw = Number((req.body || {}).amount);
    if (!isFinite(raw) || raw <= 0) return res.json({ ok: false, msg: '金额不合法' });
    const amount = Math.floor(raw);

    const bal = getBalance(user.id);
    if ((bal.oranges || 0) < amount) return res.json({ ok: false, msg: '橘子不够啦' });

    const paid = deductOrange(user.id, amount);
    if (paid < amount) {
      if (paid > 0) addBoundOrange(user.id, paid); // 扣不干净就退回，不写账本
      return res.json({ ok: false, msg: '橘子不够啦' });
    }
    addOrangeLog(user.id, -amount, `投币支持《${item.title}》`);

    const author = state.users[item.author];
    if (!author) {
      addBoundOrange(user.id, amount);
      addOrangeLog(user.id, amount, '投币失败退回（作者已注销）');
      return res.json({ ok: false, msg: '作者不存在，已退回橘子' });
    }
    addBoundOrange(author.id, amount);
    addOrangeLog(author.id, amount, `收到《${item.title}》的投币`);
    saveLobster(lobsterData);

    if (!Array.isArray(item.coins)) item.coins = [];
    item.coins.push({ from: m.username, amount: amount, time: Date.now() });
    saveWritings(docs());

    broadcast(firstChannel(state), `💰 老板大气！【${user.displayName || m.username}】给《${item.title}》投了 ${amount} 🍊！`);

    res.json({ ok: true, coins: item.coins.length, oranges: getBalance(user.id).oranges });
  });

  // ---------- 点赞 ----------
  app.post('/api/writings/:id/like', (req, res) => {
    const m = me(req);
    if (!m) return res.status(401).json({ ok: false, msg: '未登录' });

    const item = findDoc(req.params.id);
    if (!item || !item.isPublished) return res.status(404).json({ ok: false, msg: '作品不存在' });

    if (!Array.isArray(item.likes)) item.likes = [];
    const idx = item.likes.indexOf(m.username);
    if (idx === -1) item.likes.push(m.username);
    else item.likes.splice(idx, 1);

    saveWritings(docs());
    res.json({ ok: true, likes: item.likes.length, liked: idx === -1 });
  });

  // ---------- 删除：DELETE /api/writings/:id ----------
  app.delete('/api/writings/:id', (req, res) => {
    const m = me(req);
    if (!m) return res.status(401).json({ ok: false, msg: '未登录' });
    const all = docs();
    const idx = all.findIndex(w => w && w.id === req.params.id);
    if (idx === -1) return res.json({ ok: true, alreadyGone: true }); // 幂等：前端 temp- 本地项也走这里
    const item = all[idx];
    if (item.author !== m.username && !m.user.isAdmin && !m.user.isSuperAdmin)
      return res.status(403).json({ ok: false, msg: '只能删除自己的作品' });

    all.splice(idx, 1);
    saveWritings(all);
    res.json({ ok: true, deleted: item.id });
  });

  console.log('  ✅ [小说] 草稿/发布/投币/点赞 模块已挂载');
};
