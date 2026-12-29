'use strict';
// ============ 粉笔（刮粉笔 / 换橘子 / 泼粉笔） ============
// 玩法（2026-12-22 用户口径）：
//   1) 用尺子刮粉笔，每刮一下得 0.1g；
//   2) 10g 粉笔换 10🍊（可选，粉笔也可以留着攒着泼）；
//   3) 选一个在线同学泼粉笔，1g 泼 1 秒，被泼者在时长内看不到所有消息。
//
// 服务端权威（吸取 2026-12-20 渗透测试结论，客户端一律不可信）：
//   - 粉笔克数全部服务端计算，刮/兑换/泼都走服务端结算，客户端只发意图；
//   - 刮一下最小间隔 STROKE_MS + 每小时/每日产量上限，脚本狂点刷不出超额；
//   - 泼的目标必须在线，不能泼自己/管理员/超管/封禁者；
//     单次 ≤ POUR_MAX_SEC 秒、每人每日 ≤ POUR_DAY_MAX_SEC 秒、同一目标冷却
//     POUR_TARGET_CD_MS、单人累计失明 ≤ BLIND_MAX_SEC（防霸凌）；
//   - "看不到消息"由服务端裁决（实测 socket.io 的 io.to/io.emit 广播不经过
//     socket.emit/packet，故必须双管齐下）：
//     a) 包 io.emit / io.to(...).emit —— 消息类事件逐 socket 投递，失明者跳过；
//     b) 每个 socket 连接时包 socket.emit —— 拦 join 时的 history 回放；
//     c) REST /api/history /api/search 返回脱敏内容 —— 刷新页面也绕不过；
//   - 注意: 这是游戏规则而不是安全边界（改过的客户端仍可抓包看到内容）。
const fs = require('fs');
const SEC = require('./sec-hardening'); // [2026-12-29] 深空原型化数据加载
const path = require('path');

module.exports = function setupChalk(app, io, ctx) {
  const FILE = path.join(__dirname, 'chalk.json');
  const { tokens, state, getBalance, saveLobster, lobsterData } = ctx;

  const GRAM_PER_STROKE = 0.1;                                          // 刮一下 = 0.1g
  const STROKE_MS = Math.max(1, Number(process.env.CHALK_STROKE_MS || 220));
  const HOUR_MAX_G = Math.max(1, Number(process.env.CHALK_HOUR_G || 30));
  const DAY_MAX_G = Math.max(1, Number(process.env.CHALK_DAY_G || 120));
  const ORANGE_PER_G = Math.max(0.01, Number(process.env.CHALK_ORANGE_PER_G || 1)); // 10g=10🍊
  const POUR_MAX_SEC = Math.max(1, Number(process.env.CHALK_POUR_MAX_SEC || 10));
  const POUR_DAY_MAX_SEC = Math.max(1, Number(process.env.CHALK_POUR_DAY_SEC || 60));
  const POUR_TARGET_CD_MS = Math.max(0, Number(process.env.CHALK_POUR_CD_MS || 60000));
  const BLIND_MAX_SEC = Math.max(1, Number(process.env.CHALK_BLIND_MAX_SEC || 60));

  const BLIND_EVENTS = new Set([
    'message', 'system', 'system_all', 'history', 'dm_message',
    'reaction_update', 'message_deleted', 'typing', 'recall',
  ]);

  // ---- 存取 ----
  let store = load();
  function load() {
    try { const d = SEC.deepNull(JSON.parse(fs.readFileSync(FILE, 'utf8'))); if (d && typeof d === 'object' && !Array.isArray(d)) return d; } catch (e) {}
    return {};
  }
  let saveTimer = null;
  function save() {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try { fs.writeFileSync(FILE, JSON.stringify(store)); } catch (e) { console.error('[粉笔] 存档失败:', e.message); }
    }, 500);
  }
  const round1 = (n) => Math.round(n * 10) / 10;
  function rec(u) {
    let r = store[u];
    if (!r) r = store[u] = { g: 0, day: 0, dayKey: '', hour: 0, hourKey: '', pouredDay: 0, pouredDayKey: '', lastPour: {}, blindUntil: 0, blindBy: null };
    const d = new Date();
    const dk = d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
    const hk = dk + '-' + d.getHours();
    if (r.dayKey !== dk) { r.day = 0; r.pouredDay = 0; r.dayKey = dk; r.pouredDayKey = dk; }
    if (r.pouredDayKey !== dk) { r.pouredDay = 0; r.pouredDayKey = dk; }
    if (r.hourKey !== hk) { r.hour = 0; r.hourKey = hk; }
    if (!r.lastPour) r.lastPour = {};
    return r;
  }

  function isBlind(username) {
    const r = store[username];
    return !!(r && r.blindUntil > Date.now());
  }
  const blindLeft = (username) => {
    const r = store[username];
    return r ? Math.max(0, Math.ceil((r.blindUntil - Date.now()) / 1000)) : 0;
  };
  function sockBlind(s) {
    const n = s.data && s.data.name;
    return n ? isBlind(n) : false;
  }

  // ---- 广播过滤: 包 io.emit / io.to ----
  const rawEmit = io.emit.bind(io);
  io.emit = function (ev) {
    if (!BLIND_EVENTS.has(ev)) return rawEmit.apply(io, arguments);
    for (const s of io.sockets.sockets.values()) {
      if (!sockBlind(s)) { try { s.emit.apply(s, arguments); } catch (e) {} }
    }
    return io;
  };
  const rawTo = io.to.bind(io);
  io.to = function (rooms) {
    const op = rawTo(rooms);
    const list = Array.isArray(rooms) ? rooms : [rooms];
    return {
      emit: function (ev) {
        if (!BLIND_EVENTS.has(ev)) return op.emit.apply(op, arguments);
        const ids = new Set();
        for (const rm of list) {
          const set = io.sockets.adapter.rooms.get(rm);
          if (set && set.size) { set.forEach((id) => ids.add(id)); }
          else if (io.sockets.sockets.has(rm)) ids.add(rm); // rooms 参数有时直接是 socket.id
        }
        for (const id of ids) {
          const s = io.sockets.sockets.get(id);
          if (s && !sockBlind(s)) { try { s.emit.apply(s, arguments); } catch (e) {} }
        }
        return io;
      },
    };
  };

  // ---- REST 脱敏(失明期间刷新/翻页/搜索也看不到内容) ----
  function redactMsg(m) {
    const c = Object.assign({}, m);
    c.text = '▒▓░ 粉笔灰 ░▓▒';
    c.url = null; c.fileName = null; c.poll = null; c.redPacket = null; c.dice = null;
    c.replyTo = null; c.reactions = null;
    return c;
  }
  function blindWrap(pathPrefix) {
    app.use(pathPrefix, (req, res, next) => {
      const tk = req.headers.authorization || (req.query && req.query.token);
      const username = tk && tokens[tk];
      if (username && isBlind(username)) {
        const rawJson = res.json.bind(res);
        res.json = function (body) {
          if (body && Array.isArray(body.messages)) {
            return rawJson(Object.assign({}, body, {
              chalkBlind: true, blindSeconds: blindLeft(username),
              msg: '粉笔灰迷了眼，正在恢复视力…',
              messages: body.messages.map(redactMsg),
            }));
          }
          return rawJson(body);
        };
      }
      next();
    });
  }
  blindWrap('/api/history');
  blindWrap('/api/search');

  // ---- HTTP 接口 ----
  app.get('/api/chalk', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const r = rec(username);
    res.json({
      ok: true,
      grams: round1(r.g),
      dayGrams: round1(r.day), dayMax: DAY_MAX_G, hourMax: HOUR_MAX_G,
      orangePerG: ORANGE_PER_G,
      blindSeconds: blindLeft(username),
      blindBy: blindLeft(username) > 0 ? r.blindBy : null,
      pouredToday: round1(r.pouredDay), pourDayMax: POUR_DAY_MAX_SEC, pourMaxOnce: POUR_MAX_SEC,
    });
  });

  app.get('/api/chalk/targets', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const socks = ctx.nameToSockets || {};
    const list = [];
    for (const n of Object.keys(socks)) {
      if (n === username) continue;
      const u = state.users[n];
      if (!u || u.banned || u.isAdmin || u.isSuperAdmin) continue;
      if (isBlind(n)) continue;
      list.push({ name: n, displayName: u.displayName || n });
    }
    res.json({ ok: true, targets: list });
  });

  function stroke(username) {
    const r = rec(username);
    const now = Date.now();
    if (now - (r._lastStroke || 0) < STROKE_MS) return { ok: false, cooldown: true, msg: '刮太快了，尺子要冒火星' };
    if (r.day >= DAY_MAX_G) return { ok: false, msg: '今天刮了 ' + round1(r.day) + 'g，粉笔盒见底了' };
    if (r.hour >= HOUR_MAX_G) return { ok: false, msg: '这一小时刮得够多了，歇口气' };
    r._lastStroke = now;
    r.g = round1(r.g + GRAM_PER_STROKE);
    r.day = round1(r.day + GRAM_PER_STROKE);
    r.hour = round1(r.hour + GRAM_PER_STROKE);
    save();
    return { ok: true, grams: r.g, gained: GRAM_PER_STROKE, dayGrams: r.day, dayMax: DAY_MAX_G };
  }
  app.post('/api/chalk/stroke', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    res.json(stroke(username));
  });

  app.post('/api/chalk/exchange', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const r = rec(username);
    const want = Number((req.body || {}).grams);
    let g = round1(Number.isFinite(want) && want > 0 ? Math.min(want, r.g) : r.g);
    if (g <= 0) return res.json({ ok: false, msg: '没有粉笔（先去刮几下）' });
    const oranges = Math.floor(g * ORANGE_PER_G);
    if (oranges <= 0) return res.json({ ok: false, msg: '凑满 ' + round1(1 / ORANGE_PER_G) + 'g 才能换 1 个🍊（当前 ' + g + 'g）' });
    const usedG = round1(oranges / ORANGE_PER_G);
    r.g = round1(r.g - usedG);
    const user = state.users[username];
    const bal = getBalance(user.id);
    bal.tradeable = Math.max(0, bal.tradeable + oranges); // 卖粉笔所得 = 非绑定
    bal.oranges = bal.tradeable + bal.bound;
    saveLobster(lobsterData);
    save();
    console.log('[粉笔] ' + username + ' 兑换 ' + usedG + 'g → +' + oranges + '🍊，剩 ' + r.g + 'g');
    res.json({ ok: true, usedGrams: usedG, oranges, leftGrams: r.g, balance: bal.oranges });
  });

  app.post('/api/chalk/pour', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const target = String((req.body || {}).target || '').trim();
    const grams = round1(Number((req.body || {}).grams));
    if (!target) return res.json({ ok: false, msg: '选一个要泼的同学' });
    if (target === username) return res.json({ ok: false, msg: '不能泼自己' });
    const tu = state.users[target];
    if (!tu) return res.json({ ok: false, msg: '对方不存在' });
    if (tu.isAdmin || tu.isSuperAdmin) return res.json({ ok: false, msg: '老师泼不得（管理员免疫）' });
    if (tu.banned) return res.json({ ok: false, msg: '对方已被封禁' });
    const socks = ctx.nameToSockets || {};
    if (!socks[target] || !socks[target].size) return res.json({ ok: false, msg: '对方不在线，泼了也白泼' });
    if (!Number.isFinite(grams) || grams < 1) return res.json({ ok: false, msg: '至少 1g（=1 秒）才能泼' });
    const secs = Math.min(POUR_MAX_SEC, Math.floor(grams));
    if (secs < 1) return res.json({ ok: false, msg: '不足 1 秒，别浪费粉笔' });

    const r = rec(username);
    if (r.g < secs) return res.json({ ok: false, msg: '粉笔不够（要 ' + secs + 'g，你有 ' + r.g + 'g）' });
    if (r.pouredDay + secs > POUR_DAY_MAX_SEC) return res.json({ ok: false, msg: '今天已经泼了 ' + round1(r.pouredDay) + ' 秒，够调皮了' });
    const cd = r.lastPour[target] || 0;
    if (Date.now() - cd < POUR_TARGET_CD_MS) {
      return res.json({ ok: false, msg: '刚泼过 TA，' + Math.ceil((POUR_TARGET_CD_MS - (Date.now() - cd)) / 1000) + ' 秒后再来' });
    }
    const tr = rec(target);
    if (isBlind(target)) return res.json({ ok: false, msg: target + ' 正在擦眼睛，等 TA 好了再说' });
    if (blindLeft(target) + secs > BLIND_MAX_SEC) return res.json({ ok: false, msg: 'TA 今天的失明额度快用完了' });

    const costG = round1(secs); // 1g = 1 秒
    r.g = round1(r.g - costG);
    r.pouredDay = round1(r.pouredDay + secs);
    r.lastPour[target] = Date.now();
    tr.blindUntil = Date.now() + secs * 1000;
    tr.blindBy = state.users[username].displayName || username;
    save();

    const myName = state.users[username].displayName || username;
    // 被泼者必须收到失明公告: chalk_blind 不在 BLIND_EVENTS, 直发即可
    (socks[target] || []).forEach((s) => {
      try { s.emit('chalk_blind', { seconds: secs, by: myName, until: tr.blindUntil }); } catch (e) {}
    });
    // 旁观公告（失明者自己会被 io.emit 过滤跳过；TA 恢复后从 history 补看）
    io.emit('system_all', '🪅 ' + myName + ' 把 ' + costG + 'g 粉笔泼向 ' + (tu.displayName || target) + '，TA 要擦 ' + secs + ' 秒眼睛！');
    console.log('[粉笔] 泼: ' + username + ' → ' + target + ' ' + secs + 's（- ' + costG + 'g，剩 ' + r.g + 'g）');
    res.json({ ok: true, seconds: secs, costGrams: costG, leftGrams: r.g, target });
  });

  // ---- socket: 刮粉笔走 socket 更跟手; 每个连接包一层 emit 拦 history 回放 ----
  io.on('connection', (socket) => {
    const name = socket.data && socket.data.name;
    if (!name) return;
    const origEmit = socket.emit.bind(socket);
    socket.emit = function (ev, data) {
      if (isBlind(name) && BLIND_EVENTS.has(ev)) {
        if (ev === 'history' && Array.isArray(data)) return; // 失明期间不回放历史
        return;
      }
      return origEmit(ev, data);
    };
    socket.on('chalk_stroke', (cb) => { if (typeof cb === 'function') cb(stroke(name)); });
    socket.on('chalk_me', (cb) => {
      if (typeof cb !== 'function') return;
      const r = rec(name);
      const left = blindLeft(name);
      cb({ ok: true, grams: r.g, blindSeconds: left, blindBy: left > 0 ? r.blindBy : null });
    });
    // 刷新/重连时仍在失明期 → 补发状态(公告类事件, 不受拦截)
    const r = rec(name);
    if (r.blindUntil > Date.now()) {
      origEmit('chalk_blind', { seconds: Math.ceil((r.blindUntil - Date.now()) / 1000), by: r.blindBy, until: r.blindUntil });
    }
  });

  console.log('[粉笔] 刮粉笔/兑换/泼粉笔已挂载（' + GRAM_PER_STROKE + 'g/下，' + round1(10 / 10 * (10 * ORANGE_PER_G)) + '🍊 per 10g，1g=1秒失明）');
  return { isBlind, blindLeft, store };
};
