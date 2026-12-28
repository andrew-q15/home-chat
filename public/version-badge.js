/* ============================================================
   Orange Network · 服务器版本徽标（左下角）
   由 server-version.js 注入到每个页面。整体包 try/catch 静默失败：
   一个"显示版本号"的小挂件永远不该有能力弄坏宿主页面。

   摆放策略（都不许挡页面自己的固定控件）：
   - 聊天主界面（存在 #me）：嵌进侧栏 #me 上方 → 天然是左下角，不悬浮；
   - 窄屏/抽屉态（<900px）或没有 #me 的页面：固定左下角，并自动抬高到
     #input-bar 之上，避免压住输入框/发送键；
   - 点击可收起（状态存 localStorage 全站共享），收起后仍可再点开。
   ============================================================ */
(function () {
  'use strict';
  try {
    var tag = document.currentScript;
    if (!tag) {
      var all = document.getElementsByTagName('script');
      for (var i = all.length - 1; i >= 0; i--) {
        if (String(all[i].src).indexOf('version-badge.js') !== -1) { tag = all[i]; break; }
      }
    }
    if (!tag || document.getElementById('orange-version-badge')) return;

    // 注入时带的兜底值：即使 /api/version 请求失败，左下角也照样有版本号
    var version = tag.getAttribute('data-version') || 'dev';
    var bootISO = tag.getAttribute('data-boot') || '';
    var live = null;

    var LS_KEY = 'orange_…oped';
    var collapsed;
    try { collapsed = localStorage.getItem(LS_KEY) === '1'; } catch (e) { collapsed = false; }

    var box = document.createElement('div');
    box.id = 'orange-version-badge';
    box.className = 'ovb';
    box.innerHTML = '<span class="ovb-dot"></span><span class="ovb-main"></span><span class="ovb-sub"></span>';

    var mainEl = box.querySelector('.ovb-main');
    var subEl = box.querySelector('.ovb-sub');

    function fmtUp(s) {
      s = Math.max(0, Math.round(Number(s) || 0));
      var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
      if (d) return d + '天' + h + '时';
      if (h) return h + '时' + m + '分';
      if (m) return m + '分';
      return s + '秒';
    }

    function render() {
      var parts = ['v' + version];
      if (!collapsed && live && live.uptimeSec != null) parts.push(fmtUp(live.uptimeSec));
      mainEl.textContent = parts.join(' · ');
      subEl.textContent = live
        ? ('Node ' + (live.node || '?') + (live.pm2 ? ' · pm2' : ''))
        : (bootISO ? 'boot ' + bootISO.slice(11, 16) : 'boot ?');
      box.classList.toggle('ovb-tiny', !!collapsed);
      box.classList.toggle('ovb-stale', !live);
      box.title = '服务器版本 ' + version +
        (live && live.versionSource ? '（来源 ' + live.versionSource + '）' : '') +
        (live && live.commitDate ? '\n提交时间：' + live.commitDate : '') +
        (live && live.bootISO ? '\n启动：' + live.bootISO : '') +
        (live && live.uptimeSec != null ? '\n已运行：' + fmtUp(live.uptimeSec) : '') +
        (live && live.serverTimeISO ? '\n服务器时间：' + live.serverTimeISO : '') +
        (live && live.fingerprint ? '\n指纹：' + live.fingerprint : '') +
        '\n（点击' + (collapsed ? '展开' : '收起') + '）';
    }

    /* 位置：优先嵌进侧栏；否则悬浮并避开输入条 */
    function place() {
      var me = document.getElementById('me');
      var narrow = (window.innerWidth || document.documentElement.clientWidth || 1200) < 900;
      var dock = !!(me && !narrow && me.offsetParent !== null);

      if (dock) {
        if (!box.classList.contains('ovb-dock')) {
          box.classList.add('ovb-dock');
          if (box.parentNode !== me.parentNode) me.parentNode.insertBefore(box, me);
          box.style.bottom = '';
        }
        return;
      }
      box.classList.remove('ovb-dock');
      if (box.parentNode !== document.body) document.body.appendChild(box);
      // 让出页面自己的底部固定条（聊天输入条/其它站的提交栏），只量一次可见高度
      var bar = document.getElementById('input-bar') || document.querySelector('.composer, #chat-balance-bar');
      var lift = 8;
      try {
        if (bar && bar.offsetParent !== null) {
          var r = bar.getBoundingClientRect();
          var fromBottom = (window.innerHeight || 0) - r.top;
          if (fromBottom > 0 && fromBottom < 240) lift = Math.round(fromBottom) + 6;
        }
      } catch (e) {}
      box.style.bottom = lift + 'px';
    }

    function pull() {
      fetch('/api/version', { credentials: 'same-origin' })
        .then(function (r) { return r && r.ok ? r.json() : null; })
        .then(function (j) {
          if (!j || !j.version) return;
          live = j;
          version = String(j.version);
          place();
          render();
        })
        .catch(function () { /* 拉不到就用注入的兜底值，不报错、不影响页面 */ });
    }

    box.addEventListener('click', function () {
      collapsed = !collapsed;
      try { localStorage.setItem(LS_KEY, collapsed ? '1' : '0'); } catch (e) {}
      render();
    });

    function mountNow() { place(); render(); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', function () { place(); render(); });
    else mountNow();

    window.addEventListener('resize', function () { try { place(); } catch (e) {} }, { passive: true });
    pull();
    setInterval(pull, 5 * 60 * 1000);   // 5 分钟刷新运行时长；服务端换新版本也能自己发现
  } catch (e) { /* 静默 */ }
})();
