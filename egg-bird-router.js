// ============ 蛋鸟养成系统 ============
const path = require('path');
const SEC = require('./sec-hardening'); // [2026-12-29] 深空原型化数据加载
const fs = require('fs');

module.exports = function setupEggBird(app, ctx) {
  const { tokens, state, getBalance, deductOrange, addTradeableOrange, addBoundOrange, saveState, io } = ctx;
  const FILE = path.join(__dirname, 'egg-bird.json');
  const BUY_COST = 200;
  const DAILY_FEED = 20;
  const GROW_DAYS = 7; // 养7天后成长为成体

  function load() {
    try { return SEC.deepNull(JSON.parse(fs.readFileSync(FILE, 'utf8'))); }
    catch { return { birds: {} }; }
  }
  function save(d) {
    try { fs.writeFileSync(FILE, JSON.stringify(d, null, 2)); } catch {}
  }
  let data = load();
  if (!data.birds) data.birds = {};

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
    const bird = data.birds[username];
    if (!bird) return null;
    settleFeed(username);
    const ageDays = daysSince(bird.boughtAt);
    const grown = ageDays >= GROW_DAYS;
    return {
      owner: username,
      displayName: state.users[username]?.displayName || username,
      boughtAt: bird.boughtAt,
      ageDays,
      grown,
      stage: grown ? 'adult' : 'baby',
      totalFed: bird.totalFed,
      debt: bird.debt || 0,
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
    const { target } = req.body || {};
    if (!target || target === username) return res.json({ ok: false, msg: '请选择有效的对手' });
    const myBird = getBirdInfo(username);
    const enemyBird = getBirdInfo(target);
    if (!myBird) return res.json({ ok: false, msg: '你还没有蛋鸟' });
    if (!enemyBird) return res.json({ ok: false, msg: '对方没有蛋鸟' });
    if (myBird.debt > 0) return res.json({ ok: false, msg: '你的蛋鸟还在饿肚子，先喂饱再战吧' });
    if (enemyBird.debt > 0) return res.json({ ok: false, msg: '对方的蛋鸟在饿肚子，无法对战' });

    // 养的时间久的获胜
    const winner = myBird.ageDays >= enemyBird.ageDays ? username : target;
    const loser = winner === username ? target : username;
    const loserBird = data.birds[loser];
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
    list.sort((a, b) => b.ageDays - a.ageDays || b.totalFed - a.totalFed);
    res.json({ ok: true, ranking: list.slice(0, 50) });
  });

  console.log('[蛋鸟] 蛋鸟养成系统已挂载');
};
