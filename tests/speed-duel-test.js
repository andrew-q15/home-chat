// 拼手速对战冒烟测试（服务端权威判定 + 重伤加倍 + 反作弊）
const http = require('http');
const crypto = require('crypto');
const URL = 'http://localhost:' + (process.env.SMOKE_PORT || '3000');
const { io } = require('socket.io-client');

function post(path, body, token) {
  return new Promise((res) => {
    const data = JSON.stringify(body || {});
    const r = http.request(URL + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: token } : {}) },
    }, (resp) => { let b = ''; resp.on('data', d => b += d); resp.on('end', () => { try { res(JSON.parse(b)); } catch (e) { res({}); } }); });
    r.on('error', () => res({}));
    r.write(data); r.end();
  });
}
const rnd = () => crypto.randomBytes(4).toString('hex');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const other = (s) => (s === 'A' ? 'B' : 'A');

// 建立客户端 + 常驻事件收集器(避免 once 抢拍漏收)
function client(token) {
  const s = io(URL, { auth: { token }, transports: ['websocket'] });
  const c = {
    s, ready: new Promise((res, rej) => { s.on('connect', res); s.on('connect_error', rej); }),
    go: [], state: [], round: [], over: [], queued: null, matched: null, errors: [],
  };
  s.on('sd_go', d => c.go.push(d));
  s.on('sd_state', d => c.state.push(d));
  s.on('sd_round', d => c.round.push(d));
  s.on('sd_over', d => c.over.push(d));
  s.on('sd_queued', d => { c.queued = d; });
  s.on('sd_matched', d => { c.matched = d; });
  s.on('sd_error', m => c.errors.push(m));
  // 轮询等待条件满足
  c.until = async (fn, ms = 9000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(40); }
    return null;
  };
  return c;
}

(async () => {
  let pass = 0, fail = 0;
  const t = (name, ok, extra) => { ok ? pass++ : fail++; console.log((ok ? '✔' : '✘') + ' ' + name + (ok ? '' : ' | ' + JSON.stringify(extra === undefined ? '' : extra).slice(0, 150))); };
  const PW = 'testpass123';
  const reg = async () => (await post('/api/register', { username: 'sd' + rnd().slice(0, 6), password: PW })).token;

  // ================= 第一局: A 全程先按, 验证掉血节奏 =================
  const ta = await reg(), tb = await reg();
  const A = client(ta), B = client(tb);
  await Promise.all([A.ready, B.ready]);

  A.s.emit('sd_join');
  t('先到者进入排队', !!(await A.until(() => A.queued)));
  B.s.emit('sd_join');
  const ma = await A.until(() => A.matched);
  const mb = await B.until(() => B.matched);
  t('两人配对成功且阵营互补', !!ma && !!mb && ma.you !== mb.you, { ma: ma && ma.you, mb: mb && mb.you });
  const HP = ma.max, HALF = ma.halfAt, YOU = ma.you, FOE = other(YOU);
  t('血量上限/过半阈值 = 10 / 5', HP === 10 && HALF === 5, { HP, HALF });

  // 伤害规则(服务端): dmg = 1 + (该回合扣血前败方 hp <= 5 ? 1 : 0)
  // 即 10→9→8→7→6→5 均为 -1, 从 before=5 起变 -2
  let roundCount = 0, heavySeen = null, normalRounds = 0;
  const seenRound = () => A.round.length > roundCount ? A.round[roundCount++] : null;
  while (!heavySeen && roundCount < 14) {
    const g = await A.until(() => A.go.length ? A.go.shift() : null, 9000);
    if (!g) { t('等待 sd_go 超时', false); break; }
    // 先按的一方应恰好是本回合第一个提交者 → A 全胜; 夹带伪造字段应被忽略
    A.s.emit('sd_tap', { round: g.round, hp: 0, damage: 999, winner: YOU });
    const r = await A.until(seenRound, 4000);
    if (!r) { t('回合 ' + g.round + ' 无结算', false); break; }
    if (r.dmg === 2) heavySeen = r; else normalRounds++;
    if (r.hp[FOE] <= 0) break;
  }
  t('前半段每回合稳扣 1 血(共 ' + normalRounds + ' 回合)', normalRounds === 5, normalRounds);
  const first = A.round[0];
  t('首回合 A 先按即赢, 对手只掉 1 血(伪造 hp/damage 字段无效)',
    !!first && first.winSide === YOU && first.dmg === 1 && first.hpAfter === HP - 1 && first.hp[FOE] === HP - 1,
    first && { win: first.winSide, dmg: first.dmg, hp: first.hp });
  t('★血量过半后每回合多扣 1（dmg=2, heavy=true）',
    !!heavySeen && heavySeen.dmg === 2 && heavySeen.heavy === true,
    heavySeen && { dmg: heavySeen.dmg, heavy: heavySeen.heavy, hpBefore: heavySeen.hpBefore, hpAfter: heavySeen.hpAfter });

  // 打到 0 → 终局
  let lastOver = null;
  const seenOver = () => A.over.length ? A.over.shift() : null;
  while (!lastOver) {
    const g = await A.until(() => A.go.length ? A.go.shift() : null, 9000);
    if (!g) break;
    A.s.emit('sd_tap', { round: g.round });
    await sleep(120);
    lastOver = seenOver();
  }
  t('★对手血扣到 0 触发终局, 胜者为先按够多的 A', !!lastOver && lastOver.winner === YOU, lastOver && { winner: lastOver.winner, reason: lastOver.reason });
  t('终局带胜者昵称与累计胜场', !!lastOver && !!lastOver.winnerName && lastOver.streak >= 1, lastOver && { name: lastOver.winnerName, streak: lastOver.streak });
  t('败方收到同一终局播报', !!(await B.until(() => B.over.length ? B.over.shift() : null, 2000)));

  // ★ 反作弊: 终局后继续按不会再改血/不再发回合
  const overCnt = A.over.length, roundCnt = A.round.length;
  A.s.emit('sd_tap', { round: 999 });
  A.s.emit('sd_tap', { round: lastOver ? 1 : 1 });
  await sleep(300);
  t('终局后所有 tap 被丢弃(无幽灵回合)', A.go.length === 0 && A.round.length === roundCnt && A.over.length === overCnt, { go: A.go.length, round: A.round.length });

  // 战绩榜
  const stats = await new Promise((res) => { A.s.emit('sd_stats', res); setTimeout(() => res(null), 2000); });
  t('战绩榜已记录胜场', !!stats && stats.ok === true && stats.rows.some(r => r.w >= 1), stats && stats.rows && stats.rows.slice(0, 3));

  // 再来一局需双方确认
  let wantB = null, restartA = null, restartB = null;
  B.s.on('sd_rematch_want', d => { wantB = d; });
  A.s.on('sd_restart', d => { restartA = d; });
  B.s.on('sd_restart', d => { restartB = d; });
  A.s.emit('sd_rematch');
  t('单方请求重开会通知对方但不生效', !!(await B.until(() => wantB, 2500)) && !restartA, { wantB: !!wantB, restartA: !!restartA });
  B.s.emit('sd_rematch');
  t('★双方都确认后才重开, 血量复原', !!(await A.until(() => restartA, 2500)) && !!restartB && restartA.max === HP, { restartA: !!restartA, max: restartA && restartA.max });
  await sleep(400); A.go.length = 0; A.round.length = 0; A.over.length = 0;

  // ================= 第二局: 抢跑判负(红灯期按) =================
  const te = await reg(), tf = await reg();
  const E = client(te), F = client(tf);
  await Promise.all([E.ready, F.ready]);
  E.s.emit('sd_join'); F.s.emit('sd_join');
  const me2 = await E.until(() => E.matched);
  t('第二组配对成功', !!me2 && !!me2.you);
  // 等 sd_state 出现 phase=waiting 且 round=1（红灯期），此时按 = 抢跑
  const waitState = await E.until(() => E.state.find(s => s.phase === 'waiting' && s.round >= 1) || null, 9000);
  t('回合进入"别按"红灯阶段', !!waitState, waitState && waitState.phase);
  const eRounds = E.round.length;
  F.s.emit('sd_tap', { round: waitState ? waitState.round : 1 });   // F 抢跑
  const rF = await E.until(() => E.round.length > eRounds ? E.round[eRounds] : null, 4000);
  t('★红灯期抢按判负(对手白赚, reason=false_start)', !!rF && rF.reason === 'false_start' && rF.winSide !== (rF.loseSide) && rF.winSide !== (me2 ? other(me2.you) : null),
    rF && { reason: rF.reason, win: rF.winSide, lose: rF.loseSide });
  t('抢跑同样只扣 1 血(未满半血)', !!rF && rF.dmg === 1, rF && { dmg: rF.dmg, hp: rF.hp });

  // ★ 反作弊: 同一回合重复提交只算第一次
  const g2 = await E.until(() => E.go.length ? E.go.shift() : null, 9000);
  if (g2) {
    const before = E.round.length;
    E.s.emit('sd_tap', { round: g2.round });
    E.s.emit('sd_tap', { round: g2.round });
    E.s.emit('sd_tap', { round: g2.round });
    await sleep(400);
    const rs = E.round.slice(before);
    t('同回合连点三次只结算一回合', rs.length === 1, { n: rs.length });
  } else t('等待第二回合 sd_go', false);

  // 掉线判对方赢
  const ovl = await new Promise((res) => {
    const h = (d) => { F.s.off('sd_over', h); res(d); };
    F.s.on('sd_over', h); setTimeout(() => res(null), 3000);
    E.s.close();
  });
  t('★对手掉线判本方赢', !!ovl && (ovl.reason === 'quit' || ovl.reason === 'forfeit') && ovl.winner === (me2 ? other(me2.you) : null), ovl && { reason: ovl.reason, winner: ovl.winner });
  F.s.close();

  // ================= 排队侧反作弊 =================
  const td = await reg();
  const D1 = client(td), D2 = client(td);
  await Promise.all([D1.ready, D2.ready]);
  D1.s.emit('sd_join');
  t('同账号第一窗口入队', !!(await D1.until(() => D1.queued)));
  D2.s.emit('sd_join');
  const dupErr = await D2.until(() => D2.errors.length ? D2.errors.shift() : null, 2500);
  t('★同账号第二窗口被拒(不能自己配对自己送连胜)', !!dupErr && String(dupErr).includes('排队'), dupErr);
  D1.s.close(); D2.s.close();

  const A2 = client(ta); await A2.ready;
  A2.s.emit('sd_join');
  const q2 = await A2.until(() => A2.queued);
  t('已淘汰玩家可重新排队', !!q2);
  A2.s.close();
  B.s.close();

  console.log(`\n===== 拼手速对战测试: ${pass}/${pass + fail} 通过 =====`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常:', e); process.exit(2); });
