'use strict';
/* ============================================================
   Orange Network · 元旦联欢晚会（2026-12-31 15:00 → 2027-01-02 12:00 北京时间）
   两块职责：
     A. 活动窗口 + 报名（REST）
     B. 视频流的**信令**转发（socket.io）——只走文本 SDP/ICE，
        视频本身由浏览器之间 WebRTC 直连传输，服务器绝不中转视频字节。
        拓扑是「星型」：常在线的 mac 主机开「台本模式(host)」当汇聚点，
        上台同学把流推给 mac，观众一律从 mac 拉，观众之间不互连。
        同网/同一 Tailnet 下可直连；跨 NAT 打不通时见 mac-relay/README.md。
   ============================================================ */
const crypto = require('crypto');
const SEC = require('./sec-hardening');

// 北京时间 → UTC 毫秒
function bj(y, m, d, hh, mm) { return Date.UTC(y, m - 1, d, (hh || 0) - 8, mm || 0, 0); }

const DEFAULT_START = bj(2026, 12, 31, 15, 0);   // 这周周四 15:00
const DEFAULT_END = bj(2027, 1, 2, 12, 0);       // 本周六 12:00

function readWindow() {
  // 允许用环境变量临时改期（不改代码就能挪档期）
  const s = Number(process.env.GALA_START_TS) || DEFAULT_START;
  const e = Number(process.env.GALA_END_TS) || DEFAULT_END;
  return { start: s, end: e };
}

module.exports = function setupGala(app, io, ctx) {
  const { tokens, state, saveState, io: _io } = ctx;
  const WIN = readWindow();
  const RSVP_FILE = 'galaRSVP';   // 存进 state.json 之外的独立文件由调用方决定；这里放内存+state

  // ---------------- A. 活动状态 / 报名 ----------------
  // 报名表：{ username: { name, act, at } } —— 键是用户名，必须空原型
  let rsvps = SECnull();
  try {
    const fs = require('fs'), path = require('path');
    const f = path.join(__dirname, 'gala-rsvp.json');
    if (fs.existsSync(f)) rsvps = SECnull(JSON.parse(fs.readFileSync(f, 'utf8')));
  } catch (e) { /* 读不到就从空表开始 */ }

  function SECnull(src) {
    const o = Object.create(null);
    if (src && typeof src === 'object') for (const k of Object.keys(src)) o[k] = src[k];
    return o;
  }
  function saveRsvp() {
    try {
      const fs = require('fs'), path = require('path');
      fs.writeFileSync(path.join(__dirname, 'gala-rsvp.json'), JSON.stringify(rsvps, null, 2));
    } catch (e) {}
  }

  // 登录名 → ASCII 流路径名（可重复、可审计，不带隐私原文）
  function streamNameFor(username) {
    return 'gala-' + crypto.createHash('sha1').update(String(username)).digest('hex').slice(0, 12);
  }

  function phaseOf(now) {
    if (now < WIN.start) return 'before';
    if (now <= WIN.end) return 'live';
    return 'ended';
  }
  function human(ms) {
    if (ms <= 0) return '现在开始';
    const s = Math.floor(ms / 1000);
    const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    if (d > 0) return d + ' 天 ' + h + ' 小时';
    if (h > 0) return h + ' 小时 ' + m + ' 分';
    if (m > 0) return m + ' 分钟';
    return '不足 1 分钟';
  }

  // ── 视频汇聚参数 ──────────────────────────────────────────
  // 必须在**已登录**前提下发：这些口令就是 mac 上 MediaMTX 的准入凭证，
  // 不能匿名发出去，否则任何人都能推流/拉别人的画面。
  // base 留空 = 不启用汇聚，页面自动退回「浏览器两两 P2P（信令走本站）」。
  app.get('/api/gala/stream', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const user = state.users[username];
    const base = String(process.env.GALA_STREAM_BASE || '').trim().replace(/\/+$/, '');
    const pubPass = String(process.env.GALA_MTX_PUBLISH_PASS || '');
    const viewPass = String(process.env.GALA_MTX_VIEW_PASS || '');
    // 推流口令只发给「已报名的同学或管理」：没报过名就不给上台能力
    const mayPublish = !!rsvps[username] || !!(user && (user.isAdmin || user.isSuperAdmin));

    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      relay: !!base,
      base: base,                       // 例: https://mac.tailnet-xxxx.ts.net:8445
      // 流路径名由服务端统一生成，前端照抄，避免两端各算一套拉不到流。
      // 必须是纯 ASCII：站内有中文用户名，直接拼进路径会在 MediaMTX 侧
      // 经历「encodeURIComponent → URL 解码 → 路径匹配」多次编解码而不一致。
      stream: base ? streamNameFor(username) : null,
      publish: { user: 'publisher', pass: (mayPublish && pubPass) ? pubPass : '' },
      view: { user: 'viewer', pass: viewPass || '' },
      phase: phaseOf(Date.now()),
      mayPublish: mayPublish,
      note: base
        ? '视频流走 mac 汇聚，不经过阿里云服务器'
        : '未配置 GALA_STREAM_BASE，使用浏览器直连模式',
      // 谁在访问：mac 自测时把这条填进 mediamtx.yml 的 webrtcAdditionalHosts，
      // 省得手动去查自己的 Tailnet IP（只有 100.64/10 段才是 tailnet 地址）
      you: (function () {
        try {
          const ip = String(SEC.clientIpTrusted(req) || '');
          return /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip) ? ip : '';
        } catch (e) { return ''; }
      })(),
    });
  });

  app.get('/api/gala/status', (req, res) => {
    const now = Date.now();
    const ph = phaseOf(now);
    // [2026-12-30] 节目单含同学姓名+节目，属于站内信息：未登录只给阶段与人数，
    //   名单要登录才给（ny.js 的横幅、首页侧栏按钮只需要前者）。
    const viewer = tokens[req.headers.authorization];
    res.setHeader('Cache-Control', 'no-store');
    res.json({
      ok: true,
      loggedIn: !!viewer,
      phase: ph,
      startAt: WIN.start, endAt: WIN.end,
      startsInText: ph === 'before' ? human(WIN.start - now) : '',
      endsInText: ph === 'live' ? human(WIN.end - now) : '',
      serverTime: now,
      signupOpen: ph !== 'ended',   // 结束后仍可看回放页，但不再收报名
      count: Object.keys(rsvps).length,
      // 节目单只回姓名+节目，不暴露其它信息；且必须登录才给
      lineup: viewer
        ? Object.keys(rsvps).map(u => ({ name: rsvps[u].name || u, act: rsvps[u].act || '', at: rsvps[u].at || 0 }))
            .sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 60)
        : [],
    });
  });

  app.post('/api/gala/signup', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    const user = state.users[username];
    if (!user) return res.status(401).json({ ok: false, msg: '用户不存在' });
    if (phaseOf(Date.now()) === 'ended') return res.json({ ok: false, msg: '晚会已经结束了，明年再来' });

    const act = String((req.body || {}).act || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
    rsvps[username] = {
      name: user.displayName || username,
      act: act,
      at: Date.now(),
    };
    saveRsvp();
    io.emit('gala_lineup', { count: Object.keys(rsvps).length });
    console.log('[联欢晚会] ' + username + ' 报名' + (act ? '：' + act : ''));
    res.json({ ok: true, msg: act ? '报名成功：' + act : '报名成功', count: Object.keys(rsvps).length });
  });

  app.post('/api/gala/quit', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    if (!rsvps[username]) return res.json({ ok: false, msg: '你没报过名' });
    delete rsvps[username];
    saveRsvp();
    io.emit('gala_lineup', { count: Object.keys(rsvps).length });
    res.json({ ok: true, msg: '已退出节目单' });
  });

  // ---------------- B. 视频信令（不碰视频字节） ----------------
  // 房间结构：
  //   peers[socketId] = { name, role: 'host'|'pub'|'view', pc 由客户端自己管 }
  //   host 唯一（mac 主机开台本模式抢占）；pub 把流推给 host；view 从 host 拉。
  const ROOM = 'gala';
  let hostSid = null;
  const peers = new Map();

  function whoami(socket) { return socket.data.name || null; }
  function listPeers() {
    const out = [];
    for (const [sid, p] of peers) out.push({ sid, name: p.name, role: p.role, mic: !!p.mic, cam: !!p.cam, stream: p.stream || null });
    return out;
  }

  // 说明：server.js 已经对 'connection' 挂了主处理器。socket.io 允许同一事件多个监听，
  // 这里独立注册自己的子事件（gala_*），不与主聊天逻辑交叉。
  io.on('connection', (socket) => {
    const name = socket.data.name;   // 已由 io.use 鉴权填充，未登录连不上

    socket.on('gala_join', (msg) => {
      if (!name) return;
      const role = (msg && msg.role === 'host') ? 'host' : (msg && msg.role === 'pub' ? 'pub' : 'view');
      // 汇聚模式的路径名由服务端按登录名生成，客户端不传，避免互相伪造/串流
      const streamName = role === 'pub' ? streamNameFor(name) : null;
      const ph = phaseOf(Date.now());
      if (ph === 'before') { socket.emit('gala_error', '晚会还没开始（周四 15:00 开场）'); return; }
      peers.set(socket.id, { name, role, mic: !!(msg && msg.mic), cam: !!(msg && msg.cam), stream: streamName });
      socket.join(ROOM);
      if (role === 'host') {
        if (hostSid && hostSid !== socket.id) {
          const old = peers.get(hostSid);
          if (old) old.role = 'view';
        }
        hostSid = socket.id;
        console.log('[联欢晚会] ' + name + ' 接管为汇聚主机');
      }
      socket.emit('gala_joined', {
        role, stream: streamName,
        hostOnline: !!hostSid && peers.has(hostSid), phase: ph, peers: listPeers(),
      });
      io.to(ROOM).emit('gala_peers', listPeers());
      io.to(ROOM).emit('gala_system', (name) + (role === 'host' ? ' 开起了台本（作为汇聚主机）' : role === 'pub' ? ' 上台了' : ' 进入观众席'));
    });

    // pub/view 想与 host 建连：向 host 发起（offer 由发送方本地生成后转发）
    socket.on('gala_signal', (data) => {
      if (!data || !data.to || !data.payload) return;
      if (!peers.has(socket.id)) return;
      const target = data.to;
      if (!peers.has(target)) return;                 // 目标已离开，防着往不存在的会话塞东西
      const sdpType = String(data.payload.type || '');
      if (['offer', 'answer', 'candidate'].indexOf(sdpType) === -1
          && sdpType !== 'ice' && sdpType !== 'bye' && sdpType !== 'renegotiate') return;
      io.to(target).emit('gala_signal', { from: socket.id, fromName: name, payload: data.payload });
    });

    // 观众直接找某个上台者（可选：绕过 host 的点对点直连）
    socket.on('gala_direct', (data) => {
      if (!data || !data.to || !peers.has(data.to)) return;
      io.to(data.to).emit('gala_direct', { from: socket.id, fromName: name, payload: data.payload || null });
    });

    socket.on('gala_state', (st) => {
      const p = peers.get(socket.id);
      if (!p) return;
      p.cam = !!(st && st.cam); p.mic = !!(st && st.mic);
      io.to(ROOM).emit('gala_peers', listPeers());
    });

    const leave = () => {
      const p = peers.get(socket.id);
      if (!p) return;
      peers.delete(socket.id);
      if (hostSid === socket.id) hostSid = null;
      io.to(ROOM).emit('gala_peers', listPeers());
      if (p.role === 'host') io.to(ROOM).emit('gala_system', '汇聚主机 ' + p.name + ' 下线了，正在等待重新接管');
    };
    socket.on('gala_leave', leave);
    socket.on('disconnect', leave);
  });

  console.log('[联欢晚会] 已挂载：北京时间 2026-12-31 15:00 → 2027-01-02 12:00（信令走 socket.io，视频不经过服务器）');
};
