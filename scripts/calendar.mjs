// pages/scripts/calendar.mjs — 공시 일정 달력(docs/data/calendar.json) — 내 종목의 앞으로의 일정과 지난 공시
//
// · 국내(OpenDART — 인증키 DART_API_KEY가 있을 때): 회사마다 최근 90일 공시 목록(거래소·주요사항·정기 공시 — 수가 많은 지분 공시는 뺌)을 받아
//   ① 공시한 날에 그 공시를 두고 ② 일정이 적힌 공시는 본문(공시서류원본, ZIP 속 XML)에서 날짜를 뽑아 그날에 일정을 둔다.
//   결산실적공시 예고 → 실적 발표 예정일 · 기업설명회(IR) → 일시 · 기준일 설정 → 기준일(사유로 배당·주총 구분) ·
//   배당 결정 → 배당 기준일·지급일 · 주총 소집 → 주총일·의결권 기준일 · 주식 소각·자기주식 취득/처분 → 기간·소각일 ·
//   유·무상증자 → 배정 기준일·납입일·신주 상장일 · 분할·병합·감자 → 신주 상장일.
//   원본 꼴(2026-10-23 봇 진단 diag로 확인 — 둘 다 UTF-8, ZIP에 본문 하나): 거래소 공시는 XForms HTML(소문자 태그, 태그마다 CRLF 줄바꿈·들여쓰기,
//   <style> 블록, 값은 span.xforms_input), 주요사항보고서는 DART XML(dart4 — TR·TD·TE·TU, LF 줄바꿈). 원본의 줄바꿈은 표의 줄이 아니다.
//   본문 형식(실측 2026-10 공시 원문): '3. 결산실적 공시예정일 | 2026-10-29', '1. 일시 및 장소 | 일시 | 2026-10-29 | 15:45',
//   '1. 기준일 | 2026-10-29', '2. 일시 | 2026-12-11 | 09 : 00', '5. 소각을 위한 자기주식 취득 예정기간 | 시작일 | 2026-10-23' 다음 줄 '종료일 | 2027-01-22'.
//   정정 공시는 앞에 '정정전 | 정정후' 표가 붙으므로 같은 항목이 여러 번이면 마지막(고친 본문)을 쓴다.
//   본문은 접수번호마다 한 번만 받아 결과를 기억한다(공시는 바뀌지 않는다. 고치면 새 접수번호).
//   원본은 형식·인코딩이 여러 가지라 너그럽게 읽는다 — 글자는 바이트로 판단(EUC-KR 원본), ZIP에서는 '{접수번호}.xml'(첨부 '…_00760.xml' 제외),
//   표는 CDATA 속 HTML·글자로 이스케이프된 표·닫는 태그 없는 줄과 칸·값이 속성에만 있는 칸(AUNITVALUE)·붙여 쓴 날짜(20261029)도 읽는다.
//   읽는 방식이 바뀌면 PARSER_V를 올린다 → 기억해 둔 본문 결과를 버리고 다시 받는다.
//   일정을 못 찾은 본문은 생김새(파일·인코딩·태그·앞부분 줄)를 diag에 몇 건 남긴다 — 원본 형식이 예상과 다를 때 고칠 단서.
//   자회사(종속회사) 공시는 그 회사의 일정이라 본문을 받지 않는다(공시한 날만 둔다).
// · 미국(나스닥 공개 자료 — 키 없음): 다음 실적 발표일(장 시작 전·마감 후, '*'가 붙으면 예상일)과 배당(배당락·지급일)
// · 시장 일정(83차 — 종목 없음, k 'mkt'): 미국 FOMC 금리 결정·소비자물가(CPI)·고용보고서·증시 휴장·조기 폐장, 한국은행 금통위·국내 휴장·늦은 개장,
//   선물옵션 만기(국내 매월 둘째 목요일·미국 셋째 금요일, 3·6·9·12월은 동시 만기 — 휴장이면 앞 영업일). 날짜는 공식 발표로 확인해 넣고 해마다 더한다
// · 3시간마다(종목이 바뀌거나 본문 읽는 방식의 판이 바뀌면 바로) 다시 만든다. 받기에 실패한 종목은 직전 일정을 그대로 쓴다.
import { dartEnabled, dartHalted, corpOf, tagOf, kstYmd, listFilings, getDocument } from './dart.mjs';
import { mapLimit } from './util.mjs';
import { KRX_LATE } from './aibudget.mjs';

export const CAL_REFRESH_MS = 3 * 3600e3;
export const PARSER_V = 5;  // 본문 읽는 방식의 판 — 바꾸면 기억한 본문 결과(docs)를 버리고 다시 받는다
const BACK_DAYS = 90;       // 지난 공시·일정
const AHEAD_DAYS = 400;     // 앞으로의 일정(자사주 매입 기간 끝 등)
const DOCS_PER_RUN = 150;   // 한 번에 새로 받는 본문 수 — 판(PARSER_V)이 바뀌어 모아 둔 본문을 다시 받을 때도 한 번에 끝나게 넉넉히(나머지는 다음 갱신 때)
const TYPES = ['I', 'B', 'A']; // 공시 유형: 거래소 · 주요사항보고 · 정기(사업·분기보고서)
// 본문에서 일정을 찾는 공시(제목)
export const SCHEDULE_RE = /결산실적공시\s*예고|기업설명회|\(IR\)|주주명부폐쇄|기준일\s*설정|배당\s*결정|주주총회\s*소집|주식\s*소각\s*결정|자기주식\s*(?:취득|처분)\s*결정|증자\s*결정|주식\s*(?:분할|병합)\s*결정|감자\s*결정/;
const SUB_RE = /종속회사|자회사/; // 자회사의 증자 등 — 내 종목의 일정이 아님
const EARN_FILED_RE = /영업\(잠정\)실적|매출액또는손익구조/; // 실적 공시 — 그날이 곧 발표일
const DIAG_MAX = 4;         // 진단으로 남기는 본문 수
const KIND_ORDER = { mkt: -1, earn: 0, ir: 1, meet: 2, div: 3, rec: 4, cap: 5, disc: 6 }; // 시장 일정(83차)은 그날 맨 앞
const cut = (s, n = 80) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const ymd = (y, m, d) => (y >= 2000 && m >= 1 && m <= 12 && d >= 1 && d <= 31 ? `${y}${String(m).padStart(2, '0')}${String(d).padStart(2, '0')}` : null);
const dot = (d) => `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6, 8)}`;

// ---------- 국내 공시 본문 ----------
// 본문(XML·HTML) → 표의 줄·칸 [['1. 기준일', '2026-10-29'], …] — 줄은 표의 줄(과 표 앞뒤)로만 나눈다(칸 안의 문단은 한 칸)
export function docRows(xml) {
  let s = String(xml ?? '').replace(/<!--[\s\S]*?-->/g, ' ').replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1');
  // 표가 글자로 이스케이프되어 들어 있으면(&lt;TR&gt;…) 먼저 푼다
  for (let i = 0; i < 2 && /&lt;\s*\/?\s*(?:TABLE|TR|TD|TH|TE|TU)\b/i.test(s); i++) {
    s = s.replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&amp;/gi, '&');
  }
  s = s
    .replace(/<(style|script)\b[\s\S]*?<\/\1\s*>/gi, ' ') // 화면 꾸밈(CSS)·스크립트는 글이 아님
    .replace(/[\r\n\t]+/g, ' ') // 원본의 줄바꿈·탭은 빈칸 — 원본은 태그마다 줄을 바꿔 쓰므로, 줄·칸은 아래 표 태그로만 나눈다
    .replace(/<(TU|TE|TD)\b[^>]*?\bAUNITVALUE\s*=\s*"([^"]*)"[^>]*?(?:\/>|>\s*<\/\1\s*>)/gi, (_, t, v) => `<${t}>${v}</${t}>`) // 값이 속성에만 있는 칸
    .replace(/<\/?TR\b[^>]*>|<\/?TABLE\b[^>]*>/gi, '\n')  // 여는 태그로도 나눈다(닫는 태그가 빠진 표)
    .replace(/<\/?(?:TD|TH|TE|TU)\b[^>]*>/gi, '\t')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&cr;/gi, ' ') // 칸 안 줄바꿈
    .replace(/&nbsp;|&#160;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d)).replace(/&amp;/gi, '&');
  return s.split('\n').map((r) => r.split('\t').map((c) => c.replace(/\s+/g, ' ').trim()).filter(Boolean)).filter((r) => r.length);
}
// 글 속 첫 날짜 → { d: 'YYYYMMDD', end: 날짜 다음 위치 } — '2026-10-29' · '2026.10.29' · '2026/10/29' · '2026년 10월 29일' · 붙여 쓴 '20261029'
function findDate(s) {
  const t = String(s ?? '');
  const m = t.match(/(20\d{2})\s*(?:[-./]|년)\s*(\d{1,2})\s*(?:[-./]|월)\s*(\d{1,2})(?!\d)/) || t.match(/(?<!\d)(20\d{2})(\d{2})(\d{2})(?!\d)/);
  const d = m && ymd(+m[1], +m[2], +m[3]);
  return d ? { d, end: m.index + m[0].length } : null;
}
export function dateIn(s) { return findDate(s)?.d ?? null; }
// '15:45' · '09 : 00' · '오후 3시 30분' → '15:45'
export function timeIn(s) {
  const t = String(s ?? '');
  let m = t.match(/(?:^|[^\d])([01]?\d|2[0-3])\s*:\s*([0-5]\d)(?!\d)/);
  if (m) return `${m[1].padStart(2, '0')}:${m[2]}`;
  m = t.match(/(오전|오후)?\s*(\d{1,2})\s*시(?:\s*(\d{1,2})\s*분)?/);
  if (!m) return null;
  let h = +m[2];
  if (m[1] === '오후' && h < 12) h += 12;
  if (m[1] === '오전' && h === 12) h = 0;
  return h <= 23 && +(m[3] || 0) < 60 ? `${String(h).padStart(2, '0')}:${String(+(m[3] || 0)).padStart(2, '0')}` : null;
}
// 항목 이름 칸 — 짧은 칸만(설명 문장 속 '상기 공시예정일에…' 같은 낱말은 이름이 아니다)
const isLabel = (c, re) => c.length <= 40 && re.test(c);
// 이름(re)이 있는 마지막 줄에서 그 뒤 칸의 날짜(·시각) → { d, tm, r(날짜가 있던 줄) } · 이름은 있는데 날짜가 없으면('-') d: null
//   그 줄에 날짜가 없고 '-'도 없으면 아래 두 줄까지(다음 번호 항목 전) 본다 — '1. 일시 | 행사일 | 시간' 아래 머리 줄 '시작일 | 종료일 | 시작시간 | …', 그 아래 값 줄
function labeled(rows, re, { time = false } = {}) {
  for (let r = rows.length - 1; r >= 0; r--) {
    const row = rows[r];
    const i = row.findIndex((c) => isLabel(c, re));
    if (i < 0) continue;
    for (let j = i; j < row.length; j++) {
      const cell = j === i ? row[i].replace(re, '') : row[j];
      const f = findDate(cell);
      if (!f) continue;
      return { d: f.d, tm: time ? timeIn(cell.slice(f.end)) || timeIn(row[j + 1] || '') : null, r };
    }
    if (!row.slice(i + 1).includes('-')) {
      for (let k = r + 1; k <= r + 2 && k < rows.length && !/^\d+\./.test(rows[k][0]); k++) {
        const j = rows[k].findIndex((c) => findDate(c));
        if (j < 0) continue;
        const f = findDate(rows[k][j]);
        return { d: f.d, tm: time ? timeIn(rows[k][j].slice(f.end)) || rows[k].slice(j + 1).map(timeIn).find(Boolean) || null : null, r: k };
      }
    }
    return { d: null, r };
  }
  return null;
}
// 이름(re) 뒤 칸들의 글 — '개최목적 | 2026년 3분기 경영실적 발표'
function textOf(rows, re) {
  for (let r = rows.length - 1; r >= 0; r--) {
    const i = rows[r].findIndex((c) => isLabel(c, re));
    if (i >= 0) return rows[r].slice(i + 1).filter((c) => c !== '-').join(' ').trim();
  }
  return '';
}
// 기간(시작일·종료일) — 이름 있는 줄의 날짜가 시작, 같은 줄이나 바로 다음 줄의 '종료일'이 끝
function periodOf(rows, re) {
  const a = labeled(rows, re);
  if (!a || !a.d) return null;
  const same = rows[a.r].slice(rows[a.r].findIndex((c) => isLabel(c, re)) + 1).map(dateIn).filter(Boolean);
  let end = same[1] || null;
  if (!end && rows[a.r + 1] && /종료/.test(rows[a.r + 1][0])) end = rows[a.r + 1].map(dateIn).find(Boolean) || null;
  return { start: a.d, end };
}

// 공시 제목 + 본문 → 일정 [{ d, tm?, k, t, s? }]
//   k: earn 실적 · ir 기업설명회 · meet 주총 · div 배당 · rec 권리 기준일 · cap 자사주·증자·분할
export function parseDocEvents(title, xmlOrRows) {
  const rows = Array.isArray(xmlOrRows) ? xmlOrRows : docRows(xmlOrRows);
  const T = String(title ?? '');
  const out = [];
  const add = (hit, k, t, s = '') => {
    if (hit && hit.d) out.push({ d: hit.d, ...(hit.tm ? { tm: hit.tm } : {}), k, t, ...(s ? { s: cut(s) } : {}) });
  };
  const period = (re, name) => {
    const p = periodOf(rows, re);
    if (!p) return;
    add({ d: p.start }, 'cap', `${name} 시작`, p.end ? `${dot(p.start)} ~ ${dot(p.end)}` : '');
    if (p.end) add({ d: p.end }, 'cap', `${name} 끝`, `${dot(p.start)} ~ ${dot(p.end)}`);
  };
  if (/결산실적공시\s*예고/.test(T)) {
    const end = labeled(rows, /^종료일$/)?.d;
    const q = end ? { '03': '1분기', '06': '2분기', '09': '3분기', '12': '4분기' }[end.slice(4, 6)] || '' : '';
    add(labeled(rows, /공시\s*예정\s*일/), 'earn', `${q ? `${q} ` : ''}실적 발표 예정`, '결산실적 공시 예정일');
  } else if (/기업설명회|\(IR\)/.test(T)) {
    const hit = labeled(rows, /^(?:\d+\.\s*)?(?:개최\s*)?일\s*시(?:\s*및\s*장소)?$/, { time: true });
    const until = hit?.d && rows[hit.r].map(dateIn).find((d) => d && d > hit.d); // 여러 날 IR(해외 NDR 등)의 끝 날
    const s = [until ? `${dot(hit.d)} ~ ${dot(until)}` : '', textOf(rows, /(?:개최|실시)\s*목적/), textOf(rows, /(?:개최|실시)\s*방법/)].filter(Boolean).join(' · ');
    add(hit, 'ir', '기업설명회(IR)', s);
  } else if (/주주명부폐쇄|기준일\s*설정/.test(T)) {
    const why = textOf(rows, /설정\s*사유/);
    const k = /배당/.test(why) ? 'div' : /주주총회|주총/.test(why) ? 'meet' : 'rec';
    add(labeled(rows, /^(?:\d+\.\s*)?기준일$/), k, k === 'div' ? '배당 기준일' : k === 'meet' ? '주총 기준일' : '권리 기준일', why);
  } else if (/배당\s*결정/.test(T)) {
    const per = textOf(rows, /1주당\s*배당금/).match(/\d[\d,]*(?:\.\d+)?/)?.[0];
    const s = per ? `주당 ${per}원` : '';
    add(labeled(rows, /배당\s*기준일/), 'div', '배당 기준일', s);
    add(labeled(rows, /지급\s*예정\s*일/), 'div', '배당 지급', s);
  } else if (/주주총회\s*소집/.test(T)) {
    const kind = textOf(rows, /^(?:\d+\.\s*)?구분$/).match(/임시|정기/)?.[0] || (/임시/.test(T) ? '임시' : '정기');
    add(labeled(rows, /^(?:\d+\.\s*)?(?:개최\s*)?일\s*시$/, { time: true }), 'meet', `${kind}주주총회`, textOf(rows, /^(?:\d+\.\s*)?장\s*소$/));
    add(labeled(rows, /의결권\s*행사\s*기준일/), 'meet', '주총 기준일', `${kind}주주총회 의결권 기준`);
  } else if (/주식\s*소각\s*결정/.test(T)) {
    period(/취득\s*예(?:정|상)\s*기간/, '자사주 매입');
    add(labeled(rows, /소각\s*예정\s*일/), 'cap', '주식 소각');
  } else if (/자기주식\s*취득\s*결정/.test(T)) {
    period(/취득\s*예(?:정|상)\s*기간/, '자사주 매입');
  } else if (/자기주식\s*처분\s*결정/.test(T)) {
    period(/처분\s*예(?:정|상)\s*기간/, '자사주 처분');
  } else if (/증자\s*결정/.test(T)) {
    const what = `${T.match(/유무상|유상|무상/)?.[0] || ''}증자`;
    add(labeled(rows, /신주\s*배정\s*기준일/), 'cap', `${what} 배정 기준일`);
    add(labeled(rows, /^(?:\d+\.\s*)?(?:주금\s*)?납입\s*(?:기)?일$/), 'cap', `${what} 납입`); // 제3자 배정은 이게 핵심 날짜
    add(labeled(rows, /상장\s*예정\s*일/), 'cap', `${what} 신주 상장`);
  } else if (/주식\s*(?:분할|병합)\s*결정|감자\s*결정/.test(T)) {
    const what = T.match(/분할|병합|감자/)[0];
    add(labeled(rows, /상장\s*예정\s*일/), 'cap', `${what} 신주 상장`);
  }
  return out;
}

// 일정을 못 찾은 본문의 생김새 — 받은 파일·고른 파일·인코딩·깨진 글자 수·많이 나온 태그·앞부분 줄·첫 날짜 근처 원문
function diagOf(no, title, doc) {
  const x = String(doc.xml ?? '');
  const body = Math.max(0, x.search(/<BODY\b/i));
  const at = x.slice(body).search(/20\d{2}\s*(?:[-./]|년)|(?<!\d)20\d{6}(?!\d)/);
  const tags = {};
  for (const m of x.matchAll(/<([A-Za-z][\w:.-]*)/g)) { const t = m[1].toUpperCase(); tags[t] = (tags[t] || 0) + 1; }
  return {
    no, t: cut(title), files: (doc.files || []).slice(0, 6), pick: doc.pick || '', enc: doc.enc || '', len: x.length,
    bad: x.split('\uFFFD').length - 1,
    tags: Object.entries(tags).sort((a, b) => b[1] - a[1]).slice(0, 16).map(([t, n]) => `${t} ${n}`).join(' · '),
    rows: docRows(x).slice(0, 16).map((r) => cut(r.join(' | '), 100)),
    head: x.slice(body, body + 400),
    near: at < 0 ? '' : x.slice(body + Math.max(0, at - 250), body + at + 350),
  };
}
// 진단은 공시 종류가 다른 것부터 최근 순으로 DIAG_MAX건
export function pickDiag(list) {
  const kind = (t) => String(t).match(/결산실적|기업설명회|\(IR\)|기준일|주주명부|배당|주주총회|소각|자기주식|증자|분할|병합|감자/)?.[0] || '';
  const sorted = [...list].sort((a, b) => (a.no < b.no ? 1 : a.no > b.no ? -1 : 0));
  const out = [], kinds = new Set();
  for (const d of sorted) if (!kinds.has(kind(d.t))) { kinds.add(kind(d.t)); out.push(d); }
  for (const d of sorted) if (!out.includes(d)) out.push(d);
  return out.slice(0, DIAG_MAX);
}

// ---------- 미국(나스닥 공개 자료) ----------
const NASDAQ = 'https://api.nasdaq.com/api';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
async function nasdaq(path, timeout = 10000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    let res;
    try {
      res = await fetch(`${NASDAQ}/${path}`, { signal: ctrl.signal, headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json, text/plain, */*',
        'Accept-Language': 'en-US,en;q=0.9', Origin: 'https://www.nasdaq.com', Referer: 'https://www.nasdaq.com/' } });
    } catch (e) { throw new Error(e?.name === 'AbortError' ? '응답 시간 초과' : '접속 실패'); }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}
const MON = { Jan: 1, Feb: 2, Mar: 3, Apr: 4, May: 5, Jun: 6, Jul: 7, Aug: 8, Sep: 9, Oct: 10, Nov: 11, Dec: 12 };
const usDate = (s) => { const m = String(s ?? '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(20\d{2})$/); return m ? ymd(+m[3], +m[1], +m[2]) : null; };
// 실적 발표일 — reportText '…expected* to report earnings on 11/02/2026 after market close.' · announcement '…: Nov 02, 2026'
export function parseNasdaqEarnings(j) {
  const a = String(j?.data?.announcement ?? ''), r = String(j?.data?.reportText ?? '');
  let d = null;
  const m1 = r.match(/(\d{1,2})\/(\d{1,2})\/(20\d{2})/);
  if (m1) d = ymd(+m1[3], +m1[1], +m1[2]);
  else {
    const m2 = a.match(/\b([A-Z][a-z]{2})\s+(\d{1,2}),\s*(20\d{2})/);
    if (m2 && MON[m2[1]]) d = ymd(+m2[3], MON[m2[1]], +m2[2]);
  }
  if (!d) return null;
  return { d, when: /after market close/i.test(r) ? 'amc' : /before market open/i.test(r) ? 'bmo' : '', est: /\*/.test(a + r) };
}
// 배당 — rows [{ exOrEffDate, amount, recordDate, paymentDate }] → 배당락·지급일
export function parseNasdaqDividends(j) {
  const rows = j?.data?.dividends?.rows;
  if (!Array.isArray(rows)) return [];
  const out = [];
  for (const row of rows) {
    const amt = /^\$?\d/.test(String(row?.amount ?? '').trim()) ? `주당 $${String(row.amount).trim().replace(/^\$/, '')}` : '';
    const ex = usDate(row?.exOrEffDate), pay = usDate(row?.paymentDate);
    if (ex) out.push({ d: ex, k: 'div', t: '배당락', ...(amt ? { s: amt } : {}) });
    if (pay) out.push({ d: pay, k: 'div', t: '배당 지급', ...(amt ? { s: amt } : {}) });
  }
  return out;
}

// ---------- 시장 일정(83차) ----------
// 11/18 사용자 '일정 쪽도 있어야 할 정보가 없는지' — 달력에 종목 일정만 있고 FOMC·물가·금통위·휴장·만기 같은 시장 일정이 없었다.
// 날짜는 공식 발표로 확인(2026-11-18): FOMC 연준 2026-11-12 발표(결정은 회의 둘째 날 14:00 ET — 2027-10-26~27은 전략 회의라 결정 없음) ·
// CPI·고용보고서 미국 노동통계국 일정표(08:30 ET) · 금통위 한국은행 2027년 일정(2026-10-29 의결 보도) · 미국 휴장·조기 폐장 NYSE 2026~2028 공지(공휴일 규칙과 맞춤) ·
// 국내 휴장은 법정 공휴일·연말 휴장 중 확실한 것만(거래소 2027년 휴장일 공지 — 보통 12월 — 가 나오면 KR_CLOSED·KR_CAL_UNTIL을 늘린다)
export const MKT_V = 2; // 시장 일정 판 — 표를 고치면 올린다(3시간을 기다리지 않고 달력을 다시 만듦, 본문 기억은 그대로). 2: 한눈에 한 줄용 kd·b(84차)
const FOMC = ['20261209', '20270127', '20270317', '20270428', '20270609', '20270728', '20270915', '20271117'];
const US_CPI = ['20261210', '20270113', '20270211', '20270310', '20270413', '20270512', '20270610', '20270714', '20270811', '20270914', '20271014', '20271110', '20271210'];
const US_JOBS = ['20261204', '20270108', '20270205', '20270305', '20270402', '20270507', '20270604', '20270702', '20270806', '20270903', '20271008', '20271105', '20271203'];
const BOK = ['20261126', '20270114', '20270225', '20270409', '20270527', '20270715', '20270826', '20271015', '20271125'];
const US_CLOSED = { 20261126: '추수감사절', 20261225: '성탄절', 20270101: '새해', 20270118: '마틴 루서 킹 데이', 20270215: '대통령의 날', 20270326: '성금요일',
  20270531: '현충일', 20270618: '노예 해방 기념일(대체)', 20270705: '독립기념일(대체)', 20270906: '노동절', 20271125: '추수감사절', 20271224: '성탄절(대체)' };
const US_EARLY = { 20261127: '추수감사절 다음 날', 20261224: '성탄 전날', 20271126: '추수감사절 다음 날' }; // 13:00 ET
const KR_CLOSED = { 20261225: '성탄절', 20261231: '연말 휴장', 20270101: '새해', 20270208: '설날', 20270209: '설날 대체공휴일', 20270301: '삼일절' };
const LATE_WHY = { 20261119: '수능일', 20270104: '새해 첫 거래일' };
const MKT_FROM = '20261101', KR_CAL_UNTIL = '20270331', US_CAL_UNTIL = '20271231'; // 만기일을 휴장일을 아는 기간에만(국내 3월·미국 연말까지)
const dU = (s) => Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8));
const sOf = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
const plus = (s, n) => sOf(dU(s) + n * 864e5);
const mdK = (s) => `${+s.slice(4, 6)}/${+s.slice(6, 8)}`;
// 뉴욕 그날 h:mi → 한국 날짜·시(서머타임은 뉴욕 시각으로 판단 — EDT UTC-4 · EST UTC-5)
function nyToKst(s, h, mi = 0) {
  for (const off of [4, 5]) {
    const ms = dU(s) + ((h + off) * 60 + mi) * 60e3;
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: 'numeric', hourCycle: 'h23' })
      .formatToParts(ms).map((x) => [x.type, x.value]));
    if (+p.hour === h && `${p.year}${p.month}${p.day}` === s) return { d: sOf(ms + 9 * 3600e3), h: new Date(ms + 9 * 3600e3).getUTCHours(), ms };
  }
  return null;
}
// 그 뉴욕 날짜(YYYYMMDD)의 정규장 마감 시각(ms) — 16:00 ET(조기 폐장일 13:00 — US_EARLY) · 서머타임은 뉴욕 시각으로(nyToKst) · 주말·휴장인지는 부르는 쪽이 본다
// (207차 — sources.mjs usCloseOf도 씀: 야후 지수의 마지막 체결 시각은 마감 뒤에도 한동안 움직여 마감 시각으로 그대로 쓸 수 없다)
export function usCloseOn(s) {
  const c = nyToKst(String(s), US_EARLY[s] ? 13 : 16);
  return c ? c.ms : NaN;
}
// 지난 미국 정규장 마감 시각(ms, 187차 — 미국 지수 선물 등락의 기준, sources.mjs getFutures): now 앞의 마지막 미국 거래일 16:00 ET(조기 폐장일 13:00 — US_EARLY) ·
// 주말·휴장일(US_CLOSED) 건너뜀 · 서머타임은 뉴욕 시각으로(nyToKst). 휴장 표는 2027년까지(US_CAL_UNTIL) — 그 뒤 휴장일은 평일로 본다(표를 늘릴 때 함께)
export function usLastClose(now) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
    .map((x) => [x.type, x.value]));
  let s = `${p.year}${p.month}${p.day}`;
  for (let k = 0; k < 10; k++, s = plus(s, -1)) {
    if ([0, 6].includes(new Date(dU(s)).getUTCDay()) || US_CLOSED[s]) continue;
    const c = usCloseOn(s);
    if (c <= now) return c;
  }
  return NaN;
}
// 그 달 n번째 요일(dow: 0 일 … 6 토) · 휴장·주말이면 앞 영업일
const nthDow = (y, m, dow, n) => { const fd = new Date(Date.UTC(y, m - 1, 1)).getUTCDay(); return sOf(Date.UTC(y, m - 1, 1 + ((dow - fd + 7) % 7) + (n - 1) * 7)); };
const prevBiz = (s, closed) => {
  let d = s;
  while (closed[d] || [0, 6].includes(new Date(dU(d)).getUTCDay())) d = plus(d, -1);
  return d;
};
const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
// from~until(YYYYMMDD) 사이 시장 일정 — { d, k: 'mkt', c: '', n(누가), m, w(칸에 쓰는 짧은 말), t, s?, kd?, b? }. 미국은 뉴욕 날짜.
// kd·b(84차) — 대시보드 '한눈에' 시장 묶음의 한 줄용: kd = 그 일이 있는 한국 날짜, b = 날짜 말('오늘'·'내일') 뒤에 붙일 말. 달 옵션 만기는 없음(한눈에엔 큰 것만)
export function marketEvents(from, until) {
  const out = [];
  // at(180차) — 발표 시각(UTC ms): FOMC·CPI·고용·금통위만(시장 일정 소식 macroEvents — 휴장·만기는 발표가 아니라 없음)
  const add = (d, m, n, w, t, s = '', kd = '', b = '', at = null) => { if (d >= from && d <= until) out.push({ d, k: 'mkt', c: '', n, m, w, t, ...(s ? { s } : {}), ...(b ? { kd: kd || d, b } : {}), ...(Number.isFinite(at) ? { at } : {}) }); };
  for (const d of FOMC) { const k = nyToKst(d, 14); add(d, 'US', '미국 연준', 'FOMC', 'FOMC 금리 결정', k ? `한국 ${mdK(k.d)} 새벽 ${k.h}시 발표` : '', k?.d, k ? `새벽 ${k.h}시 FOMC 금리 결정` : '', k?.ms); }
  for (const d of US_CPI) { const k = nyToKst(d, 8, 30); add(d, 'US', '미국 노동부', '미국 CPI', '소비자물가(CPI) 발표', k ? `한국 ${mdK(k.d)} 밤 ${k.h - 12}시 30분` : '', k?.d, k ? `밤 ${k.h - 12}시 30분 미국 CPI 발표` : '', k?.ms); }
  for (const d of US_JOBS) { const k = nyToKst(d, 8, 30); add(d, 'US', '미국 노동부', '미국 고용', '고용보고서(비농업 고용) 발표', k ? `한국 ${mdK(k.d)} 밤 ${k.h - 12}시 30분` : '', k?.d, k ? `밤 ${k.h - 12}시 30분 미국 고용보고서` : '', k?.ms); }
  for (const d of BOK) add(d, 'KR', '한국은행', '금통위', '기준금리 결정(금통위)', '오전 10시쯤 발표', d, '오전 10시쯤 금통위 기준금리 결정', dU(d) + 3600e3); // 한국 10:00(쯤)
  for (const [d, why] of Object.entries(US_CLOSED)) add(d, 'US', '미국 증시', '미국 휴장', `휴장 — ${why}`, '', d, `밤 미국 휴장(${why})`);
  for (const [d, why] of Object.entries(US_EARLY)) { const k = nyToKst(d, 13); add(d, 'US', '미국 증시', '미국 조기 폐장', `오후 1시 조기 폐장 — ${why}`, k ? `한국 ${mdK(k.d)} 새벽 ${k.h}시` : '', k?.d, k ? `새벽 ${k.h}시 미국 조기 폐장(${why})` : ''); }
  for (const [d, why] of Object.entries(KR_CLOSED)) add(d, 'KR', '국내 증시', '국내 휴장', `휴장 — ${why}`, '', d, `국내 휴장(${why})`);
  for (const [key, [o, c]] of Object.entries(KRX_LATE)) {
    const d = key.replace(/-/g, '');
    add(d, 'KR', '국내 증시', '국내 늦은 개장', `${hhmm(o)} 개장 · ${hhmm(c)} 마감`, LATE_WHY[d] || '', d, `국내 ${hhmm(o)} 개장·${hhmm(c)} 마감${LATE_WHY[d] ? `(${LATE_WHY[d]})` : ''}`);
  }
  for (let y = +from.slice(0, 4); y <= +until.slice(0, 4); y++) for (let m = 1; m <= 12; m++) {
    const q = m % 3 === 0;
    const kr0 = nthDow(y, m, 4, 2), us0 = nthDow(y, m, 5, 3);
    if (kr0 >= MKT_FROM && kr0 <= KR_CAL_UNTIL) { const d = prevBiz(kr0, KR_CLOSED); add(d, 'KR', '국내 증시', q ? '국내 동시 만기' : '국내 옵션 만기', q ? '선물·옵션 동시 만기일' : '옵션 만기일', '', d, q ? '국내 선물·옵션 동시 만기' : ''); }
    if (us0 >= MKT_FROM && us0 <= US_CAL_UNTIL) { const d = prevBiz(us0, US_CLOSED); add(d, 'US', '미국 증시', q ? '미국 동시 만기' : '미국 옵션 만기', q ? '선물·옵션 동시 만기(쿼드러플 위칭)' : '월간 옵션 만기일', '', d, q ? '밤 미국 선물·옵션 동시 만기' : ''); }
  }
  return out;
}

// 미국 실적 발표일 합치기(75차) — 나스닥은 발표가 끝나면(때로는 발표 당일부터) 다음 분기 날짜를 주거나 날짜를 안 줘, 지난·당일 실적 일정이
// 통째로 사라졌다(11/17 16:30 엔비디아 '실적 발표(미국 장 마감 뒤)'가 실제 발표 14시간 전에 빠짐 · MSFT·AMZN·AAPL·SMCI·PLUG도 날이 지나며 사라짐).
// 받은 날짜는 그대로, 직전 일정 중 오늘(한국 날짜)까지의 것은 남기고(받은 날짜와 같은 날은 받은 것으로), 받은 날짜가 없으면 앞으로의 것도 남긴다
export function mergeEarn(got, prevEarn, today) {
  const days = new Set(got.map((e) => e.d));
  return [...got, ...prevEarn.filter((e) => !days.has(e.d) && (e.d <= today || !got.length))];
}

// ---------- 달력 만들기 ----------
const sameCodes = (prev, items) => Array.isArray(prev?.codes) && prev.codes.join(',') === items.map((it) => it.code).sort().join(',');
// 다시 만들 때인가 — 없거나 3시간 지났거나 종목이 바뀜, 또는 본문 읽는 방식의 판이 바뀜(고친 것을 바로 반영)
export function calendarDue(prev, items, now) {
  return !prev || !Number.isFinite(prev.at) || now - prev.at >= CAL_REFRESH_MS || now < prev.at || !sameCodes(prev, items) || prev.pv !== PARSER_V || prev.mv !== MKT_V;
}

// items: 추적 종목, corpMap: 종목코드→고유번호(없으면 국내 생략), prev: 직전 calendar.json
// 일정 마무리(51차에 함수로 뗌) — ① 시작과 끝이 같은 날인 기간 일정('자사주 처분 시작'·'끝' — 2026.11.20 ~ 2026.11.20)은 한 줄 '자사주 처분'(하루)
// ② 같은 날 같은 종목의 같은 일정은 하나로 · 실적 공시가 있는 날의 '발표 예정'은 뺀다 ③ 날짜 → 종류 → 국내 먼저 → 이름 → 시각 순
export function finalizeEvents(events) {
  const isP = (e, w) => !!e && e.k === 'cap' && typeof e.t === 'string' && e.t.endsWith(' ' + w);
  const base = (e, w) => `${e.c}|${e.d}|${e.t.slice(0, -w.length - 1)}`;
  const ends = new Set(events.filter((e) => isP(e, '끝')).map((e) => base(e, '끝')));
  const one = new Set(events.filter((e) => isP(e, '시작') && ends.has(base(e, '시작'))).map((e) => base(e, '시작')));
  const list = events.filter((e) => !(isP(e, '끝') && one.has(base(e, '끝'))))
    .map((e) => (isP(e, '시작') && one.has(base(e, '시작')) ? { ...e, t: e.t.slice(0, -3), s: `${dot(e.d)} 하루` } : e));
  const filed = new Set(list.filter((e) => e.k === 'earn' && e.t === '실적 공시').map((e) => `${e.c}|${e.d}`));
  const seen = new Set();
  return list.filter((e) => {
    if (e.k === 'earn' && /예정/.test(e.t) && filed.has(`${e.c}|${e.d}`)) return false;
    const key = `${e.c}|${e.m}|${e.d}|${e.k}|${e.t}|${e.tm || ''}`; // 시장(m)까지 — 종목 없는 시장 일정의 국내·미국 '휴장 — 성탄절'이 하나로 합쳐지지 않게(84차)
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).sort((a, b) => (a.d < b.d ? -1 : a.d > b.d ? 1 : 0) || (KIND_ORDER[a.k] ?? 9) - (KIND_ORDER[b.k] ?? 9)
    || (a.m === b.m ? 0 : a.m === 'KR' ? -1 : 1) || String(a.n).localeCompare(String(b.n), 'ko') || String(a.tm || '').localeCompare(String(b.tm || '')));
}
// 시장 일정 소식(180차, 12/9 사용자 — '왜 큰 소식에 곧 있을 미국 금리인상 같은건 없어? 영향력이 꽤 있는 소식이잖아'): 큰 소식은 내 종목 이름이 든 기사와 내 종목
// 공시만 AI가 묶어, 종목 이름이 없는 FOMC·CPI·고용·금통위 소식은 들어가지 않았다(12/9 봇이 받은 내 종목 기사 중 FOMC를 다룬 제목 0건). 발표 36시간 전부터 12시간 뒤까지인
// 큰 시장 일정 — 발표 시각(at)이 있는 것만, 발표 순. id는 '일정 낱말-그 나라 날짜'(macro.json에서 같은 일정 찾기)
export const MACRO_BEFORE_MS = 36 * 3600e3, MACRO_AFTER_MS = 12 * 3600e3;
export function macroEvents(now) {
  const today = sOf(now + 9 * 3600e3);
  return marketEvents(plus(today, -3), plus(today, 3)).filter((e) => Number.isFinite(e.at) && now >= e.at - MACRO_BEFORE_MS && now < e.at + MACRO_AFTER_MS)
    .map((e) => ({ id: `${e.w}-${e.d}`, w: e.w, t: e.t, m: e.m, kd: e.kd, b: e.b, at: e.at })).sort((a, b) => a.at - b.at);
}
export async function buildCalendar({ items, corpMap = null, prev = null, now }) {
  const today = kstYmd(now);
  const from = kstYmd(now - BACK_DAYS * 86400e3), until = kstYmd(now + AHEAD_DAYS * 86400e3);
  const inRange = (d) => d >= from && d <= until;
  const prevEvents = Array.isArray(prev?.events) ? prev.events : [];
  const keepPrev = (code) => prevEvents.filter((e) => e && e.c === code && inRange(e.d));
  const sameV = prev?.pv === PARSER_V; // 읽는 방식이 바뀌었으면 기억한 본문 결과를 버린다
  const docs = {}, diag = [];
  for (const [no, evs] of Object.entries((sameV && prev?.docs) || {})) if (/^\d{14}$/.test(no) && no.slice(0, 8) >= from && Array.isArray(evs)) docs[no] = evs;
  const events = [];
  const base = (it) => ({ c: it.code, n: it.name || it.code, m: it.market });

  // 국내 — 회사(고유번호)마다 목록 한 번(우선주는 보통주 회사 공시를 같이 씀)
  const kr = items.filter((it) => it.market === 'KR');
  let krState = 'off', krFail = 0, newDocs = 0, gotDocs = 0;
  if (kr.length && dartEnabled() && corpMap) {
    const lists = new Map(); // 고유번호 → [{ title, date, no }] | null(실패)
    const corps = [...new Set(kr.map((it) => corpOf(corpMap, it.code)).filter(Boolean))];
    await mapLimit(corps, 4, async (corp) => {
      try {
        const seen = new Map();
        for (const type of TYPES) {
          const l = await listFilings(corp, from, today, type);
          if (l == null) throw new Error(dartHalted() || '공시 멈춤');
          for (const f of l) seen.set(f.no, f);
        }
        lists.set(corp, [...seen.values()]);
      } catch (e) { lists.set(corp, null); console.error(`    공시 일정 목록 실패(${corp}):`, e.message); }
    });
    // 일정이 적힌 공시 본문 — 처음 보는 것만, 한 번에 DOCS_PER_RUN건까지(자회사 공시 제외)
    const want = [...new Set([...lists.values()].filter(Boolean).flat()
      .filter((f) => SCHEDULE_RE.test(f.title) && !SUB_RE.test(f.title) && !docs[f.no]).map((f) => f.no))]
      .sort().reverse().slice(0, DOCS_PER_RUN);
    const titleOf = new Map([...lists.values()].filter(Boolean).flat().map((f) => [f.no, f.title]));
    const stale = kstYmd(now - 2 * 86400e3);
    await mapLimit(want, 4, async (no) => {
      try {
        const doc = await getDocument(no);
        if (doc == null) return;
        const evs = parseDocEvents(titleOf.get(no), doc.xml);
        docs[no] = evs.filter((e) => inRange(e.d));
        newDocs++;
        if (evs.length) gotDocs++;
        else diag.push(diagOf(no, titleOf.get(no), doc));
      } catch (e) {
        // 원문 없음 — 이틀 지난 공시는 다시 받지 않는다(막 올라온 공시는 원문이 아직 준비 중일 수 있어 다음에 다시)
        if (/^01[34]$/.test(e?.status || '') && no.slice(0, 8) < stale) docs[no] = [];
        console.error(`    공시 본문 실패(${no}):`, e.message);
      }
    });
    for (const it of kr) {
      const corp = corpOf(corpMap, it.code);
      if (!corp) continue; // ETF 등 공시 대상이 아닌 종목
      const list = lists.get(corp);
      if (!list) { krFail++; events.push(...keepPrev(it.code)); continue; }
      for (const f of list) {
        if (!inRange(f.date)) continue;
        const tag = tagOf(f.title);
        events.push(EARN_FILED_RE.test(f.title)
          ? { d: f.date, ...base(it), k: 'earn', t: '실적 공시', s: cut(f.title), no: f.no }
          : { d: f.date, ...base(it), k: 'disc', t: cut(f.title), tag, no: f.no });
        for (const e of docs[f.no] || []) events.push({ ...e, ...base(it), no: f.no });
      }
    }
    krState = dartHalted() ? `공시 멈춤 — ${dartHalted()}` : krFail ? `일부 실패(${krFail}종목 — 직전 일정 유지)` : 'ok';
  } else if (kr.length) {
    for (const it of kr) events.push(...keepPrev(it.code));
    krState = dartEnabled() ? '고유번호 목록 없음' : 'off';
  }

  // 미국 — 종목마다 실적 발표일·배당(나스닥)을 따로 받는다. 실패한 쪽만 직전 일정, 자료가 없는 종목(400·404)은 일정 없음
  const us = items.filter((it) => it.market === 'US');
  let usFail = 0;
  // 실적 발표일을 못 읽은 종목의 나스닥 문구·상태(75차 진단 — 다음 분기 날짜가 안 나오는 까닭을 커밋 기록으로 보려고)
  const usDiag = [];
  await mapLimit(us, 3, async (it) => {
    const sym = encodeURIComponent(it.code);
    const get = async (path, parse) => {
      try { return parse(await nasdaq(path)); }
      catch (e) {
        if (/HTTP 40[04]/.test(e.message)) { if (path.startsWith('analyst/')) usDiag.push({ c: it.code, st: e.message }); return []; }
        console.error(`    미국 일정 실패(${it.code}):`, e.message);
        return null;
      }
    };
    const earn = await get(`analyst/${sym}/earnings-date`, (j) => {
      const x = parseNasdaqEarnings(j);
      if (!x) usDiag.push({ c: it.code, a: String(j?.data?.announcement ?? '').slice(0, 90), r: String(j?.data?.reportText ?? '').replace(/\s+/g, ' ').trim().slice(0, 140) });
      return x ? [{ d: x.d, k: 'earn', t: x.est ? '실적 발표(예상일)' : '실적 발표',
        ...(x.when ? { s: x.when === 'amc' ? `미국 장 마감 뒤(한국 ${mdK(plus(x.d, 1))} 새벽)` : `미국 장 시작 전(한국 ${mdK(x.d)} 밤)` } : {}), ...(x.est ? { est: true } : {}) }] : [];
    });
    const div = await get(`quote/${sym}/dividends?assetclass=stocks`, parseNasdaqDividends);
    if (!earn || !div) usFail++;
    const prevOf = (k) => keepPrev(it.code).filter((e) => e.k === k);
    if (earn) events.push(...mergeEarn(earn.filter((e) => inRange(e.d)).map((e) => ({ ...e, ...base(it) })), prevOf('earn'), today));
    else events.push(...prevOf('earn'));
    if (div) { for (const e of div) if (inRange(e.d)) events.push({ ...e, ...base(it) }); }
    else events.push(...prevOf('div'));
  });

  events.push(...marketEvents(from, until)); // 시장 일정(83차)
  const out = finalizeEvents(events);
  const usState = !us.length ? 'none' : usFail === us.length ? '받기 실패 — 직전 일정 유지' : usFail ? `일부 실패(${usFail}종목 — 직전 일정 유지)` : 'ok';
  // 진단 — 이번에 못 찾은 것 + 직전 진단 중 아직 기억에 있는 것
  const keptDiag = sameV && Array.isArray(prev?.diag) ? prev.diag.filter((d) => d && Array.isArray(docs[d.no]) && !diag.some((x) => x.no === d.no)) : [];
  console.log(`  · 공시 일정: ${out.length}건(국내 ${krState}${newDocs ? ` · 본문 ${newDocs}건 새로(일정 나온 것 ${gotDocs}건)` : ''} · 미국 ${usState})`);
  return { v: 1, pv: PARSER_V, mv: MKT_V, at: now, codes: items.map((it) => it.code).sort(), kr: krState, us: usState, events: out, docs, diag: pickDiag([...diag, ...keptDiag]),
    ...(usDiag.length ? { usDiag: usDiag.sort((a, b) => a.c.localeCompare(b.c)) } : {}) };
}
