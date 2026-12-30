#!/usr/bin/env node
// ============ CI 冒烟测试运行器 ============
// 起一个干净的本地实例(隔离数据目录)，跑 tests/ 下的 HTTP 测试，最后回收。
// 用法: node tests/run-all.js
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
// auth-test 会故意触发登录限速，必须放最后，避免锁住其它用例的注册
// security-regression-test 放最前：它只注册合法账号、不触发登录限速，避免被后续用例干扰
const BLOCKING = ['security-regression-test.js', 'version-test.js', 'novels-test.js', 'market-test.js', 'stats-test.js', 'wall-test.js', 'invite-code-test.js', 'admin-plus-test.js', 'speed-duel-test.js', 'chalk-test.js', 'xmas-test.js', 'new-year-test.js'];
const INFO_ONLY = ['socket-test.js', 'auth-test.js'];   // socket: 历史语义漂移; auth: 触发限速放最后
const PORT = process.env.SMOKE_PORT || '3100';

(async () => {
  // 隔离副本: 复制代码但排除 node_modules(共享)与线上数据
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orange-smoke-'));
  for (const f of fs.readdirSync(ROOT)) {
    if (['node_modules', '.git', 'backups', 'night-outputs', 'lobster-workspace'].includes(f)) continue;
    const src = path.join(ROOT, f);
    if (fs.statSync(src).isDirectory()) continue; // 只带入口文件足够
    try { fs.copyFileSync(src, path.join(tmp, f)); } catch (e) {}
  }
  fs.cpSync(path.join(ROOT, 'public'), path.join(tmp, 'public'), { recursive: true });
  /* [2026-12-30 补漏] public 里有 gitignore 但磁盘上真实存在的用户内容目录
     (avatars/uploads/stickers/list-icons，本机实测 9 个文件约 1MB)。
     cpSync 会把它们整份搬进冒烟目录——测试里任何按名字/路径删文件的用例
     都可能作用到真实用户作品上，且每次冒烟都在复制同学照片。
     这里直接删掉副本；服务端启动时会自动 mkdir 空目录，不影响运行。 */
  for (const d of ['uploads', 'avatars', 'stickers', 'list-icons', 'night-outputs']) {
    try { fs.rmSync(path.join(tmp, 'public', d), { recursive: true, force: true }); } catch (e) {}
  }
  fs.cpSync(path.join(ROOT, 'tests'), path.join(tmp, 'tests'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(tmp, 'node_modules'));
  /* fresh 状态文件：必须无条件覆盖。
     [2026-12-28 修复] 原来写的是 `if (!fs.existsSync(...))`，但上面的复制循环已经把
     仓库里的 data.json / lobster.json 一起搬进来了（注释本意是"排除线上数据"），
     于是"隔离冒烟"实际跑在真实数据副本上：测试号会写进同学数据、且用例之间
     互相影响（那次 novels-test 的 /admin2 提权就因此在不同批次结果不一致）。

     [2026-12-30 补漏] 上面那次只堵了 5 个文件，而仓库根目录有 30+ 个数据 json
     同样被复制进来：egg-bird.json 里就有真实同学名（mac / 屈奕辰 / 6号。/ 51号），
     food.json / garden.json / intel.json / quiz.json / links.json 等同理。
     本轮新增蛋鸟换装用例时才暴露：断言拿到的是真实存档而不是空库，
     /admin2 的回复也被前序测试残留的 socket 串扰掩盖。
     所以改成「先删光所有数据 json，再显式写 FRESH」——白名单式清空，
     以后再多人加多少数据文件都不会漏。loadX() 全部有 catch 兜底返空值，
     文件不存在是正常路径，不会报错。 */
  for (const f of fs.readdirSync(tmp)) {
    if (!f.endsWith('.json')) continue;
    if (f === 'package.json' || f === 'package-lock.json') continue;
    try { fs.rmSync(path.join(tmp, f)); } catch (e) {}
  }
  const FRESH = {
    'data.json': { users: {}, channels: [], histories: {}, tokens: {} },
    'state.json': { users: {}, channels: [], histories: {} },
    'lobster.json': { balances: {} },
    'money-ledger.json': {},
    'writings.json': [],
    'gala-rsvp.json': {},          // 晚会报名：新模块，首轮就要空库
    'egg-bird.json': { birds: {} }, // 换装用例依赖"除测试号外无人养鸟"
    /* [2026-12-30] bounties.json 是 gitignore 的线上文件，冒烟从来不会生成它，
       于是「文件存在 → JSON.parse 成功 → 走 return d」这条主路径一次也没被跑到。
       本轮就在这一行发现必崩 bug（const d 在 try 块内、块外 return d →
       ReferenceError，loadBounties() 模块加载即调，等于下次重启直接起不来）。
       这里显式写一个空数组，让「文件存在」和「文件不存在」两条路都有覆盖。 */
    'bounties.json': [],
  };
  for (const [name, body] of Object.entries(FRESH)) fs.writeFileSync(path.join(tmp, name), JSON.stringify(body));

  /* [2026-12-30 修复] 这里原本用 'w' 打开：只能写，所以下面看门狗里的 readSync
     必然抛 EBADF 把整个冒烟进程带崩（本轮加「带数据重启自检」时才撞上，
     表现为“套件全绿但 exit 0 前栈挂”——一个用来帮诊断的定时器自己成了故障）。
     改 'w+' 使其可读，并给读加兜底。 */
  const log = fs.openSync(path.join(tmp, 'server.log'), 'w+');
  const server = spawn(process.execPath, ['server.js'], {
    cwd: tmp, stdio: ['ignore', log, log],
    env: { ...process.env, SMOKE: '1', NO_COLOR: '1', PORT, CHALK_STROKE_MS: process.env.CHALK_STROKE_MS || '40' },
  });
  const cleanup = (code) => {
    try { server.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    process.exit(code);
  };
  /* [2026-12-30 修复] 看门狗从不清除：服务正常起来后它仍然会在第 30 秒乱报
     “30s 没起来”并把进程打挂。现在就绪后立即 clearTimeout。 */
  let watchdogFired = false;
  const watchdog = setTimeout(() => {
    watchdogFired = true;
    console.error('!! 服务 30s 没起来');
    try { const b = Buffer.alloc(4000); fs.readSync(log, b, 0, 4000, 0); console.error(b.toString().slice(-1500)); } catch (e) {}
  }, 30000);
  watchdog.unref();

  // 等端口就绪
  const http = require('http');
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 500));
    up = await new Promise((resolve) => {
      const req = http.get(`http://localhost:${PORT}/api/verify`, () => resolve(true));
      req.on('error', () => resolve(false));
      req.setTimeout(800, () => { req.destroy(); resolve(false); });
    });
  }
  if (!up) {
    const buf = Buffer.alloc(6000);
    fs.readSync(log, buf, 0, 6000, 0);
    console.error('!! 冒烟服务启动失败，日志尾部:\n' + buf.toString().slice(-3000));
    cleanup(1);
  }
  console.log(`✅ 冒烟实例已就绪 (port ${PORT}, 数据目录: ${tmp})`);
  /* [2026-12-30] 就绪后必须拆掉看门狗，否则它在套件跑到第 30 秒时误报“没起来”。 */
  clearTimeout(watchdog);

  let failed = 0;
  for (const t of BLOCKING.concat(INFO_ONLY)) {
    console.log(`\n──── ${t} ────`);
    try {
      const out = execSync(`node tests/${t}`, { cwd: tmp, encoding: 'utf8', timeout: 120000, env: { ...process.env, SMOKE_PORT: PORT } });
      console.log(out.trim().split('\n').slice(-3).join('\n'));
      const m = out.match(/(\d+)\/(\d+) 通过/);
      if (m && m[1] !== m[2] && !INFO_ONLY.includes(t)) failed++;
      if (INFO_ONLY.includes(t) && /通过 =====/.test(out)) {
        const m = out.match(/(\d+)\/(\d+) 通过/);
        console.log(`ℹ️ ${t} 参考结果 ${m ? m[1] + '/' + m[2] : '?'} (不阻塞)`);
      }
    } catch (e) {
      if (INFO_ONLY.includes(t)) { console.log(`ℹ️ ${t} 部分失败(参考，不阻塞)`); continue; }
      failed++;
      // 失败时打印全部 ✘ 行，别只给尾巴——否则「几项失败」根本看不出是哪几项
      const out = (e.stdout || e.stderr || e.message || '').toString();
      const lines = out.split('\n');
      const marks = lines.filter((l) => /^(✘|❌)/.test(l));
      console.error(`❌ ${t} 未通过`);
      if (marks.length) console.error('   失败项:\n' + marks.map((l) => '   ' + l).join('\n'));
      else console.error(lines.slice(-8).join('\n'));
    }
  }
  /* ============ [2026-12-30] 带数据重启自检 ============
     冒烟只测「空库冷启动」，但线上真实跑的是「有数据后重启」：
     loadX() 的 JSON.parse 成功分支、字段迁移、模块级的读文件逻辑，
     都只在第二条路上执行。本轮那个悬赏必崩 bug 就属于这类——
     全新部署不触发，发过一条悬赏后的首次重启才触发，
     只看冷启动冒烟永远是绿的。
     这里在所有用例跑完后，用同一份（已被写脏的）数据目录再起一次服务：
     只要哪个 router 在「带数据加载」时报错，就会在这里暴露。 */
  {
    const alive = await new Promise((resolve) => {
      const rq = http.get(`http://localhost:${PORT}/api/verify`, () => resolve(true));
      rq.on('error', () => resolve(false));
      rq.setTimeout(800, () => { rq.destroy(); resolve(false); });
    });
    if (!alive) {
      console.error('\n❌ 重启自检跳过：原实例已不在（前序用例把服务弄挂了，这本身就是要抦的问题）');
      failed++;
    } else {
      const dataFiles = fs.readdirSync(tmp).filter((f) => f.endsWith('.json') && f !== 'package.json' && f !== 'package-lock.json');
      /* [2026-12-30] 重启前先往历史里掺脏记录。
         原因：server.js 的启动迁移原来对脏数据零宽容——一条缺 time 的历史
         就在 require 阶段 TypeError（m.time.toString），pm2 进无限重启失败，全站挂。
         而冒烟自己写出的数据永远是「干净形状」，测不到这种存量脏数据。
         不修好这个容错的话，下面这段会让重启自检变成假失败。 */
      try {
        const dp = path.join(tmp, 'data.json');
        const st = JSON.parse(fs.readFileSync(dp, 'utf8'));
        st.histories = st.histories || {};
        const ch = (st.channels || []).filter((c) => typeof c === 'string')[0] || '日常';
        st.histories[ch] = (st.histories[ch] || []).concat([{}, { time: 'oops' }, null, 'a string']);
        st.channels = Array.from(new Set((st.channels || []).concat([ch])));
        fs.writeFileSync(dp, JSON.stringify(st));
        console.log(`\n──── 带数据重启自检 (${dataFiles.length} 个数据文件 + 掺入 4 条脏历史记录) ────`);
      } catch (e) {
        console.log(`\n──── 带数据重启自检 (${dataFiles.length} 个数据文件，脏记录注入失败: ${e.message}) ────`);
      }
      try { server.kill('SIGKILL'); } catch (e) {}
      await new Promise((r) => setTimeout(r, 1200));
      const log2 = fs.openSync(path.join(tmp, 'server-restart.log'), 'w+'); // 同样需可读，失败时要从这里取日志
      const PORT2 = String(Number(PORT) + 1);
      const again = spawn(process.execPath, ['server.js'], {
        cwd: tmp, stdio: ['ignore', log2, log2],
        env: { ...process.env, SMOKE: '1', NO_COLOR: '1', PORT: PORT2, CHALK_STROKE_MS: process.env.CHALK_STROKE_MS || '40' },
      });
      let up2 = false;
      for (let i = 0; i < 60 && !up2; i++) {
        await new Promise((r) => setTimeout(r, 500));
        up2 = await new Promise((resolve) => {
          const rq = http.get(`http://localhost:${PORT2}/api/verify`, () => resolve(true));
          rq.on('error', () => resolve(false));
          rq.setTimeout(800, () => { rq.destroy(); resolve(false); });
        });
      }
      if (up2) {
        // 起来了还不够：确认读到了真数据（版本接口活着即可证明路由层未被重启异常干掉）
        const vok = await new Promise((resolve) => {
          const rq = http.get(`http://localhost:${PORT2}/api/version`, (res) => { let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve(res.statusCode === 200)); });
          rq.on('error', () => resolve(false));
          rq.setTimeout(1500, () => { rq.destroy(); resolve(false); });
        });
        console.log(vok
          ? `✅ 带数据重启成功 (port ${PORT2})：${dataFiles.length} 个数据文件 + 4 条脏历史记录全部过加载（脏数据不阻断启动）`
          : '❌ 重启后 /api/version 不响应（启动迁移或路由注册有问题）');
        if (!vok) failed++;

        /* [2026-12-30] “能起来”不等于“完好”。
           center.js 给每个 router 包了 try/catch，所以模块加载中途报错时
           服务照常监听，只是后半截路由没注册（表现为 404）——属于静默部分失效。
           实测：线上 intel-router 那个作域 bug 在 bounties.json 存在时，
           会打印「❌ [情报局] 挂载失败: d is not defined」，
           而 10 个 /api/bounty/* 接口直接变 404，但聊天主功能完全正常。
           所以重启自检必须：1) 把“挂载失败”当日志当错误；2) 抽查路由存在性。 */
        const restartLog = (() => { try { const b = Buffer.alloc(200000); const n = fs.readSync(log2, b, 0, 200000, 0); return b.toString('utf8', 0, n); } catch (e) { return ''; } })();
        const mountFails = restartLog.split('\n').filter((l) => /挂载失败|模块挂载失败/.test(l));
        if (mountFails.length) {
          console.error('❌ 重启后有模块挂载失败（路由会静默缺失）:\n' + mountFails.map((l) => '   ' + l.trim()).join('\n'));
          failed++;
        } else console.log('✔ 重启日志无“挂载失败”（各模块完整注册）');

        const codeOf = (p) => new Promise((resolve) => {
          const rq = http.get(`http://localhost:${PORT2}${p}`, (res) => { res.resume(); resolve(res.statusCode); });
          rq.on('error', () => resolve(0));
          rq.setTimeout(1500, () => { rq.destroy(); resolve(0); });
        });
        /* 只抽带数据才会挂接的路由：未登录给 401/403 算正常（路由存在），404 = 路由根本没注册 */
        /* 路径均为已注册的真路由（已核）。每个 router 至少一条，
           重点覆盖「模块加载中途崩 → 路由静默缺失」那种：
           - /api/bounty/list：intel-router（loadBounties 作用域 bug 会让它之后的路由 404）
           - /api/posts：legacy-features-router「补丁块」（SEC TDZ 曾使整块静默不挂载）
           未登录回 401/403 算正常（路由在）；404 = 没注册。 */
        const probes = ['/api/bounty/list', '/api/intel/list', '/api/egg-bird/skins', '/api/writings', '/api/gala/status', '/api/posts', '/api/delta/whitelist'];
        for (const p of probes) {
          const c = await codeOf(p);
          if (c === 404) { console.error(`❌ ${p} 返回 404 → 该路由在带数据重启时没被注册（模块加载中断）`); failed++; }
          else console.log(`✔ ${p} → ${c}（路由已注册）`);
        }
      } else {
        const buf = Buffer.alloc(6000);
        try { fs.readSync(log2, buf, 0, 6000, 0); } catch (e) {}
        console.error(`❌ 带数据重启失败！这就是线上下次 pm2 restart 会遇到的情况：\n${buf.toString().slice(-2500)}`);
        failed++;
      }
      try { again.kill('SIGKILL'); } catch (e) {}
      await new Promise((r) => setTimeout(r, 300));
    }
  }

  console.log(failed === 0 ? '\n✅ 冒烟套件全部通过' : `\n❌ ${failed} 个用例未通过`);
  cleanup(failed === 0 ? 0 : 1);
})();
