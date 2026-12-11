// pages/scripts/sources.mjs
// 데이터 계층 — 국내 시세·수급은 네이버(실패 시 야후 .KS/.KQ), 해외 시세·과거 일봉·환율은 야후, 뉴스는 구글뉴스 RSS(종목 뉴스는 네이버 증권·야후 파이낸스 목록도 — 184차),
// 핵심 판단·종합분석은 Gemini 무료 API. 모두 키 없이(Gemini만 Secret 키) 쓰는 무료 소스이며 외부 의존성 없음.

import { mapLimit, sigMove, prevWeekday } from './util.mjs';
import { allowance, pickModel, isKrSession, krHours } from './aibudget.mjs';
import { MINOR_DISC_RE } from './dart.mjs';
import { usLastClose, usCloseOn } from './calendar.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

// ---------- 캐시 (한 회차 안에서 같은 요청을 다시 보내지 않게) ----------
const cache = new Map();
const krSuffix = new Map(); // 6자리코드 -> '.KS' | '.KQ'
function getCache(k, ttl) { const h = cache.get(k); return h && Date.now() - h.t < ttl ? h.v : null; }
function setCache(k, v) { cache.set(k, { t: Date.now(), v }); return v; }

async function http(url, { as = 'text', timeout = 8000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': UA, 'Accept-Language': 'ko,en;q=0.8' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return as === 'json' ? await res.json() : await res.text();
  } finally { clearTimeout(timer); }
}

function num(v) { if (v == null) return null; const n = parseFloat(String(v).replace(/[^0-9.\-]/g, '')); return Number.isFinite(n) ? n : null; }
function clamp(x, lo, hi) { return Math.max(lo, Math.min(hi, x)); }
function isKRCode(code) { return /^\d{6}$/.test(String(code).trim()); }
function decodeEntities(s) {
  return String(s).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d));
}

// ---------- 야후 차트 ----------
async function yahoo(symbol, { interval = '1d', range = '1d' } = {}) {
  const j = await http(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`, { as: 'json' });
  const r = j?.chart?.result?.[0];
  if (!r?.meta) throw new Error(`야후 응답 없음: ${symbol}`);
  return r.meta;
}

function normalize(symbol, m, fallbackName) {
  const price = m.regularMarketPrice;
  const prevClose = m.chartPreviousClose ?? m.previousClose;
  const change = price != null && prevClose != null ? price - prevClose : null;
  const changePct = change != null && prevClose ? (change / prevClose) * 100 : null;
  const now = Math.floor(Date.now() / 1000);
  const reg = m.currentTradingPeriod?.regular;
  const marketStatus = reg && now >= reg.start && now < reg.end ? 'OPEN' : 'CLOSE';
  return {
    symbol, name: m.shortName || m.longName || fallbackName || symbol, currency: m.currency || 'USD',
    price, prevClose, change, changePct,
    high: m.regularMarketDayHigh ?? null, low: m.regularMarketDayLow ?? null,
    open: m.regularMarketOpen ?? null, volume: m.regularMarketVolume ?? null,
    marketStatus, asOf: m.regularMarketTime ? new Date(m.regularMarketTime * 1000).toISOString() : new Date().toISOString(),
  };
}

// 한국 6자리 코드 -> 야후 심볼(.KS 우선, 실패 시 .KQ)
async function resolveKR(code) {
  if (krSuffix.has(code)) return code + krSuffix.get(code);
  let fallback = null;
  for (const sfx of ['.KS', '.KQ']) {
    try {
      const m = await yahoo(code + sfx);
      if (m.regularMarketPrice != null) {
        // 같은 6자리 코드가 코스피·코스닥에 모두 존재할 수 있고, 한쪽이 펀드(MUTUALFUND)인
        // 경우가 있어 주식(EQUITY)을 우선 선택한다. (예: 440110 → .KS는 펀드, .KQ가 파두)
        if (m.instrumentType === 'EQUITY' || m.instrumentType == null) { krSuffix.set(code, sfx); return code + sfx; }
        if (!fallback) fallback = sfx;
      }
    } catch {}
  }
  if (fallback) { krSuffix.set(code, fallback); return code + fallback; }
  throw new Error(`한국 종목을 찾지 못함: ${code}`);
}

// 시간외 시장 칸(80차, 네이버 overMarketPriceInfo — 넥스트레이드 프리마켓 08:00~08:50·애프터마켓 등). 11/18 사용자 '한눈에 칸은 판단에 쓰니 명확해야' —
// 개장 전 31칸이 모두 어제 종가(0%)라 판단할 거리가 없었다. 칸 이름·값의 뜻(장 구분·가격·등락 방향)을 실제 아침 값으로 확인한 뒤 표시를 정하려고 우선
// 글자·숫자 칸은 그대로, 객체 칸은 name만 남긴다(11/06 응답에 tradingSessionType·overMarketStatus·overPrice·fluctuationsRatio·tradeStopType… 있음)
// 화면이 쓰는 칸만 남긴다(90차 — 80차엔 뜻을 보려고 모두 받아 뒀다: 종목마다 약 20칸 → 9칸, 넥스트레이드 종목 21개면 시세 파일 약 9KB 줄어듦)
const OVER_KEYS = ['tradingSessionType', 'overMarketStatus', 'overPrice', 'compareToPreviousClosePrice', 'compareToPreviousPrice', 'fluctuationsRatio', 'localTradedAt', 'tradeStopType', 'accumulatedTradingVolumeRaw'];
export function overOf(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const out = {};
  for (const k of OVER_KEYS) {
    const v = o[k];
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
    else if (v && typeof v === 'object' && !Array.isArray(v) && typeof v.name === 'string') out[k] = v.name;
  }
  return Object.keys(out).length ? out : null;
}
// 한국 종목 실시간 시세 (네이버 polling, 지연 0분). 미국 IP에서도 동작 확인됨.
async function krStockNaver(code) {
  const j = await http(`https://polling.finance.naver.com/api/realtime/domestic/stock/${code}`, { as: 'json' });
  const d = j?.datas?.[0];
  if (!d || d.closePrice == null) throw new Error('네이버 종목 응답 없음: ' + code);
  const price = num(d.closePrice);
  let change = num(d.compareToPreviousClosePrice);
  let changePct = num(d.fluctuationsRatio);
  const dir = d.compareToPreviousPrice?.name;
  if (dir === 'FALLING') { change = -Math.abs(change ?? 0); changePct = -Math.abs(changePct ?? 0); }
  else if (dir === 'RISING') { change = Math.abs(change ?? 0); changePct = Math.abs(changePct ?? 0); }
  const prevClose = price != null && change != null ? price - change : null;
  return {
    name: d.stockName || code, currency: 'KRW', price, prevClose, change, changePct,
    open: num(d.openPrice), high: num(d.highPrice), low: num(d.lowPrice),
    volume: num(d.accumulatedTradingVolume), // 오늘 아직 체결이 없으면 없음(null) — 화면이 '체결 전'으로 본다
    marketStatus: d.marketStatus || null,
    // 매매 정지(tradeStopType HALTED) — 'market' = 서킷브레이커 같은 시장 전체 정지(tradableStatusCode 'marketOperationHalt'), 'stock' = 그 종목만.
    // 정지 중엔 값이 멈춰 있다(멈추기 직전 가격). 평소엔 이 칸이 없다
    ...(d.tradeStopType?.name === 'HALTED' ? { halt: d.tradableStatusCode === 'marketOperationHalt' ? 'market' : 'stock', haltAt: d.tradableStatusUpdatedAt || null } : {}),
    asOf: d.localTradedAt || new Date().toISOString(),
    ...(overOf(d.overMarketPriceInfo) ? { over: overOf(d.overMarketPriceInfo) } : {}),
  };
}

// 한국 지수 실시간 (네이버). naverSym: 'KOSPI' | 'KOSDAQ'
async function krIndexNaver(naverSym) {
  const j = await http(`https://polling.finance.naver.com/api/realtime/domestic/index/${naverSym}`, { as: 'json' });
  const d = j?.datas?.[0];
  if (!d) throw new Error('네이버 지수 응답 없음: ' + naverSym);
  return {
    price: num(d.closePriceRaw ?? d.closePrice),
    change: num(d.compareToPreviousClosePriceRaw ?? d.compareToPreviousClosePrice),
    changePct: num(d.fluctuationsRatioRaw ?? d.fluctuationsRatio),
    marketStatus: d.marketStatus || null,
  };
}

export async function getQuote(item) {
  const code = String(item.code).trim();
  const market = item.market || (isKRCode(code) ? 'KR' : 'US');
  const key = `q:${code}`;
  const cached = getCache(key, 8000);
  if (cached) return item.name ? { ...cached, name: item.name } : cached;
  try {
    let q;
    if (market === 'KR' && isKRCode(code)) {
      // 한국 종목: 네이버 실시간 우선, 실패하면 야후(.KS/.KQ, 20분 지연)로 폴백
      try { q = { code, market, ...(await krStockNaver(code)), ok: true }; }
      catch { const symbol = await resolveKR(code); q = { code, market, ...normalize(symbol, await yahoo(symbol), item.name), ok: true }; }
    } else {
      q = { code, market, ...normalize(code, await yahoo(code), item.name), ok: true };
    }
    setCache(key, q);
    return item.name ? { ...q, name: item.name } : q;
  } catch (e) {
    return { code, market, name: item.name || code, ok: false, error: String(e.message || e) };
  }
}

// 종목이 많아도 한꺼번에 쏘지 않는다(차단·속도 제한 방지). 5개씩 동시 조회.
const QUOTE_CONCURRENCY = 5;
export async function getQuotes(items) { return mapLimit(items, QUOTE_CONCURRENCY, getQuote); }
// 국내 종목 네이버 실시간만(야후 대체 없음) — 개장 직후 집중 갱신(burst.mjs)용. 실패한 종목은 ok:false(그 종목은 직전 값을 그대로 쓴다)
export async function getKrQuotesLive(items) {
  return mapLimit(items, QUOTE_CONCURRENCY, async (it) => {
    const code = String(it.code).trim();
    try { return { code, market: 'KR', ...(await krStockNaver(code)), ok: true, ...(it.name ? { name: it.name } : {}) }; }
    catch (e) { return { code, market: 'KR', name: it.name || code, ok: false, error: String(e.message || e) }; }
  });
}

// ---------- 미국 시간외(프리·애프터마켓) 가격 ----------
// 정규장 밖에서 증권 앱은 시간외 가격을 보여주는데 대시보드는 정규장 종가뿐이라 '가격이 다르다'고 보이기 쉽다
// (예: 실적 발표 직후 애프터마켓 급변). 야후 차트 5분봉(includePrePost)의 마지막 체결을 시간외 가격으로 쓴다.
// 그 봉이 정규장 시간 안이면 시간외 거래가 아직 없는 것 → null.
export function extFromChart(j) {
  const r = j?.chart?.result?.[0];
  const reg = r?.meta?.currentTradingPeriod?.regular;
  const ts = r?.timestamp || [], close = r?.indicators?.quote?.[0]?.close || [];
  if (!reg || !Number.isFinite(reg.start) || !Number.isFinite(reg.end)) return null;
  for (let i = ts.length - 1; i >= 0; i--) {
    if (close[i] == null || !Number.isFinite(close[i]) || !Number.isFinite(ts[i])) continue;
    const session = ts[i] >= reg.end ? 'post' : ts[i] < reg.start ? 'pre' : null;
    return session ? { session, price: Math.round(close[i] * 10000) / 10000, at: ts[i] * 1000 } : null;
  }
  return null;
}
export async function getUsExt(symbol) {
  const j = await http(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=5m&range=1d&includePrePost=true`, { as: 'json' });
  return extFromChart(j);
}

// ---------- 과거 시세(일봉) ----------
// 야후 차트(무료, 키 불필요)로 약 6개월 일봉 종가를 받아온다 → 과거 등락 차트 + 예측의 입력.
export async function getHistory(item, range = '6mo') {
  const code = String(item.code).trim();
  const market = item.market || (isKRCode(code) ? 'KR' : 'US');
  try {
    const symbol = market === 'KR' && isKRCode(code) ? await resolveKR(code) : code;
    const j = await http(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=${range}`, { as: 'json' });
    const r = j?.chart?.result?.[0];
    const ts = r?.timestamp || [];
    const closes = r?.indicators?.quote?.[0]?.close || [], vols = r?.indicators?.quote?.[0]?.volume || [];
    const out = { dates: [], closes: [] }, vs = [];
    for (let i = 0; i < ts.length; i++) {
      if (closes[i] != null) { out.dates.push(ts[i] * 1000); out.closes.push(Math.round(closes[i] * 100) / 100); vs.push(vols[i]); }
    }
    // 평소 거래량(128차 — 화면 아침 흐름 '평소 거래량'): 같은 응답의 일봉 거래량으로 최근 20거래일 하루 평균(받는 횟수는 그대로) · 지수는 안 씀
    if (market !== 'INDEX') { const v = vol20Of(out.dates, vs, market); if (v) out.vol20 = v; }
    return out.closes.length >= 2 ? out : null;
  } catch { return null; }
}

// 최근 20거래일 하루 평균 거래량 — 오늘(그 시장 날짜) 봉은 장중엔 덜 찬 값이라 빼고, 거래량이 있는 날이 10일 넘을 때만(새로 상장 등 자료가 모자라면 없음)
export function vol20Of(dates, vols, market, now = Date.now()) {
  const tz = market === 'KR' ? 'Asia/Seoul' : 'America/New_York', today = ymdIn(now, tz), list = [];
  for (let i = (dates || []).length - 1; i >= 0 && list.length < 20; i--) {
    const v = Number(vols && vols[i]);
    if (ymdIn(dates[i], tz) !== today && Number.isFinite(v) && v > 0) list.push(v);
  }
  return list.length >= 10 ? Math.round(list.reduce((s, v) => s + v, 0) / list.length) : null;
}

// 고가 시각(128차 — 화면 아침 흐름 '고가 시각'): 국내 종목이 오늘 고가를 처음 찍은 때 — 봇이 고가가 바뀐 것을 본 회차의 체결 시각(아침 1분·평소 5분 간격).
// 장중에 고가가 그대로면 직전 값을 잇고, 바뀌었으면 이번 체결 시각. 오늘 첫 장중 값이면 개장 15분 안일 때만 그 시각(그 뒤 처음 본 종목·배포 직후는 언제 찍었는지 몰라 비움).
// 마감 뒤엔 같은 날·같은 고가일 때만 잇고, 개장 전·지난날 값은 버린다. quotes를 고쳐서 돌려준다(fetch.mjs 정규 회차·burst.mjs 아침 1분이 쓰기 직전에 부름)
export function carryHiAt(prev, quotes, now = Date.now()) {
  const before = new Map((prev?.quotes || []).filter((q) => q && q.market === 'KR').map((q) => [q.code, q]));
  for (const q of quotes || []) {
    if (!q || q.market !== 'KR') continue;
    delete q.hiAt;
    if (!q.ok || !(q.high > 0) || (q.marketStatus !== 'OPEN' && q.marketStatus !== 'CLOSE')) continue;
    const t = Date.parse(q.asOf), obs = Number.isFinite(t) && t <= now ? t : now, day = ymdIn(obs, 'Asia/Seoul');
    const p = before.get(q.code), pt = p ? Date.parse(p.asOf) : NaN;
    const same = !!p && p.high > 0 && (p.marketStatus === 'OPEN' || p.marketStatus === 'CLOSE') && Number.isFinite(pt) && ymdIn(pt, 'Asia/Seoul') === day;
    if (same && p.high === q.high) { if (Number.isFinite(p.hiAt)) q.hiAt = p.hiAt; continue; }
    if (q.marketStatus !== 'OPEN') continue;
    if (same) { q.hiAt = obs; continue; }
    const k = new Date(obs + 9 * 3600e3), min = k.getUTCHours() * 60 + k.getUTCMinutes();
    if (min - krHours(obs)[0] <= 15) q.hiAt = obs;
  }
  return quotes;
}

// 개장 전 국내 시세의 전일 종가(208차): 프리장이 열린 직후(08:00~08:03 무렵) 네이버가 여러 종목의 가격·전일 종가를 전날 저녁 마지막 시간외 가격으로 준다
// (12/11 08:00 46종목 중 33종목 — 삼성전자 186,700원, 정규장 종가 186,900원 · 확인한 11/18~12/11 18거래일 모두 · 08:03 무렵 바로잡힘). 그동안 화면 카드의 '전일 종가'·보유 평가가
// 그 값으로 틀렸다. 야후 일봉(30분마다 받음)의 마지막 봉이 지난날 봉이고 그 종가가 다르면 그 값으로 — 11/18~12/11 18거래일 아침 8시 전 파일에서 늘 전날 봉이
// 마지막이었고 종가가 네이버의 바로잡힌 전일 종가와 모두 같았다(넥스트레이드 기준가는 12/2 안랩이 달라 안 씀). 개장 전엔 가격 = 전일 종가(등락 0).
// 개장 전 모양(가격 = 전일 종가)이 아니거나·일봉이 없거나 오늘 봉이면 그대로, 차이가 10% 넘으면(액면분할·무상증자처럼 기준가가 바뀐 날일 수 있어 — 18거래일 오류 값의 차이는 최대 8.54%) 네이버 값.
// quotes를 고치고 고친 종목 수를 돌려준다(fetch.mjs 정규 회차·burst.mjs 아침 1분이 쓰기 직전에 부름)
export function preCloseFix(quotes, hist, now = Date.now()) {
  const today = ymdIn(now, 'Asia/Seoul');
  let n = 0;
  for (const q of quotes || []) {
    if (!q || !q.ok || q.market !== 'KR' || q.marketStatus !== 'PREOPEN' || !(q.prevClose > 0) || q.price !== q.prevClose) continue;
    const h = hist && hist[q.code], k = Array.isArray(h?.closes) && Array.isArray(h?.dates) ? Math.min(h.closes.length, h.dates.length) : 0;
    const c = k ? Math.round(h.closes[k - 1]) : NaN, t = k ? h.dates[k - 1] : NaN; // 원 단위로(야후 종가의 소수 끝자리)
    if (!(c > 0) || !Number.isFinite(t) || ymdIn(t, 'Asia/Seoul') >= today || c === q.prevClose || Math.abs(q.prevClose - c) > c * 0.1) continue;
    q.price = c; q.prevClose = c; n++;
  }
  return n;
}

// ---------- 지수 + 분위기 ----------
// 한국 지수(코스피·코스닥) — 네이버 실시간, 실패하면 야후(20분 지연). fallback=false면 네이버만(개장 직후 집중 갱신 — 지연 값보다 직전 값이 낫다)
export async function getKrIndices(fallback = true) {
  return Promise.all([['KOSPI', '^KS11', '코스피'], ['KOSDAQ', '^KQ11', '코스닥']].map(async ([naverSym, ySym, name]) => {
    try { return { name, symbol: ySym, currency: 'KRW', ...(await krIndexNaver(naverSym)) }; }
    catch {
      if (!fallback) return null;
      try { const n = normalize(ySym, await yahoo(ySym), name); return { name, symbol: ySym, currency: 'KRW', price: n.price, change: n.change, changePct: n.changePct, marketStatus: n.marketStatus }; }
      catch { return null; }
    }
  }));
}
// ---------- 미국 지수 선물(187차) ----------
// 12/9 사용자 — 시안 A('미국 지수' 칸에 선물 두 줄)를 고름. 국내 장중(한국 9~15시 = 뉴욕 밤)엔 '미국 지수'가 지난 미국 정규장 종가 그대로라, 그 사이 미국 분위기를
// 보려면 거의 24시간 거래되는 지수 선물(CME E-mini — 야후 ES=F·NQ=F)이 필요하다. 등락은 지난 미국 정규장 마감(calendar.mjs usLastClose — 16:00 ET, 조기 폐장일
// 13:00, 휴장일 건너뜀) 때의 선물 값 대비 — '정규장이 끝난 뒤 지금까지'. 야후의 '전일 대비'는 선물 거래일 경계를 개발 중에 확인하지 못해(외부 데이터에 접속하지 않음)
// 쓰지 않고 15분봉으로 직접 센다. 화면은 미국 정규장 밖에서만 보여 준다(docs/app.js futView)
export const US_FUTURES = [['ES=F', 'S&P 500 선물'], ['NQ=F', '나스닥100 선물']];
const FUT_BAR_S = 15 * 60, FUT_NEAR_MS = 30 * 60e3;
const round2 = (x) => Math.round(x * 100) / 100;
export function futFromChart(j, closeMs) {
  const r = j?.chart?.result?.[0], m = r?.meta, ts = r?.timestamp || [], cl = r?.indicators?.quote?.[0]?.close || [];
  if (!m || !Number.isFinite(closeMs)) return null;
  // 마감 때 값 — 마감 시각까지 끝난 마지막 15분봉의 종가 · 그 봉이 마감 30분 안에 끝났고 앞 봉과 15분 간격일 때만(일봉 같은 다른 꼴 응답은 버림)
  let bi = -1;
  for (let i = ts.length - 1; i >= 0; i--) if (Number.isFinite(ts[i]) && (ts[i] + FUT_BAR_S) * 1000 <= closeMs && Number.isFinite(cl[i])) { bi = i; break; }
  if (bi < 1 || closeMs - (ts[bi] + FUT_BAR_S) * 1000 > FUT_NEAR_MS || ts[bi] - ts[bi - 1] !== FUT_BAR_S || !(cl[bi] > 0)) return null;
  const base = cl[bi];
  // 지금 값 — 야후 마지막 체결가·시각(없으면 마지막 봉) · 마감 뒤 체결이 없으면(받은 값이 마감 전 것) 모름
  let li = -1;
  for (let i = ts.length - 1; i >= 0; i--) if (Number.isFinite(ts[i]) && Number.isFinite(cl[i])) { li = i; break; }
  const price = Number.isFinite(m.regularMarketPrice) ? m.regularMarketPrice : li >= 0 ? cl[li] : NaN;
  const at = Number.isFinite(m.regularMarketTime) ? m.regularMarketTime * 1000 : li >= 0 ? ts[li] * 1000 : NaN;
  if (!(price > 0) || !Number.isFinite(at) || at < closeMs) return null;
  return { price: round2(price), change: round2(price - base), changePct: round2(((price - base) / base) * 100), base: round2(base), baseAt: closeMs, at };
}
// 두 선물을 함께 — 받기·읽기에 실패한 것은 뺀다(화면은 남은 것만)
export async function getFutures(now = Date.now()) {
  const closeMs = usLastClose(now);
  const got = await Promise.all(US_FUTURES.map(async ([sym, name]) => {
    try {
      const f = futFromChart(await http(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=15m&range=5d&includePrePost=true`, { as: 'json' }), closeMs);
      return f ? { name, symbol: sym, ...f } : null;
    } catch { return null; }
  }));
  return got.filter(Boolean);
}
// now: 회차 시각(선물 등락의 기준 — 지난 미국 정규장 마감, 187차)
export async function getMarket(now = Date.now()) {
  const cached = getCache('market', 8000);
  if (cached) return cached;
  // 한국 지수: 네이버 실시간 우선(야후 폴백) / 미국 지수·VIX·지수 선물: 야후
  const usDefs = [['^GSPC', 'S&P 500'], ['^IXIC', '나스닥'], ['^VIX', 'VIX']];
  const krIdx = await getKrIndices();
  const [usIdx, futures] = await Promise.all([Promise.all(usDefs.map(async ([sym, name]) => {
    // 마지막 체결 시각(asOf)도 — 미국 장 마감 정리(194차)가 그 장이 끝난 때를 안다
    try { const n = normalize(sym, await yahoo(sym), name); return { name, symbol: sym, currency: 'USD', price: n.price, change: n.change, changePct: n.changePct, marketStatus: n.marketStatus, asOf: n.asOf }; }
    catch { return null; }
  })), getFutures(now)]);
  const indices = [...krIdx, ...usIdx].filter(Boolean);
  const vix = indices.find((i) => i.symbol === '^VIX');
  const mood = computeMood(indices.filter((i) => i.symbol !== '^VIX'), vix?.price, vix?.changePct);

  // 환율 (원/달러, 원/100엔) — 야후 무료 환율
  const fxDefs = [['KRW=X', '원/달러', 1], ['JPYKRW=X', '원/100엔', 100]];
  const fxSettled = await Promise.all(fxDefs.map(async ([sym, name, mult]) => {
    try {
      const m = await yahoo(sym);
      const price = m.regularMarketPrice * mult;
      const prev = (m.chartPreviousClose ?? m.previousClose) * mult;
      const change = price != null && prev != null ? price - prev : null;
      const r = (x) => x == null ? null : Math.round(x * 100) / 100;
      return { name, symbol: sym, price: r(price), change: r(change), changePct: change != null && prev ? (change / prev) * 100 : null };
    } catch { return null; }
  }));
  const forex = fxSettled.filter(Boolean);

  return setCache('market', { indices, vix: vix || null, mood, forex, futures });
}

// 시장 분위기(공포·탐욕) — 개장 직후 집중 갱신(burst.mjs)도 같은 식으로 다시 계산한다
// 개장 전 예상 지수 — 동시호가가 막 시작된 08:55 전 값은 주문이 적어 크게 튄다(실측 08:50 코스피 → 실제 시가: 11/05 -3.6 → -1.7 · 11/06 -12.6 → -8.8 · 11/09 -21.9 → -0.9 · 11/10 +0.4 → +4.8).
// 그 값은 어제 종가·0%로 되돌린다(화면은 그대로 '개장 전') — 개장 5분 전(08:55 · 수능일처럼 10시에 여는 날은 09:55, 46차)부터는 '예상'으로 보여 준다
export function calmExpected(indices, now = Date.now()) {
  const k = new Date(now + 9 * 3600e3);
  if (k.getUTCHours() * 60 + k.getUTCMinutes() >= krHours(now)[0] - 5) return indices;
  return (indices || []).map((i) => (i && i.marketStatus === 'PREOPEN' && i.changePct && Number.isFinite(i.price) && Number.isFinite(i.change)
    ? { ...i, price: Math.round((i.price - i.change) * 100) / 100, change: 0, changePct: 0 } : i));
}
export function computeMood(indices0, vix, vixPct) {
  let score = 50;
  // 개장 전 예상 지수는 분위기에 넣지 않는다(08:50 코스피 -21.86%에 점수가 43 → 13으로 떨어졌다 9시에 40으로) — 어제 종가와 같은 0%로 본다
  const indices = indices0.map((i) => (i && i.marketStatus === 'PREOPEN' ? { ...i, changePct: 0 } : i));
  const pcts = indices.map((i) => i.changePct).filter((x) => Number.isFinite(x));
  if (pcts.length) { const avg = pcts.reduce((a, b) => a + b, 0) / pcts.length; score += clamp(avg, -4, 4) * 7; }
  if (Number.isFinite(vix)) score += clamp(18 - vix, -15, 12) * 1.2;
  score = Math.round(clamp(score, 0, 100));
  let label, tone;
  if (score < 25) { label = '극도의 공포'; tone = 'fear'; }
  else if (score < 45) { label = '공포'; tone = 'fear'; }
  else if (score <= 55) { label = '중립'; tone = 'neutral'; }
  else if (score <= 75) { label = '탐욕'; tone = 'greed'; }
  else { label = '극도의 탐욕'; tone = 'greed'; }
  const bits = [];
  const big = [...indices].sort((a, b) => Math.abs(b.changePct ?? 0) - Math.abs(a.changePct ?? 0))[0];
  // 지수 말(98차) — ±2% 넘으면 '급등·급락', ±0.3% 안쪽은 '보합'(11/20 코스피 -4.36%가 '코스피 약세(-4.36%)'로 보였다)
  const word = (p) => (p >= 2 ? '급등' : p <= -2 ? '급락' : p >= 0.3 ? '강세' : p <= -0.3 ? '약세' : '보합');
  if (big && Number.isFinite(big.changePct)) bits.push(`${big.name} ${word(big.changePct)}(${big.changePct.toFixed(2)}%)`);
  // VIX 말(108차) — 높이는 수준 말(25 이상 '높음' · 20 이상 '다소 높음' · 그 아래 '안정'), 그날 10% 넘게 오르내렸을 때만 '급등·급락'
  // (25 이상을 늘 '급등'이라 해 11/24 VIX -25.83%에도 'VIX 급등(26.6)' — 10/20~11/25 한 시간 표본 840여 개 중 89개가 VIX가 내린 때의 '급등')
  if (Number.isFinite(vix)) bits.push(`VIX ${vixPct >= 10 ? '급등' : vixPct <= -10 ? '급락' : vix >= 25 ? '높음' : vix >= 20 ? '다소 높음' : '안정'}(${vix.toFixed(1)})`);
  const risk = score >= 55 ? '위험선호(리스크온)' : score <= 45 ? '위험회피(리스크오프)' : '관망';
  return { score, label, tone, summary: `${bits.join(' · ')} → ${risk} 심리` };
}

// ---------- 뉴스 + 호재/악재 태깅 ----------
const NEG = ['급락', '폭락', '하락', '약세', '적자', '손실', '소송', '리콜', '제재', '규제', '감산', '하향', '매도', '우려', '경고', '부진', '쇼크', '미달', '결함', '파업', '횡령', '조사', '벌금', '연기', '취소', '철회', '구조조정', '감자', '디폴트', '하한가', '휘청', '붕괴', '무너', '곤두박질', '증발', '반토막', '낮춰', '낮춘', '낮췄', '물린', '눈물', '미미',
  // 99차 — '…수주 먹구름'·'…직격탄' · 가격 화살표('6만2700원으로 2.18%↓…수주·주주환원'을 '수주'만 보고 호재로, 'LS ELECTRIC 10.25%↓…'를 중립으로 보던 것)
  '먹구름', '직격탄', '적신호', '↓',
  // 117차 — 무산·흔들림 말('한화오션, 6800억 수주 불발…4조원대 사업도 흔들'이 '수주'만 보고 호재라 11/27 한화오션 +7.00%의 '왜 움직였나'에 떴다 ·
  // '…체코 원전 시공협상 결렬'·'…주가 흔들'은 중립이었다 — 10/20~11/25 제목 13,112건 중 태그가 바뀌는 것 28건)
  '불발', '무산', '좌초', '결렬', '백지화', '흔들',
  // 205차 — 실적·사업이 나빠졌다는 말('[마켓인]에이피알, 3900억 인수 앞두고 영업현금 70% 급감…차입 부담...'이 '인수' 하나로 12/10 새 소식 호재 칸에 떴다 ·
  // '…현금흐름은 다시 악화'·'…체코 원전 지연 악재'·'…하루 837억 생산 차질'·'…유럽 수주 32% 급감 ‘역풍’'·'…비용 폭증’ 이중고'가 중립이었다 — 10/20~12/10 제목 18,650건 중
  // 태그 바뀜 41건 · '경고등'은 '경고'로 이미 셈 · 아닌 꼴은 아래 GOOD_DROP_RE, 실적 말 뒤 감소·둔화는 PERF_DOWN_RE)
  '급감', '악화', '악재', '차질', '역풍', '이중고',
  // 174차 — 주가가 떨어졌다는 말('78만원 갔던 현대차, 28만원까지 추락'·'두산에너빌리티 주가 털썩'·'사상 최대 실적에도 고꾸라진 삼전닉스'·'HD현대중공업, 3분기 기대치 하회'·
  // '와르르'·'폭삭')과 영어 'Nvidia Stock Just Crashed 22%'·'Why Are Nvidia, AMD and Micron Stocks Crashing Today?'를 중립으로 보던 것('뚝'·'crashes'·거래 무산은 아래에서 따로 셈)
  '추락', '털썩', '고꾸라', '와르르', '폭삭', '하회', 'crashed', 'crashing',
  'downgrade', 'lawsuit', 'miss', 'plunge', 'fall', 'falls', 'drop', 'cut', 'cuts', 'warning', 'recall', 'probe', 'decline', 'loss', 'weak', 'slump', 'sink', 'tumble', 'bearish', 'selloff',
  // 영어 활용형(31차) — 'Stock Slides'·'Shares Slip'·'Stock Sinks'·'Plunges'를 중립으로 보던 것(미국 종목 이유·호재/악재 집계)
  'plunges', 'plunged', 'drops', 'dropped', 'sinks', 'sank', 'tumbles', 'tumbled', 'declines', 'declined', 'slide', 'slides', 'slid', 'sliding', 'slip', 'slips', 'slipped',
  'fell', 'falling', 'slumps', 'slumped', 'tanks', 'tanked', 'downgraded', 'downgrades', 'misses', 'missed', 'sell-off', 'rout',
  // 110차 — 'TSM retreats over 4% as … chip export restrictions weigh'·'TSMC Stock (TSM) Dips After Hackers Ransom …'·'Nvidia Stock Loses Key Support'·'Amazon Stock Moves Lower'을
  // 중립으로 보던 것(10/20~11/25 영어 제목 3,800여 건 중 태그가 바뀌는 것 58건 — 거의 그 종목이 오르내렸다는 제목). 'buy the dip'처럼 이름씨 dip은 사는 쪽 의견 글이라 뺀다 · 'turn lower cash burn'처럼 뜻이 갈리는 'turn lower'도 뺀다
  'retreat', 'retreats', 'retreated', 'dips', 'dipped', 'plummet', 'plummets', 'plummeted', 'loses', 'sheds', 'move lower', 'moves lower', 'trading lower', 'edges lower', 'close lower', 'closes lower'];
const POS = ['급등', '폭등', '상승', '강세', '흑자', '호실적', '수주', '계약', '신고가', '인수', '합병', '자사주', '자기주식', '배당', '상향', '매수', '돌파', '신제품', '승인', '호재', '사상최대', '최대실적', '확대', '성장', '상한가', '훈풍', '호황', '껑충', '불기둥', '훨훨', '랠리', '쾌재', '들썩', '높여', '높인', '높였', '수혜',
  // 99차 — '…LS ELECTRIC '잭팟' 터지나'·'…AI 서버용 MLCC '잭팟''·'실적 호조'를 중립으로 보던 것 · 가격 화살표('…전력기기 기대에 1.72%↑')
  '잭팟', '대박', '호조', '청신호', '↑',
  'surge', 'jump', 'soar', 'beat', 'beats', 'upgrade', 'record', 'deal', 'approval', 'approved', 'contract', 'buyback', 'rally', 'gain', 'gains', 'strong', 'bullish', 'rise', 'rises', 'tops',
  'surges', 'surged', 'jumps', 'jumped', 'soars', 'soared', 'rallies', 'rallied', 'rose', 'climb', 'climbs', 'climbed', 'spikes', 'spiked', 'upgraded', 'upgrades', 'rebound', 'rebounds', 'rebounded', 'skyrockets',
  // 110차 — 'Microsoft pops as Q1 results, guidance top estimates'·'Why Is SMCI Stock Trading Higher on Thursday?'·'Nvidia Edges Higher As Jensen Huang Reportedly Mulls Return'
  'pops', 'popped', 'move higher', 'moves higher', 'trading higher', 'edges higher', 'close higher', 'closes higher'];

// 영문 키워드는 단어 경계로 매칭(예: "mission"이 "miss"로 오탐되지 않도록), 한글은 부분일치
function kwHit(raw, low, w) {
  if (/^[\x00-\x7f]+$/.test(w)) return new RegExp(`\\b${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(low);
  return raw.includes(w);
}

// 목표주가 방향이 든 제목은 그 방향으로(62차 — '…HD현대중공업 목표주가 하향, 마스가 수혜 기대감 낮아져'를 [수혜·하향] 1:1 중립으로 봐 오른 날의 이유로 쓰던 것,
// 'LIG D&A, 방사청 제재 정지·수주 증가 확인 필요…목표가↓'). 11/05~11/13 기사 제목 2,800여 건 중 목표가 오르내림 52건
const TARGET_RE = /목표\s?(?:주)?가[^,…"”']{0,15}?(하향|↓|낮춰|낮춘|낮췄|내려|내린|내렸|상향|↑|높여|높인|높였|올려|올린|올렸)/;
// 우려가 지나갔다·과하다·기회라는 말은 호재(146차 — 12/4 효성중공업 -3.83%의 '왜 움직였나'가 12/3 '[리포트 브리핑]효성중공업, '앞서간 우려 속 기회' 목표가 3,000,000원'이었다:
// '우려' 한 낱말로 악재 · 'KB증권 “메모리 공급과잉 우려 과도”…반등 기대'·'실적은 우려를 불식시킬 것'·'…실적&임단협 우려 해소…'도 악재였다 — 10/15~12/4 제목 15,686건 중
// 태그가 바뀌는 것 28건). 해소·완화·불식·일축·진정·덜다·털다·딛고·극복·이겨내다·잠재우다·씻다(지나감)와 과도·과하다·지나치다·선반영(과함), '과도한·지나친·앞서간 우려', '우려 속 기회'.
// '공급과잉 우려'의 과잉은 과도함이 아니라 그대로 · '불확실성 해소 필요'처럼 아직 남은 것도 그대로
// 205차 — '악재'도 같은 꼴이면 호재('담합 악재 털어내고'·'악재 과도하게 반영'·'3Q26 Review: 악재 소멸'·'…악재 걷힐까') · 소멸·걷히다('…AI 투자 우려가 걷히는')도 지나간 말
const WORRY_OFF_RE = /(?:우려|불확실성|리스크|공포|불안|악재)감?[이가는을를도]?\s?(?:해소|소멸|걷히|걷힐|걷혀|걷혔|완화|불식|일축|진정|덜어|덜고|덜었|덜|털어|털고|딛고|극복|이겨|잠재|씻|과도|과하|과했|지나치|지나쳤|지나쳐|선반영)(?!\s?(?:필요|해야|관건|숙제|과제))|(?:과도한|과한|지나친|앞서간|앞선)\s?(?:우려|불확실성|리스크|공포|불안|악재)|(?:우려|불확실성|리스크|공포|불안|악재)\s?(?:속|는|가|엔)?\s?(?:기회|매수\s?기회|저가\s?매수)/g;
// 나쁜 말 뒤의 '확대'는 호재로 세지 않는다(160차 — 'SK텔레콤 주가 12월 1주차 70,600원대 마감 변동성 확대'가 12/7 SK텔레콤 카드에 호재로 떴다 ·
// '최근 5거래일 … 주가 변동성 확대'·'골드만삭스, 삼성전자 8일 주가 변동성 확대 전망'이 호재, '휴림로봇 7150원…3분기 누적 영업손실 확대'·'[공매도 브리핑] … 기관 공매도 확대'·
// '…증시 변동성 확대 우려'·'…변동성과 하방 위험 확대'가 중립이었다 — 10/20~12/7 제목 17,911건 중 태그가 바뀌는 것 30건, 모두 변동성·손실·적자·공매도·위험의 확대).
// '수주 확대'·'격차 확대'(앞선 쪽엔 좋은 말)는 그대로 · 목표가와 주가의 '괴리(율) 확대'도 호재 아님(175차 — '삼성전자·SK하이닉스 주가 급락에도 노무라 목표가 고수…시장과 괴리 확대'가
// 양보 꼴을 지운 뒤 '확대'로 호재가 됐다 · 10/20~12/8 제목 3건)
const NEG_GROW_RE = /((?:낙폭|하락\s?폭|(?:손실|적자)\s?폭?|우려|리스크|위험|불확실성|변동성|매도세?|압력|부담|피해|갈등|불안|괴리율?)(?:[이가도을를]|과|와)?\s?)확대/g;
// '뚝'(174차)은 글자 포함 대신 따로 센다 — '뚝심·뚝섬·뚝딱·뚝배기'는 빼고, 비용·원가·손실·금리·공매도처럼 줄면 좋은 것이 '뚝' 떨어졌다는 말도 뺀다
// ('수주 풍년에도…HD한국조선해양, 목표주가 '뚝''·'LG엔솔 주가는 6%대 '뚝''이 중립이었다 · '물류비 30% 뚝'·'연체율 0.3%p 뚝'은 그대로 중립)
const COST_DOWN_RE = /(?:비용|원가|운송비|물류비|운임|손실|적자|불량률?|부채|이자|금리|연체율?|사고율?|대기\s?시간|공매도(?:\s?비중)?)\s?(?:[\d.]+\s?%p?\s?)?['‘’"]?뚝/;
// 영어 거래 무산·지난 기록·폭락(174차) — 'Tesla stock crashes 12% as SpaceX merger talks collapse'·'No Deal: Tesla Stock Downgraded…'가 'deal' 한 낱말로 호재·중립이었고,
// 'Nvidia Has Lost Nearly $1.4 Trillion Since Its October Record'·'Microsoft Pulls Back 8% From Record High…'는 'record'로 호재였다(12/8 TSLA 카드 머리글 '호재 우세').
// 거래 무산 꼴은 그 말('merger talks collapse'·'no deal')을 악재 말로 세되 despite 쪽에 있으면 세지 않고(175차 양보 꼴로 지움 — '… Uptrend Holds Despite … Merger Collapse') —
// 어느 쪽이든 'deal'은 호재로 안 셈 —, 기록에서 떨어진 꼴의 record는 지우며('Since Record Earnings Report'처럼 실제 기록은 그대로), 주가가 'crashes'인 꼴
// ('CoreWeave Stock Crashes Nearly 10%')만 악재로 센다('car crashes' 같은 다른 뜻은 그대로 · 'Elon Musk Crashed His … McLaren'·'crashed into'처럼 차가 부딪힌 crashed도 안 셈)
const EN_DEAL_OFF_RE = /\bno\s+deal\b|\bwithout\s+(?:\S+\s+){0,3}deal\b|\bdeal\s+(?:collaps\w*|falls?\s+through|fell\s+through|off|scrapped|dead|ends?|ended|terminated|cancel\w*|called\s+off|breaks?\s+down|fizzl\w*)\b|\b(?:merger|deal|talks)\s+(?:talks\s+)?(?:collaps\w*|fell\s+through|falls?\s+through|end(?:s|ed)?|off|scrapped|terminated|called\s+off|break\s+down|broke\s+down)\b/gi;
// 'deal'이 그 회사가 맺은 거래가 아닌 꼴은 호재로 세지 않는다(198차 — 'Deutsche Bank sees a SpaceX stock win in the dead Tesla deal'·'Mamdani, NYC Council reach deal on bill to
// regulate Amazon delivery services'가 'deal' 하나로 호재였다 · 10/20~12/10 제목 18,650건 중 'deal'로 호재 113건). 끝났거나 막힌 거래('dead/failed/derailed … deal'·'deal blocks')·
// 아직 없는 거래('No Tesla Deal Yet'·'No SpaceX Deal Has Been Reached' — 'no deal'처럼 붙은 꼴은 위 무산 꼴로 악재)·법안 합의('deal on bill')·'deal claims'(주장)·
// 관용구('deal of the decade' 싸다는 뜻·'sweetens the deal'·소식지 이름 'Deal Dispatch'). 'deal' 낱말만 지우고 악재로도 세지 않는다
const EN_DEAL_WEAK_RE = /\bno\s+(?:\S+\s+){1,2}deal\b|\b(?:dead|failed|doomed|derailed|blocked|botched|abandoned|scrapped|collapsed)\s+(?:\S+\s+){0,2}deal\b|\bdeal\s+(?:blocks?|claims?|dispatch)\b|\bdeal\s+of\s+the\s+(?:decade|year|century|day)\b|\bsweetens?\s+the\s+deal\b|\bdeal\s+on\s+(?:a\s+|the\s+)?(?:\S+\s+){0,2}(?:bill|law|legislation|rules?|regulations?)\b/gi;
const EN_RECORD_PAST_RE = /\b(?:since|off|below|from|under)\s+(?:its\s+|their\s+|the\s+)?(?:\w+\s+){0,2}record(?:\s+highs?)?\b(?!\s+(?:earnings|revenue|sales|profit|results|quarter))/gi;
const EN_CRASHES_RE = /\b(?:stocks?|shares|it)\s+(?:just\s+)?crashes\b|\bcrashes\s+(?:nearly\s+|over\s+|about\s+)?\d/i;
// 영어 제목에서 주가가 아닌 것이 오른다는 말은 호재로 세지 않는다(220차 — 160차 '손실·변동성 확대'와 같음: 'What Will Decide Apple Stock As Memory Costs Rise?'·
// 'Can Microsoft Stock Sustain Margins as AI Data Center Spending Climbs?'·'Amazon Q3 Preview: AWS Backlog Conversion Justifies The Capex Surge'·'…Treasury Yields Jump: Weekly Review'·
// 'Nvidia CDS spreads surge as stock swings rattle markets'·'Microsoft Short Interest Rises As Bears Remain Below August Peak'·'Microsoft Wins Even If The AI Bubble Pops'가
// rise·climb·surge·jump·pops로 호재였다). 비용·지출·설비투자·금리(yields)·빚·손실·재고·스프레드·공매도 잔고·거품 바로 뒤의 오름 말만 지움(그 낱말은 남김 — 'Q3 loss jumps'는
// 'loss'로 악재) · 'Stock Price Jumps'·'memory chip price surge'(파는 쪽엔 좋은 말)·'AI demand surges'는 그대로
const EN_COST_UP_RE = /\b(costs?|expenses?|spending|capex|yields?|debt|loss(?:es)?|inventor(?:y|ies)|spreads|short\s+interest|bubble)\s+(?:ris(?:e|es)|rose|climb(?:s|ed)?|surge[sd]?|soar(?:s|ed)?|jump(?:s|ed)?|spike[sd]|gains?|pop(?:s|ped))\b/gi;
// 오른 몫을 내줬다·오름이 멈췄다는 말도 호재가 아니다(220차 — 'Nvidia stock erases most of Jensen Huang return gains as Polymarket exit odds hit 40%'·'Why Nvidia Stock Gave Back
// Some Gains Today'·'Nvidia shares reverse premarket gains amid governance, regulatory concerns'·'CBRS Pares Some Nvidia Deal Gains After …'·'Microsoft Stock At Risk Of Giving Up Gains …'·
// 'AMD’s Nvidia Rally Fades: …'·'… chip sector rebound fades'가 gains·rally·rebound로 호재였다). erase·give back·give up·pare·reverse 뒤 다섯 낱말 안(쉼표·마침표 전까지 —
// 사이에 loss가 오면 아님: 'reverses early losses to gain 2%'는 그대로)의 gains·rally는 그 사이 말까지, 뒤가 fade·cool·stall인 rally·rebound·gains는 그 말만 지움
const EN_GAIN_GONE_RE = /\b(?:eras(?:e|es|ed|ing)|(?:gave|give|gives|giving)\s+(?:back|up)|par(?:e|es|ed|ing)|revers(?:e|es|ed|ing))\s+(?:(?!loss)[^\s,.;:]+\s+){0,5}?(?:gains?|rally|rallies)\b|\b(?:rally|rallies|rebound|gains?)(?=\s+(?:fad(?:e|es|ed|ing)|cool(?:s|ed|ing)?|stall(?:s|ed|ing)?)\b)/gi;
// 장부상 이익은 주가 오름이 아니다(220차 — 'Plug Power's $192 Million Paper Gain Masks a Gross Margin Still in the Red'·'…Accounting Gain Masks a Business Still Burning Cash'·
// '…Fair Value Gains and Cash Usage …'·'… Lean On Noncash Gains'가 gain으로 호재·중립이었다) — paper·accounting·noncash·fair value·one-time 뒤의 gain(s)을 지움
const EN_PAPER_GAIN_RE = /\b(?:paper|accounting|non-?cash|fair[\s-]value|one-time)\s+gains?\b/gi;
// 양보 꼴(175차) — '…에도(불구하고)'·'…했지만'(받침 ㅆ 뒤 '지만' — 올랐지만·떨어졌지만·털렸지만·있지만) 앞과 영어 'despite·in spite of·even as·even though·although …'의
// 낱말은 호재·악재로 세지 않는다(그 뒤가 그날 일 — '삼성전자 '107조 잭팟'에도 주가는 뚝'·'수주 풍년에도…목표주가 '뚝''이 1:1 중립,
// 'HD현대일렉트릭, 수주잔고 확대에도 6.98% 약세'·'Apple Stock Drops Despite Fiscal Q4 Earnings Beat'가 중립·호재였고, '삼성전기, 코스피 약세에도 3% ↑'·
// 'Nvidia (NVDA) Shares Rise Despite Baird Downgrade…'·'삼성전자 주가 급락했지만…내년 영업익 555조원 '잭팟' 전망'은 중립이었다 — 10/20~12/8 제목 18,166건 중 태그가 바뀌는 것 193건).
// 양보 쪽은 앞 구분자(…·,·|·?·!·]·말줄임 '...'·'···') 뒤부터 '에도·지만'까지 30자 안(가운뎃점 하나는 낱말 묶음이라 넘어간다 — '30조원 배당·역대급 실적에도 하락 전환'),
// 영어는 그 말부터 다음 구분자(, ; : — –)까지. 다만 그대로 두는 것 — '올해에도·내년에도·4분기에도'처럼 때를 뜻하는 '에도'('4분기 호실적 내년에도 이어진다'),
// 뒤따르는 말(다음 구분자까지)에 오르내림 말이 없는데 목표주가를 바꾼 말이 든 양보('목표가 하향에도 매수 유지'·'목표가 28% 낮췄지만…수주 기회 유효' — 목표가 바꿈이
// 그 기사의 일 · '삼성전기, 목표가 하향에도 강세'는 지운다),
// 'A는 …했지만 B는 …'처럼 두 쪽을 견준 꼴('닉스는 연일 상승했지만 삼전은 하락'). 이유 고르기의 방향은 예전대로(한국어는 CONTRA_RE — 이름 뒤 방향 말이 없으면 0)
const PAST_SS = Array.from({ length: 399 }, (_, i) => String.fromCharCode(0xac00 + i * 28 + 20)).join('');
const CONCEDE_RE = new RegExp(`(^|[…,|?!\\]]|\\.{2,}|[·ㆍ‧∙•]{2,})(?:(?!\\.{2}|[·ㆍ‧∙•]{2})[^…,|?!\\]]){1,30}?(?:에도(?:\\s?불구하고)?|[${PAST_SS}]지만)(?=[\\s,.…'"‘’“”!?·]|$)`, 'g');
const CONCEDE_TIME_RE = /(?:올해|내년|이번|지난해|작년|금년|내후년|상반기|하반기|분기|연말|연초|주말|오늘|내일|지금|현재|장중|오후|오전|당분간|향후|이날|이후|최근|그동안|이달|다음\s?(?:주|달)|당일|연중|연내|\d\s?(?:월|일|년))에도(?:\s?불구하고)?$/;
const CONCEDE_EN_RE = /\b(?:despite|in\s+spite\s+of|even\s+as|even\s+though|although)\b[^,;:—–]*/gi;
const concedeOff = (m, a, at, s) => (CONCEDE_TIME_RE.test(m) || (TARGET_RE.test(m) && !titleDir(s.slice(at + m.length).split(/[…,|?!]|\.{2}|[·ㆍ‧∙•]{2}/)[0]))
  || (/지만$/.test(m) && /[은는]\s/.test(m) && /^[\s'"‘’“”]*[^\s…,|?!]{1,10}[은는]\s/.test(s.slice(at + m.length))) ? m : a + ' ');
// 양보 마디(176차) — 태그가 지우는 양보 꼴 중 '…에도(불구하고)'의 자리 [앞 구분자 뒤, 끝]('…했지만'은 양보 쪽이 그날 시세인 때가 많아 방향에선 그대로 —
// '삼성전자, 역사적 급락했지만...KB證 “반등 전환점”') · concedeBlank는 자리 at(그 종목 이름 위치)이 들지 않은 마디만 같은 길이 빈칸으로(at<0이면 모두)
const concedeSpans = (t) => { const out = []; String(t).replace(CONCEDE_RE, (m, a, at, s) => { if (!/지만$/.test(m) && concedeOff(m, a, at, s) !== m) out.push([at + a.length, at + m.length]); return m; }); return out; };
const concedeBlank = (t, at = -1) => concedeSpans(t).reduce((s, [a, b]) => (at >= a && at < b ? s : s.slice(0, a) + ' '.repeat(b - a) + s.slice(b)), String(t));
const nameAt = (t, names) => { for (const n of names || []) { const i = n ? String(t).indexOf(n) : -1; if (i >= 0) return i; } return -1; };
// 방향을 뒤집는 말(155차 FLIP_DOWN_RE·FLIP_UP_RE)은 태그에서도 그 말 하나로 센다(177차 — '10월 4주차 대덕전자 주가 상승분 반납'·'삼전닉스, 7일만 상승세 꺾여…'가
// 속의 '상승'으로 호재, '…전일 하락분 만회는 아직'이 '하락'으로 악재였다 · 10/20~12/8 제목 18,166건 중 뒤집는 말 든 19건, 태그 바뀜 14건) · 낱말은 앞뒤 두 말만
// ('상승세 7거래일 만에 제동' → '상승세 제동', 따옴표는 뗌)
const flipWord = (m) => { const w = m.replace(/['‘’"“”]/g, '').trim().split(/\s+/); return w.length > 2 ? w[0] + ' ' + w[w.length - 1] : w.join(' '); };
// 자사주 매입이 끝났다는 말('55조 자사주 매수 끝났다…'·'자사주 매입 작업 마무리'·'자사주 매입 종료되면서 주가 부진')은 호재가 아니다 — '자사주·매수'를 세지 않음
// (177차 — '[특징주] 55조 자사주 매수 끝났다…삼성전자·SK하이닉스 약세'가 '자사주·매수' 둘로 호재였다 · 같은 기간 11건 중 태그 바뀜 10건) · 사이엔 짧은 말 하나까지('매입 작업 마무리' —
// '자사주 소각 결정에 하락세 멈춰'의 '멈춰'는 뒤집는 말 몫) · '마감'은 장 마감 말이라 넣지 않음 · '완료'도 끝난 말(214차 — 'SK하이닉스 40조 자사주 매입 완료…55조 ‘수급 방어막’ 사라졌다'가 호재였다 · 사이에 주식 수·금액이 끼어도 —
// '한화오션, 자기주식 56만975주 취득 완료…'·'…자기주식 22만9388주 1495억9999만원에 취득 완료')
// · 매입 몇 %가 끝났다는 말도 읽음(218차 — '증시의 ‘버팀목’ SK하이닉스 자사주 매입 85% 끝나…'가 '자사주'로 호재였다)
const BUYBACK_END_RE = /(?:자사주|자기\s?주식)\s?(?:매입|매수|소각)?(?:\s?[\d,.]+(?:만|억|조)?[\d,.]*(?:만|억|조)?\s?(?:주|원|%)에?)*(?:\s?[가-힣]{1,4})?\s?(?:종료|끝났|끝난|끝나|마무리|완료|중단|멈춘|멈춰|멈췄)/g;
// '자기주식'은 자사주와 같은 말이라 호재 낱말로 센다(214차 — 'SK하이닉스, 20조77억원 규모 자기주식 취득 결정'·'삼성SDI, 자기주식 소각 결정…시가 기준 1조4234억원'·
// '"주가 안정 총력" 한미반도체, 자기주식 200억 취득 추진'(12/11 새 소식 중립 칸) 등 10/20~12/11 제목 18,882건 중 자기주식 취득·소각 12건이 모두 중립이었다 — 같은 일의
// '자사주 취득'은 호재). 자사주·자기주식을 내놓는 말(처분·매각·교환사채·출연 — 임직원 보상·교환사채용)은 매입이 아니라 그 낱말을 세지 않는다
// ('[속보] 현대차, 임금협상 주식 지급 위해 자사주 91만7385주 처분…2715억원 규모'가 '자사주'로 호재였다 · 사이엔 쉼표·가운뎃점·말줄임표 없이 14자까지 — '자사주 소각·처분'의 소각은 그대로)
// · 내놓는 일을 거둔 말('자사주 처분 철회'·'매각 취소'·'처분 무산')은 내놓는 말이 아니다 — 지우면 남은 '철회'로 악재가 되므로 그대로(전처럼 1:1 중립)
const TREASURY_OUT_RE = /(?:자사주|자기주식)(?=[^…·,]{0,14}?(?:처분|매각|교환\s?사채|출연)(?!\s?(?:철회|취소|무산)))/g;
// 자사주 매입이 끝나 가는 말도 긍정으로 세지 않는다(218차 — 177·214차 '끝났다·완료'와 같음: 12/11 '하이닉스 자사주 '방파제' 마지막 주에 −7.7%…'·
// '하이닉스 개미들 어쩌나…20조원 '자사주 방파제' 소진 D-4'·'…자사주 물량 벌써 80% 소진…다음주면 끝난다'·'…20조 자사주 매입, 4거래일이면 끝난다?…개미들 긴장'이
// '자사주' 하나로 호재였다). 자사주 뒤 16자 안(말줄임·가운뎃점 전까지 — 쉼표는 넘음)에 소진·마지막 주/날/거래일·끝난다/끝나는/끝날이 오면 '자사주'(바로 뒤 '매수'까지)를
// 세지 않음 · '하락세(약세·급락·부진) 끝날까'·'재고 소진'처럼 그 말이 다른 것의 끝이면 그대로 · '마지막 주총'의 '주'는 주(週)가 아님
const BUYBACK_GONE_RE = /(?:자사주|자기주식)(?:\s?매수)?(?=[^…·]{0,16}?(?<!(?:하락세?|약세|급락세?|부진|재고)\s?)(?:소진|마지막\s?(?:주(?:에|(?![가-힣]))|날|거래일)|끝난다|끝나는|끝날))/g;
// '성장'이 그 회사의 사업 성장이 아닌 꼴(200차 — 12/10 '새로 들어온 소식' 호재 칸에 '국민성장펀드 “삼성전자 쏠림은 과제”…'가 '성장' 하나로 올라왔다):
// 농성장(농성하는 곳 — '…하청노동자 농성장 방문')·붙여 쓴 동반성장(상생 — 지수 평가·주간 행사·펀드 · 띄어 쓴 '매출·영업이익 동반 성장'은 실적이라 그대로)·
// 성장펀드(펀드 이름)·저성장(경기)·성장률(값 — 방향은 상향·둔화 같은 말로)은 지우고, 역성장·마이너스 성장은 악재 말로 센다. '성장주'('AI 성장주 교과서')는 그대로
const GROWTH_OFF_RE = /농성장|동반성장|성장\s?펀드|저성장|성장률/g;
// 다른 낱말 속 호재·악재 낱말(201차 — '[종목상담] 연기금 강한 매수세 유입 '심텍''·'연기금이 담는 삼성화재, … 특별배당 기대까지'가 '연기'(미룸)로 중립,
// '삼성전자, M&A 조직 격상…AI·공조사업 성장엔진 재편'이 '조사'로 중립, '파수 AI, 기업 AI 활용 설문 조사 공개'가 '조사'로 악재였다 · 10/20~12/10 제목 18,650건):
// 연기금(투자자)·공조사업(냉난방 사업 — 공조+사업)·설문 조사·여론조사(수사·당국 조사가 아님)·담보계약(대주주 주식 담보 — 사업 계약이 아님)은 지우고 센다
// 202차 — 과매수·과매도(기술적 지표 상태 — '한화에어로스페이스 주가 보합세…과매수 Stoch RSI, 단기 피로감 시사'가 '매수'로 새 소식 호재 칸에)·
// 돌파구('…돌파구 찾을까' — 값이 뚫은 게 아님)·상승 확률·하락 확률(예측 기사 — 'AI가 분석해주는 한국화장품 (123690) 상승확률은?')·
// 상승형·하락형(상품 이름 — 'KB증권, 코스피200·삼성전자 연계 '수익 참조 상승형 ELB' 출시')·우상향·우하향(흐름 모양 — '삼성전자, 주가
// '단기 조정·장기 우상향''이 목표가 '상향'으로 호재 칸에)도 지우고 센다
// 219차 — 제조사(만드는 회사 — 'HD현대에너지솔루션, 모듈 제조사 재무건전성 2분기 연속 1위'가 '조사'로 악재였다)도 지움
const SUBWORD_OFF_RE = /연기금|공조사업|설문\s?조사|여론\s?조사|제조사|담보\s?계약|과매[수도]|돌파구|(?:상승|하락)\s?확률|(?:상승|하락)형|우[상하]향/g;
// 수주전(수주 경쟁)은 따낸 수주가 아니다(212차 — 12/11 '현대건설, '잠실 장미' 재건축 수주전 출사표'·'내년 정비사업 최대어 '잠실 장미' 수주전 개막…현대건설 눈독' 등 4건이
// '수주'로 새 소식 호재 칸에 · 10/20~12/11 제목 18,882건 중 '29조 '장보고N' 핵잠 수주전 개막…'·'판 커진 ESS 수주전… 삼성SDI·SK온 '2파전' 격돌'·'[조선 인도 수주전③]
// 한화오션…인도 입찰엔 관심 표명만'처럼 경쟁에 나선다는 기사가 모두 호재였다). '수주전'·'수주 전쟁'(뒤가 토씨이거나 낱말 끝)은 지우고 센다 — '수주전 승리'·'수주전서 따냈다'처럼
// 이긴 말이 바로 뒤에 오면 그대로(수주) · '수주 전망·전략·전환'은 수주전이 아니라 그대로 · '수주전 불발'은 위의 무산 말(117차)이 먼저
const BID_RACE_RE = /수주\s?전(?:쟁)?(?=$|[^가-힣]|(?:에서|에|을|이|은|의|도|서|과|와|만|으로|까지)(?:$|[^가-힣]))(?!(?:에서|에|서)?\s?(?:승리|승기|따|낙점|최종\s?승|승자|이겼|이긴))/g;
// 배경으로 쓴 '호황'은 세지 않는다(217차 — '호황'을 긍정 낱말로 세면서: '…전력기기 호황 속 43만원대'·'상선 호황 끝나도 괜찮다?'·''호황의 덫''·'메모리 호황 지속 여부에 촉각'·
// '호황 꺾인다'·'호황 정점'처럼 배경·끝·물음으로 쓴 '호황'만 뺀다(뒷말은 그대로) · '…호황에도 떨어지는 이유는?'은 양보 꼴(175차)이 이미 뺌 · '호황 끝없다'·'호황 꺾이지 않는다'·'호황 속도'는 그대로).
// 12/11 '中 메모리 증설 차질 전망…삼전·닉스 호황 더 길어지나'가 '차질' 하나로 악재라 삼성전자 -5.35%의 급등락 기록 이유로 뽑혔다
const BOOM_OFF_RE = /호황(?:기)?(?:의)?(?=\s?(?:속(?!도)|끝(?!없|이\s?없)|꺾(?!이지\s?않)|정점|고점|피크|마무리|둔화|덫|유통\s?기한|지속\s?(?:여부|성)))/g;
// 배당 절차 말은 '배당'으로 세지 않는다(217차 — 12/11 'HD현대에너지솔루션, 배당기준일을 이사회 결정일로 변경…결산 배당 여부 추후 결정'·'배당 기준일 맞은 SK텔레콤, 6만6800원에 거래'가
// 호재였다 — 배당을 정한 뒤 기준일을 잡게 바뀌어 12~2월마다 '배당기준일 변경 안내'가 나온다 · '배당락'도 기준일 다음 날 값이 배당만큼 빠지는 일)
const DIV_PROC_RE = /배당\s?(?:기준\s?일|락|여부)/g;
// 수주에 나서는 말은 따낸 수주가 아니다(217차 — 212차 수주전과 같음: 12/11 '5129가구 '잠실 장미' 잡아라… 현대건설, 수주 출사표'·'…잠실 장미아파트 재건축 수주 나서'가 '수주'로 호재였다)
const BID_GO_RE = /수주(?:에)?\s?(?=출사표|도전장|나서|나선|나섰|나설|채비|총력|사활|정조준)/g;
// 파업이 끝나거나 미뤄진 소식은 '파업'으로 세지 않는다(219차 — '효성중공업 사무기술직 노조, 3주 만에 전면파업 종료…상시 교섭 전환'·'한화오션 하청노조, 공동파업 유보 …'·
// '한화오션 하청노조, 9일 공동파업 잠정 보류'·'HD현대중공업, 147일 만에 임단협 타결…11차례 파업 끝 노사 갈등 일단락'이 '파업' 하나로 악재였다) — 파업 바로 뒤(사이에
// 짧은 말 하나까지)가 종료·유보·보류·철회·일단락·마무리·끝이면 그 말까지 지움('파업 철회'의 '철회'도 악재 낱말) · '파업 끝나나'·'파업 끝날까'(물음)·'파업 중단 촉구'·
// '파업 찬반투표 종료'는 그대로
const STRIKE_OFF_RE = /파업\s?(?:[가-힣]{1,3}\s)?(?:종료|유보|보류|철회|일단락|마무리|끝(?!나나|날까))/g;
// 수주를 노린다는 말도 따낸 수주가 아니다(219차 — 217차 '수주 출사표·수주 나서'와 같음: 12/11 '한화오션 '그리스 잠수함 수주' 위해 록히드마틴·현지조선소와 손잡...'·
// '…SMR 개발 단계부터 참여…후속 수주 겨냥'이 '수주'로 호재였다) — '수주(를)' 뒤(닫는 따옴표 하나까지)가 위해·위한·겨냥이면 · '수주 확대 노린다'는 그대로
const BID_AIM_RE = /수주(?:를)?['’"”]?\s?(?=위해|위한|겨냥)/g;
// 줄면 좋은 것을 낮췄다는 말은 악재가 아니다(204차 — 12/10 'SK하이닉스, 말레이시아에 후공정 기지 신설…中 의존도 낮춘다'가 '낮춘' 하나로 새 소식 악재 칸에,
// '삼성SDI, 전기차 배터리 저항 30% 이상 낮춘 혁신 기술로 대통령상'·'…자산 토큰화, 투자자 문턱 낮춰'가 악재였다 · 10/20~12/10 제목 18,650건 중 '낮춰·낮춘·낮췄' 58건 —
// 목표가·눈높이·전망·기대치·지분가치를 낮춘 것은 그대로 악재). 의존도·부채·비용·원가·불량률·저항·문턱·장벽·리스크·위험·부담·이자·손실·적자·탄소·배출·발열·전력·금리·우려·
// 불확실성·변동성(그 폭)을 낮춘 꼴은 그 말까지 지우고 센다('적자 폭 낮췄다'의 적자도 악재 말이 아님 · 뚝의 COST_DOWN_RE와 같은 생각 · 말뭉치에서 태그가 바뀌는 것은 위 2건)
const LOW_GOOD_RE = /(?:의존도?|부채(?:\s?비율)?|비용|원가|불량률?|저항|문턱|(?:진입\s?)?장벽|리스크|위험|부담|이자|손실|적자|탄소|배출량?|발열|(?:소비\s?)?전력(?:\s?소모|\s?소비)?|금리|우려|불확실성|변동성)(?:\s?폭)?[이가을를은는도]?\s?(?:[\d.]+\s?%p?\s?)?(?:이상\s?|가량\s?|넘게\s?)?(?:더\s?|크게\s?|대폭\s?)?낮(?:춰|춘|췄)/g;
// 실적 말 뒤의 감소·급감·둔화는 악재 말(205차 — '현대차 10월 판매 6.3% 감소'·'[컨콜] LG전자 "4분기 TV 수요 감소 전망…"'·'…AI 투자 둔화는 '변수''가 중립·호재였다).
// 그 실적 말('유럽 수주 32% 급감'의 수주)은 호재 낱말로 세지 않고 보이는 낱말은 실제 말(감소·급감·둔화) · 바로 뒤가 '우려'면 우려로만 센다(두 번 세지 않음 —
// '…투자 둔화 우려 '국장 투매' 진정…저가매수 기회') · '…성장 둔화 우려 딛고'(우려가 지나가 호재로 바뀐 뒤)도 세지 않는다 · 지분·주식 수 감소(공시)는 실적 말이 아니라 그대로
const PERF_DOWN_RE = /(?:매출|영업\s?이익|영업익|순이익|이익|판매(?:량)?|수주(?:액|잔고)?|출하(?:량)?|수출|주문|수요|실적|점유율|가입자|현금\s?흐름|마진|이익률|수익성|성장(?:세)?|업황|투자|경기)(?:[이가은는도])?\s?(?:[\d.]+\s?%p?\s?)?(?:급감|감소|둔화)(?!\s?(?:우려|호재))/g;
// 줄면 좋은 것의 축소·감소·급감·둔화('폴리실리콘 적자 축소'·'뷰티 부문 3분기 적자 폭 축소' — '적자'로 악재였다)와 '주문감소 없어'·'뚜렷한 악재 없이'·'악재 공시 없이',
// '생산 차질 끝나고·만회', '일시적 실적 급감'·'수익성 악화는 일시적', '업황 둔화 속 연구개발비 확대'·'악재 속 ‘선제적 매수’'(그 속에서 한 일이 그 기사의 일 — 양보 마디와
// 같은 생각)는 악재 말로 세지 않는다(205차)
const GOOD_DROP_RE = /(?:적자|손실|부채|비용|원가|재고|공매도(?:\s?잔고)?|대차\s?잔고|위험|리스크|불확실성|변동성|이자|연체율?|불량률?)(?:\s?폭)?[이가은는도]?\s?(?:[\d.]+\s?%p?\s?)?(?:급감|감소|축소|둔화)|(?:급감|감소|악화|차질|악재)\s?(?:공시\s?)?(?:없|아니)|차질\s?(?:을\s?)?(?:끝|만회|해소|정상화|회복)|일시적(?:인)?\s?(?:[가-힣]{1,4}\s)?(?:급감|감소|악화|차질|둔화)|(?:급감|감소|악화|차질|둔화)(?:는|은|가|이)?\s?일시적|(?:악재|둔화|급감|감소|악화|차질)\s속/g;
export function tagSentiment(text) {
  // 환율 강세·약세는 종목 호재·악재가 아니다('현대차, 원화 강세·원자재 부담…목표가 하향')
  // 규제·제재 완화·해제·유예는 호재(62차 — '…해상풍력 규제 완화 논의에 기대감'·'제재 유예 2개월 연장'을 '규제'·'제재'로 악재로 보던 것)
  // 수주·계약·승인·협상·투자 유치 뒤에 무산을 뜻하는 말이 오면 좋은 낱말은 빼고 무산 말만 센다(117차 — '…수주 불발'이 호재, '계약 해지'·'수주 취소'는 1:1 중립이었다 ·
  // '실패'는 '불발', '해지'는 '취소'로 셈). 상장·인수·합병·매각의 중단은 쪽마다 뜻이 갈려 그대로('솔리다임 美 상장 중단에 SK하이닉스 주가 반등').
  // '흔들리지 않는 HBM 기술'·'흔들림 없는 성장'·'흔들려도'와 '경쟁입찰 무산'(단독 응찰한 쪽엔 나쁜 소식이 아님)은 악재 말로 세지 않는다
  // '무인수상함'·'신주인수권부사채' 속 '인수'는 인수합병이 아니라 빼고 센다(119차 — '심텍, 1500억원 규모 영구 신주인수권부사채 사모 발행 결정'·'HD현대중공업·안두릴, 600t급 무인수상함 진수…'가 호재였다)
  // '급등락'은 오름 말이 아니고 '성장통'은 성장이 아니다(174차 — '11월 4주차 한미반도체 주가 급등락 속 16만원대 마감'·'…에이피알, 성장통인가 한계인가'가 호재였다)
  // '하락장·급락장·강세장·…장세' 같은 시장 국면 말은 호재·악재 낱말로 세지 않는다(178차 — '급락장 뚫고 … 에이피알 나홀로 웃었다'·'…LG엔솔 하락장서 '반전''이 '급락·하락'으로
  // 악재였다 · 아래 MKT_PHASE_RE, 방향과 같음)
  // '무배당'은 배당이 아니라 악재 말로 센다(176차 — '1.4조 자사주 소각에도 주주들 손에는 "한푼도 없다"…삼성SDI, 2027년까지 "무배당"'이 '배당'으로 호재였다)
  const offs = [], flips = { pos: [], neg: [] };
  let noDiv = false, revGrowth = false, perfDown = '';
  const raw = String(text || '').replace(CONCEDE_RE, concedeOff).replace(CONCEDE_EN_RE, ' ').replace(/(?:원화|달러|엔화|유로)\s?(?:강세|약세)|무인\s?수상|신주\s?인수권|급등락|성장통/g, '').replace(MKT_PHASE_RE, ' ').replace(/(?:규제|제재)\s?(?:완화|해제|철폐|폐지|정지|유예)/g, '호재').replace(WORRY_OFF_RE, '호재').replace(NEG_GROW_RE, '$1')
    .replace(/흔들(?:리지\s?않|림\s?없|릴\s?때가\s?아니|려도)|경쟁\s?입찰[^…,·]{0,6}무산/g, '')
    .replace(/(?:수주|계약|승인|협상|투자\s?유치)\s?(?:[가-힣]{1,4}\s)?(불발|무산|실패|좌초|결렬|취소|철회|해지|백지화)/g, (m, w) => (w === '실패' ? '불발' : w === '해지' ? '취소' : w))
    .replace(EN_DEAL_OFF_RE, (m) => { offs.push(m.replace(/\s+/g, ' ').toLowerCase()); return ' '; }).replace(EN_DEAL_WEAK_RE, (m) => m.replace(/deal/gi, ' '))
    .replace(EN_RECORD_PAST_RE, ' ').replace(EN_COST_UP_RE, '$1 ').replace(EN_GAIN_GONE_RE, ' ').replace(EN_PAPER_GAIN_RE, ' ').replace(/\bcrashed\s+(?:his|her|their|my|a|an|into|onto)\b/gi, ' ')
    .replace(/무배당/g, () => { noDiv = true; return ' '; }).replace(BUYBACK_END_RE, ' ').replace(TREASURY_OUT_RE, ' ').replace(BUYBACK_GONE_RE, ' ')
    .replace(/역성장|마이너스\s?성장/g, () => { revGrowth = true; return ' '; }).replace(GROWTH_OFF_RE, ' ').replace(SUBWORD_OFF_RE, ' ').replace(BID_RACE_RE, ' ').replace(LOW_GOOD_RE, ' ').replace(BID_GO_RE, ' ').replace(BOOM_OFF_RE, ' ').replace(DIV_PROC_RE, ' ').replace(BID_AIM_RE, ' ').replace(STRIKE_OFF_RE, ' ')
    .replace(GOOD_DROP_RE, ' ').replace(PERF_DOWN_RE, (m) => { perfDown ||= m.match(/급감|감소|둔화/)[0]; return ' '; })
    .replace(FLIP_DOWN_RE, (m) => { flips.neg.push(flipWord(m)); return ' '; }).replace(FLIP_UP_RE, (m) => { flips.pos.push(flipWord(m)); return ' '; });
  const low = raw.toLowerCase();
  const hits = { pos: [], neg: [] };
  for (const w of POS) if (kwHit(raw, low, w)) hits.pos.push(w);
  for (const w of NEG) if (kwHit(raw, low, w)) hits.neg.push(w);
  if (offs.length) hits.neg.push(offs[0]);
  if (noDiv) hits.neg.push('무배당');
  if (revGrowth) hits.neg.push('역성장');
  if (perfDown) hits.neg.push(perfDown);
  hits.pos.push(...flips.pos); hits.neg.push(...flips.neg);
  if (/뚝(?![심섬딱배])/.test(raw) && !COST_DOWN_RE.test(raw)) hits.neg.push('뚝');
  if (EN_CRASHES_RE.test(raw) && !hits.neg.includes('crashed')) hits.neg.push('crashes');
  let score = hits.pos.length - hits.neg.length;
  const tp = raw.match(TARGET_RE);
  if (tp) score = /하향|↓|낮|내/.test(tp[1]) ? Math.min(score, -1) : Math.max(score, 1);
  let label = '중립', tone = 'neutral';
  if (score > 0) { label = '호재'; tone = 'pos'; }
  else if (score < 0) { label = '악재'; tone = 'neg'; }
  return { label, tone, score, keywords: [...new Set([...hits.pos, ...hits.neg])].slice(0, 4) };
}

// 같은 기사·같은 소식이 매체·표현만 바꿔 거듭 실린 것 — 괄호 꼬리표·문장부호를 빼고(종목 뉴스는 종목 이름·별칭 keys도 빼고)
// 글자쌍이 짧은 쪽 기준으로 겹치는 비율. 이름을 뺀 한글 제목은 70%, 영문(흔한 낱말이 많아 'Why … rising today'/'… falling today'도 0.84)과
// 이름 정보가 없는 지수 뉴스는 90%. 방향 말·호재·악재가 서로 반대면 글자가 비슷해도 다른 기사.
// 실측 10/22: 같은 소식('…추진선 건조…11월 초 인도' / '…테라 클로브호 오는 11월 인도') 0.7~0.8, 같은 재료의 다른 날 기사 0.47
const squashTitle = (t) => String(t ?? '').replace(/\[[^\]]*\]|\([^)]*\)|[\s'"‘’“”…·,.!?:\-–—|]/g, '').toLowerCase();
const titleGrams = (t, keys = []) => {
  let s = squashTitle(t);
  for (const k of keys.map(squashTitle).filter((x) => x.length >= 2).sort((x, y) => y.length - x.length)) s = s.split(k).join('|');
  const g = new Set();
  for (let i = 0; i < s.length - 1; i++) g.add(s.slice(i, i + 2));
  return g;
};
export function sameStory(a, b, keys = []) {
  const A = titleGrams(a, keys), B = titleGrams(b, keys);
  if (A.size < 4 || B.size < 4) return String(a ?? '').trim() === String(b ?? '').trim();
  const da = titleDir(String(a ?? '')), db = titleDir(String(b ?? '')), ta = tagSentiment(a).tone, tb = tagSentiment(b).tone;
  if ((da && db && da !== db) || (ta !== tb && ta !== 'neutral' && tb !== 'neutral')) return false;
  let k = 0;
  for (const x of A) if (B.has(x)) k++;
  const need = keys.length && !/^[\x00-\x7f]*$/.test(`${a}${b}`) ? 0.7 : 0.9;
  return k / Math.min(A.size, B.size) >= need;
}

// 제목 끝의 매체 꼭지 이름(' : 금융'·' : 기업주식정보'·' : 기업·산업' — 11/02~11/10 뉴스 2,821건 중 98건) — 기사 내용이 아니라 받을 때 뗀다(45차)
const SECTION_TAIL_RE = /\s:\s[가-힣·]{2,8}$/;
// 기사 시각 글자('12. 09. 오후 01:03' 꼴 — 한국 시각) · 구글·네이버·야후 기사 모두 같은 꼴(184차)
const newsClock = (ms) => new Date(ms).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
// recentDays>0 이면 최근 N일 뉴스만(구글 when: 연산자 + pubDate 필터), 최신순 정렬.
// 같은 기사·같은 소식은 최신 하나만(keys: 종목 이름·별칭 — 빼고 비교), 시세 안내 기사는 뒤로 — 8건 안에 서로 다른 실제 뉴스가 먼저(카드·AI 입력 모두)
// keep(title): 남길 기사 판정(종목 뉴스의 관련도 필터). 주면 검색 결과를 모두(최대 100건) 읽고 걸러 8건까지 — 182차: 앞 40건만 읽을 땐 기사가 많은 종목일수록
// 새 기사가 늦게 들어왔다(12/8 새 기사 10건 넘는 15종목은 발행부터 처음 들어오기까지 중앙 33분·60분 넘게 늦은 것 36% — 4건 이하 23종목은 중앙 20분·24%).
// 도박·카지노 광고 같은 스팸 제목은 어느 검색이든 뺀다.
// more: 3건이 안 되면 넓혀서 한 번 더 찾을 검색어(37차 — 합쳐서 고른다. 두 번째가 실패해도 첫 결과는 지킨다)
// extra: 구글보다 먼저 싣는 곳의 기사 목록(Promise — 184차, 종목 뉴스만) · 구글 결과와 함께 거르고 같은 소식은 하나만. 못 받으면 구글 결과만
async function googleNews(query, ko, recentDays = 0, keep = null, keys = [], more = null, extra = null) {
  const hl = ko ? 'ko' : 'en-US', gl = ko ? 'KR' : 'US', ceid = ko ? 'KR:ko' : 'US:en';
  const read = async (one) => {
  const q = recentDays > 0 ? `${one} when:${recentDays}d` : one;
  const xml = await http(`https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=${hl}&gl=${gl}&ceid=${ceid}`, { as: 'text' });
  const items = [];
  for (const b of xml.split('<item>').slice(1, keep ? 101 : 13)) {
    const pick = (tag) => { const m = b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return m ? decodeEntities(m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim()) : ''; };
    let title = pick('title');
    let source = pick('source');
    if (!source) { const idx = title.lastIndexOf(' - '); if (idx > 0) source = title.slice(idx + 3); }
    for (let i = 0; i < 3 && source && title.endsWith(source); i++) title = title.slice(0, -source.length).replace(/[\s\-–—|]+$/, '');
    title = title.replace(SECTION_TAIL_RE, ''); // 매체 꼭지 꼬리(45차)
    const pub = pick('pubDate');
    const pubMs = pub ? Date.parse(pub) : null;
    items.push({ title, source, time: pub ? newsClock(Date.parse(pub)) : '', pubMs, link: pick('link'), sentiment: tagSentiment(title) });
  }
  return items;
  };
  const pipe = (items) => {
  // 줄인 제목인 네이버 기사(186차)는 함께 받은 것(구글 결과 등)에 같은 기사의 더 긴 제목이 있으면 그것으로 — 관련도·스팸 거르기·같은 소식·시세 안내 판정이 모두 전체 제목으로
  // (구글 쪽 제목은 줄인 것이 아니다 — 일부러 '…'로 끝낸 제목을 다른 기사 제목으로 바꾸지 않게 네이버 기사만)
  for (const it of items) {
    const c = NAVER_ART_RE.test(String(it.link ?? '')) ? cutTitle(it.title) : '', f = c && fullestOf(c, items.map((x) => x.title));
    if (f) { it.title = f; it.sentiment = tagSentiment(f); }
  }
  // keep(제목, 기사) — 기사 시각까지 보고 거르는 쪽(192차 시장 일정 기사)도 있어 기사를 함께 넘긴다
  let out = items.filter((it) => it.title && !SPAM_RE.test(it.title) && !QUOTE_PAGE_RE.test(it.title) && !HOLDINGS_RE.test(it.title) && !INSIDER_RE.test(it.title) && !SPORTS_RE.test(it.title) && (!keep || keep(it.title, it)));
  if (recentDays > 0) {
    const cutoff = Date.now() - recentDays * 86400000;
    out = out.filter((it) => it.pubMs == null || it.pubMs >= cutoff);
  }
  out.sort((a, b) => (b.pubMs || 0) - (a.pubMs || 0));
  // 같은 소식은 최신 하나만(앞선 모든 기사와 비교) · 시세 안내는 뒤로 · 8건 — 시세 안내가 아닌 기사 8건이 차면 더 비교하지 않는다(182차 — 100건을 서로 다 비교하면
  // 54종목에 26만 번, 로컬에서 79초(변이 시험과 함께 돌 때) · 남는 8건은 다 비교한 것과 같다)
  const uniq = [], price = [];
  for (let i = 0; i < out.length && uniq.length < 8; i++) {
    const it = out[i];
    if (out.slice(0, i).some((p) => sameStory(p.title, it.title, keys))) continue;
    (priceOnly(it.title) ? price : uniq).push(it);
  }
  return [...uniq, ...price].slice(0, 8);
  };
  const [first, ex] = await Promise.all([read(query), Promise.resolve(extra).then((x) => (Array.isArray(x) ? x : []), () => [])]);
  let out = pipe([...first, ...ex]);
  if (more && out.length < 3) out = pipe([...first, ...ex, ...(await read(more).catch(() => []))]);
  return out;
}

// ---------- 종목 뉴스 보충 — 네이버 증권(국내)·야후 파이낸스(미국) (184차) ----------
// 구글 뉴스는 검색에 잡히기까지 늦다 — 12/8 내 종목 새 기사가 발행부터 news.json에 처음 들어오기까지 국내 274건 중앙 20.5분·미국 244건 49분
// (봇 15분 간격 포함 — 182차가 5분으로). 기사를 바로 싣는 목록도 함께 받아 구글 결과와 합친다(googleNews extra — 관련도·스팸·시세 안내 거르기와 같은 소식 하나만은 같다).
// 두 곳 모두 응답 꼴을 개발 중에 확인하지 않았다(외부 데이터에 접속하지 않음) — 기사 꼴(제목·주소, 시각이 지금부터 7일 안·10분 뒤까지)이 아닌 것은 버리고,
// 못 받거나 못 읽으면 빈 목록(구글 결과만). 보충이라 4초까지만 기다린다(구글과 함께 받는다)
const EXTRA_NEWS_TIMEOUT = 4000;
const freshNewsMs = (ms, now) => ms <= now + 10 * 60000 && ms >= now - 7 * 86400000; // 시각을 못 읽어 NaN이면 거짓
const plainText = (s) => decodeEntities(String(s ?? '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
// 네이버 시각 '202612091003' — 한국 시각 12자리
export const kstStamp = (s) => { const m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(String(s ?? '').trim()); return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4] - 9, +m[5]) : NaN; };
// ---------- 줄인 제목 → 전체 제목(186차) ----------
// 네이버 증권 목록의 제목은 길면 40자 안팎에서 '...'로 끝난다(12/9 14:21 news.json 네이버 기사 51건 중 13건 · 구글 231건·야후 목록 31건은 0건).
// 잘린 제목은 화면·관련도·호재/악재·이유 고르기·AI 입력을 모두 흐린다 — 같은 기사 안의 더 긴 같은 제목 칸, 지난 회차에 찾아 둔 것, 함께 받은 구글 결과의
// 같은 기사 순으로 전체 제목을 찾고, 못 찾으면 줄인 제목 그대로(구글 검색에 실리면 그 회차에 바뀐다).
// 기사 페이지(n.news.naver.com)는 열지 않는다 — robots.txt가 모든 봇을 막고 AI 학습·RAG 목적의 접근을 금지한다(12/9 확인 · 29차처럼 네이버 화면 페이지는 읽지 않음)
// cutTitle: 끝이 '...'·'…'이면 그 앞부분(아니면 '')
export const cutTitle = (t) => { const m = /^(.*\S)\s*(?:\.{3}|…)$/.exec(String(t ?? '').trim()); return m ? m[1] : ''; };
// fullerTitle: s가 줄인 제목의 앞부분(cut)으로 시작하고 그 뒤에 점·줄임표 말고 글자가 더 있는지(띄어쓰기는 무시) · 200자 넘는 글(기사 본문 등)은 아님 ·
// 앞부분이 띄어쓰기 빼고 8자보다 짧으면 아님(일부러 '…'로 끝낸 짧은 제목을 다른 기사 제목으로 바꾸지 않게)
const CUT_MIN = 8, squashSp = (s) => String(s ?? '').replace(/\s+/g, '');
export const fullerTitle = (cut, s) => {
  const a = squashSp(cut), t = String(s ?? '').trim(), b = squashSp(t);
  return a.length >= CUT_MIN && t.length <= 200 && b.startsWith(a) && /[^.…]/.test(b.slice(a.length));
};
// 여럿 중 고르기 — 줄이지 않은 것 먼저, 그다음 긴 것(없으면 '')
const fullestOf = (cut, list) => list.filter((v) => fullerTitle(cut, v)).sort((p, q) => (cutTitle(p) ? 1 : 0) - (cutTitle(q) ? 1 : 0) || q.length - p.length)[0] || '';
const NAVER_ART_RE = /^https:\/\/n\.news\.naver\.com\/mnews\/article\/\d{3}\/\d{10}$/;
// 제목 칸 이름 — 네이버 응답의 칸 이름을 확인하지 못해(184차의 titleFull은 12/9 공개 데이터에서 안 먹음) 이름에 title·headline·subject가 든 칸만 · 본문(body·summary 등)은
// 첫머리가 제목과 같아도 제목이 아니다
const TITLE_KEY_RE = /title|headline|subject/i;
// 찾아 둔 제목(기사 주소 → 제목) — 봇은 회차마다 직전 news.json으로 채운다(seedFullTitles · resetState가 비움). 구글 결과로 한 번 찾은 전체 제목은
// 그 기사가 구글 검색에서 밀려나도 내 종목 뉴스 목록에 남아 있는 동안 지킨다
const FULL_TITLES = new Map();
export function seedFullTitles(news) {
  for (const v of Object.values(news && typeof news === 'object' ? news : {}))
    for (const n of (v && Array.isArray(v.items) ? v.items : [])) if (n && n.link && typeof n.title === 'string') FULL_TITLES.set(String(n.link), n.title.trim());
}
// 네이버 증권 종목 뉴스 — 응답 어디에 있든 매체 번호(officeId)·기사 번호(articleId)·시각(datetime)·제목(title)이 있는 것을 기사로 · 주소는 네이버 뉴스 기사 페이지
export async function naverStockNews(code, now = Date.now()) {
  const j = await http(`https://m.stock.naver.com/api/news/stock/${code}?pageSize=20&page=1`, { as: 'json', timeout: EXTRA_NEWS_TIMEOUT });
  const out = [], seen = new Set();
  const walk = (x, depth) => {
    if (!x || typeof x !== 'object' || depth > 5) return;
    if (Array.isArray(x)) { for (const y of x) walk(y, depth + 1); return; }
    const o = String(x.officeId ?? '').trim(), a = String(x.articleId ?? '').trim(), ms = kstStamp(x.datetime);
    let title = plainText(x.title);
    if (title && /^\d{1,4}$/.test(o) && /^\d{1,12}$/.test(a) && freshNewsMs(ms, now)) {
      const link = `https://n.news.naver.com/mnews/article/${o.padStart(3, '0')}/${a.padStart(10, '0')}`;
      // 줄인 제목이면 같은 기사 안의 더 긴 같은 제목 칸(TITLE_KEY_RE — 여럿이면 줄이지 않은 것·긴 것 먼저)·지난 회차에 찾아 둔 제목으로(186차)
      const cut = cutTitle(title);
      const full = cut && fullestOf(cut, [...Object.entries(x).filter(([k, v]) => TITLE_KEY_RE.test(k) && typeof v === 'string').map(([, v]) => plainText(v)), FULL_TITLES.get(link)]);
      if (full) title = full;
      if (!seen.has(link)) { seen.add(link); out.push({ title, source: plainText(x.officeName), time: newsClock(ms), pubMs: ms, link, sentiment: tagSentiment(title) }); }
      return;
    }
    for (const v of Object.values(x)) walk(v, depth + 1);
  };
  walk(j, 0);
  return out;
}
// 야후 파이낸스 종목 헤드라인 RSS — 출처는 주소의 사이트(야후에 실린 것은 'Yahoo Finance')
export async function yahooStockNews(sym, now = Date.now()) {
  const xml = await http(`https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(sym)}&region=US&lang=en-US`, { as: 'text', timeout: EXTRA_NEWS_TIMEOUT });
  const out = [];
  for (const b of String(xml).split('<item>').slice(1, 41)) {
    const pick = (tag) => { const m = b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return m ? plainText(m[1]) : ''; };
    const title = pick('title'), link = pick('link'), ms = Date.parse(pick('pubDate'));
    let u = null;
    try { u = new URL(link); } catch { continue; }
    if (!title || !/^https?:$/.test(u.protocol) || !freshNewsMs(ms, now)) continue;
    const host = u.hostname.replace(/^www\./, '');
    out.push({ title, source: host === 'finance.yahoo.com' ? 'Yahoo Finance' : host, time: newsClock(ms), pubMs: ms, link, sentiment: tagSentiment(title) });
  }
  return out;
}

// ---------- 시장 일정 소식(180차) ----------
// 큰 시장 일정(calendar.mjs macroEvents — FOMC·CPI·고용·금통위)의 기사 — 구글 뉴스(한국어, 검색어에 최근 2일)에서 그 일정 낱말이 든 제목만, 최근 2일(now 기준)이고
// 발행 시각이 지금보다 1시간 넘게 뒤(잘못 찍힌 미래 시각)가 아닌 것만, 최신순으로 MACRO_HEADS건. 같은 소식·스팸은 googleNews가 거르고 시세 안내 제목은 뒤로 보낸다.
// 발표 뒤엔 결과 기사만(192차, 12/10 사용자 '뭐야 연준금리인상 이미 한거야? 오늘 밤이라고 하지 않았나?'): 발행 시각이 발표 시각 앞인 기사와 예고 꼴 제목(MACRO_PRE_RE —
// '내일 새벽'·'오늘 밤'·'앞두고'·'임박'·'D-1'·'관전 포인트'·'…할까?' 물음·'FOMC 대기'·'CPI 발표 대기'·'FOMC 경계감'·영어 ahead of·preview)은 뺀다. 12/10 FOMC 칸(발표 04:00)에
// 발표 전 기사가 게시 시각만 발표 뒤로 찍혀 결과 기사 사이에 끼었다 — 04:30 '[뉴욕 금가격] FOMC 대기 속 …'(04:23 · 같은 제목이 03:35엔 02:23)·05:15와 08:25 '내일 새벽 FOMC·엔비디아·…'
// (05:07·08:12)('발표 뒤엔 결과 기사가 저절로 앞'이라는 옛 가정이 틀림). '예고'·'전망'·'내일'만으로는 안 뺀다(결과 기사도 '추가 인상 예고'·'최종금리 전망'처럼 씀).
// 화면(docs/app.js macroHeadOk)도 같은 규칙 — 자체 시험이 낱말을 견줌
export const MACRO_HEADS = 3, MACRO_NEWS_DAYS = 2;
export const MACRO_PRE_RE = /내일\s*(?:새벽|아침|밤)|오늘\s*밤|앞두고|앞둔|임박|D-\s?\d|관전\s*포인트|미리\s*보기|프리뷰|[가-힣]까(?=\s*(?:[?？!]|$|[\[(…]))|(?:FOMC|CPI|금통위|고용\s?(?:지표|보고서)|소비자\s?물가|금리\s?결정)\s*(?:결과\s*|발표\s*)*(?:대기|경계)|\bahead of\b|\bpreview\b|\bawaits?\b|\bwhat to (?:expect|watch)\b/i;
export function macroHeadOk(title, ms, at, now) {
  if (!Number.isFinite(at) || now < at) return true; // 발표 전엔 다 남김
  return Number.isFinite(ms) && ms >= at && !MACRO_PRE_RE.test(String(title ?? ''));
}
export const MACRO_NEWS = {
  FOMC: { q: 'FOMC 금리', re: /FOMC|연준|파월|\bFed\b|기준\s?금리|금리\s?(?:인하|인상|동결)/i },
  '미국 CPI': { q: '미국 소비자물가 CPI', re: /CPI|소비자\s?물가/i },
  '미국 고용': { q: '미국 고용보고서', re: /고용\s?보고서|비농업|고용\s?지표|실업률|일자리/ },
  금통위: { q: '금통위 기준금리', re: /금통위|기준\s?금리|한국은행|한은/ },
};
export async function getMacroNews(ev, now = Date.now()) {
  const k = MACRO_NEWS[ev && ev.w];
  if (!k) return [];
  // 거르기는 googleNews 안(keep — 제목과 기사)에서 한다: 같은 소식 묶기·최신 8건 자르기보다 먼저 걸러야 발표 전 기사·예고 기사가 8건 자리를 차지해
  // 결과 기사가 밀려나지 않는다(192차 — 전엔 8건으로 자른 뒤에 걸렀다)
  const ok = (t, it) => k.re.test(t) && Number.isFinite(it.pubMs) && it.pubMs >= now - MACRO_NEWS_DAYS * 864e5 && it.pubMs <= now + 3600e3 && macroHeadOk(t, it.pubMs, ev.at, now);
  const items = await googleNews(`${k.q} when:${MACRO_NEWS_DAYS}d`, true, 0, ok);
  return items.slice(0, MACRO_HEADS).map((it) => ({ t: it.title, link: it.link, src: it.source, ms: it.pubMs }));
}
// 다시 받을 때 — 일정이 있고, 받은 적 없거나·일정이 바뀌었거나·받은 뒤 발표 시각이 지났거나·30분 지났으면(발표 뒤 2시간은 10분 — 결과 기사를 빨리)
// 발표 직후 15분 안에 받은 판이면 회차마다 다시(192차 — 12/10 04:00 FOMC: 04:00 회차는 발표 시각에 받아 결과 기사가 아직 없었고, 04:10 회차는 받은 지 10분이 안 돼
// 건너뛰어 04:15 판에야 결과 기사가 들어왔다 · 봇은 약 5분마다 돎)
export const MACRO_REFRESH_MS = 30 * 60e3, MACRO_HOT_MS = 10 * 60e3, MACRO_HOT_AFTER_MS = 2 * 3600e3, MACRO_FIRST_MS = 15 * 60e3;
export function macroDue(prev, evs, now) {
  if (!Array.isArray(evs) || !evs.length) return false;
  if (!prev || !Number.isFinite(prev.at) || !Array.isArray(prev.items)) return true;
  if (evs.map((e) => e.id).join('|') !== prev.items.map((x) => x && x.id).join('|')) return true;
  if (evs.some((e) => prev.at < e.at + MACRO_FIRST_MS && e.at <= now)) return true;
  const hot = evs.some((e) => now >= e.at && now < e.at + MACRO_HOT_AFTER_MS);
  return now - prev.at >= (hot ? MACRO_HOT_MS : MACRO_REFRESH_MS);
}

// ---------- 시장 조치(사이드카) — 뉴스 속보로 ----------
// 사이드카(프로그램매매 호가 효력정지 — 코스피200 선물 ±5%, 코스닥은 코스닥150 선물 ±6%·지수 ±3%가 1분 넘게 이어지면 프로그램 매수/매도 주문 5분 정지,
// 하루 한 번)는 시장 전체 조치라 종목 시세엔 표시가 없고, 무료 실시간 출처도 없다(네이버 지수 응답엔 칸이 없고, 네이버 PC·모바일 페이지는
// robots.txt가 모든 수집을 막고, 거래소 KIND는 방화벽이 막음 — 2026-11-06 확인). → 구글 뉴스 속보 제목으로 그날 시장·방향·시각을 찾는다.
// 방향은 '사이드카' 바로 앞 매수/매도, 시장은 그 앞의 가장 가까운 시장 이름('코스피 이어 코스닥도 매도 사이드카' → 코스닥),
// '코스피·코스닥 동반'처럼 둘을 함께 쓰면 둘 다. 방향이 없거나 '사이드카 해제'면 아님
const SIDECAR_RE = /(매수|매도)\s*['‘’"“”]?\s*사이드카/;
export function sidecarOf(title) {
  const t = String(title ?? '');
  const m = t.match(SIDECAR_RE);
  if (!m || /사이드카\S*\s*(?:해제|종료)/.test(t)) return [];
  const dir = m[1] === '매수' ? 'buy' : 'sell';
  const head = t.slice(0, m.index);
  if (!/이어/.test(head) && /코스피\s*[·ㆍ,]\s*코스닥|코스닥\s*[·ㆍ,]\s*코스피|코스피와\s*코스닥|코스닥과\s*코스피/.test(head)) return [{ mk: 'KOSPI', dir }, { mk: 'KOSDAQ', dir }];
  const i = Math.max(head.lastIndexOf('코스피'), head.lastIndexOf('코스닥'));
  return i < 0 ? [] : [{ mk: head.startsWith('코스닥', i) ? 'KOSDAQ' : 'KOSPI', dir }];
}
// 그날(한국시간) 09:00~15:40 기사에서 시장·방향마다 시각 하나 — 같은 시장·방향 기사가 3분 안에 3건 이상 몰린 첫 묶음의 두 번째 기사 시각.
// 실제 사이드카는 속보가 한꺼번에 쏟아진다(11/06 코스닥 09:06~09:10 15건 넘게·코스피 09:36~09:37 7건). 시각을 잘못 찍는 언론사가 있어
// (09:04 서킷브레이커 기사를 08:40·08:54로, 09:35쯤 코스피 사이드카 기사를 09:13·09:14로 — 두 건이 1분 간격으로 붙기도 함) 2건으론 부족하다.
// 두 번째로 보도한 시각이라 실제 발동보다 1~2분 늦을 수는 있어도 이르지는 않다
const KST_OFF = 9 * 3600e3;
const kstDay = (ms) => new Date(ms + KST_OFF).toISOString().slice(0, 10);
const kstMinOf = (ms) => { const d = new Date(ms + KST_OFF); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
export function sidecarEvents(items, now = Date.now()) {
  const day = kstDay(now), by = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || !Number.isFinite(it.pubMs) || kstDay(it.pubMs) !== day || kstMinOf(it.pubMs) < 9 * 60 || kstMinOf(it.pubMs) > 15 * 60 + 40) continue;
    for (const e of sidecarOf(it.title)) { const k = `${e.mk}|${e.dir}`; if (!by.has(k)) by.set(k, []); by.get(k).push(it.pubMs); }
  }
  const out = [];
  for (const [k, ts] of by) {
    ts.sort((a, b) => a - b);
    const i = ts.findIndex((t, j) => j + 2 < ts.length && ts[j + 2] - t <= 3 * 60e3);
    if (i >= 0) { const [mk, dir] = k.split('|'); out.push({ kind: 'sidecar', mk, dir, at: new Date(ts[i + 1]).toISOString() }); }
  }
  return out;
}
// 구글 뉴스 '사이드카' 최근 하루 기사 [{ title, pubMs }] — 발행 시각 없는 기사는 뺀다
export async function getSidecarNews() {
  const xml = await http(`https://news.google.com/rss/search?q=${encodeURIComponent('사이드카 when:1d')}&hl=ko&gl=KR&ceid=KR:ko`, { as: 'text' });
  return xml.split('<item>').slice(1).map((b) => {
    const pick = (tag) => { const m = b.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`)); return m ? decodeEntities(m[1].replace(/<!\[CDATA\[|\]\]>/g, '').trim()) : ''; };
    const pub = Date.parse(pick('pubDate'));
    return { title: pick('title'), pubMs: Number.isFinite(pub) ? pub : null };
  }).filter((it) => it.title && it.pubMs != null);
}
// 그날 시장 조치 기록 { day: 'YYYY-MM-DD'(한국), v: 판, items[{ kind: 'cb'(서킷브레이커)|'sidecar', mk: 'KOSPI'|'KOSDAQ', dir?: 'buy'|'sell', at: ISO }] }
// — 그날 시각인 것만(날이 바뀌면 새로), 같은 조치(종류·시장·방향)는 가장 이른 시각 하나, 시각순. 없으면 null.
// v: 사이드카 판정 규칙의 판 — 다르면 그날 사이드카 기록을 버리고 다시 찾는다(서킷브레이커는 시세 정지 시각이라 유지)
export const MEASURES_V = 2;
export function mergeMeasures(prev, found, now = Date.now()) {
  const day = kstDay(now), keepSc = prev?.v === MEASURES_V;
  const ok = (x) => !!x && (x.kind === 'cb' || (x.kind === 'sidecar' && (x.dir === 'buy' || x.dir === 'sell'))) && (x.mk === 'KOSPI' || x.mk === 'KOSDAQ')
    && Number.isFinite(Date.parse(x.at)) && kstDay(Date.parse(x.at)) === day;
  const items = (Array.isArray(prev?.items) ? prev.items : []).filter((x) => ok(x) && (x.kind === 'cb' || keepSc)).map((x) => ({ ...x }));
  for (const e of (Array.isArray(found) ? found : []).filter(ok)) {
    const same = items.find((x) => x.kind === e.kind && x.mk === e.mk && x.dir === e.dir);
    if (!same) items.push({ kind: e.kind, mk: e.mk, ...(e.kind === 'sidecar' ? { dir: e.dir } : {}), at: e.at });
    else if (Date.parse(e.at) < Date.parse(same.at)) same.at = e.at;
  }
  items.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  return items.length ? { day, v: MEASURES_V, items } : null;
}

// ---------- 종목 뉴스 관련도 ----------
// 구글 뉴스 검색은 느슨해서 도박·카지노 광고, 다른 종목이 주인공인 시황·상장 공지 기사가 섞인다
// (실측 2026-10-21: 238건 중 93건(39%)이 제목에 종목 이름 없음 — '토토미 쌀국수', 'a1 카지노', 'ELW 224종목 신규 상장' 등).
// → 제목에 그 종목의 이름·별칭·티커가 있는 기사만 남긴다. 다른 이름으로 불리는 종목은 별칭으로 보완.
// 쇼핑 상품 목록('LG생활건강 유럽트레블 뉴월드에디션 명절 선물세트, 쇼핑백 포함, 9세트' — 토스 쇼핑 · 12/7 LG생활건강 +2.05%의 급등락 기록 이유였다)도 뺀다(164차 — 끝이 ', 9세트'·', 2개입'·
// ', 30포'처럼 수량이거나 '쇼핑백 포함' · 10/20~12/8 제목 18,166건 중 1건) · 맨 앞이 '[인사]·[부고]·[게시판]'인 공지('[인사] 삼성전자 DS 상무'·'[부고] 김기인(안랩 부사장)씨 장인상'·
// '[게시판] 현대커머셜·HD건설기계, 120개월 초장기 할부 프로그램')도 뺀다(166차 — 주가 이유가 아닌 공지 · 같은 기간 18건)
export const SPAM_RE = /카지노|바카라|토토\s?사이트|스포츠\s?토토|먹튀|꽁머니|홀덤|양방\s?배팅|파워볼|릴게임|슬롯\s?머신|온라인\s?슬롯|#[^\s#]{2,}.*#[^\s#]{2,}|채널\s?지웁니다|반드시\s?체크해\s?보세요|\*[^*\s]{0,6}\s?속보\*|물량\s?모아둘\s?기회로\s?보이며|\((?=[A-Za-z]*[A-Z]{2,}[a-z])(?=[A-Za-z]*(?:[A-Z][a-z]+[A-Z]+[a-z]|[a-z][A-Z]+[a-z]+[A-Z]))[A-Za-z]{10}\)\s*$|투자분석\s*\d{4}\.\s*\d{1,2}\.\s*\d{1,2}\.?\s*$|,\s*\d+\s?(?:개입?|세트|팩|병|매|박스|봉|캔|포|정)\s*$|쇼핑백\s?포함|^\[\s?(?:인사|부고|게시판)\s?\]/;
// 날짜만 붙은 자동 분석 쪽('유진로봇 투자분석 2026. 10. 28' — 주달, 10/20~12/1 제목 23건)도 뺀다(132차 — 10/29 유진로봇 -2.65%의 이유였다) // 넷은 유튜브 낚시 제목(41차) · 씽크풀 자동 글 '…물량 모아둘 기회로 보이며 이후 전망 및 대응전략'·끝의 무작위 영문 10자 '(PpuuHQKAIs)'(53차)
// 기사가 아닌 시세 페이지('NVIDIA Corporation (NVDA) Stock Price, News, Quote & History'·'Apple AAPL Stock Price and Chart | Live AAPL Quote Today'·'TSM Stock Price — TSMC Chart')
// — 구글 뉴스가 늘 새 날짜로 잡아 뉴스 칸과 AI 입력을 차지했다(11/02~11/10 미국 뉴스 55건 중 1~3건씩). 어느 검색이든 뺀다(45차)
// 93차 — 복수형·다른 매체 꼴도: 'Tesla (TSLA) Stock Price, News, Quotes, Financial Reports'(Moomoo)·'Tesla Stock Quotes, Company News And Chart Analysis'(IBD)·
// 'Microsoft Corporation (MSFT.O) | Stock Price & Latest News'(Reuters) — 11/12~11/19 미국 뉴스 897건 중 3건(11/19 테슬라 카드 첫 뉴스)
// 164차 — 야후 'Interactive Stock Chart'(옵션 'PLUG Dec 2026 1.500 put (PLUG261231P00001500) Interactive Stock Chart - Yahoo Finance' — 12/7 플러그파워 -4.53%의 급등락 기록
// 이유였다)·'MSFT,KLAC,… | stock prices | quote comparison'·CNN '… Stock Quote Price and Forecast'·코인 거래소의 토큰 주식 시세('Apple Tokenized Stock (Robinhood) price today,
// AAPL to USD live price, marketcap and chart'·'… Live Price Chart, Market Cap & News Today')·Moomoo 옵션표('TSLA 261111 297.50P (TSLA261111P297500) Stock Options Chain | Quotes & News')·
// 토론방('… Stock Forum & Discussion'·'… Stock Community & Discussion')·'… Stock Price & Real-time Quotes'·X '… stock price, chart and posts'도 — 10/20~12/8 뉴스 제목 18,166건 중
// 55건(모두 기사 아님 · 옵션 이야기를 다룬 기사 'Amazon options chain signals 8% earnings swing …'는 그대로)
// 166차 — 비즈니스 인사이더 시세 페이지('Amazon.Com Inc (AMZN) Stock Price and Data'·'Tesla, Inc. Common Stock (TSLA) Stock Price and Data' — 12/8 미국 뉴스 칸에 3건 ·
// 10/20~12/8 제목 18,166건 중 5건, 모두 시세 페이지)도
// 167차 — 티커 괄호 바로 뒤가 끝인 'Stock Chart'·'Stock Price Today(: $1.22)'('Tesla (TSLA) Stock Chart'·'Plug Power Inc (PLUG) Stock Price Today: $1.22')·끝이 '| PLUG.USD'인
// Moomoo 페이지('Plug Power Inc. Research & Ratings | PLUG.USD' — 12/8 플러그파워 뉴스 칸에 'Plug Power (PLUG) Stock Chart'와 함께 떴다)·'… | MSFT Live Chart & News'도 —
// 같은 기간 13건, 모두 시세 페이지('TSM stock price today: TSMC rises to $375.86'처럼 괄호 티커가 없는 자동 기사는 그대로)
// 174차 — 이 꼴들을 비켜 가던 시세 페이지('Amazon Stock Price Today | NASDAQ: AMZN Live'·Moomoo 'SpaceX(SPCX) Stock Price Today | Quotes & News'(끝이 '| PLUG.USD'가 아닌 꼴)·
// 'Apple (AAPL) Stock Price, News & Forecasts'·'… Stock Price, Trades & News'·'Apple (AAPL) Stock Price Today (NASDAQ), Market News'·'Tesla Stock Price, Chart, and Forecast')와
// 토큰 주식 회사 정보('Apple (Securitize Tokenized Stock): Funding, Investors, Team and Key Events')·배당 안내('CHIX:1PLUGm Dividend: Does Plug Power Inc Pay a Dividend?') 페이지도 —
// 10/20~12/8 제목 18,166건 중 17건, 모두 기사 아님('Nvidia Stock Price Today: NVDA Rebounds 3%…'처럼 뒤에 소식이 붙은 자동 기사는 그대로)
export const QUOTE_PAGE_RE = /\b(?:stock\s+price|quotes?)\s*[,&]?\s*(?:company\s+)?(?:news|quotes?|history|chart|analysis)\s*(?:[,&]|\band\b)\s*(?:and\s+)?(?:company\s+)?(?:news|quotes?|history|chart\s+analysis|analysis)\b|\bstock\s+price\s+and\s+chart\b|\blive\s+[A-Z.]{1,6}\s+quote\b|\bstock\s+price\s*[—–-]\s*[^—–-]*\bchart\s*$|\|\s*stock\s+price\s*&\s*latest\s+news\s*$|\binteractive\s+stock\s+chart\b|\bquote\s+comparison\b|\bstock\s+quote\s+price\s+and\s+forecast\b|\blive\s+price\b.*\b(?:chart|market\s*cap|marketcap)\b|\bmarket\s*cap\s*(?:&|and)\s*(?:news|chart)\b|\btokenized\s+(?:stock|bstocks)\b[^|]*\bprice\b|\boptions\s+chain\s*\|\s*quotes?\b|\b[A-Z]{1,6}\d{6}[CP]\d{4,8}\b|\bstock\s+(?:forum|community)\s*(?:&|and)\s*discussion\b|\bstock\s+price\s*&\s*real-?time\s+quotes?\b|\bstock\s+price,\s*chart\s+and\s+posts\b|\bstock\s+price\s+and\s+data\s*$|\(\s?[A-Z.]{1,6}\s?\)\s+stock\s+(?:chart|price\s+today(?:\s*:\s*\$\s?[\d.,]+)?)\s*$|\|\s*[A-Z]{1,5}\.USD\s*$|\blive\s+chart\s*&\s*news\b|\bstock\s+price\s+today\s*\|\s*(?:quotes?\s*&\s*news|(?:nasdaq|nyse|amex)\s*:\s*[A-Z.]{1,6}\s+live)\s*$|\bstock\s+price,\s*(?:news\s*&\s*forecasts?|trades\s*&\s*news)\b|\bstock\s+price\s+today\s*\((?:nasdaq|nyse)\),\s*market\s+news\b|\bstock\s+price,\s*chart,?\s*and\s+forecast\s*$|\(\s?securitize\s+tokenized\s+stock\s?\)|\bfunding,\s*investors,\s*team\s+and\s+key\s+events\b|\bdividend:\s*does\b[^?]*\bpay\s+a\s+dividend\?/i;
// 기관의 13F 보유 변동 공시 자동 기사(MarketBeat — 'Apple Inc. $AAPL Stock: Axxcess Wealth Management LLC Lowers Stake'·'2,311 Amazon.com, Inc. $AMZN Shares Sold by Gibson Capital LLC')
// — 회사 소식이 아니라 분기 지분 신고라 뺀다. 11/02~11/10 미국 뉴스 칸 6,907개 중 470개(6.8%), 제목의 캐시태그($AMZN)로 가린다(48차)
export const HOLDINGS_RE = /^(?=.*\$[A-Z]{1,5}\b).*\b(?:Stock|Shares?|Stake|Position|Holdings?)\b/;
// 스포츠 기사(103차 — 현대건설 여자배구단·삼성 라이온즈 기사가 종목 뉴스로 잡혔다: 11/24 현대건설 +5.28%의 이유가 '…예열 마친 현대건설은 올라갈 일만 남았다 [수원 현장]',
// '모마의 강타에 무너진 현대건설…개막 4연패'처럼 오름·내림 말도 든다) — 받을 때 빼고, '왜 움직였나'·AI 입력의 원인 아닌 기사(CSR_RE)에도 넣는다(화면 docs/app.js와 같은 글).
// '지배구조'의 '배구'·'[국감 현장]'은 아님 · 10/20~11/25 제목 10,928건 중 17건(모두 스포츠 기사)
export const SPORTS_RE = /(?<!지)배구|V-?리그|KOVO|K리그|범실|블로킹|서브\s?리시브|승점|\d연승|\d연패|홈\s?개막전|홈경기|원정경기|\[(?:IS\s[^\]]*|게임노트)\]|\d\s?(?:대|-|:)\s?\d\s*(?:완승|완패|완파|승리|패배|격파|일축|역전)|라이온즈|트윈스|이글스|베어스|타이거즈|자이언츠|랜더스|히어로즈|다이노스|스코어\s?예측|승리\s?확률|경기\s?(?:결과|일정)|선발\s?라인업|슈퍼리그|프리미어\s?리그|분데스리가|라리가|세리에\s?A|챔피언스\s?리그|직관\s?(?:경기|맞대결|빅매치)|원더독스|신인감독/;
// 내부자 거래 보고(Form 4) 자동 기사(77차, Stock Titan·GuruFocus — 'Amazon (AMZN) director Brad D. Smith converts a stock award into shares held in trust'·
// 'Super Micro Computer (SMCI) withholds 1,525 shares for taxes …'·'Microsoft (MSFT) CFO sells 5,912 and 1,393 shares under a prearranged trading plan')
// — 임원 보상 주식 전환·세금 원천징수·계획 매도라 회사 소식이 아니다. 지난 7일 미국 기사 1,150건 중 15건이지만 몰려 나와 11/18 아마존 뉴스 8건 중 5건.
// '(티커) 직함 … 거래 말 … shares/주식 수'만 — 'What Does Nvidia (NVDA) CEO Resignation Mean …'·'… executive says AI demand holds up into 2027'은 그대로
// 93차 — 다른 매체 꼴도: 거래소 붙은 티커 'Apple(AAPL.US) Director Sells US$31.77 Million in Common Stock'(Moomoo)·'Plug Power (NASDAQ:PLUG) Stock: Insider … Sells 13,312 Shares'(MarketBeat)·
// 'An Apple (AAPL) director gave away 50,000 shares …'·'At $1.10 apiece, Benjamin Haycraft sold 13,312 shares of Plug Power (PLUG) …'(Stock Titan)·
// '… proposes selling 13,312 Plug Power (PLUG) shares under a trading plan.'·'… Intent to Sell 13,312 Shares Under Rule 10b5-1 Plan'·'Super Micro director Scott Angel buys $49,940 in SMCI shares'·
// 'Plug Power CSO & GM EMEA Benjamin Haycraft sells $14,643 in stock'(Investing.com — 직함 뒤 콤마 든 정확한 금액만: 'Tesla CEO … sells $5B in Tesla stock'은 그대로)·
// 'Insider trades: Microsoft, Netflix, …' — 11/12~11/19 미국 뉴스 897건 중 9건·배포 직후 1건. 'Nvidia director sold nearly $1B in stock weeks before the … scandal'(취재 기사)·
// 'Billionaire Bill Ackman Sold 2 Million Shares of Microsoft Stock …'(투자자 소식)은 그대로
// 113차 — Stock Titan·Investing.com의 다른 꼴도: 직함 앞 한 낱말·VP·chief·counsel('Microsoft (MSFT) marketing chief sells shares at $531 each.'·'Amazon (AMZN) VP … sold 2,343 shares …')·
// 'proposes selling'('Solely to cover taxes, Plug Power (PLUG) CFO proposes selling shares valued at $66,477.' — 11/25 플러그파워 AI 진단에 'CFO의 자사주 매도 공시로 인한 투자 심리 악화로 급락'으로
// 쓰였다)·'(Nasdaq: MSFT)'·'… withheld for taxes'·'Form 144 …'·'Employee plan buys …'·'Three stock awards gave …'·'A 9,000-unit stock award …'·'He later sold … shares'
// (10/20~11/25 제목 11,000여 건 중 새로 15건, 'Supermicro Files New Form 4 as Shares Slip'·'Rep. Pete Sessions Sells Shares of …'은 그대로)
export const INSIDER_RE = /\((?:[A-Z]+:\s?)?[A-Z]{1,5}(?:\.[A-Z]{1,2})?\)\s+(?:Stock:\s+)?(?:(?:[a-z]+\s+)?(?:EVP|SVP|VP|CEO|CFO|COO|CTO|CSO|CAO|CLO|CMO|director|executive|officer|insider|president|chair\w*|chief|(?:general\s+)?counsel)\b.{0,50}?\b(?:sells?|sold|buys?|bought|holds?|converts?|acquires?|exercises?|gifts?|gave\s+away|delivers?|withh[oe]lds?|propos(?:es|ed)?\s+(?:to\s+sell|selling))\b(?:.{0,40}?\b(?:shares?|stock\s+awards?|common\s+stock)\b|\s+\d{1,3}(?:,\d{3})+)|withh[oe]lds?\b)|\bshares?\s+were\s+withheld\b|\btax\s+withholding\b|^At\s+\$[\d.,]+\s+(?:apiece|a\s+share|per\s+share|each),.{0,60}\b(?:sold|bought|sells|buys)\s+[\d,]+\s+shares\b|\b(?:sell|selling|sells|sale\s+of)\s+[\d,]+\s+(?:[A-Z][\w.&-]*\s+){0,4}(?:\([A-Z]{1,5}\)\s+)?shares\s+(?:under|pursuant\s+to)\s+(?:a\s+)?(?:pre-?arranged\s+)?(?:trading\s+plan|rule\s+10b5-1)|\b(?:director|officer|insider|CEO|CFO|COO|CTO|CSO|CAO|CLO|CMO|EVP|SVP|VP|president|chair\w*|general\s+counsel)\b[^$]{0,60}\b(?:buys|sells|bought|sold)\s+\$\d{1,3}(?:,\d{3})+(?:\.\d+)?\s+(?:in|of|worth\s+of)\s+(?:[A-Z]{1,5}\s+)?(?:shares|stock)\b|^Insider\s+trades?:|\bwithh[oe]ld\b.{0,30}?\bfor\s+taxes\b|^Form\s+(?:144|4)\b|^Employee\s+(?:stock\s+)?plan\s+(?:buys|bought|purchases?)\b|\bstock\s+awards?\s+(?:gave|converted\s+into)\b|\b[\d,]+-unit\s+stock\s+award\b|\b(?:he|she)\s+later\s+(?:sold|bought)\s+[\d,]+\s+shares\b/i;
// 뉴스에서 흔히 쓰는 다른 이름(종목코드·티커별). 없는 종목은 이름·영문명·티커로만 판단.
const NEWS_ALIAS = {
  '000660': ['하이닉스', '삼전닉스'], '010120': ['LS일렉트릭'], '329180': ['현대중공업', 'HD현대중'], '005380': ['현대자동차'],
  '373220': ['LG엔솔', '엘지에너지솔루션'], '028050': ['삼성이앤에이', '삼성엔지니어링'], '012450': ['한화에어로'],
  '079550': ['LIG D&A', 'LIG디펜스', 'LIG넥스원'], '005930': ['삼전'], '267260': ['HD현대일렉'], '298040': ['효성重'], '034020': ['두산에너빌'], // 줄임 이름(133차 — '…효성중공업·HD현대일렉 저평가론 고개'·'효성重·HD건설기계, 결국 파업'·'HD현대중은 합의했는데…')
  SPCX: ['SpaceX'], TSM: ['TSMC', 'Taiwan Semi'], SMCI: ['Supermicro'], GOOGL: ['Google', 'Alphabet'], GOOG: ['Google', 'Alphabet'], META: ['Meta'],
};
// 열쇠말로 찾으면 다른 말에 섞이는 줄임 이름(133차) — 'SKT'는 앞뒤가 영문·숫자가 아닐 때만('desktop' 아님), '삼성'은 계열사 이름이 이어지지 않고
// 하이닉스와 함께일 때만 삼성전자('삼성·SK하이닉스 HBM 공급권 재격돌'·'삼성·하이닉스 주가 급락' — 10/20~12/1 제목 36건이 SK하이닉스 뉴스에만 걸려 12/1 큰 소식
// '삼성전자·SK하이닉스 HBM 공급권 경쟁'의 관련이 SK하이닉스뿐이었다 · 'SKT, 효성중공업과 GW급 AIDC 구축' 같은 22건은 효성중공업 뉴스에만 걸렸다)
const ALIAS_RE = {
  '017670': /(?<![A-Za-z0-9])SKT(?![A-Za-z0-9])/,
  '005930': /^(?=.*하이닉스).*삼성(?!전자|전기|SDI|물산|바이오|중공업|重|E&A|이앤에이|엔지니어링|생명|화재|증권|카드|SDS|에스디에스|에피스|웰스토리|자산운용|벤처|디스플레이|그룹|家)/,
};
const normTitle = (s) => String(s ?? '').toLowerCase().replace(/[\s·.,'"’‘“”()[\]\-–—]/g, '');
// 우선주(코드 끝자리 5·7·9 + 이름 끝 '우', '2우B' 등)는 보통주 이름으로 — 'LG전자우' → 'LG전자'
export function krBaseName(name, code) {
  const n = String(name ?? '').trim();
  return /^\d{5}[579]$/.test(String(code ?? '')) ? n.replace(/\d?우[A-C]?$/, '') || n : n;
}
// 영문 회사명에서 법인 형태·주식 종류를 뗀 핵심 이름 — 'Tesla, Inc.' → 'Tesla', 'Amazon.com, Inc.' → 'Amazon'
export function enCoreName(en) {
  return String(en ?? '').replace(/\.com\b/i, '')
    .replace(/,?\s+(Inc\.?|Incorporated|Corporation|Corp\.?|Co\.|Company|Ltd\.?|Limited|Holdings?|plc|N\.V\.|S\.A\.|AG|SE|Class [A-Z]|Common Stock|Ordinary Shares|American Depositary.*|ADR|ADS)\b.*$/i, '')
    .replace(/[,.]\s*$/, '').trim();
}
// 제목에서 찾을 열쇠말(정규화) — 이름·보통주 이름·영문 핵심 이름(두 단어 이상이면 앞 두 단어도)·별칭
export function newsKeys(item) {
  const keys = new Set();
  const add = (s) => { const k = normTitle(s); if (k.length >= 2) keys.add(k); };
  const code = String(item?.code ?? '').trim();
  add(item?.name);
  if (item?.market === 'KR') add(krBaseName(item.name, code));
  else {
    const core = enCoreName(item?.en);
    if (core) { add(core); const w = core.split(/\s+/); if (w.length > 2) add(w.slice(0, 2).join(' ')); }
  }
  for (const a of NEWS_ALIAS[code] || []) add(a);
  return [...keys];
}
// 이름 바로 뒤에 계열사·다른 회사 이름이 이어지면('현대차' → '현대차증권, LS일렉트릭…', '현대건설' → '현대건설기계') 그 회사 기사
// (실측 2026-10-22: 현대차 이유로 '현대차증권' 기사가 잡힘, '…-현대차證'처럼 한자로 줄여 쓰기도 함). '현대차그룹'처럼 그 회사 묶음은 관련 기사로 둔다.
const AFFILIATE_SUFFIX = /^(?:증권|證|투자증권|캐피탈|카드|생명|화재|손해보험|손보|자산운용|기계|엔지니어링|중공업|모비스|글로비스|제철|로템|위아|오토에버|바이오로직스|바이오에피스|리츠|인베스트먼트|파트너스|홀딩스|지주|제조)/; // 홀딩스·지주는 따로 상장된 지주회사(59차 — 심텍 ↔ 심텍홀딩스) · 제조(130차 — 한국화장품 ↔ 따로 상장된 한국화장품제조, 10/20~11/30 제목 4건)
function onlyAffiliate(raw, item) {
  if (item?.market !== 'KR') return false;
  const code = String(item.code ?? '').trim();
  const names = [...new Set([item.name, krBaseName(item.name, code), ...(NEWS_ALIAS[code] || [])].filter(Boolean))];
  let found = false;
  for (const n of names) {
    for (let i = raw.indexOf(n); i >= 0; i = raw.indexOf(n, i + 1)) {
      found = true;
      // 제목 끝 '-현대차'는 증권사 리포트 출처 표기(현대차증권 — '고려아연, …목표가 129만원으로 하향-현대차')라 그 회사 언급이 아니다(50차)
      const attr = /[-–]\s?$/.test(raw.slice(0, i)) && raw.slice(i + n.length).trim() === '';
      if (!attr && !AFFILIATE_SUFFIX.test(raw.slice(i + n.length))) return false; // 제대로 된 언급이 하나라도 있으면 관련 기사
    }
  }
  return found; // 찾은 이름이 모두 다른 회사 이름의 앞부분(이름을 못 찾았으면 아래 일반 판정 그대로)
}
// 열쇠말이 제목에 있나 — 글자 사이 띄어쓰기·문장부호는 봐주되('LS ELECTRIC'·'SK 하이닉스') 한글과 한글 사이엔 띄어쓰기가 없어야 한다('삼전·닉스'의 가운뎃점은 됨)
// (129차 — 한글 낱말 사이의 띄어쓰기는 다른 말: '한국 화장품 산업이 호황…'이 한국화장품, '여성 뷰티 스킨케어 …'가 뷰티스킨, '한미 반도체 실적'이 한미반도체 기사로 잡혔다)
const KEY_SEP = String.raw`[\s·.,'"’‘“”()[\]\-–—]*`, KEY_SEP_KO = String.raw`[·.,'"’‘“”()[\]\-–—]*`;
const keyReCache = new Map();
function keyIn(raw, k) {
  let re = keyReCache.get(k);
  if (!re) {
    re = new RegExp([...k].map((c, i, a) => (!i ? '' : /[가-힣]/.test(a[i - 1]) && /[가-힣]/.test(c) ? KEY_SEP_KO : KEY_SEP) + c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(''));
    keyReCache.set(k, re);
  }
  return re.test(raw);
}
// 관련 기사인가 — 열쇠말이 제목에 있거나, 미국 종목이면 티커가 대문자 단어로 있으면('PLUG'는 되고 'plug-in'은 안 됨)
export function isRelevantNews(title, item, keys = newsKeys(item)) {
  const t = normTitle(title), raw = String(title ?? '').toLowerCase();
  if (keys.some((k) => t.includes(k) && keyIn(raw, k))) return !onlyAffiliate(String(title ?? ''), item);
  const code = String(item?.code ?? '').trim();
  if (item?.market === 'KR' && ALIAS_RE[code] && ALIAS_RE[code].test(String(title ?? ''))) return true; // 줄임 이름(133차)
  return item?.market !== 'KR' && /^[A-Z][A-Z.\-]{0,9}$/.test(code)
    && new RegExp(`(^|[^A-Za-z])${code.replace(/[.\-]/g, '\\$&')}([^A-Za-z]|$)`).test(String(title ?? ''));
}
// 시세만 알려 주는 자동 기사(이유 없음) — '왜 움직였나'·급등락 기록의 이유로는 건너뛴다(뉴스 목록엔 그대로).
// 실측(2026-10-22): 뉴스 224건 중 약 45건 — 'SK하이닉스 주가, 10월 22일 장중 1,281,000원 1.00% 하락', '현대건설 주가 상승 중',
// 'HD건설기계 장중 3%대 상승'. 이유가 붙은 제목('…추정치 웃돈 파두…주가는 장중 6.75% 하락')은 거르지 않도록 틀을 좁게 잡는다.
// docs/app.js의 PRICE_ONLY와 같게 유지(자체 테스트가 두 곳 결과를 비교).
export const PRICE_ONLY = [
  /주가,?\s*\d{1,2}월\s*\d{1,2}일(?:\s*(?:장중|장\s?마감|애프터마켓|프리마켓|시간외|오전|오후|소폭|업종\s*대비|기록(?:하며)?|흐름|지속|마감|중|-?[\d.]+%|[\d만,.]+(?:\s[\d,.]+)?원대?|(?:약|강)?보합(?:세|권)?|(?:상승|하락|오름|내림)세?|약세|강세))+\s*$/, // 'OO 주가, 11월 19일 장중 102,800원 4.46% 하락'·'… 27만 5,000원 1.61% 하락'·'… 0.57% 소폭 오름세'(49차)·'… 애프터마켓 소폭 상승 흐름 44,900원'·'… 266,000원 기록하며 약보합세'·'… 285,500원 6,000원 하락 장중 지속'(99차 — 날짜 뒤가 시세 말뿐이면, 10/20~11/20 이 꼴 271건이 모두 시세 안내)
  /^\S+(?:\s\S+){0,3}\s주가\s*(?:상승|하락|강세|약세|보합)\s*중$/,
  /^(?:\[특징주\]\s*)?(?:[A-Za-z][A-Za-z0-9&.\-]*\s)?[^\s,…·]+,?\s(?:(?:뚜렷한|특별한|별다른)\s*(?:공시|재료|이유|호재|악재|소식)\s*없이\s*)?(?:\d{1,2}일\s*)?(?:장중|장\s?초반|오전|오후)\s*[\d.]+%대?\s*(?:상승|하락|강세|약세|급등|급락)(?:\s*중|세)?$/, // '[특징주] 삼성전기, 뚜렷한 공시 없이 장중 8%대 하락세'·'[특징주] YG PLUS, …장중 14%대 급등'(103차 — '뚜렷한 공시 없이'는 이유가 없다는 말 · 영문 두 낱말 이름도)
  /^\S+(?:\s\S+){0,3}\s주가\s*[\d,]+원\s*(?:상승|하락|보합)\s*(?:후\s*)?장\s?마감$/,
  /^(?:\[특징주\]\s*)?[^\s,…·]+(?:\s[^\s,…·]+)?,?\s장중\s*[\d.]+%대?\s*(?:상승|하락|강세|약세|급등|급락)세?(?:하며|\s*보이며)?…?\s*[\d만,.]+원선?\s*(?:기록|거래)/,
  /^[^\s,…·]+(?:\s[^\s,…·]+)?,?\s장중\s*[\d.]+%대?\s*(?:상승|하락)해\s*[\d만,.]+원$/,
  /^\S+(?:\s\S+){0,3}\s거래량\s*[\d.]+%\s*(?:증가|감소)/,
  /^\d{1,2}일\s*[^\s,…·]+(?:\s[^\s,…·]+)?\s*[\d,]+원\s*[\d.]+%\s*(?:내려|올라)/,           // '4일 한화오션 52,400원 2.60% 내려 하락률 동일업종 평균보다…'
  /\|\s*Price:\s*[\d.,]+\s*\|\s*Chg%:/i,
  /주가,?\s*\d{1,2}월\s*\d{1,2}일\s*(?:장중|장\s?마감|오전|오후)?\s*[\d.]+%\s*(?:상승|하락)\s*동일업종/, // 'LS ELECTRIC 주가, 11월 5일 장중 11.94% 하락 동일업종 동반 약세'
  /\bstock\s+(?:(?:rises|falls)\s+\w+day,\s+(?:still\s+)?(?:out|under)performs\s+market|(?:out|under)performs\s+(?:competitors|market|\w+day\s+when\s+compared\s+to\s+competitors)(?:\s+on\s+(?:a\s+)?(?:strong|weak)\s+trading\s+day|\s+despite\s+(?:losses\s+on\s+the\s+day|daily\s+gains))?)$/i, // MarketWatch 자동 기사 'Plug Power Inc. stock outperforms competitors on strong trading day'·'… stock falls Tuesday, underperforms market'(45차)
  /\b(?:moved|opened|closed)\s+(?:up|down)\s+by\s+[\d.]+%\s+on\s+[a-z]{3,9}\.?\s+\d{1,2}\b/i, // 'Microsoft Corp Stock (MSFT) Moved Up by 3.24% on Nov 9: Facts Behind the Movement'(45차)
  /^(?!Why\b)(?:[A-Za-z][\w.&'’-]*\s){1,4}(?:(?:Stock|Shares)\s(?:\((?:[A-Z]+:\s?)?[A-Z]{1,5}(?:\.[A-Z]{1,2})?\)\s)?|Stock\sNews\s\([A-Z][a-z]{2,4}\.?\s\d{1,2},\s\d{4}\):\s[A-Z]{1,5}(?:\.[A-Z]{1,2})?\s)(?:(?:Rise|Fall|Gain|Drop|Climb|Slip|Jump|Sink|Slide|Dip|Rebound|Surge|Soar|Tumble|Plunge|Decline|Advance|Retreat)s?|Edges?\s(?:Up|Down|Higher|Lower))\s[\d.]+%\sto\s\$[\d,.]+(?:\s\([A-Z][a-z]{2,4}\.?\s\d{1,2}\)|\son\s[A-Z][a-z]{2,4}\.?\s\d{1,2})?$/, // 'Tesla Stock (TSLA) Falls 0.2% to $384.68 (Nov 24)'·'Microsoft Stock News (Oct 27, 2026): MSFT Rises 1.5% to $532.60'·'Super Micro Computer Shares Fall 6.85% to $25.025 on Nov. 16'(115차 — 가격까지에 날짜만 붙은 자동 기사, 10/20~11/25 제목 13,112건 중 11건 · 11/25 테슬라 프리 -2.13%의 이유로 떴다 · 'to $212.21 as …'처럼 원인이 이어지거나 'Why …'면 아님)
  /^\[마감분석\](?![^…]*[가-힣]에\s*(?:약세|강세|상승|하락|급등|급락|반등|반락))[^…]*?(?:마감|마쳐|종료|[\d.]+%대?\s*(?:상승|하락|급등|급락|강세|약세|내린|오른))/, // '[마감분석] 심텍 6%대 급등 9만9900원 마감'·'… 11%대 급락하며 41만5000원에 거래 마감'(49차 — 자동 기사)·'[마감분석] 현대차 500원 내린 26만6500원 마감'·'… 약보합 마감 속 공시 일정 주목'(99차 — '…' 앞에 마감 말이 있으면, 10/20~11/20 재경일보 자동 마감 기사 57건 모두 · '…관세 우려에 약세 마감'처럼 '…에 + 움직임' 원인이 붙으면 아님)
  /^\[특징주\]\s*[^\s,…·]+,?\s장중\s*(?:(?:강세|약세)…\s*)?[\d.]+%대?\s*(?:상승|하락|강세|약세|급등|급락)세?(?:하며|\s*(?:보이며|나타내며))?(?:…\s*|\s+)[\d만,.]+원(?:선|대)(?:로|으로)?(?:\s*(?:기록|거래|돌파|회복|하회|머물러|진입|밀려|붕괴|위협|근접|안착))?$/, // '[특징주] 삼성전기, 장중 4%대 상승…87만원선 돌파'(49차)
  /^\d{1,2}일\s*[^\s,…·]+(?:\s[^\s,…·]+)?\s*(?:장중\s*)?[\d,]+원\s*[\d.]+%\s*(?:상승|하락)(?=[,…\s]|$)/, // '4일 심텍 121,600원 8.28% 상승 동일업종 등락과 반대 방향'(49차)
  /^[^\s,…·]+(?:\s[^\s,…·]+)?\s[\d만,.]+원(?:으로)?\s*[\d.]+%\s*(?:상승|하락|급등|급락)…\s*(?:거래대금\s*[\d,.]+억원|장중\s*(?:저가|고가)\s*마감권)$/, // 'HD현대일렉트릭 66만원으로 3.08% 하락…거래대금 1926억원'(49차)·'현대차 25만2500원으로 5.61% 하락…장중 저가 마감권'(99차)
  /^[^\s,…·]+(?:\s[^\s,…·]+)?\s[\d만,.]+원\s*마감…\s*(?:하루\s*)?[\d.]+%\s*(?:상승|하락|급등|급락)(?:에\s*거래\s*집중|에도\s*거래량\s*[\d만,.]+주)?$/, // '효성중공업 157만7000원 마감…하루 11.95% 급락'(49차)
  /^\S+(?:\s\S+){0,3}\s주가\s*[\d,]+원\s*(?:상승|하락|보합)\s*후\s*마감$/, // '효성중공업 주가 214,000원 하락 후 마감'(49차)
  /^[^\s,…·]+(?:\s[^\s,…·]+)?\s[\d만,.]+원…\s*(?:고가|저가)\s*대비\s*[\d만,.]+원\s*(?:밀려|올라|내려|회복)$/, // 'LG에너지솔루션 33만7500원…고가 대비 1만1000원 밀려'(49차)
  /^[^\s,…·]+(?:\s[^\s,…·]+)?\s거래량\s*[\d,]+만?주…\s*[\d만,.]+원\s*형성$/, // '한화오션 거래량 587,295주…47,650원 형성'(62차 — 잡포스트 자동 기사)
  /^[\d만,.]+원\s*기록한\s[^,]+,\s*거래대금\s*[\d,.]+(?:백만|억)원$/, // '109,100원 기록한 안랩, 거래대금 43,839백만원'(62차)
  /^[^\s,…·]+(?:\s[^\s,…·]+)?\s[\d만,.]+원\s*(?:약|강)?보합권?(?:…|$)/, // 'LS ELECTRIC 12만400원 약보합…장중 낙폭 축소'·'대덕전자 14만6200원 보합권…'(62차 — 보합 기사는 ±2% 움직임의 이유일 수 없다)
  /주가,?\s*(?:\d{1,2}월\s*\d{1,2}일\s*)?(?:장중|장\s?초반|장\s?마감|오전|오후)?\s*[\d,.]+원\s*(?:내린|오른)\s*[\d,.]+원\s*(?:기록|마감|거래|형성)?$/, // '효성중공업 주가, 장중 114,000원 내린 1,682,000원 기록'(97차 보완)
  /^[^\s,…·]+(?:\s[^\s,…·]+)?,?\s장중\s*[\d만,.]+원\s*(?:선|대)(?:을|를|으로|로)?\s*(?:회복|돌파|붕괴|하회|진입|재진입|탈환|안착)$/, // 'HD현대일렉트릭 장중 40만원선 회복'(99차)
  /^[^\s,…·]+(?:\s[^\s,…·]+)?\s[\d만,.]+원선\s*(?:이탈|회복|돌파|붕괴)…\s*[\d.]+%\s*(?:내려|올라)\s*장중\s*(?:저가|고가)\s*마감권$/, // '삼성SDI 40만원선 이탈…7.12% 내려 장중 저가 마감권'(99차 — 잡포스트)
  /^[^\s,…·]+(?:\s[^\s,…·]+)?,?\s(?:고가|저가)\s*[\d만,.]+원\s*·\s*(?:고가|저가)\s*[\d만,.]+원\s*오가$/, // '효성중공업, 고가 1,908,000원·저가 1,790,000원 오가'(99차 — 잡포스트)
  /^(?![^,…]*[가-힣]에\s)(?:[^,…]+,\s*|[^\s,…·]+(?:\s[^\s,…·]+)?\s)장중\s*(?:고가|저가)\s*[\d만,.]+원(?:…[^…]*(?:주시|주목|관망))?$/, // '3분기 실적 낸 SK텔레콤, 장중 고가 7만6800원'·'LG전자 장중 저가 16만800원…냉각 사업 확장 주시'(99차 — 잡포스트 · 앞에 '…에 ' 원인이 붙거나 뒤가 지켜봄 말이 아니면 아님)
  /^[^:]{2,60}\sShares\s+(?:Rise|Rises|Rose|Fall|Falls|Fell|Rebound|Rebounds|Rebounded|Drop|Drops|Dropped|Gain|Gains|Gained|Climb|Climbs|Climbed|Slip|Slips|Slipped|Jump|Jumps|Jumped|Dip|Dips|Dipped|Edge\s(?:Up|Higher|Down|Lower))\s+[\d.]+%,?\s+(?:but\s+)?(?:(?:Remain|Stay|Hold|Trade)s?\s+)?(?:Below|Above|Near)\s+(?:Key|All\sKey|Every\sKey|Major)\s+(?:Moving\s+)?Averages?$/i, // 'TSMC Shares Rebound 3.91% but Remain Below Key Averages'·'Super Micro Computer Shares Rise 2.99% Below Key Moving Averages'(127차 — 이평선 위치만 붙인 자동 시세 기사)
];
// 제목 끝에 붙는 매체의 꼭지 이름(' : 기업주식정보'·' : 경제')은 떼고 판단한다
// '3.25퍼센트'는 '3.25%'로 보고 판단한다(140차 — 중앙이코노미뉴스 자동 시세 기사가 12/3부터 '…565,000원 3.25퍼센트 하락'처럼 써 시세 안내로 못 알아봤다:
// 12/4 레인보우로보틱스 -3.86%의 이유가 12/2 그 기사였다) · 소수점 숫자 뒤 '프로'도 '%'(165차 — 같은 매체가 12/3부터 '효성중공업 주가, 12월 3일 장중 2,211,000원 4.49프로 상승'처럼 쓴다 ·
// 소수점이 없는 '아이폰17프로'·'S25 프로'는 그대로)
const coreTitle = (t) => String(t ?? '').trim().replace(/\s:\s\S{1,10}$/, '').replace(/(\d)\s?퍼센트포인트/g, '$1%p').replace(/(\d)\s?퍼센트/g, '$1%').replace(/(\d\.\d+)\s?프로(?=$|[\s…·,])/g, '$1%');
// 종목 이름(앞 한 낱말 — 영문 이름은 두 낱말까지)을 빼면 시세 말만 남는 제목도 시세 안내(102차 — 잡포스트 자동 기사 꼴이 계속 바뀐다:
// '효성중공업, 171만원 찍고 6.51% 하락 마감'·'SK텔레콤 12.72% 급락…7만원선에서 공방'·'LS ELECTRIC 장중 공방…거래량 376,057주'). 숫자가 하나는 있어야 하고
// 시세 말 밖의 낱말(원인·업종·사업 — '수주'·'관세'·'보통주보다')이 하나라도 있거나 앞 낱말이 '…에'(기대감에)·한글 두 낱말이면 아님 — 10/20~11/20 제목 9,572건 중 13건(모두 자동 시세 기사) ·
// 이 규칙에 완전히 들어가는 49차 틀('…거래대금 1946억원…16만1400원으로 4.55% 하락'·'…12.69% 급락…31만3000원'·99차 '…12.99% 급락…장중 저가 76만8000원')과 '거래량 1342만주…2만7050원서 3.39% 약세' 틀은 뺐다
const PW_NUM = /^[+-]?\d[\d,.]*(?:[조억][\d,.]*)?(?:만|억|조)?[\d,.]*천?(?:원|%p?|만?주|거래일(?:째|간)?|일(?:째|간))?(?:선|대|권)?(?:에서|서|으로|로|에|까지|도)?[↑↓]?$/; // '1천'·'32만2천'(132차) · '7거래일째'(140차 — '파수AI, 3일 8520원 마감…7거래일째 상승') · '5거래일간'·'6거래일'·'3일간'(160차)
const PW_WORD = /^(?:주가[가는은]?|장중|종가|시가|고가|저가|고가권|저가권|고저|차|대비|거래량|거래대금|변동폭|공방|찍고|딛고|숨|고르기|흐름|상승|하락|급등|급락|강세|약세|보합|강보합|약보합|반등|올라|내려|오른|내린|상승한|하락한|급등한|급락한|마감|상승세|하락세|급등세|급락세|오름세|내림세|보합세|보합권|약보합세|강보합세|기록|기록하며|유지|거래|등락|지속|보이며|돌파|붕괴|이탈|전일|소폭|나타내며|형성|껑충|육박|조정|아래|고가에|저가에|원대서|원대로|원대에|원선서|원선에서|오르며|내리며|넘어서|도약|누적|오전엔|오후엔|애프터마켓서|애프터마켓선|프리마켓서|프리마켓선|시가총액|시총|최근|초반으로|초반부터|초반에|장초반|장초반부터|중반|후반|발동까지|원|원선|원대|원에|원에서|원서|VI|발동|무너져|회복|후퇴|상한가|하한가|아래로|위로|오전|오후|고가와|저가와|웃돌아|밑돌아|터치|가격제한폭까지|장|마쳐|마쳤다|상승해|하락해|급등해|급락해|상승하며|하락하며|급등하며|급락하며|반등하며|회복하며|마감하며|반락|종료|중|한때|전|거래일|선|깨져|깨졌다|애프터마켓|프리마켓|시간외|정규장|넘어|차이|저점|고점|저점서|고점서|종가보다|출발|뒤|후|속|최고가|최저가|최고가와|최저가와|같아|이어가|초반|밑돌다|웃돌다|신고가|신저가|경신|주간|이틀째|사흘째|나흘째|닷새째|엿새째|상승률|하락률|등락률|낮아|높아|변동성|확대|전환|전일보다|전날보다|거래일보다|연속|안착)$/;
// 132차 — '상승해·상승하며·마감하며·거래 종료·거래 중·장중 한때·전 거래일·…원 선·애프터마켓·장 초반·신고가 경신' 같은 시세 말과 '1천'(94만 1천 원)·시각('11시'·'57분')도
// ('삼성전기, 94만 1천 원 마감…전 거래일 대비 2.84% 상승' — 12/1 +2.84%의 '왜 움직였나'에 떴다 · '심텍, 4.3% 상승해 11만1500원 마감'·'[종목 브리핑] 한화오션 3.92% 상승해 4만6400원 마감' — 11/30 급등락 기록의 이유가 됐다)
// 131차 — 날짜('11월'·'30일'·'12월1일')도 시세 말과 함께면 시세 안내('한화솔루션 11월 30일 2만1700원 마감' — 12/1 +3.46%의 이유로 떴다 · '한국화장품제조 30일 1만4000원에 장 마쳐')
// 160차 — '5거래일간·6거래일·3일간·주간(한 주간)·닷새째·상승률·…종가보다 9.2% 낮아·변동성·확대·전환·연속·안착'과 시각 '2시23분'·'12월 1주차'도 시세 말
// (비건뉴스 자동 기사 'SK텔레콤, 4일 7만200원 마감…5거래일간 7.67% 올라'·'두산에너빌리티 4일 9.51% 하락, 주간 12.76% 상승'이 12/7 카드에 기사로, 중앙이코노미뉴스
// 'SK텔레콤 주가 12월 1주차 70,600원대 마감 변동성 확대'가 호재로 떴다 · 10/20~12/7 제목 17,911건 중 새로 시세가 되는 것 17건, 모두 자동 시세 기사 ·
// '현대건설 주가 주간 상승분 반납 후 급락 마감'처럼 숫자가 없거나 '…호실적·대규모 자사주 취득에도 변동성 확대'처럼 다른 말이 섞이면 아님)
const PW_DATE = /^(?:(?:\d{1,2}월)?\d{1,2}(?:월|일)|\d{1,2}시(?:\d{1,2}분)?|\d{1,2}분|\d주차)$/;
// 105차 — 앞 '[특징주]' 꼬리표와 '뚜렷한 공시 없이'(103차)는 떼고 보고, 기록·유지·거래·등락·돌파·붕괴·오름세·보합권·'원선' 같은 시세 말도 받는다
// ('[특징주] 현대차, 27만 2000원 기록하며 하락세'(11/25 이유로 뜸)·'[특징주] 삼성SDI, 장중 약세 지속 46만원선 유지'·'삼성전자 8% 급락 20만 원 붕괴' — 10/20~11/25 제목 10,964건 중 27건,
// 모두 자동 시세 기사) · 이 규칙에 완전히 들어가는 49차 '[특징주] 두산에너빌리티, 장중 2%대 약세 기록' 틀은 뺐다
// 107차 — '[속보]' 꼬리표도 떼고 VI·발동·무너져·'…원선도'도 시세 말('[속보] 삼성전기 VI 발동, 주가 10% 급락…80만원선도 무너져' — 11/25 삼성전기 -11%의 이유로 떠
// 앞서 뜨던 원인 기사 '…美 반도체주 급락 여파에 8%대 급락'을 밀어냈다) · '…VI 발동에 4만7000원선 돌파'처럼 다른 말이 섞이면 아님
// 115차 — '하락한·내린'처럼 꾸미는 꼴도 시세 말('삼성전기, 12% 하락한 75만 5,000원에 마감' — 11/25 삼성전기 -12%의 '왜 움직였나'에 떴다 · 10/20~11/25 제목 13,112건 중
// 이 꼴 2건, 모두 자동 시세 기사) · '외국인 순매수에 7.29% 오른 …'·'… 마감 실적 예고 속 하락'처럼 다른 말이 섞이면 아님
// 119차 — 회복·후퇴·상한가·하한가·아래로·위로·오전·오후·고가와·저가와·웃돌아·밑돌아·터치·가격제한폭까지도 시세 말('[특징주] OCI홀딩스, 17만9700원 찍고 16만원대로 후퇴'
// (11/27 +6.83% 카드)·'뷰티스킨 2520원 상한가…거래량 618만주'·'안랩, 장중 10만4300원 찍고 11만7000원 회복' — 10/20~11/27 제목에서 새로 시세가 되는 것 11건, 모두 자동 시세 기사 ·
// '한미반도체 15만원선 웃돌아…3분기 영업익 34% 증가'처럼 다른 말이 섞이면 아님)
// 164차 — '…전일보다·전날보다·전 거래일보다'와 '43억8000만원'(억 뒤 만원)·매매 글의 '대금'도(비건뉴스 자동 기사 '샌즈랩 8110원 마감…전일보다 12.48% 상승'·'로보티즈 기관
// 1만6503주 순매도…대금 43억8000만원' — 12/8 카드 뉴스 · 10/20~12/8 제목 18,166건 중 2건, docs/app.js와 같음)
// 165차 — '초반으로·장초반부터·발동까지·나타내며·껑충·육박·조정·누적·넘어서·오르며·…원대서·시가총액·최근' 같은 시세 말과 '...'(마침표 여럿)도 받고, '[특징주]·[속보]' 꼬리표가
// 붙은 제목은 숫자가 없어도 이름 뒤가 시세 말뿐이면 시세 안내('[특징주] 안랩, 18만 원대 초반으로 하락세 지속'·'[속보] 휴림로봇 주가 장초반부터 급등세…VI 발동까지' — 12/8
// 급등락 기록 이유·카드 '왜 움직였나'에 그날 [특징주]라 맨 앞 이유로 떴다 · 10/20~12/8 제목 18,166건 중 새로 시세가 되는 것 37건, 모두 자동 시세 기사 ·
// '삼성전자 107조 실적에도 주가 4.13% 급락'·'…방산주 숨 고르기'·'…VI 발동에 4만7000원선 돌파'처럼 다른 말이 섞이거나 꼬리표 없이 숫자도 없으면 아님, docs/app.js와 같음)
const PW_TAG_RE = /^\[(?:(?:ET|美|미국\s?)?특징주|속보|종목\s?브리핑|급등주|급락주)\]\s*/;
const priceWordsOnly = (t, flow = false) => {
  const c = coreTitle(t), tag = PW_TAG_RE.test(c), w = c.replace(PW_TAG_RE, '').replace(/\.{2,}/g, ' ').replace(/(?:뚜렷한|특별한|별다른)\s*(?:공시|재료|이유|호재|악재|소식)\s*없이/g, ' ').replace(/(^|\s)한\s(?=주간)/g, '$1').replace(flow ? /[…·/]|,(?!\d)/g : /[…·]|,(?!\d)/g, ' ').split(/\s+/).filter(Boolean);
  return [1, 2].some((n) => w.length >= n + 2 && !/[가-힣]에도?$/.test(w[0]) && (n === 1 || w.slice(0, 2).every((x) => /^[A-Za-z][A-Za-z0-9&.-]*$/.test(x)))
    && (tag || w.slice(n).some((x) => /\d/.test(x) && !PW_DATE.test(x))) && w.slice(n).every((x) => PW_NUM.test(x) || PW_WORD.test(x) || PW_DATE.test(x) || (flow && (FLOW_MUST.test(x) || FLOW_WORD.test(x))))
    && (!flow || w.slice(n).some((x) => FLOW_MUST.test(x))));
};
// 외국인·기관·개인 매매만 전하는 자동 기사 — 이름을 빼면 시세 말과 매매 말(순매수·순매도·매수 우위·매도 상위·코스닥 3위)뿐인 제목은 약한 제목(160차 —
// 비건뉴스 '레인보우로보틱스, 외국인 순매수 439억원 코스닥 3위'·'삼성E&A, 5거래일간 외국인 순매수·기관 순매도'·'심텍 외국인·기관 순매수 230억원 웃돌아…4거래일 상승'
// (12/2 심텍 +3.43% 급등락 기록의 이유였다) — 45차 '[장중수급포착]'과 같은 등급, 10/20~12/7 제목 17,911건 중 17건). 매매 말이 하나는 있어야 하고('…코스피 5300선 회복'은 아님)
// '외국인 순매수에 7.29% 오른 …'처럼 '…에' 원인 꼴이거나 '…심텍보다 38억원 앞서'처럼 다른 말이 섞이면 아님
const FLOW_MUST = /^(?:외국인|외인|기관|개인)[은이도]?$|^순?매(?:수|도)세?$/;
const FLOW_WORD = /^(?:우위|상위|코스피|코스닥|대금|\d{1,2}위)$/;
const flowWordsOnly = (t) => priceWordsOnly(t, true);
export const priceOnly = (title) => { const t = coreTitle(title); return PRICE_ONLY.some((re) => re.test(t)) || priceWordsOnly(t); };
// 이유로 쓸 뉴스 고르기(급등락 기록) — docs/app.js의 pickReasonNews와 같게 유지(자체 테스트가 비교).
// 시세 안내·상품 상장 공지('…ELW 224종 상장')·방향이 반대인 기사('15% 급등' 기사인데 오늘은 하락 — 이유일 수 없음)는 빼고
// ① 그날 나온 같은 방향의 [특징주] → ② 같은 방향 기사(미국은 티커 뒤에 움직임 + 원인이 오는 제목 먼저) → ③ 방향을 알 수 없는 기사 → ④ 여러 종목 나열·'[오늘의 …]' 모음·리포트 요약·주가 전망 글·칼럼 꼭지 순.
// 같은 등급 안에서는 최신순. 방향은 제목의 오름·내림 말, 없으면 호재·악재 태그(내린 날의 '수주 1조 돌파' 같은 호재 기사는 이유 아님).
export const LISTING_RE = /(ELW|ETN|ETF|리츠|스팩)[^…]{0,30}상장|신규\s*상장/;
// 공시 모음 기사(163차) — '[개장 전 주요 공시]롯데렌탈·코오롱티슈진·배럴·LIG D&A 등'·'[주요공시] 삼성전자, SK하이닉스, … 외'·"[공시] CJ ENM·휴림로봇 '공매도 금지', … 등...52건"은
// 여러 회사의 공시를 늘어놓은 것이라 이유가 아니다 — 그 종목 공시는 봇이 DART에서 직접 본다(방향이 반대인 공시는 이유 아님, 30차). 12/8 LIG D&A -6.21%의 '왜 움직였나'·급등락 기록
// 이유가 '[개장 전 주요 공시]…LIG D&A 등'이었다(그날 공시는 공급계약 — 내린 날이라 이유 아님) · 회사 하나의 '[공시] 삼성E&A, … 기흥 골조공사 계약'·'[공시 Pick] 삼성E&A, 3분기 호실적·자사주 소각 결정에 주가 15% 급등'(끝의 '급등')은 그대로(docs/app.js와 같음)
export const DISC_ROUNDUP_RE = /^\[[^\]]*공시[^\]]*\](?=(?:[^·ㆍ・,]*[·ㆍ・,]){2}).*\s(?:등|외)(?:\s?\.{2,3}\s?\d+건)?\s*$/;
// 'DD일, 외국인 코스닥에서 …(-5.80%) 등 순매수'처럼 날짜로 시작하는 기사(163차)는 그 날짜가 거래일일 때만 이유 — 10/21 00:20에 '08일, 외국인 코스닥에서 로보티즈(-5.80%)…'가 나왔다
const otherDayLead = (t, day) => { const m = /^(\d{1,2})일,/.exec(String(t ?? '')); return !!m && +m[1] !== +String(day).slice(6, 8); };
// 기부·봉사 같은 사회공헌 기사('…김장 김치 2500박스 이웃에 전달') — 주가 움직임의 원인이 아니라 이유에서 뺀다(31차, 봇·화면 같게)
// 채용(공채)·사내 행사 기사도 같은 규칙(39차 — '안랩, 하반기 공채…', 'HD현대중공업, 난타 공연 관람…근로자 화합 목적', 'K리그-HD현대일렉트릭, 축구 교실')
// 미국 13F 보유 변동 공시('… $AMZN Shares Sold by … LLC')도 이유 아님(48차 — 봇은 받을 때도 뺀다)
// 인버스 상품 기사('SOL SK하이닉스 인버스2X 지난주 수익률 1위')·관람 행사('근로자 난타 관람')·수상 홍보('… 대표 글로벌품질경영인대상 수상')도 이유 아님(52차)
// 동반성장지수 평가('…동반위 동반성장지수평가 최우수 명예기업 선정')·추모 시설 건립('…에티오피아에 6·25 추모의 벽 건립')·'수상'이 없는 시상 기사('한화솔루션, 물류개선경진 대상'·'삼성E&A, 중동 MEED 프로젝트상 쾌거'·'…챌린지 우수상')도 이유 아님(62차)
// 스포츠 기사(SPORTS_RE)·'우승'·[사진]·[포토] 사진 기사도 이유 아님(103차 — '삼성 우승 기념? …주가 급락에 개미들 풍자'·'[사진]현대건설 조던, '대각선 공격'')
// 고객 행사·경품·포인트·할인과 ESG 평가 기사도 이유 아님(159차 — 12/7 SK텔레콤 +4.70%의 AI 진단이 '여행 일정 등록 고객 대상 포인트 제공 이벤트로 상승'이었다:
// 그날 09:15~10:46 SK텔레콤 뉴스가 'T 로밍' 행사 보도자료('…N페이 최대 1만 포인트'·'여행 일정만 등록해도 경품…')뿐이라 AI가 원인으로 씀 · 같은 날 HD건설기계 +2.80%의
// 급등락 기록 이유가 'CDP 기후변화 대응 평가 2년 연속 최고 등급'). '특가법'·'세제 혜택'·'코스피 300포인트'·'투자 포인트'·'빅이벤트'는 그대로 · AI에도 넘기지 않음(56차와 같음)
// ESG 평가는 꼴을 더 본다 — 'ESG 우수기업·ESG 종합 A·ESG 성과 인정·한국ESG기준원'·'녹색경영 대상(우수기업)'·'지속가능경영 소통대상'·맨 앞 '[ESG]·[ESG 경영]' 꼭지
// (167차 — 12/8 대덕전자 +2.44%의 급등락 기록 이유가 '[종목 브리핑] 대덕전자, ESG 우수기업 100 첫 진입'이었다 · 10/20~12/8 제목 18,166건 중 이유 후보였던 10건이 빠짐, 모두 평가·시상·사회공헌 보도자료)
export const PROMO_RE = /경품|사은(?:품|\s?행사)|프로모션(?!\s?비용)|특가(?!법)|(?:N|네이버)\s?페이\s?(?:최대\s?)?(?:[\d,.]+만?\s?)?포인트|포인트\s?(?:증정|지급|적립|제공|경품|쏟아|준다|드린다)|(?:고객|가입자|회원|여행객|이용자|구매|체험|감사|연말|연시|로밍|할인|기념|사은|출석|추첨|이색|오픈|친구\s?초대)\s?이벤트|(?:고객|가입자|회원|이용자|로밍|여행객)\s?혜택|혜택\s?(?:쏟아|풍성)|할인\s?(?:쿠폰|행사|이벤트|혜택|프로모션)|마케팅\s?(?:실시|진행)|\bCDP\b|ESG\s?(?:평가|등급|최?우수|종합|성과\s?인정|기준원)|(?:녹색|지속가능)\s?경영\s?(?:소통\s?)?(?:우수|대상)|^\[ESG[^\]]{0,4}\]/;
// '수상'은 시상만 — '무인수상함·무인수상정'(배)·'수상태양광'은 빼지 않는다(159차 — 11/15 HD현대중공업 '…600t급 무인수상함 진수…'·11/25 LIG D&A '무인수상정에 유도로켓 탑재… 명중'이 빠졌다)
// 표창·훈장·'수출의 탑'·상생경영(상생기업) 홍보도 시상·사회공헌과 같다(167차 — 12/4 효성중공업 -9.86%의 급등락 기록 이유가 '효성티앤씨, 10억달러 수출의 탑…효성중공업 김정현 전무
// 석탑산업훈장'이었다 · 같은 기간 이유 후보였던 22건이 빠짐 · '상생 모범 … 원청교섭 난항'·'상생형 로봇 데이터팩토리'·'지역상생 간담회'는 그대로)
// '기부'는 기부만 — '삼성전기부터'·'4분기부터'(…기 + 부터)·'경기부양'·'경기부진'·'전기부품'·'기부채납'은 아니다(200차 — '“어닝쇼크 한화에어로, 실적 바닥 지나 4분기부터 반등할 것”'·
// '삼성전기부터 소재·장비주까지…MLCC 테마 매수세 확산'이 원인 아닌 기사로 '왜 움직였나'·AI 입력에서 빠졌다 · 10/20~12/10 제목 18,650건 중 '기부' 든 7건의 3건 · docs/app.js와 같음)
const CSR_RE = new RegExp(/인버스|관람|수상(?![한함정]|\s?태양광)|김장|동반성장|추모|우수상|프로젝트상|경진|표창|훈장|수출의\s?탑|상생\s?(?:경영|기업)|기부(?![터양진품]|채납)|후원|봉사|성금|장학금|헌혈|연탄|사회공헌|이웃\s*사랑|나눔\s*(?:행사|활동|캠페인)|공채|(?:신입|경력|하반기|상반기)\s?(?:사원\s?)?채용|채용\s?(?:공고|설명회|박람회)|인턴\s?(?:모집|채용)|화합\s?(?:행사|목적)|축구\s?교실|공연\s?관람|직업\s?훈련|산학\s?협력|인재\s?양성|브랜드\s?평판|^(?=.*\$[A-Z]{1,5}\b).*\b(?:Stock|Shares?|Stake|Position|Holdings?)\b/.source + String.raw`|우승|\[(?:사진|포토)\]|` + SPORTS_RE.source + '|' + PROMO_RE.source);
// 홍보성 소식 — 출시·공동 개발·업무협약·MOU·맞손·제휴·개발 착수·인증 획득·특허·론칭·기술 이전(145차). 방향 말이 없는 이런 소식은 내린 날의 이유가 아니다
// (11/30 LG생활건강 -5.94%의 이유가 '…‘플라셀 나이트 콜라겐’ 출시…', 12/4 로보티즈 -4.64%가 '무빈·로보티즈, 휴머노이드 학습 데이터 공동 구축'이었다 —
// 10/20~12/4 제목 15,686건 중 방향 말 없는 홍보성 132건, 모두 출시·협약·인증 소식). '…출시 중단·공동 개발 무산'처럼 무산·지연·논란 말이 붙으면 그대로 · 오른 날은 그대로
// 연구 성과 홍보도 같다(168차) — '…규명'·'기전 확인'·'가능성 제시·열었다·확인'·'연구 성과'·'세계 최초'·'시각화'·'국제학술지 게재'와 맨 앞 '회사·OO대,'(대학과 함께 낸 보도
// 자료)·'OO대와 연구…' (12/8 LG생활건강 -2.01%의 카드 '왜 움직였나' 이유가 'LG생활건강, 유산균 엑소좀의 피부 세포 회복 기전 확인…역노화 가능성 제시'였다: 그날
// LG생활건강 뉴스 8건이 모두 한양대 공동 연구 보도자료 · 10/20~12/8 제목 18,166건과 그날 뉴스 중 17건, 모두 연구·'세계 최초' 홍보). '진상·원인·사인·책임 규명'(조사)·
// '반등 가능성'(전망)·'회복 확인'('…수익성 회복 확인 필요' 같은 분석 글에도 씀)과 '최대·확대·기대·현대·해병대…'처럼 대학이 아닌 '…대'는 그대로, docs/app.js와 같음
const PR_RE = /출시|공동\s?(?:구축|개발|연구|마케팅|진출|사업)|업무\s?협약|협약\s?(?:체결|맺)|MOU|양해각서|맞손|손잡|손\s잡|파트너십|제휴|개발\s?(?:착수|완료|성공)|인증\s?(?:획득|취득)|특허\s?(?:취득|등록|획득)|론칭|런칭|기술\s?이전|(?<!(?:진상|원인|사인|책임)\s?)규명|기전\s?(?:을\s?)?(?:확인|밝혀)|가능성\s?(?:을\s?)?(?:제시|열었|확인)|연구\s?성과|세계\s?최초|시각화|국제\s?학술지|학술지\s?(?:에\s?)?게재|^[^\s,]+[·ㆍ][가-힣]{1,6}(?<![최확기반시세부군연상현병])대(?:학교)?(?:\s?(?:연구팀|교수팀|산학협력단))?,|[가-힣]{2,6}(?<![최확기반시세부군연상현병])대(?:학교)?(?:와|과)\s?(?:공동\s?)?연구/;
const PR_STOP_RE = /중단|종료|해지|해제|지연|연기|철회|무산|결렬|불발|취소|실패|좌초|백지화|논란|소송|의혹|우려|리스크|경고|부진|적자|손실/;
const prNews = (t) => PR_RE.test(t) && !PR_STOP_RE.test(t);
// 노사 갈등·노동 인권 기사(171차) — 이주노동자·외국인 노동자·하청 노조·농성·단식 투쟁·표적 해고·부당 해고·해고 논란·노동권·인권 단체·노조 반발·임단협·임금 협상·단체 교섭·
// 원청 교섭·기본급·노사 갈등(대치·협상)과, 노사·노조 말이 함께인 잠정 합의·찬반 투표는 그날 주가 움직임의 원인이 아니다(12/8 HD현대중공업 +2.98%의 급등락 기록·'왜 움직였나'
// 이유가 그날 13:54 'HD현대중공업 이주노동자 ‘표적해고’ 의혹…노동권 분쟁 확산'이었다 — 같은 날 블룸버그 '내년 주목할 50대 기업' 기사가 있었다 · 11/20 한화오션 -6.44%는
// '한화오션 지붕서 미끄러진 하청노조 지회장, 농성 내려와'('미끄러진'을 내림 말로 읽음)). 파업·쟁의·생산 차질·가동 중단·라인 중단처럼 생산에 닿는 말이나 투자·수주·실적·준공·
// 목표가·리포트·인수·합병·자사주가 함께면 그대로('…임금협상 주식 지급 위해 자사주 … 처분'·'한화오션 거제에 설비 투자 8619억…노사 갈등 풀고 …'·'…공동파업 예고') ·
// 노사 말 없는 '관세 협상 잠정 합의'·'주총 찬반 투표'는 아님 · AI 입력엔 그대로(노사 위험을 함께 따지는 것은 AI 몫) · 10/20~12/8 제목 18,166건 중 이유 후보였던 70건이 빠짐,
// 모두 노사 교섭·농성·해고 논란 소식 · 지난 기록 다시 보기(33차)도 이 함수라 그런 뉴스 이유는 비운다 · docs/app.js와 같음
export const LABOR_RE = /이주\s?노동자|외국인\s?노동자|하청\s?(?:노조|노동자|지회)|농성|단식\s?투쟁|표적\s?해고|부당\s?해고|해고\s?(?:논란|중단|철회|통보)|노동권|인권\s?단체|노조\s?(?:반발|대의원|지회장)|임단협|임금\s?협상|단체\s?교섭|원청\s?교섭|기본급|노사\s?(?:갈등|대치|협상|협의|교섭)|^(?=.*(?:노사|노조|임단협)).*(?:잠정\s?합의|찬반\s?투표)/;
const LABOR_KEEP_RE = /파업|쟁의|생산\s?(?:차질|중단)|가동\s?(?:중단|멈)|조업\s?중단|작업\s?중지|라인\s?(?:중단|멈)|특근\s?거부|투자|수주|실적|준공|목표\s?주?가|리포트|인수|합병|자사주|자기주식/;
export const laborNews = (t) => LABOR_RE.test(t) && !LABOR_KEEP_RE.test(t);
// 거래소 시장경보 안내(173차) — 투자주의·경고·위험 종목 지정(예고)·소수계좌 거래 집중·단기과열 지정·매매거래정지 예고는 주가가 크게 움직인 뒤 나오는 안내라
// 오른 날의 원인이 아니다(12/8 안랩 +3.22%의 급등락 기록·'왜 움직였나' 이유가 '안랩, 투자경고종목 주가 추가 상승시 매매거래정지 예고'였다 — '추가 상승 시'의
// '상승'을 오름 말로 읽었다). 오르내림 말이 없으면 오른 날 이유 아님 · 내린 날엔 매매가 막히는 투자경고·투자위험 종목 지정과 단기과열 지정(30분 단일가)만
// 그대로(신용 매수가 막힘 — 12/8 파수AI -4.14% '[종목 브리핑] 파수AI, 8일부터 투자경고종목 지정') · 투자주의·소수계좌(매매 제한이 없는 안내)와 '…지정 예고'·
// '…매매거래정지 예고'(더 오르면 거래를 멈춘다는 안내)는 내린 날에도 아님 · '…지정 해제'는 아님 · AI 입력엔 그대로
export const MKT_ALERT_RE = /투자\s?(?:주의|경고|위험)\s?(?:종목|지정|공시)|소수\s?계좌|단기\s?과열\s?(?:종목|지정)|거래\s?정지\s?예고/;
const ALERT_LIFT_RE = /해제/;
const ALERT_HARD_RE = /투자\s?(?:경고|위험)|단기\s?과열/;
export const mktAlert = (t) => MKT_ALERT_RE.test(t) && !ALERT_LIFT_RE.test(t);
export const alertDownOk = (t) => ALERT_HARD_RE.test(t) && !/예고/.test(t); // 내린 날 그대로 두는 안내(매매가 막히는 지정 — mktAlert일 때만 봄)
// 공매도 과열종목 지정·공매도 금지도 주가가 내린 뒤 나오는 안내라 내린 날의 원인이 아니다(173차 — 시장경보의 거울: '안랩, 공매도 과열종목 지정기간 10월 30일 하루
// 연장'·'HD현대일렉트릭·카카오페이 등 10종목 오늘 공매도 금지'가 '공매도' 속 '매도'를 악재로 세어 내린 날 같은 방향 이유가 됐다 · 10/20~12/8 제목 18,166건 중 5건,
// 공시 모음 2건은 원래 뺌) · 오르내림 말이 있으면 그대로 · '…해제·종료·재개'는 아님 · 오른 날은 이 규칙으로 빼지 않는다(어조가 악재라 대개 반대 방향으로 빠짐)
const SHORT_ALERT_RE = /공매도\s?(?:과열|금지)/;
export const shortAlert = (t) => SHORT_ALERT_RE.test(t) && !/해제|종료|재개/.test(t);
// 177차 — '반등 전환점·확률·탄력·모멘텀·분수령·시험대·요원·예고·선결조건·실마리·트리거·기로·서막·지속성·공식'·'반등론'·'반등 온다·…할 것·…한다는데·언제·가를·막는·
// 승부수'와 '…까' 물음('반등 이끌까·이어갈까·굳힐까·열릴까·가능할까' — '반등까지'는 아님)도 전망 말(10/20~12/8 제목 18,166건 중 '고점 대비 40% 폭락 후 반등 확률 97%'·
// 'KB증권 "기술주 공매도 정점…삼전·닉스 반등 탄력 커질 것"'처럼 오름으로 세던 것 — 제목×종목 41쌍의 방향이 바뀜) · '반등 시동·성공·마감'과 '반등 배경은'(이미 오른
// 것)은 그대로 · '반등 주도'는 일어난 일('외국인이 반등 주도')에도 쓰여 그대로 · docs/app.js와 같음
// '반등 열쇠·조건·가능성·기대·여부·시도·신호·불씨…'의 반등은 오른 게 아니라 전망 말이라 오름 말로 세지 않는다(135차 — 12/2 LG생활건강 +2.49%의 이유가
// '…화장품 부진으로 녹아내렸다…LG생활건강, 반등 열쇠는 ‘북미·수익성’ 검증'이었다 · 10/20~12/1 제목 14,461건 중 83건, 모두 전망·분석 글)
const UP_RE = /상승|(?<!(?:원화|달러|엔화|유로)\s?)강세|급등|반등(?!['’"”]?\s?(?:의\s)?(?:열쇠|조건|해법|관건|과제|가능성|기대|모색|시도|신호|여부|변수|카드|발판|계기|돌파구|전략|시점|불씨|채비|위해|하려면|위한|할까|하나|올까|될까|나설까|전망|여지|여력|시나리오|전환점|확률|탄력|모멘텀|분수령|시험대|요원|예고|선결\s?조건|실마리|트리거|기로|서막|지속성|공식|론|온다|할\s?것|한다는|언제|가를|막는|승부수|[가-힣]{0,3}까(?![가-힣])))|↑|오름|올라|올랐|오른(?!쪽|손|팔)|치솟|솟구|폭등|껑충|뛰었|훨훨|불기둥|랠리|들썩|상한가|신고가/;
// '…2.80% 조정'·'조정세'·'조정 국면'도 내림 말('목표가 상향 조정'처럼 방향이 붙은 조정은 아님)
// '밀렸다'도 내림 말(170차 — 12/8 HD현대중공업 +3.08%의 급등락 기록 이유가 12/7 'HD현대중공업 수주는 넘치는데…주가는 27만원대로 밀렸다'였다: '밀려·밀린'만 있어
// 방향을 몰라 '수주'로 호재가 되어 그날 블룸버그 '내년 주목할 50대 기업' 기사(중립)보다 앞섰다 · 10/20~12/8 제목 18,166건 중 방향이 바뀌는 것 2건, 둘 다 주가가 내린
// 제목). '…ETF에 안 밀렸다'처럼 앞에 '안'이 붙으면 아님, docs/app.js와 같음 · 가격과 함께인 '…원대로 밀렸다'는 지난 시세 말이기도 하다(아래 PAST_MOVE_RE — 내린 날
// 지난 기사가 이유가 되지 않게)
const DOWN_RE = /하락|(?<!(?:원화|달러|엔화|유로)\s?)약세|급락|↓|내림|내려|내린|내렸|떨어|폭락|하한가|신저가|주춤|추락|증발|반토막|휘청|무너|붕괴|곤두박질|주저앉|미끄러|뒷걸음|고꾸라|털썩|빠졌|밀려(?!들)|밀린|(?<!안\s?)밀렸|[\d.]+%\s*조정|조정\s*(?:국면|장세|세|받)/;
// 'ㆍ'·'・'도 가운뎃점으로 세고, 꼭지 뒤에 이름만 늘어놓은 모음('[유통가 오늘] 코웨이ㆍ이랜드이츠ㆍLG생활건강')도 나열(127차 — 11/30 LG생활건강 -5.94%의 이유가 이 제목이었다)
const roundupTitle = (t) => ((t.match(/[,，]/g) || []).length >= 3 && /등\s*$/.test(t)) || /^\[오늘의\s?[^\]]*\]/.test(t) || (t.replace(/[·ㆍ・]{2,}/g, '…').match(/[·ㆍ・]/g) || []).length >= 3 || /^\[[^\]]+\]\s*[^\s·ㆍ・,]+(?:\s?[·ㆍ・,]\s?[^\s·ㆍ・,]+){2,}\s*$/.test(t); // 'A·B·C·D 강세'도 나열(41차)
// 155차 — 방향을 뒤집는 말: '상승폭(분) 반납'·'상승세(랠리·연승) … 제동·꺾여·멈춰·주춤·마침표'·'반등 실패'는 내림, '하락폭(분)·낙폭 만회·회복'·'하락세(연패) … 멈춰·진정·탈출'은
// 오름 — 그 말 속 '상승·하락'은 세지 않는다. 12/7 09:40 코스피 지수 급변 알림에서 원인 기사 '코스피, 장중 상승폭 반납…美 FOMC·CPI 앞두고 경계감 여전'이 오름 말로
// 읽혀 '반대 방향'으로 빠졌다(화면 '분석 뒤 새 기사'에선 '[마켓 프리뷰] 코스피 상승세 7거래일 만에 제동…'이 내린 날 반대 방향으로 빠짐) · 10/20~12/4 종목 제목
// 15,686건 중 14건·지수 제목 305건 중 4건의 방향이 바뀐다(대개 '…상승분 반납'이 오름이나 방향 없음으로 읽히던 것) · '상승분 일부 반납'·'상승폭 축소'·
// '하락폭 확대'·'연속 상승 마감'은 그대로
export const FLIP_DOWN_RE = /(?:상승|급등|오름)(?:분|폭)\s?(?:을\s?|도\s?)?(?:모두\s?|다\s?)?반납|(?:상승세|오름세|상승\s?랠리|랠리|상승\s?행진|연승)\s?(?:[가에를는]\s?)?(?:[^\s…·,]+\s){0,2}['‘’"“”]?(?:제동|멈춰|멈췄|멈춤|멈춘|꺾여|꺾였|꺾인|꺾이|주춤|마침표|끝나|끝났|끊겨|끊겼|끊긴)|반등\s?(?:에\s?)?(?:실패|무산)/g;
export const FLIP_UP_RE = /(?:하락|급락|낙)(?:분|폭)\s?(?:을\s?|도\s?)?(?:모두\s?|다\s?)?(?:만회|회복)|(?:하락세|내림세|하락\s?행진|연패)\s?(?:[가에를는]\s?)?(?:[^\s…·,]+\s){0,2}['‘’"“”]?(?:제동|멈춰|멈췄|멈춤|멈춘|꺾여|꺾였|꺾인|꺾이|마침표|끝나|끝났|끊겨|끊겼|끊긴|진정|탈출)/g;
// 조건 말(173차) — '상승 시·하락할 경우·급등하면·폭등한다면·떨어지면·올라갈 경우'의 오르내림은 일어난 일이 아니라 가정이라 세지 않는다(12/8 안랩 '…투자경고종목
// 주가 추가 상승시 매매거래정지 예고'가 오름 기사로 읽혀 오른 날 이유가 됐다) · '상승시킨'·'상승 시작'·'하락 시대'·'상승하면서'·'떨어지면서'는 그대로 ·
// '“54% 올라야 본전”'·'주가 떨어져야 이득?'(아직 일어나지 않음)·'상승 제한적'(오르기 어렵다는 전망 — 'IBK證 “삼성전자, 부족한 주주환원으로 주가 상승 제한적일
// 것…목표가 하향"')도 같음(10/20~12/8 제목 18,166건 중 10건) · 조건 말은 제목 전체에서 찾아 같은 길이의 빈칸으로 지운 뒤 이름 뒤 10자를 본다(condOff — 10자 창
// 끝에서 '급락하면|서'·'반등 시|작'처럼 끊겨도 조건 말로 잘못 지우지 않게) · 오르내림 말이 조건 말뿐인 제목은 전망 글(아래 outlookNews — 맨 뒤, 내린 날 방향을
// 모르면 이유 아님)
export const COND_MOVE_RE = /(?:상승|하락|급등|급락|반등|폭등|폭락)\s?(?:시(?:에는|엔|에)?(?![가-힣])|할\s?(?:경우|시(?![가-힣]))|하면(?![가-힣])|한다면(?![가-힣]))|(?:떨어지|올라가|내려가)면(?![가-힣])|(?:떨어질|올라갈|내려갈)\s?경우|(?:올라가|내려가|올라|내려|떨어져|밀려|(?:상승|하락|반등|급등|급락|폭등|폭락)해)야|(?:상승|하락)\s?(?:이\s?|은\s?|도\s?)?제한/g;
const dirRaw = (s) => { const r = s.replace(FLIP_DOWN_RE, ' ').replace(FLIP_UP_RE, ' '); return (s.search(FLIP_UP_RE) >= 0 || UP_RE.test(r) ? 1 : 0) - (s.search(FLIP_DOWN_RE) >= 0 || DOWN_RE.test(r) ? 1 : 0); }; // 1 오름 말만 · -1 내림 말만 · 0 둘 다·없음(뒤집는 말 먼저 — 155차)
// 시장 국면 말(178차) — '하락장·급락장·폭락장·약세장·상승장·강세장·급등장·폭등장'과 '…장세'는 그 종목이 오르내렸다는 말이 아니라 시장 형편이라 오르내림 말로
// 세지 않는다(조건 말과 함께 같은 길이의 빈칸으로 — 호재·악재 낱말로도 안 셈, tagSentiment). 12/9 삼성E&A -4.22%의 급등락 기록 이유가 12/8 '삼성E&A: 수주도 크게
// 늘었고 이익 체력으로 하락장을 버텨내는 중'(내림으로 읽힘)이었고, '급락장 뚫고 … 에이피알 나홀로 웃었다'·'해킹에 공장 15곳 멈췄다더니…LG엔솔 하락장서 '반전''은
// 내림·악재, '[특징주]하락장 속 로봇주 강세…휴림로봇 27%·빅웨이브로보틱스 13% '상승''은 방향 모름이었다(10/20~12/8 제목 18,166건 중 31건 — 태그 바뀜 20건·종목 방향 28쌍) · 띄어 쓴 '…주가 급락 장
// 마감'과 '하락장 마감'(그날 장을 마친 말)·'약세장 진입·돌입'(그날 들어선 것)·'하락장기화'는 그대로, '조정 장세'는 예전대로 내림 말 · docs/app.js와 같음
const MKT_PHASE_RE = /(?:하락|상승|약세|강세|급락|급등|폭락|폭등)(?:장(?!\s?(?:마감|진입|돌입)|기화)|\s?장세)/g;
const condOff = (t) => String(t).replace(COND_MOVE_RE, (m) => ' '.repeat(m.length)).replace(MKT_PHASE_RE, (m) => ' '.repeat(m.length)); // 조건 말(173차)·시장 국면 말(178차)을 같은 길이의 빈칸으로(자리 그대로)
const titleDir = (t) => dirRaw(condOff(t));
// 이름 뒤 10자 — 그 안에서 시작한 뒤집는 말은 끝까지 본다(155차 — '코스피, 장중 상승폭 반납…'은 10자에서 '상승폭 반'으로 끊겨 오름이 됐다)
// 창 안에서 시작한 전망 반등 말도 끝까지 본다(177차 — '…에이피알, 내년 마진 반등 온다'·'삼성전자, 118% 반등 시나리오 열리나'가 10자 창에서 '반등 시나리'로 끊겨
// 오름이었다 · 10/20~12/8 제목×종목 10쌍)
const segAfter = (t, at) => { const w = t.slice(at, at + 40); let end = 10; for (const re of [FLIP_DOWN_RE, FLIP_UP_RE, OUTLOOK_G]) for (const m of w.matchAll(re)) if (m.index < 10) end = Math.max(end, m.index + m[0].length); return w.slice(0, end); };
// 그 종목의 방향 — 한 제목에 여러 종목이면('[특징주] 삼성전자 '상승' SK하이닉스 1%대 '하락'') 종목 이름 바로 뒤 10자 안의
// 오름·내림 말로, 없으면 제목 전체로 판단 · 153차 — 텔레그램 지수 급변 알림의 기사 방향도(지수 이름으로 — alerts.mjs jumpHeads)
// 176차 — 그 이름이 들지 않은 '…에도' 양보 마디(태그와 같은 자리)를 빈칸으로 한 제목에서 먼저 보고, 거기서 방향이 없을 때만 예전대로
// ('[특징주] …낙점…삼성전기, 코스피 약세에도 3% ↑'의 삼성전기가 이름 뒤 10자 '코스피 약세'로 내림이었다 · '삼성전자, 주가 급락에도…이익 전망 '상향''처럼
// 이름 뒤에 온 양보 마디에만 오르내림 말이 있으면 그대로 내림 — 양보 마디가 모두 이름 앞이면 다른 일이라 방향 없음('[증시키워드] 반도체 급락에도 'W자 반등'
// 기대…HLB FDA 심사·한화오션 美 군함 수주 주목'의 한화오션) · '삼성전자·SK하이닉스 하락에도 SFA반도체 12% 급등'의 삼성전자는 제 이름이 든 마디라 그대로)
export function nameDir(t, names) {
  const u = condOff(t); // 조건 말을 지운 제목(173차 — 자리 그대로라 이름 위치가 같고, 10자 창 끝에서 끊긴 말을 조건 말로 잘못 보지 않는다)
  const dirIn = (s) => {
    for (const n of names || []) {
      const i = n ? t.indexOf(n) : -1;
      if (i < 0) continue;
      const seg = segAfter(s, i + n.length); // 그 안에서 시작한 뒤집는 말은 끝까지(155차)
      const d = dirRaw(seg);
      if (d) return d;
      // 10자 안에 없으면 그 이름이 든 절(…·...·쉼표·쌍반점까지)에서 — 'A·B·C 휘청...D·E는 상승'의 A는 내림(36차)
      const rest = s.slice(i + n.length), cut = rest.search(/\.\.\.|…|,|;/);
      if (cut > 0) { const c = dirRaw(rest.slice(0, cut)); if (c) return c; }
    }
    return dirRaw(s);
  };
  const at = nameAt(t, names);
  return dirIn(concedeBlank(u, at)) || (concedeSpans(u).some(([a]) => at < a) ? dirIn(u) : 0); // 이름을 모르면(at<0) 양보 마디가 있기만 하면 예전대로
}
// 증권사 리포트 요약('[리포트 브리핑]심텍, … 목표가 180,000원 - 교보증권') — 목표가와 함께 나와 대개 좋은 쪽이라 나쁜 말이 없으면 오름으로 본다
const REPORT_RE = /^\[리포트\s?브리핑\]|목표가\s*[\d,]+\s*원/;
// 주가 전망·기술적 분석 글(자동 생성 해설 — '…주가는 ₩370,322 지지선을 지킬 수 있을까?'·'과매도 RSI가 반전 가능성…'·'…상승세는 지속될까?'·'… 주가 횡보')
// — 원인이 아니라 해설이라 나열·리포트 요약과 함께 맨 뒤로(사실이 섞인 제목도 있어 빼지는 않는다)
// 물음표로 끝나는 제목('…급락한 이유는?'·'… Time to Sell?')도 원인을 말하지 않는 해설이라 같은 등급
// 번호 붙은 연재·기획 기사('[한화에어로 해부⑤] …'·'[전자 3형제 경쟁 공식①] …')도 그날 움직임의 원인이 아닌 해설이라 같은 등급
// 종목 추천·리포트·전망 칼럼 꼭지('… [오늘, 이 종목]'·'[버핏 리포트] …'·'… [주식 초고수는 지금]'·'[○○ 주가전망] …')도 앞이든 끝이든 같은 등급
// — 사실을 전하는 꼭지('[핫종목]'·'[종목NOW]'·'[특징주]')는 그대로
// 기간 요약 자동 기사('11월 1주차 심텍 주가 12만원대서 9만원대로 하락 마감'·'최근 5거래일 … 주가 하락세')·가운데 물음 낚시('…추가 하락할까? 아니면 반등할까?')·"'이 주식'"·'…전망 및 대응전략'도 같은 등급(52차)
// 외국인·기관 매매만 전하는 자동 기사('[장중수급포착] … 외국인/기관 동시 순매수… 주가 +6.00%'·'[거래소 외국인] …'·'[공매도 브리핑] …')·매경 자동 신호('[MK시그널] …')·영어 'Stock Price Forecast'·'Is a Trending Stock'도 같은 등급(45차)
// '…까'로 묻는 제목은 낱말 목록 없이 모두(63차 — '…의구심 씻어낼까'·'…미국발 반전 올까'·'…제동 걸릴까…'·'…재현할까 : 부제'·'…팔까 말까?…'가
// '있을까·될까·갈까·할까·볼까·살까·팔까·올까' 목록에 없어 맨 뒤로 가지 않았다 — 11/05~11/13 제목 2,800여 건 중 13건). '까지'는 물음이 아님
// 잡포스트식 자동 해설 틀('5.88% 하락한 한화솔루션, 태양광 모듈·미국 생산 점검'·'…원가 관리 점검한 삼성E&A, 2.79% 상승'·'한화오션 6.39% 하락…공정 손익이 변수'·
// '…원가 정상화와 수주잔고에 시선')도 같은 등급(62차 — 등락과 흔한 화제를 엮은 자동 기사라 원인이 아니다)
// 미국 투자 의견·해설 글도 같은 등급(65차 — 'Plug Power: Sell On Increased Risk … (Rating Downgrade) (NASDAQ:PLUG)'·'… Stock Looks Fully Priced …'·
// 'AWS Will Keep Amazon Profitable…'이 그날 이유로 쓰였다): Seeking Alpha 분석 글 'X: … (NASDAQ:XXX)'(뉴스는 '(SMCI:NASDAQ)'·Benzinga는 '- Tesla (NASDAQ:TSLA)'라 그대로)·
// '(Rating Upgrade/Downgrade)'·'X: Buy/Sell/Hold …'·'Looks Fully Priced'·'May Be Undervalued'·'Prediction: …'·MarketBeat '… Stock Falls 1.7% - Here's Why'
// '…나'로 끝나는 물음('…LS ELECTRIC '잭팟' 터지나'·'…주가 재평가 본격화하나'·'…누구 말 믿어야 하나')도 같은 등급(99차 — 11/20 LS ELECTRIC -9.35%의 이유가 '…'잭팟' 터지나'였다).
// 가운데서 묻고 사실을 잇는 제목('…부활하나...3분기 흑자전환')은 그대로, 증권사 출처 표기 '…-하나'(하나증권)와 '…늘어나'처럼 '-어나·-아나'로 끝나는 말은 물음이 아님
// '[종목분석] …' 칼럼도 같은 등급(103차 — 11/23 YG PLUS -4.43%의 이유가 '[종목분석] YG PLUS : 문은 열리기 시작했고, 지나갈 이름은 비어 있다')
// '…저평가론 고개' 같은 의견 글도(107차 — 11/25 효성중공업 -8.68%의 이유가 11/24 '목표가 낮춰도 주가는 한참 아래…효성중공업·HD현대일렉 저평가론 고개')
// 물음표가 든 꼭지의 해설·인물 연재('[💸이 기업은 어떻게 돈을 버는가?] 삼성E&A, …EPC 기업의 수익 구조'·'[Who Is ?] …'·'… [이거 봤어?]')와 영어 낚시 제목('Did Plug Power's Fall
// Catch You Out? What Investors Missed'·'… The Answer Might Surprise You'·'… Here's My Honest Take.'·'SA Asks: …'·GuruFocus '… Stock Down 3.7% -- Now Undervalued? GF Score: 100/100')도
// 같은 등급(159차 — 12/7 삼성E&A +3.63%의 급등락 기록 이유가 12/4 그 연재, 플러그파워 애프터 줄 이유가 'Did …'였다 · 10/20~12/7 제목 15,705건 중 6건·29건, 모두 원인 아님 —
// 'Why Is Super Micro Stock Up Today? Shares Jump 8% … as Supermicro Unveils …'처럼 묻고 원인을 잇는 제목·'… With a Perfect GF Score as OpenAI …'는 그대로)
// 날짜로 시작하는 자동 수급 기사('07일, 기관 코스닥에서 주성엔지니어링(-5.89%), 심텍(-5.87%) 등 순매도')와 주간 수급 꼭지('[주간 코스닥 기관] 로봇주 팔았다…'·'[주가 코스닥 외국인] 로보티즈·
// 레인보우로보틱스 집중 매수…'·'… 1위 [주간 코스닥 순매수- 2026년 11월30일~12월4일]')도 매매를 정리한 글이라 같은 등급(163차 — 12/8 심텍 -2.74%의 이유가 12/7 18:35 그 자동 기사,
// 12/7 로보티즈 +5.27%·레인보우로보틱스 +7.42%가 그날 04:07 주간 꼭지였다 · 10/20~12/8 뉴스 제목 18,166건 중 자동 수급 5건·주간 꼭지 16건)
// 물음표 뒤에 꼭지·출처 꼬리가 붙은 제목('…SK하이닉스, 지금이 기회?[종목e슈]'·'…현대차 주가 반등 조건은? [뉴스Q]'·'Will Nvidia Come Unglued? (NVDA)'·'Tesla earnings preview: …
// SpaceX merger? (TSLA:NASDAQ)'·'…몰린 의외의 업종은? (12.04)')도 묻는 글이라 같은 등급(164차 — 10/20~12/8 뉴스 제목 18,166건 중 22건, docs/app.js와 같음)
// 투자 손익담 꼭지 '[내가샀다]'('하이닉스 물린 서동주 "-50% 넘어"…존 리 "50% 할인" [내가샀다]' — 12/8 · 같은 기간 4건)도 칼럼 꼭지라 같은 등급(166차, docs/app.js와 같음)
// '떨어질 수도·내려갈 수 있다·하락할 수도·추락 가능'처럼 그럴 수 있다는 말뿐인 전망 글도 같은 등급(173차 — '“삼성전자 4만원까지 떨어질 수도”…전문가 서늘한
// 전망' 같은 한 전문가의 전망 기사 10건이 내린 날 같은 방향 이유가 됐다 · 10/20~12/8 제목 18,166건 중 16건, 모두 전망·분석 글 · '반등 가능성'은 135·172차 몫)
const SPEC_RE = /지지선|저항선|과매도|과매수|\bRSI\b|기술적\s*분석|횡보|무슨\s?일|주가\s?전망|봤더니|[‘'"]이것[’'"]|[가-힣]까\s*(?:[?？]|$|…|\.\.\.|[·ㆍ・]{2,}|\s:\s)|[?？]\s*(?:[\[(（][^\])）]{1,30}[\])）]\s*)?$|^\[[^\]]*[①-⑳][^\]]*\]|\[[^\]]*(?:이\s?종목|[eE]종목|추천|전망|리포트|고수|탐구|풍향계|돋보기|줌인|종목\s?분석|종목\s?진단|칼럼)[^\]]*\]|\b[Ss]tock\s+[Ff]orecasts?\b|\b[Pp]rice\s+[Pp]redictions?\b|\b[Pp]rice\s+[Ff]orecasts?\b|\b[Tt]rending\s+[Ss]tock\b|\[(?:장중)?수급포착\]|\[MK시그널\]|\[공매도[^\]]*\]|^\[(?:거래소|유가증권|코스피|코스닥)\s?(?:외국인|기관|개인)[^\]]*\]|\d{1,2}월\s*(?:\d\s*주차|첫째\s?주|둘째\s?주|셋째\s?주|넷째\s?주|다섯째\s?주)|최근\s*\d+\s*거래일|\d+\s*거래일\s*연속|[‘'"]이\s?(?:주식|종목)[’'"]|대응\s?전략|^[\d.]+%\s*(?:상승|하락)한\s[^,]+,\s|(?:점검|짚은|짚어본|살펴본)한?\s[^,]+,\s*[\d.]+%\s*(?:상승|하락)$|\s[\d.]+%\s*(?:상승|하락)…\s*[^…]+(?:변수|관건|주목)$|에\s*시선(?:…|$)|\(Rating\s(?:Upgrade|Downgrade)\)|^[^:]{2,50}:\s.+\((?:NASDAQ|NYSE|NYSEARCA|NYSEAMERICAN):[A-Z.]+\)$|^[^:]{2,40}:\s*(?:Strong\s)?(?:Buy|Sell|Hold)\b|\bLooks?\s(?:Fully|Fairly|Over|Under)\s?(?:Priced|Valued)\b|\b(?:May\sBe|Looks)\s(?:Undervalued|Overvalued)\b|^Prediction:|\s-\s*Here'?s\sWhy$|저평가론|고평가론|\[산업\s?오늘\]|(?<![-–]\s?)(?![어아])[가-힣]나\s*$|(?:노려라|눈여겨\s?(?:봐라|보라)|주목을)\s*$|\[[^\]]*(?:지수선물|주식선물)[^\]]*\]|(?:이유|까닭|배경|비결|원인)(?:는|은)?\s*['"’”]?\s*$|\[[^\]]*[?？][^\]]*\]|What\s+Investors\s+Missed|Answer\s+(?:Might|May|Could|Will)\s+Surprise|My\s+Honest\s+(?:Take|Answer)|^SA\s+Asks:|\s--\s.*\bGF\s+(?:Score|Value)\b|^Got\s+\$[\d,.]+\s*[KkMm]?\?|^\d{1,2}일,\s?(?:외국인|외인|기관|개인)|\[주[간가]\s?(?:코스닥|코스피|거래소|유가증권)?\s?(?:외국인|외인|기관|개인|순매수|순매도)|\[내가\s?샀다\]|(?:떨어질|내려갈|올라갈|(?:상승|하락|반등|급등|급락|폭등|폭락|추락)할)\s?수\s?(?:도|있)|(?:상승|하락|급등|급락|폭등|폭락|추락)\s?가능|^(?:Could|Can|Will|Would|Should|Is|Are|Does|Do|Did|Has|Have|Was|Were|Might|May)\s[^?？]{3,160}[?？]\s*\S/;
// 영어 물음으로 시작해 뒤에 말을 잇는 제목도 원인이 아닌 의견·해설이라 같은 등급(204차 — 'Could Plug Power (PLUG) Make Investors Richer? Here's How It Could Deliver a 10X Return.'·
// 'Is Super Micro Computer Inc (SMCI) a Bargain After 3.2% Drop? GF Value Says Undervalued'·'Will SpaceX stock drop after the December 8 unlock? How SPCX moved …' —
// 10/20~12/10 제목 18,650건 중 새로 약한 글이 되는 것 43건, 모두 의견·해설 글 · 끝이 물음표인 제목은 위 꼴 · 'Why Is Super Micro Stock Up Today? Shares Jump 8% … as …'처럼 Why로 묻고 원인을 잇는 제목은 그대로)
// 물음표 없이 '…이유는·까닭은·배경은·비결은'으로 끝나는 제목도 '…이유는?'처럼 원인을 말하지 않는 해설이라 같은 등급(136차 — 12/2 LS ELECTRIC +8.49%의 이유가
// 12/1 '…LS ELECTRIC·HD현대일렉트릭 주목 받은 이유는', 11/3 SK텔레콤 -2.11%가 '…SK텔레콤이 신뢰 회복한 비결은' · 10/20~12/1 제목 14,461건 중 62건)
// 개별 주식선물 시황 꼭지('[코스피 지수선물 옵션] 삼성전자·SK하이닉스 선물 동반 상승…효성중공업·HD현대일렉트릭도 '날개'')도 같은 등급(132차 — 선물 값이 움직였다는 말뿐 · 12/1 효성중공업 +4.75%의 이유였다) // 끝 '…노려라·…눈여겨 봐라·…주목을' 종목 추천 꼭지(127차 — 11/30 대덕전자 +9.74%의 이유가 11/29 '…삼성전기·대덕전자 눈여겨 봐라')
// 오르내림 말 없이 '반등 기대·가능성·열쇠·조건·신호…'(135차 전망 반등 — UP_RE가 오름 말로 세지 않는 말, 목록 같음)만 있는 제목도 원인이 아닌 전망 글이라 같은 등급(172차 —
// 12/4 심텍 -9.64%·대덕전자 -8.25%의 급등락 기록 이유가 그날 '다시 주목받는 부품주…삼성전기·대덕전자·심텍 '반등 기대''였다: 방향 말도 호재·악재 낱말도 없어 '방향 모를
// 기사'로 크게 내린 날의 이유가 됐다 · 10/20~12/8 제목 18,166건 중 68건, 모두 증권가 전망·분석 글). 내린 날엔 이유도 아니다(좋은 쪽 전망 — 리포트 요약·홍보성 소식과 같음,
// pickReasonNews). 'SK하이닉스, 솔리다임 상장 철회에 4.42%↑…반등 기대'·'…80만원선까지 밀려…반등 여부 '촉각''처럼 그날 오르내림 말이 함께면 그대로 · docs/app.js와 같음
// '반등 전망·여지·여력·시나리오'도 같음(173차 — 'KB증권 "삼성전자·SK하이닉스 저평가…연말 코스피 반등 전망"'·'SKT, AI 우려 털고 배당·요금제 기대…주가 반등 여력 커'
// 같은 증권가 전망이 오른 날 같은 방향 이유가 됐다 · 10/20~12/8 제목 18,166건 중 11건 · UP_RE 목록과 같음 · '상승 여력'은 목표가 리포트라 그대로)
const OUTLOOK_RE = /반등['’"”]?\s?(?:의\s)?(?:열쇠|조건|해법|관건|과제|가능성|기대|모색|시도|신호|여부|변수|카드|발판|계기|돌파구|전략|시점|불씨|채비|위해|하려면|위한|할까|하나|올까|될까|나설까|전망|여지|여력|시나리오|전환점|확률|탄력|모멘텀|분수령|시험대|요원|예고|선결\s?조건|실마리|트리거|기로|서막|지속성|공식|론|온다|할\s?것|한다는|언제|가를|막는|승부수|[가-힣]{0,3}까(?![가-힣]))/;
const OUTLOOK_G = new RegExp(OUTLOOK_RE.source, 'g'); // 이름 뒤 10자 창 끝까지 보는 전망 반등 말(segAfter — 177차)
export const outlookNews = (t) => (OUTLOOK_RE.test(t) || String(t).search(COND_MOVE_RE) >= 0) && titleDir(t) === 0; // 오르내림 말이 조건 말뿐인 제목('KB증권, 삼성전자 상승 시 최대 연 37% ELB 모집'·'금리 내려가면 바이오·이차전지 뜬다…')도(173차)
export const weakTitle = (t) => { const c = coreTitle(t); return roundupTitle(c) || REPORT_RE.test(c) || SPEC_RE.test(c) || flowWordsOnly(c) || outlookNews(c); };
// '소식에도'·'불구'처럼 거스르는 말이 있으면 호재·악재 낱말로 방향을 짐작하지 않는다 — 그 종목 이름이 들지 않은 양보 마디는 태그도 빼고 세니 지운 뒤 봄(176차 —
// '수주 풍년에도…HD한국조선해양, 목표주가 '뚝''은 악재 태그대로 내림 · '삼성전자 '107조 잭팟'에도 주가는 뚝'처럼 제 이름이 든 마디면 그대로 0)
const CONTRA_RE = /에도[\s,.…'"‘’“”]|에도$|불구|무색/;
// 기사가 가리키는 그 종목의 방향 — ① 이름 뒤·제목의 오름·내림 말 ② 없으면 호재·악재 태그 ③ 리포트 요약은 좋은 쪽
function newsDir(it, names) {
  const d = nameDir(it.title, names);
  if (d) return d;
  if (CONTRA_RE.test(concedeBlank(it.title, nameAt(it.title, names)))) return 0;
  const tone = it.sentiment && it.sentiment.tone;
  return tone === 'pos' ? 1 : tone === 'neg' ? -1 : REPORT_RE.test(it.title) ? 1 : 0;
}
// items: 최신순 뉴스, pct: 그날 등락률, day: 그 시장 현지 날짜(YYYYMMDD), ymd(ms): 같은 기준의 날짜 함수, names: 종목 이름들
// '시장 흐름'보다 나은 종목 이유인가 — 나열·리포트·전망 글이 아니고 그날 방향을 말하는 기사(docs/app.js preferMarket의 반대, 32차 급등락 기록)
export function strongNews(it, pct, names = []) {
  return !!(it && it.title && !weakTitle(it.title) && newsDir(it, names) === Math.sign(Number(pct) || 0));
}
// 미국 종목의 '움직임 + 원인' 제목 — 티커 뒤에 오름·내림 말과 after/as/on/amid/following이 이어지면('Amazon (AMZN) and Meta (META) Soar After JPMorgan Hails…'·
// 'Nvidia Stock (NVDA) Rises 2.8% as Chip Stocks Rebound') 같은 방향 기사 안에서 먼저 쓴다(47차). 티커 앞의 말은 다른 회사 얘기일 수 있어 보지 않는다
// ('TSMC rises on report … for Nvidia'·'IREN stock plunges 18% as Microsoft …'). 국내 종목은 이름에 영문 티커가 없어 해당 없음
const MOVE_WHY_RE = /\b(?:soar(?:s|ed|ing)?|jump(?:s|ed|ing)?|surg(?:e|es|ed|ing)|ris(?:e|es|ing)|rose|rall(?:y|ies|ied|ying)|climb(?:s|ed|ing)?|gain(?:s|ed|ing)?|spik(?:e|es|ed|ing)|rebound(?:s|ed|ing)?|pop(?:s|ped|ping)?|fall(?:s|ing)?|fell|drop(?:s|ped|ping)?|slid(?:e|es|ing)?|sink(?:s|ing)?|sank|plung(?:e|es|ed|ing)|tumbl(?:e|es|ed|ing)|slump(?:s|ed|ing)?|declin(?:e|es|ed|ing)|slip(?:s|ped|ping)?|dip(?:s|ped)|retreat(?:s|ed)?|plummet(?:s|ed)?)\b(?:[^.?!]|\.\d)*?\b(?:after|as|on|amid|following)\b/i;
const tickerAt = (t, n) => { const m = /^[A-Z][A-Z.\-]{0,9}$/.test(n || '') ? t.match(new RegExp('(?:^|[^A-Za-z])' + n.replace(/[.\-]/g, (c) => '\\' + c) + '(?:[^A-Za-z]|$)')) : null; return m ? m.index : -1; };
const moveWhy = (t, names) => (names || []).some((n) => { const i = tickerAt(t, n); return i >= 0 && MOVE_WHY_RE.test(t.slice(i)); });
// 지난 거래일 시세 기사(97차) — 거래일 전 기사가 그날의 주가 움직임을 '…1.60% 조정'·'8%대 급등'·'Falls 1.7%'처럼 전한 것이면 오늘 움직임의 이유가 아니다
// (11/20 대덕전자 -10.50%(코스피 -4.36%)의 '왜 움직였나'가 11/19 '영업이익 259% 늘어난 대덕전자, 주가는 1.60% 조정'이었다). 뉴스 목록엔 그대로, 봇·화면 같음
// 그날 거래를 전한 [특징주]·'장중' 기사도 같다(97차 보완 — 그 뒤 대덕전자 -11.44%의 이유가 11/19 '[특징주] 대덕전자 장중 7만원대…코스피200 편입 확정').
// 지난 기사는 오늘 움직임과 방향이 같을 때만(방향을 모르면 아님 — 그 다음엔 11/19 '두산퓨얼셀·대덕전자·효성 코스피200 편입…내달 11일 반영'이 -10.73%의 이유였다).
// 그날 거래를 전한 말: [특징주]·[마감분석]·장중·장 초반·애프터마켓·프리마켓·시간외·'주가 약세'·'…% 하락'·'2.18%↓'·'7만7600원 약세'·'500원 내린'(11/19 기사들)·
// '불기둥'·'상한가'·'하한가'(103차 — 11/25 한화에어로스페이스 +2.55%의 이유가 11/24 '…효성중공업까지 '불기둥'…도 급등')
// 거래일 전에 그날 시세를 전한 기사(아래 PAST_MOVE_RE)는 AI 입력(종합분석·한 줄 진단)에서도 뺀다(104차 — 11/25 두산에너빌리티 -5.13%에 AI 간단 '원전주 동반 상승 속에서
// 급락': 입력이 11/24 '…원자력발전주 동반 강세…'·'…6.49% 상승'·'…'불기둥'…원전주 견인'뿐이었다). day는 그 시장의 거래일(yyyymmdd) · 시세 말이 없는 지난 기사는 그대로
// '[ET특징주]'·'[美특징주]'처럼 앞에 글자가 붙은 특징주와 '한화솔루션 2만1600원…3분기 영업흑자 전환'처럼 이름·그날 가격으로 시작하는 자동 기사(잡포스트)도 그날 거래를 전한 말
// (130차 — 12/1 효성중공업 +2.43%의 이유가 11/30 '[ET특징주]효성중공업, … 협업 소식에 상승세', 한화솔루션 +3.46%가 11/30 '한화솔루션 2만1600원…3분기 영업흑자 전환'이었다)
// 154차 — '…134% 폭등'·'주가 폭락'과 주간 급등 종목 꼭지 '[이주의 Bull기둥]'도 그날 거래를 전한 말(12/7 엑스게이트 +0.95%의 '왜 움직였나'가 12/5 'AI ‘보안 공포’에
// 엑스게이트 일주일 새 134% 폭등 [이주의 Bull기둥]'이었다 · 11/20~12/7 뉴스 제목 '…% 폭등·폭락' 17건, '[이주의 Bull기둥]' 2건)
// 170차 — '…27만원대로 밀렸다'·'18만원으로 밀려'·'80만원선까지 밀려'처럼 가격과 함께인 '밀려·밀린·밀렸'도 그날 거래를 전한 말('밀렸다'를 내림 말로 읽자 12/7 'HD현대중공업
// 수주는 넘치는데…주가는 27만원대로 밀렸다'·'“110만원대까지 밀렸는데 290만원 그대로”…'가 12/8 내린 날의 이유가 될 뻔했다 · 10/20~12/8 제목 18,166건 중 새로 걸리는 것
// 5건, 모두 그날 주가가 밀린 것을 전한 제목 · '100억원으로 밀려'처럼 억·조 단위 금액은 아님)
const pastMove = (it, tz, day) => Number.isFinite(it.pubMs) && ymdIn(it.pubMs, tz) < day && (PAST_MOVE_RE.test(it.title) || TODAY_WORD_RE.test(it.title));
export const PAST_MOVE_RE = /\[(?:ET|美|미국\s?)?특징주\]|\[마감분석\]|^[^\s,…·[]+(?:\s[^\s,…·]+)?,?\s(?:장중\s*)?\d[\d만,.]*원(?:\s*(?:진입|돌파|회복|안착|터치|도달|거래|기록))?\s*…|장중|장\s?초반|애프터마켓|프리마켓|시간외|불기둥|bull\s?기둥|상한가|하한가|주가[가는]?\s?(?:약세|강세|상승|하락|급등|급락|폭등|폭락|보합)|\d+(?:\.\d+)?(?:%|퍼센트)\s?대?\s?(?:상승|하락|급등|급락|폭등|폭락|강세|약세|조정|올라|오른|올랐|내려|내린|내렸|떨어|뛰었|빠졌|오름|내림|↑|↓)|\d[\d,]*원\s?(?:대\s?)?(?:으로\s?)?(?:약세|강세|상승|하락|급등|급락|마감|내려|올라|내린|오른)|\d[\d만,.]*\s?원\s?(?:대|선)?\s?(?:으로|로|까지)\s?밀(?:려|린|렸)|\b(?:ris(?:e|es|ing)|rose|fall(?:s|ing)?|fell|jump(?:s|ed)?|drop(?:s|ped)?|gain(?:s|ed)?|slid(?:e|es|ing)?|sink(?:s|ing)?|sank|surg(?:e|es|ed)|climb(?:s|ed)?|tumbl(?:e|es|ed)|plung(?:e|es|ed)|soar(?:s|ed)?|slip(?:s|ped)?)\s+(?:by\s+)?[\d.]+%|(?:강세|약세|상승|하락|급등|급락|반등)\s*…\s*[+-]?\d+(?:\.\d+)?%\s*$/i;
// 끝이 '…강세…3.01%'처럼 그날 등락률로 끝나는 자동 기사(매일경제 '…증권사 목표가 상향에 강세…3.01%'·'…증권사 발표에 강세…4.32%')도 그날 거래를 전한 말
// (139차 — 12/3 로보티즈 +2.03%의 이유가 12/2 '로보티즈, 증권사 목표가 상향에 강세…3.01%'였다 · 10/20~12/3 제목 4건)
// 거래일 전 기사 제목의 '오늘·금일'은 그 기사 날 일이다(163차 — 12/8 HD현대일렉트릭 -5.22%의 급등락 기록·'왜 움직였나' 이유가 12/7 08:32 'HD현대일렉트릭·카카오페이 등
// 10종목 오늘 공매도 금지'였다). 이유(pickReasonNews)·AI 입력(pastMove)에서 지난 시세 기사처럼 뺀다 · '오늘날'은 아님 · 큰 소식 되짚기(themeRecap)엔 안 쓴다(개장 전에 나온
// '하이닉스, 오늘 3분기 실적·주주환원 발표'는 그날의 새 소식)
export const TODAY_WORD_RE = /오늘(?!날)|금일/;
// 134차 — 그 거래일이 지난 뒤(개장 전·주말)엔 그날 뒤에 나온 기사를 그날 이유로 쓰지 않는다: 개장 전·주말엔 시세가 지난 거래일 것이라 급등락 기록의 그날 이유가 다음 날 기사로
// 바뀌었다(11/30 대덕전자 +9.74%의 이유가 12/1 07:28 'AI 서버가 키운 부품 수요… 삼성전기·심텍·대덕전자에 기회', 11/27(금) 한화솔루션 +8.32%가 11/29(토) '탠덤셀에 2.1조원 쏟는다…'
// — 급등락 기록의 국내 뉴스 이유 64건 중 11건). now(지금 시각)를 넘길 때만 본다 — 그날 장 마감 뒤 기사는 그대로, 지난 기록 다시 보기·애프터마켓 이유는 now 없이
// 앞 평일보다 오래된 기사는 오늘 이유가 아니다(146차 — 12/4(금) 로보티즈 -6.63%의 화면 '왜 움직였나'가 12/2 22:41 '[종목 브리핑] 로보티즈 기관 3거래일 469억원 순매도',
// 대덕전자 -2.42%가 12/2 17:53 '…국민연금공단, 소유 주식 수량 … 감소'였다 — 봇 급등락 기록은 하루 전 날짜부터라 안 썼다 · 11/12~12/4 ±2% 국내 388건 중 10건).
// 뉴스는 이틀 치를 받아 와 그 앞날 기사가 섞인다. 봇·화면이 같은 창(앞 평일부터 — 111차 지난 공시와 같음 · 월요일엔 금요일·주말 기사까지, 예전 봇은 일요일부터라 토요일 기사가 빠졌다)
// 204차 — 물음·전망·칼럼·연재·나열 같은 약한 글(weakTitle)은 방향(이름 뒤 오르내림 말·호재·악재 낱말·증권사 리포트 요약)이 그날 등락과 같을 때만 맨 뒤 이유가 된다 —
// 방향도 모르면 그날 움직임에 대해 아무것도 말하지 않는다(12/10 급등락 기록의 뉴스 이유 99건 중 방향 모를 약한 글 6건 — 'Could Plug Power (PLUG) Make Investors Richer? …'가
// 플러그파워 -3.54%, '워시 의장 선택에 국내 증시 촉각…이수페타시스·대덕전자 향방은?'이 대덕전자 +2.64%, '[전자 3형제 경쟁 공식①] 삼성전자 우상향·LG전자 상고하저, 이유는'이
// LG전자우 +2.78%, '[종목분석] YG PLUS : 문은 열리기 시작했고, …'가 YG PLUS -4.43%의 이유였다). 틀린 이유보다 '종목만의 이유 기사 없음'·시장 흐름이 낫다(화면도 틀린
// 표시보다 표시하지 않는 쪽). 방향 모를 보통 기사·보합인 날은 예전대로 · keepUnknown — 지난날 급등락 기록 다시 보기(fetch.mjs)는 예전 규칙(지난 데이터는 사용자 결정 뒤) ·
// docs/app.js와 같음
export function pickReasonNews(items, pct, day, ymd, names = [], now = null, keepUnknown = false) {
  const s = Math.sign(Number(pct) || 0);
  const dir = (it) => newsDir(it, names);
  const tier = (it) => (/\[(?:ET|美|미국\s?)?특징주\]/.test(it.title) && s && dir(it) === s && Number.isFinite(it.pubMs) && ymd(it.pubMs) === day ? 0
    : weakTitle(it.title) ? 3 : s && dir(it) === s ? (moveWhy(it.title, names) ? 1 : 1.5) : 2);
  return (Array.isArray(items) ? items : []).filter((it) => it && it.title && !priceOnly(it.title) && !LISTING_RE.test(it.title) && !DISC_ROUNDUP_RE.test(it.title) && !CSR_RE.test(it.title) && !laborNews(it.title) && !(s && dir(it) === -s) && !(s < 0 && dir(it) === 0 && (prNews(it.title) || outlookNews(it.title))) && !(nameDir(it.title, names) === 0 && mktAlert(it.title) && (s > 0 || !alertDownOk(it.title))) && !(s < 0 && nameDir(it.title, names) === 0 && shortAlert(it.title))
      && !(it.sentiment && it.sentiment.other) // 다른 회사가 그 종목에 대는 기사(221차 — 종목 뉴스 목록이 표시, markOtherDeals)는 그 종목 이유 아님
      && !(s && !keepUnknown && dir(it) === 0 && weakTitle(it.title)) // 방향 모를 약한 글(물음·전망·칼럼·나열)은 이유 아님 — 방향이 같은 약한 글만 맨 뒤(204차)
      && !(Number.isFinite(it.pubMs) && ymd(it.pubMs) < day && (PAST_MOVE_RE.test(it.title) || dir(it) !== s // 지난 거래일 시세 기사·방향이 같지 않은 지난 기사는 오늘 이유 아님(97차)
        // 지난 날의 약한 글(나열·전망·물음·칼럼·추천 꼭지·매매 정리)도 오늘 이유 아님(138차 — 11/30 대덕전자 +9.74%가 11/29 '…삼성전기·대덕전자 눈여겨 봐라', 12/2 효성중공업이
        // 12/1 '[코스피 지수선물 옵션] …', 10/29 대덕전자 -3.91%가 10/28 '[거래소 외국인] 삼성전자 사고 대덕전자 팔았다' — 급등락 기록 뉴스 이유 617건 중 30건). 장 마감 뒤 나온
        // 증권사 리포트 요약('[리포트 브리핑]… 목표가 215,000원' — 12/1 19:43, 12/2 LS ELECTRIC +7%)은 다음 날을 움직이니 그대로
        || (weakTitle(it.title) && !REPORT_RE.test(it.title))))
      && !(day && Number.isFinite(it.pubMs) && ymd(it.pubMs) < prevWeekday(day)) // 앞 평일보다 오래된 기사는 오늘 이유 아님(146차, 화면과 같음)
      && !(Number.isFinite(it.pubMs) && ymd(it.pubMs) < day && TODAY_WORD_RE.test(it.title)) // 거래일 전 기사 제목의 '오늘·금일'은 그 기사 날 일(163차, 화면과 같음)
      && !(day && otherDayLead(it.title, day)) // 'DD일, …'로 시작하는 기사는 그 날짜가 거래일일 때만(163차, 화면과 같음)
      && !(day && now != null && ymd(now) > day && Number.isFinite(it.pubMs) && ymd(it.pubMs) > day)) // 거래일이 지난 뒤엔 그 뒤에 나온 기사도 그날 이유 아님(134차)
    .map((it, i) => [tier(it), i, it]).sort((a, b) => a[0] - b[0] || a[1] - b[1])[0]?.[2] || null;
}

// 다른 회사가 그 종목에 물건을 대거나 공사·주문을 따낸 기사(221차) — 12/11 16:20 새 소식 "태성, 심텍 'SOCAMM'용 동도금장비 46억 원 규모 수주"가 심텍에
// '호재 · 수주'로 보였다(수주한 곳은 태성 — 심텍은 장비를 사는 쪽). 맨 앞 '회사, ' 다음에 그 종목 이름이 오고(과·와·에·향·(으)로부터·띄어쓰기가 이어질 때 — '현대차증권'은
// 현대차가 아님) 첫 마디(…·...까지)에 공급·납품·수주·증축·벤더 말이 있으면 일은 앞 회사의 것 — 그 종목 뉴스에선 호재·악재로 세지 않고(중립, markOtherDeals) 오르내린
// 이유로도 쓰지 않는다(other — pickReasonNews, 봇·화면). '디아이티, SK하이닉스와 479억 규모 제조장비 공급계약'(호재 · 계약)·'현림로봇, 삼성전기 공급 계약 체결에 주가 30% 급등'
// (급등은 현림로봇 주가인데 삼성전기 이름 뒤 방향으로 읽혔다)·'삼성E&A, 삼성전기 세종 신공장 증설공사 수주…' 같은 10/20~12/11 제목 18,949건 중 41건(호재 26건 — 모두 앞 회사의 일).
// 발주·구매·주문·요청처럼 사는 쪽이 움직인 말이 제목에 있으면 그대로('DHT홀딩스, 한화오션에 VLCC 발주·공급계약'은 한화오션이 대는 쪽) · 앞 회사가 그 종목 이름을 품거나
// 그 안에 들면('HD현대, HD현대중공업에 …') 같은 집안이라 그대로 · 증권사·운용사·은행·정부·외국인·기관·개인·지수가 앞이면('키움증권, 한화오션 수주 모멘텀에 목표가 상향')
// 그 종목 얘기라 그대로 · 큰 고객사가 앞이면('엔비디아, SK하이닉스와 HBM4 공급계약') 그 종목이 대는 쪽이라 그대로. 한 기사가 여러 내 종목에 걸리면 새 소식(newsFeed)은
// 모두 사는 쪽일 때만 중립
const DEAL_SUPPLY_RE = /공급|납품|수주|증축|벤더/;
const DEAL_BUY_RE = /발주|구매|주문|요청/;
const DEAL_NOT_MAKER_RE = /증권|운용|은행|정부|외국인|기관|개인|코스피|코스닥|증시|엔비디아|테슬라|애플|구글|마이크로소프트|아마존|메타|오픈AI|AMD|브로드컴|퀄컴/;
export function otherDeal(title, names) {
  const t = String(title ?? '').replace(/^\s*(?:\[[^\]]*\]\s*)+/, '').replace(/^["'“”‘’]+/, '');
  const m = t.match(/^([가-힣A-Za-z0-9&.\-]{2,12}),\s*/);
  const ns = (Array.isArray(names) ? names : []).filter((n) => typeof n === 'string' && n.length >= 2);
  if (!m || DEAL_NOT_MAKER_RE.test(m[1]) || ns.some((n) => m[1].includes(n) || n.includes(m[1]))) return false;
  const rest = t.slice(m[0].length);
  const name = ns.filter((n) => rest.startsWith(n)).sort((a, b) => b.length - a.length)[0];
  if (!name) return false;
  const after = rest.slice(name.length);
  return /^(?:과|와|에|향|(?:으)?로부터|\s)/.test(after) && DEAL_SUPPLY_RE.test(after.split(/…|\.{2,}/)[0]) && !DEAL_BUY_RE.test(t);
}
// 그 종목을 가리키는 이름들(otherDeal) — 종목 이름·우선주의 보통주 이름·줄임 이름(NEWS_ALIAS)
export const dealNames = (item) => { const code = String(item?.code ?? '').trim(); return [...new Set([item?.name, krBaseName(item?.name || code, code), ...(NEWS_ALIAS[code] || [])])].filter((n) => typeof n === 'string' && n.length >= 2); };
// 종목 뉴스 목록에서 다른 회사가 대는 기사를 중립으로(시세 안내 '시세'는 그대로) — other: 오르내린 이유에서 빼는 표(getNews)
export function markOtherDeals(items, names) {
  for (const it of Array.isArray(items) ? items : []) if (it && it.title && !(it.sentiment && it.sentiment.label === '시세') && otherDeal(it.title, names)) it.sentiment = { label: '중립', tone: 'neutral', score: 0, keywords: [], other: true };
  return items;
}

// days: 찾을 기간(일) — 호출부가 그 종목의 마지막 거래일 기준으로 준다(43차, 평일 장중 2일 · 주말엔 금요일 기사까지)
export async function getNews(item, days = 2) {
  const code = String(item.code).trim();
  const market = item.market || (isKRCode(code) ? 'KR' : 'US');
  const key = `news:${code}`;
  const cached = getCache(key, 180000);
  if (cached) return cached;
  try {
    // 당일 위주(최근 2일) 뉴스만. (급등락 종목의 "왜?"는 aiStockAnalysis가 종합 분석 — 여기선 헤드라인만)
    // 제목에 종목 이름·별칭·티커가 있는 기사만(관련도), 우선주는 보통주 이름으로 검색(그 회사 뉴스가 우선주도 움직임)
    const it = { ...item, code, market };
    const keys = newsKeys(it);
    const keep = (title) => isRelevantNews(title, it, keys);
    // 검색어 — 국내는 '이름 주가', 미국은 영문 이름(영문 별칭이 있으면 별칭)과 티커(한글 이름을 섞은 영어 검색은 기사가 거의 안 잡혔다 — 11/10 PLUG 0건·TSLA 2건).
    // 3건이 안 되면 넓혀서 한 번 더 — 국내는 '주가'를 뺀 이름과 별칭, 미국은 한글 이름과 티커(예전 검색어)
    const base = krBaseName(item.name || code, code), alias = NEWS_ALIAS[code] || [];
    const enName = alias.find((a) => /^[\x00-\x7f]+$/.test(a)) || enCoreName(item.en);
    // 네이버 증권(국내)·야후 파이낸스(미국)의 그 종목 기사 목록도 함께 — 구글 검색에 잡히기 전에 들어온다(184차, 못 받으면 구글 결과만)
    const extra = market === 'KR' ? naverStockNews(code) : yahooStockNews(code);
    extra.catch(() => {}); // 못 받은 것이 처리 안 된 거부로 남아 봇이 멈추지 않게(받은 목록은 googleNews가 쓴다 — 못 받으면 빈 목록)
    const items = market === 'KR'
      ? await googleNews(`${base} 주가`, true, days, keep, keys, [base, ...alias.slice(0, 1)].join(' OR '), extra)
      : await googleNews(`${enName || item.name || code} ${code} stock`, false, days, keep, keys, enName ? `${item.name || code} ${code} stock` : null, extra);
    // 시세 안내 기사의 '상승·하락'은 가격 설명일 뿐 호재·악재가 아니다 — '시세' 표시로 바꾸고 호재·악재 집계에서 뺀다
    for (const it of items) if (priceOnly(it.title)) it.sentiment = { label: '시세', tone: 'neutral', score: 0, keywords: [] };
    markOtherDeals(items, dealNames(item)); // 다른 회사가 그 종목에 대는 기사는 중립 · 오르내린 이유에서도 뺌(221차)
    let pos = 0, neg = 0;
    for (const it of items) { if (it.sentiment.tone === 'pos') pos++; else if (it.sentiment.tone === 'neg') neg++; }
    const summary = { label: pos > neg ? '호재 우세' : neg > pos ? '악재 우세' : '중립', tone: pos > neg ? 'pos' : neg > pos ? 'neg' : 'neutral', pos, neg, total: items.length };
    return setCache(key, { items, summary, ok: true });
  } catch (e) {
    return { items: [], summary: null, ok: false, error: String(e.message || e) };
  }
}

// ---------- 새로 들어온 소식(198차) ----------
// 12/10 사용자 요청('각 기업들을 클릭해서 보지않는 이상 실시간으로 새로 들어온 소식 중에 호재인 부분들을 확인하기 쉽지 않아..') — 시안 A(시장 칸 아래 '새로 들어온 소식' 칸)를 고름.
// 12/10 07~14시 내 종목 새 기사가 시간마다 30~96건(호재 표시 10~41건) 들어왔는데 거의 그 종목 카드 안에서만 보였다. 봇이 기사마다 처음 들어온 시각(seen)을 적어
// feed.json에 들어온 순으로 3시간치를 둔다. news.json 목록은 회차마다 출렁여(12/10 종목·기사 960개 중 290개가 빠졌다 다시 나타남 — 네이버·야후는 4초 안에 못 받으면 빠짐)
// 한 번 들어온 기사는 목록에서 빠져도 3시간 남긴다. 같은 기사는 주소나 제목(띄어쓰기·부호 무시)이 같거나 줄인 제목('…')과 그 전체면 하나로(종목은 모음 — 줄인 제목은 전체 제목으로
// 바꾸고 들어온 시각은 그대로). 기사 시각이 3시간보다 앞인 것은 새로 넣지 않는다 — 목록에 다시 들어온 옛 기사(3시간이 지나 지운 것도 이 규칙으로 다시 안 들어옴).
// 처음 만드는 회차(feed.json 없음)는 기사 시각을 들어온 시각으로(그 전엔 기록이 없어서 — 모두 '방금'으로 보이지 않게)
export const FEED_MS = 3 * 3600e3, FEED_MAX = 300;
// 시세 말 — 주가가 움직였다는 낱말(호재·악재 표시 중 이것만 걸린 기사는 '새로 들어온 소식'의 호재·악재에 넣지 않음 — 12/10 새 기사 호재 190건 중 61건이 '급등·강세·↑·상승' 같은 말뿐).
// '돌파'(매출 1조 돌파)·'수혜'·'훈풍'·'record'·'strong'·'tops'처럼 일의 내용일 수 있는 말은 넣지 않는다. 방향을 뒤집는 말(하락세 멈춰·상승분 반납)은 낱말 목록에 없어 셈에서 빠진다
const FEED_PRICE = new Set(('급등|폭등|상승|강세|신고가|상한가|껑충|불기둥|훨훨|랠리|들썩|↑|surge|jump|soar|rally|gain|gains|rise|rises|surges|surged|jumps|jumped|soars|soared|rallies|rallied|rose|climb|'
  + 'climbs|climbed|spikes|spiked|rebound|rebounds|rebounded|skyrockets|pops|popped|move higher|moves higher|trading higher|edges higher|close higher|'
  + 'closes higher|급락|폭락|하락|약세|하한가|휘청|곤두박질|반토막|증발|물린|↓|추락|털썩|고꾸라|와르르|폭삭|뚝|crashed|crashing|crashes|plunge|fall|falls|drop|decline|slump|sink|tumble|selloff|'
  + 'plunges|plunged|drops|dropped|sinks|sank|tumbles|tumbled|declines|declined|slide|slides|slid|sliding|slip|slips|slipped|fell|falling|slumps|slumped|'
  + 'tanks|tanked|sell-off|rout|retreat|retreats|retreated|dips|dipped|plummet|plummets|plummeted|loses|sheds|move lower|moves lower|trading lower|'
  + 'edges lower|close lower|closes lower').split('|'));
const FEED_POS = new Set(POS.map((w) => w.toLowerCase())), FEED_NEG = new Set([...NEG.map((w) => w.toLowerCase()), '무배당', '역성장']);
// 호재(pos)·악재(neg)는 카드와 같은 태그(label)에 시세 말이 아닌 그쪽 낱말이 걸린 것만 — kw는 보일 낱말 하나 · 시세 말뿐이거나 시세 안내면 px · 그 밖은 neu.
// 거래 무산 꼴('merger talks collapse' — tagSentiment offs)은 악재 낱말로 센다
export function feedTone(s) {
  const label = s && s.label, kws = (s && Array.isArray(s.keywords) ? s.keywords : []).map((w) => String(w));
  const real = (set) => kws.find((w) => !FEED_PRICE.has(w.toLowerCase()) && (set.has(w.toLowerCase()) || (set === FEED_NEG && /\b(?:deal|merger|talks)\b/i.test(w))));
  const k = label === '호재' ? real(FEED_POS) : label === '악재' ? real(FEED_NEG) : null;
  if (k) return { tone: label === '호재' ? 'pos' : 'neg', kw: k };
  return { tone: label === '호재' || label === '악재' || label === '시세' ? 'px' : 'neu', kw: '' };
}
const feedNorm = (t) => normTitle(String(t ?? '').replace(/[…!?:;|/]/g, '')); // 제목 비교 — normTitle(띄어쓰기·부호)에 말줄임·느낌표·물음표·쌍점·세로줄·빗금까지
// news: 이번 회차 news.json · prev: 직전 feed.json · codes: 지금 내 종목(빠진 종목의 기사는 지움) → { items: [{ codes, title, source, link, pubMs, seen, tone, kw }] } 들어온 순
export function newsFeed(news, prev, now = Date.now(), codes = null, names = null) {
  const allow = Array.isArray(codes) ? new Set(codes) : null;
  const boot = !prev || !Array.isArray(prev.items);
  const keep = (x) => x && typeof x.title === 'string' && x.title.trim() && Array.isArray(x.codes) && Number.isFinite(x.seen) && Number.isFinite(x.pubMs) && x.seen <= now
    && (now - x.seen < FEED_MS || now - x.pubMs < FEED_MS);
  // 원인이 아닌 기사(사회공헌·시상·채용·행사·경품·스포츠·13F 보유 변동 — '왜 움직였나'와 같은 CSR_RE)는 호재·악재 칸에 넣지 않는다(200차 — 'LG생활건강, 2026 동반성장 주간 기념식 … 표창 수상')
  const toneOf = (n) => (CSR_RE.test(n.title) ? { tone: 'neu', kw: '' } : feedTone(n.sentiment));
  // 남은 기사 표시를 다시 매길 때의 태그 — 카드 뉴스와 같은 규칙(stockNews: 제목 태그 · 시세 안내 기사는 '시세' — '[특징주] SK하이닉스 주가, 8%대 급등... 120만원 돌파'가 '돌파'로 호재 칸에 가지 않게)
  const retag = (title) => (priceOnly(title) ? { label: '시세', keywords: [] } : tagSentiment(title));
  const list = [];
  for (const x of boot ? [] : prev.items) {
    if (!keep(x)) continue;
    const cs = x.codes.filter((c) => typeof c === 'string' && (!allow || allow.has(c)));
    // 표시는 회차마다 제목으로 다시 매긴다(201차 — 200차 배포 뒤 '국민성장펀드 “삼성전자 쏠림은 과제”…'가 뉴스 목록에서 이미 빠져 다시 오지 않아 3시간 동안 옛 표시(호재·성장)로
    // 남았다 · 카드 뉴스 태그도 제목만으로 매기므로 같은 규칙 · 들어온 시각은 그대로)
    if (cs.length) list.push({ ...x, codes: cs, ...toneOf({ title: x.title, sentiment: retag(x.title) }) });
  }
  const byLink = new Map(), byNorm = new Map();
  const index = (x) => { if (x.link) byLink.set(x.link, x); byNorm.set(feedNorm(x.title), x); };
  list.forEach(index);
  const find = (n) => {
    const hit = (n.link && byLink.get(n.link)) || byNorm.get(feedNorm(n.title));
    if (hit) return hit;
    const cut = cutTitle(n.title);
    return list.find((x) => (cut ? fullerTitle(cut, x.title) || cutTitle(x.title) === cut : !!cutTitle(x.title) && fullerTitle(cutTitle(x.title), n.title))) || null;
  };
  const fields = (n) => ({ title: n.title.trim(), source: String(n.source || ''), link: String(n.link || ''), pubMs: n.pubMs, ...toneOf(n) });
  for (const [code, v] of Object.entries(news && typeof news === 'object' ? news : {})) {
    if (allow && !allow.has(code)) continue;
    for (const n of Array.isArray(v?.items) ? v.items : []) {
      if (!n || typeof n.title !== 'string' || !n.title.trim() || !Number.isFinite(n.pubMs)) continue;
      const had = find(n);
      if (had) {
        if (!had.codes.includes(code)) had.codes.push(code);
        const c = cutTitle(had.title);
        if (c && !cutTitle(n.title) && fullerTitle(c, n.title)) { Object.assign(had, fields(n)); index(had); } // 줄인 제목 → 전체 제목(들어온 시각은 그대로)
        continue;
      }
      if (n.pubMs < now - FEED_MS || n.pubMs > now + 3600e3) continue; // 옛 기사(목록에 다시 들어옴)·시각이 한 시간 넘게 앞선 것
      const x = { codes: [code], ...fields(n), seen: boot ? Math.min(n.pubMs, now) : now };
      list.push(x); index(x);
    }
  }
  // 다른 회사가 대는 기사(221차 — otherDeal)는 걸린 내 종목이 모두 사는 쪽일 때만 중립 — 이번 회차에 종목이 더 붙은 기사까지 회차 끝에 다시 매긴다(names: 종목별 이름 — fetch.mjs)
  if (names) for (const x of list) Object.assign(x, x.codes.every((c) => otherDeal(x.title, names[c])) ? { tone: 'neu', kw: '' } : toneOf({ title: x.title, sentiment: retag(x.title) }));
  list.sort((a, b) => b.seen - a.seen || b.pubMs - a.pubMs || (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));
  return { items: list.slice(0, FEED_MAX) };
}

// ---------- 투자자별 순매매(수급) — 네이버 ----------
// 종목별 외국인/기관/개인 순매수 수량(최근 거래일). 한국 종목만. (해외 IP에서 막히면 null)
// 네이버는 장 마감 후 저녁(실측 20:30 회차쯤)에 그날 확정치를 올린다 → 장중엔 전 거래일 값(date로 구분, 화면·AI에 날짜 표시).
export async function getStockInvestors(item) {
  const code = String(item.code).trim();
  if (!isKRCode(code)) return null;
  try {
    const arr = await http(`https://m.stock.naver.com/api/stock/${code}/trend`, { as: 'json' });
    if (!Array.isArray(arr) || !arr.length) return null;
    const r = arr[0];
    return {
      date: r.bizdate || null,
      foreign: num(r.foreignerPureBuyQuant),
      institution: num(r.organPureBuyQuant),
      individual: num(r.individualPureBuyQuant),
      foreignRatio: r.foreignerHoldRatio || null,
    };
  } catch { return null; }
}

// 지수(코스피/코스닥) 투자자별 순매매(억원). symbol: 'KOSPI' | 'KOSDAQ'
export async function getIndexFlow(symbol) {
  try {
    const r = await http(`https://m.stock.naver.com/api/index/${symbol}/trend`, { as: 'json' });
    return { date: r.bizdate || null, personal: num(r.personalValue), foreign: num(r.foreignValue), institution: num(r.institutionalValue) };
  } catch { return null; }
}

// ---------- 간밤 미국(141차) ----------
// 12/4 사용자 요청 — 간밤 미국에서 어느 업종이 왜 크게 움직였는지 아침에 한눈에(12/3 미국 보안주 급등·비트코인 급락을 대시보드에서 못 봤다: 뉴스를 내 종목 이름으로만
// 찾아서 내 종목 이름이 없는 미국 소식은 모이지 않았다 — 시안 A '표', 아침 10시까지). 업종 대표 ETF의 지난 미국 정규장 등락(야후 차트 — 미국 시세와 같은 무료 경로)과
// 국내 매체가 아침에 낸 '뉴욕증시 마감' 정리 기사(구글 뉴스). codes = 그 업종에 드는 내 보유 종목(화면은 지금 보유한 것만 보여 줌) · 오르내림 예측 아님
export const US_SECTORS = [
  { name: '사이버보안', etf: 'CIBR', codes: ['053800', '042510', '411080', '150900'] },
  { name: '반도체', etf: 'SOXX', codes: ['005930', '000660', '042700', '440110', '222800', '353200', '009150'] },
  { name: '전력망', etf: 'GRID', codes: ['010120', '267260', '298040'] },
  { name: '원전', etf: 'NLR', codes: ['034020', '000720'] },
  { name: '태양광', etf: 'TAN', codes: ['009830', '322000', '010060'] },
  { name: '풍력', etf: 'FAN', codes: ['112610'] },
  { name: '2차전지', etf: 'LIT', codes: ['373220', '006400'] },
  { name: '방산', etf: 'ITA', codes: ['012450', '079550'] },
  { name: '로봇', etf: 'BOTZ', codes: ['277810', '108490', '056080', '090710'] },
  { name: '비트코인', etf: 'BTC-USD', sub: '24시간', h24: true, codes: [] },
  // 한국 증시(189차, 12/9 사용자 요청 '2~5번 다 해줘' — 2번): 미국에 상장된 한국 주식 ETF(iShares MSCI South Korea) — 미국 투자자가 간밤에 한국 주식을 어떻게 사고팔았는지.
  // 달러로 거래돼 원/달러 환율 움직임도 섞인다 · 화면은 업종과 따로 맨 위(kr), 오른쪽 칸은 오늘 코스피 · 업종이 아니라 내 종목(codes)은 없음
  { name: '한국 증시', etf: 'EWY', sub: '달러 기준', kr: true, codes: [] },
];
// 비트코인처럼 24시간 거래되는 것은 야후의 '전날 종가'가 그날 0시(UTC — 한국 09시) 값이라 아침엔 몇 시간치 등락만 나온다(142차 — 12/4 09:55 첫 회차에
// 비트코인 +0.23%, 그날 기사는 '…비트코인 9% 급락') — 1시간 봉으로 지금과 24시간 전 값을 비교한다
async function change24h(symbol) {
  const j = await http(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1h&range=2d`, { as: 'json' });
  const r = j?.chart?.result?.[0], ts = r?.timestamp || [], cl = r?.indicators?.quote?.[0]?.close || [];
  const pts = ts.map((t, i) => [t * 1000, cl[i]]).filter(([t, c]) => Number.isFinite(t) && Number.isFinite(c) && c > 0);
  if (pts.length < 2) throw new Error(`1시간 봉 없음: ${symbol}`);
  const [tl, last] = pts[pts.length - 1];
  const base = [...pts].reverse().find(([t]) => t <= tl - 24 * 3600e3);
  if (!base) throw new Error(`24시간 전 값 없음: ${symbol}`);
  return { changePct: (last / base[1] - 1) * 100, asOf: new Date(tl).toISOString() };
}
// 받는 때 — 국내 평일 06:10~10:00(수능일처럼 늦게 여는 날은 그만큼 늦게까지) · 미국 정규장이 끝난(겨울 06:00·여름 05:00) 뒤라 지난 정규장 등락이 굳어 있다
const KST_DAY = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Seoul', hourCycle: 'h23', weekday: 'short', hour: '2-digit', minute: '2-digit' });
export function overnightDue(now = Date.now()) {
  const p = Object.fromEntries(KST_DAY.formatToParts(new Date(now)).map((x) => [x.type, x.value]));
  const min = +p.hour * 60 + +p.minute, late = krHours(now)[0] - 9 * 60;
  return p.weekday !== 'Sat' && p.weekday !== 'Sun' && min >= 6 * 60 + 10 && min < 10 * 60 + late;
}
// { at, session(미국 날짜 YYYYMMDD), sectors: [{ name, etf, pct, codes }], news: [{ t, link, src, ms }] } · 한 업종도 못 받으면 null(직전 파일 유지)
export async function getOvernight(now = Date.now()) {
  const got = await mapLimit(US_SECTORS, 4, async (s) => {
    try {
      const q = s.h24 ? await change24h(s.etf) : normalize(s.etf, await yahoo(s.etf));
      return Number.isFinite(q.changePct) ? { name: s.name, etf: s.etf, ...(s.sub ? { sub: s.sub } : {}), ...(s.kr ? { kr: true } : {}), pct: Math.round(q.changePct * 100) / 100, codes: s.codes, t: Date.parse(q.asOf) } : null;
    } catch { return null; }
  });
  const sectors = got.filter(Boolean);
  if (!sectors.length) return null;
  const ts = sectors.filter((s) => s.etf !== 'BTC-USD').map((s) => s.t).filter(Number.isFinite);
  const session = ts.length ? ymdIn(Math.max(...ts), 'America/New_York') : null;
  // '뉴욕증시 마감' 정리 기사 — 오늘 05:00(KST) 뒤에 나온 것만(밤사이 장중 기사는 빼고) 최신 3건
  const d = ymdIn(now, 'Asia/Seoul'), from = Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}T05:00:00+09:00`);
  let news = [];
  try { news = (await googleNews('뉴욕증시 마감', true, 1)).filter((it) => Number.isFinite(it.pubMs) && it.pubMs >= from).slice(0, 3).map((it) => ({ t: it.title, link: it.link, src: it.source, ms: it.pubMs })); } catch { /* 기사 없이 업종만 */ }
  return { at: now, session, sectors: sectors.map(({ t, ...s }) => s), news };
}
// 그 종목이 든 업종의 대표 ETF가 간밤 ±3% 넘게 같은 방향으로 움직였으면 그 업종(143차 — 급등락 기록·'왜 움직였나'의 사실 줄, docs/app.js usSectorOf와 같은 기준)
export const US_BIG = 3;
export function usSectorFor(nx, code, pct) {
  if (!nx || !Array.isArray(nx.sectors) || !Number.isFinite(pct) || !pct) return null;
  return nx.sectors.filter((s) => s && Array.isArray(s.codes) && s.codes.includes(code) && Number.isFinite(s.pct) && Math.abs(s.pct) >= US_BIG && Math.sign(s.pct) === Math.sign(pct))
    .sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct))[0] || null;
}

// ---------- 업종 대표 ETF ↔ 내 종목 지난 연동 기록(189차) ----------
// 12/9 사용자 요청('2~5번 다 해줘' — 5번): 업종 대표 ETF가 간밤 크게 움직였을 때 지난번엔 다음 날 내 종목이 어땠는지. 최근 6개월 일봉 종가로 그 ETF가 미국 정규장에서
// ±2% 넘게 움직인 날 수와, 그다음 국내 거래일에 내 종목이 전 거래일 종가보다 같은 쪽으로 움직인(보합은 아님) 날 수를 센다. 미국 날짜 D의 정규장은 국내 D+1 아침에
// 끝나므로 국내 연속 두 거래일 P → K 사이에 낀 미국 정규장(P ≤ D < K)이 딱 하나일 때만 짝짓는다(국내 휴장으로 미국 장이 둘 낀 때·미국 휴장으로 없는 때·봉이 빠진 때는 뺌).
// 국내 오늘 봉(장중엔 덜 참)은 안 쓴다 — 그러면 짝지을 미국 장도 어젯밤 것까지라 미국 쪽 덜 찬 봉은 끼지 않는다. ETF 등락은 간밤 칸처럼 소수 둘째 자리에서 반올림한 값으로 2%와 견준다.
// [ETF +2% 날 중 다음 날 오른 날, ETF +2% 날, ETF −2% 날 중 다음 날 내린 날, ETF −2% 날, 첫 짝의 국내 날짜] · 지난 기록일 뿐 예측 아님
export const CO_TH = 2;
function closesByDay(h, tz, keep) {
  const out = [], d = h && Array.isArray(h.dates) ? h.dates : [], c = h && Array.isArray(h.closes) ? h.closes : [];
  for (let i = 0; i < d.length; i++) {
    const v = Number(c[i]), day = Number.isFinite(d[i]) ? ymdIn(d[i], tz) : '';
    if (!day || !(v > 0) || !keep(day)) continue;
    if (out.length && out[out.length - 1][0] === day) out[out.length - 1][1] = v; // 같은 날 봉이 둘이면 뒤 것
    else if (!out.length || out[out.length - 1][0] < day) out.push([day, v]);
  }
  return out;
}
export function coMoves(us, kr, { th = CO_TH, krToday = '' } = {}) {
  const U = closesByDay(us, 'America/New_York', () => true), K = closesByDay(kr, 'Asia/Seoul', (day) => !krToday || day < krToday);
  const r = [0, 0, 0, 0, ''];
  let j = 0;
  for (let i = 1; i < K.length; i++) {
    const [p, pc] = K[i - 1], [k, kc] = K[i];
    while (j < U.length && U[j][0] < p) j++;
    let n = 0, m = -1;
    for (let x = j; x < U.length && U[x][0] < k; x++) { n++; m = x; }
    if (n !== 1 || m < 1) continue; // 낀 미국 장이 하나가 아니거나 그 장의 앞 봉이 없으면 뺌
    const u = Math.round((U[m][1] / U[m - 1][1] - 1) * 10000) / 100, s = Math.sign(kc - pc);
    if (!r[4]) r[4] = k;
    if (u >= th) { r[1]++; if (s > 0) r[0]++; } else if (u <= -th) { r[3]++; if (s < 0) r[2]++; }
  }
  return r;
}
// 간밤 미국 파일에 지난 연동 기록을 붙인다 — co { ETF: { 종목 코드: coMoves 결과 } }, coTh, coDay(센 국내 날짜) · 한국 증시(EWY)는 코스피(indexhist.json KOSPI).
// ETF 일봉은 국내 하루 한 번만 받는다 — 같은 날 다시 셀 때는 직전 파일 것을 잇고, 그날 새로 든 종목이 있거나 못 받았던 ETF만 다시 · 못 받으면 그 ETF는 빼고 다음 회차에 다시
export async function overnightCo(nx, prev, hist, ix, now = Date.now(), fetchHist = getHistory) {
  if (!nx || !Array.isArray(nx.sectors)) return nx;
  const day = ymdIn(now, 'Asia/Seoul');
  const old = prev && prev.coDay === day && prev.co && typeof prev.co === 'object' ? prev.co : {};
  const co = {};
  for (const s of nx.sectors) {
    const def = US_SECTORS.find((x) => x.etf === (s && s.etf));
    if (!def) continue; // 비트코인(24시간 거래)은 짝지을 내 종목이 없어 아래에서 빠진다
    const src = def.kr ? (ix && ix.KOSPI ? { KOSPI: ix.KOSPI } : {}) : Object.fromEntries(def.codes.filter((c) => hist && hist[c]).map((c) => [c, hist[c]]));
    const keys = Object.keys(src);
    if (!keys.length) continue;
    const o = old[def.etf];
    if (o && keys.every((k) => Array.isArray(o[k]))) { co[def.etf] = Object.fromEntries(keys.map((k) => [k, o[k]])); continue; }
    let us = null;
    try { us = await fetchHist({ code: def.etf, market: 'US' }, '6mo'); } catch { us = null; }
    if (!us) continue;
    co[def.etf] = Object.fromEntries(keys.map((k) => [k, coMoves(us, src[k], { krToday: day })]));
  }
  if (Object.keys(co).length) Object.assign(nx, { co, coTh: CO_TH, coDay: day });
  return nx;
}

// ---------- 무료 AI(Gemini) — 핵심 뉴스/종합 분석 판단 ----------
// GEMINI_API_KEY(저장소 Secret)가 있으면 AI가 핵심을 분석. 없거나 실패하면 null → 헤드라인 폴백.
// 무료 한도는 모델마다 따로이고 하루 수십 회뿐이라(실측), 주 모델과 대체 모델(GEMINI_FALLBACK_MODELS)을 함께 쓰고
// 하루 예산을 장 시간에 맞춰 나눠 쓴다(aibudget.mjs). 2.5는 기존 사용자에게만 열려 있어 막히면 대체 모델만 쓴다.
// 기본 모델은 모두 공식 가격표의 무료 등급("Free of charge", 2026-10-15 확인) Flash-Lite 계열:
//   gemini-2.5-flash-lite · gemini-3.5-flash-lite · gemini-3.1-flash-lite(가장 이른 종료 2027-05-07 — 종료되면 자동 제외)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 일시 오류 재시도 간격(밀리초, 시도마다 배수로 늘어남). 자체 테스트가 실제로 기다리지 않도록 바꿀 수 있게 객체로 둔다.
export const retryTiming = { baseMs: 1500 };
let GEMINI_KEY = '';
let GEMINI_MODELS = [];
// 한 회차 동안의 AI 상태. 키 오류면 모든 모델 공통이라 남은 호출을 바로 건너뛴다.
// skipped: 시간 배분상 아껴 두느라 부르지 않은 횟수(화면에 'AI 대기'로 표시)
const ai = { disabled: '', calls: 0, ok: 0, failures: 0, skipped: 0, lastModel: null };
// 이번 회차 예산(fetch.mjs가 status.json 기록을 이어받아 설정). 없으면 제한 없이 돌고 모델 사용 가능 여부만 추적한다.
let budget = null;
// 이번 회차에만 빼 둘 모델 — 분당 한도(재시도로도 안 풀린 429), 그리고 예산 없이 돌 때의 사용 불가·한도 소진
let runOut = {};

// 회차 시작 시 상태 초기화(설정 재로딩·캐시 비움). Action은 매 회차 새 프로세스라 영향이 없고,
// 한 프로세스에서 여러 번 실행하는 자체 테스트가 서로 섞이지 않게 해 준다.
export function resetState() {
  cache.clear();
  krSuffix.clear();
  GEMINI_KEY = process.env.GEMINI_API_KEY || '';
  const primary = (process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite').trim();
  const fallbacks = String(process.env.GEMINI_FALLBACK_MODELS ?? 'gemini-3.5-flash-lite,gemini-3.1-flash-lite').split(',');
  GEMINI_MODELS = [...new Set([primary, ...fallbacks].map((s) => s.trim()).filter(Boolean))];
  Object.assign(ai, { disabled: '', calls: 0, ok: 0, failures: 0, skipped: 0, lastModel: null });
  budget = null;
  runOut = {};
  FULL_TITLES.clear(); // 찾아 둔 제목은 회차마다 새로(186차 — 봇은 직전 news.json으로 다시 채운다)
}
resetState();

export function setAiBudget(b) { budget = b; }
export const aiModels = () => [...GEMINI_MODELS];
// 그날(예산) + 이번 회차에 빠진 모델을 합쳐, 덜 쓴 모델부터 고른다. 남은 모델이 없으면 null.
const outNow = () => ({ ...(budget ? budget.out : {}), ...runOut });
const nextModel = () => pickModel({ used: budget ? budget.used : {}, out: outNow() }, GEMINI_MODELS);
// 사용 불가·일일 한도 소진은 그날 하루 뺀다(예산 기록에 남아 다음 회차도 건너뜀). 예산이 없으면 이번 회차만.
const markOut = (model, why) => { if (budget) budget.out[model] = why; else runOut[model] = why; };
// 지금 AI를 부를 수 있나 — 'go' | 'off'(키 없음·이번 회차 중지·쓸 모델 없음) | 'wait'(시간 배분상 보류). 예산이 없으면 제한 없음.
// ahead: 시간 배분보다 앞당겨 쓸 수 있는 횟수(85차 — 애프터마켓 이유만 2, 나머지는 0)
export function aiGate(ahead = 0) {
  if (!GEMINI_KEY || ai.disabled || !nextModel()) return 'off';
  return !budget || allowance(budget, GEMINI_MODELS, ahead) > 0 ? 'go' : 'wait';
}
// 지금 더 부를 수 있는 횟수(시간 배분 몫) — 한 줄 진단을 묶을지 정할 때(60차). 부를 수 없으면 0, 예산이 없으면 제한 없음
export function aiRoom(ahead = 0) { return aiGate(ahead) !== 'go' ? 0 : budget ? allowance(budget, GEMINI_MODELS, ahead) : Infinity; }
// 시간 배분상 이번엔 부르지 않았음을 기록(호출부가 aiGate로 직접 판단해 건너뛸 때 — 화면에 '순서 대기'로 보인다)
export function noteAiSkipped() { ai.skipped++; }
export function aiStatus() {
  return { enabled: !!GEMINI_KEY, model: ai.lastModel, disabled: ai.disabled, calls: ai.calls, ok: ai.ok, failures: ai.failures, skipped: ai.skipped };
}

// 모델 1개에 요청. 429·503·500·타임아웃은 백오프 재시도, 나머지는 원인을 분류해 돌려준다.
async function geminiCall(model, prompt, retries) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 20000);
    try {
      ai.calls++;
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': GEMINI_KEY },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
        }),
      });
      clearTimeout(timer);
      if (res.ok) {
        const j = await res.json();
        const txt = j?.candidates?.[0]?.content?.parts?.[0]?.text;
        if (!txt) return { kind: 'empty' };
        try { return { kind: 'ok', json: JSON.parse(txt) }; } catch { return { kind: 'parse' }; }
      }
      const body = await res.text().catch(() => '');
      if (res.status === 404 || (res.status === 400 && /not found|not supported|no longer available|not available/i.test(body))) return { kind: 'model' };
      if (res.status === 401 || res.status === 403 || (res.status === 400 && /api[ _]?key|permission/i.test(body))) return { kind: 'auth' };
      // 한도가 아예 0("limit: 0") = 이 프로젝트의 무료 등급에서 쓸 수 없는 모델 — 사용 불가로 보고 그날 뺀다
      // (분당 한도로 오인해 회차마다 재시도를 되풀이하지 않게)
      if (res.status === 429 && /\blimit:\s*0\b/i.test(body)) return { kind: 'model' };
      // 일일 한도 소진(…PerDay…)은 기다려도 안 풀린다 — 재시도 없이 바로 알린다. 분당 한도(429)만 재시도.
      if (res.status === 429 && /per ?day|daily/i.test(body)) return { kind: 'quota' };
      if ((res.status === 429 || res.status === 503 || res.status === 500) && attempt < retries) { await sleep(retryTiming.baseMs * (attempt + 1)); continue; }
      return { kind: res.status === 429 ? 'rate' : 'http', status: res.status };
    } catch (e) {
      clearTimeout(timer);
      if (attempt < retries && e.name === 'AbortError') { await sleep(retryTiming.baseMs); continue; }
      console.error('    Gemini 실패:', e.message);
      return { kind: 'network' };
    }
  }
  return { kind: 'http' };
}

// 모델 고르기(예산·가용성) → 호출. 성공하면 { json, model }, 아니면 null(호출부가 기존 분석을 유지).
//  · 사용 불가·일일 한도 소진 → 그 모델은 그날 빼고, 같은 요청을 다른 모델로 다시 시도
//  · 분당 한도(재시도로도 안 풀린 429) → 그 모델은 이번 회차만 빼고 다른 모델로 다시 시도
//  · 시간 배분상 지금은 아껴 둘 차례 → 호출하지 않음 · 키 오류 → 이번 회차 AI 중지 · 일시 오류 → 이 요청만 실패
async function geminiJSON(prompt, { retries = 2, ahead = 0 } = {}) {
  if (!GEMINI_KEY || ai.disabled) return null;
  for (;;) {
    const model = nextModel();
    if (!model) { // 쓸 모델이 하나도 없음 — 전부 '사용 불가'면 설정 문제, 아니면 한도 소진
      const outs = Object.values(outNow());
      ai.disabled = outs.length && outs.every((w) => w === 'unavailable') ? 'no-model' : 'quota';
      console.error(`    사용 가능한 Gemini 모델 없음(${ai.disabled}) — 이번 회차 AI 중지, 기존 분석 유지`);
      return null;
    }
    if (aiGate(ahead) === 'wait') { ai.skipped++; return null; }
    const r = await geminiCall(model, prompt, retries);
    if (r.kind === 'ok') {
      ai.ok++;
      ai.lastModel = model;
      if (budget) budget.used[model] = (budget.used[model] || 0) + 1;
      return { json: r.json, model };
    }
    if (r.kind === 'model') { console.warn(`    Gemini 모델 사용 불가(${model}) — 오늘은 다른 모델 사용`); markOut(model, 'unavailable'); continue; }
    if (r.kind === 'quota') { console.warn(`    Gemini 일일 한도 소진(${model}) — 오늘은 다른 모델 사용`); markOut(model, 'quota'); continue; }
    if (r.kind === 'rate') { console.warn(`    Gemini 분당 한도 초과(${model}) — 이번 회차는 다른 모델 사용`); runOut[model] = 'rate'; continue; }
    if (r.kind === 'auth') { ai.disabled = 'auth'; console.error('    Gemini 인증 오류 — 키 확인 필요, 이번 회차 AI 중지'); return null; }
    ai.failures++;
    if (r.kind !== 'network') console.error(`    Gemini 응답 오류(${r.status || r.kind})`);
    return null;
  }
}

// AI 입력의 기사 날짜 — 그 시장 현지 날짜 '[월/일] 제목'(30차). 발행 시각을 모르면 제목만
const ymdIn = (ms, timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms).replace(/-/g, '');
const mdOf = (ymd) => `${+ymd.slice(4, 6)}/${+ymd.slice(6, 8)}`;
const datedTitle = (h, timeZone) => `${Number.isFinite(h && h.pubMs) ? `[${mdOf(ymdIn(h.pubMs, timeZone))}] ` : ''}${h.title}`;

// 헤드라인 목록을 주고 "오늘 가장 가치 있는 핵심 뉴스 1~3개 + 한 줄 요약"을 JSON으로 받는다.
// 이틀치 기사라 제목 앞에 기사 날짜(한국 날짜)를 붙인다 — 어제 기사를 오늘 원인으로 고르지 않게(30차)
// open: 국내 장중인지(67차 — 장중이면 '지금 …% 보합 중'·'마감' 금지. 11/13 12:10 코스피 -0.35%에 '…코스피가 보합 마감했습니다'를 어제 마감 기사로 썼다)
// 보합은 ±0.5% 안쪽만(93차) — ±0.5~1%는 '상승'·'하락'(검색어·화면 머리의 ±1% 구간은 그대로). 11/19 15:50 코스피 +0.8%를 '지금 0.8x%로 보합 중'으로 넘겨
// '외국인·기관 매도세에 하락했으나 기관 매수에 보합권 회복'(14:07 '…보합권 회복 [장중시황]' 기사 그대로)이 됐다 — 기사 시점의 등락을 옮겨 쓰지 말라는 지시도 붙인다
export const coreDir = (pct) => (pct <= -1 ? '급락' : pct >= 1 ? '급등' : pct <= -0.5 ? '하락' : pct >= 0.5 ? '상승' : '보합');
// 150차 — fresh: 앞선 판단(since) 뒤에 새로 나온 원인 기사(지수가 크게 움직이는 중 다시 부를 때) — 몇 번 기사인지 알려 핵심 이유에 넣게 · ahead: 한도 앞당김(그때만 2)
export async function aiCoreNews(name, changePct, headlines, now = Date.now(), open = false, { ahead = 0, fresh = null, since = null } = {}) {
  if (!GEMINI_KEY || !headlines || !headlines.length) return null;
  const dir = coreDir(changePct);
  const list = headlines.map((h, i) => `${i + 1}. ${datedTitle(h, 'Asia/Seoul')}${h.source ? ` (${h.source})` : ''}`).join('\n');
  const fi = fresh ? headlines.indexOf(fresh) + 1 : 0, hmK = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(11, 16);
  const prompt =
    `너는 한국 증시 애널리스트다. 오늘(${mdOf(ymdIn(now, 'Asia/Seoul'))}${open ? ' 장중' : ''}) ${name}이(가) ${open ? `지금 ${changePct.toFixed(2)}%로 ${dir} 중이다` : `${changePct.toFixed(2)}% ${dir}했다`}.\n` +
    (open ? `아직 장중이다 — '마감'·'마감했다'로 쓰지 말고, 지난 장 마감 기사는 오늘 움직임과 이어질 때만 고를 것.\n` : '') +
    `기사 속 지수 등락(보합권·하락 전환·반등 등)은 기사를 쓴 때의 것이라 지금과 다를 수 있다 — 옮겨 쓰지 말고 지금 등락(${changePct.toFixed(2)}% ${dir})에 맞춰 써라.\n` +
    `아래 뉴스 제목 중 오늘 이 움직임을 설명하는, 투자자에게 가장 가치 있고 핵심적인 것만 1~3개 골라라.\n` +
    `제목 앞 [월/일]은 기사 날짜다 — 오늘 기사를 먼저 보고, 지난 기사는 오늘까지 이어진 원인일 때만 고른다.\n` +
    `광고·홍보·중복·단순 시황중계·무관한 것은 제외하고, 실제 원인/재료가 되는 것만 고른다.\n` +
    causeRuleFor(list) + // 사이드카·서킷브레이커는 원인 아님(211차 — 기사 제목에 그 말이 있을 때)
    (fi && Number.isFinite(since) ? `${fi}번 기사는 앞선 판단(${hmK(since)}) 뒤에 새로 나온, 원인을 담은 기사다 — 오늘 이 움직임과 이어지면 핵심 이유에 넣어라.\n` : '') +
    `반드시 이 JSON만 출력: {"summary":"오늘 ${name} ${dir} 핵심 이유 한 문장(한국어, 45자 내외)","items":[{"index":뉴스번호,"why":"왜 핵심인지 한 줄(한국어)"}]}\n\n` +
    `뉴스 목록:\n${list}`;
  const r = await geminiJSON(prompt, { ahead });
  const parsed = r?.json;
  if (!parsed || !Array.isArray(parsed.items)) return null;
  const items = parsed.items
    .map((it) => { const h = headlines[(parseInt(it.index, 10) || 0) - 1]; return h ? { title: h.title, source: h.source, time: h.time, link: h.link, why: String(it.why || '') } : null; })
    .filter(Boolean).slice(0, 3);
  if (!items.length) return null;
  const bad = inventedEvent([parsed.summary, ...items.map((x) => x.why)].join(' '), prompt); // 입력에 없는 큰 사건(154차)
  if (bad) { console.log(`    ${name} AI 핵심 버림 — 입력에 없는 '${bad}': ${parsed.summary}`); return null; }
  return { summary: String(parsed.summary || ''), items, model: r.model };
}

// 보유 종목 ±이 임계치 이상 변동 시, 뉴스만이 아니라 수급·추세·시세를 종합해 "왜 오르내리는지" 분석.
export const STOCK_ANALYSIS_THRESHOLD = 2;
// 등락 폭에 맞는 말·막연한 말 금지(57차 — 11/11 TSMC +2.02%를 '급등', 근거 기사 없이 '저가 매수세 유입'·'투자 심리 개선'으로 채운 진단이 많았다).
// 종합분석과 한 줄 진단 묶음(60차)이 같이 쓴다
// 64차 — '재료가 보이지 않으면' 조건을 빼 늘 금지('시장 반등에 따른 저가 매수세 유입'처럼 시장 흐름을 붙여 쓰던 것), 근거 예시에서 수급을 뺌
// (장중 수급은 전날 확정치인데 '시장 흐름·수급처럼'이 수급을 오늘 원인으로 쓰게 부추겼다)
// 66차 — '차익 실현 매물 출회'(내린 날의 '저가 매수세')도 같은 상투어(64차 뒤 새 진단 5건 중 2건)
// 시장 조치는 입력에 적힌 것만(114차 — 사이드카만 난 날 '코스피 서킷브레이커급 폭락'·'서킷브레이커 수준의 급락'·'서킷브레이커 동반 급락')
const CB_RULE = "시장 조치(서킷브레이커·사이드카)는 위 '시장'에 적힌 것만 쓸 것 — 적혀 있지 않은 서킷브레이커를 쓰거나 '서킷브레이커급'처럼 부풀리지 말 것.\n";
// 시장 조치는 원인이 아니다(211차 — 12/11 코스피 -4% 날(09:04 매도 사이드카) 지수 핵심 이유의 근거 줄이 '미국 AI 투자 우려와 매도 사이드카 발동이 급락의 직접적 원인으로 제시됨',
// 종목 진단이 '코스피 매도 사이드카 발동에 따른 시장 패닉과 …로 급락'(삼성전자)·'코스피 급락 및 매도 사이드카 발동에 따른 약세'(현대차)였다 — 사이드카·서킷브레이커는 지수가
// 크게 움직인 뒤 거래소가 거는 매매 정지 장치라 움직임의 결과다). 입력(시장 줄·기사 제목)에 그 말이 있을 때만 붙인다 — 종합분석·한 줄 진단 묶음·지수 핵심 이유
const MA_WORD_RE = /사이드카|서킷\s?브레이커/;
const CAUSE_RULE = "사이드카·서킷브레이커는 지수가 크게 움직인 뒤 거래소가 거는 매매 정지 장치(움직임의 결과)다 — 급락·급등의 원인·이유로 쓰지 말 것('사이드카 발동에 따른 투매'·'사이드카 발동이 급락의 원인' 같은 말 금지). 원인은 기사에 나온 재료(해외 증시·금리·실적 등)로 써라.\n";
export const causeRuleFor = (text) => (MA_WORD_RE.test(String(text ?? '')) ? CAUSE_RULE : '');
// 이미 만든 진단도 거른다(216차 — 211차 지시 전에 만든 12/11 진단 '코스피 매도 사이드카 발동에 따른 시장 패닉과 …로 급락'(삼성전자 11:55)·'코스피 급락 및 매도 사이드카
// 발동에 따른 약세'(현대차 12:10)가 오후에도 카드에 남아 그날 급등락 기록이 될 참이었고, 지시 뒤 14:00 HD현대일렉트릭 진단도 요인 줄에 '…매도 사이드카 발동에 따른 시장 전체의
// 하락 압력'). 사이드카·서킷브레이커(발동·발령) 바로 뒤에 원인 말('에 따른'·'으로 인한'·'여파'·'영향'·'탓'·'때문'·'으로 급락' 등)이 붙으면 원인으로 쓴 것 — '사이드카 발동 등
// 시장 급락과 …'(시장 급락의 예)·'사이드카 발동 속'·'발동과 함께'·'시장 충격으로 인한 매도 사이드카 발동'(결과로 씀)·'사이드카 발동에 따른 프로그램 매도 호가 정지'(장치 설명)는 아님
export const MA_CAUSE_RE = /(?:사이드카|서킷\s?브레이커)(?:\s?(?:발동|발령))?(?:\s?등)?(?:\s?(?:에\s?따[른라]|(?:으)?로\s?인[한해])(?!\s?(?:프로그램|매매|거래|호가))|의?\s?(?:여파|영향|탓|때문)|(?:으)?로\s?(?:[\d.,]+%대?\s?)?(?:급락|하락|약세|급등|상승|강세|폭락|폭등|동반|투매|낙폭))/;
const TONE_RULE = "등락 폭에 맞는 말을 써라 — ±5% 안쪽은 '상승·하락'(또는 강세·약세), 5%를 넘을 때만 '급등·급락'. '저가 매수세 유입'·'차익 실현 매물 출회'·'투자 심리 개선' 같은 막연한 말로 채우지 말고, 뉴스·공시·시장 흐름처럼 위에서 확인되는 사실을 근거로 써라.";
// 진단 끝말을 등락 폭에 맞춘다(86차) — 위 지시가 있어도 5% 안쪽 움직임을 '…로 급등'처럼 끝맺는 진단이 나온다(11/18 엔비디아 애프터 +4.57% '…가이던스 제시로 급등'·
// 안랩 +4.12% '…기대감에 안랩 급등'). 끝의 '급등(세)'·'급락(세)'만 '상승(세)'·'하락(세)'으로 — 가운데의 '단기 급등에 따른 하락' 같은 말은 그대로. 저장할 때 쓴다(fetch.mjs)
// 진단 끝 방향(96차) — 마지막 오름·내림 말(끝나는 자리가 가장 뒤인 것). 'AI 간단' 묶음이 가끔 그날 방향과 반대로 끝맺었다(11/12~11/20 진단 486건 중 5건, 모두
// 한 줄 진단 묶음 — 11/18 삼성E&A -6%에 '…경쟁력 부각에 급등'·11/20 안랩 -5%에 '미국 보안주 강세에 동반 상승 기대감으로 관심 집중'). 저장할 때 그때 등락과
// 반대면 버린다(fetch.mjs — 다음 회차에 다시). '상승분 반납'·'반등 실패'는 내림, '하락분 만회'는 오름, 환율 강세·약세와 '상향·하향 조정'은 방향 아님
const HEAD_UP = /상승|급등|(?<!(?:원화|달러|엔화|유로)\s?)강세|강보합|반등|오름|올라|올랐|껑충|치솟|뛰었|랠리|들썩|신고가|상한가|하락분\s?(?:을\s?)?(?:만회|회복)/g;
const HEAD_DOWN = /하락|급락|(?<!(?:원화|달러|엔화|유로)\s?)약세|약보합|내림|내려|내렸|떨어|밀려|밀린|(?<!(?:상향|하향)\s?)조정|폭락|붕괴|추락|털썩|주저앉|하한가|신저가|상승분\s?(?:을\s?)?반납|반등\s?(?:에\s?)?(?:실패|무산)/g;
export function headDir(h) {
  const s = String(h ?? '');
  let end = -1, dir = 0;
  for (const [re, d] of [[HEAD_UP, 1], [HEAD_DOWN, -1]]) { re.lastIndex = 0; for (let m = re.exec(s); m; m = re.exec(s)) if (m.index + m[0].length > end) { end = m.index + m[0].length; dir = d; } }
  return dir;
}
export const againstMove = (h, pct) => Number.isFinite(pct) && pct !== 0 && headDir(h) === -Math.sign(pct);
// 문장 끝은 뗀다(112차 — 74차 지시에도 11/25 엔비디아 애프터마켓 진단이 '월가 목표주가 하향 조정에 하락 마감했다'로 와 하루 종일 '왜 움직였나'에 떠 있었다):
// '…했다·했습니다'·'…되었습니다·됐다'·'…하고/되고 있습니다'·'…입니다'와 '…를 보였습니다·보이고 있습니다'(그 앞 '를'까지). '…하지 못했다'·'…위축시켰습니다'처럼
// 떼면 말이 안 되는 끝은 그대로(10/20~11/25 급등락 기록의 AI 진단 572건 중 문장 끝 158건 — 144건을 뗌, 14건은 그대로)
// 114차 — '서킷브레이커급'·'서킷브레이커 수준의'·'서킷브레이커 동반' 같은 부풀린 말도 뗀다(11/20·11/23·11/25 사이드카만 난 날 진단 3건 — 예: SK하이닉스 '코스피 서킷브레이커급 폭락과 …',
// 그날 시장 조치는 매도 사이드카뿐 · 10/27~11/25 기록에 서킷브레이커는 없었다). '서킷브레이커 발동'처럼 조치를 말하는 글은 그대로
export const plainEnd = (h) => String(h ?? '').replace(/서킷\s?브레이커(?:급|\s?수준(?:의|으로))\s*/g, '').replace(/서킷\s?브레이커\s+(?=동반\s)/g, '')
  .replace(/\s*[을를]\s?보(?:였|이고\s?있)(?:습니다|다)\.?$/, '')
  .replace(/(?<=[가-힣])(?<!못)(?:(?:했|하였|되었|됐)(?:습니다|다)|(?:하|되)고\s?있(?:습니다|다)|입니다)\.?$/, '');
// 크게 움직였는데(±3% 이상) 끝 방향 말 바로 앞에 '소폭·완만한·다소·약간'이 붙었으면 뗀다(118차 — 11/27 샌즈랩 +9.48%에 '…뚜렷한 개별 재료 없이 완만한 상승'·
// 11/03·11/06 플러그파워 +7.25%·+7.41%에 '…저가 매수세가 유입되며 소폭 반등' — 10/27~11/27 종합분석 기록 중 ±3% 넘은 날은 이 3건). '시장 대비 낙폭은 제한적'처럼
// 끝 방향 말 앞이 아니거나 ±3% 안쪽('소폭 하락' -2.25%)이면 그대로 · 화면 지난 급등락도 그날 등락으로(docs/app.js calmEnd와 같음)
export const SMALL_TAIL_RE = /(?:소폭|완만한|완만하게|다소|약간)\s*(?=(?:상승|하락|반등|반락|조정|강세|약세)세?$)/;
export const calmEnd = (h, pct) => (Math.abs(pct) >= 3 ? plainEnd(h).replace(SMALL_TAIL_RE, '') : plainEnd(h));
export function toneTail(h, pct) {
  const s = calmEnd(h, pct);
  // 끝 'N%대 급락'의 숫자도 지금 등락의 정수 자리로(101차 — 11/20 SK텔레콤 -13.09%에 '…재료 소진 심리가 겹치며 12%대 급락') · 지수·'장중'·'한때' 뒤 숫자·소수·1% 안쪽은 그대로
  const t = Math.abs(pct) >= 1 ? s.replace(/(?<!(?:코스피|코스닥|나스닥|지수|장중|한때)\s?)(?<![\d.])\d{1,2}%대(\s*(?:급등|급락|상승|하락|강세|약세)세?)$/, (m, tail) => `${Math.floor(Math.abs(pct))}%대${tail}`) : s;
  return Math.abs(pct) < 5 ? t.replace(/급(등|락)(세)?$/, (m, a, b) => (a === '등' ? '상승' : '하락') + (b || '')) : t;
}
// AI '뚜렷한 재료 없이 시장 흐름 따라'인데 같은 시장 지수와 맞지 않으면(158차 — 급등락 기록, 화면 '왜 움직였나'의 127·157차 aiNoCause와 같음 · 자체 테스트가 비교):
// 지수가 1% 넘게 같은 방향인 날 지수보다 3%p 넘게 더 움직였거나, 그 밖의 날 시장 말(시장·지수·코스피…)로 따라갔다는데 지수가 보합(±0.5% 안)·반대이거나
// 3%p 넘게 더 움직였으면 그 말 대신 지수와 견준 사실 줄(noCauseLine) · 업종·테마를 함께 말하면 그대로. ix — 같은 시장 지수 { name, pct }
export const AI_NOCAUSE_RE = /(?:뚜렷한|특별한|별다른|개별)\s*(?:개별\s*)?(?:재료|호재|악재|이유|모멘텀|소식)\s*(?:없이|없는|부재)/;
export const AI_FOLLOW_RE = /동조|동반|편승|연동|흐름\s*(?:에\s*)?(?:따라|맞춰)/;
export const AI_MKT_RE = /시장|지수|증시|코스피|코스닥|나스닥|S&P|다우/, AI_PEER_RE = /업종|섹터|테마|업황|관련주|동종/;
export function aiNoCauseOf(text, pct, ix) {
  const t = String(text ?? '');
  if (!ix || !Number.isFinite(ix.pct) || !Number.isFinite(pct) || !AI_NOCAUSE_RE.test(t) || !AI_FOLLOW_RE.test(t)) return false;
  const diff = Math.round((pct - ix.pct) * 100) / 100, same = Math.abs(ix.pct) >= 1 && Math.sign(pct) === Math.sign(ix.pct);
  return same ? Math.sign(diff) === Math.sign(pct) && Math.abs(diff) >= 3
    : AI_MKT_RE.test(t) && !AI_PEER_RE.test(t) && (Math.abs(ix.pct) < 0.5 || Math.sign(ix.pct) !== Math.sign(pct) || Math.abs(diff) >= 3);
}
// 그때 이유 — 지수와 같은 방향(보합 포함)이면 '코스피 -0.07%보다 2.20%p 더 하락', 반대면 '코스피 +0.84%와 달리 하락' + ' — 종목만의 이유 기사 없음(AI도 뚜렷한 재료 못 찾음)'
export function noCauseLine(pct, ix) {
  const sg = (p) => `${p >= 0 ? '+' : ''}${p.toFixed(2)}%`, diff = Math.round((pct - ix.pct) * 100) / 100;
  return `${ix.name} ${sg(ix.pct)}${Math.sign(ix.pct) === Math.sign(pct) ? `보다 ${Math.abs(diff).toFixed(2)}%p 더` : '와 달리'} ${pct > 0 ? '상승' : '하락'} — 종목만의 이유 기사 없음(AI도 뚜렷한 재료 못 찾음)`;
}
// 시세의 장 상태 → AI 입력의 말(61차 한 줄 진단·66차 종합분석) — 장중 종목에 '마감했다'고 쓰지 않게
const STATE_KO = { OPEN: '장중', CLOSE: '장 마감', PREOPEN: '개장 전' };
// 배경지식 금지(70차, 종합분석·한 줄 진단) — 위에 없는 사건을 모델이 아는 지난 일로 채우지 않게. 지금 연·월을 밝혀 배경지식이 지금과 다를 수 있음을 알린다
// (11/13 HD현대에너지솔루션 '트럼프 당선 이후 신재생에너지 정책 불확실성'(뉴스·공시 없음) · 11/09 안랩 '정치 테마주로서의 강한 모멘텀' · 11/07 플러그파워 '대선 이후 위험자산 선호')
const outsideRule = (now) => { const d = new Date(now + 9 * 3600e3); return `위에 없는 사건·소식(선거·정권·정책 변화·실적·테마 등)을 배경지식으로 끌어와 원인으로 쓰지 말 것 — 네가 아는 일은 지금(${d.getUTCFullYear()}년 ${d.getUTCMonth() + 1}월)과 다를 수 있다.`; };

// 154차 — 입력(지시문)에 없는 큰 사건(계엄·탄핵·쿠데타·내란·전쟁·테러·교전·폭격·공습·침공)을 쓴 AI 결과는 버린다(다음 회차에 다시 · 종합분석·한 줄 진단·
// 지수 AI 핵심·애프터마켓 이유·큰 소식). 배경지식 금지(위 70차) 지시에도 12/4 16:00 LS ELECTRIC -9.48%·16:10 SK하이닉스 -6.28% 종합분석이 '비상계엄 선포에 따른
// 코스피 급락…'이었다 — 그날 기사·공시·시장 줄 어디에도 '계엄'이 없었다(2024년 12월 3일 계엄을 날짜로 끌어온 것). 6월 이후 AI 결과에 이런 말이 나온 9번 중
// 6번은 입력 제목에 그 말이 있어 그대로('이란 전쟁 우려에…' 등) · '무역·관세·환율·통화·가격·기술·반도체·칩·AI·패권·수주·인재·요금 전쟁'은 경쟁을 빗댄 말이라 아님
export const BIG_EVENT_RE = /계엄|탄핵|쿠데타|내란|(?<!(?:무역|관세|환율|통화|가격|기술|반도체|칩|AI|패권|수주|인재|요금)\s?)전쟁|테러|교전|폭격|공습|침공/g;
export function inventedEvent(text, prompt) {
  const src = String(prompt ?? '');
  return (String(text ?? '').match(BIG_EVENT_RE) || []).find((w) => !src.includes(w)) || null;
}

// 과거 일봉에서 기간별 등락·고점대비 위치를 뽑아 분석 입력으로 쓴다.
// 6개월 종가에 지금 가격을 끝값으로(44차, docs/app.js liveSeries와 같은 규칙) — 그날 봉이 있으면 바꾸고 없으면 덧붙임. 개장 전·첫 체결 전·날짜를 모르면 그대로
export function liveCloses(history, quote) {
  const c = history && Array.isArray(history.closes) ? history.closes : null;
  if (!c || !c.length) return c;
  const d = Array.isArray(history.dates) && history.dates.length === c.length ? history.dates : null;
  const at = +new Date(quote && quote.asOf);
  const kr = !!quote && (quote.market || (quote.currency === 'KRW' ? 'KR' : 'US')) === 'KR';
  const pending = kr && quote.marketStatus === 'OPEN' && !(quote.volume > 0) && !quote.halt;
  if (!quote || quote.ok === false || !(quote.price > 0) || !d || !Number.isFinite(at) || quote.marketStatus === 'PREOPEN' || pending) return c;
  const tz = kr ? 'Asia/Seoul' : 'America/New_York';
  const day = ymdIn(at, tz), lastDay = ymdIn(d[d.length - 1], tz);
  if (lastDay > day) return c;
  return [...c.slice(0, lastDay === day ? c.length - 1 : c.length), quote.price];
}
export function historyStats(history, quote = null) {
  const c = liveCloses(history, quote);
  if (!Array.isArray(c) || c.length < 2) return null;
  const last = c[c.length - 1];
  const ret = (n) => { const i = c.length - 1 - n; return i >= 0 && c[i] ? ((last - c[i]) / c[i]) * 100 : null; };
  const hi = Math.max(...c);
  return { w1: ret(5), m1: ret(21), m3: ret(63), fromHigh: hi ? ((last - hi) / hi) * 100 : null };
}

// 종합분석 지시문 판(69차) — 지시문을 크게 고치면 올린다. 판이 다른 예전 진단은 입력(sig)이 같아도·장 밖이어도 다시 만든다(fetch.mjs reusable —
// 차례는 평소대로: 그날 진단 없음 → 한 줄 진단 → 재분석). 2 = 64·66차(전날 수급을 오늘 원인으로 안 씀·막연한 말·장중 '마감'), 판이 없으면 그 전
// (11/13 64차 전에 만든 '기관 매수세 유입으로 상승' 같은 진단이 입력이 그대로면 계속 쓰이고 마감 뒤엔 그대로 굳어 '지난 급등락' 기록에도 남았다)
// 3 = 70차(배경지식 금지·그 종목 재료 없는 날·시세 안내 기사 뺌 — 11/13 '트럼프 당선 이후…'·'실적 부진 우려'가 그날 기록에 굳지 않게)
//     74차 진단 짧은 끝맺음도 3(70차 배포 뒤 판 3 진단이 하나도 만들어지기 전에 배포 — 다시 분석할 땐 늘 그때 지시문을 쓴다)
export const ANALYSIS_PV = 3;
// 자회사 공시(181차) — '유상증자결정(종속회사의주요경영사항)'은 그 종목이 아니라 자회사(종속회사)의 증자다. AI 입력엔 '[증자·사채] 유상증자결정(종속회사의주요경영사항)'으로
// 들어가 12/9 삼성전자(-2.41%) 한 줄 진단이 '모덱서스 인수 결정에도 불구하고 유상증자 등 공시 영향으로 하락'이었다(그날 삼성전자 공시 3건 중 자체 공시는
// '타법인주식및출자증권취득결정' 1건 — 오늘 공시는 앞 2건만 넣어 자회사 공시 2건에 밀려 빠졌다). AI에겐 '[자회사 공시] 유상증자결정 — 이 회사가 아니라 자회사(종속회사)의 일'로 적고
// 그 종목 자체 공시를 먼저 넣는다
export const SUB_DISC_RE = /\((?:종속회사|자회사)의\s?주요\s?경영사항\)/; // 띄어 쓴 '(자회사의 주요경영사항)'도(199차 — 12/10 공시 파일 4건)
export const discForAi = (d) => (SUB_DISC_RE.test(d.title) ? `[자회사 공시] ${d.title.replace(SUB_DISC_RE, '')} — 이 회사가 아니라 자회사(종속회사)의 일` : `[${d.tag || '기타'}] ${d.title}`);
const ownDiscFirst = (l) => [...l.filter((d) => !SUB_DISC_RE.test(d.title)), ...l.filter((d) => SUB_DISC_RE.test(d.title))];
// AI가 자회사 공시의 증자·감자를 그 종목 일로 쓴 것(181차) — 결과에 증자(유증)·감자가 있는데 '자회사·종속'이라는 말이 없고, 입력(자회사 공시 마디를 뺀)에
// 그 말이 없으면 그 말('증자'·'감자')을 돌려준다. 입력에 그 종목 자체의 증자 공시·기사가 있으면 그대로
export function subMisread(text, src) {
  const t = String(text ?? ''), own = String(src ?? '').replace(/\[자회사 공시\][^/\n]*/g, '');
  if (/자회사|종속/.test(t)) return null;
  if (/증자|유증/.test(t) && !/증자|유증/.test(own)) return '증자';
  if (/감자/.test(t) && !/감자/.test(own)) return '감자';
  return null;
}
// 뉴스·수급·추세·시세를 모두 넘겨 Gemini가 "오늘 왜 이렇게 움직이는지"를 종합 분석. 키 없거나 실패 시 null.
export async function aiStockAnalysis({ quote, news, flow, history, disclosures, schedule, market = null, now = Date.now() }) {
  if (!GEMINI_KEY || !quote) return null;
  const name = quote.name || quote.code;
  const pct = quote.changePct ?? 0;
  const dir = pct < 0 ? '하락' : pct > 0 ? '상승' : '보합';
  // 미국 종목은 '미국 증시' 관점으로, 가격은 달러 소수 둘째 자리까지. 투자자별 수급은 국내 종목만 있다.
  const us = quote.market === 'US' || quote.currency === 'USD';
  const money = (v) => (v == null ? 'N/A' : us ? `$${Number(v).toFixed(2)}` : `${Math.round(v).toLocaleString('ko-KR')}원`);
  const p = (v) => v == null ? 'N/A' : `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
  const n = (v) => v == null ? 'N/A' : `${v >= 0 ? '+' : ''}${Math.round(v).toLocaleString('ko-KR')}`;
  const st = historyStats(history, quote); // 끝값은 지금 가격(44차 — 오늘 등락과 같은 기준)
  // 기사 날짜(그 시장 현지 날짜)와 등락이 난 거래일(시세 시각의 그 시장 날짜) — 거래일 전 기사를 그날 원인으로 오해하지 않게(30차)
  const tz = us ? 'America/New_York' : 'Asia/Seoul';
  const qt = Date.parse(quote.asOf);
  const tradeDay = ymdIn(Number.isFinite(qt) ? qt : now, tz);
  // 원인이 아닌 기사(사회공헌·채용·사내 행사·산학협력·수상·관람·인버스 상품 등 — '왜 움직였나'와 같은 CSR_RE)는 AI에도 넘기지 않는다(56차 —
  // 11/11 유진로봇 '…인재 양성 협력 부각으로 상승세'·안랩 '…디지털포렌식 우수상 소식과 함께…'처럼 AI가 원인으로 썼다). 뉴스 목록 표시는 그대로
  // 시세만 알려 주는 기사(priceOnly — '…원 기록한 …, 거래대금 …')도 뺀다(70차, 한 줄 진단 묶음과 같음 — 원인이 아니고, 이것뿐이면 재료 없는 날로 본다)
  const newsIn = (news?.items || []).filter((it) => it && it.title && !CSR_RE.test(it.title) && !priceOnly(it.title) && !pastMove(it, tz, tradeDay)).slice(0, 6); // 거래일 전 시세 기사도 뺌(104차)
  const heads = newsIn.map((it, i) => `${i + 1}. ${datedTitle(it, tz)}`).join('\n') || '(수집된 뉴스 없음)';
  // 시장 흐름(30차) — 같은 시장 지수(호출부가 화면 '시장 대비'와 같은 규칙으로 고름)와 그날 시장 조치. 지수가 1% 넘게 움직인 날엔 시장 몫과 종목 몫을 나눠 보게 한다
  const mk = market && market.name && Number.isFinite(market.pct) ? market : null;
  const sgn = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
  const mkLine = mk ? `${mk.name} ${sgn(mk.pct)}%${Array.isArray(mk.events) && mk.events.length ? ` (오늘 ${mk.events.join('·')})` : ''} — 이 종목은 시장 대비 ${sgn(pct - mk.pct)}%p` : '';
  const today = new Date(now + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, ''); // 한국 날짜 YYYYMMDD
  // 종목 수급은 장 마감 후 저녁에 그날 확정치가 나와 장중엔 전 거래일 값이다 — 오늘 움직임의 원인으로 오해하지 않게 날짜를 밝힌다
  const fd = /^\d{8}$/.test(String(flow?.date ?? '')) ? String(flow.date) : '';
  const flowWhen = !fd ? '최근 거래일' : fd === today ? '오늘' : `${+fd.slice(4, 6)}/${+fd.slice(6, 8)} 확정치 — 오늘 장중 수급 아님`;
  const flowLine = flow
    ? `외국인 ${n(flow.foreign)}주, 기관 ${n(flow.institution)}주, 개인 ${n(flow.individual)}주${flow.foreignRatio ? ` · 외국인지분 ${flow.foreignRatio}` : ''} (${flowWhen})`
    : '(수급 데이터 없음)';
  // 수급 지시(64차) — 11/13 10시 무렵 진단 16건 중 심텍·대덕전자·삼성SDI '기관 매수세 유입으로 상승', HD현대중공업 '외국인 중심의 수급 개선'(모두 11/12 확정치),
  // 휴림로봇 '외국인 순매수 유입'(수급 데이터 없음)처럼 전날 수급을 오늘 원인으로 쓰거나 지어냈다. 그날 확정치(저녁 이후)면 지시 없음
  const flowRule = us ? '' : !flow ? '수급 정보가 없다 — 외국인·기관 매매(매수세 유입·순매수)를 지어내지 말 것.\n'
    : fd === today ? '' : `수급은 ${fd ? `${+fd.slice(4, 6)}/${+fd.slice(6, 8)} 확정치` : '최근 거래일 값이'}다 — 오늘 장중 매매가 아니니 오늘 움직임의 원인('기관·외국인 매수세 유입'·'외국인 매도 우위')으로 쓰지 말 것. 한 줄 진단(headline)에는 쓰지 말고, 종합 분석에 쓸 때는 '전날 외국인 순매도'처럼 날짜를 밝혀라.\n`;
  // 66차 — 13:15 삼성전기 '…하락 마감했습니다'(장중) · 그날 종합분석에도 장 상태를 넘긴다
  const when = STATE_KO[quote.marketStatus] || '';
  const histLine = st
    ? `1주 ${p(st.w1)} · 1개월 ${p(st.m1)} · 3개월 ${p(st.m3)} · 6개월 고점대비 ${p(st.fromHigh)}`
    : '(과거 시세 없음)';
  // '차익 실현'·'저가 매수'는 최근 흐름이 받쳐 줄 때만(82차) — 11/18 엔비디아(1주 -8.0%·1개월 -28.4%)·SK텔레콤(1주 -1.3%·1개월 +5.6%)을 '차익 실현 매물 출회로
  // 하락'이라 했다(삼성E&A 1개월 +46.1%는 맞음 — 막연한 말 금지(66차)만으로는 오늘 진단 20건 중 3건). 내린 날 최근 크게 오르지 않았으면(1주 +8%·1개월 +15% 미만)
  // '차익 실현' 금지, 오른 날 최근 크게 내리지 않았으면(1주 -8%·1개월 -15% 초과) '저가 매수' 금지 — 실제 숫자를 함께 보여 준다
  const big = (v, lim) => Number.isFinite(v) && (lim > 0 ? v >= lim : v <= lim);
  const trendRule = !st ? ''
    : pct < 0 && !big(st.w1, 8) && !big(st.m1, 15) ? `최근 크게 오르지 않았다(1주 ${p(st.w1)} · 1개월 ${p(st.m1)}) — '차익 실현'·'차익 매물'로 쓰지 말 것.\n`
    : pct > 0 && !big(st.w1, -8) && !big(st.m1, -15) ? `최근 크게 내리지 않았다(1주 ${p(st.w1)} · 1개월 ${p(st.m1)}) — '저가 매수'로 쓰지 말 것.\n`
    : '';
  // 국내 종목 최근 공시(OpenDART 키가 있을 때만) — 오늘 접수분은 '오늘'로 적어 원인 후보로 먼저 보게 한다
  const discs = us ? [] : (disclosures?.items || []).slice(0, 5);
  const discLines = discs.map((d) => {
    const ds = String(d.date || '');
    return `- ${ds === today ? '오늘' : `${ds.slice(4, 6)}/${ds.slice(6, 8)}`} ${discForAi(d)}`; // 자회사 공시는 자회사의 일로(181차)
  }).join('\n');
  // 그 종목만의 재료가 없는 날(70차) — 수집된 뉴스(원인 아닌 기사·시세 안내 뺀)도 오늘 공시도 없으면 원인을 지어내지 말고 재료가 없다고, 요인도 확인되는 것만.
  // 지난 7일 뉴스 없이 만든 종합분석 31/384건에서 HD현대에너지솔루션 '트럼프 당선 이후 신재생에너지 정책 불확실성'(11/13)·안랩 '정치 테마주로서의 강한
  // 모멘텀'(11/09)·파두 '실적 부진 우려'(11/13)처럼 위에 없는 일을 원인으로 쓰고, 요인 2~4개를 채우려 '차익 실현'·'저가 매수세'를 붙였다
  const noMaterial = !newsIn.length && !discs.some((d) => String(d.date || '') === today);
  const matRule = noMaterial ? `이 종목만의 뉴스·오늘 공시가 없다 — 원인을 지어내지 말고, 위의 시장 흐름·과거 흐름·일정으로 설명되는 만큼만 쓰거나 '뚜렷한 재료 없이 ${dir}'처럼 재료가 없다고 써라. 요인(factors)도 위에서 확인되는 것만(1~2개도 된다).\n` : '';
  // 가까운 일정(공시 일정 달력 — 국내는 공시에 적힌 일정, 미국은 나스닥 실적·배당) — 그 시장 날짜 기준 '오늘'·'어제'·'내일', 그 밖은 날짜
  const localDay = new Intl.DateTimeFormat('en-CA', { timeZone: us ? 'America/New_York' : 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit' })
    .format(now).replace(/-/g, '');
  const dayNo = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)) / 864e5;
  const rel = (d) => { const k = dayNo(d) - dayNo(localDay); return k === 0 ? '오늘' : k === -1 ? '어제' : k === 1 ? '내일' : `${+d.slice(4, 6)}/${+d.slice(6, 8)}`; };
  const sched = (Array.isArray(schedule) ? schedule : []).filter((e) => e && /^\d{8}$/.test(String(e.d)) && e.t).slice(0, 5);
  const schedLines = sched.map((e) => `- ${rel(e.d)}${e.tm ? ` ${e.tm}` : ''} ${e.t}${e.s ? ` — ${String(e.s).slice(0, 60)}` : ''}`).join('\n');
  const basis = `${mk ? '시장·' : ''}${us ? '뉴스·추세' : discs.length ? '뉴스·공시·수급·추세' : '뉴스·수급·추세'}`;
  const prompt =
    `너는 ${us ? '미국' : '한국'} 증시 애널리스트다(답은 한국어로). 아래 정보를 종합해 '${name}'이(가) 오늘 왜 ${dir}하는지 핵심 원인을 분석하라.\n` +
    `오늘 등락(${mdOf(tradeDay)} 거래일${when ? ` · ${when}` : ''}): ${pct.toFixed(2)}% · 현재가 ${money(quote.price)} (고가 ${money(quote.high)} / 저가 ${money(quote.low)})\n` +
    (mk ? `시장: ${mkLine}\n` : '') +
    `과거 흐름: ${histLine}\n` +
    (us ? '' : `수급(순매수): ${flowLine}\n`) +
    (discs.length ? `최근 공시(전자공시 2주, 최신순):\n${discLines}\n` : '') +
    (sched.length ? `가까운 일정(${us ? '나스닥' : '전자공시'} 기준 — 오늘 움직임과 이어질 때만 원인으로):\n${schedLines}\n` : '') +
    `최근 뉴스 제목(앞의 [월/일]은 기사 날짜 — 거래일 전 기사는 그날까지 이어진 재료일 때만 원인으로):\n${heads}\n\n` +
    `단순 시황 중계가 아니라 '원인'에 집중하라. ${basis}를 서로 연결해 설명하고, 근거가 약하면 단정하지 말 것.\n` +
    `${TONE_RULE}\n` + flowRule + // 등락 폭에 맞는 말·막연한 말 금지(57·64차) · 수급 날짜(64차)
    `${outsideRule(now)}\n` + matRule + (us || !mk ? '' : CB_RULE) + causeRuleFor(`${mkLine}\n${heads}`) + // 사이드카·서킷브레이커는 원인 아님(211차 — 시장 줄·기사 제목에 그 말이 있을 때) · 배경지식 금지·그 종목 재료 없는 날(70차) · 적혀 있지 않은 시장 조치 금지(114차 — 국내 종목의 시장 줄이 있을 때)
    trendRule + // '차익 실현'·'저가 매수'는 최근 흐름이 받쳐 줄 때만(82차)
    (when === '장중' ? "아직 장중이다 — '마감'·'마감했다'로 쓰지 말 것.\n" : '') +
    (mk && Math.abs(mk.pct) >= 1 ? `시장 전체가 크게 움직인 날이다 — 시장 흐름 탓인 몫과 이 종목만의 요인을 나눠, 시장보다 더(덜) 움직인 까닭을 짚어라.\n` : '') +
    `반드시 이 JSON만 출력:\n` +
    // 진단 끝맺음(74차) — 지난 7일 진단 384건 중 35%가 '…하락세를 보였습니다.'·'…주도했습니다.'처럼 문장으로 끝나 '왜 움직였나'·'지난 급등락'에서
    // '…강세 마감' 같은 짧은 진단과 섞였다(한 줄 진단 묶음은 61차부터 짧게)
    `{"headline":"오늘 왜 ${dir}하는지 한 문장 진단(한국어, 50자 내외 — '…에 ${dir}'·'…로 ${dir}'처럼 짧게 끝맺고 '~했습니다'·'~보였다' 같은 문장 끝은 쓰지 말 것)",` +
    `"summary":"종합 분석 2~3문장(한국어, ${basis.replace(/·/g, '+')}를 연결)",` +
    `"factors":["핵심 요인 2~4개, 각 25자 내외"],` +
    `"outlook":"단기 관전 포인트 한 줄(조심스럽게, 단정·투자권유 금지)"}`;
  const r = await geminiJSON(prompt);
  const parsed = r?.json;
  if (!parsed || !parsed.headline) return null;
  const a = {
    headline: String(parsed.headline).trim().replace(/[.。]+$/, '').slice(0, 140), // 끝 마침표는 뗀다(74차 — '…급등.')
    summary: String(parsed.summary || ''),
    factors: Array.isArray(parsed.factors) ? parsed.factors.map((x) => String(x)).filter(Boolean).slice(0, 4) : [],
    outlook: String(parsed.outlook || ''),
    model: r.model,
    ...(mk ? { mkt: mk.name } : {}), // 화면 면책 문구의 근거에 '시장'
  };
  const said = [a.headline, a.summary, ...a.factors, a.outlook].join(' ');
  const bad = inventedEvent(said, prompt); // 입력에 없는 큰 사건(154차 — 12/4 '비상계엄 선포에 따른 코스피 급락…')
  if (bad) { console.log(`    종합분석 버림(${quote.code} — 입력에 없는 '${bad}'): ${a.headline}`); return null; }
  const sub = subMisread(said, prompt); // 자회사 공시의 증자·감자를 이 회사 일로(181차)
  if (sub) { console.log(`    종합분석 버림(${quote.code} — 자회사 공시의 '${sub}'를 이 회사 일로): ${a.headline}`); return null; }
  return a;
}

// 한 줄 진단 묶음(60차) — 아직 그날 진단이 없는 종목 여럿을 AI 호출 1번에 묶어 종목마다 '오늘 왜 움직였나' 한 문장만 받는다(화면 'AI 간단').
// 장 초반처럼 여러 종목이 한꺼번에 움직이면 시간 배분 몫이 한두 번뿐이라 대부분 진단 없이 기다렸다(11/13 10:00 급등락 종목의 28%만 진단).
// 종합분석은 그 종목 차례가 오면 바꾼다(fetch.mjs). list: [{ quote, news, disclosures, market }](호출부가 BRIEF_MAX개까지 고름)
// → { 코드: { headline, model } }(받은 종목만), 실패하면 null. 두 종목 미만이면 부르지 않는다(한 종목은 종합분석이 낫다)
export const BRIEF_MAX = 5;
export async function aiStockBriefs(list, now = Date.now()) {
  const rows = (Array.isArray(list) ? list : []).filter((x) => x && x.quote && x.quote.code);
  if (!GEMINI_KEY || rows.length < 2) return null;
  const sgn = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
  const today = new Date(now + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, ''); // 한국 날짜 — 공시 접수일과 같은 기준
  const rowTexts = rows.map(({ quote: q, news, disclosures, market }, i) => {
    const us = q.market === 'US' || q.currency === 'USD';
    const tz = us ? 'America/New_York' : 'Asia/Seoul';
    const qt = Date.parse(q.asOf);
    const mk = market && market.name && Number.isFinite(market.pct) ? market : null;
    // 원인이 아닌 기사(CSR_RE, 56차)와 시세만 알려 주는 기사(priceOnly)는 빼고 최신 3건(기사 날짜 붙임) · 국내는 오늘 접수한 공시 2건까지
    // (61차 — 11/13 LS ELECTRIC은 앞 3건이 지난 기사·시세 안내라 오늘 기사가 밀렸다)
    const pub = (it) => (Number.isFinite(it.pubMs) ? it.pubMs : 0);
    const day = ymdIn(Number.isFinite(qt) ? qt : now, tz); // 그 종목 거래일 — 거래일 전 시세 기사는 뺌(104차)
    const heads = (news?.items || []).filter((it) => it && it.title && !CSR_RE.test(it.title) && !priceOnly(it.title) && !pastMove(it, tz, day)).sort((a, b) => pub(b) - pub(a)).slice(0, 3).map((it) => datedTitle(it, tz));
    const discs = us ? [] : ownDiscFirst((disclosures?.items || []).filter((d) => d && d.title && String(d.date) === today)).slice(0, 2).map(discForAi); // 자체 공시 먼저 · 자회사 공시는 자회사의 일로(181차)
    const when = STATE_KO[q.marketStatus] || ''; // 장중 종목에 '마감했다'고 쓰지 않게(61차)
    return `[${i + 1}] ${q.name || q.code}(${us ? '미국' : '한국'} ${q.code}) · ${mdOf(ymdIn(Number.isFinite(qt) ? qt : now, tz))} 거래일 ${sgn(q.changePct ?? 0)}%${when ? `(${when})` : ''}`
      + (mk ? ` · 시장 ${mk.name} ${sgn(mk.pct)}%${Array.isArray(mk.events) && mk.events.length ? `(오늘 ${mk.events.join('·')})` : ''}` : '')
      + (discs.length ? `\n  오늘 공시: ${discs.join(' / ')}` : '')
      + `\n  뉴스: ${heads.length ? heads.join(' / ') : '(수집된 뉴스 없음)'}`;
  });
  const lines = rowTexts.join('\n');
  const prompt =
    `너는 증시 애널리스트다(답은 한국어로). 아래 종목들이 오늘 크게 움직였다. 종목마다 오늘 왜 움직였는지 핵심 원인을 한 문장으로 진단하라.\n` +
    `뉴스 앞 [월/일]은 기사 날짜 — 거래일 전 기사는 그날까지 이어진 재료일 때만 원인으로. 근거가 약하면 단정하지 말 것.\n` +
    `${TONE_RULE}\n종목끼리 소식을 섞지 말고, 각 종목은 그 종목 줄의 정보로만 진단하라.\n` +
    // 61차 — 11/13 첫 묶음: 기사 없는 샌즈랩 '시장 수급 개선에 따른 투자 심리 회복', 빚보증 기사로 '투자 심리 개선으로 상승'(한화솔루션), 장중인데 '상승 마감했다'(두산에너빌리티)
    `그 종목만의 재료가 뉴스·공시에 없으면 지어내지 말고 '뚜렷한 재료 없이 시장 흐름 따라 상승'처럼 재료가 없다고 써라(시장과 반대 방향이면 '뚜렷한 재료 없이 상승'). 오늘 방향과 반대인 소식(오른 날의 악재·내린 날의 호재)은 원인으로 쓰지 말 것. 외국인·기관 매매(수급)는 주어지지 않았으니 지어내지 말 것.\n` +
    `${outsideRule(now)}\n` + (rows.some(({ quote: q, market }) => q.market !== 'US' && q.currency !== 'USD' && market && market.name) ? CB_RULE : '') + causeRuleFor(lines) + // 사이드카·서킷브레이커는 원인 아님(211차) · 배경지식 금지(70차 — 종합분석과 같음) · 적혀 있지 않은 시장 조치 금지(114차 — 국내 종목의 시장이 있을 때)
    `'…에 상승'·'…로 하락'처럼 짧게 끝맺어라('마감했다'·'보였다' 같은 문장 끝은 쓰지 말 것).\n\n` +
    `${lines}\n\n` +
    `반드시 이 JSON만 출력(종목 번호마다 하나): {"items":[{"no":번호,"headline":"오늘 왜 움직였는지 한 문장 진단(한국어, 40자 내외)"}]}`;
  const r = await geminiJSON(prompt);
  const got = r && r.json && Array.isArray(r.json.items) ? r.json.items : null;
  if (!got) return null;
  const out = {};
  for (const x of got) {
    const row = rows[(parseInt(x && x.no, 10) || 0) - 1], h = String((x && x.headline) || '').trim().replace(/[.。]+$/, ''); // 끝 마침표 뗌(74차)
    if (row && h && !out[row.quote.code]) {
      const bad = inventedEvent(h, prompt); // 입력에 없는 큰 사건(154차)
      const sub = bad ? null : subMisread(h, rowTexts[rows.indexOf(row)]); // 자회사 공시의 증자·감자를 이 회사 일로(181차 — 그 종목 줄만 봄)
      if (bad) console.log(`    한 줄 진단 버림(${row.quote.code} — 입력에 없는 '${bad}'): ${h}`);
      else if (sub) console.log(`    한 줄 진단 버림(${row.quote.code} — 자회사 공시의 '${sub}'를 이 회사 일로): ${h}`);
      else out[row.quote.code] = { headline: h.slice(0, 120), model: r.model };
    }
  }
  return out;
}

// ---------- 큰 소식(78차, 화면 '왜 움직였나' 아래) ----------
// 11/18 사용자 요청 — '앤트로픽 상장 같은, 내 종목에 도움 되는 큰 정보'. 그 기사는 삼성전자·SK하이닉스·SK텔레콤·아마존·마이크로소프트 카드 뉴스에
// 흩어져 다른 기사에 묻혔다. 내 종목들의 최근 이틀 기사 제목을 AI가 사건별로 묶고(최대 4개), 관련 종목은 AI가 아니라 고른 기사가 걸린 종목으로 정한다
export const THEME_MAX = 4, THEME_HEADS = 90, THEME_REFRESH_MS = 3 * 3600e3;
// 아침 큰 소식(88차) — 몫이 2번 넘게 남는 때는 사실상 리셋 전 1시간(한국 16시)뿐이라 하루 한 번, 밤사이 미국 소식(실적 발표 등)은 다음 날 16시에야 묶였다
// (11/18 첫 큰 소식 16:00). 평일 한국 07:00~08:59(국내 장 열기 전)에 마지막 큰 소식이 그날 06:00(미국 정규장 마감) 전에 묶은 것이면 시간 배분보다 1번 앞당겨 부른다 — 하루 한 번
// (109차 — 예전엔 12시간 넘었을 때만이라 밤사이(01:35) 묶은 큰 소식은 아침에 다시 묶지 않아, 미국 장 후반·마감 소식(11/24 엔비디아 -5.86%·반도체 급락)이 빠진 채
// 11/25 국내 급락장(코스피 -5.6%) 내내 '젠슨 황 복귀…훈풍'이 떠 있었다. 미국 서머타임엔 마감이 05:00이라 05~06시에 묶은 것도 한 번 더 묶는다 — 하루 한 번뿐)
// 앞당김은 애프터마켓 진단 몫(EXT_AHEAD 2번)과 따로 1번 더 — 3번까지(116차 — 11/26 아침 애프터 진단이 06:35·07:45에 앞당긴 몫 2번을 먼저 써서(진단이 큰 소식보다
// 먼저 돈다) 07시대 사용 15회·배분 몫 14회로 큰 소식은 앞당길 몫이 없었고, 01:56에 묶은 큰 소식이 16:01까지 떠 있었다). 아침 큰 소식은 하루 한 번이라 하루 총량은 그대로
// 147차 — 08:30~개장 전에 직전 큰 소식이 08:00 전 것이고 그 뒤 새 기사가 있으면 1번 더 앞당겨 4번까지(국내 아침 소식을 장 열기 전에 — 12/4엔 07:00에 묶은 뒤
// 16:00까지 다시 묶지 않았다). 앞당긴 만큼은 장중 몫에서 갚는다(그런 날은 장 초반 종목 분석 하나가 9분쯤 늦어진다)
export const THEME_EARLY_AHEAD = 4, THEME_MORNING_FROM_H = 6;
// 장중 3시간(198차, 12/10 사용자 '큰 소식도 바꿔줘') — 국내 장중(isKrSession — 평일 09:00~16:00)엔 종목 분석이 몫을 먼저 써서 3시간이 지나도 몫이 2번 남는 때가 거의 없었다
// (12/10 큰 소식 07:00·08:30 두 번 뒤 16시까지 그대로 · 그날 11:10~15:05 종목 AI 진단 24번). 직전 것이 3시간 지났고 그 뒤 새 기사가 있으면 몫을 2번까지 앞당겨 묶는다 —
// 앞당긴 만큼 뒤의 종목 분석이 한 번씩 늦어진다(하루 2번쯤 · 하루 총량은 그대로)
export const THEME_SESSION_AHEAD = 2;
export function themeMorning(now) { const d = new Date(now + 9 * 3600e3), h = d.getUTCHours(), w = d.getUTCDay(); return w >= 1 && w <= 5 && h >= 7 && h < 9; }
// 아침 새 소식 시간(147차, 12/4 사용자 요청 — 단타라 08~10시에 보이는 큰 소식이 중요한데 07:00에 묶은 것이 16:00까지 그대로였다) — 평일 07:00 ~ 국내 개장 1시간 뒤(평소 10:00)
export function themeAm(now) { const d = new Date(now + 9 * 3600e3), w = d.getUTCDay(), m = d.getUTCHours() * 60 + d.getUTCMinutes(); return w >= 1 && w <= 5 && m >= 7 * 60 && m < krHours(now)[0] + 60; }
// 새 소식으로 다시 묶기(147차) — 직전 것보다 40분 지났고 그 뒤 새 기사(fresh — themeFresh)가 있을 때: 아침 새 소식 시간에 배분 몫이 3번 넘게 남거나(아침 7~9시엔
// 밤사이 미국 장 몫이 날마다 0~6번 남는다 — 2번은 장 초반 종목 분석에 남김 · 장중엔 종목 분석이 먼저 쓰고 남은 몫) 리셋 전 1시간(몫 무한 — 장 마감 뒤 공시·실적 소식)
export const THEME_GAP_MS = 40 * 60e3, THEME_SPARE = 3, THEME_PREOPEN_MIN = 8 * 60 + 30;
// 새로 묶을 때인가 — 직전 것이 없거나 3시간 지났거나 기사 기간(since — themeSince)이 시작되기 전에 묶은 것이고(147차 — 장 마감 뒤 첫 묶음) 무료 한도 배분 몫이
// 2번 넘게 남을 때(1번은 종목 분석에 남긴다). 또는 아침(themeMorning)에 직전 것이 그날 06:00 전 것이고(109차) 1번 앞당긴 몫(early — 호출부가 aiRoom(THEME_EARLY_AHEAD))이
// 있을 때(88차). 또는 새 소식(147차, 위) — 08:30~개장 전엔 직전 것이 08:00 전 것이면 몫이 모자라도 앞당겨 한 번
export function themeDue(prev, now, room, early = 0, fresh = 0, since = -Infinity) {
  const bad = !prev || !Number.isFinite(prev.at) || now < prev.at; // 없음·형식 다름·시계가 거꾸로
  if ((bad || now - prev.at >= THEME_REFRESH_MS || prev.at < since) && room >= 2) return true;
  const k = now + 9 * 3600e3, day0 = k - (k % 86400e3) - 9 * 3600e3, m = (k % 86400e3) / 60e3; // 그날(한국) 0시 · 지금(그날 0시부터 분)
  if (themeMorning(now) && early >= 1 && (bad || prev.at < day0 + THEME_MORNING_FROM_H * 3600e3)) return true; // 그날 06:00(미국 정규장 마감) 전 것(109차)
  if (!bad && isKrSession(now) && now >= prev.at + THEME_REFRESH_MS && fresh >= 1 && early >= 1) return true; // 장중 3시간 — 앞당긴 몫(198차, 호출부가 aiRoom(THEME_SESSION_AHEAD))
  if (bad || fresh < 1 || now - prev.at < THEME_GAP_MS) return false;
  if (room === Infinity || (themeAm(now) && room >= THEME_SPARE)) return true;
  return themeAm(now) && early >= 1 && m >= THEME_PREOPEN_MIN && m < krHours(now)[0] && prev.at < day0 + (THEME_PREOPEN_MIN - 30) * 60e3;
}
// 직전 큰 소식 뒤에 새로 나온 기사 수(147차) — 약한 글(나열·전망·물음·리포트 요약…)은 세지 않는다
export const themeFresh = (heads, prev) => (prev && Number.isFinite(prev.at) && Array.isArray(heads) ? heads.filter((h) => h && h.ms > prev.at && !weakTitle(h.t)).length : 0);
// 큰 소식 기사 기간의 시작(147차, 12/4 사용자 요청 — '이미 다 반영된 과거의 얘기가 그대로 보인다') — 지금 이전의 마지막 국내 정규장 마감(평일 15:30 · 수능일 등은 krHours).
// 그 뒤 기사만 묶는다: 아침엔 어제 마감 뒤(밤사이 미국 장·해외 소식·마감 뒤 공시), 장중엔 어제 마감 뒤부터 지금까지, 마감 뒤엔 그날 마감 뒤. 예전엔 최근 48시간 기사에
// 여러 종목 기사 먼저라 12/4 07:00 큰 소식 맨 앞이 12/3 13:19~15:12 장중 기사로 묶은 'AI 데이터센터 전력 및 부품 수요'(그날 이미 오른 일)였다.
// closedKR: 봇이 확인한 국내 휴장일(quotes.json closed.KR) — 그날은 장이 없었으니 그 앞 평일 마감부터. 화면 themeSince와 같음
export function themeSince(now, closedKR = '') {
  for (let k = 0; k < 10; k++) {
    const d = new Date(now + 9 * 3600e3 - k * 86400e3), w = d.getUTCDay();
    if (w === 0 || w === 6 || d.toISOString().slice(0, 10) === closedKR) continue;
    const day0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 9 * 3600e3, close = day0 + krHours(day0 + 12 * 3600e3)[1] * 60e3;
    if (close <= now) return close;
  }
  return now - 48 * 3600e3;
}
// 지난 국내 장을 되짚는 글인가(147차) — 국내 종목 이름(별칭) 바로 뒤 10자나 그 이름이 든 구절(…·쉼표·쌍반점까지 — nameDir과 같은 방식, 숫자 속 쉼표는 아님) 안에
// 그 장의 시세 말(PAST_MOVE_RE — '…13% 급등'·'…59만2000원 마감'·'주가 급등')이 있거나 [특징주]·[마감분석] 꼭지. 시간외·애프터마켓·프리마켓·넥스트레이드·ADR 움직임은
// 장 마감 뒤 새 소식이라 아님, 다른 회사의 움직임('SK하이닉스·삼성전자, 마이크론 7% 급등에…'·'인텔 주가 20% 폭락…삼성전자·SK하이닉스까지')도 아님.
// '장 전'은 장 시작 전 거래('개장 전'·'장전 NXT') — '시장 전반'·'상장 전(11/19 '…앤트로픽 상장 전 차익실현')'·'상장 전격'·'성장 전망'·'장 전략'은 아님
const THEME_AFTER_RE = /시간외|애프터\s?마켓|프리\s?마켓|넥스트레이드|NXT|(?<![시상])장\s?전(?![망략환])|장외|ADR/i;
// '[단독]'은 그 매체가 처음 알린 새 소식이라 되짚기로 안 본다(149차 — 11/19 09:18 '[단독] 美 대형 로펌, SK하이닉스 주가 급락 '집단소송' 조사 착수…'는 지난 급락을
// 배경으로 적었을 뿐). 원 단위 가격·상한가·하한가가 든 것('[단독] 휴림로봇 5720원 상한가 직행 - 로봇 모멘텀과 수급 폭발 집중 분석')은 시세 글이라 그대로 본다
export const EXCL_RE = /\[단독\]/;
const EXCL_PRICE_RE = /\d[\d,.]*\s*(?:만\s*)?(?:\d[\d,.]*\s*)?원|[상하]한가/;
export function themeRecap(title, krItems) {
  const t = String(title ?? '');
  if (!Array.isArray(krItems) || !krItems.length || THEME_AFTER_RE.test(t)) return false;
  if (EXCL_RE.test(t) && !EXCL_PRICE_RE.test(t)) return false;
  if (/\[(?:ET)?특징주\]|\[마감분석\]/.test(t)) return true;
  for (const it of krItems) for (const n of new Set([it.name, krBaseName(it.name, it.code), ...(NEWS_ALIAS[it.code] || [])].filter(Boolean)))
    for (let i = t.indexOf(n); i >= 0; i = t.indexOf(n, i + 1)) {
      const rest = t.slice(i + n.length), cut = rest.search(/…|\.\.\.|,(?!\d)|;/);
      if (PAST_MOVE_RE.test(n + rest.slice(0, 10)) || PAST_MOVE_RE.test(n + (cut >= 0 ? rest.slice(0, cut) : rest))) return true;
    }
  return false;
}
// 국내 정규장 시간인가(평일 · krHours — 휴장일은 모름) · 153차 — 텔레그램 '장 마감 뒤 새 소식'(alerts.mjs)도 씀(장중에 나온 소식은 안 보냄)
export const inKrRegular = (ms) => { const d = new Date(ms + 9 * 3600e3), w = d.getUTCDay(), m = d.getUTCHours() * 60 + d.getUTCMinutes(), [o, c] = krHours(ms); return w >= 1 && w <= 5 && m >= o && m < c; };
// 입력 기사 — 종목마다 기사 기간(since — 기본 최근 48시간, 봇은 themeSince) 안의 기사에서 원인 아닌 기사(CSR)·시세 안내(priceOnly)를 빼고, 같은 제목은 하나로(걸린 종목을 모음).
// 여러 종목에 걸린 것 먼저, 그다음 약한 글(나열·전망·물음·리포트 요약 — weakTitle)은 뒤로, 최신순으로 THEME_HEADS개까지(147차 — 90개: 70개일 땐 12/4 07:00 입력이
// 밤사이 미국 영어 기사('Prediction: Nvidia Stock…'·'Is SpaceX a Millionaire-Maker Stock…' 같은 해설 포함)로 차서 12/3 16:02 'LG전자, TV 사업 중국에 넘긴다…'가 밀려났다)
// 국내 정규장 밖(마감 뒤·개장 전·주말)에 나온, 지난 국내 장을 되짚는 글(themeRecap)도 뺀다(147차 — 12/4 07:00 '미국 에너지 인허가 완화법 통과'가 12/3 17:40
// '…의회 통과…HD현대일렉트릭 20%·효성중공업 13% 급등'·16:50 '…주가 급등…공매도까지 몰렸다'로 묶였다 — 그날 장에서 이미 20% 오른 일). 장중 기사는 AI가 가린다(시세 기사 빼라)
// 장 마감 뒤 주요 공시도 넣는다(148차, 12/4 사용자 요청 '남들은 빠르게 확인 못 하는 영향력 큰 소식') — 봇이 기간 안에 처음 본(seen — dart.mjs discSeen) 국내 주요 공시
// (실적·계약·증자·사채·자사주·배당·M&A·해명·위험·주요사항 — key)를 '[공시] 회사 제목'으로, 링크는 DART 원문. 정정·첨부·결과보고서·자회사 공시(MINOR_DISC_RE)와
// 처음 본 시각을 모르는 공시는 뺀다. 같은 무게(관련 종목 수)면 기사보다 앞에(밤사이 영어 해설 글이 많아도 90건에서 밀리지 않게). 11/16~12/4 내 종목 주요 공시 58건 중 36건이 장 마감 뒤(15:30~24시)에 처음 보였다(11/23 15:46 한화솔루션 '주요사항보고서(회사합병결정)'·
// 11/25 17:31 삼성전기 '주식소각결정'·11/26 16:31 '전환사채권발행결정'·12/1 16:16 현대차 '영업(잠정)실적'·16:46 SK하이닉스 '조회공시요구…답변(부인)')
// 먼저 알린 소식(149차, 12/4 사용자 요청 '남들은 빠르게 확인 못 하는 소식') — 회사가 직접 낸 공시(148차)와 '[단독]' 기사는 같은 무게(관련 종목 수)면 다른 기사보다 앞에.
// 11/16~12/4 내 종목 '[단독]' 20건 중 큰 소식에 묶인 건 12/2 06:00 '…한화솔루션, 수소탱크 사업 손뗀다' 1건(11/19 16:30 '…효성중공업, 中 공장 연산 250대로'·
// 11/29 '…한화에어로, 스페인 K9 계약액 공개 3개월 더 연기…발주 취소 소송'·12/3 05:00 '…LIG D&A 최대 1600억 제재 해 넘길 듯'은 빠졌다)
const firstHand = (h) => h.src === 'DART' || EXCL_RE.test(h.t);
export function themeHeads(items, news, now, since = now - 48 * 3600e3, disc = null) {
  const by = new Map(), kr = new Map((items || []).filter((it) => it && it.market === 'KR').map((it) => [it.code, it]));
  for (const it of items || []) {
    for (const n of (news && news[it.code] && Array.isArray(news[it.code].items) ? news[it.code].items : [])) {
      if (!n || !n.title || !Number.isFinite(n.pubMs) || n.pubMs < since || n.pubMs > now + 3600e3) continue;
      if (CSR_RE.test(n.title) || priceOnly(n.title)) continue;
      const k = String(n.title).replace(/\s+/g, ' ').trim();
      const h = by.get(k) || { t: k, codes: [], names: [], ms: n.pubMs, link: n.link || '', src: n.source || '' };
      if (!h.codes.includes(it.code)) { h.codes.push(it.code); h.names.push(it.name || it.code); }
      h.ms = Math.max(h.ms, n.pubMs);
      by.set(k, h);
    }
  }
  for (const it of items || []) for (const x of (disc && disc[it.code] && Array.isArray(disc[it.code].items) ? disc[it.code].items : [])) {
    if (!x || !x.key || !x.title || !x.no || !Number.isFinite(x.seen) || x.seen < since || MINOR_DISC_RE.test(x.title)) continue;
    const t = `[공시] ${it.name || it.code} ${x.title}`;
    if (!by.has(t)) by.set(t, { t, codes: [it.code], names: [it.name || it.code], ms: x.seen, link: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${x.no}`, src: 'DART' });
  }
  // 제목에 나온 다른 내 종목도 관련으로(94차, 11/20 사용자 요청 — 07:00 '애플-삼성전자 DRAM 공급 계약'은 영어 기사가 애플 뉴스에만 있어 관련이 애플뿐이었다).
  // 관련 기사 판정과 같은 열쇠말(이름·별칭·미국 영문 핵심 이름·티커)에 국내 종목 영어 이름(EN_ALIAS_KR)을 더한다 — 여러 종목 소식이면 순서도 앞으로
  const keyed = (items || []).map((it) => [it, newsKeys(it)]);
  for (const h of by.values()) for (const [it, keys] of keyed) if (!h.codes.includes(it.code) && themeMentions(h.t, it, keys)) { h.codes.push(it.code); h.names.push(it.name || it.code); }
  return [...by.values()].filter((h) => inKrRegular(h.ms) || !themeRecap(h.t, h.codes.map((c) => kr.get(c)).filter(Boolean)))
    .sort((a, b) => b.codes.length - a.codes.length || firstHand(b) - firstHand(a) || weakTitle(a.t) - weakTitle(b.t) || b.ms - a.ms).slice(0, THEME_HEADS);
}
// 먼저 알린 소식(153차, 12/4 사용자 요청 — 텔레그램 '장 마감 뒤 새 소식'·화면 '새 공시·단독' 띠): from 뒤에 들어온 내 종목 주요 공시와 '[단독]' 기사.
// 공시는 봇이 처음 본 시각(seen)으로, 큰 소식 입력(themeHeads)과 같은 주요 공시만(정정·첨부·결과보고서·자회사 공시와 처음 본 시각을 모르는 것은 뺌).
// 기사는 '[단독]'만 — 원 가격·상한가가 든 시세 글('[단독] 휴림로봇 5720원 상한가 직행…')·사회공헌·시세 안내는 뺌. 같은 제목은 하나로(걸린 종목을 모음).
// id는 공시 'D:접수번호'·기사 'N:제목'(텔레그램 보낸 기록 · themes.json firsts와 같은 꼴). 시각순(오래된 것부터). 화면 docs/app.js firstNews와 같음
export function firstNews(items, news, disc, from, now) {
  const by = new Map();
  for (const it of items || []) {
    if (!it || !it.code) continue;
    for (const x of (disc && disc[it.code] && Array.isArray(disc[it.code].items) ? disc[it.code].items : [])) {
      if (!x || !x.key || !x.title || !x.no || !Number.isFinite(x.seen) || x.seen < from || x.seen > now || MINOR_DISC_RE.test(x.title)) continue;
      const id = `D:${x.no}`;
      if (!by.has(id)) by.set(id, { id, t: `[공시] ${it.name || it.code} ${x.title}`, ms: x.seen, link: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${x.no}`, src: 'DART', codes: [it.code] });
    }
    for (const n of (news && news[it.code] && Array.isArray(news[it.code].items) ? news[it.code].items : [])) {
      if (!n || !n.title || !EXCL_RE.test(n.title) || EXCL_PRICE_RE.test(n.title) || CSR_RE.test(n.title) || priceOnly(n.title)) continue;
      if (!Number.isFinite(n.pubMs) || n.pubMs < from || n.pubMs > now + 3600e3) continue;
      const t = String(n.title).replace(/\s+/g, ' ').trim(), id = `N:${t}`, h = by.get(id);
      if (h) { if (!h.codes.includes(it.code)) h.codes.push(it.code); continue; }
      by.set(id, { id, t, ms: n.pubMs, link: n.link || '', src: n.source || '', codes: [it.code] });
    }
  }
  return [...by.values()].sort((a, b) => a.ms - b.ms || (a.id < b.id ? -1 : 1));
}
// 큰 소식을 묶을 때 AI에게 넘긴 공시·'[단독]'(153차 — themes.json firsts): 화면 띠는 여기 없는 것만 '큰 소식에 묶기 전'으로 보여 준다(묶은 시각보다 발행 시각이
// 앞서도 늦게 들어와 넘기지 않은 기사는 띠에 남는다 — 구글 뉴스는 10분~1시간씩 늦게 오기도 한다). id는 firstNews와 같은 꼴
export const themeFirsts = (heads) => (Array.isArray(heads) ? heads : []).filter((h) => h && firstHand(h))
  .map((h) => (h.src === 'DART' ? `D:${(String(h.link).match(/rcpNo=(\d+)/) || [])[1] || ''}` : `N:${h.t}`));
// 국내 종목의 영어 이름(94차 — 큰 소식 관련 종목) — 검색 목록(stocklist.json)엔 국내 영문명이 없어 지금 보유 종목 중 영어 기사에 나올 만한 것만 적었다
// (새로 넣은 국내 종목은 한글 이름·별칭으로만 찾는다). 'Samsung' 혼자는 삼성전자 — 계열사 이름이 이어지면(Samsung SDI·Electro-Mechanics·E&A·Biologics…) 아님.
// LS ELECTRIC·YG PLUS처럼 이름이 로마자인 종목은 이름 그대로 찾힌다
export const EN_ALIAS_KR = {
  '005930': /\bSamsung(?:\s+Electronics)?\b(?!\s*(?:SDI|Electro|Biologics|Bioepis|C&T|E&A|Engineering|Heavy|Life|SDS|Securities|Fire|Card|Asset))/i,
  '000660': /\bSK\s?hynix\b|\bhynix\b/i, '066575': /\bLG\s+Electronics\b/i, '440110': /\bFADU\b/i, '034020': /\bDoosan\s+Enerbility\b/i,
  '009150': /\bSamsung\s+Electro-?\s?Mechanics\b|\bSEMCO\b/i, '329180': /\bHD\s+Hyundai\s+Heavy\b|\bHyundai\s+Heavy\s+Industries\b/i, '042660': /\bHanwha\s+Ocean\b/i,
  '017670': /\bSK\s+Telecom\b/i, '028050': /\bSamsung\s+E&A\b/i, '009830': /\bHanwha\s+Solutions?\b|\bQ\s?cells\b/i, '222800': /\bSimmtech\b/i, '353200': /\bDaeduck\b/i,
  '000720': /\bHyundai\s+(?:E&C|Engineering\s+&\s+Construction)/i, '042700': /\bHanmi\s+Semiconductor\b/i, '373220': /\bLG\s+Energy\s+Solution\b|\bLGES\b/i,
  '053800': /\bAhnLab\b/i, '056080': /\bYujin\s+Robot\b/i, '005380': /\bHyundai\s+Motor\b/i, '079550': /\bLIG\s+(?:Nex1|Defense)\b/i, '012450': /\bHanwha\s+Aerospace\b/i,
  '267260': /\bHD\s+Hyundai\s+Electric\b/i, '006400': /\bSamsung\s+SDI\b/i, '298040': /\bHyosung\s+Heavy\b/i, '010060': /\bOCI\s+Holdings\b/i,
  '322000': /\bHD\s+Hyundai\s+Energy\s+Solutions?\b/i, '112610': /\bCS\s+Wind\b/i,
};
// 제목에 그 종목이 나오는가(94차) — 관련 기사 판정(isRelevantNews) 또는 국내 종목 영어 이름
export function themeMentions(title, item, keys = newsKeys(item)) {
  return isRelevantNews(title, item, keys) || (item?.market === 'KR' && !!EN_ALIAS_KR[item.code] && EN_ALIAS_KR[item.code].test(String(title ?? '')));
}
// AI가 사건별로 묶는다 — 기사가 3건 미만이면 부르지 않음. 반환 { items: [{ title, summary, tone, refs: [기사 번호] }], model } 또는 null
// ahead: 시간 배분보다 앞당겨 쓸 수 있는 횟수(88차 — 아침 큰 소식만, 평소 0)
// since: 기사 기간의 시작(147차 — 지난 국내 장 마감) — 주면 '그 뒤 새로 일어난 일을 묶고 지난 장을 되짚는 글은 빼라'고 알린다. 기사마다 시각도(날짜만이던 것)
const hmKst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(11, 16);
export async function aiThemes(heads, now = Date.now(), ahead = 0, since = null) {
  if (!GEMINI_KEY || !Array.isArray(heads) || heads.length < 3) return null;
  const list = heads.map((h, i) => `[${i + 1}] (${h.names.join('·')}) ${h.t}${Number.isFinite(h.ms) ? ` [${mdOf(ymdIn(h.ms, 'Asia/Seoul'))} ${hmKst(h.ms)}]` : ''}`).join('\n');
  const prompt =
    `너는 증시 뉴스 편집자다(답은 한국어로). 아래는 내 보유 종목들의 최근 기사 제목이다 — 앞 괄호는 그 기사가 걸린 내 종목, 뒤 [월/일 시:분]은 기사 시각(한국).\n` +
    (Number.isFinite(since) ? `모두 지난 국내 장 마감(${mdOf(ymdIn(since, 'Asia/Seoul'))} ${hmKst(since)}) 뒤에 나온 기사다 — 그 뒤 새로 일어난 일(미국 장·해외 발표·장 마감 뒤 공시·실적·밤사이 소식)을 묶고, 지난 국내 장에서 이미 주가가 움직인 일을 되짚는 글은 빼라.\n` : '') +
    (heads.some((h) => h && h.src === 'DART') ? `'[공시]'로 시작하는 줄은 그 회사가 직접 낸 공시(DART) 제목이다 — 실적·계약·증자·합병·자사주·조회공시 답변처럼 큰 일이면 같은 일을 다룬 기사와 함께 묶어라.\n` : '') +
    (heads.some((h) => h && EXCL_RE.test(h.t)) ? `'[단독]'이 붙은 기사는 그 매체가 처음 알린 소식(다른 곳엔 아직 잘 안 알려짐)이다 — 실적·계약·수주·투자·매각·소송·제재·규제처럼 주가에 큰 일이면 한 건뿐이어도 소식으로 묶고, 인사·노사·채용·임원 개인 매매처럼 작은 일은 빼라.\n` : '') +
    `여러 종목에 함께 걸린 이슈, 또는 한 종목이라도 큰 일(상장·인수합병·실적 발표·경영진 교체·규제·조사·대형 계약)을 최대 ${THEME_MAX}개 '큰 소식'으로 묶어라.\n` +
    // 87차 — 11/18 첫 큰 소식의 '엔비디아 호실적'이 엔비디아 기사만 골라 관련 종목이 엔비디아 하나였다(같은 목록에 '삼전닉스 엔비디아 실적 호조에도 희비'·
    // 'SK하이닉스, 엔비디아 호실적에 5%대 급등'·'TSM Stock Trending After Nvidia Posts Strong Q3 Results'가 있었다) — 다른 종목 기사도 refs에 넣게 한다
    // 다른 일은 빼게(215차 — 12/11 11:30 '스페이스X-테슬라 합병 무산'에 스페이스X가 나올 뿐인 'SpaceX Gets a Gift as TSMC Takes Swipe at Equipment Suppliers'·
    // 'Citi Trims AT&T Price Target … CEO Stankey Calls SpaceX Just Another Competitor'가 묶여 TSMC가 관련 종목에 붙었다 — 관련 종목은 고른 기사로 정해진다)
    `같은 사건을 다룬 기사끼리 묶어라 — 다른 내 종목에 걸린 기사도 같은 사건이면 모두 refs에 넣을 것(관련 종목은 고른 기사가 걸린 종목으로 정해진다. 예: 한 회사의 실적 발표면 그 회사 기사와 '○○, △△ 호실적에 급등'처럼 그 소식에 움직인 다른 종목 기사까지). 내 종목 이름이 나오기만 하고 다른 일을 다룬 기사는 같은 사건이 아니니 넣지 말 것 — 관련 종목이 잘못 붙는다(예: 두 회사 합병 무산 소식에 한 회사 이름이 나올 뿐 다른 회사의 공급망·목표가를 다룬 기사). 기사 제목에 있는 사실만으로 써라. ${outsideRule(now)}\n` +
    `주가 등락만 알리는 시세 기사·주가 전망·목표주가·종목 추천 글로만 된 것은 빼라. 큰 소식이 없으면 빈 목록. 여러 내 종목에 걸친 소식부터, 그다음 중요한 것 — 같은 무게면 새로 나온 것부터.\n` +
    // 사건만(93차) — 11/18 16:00 '두산에너빌리티 주가가 상승 전환했다'(그날 -5.12% 마감)·11/19 16:00 '삼성전자·SK하이닉스, AI 투자 우려 속 약세'(그때 +0.51%·+3.15%)
    `이름·요약은 사건을 써라 — 주가 등락·주가 수준(급등·급락·강세·약세·상승·하락·○만원선 회복 등)은 쓰지 말 것: 기사를 쓴 때의 주가는 지금과 다를 수 있고, 지금 주가는 화면에 따로 보인다. 주가가 움직였다는 것만 다룬 기사는 큰 소식이 아니다.\n` +
    // 호재·악재(169차) — 같은 호출에서 함께 고른다(비용 그대로) · 받은 뒤 이름·요약의 낱말 어조와 맞춰 본다(themeTone)
    `tone은 그 소식이 관련 내 종목(고른 기사가 걸린 종목)에 좋은 소식인지 나쁜 소식인지다 — 좋으면 '호재', 나쁘면 '악재', 종목마다 다르거나 좋고 나쁜 면이 함께 있으면 '엇갈림'. 기사 제목에 드러난 것으로 판단하라.\n` +
    `반드시 이 JSON만 출력: {"items":[{"title":"큰 소식 이름(20자 내외, 예: '앤트로픽 상장 추진')","summary":"무슨 일이고 내 종목에 어떤 의미인지 한 문장(70자 내외, 기사에 있는 내용만)","tone":"호재·악재·엇갈림 중 하나","refs":[기사 번호]}]}\n\n` +
    `기사 목록:\n${list}`;
  const r = await geminiJSON(prompt, { ahead });
  const got = r && r.json && Array.isArray(r.json.items) ? r.json.items : null;
  if (!got) return null;
  const items = [];
  for (const x of got) {
    const refs = [...new Set((Array.isArray(x && x.refs) ? x.refs : []).map((n) => parseInt(n, 10)).filter((n) => n >= 1 && n <= heads.length))];
    const { title, summary } = themeClean(x && x.title, x && x.summary); // 주가 움직임 말은 떼거나 비움(93차)
    if (title && refs.length && !inventedEvent(`${title} ${summary}`, prompt)) items.push({ title: title.slice(0, 40), summary: summary.slice(0, 160), tone: themeTone(x && x.tone, title, summary), refs }); // 입력에 없는 큰 사건(154차)은 버림
    if (items.length >= THEME_MAX) break;
  }
  return { items, model: r.model };
}
// 큰 소식 이름·요약에 남은 주가 움직임(93차) — 위 지시에도 남으면 이름은 끝의 움직임 말을 떼고('…AI 투자 우려 속 약세' → '…AI 투자 우려'·'…소멸에 급락' → '…소멸'),
// 떼고도 움직임 말이 남으면(가운데) 그 소식은 버린다. 요약은 비운다(이름·관련 종목·기사로 충분). 큰 소식은 3시간 넘게 남아 그때 맞던 말도 틀려진다.
// 이름의 '상승'·'하락'은 '금리 상승'처럼 다른 것의 오르내림일 수 있어 '상승세·상승 전환·상승 마감'과 주가 말만 뗀다. 환율 강세·약세는 주가 아님(36차와 같음)
const THEME_MOVE_WORD = '(?:급등|급락|폭등|폭락|(?<!(?:원화|달러|엔화|유로)\\s?)(?:강세|약세))';
const THEME_LEVEL = '[\\d,.]+\\s?만?\\s?원\\s?(?:선|대)(?:을|를|으로|로)?\\s?(?:회복|돌파|붕괴|탈환|재진입|진입|안착)';
export const THEME_TAIL_RE = new RegExp(`\\s*(?:(?:속|에|에도|로|으로|하며|딛고|따라|바탕으로|힘입어|타고)\\s+){0,2}(?:주가\\s*)?(?:(?:[\\d.]+%대?\\s*)?(?:${THEME_MOVE_WORD}|반등|반락|(?:상승|하락)\\s?(?:세|전환|마감))|${THEME_LEVEL})$`);
export const THEME_MOVE_RE = new RegExp(`주가[가는도의]?\\s+(?:\\S+\\s+){0,5}?\\S*?(?:급등|급락|폭등|폭락|강세|약세|상승|하락|반등|반락|올랐|오른|내렸|내린|떨어|뛰었|밀렸|회복)|(?:급등|급락|폭등|폭락)(?:했|하며|하자|해|세)|(?:강세|약세)를\\s?보|(?:상승|하락)\\s?(?:전환|마감)|\\d\\s?만?\\s?원\\s?(?:선|대)(?:을|를|으로|로)?\\s?(?:회복|돌파|붕괴|탈환|재진입|진입|안착)`);
export function themeClean(title, summary) {
  let t = String(title ?? '').trim().replace(THEME_TAIL_RE, '').replace(/[,\s·…]+$/, '');
  if (THEME_MOVE_RE.test(t) || new RegExp(THEME_MOVE_WORD).test(t)) t = ''; // 떼고도 움직임 말이 남으면(가운데) 그 소식은 버림
  const s = String(summary ?? '').trim().replace(/[.。]+$/, '');
  return { title: t, summary: THEME_MOVE_RE.test(s) ? '' : s };
}
// 큰 소식 호재·악재(169차) — 12/8 사용자 요청 '큰 소식 보면 이게 좋은 소식인지 나쁜 소식인지를 모르겠다'(시안 A를 고름 — 소식 이름 앞에 카드 뉴스와 같은 칸).
// AI가 묶을 때 같은 호출에서 함께 고른다(비용 그대로): 관련 내 종목에 좋은 소식이면 '호재', 나쁜 소식이면 '악재', 종목마다 다르거나 좋고 나쁜 면이 함께면 '엇갈림'.
// 그날 큰 소식 4건('테슬라-스페이스X 합병 무산'·'LG에너지솔루션 생산시설 정상화'·'엔비디아, 슈퍼 마이크로 컴퓨터 일부 거래 중단'·'삼성전자·SK하이닉스 목표주가 하향') 중
// 셋은 요약이 비어(주가 움직임 말이라 뗌 — 93차) 이름만으론 좋고 나쁨을 알기 어려웠다. 기사 제목 다수결은 안 쓴다 — '목표주가 하향' 소식의 기사 셋이 '…조금만 더 참고
// 버티시길'·'…담았다'·'…수주 확대 호재'라 호재로 셌다. 이름·요약의 낱말 어조(tagSentiment — 카드 뉴스 칸과 같은 규칙)가 AI와 반대면 붙이지 않는다(틀린 칸보다
// 없는 편이 낫다 — '목표주가 하향'인데 호재 등). AI가 안 줬거나 다른 말이면(이 판 전에 묶은 큰 소식 포함) 이름·요약의 낱말 어조로만 — 중립이면 없음.
// 반환 'pos'·'neg'·'mixed'·''(없음 — themes.json에 그대로 적어 다음 회차에 낱말로 다시 채우지 않게)
export function themeTone(ai, title, summary) {
  const k = String(ai ?? '').trim(), a = k === '호재' ? 'pos' : k === '악재' ? 'neg' : k === '엇갈림' ? 'mixed' : '';
  const r = tagSentiment(`${title ?? ''} ${summary ?? ''}`).tone;
  if (!a) return r === 'neutral' ? '' : r;
  return (a === 'pos' && r === 'neg') || (a === 'neg' && r === 'pos') ? '' : a;
}
// 고른 기사 번호 → 관련 종목(그 기사들이 걸린 종목, 처음 나온 순)·기사 3건(최신순) — 관련 종목마다 그 종목에 걸린 가장 새 기사를 먼저 고르고 남은 자리는 새 기사순
// (89차 — 11/19 아침 '아마존, 앤트로픽 투자 가치 부각'의 관련 종목에 삼성전기가 있는데 기사 3건이 모두 아마존 영어 기사라 왜 걸렸는지 안 보였다)
export function themeOut(x, heads) {
  const hs = x.refs.map((n) => heads[n - 1]).filter(Boolean);
  const codes = [...new Set(hs.flatMap((h) => h.codes))];
  const byNew = [...hs].sort((a, b) => b.ms - a.ms), pick = [];
  for (const c of codes) if (pick.length < 3 && !pick.some((h) => h.codes.includes(c))) pick.push(byNew.find((h) => h.codes.includes(c)));
  for (const h of byNew) if (pick.length < 3 && !pick.includes(h)) pick.push(h);
  const refs = pick.sort((a, b) => b.ms - a.ms).map((h) => ({ t: h.t, link: h.link, src: h.src, ms: h.ms }));
  return { title: x.title, summary: x.summary, tone: x.tone, codes, refs };
}

// ---------- 애프터마켓 이유(85차, 화면 '왜 움직였나'의 애프터 줄·카드 시간외 줄 아래) ----------
// 종합분석은 정규장 등락의 이유라, 정규장이 끝난 뒤 실적 발표처럼 새 소식에 크게 움직이면 화면엔 정규장 이유만 남았다(11/18 아침 — 엔비디아 실적 발표 뒤
// 엔비디아 정규장 -0.44%·애프터 +4.57%, TSMC -3.68%·+4.98%, 슈퍼 마이크로 -3.54%·+5.31%: '왜 움직였나'엔 TSMC·슈퍼 마이크로의 '…우려로 하락'만 있고 엔비디아는
// 없었다). 미국 종목이 애프터마켓에서 ±2% 넘게 움직이면 정규장 마감 뒤 기사로 AI가 한 번에 묶어 진단한다 — 묶어야 TSMC·슈퍼 마이크로처럼 자기 기사 없이
// 다른 종목 소식(엔비디아 실적)에 따라 움직인 것도 설명된다(그날 마감 뒤 기사는 엔비디아에만 8건, TSMC·슈퍼 마이크로엔 원인 기사가 없었다)
export const EXT_MIN = 2, EXT_ROWS = 6, EXT_HEADS = 24, EXT_MAX_CALLS = 3, EXT_GAP_MS = 15 * 60e3, EXT_REDO_MS = 60 * 60e3;
// 시간 배분보다 2번까지 앞당겨 부른다 — 미국 장 몫은 새벽(한국) 정규장 분석에 다 쓰여 애프터마켓 시간(한국 06:00~10:00)엔 몫이 없다(11/18 06:00~09:00 '순서 대기').
// 애프터마켓이 있는 날 한두 번이라 국내 장 몫이 그만큼 줄 뿐이다
export const EXT_AHEAD = 2;
// 진단할 종목 — 미국 종목(AI를 꺼 둔 종목 빼고)이 장중이 아니고 애프터마켓 가격이 정규장 종가보다 ±2% 넘게 움직였을 때, 많이 움직인 순 6개까지.
// 6시간 넘은 시간외 가격은 뺀다(애프터마켓이 끝나도 다음 프리마켓까지 남는 값 — 그 사이엔 새로 부르지 않음)
export function extMovers(items, quotes, now) {
  return (Array.isArray(items) ? items : []).map((it) => ({ it, q: quotes && quotes[it.code] }))
    .filter(({ it, q }) => it.ai !== false && q && q.ok && q.market === 'US' && q.marketStatus !== 'OPEN' && q.ext && q.ext.session === 'post'
      && Number.isFinite(q.ext.changePct) && Math.abs(q.ext.changePct) >= EXT_MIN && Number.isFinite(q.ext.at) && now - q.ext.at < 6 * 3600e3)
    .sort((a, b) => Math.abs(b.q.ext.changePct) - Math.abs(a.q.ext.changePct)).slice(0, EXT_ROWS);
}
// 마감 뒤 기사 — 내 미국 종목들 기사 중 정규장 마감(closeMs) 뒤에 나온 것. 원인 아닌 기사·시세 안내는 빼고 같은 제목은 하나로(걸린 종목을 모음), 최신순 24건까지
export function extHeads(items, news, closeMs, now) {
  const by = new Map();
  for (const it of Array.isArray(items) ? items : []) {
    if (it.market !== 'US') continue; // 미국 종목 기사만
    for (const n of (news && news[it.code] && Array.isArray(news[it.code].items) ? news[it.code].items : [])) {
      if (!n || !n.title || !Number.isFinite(n.pubMs) || n.pubMs < closeMs || n.pubMs > now + 3600e3) continue;
      if (priceOnly(n.title) || CSR_RE.test(n.title)) continue; // 원인 아닌 기사·시세 안내
      const k = String(n.title).replace(/\s+/g, ' ').trim();
      const h = by.get(k) || { t: k, codes: [], names: [], ms: n.pubMs };
      if (h.codes.indexOf(it.code) < 0) { h.codes.push(it.code); h.names.push(it.name || it.code); }
      by.set(k, h);
    }
  }
  return [...by.values()].sort((a, b) => b.ms - a.ms).slice(0, EXT_HEADS);
}
// 진단할 종목에 걸린 마감 뒤 기사 수
export const extRel = (movers, heads) => { const codes = new Set(movers.map((m) => m.it.code)); return heads.filter((h) => h.codes.some((c) => codes.has(c))).length; };
// 직전 진단(extwhy.json)이 같은 애프터마켓(정규장 날짜 day — 뉴욕) 것인가 · 시계가 거꾸로 갔으면 아님
export const extSame = (prev, day, now) => !!prev && prev.day === day && prev.sess === 'post' && Number.isFinite(prev.at) && prev.at <= now && !!prev.items && typeof prev.items === 'object';
// 부를 때인가 — 진단할 종목에 걸린 마감 뒤 기사가 있어야 부른다(기사 없이 부르면 '재료 없이'뿐 — 11/18 엔비디아 실적 기사는 발표 약 1시간 뒤에 들어왔다).
// 그 애프터마켓의 첫 진단 · 진단이 없는(방향이 바뀐) 종목이 생기면 직전 뒤 15분 · 걸린 기사가 늘었으면 직전 뒤 1시간 — 한 애프터마켓에 3번까지
export function extDue(prev, movers, heads, day, now) {
  if (!movers.length) return false;
  const rel = extRel(movers, heads);
  if (!rel) return false;
  if (!extSame(prev, day, now)) return true;
  if ((prev.n || 0) >= EXT_MAX_CALLS) return false;
  const miss = movers.some((m) => { const x = prev.items[m.it.code]; return !x || Math.sign(Number(x.pct) || 0) !== Math.sign(m.q.ext.changePct); });
  return (miss && now - prev.at >= EXT_GAP_MS) || (rel > (prev.hn || 0) && now - prev.at >= EXT_REDO_MS);
}
// AI 진단 — 진단할 종목 전부를 한 번에, 마감 뒤 기사 전부를 함께 준다(다른 종목 소식이 원인일 수 있게). → { 코드: { headline, model } }(받은 종목만), 실패하면 null
export async function aiExtBriefs(movers, heads, now = Date.now()) {
  const rows = (Array.isArray(movers) ? movers : []).filter((m) => m && m.q && m.q.ext && Number.isFinite(m.q.ext.changePct));
  if (!GEMINI_KEY || !rows.length || !Array.isArray(heads) || !heads.length) return null;
  const sgn = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
  const lines = rows.map(({ q }, i) => `[${i + 1}] ${q.name || q.code}(${q.code}) · 정규장 ${sgn(q.changePct ?? 0)}% → 애프터마켓 ${sgn(q.ext.changePct)}%(정규장 종가 대비)`).join('\n');
  const list = heads.map((h, i) => `${i + 1}. (${h.names.join('·')}) ${h.t}`).join('\n');
  const prompt =
    `너는 미국 증시 애널리스트다(답은 한국어로). 아래 내 종목들이 오늘 미국 정규장이 끝난 뒤 애프터마켓(시간외 거래)에서 크게 움직였다.\n` +
    `종목마다 애프터마켓에서 왜 움직였는지 핵심 원인을 한 문장으로 진단하라 — 정규장 등락의 이유가 아니라 마감 뒤 움직임의 이유다.\n` +
    `아래 기사는 정규장 마감 뒤에 나온 내 종목들의 기사다(앞 괄호는 그 기사가 걸린 종목). 다른 종목의 소식(같은 업종 대형주의 실적 발표·거래처·경쟁사 소식)이 이 종목 움직임과 이어지면 그 소식을 원인으로 써도 된다.\n` +
    `애프터마켓 방향과 반대인 소식과 정규장 등락만 다룬 기사는 원인으로 쓰지 말 것. 이어지는 소식이 없으면 지어내지 말고 '뚜렷한 재료 없이 상승'처럼 재료가 없다고 써라.\n` +
    `${TONE_RULE}\n${outsideRule(now)}\n` +
    `끝은 '…에 상승'·'…로 하락'처럼 방향으로 맺을 것(5%를 넘을 때만 '급등'·'급락' · '투자 심리 개선' 같은 말로 끝내지 말 것 · '마감했다'·'보였다' 같은 문장 끝도 쓰지 말 것). '애프터마켓'이라는 말은 빼도 된다(화면에 따로 붙는다).\n\n` +
    `종목:\n${lines}\n\n마감 뒤 기사:\n${list}\n\n` +
    `반드시 이 JSON만 출력(종목 번호마다 하나): {"items":[{"no":번호,"headline":"애프터마켓에서 왜 움직였는지 한 문장 진단(한국어, 40자 내외)"}]}`;
  const r = await geminiJSON(prompt, { ahead: EXT_AHEAD });
  const got = r && r.json && Array.isArray(r.json.items) ? r.json.items : null;
  if (!got) return null;
  const out = {};
  for (const x of got) {
    const no = parseInt(x && x.no, 10) || 0, row = rows[no - 1], h = String(x && x.headline || '').trim().replace(/[.。]+$/, ''); // 끝 마침표 뗌(74차와 같음)
    if (row && h && !out[row.q.code]) {
      const bad = inventedEvent(h, prompt); // 입력에 없는 큰 사건(154차)
      if (bad) console.log(`    애프터 이유 버림(${row.q.code} — 입력에 없는 '${bad}'): ${h}`);
      else out[row.q.code] = { headline: h.slice(0, 120), model: r.model };
    }
  }
  return out;
}

// ---------- 미국 장 마감 정리(194차) ----------
// 12/10 사용자 '미장은 안 하니까 AI는 국내 개장 쪽으로 돌려줘. 대신 미장은 장 마감시 왜 올랐는지 내려갔는지, 중요한 소식이 뭐였는지만 딱 한번 ai로 전체 내용 돌리면 될 것 같네':
// 미국 종목은 종목마다 AI(종합분석·한 줄 진단·애프터마켓 이유)를 부르지 않고, 정규장이 끝나면 한 번만 — S&P 500·나스닥 마감 등락, 국내 매체의 '뉴욕증시 마감'
// 정리 기사, 내 미국 종목 중 ±2% 넘게 움직인 종목(많이 움직인 순 8개)의 그날 기사를 AI 한 번에 주고 ① 미국 증시가 왜 올랐·내렸는지 한 문장 ② 중요한 소식 1~3개
// (기사와 왜 중요한지) ③ 그 종목들의 한 줄 진단을 받는다(fetch.mjs 6-0 → usclose.json · 종목 진단은 그 종목 카드의 'AI 간단' · 화면 '간밤 미국' 칸 맨 위)
// 앞당김(US_CLOSE_AHEAD) — 국내 개장 전엔 그날 몫이 풀리지 않아(aibudget.mjs 194차) 시간 배분보다 2번까지 앞당겨 부른다(요약을 버려 한 번 더 부를 몫 포함 · 개장 몫에서 갚음)
export const US_CLOSE_WAIT_MS = 20 * 60e3, US_CLOSE_LATE_MS = 60 * 60e3, US_CLOSE_UNTIL_MS = 4 * 3600e3, US_CLOSE_TRIES = 2, US_CLOSE_AHEAD = 2, US_CLOSE_HEADS = 8, US_CLOSE_ROWS = 8;
// 마지막으로 끝난 미국 정규장 — S&P 500이 장중이 아니고 마지막 체결 시각(asOf — getMarket)이 있으면 { day: 그 장의 뉴욕 날짜, close: 마감 시각 }
// (휴장일엔 앞 거래일 것 그대로라 4시간 창이 이미 지나 부르지 않는다 · 일찍 닫는 날은 그 시각부터)
// 마감 시각은 그날 정규장 마감(16:00 ET · 조기 폐장일 13:00 — calendar.mjs usCloseOn) — 야후 지수의 마지막 체결 시각은 마감 뒤에도 한동안 움직여(207차 — 12/11
// S&P 500이 06:00:27 → 06:26:47, 나스닥은 07:15:59까지) 그대로 쓰면 '마감 20분 뒤'가 06:47로 밀리고 06:06~06:13 첫 마감 기사들이 '마감 10분 전 뒤' 밖이 되어
// 정리가 07:21에야 나왔다(미국 종목 시세 시각은 06:00:00~06:00:02). 마지막 체결이 그날 마감 전이면(일찍 멈춘 날) 그 시각
export function usCloseOf(indices) {
  const sp = (Array.isArray(indices) ? indices : []).find((i) => i && i.symbol === '^GSPC');
  const t = sp ? Date.parse(sp.asOf) : NaN;
  if (!(sp && sp.marketStatus !== 'OPEN' && Number.isFinite(t))) return null;
  const day = ymdIn(t, 'America/New_York'), c = usCloseOn(day);
  return { day, close: c <= t ? c : t };
}
// 그 장을 이미 정리했나 — 요약이 있거나, 요약을 버린 것(입력에 없는 숫자·사건 · 지수와 반대 방향)이 2번이면 그 장은 끝(화면 docs/app.js usAiWait와 같은 기준)
export const usCloseDone = (prev, sess) => !!prev && !!sess && prev.day === sess.day && (!!prev.summary || (prev.tries || 0) >= US_CLOSE_TRIES);
// 기사를 찾아볼 때인가 — 마감 20분 뒤부터 4시간 안(한국 시각 겨울 06:20~10:00 · 여름 05:20~09:00)이고 그 장을 아직 정리하기 전
export const usCloseWindow = (prev, sess, now) => !!sess && now >= sess.close + US_CLOSE_WAIT_MS && now < sess.close + US_CLOSE_UNTIL_MS && !usCloseDone(prev, sess);
// 부를 때인가 — 그 장의 '뉴욕증시 마감' 기사가 2건 이상 나왔거나, 마감 1시간 뒤엔 1건이라도(기사 없이는 부르지 않는다 — 이유를 지어낼 수밖에 없다)
export const usCloseDue = (prev, sess, heads, now) => usCloseWindow(prev, sess, now) && Array.isArray(heads) && (heads.length >= 2 || (heads.length >= 1 && now >= sess.close + US_CLOSE_LATE_MS));
// '뉴욕증시 마감' 기사 — 그 장 마감 10분 전 뒤에 나온 것만(지난 장 기사·장중 기사 빼고) 최신순 8건 · 검색은 최근 하루(when:1d)
export async function getUsCloseNews(sess) {
  const from = sess.close - 10 * 60e3;
  return (await googleNews('뉴욕증시 마감 when:1d', true)).filter((h) => Number.isFinite(h.pubMs) && h.pubMs >= from).slice(0, US_CLOSE_HEADS);
}
// 그 종목의 그날 기사 — 마감 하루 전 뒤에 나온 것 중 시세 안내·원인 아닌 기사를 빼고 최신 3건(뉴욕 날짜를 붙임)
export const usCloseHeads = (nw, sess) => (nw && Array.isArray(nw.items) ? nw.items : [])
  .filter((h) => h && h.title && Number.isFinite(h.pubMs) && h.pubMs >= sess.close - 86400e3 && !priceOnly(h.title) && !CSR_RE.test(h.title))
  .sort((a, b) => b.pubMs - a.pubMs).slice(0, 3).map((h) => datedTitle(h, 'America/New_York'));
// 입력에 없는 숫자 — 결과 속 'N%'·'N.NN%'가 입력 자료(facts — 지수·종목 등락과 기사 제목)의 어느 '…%' 숫자와도 맞지 않으면 그 글(기사에 없는 다우 등락 같은
// 지어낸 숫자). 입력 숫자를 결과의 자릿수로 반올림해 같으면 맞음('나스닥 +0.13%' → '0.1%') · 'N%대'는 정수 자리만 맞으면 됨 · 지시문 속 '±5%' 같은 숫자는 보지 않는다
const PCT_NUM_RE = /(\d+(?:\.(\d+))?)\s?%(대)?/g;
export function strangePct(text, facts) {
  const known = [...String(facts ?? '').matchAll(PCT_NUM_RE)].map((m) => +m[1]);
  for (const m of String(text ?? '').matchAll(PCT_NUM_RE)) {
    const v = +m[1], d = m[2] ? m[2].length : 0;
    if (!known.some((k) => (m[3] ? Math.floor(k) === v : Math.abs(Number(k.toFixed(d)) - v) < 1e-9))) return m[0];
  }
  return null;
}
// AI 정리 — day: 그 장의 뉴욕 날짜 · idx: [{ name, pct }](S&P 500·나스닥) · heads: '뉴욕증시 마감' 기사 · rows: [{ code, name, pct, heads }](내 미국 종목 중 ±2% 넘게 움직인 종목)
// → { summary, items: [{ t, link, src, ms, why }], stocks: { 코드: { h } }, model } · 요약·소식에 입력에 없는 숫자(%)·큰 사건(154차)이 있거나 두 지수가 같은 쪽으로
// 0.5% 넘게 움직였는데 요약이 반대 방향으로 끝맺으면 요약·소식은 비운다(종목 진단은 따로 봄 — 호출부가 그 장에 2번까지 다시) · 응답이 없으면 null
export async function aiUsClose({ day, idx, heads, rows, now = Date.now() } = {}) {
  if (!GEMINI_KEY || !Array.isArray(heads) || !heads.length) return null;
  const sgn = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(2)}`;
  const ix = (Array.isArray(idx) ? idx : []).filter((x) => x && x.name && Number.isFinite(x.pct));
  const rs = (Array.isArray(rows) ? rows : []).filter((r) => r && r.code && Number.isFinite(r.pct));
  const list = heads.map((h, k) => `${k + 1}. ${datedTitle(h, 'Asia/Seoul')}${h.source ? ` (${h.source})` : ''}`).join('\n');
  const lines = rs.map((r, k) => `[${k + 1}] ${r.name || r.code}(${r.code}) ${sgn(r.pct)}%\n  뉴스: ${Array.isArray(r.heads) && r.heads.length ? r.heads.join(' / ') : '(수집된 뉴스 없음)'}`).join('\n');
  const idxLine = ix.map((x) => `${x.name} ${sgn(x.pct)}%`).join(' · ');
  const prompt =
    `너는 미국 증시 애널리스트다(답은 한국어로). 미국 증시 ${mdOf(String(day))}(뉴욕 날짜) 정규장이 끝났다${idxLine ? ` — ${idxLine}` : ''}.\n` +
    `아래 '뉴욕증시 마감' 기사로 ① 오늘 미국 증시가 왜 올랐는지(내렸는지) 핵심 이유를 한 문장으로 쓰고 ② 투자자에게 중요한 소식 1~3개를 골라라(기사 번호와 왜 중요한지 한 줄)` +
    (rs.length ? `. ③ 아래 내 종목마다 오늘 왜 움직였는지 한 문장으로 진단하라.\n` : '.\n') +
    `제목 앞 [월/일]은 기사 날짜(한국)다. 기사에 없는 이유는 쓰지 말고, 등락률 같은 숫자는 위에 적힌 것만 쓸 것 — 기사 속 다른 숫자(다우 등)는 옮기지 말 것.\n` +
    (rs.length ? `종목끼리 소식을 섞지 말고, 그 종목만의 재료가 뉴스에 없으면 지어내지 말고 재료가 없다고 써라(예: '뚜렷한 재료 없이 시장 흐름 따라 상승'). 오늘 방향과 반대인 소식은 원인으로 쓰지 말 것.\n` : '') +
    `${outsideRule(now)}\n${TONE_RULE}\n` +
    `'…에 상승'·'…로 하락'처럼 끝맺어라(짧게 — '마감했다'·'보였다' 같은 문장 끝은 쓰지 말 것).\n\n` +
    `마감 기사:\n${list}\n` + (rs.length ? `\n내 종목:\n${lines}\n` : '') +
    `\n반드시 이 JSON만 출력: {"summary":"오늘 미국 증시가 왜 올랐는지(내렸는지) 한 문장(한국어, 50자 내외)","items":[{"index":기사번호,"why":"왜 중요한 소식인지 한 줄(한국어)"}]` +
    (rs.length ? ',"stocks":[{"no":종목번호,"headline":"오늘 왜 움직였는지 한 문장 진단(한국어, 40자 내외)"}]' : '') + '}';
  const r = await geminiJSON(prompt, { ahead: US_CLOSE_AHEAD });
  const j = r && r.json;
  if (!j || typeof j !== 'object') return null;
  const tidy = (s) => String(s ?? '').trim().replace(/[.。]+$/, ''); // 끝 마침표 뗌(74차와 같음)
  // 숫자 검사의 입력 자료 — 지수·종목 등락과 기사 제목(지시문 속 '±5%' 같은 숫자는 빼고)
  const facts = [idxLine, list, lines].join('\n');
  const odd = (s) => inventedEvent(s, prompt) || strangePct(s, facts);
  let summary = tidy(j.summary).slice(0, 160);
  let items = (Array.isArray(j.items) ? j.items : [])
    .map((x) => { const h = heads[(parseInt(x && x.index, 10) || 0) - 1]; return h ? { t: h.title, link: h.link, src: h.source || '', ms: h.pubMs, why: tidy(x.why).slice(0, 120) } : null; })
    .filter((x, i, a) => x && a.findIndex((y) => y && y.t === x.t) === i).slice(0, 3);
  const bad = summary ? odd([summary, ...items.map((x) => x.why)].join(' ')) : null;
  const flip = ix.length > 0 && ix.every((x) => Math.abs(x.pct) >= 0.5 && Math.sign(x.pct) === Math.sign(ix[0].pct)) && headDir(summary) === -Math.sign(ix[0].pct);
  if (!summary || !items.length || bad || flip) {
    console.log(`    미국 장 마감 정리 요약 버림 — ${!summary ? '요약 없음' : !items.length ? '고른 기사 없음' : bad ? `입력에 없는 '${bad}'` : '지수와 반대 방향'}: ${summary}`);
    summary = ''; items = [];
  }
  const stocks = {};
  for (const x of Array.isArray(j.stocks) ? j.stocks : []) {
    const row = rs[(parseInt(x && x.no, 10) || 0) - 1], h = tidy(x && x.headline);
    if (!row || !h || stocks[row.code]) continue;
    const b = odd(h);
    if (b) console.log(`    미국 종목 진단 버림(${row.code} — 입력에 없는 '${b}'): ${h}`);
    else stocks[row.code] = { h: h.slice(0, 120) };
  }
  return { summary, items, stocks, model: r.model };
}

// ---------- 150차 — 지수가 크게 움직일 때 원인을 빨리(12/4 사용자 요청 — '갑자기 확 떨어질 때 이유조차 몰랐다, 왜 다 떨어지고 나서 분석이 돼') ----------
// 12/4 코스피 +2.98%→-5.01%·코스닥 -5.92%(오후 둘 다 매도 사이드카): 첫 원인 기사 '코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환'(12:50)이 12:55 코스피
// 기사 목록에 들어왔는데 AI 핵심은 12:20 판단('미국 AI 관련 투자 심리 악화와 단기 급등에 따른 차익 실현…')을 90분 재사용해 13:54에야 오픈AI가 나왔다. 코스닥은
// '코스닥 급락 이유' 검색이 어제·아침 기사만 물고 있다가 13:35에야 같은 기사가 들어왔고, 13:05 판단('외국인과 기관의 매도세가 집중…')을 이어 써 14:40에야 나왔다.
//  · 두 지수가 같은 방향(둘 다 ±1% 넘게)이면 서로의 오늘 기사를 함께 쓴다(mergeHeads — 시장 전체의 원인은 대개 같다 · fetch.mjs가 두 지수 기사를 먼저 받음)
//  · 판단 뒤에 원인을 담은 새 기사(causeWords의 낱말이 지금 판단에 하나도 없는 것)가 나오면 90분 안이어도 15분 뒤부터 다시(freshCause — 장중·급등락일 때만)
export const INDEX_POOL = 10, INDEX_CAUSE_GAP_MS = 15 * 60e3, INDEX_CAUSE_AHEAD = 2;
// 이 지수 기사 + 다른 지수의 오늘 기사(같은 소식은 하나) — 새 기사부터, 시세만 적은 글은 뒤로(googleNews와 같은 순서) · 10건까지
export function mergeHeads(own, peer, now = Date.now()) {
  const day = ymdIn(now, 'Asia/Seoul');
  const all = (Array.isArray(own) ? own : []).filter((h) => h && h.title);
  for (const h of Array.isArray(peer) ? peer : []) {
    if (h && h.title && Number.isFinite(h.pubMs) && ymdIn(h.pubMs, 'Asia/Seoul') === day && !all.some((p) => sameStory(p.title, h.title))) all.push(h);
  }
  return all.map((h, i) => ({ h, i, p: priceOnly(h.title) ? 1 : 0 }))
    .sort((a, b) => a.p - b.p || (b.h.pubMs || 0) - (a.h.pubMs || 0) || a.i - b.i).map((x) => x.h).slice(0, INDEX_POOL);
}
// 162차 — 오늘 핵심 기사가 아닌 지수 기사. ① 장중엔 오늘 개장 전에 나온 국내 '…마감' 기사(지난 장 마감 시황 — 12/8 09:29 코스피 '오늘의 핵심' 넷째가 12/7 17:05
// '코스피, 장중 등락 거듭 약보합 마감…'이었고, 09:20 코스닥 AI 핵심 '…코스닥 지수가 1.31% 하락'의 근거가 12/7 'AI 투심 위축 속 코스피 5220선 마감…코스닥도 0.58% 하락'이었다 ·
// 11/16~12/8 장중 274회차 중 44회차에 화면 앞 3건에 섞였고 10회차는 그날 개장 뒤 판단의 근거). 미국 장 마감 기사('뉴욕증시, … 하락 마감')는 오늘 원인일 수 있어 그대로
const US_MKT_RE = /뉴욕|나스닥|다우|S&P|월가|[美미]\s?(?:국\s?)?증시|Nasdaq|Dow\b|Wall\s?St/i;
export const pastCloseHead = (h, openMs) => !!h && Number.isFinite(h.pubMs) && h.pubMs < openMs && /마감/.test(String(h.title)) && !US_MKT_RE.test(String(h.title));
// ② 제목 속 지수 수준('코스피, 장중 5580 돌파'·'코스닥 700선')이 모두 지금 지수·전날 종가 ±5% 밖인 기사 — 지난 기사를 다시 올린 글(12/8 09:29 코스피 5,222에 TradingView가
// 01:19로 올린 '삼전·하이닉스 쌍끌이…코스피, 장중 5580 돌파 '새 역사'')·먼 전망('코스피 3900선까지 급락할 수도…')·회고('’9000피’ 때 팔린 ELS…') · 11/16~12/8 되짚기에서
// 수준이 든 지수 기사 267건 중 12건, 모두 그날 원인 아님. 수준은 제목에 그 지수 이름이 있을 때 코스피 2000~9999·코스닥 300~1500의 숫자(뒤에 %·억·원·년·월·'마감' 같은
// 말이 붙거나 더 긴 숫자의 일부면 아님 — '3,200억 순매수'·'2026년'·'[1201마감체크]'·'코스닥:122640') · 띠(bands)는 fetch.mjs가 지수 이름별로 levelBand로 넘긴다
const IDX_RANGE = { 코스피: [2000, 9999], 코스닥: [300, 1500] };
const LEVEL_RE = /(?<![\d.,])(\d{1,2},\d{3}|\d{3,4})(?:\.\d+)?(?!\d|,\d|\.\d|\s?(?:%|퍼센트|조|억|만|천|원|년|월|일|주|개|명|배|달러|위|호|차|건|가구|세대|종|곳|회|번|마감|bp))/g;
export const levelBand = (price, pct) => {
  if (!(price > 0)) return null;
  const prev = Number.isFinite(pct) && pct > -100 ? price / (1 + pct / 100) : price;
  return [Math.min(price, prev) * 0.95, Math.max(price, prev) * 1.05];
};
// 대괄호 꼬리표 속 숫자는 지수 수준이 아니다 — 12/4 코스닥 기사 '코스닥 반등의 ‘복병’ 된 CB…주가 급락에 불어난 잠재 매물 [투자360]'의 360(꼭지 이름)·'[1208 장중시황]'(날짜)
const TITLE_TAG_RE = /\[[^\]]*\]|【[^】]*】/g;
export function levelOff(title, bands) {
  const t = String(title ?? ''), lv = [];
  for (const m of t.replace(TITLE_TAG_RE, ' ').matchAll(LEVEL_RE)) {
    const v = Number(m[1].replace(/,/g, ''));
    for (const [name, [lo, hi]] of Object.entries(IDX_RANGE)) {
      const b = bands && bands[name];
      if (b && v >= lo && v <= hi && t.includes(name)) lv.push(v >= b[0] && v <= b[1]);
    }
  }
  return lv.length > 0 && lv.every((ok) => !ok);
}
// 원인 말(150차) — 제목에서 원인을 담은 말의 낱말: 따옴표 말 뒤 '에·發·여파·쇼크·충격·우려·공포·소식·탓'('…'오픈AI 매출부진'에 하락 전환' → 오픈AI·매출부진) ·
// '…發'('미국 AI發 투심 악화' → AI) · '… 소식에'·'… 우려에(로·속·확산)'·'… 여파'·'… 쇼크'·'… 충격'·'… 공포'·'… 탓'('오픈AI 매출 부진 소식에 코스닥 급락' → 오픈AI·매출).
// 지수·수급·등락·나라 이름 같은 흔한 말은 뺀다('외국인 매도 우려에 하락' → 없음) · '공포지수'처럼 뒤에 말이 붙으면 원인 말 아님 · 맨 앞 '[속보]' 같은 꼭지는 뗌
const CAUSE_COMMON = new Set(['코스피', '코스닥', '증시', '국내', '지수', '시장', '장중', '오전', '오후', '투자', '투심', '심리', '외국인', '외인', '기관', '개인', '매도', '매수', '매물', '차익', '차익실현', '실현', '단기', '급등', '급락', '하락', '상승', '반등', '반락', '전환', '낙폭', '확대', '사이드카', '프로그램', '대형주', '일제히', '동반', '미국', '美', '중국', '中', '일본', '日', '글로벌', '해외', '대외', '악재', '호재', '부진', '악화', '둔화', '우려', '소식', '여파', '쇼크', '충격', '공포', '관련', '주가', '주식', '업종', '종목', '속보', '사자', '팔자', '폭풍', '전강후약', '전약후강', '기대', '기대감', '훈풍', '리스크']);
const CAUSE_Q_RE = /['‘"“]([^'’"”]{2,30})['’"”]\s*(?:에|發|여파|쇼크|충격|우려|공포|소식|탓)/;
// 152차 — 원인 꼴 더함: '…발 악재·쇼크·훈풍…'(한글 '발' — 12/4 16:59 '…오픈AI발 악재에 코스피 5% 급락하며 휘청'이 원인 말 없음이었다) · '… 기대(감)에'
// ('증안펀드 기대에 코스닥 5%대 급등' — 11/27~12/3 지수 기사 12건 모두 그날 원인인데 원인 말 없음) · '… 악재·호재·훈풍·리스크에'('코스피, 美 반도체 훈풍에 장중 5600선 회복') ·
// '…기대에도·호재에도'는 거꾸로 말(그것에도 불구하고)이라 아님 · 흔한 말에 '사자·팔자'(외인 '사자'에 — 수급이지 원인이 아닌데 지수 기사 4건이 원인 말 '사자'였다)·
// '폭풍'(‘폭풍 매수’에)·'전강후약'(가격 흐름)·'기대·훈풍·리스크'(꼴 말) · 말 끊김에 물음표·느낌표('…5000선 반납한 이유는? 엔비디아發 반도체 충격' → 엔비디아,
// 151차까지는 '반납한·이유는'도 원인 말) · 낱말 끝 '발'은 뗌('트럼프발 관세 쇼크에' → 트럼프·관세 — 앞이 두 글자 넘을 때만, '반발·출발'은 그대로)
const CAUSE_MARK_RE = /發|발\s?(?:악재|쇼크|충격|공포|훈풍|호재|리스크|우려)|\s소식에|\s?우려(?:감)?(?:에|로|속|\s(?:확산|고조|부각|재부각))|\s기대(?:감)?(?:에|로|속)(?![가-힣])|\s(?:악재|호재|훈풍|리스크)(?:에|로|으로|속)(?![가-힣])|\s?(?:여파|쇼크|충격|공포|탓)(?:에|에도|로|으로|속)?(?![가-힣A-Za-z0-9])/;
export function causeWords(title) {
  const t = String(title ?? '').replace(/^\s*\[[^\]]{1,12}\]\s*/, '');
  const q = t.match(CAUSE_Q_RE);
  let phrase = q ? q[1] : '';
  if (!phrase) {
    const m = CAUSE_MARK_RE.exec(t);
    if (m) phrase = t.slice(0, m.index).split(/…|\.{2,}|[·,|?？!]/).pop().trim().split(/\s+/).slice(-3).join(' ');
  }
  return phrase.split(/[\s·,]+/).map((w) => w.replace(/^[^가-힣A-Za-z0-9]+|[^가-힣A-Za-z0-9]+$/g, '').replace(/^(.{2,})발$/, '$1')).filter((w) => w.length >= 2 && !CAUSE_COMMON.has(w));
}
// 판단 뒤 새 원인 기사(150차) — AI 판단(aiAt) 뒤에 나온 오늘 기사 중 원인 말이 있고 그 낱말이 지금 판단(요약·근거 기사 제목)에 하나도 없는 것(새 기사부터) ·
// 지금 방향과 반대인 제목은 뺌. 없으면 null
// 152차 — 지수가 움직였는데도 거꾸로 간 것을 다룬 글('[CES] 코스닥 7.7% 급락에도 레인보우로보틱스 12%↑…CES 기대에 로봇株 선방' — 11/23 되짚기에서
// 'CES 기대에'가 코스닥 급락의 새 원인으로 잡혔다)은 지수 원인 글이 아니라 뺌 — 지수 이름 뒤 '…급락에도·약세에도·하락세에도·급락 속에도'만
// ('美 기술주 약세에도 코스피 상승'처럼 다른 시장이 거꾸로 간 얘기는 그대로 · 종목 뉴스의 CONTRA_RE는 '…매도에도'까지 넓어 지수 원인('외인 매도에도 … 훈풍에 상승')을 놓침)
const IDX_CONTRA_RE = /(?:코스피|코스닥|증시|지수|시장)[^…·,]{0,12}?(?:급락|하락|약세|폭락|추락|급등|상승|강세|폭등)(?:장|세)?\s?(?:속)?에도/;
export function freshCause(heads, ai, aiAt, pct, now = Date.now()) {
  if (!ai || !Number.isFinite(aiAt)) return null;
  const day = ymdIn(now, 'Asia/Seoul');
  const flat = (s) => String(s ?? '').replace(/\s+/g, '').toLowerCase();
  const known = flat([ai.summary, ...(Array.isArray(ai.items) ? ai.items.map((x) => x && x.title) : [])].join(' '));
  return (Array.isArray(heads) ? heads : []).filter((h) => h && h.title && Number.isFinite(h.pubMs) && h.pubMs > aiAt && ymdIn(h.pubMs, 'Asia/Seoul') === day && !againstMove(h.title, pct) && !IDX_CONTRA_RE.test(h.title))
    .sort((a, b) => b.pubMs - a.pubMs)
    .find((h) => { const w = causeWords(h.title); return w.length > 0 && !w.some((x) => known.includes(flat(x))); }) || null;
}

// 지수 급등락 "핵심 이유" — 구글뉴스 헤드라인 + (키 있으면) AI 핵심 판단. (전 세계 접근 가능)
// prev(직전 reason)의 AI 판단은 같은 방향(급락/급등/보합)일 때만 이어 쓴다 — 방향이 바뀌면 이유도 달라지므로.
// aiSig = 그 판단을 만들 때의 입력(등락 1% 구간 + 헤드라인). 지금 입력과 비교해:
//  · 같으면 재사용
//  · 헤드라인만 바뀌어도 INDEX_AI_MIN_INTERVAL_MS 안에는 재사용(헤드라인은 수시로 바뀌어 한도를 금방 소모)
//  · 국내 장 시간이 아니면(마감 후·주말) 등락 구간이 그대로인 한 재사용 — 한도는 장중인 시장에 양보
//  · 새로 부르다 실패·보류되면 이전 판단을 유지하고, aiAt(분석 시각)을 남겨 화면에 '몇 시 분석'으로 보여준다.
// 재사용은 이전에 AI가 '성공'했을 때만. 실패(null)까지 재사용하면 한도가 풀려도 다시 시도하지 않는다.
export const INDEX_AI_MIN_INTERVAL_MS = 90 * 60 * 1000;
// 153차 — 판단 뒤 이만큼(%p) 더 움직이면 90분 안이어도 다시(장중) · 텔레그램 지수 급변 알림의 기본 폭과 같음
export const INDEX_JUMP_PCT = 1.5;
// 그날(한국 날짜) 국내 정규장 개장 시각(ms — 수능일 등은 krHours) · 154차
export const krOpenAt = (ms) => { const d = new Date(ms + 9 * 3600e3); return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 9 * 3600e3 + krHours(ms)[0] * 60e3; };
// open: 국내 시장이 열려 있는지(기본은 시계 기준 장 시간 — 호출부가 시세의 '마감' 상태로 휴장일을 반영해 넘긴다)
// 검색어·방향 구간 — 보합(±1% 안쪽)은 장중엔 '장중' 기사, 장 밖엔 '증시 마감' 기사(67차 — 장중에 '증시 마감'을 찾으면 어제 마감 기사만 나왔다)
export function indexQuery(name, changePct, open) {
  const dir = changePct <= -1 ? 'down' : changePct >= 1 ? 'up' : 'flat';
  return { dir, q: dir === 'down' ? `${name} 급락 이유` : dir === 'up' ? `${name} 급등 이유` : open ? `${name} 장중` : `${name} 증시 마감` };
}
export const indexNews = (q) => googleNews(q, true, 2);
// items: 미리 받은 이 지수 기사(150차 — fetch.mjs가 두 지수 기사를 먼저 받는다 · 없으면 여기서 받음) · peer: 같은 방향으로 크게 움직이는 다른 지수의 기사(함께 씀)
export async function getIndexReason(name, changePct, prev = null, now = Date.now(), open = isKrSession(now), { items: got = null, peer = null, bands = null } = {}) {
  const { dir, q } = indexQuery(name, changePct, open);
  // (aiSig가 없던 이전 형식은 sig가 곧 판단 당시 입력)
  // 판단 근거 검색어(aiQuery, 68차) — 장중엔 지금 검색어와 다른 기사로 만든 판단을 90분 안이어도 다시 한다(67차 직전 13:45 '증시 마감' 기사로 만든
  // '…코스피가 하락 마감했습니다'가 재사용으로 남던 것). aiQuery가 없던 예전 판단은 보합이면 모름(장중이면 다시), 급등락은 검색어가 늘 같아 그대로
  const basisQ = prev && (prev.aiQuery ?? (prev.dir === 'flat' ? null : prev.query));
  // aiPct = 판단할 때의 등락(137차 — 예전 판단엔 없어 aiSig의 1% 구간으로 어림)
  const keep = prev && prev.dir === dir && prev.ai && !(open && basisQ !== q)
    ? { ai: prev.ai, aiAt: prev.aiAt ?? null, aiSig: prev.aiSig ?? prev.sig ?? null, aiQuery: basisQ, aiPct: Number.isFinite(prev.aiPct) ? prev.aiPct : Number(sigMove(prev.aiSig ?? prev.sig) || NaN) }
    : { ai: null, aiAt: null, aiSig: null, aiQuery: null, aiPct: null };
  try {
    // 162차 — 오늘 핵심 기사가 아닌 것(장중의 지난 장 국내 마감 기사·제목 속 지수 수준이 지금과 동떨어진 기사)은 빼고 고른다(화면 기사·AI 입력 모두)
    const openMs = krOpenAt(now), fit = (list) => (Array.isArray(list) ? list : []).filter((h) => h && !(open && pastCloseHead(h, openMs)) && !levelOff(h.title, bands));
    const items = mergeHeads(fit(Array.isArray(got) ? got : await indexNews(q)), peer && fit(peer), now);
    const sig = `${Math.round(changePct ?? 0)}|${items.slice(0, 4).map((i) => i.title).join('|')}`;
    let { ai, aiAt, aiSig, aiQuery, aiPct } = keep;
    // 137차 — 보합(±1%) 안에서도 판단 때와 방향이 뒤집혀 0.5%p 넘게 움직였으면 90분 안이어도 다시(12/2 13:45 코스닥 +0.75%에 만든 '…코스닥 지수가 0.75% 상승세'가
    // 오전 상승분을 다 내준 15:10 -0.19%에도 남았다 — 등락 1% 구간이 달라져도 90분 안이면 다시 쓰던 탓) · ±0.2%처럼 0 언저리의 작은 흔들림은 그대로
    const flipped = Number.isFinite(aiPct) && Math.sign(changePct) !== Math.sign(aiPct) && Math.abs(changePct - aiPct) >= 0.5;
    // 153차 — 장중에 판단 때보다 1.5%p 넘게 더 움직였으면(같은 방향 구간 안 — 12/4 코스피 -2%대에 만든 판단이 -4%대까지 남던 것) 90분 안이어도 다시.
    // 텔레그램 지수 급변 알림(alerts.mjs)이 그때 판단을 붙이고, 그 뒤 새 판단은 '[지수 급변 원인]'으로 한 번 더 보낸다
    const jumped = open && Number.isFinite(aiPct) && Math.abs(changePct - aiPct) >= INDEX_JUMP_PCT;
    const recent = ai && aiAt != null && now - aiAt >= 0 && now - aiAt < INDEX_AI_MIN_INTERVAL_MS && !flipped && !jumped;
    const settled = !open && sigMove(aiSig) === sigMove(sig); // 장 밖(휴장 포함) + 등락 그대로 → 뉴스만 바뀜
    // 장이 끝나면 다른 검색어(보합의 '장중')로 만든 판단을 마감 기사로 한 번 다시(73차) — 오늘 날짜에 제목에 '마감'이 든 기사가 나온 뒤에만(마감 직후엔
    // 어제 마감 기사뿐일 수 있다). 11/13 코스피 -0.98%: 15:25 '장중' 기사로 만든 '…코스피가 하락세로 돌아섰습니다'가 등락 구간이 그대로라 마감 뒤·주말 내내 남았다.
    // 장중엔 검색어가 다른 판단을 이미 버려(68차) 해당 없고, 급등락은 장 안팎 검색어가 같아 해당 없다
    const kstDay = ymdIn(now, 'Asia/Seoul');
    const closeRedo = aiQuery !== q && items.some((i) => Number.isFinite(i.pubMs) && ymdIn(i.pubMs, 'Asia/Seoul') === kstDay && /마감/.test(i.title));
    // 150차 — 판단 뒤에 새 원인 기사가 나오면 90분 안이어도 15분 뒤부터 다시(장중·급등락일 때만 · 한도 2번까지 앞당김). 다시 판단하면 aiAt이 지금이 되어
    // 그 기사로 또 부르지 않는다(그 뒤에 나온 새 원인 기사만) · 부르지 못하면(한도 대기) 다음 회차에 다시
    const cause = open && dir !== 'flat' && ai && aiAt != null && now - aiAt >= INDEX_CAUSE_GAP_MS ? freshCause(items, ai, aiAt, changePct, now) : null;
    // 154차 — 장중 급등락(±1% 넘게)인데 지금 방향의 판단이 오늘 개장 뒤 것이 아니면(그날 첫 판단 · 방향이 바뀌어 지난 판단을 버린 때 · 지난 장 판단을 이어 쓰는 때) 한도를
    // 2번까지 앞당겨 부른다(INDEX_CAUSE_AHEAD — 150차 새 원인 기사와 같은 몫). 12/7(월) 09:15 코스피·코스닥 +1%대: 금요일 급락 판단을 버렸지만 시간 배분 몫이
    // 0이라(월요일 아침은 한도일이 미국 일요일이라 미국 장 몫이 없어 09:15 몫이 2번뿐인데 07:01·08:31 큰 소식이 먼저 씀) 코스피는 보합이 된 09:20에야, 코스닥은
    // 09:25 회차에도 판단이 없었다 · 하루 총량은 그대로(앞당긴 만큼 뒤 몫에서 갚음)
    const first = open && dir !== 'flat' && !(ai && aiAt >= krOpenAt(now));
    if (!ai || closeRedo || (aiSig !== sig && !recent && !settled) || cause) {
      const fresh = await aiCoreNews(name, changePct, items, now, open, cause ? { ahead: INDEX_CAUSE_AHEAD, fresh: cause, since: aiAt } : first ? { ahead: INDEX_CAUSE_AHEAD } : {});
      if (fresh) { ai = fresh; aiAt = now; aiSig = sig; aiQuery = q; aiPct = changePct; }
    }
    return { dir, query: q, headlines: items.slice(0, 4), ai, aiAt, aiSig, aiQuery, aiPct: Number.isFinite(aiPct) ? aiPct : null };
  } catch { return { dir, query: q, headlines: [], ...keep }; }
}
