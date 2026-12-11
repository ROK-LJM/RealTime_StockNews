// pages/app.js — GitHub Pages 정적 버전. 서버 없이 ./data/*.json 을 읽어 렌더링.
'use strict';

const MOVER_THRESHOLD = 3;
const FORECAST_DAYS = 20; // 예측 지평(거래일)
const DRIFT_DAMP = 0.35;  // 추세 감쇠 계수 — 최근 급등락이 그대로 이어진다고 보지 않도록 보수적으로
const CHART_H = 120;      // 차트 높이(px). style.css의 .chart/.chart canvas 높이와 반드시 같아야 한다.

const $ = (s) => document.querySelector(s);
// openAnalysis: 펼쳐 둔 AI 종합분석의 종목코드. 자동 새로고침으로 카드를 다시 그려도 접히지 않게 유지한다.
// loadedOnce: 한 번이라도 시세를 그렸는지. 이후의 일시적 로드 실패로 화면을 비우지 않기 위한 표시.
// sort: 카드 순서('mine' 내 순서 | 'move' 등락 큰 순, 이 기기에 기억). whyAll: '왜 움직였나' 전체 펼침. data: 마지막으로 받은 quotes.json
const state = { timer: null, intervalSec: 60, hist: {}, news: {}, inv: {}, analysis: {}, disc: {}, openAnalysis: new Set(), loadedOnce: false,
  sort: 'mine', view: 'full', whyAll: false, data: null, market: null, moves: {}, status: null, briefOpen: new Map(), cal: null, extwhy: null };

// ---------- 포맷 ----------
function fmtPrice(q) {
  if (q.price == null) return '—';
  if (q.currency === 'KRW') return Math.round(q.price).toLocaleString('ko-KR');
  return '$' + q.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtChange(q) {
  if (q.change == null) return '';
  const v = q.change;
  const sign = v > 0 ? '+' : v < 0 ? '-' : '';
  if (q.currency === 'KRW') return sign + Math.abs(Math.round(v)).toLocaleString('ko-KR');
  if (q.currency === 'KRW2') return sign + Math.abs(v).toLocaleString('ko-KR', { maximumFractionDigits: 2 });
  return sign + '$' + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
function fmtPct(pct) { return pct == null ? '' : `${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`; }
function fmtPctP(d) { return d == null ? '' : `${d >= 0 ? '+' : ''}${d.toFixed(2)}%p`; } // 두 등락률의 차이(%포인트)
function dirClass(pct) { return pct > 0 ? 'up' : pct < 0 ? 'down' : 'flat'; }
function fmtVol(v) {
  if (v == null) return '—';
  if (v >= 1e8) return (v / 1e8).toFixed(1) + '억';
  if (v >= 1e4) return (v / 1e4).toFixed(0) + '만';
  return v.toLocaleString();
}
// 차트 축 라벨용. 통화를 알면 카드 상단의 가격 표기와 같은 형식으로 맞춘다.
function fmtCompact(v, cur) {
  if (cur === 'KRW') return Math.round(v).toLocaleString('ko-KR');
  if (cur) return '$' + (v >= 1000 ? Math.round(v).toLocaleString() : v.toFixed(2));
  return v >= 1000 ? Math.round(v).toLocaleString() : v.toFixed(2);
}
function fmtFlow(v) { // 지수 순매매(억원)
  if (v == null) return '—';
  return (v > 0 ? '+' : v < 0 ? '−' : '') + Math.abs(v).toLocaleString() + '억';
}
function fmtShares(v) { // 종목 순매매(주) → 만주
  if (v == null) return '—';
  const s = v > 0 ? '+' : v < 0 ? '−' : '', a = Math.abs(v);
  if (a >= 10000) return s + (a / 10000).toFixed(a >= 1e6 ? 0 : 1) + '만주';
  return s + a.toLocaleString() + '주';
}
// AI 분석 시각 — 오늘이면 '14:05', 아니면 '10. 14. 14:05'. 값이 없거나 이상하면 빈 문자열(표시 생략).
function fmtAiTime(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const opt = { hour: '2-digit', minute: '2-digit', hour12: false };
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString('ko-KR', opt)
    : d.toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', ...opt });
}
// 기사 시각 — 오늘이면 '13:46', 아니면 '11/5 16:32'(이 기기 시각, 시장 이름표 시각과 같은 꼴). 발행 시각을 모르면 봇이 적은 글자(예전 데이터)
// 봇이 적은 글자는 깃허브 서버(UTC) 시각으로 찍혀 9시간 이르게 보였다(30차) — 발행 시각(pubMs)으로 다시 쓴다
function newsTime(it) {
  const ms = Number(it && it.pubMs);
  if (!Number.isFinite(ms) || ms <= 0) return String((it && it.time) || '');
  const d = new Date(ms), hm = d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}
// 출처 이름 — 구글 뉴스가 이름 대신 주소를 줄 때('https://www.2news.co.kr/'·'www.thecommoditiesnews.com')는 주소 앞뒤를 떼어 '2news.co.kr'처럼(127차)
const srcName = (s) => String(s ?? '').trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');
function cssId(code) { return String(code).replace(/[^a-zA-Z0-9]/g, '_'); }
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
// 외부(뉴스 RSS·AI 응답) 링크는 http/https만 허용 — javascript: 같은 실행 스킴이 섞여 들어와도 클릭으로 실행되지 않게.
function safeUrl(u) {
  const s = String(u ?? '').trim();
  if (!s) return '#'; // 빈 링크가 현재 페이지 주소로 풀리지 않게
  try { const x = new URL(s, location.href); return x.protocol === 'http:' || x.protocol === 'https:' ? x.href : '#'; }
  catch { return '#'; }
}
// 외부 링크 앵커 — 주소 검증 + 속성 이스케이프 + 새 탭(원래 페이지 주소를 넘기지 않음)
function extLink(url, label) { return `<a href="${esc(safeUrl(url))}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`; }

async function loadJson(name) {
  _netFetches++; // 실제로 받은 데이터 파일(91·92차 — 새로고침 결과 '새 데이터를 반영했어요')
  const r = await fetch(`./data/${name}?t=${Date.now()}`, { cache: 'no-store' });
  if (!r.ok) throw new Error(name + ' ' + r.status);
  return r.json();
}

// ---------- 바뀐 파일만 받기 ----------
// 봇이 회차마다 data/manifest.json에 파일별 내용 지문(sha1 앞 10자리)을 남긴다. 화면은 지문만 먼저 받고(1KB 미만)
// 지문이 바뀐 파일만 '?v=지문' 주소로 받는다 — 같으면 이미 받은 것을 그대로 쓴다(1분 갱신 기준 매번 약 220KB → 평소 수 KB).
// 지문 파일이 없거나(배포 직후·옛 데이터) 받은 내용이 지문과 다르면(배포 중 엇갈림) 그 파일은 예전처럼 매번 새로 받는다.
const _files = new Map();     // 파일 이름 → { v: 지문, data }
const _mismatch = new Set();  // 내용이 지문과 달랐던 '이름@지문' — 그 주소는 다시 쓰지 않는다(캐시에 틀린 내용이 남아 있을 수 있어서)
let _manifest = null;
let _netFetches = 0;          // 실제로 받은 데이터 파일 수 — 지문이 같아 이미 받은 것을 쓴 건 세지 않는다(91차 새로고침 결과)
async function loadManifest() {
  try {
    const r = await fetch(`./data/manifest.json?t=${Date.now()}`, { cache: 'no-store' });
    const m = r.ok ? await r.json() : null;
    _manifest = m && m.files && typeof m.files === 'object' ? m.files : null;
  } catch { _manifest = null; }
}
async function sha1Hex(buf) {
  const d = await crypto.subtle.digest('SHA-1', buf);
  return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
}
// optional(85차) — 봇이 만들 때가 따로 있는 파일(큰 소식·애프터마켓 이유): 지문 파일을 받았는데 그 파일 지문이 없으면 아직 없는 파일이라 요청하지 않는다
// (그 전엔 만들어지기 전까지 매분 404 두 건). 지문 파일을 못 받았으면 예전처럼 받아 본다
async function loadData(name, optional = false) {
  const v = _manifest && _manifest[name];
  if (optional && _manifest && v == null) return null;
  if (typeof v !== 'string' || !/^[0-9a-f]{8,40}$/.test(v) || _mismatch.has(`${name}@${v}`)) return loadJson(name);
  const hit = _files.get(name);
  if (hit && hit.v === v) return hit.data;
  _netFetches++; // 지문이 바뀐 파일
  const r = await fetch(`./data/${name}?v=${v}`); // 주소에 지문이 들어 있어 캐시에서 와도 내용이 같다
  if (!r.ok) throw new Error(name + ' ' + r.status);
  const buf = await r.arrayBuffer();
  if (globalThis.crypto?.subtle && !(await sha1Hex(buf)).startsWith(v)) { _mismatch.add(`${name}@${v}`); return loadJson(name); }
  const data = JSON.parse(new TextDecoder().decode(buf));
  _files.set(name, { v, data });
  return data;
}

// ---------- 통계 / 예측 ----------
function periodReturn(closes, n) {
  const L = closes.length;
  if (L <= n) return null;
  const a = closes[L - 1 - n], b = closes[L - 1];
  return a ? (b - a) / a * 100 : null;
}
// 단순 통계 예측: 최근 일간 로그수익률의 평균(추세)·표준편차(변동성)로
// 기하 랜덤워크 중앙값과 ±1σ(≈68%) 밴드를 horizon일까지 투영. (참고용, 투자조언 아님)
function forecast(closes, horizon) {
  if (!closes || closes.length < 25) return null;
  if (!(closes[closes.length - 1] > 0)) return null; // 마지막 종가가 0/비정상이면 0으로 나눠 NaN이 되므로 중단
  const rets = [];
  for (let i = 1; i < closes.length; i++) if (closes[i - 1] > 0) rets.push(Math.log(closes[i] / closes[i - 1]));
  const recent = rets.slice(-60);
  const n = recent.length;
  const mu = recent.reduce((a, b) => a + b, 0) / n;
  const variance = recent.reduce((a, b) => a + (b - mu) * (b - mu), 0) / Math.max(1, n - 1);
  const sigma = Math.sqrt(variance);
  const muUsed = mu * DRIFT_DAMP; // 추세는 감쇠, 변동성(밴드)은 실제 그대로 유지
  const last = closes[closes.length - 1];
  const median = [], upper = [], lower = [];
  for (let t = 1; t <= horizon; t++) {
    const m = last * Math.exp(muUsed * t);
    const band = Math.exp(sigma * Math.sqrt(t));
    median.push(m); upper.push(m * band); lower.push(m / band);
  }
  const end = median[horizon - 1];
  return {
    median, upper, lower, last,
    expReturnPct: (end - last) / last * 100,
    endBandPct: (Math.exp(sigma * Math.sqrt(horizon)) - 1) * 100,
  };
}

// ---------- 시장 분위기(공포·탐욕 막대) ----------
// 0~100점을 다섯 구간 막대(극도의 공포·공포·중립·탐욕·극도의 탐욕 — sources.mjs 기준 25·45·55·75점) 위의 표시로 보여준다.
// 막대는 HTML·CSS라 화면 크기·밝기 테마가 바뀌어도 다시 그릴 필요가 없다.
function renderMood(mood) {
  const n = Number(mood.score);
  const pos = mood.score != null && Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
  const sc = $('#moodScore');
  if (sc) {
    sc.textContent = mood.score ?? '--';
    sc.className = 'mood-score' + (mood.tone === 'fear' ? ' down-c' : mood.tone === 'greed' ? ' up-c' : '');
  }
  $('#moodLabel').textContent = mood.label || '—';
  $('#moodSummary').textContent = mood.summary || '';
  const pin = $('#moodPin');
  if (pin) { pin.hidden = pos == null; if (pos != null) pin.style.left = pos + '%'; }
  $('#moodMeter')?.setAttribute('aria-label', pos == null ? '공포·탐욕 점수 없음' : `공포·탐욕 ${mood.score}점 — ${mood.label || ''}`);
}

// 차트 색은 CSS 토큰에서 읽는다(밝은·어두운 화면). 테마가 바뀔 때만 다시 읽는다.
let _cc = null, _ccKey = null;
function chartColors() {
  const key = document.documentElement.getAttribute('data-theme') || '';
  if (_cc && _ccKey === key) return _cc;
  const s = getComputedStyle(document.documentElement);
  const v = (name, d) => s.getPropertyValue(name).trim() || d;
  _ccKey = key;
  return (_cc = {
    up: v('--up', '#e3263d'), down: v('--down', '#1f66e5'), warn: v('--warn', '#995500'), warnRgb: v('--warn-rgb', '222, 135, 0'),
    muted: v('--muted', '#656a77'), line: v('--line-2', '#d3d7dd'), surface: v('--surface', '#ffffff'), font: v('--font', 'sans-serif'),
  });
}

// ---------- 과거 + 예측 차트 ----------
function drawChart(canvas, closes, fc, opts = {}) {
  const ctx = canvas.getContext('2d');
  const C = chartColors();
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth || 300, H = CHART_H;
  canvas.width = W * dpr; canvas.height = H * dpr; ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, W, H);
  if (!closes || closes.length < 2) {
    ctx.fillStyle = C.muted; ctx.font = `11px ${C.font}`; ctx.textAlign = 'center';
    ctx.fillText('과거 시세 수집 중…', W / 2, H / 2);
    canvas.__c = null;
    return;
  }
  const hist = closes, HN = hist.length, FN = fc ? fc.median.length : 0, N = HN + FN;
  // 실제 시세의 최고/최저 — 라벨은 반드시 이 값을 쓴다(예측 밴드를 섞으면 없던 가격이 표시된다).
  const hHi = Math.max(...hist), hLo = Math.min(...hist);
  let lo = hLo, hi = hHi;
  if (fc) {
    // 예측 밴드가 y축을 통째로 잠식해 실제 시세선이 납작해지지 않도록 기여도를 30%로 제한한다.
    const hSpan = (hHi - hLo) || 1;
    hi = Math.max(hHi, Math.min(Math.max(...fc.upper), hHi + hSpan * 0.30));
    lo = Math.min(hLo, Math.max(Math.min(...fc.lower), hLo - hSpan * 0.30));
  }
  const padTop = 10, padBot = 18, padL = 2, padR = 2, span = (hi - lo) || 1;
  const x = (i) => padL + (i / (N - 1)) * (W - padL - padR);
  const y = (v) => padTop + (1 - (v - lo) / span) * (H - padTop - padBot);
  // 색 판정은 '화면에 그려진 구간'(6개월) 기준이어야 한다. 다른 구간을 쓰면 보이는 방향과 색이 어긋난다.
  const up = hist[HN - 1] >= hist[0];
  const histCol = up ? C.up : C.down;
  // 호버용 메타데이터 저장
  canvas.__c = { hist, fc, dates: opts.dates, currency: opts.currency, geom: { padL, padR, W, padTop, padBot, lo, span, N, HN, FN } };

  if (fc) {
    // ±1σ 밴드 — y축을 clamp했으므로 밖으로 새지 않게 클립한 뒤, 경계선을 그려 형태가 보이게 한다.
    ctx.save();
    ctx.beginPath(); ctx.rect(0, padTop, W, H - padTop - padBot); ctx.clip();
    ctx.beginPath();
    ctx.moveTo(x(HN - 1), y(hist[HN - 1]));
    fc.upper.forEach((v, i) => ctx.lineTo(x(HN + i), y(v)));
    for (let i = FN - 1; i >= 0; i--) ctx.lineTo(x(HN + i), y(fc.lower[i]));
    ctx.closePath();
    const grad = ctx.createLinearGradient(x(HN - 1), 0, x(N - 1), 0);
    grad.addColorStop(0, `rgba(${C.warnRgb},0.22)`); grad.addColorStop(1, `rgba(${C.warnRgb},0.05)`);
    ctx.fillStyle = grad; ctx.fill();
    ctx.strokeStyle = `rgba(${C.warnRgb},0.45)`; ctx.lineWidth = 1; ctx.stroke();
    ctx.restore();
  }
  // 과거 라인
  ctx.beginPath(); ctx.moveTo(x(0), y(hist[0]));
  hist.forEach((v, i) => ctx.lineTo(x(i), y(v)));
  ctx.strokeStyle = histCol; ctx.lineWidth = 1.6; ctx.lineJoin = 'round'; ctx.stroke();
  if (fc) {
    // 예측 중앙값(점선)
    ctx.beginPath(); ctx.moveTo(x(HN - 1), y(hist[HN - 1]));
    fc.median.forEach((v, i) => ctx.lineTo(x(HN + i), y(v)));
    ctx.setLineDash([4, 3]); ctx.strokeStyle = C.warn; ctx.lineWidth = 1.6; ctx.stroke(); ctx.setLineDash([]);
    // 오늘 구분선
    ctx.beginPath(); ctx.moveTo(x(HN - 1), padTop); ctx.lineTo(x(HN - 1), H - padBot);
    ctx.setLineDash([2, 3]); ctx.strokeStyle = C.line; ctx.lineWidth = 1; ctx.stroke(); ctx.setLineDash([]);
  }
  // 라벨 — 반드시 실제 시세의 최고/최저(hHi/hLo). y축 상한(hi/lo)은 예측 밴드가 섞여 있어 쓰면 안 된다.
  ctx.font = `500 10.5px ${C.font}`; ctx.fillStyle = C.muted;
  ctx.textAlign = 'left'; ctx.fillText('6개월 최고 ' + fmtCompact(hHi, opts.currency), 2, padTop);
  ctx.fillText('6개월 최저 ' + fmtCompact(hLo, opts.currency), 2, H - 5);
  if (fc) { ctx.fillStyle = C.warn; ctx.textAlign = 'right'; ctx.fillText('예측 →', W - 2, padTop); }

  // 호버 커서(세로선 + 점)
  if (opts.cursor != null && opts.cursor >= 0 && opts.cursor < N) {
    const i = opts.cursor;
    const val = i < HN ? hist[i] : (fc ? fc.median[i - HN] : null);
    if (val != null) {
      ctx.beginPath(); ctx.moveTo(x(i), padTop); ctx.lineTo(x(i), H - padBot);
      ctx.strokeStyle = C.line; ctx.lineWidth = 1; ctx.setLineDash([]); ctx.stroke();
      ctx.beginPath(); ctx.arc(x(i), y(val), 4, 0, 2 * Math.PI);
      ctx.fillStyle = i < HN ? histCol : C.warn; ctx.fill();
      ctx.strokeStyle = C.surface; ctx.lineWidth = 2; ctx.stroke();
    }
  }
}

// ---------- 차트 호버 툴팁 ----------
let _tip;
function getTip() {
  if (!_tip) { _tip = document.createElement('div'); _tip.className = 'chart-tip'; document.body.appendChild(_tip); }
  return _tip;
}
function hideTip() { if (_tip) _tip.style.display = 'none'; }
function showTip(c, i, e) {
  const HN = c.geom.HN;
  let html;
  if (i < HN) {
    const ms = c.dates && c.dates[i];
    const ds = ms ? new Date(ms).toLocaleDateString('ko-KR', { year: '2-digit', month: '2-digit', day: '2-digit' }) : `${i + 1}일차`;
    html = `<div class="tt-d">${ds}</div><div class="tt-p">${fmtPrice({ price: c.hist[i], currency: c.currency })}</div>`;
  } else {
    const j = i - HN, m = c.fc.median[j], lo = c.fc.lower[j], up = c.fc.upper[j];
    html = `<div class="tt-d">예측 +${j + 1}거래일</div><div class="tt-p">${fmtPrice({ price: m, currency: c.currency })}</div>
      <div class="tt-r">범위 ${fmtPrice({ price: lo, currency: c.currency })} ~ ${fmtPrice({ price: up, currency: c.currency })}</div>`;
  }
  const tip = getTip(); tip.innerHTML = html; tip.style.display = 'block';
  let x = e.clientX + 14, yy = e.clientY - 12;
  if (x + tip.offsetWidth > window.innerWidth - 8) x = e.clientX - tip.offsetWidth - 14;
  if (yy + tip.offsetHeight > window.innerHeight - 8) yy = window.innerHeight - tip.offsetHeight - 8;
  tip.style.left = x + 'px'; tip.style.top = Math.max(8, yy) + 'px';
}
function attachHover(cv) {
  cv.onmousemove = (e) => {
    const c = cv.__c; if (!c || !c.hist) return;
    const rect = cv.getBoundingClientRect();
    const { padL, padR, W, N } = c.geom;
    let i = Math.round((e.clientX - rect.left - padL) / (W - padL - padR) * (N - 1));
    i = Math.max(0, Math.min(N - 1, i));
    drawChart(cv, c.hist, c.fc, { dates: c.dates, currency: c.currency, cursor: i });
    showTip(c, i, e);
  };
  cv.onmouseleave = () => {
    const c = cv.__c; if (c) drawChart(cv, c.hist, c.fc, { dates: c.dates, currency: c.currency });
    hideTip();
  };
}

// ---------- 시장 분위기 + 지수 ----------
// ---------- 미국 지수 선물(187차) ----------
// 12/9 사용자 — 시안 A('미국 지수' 칸에 선물 두 줄)를 고름. 미국 정규장 밖(국내 장중·새벽·월요일 아침)엔 S&P 500·나스닥이 지난 정규장 종가 그대로라, 그 사이 미국 분위기를
// 거의 24시간 거래되는 지수 선물(CME — 야후 ES=F·NQ=F)로 나스닥 다음 두 줄에. 등락은 지난 미국 정규장 마감 때 선물 값 대비(봇 scripts/sources.mjs futFromChart) ·
// 미국 정규장 중(S&P 500·나스닥 OPEN)이거나 선물 마지막 체결이 6시간 넘게 지났으면(주말·선물 휴장) 안 보임 · 묶음 이름 옆에 마지막 체결 시각(휴대폰은 묶음 이름이 없음)
const FUT_STALE_MS = 6 * 3600e3;
const futKst = (ms) => new Date(ms + 9 * 3600e3).toISOString();
function futView(m, now = Date.now()) {
  const fut = (m && Array.isArray(m.futures) ? m.futures : []).filter((f) => f && f.name && f.price > 0 && Number.isFinite(f.change) && Number.isFinite(f.changePct)
    && Number.isFinite(f.at) && now - f.at < FUT_STALE_MS);
  const open = ((m && m.indices) || []).some((i) => i && (i.symbol === '^GSPC' || i.symbol === '^IXIC') && i.marketStatus === 'OPEN');
  return fut.length && !open ? { fut, at: Math.max(...fut.map((f) => f.at)) } : null;
}
// 줄의 풍선 도움말 — 무엇 대비인지(기준 시각·값)와 마지막 체결 시각(한국 시각)
function futTip(f) {
  const md = (ms) => { const s = futKst(ms); return `${+s.slice(5, 7)}/${+s.slice(8, 10)} ${s.slice(11, 16)}`; };
  const base = f.base > 0 && Number.isFinite(f.baseAt)
    ? `지난 미국 정규장 마감(${md(f.baseAt)}) 때 ${f.base.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} 대비` : '지난 미국 정규장 마감 때 대비';
  return `CME 지수 선물(야후 ${f.symbol || ''}) — ${base} · 마지막 체결 ${md(f.at)}(한국 시각)`;
}
async function loadMarket() {
  try {
    const m = await loadData('market.json');
    state.market = m;
    renderMood(m.mood || {});
    // 국내 / 미국 / 환율 세 묶음의 줄 목록 — 작은 카드 7개가 줄바꿈되며 하나만 남던 배치를 없애고, 휴대폰에서 높이를 절반으로.
    // 지수 변동폭은 '포인트'라 통화 기호를 붙이지 않는다(예전엔 미국 지수에 $가 붙었다).
    const num2 = (v) => Math.abs(v ?? 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    const row = (name, price, change, pct, unit = '', est = false, tip = '', cls = '') => {
      const c = dirClass(pct);
      const arrow = pct > 0 ? '▲' : pct < 0 ? '▼' : '–';
      return `<div class="idx-row${cls ? ` ${cls}` : ''}"${est ? ` title="${EST_TIP}"` : tip ? ` title="${esc(tip)}"` : ''}><span class="nm">${esc(name)}${est ? ' <span class="est">예상</span>' : ''}</span>
        <span class="pv">${price}${unit ? `<span class="fx-u">${unit}</span>` : ''}</span>
        <span class="ch ${c}-c">${arrow} ${num2(change)}</span><span class="pc ${c}-c">${fmtPct(pct)}</span></div>`;
    };
    const idxRow = (i) => row(i.name, (i.price ?? 0).toLocaleString('en-US', { maximumFractionDigits: 2 }), i.change, i.changePct, '', expIdx(i));
    const fxRow = (f) => row(f.name, (f.price ?? 0).toLocaleString('ko-KR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), f.change, f.changePct, '원');
    const idx = m.indices || [];
    // 미국 지수 선물 두 줄(187차) — 나스닥 다음(나스닥이 없으면 VIX 앞·끝)에, 묶음 이름 옆에 마지막 체결 시각
    const us = idx.filter((i) => i.currency !== 'KRW'), usRows = us.map(idxRow), fv = futView(m);
    const futRow = (f) => row(f.name, f.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }), f.change, f.changePct, '', false, futTip(f), 'fut');
    if (fv) {
      const nq = us.findIndex((i) => i.symbol === '^IXIC'), vx = us.findIndex((i) => i.symbol === '^VIX');
      usRows.splice(nq >= 0 ? nq + 1 : vx >= 0 ? vx : usRows.length, 0, ...fv.fut.map(futRow));
    }
    const groups = [
      ['국내 지수', idx.filter((i) => i.currency === 'KRW').map(idxRow)],
      [`미국 지수${fv ? ` <small>· 선물은 ${futKst(fv.at).slice(11, 16)} 기준</small>` : ''}`, usRows],
      ['환율', (m.forex || []).map(fxRow)],
    ].filter(([, rows]) => rows.length);
    $('#indices').innerHTML = groups.map(([title, rows]) => `<div class="idx-group"><div class="idx-gt">${title}</div>${rows.join('')}</div>`).join('')
      || '<div class="muted">지수 데이터를 불러오지 못했습니다.</div>';
    try { renderBriefs(m.briefs); } catch (e) { console.warn('브리핑 렌더 실패:', e); } // 브리핑이 깨져도 게이지·지수는 유지
  } catch (e) {
    $('#moodLabel').textContent = '시장 데이터 대기 중'; $('#moodSummary').textContent = '아직 데이터가 생성되지 않았을 수 있어요(첫 갱신 대기).';
  }
}

// ---------- 코스피·코스닥 급등락 핵심 이유 + 수급 (메인 배너) ----------
// AI 핵심의 지수 등락 폭을 지금 등락에 맞춘다(100차 — 11/20 코스피 -5.9%인데 14:20 분석이 '미국 빅테크 급락 여파, 코스피 4%대 급락': 기사 제목
// '[속보] 코스피, 4%대 급락'의 숫자를 옮겨 썼고 재분석 간격(90분) 사이엔 그대로 남는다). 두 지수 이름 바로 뒤(조사·'지수'까지)의 'N%대'·'N.NN%'·'N% 넘게'만 —
// 다른 지수·종목의 숫자, '장중 4%대까지'처럼 이름과 떨어진 숫자, '5% 가까이' 같은 어림, '전날 코스피 4%대'는 그대로 · 보합(±1% 안쪽)인 지수와
// 오늘 09시 전 분석(개장 전 '지난 장 핵심'·어제 판단을 이어 쓴 것)엔 손대지 않음
function coreMag(text, idx, aiAt, now = Date.now()) {
  const s = String(text ?? '');
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString();
  if (!Number.isFinite(aiAt) || kst(aiAt).slice(0, 10) !== kst(now).slice(0, 10) || kst(aiAt).slice(11, 16) < '09:00') return s;
  return (idx || []).reduce((t, [name, pct]) => {
    if (!name || !Number.isFinite(pct) || Math.abs(pct) < 1) return t;
    const n = Math.floor(Math.abs(pct)), nm = String(name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const head = `(?<!(?:전날|전일|어제|간밤)\\s?)(${nm}(?:\\s?지수)?(?:가|이|는|은|도)?\\s*)`;
    const u = t.replace(new RegExp(`${head}(\\d{1,2}(?:\\.\\d+)?)%(대|\\s?(?:넘게|넘는|넘어|이상))?`, 'g'),
      (m, pre, num, tail) => (tail === '대' ? `${pre}${n}%대` : tail ? `${pre}${n}%${tail}` : num.includes('.') ? `${pre}${Math.abs(pct).toFixed(2)}%` : m));
    // 2% 안쪽이면 이름 바로 뒤(숫자까지)의 '급락·급등(세)'은 '하락·상승(세)'로(106차 — 11/25 코스닥 -1.55%에 '…코스닥이 1%대 급락세를 보이고 있다' · 98차 분위기 문구·배너 꼬리표와 같은 기준)
    return Math.abs(pct) >= 2 ? u : u.replace(new RegExp(`${head}((?:\\d{1,2}(?:\\.\\d+)?%대?\\s*)?)급(락|등)(세)?`, 'g'), (m, pre, num, d, se) => `${pre}${num}${d === '락' ? '하락' : '상승'}${se || ''}`);
  }, s);
}
// 분석 뒤 새 기사(150차) — AI 핵심을 만든 뒤(aiAt)에 나온 오늘(한국 날짜) 기사 최신 2건을 AI 핵심 바로 아래에(근거 뉴스와 같은 기사·지금 방향과 반대 말만 있는 제목은 뺌).
// 12/4 '코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환'(12:50)이 12:55부터 기사 목록에 있었는데, AI 핵심이 있으면 목록을 안 보여 줘 13:54 다시 분석할 때까지 안 보였다
// 151차 — 그 안의 순서: 지금 방향으로 움직였다며 원인을 담은 제목 먼저, 물음·전망 제목(ASK_RE)은 맨 뒤, 같은 등급은 새것부터.
// 12/4 장 마감 뒤 두 지수 모두 맨 위가 네이버 프리미엄콘텐츠 '갑작스런 국내증시, 미국증시 급락 : 다시 하락장이 시작되는 걸까? 향후 전망'이었다.
// 원인 꼴은 봇 causeWords와 같다(따옴표 말 뒤 '에·發·여파·쇼크·우려…'·'…發'·' …소식에'·'…우려에'·'…여파·쇼크·충격·공포·탓') — 흔한 말('외국인 매도 우려에')도 거르지 않고
// (AI를 다시 부르는 봇과 달리 순서만 정함), 지금 방향의 오름·내림 말이 함께일 때만('[비트코인 폭락] AI發 암호 위협에 ‘양자컴·보안株’ 강세'는 아님)
// 152차 — 봇과 함께 원인 꼴 더함: '…발 악재·쇼크·훈풍…'(12/4 17:22 코스피 '분석 뒤 새 기사'에서 '…오픈AI발 악재에 코스피 5% 급락하며 휘청'이 원인으로 안 잡혀
// 프리미엄 의견 글 아래였다) · '… 기대(감)에'('증안펀드 기대에 코스닥 5%대 급등') · '… 악재·호재·훈풍·리스크에' — '…기대에도·호재에도'(거꾸로 말)는 아님
const CAUSE_HINT_RE = /['‘"“][^'’"”]{2,30}['’"”]\s*(?:에|發|여파|쇼크|충격|우려|공포|소식|탓)|發|발\s?(?:악재|쇼크|충격|공포|훈풍|호재|리스크|우려)|\s소식에|우려(?:감)?(?:에|로|속|\s(?:확산|고조|부각|재부각))|\s기대(?:감)?(?:에|로|속)(?![가-힣])|\s(?:악재|호재|훈풍|리스크)(?:에|로|으로|속)(?![가-힣])|(?:여파|쇼크|충격|공포|탓)(?:에|에도|로|으로|속)?(?![가-힣A-Za-z0-9])/;
// 물음·전망 제목 — 종목 뉴스의 weakTitle(SPEC_RE)에서 물음·전망 꼴만('…걸까?'·'…빠지나'·'…이유는'·'향후 전망'·'[증시 전망]'·'무슨 일'·'봤더니'). 지수 기사엔
// 'N거래일 연속 상승'·'···'(가운뎃점 말줄임)이 흔한 사실이라 weakTitle을 그대로 쓰면 '코스피, 외국인 매수에 5거래일 연속 상승…5300선 마감'까지 뒤로 갔다(12/1~12/4 되짚기 453번 중 87번)
const ASK_RE = /[가-힣]까\s*(?:[?？]|$|…|\.\.\.|\s:\s)|[?？]\s*$|(?<![-–]\s?)(?![어아])[가-힣]나\s*$|(?:이유|까닭|배경|비결|원인)(?:는|은)?\s*['"’”]?\s*$|(?:향후|주가|증시|시장)\s?전망|\[[^\]]*전망[^\]]*\]|무슨\s?일|봤더니|이유['"’”]\s|대응\s?(?:전략|기준)/;
// 152차 — 따옴표로 묶은 '…이유" 뒤에 설명'('"코스피 급락한 날 또 폭등한 양자·보안주, 지금 올라타면 위험한 이유" 차트에 나타난 과열 신호와 대응 기준' —
// 12/4 17:09 코스피 '분석 뒤 새 기사' 맨 위였다)·'대응 전략·기준'(투자 해설)도 맨 뒤
const headRank = (t, pct) => (pct && CAUSE_HINT_RE.test(t) && titleDir(t) === Math.sign(pct) ? 0 : ASK_RE.test(t) ? 2 : 1);
function newerHeads(reason, pct, now = Date.now(), closedKR = '') {
  const at = Number(reason && reason.aiAt);
  const day = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10), wd = new Date(now + 9 * 3600e3).getUTCDay();
  // 151차 — 국내 휴장일(주말·봇이 확인한 휴장일 closedKR)엔 안 보임: 11/28(토) 금요일 판단 아래 주말 기사('일론 머스크, 어린이들에게 스페이스X 주식 선물한다고?')가 붙었다
  if (!reason || !reason.ai || !Number.isFinite(at) || at <= 0 || wd === 0 || wd === 6 || day(now) === closedKR) return [];
  const known = new Set((Array.isArray(reason.ai.items) ? reason.ai.items : []).map((x) => x && x.title));
  return (Array.isArray(reason.headlines) ? reason.headlines : [])
    .filter((h) => h && h.title && Number.isFinite(h.pubMs) && h.pubMs > at && day(h.pubMs) === day(now) && !known.has(h.title) && !(pct && titleDir(h.title) === -Math.sign(pct)))
    .sort((a, b) => headRank(a.title, pct) - headRank(b.title, pct) || b.pubMs - a.pubMs).slice(0, 2);
}
function renderBriefs(briefs, now = Date.now()) {
  const el = $('#briefs');
  if (!el) return;
  if (!briefs || !briefs.length) { el.innerHTML = ''; return; }
  const mags = briefs.map((x) => [x.name, x.changePct]); // AI 핵심 속 두 지수의 등락 폭을 지금 등락으로(100차)
  el.innerHTML = briefs.map((b) => {
    const pct = b.changePct ?? 0;
    const { est, dirCls, tagCls, cardCls, arrow, label } = briefLook(pct, (state.market?.indices || []).find((i) => i && i.currency === 'KRW' && i.name === b.name), b.reason && b.reason.ai ? b.reason.aiAt : null, now);
    const ai = b.reason && b.reason.ai;
    let reasonBlock;
    if (ai && ai.items && ai.items.length) {
      const items = ai.items.map((it) => `<div class="ai-item">
        ${extLink(it.link, it.title)}
        ${it.why ? `<span class="ai-why">— ${esc(it.why)}</span>` : ''}</div>`).join('');
      const at = fmtAiTime(b.reason.aiAt); // 한도 배분으로 이전 판단을 이어 쓸 수 있어 분석 시각을 함께 보여준다
      // AI 핵심의 문장 끝('…급등세를 보이고 있습니다.')·부풀린 말은 종목 진단처럼 뗀다(120차 — plainEnd · 10/20~11/27 지수 AI 핵심 348건 중 208건이 문장 끝)
      // 근거 뉴스는 접을 수 있게 — 휴대폰에선 처음에 접어 둔다(펼친 상태는 새로고침해도 유지)
      const key = String(b.key || b.name);
      const open = state.briefOpen.has(key) ? state.briefOpen.get(key) : !isNarrow();
      const nw = newerHeads(b.reason, pct, now, state.data?.closed?.KR || '');
      const newer = nw.length ? `<div class="brief-new"><span class="bn-lab">분석 뒤 새 기사</span>${nw.map((h) => `<div class="bn-it"><span class="bn-t">${esc(newsTime(h))}</span>${extLink(h.link, h.title)}<span class="brief-src">${esc(srcName(h.source))}</span></div>`).join('')}</div>` : '';
      reasonBlock = `<div class="brief-reason"><span class="ai-badge">AI 핵심</span>${esc(plainEnd(coreMag(ai.summary, mags, b.reason.aiAt)))}${at ? ` <span class="ai-at">${esc(at)} 분석</span>` : ''}</div>${newer}
        <details class="ai-items-d" data-key="${esc(key)}"${open ? ' open' : ''}><summary>근거 뉴스 ${ai.items.length}건</summary>
        <div class="ai-items">${items}</div></details>`;
    } else {
      const heads = (b.reason && b.reason.headlines) || [];
      const top = heads[0];
      const reasonHtml = top
        ? `${extLink(top.link, top.title)} <span class="brief-src">${esc(srcName(top.source))}</span>`
        : '<span class="muted">관련 뉴스를 찾지 못했습니다.</span>';
      const more = heads.slice(1, 3).map((h) => extLink(h.link, h.title)).join('<span class="dot">·</span>');
      reasonBlock = `<div class="brief-reason">${reasonHtml}</div>${more ? `<div class="brief-more">${more}</div>` : ''}`;
    }
    const f = b.flow;
    const flowHtml = f
      ? `<div class="brief-flow">수급<span class="u">(억원${flowWhen(f.date)})</span>
          <span><i>외국인</i> <b class="${dirClass(f.foreign)}-c">${fmtFlow(f.foreign)}</b></span>
          <span><i>기관</i> <b class="${dirClass(f.institution)}-c">${fmtFlow(f.institution)}</b></span>
          <span><i>개인</i> <b class="${dirClass(f.personal)}-c">${fmtFlow(f.personal)}</b></span></div>`
      : '<div class="brief-flow muted">수급 데이터 없음</div>';
    return `<div class="brief ${cardCls}">
      <div class="brief-head">
        <span class="brief-name">${esc(b.name)}</span>
        <span class="brief-chg ${dirCls}-c"${est ? ` title="${EST_TIP}"` : ''}>${est ? '<span class="est">예상</span> ' : ''}${arrow} ${fmtPct(pct)}</span>
        <span class="brief-tag ${tagCls}">${label}</span>
      </div>
      ${reasonBlock}
      ${flowHtml}
    </div>`;
  }).join('');
  el.querySelectorAll('details.ai-items-d').forEach((d) => d.addEventListener('toggle', () => state.briefOpen.set(d.dataset.key, d.open)));
}
const isNarrow = () => window.matchMedia('(max-width: 720px)').matches;

// ---------- 보유 종목 ----------
async function loadQuotes() {
  let data, news, hist, inv, analysis, disc, moves, cal, themes, extwhy, nx, mac, usc, feed;
  try {
    [data, news, hist, inv, analysis, disc, moves, cal, themes, extwhy, nx, mac, usc, feed] = await Promise.all([
      loadData('quotes.json'),
      loadData('news.json').catch(() => ({})),
      loadData('history.json').catch(() => ({})),
      loadData('investors.json').catch(() => ({})),
      loadData('analysis.json').catch(() => ({})),
      loadData('disclosures.json').catch(() => ({})),
      loadData('moves.json').catch(() => ({})),
      loadData('calendar.json').catch(() => null),
      loadData('themes.json', true).catch(() => null), // 큰 소식(78차) — 못 받으면 직전 값(아직 없으면 요청 안 함)
      loadData('extwhy.json', true).catch(() => null), // 애프터마켓 이유(85차) — 못 받으면 직전 값(아직 없으면 요청 안 함)
      loadData('overnight.json', true).catch(() => null), // 간밤 미국(141차) — 못 받으면 직전 값(아직 없으면 요청 안 함)
      loadData('macro.json', true).catch(() => null), // 시장 일정 소식(187차 — 큰 소식 맨 앞 일정 칸) — 못 받으면 직전 값(아직 없으면 요청 안 함)
      loadData('usclose.json', true).catch(() => null), // 미국 장 마감 정리(194차 — 간밤 미국 칸 맨 위 'AI 핵심') — 못 받으면 직전 값(아직 없으면 요청 안 함)
      loadData('feed.json', true).catch(() => null), // 새로 들어온 소식(198차 — 시장 칸 아래) — 못 받으면 직전 값(아직 없으면 요청 안 함)
    ]);
  } catch (e) {
    // 자동 새로고침 중 일시적 실패(5xx·오프라인 등)로 이미 그려진 화면을 지우지 않는다.
    // 첫 로딩 전이라면 안내를 띄우고, 이미 표시 중이라면 기존 시세를 유지한 채 실패만 알린다.
    console.warn('시세 로드 실패:', e);
    if (state.loadedOnce) { $('#clock').textContent = '갱신 실패'; $('#clock').classList.add('warn'); $('#clock').title = '잠시 후 다시 시도합니다 — 화면은 마지막 시세'; }
    else $('#grid').innerHTML = `<div class="muted">아직 데이터가 없습니다. GitHub Actions 첫 실행을 기다려주세요.</div>`;
    return;
  }
  state.news = news || {};
  state.hist = hist || {};
  state.inv = inv || {};
  state.analysis = analysis || {};
  state.disc = disc || {};
  state.moves = moves || {};
  if (cal && Array.isArray(cal.events)) state.cal = cal; // 공시 일정 달력 — 못 받으면 직전 값
  if (themes && Array.isArray(themes.items)) state.themes = themes;
  if (extwhy && extwhy.items && typeof extwhy.items === 'object') state.extwhy = extwhy;
  if (nx && Array.isArray(nx.sectors)) state.overnight = nx;
  if (mac && Array.isArray(mac.items)) state.macro = mac;
  if (usc && typeof usc.day === 'string') state.usclose = usc;
  if (feed && Array.isArray(feed.items)) state.feed = feed;
  state.data = data;
  state.checkedAt = Date.now();
  renderClock(); // 상단 시계 — 확인 시각(새로고침 버튼의 결과는 버튼 아래 알림창, 92차)
  renderQuotes();
}

// 받은 데이터로 '한눈에'와 카드를 그린다 — 카드 순서만 바꿀 때는 다시 받지 않고 이것만 호출
function renderQuotes() {
  const data = state.data;
  if (!data) return;
  const quotes = data.quotes || [];
  if (!quotes.length) { $('#grid').innerHTML = '<div class="muted">추적 종목이 없습니다. 종목 편집으로 추가하세요.</div>'; return; }

  // 갱신 시각·장 상태는 시장마다 다르므로(국내 마감인데 미국은 장중 등) 그룹 헤더에서 각각 보여준다.
  $('#updated').textContent = `총 ${quotes.length}종목`;

  const ordered = orderedGroups(quotes);
  try { renderBoard(ordered, data.closed, data.measures); } catch (e) { console.warn('한눈에 렌더 실패:', e); }
  try { renderFeed(); } catch (e) { console.warn('새로 들어온 소식 렌더 실패:', e); } // 시장 칸 아래(198차)
  // '등락 큰 순'이면 그룹 안에서 움직임이 큰 종목부터(같으면 원래 순서 유지, 수집 실패는 맨 뒤)
  const move = (q) => (q && q.ok ? Math.abs(q.changePct ?? 0) : -1);
  const html = ordered.map(({ g, list }) => {
    const shown = state.sort === 'move' ? [...list].sort((a, b) => move(b) - move(a)) : list;
    try { return renderGroup(g, shown, data.closed); }
    catch (e) { console.warn('그룹 렌더 실패:', g.key, e); return ''; }
  }).join('');
  hideTip(); // 카드를 통째로 교체하므로, 가리키던 종목의 툴팁이 화면에 남지 않게 먼저 지운다
  const io = chartObserver();
  if (io) io.disconnect(); // 교체될 예전 차트는 지켜보지 않는다(떨어져 나간 요소를 계속 붙잡지 않게)
  $('#grid').innerHTML = html || '<div class="muted">표시할 종목이 없습니다.</div>';
  if (html) state.loadedOnce = true; // 실제로 카드를 그린 뒤에만 '표시 중' 상태로 본다
  if (window.syncJump) window.syncJump(); // 그룹 수가 바뀌었을 수 있으므로 이동 버튼 상태를 다시 맞춘다

  // 차트는 화면 가까이 온 카드만 그린다 — 종목이 많으면 1분마다 전부 다시 그리는 비용이 크다(특히 휴대폰).
  // 간단히 보기처럼 차트가 숨겨져 있으면 보일 때 그린다. 지켜보기를 못 쓰는 브라우저는 예전처럼 바로 그린다
  for (const q of quotes) {
    const cv = document.getElementById('chart-' + cssId(q.code));
    if (!cv) continue;
    cv.__q = q;
    attachHover(cv);
    if (io) io.observe(cv); else drawCardChart(cv);
  }
  for (const q of quotes) { try { renderAnalysis(q, state.analysis[q.code]); } catch (e) { console.warn('분석 렌더 실패:', q && q.code, e); } }
  for (const q of quotes) { try { renderDisc(q, state.disc[q.code]); } catch (e) { console.warn('공시 렌더 실패:', q && q.code, e); } }
  for (const q of quotes) { try { renderMoves(q, state.moves[q.code]); } catch (e) { console.warn('급등락 기록 렌더 실패:', q && q.code, e); } }
  for (const q of quotes) { try { renderNews(q, state.news[q.code]); } catch (e) { console.warn('뉴스 렌더 실패:', q && q.code, e); } }
  try { renderSeenLine(ordered.flatMap((x) => x.list)); } catch (e) { console.warn('새 기사 줄 렌더 실패:', e); } // 지난번 본 뒤 새 기사·공시(190차)
}

let _chartIO = null;
function chartObserver() {
  if (typeof IntersectionObserver !== 'function') return null;
  if (!_chartIO) _chartIO = new IntersectionObserver((entries) => {
    for (const e of entries) if (e.isIntersecting) { _chartIO.unobserve(e.target); drawCardChart(e.target); }
  }, { rootMargin: '600px 0px' });
  return _chartIO;
}
function drawCardChart(cv) {
  const q = cv.__q;
  if (!q) return;
  try {
    const s = liveSeries(q, state.hist[q.code]); // 끝값은 지금 가격(43차)
    const fc = s ? forecast(s.closes, FORECAST_DAYS) : null;
    drawChart(cv, s && s.closes, fc, { dates: s && s.dates, currency: q.currency });
  } catch (e) { console.warn('차트 렌더 실패:', q && q.code, e); }
}

// ---------- 시장(국장·미장) 그룹 ----------
const MARKET_GROUPS = [
  { key: 'KR', label: '국내 증시', hint: '코스피·코스닥' },
  { key: 'US', label: '해외 증시', hint: '미국' },
];
// market 값이 없어도 통화로 시장을 추정한다(카드 표시 로직과 동일 규칙).
function marketOf(q) { return q.market || (q.currency === 'KRW' ? 'KR' : 'US'); }
// 국장·미장을 나눠 렌더 — 종목이 많아져도 한눈에 구분되도록. 예상하지 못한 시장 값이 들어와도 종목이 사라지지 않게 별도 묶음으로.
function orderedGroups(quotes) {
  const groups = {};
  for (const q of quotes) { const m = marketOf(q); (groups[m] = groups[m] || []).push(q); }
  const known = MARKET_GROUPS.map((g) => g.key);
  const extra = Object.keys(groups).filter((k) => !known.includes(k)).map((k) => ({ key: k, label: k, hint: '' }));
  return [...MARKET_GROUPS, ...extra].filter((g) => groups[g.key] && groups[g.key].length) // 빈 묶음은 헤더도 만들지 않음
    .map((g) => ({ g, list: groups[g.key] }));
}

// 그 시장의 마지막 시세 시각 — 오늘이면 '18:17', 아니면 '10/17 05:00'(짧게: 이름표가 한 줄에 들어가게)
function lastTimeOf(list) {
  const times = list.map((q) => q.asOf).filter(Boolean).map((s) => +new Date(s)).filter(Number.isFinite);
  if (!times.length) return '';
  const d = new Date(Math.max(...times));
  const hm = d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
  return d.toDateString() === new Date().toDateString() ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

// ---------- 시장 비교 · 6개월 신고가 · 지난 급등락 ----------
// 시장 현지 날짜(YYYYMMDD) — 국내는 서울, 그 밖은 뉴욕 기준(봇의 급등락 기록 날짜와 같은 규칙)
function marketYmd(ms, market) {
  const tz = market === 'KR' ? 'Asia/Seoul' : 'America/New_York';
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms).replace(/-/g, '');
}
// 첫 체결 전 — 국내 장중인데 오늘 거래량이 없으면 아직 체결이 없는 것(가격 = 어제 종가·0%). 개장 직후엔 체결이 늦게 잡히는 종목이 있고,
// 시가가 10% 넘게 벌어지면 거래소가 시가 결정을 2분 미룬다(정적 변동성 완화장치). 0%로 세지 않는다 — 평균·시장 대비에서 빼고 칸은 '체결 전'·맨 뒤.
// 매매 정지 종목은 멈추기 직전 값이 있으니 해당 없음
function pendingOf(q) { return !!(q && q.ok && marketOf(q) === 'KR' && q.marketStatus === 'OPEN' && !(q.volume > 0) && !q.halt); }
// 개장 전(국내 동시호가 — 네이버 시세가 어제 종가·0%) — 칸은 '+0.00%' 대신 '개장 전'(79차, 11/18 08:55 화면 — 31칸이 모두 '+0.00%'라 오늘 보합처럼 보였다),
// 평균·오른/내린 수에서도 뺀다
function preOf(q) { return !!(q && q.ok && marketOf(q) === 'KR' && q.marketStatus === 'PREOPEN'); }
// 매매 정지 — 봇이 붙인 halt('market' 시장 전체 · 'stock' 그 종목만), 장중일 때만
const haltOf = (q) => (q && q.ok && q.halt && q.marketStatus === 'OPEN' ? q.halt : '');
// '한눈에' 칸 순서 — 많이 오른 종목부터, 첫 체결 전은 체결된 종목 뒤, 시세 실패는 맨 뒤
const tileRank = (q) => (q && q.ok ? (pendingOf(q) ? -1e9 : q.changePct ?? 0) : -Infinity);
// 내 종목 등락률의 단순 평균(보유 비중을 모르므로 종목마다 같은 무게) — 수집 실패·값 없는·첫 체결 전 종목은 뺀다
function avgPct(list) {
  const v = list.filter((q) => q && q.ok && Number.isFinite(q.changePct) && !pendingOf(q) && !preOf(q)).map((q) => q.changePct);
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}
// 예상 지수 — 개장 직전(국내 8시 40~50분쯤부터)과 9시 몇 초 동안 네이버 지수는 '개장 전'인 채로 동시호가 주문으로 계산한 예상값을 준다.
// 실제 지수처럼 보이지 않게 '예상'을 붙이고 종목과 비교(시장 대비)하지 않는다. 0%(어제 종가 그대로)는 예상값이 아님
const expIdx = (i) => !!(i && i.marketStatus === 'PREOPEN' && Number.isFinite(i.changePct) && i.changePct !== 0);
const EST_TIP = '9시 개장 전 동시호가 주문으로 계산한 예상 지수 — 개장이 가까울수록 맞고 실제 시가와 다를 수 있어요';
// 지수 핵심 이유 머리 — 개장 전엔 이유가 지난 장 판단이라 '지난 장 핵심'·색 없음. 예상 지수면 '예상'을 붙인다
// 154차 — 장중인데 AI 핵심이 오늘 개장 전 판단이면(aiAt — 개장 뒤 첫 정규 회차 전이나 몫이 없어 지난 장 판단을 이어 쓸 때) 머리도 '지난 장 핵심'·꼬리표 색 없음(tagCls) —
// 등락 숫자·카드 색은 오늘 것 그대로. 12/7 09:01 코스피 +1.91%가 '상승 핵심 이유' 아래 12/4 15:25 분석 '…매도 사이드카 발동 속 급락세'였다(코스닥도 12/4 14:40)
function briefLook(pct, idx, aiAt = null, now = Date.now()) {
  const pre = !!(idx && idx.marketStatus === 'PREOPEN');
  const k = (ms) => new Date(ms + 9 * 3600e3), day = (ms) => k(ms).toISOString().slice(0, 10);
  const old = !!(idx && idx.marketStatus === 'OPEN') && Number.isFinite(aiAt) && aiAt > 0 && (day(aiAt) !== day(now) || k(aiAt).getUTCHours() * 60 + k(aiAt).getUTCMinutes() < krHours(now)[0]);
  const dirCls = pre || !pct ? 'flat' : pct < 0 ? 'down' : 'up';
  return { est: expIdx(idx), dirCls, tagCls: old ? 'flat' : dirCls, cardCls: dirCls === 'flat' ? '' : `brief-${dirCls}`, arrow: pct > 0 ? '▲' : pct < 0 ? '▼' : '–',
    label: pre || old ? '지난 장 핵심' : pct <= -2 ? '급락 핵심 이유' : pct <= -1 ? '하락 핵심 이유' : pct >= 2 ? '급등 핵심 이유' : pct >= 1 ? '상승 핵심 이유' : '오늘의 핵심' }; // ±2% 넘어야 급락·급등(106차 — 98차 분위기 문구와 같은 기준)
}
// 같은 시장 지수(market.json의 기호) — '한눈에' 시장 머리에 내 종목 평균과 나란히(예상 지수면 exp)
// list(그 시장 종목 시세)가 개장 전(국내 종목이 어제 종가 0% · 장중 종목 없음)이면 예상 지수만(196차) — 8시 프리장이 열린 뒤 몇 분은 네이버 지수가 아직
// 어제 마감이라 '개장 전 · 08:02' 옆에 어제 등락(코스피 -1.27%)이, 그 뒤 8시 55분 예상 지수 전까지는 '+0.00%'가 보였다(12/10 — 옆 설명은 '모두 어제 종가(0%)')
const BENCH = { KR: [['^KS11', '코스피'], ['^KQ11', '코스닥']], US: [['^GSPC', 'S&P 500'], ['^IXIC', '나스닥']] };
const preGroupOf = (list) => (list || []).some(preOf) && !(list || []).some((q) => q && q.ok && q.marketStatus === 'OPEN');
function benchOf(key, indices, list) {
  const pre = preGroupOf(list);
  return (BENCH[key] || []).map(([sym, name]) => (indices || []).find((i) => i && i.symbol === sym && Number.isFinite(i.changePct) && (!pre || expIdx(i))))
    .filter(Boolean).map((i) => ({ name: BENCH[key].find(([sym]) => sym === i.symbol)[1], pct: i.changePct, ...(expIdx(i) ? { exp: true } : {}) }));
}
// 오늘 가격이 최근 6개월 종가(오늘 봉은 빼고) 중 가장 높으면 'high', 가장 낮으면 'low' — 차트와 같은 과거 시세 기준
function sixMonthMark(q, h) {
  const closes = h && Array.isArray(h.closes) ? h.closes : null;
  if (!q || !q.ok || !(q.price > 0) || !closes) return null;
  const at = +new Date(q.asOf), dates = Array.isArray(h.dates) ? h.dates : [];
  const m = marketOf(q);
  const lastIsToday = dates.length === closes.length && dates.length > 0 && Number.isFinite(at) && Number.isFinite(dates[dates.length - 1])
    && marketYmd(dates[dates.length - 1], m) === marketYmd(at, m);
  const prior = (lastIsToday ? closes.slice(0, -1) : closes).filter((v) => v > 0);
  if (prior.length < 60) return null; // 석 달치도 없으면(새로 상장 등) 판단 안 함
  if (q.price > Math.max(...prior)) return 'high';
  if (q.price < Math.min(...prior)) return 'low';
  return null;
}
// 6개월 종가에 지금 가격을 끝값으로(43차) — 야후 일봉은 30분마다·20분쯤 늦게 받아, 장중엔 카드 가격과 기간 수익률·예측·차트 끝이 어긋났다
// (오전엔 그날 봉이 아직 없어 오늘 등락이 빠지기도). 그날 봉이 있으면 지금 가격으로 바꾸고, 없으면 덧붙인다. 개장 전·첫 체결 전·날짜를 모르면 그대로
function liveSeries(q, h) {
  const closes = h && Array.isArray(h.closes) ? h.closes : null;
  if (!closes || !closes.length) return null;
  const dates = Array.isArray(h.dates) && h.dates.length === closes.length ? h.dates : null;
  const at = +new Date(q && q.asOf);
  if (!q || !q.ok || !(q.price > 0) || !dates || !Number.isFinite(at) || q.marketStatus === 'PREOPEN' || pendingOf(q)) return { closes, dates };
  const m = marketOf(q), day = marketYmd(at, m), lastDay = marketYmd(dates[dates.length - 1], m);
  if (lastDay > day) return { closes, dates };
  const cut = lastDay === day ? closes.length - 1 : closes.length;
  return { closes: [...closes.slice(0, cut), q.price], dates: [...dates.slice(0, cut), at] };
}
// 지난 급등락 — 봇 기록(moves.json)에서 오늘(그 종목 시세의 날짜) 것은 빼고 최근 n건. 오늘 이유는 위 AI 분석·'왜 움직였나'에 있다
function pastMoves(q, list, n = 4) {
  const at = +new Date(q && q.asOf);
  const today = Number.isFinite(at) ? marketYmd(at, marketOf(q)) : '';
  return (Array.isArray(list) ? list : []).filter((x) => x && /^\d{8}$/.test(x.d) && Number.isFinite(x.p) && x.d !== today)
    .sort((a, b) => (a.d < b.d ? 1 : a.d > b.d ? -1 : 0)).slice(0, n);
}
// 시세만 알려 주는 자동 기사('OO 주가, 10월 22일 장중 …원 …% 하락'·'OO 주가 상승 중')는 '왜 움직였나'의 이유로 쓰지 않는다
// — 뉴스 목록에는 그대로 둔다. scripts/sources.mjs의 PRICE_ONLY와 같게 유지(자체 테스트가 두 곳 결과를 비교)
const PRICE_ONLY = [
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
  /^(?!Why\b)(?:[A-Za-z][\w.&'’-]*\s){1,4}(?:(?:Stock|Shares)\s(?:\((?:[A-Z]+:\s?)?[A-Z]{1,5}(?:\.[A-Z]{1,2})?\)\s)?|Stock\sNews\s\([A-Z][a-z]{2,4}\.?\s\d{1,2},\s\d{4}\):\s[A-Z]{1,5}(?:\.[A-Z]{1,2})?\s)(?:(?:Rise|Fall|Gain|Drop|Climb|Slip|Jump|Sink|Slide|Dip|Rebound|Surge|Soar|Tumble|Plunge|Decline|Advance|Retreat)s?|Edges?\s(?:Up|Down|Higher|Lower))\s[\d.]+%\sto\s\$[\d,.]+(?:\s\([A-Z][a-z]{2,4}\.?\s\d{1,2}\)|\son\s[A-Z][a-z]{2,4}\.?\s\d{1,2})?$/, // 'Tesla Stock (TSLA) Falls 0.2% to $384.68 (Nov 24)'(115차 — 가격까지에 날짜만 붙은 자동 기사, 봇과 같음)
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
// '3.25퍼센트'는 '3.25%'로 보고 판단한다(140차, 봇과 같음) · 소수점 숫자 뒤 '프로'도 '%'('…2,211,000원 4.49프로 상승' — 165차, 봇과 같음)
const coreTitle = (t) => String(t ?? '').trim().replace(/\s:\s\S{1,10}$/, '').replace(/(\d)\s?퍼센트포인트/g, '$1%p').replace(/(\d)\s?퍼센트/g, '$1%').replace(/(\d\.\d+)\s?프로(?=$|[\s…·,])/g, '$1%');
// 종목 이름(앞 한 낱말 — 영문 이름은 두 낱말까지)을 빼면 시세 말만 남는 제목도 시세 안내(102차 — 잡포스트 자동 기사 꼴이 계속 바뀐다:
// '효성중공업, 171만원 찍고 6.51% 하락 마감'·'SK텔레콤 12.72% 급락…7만원선에서 공방'·'LS ELECTRIC 장중 공방…거래량 376,057주'). 숫자가 하나는 있어야 하고
// 시세 말 밖의 낱말(원인·업종·사업 — '수주'·'관세'·'보통주보다')이 하나라도 있거나 앞 낱말이 '…에'(기대감에)·한글 두 낱말이면 아님 — 10/20~11/20 제목 9,572건 중 13건(모두 자동 시세 기사) ·
// 이 규칙에 완전히 들어가는 49차 틀('…거래대금 1946억원…16만1400원으로 4.55% 하락'·'…12.69% 급락…31만3000원'·99차 '…12.99% 급락…장중 저가 76만8000원')과 '거래량 1342만주…2만7050원서 3.39% 약세' 틀은 뺐다
const PW_NUM = /^[+-]?\d[\d,.]*(?:[조억][\d,.]*)?(?:만|억|조)?[\d,.]*천?(?:원|%p?|만?주|거래일(?:째|간)?|일(?:째|간))?(?:선|대|권)?(?:에서|서|으로|로|에|까지|도)?[↑↓]?$/; // '1천'·'32만2천'(132차) · '7거래일째'(140차) · '5거래일간'·'6거래일'·'3일간'(160차)
const PW_WORD = /^(?:주가[가는은]?|장중|종가|시가|고가|저가|고가권|저가권|고저|차|대비|거래량|거래대금|변동폭|공방|찍고|딛고|숨|고르기|흐름|상승|하락|급등|급락|강세|약세|보합|강보합|약보합|반등|올라|내려|오른|내린|상승한|하락한|급등한|급락한|마감|상승세|하락세|급등세|급락세|오름세|내림세|보합세|보합권|약보합세|강보합세|기록|기록하며|유지|거래|등락|지속|보이며|돌파|붕괴|이탈|전일|소폭|나타내며|형성|껑충|육박|조정|아래|고가에|저가에|원대서|원대로|원대에|원선서|원선에서|오르며|내리며|넘어서|도약|누적|오전엔|오후엔|애프터마켓서|애프터마켓선|프리마켓서|프리마켓선|시가총액|시총|최근|초반으로|초반부터|초반에|장초반|장초반부터|중반|후반|발동까지|원|원선|원대|원에|원에서|원서|VI|발동|무너져|회복|후퇴|상한가|하한가|아래로|위로|오전|오후|고가와|저가와|웃돌아|밑돌아|터치|가격제한폭까지|장|마쳐|마쳤다|상승해|하락해|급등해|급락해|상승하며|하락하며|급등하며|급락하며|반등하며|회복하며|마감하며|반락|종료|중|한때|전|거래일|선|깨져|깨졌다|애프터마켓|프리마켓|시간외|정규장|넘어|차이|저점|고점|저점서|고점서|종가보다|출발|뒤|후|속|최고가|최저가|최고가와|최저가와|같아|이어가|초반|밑돌다|웃돌다|신고가|신저가|경신|주간|이틀째|사흘째|나흘째|닷새째|엿새째|상승률|하락률|등락률|낮아|높아|변동성|확대|전환|전일보다|전날보다|거래일보다|연속|안착)$/;
// 132차 — '상승해·마감하며·거래 종료·장중 한때·전 거래일·애프터마켓' 같은 시세 말과 '1천'·시각('11시'·'57분')도, 앞 '[종목 브리핑]'·'[급등주]' 꼬리표도 뗀다(봇과 같음)
// 131차 — 날짜('11월'·'30일'·'12월1일')도 시세 말과 함께면 시세 안내(봇과 같음)
// 160차 — '5거래일간·주간(한 주간)·닷새째·상승률·…종가보다 9.2% 낮아·변동성·확대·전환·연속·안착'과 시각 '2시23분'·'12월 1주차'도 시세 말
// ('SK텔레콤, 4일 7만200원 마감…5거래일간 7.67% 올라'·'SK텔레콤 주가 12월 1주차 70,600원대 마감 변동성 확대' — 봇과 같음)
const PW_DATE = /^(?:(?:\d{1,2}월)?\d{1,2}(?:월|일)|\d{1,2}시(?:\d{1,2}분)?|\d{1,2}분|\d주차)$/;
// 105차 — 앞 '[특징주]' 꼬리표와 '뚜렷한 공시 없이'(103차)는 떼고 보고, 기록·유지·거래·등락·돌파·붕괴·오름세·보합권·'원선' 같은 시세 말도 받는다(봇과 같음)
// 107차 — '[속보]' 꼬리표도 떼고 VI·발동·무너져·'…원선도'도 시세 말(봇과 같음)
// 115차 — '하락한·내린'처럼 꾸미는 꼴도 시세 말('삼성전기, 12% 하락한 75만 5,000원에 마감' — 봇과 같음)
// 119차 — 회복·후퇴·상한가·하한가·아래로·위로·오전·오후·고가와·저가와·웃돌아·밑돌아·터치·가격제한폭까지도 시세 말('[특징주] OCI홀딩스, 17만9700원 찍고 16만원대로 후퇴' — 봇과 같음)
// 164차 — '…전일보다·전날보다'·'43억8000만원'·매매 글의 '대금'도(봇과 같음)
// 165차 — '초반으로·장초반부터·발동까지·껑충·육박·누적·…원대서·최근' 같은 시세 말과 '...'도 받고, '[특징주]·[속보]' 꼬리표가 붙은 제목은 숫자가 없어도 시세 말뿐이면 시세 안내
// ('[특징주] 안랩, 18만 원대 초반으로 하락세 지속'·'[속보] 휴림로봇 주가 장초반부터 급등세…VI 발동까지' — 봇과 같음)
const PW_TAG_RE = /^\[(?:(?:ET|美|미국\s?)?특징주|속보|종목\s?브리핑|급등주|급락주)\]\s*/;
const priceWordsOnly = (t, flow = false) => {
  const c = coreTitle(t), tag = PW_TAG_RE.test(c), w = c.replace(PW_TAG_RE, '').replace(/\.{2,}/g, ' ').replace(/(?:뚜렷한|특별한|별다른)\s*(?:공시|재료|이유|호재|악재|소식)\s*없이/g, ' ').replace(/(^|\s)한\s(?=주간)/g, '$1').replace(flow ? /[…·/]|,(?!\d)/g : /[…·]|,(?!\d)/g, ' ').split(/\s+/).filter(Boolean);
  return [1, 2].some((n) => w.length >= n + 2 && !/[가-힣]에도?$/.test(w[0]) && (n === 1 || w.slice(0, 2).every((x) => /^[A-Za-z][A-Za-z0-9&.-]*$/.test(x)))
    && (tag || w.slice(n).some((x) => /\d/.test(x) && !PW_DATE.test(x))) && w.slice(n).every((x) => PW_NUM.test(x) || PW_WORD.test(x) || PW_DATE.test(x) || (flow && (FLOW_MUST.test(x) || FLOW_WORD.test(x))))
    && (!flow || w.slice(n).some((x) => FLOW_MUST.test(x))));
};
// 외국인·기관·개인 매매만 전하는 자동 기사('레인보우로보틱스, 외국인 순매수 439억원 코스닥 3위'·'심텍 외국인·기관 순매수 230억원 웃돌아…4거래일 상승')는 약한 제목(160차, 봇과 같음)
const FLOW_MUST = /^(?:외국인|외인|기관|개인)[은이도]?$|^순?매(?:수|도)세?$/;
const FLOW_WORD = /^(?:우위|상위|코스피|코스닥|대금|\d{1,2}위)$/;
const flowWordsOnly = (t) => priceWordsOnly(t, true);
const priceOnly = (title) => { const t = coreTitle(title); return PRICE_ONLY.some((re) => re.test(t)) || priceWordsOnly(t); };
// 이유로 쓸 뉴스 고르기 — scripts/sources.mjs의 pickReasonNews와 같게 유지(자체 테스트가 비교).
// 시세 안내·상품 상장 공지('…ELW 224종 상장')·방향이 반대인 기사('15% 급등' 기사인데 오늘은 하락 — 이유일 수 없음)는 빼고
// ① 그날 나온 같은 방향의 [특징주] → ② 같은 방향 기사(미국은 티커 뒤에 움직임 + 원인이 오는 제목 먼저) → ③ 방향을 알 수 없는 기사 → ④ 여러 종목 나열·'[오늘의 …]' 모음·리포트 요약·주가 전망 글·칼럼 꼭지 순.
// 같은 등급 안에서는 최신순. 방향은 제목의 오름·내림 말, 없으면 호재·악재 태그(내린 날의 '수주 1조 돌파' 같은 호재 기사는 이유 아님).
const LISTING_RE = /(ELW|ETN|ETF|리츠|스팩)[^…]{0,30}상장|신규\s*상장/;
// 공시 모음 기사('[개장 전 주요 공시]롯데렌탈·코오롱티슈진·배럴·LIG D&A 등')는 이유 아님 · 날짜로 시작하는 기사는 그 날짜가 거래일일 때만(163차, scripts/sources.mjs와 같음)
const DISC_ROUNDUP_RE = /^\[[^\]]*공시[^\]]*\](?=(?:[^·ㆍ・,]*[·ㆍ・,]){2}).*\s(?:등|외)(?:\s?\.{2,3}\s?\d+건)?\s*$/;
const otherDayLead = (t, day) => { const m = /^(\d{1,2})일,/.exec(String(t ?? '')); return !!m && +m[1] !== +String(day).slice(6, 8); };
// 기부·봉사 같은 사회공헌 기사('…김장 김치 2500박스 이웃에 전달') — 주가 움직임의 원인이 아니라 이유에서 뺀다(31차, 봇·화면 같게)
// 채용(공채)·사내 행사 기사도 같은 규칙(39차 — '안랩, 하반기 공채…', 'HD현대중공업, 난타 공연 관람…근로자 화합 목적', 'K리그-HD현대일렉트릭, 축구 교실')
// 미국 13F 보유 변동 공시('… $AMZN Shares Sold by … LLC')도 이유 아님(48차 — 봇은 받을 때도 뺀다)
// 인버스 상품 기사('SOL SK하이닉스 인버스2X 지난주 수익률 1위')·관람 행사('근로자 난타 관람')·수상 홍보('… 대표 글로벌품질경영인대상 수상')도 이유 아님(52차)
// 스포츠 기사(103차 — scripts/sources.mjs SPORTS_RE와 같은 글 · 봇은 받을 때도 뺀다)
const SPORTS_RE = /(?<!지)배구|V-?리그|KOVO|K리그|범실|블로킹|서브\s?리시브|승점|\d연승|\d연패|홈\s?개막전|홈경기|원정경기|\[(?:IS\s[^\]]*|게임노트)\]|\d\s?(?:대|-|:)\s?\d\s*(?:완승|완패|완파|승리|패배|격파|일축|역전)|라이온즈|트윈스|이글스|베어스|타이거즈|자이언츠|랜더스|히어로즈|다이노스|스코어\s?예측|승리\s?확률|경기\s?(?:결과|일정)|선발\s?라인업|슈퍼리그|프리미어\s?리그|분데스리가|라리가|세리에\s?A|챔피언스\s?리그|직관\s?(?:경기|맞대결|빅매치)|원더독스|신인감독/;
// 스포츠 기사(SPORTS_RE)·'우승'·[사진]·[포토] 사진 기사도 이유 아님(103차 — '삼성 우승 기념? …주가 급락에 개미들 풍자'·'[사진]현대건설 조던, '대각선 공격'')
// 고객 행사·경품·포인트·할인과 ESG 평가 기사도 이유 아님(159차, 봇과 같음 — 12/7 SK텔레콤 +4.70%의 AI 진단 '여행 일정 등록 고객 대상 포인트 제공 이벤트로 상승'·HD건설기계 +2.80%
// 'CDP 기후변화 대응 평가 2년 연속 최고 등급'). '특가법'·'세제 혜택'·'코스피 300포인트'·'투자 포인트'·'빅이벤트'는 그대로
// ESG 평가 꼴 더함 — 'ESG 우수기업·ESG 종합 A·한국ESG기준원'·'녹색경영 대상'·'지속가능경영 소통대상'·맨 앞 '[ESG]' 꼭지(167차, 봇과 같음 — 12/8 대덕전자 '[종목 브리핑] 대덕전자, ESG 우수기업 100 첫 진입')
const PROMO_RE = /경품|사은(?:품|\s?행사)|프로모션(?!\s?비용)|특가(?!법)|(?:N|네이버)\s?페이\s?(?:최대\s?)?(?:[\d,.]+만?\s?)?포인트|포인트\s?(?:증정|지급|적립|제공|경품|쏟아|준다|드린다)|(?:고객|가입자|회원|여행객|이용자|구매|체험|감사|연말|연시|로밍|할인|기념|사은|출석|추첨|이색|오픈|친구\s?초대)\s?이벤트|(?:고객|가입자|회원|이용자|로밍|여행객)\s?혜택|혜택\s?(?:쏟아|풍성)|할인\s?(?:쿠폰|행사|이벤트|혜택|프로모션)|마케팅\s?(?:실시|진행)|\bCDP\b|ESG\s?(?:평가|등급|최?우수|종합|성과\s?인정|기준원)|(?:녹색|지속가능)\s?경영\s?(?:소통\s?)?(?:우수|대상)|^\[ESG[^\]]{0,4}\]/;
// '수상'은 시상만 — '무인수상함·무인수상정'(배)·'수상태양광'은 빼지 않는다(159차, 봇과 같음)
// 표창·훈장·'수출의 탑'·상생경영(상생기업) 홍보도 시상·사회공헌과 같다(167차, 봇과 같음 — 12/4 효성중공업 '효성티앤씨, 10억달러 수출의 탑…효성중공업 김정현 전무 석탑산업훈장')
// '기부'는 기부만 — '삼성전기부터'·'4분기부터'·'경기부양'·'경기부진'·'전기부품'·'기부채납'은 아니다(200차, scripts/sources.mjs와 같음)
const CSR_RE = new RegExp(/인버스|관람|수상(?![한함정]|\s?태양광)|김장|동반성장|추모|우수상|프로젝트상|경진|표창|훈장|수출의\s?탑|상생\s?(?:경영|기업)|기부(?![터양진품]|채납)|후원|봉사|성금|장학금|헌혈|연탄|사회공헌|이웃\s*사랑|나눔\s*(?:행사|활동|캠페인)|공채|(?:신입|경력|하반기|상반기)\s?(?:사원\s?)?채용|채용\s?(?:공고|설명회|박람회)|인턴\s?(?:모집|채용)|화합\s?(?:행사|목적)|축구\s?교실|공연\s?관람|직업\s?훈련|산학\s?협력|인재\s?양성|브랜드\s?평판|^(?=.*\$[A-Z]{1,5}\b).*\b(?:Stock|Shares?|Stake|Position|Holdings?)\b/.source + String.raw`|우승|\[(?:사진|포토)\]|` + SPORTS_RE.source + '|' + PROMO_RE.source);
// 홍보성 소식(출시·공동 개발·업무협약·MOU·맞손·제휴·개발 착수·인증 획득·특허·론칭·기술 이전)은 방향 말이 없으면 내린 날의 이유가 아니다(145차, 봇과 같음 —
// 11/30 LG생활건강 -5.94%에 '…콜라겐 출시', 12/4 로보티즈 -4.64%에 '…휴머노이드 학습 데이터 공동 구축') · 무산·지연·논란 말이 붙으면 그대로 · 오른 날은 그대로
// 연구 성과 홍보('…규명'·'기전 확인'·'가능성 제시·열었다'·'연구 성과'·'세계 최초'·'시각화'·'국제학술지 게재'·맨 앞 '회사·OO대,'·'OO대와 연구')도 같다(168차, 봇과 같음 —
// 12/8 LG생활건강 -2.01%에 'LG생활건강, 유산균 엑소좀의 피부 세포 회복 기전 확인…역노화 가능성 제시') · '진상·원인 규명'·'반등 가능성'·'최대·확대·현대…'는 그대로
const PR_RE = /출시|공동\s?(?:구축|개발|연구|마케팅|진출|사업)|업무\s?협약|협약\s?(?:체결|맺)|MOU|양해각서|맞손|손잡|손\s잡|파트너십|제휴|개발\s?(?:착수|완료|성공)|인증\s?(?:획득|취득)|특허\s?(?:취득|등록|획득)|론칭|런칭|기술\s?이전|(?<!(?:진상|원인|사인|책임)\s?)규명|기전\s?(?:을\s?)?(?:확인|밝혀)|가능성\s?(?:을\s?)?(?:제시|열었|확인)|연구\s?성과|세계\s?최초|시각화|국제\s?학술지|학술지\s?(?:에\s?)?게재|^[^\s,]+[·ㆍ][가-힣]{1,6}(?<![최확기반시세부군연상현병])대(?:학교)?(?:\s?(?:연구팀|교수팀|산학협력단))?,|[가-힣]{2,6}(?<![최확기반시세부군연상현병])대(?:학교)?(?:와|과)\s?(?:공동\s?)?연구/;
const PR_STOP_RE = /중단|종료|해지|해제|지연|연기|철회|무산|결렬|불발|취소|실패|좌초|백지화|논란|소송|의혹|우려|리스크|경고|부진|적자|손실/;
const prNews = (t) => PR_RE.test(t) && !PR_STOP_RE.test(t);
// 노사 갈등·노동 인권 기사도 이유 아님(171차, 봇과 같음 — 12/8 HD현대중공업 +2.98%의 이유가 'HD현대중공업 이주노동자 ‘표적해고’ 의혹…노동권 분쟁 확산'이었다) ·
// 파업·생산 차질이나 투자·수주·실적·리포트·자사주가 함께면 그대로
const LABOR_RE = /이주\s?노동자|외국인\s?노동자|하청\s?(?:노조|노동자|지회)|농성|단식\s?투쟁|표적\s?해고|부당\s?해고|해고\s?(?:논란|중단|철회|통보)|노동권|인권\s?단체|노조\s?(?:반발|대의원|지회장)|임단협|임금\s?협상|단체\s?교섭|원청\s?교섭|기본급|노사\s?(?:갈등|대치|협상|협의|교섭)|^(?=.*(?:노사|노조|임단협)).*(?:잠정\s?합의|찬반\s?투표)/;
const LABOR_KEEP_RE = /파업|쟁의|생산\s?(?:차질|중단)|가동\s?(?:중단|멈)|조업\s?중단|작업\s?중지|라인\s?(?:중단|멈)|특근\s?거부|투자|수주|실적|준공|목표\s?주?가|리포트|인수|합병|자사주|자기주식/;
const laborNews = (t) => LABOR_RE.test(t) && !LABOR_KEEP_RE.test(t);
// 거래소 시장경보 안내(173차, 봇과 같음 — 12/8 안랩 +3.22%의 이유가 '안랩, 투자경고종목 주가 추가 상승시 매매거래정지 예고'였다) — 오르내림 말이 없으면 오른 날 이유 아님 ·
// 내린 날엔 매매가 막히는 투자경고·투자위험 종목 지정과 단기과열 지정만 그대로(투자주의·소수계좌·지정 예고·매매거래정지 예고는 아님) · 지정 해제는 아님
const MKT_ALERT_RE = /투자\s?(?:주의|경고|위험)\s?(?:종목|지정|공시)|소수\s?계좌|단기\s?과열\s?(?:종목|지정)|거래\s?정지\s?예고/;
const ALERT_LIFT_RE = /해제/;
const ALERT_HARD_RE = /투자\s?(?:경고|위험)|단기\s?과열/;
const mktAlert = (t) => MKT_ALERT_RE.test(t) && !ALERT_LIFT_RE.test(t);
const alertDownOk = (t) => ALERT_HARD_RE.test(t) && !/예고/.test(t); // 내린 날 그대로 두는 안내
// 공매도 과열종목 지정·공매도 금지는 주가가 내린 뒤 나오는 안내라 내린 날 이유 아님(173차, 봇과 같음) · '…해제·종료·재개'는 아님
const SHORT_ALERT_RE = /공매도\s?(?:과열|금지)/;
const shortAlert = (t) => SHORT_ALERT_RE.test(t) && !/해제|종료|재개/.test(t);
// '반등 열쇠·조건·가능성·기대·여부·시도·신호·불씨…'의 반등은 전망 말이라 오름 말로 세지 않는다(135차, 봇과 같음) · '반등 전망·여지·여력·시나리오'도(173차)
// '반등 전환점·확률·탄력·분수령·시험대·요원·예고·실마리·트리거·기로·지속성…'·'반등론'·'반등 온다·…할 것·…한다는데·언제·가를·막는·승부수'·'…까' 물음도(177차, 봇과 같음
// — '반등까지'·'반등 주도'·'반등 시동'은 그대로)
const UP_RE = /상승|(?<!(?:원화|달러|엔화|유로)\s?)강세|급등|반등(?!['’"”]?\s?(?:의\s)?(?:열쇠|조건|해법|관건|과제|가능성|기대|모색|시도|신호|여부|변수|카드|발판|계기|돌파구|전략|시점|불씨|채비|위해|하려면|위한|할까|하나|올까|될까|나설까|전망|여지|여력|시나리오|전환점|확률|탄력|모멘텀|분수령|시험대|요원|예고|선결\s?조건|실마리|트리거|기로|서막|지속성|공식|론|온다|할\s?것|한다는|언제|가를|막는|승부수|[가-힣]{0,3}까(?![가-힣])))|↑|오름|올라|올랐|오른(?!쪽|손|팔)|치솟|솟구|폭등|껑충|뛰었|훨훨|불기둥|랠리|들썩|상한가|신고가/;
// '…2.80% 조정'·'조정세'·'조정 국면'도 내림 말('목표가 상향 조정'처럼 방향이 붙은 조정은 아님) · '밀렸다'도(170차 — '안 밀렸다'는 아님, scripts/sources.mjs와 같음)
const DOWN_RE = /하락|(?<!(?:원화|달러|엔화|유로)\s?)약세|급락|↓|내림|내려|내린|내렸|떨어|폭락|하한가|신저가|주춤|추락|증발|반토막|휘청|무너|붕괴|곤두박질|주저앉|미끄러|뒷걸음|고꾸라|털썩|빠졌|밀려(?!들)|밀린|(?<!안\s?)밀렸|[\d.]+%\s*조정|조정\s*(?:국면|장세|세|받)/;
// 'ㆍ'·'・'도 가운뎃점으로 세고, 꼭지 뒤에 이름만 늘어놓은 모음('[유통가 오늘] 코웨이ㆍ이랜드이츠ㆍLG생활건강')도 나열(127차 — 11/30 LG생활건강 -5.94%의 이유가 이 제목이었다)
const roundupTitle = (t) => ((t.match(/[,，]/g) || []).length >= 3 && /등\s*$/.test(t)) || /^\[오늘의\s?[^\]]*\]/.test(t) || (t.replace(/[·ㆍ・]{2,}/g, '…').match(/[·ㆍ・]/g) || []).length >= 3 || /^\[[^\]]+\]\s*[^\s·ㆍ・,]+(?:\s?[·ㆍ・,]\s?[^\s·ㆍ・,]+){2,}\s*$/.test(t); // 'A·B·C·D 강세'도 나열(41차)
// 155차 — 방향을 뒤집는 말(봇과 같음): '상승폭(분) 반납'·'상승세(랠리·연승) … 제동·꺾여·멈춰·주춤·마침표'·'반등 실패'는 내림, '하락폭(분)·낙폭 만회·회복'·'하락세(연패) … 멈춰·진정·탈출'은
// 오름 — 그 말 속 '상승·하락'은 세지 않는다(12/7 '[마켓 프리뷰] 코스피 상승세 7거래일 만에 제동…AI 우려 재부각'이 오름 말로 읽혀 내린 날 '분석 뒤 새 기사'에서 반대 방향으로 빠짐)
const FLIP_DOWN_RE = /(?:상승|급등|오름)(?:분|폭)\s?(?:을\s?|도\s?)?(?:모두\s?|다\s?)?반납|(?:상승세|오름세|상승\s?랠리|랠리|상승\s?행진|연승)\s?(?:[가에를는]\s?)?(?:[^\s…·,]+\s){0,2}['‘’"“”]?(?:제동|멈춰|멈췄|멈춤|멈춘|꺾여|꺾였|꺾인|꺾이|주춤|마침표|끝나|끝났|끊겨|끊겼|끊긴)|반등\s?(?:에\s?)?(?:실패|무산)/g;
const FLIP_UP_RE = /(?:하락|급락|낙)(?:분|폭)\s?(?:을\s?|도\s?)?(?:모두\s?|다\s?)?(?:만회|회복)|(?:하락세|내림세|하락\s?행진|연패)\s?(?:[가에를는]\s?)?(?:[^\s…·,]+\s){0,2}['‘’"“”]?(?:제동|멈춰|멈췄|멈춤|멈춘|꺾여|꺾였|꺾인|꺾이|마침표|끝나|끝났|끊겨|끊겼|끊긴|진정|탈출)/g;
// 조건 말 — '상승 시·하락할 경우·급등하면·떨어지면·올라야 본전·상승 제한적'의 오르내림은 가정이라 세지 않는다(173차, 봇과 같음 — 제목 전체에서 찾아 같은 길이의
// 빈칸으로 지운 뒤 이름 뒤 10자를 봄)
const COND_MOVE_RE = /(?:상승|하락|급등|급락|반등|폭등|폭락)\s?(?:시(?:에는|엔|에)?(?![가-힣])|할\s?(?:경우|시(?![가-힣]))|하면(?![가-힣])|한다면(?![가-힣]))|(?:떨어지|올라가|내려가)면(?![가-힣])|(?:떨어질|올라갈|내려갈)\s?경우|(?:올라가|내려가|올라|내려|떨어져|밀려|(?:상승|하락|반등|급등|급락|폭등|폭락)해)야|(?:상승|하락)\s?(?:이\s?|은\s?|도\s?)?제한/g;
const dirRaw = (s) => { const r = s.replace(FLIP_DOWN_RE, ' ').replace(FLIP_UP_RE, ' '); return (s.search(FLIP_UP_RE) >= 0 || UP_RE.test(r) ? 1 : 0) - (s.search(FLIP_DOWN_RE) >= 0 || DOWN_RE.test(r) ? 1 : 0); }; // 1 오름 말만 · -1 내림 말만 · 0 둘 다·없음(뒤집는 말 먼저 — 155차)
// 시장 국면 말(178차, 봇과 같음) — '하락장·급락장·폭락장·약세장·상승장·강세장·급등장·폭등장'과 '…장세'는 그 종목이 오르내렸다는 말이 아니라 시장 형편이라
// 조건 말과 함께 빈칸으로('급락장 뚫고 … 에이피알 나홀로 웃었다'가 내림, '[특징주]하락장 속 로봇주 강세…휴림로봇 27%…'가 방향 모름이었다) · 띄어 쓴 '…급락 장 마감'·
// '하락장 마감'·'약세장 진입·돌입'·'하락장기화'는 그대로
const MKT_PHASE_RE = /(?:하락|상승|약세|강세|급락|급등|폭락|폭등)(?:장(?!\s?(?:마감|진입|돌입)|기화)|\s?장세)/g;
const condOff = (t) => String(t).replace(COND_MOVE_RE, (m) => ' '.repeat(m.length)).replace(MKT_PHASE_RE, (m) => ' '.repeat(m.length)); // 조건 말(173차)·시장 국면 말(178차)을 같은 길이의 빈칸으로(자리 그대로)
const titleDir = (t) => dirRaw(condOff(t));
// 전망 반등 말(아래 outlookNews와 이름 뒤 10자 창 segAfter가 씀 — 135·172·173·177차, 봇과 같음)
const OUTLOOK_RE = /반등['’"”]?\s?(?:의\s)?(?:열쇠|조건|해법|관건|과제|가능성|기대|모색|시도|신호|여부|변수|카드|발판|계기|돌파구|전략|시점|불씨|채비|위해|하려면|위한|할까|하나|올까|될까|나설까|전망|여지|여력|시나리오|전환점|확률|탄력|모멘텀|분수령|시험대|요원|예고|선결\s?조건|실마리|트리거|기로|서막|지속성|공식|론|온다|할\s?것|한다는|언제|가를|막는|승부수|[가-힣]{0,3}까(?![가-힣]))/;
const OUTLOOK_G = new RegExp(OUTLOOK_RE.source, 'g'); // 이름 뒤 10자 창 끝까지 보는 전망 반등 말(segAfter — 177차)
// 이름 뒤 10자 — 그 안에서 시작한 뒤집는 말은 끝까지 본다(155차, 봇과 같음) · 전망 반등 말('반등 시나리오·온다')도(177차, 봇과 같음)
const segAfter = (t, at) => { const w = t.slice(at, at + 40); let end = 10; for (const re of [FLIP_DOWN_RE, FLIP_UP_RE, OUTLOOK_G]) for (const m of w.matchAll(re)) if (m.index < 10) end = Math.max(end, m.index + m[0].length); return w.slice(0, end); };
// 양보 마디(176차, 봇과 같음 — 태그가 지우는 175차 양보 꼴 중 '…에도(불구하고)'의 자리('…했지만'은 방향에선 그대로) · 아래 TARGET_RE부터 nameAt까지는 scripts/sources.mjs와 글자까지 같음)
const TARGET_RE = /목표\s?(?:주)?가[^,…"”']{0,15}?(하향|↓|낮춰|낮춘|낮췄|내려|내린|내렸|상향|↑|높여|높인|높였|올려|올린|올렸)/;
const PAST_SS = Array.from({ length: 399 }, (_, i) => String.fromCharCode(0xac00 + i * 28 + 20)).join('');
const CONCEDE_RE = new RegExp(`(^|[…,|?!\\]]|\\.{2,}|[·ㆍ‧∙•]{2,})(?:(?!\\.{2}|[·ㆍ‧∙•]{2})[^…,|?!\\]]){1,30}?(?:에도(?:\\s?불구하고)?|[${PAST_SS}]지만)(?=[\\s,.…'"‘’“”!?·]|$)`, 'g');
const CONCEDE_TIME_RE = /(?:올해|내년|이번|지난해|작년|금년|내후년|상반기|하반기|분기|연말|연초|주말|오늘|내일|지금|현재|장중|오후|오전|당분간|향후|이날|이후|최근|그동안|이달|다음\s?(?:주|달)|당일|연중|연내|\d\s?(?:월|일|년))에도(?:\s?불구하고)?$/;
const concedeOff = (m, a, at, s) => (CONCEDE_TIME_RE.test(m) || (TARGET_RE.test(m) && !titleDir(s.slice(at + m.length).split(/[…,|?!]|\.{2}|[·ㆍ‧∙•]{2}/)[0]))
  || (/지만$/.test(m) && /[은는]\s/.test(m) && /^[\s'"‘’“”]*[^\s…,|?!]{1,10}[은는]\s/.test(s.slice(at + m.length))) ? m : a + ' ');
const concedeSpans = (t) => { const out = []; String(t).replace(CONCEDE_RE, (m, a, at, s) => { if (!/지만$/.test(m) && concedeOff(m, a, at, s) !== m) out.push([at + a.length, at + m.length]); return m; }); return out; };
const concedeBlank = (t, at = -1) => concedeSpans(t).reduce((s, [a, b]) => (at >= a && at < b ? s : s.slice(0, a) + ' '.repeat(b - a) + s.slice(b)), String(t));
const nameAt = (t, names) => { for (const n of names || []) { const i = n ? String(t).indexOf(n) : -1; if (i >= 0) return i; } return -1; };
// 그 종목의 방향 — 한 제목에 여러 종목이면('[특징주] 삼성전자 '상승' SK하이닉스 1%대 '하락'') 종목 이름 바로 뒤 10자 안의
// 오름·내림 말로, 없으면 제목 전체로 판단 · 그 이름이 들지 않은 '…에도' 양보 마디를 빈칸으로 한 제목에서 먼저 보고, 방향이 없으면 이름 뒤에 온 양보 마디가 있을 때만 예전대로(176차, 봇과 같음)
function nameDir(t, names) {
  const u = condOff(t); // 조건 말을 지운 제목(173차, 봇과 같음)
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
// '…나'로 끝나는 물음('…LS ELECTRIC '잭팟' 터지나'·'…주가 재평가 본격화하나'·'…누구 말 믿어야 하나')도 같은 등급(99차 — 11/20 LS ELECTRIC -9.35%의 이유가 '…'잭팟' 터지나'였다).
// 가운데서 묻고 사실을 잇는 제목('…부활하나...3분기 흑자전환')은 그대로, 증권사 출처 표기 '…-하나'(하나증권)와 '…늘어나'처럼 '-어나·-아나'로 끝나는 말은 물음이 아님
// '[종목분석] …' 칼럼도 같은 등급(103차 — 11/23 YG PLUS -4.43%의 이유가 '[종목분석] YG PLUS : 문은 열리기 시작했고, 지나갈 이름은 비어 있다')
// '…저평가론 고개' 같은 의견 글도(107차 — 11/25 효성중공업 -8.68%의 이유가 11/24 '목표가 낮춰도 주가는 한참 아래…효성중공업·HD현대일렉 저평가론 고개')
// 물음표가 든 꼭지의 해설·인물 연재('[💸이 기업은 어떻게 돈을 버는가?] …'·'[Who Is ?] …')와 영어 낚시 제목('Did Plug Power's Fall Catch You Out? What Investors Missed'·
// '… The Answer Might Surprise You'·'… Here's My Honest Take.'·'SA Asks: …'·GuruFocus '… -- Now Undervalued? GF Score: 100/100')도 같은 등급(159차, 봇과 같음)
// 날짜로 시작하는 자동 수급 기사('07일, 기관 코스닥에서 …')·주간 수급 꼭지('[주간 코스닥 기관] …')도 같은 등급(163차, 봇과 같음)
// 물음표 뒤에 꼭지·출처 꼬리가 붙은 제목('…지금이 기회?[종목e슈]'·'Will Nvidia Come Unglued? (NVDA)')도 같은 등급(164차, 봇과 같음)
// 투자 손익담 꼭지 '[내가샀다]'도 칼럼 꼭지라 같은 등급(166차, 봇과 같음)
// '떨어질 수도·하락할 수 있다·추락 가능'처럼 그럴 수 있다는 말뿐인 전망 글도 같은 등급(173차, 봇과 같음)
const SPEC_RE = /지지선|저항선|과매도|과매수|\bRSI\b|기술적\s*분석|횡보|무슨\s?일|주가\s?전망|봤더니|[‘'"]이것[’'"]|[가-힣]까\s*(?:[?？]|$|…|\.\.\.|[·ㆍ・]{2,}|\s:\s)|[?？]\s*(?:[\[(（][^\])）]{1,30}[\])）]\s*)?$|^\[[^\]]*[①-⑳][^\]]*\]|\[[^\]]*(?:이\s?종목|[eE]종목|추천|전망|리포트|고수|탐구|풍향계|돋보기|줌인|종목\s?분석|종목\s?진단|칼럼)[^\]]*\]|\b[Ss]tock\s+[Ff]orecasts?\b|\b[Pp]rice\s+[Pp]redictions?\b|\b[Pp]rice\s+[Ff]orecasts?\b|\b[Tt]rending\s+[Ss]tock\b|\[(?:장중)?수급포착\]|\[MK시그널\]|\[공매도[^\]]*\]|^\[(?:거래소|유가증권|코스피|코스닥)\s?(?:외국인|기관|개인)[^\]]*\]|\d{1,2}월\s*(?:\d\s*주차|첫째\s?주|둘째\s?주|셋째\s?주|넷째\s?주|다섯째\s?주)|최근\s*\d+\s*거래일|\d+\s*거래일\s*연속|[‘'"]이\s?(?:주식|종목)[’'"]|대응\s?전략|^[\d.]+%\s*(?:상승|하락)한\s[^,]+,\s|(?:점검|짚은|짚어본|살펴본)한?\s[^,]+,\s*[\d.]+%\s*(?:상승|하락)$|\s[\d.]+%\s*(?:상승|하락)…\s*[^…]+(?:변수|관건|주목)$|에\s*시선(?:…|$)|\(Rating\s(?:Upgrade|Downgrade)\)|^[^:]{2,50}:\s.+\((?:NASDAQ|NYSE|NYSEARCA|NYSEAMERICAN):[A-Z.]+\)$|^[^:]{2,40}:\s*(?:Strong\s)?(?:Buy|Sell|Hold)\b|\bLooks?\s(?:Fully|Fairly|Over|Under)\s?(?:Priced|Valued)\b|\b(?:May\sBe|Looks)\s(?:Undervalued|Overvalued)\b|^Prediction:|\s-\s*Here'?s\sWhy$|저평가론|고평가론|\[산업\s?오늘\]|(?<![-–]\s?)(?![어아])[가-힣]나\s*$|(?:노려라|눈여겨\s?(?:봐라|보라)|주목을)\s*$|\[[^\]]*(?:지수선물|주식선물)[^\]]*\]|(?:이유|까닭|배경|비결|원인)(?:는|은)?\s*['"’”]?\s*$|\[[^\]]*[?？][^\]]*\]|What\s+Investors\s+Missed|Answer\s+(?:Might|May|Could|Will)\s+Surprise|My\s+Honest\s+(?:Take|Answer)|^SA\s+Asks:|\s--\s.*\bGF\s+(?:Score|Value)\b|^Got\s+\$[\d,.]+\s*[KkMm]?\?|^\d{1,2}일,\s?(?:외국인|외인|기관|개인)|\[주[간가]\s?(?:코스닥|코스피|거래소|유가증권)?\s?(?:외국인|외인|기관|개인|순매수|순매도)|\[내가\s?샀다\]|(?:떨어질|내려갈|올라갈|(?:상승|하락|반등|급등|급락|폭등|폭락|추락)할)\s?수\s?(?:도|있)|(?:상승|하락|급등|급락|폭등|폭락|추락)\s?가능|^(?:Could|Can|Will|Would|Should|Is|Are|Does|Do|Did|Has|Have|Was|Were|Might|May)\s[^?？]{3,160}[?？]\s*\S/;
// 영어 물음으로 시작해 뒤에 말을 잇는 제목('Could Plug Power (PLUG) Make Investors Richer? Here's How …'·'Is … a Bargain After 3.2% Drop? GF Value Says Undervalued')도 같은 등급(204차, 봇과 같음)
// 물음표 없이 '…이유는·까닭은·배경은·비결은'으로 끝나는 제목도 같은 등급(136차, 봇과 같음)
// 개별 주식선물 시황 꼭지('[코스피 지수선물 옵션] …')도 같은 등급(132차, 봇과 같음) // 끝 '…노려라·…눈여겨 봐라·…주목을' 종목 추천 꼭지(127차 — 11/30 대덕전자 +9.74%의 이유가 11/29 '…삼성전기·대덕전자 눈여겨 봐라')
// 오르내림 말 없는 '반등 기대·가능성·열쇠…' 전망 글도 같은 등급 · 내린 날엔 이유 아님(172차, 봇과 같음 — 12/4 심텍 -9.64%의 이유가 '다시 주목받는 부품주…삼성전기·대덕전자·심텍 '반등 기대'')
const outlookNews = (t) => (OUTLOOK_RE.test(t) || String(t).search(COND_MOVE_RE) >= 0) && titleDir(t) === 0; // 오르내림 말이 조건 말뿐인 제목도(173차, 봇과 같음)
const weakTitle = (t) => { const c = coreTitle(t); return roundupTitle(c) || REPORT_RE.test(c) || SPEC_RE.test(c) || flowWordsOnly(c) || outlookNews(c); };
// '소식에도'·'불구'처럼 거스르는 말이 있으면 호재·악재 낱말로 방향을 짐작하지 않는다
const CONTRA_RE = /에도[\s,.…'"‘’“”]|에도$|불구|무색/;
// 기사가 가리키는 그 종목의 방향 — ① 이름 뒤·제목의 오름·내림 말 ② 없으면 호재·악재 태그 ③ 리포트 요약은 좋은 쪽
function newsDir(it, names) {
  const d = nameDir(it.title, names);
  if (d) return d;
  if (CONTRA_RE.test(concedeBlank(it.title, nameAt(it.title, names)))) return 0; // 그 이름이 들지 않은 양보 마디는 지운 뒤(176차, 봇과 같음)
  const tone = it.sentiment && it.sentiment.tone;
  return tone === 'pos' ? 1 : tone === 'neg' ? -1 : REPORT_RE.test(it.title) ? 1 : 0;
}
// items: 최신순 뉴스, pct: 그날 등락률, day: 그 시장 현지 날짜(YYYYMMDD), ymd(ms): 같은 기준의 날짜 함수, names: 종목 이름들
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
// 그날 거래를 전한 말: [특징주]·[마감분석]·장중·장 초반·애프터마켓·프리마켓·시간외·'주가 약세'·'…% 하락'·'2.18%↓'·'7만7600원 약세'·'500원 내린'(11/19 기사들)
// '[ET특징주]'·'[美특징주]'처럼 앞에 글자가 붙은 특징주와 '한화솔루션 2만1600원…3분기 영업흑자 전환'처럼 이름·그날 가격으로 시작하는 자동 기사(잡포스트)도 그날 거래를 전한 말(130차, 봇과 같음)
// 154차 — '…134% 폭등'·'주가 폭락'·'[이주의 Bull기둥]'(주간 급등 종목 꼭지)도 그날 거래를 전한 말(12/7 엑스게이트 +0.95%의 이유가 12/5 '…일주일 새 134% 폭등 [이주의 Bull기둥]')
// 170차 — '…27만원대로 밀렸다'·'18만원으로 밀려'·'80만원선까지 밀려'처럼 가격과 함께인 '밀려·밀린·밀렸'도 그날 거래를 전한 말(scripts/sources.mjs와 같음)
const PAST_MOVE_RE = /\[(?:ET|美|미국\s?)?특징주\]|\[마감분석\]|^[^\s,…·[]+(?:\s[^\s,…·]+)?,?\s(?:장중\s*)?\d[\d만,.]*원(?:\s*(?:진입|돌파|회복|안착|터치|도달|거래|기록))?\s*…|장중|장\s?초반|애프터마켓|프리마켓|시간외|불기둥|bull\s?기둥|상한가|하한가|주가[가는]?\s?(?:약세|강세|상승|하락|급등|급락|폭등|폭락|보합)|\d+(?:\.\d+)?(?:%|퍼센트)\s?대?\s?(?:상승|하락|급등|급락|폭등|폭락|강세|약세|조정|올라|오른|올랐|내려|내린|내렸|떨어|뛰었|빠졌|오름|내림|↑|↓)|\d[\d,]*원\s?(?:대\s?)?(?:으로\s?)?(?:약세|강세|상승|하락|급등|급락|마감|내려|올라|내린|오른)|\d[\d만,.]*\s?원\s?(?:대|선)?\s?(?:으로|로|까지)\s?밀(?:려|린|렸)|\b(?:ris(?:e|es|ing)|rose|fall(?:s|ing)?|fell|jump(?:s|ed)?|drop(?:s|ped)?|gain(?:s|ed)?|slid(?:e|es|ing)?|sink(?:s|ing)?|sank|surg(?:e|es|ed)|climb(?:s|ed)?|tumbl(?:e|es|ed)|plung(?:e|es|ed)|soar(?:s|ed)?|slip(?:s|ped)?)\s+(?:by\s+)?[\d.]+%|(?:강세|약세|상승|하락|급등|급락|반등)\s*…\s*[+-]?\d+(?:\.\d+)?%\s*$/i;
// 끝이 '…강세…3.01%'처럼 그날 등락률로 끝나는 자동 기사도 그날 거래를 전한 말(139차, 봇과 같음)
// 거래일 전 기사 제목의 '오늘·금일'은 그 기사 날 일(163차, 봇과 같음 — '오늘날'은 아님)
const TODAY_WORD_RE = /오늘(?!날)|금일/;
// 앞 평일(YYYYMMDD) — 봇 scripts/util.mjs prevWeekday와 같음(토·일을 건너뜀 · 공휴일은 모름)
function prevWeekdayYmd(ymd) {
  const t = Date.UTC(+ymd.slice(0, 4), +ymd.slice(4, 6) - 1, +ymd.slice(6, 8));
  for (let k = 1; k <= 3; k++) { const d = new Date(t - k * 86400e3), w = d.getUTCDay(); if (w !== 0 && w !== 6) return d.toISOString().slice(0, 10).replace(/-/g, ''); }
  return ymd;
}
// 앞 평일보다 오래된 기사는 오늘 이유가 아니다(146차, 봇과 같음 — 12/4(금) 로보티즈 -6.63%의 '왜 움직였나'가 12/2 22:41 '[종목 브리핑] 로보티즈 기관 3거래일 469억원 순매도'였다 ·
// 뉴스는 이틀 치를 받아 와 그 앞날 기사가 섞인다 · 월요일엔 금요일·주말 기사까지)
// 204차 — 물음·전망·칼럼·연재·나열 같은 약한 글은 방향이 그날 등락과 같을 때만 맨 뒤 이유 — 방향도 모르면 이유 아님(12/10 플러그파워 -3.54%의 '왜 움직였나'가
// 'Could Plug Power (PLUG) Make Investors Richer? …'였다 · 봇과 같음 · keepUnknown은 봇의 지난 기록 다시 보기 몫)
function pickReasonNews(items, pct, day, ymd, names = [], now = null, keepUnknown = false) {
  const s = Math.sign(Number(pct) || 0);
  const dir = (it) => newsDir(it, names);
  const tier = (it) => (/\[(?:ET|美|미국\s?)?특징주\]/.test(it.title) && s && dir(it) === s && Number.isFinite(it.pubMs) && ymd(it.pubMs) === day ? 0
    : weakTitle(it.title) ? 3 : s && dir(it) === s ? (moveWhy(it.title, names) ? 1 : 1.5) : 2);
  return (Array.isArray(items) ? items : []).filter((it) => it && it.title && !priceOnly(it.title) && !LISTING_RE.test(it.title) && !DISC_ROUNDUP_RE.test(it.title) && !CSR_RE.test(it.title) && !laborNews(it.title) && !(s && dir(it) === -s) && !(s < 0 && dir(it) === 0 && (prNews(it.title) || outlookNews(it.title))) && !(nameDir(it.title, names) === 0 && mktAlert(it.title) && (s > 0 || !alertDownOk(it.title))) && !(s < 0 && nameDir(it.title, names) === 0 && shortAlert(it.title))
      && !(it.sentiment && it.sentiment.other) // 다른 회사가 그 종목에 대는 기사(221차 — 봇이 종목 뉴스 목록에 표시)는 그 종목 이유 아님(봇과 같음)
      && !(s && !keepUnknown && dir(it) === 0 && weakTitle(it.title)) // 방향 모를 약한 글은 이유 아님 — 방향이 같은 약한 글만 맨 뒤(204차, 봇과 같음)
      && !(Number.isFinite(it.pubMs) && ymd(it.pubMs) < day && (PAST_MOVE_RE.test(it.title) || dir(it) !== s // 지난 거래일 시세 기사·방향이 같지 않은 지난 기사는 오늘 이유 아님(97차)
        || (weakTitle(it.title) && !REPORT_RE.test(it.title)))) // 지난 날의 약한 글도 오늘 이유 아님 — 증권사 리포트 요약은 그대로(138차, 봇과 같음)
      && !(day && Number.isFinite(it.pubMs) && ymd(it.pubMs) < prevWeekdayYmd(day)) // 앞 평일보다 오래된 기사는 오늘 이유 아님(146차, 봇과 같음)
      && !(Number.isFinite(it.pubMs) && ymd(it.pubMs) < day && TODAY_WORD_RE.test(it.title)) // 거래일 전 기사 제목의 '오늘·금일'은 그 기사 날 일(163차, 봇과 같음)
      && !(day && otherDayLead(it.title, day)) // 'DD일, …'로 시작하는 기사는 그 날짜가 거래일일 때만(163차, 봇과 같음)
      && !(day && now != null && ymd(now) > day && Number.isFinite(it.pubMs) && ymd(it.pubMs) > day)) // 거래일이 지난 뒤엔 그 뒤에 나온 기사도 그날 이유 아님(134차, 봇과 같음 — 개장 전 '왜 움직였나'는 지난 거래일 것)
    .map((it, i) => [tier(it), i, it]).sort((a, b) => a[0] - b[0] || a[1] - b[1])[0]?.[2] || null;
}
// O1 시장 대비 — 종목마다 같은 시장 지수와 비교(국내 상장 시장별 코스피·코스닥, 미국 나스닥 상장은 나스닥 · 그 밖은 S&P 500).
// 상장 시장(q.exch)은 봇이 검색 목록에서 붙인다 — 모르면 비교하지 않는다. 지수가 1% 넘게 움직인 날 같은 방향으로 1%p 안쪽이면 '시장 따라'
const BENCH_NAME = { '^KS11': '코스피', '^KQ11': '코스닥', '^GSPC': 'S&P 500', '^IXIC': '나스닥' };
function benchFor(q, indices) {
  const ex = String(q && q.exch || '');
  const sym = marketOf(q || {}) === 'KR' ? (ex === 'KOSPI' ? '^KS11' : ex === 'KOSDAQ' ? '^KQ11' : null) : (!ex ? null : /NASDAQ/.test(ex) ? '^IXIC' : '^GSPC');
  const i = sym && (indices || []).find((x) => x && x.symbol === sym && Number.isFinite(x.changePct));
  return i && !expIdx(i) ? { sym, name: BENCH_NAME[sym], pct: i.changePct } : null; // 예상 지수와는 비교하지 않는다
}
function vsMarket(q, indices) {
  // 첫 체결 전(0%)·개장 전(어제 종가 0% — 196차: 8시~9시 카드마다 '코스피 -1.27% 대비 +1.27%p'(8시 직후 몇 분 — 지수가 아직 어제 마감)·'코스피 +0.00% 대비 +0.00%p')은 비교하지 않는다
  const b = q && q.ok && Number.isFinite(q.changePct) && !pendingOf(q) && !preOf(q) ? benchFor(q, indices) : null;
  if (!b) return null;
  const diff = Math.round((q.changePct - b.pct) * 100) / 100;
  const same = Math.abs(b.pct) >= 1 && Math.sign(q.changePct) === Math.sign(b.pct);
  // within(31차) — 지수가 1% 넘게 움직인 날 같은 방향으로 지수보다 1%p 넘게 더 움직이지는 않음(시장 따라 + 시장보다 덜 움직임): 시장 흐름으로 설명되는 움직임
  return { ...b, diff, same, follows: same && Math.abs(diff) < 1, within: same && Math.abs(q.changePct) < Math.abs(b.pct) + 1 }; // same — 지수가 1% 넘게 움직인 날 같은 방향(99차)
}
// 간밤 미국 업종(143차) — 국내 종목의 업종 대표 ETF가 간밤 ±3% 넘게 같은 방향으로 움직였으면(오늘 아침에 받은 overnight.json · 오늘 거래일 때만) 그 업종 —
// 이유 기사가 없거나 약하면 '왜 움직였나'에 '간밤 미국 사이버보안(CIBR) +8.33% — 종목만의 이유 기사 없음'(12/4 안랩 +11%·라온시큐어 +15%·파수AI +13%가 미국 보안주 급등 다음 날이었다 ·
// 봇 scripts/sources.mjs usSectorFor와 같은 기준)
const US_BIG = 3;
function usSectorOf(q, nx = typeof state === 'object' && state ? state.overnight : null, ms = Date.now()) {
  if (!q || !q.ok || marketOf(q) !== 'KR' || !Number.isFinite(q.changePct) || !q.changePct || !nx || !Array.isArray(nx.sectors) || !Number.isFinite(nx.at)) return null;
  const today = marketClock('Asia/Seoul', ms).day, at = Date.parse(q.asOf);
  if (marketClock('Asia/Seoul', nx.at).day !== today || !Number.isFinite(at) || marketClock('Asia/Seoul', at).day !== today) return null;
  return nx.sectors.filter((s) => s && Array.isArray(s.codes) && s.codes.includes(q.code) && Number.isFinite(s.pct) && Math.abs(s.pct) >= US_BIG && Math.sign(s.pct) === Math.sign(q.changePct))
    .sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct))[0] || null;
}

// 급등락 카드에 AI 종합분석이 아직 없을 때 [지금 상태, 이유] — status.json의 AI 상태 기준(키가 없으면 안내 안 함).
// next: '12:10부터'·'곧'처럼 다음 분석 시각(순서 대기일 때)
function aiWaitText(ai, next = '') {
  const st = ai && ai.state;
  if (!st || st === 'off') return null;
  if (st === 'wait') return [next ? `대기 중 — 다음 분석 ${next}` : '대기 중 — 순서 기다리는 중', '무료 한도를 장 시간에 나눠 쓰는 중'];
  if (st === 'quota') return ['쉬는 중 — 오늘 무료 한도를 다 씀', '풀리면 자동으로 다시'];
  if (st === 'auth' || st === 'no-model') return ['멈춤 — AI 설정 확인 필요', '화면 아래 AI 상태 참고'];
  if (st === 'error') return ['대기 중 — AI 응답 오류', '다음 갱신 때 다시 시도'];
  return ['곧 분석', '한 번에 몇 종목씩, 약 5분 간격'];
}

// 우선주(코드 끝 5·7·9)는 기사에 보통주 이름으로 나온다 — 'LG전자우' → 'LG전자'(scripts/sources.mjs의 krBaseName과 같게)
function krBaseName(name, code) {
  const n = String(name ?? '').trim();
  return /^\d{5}[579]$/.test(String(code ?? '')) ? n.replace(/\d?우[A-C]?$/, '') || n : n;
}
const reasonNames = (q) => [q.name, krBaseName(q.name, q.code), ...(marketOf(q) === 'US' ? [q.code] : [])]; // 미국은 티커도(47차 — 움직임 + 원인 제목)

// AI 종합분석이 지금 시세의 거래일(그 시장 현지 날짜)에 만든 것인지 — 장이 새로 열리면 전날 분석은 '지난 분석'.
// 분석·시세 시각을 모르면 그대로 쓴다(예전 데이터)
function aiFresh(q, a) {
  const at = Number(a && a.at), qt = Date.parse(q && q.asOf);
  if (!Number.isFinite(at) || at <= 0 || !Number.isFinite(qt)) return true;
  const m = marketOf(q);
  return marketYmd(at, m) >= marketYmd(qt, m);
}

// '시장 따라'·시장보다 덜 움직인 종목(31차)은 같은 방향을 말하는 기사가 아니면(나열·리포트·전망 글·방향 모를 기사) 시장 흐름이 더 나은 설명.
// 지수와 같은 방향으로 더 크게 움직인 종목도 기사가 나열·리포트·전망 글·물음 제목뿐이면 시장 흐름과 그보다 더 움직인 폭으로(99차 — 11/20 코스피 -5.37%에
// 한화솔루션 -6.59%의 이유가 '지금이 한화솔루션(KRX:009830)을 살펴볼 적기일까요?', LS ELECTRIC -9.35%의 이유가 '…LS ELECTRIC '잭팟' 터지나'였다)
// AI가 '뚜렷한 재료 없이 시장 흐름에 동조'라고 했는데 지수와 같은 방향으로 3%p 넘게 더 움직였으면 그 말이 맞지 않아 시장 흐름과 더 움직인 폭으로(127차 —
// 11/30 샌즈랩 +10.21%(코스닥 +3.89%)의 이유가 '코스닥 강세 속 샌즈랩, 뚜렷한 재료 없이 시장 흐름에 동조하며 상승'이었다) · 시장보다 덜 움직였거나 원인을 말한 진단은 그대로
// 157차 — 시장 따라 말에 '흐름 따라'('에' 없이 — AI 지시문의 본보기 말이라 가장 흔함)·'연동'도. 지수가 1% 넘게 같은 방향이 아닌 날에도 시장 말(시장·지수·코스피…)로
// 따라갔다고 했는데 지수가 보합(±0.5% 안 — 지수 핵심의 보합과 같음)·반대이거나 지수보다 3%p 넘게 더 움직였으면 그 말이 맞지 않아 지수와 견준 사실로(12/7 11:05
// OCI홀딩스 -6.14%(코스피 +0.84%)의 이유가 '뚜렷한 재료 없이 시장 흐름 따라 급락'이었다 — 10:30 코스피 -0.77%(그때도 지수보다 7.32%p 더) 때의 한 줄 진단이 코스피가
// 오름으로 돌아선 뒤에도 남음 · 11/19 12:55 HD현대에너지솔루션 -2.27%(코스피 -0.07%)도 11:40 코스피 -1% 때의 '…시장 흐름 따라 하락') · 업종·테마를 따라갔다는 말은 그대로
const AI_NOCAUSE_RE = /(?:뚜렷한|특별한|별다른|개별)\s*(?:개별\s*)?(?:재료|호재|악재|이유|모멘텀|소식)\s*(?:없이|없는|부재)/;
const AI_FOLLOW_RE = /동조|동반|편승|연동|흐름\s*(?:에\s*)?(?:따라|맞춰)/;
const AI_MKT_RE = /시장|지수|증시|코스피|코스닥|나스닥|S&P|다우/, AI_PEER_RE = /업종|섹터|테마|업황|관련주|동종/;
const aiNoCause = (q, w, vs) => !!(w && /^AI/.test(w.src) && vs && AI_NOCAUSE_RE.test(w.text) && AI_FOLLOW_RE.test(w.text)
  && (vs.same ? Math.sign(vs.diff) === Math.sign(q.changePct || 0) && Math.abs(vs.diff) >= 3
    : AI_MKT_RE.test(w.text) && !AI_PEER_RE.test(w.text) && (Math.abs(vs.pct) < 0.5 || Math.sign(vs.pct) !== Math.sign(q.changePct || 0) || Math.abs(vs.diff) >= 3)));
function preferMarket(q, w, vs) {
  if (aiNoCause(q, w, vs)) return true;
  if (!(w && w.src === '뉴스')) return false;
  if (vs && (vs.follows || vs.within)) return weakTitle(w.text) || !w.item || newsDir(w.item, reasonNames(q)) !== Math.sign(q.changePct || 0);
  return !!((vs && vs.same) || usSectorOf(q)) && weakTitle(w.text); // 간밤 미국 업종이 크게 같은 방향이면 약한 기사보다 그 사실(143차)
}
// 정정 공시·자회사 공시 — 그날 움직임의 원인일 가능성이 낮아 이유로는 맞는 뉴스가 없을 때만(scripts/dart.mjs의 MINOR_DISC_RE와 같게)
const MINOR_DISC_RE = /^\[(?:기재정정|첨부정정|첨부추가)\]|(?:종속회사|자회사)의\s?주요\s?경영사항|결과보고서/; // [첨부추가]도(111차) · 자기주식 취득·처분 결과보고서도(132차, 봇과 같음) · 띄어 쓴 '(자회사의 주요경영사항)'도(199차)
// 이름만으론 무슨 일인지 모르는 공시('[주요사항] 투자판단관련주요경영사항'·'[해명] 풍문또는보도에대한해명(미확정)') — 이유로는 그날 맞는 기사(약한 제목 아닌 것)가 있으면 그 기사(161차, 봇과 같음)
const VAGUE_DISC_RE = /투자판단관련주요경영사항|풍문또는보도에대한해명|기타경영사항|기타시장안내|조회공시요구/;
// 진단 문장 끝은 뗀다(112차, 봇 plainEnd와 같음 — 애프터 줄 '…하락 마감했다'·지난 급등락의 74차 전 진단 '…부각되며 하락했습니다.'·'…하락세가 지속되고 있습니다.')
function plainEnd(h) {
  return String(h ?? '').replace(/서킷\s?브레이커(?:급|\s?수준(?:의|으로))\s*/g, '').replace(/서킷\s?브레이커\s+(?=동반\s)/g, '') // '서킷브레이커급' 같은 부풀린 말(114차)
    .replace(/\s*[을를]\s?보(?:였|이고\s?있)(?:습니다|다)\.?$/, '')
    .replace(/(?<=[가-힣])(?<!못)(?:(?:했|하였|되었|됐)(?:습니다|다)|(?:하|되)고\s?있(?:습니다|다)|입니다)\.?$/, '');
}
// 크게 움직인 날(±3% 이상) 끝 방향 말 바로 앞의 '소폭·완만한·다소·약간'은 뗀다(118차, 봇 calmEnd와 같음 — 샌즈랩 +9.48%에 '…재료 없이 완만한 상승') · 지난 급등락은 그날 등락으로
const SMALL_TAIL_RE = /(?:소폭|완만한|완만하게|다소|약간)\s*(?=(?:상승|하락|반등|반락|조정|강세|약세)세?$)/;
function calmEnd(h, pct) { return Math.abs(pct) >= 3 ? plainEnd(h).replace(SMALL_TAIL_RE, '') : plainEnd(h); }
// 공시 제목이 말하는 방향 — 호재 쪽 +1, 악재 쪽 −1, 모르면 0. 오늘 움직임과 반대 방향인 공시(내린 날의 공급계약 체결 등)는 이유로 쓰지 않는다(scripts/dart.mjs의 discDir와 같게)
const DISC_UP_RE = /공급계약체결|수주|자기주식취득|주식소각|(?<!유)무상증자|배당결정/; // 유무상증자는 방향을 모름
const DISC_DOWN_RE = /계약해지|유상증자|사채권발행결정|자기주식처분|불성실공시법인지정|횡령|배임|전환청구권\s?행사|신주인수권\s?행사|교환청구권\s?행사/; // 전환·신주인수·교환 청구 행사는 희석(50차)
function discDir(title) {
  const t = String(title ?? '');
  return DISC_DOWN_RE.test(t) ? -1 : DISC_UP_RE.test(t) ? 1 : 0;
}

// 다음 일정 — 공시 일정 달력(calendar.json)에서 그 종목의 오늘(그 시장 날짜)부터 2주 안 가장 가까운 날의 일정.
// 지난 공시·이미 낸 실적 공시는 빼고, 그날 일정은 두 개까지(시각, 미국 실적은 장 전·후를 붙여). more = 2주 안 나머지 일정 수
const SCHED_DAYS = 14;
const ymdUtc = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
function nextSchedule(events, code, today, days = SCHED_DAYS) {
  if (!/^\d{8}$/.test(String(today))) return null;
  const until = new Date(ymdUtc(today) + days * 864e5).toISOString().slice(0, 10).replace(/-/g, '');
  const list = (Array.isArray(events) ? events : []).filter((e) => e && e.c === code && /^\d{8}$/.test(String(e.d))
    && e.d >= today && e.d <= until && e.k !== 'disc' && e.t !== '실적 공시');
  if (!list.length) return null;
  const d = list.reduce((m, e) => (e.d < m ? e.d : m), list[0].d);
  const day = list.filter((e) => e.d === d); // 달력 데이터는 날짜·종류(실적 → IR → 주총 …) 순
  const label = (e) => `${e.t}${e.tm ? ` ${e.tm}` : ''}${e.m === 'US' && e.k === 'earn' && e.s ? ` · ${e.s}` : ''}`;
  return { d, dd: Math.round((ymdUtc(d) - ymdUtc(today)) / 864e5), items: day.slice(0, 2).map(label), more: list.length - Math.min(2, day.length) };
}

// 시장 일정 한 줄(84차) — 일정 달력(calendar.json)의 시장 일정 중 그 시장(key)의 오늘·내일(한국 날짜 kd) 큰 일정. 봇이 붙인 말(b) 앞에 '오늘'·'내일'
// 예: 국내 '내일 국내 10:00 개장·16:30 마감(수능일)' · 해외 '오늘 밤 10시 30분 미국 CPI 발표 · 내일 새벽 4시 FOMC 금리 결정'. 달 옵션 만기는 봇이 b를 안 붙임
// 발표 시각(at — FOMC·CPI·고용·금통위)이 지난 일정은 '발표됨'을 붙이고 옅게(192차, 12/10 사용자 '뭐야 연준금리인상 이미 한거야? 오늘 밤이라고 하지 않았나?' —
// 12/10 아침 줄이 '오늘 새벽 4시 FOMC 금리 결정 · 오늘 밤 10시 30분 미국 CPI 발표'로 지난 FOMC를 앞으로 있을 일처럼 보였다) · 휴장·만기처럼 시각이 없는 일정은 그대로
const kstDay = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
const schedPast = (b) => (/발표$/.test(b) ? `${b}됨` : `${b} 발표됨`);
function mktSched(events, key, ms = Date.now()) {
  const today = kstDay(ms), tomorrow = kstDay(ms + 864e5);
  return (Array.isArray(events) ? events : []).filter((e) => e && e.k === 'mkt' && e.m === key && e.b && (e.kd === today || e.kd === tomorrow))
    .sort((a, b) => (a.kd < b.kd ? -1 : a.kd > b.kd ? 1 : 0))
    .map((e) => {
      const past = Number.isFinite(e.at) && ms >= e.at;
      return { d: String(e.d), text: `${e.kd === today ? '오늘' : '내일'} ${past ? schedPast(e.b) : e.b}`, past };
    });
}

// ---------- 데이터 지연 경고 ----------
// 수집 봇(5분 간격)이 멈추거나 시세 출처가 막혀도 화면은 마지막 값을 그대로 보여준다 — 장중인데 오래 그대로면 알린다.
//  ① 시세가 '장중'인데 마지막 시각이 45분 넘게 지남. 국내는 15:30~16:00 체결이 없어 정상이어도 26분까지 벌어진다(실측).
//  ② 시계로는 정규장(개장 30분 뒤부터)인데 시세가 '장중'이 아님 — 봇이 오늘을 휴장(조기 폐장)으로 확인했으면(closed) 제외.
//  ③ 아침 1분 갱신 중(국내 개장 5분 뒤~10:02 — 늦게 여는 날은 그만큼 뒤로)엔 국내 시세가 5분 넘게 그대로면 '장중'이어도 'N분째 갱신 없음', 모두 '개장 전'
//     그대로면 '개장 후 갱신 없음'(206차 — 12/11 공시 서버 무응답으로 봇 회차가 밀려 09:04~09:14 시세가 멈췄는데 45분 기준이라 경고가 없었다. 11/30~12/10
//     아침 9시 뒤 시세 커밋 간격은 길어야 2.5분) · 휴장일 국내 시세는 '개장 전'이 아니라 '마감'이라(scripts/burst.mjs도 이것으로 휴장을 안다) ②가 맡는다.
const STALE_OPEN_MIN = 45;
const BURST_STALE_MIN = 5;
const REG_SESSION = { KR: ['Asia/Seoul', 9 * 60, 15 * 60 + 30], US: ['America/New_York', 9 * 60 + 30, 16 * 60] };
function marketClock(timeZone, ms) {
  const p = {};
  const f = new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { day: `${p.year}-${p.month}-${p.day}`, weekend: p.weekday === 'Sat' || p.weekday === 'Sun', min: +p.hour * 60 + +p.minute };
}
// 국내 정규장 시간이 평소(09:00~15:30)와 다른 날 — scripts/aibudget.mjs의 KRX_LATE와 같게(자체 테스트가 비교). 수능일 10:00~16:30 · 새해 첫 거래일 10시 개장(46차)
const KRX_LATE = { '2026-11-19': [10 * 60, 16 * 60 + 30], '2027-01-04': [10 * 60, 15 * 60 + 30] };
const krHours = (ms) => KRX_LATE[marketClock('Asia/Seoul', ms).day] || [9 * 60, 15 * 60 + 30];
// 아침(평일 08:00~10:02 — 10시에 여는 날은 09:00~11:02)엔 봇이 1분마다 국내 시세를 올린다(121차 — scripts/burst.mjs, 처음엔 개장 직후 08:59~09:12만) — 그동안은 20초마다 확인해 올라온 값을 1분 안에 보이게.
// 설정이 더 짧으면 그대로, '수동'(0)은 0 그대로(자동으로 받지 않음)
const BURST_SEC = 20;
const burstWindow = (ms) => { const c = marketClock('Asia/Seoul', ms), late = krHours(ms)[0] - 9 * 60; return !c.weekend && c.min >= 8 * 60 + late && c.min < 10 * 60 + 2 + late; };
const pollSec = (sec, ms = Date.now()) => (burstWindow(ms) ? Math.min(sec, BURST_SEC) : sec);
// 아침 1분 갱신 중 개장 BURST_STALE_MIN분 뒤부터(206차 — 그 전엔 개장 첫 시세를 기다리는 때)
const burstOpen = (ms) => burstWindow(ms) && marketClock('Asia/Seoul', ms).min >= krHours(ms)[0] + BURST_STALE_MIN;
function fmtAge(ms) {
  const m = Math.floor(ms / 60e3);
  return m < 60 ? `${m}분` : m < 48 * 60 ? `${Math.floor(m / 60)}시간` : `${Math.floor(m / 1440)}일`;
}
// 지연이면 경고 문구, 아니면 '' — valid: 수집 성공 종목, closed: quotes.json의 휴장 확인 기록
function staleOf(market, valid, closed, ms = Date.now()) {
  const last = Math.max(...valid.map((q) => +new Date(q.asOf)).filter(Number.isFinite));
  if (!Number.isFinite(last)) return '';
  const age = ms - last;
  if (market === 'KR' && age > BURST_STALE_MIN * 60e3 && burstOpen(ms) && closed?.KR !== marketClock('Asia/Seoul', ms).day) { // ③(206차)
    if (valid.some((q) => q.marketStatus === 'OPEN')) return `${fmtAge(age)}째 갱신 없음`;
    if (valid.every((x) => x.marketStatus === 'PREOPEN')) return '개장 후 갱신 없음';
  }
  if (valid.some((q) => q.marketStatus === 'OPEN')) return age > STALE_OPEN_MIN * 60e3 ? `${fmtAge(age)}째 갱신 없음` : '';
  const s = REG_SESSION[market];
  if (!s || age <= 30 * 60e3) return '';
  const c = marketClock(s[0], ms), [open, close] = market === 'KR' ? krHours(ms) : [s[1], s[2]]; // 국내는 그날 장 시간(수능일 10:00~16:30)
  const regular = !c.weekend && c.min >= open + 30 && c.min < close;
  return regular && closed?.[market] !== c.day ? '개장 후 갱신 없음' : '';
}
// 개장 전(국내 08:00~09:00 첫 체결 전) — 네이버 시세가 모두 '개장 전'·어제 종가(0%)라 칸이 모두 무채색이다. 비어 보이지 않게 까닭을 한 줄로
const preOpenText = (h) => `${h}시 개장 전이라 모두 어제 종가(0%)예요 — 첫 체결 뒤 1분쯤 지나 바뀌고, ${h + 1}시까지는 1분마다 새로 받아요.`; // 수능일처럼 늦게 여는 날은 10시(46차) · 아침 1분 갱신(121차)
// 개장 뒤에도 '개장 전' 시세 그대로 지연 경고가 뜨면(③·② — 수집이 밀림) '개장 전이라'가 틀리므로 그렇다고(206차 — 12/11 09:00~09:04 '9시 개장 전이라 …' 그대로)
const PRE_STUCK = '개장 뒤 시세가 아직 안 들어와 칸은 개장 전 값 그대로예요 — 수집이 늦어지고 있어요(보통 개장 1분쯤 뒤 바뀌어요).';
const preOpenNote = (key, valid, ms = Date.now()) => (key === 'KR' && valid.length && valid.every((q) => q.marketStatus === 'PREOPEN') ? (staleOf(key, valid, null, ms) ? PRE_STUCK : preOpenText(Math.floor(krHours(ms)[0] / 60))) : '');
// 한국시간 'HH:MM' — 시각을 모르면 ''
function hmKst(iso) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return '';
  const c = marketClock('Asia/Seoul', t);
  return `${String(Math.floor(c.min / 60)).padStart(2, '0')}:${String(c.min % 60).padStart(2, '0')}`;
}
// 시장 전체 매매 정지(서킷브레이커 같은 시장 조치 — halt 'market')면 어느 시장이 언제부터 멈췄는지 한 줄. 한 종목만 멈춘 건 칸·카드에만
function haltNote(key, valid) {
  const h = key === 'KR' ? valid.filter((q) => haltOf(q) === 'market') : [];
  if (!h.length) return '';
  const mk = [...new Set(h.map((q) => (q.exch === 'KOSPI' ? '코스피' : q.exch === 'KOSDAQ' ? '코스닥' : '')))].filter(Boolean).join('·');
  const first = h.map((q) => q.haltAt).filter((s) => hmKst(s)).sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  return `${mk ? `${mk} ` : ''}시장 전체 매매가 ${first ? `${hmKst(first)}부터 ` : ''}멈춰 있어요(서킷브레이커 같은 시장 조치) — ‘매매 정지’ 칸은 멈추기 직전 가격이에요.`;
}
// 첫 체결 전 — 칸 말풍선 · 평일 개장~30분(평소 9시~9시 30분, 수능일 10시~10시 30분)엔 '한눈에' 안내 한 줄(그 뒤로는 칸에만)
const PENDING_TIP = '오늘 아직 체결이 없어요(어제 종가 그대로). 개장 직후엔 체결이 늦게 잡히기도 하고, 시가가 10% 넘게 벌어지면 거래소가 시가 결정을 2분 미뤄요(변동성 완화장치)';
function pendingNote(key, valid, ms = Date.now()) {
  const n = key === 'KR' ? valid.filter(pendingOf).length : 0;
  const c = marketClock('Asia/Seoul', ms), open = krHours(ms)[0]; // 그날 개장 시각
  return n && !c.weekend && c.min >= open && c.min < open + 30
    ? `${n}종목은 아직 첫 체결 전이에요 — 개장 직후엔 체결이 늦게 잡히기도 하고, 시가가 10% 넘게 벌어지면 거래소가 시가 결정을 2분 미뤄요(변동성 완화장치).` : '';
}
// '한눈에' 시장 안내 한 줄 — 개장 전 → 시장 전체 매매 정지 → 첫 체결 전 순으로 하나만
const boardNote = (key, valid, ms) => preOpenNote(key, valid, ms) || haltNote(key, valid) || pendingNote(key, valid, ms);
// 오늘 시장 조치(봇 기록 quotes.json measures) — 서킷브레이커(주황 cb)·매도 사이드카(파랑 sell)·매수 사이드카(빨강 buy), 시각순.
// 사이드카는 시장 전체의 프로그램 주문만 멈추는 조치라(종목 거래는 계속) 칸이 아니라 이 줄에. 지금 그 시장 전체가 멈춰 있으면 그 서킷브레이커는 안내 줄이 대신
const MK_KO = { KOSPI: '코스피', KOSDAQ: '코스닥' };
function measuresOf(m, valid, ms = Date.now()) {
  if (!m || m.day !== marketClock('Asia/Seoul', ms).day || !Array.isArray(m.items)) return [];
  const halted = new Set((valid || []).filter((q) => haltOf(q) === 'market').map((q) => q.exch));
  return m.items.filter((x) => x && MK_KO[x.mk] && hmKst(x.at) && (x.kind === 'cb' ? !halted.has(x.mk) : x.kind === 'sidecar' && (x.dir === 'buy' || x.dir === 'sell')))
    .sort((p, q) => Date.parse(p.at) - Date.parse(q.at))
    .map((x) => {
      const nm = MK_KO[x.mk], buy = x.dir === 'buy';
      if (x.kind === 'cb') return { cls: 'cb', text: `${nm} 서킷브레이커 ${hmKst(x.at)}`, tip: `${nm} 지수가 전날보다 8% 넘게 떨어져 1분 넘게 이어지면 거래소가 시장 전체 매매를 20분 멈추고 10분 동안 단일가로 다시 시작해요 — 시각은 거래소 정지 시각` };
      const rule = x.mk === 'KOSPI' ? '코스피200 선물이 5%' : '코스닥150 선물이 6%(코스닥150 지수 3%)';
      return { cls: buy ? 'buy' : 'sell', text: `${nm} ${buy ? '매수' : '매도'} 사이드카 ${hmKst(x.at)}`,
        tip: `${rule} 넘게 ${buy ? '올라' : '떨어져'} 1분 넘게 이어지면 거래소가 프로그램 ${buy ? '매수' : '매도'} 주문을 5분 동안 멈춰요(종목 거래는 계속 · 하루 한 번) — 시각은 뉴스 속보 기준이라 1~2분 늦을 수 있어요` };
    });
}

// 시장별 묶음: 헤더(종목수·상승/하락 개수·해당 시장 장상태·갱신시각) + 그 시장의 카드 그리드
function renderGroup(g, list, closed) {
  const { valid, failed, up, down, t, stale, status, et } = groupInfo(g, list, closed);
  const titleId = 'mg-' + cssId(g.key);
  const cards = list.map((q) => {
    try { return renderCard(q, state.hist[q.code], state.inv[q.code]); }
    catch (e) { console.warn('카드 렌더 실패:', q && q.code, e); return errCard(q); }
  }).join('');
  return `<section class="mgroup" aria-labelledby="${titleId}">
    <div class="mgroup-head">
      <h3 class="mgroup-title" id="${titleId}">${esc(g.label)}</h3>
      ${g.hint ? `<span class="mgroup-hint">${esc(g.hint)}</span>` : ''}
      <span class="mgroup-count">${list.length}종목</span>
      ${failed && valid.length ? `<span class="mgroup-fail">${failed}개 수집 실패</span>` : ''}
      ${valid.length && !valid.every(preOf) ? `<span class="mgroup-updown"><b class="up-c">▲ ${up}</b> <b class="down-c">▼ ${down}</b></span>` : ''}
      <span class="mgroup-status${stale ? ' stale' : ''}"${stale ? ` title="${STALE_TIP}"` : ''}>${status}${t ? ` · ${t}` : ''}${et ? ` · ${et}` : ''}</span>
    </div>
    <div class="grid">${cards}</div>
  </section>`;
}

// 시장 묶음 요약 — 그룹 이름표와 '한눈에'가 같은 기준을 쓴다.
// 수집 실패(ok:false) 종목은 집계에서 뺀다 — 넣으면 '전 종목 보합·마감'처럼 잘못 단정된다.
const STALE_TIP = '보통 5분마다(평일 아침 국내 시세는 10시까지 1분마다) 갱신됩니다. 수집 봇(GitHub Actions)이 멈췄거나 시세 출처에 문제가 있을 수 있어요 — 도움말 FAQ 참고';
function groupInfo(g, list, closed) {
  const valid = list.filter((q) => q && q.ok);
  const up = valid.filter((q) => (q.changePct ?? 0) > 0).length;
  const down = valid.filter((q) => (q.changePct ?? 0) < 0).length;
  // 오래된 '장중' 표시는 지금도 장중이라는 보장이 없으므로 지연 경고로 바꿔 보여준다
  const stale = valid.length ? staleOf(g.key, valid, closed) : '';
  // '장중 아님'과 '상태를 알 수 없음'을 구분한다(전부 실패했는데 마감이라고 하지 않도록).
  let status;
  if (!valid.length) status = '<span class="sdot warn"></span>수집 실패';
  else if (stale) status = `<span class="sdot warn"></span>${stale}`;
  else if (valid.some((q) => q.marketStatus === 'OPEN')) status = '<span class="sdot live"></span>장중';
  else if (valid.some((q) => q.marketStatus === 'PREOPEN')) status = '<span class="sdot"></span>개장 전';
  else if (valid.some((q) => q.marketStatus)) status = '<span class="sdot"></span>마감';
  else status = '';
  // 정규장이 끝난 뒤 시간외 가격이 있으면 '정규장 마감 · 15:30 · 시간외 17:40'(58차) — '마감'만 보면 거래가 다 끝난 것처럼 읽혔다
  // (국내는 16:00~18:00 시간외 단일가, 미국은 애프터·프리마켓). 큰 가격은 정규장 종가 그대로
  let et = '';
  const exs = !stale && status.endsWith('마감') ? valid.map((q) => q.ext).filter((e) => e && e.price > 0 && Number.isFinite(e.at)) : [];
  if (exs.length) {
    const last = exs.reduce((a, b) => (b.at > a.at ? b : a));
    status = '<span class="sdot"></span>정규장 마감';
    et = `${g.key === 'KR' ? '시간외' : last.session === 'pre' ? '프리' : '애프터'} ${lastTimeOf([{ asOf: new Date(last.at).toISOString() }])}`;
  }
  return { valid, failed: list.length - valid.length, up, down, t: lastTimeOf(valid), stale, status, et };
}

// ---------- 내 종목 한눈에 ----------
// 시장별 등락률 색 타일(진할수록 크게 움직임, 오른 종목부터) + ±2% 넘게 움직인 종목의 '왜' 한 줄.
// 이유는 AI 진단 → 오늘 주요 공시(오늘 방향과 반대인 공시는 건너뜀) → 최근 뉴스(시세 안내 기사는 건너뜀) 순으로 고른다. 이미 받은 데이터만 쓴다(추가 요청 없음).
// 타일·줄을 누르면 그 종목 카드로 이동한다.
const WHY_MIN = 2;  // % — AI 종합분석 대상 기준과 같게
const WHY_SHOW = 6; // 처음에 보여줄 줄 수(나머지는 '더 보기')
// dir(오늘 등락 방향)을 주면 그 방향과 반대인 공시는 뺀다 — 이유로 고를 때만(칸의 '오늘 주요 공시' 점·말풍선은 모두)
function keyDiscToday(code, dir = 0) {
  const today = kstYmd(Date.now());
  const list = (state.disc[code]?.items || []).filter((x) => x && x.key && x.date === today && x.title && !(dir && discDir(x.title) === -dir));
  return list.find((x) => !MINOR_DISC_RE.test(x.title) && !VAGUE_DISC_RE.test(x.title)) || list.find((x) => !MINOR_DISC_RE.test(x.title)) || list[0] || null; // 정정·자회사 공시보다 그 밖의 공시 먼저 · 이름만으론 모르는 공시보다 내용이 있는 공시 먼저(161차)
}
function whyOf(q) {
  const a = state.analysis[q.code];
  // 전날 분석·AI를 꺼 둔 종목이면 오늘 공시·뉴스로 · 한 줄 진단만 있으면(60차) 출처 'AI 간단'
  if (q.ai !== false && a && a.headline && aiFresh(q, a)) return { src: a.lite ? 'AI 간단' : 'AI', label: a.lite ? 'AI 한 줄 진단(여러 종목을 한 번에 본 것 — 종합분석 전)' : 'AI 진단', text: toneTail(a.headline, q.changePct) };
  const d = keyDiscToday(q.code, Math.sign(q.changePct || 0)), disc = d && { src: '공시', label: '오늘 주요 공시', text: `[${d.tag || '공시'}] ${d.title}` };
  if (d && !MINOR_DISC_RE.test(d.title) && !VAGUE_DISC_RE.test(d.title)) return disc;
  const m = marketOf(q), at = +new Date(q.asOf), day = Number.isFinite(at) ? marketYmd(at, m) : '';
  const n = pickReasonNews(state.news[q.code]?.items, q.changePct, day, (ms) => marketYmd(ms, m), reasonNames(q), Date.now());
  // 그 종목 거래일 기사가 아니면 기사 날짜를 함께 — 어제 '4.90% 하락' 기사가 오늘 -9.86%의 이유처럼 보이지 않게(30차)
  const nd = n && Number.isFinite(n.pubMs) && day ? marketYmd(n.pubMs, m) : '';
  // 이름만으론 모르는 공시(161차)는 맞는 기사가 약한 제목뿐이면 공시 · 기사를 고르면 공시를 alt로 달아 시장 흐름이 더 나은 설명일 때 대신 씀(whyCell — 봇과 같음)
  const vague = d && !MINOR_DISC_RE.test(d.title) ? disc : null;
  if (n && !(vague && weakTitle(n.title))) return { src: '뉴스', label: '최근 뉴스', text: n.title, item: n, ...(nd && nd !== day ? { day: `${+nd.slice(4, 6)}/${+nd.slice(6, 8)}` } : {}), ...(vague ? { alt: vague } : {}) };
  return disc || null; // 정정·자회사 공시는 맞는 뉴스가 없을 때만
}
// 진단 끝말을 지금 등락 폭에 맞춘다(89차 — 봇 scripts/sources.mjs toneTail과 같은 규칙, 자체 테스트가 비교). 진단은 만들 때 등락으로 끝말을 맞추는데(86차)
// 그 뒤 등락이 줄면 '+3.31% … 급등'처럼 어긋났다(11/19 10:45 한 줄 진단 — 샌즈랩 +6.08%·유진로봇 -5.44%였다가 +3.31%·-4.59%).
// 5% 안쪽이면 끝의 '급등·급락(세)'만 '상승·하락(세)'으로, 끝 'N%대 급락'의 숫자는 지금 등락의 정수 자리로(101차) — 그날 진단에만 쓴다(지난 거래일 진단은 그날 등락의 말)
function toneTail(h, pct) {
  const s = calmEnd(h, pct);
  // 끝 'N%대 급락'의 숫자도 지금 등락의 정수 자리로(101차 — 11/20 SK텔레콤 -13.09%에 '…재료 소진 심리가 겹치며 12%대 급락') · 지수·'장중'·'한때' 뒤 숫자·소수·1% 안쪽은 그대로
  const t = Math.abs(pct) >= 1 ? s.replace(/(?<!(?:코스피|코스닥|나스닥|지수|장중|한때)\s?)(?<![\d.])\d{1,2}%대(\s*(?:급등|급락|상승|하락|강세|약세)세?)$/, (m, tail) => `${Math.floor(Math.abs(pct))}%대${tail}`) : s;
  return Math.abs(pct) < 5 ? t.replace(/급(등|락)(세)?$/, (m, a, b) => (a === '등' ? '상승' : '하락') + (b || '')) : t;
}
// 미국 종목의 AI(194차 — 12/10 사용자 '미장은 … 장 마감시 … 딱 한번 ai로'): 종목마다 부르지 않고 봇이 장 마감 정리(usclose.json) 때 한 줄 진단만 받는다.
// 아직 그 정리를 기다리는 중인가 — 그 시세의 장(뉴욕 날짜)이 열려 있거나 마감 뒤 정리 시간(봇 sources.mjs US_CLOSE_UNTIL_MS와 같은 4시간 — 자체 테스트가 비교) 안인데
// 그 장 정리가 끝나지 않았을 때만(요약이 있거나 2번 버림 — 봇 usCloseDone과 같은 기준). 정리가 끝났거나 정리 시간이 지났으면 진단이 없어도 더 오지 않는다(틀린 '대기'보다 말하지 않기)
const US_CLOSE_UNTIL_MS = 4 * 3600e3;
function usAiWait(q, ms = Date.now()) {
  const u = state.usclose, t = Date.parse(q && q.asOf);
  if (!Number.isFinite(t) || (u && u.day === marketYmd(t, 'US') && (u.summary || (u.tries || 0) >= 2))) return false;
  return q.marketStatus === 'OPEN' || ms - t < US_CLOSE_UNTIL_MS;
}
// '왜 움직였나' 한 줄의 이유 칸 — '시장 따라' 표시 + 이유(출처 · 그 종목 거래일 기사가 아니면 날짜). 이유가 없거나 시장 흐름이 더 나은 설명이면
// 시장 흐름(시장 따라 · 시장보다 덜 움직임 — 31차 · 지수와 같은 방향으로 더 움직임 — '코스피 -5.37%보다 7.84%p 더 하락', 99차) 또는 '아직 이유 정보가 없어요'.
// 종목 편집에서 AI를 꺼 둔 종목은 AI 진단이 오지 않으니 'AI 대기' 대신 'AI 꺼 둠'(99차 — 11/20 심텍·대덕전자에 'AI 대기'가 떠 있었다)
function whyCell(q, vs) {
  const w0 = whyOf(q), w = preferMarket(q, w0, vs) ? (w0 && w0.alt) || null : w0; // 시장 흐름이 기사보다 나은 설명이어도 이름만으론 모르는 공시가 있으면 그 공시(161차)
  const tag = vs && vs.follows ? `<span class="src mkt" title="같은 날 ${esc(vs.name)} ${fmtPct(vs.pct)} — 시장 전체와 비슷하게 움직임(차이 ${fmtPctP(vs.diff)})">시장 따라</span>` : '';
  if (w) return `${tag}<span class="src" title="${esc(w.label)}${w.day ? ` — ${esc(w.day)} 기사` : ''}">${w.src}</span>${w.day ? `<span class="muted">${esc(w.day)}</span> ` : ''}${esc(w.text)}`;
  if (vs && (vs.follows || vs.within)) return `${tag}<span class="muted">${esc(vs.name)} ${fmtPct(vs.pct)} 흐름 — 종목만의 이유 기사 없음</span>`;
  const off = q.ai === false;
  // 미국 종목(194차)은 종목마다 AI를 부르지 않는다 — 그 장을 정리하기 전이면 'AI는 장 마감 뒤', 정리했으면(진단이 없으면) AI 말 없이
  const wait = off ? 'AI 꺼 둠' : marketOf(q) !== 'US' ? 'AI 대기' : usAiWait(q) ? 'AI는 장 마감 뒤' : '';
  const us = usSectorOf(q); // 간밤 미국 업종(143차) — 시장 흐름 안이 아니고 이유 기사가 없거나 약하면 그 업종의 간밤 등락(시장보다 더 움직인 줄보다 먼저)
  if (us) return `<span class="muted">간밤 미국 ${esc(us.name)}(${esc(us.etf)}) ${fmtPct(us.pct)} — 종목만의 이유 기사 없음(${aiNoCause(q, w0, vs) ? 'AI도 뚜렷한 재료 못 찾음' : off ? 'AI 꺼 둠' : 'AI 대기'})</span>`;
  if (vs && vs.same) return `<span class="muted">${esc(vs.name)} ${fmtPct(vs.pct)}보다 ${Math.abs(vs.diff).toFixed(2)}%p 더 ${q.changePct > 0 ? '상승' : '하락'} — 종목만의 이유 기사 없음${aiNoCause(q, w0, vs) ? '(AI도 뚜렷한 재료 못 찾음)' : wait ? `(${wait})` : ''}</span>`;
  // 지수가 1% 넘게 같은 방향이 아닌 날 AI가 '재료 없이 시장 따라'라고 했는데 맞지 않으면(157차) — 지수와 같은 방향(보합 포함)이면 더 움직인 폭, 반대면 '…와 달리'
  if (aiNoCause(q, w0, vs)) return `<span class="muted">${esc(vs.name)} ${fmtPct(vs.pct)}${Math.sign(vs.pct) === Math.sign(q.changePct) ? `보다 ${Math.abs(vs.diff).toFixed(2)}%p 더` : '와 달리'} ${q.changePct > 0 ? '상승' : '하락'} — 종목만의 이유 기사 없음(AI도 뚜렷한 재료 못 찾음)</span>`;
  return `<span class="muted">아직 이유 정보가 없어요(${off ? '뉴스·공시 대기 · AI 꺼 둠' : marketOf(q) === 'US' ? `뉴스 대기${wait ? ` · ${wait}` : ''}` : '뉴스·공시·AI 대기'})</span>`;
}
// 애프터·프리마켓 줄의 이유 칸(85차) — '애프터'·'프리' 표시 + 이유(AI 애프터마켓 진단 → 마감 뒤 같은 방향 기사, extReason) · 없으면 '아직 이유 정보가 없어요'(AI를 꺼 둔 종목은 'AI 꺼 둠' — 99차)
function extWhyCell(q, x) {
  const w = extReason(q);
  const tag = `<span class="src mkt" title="${esc(x.label)} — 정규장 종가 대비 ${fmtPct(x.changePct)}">${x.short}</span>`;
  if (w) return `${tag}<span class="src" title="${esc(w.label)}">${w.src}</span>${esc(w.text)}`;
  return tag + '<span class="muted">아직 이유 정보가 없어요(마감 뒤 기사 대기)</span>'; // 194차 — 시간외 움직임은 AI에게 묻지 않는다(미국은 장 마감 정리 한 번만)
}
// '왜 움직였나' 줄 — 시장 순서(국내 → 해외)대로, 그 안에서 많이 움직인 종목부터. 미국 종목은 애프터·프리마켓에서 ±2% 넘게 움직였으면 시간외 줄도(85차 —
// 정규장 줄 바로 뒤 · 정규장이 ±2% 안쪽이면 시간외 줄만). 순서는 정규장·시간외 중 더 크게 움직인 쪽 → [{ q }](정규장 줄) · [{ q, x }](시간외 줄)
function whyMovers(groups) {
  const extBig = (q) => { const x = marketOf(q) === 'US' ? extOf(q) : null; return x && Math.abs(x.changePct) >= WHY_MIN ? x : null; };
  const reg = (q) => Math.abs(q.changePct ?? 0) >= WHY_MIN;
  const size = (q) => Math.max(reg(q) ? Math.abs(q.changePct) : 0, extBig(q) ? Math.abs(extBig(q).changePct) : 0);
  return groups.flatMap(({ list }) => list.filter((q) => q && q.ok && size(q) > 0).sort((a, b) => size(b) - size(a))
    .flatMap((q) => [...(reg(q) ? [{ q }] : []), ...(extBig(q) ? [{ q, x: extBig(q) }] : [])]));
}
function tileHtml(q) {
  if (!q || !q.ok) {
    return `<button type="button" class="tile err" data-code="${esc(q?.code)}" title="시세를 받지 못함 — 눌러서 이유 보기"><span class="t-nm">${esc(q?.name || q?.code)}</span><span class="t-pct">시세 없음</span></button>`;
  }
  const pend = pendingOf(q), pre = preOf(q), halt = haltOf(q), since = halt && hmKst(q.haltAt);
  const p = pend || pre ? 0 : q.changePct ?? 0;
  const ap = Math.abs(p), lv = ap < 0.5 ? 0 : ap < 1.5 ? 1 : ap < 3 ? 2 : ap < 5 ? 3 : 4; // 색 진하기 5단계(0.5·1.5·3·5%) — 3% 이상은 진한 색에 흰 글자
  const disc = keyDiscToday(q.code);
  const x = extOf(q);
  const mk = sixMonthMark(q, state.hist[q.code]);
  const vs = vsMarket(q, state.market?.indices);
  const tip = pre ? `${q.name} — 개장 전이라 어제 종가 그대로예요(첫 체결 뒤 바뀜)${x ? ` · ${x.label} ${fmtPct(x.changePct)}(전날 종가 대비)` : ''}${disc ? ` · 오늘 주요 공시: ${disc.title}` : ''}` : pend ? `${q.name} — ${PENDING_TIP}${disc ? ` · 오늘 주요 공시: ${disc.title}` : ''}`
    : `${q.name} ${fmtPct(p)}${halt ? ` · 매매 정지${since ? `(${since}부터)` : ''} — 값은 멈추기 직전 가격` : ''}${vs ? ` · ${vs.name} 대비 ${fmtPctP(vs.diff)}${vs.follows ? '(시장 따라)' : ''}` : ''}${x ? ` · ${x.label} ${fmtPct(x.changePct)}` : ''}${mk ? ` · 6개월 ${mk === 'high' ? '신고가' : '신저가'}` : ''}${disc ? ` · 오늘 주요 공시: ${disc.title}` : ''}`;
  // 시간외 가격이 있으면 큰 숫자 앞에 '정규장'(칸 색도 정규장 기준), 칸 아래 띠에 애프터·프리·시간외 등락 — 띠는 카드색 바탕에 방향색 글자라 칸 색과 상관없이 읽힌다(79차,
  // 11/18 제보 — 슈퍼 마이크로 컴퓨터 '-3.54% / 애프터 +4.27%'에서 큰 숫자·파란 칸이 무엇인지, 애프터가 어느 쪽인지 칸만 봐서는 분명하지 않았다)
  return `<button type="button" class="tile ${dirClass(p)} h${lv}${pend || pre ? ' pend' : ''}${halt ? ' halt' : ''}" data-code="${esc(q.code)}" title="${esc(tip)}">
    <span class="t-nm">${esc(q.name)}</span><span class="t-pct">${pend ? '체결 전' : pre ? '개장 전' : `${x && !halt ? '<span class="t-lab">정규장</span>' : ''}${fmtPct(p)}`}</span>${halt ? '<span class="t-ext halt">매매 정지</span>' : x ? `<span class="t-ext ${dirClass(x.changePct)}">${x.short} ${fmtPct(x.changePct)}</span>` : ''}${disc ? '<span class="t-dot" role="img" aria-label="오늘 주요 공시"></span>' : ''}</button>`;
}

// ---------- 미국 시간외(프리·애프터마켓) 가격 ----------
// 정규장 밖에서는 증권 앱이 시간외 가격을 보여줘 대시보드(정규장 종가)와 달라 보인다 — 봇이 붙인 시간외 가격(q.ext)을 함께 보여준다.
// 등락은 정규장 종가 대비, 시각은 마지막 체결이 있었던 5분봉 시각.
function extOf(q) {
  const x = q && q.ok && q.marketStatus !== 'OPEN' ? q.ext : null;
  if (!x || !Number.isFinite(x.price) || !Number.isFinite(x.changePct)) return nxtPreOf(q); // 국내 개장 전엔 넥스트레이드 프리마켓(90차)
  // 국내는 정규장 뒤 시간외 단일가 가격(34차 — 봇이 정규장 종가를 지키고 붙임)
  const pre = x.session === 'pre', kr = marketOf(q) === 'KR';
  return { ...x, label: kr ? '시간외' : pre ? '프리마켓' : '애프터마켓', short: kr ? '시간외' : pre ? '프리' : '애프터' };
}
// 국내 넥스트레이드 프리마켓(90차, P11) — 개장 전(08:00~08:50) 넥스트레이드에서 체결된 가격, 등락은 전날 종가 대비(봇이 받아 둔 q.over — 80차).
// 개장 전 칸은 '개장 전'만 보여 아침 분위기를 알 수 없었다. 체결이 있을 때만(거래량 > 0 — 11/19 수능일처럼 열리지 않은 날은 'PREOPEN'·거래량 없음),
// 장 구분이 프리마켓일 때만(밤사이 남은 애프터마켓 값은 아님), 장이 열리면 정규장 가격
function nxtPreOf(q) {
  const o = q && q.ok && marketOf(q) === 'KR' && q.marketStatus === 'PREOPEN' ? q.over : null;
  if (!o || o.tradingSessionType !== 'PRE_MARKET' || o.overMarketStatus !== 'OPEN') return null;
  const num = (v) => Number(String(v ?? '').replace(/,/g, ''));
  const price = num(o.overPrice), pct = num(o.fluctuationsRatio), vol = num(o.accumulatedTradingVolumeRaw), at = Date.parse(o.localTradedAt);
  if (!(price > 0) || !Number.isFinite(pct) || !(vol > 0) || !Number.isFinite(at)) return null;
  return { session: 'pre', price, change: q.price > 0 ? price - q.price : null, changePct: pct, at, label: '넥스트레이드 프리마켓', short: 'NXT 프리' };
}
function extRow(q) {
  const x = extOf(q);
  if (!x) return '';
  const arrow = x.changePct > 0 ? '▲' : x.changePct < 0 ? '▼' : '–';
  const at = fmtAiTime(x.at);
  // 시간외 움직임의 이유(85차) — AI 애프터마켓 진단은 늘, 마감 뒤 기사는 시간외 등락이 ±2% 넘을 때만(작은 움직임에 기사를 이유처럼 붙이지 않게)
  const w = marketOf(q) === 'US' ? extReason(q) : null, wy = w && (w.src === 'AI' || Math.abs(x.changePct) >= WHY_MIN) ? w : null;
  return `<div class="ext-row" title="${x.src === 'nxt' ? '넥스트레이드 애프터마켓 체결가(정규장 마감 뒤 시간외 가격이 나오기 전, 95차)' : '정규장 밖(시간외) 거래 가격'} — 등락은 정규장 종가 대비">
      <span class="ext-label">${x.label}</span> <b>${fmtPrice({ price: x.price, currency: q.currency })}</b>
      <span class="${dirClass(x.changePct)}-c">${arrow} ${fmtChange({ change: x.change, currency: q.currency })} (${fmtPct(x.changePct)})</span>${at ? ` <span class="muted">· ${esc(at)}</span>` : ''}</div>${wy ? `
    <div class="ext-why"><span class="src" title="${esc(wy.label)}">${wy.src}</span>${wy.item ? extLink(wy.item.link, wy.text) : esc(wy.text)}${wy.at ? ` <span class="muted">· ${esc(fmtAiTime(wy.at))}</span>` : ''}</div>` : ''}`;
}
// 큰 등락 옆 '정규장 종가'(76차) — 시간외 줄이 있을 때만. 11/18 제보: 슈퍼 마이크로 컴퓨터 애프터 +5.71%인데 큰 숫자 -3.54%·파란 칸이 최종처럼
// 보여 헷갈림 — 공식 종가는 정규장 종가이고 칸 색·'왜 움직였나'도 그 기준, 아래 시간외 줄은 정규장 종가 대비라는 걸 카드에서 바로 알게
function closeTag(q) {
  return extOf(q) ? '<span class="close-tag" title="공식 종가 — 등락률·칸 색은 이 기준이고, 아래 시간외 줄의 등락은 이 종가 대비">정규장 종가</span>' : '';
}
// 애프터마켓 이유(85차) — 봇이 미국 종목의 애프터마켓 큰 움직임(±2%)을 정규장 마감 뒤 기사로 AI가 묶어 진단한 것(extwhy.json). 지금 시세의
// 그 애프터마켓(정규장 날짜·시간외 구분)이고 지금 시간외 방향과 같을 때만 — 다음 날 프리마켓·새 정규장에선 안 보임
function extWhyOf(q) {
  const x = extOf(q), w = state.extwhy, qt = Date.parse(q && q.asOf);
  if (!x || marketOf(q) !== 'US' || !w || !w.items || w.sess !== x.session || !Number.isFinite(qt) || w.day !== marketYmd(qt, 'US')) return null;
  const it = w.items[q.code];
  return it && it.h && Math.sign(Number(it.pct) || 0) === Math.sign(x.changePct || 0) ? { text: String(it.h), at: Number(it.at) } : null;
}
// 정규장 움직임을 전한 마감 뒤 기사(115차) — 'Nvidia Stock (NVDA) Falls 5.9% as Chip Stocks Slide (Nov 24)'처럼 제목의 등락 숫자가 정규장 등락과 같고(0.15%p·5% 안,
// 'N%대'는 정수 부분) 시간외 등락과는 다르면 시간외 움직임의 이유가 아니다 — 11/25 엔비디아 애프터 -2.07%·스페이스X 프리 -2.15%('Falls 5.7% on Reports of a Tesla Merger (Nov 24)')의
// 이유로 떴다(10/27~11/25 시간외 줄에 이런 기사 11가지). 숫자가 시간외 등락과도 같거나 'after hours'·'premarket'·'시간외'처럼 시간외를 말하는 기사는 그대로
const EXT_WORD_RE = /after[\s-]?hours|pre[\s-]?market|overnight|extended[\s-]trading|late\s+trading|시간외|애프터마켓|프리마켓/i;
const MOVE_PCT_RE = /\b(?:ris(?:e|es|ing)|rose|fall(?:s|ing)?|fell|jump(?:s|ed)?|drop(?:s|ped)?|gain(?:s|ed)?|slid(?:e|es|ing)?|sink(?:s|ing)?|sank|surg(?:e|es|ed)|climb(?:s|ed)?|tumbl(?:e|es|ed)|plung(?:e|es|ed)|soar(?:s|ed)?|slip(?:s|ped)?|dip(?:s|ped)?|rebound(?:s|ed)?|declin(?:e|es|ed)|slump(?:s|ed)?|retreat(?:s|ed)?|up|down)\s+(?:by\s+|over\s+|nearly\s+|almost\s+|more\s+than\s+)?(\d+(?:\.\d+)?)%|(\d+(?:\.\d+)?)%\s?(대)?\s?(?:상승|하락|급등|급락|강세|약세|올라|오른|올랐|내려|내린|내렸|떨어|뛰었|빠졌)/i;
function regularMove(title, reg, ext) {
  const t = String(title ?? ''), m = t.match(MOVE_PCT_RE);
  if (!m || EXT_WORD_RE.test(t) || !Number.isFinite(reg) || !Number.isFinite(ext)) return false;
  const v = +(m[1] ?? m[2]), dae = !!m[3];
  const near = (p) => (dae ? Math.floor(Math.abs(p)) === v : Math.abs(v - Math.abs(p)) <= Math.max(0.15, Math.abs(p) * 0.05));
  return near(reg) && !near(ext);
}
// 시간외 움직임의 이유 — AI 애프터마켓 진단 → 정규장 마감 뒤 기사 중 시간외 방향과 같은 방향 기사(시세 안내·원인 아닌 기사·정규장 움직임 기사(115차) 빼고, pickReasonNews) → 없음. 미국 종목만
// 주가 예측·기술적 해설·나열·물음 같은 약한 제목도 시간외 이유로는 쓰지 않는다(127차 — 11/30 TSMC 프리 +3.53%의 이유가 'TSMC (TSM) Stock Price Prediction: Rebound meets resistance …'였다)
function extReason(q) {
  const a = extWhyOf(q);
  if (a) return { src: 'AI', label: 'AI 애프터마켓 진단(정규장 마감 뒤 기사로)', text: toneTail(a.text, extOf(q).changePct), at: a.at }; // 끝말은 지금 시간외 등락에(89차)
  const x = marketOf(q) === 'US' ? extOf(q) : null, qt = Date.parse(q && q.asOf), s = Math.sign((x && x.changePct) || 0);
  if (!x || !s || !Number.isFinite(qt)) return null;
  const names = reasonNames(q);
  const after = (state.news[q.code]?.items || []).filter((it) => it && it.title && Number.isFinite(it.pubMs) && it.pubMs >= qt && newsDir(it, names) === s && !regularMove(it.title, q.changePct, x.changePct) && !weakTitle(it.title));
  const n = pickReasonNews(after, x.changePct, '', (ms) => marketYmd(ms, 'US'), names);
  return n ? { src: '뉴스', label: '정규장 마감 뒤 기사', text: n.title, item: n } : null;
}
// 큰 소식(78차) — 봇이 약 3시간마다 AI로 묶은 내 종목들의 큰 이슈(themes.json). 소식 이름·한 줄 요약·관련 종목(누르면 그 카드로 — '한눈에'의 누르기와 같음)·
// 기사 링크. 36시간 넘었거나 비었으면 안 보임
// 147차(12/4 사용자 요청 — '이미 다 반영된 과거의 얘기가 그대로 보인다') — 지난 국내 장 마감(themeSince — 봇과 같음) 앞의 기사는 숨기고 남는 기사가 없는 소식은 뺀다
// (어제 장중 소식이 오늘 아침까지 남지 않게 · 봇이 못 묶었어도). 머리글에 기간('어제 15:30 장 마감 뒤')
const THEME_STALE_MS = 36 * 3600e3;
// 큰 소식 기사 기간의 시작 — 지금 이전의 마지막 국내 정규장 마감(평일 · 수능일 등은 krHours · 봇이 확인한 휴장일 closedKR은 건너뜀). scripts/sources.mjs themeSince와 같음
function themeSince(now, closedKR = '') {
  for (let k = 0; k < 10; k++) {
    const d = new Date(now + 9 * 3600e3 - k * 86400e3), w = d.getUTCDay();
    if (w === 0 || w === 6 || d.toISOString().slice(0, 10) === closedKR) continue;
    const day0 = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 9 * 3600e3, close = day0 + krHours(day0 + 12 * 3600e3)[1] * 60e3;
    if (close <= now) return close;
  }
  return now - 48 * 3600e3;
}
// 기간 이름(한국 시각) — '오늘 15:30'·'어제 15:30'·'12/4(금) 15:30'
function themeSinceLabel(since, now) {
  const day = (ms) => marketClock('Asia/Seoul', ms).day, d = new Date(since + 9 * 3600e3), hm = d.toISOString().slice(11, 16);
  if (day(since) === day(now)) return `오늘 ${hm}`;
  if (day(since) === day(now - 86400e3)) return `어제 ${hm}`;
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}(${'일월화수목금토'[d.getUTCDay()]}) ${hm}`;
}
// 큰 소식 호재·악재(169차 — 12/8 사용자 요청 '좋은 소식인지 나쁜 소식인지 모르겠다', 시안 A): 봇이 AI 판단으로 적은 tone(scripts/sources.mjs themeTone)을 소식 이름 앞에
// 카드 뉴스와 같은 칸으로 — 호재 빨강·악재 파랑·엇갈림 회색. 없거나 모르는 값이면 안 붙임
function themeToneTag(t) {
  const [cls, lab] = t === 'pos' ? ['pos', '호재'] : t === 'neg' ? ['neg', '악재'] : t === 'mixed' ? ['neutral', '엇갈림'] : [];
  return cls ? `<span class="tag ${cls} th-tone" title="AI가 기사 제목으로 판단 — 관련 내 종목에 좋은 소식이면 호재, 나쁜 소식이면 악재, 종목마다 다르거나 좋고 나쁜 면이 함께면 엇갈림">${lab}</span>` : '';
}
// 시장 일정 소식(187차 — 12/9 사용자 '왜 큰 소식에 곧 있을 미국 금리인상 같은건 없어? 영향력이 꽤 있는 소식이잖아', 시안 A '큰 소식 맨 앞 일정 칸'):
// 봇이 발표 36시간 전부터 12시간 뒤까지인 FOMC·CPI·고용·금통위마다 받아 둔 기사(macro.json — 180차 scripts/calendar.mjs macroEvents)를 큰 소식 맨 앞에 일정 칸으로.
// 관련 종목은 따로 없음(시장 전체) · 기간은 화면에서도 다시 봄(일정이 없으면 봇이 파일을 그대로 둠) · 발표 뒤엔 '발표됨'
const MACRO_BEFORE_MS = 36 * 3600e3, MACRO_AFTER_MS = 12 * 3600e3; // 봇 calendar.mjs와 같음
const MACRO_TIME_RE = /^((?:새벽|오전|오후|낮|저녁|밤)\s*\d{1,2}시(?:\s*\d{1,2}분)?쯤?)/;
// 발표 뒤엔 결과 기사만(192차, 12/10 사용자 '뭐야 연준금리인상 이미 한거야? 오늘 밤이라고 하지 않았나?') — 발행 시각이 발표 앞인 기사·예고 꼴 제목은 안 보임.
// 봇 scripts/sources.mjs의 MACRO_PRE_RE·macroHeadOk와 같은 규칙(자체 시험이 견줌) — 봇이 받기에 실패해 직전 기사를 그대로 둔 때에도
const MACRO_PRE_RE = /내일\s*(?:새벽|아침|밤)|오늘\s*밤|앞두고|앞둔|임박|D-\s?\d|관전\s*포인트|미리\s*보기|프리뷰|[가-힣]까(?=\s*(?:[?？!]|$|[\[(…]))|(?:FOMC|CPI|금통위|고용\s?(?:지표|보고서)|소비자\s?물가|금리\s?결정)\s*(?:결과\s*|발표\s*)*(?:대기|경계)|\bahead of\b|\bpreview\b|\bawaits?\b|\bwhat to (?:expect|watch)\b/i;
function macroHeadOk(title, ms, at, now) {
  if (!Number.isFinite(at) || now < at) return true;
  return Number.isFinite(ms) && ms >= at && !MACRO_PRE_RE.test(String(title ?? ''));
}
function macroItems(mac, now) {
  return (mac && Array.isArray(mac.items) ? mac.items : []).filter((e) => e && e.t && Number.isFinite(e.at) && now >= e.at - MACRO_BEFORE_MS && now < e.at + MACRO_AFTER_MS)
    .sort((a, b) => a.at - b.at);
}
// 발표 때(한국 시각) — '오늘(12/10 목) 새벽 4시'·'내일(12/10 목) 밤 10시 30분' · 시각 말은 봇이 적은 b의 앞머리(없으면 HH:MM)
function macroWhen(e, now) {
  const ymd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const kd = /^\d{8}$/.test(String(e.kd ?? '')) ? String(e.kd) : ymd(e.at);
  const day = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
  const rel = { '-1': '어제', 0: '오늘', 1: '내일', 2: '모레' }[Math.round((day(kd) - day(ymd(now))) / 864e5)];
  const d = new Date(day(kd)), md = `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${'일월화수목금토'[d.getUTCDay()]}`;
  const tm = (String(e.b ?? '').match(MACRO_TIME_RE) || [])[1] || new Date(e.at + 9 * 3600e3).toISOString().slice(11, 16);
  return `${rel ? `${rel}(${md})` : md} ${tm}`;
}
function macroHtml(list, now) {
  return list.map((e) => {
    const heads = (Array.isArray(e.heads) ? e.heads : []).filter((h) => h && h.t && h.link && macroHeadOk(h.t, h.ms, e.at, now));
    return `<div class="theme th-ev">
      <div class="th-title"><span class="tag neutral th-tone">일정</span>${esc(e.m === 'US' ? `미국 ${e.t}` : e.t)}</div>
      <div class="th-sum"><b>${esc(macroWhen(e, now))}</b> ${now >= e.at ? '발표됨' : '발표'} · 시장 전체에 걸리는 일정(관련 종목 따로 없음)</div>
      ${heads.length ? `<ul class="th-refs">${heads.map((r) => `<li>${extLink(r.link, r.t)} <span class="muted">${esc(srcName(r.src))}${r.ms ? `${r.src ? ' · ' : ''}${esc(newsTime({ pubMs: r.ms }))}` : ''}</span></li>`).join('')}</ul>` : ''}
    </div>`;
  }).join('');
}
function themesHtml(th, now = Date.now(), mac = state.macro) {
  const since = themeSince(now, state.data?.closed?.KR || '');
  const list = th && Array.isArray(th.items) && Number.isFinite(th.at) && now - th.at < THEME_STALE_MS
    ? th.items.filter((x) => x && x.title).map((x) => {
      const refs = Array.isArray(x.refs) ? x.refs : [], keep = refs.filter((r) => r && !(Number.isFinite(r.ms) && r.ms < since));
      return refs.length && !keep.length ? null : { ...x, refs: keep };
    }).filter(Boolean) : [];
  const evs = macroItems(mac, now); // 시장 일정 소식(187차) — 맨 앞 · 다른 큰 소식이 없어도 일정만으로
  if (!list.length && !evs.length) return '';
  const nameOf = (c) => ((state.data && state.data.quotes) || []).find((q) => q && q.code === c)?.name || c;
  const rows = list.map((x) => `<div class="theme">
      <div class="th-title">${themeToneTag(x.tone)}${esc(x.title)}</div>
      ${x.summary ? `<div class="th-sum">${esc(x.summary)}</div>` : ''}
      ${Array.isArray(x.codes) && x.codes.length ? `<div class="th-codes"><span class="muted">관련</span> ${x.codes.map((c) => `<button type="button" class="th-code" data-code="${esc(c)}">${esc(nameOf(c))}</button>`).join('<span class="muted"> · </span>')}</div>` : ''}
      ${Array.isArray(x.refs) && x.refs.length ? `<ul class="th-refs">${x.refs.map((r) => `<li>${extLink(r.link, r.t)} <span class="muted">${esc(srcName(r.src))}${r.ms ? `${r.src ? ' · ' : ''}${esc(newsTime({ pubMs: r.ms }))}` : ''}</span></li>`).join('')}</ul>` : ''}
    </div>`).join('');
  const head = list.length ? `${esc(themeSinceLabel(since, now))} 장 마감 뒤 · AI가 기사 제목으로 묶음 · ${esc(fmtAiTime(th.at))}` : '시장 일정 · 발표 36시간 전부터 12시간 뒤까지';
  return `<div class="themes"><div class="why-head">큰 소식 <span class="muted">${head}</span></div>${macroHtml(evs, now)}${rows}</div>`;
}
// ---------- 새로 들어온 소식(198차) ----------
// 12/10 사용자 요청('각 기업들을 클릭해서 보지않는 이상 실시간으로 새로 들어온 소식 중에 호재인 부분들을 확인하기 쉽지 않아..') — 시안 A(시장 칸 아래 따로 칸)를 고름.
// 봇이 기사마다 처음 들어온 시각(seen)을 적은 feed.json(3시간치 — sources.mjs newsFeed)과 공시(봇이 처음 본 시각 seen · 주요 공시만, 정정·첨부·결과보고서·자회사 공시 뺌)를
// 들어온 순으로. 처음엔 '호재'(카드와 같은 낱말 태그 중 시세 말이 아닌 낱말이 걸린 것 — 봇 feedTone) · 전체·악재·공시로 바꿔 보기(고른 것은 이 기기에 기억) ·
// PC 7줄·휴대폰 5줄(넘으면 '더 보기') · 30분 안에 들어온 것은 시각을 진하게 · 기사 시각이 들어온 시각보다 30분 넘게 앞이면 '기사 13:05'를 함께(검색에 늦게 잡힌 기사) ·
// 종목 이름을 누르면 그 카드로. feed.json이 아직 없으면(봇이 만들기 전) 칸을 숨긴다
const FEED_TABS = [['pos', '호재'], ['all', '전체'], ['neg', '악재'], ['dis', '공시']], FEED_TAB_KEY = 'stockdash.feedTab';
const FEED_WIN_MS = 3 * 3600e3, FEED_FRESH_MS = 30 * 60e3, FEED_LATE_MS = 30 * 60e3, FEED_SHOW = 7, FEED_SHOW_NARROW = 5;
try { const t = localStorage.getItem(FEED_TAB_KEY); if (FEED_TABS.some(([k]) => k === t)) state.feedTab = t; } catch {}
// names: 지금 내 종목(코드 → 이름) — 빠진 종목의 기사·공시는 뺀다
function feedRows(feed, disc, names, now) {
  const ok = (ms) => Number.isFinite(ms) && now - ms < FEED_WIN_MS && ms <= now + 600e3;
  const out = [], nos = new Set();
  for (const x of (feed && Array.isArray(feed.items) ? feed.items : [])) {
    if (!x || typeof x.title !== 'string' || !x.title || !ok(x.seen)) continue;
    const codes = (Array.isArray(x.codes) ? x.codes : []).filter((c) => names.has(c));
    if (!codes.length) continue;
    out.push({ kind: x.tone === 'pos' || x.tone === 'neg' ? x.tone : 'neu', ms: x.seen, pub: Number.isFinite(x.pubMs) ? x.pubMs : null, codes, t: x.title, link: x.link || '', src: srcName(x.source), kw: x.kw || '' });
  }
  for (const [code, v] of Object.entries(disc || {})) {
    if (!names.has(code)) continue;
    for (const d of (v && Array.isArray(v.items) ? v.items : [])) {
      if (!d || !d.key || !d.title || !d.no || nos.has(d.no) || !ok(d.seen) || MINOR_DISC_RE.test(d.title)) continue;
      nos.add(d.no);
      out.push({ kind: 'dis', ms: d.seen, pub: null, codes: [code], t: d.title, link: `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${d.no}`, src: 'DART', kw: '' });
    }
  }
  return out.sort((a, b) => b.ms - a.ms || (a.t < b.t ? -1 : a.t > b.t ? 1 : 0));
}
const FEED_NONE = { pos: '호재로 표시된 새 기사가', all: '새로 들어온 소식이', neg: '악재로 표시된 새 기사가', dis: '새로 올라온 주요 공시가' };
function feedRow(r, names, now) {
  const late = r.pub != null && r.ms - r.pub >= FEED_LATE_MS ? `<span class="fd-late">기사 ${esc(newsTime({ pubMs: r.pub }))}</span>` : '';
  const tag = r.kind === 'pos' ? `<span class="fd-tg up-c">호재${r.kw ? ` · ${esc(r.kw)}` : ''}</span>`
    : r.kind === 'neg' ? `<span class="fd-tg down-c">악재${r.kw ? ` · ${esc(r.kw)}` : ''}</span>` : r.kind === 'dis' ? '<span class="fd-tg dis">공시</span>' : '';
  const nm = r.codes.map((c) => `<button type="button" class="th-code" data-code="${esc(c)}">${esc(names.get(c) || c)}</button>`).join('<span class="muted">·</span>');
  return `<li class="fd-row${now - r.ms < FEED_FRESH_MS ? ' fresh' : ''}"><span class="fd-tm">${esc(newsTime({ pubMs: r.ms }))}</span><span class="fd-nm">${nm}</span>`
    + `<span class="fd-tt">${tag}<a href="${esc(safeUrl(r.link))}" target="_blank" rel="noopener noreferrer" title="${esc(r.t)}">${esc(r.t)}</a><span class="nsrc">${esc(r.src)}</span>${late}</span></li>`;
}
function feedHtml(rows, names, tab = 'pos', open = false, narrow = isNarrow(), now = Date.now()) {
  const of = (k) => (k === 'all' ? rows : rows.filter((r) => r.kind === k));
  const pick = of(tab), cap = narrow ? FEED_SHOW_NARROW : FEED_SHOW, show = open ? pick.length : cap;
  const seg = FEED_TABS.map(([k, l]) => `<button type="button" data-feed-tab="${k}" aria-pressed="${k === tab}">${l} ${of(k).length}</button>`).join('');
  const body = pick.length ? `<ul class="fd-list">${pick.slice(0, show).map((r) => feedRow(r, names, now)).join('')}</ul>`
    : `<p class="fd-none muted">최근 3시간 동안 ${FEED_NONE[tab] || FEED_NONE.all} 없어요.</p>`;
  const more = pick.length > cap ? `<button type="button" class="fd-more" data-feed-more="1">${open ? '접기' : `더 보기(${pick.length - cap}건)`}</button>` : '';
  return `<div class="feed-head"><h2 id="feedTitle">새로 들어온 소식</h2><span class="muted">내 종목 전체 · 최근 3시간 · 들어온 순</span>`
    + `<div class="seg" role="group" aria-label="새로 들어온 소식 고르기">${seg}</div></div>${body}${more}`;
}
function renderFeed(now = Date.now()) {
  const el = $('#feed');
  if (!el) return;
  if (!el._fdBound) { el._fdBound = true; el.addEventListener('click', feedClick); } // 누르기 — 처음 그릴 때 한 번
  if (!state.feed) { el.hidden = true; return; }
  const names = new Map(((state.data && state.data.quotes) || []).filter((q) => q && q.code).map((q) => [q.code, q.name || q.code]));
  el.innerHTML = feedHtml(feedRows(state.feed, state.disc, names, now), names, state.feedTab || 'pos', !!state.feedOpen, isNarrow(), now);
  el.hidden = false;
}
// 누르기 — 단추(호재·전체·악재·공시)·더 보기·종목 이름. renderFeed가 처음 그릴 때 한 번 붙인다(이 구역엔 불러올 때 도는 코드를 두지 않음)
function feedClick(e) {
  const t = e.target.closest('[data-feed-tab]');
  if (t) { state.feedTab = t.dataset.feedTab; state.feedOpen = false; try { localStorage.setItem(FEED_TAB_KEY, state.feedTab); } catch {} renderFeed(); return; }
  if (e.target.closest('[data-feed-more]')) { state.feedOpen = !state.feedOpen; renderFeed(); return; }
  const c = e.target.closest('[data-code]');
  if (c) goToCard(c.dataset.code);
}
// ---------- 새 공시·단독(153차) ----------
// 12/4 사용자 요청 — 시안 B('한눈에' 위 한 줄 띠)를 고름. AI가 '큰 소식'으로 묶기 전에 들어온 내 종목 주요 공시·'[단독]' 기사를 바로 보여 준다(큰 소식은 약 3시간마다·
// 아침엔 40분마다 묶어, 그 사이에 들어온 장 마감 뒤 공시·단독은 카드를 열어야 보였다). 기간은 큰 소식과 같고(지난 국내 장 마감 뒤 — themeSince), 그중 마지막으로 묶을 때
// AI에게 넘기지 않은 것만(themes.json firsts — 넘긴 것은 큰 소식에 나오거나 작은 일이라 빠짐 · firsts가 없던 예전 파일은 묶은 시각(at) 뒤의 것).
// 고르기는 봇 sources.mjs firstNews와 같음(텔레그램 '장 마감 뒤 새 소식'): 공시는 봇이 처음 본 시각·주요 공시만(정정·첨부·결과보고서·자회사 공시 뺌), 기사는 '[단독]'만
// (원 가격·상한가 든 시세 글·사회공헌·시세 안내 뺌), 같은 제목은 하나로. 새것부터 PC 5건·휴대폰 3건(넘으면 '외 N건'), 30분 안에 들어온 것은 시각을 진하게
const EXCL_RE = /\[단독\]/, EXCL_PRICE_RE = /\d[\d,.]*\s*(?:만\s*)?(?:\d[\d,.]*\s*)?원|[상하]한가/;
const NW_SHOW = 5, NW_SHOW_NARROW = 3, NW_FRESH_MS = 30 * 60e3;
function firstNews(items, news, disc, from, now) {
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
function newWireHtml(ms = Date.now(), narrow = isNarrow()) {
  const since = themeSince(ms, state.data?.closed?.KR || ''), th = state.themes;
  const at = th && Number.isFinite(th.at) ? th.at : 0, firsts = th && Array.isArray(th.firsts) ? new Set(th.firsts) : null;
  const list = firstNews((state.data && state.data.quotes) || [], state.news, state.disc, since, ms)
    .filter((x) => (firsts ? !firsts.has(x.id) : x.ms > at)).sort((a, b) => b.ms - a.ms);
  if (!list.length) return '';
  const show = narrow ? NW_SHOW_NARROW : NW_SHOW;
  const items = list.slice(0, show).map((x) => `<span class="it${ms - x.ms < NW_FRESH_MS ? ' fresh' : ''}"><span class="tm">${esc(newsTime({ pubMs: x.ms }))}</span>${extLink(x.link, x.t)}<span class="nsrc">${esc(srcName(x.src))}</span></span>`).join('<span class="sep">·</span>');
  return `<div class="nw"><span class="lab">새 공시·단독<span class="muted">큰 소식에 묶기 전</span></span>${items}${list.length > show ? `<span class="nw-more muted">외 ${list.length - show}건</span>` : ''}</div>`;
}
// ---------- 아침 흐름(122차) ----------
// 11/27 사용자 요청 — 아침 단타에 '오르고 있는 게 어떤 건지'를 한 표로(시안 A '표'를 고름). 평일 08:00~10:00(늦게 여는 날은 09:00~11:00)에만 '한눈에' 제목 아래:
// 국내 첫 체결 뒤엔 지금 등락 순으로 시가 대비·고가 대비(지금이 고가면 '고가' — 치솟았다 밀린 종목이 보인다), 첫 체결 전(9시 전)엔 넥스트레이드 프리마켓 등락 순으로
// 프리 가격·거래량(오늘 체결된 프리마켓 값만 — 밤사이 남은 애프터마켓·지난날 값은 아님). 처음엔 PC 8줄·휴대폰 5줄. 이 시간엔 봇이 1분마다 국내 시세를 올린다(121차).
// 화면에 없던 값(시가·고가 대비, 프리마켓 순위)을 보여 준다 — 등락 칸과 같은 정보를 다시 늘어놓지 않게
const AM_SHOW = 8, AM_SHOW_NARROW = 5;
const amWindow = (ms) => { const c = marketClock('Asia/Seoul', ms), late = krHours(ms)[0] - 9 * 60; return !c.weekend && c.min >= 8 * 60 + late && c.min < 10 * 60 + late; };
const amNum = (v) => Number(String(v ?? '').replace(/,/g, ''));
const amP1 = (v) => `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`;
const amVol = (v) => (v >= 1e4 ? `${(v / 1e4).toFixed(v >= 1e5 ? 0 : 1)}만주` : `${v.toLocaleString('ko-KR')}주`);
// 128차(11/30 사용자 요청 — 시안 A '칸 더하기' + 강조 시안 2 '색'): 첫 체결 뒤 표에 '고가 시각'(봇 quotes.json hiAt — 오늘 고가를 처음 찍은 때)과
// '평소 거래량'(오늘 지금까지 거래량 ÷ 최근 20거래일 하루 평균 — 봇 history.json vol20)을 더하고, 평소 하루치의 절반 넘게 거래한 종목은 줄을 옅은 노랑으로 칠해
// 아래쪽이어도 접지 않는다(거래가 몰렸다는 사실 — 오르내림 예측 아님). 휴대폰은 칸이 좁아 '시가 대비'를 뺀다
const AM_HOT = 50;
const amVr = (q) => { const v = state.hist && state.hist[q.code] && state.hist[q.code].vol20; return v > 0 && q.volume > 0 ? (q.volume / v) * 100 : NaN; };
function amRows(list, ms) {
  const kr = (list || []).filter((q) => q && q.ok && marketOf(q) === 'KR');
  const open = kr.filter((q) => q.marketStatus === 'OPEN' && q.open > 0 && q.high > 0 && Number.isFinite(q.price) && Number.isFinite(q.changePct))
    .map((q) => ({ q, pct: q.changePct, fromOpen: (q.price / q.open - 1) * 100, fromHigh: (q.price / q.high - 1) * 100, at: Date.parse(q.asOf), hiAt: Number(q.hiAt), vr: amVr(q) }))
    .sort((a, b) => b.pct - a.pct);
  if (open.length) return { phase: 'open', rows: open, total: kr.length };
  const today = marketClock('Asia/Seoul', ms).day;
  const pre = kr.map((q) => ({ q, o: q.over, at: Date.parse(q.over && q.over.localTradedAt) }))
    .filter(({ o, at }) => o && o.tradingSessionType === 'PRE_MARKET' && amNum(o.accumulatedTradingVolumeRaw) > 0 && Number.isFinite(at) && marketClock('Asia/Seoul', at).day === today)
    .map(({ q, o, at }) => ({ q, pct: amNum(o.fluctuationsRatio), price: amNum(o.overPrice), vol: amNum(o.accumulatedTradingVolumeRaw), at }))
    .filter((r) => Number.isFinite(r.pct)).sort((x, y) => y.pct - x.pct);
  return pre.length ? { phase: 'pre', rows: pre, total: kr.length } : null;
}
function amHtml(groups, ms = Date.now(), narrow = isNarrow()) {
  if (!amWindow(ms)) return '';
  const g = (groups || []).find((x) => x && x.g && x.g.key === 'KR');
  const r = g ? amRows(g.list, ms) : null;
  if (!r) return '';
  const show = narrow ? AM_SHOW_NARROW : AM_SHOW, all = !!state.amAll;
  const last = Math.max(...r.rows.map((x) => x.at).filter(Number.isFinite));
  const t = Number.isFinite(last) ? hmKst(new Date(last).toISOString()) : '';
  const pre = r.phase === 'pre';
  const hot = (x) => !pre && x.vr >= AM_HOT; // 거래가 몰린 종목(128차) — 옅은 노랑, 접지 않음
  const hide = (x, i) => i >= show && !all && !hot(x);
  const row = (x, i, cells) => `<tr data-code="${esc(x.q.code)}"${hide(x, i) ? ' class="more"' : hot(x) ? ' class="hot"' : ''}><td class="nm">${esc(x.q.name)}</td>${cells}</tr>`;
  const head = pre ? '<th>프리 등락</th><th class="c-px">프리 가격</th><th>거래량</th>' : `<th>지금</th>${narrow ? '' : '<th>시가 대비</th>'}<th>고가 대비</th><th>고가 시각</th><th>평소 거래량</th>`;
  const vr = (x) => (!Number.isFinite(x.vr) ? '<span class="dim">—</span>' : hot(x) ? `<b>${Math.round(x.vr)}%</b>` : `${Math.round(x.vr)}%`);
  const body = r.rows.map((x, i) => row(x, i, pre
    ? `<td class="pc ${dirClass(x.pct)}-c">${fmtPct(x.pct)}</td><td class="dim c-px">${Math.round(x.price).toLocaleString('ko-KR')}원</td><td class="dim">${amVol(x.vol)}</td>`
    : `<td class="pc ${dirClass(x.pct)}-c">${fmtPct(x.pct)}</td>${narrow ? '' : `<td class="${dirClass(x.fromOpen)}-c">${amP1(x.fromOpen)}</td>`}<td class="dim">${x.fromHigh > -0.05 ? '고가' : amP1(x.fromHigh)}</td><td class="dim">${x.hiAt > 0 ? esc(hmKst(new Date(x.hiAt).toISOString())) : '—'}</td><td class="vr">${vr(x)}</td>`)).join('');
  const hidden = r.rows.filter(hide).length, nHot = r.rows.filter(hot).length;
  const more = hidden ? `<button type="button" class="why-more" data-am="all">${hidden}종목 더 보기<svg class="ic" aria-hidden="true"><use href="#i-chev"/></svg></button>` : '';
  const note = pre ? `넥스트레이드 프리마켓 · 1분마다 · 체결 ${r.rows.length}/${r.total}종목` : `1분마다 · ${Math.floor(krHours(ms)[0] / 60) + 1}시까지만`;
  const cols = pre ? '<col class="c-nm"><col><col><col>' : narrow ? '<col style="width:26%"><col style="width:21%"><col style="width:17%"><col style="width:16%"><col style="width:20%">' : '<col class="c-nm"><col><col><col><col><col>';
  const foot = pre ? '' : `<p class="am-note"><span class="am-key"><i class="am-swatch"></i>거래가 몰린 종목 ${nHot ? `${nHot}개` : '없음'}</span> — 거래량이 벌써 평소 하루치의 절반을 넘음(오르내림 예측 아님)<br>고가 시각 — 오늘 고가를 처음 찍은 때 · 평소 거래량 — 오늘 지금까지 ÷ 최근 20거래일 하루 평균</p>`;
  return `<div class="am"><div class="am-head">아침 흐름 <span class="muted">${t ? `${esc(t)} · ` : ''}${note}</span></div>
    <table class="am-t"><colgroup>${cols}</colgroup><thead><tr><th>종목</th>${head}</tr></thead><tbody>${body}</tbody></table>${more}${foot}</div>`;
}
// ---------- 간밤 미국(141차) ----------
// 12/4 사용자 요청 — 간밤 미국에서 어느 업종이 왜 크게 움직였는지 아침에 한눈에(12/3 미국 보안주 급등·비트코인 급락을 대시보드에서 못 봤다 — 시안 A '표', 아침 10시까지).
// 봇이 국내 평일 06:10~10:00에 받은 업종 대표 ETF의 지난 미국 정규장 등락(overnight.json)을 크게 움직인 순으로 — ±3% 넘으면 굵게, 내 종목은 그 업종에 드는 지금 보유 종목
// (누르면 그 카드로), 아래에 '뉴욕증시 마감' 정리 기사. 오늘 받은 것만, 평일 06:00~10:00(늦게 여는 날은 그만큼 늦게까지)에만 '한눈에' 위에 · 오르내림 예측 아님
// 194차 — 봇의 미국 장 마감 정리(usclose.json — 장 마감 20분 뒤쯤 AI 한 번)가 이 칸의 장(nx.session, 뉴욕 날짜)과 같으면 머리 아래 'AI 핵심' 한 줄(미국 증시가 왜
// 올랐·내렸는지), 기사 자리엔 AI가 고른 '중요한 소식'(기사와 왜 중요한지) — 정리 전·다른 장 것이면 예전대로 '간밤 기사'
const NX_SHOW = 5, NX_SHOW_NARROW = 4, NX_BIG = 3;
const NX_WD = ['일', '월', '화', '수', '목', '금', '토'];
const nxWindow = (ms) => { const c = marketClock('Asia/Seoul', ms), late = krHours(ms)[0] - 9 * 60; return !c.weekend && c.min >= 6 * 60 && c.min < 10 * 60 + late; };
// 내 종목 오늘 등락(179차, 12/9 사용자 — '간밤 미국 보고 보안주 오를 줄 알았더니 아니네?', 시안 A '이름 옆 오늘 등락'): 업종 대표 ETF의 간밤 등락만 보여 오늘 내 종목이
// 실제로 어떤지는 칸만 봐서 알 수 없었다(12/9 사이버보안 CIBR +4.55%인데 샌즈랩은 09:01 +4.99% 뒤 10:30 -1.19%). 이름 옆에 '한눈에' 칸과 같은 숫자(소수 둘째 자리) —
// 정규장이 열렸으면 오늘 등락(첫 체결 전은 비움 · 매매 정지는 멈추기 직전 값), 개장 전엔 넥스트레이드 프리마켓(오늘 체결된 것만 — nxtPreOf), '장 마감' 상태(휴장일·이른 아침의
// 전날 값)와 오늘 시세가 아닌 것은 비운다
const nxToday = (q, ms) => {
  const isToday = (t) => Number.isFinite(t) && marketClock('Asia/Seoul', t).day === marketClock('Asia/Seoul', ms).day;
  if (!q || !q.ok) return null;
  if (q.marketStatus === 'PREOPEN') { const x = nxtPreOf(q); return x && isToday(x.at) ? x.changePct : null; }
  return q.marketStatus === 'OPEN' && !pendingOf(q) && Number.isFinite(q.changePct) && isToday(Date.parse(q.asOf)) ? q.changePct : null;
};
// 지난 연동 기록(189차, 12/9 사용자 '2~5번 다 해줘' — 5번): 업종 대표 ETF가 간밤 ±2% 넘게 움직인 줄에만 내 종목 아래 작은 글로 — 봇이 최근 6개월 일봉으로 센
// 'ETF가 같은 쪽으로 ±2% 넘게 움직인 날 수'와 '그다음 국내 거래일에 함께 움직인 날 수'(overnight.json co · 그런 날이 3번 이상 있었던 종목만 · 날짜로 읽히는 '7/11' 대신 'N번').
// 보이는 종목(최대 3·5개)만 · 한국 증시(EWY) 줄은 코스피 · 지난 기록일 뿐 예측 아님
const CO_MIN = 3;
function coLine(nx, s, codes, nameOf) {
  const th = Number(nx.coTh), c = nx.co && nx.co[s.etf];
  if (!c || !(Math.abs(s.pct) >= th)) return '';
  const up = s.pct > 0, w = up ? '오른' : '내린';
  const l = codes.map((k) => {
    const a = Array.isArray(c[k]) ? c[k] : null, m = a && Number(up ? a[0] : a[2]), n = a && Number(up ? a[1] : a[3]);
    return a && n >= CO_MIN && Number.isFinite(m) ? { k, m, n, from: /^\d{8}$/.test(String(a[4])) ? String(a[4]) : '' } : null;
  }).filter(Boolean);
  if (!l.length) return '';
  const one = l.every((x) => x.n === l[0].n), from = l.map((x) => x.from).filter(Boolean).sort()[0];
  return `<div class="nx-co">${esc(s.etf)} ${up ? '+' : '−'}${th}% 넘게 ${w} 날${one ? ` ${l[0].n}번` : ''} · 다음 국내 거래일에 함께 ${w} 날 — ${l.map((x) => `${esc(nameOf(x.k))} ${one ? '' : `${x.n}번 중 `}${x.m}번`).join(' · ')}${from ? ` <span class="dim">(${+from.slice(4, 6)}/${+from.slice(6, 8)}부터)</span>` : ''}</div>`;
}
function overnightHtml(nx, ms = Date.now(), narrow = isNarrow()) {
  if (!nx || !Array.isArray(nx.sectors) || !Number.isFinite(nx.at) || !nxWindow(ms)) return '';
  if (marketClock('Asia/Seoul', nx.at).day !== marketClock('Asia/Seoul', ms).day) return ''; // 오늘 아침에 받은 것만
  const rows = nx.sectors.filter((s) => s && s.name && Number.isFinite(s.pct)).sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct));
  if (!rows.length) return '';
  const held = new Map(((state.data && state.data.quotes) || []).filter((q) => q && q.code).map((q) => [q.code, q]));
  const p1 = (v) => `${v > 0 ? '+' : v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}%`;
  const max = narrow ? 3 : 5;
  const mine = (s) => {
    const l = (Array.isArray(s.codes) ? s.codes : []).filter((c) => held.has(c));
    if (!l.length) return '<span class="dim">—</span>';
    // 이름과 오늘 등락은 한 덩이로(줄바꿈이 둘 사이에 안 생기게 — .nx-one, 덩이째 다음 줄로 · 칸보다 긴 덩이만 그 안에서 줄바꿈 195차) · 가운뎃점은 앞 덩이 안에 넣어
    // 줄 앞에 혼자 오지 않게(195차 — 덩이가 inline-block이라 덩이 밖의 &nbsp;·로는 덩이 뒤에서 줄이 바뀌어 '·'만 한 줄에 남았다)
    const sh = l.slice(0, max);
    return sh.map((c, i) => { const q = held.get(c), v = nxToday(q, ms); return `<span class="nx-one"><button type="button" class="th-code" data-code="${esc(c)}">${esc(q.name || c)}</button>${v == null ? '' : `<span class="nx-td ${dirClass(v)}-c">${fmtPct(v)}</span>`}${i < sh.length - 1 ? '<span class="dim">&nbsp;·</span>' : ''}</span>`; }).join(' ') + (l.length > max ? ` <span class="dim">외 ${l.length - max}</span>` : '')
      + coLine(nx, s, l.slice(0, max), (c) => held.get(c).name || c);
  };
  // 한국 증시(EWY, 189차) 줄은 업종과 따로 맨 위에 늘(더 보기에 안 숨김) — 오른쪽은 오늘 코스피 등락(정규장이 열린 뒤만 · 개장 전 예상 지수·전날 값은 숫자 없이)
  const kx = ((state.market && state.market.indices) || []).find((i) => i && i.symbol === '^KS11');
  const k = kx && kx.marketStatus === 'OPEN' && Number.isFinite(kx.changePct) ? kx.changePct : null;
  const krCell = (s) => `<span class="nx-one">코스피${k == null ? '' : `<span class="nx-td ${dirClass(k)}-c">${fmtPct(k)}</span>`}</span>${coLine(nx, s, ['KOSPI'], () => '코스피')}`;
  const show = narrow ? NX_SHOW_NARROW : NX_SHOW, all = !!state.nxAll;
  const krRows = rows.filter((s) => s.kr), secs = rows.filter((s) => !s.kr);
  const row = (s, more) => `<tr${more ? ' class="more"' : ''}><td class="sec">${esc(s.name)}<small>${esc(s.etf || '')}${s.sub ? ` · ${esc(s.sub)}` : ''}</small></td><td class="pc ${dirClass(s.pct)}-c">${Math.abs(s.pct) >= NX_BIG ? `<b>${p1(s.pct)}</b>` : p1(s.pct)}</td><td class="my">${s.kr ? krCell(s) : mine(s)}</td></tr>`;
  const body = krRows.map((s) => row(s, false)).join('') + secs.map((s, i) => row(s, i >= show && !all)).join('');
  const hasCo = body.includes('class="nx-co"');
  const hidden = all ? 0 : Math.max(0, secs.length - show);
  const more = hidden ? `<button type="button" class="why-more" data-nx="all">${hidden}업종 더 보기<svg class="ic" aria-hidden="true"><use href="#i-chev"/></svg></button>` : '';
  const sd = /^\d{8}$/.test(String(nx.session || '')) ? String(nx.session) : '';
  const day = sd ? `${+sd.slice(4, 6)}/${+sd.slice(6, 8)}(${NX_WD[new Date(Date.UTC(+sd.slice(0, 4), +sd.slice(4, 6) - 1, +sd.slice(6, 8))).getUTCDay()]}) 마감 · ` : '';
  const news = (Array.isArray(nx.news) ? nx.news : []).filter((n) => n && n.t).slice(0, 3)
    .map((n) => `<li>${extLink(n.link, n.t)} <span class="muted">${esc(srcName(n.src))}${Number.isFinite(n.ms) ? `${n.src ? ' · ' : ''}${esc(newsTime({ pubMs: n.ms }))}` : ''}</span></li>`).join('');
  const u = state.usclose && state.usclose.summary && sd && state.usclose.day === sd ? state.usclose : null;
  const aiTop = u ? `<div class="nx-ai"><span class="ai-badge">AI 핵심</span>${esc(plainEnd(u.summary))}${fmtAiTime(u.at) ? ` <span class="ai-at">${esc(fmtAiTime(u.at))} 분석</span>` : ''}</div>` : '';
  const picks = u && Array.isArray(u.items) ? u.items.filter((n) => n && n.t).slice(0, 3)
    .map((n) => `<li>${extLink(n.link, n.t)}${n.why ? ` <span class="ai-why">— ${esc(n.why)}</span>` : ''} <span class="muted">${esc(srcName(n.src))}${Number.isFinite(n.ms) ? `${n.src ? ' · ' : ''}${esc(newsTime({ pubMs: n.ms }))}` : ''}</span></li>`).join('') : '';
  return `<div class="nx"><div class="nx-head">간밤 미국 <span class="muted">${day}업종 대표 ETF 등락 · 아침 ${Math.floor(krHours(ms)[0] / 60) + 1}시까지</span></div>${aiTop}
    <table class="nx-t"><thead><tr><th>업종</th><th class="pc">간밤</th><th>내 종목 · 오늘</th></tr></thead><tbody>${body}</tbody></table>${more}${picks ? `
    <div class="nx-news"><span class="nx-lab">중요한 소식</span><ul>${picks}</ul></div>` : news ? `
    <div class="nx-news"><span class="nx-lab">간밤 기사</span><ul>${news}</ul></div>` : ''}
    <p class="am-note">±${NX_BIG}% 넘게 움직인 업종은 굵게 · 내 종목은 그 업종에 드는 보유 종목, 옆 숫자는 오늘 국내 등락(${Math.floor(krHours(ms)[0] / 60)}시 전엔 넥스트레이드 프리마켓에서 체결된 종목만)${krRows.length ? ' · 한국 증시(EWY)는 미국에 상장된 한국 주식 ETF라 원/달러 움직임도 섞여 있고, 옆은 오늘 코스피' : ''}${hasCo ? ' · 작은 글은 최근 6개월 일봉으로 센 지난 기록' : ''} · 간밤 미국 등락${hasCo ? '도 지난 기록도' : '은'} 오늘 국내 종목의 오르내림 예측이 아니에요</p></div>`;
}
function renderBoard(groups, closed, measures) {
  const el = $('#board');
  if (!el) return;
  const byPct = (a, b) => tileRank(b) - tileRank(a) || 0;
  const mkts = groups.map(({ g, list }) => {
    const { valid, up, down, t, stale, status, et } = groupInfo(g, list, closed);
    const avg = avgPct(valid), bench = benchOf(g.key, state.market?.indices, valid), note = boardNote(g.key, valid);
    const meas = g.key === 'KR' ? measuresOf(measures, valid) : [];
    const sched = mktSched(state.cal && state.cal.events, g.key); // 오늘·내일 시장 일정(84차)
    // 개장 전엔 평균이 없어도(모두 개장 전) 예상 지수는 보인다(79차)
    const cmp = avg == null && !bench.length ? '' : `<span class="bm-avg" title="내 종목 등락률의 단순 평균(종목마다 같은 무게) — 같은 시장 지수와 비교">${avg == null ? '' : `평균 <b class="${dirClass(avg)}-c">${fmtPct(avg)}</b>`}`
      + `${bench.map((b) => `<span class="bm-idx"${b.exp ? ` title="${EST_TIP}"` : ''}>${esc(b.name)}${b.exp ? ' <span class="est">예상</span>' : ''} <b class="${dirClass(b.pct)}-c">${fmtPct(b.pct)}</b></span>`).join('')}</span>`;
    return `<div class="bm" style="--n:${list.length}">
      <div class="bm-head"><span class="bm-title">${esc(g.label)}</span>
        ${valid.length && !valid.every(preOf) ? `<span class="mgroup-updown"><b class="up-c">▲ ${up}</b> <b class="down-c">▼ ${down}</b></span>` : ''}${cmp}
        <span class="bm-status${stale ? ' stale' : ''}"${stale ? ` title="${STALE_TIP}"` : ''}>${status}${t ? ` · ${t}` : ''}${et ? ` · ${et}` : ''}</span></div>
      ${meas.length ? `<p class="bm-meas"><span>오늘 시장 조치</span>${meas.map((x) => `<b class="mc-${x.cls}" title="${esc(x.tip)}">${esc(x.text)}</b>`).join('')}</p>` : ''}${note ? `<p class="bm-note">${esc(note)}</p>` : ''}${sched.length ? `<p class="bm-sched"><span>시장 일정</span>${sched.map((x) => `<a href="./calendar.html?d=${esc(x.d)}"${x.past ? ' class="past" title="발표 시각이 지남"' : ''}>${esc(x.text)}</a>`).join('')}</p>` : ''}${holdSumHtml(list)}<div class="tiles">${[...list].sort(byPct).map(tileHtml).join('')}</div>
    </div>`;
  }).join('');
  // 왜 움직였나 — 시장 순서(국내 → 해외)대로, 그 안에서 많이 움직인 종목부터 · 미국은 애프터·프리마켓 줄도(85차, whyMovers)
  const movers = whyMovers(groups);
  const show = isNarrow() ? 4 : WHY_SHOW; // 휴대폰은 처음에 4줄
  const rows = movers.map(({ q, x }, i) => {
    const p = x ? x.changePct : q.changePct;
    return `<button type="button" class="why-row${i >= show && !state.whyAll ? ' more' : ''}" data-code="${esc(q.code)}">
      <span class="w-pct ${dirClass(p)}-c">${p > 0 ? '▲' : '▼'} ${Math.abs(p).toFixed(2)}%</span>
      <span class="w-nm">${esc(q.name)}</span>
      <span class="w-txt">${x ? extWhyCell(q, x) : whyCell(q, vsMarket(q, state.market?.indices))}</span>
    </button>`;
  }).join('');
  const more = movers.length > show && !state.whyAll ? `<button type="button" class="why-more" data-why="all">${movers.length - show}줄 더 보기<svg class="ic" aria-hidden="true"><use href="#i-chev"/></svg></button>` : '';
  el.innerHTML = `${overnightHtml(state.overnight)}${newWireHtml()}<div class="board-head"><h2 id="boardTitle">오늘 내 종목 한눈에</h2>
      <span class="board-hint">진한 색일수록 크게 움직임 · 누르면 그 종목 카드로</span></div>${amHtml(groups)}
    <div class="board-mkts">${mkts}</div>
    <div class="why">
      <div class="why-head">왜 움직였나 <span class="muted">±${WHY_MIN}% 이상 · 많이 움직인 순</span></div>
      ${rows || `<div class="why-none muted">오늘은 ±${WHY_MIN}% 넘게 움직인 종목이 없어요.</div>`}${more}
    </div>${themesHtml(state.themes)}`;
  el.hidden = false;
}

// 카드로 이동 + 잠깐 강조(어느 카드인지 바로 보이게)
const scrollMode = () => (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
function goToCard(code) {
  const card = document.getElementById('card-' + cssId(code));
  if (!card) return;
  card.scrollIntoView({ behavior: scrollMode(), block: 'start' });
  card.classList.remove('flash');
  void card.offsetWidth; // 연달아 눌러도 강조 애니메이션이 다시 시작되게
  card.classList.add('flash');
  clearTimeout(card._flashT);
  card._flashT = setTimeout(() => card.classList.remove('flash'), 1800);
}
$('#board')?.addEventListener('click', (e) => {
  if (e.target.closest('[data-why="all"]')) { state.whyAll = true; renderQuotes(); return; }
  if (e.target.closest('[data-am="all"]')) { state.amAll = true; renderQuotes(); return; }
  if (e.target.closest('[data-nx="all"]')) { state.nxAll = true; renderQuotes(); return; }
  const b = e.target.closest('[data-code]');
  if (b) goToCard(b.dataset.code);
});

// ---------- 카드 순서 (내 순서 / 등락 큰 순) — 이 기기에 기억 ----------
const SORT_KEY = 'stockdash.sort';
try { const s = localStorage.getItem(SORT_KEY); if (s === 'mine' || s === 'move') state.sort = s; } catch {}
function syncSortButtons() {
  document.querySelectorAll('.seg [data-sort]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.sort === state.sort)));
}
document.querySelectorAll('.seg [data-sort]').forEach((b) => b.addEventListener('click', () => {
  if (state.sort === b.dataset.sort) return;
  state.sort = b.dataset.sort;
  syncSortButtons();
  try { localStorage.setItem(SORT_KEY, state.sort); } catch {}
  renderQuotes();
}));
syncSortButtons();

// ---------- 카드 보기 (자세히 / 간단히) — 이 기기에 기억 ----------
// 종목이 많으면(30개 이상) 카드가 길어 휴대폰에서 스크롤이 매우 길다. '간단히'는 시세·AI 분석·수급만 남긴다
// (차트·예측·기간 수익률·고저·공시·뉴스는 숨김 — 공시·이유는 위 '한눈에'에 있다). 다시 받지 않고 보이기만 바꾼다.
const VIEW_KEY = 'stockdash.view';
try { const v = localStorage.getItem(VIEW_KEY); if (v === 'full' || v === 'compact') state.view = v; } catch {}
function applyView() {
  $('#grid')?.classList.toggle('compact', state.view === 'compact');
  document.querySelectorAll('.seg [data-view]').forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.view === state.view)));
}
document.querySelectorAll('.seg [data-view]').forEach((b) => b.addEventListener('click', () => {
  if (state.view === b.dataset.view) return;
  state.view = b.dataset.view;
  applyView();
  try { localStorage.setItem(VIEW_KEY, state.view); } catch {}
  if (state.view === 'full') redrawCharts(); // 숨겨진 채 그려진 차트를 실제 크기로
  if (window.syncJump) window.syncJump();
}));
applyView();

// 카드 렌더가 예기치 못한 데이터로 실패했을 때 보여줄 최소 안전 카드.
function errCard(q) {
  const name = esc((q && (q.name || q.code)) || '종목');
  return `<div class="stock"${q && q.code ? ` id="card-${cssId(q.code)}"` : ''}><div class="stock-head"><div class="nm">${name}</div></div>
    <div class="err">표시 중 오류가 발생했습니다.</div></div>`;
}

// 분석에 쓴 입력 — 미국 종목은 수급이 없고, 공시는 분석 당시 입력(sig)에 공시 접수번호가 있을 때만
// AI가 참고한 것 — 시장 흐름(같은 시장 지수·그날 시장 조치, 30차)을 함께 넘겼으면 앞에 '시장'
function basisOf(q, data) {
  const mk = data && data.mkt ? '시장·' : '';
  if (marketOf(q) === 'US') return `${mk}뉴스·추세`;
  return mk + (String(data?.sig || '').includes('|d:') ? '뉴스·공시·수급·추세' : '뉴스·수급·추세');
}

// ---------- 지난 급등락 (봇이 ±2% 넘게 움직인 날마다 남긴 등락·이유) ----------
const MOVE_SRC = { ai: 'AI', disc: '공시', news: '뉴스' };
// 같은 시장 지수 대비 — 0에 가까우면 시장 전체와 비슷하게 움직인 것
function vsRow(q) {
  const v = vsMarket(q, state.market?.indices);
  if (!v) return '';
  return `<div class="vs-row" title="같은 날 ${esc(v.name)} 등락(${fmtPct(v.pct)})을 뺀 값 — 0에 가까우면 시장 전체와 비슷하게 움직인 것">`
    + `${esc(v.name)} ${fmtPct(v.pct)} 대비 <b class="${dirClass(v.diff)}-c">${fmtPctP(v.diff)}</b>${v.follows ? ' <span class="src mkt">시장 따라</span>' : ''}</div>`;
}
// 다음 일정 한 줄 — 누르면 그 종목·그날로 달력이 열린다(간단히 보기에서도 보임)
const WEEKDAY = '일월화수목금토';
function schedRow(q) {
  const s = nextSchedule(state.cal && state.cal.events, q.code, marketYmd(Date.now(), marketOf(q)));
  if (!s) return '';
  const md = `${+s.d.slice(4, 6)}/${+s.d.slice(6, 8)}(${WEEKDAY[new Date(ymdUtc(s.d)).getUTCDay()]})`;
  return `<div class="sched-row"><span class="sched-k">다음 일정</span>`
    + `<a href="./calendar.html?code=${encodeURIComponent(q.code)}&amp;d=${s.d}">${md} ${s.items.map((x) => `<span class="sched-it">${esc(x)}</span>`).join(' · ')}</a>`
    + `<b class="sched-dd">${s.dd === 0 ? '오늘' : `D-${s.dd}`}</b>${s.more ? `<span class="sched-more">외 ${s.more}건</span>` : ''}</div>`;
}
function renderMoves(q, list) {
  const el = document.getElementById('moves-' + cssId(q.code));
  if (!el) return;
  const rows = pastMoves(q, list);
  if (!rows.length) { el.hidden = true; el.innerHTML = ''; return; }
  el.innerHTML = `<div class="news-head"><span>지난 급등락</span><span class="disc-src">±2% 넘게 움직인 날 · 그날의 이유</span></div>`
    + rows.map((x) => `<div class="news-item mv-item"><span class="mv-d">${+x.d.slice(4, 6)}/${+x.d.slice(6, 8)}</span>`
      + `<span class="mv-p ${dirClass(x.p)}-c">${x.p > 0 ? '▲' : '▼'} ${Math.abs(x.p).toFixed(2)}%</span>`
      + `<span class="mv-r">${x.r ? (x.s === 'mkt' ? `<span class="muted">${esc(x.r)}</span>` : `${MOVE_SRC[x.s] ? `<span class="src">${MOVE_SRC[x.s]}</span>` : ''}${esc(x.s === 'ai' ? calmEnd(x.r, x.p) : x.r)}`) : '<span class="muted">이유 기록 없음</span>'}</span></div>`).join('');
  el.hidden = false;
}

// ---------- 최근 공시(국내 종목, OpenDART 인증키가 있을 때만 데이터가 있음) ----------
// 주가에 영향이 큰 종류(실적·계약·증자 등)는 강조, '위험'(횡령·거래정지 등)은 빨강, 오늘 접수분은 '오늘'
const DART_VIEW = 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=';
const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
function renderDisc(q, data) {
  const el = document.getElementById('disc-' + cssId(q.code));
  if (!el) return;
  const items = (data && Array.isArray(data.items) ? data.items : []).filter((x) => x && /^\d{14}$/.test(String(x.no)) && x.title);
  if (!items.length) { el.hidden = true; el.innerHTML = ''; return; }
  const today = kstYmd(Date.now());
  const rows = items.slice(0, Math.abs(q.changePct ?? 0) >= MOVER_THRESHOLD ? 5 : 3).map((x) => {
    const d = String(x.date || '');
    const when = d === today ? '<b class="disc-today">오늘</b>' : /^\d{8}$/.test(d) ? `${+d.slice(4, 6)}/${+d.slice(6, 8)}` : '';
    const cls = x.tag === '위험' ? 'risk' : x.key ? 'key' : 'neutral';
    return `<div class="news-item"><span class="tag ${cls}">${esc(x.tag || '기타')}</span>
      <span>${discNew(x) ? '<b class="new-mark" title="지난번 본 뒤 새로 나온 공시">새</b>' : ''}${extLink(DART_VIEW + x.no, x.title)} <span class="news-time">${when}</span></span></div>`;
  }).join('');
  el.innerHTML = `<div class="news-head"><span>최근 공시</span><span class="disc-src">전자공시(DART) · <a href="./calendar.html?code=${encodeURIComponent(q.code)}">일정 보기</a></span></div>${rows}`;
  el.hidden = false;
}

// 급등락 종목 AI 종합분석 — 한 줄 진단은 항상 보이고, 클릭하면 종합분석·핵심요인·관전포인트가 펼쳐진다.
function renderAnalysis(q, data) {
  const el = document.getElementById('analysis-' + cssId(q.code));
  if (!el) return;
  if (q.ai === false) { el.innerHTML = ''; return; } // 종목 편집에서 AI를 꺼 둔 종목 — 분석도 대기 안내도 없음
  // 미국 종목(194차) — 종목마다 AI를 부르지 않고 장 마감 정리 때 한 줄 진단('AI 간단')만: 그것이 없으면 그 장을 정리하기 전일 때만 '장 마감 뒤 한 번 정리' 안내(정리했으면 비움)
  if ((!data || !data.headline) && marketOf(q) === 'US') {
    el.innerHTML = q.ok && Math.abs(q.changePct ?? 0) >= WHY_MIN && usAiWait(q) ? '<div class="an-wait"><span class="an-badge">AI 간단</span><span class="aw"><span>장 마감 뒤 한 번 정리</span> <span>(미국 종목은 종목마다 AI를 부르지 않아요)</span></span></div>' : '';
    return;
  }
  if (!data || !data.headline) { // 분석은 변동 큰 종목(±2%)에만 생성됨 — 그런 종목인데 아직 없으면 왜 없는지 한 줄
    const ai = state.status?.ai, nx = ai && ai.state === 'wait' ? fmtNextAt(ai.next) : '';
    const w = q.ok && Math.abs(q.changePct ?? 0) >= WHY_MIN ? aiWaitText(ai, nx === '곧' ? '곧' : nx ? `${nx}부터` : '') : null;
    el.innerHTML = w ? `<div class="an-wait"><span class="an-badge">AI 종합분석</span><span class="aw"><span>${esc(w[0])}</span> <span>(${esc(w[1])})</span></span></div>` : '';
    return;
  }
  const dirCls = (q.changePct ?? 0) < 0 ? 'down' : (q.changePct ?? 0) > 0 ? 'up' : 'flat';
  // 지난 거래일에 만든 분석(장이 새로 열렸는데 아직 새 분석 전) — 배지에 그날 날짜를 주황으로
  const oldYmd = aiFresh(q, data) ? '' : marketYmd(data.at, marketOf(q));
  const oldMd = oldYmd ? `${+oldYmd.slice(4, 6)}/${+oldYmd.slice(6, 8)}` : '';
  const head = oldMd ? data.headline : toneTail(data.headline, q.changePct); // 그날 진단은 끝말을 지금 등락에 맞춤(89차)
  // 한 줄 진단만 있을 때(60차 — 여러 종목을 AI 한 번에 묶어 받은 진단) — 펼칠 내용이 없어 'AI 간단' 배지와 진단 한 줄만. 종합분석 차례가 오면 바뀐다
  if (data.lite) {
    const tip = `여러 종목을 AI 한 번에 묶어 받은 한 줄 진단${fmtAiTime(data.at) ? `(${fmtAiTime(data.at)})` : ''}${oldMd ? ` — 지난 거래일(${oldMd}) 것` : ''}. 종합분석은 AI 차례가 오면 바뀌어요. 투자조언이 아닙니다.`;
    el.innerHTML = `<div class="an-lite ${dirCls}" title="${esc(tip)}"><span class="an-badge${oldMd ? ' old' : ''}">AI 간단${oldMd ? ` · ${oldMd}` : ''}</span><span class="an-head">${esc(head)}</span></div>`;
    el.classList.toggle('open', false);
    return;
  }
  const badge = oldMd
    ? `<span class="an-badge old" title="지난 거래일(${oldMd})에 만든 분석 — 오늘 움직임 분석은 AI 차례가 오면 바뀌어요">AI 종합분석 · ${oldMd}</span>`
    : '<span class="an-badge">AI 종합분석</span>';
  const factors = (data.factors || []).map((f) => `<li>${esc(f)}</li>`).join('');
  const detail = `${data.summary ? `<p class="an-summary">${esc(data.summary)}</p>` : ''}`
    + `${factors ? `<ul class="an-factors">${factors}</ul>` : ''}`
    + `${data.outlook ? `<p class="an-outlook"><b>관전 포인트</b>${esc(data.outlook)}</p>` : ''}`
    + `<p class="an-disc">AI가 ${basisOf(q, data)}를 종합한 추정입니다${fmtAiTime(data.at) ? `(${esc(fmtAiTime(data.at))} 분석)` : ''}. 투자조언이 아닙니다.</p>`;
  const wasOpen = state.openAnalysis.has(q.code); // 새로고침 전에 펼쳐 뒀다면 그대로 유지
  el.innerHTML = `<button class="an-toggle ${dirCls}" type="button" aria-expanded="${wasOpen}">
      ${badge}
      <span class="an-head">${esc(head)}</span>
      <span class="an-caret"><svg class="ic" aria-hidden="true"><use href="#i-chev"/></svg></span>
    </button>
    <div class="an-detail"${wasOpen ? '' : ' hidden'}>${detail}</div>`;
  el.classList.toggle('open', wasOpen);
  const btn = el.querySelector('.an-toggle');
  const box = el.querySelector('.an-detail');
  btn.addEventListener('click', () => {
    const open = box.hasAttribute('hidden');
    if (open) { box.removeAttribute('hidden'); state.openAnalysis.add(q.code); }
    else { box.setAttribute('hidden', ''); state.openAnalysis.delete(q.code); }
    btn.setAttribute('aria-expanded', String(open));
    el.classList.toggle('open', open);
  });
}

// 수급 날짜 표시 — 종목 수급은 장 마감 후 저녁에 그날 확정치가 나와 장중엔 전 거래일 값이다.
// 오늘 등락 옆에 날짜 없이 붙으면 '급등했는데 다 팔았다'처럼 보여 헷갈리므로 ' · 오늘' / ' · 10/20 기준'을 붙인다.
const FLOW_TIP = '종목별 투자자 수급은 장 마감 후 저녁(20시 이후)에 그날 확정치가 나와요. 장중에는 전 거래일 값이니 날짜를 확인하세요.';
function flowWhen(d) {
  const s = String(d ?? '');
  if (!/^\d{8}$/.test(s)) return '';
  return s === kstYmd(Date.now()) ? ' · 오늘' : ` · ${+s.slice(4, 6)}/${+s.slice(6, 8)} 기준`;
}

function retSpan(label, v) {
  if (v == null) return `<span class="ret"><i>${label}</i> —</span>`;
  return `<span class="ret"><i>${label}</i> <b class="${dirClass(v)}-c">${fmtPct(v)}</b></span>`;
}

function renderCard(q, hist, inv) {
  const id = cssId(q.code);
  if (!q.ok) {
    // 계속 실패하는 종목(티커 오타·상장폐지·국내/미국 외 종목)은 이유와 고치는 방법을 함께 보여준다
    return `<div class="stock stock-err" id="card-${id}">
      <div class="stock-head"><div class="nm">${esc(q.name)}<span class="code">${esc(q.code)}</span></div><span class="badge flat">시세 없음</span></div>
      <div class="err">시세를 받지 못했어요${q.error ? ` <span class="muted">(${esc(q.error)})</span>` : ''}</div>
      <p class="err-help">국내 6자리 코드·미국 상장 티커만 지원해요. 티커가 틀렸거나 상장폐지·다른 나라 종목이면 계속 실패하니, 종목 편집에서 고치거나 빼 주세요.</p>
      <button type="button" class="btn err-edit" data-open-editor><svg class="ic" aria-hidden="true"><use href="#i-edit"/></svg>종목 편집 열기</button></div>`;
  }
  const c = dirClass(q.changePct);
  const isMover = Math.abs(q.changePct ?? 0) >= MOVER_THRESHOLD;
  const moverCls = isMover ? (q.changePct > 0 ? 'mover-up' : 'mover-down') : '';
  let badge = '';
  if (isMover) badge = q.changePct > 0
    ? `<span class="badge up">급등 ${fmtPct(q.changePct)}</span>`
    : `<span class="badge down">급락 ${fmtPct(q.changePct)}</span>`;
  const mk = sixMonthMark(q, hist);
  if (mk) badge = `<span class="badge mark ${mk}" title="오늘 가격이 최근 6개월 종가 중 가장 ${mk === 'high' ? '높음' : '낮음'}">6개월 ${mk === 'high' ? '신고가' : '신저가'}</span>${badge}`;
  const arrow = q.changePct > 0 ? '▲' : q.changePct < 0 ? '▼' : '–';
  const halt = haltOf(q), since = halt && hmKst(q.haltAt);
  const status = halt ? `<span class="sdot warn"></span>매매 정지${since ? ` (${since}부터)` : ''}`
    : pendingOf(q) ? '<span class="sdot"></span>체결 전'
    : q.marketStatus === 'OPEN' ? '<span class="sdot live"></span>장중' : q.marketStatus === 'PREOPEN' ? '<span class="sdot"></span>개장 전' : '<span class="sdot"></span>마감';

  const closes = liveSeries(q, hist)?.closes; // 끝값은 지금 가격(43차 — 카드 가격과 같은 기준)
  const retRow = closes
    ? `<div class="rets">${retSpan('1주', periodReturn(closes, 5))}${retSpan('1개월', periodReturn(closes, 21))}${retSpan('3개월', periodReturn(closes, 63))}</div>`
    : '';
  const fc = closes ? forecast(closes, FORECAST_DAYS) : null;
  let fcRow = '';
  if (fc) {
    const target = fmtPrice({ price: fc.median[fc.median.length - 1], currency: q.currency });
    fcRow = `<div class="fc"><span class="fc-k">예측</span>약 ${FORECAST_DAYS}거래일 뒤 <b>${target}</b>
      <span class="${dirClass(fc.expReturnPct)}-c">(중앙값 ${fmtPct(fc.expReturnPct)})</span>
      <span class="muted">· 변동범위 ±${fc.endBandPct.toFixed(1)}%</span>
      <span class="fc-note" title="최근 60거래일 추세·변동성 기반 단순 통계 추정. 실제와 다를 수 있으며 투자조언 아님.">참고용</span></div>`;
  }
  // 순매수는 모든 주체를 더하면 0 — 외국인·기관·개인이 모두 같은 방향이면 반대편(기타법인 등)을 함께 보여준다
  const three = inv ? [inv.foreign, inv.institution, inv.individual] : [];
  const sameDir = three.length && three.every((v) => Number.isFinite(v)) && (three.every((v) => v > 0) || three.every((v) => v < 0));
  const etc = sameDir ? -(inv.foreign + inv.institution + inv.individual) : 0;
  const flowOld = inv && /^\d{8}$/.test(String(inv.date ?? '')) && String(inv.date) !== kstYmd(Date.now()); // 오늘 값이 아님
  const flowRow = inv ? `<div class="flow"><span class="flow-label${flowOld ? ' old' : ''}" title="${esc(FLOW_TIP)}">수급${flowWhen(inv.date)}</span>
      <span><i>외국인</i> <b class="${dirClass(inv.foreign)}-c">${fmtShares(inv.foreign)}</b></span>
      <span><i>기관</i> <b class="${dirClass(inv.institution)}-c">${fmtShares(inv.institution)}</b></span>
      <span><i>개인</i> <b class="${dirClass(inv.individual)}-c">${fmtShares(inv.individual)}</b></span>
      ${etc ? `<span title="외국인·기관·개인이 모두 같은 방향일 때의 반대편(기타법인 등). 순매수 합계는 0"><i>기타</i> <b class="${dirClass(etc)}-c">${fmtShares(etc)}</b></span>` : ''}
      ${inv.foreignRatio ? `<span class="muted">외인 ${esc(inv.foreignRatio)}</span>` : ''}</div>` : '';

  // 순서: 시세 → AI 분석(왜 움직였나, 급등락 종목) → 다음 일정 → 기간 수익률·차트·예측 → 수급·고저 → 지난 급등락 → 공시 → 뉴스
  return `<div class="stock ${moverCls}" id="card-${id}">
    <div class="stock-head">
      <div class="nm">${esc(q.name)}<span class="code">${esc(q.code)}</span></div>
      ${badge ? `<div class="badges">${badge}</div>` : ''}
    </div>
    <div class="price-row">
      <span class="price">${fmtPrice(q)}</span>
      <span class="chg ${c}-c">${arrow} ${fmtChange({ change: q.change, currency: q.currency })} (${fmtPct(q.changePct)})</span>${closeTag(q)}
    </div>
    ${extRow(q)}
    ${vsRow(q)}
    ${holdRow(q, (state.hold || {})[q.code])}
    <div class="analysis" id="analysis-${id}"></div>
    ${schedRow(q)}
    ${retRow}
    <div class="chart"><canvas id="chart-${id}"></canvas></div>
    ${fcRow}
    ${flowRow}
    <div class="meta">
      <span>고 <b>${q.high != null ? fmtPrice({ price: q.high, currency: q.currency }) : '—'}</b></span>
      <span>저 <b>${q.low != null ? fmtPrice({ price: q.low, currency: q.currency }) : '—'}</b></span>
      <span>거래량 <b>${fmtVol(q.volume)}</b></span>
      <span>${status}</span>
    </div>
    <div class="news moves" id="moves-${id}" hidden></div>
    ${marketOf(q) === 'KR' ? `<div class="news disc" id="disc-${id}" hidden></div>` : ''}
    <div class="news" id="news-${id}"></div>
  </div>`;
}

function renderNews(q, data) {
  const el = document.getElementById('news-' + cssId(q.code));
  if (!el) return;
  const items = (data && data.items) || [];
  const isMover = Math.abs(q.changePct ?? 0) >= MOVER_THRESHOLD;
  const shown = items.slice(0, isMover ? 5 : 3);
  // 급등·급락 카드는 보이는 기사에 그 거래일 것이 있을 때만 '급락 관련 뉴스'·그날 기사만 센 호재·악재(210차 — moverNewsSum) · 그 밖엔 '최근 뉴스'와 봇 요약(이틀 치)
  const daySum = isMover ? moverNewsSum(q, items, shown) : null;
  const sum = daySum || (data && data.summary);
  const head = daySum ? `<span>${q.changePct > 0 ? '급등' : '급락'} 관련 뉴스</span>` : '<span>최근 뉴스</span>';
  const sumHtml = sum ? `<span class="news-sum ${esc(sum.tone)}">${esc(sum.label)} (호재 ${esc(sum.pos)}·악재 ${esc(sum.neg)})</span>` : '';
  if (!items.length) {
    el.innerHTML = `<div class="news-head">${head}${sumHtml}</div><div class="muted" style="font-size:12px">관련 뉴스를 찾지 못했습니다.</div>`;
    return;
  }
  const rows = shown.map((it) => {
    const s = it.sentiment || { tone: 'neutral', label: '중립', keywords: [] };
    const kw = s.keywords && s.keywords.length ? `<span class="kw"> · ${esc(s.keywords.join(', '))}</span>` : '';
    return `<div class="news-item">
      <span class="tag ${esc(s.tone)}">${esc(s.label)}</span>
      <span>${newsNew(it) ? '<b class="new-mark" title="지난번 본 뒤 새로 들어온 기사">새</b>' : ''}${extLink(it.link, it.title)}
        <span class="news-time">${esc(srcName(it.source))} ${esc(newsTime(it))}</span>${kw}</span></div>`;
  }).join('');
  el.innerHTML = `<div class="news-head">${head}${sumHtml}</div>${rows}`;
}
// 급등·급락 카드의 '급락 관련 뉴스' 머리말·호재/악재 수는 그 거래일(시장 현지 날짜 — 국내 서울·미국 뉴욕) 기사로(210차 — 12/11 코스피 -4% 급락 날 12:30 화면의
// ±3% 카드 27개 중 15개가 '급락 관련 뉴스 · 호재 우세'였다: 뉴스는 이틀 치라 봇 요약이 전날(오른 날) 기사까지 셌다 — LG전자우 -3.55%의 '호재 우세 (호재 4·악재 0)'는
// 모두 12/10 기사 · 파두 -8.98%·LS ELECTRIC -5.86%는 보이는 기사에 그날 것이 하나도 없었다). 보이는 기사에 그날 것이 없거나 시세 시각을 모르면 null — '최근 뉴스'와
// 봇 요약(이틀 치) 그대로. 세는 것은 그날 기사 전부(봇 요약처럼 보이는 5건 밖도), 시세 안내 기사('시세')는 봇이 중립으로 바꿔 두어 안 셈
function moverNewsSum(q, items, shown) {
  const t = Date.parse(q.asOf);
  if (!Number.isFinite(t)) return null;
  const m = marketOf(q), day = marketYmd(t, m);
  const isDay = (it) => !!it && Number.isFinite(it.pubMs) && marketYmd(it.pubMs, m) === day;
  if (!shown.some(isDay)) return null;
  let pos = 0, neg = 0;
  for (const it of items) if (isDay(it)) { const tone = it.sentiment && it.sentiment.tone; if (tone === 'pos') pos++; else if (tone === 'neg') neg++; }
  return { label: pos > neg ? '호재 우세' : neg > pos ? '악재 우세' : '중립', tone: pos > neg ? 'pos' : neg > pos ? 'neg' : 'neutral', pos, neg };
}

// ---------- 루프 ----------
// 한 번의 갱신 실패가 자동갱신 루프(setInterval)를 멈추지 않도록 각 호출의 거부를 삼킨다.
// ---------- AI 상태 (화면 하단) ----------
// 파이프라인이 회차마다 기록한 status.json을 사람이 읽을 수 있는 한 줄로 보여준다.
// 파일이 아직 없거나(첫 실행 전) 읽기 실패면 표시하지 않는다.
// [상태 점 색(.sdot), 문구] — live 초록 · '' 회색 · warn 주황 · bad 빨강
const AI_STATE = {
  ok: ['live', 'AI 정상'],
  idle: ['', 'AI 대기 — 아직 새로 분석할 변동 없음'],
  wait: ['', 'AI 순서 대기 — 국내 장 시간 우선 배분'],
  off: ['', 'AI 꺼짐 — 키 미설정'],
  quota: ['warn', 'AI 일시 중지 — 무료 한도 소진(자동 재개)'],
  error: ['warn', 'AI 응답 오류(일시적)'],
  auth: ['bad', 'AI 오류 — 키 확인 필요'],
  'no-model': ['bad', 'AI 오류 — 사용 가능한 모델 없음'],
};
const AI_OUT = { quota: '한도 소진', unavailable: '사용 불가' };
// 다음 AI 분석 가능 시각 — 오늘이면 '22:58', 내일이면 '내일 09:07', 그 뒤면 '10. 20. 09:07'. 이미 지났으면 '곧'
function fmtNextAt(ms) {
  if (!Number.isFinite(ms)) return '';
  if (ms <= Date.now() + 60e3) return '곧';
  const d = new Date(ms), today = new Date();
  const hm = d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (d.toDateString() === today.toDateString()) return hm;
  const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString()) return `내일 ${hm}`;
  return d.toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}
async function loadStatus() {
  const el = $('#aiStatus');
  const dEl = $('#dartStatus');
  if (!el) return;
  try {
    const st = await loadData('status.json');
    state.status = st;
    // 공시 수집이 멈췄으면(키 오류·하루 한도 초과·점검) 이유를 한 줄로 — 정상('ok')이거나 키가 없으면(값 없음) 숨김
    if (dEl) {
      const d = st?.dart;
      dEl.hidden = !(typeof d === 'string' && d && d !== 'ok');
      dEl.innerHTML = dEl.hidden ? '' : `<span class="sdot warn"></span>${esc(`공시 수집 멈춤 — ${d}`)}`;
    }
    const ai = st?.ai;
    if (!ai || !AI_STATE[ai.state]) { el.hidden = true; return; }
    const [dot, baseLabel] = AI_STATE[ai.state];
    const next = ai.state === 'wait' ? fmtNextAt(ai.next) : '';
    // 괄호는 '장 시간에 맞춰 나눠 씀'(73차 — 예전 '국내 장 우선 배분'은 금요일 밤처럼 한도일(17시~다음 날 17시)에 국내 장이 없으면 틀린 말이었다)
    const label = next ? `AI 순서 대기 — 다음 분석 ${next === '곧' ? '곧 재개' : `${next}부터`} (장 시간에 맞춰 나눠 씀)` : baseLabel;
    const count = Number.isFinite(ai.used) && Number.isFinite(ai.cap) && ai.cap > 0 ? ` · 무료 한도 ${ai.used}/${ai.cap}회` : '';
    el.innerHTML = `<span class="sdot${dot ? ' ' + dot : ''}"></span>${esc(label + count)}`;
    // 자세한 내용은 마우스를 올리면 — 모델별 사용 횟수·제외된 모델·초기화 시각
    const obj = (o) => (o && typeof o === 'object' ? Object.entries(o) : []);
    const per = obj(st.budget?.used).map(([m, n]) => `${m} ${n}회`);
    const outs = obj(st.budget?.out).map(([m, w]) => `${m}(${AI_OUT[w] || w})`);
    el.title = [
      ai.model ? `최근 사용 모델: ${ai.model}` : '',
      per.length ? `모델별 사용: ${per.join(', ')}` : '',
      outs.length ? `오늘 제외: ${outs.join(', ')}` : '',
      count ? '무료 한도는 매일 오후 4시(겨울철 5시)에 초기화되며, 국내 장 시간에 우선 배분됩니다.' : '',
    ].filter(Boolean).join('\n');
    el.hidden = false;
  } catch { el.hidden = true; if (dEl) dEl.hidden = true; }
}

// ---------- 새로고침 버튼·알림(91·92차) ----------
// 11/19 사용자 — 새로고침 버튼을 눌러도 새로고침됐는지 몰랐다(바뀐 파일이 없으면 화면이 그대로이고, 시계는 분까지라 같은 분 안에선 안 바뀜).
// 누르면 아이콘이 돌고(끝날 때까지, 최소 0.6초) 겹쳐 누를 수 없다(91차). 끝나면 버튼 바로 아래 작은 알림창(92차 — 사용자가 시안 중 B안을 고름,
// 91차의 시계 글씨 대신): 초록 체크 + '새 데이터를 반영했어요'(봇이 그 사이 새로 만든 파일을 받음)·'이미 최신이에요' 2초,
// 시세를 받지 못했으면 빨간 느낌표 + '새로고침하지 못했어요' 3초(시계는 '갱신 실패')
const SPIN_MIN_MS = 600, TOAST_MS = 2000, TOAST_BAD_MS = 3000;
// 상단 시계 — 화면이 마지막으로 데이터를 확인한 시각(좁은 화면은 '확인' 글자를 숨겨 상단바를 한 줄로)
function renderClock() {
  const clock = $('#clock');
  if (!clock) return;
  clock.innerHTML = `<span class="clock-l">확인 </span>${new Date(state.checkedAt || Date.now()).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
  clock.title = '화면이 마지막으로 데이터를 확인한 시각';
  clock.classList.remove('warn');
}
// 새로고침 결과 알림창 — 상단바 바로 아래, 버튼 가운데에 맞춤(화면 양끝 12px 안), 잠깐 뒤 사라짐
let _toastTimer = 0;
function showRefreshToast(ok, msg) {
  const el = $('#rfToast'), btn = $('#refreshBtn');
  if (!el || !btn) return;
  el.classList.toggle('bad', !ok);
  el.querySelector('use')?.setAttribute('href', ok ? '#i-ok' : '#i-alert');
  const m = el.querySelector('.rf-msg');
  if (m) m.textContent = msg;
  const r = btn.getBoundingClientRect(), bar = $('.topbar')?.getBoundingClientRect();
  const w = el.offsetWidth, vw = document.documentElement.clientWidth;
  el.style.left = `${Math.round(Math.max(12, Math.min(vw - 12 - w, r.left + r.width / 2 - w / 2)))}px`;
  el.style.top = `${Math.round((bar ? bar.bottom : r.bottom) + 8)}px`;
  el.classList.add('show');
  clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => el.classList.remove('show'), ok ? TOAST_MS : TOAST_BAD_MS);
}
async function refreshNow() {
  const btn = $('#refreshBtn');
  if (!btn || btn.classList.contains('busy')) return;
  btn.classList.add('busy');
  btn.setAttribute('aria-busy', 'true');
  const n0 = _netFetches, c0 = state.checkedAt, t0 = Date.now();
  try { await tick(true); } catch (e) { console.warn('새로고침 실패:', e); }
  await new Promise((r) => setTimeout(r, Math.max(0, SPIN_MIN_MS - (Date.now() - t0))));
  btn.classList.remove('busy');
  btn.removeAttribute('aria-busy');
  // 시세를 새로 확인했을 때만 됨 — 못 받으면 loadQuotes가 확인 시각을 그대로 두고 시계를 '갱신 실패'로(첫 화면 전 실패도 여기서 걸림)
  if (state.checkedAt === c0) showRefreshToast(false, '새로고침하지 못했어요');
  else showRefreshToast(true, _netFetches > n0 ? '새 데이터를 반영했어요' : '이미 최신이에요');
}
async function tick(full = false) {
  // 개장 직후 창(pollSec)에 들어가거나 벗어나면 확인 간격을 바꾼다
  if (state.timer && pollSec(state.intervalSec) !== state.timerSec) restartTimer();
  await loadManifest(); // 지문 먼저(작음) — 바뀐 파일만 받는다
  // AI 상태·지수를 먼저(작은 파일) — 카드의 'AI 분석 대기' 안내와 시장 대비가 같은 회차 값을 쓰게
  await Promise.all([loadStatus().catch(() => {}), loadMarket().catch((e) => console.warn('시장 갱신 실패:', e))]);
  const q = loadQuotes().catch((e) => console.warn('종목 갱신 실패:', e));
  if (full) await q; // 새로고침 버튼은 끝까지 기다린다(91차)
}
function restartTimer() {
  if (state.timer) clearInterval(state.timer);
  state.timer = null;
  state.timerSec = pollSec(state.intervalSec);
  // 다른 탭·앱을 보는 동안엔 자동 새로고침을 쉰다(데이터·배터리 절약) — 돌아오면 아래 visibilitychange가 바로 갱신
  if (state.timerSec > 0 && !document.hidden) state.timer = setInterval(tick, state.timerSec * 1000);
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { if (state.timer) clearInterval(state.timer); state.timer = null; }
  else { tick(); restartTimer(); }
});

// index.html 구조 변경 등으로 요소가 없어도 스크립트 초기화가 중단되지 않도록 옵셔널 체이닝으로 보호.
$('#refreshBtn')?.addEventListener('click', refreshNow);
$('#interval')?.addEventListener('change', (e) => { state.intervalSec = +e.target.value; restartTimer(); });
// 리사이즈는 드래그 중 초당 수십 번 발생한다. 종목이 늘면 그때마다 차트를 전부 다시 그려 버벅이므로
// 크기 조절이 멈춘 뒤 한 번만 다시 그린다(디바운스).
let _resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(_resizeTimer);
  _resizeTimer = setTimeout(() => {
    redrawCharts();
  }, 150);
});
// 보이는 크기에 맞춰 차트를 다시 그린다 — 창 크기 변경, '간단히'에서 '자세히'로 바꿀 때(숨겨진 채 그려진 차트 보정)
function redrawCharts() {
  document.querySelectorAll('.chart canvas').forEach((cv) => {
    try { const c = cv.__c; if (c && cv.clientWidth) drawChart(cv, c.hist, c.fc, { dates: c.dates, currency: c.currency }); }
    catch (e) { console.warn('차트 다시 그리기 실패:', e); }
  });
}
// 시세를 못 받는 종목 카드의 '종목 편집 열기'
$('#grid')?.addEventListener('click', (e) => { if (e.target.closest('[data-open-editor]')) $('#editBtn')?.click(); });
// 최후의 안전망: 어디서든 처리되지 않은 비동기 오류가 나도 콘솔 경고만 남기고 페이지는 동작 유지.
window.addEventListener('unhandledrejection', (e) => console.warn('처리되지 않은 비동기 오류:', e.reason));

// ---------- 상단바 높이 동기화 ----------
// 스티키 그룹 헤더가 상단바 바로 아래에 붙어야 한다. 좁은 창에서 상단바가 줄바꿈되면
// 높이가 변하므로 하드코딩하지 않고 실제 높이를 CSS 변수로 계속 맞춘다.
const _topbar = document.querySelector('.topbar');
let syncTopbar = () => {};
if (_topbar) {
  let _lastTbH = -1;
  syncTopbar = () => {
    const h = _topbar.offsetHeight;
    if (h && h !== _lastTbH) { _lastTbH = h; document.documentElement.style.setProperty('--topbar-h', h + 'px'); }
  };
  syncTopbar();
  // ResizeObserver는 렌더링이 멈춘 상태(백그라운드 탭 등)에서 발화하지 않아 값이 굳을 수 있다.
  // 그래서 관찰자에만 의존하지 않고, 스크롤·갱신 시점(syncJump)에서도 다시 맞춘다.
  if (window.ResizeObserver) new ResizeObserver(syncTopbar).observe(_topbar);
  window.addEventListener('resize', syncTopbar);
}

// ---------- 시장 간 이동 · 맨 위로 ----------
// 목적지가 국내·해외 둘뿐이라 버튼 2개를 고정하면 늘 하나는 '지금 보고 있는 곳'이라 낭비다.
// 그래서 버튼 하나가 '반대 시장'으로 라벨을 바꿔가며 일하고, 남는 자리는 '맨 위로'에 쓴다.
const _jump = $('#jump'), _jumpMkt = $('#jumpMkt'), _jumpTop = $('#jumpTop');
if (_jump && _jumpMkt && _jumpTop) {
  // #grid는 갱신 때 통째로 교체되므로 절대 캐싱하지 않고 그때그때 다시 찾는다.
  const sections = () => [...document.querySelectorAll('#grid .mgroup')];
  const topbarH = () => (_topbar ? _topbar.offsetHeight : 56);
  const smooth = () => (window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
  const LAND_GAP = 8; // 착지 시 상단바 아래로 띄우는 여백
  // 판정선은 착지 위치보다 넉넉히 아래여야 한다. 그렇지 않으면 방금 이동해 온 그룹이
  // '현재'로 인식되지 않아 버튼이 계속 같은 곳을 가리킨다.
  const currentIdx = (list) => {
    const line = topbarH() + LAND_GAP + 16; let i = -1;
    list.forEach((s, n) => { if (s.getBoundingClientRect().top <= line) i = n; });
    return i;
  };
  const goTo = (el) => window.scrollTo({ top: el.getBoundingClientRect().top + window.scrollY - topbarH() - LAND_GAP, behavior: smooth() });
  const nextOf = (list) => list[(currentIdx(list) + 1 + list.length) % list.length];

  window.syncJump = function syncJump() {
    syncTopbar(); // 스티키 헤더 위치가 어긋나지 않도록 상단바 높이를 여기서도 확인
    const list = sections();
    // 첫 화면에서는 방해하지 않는다. 창 높이가 0으로 잡히는 환경(숨은 창·일부 내장 브라우저)에서도
    // 맨 위에서 버튼이 뜨지 않도록 최소 기준 300px을 둔다.
    if (window.scrollY < Math.max(window.innerHeight * 0.8, 300)) { _jump.hidden = true; return; }
    _jump.hidden = false;
    if (list.length < 2) { _jumpMkt.hidden = true; return; } // 시장이 하나뿐이면 이동 버튼은 무의미
    _jumpMkt.hidden = false;
    const next = nextOf(list);
    const name = (next.querySelector('.mgroup-title')?.textContent || '다음 시장').trim();
    _jumpMkt.textContent = name + (next.getBoundingClientRect().top > 0 ? ' ↓' : ' ↑');
  };
  _jumpMkt.addEventListener('click', () => { const l = sections(); if (l.length) goTo(nextOf(l)); });
  _jumpTop.addEventListener('click', () => window.scrollTo({ top: 0, behavior: smooth() }));
  // requestAnimationFrame은 탭이 백그라운드이거나 렌더링이 멈추면 호출되지 않아 버튼 상태가 굳는다.
  // 시간 기반 스로틀 + 마지막 위치 보정(트레일링)으로 rAF 없이도 항상 갱신되게 한다.
  let _jLast = 0, _jTimer;
  const onScroll = () => { syncJump(); hideTip(); };
  window.addEventListener('scroll', () => {
    clearTimeout(_jTimer);
    const now = Date.now();
    if (now - _jLast > 120) { _jLast = now; onScroll(); }
    else _jTimer = setTimeout(() => { _jLast = Date.now(); onScroll(); }, 120);
  }, { passive: true });
  syncJump();
}

// ---------- 보유 수량·평단(190차) — 이 브라우저(localStorage)에만 저장하고 어디로도 보내지 않는다 ----------
// '보유 입력' 창에서 종목마다 수량·평단을 넣으면 카드에 '보유' 줄(평가금·손익·전일 대비)이, '한눈에' 시장 묶음에 '내 보유' 합계가 붙는다.
// 모두 카드의 큰 가격(정규장 가격)·카드 등락 기준이고 수수료·세금 빼기 전 · 미국 종목은 달러 그대로(산 때 환율을 몰라 원화로 바꾸지 않음).
// 저장 꼴 { v: 1, items: { 코드: { q: 수량, a: 평단 } } } — 종목 편집(깃허브 이슈로 보냄)과 따로라 밖으로 나가지 않는다
const HOLD_KEY = 'stockdash.holdings', HOLD_MAX = 1e9; // 수량·평단 상한(잘못 붙여 넣은 큰 숫자 막기)
const HOLD_TIP = '카드의 큰 가격(정규장 가격)·등락 기준 · 수수료·세금 빼기 전 · 미국 종목은 달러 그대로 · 이 브라우저에만 저장(어디로도 보내지 않음)';
// 넣은 글 → 수 — 쉼표·'원'·'$'·'주'·띄어쓰기는 무시, 비면 null, 0 이하·숫자 아님·너무 크면 NaN
function holdNum(v) {
  const s = String(v ?? '').replace(/[\s,원$주]/g, '');
  if (!s) return null;
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) return NaN;
  const n = Number(s);
  return n > 0 && n <= HOLD_MAX ? n : NaN;
}
// 저장된 글 → { 코드: { q, a } } — 깨졌거나 이상한 값은 버린다
function holdParse(raw) {
  let o = null;
  try { o = JSON.parse(raw || 'null'); } catch { o = null; }
  const out = {}, items = o && o.v === 1 && o.items && typeof o.items === 'object' ? o.items : {};
  for (const [c, h] of Object.entries(items)) {
    const q = Number(h && h.q), a = Number(h && h.a);
    if (/^[0-9A-Za-z.\-]{1,16}$/.test(c) && q > 0 && q <= HOLD_MAX && a > 0 && a <= HOLD_MAX) out[c] = { q, a };
  }
  return out;
}
function holdLoad() { try { return holdParse(localStorage.getItem(HOLD_KEY)); } catch { return {}; } }
state.hold = holdLoad();
const holdKrw = (cur) => cur === 'KRW' || cur === 'KRW2';
const holdRound = (v, cur) => (holdKrw(cur) ? Math.sign(v) * Math.round(Math.abs(v)) : Number(v.toFixed(2))) || 0; // 원은 정수·달러는 센트(-0은 0)
// 금액 — 원은 '1,234,000원', 달러는 '$1,234.50' · signed면 +를 붙임(-는 늘)
function holdMoney(v, cur, signed = false) {
  const r = holdRound(v, cur), s = r > 0 ? (signed ? '+' : '') : r < 0 ? '-' : '', a = Math.abs(r);
  return holdKrw(cur) ? `${s}${a.toLocaleString('ko-KR')}원` : `${s}$${a.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
const holdUnit = (v, cur) => (holdKrw(cur) ? `${v.toLocaleString('ko-KR', { maximumFractionDigits: 2 })}원` : `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 4 })}`);
const holdQty = (n) => `${n.toLocaleString('ko-KR', { maximumFractionDigits: 6 })}주`;
const holdPctText = (now, cost, pl) => `${pl < 0 ? '-' : '+'}${Math.abs((now / cost - 1) * 100).toFixed(2)}%`; // 수익률 — 부호는 손익 금액과 같게(아주 작은 손실이 '+0.00%'로 보이지 않게)
// 카드 '보유' 줄 — 시세가 있는 카드에만
function holdRow(q, h) {
  if (!h || !q || !q.ok || !(q.price > 0)) return '';
  const cur = q.currency, pl = holdRound(h.q * (q.price - h.a), cur), day = Number.isFinite(q.change) ? holdRound(h.q * q.change, cur) : null;
  return `<div class="hold-row" title="${HOLD_TIP}"><span class="hold-label">보유</span>${holdQty(h.q)} · 평단 ${holdUnit(h.a, cur)} · 평가 ${holdMoney(h.q * q.price, cur)}`
    + ` · 손익 <b class="${dirClass(pl)}-c">${holdMoney(pl, cur, true)} (${holdPctText(q.price, h.a, pl)})</b>`
    + `${day == null ? '' : ` · 전일 대비 <b class="${dirClass(day)}-c">${holdMoney(day, cur, true)}</b>`}</div>`;
}
// '한눈에' 시장 묶음의 보유 합계 — 시세 있는 보유 종목만 더하고(시세 없는 종목은 몇 개인지만) 원·달러가 섞이면 안 더함
function holdSum(list, hold) {
  const hs = (list || []).filter((q) => q && hold && hold[q.code]), ok = hs.filter((q) => q.ok && q.price > 0);
  if (!ok.length || ok.some((q) => holdKrw(q.currency) !== holdKrw(ok[0].currency))) return null;
  let val = 0, cost = 0, day = 0, dn = 0;
  for (const q of ok) {
    const h = hold[q.code];
    val += h.q * q.price; cost += h.q * h.a;
    if (Number.isFinite(q.change)) { day += h.q * q.change; dn++; }
  }
  return { n: ok.length, miss: hs.length - ok.length, cur: ok[0].currency, val, cost, day: dn ? day : null };
}
function holdSumHtml(list, hold = state.hold) {
  const s = holdSum(list, hold);
  if (!s) return '';
  const pl = holdRound(s.val - s.cost, s.cur), day = s.day == null ? null : holdRound(s.day, s.cur);
  return `<p class="bm-hold" title="${HOLD_TIP}"><span>내 보유 ${s.n}종목</span>평가 ${holdMoney(s.val, s.cur)} · 손익 <b class="${dirClass(pl)}-c">${holdMoney(pl, s.cur, true)} (${holdPctText(s.val, s.cost, pl)})</b>`
    + `${day == null ? '' : ` · 전일 대비 <b class="${dirClass(day)}-c">${holdMoney(day, s.cur, true)}</b>`}${s.miss ? ` <span class="muted">(시세 없는 ${s.miss}종목 빼고)</span>` : ''}</p>`;
}
// 창의 칸들 → 저장할 값 — 둘 다 비면 보유 안 함, 하나만 있거나 0 이하·숫자가 아니면 그 종목 이름을 bad에
function holdCollect(rows) {
  const items = {}, bad = [];
  for (const r of rows || []) {
    const q = holdNum(r.q), a = holdNum(r.a);
    if (q === null && a === null) continue;
    if (!(q > 0) || !(a > 0)) { bad.push(r.name || r.code); continue; }
    items[r.code] = { q, a };
  }
  return { items, bad };
}
// 다른 기기로 옮기기 — 한 줄에 '코드 수량 평단'
const holdText = (items) => Object.entries(items || {}).map(([c, h]) => `${c} ${h.q} ${h.a}`).join('\n');
function holdFromText(text, codes) {
  const fill = {}, unknown = [], bad = [], up = new Map((codes || []).map((c) => [String(c).toUpperCase(), c]));
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const p = line.trim().split(/\s+/);
    if (!p[0]) continue;
    const code = up.get(p[0].toUpperCase()), q = holdNum(p[1]), a = holdNum(p[2]);
    if (!code) unknown.push(p[0]);
    else if (p.length !== 3 || !(q > 0) || !(a > 0)) bad.push(line.trim());
    else fill[code] = { q, a };
  }
  return { fill, unknown, bad };
}

// ---------- 지난번 본 뒤 새 기사·공시(190차) — 이 브라우저에만 ----------
// 나갈 때(다른 탭·앱으로 가거나 닫을 때) 그때 받아 둔 기사들의 지문(주소, 그리고 제목+게시 날짜)을 남기고(3일 지난 것은 지움), 다음에 볼 때 그 뒤 새로 들어온 기사·공시에 '새'.
// 기사: 남긴 지문에 없고 게시 시각이 지난번 나간 때의 3시간 전보다 뒤(늦게 잡힌 기사는 넣고, 오래된 기사가 목록에 다시 들어온 것은 빼려고)
// 공시: 봇이 처음 본 시각(seen, 148차)이 지난번 나간 때보다 뒤 · 처음 보는 브라우저는 표시 없음 · 10분 안에 돌아오면 표시 그대로(잠깐 다른 창을 본 것)
const SEEN_KEY = 'stockdash.seen', SEEN_KEEP = 3 * 864e5, SEEN_GRACE = 3 * 36e5, SEEN_IDLE = 10 * 6e4, SEEN_SHOW = 8;
function seenHash(s) { // 주소 → 짧은 지문(FNV-1a 32비트, 36진수)
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0).toString(36);
}
// 기사 지문 — 주소, 그리고 제목(띄어쓰기·문장부호·기호 뺌)+게시 날짜(한국): 같은 기사가 다른 주소로 다시 와도(구글·네이버 중 남는 쪽이 바뀜) 본 것 · 날이 다른 같은 제목(매일 나오는 자동 기사)은 다른 기사
function seenKeys(it) {
  const k = [];
  if (!it) return k;
  if (it.link) k.push(seenHash(String(it.link)));
  const t = String(it.title ?? '').replace(/[\s\p{P}\p{S}]+/gu, '');
  if (t && Number.isFinite(it.pubMs)) k.push('t' + seenHash(t + kstYmd(it.pubMs)));
  return k;
}
function seenParse(raw) {
  let o = null;
  try { o = JSON.parse(raw || 'null'); } catch { o = null; }
  return o && Number.isFinite(o.at) && o.ids && typeof o.ids === 'object' && !Array.isArray(o.ids) ? { at: o.at, ids: o.ids } : null;
}
function seenLoad() { try { return seenParse(localStorage.getItem(SEEN_KEY)); } catch { return null; } }
state.seenBase = seenLoad(); // 이번에 볼 때의 기준(지난번 나간 때) — 처음 보는 브라우저면 null(표시 없음)
function newsNew(it, base = state.seenBase) {
  return !!(base && it && it.link && Number.isFinite(it.pubMs) && it.pubMs >= base.at - SEEN_GRACE && !seenKeys(it).some((k) => Number.isFinite(base.ids[k])));
}
const discNew = (x, base = state.seenBase) => !!(base && x && Number.isFinite(x.seen) && x.seen > base.at);
// 나갈 때 남길 기록 — 3일 안에 남긴 지문 + 지금 받아 둔 기사(카드에 안 보이는 것까지)
function seenNext(old, news, now) {
  const ids = {};
  if (old) for (const [k, t] of Object.entries(old.ids)) if (Number.isFinite(t) && t <= now && now - t < SEEN_KEEP) ids[k] = t;
  for (const v of Object.values(news || {})) for (const it of (v && Array.isArray(v.items) ? v.items : [])) for (const k of seenKeys(it)) if (!Number.isFinite(ids[k])) ids[k] = now;
  return { at: now, ids };
}
function seenCommit(now = Date.now()) {
  if (!state.news || !Object.keys(state.news).length) return; // 뉴스를 못 받았으면 기록을 바꾸지 않음(다음에 기사 전부가 '새'가 되지 않게)
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(seenNext(seenLoad(), state.news, now))); } catch {}
}
// 그 카드에 보이는 '새' 기사·공시 수 — renderNews·renderDisc가 보여 주는 개수(급등락 5·그 밖 3)와 같게
function seenCount(q, base = state.seenBase) {
  if (!base || !q || !q.ok) return { news: 0, disc: 0 };
  const n = Math.abs(q.changePct ?? 0) >= MOVER_THRESHOLD ? 5 : 3, nd = state.news[q.code], dd = state.disc[q.code];
  const news = (nd && Array.isArray(nd.items) ? nd.items : []).slice(0, n).filter((it) => newsNew(it, base)).length;
  const disc = marketOf(q) === 'KR' && dd && Array.isArray(dd.items)
    ? dd.items.filter((x) => x && /^\d{14}$/.test(String(x.no)) && x.title).slice(0, n).filter((x) => discNew(x, base)).length : 0;
  return { news, disc };
}
function seenWhen(ms, now = Date.now()) { // 오늘이면 '09:10', 아니면 '12/8 18:20'(한국 시각)
  const hm = hmKst(new Date(ms).toISOString()), d = kstYmd(ms);
  return d === kstYmd(now) ? hm : `${+d.slice(4, 6)}/${+d.slice(6, 8)} ${hm}`;
}
// '내 보유 종목' 아래 한 줄 — '지난번(09:10) 본 뒤 새 기사 5건·공시 1건 삼성전자 3 …'(누르면 그 카드로)
function seenLineHtml(quotes, base = state.seenBase, now = Date.now()) {
  if (!base) return '';
  let n = 0, d = 0;
  const btns = [];
  for (const q of quotes || []) {
    const c = seenCount(q, base);
    if (!c.news && !c.disc) continue;
    n += c.news; d += c.disc;
    btns.push(`<button type="button" data-code="${esc(q.code)}">${esc(q.name || q.code)} ${c.news + c.disc}</button>`);
  }
  if (!btns.length) return '';
  const what = [n ? `기사 ${n}건` : '', d ? `공시 ${d}건` : ''].filter(Boolean).join('·');
  return `<span class="seen-lab">지난번(${seenWhen(base.at, now)}) 본 뒤 새 ${what}</span>${btns.slice(0, SEEN_SHOW).join('')}${btns.length > SEEN_SHOW ? `<span class="muted">외 ${btns.length - SEEN_SHOW}종목</span>` : ''}`;
}
function renderSeenLine(quotes) {
  const el = $('#seenLine');
  if (!el) return;
  const h = seenLineHtml(quotes);
  el.innerHTML = h;
  el.hidden = !h;
}

// ---------- 보유 입력 창 · 새 기사 줄 · 나갈 때 기록(190차) ----------
const _hd = $('#holder');
function holdSay(text, cls = '') { const m = $('#hdMsg'); if (m) { m.textContent = text; m.className = cls ? `ed-msg ${cls}` : 'ed-msg'; } }
function holdRowsHtml(quotes, hold) {
  return orderedGroups(quotes).map(({ g, list }) => `<div class="hd-group"><div class="ed-gl">${esc(g.label)}</div>${list.map((q) => {
    const h = hold[q.code], won = holdKrw(q.currency) || marketOf(q) === 'KR', nm = esc(q.name || q.code);
    return `<div class="hd-row" data-code="${esc(q.code)}" data-name="${nm}"><span class="hd-nm">${nm}<span class="code">${esc(q.code)}</span></span>`
      + `<label>수량<input type="text" inputmode="decimal" autocomplete="off" data-k="q" value="${h ? esc(String(h.q)) : ''}" placeholder="주" aria-label="${nm} 수량"></label>`
      + `<label>평단<input type="text" inputmode="decimal" autocomplete="off" data-k="a" value="${h ? esc(String(h.a)) : ''}" placeholder="${won ? '원' : '$'}" aria-label="${nm} 평단"></label></div>`;
  }).join('')}</div>`).join('');
}
const holdRowsNow = () => [...document.querySelectorAll('#hdList .hd-row')].map((r) => ({ code: r.dataset.code, name: r.dataset.name, q: r.querySelector('[data-k="q"]').value, a: r.querySelector('[data-k="a"]').value }));
function holdOpen() {
  if (!_hd) return;
  const quotes = (state.data && state.data.quotes) || [];
  $('#hdList').innerHTML = quotes.length ? holdRowsHtml(quotes, state.hold || {}) : '<div class="ed-hint">종목 시세를 받은 뒤에 넣을 수 있어요.</div>';
  $('#hdText').value = holdText(state.hold);
  holdSay('');
  if (typeof _hd.showModal === 'function') _hd.showModal(); else _hd.setAttribute('open', '');
}
const holdClose = () => { if (_hd && typeof _hd.close === 'function') _hd.close(); else _hd?.removeAttribute('open'); };
$('#holdBtn')?.addEventListener('click', holdOpen);
$('#hdClose')?.addEventListener('click', holdClose);
$('#hdSave')?.addEventListener('click', () => {
  const rows = holdRowsNow();
  if (!rows.length) { holdSay('넣을 종목이 없어요.', 'err'); return; }
  const { items, bad } = holdCollect(rows);
  if (bad.length) { holdSay(`수량과 평단을 둘 다 0보다 큰 숫자로 넣어 주세요 — ${bad.join(', ')}`, 'err'); return; }
  try { localStorage.setItem(HOLD_KEY, JSON.stringify({ v: 1, items })); } catch { holdSay('이 브라우저에 저장하지 못했어요(사생활 보호 모드 등).', 'err'); return; }
  state.hold = items; // 목록에서 뺀 종목의 지난 값은 여기서 지워진다
  holdClose(); renderQuotes(); // 창을 닫고 바로 다시 그림
});
$('#hdClear')?.addEventListener('click', () => { document.querySelectorAll('#hdList input').forEach((i) => { i.value = ''; }); holdSay('칸을 모두 비웠어요 — 저장을 눌러야 지워져요.'); });
$('#hdCopy')?.addEventListener('click', async () => {
  const ta = $('#hdText'), { items } = holdCollect(holdRowsNow());
  ta.value = holdText(items);
  try { await navigator.clipboard.writeText(ta.value); holdSay('복사했어요 — 다른 기기의 이 칸에 붙여 넣고 ‘칸에 채우기’ → 저장을 누르세요.', 'ok'); }
  catch { ta.select(); holdSay('자동 복사가 안 돼요 — 글이 선택돼 있으니 직접 복사하세요.', 'err'); }
});
$('#hdFill')?.addEventListener('click', () => {
  const rows = [...document.querySelectorAll('#hdList .hd-row')];
  const { fill, unknown, bad } = holdFromText($('#hdText').value, rows.map((r) => r.dataset.code));
  for (const r of rows) {
    const f = fill[r.dataset.code];
    if (f) { r.querySelector('[data-k="q"]').value = String(f.q); r.querySelector('[data-k="a"]').value = String(f.a); }
  }
  holdSay(`${Object.keys(fill).length}종목을 칸에 채웠어요 — 저장을 눌러야 반영돼요.${unknown.length ? ` 목록에 없는 종목: ${unknown.join(', ')}` : ''}${bad.length ? ` 못 읽은 줄 ${bad.length}개` : ''}`, unknown.length || bad.length ? 'err' : 'ok');
});
$('#seenLine')?.addEventListener('click', (e) => { const b = e.target.closest('[data-code]'); if (b) goToCard(b.dataset.code); });
let _seenHidden = 0;
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { _seenHidden = Date.now(); seenCommit(_seenHidden); return; }
  if (_seenHidden && Date.now() - _seenHidden >= SEEN_IDLE) state.seenBase = seenLoad(); // 오래 나가 있었으면 기준을 새로 — 위 visibilitychange의 tick이 다시 그림
  _seenHidden = 0;
});
window.addEventListener('pagehide', () => seenCommit());

// ---------- 매도가 계산기(197차) ----------
// 12/10 사용자 '화면 최상단에 계산기 기능 하나 넣을 수 있어? 내가 매수할 때 금액에서 3%+나무증권 수수료 값까지 포함해서 매도 가격이 얼마인지
// 직접 계산하고 싶어서' → 시안 A(맨 위 바 '계산기' 버튼 → 바로 아래 칸). 매도 주문가 = 매수가 × (1 + 목표 + 수수료) ÷ (1 − 수수료 − 거래세)를
// 주식 호가 단위로 올림 — 그 값에 팔면 수수료(살 때·팔 때)·거래세(팔 때)를 다 내고도 목표 수익 이상.
// 기본값: 수수료 0.01%(나무증권 공식 '표준수수료율 (나무 0.01%)' — 소수점 셋째 자리 반올림 표기) · 거래세 0.20%(2026년 코스피 거래세 0.05%+농특세 0.15%,
// 코스닥 0.20% — 같은 페이지 안내) · 목표 3%. 목표·수수료·거래세만 이 브라우저(localStorage)에 기억 — 매수가·수량은 기억하지 않고 어디로도 보내지 않는다.
const CALC_KEY = 'stockdash.calc', CALC_DEF = { r: 3, c: 0.01, t: 0.2 }; // % 단위
const CALC_LIM = { B: [0, 1e9], q: [0, 1e9], r: [-50, 100], c: [0, 1], t: [0, 1] }; // 매수가·수량은 0 초과, 나머지는 경계 포함
// 주식 호가 단위(유가증권·코스닥 같음 — 2,000원 미만 1원 · 5,000원 미만 5원 · 2만 원 미만 10원 · 5만 원 미만 50원 · 20만 원 미만 100원 · 50만 원 미만 500원 · 그 위 1,000원)
const calcTick = (p) => (p < 2000 ? 1 : p < 5000 ? 5 : p < 20000 ? 10 : p < 50000 ? 50 : p < 200000 ? 100 : p < 500000 ? 500 : 1000);
// 값 이상인 가장 가까운 호가 — 나눗셈 끝자리 오차(54,000이 53,999.99999…나 54,000.0000001로 계산됨)는 백만분의 일 단위로 정리
function calcUp(x) { const t = calcTick(x); return Math.ceil(Math.round((x / t) * 1e6) / 1e6) * t; }
// B 매수가(원) · r 목표 · c 수수료 · t 거래세(모두 비율 — 3%면 0.03) · q 수량(없으면 null) → 매도 주문가·1주 순이익·본전 등
function calcSell(B, r, c, t, q = null) {
  const keep = 1 - c - t; // 팔 때 손에 남는 비율
  if (!(B > 0) || !(keep > 0) || !(r > -1) || !(c >= 0) || !(t >= 0)) return null;
  const exact = (B * (1 + r + c)) / keep;
  const sell = calcUp(exact);
  const per = sell * keep - B * (1 + c); // 1주 순이익(수수료·세금 뺀 뒤)
  return { exact, sell, tick: calcTick(exact), per, pct: (per / B) * 100, be: calcUp((B * (1 + c)) / keep), total: q > 0 ? per * q : null };
}
// 넣은 글 → 수 — 쉼표·'원'·'주'·'%'·띄어쓰기 무시, 비면 null, 숫자 아님·범위 밖이면 NaN(lo는 pos면 초과, 아니면 이상)
function calcNum(v, [lo, hi], pos = false) {
  const s = String(v ?? '').replace(/[\s,원주%]/g, '');
  if (s === '') return null;
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(s)) return NaN;
  const n = Number(s);
  return (pos ? n > lo : n >= lo) && n <= hi ? n : NaN;
}
// 저장된 글 → { r, c, t }(%) — 깨졌거나 범위 밖이면 그 값만 기본값
function calcParse(raw) {
  let o = null;
  try { o = JSON.parse(raw || 'null'); } catch { o = null; }
  const ok = (k) => o && typeof o[k] === 'number' && Number.isFinite(o[k]) && o[k] >= CALC_LIM[k][0] && o[k] <= CALC_LIM[k][1];
  return { r: ok('r') ? o.r : CALC_DEF.r, c: ok('c') ? o.c : CALC_DEF.c, t: ok('t') ? o.t : CALC_DEF.t };
}
const calcPct = (v) => `${v > 0 ? '+' : v < 0 ? '-' : ''}${Math.abs(v).toFixed(2)}%`;
// 칸에 다시 채울 글 — 수수료·거래세는 소수 둘째 자리까지는 늘 보이게(0.2 → 0.20 · 0.0140527은 그대로), 목표는 그대로
const calcShow = (k, n) => (k === 'r' ? String(n) : n.toFixed(Math.min(10, Math.max(2, (String(n).split('.')[1] || '').length))));
const calcWon = (v, signed = false) => { const r = Math.round(v) || 0; return `${r > 0 && signed ? '+' : r < 0 ? '-' : ''}${Math.abs(r).toLocaleString('ko-KR')}원`; };
// 계산 결과 → 칸 안 글(HTML) — 매수가가 비면 안내, 숫자가 틀리면 고칠 곳
function calcView(raw) {
  const B = calcNum(raw.B, CALC_LIM.B, true), q = calcNum(raw.q, CALC_LIM.q, true);
  const r = calcNum(raw.r, CALC_LIM.r), c = calcNum(raw.c, CALC_LIM.c), t = calcNum(raw.t, CALC_LIM.t);
  const bad = Object.entries({ B, q, r, c, t }).filter(([k, v]) => Number.isNaN(v) || (v === null && k !== 'q' && k !== 'B')).map(([k]) => k);
  if (bad.length) return { bad, html: '<div class="calc-why">빨간 칸의 숫자를 확인해 주세요 — 매수가·수량은 0보다 크게, 목표는 -50~100%, 수수료·거래세는 0~1%</div>' };
  if (B === null) return { bad, html: '<div class="calc-why">매수가를 넣으면 목표 수익에 수수료·세금까지 넣은 매도 주문가를 계산해요</div>' };
  const k = calcSell(B, r / 100, c / 100, t / 100, q);
  if (!k) return { bad: ['c', 't'], html: '<div class="calc-why">수수료·거래세 값을 확인해 주세요</div>' };
  const cls = k.per > 0 ? 'up-c' : k.per < 0 ? 'down-c' : 'muted';
  const gain = k.total !== null ? `${calcWon(k.total, true)} (${calcPct(k.pct)})` : `1주 ${calcWon(k.per, true)} (${calcPct(k.pct)})`;
  return {
    bad,
    html: `<div class="calc-big"><span class="l">매도 주문가</span><b>${calcWon(k.sell)}</b></div>`
      + `<div>순이익 <b class="${cls}">${gain}</b> · 본전 ${calcWon(k.be)}</div>`
      + `<div class="calc-why">정확히는 ${calcWon(k.exact)} → 호가 ${k.tick.toLocaleString('ko-KR')}원 단위로 올림 · 수수료 끝전 처리로 몇 원 다를 수 있어요 · ETF는 호가 단위가 달라요</div>`,
  };
}
const _calcPop = $('#calcPop'), _calcBtn = $('#calcBtn');
const _calcIn = { B: $('#calcB'), q: $('#calcQ'), r: $('#calcR'), c: $('#calcC'), t: $('#calcT') };
function calcRender() {
  if (!_calcPop) return;
  const raw = Object.fromEntries(Object.entries(_calcIn).map(([k, el]) => [k, el ? el.value : '']));
  const v = calcView(raw);
  for (const [k, el] of Object.entries(_calcIn)) if (el) el.classList.toggle('bad', v.bad.includes(k));
  const out = $('#calcOut');
  if (out) out.innerHTML = v.html;
  // 목표·수수료·거래세는 맞는 값일 때만 기억(매수가·수량은 기억하지 않음)
  const r = calcNum(raw.r, CALC_LIM.r), c = calcNum(raw.c, CALC_LIM.c), t = calcNum(raw.t, CALC_LIM.t);
  if ([r, c, t].every((n) => typeof n === 'number' && Number.isFinite(n))) {
    try { localStorage.setItem(CALC_KEY, JSON.stringify({ r, c, t })); } catch { /* 저장 못 해도 계산은 됨 */ }
  }
}
function calcOpen(open) {
  if (!_calcPop || !_calcBtn) return;
  _calcPop.hidden = !open;
  _calcBtn.setAttribute('aria-expanded', String(open));
  if (open) { calcRender(); _calcIn.B?.focus(); } else _calcBtn.focus();
}
if (_calcPop) {
  let saved = { ...CALC_DEF };
  try { saved = calcParse(localStorage.getItem(CALC_KEY)); } catch { /* 기본값 */ }
  for (const k of ['r', 'c', 't']) if (_calcIn[k]) _calcIn[k].value = calcShow(k, saved[k]);
  _calcBtn?.addEventListener('click', () => calcOpen(_calcPop.hidden));
  $('#calcClose')?.addEventListener('click', () => calcOpen(false));
  for (const el of Object.values(_calcIn)) el?.addEventListener('input', calcRender);
  // 매수가는 칸을 떠날 때 쉼표를 넣어 보기 좋게(52300 → 52,300)
  _calcIn.B?.addEventListener('blur', () => { const n = calcNum(_calcIn.B.value, CALC_LIM.B, true); if (typeof n === 'number' && Number.isFinite(n)) _calcIn.B.value = n.toLocaleString('ko-KR', { maximumFractionDigits: 2 }); });
  _calcPop.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); calcOpen(false); } });
}

// ---------- 화면 테마(밝게 · 어둡게) ----------
// theme.js가 <head>에서 먼저 정한 테마를 버튼으로 바꾼다. 차트는 캔버스라 테마가 바뀌면 새 색으로 다시 그린다.
const _themeBtn = $('#themeBtn');
function syncThemeBtn() {
  if (!_themeBtn) return;
  const dark = document.documentElement.getAttribute('data-theme') === 'dark';
  const label = dark ? '밝은 화면으로' : '어두운 화면으로';
  _themeBtn.title = label; _themeBtn.setAttribute('aria-label', label);
  _themeBtn.querySelector('use')?.setAttribute('href', dark ? '#i-sun' : '#i-moon');
}
_themeBtn?.addEventListener('click', () => { if (window.stockTheme) window.stockTheme.toggle(); });
document.addEventListener('themechange', () => { syncThemeBtn(); hideTip(); redrawCharts(); });
syncThemeBtn();

tick();
restartTimer();
