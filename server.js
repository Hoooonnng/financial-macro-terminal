/**
 * server.js - Node.js Express Backend Proxy Server
 */

const express = require('express');
const axios = require('axios');
const path = require('path');
const crypto = require('crypto');

// 【2026-10-17】改用 dotenv 載入 .env（取代手寫解析器）；無 .env 時靜默跳過
try { require('dotenv').config(); } catch (err) { /* 靜默容錯 */ }

const app = express();
const PORT = process.env.PORT || 3000; // 【2026-11-16 P2】平台（Render）以 PORT 環境變數指定埠

// 【2026-12-30 安全修復】Render 在反向代理之後，信任一層代理讓 req.ip 為真實來源 IP（rate limit 用）
app.set('trust proxy', 1);

// 【2026-12-30 安全修復】簡易 per-IP rate limit（記憶體版，無新依賴）：
// 公開 GET 代理端點 120 次/分鐘/IP（前端輪詢 1 次/分鐘，餘裕充足）；
// watchlist 寫入 20 次/分鐘/IP。超限回 429，不打上游 API、不耗配額。
function makeRateLimiter(maxPerMinute, keyFn) {
  const hits = new Map(); // key -> { count, resetAt }
  return (req, res, next) => {
    const now = Date.now();
    if (hits.size > 5000) {
      for (const [k, rec] of hits) if (rec.resetAt <= now) hits.delete(k);
    }
    const key = keyFn ? keyFn(req) : (req.ip || 'unknown');
    let rec = hits.get(key);
    if (!rec || rec.resetAt <= now) {
      rec = { count: 0, resetAt: now + 60000 };
      hits.set(key, rec);
    }
    rec.count += 1;
    if (rec.count > maxPerMinute) {
      res.set('Retry-After', String(Math.ceil((rec.resetAt - now) / 1000)));
      return res.status(429).json({ error: 'rate_limited' });
    }
    next();
  };
}
// per-IP 限流＋全域上限後盾（分散 IP 濫用也封頂；自用流量遠低於全域上限）
const apiRateLimit = [makeRateLimiter(120), makeRateLimiter(600, () => 'global')];
const watchlistWriteRateLimit = [makeRateLimiter(20), makeRateLimiter(60, () => 'global')];

// 【2026-12-30 安全修復】ticker 格式校驗與總量上限：
// 前端是公開頁面、帶不了 secret（放進 JS 等於公開），watchlist 寫入無法做真認證；
// 改以「格式校驗＋長度上限＋activeTickers 總量封頂＋rate limit」把濫用危害封頂，
// 背景輪詢本就有每輪 22 檔＋Finnhub 守門 50/分鐘，配額不會被打爆。
const TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;
const MAX_WATCHLIST = 40;
const MAX_ACTIVE_TICKERS = 40;
function sanitizeTickers(list) {
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_WATCHLIST) return null;
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') return null;
    const t = item.trim().toUpperCase();
    if (!TICKER_RE.test(t)) return null;
    if (!out.includes(t)) out.push(t);
  }
  return out.length > 0 ? out : null;
}

// 靜態檔案託管
// 【2026-10-17 安全修復】擋掉後端原始碼與敏感檔案，避免被當靜態資源公開下載
// 【2026-12-30 安全修復】改白名單：只公開前端需要的 index.html / styles.css / src/**，
// 其餘路徑（含 server.js、package.json、.env、編碼繞過的 ../）一律 404，不再整目錄公開。
const blockedStaticPaths = new Set([
  '/server.js', '/test-api.js', '/push.bat',
  '/package.json', '/package-lock.json', '/.env'
]);
app.use((req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') return next();
  let p = req.path.toLowerCase();
  try { p = decodeURIComponent(p); } catch (err) { return res.status(404).send('Not found'); }
  const isApiOrWebhook = p.startsWith('/api/') || p === '/webhook';
  if (isApiOrWebhook) return next();
  const allowed = p === '/' || p === '/index.html' || p === '/styles.css' || p.startsWith('/src/');
  if (!allowed || p.includes('..') || blockedStaticPaths.has(p) || p.endsWith('.env') || p.includes('/.git/')) {
    return res.status(404).send('Not found');
  }
  next();
});
app.use(express.static(path.join(__dirname)));

// 根據事件標題與指標判斷比較屬性 (CompareType)
function getCompareType(title, indicator) {
  const t = (title || "").toLowerCase();
  const ind = (indicator || "").toLowerCase();
  
  if (t.includes("nonfarm") || t.includes("non-farm") || t.includes("non farm") || t.includes("employment change") || t.includes("非農") || ind.includes("non farm") || ind.includes("nfp")) {
    return "higher-better";
  }
  if (t.includes("cpi") || t.includes("consumer price") || t.includes("消費者物價") || t.includes("通膨") || ind.includes("cpi") || ind.includes("inflation rate")) {
    return "lower-better";
  }
  if (t.includes("ppi") || t.includes("producer price") || t.includes("生產者物價") || ind.includes("ppi")) {
    return "lower-better";
  }
  if (t.includes("retail sales") || t.includes("零售銷售") || ind.includes("retail sales")) {
    return "higher-better";
  }
  if (t.includes("interest rate") || t.includes("fed") || t.includes("fomc") || ind.includes("interest rate") || ind.includes("fomc")) {
    return "equal-neutral";
  }
  if (t.includes("jobless claims") || t.includes("initial claims") || t.includes("失業金") || t.includes("初請") || ind.includes("claims")) {
    return "lower-better";
  }
  // 【2026-11-07 Argon #10】補齊缺席的三星指標多空方向（前後端共用同一份判定，避免結論分裂）
  if (t.includes("unemployment") || t.includes("失業率") || ind.includes("unemployment")) {
    return "lower-better";
  }
  if (t.includes("pce") || t.includes("personal consumption") || t.includes("個人消費支出")) {
    return "lower-better";
  }
  if (t.includes("gdp") || t.includes("gross domestic") || t.includes("國內生產總值")) {
    return "higher-better";
  }
  if (t.includes("pmi") || t.includes("purchasing managers")) {
    return "higher-better";
  }
  return "equal-neutral";
}

// 總經詞彙中英文對照翻譯字典
const translationDictionary = [
  { 
    key: "durable goods orders ex transportation mom", 
    title: "核心耐久財訂單月增率 (扣除運輸)", 
    desc: "扣除運輸部門後的耐久財訂單月度百分比變動，反映核心製造業訂單的健康狀況。" 
  },
  { 
    key: "average hourly earnings mom", 
    title: "平均每小時薪資月增率", 
    desc: "員工平均薪資的月度變動，是衡量薪資成本增加與工資通膨螺旋的領先指標。" 
  },
  { 
    key: "average hourly earnings yoy", 
    title: "平均每小時薪資年增率", 
    desc: "員工平均薪資的年度變動率，反映薪資增幅與就業市場緊俏度。" 
  },
  { 
    key: "michigan consumer sentiment final", 
    title: "密西根大學消費者信心指數終值", 
    desc: "密西根大學公佈的消費者信心終值，反映消費者對財務狀況與總體經濟的態度。" 
  },
  { 
    key: "michigan consumer sentiment prel", 
    title: "密西根大學消費者信心指數初值", 
    desc: "密西根大學消費者信心的初步評估值，因時效性高而常引起市場較大波動。" 
  },
  { 
    key: "michigan 5-year inflation expectations", 
    title: "密西根大學5年期通膨預期指數", 
    desc: "密西根大學針對消費者對未來5年通膨預期的調查指數。" 
  },
  { 
    key: "jobless claims 4-week average", 
    title: "初請失業金四周均值", 
    desc: "初請失業金人數的四週移動平均值，能有效平滑週與週之間的波動，更準確地反映就業市場趨勢。" 
  },
  { 
    key: "core pce price index mom", 
    title: "核心 PCE 物價指數月增率", 
    desc: "排除食品與能源後的個人消費支出物價月增率，為聯準會最看重的核心通膨指標。" 
  },
  { 
    key: "core pce price index yoy", 
    title: "核心 PCE 物價指數年增率", 
    desc: "排除食品與能源後的個人消費支出物價年增率，直接左右聯準會的中長期利率方針。" 
  },
  { 
    key: "durable goods orders mom", 
    title: "耐久財訂單月增率", 
    desc: "耐久財訂單月度百分比變動，反映製造業生產與擴張意願。" 
  },
  { 
    key: "durable goods orders yoy", 
    title: "耐久財訂單年增率", 
    desc: "耐久財訂單年度百分比變動。" 
  },
  { 
    key: "goods trade balance adv", 
    title: "商品貿易帳初值", 
    desc: "商品出口總額與進口總額的差額初值，赤字擴大對 GDP 會產生負面拖累。" 
  },
  { 
    key: "retail sales ex autos mom", 
    title: "核心零售銷售月增率 (扣除汽車)", 
    desc: "排除汽車銷售後的零售額月度變動率，更能反映核心消費支出趨勢。" 
  },
  { 
    key: "existing home sales mom", 
    title: "成屋銷售月增率", 
    desc: "成屋銷售總數的月度百分比變動。" 
  },
  { 
    key: "existing home sales yoy", 
    title: "成屋銷售年增率", 
    desc: "成屋銷售總數的年度百分比變動。" 
  },
  { 
    key: "pending home sales mom", 
    title: "待過戶成屋銷售月增率", 
    desc: "已簽訂合約但尚未完成過戶登記的成屋銷售月度百分比變動。" 
  },
  { 
    key: "pending home sales yoy", 
    title: "待過戶成屋銷售年增率", 
    desc: "已簽訂合約但尚未完成過戶登記的成屋銷售年度百分比變動。" 
  },
  { 
    key: "richmond fed manufacturing", 
    title: "里奇蒙聯邦製造業指數", 
    desc: "里奇蒙聯準銀行轄區內製造業活動的衡量指標，反映中大西洋地區製造業景氣。" 
  },
  { 
    key: "kansas fed manufacturing", 
    title: "堪薩斯聯邦製造業指數", 
    desc: "堪薩斯聯準銀行轄區內製造業活動的衡量指標。" 
  },
  { 
    key: "dallas fed manufacturing", 
    title: "達拉斯聯邦製造業指數", 
    desc: "達拉斯聯準銀行轄區內製造業活動的衡量指標。" 
  },
  { 
    key: "factory orders mom", 
    title: "工廠訂單月增率", 
    desc: "衡量製造商新訂單總額的月度百分比變動。" 
  },
  { 
    key: "factory orders yoy", 
    title: "工廠訂單年增率", 
    desc: "衡量製造商新訂單總額的年度百分比變動。" 
  },
  { 
    key: "building permits mom", 
    title: "營建許可月增率", 
    desc: "新住宅建設許可總數的月度百分比變動。" 
  },
  { 
    key: "building permits yoy", 
    title: "營建許可年增率", 
    desc: "新住宅建設許可總數的年度百分比變動。" 
  },
  { 
    key: "wholesale inventories mom", 
    title: "批發庫存月增率", 
    desc: "批發商庫存價值的月度變動，庫存增加若因銷量好則為正面，反之為負面。" 
  },
  { 
    key: "eia crude oil stocks change", 
    title: "EIA 原油庫存變動", 
    desc: "美國能源資訊管理局公佈的每週原油庫存增減量，直接左右原油價格走勢。" 
  },
  { 
    key: "eia gasoline stocks change", 
    title: "EIA 汽油庫存變動", 
    desc: "每週汽油庫存增減量，反映終端汽油消費需求。" 
  },
  { 
    key: "eia distillate stocks change", 
    title: "EIA 蒸餾油庫存變動", 
    desc: "每週柴油和取暖油等蒸餾油的庫存變動量。" 
  },
  { 
    key: "eia natural gas storage change", 
    title: "EIA 天然氣庫存變動", 
    desc: "每週天然氣庫存的增減量。" 
  },
  { 
    key: "api crude oil stock", 
    title: "API 原油庫存變動", 
    desc: "美國石油學會公佈的每週原油庫存數據，為 EIA 庫存的領先預測指標。" 
  },
  { 
    key: "mba mortgage applications", 
    title: "MBA 抵押貸款申請指數", 
    desc: "每週房貸申請量變動，反映房屋買氣與信貸環境的鬆緊度。" 
  },
  { 
    key: "existing home sales", 
    title: "成屋銷售總數", 
    desc: "美國成屋（二手房）銷售的年化總數，佔房地產交易大宗，反映房市主力狀況。" 
  },
  { 
    key: "pending home sales", 
    title: "待過戶成屋銷售指數", 
    desc: "衡量簽約待過戶成屋數量的領先指標，約領先成屋銷售總數 1~2 個月。" 
  },
  { 
    key: "new home sales mom", 
    title: "新屋銷售月增率", 
    desc: "新單戶住宅銷售的月度變動率。" 
  },
  { 
    key: "new home sales yoy", 
    title: "新屋銷售年增率", 
    desc: "新單戶住宅銷售的年度變動率。" 
  },
  { 
    key: "new home sales", 
    title: "新屋銷售總數", 
    desc: "美國新屋銷售年化總數，為房地產市場與營建業的晴雨表。" 
  },
  { 
    key: "initial jobless claims", 
    title: "每週初請失業金人數", 
    desc: "每週公佈一次的就業市場短期領先指標，反映失業及申領救濟金人數變化。" 
  },
  { 
    key: "continuing jobless claims", 
    title: "續請失業金人數", 
    desc: "續請失業金人數是指連續申請失業救濟福利的人數，用以評估勞動力市場的長期健康狀態。" 
  },
  { 
    key: "nonfarm payrolls private", 
    title: "私營部門非農就業人口", 
    desc: "衡量私營企業在過去一個月內所創造的就業崗位變動，排除政府部門的就業人口。" 
  },
  { 
    key: "non farm payrolls private", 
    title: "私營部門非農就業人口", 
    desc: "衡量私營企業在過去一個月內所創造的就業崗位變動，排除政府部門的就業人口。" 
  },
  { 
    key: "private non farm payrolls", 
    title: "私營部門非農就業人口", 
    desc: "衡量私營企業在過去一個月內所創造的就業崗位變動，排除政府部門的就業人口。" 
  },
  { 
    key: "nonfarm payrolls", 
    title: "非農就業人口數據 (NFP)", 
    desc: "美國非農就業人數及失業率，評估勞動力市場健康度與聯準會政策走向的最重要指標之一。" 
  },
  { 
    key: "non-farm payrolls", 
    title: "非農就業人口數據 (NFP)", 
    desc: "美國非農就業人數及失業率，評估勞動力市場健康度與聯準會政策走向的最重要指標之一。" 
  },
  { 
    key: "non farm payrolls", 
    title: "非農就業人口數據 (NFP)", 
    desc: "美國非農就業人數及失業率，評估勞動力市場健康度與聯準會政策走向的最重要指標之一。" 
  },
  { 
    key: "unemployment rate", 
    title: "失業率", 
    desc: "美國失業勞動力佔總勞動人口的百分比，是判斷勞動力市場緊縮程度與景氣循環的核心指標。" 
  },
  { 
    key: "core cpi mom", 
    title: "核心 CPI 月增率", 
    desc: "排除食品與能源等高波動性項目後的消費者物價月度變動率，是聯準會評估核心通膨趨勢的主要指標。" 
  },
  { 
    key: "core cpi yoy", 
    title: "核心 CPI 年增率", 
    desc: "排除食品與能源後消費者物價的年度變動率，反映中長期且穩定的通膨趨勢。" 
  },
  { 
    key: "cpi mom", 
    title: "CPI 月增率", 
    desc: "消費者物價指數的月度百分比變動，衡量消費者購買商品和服務的價格變動，代表通膨的短期變動。" 
  },
  { 
    key: "cpi yoy", 
    title: "消費者物價指數 (CPI) 年增率", 
    desc: "美國通膨核心數據，衡量消費者物價變動幅度，對降息/升息決策有極大影響力。" 
  },
  { 
    key: "consumer price index", 
    title: "消費者物價指數 (CPI)", 
    desc: "美國通膨核心數據，衡量消費者物價變動幅度，對降息/升息決策有極大影響力。" 
  },
  { 
    key: "core inflation rate yoy", 
    title: "核心通膨率 (年增率)", 
    desc: "排除食品與能源後的消費者物價年度變動率，反映中長期且穩定的通膨趨勢。" 
  },
  { 
    key: "core inflation rate mom", 
    title: "核心通膨率 (月增率)", 
    desc: "排除食品與能源後的消費者物價月度變動率，是衡量核心通膨強度的關鍵指標。" 
  },
  { 
    key: "inflation rate yoy", 
    title: "通膨率 (年增率)", 
    desc: "消費者物價指數的年度變動率，是衡量美國整體通膨水準的核心指標。" 
  },
  { 
    key: "inflation rate mom", 
    title: "通膨率 (月增率)", 
    desc: "消費者物價指數的月度變動率，反映物價變動的短期速度。" 
  },
  { 
    key: "core ppi mom", 
    title: "核心 PPI 月增率", 
    desc: "扣除食品與能源後，生產者所面臨的商品和服務出廠價格的月度變動率。" 
  },
  { 
    key: "core ppi yoy", 
    title: "核心 PPI 年增率", 
    desc: "扣除食品與能源後，生產者出廠價格的年度變動率，為通膨的領先指標。" 
  },
  { 
    key: "ppi mom", 
    title: "PPI 月增率", 
    desc: "生產者物價指數 of 相比上月的百分比變動，反映生產者端面臨的批發通膨動向。" 
  },
  { 
    key: "ppi yoy", 
    title: "生產者物價指數 (PPI) 年增率", 
    desc: "衡量生產者交易的商品價格變動，為 CPI 的領先指標之一。" 
  },
  { 
    key: "producer price index", 
    title: "生產者物價指數 (PPI)", 
    desc: "衡量生產者交易的商品價格變動，為 CPI 的領先指標之一。" 
  },
  { 
    key: "retail sales mom", 
    title: "零售銷售月增率", 
    desc: "零售商店總營業額的月度變動率，是衡量消費者支出強度的關鍵經濟指標。" 
  },
  { 
    key: "retail sales yoy", 
    title: "零售銷售年增率", 
    desc: "零售商店總營業額的年度變動率，反映消費者支出長期的增長動能。" 
  },
  { 
    key: "retail sales", 
    title: "零售銷售數據", 
    desc: "美國消費市道晴雨表，衡量零售商店的總營業額，佔美國 GDP 佔比極大。" 
  },
  { 
    key: "fed interest rate decision", 
    title: "聯準會利率決策 (FOMC)", 
    desc: "美國聯邦公開市場委員會公佈利率決策、聲明及經濟預測(季度會議)，隨後舉行記者會。" 
  },
  { 
    key: "federal funds rate", 
    title: "聯邦基金利率目標", 
    desc: "美國商業銀行之間進行隔夜拆借的利率目標，是全球金融市場最重要的基準利率。" 
  },
  { 
    key: "fomc economic projections", 
    title: "FOMC 經濟預測", 
    desc: "FOMC 委員對未來 GDP、通膨、失業率以及利率路徑(點陣圖)的預測。" 
  },
  { 
    key: "fomc statement", 
    title: "FOMC 會後聲明", 
    desc: "聯準會政策會議後發布的正式書面聲明，闡述對經濟前景的看法及貨幣政策立場。" 
  },
  { 
    key: "fomc minutes", 
    title: "FOMC 會議紀錄", 
    desc: "聯準會政策會議的詳細會議紀錄，揭示委員們的討論細節與政策傾向的分歧。" 
  },
  { 
    key: "interest rate decision", 
    title: "基準利率決策", 
    desc: "央行公佈的基準利率決策，直接決定市場資金成本與貨幣緊縮/寬鬆方向。" 
  },
  { 
    key: "manufacturing production mom", 
    title: "製造業產出月增率", 
    desc: "製造業部門生產活動的月度百分比變動，反映核心工廠產出水準。" 
  },
  { 
    key: "manufacturing production yoy", 
    title: "製造業產出年增率", 
    desc: "製造業部門生產活動的年度百分比變動。" 
  },
  { 
    key: "manufacturing pmi final", 
    title: "製造業 PMI 終值", 
    desc: "衡量製造業健康度的最終採購經理人指數，高於 50 代表擴張，低於 50 代表收縮。" 
  },
  { 
    key: "services pmi final", 
    title: "服務業 PMI 終值", 
    desc: "衡量服務業商業活動的最終指數，反映佔美國經濟大宗的服務業景氣。" 
  },
  { 
    key: "composite pmi final", 
    title: "綜合 PMI 終值", 
    desc: "製造業與服務業採購經理人指數的加權綜合指標，反映整體私營部門的擴張或收縮。" 
  },
  { 
    key: "manufacturing pmi flash", 
    title: "製造業 PMI 初值", 
    desc: "根據當月大部分問卷調查結果估算出的製造業經理人指數，具備極高的時效性。" 
  },
  { 
    key: "services pmi flash", 
    title: "服務業 PMI 初值", 
    desc: "根據當月問卷估算出的服務業 PMI 初值，是市場關注的領先指標。" 
  },
  { 
    key: "composite pmi flash", 
    title: "綜合 PMI 初值", 
    desc: "當月製造業與服務業 PMI 的初步加權綜合指標。" 
  },
  { 
    key: "s&p global manufacturing pmi", 
    title: "S&P 全球製造業 PMI", 
    desc: "由 S&P Global 編製的製造業採購經理人指數，衡量新訂單、產出、就業與交貨時間等指標。" 
  },
  { 
    key: "s&p global services pmi", 
    title: "S&P 全球服務業 PMI", 
    desc: "由 S&P Global 編製的服務業採購經理人指數，是衡量美國非製造業景氣的重點數據。" 
  },
  { 
    key: "s&p global composite pmi", 
    title: "S&P 全球綜合 PMI", 
    desc: "S&P 全球針對製造業與服務業產出的綜合評估指標。" 
  },
  { 
    key: "ism manufacturing pmi", 
    title: "ISM 製造業 PMI", 
    desc: "美國供應管理協會 (ISM) 發布的製造業採購經理人指數，是衡量美國實體製造景氣的最權威指標。" 
  },
  { 
    key: "ism services pmi", 
    title: "ISM 服務業 PMI", 
    desc: "美國供應管理協會 (ISM) 發布的非製造業採購經理人指數，反映服務業商業活動與就業狀況。" 
  },
  { 
    key: "capacity utilization", 
    title: "產能利用率", 
    desc: "衡量美國工廠、礦場與公用事業的產能使用百分比，反映經濟體內的閒置產能。" 
  },
  { 
    key: "gdp growth rate qoq", 
    title: "GDP 季增率", 
    desc: "國內生產總值年化季增率，是衡量美國整體經濟擴張或衰退的最全面指標。" 
  },
  { 
    key: "gdp growth rate yoy", 
    title: "GDP 年增率", 
    desc: "國內生產總值較上年同期的變動率，反映經濟增長的長期趨勢。" 
  },
  { 
    key: "building permits", 
    title: "營建許可", 
    desc: "政府向開發商發放的新住宅建設許可總數，為房市供需與景氣的極佳領先指標。" 
  },
  { 
    key: "housing starts", 
    title: "新屋開工率", 
    desc: "新住宅項目開始動工興建的年化總數，反映房市上游景氣。" 
  },
  { 
    key: "core pce price index", 
    title: "核心 PCE 物價指數", 
    desc: "排除食品與能源後的個人消費支出物價指數，為聯準會最看重的核心通膨指標。" 
  },
  { 
    key: "pce price index", 
    title: "PCE 物價指數", 
    desc: "個人消費支出物價指數，為聯準會衡量中長期通膨目標的基準數據。" 
  },
  { 
    key: "personal spending mom", 
    title: "個人支出月增率", 
    desc: "個人在商品和服務上支出的金額變動，占美國 GDP 超過三分之二，反映消費動能。" 
  },
  { 
    key: "personal income mom", 
    title: "個人所得月增率", 
    desc: "個人來自薪資、租金、利息等多重管道所得總額的月度變動率。" 
  },
  { 
    key: "consumer confidence", 
    title: "CB 消費者信心指數", 
    desc: "美國諮商會 (Conference Board) 發布的消費者信心指數，反映消費者對就業與景氣的樂觀程度。" 
  },
  { 
    key: "jolts job openings", 
    title: "JOLTs 職缺人數", 
    desc: "勞工統計局公佈的非農職缺總數，用以衡量勞動力供需缺口與市場熱度。" 
  },
  { 
    key: "adp employment change", 
    title: "ADP 就業人數變動 (小非農)", 
    desc: "ADP 研究所發布的私營部門就業人數變動，通常比官方非農就業數據早兩天公佈。" 
  },
  { 
    key: "trade balance", 
    title: "貿易收支", 
    desc: "美國出口商品/服務與進口商品/服務之間的差額，赤字擴大對 GDP 會產生負面拖累。" 
  },
  { 
    key: "ny empire state manufacturing index", 
    title: "紐約帝國製造業指數", 
    desc: "紐約聯準銀行對該轄區製造業景氣的評估指標，是每月最早公佈的地區性製造業指數。" 
  },
  { 
    key: "philadelphia fed manufacturing index", 
    title: "費城聯邦製造業指數", 
    desc: "費城聯準銀行轄區內製造業活動的衡量指標，大於 0 表示行業擴張。" 
  },
  { 
    key: "michigan consumer sentiment", 
    title: "密西根大學消費者信心指數", 
    desc: "反映消費者對當前與未來經濟環境的信心水準，進而預示未來的零售消費趨勢。" 
  },
  { 
    key: "industrial production mom", 
    title: "工業產出月增率", 
    desc: "衡量工廠、礦場與公用事業實際產出的月度變動率，反映實體生產端熱度。" 
  },
  { 
    key: "industrial production yoy", 
    title: "工業產出年增率", 
    desc: "工業產出相較於上一年度的變動率。" 
  },
  { 
    key: "business inventories", 
    title: "商業庫存", 
    desc: "製造商、批發商與零售商所持有的庫存價值，庫存堆積可能暗示消費需求降溫。" 
  },
  { 
    key: "redbook", 
    title: "紅皮書商業零售銷售指數", 
    desc: "紅皮書商業零售銷售指數衡量大型零售商的連鎖店銷售額變動。" 
  },
  { 
    key: "chicago pmi", 
    title: "芝加哥 PMI", 
    desc: "芝加哥採購經理人指數，衡量芝加哥地區製造與商業活動景氣。" 
  },
  { 
    key: "3-month bill auction", 
    title: "3個月期國債拍賣利率", 
    desc: "美國財政部拍賣3個月期短期國債的得標利率。" 
  },
  { 
    key: "6-month bill auction", 
    title: "6個月期國債拍賣利率", 
    desc: "美國財政部拍賣6個月期短期國債的得標利率。" 
  },
  { 
    key: "52-week bill auction", 
    title: "52週期國債拍賣利率", 
    desc: "美國財政部拍賣52週期短期國債的得標利率。" 
  },
  { 
    key: "2-year note auction", 
    title: "2年期國債拍賣利率", 
    desc: "美國財政部拍賣2年期國債的得標利率。" 
  },
  { 
    key: "3-year note auction", 
    title: "3年期國債拍賣利率", 
    desc: "美國財政部拍賣3年期國債的得標利率。" 
  },
  { 
    key: "5-year note auction", 
    title: "5年期國債拍賣利率", 
    desc: "美國財政部拍賣5年期國債的得標利率。" 
  },
  { 
    key: "7-year note auction", 
    title: "7年期國債拍賣利率", 
    desc: "美國財政部拍賣7年期國債的得標利率。" 
  },
  { 
    key: "10-year note auction", 
    title: "10年期國債拍賣利率", 
    desc: "美國財政部拍賣10年期國債的得標利率。" 
  },
  { 
    key: "20-year bond auction", 
    title: "20年期國債拍賣利率", 
    desc: "美國財政部拍賣20年期國債的得標利率。" 
  },
  { 
    key: "30-year bond auction", 
    title: "30年期國債拍賣利率", 
    desc: "美國財政部拍賣30年期國債的得標利率。" 
  },
  { 
    key: "10-year tips auction", 
    title: "10年期抗通膨國債 (TIPS) 拍賣利率", 
    desc: "美國財政部拍賣10年期抗通膨國債的得標利率。" 
  },
  { 
    key: "5-year tips auction", 
    title: "5年期抗通膨國債 (TIPS) 拍賣利率", 
    desc: "美國財政部拍賣5年期抗通膨國債的得標利率。" 
  }
];

// 翻譯標題與說明文字
function translateEvent(e) {
  const title = e.title || "";
  const lowTitle = title.toLowerCase();
  
  // 1. 優先匹配手動定義的精確詞典
  // ★ 修復：按 key 長度降序排列，防止短 key（如 "nonfarm payrolls"）
  //   吞噬長 key（如 "nonfarm payrolls private"）的 includes() 誤匹配
  //   確保 "Private Nonfarm Payrolls" 等語序變體優先命中更具體的 key
  const sortedDict = [...translationDictionary].sort((a, b) => b.key.length - a.key.length);
  for (const item of sortedDict) {
    if (lowTitle.includes(item.key)) {
      let finalTitle = item.title;
      if (lowTitle.includes("yoy") && !item.key.includes("yoy")) {
        finalTitle += " (年增率)";
      } else if (lowTitle.includes("mom") && !item.key.includes("mom")) {
        finalTitle += " (月增率)";
      } else if (lowTitle.includes("qoq") && !item.key.includes("qoq")) {
        finalTitle += " (季增率)";
      }
      return {
        title: finalTitle,
        description: item.desc
      };
    }
  }
  
  // 2. 進行智慧分詞與片語替換翻譯
  let translatedTitle = title;
  
  // 先進行常見短語的替換，避免單字替換打碎片語
  const phrases = [
    { en: "Initial Jobless Claims", zh: "每週初請失業金人數" },
    { en: "Continuing Jobless Claims", zh: "續請失業金人數" },
    { en: "Jobless Claims 4-Week Average", zh: "初請失業金四週均值" },
    { en: "Jobless Claims", zh: "失業金人數" },
    { en: "Fed Chair Warsh Speaks", zh: "聯準會主席沃什發表演講" },
    { en: "FOMC Press Conference", zh: "FOMC 會後記者會" },
    { en: "FOMC Meeting Minutes", zh: "FOMC 會議紀錄" },
    { en: "Federal Budget Balance", zh: "聯邦政府預算收支" },
    { en: "Case-Shiller Home Price Index", zh: "凱斯-席勒房價指數" },
    { en: "FHFA House Price Index", zh: "FHFA 房價指數" }
  ];
  
  for (const p of phrases) {
    const reg = new RegExp(p.en, "gi");
    translatedTitle = translatedTitle.replace(reg, p.zh);
  }
  
  // 單字或短詞替換
  const glossary = {
    // 聯準會官員與演講
    "Fed Chair": "聯準會主席",
    "Fed": "聯準會",
    "Speaks": "發表演講",
    "Speech": "演講",
    "Warsh": "沃什",
    "Bowman": "鮑曼",
    "Williams": "威廉斯",
    "Waller": "沃勒",
    "Jefferson": "傑佛遜",
    "Barr": "巴爾",
    "Cook": "庫克",
        "Barkin": "巴爾金",
    "Bostic": "波斯蒂克",
    "Daly": "戴莉",
        "Musalem": "穆薩萊姆",
    "Schmid": "施密德",
        "Kashkari": "卡什卡里",
    "Goolsbee": "古爾斯比",
    "Logan": "洛根",
    
    // 期限與拍賣
    "4-Week": "4週期",
    "8-Week": "8週期",
    "17-Week": "17週期",
    "52-Week": "52週期",
    "3-Month": "3個月期",
    "6-Month": "6個月期",
    "2-Year": "2年期",
    "3-Year": "3年期",
    "5-Year": "5年期",
    "7-Year": "7年期",
    "10-Year": "10年期",
    "20-Year": "20年期",
    "30-Year": "30年期",
    "Bill Auction": "短期國債拍賣",
    "Note Auction": "中期國債拍賣",
    "Bond Auction": "長期國債拍賣",
    "TIPS Auction": "抗通膨國債拍賣",
    "Auction": "拍賣",
    
    // 總經指標與方向
    "Consumer Price Index": "消費者物價指數",
    "Producer Price Index": "生產者物價指數",
    "Price Index": "物價指數",
    "Prices": "價格",
    "Import": "進口",
    "Export": "出口",
    "Manufacturing": "製造業",
    "Production": "產出",
    "Industrial": "工業",
    "Retail Sales": "零售銷售",
    "Sales": "銷售",
    "Retail": "零售",
    "Inventories": "庫存",
    "Business": "商業",
    "Wholesale": "批發",
    "Optimism Index": "樂觀指數",
    "Optimism": "樂觀",
    "Consumer Confidence": "消費者信心",
    "Confidence": "信心",
    "Sentiment": "情緒",
    "Consumer": "消費者",
    "Employment": "就業",
    "Unemployment Rate": "失業率",
    "Unemployment": "失業",
    "New Home": "新屋",
    "Existing Home": "成屋",
    "Pending Home": "待過戶成屋",
    "Housing Starts": "新屋開工",
    "Building Permits": "營建許可",
    "Construction": "營建",
    "Spending": "支出",
    "Income": "所得",
    "Personal": "個人",
    "Real": "實際",
    "Budget": "預算",
    "Balance": "收支",
    "Trade Balance": "貿易收支",
    "Trade": "貿易",
    "Deficit": "赤字",
    "Surplus": "盈餘",
    
    // 能源與每週指標
    "EIA": "EIA",
    "API": "API",
    "Crude Oil": "原油",
    "Gasoline": "汽油",
    "Distillate": "蒸餾油",
    "Natural Gas": "天然氣",
    "Stocks Change": "庫存變動",
    "Stock Change": "庫存變動",
    "Stocks": "庫存",
    "Stock": "庫存",
    "Weekly": "每週",
    "Average": "平均",
    "Earnings": "薪資",
    "Hourly": "每小時",
    "Hours": "工時",
    "Rate": "率",
    "Decision": "決策",
    "Interest": "利率",
    "Federal Funds": "聯邦基金",
    
    // 年增率/月增率/季增率
    "YoY": "年增率",
    "MoM": "月增率",
    "QoQ": "季增率",
    "y/y": "年增率",
    "m/m": "月增率",
    "q/q": "季增率"
  };

  for (const [en, zh] of Object.entries(glossary)) {
    const reg = new RegExp("\\b" + en + "\\b", "gi");
    translatedTitle = translatedTitle.replace(reg, zh);
  }
  
  // 為了防止單詞被 word-boundary 匹配遺漏（例如帶有連字元或緊貼符號），
  // 針對一些無邊界的關鍵詞進行二次替換
  const nonBoundaryGlossary = {
    "yoy": "年增率",
    "mom": "月增率",
    "qoq": "季增率",
    "y/y": "年增率",
    "m/m": "月增率",
    "q/q": "季增率"
  };
  for (const [en, zh] of Object.entries(nonBoundaryGlossary)) {
    const reg = new RegExp(en, "gi");
    translatedTitle = translatedTitle.replace(reg, zh);
  }

  // 清理多餘空格
  translatedTitle = translatedTitle.replace(/\s+/g, ' ').trim();

  // 若標題翻譯後，Description 仍為英文或空，可嘗試對 indicator 進行簡單漢化
  let finalDesc = e.comment || e.indicator || '';
  if (finalDesc && finalDesc === e.indicator) {
    // 說明文字就是指標名，直接使用翻譯後的標題作為描述，對用戶更友善
    finalDesc = `美國發布最新之${translatedTitle}數據。`;
  }

  return {
    title: translatedTitle,
    description: finalDesc
  };
}

// 格式化數值，拼接 scale (如 K, M) 與 unit (如 %)
// 【2026-11-07 Argon #10】數量級感知解析："1.02M" -> 1020000、"980K" -> 980000、"4.4%" -> 4.4
function parseScaledValue(str) {
  if (str === null || str === undefined) return NaN;
  const m = String(str).replace(/,/g, '').trim().match(/^(-?\d+(?:\.\d+)?)\s*([KMB])?%?$/i);
  if (!m) return NaN;
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] || '').toUpperCase()] || 1;
  return parseFloat(m[1]) * mult;
}

function formatValue(val, scale, unit, title = "") {
  if (val === null || val === undefined) return '';
  let str = val.toString();
  if (scale) {
    str += scale;
  }
  if (unit) {
    str += unit;
  } else if (title && (title.includes("率") || title.includes("YoY") || title.includes("MoM") || title.includes("同比") || title.includes("環比"))) {
    // 確保前端渲染時，如果是百分比數據，加上 % 符號
    if (!scale && !str.includes("%") && /^-?\d+(\.\d+)?$/.test(str.trim())) {
      str += "%";
    }
  }
  return str;
}

// 備用生成邏輯 (同 eventGenerator.js) 確保 API 不通時仍有高品質模擬數據
function getFirstDayOfWeekday(year, month, dayOfWeek) {
  const date = new Date(year, month - 1, 1);
  const startDay = date.getDay();
  let day = 1 + (dayOfWeek - startDay + 7) % 7;
  return day;
}

function getNthDayOfWeekday(year, month, dayOfWeek, n) {
  const firstDay = getFirstDayOfWeekday(year, month, dayOfWeek);
  return firstDay + (n - 1) * 7;
}

function formatDate(year, month, day) {
  const mm = String(month).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

function getDaysInMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

// 【2026-11-07 Argon #2】generateMockMacroEvents 已刪除：抓取失敗改拋錯誠實降級，不再生成假總經事件。

// 判斷事件重要性：3 (高/紅色), 2 (中/藍色), 1 (低/灰色)
function getStrictImportance(title, indicator) {
  const t = ((title || "") + " " + (indicator || "")).toLowerCase();
  
  // ★ 修復：私營非農降級為 importance=2，不應與總體非農同級搶佔重磅版面
  const isPrivateNFP = t.includes("private") || t.includes("私營") || t.includes("私人");
  
  const isHigh =
    t.includes("fomc") ||
    t.includes("cpi") ||
    t.includes("consumer price") ||
    t.includes("inflation rate") ||
    t.includes("通膨率") ||
    ((t.includes("nonfarm") || t.includes("non-farm") || t.includes("non farm")) && !isPrivateNFP) ||
    // 【2026-12-20】核心 PCE 月增/年增升三星：Fed 通膨目標變數，衝擊不輸 CPI；季增率（GDP 附帶）維持二星
    ((t.includes("核心") || t.includes("core")) && t.includes("pce") &&
      (t.includes("月增") || t.includes("年增") || t.includes("mom") || t.includes("yoy")) &&
      !t.includes("季增") && !t.includes("qoq")) ||
    t.includes("unemployment");
    
  if (isHigh) return 3;
  
  const isMedium =
    t.includes("gdp") ||
    t.includes("pmi") ||
    t.includes("beige book") ||
    t.includes("褐皮書") ||
    t.includes("retail sales") ||
    t.includes("retail sale") ||
    t.includes("pce") ||
    t.includes("ppi") ||
    ((t.includes("nonfarm") || t.includes("non-farm") || t.includes("non farm")) && isPrivateNFP);
    
  if (isMedium) return 2;

  return 1;
}

// 【2026-10-18】二星白名單：點名放行的次高關鍵事件（前瞻預告用，不降門檻）
// 命中者在前瞻中視為高衝擊，但即時快報仍維持三星，避免通知轟炸
const FRONT_PAGE_2STAR_ALLOWLIST = [
  /beige\s*book/i,
  /褐皮書/,
  /flash.*pmi/i,
  /pmi.*flash/i,
  // 【2026-12-20】PCE（非核心月/年增）、GDP、零售銷售、PPI 入白名單：晨報/前瞻/回顧以次高顯示，快報維持三星
  /pce/i,
  /gdp/i,
  /retail\s*sales/i,
  /零售銷售/,
  /ppi/i,
  /生產者物價/,
];

function isFrontPageWorthy(e) {
  if (!e || e.isMock) return false;
  if (e.importance === 3) return true;
  if (e.importance === 2 &&
      FRONT_PAGE_2STAR_ALLOWLIST.some(rx => rx.test(e.title || ""))) return true;
  return false;
}

// 【2026-12-30】同組摺疊：同日同時同家族的變體（如 PCE 6 項、PPI 6 項）摺成主行＋同組子行，
// 核心 PCE 三星不變、單一事件格式不變；家族判定與 getStrictImportance 同風格（關鍵字）
function eventFamily(e) {
  const t = (e.title || "").toLowerCase();
  if (t.includes("pce")) return "pce";
  if (t.includes("gdp")) return "gdp";
  if (t.includes("ppi") || t.includes("生產者物價")) return "ppi";
  if (t.includes("零售銷售") || t.includes("retail sales")) return "retail";
  if (t.includes("cpi") || t.includes("通膨率") || t.includes("consumer price")) return "cpi";
  if (t.includes("非農") || t.includes("nonfarm") || t.includes("non-farm") || t.includes("失業率") || t.includes("unemployment")) return "employment";
  if (t.includes("pmi")) return "pmi";
  return null;
}

// 組內排序權重：月增先於年增先於季增、核心先於總體、非農先於失業率（數字小者優先當主行）
function groupRank(e) {
  const t = (e.title || "").toLowerCase();
  let r = 0;
  if (t.includes("季增") || t.includes("qoq")) r += 30;
  else if (t.includes("年增") || t.includes("yoy")) r += 20;
  else if (t.includes("月增") || t.includes("mom")) r += 10;
  if (!(t.includes("核心") || t.includes("core"))) r += 5;
  if (t.includes("非農") || t.includes("nonfarm") || t.includes("non-farm")) r -= 1;
  // GDP 主行取成長率本體，不取物價指數/銷售等附帶項
  if (t.includes("gdp") && !t.includes("物價") && !t.includes("銷售") && !t.includes("price") && !t.includes("sales")) r -= 2;
  // 零售主行取總體月增率（市場頭條），無月增/年增標示的籠統標題靠後
  if ((t.includes("零售銷售月增") || t.includes("retail sales mom")) && !t.includes("核心") && !t.includes("core")) r -= 8;
  if ((t.includes("零售銷售") || t.includes("retail sales")) && !t.includes("月增") && !t.includes("年增") && !t.includes("mom") && !t.includes("yoy")) r += 8;
  return r;
}

// 輸入已排序事件，輸出 [{ main, rest }]；主行取 importance 高、rank 低者，其餘依 rank 排子行；不丟棄任何事件
function groupEvents(events) {
  const groups = [];
  const byKey = new Map();
  for (const e of events) {
    const fam = eventFamily(e);
    const key = fam ? `${e.date}T${e.time || "00:00"}|${fam}` : null;
    if (key && byKey.has(key)) {
      byKey.get(key).members.push(e);
    } else {
      const g = { members: [e] };
      groups.push(g);
      if (key) byKey.set(key, g);
    }
  }
  return groups.map(g => {
    const sorted = [...g.members].sort((a, b) =>
      (b.importance - a.importance) || (groupRank(a) - groupRank(b)));
    return { main: sorted[0], rest: sorted.slice(1) };
  });
}

// 子行標題縮寫（僅子行用，主行保留全名）：去冗字與括號
function shortTitle(title) {
  return (title || "")
    .replace(/PCE\s*物價指數/g, "PCE")
    .replace(/\s*[(（](月增率|年增率)[)）]/g, "$1");
}

// 同組子行（摺疊的「其餘」）：mode=forecast 顯示預測值，actual 顯示實際值；無同組回空字串
function foldedSubLine(rest, mode) {
  if (!rest.length) return "";
  const parts = rest.map(e => mode === "actual"
    ? `${shortTitle(e.title)} ${e.actual}`
    : `${shortTitle(e.title)}（預測 ${e.consensus || "無"}）`);
  return `   └ 同組 ${rest.length} 項：${parts.join("、")}\n`;
}

// ==========================================
// 美股行情/財報背景靜默輪詢與本地快取系統
// ==========================================

const MOCK_STOCK_PROFILES = {
  TSLA: { name: "Tesla, Inc.", price: 406.43, change: 7.28, pct: 1.82, earningsMonths: [1, 4, 7, 10] },
  TSLL: { name: "Direxion Daily TSLA Bull 2X Shares", price: 13.59, change: 0.47, pct: 3.58, earningsMonths: [3, 6, 9, 12] },
  SPCX: { name: "Collaborative SPAC ETF", price: 16.00, change: -0.95, pct: -5.61, earningsMonths: [] }, 
  OUST: { name: "Ouster, Inc.", price: 39.80, change: 0.19, pct: 0.48, earningsMonths: [2, 5, 8, 11] },
  SOFI: { name: "SoFi Technologies", price: 16.58, change: -0.09, pct: -0.54, earningsMonths: [1, 4, 7, 10] },
  GRAB: { name: "Grab Holdings Limited", price: 3.30, change: -0.05, pct: -1.49, earningsMonths: [2, 5, 8, 11] },
  CRCL: { name: "Circle Internet Group, Inc.", price: 77.84, change: -4.79, pct: -5.80, earningsMonths: [3, 6, 9, 12] },
  NVDA: { name: "NVIDIA Corporation", price: 205.19, change: 0.32, pct: 0.16, earningsMonths: [2, 5, 8, 11] },
  GOOG: { name: "Alphabet Inc.", price: 359.68, change: 1.91, pct: 0.53, earningsMonths: [1, 4, 7, 10] },
  MSFT: { name: "Microsoft Corporation", price: 390.74, change: 0.40, pct: 0.10, earningsMonths: [1, 4, 7, 10] },
  META: { name: "Meta Platforms, Inc.", price: 0, change: 0, pct: 0, earningsMonths: [1, 4, 7, 10] },
  AAPL: { name: "Apple Inc.", price: 291.13, change: -4.50, pct: -1.52, earningsMonths: [1, 4, 7, 10] },
  ONDS: { name: "Ondas Holdings Inc.", price: 9.33, change: -0.50, pct: -5.09, earningsMonths: [3, 6, 9, 12] },
  SNOW: { name: "Snowflake Inc.", price: 232.78, change: -7.61, pct: -3.17, earningsMonths: [3, 6, 9, 12] },
  AMZN: { name: "Amazon.com, Inc.", price: 238.55, change: -2.96, pct: -1.23, earningsMonths: [1, 4, 7, 10] },
  COHR: { name: "Coherent Corp.", price: 385.03, change: 21.45, pct: 5.90, earningsMonths: [2, 5, 8, 11] },
  AAOI: { name: "Applied Optoelectronics", price: 169.05, change: -3.73, pct: -2.16, earningsMonths: [2, 5, 8, 11] },
  LAC: { name: "Lithium Americas Corp.", price: 4.55, change: 0.14, pct: 3.17, earningsMonths: [2, 5, 8, 11] },
  MP: { name: "MP Materials Corp.", price: 18.50, change: 0.35, pct: 1.93, earningsMonths: [2, 5, 8, 11] },
  ORCL: { name: "Oracle Corporation", price: 140.20, change: 1.22, pct: 0.88, earningsMonths: [3, 6, 9, 12] },
  USAR: { name: "USA Compression Partners", price: 22.40, change: -0.15, pct: -0.67, earningsMonths: [2, 5, 8, 11] }
};

// 重要重磅數據指標家族分類，同一天同一時間只能保留一個核心指標，區分指標類型與核心/非核心以避免誤殺
function getEventFamily(title) {
  const t = (title || "").toLowerCase();
  const isCore = t.includes("core") || t.includes("核心");
  const suffix = isCore ? "-core" : "-headline";
  
  // PCE Family
  if (t.includes("pce") || t.includes("個人消費支出")) {
    if (t.includes("yoy") || t.includes("年增率")) return "pce-yoy" + suffix;
    if (t.includes("mom") || t.includes("月增率")) return "pce-mom" + suffix;
    return "pce-other" + suffix;
  }
  
  // CPI Family (Exclude inflation expectations like Michigan Inflation Expectations)
  if ((t.includes("cpi") || t.includes("消費者物價指數") || t.includes("inflation") || t.includes("通膨")) &&
      !(t.includes("expectation") || t.includes("預期") || t.includes("michigan") || t.includes("密西根"))) {
    if (t.includes("yoy") || t.includes("年增率")) return "cpi-yoy" + suffix;
    if (t.includes("mom") || t.includes("月增率")) return "cpi-mom" + suffix;
    return "cpi-index" + suffix;
  }
  
  // Unemployment Family (Distinguish standard from U-6)
  if (t.includes("unemployment") || t.includes("失業率")) {
    if (t.includes("u-6") || t.includes("u6")) return "unemployment-u6";
    return "unemployment-standard";
  }
  
  // Nonfarm Family (Distinguish standard headline from private NFP)
  if (t.includes("nonfarm") || t.includes("non-farm") || t.includes("non farm") || t.includes("非農")) {
    if (t.includes("private") || t.includes("私營") || t.includes("私人")) return "nonfarm-private";
    return "nonfarm-headline";
  }
  
  // GDP Family (Distinguish growth rate, price index, sales)
  if (t.includes("gdp") || t.includes("國內生產總值")) {
    if (t.includes("growth") || t.includes("rate") || t.includes("成長") || t.includes("增速")) return "gdp-growth";
    if (t.includes("price") || t.includes("物價") || t.includes("平減") || t.includes("deflator")) return "gdp-price";
    if (t.includes("sales") || t.includes("銷售")) return "gdp-sales";
    return "gdp-other";
  }
  
  // PMI Family (Distinguish services, manufacturing, composite)
  if (t.includes("pmi") || t.includes("採購經理人指數")) {
    if (t.includes("services") || t.includes("服務業")) return "pmi-services";
    if (t.includes("manufacturing") || t.includes("製造業")) return "pmi-manufacturing";
    return "pmi-other";
  }
  
  // Retail Sales Family (Distinguish MoM, YoY, ex autos, ex gas, control group)
  if (t.includes("retail sales") || t.includes("零售銷售")) {
    if (t.includes("yoy") || t.includes("年增率")) return "retail-yoy";
    if (t.includes("mom") || t.includes("月增率")) {
      if (t.includes("ex autos") || t.includes("扣除汽車")) return "retail-mom-ex-autos";
      if (t.includes("ex gas") || t.includes("扣除燃料")) return "retail-mom-ex-gas";
      if (t.includes("control") || t.includes("對照")) return "retail-mom-control";
      return "retail-mom-headline";
    }
    return "retail-other";
  }
  
  return null;
}

function getFallbackProfile(ticker) {
  const upper = ticker.toUpperCase();
  if (MOCK_STOCK_PROFILES[upper]) {
    return { ...MOCK_STOCK_PROFILES[upper], symbol: upper };
  }
  
  let hash = 0;
  for (let i = 0; i < upper.length; i++) {
    hash += upper.charCodeAt(i);
  }
  
  const monthsGroup = [
    [1, 4, 7, 10],
    [2, 5, 8, 11],
    [3, 6, 9, 12]
  ];
  const earningsMonths = monthsGroup[hash % 3];

  // 【2026-11-07 Argon #15】對照表缺漏時標示未知：名稱只用代號本身、價格一律 null，禁止捏造公司名與假股價
  return {
    symbol: upper,
    name: upper,
    price: null,
    change: null,
    pct: null,
    earningsMonths
  };
}

const earningsCache = {};
const EARNINGS_CACHE_DURATION = 15 * 60 * 1000; // 15 minutes in milliseconds

// 【2026-11-13 Argon P2】財報快取到期輪錯峰：所有 ticker 的財報快取在同一輪寫入、同一輪到期，
// 到期輪會在一分鐘內連打 N 次 calendar/earnings。改為每輪最多續抓 EARNINGS_REFRESH_PER_ROUND 檔
// 「已過期但有舊值」的 ticker，其餘沿用舊值到下一輪（批次自然散開）；冷啟動無舊值者不限批但受守門擋。
const EARNINGS_REFRESH_PER_ROUND = 3;

async function getRealEarningsDate(ticker, round) {
  const upperTicker = ticker.toUpperCase();
  const cached = earningsCache[upperTicker];

  if (cached && (Date.now() - cached.timestamp < EARNINGS_CACHE_DURATION)) {
    return cached.data;
  }

  // 每分鐘守門（輪中也檢查）：水位已達門檻就不打，保留舊值（無舊值則 null，下一輪再補）
  if (finnhubCallsLastMin() >= FINNHUB_GUARD_THRESHOLD) {
    return cached ? cached.data : { date: null, hour: null };
  }
  // 錯峰：已過期但有舊值者，本輪續抓名額用完就沿用舊值
  if (cached && round) {
    if (round.earningsRefreshBudget <= 0) return cached.data;
    round.earningsRefreshBudget--;
  }

  // If rate limit is active, don't call
  if (isSimulating) {
    return cached ? cached.data : { date: null, hour: null }; // fallback to old cached value or null
  }

  try {
    const today = new Date();
    // Use precise transaction range: from today - 15 days to today + 90 days
    const fromDate = new Date(today.getTime() - 15 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];
    const toDate = new Date(today.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString().split('T')[0];

    const url = `https://finnhub.io/api/v1/calendar/earnings?from=${fromDate}&to=${toDate}&symbol=${upperTicker}&token=${finnhubToken}`;
    trackFinnhubCall(); // 【2026-10-17】計入額度水位
    const response = await axios.get(url, { timeout: 4000 });
    const list = response.data.earningsCalendar || [];
    
    let earningsDate = null;
    let earningsHour = null;
    if (list.length > 0) {
      // Sort to find the upcoming or closest future earnings date
      // We look for dates >= today's date
      const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      const futureEarnings = list
        .filter(item => item.date >= todayStr)
        .sort((a, b) => a.date.localeCompare(b.date));
        
      if (futureEarnings.length > 0) {
        earningsDate = futureEarnings[0].date;
        earningsHour = futureEarnings[0].hour || null;
      }
      // 【2026-11-07 Argon #8】未來 90 天查無財報就回 null（無財報），禁止回傳過去的舊財報日冒充預計公佈
    }

    // Cache the result (even if it's null, so we don't spam the API)
    const earningsResult = { date: earningsDate, hour: earningsHour };
    earningsCache[upperTicker] = {
      timestamp: Date.now(),
      data: earningsResult
    };

    return earningsResult;
  } catch (error) {
    if (error.response && error.response.status === 429) {
      isSimulating = true;
      setTimeout(() => {
        isSimulating = false;
      }, 60000);
    }
    // Return old cached data if exists, otherwise null
    return cached ? cached.data : { date: null, hour: null };
  }
}

// 行情快取與訂閱列表 (集中式集中快取系統，完全杜絕多用戶連線消耗 API 額度)
const globalStockCache = {};
global.dynamicWatchlist = [];
const CORE_TICKERS = ['TSLA', 'NVDA', 'AAPL', 'MSFT', 'META'];

const activeTickers = new Set([
  ...CORE_TICKERS,
  "TSLL", "SPCX", "OUST", "SOFI", 
  "GRAB", "CRCL", "GOOG", 
  "ONDS", "SNOW", "AMZN", "COHR", 
  "AAOI", "LAC", "MP", "ORCL", "USAR"
]);

let isSimulating = false;
// 【2026-10-17 安全修復】Finnhub key 改走環境變數，不再硬編碼。
// 舊 key 已在 finnhub.io 作廢；Render 需設定 FINNHUB_API_KEY。
const finnhubToken = process.env.FINNHUB_API_KEY || "";

// 【2026-10-17】Finnhub 額度水位：滾動 60 秒呼叫計數（免費版上限 60 calls/min）
// 每次打 finnhub.io 前呼叫 trackFinnhubCall()；/api/health 暴露水位
const FINNHUB_GUARD_THRESHOLD = 50; // 每分鐘守門門檻（上限 60，留 10 次緩衝）
const finnhubCallTimes = [];
function trackFinnhubCall() {
  const now = Date.now();
  finnhubCallTimes.push(now);
  while (finnhubCallTimes.length && finnhubCallTimes[0] < now - 60000) finnhubCallTimes.shift();
  return finnhubCallTimes.length;
}
function finnhubCallsLastMin() {
  const now = Date.now();
  while (finnhubCallTimes.length && finnhubCallTimes[0] < now - 60000) finnhubCallTimes.shift();
  return finnhubCallTimes.length;
}

// 雙系統技術關卡計算模組
// 【2026-11-07 Argon #9】技術關卡改用真實資料：PDH/PDL 來自 Finnhub 日 K 的前一交易日高/低。
// 原以股票代號 ASCII 雜湊捏造 PDH/PDL/FVG/OB 的 generateTechnicalLevels 已刪除；
// FVG/OB 無真實 K 線計算來源，停用（回傳空陣列）；日 K 抓不到時 technicalLevels=null，前端不顯示關卡。
const prevDayLevelsCache = {};
const PREV_LEVELS_CACHE_DURATION = 30 * 60 * 1000; // 30 分鐘
// 【2026-11-13 Argon P2】日 K 快取（30 分）與財報快取（15 分）同輪到期，會疊成尖峰；
// Finnhub 日 K 每輪最多打 PREV_LEVELS_FINNHUB_PER_ROUND 次，超額或水位達門檻直接走 Yahoo 真實日 K 備援，額度優先留給報價與財報
const PREV_LEVELS_FINNHUB_PER_ROUND = 3;
async function fetchPrevDayLevels(ticker, round) {
  const upper = ticker.toUpperCase();
  const cachedLv = prevDayLevelsCache[upper];
  if (cachedLv && (Date.now() - cachedLv.timestamp < PREV_LEVELS_CACHE_DURATION)) {
    return cachedLv.data;
  }
  try {
    if (finnhubCallsLastMin() >= FINNHUB_GUARD_THRESHOLD) throw new Error('finnhub guard');
    if (round) {
      if (round.candleBudget <= 0) throw new Error('finnhub candle budget');
      round.candleBudget--;
    }
    const toTs = Math.floor(Date.now() / 1000);
    const fromTs = toTs - 12 * 24 * 60 * 60;
    const url = `https://finnhub.io/api/v1/stock/candle?symbol=${upper}&resolution=D&from=${fromTs}&to=${toTs}&token=${finnhubToken}`;
    trackFinnhubCall();
    const response = await axios.get(url, { timeout: 4000 });
    const d = response.data;
    if (!d || d.s !== 'ok' || !Array.isArray(d.t) || d.t.length === 0) throw new Error('no candle data');
    const todayET = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    let idx = d.t.length - 1;
    const lastDateET = new Date(d.t[idx] * 1000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    if (lastDateET === todayET && idx > 0) idx -= 1; // 最後一根若為今日未完成日 K，取前一交易日
    const data = { pdh: d.h[idx], pdl: d.l[idx] };
    if (typeof data.pdh !== 'number' || typeof data.pdl !== 'number') throw new Error('bad candle data');
    prevDayLevelsCache[upper] = { timestamp: Date.now(), data };
    return data;
  } catch (finnhubErr) {
    // 【2026-11-07 Argon #9 補強】Finnhub 免費方案擋日 K 時，改用 Yahoo chart 公開日 K（真實 OHLC）計算前日高低；兩者都失敗才標缺失
    try {
      const yRes = await axios.get(`https://query1.finance.yahoo.com/v8/finance/chart/${upper}?range=10d&interval=1d`, {
        timeout: 5000,
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0' }
      });
      const result = yRes.data && yRes.data.chart && yRes.data.chart.result && yRes.data.chart.result[0];
      const tsArr = result && result.timestamp;
      const quote = result && result.indicators && result.indicators.quote && result.indicators.quote[0];
      if (!tsArr || !quote || !Array.isArray(quote.high)) throw new Error('no yahoo candle');
      const todayET = new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      let idx = tsArr.length - 1;
      const lastDateET = new Date(tsArr[idx] * 1000).toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
      if (lastDateET === todayET && idx > 0) idx -= 1;
      const data = { pdh: quote.high[idx], pdl: quote.low[idx] };
      if (typeof data.pdh !== 'number' || typeof data.pdl !== 'number') throw new Error('bad yahoo candle');
      const rounded = { pdh: parseFloat(data.pdh.toFixed(2)), pdl: parseFloat(data.pdl.toFixed(2)) };
      prevDayLevelsCache[upper] = { timestamp: Date.now(), data: rounded };
      return rounded;
    } catch (yahooErr) {
      prevDayLevelsCache[upper] = { timestamp: Date.now(), data: null };
      return null;
    }
  }
}

function updateFvgMitigation(ticker, price) {
  const cached = globalStockCache[ticker];
  if (!cached || !cached.technicalLevels) return;
  const levels = cached.technicalLevels;
  levels.fvgs.forEach(fvg => {
    if (!fvg.mitigated) {
      if (fvg.type === 'bullish' && price <= fvg.bottom) {
        fvg.mitigated = true;
      } else if (fvg.type === 'bearish' && price >= fvg.top) {
        fvg.mitigated = true;
      }
    }
  });
}

// 初始化快取 (不產生任何虛假 mock 財報日期，初始值設為 null，等待背景輪詢異步填充)
for (const ticker of activeTickers) {
  const prof = getFallbackProfile(ticker);
  // 【2026-11-07 Argon #4/#9】初始值一律 null + stale，等待第一輪真實報價；禁止用對照表舊價或雜湊假價種快取
  globalStockCache[ticker] = {
    name: prof.name,
    price: null,
    change: null,
    pct: null,
    earningsDate: null,
    earningsHour: null,
    stale: true,
    technicalLevels: null
  };
}

// 【2026-10-17 已移除】simulateStockTick 偽造隨機股價跳動已刪除，
// 改用 markStale() 誠實標示過期。保留此註解防止有人加回來。

// 【2026-10-17】報價失敗時保留最後已知價格並標示過期，不再偽造隨機跳動
// （誠實降級：寧可顯示「延遲」也不顯示假價格）
function markStale(ticker) {
  const cached = globalStockCache[ticker] || {};
  cached.stale = true;
  cached.staleSince = cached.staleSince || Date.now();
  globalStockCache[ticker] = cached;
}

// 背景輪詢定時任務 (集中式背景查詢，不依賴任何用戶的前端請求，每 60 秒統一撈取所有 active 股票數據)
// 【2026-11-16 P2】watchlist 錯峰：每輪最多刷新 QUOTE_REFRESH_PER_ROUND 檔（最久沒嘗試者優先），其餘沿用舊值不標過期。
// 單檔最壞 2 次呼叫（報價＋冷啟動財報）＋日 K 名額 3 → 22×2+3=47 < 守門 50；21 檔仍一輪刷完（行為不變），
// 60 檔約 3 輪（≈3 分鐘）輪完，不再出現「前 25 檔吃光額度、後段永遠餓死」。
const QUOTE_REFRESH_PER_ROUND = 22;
const lastQuoteAttempt = {};
async function pollWatchlistData() {
  const tickersArray = Array.from(activeTickers)
    .sort((a, b) => (lastQuoteAttempt[a] || 0) - (lastQuoteAttempt[b] || 0))
    .slice(0, QUOTE_REFRESH_PER_ROUND);
  // 【2026-10-17】額度守門：本輪開始前若 60 秒內已用 ≥50 次，整輪跳過等下一輪，避免 429
  if (finnhubCallsLastMin() >= FINNHUB_GUARD_THRESHOLD) {
    console.warn(`⚠️ [Finnhub] 額度水位過高（${finnhubCallsLastMin()}/60），本輪跳過。`);
    return;
  }
  // 【2026-11-13 Argon P2】本輪財報續抓／日 K 名額（錯峰）
  const round = { earningsRefreshBudget: EARNINGS_REFRESH_PER_ROUND, candleBudget: PREV_LEVELS_FINNHUB_PER_ROUND };

  for (const ticker of tickersArray) {
    if (isSimulating) {
      markStale(ticker);
      continue;
    }
    // 【2026-11-13 Argon P2】輪中守門：水位達門檻即停打，該檔標過期、下一輪再補（不偽造）
    if (finnhubCallsLastMin() >= FINNHUB_GUARD_THRESHOLD) {
      markStale(ticker);
      continue;
    }

    lastQuoteAttempt[ticker] = Date.now();
    try {
      const url = `https://finnhub.io/api/v1/quote?symbol=${ticker}&token=${finnhubToken}`;
      trackFinnhubCall(); // 【2026-10-17】計入額度水位
      const response = await axios.get(url, { timeout: 3000 });
      const data = response.data;
      
      // 取得真實財報日期 (15分鐘快取保護)
      const earningsResult = await getRealEarningsDate(ticker, round);
      const earningsDate = earningsResult ? earningsResult.date : null;
      const earningsHour = earningsResult ? earningsResult.hour : null;
      
      if (data && typeof data.c === 'number' && data.c > 0) {
        const cached = globalStockCache[ticker] || {};
        cached.price = data.c;
        // 【2026-11-07 Argon #4】禁止 zero-fill：欄位缺失保留舊值（無舊值則 null），並保留延遲標記
        const partialQuote = typeof data.d !== 'number' || typeof data.dp !== 'number';
        cached.change = (typeof data.d === 'number') ? data.d : (cached.change ?? null);
        cached.pct = (typeof data.dp === 'number') ? data.dp : (cached.pct ?? null);
        cached.earningsDate = earningsDate;
        cached.earningsHour = earningsHour;
        cached.stale = partialQuote; // 成功取回即清除過期標記（部分欄位缺失時除外）
        cached.staleSince = partialQuote ? (cached.staleSince || Date.now()) : null;
        const baseProfile = getFallbackProfile(ticker);
        cached.name = baseProfile.name;
        
        // 【2026-11-07 Argon #9】技術關卡改用真實日 K 前日高低；抓不到標缺失（null），不再雜湊捏造
        const prevLevels = await fetchPrevDayLevels(ticker, round);
        const actualOpen = (typeof data.o === 'number' && data.o > 0) ? data.o : data.c;
        cached.technicalLevels = prevLevels
          ? { pdh: prevLevels.pdh, pdl: prevLevels.pdl, open: actualOpen, fvgs: [], obs: [] }
          : null;
        
        globalStockCache[ticker] = cached;
        updateFvgMitigation(ticker, data.c);
      } else {
        markStale(ticker); // 無有效報價：標示過期，不偽造
      }
      // 間隔 100ms 避免過快連發 API
      await new Promise(resolve => setTimeout(resolve, 100));
    } catch (error) {
      if (error.response && error.response.status === 429) {
        isSimulating = true;
        // 1分鐘後嘗試恢復
        setTimeout(() => {
          isSimulating = false;
        }, 60000);
      }
      markStale(ticker); // 請求失敗：標示過期，不偽造
    }
  }
}

// 立即執行一次，以在此端點被請求前，先異步抓取好真實行情與財報
const initialPollPromise = pollWatchlistData();
// 背景輪詢定時器 (間隔拉長至 60 秒以減輕 Finnhub API 負載)
setInterval(pollWatchlistData, 60000);

// 【2026-10-17 移除】刪除每 5 秒隨機跳動：Finnhub 免費本就延遲 60 秒，
// 再摻入 ±0.2% 隨機假跳動會讓使用者看到既非即時也非真實的價格。
// 如需「靈動」效果，應標示「延遲報價」而非偽造跳動。

// API Endpoint - 取得美股行情自選看板 (多用戶隔離設計：前端一律只讀取集中快取，不觸發 any 即時 API 呼叫)
app.get('/api/watchlist', apiRateLimit, (req, res) => {
  const tickersStr = typeof req.query.tickers === 'string' ? req.query.tickers.slice(0, 500) : "";
  // 【2026-12-30 安全修復】格式校驗＋單次上限 40 檔，非法 ticker 直接忽略、不進輪詢清單
  const tickers = tickersStr.split(',').map(s => s.trim().toUpperCase())
    .filter(t => TICKER_RE.test(t)).slice(0, MAX_WATCHLIST);

  const responseData = {};
  for (const ticker of tickers) {
    // 總量封頂：activeTickers 滿 40 檔後新 ticker 不再加入背景輪詢（防無界灌入耗配額）
    const tracked = activeTickers.has(ticker) || activeTickers.size < MAX_ACTIVE_TICKERS;
    if (tracked) activeTickers.add(ticker);
    if (tracked && !globalStockCache[ticker]) {
      const prof = getFallbackProfile(ticker);
      globalStockCache[ticker] = {
        name: prof.name,
        price: null,
        change: null,
        pct: null,
        earningsDate: null,
        earningsHour: null,
        stale: true,
        technicalLevels: null
      };
    }
    // 未被追蹤的 ticker 回一次性 stale 佔位，不寫入全域快取（防快取無界膨脹）
    responseData[ticker] = globalStockCache[ticker] || {
      name: getFallbackProfile(ticker).name,
      price: null, change: null, pct: null,
      earningsDate: null, earningsHour: null,
      stale: true, technicalLevels: null
    };
  }

  responseData.isSimulating = isSimulating;
  res.json(responseData);
});

// API Endpoint - 集中式股票數據快取回傳 (無條件直接回傳 globalStockCache)
app.get('/api/stocks', apiRateLimit, (req, res) => {
  res.json(globalStockCache);
});

// API Endpoint - 接收前端同步的最新自選清單
// 【2026-12-30 安全修復】前端為公開頁面帶不了 secret，改以校驗封頂：
// 陣列長度 1–40、ticker 格式校驗、去重、body 16kb 上限、20 次/分鐘/IP rate limit、
// activeTickers 總量封頂 40。非法輸入回 400，不覆寫既有清單。
app.post('/api/watchlist', watchlistWriteRateLimit, express.json({ limit: '16kb' }), (req, res) => {
  const watchlist = sanitizeTickers(req.body && req.body.watchlist);
  if (!watchlist) {
    return res.status(400).json({ success: false, message: 'Invalid watchlist format' });
  }
  global.dynamicWatchlist = watchlist;
  // 將前端傳來的新股票加入背景輪詢清單中（總量封頂，滿了不再新增）
  watchlist.forEach(t => {
    if (activeTickers.has(t) || activeTickers.size < MAX_ACTIVE_TICKERS) activeTickers.add(t);
  });
  res.json({ success: true, watchlist: global.dynamicWatchlist });
});

// ==========================================
// 數據清洗、去重合併核心處理模組 (processRawEvents)
// ==========================================

// STRICT deduplication check: only duplicate if identical names after normalizing punctuation and s.a. tags
function areTitlesDuplicate(t1, t2) {
  const normalize = (title) => {
    return (title || "")
      .toLowerCase()
      .replace(/[\(\)\-\,\.\/]/g, " ")
      .replace(/\b(s\.?a\.?|seasonally adjusted|季調|調整|adjusted)\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
  };
  const n1 = normalize(t1);
  const n2 = normalize(t2);
  if (n1 === "" || n2 === "") return false;
  return n1 === n2;
}

function getPrimaryScore(title, item) {
  const t = (title || "").toLowerCase();
  let score = 0;
  // 【2026-11-07 Argon #18】資料完整度優先：有實際/預測/前值的事件不得被空值同名事件覆蓋
  if (item) {
    if (item.actual !== null && item.actual !== undefined && String(item.actual).trim() !== "") score += 40;
    if (item.forecast !== null && item.forecast !== undefined && String(item.forecast).trim() !== "") score += 30;
    if (item.previous !== null && item.previous !== undefined && String(item.previous).trim() !== "") score += 20;
  }
  if (t.includes("pmi")) score += 10;
  if (t.includes("index")) score += 8;
  if (t.includes("orders")) score += 5;
  score -= t.length * 0.1;
  return score;
}

// 智慧去重計分，優先保留數據完整、非s.a.調整的常規/重磅事件
function getEventPriorityScore(item) {
  let score = 0;
  const t = (item.title || "").toLowerCase();
  
  if (t.includes("年增率") || t.includes("yoy")) score += 5;
  if (t.includes("月增率") || t.includes("mom")) score += 3;
  if (t.includes("s.a") || t.includes("seasonally adjusted") || t.includes("季調") || t.includes("調整")) score -= 15;
  
  // 資料完整度得分 (實際值、預測值、前值)
  if (item.actual && item.actual.toString().trim() !== "") score += 10;
  if (item.consensus && item.consensus.toString().trim() !== "") score += 5;
  if (item.previous && item.previous.toString().trim() !== "") score += 2;
  
  return score;
}

// 判斷兩個事件是否為高度相似的同時間重複事件
function isDuplicateEvent(e1, e2) {
  if (e1.date !== e2.date || e1.time !== e2.time) return false;
  
  const f1 = getEventFamily(e1.title);
  const f2 = getEventFamily(e2.title);
  
  if (f1 || f2) {
    return f1 === f2; // If either has a family, they must belong to the exact same family metric to be duplicates
  }
  
  if (e1.title === e2.title) return true;
  return areTitlesDuplicate(e1.title, e2.title);
}

function processRawEvents(tvResult) {
  // 1. 黑名單過濾：排除國債、Redbook、Mortgage、鑽井數、非主席演講等低指引事件
  const filteredResult = tvResult.filter(e => {
    const title = (e.title || "").toLowerCase();
    const indicator = (e.indicator || "").toLowerCase();
    const t = title + " " + indicator;
    
    // 特例排除：僅保留現任聯準會主席演講（2026 年起主席為 Kevin Warsh；以職稱 "fed chair" 為準、姓名為輔，避免主席更替再次全數誤殺）
    if (t.includes("speech") || t.includes("speaks") || t.includes("speak")) {
      return t.includes("fed chair") || t.includes("warsh");
    }
    
    // 剔除通膨原始絕對值 (Raw Index Level)：CPI, PPI, PCE 等通膨指數，必須帶有 YoY 或 MoM，否則視為絕對值並剔除
    const isInflation = t.includes("cpi") || t.includes("ppi") || t.includes("pce") || 
                        t.includes("consumer price") || t.includes("producer price") || 
                        t.includes("personal consumption");
    
    if (isInflation) {
      const hasRate = t.includes("yoy") || t.includes("mom") || t.includes("qoq") || 
                      t.includes("year") || t.includes("month") || t.includes("quarter") ||
                      t.includes("y/y") || t.includes("m/m") || t.includes("q/q") ||
                      t.includes("annual") || t.includes("rate");
      if (!hasRate) {
        return false; // 剔除沒有變化率特徵的通膨事件（即絕對指數）
      }
    }

    const blacklist = ['auction', 'note', 'bill', 'bond', 'redbook', 'mortgage', 'rig count'];
    for (const keyword of blacklist) {
      if (t.includes(keyword)) {
        return false;
      }
    }
    return true;
  });

  // 1.5 預處理：將 indicator (如 YoY, MoM) 併入 title，防止不同指標的同名事件被錯誤去重
  for (const e of filteredResult) {
    if (e.indicator) {
      const ind = e.indicator.toLowerCase();
      const tit = (e.title || "").toLowerCase();
      if ((ind.includes("yoy") || ind.includes("mom") || ind.includes("qoq") || ind.includes("y/y") || ind.includes("m/m") || ind.includes("q/q")) && !tit.includes("yoy") && !tit.includes("mom") && !tit.includes("qoq")) {
        let suffix = "";
        if (ind.includes("yoy") || ind.includes("y/y")) suffix = "YoY";
        else if (ind.includes("mom") || ind.includes("m/m")) suffix = "MoM";
        else if (ind.includes("qoq") || ind.includes("q/q")) suffix = "QoQ";
        
        if (suffix) {
           e.title = `${e.title} ${suffix}`;
        }
      }
    }
  }

  // 2. 第一階段：同時間英文標題相似去重
  const uniqueResult = [];
  for (const event of filteredResult) {
    const dupIndex = uniqueResult.findIndex(ue => 
      ue.date === event.date && 
      areTitlesDuplicate(ue.title, event.title)
    );
    
    if (dupIndex !== -1) {
      const existingEvent = uniqueResult[dupIndex];
      const scoreExisting = getPrimaryScore(existingEvent.title, existingEvent);
      const scoreNew = getPrimaryScore(event.title, event);
      if (scoreNew > scoreExisting) {
        uniqueResult[dupIndex] = event;
      }
    } else {
      uniqueResult.push(event);
    }
  }

  // 3. 資料欄位轉換與中文化翻譯（強制 UTC → Asia/Taipei +8h 時區轉換）
  const transformed = uniqueResult.map(e => {
    // TradingView API 傳回的 e.date 為 UTC ISO 字串（例如 "2026-06-18T18:00:00Z"）
    // Render 伺服器執行環境為 UTC，直接 new Date().getHours() 會得到 UTC 小時
    // 必須明確轉換為 Asia/Taipei (UTC+8) 時間，確保 FOMC 18:00 UTC → 02:00 次日台北時間
    const dateObj = new Date(e.date);
    
    // 使用 toLocaleString 強制轉換至 Asia/Taipei 並提取各部分
    const taipeiLocale = dateObj.toLocaleString('en-CA', { timeZone: 'Asia/Taipei', hour12: false });
    // en-CA 格式："YYYY-MM-DD, HH:MM:SS" 或 "YYYY-MM-DD, 24:MM:SS"（午夜邊界時24h)
    const [datePart, timePart] = taipeiLocale.split(', ');
    const dateStr = datePart.trim(); // YYYY-MM-DD
    
    // 解析時間部分，處理 "24:xx:xx" 邊界情況（轉為 "00:xx"）
    const timeParts = (timePart || '00:00:00').trim().split(':');
    let hour = parseInt(timeParts[0], 10);
    const minute = parseInt(timeParts[1] || '0', 10);
    if (hour === 24) hour = 0; // 邊界處理
    const hh = String(hour).padStart(2, '0');
    const mm = String(minute).padStart(2, '0');
    const timeStr = `${hh}:${mm}`;

    const translated = translateEvent(e);

    return {
      id: `macro-tv-${e.id}`,
      title: translated.title,
      type: "macro",
      date: dateStr,
      time: timeStr,
      consensus: formatValue(e.forecast, e.scale, e.unit, translated.title),
      actual: formatValue(e.actual, e.scale, e.unit, translated.title),
      previous: formatValue(e.previous, e.scale, e.unit, translated.title),
      // ★ 新增 Revision 偵測欄位（預設值，後續由 Phase 5 填入）
      is_revised: false,
      original_previous: null,
      compareType: getCompareType(e.title, e.indicator),
      description: translated.description,
      importance: getStrictImportance(e.title, e.indicator)
    };
  });

  // 4. 第二階段：智慧型去重與合併過濾器 (帶白名單防誤殺保護，精準比對與保留)
  const finalResult = [];
  for (const item of transformed) {
    const tLower = (item.title || "").toLowerCase().trim();
    
    // 白名單防禦線：如果事件名稱完全等於 "CPI" 或 "消費者物價指數"、"非農就業人口"、"聯準會利率決策"，不論如何都絕對不允許被 filter 剔除
    // ★ 修復：白名單排除私營非農，防止「私營部門非農就業人口」因包含「非農就業人口」子字串而被錯誤保護
    const isWhitelisted = (
      tLower === "cpi" ||
      tLower === "消費者物價指數" ||
      tLower === "消費者物價指數 (cpi)" ||
      tLower === "非農就業人口" ||
      tLower === "非農就業人口數據 (nfp)" ||
      tLower === "聯準會利率決策" ||
      tLower === "聯準會利率決策 (fomc)" ||
      tLower.includes("非農就業人口") ||
      tLower.includes("聯準會利率決策")
    ) && !(tLower.includes("私營") || tLower.includes("private") || tLower.includes("私人"))
      && !(tLower.includes("s.a") || tLower.includes("季調") || tLower.includes("調整") || tLower.includes("adjusted"));

    const dupIndex = finalResult.findIndex(fi => isDuplicateEvent(fi, item));
    
    if (dupIndex !== -1) {
      const existingItem = finalResult[dupIndex];
      
      // 白名單優先級邏輯
      // ★ 修復：白名單排除私營非農
      const existingTLower = (existingItem.title || "").toLowerCase().trim();
      const existingWhitelisted = (
        existingTLower === "cpi" ||
        existingTLower === "消費者物價指數" ||
        existingTLower === "消費者物價指數 (cpi)" ||
        existingTLower === "非農就業人口" ||
        existingTLower === "非農就業人口數據 (nfp)" ||
        existingTLower === "聯準會利率決策" ||
        existingTLower === "聯準會利率決策 (fomc)" ||
        existingTLower.includes("非農就業人口") ||
        existingTLower.includes("聯準會利率決策")
      ) && !(existingTLower.includes("私營") || existingTLower.includes("private") || existingTLower.includes("私人"));
      
      if (isWhitelisted && !existingWhitelisted) {
        // 新項目是主體白名單，直接覆蓋舊的非白名單重複項 (例如 CPI 覆蓋 CPI s.a)
        finalResult[dupIndex] = item;
      } else if (!isWhitelisted && existingWhitelisted) {
        // 舊項目是主體白名單，保留舊項目 (丟棄新項目，如 s.a 雜訊項)
        // Do nothing (keeps existingItem)
      } else {
        // 否則，進行常規分數比較去重
        const scoreExisting = getEventPriorityScore(existingItem);
        const scoreNew = getEventPriorityScore(item);
        if (scoreNew > scoreExisting) {
          finalResult[dupIndex] = item;
        }
      }
    } else {
      finalResult.push(item);
    }
  }

  // ★ Phase 5: 前值修正 (Revision) 偵測
  // 當 BLS 官方修正前月數據時（例如 NFP 前值 120K → 97K），TradingView API
  // 會直接更新 previous 欄位。此機制比對快取中的舊前值，偵測並標記修正。
  for (const event of finalResult) {
    const cacheKey = event.id;
    const currentPrevious = event.previous || "";
    
    if (currentPrevious === "") continue;
    
    const cached = previousValueCache[cacheKey];
    if (cached) {
      // 比對：如果新前值與快取的舊前值不一致，標記為修正
      if (cached.previous !== currentPrevious) {
        event.is_revised = true;
        event.original_previous = cached.original_previous || cached.previous;
        // 更新快取為最新值，並持久保留修正狀態（Argon #13：第一個呼叫者用過後，其他路徑也要看得到）
        cached.previous = currentPrevious;
        cached.is_revised = true;
        cached.original_previous = event.original_previous;
        cached.timestamp = Date.now();
      } else if (cached.is_revised) {
        event.is_revised = true;
        event.original_previous = cached.original_previous;
      }
    } else {
      // 首次見到此事件，寫入快取
      previousValueCache[cacheKey] = {
        previous: currentPrevious,
        timestamp: Date.now()
      };
    }
  }

  return finalResult;
}

// ★ 前值修正 (Revision) 偵測快取
// key: 事件唯一 ID (macro-tv-{id}), value: { previous: "120K", timestamp: Date.now() }
const previousValueCache = {};

const economicCalendarCache = {};
const ECONOMIC_CACHE_DURATION = 60 * 60 * 1000; // 1 hour

async function fetchEconomicEvents(from, to, opts) {
  const cacheKey = `${from}_${to}`;
  const cached = economicCalendarCache[cacheKey];
  const now = Date.now();

  // 【2026-11-07 Argon #6】即時快報專用：force 時繞過 1 小時快取直連抓取並更新快取
  if (opts && opts.force) {
    const fresh = await fetcher();
    economicCalendarCache[cacheKey] = { timestamp: Date.now(), data: fresh, revalidating: false };
    return fresh;
  }

  const fetcher = async () => {
    try {
      const url = `https://economic-calendar.tradingview.com/events?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&countries=US`;
      const response = await axios.get(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Referer': 'https://www.tradingview.com/',
          'Origin': 'https://www.tradingview.com',
          'Accept': 'application/json',
          'Accept-Language': 'zh-TW,zh;q=0.9,en;q=0.8'
        },
        timeout: 10000
      });

      const tvResult = response.data.result || [];
      return processRawEvents(tvResult);
    } catch (error) {
      // 【2026-11-07 Argon #2/#3】抓取失敗直接拋錯：呼叫端（晨報重試／SWR 保留舊值／端點回 502）各自誠實降級，禁止在此回傳 mock 假事件冒充真資料
      throw error;
    }
  };

  if (cached) {
    const isExpired = now - cached.timestamp > ECONOMIC_CACHE_DURATION;
    if (isExpired && !cached.revalidating) {
      cached.revalidating = true;
      fetcher().then(newData => {
        cached.data = newData;
        cached.timestamp = Date.now();
        cached.revalidating = false;
      }).catch(() => {
        cached.revalidating = false; // keep old stale data
      });
    }
    return cached.data;
  }

  const data = await fetcher();
  economicCalendarCache[cacheKey] = {
    timestamp: Date.now(),
    data: data,
    revalidating: false
  };
  return data;
}

// API Endpoint - 取得總經事件數據 (整合 1 小時 Stale-While-Revalidate 快取)
app.get('/api/economic-calendar', apiRateLimit, async (req, res) => {
  let { from, to, year, month } = req.query;

  // 處理參數缺省：若未提供 from/to 則利用 year/month 計算
  if (!from || !to) {
    if (year && month) {
      const y = parseInt(year);
      const m = parseInt(month);
      const lastDay = getDaysInMonth(y, m);
      from = `${y}-${String(m).padStart(2, '0')}-01T00:00:00+08:00`;
      to = `${y}-${String(m).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}T23:59:59+08:00`;
    } else {
      // 預設為目前時間開始的未來 30 天
      const start = new Date();
      const end = new Date(start.getTime() + 30 * 24 * 60 * 60 * 1000);
      from = start.toISOString();
      to = end.toISOString();
    }
  }

  try {
    const finalResult = await fetchEconomicEvents(from, to);
    return res.json(finalResult);
  } catch (err) {
    // 【2026-11-07 Argon #2】上游失敗回 502，前端顯示錯誤狀態，不回假資料也不回空陣列冒充無事件
    return res.status(502).json({ error: "economic_calendar_unavailable" });
  }
});

// Mock FRED observations generator when no API key or on rate limit
// 【2026-11-07 Argon #3】generateMockFredObservations 已刪除：FRED 失敗改拋錯，不再回傳 Math.random() 假序列。

const fredCache = {};
const FRED_CACHE_DURATION = 60 * 60 * 1000; // 1 hour

// API Endpoint - 取得 FRED 歷史總經走勢數據 (SWR 快取)
app.get('/api/historical-data', apiRateLimit, async (req, res) => {
  const series = (req.query.series || "CPI").toUpperCase();
  const seriesMap = {
    CPI: "CPIAUCSL",
    GDP: "GDPC1",
    NFP: "PAYEMS",
    UNRATE: "UNRATE",
    PCE: "PCEPI",
    PPI: "PPIACO",
    RETAIL: "RSAFS"
  };
  const seriesId = seriesMap[series] || "CPIAUCSL";
  const fredApiKey = process.env.FRED_API_KEY || "";
  
  const fetcher = async () => {
    if (!fredApiKey) {
      throw new Error('FRED upstream unavailable');
    }
    try {
      const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${seriesId}&api_key=${fredApiKey}&file_type=json`;
      const response = await axios.get(url, { timeout: 5000 });
      return response.data.observations || [];
    } catch (err) {
      throw new Error('FRED upstream unavailable');
    }
  };
  
  const now = Date.now();
  const cached = fredCache[seriesId];
  
  if (cached) {
    const isExpired = now - cached.timestamp > FRED_CACHE_DURATION;
    if (isExpired && !cached.revalidating) {
      cached.revalidating = true;
      fetcher().then(newData => {
        cached.data = newData;
        cached.timestamp = Date.now();
        cached.revalidating = false;
      }).catch(() => {
        cached.revalidating = false;
      });
    }
    return res.json(cached.data);
  }
  
  try {
    const data = await fetcher();
    fredCache[seriesId] = {
      timestamp: Date.now(),
      data: data,
      revalidating: false
    };
    return res.json(data);
  } catch (error) {
    return res.status(500).json({ error: "Failed to fetch FRED data" });
  }
});

// API Endpoint - 取得 FRED 原始 Observations 數據 (SWR 快取)
app.get('/api/fred/observations', apiRateLimit, async (req, res) => {
  // 【2026-12-30 安全修復】series_id 格式校驗，防拼進 FRED URL 的參數注入
  const seriesId = String(req.query.series_id || "CPIAUCSL").toUpperCase();
  if (!/^[A-Z0-9_]{1,30}$/.test(seriesId)) {
    return res.status(400).json({ error: "invalid series_id" });
  }
  const fredApiKey = process.env.FRED_API_KEY || "";
  
  const fetcher = async () => {
    if (!fredApiKey) {
      throw new Error('FRED upstream unavailable');
    }
    try {
      const url = `https://api.stlouisfed.org/fred/series/observations?series_id=${seriesId}&api_key=${fredApiKey}&file_type=json`;
      const response = await axios.get(url, { timeout: 5000 });
      return response.data.observations || [];
    } catch (err) {
      throw new Error('FRED upstream unavailable');
    }
  };
  
  const now = Date.now();
  const cached = fredCache[seriesId];
  
  if (cached) {
    const isExpired = now - cached.timestamp > FRED_CACHE_DURATION;
    if (isExpired && !cached.revalidating) {
      cached.revalidating = true;
      fetcher().then(newData => {
        cached.data = newData;
        cached.timestamp = Date.now();
        cached.revalidating = false;
      }).catch(() => {
        cached.revalidating = false;
      });
    }
    return res.json(cached.data);
  }
  
  try {
    const data = await fetcher();
    fredCache[seriesId] = {
      timestamp: Date.now(),
      data: data,
      revalidating: false
    };
    return res.json(data);
  } catch (error) {
    return res.status(500).json({ error: "Failed to fetch FRED observations" });
  }
});

// ==========================================
// LINE Bot 整合系統與即時推播/晨報排程
// ==========================================

const line = require('@line/bot-sdk');

const lineConfig = {
  channelAccessToken: process.env.LINE_CHANNEL_ACCESS_TOKEN || '',
  channelSecret: process.env.LINE_CHANNEL_SECRET || ''
};

// 只有當密鑰設定齊全時才初始化 LINE 客戶端，避免本地測試無變數時報錯
const lineClient = lineConfig.channelAccessToken && lineConfig.channelSecret ? new line.Client(lineConfig) : null;

// LINE Webhook 路由 (安全防空指引：若密鑰未設定，則使用 dummy 中間件避免伺服器啟動崩潰)
const lineWebhookMiddleware = (req, res, next) => {
  if (lineConfig.channelSecret && lineConfig.channelAccessToken) {
    try {
      return line.middleware(lineConfig)(req, res, next);
    } catch (err) {
      console.error("LINE middleware configuration error:", err.message);
      return res.status(500).send("LINE Bot Configuration Error");
    }
  } else {
    return res.status(200).send("LINE Bot is not configured. Please set environment variables.");
  }
};

app.post('/api/line-webhook', lineWebhookMiddleware, (req, res) => {
  if (!lineClient) {
    return res.json([]);
  }
  Promise
    .all(req.body.events.map(handleLineEvent))
    .then((result) => res.json(result))
    .catch((err) => {
      res.status(500).end();
    });
});

app.post('/webhook', lineWebhookMiddleware, (req, res) => {
  if (!lineClient) {
    return res.json([]);
  }
  Promise
    .all(req.body.events.map(handleLineEvent))
    .then((result) => res.json(result))
    .catch((err) => {
      res.status(500).end();
    });
});



async function handleLineEvent(event) {

  // ==========================================
  // 【1】加入好友事件 (Follow Event) - 精美歡迎詞
  // ==========================================
  if (event.type === 'follow') {
    try {
      // 記錄新好友暱稱至伺服器日誌
      const userId = event.source.userId;
      if (userId) {
        try {
          const profile = await lineClient.getProfile(userId);
          console.log(`🟢 [新好友報到] 暱稱: ${profile.displayName}`);
        } catch (profileErr) {
          console.log(`🟢 [新好友報到] userId: ${userId} (無法取得暱稱)`);
        }
      }

      // 主動推送加入好友歡迎詞
      const followWelcomeText =
        `===============================\n` +
        `👋 您好！歡迎加入【美股總經即時終端機】！\n\n` +
        `很高興能與您一同鎖定全球市場的核心動向。本帳號將化身為您的「AI 總經特助」，為您提供第一手的市場燃料：\n\n` +
        `📊 【每日 08:00 總經晨報】\n` +
        `採用 24 小時交易員滾動窗口，提早預告當日美股開盤、深夜、凌晨的所有重磅要事，幫您做好最完整的戰術準備。\n\n` +
        `⚡ 【秒級重磅數據推播】\n` +
        `當 CPI、非農、FOMC 利率決策等重大數據開出瞬間，後端將自動精算多空偏差，並在第一時間將數據與驚喜度貼標推送至您的手機。\n\n` +
        `👇 現在就點擊下方連結，開啟您的完整互動行事曆與 SMC 戰術看板，解鎖 2ms 極速看盤體感：\n` +
        `https://financial-macro-terminal.onrender.com\n` +
        `===============================`;

      // follow 事件需使用 pushMessage（replyToken 不可用於 follow）
      if (userId) {
        await lineClient.pushMessage(userId, {
          type: 'text',
          text: followWelcomeText
        });
        console.log(`✅ [新好友歡迎詞] 已推送至 userId: ${userId}`);
      }
    } catch (err) {
      console.error('❌ [新好友歡迎詞] 推送失敗:', err.message);
    }
    return Promise.resolve(null);
  }

  // ==========================================
  // 【2】日常訊息事件 (Message Event) - 自動回覆說明
  // ==========================================
  if (event.type === 'message' && event.message.type === 'text') {
    try {
      const autoReplyText =
        `===============================\n` +
        `🤖 收到您的訊息！\n\n` +
        `本帳號目前由 AI 系統全面接管，專注於提供「每日 08:00 滾動晨報」與「重磅數據秒級推播」，暫時無法透過此對話框個別回覆您的聊天內容喔！\n\n` +
        `如果您想隨時查看行事曆、切換 SMC 戰術看板，請直接點擊我們的終端機網頁連結：\n` +
        `👉 https://financial-macro-terminal.onrender.com\n\n` +
        `（💡 提示：若有任何帳號權限或系統使用問題，歡迎隨時與管理團隊聯繫，我們將會進場協助排錯！）\n` +
        `===============================`;
      return lineClient.replyMessage(event.replyToken, {
        type: 'text',
        text: autoReplyText
      });
    } catch (err) {
      console.error('❌ [自動回覆] 回覆失敗:', err.message);
      return Promise.resolve(null);
    }
  }

  return Promise.resolve(null);
}

// ==========================================
// 晨報核心邏輯 — 平日常態 + 週末差別化報告
// ==========================================

// 輔助：取得台灣時間的星期幾（0=週日, 1=週一 ... 6=週六）
function getTaipeiDayOfWeek() {
  return new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Taipei' })).getDay();
}

// 【週六】週末市場週報回顧：彙整過去一整週的重磅總經結果
async function generateWeeklyReviewText() {
  const now = new Date();
  const taipeiTodayStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
  const [tyY, tyM, tyD] = taipeiTodayStr.split('-').map(Number);
  // 往前 7 天
  const weekAgoObj = new Date(Date.UTC(tyY, tyM - 1, tyD - 6));
  const weekAgoStr = weekAgoObj.toISOString().split('T')[0];

  const events = await fetchEconomicEvents(`${weekAgoStr}T00:00:00+08:00`, `${taipeiTodayStr}T23:59:59+08:00`);
  const pastHighImpact = events
    .filter(e => !e.isMock) // 【2026-10-17】LINE 推播永不使用 mock 假資料
    .filter(e => isFrontPageWorthy(e) && e.actual && e.actual.toString().trim() !== '') // 【2026-12-20】與晨報/前瞻對齊：三星＋白名單二星
    .sort((a, b) => `${a.date}T${a.time||'00:00'}`.localeCompare(`${b.date}T${b.time||'00:00'}`));

  let text = `📊 【週末市場週報回顧】\n`;
  text += `🗓 ${weekAgoStr} ～ ${taipeiTodayStr}\n`;
  text += `----------------------------\n`;
  if (pastHighImpact.length === 0) {
    text += `本週無已發布的高衝擊總經數據。`;
  } else {
    text += `本週重磅數據發布結果：\n\n`;
    groupEvents(pastHighImpact).forEach(({ main: e, rest }, idx) => {
      const star2 = e.importance === 2 ? '🔸次高 ' : '';
      text += `${idx + 1}. ${star2}【${e.title}】(${e.date})\n`;
      text += `   ✅ 實際值: ${e.actual}　預測: ${e.consensus || '無'}　前值: ${e.previous || '無'}\n`;
      text += foldedSubLine(rest, 'actual');
      text += `\n`;
    });
  }
  return text.trim();
}

// 【週日】下週前瞻：未來 7 天嚴格高衝擊事件預告
async function generateWeeklyPreviewText() {
  const now = new Date();
  const taipeiTodayStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
  const [tyY, tyM, tyD] = taipeiTodayStr.split('-').map(Number);
  const nextWeekObj = new Date(Date.UTC(tyY, tyM - 1, tyD + 7));
  const nextWeekStr = nextWeekObj.toISOString().split('T')[0];

  const events = await fetchEconomicEvents(`${taipeiTodayStr}T00:00:00+08:00`, `${nextWeekStr}T23:59:59+08:00`);
  const upcoming = events
    .filter(e => !e.isMock) // 【2026-10-17】LINE 推播永不使用 mock 假資料
    .filter(isFrontPageWorthy) // 【2026-10-18】三星＋白名單二星
    .sort((a, b) => `${a.date}T${a.time||'00:00'}`.localeCompare(`${b.date}T${b.time||'00:00'}`));

  let text = `🔮 【下週市場重大前瞻預告】\n`;
  text += `🗓 ${taipeiTodayStr} ～ ${nextWeekStr}（未來 7 日高衝擊）\n`;
  text += `----------------------------\n`;
  if (upcoming.length === 0) {
    text += `下週無高衝擊總經事件預排。`;
  } else {
    text += `⚡ 核心重磅事件超前部署：\n\n`;
    groupEvents(upcoming).forEach(({ main: e, rest }, idx) => {
      const star2 = e.importance === 2 ? '🔸次高 ' : '';
      text += `${idx + 1}. ${star2}【${e.title}】(${e.date} ${e.time})\n`;
      text += `   📊 預測值: ${e.consensus || '無'}　📉 前值: ${e.previous || '無'}\n`;
      text += foldedSubLine(rest, 'forecast');
      text += `\n`;
    });
  }
  return text.trim();
}

// 【週一至週五】平日常態晨報：8AM-to-8AM 交易員滾動窗口
async function generateDailyReportText() {
  // 【2026-11-07 Argon #14】冷啟動時先等第一輪行情/財報抓取（最多 20 秒），避免讀到全 null 快取漏掉財報預告
  await Promise.race([initialPollPromise, new Promise(r => setTimeout(r, 20000))]);
  const now = new Date();
  const taipeiTodayStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
  const windowFromUTC = `${taipeiTodayStr}T00:00:00Z`;
  const [tyY, tyM, tyD] = taipeiTodayStr.split('-').map(Number);
  const tomorrowDateObj = new Date(Date.UTC(tyY, tyM - 1, tyD + 1));
  const taipeiTomorrowStr = tomorrowDateObj.toISOString().split('T')[0];
  const windowToUTC = `${taipeiTomorrowStr}T00:00:00Z`;

  const events = await fetchEconomicEvents(windowFromUTC, windowToUTC);
  const highImpactEvents = events
    .filter(e => !e.isMock) // 【2026-10-17】LINE 推播永不使用 mock 假資料
    .filter(isFrontPageWorthy) // 【2026-10-18】三星＋白名單二星
    .filter(e => {
      const eventDatetime = `${e.date}T${e.time || '00:00'}`;
      return eventDatetime >= `${taipeiTodayStr}T08:00` && eventDatetime <= `${taipeiTomorrowStr}T07:59`;
    })
    .sort((a, b) => `${a.date}T${a.time||'00:00'}`.localeCompare(`${b.date}T${b.time||'00:00'}`));

  let reportText = `📢 財經終端機晨報\n`;
  reportText += `🗓 ${taipeiTodayStr} 08:00 ～ ${taipeiTomorrowStr} 08:00\n`;
  reportText += `----------------------------\n`;
  if (highImpactEvents.length === 0) {
    reportText += `本交易窗口無重大高衝擊總經事件。`;
  } else {
    reportText += `⚡ 本窗口高衝擊核心要事預告：\n\n`;
    groupEvents(highImpactEvents).forEach(({ main: e, rest }, idx) => {
      const crossDay = e.date !== taipeiTodayStr ? ` (${e.date})` : '';
      const star2 = e.importance === 2 ? '🔸次高 ' : '';
      reportText += `${idx + 1}. ${star2}【${e.title}】${crossDay}\n`;
      reportText += `   ⏱️ 台北時間: ${e.time}\n`;
      reportText += `   📊 預測值: ${e.consensus || '無'}\n`;
      reportText += `   📉 前值: ${e.previous || '無'}\n`;
      reportText += foldedSubLine(rest, 'forecast');
      reportText += `\n`;
    });
  }

  // 附加財報預告（今日＋未來 7 天）
  // 【2026-10-17】原僅提醒當日財報，現延伸為 7 天預告
  const targetTickers = (global.dynamicWatchlist && global.dynamicWatchlist.length > 0)
    ? global.dynamicWatchlist
    : Array.from(activeTickers); // 【2026-11-07 Argon #14】晨報財報清單與實際輪詢的 21 檔對齊，不再退回 5 檔核心股

  const sevenDaysLaterObj = new Date(Date.UTC(tyY, tyM - 1, tyD + 7));
  const sevenDaysLaterStr = sevenDaysLaterObj.toISOString().split('T')[0];

  let earningsText = "";
  let upcomingEarningsText = "";
  for (const ticker of targetTickers) {
    const cached = globalStockCache[ticker.toUpperCase()];
    if (!cached || !cached.earningsDate) continue;
    // 【2026-11-07 Argon #8】Finnhub 日期是美東日期：盤後 (amc) 換算為台北隔日；時段與「未確認」一併標示，不再讓讀者猜
    const hourTag = cached.earningsHour === 'amc' ? '美股盤後' : cached.earningsHour === 'bmo' ? '美股盤前' : '時段未確認';
    let effectiveDate = cached.earningsDate;
    if (cached.earningsHour === 'amc') {
      const [ey, em, ed] = cached.earningsDate.split('-').map(Number);
      effectiveDate = new Date(Date.UTC(ey, em - 1, ed + 1)).toISOString().split('T')[0];
    }
    if (effectiveDate === taipeiTodayStr) {
      earningsText += `   📈 ${ticker.toUpperCase()} 財報發布（${hourTag}・日期未確認）\n`;
    } else if (effectiveDate > taipeiTodayStr && effectiveDate <= sevenDaysLaterStr) {
      upcomingEarningsText += `   📅 ${effectiveDate} ${ticker.toUpperCase()}（${hourTag}・日期未確認）\n`;
    }
  }

  if (earningsText) {
    reportText += `\n\n🎯 【今日重點財報預告】\n${earningsText}`;
  }
  if (upcomingEarningsText) {
    reportText += `\n📅 【未來 7 天財報預告】\n${upcomingEarningsText}`;
  }

  // 【2026-10-17】昨日回顧：過去 24h 已公布的高衝擊數據（實際 vs 預期）
  const yesterdayObj = new Date(Date.UTC(tyY, tyM - 1, tyD - 1));
  const yesterdayStr = yesterdayObj.toISOString().split('T')[0];
  const yEvents = await fetchEconomicEvents(`${yesterdayStr}T00:00:00Z`, `${taipeiTodayStr}T00:00:00Z`);
  const yPublished = yEvents
    .filter(e => !e.isMock)
    .filter(e => isFrontPageWorthy(e) && e.actual && String(e.actual).trim() !== '') // 【2026-12-20】與晨報/前瞻對齊：三星＋白名單二星
    .sort((a, b) => `${a.date}T${a.time||'00:00'}`.localeCompare(`${b.date}T${b.time||'00:00'}`));
  if (yPublished.length > 0) {
    reportText += `\n\n📊 【昨日數據回顧】\n`;
    groupEvents(yPublished).forEach(({ main: e, rest }, idx) => {
      const star2 = e.importance === 2 ? '🔸次高 ' : '';
      reportText += `${idx + 1}. ${star2}【${e.title}】\n`;
      reportText += `   ✅ 實際: ${e.actual}　預測: ${e.consensus || '無'}　前值: ${e.previous || '無'}\n`;
      reportText += foldedSubLine(rest, 'actual');
    });
  }

  // 【2026-10-17】明日前瞻：下一個交易窗口（明日 08:00～後日 08:00）高衝擊預告
  const dayAfterObj = new Date(Date.UTC(tyY, tyM - 1, tyD + 2));
  const dayAfterStr = dayAfterObj.toISOString().split('T')[0];
  const tmrEvents = await fetchEconomicEvents(`${taipeiTomorrowStr}T00:00:00Z`, `${dayAfterStr}T00:00:00Z`);
  const tmrHigh = tmrEvents
    .filter(e => !e.isMock)
    .filter(isFrontPageWorthy) // 【2026-10-18】三星＋白名單二星
    .filter(e => {
      const dt = `${e.date}T${e.time || '00:00'}`;
      return dt >= `${taipeiTomorrowStr}T08:00` && dt <= `${dayAfterStr}T07:59`;
    })
    .sort((a, b) => `${a.date}T${a.time||'00:00'}`.localeCompare(`${b.date}T${b.time||'00:00'}`));
  if (tmrHigh.length > 0) {
    reportText += `\n\n🔮 【明日前瞻預告】\n`;
    groupEvents(tmrHigh).forEach(({ main: e, rest }, idx) => {
      const crossDay = e.date !== taipeiTomorrowStr ? ` (${e.date})` : '';
      const star2 = e.importance === 2 ? '🔸次高 ' : '';
      reportText += `${idx + 1}. ${star2}【${e.title}】${crossDay} ⏱️ ${e.time}\n`;
      reportText += `   📊 預測值: ${e.consensus || '無'}　📉 前值: ${e.previous || '無'}\n`;
      reportText += foldedSubLine(rest, 'forecast');
    });
  }

  return reportText.trim();
}

// 晨報核心推播函數（解耦：可被任何觸發源調用）
async function sendMorningReport(triggeredBy) {
  if (!lineClient) {
    console.warn(`⚠️ [晨報] 觸發源: ${triggeredBy} | LINE Client 未初始化，跳過推播。`);
    return { ok: false, reason: 'LINE client not initialized' };
  }
  const targetId = process.env.LINE_USER_ID || process.env.LINE_GROUP_ID;
  if (!targetId) {
    console.warn(`⚠️ [晨報] 觸發源: ${triggeredBy} | 未設定 LINE_USER_ID 或 LINE_GROUP_ID，跳過推播。`);
    return { ok: false, reason: 'No target LINE ID configured' };
  }
  try {
    const reportText = await generateDailyReportText();
    await lineClient.pushMessage(targetId, { type: 'text', text: reportText });
    console.log(`✅ [晨報] 觸發源: ${triggeredBy} | 晨報已成功推播至 LINE。`);
    return { ok: true };
  } catch (err) {
    console.error(`❌ [晨報] 觸發源: ${triggeredBy} | 推播失敗:`, err.message);
    return { ok: false, reason: err.message };
  }
}

// ==========================================
// Cron 系統全域狀態變數
// ==========================================

// 【優化一】並發防禦鎖：防止 cron-job.org 重試觸發雙胞胎推播
let isReportingActive = false;

// 今日成功鎖：同一天已成功發送則全面封鎖後續重試
let cronLastSuccessDate = '';

// ==========================================
// 【2026-11-13 Argon P2】晨報狀態持久化（GitHub Gist）
// Render 免費方案檔案系統為暫時性，重啟後記憶體狀態歸零 → 同日重觸發可能重複發晨報。
// 狀態存於 secret gist 的 STATE_FILE：{ lastSuccessDate, claim: { date, instance, at } | null }
// 未設定 GIST_ID / GIST_TOKEN 時全部 no-op，退回原記憶體行為。
// Gist 讀寫失敗一律 fail-open（照常發送、靠記憶體鎖），寧可罕見重複也不漏發晨報。
// ==========================================
const GIST_ID = process.env.GIST_ID || '';
const GIST_TOKEN = process.env.GIST_TOKEN || '';
const STATE_FILE = 'macro-terminal-state.json';
const STATE_ENABLED = !!(GIST_ID && GIST_TOKEN);
const INSTANCE_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
// 佔位有效期：涵蓋 1 次發送 + MAX_RETRIES × 5 分鐘重試（≈15 分）再加緩衝；超過視為前一個容器已死、可接手
const CLAIM_TTL_MS = 25 * 60 * 1000;
const CLAIM_SETTLE_MS = 9000;          // 佔位後二次回讀前的等待，須長於 8s 寫入逾時
const STATE_WRITE_MAX_ATTEMPTS = 3;    // 讀-合併-寫最多重試次數
const STATE_RETRY_JITTER_MS = 1500;    // 重試前隨機抖動上限

function gistHeaders() {
  return {
    Authorization: `Bearer ${GIST_TOKEN}`,
    Accept: 'application/vnd.github+json',
    'User-Agent': 'financial-macro-terminal',
    'X-GitHub-Api-Version': '2022-11-28'
  };
}

async function readPersistedState() {
  if (!STATE_ENABLED) return null;
  try {
    const res = await axios.get(`https://api.github.com/gists/${GIST_ID}`, { headers: gistHeaders(), timeout: 8000 });
    const file = res.data && res.data.files && res.data.files[STATE_FILE];
    if (!file || !file.content) return { lastSuccessDate: '', claim: null };
    const parsed = JSON.parse(file.content);
    return { lastSuccessDate: parsed.lastSuccessDate || '', claim: parsed.claim || null };
  } catch (err) {
    console.error(`❌ [狀態持久化] 讀取 Gist 失敗（退回記憶體鎖）: ${err.message}`);
    return null;
  }
}

async function writePersistedState(state) {
  if (!STATE_ENABLED) return false;
  try {
    // 【2026-11-16 P2】絕不送空內容：Gist PATCH 空/null content 會刪檔。送前先驗證序列化結果可回解且含必要欄位。
    const content = JSON.stringify(state, null, 2);
    const check = content ? JSON.parse(content) : null;
    if (!check || typeof check !== 'object' || typeof check.lastSuccessDate !== 'string') {
      console.error('❌ [狀態持久化] 拒絕寫入：狀態內容不完整。');
      return false;
    }
    await axios.patch(`https://api.github.com/gists/${GIST_ID}`,
      { files: { [STATE_FILE]: { content } } },
      { headers: gistHeaders(), timeout: 8000 });
    return true;
  } catch (err) {
    console.error(`❌ [狀態持久化] 寫入 Gist 失敗: ${err.message}`);
    return false;
  }
}

// 啟動先讀 lastSuccessDate（端點會 await 這個 promise 再判斷）
const persistedStateReady = (async () => {
  if (!STATE_ENABLED) {
    console.log('ℹ️ [狀態持久化] 未設定 GIST_ID / GIST_TOKEN，晨報成功鎖僅存記憶體。');
    return;
  }
  const st = await readPersistedState();
  if (st && st.lastSuccessDate && st.lastSuccessDate > cronLastSuccessDate) {
    cronLastSuccessDate = st.lastSuccessDate;
  }
  console.log(`🗄️ [狀態持久化] 啟動載入 lastSuccessDate=${cronLastSuccessDate || '(無)'}，instance=${INSTANCE_ID}`);
})();

// 發送前檢查＋佔位。回傳 true = 可發送；false = 今日已發或他容器佔位中
async function checkAndClaimMorningReport(todayStr) {
  await persistedStateReady;
  if (!STATE_ENABLED) return true;
  const st = await readPersistedState();
  if (!st) return true; // 讀取失敗 fail-open
  if (st.lastSuccessDate === todayStr) {
    cronLastSuccessDate = todayStr;
    console.log(`🔒 [狀態持久化] Gist 顯示今日晨報已發（${todayStr}），跳過。`);
    return false;
  }
  const c = st.claim;
  if (c && c.date === todayStr && c.instance !== INSTANCE_ID && Date.now() - c.at < CLAIM_TTL_MS) {
    console.warn(`🔐 [狀態持久化] 今日晨報已由其他容器（${c.instance}）佔位中，跳過。`);
    return false;
  }
  // 【2026-11-16 P2】原子寫入：Gist API 無條件式更新（官方「Update a gist」文件未列 If-Match/ETag 等前置條件，2026-11-16 查證），
  // 故採「讀-合併-整檔單次 PATCH-回讀驗證意圖-抖動重試」＋ 佔位後二次回讀（settle 後仍屬自己才發送）。
  // 殘餘競態：他容器的 PATCH 在伺服器端延遲生效超過 CLAIM_SETTLE_MS（>8s 寫入逾時）才落地，仍可能雙發；
  // 此時寧可罕見重複也不漏發（fail-open 取向不變）。
  let cur = st;
  for (let attempt = 0; attempt < STATE_WRITE_MAX_ATTEMPTS; attempt++) {
    const merged = { lastSuccessDate: maxDateStr(cur.lastSuccessDate, cronLastSuccessDate), claim: { date: todayStr, instance: INSTANCE_ID, at: Date.now() } };
    const ok = await writePersistedState(merged);
    if (!ok) return true; // 寫入失敗 fail-open
    const verify = await readPersistedState();
    if (!verify) return true; // 回讀失敗 fail-open
    if (verify.lastSuccessDate === todayStr) { cronLastSuccessDate = todayStr; return false; }
    if (isOtherLiveClaim(verify.claim, todayStr)) {
      console.warn(`🔐 [狀態持久化] 佔位被其他容器（${verify.claim.instance}）搶先，跳過。`);
      return false;
    }
    if (verify.claim && verify.claim.instance === INSTANCE_ID) {
      // 第二次回讀：等過 settle 時間（長於寫入逾時），確認遲到的他方寫入沒有蓋掉自己
      await new Promise(r => setTimeout(r, CLAIM_SETTLE_MS));
      const again = await readPersistedState();
      if (!again) return true;
      if (again.lastSuccessDate === todayStr) { cronLastSuccessDate = todayStr; return false; }
      if (isOtherLiveClaim(again.claim, todayStr)) {
        console.warn(`🔐 [狀態持久化] settle 後佔位被其他容器（${again.claim.instance}）取得，跳過。`);
        return false;
      }
      if (again.claim && again.claim.instance === INSTANCE_ID) return true;
      cur = again;
    } else {
      cur = verify; // 佔位被清空/覆寫（非他人有效佔位）：以最新狀態重新合併
    }
    await new Promise(r => setTimeout(r, Math.floor(Math.random() * STATE_RETRY_JITTER_MS)));
    const fresh = await readPersistedState();
    if (!fresh) return true;
    if (fresh.lastSuccessDate === todayStr) { cronLastSuccessDate = todayStr; return false; }
    if (isOtherLiveClaim(fresh.claim, todayStr)) return false;
    cur = fresh;
  }
  console.warn('⚠️ [狀態持久化] 佔位多次驗證不一致，fail-open 照常發送。');
  return true;
}

function maxDateStr(a, b) { return (a || '') >= (b || '') ? (a || '') : (b || ''); } // YYYY-MM-DD 字典序即時間序
function isOtherLiveClaim(c, todayStr) {
  return !!(c && c.date === todayStr && c.instance !== INSTANCE_ID && Date.now() - c.at < CLAIM_TTL_MS);
}

// 成功後寫回；放棄時釋放佔位（保留 lastSuccessDate），讓手動重觸發可接手
async function persistMorningReportResult(todayStr, success) {
  if (!STATE_ENABLED) return;
  // 【2026-11-16 P2】讀-合併-寫：lastSuccessDate 取 max（不倒退）；只清自己的佔位，不蓋掉他容器的有效佔位；回讀驗證意圖，不符則重試
  const intended = success ? todayStr : (cronLastSuccessDate || '');
  for (let attempt = 0; attempt < STATE_WRITE_MAX_ATTEMPTS; attempt++) {
    const cur = await readPersistedState();
    if (!cur) return; // 讀取失敗 fail-open（不盲寫）
    const keepClaim = cur.claim && cur.claim.instance !== INSTANCE_ID ? cur.claim : null;
    const merged = { lastSuccessDate: maxDateStr(cur.lastSuccessDate, intended), claim: keepClaim };
    if (!(await writePersistedState(merged))) return;
    const v = await readPersistedState();
    if (!v) return;
    const claimOk = !v.claim || v.claim.instance !== INSTANCE_ID;
    if (v.lastSuccessDate >= merged.lastSuccessDate && claimOk) return;
    await new Promise(r => setTimeout(r, Math.floor(Math.random() * STATE_RETRY_JITTER_MS)));
  }
  console.warn('⚠️ [狀態持久化] 結果寫回多次驗證不一致，放棄（記憶體鎖仍生效）。');
}

// 自癒重試參數
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 5 * 60 * 1000; // 5 分鐘

// ==========================================
// 【優化三】總監 LINE 即時回報輔助函數
// 失敗/重試/放棄時，強制通知 LINE_USER_ID（與主推播共用同一變數）
// ==========================================
async function notifyAdmin(message) {
  if (!lineClient) return;
  const adminId = process.env.LINE_USER_ID;  // 對齊 Render 後台實際變數名稱
  if (!adminId) return;
  try {
    await lineClient.pushMessage(adminId, { type: 'text', text: message });
  } catch (err) {
    console.error('❌ [總監通報] 通知失敗:', err.message);
  }

}

// ==========================================
// 【優化二】週末差別化晨報選擇器
// 根據台北時間星期幾，選擇對應的報告生成器
// ==========================================
async function generateSmartReportText() {
  const dow = getTaipeiDayOfWeek(); // 0=週日, 6=週六
  if (dow === 6) {
    console.log('📊 [晨報] 今日為週六，產生週末週報回顧...');
    return await generateWeeklyReviewText();
  } else if (dow === 0) {
    console.log('🔮 [晨報] 今日為週日，產生下週前瞻預告...');
    return await generateWeeklyPreviewText();
  } else {
    console.log('📢 [晨報] 平日模式，產生 24h 滾動窗口晨報...');
    return await generateDailyReportText();
  }
}

// ==========================================
// 外部 Cron 觸發端點 (供 cron-job.org 每日 UTC 00:00 = 台北 08:00 呼叫)
// GET /api/cron/morning-report
// 網址：https://financial-macro-terminal.onrender.com/api/cron/morning-report
//
// 【根治方案】架構：強隔離非同步 + Connection:close 強制斷開 TCP
//   ★ 32秒問題根本原因：HTTP/1.1 Keep-Alive 讓 TCP 連線保持開啟直到背景工作結束
//   ★ 修復：回傳前強制設定 Connection: close，讓客戶端收到回應後立即釋放 TCP 連線
//   ★ 效果：cron-job.org 收到 200 OK 後立刻計為成功，不再等待 TCP 關閉
// ==========================================
app.get('/api/cron/morning-report', (req, res) => {
  // 【2026-10-17 安全修復】cron 觸發端點驗證：必須帶對 secret
  // （?secret=xxx 或 X-Cron-Secret header），否則 403。
  // 【2026-12-30 安全修復】改 fail-closed：CRON_SECRET 未設定時直接拒絕，
  // 不再 fail-open 讓任何人觸發晨報。（2026-12-30 已查證 Render 上 secret 有設、
  // 錯誤 secret 回 403 且當日晨報正常推播，fail-closed 不會斷晨報。）
  const cronSecret = process.env.CRON_SECRET || '';
  const providedSecret = String(req.query.secret || req.headers['x-cron-secret'] || '');
  if (!cronSecret) {
    console.error(`🚫 [晨報端點] CRON_SECRET 未設定，fail-closed 拒絕觸發。`);
    return res.status(500).send('CRON_SECRET not configured');
  }
  const secretBuf = Buffer.from(cronSecret);
  const providedBuf = Buffer.from(providedSecret);
  if (providedBuf.length !== secretBuf.length || !crypto.timingSafeEqual(providedBuf, secretBuf)) {
    console.warn(`🚫 [晨報端點] secret 驗證失敗，拒絕觸發。`);
    return res.status(403).send('Forbidden');
  }

  const triggerTime = new Date().toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' });
  console.log(`🌅 [晨報端點] 收到外部 Cron 請求，台北時間: ${triggerTime}`);

  // Mutex 鎖：若已有任務執行中，立刻秒回並中斷，防雙胞胎推播
  if (isReportingActive) {
    console.warn(`🔐 [Mutex 鎖] 已有晨報任務執行中，忽略本次重複觸發。`);
    const body = JSON.stringify({ success: true });
    res.set('Connection', 'close');
    res.set('Content-Type', 'application/json; charset=utf-8');
    res.set('Content-Length', Buffer.byteLength(body));
    return res.status(200).end(body);
  }

  // 鎖定 Mutex
  isReportingActive = true;

  // ★★★ 關鍵修復：強制設定 Connection: close ★★★
  // 讓 HTTP 客戶端（cron-job.org）在收到本 Response 後立即關閉 TCP 連線
  // 而不是等到 Keep-Alive 超時或背景工作結束，徹底根治 32 秒計時問題
  // Content-Length 明確告知客戶端 body 長度，防止「輸出過大」誤報
  const responseBody = JSON.stringify({ success: true });
  res.set('Connection', 'close');
  res.set('Content-Type', 'application/json; charset=utf-8');
  res.set('Content-Length', Buffer.byteLength(responseBody));
  res.status(200).end(responseBody);

  // 所有核心大邏輯完全移入 setImmediate，確保 response 已發出後才開始執行
  // 使用立即執行非同步函數（async IIFE），包含完整的週末/工作日邏輯與風控
  setImmediate(async () => {
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });

    // 今日成功鎖：已成功發出則全面跳過（防重複推播）
    if (cronLastSuccessDate === todayStr) {
      console.log(`🔒 [背景晨報] 今日晨報已成功發出（${todayStr}），跳過。`);
      isReportingActive = false;
      return;
    }

    // 【2026-11-13 Argon P2】跨重啟防重：先讀 Gist 檢查今日是否已發，並佔位
    if (!(await checkAndClaimMorningReport(todayStr))) {
      isReportingActive = false;
      return;
    }

    // 定義本次推播任務的遞迴重試執行器
    async function attemptReport(retryCount) {
      const targetId = process.env.LINE_USER_ID || process.env.LINE_GROUP_ID;

      try {
        if (retryCount > 0) {
          console.warn(`⚠️ [自癒系統點火] 晨報發送失敗，正在進行第 ${retryCount} 次非同步自動補發...`);
        } else {
          console.log(`⚙️ [背景晨報] 開始執行數據抓取與 LINE 推播...`);
        }

        // 防空：lineClient 與 targetId 必須存在
        if (!lineClient) throw new Error('LINE client not initialized');
        if (!targetId) throw new Error('No target LINE ID configured (LINE_USER_ID / LINE_GROUP_ID)');

        // 時區檢查 → 週末 / 工作日差別化報告生成
        const reportText = await generateSmartReportText();

        // 防空：若 report 為空或 null，補一句預設文字
        const finalText = (reportText && reportText.trim().length > 0)
          ? reportText
          : '本日無重大高衝擊總經事件。';

        await lineClient.pushMessage(targetId, { type: 'text', text: finalText });

        // 成功：鎖定今日、釋放 Mutex
        cronLastSuccessDate = todayStr;
        isReportingActive = false;
        await persistMorningReportResult(todayStr, true); // 【2026-11-13 Argon P2】成功後寫回 Gist
        if (retryCount > 0) {
          console.log(`✅ [自癒成功] 晨報已於第 ${retryCount} 次重試中順利補發完畢。`);
          if (targetId) {
            try {
              await lineClient.pushMessage(targetId, {
                type: 'text',
                text: `✅ [終端機自癒回報] 晨報已於第 ${retryCount} 次重試中成功補發！`
              });
            } catch (_) {}
          }
        } else {
          console.log(`✅ [背景晨報] 推播完成。`);
        }

      } catch (error) {
        console.error(`❌ [背景晨報] 第 ${retryCount} 次執行失敗: ${error.message}`);

        // 風控回報：每次失敗立刻 pushMessage 給 LINE_USER_ID
        if (lineClient && targetId) {
          try {
            if (retryCount < MAX_RETRIES) {
              const delayMin = RETRY_DELAY_MS / 60000;
              await lineClient.pushMessage(targetId, {
                type: 'text',
                text: `🚨 [終端機自癒回報] 晨報發生異常（${error.message}）。\n自癒系統已點火，將於 ${delayMin} 分鐘後進行第 ${retryCount + 1} 次自動重試。`
              });
            } else {
              await lineClient.pushMessage(targetId, {
                type: 'text',
                text: `🚨 [終端機自癒放棄] 晨報歷經 ${MAX_RETRIES} 次自動重試仍失敗（最後錯誤：${error.message}）。\n今日自動補發已終止，請手動至 Render 日誌排查根本原因。`
              });
            }
          } catch (notifyErr) {
            console.error('❌ [風控回報] 推送失敗通知錯誤:', notifyErr.message);
          }
        }

        // 排程重試或放棄
        if (retryCount < MAX_RETRIES) {
          const nextRetry = retryCount + 1;
          const delayMin = RETRY_DELAY_MS / 60000;
          console.warn(`⏳ [自癒排程] 將於 ${delayMin} 分鐘後自動觸發第 ${nextRetry} 次補發...`);
          // isReportingActive 保持 true，阻止外部重複觸發
          setTimeout(() => attemptReport(nextRetry), RETRY_DELAY_MS);
        } else {
          // 達到重試上限，釋放鎖讓明天可以重新觸發
          isReportingActive = false;
          await persistMorningReportResult(todayStr, false); // 【2026-11-13 Argon P2】釋放佔位
          console.error(`🚨 [自癒放棄] 已達最大重試上限（${MAX_RETRIES} 次），今日晨報補發終止。`);
        }
      }
    }

    // 啟動第 0 次嘗試
    await attemptReport(0);
  });
});




// 即時數據發布捷報 (每30秒背景輪詢今日數據發布狀態)
const liveActualCache = {};
let isFirstLiveLoad = true;

async function checkLiveEventActuals() {
  try {
    const now = new Date();
    // 【BUG FIX】原來用 toISOString().split('T')[0] 取 UTC 日期
    // 導致台北時間 00:00-07:59（UTC 前一天 16:00-23:59）查詢到错誤的前一天事件
    // 修復：改用台灣時區日期，確保凸馨 重磅數據即時偵測覆蓋台灣全天
    const taipeiDateStr = now.toLocaleDateString('en-CA', { timeZone: 'Asia/Taipei' });
    // 查詢範圍：台灣今日 00:00 ~ 23:59（UTC: 前一天 16:00 ~ 當天 15:59）
    const fromStr = `${taipeiDateStr}T00:00:00+08:00`;
    const toStr   = `${taipeiDateStr}T23:59:59+08:00`;
    
    const processed = await fetchEconomicEvents(fromStr, toStr, { force: true }); // 【2026-11-07 Argon #6】快報繞過 1 小時快取，30 秒輪詢才是真的 30 秒

    const toFlash = []; // 【2026-12-30】同組摺疊：本輪新公布先收集，同組只發一則（主行＋同組子行），不延遲、不丟棄
    for (const event of processed) {
      if (event.importance === 3 && event.type === 'macro' && !event.isMock) { // 【2026-11-07 Argon #7】mock 事件永不推播
        const cacheKey = event.id;
        const currentActual = event.actual || "";
        
        if (currentActual !== "") {
          const cachedActual = liveActualCache[cacheKey];
          if (cachedActual === undefined || cachedActual === "") {
            liveActualCache[cacheKey] = currentActual;
            // 【2026-11-07 Argon #7】「未公佈→公佈」的正常轉變一律推播；首輪載入/快取重建時冒出的既存實際值，只補發公佈 20 分鐘內的，禁止把整天舊數據當捷報重推、也禁止靜默吞掉剛公佈的數據
            const eventTs = new Date(`${event.date}T${event.time || '00:00'}:00+08:00`).getTime();
            const minsAgo = (Date.now() - eventTs) / 60000;
            const isTransition = cachedActual === "";
            if (isTransition || (minsAgo >= -5 && minsAgo <= 20)) {
              toFlash.push(event);
            }
          }
        } else {
          if (liveActualCache[cacheKey] === undefined) {
            liveActualCache[cacheKey] = "";
          }
        }
      }
    }
    
    for (const g of groupEvents(toFlash)) {
      await sendLiveDataFlash(g.main, g.rest);
    }

    if (isFirstLiveLoad) {
      isFirstLiveLoad = false;
    }
  } catch (err) {
    // 靜默容錯
  }
}

async function sendLiveDataFlash(event, rest = []) {
  if (!lineClient) return;
  try {
    const targetId = process.env.LINE_USER_ID || process.env.LINE_GROUP_ID;
    if (!targetId) return;
    
    let deviationText = "";
    let tag = "[無預期數據 ⚪]";
    const t = (event.title || "").toLowerCase();
    
    if (event.consensus && event.actual) {
      const actVal = parseScaledValue(event.actual);
      const consVal = parseScaledValue(event.consensus);
      if (!isNaN(actVal) && !isNaN(consVal)) {
        const unitMatch = String(event.actual).trim().match(/([KMB%])$/i);
        const unit = unitMatch ? unitMatch[1].toUpperCase() : "";
        const unitMult = { K: 1e3, M: 1e6, B: 1e9 }[unit] || 1;
        const diff = parseFloat(((actVal - consVal) / unitMult).toFixed(2));
        const sign = diff > 0 ? "+" : "";
        deviationText = ` (偏差: ${sign}${diff}${unit})`;
        
        const isInflation = t.includes("cpi") || t.includes("pce") || t.includes("消費者物價指數") || t.includes("個人消費支出") || t.includes("inflation") || t.includes("通膨");
        const isEconomy = t.includes("nonfarm") || t.includes("non-farm") || t.includes("non farm") || t.includes("非農") || t.includes("gdp") || t.includes("國內生產總值") || t.includes("retail sales") || t.includes("零售銷售");
        
        if (Math.abs(diff) < 0.001) {
          tag = "[符合預期 ⚪]";
        } else if (isInflation) {
          tag = diff < 0 ? "[利多 / 美元轉弱 🟢]" : "[利空 / 美元飆升 🔴]";
        } else if (isEconomy) {
          tag = diff > 0 ? "[利多 🟢]" : "[利空 🔴]";
        } else {
          if (event.compareType === 'higher-better') {
            tag = diff > 0 ? "[利多 🟢]" : "[利空 🔴]";
          } else if (event.compareType === 'lower-better') {
            tag = diff < 0 ? "[利多 🟢]" : "[利空 🔴]";
          } else {
            tag = "[中性 ⚪]";
          }
        }
      }
    }
    
    let text = `===================\n`;
    text += `🔥 [重磅數據捷報] ${event.title}\n`;
    text += `判斷：${tag}\n`;
    text += `實際值：${event.actual}${deviationText}\n`;
    text += `預測值：${event.consensus || '無'}\n`;
    // ★ 前值修正 (Revision) 標記
    if (event.is_revised && event.original_previous) {
      text += `前值：${event.previous} ⚠️(前值修正，原為 ${event.original_previous})\n`;
    } else {
      text += `前值：${event.previous || '無'}\n`;
    }
    if (rest.length) {
      text += `同組：${rest.map(e => `${shortTitle(e.title)} ${e.actual}（預測 ${e.consensus || '無'}）`).join('、')}\n`;
    }
    text += `===================`;

    await lineClient.pushMessage(targetId, {
      type: 'text',
      text: text
    });
  } catch (err) {
    // 靜默容錯
  }
}
// 啟動即時發布檢測
setInterval(checkLiveEventActuals, 30000);

// 【2026-10-17】健康檢查端點：供 UptimeRobot / 外部看門狗監控服務存活
// 用法：GET /api/health → { status: 'ok', ... }
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    time: new Date().toISOString(),
    uptimeSec: Math.floor(process.uptime()),
    finnhub: !!process.env.FINNHUB_API_KEY,
    finnhubCallsLastMin: finnhubCallsLastMin(), // 【2026-10-17】額度水位（免費上限 60/min）
    finnhubLimitPerMin: 60,
    line: !!lineClient,
    watchlist: activeTickers.size,
    stateBackend: STATE_ENABLED ? 'gist' : 'memory', // 【2026-11-13 Argon P2】晨報成功鎖持久化後端
    cronLastSuccessDate: cronLastSuccessDate || null
  });
});

app.listen(PORT, () => {
  console.log(`✅ 財經終端機伺服器正在運行: http://localhost:${PORT}`);
});
