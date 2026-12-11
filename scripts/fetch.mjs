// pages/scripts/fetch.mjs
// GitHub Actions가 주기적으로 실행 → 시세·뉴스를 받아 docs/data/*.json 으로 저장한다.
// (GitHub Pages는 이 JSON을 정적으로 서빙. 브라우저는 같은 출처라 CORS 문제 없음.)
//
// 예외 처리 원칙:
//  - 일시적 API 실패로 받은 "빈 결과"로 기존의 정상 데이터를 덮어쓰지 않는다(기존 파일 유지).
//  - 한 종류(지수/시세/뉴스)가 실패해도 나머지는 계속 갱신한다.
//  - 어떤 오류가 나도 프로세스는 정상 종료(exit 0)하여 Action을 실패로 만들지 않는다.
//  - 우리 쪽 벽시계 타임스탬프를 저장하지 않는다 → 실제 데이터가 바뀔 때만 커밋되도록(장 마감/주말 무한커밋 방지).
//  - 파일은 원자적으로 쓴다(임시 파일 → 이름 변경) → 중간에 끊겨도 반쯤 쓴 JSON이 남지 않는다.
//
// `node scripts/fetch.mjs`로 실행하면 바로 1회 갱신한다. 다른 모듈(자체 테스트)은 run()을 가져다 쓴다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getMarket, getQuotes, getUsExt, getNews, getHistory, carryHiAt, preCloseFix, getStockInvestors, getIndexFlow, getIndexReason, indexQuery, indexNews, levelBand, overnightDue, getOvernight, overnightCo, usSectorFor, aiStockAnalysis, aiStockBriefs, BRIEF_MAX, ANALYSIS_PV, aiThemes, themeHeads, themeFirsts, themeOut, themeDue, themeClean, themeTone, themeMentions, againstMove, themeAm, themeFresh, themeSince, THEME_EARLY_AHEAD, calmExpected, aiExtBriefs, extMovers, extHeads, extDue, extRel, extSame, EXT_AHEAD, toneTail,
  getSidecarNews, sidecarEvents, mergeMeasures, getMacroNews, macroDue,
  usCloseOf, usCloseWindow, usCloseDue, getUsCloseNews, usCloseHeads, aiUsClose, US_CLOSE_AHEAD, US_CLOSE_ROWS,
  aiStatus, aiGate, aiRoom, noteAiSkipped, aiModels, setAiBudget, resetState, STOCK_ANALYSIS_THRESHOLD, pickReasonNews, strongNews, weakTitle, tagSentiment, krBaseName,
  aiNoCauseOf, noCauseLine, PROMO_RE, MA_CAUSE_RE, seedFullTitles, newsFeed, dealNames, THEME_SESSION_AHEAD,
} from './sources.mjs';
import { startBudget, toStored, totalUsed, capacity, inSession, isKrSession, nextAllowanceAt, closedCheckDay, usExtWindow, usAfterPostSameDay, krHours, fastNews } from './aibudget.mjs';
import { validateWatchlist, writeJsonAtomic, analysisSig, sigMove, nearSig, newsOnlySig, manifestOf, prevWeekday } from './util.mjs';
import { dartEnabled, resetDart, dartHalted, ensureCorpTable, getDisclosures, MINOR_DISC_RE, VAGUE_DISC_RE, discDir, discSeen } from './dart.mjs';
import { calendarDue, buildCalendar, macroEvents } from './calendar.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 한 회차에 새로 호출할 AI 종합분석 최대 건수 — 한 번에 몰아 쓰지 않게 하는 상한. 초과분은 이전 분석을
// 유지한 채 다음 회차로 미룬다. 하루 총량은 aibudget.mjs가 장 시간에 맞춰 나눠 준다(무료 한도가 하루 수십 회뿐).
const AI_CALLS_PER_RUN = 4;
// 장중 기사만 바뀐 재분석 간격(81차, util newsOnlySig) — 새 공시·수급·큰 등락 변화·방향 바뀜·장 마감 뒤는 지금처럼 바로
const NEWS_REDO_MS = 60 * 60 * 1000;

// 자주 안 바뀌는 데이터는 매 회차(5분) 받지 않는다 — 비공식 API 과호출(차단 위험)·뉴스 변동에 따른 AI 재분석·커밋을 줄인다.
// 시각 기준(정시부터 N분마다 첫 5분 안에 도는 회차)이라 '언제 받았는지'를 파일에 따로 적지 않아도 된다(불필요한 커밋 방지).
// 그 사이 회차와 실패한 종목은 직전 값을 그대로 쓴다. 새로 추가된 종목은 바로 받는다.
// 뉴스·공시는 그 종목 시장이 움직이는 시간대엔 회차마다(5분 — 182차, FAST_KINDS · aibudget.mjs fastNews)
const REFRESH_MIN = { history: 30, investors: 30, news: 15, disclosures: 15 };
const FAST_KINDS = new Set(['news', 'disclosures']);

// 급등락 기록(moves.json) — AI 분석 기준(±2%)과 같은 날만, 120일·종목당 20건까지. 날짜는 그 시장 현지 날짜(YYYYMMDD)
const MOVE_KEEP_DAYS = 120, MOVE_KEEP_N = 20, MOVE_REASON_MAX = 140;
const MARKET_TZ = { KR: 'Asia/Seoul', US: 'America/New_York' };
const ymdIn = (ms, timeZone) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms).replace(/-/g, '');
// 시세의 뉴욕 날짜(194차 — 미국 장 마감 정리가 그 장의 시세인지) · 시각을 모르면 ''
const usDay = (q) => { const t = Date.parse(q && q.asOf); return Number.isFinite(t) ? ymdIn(t, MARKET_TZ.US) : ''; };

// 화면이 받는 파일의 내용 지문(manifest.json)은 util.mjs의 manifestOf — 개장 직후 집중 갱신(burst.mjs)도 같은 것을 쓴다

// 설정 검증: 고칠 수 있는 항목(앞자리 0 누락·소문자 티커)은 고치고, 틀린 항목은 빼며 이유를 로그로 남긴다.
function readConfig(root) {
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'watchlist.json'), 'utf8'));
    const { items, warnings } = validateWatchlist(cfg);
    warnings.forEach((w) => console.warn('  ! watchlist:', w));
    if (!items.length) throw new Error('watchlist.json에 유효한 종목이 없습니다');
    return items;
  } catch (e) {
    console.error('  ✗ config 읽기 실패 — 기존 데이터 유지:', e.message);
    return null;
  }
}

// 그날 시장 조치(quotes.json measures — 화면 '한눈에' 국내 칸 위 한 줄). 서킷브레이커는 시세의 시장 전체 정지(halt 'market') 종목의
// 상장 시장·정지 시각, 사이드카는 뉴스 속보(국내 장 시간에만 받음 — 그 시장 지수가 같은 방향으로 2% 넘게 움직였을 때만 믿는다)
async function marketMeasures(prev, quotes, indices, now) {
  const found = [];
  for (const q of quotes) {
    if (!q.ok || q.market !== 'KR' || q.halt !== 'market' || (q.exch !== 'KOSPI' && q.exch !== 'KOSDAQ')) continue;
    const t = Date.parse(q.haltAt);
    found.push({ kind: 'cb', mk: q.exch, at: new Date(Number.isFinite(t) ? t : now).toISOString() });
  }
  if (isKrSession(now)) {
    try {
      const sym = { KOSPI: '^KS11', KOSDAQ: '^KQ11' };
      for (const e of sidecarEvents(await getSidecarNews(), now)) {
        const p = (indices || []).find((i) => i && i.symbol === sym[e.mk])?.changePct;
        if (Number.isFinite(p) && Math.abs(p) >= 2 && Math.sign(p) === (e.dir === 'sell' ? -1 : 1)) found.push(e);
      }
    } catch (e) { console.error('    사이드카 뉴스 실패:', e.message); }
  }
  return mergeMeasures(prev, found, now);
}

// 1회 갱신. root/dataDir를 바꿔 임시 폴더에서도 돌릴 수 있다(자체 테스트용). 쓴 파일 목록을 돌려준다.
// now: 이번 회차 기준 시각 — AI 예산 배분·분석 시각 기록에 쓴다(테스트는 고정 시각을 넘긴다).
// refreshAll: 과거 시세·수급·뉴스를 간격과 상관없이 모두 새로 받는다(자체 테스트용, 아래 REFRESH_MIN 참고).
// calendar: 공시 일정 달력 단계(3시간마다) — 자체 테스트는 그 단계를 보는 테스트에서만 켠다
// macro: 시장 일정 소식 단계(180차) — 자체 테스트는 그 단계를 보는 테스트에서만 켠다(다른 테스트의 뉴스 요청 수가 흔들리지 않게)
// fast: 뉴스·공시를 그 시장이 움직이는 시간대엔 회차마다(182차) — 자체 테스트는 그 단계를 보는 테스트에서만 켠다(넣어 둔 뉴스로 보는 테스트가 흔들리지 않게)
// usClose: 미국 장 마감 정리(194차, 6-0) — 자체 테스트는 그 단계를 보는 테스트에서만 켠다 · extWhy: 애프터마켓 이유(85차) — 194차부터 봇도 기본으로 끔(미국은 장 마감 정리 한 번만)
export async function run({ root = ROOT, dataDir = path.join(root, 'docs', 'data'), now = Date.now(), refreshAll = false, calendar = true, themes = true, extWhy = false, macro = true, fast = true, usClose = true } = {}) {
  resetState(); // 회차마다 캐시·AI 상태를 새로 시작
  fs.mkdirSync(dataDir, { recursive: true });
  const written = [];
  const write = (name, obj) => {
    writeJsonAtomic(path.join(dataDir, name), obj);
    written.push(name);
    console.log(`  ✓ data/${name} 갱신`);
  };
  const readJson = (name) => {
    try { return JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8')); } catch { return null; }
  };
  // 봇만 쓰는 기록(state/ — 사이트엔 안 올림, 봇이 data와 함께 커밋): 일봉을 새로 받은 시각·종목(209차 — 정규장 종가 다시 맞춤)
  const statePath = (name) => path.join(root, 'state', name);
  const readState = (name) => {
    try { return JSON.parse(fs.readFileSync(statePath(name), 'utf8')); } catch { return null; }
  };

  // AI 하루 예산 — 직전 회차까지 쓴 기록(status.json)을 이어받는다. 한도일(미 태평양시 날짜)이 바뀌었으면 새로 시작.
  const prevStatus = readJson('status.json');
  const budget = startBudget(prevStatus?.budget, now);
  setAiBudget(budget);

  const items = readConfig(root);
  if (!items) return { written, items: 0 };
  console.log(`[fetch] ${items.length}개 종목 갱신 시작…`);
  // 검색 목록(stocklist.json, 매일 봇이 만듦) — 상장 시장(시장 대비 비교)·미국 영문명(뉴스 관련도)에 쓴다. 없으면 둘 다 생략
  const stockList = readJson('stocklist.json');
  const exchOf = new Map([
    ...(stockList?.kr || []).filter((r) => Array.isArray(r) && r[0] && typeof r[2] === 'string').map((r) => [r[0], r[2]]),
    ...(stockList?.us || []).filter((r) => Array.isArray(r) && r[0] && typeof r[3] === 'string').map((r) => [r[0], r[3]]),
  ]);
  // 미국 종목의 영문 회사명 — 뉴스 관련도(5)·큰 소식 관련 종목(6-2, 94차 — 다른 종목 기사 제목의 'Nvidia'·'Apple')에 쓴다
  const usEn = new Map((stockList?.us || []).filter((r) => Array.isArray(r) && r[0]).map((r) => [r[0], r[2] || '']));
  const withEn = (it) => (it.market === 'US' ? { ...it, en: usEn.get(it.code) || '' } : it);
  const quotesByCode = {}; // 종목별 등락률을 종합분석 대상 선별에 사용
  const history = {};      // 종합분석에서 추세 입력으로 재사용
  const investors = {};    // 종합분석에서 수급 입력으로 재사용
  const news = {};         // 종합분석에서 뉴스 입력으로 재사용

  // 1) 지수 + 분위기 + 급등락 핵심 이유/수급 브리핑
  const prevBriefs = (readJson('market.json') || {}).briefs || []; // 지수 AI 재사용용(직전 reason)
  let marketNow = null; // 2) 시장 조치에서 지수 방향 확인용 · 6) 종목 AI 분석의 시장 흐름
  let measuresNow = null; // 6) 종목 AI 분석의 시장 흐름(그날 시장 조치, 30차)
  try {
    const market = await getMarket(now); // 회차 시각 — 미국 지수 선물 등락의 기준(지난 미국 정규장 마감, 187차)
    marketNow = market;
    if (market?.indices?.length) {
      market.indices = calmExpected(market.indices, now); // 동시호가 시작 직후(08:55 전) 예상 지수는 어제 종가·0%로
      try {
        const briefs = [];
        const plan = [['KOSPI', '^KS11', '코스피'], ['KOSDAQ', '^KQ11', '코스닥']].map(([naverSym, ySym, nm]) => {
          const idx = market.indices.find((i) => i.symbol === ySym);
          const changePct = idx?.changePct ?? 0;
          const prevBrief = prevBriefs.find((b) => b.key === naverSym), prevReason = prevBrief?.reason || null;
          // 장 시간이어도 시세가 '마감'이면(휴장일) 장 밖으로 본다 — 등락이 그대로인데 뉴스만 바뀐 재판단 방지
          const open = isKrSession(now) && idx?.marketStatus !== 'CLOSE';
          // 개장 전(동시호가)엔 아직 오늘 움직임이 없다 — 예상 지수로 '급락 이유'를 찾거나 AI를 부르지 않고 지난 장 판단을 그대로 둔다(화면 '지난 장 핵심')
          const pre = idx?.marketStatus === 'PREOPEN' && prevReason;
          return { naverSym, nm, idx, changePct, prevBrief, prevReason, open, pre, ...indexQuery(nm, changePct, open) };
        });
        // 150차 — 두 지수 기사를 먼저 받아, 같은 방향으로 크게 움직이면(둘 다 급락·급등) 서로의 오늘 기사를 함께 쓴다(12/4 코스닥 검색은 어제·아침 기사만 물고 있었다)
        const got = await Promise.all(plan.map((p) => (p.pre ? null : indexNews(p.q).catch(() => null))));
        // 162차 — 지수 이름별 수준 띠(지금 지수·전날 종가 ±5%) — 제목 속 수준이 모두 띠 밖인 기사(다시 올린 지난 기사·먼 전망)는 핵심 기사에서 뺀다
        const bands = Object.fromEntries(plan.map((p) => [p.nm, levelBand(p.idx?.price, p.changePct)]));
        for (const [k, p] of plan.entries()) {
          const { naverSym, nm, idx, changePct, prevBrief, prevReason, open, pre } = p, o = plan[1 - k];
          const peer = p.dir !== 'flat' && o.dir === p.dir ? got[1 - k] : null;
          const [flow0, reason] = await Promise.all([getIndexFlow(naverSym), pre ? prevReason : getIndexReason(nm, changePct, prevReason, now, open, { items: got[k], peer, bands })]);
          // 139차 — 개장 전(동시호가)엔 오늘 수급이 아직 0이라(화면 '외국인 0억·기관 0억·개인 0억 · 오늘') 지난 장 확정치를 그대로 둔다(화면 '12/3 기준') —
          // 장이 열려 숫자가 생기면 오늘 값 · 지난 값도 없거나 0이면 받은 그대로
          const noFlow = (f) => !f || (!f.personal && !f.foreign && !f.institution);
          const flow = idx?.marketStatus === 'PREOPEN' && noFlow(flow0) && !noFlow(prevBrief?.flow) ? prevBrief.flow : flow0;
          briefs.push({ key: naverSym, name: nm, changePct, price: idx?.price ?? null, flow, reason });
        }
        market.briefs = briefs;
      } catch (e) { console.error('    브리핑 실패:', e.message); }
      write('market.json', market);
    } else console.warn('  ! 지수 데이터 비어 있음 — market.json 유지');
  } catch (e) { console.error('  ✗ 지수 실패 — market.json 유지:', e.message); }

  // 1-2) 간밤 미국(141차) — 국내 평일 아침(06:10~10:00)에만 업종 대표 ETF의 지난 미국 정규장 등락·'뉴욕증시 마감' 기사를 받는다.
  //      못 받으면 직전 파일 그대로 · 쓰기는 과거 시세 뒤(3-2 — 189차 지난 연동 기록을 그 회차 과거 시세로 셈해 함께)
  let nxGot = null;
  if (overnightDue(now)) {
    try {
      nxGot = await getOvernight(now);
      if (!nxGot) console.warn('  ! 간밤 미국 비어 있음 — overnight.json 유지');
    } catch (e) { console.error('  ✗ 간밤 미국 실패 — overnight.json 유지:', e.message); }
  }

  // 2) 보유 종목 시세
  try {
    const quotes = await getQuotes(items);
    quotes.forEach((q) => { quotesByCode[q.code] = q; });
    // 상장 시장(검색 목록 기준: 국내 KOSPI·KOSDAQ, 미국 NASDAQ·NYSE 등) — 화면이 종목마다 같은 시장 지수와 비교한다
    for (const q of quotes) { const e = exchOf.get(q.code); if (e) q.exch = e; }
    // AI를 꺼 둔 종목(종목 편집) — 화면이 그 카드에 AI 대기 안내를 띄우지 않고, 편집 창이 지금 상태를 알 수 있게
    const aiOff = new Set(items.filter((it) => it.ai === false).map((it) => it.code));
    for (const q of quotes) if (aiOff.has(q.code)) q.ai = false;
    if (quotes.some((q) => q.ok)) {
      const prevQuotesFile = readJson('quotes.json');
      // 미국 시간외 가격(ext) — 정규장 밖 종목에만. 시간외 시간대(프리 04:00~09:30·애프터 16:00~20:00 ET)에만 새로 받고,
      // 그 밖이거나 받기 실패면 직전 값을 이어 쓴다 — 단 마지막 정규장 체결(asOf) 뒤의 거래일 때만(새 정규장이 열리면 버림).
      // 등락은 정규장 종가(price) 대비. 정규장 중엔 붙이지 않는다(정규장 가격이 곧 최신).
      // 애프터마켓이 끝난 같은 날 밤엔 직전 값이 없는 종목(배포 직후·새로 추가)만 한 번 받아 마지막 시간외 가격을 채운다
      const win = usExtWindow(now), late = usAfterPostSameDay(now);
      const prevExt = new Map((prevQuotesFile?.quotes || []).filter((q) => q && q.ext).map((q) => [q.code, q.ext]));
      let extFresh = 0, extKept = 0;
      for (const q of quotes) {
        if (!q.ok || q.market !== 'US' || q.marketStatus === 'OPEN' || !(q.price > 0)) continue;
        let ext = null;
        if (win || (late && !prevExt.has(q.code))) {
          try { ext = await getUsExt(q.code); if (ext) extFresh++; }
          catch (e) { console.error(`    시간외 실패(${q.code}):`, e.message); }
        }
        if (!ext) { ext = prevExt.get(q.code) || null; if (ext) extKept++; }
        const lastRegular = +new Date(q.asOf);
        if (!ext || !(ext.price > 0) || !Number.isFinite(ext.at) || (Number.isFinite(lastRegular) && ext.at <= lastRegular)) continue;
        const change = ext.price - q.price;
        q.ext = { session: ext.session === 'pre' ? 'pre' : 'post', price: ext.price, change: Math.round(change * 10000) / 10000,
          changePct: Math.round((change / q.price) * 10000) / 100, at: ext.at };
      }
      if (win || extKept) console.log(`  · 미국 시간외: 새로 ${extFresh}건 · 직전 값 ${extKept}건${win ? ` (${win === 'pre' ? '프리마켓' : '애프터마켓'} 시간대)` : ''}`);
      // 국내 정규장 뒤 시세(34차) — 네이버 종목 시세는 정규장이 끝난 뒤에도 '장중'으로 오고, 16시부터는 시간외 단일가 체결이 섞여 가격·등락이 바뀐다
      // (11/06 18시 삼성전자가 정규장 종가 188,700원 -6.35% 대신 190,900원 -5.26% — 지수는 정규장 종가라 비교도 어긋남, 설명서는 '큰 가격 = 정규장 종가').
      // 정규장이 끝났는지는 지수(코스피·코스닥 모두 '마감')로 본다(수능일처럼 늦게 닫는 날도 맞게). 끝났으면 ① 상태 '마감' ② 정규장 종가를 지킨다 —
      // 종가 뒤 시간외 단일가 전(마감 30분 뒤 — 평소 16시, 수능일 17시 · 46차) 값에 closeFix를 남겨 이어 쓰고, 그 회차를 놓쳤으면(배포 직후 등) 야후 일봉의 그날 종가 ③ 정규장 뒤 가격은 ext(화면 '시간외' 줄)
      const krIdx = ((marketNow?.indices?.length ? marketNow.indices : readJson('market.json')?.indices) || []).filter((i) => i && (i.symbol === '^KS11' || i.symbol === '^KQ11'));
      if (krIdx.length && krIdx.every((i) => i.marketStatus === 'CLOSE')) {
        const prevKr = new Map((prevQuotesFile?.quotes || []).filter((q) => q && q.market === 'KR').map((q) => [q.code, q]));
        const hist = readJson('history.json') || {};
        const kstMin = (ms) => { const d = new Date(ms + 9 * 3600e3); return d.getUTCHours() * 60 + d.getUTCMinutes(); };
        const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        const REG = ['price', 'prevClose', 'change', 'changePct', 'open', 'high', 'low', 'volume', 'asOf'];
        // 정규장 종가 다시 맞춤(209차) — 마감 30분 뒤(평소 16시·수능일 17시)에 새로 받은 야후 일봉의 그날 종가(원 단위 · 그 회차에 새로 받은 종목만 — state/histfresh.json).
        // 11/30 15:31 회차의 네이버 값이 삼성전자·SK하이닉스는 아직 종가 동시호가 중 표시값(15:20 값 187,800원·1,201,000원)이었는데 그대로 굳어 다음 날 아침까지
        // +4.86%·+8.20%(공식 191,700원 +7.04%·1,237,000원 +11.44%)로 보였고 급등락 기록도 그 값이었다. 야후 일봉의 그날 종가는 11/18~12/10 17거래일 모두 마감 30분 뒤
        // 받은 것(16:05·16:30 파일 · 수능일은 17:01)부터 공식 종가와 같았고 15:3x에 받은 것은 대부분 달랐다. 이 회차가 읽는 일봉은 직전 회차까지 받은 것(일봉은 아래 3)에서 받음)
        const hf = readState('histfresh.json');
        const postCloseOf = (code, day, closeMin) => {
          if (!hf || !Number.isFinite(hf.at) || !Array.isArray(hf.codes) || !hf.codes.includes(code) || ymdIn(hf.at, MARKET_TZ.KR) !== day || kstMin(hf.at) < closeMin + 30) return NaN;
          const h = hist[code], n = Array.isArray(h?.closes) && Array.isArray(h?.dates) ? Math.min(h.closes.length, h.dates.length) : 0;
          return n && Number.isFinite(h.dates[n - 1]) && ymdIn(h.dates[n - 1], MARKET_TZ.KR) === day ? Math.round(h.closes[n - 1]) : NaN;
        };
        // 넥스트레이드 애프터마켓 체결가(95차, 11/20 사용자 요청) — 마감 뒤 30분(평소 15:30~16:00, 수능일 16:30~17:00)은 종가를 지키느라 시간외 가격이 없는데
        // 넥스트레이드는 체결 중이다(11/19 16:50 삼성전자 넥스트레이드 196,400원·화면 시간외 줄 없음 — 그 뒤 시간외 줄은 넥스트레이드 값과 거의 같았다).
        // 시간외 가격이 없을 때만, 그날 마감 뒤 애프터마켓 체결이 있었으면(장 구분 'AFTER_MARKET'·거래량 > 0) 그 가격 — 등락은 정규장 종가 대비, 화면은 '시간외' 그대로
        const toNum = (v) => Number(String(v ?? '').replace(/,/g, ''));
        const nxtAfter = (q, day, closeMin) => {
          const o = q.over, price = o ? toNum(o.overPrice) : NaN, t = o ? Date.parse(o.localTradedAt) : NaN;
          if (!o || o.tradingSessionType !== 'AFTER_MARKET' || !(price > 0) || !(toNum(o.accumulatedTradingVolumeRaw) > 0) || !Number.isFinite(t) || ymdIn(t, MARKET_TZ.KR) !== day || kstMin(t) < closeMin || !(q.price > 0)) return null;
          const change = price - q.price;
          return { session: 'post', src: 'nxt', price, change: Math.round(change * 100) / 100, changePct: Math.round((change / q.price) * 10000) / 100, at: t };
        };
        let fixed = 0, after = 0, refixed = 0;
        for (const q of quotes) {
          if (!q.ok || q.market !== 'KR' || !(q.price > 0) || q.marketStatus === 'PREOPEN') continue;
          const at = +new Date(q.asOf);
          if (!Number.isFinite(at)) continue;
          q.marketStatus = 'CLOSE';
          const day = ymdIn(at, MARKET_TZ.KR), p = prevKr.get(q.code), pAt = p ? +new Date(p.asOf) : NaN;
          let reg = null, fromPrev = false;
          if (p && p.closeFix && p.price > 0 && Number.isFinite(pAt) && ymdIn(pAt, MARKET_TZ.KR) === day) {
            reg = Object.fromEntries(REG.map((k) => [k, p[k]])); fromPrev = true;
            const c = postCloseOf(q.code, day, krHours(at)[1]);
            if (c > 0 && c !== reg.price && reg.prevClose > 0 && Math.abs(c - reg.price) * 10 <= reg.price) { // 굳힌 값이 동시호가 중 표시값이었으면(209차 — 10% 넘게 다르면 잘못 받은 봉일 수 있어 그대로)
              const change = c - reg.prevClose;
              Object.assign(reg, { price: c, change: Math.round(change * 100) / 100, changePct: Math.round((change / reg.prevClose) * 10000) / 100 });
              if (reg.high > 0 && c > reg.high) reg.high = c;
              if (reg.low > 0 && c < reg.low) reg.low = c;
              refixed++;
            }
          }
          else if (kstMin(at) < krHours(at)[1] + 30) { q.closeFix = 1; fixed++; const nx = nxtAfter(q, day, krHours(at)[1]); if (nx) { q.ext = nx; after++; } continue; } // 시간외 단일가 전 — 이 값이 정규장 종가(시간외 줄은 넥스트레이드 애프터마켓, 95차)
          else {
            const h = hist[q.code], n = Array.isArray(h?.closes) && Array.isArray(h?.dates) ? Math.min(h.closes.length, h.dates.length) : 0;
            const c = n ? h.closes[n - 1] : NaN, cAt = n ? h.dates[n - 1] : NaN;
            if (c > 0 && Number.isFinite(cAt) && ymdIn(cAt, MARKET_TZ.KR) === day && q.prevClose > 0) {
              const change = c - q.prevClose;
              reg = { price: c, change: Math.round(change * 100) / 100, changePct: Math.round((change / q.prevClose) * 10000) / 100,
                asOf: `${day.slice(0, 4)}-${day.slice(4, 6)}-${day.slice(6, 8)}T${hhmm(krHours(at)[1])}:00+09:00` }; // 그날 마감 시각(수능일 16:30)
            }
          }
          if (!reg) continue;
          const afterPrice = q.price;
          Object.assign(q, reg);
          if (fromPrev) q.closeFix = 1;
          if (at > +new Date(q.asOf) + 60e3) {
            const change = afterPrice - q.price;
            q.ext = { session: 'post', price: afterPrice, change: Math.round(change * 100) / 100, changePct: Math.round((change / q.price) * 10000) / 100, at };
            after++;
          } else { const nx = nxtAfter(q, day, krHours(at)[1]); if (nx) { q.ext = nx; after++; } } // 시간외 가격이 아직 없으면 넥스트레이드 애프터마켓(95차)
        }
        if (fixed || after || refixed) console.log(`  · 국내 정규장 뒤: 종가 표시 ${fixed}종목 · 시간외 가격 ${after}종목${refixed ? ` · 일봉 종가로 다시 맞춤 ${refixed}종목` : ''}`);
      }
      // 개장 전 국내 시세의 전일 종가(208차) — 프리장이 열린 직후 1~3분 네이버가 전날 저녁 마지막 시간외 가격을 가격·전일 종가로 준다(12/11 08:00 46종목 중 33종목):
      // 야후 일봉의 전날 종가로(sources.mjs preCloseFix — 아침 1분 갱신 burst.mjs도 같은 규칙)
      const preFixed = preCloseFix(quotes, readJson('history.json') || {}, now);
      if (preFixed) console.log(`  · 개장 전 전일 종가: 전날 시간외 가격 대신 일봉 종가 ${preFixed}종목`);
      // 휴장 확인 기록 { KR: 'YYYY-MM-DD', US: … } — 장 시간인데 그 시장 시세가 하나도 '장중'이 아니면 오늘 날짜를 남긴다.
      // 화면은 오늘 기록이 없을 때만 '개장 후 갱신 없음'을 띄운다(수집 중단 경고가 휴장일에 뜨지 않게). 휴장일마다 한 번만 바뀐다.
      const closed = {};
      for (const [m, d] of Object.entries(prevQuotesFile?.closed || {})) {
        if ((m === 'KR' || m === 'US') && /^\d{4}-\d{2}-\d{2}$/.test(d)) closed[m] = d;
      }
      for (const m of ['KR', 'US']) {
        const day = closedCheckDay(m, now);
        const list = quotes.filter((q) => q.ok && q.market === m);
        if (day && list.length && !list.some((q) => q.marketStatus === 'OPEN')) closed[m] = day;
      }
      // 그날 시장 조치(서킷브레이커·사이드카) — 그날 내내 남는다
      const idxNow = marketNow?.indices?.length ? marketNow.indices : readJson('market.json')?.indices;
      const measures = await marketMeasures(prevQuotesFile?.measures, quotes, idxNow, now);
      measuresNow = measures;
      carryHiAt(prevQuotesFile, quotes, now); // 고가 시각(128차 — 화면 아침 흐름) · 정규장 뒤 종가 지키기 다음에(시간외 체결로 바뀐 고가를 잡지 않게)
      write('quotes.json', { quotes, ...(Object.keys(closed).length ? { closed } : {}), ...(measures ? { measures } : {}) });
    } else console.warn('  ! 시세 전부 실패 — quotes.json 유지');
  } catch (e) { console.error('  ✗ 시세 실패 — quotes.json 유지:', e.message); }

  // 같은 시장 지수(30·32차) — 화면 '시장 대비'와 같은 규칙: 국내는 상장 시장별 코스피·코스닥, 미국은 나스닥 상장이면 나스닥·그 밖은 S&P 500.
  // 상장 시장을 모르거나 개장 전(예상 지수)이면 없음. 6) 종목 AI 분석의 시장 흐름과 7) 급등락 기록의 시장 흐름 이유에 쓴다
  const idxAll = () => (marketNow?.indices?.length ? marketNow.indices : readJson('market.json')?.indices) || [];
  const idxOfQuote = (q) => {
    const ex = String(q.exch || '');
    const sym = q.market === 'KR' ? ({ KOSPI: '^KS11', KOSDAQ: '^KQ11' })[ex] : ex ? (/NASDAQ/.test(ex) ? '^IXIC' : '^GSPC') : null;
    const i = sym && idxAll().find((x) => x && x.symbol === sym && Number.isFinite(x.changePct));
    if (!i || i.marketStatus === 'PREOPEN') return null;
    return { name: i.name, pct: i.changePct, ex };
  };

  // 3~5) 과거 시세·수급·뉴스 — 정해진 간격(REFRESH_MIN)에만 새로 받고, 그 사이엔 직전 값 재사용.
  //      받기에 실패한 종목도 직전 값을 지킨다(예전엔 그 종목이 파일에서 빠져 차트·수급이 사라졌다).
  //      182차(12/9 사용자 '주식은 정보를 누가 더 빨리 얻느냐') — 뉴스·공시는 그 종목 시장이 움직이는 시간대(국내 평일 07~20시 · 미국 평일 04~20시 뉴욕)엔 회차마다.
  //      12/8 내 종목 새 기사가 발행 시각부터 news.json에 처음 들어오기까지 국내 중앙 20.5분(274건) · 미국 49분(244건) — 15분 간격이 평균 7.5분쯤(어림)을 더했다
  const minute = new Date(now).getUTCMinutes(); // 한국시간과 분은 같다(정시 단위 시차)
  const due = (kind, it = null) => refreshAll || minute % REFRESH_MIN[kind] < 5 || (fast && FAST_KINDS.has(kind) && !!it && fastNews(it.market, now));
  async function collect(kind, label, prevFile, isValid, fetchOne, out, freshSet = null) {
    const prev = readJson(prevFile) || {};
    let fresh = 0, kept = 0, good = 0;
    for (const it of items) {
      const old = isValid(prev[it.code]) ? prev[it.code] : null;
      if (old && !due(kind, it)) { out[it.code] = old; kept++; continue; }
      try {
        const v = await fetchOne(it);
        if (v && (v.ok !== false || !old)) { out[it.code] = v; fresh++; if (v.ok !== false) { good++; freshSet?.add(it.code); } }
        else if (old) { out[it.code] = old; kept++; }
      } catch (e) {
        console.error(`    ${label} 실패(${it.code}):`, e.message);
        if (old) { out[it.code] = old; kept++; }
      }
    }
    const slow = items.filter((it) => !due(kind, it)).length;
    console.log(`  · ${label}: 새로 ${fresh}건 · 직전 값 ${kept}건${slow ? ` (${slow < items.length ? `${slow}종목 ` : ''}다음 갱신: 매 ${REFRESH_MIN[kind]}분)` : ''}`);
    return good; // 새로 잘 받은 종목 수(198차 — 새로 들어온 소식은 뉴스를 새로 받은 회차에만 · 직전 값이 없어 실패한 결과를 넣은 것은 안 셈)
  }
  const isObj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

  // 3) 종목별 과거 시세(일봉 6개월) — 등락 차트 + 예측 입력
  try {
    const isHist = (v) => isObj(v) && Array.isArray(v.closes) && Array.isArray(v.dates) && v.closes.length >= 2 && v.dates.length === v.closes.length;
    const prevHist = readJson('history.json') || {};
    const histFresh = new Set(); // 이번 회차에 새로 잘 받은 종목(209차 — 아래에서 최근 봉을 직전 것으로 채운 종목은 뺌)
    await collect('history', '과거시세', 'history.json', isHist, getHistory, history, histFresh);
    // 야후 일봉은 매일 밤(UTC 자정, 한국 09시 무렵) 미국 종목의 마지막 날 봉을 30분~2시간 빠뜨린다(실측 10/15~10/22 매일) —
    // 그대로 쓰면 그 사이 기간 수익률·차트·예측이 전전날 종가 기준이 된다. 새로 받은 게 직전 것보다 최근 1~3일이 모자라면
    // 직전의 그 봉을 이어 붙이고, 그보다 많이 모자라면 깨진 응답으로 보고 직전 것을 그대로 쓴다(겹치는 날은 새 값 우선).
    let patched = 0;
    for (const [code, h] of Object.entries(history)) {
      const p = prevHist[code];
      if (h === p || !isHist(p) || !isHist(h)) continue;
      const last = h.dates[h.dates.length - 1];
      const newer = p.dates.map((d, i) => [d, p.closes[i]]).filter(([d]) => d > last);
      if (!newer.length) continue;
      history[code] = newer.length > 3 ? p
        : { ...h, dates: [...h.dates, ...newer.map((x) => x[0])], closes: [...h.closes, ...newer.map((x) => x[1])] };
      patched++; histFresh.delete(code); // 채운 봉은 마감 전에 받은 값일 수 있다(209차)
    }
    if (patched) console.log(`  · 과거시세: 최근 봉이 빠진 응답 ${patched}건 — 직전 값으로 보완`);
    if (Object.keys(history).length) write('history.json', history);
    else console.warn('  ! 과거시세 전부 비어 있음 — history.json 유지');
    // 209차 — 새로 받은 시각·종목을 남긴다: 다음 회차 시세 단계(2)가 마감 30분 뒤에 받은 일봉으로 굳힌 정규장 종가를 다시 맞춘다
    if (histFresh.size) { fs.mkdirSync(path.join(root, 'state'), { recursive: true }); writeJsonAtomic(statePath('histfresh.json'), { at: now, codes: [...histFresh].sort() }); }
  } catch (e) { console.error('  ✗ 과거시세 실패 — history.json 유지:', e.message); }

  // 3-1) 코스피·코스닥 하루 종가 1년(125차 — 매매 돌아보기 화면의 '그날 시장 흐름'). 과거 시세와 같은 간격(30분)·파일이 없으면 바로,
  //      못 받은 지수는 직전 값을 지키고 내용이 같으면 쓰지 않는다
  try {
    const prevIx = readJson('indexhist.json');
    if (due('history') || !prevIx) {
      const ix = {};
      for (const [key, sym] of [['KOSPI', '^KS11'], ['KOSDAQ', '^KQ11']]) {
        const h = await getHistory({ code: sym, market: 'INDEX' }, '1y');
        ix[key] = h && h.closes.length >= 20 ? h : prevIx?.[key] || null;
      }
      if ((ix.KOSPI || ix.KOSDAQ) && JSON.stringify(ix) !== JSON.stringify(prevIx)) write('indexhist.json', ix);
    }
  } catch (e) { console.error('  ✗ 지수 하루 종가 실패 — indexhist.json 유지:', e.message); }

  // 3-2) 간밤 미국 쓰기(1-2에서 받은 것) — 업종 대표 ETF ↔ 내 종목 지난 연동 기록(189차)을 이 회차 과거 시세·지수 하루 종가로 셈해 붙인다(못 세면 등락만).
  //      내용(지난 연동 기록 포함)이 같으면 다시 쓰지 않는다(화면은 받은 날짜 at으로 오늘 것인지 본다)
  if (nxGot) {
    const nx = nxGot;
    try {
      const prevNx = readJson('overnight.json');
      try { await overnightCo(nx, prevNx, history, readJson('indexhist.json'), now); } catch (e) { console.error('    지난 연동 기록 실패:', e.message); }
      const body = (x) => x && JSON.stringify({ s: x.session, x: x.sectors, n: x.news, c: x.co || null });
      if (!(prevNx && body(prevNx) === body(nx) && ymdIn(prevNx.at, MARKET_TZ.KR) === ymdIn(now, MARKET_TZ.KR))) write('overnight.json', nx);
    } catch (e) { console.error('  ✗ 간밤 미국 쓰기 실패 — overnight.json 유지:', e.message); }
  }

  // 4) 종목별 투자자 순매매(수급) — 한국 종목만, 해외 IP에서 막히면 자동 생략
  try {
    await collect('investors', '수급', 'investors.json', (v) => isObj(v) && 'foreign' in v, getStockInvestors, investors);
    if (Object.keys(investors).length) write('investors.json', investors);
    else console.warn('  ! 수급 데이터 없음(해외 IP 차단 가능) — investors.json 유지');
  } catch (e) { console.error('  ✗ 수급 실패 — investors.json 유지:', e.message); }

  let newsFresh = 0; // 이번 회차에 새로 받은 종목 뉴스 수(198차 — 새로 들어온 소식은 그때만 고친다)
  // 5) 종목별 뉴스 (순차 수집으로 과호출 방지) — 받기 실패(ok:false)면 직전 뉴스 유지
  //    미국 종목은 검색 목록(stocklist.json)의 영문 회사명을 함께 넘겨 'Tesla'·'Nvidia'처럼 영문 제목도 관련 기사로 인정한다.
  try {
    // 뉴스 기간(43차) — 그 종목의 마지막 거래일(시세 시각의 그 시장 날짜)부터: 같은 날이면 2일, 하루 지날 때마다 1일씩(최대 5일).
    // 예전엔 늘 2일이라 일요일 저녁·월요일 아침(뉴욕은 일요일 저녁)에 마지막 등락이 난 금요일 장중 기사가 검색에서 빠졌다
    // 156차 — 앞 평일(월요일엔 금요일) 기사도 다 들어오게 '앞 평일까지 날 수 + 1'(월요일 4일 · 화~금 2일)보다 짧지 않게 — 이유 고르기의 창(앞 평일부터, 146차)과
    // 같다. 월요일엔 넥스트레이드 프리마켓(08:00~)부터 시세 시각이 오늘이라 2일(토요일부터)이 되어 금요일 기사가 빠졌다(12/7 10:30 국내 43종목 중 12종목이 뉴스
    // 0~1건 — 11/9~12/7 월요일 10:30마다 7~12종목, 다른 평일 1~7종목 · 그때 금요일 기사를 합쳤다면 월요일 1~5종목 · 평균 3.4~4.6건 → 6.2~6.7건)
    const newsDays = (it) => {
      const q = quotesByCode[it.code], at = q && q.ok ? +new Date(q.asOf) : NaN;
      const tz = MARKET_TZ[it.market] || MARKET_TZ.US, dn = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8)) / 864e5;
      const today = ymdIn(now, tz), base = 1 + dn(today) - dn(prevWeekday(today));
      const last = Number.isFinite(at) ? 2 + dn(today) - dn(ymdIn(at, tz)) : 2;
      return Math.min(5, Math.max(2, base, last));
    };
    // 186차 — 지난 회차까지 찾은 전체 제목(네이버 목록의 줄인 제목 '...'의 전체)을 직전 news.json에서 다시 씀 — 구글 검색에서 밀려난 뒤에도 지키게
    seedFullTitles(readJson('news.json'));
    newsFresh = await collect('news', '뉴스', 'news.json', (v) => isObj(v) && v.ok === true && Array.isArray(v.items), (it) => getNews(withEn(it), newsDays(it)), news);
    const anyNews = Object.values(news).some((n) => n && n.items && n.items.length);
    if (anyNews) write('news.json', news);
    else console.warn('  ! 뉴스 전부 비어 있음 — news.json 유지');
  } catch (e) { console.error('  ✗ 뉴스 실패 — news.json 유지:', e.message); }
  // 5-0) 새로 들어온 소식(feed.json, 198차 — 화면 시장 칸 아래): 기사마다 처음 들어온 시각을 적어 3시간치를 들어온 순으로(sources.mjs newsFeed).
  //      뉴스를 새로 받은 회차에만 고친다(뉴스 차례가 아니거나 다 실패한 회차는 그대로 — 3시간 지난 줄은 화면이 거른다) · 바뀐 게 없으면 쓰지 않는다(받은 시각을 적지 않아서)
  if (newsFresh) {
    try {
      const prevFeed = readJson('feed.json'), feed = newsFeed(news, prevFeed, now, items.map((it) => it.code), Object.fromEntries(items.map((it) => [it.code, dealNames(it)])));
      if (JSON.stringify(feed) !== JSON.stringify(prevFeed)) write('feed.json', feed);
      console.log(`  · 새로 들어온 소식 ${feed.items.length}건(3시간)`);
    } catch (e) { console.error('  ✗ 새로 들어온 소식 실패 — feed.json 유지:', e.message); }
  }

  // 5-1) 국내 종목 최근 공시(OpenDART) — 무료 인증키(DART_API_KEY)가 있을 때만, 뉴스와 같은 간격으로(dart.mjs 참고).
  //      키가 없으면 건너뛴다(저장소에 둔 빈 파일 {} 그대로 — 화면이 없는 파일을 매분 요청하지 않게). 멈춘 이유는 status.json의 dart에.
  const disclosures = {}; // 종합분석에서 공시 입력으로 재사용
  let dartState = null, corpMap = null; // corpMap: 종목코드→고유번호(공시 일정 달력도 씀)
  if (dartEnabled()) try {
    resetDart();
    const kr = items.filter((it) => it.market === 'KR').map((it) => it.code);
    const corp = await ensureCorpTable(readJson('dartcorp.json'), kr, now);
    if (corp.changed) write('dartcorp.json', corp.table);
    if (corp.error) console.error('    공시 고유번호 목록 받기 실패:', corp.error);
    if (corp.table.at) corpMap = corp.table.map;
    await collect('disclosures', '공시', 'disclosures.json', (v) => isObj(v) && v.ok === true && Array.isArray(v.items),
      (it) => getDisclosures(it, corp.table.map, now), disclosures);
    dartState = dartHalted() || (corp.table.at ? 'ok' : `고유번호 목록 받기 실패 — ${corp.error || '다음 회차에 다시 시도'}`);
    if (dartState !== 'ok') console.warn(`  ! 공시: ${dartState} — 직전 값 유지`);
    Object.assign(disclosures, discSeen(disclosures, readJson('disclosures.json'), now)); // 처음 본 시각(148차 — 큰 소식이 장 마감 뒤 공시를 씀)
    write('disclosures.json', disclosures);
  } catch (e) { console.error('  ✗ 공시 실패 — disclosures.json 유지:', e.message); }

  // 5-2) 공시 일정 달력(calendar.json, 화면 calendar.html) — 3시간마다(종목이 바뀌면 바로) 다시 만든다(calendar.mjs 참고).
  //      국내는 공시 키가 있을 때 지난 공시·공시에 적힌 일정, 미국은 키 없이 나스닥의 실적 발표일·배당. 실패한 종목은 직전 일정 유지
  if (calendar) try {
    const prevCal = readJson('calendar.json');
    if (calendarDue(prevCal, items, now)) write('calendar.json', await buildCalendar({ items, corpMap, prev: prevCal, now }));
  } catch (e) { console.error('  ✗ 공시 일정 실패 — calendar.json 유지:', e.message); }

  // 6-0) 미국 장 마감 정리(usclose.json, 194차 — 12/10 사용자 '미장은 안 하니까 AI는 국내 개장 쪽으로 돌려줘. 대신 미장은 장 마감시 왜 올랐는지 내려갔는지,
  //      중요한 소식이 뭐였는지만 딱 한번 ai로 전체 내용 돌리면 될 것 같네'): 미국 종목은 종목마다 AI를 부르지 않고(아래 6)은 국내 종목만 · 6-1 애프터마켓 이유도 끔),
  //      정규장 마감 20분 뒤 ~ 4시간 안에 그 장의 '뉴욕증시 마감' 기사가 나오면 한 번만 — S&P 500·나스닥 마감 등락과 그 기사, 내 미국 종목 중 ±2% 넘게 움직인 종목의
  //      그날 기사를 AI 한 번에(sources.mjs aiUsClose). 시간 배분보다 2번까지 앞당겨 부른다(US_CLOSE_AHEAD — 국내 개장 전엔 그날 몫이 아직 없다 · 다시 부를 몫 포함 · 개장 몫에서 갚음).
  //      요약을 버리면(입력에 없는 숫자·사건 · 지수와 반대 방향) 그 장에 2번까지 다시 · 응답이 없으면 다음 회차에 다시 · 종목 진단은 아래 6)에서 그 종목의 'AI 간단'으로.
  //      자체 테스트는 기본으로 끔(usClose: false)
  let usc = readJson('usclose.json');
  if (usClose) try {
    const sess = usCloseOf(marketNow && marketNow.indices);
    if (usCloseWindow(usc, sess, now)) {
      const heads = await getUsCloseNews(sess).catch((e) => { console.error('    뉴욕증시 마감 기사 실패:', e.message); return []; });
      if (usCloseDue(usc, sess, heads, now) && aiRoom(US_CLOSE_AHEAD) >= 1) {
        const idx = ['^GSPC', '^IXIC'].map((s) => marketNow.indices.find((i) => i && i.symbol === s)).filter((i) => i && Number.isFinite(i.changePct))
          .map((i) => ({ name: i.name, pct: Math.round(i.changePct * 100) / 100 }));
        const rows = items.filter((it) => it.market === 'US' && it.ai !== false).map((it) => ({ it, q: quotesByCode[it.code] }))
          .filter(({ q }) => q && q.ok && usDay(q) === sess.day && Math.abs(q.changePct ?? 0) >= STOCK_ANALYSIS_THRESHOLD)
          .sort((a, b) => Math.abs(b.q.changePct) - Math.abs(a.q.changePct)).slice(0, US_CLOSE_ROWS)
          .map(({ it, q }) => ({ code: it.code, name: q.name || it.name, pct: Math.round(q.changePct * 100) / 100, heads: usCloseHeads(news[it.code], sess) }));
        const got = await aiUsClose({ day: sess.day, idx, heads, rows, now });
        if (got) {
          const tries = (usc && usc.day === sess.day ? usc.tries || 0 : 0) + (got.summary ? 0 : 1);
          usc = { day: sess.day, close: sess.close, at: now, model: got.model, idx, summary: got.summary, items: got.items, stocks: got.stocks, ...(tries ? { tries } : {}) };
          write('usclose.json', usc);
          console.log(`  · 미국 장 마감 정리${got.summary ? '' : '(요약 버림)'} — 마감 기사 ${heads.length}건 · 종목 진단 ${Object.keys(got.stocks).length}/${rows.length}`);
        }
      }
    }
  } catch (e) { console.error('  ✗ 미국 장 마감 정리 실패 — usclose.json 유지:', e.message); }

  // 6) 급등락 종목 AI 종합분석 (뉴스+수급+추세+시세 종합) — Gemini 키 있을 때만, ±임계치 이상만.
  //    ① 입력 시그니처가 직전과 같으면 재호출 없이 이전 분석 재사용(과호출·장마감 무한커밋 방지).
  //       그 종목 시장이 닫혀 있으면(마감 후·주말) 등락 구간이 그대로인 한 뉴스·수급이 바뀌어도 재사용 —
  //       이미 끝난 움직임을 다시 분석하느라 장중인 시장의 한도를 쓰지 않게.
  //    ② 새로 호출하는 건수는 회차당 AI_CALLS_PER_RUN개로 제한하고 변동이 큰 종목부터 처리한다.
  //       한도에 걸린 종목은 이전 분석을 그대로 유지하고 다음 회차에 갱신되므로 화면에서 사라지지 않는다.
  //    ③ 하루 예산을 장 시간에 맞춰 나눠 쓴다(aibudget.mjs) — 지금 쓸 차례가 아니면 ②와 같이 다음 회차로 미룬다.
  //    ④ 시세를 하나도 못 받은 회차엔 손대지 않는다 — 급등락 대상이 '없음'으로 보여 기존 분석을 {}로 지우던 문제 방지.
  //    ⑥ 종목 편집에서 AI를 꺼 둔 종목(ai: false)은 분석하지 않는다 — 무료 한도를 고른 종목에만(직전 분석도 버린다).
  //    ⑤ 공시 일정 달력의 가까운 일정(그 시장 날짜로 그제~7일 뒤 — 실적 발표 예정·IR·배당락 등)을 원인 후보로 함께 넘긴다.
  //       시그니처에는 넣지 않는다(일정만 바뀌었다고 다시 분석하지 않음 — 새 공시는 공시 쪽 시그니처로 이미 다시 분석된다).
  //    ⑦ 그날 진단이 없는 종목이 이번 회차 몫보다 많으면 일부를 AI 한 번에 묶어 한 줄 진단('AI 간단')만 먼저 받는다(60차 — 아래 '한 줄 진단 묶음').
  //    ⑧ 국내 종목만(194차 — 12/10 사용자 '미장은 안 하니까 AI는 국내 개장 쪽으로') — 미국 종목은 장 마감 정리(6-0)의 그 종목 진단을 'AI 간단'으로.
  if (!Object.values(quotesByCode).some((q) => q && q.ok)) console.warn('  ! 시세 없음 — analysis.json 유지');
  else try {
    const prev = readJson('analysis.json') || {};
    const analysis = {};
    const cal = readJson('calendar.json');
    // 지난 공시('disc')·이미 낸 실적 공시는 뺀다 — 공시는 공시 줄로 따로 들어간다
    const scheduleOf = (it) => {
      const tz = MARKET_TZ[it.market] || MARKET_TZ.US, from = ymdIn(now - 2 * 86400e3, tz), to = ymdIn(now + 7 * 86400e3, tz);
      return (Array.isArray(cal?.events) ? cal.events : []).filter((e) => e && e.c === it.code && e.k !== 'disc' && e.t !== '실적 공시' && e.d >= from && e.d <= to);
    };
    // 시장 흐름(30차) — 같은 시장 지수(idxOfQuote)와 국내는 그날 시장 조치(서킷브레이커·사이드카). 시그니처에는 넣지 않는다(지수만 바뀌었다고 다시 분석하지 않음)
    const benchOfQuote = (q) => {
      const ix = idxOfQuote(q);
      if (!ix) return null;
      const hm = (iso) => new Date(Date.parse(iso) + 9 * 3600e3).toISOString().slice(11, 16);
      const events = q.market !== 'KR' ? [] : (measuresNow?.items || []).filter((m) => m && m.mk === ix.ex && Number.isFinite(Date.parse(m.at)))
        .map((m) => `${m.kind === 'cb' ? '서킷브레이커' : `${m.dir === 'buy' ? '매수' : '매도'} 사이드카`} ${hm(m.at)}`);
      return { name: ix.name, pct: ix.pct, events };
    };
    // 순서(40차) — 같은 시장 지수가 1% 넘게 움직인 날 같은 방향·차이 1%p 안쪽으로 움직인 종목(화면 '시장 따라')은 맨 뒤 — 이유가 시장 흐름이라
    // AI가 더해 줄 게 적다. 그 종목만의 이유가 있는 종목에 무료 한도를 먼저 쓴다(11/10 지수 +4%대 — 국내 31종목이 모두 ±2%를 넘었다)
    const follows = (q) => { const ix = idxOfQuote(q); return !!ix && Math.abs(ix.pct) >= 1 && Math.sign(q.changePct) === Math.sign(ix.pct) && Math.abs(q.changePct - ix.pct) < 1; };
    // 그날 진단이 아직 없는 종목 먼저(54차) — 이미 그날 진단이 있는 종목은 등락 구간(12%→11%→13%)·맨 위 기사가 바뀔 때마다 다시 분석돼 회차 몫을 먼저 가져갔다
    // (11/10 09:25~15:15 호출 37번 중 같은 날 재분석 25번 — HD건설기계·효성중공업·LIG가 20번 가까이 다시 분석되는 동안 20여 종목은 진단 없이 대기, 장중 진단 비율 25%)
    // 그날 진단이 있어도 방향이 바뀌었으면(오전 상승 → 오후 하락) 진단 없는 종목과 같은 차례 — 반대 방향 진단이 오래 남지 않게
    const freshOf = (it, q) => { const p = prev[it.code], tz = MARKET_TZ[it.market] || MARKET_TZ.US, at = +new Date(q.asOf); return !!(p && Number.isFinite(p.at) && Number.isFinite(at) && ymdIn(p.at, tz) >= ymdIn(at, tz) && Math.sign(Number(sigMove(p.sig)) || 0) === Math.sign(q.changePct || 0)); };
    const movers = items
      .map((it) => ({ it, q: quotesByCode[it.code] }))
      .filter(({ it, q }) => it.ai !== false && it.market === 'KR' && q && q.ok && Math.abs(q.changePct ?? 0) >= STOCK_ANALYSIS_THRESHOLD)
      .map((m) => ({ ...m, sig: analysisSig(m.q, news[m.it.code], investors[m.it.code], disclosures[m.it.code]), f: follows(m.q) ? 1 : 0, d: freshOf(m.it, m.q) ? (prev[m.it.code].lite ? 0.5 : 1) : 0 }))
      .sort((a, b) => (a.d - b.d) || (a.f - b.f) || Math.abs(b.q.changePct ?? 0) - Math.abs(a.q.changePct ?? 0));
    // 직전 분석을 그대로 쓸지 — 입력이 같거나, 장 밖(장 시간이어도 시세가 '마감'이면 휴장일)인데 등락 구간이 그대로면 재사용.
    // 장중엔 등락만 조금 바뀐 것도 재사용(71차, nearSig) — 장이 끝나면 마감 등락과 구간이 다를 때 한 번 다시(그날 기록엔 마감 등락에 맞는 말이 남게)
    // 장중엔 기사만 바뀐 것도 직전 분석 1시간 안이면 재사용(81차, newsOnlySig·NEWS_REDO_MS)
    // 한 줄 진단('AI 간단', 60차)은 그대로 쓰지 않는다 — 종합분석 차례가 오면 바꾼다(차례 d: 진단 없음 0 → 한 줄 진단만 0.5 → 종합분석 재분석 1)
    const reusable = ({ it, q, sig }) => { const p = prev[it.code], open = inSession(it.market, now) && q.marketStatus !== 'CLOSE'; return !!p && !p.lite && p.pv === ANALYSIS_PV && (p.sig === sig || (!open && sigMove(p.sig) === sigMove(sig)) || (open && nearSig(p.sig, sig)) || (open && newsOnlySig(p.sig, sig) && now - p.at < NEWS_REDO_MS)); }; // 지시문 판이 다르면 다시(69차)
    let calls = 0, deferred = 0, waited = 0, briefed = 0;
    // 한 줄 진단 묶음(60차) — 그날 진단이 없는 종목이 이번 회차에 부를 수 있는 수(회차 상한·시간 배분 몫)보다 2개 넘게 많으면 한 번을 아껴,
    // 종합분석 차례가 못 가는 그 다음 종목들(최대 BRIEF_MAX개)을 AI 한 번에 묶어 한 줄 진단만 받는다. 앞쪽 종목은 예전처럼 종합분석
    // (11/13 10:00 급등락 종목의 28%만 진단 — 몫이 한두 번뿐인 장 초반에 여러 종목이 한꺼번에 움직이면 대부분 진단 없이 기다렸다).
    // 묶어도 1종목만 더 덮을 때는 묶지 않는다 — 종합분석 하나를 줄이고 나중에 한 번 더 불러야 해 남는 게 없다
    const need = movers.filter((m) => m.d === 0 && !reusable(m));
    const room = Math.min(AI_CALLS_PER_RUN, aiRoom());
    if (room >= 1 && need.length - room >= 2) {
      const pack = need.slice(room - 1, room - 1 + BRIEF_MAX);
      calls++;
      try {
        const got = await aiStockBriefs(pack.map((m) => ({ quote: m.q, news: news[m.it.code], disclosures: disclosures[m.it.code], market: benchOfQuote(m.q) })), now);
        for (const m of pack) {
          const g = got && got[m.it.code];
          if (g) { analysis[m.it.code] = { headline: toneTail(g.headline, m.q.changePct), lite: true, model: g.model, sig: m.sig, at: now, pv: ANALYSIS_PV }; briefed++; }
        }
      } catch (e) { console.error('    한 줄 진단 묶음 실패:', e.message); }
    }
    for (const m of movers) {
      const { it, q, sig } = m;
      if (analysis[it.code]) continue; // 이번 회차에 한 줄 진단을 받은 종목(60차)
      if (reusable(m)) { analysis[it.code] = prev[it.code]; continue; } // 입력 동일·장 밖 → 재사용
      const gate = aiGate();
      if (calls >= AI_CALLS_PER_RUN || gate !== 'go') { // 회차 상한·시간 배분·AI 꺼짐 → 기존 분석 유지, 다음 회차에 갱신
        if (prev[it.code]) analysis[it.code] = prev[it.code];
        if (gate === 'wait') { noteAiSkipped(); waited++; } else if (gate === 'go') deferred++;
        continue;
      }
      calls++;
      try {
        let a = await aiStockAnalysis({ quote: q, news: news[it.code], flow: investors[it.code], history: history[it.code], disclosures: disclosures[it.code], schedule: scheduleOf(it), market: benchOfQuote(q), now });
        if (a && againstMove(a.headline, q.changePct)) { console.log(`    종합분석 버림(${it.code} ${q.changePct}% — 방향 반대): ${a.headline}`); a = null; } // 96차 — 직전 분석 유지, 다음 회차에 다시
        if (a) a.headline = toneTail(a.headline, q.changePct); // 끝말을 등락 폭에 맞춤(86차 — 5% 안쪽의 끝 '급등'은 '상승')
        if (a) analysis[it.code] = { ...a, sig, at: now, pv: ANALYSIS_PV };
        else if (prev[it.code]) analysis[it.code] = prev[it.code]; // 일시적 실패 시 기존 분석 유지
      } catch (e) { console.error(`    종합분석 실패(${it.code}):`, e.message); if (prev[it.code]) analysis[it.code] = prev[it.code]; }
    }
    // 미국 종목(194차) — 종목마다 AI를 부르지 않고 장 마감 정리(6-0, usclose.json)의 그 종목 진단을 'AI 간단'으로 — 그 장(뉴욕 날짜)의 시세일 때만(새 정규장이 열리면 뺌)
    for (const it of items) {
      const q = quotesByCode[it.code], s = it.market === 'US' && it.ai !== false && usc && usc.stocks ? usc.stocks[it.code] : null;
      if (s && s.h && q && q.ok && Number.isFinite(usc.at) && usDay(q) === usc.day)
        analysis[it.code] = { headline: toneTail(s.h, q.changePct), lite: true, model: usc.model, sig: analysisSig(q, news[it.code], investors[it.code], disclosures[it.code]), at: usc.at, pv: ANALYSIS_PV };
    }
    // 그날 진단은 등락이 잠깐 ±2% 아래로 내려가도 남긴다(55차) — 예전엔 지웠다가 다시 올라오면 처음부터 다시 분석해 호출을 썼다(11/11 첫 분석 23번 중 3번).
    // 그날(그 시장 날짜)·같은 방향일 때만(freshOf) — 날이 바뀌거나 방향이 바뀌면 버린다. AI를 꺼 둔 종목은 그대로 버림. 카드엔 오늘 진단으로 보임
    let kept = 0;
    for (const it of items) {
      if (analysis[it.code] || it.ai === false) continue;
      const q = quotesByCode[it.code];
      // 판이 다른 예전 진단은 남기지 않는다(72차) — 2% 아래로 내려간 종목은 다시 분석하지 않아, 지시문을 고치기 전 진단('외국인 순매수 유입으로 상승'·
      // '시장 반등에 따른 저가 매수세 유입')이 장이 끝난 뒤에도 카드에 남았다(11/13 마감 뒤 휴림로봇·한화오션·HD현대중공업 등 — 주말엔 이틀 넘게). 다시 ±2%를 넘으면 처음부터
      if (q && q.ok && freshOf(it, q) && prev[it.code].pv === ANALYSIS_PV) { analysis[it.code] = prev[it.code]; kept++; }
    }
    console.log(`  · 종합분석 대상 ${movers.length}건 — 신규 호출 ${calls}건${briefed ? `(한 줄 진단 묶음 1번 — ${briefed}종목)` : ''}, 다음 회차로 미룸 ${deferred + waited}건${waited ? `(한도 배분 대기 ${waited})` : ''}${kept ? ` · 2% 아래로 내려간 그날 진단 ${kept}건 유지` : ''}`);
    // 지금 등락과 반대 방향으로 끝맺은 진단은 남기지 않는다(96차 — 저장된 것도: 11/20 안랩 -4.16%에 '…동반 상승 기대감으로 관심 집중'). 없으면 다음 회차에 다시
    // 고객 행사·경품·ESG 평가를 원인으로 쓴 진단도 남기지 않는다(159차 — 12/7 SK텔레콤 +4.70% '여행 일정 등록 고객 대상 포인트 제공 이벤트로 상승' · 그런 기사는 이제 AI에 넘기지 않음)
    // 사이드카·서킷브레이커를 원인으로 쓴 진단도 남기지 않고(216차 — 211차 지시 전에 만든 12/11 삼성전자 '코스피 매도 사이드카 발동에 따른 시장 패닉과 …로 급락'), 요인 줄에 그렇게 쓴 줄은 그 줄만 뺀다
    for (const [c, d] of Object.entries(analysis)) { const q = quotesByCode[c]; if (d && q && q.ok && againstMove(d.headline, q.changePct)) { console.log(`    진단 버림(${c} ${q.changePct}% — 방향 반대): ${d.headline}`); delete analysis[c]; } else if (d && PROMO_RE.test(String(d.headline ?? ''))) { console.log(`    진단 버림(${c} — 고객 행사·ESG 평가가 원인): ${d.headline}`); delete analysis[c]; } else if (d && MA_CAUSE_RE.test(String(d.headline ?? ''))) { console.log(`    진단 버림(${c} — 사이드카·서킷브레이커가 원인): ${d.headline}`); delete analysis[c]; } else if (d && Array.isArray(d.factors) && d.factors.some((f) => MA_CAUSE_RE.test(String(f)))) { analysis[c] = { ...d, factors: d.factors.filter((f) => !MA_CAUSE_RE.test(String(f))) }; console.log(`    요인 줄 뺌(${c} — 사이드카·서킷브레이커가 원인)`); } }
    write('analysis.json', analysis);
  } catch (e) { console.error('  ✗ 종합분석 실패 — analysis.json 유지:', e.message); }

  // 6-1) 애프터마켓 이유(extwhy.json, 85차 — 화면 '왜 움직였나'의 애프터 줄·카드 시간외 줄 아래): 미국 종목이 애프터마켓에서 ±2% 넘게 움직이면
  //      정규장 마감 뒤 기사로 AI가 한 번에 묶어 진단(sources.mjs extDue — 걸린 기사가 있을 때만·한 애프터마켓에 3번까지). 종목 분석 다음, 큰 소식 전 —
  //      시간 배분보다 2번까지 앞당겨 부른다(EXT_AHEAD — 미국 장 몫을 새벽에 다 써도 한국 오전에 진단).
  //      같은 애프터마켓(정규장 날짜) 것은 이어 쓰고 새로 받은 종목만 바꾼다. 실패하면 직전 것 그대로 · 자체 테스트는 기본으로 끔(extWhy: false)
  //      194차부터 봇도 기본으로 끔(run의 extWhy: false — 12/10 사용자 '미장은 … 장 마감시 … 딱 한번 ai로') — 미국은 장 마감 정리(6-0) 한 번만, 시간외 줄 이유는 마감 뒤 같은 방향 기사
  if (extWhy) try {
    const xm = extMovers(items, quotesByCode, now);
    const closeMs = Math.max(...xm.map((m) => Date.parse(m.q.asOf)).filter(Number.isFinite));
    if (xm.length && Number.isFinite(closeMs)) {
      const day = ymdIn(closeMs, 'America/New_York'), heads = extHeads(items, news, closeMs, now), prevX = readJson('extwhy.json');
      if (extDue(prevX, xm, heads, day, now) && aiRoom(EXT_AHEAD) >= 1) {
        const got = await aiExtBriefs(xm, heads, now);
        const done = got ? xm.filter((m) => got[m.it.code] && !againstMove(got[m.it.code].headline, m.q.ext.changePct)) : []; // 시간외 등락과 반대 방향 진단은 버림(96차)
        if (done.length) {
          const same = extSame(prevX, day, now);
          const out = { day, sess: 'post', at: now, model: got[done[0].it.code].model, n: (same ? prevX.n || 0 : 0) + 1, hn: extRel(xm, heads), items: same ? { ...prevX.items } : {} };
          for (const m of done) out.items[m.it.code] = { h: toneTail(got[m.it.code].headline, m.q.ext.changePct), pct: m.q.ext.changePct, at: now };
          write('extwhy.json', out);
          console.log(`  · 애프터마켓 이유 ${done.length}종목(마감 뒤 기사 ${heads.length}건)`);
        }
      }
    }
  } catch (e) { console.error('  ✗ 애프터마켓 이유 실패 — extwhy.json 유지:', e.message); }

  // 6-2) 큰 소식(themes.json, 78차 — 화면 '큰 소식'): 약 3시간마다 내 종목들의 최근 이틀 기사 제목을 AI가 사건별로 묶는다(sources.mjs aiThemes).
  //      종목 분석이 먼저 — 무료 한도 배분 몫이 2번 넘게 남을 때만(리셋 전 1시간은 늘). 관련 종목은 AI가 아니라 고른 기사가 걸린 종목(themeOut).
  //      실패하면 직전 것 그대로(화면은 36시간 넘은 것을 숨김) · 자체 테스트는 기본으로 끔(themes: false — 종목 분석 호출 수 검사가 흔들리지 않게)
  //      평일 아침 07:00~08:59엔 그날 06:00(미국 마감) 전에 묶은 것이면 시간 배분보다 1번 앞당겨(88차 — 밤사이 미국 소식을 국내 장 열기 전에 · 109차) —
  //      애프터마켓 진단이 먼저 앞당겨 썼어도 1번 더(116차, THEME_EARLY_AHEAD 3)
  //      147차 — 기사는 지난 국내 장 마감 뒤 것만(themeSince · 지난 장을 되짚는 글은 뺌), 아침 07:00~10:00엔 새 기사가 있으면 40분마다(남는 몫이 3번 넘을 때 ·
  //      08:30~개장 전엔 앞당겨 한 번 — THEME_EARLY_AHEAD 4), 리셋 전 1시간에도 새 기사가 있으면 40분마다. 기사 기간(since)도 적는다(화면은 지금 기간으로 거름)
  //      148차 — 그 기간에 처음 본 국내 주요 공시(disclosures — seen)도 '[공시] 회사 제목'으로 입력에(장 마감 뒤 합병·증자·소각·잠정 실적·조회공시 답변…)
  if (themes) try {
    const prevTh = readJson('themes.json'), since = themeSince(now, readJson('quotes.json')?.closed?.KR || '');
    const heads = themeHeads(items.map(withEn), news, now, since, disclosures); // 미국 종목 영문명도(94차 — 제목에 나온 내 종목을 관련에) · 공시(148차)
    // 앞당길 몫 — 아침(07:00~개장 1시간 뒤)은 THEME_EARLY_AHEAD, 그 밖의 국내 장중은 THEME_SESSION_AHEAD(198차 — 3시간마다 꼭)
    const early = themeAm(now) ? aiRoom(THEME_EARLY_AHEAD) : isKrSession(now) ? aiRoom(THEME_SESSION_AHEAD) : 0;
    if (themeDue(prevTh, now, aiRoom(), early, themeFresh(heads, prevTh), since)) {
      const got = await aiThemes(heads, now, aiRoom() >= 2 ? 0 : !themeAm(now) && isKrSession(now) ? THEME_SESSION_AHEAD : THEME_EARLY_AHEAD, since);
      if (got) {
        // 관련 종목이 많은 소식부터(87차 — 같으면 AI가 고른 순서): 11/18 첫 큰 소식은 한 종목 소식(삼성전기 공급 계약)이 맨 앞이었다
        // firsts — AI에게 넘긴 공시·'[단독]'(153차 — 화면 '새 공시·단독' 띠는 여기 없는 것만 '큰 소식에 묶기 전'으로)
        write('themes.json', { at: now, since, model: got.model, items: got.items.map((x) => themeOut(x, heads)).sort((a, b) => b.codes.length - a.codes.length), firsts: themeFirsts(heads) });
        console.log(`  · 큰 소식 ${got.items.length}건(기사 ${heads.length}건에서)`);
      }
    } else {
      // 지난 큰 소식도 지금 규칙으로(93차 — 묶은 지 몇 시간씩 남는다): 이름 끝의 주가 움직임 말은 떼고 요약은 비움(themeClean, 이름이 비면 뺌).
      // 시각(at)은 그대로(화면 '16:00'·36시간 숨김 기준), 바뀐 때만 쓴다. 관련 종목엔 보이는 기사 제목에 나온 내 종목도 더함(94차 — 묶을 때와 같은 themeMentions)
      const prev = readJson('themes.json'), its = items.map(withEn);
      const named = (x) => { const codes = [...(Array.isArray(x.codes) ? x.codes : [])]; for (const r of Array.isArray(x.refs) ? x.refs : []) for (const it of its) if (!codes.includes(it.code) && themeMentions(r && r.t, it)) codes.push(it.code); return codes; };
      // 호재·악재(169차)가 없는 것(이 판 전에 묶은 큰 소식)은 정리한 이름·요약의 낱말 어조로 채운다(themeTone) — AI가 정한 것(''·안 붙임 포함)은 그대로
      const kept = prev && Array.isArray(prev.items) ? prev.items.map((x) => { const c = themeClean(x.title, x.summary); return { ...x, ...c, tone: typeof x.tone === 'string' ? x.tone : themeTone(null, c.title, c.summary), codes: named(x) }; }).filter((x) => x.title) : null;
      if (kept && JSON.stringify(kept) !== JSON.stringify(prev.items)) write('themes.json', { ...prev, items: kept });
    }
  } catch (e) { console.error('  ✗ 큰 소식 실패 — themes.json 유지:', e.message); }

  // 6-3) 시장 일정 소식(macro.json, 180차 — 12/9 사용자 '왜 큰 소식에 곧 있을 미국 금리인상 같은건 없어? 영향력이 꽤 있는 소식이잖아'): 큰 소식은 내 종목 이름이 든
  //      기사·내 종목 공시만 AI가 묶어 FOMC·CPI 같은 시장 전체 일정 소식이 없었다. 발표 36시간 전부터 12시간 뒤까지인 큰 시장 일정(calendar.mjs macroEvents — 공식 발표
  //      시각)마다 구글 뉴스 기사 3건(sources.mjs getMacroNews — 최신순 · 발표 뒤엔 발표 뒤에 나온 결과 기사만, 192차)을 30분마다(발표 직후 15분은 회차마다·발표 뒤 2시간은 10분마다) 받는다. 받기에 실패한 일정은 직전 기사 그대로
  if (macro) try {
    const prevM = readJson('macro.json'), evs = macroEvents(now);
    if (macroDue(prevM, evs, now)) {
      const old = new Map((prevM && Array.isArray(prevM.items) ? prevM.items : []).filter((x) => x && x.id).map((x) => [x.id, x]));
      const items = [];
      for (const e of evs) {
        const heads = await getMacroNews(e, now).catch((err) => { console.error(`  ✗ 시장 일정 기사 실패(${e.w}) — 직전 기사 유지:`, err.message); return null; });
        items.push({ ...e, heads: heads ?? old.get(e.id)?.heads ?? [] });
      }
      write('macro.json', { at: now, items });
      console.log(`  · 시장 일정 소식 ${items.length}건(기사 ${items.reduce((n, x) => n + x.heads.length, 0)}건)`);
    }
  } catch (e) { console.error('  ✗ 시장 일정 소식 실패 — macro.json 유지:', e.message); }

  // 7) 급등락 기록(moves.json) — '지난번엔 왜 움직였나'. 종목이 ±2%(AI 분석 기준) 넘게 움직인 날마다 그날 등락과 이유 한 줄을 남긴다.
  //    날짜는 시세 시각(asOf)의 그 시장 현지 날짜 — 장중엔 회차마다 그날 기록을 고치고, 2% 아래로 돌아오면 지운다(마감 값이 기준).
  //    이유: 그날 이후의 AI 진단 > 최근 3일 안의 주요 공시 > 전날부터의 뉴스 제목. 이미 더 나은 출처의 이유가 있으면 바꾸지 않는다.
  //    시세를 못 받은 종목·회차는 손대지 않는다. 120일·종목당 20건까지, 추적 목록에서 빠진 종목은 지운다.
  if (!Object.values(quotesByCode).some((q) => q && q.ok)) console.warn('  ! 시세 없음 — moves.json 유지');
  else try {
    const prevMoves = readJson('moves.json');
    // 간밤 미국(143차) — 그날 아침에 받은 overnight.json만 그날 국내 기록에 쓴다
    const nxFile = readJson('overnight.json'), nxDay = nxFile && Number.isFinite(nxFile.at) ? ymdIn(nxFile.at, MARKET_TZ.KR) : '';
    const an = readJson('analysis.json') || {};
    const keepFrom = ymdIn(now - MOVE_KEEP_DAYS * 86400e3, MARKET_TZ.KR);
    const rank = { ai: 3, disc: 2, news: 1, mkt: 0.8 }; // 시장 흐름(32차)은 뉴스 아래·정정 공시 위
    // 정정·자회사 공시 이유는 뉴스보다 아래(0.5) — 맞는 뉴스가 생기면 그것으로 바꾼다. 이유 글은 '[종류] 제목'
    // 이름만으론 무슨 일인지 모르는 공시 이유(161차)는 뉴스 바로 아래(0.9) — 그날 맞는 기사가 생기면 그것으로 바꾸고, 시장 흐름보다는 위
    const rankOf = (x) => (!x || !x.s ? 0 : x.s === 'disc' && MINOR_DISC_RE.test(String(x.r ?? '').replace(/^\[[^\]]*\]\s*/, '')) ? 0.5 : x.s === 'disc' && VAGUE_DISC_RE.test(String(x.r ?? '')) ? 0.9 : rank[x.s] || 0);
    const cut = (s) => (s.length > MOVE_REASON_MAX ? `${s.slice(0, MOVE_REASON_MAX - 1)}…` : s);
    const moves = {};
    let recorded = 0, removed = 0, cleared = 0;
    // 지난날 기록의 이유도 지금 규칙으로 다시 본다(33차) — 시세 안내·상품 상장 공지·사회공헌·그날 방향과 반대인 뉴스, 방향이 반대인 공시는
    // 그날의 이유가 아니라 비운다(화면엔 '이유 기록 없음'). 호재·악재 태그는 제목만으로 정해져 다시 계산해도 같다. 새 객체로 바꿔 직전 파일과 비교가 되게
    const recheck = (x, tz, names) => {
      if (!x.r || !(x.s === 'news' || x.s === 'disc')) return x;
      const bad = x.s === 'news'
        ? !pickReasonNews([{ title: String(x.r), sentiment: tagSentiment(x.r) }], x.p, x.d, (ms) => ymdIn(ms, tz), names, null, true) // 방향 모를 약한 글(204차)도 지난날 기록에선 그대로 — 지난 데이터는 사용자 결정 뒤
        : discDir(String(x.r).replace(/^\[[^\]]*\]\s*/, '')) === -Math.sign(x.p);
      if (!bad) return x;
      cleared++;
      return { ...x, r: '', s: '' };
    };
    for (const it of items) {
      const tz = MARKET_TZ[it.market] || MARKET_TZ.US;
      const list = (isObj(prevMoves) && Array.isArray(prevMoves[it.code]) ? prevMoves[it.code] : [])
        .filter((x) => isObj(x) && /^\d{8}$/.test(x.d) && Number.isFinite(x.p) && x.d >= keepFrom)
        .map((x) => recheck(x, tz, [it.name, krBaseName(it.name, it.code)].filter(Boolean)));
      const q = quotesByCode[it.code];
      const at = q && q.ok && Number.isFinite(q.changePct) ? +new Date(q.asOf) : NaN;
      if (Number.isFinite(at)) {
        const day = ymdIn(at, tz), dayStart = (days) => ymdIn(at - days * 86400e3, tz);
        const i = list.findIndex((x) => x.d === day);
        if (Math.abs(q.changePct) >= STOCK_ANALYSIS_THRESHOLD) {
          const a = an[it.code];
          const names = [q.name, krBaseName(q.name, q.code), ...(q.market === 'US' ? [q.code] : [])]; // 우선주는 기사 속 보통주 이름으로도 방향을 본다 · 미국은 티커도(47차)
          // 그날 움직임과 방향이 반대인 공시(내린 날의 공급계약 체결·자기주식 취득, 오른 날의 유상증자 등)는 이유가 아니다(30차)
          // 지난 공시는 앞 평일 것까지만(111차 — 장 마감 뒤에 낸 공시가 다음 거래일을 움직인다 · 월요일엔 금요일까지). 예전엔 3일 안이면 다 써서
          // 11/23 한화솔루션 합병 결정 공시가 11/23 -3.09%·11/24 +6.22%·11/25 -3.35%(코스피 -6.34%보다 덜 내림) 세 날의 이유였다
          const discFrom = prevWeekday(day);
          const discs = (disclosures[it.code]?.items || []).filter((x) => x && x.key && x.title && x.date <= day && x.date >= discFrom && discDir(x.title) !== -Math.sign(q.changePct));
          // 같은 날 내용이 있는 공시가 이름만으론 모르는 공시(161차)보다 먼저
          const d = discs.find((x) => !MINOR_DISC_RE.test(x.title) && !VAGUE_DISC_RE.test(x.title)) || discs.find((x) => !MINOR_DISC_RE.test(x.title)), dMinor = d ? null : discs[0] || null;
          const n = pickReasonNews((news[it.code]?.items || []).filter((x) => x && Number.isFinite(x.pubMs)), // 기사 기간은 pickReasonNews가 앞 평일부터(146차 — 예전엔 하루 전 날짜부터라 월요일에 토요일 기사가 빠졌다)
            q.changePct, day, (ms) => ymdIn(ms, tz), names, now); // now — 개장 전·주말엔 그날 뒤 기사를 그날 이유로 안 씀(134차)
          // 시장 흐름(32차, 화면 '왜 움직였나'와 같은 기준) — 지수가 1% 넘게 움직인 날 같은 방향으로 지수보다 1%p 넘게 더 움직이지 않았으면
          // 그날 방향을 말하는 기사가 아닌 한(방향 모를 기사·나열·전망 글) '코스피 -6.02% 흐름'을 이유로(정정·자회사 공시보다 앞).
          // 같은 방향으로 더 움직였으면(mkB) 기사가 나열·리포트·전망 글·물음 제목뿐이거나 없을 때 '코스피 -5.37%보다 7.84%p 더 하락'(99차, 화면과 같은 기준)
          const ix = idxOfQuote(q);
          const same = ix && Math.abs(ix.pct) >= 1 && Math.sign(q.changePct) === Math.sign(ix.pct);
          const mk = same && Math.abs(q.changePct) < Math.abs(ix.pct) + 1 ? ix : null, mkB = same && !mk ? ix : null;
          const sgnPct = (p) => `${p >= 0 ? '+' : ''}${p.toFixed(2)}%`;
          const mkWhy = mk ? { r: `${mk.name} ${sgnPct(mk.pct)} 흐름 — 종목만의 이유 기사 없음`, s: 'mkt' }
            : mkB ? { r: `${mkB.name} ${sgnPct(mkB.pct)}보다 ${Math.abs(q.changePct - mkB.pct).toFixed(2)}%p 더 ${q.changePct > 0 ? '상승' : '하락'} — 종목만의 이유 기사 없음`, s: 'mkt' } : null;
          // AI 진단 끝말은 그날 등락에 맞춰(89차 — 진단은 만들 때 등락으로 맞추는데 그 뒤 등락이 줄면 '+3.31% … 급등'처럼 어긋났다) — 회차마다 다시 써서 마감 등락이 기준
          // 간밤 미국 업종(143차, 화면 '왜 움직였나'와 같음) — 국내 종목이 시장 흐름 안(mk)이 아니고 그 업종 대표 ETF가 간밤 ±3% 넘게 같은 방향이면(그날 아침에 받은 것)
          // 약한 기사·'시장보다 더' 줄보다 '간밤 미국 사이버보안(CIBR) +8.33% — 종목만의 이유 기사 없음'(12/4 안랩 +11%·라온시큐어 +15%가 미국 보안주 급등 다음 날이었다)
          const us = !mk && it.market === 'KR' && nxDay === day ? usSectorFor(nxFile, it.code, q.changePct) : null;
          const usWhy = us ? { r: `간밤 미국 ${us.name}(${us.etf}) ${sgnPct(us.pct)} — 종목만의 이유 기사 없음`, s: 'mkt' } : null;
          // AI '재료 없이 시장 흐름 따라'인데 지수와 맞지 않으면(158차, 화면 '왜 움직였나'와 같음) 그 말 대신 지수와 견준 사실 — 간밤 미국 업종이 크게 같은 방향이면 그것(143차).
          // 12/7 OCI홀딩스 기록이 10:31부터 '코스피 -1.48%보다 7.63%p 더 하락 — …'에서 AI 한 줄 진단 '뚜렷한 재료 없이 시장 흐름 따라 급락'(순위가 높아)으로 바뀌어
          // 코스피가 오름으로 돌아선 뒤에도 남았다
          const aiDay = a && a.headline && Number.isFinite(a.at) && ymdIn(a.at, tz) >= day, aiNc = aiDay && aiNoCauseOf(a.headline, q.changePct, ix);
          // 이름만으론 무슨 일인지 모르는 공시(161차)는 그날 맞는 기사(약한 제목 아닌 것)가 있으면 그 기사 — 기사가 시장 흐름에 밀리면 공시가 시장 흐름보다 먼저
          const dWhy = d && { r: `[${d.tag || '공시'}] ${d.title}`, s: 'disc' }, dVague = !!d && VAGUE_DISC_RE.test(d.title) && !!n && !weakTitle(n.title);
          const why = aiNc ? usWhy || { r: noCauseLine(q.changePct, ix), s: 'mkt' }
            : aiDay ? { r: toneTail(a.headline, q.changePct), s: 'ai' }
            : d && !dVague ? dWhy : n && (mk ? strongNews(n, q.changePct, names) : !((mkB || usWhy) && weakTitle(n.title))) ? { r: n.title, s: 'news' }
            : dWhy || usWhy || mkWhy || (n ? { r: n.title, s: 'news' } : dMinor ? { r: `[${dMinor.tag || '공시'}] ${dMinor.title}`, s: 'disc' } : { r: '', s: '' });
          const old = i >= 0 ? list[i] : null;
          // 예전에 남긴 뉴스 이유도 지금 규칙으로 다시 본다 — 시세 안내·방향이 반대인 기사(내린 날의 호재 기사 등)면
          // 지킬 만한 이유가 아니다(더 나은 게 없으면 비운다). 호재·악재 태그는 제목만으로 정해져 다시 계산해도 같다
          // 받은 뉴스 목록에 그 기사가 있으면 기사 날짜까지 다시 본다(159차 — 111차 지난 공시와 같음: 지난 날의 약한 글(138차)·앞 평일보다 오래된 기사(146차)면 안 지킴 ·
          // 12/7 삼성E&A +3.63% 기록에 12/4 해설 연재 '[💸이 기업은 어떻게 돈을 버는가?] …'가 남던 것). 목록에 없으면 예전처럼 제목만으로
          const oldNews = old && old.s === 'news' ? (news[it.code]?.items || []).find((x) => x && x.title && Number.isFinite(x.pubMs) && cut(String(x.title)) === old.r) : null;
          const oldItem = old && { title: String(old.r ?? ''), sentiment: tagSentiment(old.r), ...(oldNews ? { pubMs: oldNews.pubMs } : {}) };
          const oldNewsOk = old && old.s === 'news' && !!pickReasonNews([oldItem], q.changePct, day, (ms) => ymdIn(ms, tz), names)
            && !(mk && !strongNews(oldItem, q.changePct, names)) // 시장 흐름 안이면 방향을 말하는 기사만 지킨다(32차)
            && !(mkB && weakTitle(oldItem.title)); // 같은 방향으로 더 움직였으면 나열·전망 글·물음 제목은 안 지킨다(99차)
          // 예전에 남긴 공시 이유도 지금 규칙으로 — 방향이 반대인 공시면 지킬 이유가 아니다(30차) · 앞 평일보다 오래된 공시도(111차 — 받은 공시 목록에서 찾을 때만)
          const oldItemD = old && old.s === 'disc' ? (disclosures[it.code]?.items || []).find((x) => x && x.title && cut(`[${x.tag || '공시'}] ${x.title}`) === old.r) : null;
          const oldDiscOk = !(old && old.s === 'disc' && (discDir(String(old.r ?? '').replace(/^\[[^\]]*\]\s*/, '')) === -Math.sign(q.changePct) || (oldItemD && oldItemD.date < discFrom)));
          const oldMktOk = !(old && old.s === 'mkt' && !mk); // 시장 흐름 이유는 지금도 시장 흐름 안일 때만(32차 — 시장보다 더 움직이면 그 폭의 새 이유로, 99차)
          const oldAiOk = !(old && old.s === 'ai' && (aiNoCauseOf(old.r, q.changePct, ix) || MA_CAUSE_RE.test(String(old.r ?? '')) || PROMO_RE.test(String(old.r ?? '')))); // 예전에 남긴 AI 이유도 지금 지수와 맞지 않는 '재료 없이 시장 따라'(158차)·고객 행사·ESG 평가가 원인(159차)·사이드카·서킷브레이커를 원인으로 쓴 것(216차 — 그날 기록만 · 지난 기록은 그대로)이면 안 지킨다
          const oldRank = old && oldDiscOk && oldMktOk && oldAiOk && !(old.s === 'news' && !oldNewsOk) ? rankOf(old) : 0;
          const keep = old && oldRank > rankOf(why);
          const entry = { d: day, p: Math.round(q.changePct * 100) / 100, r: cut(String(keep ? old.r : why.r)), s: keep ? old.s : why.s };
          if (i >= 0) list[i] = entry; else list.push(entry);
          recorded++;
        } else if (i >= 0) { list.splice(i, 1); removed++; }
      }
      list.sort((x, y) => (x.d < y.d ? 1 : x.d > y.d ? -1 : 0));
      if (list.length) moves[it.code] = list.slice(0, MOVE_KEEP_N);
    }
    if (prevMoves == null || JSON.stringify(moves) !== JSON.stringify(prevMoves)) write('moves.json', moves);
    if (recorded || removed || cleared) console.log(`  · 급등락 기록: ±2% 이상 ${recorded}종목${removed ? ` · 2% 아래로 돌아와 지움 ${removed}건` : ''}${cleared ? ` · 지금 규칙에 안 맞는 이유 비움 ${cleared}건` : ''}`);
  } catch (e) { console.error('  ✗ 급등락 기록 실패 — moves.json 유지:', e.message); }

  // AI 상태 한 줄 요약 — 키 없음/모델 전환/할당량 소진/배분 대기를 Actions 로그에서 바로 알 수 있게
  const st = aiStatus();
  const models = aiModels();
  const used = totalUsed(budget, models);
  const cap = Math.max(capacity(budget, models), used); // 리셋 직전 1시간 몰아쓰기로 예산을 넘겨도 '25/20'처럼 보이지 않게
  if (!st.enabled) console.log('  · AI: 키 없음(GEMINI_API_KEY 미설정) — 헤드라인 폴백');
  else {
    const outs = Object.entries(budget.out).map(([m, w]) => `${m}:${w}`).join(', ');
    console.log(`  · AI: 요청 ${st.calls}회 · 성공 ${st.ok}${st.failures ? ` · 실패 ${st.failures}` : ''}${st.skipped ? ` · 배분 대기 ${st.skipped}` : ''}`
      + `${st.disabled ? ` · 중지(${st.disabled})` : ''} · 오늘(${budget.day} PT) ${used}/${cap}회${outs ? ` · 제외 ${outs}` : ''}`);
  }

  // AI 상태 기록(status.json) — 화면 하단 'AI 상태' 표시 + 다음 회차가 이어받을 하루 예산(budget).
  // 이번 회차에 AI를 부를 일이 없었으면(전부 재사용) 직전 상태를 이어 쓴다. 내용이 같으면 쓰지 않는다(불필요한 커밋 방지).
  const prevState = prevStatus?.ai?.state;
  let state;
  if (!st.enabled) state = 'off';
  else if (st.disabled) state = st.disabled;                    // auth · quota · no-model (이번 회차 중지)
  else if (st.calls > 0) state = st.ok > 0 ? 'ok' : 'error';
  else if (models.length && models.every((m) => budget.out[m])) { // 오늘 쓸 모델이 없음 — 이번 회차는 부르지도 않음
    state = Object.values(budget.out).every((w) => w === 'unavailable') ? 'no-model' : 'quota';
  } else if (st.skipped > 0) state = 'wait';                     // 분석할 게 있지만 시간 배분상 다음으로 미룸
  else state = !prevState || ['quota', 'no-model', 'wait', 'off'].includes(prevState) ? 'idle' : prevState; // 날이 바뀌어 한도가 풀렸거나 대기 해소
  const ai = { state, model: st.model ?? prevStatus?.ai?.model ?? null, used, cap };
  if (state === 'wait') { // 순서 대기면 다음에 AI를 쓸 수 있는 시각도 남긴다(화면: '다음 분석 22:40부터')
    const next = nextAllowanceAt(budget, models, now);
    if (next != null) ai.next = next;
  }
  const status = st.enabled ? { ai, budget: toStored(budget) } : { ai: { state } };
  if (dartState) status.dart = dartState; // 공시 수집 상태(키 있을 때만) — 'ok' 또는 멈춘 이유(화면 하단 표시)
  if (JSON.stringify(status) !== JSON.stringify(prevStatus)) {
    try { write('status.json', status); } catch (e) { console.error('  ✗ AI 상태 기록 실패:', e.message); }
  }

  // 파일별 내용 지문(manifest.json) — 이번 회차에 쓴 파일이 있을 때만 다시 계산하고, 내용이 같으면 쓰지 않는다(불필요한 커밋 방지).
  // 데이터 파일과 같은 커밋·같은 배포로 나가므로 화면이 받은 지문과 파일 내용이 맞는다(어긋나면 화면이 예전처럼 새로 받음).
  if (written.length) try {
    const man = manifestOf(dataDir);
    if (JSON.stringify(man) !== JSON.stringify(readJson('manifest.json'))) write('manifest.json', man);
  } catch (e) { console.error('  ✗ 파일 지문 기록 실패:', e.message); }
  console.log('[fetch] 완료');
  return { written, items: items.length, ai: st };
}

// 직접 실행(`node scripts/fetch.mjs`)일 때만 바로 돈다. 어떤 오류도 exit 0 — Action을 실패로 만들지 않는다.
const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  run().catch((e) => {
    console.error('[fetch] 치명적 오류(기존 데이터 유지):', e);
    process.exitCode = 0;
  });
}
