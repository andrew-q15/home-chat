// ============ Orange Network 情报局 ============
const path = require('path');
const SEC = require('./sec-hardening'); // [2026-12-29] 深空原型化数据加载
const fs = require('fs');
const crypto = require('crypto');

module.exports = function setupIntel(app, ctx) {
  const { tokens, state, io, saveState, getBalance, saveLobster, lobsterData, callAI, config, intelData, saveIntel,
    addBoundOrange, addTradeableOrange, deductOrange } = ctx;

  const INTEL_FILE = path.join(__dirname, 'intel.json');
  let intelCooldowns = {};
  let storyCooldowns = {};

  // 以下原本引用了未定义变量，任何 reward>=有效阈值 的情报都会抛 ReferenceError
  // 与 public/guide.html 公示口径对齐：AI > 3（即 >=4）算有效，<=3 算灌水
  const INTEL_VALID_SCORE = 4;
  const INTEL_MEMBERS_FILE = path.join(__dirname, 'intel-members.json');
  function loadIntelMembers() {
    try { return SEC.deepNull(JSON.parse(fs.readFileSync(INTEL_MEMBERS_FILE, 'utf8'))); }
    catch { return { members: {}, lastSettleDate: null }; }
  }
  function saveIntelMembers(d) {
    try { fs.writeFileSync(INTEL_MEMBERS_FILE, JSON.stringify(d, null, 2)); } catch (e) {}
  }
  const intelMembers = loadIntelMembers();
  if (!intelMembers.members) intelMembers.members = SEC.nullDict();
  function getIntelQuota(m) { return 3 + Math.min(5, Math.floor((m && m.level) || 0) / 2 | 0); }
  function todayStr() {
    const d = new Date();
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

app.get('/api/intel/list', (req, res) => {
  res.json({ ok: true, intel: intelData });
});


app.post('/api/intel', async (req, res) => {
  const token = req.headers.authorization;
  const username = tokens[token];
  if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
  const user = state.users[username];
  
  const now = Date.now();
  const lastTime = intelCooldowns[user.id] || 0;
  if (now - lastTime < 5 * 60 * 1000) {
    const left = Math.ceil((5 * 60 * 1000 - (now - lastTime)) / 1000);
    return res.status(400).json({ ok: false, msg: `情报冷却中，请等 ${left} 秒后再发` });
  }

  const { text, type } = req.body || {};
  const intelText = String(text || '').trim();
  if (!intelText) return res.status(400).json({ ok: false, msg: '内容不能为空' });
  if (intelText.length > 200) return res.status(400).json({ ok: false, msg: '情报太长' });

  let reward = 2;
  try {
    const prompt = `评估情报：“${intelText}”。有价值的给 5-10 分，灌水给 0 分。只输出数字。`;
    const reply = await callAI(config.AI1.url, config.AI1.model, [
      { role: 'system', content: '只输出数字。' }, { role: 'user', content: prompt }
    ], 20);
    let aiScore = parseInt((reply || '').trim(), 10);
    if (!isNaN(aiScore)) reward = Math.max(0, Math.min(10, aiScore));
    if (intelText.length < 3) reward = 0;
  } catch (e) {}

  intelCooldowns[user.id] = now;

  // 欠账期发灌水情报（AI < 有效阈值）：每条扣 1
  // [2026-12-21 修复] 旧写法直改 bal.oranges, 但 getBalance 每次都强制
  // oranges = tradeable + bound, 下次读取就把这个值覆盖回去 —— 加减全失效。
  // 同时这里也不该绕过 deductOrange 的双轨账本。
  const _bal = getBalance(user.id);
  if (_bal.oranges < 0 && reward < INTEL_VALID_SCORE) {
    const owed = Math.min(1, Math.ceil(-_bal.oranges)); // 扣到 0 为止, 不制造新轨
    if (owed > 0) {
      _bal.oranges += owed;               // 负余额回升
      _bal.tradeable = _bal.oranges;      // 负值存于 tradeable 单轨, 与 loan-router 口径一致
      saveLobster(lobsterData);
      console.log('[情报局] ' + username + ' 欠账期灌水，扣回 ' + owed + ' 🍊，当前 ' + _bal.oranges);
    }
  }

  // [2026-12-21 修复] 奖励走 addBoundOrange(免费获得=绑定轨),
  // 旧版 getBalance(...).oranges += reward 会在下次 getBalance 时被
  // tradeable+bound 覆盖丢失, 这就是"情报局不能正常加橘子"的根因。
  if (reward > 0) { addBoundOrange(user.id, reward); }

  // 情报局 KPI：有效情报（AI >= 4 分）计入今日配额
  if (reward >= INTEL_VALID_SCORE && intelMembers.members[user.id]) {
    const m = intelMembers.members[user.id];
    const today = todayStr();
    if (m.lastSubmitDate !== today) {
      m.todayCount = 0;
      m.lastSubmitDate = today;
    }
    m.todayCount = (m.todayCount || 0) + 1;
    saveIntelMembers(intelMembers);
    console.log('[情报局] ' + username + ' 今日有效情报 ' + m.todayCount + '/' + getIntelQuota(m));
  }

  const intelItem = { id: 'intel-' + crypto.randomBytes(4).toString('hex'), text: intelText, type: type || 'general', author: username, authorName: user.displayName || username, time: now, reward: reward };
  // [2026-12-21 修复] intelData 是解构出的 const, 旧版超 100 条时直接重新赋值
  // 抛 "Assignment to constant variable" → 发情报必 500(情报存了但奖励/响应全丢)。
  // 改为原地截断, 同一数组引用继续被其它路由使用。
  intelData.unshift(intelItem);
  if (intelData.length > 100) intelData.length = 100;
  saveIntel(intelData);
  io.emit('intel_updated', intelItem);
  res.json({ ok: true, reward: reward, intel: intelItem });
});

  console.log('[情报局] Orange Network 情报局模块已挂载');

  // ============ 情报悬赏（问题托管发放，满意自动付，争议移交超管）============
  const BOUNTY_FILE = path.join(__dirname, 'bounties.json');
  function loadBounties() {
    // [2026-12-30 修复] 旧写法把 `const d` 声明在 try 块内、却在块外 `return d`，
    // 作用域不对→ bounties.json 一存在（发过第一条悬赏后）就跳 ReferenceError。
    // 而本函数在模块加载时就被调用，等于服务器下次重启直接起不来。
    let d = null;
    try { d = SEC.deepNull(JSON.parse(fs.readFileSync(BOUNTY_FILE, 'utf8'))); } catch (e) { return SEC.deepNull([]); }
    return Array.isArray(d) ? d : SEC.deepNull([]);
  }
  function saveBounties(d) {
    try { fs.writeFileSync(BOUNTY_FILE, JSON.stringify(d, null, 2)); } catch (e) {}
  }
  let bounties = loadBounties();
  if (bounties.length > 300) bounties = bounties.slice(0, 300);

  const BOUNTY_MAX = 100000;           // 单条悬赏上限
  // 冷却可用环境变量调低（测试/应急），默认 60s / 5s
  const BOUNTY_CREATE_COOLDOWN = process.env.BOUNTY_CREATE_CD != null ? Math.max(0, Number(process.env.BOUNTY_CREATE_CD) || 0) : 60 * 1000;
  const BOUNTY_ANSWER_COOLDOWN = process.env.BOUNTY_ANSWER_CD != null ? Math.max(0, Number(process.env.BOUNTY_ANSWER_CD) || 0) : 5 * 1000;
  let bountyLastCreate = {}, bountyLastAnswer = {};

  function bountyById(id) { return bounties.find(b => b.id === id); }
  function isSuper(username) { const u = state.users[username]; return !!(u && u.isSuperAdmin); }
  function uidOf(username) { const u = state.users[username]; return u ? u.id : null; }
  function dispName(username) { const u = state.users[username]; return (u && u.displayName) || username; }

  // 扣款并记录构成（先绑定后非绑定），用于退款原路返还
  function bountyDeduct(userId, amount) {
    const bal = getBalance(userId);
    const boundBefore = Math.max(0, bal.bound), tradeBefore = Math.max(0, bal.tradeable);
    deductOrange(userId, amount);
    const fromBound = boundBefore - Math.max(0, bal.bound);
    const fromTradeable = tradeBefore - Math.max(0, bal.tradeable);
    saveLobster(lobsterData);
    return { fromBound, fromTradeable };
  }
  function bountyRefund(userId, parts) {
    if (parts.fromBound > 0) addBoundOrange(userId, parts.fromBound);
    if (parts.fromTradeable > 0) addTradeableOrange(userId, parts.fromTradeable);
    saveLobster(lobsterData);
  }
  function broadcastBounty(b, note) {
    const payload = { id: b.id, note: note || null };
    io.emit('bounty_updated', payload);
  }

  // 创建悬赏：立即托管，防跑单
  app.post('/api/bounty/create', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const user = state.users[username];
    const q = String((req.body || {}).question || '').trim();
    const bound = Math.floor(Number((req.body || {}).bound) || 0);
    const tradeable = Math.floor(Number((req.body || {}).tradeable) || 0);
    if (!q || q.length > 200) return res.json({ ok: false, msg: '问题为空或太长（≤200字）' });
    if (bound < 0 || tradeable < 0 || bound + tradeable <= 0) return res.json({ ok: false, msg: '悬赏金额不对' });
    if (bound + tradeable > BOUNTY_MAX) return res.json({ ok: false, msg: '单条悬赏最多 ' + BOUNTY_MAX + ' 🍊' });
    const now = Date.now();
    if (now - (bountyLastCreate[user.id] || 0) < BOUNTY_CREATE_COOLDOWN) return res.json({ ok: false, msg: '发太快了，歇一分钟再说' });
    const bal = getBalance(user.id);
    if (bal.oranges < bound + tradeable) return res.json({ ok: false, msg: '橘子不够（需要 ' + (bound + tradeable) + ' 🍊，当前 ' + Math.floor(bal.oranges) + '）' });
    const parts = bountyDeduct(user.id, bound + tradeable);
    bountyLastCreate[user.id] = now;
    const b = {
      id: 'bty-' + crypto.randomBytes(4).toString('hex'),
      question: q, type: (req.body && req.body.type) || 'question',
      creator: username, creatorId: user.id, creatorName: user.displayName || username,
      rewardBound: parts.fromBound, rewardTradeable: parts.fromTradeable,
      status: 'open', answers: [], interested: [], unlocked: false, unlockTip: null,
      created: now, settled: null, adminNote: null,
    };
    bounties.unshift(b);
    if (bounties.length > 300) bounties.length = 300;
    saveBounties(bounties);
    saveState();
    broadcastBounty(b, 'created');
    res.json({ ok: true, bounty: b, oranges: getBalance(user.id).oranges });
  });

  // 隐私视图：路人只见🔒数量；回答者见自己那条；发布者见全部；超管见全部
  app.get('/api/bounty/list', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const me = uidOf(username);
    const list = bounties.slice(0, 100).map(b => {
      const isCreator = b.creator === username;
      const superMe = isSuper(username);
      const isInterested = (b.interested || []).includes(username);
      // 可见范围：发布者/超管全见；其他人——自己写的回答永远可见；
      // 开放答案后，感兴趣者（或已采纳时所有人）可见被采纳的那条
      let answers;
      if (isCreator || superMe) answers = b.answers;
      else {
        answers = b.answers.filter(a => a.userId === me);
        if (b.unlocked && isInterested) {
          const extra = b.acceptedAnswerId
            ? b.answers.filter(a => a.id === b.acceptedAnswerId)
            : b.answers;
          const seen = new Set(answers.map(a => a.id));
          answers = answers.concat(extra.filter(a => !seen.has(a.id)));
        }
      }
      return Object.assign({}, b, {
        answers,
        answerCount: b.answers.length,
        interestCount: (b.interested || []).length,
        iAmInterested: isInterested,
        amCreator: isCreator,
        // 路人不应知道谁在感兴趣（防社交压力），仅发布者可见名单
        interested: (isCreator || superMe) ? b.interested : undefined,
        lockedCount: Math.max(0, b.answers.length - answers.length),
      });
    });
    res.json({ ok: true, bounties: list, amISuper: isSuper(username) });
  });

  // 感兴趣：计数公开；名单仅发布者/超管可见；可取消
  app.post('/api/bounty/interested', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const b = bountyById(req.body && req.body.id);
    if (!b) return res.json({ ok: false, msg: '悬赏不存在' });
    if (b.creator === username) return res.json({ ok: false, msg: '自己不需要感兴趣' });
    if (!b.interested) b.interested = [];
    const i = b.interested.indexOf(username);
    if (i === -1) b.interested.push(username); else b.interested.splice(i, 1);
    saveBounties(bounties);
    broadcastBounty(b, i === -1 ? 'interested' : 'uninterested');
    res.json({ ok: true, interestCount: b.interested.length, iAmInterested: i === -1 });
  });

  // 开放答案：发布者手动揭晓。可选追加「揭秘小费」由全体感兴趣者平分（绑/非绑各自整除，余数不退）
  app.post('/api/bounty/unlock', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const b = bountyById(req.body && req.body.id);
    if (!b) return res.json({ ok: false, msg: '悬赏不存在' });
    if (b.creator !== username) return res.status(403).json({ ok: false, msg: '只有发布者可开放答案' });
    if (b.unlocked) return res.json({ ok: false, msg: '已经开放过了' });
    if (!b.answers.length) return res.json({ ok: false, msg: '还没有回答，开放个寂寞' });
    const tipBound = Math.max(0, Math.floor(Number((req.body || {}).bound) || 0));
    const tipTrade = Math.max(0, Math.floor(Number((req.body || {}).tradeable) || 0));
    const fans = (b.interested || []).filter(n => state.users[n] && n !== username);
    if (tipBound + tipTrade > 0) {
      const bal = getBalance(uidOf(username));
      if (bal.oranges < tipBound + tipTrade) return res.json({ ok: false, msg: '小费不够（需 ' + (tipBound + tipTrade) + ' 🍊）' });
      bountyDeduct(uidOf(username), tipBound + tipTrade);
      if (fans.length > 0) {
        const eachB = Math.floor(tipBound / fans.length), eachT = Math.floor(tipTrade / fans.length);
        for (const fn of fans) {
          if (eachB > 0) addBoundOrange(uidOf(fn), eachB);
          if (eachT > 0) addTradeableOrange(uidOf(fn), eachT);
        }
        // 整除余数原路退回发布者，不多扣
        const leftB = tipBound - eachB * fans.length, leftT = tipTrade - eachT * fans.length;
        if (leftB > 0 || leftT > 0) bountyRefund(uidOf(username), { fromBound: leftB, fromTradeable: leftT });
      } else {
        // 无人感兴趣：小费全退
        bountyRefund(uidOf(username), { fromBound: tipBound, fromTradeable: tipTrade });
      }
      b.unlockTip = { bound: tipBound, tradeable: tipTrade, shared: fans.length };
    }
    b.unlocked = true;
    // 无小费也要通知感兴趣的人来看
    for (const fn of fans) {
      const socks = ctx.nameToSockets && ctx.nameToSockets[fn];
      if (socks) for (const s of socks) s.emit('bounty_unlocked', { bountyId: b.id, question: b.question, tip: (b.unlockTip ? Math.floor((b.unlockTip.bound + b.unlockTip.tradeable) / Math.max(1, fans.length)) : 0) });
    }
    b.unlocked = true;
    saveBounties(bounties); saveState();
    broadcastBounty(b, 'unlocked');
    res.json({ ok: true, msg: '答案已开放' + (fans.length ? '，' + fans.length + ' 个感兴趣的人收到' : ''), interestCount: fans.length });
  });

  // 回答：仅发布者与回答者本人可见（服务端已过滤，见 list）
  app.post('/api/bounty/answer', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const user = state.users[username];
    const { id, text } = req.body || {};
    const b = bountyById(id);
    if (!b) return res.json({ ok: false, msg: '悬赏不存在' });
    if (b.status !== 'open') return res.json({ ok: false, msg: '该悬赏已结束' });
    if (b.creator === username) return res.json({ ok: false, msg: '自己不能回答自己的悬赏' });
    const t = String(text || '').trim();
    if (!t || t.length > 300) return res.json({ ok: false, msg: '回答为空或太长' });
    if (b.answers.length >= 20) return res.json({ ok: false, msg: '回答满了' });
    const now = Date.now();
    if (now - (bountyLastAnswer[user.id] || 0) < BOUNTY_ANSWER_COOLDOWN) return res.json({ ok: false, msg: '慢点答，防抖中' });
    if (b.answers.some(a => a.userId === user.id)) return res.json({ ok: false, msg: '你已经答过了' });
    bountyLastAnswer[user.id] = now;
    const ans = { id: 'ans-' + crypto.randomBytes(3).toString('hex'), userId: user.id, username, name: user.displayName || username, text: t, time: now, paid: false };
    b.answers.push(ans);
    saveBounties(bounties);
    // 定向通知发布者
    const socks = ctx.nameToSockets && ctx.nameToSockets[b.creator];
    if (socks) for (const s of socks) s.emit('bounty_answer', { bountyId: b.id, answerId: ans.id, question: b.question, name: ans.name });
    broadcastBounty(b, 'answered');
    res.json({ ok: true, answer: ans });
  });

  // 发布者满意 → 自动全额支付
  app.post('/api/bounty/accept', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const { id, answerId } = req.body || {};
    const b = bountyById(id);
    if (!b) return res.json({ ok: false, msg: '悬赏不存在' });
    if (b.creator !== username) return res.status(403).json({ ok: false, msg: '只有发布者能采纳' });
    if (b.status !== 'open') return res.json({ ok: false, msg: '该悬赏已结算' });
    const ans = b.answers.find(a => a.id === answerId);
    if (!ans) return res.json({ ok: false, msg: '回答不存在' });
    // 回答者已注销 → 退款
    if (!state.users[ans.username]) {
      bountyRefund(b.creatorId, { fromBound: b.rewardBound, fromTradeable: b.rewardTradeable });
      b.status = 'refunded'; b.settled = Date.now();
      saveBounties(bounties); saveState(); broadcastBounty(b, 'refunded');
      return res.json({ ok: true, msg: '回答者不存在，赏金已退回' });
    }
    if (ans.userId) { bountyRefund(ans.userId, { fromBound: b.rewardBound, fromTradeable: b.rewardTradeable }); ans.paid = true; }
    for (const a of b.answers) if (a.id !== ans.id) a.paid = false;
    b.status = 'paid'; b.acceptedAnswerId = ans.id; b.settled = Date.now();
    saveBounties(bounties); saveState();
    broadcastBounty(b, 'paid');
    // 给回答者发一条私聊/系统提示
    const asocks = ctx.nameToSockets && ctx.nameToSockets[ans.username];
    if (asocks) for (const s of asocks) s.emit('bounty_won', { bountyId: b.id, question: b.question, amount: b.rewardBound + b.rewardTradeable, from: b.creatorName });
    res.json({ ok: true, msg: '赏金已支付：' + ans.name + ' 获得 ' + (b.rewardBound + b.rewardTradeable) + ' 🍊' });
  });

  // 发布者不满意 → 移交超管
  app.post('/api/bounty/dispute', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const { id, answerId, reason } = req.body || {};
    const b = bountyById(id);
    if (!b) return res.json({ ok: false, msg: '悬赏不存在' });
    if (b.creator !== username && !isSuper(username)) return res.status(403).json({ ok: false, msg: '只有发布者能发起争议' });
    if (b.status !== 'open') return res.json({ ok: false, msg: '该悬赏已结算' });
    b.status = 'disputed';
    b.dispute = { by: username, answerId: answerId || null, reason: String(reason || '').slice(0, 200), time: Date.now() };
    saveBounties(bounties);
    broadcastBounty(b, 'disputed');
    // 通知超管（在线即推）
    for (const [un, u] of Object.entries(state.users)) {
      if (u.isSuperAdmin && ctx.nameToSockets && ctx.nameToSockets[un]) {
        for (const s of ctx.nameToSockets[un]) s.emit('bounty_dispute', { bountyId: b.id, question: b.question, by: username });
      }
    }
    res.json({ ok: true, msg: '已移交超管审批' });
  });

  // 无人回答前可取消，全额退款
  app.post('/api/bounty/cancel', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const b = bountyById(req.body && req.body.id);
    if (!b) return res.json({ ok: false, msg: '悬赏不存在' });
    if (b.creator !== username) return res.status(403).json({ ok: false, msg: '只有发布者可取消' });
    if (b.status !== 'open') return res.json({ ok: false, msg: '已有回答/已结算，不能直接取消（可发起争议）' });
    if (b.answers.length > 0) return res.json({ ok: false, msg: '已有 ' + b.answers.length + ' 个回答，请采纳或发起争议' });
    bountyRefund(b.creatorId, { fromBound: b.rewardBound, fromTradeable: b.rewardTradeable });
    b.status = 'cancelled'; b.settled = Date.now();
    saveBounties(bounties); saveState(); broadcastBounty(b, 'cancelled');
    res.json({ ok: true, msg: '已取消，托管赏金全额退回' });
  });

  // 超管裁决：pay（支付选中回答）/ refund（退发布者）/ split（对半分）
  app.post('/api/bounty/admin-decide', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    if (!isSuper(username)) return res.status(403).json({ ok: false, msg: '仅超级管理员可裁决' });
    const { id, action, answerId, note } = req.body || {};
    const b = bountyById(id);
    if (!b) return res.json({ ok: false, msg: '悬赏不存在' });
    if (b.status !== 'disputed') return res.json({ ok: false, msg: '该悬赏不在争议状态' });
    const totalBound = b.rewardBound, totalTrade = b.rewardTradeable, total = totalBound + totalTrade;
    const ans = answerId ? b.answers.find(a => a.id === answerId) : null;
    const ansUser = ans ? state.users[ans.username] : null;
    b.adminNote = String(note || '').slice(0, 200);
    if (action === 'pay') {
      if (!ans || !ansUser) return res.json({ ok: false, msg: '需指定有效回答' });
      bountyRefund(ansUser.id, { fromBound: totalBound, fromTradeable: totalTrade });
      ans.paid = true; b.status = 'paid'; b.acceptedAnswerId = ans.id;
    } else if (action === 'refund') {
      bountyRefund(b.creatorId, { fromBound: totalBound, fromTradeable: totalTrade });
      b.status = 'refunded';
    } else if (action === 'split') {
      if (!ans || !ansUser) return res.json({ ok: false, msg: '需指定有效回答' });
      // 对半：非绑定可拆，绑定部分优先给回答者（干活的人）
      const half = Math.floor(total / 2);
      const ansBound = Math.min(totalBound, half);
      const ansTrade = Math.min(totalTrade, half - ansBound);
      bountyRefund(ansUser.id, { fromBound: ansBound, fromTradeable: ansTrade });
      bountyRefund(b.creatorId, { fromBound: totalBound - ansBound, fromTradeable: totalTrade - ansTrade });
      ans.paid = true; b.status = 'split'; b.acceptedAnswerId = ans.id;
    } else {
      return res.json({ ok: false, msg: 'action 需为 pay/refund/split' });
    }
    b.settled = Date.now();
    saveBounties(bounties); saveState(); broadcastBounty(b, 'admin-decided');
    res.json({ ok: true, msg: '已裁决：' + b.status });
  });

  console.log('[情报局] 悬赏模块已挂载（托管/采纳/争议/超管裁决）');
};
