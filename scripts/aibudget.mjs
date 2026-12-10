// pages/scripts/aibudget.mjs — Gemini 무료 한도를 하루에 걸쳐 나눠 쓰는 예산 관리 (순수 로직, 네트워크 없음)
//
// 실측(2026-10-15): 무료 한도는 모델별 하루 약 20~30회이고 미 태평양시 자정(KST 16:00, 겨울 17:00)에 리셋된다.
// 제한 없이 쓰면 리셋 직후 30분 만에 바닥나 국내 장중엔 새 AI 분석이 거의 없었다.
//  · 하루 예산을 '장 시간 가중치'에 비례해 시간에 따라 풀어준다 — 국내 정규장 3, 그 외 0(국내 정규장 첫 1분엔 개장 몫을 한꺼번에 — 194차).
//    덜 쓴 만큼은 이월되고, 리셋 1시간 전부터는 남은 한도를 다 써도 된다(리셋되면 어차피 사라짐).
//  · 무료 한도는 모델마다 따로다 → 쓸 수 있는 모델 수만큼 예산이 커진다.
//    덜 쓴 모델부터 골라 한도를 고루 쓰고, 대체 모델이 막혀 있으면 하루 초반에 바로 알아채 예산에서 뺀다.

export const DAILY_PER_MODEL = Math.max(1, Number(process.env.AI_DAILY_BUDGET) || 20); // 모델당 하루 예산(실측보다 약간 보수적)
const MIN = 60 * 1000;
const LAST_HOUR_MS = 60 * MIN;

const fmt = (timeZone) => new Intl.DateTimeFormat('en-US', {
  timeZone, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
});
const PT = fmt('America/Los_Angeles'), KST = fmt('Asia/Seoul'), ET = fmt('America/New_York');
function parts(f, ms) { const o = {}; for (const p of f.formatToParts(new Date(ms))) o[p.type] = p.value; return o; }
const isWeekday = (p) => p.weekday !== 'Sat' && p.weekday !== 'Sun';

// 한도가 리셋되는 '한도일' = 미 태평양시 날짜
export function quotaDay(ms) { const p = parts(PT, ms); return `${p.year}-${p.month}-${p.day}`; }

// 국내 정규장 시간이 평소(09:00~15:30)와 다른 날 — 거래소 공지. 수능일은 개장·마감 모두 1시간 늦게(10:00~16:30),
// 새해 첫 거래일은 개장식으로 10시 개장(마감은 그대로). 공지가 나오면 해마다 더한다 — docs/app.js의 KRX_LATE와 같게(자체 테스트가 비교, 46차)
export const KRX_LATE = { '2026-11-19': [10 * 60, 16 * 60 + 30], '2027-01-04': [10 * 60, 15 * 60 + 30] };
// 그날(한국 날짜) 국내 정규장 [개장, 마감] — 한국시간 0시부터 분
export function krHours(ms) { const k = parts(KST, ms); return KRX_LATE[`${k.year}-${k.month}-${k.day}`] || [9 * 60, 15 * 60 + 30]; }
// 장 시간대 — 국내 평일 개장~마감 30분 뒤(평소 09:00~15:59 KST — 마감 동시호가·시간외 일부 포함, 늦게 여는 날은 그만큼 늦게), 미국 평일 09:30~15:59 ET. 공휴일은 구분하지 않는다.
export function isKrSession(ms) { const k = parts(KST, ms); const m = +k.hour * 60 + +k.minute, [open, close] = krHours(ms); return isWeekday(k) && m >= open && m < close + 30; }
export function isUsSession(ms) { const e = parts(ET, ms); const m = +e.hour * 60 + +e.minute; return isWeekday(e) && m >= 9 * 60 + 30 && m < 16 * 60; }
export const inSession = (market, ms) => (market === 'KR' ? isKrSession(ms) : isUsSession(ms));

// 미국 시간외 거래 시간대(평일, 뉴욕 시각) — 프리마켓 04:00~09:29 'pre', 애프터마켓 16:00~19:59 'post', 그 밖 null
export function usExtWindow(ms) {
  const e = parts(ET, ms);
  if (!isWeekday(e)) return null;
  const m = +e.hour * 60 + +e.minute;
  if (m >= 4 * 60 && m < 9 * 60 + 30) return 'pre';
  if (m >= 16 * 60 && m < 20 * 60) return 'post';
  return null;
}

// 애프터마켓이 끝난 같은 날 밤(평일 20:00~23:59 ET, 한국 오전) — 그날 시간외 봉이 아직 남아 마지막 시간외 가격을 받을 수 있다
export function usAfterPostSameDay(ms) {
  const e = parts(ET, ms);
  return isWeekday(e) && +e.hour >= 20;
}

// 뉴스·공시를 회차마다(5분) 받는 시간대(182차 — 12/9 사용자 '주식은 정보를 누가 더 빨리 얻느냐') — 국내 종목은 평일 07:00~19:59(한국 시각 — 아침 기사·개장 전 공시부터
// 넥스트레이드 애프터마켓이 끝나는 20시까지), 미국 종목은 평일 04:00~19:59(뉴욕 시각 — 프리마켓부터 애프터마켓까지, 한국 시각 겨울 18:00~다음 날 09:59).
// 그 밖엔 15분마다(fetch.mjs REFRESH_MIN). 공휴일은 구분하지 않는다(받는 횟수만 조금 늘 뿐)
export function fastNews(market, ms) {
  const p = parts(market === 'KR' ? KST : ET, ms), h = +p.hour;
  return isWeekday(p) && h >= (market === 'KR' ? 7 : 4) && h < 20;
}

// 휴장 확인 시간대 — 정규장 개장 10분 뒤 ~ 마감 10분 전(국내 09:10~15:19 KST, 미국 09:40~15:49 ET)이면 그 시장의 날짜, 아니면 null.
// 이 시간에 시세가 '장중'이 아니면 그날은 휴장(또는 조기 폐장)이다 — 화면의 '갱신 없음' 경고가 휴장일에 뜨지 않게 기록한다.
// 국내는 그날 장 시간 기준(수능일 10:10~16:19 — 10시 전 '개장 전' 시세로 휴장 기록을 남기지 않게, 46차)
export function closedCheckDay(market, ms) {
  const p = parts(market === 'KR' ? KST : ET, ms);
  const m = +p.hour * 60 + +p.minute;
  const [open, close] = market === 'KR' ? krHours(ms) : [9 * 60 + 30, 16 * 60];
  return isWeekday(p) && m >= open + 10 && m < close - 10 ? `${p.year}-${p.month}-${p.day}` : null;
}

// 그 순간의 장 시간 가중치 — 국내 정규장 3, 그 외 0. 국내 정규장 첫 1분엔 개장 몫(OPEN_BONUS)을 한꺼번에 더한다(194차 — 12/10 사용자 '미장은 안 하니까
// AI는 국내 개장 쪽으로 돌려줘'): 예전엔 미국 정규장 1(6시간 30분 — 국내 장이 있는 날 하루 몫의 약 1/4, 60회 중 15회)을 밤사이 미국 종목 분석이 썼다
// (12/10 밤사이 미국 종목 14회 — 09:00~10:39 국내 종목 분석은 0회). 미국 종목은 종목마다 AI를 부르지 않고 장 마감 때 한 번만 정리하므로(fetch.mjs 6-0)
// 그 몫을 국내 개장 때 푼다 — 밤사이엔 풀리는 몫이 없어 다른 일이 개장 몫을 먼저 쓰지 못한다(장 마감 정리·아침 큰 소식은 앞당겨 쓰고 개장 몫에서 갚음).
// 늦게 여는 날은 그 개장 시각(수능일 10:00) · 국내 장이 없는 날(주말)은 하루 내내 0이라 앞당긴 몫과 리셋 1시간 전만
export const KR_WEIGHT = 3, OPEN_BONUS = 390;
export function marketWeight(ms) {
  if (!isKrSession(ms)) return 0;
  const k = parts(KST, ms);
  return +k.hour * 60 + +k.minute === krHours(ms)[0] ? KR_WEIGHT + OPEN_BONUS : KR_WEIGHT;
}

// 지금 한도일의 시작·끝 — 태평양시 날짜가 바뀌는 분을 찾는다(서머타임 전환일도 정확). 1시간 단위로 접근 후 분 단위로 맞춤.
export function quotaDayRange(ms) {
  const day = quotaDay(ms);
  const base = ms - (ms % MIN);
  let start = base;
  while (quotaDay(start - 60 * MIN) === day) start -= 60 * MIN;
  while (quotaDay(start - MIN) === day) start -= MIN;
  let end = base + MIN;
  while (quotaDay(end + 60 * MIN) === day) end += 60 * MIN;
  while (quotaDay(end) === day) end += MIN;
  return { day, start, end };
}

// 한도일의 분 단위 장 시간 가중치 — 시작·끝, 분마다의 가중치, 합계
function dayWeights(ms) {
  const { start, end } = quotaDayRange(ms);
  const w = [];
  let total = 0;
  for (let t = start; t < end; t += MIN) { const x = marketWeight(t); w.push(x); total += x; }
  return { start, end, w, total };
}

// 한도일 중 지금까지 지나간 장 시간 가중치의 비율 [0,1], 그리고 리셋 1시간 전인지
export function elapsedFraction(ms, dw = dayWeights(ms)) {
  let done = 0;
  for (let i = 0, t = dw.start; i < dw.w.length && t < ms; i++, t += MIN) done += dw.w[i];
  return { fraction: dw.total ? done / dw.total : 0, lastHour: dw.end - ms <= LAST_HOUR_MS };
}

// 저장된 기록에서 형식이 맞는 항목만 남긴다(손상·수동 편집된 파일이 계산을 망치지 않게)
const isObj = (o) => !!o && typeof o === 'object' && !Array.isArray(o);
const clean = (o, ok) => Object.fromEntries(Object.entries(isObj(o) ? o : {}).filter(([, v]) => ok(v)));

// 회차 시작: 저장된 기록(status.json의 budget)을 이어받되 한도일이 바뀌었으면 새로 시작한다.
// fraction·lastHour·rolled는 이번 회차 계산용이라 저장하지 않는다(toStored 참고).
export function startBudget(prev, ms = Date.now()) {
  const day = quotaDay(ms);
  const rolled = !isObj(prev) || prev.day !== day;
  const used = rolled ? {} : clean(prev.used, (v) => Number.isInteger(v) && v >= 0);
  const out = rolled ? {} : clean(prev.out, (v) => typeof v === 'string' && v !== '');
  const dw = dayWeights(ms); // 다음 배분 시각 계산(nextAllowanceAt)에 다시 쓴다 — 저장하지 않음
  return { day, used, out, ...elapsedFraction(ms, dw), rolled, dw };
}
export const toStored = (b) => ({ day: b.day, used: b.used, out: b.out });
// 오늘 쓴 횟수 — 지금 설정된 모델만 센다(설정에서 뺀 모델의 사용분은 남은 모델의 한도와 무관)
export const totalUsed = (b, models) => models.reduce((a, m) => a + (b.used[m] || 0), 0);

// 오늘 쓸 수 있는 총량 — 아직 쓸 수 있는 모델은 모델당 예산, 한도 소진·사용 불가로 빠진 모델은 실제로 쓴 만큼만
export function capacity(b, models) {
  return models.reduce((a, m) => a + (b.out[m] ? (b.used[m] || 0) : DAILY_PER_MODEL), 0);
}

// 지금 더 쓸 수 있는 호출 수 — 리셋 1시간 전부터는 제한 없음(쓸 수 있는 모델이 남아 있는 한).
// ahead: 시간 배분보다 앞당겨 쓸 수 있는 횟수(85차 애프터마켓 이유 — 11/18 미국 장 몫 14회를 새벽 6시까지 다 써 한국 06:00~09:00엔 몫이 없었다).
// 하루 총량은 넘지 않고, 앞당긴 만큼은 뒤에 풀리는 몫에서 갚는다(쓴 횟수로 계산하므로 따로 기록하지 않음)
export function allowance(b, models, ahead = 0) {
  if (!models.some((m) => !b.out[m])) return 0;
  if (b.lastHour) return Infinity;
  const cap = capacity(b, models), used = totalUsed(b, models);
  return Math.max(0, Math.min(cap - used, Math.floor(cap * b.fraction) + ahead - used));
}

// 지금은 몫이 없을 때, 다음에 1회 이상 쓸 수 있게 되는 시각(ms, 분 단위) — 화면의 '다음 분석 ○○:○○부터' 표시용.
// 같은 한도일 안에서 리셋 1시간 전이 되면 무조건 가능. 쓸 모델이 하나도 없으면 null(다음 한도일까지 불가).
// 예산 상태(day·used·out)가 같으면 결과도 같아 상태 파일이 회차마다 바뀌지 않는다.
export function nextAllowanceAt(b, models, ms) {
  if (!models.some((m) => !b.out[m])) return null;
  const dw = b.dw || dayWeights(ms);
  const lastHourAt = dw.end - LAST_HOUR_MS;
  if (ms >= lastHourAt || allowance(b, models) > 0) return ms;
  const cap = capacity(b, models), used = totalUsed(b, models);
  let done = 0;
  for (let i = 0, t = dw.start; i < dw.w.length; i++, t += MIN) {
    done += dw.w[i];
    const at = t + MIN; // 이 분이 지난 시각
    if (at <= ms) continue;
    if (at >= lastHourAt) return lastHourAt;
    if (dw.total && Math.floor(cap * done / dw.total) - used >= 1) return at;
  }
  return lastHourAt;
}

// 덜 쓴 모델부터(같으면 목록 순서 = 주 모델 우선). 쓸 수 있는 모델이 없으면 null.
export function pickModel(b, models) {
  let best = null;
  for (const m of models) if (!b.out[m] && (best === null || (b.used[m] || 0) < (b.used[best] || 0))) best = m;
  return best;
}
