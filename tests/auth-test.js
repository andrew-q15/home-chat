const http = require('http');
const crypto = require('crypto');
const B = 'http://localhost:' + (process.env.SMOKE_PORT || '3000');
const U = 'at' + crypto.randomBytes(4).toString('hex');
const P = 'testpass123';
let cookie = '';
function req(path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((res, rej) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(B + path, { method, headers: { 'Content-Type': 'application/json', ...headers } }, (resp) => {
      let buf = '';
      resp.on('data', (d) => (buf += d));
      resp.on('end', () => res({ status: resp.statusCode, headers: resp.headers, body: buf }));
    });
    r.on('error', rej);
    if (data) r.write(data);
    r.end();
  });
}
(async () => {
  let pass = 0, fail = 0;
  const t = (name, ok) => { ok ? pass++ : fail++; console.log((ok ? '✔' : '✘') + ' ' + name); };

  // 1 注册 + cookie 签发
  let r = await req('/api/register', { method: 'POST', body: { username: U, password: P } });
  const j = JSON.parse(r.body);
  t('注册成功', j.ok === true);
  const token = j.token;
  const sc = r.headers['set-cookie'] || [];
  t('Set-Cookie 含 oc_token HttpOnly SameSite', sc.some(c => /oc_token=/.test(c) && /HttpOnly/i.test(c) && /SameSite=Strict/i.test(c)));
  cookie = sc.map(c => c.split(';')[0]).join('; ');

  // 2 Authorization 头(旧链路)验证
  r = await req('/api/verify', { method: 'POST', headers: { Authorization: token }, body: {} });
  t('verify 走 Authorization 头', JSON.parse(r.body).ok === true);

  // 3 纯 cookie 兜底验证(不带任何 header/body token)
  r = await req('/api/verify', { method: 'POST', headers: { Cookie: cookie }, body: {} });
  t('verify 走 cookie 兜底', JSON.parse(r.body).ok === true);

  // 4 页面守卫 cookie: dashboard 非超管应 403, 超管 token 才可
  r = await req('/dashboard.html', { headers: { Cookie: cookie } });
  t('非超管 cookie 访问 dashboard 仍被拦(403)', r.status === 403);

  // 5 限速: 不存在的用户连错 6 次,第 6 次应 429
  let last;
  for (let i = 0; i < 6; i++) {
    last = await req('/api/login', { method: 'POST', body: { username: 'nobody_' + U, password: P } });
  }
  t('登录失败5次后第6次 429 锁定', last.status === 429 || /分钟后再试/.test(last.body));

  // 6 logout 吊销
  r = await req('/api/logout', { method: 'POST', headers: { Authorization: token, Cookie: cookie } });
  t('logout ok', JSON.parse(r.body).ok === true);
  r = await req('/api/verify', { method: 'POST', headers: { Authorization: token }, body: {} });
  t('token 已失效', JSON.parse(r.body).ok === false);
  r = await req('/api/verify', { method: 'POST', headers: { Cookie: cookie }, body: {} });
  t('cookie 同 token 一并失效', JSON.parse(r.body).ok === false);

  console.log(fail === 0 ? '✅ 鉴权加固全通 (' + pass + '/' + (pass + fail) + ')' : '❌ 有未达项 (' + pass + '/' + (pass + fail) + ')');
  process.exit(fail === 0 ? 0 : 1);
})();
