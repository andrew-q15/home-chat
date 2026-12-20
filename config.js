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
  // ============ 橘子AI（原 AI-1 / AI-2 合并为一位）============
  // 全部使用智谱【永久免费】模型，不碰任何计费 API：
  //   文本 glm-4-flash（实测可用）/ glm-4.7-flash / glm-4.5-flash
  //   视觉 glm-4.6v-flash / glm-4v-flash
  // 模型名不带 flash 会被 server.js 的 free-model 守卫直接拒掉，防误配扣费。
  ORANGE: {
    name: '橘子AI',
    url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions',
    // 默认 glm-4-flash（实测可用）；设 ZHIPU_MODEL=glm-4.7-flash 可切更强免费档
    model: process.env.ZHIPU_MODEL || 'glm-4-flash',
    fallbackModels: ['glm-4.7-flash', 'glm-4.5-flash'],
    // 密钥放在 .env（已 gitignore），服务器上同样建一份；缺失时 callAI 会自动不带 Authorization
    apiKey: process.env.ZHIPU_API_KEY || '',
    vision: {
      model: 'glm-4.6v-flash',
      fallbackModels: ['glm-4v-flash'],
    },
  },
};

// ---- 向后兼容别名：大量旧路由写的是 config.AI1.xxx / config.AI2.xxx ----
// 它们现在都指向同一位「橘子AI」，只是模型默认值不同（文本 / 视觉）。
(function compat() {
  const O = module.exports.ORANGE;
  module.exports.AI1 = { name: O.name, url: O.url, model: O.model, fallbackModels: O.fallbackModels, apiKey: O.apiKey };
  module.exports.AI2 = {
    name: O.name, url: O.url, vision: true,
    model: O.vision.model, fallbackModels: O.vision.fallbackModels, apiKey: O.apiKey,
  };
})();

// ---- AI 行为参数 ----
module.exports.AI = {
  tokensCheck: 600,
  tokensChat: 400,
  delayBetween: 800,
  // 云端免费模型秒级响应，不再需要 90s；1305 拥堵重试留给降级链
  fetchTimeout: 30000,
  maxRounds: 1,
  triggerEvery: 3,
};

// ---- 硬件设备 API / Tailscale ----
module.exports.DEVICE_API_KEY = process.env.DEVICE_API_KEY || '';
module.exports.TS_API_TOKEN = process.env.TS_API_TOKEN || '';

