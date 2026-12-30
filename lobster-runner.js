// ============ 龙虾任务运行器 (GLM 版) ============
const path = require('path');const SEC = require('./sec-hardening'); // [2026-12-30] 空库回退也必须空原型

const fs = require('fs');
const crypto = require('crypto');
const { execSync } = require('child_process');

const running = new Map();
const queue = [];
let currentTask = null;
const WORK_ROOT = process.env.LOBSTER_WORK_ROOT || path.join(__dirname, 'lobster-workspace');
if (!fs.existsSync(WORK_ROOT)) fs.mkdirSync(WORK_ROOT, { recursive: true });

function userWorkDir(userId) {
  const d = path.join(WORK_ROOT, String(userId));
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true });
  return d;
}

// ============ 安全检查 ============
const DANGEROUS_PATTERNS = [
  /\bsudo\b/, /\brm\s+-rf\s+\//, /\brm\s+-rf\s+~/, /\brmdir\b.*\//,
  /\bmkfs\b/, /\bdd\s+if=/, /\bchmod\s+777\s+\//, /\bchown\b.*\//,
  /\|\s*bash\b/, /\|\s*sh\b/, /\|\s*zsh\b/, /\beval\b/,
  /\bosascript\b/, /\bcrontab\b/, /\bsystemctl\b/, /\biptables\b/,
  /\bshutdown\b/, /\breboot\b/, /\binit\b/, /\bkillall\b/,
  />\s*\/dev\/sd/, />\s*\/dev\/nvme/,
];

function isDangerous(cmd) {
  for (const p of DANGEROUS_PATTERNS) {
    if (p.test(cmd)) return true;
  }
  return false;
}

const NETWORK_PATTERNS = [
  /\bcurl\b/, /\bwget\b/, /\bnpm\s+install\b/, /\bnpm\s+i\b/,
  /\byarn\s+add\b/, /\bpip\s+install\b/, /\bpip3\s+install\b/,
  /\bgit\s+clone\b/, /\bgit\s+fetch\b/, /\bgit\s+pull\b/,
  /\bapt[- ]get\b/, /\byum\s+install\b/, /\bdnf\s+install\b/,
  /\bpacman\s+-S\b/, /\bbrew\s+install\b/, /\bgo\s+get\b/,
  /\bcargo\s+install\b/, /\bgem\s+install\b/,
];

function isNetworkCommand(cmd) {
  for (const p of NETWORK_PATTERNS) {
    if (p.test(cmd)) return true;
  }
  return false;
}

function isPathSafe(filePath, workDir) {
  const resolved = path.resolve(workDir, filePath);
  const rel = path.relative(workDir, resolved);
  return !rel.startsWith('..') && !path.isAbsolute(rel);
}

// ============ 工具执行 ============
async function runTool(toolName, args, workDir, opts) {
  if (toolName === 'run_command') {
    const cmd = String(args.cmd || '').trim();
    if (!cmd) return 'Error: empty command';
    if (isDangerous(cmd)) return 'BLOCKED: dangerous command detected';
    try {
      const out = execSync(cmd, {
        cwd: workDir, timeout: 30000, maxBuffer: 1024 * 512,
        env: { ...process.env, HOME: workDir },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      return out.toString().slice(0, 8000) || '(no output)';
    } catch (e) {
      const stderr = e.stderr ? e.stderr.toString() : '';
      const stdout = e.stdout ? e.stdout.toString() : '';
      return ('EXIT ' + (e.status || '?') + '\n' + stdout + stderr).slice(0, 8000);
    }
  }
  if (toolName === 'write_file') {
    const fp = String(args.path || '');
    if (!isPathSafe(fp, workDir)) return 'BLOCKED: path traversal detected';
    const full = path.resolve(workDir, fp);
    const dir = path.dirname(full);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(full, String(args.content || ''), 'utf8');
    return 'OK: wrote ' + fp;
  }
  if (toolName === 'read_file') {
    const fp = String(args.path || '');
    if (!isPathSafe(fp, workDir)) return 'BLOCKED: path traversal detected';
    const full = path.resolve(workDir, fp);
    if (!fs.existsSync(full)) return 'Error: file not found: ' + fp;
    return fs.readFileSync(full, 'utf8').slice(0, 8000);
  }
  if (toolName === 'list_files') {
    const dir = String(args.path || '.');
    if (!isPathSafe(dir, workDir)) return 'BLOCKED: path traversal detected';
    const full = path.resolve(workDir, dir);
    if (!fs.existsSync(full)) return 'Error: directory not found';
    try {
      const entries = fs.readdirSync(full, { withFileTypes: true });
      return entries.map(e => (e.isDirectory() ? '[DIR] ' : '[FILE] ') + e.name).join('\n') || '(empty)';
    } catch (e) { return 'Error: ' + e.message; }
  }
  return 'Error: unknown tool ' + toolName;
}

// ============ AI Agent 循环 ============
const SYSTEM_PROMPT = `你是一个代码助手"龙虾"，在沙箱环境中帮用户完成任务。
可用工具（用 JSON 格式调用）：
- {"tool":"run_command","args":{"cmd":"..."}}  执行 shell 命令
- {"tool":"write_file","args":{"path":"...","content":"..."}}  写文件
- {"tool":"read_file","args":{"path":"..."}}  读文件
- {"tool":"list_files","args":{"path":"..."}}  列目录

规则：
1. 每次只输出一个工具调用 JSON，放在 <TOOL_CALL>...</TOOL_CALL> 标签内
2. 等待工具返回结果后再决定下一步
3. 任务完成时，直接输出最终结果文本（不含 TOOL_CALL 标签）
4. 工作目录是当前用户的专属沙箱，可自由读写
5. 不要尝试访问沙箱外的路径或执行危险命令`;

async function runTask(task, ctx, entry, workDir, opts) {
  const callAI = ctx.callAI;
  const config = ctx.config;
  const maxSteps = opts.maxSteps || 20;
  let totalTokens = 0;
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    { role: 'user', content: task },
  ];

  for (let step = 0; step < maxSteps; step++) {
    let reply;
    try {
      reply = await callAI(config.AI1.url, config.AI1.model, messages, 4096);
    } catch (e) {
      return SEC.deepNull({ tokens: totalTokens, error: 'AI call failed: ' + e.message });
    }
    // 估算 token (粗略: 字符数/2)
    totalTokens += Math.ceil((reply.length + messages.reduce((s,m)=>s+m.content.length,0)) / 2);

    // 检查是否有工具调用
    const toolMatch = reply.match(/<TOOL_CALL>([\s\S]*?)<\/TOOL_CALL>/i);
    if (!toolMatch) {
      // 没有工具调用 = 任务完成
      return { tokens: totalTokens, result: reply.trim() };
    }

    // 解析并执行工具
    let toolCall;
    try {
      toolCall = JSON.parse(toolMatch[1].trim());
    } catch (e) {
      messages.push({ role: 'assistant', content: reply });
      messages.push({ role: 'user', content: 'JSON parse error: ' + e.message + '. Please output valid JSON in <TOOL_CALL> tags.' });
      continue;
    }

    const toolName = toolCall.tool;
    const toolArgs = toolCall.args || {};

    // 联网审批
    if (toolName === 'run_command' && isNetworkCommand(toolArgs.cmd || '')) {
      if (opts.approveNetwork) {
        const approved = await opts.approveNetwork({ cmd: toolArgs.cmd });
        if (!approved) {
          messages.push({ role: 'assistant', content: reply });
          messages.push({ role: 'user', content: 'User denied network access for: ' + toolArgs.cmd + '. Please complete the task without network access or explain what you need.' });
          continue;
        }
      }
    }

    // 广播步骤
    const stepInfo = { type: 'tool_call', tool: toolName, args: toolArgs, step: step + 1 };
    if (opts.onStep) opts.onStep(stepInfo);

    // 执行工具
    const toolResult = await runTool(toolName, toolArgs, workDir, opts);

    messages.push({ role: 'assistant', content: reply });
    messages.push({ role: 'user', content: 'Tool result:\n' + toolResult });

    // 广播工具结果
    if (opts.onStep) opts.onStep({ type: 'tool_result', tool: toolName, result: toolResult.slice(0, 500), step: step + 1 });
  }

  return { tokens: totalTokens, result: 'Reached max steps (' + maxSteps + '). Last AI response included a tool call but no more steps allowed.' };
}

// ============ Express 路由 ============
module.exports = function setupLobsterRunner(app, ctx) {
  function auth(req, res, next) {
    const token = req.headers.authorization || req.query.token;
    const username = ctx.tokens[token];
    if (!username) return res.status(401).json({ ok: false, msg: '未登录' });
    req.username = username;
    req.user = ctx.state.users[username];
    next();
  }

  app.post('/api/lobster/run', auth, async (req, res) => {
    const task = String((req.body && req.body.task) || '').trim();
    if (!task) return res.status(400).json({ ok: false, msg: '任务不能为空' });
    if (task.length > 500) return res.status(400).json({ ok: false, msg: '任务太长' });
    const bal = ctx.getBalance(req.user.id);
    if (bal.oranges < 0) return res.status(403).json({ ok: false, msg: '欠账中，先还清债务再跑龙虾' });

    const taskId = 'lt-' + crypto.randomBytes(6).toString('hex');
    const entry = {
      taskId, userId: req.user.id, username: req.username, task,
      steps: [], tokens: 0, status: 'queued', clients: [],
      createdAt: Date.now(), startedAt: null, finishedAt: null, result: null,
    };
    running.set(taskId, entry);
    queue.push(taskId);
    if (!currentTask) runNext();
    res.json({ ok: true, taskId, position: queue.indexOf(taskId) + 1 });
  });

  app.get('/api/lobster/stream/:taskId', auth, (req, res) => {
    const entry = running.get(req.params.taskId);
    if (!entry) return res.status(404).json({ ok: false, msg: '任务不存在' });
    if (entry.userId !== req.user.id && !req.user.isSuperAdmin) {
      return res.status(403).json({ ok: false, msg: '无权查看' });
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    entry.steps.forEach(s => res.write('data: ' + JSON.stringify(s) + '\n\n'));
    res.write('data: ' + JSON.stringify({ type: 'status', status: entry.status, tokens: entry.tokens }) + '\n\n');
    if (entry.pendingApproval) {
      res.write('data: ' + JSON.stringify({ type: 'approval_request', kind: 'network', cmd: entry.pendingApproval.cmd }) + '\n\n');
    }
    if (entry.status === 'done' || entry.status === 'error') {
      res.write('data: ' + JSON.stringify({ type: 'finish', result: entry.result }) + '\n\n');
      return res.end();
    }
    const client = { res };
    entry.clients.push(client);
    const hb = setInterval(() => { try { res.write(': hb\n\n'); } catch (e) {} }, 15000);
    req.on('close', () => { clearInterval(hb); entry.clients = entry.clients.filter(c => c !== client); });
  });

  app.post('/api/lobster/approve/:taskId', auth, (req, res) => {
    const entry = running.get(req.params.taskId);
    if (!entry) return res.status(404).json({ ok: false, msg: '任务不存在' });
    if (entry.userId !== req.user.id && !req.user.isSuperAdmin) {
      return res.status(403).json({ ok: false, msg: '无权审批' });
    }
    if (!entry.pendingApproval) return res.status(400).json({ ok: false, msg: '当前没有待审批的请求' });
    const approve = !!(req.body && req.body.approve);
    entry.pendingApproval.resolve(approve);
    entry.pendingApproval = null;
    broadcast(entry, { type: 'approval_result', approved: approve });
    res.json({ ok: true });
  });

  app.get('/api/lobster/task/:taskId', auth, (req, res) => {
    const entry = running.get(req.params.taskId);
    if (!entry) return res.status(404).json({ ok: false });
    if (entry.userId !== req.user.id && !req.user.isSuperAdmin) return res.status(403).json({ ok: false });
    res.json({ ok: true, taskId: entry.taskId, status: entry.status, steps: entry.steps, tokens: entry.tokens, result: entry.result });
  });

  function broadcast(entry, msg) {
    entry.clients.forEach(c => { try { c.res.write('data: ' + JSON.stringify(msg) + '\n\n'); } catch (e) {} });
  }

  function finishTask(entry, status, result) {
    entry.status = status;
    entry.result = result;
    entry.finishedAt = Date.now();
    broadcast(entry, { type: 'finish', result });
    entry.clients.forEach(c => { try { c.res.end(); } catch (e) {} });
    entry.clients = [];
  }

  async function runNext() {
    if (queue.length === 0) { currentTask = null; return; }
    const taskId = queue.shift();
    const entry = running.get(taskId);
    if (!entry) return runNext();
    currentTask = taskId;
    entry.status = 'running';
    entry.startedAt = Date.now();
    broadcast(entry, { type: 'status', status: 'running' });
    const workDir = userWorkDir(entry.userId);
    console.log('[龙虾] 开始 ' + taskId + ' 用户 ' + entry.username + '：' + entry.task);
    try {
      // 自动批准任务执行（跳过前端审批）
      broadcast(entry, { type: 'status', status: 'running', msg: '开始执行任务...' });

      const result = await runTask(entry.task, ctx, entry, workDir, {
        autoApprove: true, maxSteps: 20, maxTokens: 500000,
        onStep: (s) => { entry.steps.push(s); broadcast(entry, { type: 'step', step: s }); },
        approveNetwork: ({ cmd }) => new Promise((resolve) => {
          entry.pendingApproval = { cmd, resolve, timer: null };
          broadcast(entry, { type: 'approval_request', kind: 'network', cmd });
          console.log('[龙虾] 联网审批请求 ' + entry.username + '：' + cmd.slice(0, 100));
          entry.pendingApproval.timer = setTimeout(() => {
            if (entry.pendingApproval && entry.pendingApproval.resolve === resolve) {
              entry.pendingApproval = null;
              broadcast(entry, { type: 'approval_result', approved: false, timeout: true });
              resolve(false);
            }
          }, 10 * 60 * 1000);
        }),
      });

      const used = result.tokens || 0;
      const charged = Math.max(1, Math.ceil(used / 100));
      if (ctx.deductOrange) {
        ctx.deductOrange(entry.userId, charged);
      } else {
        const bal = ctx.getBalance(entry.userId);
        bal.oranges -= charged;
        ctx.saveLobster(ctx.lobsterData);
      }
      const balAfter = ctx.getBalance(entry.userId);
      balAfter.totalSpent = (balAfter.totalSpent || 0) + charged;
      entry.tokens = used;
      ctx.saveLobster(ctx.lobsterData);

      if (result.error) {
        finishTask(entry, 'error', result.error);
      } else {
        finishTask(entry, 'done', result.result);
      }
      console.log('[龙虾] 完成 ' + taskId + ' tokens=' + used + ' 扣🍊=' + charged);
    } catch (e) {
      console.error('[龙虾] 错误 ' + taskId + ': ' + e.message);
      finishTask(entry, 'error', e.message);
    }
    runNext();
  }
};
