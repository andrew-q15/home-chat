'use strict';
// ============ 邀请码（跨网拉新送橘子） ============
// 规则（2026-12-21 用户需求）：
//   1. 登录用户在主大厅侧栏复制自己的专属邀请网址（?inv=<code>）；
//   2. 其他"网络"的人通过该链接注册成功 => 邀请者自动 +100 非绑定橘子；
//   3. 与邀请者同 IP 的人走邀请链接 => 403 拒绝。
//
// 设计说明：
// - "同 IP 拒绝"仅作用于【邀请途径】（/api/invite/check 与带 inviteCode 的注册），
//   不拦全站访问。若按字面把同 IP 的人全站 403，同一 NAT（学校/家庭路由、
//   校园网出口）下的所有同学都会被误伤，包括邀请者本人常用网络。
// - "进入"落地为"经邀请链接注册成功"才发奖：仅打开页面不构成加入社区，
//   且打开即发奖会让邀请者自己刷链接就能领橘子。
// - 防刷：奖励按邀请人去重（同一访客 IP 只算一次）、每个邀请人有上限
//   （INVITE_MAX，默认 10 次 = 最高 1000🍊）、金额可配（INVITE_REWARD）。
// - 客户端 IP 一律使用 SEC.clientIpTrusted（渗透测试热修的可信取值：
//   仅信任本机 nginx 强制覆写的 X-Real-IP），防止 XFF 伪造假 IP 白嫖奖励。
//   ⚠ 前提：安全组须关闭 3000 直连，否则直连方自带假 X-Real-IP 可绕过
//   （见 security-hotfix/README.md 待办）。代码层另用上限+去重兜底。
// - 邀请数据存在 state.users[username]（随 data.json 持久化，进既有备份链路）。

const crypto = require('crypto');

module.exports = function setupInviteCodes(app, ctx) {
  const { tokens, state, saveState, addTradeableOrange, clientIp } = ctx;

  const REWARD = Math.max(0, Number(process.env.INVITE_REWARD || 100));      // 每次奖励
  const MAX_PER_INVITER = Math.max(1, Number(process.env.INVITE_MAX || 10)); // 每人上限
  const CODE_RE = /^[a-f0-9]{8}$/;

  function findInviter(code) {
    for (const [n, u] of Object.entries(state.users)) {
      if (u && u.inviteCode === code) return n;
    }
    return null;
  }

  // 懒生成 + 全局唯一
  function ensureCode(username) {
    const u = state.users[username];
    if (!u) return null;
    if (!u.inviteCode || !CODE_RE.test(u.inviteCode)) {
      let c;
      do { c = crypto.randomBytes(4).toString('hex'); } while (findInviter(c));
      u.inviteCode = c;
      saveState();
    }
    return u;
  }

  // 邀请链接合法性 + 同网判定；返回 { status, msg } 或 { status:200, inviter }
  function precheck(code, visitorIp) {
    if (!code || !CODE_RE.test(code)) return { status: 404, msg: '邀请链接无效' };
    const inviter = findInviter(code);
    if (!inviter) return { status: 404, msg: '邀请链接无效' };
    const u = state.users[inviter];
    if (u.banned) return { status: 403, msg: '邀请者账号已被封禁' };
    if (u.inviteIp && visitorIp && u.inviteIp === visitorIp) {
      return { status: 403, msg: '与邀请者同网络，邀请链接不可用' };
    }
    return { status: 200, inviter, inviterName: u.displayName || inviter };
  }

  // 新访客注册成功后结算；返回 { rewarded, reason }
  function onRegistered(inviter, visitorIp) {
    const u = state.users[inviter];
    if (!u) return { rewarded: 0, reason: '邀请者不存在' };
    u.inviteRewardIps = u.inviteRewardIps || {};
    u.inviteRewarded = u.inviteRewarded || 0;
    if (u.inviteRewardIps[visitorIp]) return { rewarded: 0, reason: '该网络已获得过邀请奖励' };
    if (u.inviteRewarded >= MAX_PER_INVITER) return { rewarded: 0, reason: '邀请奖励已达上限' };
    u.inviteRewardIps[visitorIp] = Date.now();
    u.inviteRewarded += 1;
    addTradeableOrange(u.id, REWARD); // 非绑定橘子
    saveState();
    console.log('[邀请] ' + inviter + ' 获得邀请奖励 +' + REWARD + '🍊（第 ' + u.inviteRewarded + ' 次）');
    return { rewarded: REWARD };
  }

  // ---- 我的邀请链接（登录） ----
  app.get('/api/invite-code', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const u = ensureCode(username);
    if (!u) return res.status(404).json({ ok: false, msg: '用户不存在' });
    if (!u.inviteIp) { u.inviteIp = clientIp(req); saveState(); } // 首次获取时记录"邀请者所在网络"
    const proto = (req.headers['x-forwarded-proto'] || '').includes('https') || req.socket.encrypted ? 'https' : 'http';
    const host = req.headers.host || 'chat.jmqu.top';
    res.json({
      ok: true,
      code: u.inviteCode,
      url: proto + '://' + host + '/?inv=' + u.inviteCode,
      amount: REWARD,
      rewarded: u.inviteRewarded || 0,
      rewardedIps: Object.keys(u.inviteRewardIps || {}).length,
      max: MAX_PER_INVITER,
    });
  });

  // ---- 打开邀请链接时的预检（公开；同网=403） ----
  app.get('/api/invite/check', (req, res) => {
    const r = precheck(String(req.query.code || '').trim(), clientIp(req));
    if (r.status !== 200) return res.status(r.status).json({ ok: false, msg: r.msg });
    res.json({ ok: true, invitedBy: r.inviterName, amount: REWARD });
  });

  console.log('[邀请码] 跨网拉新模块已挂载（奖励 ' + REWARD + '🍊/次，上限 ' + MAX_PER_INVITER + ' 次/人）');
  return { precheck, onRegistered, REWARD, MAX_PER_INVITER };
};
