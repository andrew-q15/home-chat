// ============ 所有配置集中在这里 ============
require('./atomic-fs'); // .json 写入统一走原子替换，防撕裂与并发覆盖

// ---- 载入同目录 .env（无依赖，pm2 / node server.js / watchdog 重启都能读到）----
// 已存在的环境变量优先，不会被 .env 覆盖。
(() => {
  try {
    const fs = require('fs'), path = require('path');
    const f = path.join(__dirname, '.env');
    if (!fs.existsSync(f)) return;
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      if (process.env[m[1]] === undefined) {
        process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
      }
    }
  } catch (e) { /* .env 缺失或异常时忽略，走空值降级 */ }
})();

module.exports = {
  // ---- 双 AI ----
  AI1: {
    name: 'AI-1',
    // 智谱 AI GLM-4.7-Flash（免费、速度快）
    url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    model: 'glm-4-flash',
    // 密钥放在 .env（已 gitignore），服务器上同样建一份；缺失时 callAI 会自动不带 Authorization
    apiKey: process.env.ZHIPU_API_KEY || '',
  },
  AI2: {
    name: 'AI-2',
    // Windows 上的 LM Studio（保留原配置，离线时自动跳过链式对话）
    url: 'http://192.168.1.254:1235/v1/chat/completions',
    model: 'prism-ml/bonsai-27b',
  },
  // ---- AI 行为参数 ----
  AI: {
    tokensCheck: 600,
    tokensChat: 400,
    delayBetween: 800,
    fetchTimeout: 90000,
    maxRounds: 5,
    triggerEvery: 3,
  },
  // ---- 硬件设备 API ----
  DEVICE_API_KEY: process.env.DEVICE_API_KEY || '',
  // ---- Tailscale 外网访问 ----
  TS_API_TOKEN: process.env.TS_API_TOKEN || '',
};
