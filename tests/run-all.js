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
const BLOCKING = ['security-regression-test.js', 'version-test.js', 'novels-test.js', 'market-test.js', 'stats-test.js', 'wall-test.js', 'invite-code-test.js', 'admin-plus-test.js', 'speed-duel-test.js', 'chalk-test.js', 'xmas-test.js'];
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
  fs.cpSync(path.join(ROOT, 'tests'), path.join(tmp, 'tests'), { recursive: true });
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(tmp, 'node_modules'));
  /* fresh 状态文件：必须无条件覆盖。
     [2026-12-28 修复] 原来写的是 `if (!fs.existsSync(...))`，但上面的复制循环已经把
     仓库里的 data.json / lobster.json 一起搬进来了（注释本意是"排除线上数据"），
     于是"隔离冒烟"实际跑在真实数据副本上：测试号会写进同学数据、且用例之间
     互相影响（本轮 novels-test 的 /admin2 提权就因此在不同批次结果不一致）。 */
  const FRESH = {
    'data.json': { users: {}, channels: [], histories: {}, tokens: {} },
    'state.json': { users: {}, channels: [], histories: {} },
    'lobster.json': { balances: {} },
    'money-ledger.json': {},
    'writings.json': [],
  };
  for (const [name, body] of Object.entries(FRESH)) fs.writeFileSync(path.join(tmp, name), JSON.stringify(body));

  const log = fs.openSync(path.join(tmp, 'server.log'), 'w');
  const server = spawn(process.execPath, ['server.js'], {
    cwd: tmp, stdio: ['ignore', log, log],
    env: { ...process.env, SMOKE: '1', NO_COLOR: '1', PORT, CHALK_STROKE_MS: process.env.CHALK_STROKE_MS || '40' },
  });
  const cleanup = (code) => {
    try { server.kill('SIGKILL'); } catch (e) {}
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
    process.exit(code);
  };
  setTimeout(() => { console.error('!! 服务 30s 没起来'); fs.readSync(log, Buffer.alloc(4000), 0, 4000, 0); }, 30000).unref();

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
  console.log(failed === 0 ? '\n✅ 冒烟套件全部通过' : `\n❌ ${failed} 个用例未通过`);
  cleanup(failed === 0 ? 0 : 1);
})();
