#!/usr/bin/env node
'use strict';
/* ============================================================
   路由清单生成器（给 probe 用，也给 CI/审计用）
   静态扫描源码里的 app.get/post/put/delete 与 socket.on/服务端 emit，
   输出 tools/route-inventory.json —— 这样探测器的覆盖面是「代码里真实存在的路由」，
   不是我凭记忆手写的列表；新增路由会自动进入探测范围。

   用法: node tools/gen-route-inventory.js
   ============================================================ */
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'route-inventory.json');

// 跳过的文件：历史备份、旧副本、测试自身
const SKIP = /(\.bak|server-check\.js|node_modules|^probe)/;

function sourceFiles() {
  const out = [];
  for (const f of fs.readdirSync(ROOT)) {
    if (!f.endsWith('.js') || SKIP.test(f)) continue;
    out.push(f);
  }
  return out;
}

const ROUTE_RE = /app\s*\.\s*(get|post|put|delete|patch)\s*\(\s*(['"`])(\/[^'"`]*)\2/g;
const SOCKET_RE = /socket\s*\.\s*on\s*\(\s*(['"])([a-z0-9_]+)\1/gi;
const EMIT_RE = /\.emit\s*\(\s*(['"])([a-z0-9_]+)\1/gi;

function main() {
  const http = {};       // "METHOD /path" -> file
  const sockets = {};    // event -> file
  const emits = {};      // event -> file

  for (const f of sourceFiles()) {
    const src = fs.readFileSync(path.join(ROOT, f), 'utf8');
    let m;
    ROUTE_RE.lastIndex = 0;
    while ((m = ROUTE_RE.exec(src))) {
      const method = m[1].toLowerCase();
      let route = m[3];
      if (method === 'use' || !route) continue;
      http[method.toUpperCase() + ' ' + route] = f;
    }
    SOCKET_RE.lastIndex = 0;
    while ((m = SOCKET_RE.exec(src))) sockets[m[2]] = f;
    EMIT_RE.lastIndex = 0;
    while ((m = EMIT_RE.exec(src))) emits[m[2]] = f;
  }

  const pages = fs.readdirSync(path.join(ROOT, 'public'))
    .filter((f) => /\.html$/i.test(f) && !/\.bak/.test(f))
    .sort();

  const inv = {
    generatedAt: 'deterministic', // 不写时间戳：否则每次跑都弄脏 git
    counts: { http: Object.keys(http).length, socketIn: Object.keys(sockets).length, socketOut: Object.keys(emits).length, pages: pages.length },
    http, sockets, emits, pages,
  };
  fs.writeFileSync(OUT, JSON.stringify(inv, null, 1));
  console.log('路由清单: HTTP ' + inv.counts.http + ' 条, socket 入 ' + inv.counts.socketIn +
    ' 事件, 出 ' + inv.counts.socketOut + ' 事件, 页面 ' + inv.counts.pages + ' 个');
  console.log('写入 ' + OUT);
}
main();
