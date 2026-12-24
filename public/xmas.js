/* ============================================================
   Orange Network · 圣诞装饰逻辑（无第三方依赖）
   生效条件（任一不满足即不注入装饰）：
     1) 服务端 /api/xmas 返回 on:true（北京时间 12/22–12/28，权威门控）；
     2) 用户没有手动关闭（localStorage orange_xmas=off，全站共享）。
   设计要点：
     - 关闭状态下**仍然保留那颗按钮**，否则用户在 A 页关掉后，
       在 B 页就再也没有恢复入口（早退会连按钮一起没了）；
     - 全程 try/catch，任何异常都不影响宿主页面；
     - rAF 在页面隐藏时暂停、可见时恢复；pagehide 兜底停止；
     - 粒子数按视口面积与移动端封顶，出屏即回收，数量恒定不发散；
     - 不改动页面原有 DOM/事件，只做追加与自有图层。
   ============================================================ */
(function () {
  'use strict';

  var LS = 'orange_xmas';
  var STORE;
  try { STORE = window.localStorage; } catch (e) { STORE = null; }
  function lsGet(k) { try { return STORE ? STORE.getItem(k) : null; } catch (e) { return null; } }
  function lsSet(k, v) { try { if (STORE) STORE.setItem(k, v); } catch (e) {} }

  if (document.getElementById('ox-xmas-root-marker')) return; // 同页防重复

  var userOff = lsGet(LS) === 'off';

  // ---------- 服务端门控（不可达时降级本地日期，但要求本地也在窗口内）----------
  function localFallback() {
    try {
      var now = new Date(Date.now() + (new Date().getTimezoneOffset() + 480) * 60000);
      var m = now.getUTCMonth() + 1, d = now.getUTCDate();
      return m === 12 && d >= 22 && d <= 28;
    } catch (e) { return false; }
  }
  function decide(cb) {
    var settled = false;
    var finish = function (v) { if (settled) return; settled = true; clearTimeout(timer); cb(v); };
    var timer = setTimeout(function () { finish(localFallback()); }, 2500);
    try {
      if (!window.fetch) return finish(localFallback());
      fetch('/api/xmas', { cache: 'no-store', credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) { finish(j && typeof j.on === 'boolean' ? j.on : localFallback()); })
        .catch(function () { finish(localFallback()); });
    } catch (e) { finish(localFallback()); }
  }

  decide(function (on) {
    if (!on) return; // 不在活动期：什么都不加
    try { boot(); } catch (e) { /* 装饰失败绝不拖垮页面 */ }
  });

  // ---------- 实际注入 ----------
  function boot() {
    var reduce = false;
    try { reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) {}
    var mobile = /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');

    if (!document.body) return;

    var mk = document.createElement('div');
    mk.id = 'ox-xmas-root-marker';
    mk.style.display = 'none';
    document.body.appendChild(mk);

    // ---- 标题加树（原标题存进 marker，恢复时取回，绝不叠加）----
    var originalTitle = document.title;
    mk.setAttribute('data-ox-title', originalTitle);
    function titleOn() { try { if (!/🎄/.test(document.title)) document.title = '🎄 ' + originalTitle; } catch (e) {} }
    function titleOff() { try { if (document.title !== originalTitle) document.title = originalTitle; } catch (e) {} }

    // ---- 顶部彩灯 ----
    var lights = document.createElement('div');
    lights.id = 'ox-xmas-lights';
    lights.setAttribute('aria-hidden', 'true');
    var colors = ['#d62839', '#1b7a43', '#f6c453', '#2a9df4', '#ff9d2e'];
    var n = mobile ? 10 : 16;
    for (var i = 0; i < n; i++) {
      var b = document.createElement('i');
      b.className = 'ox-bulb';
      b.style.setProperty('--c', colors[i % colors.length]);
      b.style.setProperty('--d', (i * 0.13).toFixed(2) + 's');
      lights.appendChild(b);
    }
    document.body.appendChild(lights);

    // ---- 右下落：松枝 + 戴帽橘子（品牌融合）----
    var corner = document.createElement('div');
    corner.id = 'ox-xmas-corner';
    corner.setAttribute('aria-hidden', 'true');
    corner.innerHTML =
      '<span class="ox-holly">🌲</span>' +
      '<span class="ox-orange">🍊<span class="ox-hat">🎅</span></span>';
    document.body.appendChild(corner);

    // ---- 开关按钮：覆盖层里唯一可点击元素 ----
    var btn = document.createElement('div');
    btn.id = 'ox-xmas-toggle';
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    document.body.appendChild(btn);

    var snowOn = !reduce;
    var raf = 0, running = false, canvas = null, ctx = null, flakes = [], W = 0, H = 0, rs = 0, last = 0;

    function newFlake(spread) {
      return {
        x: Math.random() * W,
        y: spread ? Math.random() * H : -8,
        r: (mobile ? 1.2 : 1.8) + Math.random() * (mobile ? 2 : 3),
        vy: 0.4 + Math.random() * 1.1,
        sway: 0.4 + Math.random() * 0.9,
        ph: Math.random() * Math.PI * 2,
        o: 0.5 + Math.random() * 0.5,
      };
    }
    function resize() {
      if (!canvas || !ctx) return;
      var dpr = Math.min(window.devicePixelRatio || 1, 2); // 高清屏封顶，防内存炸
      W = window.innerWidth; H = window.innerHeight;
      canvas.width = Math.round(W * dpr);
      canvas.height = Math.round(H * dpr);
      canvas.style.width = W + 'px'; canvas.style.height = H + 'px';
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    function buildSnow() {
      if (!snowOn || canvas) return;
      canvas = document.createElement('canvas');
      canvas.id = 'ox-xmas-snow';
      canvas.setAttribute('aria-hidden', 'true');
      document.body.appendChild(canvas);
      ctx = canvas.getContext('2d');
      if (!ctx) { canvas.parentNode && canvas.parentNode.removeChild(canvas); canvas = null; snowOn = false; return; }
      resize();
      var count = Math.max(12, Math.min(mobile ? 45 : 90, Math.round((W * H) / 16000)));
      flakes.length = 0;
      for (var k = 0; k < count; k++) flakes.push(newFlake(true));
    }
    function frame(ts) {
      if (!running) return;
      if (!last) last = ts;
      var dt = Math.min(50, ts - last) / 16.667; // 归一到 60fps：跨设备速度一致且不发散
      last = ts;
      ctx.clearRect(0, 0, W, H);
      for (var i = 0; i < flakes.length; i++) {
        var f = flakes[i];
        f.ph += 0.02 * dt;
        f.y += f.vy * dt;
        f.x += Math.sin(f.ph) * f.sway * 0.5 * dt;
        if (f.y - f.r > H) { flakes[i] = newFlake(false); continue; } // 出屏回收，总数恒定
        if (f.x < -10) f.x = W + 8; else if (f.x > W + 10) f.x = -8;
        ctx.beginPath();
        ctx.fillStyle = 'rgba(255,255,255,' + f.o + ')';
        ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
        ctx.fill();
      }
      raf = requestAnimationFrame(frame);
    }
    function start() { if (running || !ctx) return; running = true; last = 0; raf = requestAnimationFrame(frame); }
    function stop() { running = false; if (raf) cancelAnimationFrame(raf); raf = 0; }
    function dropSnow() {
      stop();
      if (canvas && canvas.parentNode) canvas.parentNode.removeChild(canvas);
      canvas = null; ctx = null; flakes.length = 0;
    }

    function showAll() {
      document.body.classList.add('ox-xmas-on');
      document.body.classList.remove('ox-xmas-off');
      lights.style.display = '';
      corner.style.display = '';
      titleOn();
      buildSnow();
      if (!document.hidden) start();
      btn.textContent = '🎄 关闭装饰';
      lsSet(LS, 'on');
    }
    function hideAll(persist) {
      stop();
      dropSnow();
      document.body.classList.remove('ox-xmas-on');
      document.body.classList.add('ox-xmas-off');
      lights.style.display = 'none';
      corner.style.display = 'none';
      titleOff();
      btn.textContent = '🎄 恢复装饰';
      if (persist !== false) lsSet(LS, 'off');
    }

    function toggle() {
      if (document.body.classList.contains('ox-xmas-off')) showAll();
      else hideAll(true);
    }
    btn.addEventListener('click', toggle);
    btn.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });

    window.addEventListener('resize', function () { clearTimeout(rs); rs = setTimeout(resize, 200); });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stop();
      else if (snowOn && canvas && !document.body.classList.contains('ox-xmas-off')) start();
    });
    window.addEventListener('pagehide', stop);

    // 用户此前手动关过 → 只挂按钮、不放装饰（这样任何页面都能反悔）
    if (userOff) hideAll(false);
    else showAll();
  }
})();
