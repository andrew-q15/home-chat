// 邀请码（跨网拉新）冒烟测试 — 由 tests/run-all.js 拉起隔离实例运行
const http = require('http');
const crypto = require('crypto');
const B = 'http://localhost:' + (process.env.SMOKE_PORT || '3000');
const P = 'testpass123';
const rnd = () => crypto.randomBytes(4).toString('hex');

function req(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((res, rej) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(B + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...headers },
    }, (resp) => {
      let buf = '';
      resp.on('data', (d) => (buf += d));
      resp.on('end', () => res({ status: resp.statusCode, headers: resp.headers, body: buf }));
    });
    r.on('error', rej);
    if (data) r.write(data);
    r.end();
  });
}
const J = (r) => { try { return JSON.parse(r.body); } catch { return {}; } };
// 代理信任密钥: 若实例启用了 PROXY_SHARED_SECRET(会从同目录 .env 载入),
// 测试请求必须带上同值头才能模拟 nginx 覆写的可信 X-Real-IP。
let PROXY_SECRET = process.env.PROXY_SHARED_SECRET || '';
if (!PROXY_SECRET) {
  try {
    const m = require('fs').readFileSync('.env', 'utf8').match(/^PROXY_SHARED_SECRET=(.*)$/m);
    if (m) PROXY_SECRET = m[1].trim();
  } catch (e) { /* 无 .env 则不启用 */ }
}
// 模拟指定网络访客：可信 X-Real-IP（等同生产 nginx 强制覆写后的效果）
const asNet = (ip) => PROXY_SECRET
  ? { 'X-Real-IP': ip, 'X-Proxy-Secret': PROXY_SECRET }
  : { 'X-Real-IP': ip };

(async () => {
  let pass = 0, fail = 0;
  const t = (name, ok) => { ok ? pass++ : fail++; console.log((ok ? '✔' : '✘') + ' ' + name); };

  // 1) 注册邀请人并领取专属链接
  const inv = 'inv' + rnd();
  let r = await req('/api/register', { method: 'POST', body: { username: inv, password: P } });
  t('邀请人注册成功', J(r).ok === true);
  const invTk = J(r).token;

  r = await req('/api/invite-code', { headers: { Authorization: invTk } });
  const d0 = J(r);
  t('GET /api/invite-code 返回 ok', d0.ok === true);
  t('邀请码为 8 位 hex', /^[a-f0-9]{8}$/.test(d0.code || ''));
  t('邀请链接含 ?inv=', typeof d0.url === 'string' && d0.url.includes('?inv=' + d0.code));
  t('奖励额度=100', d0.amount === 100);
  const code = d0.code;

  // 未登录拿不到邀请码
  r = await req('/api/invite-code');
  t('未登录 /api/invite-code 401', r.status === 401);

  // 2) 同网络访客被拒（邀请人首次取码时记录的 IP=127.0.0.1）
  r = await req('/api/invite/check?code=' + code);
  t('同 IP 预检被拒 403', r.status === 403);
  r = await req('/api/register', { method: 'POST', body: { username: 'sam1' + rnd().slice(0, 4), password: P, inviteCode: code } });
  t('同 IP 经邀请注册被拒 403', r.status === 403 && J(r).ok === false);

  // 3) 跨网访客：预检通过 + 注册成功 + 邀请人 +100 非绑定
  const balBefore = J(await req('/api/verify', { method: 'POST', body: { token: invTk } }));
  r = await req('/api/invite/check?code=' + code, { headers: asNet('8.8.8.8') });
  const d2 = J(r);
  t('跨网预检 200 且带邀请人昵称', r.status === 200 && d2.ok === true && !!d2.invitedBy);

  r = await req('/api/register', { method: 'POST', headers: asNet('8.8.8.8'), body: { username: 'v' + rnd().slice(0, 6), password: P, inviteCode: code } });
  const d3 = J(r);
  t('跨网经邀请注册成功', d3.ok === true);
  t('注册响应报告奖励 100', d3.inviteReward === 100);

  const balAfter = J(await req('/api/verify', { method: 'POST', body: { token: invTk } }));
  t('邀请人非绑定(tradeable) +100', (balAfter.tradeable | 0) - (balBefore.tradeable | 0) === 100);

  // 4) 同一网络第二次注册不再重复计奖（按访客 IP 去重）
  r = await req('/api/register', { method: 'POST', headers: asNet('8.8.8.8'), body: { username: 'v' + rnd().slice(0, 6), password: P, inviteCode: code } });
  const d4 = J(r);
  t('注册仍成功但不重复计奖', d4.ok === true && d4.inviteReward === 0);

  // 5) 换网络再注册 → 再次计奖
  r = await req('/api/register', { method: 'POST', headers: asNet('9.9.9.9'), body: { username: 'v' + rnd().slice(0, 6), password: P, inviteCode: code } });
  const d5 = J(r);
  t('新网络注册再次 +100', d5.ok === true && d5.inviteReward === 100);

  // 6) 无效/伪造邀请码
  r = await req('/api/register', { method: 'POST', headers: asNet('7.7.7.7'), body: { username: 'v' + rnd().slice(0, 6), password: P, inviteCode: 'zzzzzzzz' } });
  t('伪造邀请码 404 拒绝', r.status === 404 && J(r).ok === false);
  r = await req('/api/register', { method: 'POST', body: { username: 'noinv' + rnd().slice(0, 4), password: P } });
  t('不带邀请码正常注册不受影响', J(r).ok === true);

  // 6b) 代理密钥防伪: 启用 PROXY_SHARED_SECRET 时, 不带密钥的伪造
  //     X-Real-IP 应被作废回退 socket(同网 403); 未启用则此用例跳过
  if (PROXY_SECRET) {
    r = await req('/api/register', { method: 'POST', headers: { 'X-Real-IP': '6.6.6.6' }, body: { username: 'spoof' + rnd().slice(0, 4), password: P, inviteCode: code } });
    t('无密钥伪造 X-Real-IP 被作废(同网 403)', r.status === 403);
    r = await req('/api/register', { method: 'POST', headers: { 'X-Real-IP': '6.6.6.6', 'X-Proxy-Secret': 'wrong-secret' }, body: { username: 'spoof' + rnd().slice(0, 4), password: P, inviteCode: code } });
    t('错误密钥同样不信任(403)', r.status === 403);
  } else {
    console.log('ℹ️ 未启用 PROXY_SHARED_SECRET, 跳过防伪用例');
  }

  // 7) 幂等：重复取码返回同一 code
  r = await req('/api/invite-code', { headers: { Authorization: invTk } });
  t('重复取码 code 不变', J(r).code === code);
  t('计数正确 rewarded=2', J(r).rewarded === 2);

  console.log(`\n===== 邀请码测试: ${pass}/${pass + fail} 通过 =====`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常:', e); process.exit(2); });
