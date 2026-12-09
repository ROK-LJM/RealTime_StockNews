// pages/scripts/alerts.mjs — 텔레그램 알림 네 가지(update.yml이 정규 회차 뒤와 아침 집중 갱신 눈금마다 부른다 — runAll이 차례로, 하나가 실패해도 나머지는 돈다)
//  ① 아침 조건 알림(123차, 11/27 사용자 요청 — 평일 08:00~10:00)
//  ② 지수 급변(153차, 12/4 사용자 요청 — 장중 코스피·코스닥 등락이 30분 새 1.5%p 넘게 바뀌면 · 그 뒤 AI 원인 한 번 더)
//  ③ 장 마감 뒤 새 소식(153차, 12/4 사용자 요청 — 내 종목 주요 공시·'[단독]' 기사를 들어오는 대로 · 밤 22시~아침 7시 것은 7시에 모아서)
//  ④ 장중 내 종목 급변(188차, 12/9 사용자 요청 — 국내 정규장 동안 내 국내 종목 등락이 ±5%의 배수를 처음 넘으면 · 오늘 이유와 함께, 이유가 늦으면 한 번 더)
// ① 국내 종목이 정한 조건을 처음 넘으면 텔레그램으로 알린다: 등락(전날 종가 대비) +N% · 시가 대비 +N%(장 시작 뒤 추가 상승) ·
// 넥스트레이드 프리마켓 +N%(08:00~08:50, 국내 첫 체결 전에만 — 9시 뒤 남아 있는 프리마켓 값으론 안 보냄).
// 같은 종목·같은 조건은 하루 한 번(보낸 기록 state/alerts.json — 사이트엔 안 올림), 한 번에 걸린 것은 한 메시지로 묶는다.
// 기준 숫자는 config/alerts.json(없거나 이상하면 기본 — 등락 3% · 시가 대비 2% · 프리마켓 2% · 지수 급변 1.5%p).
// 텔레그램 봇 토큰·대화 번호는 저장소 Secret(TELEGRAM_BOT_TOKEN · TELEGRAM_CHAT_ID)에서만 읽는다 — 없으면 아무것도 보내지 않고 끝(기록도 안 씀).
// 보내기에 실패하면 기록하지 않아 다음에 다시 보낸다 · 어떤 오류도 회차를 실패로 만들지 않는다.
// 이 알림은 지금까지의 움직임·소식을 알려 줄 뿐 사거나 팔라는 신호가 아니다.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { krHours } from './aibudget.mjs';
import { writeJsonAtomic } from './util.mjs';
import { causeWords, headDir, nameDir, plainEnd, themeSince, firstNews, inKrRegular, sameStory } from './sources.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SITE = 'https://rok-ljm.github.io/RealTime_StockNews/';
export const ALERT_DEFAULTS = { pct: 3, fromOpen: 2, pre: 2, idx: 1.5 };
const KST_MS = 9 * 3600e3;
const num = (v) => Number(String(v ?? '').replace(/,/g, ''));
const kstDay = (ms) => new Date(ms + KST_MS).toISOString().slice(0, 10);
const kstHm = (ms) => new Date(ms + KST_MS).toISOString().slice(11, 16);
const sign = (v, d = 2) => `${v >= 0 ? '+' : ''}${v.toFixed(d)}%`;

// 아침 창 — 평일 08:00~10:00(늦게 여는 날은 09:00~11:00 — krHours, 화면 아침 흐름과 같음)
export function alertWindow(now) {
  const k = new Date(now + KST_MS), min = k.getUTCHours() * 60 + k.getUTCMinutes(), late = krHours(now)[0] - 9 * 60;
  return k.getUTCDay() !== 0 && k.getUTCDay() !== 6 && min >= 8 * 60 + late && min < 10 * 60 + late;
}

// 기준 숫자 — 설정 값이 0보다 크고 30 미만일 때만, 아니면 기본
export function alertRules(cfg) {
  const out = { ...ALERT_DEFAULTS };
  for (const k of Object.keys(out)) { const v = Number(cfg && cfg[k]); if (Number.isFinite(v) && v > 0 && v < 30) out[k] = v; }
  return out;
}

// 새로 걸린 알림 — quotes: quotes.json의 quotes, sent: 오늘 보낸 '코드|종류' 모음
export function findAlerts(quotes, rules, sent, now) {
  const day = kstDay(now), out = [];
  for (const q of quotes || []) {
    if (!q || !q.ok || q.market !== 'KR') continue;
    const has = (kind) => sent.has(`${q.code}|${kind}`);
    if (q.marketStatus === 'OPEN' && Number.isFinite(q.changePct) && Number.isFinite(q.price)) {
      if (!has('pct') && q.changePct >= rules.pct) out.push({ code: q.code, kind: 'pct', q });
      if (!has('fromOpen') && q.open > 0) { const fo = (q.price / q.open - 1) * 100; if (fo >= rules.fromOpen) out.push({ code: q.code, kind: 'fromOpen', q, fo }); }
    }
    const o = q.over, at = Date.parse(o && o.localTradedAt);
    if (!has('pre') && o && o.tradingSessionType === 'PRE_MARKET' && num(o.accumulatedTradingVolumeRaw) > 0 && Number.isFinite(at) && kstDay(at) === day && q.marketStatus === 'PREOPEN') {
      const p = num(o.fluctuationsRatio);
      if (Number.isFinite(p) && p >= rules.pre) out.push({ code: q.code, kind: 'pre', q, p });
    }
  }
  return out;
}

// 메시지 — 머리 '[아침 알림 09:07]' · 걸린 것마다 한 줄 · 끝에 대시보드 주소
export function alertText(found, rules, now) {
  const lines = found.map((a) => {
    const q = a.q, nm = q.name || q.code;
    if (a.kind === 'pre') return `${nm} 프리마켓 ${sign(a.p)} — ${rules.pre}% 넘음 (${num(q.over.overPrice).toLocaleString('ko-KR')}원)`;
    const fh = q.high > 0 ? (q.price / q.high - 1) * 100 : null;
    const high = fh == null ? '' : fh > -0.05 ? '지금이 고가' : `고가 대비 ${sign(fh, 1)}`;
    if (a.kind === 'fromOpen') return `${nm} 시가 대비 ${sign(a.fo, 1)} — ${rules.fromOpen}% 넘음 (지금 ${sign(q.changePct)}${high ? ` · ${high}` : ''})`;
    const fo = q.open > 0 ? `시가 대비 ${sign((q.price / q.open - 1) * 100, 1)}` : '';
    const extra = [fo, high].filter(Boolean).join(' · ');
    return `${nm} ${sign(q.changePct)} — 등락 ${rules.pct}% 넘음${extra ? ` (${extra})` : ''}`;
  });
  return `[아침 알림 ${kstHm(now)}]\n${lines.join('\n')}\n${SITE}`;
}

// 텔레그램 값 — 봇 토큰·대화 번호가 둘 다 있을 때만(저장소 Secret)
const telegramOf = (env) => { const token = String(env.TELEGRAM_BOT_TOKEN || '').trim(), chat = String(env.TELEGRAM_CHAT_ID || '').trim(); return token && chat ? { token, chat } : null; };

export async function sendTelegram(token, chatId, text) {
  const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j || j.ok !== true) throw new Error(`텔레그램 보내기 실패(${res.status})`); // 토큰이 든 주소는 남기지 않는다
}

export async function runAlerts({ root = ROOT, now = Date.now(), env = process.env } = {}) {
  const tg = telegramOf(env);
  if (!tg) return '설정 없음';
  if (!alertWindow(now)) return '창 밖';
  const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
  const quotes = readJson(path.join(root, 'docs', 'data', 'quotes.json'));
  if (!quotes || !Array.isArray(quotes.quotes)) return '시세 없음';
  const statePath = path.join(root, 'state', 'alerts.json'), day = kstDay(now), st = readJson(statePath);
  const sent = new Set(st && st.day === day && Array.isArray(st.sent) ? st.sent : []);
  const rules = alertRules(readJson(path.join(root, 'config', 'alerts.json')));
  const found = findAlerts(quotes.quotes, rules, sent, now);
  if (!found.length) return '새 알림 없음';
  await sendTelegram(tg.token, tg.chat, alertText(found, rules, now));
  for (const a of found) sent.add(`${a.code}|${a.kind}`);
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  writeJsonAtomic(statePath, { day, sent: [...sent] });
  return `보냄 ${found.length}`;
}

// ---------- ② 지수 급변(153차) ----------
// 12/4 사용자 요청('갑자기 확 떨어질 때 난 이유조차 몰랐던 거야 · 이런 소식을 바로바로 알고자 한 건데') — 그날 코스피·코스닥이 오픈AI 매출 부진 소식에 11시 넘어
// 급락했는데 원인 기사는 11:45·12:50에야 나왔고 화면 AI 핵심은 그 뒤에 바뀌었다. 장중 코스피·코스닥 등락이 30분 새 1.5%p 넘게 바뀌면(사용자가 고름 — 11/20~12/4
// 11거래일 되짚기에서 하루 0~4번, 12/4엔 코스피 09:50 +1.51·11:31 -1.84·14:35 -1.62%p와 코스닥 11:31 -1.65%p) 바로 알린다: 지금까지 나온 오늘 지수 기사 제목
// (급변 방향과 반대인 것은 빼고 원인 말 든 것 먼저 · 지수마다 2건)과, 급변하는 사이(30분 전 값 뒤)에 만든 AI 핵심이 있으면 그것도. 같은 지수·같은 방향은 60분에 한 번.
// 알린 뒤 2시간 안에 AI가 새로 판단하면(요약이 다르면) '[지수 급변 원인]'으로 한 번 더(지수마다 한 번 — 원인 기사가 늦게 나와도 받도록).
// 등락 기록은 회차마다(5분 · 아침 8~10시엔 1분) 장중(OPEN) 값을 state/idxjump.json에 40분치 남긴다 — 30분 전 값은 30분 안에서 가장 이른 것(5분 눈금이면 딱 30분 전 · 그 값이 빠졌으면 그다음 것)
export const IDX_WIN_MS = 30 * 60e3, IDX_COOL_MS = 60 * 60e3, IDX_FOLLOW_MS = 120 * 60e3, IDX_KEEP_MS = 40 * 60e3;
const IDX = [['KOSPI', '코스피'], ['KOSDAQ', '코스닥']], IDX_NAME = Object.fromEntries(IDX);
const pp = (v) => `${v > 0 ? '+' : ''}${v.toFixed(2)}%p`;
// 출처 이름 — 구글 뉴스가 이름 대신 주소를 줄 때는 앞뒤를 뗀다(화면 srcName과 같음)
const srcOf = (s) => String(s ?? '').trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');
const readJsonFile = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const rulesOf = (root) => alertRules(readJsonFile(path.join(root, 'config', 'alerts.json')));

// 지금 지수 등락 — market.json indices에서 코스피·코스닥 · open이면 장중(OPEN)만
export function idxNow(market, open = true) {
  const out = {};
  for (const [key, name] of IDX) {
    const i = (market && Array.isArray(market.indices) ? market.indices : []).find((x) => x && x.name === name);
    if (i && Number.isFinite(i.changePct) && (!open || i.marketStatus === 'OPEN')) out[key] = i.changePct;
  }
  return out;
}

// 새 급변 — pts: 시각순 등락 기록(마지막이 지금) · last: '지수|방향' → 마지막으로 알린 시각 · th: 기준(%p)
export function findJumps(pts, last, now, th) {
  const out = [];
  for (const [key, name] of IDX) {
    const arr = (pts || []).filter((p) => p && Number.isFinite(p[key]) && p.t <= now);
    const cur = arr[arr.length - 1];
    if (!cur || cur.t !== now) continue;
    const base = arr.find((p) => p.t >= now - IDX_WIN_MS); // 30분 안 가장 이른 값(지금 값뿐이면 그 값 — 움직임 0)
    const d = Math.round((cur[key] - base[key]) * 100) / 100, s = Math.sign(d);
    if (s && Math.abs(d) >= th && !(now - (last[`${key}|${s}`] ?? -Infinity) < IDX_COOL_MS)) out.push({ key, name, d, pct: cur[key], baseAt: base.t });
  }
  return out;
}

// 알림에 붙일 기사 — 오늘(한국) 나온 지수 기사(봇이 받은 그 지수 기사 4건 — market.json briefs) 중 원인 말이 든 것(급변 방향과 반대가 아니면 언제 나왔든),
// 그다음 최근 2시간 안에 나온 그 지수(또는 증시) 기사로 급변과 같은 방향을 말하는 것. 방향은 지수 이름 바로 뒤의 말로(nameDir — '코스피 반도체주 강세에 …
// 5650선 상승, 코스닥은 소폭 내려'는 코스피엔 오름). 원인 말 든 것 먼저, 같으면 새것부터 2건 — 12/4 11:31 코스피 급락 되짚기에서 오전 기사 '…7거래일째 오르며
// 5,600선 탈환'·'…5650선 상승, 코스닥은 소폭 내려'가 붙고, 14:35엔 지수 얘기가 아닌 'SK텔레콤: 급락에도 버티는 비결은…'이 붙던 것.
// 방향만 맞는 기사 중 물음·전망 글('[굿모닝 증시]단기 급등 피로감에…코스피 숨고르기 장세 전망')은 뺀다
export const IDX_HEAD_FRESH_MS = 2 * 3600e3;
const IDX_ASK_RE = /[?？]|[가-힣]까\s*$|전망\s*$/;
export function jumpHeads(reason, j, now) {
  const day = kstDay(now), s = Math.sign(j.d);
  return (reason && Array.isArray(reason.headlines) ? reason.headlines : [])
    .filter((h) => h && h.title && Number.isFinite(h.pubMs) && kstDay(h.pubMs) === day && h.pubMs <= now + 600e3)
    .map((h) => ({ h, dir: nameDir(h.title, [j.name]), c: causeWords(h.title).length ? 1 : 0 }))
    .filter((x) => x.dir !== -s && (x.c || (x.dir === s && now - x.h.pubMs <= IDX_HEAD_FRESH_MS && !IDX_ASK_RE.test(x.h.title) && (x.h.title.includes(j.name) || /증시|주식\s?시장/.test(x.h.title)))))
    .sort((a, b) => b.c - a.c || b.h.pubMs - a.h.pubMs).slice(0, 2).map((x) => x.h);
}
// AI 핵심 한 문장(문장 끝은 화면처럼 뗌) · since 뒤에 만들었고 급변 방향(s)과 거꾸로 말하지 않는 것만(없으면 '') — AI 핵심은 그날 전체 움직임을 설명해서,
// 오른 날의 급락(12/4 11:31 코스피 +2.7%→+0.85%)엔 '외국인 매수와 미국 반도체 훈풍에 코스피 상승'처럼 거꾸로 말한다(그럴 땐 붙이지 않고 다음 판단을 기다림)
const aiSum = (r) => (r && r.ai && r.ai.summary ? plainEnd(r.ai.summary) : '');
const aiAgainst = (sum, s) => headDir(sum) === -s;
export const aiSince = (r, since, s) => (r && Number.isFinite(r.aiAt) && r.aiAt >= since && !aiAgainst(aiSum(r), s) ? aiSum(r) : '');

export function jumpText(jumps, briefs, now) {
  const lines = [`[지수 급변 ${kstHm(now)}]`];
  for (const j of jumps) {
    const r = briefs.get(j.key)?.reason, heads = jumpHeads(r, j, now), ai = aiSince(r, j.baseAt, Math.sign(j.d));
    lines.push(`${j.name} 30분 새 ${pp(j.d)} (지금 ${sign(j.pct)})`);
    for (const h of heads) lines.push(`· ${h.title} — ${[srcOf(h.source), kstHm(h.pubMs)].filter(Boolean).join(' ')}`);
    if (!heads.length) lines.push('· 아직 이 움직임을 다룬 기사 없음');
    if (ai) lines.push(`AI 핵심(${kstHm(r.aiAt)} 분석): ${ai}`);
  }
  lines.push('AI 원인 분석이 새로 나오면 한 번 더 알려 드려요');
  lines.push(SITE);
  return lines.join('\n');
}

// 원인 한 번 더 — due: 기다리던 것 중 AI가 새로 판단한 것 · cur: 지금 등락(마감 뒤면 마감 값)
export function followText(due, briefs, cur, now) {
  const lines = [`[지수 급변 원인 ${kstHm(now)}]`];
  for (const w of due) {
    const r = briefs.get(w.key)?.reason, p = cur[w.key];
    lines.push(`${IDX_NAME[w.key]} AI 핵심(${kstHm(r.aiAt)} 분석${Number.isFinite(p) ? `, 지금 ${sign(p)}` : ''}): ${aiSum(r)}`);
    for (const it of (Array.isArray(r.ai.items) ? r.ai.items : []).filter((x) => x && x.title).slice(0, 2)) lines.push(`· ${it.title}${it.source ? ` — ${srcOf(it.source)}` : ''}`);
  }
  lines.push(SITE);
  return lines.join('\n');
}

export async function runIndexJump({ root = ROOT, now = Date.now(), env = process.env } = {}) {
  const tg = telegramOf(env);
  if (!tg) return '설정 없음';
  const market = readJsonFile(path.join(root, 'docs', 'data', 'market.json'));
  if (!market || !Array.isArray(market.indices)) return '지수 없음';
  const statePath = path.join(root, 'state', 'idxjump.json'), st = readJsonFile(statePath) || {};
  const pt = idxNow(market), open = Object.keys(pt).length > 0;
  const pts = (Array.isArray(st.pts) ? st.pts : []).filter((p) => p && Number.isFinite(p.t) && p.t < now && now - p.t <= IDX_KEEP_MS);
  if (open) pts.push({ t: now, ...pt });
  const last = Object.fromEntries(Object.entries(st.last && typeof st.last === 'object' ? st.last : {}).filter(([, t]) => Number.isFinite(t) && now - t < IDX_COOL_MS));
  let wait = (Array.isArray(st.wait) ? st.wait : []).filter((w) => w && IDX_NAME[w.key] && Number.isFinite(w.at) && now - w.at < IDX_FOLLOW_MS);
  const briefs = new Map((Array.isArray(market.briefs) ? market.briefs : []).filter((b) => b && b.key).map((b) => [b.key, b]));
  const jumps = open ? findJumps(pts, last, now, rulesOf(root).idx) : [];
  let a = 0, b = 0, err = null;
  if (jumps.length) {
    try {
      await sendTelegram(tg.token, tg.chat, jumpText(jumps, briefs, now));
      for (const j of jumps) {
        const r = briefs.get(j.key)?.reason;
        last[`${j.key}|${Math.sign(j.d)}`] = now;
        wait = wait.filter((w) => w.key !== j.key);
        wait.push({ key: j.key, s: Math.sign(j.d), at: now, aiAt: r && Number.isFinite(r.aiAt) ? r.aiAt : 0, sum: aiSince(r, j.baseAt, Math.sign(j.d)) });
      }
      a = jumps.length;
    } catch (e) { err = e; }
  }
  // 알린 뒤 AI가 새로 판단했으면 — 요약이 알릴 때와 같거나 급변 방향과 거꾸로 말하면 그 판단 시각만 적고 계속 기다린다
  const due = [];
  for (const w of wait) {
    const r = briefs.get(w.key)?.reason;
    if (!r || !Number.isFinite(r.aiAt) || !(r.aiAt > w.aiAt) || !aiSum(r)) continue;
    if (aiSum(r) === w.sum || aiAgainst(aiSum(r), w.s)) { w.aiAt = r.aiAt; continue; }
    due.push(w);
  }
  if (due.length && !err) {
    try {
      await sendTelegram(tg.token, tg.chat, followText(due, briefs, idxNow(market, false), now));
      wait = wait.filter((w) => !due.includes(w));
      b = due.length;
    } catch (e) { err = e; }
  }
  const next = { pts, last, wait };
  if (JSON.stringify(next) !== JSON.stringify(st)) { fs.mkdirSync(path.dirname(statePath), { recursive: true }); writeJsonAtomic(statePath, next); }
  if (err) throw err; // 실패 — 쉼·기다림은 안 적고 등락 기록만 남김(움직임이 이어지면 다음 회차에 다시)
  return a || b ? `보냄 급변 ${a} · 원인 ${b}` : open ? '새 알림 없음' : '장 밖';
}

// ---------- ③ 장 마감 뒤·장중 새 소식(153차·183차) ----------
// 12/4 사용자 요청('남들은 빠르게 확인 못 하는 영향력 큰 소식' — '바로 받기'를 고름) — 지난 국내 장 마감 뒤(큰 소식과 같은 기간 — themeSince) 들어온 내 종목 주요 공시와
// '[단독]' 기사(sources.mjs firstNews — 화면 '새 공시·단독' 띠와 같은 고르기)를 들어오는 대로 보낸다. 183차(12/9 사용자 '주식은 정보를 누가 더 빨리 얻느냐') — 국내 정규장
// 시간에 나온 것도 바로 보낸다(예전엔 '장중 소식은 화면에서'라 안 보냄 — 12/9 09:30 한화오션 단일판매ㆍ공급계약체결·12/7 10:15 삼성전자 조회공시요구 같은 것,
// 12/4~12/9 4거래일 5건). config/alerts.json의 live가 false면 장중 것은 안 보낸다(그때도 봇이 확인한 휴장일은 정규장 아님 · 개장 전 소식은 개장 뒤 회차에도 보냄).
// 머리는 국내 정규장 시간이면 '[장중 새 소식 …]', 아니면 '[장 마감 뒤 새 소식 …]'. 밤 22시~아침 7시엔 보내지 않고 모아 두었다가 7시 뒤 첫 회차에 한 번에.
// 같은 것은 한 번만(보낸 기록 state/nightnews.json — id와 그 소식의 시각, 기간보다 사흘 넘게 앞선 것은 지움). 한 메시지에 8건까지(넘으면 나눠 보냄).
// 공시는 봇이 확인해 처음 본 시각(평일 07~20시 5분마다·그 밖엔 15분마다 — 182차), 기사는 발행 시각(11/16~12/4 내 종목 주요 공시 58건 중 36건이 장 마감 뒤에 처음 보였다 — 148차)
export const NIGHT_PER_MSG = 8;
export const quietHour = (now) => { const h = new Date(now + KST_MS).getUTCHours(); return h >= 22 || h < 7; };
// 장중 새 소식을 보낼지(183차) — config/alerts.json의 live가 false(또는 'false')일 때만 끔, 없거나 다른 값이면 켬
export const liveOn = (cfg) => !(cfg && (cfg.live === false || cfg.live === 'false'));
// 같은 소식은 제목이 조금 달라도 한 번만(184차 — 종목 뉴스를 네이버 증권과 구글 두 곳에서 받아, 먼저 들어온 네이버 기사와 다음 회차에 남은 구글 기사의
// 제목이 조금 다를 수 있다): 기사(N:)는 이미 보낸 기사나 이번에 앞서 고른 기사와 같은 소식(sameStory)이면 뺀다
export function nightPicks(quotes, news, disc, now, closedKR = '', sent = new Map(), live = true) {
  const seen = [...sent.keys()].filter((k) => k.startsWith('N:')).map((k) => k.slice(2));
  const fresh = (x) => {
    if (!x.id.startsWith('N:')) return true;
    if (seen.some((t) => sameStory(t, x.t))) return false;
    seen.push(x.t); return true;
  };
  return firstNews(quotes, news, disc, themeSince(now, closedKR), now).filter((x) => (live || !(inKrRegular(x.ms) && kstDay(x.ms) !== closedKR)) && !sent.has(x.id)).filter(fresh);
}
export function nightText(list, now, closedKR = '') {
  const when = (ms) => { const d = kstDay(ms); return d === kstDay(now) ? kstHm(ms) : `${+d.slice(5, 7)}/${+d.slice(8, 10)} ${kstHm(ms)}`; };
  const lines = [`[${inKrRegular(now) && kstDay(now) !== closedKR ? '장중 새 소식' : '장 마감 뒤 새 소식'} ${kstHm(now)}]`];
  for (const x of list) {
    lines.push(`${x.t} — ${[srcOf(x.src), when(x.ms)].filter(Boolean).join(' ')}`);
    if (x.link) lines.push(x.link);
  }
  lines.push(SITE);
  return lines.join('\n');
}
export async function runNightNews({ root = ROOT, now = Date.now(), env = process.env } = {}) {
  const tg = telegramOf(env);
  if (!tg) return '설정 없음';
  if (quietHour(now)) return '밤 시간 — 7시에 모아서';
  const data = (f) => readJsonFile(path.join(root, 'docs', 'data', f));
  const quotes = data('quotes.json');
  if (!quotes || !Array.isArray(quotes.quotes)) return '시세 없음';
  const closedKR = (quotes.closed && quotes.closed.KR) || '';
  const statePath = path.join(root, 'state', 'nightnews.json'), st = readJsonFile(statePath) || {};
  const keepFrom = themeSince(now, closedKR) - 3 * 86400e3;
  const sent = new Map(Object.entries(st.sent && typeof st.sent === 'object' ? st.sent : {}).filter(([, t]) => Number.isFinite(t) && t >= keepFrom));
  const live = liveOn(readJsonFile(path.join(root, 'config', 'alerts.json')));
  const list = nightPicks(quotes.quotes, data('news.json') || {}, data('disclosures.json') || {}, now, closedKR, sent, live);
  let n = 0, err = null;
  for (let i = 0; i < list.length && !err; i += NIGHT_PER_MSG) {
    const part = list.slice(i, i + NIGHT_PER_MSG);
    try {
      await sendTelegram(tg.token, tg.chat, nightText(part, now, closedKR));
      for (const x of part) sent.set(x.id, x.ms);
      n += part.length;
    } catch (e) { err = e; }
  }
  const next = { sent: Object.fromEntries(sent) };
  if (JSON.stringify(next) !== JSON.stringify({ sent: st.sent || {} })) { fs.mkdirSync(path.dirname(statePath), { recursive: true }); writeJsonAtomic(statePath, next); }
  if (err) throw err; // 실패한 묶음은 안 적어 다음 회차에 다시
  return n ? `보냄 ${n}` : '새 소식 없음';
}

// ---------- ④ 장중 내 종목 급변(188차) ----------
// 12/9 사용자 요청('있으면 도움될 기능' 1번 — 미국 종목은 안 함: 사용자가 미장을 안 한다) — 종목 가격 알림은 아침 8~10시에 오를 때만(①)이라 오후에 내 종목이 -5% 빠져도
// 사이트를 열기 전엔 몰랐다. 국내 정규장(장중 OPEN · 첫 체결 뒤) 동안 내 국내 종목 등락(전날 종가 대비)이 기준(config/alerts.json move, 기본 5%)의 배수(5·10·15·20·25%)를
// 처음 넘으면 바로 알린다. 같은 종목·방향·단계는 하루 한 번(보낸 기록 state/stockmoves.json — 한 회차 사이에 두 단계를 건너뛰면 높은 단계 하나만), 한 번에 걸린 것은
// 한 메시지로(8종목씩 나눔). 이유는 봇의 급등락 기록(moves.json — 화면 '지난 급등락'과 같은 고르기: AI 진단 > 공시 > 기사 > 시장 흐름)의 오늘 줄 — AI 진단이 지금 방향과
// 거꾸로 말하면 안 붙인다. 이유가 없거나 시장 흐름뿐이면 2시간 안에 AI 진단·공시·기사 이유가 생길 때 '[장중 급변 이유]'로 한 번 더(그때 방향이 바뀌었으면 안 보냄).
// 아침 조건 알림(①)이 같은 종목 '등락 +N%'를 이미 보냈으면 그 기준 아래 오름 단계는 보낸 것으로 친다(같은 움직임을 두 번 알리지 않게 — 둘 다 기본 5%).
// 시세 파일이 20분 넘게 묵었으면(봇이 시세를 못 받은 회차) 보지 않는다. move가 false(또는 0)면 끔. 이 알림도 사거나 팔라는 신호가 아니다.
export const MOVE_DEFAULT = 5, MOVE_MAX = 30, MOVE_PER_MSG = 8, MOVE_FOLLOW_MS = 2 * 3600e3, MOVE_STALE_MS = 20 * 60e3;
export function moveStep(cfg) {
  const v = cfg ? cfg.move : undefined;
  if (v === false || v === 'false' || v === 0 || v === '0') return 0;
  const n = typeof v === 'number' || (typeof v === 'string' && v.trim() !== '') ? Number(v) : NaN; // true·빈칸·없음은 기본
  return Number.isFinite(n) && n > 0 && n < MOVE_MAX ? n : MOVE_DEFAULT;
}
// 넘은 단계 — |등락|이 기준의 몇 배를 넘었는지(30% 아래 배수까지 — 기준 5면 5·10·15·20·25%, 30% 넘는 신규 상장 첫날도 25% 단계)
const stepOf = (k, step) => Math.round(k * step * 100) / 100;
export function moveLevel(pct, step) {
  if (!Number.isFinite(pct) || !(step > 0)) return 0;
  let k = 0;
  while (stepOf(k + 1, step) < MOVE_MAX && Math.abs(pct) >= stepOf(k + 1, step)) k++;
  return k;
}
// 새로 넘은 것 — quotes: quotes.json의 quotes · sent: 오늘 보낸 '코드|방향|단계' · morning: 오늘 아침 알림이 보낸 '코드|종류' · pctRule: 아침 '등락' 기준.
// cover: 아침 알림이 이미 알린 움직임(보내지 않고 보낸 것으로만 적음)
export function findMoves(quotes, step, sent, morning, pctRule, now) {
  const kr = (quotes || []).filter((q) => q && q.ok && q.market === 'KR');
  const fresh = Math.max(...kr.map((q) => Date.parse(q.asOf)).filter(Number.isFinite));
  if (!Number.isFinite(fresh) || now - fresh > MOVE_STALE_MS) return [];
  const day = kstDay(now), out = [];
  for (const q of kr) {
    const t = Date.parse(q.asOf);
    if (q.marketStatus !== 'OPEN' || !(q.volume > 0) || !Number.isFinite(q.changePct) || !(q.price > 0) || !Number.isFinite(t) || kstDay(t) !== day) continue;
    const s = Math.sign(q.changePct), k = moveLevel(q.changePct, step);
    if (!s || !k || sent.has(`${q.code}|${s}|${k}`)) continue;
    out.push({ code: q.code, q, s, k, cover: s > 0 && morning.has(`${q.code}|pct`) && stepOf(k, step) <= pctRule });
  }
  return out;
}
// 오늘 이유 — 급등락 기록(moves.json)의 그 종목 오늘(YYYYMMDD) 줄. AI 진단이 지금 방향과 거꾸로 말하면 없음
export function moveWhyOf(moves, code, ymd, pct) {
  const e = (moves && Array.isArray(moves[code]) ? moves[code] : []).find((x) => x && x.d === ymd && x.r);
  if (!e || (e.s === 'ai' && headDir(String(e.r)) === -Math.sign(pct))) return null;
  return { r: String(e.r), s: String(e.s || '') };
}
const WHY_RANK = { ai: 3, disc: 2, news: 1 };
export const whyRank = (w) => (!w ? -1 : WHY_RANK[w.s] || 0); // 시장 흐름·모르는 출처는 0 — 1 아래면 이유를 더 기다림
const WHY_LAB = { ai: 'AI 진단', news: '기사', mkt: '시장 흐름' };
const whyLine = (w) => (w.s === 'disc' ? `· 공시 ${w.r}` : `· ${WHY_LAB[w.s] || '이유'}: ${w.r}`);
const won = (v) => `${Math.round(v).toLocaleString('ko-KR')}원`;
export function moveText(list, step, whys, now) {
  const lines = [`[장중 급변 ${kstHm(now)}]`];
  for (const m of list) {
    const q = m.q, w = whys.get(m.code);
    lines.push(`${q.name || q.code} ${sign(q.changePct)} — 등락 ${m.s > 0 ? '+' : '-'}${stepOf(m.k, step)}% 넘음 (${won(q.price)})`);
    lines.push(w ? whyLine(w) : '· 아직 이유 기사·공시 없음');
  }
  if (list.some((m) => whyRank(whys.get(m.code)) < 1)) lines.push('이유 기사·공시·AI 진단이 새로 나오면 한 번 더 알려 드려요');
  lines.push(SITE);
  return lines.join('\n');
}
export function moveFollowText(due, now) {
  const lines = [`[장중 급변 이유 ${kstHm(now)}]`];
  for (const d of due) { lines.push(`${d.name} (지금 ${sign(d.pct)})`); lines.push(whyLine(d.why)); }
  lines.push(SITE);
  return lines.join('\n');
}
export async function runStockMoves({ root = ROOT, now = Date.now(), env = process.env } = {}) {
  const tg = telegramOf(env);
  if (!tg) return '설정 없음';
  const cfg = readJsonFile(path.join(root, 'config', 'alerts.json')), step = moveStep(cfg);
  if (!step) return '꺼 둠';
  const data = (f) => readJsonFile(path.join(root, 'docs', 'data', f));
  const quotes = data('quotes.json');
  if (!quotes || !Array.isArray(quotes.quotes)) return '시세 없음';
  const day = kstDay(now), ymd = day.replace(/-/g, ''), statePath = path.join(root, 'state', 'stockmoves.json'), st = readJsonFile(statePath) || {};
  const today = st.day === day;
  const sent = new Set(today && Array.isArray(st.sent) ? st.sent : []);
  let wait = (today && Array.isArray(st.wait) ? st.wait : []).filter((w) => w && w.code && Number.isFinite(w.at) && now - w.at < MOVE_FOLLOW_MS);
  const ms = readJsonFile(path.join(root, 'state', 'alerts.json'));
  const morning = new Set(ms && ms.day === day && Array.isArray(ms.sent) ? ms.sent : []);
  const found = findMoves(quotes.quotes, step, sent, morning, alertRules(cfg).pct, now);
  const moves = data('moves.json') || {};
  const mark = (m) => { for (let k = 1; k <= m.k; k++) sent.add(`${m.code}|${m.s}|${k}`); };
  found.filter((m) => m.cover).forEach(mark);
  const send = found.filter((m) => !m.cover);
  const whys = new Map(send.map((m) => [m.code, moveWhyOf(moves, m.code, ymd, m.q.changePct)]));
  let a = 0, b = 0, err = null;
  for (let i = 0; i < send.length && !err; i += MOVE_PER_MSG) {
    const part = send.slice(i, i + MOVE_PER_MSG);
    try {
      await sendTelegram(tg.token, tg.chat, moveText(part, step, whys, now));
      for (const m of part) {
        const w = whys.get(m.code);
        mark(m);
        wait = wait.filter((x) => x.code !== m.code);
        if (whyRank(w) < 1) wait.push({ code: m.code, s: m.s, at: now });
      }
      a += part.length;
    } catch (e) { err = e; }
  }
  // 이유 한 번 더 — 기다리는 종목의 오늘 이유가 AI 진단·공시·기사로 생겼으면(방향이 그대로일 때만)
  const qBy = new Map(quotes.quotes.filter((q) => q && q.ok && q.market === 'KR').map((q) => [q.code, q]));
  const due = [];
  for (const w of wait) {
    const q = qBy.get(w.code);
    if (!q || !Number.isFinite(q.changePct) || Math.sign(q.changePct) !== w.s) continue;
    const why = moveWhyOf(moves, w.code, ymd, q.changePct);
    if (whyRank(why) >= 1) due.push({ w, name: q.name || q.code, pct: q.changePct, why });
  }
  if (due.length && !err) {
    try {
      await sendTelegram(tg.token, tg.chat, moveFollowText(due, now));
      wait = wait.filter((w) => !due.some((d) => d.w === w));
      b = due.length;
    } catch (e) { err = e; }
  }
  const next = { day, sent: [...sent], wait };
  if (JSON.stringify(next) !== JSON.stringify(st)) { fs.mkdirSync(path.dirname(statePath), { recursive: true }); writeJsonAtomic(statePath, next); }
  if (err) throw err; // 실패 — 그 묶음은 안 적어 다음 회차에 다시(그사이 보낸 묶음·아침 알림과 겹친 것은 적음)
  return a || b ? `보냄 급변 ${a} · 이유 ${b}` : found.length ? '아침 알림과 겹침' : '새 알림 없음';
}

// 넷을 차례로(정규 회차 뒤·아침 눈금마다) — 하나가 실패해도 나머지는 돈다. 반환: 갈래마다 '이름 결과'
export async function runAll(opts = {}) {
  const out = [];
  for (const [name, run] of [['아침', runAlerts], ['종목', runStockMoves], ['지수', runIndexJump], ['소식', runNightNews]]) {
    try { out.push(`${name} ${await run(opts)}`); } catch (e) { out.push(`${name} 오류 — ${e.message}`); }
  }
  return out;
}

// 연결 확인(124차 — Actions 탭 '텔레그램 연결 확인' → Run workflow): 넣은 값이 맞는지 확인 메시지 한 번 · 아침 창·조건·보낸 기록과 상관없음
export async function runTest({ root = ROOT, now = Date.now(), env = process.env } = {}) {
  const tg = telegramOf(env);
  if (!tg) return '설정 없음';
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'alerts.json'), 'utf8')); } catch {}
  const r = alertRules(cfg), live = liveOn(cfg), mv = moveStep(cfg);
  await sendTelegram(tg.token, tg.chat, `[연결 확인 ${kstHm(now)}]\n아침 조건 알림이 이 대화로 옵니다 — 평일 8~10시, 등락 +${r.pct}% · 시가 대비 +${r.fromOpen}% · 프리마켓 +${r.pre}%를 처음 넘으면(같은 종목·조건은 하루 한 번)\n`
    + `장중 종목 급변 — ${mv ? `국내 장중에 내 종목 등락이 ±${mv}%의 배수를 처음 넘으면(오늘 이유 · 같은 종목·방향·단계는 하루 한 번)` : '꺼 둠'}\n`
    + `지수 급변 — 장중 코스피·코스닥이 30분 새 ${r.idx}%p 넘게 움직이면(오늘 기사 제목 · AI 원인은 나오면 한 번 더)\n`
    + `장 마감 뒤·장중 새 소식 — 내 종목 주요 공시·[단독] 기사가 들어오는 대로(${live ? '' : '장중 것은 꺼 둠 · '}밤 22시~아침 7시 것은 7시에 모아서)\n${SITE}`);
  return '보냄';
}

// 직접 실행일 때만 — 알림(`node scripts/alerts.mjs` — 네 갈래 runAll)은 어떤 결과든 종료 코드 0(회차를 실패로 만들지 않음),
// 연결 확인(`--test`)은 값이 없거나 보내기에 실패하면 1(Actions에 빨간 X — 무엇이 문제인지 바로 보이게)
const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain && process.argv.includes('--test')) {
  runTest().then((r) => { console.log(`[alerts] 연결 확인 — ${r === '보냄' ? '확인 메시지를 보냈어요' : 'TELEGRAM_BOT_TOKEN·TELEGRAM_CHAT_ID Secret이 없어요'}`); process.exitCode = r === '보냄' ? 0 : 1; },
    (e) => { console.error('[alerts] 연결 확인 실패 —', e.message, '(토큰·대화 번호가 맞는지, 봇에게 먼저 말을 걸었는지 확인)'); process.exitCode = 1; });
} else if (isMain) {
  runAll().then((r) => console.log(`[alerts] ${new Date().toISOString()} ${r.join(' · ')}`), (e) => console.error('[alerts] 오류 —', e.message)).finally(() => { process.exitCode = 0; });
}
