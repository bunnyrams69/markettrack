const express = require("express");
const cors = require("cors");
const path = require("path");

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

// ── In-memory stores ───────────────────────────────────────────────────────
let watchlist = [];
let predictionHistory = [];
let alerts = [];
let autoCheckInterval = null;

// ── Symbol map ─────────────────────────────────────────────────────────────
const SYMBOL_MAP = {
  "crude oil":"CL=F","oil":"CL=F","gold":"GC=F","silver":"SI=F",
  "natural gas":"NG=F","gas":"NG=F","bitcoin":"BTC-USD","btc":"BTC-USD",
  "ethereum":"ETH-USD","eth":"ETH-USD","s&p 500":"^GSPC","sp500":"^GSPC",
  "nasdaq":"^IXIC","dow jones":"^DJI","dow":"^DJI","nifty 50":"^NSEI",
  "nifty":"^NSEI","sensex":"^BSESN","tesla":"TSLA","apple":"AAPL","aapl":"AAPL",
  "microsoft":"MSFT","google":"GOOGL","amazon":"AMZN","meta":"META",
  "nvidia":"NVDA","netflix":"NFLX","platinum":"PL=F","copper":"HG=F",
};
function resolveSymbol(input){ return SYMBOL_MAP[input.toLowerCase().trim()]||input.toUpperCase(); }

// ── Fetch live USD to INR rate ─────────────────────────────────────────────
async function fetchUSDtoINR() {
  try {
    const res = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/USDINR=X?interval=1d&range=1d", {
      headers: { "User-Agent": "Mozilla/5.0" }
    });
    const data = await res.json();
    const rate = data?.chart?.result?.[0]?.meta?.regularMarketPrice;
    return rate || 84.0;
  } catch {
    return 84.0; // fallback rate
  }
}

// ── Convert price to INR if needed ────────────────────────────────────────
function toINR(price, currency, usdInrRate) {
  if (!price) return null;
  if (currency === "INR") return price; // already INR (Nifty, Sensex)
  if (currency === "USD" || currency === "USX") return price * usdInrRate;
  if (currency === "GBp") return (price / 100) * usdInrRate * 1.27; // pence to GBP to USD to INR approx
  return price * usdInrRate; // default: assume USD
}

// ── Fetch Yahoo Finance price (TODAY's data) ──────────────────────────────
async function fetchPrice(symbol) {
  // Use 1-minute interval for today's intraday data
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=1d`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!res.ok) throw new Error(`Yahoo error: ${res.status}`);
  const data = await res.json();
  const meta = data?.chart?.result?.[0]?.meta;
  const quotes = data?.chart?.result?.[0]?.indicators?.quote?.[0];
  if (!meta) throw new Error("No data");

  // Get today's price points (every 5 min), last 6 points for the mini chart
  const closes = (quotes?.close || []).filter(Boolean);
  const opens = (quotes?.open || []).filter(Boolean);
  const highs = (quotes?.high || []).filter(Boolean);
  const lows = (quotes?.low || []).filter(Boolean);

  // Today open is first candle open
  const todayOpen = opens[0] || meta.chartPreviousClose;
  const todayHigh = Math.max(...highs) || meta.regularMarketDayHigh;
  const todayLow = Math.min(...lows) || meta.regularMarketDayLow;

  // Last 6 price points for intraday chart
  const intradayPoints = closes.slice(-6);

  return {
    symbol: meta.symbol,
    name: meta.longName || meta.shortName || meta.symbol,
    price: meta.regularMarketPrice,
    prevClose: meta.chartPreviousClose || meta.previousClose,
    todayOpen,
    dayHigh: meta.regularMarketDayHigh || todayHigh,
    dayLow: meta.regularMarketDayLow || todayLow,
    volume: meta.regularMarketVolume,
    currency: meta.currency || "USD",
    marketState: meta.marketState || "REGULAR",
    intradayPoints,         // for today's mini chart
    fiftyTwoWeekHigh: meta.fiftyTwoWeekHigh,
    fiftyTwoWeekLow: meta.fiftyTwoWeekLow,
    regularMarketTime: meta.regularMarketTime,
  };
}

// ── Fetch news ─────────────────────────────────────────────────────────────
async function fetchNews(symbol) {
  try {
    const url = `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(symbol)}&region=US&lang=en-US`;
    const res = await fetch(url, { headers:{"User-Agent":"Mozilla/5.0"} });
    const text = await res.text();
    const items = [];
    const regex = /<item>([\s\S]*?)<\/item>/g;
    let match;
    while ((match=regex.exec(text))!==null && items.length<5) {
      const t = match[1].match(/<title><!\[CDATA\[(.*?)\]\]><\/title>/);
      const d = match[1].match(/<pubDate>(.*?)<\/pubDate>/);
      if (t) items.push({ headline:t[1], source:"Yahoo Finance", time:d?.[1]?.split(" ").slice(0,4).join(" ")||"Today" });
    }
    return items;
  } catch { return []; }
}

// ── Groq AI call ───────────────────────────────────────────────────────────
async function callGroq(apiKey, prompt) {
  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method:"POST",
    headers:{"Content-Type":"application/json","Authorization":`Bearer ${apiKey}`},
    body:JSON.stringify({ model:"llama-3.3-70b-versatile", messages:[{role:"user",content:prompt}], temperature:0.2, max_tokens:2500 })
  });
  if (!res.ok) { const e=await res.json(); throw new Error(e.error?.message||"Groq error"); }
  return (await res.json()).choices?.[0]?.message?.content||"";
}

function parseJSON(text) {
  const clean = text.replace(/```json|```/g,"").trim();
  const s=clean.indexOf("{"),e=clean.lastIndexOf("}");
  if(s===-1)return{};
  try{return JSON.parse(clean.slice(s,e+1));}catch{return{};}
}

function addAlert(symbol, message, type="info") {
  alerts.unshift({ id:Date.now(), symbol, message, type, time:new Date().toLocaleString(), read:false });
  if(alerts.length>50)alerts.pop();
}

function fmt(val, decimals=2) {
  if (val === null || val === undefined) return "N/A";
  return Number(val).toLocaleString("en-IN", { maximumFractionDigits: decimals, minimumFractionDigits: decimals });
}

// ── Auto-check watchlist ───────────────────────────────────────────────────
async function autoCheckWatchlist() {
  console.log(`\n🔄 Auto-check at ${new Date().toLocaleString()}`);
  const usdInrRate = await fetchUSDtoINR();
  for (const item of watchlist) {
    try {
      const yahooSymbol = resolveSymbol(item.symbol);
      const pd = await fetchPrice(yahooSymbol);
      const priceINR = toINR(pd.price, pd.currency, usdInrRate);
      const oldINR = item.lastPriceINR;
      item.lastPrice = pd.price;
      item.lastPriceINR = priceINR;
      item.lastChecked = new Date().toISOString();
      item.currency = pd.currency;

      if (oldINR) {
        const change = ((priceINR - oldINR) / oldINR) * 100;
        if (Math.abs(change) >= 2) {
          const dir = change > 0 ? "📈 UP" : "📉 DOWN";
          addAlert(item.symbol, `${item.symbol} moved ${dir} ${Math.abs(change).toFixed(2)}% → ₹${fmt(priceINR)}`, change>0?"up":"down");
        }
      }
      if (item.targetValue) {
        const target = parseFloat(item.targetValue);
        if (priceINR >= target && (!oldINR || oldINR < target))
          addAlert(item.symbol, `🎯 ${item.symbol} REACHED your target ₹${target}! Now: ₹${fmt(priceINR)}`, "target");
        else if (priceINR < target && (!oldINR || oldINR >= target))
          addAlert(item.symbol, `⚠️ ${item.symbol} fell below ₹${target}! Now: ₹${fmt(priceINR)}`, "warning");
      }
      console.log(`  ✓ ${item.symbol}: ₹${fmt(priceINR)}`);
    } catch(e) { console.log(`  ✗ ${item.symbol}: ${e.message}`); }
  }
}

// ── MARKET DATA endpoint ───────────────────────────────────────────────────
app.post("/api/market", async (req, res) => {
  const { apiKey, symbol, targetValue } = req.body;
  if (!apiKey||!symbol) return res.status(400).json({error:"apiKey and symbol required."});
  try {
    const yahooSymbol = resolveSymbol(symbol);
    let pd;
    try { pd = await fetchPrice(yahooSymbol); }
    catch(e){ return res.status(400).json({error:`Cannot find "${symbol}". Try ticker like AAPL, BTC-USD.`}); }

    // Fetch live INR rate
    const usdInrRate = await fetchUSDtoINR();
    const priceINR = toINR(pd.price, pd.currency, usdInrRate);
    const prevCloseINR = toINR(pd.prevClose, pd.currency, usdInrRate);
    const highINR = toINR(pd.dayHigh, pd.currency, usdInrRate);
    const lowINR = toINR(pd.dayLow, pd.currency, usdInrRate);
    const openINR = toINR(pd.todayOpen, pd.currency, usdInrRate);
    const w52HighINR = toINR(pd.fiftyTwoWeekHigh, pd.currency, usdInrRate);
    const w52LowINR = toINR(pd.fiftyTwoWeekLow, pd.currency, usdInrRate);
    const intradayINR = pd.intradayPoints.map(p => toINR(p, pd.currency, usdInrRate));

    const change = priceINR - prevCloseINR;
    const changePct = prevCloseINR ? (change / prevCloseINR) * 100 : 0;

    const news = await fetchNews(yahooSymbol);
    const newsText = news.length>0 ? news.map((n,i)=>`${i+1}. ${n.headline}`).join("\n") : "No news.";
    const targetContext = targetValue ? `User target: ₹${targetValue}. Current: ₹${fmt(priceINR)}. State ABOVE/BELOW.` : "";

    // Market time info
    const now = new Date();
    const istTime = new Date(now.getTime() + (5.5 * 60 * 60 * 1000));
    const istHour = istTime.getUTCHours(), istMin = istTime.getUTCMinutes();
    const nseOpen = istHour > 9 || (istHour === 9 && istMin >= 15);
    const nseClose = istHour > 15 || (istHour === 15 && istMin >= 30);
    const nseActive = nseOpen && !nseClose;
    const marketSession = nseActive ? "NSE/BSE OPEN" : "NSE/BSE CLOSED";

    const ai = parseJSON(await callGroq(apiKey,
      `Financial analyst. TODAY's data for ${pd.name}:
Current Price: ₹${fmt(priceINR)} (${pd.currency} ${pd.price?.toFixed(2)})
Today Open: ₹${fmt(openINR)} | High: ₹${fmt(highINR)} | Low: ₹${fmt(lowINR)}
Change: ₹${fmt(change)} (${changePct.toFixed(2)}%) vs yesterday close ₹${fmt(prevCloseINR)}
52W High: ₹${fmt(w52HighINR)} | 52W Low: ₹${fmt(w52LowINR)}
Volume: ${pd.volume?.toLocaleString()||"N/A"}
USD/INR Rate: ${usdInrRate.toFixed(2)}
${targetContext}
News: ${newsText}
Respond ONLY raw JSON: {"summary":"3-sentence today's trading summary mentioning INR prices","news_sentiments":["positive","negative","neutral","neutral","neutral"],"target_note":"ABOVE/BELOW ₹X or empty string","market_outlook":"bullish or bearish or neutral","outlook_reason":"one sentence about today's trading"}`
    ));

    res.json({
      asset_name: pd.name,
      asset_type: yahooSymbol.includes("=F")?"Commodity":yahooSymbol.startsWith("^")?"Index":yahooSymbol.includes("-USD")?"Crypto":"Stock",
      // INR prices
      current_price: `₹${fmt(priceINR)}`,
      current_price_usd: `${pd.currency} ${pd.price?.toFixed(2)}`,
      raw_price: priceINR,
      raw_price_usd: pd.price,
      currency: "INR",
      original_currency: pd.currency,
      usd_inr_rate: usdInrRate.toFixed(2),
      today_open: `₹${fmt(openINR)}`,
      change_rupee: `${change>=0?"+":""}₹${fmt(Math.abs(change))}`,
      change_percent: `${changePct>=0?"+":""}${changePct.toFixed(2)}%`,
      direction: change>=0?"up":"down",
      day_high: `₹${fmt(highINR)}`,
      day_low: `₹${fmt(lowINR)}`,
      week_52_high: `₹${fmt(w52HighINR)}`,
      week_52_low: `₹${fmt(w52LowINR)}`,
      prev_close: `₹${fmt(prevCloseINR)}`,
      volume: pd.volume?.toLocaleString()||"N/A",
      intradayPoints: intradayINR,   // today's price movement
      market_outlook: ai.market_outlook||"neutral",
      outlook_reason: ai.outlook_reason||"",
      target_note: ai.target_note||"",
      news: news.map((n,i)=>({...n, sentiment:ai.news_sentiments?.[i]||"neutral"})),
      summary: ai.summary||"Data fetched.",
      market_session: marketSession,
      ist_time: `${String(istHour).padStart(2,"0")}:${String(istMin).padStart(2,"0")} IST`,
      data_as_of: `Live — ${new Date().toUTCString()}`
    });
  } catch(e){ res.status(500).json({error:e.message}); }
});

// ── PREDICTION endpoint ────────────────────────────────────────────────────
app.post("/api/predict", async (req, res) => {
  const { apiKey, symbol, targetValue, marketData } = req.body;
  if (!apiKey||!symbol||!marketData) return res.status(400).json({error:"Missing fields."});
  try {
    const prompt = `Expert financial predictor for Indian traders. ${marketData.asset_name}:
Price: ${marketData.current_price} (${marketData.current_price_usd})
Today Open: ${marketData.today_open} | High: ${marketData.day_high} | Low: ${marketData.day_low}
Change: ${marketData.change_rupee} (${marketData.change_percent}) | Direction: ${marketData.direction}
Prev Close: ${marketData.prev_close} | 52W High: ${marketData.week_52_high} | 52W Low: ${marketData.week_52_low}
Volume: ${marketData.volume} | Outlook: ${marketData.market_outlook}
${targetValue?`Target: ₹${targetValue}`:""} 
News: ${(marketData.news||[]).map((n,i)=>`${i+1}.[${n.sentiment?.toUpperCase()}]${n.headline}`).join(" ")}
Summary: ${marketData.summary}

All price targets must be in Indian Rupees (₹).
Respond ONLY raw JSON: {"prediction":"UP or DOWN","confidence":75,"confidence_label":"High or Medium or Low","short_term":"Today/tomorrow outlook with ₹ price range","long_term":"This week outlook with ₹ price range","price_target_low":0.00,"price_target_high":0.00,"target_value_prediction":"Will REACH/NOT REACH ₹X or empty","key_factors":["f1","f2","f3","f4"],"risks":["r1","r2"],"technical_signals":{"trend":"Uptrend/Downtrend/Sideways","momentum":"Strong/Moderate/Weak","support_level":0.00,"resistance_level":0.00},"recommendation":"one sentence for Indian traders","analysis_summary":"2-3 sentences with ₹ prices"}`;
    const pred = parseJSON(await callGroq(apiKey, prompt));
    predictionHistory.unshift({
      id:Date.now(), symbol, prediction:pred.prediction, confidence:pred.confidence,
      priceAtTime:marketData.raw_price, currency:"INR",
      targetValue, timestamp:new Date().toISOString(),
      shortTerm:pred.short_term, longTerm:pred.long_term,
      actualPrice:null, correct:null, verified:false
    });
    if(predictionHistory.length>30)predictionHistory.pop();
    res.json(pred);
  } catch(e){ res.status(500).json({error:e.message}); }
});

// ── SENTIMENT endpoint ─────────────────────────────────────────────────────
app.post("/api/sentiment", async (req, res) => {
  const { apiKey, symbol, marketData } = req.body;
  if (!apiKey||!symbol||!marketData) return res.status(400).json({error:"Missing fields."});
  try {
    let fearGreed = {score:null,rating:null,available:false};
    try {
      const fgRes = await fetch("https://production.dataviz.cnn.io/index/fearandgreed/graphdata",{headers:{"User-Agent":"Mozilla/5.0","Referer":"https://www.cnn.com/"}});
      if(fgRes.ok){const fg=await fgRes.json();fearGreed={score:Math.round(fg?.fear_and_greed?.score||50),rating:fg?.fear_and_greed?.rating||"",previousClose:Math.round(fg?.fear_and_greed?.previous_close||50),available:true};}
    }catch{}

    const newsText=(marketData.news||[]).map((n,i)=>`${i+1}. ${n.headline}`).join("\n");
    const prompt = `Market sentiment analyst for Indian traders. ${marketData.asset_name}:
Price: ${marketData.current_price} | Change: ${marketData.change_rupee} (${marketData.change_percent})
Today: Open ${marketData.today_open} | High ${marketData.day_high} | Low ${marketData.day_low}
Outlook: ${marketData.market_outlook} | USD/INR: ${marketData.usd_inr_rate}
${fearGreed.available?`Fear&Greed: ${fearGreed.score}/100 (${fearGreed.rating})`:""}
News: ${newsText}
Summary: ${marketData.summary}
Respond ONLY raw JSON: {"overall_sentiment_score":65,"overall_sentiment":"Bullish or Bearish or Neutral or Strongly Bullish or Strongly Bearish","sentiment_breakdown":{"news_sentiment":"Positive/Negative/Neutral","news_score":60,"price_momentum":"Positive/Negative/Neutral","momentum_score":70,"market_mood":"Greedy/Fearful/Neutral","mood_score":55,"global_impact":"Positive/Negative/Neutral","global_score":50},"social_buzz":{"retail_sentiment":"Bullish/Bearish/Neutral","retail_confidence":"High/Medium/Low","trending_topics":["t1","t2","t3"],"buzz_level":"High/Medium/Low"},"global_factors":[{"factor":"name","impact":"Positive/Negative/Neutral","description":"brief for Indian traders"},{"factor":"name","impact":"Positive/Negative/Neutral","description":"brief"},{"factor":"name","impact":"Positive/Negative/Neutral","description":"brief"}],"news_analysis":[{"headline":"text","impact":"High/Medium/Low","sentiment":"positive/negative/neutral","explanation":"why it matters for Indian traders"}],"market_psychology":"2 sentences about Indian market sentiment","sentiment_summary":"2-3 sentences with INR context","sentiment_signal":"BUY or SELL or HOLD or WATCH","signal_reason":"one sentence for Indian traders"}`;
    const sent = parseJSON(await callGroq(apiKey, prompt));
    res.json({...sent, fear_greed:fearGreed, analyzed_at:new Date().toUTCString()});
  } catch(e){ res.status(500).json({error:e.message}); }
});

// ── WATCHLIST endpoints ────────────────────────────────────────────────────
app.get("/api/watchlist", (req, res) => res.json(watchlist));
app.post("/api/watchlist/add", (req, res) => {
  const { symbol, targetValue, apiKey } = req.body;
  if (!symbol) return res.status(400).json({error:"Symbol required."});
  if (watchlist.find(w=>w.symbol.toLowerCase()===symbol.toLowerCase()))
    return res.status(400).json({error:`${symbol} already in watchlist.`});
  watchlist.push({ symbol, targetValue:targetValue||null, apiKey, lastPrice:null, lastPriceINR:null, lastChecked:null, addedAt:new Date().toISOString() });
  addAlert(symbol, `📌 ${symbol} added to watchlist${targetValue?` with target ₹${targetValue}`:""}`, "info");
  res.json({success:true, count:watchlist.length});
});
app.delete("/api/watchlist/:symbol", (req, res) => {
  watchlist = watchlist.filter(w=>w.symbol.toLowerCase()!==req.params.symbol.toLowerCase());
  res.json({success:true});
});

// ── AUTO-CHECK ─────────────────────────────────────────────────────────────
app.post("/api/autocheck/start", (req, res) => {
  const { intervalMinutes=30 } = req.body;
  if (autoCheckInterval) clearInterval(autoCheckInterval);
  autoCheckWatchlist();
  autoCheckInterval = setInterval(autoCheckWatchlist, intervalMinutes*60*1000);
  res.json({success:true, message:`Auto-check every ${intervalMinutes} minutes`});
});
app.post("/api/autocheck/stop", (req, res) => {
  if (autoCheckInterval){clearInterval(autoCheckInterval);autoCheckInterval=null;}
  res.json({success:true});
});
app.get("/api/autocheck/status", (req, res) => res.json({running:!!autoCheckInterval}));

// ── ALERTS ─────────────────────────────────────────────────────────────────
app.get("/api/alerts", (req, res) => res.json(alerts));
app.post("/api/alerts/read/:id", (req, res) => {
  const a=alerts.find(a=>a.id===parseInt(req.params.id));
  if(a)a.read=true;
  res.json({success:true});
});
app.delete("/api/alerts/clear", (req, res) => { alerts=[]; res.json({success:true}); });

// ── HISTORY & ACCURACY ─────────────────────────────────────────────────────
app.get("/api/history", (req, res) => res.json(predictionHistory));
app.post("/api/history/verify/:id", (req, res) => {
  const { correct } = req.body;
  const p=predictionHistory.find(p=>p.id===parseInt(req.params.id));
  if(p){p.correct=correct;p.verified=true;}
  res.json({success:true});
});
app.get("/api/accuracy", (req, res) => {
  const verified=predictionHistory.filter(p=>p.verified);
  const correct=verified.filter(p=>p.correct);
  const bySymbol={};
  verified.forEach(p=>{
    if(!bySymbol[p.symbol])bySymbol[p.symbol]={total:0,correct:0};
    bySymbol[p.symbol].total++;
    if(p.correct)bySymbol[p.symbol].correct++;
  });
  res.json({total:predictionHistory.length,verified:verified.length,correct:correct.length,accuracy:verified.length?Math.round((correct.length/verified.length)*100):0,bySymbol});
});

// ── AI CHAT endpoint ───────────────────────────────────────────────────────
app.post("/api/chat", async (req, res) => {
  const { apiKey, message, marketContext, chatHistory } = req.body;
  if (!apiKey || !message) return res.status(400).json({ error: "Missing fields." });

  try {
    const contextBlock = marketContext ? `
CURRENT MARKET DATA THE USER IS VIEWING:
Asset: ${marketContext.asset_name} (${marketContext.asset_type})
Price: ${marketContext.current_price} | Original: ${marketContext.current_price_usd}
Change Today: ${marketContext.change_rupee} (${marketContext.change_percent}) — ${marketContext.direction?.toUpperCase()}
Today Open: ${marketContext.today_open} | High: ${marketContext.day_high} | Low: ${marketContext.day_low}
Prev Close: ${marketContext.prev_close}
52W High: ${marketContext.week_52_high} | 52W Low: ${marketContext.week_52_low}
Volume: ${marketContext.volume}
Market Outlook: ${marketContext.market_outlook} — ${marketContext.outlook_reason}
USD/INR Rate: ₹${marketContext.usd_inr_rate}
Market Session: ${marketContext.market_session} | Time: ${marketContext.ist_time}
AI Summary: ${marketContext.summary}
` : "No market data fetched yet by the user.";

    // Build conversation history for multi-turn chat
    const messages = [
      {
        role: "system",
        content: `You are MarketTrack AI Assistant — a friendly, expert trading advisor built into a market tracking app used by Indian traders.

Your personality:
- Friendly, clear, and helpful
- You explain things simply — like talking to a friend
- You use both English and occasionally simple Hindi words (like "bhai", "dekho", "accha") to feel relatable to Indian users
- You always mention prices in ₹ Indian Rupees
- You give practical, actionable advice
- You always add a disclaimer that you're not a SEBI-registered advisor

Your expertise:
- Stock markets (NSE, BSE, global markets)
- Commodities (crude oil, gold, silver)
- Crypto (Bitcoin, Ethereum)
- Technical analysis (support, resistance, trends)
- Risk management
- Basic finance concepts

${contextBlock}

Rules:
- Always answer in clear, short paragraphs — not bullet walls
- If asked about the fetched asset, use the data above
- If no market data is loaded, ask them to fetch an asset first
- Keep answers under 200 words unless the question needs detail
- End with a one-line disclaimer if giving buy/sell advice`
      },
      ...(chatHistory || []),
      { role: "user", content: message }
    ];

    const res2 = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: "llama-3.3-70b-versatile",
        messages,
        temperature: 0.5,
        max_tokens: 600,
      })
    });

    if (!res2.ok) {
      const err = await res2.json();
      throw new Error(err.error?.message || "Groq error");
    }

    const data = await res2.json();
    const reply = data.choices?.[0]?.message?.content || "Sorry, I couldn't generate a response.";
    res.json({ reply });

  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

const PORT = process.env.PORT||8080;
app.listen(PORT, ()=>{
  console.log(`\n✅ MarketTrack v4 (INR Edition) running at http://localhost:${PORT}\n`);
});
