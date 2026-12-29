'use strict';
// ============ 拼手速对战（服务端权威判定） ============
// 玩法（2026-12-22 用户口径）：
//   两人配对 → 每回合屏幕变红"别按"，随机延迟后变绿"抢！"，先按到的赢下回合，
//   对方掉血；【血量掉下来一半之后，每回合可以多扣一个】（伤害 1 → 2）；
//   血量扣到 0，对方胜利。
//
// 口径说明（可一行改掉的两个参数见 SD_* 环境变量）：
//   "有一半的血量下来以后就可以扣一个" 理解为：败方血量 <= 上限一半时，
//   该回合额外多扣 1（进入"重伤期"，输一回合掉 2）。
//   若老板本意是"过半后由胜方手动选择扣 1"，把 EXTRA_ON_HALF 设为 -1 并改成按钮即可。
//
// 安全设计（吸取 2026-12-20 渗透测试结论）：
//   - 血量/胜负 100% 服务端计算，绝不接受客户端上报的 hp（旧 duel-router 那种
//     duel_sync 直接写 p.hp = data.hp 的写法可被任意伪造，已不复用）。
//   - 客户端只能发 sd_join / sd_leave / sd_tap{round}，且必须在本局配对名单内。
//   - 回合号绑定：过期/重复/跨局的 tap 一律丢弃，无法用旧包"补刀"。
//   - 抢跑判定用服务端时钟（goAt 与到达时间同源），客户端拿不到 goAt，
//     无法提前 1ms 抢按。抢跑直接判本回合负。
//   - 未接橘子支付（无经济利益 → 脚本抢赢没有收益）；若要加赌注需同时启用
//     最小反应时下限，见文末注释。
const crypto = require('crypto');
const SEC = require('./sec-hardening'); // [2026-12-29] 深空原型化数据加载
const fs = require('fs');
const path = require('path');

module.exports = function setupSpeedDuel(io, ctx) {
  const FILE = path.join(__dirname, 'speed-duel.json');
  const HP_MAX = Math.max(4, Number(process.env.SD_HP || 10));
  const DELAY_MIN = Math.max(200, Number(process.env.SD_DELAY_MIN || 1200));
  const DELAY_MAX = Math.max(DELAY_MIN, Number(process.env.SD_DELAY_MAX || 3500));
  const WINDOW = Math.max(500, Number(process.env.SD_WINDOW || 2500)); // 变绿后多久没人按算空回合
  const EXTRA_ON_HALF = Math.max(0, Number(process.env.SD_EXTRA_ON_HALF || 1)); // 重伤期额外扣血
  const HALF_AT = Math.ceil(HP_MAX / 2); // hp <= 此值即进入重伤期

  let store = load();
  function load() {
    try {
      const d = SEC.deepNull(JSON.parse(fs.readFileSync(FILE, 'utf8')));
      if (d && d.stats) return d;
    } catch (e) { /* 首次运行 */ }
    return { stats: {} };
  }
  function save() {
    try { fs.writeFileSync(FILE, JSON.stringify(store)); } catch (e) { console.error('[拼手速] 存档失败:', e.message); }
  }

  const queue = [];            // [{ socketId, user, name }]
  const matches = new Map();   // matchId -> { id, players:{side:{socketId,user,name,hp}}, round, phase, goAt, timers }

  const matchOfSocket = (sid) => {
    for (const m of matches.values()) {
      for (const side of ['A', 'B']) if (m.players[side].socketId === sid) return { match: m, side };
    }
    return null;
  };
  const otherSide = (s) => (s === 'A' ? 'B' : 'A');

  function clearTimers(m) {
    (m.timers || []).forEach(clearTimeout);
    m.timers = [];
  }

  function statePayload(m) {
    return {
      phase: m.phase, round: m.round,
      hp: { A: m.players.A.hp, B: m.players.B.hp }, max: HP_MAX, halfAt: HALF_AT,
      names: { A: m.players.A.name, B: m.players.B.name },
    };
  }
  function toPlayers(m, event, payload) {
    for (const side of ['A', 'B']) {
      const s = io.sockets.sockets.get(m.players[side].socketId);
      if (s) s.emit(event, Object.assign({ matchId: m.id, you: side }, payload || {}));
    }
  }

  function bumpStat(user, isWin) {
    const s = store.stats[user] || (store.stats[user] = { w: 0, l: 0 });
    if (isWin) s.w++; else s.l++;
    save();
  }

  function endMatch(m, winnerSide, reason) {
    clearTimers(m);
    m.phase = 'over';
    const w = m.players[winnerSide], l = m.players[otherSide(winnerSide)];
    if (w && w.user) bumpStat(w.user, true);
    if (l && l.user) bumpStat(l.user, false);
    console.log('[拼手速] ' + (w ? w.name : '?') + ' 胜 ' + (l ? l.name : '?') + '（' + reason + '）');
    toPlayers(m, 'sd_over', {
      winner: winnerSide, winnerName: w ? w.name : null, loserName: l ? l.name : null,
      reason, hp: statePayload(m).hp, streak: w && w.user ? (store.stats[w.user] || {}).w : 0,
    });
    // 结束后保留 60s 供再来一局，之后回收
    const t = setTimeout(() => matches.delete(m.id), 60000);
    m.timers = [t];
  }

  // 结算一个回合: 胜方 side, 败方掉血(重伤期多扣)
  function resolveRound(m, winSide, why) {
    const loseSide = otherSide(winSide);
    const loser = m.players[loseSide];
    const before = loser.hp;
    const dmg = 1 + (loser.hp <= HALF_AT ? EXTRA_ON_HALF : 0);
    loser.hp = Math.max(0, loser.hp - dmg);
    clearTimers(m);
    toPlayers(m, 'sd_round', {
      round: m.round, winSide, loseSide, dmg,
      hpBefore: before, hpAfter: loser.hp,
      hp: statePayload(m).hp,          // 完整双方血量, 前端血条据此刷新
      max: HP_MAX, halfAt: HALF_AT,
      heavy: before <= HALF_AT, reason: why,
      react: m.react && m.react[winSide] != null ? m.react[winSide] : null,
    });
    if (loser.hp <= 0) { endMatch(m, winSide, why === 'false_start' ? '对方抢跑，血量清零' : 'ko'); return; }
    startRound(m);
  }

  function startRound(m) {
    clearTimers(m);
    m.round += 1;
    m.phase = 'waiting';
    m.settled = false;
    m.react = {};
    m.tapped = {};
    const delay = DELAY_MIN + Math.floor(Math.random() * (DELAY_MAX - DELAY_MIN));
    m.goAt = Date.now() + delay;   // 只存服务端，绝不下发 → 客户端无法提前抢按
    m.timers.push(setTimeout(() => {
      if (m.phase !== 'waiting') return;
      m.phase = 'live';
      toPlayers(m, 'sd_go', { round: m.round, window: WINDOW });
      m.timers.push(setTimeout(() => {           // 没人按 → 空回合，不算血
        if (m.phase === 'live' && !m.settled) {
          m.settled = true;
          clearTimers(m);
          toPlayers(m, 'sd_round_skip', { round: m.round, msg: '这一回合两人都没按，重新来' });
          startRound(m);
        }
      }, WINDOW));
    }, delay));
    toPlayers(m, 'sd_state', statePayload(m));
  }

  function makeMatch(a, b) {
    const id = 'sd-' + crypto.randomBytes(5).toString('hex');
    const m = {
      id,
      players: {
        A: { socketId: a.socketId, user: a.user, name: a.name, hp: HP_MAX },
        B: { socketId: b.socketId, user: b.user, name: b.name, hp: HP_MAX },
      },
      round: 0, phase: 'waiting', timers: [], goAt: 0, react: {}, tapped: {}, settled: false,
    };
    matches.set(id, m);
    toPlayers(m, 'sd_matched', { opponent: { A: b.name, B: a.name }, max: HP_MAX, halfAt: HALF_AT });
    console.log('[拼手速] 配对 ' + a.name + ' vs ' + b.name);
    const t = setTimeout(() => { if (m.phase === 'waiting' && m.round === 0) startRound(m); }, 300);
    m.timers.push(t);
    return m;
  }

  io.on('connection', (socket) => {
    const name = socket.data.name;
    if (!name) return;
    const user = ctx.state && ctx.state.users ? ctx.state.users[name] : { id: name };

    function leaveQueue() {
      const i = queue.findIndex(q => q.socketId === socket.id);
      if (i !== -1) queue.splice(i, 1);
    }

    socket.on('sd_join', () => {
      const cur = matchOfSocket(socket.id);
      if (cur && cur.match.phase === 'over') matches.delete(cur.match.id); // 已终局的先释放, 便于再来一局
      else if (cur) { socket.emit('sd_error', '你已经在对战中了'); return; }
      if (queue.some(q => q.socketId === socket.id)) return;
      if (queue.some(q => q.user === user.id)) { socket.emit('sd_error', '你已经在排队了（不能开两个窗口自己配对自己）'); return; }
      // 找一个"另一个人"的排队者
      const idx = queue.findIndex(q => q.user !== user.id);
      if (idx === -1) {
        queue.push({ socketId: socket.id, user: user.id, name });
        socket.emit('sd_queued', { waiting: true, max: HP_MAX });
        return;
      }
      const foe = queue.splice(idx, 1)[0];
      makeMatch({ socketId: foe.socketId, user: foe.user, name: foe.name }, { socketId: socket.id, user: user.id, name });
    });

    socket.on('sd_leave', () => {
      leaveQueue();
      const hit = matchOfSocket(socket.id);
      if (hit && hit.match.phase !== 'over') endMatch(hit.match, otherSide(hit.side), 'forfeit');
      socket.emit('sd_left', { ok: true });
    });

    socket.on('sd_tap', (data) => {
      const hit = matchOfSocket(socket.id);
      if (!hit) return;
      const m = hit.match;
      if (m.phase === 'over' || m.round === 0) return;
      const round = Number(data && data.round);
      if (round !== m.round) return;                            // 跨局/过期包直接丢
      if (m.tapped[hit.side]) return;                           // 同一回合重复按只算第一次
      // 变红阶段抢按 = 本回合直接判负(用服务端时钟, 客户端拿不到 goAt)
      if (m.phase === 'waiting') {
        m.tapped[hit.side] = true;
        m.settled = true;
        resolveRound(m, otherSide(hit.side), 'false_start');
        return;
      }
      if (m.settled) return;
      const now = Date.now();
      m.tapped[hit.side] = now;
      if (now < m.goAt) {                                       // 服务端同钟判定抢跑
        m.settled = true;
        resolveRound(m, otherSide(hit.side), 'false_start');
        return;
      }
      m.react = m.react || {};
      m.react[hit.side] = now - m.goAt;
      m.settled = true;
      resolveRound(m, hit.side, 'fast_hand');
    });

    // 再来一局: 双方都点才算重开
    socket.on('sd_rematch', () => {
      const hit = matchOfSocket(socket.id);
      if (!hit || hit.match.phase !== 'over') return;
      const m = hit.match;
      m.rematch = m.rematch || {};
      m.rematch[hit.side] = true;
      const foe = io.sockets.sockets.get(m.players[otherSide(hit.side)].socketId);
      if (foe) foe.emit('sd_rematch_want', { side: hit.side });
      if (m.rematch.A && m.rematch.B) {
        for (const s of ['A', 'B']) { m.players[s].hp = HP_MAX; }
        m.rematch = {}; m.settled = false; m.round = 0;
        toPlayers(m, 'sd_restart', { max: HP_MAX });
        startRound(m);
      }
    });

    socket.on('sd_stats', (cb) => {
      if (typeof cb !== 'function') return;
      const rows = Object.entries(store.stats).map(([u, s]) => {
        const un = ctx.state && ctx.state.users && ctx.state.users[u] ? (ctx.state.users[u].displayName || u) : u;
        return { name: un, w: s.w, l: s.l };
      }).sort((a, b) => b.w - a.w).slice(0, 10);
      cb({ ok: true, rows, queueing: queue.length });
    });

    socket.on('disconnect', () => {
      leaveQueue();
      const hit = matchOfSocket(socket.id);
      if (hit && hit.match.phase !== 'over') endMatch(hit.match, otherSide(hit.side), 'quit');
    });
  });

  // 未接入橘子支付。若将来加"入场费/赢家拿走"，必须同时启用：
  //   const MIN_REACT = Number(process.env.SD_MIN_REACT || 120);  // now - goAt < MIN_REACT 判为脚本
  // 否则本地/脚本可在几毫秒内抢按，人类没有胜算。
  console.log('[拼手速] 服务端权威对战已挂载（血量 ' + HP_MAX + '，过半后每回合多扣 ' + EXTRA_ON_HALF + '）');
  return { HP_MAX, HALF_AT, matches, queue };
};
