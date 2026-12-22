// 粉笔模块冒烟测试：服务端权威结算 / 防刷间隔 / 失明拦截 / REST 脱敏
// 注意：run-all 以 CHALK_STROKE_MS=40 启动冒烟实例，本测试用重试式累加，不依赖具体间隔值。
const http = require('http');
const crypto = require('crypto');
const URL = 'http://localhost:' + (process.env.SMOKE_PORT || '3000');
const { io } = require('socket.io-client');
const P = 'testpass123';
let CH = '';   // 运行时从服务端频道列表取, 不写死
const rnd = () => crypto.randomBytes(4).toString('hex');

function api(path, method, body, token) {
  return new Promise((res) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(URL + path, {
      method: method || 'GET',
      headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: token } : {}),
    }, (resp) => {
      let b = ''; resp.on('data', d => b += d);
      resp.on('end', () => { try { res({ status: resp.statusCode, json: JSON.parse(b || '{}') }); } catch (e) { res({ status: resp.statusCode, json: {} }); } });
    });
    r.on('error', () => res({ status: 0, json: {} }));
    if (data) r.write(data); r.end();
  });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function client(token) {
  const s = io(URL, { auth: { token }, transports: ['websocket'] });
  const c = { s, msgs: [], sysAll: [], blind: null, channels: null };
  s.on('channels', (l) => { c.channels = l; });
  s.on('message', m => c.msgs.push(m));
  s.on('system_all', m => c.sysAll.push(m));
  s.on('chalk_blind', d => { c.blind = d; c.blindEvents++; });
  c.ready = new Promise((res, rej) => { s.on('connect', res); s.on('connect_error', rej); });
  c.until = async (fn, ms = 8000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { const v = fn(); if (v) return v; await sleep(40); } return null; };
  return c;
}

// 可靠地刮够 need 克（重试直到达标或超时）
async function strokeUntil(tokenTk, need, limit) {
  const cap = limit || 600;
  for (let i = 0; i < cap; i++) {
    const st = await api('/api/chalk', 'GET', null, tokenTk);
    if (st.json.ok && st.json.grams >= need) return st.json.grams;
    await api('/api/chalk/stroke', 'POST', {}, tokenTk);
    await sleep(55);
  }
  return (await api('/api/chalk', 'GET', null, tokenTk)).json.grams;
}

(async () => {
  let pass = 0, fail = 0;
  const t = (n, ok, x) => { ok ? pass++ : fail++; console.log((ok ? '✔' : '✘') + ' ' + n + (ok ? '' : ' | ' + JSON.stringify(x === undefined ? '' : x).slice(0, 150))); };

  const uPour = 'ck' + rnd().slice(0, 6);
  const uVie = 'ck' + rnd().slice(0, 6);
  const tA = (await api('/api/register', 'POST', { username: uPour, password: P })).json.token;
  const tB = (await api('/api/register', 'POST', { username: uVie, password: P })).json.token;
  t('两个测试账号注册成功', !!tA && !!tB);
  const A = client(tA), V = client(tB);
  await Promise.all([A.ready, V.ready]);
  // 动态选一个非私聊频道(不同部署的种子频道名不一样)
  const lst = await A.until(() => { const l = A.channels || []; return l.length ? l : null; }, 3000) || [];
  CH = lst.find((c) => !String(c).startsWith('DM:')) || '';
  if (!CH) { CH = 'chalktest' + rnd().slice(0, 4); A.s.emit('create_channel', { name: CH }); await sleep(400); }
  console.log('   使用频道: ' + CH);
  A.s.emit('join', { channel: CH }); V.s.emit('join', { channel: CH });
  await sleep(500);

  // ===== 1. 刮粉笔：0.1g / 下 =====
  const s0 = await api('/api/chalk', 'GET', null, tA);
  t('初始粉笔为 0g', s0.json.ok === true && s0.json.grams === 0, s0.json);
  let g1 = 0, c1 = 0;
  for (let i = 0; i < 40 && c1 < 10; i++) {
    const r = await api('/api/chalk/stroke', 'POST', {}, tA);
    if (r.json.ok) { c1++; g1 = r.json.grams; }
    await sleep(60);
  }
  t('刮 10 下 = 1.0g（服务端按 0.1g 累加）', c1 === 10 && Math.abs(g1 - 1) < 1e-6, { c1, g1 });

  // ===== 2. 防刷：连点被间隔挡 =====
  let burstOk = 0;
  for (let i = 0; i < 25; i++) { const r = await api('/api/chalk/stroke', 'POST', {}, tA); if (r.json.ok) burstOk++; }
  t('★25 次无间隔连点被限流（成功数远小于 25）', burstOk < 25 * 0.7, { burstOk });

  // socket 通道也能刮(先越过上面的冷却窗口)
  await sleep(120);
  const sk = await new Promise((res) => { A.s.emit('chalk_stroke', res); setTimeout(() => res(null), 3000); });
  t('socket 刮粉笔可用', !!sk && sk.ok === true, sk);

  // ===== 3. 兑换 10g = 10🍊 =====
  const have = await strokeUntil(tA, 10);
  t('攒到 ≥10g 备用', have >= 10, have);
  const gBefore = (await api('/api/chalk', 'GET', null, tA)).json.grams;
  const ex = await api('/api/chalk/exchange', 'POST', { grams: 10 }, tA);
  t('10g 兑换得 10🍊', ex.json.ok === true && ex.json.oranges === 10, ex.json);
  t('兑换只扣 10g，粉笔余额正确', Math.abs(ex.json.leftGrams - Math.round((gBefore - 10) * 10) / 10) < 1e-6, { gBefore, left: ex.json.leftGrams });
  const vf = await api('/api/verify', 'POST', { token: tA });
  t('橘子进「非绑定」轨（可交易）', vf.json.oranges === 10 && vf.json.tradeable === 10 && vf.json.bound === 0, { o: vf.json.oranges, tr: vf.json.tradeable, bd: vf.json.bound });
  // 零头不换（可选留粉笔）
  await strokeUntil(tA, 10);
  const exAll = await api('/api/chalk/exchange', 'POST', {}, tA);
  t('不指定克数=全部兑换（也允许只留着）', exAll.json.ok === true && exAll.json.leftGrams < 1, exAll.json);

  // ===== 4. 泼粉笔目标与扣费 =====
  const tgs = await api('/api/chalk/targets', 'GET', null, tA);
  const names = (tgs.json.targets || []).map((x) => x.name);
  t('目标列表含在线同学、不含自己', names.indexOf(uVie) !== -1 && names.indexOf(uPour) === -1, names);
  t('不能泼自己', (await api('/api/chalk/pour', 'POST', { target: uPour, grams: 3 }, tA)).json.ok === false);
  t('不能泼不存在的人', (await api('/api/chalk/pour', 'POST', { target: '不存在的人', grams: 3 }, tA)).json.ok === false);
  t('未登录不能泼', (await api('/api/chalk/pour', 'POST', { target: uVie, grams: 3 })).status === 401);
  t('未登录看不到状态', (await api('/api/chalk', 'GET')).status === 401);
  t('不足 1g 不能泼', (await api('/api/chalk/pour', 'POST', { target: uVie, grams: 0 }, tA)).json.ok === false);

  await strokeUntil(tA, 10);
  const gP0 = (await api('/api/chalk', 'GET', null, tA)).json.grams;
  const p1 = await api('/api/chalk/pour', 'POST', { target: uVie, grams: 10 }, tA);
  t('★1g 泼 1 秒：10g → 10 秒（单次封顶 10s）', p1.json.ok === true && p1.json.seconds === 10, p1.json);
  t('泼完粉笔按秒扣 10g', Math.abs((await api('/api/chalk', 'GET', null, tA)).json.grams - Math.round((gP0 - 10) * 10) / 10) < 1e-6, { gP0, left: p1.json.leftGrams });
  const bl = await V.until(() => V.blind);
  t('★被泼者收到失明公告（含时长与来源）', !!bl && bl.seconds === 10 && bl.by === uPour, bl);
  const p2 = await api('/api/chalk/pour', 'POST', { target: uVie, grams: 2 }, tA);
  t('同一目标有冷却，不能连泼', p2.json.ok === false, p2.json);

  // ===== 5. 失明期间：真的看不到消息 =====
  await sleep(500);
  A.msgs.length = 0; V.msgs.length = 0;
  A.s.emit('message', '粉笔灰遮蔽期专用消息xyz');
  await sleep(800);
  const vGot = V.msgs.filter((m) => String(m.text || '').indexOf('专用消息xyz') !== -1).length;
  const aGot = A.msgs.filter((m) => String(m.text || '').indexOf('专用消息xyz') !== -1).length;
  t('★失明者收不到新消息广播', vGot === 0, { vGot, sample: V.msgs.map((m) => m.text).slice(0, 3) });
  t('旁观者正常收到（没被误伤）', aGot >= 1, { aGot });

  const hv = await api('/api/history?channel=' + encodeURIComponent(CH) + '&limit=40', 'GET', null, tB);
  const leak = (hv.json.messages || []).some((m) => String(m.text || '').indexOf('专用消息xyz') !== -1);
  const masked = (hv.json.messages || []).some((m) => String(m.text || '').indexOf('粉笔灰') !== -1);
  t('★失明者刷新页面也看不到内容（history 脱敏）',
    hv.json.ok === true && hv.json.chalkBlind === true && leak === false && (hv.json.messages || []).length > 0 && masked,
    { flag: hv.json.chalkBlind, leak, masked, n: (hv.json.messages || []).length });
  const hs = await api('/api/search?q=' + encodeURIComponent('专用消息xyz') + '&channel=' + encodeURIComponent(CH), 'GET', null, tB);
  const sLeak = (hs.json.messages || []).some((m) => String(m.text || '').indexOf('专用消息xyz') !== -1);
  t('★失明者搜索也拿不到原文', sLeak === false, { n: (hs.json.messages || []).length, sLeak });
  const ha = await api('/api/history?channel=' + encodeURIComponent(CH) + '&limit=40', 'GET', null, tA);
  t('未失明者 history/search 完全正常', (ha.json.messages || []).some((m) => String(m.text || '').indexOf('专用消息xyz') !== -1), { n: (ha.json.messages || []).length });

  // ===== 6. 到点自动恢复 =====
  await sleep(10500);
  const vBlind = await api('/api/chalk', 'GET', null, tB);
  t('★到点后失明自动解除', vBlind.json.ok === true && vBlind.json.blindSeconds === 0, vBlind.json);
  A.msgs.length = 0; V.msgs.length = 0;
  A.s.emit('message', '恢复视力后的消息abc');
  await sleep(700);
  t('★恢复后正常收到消息', V.msgs.some((m) => String(m.text || '').indexOf('消息abc') !== -1), V.msgs.map((m) => m.text).slice(0, 3));

  console.log(`\n===== 粉笔测试: ${pass}/${pass + fail} 通过 =====`);
  A.s.close(); V.s.close();
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常:', e); process.exit(2); });
