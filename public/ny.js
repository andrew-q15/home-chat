/* ============================================================
   Orange Network · 元旦装饰逻辑（无第三方依赖，镜像 xmas.js 的纪律）
   生效条件（任一不满足即不加装饰）：
     1) 服务端 /api/newyear 返回 on:true（北京时间 12/30–1/3，权威门控）；
     2) 用户没有手动关闭（localStorage orange_ny=off，全站共享）。
   与圣诞同款的保守做法：
     - 关闭状态下仍保留那颗按钮，否则在 A 页关掉后 B 页再无恢复入口；
     - 全程 try/catch，装饰失败绝不拖垮宿主页面；
     - rAF 页面隐藏即停、可见再续，pagehide 兜底；
     - 粒子数按视口面积与移动端封顶，出屏回收，数量恒定不发散；
     - 只追加自有图层，不改页面原有 DOM/事件。
   额外两件事（元旦特有）：
     - 横幅是**倒计时**：跨年那一刻自动放烟火并把标题换成 2027；
     - 右下角挂一个「🎪 联欢晚会」入口，活动期内直达 /gala。
   ============================================================ */
(function () {
  'use strict';

  var LS = 'orange_ny';
  var STORE;
  try { STORE = window.localStorage; } catch (e) { STORE = null; }
  function lsGet(k) { try { return STORE ? STORE.getItem(k) : null; } catch (e) { return null; } }
  function lsSet(k, v) { try { if (STORE) STORE.setItem(k, v); } catch (e) {} }

  if (document.getElementById('oy-ny-marker')) return; // 同页防重复

  var userOff = lsGet(LS) === 'off';

  // ---------- 服务端门控（拿不到就退本地日期，且要求本地也在窗口内）----------
  function localFallback() {
    try {
      var now = new Date(Date.now() + (new Date().getTimezoneOffset() + 480) * 60000);
      var y = now.getUTCFullYear(), m = now.getUTCMonth() + 1, d = now.getUTCDate();
      // 2026-12-30 ~ 2026-12-31 或 2027-01-01 ~ 2027-01-03
      return (y === 2026 && m === 12 && d >= 30) || (y === 2027 && m === 1 && d <= 3);
    } catch (e) { return false; }
  }
  function decide(cb) {
    var settled = false;
    var finish = function (v) { if (settled) return; settled = true; clearTimeout(timer); cb(v); };
    var timer = setTimeout(function () { finish({ on: localFallback() }); }, 2500);
    try {
      if (!window.fetch) return finish({ on: localFallback() });
      fetch('/api/newyear', { cache: 'no-store', credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (j) {
          if (j && typeof j.on === 'boolean') finish({ on: j.on, newYearAt: j.newYearAt, serverTime: j.serverTime });
          else finish({ on: localFallback() });
        })
        .catch(function () { finish({ on: localFallback() }); });
    } catch (e) { finish({ on: localFallback() }); }
  }

  decide(function (gate) {
    if (!gate || !gate.on) return;
    try { boot(gate); } catch (e) { /* 装饰失败不影响页面 */ }
  });

  function boot(gate) {
    if (!document.body) return;
    var reduce = false;
    try { reduce = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches); } catch (e) {}
    var mobile = /Mobi|Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');

    var marker = document.createElement('div');
    marker.id = 'oy-ny-marker';
    marker.style.display = 'none';
    document.body.appendChild(marker);

    // ---- 标题：跨年切 🎆（原标题存进 marker，恢复时取回，绝不叠加）----
    var originalTitle = document.title;
    marker.setAttribute('data-oy-title', originalTitle);
    function titleOn() { try { if (!/🎆|🎇/.test(document.title)) document.title = '🎆 ' + originalTitle; } catch (e) {} }
    function titleOff() { try { if (document.title !== originalTitle) document.title = originalTitle; } catch (e) {} }

    // ---- 倒计时横幅 ----
    var newYearAt = gate.newYearAt || Date.UTC(2026, 11, 31, 16, 0, 0);
    var skew = gate.serverTime ? (gate.serverTime - Date.now()) : 0; // 客户端时钟偏差校正
    var banner = document.createElement('div');
    banner.className = 'oy-banner';
    banner.setAttribute('role', 'status');
    banner.innerHTML = '<span class="oy-ico">🎆</span><span class="oy-txt">……</span><span class="oy-close" title="关闭元旦装饰">✕</span>';
    document.body.appendChild(banner);
    var txt = banner.querySelector('.oy-txt');
    var celebrated = lsGet('orange_ny_celebrated') === String(newYearAt);

    function pad(x) { return (x < 10 ? '0' : '') + x; }
    function tick() {
      try {
        var now = Date.now() + skew;
        var left = newYearAt - now;
        if (left > 0) {
          var s = Math.floor(left / 1000);
          var d = Math.floor(s / 86400); s -= d * 86400;
          var hh = Math.floor(s / 3600); s -= hh * 3600;
          var mm = Math.floor(s / 60); s -= mm * 60;
          txt.innerHTML = '距 2027 年还有 <b>' + (d > 0 ? d + '天 ' : '') + pad(hh) + ':' + pad(mm) + ':' + pad(s) + '</b> 🍊';
          banner.classList.remove('oy-mini');
        } else {
          if (!celebrated) {
            celebrated = true;
            lsSet('orange_ny_celebrated', String(newYearAt));
            burstBurst(6);           // 刚跨年：多放几发
            titleOff();
            try { document.title = '🎇 2027 元旦快乐！'; } catch (e) {}
          }
          txt.innerHTML = '🎇 2027 元旦快乐 · 橘域网陪你跨年';
          banner.classList.add('oy-mini');
        }
      } catch (e) {}
    }
    tick();
    var tickTimer = setInterval(tick, 1000);

    // ---- 角饰：春联 + 橘子灯笼 ----
    var c1 = document.createElement('div');
    c1.className = 'oy-corner oy-tl';
    c1.setAttribute('aria-hidden', 'true');
    c1.textContent = '🏮';
    var c2 = document.createElement('div');
    c2.className = 'oy-corner oy-tr';
    c2.setAttribute('aria-hidden', 'true');
    c2.textContent = '🧧';
    document.body.appendChild(c1); document.body.appendChild(c2);

    // ---- 联欢晚会入口（活动期内常驻，已开始时标红点）----
    var gala = document.createElement('a');
    gala.className = 'oy-gala';
    gala.href = '/gala.html';
    gala.innerHTML = '<span class="oy-dot"></span><span class="oy-gala-txt">🎪 元旦联欢晚会</span>';
    document.body.appendChild(gala);
    function galaLive() {
      try {
        // 北京时间周四 15:00 → 周六 12:00（与服务端 gala-router 同一窗口）
        fetch('/api/gala/status', { cache: 'no-store', credentials: 'same-origin' })
          .then(function (r) { return r.json(); })
          .then(function (j) {
            if (!j || !j.ok) return;
            var st = j.phase;
            var el = gala.querySelector('.oy-gala-txt');
            if (st === 'live') { gala.classList.add('oy-live'); if (el) el.textContent = '🎪 晚会直播中'; }
            else if (st === 'soon') { if (el) el.textContent = '🎪 晚会 ' + (j.startsInText || '即将') + '开始'; }
            else if (st === 'ended') { if (el) el.textContent = '🎪 晚会回放'; }
          })
          .catch(function () {});
      } catch (e) {}
    }
    galaLive();
    var galaTimer = setInterval(galaLive, 60000);

    // ---- 开关按钮 ----
    var btn = document.createElement('div');
    btn.id = 'oy-ny-toggle';
    btn.setAttribute('role', 'button');
    btn.setAttribute('tabindex', '0');
    btn.style.cssText = 'position:fixed;right:14px;bottom:96px;z-index:9546;padding:8px 14px;border-radius:20px;' +
      'background:rgba(176,26,46,.9);color:#fff;font-size:12px;font-weight:700;cursor:pointer;user-select:none;' +
      'box-shadow:0 4px 14px rgba(0,0,0,.22)';
    document.body.appendChild(btn);

    // ---- 金箔飘落（CSS 动画层，不用 canvas，省内存；数量恒定）----
    var fx = null, flakes = [];
    var FX_GLYPH = ['✨', '🎊', '🧨', '⭐', '🍊'];
    function buildFx() {
      if (reduce || fx) return;
      fx = document.createElement('div');
      fx.id = 'oy-fx';
      fx.setAttribute('aria-hidden', 'true');
      document.body.appendChild(fx);
      var count = Math.max(10, Math.min(mobile ? 22 : 40, Math.round((window.innerWidth * window.innerHeight) / 34000)));
      for (var i = 0; i < count; i++) flakes.push(addFlake(true));
    }
    function addFlake(spread) {
      var el = document.createElement('span');
      el.className = 'oy-flake';
      var size = (mobile ? 11 : 14) + Math.random() * (mobile ? 8 : 14);
      el.style.left = (Math.random() * 100).toFixed(2) + 'vw';
      el.style.fontSize = size.toFixed(1) + 'px';
      el.style.setProperty('--oy-dx', ((Math.random() * 90) - 45).toFixed(0) + 'px');
      var dur = 9 + Math.random() * 11;
      el.style.animationDuration = dur.toFixed(1) + 's';
      el.style.animationDelay = (spread ? (-Math.random() * dur) : 0).toFixed(1) + 's';
      el.textContent = FX_GLYPH[Math.floor(Math.random() * FX_GLYPH.length)];
      fx.appendChild(el);
      return el;
    }
    function dropFx() {
      if (fx && fx.parentNode) fx.parentNode.removeChild(fx);
      fx = null; flakes.length = 0;
    }

    // ---- 烟火：一次性 CSS 爆点，自动移除，不会堆积 ----
    function burstBurst(max) {
      if (reduce) return;
      try {
        var k = max || (mobile ? 1 : 2);
        for (var n = 0; n < k; n++) {
          if (document.querySelectorAll('.oy-firework').length > 8) break; // 同屏封顶
          var host = document.createElement('div');
          host.className = 'oy-firework';
          host.style.left = (12 + Math.random() * 76).toFixed(1) + 'vw';
          host.style.top = (12 + Math.random() * 40).toFixed(1) + 'vh';
          var hue = [ '#ffd54f', '#ff8a65', '#f06292', '#4fc3f7', '#aed581' ][Math.floor(Math.random() * 5)];
          var sp = 14 + Math.floor(Math.random() * 8);
          for (var i = 0; i < sp; i++) {
            var a = (Math.PI * 2 * i) / sp + Math.random() * .2;
            var dist = 42 + Math.random() * 62;
            var s = document.createElement('i');
            s.className = 'oy-spark';
            s.style.setProperty('--ox', (Math.cos(a) * dist).toFixed(1) + 'px');
            s.style.setProperty('--oyy', (Math.sin(a) * dist).toFixed(1) + 'px');
            s.style.setProperty('--oy-c', hue);
            s.style.setProperty('--oy-t', (700 + Math.random() * 700).toFixed(0) + 'ms');
            host.appendChild(s);
          }
          document.body.appendChild(host);
          setTimeout((function (el) { return function () { if (el.parentNode) el.parentNode.removeChild(el); }; })(host), 1900);
        }
      } catch (e) {}
    }
    var fwTimer = 0;
    function startFw() { if (fwTimer || reduce) return; fwTimer = setInterval(function () { burstBurst(1); }, 5200); }
    function stopFw() { if (fwTimer) clearInterval(fwTimer); fwTimer = 0; }

    function showAll() {
      document.body.classList.add('oy-ny-on');
      document.body.classList.remove('oy-ny-off');
      banner.style.display = ''; c1.style.display = ''; c2.style.display = ''; gala.style.display = '';
      titleOn(); buildFx(); startFw();
      btn.textContent = '🎆 关闭装饰';
      lsSet(LS, 'on');
    }
    function hideAll(persist) {
      stopFw(); dropFx();
      document.body.classList.remove('oy-ny-on');
      document.body.classList.add('oy-ny-off');
      banner.style.display = 'none'; c1.style.display = 'none'; c2.style.display = 'none'; gala.style.display = 'none';
      titleOff();
      btn.textContent = '🎆 恢复装饰';
      if (persist !== false) lsSet(LS, 'off');
    }
    function toggle() {
      if (document.body.classList.contains('oy-ny-off')) showAll(); else hideAll(true);
    }
    btn.addEventListener('click', toggle);
    btn.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
    banner.querySelector('.oy-close').addEventListener('click', function () { hideAll(true); });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stopFw();
      else if (!document.body.classList.contains('oy-ny-off')) startFw();
    });
    window.addEventListener('pagehide', function () {
      stopFw();
      if (tickTimer) clearInterval(tickTimer);
      if (galaTimer) clearInterval(galaTimer);
    });

    if (userOff) hideAll(false); else showAll();
  }
})();
