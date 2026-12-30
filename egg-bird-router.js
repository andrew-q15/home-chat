// ============ 蛋鸟养成系统 ============
const path = require('path');
const SEC = require('./sec-hardening'); // [2026-12-29] 深空原型化数据加载
const fs = require('fs');

// 元旦活动窗口（北京时间 2026-12-30 00:00 → 2027-01-03 23:59）
// 复用 new-year-theme 的同一份判定，避免装饰期与限定皮肤售卖期各说各话
const NY = require('./new-year-theme');

module.exports = function setupEggBird(app, ctx) {
  const { tokens, state, getBalance, deductOrange, addTradeableOrange, addBoundOrange, saveState, io } = ctx;
  const FILE = path.join(__dirname, 'egg-bird.json');
  const BUY_COST = 200;
  const DAILY_FEED = 20;
  const GROW_DAYS = 7; // 养7天后成长为成体
  const SKIN_COST = 50;   // 用户定的价：每套 50 🍊（含元旦限定）

  /* ============ 换装套装目录 ============
     parts: 叠在鸟身上的配件（emoji + 定位），worn 时才渲染
     adultOnly: 只有成体才解锁外观差异（幼体也能穿，纯装饰）
     limited: 活动期内才可购买，买到手永久保留
  */
  const SKINS = [
    { id: 'ny2027', name: '元旦限定·烟火锦袍', emoji: '🎆', limited: true,
      desc: '2027 跨年限定，锦袍上挂着会炸的烟火。过完年就绝版，买到手永久可穿。',
      parts: [{ e: '🎇', x: -26, y: -30, s: 34 }, { e: '🧧', x: 16, y: -4, s: 26 }, { e: '✨', x: -6, y: 26, s: 20 }],
      aura: 'ny' },
    { id: 'frog', name: '青蛙套装', emoji: '🐸',
      desc: '头顶一顶青蛙帽，走路呱一声。经典永不过时。',
      parts: [{ e: '🐸', x: -3, y: -34, s: 30 }], aura: '' },
    { id: 'tank', name: '坦克大鸟', emoji: '🪖',
      desc: '钢盔加履带，横冲直撞型。对战时的心理威慑拉满。',
      parts: [{ e: '🪖', x: -3, y: -34, s: 30 }, { e: '⚙️', x: -28, y: 20, s: 22 }, { e: '⚙️', x: 12, y: 20, s: 22 }],
      aura: 'heavy' },
    { id: 'elite', name: '精英大鸟', emoji: '🎖️',
      desc: '墨镜+勋章+披风，蛋鸟里的特种兵。',
      parts: [{ e: '🕶️', x: -2, y: -16, s: 26 }, { e: '🎖️', x: -24, y: 2, s: 22 }, { e: '🦅', x: 20, y: -26, s: 26 }],
      aura: 'sharp' },
    { id: 'orange-dragon', name: '橘龙战甲', emoji: '🐉',
      desc: '自研款：套一身橘子色龙鳞甲，背后一条小龙跟着飞。',
      parts: [{ e: '🐉', x: 22, y: -30, s: 30 }, { e: '🔥', x: -26, y: 8, s: 22 }], aura: 'glow' },
    { id: 'astro', name: '宇航蛋鸟', emoji: '🚀',
      desc: '自研款：蛋壳本来就像宇航头盔，索性直接上天。',
      parts: [{ e: '🪐', x: 24, y: -28, s: 24 }, { e: '🚀', x: -28, y: 16, s: 24 }], aura: 'float' },
    { id: 'chef', name: '黑暗料理厨神', emoji: '🍳',
      desc: '自研款：从赛博厨房杀出来的男人，锅铲就是武器。',
      parts: [{ e: '👨‍🍳', x: -3, y: -34, s: 30 }, { e: '🍳', x: 22, y: 2, s: 26 }], aura: '' },
    { id: 'salaryman', name: '打工鸟', emoji: '💼',
      desc: '自研款：公文包 + 工牌，早上九点准时出现在机房。',
      parts: [{ e: '💼', x: 24, y: 12, s: 26 }, { e: '🏷️', x: -22, y: 0, s: 20 }], aura: 'tired' },
  ];
  const SKIN_BY_ID = {};
  SKINS.forEach(k => { SKIN_BY_ID[k.id] = k; });

  function ensureSkinFields(bird) {
    if (!bird) return bird;
    if (!Array.isArray(bird.skins)) bird.skins = [];
    if (bird.wearing !== null && typeof bird.wearing !== 'string') bird.wearing = null;
    if (bird.wearing && !SKIN_BY_ID[bird.wearing]) bird.wearing = null; // 目录里删掉的套装自动卸下
    return bird;
  }

  function load() {
    try { return SEC.deepNull(JSON.parse(fs.readFileSync(FILE, 'utf8'))); }
    catch { return { birds: {} }; }
  }
  function save(d) {
    try { fs.writeFileSync(FILE, JSON.stringify(d, null, 2)); } catch {}
  }
  let data = load();
  if (!data.birds) data.birds = SEC.nullDict();
  // 已有存档补换装字段（一次性迁移，不碰 boughtAt/totalFed/debt）
  let migrated = 0;
  Object.keys(data.birds).forEach(u => { if (ensureSkinFields0(data.birds[u])) migrated++; });
  if (migrated) save(data);
  function ensureSkinFields0(b) {
    if (!b || Array.isArray(b)) return false;
    let ch = false;
    if (!Array.isArray(b.skins)) { b.skins = []; ch = true; }
    if (typeof b.wearing !== 'string' && b.wearing !== null) { b.wearing = null; ch = true; }
    return ch;
  }

  // 计算从购买到现在经过的天数
  function daysSince(ts) {
    return Math.floor((Date.now() - ts) / (24 * 3600 * 1000));
  }
  // Resolve userId for balance operations (lobster.json uses user.id as key)
  function getUserId(username) {
    return state.users[username]?.id || username;
  }

  // 结算每日喂养消耗（按实际经过天数扣费）
  function settleFeed(username) {
    const bird = data.birds[username];
    if (!bird) return null;
    const days = daysSince(bird.lastSettled || bird.boughtAt);
    if (days <= 0) return bird;
    const cost = days * DAILY_FEED;
    const bal = getBalance(getUserId(username));
    if (bal.oranges >= cost) {
      deductOrange(getUserId(username), cost);
      bird.totalFed += cost;
      bird.lastSettled = Date.now();
      save(data);
    } else {
      // 余额不足时只扣能扣的部分，记录欠费
      const canPay = bal.oranges;
      if (canPay > 0) {
        deductOrange(getUserId(username), canPay);
        bird.totalFed += canPay;
      }
      bird.debt = (bird.debt || 0) + (cost - canPay);
      bird.lastSettled = Date.now();
      save(data);
    }
    return bird;
  }

  // 获取蛋鸟状态（含成长阶段）
  function getBirdInfo(username) {
    // [2026-12-30 修复] 必须查自身键：原型键（constructor/toString/__proto__…）会命中 Object.prototype
    // 上的方法/属性，导致“该用户有蛋鸟”为真——空库或任何情况下都会把方法当记录用。
    if (typeof username !== 'string' || !Object.prototype.hasOwnProperty.call(data.birds, username)) return null;
    const bird = data.birds[username];
    if (!bird || typeof bird !== 'object' || !bird.boughtAt) return null;
    settleFeed(username);
    const ageDays = daysSince(bird.boughtAt);
    const grown = ageDays >= GROW_DAYS;
    ensureSkinFields(bird);
    return {
      owner: username,
      displayName: state.users[username]?.displayName || username,
      boughtAt: bird.boughtAt,
      ageDays,
      grown,
      stage: grown ? 'adult' : 'baby',
      totalFed: bird.totalFed,
      debt: bird.debt || 0,
      wearing: bird.wearing || null,
      skinCount: (bird.skins || []).length,
    };
  }

  // 查询我的蛋鸟
  app.get('/api/egg-bird/mine', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const info = getBirdInfo(username);
    res.json({ ok: true, bird: info });
  });

  // 购买蛋鸟
  app.post('/api/egg-bird/buy', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    if (data.birds[username]) return res.json({ ok: false, msg: '你已经有一只蛋鸟了' });
    const bal = getBalance(getUserId(username));
    if (bal.oranges < BUY_COST) return res.json({ ok: false, msg: `橘子不足，需要 ${BUY_COST} 个` });
    deductOrange(getUserId(username), BUY_COST);
    data.birds[username] = {
      boughtAt: Date.now(),
      lastSettled: Date.now(),
      totalFed: 0,
      debt: 0,
      skins: [],
      wearing: null,
    };
    save(data);
    io.emit('egg_bird_buy', { user: state.users[username]?.displayName || username });
    res.json({ ok: true, msg: '购买成功！你的蛋鸟诞生了 🐣' });
  });

  // 查看某人的蛋鸟
  app.get('/api/egg-bird/info/:user', (req, res) => {
    const target = req.params.user;
    const info = getBirdInfo(target);
    if (!info) return res.json({ ok: false, msg: '该用户没有蛋鸟' });
    res.json({ ok: true, bird: info });
  });

  // 对战：发起者 vs 目标用户
  app.post('/api/egg-bird/battle', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const target = (req.body || {}).target;
    if (!target || typeof target !== 'string' || target === username) return res.json({ ok: false, msg: '请选择有效的对手' });
    // [2026-12-30] 双重校验：对手必须是「已注册的真实账号」+「确实拥有蛋鸟」。
    // 光看字典键存在不可靠（原型键 / 数据文件缺失时的回退对象），所以再查 users 表。
    if (!Object.prototype.hasOwnProperty.call(state.users, target)) return res.json({ ok: false, msg: '对方不存在' });
    const myBird = getBirdInfo(username);
    const enemyBird = getBirdInfo(target);
    if (!myBird) return res.json({ ok: false, msg: '你还没有蛋鸟' });
    if (!enemyBird) return res.json({ ok: false, msg: '对方没有蛋鸟' });
    if (myBird.debt > 0) return res.json({ ok: false, msg: '你的蛋鸟还在饿肚子，先喂饱再战吧' });
    if (enemyBird.debt > 0) return res.json({ ok: false, msg: '对方的蛋鸟在饿肚子，无法对战' });

    // 养的时间久的获胜
    const winner = myBird.ageDays >= enemyBird.ageDays ? username : target;
    const loser = winner === username ? target : username;
    const loserBird = Object.prototype.hasOwnProperty.call(data.birds, loser) ? data.birds[loser] : null;
    if (!loserBird) return res.json({ ok: false, msg: '对战异常，请重试' }); // [2026-12-30] 不拿原型方法当记录结算
    const reward = Math.floor((loserBird.totalFed || 0) / 20);

    if (reward > 0) {
      addBoundOrange(getUserId(winner), reward);
    }

    const result = {
      winner,
      winnerName: state.users[winner]?.displayName || winner,
      loser,
      loserName: state.users[loser]?.displayName || loser,
      winnerAge: winner === username ? myBird.ageDays : enemyBird.ageDays,
      loserAge: loser === username ? myBird.ageDays : enemyBird.ageDays,
      reward,
    };
    io.emit('egg_bird_battle', result);
    res.json({ ok: true, ...result });
  });

  // 排行榜：按养殖天数排序
  app.get('/api/egg-bird/ranking', (req, res) => {
    const list = Object.keys(data.birds).map(u => getBirdInfo(u)).filter(Boolean);
    list.forEach(x => { x.fightable = (x.debt || 0) <= 0; });
    list.sort((a, b) => b.ageDays - a.ageDays || b.totalFed - a.totalFed);
    res.json({ ok: true, ranking: list.slice(0, 50) });
  });

  // ============ [2026-12-30 新增] 换装：套装目录 / 购买 / 穿戴 ============

  // 目录 + 我的持有情况
  app.get('/api/egg-bird/skins', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const bird = data.birds[username];
    if (bird) ensureSkinFields(bird);
    const active = NY.isSeasonOn(new Date());
    res.json({
      ok: true,
      cost: SKIN_COST,
      nyActive: active,
      // 限定标记：活动外仍可看到，但标明"已绝版"
      skins: SKINS.map(k => ({
        id: k.id, name: k.name, emoji: k.emoji, desc: k.desc, aura: k.aura || '',
        limited: !!k.limited,
        purchasable: k.limited ? active : true,
        owned: !!(bird && (bird.skins || []).indexOf(k.id) !== -1),
      })),
      owned: bird ? (bird.skins || []).slice() : [],
      wearing: bird ? (bird.wearing || null) : null,
    });
  });

  // 买套装：一律 50 🍊，走双轨口径扣款（不直改 bal.oranges）
  app.post('/api/egg-bird/skin/buy', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const user = state.users[username];
    if (!user) return res.status(401).json({ ok: false, msg: '用户不存在' });
    const bird = data.birds[username];
    if (!bird) return res.json({ ok: false, msg: '先领养一只蛋鸟才能换装' });
    const id = String((req.body || {}).id || '');
    const skin = Object.prototype.hasOwnProperty.call(SKIN_BY_ID, id) ? SKIN_BY_ID[id] : null;
    if (!skin) return res.json({ ok: false, msg: '没有这套装扮' });
    ensureSkinFields(bird);
    if (bird.skins.indexOf(id) !== -1) return res.json({ ok: false, msg: '这套你已经有了' });
    if (skin.limited && !NY.isSeasonOn(new Date())) {
      return res.json({ ok: false, msg: '元旦限定已过售卖期，绝版了' });
    }
    const uid = getUserId(username);
    const bal = getBalance(uid);
    if (bal.oranges < SKIN_COST) return res.json({ ok: false, msg: '橘子不足，这套要 ' + SKIN_COST + ' 🍊' });

    // 先扣再入账：中途崩溃只会少赚不会白送（幂等靠 owned 判定）
    deductOrange(uid, SKIN_COST);
    bird.skins.push(id);
    bird.wearing = id;            // 买完直接穿上，少一步操作
    save(data);
    saveState();

    const dn = user.displayName || username;
    io.emit('egg_bird_skin', { user: username, displayName: dn, skin: id, skinName: skin.name, first: true });
    console.log('[蛋鸟换装] ' + username + ' 购买 ' + skin.name + ' (-' + SKIN_COST + '🍊)');
    res.json({
      ok: true, owned: bird.skins.slice(), wearing: bird.wearing,
      oranges: getBalance(uid).oranges,
      msg: (skin.limited ? '🎆 抢到元旦限定！' : '已解锁 ') + skin.name + '，已自动穿上',
    });
  });

  // 换装：已持有即可随便换，免费；传 null 卸下
  app.post('/api/egg-bird/skin/wear', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const bird = data.birds[username];
    if (!bird) return res.json({ ok: false, msg: '你还没有蛋鸟' });
    ensureSkinFields(bird);
    const raw = (req.body || {}).id;
    const id = (raw === null || raw === '' || raw === 'none') ? null : String(raw);
    if (id !== null) {
      if (!Object.prototype.hasOwnProperty.call(SKIN_BY_ID, id)) return res.json({ ok: false, msg: '没有这套装扮' });
      if (bird.skins.indexOf(id) === -1) return res.json({ ok: false, msg: '你还没有这套装扮' });
    }
    bird.wearing = id;
    save(data);
    const dn = (state.users[username] || {}).displayName || username;
    io.emit('egg_bird_skin', { user: username, displayName: dn, skin: id, skinName: id ? SKIN_BY_ID[id].name : '', first: false });
    res.json({ ok: true, wearing: id, msg: id ? '已换上 ' + SKIN_BY_ID[id].name : '已卸下装扮' });
  });

  // 配件定义给前端渲染用（不在前端写死，避免两端不一致）
  app.get('/api/egg-bird/skin-parts', (req, res) => {
    res.json({
      ok: true,
      parts: SKINS.reduce((m, k) => { m[k.id] = { parts: k.parts, aura: k.aura || '', name: k.name, emoji: k.emoji }; return m; }, {}),
    });
  });

  console.log('[蛋鸟] 蛋鸟养成系统已挂载（含换装 ' + SKINS.length + ' 套）');
};
