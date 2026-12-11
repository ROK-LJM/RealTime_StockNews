// pages/scripts/burst.mjs — 아침 집중 갱신(국내 평일 08:00~10:00, 1분마다 — 121차 · 처음(27차)엔 개장 직후 09:00~09:10만)
// 평소 회차는 5분 간격이라 장 시작 직후엔 첫 값이 09:01~09:02에야 들어오고 그다음은 09:06 무렵이어서 처음 10분의 분위기를 보기 어렵다
// (9시 전엔 네이버 시세가 모두 '개장 전'·어제 종가(0%)라 '한눈에' 칸이 모두 무채색). 아침엔 1분마다 국내 종목 시세·코스피·코스닥만
// 다시 받아 quotes.json·market.json·manifest.json을 고친다 — 뉴스·AI·공시·급등락 기록은 정규 회차가 이어 받는다.
//
// update.yml 마지막 단계가 되풀이 실행한다: 종료 코드 0 = 새 값을 썼거나 아직 첫 체결 전(다시 부름 — 쓴 게 있으면 커밋·푸시) · 3 = 끝.
// 부를 때마다 다음 1분 눈금(매분 10초)까지 기다렸다가 한 번 받는다. 개장 첫 눈금(09:00:10)은 5분 눈금이어도 받되 개장 전에 이 단계를 시작한 회차(08:55)는 거기서 끝내고(185차), 그 밖엔 다음
// 정규 회차(5분 눈금 — 08:05·08:10 …) 직전 눈금까지만 받는다(121차 — 한 회차가 두 시간을 붙들면 뉴스·AI·공시 회차가 못 돈다. 그동안 다음 회차는
// 같은 동시 실행 묶음이라 대기했다가 이어서 돈다). 9시 전(국내 시세가 모두 '개장 전')엔 넥스트레이드 프리마켓(08:00~08:50) 값이 바뀐 종목이 있을 때만
// quotes.json을 쓴다(지수는 정규 회차가 — 35차 예상 지수). 휴장일(국내 시세가 '개장 전'·'장중'이 아님)·창 밖·받기 실패면 바로 끝 — 어떤 오류도 회차를 실패로 만들지 않는다.
// 국내 시세·지수는 네이버 실시간만 쓴다(실패한 종목은 직전 값 — 20분 지연인 야후 값으로 대신하지 않는다).
// 193차(12/10 사용자 '매번 8시 프리장 시작할떄마다 화면이 바로 안 바뀌던데 그것도 좀 개선해줘'): 프리장 첫 눈금(08:00:10)은 08:00 전 5분 안에 이 단계에 온 회차(07:55)가
// 기다렸다가 받고 끝낸다 — 전엔 07:55 회차가 '창 밖'으로 바로 끝나, 첫 프리장 값은 08:00 회차(12/10 08:00:35 시작)가 본 작업(뉴스·AI 등)을 마친 뒤 커밋했다
// (12/3~12/10 평일 6일 모두 08:01:25~08:01:48 · 12/10은 08:00:51에 받은 값을 08:01:48에 커밋, 배포 끝 08:02:19 — 화면엔 08:02 넘어 바뀜)
// 그 눈금엔 받은 국내 시세가 모두 '개장 전'일 때만 쓴다 — 네이버가 아직 밤사이 상태면 정규장 종가를 되살리는 처리(fetch.mjs 34차)가 여기엔 없어 틀린 가격이 된다('밤사이 시세')
// 185차 전 기록(12/4·12/7·12/8·12/9 Actions 회차·git): 08:55 회차가 개장 순간 09:00:10~09:10:10을 이어 받고 다음 5분 눈금 직전(09:14:10)까지 가서 09:00·09:05 회차가
// 취소됐다 — 뉴스·공시 파일이 08:45에서 09:15까지 30분 동안 안 바뀌었다(공시·[단독] 텔레그램도 그동안 못 봄)
// 121차 전 기록(11/27): 평소 데이터 간격 240~352초 · 09:00~09:10만 60초 · 배포 약 40초 — 화면 새로고침을 30초로 해도 5분 간격 데이터는 그대로였다
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getKrQuotesLive, getKrIndices, computeMood, carryHiAt, preCloseFix } from './sources.mjs';
import { writeJsonAtomic, manifestOf } from './util.mjs';
import { krHours } from './aibudget.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// 한국시간 분(평소 09:00 개장 기준) — from~end 분에 이 단계에 들어올 수 있고 눈금은 매분 offsetSec초. first는 5분 눈금(다음 정규 회차)이어도 받는 개장 첫 눈금(185차 — 전엔 first~last 09:00~09:10을 이어 받았다).
// from 눈금(08:00:10 — 넥스트레이드 프리마켓이 08:00에 열린 뒤 첫 눈금)도 5분 눈금이어도 받고, from 전 preWaitMin분 안에 이 단계에 오면 그 눈금까지 기다린다(193차)
// 수능일·새해 첫 거래일처럼 10시에 여는 날은 그만큼 늦춘다(09:00~11:00, 개장 첫 눈금 10:00:10 — krHours, 46차)
export const BURST = { from: 8 * 60, end: 10 * 60, first: 9 * 60, offsetSec: 10, preWaitMin: 5 };
const KST_MS = 9 * 3600e3;

// 프리장 첫 눈금(193차) — 그날 08:00:10(넥스트레이드 프리마켓이 08:00에 열린 뒤 첫 눈금 · 늦게 여는 날은 그만큼 늦게 — 수능일 09:00:10)
export function preTickOf(now) {
  const midnight = now - ((now + KST_MS) % 86400e3);
  return midnight + (BURST.from + krHours(now)[0] - 9 * 60) * 60e3 + BURST.offsetSec * 1000;
}

// 다음에 받을 시각 { at } 또는 끝낼 이유 { stop } — prevQuotes: 지금의 quotes.json · started: 이 단계를 시작한 시각(ms — 모르면 NaN, 185차)
export function burstPlan(now, prevQuotes, started = NaN) {
  const k = new Date(now + KST_MS); // 한국시간을 UTC 칸에 담아 읽는다
  const min = k.getUTCHours() * 60 + k.getUTCMinutes(), late = krHours(now)[0] - 9 * 60; // 늦게 여는 날 늦출 분
  if (k.getUTCDay() === 0 || k.getUTCDay() === 6) return { stop: '주말' };
  const midnight = now - ((now + KST_MS) % 86400e3); // 오늘 한국시간 0시
  const off = BURST.offsetSec * 1000;
  // 프리장 첫 눈금(pre — 08:00:10). 창 앞(08:00 전)엔 그 눈금이 preWaitMin분 안일 때만 기다린다(193차 — 07:55 회차 · 07:50 회차는 끝)
  const pre = preTickOf(now), early = min < BURST.from + late;
  if ((early && pre - now > BURST.preWaitMin * 60e3) || min >= BURST.end + late) return { stop: '창 밖' };
  const kr = (prevQuotes?.quotes || []).filter((q) => q && q.ok && q.market === 'KR');
  if (!kr.length) return { stop: '국내 시세 없음' };
  const today = k.toISOString().slice(0, 10);
  // 휴장 — 8시 전엔 국내 시세가 모두 어제 장 '마감'(12/10 07:56 quotes.json 45종목 모두)이라 장 상태로는 모른다: 그땐 봇이 적어 둔 오늘 휴장만 본다
  // (휴장일이면 받은 값에 프리장 체결이 없어 쓰지 않고, 다음 부름에서 '휴장')
  if (prevQuotes.closed?.KR === today || (!early && !kr.some((q) => q.marketStatus === 'PREOPEN' || q.marketStatus === 'OPEN'))) return { stop: '휴장' };
  const first = midnight + (BURST.first + late) * 60e3 + off;
  const at = early ? pre : Math.ceil((now - off) / 60e3) * 60e3 + off;
  if (at >= midnight + (BURST.end + late) * 60e3) return { stop: '창 끝' };
  // 프리장 첫 눈금 전에 이 단계를 시작한 회차(07:55)는 그 눈금만 받고 끝 — 바로 뒤 08:00 회차가 뉴스·공시·AI를 돈다(193차 · 185차 08:55 회차와 같은 까닭)
  if (at > pre && started < pre) return { stop: '프리장 뒤 회차' };
  // 개장 첫 눈금(first — 09:00:10)은 5분 눈금이어도 받는다. 개장 전에 이 단계를 시작한 회차(08:55)는 그 눈금까지만 받고 끝 — 바로 뒤 09:00 회차가
  // 뉴스·공시·AI·텔레그램을 돈다(185차, 12/9 사용자 '주식은 정보를 누가 더 빨리 얻느냐'). 시작 시각을 모르면(직접 실행) 다음 5분 눈금 직전까지
  if (at > first && started < first - off) return { stop: '개장 뒤 회차' };
  // 다음 정규 회차(5분 눈금)와 겹치는 눈금이면 이 회차는 끝(121차) — 프리장·개장 첫 눈금은 빼고(193·185차)
  if (at !== first && at !== pre && Math.floor((at - midnight) / 60e3) % 5 === 0) return { stop: '다음 회차' };
  return { at };
}

// 국내 종목만 새 값으로 — 받기 실패한 종목·해외 종목·휴장 기록은 그대로 두고, 상장 시장(exch)·AI 끔 표시는 이어 붙인다(fetch.mjs와 같은 모양)
export function mergeKrQuotes(prev, fresh) {
  const byCode = new Map((fresh || []).filter((q) => q && q.ok && q.market === 'KR').map((q) => [q.code, q]));
  let n = 0;
  const quotes = (prev?.quotes || []).map((q) => {
    const f = q && q.market === 'KR' ? byCode.get(q.code) : null;
    if (!f) return q;
    n++;
    const out = { ...f };
    if (q.exch) out.exch = q.exch;
    if (q.ai === false) out.ai = false;
    return out;
  });
  return { file: { ...prev, quotes }, n };
}

// 코스피·코스닥만 새 값으로 — 지수 브리핑의 등락·지수와 시장 분위기(공포·탐욕)도 같은 값으로 맞춘다(이유·수급·환율·미국 지수는 그대로)
const BRIEF_KEY = { '^KS11': 'KOSPI', '^KQ11': 'KOSDAQ' };
export function mergeKrIndices(prev, kr) {
  const bySym = new Map((kr || []).filter((i) => i && BRIEF_KEY[i.symbol] && Number.isFinite(i.price) && Number.isFinite(i.changePct)).map((i) => [i.symbol, i]));
  if (!bySym.size || !Array.isArray(prev?.indices)) return null;
  const indices = prev.indices.map((i) => (i && bySym.has(i.symbol) ? { ...i, ...bySym.get(i.symbol) } : i));
  const out = { ...prev, indices, mood: computeMood(indices.filter((i) => i && i.symbol !== '^VIX'), prev.vix?.price, prev.vix?.changePct) };
  if (Array.isArray(prev.briefs)) out.briefs = prev.briefs.map((b) => {
    const sym = Object.keys(BRIEF_KEY).find((s) => BRIEF_KEY[s] === b?.key), i = sym && bySym.get(sym);
    return i ? { ...b, changePct: i.changePct, price: i.price } : b;
  });
  return out;
}

// 한 번: 다음 눈금까지 기다렸다가 받아서 쓴다. 돌려줌: 'written' 또는 끝낸 이유. clock·sleep은 자체 테스트가 바꿔 넣는다
// 넥스트레이드 프리마켓(08:00~08:50) 값이 직전과 달라진 국내 종목이 있나(121차) — 장 구분이 프리마켓이고 열린 것만(밤사이 남은 애프터마켓 값은 아님 — 90차와 같음)
const overSig = (o) => (o ? [o.overPrice, o.fluctuationsRatio, o.accumulatedTradingVolumeRaw, o.localTradedAt].join('|') : '');
export function preMoved(prev, fresh) {
  const before = new Map((prev?.quotes || []).filter((q) => q && q.market === 'KR').map((q) => [q.code, overSig(q.over)]));
  return (fresh || []).some((q) => q && q.ok && q.over && q.over.tradingSessionType === 'PRE_MARKET' && q.over.overMarketStatus === 'OPEN' && overSig(q.over) !== before.get(q.code));
}

// 이 단계를 시작한 시각(185차 — 워크플로가 되풀이 전에 BURST_T0로 넘기는 초) → ms · 없거나 이상한 값(빈 값·0·글자·초가 아닌 수)이면 NaN(모름)
export const stepStart = (v) => { const n = Number(v); return Number.isFinite(n) && n > 1e9 ? n * 1000 : NaN; };
export async function burstOnce({ root = ROOT, dataDir = path.join(root, 'docs', 'data'), clock = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), started = stepStart(process.env.BURST_T0) } = {}) {
  const readJson = (name) => { try { return JSON.parse(fs.readFileSync(path.join(dataDir, name), 'utf8')); } catch { return null; } };
  const prevQuotes = readJson('quotes.json');
  const plan = burstPlan(clock(), prevQuotes, started);
  if (plan.stop) return plan.stop;
  const wait = plan.at - clock();
  if (wait > 0) await sleep(wait);
  const items = prevQuotes.quotes.filter((q) => q && q.market === 'KR').map((q) => ({ code: q.code, name: q.name }));
  const [fresh, krIdx] = await Promise.all([getKrQuotesLive(items), getKrIndices(false).catch(() => [])]);
  const { file, n } = mergeKrQuotes(prevQuotes, fresh);
  if (!n) return '시세 받기 실패';
  // 프리장 첫 눈금(193차)엔 받은 국내 시세가 모두 '개장 전'일 때만 쓴다(받기 실패한 종목은 빼고). 네이버가 아직 밤사이 상태면(장 끝난 뒤엔 '장중'으로 오고 가격에
  // 시간외 체결이 섞임 — 34차) 정규 회차처럼 정규장 종가를 되살리는 처리가 여기엔 없어 틀린 가격('장중'이면 아침 등락 알림까지)이 된다 — 쓰지 않고 끝내 08:00 회차에 맡긴다
  if (plan.at === preTickOf(plan.at) && !fresh.every((q) => !q || !q.ok || q.marketStatus === 'PREOPEN')) return '밤사이 시세';
  carryHiAt(prevQuotes, file.quotes, clock()); // 고가 시각(128차 — 화면 아침 흐름) · 정규 회차와 같은 규칙
  preCloseFix(file.quotes, readJson('history.json') || {}, clock()); // 개장 전 전일 종가(208차 — 프리장 직후 네이버가 전날 시간외 가격을 줌) · 정규 회차와 같은 규칙
  // 아직 첫 체결 전(9시 전 · 수능일·새해 첫날처럼 늦게 여는 날 · 9시 몇 초 안)이면 넥스트레이드 프리마켓 값이 바뀐 종목이 있을 때만 시세를 쓴다(121차 —
  // 지수는 정규 회차가: 35차 예상 지수). 바뀐 게 없으면 쓰지 않는다 — 값이 그대로라 커밋만 늘어난다. 다음 눈금에 다시
  // '장중'인 종목이 하나도 없으면 모두 여기로(193차 — 08:00:10엔 국내 시세가 아직 어제 장 '마감'일 수 있고 휴장일도 '마감'이다. '개장 전'만 보면 그때 장중처럼 지수까지 쓴다)
  if (!fresh.some((q) => q && q.ok && q.marketStatus === 'OPEN')) {
    if (!preMoved(prevQuotes, fresh)) return '개장 전';
    writeJsonAtomic(path.join(dataDir, 'quotes.json'), file);
    writeJsonAtomic(path.join(dataDir, 'manifest.json'), manifestOf(dataDir));
    return 'written';
  }
  writeJsonAtomic(path.join(dataDir, 'quotes.json'), file);
  const market = mergeKrIndices(readJson('market.json'), krIdx);
  if (market) writeJsonAtomic(path.join(dataDir, 'market.json'), market);
  writeJsonAtomic(path.join(dataDir, 'manifest.json'), manifestOf(dataDir));
  return 'written';
}

// 종료 코드 — 새 값을 썼거나 아직 첫 체결 전이면 0(워크플로가 다시 부른다), 그 밖(창 끝·휴장·밤사이 시세·실패·오류)은 3(반복이 멈춘다)
export const exitCodeOf = (r) => (r === 'written' || r === '개장 전' ? 0 : 3);
// 직접 실행(`node scripts/burst.mjs`)일 때만
const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  burstOnce().then((r) => {
    console.log(`[burst] ${new Date().toISOString()} ${r === 'written' ? '국내 시세·지수 갱신' : r === '개장 전' ? '아직 첫 체결 전 — 다음 눈금에' : `끝 — ${r}`}`);
    process.exitCode = exitCodeOf(r);
  }, (e) => { console.error('[burst] 오류 — 끝:', e); process.exitCode = 3; });
}
