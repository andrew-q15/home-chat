module.exports = function setupFpsRouter(app, io, ctx) {
  // [2026-12-29 修复] 原先本行没解构 addBoundOrange, 但第 253 行击杀掠夺会调用它
  //   → ReferenceError, 掠夺分支整段抛异常(绑定轨赃物永远发不出去)。
  const { tokens, state, getBalance, deductOrange, addTradeableOrange, addBoundOrange, saveLobster, lobsterData } = ctx;

  // ========== 游戏常量 ==========
  const MAP_WIDTH = 10;
  const MAP_HEIGHT = 10;
  const INITIAL_HP = 10;
  const INITIAL_AMMO = 6;
  const PLAYER_RADIUS = 0.3;
  const BULLET_SPEED = 0.4;
  const FIRE_COOLDOWN = 300; // ms
  const RESPAWN_DELAY = 3000; // ms

  // 峡谷地图（1=墙，0=空地）
  const MAP = [
    [1,1,1,1,1,1,1,1,1,1],
    [1,0,0,0,1,0,0,0,0,1],
    [1,0,1,0,1,0,1,1,0,1],
    [1,0,1,0,0,0,1,0,0,1],
    [1,0,0,0,1,0,0,0,1,1],
    [1,1,1,0,1,1,1,0,0,1],
    [1,0,0,0,0,0,1,0,1,1],
    [1,0,1,1,1,0,0,0,0,1],
    [1,0,0,0,1,1,1,1,0,1],
    [1,1,1,1,1,1,1,1,1,1]
  ];

  function isWall(x, y) {
    const gx = Math.floor(x);
    const gy = Math.floor(y);
    if (gy < 0 || gy >= MAP_HEIGHT || gx < 0 || gx >= MAP_WIDTH) return true;
    return MAP[gy][gx] === 1;
  }

  function findSpawnPos() {
    for (let i = 0; i < 200; i++) {
      const x = Math.floor(Math.random() * (MAP_WIDTH - 2)) + 1 + 0.5;
      const y = Math.floor(Math.random() * (MAP_HEIGHT - 2)) + 1 + 0.5;
      if (!isWall(x, y)) return { x, y };
    }
    return { x: 1.5, y: 1.5 };
  }

  // ========== 房间状态 ==========
  const players = {};   // socketId -> player
  const bullets = [];   // { id, owner, x, y, vx, vy, active }
  let bulletIdCounter = 0;

  function getPlayerByName(name) {
    for (const sid in players) {
      if (players[sid].name === name) return players[sid];
    }
    return null;
  }

  function broadcastPlayers() {
    const list = {};
    for (const sid in players) {
      const p = players[sid];
      list[sid] = {
        id: sid, name: p.name, x: p.x, y: p.y, angle: p.angle,
        hp: p.hp, ammo: p.ammo, alive: p.alive, color: p.color
      };
    }
    io.emit('fps_players', list);
  }

  function respawnPlayer(p) {
    const pos = findSpawnPos();
    p.x = pos.x;
    p.y = pos.y;
    p.angle = 0;
    p.hp = INITIAL_HP;
    p.ammo = INITIAL_AMMO;
    p.alive = true;
    p.lastFire = 0;
    io.to(p.socketId).emit('fps_respawn', { x: p.x, y: p.y });
    broadcastPlayers();
  }

  // ========== HTTP API: 购买子弹 ==========
  app.post('/api/fps/buy-ammo', (req, res) => {
    const token = req.headers.authorization;
    if (!token || !tokens[token]) return res.json({ ok: false, msg: '未登录' });
    const username = tokens[token];
    const user = state.users[username];
    if (!user || user.banned) return res.json({ ok: false, msg: '账号异常' });

    const { pack } = req.body || {};
    let cost = 0;
    let amount = 0;
    if (pack === 'small') { cost = 5; amount = 1; }
    else if (pack === 'medium') { cost = 10; amount = 2; }
    else return res.json({ ok: false, msg: '无效的弹药包' });

    const bal = getBalance(user.id);
    if (bal.oranges < cost) return res.json({ ok: false, msg: '橘子不足（总余额 ' + bal.oranges + '）' });

    deductOrange(user.id, cost);

    // 更新在线玩家的弹药
    const p = getPlayerByName(username);
    if (p && p.alive) {
      p.ammo += amount;
      io.to(p.socketId).emit('fps_ammo_update', { ammo: p.ammo });
      broadcastPlayers();
    }

    const newBal = getBalance(username);
    res.json({ ok: true, ammo: amount, balance: newBal.oranges });
  });

  // ========== WebSocket 游戏逻辑 ==========
  io.on('connection', (socket) => {
    const name = socket.data.name;
    if (!name) return;

    socket.on('fps_join', () => {
      // 如果该用户已有旧连接，先清理
      for (const sid in players) {
        if (players[sid].name === name && sid !== socket.id) {
          delete players[sid];
        }
      }

      const pos = findSpawnPos();
      const hue = Math.floor(Math.random() * 360);
      players[socket.id] = {
        socketId: socket.id,
        name,
        x: pos.x, y: pos.y,
        angle: 0,
        hp: INITIAL_HP,
        ammo: INITIAL_AMMO,
        alive: true,
        lastFire: 0,
        color: `hsl(${hue},70%,60%)`
      };

      socket.emit('fps_init', {
        myId: socket.id,
        x: pos.x, y: pos.y,
        hp: INITIAL_HP,
        ammo: INITIAL_AMMO,
        map: MAP
      });
      broadcastPlayers();
      console.log(`[FPS] ${name} 加入食材峡谷`);
    });

    socket.on('fps_move', (data) => {
      const p = players[socket.id];
      if (!p || !p.alive) return;
      // 服务端碰撞检测
      let nx = data.x;
      let ny = data.y;
      if (!isWall(nx, p.y)) p.x = nx;
      if (!isWall(p.x, ny)) p.y = ny;
      p.angle = data.angle;
      socket.broadcast.emit('fps_player_update', {
        id: socket.id, x: p.x, y: p.y, angle: p.angle
      });
    });

    socket.on('fps_shoot', () => {
      const p = players[socket.id];
      if (!p || !p.alive) return;
      const now = Date.now();
      if (now - p.lastFire < FIRE_COOLDOWN) return;
      if (p.ammo <= 0) {
        socket.emit('fps_no_ammo');
        return;
      }
      p.ammo--;
      p.lastFire = now;

      const bx = p.x + Math.cos(p.angle) * 0.5;
      const by = p.y + Math.sin(p.angle) * 0.5;
      const bvx = Math.cos(p.angle) * BULLET_SPEED;
      const bvy = Math.sin(p.angle) * BULLET_SPEED;
      const bid = ++bulletIdCounter;
      bullets.push({ id: bid, owner: socket.id, x: bx, y: by, vx: bvx, vy: bvy, active: true });

      socket.emit('fps_ammo_update', { ammo: p.ammo });
      io.emit('fps_bullet_spawn', { id: bid, x: bx, y: by, vx: bvx, vy: bvy, owner: socket.id });
      broadcastPlayers();
    });

    socket.on('disconnect', () => {
      if (players[socket.id]) {
        console.log(`[FPS] ${players[socket.id].name} 离开食材峡谷`);
        delete players[socket.id];
        broadcastPlayers();
      }
    });
  });

  // ========== 子弹物理 & 伤害判定（服务端 tick） ==========
  const TICK_RATE = 50; // ms
  setInterval(() => {
    for (let i = bullets.length - 1; i >= 0; i--) {
      const b = bullets[i];
      if (!b.active) { bullets.splice(i, 1); continue; }

      b.x += b.vx;
      b.y += b.vy;

      // 撞墙移除
      if (isWall(b.x, b.y)) {
        b.active = false;
        io.emit('fps_bullet_remove', { id: b.id });
        bullets.splice(i, 1);
        continue;
      }

      // 击中玩家检测
      let hit = false;
      for (const sid in players) {
        if (sid === b.owner) continue;
        const target = players[sid];
        if (!target.alive) continue;
        const dx = b.x - target.x;
        const dy = b.y - target.y;
        if (dx * dx + dy * dy < PLAYER_RADIUS * PLAYER_RADIUS) {
          // 命中
          target.hp -= 1;
          io.to(sid).emit('fps_hit', { damage: 1, hp: target.hp });
          io.emit('fps_bullet_remove', { id: b.id });
          b.active = false;
          hit = true;

          if (target.hp <= 0) {
            target.alive = false;
            io.emit('fps_kill', { killer: b.owner, victim: sid });

            // 击杀掠夺：25%橘子 + 50%子弹
            const killer = players[b.owner];
            if (killer) {
              const victimBal = getBalance(target.name);
              const stolenOranges = Math.floor(victimBal.oranges * 0.25);
              const stolenAmmo = Math.floor(target.ammo * 0.5);

              if (stolenOranges > 0) {
              // 保留橘子类型：按实际扣款比例给击杀者对应类型
              const victimBalBefore = getBalance(target.name);
              const vBoundBefore = victimBalBefore.bound;
              const vTradeBefore = victimBalBefore.tradeable;
              deductOrange(target.name, stolenOranges);
              const vBoundAfter = getBalance(target.name).bound;
              const vTradeAfter = getBalance(target.name).tradeable;
              const stolenFromBound = vBoundBefore - vBoundAfter;
              const stolenFromTrade = vTradeBefore - vTradeAfter;
              if (stolenFromBound > 0) addBoundOrange(killer.name, stolenFromBound);
              if (stolenFromTrade > 0) addTradeableOrange(killer.name, stolenFromTrade);
              }
              killer.ammo += stolenAmmo;
              target.ammo -= stolenAmmo;

              io.to(b.owner).emit('fps_loot', { oranges: stolenOranges, ammo: stolenAmmo });
              io.to(b.owner).emit('fps_ammo_update', { ammo: killer.ammo });
            }

            // 延迟重生
            setTimeout(() => {
              if (players[sid]) respawnPlayer(players[sid]);
            }, RESPAWN_DELAY);
          }

          broadcastPlayers();
          break;
        }
      }

      if (hit) { bullets.splice(i, 1); continue; }

      // 超时移除（防止无限飞行）
      if (b.x < 0 || b.x > MAP_WIDTH || b.y < 0 || b.y > MAP_HEIGHT) {
        io.emit('fps_bullet_remove', { id: b.id });
        bullets.splice(i, 1);
      }
    }
  }, TICK_RATE);

  console.log('[FPS] 食材峡谷多人对战模块已挂载');
};
