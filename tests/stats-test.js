// ============ /api/stats/dashboard 数据大屏测试 ============
const PORT = process.env.SMOKE_PORT || '3000';
const URL = 'http://localhost:' + PORT;
const results = [];
function report(name, ok, extra) {
  results.push({ name, ok });
  console.log((ok ? '✅' : '❌') + ' ' + name + (extra ? '  | ' + String(extra).slice(0, 120) : ''));
}

async function main() {
  /* [2026-12-28] 本接口原先完全无鉴权（12-20 渗透报告 P1：任何人可拿到
     用户数/在线数/消息量/橘子总量）。现已改为至少登录，故测试要先拿 token。
     注意 dashboard.html 本来就带 Authorization 头，真实客户端不受影响。 */
  const rnd = Math.random().toString(16).slice(2, 8);
  const rr = await fetch(URL + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'st' + rnd, password: 'St' + rnd + 'x1A' }),
  });
  const rd = await rr.json();
  report('测试账号注册成功', !!rd.token, rd.msg);
  const TK = rd.token || '';

  const anon = await fetch(URL + '/api/stats/dashboard');
  report('未登录访问被拒（P1 信息泄露已修）', anon.status === 401 || anon.status === 403, 'HTTP ' + anon.status);

  let r = await fetch(URL + '/api/stats/dashboard', { headers: { Authorization: TK } });
  report('登录后 GET /api/stats/dashboard 返回 200', r.status === 200, 'HTTP ' + r.status);
  let d = await r.json();
  report('ok=true', d.ok === true);

  for (const k of ['users','oranges','messages','intel','stocks','koi','quiz','lottery']) {
    report('顶层含 ' + k, d[k] !== undefined);
  }
  report('兼容 stats', d.stats && d.stats.users !== undefined);
  report('兼容 focus', d.focus && d.focus.koi !== undefined);
  report('users.total 是数字', typeof d.users.total === 'number');
  report('users.online 是数字', typeof d.users.online === 'number');
  report('oranges.total 是数字', typeof d.oranges.total === 'number');
  report('messages.total 是数字', typeof d.messages.total === 'number');
  report('messages.last24Buckets 长度 24', Array.isArray(d.messages.last24Buckets) && d.messages.last24Buckets.length === 24);
  report('intel.cn 是数字', typeof d.intel.cn === 'number');
  report('intel.en 是数字', typeof d.intel.en === 'number');
  report('stocks 是数组', Array.isArray(d.stocks));
  if (Array.isArray(d.stocks) && d.stocks.length > 0) {
    const s = d.stocks[0];
    const okTrend = s.code && s.name && typeof s.price === 'number' && ['up','down','stable'].indexOf(s.trend) !== -1;
    report('股票含 code/name/price/trend', okTrend);
  }

  const pass = results.filter(r => r.ok).length;
  console.log('');
  console.log('===== stats 测试: ' + pass + '/' + results.length + ' 通过 =====');
  process.exit(pass === results.length ? 0 : 1);
}
main().catch(e => { console.error('测试崩溃:', e.message); process.exit(1); });
