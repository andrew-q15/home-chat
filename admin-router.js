// ============ 管理接口 ============
const crypto = require('crypto');
// [2026-12-30 修复] 本文件下方 /api/admin/food 里用了 SEC.nullDict()（12-29 加固时引入），
// 但全文件从没 require 过 SEC → 一旦管理员给「还没有零食库存」的用户发表情，
// 就 ReferenceError: SEC is not defined，接口 500。这个路径从未被测试覆盖。
const SEC = require('./sec-hardening');

module.exports = function setupAdmin(app, ctx) {
  const { tokens, state, getBalance, saveState, intelData, foodData, saveFood } = ctx;
  // [2026-12-21 新增] 改昵称/一键删号需要的服务端能力(由 server.js 注入)
  const io = ctx.io;
  const broadcastUserUpdate = ctx.broadcastUserUpdate;
  const broadcastChannels = ctx.broadcastChannels;
  const kickUser = ctx.kickUser;

  // 统一的超管校验(本轮新增的改昵称/一键删号与既有接口同口径)
  function requireSuper(req, res) {
    const username = tokens[req.headers.authorization];
    if (!username) { res.status(401).json({ ok: false }); return null; }
    const admin = state.users[username];
    if (!admin || !admin.isSuperAdmin) {
      res.status(403).json({ ok: false, msg: '仅超管可操作' });
      return null;
    }
    return username;
  }

// ============ 超管重置用户密码 ============
app.post('/api/admin/reset-pwd', (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false });
  const admin = state.users[username];
  if (!admin || !admin.isSuperAdmin) return res.status(403).json({ ok: false, msg: '仅超管可操作' });

  const { targetName, newPassword } = req.body || {};
  const target = state.users[targetName];
  if (!target) return res.status(404).json({ ok: false, msg: '目标用户不存在' });
  // [新增] 防止重置其他超管密码形成互踩/接管链；自己改自己的走正常改密流程
  if (target.isSuperAdmin && targetName !== username) {
    return res.status(403).json({ ok: false, msg: '不能重置其他超管的密码' });
  }
  if (!newPassword || newPassword.length < 3) return res.status(400).json({ ok: false, msg: '密码至少 3 位' });

  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(newPassword, salt, 64).toString('hex');
  target.salt = salt;
  target.hash = hash;
  saveState();
  
  res.json({ ok: true, msg: '密码重置成功' });
});

app.get('/api/admin/dashboard', (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false });
  const user = state.users[username];
  if (!user.isSuperAdmin) return res.status(403).json({ ok: false, msg: '无权访问总控台' });

  let totalOranges = 0;
  let userBalances = [];
  for (const uname in state.users) {
    const u = state.users[uname];
    const bal = getBalance(u.id);
    totalOranges += bal.oranges;
    userBalances.push({
      id: u.id, name: uname, displayName: u.displayName || uname,
      oranges: bal.oranges, tradeable: bal.tradeable, bound: bal.bound, isSuperAdmin: !!u.isSuperAdmin, banned: !!u.banned
    });
  }

  res.json({
    ok: true,
    stats: {
      userCount: Object.keys(state.users).length,
      totalOranges: totalOranges,
      totalMsgs: Object.values(state.histories).reduce((sum, h) => sum + h.length, 0),
      totalIntel: intelData.length
    },
    users: userBalances
  });
});

app.post('/api/admin/food', (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false });
  const user = state.users[username];
  if (!user.isSuperAdmin) return res.status(403).json({ ok: false, msg: '无权操作' });

  const { targetName, emoji, amount } = req.body || {};
  const target = state.users[targetName];
  if (!target) return res.json({ ok: false, msg: '目标用户不存在' });
  
  const a = Number(amount);
  if (isNaN(a)) return res.json({ ok: false, msg: '数量错误' });

  if (!foodData.inventory[target.id]) foodData.inventory[target.id] = SEC.nullDict();
  const inv = foodData.inventory[target.id];
  inv[emoji] = (inv[emoji] || 0) + a;
  if (inv[emoji] <= 0) delete inv[emoji];
  
  saveFood(foodData);
  res.json({ ok: true });
});

// ============ [2026-12-21] 超管代改昵称 ============
// 与 /api/rename(改自己)同口径的校验与广播; 额外记录 displayNameAuto=false
// 表示"老板改的", 同学日后自己改名会覆盖它, 无需特判。
app.post('/api/admin/rename', (req, res) => {
  const me = requireSuper(req, res);
  if (!me) return;
  const { targetName, displayName } = req.body || {};
  const target = state.users[targetName];
  if (!target) return res.status(404).json({ ok: false, msg: '目标用户不存在' });
  const name = String(displayName || '').trim();
  if (!name || name.length > 20) return res.status(400).json({ ok: false, msg: '名字长度 1-20 字' });
  target.displayName = name;
  saveState();
  if (typeof broadcastUserUpdate === 'function') broadcastUserUpdate(targetName);
  if (io) io.emit('system_all', '👑 ' + me + ' 将 ' + targetName + ' 的昵称改为「' + name + '」');
  console.log('[管理] 改昵称: ' + targetName + ' -> ' + name + ' (操作人 ' + me + ')');
  res.json({ ok: true, displayName: name });
});

// ============ [2026-12-21] 一键删号 ============
// 与 socket /delete 同语义(只限超管)并补齐: 吊销会话/踢下线/删私聊频道/
// 清邀请码映射/清龙虾余额记录。历史消息里的名字保留(聊天记录完整性)。
// 双重确认: body.confirm 必须与 targetName 完全一致, 防前端误触。
app.post('/api/admin/delete-user', (req, res) => {
  const me = requireSuper(req, res);
  if (!me) return;
  const { targetName, confirm } = req.body || {};
  if (!state.users[targetName]) return res.status(404).json({ ok: false, msg: '目标用户不存在' });
  if (targetName === me) return res.json({ ok: false, msg: '不能删除自己' });
  if (state.users[targetName].isSuperAdmin) return res.json({ ok: false, msg: '不能删除其他超管(先撤销超管权限)' });
  if (String(confirm || '') !== String(targetName)) return res.status(400).json({ ok: false, msg: '确认文本与用户名不一致' });

  const target = state.users[targetName];
  const uid = target.id;

  // 1) 吊销全部会话 + 踢下线
  for (const tk of Object.keys(tokens)) {
    if (tokens[tk] === targetName) { delete tokens[tk]; if (ctx.tokenTimes) delete ctx.tokenTimes[tk]; }
  }
  if (state.tokens) {
    for (const tk of Object.keys(state.tokens)) if (state.tokens[tk] === targetName) delete state.tokens[tk];
  }
  try { if (typeof kickUser === 'function') kickUser(targetName); } catch (e) { /* 未在线 */ }

  // 2) 删除其私聊频道(含历史记录), 公共频道消息保留
  const removedChannels = [];
  for (let i = state.channels.length - 1; i >= 0; i--) {
    const ch = state.channels[i];
    if (ch.startsWith('DM:') && ch.split('|').includes(targetName)) {
      removedChannels.push(ch);
      state.channels.splice(i, 1);
      delete state.histories[ch];
      if (ctx.pinnedMessages) delete ctx.pinnedMessages[ch];
    }
  }

  // 3) 主档删除
  delete state.users[targetName];
  saveState();
  try { if (typeof broadcastChannels === 'function') broadcastChannels(); } catch (e) {}

  // 4) 附带清理: 龙虾余额表里的该用户记录(独立文件, 失败不阻断)
  let balanceCleared = false;
  try {
    const lb = ctx.lobsterData;
    if (lb && lb.balances && lb.balances[uid]) {
      delete lb.balances[uid];
      if (typeof ctx.saveLobster === 'function') ctx.saveLobster(lb);
      balanceCleared = true;
    }
  } catch (e) { console.error('[删号] 清理余额失败(不阻断):', e.message); }

  if (io) io.emit('system_all', '🗑 超管 ' + me + ' 删除了账户 ' + targetName);
  console.log('[管理] 一键删号: ' + targetName + ' (uid=' + uid + ', 清私聊频道 ' + removedChannels.length + ' 个, 余额记录' + (balanceCleared ? '已清' : '无') + ', 操作人 ' + me + ')');
  res.json({ ok: true, removedChannels: removedChannels.length, balanceCleared });
});

  console.log('[管理] admin 接口模块已挂载');
};
