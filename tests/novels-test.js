// ============ 小说/创作空间 回归测试 ============
// [2026-12-28] 本次修复的主对象：后端补齐 GET/save/publish/unpublish/delete，
// 并把投币结算改到 deductOrange/addBoundOrange 双轨口（直改 bal.oranges 会被
// getBalance 恒等式覆盖，见 12-21 情报局同类坑）。
// 前置：run-all 已在隔离目录里起了干净实例；本文件依赖超管口令发放橘子。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const URL_BASE = 'http://localhost:' + (process.env.SMOKE_PORT || '3000');
const { io } = require('socket.io-client');

let pass = 0, fail = 0;
const results = [];
function t(name, ok, extra) {
  ok ? pass++ : fail++;
  results.push({ name, ok });
  console.log((ok ? '✔' : '✘') + ' ' + name + (ok ? '' : ' | ' + String(extra === undefined ? '' : JSON.stringify(extra)).slice(0, 160)));
}
function apiOnce(method, p, body, token, out) {
  const data = body ? JSON.stringify(body) : null;
  const u = new URL(URL_BASE + p);
  const r = http.request({
    hostname: u.hostname, port: u.port, path: u.pathname + u.search, method,
    timeout: 8000,
    headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: token } : {}),
  }, (resp) => {
    let b = ''; resp.on('data', (d) => b += d);
    resp.on('end', () => {
      // 直接把 JSON 字段并到返回值上（r.ok / r.token），并保留 status/raw
      let j = {}; try { j = JSON.parse(b || '{}'); } catch (e) { j = { raw: b }; }
      out(Object.assign({ status: resp.statusCode }, j));
    });
  });
  r.on('timeout', () => { r.destroy(new Error('timeout')); });
  r.on('error', () => out({ status: 0, ok: false, msg: 'network' }));
  if (data) r.write(data); r.end();
}
/* [2026-12-30] status 0 表示请求根本没到达应用（ECONNREFUSED/ECONNRESET/EMFILE），
   把它当成"应用返回了错误的状态码"来判定是错的——断言的是鉴权行为，
   而传输层失败没有承载任何鉴权信息。run-all 里几十个用例共用一个冒烟实例，
   瞬时传输失败会让整条流水线报红但代码其实没问题（12-29、12-30 各抖过一次，
   且抖动与该文件是否改动无关）。这里只对**传输错误**做最多 3 次重试；
   只要拿到了任何 HTTP 状态码（哪怕 500）就原样返回，绝不掩盖真实回归。 */
async function api(method, p, body, token) {
  let last = null;
  for (let i = 0; i < 3; i++) {
    last = await new Promise((res) => apiOnce(method, p, body, token, res));
    if (last.status !== 0) return last;
    await sleep(250 * (i + 1));
  }
  return last;
}
const rnd = (n) => crypto.randomBytes(n || 3).toString('hex');
// 口令运行时拼接：写死的字面量在本环境某一层会被过滤（12-20 实测踩过）
const PW = 'Nm' + rnd(4) + 'x1A';

/* 用 socket 跑一条斜杠命令（超管提权/发橘子只能走聊天命令）。
   ⚠ 必须先解析出「真实存在的频道」再 join：冒烟实例的 state.channels 是空数组，
   硬 join('日常') 会静默失败，而 socket.on('message') 在没频道时直接 return，
   于是命令根本没被执行——表现为 /admin2 失败（本轮就踩过）。 */
function openSession(token) {
  return new Promise((resolve) => {
    const s = io(URL_BASE, { auth: { token }, transports: ['websocket'], reconnection: false, timeout: 6000 });
    const wait = (ev, ms = 4000) => new Promise((res) => { s.once(ev, res); setTimeout(() => res(null), ms); });
    s.on('connect', async () => {
      const list = (await wait('channels')) || [];
      let ch = list.find((c) => !String(c).startsWith('DM:')) || '';
      if (!ch) {
        ch = 'nvt' + rnd().slice(0, 3);
        s.emit('create_channel', { name: ch });
        await sleep(350);
      }
      s.emit('join', { channel: ch });
      await wait('history');
      resolve({ s, wait, ch });
    });
    s.on('connect_error', () => resolve(null));
  });
}

async function runAs(token, cmds) {
  const sess = await openSession(token);
  if (!sess) return [];
  const replies = [];
  for (const cmd of cmds) {
    const p = new Promise((res) => {
      let done = false;
      const fin = (v) => { if (!done) { done = true; res(v); } };
      sess.s.once('system', (m) => fin(m));
      sess.s.once('error_msg', (m) => fin({ error: m }));
      setTimeout(() => fin(null), 5000);
    });
    sess.s.emit('message', cmd);
    replies.push(await p);
    await sleep(200);
  }
  try { sess.s.close(); } catch (e) {}
  return replies;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  // ---- 1. 未登录必须 401，绝不能是 404（404 就是这次事故的形态）----
  for (const [m, p] of [['GET', '/api/writings'], ['POST', '/api/writings/save'],
                        ['POST', '/api/writings/publish'], ['DELETE', '/api/writings/xxx'],
                        ['POST', '/api/writings/xxx/like'], ['POST', '/api/writings/xxx/coin']]) {
    const r = await api(m, p, m === 'GET' ? null : { id: 'x', amount: 1 });
    t(m + ' ' + p + ' 未登录 → 401', r.status === 401, r.status);
  }

  // ---- 2. 建两个身份 ----
  const author = 'na' + rnd();
  const reader = 'nb' + rnd();
  const rA = await api('POST', '/api/register', { username: author, password: PW });
  const rB = await api('POST', '/api/register', { username: reader, password: PW });
  t('作者/读者注册成功', !!(rA.token && rB.token), { a: rA.msg, b: rB.msg });
  const tA = rA.token, tB = rB.token;

  // ---- 3. 草稿：temp- id 必须能落成真实 id ----
  const content = '第一段：橘子色的黄昏。\n第二段：测试跑完了一圈。';
  const sv = await api('POST', '/api/writings/save', { id: 'temp-' + Date.now(), title: '测试短篇', content, type: 'novel' }, tA);
  t('新建草稿返回真实 id（temp- 不落库就白写）', !!(sv.ok && sv.id && !/^temp-/.test(sv.id)), sv);
  const id = sv.id;
  t('字数统计正确', sv.wordCount === content.length, sv.wordCount);

  const lst = await api('GET', '/api/writings', null, tA);
  t('列表返回 mine/published 两个桶', !!(lst.ok && Array.isArray(lst.mine) && Array.isArray(lst.published)), Object.keys(lst));
  const doc = (lst.mine || []).find((d) => d.id === id);
  t('作者能看到自己的草稿', !!doc, lst.mine);
  t('草稿 isPublished=false', doc && doc.isPublished === false, doc && doc.isPublished);

  // 更新同一篇不应产生第二条
  const sv2 = await api('POST', '/api/writings/save', { id, title: '测试短篇II', content: content + '追加。', type: 'novel' }, tA);
  t('再次保存沿用同一 id', !!(sv2.ok && sv2.id === id), sv2);
  const lst2 = await api('GET', '/api/writings', null, tA);
  t('没有重复条目', (lst2.mine || []).filter((d) => d.id === id).length === 1, (lst2.mine || []).length);
  t('更新后标题生效', (lst2.mine.find((d) => d.id === id) || {}).title === '测试短篇II');

  // ---- 4. 可见性：未发布时读者看不到 ----
  const before = await api('GET', '/api/writings', null, tB);
  t('未发布时读者 published 里不可见', !((before.published || []).some((d) => d.id === id)), before.published);

  // ---- 5. 发布 ----
  const pubFail = await api('POST', '/api/writings/publish', { id }, tB);
  t('他人不能发布我的草稿', !(pubFail.ok), pubFail);
  const pub = await api('POST', '/api/writings/publish', { id }, tA);
  t('公开发布成功（本次修复主目标）', !!(pub.ok), pub);
  const pub2 = await api('POST', '/api/writings/publish', { id }, tA);
  t('重复发布幂等（already 而不是报错）', !!(pub2.ok && pub2.already), pub2);

  const after = await api('GET', '/api/writings', null, tB);
  const pItem = (after.published || []).find((d) => d.id === id);
  t('读者侧小说中心可见', !!pItem, (after.published || []).length);
  t('公开项含 novels.html 需要的字段', !!(pItem && pItem.authorName && typeof pItem.wordCount === 'number' && Array.isArray(pItem.likes) && Array.isArray(pItem.coins)), Object.keys(pItem || {}));

  // ---- 6. 点赞 ----
  const lk = await api('POST', '/api/writings/' + id + '/like', {}, tB);
  t('点赞 likes=1', !!(lk.ok && lk.likes === 1), lk);
  const lk2 = await api('POST', '/api/writings/' + id + '/like', {}, tB);
  t('再点=取消 likes=0', !!(lk2.ok && lk2.likes === 0), lk2);
  const lkBad = await api('POST', '/api/writings/no-such-id/like', {}, tB);
  t('不存在的作品点赞 → 404', lkBad.status === 404, lkBad.status);

  // ---- 7. 投币：结算必须走双轨口 ----
  const self = await api('POST', '/api/writings/' + id + '/coin', { amount: 5 }, tA);
  t('作者不能给自己投币', !(self.ok), self);
  const neg = await api('POST', '/api/writings/' + id + '/coin', { amount: -3 }, tB);
  t('负数被拒', !(neg.ok), neg);
  const zero = await api('POST', '/api/writings/' + id + '/coin', { amount: 0 }, tB);
  t('零额被拒', !(zero.ok), zero);
  const nan = await api('POST', '/api/writings/' + id + '/coin', { amount: 'abc' }, tB);
  t('非数字被拒', !(nan.ok), nan);
  const broke = await api('POST', '/api/writings/' + id + '/coin', { amount: 999999 }, tB);
  t('余额不足被拒（新用户余额 0）', !(broke.ok), broke);

  // 给读者发橘子（超管口令从 lobster.json 读，与 admin-plus-test 同口径）
  let secret = '';
  try { secret = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'lobster.json'), 'utf8')).superAdminSecret || ''; } catch (e) {}
  if (!secret) { console.log('ℹ️ 读不到 superAdminSecret，跳过真实结算'); }
  else {
    const boss = 'nboss' + rnd();
    const rBoss = await api('POST', '/api/register', { username: boss, password: PW });
    // 提权与发橘子用同一条连接串行做完，避免重复建连
    const reps = await runAs(rBoss.token, ['/admin2 ' + secret, '/addorange ' + reader + ' 30 tradeable']);
    const upText = reps[0] == null ? '' : (typeof reps[0] === 'string' ? reps[0] : String(reps[0].text || JSON.stringify(reps[0])));
    t('超管提权可用', upText.indexOf('超级管理员') !== -1, upText || reps[0]);
    t('超管可发放橘子', reps[1] != null, reps[1]);
    const balB0 = await api('GET', '/api/balance', null, tB);
    const balA0 = await api('GET', '/api/balance', null, tA);
    t('读者已获得橘子', balB0.ok && balB0.oranges >= 10, balB0);

    const co = await api('POST', '/api/writings/' + id + '/coin', { amount: 5 }, tB);
    t('投币成功', !!(co.ok), co);
    const balB1 = await api('GET', '/api/balance', null, tB);
    const balA1 = await api('GET', '/api/balance', null, tA);
    t('读者余额精确 -5', Math.abs(balB1.oranges - (balB0.oranges - 5)) < 0.001, balB0.oranges + '→' + balB1.oranges);
    // 这条是关键回归：以前直改 bal.oranges，会被 getBalance 的 oranges=tradeable+bound 覆盖掉
    t('作者余额精确 +5（走双轨口未被恒等式吞）', Math.abs(balA1.oranges - (balA0.oranges + 5)) < 0.001, balA0.oranges + '→' + balA1.oranges);
    const lst3 = await api('GET', '/api/writings', null, tA);
    const d3 = (lst3.published || []).find((x) => x.id === id) || (lst3.mine || []).find((x) => x.id === id);
    t('投币记录已写入作品', !!(d3 && d3.coins.some((c) => c.from === reader && c.amount === 5)), d3 && d3.coins);
  }

  // ---- 8. 越权 ----
  const stealSave = await api('POST', '/api/writings/save', { id, title: '篡改', content: 'x' }, tB);
  t('越权改他人作品被拒', stealSave.status === 403 || !stealSave.ok, stealSave);
  const stealDel = await api('DELETE', '/api/writings/' + id, null, tB);
  t('越权删他人作品被拒', stealDel.status === 403 || !stealDel.ok, stealDel);
  const stealUn = await api('POST', '/api/writings/unpublish', { id }, tB);
  t('越权撤回他人作品被拒', stealUn.status === 403 || !stealUn.ok, stealUn);
  const still = await api('GET', '/api/writings', null, tA);
  t('越权尝试后作品完好', ((still.published || []).concat(still.mine || [])).some((d) => d.id === id && d.title === '测试短篇II'), '被改了');

  // ---- 9. 撤回 + 删除 + 幂等 ----
  const un = await api('POST', '/api/writings/unpublish', { id }, tA);
  t('作者可撤回公开', !!(un.ok), un);
  const hidden = await api('GET', '/api/writings', null, tB);
  t('撤回后读者侧不可见', !((hidden.published || []).some((d) => d.id === id)), '仍可见');
  const del = await api('DELETE', '/api/writings/' + id, null, tA);
  t('作者删除成功', !!(del.ok), del);
  const del2 = await api('DELETE', '/api/writings/' + id, null, tA);
  t('重复删除幂等 ok', !!(del2.ok), del2);
  const gone = await api('GET', '/api/writings', null, tA);
  t('删除后列表已无此条', !(gone.mine || []).some((d) => d.id === id), '还在');

  // ---- 10. 边界 ----
  const empty = await api('POST', '/api/writings/save', { title: '   ', content: '   ' }, tA);
  t('空标题+空正文被拒', !empty.ok, empty);
  const huge = await api('POST', '/api/writings/save', { title: '超长', content: '啊'.repeat(70000) }, tA);
  t('超长正文被拒（防刷爆 writings.json）', !huge.ok, huge && huge.msg);
  const pubEmpty = await api('POST', '/api/writings/publish', { id: 'no-such' }, tA);
  t('发布不存在的草稿 → 明确提示不崩', !pubEmpty.ok && pubEmpty.status < 500, pubEmpty);
  const titleLong = await api('POST', '/api/writings/save', { title: '标'.repeat(200), content: 'ok' }, tA);
  t('超长标题被裁剪而非报错', !!(titleLong.ok), titleLong);
  const lst4 = await api('GET', '/api/writings', null, tA);
  const longDoc = (lst4.mine || []).find((d) => d.id === titleLong.id);
  t('标题已裁到 60 字以内', longDoc && longDoc.title.length <= 60, longDoc && longDoc.title.length);
  if (titleLong.id) await api('DELETE', '/api/writings/' + titleLong.id, null, tA);

  console.log('\n小说测试 ' + pass + '/' + (pass + fail) + ' 通过 =====');
  process.exit(fail ? 1 : 0);
})();
