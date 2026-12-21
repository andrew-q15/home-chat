// 超管改昵称 / 一键删号 冒烟测试
// 提权方式与 socket-test.js 相同: /admin2 <secret>, secret 读 cwd 的 lobster.json
// (run-all.js 在 tmp 目录运行本脚本, server 同目录生成 lobster.json, 因此可读)
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const B = 'http://localhost:' + (process.env.SMOKE_PORT || '3000');
const P = 'testpass123';
const rnd = () => crypto.randomBytes(4).toString('hex');

function req(pathName, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((res, rej) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request(B + pathName, { method, headers: { 'Content-Type': 'application/json', ...headers } }, (resp) => {
      let buf = '';
      resp.on('data', (d) => (buf += d));
      resp.on('end', () => res({ status: resp.statusCode, headers: resp.headers, body: buf }));
    });
    r.on('error', rej);
    if (data) r.write(data);
    r.end();
  });
}
const J = (r) => { try { return JSON.parse(r.body); } catch (e) { return {}; } };

(async () => {
  let pass = 0, fail = 0;
  const t = (name, ok, extra) => { ok ? pass++ : fail++; console.log((ok ? '✔' : '✘') + ' ' + name + (ok ? '' : ' | ' + (extra === undefined ? '' : String(extra).slice(0, 120)))); };

  // 准备: boss(将提权超管) + u(被管理对象), 均普通注册
  const boss = 'b' + rnd();
  const u = 'p' + rnd();
  let r = await req('/api/register', { method: 'POST', body: { username: boss, password: P } });
  const bt = J(r).token;
  r = await req('/api/register', { method: 'POST', body: { username: u, password: P } });
  const ut = J(r).token;
  t('两个测试账号注册成功', !!bt && !!ut);

  // ---- 鉴权面(提权之前) ----
  r = await req('/api/admin/rename', { method: 'POST', body: { targetName: u, displayName: 'X' } });
  t('无 token rename 401', r.status === 401);
  r = await req('/api/admin/rename', { method: 'POST', headers: { Authorization: ut }, body: { targetName: u, displayName: 'X' } });
  t('普通用户 rename 403', r.status === 403);
  r = await req('/api/admin/delete-user', { method: 'POST', headers: { Authorization: ut }, body: { targetName: boss, confirm: boss } });
  t('普通用户 delete 403', r.status === 403);
  r = await req('/api/admin/delete-user', { method: 'POST' });
  t('无 token delete 401', r.status === 401);

  // ---- 提权为超管(socket /admin2) ----
  let secret = '';
  try { secret = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'lobster.json'), 'utf8')).superAdminSecret || ''; } catch (e) {}
  if (!secret) {
    console.log('ℹ️ 读不到 lobster.json 的 superAdminSecret, 跳过功能面(鉴权面已测)');
  } else {
    const { io } = require('socket.io-client');
    const s = io(B, { auth: { token: bt }, transports: ['websocket'] });
    const wait = (ev, ms = 4000) => new Promise((res) => { s.once(ev, res); setTimeout(() => res(null), ms); });
    await new Promise((res) => s.on('connect', res));

    // 取频道列表(连接时服务端主动 emit channels); 没有非私聊频道就建一个
    const chList = (await wait('channels')) || [];
    let chName = chList.find((c) => !String(c).startsWith('DM:')) || '';
    if (!chName) {
      chName = 'admtest' + rnd().slice(0, 3);
      s.emit('create_channel', { name: chName });
      await new Promise((rr) => setTimeout(rr, 300));
    }
    s.emit('join', { channel: chName });
    await wait('history');

    s.emit('message', '/admin2 ' + secret);
    const sys = await wait('system');
    // 注意: 服务端 socket.emit('system', '你已成为超级管理员') 传的是纯字符串
    const sysText = sys == null ? '' : (typeof sys === 'string' ? sys : String(sys.text || ''));
    t('提权为超管', sysText.indexOf('超级管理员') !== -1, JSON.stringify(sys).slice(0, 60));

    // ---- 功能面: 改昵称 ----
    const nick = '新名' + rnd().slice(0, 3);
    r = await req('/api/admin/rename', { method: 'POST', headers: { Authorization: bt }, body: { targetName: u, displayName: nick } });
    const d1 = J(r);
    t('超管改昵称 200 且回显新名', d1.ok === true && d1.displayName === nick, r.body);
    // 广播验证: boss 之外再挂一个客户端, 应收到 user_updated
    const s2 = io(B, { auth: { token: ut }, transports: ['websocket'] });
    await new Promise((res) => s2.on('connect', res));
    const upP = wait('user_updated', 3000);
    r = await req('/api/admin/rename', { method: 'POST', headers: { Authorization: bt }, body: { targetName: u, displayName: nick + '2' } });
    const up = await upP;
    t('改昵称触发 user_updated 广播', !!up && up.displayName === nick + '2' && up.name === u, up && JSON.stringify(up));
    s2.close();
    r = await req('/api/admin/rename', { method: 'POST', headers: { Authorization: bt }, body: { targetName: u, displayName: 'x'.repeat(21) } });
    t('超长昵称 400', r.status === 400);
    r = await req('/api/admin/rename', { method: 'POST', headers: { Authorization: bt }, body: { targetName: '查无此人', displayName: 'ok' } });
    t('目标不存在 404', r.status === 404);

    // ---- 功能面: 造私聊频道 → 删号 ----
    // boss 与 u 开 DM 频道, 记条数
    const dmP = wait('dm_opened', 3000);
    s.emit('open_dm', { target: u });
    const dm = await dmP;
    t('私聊频道可创建', !!dm && String(dm.channel || '').startsWith('DM:'), dm && JSON.stringify(dm));

    r = await req('/api/admin/delete-user', { method: 'POST', headers: { Authorization: bt }, body: { targetName: u, confirm: 'wrong' } });
    t('确认文本不一致 400', r.status === 400);
    r = await req('/api/admin/delete-user', { method: 'POST', headers: { Authorization: bt }, body: { targetName: boss, confirm: boss } });
    t('不能删自己', J(r).ok === false, r.body);
    r = await req('/api/admin/delete-user', { method: 'POST', headers: { Authorization: bt }, body: { targetName: u, confirm: u } });
    const dd = J(r);
    t('删号成功且清 DM 频道≥1', dd.ok === true && dd.removedChannels >= 1, r.body);

    r = await req('/api/verify', { method: 'POST', body: { token: ut } });
    t('被删用户登录态失效', J(r).ok === false);
    r = await req('/api/login', { method: 'POST', body: { username: u, password: P } });
    t('被删用户无法再登录(用户不存在)', J(r).ok === false, r.body);
    r = await req('/api/admin/rename', { method: 'POST', headers: { Authorization: bt }, body: { targetName: u, displayName: 'a' } });
    t('删后再操作 404', r.status === 404);

    // 超管保护: 把 b2 也提权成超管, boss 删它/重置密码均应被拒
    const b2 = 'b2' + rnd();
    r = await req('/api/register', { method: 'POST', body: { username: b2, password: P } });
    const b2t = J(r).token;
    const s3 = io(B, { auth: { token: b2t }, transports: ['websocket'] });
    await new Promise((res) => s3.on('connect', res));
    const wait3 = (ev, ms = 3000) => new Promise((res) => { s3.once(ev, res); setTimeout(() => res(null), ms); });
    s3.emit('join', { channel: chName });
    await wait3('history');
    s3.emit('message', '/admin2 ' + secret);
    await wait3('system');
    r = await req('/api/admin/delete-user', { method: 'POST', headers: { Authorization: bt }, body: { targetName: b2, confirm: b2 } });
    t('不能删其他超管', J(r).ok === false, r.body);

    // reset-pwd 超管互踩保护
    r = await req('/api/admin/reset-pwd', { method: 'POST', headers: { Authorization: bt }, body: { targetName: b2, newPassword: 'hijack999' } });
    t('不能重置其他超管密码', r.status === 403, r.body);
    s3.close();

    s.close();
  }

  console.log(`\n===== 管理增强测试: ${pass}/${pass + fail} 通过 =====`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('测试异常:', e); process.exit(2); });
