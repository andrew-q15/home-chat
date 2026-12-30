const path = require('path');
const SEC = require('./sec-hardening'); // [2026-12-29] 深空原型化数据加载
const express = require('express');
const crypto = require('crypto');

module.exports = function setupMarket(app, ctx) {
  const { tokens, state, foodData, saveFood, getBalance, saveLobster, lobsterData, addBoundOrange } = ctx;
  
  // 全局交易行数据：必须落盘，否则重启后「已扣食材、货架没了」
  const FOOD_MARKET_FILE = path.join(__dirname, 'food-market.json');
  function loadFoodMarket() {
    try { const d = SEC.deepNull(JSON.parse(fs.readFileSync(FOOD_MARKET_FILE, 'utf8'))); return Array.isArray(d) ? d : []; }
    catch (e) { return SEC.deepNull([]); }
  }
  function saveFoodMarket() {
    try { fs.writeFileSync(FOOD_MARKET_FILE, JSON.stringify(foodMarket, null, 2)); } catch (e) {}
  }
  let foodMarket = loadFoodMarket();

  // 获取货架
  app.get('/api/food/market', (req, res) => {
    res.json({ ok: true, market: foodMarket });
  });

  // 上架
  app.post('/api/food/market/sell', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false });
    const user = state.users[username];
    const { emoji, price } = req.body || {};
    const p = Number(price);
    
    // [2026-12-29] emoji 用户可控 → 用 hasOwnProperty 显式判定，杜绝原型/继承值当作库存
    if (!foodData.inventory[user.id] ||
        !Object.prototype.hasOwnProperty.call(foodData.inventory[user.id], emoji) ||
        !(Number(foodData.inventory[user.id][emoji]) > 0)) {
      return res.json({ ok: false, msg: '你没有这个食材' });
    }
    if (isNaN(p) || p <= 0) return res.json({ ok: false, msg: '价格不合法' });

    // 扣除食材
    foodData.inventory[user.id][emoji]--;
    if (foodData.inventory[user.id][emoji] <= 0) delete foodData.inventory[user.id][emoji];
    saveFood(foodData);

    // 推入货架
    foodMarket.push({
      id: 'fm-' + crypto.randomBytes(4).toString('hex'),
      sellerId: user.id,
      sellerName: user.displayName || username,
      emoji,
      price: p,
      time: Date.now()
    });
    saveFoodMarket();
    res.json({ ok: true });
  });

  // 购买
  app.post('/api/food/market/buy', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false });
    const user = state.users[username];
    const { itemId } = req.body || {};

    const idx = foodMarket.findIndex(i => i.id === itemId);
    if (idx === -1) return res.json({ ok: false, msg: '已经被买走啦' });
    const item = foodMarket[idx];

    if (item.sellerId === user.id) return res.json({ ok: false, msg: '不能买自己的' });

    const buyerBal = getBalance(user.id);
    if (buyerBal.oranges < item.price) return res.json({ ok: false, msg: '橘子不够' });

    // 扣钱加食材
    buyerBal.oranges -= item.price;
    if (!foodData.inventory[user.id]) foodData.inventory[user.id] = SEC.nullDict();
    foodData.inventory[user.id][item.emoji] = (foodData.inventory[user.id][item.emoji] || 0) + 1;
    
    // 卖家收钱
    const sellerBal = getBalance(item.sellerId);
    sellerBal.oranges += item.price;

    saveLobster(lobsterData);
    saveFood(foodData);

    foodMarket.splice(idx, 1);
    saveFoodMarket();
    res.json({ ok: true });
  });

  // 系统回收
  app.post('/api/food/market/recycle', (req, res) => {
    const username = tokens[req.headers.authorization];
    if (!username) return res.status(401).json({ ok: false });
    const user = state.users[username];
    const { emoji } = req.body || {};

    if (!foodData.inventory[user.id] || !foodData.inventory[user.id][emoji]) return res.json({ ok: false, msg: '库存不足' });

    const prices = {
      '🥩': 12, '🐟': 18, '🍫': 14, '🦞': 25, '🍖': 25,
      '🍗': 6, '🍤': 7, '🥓': 6, '🍜': 5, '🥤': 6, '🧋': 4,
      '🥦': 5, '🍄': 5, '🍪': 4, '🌽': 3, '🥚': 2, '🧅': 2,
      '🥒': 2, '🥔': 2, '🥬': 1, '🌿': 1, '🫚': 0
    };
    // [2026-12-29 安全加固] prices 是本文件里的普通字面量对象(不经 deepNull),
    //   emoji 来自请求体: prices['constructor'] 会取到 Object 构造函数,
    //   `|| 1` 判空失效, 随后 bal.oranges += 函数 → NaN，余额被永久毒化。
    //   同时余额原本是 `bal.oranges += earn` 直接改总额, 绕开绑定/非绑定双轨口径。
    if (!Object.prototype.hasOwnProperty.call(prices, emoji)) return res.json({ ok: false, msg: '未知食材' });
    const earn = Number(prices[emoji]);
    if (!Number.isFinite(earn) || earn < 0 || earn > 1000) return res.json({ ok: false, msg: '价格不合法' });

    foodData.inventory[user.id][emoji]--;
    if (foodData.inventory[user.id][emoji] <= 0) delete foodData.inventory[user.id][emoji];
    
    const bal = getBalance(user.id);
    if (earn > 0) addBoundOrange(user.id, earn);
    saveLobster(lobsterData);
    saveFood(foodData);

    res.json({ ok: true, earned: earn });
  });

  console.log('[市场] 食材交易行独立挂载成功');
};
