// pages/scripts/selftest.mjs — 오프라인 자체 테스트 (외부 접속 없음)
// 실행: node scripts/selftest.mjs   (저장소 폴더에서)
//       개발 중 일부만: SELFTEST_ONLY='190차|뉴스 시각' node scripts/selftest.mjs — 이름에 그 낱말이 든 시험만(앞 시험에 기대는 시험은 일부만 돌리면 실패할 수 있음 · 배포 전엔 늘 전체)
//
// · 네트워크는 가짜 fetch로 대체한다. 등록되지 않은 주소로 나가려 하면 차단하고 테스트를 실패시킨다.
// · 데이터는 OS 임시 폴더에만 쓰고 지운다 — 실제 docs/data, 외부 API, 저장소를 건드리지 않는다.
// · API 키 자리에는 가짜 값만 넣는다(가짜 fetch만 받으므로 어디에도 전송되지 않음).
// · AI 예산은 시각에 따라 달라지므로 파이프라인은 고정 시각(now)으로 돌린다.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

// ---------- 가짜 네트워크 ----------
const NET = { routes: [], calls: [], bodies: [], blocked: [] };
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  NET.calls.push(u);
  NET.bodies.push(String(opts?.body ?? ''));
  for (const r of NET.routes) { const m = u.match(r.re); if (m) return r.fn(m, u, opts); }
  NET.blocked.push(u);
  throw new Error(`[selftest] 등록되지 않은 외부 호출 차단: ${u}`);
};
const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
const text = (s, status = 200) => new Response(s, { status });
const isGemini = (u) => u.includes('generativelanguage');
const geminiCalls = (model) => NET.calls.filter((u) => isGemini(u) && (!model || u.includes(`/models/${model}:`))).length;
// 지수 브리핑용 AI 요청(프롬프트에 '뉴스 목록'이 들어감) 수
const briefCalls = () => NET.calls.filter((u, i) => isGemini(u) && NET.bodies[i].includes('뉴스 목록')).length;

// ---------- 고정 시각 (한도일 = 미 태평양시 날짜, 2026-10-14 PT는 KST 10/14 16:00 ~ 10/15 16:00) ----------
const T = (s) => Date.parse(s);
const MIN = 60 * 1000;
const NOW_KR = T('2026-10-15T03:00:00Z');   // 목 12:00 KST — 국내 장중, 하루 예산의 약 56%가 풀린 시점
const NOW_EVE = T('2026-10-14T08:00:00Z');  // 수 17:00 KST — 한도 리셋 직후, 아직 장 시간 전(배분 0)
const NEXT_DAY = NOW_KR + 1440 * MIN;       // 다음 한도일 같은 시각
const QDAY = '2026-10-14';

// ---------- 픽스처(실제 응답 형태를 본뜬 최소 데이터) ----------
const DAY = 86400;
// pct를 주면 그만큼 등락한 것으로(전일 종가 조정), 없으면 +0.1% 안팎
function yahooChart(sym, pct) {
  const isKR = /\.K[SQ]$/.test(sym);
  const base = sym === '^VIX' ? 18 : sym === 'KRW=X' ? 1390 : sym === 'JPYKRW=X' ? 9.3 : isKR ? 70000 : 200;
  const now = Math.floor(Date.now() / 1000);
  const ts = Array.from({ length: 130 }, (_, i) => now - (130 - i) * DAY);
  const closes = ts.map((_, i) => +(base * (1 + 0.001 * i)).toFixed(2));
  const prevClose = pct == null ? closes.at(-2) : +(closes.at(-1) / (1 + pct / 100)).toFixed(4);
  return { chart: { result: [{
    meta: {
      regularMarketPrice: closes.at(-1), chartPreviousClose: prevClose, currency: isKR ? 'KRW' : 'USD', shortName: sym,
      regularMarketDayHigh: base * 1.2, regularMarketDayLow: base * 0.9, regularMarketOpen: base, regularMarketVolume: 1000,
      regularMarketTime: now, currentTradingPeriod: { regular: { start: now - 3600, end: now + 3600 } }, instrumentType: 'EQUITY',
    },
    timestamp: ts, indicators: { quote: [{ close: closes }] },
  }] } };
}
const naverStock = (code, pct, status = 'OPEN', at = null, extra = {}) => ({ datas: [{
  stockName: `종목${code}`, closePrice: '70,000', compareToPreviousClosePrice: String(Math.round(Math.abs(70000 * pct / 100))),
  fluctuationsRatio: String(Math.abs(pct)), compareToPreviousPrice: { name: pct > 0 ? 'RISING' : pct < 0 ? 'FALLING' : 'EVEN' },
  openPrice: '69,000', highPrice: '71,000', lowPrice: '68,000', accumulatedTradingVolume: '1,234,567',
  marketStatus: status, localTradedAt: (at == null ? new Date() : new Date(at)).toISOString(), ...extra,
}] });
const naverIndex = (pct, status = 'OPEN') => ({ datas: [{ closePriceRaw: '2,600.00', compareToPreviousClosePriceRaw: (2600 * pct / 100).toFixed(1), fluctuationsRatioRaw: pct.toFixed(2), marketStatus: status }] });
const trendStock = [{ bizdate: '20261015', foreignerPureBuyQuant: '-1,000', organPureBuyQuant: '500', individualPureBuyQuant: '500', foreignerHoldRatio: '50.00%' }];
const trendIndex = { bizdate: '20261015', personalValue: '+1,000', foreignValue: '-800', institutionalValue: '-200' };
// tag를 바꾸면 헤드라인이 달라진다(= 분석 입력이 바뀐 상황)
// 실제 뉴스처럼 제목에 검색한 종목 이름이 들어간다(관련도 필터 통과) — name은 검색어에서 '주가'·'stock' 앞부분
const queryName = (u) => String(new URL(u).searchParams.get('q') || '').replace(/\s+when:\S+/, '').replace(/\s+(주가|stock)$/, '').trim();
// 가짜 기사 시각은 한 번 실행하는 동안 고정 — 넓혀 찾는 두 번째 검색(37차)과 시각이 1초 갈리면 같은 소식 중 남는 제목이 달라져 테스트가 흔들렸다
const RSS_PUB = new Date(Date.now() - 3600e3).toUTCString();
// 10분 전 기사 시각도 한 번 실행하는 동안 고정(162차) — 부를 때마다 만들면 넓혀 찾는 두 번째 검색이 1초 경계를 넘을 때 두 번째 검색어로 만든 제목('삼성전자 OR 삼전, 정기 임원 인사 발표')이 남아 32차 시험이 흔들렸다
const PUB10 = new Date(Date.now() - 600e3).toUTCString();
function rss(tag = '', name = '') {
  const pub = RSS_PUB; // 최근 2일 필터 통과
  const items = [1, 2, 3].map((i) => `<item><title>${tag ? `${tag} ` : ''}${name ? `${name} ` : ''}테스트 뉴스 ${i} 급등 - 테스트일보</title><link>https://news.example.com/a${i}</link><pubDate>${pub}</pubDate><source url="https://news.example.com">테스트일보</source></item>`).join('');
  return `<?xml version="1.0"?><rss><channel>${items}</channel></rss>`;
}
// 지수 브리핑(summary·items)과 종목 분석(headline·factors) 양쪽 형식을 모두 만족하는 응답
const geminiOk = { candidates: [{ content: { parts: [{ text: JSON.stringify({
  summary: '테스트 요약', items: [{ index: 1, why: '핵심 재료' }], headline: '테스트 진단', factors: ['요인1', '요인2'], outlook: '관전 포인트',
}) }] } }] };
// 실제 무료 한도 초과 응답 형태 — 일일 한도는 quotaId에 PerDay, 분당 한도는 PerMinute가 들어간다
const quota429 = (per) => json({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'You exceeded your current quota.',
  details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: `GenerateRequestsPer${per}PerProjectPerModel-FreeTier` }] }] } }, 429);

// ---------- 공시(OpenDART) 픽스처 ----------
// ZIP(실제 고유번호 파일 형식) — files: [[이름, 내용]]. descriptor: 로컬 헤더에 크기를 비우고 뒤에 데이터 설명자를 붙이는 형식
function makeZip(files, { method = 8, descriptor = false } = {}) {
  const parts = [], central = [];
  let offset = 0;
  for (const [name, content] of files) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const data = method === 8 ? zlib.deflateRawSync(raw) : raw;
    const nm = Buffer.from(name);
    const flag = descriptor ? 8 : 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flag, 6); lh.writeUInt16LE(method, 8);
    if (!descriptor) { lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(raw.length, 22); }
    lh.writeUInt16LE(nm.length, 26);
    const dd = Buffer.alloc(descriptor ? 16 : 0);
    if (descriptor) { dd.writeUInt32LE(0x08074b50, 0); dd.writeUInt32LE(data.length, 8); dd.writeUInt32LE(raw.length, 12); }
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flag, 8); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(raw.length, 24); ch.writeUInt16LE(nm.length, 28); ch.writeUInt32LE(offset, 42);
    parts.push(lh, nm, data, dd); central.push(ch, nm);
    offset += lh.length + nm.length + data.length + dd.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}
// 고유번호 XML — 테스트 종목 + 가짜 상장사 1,100개 + 비상장사(종목코드 빈칸)
function corpXml(extra = {}) {
  const rows = { '005930': '00126380', '000660': '00164779', ...extra };
  for (let i = 0; i < 1100; i++) rows[String(100000 + i)] ??= String(90000000 + i);
  const list = Object.entries(rows).map(([s, c]) =>
    `  <list>\n    <corp_code>${c}</corp_code>\n    <corp_name>회사${s}</corp_name>\n    <corp_eng_name>Co ${s}</corp_eng_name>\n    <stock_code>${s}</stock_code>\n    <modify_date>20260101</modify_date>\n  </list>`);
  list.push('  <list>\n    <corp_code>00999999</corp_code>\n    <corp_name>비상장</corp_name>\n    <corp_eng_name>X</corp_eng_name>\n    <stock_code> </stock_code>\n    <modify_date>20260101</modify_date>\n  </list>');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<result>\n${list.join('\n')}\n</result>\n`;
}
// 공시 목록 — 고유번호별 [접수번호, 제목, 비고(rm)]. 응답 순서는 일부러 섞어 둔다(정렬 확인)
const DART_ROWS = {
  '00126380': [
    ['20261014000500', '임원ㆍ주요주주특정증권등소유상황보고서'],
    ['20261015000321', '단일판매ㆍ공급계약체결'],
    ['20261015000100', '[기재정정]연결재무제표기준영업(잠정)실적(공정공시)', '연'],
    ['20261014000400', '자기주식취득결정', '철'],
    ['20261013000200', '현금ㆍ현물배당결정'],
    ['20261010000050', '기업설명회(IR)개최(안내공시)'],
    ['20261002000010', '분기보고서 (2026.09)'],
  ],
  '00164779': [['20261012000777', '주식등의대량보유상황보고서(일반)']],
};
const dartList = (corp, rows) => ({ status: '000', message: '정상', page_no: 1, page_count: 10, total_count: rows.length, total_page: 1,
  list: rows.map(([no, nm, rm = '']) => ({ corp_cls: 'Y', corp_name: '회사', corp_code: corp, stock_code: '', report_nm: nm, rcept_no: no, flr_nm: '회사', rcept_dt: no.slice(0, 8), rm })) });
// 공시 원본(document.xml ZIP 속 본문) 표본 — 실제 원본의 꼴(2026-10-23 봇 진단 diag로 확인)을 본뜸, 줄 구성은 DART 뷰어에서 읽은 실제 공시:
//   거래소 공시 = XForms HTML(소문자 태그, 태그마다 CRLF 줄바꿈·들여쓰기, <style> 블록, 값은 span.xforms_input) → docXml·docRow
//   주요사항보고서 = DART XML(dart4 — 대문자 TR·TD·TE·TU, LF 줄바꿈, 날짜는 'YYYY년 MM월 DD일') → dartXml·dartRow
const xfCell = (c) => `       <td width="120"> <span ${/^(?:\d{4}-\d{2}-\d{2}|\d{1,2} ?: ?\d{2})$/.test(c) ? 'class="xforms_input" ' : ''}style="width:120px;font-size:10pt;">${c}</span> </td> \r\n`;
const docRow = (...cells) => `      <tr> \r\n${cells.map(xfCell).join('')}      </tr> \r\n`;
const docXml = (title, rows) => `<html>\r\n <head>\r\n  <meta http-equiv="Content-Type" content="text/html; charset=utf-8">\r\n  <style type="text/css">\r\n.xforms * { font-family: 돋움체;}\r\n.xforms td {\r\npadding-left:0px;\r\nline-height:22px;\r\n}\r\n</style>\r\n`
  + `  <title>${title}</title>\r\n </head>\r\n <body> \r\n  <div class="xforms"> \r\n   <div> \r\n    <div class="xforms_title"> \r\n     <div> \r\n      <span style="width:600px;font-weight:bold;text-align:center;">${title}</span> \r\n     </div> \r\n    </div> \r\n`
  + `    <table border="1" bordercolordark="white" bordercolorlight="#666666" cellpadding="1" cellspacing="0" id="XFormD5_Form0_Table13"> \r\n     <tbody> \r\n${rows.join('')}     </tbody> \r\n    </table> \r\n   </div> \r\n  </div> \r\n </body>\r\n</html>\r\n`;
const dartRow = (...cells) => `<TR ACOPY="Y" ADELETE="Y">\n${cells.map((c) => (/^20\d{2}년 \d{2}월 \d{2}일$/.test(c) ? `<TE><TU AUNIT="DATE" AUNITVALUE="${c.replace(/\D/g, '')}">${c}</TU></TE>` : `<TD>${c}</TD>`)).join('\n')}\n</TR>\n`;
const dartXml = (title, rows) => `<?xml version="1.0" encoding="utf-8"?>\n<DOCUMENT xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="dart4.xsd">\n<DOCUMENT-NAME ACODE="11300">${title}</DOCUMENT-NAME>\n`
  + `<BODY ATOCID="2">\n<LIBRARY>\n<SECTION-1 ACLASS="MANDATORY">\n<TITLE ATOC="Y">${title}</TITLE>\n<TABLE ACLASS="NORMAL" WIDTH="600" BORDER="1">\n<TBODY>\n${rows.join('\n')}</TBODY>\n</TABLE>\n</SECTION-1>\n</LIBRARY>\n</BODY>\n</DOCUMENT>\n`;
const DOCS = {
  earnNotice: ['결산실적공시예고(안내공시)', docXml('결산실적공시 예고', [
    docRow('1. 회사명', '두산에너빌리티(주) (Doosan Enerbility Co., Ltd.)'), docRow('2. 결산대상기간', '시작일', '2026-01-01'), docRow('종료일', '2026-09-30'),
    docRow('3. 결산실적 공시예정일', '2026-10-29'),
    docRow('4. 기타 투자판단과 관련한 중요사항', '- 상기 공시예정일에 공시하는 실적은 확정치가 아닌 잠정치이며 외부감사인의 감사결과에 따라 변동될 수 있습니다.')])],
  ir: ['기업설명회(IR)개최(안내공시)', docXml('기업설명회(IR) 개최(안내공시)', [
    docRow('1. 일시 및 장소', '일시', '2026-10-29', '15:45'), docRow('장소', '-'), docRow('2. 참가 대상자', '증권사 애널리스트'),
    docRow('3. 개최목적', '2026년 3분기 경영실적 발표'), docRow('4. 개최방법', '컨퍼런스 콜'), docRow('7. 결정일자', '2026-10-22'),
    docRow('8. IR 자료', '게재일시', '2026-10-30')])],
  record: ['주주명부폐쇄기간또는기준일설정', docXml('주주명부폐쇄기간 또는 기준일 설정', [
    docRow('1. 기준일', '2026-10-29'), docRow('2. 명의개서정지기간', '시작일', '-'), docRow('종료일', '-'), docRow('3. 설정사유', '임시주주총회 개최를 위한 권리주주 확정')])],
  retire: ['주식소각결정', docXml('주식 소각 결정', [
    docRow('1. 소각할 주식의 종류와 수', '보통주식 (주)', '14,465,408'), docRow('5. 소각을 위한 자기주식 취득 예정기간', '시작일', '2026-10-23'), docRow('종료일', '2027-01-22'),
    docRow('7. 소각 예정일', '-'), docRow('9. 이사회결의일(결정일)', '2026-10-22'),
    docRow('11. 기타 투자판단과 관련한 중요사항', '- 상기 1. 소각할 주식의 종류와 수는 이사회 결의일 전일 종가(2026년 10월 21일 기준: 47,700원)을 기준으로 산정하였습니다.')])],
  meetFix: ['[기재정정]주주총회소집결의', docXml('주주총회소집결의', [
    docRow('정정일자', '2026-10-23'), docRow('2. 정정관련 공시서류제출일', '2026-10-22'), docRow('정정항목', '정정전', '정정후'), docRow('2. 일시', '2026-12-04', '10 : 00'),
    docRow('1. 구분', '임시주주총회'), docRow('2. 일시', '2026-12-11', '09 : 00'), docRow('3. 장소', '서울특별시 영등포구 국제금융로2길 28 본사 5층 강당'),
    docRow('4. 의결권행사기준일', '2026-11-06'), docRow('5. 이사회결의일(결정일)', '2026-10-22')])],
  dividend: ['현금ㆍ현물배당결정', docXml('현금ㆍ현물배당결정', [
    docRow('1. 배당구분', '분기배당'), docRow('3. 1주당 배당금(원)', '보통주식', '370'), docRow('종류주식', '370'), docRow('5. 배당금총액(원)', '2,452,947,961,500'),
    docRow('6. 배당기준일', '2026-09-30'), docRow('7. 배당금지급 예정일자', '2026-11-20'), docRow('10. 이사회결의일(결정일)', '2026-10-30')])],
  // 해외 IR(여러 날) — 날짜가 '일시' 줄이 아니라 머리 줄 아래 값 줄에, 목적·방법은 '실시목적·실시방법'(실제 파두 2026-10-08 공시)
  irMulti: ['기업설명회(IR)개최', docXml('기업설명회(IR) 개최', [
    docRow('1. 일시', '행사일', '시간(현지시간)'), docRow('시작일', '종료일', '시작시간', '종료시간'), docRow('2026-10-12', '2026-10-16', '09:00', '18:00'),
    docRow('2. 장소', '미주'), docRow('3. 대상자', '해외 기관투자자'), docRow('4. 실시목적', '당사 경영현황에 대한 투자자 이해증진'),
    docRow('5. 실시방법', 'NDR (Non-Deal Roadshow)'), docRow('8. 개최확정일', '2026-10-08'), docRow('10. IR 자료게재', '게재일시', '2026-10-08')])],
  buyback: ['주요사항보고서(자기주식취득결정)', dartXml('주요사항보고서(자기주식 취득 결정)', [
    dartRow('금융위원회 / 한국거래소 귀중', ' 2026 년    10 월    22 일'),
    dartRow('1. 취득예정주식(주)', '보통주식', '14,465,408'), dartRow('기타주식', '-'),
    dartRow('3. 취득예상기간', '시작일', '2026년 10월 23일'), dartRow('종료일', '2027년 01월 22일'),
    dartRow('4. 보유예상기간', '시작일', '-'), dartRow('종료일', '-'), dartRow('7. 취득결정일', '2026년 10월 22일')])],
};
// 원본 ZIP에 함께 든 첨부(감사보고서 등 '{접수번호}_00760.xml') — 본문이 아니므로 여기 날짜를 쓰면 안 된다(ZIP에서 앞에 있고 더 크다)
const ATTACH_DOC = docXml('첨부', [docRow('1. 일시', '2026-12-31', '10:00'), docRow('3. 결산실적 공시예정일', '2026-12-30'),
  docRow('6. 배당기준일', '2026-12-28'), docRow('7. 배당금지급 예정일자', '2026-12-27'), docRow('비고', '첨부 서류 '.repeat(40))]);
// 나스닥 응답(실제 형태, 2026-10-23 AAPL) — 실적 발표일 · 배당
const NASDAQ_EARN = { data: { reportText: "Apple Inc. Common Stock is expected* to report earnings on  11/02/2026 after market close.  The report will be for the fiscal Quarter ending Sep 2026.", heading: 'AAPL Earnings Date', announcement: 'Earnings announcement* for AAPL: Nov 02, 2026' }, message: null, status: { rCode: 200 } };
const NASDAQ_DIV = { data: { exDividendDate: '08/10/2026', dividends: { rows: [
  { exOrEffDate: '08/10/2026', type: 'Cash', amount: '$0.27', declarationDate: '07/30/2026', recordDate: '08/10/2026', paymentDate: '08/13/2026', currency: 'USD' },
  { exOrEffDate: '05/11/2026', type: 'Cash', amount: '$0.27', declarationDate: '04/30/2026', recordDate: '05/11/2026', paymentDate: '05/14/2026', currency: 'USD' },
  { exOrEffDate: 'N/A', type: 'Cash', amount: 'N/A', declarationDate: 'N/A', recordDate: 'N/A', paymentDate: 'N/A', currency: 'USD' }] } }, message: null, status: { rCode: 200 } };
const DART_KEY = 'selftest-dart-dummy-key-000000000000000000';
async function withDartKey(fn) {
  process.env.DART_API_KEY = DART_KEY;
  try { return await fn(); } finally { delete process.env.DART_API_KEY; }
}

function routes({ krPct = { '005930': 4.2, '000660': 0.3 }, krAt = null, krExtra = {}, usPct = {}, idxPct = -1.2, krStatus = 'OPEN', idxStatus = 'OPEN', newsTag = '', news = (m, u) => text(rss(newsTag, queryName(u))),
  yahoo = (m, u) => { // 시간외(5분봉) 요청엔 기본적으로 체결 없음 — 시간외 전용 테스트만 봉을 준다
    const sym = decodeURIComponent(m[1]);
    return json(/interval=5m/.test(u) ? { chart: { result: [{ meta: {}, timestamp: [], indicators: { quote: [{ close: [] }] } }] } } : yahooChart(sym, usPct[sym]));
  }, gemini = () => json(geminiOk),
  corpZip = () => new Response(makeZip([['CORPCODE.xml', corpXml()]])), dartRows = DART_ROWS,
  dartList: listFn = (corp) => json(dartList(corp, dartRows[corp] || [])), dartDocs = {}, idxTrend = trendIndex,
  nasdaq = (kind, sym) => (sym !== 'AAPL' ? text('not found', 404) : json(kind === 'earn' ? NASDAQ_EARN : NASDAQ_DIV)),
  naverNews = () => json([]), yahooNews = () => text('<?xml version="1.0"?><rss><channel></channel></rss>') } = {}) { // 종목 뉴스 보충(184차) — 기본은 기사 없음
  return [
    { re: /opendart\.fss\.or\.kr\/api\/document\.xml\?/, fn: (m, u) => { const no = new URL(u).searchParams.get('rcept_no'), d = dartDocs[no];
      return d ? new Response(makeZip([[`${no}_00760.xml`, ATTACH_DOC], [`${no}.xml`, d]])) : json({ status: '014', message: '파일이 존재하지 않습니다' }); } },
    { re: /api\.nasdaq\.com\/api\/(?:analyst\/([^/]+)\/earnings-date|quote\/([^/]+)\/dividends)/, fn: (m) => nasdaq(m[1] ? 'earn' : 'div', decodeURIComponent(m[1] || m[2])) },
    { re: /opendart\.fss\.or\.kr\/api\/corpCode\.xml\?/, fn: (m, u) => corpZip(u) },
    { re: /opendart\.fss\.or\.kr\/api\/list\.json\?/, fn: (m, u) => listFn(new URL(u).searchParams.get('corp_code'), u) },
    { re: /polling\.finance\.naver\.com\/api\/realtime\/domestic\/stock\/(\d{6})/, fn: (m) => json(naverStock(m[1], krPct[m[1]] ?? 0.5, krStatus, krAt, krExtra[m[1]])) },
    { re: /polling\.finance\.naver\.com\/api\/realtime\/domestic\/index\/(KOSPI|KOSDAQ)/, fn: () => json(naverIndex(idxPct, idxStatus)) },
    { re: /m\.stock\.naver\.com\/api\/stock\/(\d{6})\/trend/, fn: () => json(trendStock) },
    { re: /m\.stock\.naver\.com\/api\/index\/(KOSPI|KOSDAQ)\/trend/, fn: () => json(idxTrend) },
    { re: /query1\.finance\.yahoo\.com\/v8\/finance\/chart\/([^?]+)/, fn: yahoo },
    { re: /news\.google\.com\/rss\/search/, fn: news },
    { re: /m\.stock\.naver\.com\/api\/news\/stock\/(\d{6})\?/, fn: (m, u, o) => naverNews(m[1], u, o) },
    { re: /feeds\.finance\.yahoo\.com\/rss\/2\.0\/headline\?s=([^&]+)/, fn: (m, u, o) => yahooNews(decodeURIComponent(m[1]), u, o) },
    { re: /generativelanguage\.googleapis\.com\/v1beta\/models\/([^:]+):generateContent/, fn: (m) => gemini(decodeURIComponent(m[1])) },
  ];
}
// AI를 부를 일이 전혀 없는 회차 — 헤드라인 0건(지수 AI 없음) + 급등락 종목 없음
const CALM = { krPct: { '005930': 0.4, '000660': 0.3 }, news: () => text('<?xml version="1.0"?><rss><channel></channel></rss>') };

// ---------- 임시 작업공간 ----------
const FILES = ['analysis.json', 'history.json', 'investors.json', 'market.json', 'news.json', 'quotes.json', 'status.json'];
const ITEMS = [{ code: '005930', market: 'KR', name: '삼성전자' }, { code: '000660', market: 'KR', name: 'SK하이닉스' }, { code: 'AAPL', market: 'US', name: '애플' }];
// 시드용 AI 상태 — NOW_KR과 같은 한도일, 파이프라인이 쓰는 것과 같은 형식(같은 내용이면 다시 쓰지 않는지 확인용)
const statusSeed = (used = { 'model-primary': 1 }, state = 'ok') => ({
  ai: { state, model: 'model-primary', used: Object.values(used).reduce((a, n) => a + n, 0), cap: 40 },
  budget: { day: QDAY, used, out: {} },
});
const workspaces = [];
function workspace(items = ITEMS, seed = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-selftest-'));
  workspaces.push(root);
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.mkdirSync(path.join(root, 'docs', 'data'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'watchlist.json'), typeof items === 'string' ? items : JSON.stringify({ items }));
  if (seed) for (const f of FILES) fs.writeFileSync(file(root, f), JSON.stringify(f === 'status.json' ? statusSeed() : { seed: f }));
  return root;
}
const file = (root, f) => path.join(root, 'docs', 'data', f);
const read = (root, f) => JSON.parse(fs.readFileSync(file(root, f), 'utf8'));
const raw = (root, f) => fs.readFileSync(file(root, f), 'utf8');
const writeData = (root, f, obj) => fs.writeFileSync(file(root, f), JSON.stringify(obj));

// 파이프라인 로그는 모아 두고(실패 시 원인 확인용) 화면에는 결과만 보여준다
async function quiet(fn) {
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  console.log = console.warn = console.error = (...a) => lines.push(a.map(String).join(' '));
  try { return { value: await fn(), lines }; } finally { Object.assign(console, orig); }
}
// 기본은 과거 시세·수급·뉴스를 매번 새로 받는다(refreshAll) — 간격 재사용 자체는 전용 테스트에서 검증
async function pipeline(root, routeOpts, now = NOW_KR, { refreshAll = true, calendar = false, themes = false, extWhy = false, macro = false, fast = false, usClose = false } = {}) {
  NET.routes = routes(routeOpts); NET.calls = []; NET.bodies = []; NET.blocked = [];
  return quiet(() => run({ root, now, refreshAll, calendar, themes, extWhy, macro, fast, usClose }));
}

// ---------- 테스트 러너 ----------
const results = [];
const ONLY_T = (process.env.SELFTEST_ONLY || '').split('|').map((s) => s.trim()).filter(Boolean); // 일부만(맨 위 설명) — 변이 검사는 이 값을 지우고 돌림
let registered = 0; // 부른 시험 수 — 전체 실행인데 건너뛴 시험이 있으면 실패(끝)
async function test(name, fn) {
  registered++;
  if (ONLY_T.length && !ONLY_T.some((k) => name.includes(k))) return;
  try { await fn(); results.push({ ok: true, name }); }
  catch (e) { results.push({ ok: false, name, err: e }); }
}

// 가짜 키·모델명 — 가짜 fetch만 받는다
process.env.GEMINI_API_KEY = 'selftest-dummy-key';
process.env.GEMINI_MODEL = 'model-primary';
process.env.GEMINI_FALLBACK_MODELS = 'model-fallback';
delete process.env.AI_DAILY_BUDGET; // 모델당 기본 예산(20회) 기준으로 검증
delete process.env.DART_API_KEY;    // 공시는 기본 꺼짐 — 키가 필요한 테스트만 가짜 키로 켠다(withDartKey)
const util = await import('./util.mjs');
const bud = await import('./aibudget.mjs');
const src = await import('./sources.mjs');
const { run } = await import('./fetch.mjs');
const stocklist = await import('./stocklist.mjs');
const wl = await import('./watchlist-apply.mjs');
const dartm = await import('./dart.mjs');
const burst = await import('./burst.mjs');
src.retryTiming.baseMs = 1; // 재시도 대기를 실제로 기다리지 않음

console.log('[selftest] 오프라인 자체 테스트 — 외부 접속 없음\n');

// ===== 단위 =====
await test('설정 검증: AI 끔 표시(ai: false)만 남김 — true·글자 등은 버림(기본 켜짐)', () => {
  const r = util.validateWatchlist({ items: [{ code: '005930', ai: false }, { code: 'AAPL', ai: 'false' }, { code: 'MSFT', ai: true }, { code: '000660' }] });
  assert.deepEqual(r.items.map((x) => x.ai), [false, undefined, undefined, undefined]);
  assert.equal(r.warnings.length, 0);
});
await test('설정 검증: 숫자로 적은 국내 코드의 앞자리 0 보정', () => {
  const r = util.validateWatchlist({ items: [{ code: 5930, market: 'KR', name: '삼성' }] });
  assert.equal(r.items[0].code, '005930');
  assert.ok(r.warnings.some((w) => w.includes('보정')));
});
await test('설정 검증: 티커 대문자·시장 추정·중복·형식 오류 제외', () => {
  const r = util.validateWatchlist({ items: [{ code: 'aapl' }, { code: 'AAPL', market: 'US' }, { code: '005930' }, { code: 'ABC123', market: 'KR' }, { code: '<script>', market: 'US' }, {}] });
  assert.deepEqual(r.items.map((x) => [x.code, x.market]), [['AAPL', 'US'], ['005930', 'KR']]);
  assert.equal(r.warnings.length, 4);
});
await test('설정 검증: 국내 6자리 코드를 US로 잘못 적으면 KR로 보정', () => {
  const r = util.validateWatchlist({ items: [{ code: '222800', market: 'US', name: '심텍' }] });
  assert.deepEqual(r.items[0], { code: '222800', market: 'KR', name: '심텍' });
  assert.ok(r.warnings[0].includes('KR로 보정'));
});
await test('설정 검증: 60개 초과분 제외 · items 누락', () => {
  const r = util.validateWatchlist({ items: Array.from({ length: 65 }, (_, i) => ({ code: String(100000 + i) })) });
  assert.equal(r.items.length, 60);
  assert.ok(r.warnings.some((w) => w.includes('최대 60')));
  assert.equal(util.validateWatchlist({}).items.length, 0);
  assert.equal(util.validateWatchlist(null).warnings[0], 'items 배열이 없습니다');
});
await test('원자적 쓰기: 내용 일치 · 임시 파일 안 남음', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stock-atomic-'));
  workspaces.push(dir);
  const f = path.join(dir, 'a.json');
  util.writeJsonAtomic(f, { x: 1 });
  util.writeJsonAtomic(f, { x: 2 });
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { x: 2 });
  assert.deepEqual(fs.readdirSync(dir), ['a.json']);
});
await test('동시 실행 제한: 최대 동시 수 준수 · 결과 순서 유지', async () => {
  let active = 0, peak = 0;
  const out = await util.mapLimit([...Array(12).keys()], 5, async (x) => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 5));
    active--; return x * 2;
  });
  assert.equal(peak, 5);
  assert.deepEqual(out, [...Array(12).keys()].map((x) => x * 2));
});
await test('분석 시그니처: 1% 구간 안의 변동은 같음 · 구간·뉴스 변화는 다름', () => {
  const n = { items: [{ title: 'A' }] };
  assert.equal(util.analysisSig({ changePct: 2.2 }, n, null), util.analysisSig({ changePct: 2.4 }, n, null));
  assert.notEqual(util.analysisSig({ changePct: 2.4 }, n, null), util.analysisSig({ changePct: 2.6 }, n, null));
  assert.notEqual(util.analysisSig({ changePct: 2.2 }, n, null), util.analysisSig({ changePct: 2.2 }, { items: [{ title: 'B' }] }, null));
});
await test('감성 태깅: 한글 부분일치 · 영문 단어경계(mission≠miss)', () => {
  assert.equal(src.tagSentiment('삼성전자 급등, 사상최대 실적').tone, 'pos');
  assert.equal(src.tagSentiment('실적 쇼크로 급락').tone, 'neg');
  assert.equal(src.tagSentiment('NASA mission update').tone, 'neutral');
});

// ===== AI 예산(aibudget) 단위 =====
await test('한도일: 미 태평양시 자정 리셋(서머타임 07:00Z · 겨울 08:00Z) · 전환일 25/23시간', () => {
  assert.equal(bud.quotaDay(T('2026-10-15T06:59:00Z')), '2026-10-14');
  assert.equal(bud.quotaDay(T('2026-10-15T07:00:00Z')), '2026-10-15');
  assert.equal(bud.quotaDay(T('2026-12-15T07:59:00Z')), '2026-12-14');
  assert.equal(bud.quotaDay(T('2026-12-15T08:00:00Z')), '2026-12-15');
  for (const at of [NOW_KR, T('2026-10-15T03:17:30Z')]) { // 정각이 아닌 시각도 경계는 정확히 리셋 시각
    const r = bud.quotaDayRange(at);
    assert.deepEqual([r.start, r.end], [T('2026-10-14T07:00:00Z'), T('2026-10-15T07:00:00Z')]);
  }
  const fall = bud.quotaDayRange(T('2026-11-01T12:00:00Z'));
  assert.equal((fall.end - fall.start) / 3600e3, 25);
  const spring = bud.quotaDayRange(T('2026-03-08T12:00:00Z'));
  assert.equal((spring.end - spring.start) / 3600e3, 23);
});
await test('장 시간대·시그니처 등락 구간: 시장별 개장 판정 · 구간만 비교', () => {
  assert.equal(bud.inSession('KR', NOW_KR), true);
  assert.equal(bud.inSession('US', NOW_KR), false);
  assert.equal(bud.inSession('US', T('2026-10-14T15:00:00Z')), true);   // 수 11:00 EDT
  assert.equal(bud.inSession('KR', T('2026-10-14T15:00:00Z')), false);  // 목 00:00 KST
  assert.equal(util.sigMove('4|x|뉴스A'), '4');
  assert.equal(util.sigMove(null), '');
});
await test('장 시간 가중치: 국내장 3 · 개장 첫 1분엔 개장 몫 390을 더함(194차) · 미국장·장외·주말 0 (경계 포함)', () => {
  assert.equal(bud.marketWeight(T('2026-10-15T00:00:00Z')), 393); // 목 09:00 KST 개장 — 3 + 개장 몫 390(194차)
  assert.equal(bud.marketWeight(T('2026-10-15T00:00:59Z')), 393);
  assert.equal(bud.marketWeight(T('2026-10-15T00:01:00Z')), 3);   // 09:01
  assert.equal(bud.marketWeight(T('2026-10-14T23:59:00Z')), 0);  // 08:59 KST
  assert.equal(bud.marketWeight(T('2026-10-15T06:59:00Z')), 3);  // 15:59 KST
  assert.equal(bud.marketWeight(T('2026-10-15T07:00:00Z')), 0);  // 16:00 KST
  assert.equal(bud.marketWeight(T('2026-10-14T13:30:00Z')), 0);  // 수 09:30 EDT 미국 개장 — 194차부터 0(예전 1)
  assert.equal(bud.marketWeight(T('2026-10-14T19:59:00Z')), 0);  // 15:59 EDT
  assert.equal(bud.marketWeight(T('2026-10-17T03:00:00Z')), 0);  // 토 12:00 KST
  assert.equal(bud.marketWeight(T('2026-10-17T00:00:00Z')), 0);  // 토 09:00 — 주말엔 개장 몫 없음
  assert.equal(bud.marketWeight(T('2026-11-19T00:00:00Z')), 0);  // 수능일 09:00 — 아직 장 전
  assert.equal(bud.marketWeight(T('2026-11-19T01:00:00Z')), 393); // 수능일 10:00 개장
  assert.equal(bud.marketWeight(T('2026-11-19T01:01:00Z')), 3);
});
await test('예산 배분: 장 시간 비례로 풀림 · 덜 쓴 만큼 이월 · 리셋 1시간 전·주말', () => {
  const models = ['a', 'b'];
  const at = (ms, used = {}) => ({ ...bud.startBudget(null, ms), used });
  assert.equal(bud.allowance(at(NOW_EVE), models), 0, '장 시간 전에는 0');
  assert.equal(bud.allowance(at(NOW_KR), models), 22, '40 × 0.5636');
  assert.equal(bud.allowance(at(NOW_KR, { a: 12, b: 10 }), models), 0);
  assert.equal(bud.allowance(at(NOW_KR, { a: 6, b: 4 }), models), 12, '덜 쓴 만큼 이월');
  assert.equal(bud.allowance(at(T('2026-10-15T06:30:00Z'), { a: 25, b: 20 }), models), Infinity, '리셋 1시간 전');
  assert.equal(bud.allowance(at(T('2026-10-18T03:00:00Z')), models), 0, '일요일 낮(장 없음)');
  assert.equal(bud.allowance(at(T('2026-10-18T06:30:00Z')), models), Infinity, '일요일도 리셋 직전엔 남은 한도 사용');
});
await test('모델 배분: 덜 쓴 모델부터 · 빠진 모델은 쓴 만큼만 예산 · 전부 빠지면 0', () => {
  const models = ['a', 'b'];
  assert.equal(bud.pickModel({ used: { a: 2, b: 1 }, out: {} }, models), 'b');
  assert.equal(bud.pickModel({ used: { a: 1, b: 1 }, out: {} }, models), 'a', '같으면 주 모델');
  assert.equal(bud.pickModel({ used: { a: 0, b: 5 }, out: { a: 'quota' } }, models), 'b');
  assert.equal(bud.pickModel({ used: {}, out: { a: 'quota', b: 'unavailable' } }, models), null);
  const b = { ...bud.startBudget(null, NOW_KR), used: { a: 15, old: 9 }, out: { a: 'quota' } };
  assert.equal(bud.capacity(b, models), 35);
  assert.equal(bud.totalUsed(b, models), 15, '설정에서 뺀 모델(old)은 세지 않음');
  assert.equal(bud.allowance({ ...b, out: { a: 'quota', b: 'quota' } }, models), 0);
});
await test('예산 기록: 한도일이 바뀌면 새로 시작 · 손상된 항목은 버림', () => {
  const b = bud.startBudget({ day: QDAY, used: { a: 3, b: 'x', c: -1, d: 1.5 }, out: { a: 'quota', b: '', c: 5 } }, NOW_KR);
  assert.deepEqual([b.used, b.out, b.rolled], [{ a: 3 }, { a: 'quota' }, false]);
  const next = bud.startBudget({ day: QDAY, used: { a: 3 }, out: { a: 'quota' } }, NEXT_DAY);
  assert.deepEqual([next.day, next.used, next.out, next.rolled], ['2026-10-15', {}, {}, true]);
  for (const bad of [null, 'x', [], { day: QDAY, used: [1], out: 'q' }]) {
    const z = bud.startBudget(bad, NOW_KR);
    assert.deepEqual([z.used, z.out], [{}, {}]);
  }
  assert.deepEqual(bud.toStored(b), { day: QDAY, used: { a: 3 }, out: { a: 'quota' } });
});

// ===== 파이프라인(가짜 네트워크) =====
await test('정상: 11개 파일 생성(파일 지문·급등락 기록·지수 하루 종가·새로 들어온 소식 포함) · 급등락만 AI 분석 · 두 모델 고루 사용 · 분석 시각 기록 · 외부 차단 0건', async () => {
  const root = workspace();
  const { value } = await pipeline(root);
  assert.deepEqual([...value.written].sort(), [...FILES, 'manifest.json', 'moves.json', 'indexhist.json', 'feed.json'].sort());
  const q = read(root, 'quotes.json').quotes;
  assert.equal(q.length, 3);
  assert.ok(q.every((x) => x.ok));
  const a = read(root, 'analysis.json');
  assert.ok(a['005930']?.headline, '+4.2% 종목은 분석');
  assert.equal(a['000660'], undefined, '+0.3% 종목은 분석 안 함');
  assert.equal(a['005930'].at, NOW_KR);
  const m = read(root, 'market.json');
  assert.equal(m.briefs.length, 2);
  // 호출 순서: 코스피 브리핑 → 코스닥 브리핑 → 종목 분석. 덜 쓴 모델부터 → 주·대체·주
  assert.deepEqual([m.briefs[0].reason.ai.model, m.briefs[1].reason.ai.model, a['005930'].model], ['model-primary', 'model-fallback', 'model-primary']);
  assert.equal(m.briefs[0].reason.aiAt, NOW_KR);
  assert.deepEqual(read(root, 'status.json'), {
    ai: { state: 'ok', model: 'model-primary', used: 3, cap: 40 },
    budget: { day: QDAY, used: { 'model-primary': 2, 'model-fallback': 1 }, out: {} },
  });
  assert.ok(read(root, 'history.json').AAPL.closes.length > 100);
  assert.equal(read(root, 'investors.json').AAPL, undefined, '해외 종목 수급 없음');
  assert.equal(NET.blocked.length, 0, `차단된 호출: ${NET.blocked.join(', ')}`);
  assert.deepEqual(fs.readdirSync(path.join(root, 'docs', 'data')).filter((f) => f.endsWith('.tmp')), []);
});
await test('시그니처 재사용: 입력이 같으면 두 번째 회차 AI 호출 0회 · 상태 파일 그대로', async () => {
  const root = workspace();
  await pipeline(root);
  assert.ok(geminiCalls() > 0);
  const before = raw(root, 'analysis.json');
  const statusBefore = raw(root, 'status.json');
  const { value } = await pipeline(root, {}, NOW_KR + 5 * MIN);
  assert.equal(geminiCalls(), 0);
  assert.equal(raw(root, 'analysis.json'), before);
  assert.equal(raw(root, 'status.json'), statusBefore, 'AI 호출이 없던 회차는 상태 파일을 건드리지 않음');
  assert.ok(!value.written.includes('status.json'));
});
await test('전부 실패: 기존 데이터 파일 모두 그대로 · 예외 없이 종료', async () => {
  const root = workspace(ITEMS, true);
  const seeds = Object.fromEntries(FILES.map((f) => [f, raw(root, f)]));
  NET.routes = [{ re: /./, fn: () => { throw new TypeError('fetch failed'); } }];
  NET.calls = []; NET.bodies = []; NET.blocked = [];
  const { value } = await quiet(() => run({ root, now: NOW_KR, calendar: false }));
  assert.deepEqual(value.written, []);
  for (const f of FILES) assert.equal(raw(root, f), seeds[f], `${f} 보존`);
});
await test('부분 실패: 야후 장애 → 국내 시세는 갱신, 과거시세 파일은 보존', async () => {
  const root = workspace(ITEMS, true);
  const histSeed = raw(root, 'history.json');
  await pipeline(root, { yahoo: () => text('upstream error', 500) });
  const q = read(root, 'quotes.json').quotes;
  assert.ok(q.find((x) => x.code === '005930').ok);
  assert.equal(q.find((x) => x.code === 'AAPL').ok, false);
  assert.equal(raw(root, 'history.json'), histSeed, '과거시세는 기존 유지');
  assert.equal(read(root, 'market.json').indices.length, 2, '국내 지수만');
});
await test('AI 모델 사용 불가(404): 대체 모델로 분석 · 그날은 다시 시도 안 함 · 다음 한도일에 재확인', async () => {
  const root = workspace();
  const gemini = (model) => (model === 'model-primary'
    ? json({ error: { code: 404, message: 'models/model-primary is not found' } }, 404)
    : json(geminiOk));
  const { lines } = await pipeline(root, { gemini });
  assert.equal(read(root, 'analysis.json')['005930'].model, 'model-fallback');
  assert.equal(geminiCalls('model-primary'), 1);
  assert.ok(lines.some((l) => l.includes('모델 사용 불가(model-primary)')));
  assert.deepEqual(read(root, 'status.json'), {
    ai: { state: 'ok', model: 'model-fallback', used: 3, cap: 20 },
    budget: { day: QDAY, used: { 'model-fallback': 3 }, out: { 'model-primary': 'unavailable' } },
  });
  await pipeline(root, { gemini, newsTag: 'b', krPct: { '005930': 7.2, '000660': 0.3 } }, NOW_KR + 10 * MIN); // 같은 날, 입력 바뀜(등락 4→7%) → 새 분석 필요(81차 — 기사만 바뀐 건 1시간 안엔 그대로라 등락으로)
  assert.ok(geminiCalls('model-fallback') > 0);
  assert.equal(geminiCalls('model-primary'), 0, '같은 한도일엔 주 모델을 다시 부르지 않음');
  await pipeline(root, { gemini, newsTag: 'c' }, NEXT_DAY);
  assert.equal(geminiCalls('model-primary'), 1, '다음 한도일엔 한 번 다시 확인');
});
await test('AI 키 오류(403): 첫 호출 뒤 회차 내 AI 중지', async () => {
  const root = workspace();
  const { value } = await pipeline(root, { gemini: () => json({ error: { code: 403 } }, 403) });
  assert.equal(geminiCalls(), 1);
  assert.equal(value.ai.disabled, 'auth');
  assert.equal(read(root, 'status.json').ai.state, 'auth');
  assert.ok(read(root, 'quotes.json').quotes.every((x) => x.ok), 'AI 장애가 시세 갱신을 막지 않음');
});
await test('AI 분당 한도(429): 모델마다 재시도 2회 후 회차 내 중지 · 하루 제외는 안 함', async () => {
  const root = workspace();
  const { value } = await pipeline(root, { gemini: () => quota429('Minute') });
  assert.deepEqual([geminiCalls('model-primary'), geminiCalls('model-fallback')], [3, 3]);
  assert.equal(value.ai.disabled, 'quota');
  const s = read(root, 'status.json');
  assert.equal(s.ai.state, 'quota');
  assert.deepEqual(s.budget.out, {}, '분당 한도는 기록하지 않음');
  await pipeline(root, {}, NOW_KR + 5 * MIN);
  assert.ok(geminiCalls('model-primary') > 0, '다음 회차엔 바로 다시 사용');
  assert.equal(read(root, 'status.json').ai.state, 'ok');
});
await test('AI 일일 한도(429 PerDay): 재시도 없이 대체 모델로 · 그날은 다시 시도 안 함', async () => {
  const root = workspace();
  const gemini = (model) => (model === 'model-primary' ? quota429('Day') : json(geminiOk));
  await pipeline(root, { gemini });
  assert.equal(geminiCalls('model-primary'), 1, '일일 한도는 재시도하지 않음');
  assert.equal(read(root, 'analysis.json')['005930'].model, 'model-fallback');
  const s = read(root, 'status.json');
  assert.deepEqual([s.ai.state, s.budget.out, s.ai.cap], ['ok', { 'model-primary': 'quota' }, 20], '빠진 모델은 쓴 만큼(0)만 예산에 남음');
  await pipeline(root, { gemini, newsTag: 'b' }, NOW_KR + 10 * MIN);
  assert.equal(geminiCalls('model-primary'), 0);
});
await test('AI 무료 한도 0인 모델(429 limit: 0): 재시도 없이 그날 사용 불가로 제외 · 다른 모델로 분석', async () => {
  const root = workspace();
  const zero = json({ error: { code: 429, status: 'RESOURCE_EXHAUSTED',
    message: 'Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: model-fallback',
    details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier' }] }] } }, 429);
  await pipeline(root, { gemini: (model) => (model === 'model-fallback' ? zero : json(geminiOk)) });
  assert.equal(geminiCalls('model-fallback'), 1, '분당 한도로 오인해 재시도하지 않음');
  const s = read(root, 'status.json');
  assert.deepEqual([s.ai.state, s.budget.out], ['ok', { 'model-fallback': 'unavailable' }]);
  assert.equal(read(root, 'analysis.json')['005930'].model, 'model-primary');
  await pipeline(root, { newsTag: 'b', gemini: (model) => (model === 'model-fallback' ? zero : json(geminiOk)) }, NOW_KR + 10 * MIN);
  assert.equal(geminiCalls('model-fallback'), 0, '같은 한도일엔 다시 부르지 않음');
});
await test('기본 AI 모델: 무료 Flash-Lite 3종(주 2.5 · 대체 3.5 · 3.1) — 환경변수로 바꿀 수 있음', () => {
  const saved = { m: process.env.GEMINI_MODEL, f: process.env.GEMINI_FALLBACK_MODELS };
  try {
    delete process.env.GEMINI_MODEL; delete process.env.GEMINI_FALLBACK_MODELS;
    src.resetState();
    assert.deepEqual(src.aiModels(), ['gemini-2.5-flash-lite', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
    process.env.GEMINI_FALLBACK_MODELS = ' gemini-3.5-flash-lite , ,gemini-2.5-flash-lite ';
    src.resetState();
    assert.deepEqual(src.aiModels(), ['gemini-2.5-flash-lite', 'gemini-3.5-flash-lite'], '공백·빈 항목·중복 정리');
  } finally {
    process.env.GEMINI_MODEL = saved.m; process.env.GEMINI_FALLBACK_MODELS = saved.f;
    src.resetState();
  }
});
await test('모든 모델 일일 한도 소진: 호출 없이 한도 소진 상태 유지 → 다음 한도일에 자동 재개', async () => {
  const root = workspace();
  await pipeline(root, { gemini: () => quota429('Day') });
  assert.deepEqual([geminiCalls('model-primary'), geminiCalls('model-fallback')], [1, 1]);
  assert.equal(read(root, 'status.json').ai.state, 'quota');
  await pipeline(root, { newsTag: 'b' }, NOW_KR + 10 * MIN);
  assert.equal(geminiCalls(), 0, '같은 한도일엔 부르지 않음');
  assert.equal(read(root, 'status.json').ai.state, 'quota');
  await pipeline(root, { newsTag: 'b' }, NEXT_DAY);
  assert.ok(geminiCalls() > 0);
  const s = read(root, 'status.json');
  assert.deepEqual([s.ai.state, s.budget.day, s.budget.out], ['ok', '2026-10-15', {}]);
});
await test('지수 브리핑: 이전 AI 실패(null)는 재사용하지 않고 한도 회복 후 다시 생성', async () => {
  const root = workspace();
  await pipeline(root, { gemini: () => quota429('Day') });   // 한도 소진 → 브리핑 AI 실패
  assert.equal(read(root, 'market.json').briefs[0].reason.ai, null);
  await pipeline(root, {}, NEXT_DAY);                           // 한도 회복, 입력은 그대로
  assert.ok(read(root, 'market.json').briefs[0].reason.ai, '실패했던 브리핑 AI를 다시 생성해야 함');
});
await test('지수 브리핑: 90분 안엔 헤드라인이 바뀌어도 재사용 · 지나면 갱신 · 방향 바뀌면 즉시 · 실패 시 이전 판단 유지', async () => {
  const root = workspace();
  const brief = () => read(root, 'market.json').briefs[0].reason;
  await pipeline(root, { newsTag: 'a' });
  assert.equal(briefCalls(), 2);
  await pipeline(root, { newsTag: 'b' }, NOW_KR + 30 * MIN);
  assert.equal(briefCalls(), 0, '30분 뒤: 헤드라인만 바뀜 → 재사용');
  assert.ok(brief().headlines[0].title.startsWith('b '), '헤드라인은 최신으로');
  assert.equal(brief().aiAt, NOW_KR);
  await pipeline(root, { newsTag: 'b' }, NOW_KR + 100 * MIN);
  assert.equal(briefCalls(), 2, '90분이 지나면 갱신 — 직전 회차와 입력이 같아도 판단 당시(a)와 다르면');
  assert.equal(brief().aiAt, NOW_KR + 100 * MIN);
  await pipeline(root, { newsTag: 'b', idxPct: 1.5 }, NOW_KR + 110 * MIN);
  assert.equal(briefCalls(), 2, '급락→급등으로 방향이 바뀌면 바로 갱신');
  assert.equal(brief().dir, 'up');
  const kept = brief().ai;
  await pipeline(root, { newsTag: 'd', idxPct: 1.5, gemini: () => json({ error: { code: 500 } }, 500) }, NOW_KR + 210 * MIN);
  assert.ok(briefCalls() > 0, '갱신 시도');
  assert.deepEqual(brief().ai, kept, '실패하면 이전 판단 유지');
  assert.equal(brief().aiAt, NOW_KR + 110 * MIN);
  await pipeline(root, { newsTag: 'd', idxPct: 1.5 }, NOW_KR + 215 * MIN);
  assert.equal(briefCalls(), 2, '실패했던 갱신은 입력이 그대로여도 다음 회차에 다시 시도');
  assert.equal(brief().aiAt, NOW_KR + 215 * MIN);
  await pipeline(root, { newsTag: 'd', idxPct: -0.5, gemini: () => json({ error: { code: 500 } }, 500) }, NOW_KR + 220 * MIN);
  assert.equal(brief().ai, null, '방향이 바뀌었는데 실패하면 이전(다른 방향) 판단은 버림');
});
await test('지수 브리핑(137차): 보합(±1%) 안에서 판단 때와 방향이 뒤집혀 0.5%p 넘게 움직이면 90분 안이어도 다시 · 같은 방향·0 언저리 작은 흔들림은 재사용 · 판단 당시 등락(aiPct) 남김 · 예전 판단은 1% 구간으로 어림', async () => {
  const root = workspace();
  const brief = () => read(root, 'market.json').briefs[0].reason;
  // 실제 12/2 코스닥: 13:45 +0.75%에 '…0.75% 상승세' → 15:10 -0.19%에도 그대로였다
  await pipeline(root, { newsTag: 'a', idxPct: 0.75 });
  assert.equal(briefCalls(), 2);
  assert.equal(brief().aiPct, 0.75, '판단 당시 등락');
  await pipeline(root, { newsTag: 'b', idxPct: 0.4 }, NOW_KR + 20 * MIN);
  assert.equal(briefCalls(), 0, '같은 방향 — 재사용');
  await pipeline(root, { newsTag: 'b', idxPct: -0.19 }, NOW_KR + 40 * MIN);
  assert.equal(briefCalls(), 2, '+0.75% → -0.19% 뒤집힘 — 90분 안이어도 다시');
  assert.equal(brief().aiPct, -0.19);
  assert.equal(brief().aiAt, NOW_KR + 40 * MIN);
  await pipeline(root, { newsTag: 'c', idxPct: 0.05 }, NOW_KR + 60 * MIN);
  assert.equal(briefCalls(), 0, '-0.19% → +0.05%(0.24%p) — 작은 흔들림은 재사용');
  // aiPct가 없던 예전 판단(+0.75%의 1% 구간 '1')도 -0.19%면 다시
  const r2 = workspace();
  await pipeline(r2, { newsTag: 'a', idxPct: 0.75 });
  const m = read(r2, 'market.json');
  for (const b of m.briefs) delete b.reason.aiPct;
  writeData(r2, 'market.json', m);
  await pipeline(r2, { newsTag: 'b', idxPct: -0.19 }, NOW_KR + 40 * MIN);
  assert.equal(briefCalls(), 2, '예전 판단도 1% 구간으로 어림해 다시');
});
await test('장 밖 재사용: 마감한 시장의 지수·종목은 뉴스만 바뀌면 다시 분석 안 함 · 미국 종목은 장중에도 종목마다 부르지 않음(194차)', async () => {
  const root = workspace();
  const US_OPEN = T('2026-10-15T15:00:00Z');   // 금 00:00 KST · 목 11:00 EDT — 국내 마감 후, 미국 장중(새 한도일)
  const KR_NEXT = T('2026-10-16T01:00:00Z');   // 금 10:00 KST — 국내 장중, 미국 마감 후
  await pipeline(root, { newsTag: 'a' });                                        // 국내 장중: 브리핑 2 + 005930
  const kr = read(root, 'analysis.json')['005930'];
  const kospi = read(root, 'market.json').briefs[0].reason;
  await pipeline(root, { newsTag: 'b', usPct: { AAPL: 3 } }, US_OPEN);
  assert.equal(briefCalls(), 0, '국내 마감 후: 지수 브리핑 재사용');
  assert.equal(geminiCalls(), 0, '미국 장중 종목(AAPL +3%)도 부르지 않음(194차 — 미국은 장 마감 정리 한 번)');
  let a = read(root, 'analysis.json');
  assert.deepEqual(a['005930'], kr, '국내 종목 분석 그대로');
  assert.equal(a.AAPL, undefined);
  assert.deepEqual(read(root, 'market.json').briefs[0].reason.ai, kospi.ai);
  await pipeline(root, { newsTag: 'c', usPct: { AAPL: 3 } }, KR_NEXT);
  a = read(root, 'analysis.json');
  assert.equal(a['005930'].at, KR_NEXT, '국내 장중: 새 뉴스로 다시 분석');
  assert.equal(a.AAPL, undefined);
  assert.equal(briefCalls(), 2);
  // 장 밖(시세 '마감')이어도 등락 구간이 바뀌면 다시(뉴스만 바뀐 건 그대로 — '휴장일' 테스트)
  await pipeline(root, { newsTag: 'd', krStatus: 'CLOSE', idxStatus: 'CLOSE', krPct: { '005930': 6.4, '000660': 0.3 } }, KR_NEXT + 5 * MIN);
  assert.equal(read(root, 'analysis.json')['005930'].at, KR_NEXT + 5 * MIN, '장 밖이어도 등락 구간이 바뀌면 다시 분석');
});
await test('장 밖 재사용: 지수도 판단 당시와 등락 구간이 달라졌으면(마감 직전 급변) 마감 후 갱신 — 저녁·밤엔 풀리는 몫이 없어 마감 직후(리셋 전 1시간)에(194차)', async () => {
  const root = workspace();
  await pipeline(root, { idxPct: -1.2 });                                        // 장중 -1.2%에 판단
  await pipeline(root, { idxPct: -2.6, idxStatus: 'CLOSE' }, T('2026-10-15T06:40:00Z')); // 15:40 마감 뒤 확인해 보니 -2.6%
  assert.equal(briefCalls(), 2);
  assert.equal(read(root, 'market.json').briefs[0].reason.aiSig.split('|')[0], '-3');
  const late = workspace();
  await pipeline(late, { idxPct: -1.2 });
  await pipeline(late, { idxPct: -2.6, idxStatus: 'CLOSE' }, T('2026-10-15T15:00:00Z')); // 자정(새 한도일 · 국내 개장 전)
  assert.equal(briefCalls(), 0, '자정엔 몫이 없어 기다림(194차 — 예전엔 미국 장 몫)');
});
await test('시간 배분: 리셋 직후(장 시간 전)엔 순서 대기 → 국내 장중에 분석', async () => {
  const root = workspace();
  const { lines } = await pipeline(root, {}, NOW_EVE);
  assert.equal(geminiCalls(), 0);
  assert.equal(read(root, 'status.json').ai.state, 'wait');
  assert.equal(read(root, 'status.json').ai.next, T('2026-10-15T00:01:00Z'), '다음 분석 가능 시각 기록(다음 날 09:01 KST — 국내 개장 몫, 194차)');
  assert.ok(lines.some((l) => l.includes('한도 배분 대기 1')), '종목 분석도 배분 대기로 미룸');
  assert.equal(read(root, 'analysis.json')['005930'], undefined);
  assert.equal(read(root, 'market.json').briefs[0].reason.ai, null);
  await pipeline(root, {}, NOW_KR);
  assert.ok(geminiCalls() > 0);
  assert.equal(read(root, 'status.json').ai.state, 'ok');
  assert.ok(read(root, 'analysis.json')['005930']?.headline);
});
await test('시간 배분: 몫을 다 쓰면 대기, 리셋 1시간 전엔 남은 한도 사용', async () => {
  const root = workspace();
  writeData(root, 'status.json', statusSeed({ 'model-primary': 20, 'model-fallback': 19 }));
  await pipeline(root, {}, T('2026-10-15T05:00:00Z'));   // 14:00 KST — 몫 31회 < 사용 39회
  assert.equal(geminiCalls(), 0);
  assert.equal(read(root, 'status.json').ai.state, 'wait');
  await pipeline(root, {}, T('2026-10-15T06:30:00Z'));   // 15:30 KST — 리셋 30분 전
  assert.equal(geminiCalls(), 3);
  const s = read(root, 'status.json');
  assert.deepEqual([s.ai.state, s.ai.used, s.ai.cap], ['ok', 42, 42]);
});
await test('AI 상태: 호출할 일 없는 첫 회차는 대기(idle) 기록, 이후 호출 있으면 정상', async () => {
  const root = workspace();
  await pipeline(root, CALM);
  assert.equal(geminiCalls(), 0);
  assert.deepEqual(read(root, 'status.json').ai, { state: 'idle', model: null, used: 0, cap: 40 });
  await pipeline(root);                       // 이번엔 급등 종목·헤드라인 있음 → 실제 호출 → 정상
  assert.equal(read(root, 'status.json').ai.state, 'ok');
});
await test('AI 상태: 한도 소진 표시는 그 한도일 동안 유지 · 다음 한도일엔 분석할 게 없어도 풀림', async () => {
  const root = workspace();
  writeData(root, 'status.json', { ai: { state: 'quota', model: 'model-primary', used: 20, cap: 20 },
    budget: { day: QDAY, used: { 'model-primary': 20 }, out: { 'model-primary': 'quota', 'model-fallback': 'quota' } } });
  await pipeline(root, CALM, NOW_KR + 5 * MIN);
  assert.equal(read(root, 'status.json').ai.state, 'quota');
  await pipeline(root, CALM, NEXT_DAY);
  assert.equal(geminiCalls(), 0);
  const s = read(root, 'status.json');
  assert.deepEqual([s.ai.state, s.budget.day, s.budget.out], ['idle', '2026-10-15', {}]);
});
await test('AI 키 없음: 호출 0회 · 나머지는 정상 갱신', async () => {
  const saved = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const root = workspace();
    const { value, lines } = await pipeline(root);
    assert.equal(geminiCalls(), 0);
    assert.equal(value.ai.enabled, false);
    assert.ok(value.written.includes('quotes.json'));
    assert.ok(lines.some((l) => l.includes('키 없음')));
    assert.deepEqual(read(root, 'status.json'), { ai: { state: 'off' } });
  } finally { process.env.GEMINI_API_KEY = saved; }
});
await test('잘못된 설정: 유효 종목 0개·깨진 JSON → 아무것도 쓰지 않음', async () => {
  for (const cfg of [JSON.stringify({ items: [{ code: 'ABC', market: 'KR' }] }), '{ 깨진 json']) {
    const root = workspace(cfg, true);
    const seeds = Object.fromEntries(FILES.map((f) => [f, raw(root, f)]));
    const { value } = await pipeline(root);
    assert.deepEqual(value.written, []);
    for (const f of FILES) assert.equal(raw(root, f), seeds[f]);
    assert.equal(NET.calls.length, 0, '설정이 틀리면 외부 호출도 안 함');
  }
});

// ===== 외부 호출 줄이기 · 휴장일 · 해외 종목 문구 · 다음 분석 시각 =====
const callsTo = (re) => NET.calls.filter((u) => re.test(decodeURIComponent(u))).length;
const HIST_RE = /query1\.finance\.yahoo\.com\/v8\/finance\/chart\/.*range=6mo/;
const STOCK_NEWS_RE = /news\.google\.com\/rss\/search\?q=.*(주가|stock)/;
const STOCK_TREND_RE = /m\.stock\.naver\.com\/api\/stock\/\d{6}\/trend/;
await test('외부 호출 줄이기: 과거시세·수급 30분, 뉴스 15분마다(그 종목 시장이 움직이는 시간대엔 회차마다 — 182차)만 새로 받고 그 사이엔 직전 값 · 새 종목은 바로', async () => {
  const root = workspace();
  const opt = { refreshAll: false, fast: true };
  await pipeline(root, { newsTag: 'a' }, NOW_KR, opt);                       // 12:00 — 모두 갱신 시각
  assert.deepEqual([callsTo(HIST_RE), callsTo(STOCK_NEWS_RE), callsTo(STOCK_TREND_RE)], [3, 3, 2]);
  const hist0 = raw(root, 'history.json');
  await pipeline(root, { newsTag: 'b' }, NOW_KR + 6 * MIN, opt);             // 12:06 — 과거시세·수급 갱신 시각 아님 · 국내 뉴스는 장 시간대라 회차마다(182차) · 미국(뉴욕 23:06)은 15분마다
  assert.deepEqual([callsTo(HIST_RE), callsTo(STOCK_NEWS_RE), callsTo(STOCK_TREND_RE)], [0, 2, 0], '과거시세·수급·미국 뉴스는 직전 값 재사용');
  assert.ok(read(root, 'news.json')['005930'].items[0].title.startsWith('b '), '국내 뉴스는 새로');
  assert.ok(read(root, 'news.json').AAPL.items[0].title.startsWith('a '), '미국 뉴스는 직전 것 그대로');
  assert.equal(raw(root, 'history.json'), hist0);
  assert.equal(geminiCalls(), 0, '장중 기사만 바뀐 것은 1시간 안 다시 분석 안 함(81차)');
  await pipeline(root, { newsTag: 'b' }, NOW_KR + 15 * MIN, opt);            // 12:15 — 뉴스 갱신 시각(미국도)
  assert.deepEqual([callsTo(HIST_RE), callsTo(STOCK_NEWS_RE), callsTo(STOCK_TREND_RE)], [0, 3, 0]);
  assert.ok(read(root, 'news.json')['005930'].items[0].title.startsWith('b '));
  fs.writeFileSync(path.join(root, 'config', 'watchlist.json'), JSON.stringify({ items: [...ITEMS, { code: '035420', market: 'KR', name: 'NAVER' }] }));
  await pipeline(root, { newsTag: 'b' }, NOW_KR + 21 * MIN, opt);            // 12:21 — 새 종목만 바로
  assert.deepEqual([callsTo(HIST_RE), callsTo(STOCK_NEWS_RE), callsTo(STOCK_TREND_RE)], [1, 3, 1], '추가된 종목만 받음(국내 뉴스는 장 시간대라 회차마다 — 182차)');
  assert.ok(read(root, 'history.json')['035420'] && read(root, 'news.json')['035420'] && read(root, 'investors.json')['035420']);
});
await test('받기에 실패한 종목은 직전 과거시세·뉴스를 유지(파일에서 빠지지 않음)', async () => {
  const root = workspace();
  await pipeline(root);
  const before = read(root, 'history.json').AAPL;
  const yahoo = (m, u) => (/range=6mo/.test(u) && /AAPL/.test(u) ? text('error', 500) : json(yahooChart(decodeURIComponent(m[1]))));
  // 삼성전자 뉴스만 실패(나머지는 성공 → 파일은 새로 써짐) — 실패한 종목은 직전 뉴스를 지켜야 한다
  const news = (m, u) => (decodeURIComponent(u).includes('삼성전자') ? text('error', 500) : text(rss('new', queryName(u))));
  await pipeline(root, { yahoo, news }, NOW_KR + 30 * MIN);
  assert.deepEqual(read(root, 'history.json').AAPL, before, 'AAPL 과거시세 유지');
  const all = read(root, 'news.json');
  assert.ok(all['005930'].ok && all['005930'].items.length && !all['005930'].items[0].title.startsWith('new '), '실패한 종목 → 직전 뉴스 유지');
  assert.ok(all['000660'].items[0].title.startsWith('new '), '성공한 종목은 새 뉴스');
});
await test('휴장일: 장 시간이어도 시세가 마감이면 뉴스만 바뀐 종목·지수는 다시 분석하지 않음', async () => {
  const root = workspace();
  await pipeline(root, { newsTag: 'a' });                                                       // 평일 장중 분석
  await pipeline(root, { newsTag: 'b', krStatus: 'CLOSE', idxStatus: 'CLOSE' }, NOW_KR + 100 * MIN);
  assert.equal(geminiCalls(), 0, '휴장 — 등락 그대로, 뉴스만 바뀜 → 재분석·재판단 없음');
  await pipeline(root, { newsTag: 'c' }, NOW_KR + 200 * MIN);                                    // 장이 열려 있으면 다시
  assert.ok(briefCalls() > 0 && geminiCalls() > briefCalls(), '지수 브리핑·종목 분석 모두 갱신');
});
await test('AI를 꺼 둔 종목(ai: false): 급등락이어도 종합분석 안 함(한도 안 씀) · 직전 분석 버림 · 시세에 ai: false · 급등락 기록은 뉴스·공시 이유', async () => {
  const root = workspace([{ code: '005930', market: 'KR', name: '삼성전자', ai: false }, { code: '000660', market: 'KR', name: 'SK하이닉스' }, { code: 'AAPL', market: 'US', name: '애플' }]);
  writeData(root, 'analysis.json', { '005930': { headline: '예전 분석', summary: '', factors: [], outlook: '', sig: 'x', at: NOW_KR - 3600e3 } });
  await pipeline(root, { krPct: { '005930': 4.2, '000660': 3.5 }, usPct: { AAPL: 3 } }); // 삼성전자 +4.2% · SK하이닉스 +3.5% · 애플 +3% 급등
  const bodies = NET.bodies.filter((b, i) => isGemini(NET.calls[i]));
  assert.ok(!bodies.some((b) => b.includes("'삼성전자'")), 'AI를 꺼 둔 종목은 요청하지 않음');
  assert.ok(bodies.some((b) => b.includes("'SK하이닉스'")), '켜 둔 종목은 그대로');
  assert.ok(!bodies.some((b) => b.includes("'애플'")), '미국 종목은 종목마다 부르지 않음(194차)');
  const an = read(root, 'analysis.json');
  assert.ok(!an['005930'] && an['000660'], '직전 분석도 버림');
  const qs = read(root, 'quotes.json').quotes;
  assert.equal(qs.find((q) => q.code === '005930').ai, false);
  assert.ok(!('ai' in qs.find((q) => q.code === 'AAPL')), '켜 둔 종목엔 표시 없음');
  assert.notEqual(read(root, 'moves.json')['005930'][0].s, 'ai', '급등락 기록 이유는 뉴스·공시');
});
await test('해외 종목 AI 분석: 미국 증시 관점 · 달러 소수 둘째 자리 · 수급 줄 없음(국내는 그대로) · 파이프라인은 국내 종목만(194차 — 함수는 그대로)', async () => {
  const root = workspace();
  await pipeline(root, { usPct: { AAPL: 3 } });
  const bodyOf = (name) => NET.bodies.find((b, i) => isGemini(NET.calls[i]) && b.includes(`'${name}'`));
  const kr = bodyOf('삼성전자');
  assert.ok(kr && !bodyOf('애플'), '국내 종목만 분석 요청(194차 — 미국 종목은 장 마감 정리 한 번)');
  src.resetState(); src.setAiBudget(null);
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.aiStockAnalysis({ quote: { ok: true, code: 'AAPL', market: 'US', name: '애플', price: 231.4, changePct: 3, high: 233, low: 225, asOf: '2026-10-14T19:00:00Z' }, news: { ok: true, items: [] }, flow: null, history: null, disclosures: null, schedule: [], now: NOW_KR });
  const us = bodyOf('애플');
  assert.ok(us, '함수로 부르면 미국 종목 지시문');
  assert.ok(us.includes('미국 증시 애널리스트') && !us.includes('수급(순매수)') && /현재가 \$\d+\.\d{2}/.test(us), us.slice(0, 200));
  assert.ok(kr.includes('한국 증시 애널리스트') && kr.includes('수급(순매수)') && /현재가 [\d,]+원/.test(kr));
});
await test('일정 → AI 분석: 가까운 일정(그 시장 날짜로 그제~7일 뒤)을 오늘·어제·내일로 · 지난 공시·이미 낸 실적 공시·기간 밖·다른 종목은 뺌 · 시그니처는 그대로', async () => {
  const bodyOf = (name) => NET.bodies.find((b, i) => isGemini(NET.calls[i]) && b.includes(`'${name}'`)) || '';
  const K = (d, k, t, x = {}) => ({ d, c: '005930', n: '삼성전자', m: 'KR', k, t, ...x });
  const A = (d, k, t, x = {}) => ({ d, c: 'AAPL', n: '애플', m: 'US', k, t, ...x });
  // NOW_KR = 10/15(목) 12:00 서울 = 10/14(수) 23:00 뉴욕
  const events = [K('20261012', 'div', '배당 기준일'), A('20261012', 'div', '배당락', { s: '주당 $0.27' }), K('20261013', 'ir', '기업설명회(IR)', { tm: '10:00' }),
    A('20261014', 'earn', '실적 발표', { s: '미국 장 마감 뒤' }), K('20261015', 'earn', '실적 공시'), K('20261015', 'disc', '단일판매ㆍ공급계약체결', { tag: '계약' }),
    K('20261016', 'earn', '3분기 실적 발표 예정', { s: '결산실적 공시 예정일' }), { d: '20261016', c: '000660', n: 'SK하이닉스', m: 'KR', k: 'ir', t: '기업설명회(IR)' },
    K('20261022', 'meet', '임시주주총회', { tm: '09:00' }), K('20261023', 'cap', '자사주 매입 끝')];
  const root = workspace();
  writeData(root, 'calendar.json', { v: 1, pv: 4, at: NOW_KR, codes: [], kr: 'ok', us: 'ok', events, docs: {}, diag: [] });
  await pipeline(root, { usPct: { AAPL: 3 } });
  const kr = bodyOf('삼성전자');
  assert.equal(bodyOf('애플'), '', '미국 종목은 종목마다 부르지 않음(194차) — 일정 줄은 아래 함수로');
  src.resetState(); src.setAiBudget(null);
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.aiStockAnalysis({ quote: { ok: true, code: 'AAPL', market: 'US', name: '애플', price: 231.4, changePct: 3, high: 233, low: 225, asOf: '2026-10-14T19:00:00Z' }, news: { ok: true, items: [] }, flow: null, history: null, disclosures: null, schedule: events.filter((e) => e.c === 'AAPL'), now: NOW_KR });
  const us = bodyOf('애플');
  assert.ok(kr.includes('가까운 일정(전자공시 기준 — 오늘 움직임과 이어질 때만 원인으로)'), kr.slice(0, 900));
  for (const line of ['- 10/13 10:00 기업설명회(IR)', '- 내일 3분기 실적 발표 예정 — 결산실적 공시 예정일', '- 10/22 09:00 임시주주총회']) assert.ok(kr.includes(line), line);
  for (const line of ['배당 기준일', '- 오늘 실적 공시', '단일판매', '자사주 매입 끝', '- 내일 기업설명회(IR)']) assert.ok(!kr.includes(line), `뺄 일정: ${line}`);
  assert.ok(us.includes('가까운 일정(나스닥 기준') && us.includes('- 오늘 실적 발표 — 미국 장 마감 뒤') && us.includes('- 10/12 배당락 — 주당 $0.27'),
    '미국은 뉴욕 날짜로(서울로는 이미 10/15) — ' + us.slice(0, 900));
  const plain = workspace();
  await pipeline(plain, { usPct: { AAPL: 3 } });
  assert.ok(!bodyOf('삼성전자').includes('가까운 일정'), '달력이 없으면 일정 줄 없음');
  assert.equal(read(root, 'analysis.json')['005930'].sig, read(plain, 'analysis.json')['005930'].sig, '시그니처는 일정과 무관');
});
await test('미국 시간외: 시간대(프리 04:00~09:30·애프터 16:00~20:00 ET, 평일·서머타임) · 5분봉 마지막 체결 판정', () => {
  const w = (s) => bud.usExtWindow(T(s));
  assert.deepEqual(['2026-10-15T07:59:00Z', '2026-10-15T08:00:00Z', '2026-10-15T13:29:00Z', '2026-10-15T13:30:00Z', '2026-10-15T19:59:00Z',
    '2026-10-15T20:00:00Z', '2026-10-15T23:59:00Z', '2026-10-16T00:00:00Z', '2026-10-17T22:00:00Z', '2026-12-15T09:00:00Z', '2026-12-15T21:30:00Z'].map(w),
    [null, 'pre', 'pre', null, null, 'post', 'post', null, null, 'pre', 'post'], 'EDT 경계 · 토요일 · 겨울(EST)');
  const S = (s) => T(s) / 1000;
  const chart = (bars, reg = { start: S('2026-10-15T13:30:00Z'), end: S('2026-10-15T20:00:00Z') }) => ({ chart: { result: [{
    meta: { currentTradingPeriod: { regular: reg } }, timestamp: bars.map((b) => S(b[0])), indicators: { quote: [{ close: bars.map((b) => b[1]) }] } }] } });
  assert.deepEqual(src.extFromChart(chart([['2026-10-15T19:55:00Z', 200], ['2026-10-15T21:55:00Z', 206.5], ['2026-10-15T22:00:00Z', null]])),
    { session: 'post', price: 206.5, at: T('2026-10-15T21:55:00Z') }, '빈 봉은 건너뛰고 마지막 체결');
  assert.deepEqual(src.extFromChart(chart([['2026-10-15T11:00:00Z', 199]])), { session: 'pre', price: 199, at: T('2026-10-15T11:00:00Z') });
  assert.equal(src.extFromChart(chart([['2026-10-15T11:00:00Z', 199], ['2026-10-15T15:00:00Z', 201]])), null, '마지막 체결이 정규장 → 시간외 아님');
  assert.equal(src.extFromChart({ chart: { result: [{ meta: {} }] } }), null);
});
await test('미국 시간외(파이프라인): 애프터마켓에 받아 정규장 종가 대비로 · 시간대 밖엔 직전 값 · 새 정규장 뒤엔 버림 · 장중엔 없음', async () => {
  const S = (s) => T(s) / 1000;
  const REG_CLOSE = '2026-10-15T20:00:00Z';
  // 정규장 밖(마감) 시세 — normalize가 실제 현재 시각으로 장 상태를 정하므로 정규장 구간을 과거로, 마지막 정규장 체결은 고정 시각
  const closedQuote = (sym, lastRegular) => {
    const j = yahooChart(sym); const now = Math.floor(Date.now() / 1000);
    Object.assign(j.chart.result[0].meta, { regularMarketTime: S(lastRegular), currentTradingPeriod: { regular: { start: now - 7200, end: now - 3600 } } });
    return j;
  };
  const extChart = { chart: { result: [{ meta: { currentTradingPeriod: { regular: { start: S('2026-10-15T13:30:00Z'), end: S(REG_CLOSE) } } },
    timestamp: [S('2026-10-15T19:55:00Z'), S('2026-10-15T21:55:00Z')], indicators: { quote: [{ close: [225, 230] }] } }] } };
  const yahoo = (lastRegular) => (m, u) => {
    const sym = decodeURIComponent(m[1]);
    if (/interval=5m/.test(u)) return json(extChart);
    return json(sym === 'AAPL' ? closedQuote(sym, lastRegular) : yahooChart(sym));
  };
  const root = workspace();
  await pipeline(root, { yahoo: yahoo(REG_CLOSE) }, T('2026-10-15T22:00:00Z'));          // 목 18:00 ET — 애프터마켓
  const q1 = read(root, 'quotes.json').quotes.find((x) => x.code === 'AAPL');
  assert.equal(q1.marketStatus, 'CLOSE');
  assert.deepEqual(q1.ext, { session: 'post', price: 230, change: Math.round((230 - q1.price) * 10000) / 10000,
    changePct: Math.round(((230 - q1.price) / q1.price) * 10000) / 100, at: T('2026-10-15T21:55:00Z') });
  assert.equal(callsTo(/interval=5m/), 1, '미국 마감 종목만 시간외 요청(국내 제외)');
  await pipeline(root, { yahoo: yahoo(REG_CLOSE) }, T('2026-10-16T01:30:00Z'));          // 21:30 ET — 시간외 끝
  assert.equal(callsTo(/interval=5m/), 0, '시간대 밖엔 요청 안 함');
  assert.deepEqual(read(root, 'quotes.json').quotes.find((x) => x.code === 'AAPL').ext, q1.ext, '직전 값 유지');
  await pipeline(root, { yahoo: yahoo('2026-10-15T22:30:00Z') }, T('2026-10-16T02:00:00Z')); // 그 뒤에 정규장 체결이 생긴 상황
  assert.ok(!('ext' in read(root, 'quotes.json').quotes.find((x) => x.code === 'AAPL')), '새 정규장 체결보다 오래된 시간외는 버림');
  const fresh = workspace();                                                              // 배포 직후처럼 직전 값이 없으면
  await pipeline(fresh, { yahoo: yahoo(REG_CLOSE) }, T('2026-10-16T01:30:00Z'));         // 애프터마켓 끝난 밤에도 한 번 받음
  assert.equal(callsTo(/interval=5m/), 1);
  assert.equal(read(fresh, 'quotes.json').quotes.find((x) => x.code === 'AAPL').ext?.price, 230, '그날 마지막 시간외 가격');
  await pipeline(fresh, { yahoo: yahoo(REG_CLOSE) }, T('2026-10-16T01:35:00Z'));
  assert.equal(callsTo(/interval=5m/), 0, '채운 뒤엔 다시 받지 않음');
  assert.equal(bud.usAfterPostSameDay(T('2026-10-16T04:30:00Z')), false, '자정 지나면(새 날) 아님');
  const open = workspace();
  await pipeline(open, {}, T('2026-10-15T22:00:00Z'));                                   // 시세가 장중(OPEN)이면
  assert.equal(callsTo(/interval=5m/), 0);
  assert.ok(!('ext' in read(open, 'quotes.json').quotes.find((x) => x.code === 'AAPL')), '장중엔 시간외 없음');
});
await test('과거 시세: 최근 봉이 빠진 응답(야후 매일 밤 UTC 자정 무렵)은 직전 봉으로 보완 · 4일 넘게 모자라면 직전 것 유지 · 새 봉이 오면 새 값', async () => {
  const day = (ms) => new Date(ms).toISOString().slice(0, 10);
  const series = (endDay, base) => { // endDay까지 평일 130개 일봉, 종가 = base + 순번
    const ts = []; let t = Date.parse(`${endDay}T13:30:00Z`);
    while (ts.length < 130) { const wd = new Date(t).getUTCDay(); if (wd !== 0 && wd !== 6) ts.unshift(t / 1000); t -= 86400e3; }
    return { chart: { result: [{ meta: { regularMarketPrice: base }, timestamp: ts, indicators: { quote: [{ close: ts.map((_, i) => base + i) }] } }] } };
  };
  const yahoo = (endDay, base) => (m, u) => {
    const sym = decodeURIComponent(m[1]);
    if (/range=6mo/.test(u)) return json(series(endDay, base));
    if (/interval=5m/.test(u)) return json({ chart: { result: [{ meta: {}, timestamp: [], indicators: { quote: [{ close: [] }] } }] } });
    return json(yahooChart(sym));
  };
  const root = workspace();
  const tail = () => { const h = read(root, 'history.json').AAPL; return { n: h.closes.length, last: day(h.dates.at(-1)), lastClose: h.closes.at(-1), prevClose: h.closes.at(-2) }; };
  await pipeline(root, { yahoo: yahoo('2026-10-21', 100) });
  assert.deepEqual(tail(), { n: 130, last: '2026-10-21', lastClose: 229, prevClose: 228 });
  await pipeline(root, { yahoo: yahoo('2026-10-20', 200) }, NOW_KR + 5 * MIN);   // 마지막 날(10/21) 봉이 빠진 응답
  assert.deepEqual(tail(), { n: 131, last: '2026-10-21', lastClose: 229, prevClose: 329 }, '10/21 봉은 직전 값, 겹치는 10/20은 새 값');
  await pipeline(root, { yahoo: yahoo('2026-10-15', 300) }, NOW_KR + 10 * MIN);  // 4거래일 넘게 모자란 응답 → 깨진 것으로 보고 직전 것
  assert.deepEqual(tail(), { n: 131, last: '2026-10-21', lastClose: 229, prevClose: 329 });
  await pipeline(root, { yahoo: yahoo('2026-10-22', 400) }, NOW_KR + 15 * MIN);  // 새 날 봉이 들어오면 새 값 그대로
  assert.deepEqual(tail(), { n: 130, last: '2026-10-22', lastClose: 529, prevClose: 528 });
});
const sha10 = (buf) => crypto.createHash('sha1').update(buf).digest('hex').slice(0, 10);
await test('파일 지문(manifest.json): 화면이 받는 파일마다 sha1 앞 10자리 · 실제 내용과 일치 · 없는 파일은 빠짐 · 바뀐 파일만 바뀜 · 쓴 게 없으면 안 씀', async () => {
  const root = workspace();
  const { value } = await pipeline(root);
  assert.ok(value.written.includes('manifest.json'));
  const man = read(root, 'manifest.json');
  const names = ['analysis.json', 'feed.json', 'history.json', 'indexhist.json', 'investors.json', 'market.json', 'moves.json', 'news.json', 'quotes.json', 'status.json'];
  assert.deepEqual(Object.keys(man.files).sort(), names, '공시 키가 없으면 disclosures.json이 없어 빠짐(화면은 그 파일만 예전처럼)');
  for (const f of names) assert.equal(man.files[f], sha10(fs.readFileSync(file(root, f))), `${f} 지문`);
  // 다음 회차(간격 밖) — 시세는 바뀌고 과거 시세·뉴스·수급은 직전 값 그대로라 지문도 그대로
  await pipeline(root, { krPct: { '005930': 4.6, '000660': 0.3 } }, NOW_KR + 5 * MIN, { refreshAll: false });
  const man2 = read(root, 'manifest.json');
  assert.notEqual(man2.files['quotes.json'], man.files['quotes.json']);
  for (const f of ['history.json', 'news.json', 'investors.json']) assert.equal(man2.files[f], man.files[f], `${f} 그대로`);
  for (const f of Object.keys(man2.files)) assert.equal(man2.files[f], sha10(fs.readFileSync(file(root, f))), `${f} 지문(2회차)`);
  // 아무것도 못 받은 회차 — 직전 값을 그대로 다시 쓴 파일뿐이라 지문이 같고, 지문 파일도 다시 쓰지 않음
  // (쓴 파일이 하나도 없으면 아예 계산하지 않는 것은 '전부 실패' 테스트가 확인)
  const before = raw(root, 'manifest.json');
  NET.routes = [{ re: /./, fn: () => { throw new TypeError('fetch failed'); } }];
  const { value: v3 } = await quiet(() => run({ root, now: NOW_KR + 10 * MIN, calendar: false }));
  assert.ok(!v3.written.includes('manifest.json'), '같은 내용이면 지문 파일을 다시 쓰지 않음');
  assert.equal(raw(root, 'manifest.json'), before);
});
await test('급등락 기록(moves.json): ±2% 넘은 날의 등락·이유(AI > 공시 > 뉴스) · 시장 현지 날짜 · 2% 아래로 돌아오면 지움 · 더 나은 이유 유지 · 120일·20건·목록에서 빠진 종목 정리', async () => {
  const root = workspace();
  await pipeline(root, { krAt: NOW_KR });
  const mv = () => read(root, 'moves.json');
  assert.deepEqual(mv()['005930'], [{ d: '20261015', p: 4.2, r: '테스트 진단', s: 'ai' }], '+4.2% — 그날 AI 진단');
  assert.equal(mv()['000660'], undefined, '+0.3%는 기록 안 함');
  await pipeline(root, { krAt: NOW_KR + 5 * MIN, krPct: { '005930': 1.5, '000660': 0.3 } }, NOW_KR + 5 * MIN);
  assert.equal(mv()['005930'], undefined, '장중에 2% 아래로 돌아오면 그날 기록을 지움');
  // 이미 AI 이유가 있으면 AI가 실패해 뉴스밖에 없어도 그 이유를 지키고 등락만 고친다
  writeData(root, 'moves.json', { '005930': [{ d: '20261015', p: 3, r: '이전 AI 진단', s: 'ai' }] });
  fs.rmSync(file(root, 'analysis.json'));
  const fail = { gemini: () => text('upstream error', 500) };
  await pipeline(root, { ...fail, krAt: NOW_KR + 10 * MIN, krPct: { '005930': 3.3, '000660': 0.3 } }, NOW_KR + 10 * MIN);
  assert.deepEqual(mv()['005930'], [{ d: '20261015', p: 3.3, r: '이전 AI 진단', s: 'ai' }]);
  // 그날 AI 진단이 없으면(이틀 전 분석만 남아 있으면 쓰지 않음) 뉴스 제목(최근 것) — 길면 140자로 줄임
  const r2 = workspace();
  writeData(r2, 'analysis.json', { '005930': { headline: '이틀 전 진단', summary: 's', factors: [], outlook: 'o', sig: 'old', at: NOW_KR - 2 * 1440 * MIN } });
  await pipeline(r2, { ...fail, krAt: NOW_KR, newsTag: '가'.repeat(200) });
  const e2 = read(r2, 'moves.json')['005930'][0];
  assert.equal(e2.s, 'news');
  assert.ok(e2.r.length === 140 && e2.r.endsWith('…') && e2.r.startsWith('가가'), '긴 제목은 줄임');
  // 주요 공시가 있으면 뉴스보다 공시(최근 3일 안)
  await withDartKey(async () => {
    const r3 = workspace();
    await pipeline(r3, { ...fail, krAt: NOW_KR });
    const key = read(r3, 'disclosures.json')['005930'].items.find((x) => x.key);
    assert.deepEqual(read(r3, 'moves.json')['005930'][0], { d: '20261015', p: 4.2, r: `[${key.tag}] ${key.title}`, s: 'disc' });
    // 열흘 전 주요 공시는 그날 이유로 보지 않음 → 뉴스
    const r3b = workspace();
    await pipeline(r3b, { ...fail, krAt: NOW_KR, dartRows: { '00126380': [['20261005000100', '단일판매ㆍ공급계약체결']] } });
    assert.ok(read(r3b, 'disclosures.json')['005930'].items[0].key, '공시 자체는 주요 공시');
    assert.equal(read(r3b, 'moves.json')['005930'][0].s, 'news');
  });
  // 뉴스도 앞 평일부터 나온 것만(146차 — 예전엔 하루 전 날짜부터) — 움직인 날의 앞 평일보다 앞선 기사뿐이면 이유 없음
  // (나흘 뒤 시세 — 무슨 요일에 돌려도 오늘 기사가 그날의 앞 평일보다 앞선다 · 사흘 뒤면 금요일에 돌릴 때 월요일이 되어 금요일 기사가 앞 평일 안)
  const r3c = workspace();
  await pipeline(r3c, { ...fail, krAt: Date.now() + 4 * 1440 * MIN });
  assert.deepEqual(['r', 's'].map((k) => read(r3c, 'moves.json')['005930'][0][k]), ['', '']);
  // 미국 종목은 뉴욕 날짜 — 뉴욕 10/15 16:00(한국 10/16 05:00) 시세면 '20261015'
  const usAt = T('2026-10-15T20:00:00Z');
  const yahoo = (m, u) => {
    const sym = decodeURIComponent(m[1]);
    if (/interval=5m/.test(u)) return json({ chart: { result: [{ meta: {}, timestamp: [], indicators: { quote: [{ close: [] }] } }] } });
    const j = yahooChart(sym, sym === 'AAPL' ? -3.1 : undefined);
    if (sym === 'AAPL') j.chart.result[0].meta.regularMarketTime = usAt / 1000;
    return json(j);
  };
  const r4 = workspace();
  await pipeline(r4, { yahoo }, T('2026-10-15T21:00:00Z'));
  const us = read(r4, 'moves.json').AAPL[0];
  assert.deepEqual([us.d, us.p], ['20261015', -3.1]);
  // 정리 — 120일 넘은 기록·종목당 20건 초과·추적 목록에 없는 종목
  const r5 = workspace();
  const many = Array.from({ length: 14 }, (_, i) => ({ d: `202610${String(i + 1).padStart(2, '0')}`, p: -2.5, r: `기록${i}`, s: 'news' })); // 10/01~10/14
  const old = Array.from({ length: 12 }, (_, i) => ({ d: `202609${String(i + 10).padStart(2, '0')}`, p: 3, r: `9월${i}`, s: 'news' }));
  writeData(r5, 'moves.json', { '005930': [{ d: '20260607', p: 5, r: '오래됨', s: 'ai' }], '000660': [...many, ...old], ZZZZ: [{ d: '20261014', p: 3, r: 'x', s: 'ai' }] });
  await pipeline(r5, { krAt: NOW_KR });
  const m5 = read(r5, 'moves.json');
  assert.deepEqual(m5['005930'].map((x) => x.d), ['20261015'], '120일 넘은 기록은 지우고 오늘 것만');
  assert.equal(m5['000660'].length, 20, '종목당 20건');
  assert.equal(m5['000660'][0].d, '20261014', '최신순');
  assert.equal(m5.ZZZZ, undefined, '추적 목록에서 빠진 종목은 지움');
});
await test('뉴스 관련도: 우선주는 보통주 이름 · 영문 핵심 이름 · 별칭 · 미국 티커(대문자 단어) · 무관 기사·도박 스팸 제외', () => {
  assert.deepEqual([src.krBaseName('LG전자우', '066575'), src.krBaseName('현대차2우B', '005387'), src.krBaseName('삼성전자', '005930')], ['LG전자', '현대차', '삼성전자']);
  assert.deepEqual(['Tesla, Inc.', 'Amazon.com, Inc.', 'Super Micro Computer, Inc.', 'Taiwan Semiconductor Manufacturing Company Ltd.', 'Space Exploration Technologies Corp. Class A', 'NVIDIA Corporation']
    .map(src.enCoreName), ['Tesla', 'Amazon', 'Super Micro Computer', 'Taiwan Semiconductor Manufacturing', 'Space Exploration Technologies', 'NVIDIA']);
  const ok = (title, item) => src.isRelevantNews(title, item);
  const kr = (code, name) => ({ code, name, market: 'KR' });
  const us = (code, name, en) => ({ code, name, market: 'US', en });
  assert.equal(ok('여러 기능이 함께 나올 때 읽는 토토미 쌀국수 작동 순서', kr('066575', 'LG전자우')), false, '무관 기사');
  assert.equal(ok('LG전자, 3분기 영업이익 시장 기대 웃돌아', kr('066575', 'LG전자우')), true, '우선주는 보통주 이름으로');
  assert.equal(ok('LS일렉트릭, 사상 최대 실적…100분기 연속 흑자', kr('010120', 'LS ELECTRIC')), true, '별칭');
  assert.equal(ok('대한전선 | 미국 송전망 투자는 이제 시작', kr('010120', 'LS ELECTRIC')), false, '다른 회사 기사');
  assert.equal(ok('한국투자증권, ELW 224종목 신규 상장', kr('000720', '현대건설')), false, '상장 공지');
  assert.equal(ok('현대중공업 주가 2,000원 상승 후 장마감', kr('329180', 'HD현대중공업')), true);
  assert.equal(ok("Did Tesla's Fall Catch You Out?", us('TSLA', '테슬라', 'Tesla, Inc.')), true, '영문 이름');
  assert.equal(ok('Micron stock forecast: AI demand, China competition', us('TSLA', '테슬라', 'Tesla, Inc.')), false);
  assert.equal(ok('Why PLUG stock jumped today', us('PLUG', '플러그파워', 'Plug Power, Inc.')), true, '티커');
  assert.equal(ok('Best plug-in hybrids of 2026', us('PLUG', '플러그파워', 'Plug Power, Inc.')), false, '소문자 일반 단어는 티커 아님');
  assert.equal(ok('Supermicro spikes after raising guidance', us('SMCI', '슈퍼 마이크로 컴퓨터', 'Super Micro Computer, Inc.')), true);
  assert.equal(ok('Advanced Micro rallies on new AI chip', us('AMD', 'AMD', 'Advanced Micro Devices, Inc.')), true, '별칭 없는 세 단어 이름 → 앞 두 단어');
  assert.equal(ok('삼전닉스 반등에도 갈 길 먼 주가', kr('000660', 'SK하이닉스')), true, '줄임말 별칭');
  assert.equal(ok('Musk Vows to Give Each U.S. Child a SpaceX Share', us('SPCX', '스페이스X', 'Space Exploration Technologies Corp. Class A')), true);
  assert.equal(ok('엔비디아 주가 반등', us('NVDA', '엔비디아', '')), true, '한글 이름(목록 없을 때)');
  assert.ok(src.SPAM_RE.test('규칙이 적용되는 순서가 궁금한 a1 카지노') && src.SPAM_RE.test('먹튀 없는 토토사이트 추천'));
  assert.ok(!src.SPAM_RE.test('개미들, 엔비디아에 베팅') && !src.SPAM_RE.test('삼성전자, 새 메모리 슬롯 규격 공개'), '금융 기사의 베팅·슬롯은 스팸 아님');
});
await test('뉴스 관련도: 종목 이름 바로 뒤에 다른 회사 이름(현대차증권·현대건설기계)이 이어지면 그 회사 기사 · 그룹·제대로 된 언급은 관련', () => {
  const car = { code: '005380', market: 'KR', name: '현대차' }, eng = { code: '000720', market: 'KR', name: '현대건설' };
  assert.equal(src.isRelevantNews('현대차증권, LS일렉트릭 내년 이익 전망 상향...“미국 빅테크 수주·매출 증가”', car), false);
  assert.equal(src.isRelevantNews('현대차증권 "현대차 목표가 상향…하이브리드 판매 호조"', car), true, '같은 제목에 현대차 언급이 따로 있으면 관련');
  assert.equal(src.isRelevantNews('현대차그룹, AI 인프라 확충…2029년 새만금서 GPU 1만장 운영 추진', car), true, '그룹 기사는 관련');
  assert.equal(src.isRelevantNews('현대차, 증권가 목표가 상향 잇따라', car), true, '쉼표 뒤 증권가는 다른 말');
  assert.equal(src.isRelevantNews('현대자동차 美 관세 합의 수혜', car), true, '별칭');
  assert.equal(src.isRelevantNews('삼성바이오, 美 공장이 파업 상쇄...수주 회복 기대-현대차證', car), false, '증권사 이름을 한자로 줄여 써도');
  assert.equal(src.isRelevantNews('현대건설기계 장중 3%대 상승', eng), false);
  assert.equal(src.isRelevantNews('로이터 “삼성물산·현대건설, 차세대 SMR 건설 파트너로 부상”', eng), true);
  assert.equal(src.isRelevantNews('Hyundai Motor shares rise', { code: 'HYMTF', market: 'US', name: 'Hyundai', en: 'Hyundai Motor' }), true, '미국 종목은 그대로');
});
await test('뉴스 관련도(파이프라인): 무관 기사·스팸은 빼고 관련 기사만 저장 · 우선주는 보통주로 검색 · 미국은 검색 목록 영문명으로', async () => {
  const root = workspace([...ITEMS, { code: '066575', market: 'KR', name: 'LG전자우' }]);
  writeData(root, 'stocklist.json', { v: 2, kr: [], us: [['AAPL', '애플', 'Apple Inc.', 'NASDAQ', 1]], meta: {} });
  const pub = new Date(Date.now() - 3600e3).toUTCString();
  const item = (t) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/${encodeURIComponent(t)}</link><pubDate>${pub}</pubDate></item>`;
  const news = (m, u) => {
    const name = queryName(u).split(' ')[0];
    const titles = /stock/.test(new URL(u).searchParams.get('q'))
      ? ['Apple stock jumps on iPhone demand', 'Micron stock forecast: AI demand', 'Best plug-in hybrids of 2026']
      : [`${name} 실적 기대에 급등`, '여러 기능이 함께 나올 때 읽는 토토미 쌀국수 작동 순서', `${name} 주가 카지노 바카라 안내`, '한국투자증권, ELW 224종목 신규 상장'];
    return text(`<?xml version="1.0"?><rss><channel>${titles.map(item).join('')}</channel></rss>`);
  };
  await pipeline(root, { news });
  const d = read(root, 'news.json');
  assert.deepEqual(d['005930'].items.map((x) => x.title), ['삼성전자 실적 기대에 급등']);
  assert.deepEqual(d['066575'].items.map((x) => x.title), ['LG전자 실적 기대에 급등'], '우선주 → 보통주 기사');
  assert.deepEqual(d.AAPL.items.map((x) => x.title), ['Apple stock jumps on iPhone demand'], '영문 이름으로 관련 판단');
  const qs = NET.calls.filter((u) => /news\.google\.com/.test(u)).map((u) => new URL(u).searchParams.get('q'));
  assert.ok(qs.some((q) => q.startsWith('LG전자 주가')) && !qs.some((q) => q.startsWith('LG전자우')), qs.join(' / '));
  assert.equal(d['005930'].summary.total, 1, '호재·악재 집계도 관련 기사만');
});
await test('뉴스 목록(18차): 같은 기사(제목 꼬리만 다름)는 최신 하나만 · 시세 안내 기사는 뒤로 · 날짜만 다른 시세 안내·매체만 다른 다른 제목은 다른 기사', async () => {
  // 실제 제목(2026-10-22 news.json)
  assert.equal(src.sameStory('HD현대중공업, 세계 최대 암모니아 추진선 건조…11월 초 인도', 'HD현대중공업, 세계 최대 암모니아 추진선 건조'), true);
  assert.equal(src.sameStory('HD현대중공업, 세계 최대 암모니아 추진선 건조…11월 초 인도', 'HD현대중공업, 세계 최대 암모니아 추진선 건조…11월 초 인도'), true);
  assert.equal(src.sameStory("LG전자, AI 시스템 에어컨 '멀티 브이 7' 첫 공개", 'LG전자, 듀얼 AI 탑재한 시스템 에어컨 ‘멀티 브이 7’ 공개'), false, '표현이 다르면 다른 기사로(잘못 합치지 않게 보수적으로)');
  assert.equal(src.sameStory('심텍 주가, 10월 22일 장중 128,300원 1.83% 상승', '심텍 주가, 10월 21일 장중 125,100원 0.89% 상승'), false);
  assert.equal(src.sameStory('삼성전자 주가 상승 중', '삼성전자 주가 하락 중'), false);
  assert.equal(src.sameStory('[특징주] 삼성E&A, 자사주 소각', '삼성E&A, 자사주 소각'), true, '머리 꼬리표는 빼고 비교');
  assert.equal(src.sameStory('AB', 'AB'), true);
  assert.equal(src.sameStory('AB', 'CD'), false);
  // 19차: 종목 이름·별칭을 빼고 보면 표현만 다른 같은 소식도 잡힌다(한글 70%) — 실제 제목(2026-10-22)
  const hd = src.newsKeys({ code: '329180', market: 'KR', name: 'HD현대중공업' });
  assert.equal(src.sameStory("HD현대중공업, 세계 최대 암모니아 추진선 건조…'테라 클로브호' 오는 11월 인도", 'HD현대중공업, 세계 최대 암모니아 추진선 건조…11월 초 인도', hd), true);
  assert.equal(src.sameStory('HD현대중공업, 세계 최대 암모니아 추진선 건조…11월 초 인도', 'HD현대중공업, 세계 최대 암모니아 추진선 건조…"탈탄소 선도"', hd), true);
  const lg = src.newsKeys({ code: '066570', market: 'KR', name: 'LG전자' });
  assert.equal(src.sameStory("LG전자, AI 시스템 에어컨 '멀티 브이 7' 첫 공개", 'LG전자, 듀얼 AI 탑재한 시스템 에어컨 ‘멀티 브이 7’ 공개', lg), true, '이름을 빼면 같은 소식');
  const skt = src.newsKeys({ code: '017670', market: 'KR', name: 'SK텔레콤' });
  assert.equal(src.sameStory('[기업 생생소식] SK텔레콤·금감원, 금융의 날 앞두고 보이스피싱 피해 예방 나서 外', 'SK텔레콤, 금감원과 보이스피싱 피해예방 활동 나서', skt), true);
  const sem = src.newsKeys({ code: '009150', market: 'KR', name: '삼성전기' });
  assert.equal(src.sameStory("[특징주] 삼성전기, 엔비디아와 파트너십 구축 소식에도 '하락'", '[특징주] 삼성전기, 엔비디아와 전략적 파트너십에 강세…장중 123만원대', sem), false, '같은 재료라도 다른 날·다른 방향 기사');
  const sbl = src.newsKeys({ code: '207940', market: 'KR', name: '삼성바이오로직스' });
  assert.equal(src.sameStory('삼성바이오로직스, 美 공장 증설', '삼성바이오로직스, 4공장 가동', sbl), false, '긴 종목 이름이 겹치는 것만으로 같은 기사가 되지 않게 이름은 빼고 비교');
  const sec = src.newsKeys({ code: '005930', market: 'KR', name: '삼성전자' });
  assert.equal(src.sameStory('삼성전자, 3분기 실적 발표 앞두고 외국인 순매수에 2% 상승', '삼성전자, 3분기 실적 발표 앞두고 외국인 순매도에 2% 하락', sec), false, '방향이 반대면 글자가 비슷해도 다른 기사');
  assert.equal(src.sameStory('삼성전자 주가 상승 중', '삼성전자 주가 하락 중', sec), false);
  const nv = src.newsKeys({ code: 'NVDA', market: 'US', name: '엔비디아', en: 'NVIDIA Corporation' });
  assert.equal(src.sameStory('Why Nvidia stock is rising today', 'Why Nvidia stock is falling today', nv), false, '영문은 90% — 흔한 낱말이 많아 반대 뜻도 0.84');
  const tsm = src.newsKeys({ code: 'TSM', market: 'US', name: 'TSMC', en: 'Taiwan Semiconductor Manufacturing Company Limited' });
  assert.equal(src.sameStory('Needham raises target for TSMC stock from USD 530 to USD 560', 'Barclays raises target for TSM stock from USD 665.00 to USD 670.00', tsm), false, '다른 증권사 기사');
  const root = workspace();
  const news = (m, u) => {
    const name = queryName(u).split(' ')[0], now = Date.now();
    const item = (t, min) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/${min}</link><pubDate>${new Date(now - min * 60e3).toUTCString()}</pubDate></item>`;
    return text(`<?xml version="1.0"?><rss><channel>${[
      item(`${name} 주가, 10월 15일 장중 70,000원 4.20% 상승`, 10),
      item(`${name}, 세계 최대 암모니아 추진선 건조…11월 초 인도`, 20),
      item(`${name}, 세계 최대 암모니아 추진선 건조`, 30),
      item(`${name}, 세계 최대급 암모니아 추진선 ‘테라 클로브’ 공개`, 35), // 이름을 빼야 같은 소식(이름째로는 0.81)
      item(`${name}, 세계 최대 암모니아 추진선 건조…11월 초 인도`, 40),
      item(`${name}, 대규모 수주 소식에 급등`, 50),
    ].join('')}</channel></rss>`);
  };
  await pipeline(root, { news });
  const d = read(root, 'news.json')['005930'];
  assert.deepEqual(d.items.map((x) => x.title), ['삼성전자, 세계 최대 암모니아 추진선 건조…11월 초 인도', '삼성전자, 대규모 수주 소식에 급등', '삼성전자 주가, 10월 15일 장중 70,000원 4.20% 상승'],
    '같은 소식 4건(표현만 다른 것 포함 — 종목 이름을 빼고 비교) → 최신 1건, 가장 최근이어도 시세 안내는 맨 뒤');
  assert.equal(d.items.at(-1).sentiment.label, '시세');
});
await test('수급 날짜: AI 입력에 오늘 값인지 전 거래일 확정치인지 밝힘(장중엔 전날 값 — 오늘 원인으로 오해 방지)', async () => {
  const bodyOf = () => NET.bodies.find((b, i) => isGemini(NET.calls[i]) && b.includes("'삼성전자'")) || '';
  await pipeline(workspace());                // 10/15 장중, 수급 날짜 20261015 → 오늘
  assert.ok(bodyOf().includes('외국인지분 50.00% (오늘)'), bodyOf().slice(0, 400));
  await pipeline(workspace(), {}, NEXT_DAY);  // 10/16 장중인데 수급은 아직 10/15 값
  assert.ok(bodyOf().includes('(10/15 확정치 — 오늘 장중 수급 아님)'), bodyOf().slice(0, 400));
});
await test('휴장 확인 시간대: 개장 10분 뒤~마감 10분 전 · 시장 날짜 · 주말 제외 · 서머타임', () => {
  const d = (m, s) => bud.closedCheckDay(m, T(s));
  assert.equal(d('KR', '2026-10-15T00:09:00Z'), null, '09:09 KST');
  assert.equal(d('KR', '2026-10-15T00:10:00Z'), '2026-10-15', '09:10 KST');
  assert.equal(d('KR', '2026-10-15T06:19:00Z'), '2026-10-15', '15:19 KST');
  assert.equal(d('KR', '2026-10-15T06:20:00Z'), null, '15:20 KST');
  assert.equal(d('KR', '2026-10-17T03:00:00Z'), null, '토요일');
  assert.equal(d('US', '2026-10-15T13:39:00Z'), null, '09:39 EDT');
  assert.equal(d('US', '2026-10-15T13:40:00Z'), '2026-10-15', '09:40 EDT');
  assert.equal(d('US', '2026-10-15T19:49:00Z'), '2026-10-15', '15:49 EDT');
  assert.equal(d('US', '2026-10-15T19:50:00Z'), null, '15:50 EDT');
  assert.equal(d('US', '2026-12-15T14:39:00Z'), null, '09:39 EST(겨울)');
  assert.equal(d('US', '2026-12-15T14:40:00Z'), '2026-12-15', '09:40 EST(겨울)');
  assert.equal(d('KR', '2026-10-15T15:00:00Z'), null, '미국 장중 = 국내 자정');
});
await test('휴장 기록: 장 시간에 시세가 마감이면 그 시장 날짜를 남김 · 평소엔 없음 · 이어받기 · 이상한 값 버림', async () => {
  const root = workspace();
  await pipeline(root, { krStatus: 'CLOSE' });                                          // 목 12:00 KST, 국내 휴장
  assert.deepEqual(read(root, 'quotes.json').closed, { KR: '2026-10-15' }, '국내만 기록(미국은 확인 시간 아님)');
  await pipeline(root, {}, NOW_KR + 5 * MIN);                                           // 같은 날 장중이 돼도 그날 기록은 유지
  assert.deepEqual(read(root, 'quotes.json').closed, { KR: '2026-10-15' });
  const yahoo = (m) => {                                                                // 미국 휴장 — 정규장 시간이 이미 지난 응답
    const j = yahooChart(decodeURIComponent(m[1])); const s = Math.floor(Date.now() / 1000);
    j.chart.result[0].meta.currentTradingPeriod.regular = { start: s - 7200, end: s - 3600 };
    return json(j);
  };
  await pipeline(root, { yahoo }, T('2026-10-15T15:00:00Z'));                           // 목 11:00 ET
  assert.deepEqual(read(root, 'quotes.json').closed, { KR: '2026-10-15', US: '2026-10-15' });
  writeData(root, 'quotes.json', { quotes: [], closed: { KR: '15일', XX: '2026-10-01', US: '2026-10-01' } });
  await pipeline(root, {}, NOW_KR + 1440 * MIN);
  assert.deepEqual(read(root, 'quotes.json').closed, { US: '2026-10-01' }, '형식이 맞는 시장 기록만 이어받음');
  const plain = workspace();
  await pipeline(plain);
  assert.ok(!('closed' in read(plain, 'quotes.json')), '평소(장중)엔 필드 자체가 없음 — 파일 모양 그대로');
});
await test('화면 지연 경고(app.js): 장중 45분 · 개장 30분 뒤 · 휴장 기록 · 주말 · 장 밖 · 경과 표기', async () => {
  // 브라우저 코드에서 '데이터 지연 경고' 블록만 떼어 빈 환경에서 실행한다(DOM 없이 판정 로직만 검사)
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// 시장별 묶음'));
  assert.ok(block.length > 200 && block.includes('function staleOf'), '블록 추출');
  const { staleOf } = vm.runInNewContext(`${block}; ({ staleOf })`, {});
  const KR_NOON = T('2026-10-15T03:00:00Z'), US_11 = T('2026-10-15T15:00:00Z');
  const q = (status, ageMin, at) => [{ marketStatus: status, asOf: new Date(at - ageMin * MIN).toISOString(), ok: true }];
  const s = (m, list, closed, at) => staleOf(m, list, closed, at);
  assert.equal(s('KR', q('OPEN', 10, KR_NOON), null, KR_NOON), '', '장중 10분 전 시세');
  assert.equal(s('KR', q('OPEN', 45, KR_NOON), null, KR_NOON), '', '45분까지는 정상(15:30~16:00 무체결 26분 + 여유)');
  assert.equal(s('KR', q('OPEN', 46, KR_NOON), null, KR_NOON), '46분째 갱신 없음');
  assert.equal(s('KR', q('OPEN', 180, KR_NOON), null, KR_NOON), '3시간째 갱신 없음');
  assert.equal(s('KR', q('OPEN', 30 * 60, KR_NOON), null, KR_NOON), '30시간째 갱신 없음', '이틀 미만은 시간');
  assert.equal(s('US', q('OPEN', 3 * 1440, KR_NOON), null, KR_NOON), '3일째 갱신 없음', '장중 표시가 굳은 채면 장 밖이어도 경고');
  const yClose = q('CLOSE', 16 * 60, KR_NOON); // 어제 20:00 마감 시세
  assert.equal(s('KR', yClose, null, KR_NOON), '개장 후 갱신 없음');
  assert.equal(s('KR', yClose, { KR: '2026-10-15' }, KR_NOON), '', '봇이 오늘 휴장 확인');
  assert.equal(s('KR', yClose, { KR: '2026-10-14', US: '2026-10-15' }, KR_NOON), '개장 후 갱신 없음', '다른 날·다른 시장 기록은 무관');
  const at = (hhmm) => T(`2026-10-15T${hhmm}:00+09:00`);
  assert.equal(s('KR', q('CLOSE', 600, at('09:29')), null, at('09:29')), '', '개장 30분 전까지는 첫 수집 대기');
  assert.equal(s('KR', q('CLOSE', 600, at('09:30')), null, at('09:30')), '개장 후 갱신 없음');
  assert.equal(s('KR', q('CLOSE', 600, at('15:29')), null, at('15:29')), '개장 후 갱신 없음');
  assert.equal(s('KR', q('CLOSE', 600, at('15:30')), null, at('15:30')), '', '정규장 마감 후');
  assert.equal(s('KR', q('PREOPEN', 46, at('09:45')), null, at('09:45')), '개장 후 갱신 없음', '장 전 상태에서 멈춤');
  assert.equal(s('KR', q('PREOPEN', 5, at('09:45')), null, at('09:45')), '', '상태가 이상해도 방금 받은 시세면 경고 안 함');
  assert.equal(s('KR', q('CLOSE', 600, T('2026-10-17T03:00:00Z')), null, T('2026-10-17T03:00:00Z')), '', '토요일');
  assert.equal(s('KR', q('CLOSE', 600, US_11), null, US_11), '', '국내 자정');
  assert.equal(s('US', q('CLOSE', 19 * 60, US_11), null, US_11), '개장 후 갱신 없음', '미국 장중인데 어제 마감 시세');
  assert.equal(s('US', q('CLOSE', 19 * 60, US_11), { US: '2026-10-15' }, US_11), '', '미국 휴장 확인');
  const et = (hhmm) => T(`2026-10-15T${hhmm}:00-04:00`);
  assert.equal(s('US', q('CLOSE', 600, et('09:59')), null, et('09:59')), '');
  assert.equal(s('US', q('CLOSE', 600, et('10:00')), null, et('10:00')), '개장 후 갱신 없음');
  assert.equal(s('KR', [{ marketStatus: 'OPEN', asOf: 'x', ok: true }], null, KR_NOON), '', '시각을 알 수 없으면 판단 안 함');
  assert.equal(s('KR', [], null, KR_NOON), '');
  const mixed = [...q('OPEN', 50, KR_NOON), ...q('CLOSE', 5, KR_NOON)];
  assert.equal(s('KR', mixed, null, KR_NOON), '', '가장 최근 시세 기준');
});
await test('아침 집중 갱신 계획(burst.mjs, 121차): 평일 08:00~10:00 · 매분 10초 눈금 · 다음 정규 회차(5분 눈금) 직전까지 · 09:00:10 개장 첫 눈금은 5분 눈금이어도(185차 — 전엔 09:10:10까지 이어서) · 주말·휴장(국내 시세가 개장 전·장중 아님·오늘 휴장 기록)·국내 시세 없음이면 끝 · 워크플로가 되풀이 실행', async () => {
  const at = (hms, d = '2026-11-05') => T(`${d}T${hms}+09:00`);
  const q = (status = 'PREOPEN', extra = {}) => ({ quotes: [{ code: '005930', market: 'KR', ok: true, marketStatus: status }, { code: 'AAPL', market: 'US', ok: true, marketStatus: 'CLOSE' }], ...extra });
  const plan = burst.burstPlan;
  assert.deepEqual(plan(at('07:59:59'), q()), { at: at('08:00:10') }, '08:00 전 5분 안이면 프리장 첫 눈금까지 기다림(193차 — 전엔 창 밖)');
  assert.deepEqual(plan(at('07:54:59'), q()), { stop: '창 밖' }, '08:00 전 5분 넘게 남으면 창 밖');
  assert.deepEqual(plan(at('08:01:30'), q()), { at: at('08:02:10') }, '08:00 회차 — 본 작업 뒤 다음 눈금(넥스트레이드 프리마켓)');
  assert.deepEqual(plan(at('08:04:05'), q()), { at: at('08:04:10') }, '회차 끝 전 눈금');
  assert.deepEqual(plan(at('08:04:20'), q()), { stop: '다음 회차' }, '08:05:10은 다음 정규 회차와 겹침');
  assert.deepEqual(plan(at('08:55:30'), q()), { at: at('08:56:10') }, '08:55 회차');
  assert.deepEqual(plan(at('08:59:30'), q()), { at: at('09:00:10') }, '09:00:10 첫 눈금은 5분 눈금이어도 받음(개장 순간)');
  assert.deepEqual(plan(at('09:00:10'), q('OPEN')), { at: at('09:00:10') }, '눈금 그 시각이면 바로');
  assert.deepEqual(plan(at('09:00:25'), q('OPEN')), { at: at('09:01:10') }, '다음 눈금');
  assert.deepEqual(plan(at('09:04:20'), q('OPEN')), { stop: '다음 회차' }, '개장 첫 눈금 뒤엔 5분 눈금에서 끝(185차 — 시작 시각을 몰라도)');
  assert.deepEqual(plan(at('09:10:05'), q('OPEN')), { stop: '다음 회차' }, '09:10:10도 다음 회차(185차)');
  assert.deepEqual(plan(at('09:10:20'), q('OPEN')), { at: at('09:11:10') }, '그 뒤는 회차마다');
  assert.deepEqual(plan(at('09:14:20'), q('OPEN')), { stop: '다음 회차' });
  assert.deepEqual(plan(at('09:58:30'), q('OPEN')), { at: at('09:59:10') });
  assert.deepEqual(plan(at('09:59:20'), q('OPEN')), { stop: '창 끝' }, '10:00 넘는 눈금');
  assert.deepEqual(plan(at('10:00:30'), q('OPEN')), { stop: '창 밖' });
  assert.deepEqual(plan(at('08:56:00', '2026-11-07'), q()), { stop: '주말' }, '토요일');
  assert.deepEqual(plan(at('08:56:00'), q('CLOSE')), { stop: '휴장' }, '휴장일 — 국내 시세가 마감');
  assert.deepEqual(plan(at('09:03:00'), q('OPEN', { closed: { KR: '2026-11-05' } })), { stop: '휴장' }, '오늘 휴장 기록');
  assert.deepEqual(plan(at('09:03:00'), q('OPEN', { closed: { KR: '2026-11-04', US: '2026-11-05' } })), { at: at('09:03:10') }, '다른 날·다른 시장 기록은 무관 — 다음 눈금은 10초 뒤');
  assert.deepEqual(plan(at('09:03:00'), { quotes: [{ code: 'AAPL', market: 'US', ok: true, marketStatus: 'OPEN' }] }), { stop: '국내 시세 없음' });
  assert.deepEqual(plan(at('09:03:00'), null), { stop: '국내 시세 없음' }, '파일 없음');
  // 워크플로 — 마지막 단계가 0으로 끝나는 동안 되풀이(커밋·푸시), 회차 시간 제한·되풀이 횟수는 집중 갱신보다 넉넉히(185차 전 08:55 회차는 09:14:10까지)
  const yml = fs.readFileSync(new URL('../.github/workflows/update.yml', import.meta.url), 'utf8');
  assert.match(yml, /node scripts\/burst\.mjs \|\| break/, '되풀이 실행');
  assert.ok(+(yml.match(/^ {4}timeout-minutes: (\d+)/m) || [])[1] >= 28, '회차 시간 제한 — 넉넉히(08:55 회차는 개장 첫 눈금까지 · 185차 전엔 09:14:10까지)');
  assert.ok(+(yml.match(/for n in \$\(seq 1 (\d+)\)/) || [])[1] >= 20, '되풀이 횟수 — 넉넉히(시작 시각을 모르면 08:56:10~09:04:10 9번 · 185차 전엔 19번)');
});
await test('개장 직후 집중 갱신(burst.mjs): 국내 시세·코스피·코스닥만 새 값 · 해외·휴장 기록·상장 시장·AI 끔·내 별칭은 그대로 · 받기 실패한 종목·지수는 직전 값(야후 지연 값으로 대신 안 함) · 지수 브리핑·분위기도 같은 값 · 파일 지문 다시 계산', async () => {
  const root = workspace();
  const pre = (code, name, extra = {}) => ({ code, market: 'KR', name, currency: 'KRW', price: 70000, prevClose: 70000, change: 0, changePct: 0, open: null, high: null, low: null,
    volume: null, marketStatus: 'PREOPEN', asOf: '2026-11-05T08:55:23+09:00', ok: true, exch: 'KOSPI', ...extra });
  const aapl = { code: 'AAPL', market: 'US', name: '애플', currency: 'USD', price: 200, changePct: 1.2, marketStatus: 'CLOSE', asOf: '2026-11-04T16:00:00-05:00', ok: true, exch: 'NASDAQ',
    ext: { session: 'post', price: 201, change: 1, changePct: 0.5, at: 1 } };
  const q0 = { quotes: [pre('005930', '삼성전자', { ai: false }), pre('000660', 'SK하이닉스'), aapl], closed: { US: '2026-11-04' } };
  writeData(root, 'quotes.json', q0);
  const idx = (name, symbol, currency, price, changePct, marketStatus) => ({ name, symbol, currency, price, change: 0, changePct, marketStatus });
  const m0 = { indices: [idx('코스피', '^KS11', 'KRW', 2650, 0, 'PREOPEN'), idx('코스닥', '^KQ11', 'KRW', 700, 0, 'PREOPEN'), idx('S&P 500', '^GSPC', 'USD', 7000, 1, 'CLOSE'), idx('VIX', '^VIX', 'USD', 17, 12, 'CLOSE')],
    vix: idx('VIX', '^VIX', 'USD', 17, 12, 'CLOSE'), mood: { score: 50, label: '중립', tone: 'neutral', summary: '어제' }, forex: [{ name: '원/달러', symbol: 'KRW=X', price: 1340 }],
    briefs: [{ key: 'KOSPI', name: '코스피', changePct: 0, price: 2650, flow: { f: 1 }, reason: { dir: 'flat' } }, { key: 'KOSDAQ', name: '코스닥', changePct: 0, price: 700, flow: null, reason: null }] };
  writeData(root, 'market.json', m0);
  writeData(root, 'news.json', { keep: 1 });
  // SK하이닉스·코스닥 실시간은 실패 — 야후로 대신하면 안 된다(야후 주소도 열어 두고 부르지 않는지 본다)
  NET.routes = [{ re: /domestic\/stock\/000660/, fn: () => text('upstream error', 500) }, { re: /domestic\/index\/KOSDAQ/, fn: () => text('upstream error', 500) },
    ...routes({ krPct: { '005930': -2.5 }, idxPct: -1.8, krAt: T('2026-11-05T09:00:11+09:00') })];
  NET.calls = []; NET.bodies = []; NET.blocked = [];
  let now = T('2026-11-05T08:59:50+09:00');
  const slept = [];
  const r = await burst.burstOnce({ root, clock: () => now, sleep: async (ms) => { slept.push(ms); now += ms; } });
  assert.equal(r, 'written');
  assert.deepEqual(slept, [20000], '첫 눈금(09:00:10)까지 기다림');
  assert.equal(callsTo(/yahoo/), 0, '야후 지연 값으로 대신하지 않음');
  const q1 = read(root, 'quotes.json');
  const s = q1.quotes.find((x) => x.code === '005930');
  assert.equal(s.changePct, -2.5); assert.equal(s.marketStatus, 'OPEN'); assert.equal(s.name, '삼성전자', '내 별칭');
  assert.equal(s.exch, 'KOSPI', '상장 시장'); assert.equal(s.ai, false, 'AI 끔 표시');
  assert.deepEqual(q1.quotes.find((x) => x.code === '000660'), q0.quotes[1], '받기 실패한 종목은 직전 값');
  assert.deepEqual(q1.quotes.find((x) => x.code === 'AAPL'), aapl, '해외 종목 그대로');
  assert.deepEqual(q1.quotes.map((x) => x.code), ['005930', '000660', 'AAPL'], '순서 그대로');
  assert.deepEqual(q1.closed, { US: '2026-11-04' }, '휴장 기록 그대로');
  const m1 = read(root, 'market.json');
  const kospi = m1.indices.find((i) => i.symbol === '^KS11');
  assert.equal(kospi.changePct, -1.8); assert.equal(kospi.marketStatus, 'OPEN'); assert.equal(kospi.price, 2600);
  assert.deepEqual(m1.indices.find((i) => i.symbol === '^KQ11'), m0.indices[1], '코스닥 실패 — 직전 값');
  assert.deepEqual(m1.indices.slice(2), m0.indices.slice(2), '미국 지수·VIX 그대로');
  assert.deepEqual(m1.briefs[0], { ...m0.briefs[0], changePct: -1.8, price: 2600 }, '브리핑은 등락·지수만');
  assert.deepEqual(m1.briefs[1], m0.briefs[1]);
  assert.deepEqual(m1.mood, src.computeMood(m1.indices.filter((i) => i.symbol !== '^VIX'), 17, 12), '분위기 다시 계산');
  assert.ok(m1.mood.summary.includes(' · VIX 급등(17.0) → '), 'VIX 등락도 넘김(108차)');
  assert.notDeepEqual(m1.mood, m0.mood);
  assert.deepEqual(m1.forex, m0.forex); assert.deepEqual(m1.vix, m0.vix);
  const man = read(root, 'manifest.json').files;
  for (const f of ['quotes.json', 'market.json', 'news.json']) assert.equal(man[f], sha10(fs.readFileSync(file(root, f))), `${f} 지문`);
  // 아직 첫 체결 전(수능일·새해 첫날처럼 늦게 여는 날, 9시 몇 초 안)이면 쓰지 않고 다음 눈금에 다시 — 종료 코드도 '계속'
  const before0 = raw(root, 'quotes.json');
  NET.routes = routes({ krStatus: 'PREOPEN', krPct: { '005930': 0, '000660': 0 } });
  now = T('2026-11-05T09:01:10+09:00');
  assert.equal(await burst.burstOnce({ root, clock: () => now, sleep: async () => {} }), '개장 전');
  assert.equal(raw(root, 'quotes.json'), before0, '쓰지 않음');
  // 121차 — 9시 전 넥스트레이드 프리마켓 값이 바뀐 종목이 있으면 시세만 씀(지수·브리핑은 정규 회차가) · 그대로면 안 씀 · 밤사이 남은 애프터마켓 값은 바뀌어도 아님
  const pm = (price, ratio, tAt, type = 'PRE_MARKET') => ({ overMarketPriceInfo: { tradingSessionType: type, overMarketStatus: 'OPEN', overPrice: price, fluctuationsRatio: ratio, accumulatedTradingVolumeRaw: '1200', localTradedAt: tAt } });
  const mBefore = raw(root, 'market.json');
  NET.routes = routes({ krStatus: 'PREOPEN', krPct: { '005930': 0, '000660': 0 }, krExtra: { '005930': pm('71,500', '2.14', '2026-11-05T08:20:00+09:00') } });
  now = T('2026-11-05T08:21:05+09:00');
  assert.equal(await burst.burstOnce({ root, clock: () => now, sleep: async () => {} }), 'written', '프리마켓 값이 바뀜');
  assert.equal(read(root, 'quotes.json').quotes.find((x) => x.code === '005930').over.fluctuationsRatio, '2.14');
  assert.equal(raw(root, 'market.json'), mBefore, '지수는 그대로(정규 회차가 — 35차 예상 지수)');
  assert.equal(read(root, 'manifest.json').files['quotes.json'], sha10(fs.readFileSync(file(root, 'quotes.json'))), '지문도 고침');
  const qPre = raw(root, 'quotes.json');
  now = T('2026-11-05T08:22:05+09:00');
  assert.equal(await burst.burstOnce({ root, clock: () => now, sleep: async () => {} }), '개장 전', '그대로면 안 씀');
  assert.equal(raw(root, 'quotes.json'), qPre);
  NET.routes = routes({ krStatus: 'PREOPEN', krPct: { '005930': 0, '000660': 0 }, krExtra: { '005930': pm('69,000', '-1.40', '2026-11-04T19:59:00+09:00', 'AFTER_MARKET') } });
  now = T('2026-11-05T08:23:05+09:00');
  assert.equal(await burst.burstOnce({ root, clock: () => now, sleep: async () => {} }), '개장 전', '밤사이 남은 애프터마켓 값은 바뀌어도 아님');
  assert.equal(raw(root, 'quotes.json'), qPre);
  assert.deepEqual(['written', '개장 전', '창 끝', '휴장', '시세 받기 실패'].map(burst.exitCodeOf), [0, 0, 3, 3, 3], '새 값·첫 체결 전은 계속, 그 밖은 끝');
  // 국내 시세가 모두 실패하면 아무것도 쓰지 않고 끝
  const before = raw(root, 'quotes.json');
  NET.routes = [{ re: /domestic\/(?:stock|index)\//, fn: () => text('upstream error', 500) }, ...routes()];
  now = T('2026-11-05T09:01:10+09:00');
  assert.equal(await burst.burstOnce({ root, clock: () => now, sleep: async () => {} }), '시세 받기 실패');
  assert.equal(raw(root, 'quotes.json'), before);
});
await test('매매 정지·첫 체결 전 시세(sources.mjs·burst.mjs): 정지면 halt — 시장 전체(서킷브레이커) market · 그 종목만 stock · 정지 시각 · 평소엔 칸 없음 · 오늘 거래량 없으면 null · 집중 갱신 합치기는 새 값 그대로(정지가 풀리면 빠짐)', async () => {
  const HALT = { code: '2', text: '정지.Halted', name: 'HALTED' };
  NET.routes = routes({ krPct: { '005930': -9.98, '000660': -11.71, '035720': 0 }, krExtra: {
    '005930': { tradeStopType: HALT, tradableStatusCode: 'marketOperationHalt', tradableStatusUpdatedAt: '2026-11-06T09:04:12.035+09:00' },
    '000660': { tradeStopType: HALT, tradableStatusCode: 'tradingHalt' },
    '096770': { tradeStopType: HALT, tradableStatusCode: 'marketOperationHalt', tradableStatusUpdatedAt: '2026-11-06T09:04:05+09:00' },
    '035720': { accumulatedTradingVolume: undefined, tradeStopType: { code: '1', text: '운영.Trading', name: 'TRADING' }, tradableStatusCode: 'ok' },
  } });
  const [a, b, c, d] = await src.getKrQuotesLive([{ code: '005930' }, { code: '000660' }, { code: '035720' }, { code: '051910' }]);
  assert.equal(a.halt, 'market', '시장 전체 정지'); assert.equal(a.haltAt, '2026-11-06T09:04:12.035+09:00');
  assert.equal(a.changePct, -9.98, '값은 멈추기 직전 가격 그대로');
  assert.equal(b.halt, 'stock', '그 종목만 정지'); assert.equal(b.haltAt, null);
  assert.ok(!('halt' in c) && !('haltAt' in c), '운영 중이면 칸 없음'); assert.equal(c.volume, null, '오늘 거래량 없음');
  assert.ok(!('halt' in d)); assert.equal(d.volume, 1234567);
  const g = await src.getQuote({ code: '096770' }); // 앞 시험의 시세 캐시(8초)에 걸리지 않는 종목
  assert.equal(g.halt, 'market', '정규 회차 시세도 같음'); assert.equal(g.haltAt, '2026-11-06T09:04:05+09:00');
  // 집중 갱신 합치기 — 새 값 그대로(상장 시장·AI 끔은 이어 붙임), 정지가 풀린 새 값엔 halt가 없다
  const { halt, haltAt, ...a2 } = a;
  const prev = { quotes: [{ code: '005930', market: 'KR', ok: true, halt: 'market', haltAt, exch: 'KOSPI', ai: false }, { code: '000660', market: 'KR', ok: true, exch: 'KOSPI' }] };
  const { file } = burst.mergeKrQuotes(prev, [a2, b]);
  assert.ok(!('halt' in file.quotes[0]) && !('haltAt' in file.quotes[0]), '풀리면 빠짐');
  assert.equal(file.quotes[0].exch, 'KOSPI'); assert.equal(file.quotes[0].ai, false);
  assert.equal(file.quotes[1].halt, 'stock');
});
await test('시장 조치(sources.mjs): 사이드카 속보 제목 — 방향·시장(사이드카 바로 앞 · 둘을 함께 쓰면 둘 다 · 해제·방향·시장 없으면 아님) · 같은 시장·방향 기사가 3분 안에 3건 이상 몰린 첫 묶음의 두 번째 기사 시각(그날 09:00~15:40 기사만) · 기록 합치기(그날 것만·가장 이른 시각·시각순·판이 바뀌면 사이드카만 다시)', async () => {
  const s = (t) => JSON.parse(JSON.stringify(src.sidecarOf(t))).map((e) => `${e.mk}:${e.dir}`);
  // 실제 제목(2026-10~11월 구글 뉴스)
  assert.deepEqual(s('[속보] 코스피 4%대 급락…매도 사이드카 발동 - 연합뉴스'), ['KOSPI:sell']);
  assert.deepEqual(s("[속보] 코스피 이어 코스닥도 '매도 사이드카' - 메트로신문"), ['KOSDAQ:sell'], '사이드카 바로 앞 시장');
  assert.deepEqual(s('[속보]코스피·코스닥 동반 매도 사이드카 발동 - 동행미디어 시대'), ['KOSPI:sell', 'KOSDAQ:sell'], '둘 다');
  assert.deepEqual(s('삼성전자 7%·SK하이닉스 9% 급락…코스피·코스닥 잇따라 매도 사이드카 - JTBC'), ['KOSPI:sell', 'KOSDAQ:sell']);
  assert.deepEqual(s('‘널뛰기’ 코스닥 5% 급등…어제는 매도, 오늘은 매수 사이드카 - 한겨레'), ['KOSDAQ:buy'], '사이드카 바로 앞 방향');
  assert.deepEqual(s("코스피, 4% 이상 급등에 두달 만의 '매수' 사이드카…외국인 순매수세 - 연합뉴스"), ['KOSPI:buy'], '따옴표 안 방향');
  assert.deepEqual(s('[속보] 코스피, 서킷 해제 후 매도 사이드카 발동 - 뉴스1'), ['KOSPI:sell'], '서킷 해제는 상관없음');
  assert.deepEqual(s('코스피 5000선 붕괴·서킷브레이커…코스닥도 매도 사이드카[개장시황] - 뉴스1'), ['KOSDAQ:sell']);
  assert.deepEqual(s('SK하이닉스·삼성전자 2.7조 투매에 사이드카 발동! 폭락장 속 연기금·외국인이 동시에 매수'), [], '방향 없음');
  assert.deepEqual(s('코스피 매도 사이드카 해제…낙폭 축소'), [], '해제');
  assert.deepEqual(s('반도체주 매도 사이드카?'), [], '시장 이름 없음');
  // 시각 — 같은 시장·방향 기사가 3분 안에 3건 이상 몰린 첫 묶음의 두 번째 기사 시각(잘못 찍힌 기사 한두 건에 끌려가지 않게), 그날 09:00~15:40 기사만
  const at = (hm, d = '2026-11-06') => T(`${d}T${hm}:00+09:00`);
  const iso = (ms) => new Date(ms).toISOString();
  const items = [
    { title: '[속보] 코스피 이어 코스닥도 매도 사이드카 - 메트로신문', pubMs: at('09:01') }, // 혼자 일찍
    { title: '[속보] 코스닥, 매도 사이드카 발동 - 서울파이낸스', pubMs: at('09:07') },
    { title: '[속보] 코스닥 6%대 급락에 매도 사이드카 발동 - 이투데이', pubMs: at('09:08') },
    { title: '[스팟] 코스닥 매도 사이드카 발동 - 머니투데이', pubMs: at('09:09') },
    { title: "[속보] 코스피, 서킷 해제 후 '매도 사이드카' 발동 - 메트로신문", pubMs: at('09:13') }, // 잘못 찍힌 두 건이 1분 간격(실측 11/06)
    { title: "[속보]코스피, 개장하자마자 '서킷브레이커'에 '매도 사이드카'… 5,000선 붕괴 - KBC광주방송", pubMs: at('09:14') },
    { title: "코스피, 서킷브레이커 끝나자 '매도 사이드카' - 메트로신문", pubMs: at('09:34') }, // 한 곳만 일찍(실측)
    { title: '[속보] 코스피, 서킷 해제 후 매도 사이드카 발동 - 뉴스1', pubMs: at('09:36') },
    { title: '[속보] 코스피, 서킷브레이커 이어 매도 사이드카 발동 - 한국경제', pubMs: at('09:37') },
    { title: '[속보] 코스피 매도 사이드카 발동 - 장전일보', pubMs: at('08:40') }, // 장 전(잘못 찍힘)
    { title: '[속보] 코스피 매도 사이드카 발동 - 장전신문', pubMs: at('08:41') },
    { title: '[속보] 코스피 매도 사이드카 발동 - 장전방송', pubMs: at('08:42') },
    { title: '[속보] 코스피 4%대 급락…매도 사이드카 발동 - 연합뉴스', pubMs: at('10:17', '2026-11-05') }, // 어제
    { title: '[속보] 코스피 4%대 급락…매도 사이드카 발동 - YTN', pubMs: at('10:18', '2026-11-05') },
    { title: '[속보] 코스피 4%대 급락…매도 사이드카 발동 - 한국경제', pubMs: at('10:18', '2026-11-05') },
    { title: '코스피 매수 사이드카 기대감 - 한 곳', pubMs: at('11:00') }, // 한 건뿐
    { title: '날짜 없음 코스닥 매수 사이드카', pubMs: null },
  ];
  const ev = JSON.parse(JSON.stringify(src.sidecarEvents(items, at('09:40')))).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  assert.deepEqual(ev.map((e) => `${e.kind}:${e.mk}:${e.dir}@${e.at}`), [`sidecar:KOSDAQ:sell@${iso(at('09:08'))}`, `sidecar:KOSPI:sell@${iso(at('09:36'))}`], '3건 묶음의 두 번째 기사 시각 — 잘못 찍힌 두 건(09:13·09:14)·일찍 찍은 한 곳(09:34)에 끌려가지 않음');
  assert.equal(src.sidecarEvents([], at('09:40')).length, 0);
  // 기록 합치기 — 그날 것만 · 같은 조치는 가장 이른 시각 · 시각순
  const cb = { kind: 'cb', mk: 'KOSPI', at: '2026-11-06T09:04:03+09:00' };
  let m = src.mergeMeasures(null, [cb], at('09:10'));
  assert.equal(m.day, '2026-11-06'); assert.equal(m.v, src.MEASURES_V); assert.deepEqual(m.items, [cb]);
  m = src.mergeMeasures(m, [{ ...cb, at: '2026-11-06T09:04:12+09:00' }, ...[...ev].reverse()], at('09:40'));
  assert.deepEqual(m.items.map((x) => `${x.kind}:${x.mk}:${x.dir || ''}`), ['cb:KOSPI:', 'sidecar:KOSDAQ:sell', 'sidecar:KOSPI:sell'], '시각순');
  assert.equal(m.items[0].at, cb.at, '같은 조치는 가장 이른 시각');
  assert.deepEqual(src.mergeMeasures(m, [], at('15:00')), m, '그날 내내 유지');
  assert.equal(src.mergeMeasures(m, [], at('09:10', '2026-11-09')), null, '날이 바뀌면 새로');
  assert.equal(src.mergeMeasures(null, [{ kind: 'sidecar', mk: 'KOSPI', at: cb.at }], at('09:10')), null, '방향 없는 사이드카는 버림');
  const old = { day: '2026-11-06', items: [cb, { kind: 'sidecar', mk: 'KOSPI', dir: 'sell', at: '2026-11-06T09:13:00+09:00' }] }; // 판 없음(예전 규칙)
  assert.deepEqual(src.mergeMeasures(old, [], at('11:20')).items, [cb], '판이 다르면 사이드카 기록은 버리고 다시(서킷브레이커는 유지)');
  assert.deepEqual(src.mergeMeasures({ ...old, v: src.MEASURES_V }, [], at('11:20')).items.length, 2, '같은 판이면 유지');
  assert.equal(src.mergeMeasures(null, [{ ...cb, mk: 'NASDAQ' }], at('09:10')), null, '모르는 시장은 버림');
  assert.equal(src.mergeMeasures(null, [{ ...cb, at: '2026-11-05T10:00:00+09:00' }], at('09:10')), null, '다른 날 시각은 버림');
  // 구글 뉴스 받기 — 제목·발행 시각, 발행 시각 없는 기사는 뺌
  NET.routes = [{ re: /news\.google\.com\/rss\/search\?q=%EC%82%AC%EC%9D%B4%EB%93%9C%EC%B9%B4/, fn: () => text('<?xml version="1.0"?><rss><channel><item><title><![CDATA[[속보] 코스닥, 매도 사이드카 발동 - 서울파이낸스]]></title><pubDate>Fri, 06 Nov 2026 00:07:00 GMT</pubDate></item><item><title>날짜 없는 기사</title></item></channel></rss>') }];
  assert.deepEqual(await src.getSidecarNews(), [{ title: '[속보] 코스닥, 매도 사이드카 발동 - 서울파이낸스', pubMs: Date.parse('2026-11-06T00:07:00Z') }]);
});
await test('시장 조치 기록(fetch.mjs → quotes.json measures): 시장 전체 정지 종목 → 서킷브레이커(상장 시장·가장 이른 정지 시각) · 사이드카 뉴스는 국내 장 시간에만 받고 그 시장 지수가 같은 방향으로 2% 넘게 움직였을 때만 · 정지가 풀려도 그날 내내 유지 · 다음 날 새로', async () => {
  const root = workspace();
  writeData(root, 'stocklist.json', { v: 2, kr: [['005930', '삼성전자', 'KOSPI', 1], ['000660', 'SK하이닉스', 'KOSPI', 2]], us: [['AAPL', '애플', 'Apple Inc.', 'NASDAQ', 1]], meta: {} });
  const HALT = { tradeStopType: { code: '2', text: '정지.Halted', name: 'HALTED' }, tradableStatusCode: 'marketOperationHalt' };
  const at = (hm, d = '2026-11-06') => T(`${d}T${hm}:00+09:00`);
  const hm = (s) => new Date(Date.parse(s) + 9 * 3600e3).toISOString().slice(11, 16);
  const news = (list) => (mm, u) => (/사이드카/.test(queryName(u))
    ? text(`<?xml version="1.0"?><rss><channel>${list.map(([t, h, d]) => `<item><title>${t}</title><pubDate>${new Date(at(h, d)).toUTCString()}</pubDate></item>`).join('')}</channel></rss>`)
    : text(rss('', queryName(u))));
  const SC = /news\.google\.com\/rss\/search\?q=사이드카/; // callsTo는 풀어 쓴 주소로 센다
  // 09:10 — 코스피 종목 정지(서킷브레이커 09:04) · 코스닥 매도 사이드카 기사 2건 · 지수와 반대인 코스피 매수 사이드카 기사 2건
  await pipeline(root, { idxPct: -8.5, krExtra: { '005930': { ...HALT, tradableStatusUpdatedAt: '2026-11-06T09:04:12+09:00' }, '000660': { ...HALT, tradableStatusUpdatedAt: '2026-11-06T09:04:03+09:00' } },
    news: news([['[속보] 코스닥, 매도 사이드카 발동 - 서울파이낸스', '09:07'], ['[속보] 코스닥 6%대 급락에 매도 사이드카 발동 - 이투데이', '09:08'], ['[스팟] 코스닥 매도 사이드카 발동 - 머니투데이', '09:09'],
      ['코스피 매수 사이드카 발동 - 가짜일보', '09:08'], ['[속보] 코스피 매수 사이드카 - 가짜신문', '09:09'], ['코스피 매수 사이드카 - 가짜방송', '09:09']]) }, at('09:10'));
  assert.equal(callsTo(SC), 1, '장 시간엔 사이드카 뉴스를 받음');
  let m = read(root, 'quotes.json').measures;
  assert.equal(m.day, '2026-11-06');
  assert.deepEqual(m.items.map((x) => `${x.kind}:${x.mk}:${x.dir || ''}@${hm(x.at)}`), ['cb:KOSPI:@09:04', 'sidecar:KOSDAQ:sell@09:08'], '지수와 반대 방향 사이드카(매수)는 버림 · 사이드카는 두 번째 기사 시각');
  assert.equal(m.items[0].at, new Date(at('09:04') + 3000).toISOString(), '서킷브레이커는 가장 이른 정지 시각');
  // 09:40 — 정지 풀림 · 코스피 매도 사이드카 기사 2건 · 코스닥 사이드카 기사는 더 늦은 시각
  await pipeline(root, { idxPct: -5.9, news: news([['[속보] 코스피, 서킷 해제 후 매도 사이드카 발동 - 뉴스1', '09:36'], ['[속보] 코스피, 서킷브레이커 이어 매도 사이드카 발동 - 한국경제', '09:37'], ['[속보]코스피, 서킷 이어 매도 사이드카 발동 - 뉴시스', '09:37'],
    ['코스닥 매도 사이드카 발동 이후 낙폭 확대 - 가', '09:20'], ['코스닥 매도 사이드카 발동… - 나', '09:21'], ['코스닥 매도 사이드카 여파 - 다', '09:22']]) }, at('09:40'));
  m = read(root, 'quotes.json').measures;
  assert.deepEqual(m.items.map((x) => `${x.kind}:${x.mk}:${x.dir || ''}@${hm(x.at)}`), ['cb:KOSPI:@09:04', 'sidecar:KOSDAQ:sell@09:08', 'sidecar:KOSPI:sell@09:37'], '정지가 풀려도 서킷브레이커 유지 · 같은 조치는 가장 이른 시각');
  // 16:30 — 장 시간 밖엔 사이드카 뉴스를 받지 않고 그날 기록 유지
  await pipeline(root, { idxPct: -5.9, news: news([['[속보] 코스피 매수 사이드카 발동 - 가', '15:10'], ['[속보] 코스피 매수 사이드카 발동 - 나', '15:11']]) }, at('16:30'));
  assert.equal(callsTo(SC), 0, '장 시간 밖엔 받지 않음');
  assert.equal(read(root, 'quotes.json').measures.items.length, 3, '그날 기록 유지');
  // 다음 날 — 지수가 2% 안쪽이면 같은 방향 기사라도 믿지 않음, 조치가 없으면 칸 없음
  await pipeline(root, { idxPct: -1.0, news: news([['[속보] 코스피 매도 사이드카 발동 - 가', '09:20', '2026-11-09'], ['[속보] 코스피 매도 사이드카 발동 - 나', '09:21', '2026-11-09'], ['[속보] 코스피 매도 사이드카 발동 - 다', '09:21', '2026-11-09']]) }, at('09:30', '2026-11-09'));
  assert.equal(read(root, 'quotes.json').measures, undefined, '다음 날 새로 · 지수 2% 안쪽이면 사이드카 기사를 믿지 않음');
});
await test('화면 오늘 시장 조치(app.js): 그날 기록만 · 서킷브레이커 주황·매도 사이드카 파랑·매수 사이드카 빨강 · 시각순 · 지금 그 시장 전체가 멈춰 있으면 그 서킷브레이커는 안내 줄이 대신', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const f = vm.runInNewContext(`${a}${b}; ({ measuresOf })`, { lastTimeOf: () => '' });
  const m = { day: '2026-11-06', items: [{ kind: 'sidecar', mk: 'KOSPI', dir: 'buy', at: '2026-11-06T05:10:00.000Z' }, { kind: 'cb', mk: 'KOSPI', at: '2026-11-06T00:04:03.000Z' }, { kind: 'sidecar', mk: 'KOSDAQ', dir: 'sell', at: '2026-11-06T00:07:00.000Z' }] };
  const now = T('2026-11-06T15:00:00+09:00');
  const r = JSON.parse(JSON.stringify(f.measuresOf(m, [], now)));
  assert.deepEqual(r.map((x) => `${x.cls}|${x.text}`), ['cb|코스피 서킷브레이커 09:04', 'sell|코스닥 매도 사이드카 09:07', 'buy|코스피 매수 사이드카 14:10'], '시각순·색 구분');
  assert.match(r[0].tip, /8%.*20분.*거래소 정지 시각/);
  assert.match(r[1].tip, /코스닥150 선물.*6%.*떨어져.*프로그램 매도.*5분.*종목 거래는 계속.*뉴스 속보/);
  assert.match(r[2].tip, /코스피200 선물.*5%.*올라.*프로그램 매수/);
  const halted = [{ ok: true, market: 'KR', exch: 'KOSPI', marketStatus: 'OPEN', halt: 'market' }];
  assert.deepEqual(JSON.parse(JSON.stringify(f.measuresOf(m, halted, now))).map((x) => x.cls), ['sell', 'buy'], '정지 중인 시장의 서킷브레이커는 안내 줄이 대신');
  assert.equal(f.measuresOf(m, [], T('2026-11-09T09:30:00+09:00')).length, 0, '다른 날 기록은 안 보임');
  assert.equal(f.measuresOf(null, [], now).length, 0);
  assert.equal(f.measuresOf({ day: '2026-11-06', items: [{ kind: 'sidecar', mk: 'KOSPI', at: '2026-11-06T00:07:00Z' }, { kind: 'cb', mk: 'NASDAQ', at: '2026-11-06T00:07:00Z' }, { kind: 'cb', mk: 'KOSDAQ', at: 'x' }] }, [], now).length, 0, '방향 없는 사이드카·모르는 시장·시각 없음은 뺌');
});
await test('화면 첫 체결 전·매매 정지·예상 지수(app.js): 장중인데 오늘 거래량 없는 국내 종목은 체결 전(평균·시장 대비에서 빼고 칸 맨 뒤) · 시장 전체 정지면 안내 한 줄 · 개장 전 예상 지수는 표시하고 비교 안 함 · 안내는 하나만', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const f = vm.runInNewContext(`${a}${b}; ({ pendingOf, haltOf, tileRank, avgPct, expIdx, benchOf, vsMarket, hmKst, haltNote, pendingNote, boardNote })`, { lastTimeOf: () => '' });
  const kr = (x) => ({ ok: true, market: 'KR', exch: 'KOSPI', marketStatus: 'OPEN', volume: 1000, changePct: -6, ...x });
  const pend = kr({ volume: null, changePct: 0 });
  assert.equal(f.pendingOf(pend), true);
  assert.equal(f.pendingOf(kr({ volume: 0, changePct: 0 })), true, '거래량 0도');
  assert.equal(f.pendingOf(kr({})), false, '체결 있음');
  assert.equal(f.pendingOf(kr({ volume: null, marketStatus: 'PREOPEN' })), false, '개장 전은 따로(이름표·안내)');
  assert.equal(f.pendingOf(kr({ volume: null, halt: 'stock' })), false, '정지 종목은 정지로');
  assert.equal(f.pendingOf({ ...pend, market: 'US' }), false, '해외는 해당 없음');
  assert.equal(f.pendingOf({ ...pend, ok: false }), false);
  assert.equal(f.haltOf(kr({ halt: 'market' })), 'market');
  assert.equal(f.haltOf(kr({ halt: 'market', marketStatus: 'CLOSE' })), '', '장이 끝나면 정지 표시 안 함');
  assert.equal(f.haltOf(kr({})), '');
  assert.equal(f.avgPct([kr({ changePct: -6 }), kr({ changePct: -4 }), pend]), -5, '첫 체결 전은 평균에서 뺌');
  const order = [pend, kr({ changePct: 1 }), { ok: false, code: 'X' }, kr({ changePct: -7 })].sort((x, y) => f.tileRank(y) - f.tileRank(x) || 0);
  assert.deepEqual(order.map((q) => (q.ok ? (f.pendingOf(q) ? '전' : q.changePct) : '실패')), [1, -7, '전', '실패'], '체결된 종목 → 체결 전 → 실패');
  // 예상 지수 — 개장 전인데 0%가 아니면 예상
  const ks = (x) => ({ symbol: '^KS11', name: '코스피', currency: 'KRW', changePct: -9.68, marketStatus: 'PREOPEN', ...x });
  assert.equal(f.expIdx(ks({})), true);
  assert.equal(f.expIdx(ks({ changePct: 0 })), false, '어제 종가 그대로면 예상 아님');
  assert.equal(f.expIdx(ks({ marketStatus: 'OPEN' })), false);
  assert.deepEqual(JSON.parse(JSON.stringify(f.benchOf('KR', [ks({})]))), [{ name: '코스피', pct: -9.68, exp: true }]);
  assert.deepEqual(JSON.parse(JSON.stringify(f.benchOf('KR', [ks({ marketStatus: 'OPEN' })]))), [{ name: '코스피', pct: -9.68 }]);
  assert.equal(f.vsMarket(kr({ changePct: -6.5 }), [ks({})]), null, '예상 지수와 비교 안 함');
  assert.equal(f.vsMarket(kr({ changePct: -6.5 }), [ks({ marketStatus: 'OPEN', changePct: -6 })]).follows, true);
  assert.equal(f.vsMarket(pend, [ks({ marketStatus: 'OPEN', changePct: -6 })]), null, '첫 체결 전은 비교 안 함');
  // 시장 전체 매매 정지 안내 — 가장 이른 정지 시각, 시장 이름
  assert.equal(f.hmKst('2026-11-06T09:04:12.035+09:00'), '09:04');
  assert.equal(f.hmKst('2026-11-06T00:30:00Z'), '09:30', '한국시간으로');
  assert.equal(f.hmKst(null), '');
  const halted = [kr({ halt: 'market', haltAt: '2026-11-06T09:05:40+09:00' }), kr({ halt: 'market', haltAt: '2026-11-06T09:04:03+09:00' }), kr({ exch: 'KOSDAQ' })];
  assert.equal(f.haltNote('KR', halted), '코스피 시장 전체 매매가 09:04부터 멈춰 있어요(서킷브레이커 같은 시장 조치) — ‘매매 정지’ 칸은 멈추기 직전 가격이에요.');
  assert.match(f.haltNote('KR', [...halted, kr({ exch: 'KOSDAQ', halt: 'market' })]), /^코스피·코스닥 시장/);
  assert.match(f.haltNote('KR', [kr({ halt: 'market', exch: undefined, haltAt: null })]), /^시장 전체 매매가 멈춰/, '시장·시각을 모르면 빼고');
  assert.equal(f.haltNote('KR', [kr({ halt: 'stock' })]), '', '한 종목 정지는 칸에만');
  assert.equal(f.haltNote('US', halted), '');
  assert.equal(f.haltNote('KR', [kr({ halt: 'market', marketStatus: 'CLOSE' })]), '', '장이 끝나면 없음');
  // 첫 체결 전 안내 — 평일 9시~9시 30분만
  const at = (hm, d = '2026-11-06') => T(`${d}T${hm}:00+09:00`);
  assert.match(f.pendingNote('KR', [pend, pend, kr({})], at('09:00')), /^2종목은 아직 첫 체결 전이에요 — .*2분 미뤄요/);
  assert.match(f.pendingNote('KR', [pend], at('09:29')), /^1종목/);
  assert.equal(f.pendingNote('KR', [pend], at('09:30')), '', '9시 30분부터는 칸에만');
  assert.equal(f.pendingNote('KR', [pend], at('08:59')), '');
  assert.equal(f.pendingNote('KR', [kr({})], at('09:01')), '', '모두 체결');
  assert.equal(f.pendingNote('US', [pend], at('09:01')), '');
  assert.equal(f.pendingNote('KR', [pend], at('09:01', '2026-11-07')), '', '토요일');
  // 안내는 하나만 — 개장 전 → 시장 전체 정지 → 첫 체결 전
  const preo = [{ ok: true, market: 'KR', marketStatus: 'PREOPEN', changePct: 0 }];
  assert.match(f.boardNote('KR', preo, at('08:50')), /9시 개장 전/);
  assert.match(f.boardNote('KR', [...halted, pend], at('09:05')), /매매가 09:04부터/);
  assert.match(f.boardNote('KR', [pend, kr({})], at('09:01')), /첫 체결 전/);
  assert.equal(f.boardNote('KR', [kr({})], at('09:01')), '');
});
await test('화면 아침·개장 전(app.js): 평일 08:00~10:02엔 20초마다 확인(121차)(설정이 더 짧거나 수동이면 그대로) · 국내 시세가 모두 개장 전이면 안내 한 줄 · 이름표 "개장 전"', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const f = vm.runInNewContext(`${block}; ({ pollSec, preOpenNote, groupInfo })`, { lastTimeOf: () => '' });
  const at = (hm, d = '2026-11-05') => T(`${d}T${hm}:00+09:00`);
  assert.equal(f.pollSec(60, at('07:59')), 60, '창 전');
  assert.equal(f.pollSec(60, at('08:00')), 20, '창 시작(121차 — 아침 08:00~10:00 1분 갱신)');
  assert.equal(f.pollSec(300, at('09:05')), 20, '5분 설정도 이때만 20초');
  assert.equal(f.pollSec(30, at('09:05')), 20);
  assert.equal(f.pollSec(0, at('09:05')), 0, '수동은 그대로');
  assert.equal(f.pollSec(0, at('08:00')), 0);
  assert.equal(f.pollSec(60, at('10:01')), 20);
  assert.equal(f.pollSec(60, at('10:02')), 60, '창 끝');
  assert.equal(f.pollSec(60, at('09:05', '2026-11-07')), 60, '토요일');
  const now = new Date().toISOString();
  const pre = [{ ok: true, marketStatus: 'PREOPEN', changePct: 0, asOf: now }, { ok: true, marketStatus: 'PREOPEN', changePct: 0, asOf: now }];
  assert.match(f.preOpenNote('KR', pre), /개장 전.*1분/);
  assert.equal(f.preOpenNote('KR', [...pre, { ok: true, marketStatus: 'OPEN', asOf: now }]), '', '하나라도 장중이면 없음');
  assert.equal(f.preOpenNote('US', pre), '', '해외 묶음은 해당 없음');
  assert.equal(f.preOpenNote('KR', []), '');
  const st = (list) => f.groupInfo({ key: 'KR' }, list, null).status;
  assert.match(st(pre), /개장 전/);
  assert.match(st([{ ok: true, marketStatus: 'OPEN', asOf: now }]), /장중/);
  assert.match(st([{ ok: true, marketStatus: 'CLOSE', asOf: now }]), /마감/);
});
await test('바뀐 파일만 받기(app.js): 지문이 같으면 다시 안 받음 · 바뀌면 그 파일만 · 내용이 지문과 다르면 예전처럼 새로 받기 · 지문 파일이 없으면 예전 방식', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('async function loadJson('), appJs.indexOf('// ---------- 통계 / 예측'));
  assert.ok(block.includes('function loadData') && block.includes('function loadManifest'), '블록 추출');
  const files = { 'a.json': '{"n":1}', 'b.json': '{"n":2}' };
  let manifest = { files: { 'a.json': sha10(files['a.json']), 'b.json': sha10(files['b.json']) } };
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    const name = url.split('?')[0].replace('./data/', '');
    if (name === 'manifest.json') return manifest ? new Response(JSON.stringify(manifest)) : new Response('없음', { status: 404 });
    return files[name] != null ? new Response(files[name]) : new Response('없음', { status: 404 });
  };
  const vmApi = vm.runInNewContext(`${block}; ({ loadManifest, loadData })`, { fetch: fakeFetch, crypto: globalThis.crypto, TextDecoder });
  // 다른 실행 환경에서 만든 객체는 그대로 비교하면 프로토타입이 달라 같지 않다고 나온다 — 이쪽 객체로 바꿔 비교
  const api = { loadManifest: () => vmApi.loadManifest(), loadData: async (n) => JSON.parse(JSON.stringify(await vmApi.loadData(n))) };
  const count = (re) => calls.filter((u) => re.test(u)).length;
  await api.loadManifest();
  assert.deepEqual(await api.loadData('a.json'), { n: 1 });
  assert.deepEqual(await api.loadData('a.json'), { n: 1 });
  assert.equal(count(/^\.\/data\/a\.json\?v=/), 1, '지문이 같으면 다시 안 받음');
  assert.ok(calls.includes(`./data/a.json?v=${manifest.files['a.json']}`), '주소에 지문');
  await api.loadData('b.json');
  files['a.json'] = '{"n":3}'; manifest = { files: { ...manifest.files, 'a.json': sha10(files['a.json']) } };
  await api.loadManifest();
  assert.deepEqual(await api.loadData('a.json'), { n: 3 }, '바뀐 파일은 새로');
  await api.loadData('b.json');
  assert.equal(count(/^\.\/data\/b\.json/), 1, '안 바뀐 파일은 그대로');
  // 지문과 내용이 다르면(배포 중 엇갈림) 예전처럼 새로 받고, 그 지문 주소는 다시 쓰지 않음
  manifest = { files: { ...manifest.files, 'a.json': '0123456789' } };
  await api.loadManifest();
  assert.deepEqual(await api.loadData('a.json'), { n: 3 });
  assert.deepEqual(await api.loadData('a.json'), { n: 3 });
  assert.equal(count(/a\.json\?v=0123456789/), 1, '틀린 지문 주소는 한 번만');
  assert.equal(count(/^\.\/data\/a\.json\?t=/), 2, '대신 매번 새로(예전 방식)');
  // 지문 파일이 없거나 그 파일 지문이 없으면 예전 방식
  manifest = null;
  await api.loadManifest();
  await api.loadData('b.json');
  assert.equal(count(/^\.\/data\/b\.json\?t=/), 1);
  manifest = { files: { 'a.json': sha10(files['a.json']) } };
  await api.loadManifest();
  await api.loadData('b.json');
  assert.equal(count(/^\.\/data\/b\.json\?t=/), 2);
});
await test('시장 비교·6개월 신고가·지난 급등락(app.js): 단순 평균 · 같은 시장 지수 · 오늘 봉 제외 · 시장 현지 날짜', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  assert.ok(block.includes('function sixMonthMark') && block.includes('function pastMoves'), '블록 추출');
  const f = vm.runInNewContext(`${block}; ({ marketYmd, avgPct, benchOf, sixMonthMark, pastMoves })`, {});
  const usClose = T('2026-10-15T20:00:00Z'); // 뉴욕 10/15 16:00 = 한국 10/16 05:00
  assert.deepEqual([f.marketYmd(usClose, 'US'), f.marketYmd(usClose, 'KR')], ['20261015', '20261016']);
  assert.equal(f.avgPct([{ ok: true, changePct: 2 }, { ok: true, changePct: -1 }, { ok: false, changePct: 9 }, { ok: true }]), 0.5);
  assert.equal(f.avgPct([]), null);
  const idx = [{ symbol: '^KS11', changePct: -0.8 }, { symbol: '^KQ11', changePct: 1.2 }, { symbol: '^GSPC', changePct: 0.5 }, { symbol: '^IXIC' }];
  assert.deepEqual(JSON.parse(JSON.stringify(f.benchOf('KR', idx))), [{ name: '코스피', pct: -0.8 }, { name: '코스닥', pct: 1.2 }]);
  assert.deepEqual(JSON.parse(JSON.stringify(f.benchOf('US', idx))), [{ name: 'S&P 500', pct: 0.5 }], '값 없는 지수는 뺌');
  assert.deepEqual(JSON.parse(JSON.stringify(f.benchOf('XX', idx))), []);
  // 국내 일봉 100개(00:00Z = 한국 09:00), 종가 100~199 — 마지막 봉이 오늘이면 빼고 비교
  const dates = Array.from({ length: 100 }, (_, i) => T('2026-06-01T00:00:00Z') + i * 86400e3);
  const h = { dates, closes: dates.map((_, i) => 100 + i) };
  const today = new Date(dates.at(-1) + 5 * 3600e3).toISOString(); // 마지막 봉과 같은 한국 날짜
  const next = new Date(dates.at(-1) + 30 * 3600e3).toISOString();
  const q = (price, asOf, extra = {}) => ({ ok: true, market: 'KR', price, asOf, ...extra });
  assert.equal(f.sixMonthMark(q(198.5, today), h), 'high', '오늘 봉(199)은 빼고 198과 비교');
  assert.equal(f.sixMonthMark(q(198.5, next), h), null, '마지막 봉이 오늘이 아니면 그 봉(199)까지 비교');
  assert.equal(f.sixMonthMark(q(199.5, next), h), 'high');
  assert.equal(f.sixMonthMark(q(99, today), h), 'low');
  assert.equal(f.sixMonthMark(q(150, today), h), null);
  assert.equal(f.sixMonthMark(q(250, today), { dates: dates.slice(-50), closes: h.closes.slice(-50) }), null, '석 달치도 없으면 판단 안 함');
  assert.equal(f.sixMonthMark(q(250, today, { ok: false }), h), null);
  const list = [{ d: '20261010', p: 3 }, { d: '20261015', p: -4 }, { d: '20261014', p: 2.5 }, { d: 'bad', p: 9 }, { d: '20261001', p: -2 }, { d: '20260920', p: 5 }, { d: '20260901', p: 2 }];
  const pm = [...f.pastMoves({ market: 'US', asOf: new Date(usClose).toISOString() }, list).map((x) => x.d)]; // 다른 실행 환경의 배열 → 이쪽 배열로
  assert.deepEqual(pm, ['20261014', '20261010', '20261001', '20260920'], '오늘(뉴욕 10/15) 것·형식 오류 빼고 최신 4건');
  assert.deepEqual([...f.pastMoves({ market: 'US', asOf: 'x' }, null)], []);
});
// 실제 제목(2026-10-22 news.json) — 시세만 알려 주는 자동 기사 / 이유가 들어 있는 기사
const PRICE_ONLY_YES = ['효성중공업 주가, 장중 114,000원 내린 1,682,000원 기록', 'SK하이닉스 주가, 10월 22일 장중 1,281,000원 1.00% 하락', '삼성전자우 주가, 10월 22일 장중 172,900원 0.41% 상승',
  'SK텔레콤 주가, 10월 21일 애프터마켓 77,300원 0.00% 보합', 'LG에너지솔루션 주가, 10월 21일 411,500원 0.60% 하락', '현대중공업 주가 하락 중',
  '슈퍼 마이크로 컴퓨터 주가 상승 중', 'HD건설기계 장중 3%대 상승', '현대중공업 주가 2,000원 상승 후 장마감', '한화솔루션 주가 50원 하락 후 장마감',
  '[특징주] 한화솔루션 장중 2%대 강세 3만1450원 기록 : 기업주식정보', 'SK텔레콤 거래량 13.6% 감소…20일 65만2578주',
  '[특징주] 한미반도체, 장중 1%대 상승하며 20만2000원 기록 : 기업주식정보', '두산에너빌리티 장중 1.57% 하락해 6만2500원', 'LG전자, 22일 장중 2%대 하락',
  '4일 한화오션 52,400원 2.60% 내려 하락률 동일업종 평균보다 1.08%p 커', '[특징주] 삼성SDI, 장중 5%대 약세 보이며 51만3000원선 기록 : 기업주식정보', '삼성SDI, 장중 5%대 약세 보이며 51만3000원선 기록',
  '한화솔루션 거래량 1342만주…2만7050원서 3.39% 약세', '[특징주] LG에너지솔루션 장중 2%대 하락세 : 기업주식정보',
  'NVDA|NVIDIA Corp|Price:200.130|Chg%:-6.560',
  '[특징주] 대덕전자, 장중 16%대 급락세… 8만3100원 기록 : 기업주식정보', '[특징주] 심텍, 장중 15%대 급락하며 10만3500원선 기록 : 기업주식정보',
  '[특징주] 삼성전기 장중 11%대 급락 98만원선 거래 : 기업주식정보', 'LS ELECTRIC 주가, 11월 5일 장중 11.94% 하락 동일업종 동반 약세',
  '[마감분석] 대덕전자 19.80% 급락 마감 7만9800원 기록 : 기업주식정보',
  // 99차 — 날짜 뒤가 시세 말뿐인 자동 기사·'…' 앞에 마감 말이 있는 [마감분석]·'장중 N원선 회복'(실제 10/20~11/19 제목 · 마쳐·종료·마감 없는 %는 꼴 하나씩)
  '효성중공업 주가, 11월 19일 애프터마켓 1,772,000원대 상승 흐름', 'LG전자 주가, 11월 19일 애프터마켓 135,900원 1,100원 하락', '한화오션 주가, 11월 19일 애프터마켓 소폭 상승 흐름 44,900원',
  '현대차 주가, 11월 19일 266,000원 기록하며 약보합세', '두산에너빌리티 주가, 11월 19일 장중 42,950원 0.23% 약보합세', 'LS ELECTRIC 주가, 11월 17일 애프터마켓 113,400원 -4.38% 하락',
  '삼성SDI 주가, 11월 19일 장중 429,000원대 약세', '한화오션 주가, 11월 18일 애프터마켓 44,850원 0.00% 보합권', 'HD현대중공업 주가, 10월 28일 285,500원 6,000원 하락 장중 지속',
  '한화오션 주가, 10월 28일 장중 52,200원 기록 업종 대비 약세', 'HD현대중공업 주가, 10월 20일 장중 5.64% 내림세 326,000원 기록', '한화오션 주가, 10월 20일 장중 60,400원 -5.92% 기록',
  '[마감분석] 현대차 500원 내린 26만6500원 마감', '[마감분석] 삼성전기 약보합 마감 속 공시 일정 주목 : 기업주식정보', '[마감분석] 한화오션 5만3000원 보합 마감…실적 공시 속 관망 : 기업주식정보',
  '[마감분석] 심텍 11만3500원에 거래 마쳐', '[마감분석] 현대차 27만7500원에 거래 종료', '[마감분석] 심텍 6%대 급등 9만9900원', 'HD현대일렉트릭 장중 40만원선 회복',
  // 165차 — 이름 뺀 시세 말이 못 읽는 두 낱말 이름(영어+한글)은 날짜 시세 틀이 읽음 — 한 낱말 이름은 이름 뺀 시세 말도 읽어, 틀의 자리(흐름·지속·보합권·음수 %·원대·
  // 띄어 쓴 만 단위·소폭·오름세·기록하며·업종 대비)마다 그 틀로만 읽는 꼴을 하나씩 둔다
  'LS 일렉트릭 주가, 11월 19일 애프터마켓 113,400원대 상승 흐름', 'LS 일렉트릭 주가, 11월 19일 장중 113,400원 하락 지속', 'LS 일렉트릭 주가, 11월 18일 애프터마켓 113,400원 0.00% 보합권',
  'LS 일렉트릭 주가, 11월 17일 애프터마켓 113,400원 -4.38% 하락', 'LS 일렉트릭 주가, 11월 19일 장중 429,000원대 약세', 'LS 일렉트릭 주가, 11월 19일 27만 5,000원 1.61% 하락',
  'LS 일렉트릭 주가, 11월 19일 장중 0.57% 소폭 오름세', 'LS 일렉트릭 주가, 11월 19일 113,400원 기록하며 약보합세', 'LS 일렉트릭 주가, 10월 28일 장중 52,200원 기록 업종 대비 약세',
  // 165차 — '형성'까지 이름 뺀 시세 말이 받아, 49차 틀10('… 주가 214,000원 하락 후 마감')·잡포스트 거래량 틀('… 거래량 587,295주…47,650원 형성')·'장중 N원 내린' 틀도 두 낱말 이름으로 따로 본다
  'LS 일렉트릭 주가 214,000원 하락 후 마감', 'LS 일렉트릭 거래량 587,295주…47,650원 형성', 'LS 일렉트릭 주가, 장중 1,400원 내린 113,400원 기록',
  // 99차 — 잡포스트 자동 시세 기사 새 꼴(11/20 실제)
  '삼성전기 12.99% 급락…장중 저가 76만8000원', '한화오션 7.11% 하락…장중 저가 4만1800원', '현대차 25만2500원으로 5.61% 하락…장중 저가 마감권', '삼성SDI 40만원선 이탈…7.12% 내려 장중 저가 마감권',
  '효성중공업, 고가 1,908,000원·저가 1,790,000원 오가', '한화에어로스페이스, 고가 670,000원·저가 637,000원 오가', '3분기 실적 낸 SK텔레콤, 장중 고가 7만6800원', 'LG전자 장중 저가 16만800원…냉각 사업 확장 주시',
  // 102차 — 종목 이름을 빼면 시세 말만 남는 제목(실제 잡포스트 자동 기사)
  '효성중공업, 171만원 찍고 6.51% 하락 마감', 'SK텔레콤 12.72% 급락…7만원선에서 공방', 'LS ELECTRIC 장중 공방…거래량 376,057주', 'HD현대중공업, 장중 공방 딛고 1.31% 상승…종가 271,000원',
  '안랩 주가 숨 고르기…종가 111,900원, 2.86% 약세', '한화에어로스페이스 64만5000원…고가 대비 3만3000원↓', '삼성SDI 461,000원…장중 변동폭 25,500원', 'HD현대중공업 3.74% 하락…25만7500원 저가권',
  'HD현대일렉트릭 상승 흐름, 고저 차 22,000원', '두산에너빌리티 9.43%↓…4만4650원서 저가권 공방', '안랩, 19.63% 올라 110,900원 마감…거래대금 1,294.2억원', 'LIG D&A 주가, 장중 43만2500원까지 하락',
  // 103차 — '뚜렷한 공시 없이'(이유가 없다는 말)
  '[특징주] 삼성전기, 뚜렷한 공시 없이 장중 8%대 하락세', '[특징주] YG PLUS, 뚜렷한 공시 없이 장중 14%대 급등',
  // 105차 — '[특징주]' 꼬리표·'…없이'를 떼고 보면 시세 말만 남는 자동 기사(실제)
  '[특징주] 현대차, 27만 2000원 기록하며 하락세', '[특징주] 삼성SDI, 장중 약세 지속 46만원선 유지', '[특징주] 심텍, 장중 5%대 상승세 13만 원 돌파',
  '[특징주] 안랩, 특별한 공시 없이 장중 4%대 상승 흐름', '삼성전자 8% 급락 20만 원 붕괴', 'LG에너지솔루션 1.66% 하락…29만원대 등락', '[특징주] LG에너지솔루션, 장중 약세…33만1000원에 거래',
  // 165차 — 꼬리표 붙은 시세 말은 이름 뺀 시세 말로도 읽게 되어, [특징주] 틀로만 읽는 꼴(붙여 쓴 '급등중'·영어+한글 두 낱말 이름)을 따로 둔다
  '[특징주] 삼성전기, 장중 8%대 급등중', '[특징주] LS 일렉트릭, 장중 5%대 상승', '[특징주] 삼성전기, 뚜렷한 공시 없이 장중 8%대 급등중', '[특징주] LS 일렉트릭, 특별한 공시 없이 장중 5%대 상승',
  // 105차 — 이름 뺀 시세 말이 못 읽는 꼴(장 초반·뒤에 시세 아닌 말)은 [특징주] 틀이 읽음
  '[특징주] 삼성전기, 장 초반 8%대 하락', '[특징주] YG PLUS, 장 초반 14%대 급등', '[특징주] 삼성전기, 뚜렷한 공시 없이 장 초반 8%대 하락세', '[특징주] 삼성SDI, 장중 5%대 약세 보이며 51만3000원선 기록…거래량 평소 수준', '[특징주] 심텍, 장중 9%대 급락…10만4000원선 거래…거래량 평소 수준',
  // 107차 — '[속보]' 꼬리표·VI 발동·'…원선도 무너져'(11/25 삼성전기 -11%의 이유로 뜸)
  '[속보] 삼성전기 VI 발동, 주가 10% 급락…80만원선도 무너져',
  // 115차 — '하락한·내린'처럼 꾸미는 꼴(11/25 삼성전기 -12%의 이유로 뜸) · 가격까지에 날짜만 붙은 영어 자동 기사(실제)
  '삼성전기, 12% 하락한 75만 5,000원에 마감', 'LG에너지솔루션, 2.67% 내린 29만 1500원에 마감',
  'Tesla Stock (TSLA) Falls 0.2% to $384.68 (Nov 24)', 'Microsoft Stock (MSFT) Rises 0.7% to $496.13 (Nov 24)', 'SpaceX Stock (SPCX) Falls 0.6% to $139.11 (Nov 13)',
  'Microsoft Stock News (Oct 27, 2026): MSFT Rises 1.5% to $532.60', 'Super Micro Computer Shares Fall 6.85% to $25.025 on Nov. 16',
  // 119차 — 회복·후퇴·상한가·아래로·오전·오후·고가와·저가와·웃돌아·밑돌아·터치(실제 — 11/27 화면 다섯 · 10/20~11/25 여섯)
  '[특징주] OCI홀딩스, 17만9700원 찍고 16만원대로 후퇴', '뷰티스킨 2520원 상한가…거래량 618만주', 'SK텔레콤 장중 저가 대비 4000원 회복…6만7500원 거래', '삼성E&A 6만원 아래로…오후 5만7400원',
  '현대건설 6만8200원…장중 고가와 400원 차', '[특징주] 한국화장품 장중 14%대 급등 7800원선 터치', '한미반도체 15만원 밑돌아…장중 저가와 100원 차', '안랩 장중 상한가 15만7900원…거래대금 2652억원',
  '안랩, 장중 10만4300원 찍고 11만7000원 회복', '[특징주] 삼성E&A 장중 4%대 상승 6만2000원선 웃돌아 : 기업주식정보', 'HD현대중공업, 오전 장중 3.11% 하락',
  // 99차 '장중 N원선 회복' 틀만 읽는 꼴(이름 뺀 시세 말엔 '탈환'·'…원선을'이 없음 — 119차에 '회복'이 시세 말이 되어 원래 제목 'HD현대일렉트릭 장중 40만원선 회복'은 두 규칙 모두 읽음)
  'HD현대일렉트릭 장중 40만원선을 탈환'];
const PRICE_ONLY_NO = ['영업이익 추정치 웃돈 파두…주가는 장중 6.75% 하락', '삼성전기 주가 3.08% 상승…엔비디아 기판 생산능력 확대에 공급 수혜 기대',
  '호실적에 자사주 소각까지…삼성E&A 15% 상승세 [특징주]', '[장중수급포착] 대덕전자, 기관 8일 연속 순매수행진... 주가 +4.24%',
  '[개장시황] 삼성전기 5.05% 급등…코스피 차익매물에 하락 출발', 'Why Super Micro Computer Stock Popped Today', '수주 기대감에 장중 3%대 상승',
  '대덕전자, 장중 2.51% 하락…iM증권은 이익 전망 상향', '9개국 이상 거점 둔 한화에어로스페이스…주가 89만9000원으로 상승', '두산에너빌리티 장중 1.57% 하락해 6만2500원…원전 수주 지연 영향',
  "[특징주] 현대차·기아, 트럼프 자동차 정책 후퇴 기대.. '강세'", 'LG전자 5.99% 하락…AI 데이터센터 냉각 수주 전환 주목', '4일 한화오션 수주 2조…주가 2.60% 올라',
  '[특징주] 씨에스윈드, 미국 베스타스와 797억원 공급계약', '효성중공업 177만원까지 밀려…전력기기 호황에도 13.62%↓', "[특징주] 美관세 완화 기대?…현대차·기아, 3%·5%대 각각 상승(종합)", '[마감분석] 반도체 수요 둔화 우려…대덕전자 급락',
  '[마감분석] 반도체 수요 둔화 우려…대덕전자 급락 마감', '[마감분석] 현대차, 관세 우려에 약세 마감', '심텍, 호실적 뒤 차익 매물에 12.41% 급락', '대덕전자, 3분기 실적 호조에도 13.44% 급락', '실적 우려에 SK텔레콤, 장중 저가 7만원', 'LG전자 장중 저가 16만800원…실적 우려 반영', '한화오션 2조원 수주…주가 3% 상승', '기대감에 7만원선에서 공방', '수주 소식 5% 급등', 'LS ELECTRIC 장중 공방…약세 마감', '삼성전자우 9.59% 급락…보통주보다 큰 낙폭', '[특징주] 삼성전기, 엔비디아발 AI 반도체 훈풍에 10%대 급등', '[특징주] 현대차, GV90 계약 개시…주가 장중 2.03% 상승', '[속보] 삼성전자, 美 수출 규제에 5% 급락', "[특징주] 삼성전기 9% 급락…'S7' 줄줄이 하락세", "[특징주] 삼성전자·SK하이닉스, 엔비디아 등 하락.. 동반 '약세'", '[특징주] 삼성전기, 뚜렷한 공시 없이 장중 8%대 하락…AI 기판 수요 둔화 우려', '삼성전자 주가, 11월 9일 장중 5% 상승…엔비디아 호재', '[속보] 두산에너빌리티 주가 장초반 9%대 껑충…VI 발동에 4만7000원선 돌파',
  // 115차 — 원인이 섞인 꾸미는 꼴 · 가격 뒤에 원인이 이어지는 영어 기사(실제)
  '[특징주]현대건설, 외국인 순매수에 7.29% 오른 8만9,700원 마감', '현대건설 3.58% 내린 9만1500원 마감 실적 예고 속 하락 : 기업주식정보',
  'Nvidia NVDA Stock Falls 4.4% to $212.21 as AI Financing Fears Hit Chips', 'SpaceX Stock (SPCX) Falls 5.7% on Reports of a Tesla Merger (Nov 24)',
  'SPCX Stock Rebounds 8.62% to $134.27 After Musk Eases Government Contract Fears', 'Why Is Tesla Stock Up Today? Shares Jump 13.5% to $392.50 on SpaceX Merger Talk, Market Rebound',
  'Nvidia Stock Premarket: NVDA Edges Up To $217 After $3 Billion Meta Investment',
  // 119차 — 가격 뒤에 실적·사업 말이 이어지는 기사(실제 11/27)
  '한미반도체 15만원선 웃돌아…3분기 영업익 34% 증가', '한화솔루션 1만9390원…신재생과 케미칼 실적 엇갈려', 'LG에너지솔루션 30만3750원…ESS 출하 확대에도 장중 약세', '한화에어로스페이스 63만원…3분기 인도 일정 조정 영향'];
await test('시세 안내 기사: 날짜·가격만 있는 자동 기사·"주가 상승 중"·"장중 3%대 상승"은 이유에서 제외 · 이유가 붙은 제목은 유지 · 봇과 화면 판정이 같음', async () => {
  for (const t of PRICE_ONLY_YES) assert.equal(src.priceOnly(t), true, t);
  for (const t of PRICE_ONLY_NO) assert.equal(src.priceOnly(t), false, t);
  assert.equal(src.priceOnly('Why Nvidia Stock Falls 5.2% to $180.10'), false, "'Why …' 글은 시세 아님(115차)");
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ priceOnly, pickReasonNews })`, {});
  for (const t of [...PRICE_ONLY_YES, ...PRICE_ONLY_NO, '', '삼성전자 주가 하락 출발', 'Why Nvidia Stock Falls 5.2% to $180.10']) assert.equal(f.priceOnly(t), src.priceOnly(t), `화면·봇 같은 판정: ${t}`);
  const items = [{ title: PRICE_ONLY_YES[0] }, { title: '' }, { title: PRICE_ONLY_YES[4] }, { title: PRICE_ONLY_NO[0] }, { title: PRICE_ONLY_NO[1] }];
  const none = () => '';
  assert.equal(f.pickReasonNews(items, -2.5, '', none).title, PRICE_ONLY_NO[0], '시세 안내 기사를 건너뛴 가장 최근 기사(방향이 반대인 기사는 제외)');
  assert.equal(f.pickReasonNews([{ title: PRICE_ONLY_YES[1] }], -2.5, '', none), null);
  assert.equal(f.pickReasonNews(null, -2.5, '', none), null);
});
await test('급등락 기록(24차): 우선주는 기사 속 보통주 이름으로 방향을 봐 같은 방향 기사를 이유로', async () => {
  const items = [{ code: '005935', market: 'KR', name: '삼성전자우' }, { code: 'AAPL', market: 'US', name: '애플' }];
  const root = workspace(items);
  const news = (m, u) => {
    const name = queryName(u), now = Date.now();
    const item = (t, ago) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/${ago}</link><pubDate>${new Date(now - ago).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item>`;
    return text(`<?xml version="1.0"?><rss><channel>${item(`${name} 반도체 업황 점검`, 600e3)}${item(`[특징주] ${name} 하락, SK하이닉스 상승`, 3600e3)}</channel></rss>`);
  };
  await pipeline(root, { gemini: () => text('upstream error', 500), krAt: NOW_KR, news, krPct: { '005935': -3.1 } });
  assert.deepEqual(read(root, 'moves.json')['005935'][0], { d: '20261015', p: -3.1, r: '[특징주] 삼성전자 하락, SK하이닉스 상승', s: 'news' });
});
await test('급등락 기록(23차): 정정·자회사 공시는 맞는 뉴스가 없을 때만 이유 · 예전에 남긴 그런 공시 이유는 맞는 뉴스가 생기면 바꿈', async () => {
  await withDartKey(async () => {
    const rows = { ...DART_ROWS, '00126380': [['20261015000999', '[기재정정]타법인주식및출자증권취득결정']] };
    const item = (t) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/1</link><pubDate>${PUB10}</pubDate><source url="https://news.example.com">테스트일보</source></item>`;
    const noNews = () => text('<?xml version="1.0"?><rss><channel></channel></rss>');
    const withNews = (m, u) => text(`<?xml version="1.0"?><rss><channel>${item(`${queryName(u)}, 대규모 수주 소식에 급등`)}</channel></rss>`);
    const root = workspace();
    await pipeline(root, { gemini: () => text('upstream error', 500), krAt: NOW_KR, news: noNews, dartRows: rows });
    assert.deepEqual(read(root, 'moves.json')['005930'][0], { d: '20261015', p: 4.2, r: '[M&A] [기재정정]타법인주식및출자증권취득결정', s: 'disc' }, '맞는 뉴스가 없으면 정정 공시');
    await pipeline(root, { gemini: () => text('upstream error', 500), krAt: NOW_KR, news: withNews, dartRows: rows }, NOW_KR + 5 * MIN);
    assert.deepEqual(read(root, 'moves.json')['005930'][0], { d: '20261015', p: 4.2, r: '삼성전자, 대규모 수주 소식에 급등', s: 'news' }, '맞는 뉴스가 생기면 정정 공시 이유를 바꿈');
  });
});
await test('급등락 기록: 이유로 쓸 뉴스는 시세 안내 기사를 건너뛴 가장 최근 기사', async () => {
  const root = workspace();
  const news = (m, u) => {
    const name = queryName(u), now = Date.now();
    const item = (t, ago) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/${ago}</link><pubDate>${new Date(now - ago).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item>`;
    return text(`<?xml version="1.0"?><rss><channel>${item(`${name} 주가, 10월 15일 장중 70,000원 4.20% 상승`, 600e3)}${item(`${name} 주가 상승 중`, 900e3)}${item(`${name}, 대규모 수주 소식에 급등`, 3600e3)}</channel></rss>`);
  };
  await pipeline(root, { gemini: () => text('upstream error', 500), krAt: NOW_KR, news });
  assert.deepEqual(read(root, 'news.json')['005930'].items.map((x) => x.title), ['삼성전자, 대규모 수주 소식에 급등', '삼성전자 주가, 10월 15일 장중 70,000원 4.20% 상승', '삼성전자 주가 상승 중'], '뉴스 목록엔 모두 남고 시세 안내는 끝으로(18차)');
  assert.deepEqual(read(root, 'moves.json')['005930'][0], { d: '20261015', p: 4.2, r: '삼성전자, 대규모 수주 소식에 급등', s: 'news' });
  // 예전 기록에 시세 안내 기사가 이유로 남아 있고 지금도 그런 기사뿐이면 그 이유를 지키지 않고 비운다
  const r2 = workspace();
  writeData(r2, 'moves.json', { '005930': [{ d: '20261015', p: 4, r: '삼성전자 주가, 10월 15일 장중 70,000원 4.00% 상승', s: 'news' }] });
  const onlyPrice = (m, u) => { const name = queryName(u); return text(`<?xml version="1.0"?><rss><channel><item><title>${name} 주가 상승 중 - 테스트일보</title><link>https://news.example.com/p</link><pubDate>${PUB10}</pubDate><source url="https://news.example.com">테스트일보</source></item></channel></rss>`); };
  await pipeline(r2, { gemini: () => text('upstream error', 500), krAt: NOW_KR, news: onlyPrice });
  assert.deepEqual(read(r2, 'moves.json')['005930'][0], { d: '20261015', p: 4.2, r: '', s: '' });
  // 18차: 예전 뉴스 이유가 오늘 움직임과 반대 성격(오른 날의 악재 기사)이면 지키지 않고, 같은 성격이면 지킨다
  const r3 = workspace();
  writeData(r3, 'moves.json', { '005930': [{ d: '20261015', p: 4, r: '삼성전자, 실적 부진 우려 커져', s: 'news' }] });
  await pipeline(r3, { gemini: () => text('upstream error', 500), krAt: NOW_KR, news: onlyPrice });
  assert.deepEqual(read(r3, 'moves.json')['005930'][0], { d: '20261015', p: 4.2, r: '', s: '' });
  const r4 = workspace();
  writeData(r4, 'moves.json', { '005930': [{ d: '20261015', p: 4, r: '삼성전자, 대규모 수주 계약', s: 'news' }] });
  await pipeline(r4, { gemini: () => text('upstream error', 500), krAt: NOW_KR, news: onlyPrice });
  assert.deepEqual(read(r4, 'moves.json')['005930'][0], { d: '20261015', p: 4.2, r: '삼성전자, 대규모 수주 계약', s: 'news' });
});
await test('이유 고르기: 상품 상장 공지·방향이 반대인 기사 제외 · 그날 같은 방향 [특징주] 먼저 · 나열 기사는 뒤로 · 같은 등급은 최신순 · 봇과 화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const at = (h) => T(`2026-10-22T${String(h).padStart(2, '0')}:00:00+09:00`), yday = T('2026-10-21T15:00:00+09:00');
  const items = [
    { title: '“삼성전자·SK하이닉스 등락에 투자”…한국투자증권, ELW 224종 상장', pubMs: at(14) },
    { title: '[오늘의 특징주] 엠에스바이오 136% 폭등...SKAI·에이전트AI 상한가, 비나텍·삼성E&A도 급등', pubMs: at(13) },
    { title: '코스피 20% 빠질 때 15% 급등… ESS 동력 삼아 날아오른 LG엔솔', pubMs: at(12) },
    { title: '[특징주] 삼성E&A, 어닝 서프라이즈에 6900억 자사주 소각 얹자 14%↑', pubMs: at(11) },
    { title: 'LG엔솔 악몽이… 개미 울린 ‘중복상장’ 잔혹사', pubMs: at(10) },
    { title: '[특징주] 어제 오른 이유…자사주 소각에 급등', pubMs: yday },
  ];
  const pick = (list, pct, names = []) => {
    const a = src.pickReasonNews(list, pct, '20261022', kst, names), b = f.pickReasonNews(list, pct, '20261022', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택');
    return a ? a.title : null;
  };
  assert.equal(pick(items, 16.1), items[3].title, '오른 날: 그날 같은 방향 [특징주]');
  assert.equal(pick(items.filter((x, i) => i !== 3), 16.1), items[2].title, '[특징주]가 없으면 방향이 어긋나지 않는 가장 최근 기사(상장 공지·나열 기사 제외)');
  assert.equal(pick(items, -3.65), items[4].title, "내린 날: '급등' 기사·오른 [특징주]는 빼고 나열 기사는 뒤로");
  assert.equal(pick([items[2], items[3]], -3.65), null, '방향이 반대인 기사뿐이면 이유 없음');
  assert.equal(pick([items[1], items[0]], 2.5), items[1].title, '나열 기사밖에 없으면 그것이라도');
  assert.equal(pick([{ title: '[오늘의 증권가 콜] LS ELECTRIC, 유니드, 삼성바이오, LIG디펜스, 테스, 한화솔루션 등', pubMs: at(9) }, { title: 'LG엔솔, 자사주 소각에 급등', pubMs: at(8) }], 2.5), 'LG엔솔, 자사주 소각에 급등', '쉼표로 여러 종목 나열 + 등 = 나열 기사');
  assert.equal(pick([items[5]], 16.1), null, '지난 거래일 [특징주]는 그날 거래 기사라 오늘 이유 아님(97차 보완)');
  assert.equal(pick([items[0], { title: 'SK하이닉스 주가 하락 중' }], -3), null, '상장 공지·시세 안내뿐이면 없음');
  assert.equal(pick(items, 0), items[2].title, '보합이면 방향 판단 없이 최신순(상장 공지·나열 기사 제외)');
  // 한 제목에 두 종목 — 그 종목 이름 바로 뒤의 말로 방향을 본다
  const mixed = [{ title: "[특징주] 삼성전자 '상승' SK하이닉스 1%대 '하락'.. 차익실현 매물 출회", pubMs: at(14) }, { title: '삼성전자, HBM 공급 협상 지연 우려', pubMs: at(12) }];
  assert.equal(pick(mixed, -2.9, ['삼성전자']), mixed[1].title, "삼성전자는 이름 뒤 '상승' — 오늘 하락과 반대라 제외");
  assert.equal(pick(mixed, -3.25, ['SK하이닉스']), mixed[0].title, "SK하이닉스는 이름 뒤 '하락' — 같은 방향 [특징주]");
  assert.equal(pick([{ title: '[특징주] 반도체 대형주 약세 전환…삼성전자, 외국인 매도 확대', pubMs: at(13) }, mixed[1]], -2.9, ['삼성전자']),
    '[특징주] 반도체 대형주 약세 전환…삼성전자, 외국인 매도 확대', '이름 바로 뒤에 방향 말이 없으면 제목 전체(약세)로');
});
await test('이유 고르기(97차): 거래일 전 기사가 그날의 주가 움직임을 전한 것(…1.60% 조정·8%대 급등·Falls 1.7%)이면 오늘 이유가 아님 · 그날 기사·%가 없는 지난 기사는 그대로 · 날짜를 모르면 그대로 · 봇과 화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const et = (ms) => new Date(ms - 5 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const at = (s) => T(s);
  const Y = at('2026-11-19T15:10:00+09:00'), D = at('2026-11-20T10:20:00+09:00');
  const both = (list, pct, day, ymd, names) => { const a = src.pickReasonNews(list, pct, day, ymd, names), b = f.pickReasonNews(list, pct, day, ymd, names); assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음'); return a?.title ?? null; };
  // 11/20 대덕전자 -10.50% — 11/19 '…주가는 1.60% 조정'은 오늘 이유가 아님
  assert.equal(both([{ title: '영업이익 259% 늘어난 대덕전자, 주가는 1.60% 조정', pubMs: Y }], -10.5, '20261120', kst, ['대덕전자']), null, '지난 거래일 시세 기사');
  assert.equal(both([{ title: '영업이익 259% 늘어난 대덕전자, 주가는 1.60% 조정', pubMs: Y }, { title: '대덕전자, 반도체 기판 수요 둔화 우려에 약세', pubMs: Y }], -10.5, '20261120', kst, ['대덕전자']),
    '대덕전자, 반도체 기판 수요 둔화 우려에 약세', '%가 없는 지난 기사는 그대로');
  assert.equal(both([{ title: '삼성전기 주가 8%대 급등…엔비디아 효과 이틀째', pubMs: Y }], 3, '20261120', kst, ['삼성전기']), null, '오른 날도 — 지난 거래일 8%대 급등');
  assert.equal(both([{ title: '[특징주] 대덕전자 장중 7만원대…코스피200 편입 확정', pubMs: Y }], -11.4, '20261120', kst, ['대덕전자']), null, '지난 거래일 [특징주](그날 거래 기사)');
  assert.equal(both([{ title: '대덕전자, 장중 반도체 기판 수요 기대에 강세', pubMs: Y }], 2.5, '20261120', kst, ['대덕전자']), null, "지난 거래일 '장중' 기사");
  assert.equal(both([{ title: '[특징주] 대덕전자, 코스피200 편입 확정에 강세', pubMs: Y }], 2.5, '20261120', kst, ['대덕전자']), null, '지난 거래일 [특징주]만');
  assert.equal(both([{ title: '두산퓨얼셀·대덕전자·효성 코스피200 편입…내달 11일 반영', pubMs: Y }], -10.7, '20261120', kst, ['대덕전자']), null, '지난 기사인데 방향을 모름');
  // 지난 거래일 '불기둥'·'상한가'(103차 — 11/25 한화에어로스페이스 +2.55%의 이유가 11/24 '…까지 '불기둥'…도 급등') · 그날 '상한가' 기사는 그대로
  assert.equal(both([{ title: "[코스피 지수선물 옵션] 삼성전자·한화에어로·효성중공업까지 '불기둥'...두산·현대오토에버·레인보우로보틱스도 급등", pubMs: Y }], 2.55, '20261120', kst, ['한화에어로스페이스', '한화에어로']), null, "지난 거래일 '불기둥'");
  assert.equal(both([{ title: "한·중 정상회담 '한한령 해제 기대감' 에스엠·YG PLUS 등 상한가", pubMs: Y }], 3, '20261120', kst, ['YG PLUS']), null, "지난 거래일 '상한가'");
  assert.equal(both([{ title: '휴림로봇, 삼성전기 로봇 공급 본계약에 상한가', pubMs: D }], 29.9, '20261120', kst, ['휴림로봇']), '휴림로봇, 삼성전기 로봇 공급 본계약에 상한가', "그날 '상한가' 기사는 그대로");
  // 11/20 실제 — 그날 거래를 전한 11/19 기사들(방향은 같지만 오늘 이유 아님)
  for (const [t, nm, p] of [['현대건설 7만7600원 약세…수주잔고 99조5310억원', '현대건설', -7.2], ['[마감분석] 현대차 500원 내린 26만6500원 마감', '현대차', -4.1], ['삼성E&A 6만2700원으로 2.18%↓…수주·주주환원 효과는 후속 확인', '삼성E&A', -3.6],
    ['LG전자 주가, 11월 19일 애프터마켓 135,900원 1,100원 하락', 'LG전자', -3.3], ['씨에스윈드 미국에 풍력타워 829억원 공급…주가 약세', '씨에스윈드', -5.2], ['한미반도체 주가, 장 초반 6%대↓... 왜?', '한미반도체', -9.2]])
    assert.equal(both([{ title: t, pubMs: Y }], p, '20261120', kst, [nm]), null, '지난 거래일 거래 기사: ' + t);
  for (const [t, p] of [['[마감분석] 현대차, 관세 우려에 약세 마감', -4], ['LG전자, 애프터마켓서 약세', -3], ['대덕전자, 장 초반 반도체 기판 투매에 약세', -10]])
    assert.equal(both([{ title: t, pubMs: Y }], p, '20261120', kst, ['현대차', 'LG전자', '대덕전자']), null, '꼴 하나만: ' + t);
  // 원인 기사는 금액이 있어도 그대로(같은 방향) — '829억원 공급'·'목표가 15만원'은 시세 아님
  assert.equal(both([{ title: '씨에스윈드, 풍력타워 829억원 공급 계약에 강세', pubMs: Y }], 3, '20261120', kst, ['씨에스윈드']), '씨에스윈드, 풍력타워 829억원 공급 계약에 강세', '지난 원인 기사(같은 방향)는 그대로 — 829억원은 시세 아님');
  assert.equal(both([{ title: '두산퓨얼셀·대덕전자·효성 코스피200 편입…내달 11일 반영', pubMs: D }], -10.7, '20261120', kst, ['대덕전자']), '두산퓨얼셀·대덕전자·효성 코스피200 편입…내달 11일 반영', '그날 기사면 방향을 몰라도 그대로');
  assert.equal(both([{ title: '[특징주] 대덕전자, 반도체 기판 투매에 급락', pubMs: D }], -11.4, '20261120', kst, ['대덕전자']), '[특징주] 대덕전자, 반도체 기판 투매에 급락', '그날 [특징주]는 그대로');
  assert.equal(both([{ title: '대덕전자 10%대 급락…반도체 기판주 투매', pubMs: D }], -10.5, '20261120', kst, ['대덕전자']), '대덕전자 10%대 급락…반도체 기판주 투매', '그날 기사는 그대로');
  assert.equal(both([{ title: '영업이익 259% 늘어난 대덕전자, 주가는 1.60% 조정', pubMs: Y }], -10.5, '', kst, ['대덕전자']), '영업이익 259% 늘어난 대덕전자, 주가는 1.60% 조정', '거래일을 모르면 그대로');
  // 미국 — 뉴욕 날짜로
  assert.equal(both([{ title: "Amazon.com (NASDAQ:AMZN) Stock Falls 1.7% - Here's Why", pubMs: T('2026-11-18T20:30:00Z'), sentiment: { tone: 'neg' } }], -3.9, '20261119', et, ['아마존닷컴', 'AMZN']), null, '지난 거래일 Falls 1.7%');
  assert.equal(both([{ title: 'Microsoft Stocks Rise 3.16% as Anthropic Commits $47.2 Billion Minimum to Azure', pubMs: T('2026-11-19T19:30:00Z') }], 3.2, '20261119', et, ['마이크로소프트', 'MSFT']),
    'Microsoft Stocks Rise 3.16% as Anthropic Commits $47.2 Billion Minimum to Azure', '그날(뉴욕) 기사는 그대로');
});
await test('이유 고르기(24차): "…2.80% 조정"·"조정세"는 내림 말("목표가 상향 조정"은 아님) · 우선주는 기사 속 보통주 이름으로 방향(화면 "왜 움직였나") · 봇과 화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd: (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '') };
  const f = vm.runInNewContext(`${block}\n${why}; ({ pickReasonNews, whyOf })`, ctx);
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title, tone = 'neutral', h = 14) => ({ title, pubMs: T(`2026-11-05T${h}:00:00+09:00`), sentiment: { tone } });
  const pick = (list, pct, names = []) => {
    const a = src.pickReasonNews(list, pct, '20261105', kst, names), b = f.pickReasonNews(list, pct, '20261105', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택');
    return a ? a.title : null;
  };
  // 실제 제목(11/05) — LG전자우 -2.71%: '성장 기대' 호재 태그여도 '2.80% 조정'은 내린 기사
  const adj = it('LG전자 14만2200원…전장·냉각 성장 기대 속 2.80% 조정', 'pos');
  assert.equal(pick([adj, it('LG전자 주가, 11월 5일 142,800원 2.39% 하락')], -2.71, ['LG전자우', 'LG전자']), adj.title, "'…% 조정'은 내림 말");
  assert.equal(pick([it('반도체주 조정세 이어져')], -2), '반도체주 조정세 이어져');
  assert.equal(pick([it('삼성전자 목표가 상향 조정', 'pos')], -2), null, "'목표가 상향 조정'은 내림 말 아님 — 내린 날 호재 기사는 이유 아님");
  // 우선주 — 이름 바로 뒤 말로 방향(보통주 이름으로)
  const q = { code: '005935', name: '삼성전자우', market: 'KR', ok: true, changePct: -3.1, asOf: '2026-11-05T15:30:00+09:00' }; // 기사와 같은 거래일(97차 보완 — 지난 [특징주]는 이유 아님)
  ctx.state.news['005935'] = { items: [it('반도체 업황 점검', 'neutral', 15), it('[특징주] 삼성전자 하락, SK하이닉스 상승', 'neutral', 13)] };
  assert.equal(f.whyOf(q).text, '[특징주] 삼성전자 하락, SK하이닉스 상승', '보통주 이름 뒤 내림 말 → 같은 방향 기사가 먼저');
});
await test('이유 고르기(23차): 물음표로 끝나는 제목은 맨 뒤 · 제목 꼬리(" : 경제")는 떼고 판단 · 시장 따라 종목은 같은 방향 기사가 아니면 시장 흐름 · 봇과 화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews, preferMarket })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title, tone = 'neutral') => ({ title, pubMs: T('2026-11-05T14:00:00+09:00'), sentiment: { tone } });
  const pick = (list, pct, names = []) => {
    const a = src.pickReasonNews(list, pct, '20261105', kst, names), b = f.pickReasonNews(list, pct, '20261105', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택');
    return a ? a.title : null;
  };
  // 실제 제목(11/05) — 물음표 제목은 원인을 말하지 않는다
  const other = it('반도체 업황 둔화 우려 확산');
  for (const t of ['SK하이닉스 주가가 오늘 급락한 이유는?', 'NVIDIA (NASDAQ:NVDA) Stock Falls 3.2% - Time to Sell?', '삼성전자, 하락 이어갈까', '반도체주 하락 멈출까? : 경제']) {
    assert.equal(pick([it(t), other], -3), other.title, t);
  }
  assert.equal(pick([it('SK하이닉스 주가가 오늘 급락한 이유는?')], -9.46), 'SK하이닉스 주가가 오늘 급락한 이유는?', '그것뿐이면 그것');
  // 번호 붙은 연재·기획 기사(25차)
  for (const t of ['[한화에어로 해부⑤] 美 법인에 9964억 보증… 부담은 나눠도 책임은 연대', '[전자 3형제 경쟁 공식①] 삼성전자 우상향·LG전자 상고하저']) assert.equal(pick([it(t), other], -3), other.title, t);
  assert.equal(pick([it('[단독] 한화에어로, 美 법인 보증 확대'), other], -3), '[단독] 한화에어로, 美 법인 보증 확대', '번호 없는 꼭지([단독])는 그대로');
  // 종목 추천·리포트·전망 칼럼 꼭지(26차) — 앞이든 끝이든. 실제 11/05 한화솔루션 -5%: 칼럼보다 '목표주가 하향' 기사
  const col = it('단기 부진일뿐 방향성은 여전....“한화솔루션 4만원” [오늘, 이 종목]', 'neg'), cut = it('한화솔루션 주가 3.21% 하락…목표주가 3만3,000원 하향, 2027년 실적 반등 가능성은', 'neg');
  assert.equal(pick([col, cut], -5, ['한화솔루션']), cut.title, '칼럼 꼭지는 맨 뒤');
  assert.equal(pick([col], -5, ['한화솔루션']), col.title, '그것뿐이면 그것');
  for (const t of ['[버핏 리포트] 한화솔루션, 4Q 영업익 640억 전망...美 태양광 판가 개선은 내년부터 - iM', '‘반도체 급락’에 고수는 삼성전자 팔고 삼성전기·한국콜마 담았다 [주식 초고수는 지금]',
    '[ls일렉트릭 주가전망] 세력 원가 구간 터질 수밖에 없는 이유', '[클릭 e종목]삼성전기, 기판 업황 둔화 반영해 눈높이 낮춰']) assert.equal(pick([it(t), other], -3), other.title, t);
  for (const t of ["삼성전자, 3개월 만에 장중 '20만전자' 붕괴…8% 급락[핫종목]", '효성중공업 10%대 급락…전력기기주 일제히 약세 [종목NOW]']) assert.equal(pick([it(t), other], -3), t, `사실을 전하는 꼭지는 그대로: ${t}`);
  // 시장 따라 — 같은 방향 기사만 종목 이유로, 방향 모를 기사·나열 기사는 시장 흐름
  const q = { name: '현대건설', changePct: -5.02 }, vs = { follows: true };
  const news = (title, tone) => ({ src: '뉴스', text: title, item: it(title, tone) });
  assert.equal(f.preferMarket(q, news('현대건설, AI·빅데이터 기반 품질관리 시스템 고도화'), vs), true, '방향 모를 기사 → 시장 흐름');
  assert.equal(f.preferMarket(q, news('현대건설, 해외 수주 지연에 하락'), vs), false, '같은 방향 기사는 종목 이유');
  assert.equal(f.preferMarket(q, news('현대건설, 원전 수주 기대에 급락 마감?'), vs), true, '물음표 제목 → 시장 흐름');
  assert.equal(f.preferMarket(q, news('현대건설, 해외 수주 지연에 하락'), { follows: false }), false, '시장 따라가 아니면 그대로');
  assert.equal(f.preferMarket(q, { src: 'AI', text: 'x' }, vs), false, 'AI 진단은 그대로');
  assert.equal(f.preferMarket(q, { src: '뉴스', text: '현대건설 하락' }, vs), true, '기사 정보가 없으면 시장 흐름');
});
await test('이유(23차): 정정·자회사 공시는 맞는 뉴스가 없을 때만 — 화면 "왜 움직였나"(그날 다른 주요 공시가 있으면 그것 먼저)', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const today = kstYmd(Date.now());
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd };
  const f = vm.runInNewContext(`${block}\n${why}; ({ whyOf })`, ctx);
  const q = { code: 'A', name: '가나', market: 'KR', ok: true, changePct: -15.3, asOf: new Date().toISOString() };
  const minor = { key: true, date: today, tag: 'M&A', title: '[기재정정]타법인주식및출자증권취득결정' };
  const sub = { key: true, date: today, tag: 'M&A', title: '영업양도결정(종속회사의주요경영사항)' };
  const real = { key: true, date: today, tag: '실적', title: '연결재무제표기준영업(잠정)실적(공정공시)' }; // 방향을 모르는 공시(30차 — 내린 날의 공급계약 체결은 이유 아님)
  ctx.state.disc.A = { items: [minor] };
  ctx.state.news.A = { items: [{ title: '가나, 반도체주 폭락에 급락', pubMs: Date.now() - 600e3 }] };
  assert.deepEqual([f.whyOf(q).src, f.whyOf(q).text], ['뉴스', '가나, 반도체주 폭락에 급락'], '정정 공시보다 맞는 뉴스');
  ctx.state.disc.A = { items: [sub] };
  assert.equal(f.whyOf(q).src, '뉴스', '자회사 공시보다 맞는 뉴스');
  ctx.state.news.A = { items: [] };
  assert.equal(f.whyOf(q).text, '[M&A] 영업양도결정(종속회사의주요경영사항)', '맞는 뉴스가 없으면 그 공시');
  ctx.state.disc.A = { items: [minor, real] };
  ctx.state.news.A = { items: [{ title: '가나, 반도체주 폭락에 급락', pubMs: Date.now() - 600e3 }] };
  assert.equal(f.whyOf(q).text, '[실적] 연결재무제표기준영업(잠정)실적(공정공시)', '그날 다른 주요 공시가 있으면 그 공시가 먼저');
});
await test('뉴스 시각(30차): 봇이 적는 글자는 서버 시간대(깃허브 UTC)여도 한국 시각 · 화면은 발행 시각으로(오늘 HH:MM · 그 밖 M/D HH:MM) · 발행 시각을 모르면 봇 글자', async () => {
  const zone = process.env.TZ, sys = Intl.DateTimeFormat().resolvedOptions().timeZone;
  process.env.TZ = 'UTC'; // 깃허브 서버와 같은 시간대 — 예전엔 여기서 9시간 이른 글자가 찍혔다(11/06 13:46 기사 → '오전 04:46')
  try {
    const root = workspace();
    await pipeline(root, { krAt: NOW_KR });
    const it = read(root, 'news.json')['005930'].items[0];
    const kst = new Intl.DateTimeFormat('ko-KR', { timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).format(it.pubMs);
    assert.equal(it.time, kst, '한국 시각 글자');
  } finally { process.env.TZ = zone ?? sys; } // TZ를 지우기만 하면 시간대가 돌아오지 않아 원래 값으로 되돌린다
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function newsTime('), appJs.indexOf('\n', appJs.indexOf('function extLink(')));
  const rn = appJs.slice(appJs.indexOf('function renderNews('), appJs.indexOf('// ---------- 루프'));
  const el = { innerHTML: '' };
  const f = vm.runInNewContext(top + '\n' + rn + '; ({ newsTime, renderNews })', { document: { getElementById: () => el }, location: { href: 'https://rok-ljm.github.io/' }, MOVER_THRESHOLD: 3, URL, newsNew: () => false });
  const hm = (ms) => new Date(ms).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
  const now = Date.now();
  assert.equal(f.newsTime({ pubMs: now, time: '11. 06. 오전 04:46' }), hm(now), '오늘이면 시각만(봇 글자는 안 씀)');
  const old = now - 3 * 86400e3, d = new Date(old);
  assert.equal(f.newsTime({ pubMs: old }), (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm(old), '그 밖은 월/일 시각');
  assert.equal(f.newsTime({ time: '10. 21. 오후 03:00' }), '10. 21. 오후 03:00', '발행 시각이 없으면 봇 글자(예전 데이터)');
  assert.equal(f.newsTime({ pubMs: null }), '', '둘 다 없으면 빈칸');
  f.renderNews({ code: '005930', changePct: 1 }, { items: [{ title: '기사', source: '연합', time: '11. 06. 오전 04:46', pubMs: now, link: 'https://news.example.com/1' }] });
  assert.ok(el.innerHTML.includes('연합 ' + hm(now)) && !el.innerHTML.includes('오전 04:46'), '카드 뉴스 줄은 발행 시각으로 — ' + el.innerHTML);
});
await test('AI 입력(30차): 종목 분석에 시장 흐름(같은 시장 지수·그날 시장 조치·시장 대비)·거래일·기사 날짜 · 분석에 mkt(화면 근거 "시장·") · 상장 시장을 모르거나 개장 전 지수면 시장 줄 없음 · 지수 핵심 이유에도 기사 날짜', async () => {
  const textOf = (b) => { try { return JSON.parse(b).contents[0].parts[0].text; } catch { return ''; } };
  const bodyOf = (name) => textOf(NET.bodies.find((b, i) => isGemini(NET.calls[i]) && b.includes("'" + name + "'")) || '');
  const briefOf = () => textOf(NET.bodies.find((b, i) => isGemini(NET.calls[i]) && b.includes('뉴스 목록:')) || '');
  const kstMd = (ms) => { const d = new Date(ms + 9 * 3600e3); return (d.getUTCMonth() + 1) + '/' + d.getUTCDate(); };
  const list = { v: 2, kr: [['005930', '삼성전자', 'KOSPI', 1], ['000660', 'SK하이닉스', 'KOSPI', 2]], us: [['AAPL', '애플', 'Apple Inc.', 'NASDAQ', 1]], meta: {} };
  const root = workspace();
  writeData(root, 'stocklist.json', list);
  // 그날 09:05 서킷브레이커(직전 회차 기록)
  writeData(root, 'quotes.json', { quotes: [], measures: { day: '2026-10-15', v: src.MEASURES_V, items: [{ kind: 'cb', mk: 'KOSPI', at: '2026-10-15T00:05:00.000Z' }] } });
  await pipeline(root, { krAt: NOW_KR, usPct: { AAPL: 3 } });
  const kr = bodyOf('삼성전자');
  assert.ok(kr.includes('오늘 등락(10/15 거래일 · 장중): 4.20%'), kr.slice(0, 700)); // 장 상태(66차)
  assert.ok(kr.includes('\n시장: 코스피 -1.20% (오늘 서킷브레이커 09:05) — 이 종목은 시장 대비 +5.40%p\n'), kr.slice(0, 700));
  assert.ok(kr.includes('시장 전체가 크게 움직인 날이다') && kr.includes('시장·뉴스·수급·추세를 서로 연결'), kr.slice(0, 1600));
  assert.ok(kr.includes('\n1. [' + kstMd(Date.now() - 3600e3) + '] '), '기사 앞에 한국 날짜 — ' + kr.slice(0, 900));
  assert.equal(bodyOf('애플'), '', '미국 종목은 종목마다 부르지 않음(194차 — 장 마감 정리 한 번)');
  assert.equal(read(root, 'analysis.json')['005930'].mkt, '코스피');
  assert.equal(read(root, 'analysis.json').AAPL, undefined);
  const brief = briefOf();
  assert.ok(brief.includes('오늘(10/15 장중) 코스피이(가) 지금 -1.20%로 급락 중이다') && brief.includes("아직 장중이다 — '마감'") && brief.includes('\n1. [' + kstMd(Date.now() - 3600e3) + '] ') && brief.includes('제목 앞 [월/일]은 기사 날짜다'), brief.slice(0, 500)); // 장중(67차)
  // 상장 시장을 모르면(검색 목록 없음) 시장 줄·mkt 없음
  const plain = workspace();
  await pipeline(plain, { krAt: NOW_KR });
  assert.ok(bodyOf('삼성전자') && !bodyOf('삼성전자').includes('\n시장: ') && !('mkt' in read(plain, 'analysis.json')['005930']), '상장 시장 모름 → 시장 줄 없음');
  // 개장 전(예상 지수)과는 비교하지 않음
  const pre = workspace();
  writeData(pre, 'stocklist.json', list);
  await pipeline(pre, { krAt: NOW_KR, idxStatus: 'PREOPEN' });
  assert.ok(bodyOf('삼성전자') && !bodyOf('삼성전자').includes('\n시장: '), '예상 지수와는 비교하지 않음');
  // 지수가 1% 안쪽이면 시장 줄만(나눠 보라는 말 없음)
  const calm = workspace();
  writeData(calm, 'stocklist.json', list);
  await pipeline(calm, { krAt: NOW_KR, idxPct: 0.4 });
  assert.ok(bodyOf('삼성전자').includes('\n시장: 코스피 +0.40% — 이 종목은 시장 대비 +3.80%p\n') && !bodyOf('삼성전자').includes('시장 전체가 크게 움직인 날이다'), bodyOf('삼성전자').slice(0, 700));
  // 화면 면책 문구의 근거 — mkt가 있으면 앞에 '시장'
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const mo = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('\n', appJs.indexOf('function marketOf(')));
  const g = vm.runInNewContext(mo + '\n' + appJs.slice(appJs.indexOf('function basisOf('), appJs.indexOf('// ---------- 지난 급등락')) + '; ({ basisOf })', {});
  const krQ = { market: 'KR' }, usQ = { market: 'US' };
  assert.deepEqual([g.basisOf(krQ, { mkt: '코스피', sig: 'x|d:1' }), g.basisOf(krQ, { sig: 'x' }), g.basisOf(usQ, { mkt: '나스닥' }), g.basisOf(usQ, {})],
    ['시장·뉴스·공시·수급·추세', '뉴스·수급·추세', '시장·뉴스·추세', '뉴스·추세']);
});
await test('이유(30차): 오늘 움직임과 방향이 반대인 공시(내린 날의 공급계약 체결·자기주식 취득, 오른 날의 유상증자)는 "왜 움직였나" 이유에서 뺌 · 칸의 오늘 주요 공시 점은 그대로 · 공시 방향 규칙 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const today = kstYmd(Date.now());
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd };
  const f = vm.runInNewContext(block + '\n' + why + '; ({ whyOf, keyDiscToday, discDir })', ctx);
  // 공시 방향 — 실제 전자공시 제목
  const dirs = [['단일판매ㆍ공급계약체결', 1], ['[기재정정]단일판매ㆍ공급계약체결', 1], ['단일판매ㆍ공급계약해지', -1], ['주요사항보고서(자기주식취득결정)', 1], ['자기주식취득결과보고서', 1],
    ['주식소각결정', 1], ['무상증자결정', 1], ['현금ㆍ현물배당결정', 1], ['유상증자결정', -1], ['유무상증자결정', 0], ['전환사채권발행결정', -1], ['신주인수권부사채권발행결정', -1],
    ['자기주식처분결정', -1], ['자기주식취득신탁계약해지결정', -1], ['불성실공시법인지정', -1], ['횡령ㆍ배임혐의발생', -1],
    ['연결재무제표기준영업(잠정)실적(공정공시)', 0], ['현금ㆍ현물배당을위한주주명부폐쇄(기준일)결정', 0], ['타법인주식및출자증권취득결정', 0], ['풍문또는보도에대한해명(미확정)', 0], ['기업설명회(IR)개최(안내공시)', 0]];
  for (const [t, d] of dirs) { assert.equal(dartm.discDir(t), d, '봇: ' + t); assert.equal(f.discDir(t), d, '화면: ' + t); }
  const q = (pct) => ({ code: 'A', name: '가나', market: 'KR', ok: true, changePct: pct, asOf: new Date().toISOString() });
  const contract = { key: true, date: today, tag: '계약', title: '단일판매ㆍ공급계약체결' };
  const rights = { key: true, date: today, tag: '증자·사채', title: '유상증자결정' };
  // 실제 11/06 파두 -10.27%: 이유로 '[계약] 단일판매ㆍ공급계약체결'이 붙었다
  ctx.state.disc.A = { items: [contract] };
  ctx.state.news.A = { items: [{ title: '가나, 반도체주 폭락에 급락', pubMs: Date.now() - 600e3 }] };
  assert.deepEqual([f.whyOf(q(-10.27)).src, f.whyOf(q(-10.27)).text], ['뉴스', '가나, 반도체주 폭락에 급락'], '내린 날의 공급계약 체결은 이유 아님 → 뉴스');
  ctx.state.news.A = { items: [] };
  assert.equal(f.whyOf(q(-10.27)), null, '맞는 뉴스도 없으면 이유 없음(끝에라도 쓰지 않음)');
  assert.equal(f.keyDiscToday('A')?.title, '단일판매ㆍ공급계약체결', "칸의 '오늘 주요 공시' 점은 방향과 무관");
  assert.equal(f.whyOf(q(6)).text, '[계약] 단일판매ㆍ공급계약체결', '오른 날엔 그 공시가 이유');
  ctx.state.disc.A = { items: [contract, rights] };
  assert.equal(f.whyOf(q(-8)).text, '[증자·사채] 유상증자결정', '같은 날 방향이 맞는 공시가 있으면 그것');
  assert.equal(f.whyOf(q(8)).text, '[계약] 단일판매ㆍ공급계약체결', '오른 날엔 유상증자를 건너뜀');
  // 뉴스 이유가 그 종목 거래일 기사가 아니면 기사 날짜(실제 11/06 파두 -9.86%에 11/05 '파두 4.90% 하락…' 기사)
  ctx.state.disc.A = { items: [] };
  const y = Date.now() - 86400e3 - 600e3, kd = new Date(y + 9 * 3600e3);
  // (97차부터 '가나 4.90% 하락…'처럼 그날 등락을 전한 지난 기사는 이유가 아님 — 날짜는 %가 없는 지난 기사로)
  ctx.state.news.A = { items: [{ title: '가나 4.90% 하락…신규 수주 이행 점검', pubMs: y }] };
  assert.equal(f.whyOf(q(-9.86)), null, '지난 거래일 시세 기사는 이유 아님(97차)');
  ctx.state.news.A = { items: [{ title: '가나, 신규 수주 이행 차질 우려에 약세', pubMs: y }] };
  assert.deepEqual([f.whyOf(q(-9.86)).text, f.whyOf(q(-9.86)).day], ['가나, 신규 수주 이행 차질 우려에 약세', (kd.getUTCMonth() + 1) + '/' + kd.getUTCDate()], '거래일 전 기사엔 날짜');
  ctx.state.news.A = { items: [{ title: '가나, 반도체주 폭락에 급락', pubMs: Date.now() - 60e3 }] };
  assert.equal(f.whyOf(q(-9.86)).day, undefined, '그날 기사엔 날짜 없음');
});
await test('급등락 기록(30차): 그날 움직임과 방향이 반대인 공시는 이유가 아님(내린 날의 공급계약 체결 → 뉴스) · 방향이 맞는 공시는 그대로 · 예전에 남긴 반대 방향 공시 이유는 바꿈', async () => {
  await withDartKey(async () => {
    const item = (t) => '<item><title>' + t + ' - 테스트일보</title><link>https://news.example.com/1</link><pubDate>' + PUB10 + '</pubDate><source url="https://news.example.com">테스트일보</source></item>';
    const downNews = (m, u) => text('<?xml version="1.0"?><rss><channel>' + item(queryName(u) + ', 반도체 업황 우려에 급락') + '</channel></rss>');
    const base = { gemini: () => text('upstream error', 500), krAt: NOW_KR, krPct: { '005930': -4.2, '000660': 0.3 }, news: downNews };
    const contract = { ...DART_ROWS, '00126380': [['20261015000321', '단일판매ㆍ공급계약체결']] };
    const root = workspace();
    await pipeline(root, { ...base, dartRows: contract });
    assert.deepEqual(read(root, 'moves.json')['005930'][0], { d: '20261015', p: -4.2, r: '삼성전자, 반도체 업황 우려에 급락', s: 'news' }, '내린 날의 공급계약 체결 대신 뉴스');
    const r2 = workspace();
    await pipeline(r2, { ...base, dartRows: { ...DART_ROWS, '00126380': [['20261015000400', '유상증자결정'], ['20261015000321', '단일판매ㆍ공급계약체결']] } });
    assert.deepEqual(read(r2, 'moves.json')['005930'][0], { d: '20261015', p: -4.2, r: '[증자·사채] 유상증자결정', s: 'disc' }, '방향이 맞는 공시는 뉴스보다 먼저');
    const r3 = workspace();
    writeData(r3, 'moves.json', { '005930': [{ d: '20261015', p: -3, r: '[계약] 단일판매ㆍ공급계약체결', s: 'disc' }] });
    await pipeline(r3, { ...base, dartRows: contract });
    assert.deepEqual(read(r3, 'moves.json')['005930'][0], { d: '20261015', p: -4.2, r: '삼성전자, 반도체 업황 우려에 급락', s: 'news' }, '예전 규칙으로 남긴 반대 방향 공시 이유 → 뉴스로');
  });
});
await test('급등락 기록(111차): 지난 공시는 앞 평일 것까지만(월요일엔 금요일까지) — 이틀 전 합병 결정 공시는 오늘 이유가 아님 · 예전에 남긴 오늘 공시 이유도 그 창 밖이면 바꿈 · [첨부추가]는 정정 공시처럼 원래 공시 뒤(봇·화면 같음)', async () => {
  assert.deepEqual(['20261015', '20261012', '20261013', '20261011', '20261017'].map((d) => util.prevWeekday(d)), ['20261014', '20261009', '20261012', '20261009', '20261016'], '목→수 · 월→금 · 화→월 · 일→금 · 토→금');
  await withDartKey(async () => {
    const item = (t) => '<item><title>' + t + ' - 테스트일보</title><link>https://news.example.com/1</link><pubDate>' + PUB10 + '</pubDate><source url="https://news.example.com">테스트일보</source></item>';
    const downNews = (m, u) => text('<?xml version="1.0"?><rss><channel>' + item(queryName(u) + ', 반도체 업황 우려에 급락') + '</channel></rss>');
    const base = { gemini: () => text('upstream error', 500), krAt: NOW_KR, krPct: { '005930': -4.2, '000660': 0.3 }, news: downNews };
    const rows = (...r) => ({ ...DART_ROWS, '00126380': r });
    const r1 = workspace();
    await pipeline(r1, { ...base, dartRows: rows(['20261013000400', '주요사항보고서(회사합병결정)']) });
    assert.deepEqual(read(r1, 'moves.json')['005930'][0], { d: '20261015', p: -4.2, r: '삼성전자, 반도체 업황 우려에 급락', s: 'news' }, '이틀 전(화) 공시 대신 뉴스');
    const r2 = workspace();
    await pipeline(r2, { ...base, dartRows: rows(['20261014000400', '주요사항보고서(회사합병결정)']) });
    const tag = read(r2, 'disclosures.json')['005930'].items[0].tag;
    assert.deepEqual(read(r2, 'moves.json')['005930'][0], { d: '20261015', p: -4.2, r: `[${tag}] 주요사항보고서(회사합병결정)`, s: 'disc' }, '앞 평일(수) 공시는 그대로');
    const r3 = workspace();
    writeData(r3, 'moves.json', { '005930': [{ d: '20261015', p: -3, r: `[${tag}] 주요사항보고서(회사합병결정)`, s: 'disc' }] });
    await pipeline(r3, { ...base, dartRows: rows(['20261013000400', '주요사항보고서(회사합병결정)']) });
    assert.deepEqual(read(r3, 'moves.json')['005930'][0], { d: '20261015', p: -4.2, r: '삼성전자, 반도체 업황 우려에 급락', s: 'news' }, '예전에 남긴 이틀 전 공시 이유 → 뉴스로');
    const r4 = workspace();
    await pipeline(r4, { ...base, dartRows: rows(['20261015000500', '[첨부추가]주요사항보고서(회사합병결정)'], ['20261015000400', '주요사항보고서(회사합병결정)']) });
    assert.deepEqual(read(r4, 'moves.json')['005930'][0], { d: '20261015', p: -4.2, r: `[${tag}] 주요사항보고서(회사합병결정)`, s: 'disc' }, '[첨부추가]보다 원래 공시');
  });
  // 화면 '왜 움직였나'도 같은 날 [첨부추가]보다 원래 공시
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const today = kstYmd(Date.now());
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd };
  const f = vm.runInNewContext(`${block}\n${why}; ({ whyOf })`, ctx);
  ctx.state.disc.A = { items: [{ key: true, date: today, tag: 'M&A', title: '[첨부추가]주요사항보고서(회사합병결정)' }, { key: true, date: today, tag: 'M&A', title: '주요사항보고서(회사합병결정)' }] };
  ctx.state.news.A = { items: [] };
  assert.equal(f.whyOf({ code: 'A', name: '가나', market: 'KR', ok: true, changePct: -3.1, asOf: new Date().toISOString() }).text, '[M&A] 주요사항보고서(회사합병결정)', '화면 — 원래 공시 먼저');
});
await test('이유 고르기(21차): 주가 전망·기술적 분석 글(지지선·저항선·과매도·RSI·기술적 분석·횡보·…할 수 있을까?·…지속될까?)은 맨 뒤 — 그것뿐이면 그것 · 봇과 화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const at = (h) => T(`2026-10-23T${String(h).padStart(2, '0')}:00:00+09:00`);
  const it = (title, h, tone = 'neutral') => ({ title, pubMs: at(h), sentiment: { label: { pos: '호재', neg: '악재', neutral: '중립' }[tone], tone } });
  const pick = (list, pct, names = []) => {
    const a = src.pickReasonNews(list, pct, '20261023', kst, names), b = f.pickReasonNews(list, pct, '20261023', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택');
    return a ? a.title : null;
  };
  // 실제 제목(2026-10-23, 자동 생성 해설 사이트) — LG에너지솔루션 -2.05%
  const spec = it('과매도 신호가 나타나는 가운데 LG에너지솔루션 주가는 ₩370,322 지지선을 지킬 수 있을까?', 15, 'neg');
  const real = it('LG에너지솔루션, 북미 ESS 수주 지연 우려', 9);
  assert.equal(pick([spec, real], -2.05, ['LG에너지솔루션']), real.title, '더 최근의 같은 방향 전망 글보다 원인 기사');
  assert.equal(pick([spec], -2.05, ['LG에너지솔루션']), spec.title, '그것뿐이면 그것');
  // 실제 제목(10/16~10/23) — 오른 날, 같은 방향 말이 있어도 맨 뒤
  for (const t of ['과매도 RSI가 반전 가능성을 시사하면서 한화에어로스페이스 주가 상승', '삼성전자 주식 기술적 분석: 매수세 우위로 상승했지만 저항선에 근접',
    '두산에너빌리티, 경상남도와 제조 역량 확대: 034020의 상승세는 지속될까?', '레벨 4 자율주행 트럭 테스트가 미래 혁신을 부각시키는 가운데 현대차 주가 횡보',
    '삼성전자, 강세 이어갈까?']) {
    const other = it('반도체 업황 회복 기대감 확산', 9);
    assert.equal(pick([it(t, 15), other], 2.5), other.title, t);
  }
  assert.equal(pick([it('삼성전자, HBM4 엔비디아 공급 확정…주가 강세', 15), it('반도체 업황 회복 기대감 확산', 9)], 2.5), '삼성전자, HBM4 엔비디아 공급 확정…주가 강세', '보통 기사는 그대로');
});
await test('이유 고르기(18차): 방향 말이 없으면 호재·악재 태그로 — 내린 날 호재 기사 제외 · "~에도"는 태그로 짐작 안 함 · 같은 방향 기사 먼저 · 리포트 요약은 맨 뒤(내린 날엔 나쁜 말 없으면 제외) · 봇과 화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const at = (h) => T(`2026-10-22T${String(h).padStart(2, '0')}:00:00+09:00`);
  const it = (title, h, tone = 'neutral') => ({ title, pubMs: at(h), sentiment: { label: { pos: '호재', neg: '악재', neutral: '중립' }[tone], tone } });
  const pick = (list, pct, names = []) => {
    const a = src.pickReasonNews(list, pct, '20261022', kst, names), b = f.pickReasonNews(list, pct, '20261022', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택');
    return a ? a.title : null;
  };
  // 실제 제목(2026-10-22) — LG전자우 -3.62%
  const good = it('LG전자, 스마트팩토리 사업 공공 인프라로 확대…2년 만에 수주 1조 돌파', 14, 'pos');
  const plain = it("LG전자, 수자원공사와 맞손…시화조력발전소에 'AI' 심는다", 12);
  // 145차부터 방향 말 없는 홍보성 소식('…와 맞손')도 내린 날의 이유가 아니다 — 호재 기사를 빼는지는 홍보성이 아닌 중립 기사와 함께 본다
  assert.equal(pick([good, plain], -3.62, ['LG전자']), null, '내린 날: 방향 말 없는 호재 기사도, 홍보성 맞손 소식(145차)도 이유 아님');
  const calm = it('LG전자, 스마트팩토리 사업 점검', 11);
  assert.equal(pick([good, calm], -3.62, ['LG전자']), calm.title, '내린 날: 방향 말 없는 호재 기사는 이유 아님');
  assert.equal(pick([good], -3.62, ['LG전자']), null, '그것뿐이면 이유 없음');
  assert.equal(pick([plain, good], 3.62, ['LG전자']), good.title, '오른 날: 같은 방향(호재) 기사를 더 최근의 중립 기사보다 먼저');
  // 현대차 -3.55% — 더 최근의 중립 기사보다 '추락' 기사
  const ai = it('현대차그룹, AI 인프라 확충…2029년 새만금서 GPU 1만장 운영 추진', 14);
  const fall = it('78만원 갔던 현대차, 28만원까지 추락…피지컬 AI ETF도 최대 59%↓', 9);
  assert.equal(pick([ai, fall], -3.55, ['현대차']), fall.title, '같은 방향 기사 먼저');
  // '~에도'가 있으면 호재 태그로 방향을 짐작하지 않는다 — 175차부터 태그는 양보 쪽('…실적에도') 낱말을 안 세어 이 제목의 실제 태그는 중립, 176차부터 그 이름이 들지 않은
  // 양보 마디는 지운 뒤 거스르는 말을 본다 · 태그가 지우지 않는 양보(목표가 바꿈 — 175차)는 '에도'로 방향 모름 그대로
  const despite = it('SK하이닉스, 사상 최대 실적에도 차익실현 매물', 13, src.tagSentiment('SK하이닉스, 사상 최대 실적에도 차익실현 매물').tone);
  assert.equal(pick([despite], -3.2, ['SK하이닉스']), despite.title, "'실적에도' — 내린 날 이유로 남김");
  const tgt = it('SK하이닉스 목표가 하향에도 매수 유지', 13, 'neg');
  assert.equal(pick([tgt], 3.2, ['SK하이닉스']), tgt.title, "목표가 하향에도 — 태그가 지우지 않는 양보라 '에도'로 방향 모름, 오른 날에도 남김");
  // 리포트 요약 — 심텍 -5.32%
  const rep = it("[리포트 브리핑]심텍, '순항 중인 성과 속 제한적인 외부 영향' 목표가 180,000원 - 교보증권", 14);
  const pcb = it('반도체 기판 투자 다시 살아나나… 태성·심텍·티엘비도 러브콜 봇물', 10); // 예전 표본 '…대덕전자·심텍·이수페타시스 노려라'는 127차부터 추천 꼭지라 맨 뒤
  assert.equal(pick([rep], -5.32, ['심텍']), null, '내린 날: 나쁜 말 없는 리포트 요약은 이유 아님');
  assert.equal(pick([rep, pcb], -5.32, ['심텍']), pcb.title);
  assert.equal(pick([rep, pcb], 5.32, ['심텍']), pcb.title, '오른 날에도 리포트 요약은 맨 뒤');
  const rep2 = it('심텍, 기판 수요 견조…목표가 180,000원 유지-교보', 14);
  assert.equal(pick([rep2, pcb], 5.32, ['심텍']), pcb.title, "대괄호 꼭지 없는 리포트 요약('목표가 N원')도 맨 뒤");
  assert.equal(pick([rep], 5.32, ['심텍']), rep.title, '오른 날 리포트 요약밖에 없으면 그것');
  const cut = it("[리포트 브리핑]심텍, '수요 둔화' 목표가 150,000원으로 하향 - 교보증권", 13, 'neg');
  assert.equal(pick([cut], -5.32, ['심텍']), cut.title, '나쁜 말(하향) 리포트는 내린 날 이유로');
  // 제목의 오름·내림 말이 태그보다 먼저 — 호재 태그인 '…소식에도 하락' [특징주]는 내린 날 맨 앞
  const feat = it("[특징주] 삼성전기, 엔비디아와 파트너십 구축 소식에도 '하락'", 11, 'pos');
  assert.equal(pick([plain, feat], -2.83, ['삼성전기']), feat.title);
});
await test("다른 낱말 속 호재·악재 낱말 2(202차 — '…과매수 Stoch RSI, 단기 피로감 시사'가 '매수'로·'…주가 '단기 조정·장기 우상향''이 '상향'으로 새 소식 호재 칸에, 'AI가 분석해주는 … 상승확률은?'·'…삼성전자 연계 수익 참조 상승형 ELB 출시'가 '상승'으로 호재): 과매수·과매도·돌파구·상승(하락) 확률·상승형·하락형·우상향·우하향은 지우고 셈 · 순매수·순매도·'…원 돌파'·'주가 상승'·'목표가 상향'은 그대로", async () => {
  const tag = (t) => src.tagSentiment(t);
  for (const t of ['한화에어로스페이스 주가 보합세…과매수 Stoch RSI, 단기 피로감 시사', '과매도 RSI와 약한 모멘텀으로 현대차 주가 횡보세 지속 전망',
    'AI가 분석해주는 한국화장품 (123690) 상승확률은?', 'AI주식상승확률분석 : SK하이닉스 (000660) 주가 전망과 상승확률 분석', '가나, 하락 확률 낮다는 분석',
    "KB증권, 코스피200·삼성전자 연계 '수익 참조 상승형 ELB' 출시", '가나 하락형 ELS 출시', "[전망] 대덕전자, 환율·매크로 불확실성에도 실적 '우상향'", '가나 실적 우하향',
    "저성장 뚫을 돌파구는 '로보틱스'…현대차그룹, 내년 신사업 실행으로 기업가치 재평가 전망"]) {
    const s = tag(t);
    assert.equal(s.label, '중립', t);
    assert.equal(s.keywords.length, 0, t);
    assert.equal(src.feedTone(s).tone, 'neu', '새 소식: ' + t);
  }
  assert.deepEqual(Array.from(tag('“삼성전자, 반등에 주목할 때…급락 후 상승 확률 97%”').keywords), ['급락'], '띄어 쓴 상승 확률도 예측 말');
  assert.deepEqual(Array.from(tag('“투자 늘고 잉여현금흐름은 13% 뚝…SK텔레콤, ‘피지컬 AI 요금제’로 돌파구 찾을까”').keywords), ['뚝'], '돌파구는 돌파 아님');
  for (const [t, label, kw] of [['가나 외국인 순매수', '호재', '매수'], ['가나 매수세 유입', '호재', '매수'], ['가나 기관 순매도', '악재', '매도'], ['가나 20만원 돌파', '호재', '돌파'],
    ['가나 주가 상승', '호재', '상승'], ['가나 목표가 상향', '호재', '상향'], ['가나 투자의견 하향', '악재', '하향']]) {
    const s = tag(t);
    assert.equal(s.label, label, t);
    assert.deepEqual(Array.from(s.keywords), [kw], t);
  }
});
await test("다른 낱말 속 호재·악재 낱말(201차 — '연기금 강한 매수세 유입'이 '연기'(미룸)로 중립, '…AI·공조사업 성장엔진 재편'이 '조사'로 중립, '기업 AI 활용 설문 조사 공개'가 악재였다): 연기금·공조사업·설문 조사·여론조사·담보계약은 지우고 셈 · 미룬 '연기'·당국 '조사'·사업 '계약'은 그대로 · 새로 들어온 소식 표시는 회차마다 제목으로 다시 매김(목록에서 빠진 기사도 · 들어온 시각은 그대로)", async () => {
  const tag = (t) => src.tagSentiment(t);
  for (const [t, kw] of [["[종목상담 주식민원처리반] 연기금 강한 매수세 유입 '심텍'", '매수'], ['연기금이 담는 삼성화재, 삼성전자 지분 1.49%에 특별배당 기대까지', '배당'],
    ["LG전자, '경쟁사 위기'를 기회로…공조사업 성장 가능성 무게", '성장']]) {
    const s = tag(t);
    assert.equal(s.label, '호재', t);
    assert.deepEqual(Array.from(s.keywords), [kw], t);
  }
  for (const t of ['파수 AI, 기업 AI 활용 설문 조사 공개', '가나 여론조사 결과 발표', '가나 설문조사 진행', '파수AI 최대주주 조규곤, 주식 담보 계약 연장…보유 주식 19.47% 유지',
    'LIG디펜스앤에어로스페이스, 담보계약 주식 1,190,000주로 변경… 보유비율은 38.21%']) {
    const s = tag(t);
    assert.equal(s.label, '중립', t);
    assert.equal(s.keywords.length, 0, t);
  }
  assert.deepEqual(Array.from(tag('5300억 투자 연기한 LIG D&A').keywords), ['연기'], '미룬 연기는 그대로');
  assert.deepEqual(Array.from(tag('공정위, 한화솔루션 등 현장조사…태양광 발전 패널 담합 의혹').keywords), ['조사'], '당국 조사는 그대로');
  assert.deepEqual(Array.from(tag('LS일렉트릭, 美 데이터센터 전력망…빅테크와 줄줄이 장기계약').keywords), ['계약'], '사업 계약은 그대로');
  const now = T('2026-12-10T17:40:00+09:00');
  const P = (title, tone, kw, seen) => ({ codes: ['A'], title, source: 'S', link: 'https://n/' + encodeURIComponent(title), pubMs: seen - 120e3, seen, tone, kw });
  const csr = 'LS일렉트릭, 제63회 무역의 날 ‘10억불 수출탑’ 수상...해외 매출 비중 절반 돌파', px = '[특징주] SK하이닉스 주가, 8%대 급등... 120만원 돌파';
  assert.equal(src.feedTone(src.tagSentiment(csr)).tone, 'pos', '전제: 원인 아닌 기사도 제목 태그로는 호재 칸');
  assert.equal(src.priceOnly(px), true, '전제: 시세 안내 기사');
  assert.equal(src.feedTone(src.tagSentiment(px)).tone, 'pos', '전제: 시세 안내 기사도 제목 태그로는 호재 칸(돌파)');
  const prev = { items: [P('국민성장펀드 “삼성전자 쏠림은 과제”…내년엔 AI보안·핵심광물 지...', 'pos', '성장', now - 3000e3), P(csr, 'pos', '수출', now - 2000e3),
    P(px, 'px', '', now - 1500e3), P("[종목상담 주식민원처리반] 연기금 강한 매수세 유입 '심텍'", 'neu', '', now - 600e3)] };
  const r = src.newsFeed({}, prev, now, ['A']).items;
  assert.deepEqual(Array.from(r, (x) => [x.title.slice(0, 6), x.tone, x.kw, x.seen]), [
    ['[종목상담 ', 'pos', '매수', now - 600e3], ['[특징주] ', 'px', '', now - 1500e3], ['LS일렉트릭', 'neu', '', now - 2000e3], ['국민성장펀드', 'neu', '', now - 3000e3]],
    '목록에 없는 기사도 이번 규칙으로(원인 아닌 기사는 중립 · 시세 안내는 시세) · 들어온 시각 그대로');
});
await test("'성장'이 사업 성장이 아닌 꼴(200차 — 12/10 '새로 들어온 소식' 호재 칸에 '국민성장펀드 “삼성전자 쏠림은 과제”…'가 '성장' 하나로 올라왔다): 농성장·붙여 쓴 동반성장·성장펀드·저성장·성장률은 호재 낱말 아님 · 역성장·마이너스 성장은 악재 낱말 · 띄어 쓴 '동반 성장'(실적)·성장세·고성장·성장동력·성장주는 그대로", async () => {
  const tag = (t) => src.tagSentiment(t);
  for (const t of ['국민성장펀드 “삼성전자 쏠림은 과제”…내년엔 AI보안·핵심광물 지원', '김영훈 노동부 장관, 한화오션 하청노동자 농성장 방문', "두산에너빌리티, 동반성장지수 3년 연속 '최우수'",
    "한화오션, 협력사들과 '2026 동반성장 파트너스 데이' 개최", '890억 동반성장펀드 운영하는 두산에너빌리티', '가나, 성장 펀드 출자 소식', '저성장 시대의 가나', '“성장률은 돋보였지만 ‘상고하저’는 뼈아팠다”']) {
    const s = tag(t);
    assert.equal(s.label, '중립', t);
    assert.ok(!s.keywords.includes('성장'), '성장 안 셈: ' + t);
  }
  for (const t of ['현대차, 2027년 실적 역성장 전망', '가나, 3분기 매출 마이너스 성장', '가나 3분기 매출 역성장률 5%']) {
    const s = tag(t);
    assert.equal(s.label, '악재', t);
    assert.deepEqual(Array.from(s.keywords), ['역성장'], t);
  }
  assert.deepEqual(src.feedTone(tag('현대차, 2027년 실적 역성장 전망')), { tone: 'neg', kw: '역성장' }, '새로 들어온 소식에서도 악재 낱말(시세 말 아님)');
  for (const t of ['LG에너지솔루션, ESS·EV 동반 성장…3분기 영업익 7560억원', '[종목뷰]에이피알, 美·유럽 판매 호조···성장세 지속 전망', 'IBK證 “에이피알, 북미·유럽 고성장',
    '현대건설, K-건설 새 성장동력 찾는다', '"SK하이닉스, AI 성장주 교과서…거품론 잠재워" 외신 호평']) {
    const s = tag(t);
    assert.equal(s.label, '호재', t);
    assert.ok(s.keywords.includes('성장'), '그대로 성장: ' + t);
  }
});
await test("새로 들어온 소식 표시(200차 — 사회공헌·시상 기사가 호재 칸에 · 태그 규칙이 바뀐 배포 뒤 3시간 동안 카드와 다른 표시): 원인 아닌 기사(CSR_RE)는 호재·악재 칸에 안 넣음 · 같은 제목이 다시 오면 표시는 이번 회차 태그로(들어온 시각은 그대로) · 주소만 같고 제목이 다르거나 줄인 제목으로 오면 그대로", async () => {
  const now = T('2026-12-10T16:00:00+09:00');
  const N = (title, o = {}) => ({ title, source: 'S', link: o.link ?? 'https://n/' + encodeURIComponent(title), pubMs: o.pubMs ?? now - 600e3, sentiment: src.tagSentiment(title) });
  const feed = (items, prev) => src.newsFeed({ A: { ok: true, items } }, prev, now, ['A']);
  for (const t of ['LS일렉트릭, 제63회 무역의 날 ‘10억불 수출탑’ 수상...해외 매출 비중 절반 돌파', '안랩, 하반기 공채 규모 확대…AI·보안 인재 확보 By EBN',
    'OCI홀딩스, ESG 평가 등급 상향으로 지배구조 개선 성과 부각', 'Apple Inc. $AAPL Stock: Revisor Wealth Management LLC Cuts Stake']) {
    assert.notEqual(src.tagSentiment(t).label, '중립', '카드 태그는 호재·악재: ' + t);
    const x = feed([N(t)], null).items[0];
    assert.equal(x.tone, 'neu', t);
    assert.equal(x.kw, '', t);
  }
  assert.equal(feed([N('한화오션, 4724억 LNG-FSRU 수주…이틀 새 3.7조 일감')], null).items[0].tone, 'pos', '사업 기사는 그대로');
  const t1 = 'Deutsche Bank sees a SpaceX stock win in the dead Tesla deal';
  const prev = { items: [{ codes: ['A'], title: t1, source: 'S', link: 'https://n/1', pubMs: now - 3600e3, seen: now - 3000e3, tone: 'pos', kw: 'deal' }] };
  const r1 = feed([N(t1, { link: 'https://n/1', pubMs: now - 3600e3 })], prev).items;
  assert.equal(r1.length, 1);
  assert.equal(r1[0].tone, 'neu', '옛 규칙 표시(pos:deal) → 이번 태그');
  assert.equal(r1[0].kw, '');
  assert.equal(r1[0].seen, now - 3000e3, '들어온 시각 그대로');
  const r2 = feed([N(t1 + '!', { link: 'https://other/2', pubMs: now - 3600e3 })], prev).items;
  assert.equal(r2.length, 1);
  assert.equal(r2[0].tone, 'neu', '부호만 다른 같은 제목도 이번 태그로');
  const r3 = feed([N('Tesla deal: SpaceX stock wins big, says Deutsche Bank', { link: 'https://n/1', pubMs: now - 3600e3 })], prev).items;
  assert.equal(r3.length, 1);
  assert.deepEqual([r3[0].title, r3[0].tone, r3[0].kw], [t1, 'neu', ''], '주소만 같고 제목이 바뀐 기사는 제목 그대로 · 표시는 그 제목으로(201차)');
  const full = '한화오션, 4724억 LNG-FSRU 수주…이틀 새 3.7조 일감';
  const prev2 = { items: [{ codes: ['A'], title: full, source: 'S', link: 'https://n/f', pubMs: now - 1200e3, seen: now - 1200e3, tone: 'pos', kw: '수주' }] };
  const r4 = feed([N('한화오션, 4724억 LNG-FSRU…', { link: 'https://n/c', pubMs: now - 1200e3 })], prev2).items;
  assert.equal(r4.length, 1);
  assert.deepEqual([r4[0].title, r4[0].tone, r4[0].kw], [full, 'pos', '수주'], '줄인 제목으로 다시 와도 전체 제목의 표시 그대로');
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('사회공헌·시상·채용 소식(‘동반성장 행사’·‘수출의 탑 수상’ 같은)도 호재·악재 칸엔 넣지 않아요(전체엔 보여요)'), '설명서');
});
await test("원인 아닌 기사의 '기부'(200차 — '“어닝쇼크 한화에어로, 실적 바닥 지나 4분기부터 반등할 것”'·'삼성전기부터 소재·장비주까지…MLCC 테마 매수세 확산'이 '…기부터'의 '기부'로 사회공헌 기사가 돼 '왜 움직였나'·AI 입력에서 빠졌다): …기부터·경기부양·경기부진·전기부품·기부채납은 기부 아님 · 기부·기부금은 그대로 · 봇·화면 같은 규칙", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  const line = (s) => s.split(/\r?\n/).find((l) => l.startsWith('const CSR_RE = '));
  assert.ok(line(srcJs) && line(srcJs).includes('기부(?![터양진품]|채납)'), '봇 규칙');
  assert.equal(line(appJs), line(srcJs), '봇·화면 같은 규칙');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-12-10T09:30:00+09:00'), sentiment: src.tagSentiment(title) });
  const pick = (titles, pct) => {
    const list = titles.map(it), a = src.pickReasonNews(list, pct, '20261210', kst, []), b = f.pickReasonNews(list, pct, '20261210', kst, []);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + titles.join(' / '));
    return a ? a.title : null;
  };
  for (const [t, pct] of [['“어닝쇼크 한화에어로, 실적 바닥 지나 4분기부터 반등할 것”', -3], ['삼성전기부터 소재·장비주까지…MLCC 테마 매수세 확산', 3], ['中 경기부양 기대에 가나 강세', 3],
    ['가나, 경기부진에 실적 부진', -3], ['가나, 전기부품 공장 증설', 3], ['가나, 기부채납 조건 개발 사업 승인', 3]]) assert.equal(pick([t], pct), t, '기부 아님 — 이유 그대로: ' + t);
  for (const t of ['삼성E&A, 삼성생명공익재단 등 4곳에 기부금 출연 결정', '현대차, ‘르르르’ 보행 안전 키링 500개 기부…“청각장애 인식 개선”', '가나, 이웃돕기 성금 1억 기부', "가나 '사랑의 기부' 행사"]) {
    assert.equal(pick([t, '가나 업황 점검'], 3), '가나 업황 점검', '기부는 이유 아님: ' + t);
  }
});
await test("자회사 공시 띄어 쓴 꼴(199차 — 12/10 공시 파일에 '주식소각결정(자회사의 주요경영사항)'처럼 띄어 쓴 제목 4건이 정정·자회사 공시 규칙(봇 dart.mjs·화면 app.js MINOR_DISC_RE · AI 입력 SUB_DISC_RE)에 안 걸려 그 회사 공시처럼 이유·새 소식에 쓰일 수 있었다)", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const mline = appJs.split(/\r?\n/).find((l) => l.startsWith('const MINOR_DISC_RE = '));
  const appRe = vm.runInNewContext(`${mline}\nMINOR_DISC_RE`, {});
  for (const [who, re] of [['봇', dartm.MINOR_DISC_RE], ['화면', appRe]]) {
    for (const t of ['주식소각결정(자회사의 주요경영사항)', '현금ㆍ현물배당을위한주주명부폐쇄(기준일)결정(자회사의 주요경영사항)', '영업정지(종속회사의 주요 경영사항)',
      '유상증자결정(종속회사의주요경영사항)', '타법인주식및출자증권취득결정(자회사의주요경영사항)', '[기재정정]단일판매ㆍ공급계약체결', '자기주식취득결과보고서']) assert.ok(re.test(t), `${who} — ${t}`);
    for (const t of ['단일판매ㆍ공급계약체결', '투자판단관련주요경영사항', '주요사항보고서(자기주식취득결정)', '현금ㆍ현물배당결정']) assert.ok(!re.test(t), `${who} 아님 — ${t}`);
  }
  assert.equal(appRe.source, dartm.MINOR_DISC_RE.source, '봇과 화면 같은 규칙');
  assert.equal(src.discForAi({ tag: '배당', title: '현금ㆍ현물배당을위한주주명부폐쇄(기준일)결정(자회사의 주요경영사항)' }), '[자회사 공시] 현금ㆍ현물배당을위한주주명부폐쇄(기준일)결정 — 이 회사가 아니라 자회사(종속회사)의 일');
  assert.equal(src.discForAi({ tag: '주요사항', title: '영업정지(종속회사의 주요 경영사항)' }), '[자회사 공시] 영업정지 — 이 회사가 아니라 자회사(종속회사)의 일');
  assert.ok(src.discForAi({ tag: '실적', title: '영업(잠정)실적(공정공시)' }).startsWith('[실적] '), '그 회사 공시는 그대로');
});
await test("새로 들어온 소식(198차, 봇 — sources.mjs newsFeed·feedTone · fetch.mjs feed.json — 12/10 사용자 '각 기업들을 클릭해서 보지않는 이상 실시간으로 새로 들어온 소식 중에 호재인 부분들을 확인하기 쉽지 않아..'): 기사마다 처음 들어온 시각 · 3시간치 들어온 순 · 목록에서 빠져도 남김 · 같은 기사는 하나로 · 옛 기사는 다시 안 들어옴 · 시세 말뿐인 호재는 호재 아님", async () => {
  const S = (label, keywords = []) => ({ label, keywords });
  // 호재·악재는 시세 말이 아닌 그쪽 낱말이 걸린 것만(12/10 새 기사 호재 190건 중 61건이 시세 말뿐)
  assert.deepEqual(src.feedTone(S('호재', ['수주'])), { tone: 'pos', kw: '수주' });
  assert.deepEqual(src.feedTone(S('호재', ['급등', '상승', '↑'])), { tone: 'px', kw: '' }, '시세 말뿐 — 호재 아님');
  assert.deepEqual(src.feedTone(S('호재', ['급등', '수주'])), { tone: 'pos', kw: '수주' }, '시세 말 뒤의 일의 낱말');
  assert.deepEqual(src.feedTone(S('호재', ['jumps', 'strong'])), { tone: 'pos', kw: 'strong' });
  assert.deepEqual(src.feedTone(S('호재', ['하락세 멈춰'])), { tone: 'px', kw: '' }, '방향 뒤집는 말도 시세');
  assert.deepEqual(src.feedTone(S('악재', ['소송'])), { tone: 'neg', kw: '소송' });
  assert.deepEqual(src.feedTone(S('악재', ['하락', '약세'])), { tone: 'px', kw: '' });
  assert.deepEqual(src.feedTone(S('악재', ['merger talks collapse'])), { tone: 'neg', kw: 'merger talks collapse' }, '거래 무산 꼴');
  assert.deepEqual(src.feedTone(S('악재', ['무배당'])), { tone: 'neg', kw: '무배당' }, '무배당(낱말 목록 밖의 악재 표시)');
  assert.deepEqual(src.feedTone(S('시세')), { tone: 'px', kw: '' });
  assert.deepEqual(src.feedTone(S('중립', ['수주', '하락'])), { tone: 'neu', kw: '' });
  assert.deepEqual(src.feedTone(null), { tone: 'neu', kw: '' });
  assert.equal(src.feedTone(src.tagSentiment('한화오션, 4724억 규모 LNG FSRU 1척 수주… 이틀 새 ‘3.7조’ 기록')).tone, 'pos');
  assert.equal(src.feedTone(src.tagSentiment('[특징주] 대한광통신, 12% 급등…신고가')).tone, 'px', '실제 태그 — 급등·신고가뿐');
  const now = T('2026-12-10T11:00:00+09:00'), H = 3600e3;
  const N = (title, pubMs, link, sent = S('중립')) => ({ title, source: '시험일보', pubMs, link, sentiment: sent });
  const A1 = N('한화오션, 4724억 규모 LNG FSRU 1척 수주', now - 20 * MIN, 'https://x/a', S('호재', ['수주']));
  const B1 = N('현대차그룹, 인도에 7억 달러 R&D 허브', now - 70 * MIN, 'https://x/b');
  const OLD = N('지난주 기사', now - 4 * H, 'https://x/old');
  const news1 = { '042660': { ok: true, items: [A1, OLD] }, '005380': { ok: true, items: [B1] } };
  const C3 = ['042660', '005380', '034020'];
  // 처음(feed.json 없음) — 기사 시각을 들어온 시각으로(모두 '방금'으로 보이지 않게) · 3시간 앞 기사는 안 넣음
  const f1 = src.newsFeed(news1, null, now, ['042660', '005380']);
  assert.deepEqual(f1.items.map((x) => [x.title, x.seen, x.codes.join()]), [[A1.title, A1.pubMs, '042660'], [B1.title, B1.pubMs, '005380']]);
  assert.deepEqual([f1.items[0].tone, f1.items[0].kw, f1.items[0].link, f1.items[0].source, f1.items[0].pubMs], ['pos', '수주', 'https://x/a', '시험일보', A1.pubMs]);
  // 5분 뒤 새 기사(90분 늦게 잡힘) — 들어온 시각 = 회차 시각이라 맨 위 · 직전 것은 그대로
  const now2 = now + 5 * MIN;
  const C1 = N('두산에너빌리티, 체코 원전 공급망 협력', now - 90 * MIN, 'https://x/c');
  const f2 = src.newsFeed({ ...news1, '034020': { ok: true, items: [C1] } }, f1, now2, C3);
  assert.deepEqual(f2.items.map((x) => [x.title, x.seen]), [[C1.title, now2], [A1.title, A1.pubMs], [B1.title, B1.pubMs]], '늦게 잡힌 기사도 들어온 순으로 맨 위');
  // 목록에서 빠져도 남김(출렁임) · 다시 들어와도 처음 시각
  const f3 = src.newsFeed({ '042660': { ok: true, items: [] }, '005380': { ok: true, items: [B1] } }, f2, now2 + 5 * MIN, C3);
  assert.ok(f3.items.some((x) => x.title === A1.title && x.seen === A1.pubMs) && f3.items.some((x) => x.title === C1.title && x.seen === now2), '목록에서 빠진 기사도 남음');
  const f4 = src.newsFeed(news1, f3, now2 + 10 * MIN, C3);
  assert.equal(f4.items.find((x) => x.title === A1.title).seen, A1.pubMs, '다시 들어와도 처음 시각');
  // 같은 주소면 제목이 바뀌어도 하나(제목은 처음 것)
  const f4b = src.newsFeed({ '042660': { ok: true, items: [{ ...A1, title: '한화오션, LNG FSRU 1척 4724억 수주(종합)' }] } }, f4, now2 + 11 * MIN, C3);
  assert.deepEqual(f4b.items.filter((x) => x.link === 'https://x/a').map((x) => [x.title, x.seen]), [[A1.title, A1.pubMs]], '같은 주소는 같은 기사');
  // 제목(띄어쓰기·부호 무시)이 같으면 주소가 달라도 하나 · 종목은 모음
  const A2 = N('한화오션 4724억 규모 LNG FSRU 1척 수주', now - 19 * MIN, 'https://google/a2', S('호재', ['수주']));
  const f5 = src.newsFeed({ '042660': { ok: true, items: [A1] }, '009540': { ok: true, items: [A2] } }, f4, now2 + 15 * MIN, [...C3, '009540']);
  const a5 = f5.items.filter((x) => /4724억/.test(x.title));
  assert.equal(a5.length, 1, '제목 같으면 하나'); assert.deepEqual(a5[0].codes, ['042660', '009540'], '종목은 모음');
  const E1 = N('삼성전자, HBM4 공급…엔비디아 인증 통과', now - 30 * MIN, 'https://x/e1'), E2 = N('삼성전자 HBM4 공급...엔비디아 인증 통과?', now - 29 * MIN, 'https://y/e2');
  const f5b = src.newsFeed({ '005930': { ok: true, items: [E1] }, '000660': { ok: true, items: [E2] } }, { items: [] }, now, ['005930', '000660']);
  assert.deepEqual(f5b.items.map((x) => [x.title, x.codes.join()]), [[E1.title, '005930,000660']], '말줄임(…·...)·물음표 차이도 같은 기사');
  // 줄인 제목('...') → 전체 제목이면 하나로 · 제목은 전체로 바꾸고 들어온 시각은 그대로 · 반대로 와도 하나
  const CUT = N('LG엔솔, 87시간 만에 전 세계 공장 재가동...', now - 10 * MIN, 'https://n.news.naver.com/mnews/article/015/0000000009');
  const f6 = src.newsFeed({ '373220': { ok: true, items: [CUT] } }, { items: [] }, now, ['373220']);
  assert.equal(f6.items[0].seen, now, '직전 파일이 있으면(비어도) 들어온 시각 = 회차 시각');
  const FULL = N('LG엔솔, 87시간 만에 전 세계 공장 재가동…"신뢰도 회복이 관건"', now - 10 * MIN, 'https://google/full', S('호재', ['수주']));
  const f7 = src.newsFeed({ '373220': { ok: true, items: [FULL] } }, f6, now + 5 * MIN, ['373220']);
  assert.equal(f7.items.length, 1, '줄인 제목과 전체 제목은 같은 기사');
  assert.deepEqual([f7.items[0].title, f7.items[0].seen, f7.items[0].link, f7.items[0].tone], [FULL.title, now, FULL.link, 'pos'], '전체 제목으로 · 들어온 시각 그대로');
  const f8 = src.newsFeed({ '373220': { ok: true, items: [CUT] } }, f7, now + 10 * MIN, ['373220']);
  assert.deepEqual(f8.items.map((x) => x.title), [FULL.title], '전체 제목 뒤에 줄인 제목이 와도 하나(제목은 전체 그대로)');
  // 3시간 지나면 지우고, 기사 시각이 3시간보다 앞인 것은 목록에 남아 있어도 다시 안 들어옴
  const f9 = src.newsFeed(news1, f4, now2 + 3 * H + MIN, C3);
  assert.equal(f9.items.length, 0, '3시간 지난 것은 지움 · 옛 기사는 다시 안 들어옴');
  // 시각이 한 시간 넘게 앞선 기사·제목·시각 없는 것은 안 넣음 · 빠진 종목의 기사는 지움
  const f10 = src.newsFeed({ '042660': { ok: true, items: [N('미래 기사', now + 2 * H, 'https://x/f'), { title: '', pubMs: now }, { title: '시각 없음', pubMs: null }, null] } }, null, now, ['042660']);
  assert.equal(f10.items.length, 0);
  const f11 = src.newsFeed({}, f2, now2 + MIN, ['042660', '005380']);
  assert.ok(f11.items.length === 2 && !f11.items.some((x) => x.codes.includes('034020')), '빠진 종목의 기사는 지움');
  // 들어온 순(같으면 기사 시각 늦은 것부터) · 300건까지 · 3시간
  const many = { '000660': { ok: true, items: Array.from({ length: 320 }, (_, i) => N(`기사 ${i}`, now - i * 30e3, `https://x/m${i}`)) } };
  const f12 = src.newsFeed(many, { items: [] }, now, ['000660']);
  assert.equal(f12.items.length, src.FEED_MAX); assert.equal(f12.items[0].title, '기사 0'); assert.equal(f12.items[299].title, '기사 299');
  assert.equal(src.FEED_MS, 3 * H); assert.equal(src.FEED_MAX, 300);
  // 기사 시각이 들어온 시각보다 뒤(시각이 앞선 기사)면 기사 시각 3시간까지 남김 — 들어온 시각만 보고 지우면 다음 회차에 '새 기사'로 다시 맨 위에 올라옴
  const FUT = N('시각이 50분 앞선 기사', now + 50 * MIN, 'https://x/fut');
  const g1 = src.newsFeed({ '042660': { ok: true, items: [FUT] } }, { items: [] }, now, ['042660']);
  const g2 = src.newsFeed({ '042660': { ok: true, items: [FUT] } }, g1, now + 3 * H + 5 * MIN, ['042660']);
  assert.deepEqual(g2.items.map((x) => [x.title, x.seen]), [[FUT.title, now]], '들어온 시각 그대로(새 기사로 다시 안 올라옴)');
  assert.equal(src.newsFeed({ ZZZ: { ok: true, items: [A1] } }, null, now, ['042660']).items.length, 0, '내 종목이 아닌 뉴스는 안 받음');
  // fetch.mjs — 직전 feed.json을 이어받아 바뀐 때만 씀 · 지문 목록에 feed.json
  const fetchJs = fs.readFileSync(new URL('./fetch.mjs', import.meta.url), 'utf8');
  assert.ok(fetchJs.includes('newsFeed(news, prevFeed, now, items.map((it) => it.code))') && fetchJs.includes("if (JSON.stringify(feed) !== JSON.stringify(prevFeed)) write('feed.json', feed);"), 'feed.json 쓰기');
  assert.ok(fetchJs.includes("newsFresh = await collect('news', '뉴스', 'news.json',") && fetchJs.includes('  if (newsFresh) {') && fetchJs.includes('    return good; // 새로 잘 받은 종목 수(198차'),'뉴스를 새로 받은 회차에만(다 실패한 회차는 그대로 — 전부 실패 시험)');
  assert.ok(util.MANIFEST_FILES.includes('feed.json'), '지문 목록');
});
await test("영어 'deal' — 그 회사가 맺은 거래가 아닌 꼴은 호재로 안 셈(198차, sources.mjs EN_DEAL_WEAK_RE — 'dead Tesla deal'·'reach deal on bill to regulate Amazon'이 호재였다 · 10/20~12/10 제목 18,650건 중 태그 바뀜 11건)", async () => {
  const L = (t) => src.tagSentiment(t).label;
  for (const t of ['Deutsche Bank sees a SpaceX stock win in the dead Tesla deal', 'Mamdani, NYC Council reach deal on bill to regulate Amazon delivery services: report (AMZN:NASDAQ)',
    'Super Micro Computer stock faces Nvidia deal blocks over China concerns', 'SPCX Stock $136.04: No Tesla Deal Yet, Lock-Up Ends Tuesday', "Tesla's Chair Just Said No SpaceX Deal Has Been Reached.",
    'NVIDIA Could Be the Deal of the Decade. Here’s Why', 'SpaceX’s New Stock Giveaway Sweetens the Deal on Trump Accounts', 'Deal Dispatch: Starbucks, CrowdStrike, John Deere, Eli Lilly - Amazon.com (NASDAQ:AMZN)',
    'Uber Co-Founder Travis Kalanick Pushes Back on Mellanox China Deal Claims']) assert.equal(L(t), '중립', t);
  for (const t of ['Amazon (AMZN) Signs Multi-Year Deal With Star Streamer Kai Cenat', 'OpenAI and Elon Musk’s SpaceX Strike a Surprise AI Coding Deal',
    'Microsoft, Intel expand ties with long-term Azure infrastructure deal (MSFT:NASDAQ)', 'TSMC signs a seven-year advanced packaging deal with Xintec']) assert.equal(L(t), '호재', t);
  assert.equal(L('Trump says no deal with China yet'), '악재', "'no deal'처럼 붙은 꼴은 예전처럼 무산(악재)");
});
await test("큰 소식 장중 3시간(198차, 12/10 사용자 '큰 소식도 바꿔줘' — sources.mjs themeDue · fetch.mjs): 국내 장중엔 직전 것이 3시간 지났고 그 뒤 새 기사가 있으면 몫을 2번까지 앞당겨 묶음(12/10 07:00·08:30 뒤 16시까지 그대로였다)", async () => {
  const kst = (s) => T(s + '+09:00'), at = kst('2026-12-10T08:30:00'), t = kst('2026-12-10T11:31:00'); // 목요일 장중 · 3시간 1분 지남
  assert.equal(src.themeDue({ at }, t, 0, 1, 3), true, '몫 0 · 앞당긴 몫 1 · 새 기사 3건');
  assert.equal(src.themeDue({ at }, t, 1, 2, 3), true);
  assert.equal(src.themeDue({ at }, t, 0, 0, 3), false, '앞당길 몫도 없음');
  assert.equal(src.themeDue({ at }, t, 0, 1, 0), false, '그 뒤 새 기사 없음');
  assert.equal(src.themeDue({ at }, kst('2026-12-10T11:29:00'), 0, 1, 3), false, '3시간 안');
  assert.equal(src.themeDue({ at: kst('2026-12-10T12:00:00') }, kst('2026-12-10T15:59:00'), 0, 1, 3), true, '16:00 전까지 장중');
  assert.equal(src.themeDue({ at: kst('2026-12-10T12:50:00') }, kst('2026-12-10T16:01:00'), 0, 1, 3), false, '16시 넘으면 장중 아님(그 뒤는 리셋 전 1시간 규칙)');
  assert.equal(src.themeDue({ at: kst('2026-12-12T08:00:00') }, kst('2026-12-12T11:30:00'), 0, 1, 3), false, '토요일');
  assert.equal(src.themeDue(null, t, 0, 1, 3), false, '직전 것이 없으면 몫 2번 규칙대로');
  assert.equal(src.THEME_SESSION_AHEAD, 2);
  const fetchJs = fs.readFileSync(new URL('./fetch.mjs', import.meta.url), 'utf8');
  assert.ok(fetchJs.includes('const early = themeAm(now) ? aiRoom(THEME_EARLY_AHEAD) : isKrSession(now) ? aiRoom(THEME_SESSION_AHEAD) : 0;'), '앞당길 몫 — 아침 밖의 국내 장중');
  assert.ok(fetchJs.includes('aiRoom() >= 2 ? 0 : !themeAm(now) && isKrSession(now) ? THEME_SESSION_AHEAD : THEME_EARLY_AHEAD'), 'AI 부를 때 앞당긴 몫');
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('국내 장중(평일 9시~16시)엔 3시간이 지나고 새 기사가 있으면 한도를 2번까지 앞당겨서라도 묶어요'), '설명서');
});
await test("새로 들어온 소식(198차, 화면 — app.js feedRows·feedHtml·renderFeed · index.html · style.css · help.html): 시장 칸 아래 · 처음엔 호재 · 전체·악재·공시로 바꾸기(이 기기에 기억) · PC 7줄·휴대폰 5줄 · 들어온 시각(30분 안 진하게) · 늦게 잡힌 기사엔 기사 시각 · 종목 이름 → 카드", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const HD = '// ---------- 새로 들어온 소식(198차) ----------', ED = '// ---------- 새 공시·단독(153차) ----------';
  assert.ok(appJs.includes(HD) && appJs.includes(ED) && appJs.indexOf(HD) < appJs.indexOf(ED), '구역');
  const block = appJs.slice(appJs.indexOf(HD), appJs.indexOf(ED));
  const mline = appJs.split(/\r?\n/).find((l) => l.startsWith('const MINOR_DISC_RE = '));
  const ctx = { state: {}, localStorage: { getItem: () => null, setItem: () => {} }, $: () => null,
    esc: (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    srcName: (s) => String(s ?? '').trim().replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, ''), safeUrl: (u) => (/^https?:\/\//i.test(String(u ?? '')) ? String(u) : '#'),
    newsTime: (it) => new Date(it.pubMs + 9 * 3600e3).toISOString().slice(11, 16), isNarrow: () => false, goToCard: () => {},
    MINOR_DISC_RE: vm.runInNewContext(`${mline}\nMINOR_DISC_RE`, {}) }; // 그 줄 끝에 주석이 있어 줄을 바꿔 이음
  const f = vm.runInNewContext(`${block}; ({ feedRows, feedHtml, renderFeed, FEED_TABS, FEED_TAB_KEY, FEED_WIN_MS, FEED_SHOW, FEED_SHOW_NARROW })`, ctx);
  assert.deepEqual([f.FEED_TAB_KEY, f.FEED_WIN_MS, f.FEED_SHOW, f.FEED_SHOW_NARROW, f.FEED_TABS.map((x) => x.join(':')).join()], ['stockdash.feedTab', 3 * 3600e3, 7, 5, 'pos:호재,all:전체,neg:악재,dis:공시']);
  const now = T('2026-12-10T11:00:00+09:00');
  const names = new Map([['042660', '한화오션'], ['005380', '현대차'], ['000720', '현대건설']]);
  const feed = { items: [
    { codes: ['042660'], title: '한화오션, 4724억 규모 LNG FSRU 1척 수주', source: 'https://www.chosunbiz.com/', link: 'https://x/a', pubMs: now - 10 * MIN, seen: now - 5 * MIN, tone: 'pos', kw: '수주' },
    { codes: ['005380', 'GONE'], title: '현대차그룹, 인도에 7억 달러 R&D 허브', source: '서울경제', link: 'https://x/b', pubMs: now - 100 * MIN, seen: now - 40 * MIN, tone: 'neu', kw: '' },
    { codes: ['GONE'], title: '빠진 종목 기사', link: 'https://x/g', pubMs: now - 10 * MIN, seen: now - 10 * MIN, tone: 'pos', kw: '수주' },
    { codes: ['000720'], title: '현대건설, 소송 패소', link: 'javascript:alert(1)', pubMs: now - 60 * MIN, seen: now - 60 * MIN, tone: 'neg', kw: '소송' },
    { codes: ['042660'], title: '3시간 넘은 기사', link: 'https://x/o', pubMs: now - 200 * MIN, seen: now - 181 * MIN, tone: 'pos', kw: '수주' },
    { codes: ['042660'], title: '시세 말뿐', link: 'https://x/p', pubMs: now - 20 * MIN, seen: now - 20 * MIN, tone: 'px', kw: '' },
  ] };
  const disc = { '000720': { items: [
    { title: '단일판매ㆍ공급계약체결', no: '20261210000001', key: 'supply', seen: now - 2 * MIN },
    { title: '[기재정정]단일판매ㆍ공급계약체결', no: '20261210000002', key: 'supply', seen: now - 3 * MIN },
    { title: '임원ㆍ주요주주특정증권등소유상황보고서', no: '20261210000003', seen: now - 4 * MIN },
    { title: '단일판매ㆍ공급계약체결', no: '20261210000001', key: 'supply', seen: now - 2 * MIN },
  ] }, GONE: { items: [{ title: '유상증자결정', no: '9', key: 'x', seen: now - MIN }] } };
  const rows = f.feedRows(feed, disc, names, now);
  assert.deepEqual(Array.from(rows, (r) => [r.kind, r.t, r.codes.join()]), [['dis', '단일판매ㆍ공급계약체결', '000720'], ['pos', feed.items[0].title, '042660'], ['neu', '시세 말뿐', '042660'], ['neu', feed.items[1].title, '005380'], ['neg', '현대건설, 소송 패소', '000720']],
    '들어온 순 · 3시간 · 지금 내 종목만 · 주요 공시만(정정·같은 번호 뺌) · 시세 말뿐은 호재 아님');
  const html = f.feedHtml(rows, names, 'pos', false, false, now);
  assert.ok(html.includes('<h2 id="feedTitle">새로 들어온 소식</h2>') && html.includes('내 종목 전체 · 최근 3시간 · 들어온 순'));
  assert.ok(html.includes('data-feed-tab="pos" aria-pressed="true">호재 1</button>') && html.includes('data-feed-tab="all" aria-pressed="false">전체 5</button>')
    && html.includes('data-feed-tab="neg" aria-pressed="false">악재 1</button>') && html.includes('data-feed-tab="dis" aria-pressed="false">공시 1</button>'), '단추와 건수');
  assert.equal((html.match(/class="fd-row/g) || []).length, 1, '호재만');
  assert.ok(html.includes('<li class="fd-row fresh"><span class="fd-tm">10:55</span>') && html.includes('<span class="fd-tg up-c">호재 · 수주</span>'), '들어온 시각 · 30분 안 진하게 · 호재 낱말');
  assert.ok(html.includes('<button type="button" class="th-code" data-code="042660">한화오션</button>') && html.includes('<span class="nsrc">chosunbiz.com</span>') && html.includes('title="한화오션, 4724억 규모 LNG FSRU 1척 수주"'));
  const all = f.feedHtml(rows, names, 'all', false, false, now);
  assert.equal((all.match(/class="fd-row/g) || []).length, 5);
  assert.ok(all.includes('<span class="fd-tg dis">공시</span>') && all.includes('href="https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261210000001"') && all.includes('<span class="fd-tg down-c">악재 · 소송</span>'));
  assert.ok(all.includes('<span class="fd-late">기사 09:20</span>'), '들어온 시각보다 30분 넘게 앞선 기사 시각');
  assert.ok(!all.includes('기사 10:50'), '5분 늦은 기사는 안 붙임');
  assert.ok(all.includes('href="#"') && !all.includes('javascript:'), '이상한 주소는 막음');
  assert.ok(!all.includes('data-feed-more'), '7줄 이하면 더 보기 없음');
  const big = Array.from({ length: 9 }, (_, i) => ({ kind: 'pos', ms: now - i * MIN, pub: now - i * MIN, codes: ['042660'], t: `기사 ${i}`, link: 'https://x/' + i, src: 's', kw: '수주' }));
  const pc = f.feedHtml(big, names, 'pos', false, false, now), ph = f.feedHtml(big, names, 'pos', false, true, now), op = f.feedHtml(big, names, 'pos', true, true, now);
  assert.equal((pc.match(/class="fd-row/g) || []).length, 7); assert.ok(pc.includes('data-feed-more="1">더 보기(2건)</button>'), 'PC 7줄');
  assert.equal((ph.match(/class="fd-row/g) || []).length, 5); assert.ok(ph.includes('data-feed-more="1">더 보기(4건)</button>'), '휴대폰 5줄');
  assert.equal((op.match(/class="fd-row/g) || []).length, 9); assert.ok(op.includes('data-feed-more="1">접기</button>'), '펼치면 모두');
  assert.ok(f.feedHtml([], names, 'pos', false, false, now).includes('<p class="fd-none muted">최근 3시간 동안 호재로 표시된 새 기사가 없어요.</p>'));
  assert.ok(f.feedHtml([], names, 'dis', false, false, now).includes('새로 올라온 주요 공시가 없어요') && f.feedHtml([], names, 'all', false, false, now).includes('새로 들어온 소식이 없어요'));
  const two = f.feedHtml([{ kind: 'neu', ms: now - 50 * MIN, pub: now - 50 * MIN, codes: ['042660', '005380'], t: '같은 기사', link: 'https://x', src: '', kw: '' }], names, 'all', false, false, now);
  assert.ok(two.includes('data-code="042660">한화오션</button><span class="muted">·</span><button type="button" class="th-code" data-code="005380">현대차</button>') && !two.includes('fd-row fresh'), '여러 종목 한 줄 · 30분 지나면 보통');
  // 고른 단추 기억 — 맞는 값일 때만
  const restore = (saved) => { const c = { ...ctx, state: {}, localStorage: { getItem: (k) => (k === 'stockdash.feedTab' ? saved : null), setItem: () => {} } }; vm.runInNewContext(block, c); return c.state.feedTab; };
  assert.equal(restore('neg'), 'neg'); assert.equal(restore('xx'), undefined); assert.equal(restore(null), undefined);
  // renderFeed — feed.json이 아직 없으면 숨김 · 처음엔 호재 · 누르기는 처음 그릴 때 한 번 붙임(불러올 때 도는 코드 없음 — 이 구역을 잘라 돌리는 예전 시험들)
  const clicks = [], saved = [], went = [];
  const el = { hidden: false, innerHTML: '', addEventListener: (type, fn) => clicks.push([type, fn]) };
  const c2 = { ...ctx, state: {}, $: (s) => (s === '#feed' ? el : null), goToCard: (c) => went.push(c), localStorage: { getItem: () => null, setItem: (k, v) => saved.push([k, v]) } };
  const g = vm.runInNewContext(`${block}; ({ renderFeed })`, c2);
  assert.equal(clicks.length, 0, '불러올 때는 아무것도 안 붙임');
  g.renderFeed(now); assert.equal(el.hidden, true, 'feed.json이 아직 없으면 숨김');
  c2.state.feed = feed; c2.state.disc = disc; c2.state.data = { quotes: [{ code: '042660', name: '한화오션' }, { code: '005380', name: '현대차' }, { code: '000720', name: '현대건설' }] };
  g.renderFeed(now); assert.equal(el.hidden, false); assert.ok(el.innerHTML.includes('aria-pressed="true">호재 1</button>'), '처음엔 호재');
  c2.state.feedTab = 'all'; g.renderFeed(now); assert.equal((el.innerHTML.match(/class="fd-row/g) || []).length, 5, '고른 단추대로');
  assert.equal(clicks.length, 1, '누르기는 한 번만 붙임'); assert.equal(clicks[0][0], 'click');
  const on = clicks[0][1], ev = (sel, dataset) => ({ target: { closest: (s) => (s === sel ? { dataset } : null) } });
  c2.state.feedOpen = true; on(ev('[data-feed-tab]', { feedTab: 'neg' }));
  assert.deepEqual([c2.state.feedTab, c2.state.feedOpen, JSON.stringify(saved)], ['neg', false, '[["stockdash.feedTab","neg"]]'], '단추 — 고르고 이 기기에 기억 · 펼침 닫음');
  assert.ok(el.innerHTML.includes('data-feed-tab="neg" aria-pressed="true">'), '다시 그림');
  on(ev('[data-feed-more]', {})); assert.equal(c2.state.feedOpen, true, '더 보기'); on(ev('[data-feed-more]', {})); assert.equal(c2.state.feedOpen, false, '접기');
  on(ev('[data-code]', { code: '042660' })); assert.deepEqual(went, ['042660'], '종목 이름 → 그 카드로');
  assert.ok(!/fetch\(|XMLHttpRequest|sendBeacon|WebSocket/.test(block), '네트워크로 보내지 않음');
  assert.ok(appJs.includes("loadData('feed.json', true).catch(() => null)") && appJs.includes('if (feed && Array.isArray(feed.items)) state.feed = feed;') && appJs.includes('try { renderFeed(); } catch (e)'), '받기·그리기');
  const idx = fs.readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8');
  const iM = idx.indexOf('<section class="market panel"'), iF = idx.indexOf('<section class="feed panel" id="feed" aria-labelledby="feedTitle" hidden></section>'), iB = idx.indexOf('<section class="board panel" id="board"');
  assert.ok(iM >= 0 && iF > iM && iB > iF, '시장 칸과 한눈에 사이 · 처음엔 숨김');
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8');
  assert.ok(css.includes('.feed[hidden] { display: none; }') && css.includes('.fd-row.fresh .fd-tm { color: var(--text); font-weight: 700; }')
    && /@media \(max-width: 720px\) \{\s*\.feed \{ padding: 12px 14px 8px; \}[\s\S]*?\.fd-tt \{ grid-column: 2; white-space: normal;/.test(css), '스타일 — 휴대폰은 제목 두 줄');
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('{lab:"새로 들어온 소식"') && help.includes('<div class="h">새로 들어온 소식</div>') && help.includes('주가가 움직였다는 말만 걸린 기사는 빼요'), '설명서');
});
await test('매도가 계산기(197차, app.js·index.html·help.html — 12/10 사용자 \'매수할 때 금액에서 3%+나무증권 수수료 값까지 포함해서 매도 가격이 얼마인지\'): 매도 주문가 = 매수가 × (1 + 목표 + 수수료) ÷ (1 − 수수료 − 거래세)를 주식 호가 단위로 올림 · 그 값은 목표 이상이고 한 호가 아래는 목표 미만 · 목표·수수료·거래세만 이 브라우저에 기억', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const H = '// ---------- 매도가 계산기(197차) ----------', E = "const _calcPop = $('#calcPop')";
  assert.ok(appJs.includes(H) && appJs.includes(E), '계산기 구역');
  const block = appJs.slice(appJs.indexOf(H), appJs.indexOf(E));
  const f = vm.runInNewContext(`${block}; ({ calcTick, calcUp, calcSell, calcNum, calcParse, calcView, calcShow, calcWon, calcPct, CALC_KEY, CALC_DEF, CALC_LIM })`, {});
  // 호가 단위 — 경계마다(유가증권·코스닥 같음)
  const T = [[1, 1], [1999, 1], [2000, 5], [4999, 5], [5000, 10], [19999, 10], [20000, 50], [49999, 50], [50000, 100], [199999, 100], [200000, 500], [499999, 500], [500000, 1000], [2000000, 1000]];
  for (const [p, t] of T) assert.equal(f.calcTick(p), t, `${p}원 호가 ${t}원`);
  // 올림 — 끝자리 오차는 정리, 경계를 넘으면 다음 묶음 값(그 값도 그 묶음의 호가 배수)
  assert.equal(f.calcUp(54000), 54000); assert.equal(f.calcUp(53999.9999999999), 54000); assert.equal(f.calcUp(54000.0000000001), 54000, '오차로 한 호가 더 올리지 않음');
  assert.equal(f.calcUp(53988), 54000); assert.equal(f.calcUp(54000.5), 54100); assert.equal(f.calcUp(1999.2), 2000); assert.equal(f.calcUp(4997), 5000); assert.equal(f.calcUp(19995), 20000); assert.equal(f.calcUp(1234.01), 1235);
  // 사용자 예 — 매수가 52,300원·목표 3%·수수료 0.01%(살 때·팔 때)·거래세 0.20%·100주
  const k = f.calcSell(52300, 0.03, 0.0001, 0.002, 100);
  assert.equal(k.sell, 54000, '매도 주문가 54,000원'); assert.equal(Math.round(k.exact), 53988, '정확히는 53,988원'); assert.equal(k.tick, 100);
  assert.equal(k.be, 52500, '본전 52,500원'); assert.equal(Math.round(k.total), 158137, '순이익 158,137원'); assert.equal(k.pct.toFixed(2), '3.02');
  assert.equal(Math.round(k.per), 1581, '1주 순이익 = 매도가 × (1 − 수수료 − 거래세) − 매수가 × (1 + 수수료)');
  const k0 = f.calcSell(52300, 0.03, 0, 0.002, null);
  assert.equal(k0.sell, 54000); assert.equal(Math.round(k0.exact), 53977, '수수료 0이면 정확히는 53,977원'); assert.equal(k0.total, null, '수량 없으면 합계 없음'); assert.equal(Math.round(k0.per), 1592);
  assert.equal(f.calcSell(10000, 0.03, 0.0001, 0.002).sell, 10330, '1만 원 → 10,330원(정확히는 10,323원 · 10원 단위)');
  assert.equal(f.calcSell(1500, 0.03, 0.0001, 0.002).sell, 1549, '2천 원 미만은 1원 단위');
  assert.equal(f.calcSell(52300, 0, 0.0001, 0.002).sell, f.calcSell(52300, 0, 0.0001, 0.002).be, '목표 0%면 본전과 같음');
  assert.equal(f.calcSell(10000, 0.03, 0.001, 0.002).be, 10050, '본전 = 매수가 × (1 + 수수료) ÷ (1 − 수수료 − 거래세)를 올림(살 때 수수료 빼면 10,040원)');
  // 여러 값에서 — 그 값에 팔면 목표 이상, 한 호가 아래면 목표 미만(올림이 최소)
  for (const c of [0, 0.0001, 0.00015, 0.0036396 / 100]) for (const t of [0.002, 0.0023, 0]) for (const r of [0.03, 0.02, 0.005, 0, -0.02]) for (let B = 700; B < 2.5e6; B = Math.round(B * 1.37 + 3)) {
    const x = f.calcSell(B, r, c, t);
    const net = (p) => p * (1 - c - t) - B * (1 + c);
    assert.ok(net(x.sell) >= r * B - 1e-3, `${B}원 r=${r} c=${c} t=${t}: ${x.sell}원에 팔면 목표 이상`);
    const prev = x.sell - f.calcTick(x.sell - 1);
    assert.ok(net(prev) < r * B, `${B}원 r=${r}: 한 호가 아래(${prev}원)는 목표 미만`);
    assert.equal(x.sell % f.calcTick(x.sell - 1) === 0 || x.sell % f.calcTick(x.sell) === 0, true, `${x.sell}원은 호가 배수`);
    assert.equal(x.be, f.calcSell(B, 0, c, t).sell, `${B}원: 본전은 목표 0%의 주문가`);
  }
  // 못 하는 값
  assert.equal(f.calcSell(0, 0.03, 0.0001, 0.002), null); assert.equal(f.calcSell(52300, 0.03, 0.6, 0.5), null, '수수료+거래세 100% 이상'); assert.equal(f.calcSell(52300, -1, 0, 0), null);
  // 넣은 글
  const L = f.CALC_LIM;
  assert.equal(f.calcNum('52,300원', L.B, true), 52300); assert.equal(f.calcNum(' 52300 ', L.B, true), 52300); assert.equal(f.calcNum('', L.B, true), null);
  assert.ok(Number.isNaN(f.calcNum('abc', L.B, true))); assert.ok(Number.isNaN(f.calcNum('0', L.B, true)), '매수가 0은 안 됨'); assert.ok(Number.isNaN(f.calcNum('-5', L.B, true)));
  assert.equal(f.calcNum('0', L.c), 0, '수수료 0은 됨(무료 이벤트)'); assert.equal(f.calcNum('3%', L.r), 3); assert.equal(f.calcNum('-2', L.r), -2, '목표는 마이너스도'); assert.ok(Number.isNaN(f.calcNum('1.5', L.c)), '수수료 1% 넘으면 안 됨'); assert.ok(Number.isNaN(f.calcNum('101', L.r)));
  // 기억 — 깨졌거나 범위 밖이면 그 값만 기본값
  assert.equal(f.CALC_KEY, 'stockdash.calc'); assert.deepEqual({ ...f.CALC_DEF }, { r: 3, c: 0.01, t: 0.2 });
  assert.deepEqual({ ...f.calcParse('{"r":2.5,"c":0,"t":0.23}') }, { r: 2.5, c: 0, t: 0.23 });
  assert.deepEqual({ ...f.calcParse('깨짐') }, { r: 3, c: 0.01, t: 0.2 }); assert.deepEqual({ ...f.calcParse(null) }, { r: 3, c: 0.01, t: 0.2 });
  assert.deepEqual({ ...f.calcParse('{"r":3,"c":5,"t":"0.2"}') }, { r: 3, c: 0.01, t: 0.2 }, '범위 밖·글자는 기본값');
  assert.equal(f.calcShow('t', 0.2), '0.20'); assert.equal(f.calcShow('c', 0.01), '0.01'); assert.equal(f.calcShow('c', 0.0140527), '0.0140527'); assert.equal(f.calcShow('c', 0), '0.00'); assert.equal(f.calcShow('r', 3), '3');
  // 칸 글
  const v0 = f.calcView({ B: '', q: '', r: '3', c: '0.01', t: '0.20' });
  assert.deepEqual([...v0.bad], []); assert.match(v0.html, /매수가를 넣으면/);
  const v1 = f.calcView({ B: '52,300', q: '', r: '3', c: '0.01', t: '0.20' });
  assert.match(v1.html, /매도 주문가<\/span><b>54,000원<\/b>/); assert.match(v1.html, /1주 \+1,581원 \(\+3\.02%\)/); assert.match(v1.html, /본전 52,500원/); assert.match(v1.html, /정확히는 53,988원 → 호가 100원 단위로 올림/); assert.match(v1.html, /class="up-c"/);
  const v2 = f.calcView({ B: '52300', q: '100', r: '3', c: '0.01', t: '0.20' });
  assert.match(v2.html, /\+158,137원 \(\+3\.02%\)/);
  const v3 = f.calcView({ B: '52300', q: '', r: '-2', c: '0.01', t: '0.20' });
  assert.match(v3.html, /class="down-c"/, '손실 목표는 파랑'); assert.match(v3.html, /1주 -1,0\d\d원 \(-1\.\d\d%\)/);
  assert.deepEqual([...f.calcView({ B: '52300', q: '', r: '3', c: 'abc', t: '0.20' }).bad], ['c']); assert.deepEqual([...f.calcView({ B: '52300', q: 'x', r: '', c: '0.01', t: '0.20' }).bad], ['q', 'r']);
  assert.equal(f.calcWon(-1234.4), '-1,234원'); assert.equal(f.calcWon(1234.6, true), '+1,235원'); assert.equal(f.calcWon(0.2, true), '0원'); assert.equal(f.calcPct(-0.004), '-0.00%');
  // 개인 값은 밖으로 안 나감 — 계산기 구역에 네트워크 호출 없음 · 기억은 목표·수수료·거래세만
  const all = appJs.slice(appJs.indexOf(H), appJs.indexOf('// ---------- 화면 테마'));
  assert.ok(!/fetch\(|XMLHttpRequest|sendBeacon|WebSocket/.test(all), '계산기에 네트워크 호출 없음');
  assert.ok(all.includes('localStorage.setItem(CALC_KEY, JSON.stringify({ r, c, t }))'), '목표·수수료·거래세만 저장');
  assert.ok(!/setItem\([^)]*calcB|setItem\([^)]*\bB\b/.test(all), '매수가는 저장 안 함');
  assert.ok(all.includes("if (e.key === 'Escape')") && all.includes("_calcBtn.setAttribute('aria-expanded', String(open))"), 'Esc로 닫기 · 버튼 상태');
  // 화면 — 맨 위 바 '계산기' 버튼(일정 앞) · 처음엔 닫힌 칸 · 아이콘 · 설명서
  const html = fs.readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8');
  const ctl = html.slice(html.indexOf('<div class="controls">'), html.indexOf('</header>'));
  assert.ok(ctl.indexOf('id="calcBtn"') > 0 && ctl.indexOf('id="calcBtn"') < ctl.indexOf('href="./calendar.html"'), '계산기 버튼은 맨 위 바 일정 앞');
  assert.match(html, /<div id="calcPop" class="calc-pop" role="dialog" aria-label="매도가 계산기" hidden>/); assert.match(html, /<symbol id="i-calc" /);
  for (const id of ['calcB', 'calcR', 'calcQ', 'calcC', 'calcT', 'calcOut', 'calcClose']) assert.ok(html.includes(`id="${id}"`), id);
  assert.ok(html.indexOf('id="calcPop"') < html.indexOf('</header>'), '칸은 상단바 안(화면을 내려도 보임)');
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8');
  assert.ok(css.includes('.calc-pop[hidden] { display: none; }') && css.includes('.topbar-in { position: relative; }'), '닫힘·위치');
  assert.ok(css.includes('.calc-pop { left: 8px; right: 8px; width: auto; }'), '휴대폰에선 좌우 8px 안에');
  assert.ok(css.includes('.controls .icon-btn { min-width: 28px; }'), '버튼이 하나 늘어도 390px 폭에서 제목이 안 잘리게');
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('<a href="#s12">매도가 계산기</a>') && help.includes('{id:"s12", title:"⑫ 매도가 계산기'), '설명서 목차·장');
  assert.ok(help.includes('정확히는 53,988원 → 54,000원') && help.includes('2026년 코스피 거래세 0.05%+농어촌특별세 0.15%, 코스닥 0.20%'), '설명서 예·세율');
});

await test('개장 전 시장 대비·지수(196차, app.js): 국내 종목이 개장 전(어제 종가 0%)이면 카드 시장 대비 줄 없음 · 그 시장 머리 지수는 예상 지수만(8시 직후 몇 분의 어제 마감 지수 -1.27%·8시 55분 전 0%는 안 보임) · 장중 종목이 섞이면·종목도 마감이면·미국 종목은 그대로', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ benchOf, vsMarket })`, {});
  const J = (x) => JSON.parse(JSON.stringify(x));
  const pre = { ok: true, market: 'KR', exch: 'KOSPI', marketStatus: 'PREOPEN', volume: null, changePct: 0, price: 100000 };
  const open = { ...pre, marketStatus: 'OPEN', volume: 1200, changePct: 3.2 };
  const ksClose = { symbol: '^KS11', name: '코스피', changePct: -1.27, marketStatus: 'CLOSE' }, kqClose = { symbol: '^KQ11', name: '코스닥', changePct: -0.67, marketStatus: 'CLOSE' };
  const ksZero = { ...ksClose, changePct: 0, marketStatus: 'PREOPEN' }, ksExp = { ...ksClose, changePct: 2.76, marketStatus: 'PREOPEN' }, ksOpen = { ...ksClose, changePct: 1.2, marketStatus: 'OPEN' };
  // 12/10 08:02 — 종목은 개장 전(넥스트레이드 프리마켓), 네이버 지수는 아직 어제 마감
  assert.equal(f.vsMarket(pre, [ksClose, kqClose]), null, '카드 시장 대비 없음(코스피 -1.27% 대비 +1.27%p였다)');
  assert.equal(f.vsMarket(pre, [ksZero]), null, '08:05 뒤 0% 지수와도 비교 안 함(+0.00% 대비 +0.00%p였다)');
  assert.deepEqual(J(f.benchOf('KR', [ksClose, kqClose], [pre, pre])), [], '머리 지수 없음 — 어제 마감 등락이 개장 전 옆에 안 보임');
  assert.deepEqual(J(f.benchOf('KR', [ksZero], [pre])), [], '8시 55분 전 0%도 안 보임');
  assert.deepEqual(J(f.benchOf('KR', [ksExp, kqClose], [pre])), [{ name: '코스피', pct: 2.76, exp: true }], '예상 지수는 보임');
  // 장중 종목이 섞이면(9시 첫 체결 무렵) 개장 전으로 보지 않음 · 종목도 마감인 어제 마감 화면(07:58 — 정규장 마감 · 12/9 15:30)·묶음을 안 넘긴 부름은 그대로
  assert.deepEqual(J(f.benchOf('KR', [ksOpen], [open, pre])), [{ name: '코스피', pct: 1.2 }], '장중 종목 있음');
  assert.deepEqual(J(f.benchOf('KR', [ksClose], [{ ...pre, marketStatus: 'CLOSE' }])), [{ name: '코스피', pct: -1.27 }], '종목도 마감');
  assert.deepEqual(J(f.benchOf('KR', [ksClose])), [{ name: '코스피', pct: -1.27 }], '묶음 없음');
  assert.equal(f.vsMarket(open, [ksOpen]).diff, 2, '장중 종목은 비교');
  assert.deepEqual(J(f.benchOf('US', [{ symbol: '^GSPC', changePct: 0.01, marketStatus: 'CLOSE' }], [{ ok: true, market: 'US', exch: 'NYSE', marketStatus: 'PREOPEN', changePct: 0 }])), [{ name: 'S&P 500', pct: 0.01 }], '미국 종목은 개장 전 판단 안 함(국내만)');
  assert.ok(appJs.includes('bench = benchOf(g.key, state.market?.indices, valid)'), '한눈에 시장 머리에 그 시장 종목을 넘김');
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('9시 개장 전이거나 아직 첫 체결 전이면(값이 어제 종가 그대로) 이 줄이 없어요') && help.includes('8시 55분부터 ‘예상’이 붙은 예상 지수만'), '설명서');
});
await test('시장 대비(app.js): 국내 코스피·코스닥 · 미국 나스닥 상장은 나스닥 · 그 밖은 S&P 500 · 시장 따라(같은 방향·1%p 안쪽·지수 1% 이상) · 모르면 비교 안 함', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ vsMarket })`, {});
  const idx = [{ symbol: '^KS11', changePct: -1.97 }, { symbol: '^KQ11', changePct: -1.85 }, { symbol: '^GSPC', changePct: 0.58 }, { symbol: '^IXIC', changePct: 1.05 }];
  const v = (q) => { const r = f.vsMarket({ ok: true, ...q }, idx); return r ? JSON.parse(JSON.stringify(r)) : null; };
  assert.deepEqual(v({ market: 'KR', exch: 'KOSPI', changePct: -2.5 }), { sym: '^KS11', name: '코스피', pct: -1.97, diff: -0.53, same: true, follows: true, within: true });
  assert.deepEqual(v({ market: 'KR', exch: 'KOSDAQ', changePct: 3 }), { sym: '^KQ11', name: '코스닥', pct: -1.85, diff: 4.85, same: false, follows: false, within: false });
  assert.deepEqual(v({ market: 'US', exch: 'NASDAQ', changePct: 2.54 }), { sym: '^IXIC', name: '나스닥', pct: 1.05, diff: 1.49, same: true, follows: false, within: false }, '1%p 넘게 차이(같은 방향 — same, 99차)');
  assert.equal(v({ market: 'US', exch: 'NYSE', changePct: 0.9 }).follows, false, '지수가 1% 안 움직인 날은 시장 따라 아님');
  assert.equal(v({ market: 'US', exch: 'NYSE', changePct: 0.9 }).name, 'S&P 500');
  assert.equal(v({ market: 'US', exch: 'NASDAQ ETF', changePct: 1 }).name, '나스닥');
  assert.equal(v({ market: 'KR', exch: 'KOSPI', changePct: 2.5 }).follows, false, '반대 방향');
  assert.equal(v({ market: 'KR', changePct: -2.5 }), null, '상장 시장을 모르면 비교 안 함');
  assert.equal(f.vsMarket({ ok: false, market: 'KR', exch: 'KOSPI', changePct: -2 }, idx), null);
  assert.equal(f.vsMarket({ ok: true, market: 'KR', exch: 'KOSPI', changePct: -2 }, [{ symbol: '^KQ11', changePct: -1 }]), null, '그 지수가 없으면 비교 안 함');
});
await test('이유(31차): 시장보다 덜 움직인 종목도 방향 모를 기사뿐이면 시장 흐름("왜 움직였나" 이유 칸 whyCell) · 시장 따라 표시는 1%p 안쪽만 · 사회공헌 기사는 이유에서 뺌(봇·화면 같음) · 영어 활용형 방향 낱말', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const fmt = appJs.slice(appJs.indexOf('function fmtPct('), appJs.indexOf('function dirClass('));
  const escFn = appJs.slice(appJs.indexOf('function esc('), appJs.indexOf('\n', appJs.indexOf('function esc(')));
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd };
  const f = vm.runInNewContext(fmt + '\n' + escFn + '\n' + block + '\n' + why + '; ({ whyCell, vsMarket, pickReasonNews })', ctx);
  const idx = [{ symbol: '^KS11', changePct: -6.19 }];
  const q = (pct) => ({ code: 'B', name: 'HD건설기계', market: 'KR', exch: 'KOSPI', ok: true, changePct: pct, asOf: new Date().toISOString() });
  const cell = (pct) => f.whyCell(q(pct), f.vsMarket(q(pct), idx));
  const news = (title, pubMs = Date.now() - 600e3) => { ctx.state.news.B = { items: title ? [{ title, pubMs }] : [] }; };
  // 실제 11/06 HD건설기계 -3.98%(코스피 -6.19%) — '김장 김치 2500박스 이웃에 전달'이 이유로 붙었다
  news('HD건설기계·HD현대사이트솔루션, 김장 김치 2500박스 이웃에 전달');
  assert.ok(cell(-3.98).includes('코스피 -6.19% 흐름 — 종목만의 이유 기사 없음') && !cell(-3.98).includes('시장 따라'), cell(-3.98));
  news('HD건설기계, 굴착기 신모델 공개');
  assert.ok(cell(-3.98).includes('흐름 — 종목만의 이유 기사 없음'), '시장보다 덜 움직였는데 방향 모를 기사 → 시장 흐름');
  assert.ok(cell(-7.5).includes('굴착기 신모델 공개'), '시장보다 1%p 넘게 더 움직였으면 그대로');
  news('HD건설기계, 수요 둔화 우려에 하락');
  assert.ok(cell(-3.98).includes('HD건설기계, 수요 둔화 우려에 하락'), '같은 방향 기사는 그대로');
  news('');
  assert.ok(cell(-3.98).includes('흐름 — 종목만의 이유 기사 없음'), '이유가 없어도 시장보다 덜 움직였으면 시장 흐름');
  assert.ok(cell(-7.5).includes('코스피 -6.19%보다 1.31%p 더 하락 — 종목만의 이유 기사 없음(AI 대기)'), '더 움직였는데 이유 없음 → 시장보다 더 움직인 폭(99차): ' + cell(-7.5));
  assert.ok(cell(-6.5).startsWith('<span class="src mkt"') && cell(-6.5).includes('시장 따라'), "1%p 안쪽이면 '시장 따라' 표시");
  // 지난 기사 날짜(30차)는 이유 칸에
  const y = Date.now() - 86400e3 - 600e3, kd = new Date(y + 9 * 3600e3);
  news('HD건설기계, 수요 둔화 우려에 하락', y);
  assert.ok(cell(-7.5).includes('<span class="muted">' + (kd.getUTCMonth() + 1) + '/' + kd.getUTCDate() + '</span> HD건설기계, 수요 둔화 우려에 하락'), cell(-7.5));
  // within — 지수 1% 넘게·같은 방향·지수보다 1%p 넘게 더 움직이지 않음
  const w = (pct, ip = -6.19) => f.vsMarket(q(pct), [{ symbol: '^KS11', changePct: ip }]).within;
  assert.deepEqual([w(-3.98), w(-7.0), w(-7.5), w(2.5), w(-2.5, -0.8)], [true, true, false, false, false]);
  // 사회공헌 기사 — 봇·화면 같게 이유에서 뺌
  const it = (title) => ({ title, pubMs: T('2026-11-06T14:00:00+09:00'), sentiment: { tone: 'neutral' } });
  for (const t of ['HD건설기계·HD현대사이트솔루션, 김장 김치 2500박스 이웃에 전달', '삼성전자, 연말 이웃사랑 성금 500억 기탁', 'SK하이닉스 임직원 봉사활동', 'LG전자, 메이저리그 후원 계약']) {
    const list = [it(t), it('반도체 업황 점검')];
    assert.equal(src.pickReasonNews(list, -3, '20261106', kstYmd, []).title, '반도체 업황 점검', '봇: ' + t);
    assert.equal(f.pickReasonNews(list, -3, '20261106', kstYmd, []).title, '반도체 업황 점검', '화면: ' + t);
    assert.equal(src.pickReasonNews([it(t)], -3, '20261106', kstYmd, []), null, '그것뿐이어도 이유 아님(봇): ' + t);
    assert.equal(f.pickReasonNews([it(t)], -3, '20261106', kstYmd, []), null, '그것뿐이어도 이유 아님(화면): ' + t);
  }
  // 영어 활용형 — 실제 11/05~06 미국 종목 기사(예전엔 중립)
  const tone = (t) => src.tagSentiment(t).tone;
  for (const t of ['Super Micro Computer (SMCI) Stock Sinks After Q1 Results Expose Cash Strain', 'NVDA: Nvidia Stock Slides Below $200 After 9% Rout',
    "Why Shares of Elon Musk's Tesla, SpaceX Are Sliding After the Midterm Elections", 'Amazon.com stock slips as AI spending keeps cash flow in focus',
    'Stock Market Today: Amazon Shares Slide as Technology Selloff Erases Earlier Gains', 'IREN stock plunges 18% as Microsoft raises concerns', 'Microsoft misses estimates']) assert.equal(tone(t), 'neg', t);
  for (const t of ['Tesla stock jumps after deliveries', 'Nvidia shares surged 5% on AI demand', 'Apple stock climbs to record', 'Palantir soars after earnings']) assert.equal(tone(t), 'pos', t);
  for (const t of ['New shipping route opens in Asia', 'Space mission launches', 'Apple unveils new iPad']) assert.equal(tone(t), 'neutral', '낱말 경계: ' + t);
});
await test('급등락 기록(32차): 시장보다 덜 움직인 날은 방향 모를 기사 대신 시장 흐름 이유 · 같은 방향 기사는 그대로 · 시장보다 더 움직였으면 기사 · 예전 약한 기사·시장 흐름 이유 다시 보기 · 화면 지난 급등락은 흐린 글자 · 시세 안내 "…상승 기록" · 영어 전망 글 맨 뒤(봇·화면 같음)', async () => {
  const list = { v: 2, kr: [['005930', '삼성전자', 'KOSPI', 1], ['000660', 'SK하이닉스', 'KOSPI', 2]], us: [['AAPL', '애플', 'Apple Inc.', 'NASDAQ', 1]], meta: {} };
  const item = (t) => '<item><title>' + t + ' - 테스트일보</title><link>https://news.example.com/1</link><pubDate>' + PUB10 + '</pubDate><source url="https://news.example.com">테스트일보</source></item>';
  const newsOf = (tail) => (m, u) => text('<?xml version="1.0"?><rss><channel>' + (tail ? item(queryName(u) + tail) : '') + '</channel></rss>');
  const base = { gemini: () => text('upstream error', 500), krAt: NOW_KR, idxPct: -6 };
  const mv = (root) => read(root, 'moves.json')['005930'][0];
  const MK = '코스피 -6.00% 흐름 — 종목만의 이유 기사 없음';
  const ws = () => { const r = workspace(); writeData(r, 'stocklist.json', list); return r; };
  const r1 = ws();
  await pipeline(r1, { ...base, krPct: { '005930': -4, '000660': 0.3 }, news: newsOf(', 정기 임원 인사 발표') });
  assert.deepEqual(mv(r1), { d: '20261015', p: -4, r: MK, s: 'mkt' }, '시장보다 덜 움직였는데 방향 모를 기사 → 시장 흐름');
  const r2 = ws();
  await pipeline(r2, { ...base, krPct: { '005930': -4, '000660': 0.3 }, news: newsOf(', 반도체 우려에 하락') });
  assert.deepEqual([mv(r2).s, mv(r2).r], ['news', '삼성전자, 반도체 우려에 하락'], '같은 방향 기사는 그대로');
  const r3 = ws();
  await pipeline(r3, { ...base, krPct: { '005930': -8, '000660': 0.3 }, news: newsOf(', 정기 임원 인사 발표') });
  assert.deepEqual([mv(r3).s, mv(r3).r], ['news', '삼성전자, 정기 임원 인사 발표'], '시장보다 1%p 넘게 더 움직였으면 기사');
  const r4 = ws();
  await pipeline(r4, { ...base, krPct: { '005930': -4, '000660': 0.3 }, news: newsOf('') });
  assert.equal(mv(r4).s, 'mkt', '기사가 없어도 시장보다 덜 움직였으면 시장 흐름');
  const r5 = workspace();
  await pipeline(r5, { ...base, krPct: { '005930': -4, '000660': 0.3 }, news: newsOf('') });
  assert.deepEqual([mv(r5).r, mv(r5).s], ['', ''], '상장 시장을 모르면 시장 흐름 이유 없음');
  const r6 = ws();
  writeData(r6, 'moves.json', { '005930': [{ d: '20261015', p: -3, r: '삼성전자, 정기 임원 인사 발표', s: 'news' }] });
  await pipeline(r6, { ...base, krPct: { '005930': -4, '000660': 0.3 }, news: newsOf('') });
  assert.equal(mv(r6).s, 'mkt', '예전 약한 기사 이유 → 시장 흐름');
  const r7 = ws();
  writeData(r7, 'moves.json', { '005930': [{ d: '20261015', p: -4, r: MK, s: 'mkt' }] });
  await pipeline(r7, { ...base, krPct: { '005930': -8, '000660': 0.3 }, news: newsOf('') });
  assert.deepEqual([mv(r7).r, mv(r7).s], ['코스피 -6.00%보다 2.00%p 더 하락 — 종목만의 이유 기사 없음', 'mkt'], '시장보다 더 움직이게 되면 예전 시장 흐름 이유 대신 그보다 더 움직인 폭(99차)');
  const r8 = ws();
  writeData(r8, 'moves.json', { '005930': [{ d: '20261015', p: -4, r: MK, s: 'mkt' }] });
  await pipeline(r8, { ...base, idxPct: -0.5, krPct: { '005930': -4, '000660': 0.3 }, news: newsOf('') });
  assert.deepEqual([mv(r8).r, mv(r8).s], ['', ''], '지수가 1% 안쪽으로 돌아오면 예전 시장 흐름 이유는 비움(더 나은 이유가 없어도)');
  // 화면 '지난 급등락' — 시장 흐름 이유는 흐린 글자(출처 표시 없음)
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const line = (k) => appJs.slice(appJs.indexOf(k), appJs.indexOf('\n', appJs.indexOf(k)));
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const rm = appJs.slice(appJs.indexOf('function renderMoves('), appJs.indexOf('// ---------- 최근 공시'));
  const el = { innerHTML: '', hidden: true };
  const g = vm.runInNewContext([line('function dirClass('), line('function cssId('), line('function esc('), line('const MOVE_SRC'), block, rm].join('\n') + '; ({ renderMoves, priceOnly, pickReasonNews })', { document: { getElementById: () => el } });
  g.renderMoves({ code: 'A', market: 'KR', ok: true, asOf: new Date().toISOString() }, [{ d: '20261015', p: -4, r: MK, s: 'mkt' }, { d: '20261014', p: 3, r: '수주 공시', s: 'disc' }]);
  assert.ok(el.innerHTML.includes('<span class="mv-r"><span class="muted">' + MK + '</span></span>') && el.innerHTML.includes('<span class="src">공시</span>수주 공시'), el.innerHTML);
  // 지난 급등락의 74차 전 AI 진단 문장 끝도 뗌(112차) · 기사 제목은 그대로
  g.renderMoves({ code: 'A', market: 'KR', ok: true, asOf: new Date().toISOString() }, [{ d: '20261110', p: -2.2, r: '앤트로픽의 오피스 도구 출시로 경쟁 심화 우려가 부각되며 하락했습니다.', s: 'ai' }, { d: '20261109', p: 3, r: '가나, 장중 신고가 기록했다', s: 'news' }]);
  assert.ok(el.innerHTML.includes('<span class="src">AI</span>앤트로픽의 오피스 도구 출시로 경쟁 심화 우려가 부각되며 하락</span>') && el.innerHTML.includes('<span class="src">뉴스</span>가나, 장중 신고가 기록했다</span>'), el.innerHTML);
  g.renderMoves({ code: 'A', market: 'KR', ok: true, asOf: new Date().toISOString() }, [{ d: '20261123', p: -2.52, r: '코스피 서킷브레이커 수준의 급락과 프로그램 매도세에 하락', s: 'ai' }]);
  assert.ok(el.innerHTML.includes('<span class="src">AI</span>코스피 급락과 프로그램 매도세에 하락</span>'), '지난 급등락의 부풀린 말도 뗌(114차): ' + el.innerHTML);
  g.renderMoves({ code: 'A', market: 'KR', ok: true, asOf: new Date().toISOString() }, [{ d: '20261124', p: 8.94, r: '코스닥 지수 강세 속 뚜렷한 개별 재료 없이 완만한 상승', s: 'ai' }, { d: '20261123', p: -2.27, r: '코스닥 상승세에도 불구하고 뚜렷한 재료 없이 소폭 하락', s: 'ai' }]);
  assert.ok(el.innerHTML.includes('<span class="src">AI</span>코스닥 지수 강세 속 뚜렷한 개별 재료 없이 상승</span>') && el.innerHTML.includes('<span class="src">AI</span>코스닥 상승세에도 불구하고 뚜렷한 재료 없이 소폭 하락</span>'),
    '지난 급등락 — 그날 +8.94%의 완만한은 뗌, -2.27%의 소폭은 그대로(118차): ' + el.innerHTML);
  // 시세 안내 — 끝에 '기록'·'마감'이 붙어도(실제 11/05 OCI홀딩스 급등락 기록 이유)
  for (const t of ['OCI홀딩스 주가, 11월 5일 204,000원 2.00% 상승 기록', 'LG전자 주가, 11월 5일 142,800원 2.39% 하락 마감']) { assert.equal(src.priceOnly(t), true, '봇: ' + t); assert.equal(g.priceOnly(t), true, '화면: ' + t); }
  for (const t of ['삼성SDI 50만8000원으로 6.79%↓…ESS 성장과 조정 압력 교차', 'OCI홀딩스 주가, 11월 5일 204,000원 2.00% 상승 기록 경신에 신고가']) { assert.equal(src.priceOnly(t), false, '봇: ' + t); assert.equal(g.priceOnly(t), false, '화면: ' + t); }
  // 영어 전망 글 — 맨 뒤(실제 11/05 아마존닷컴 급등락 기록 이유 'Amazon.com, Inc. (AMZN) Stock Forecasts')
  const it = (title) => ({ title, pubMs: T('2026-11-05T21:00:00Z'), sentiment: { tone: 'neutral' } });
  const ny = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms).replace(/-/g, '');
  for (const [l, pct, want] of [[[it('Amazon.com, Inc. (AMZN) Stock Forecasts'), it('Amazon expands same-day delivery')], -2.19, 'Amazon expands same-day delivery'],
    [[it('Tesla Stock Price Prediction 2026'), it('Tesla opens new plant')], 3, 'Tesla opens new plant']]) {
    assert.equal(src.pickReasonNews(l, pct, '20261105', ny, []).title, want, '봇');
    assert.equal(g.pickReasonNews(l, pct, '20261105', ny, []).title, want, '화면');
  }
});
await test('스포츠 기사(103차): 현대건설 여자배구단·삼성 라이온즈 기사는 받을 때 빼고(봇) 이유·AI 입력에서도 뺌 · [사진]·[포토]·우승 기사는 목록엔 두고 이유만 아님 · 지배구조·[현장]·[국감 현장]·감독자는 그대로 · [종목분석]은 맨 뒤 · 봇·화면 같음', async () => {
  const SPORTS = ['또 서브 리시브에 발목 잡힌 현대건설, 도공전 완패...개막 4연패 [IS 수원]', '현대건설, 한국도로공사에 3대0 완패…범실 19개로 자멸 승점 0', '모마의 강타에 무너진 현대건설…개막 4연패',
    '"이제부터 시작입니다" 범실 줄고 삼각편대 폭발, 예열 마친 현대건설은 올라갈 일만 남았다 [수원 현장]', '여자배구 현대건설, 흥국생명 3대 0 완파…시즌 첫 2연승', '[AI그래픽] 22일 KOVO 현대건설-흥국생명전 기록, 현대건설 블로킹 7개 우위',
    '현대차증권, 현대건설 힐스테이트 여자배구단과 스폰서데이 진행', '삼성 라이온즈 12년 만의 우승에…삼성전자 주주들은 "주가까지 할인하나"', '현대건설, 흥국생명에 3-1 역전승', 'LG 트윈스 팬 페스티벌에 LG전자 참여', '[IS 현장] 현대건설 세터 김다인 인터뷰'];
  const NOT = ['OCI홀딩스, 지배구조 개선 성과 부각', // 159차부터 'ESG 평가 등급' 기사는 이유 아님 — '지배구조'(배구) 예시만 남김 "[현장] HD현대중공업, '암묵지' 데이터화로 RX 가속… \"2030년 생산성 30% 향상\"", '[국감 현장] 한화오션 하청 문제 질타',
    '한화오션 감독자들 "하청노조 불법 점거 중단하라"', '삼성전기 5%대 급등…93만3000원 돌파, IBK투자증권 2027년 영업이익 4.8조원 전망', '현대건설, 힐스테이트 분양 완판'];
  for (const t of SPORTS) assert.equal(src.SPORTS_RE.test(t), true, '스포츠: ' + t);
  for (const t of NOT) assert.equal(src.SPORTS_RE.test(t), false, '보통 기사: ' + t);
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const m = appJs.match(/const SPORTS_RE = (\/.+\/);/);
  assert.equal(m && m[1], String(src.SPORTS_RE), '화면 = 봇 SPORTS_RE');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews, weakTitle })', {});
  // 이유 — 봇·화면 같게 뺌(우승·[사진]·[포토]도) · 보통 기사는 이유 후보 그대로
  const it = (title) => ({ title, pubMs: T('2026-11-24T14:00:00+09:00'), sentiment: src.tagSentiment(title) });
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  for (const t of [...SPORTS, "[사진]현대건설 조던, '대각선 공격'", '"우승 기념, 주가도 할인하나"…KS 우승에 소환된 삼성전자 주가', '[포토] LIG D&A, 유엔참전용사에 헌정달력 선물']) {
    assert.equal(src.pickReasonNews([it(t)], 5.28, '20261124', kst, ['현대건설']), null, '봇: ' + t);
    assert.equal(f.pickReasonNews([it(t)], 5.28, '20261124', kst, ['현대건설']), null, '화면: ' + t);
  }
  // 171차부터 노사 기사('한화오션 감독자들 "하청노조 불법 점거 중단하라"')는 이유 아님 — 스포츠 아님은 위에서 보고, 이유 후보는 그 밖의 보통 기사로 본다
  assert.ok(src.laborNews(NOT[1]), '감독자 기사는 노사 기사로 빠짐(스포츠로 빠지는 것은 아님)');
  for (const t of NOT.filter((x) => !src.laborNews(x)).slice(0, 2)) {
    const a = src.pickReasonNews([it(t)], 3, '20261124', kst, []), b = f.pickReasonNews([it(t)], 3, '20261124', kst, []);
    assert.ok(a, '보통 기사는 이유 후보: ' + t); assert.equal(b ? b.title : null, a.title, '화면 = 봇: ' + t);
  }
  // [종목분석] 칼럼은 맨 뒤(약한 제목)
  const col = '[종목분석] YG PLUS : 문은 열리기 시작했고, 지나갈 이름은 비어 있다';
  assert.equal(src.weakTitle(col), true, '봇 [종목분석]'); assert.equal(f.weakTitle(col), true, '화면 [종목분석]');
  // '…저평가론 고개' 같은 의견 글도 맨 뒤(107차 — 11/25 효성중공업 -8.68%의 이유가 11/24 이 글)
  const op = '목표가 낮춰도 주가는 한참 아래…효성중공업·HD현대일렉 저평가론 고개';
  assert.equal(src.weakTitle(op), true, '봇 저평가론'); assert.equal(f.weakTitle(op), true, '화면 저평가론');
  // 봇 — 받을 때 뺌([사진]은 목록에 둠)
  const item = (t, i) => '<item><title>' + t + ' - 테스트일보</title><link>https://news.example.com/s' + i + '</link><pubDate>' + PUB10 + '</pubDate><source url="https://news.example.com">테스트일보</source></item>';
  const feed = (ts) => text('<?xml version="1.0"?><rss><channel>' + ts.map(item).join('') + '</channel></rss>');
  const root = workspace();
  await pipeline(root, { news: (mm, u) => (queryName(u).includes('삼성전자')
    ? feed(['삼성 라이온즈 12년 만의 우승에…삼성전자 주주들은 "주가까지 할인하나"', '삼성전자 배구단, 흥국생명에 3-0 완승', '삼성전자, 새 메모리 공개', '[사진]삼성전자 갤럭시 언팩 현장'])
    : text(rss('', queryName(u)))) });
  const titles = (read(root, 'news.json')['005930']?.items || []).map((x) => x.title).sort();
  assert.deepEqual(titles, ['[사진]삼성전자 갤럭시 언팩 현장', '삼성전자, 새 메모리 공개'].sort(), titles.join(' / '));
});
await test('급등락 기록(33차): 지난날 기록의 이유도 지금 규칙으로 — 시세 안내·사회공헌·방향이 반대인 뉴스·방향이 반대인 공시는 비움 · 맞는 이유·AI·시장 흐름은 그대로', async () => {
  const root = workspace();
  writeData(root, 'moves.json', { '005930': [
    { d: '20261014', p: 3.25, r: '삼성전자 주가, 10월 14일 204,000원 2.00% 상승 기록', s: 'news' },
    { d: '20261013', p: -3, r: '삼성전자, 김장 김치 2500박스 이웃에 전달', s: 'news' },
    { d: '20261012', p: -4, r: '[계약] 단일판매ㆍ공급계약체결', s: 'disc' },
    { d: '20261011', p: 4, r: '삼성전자, 반도체 우려에 급락', s: 'news' },
    { d: '20261010', p: -2.5, r: '삼성전자, 반도체 우려에 하락', s: 'news' },
    { d: '20261009', p: -5, r: '[증자·사채] 유상증자결정', s: 'disc' },
    { d: '20261008', p: 6, r: '예전 AI 진단', s: 'ai' },
    { d: '20261007', p: -3, r: '코스피 -4.00% 흐름 — 종목만의 이유 기사 없음', s: 'mkt' },
    { d: '20261006', p: 5.28, r: '"이제부터 시작입니다" 범실 줄고 삼각편대 폭발, 예열 마친 현대건설은 올라갈 일만 남았다 [수원 현장]', s: 'news' },
  ] });
  await pipeline(root, { krAt: NOW_KR });
  const byDay = Object.fromEntries(read(root, 'moves.json')['005930'].map((x) => [x.d, [x.r, x.s]]));
  assert.deepEqual(byDay['20261014'], ['', ''], '시세 안내');
  assert.deepEqual(byDay['20261013'], ['', ''], '사회공헌');
  assert.deepEqual(byDay['20261012'], ['', ''], '내린 날의 공급계약 체결');
  assert.deepEqual(byDay['20261011'], ['', ''], '오른 날의 급락 기사');
  assert.deepEqual(byDay['20261010'], ['삼성전자, 반도체 우려에 하락', 'news'], '맞는 뉴스는 그대로');
  assert.deepEqual(byDay['20261009'], ['[증자·사채] 유상증자결정', 'disc'], '방향이 맞는 공시는 그대로');
  assert.deepEqual(byDay['20261008'], ['예전 AI 진단', 'ai']);
  assert.deepEqual(byDay['20261007'], ['코스피 -4.00% 흐름 — 종목만의 이유 기사 없음', 'mkt']);
  assert.deepEqual(byDay['20261006'], ['', ''], '스포츠 기사(103차)');
  // 다시 돌려도 같은 결과(이미 비운 기록은 그대로)
  const first = raw(root, 'moves.json');
  await pipeline(root, { krAt: NOW_KR + 5 * MIN }, NOW_KR + 5 * MIN);
  assert.deepEqual(JSON.parse(raw(root, 'moves.json'))['005930'].filter((x) => x.d < '20261015'), JSON.parse(first)['005930'].filter((x) => x.d < '20261015'));
  // 오늘 기록이 없는 날(2% 아래)에도 지난 이유를 비우면 파일을 다시 쓴다 — 제자리 고치면 직전 파일과 같아 보여 안 써진다
  const r2 = workspace();
  writeData(r2, 'moves.json', { '005930': [{ d: '20261014', p: 3.25, r: '삼성전자 주가, 10월 14일 204,000원 2.00% 상승 기록', s: 'news' }] });
  await pipeline(r2, { krAt: NOW_KR, krPct: { '005930': 0.4, '000660': 0.3 } });
  assert.deepEqual(read(r2, 'moves.json')['005930'], [{ d: '20261014', p: 3.25, r: '', s: '' }], '오늘 기록 없이 지난 이유만 비워도 씀');
  // 장중에 방향이 뒤집히면(-3%에 남긴 유상증자 이유 → 지금 +4.2%) 그날 공시 이유는 지킬 이유가 아니다 — 지금 등락으로 다시 본다(30차)
  const r3 = workspace();
  writeData(r3, 'moves.json', { '005930': [{ d: '20261015', p: -3, r: '[증자·사채] 유상증자결정', s: 'disc' }] });
  await pipeline(r3, { krAt: NOW_KR, gemini: () => text('upstream error', 500), news: () => text('<?xml version="1.0"?><rss><channel></channel></rss>') });
  assert.deepEqual(read(r3, 'moves.json')['005930'][0], { d: '20261015', p: 4.2, r: '', s: '' }, '방향이 뒤집힌 날의 공시 이유는 버림');
});
await test('국내 정규장 뒤(34차): 지수가 마감이면 상태 마감 · 시간외 체결 전 값에 closeFix · 뒤 회차는 정규장 종가를 지키고 시간외 가격은 ext · 놓쳤으면 야후 일봉 종가 · 지수가 장중(수능일)·개장 전이면 그대로 · 화면 "시간외"', async () => {
  const at = (hm) => T('2026-10-15T' + hm + ':00+09:00');
  const kr = (root) => read(root, 'quotes.json').quotes.find((q) => q.code === '005930');
  const close = { market: 'KR', code: '005930', name: '삼성전자', ok: true, currency: 'KRW', price: 70000, prevClose: 67178, change: 2822, changePct: 4.2, open: 69000, high: 71000, low: 68000, volume: 1234567, marketStatus: 'CLOSE', asOf: '2026-10-15T15:30:00+09:00', closeFix: 1 };
  // ① 종가 뒤 첫 회차(15:30 시각, 시간외 체결 전) — 상태 마감 · closeFix
  const r1 = workspace();
  await pipeline(r1, { idxStatus: 'CLOSE', krAt: at('15:30') });
  assert.deepEqual([kr(r1).marketStatus, kr(r1).closeFix, 'ext' in kr(r1)], ['CLOSE', 1, false]);
  // ② 시간외 체결(17:00 · 71,000원) — 정규장 종가를 지키고 시간외 가격은 ext
  const r2 = workspace();
  writeData(r2, 'quotes.json', { quotes: [close] });
  await pipeline(r2, { idxStatus: 'CLOSE', krAt: at('17:00'), krExtra: { '005930': { closePrice: '71,000' } } });
  const q2 = kr(r2);
  assert.deepEqual([q2.price, q2.changePct, q2.prevClose, q2.volume, q2.asOf, q2.marketStatus, q2.closeFix], [70000, 4.2, 67178, 1234567, close.asOf, 'CLOSE', 1]);
  assert.deepEqual(q2.ext, { session: 'post', price: 71000, change: 1000, changePct: 1.43, at: at('17:00') });
  assert.equal(read(r2, 'moves.json')['005930'][0].p, 4.2, '급등락 기록도 정규장 등락');
  // ③ 종가 회차를 놓쳤으면(배포 직후) 야후 일봉의 그날 종가
  const r3 = workspace();
  writeData(r3, 'quotes.json', { quotes: [{ ...close, closeFix: undefined, price: 70800, asOf: '2026-10-15T17:55:00+09:00' }] });
  writeData(r3, 'history.json', { '005930': { dates: [T('2026-10-14T00:00:00Z'), T('2026-10-15T00:00:00Z')], closes: [67000, 69000] } });
  await pipeline(r3, { idxStatus: 'CLOSE', krAt: at('18:00'), krExtra: { '005930': { closePrice: '71,000' } } });
  const q3 = kr(r3), prev = 71000 - Math.round(70000 * 4.2 / 100);
  assert.deepEqual([q3.price, q3.changePct, q3.asOf, 'closeFix' in q3], [69000, Math.round(((69000 - prev) / prev) * 10000) / 100, '2026-10-15T15:30:00+09:00', false]);
  assert.deepEqual([q3.ext.price, q3.ext.change], [71000, 2000]);
  // ④ 지수가 아직 장중(수능일처럼 늦게 닫는 날 15:35) · 개장 전 시세는 그대로
  const r4 = workspace();
  writeData(r4, 'quotes.json', { quotes: [close] });
  await pipeline(r4, { idxStatus: 'OPEN', krAt: at('15:35'), krExtra: { '005930': { closePrice: '71,000' } } });
  assert.deepEqual([kr(r4).price, kr(r4).marketStatus, 'closeFix' in kr(r4)], [71000, 'OPEN', false]);
  const r5 = workspace();
  await pipeline(r5, { idxStatus: 'CLOSE', krStatus: 'PREOPEN', krAt: at('08:30') });
  assert.deepEqual([kr(r5).marketStatus, 'closeFix' in kr(r5)], ['PREOPEN', false]);
  // 화면 — 국내 ext는 '시간외'(미국은 애프터마켓·프리마켓 그대로)
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const mo = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('\n', appJs.indexOf('function marketOf(')));
  const g = vm.runInNewContext(mo + '\n' + appJs.slice(appJs.indexOf('function extOf('), appJs.indexOf('function extRow(')) + '; ({ extOf })', {});
  const ext = { session: 'post', price: 71000, change: 1000, changePct: 1.43, at: 1 };
  assert.deepEqual([g.extOf({ ok: true, market: 'KR', marketStatus: 'CLOSE', ext }).label, g.extOf({ ok: true, market: 'KR', marketStatus: 'CLOSE', ext }).short], ['시간외', '시간외']);
  assert.deepEqual([g.extOf({ ok: true, market: 'US', marketStatus: 'CLOSE', ext }).label, g.extOf({ ok: true, market: 'US', marketStatus: 'CLOSE', ext: { ...ext, session: 'pre' } }).short], ['애프터마켓', '프리']);
  assert.equal(g.extOf({ ok: true, market: 'KR', marketStatus: 'OPEN', ext }), null, '장중엔 안 보임');
});
await test('개장 전 예상 지수(35차): 08:55 전 값은 어제 종가·0%로 · 08:55부터 예상 · 분위기엔 안 넣음 · 지수 핵심 이유는 지난 장 판단 그대로(AI 안 부름) · 화면 지난 장 핵심', async () => {
  // 순수 함수 — 08:50 동시호가 시작 직후
  const at = (hm) => T('2026-11-09T' + hm + ':00+09:00');
  const pre = { name: '코스피', symbol: '^KS11', currency: 'KRW', price: 3968.4, change: -1110.4, changePct: -21.86, marketStatus: 'PREOPEN' };
  const us = { name: '나스닥', symbol: '^IXIC', currency: 'USD', price: 100, change: 1, changePct: 1.09, marketStatus: 'CLOSE' };
  assert.deepEqual(src.calmExpected([pre, us], at('08:50')), [{ ...pre, price: 5078.8, change: 0, changePct: 0 }, us], '08:55 전 → 어제 종가·0%(미국은 그대로)');
  assert.deepEqual(src.calmExpected([pre, us], at('08:55')), [pre, us], '08:55부터는 예상 그대로');
  assert.deepEqual(src.calmExpected([{ ...pre, marketStatus: 'OPEN' }], at('08:50')), [{ ...pre, marketStatus: 'OPEN' }], '장중 값은 안 건드림');
  // 분위기 — 개장 전 예상 지수는 0%로(실제 11/09 08:50: 43 → 13)
  const m0 = src.computeMood([{ ...pre, changePct: 0 }, us], 25.6);
  assert.deepEqual(src.computeMood([pre, us], 25.6), m0, '예상 지수는 분위기에 안 들어감');
  assert.ok(m0.summary.startsWith('나스닥 강세(1.09%)'), m0.summary);
  assert.notDeepEqual(src.computeMood([{ ...pre, marketStatus: 'OPEN' }, us], 25.6), m0, '장중이면 들어감');
  // 지수 핵심 이유 — 개장 전엔 지난 장 판단 그대로, AI·뉴스 안 부름
  const prevReason = { dir: 'down', query: '코스피 급락 이유', headlines: [{ title: '지난 장 기사' }], ai: { summary: '지난 장 AI 판단', items: [{ title: 't', why: 'w' }], model: 'm' }, aiAt: NOW_KR - 900 * MIN, aiSig: '-2|x' };
  const seed = { indices: [], briefs: [{ key: 'KOSPI', name: '코스피', changePct: -2, reason: prevReason }, { key: 'KOSDAQ', name: '코스닥', changePct: -2, reason: prevReason }] };
  const r1 = workspace();
  writeData(r1, 'market.json', seed);
  await pipeline(r1, { idxStatus: 'PREOPEN', idxPct: -21.86, krStatus: 'PREOPEN', krPct: { '005930': 0, '000660': 0 }, krAt: at('08:50') }, at('08:50'));
  const m1 = read(r1, 'market.json');
  assert.deepEqual(m1.briefs[0].reason, prevReason, '지난 장 판단 그대로');
  assert.equal(briefCalls(), 0, '예상 지수로 AI 안 부름');
  assert.equal(NET.calls.filter((u) => /news\.google\.com/.test(decodeURIComponent(u)) && /급락 이유|급등 이유|증시 마감|코스피 장중|코스닥 장중/.test(decodeURIComponent(u)) && !/뉴욕증시/.test(decodeURIComponent(u))).length, 0, '지수 이유 뉴스도 안 받음(간밤 미국의 뉴욕증시 기사는 따로, 141차)');
  assert.deepEqual([m1.indices.find((i) => i.symbol === '^KS11').changePct, m1.briefs[0].changePct], [0, 0], '08:55 전 예상 지수는 0%');
  const r2 = workspace();
  writeData(r2, 'market.json', seed);
  await pipeline(r2, { idxStatus: 'PREOPEN', idxPct: -8.21, krStatus: 'PREOPEN', krPct: { '005930': 0, '000660': 0 }, krAt: at('08:55') }, at('08:55'));
  const m2 = read(r2, 'market.json');
  assert.deepEqual([m2.indices.find((i) => i.symbol === '^KS11').changePct, m2.briefs[0].changePct, m2.briefs[0].reason.ai.summary], [-8.21, -8.21, '지난 장 AI 판단'], '08:55부터 예상 표시 · 이유는 그대로');
  // 장이 열리면 그 등락으로 다시 찾는다(방향이 바뀌면 지난 판단 버림)
  const r3 = workspace();
  writeData(r3, 'market.json', seed);
  await pipeline(r3, { idxStatus: 'OPEN', idxPct: 1.5, krAt: at('09:05') }, at('09:05'));
  assert.deepEqual([read(r3, 'market.json').briefs[0].reason.dir, read(r3, 'market.json').briefs[0].reason.query], ['up', '코스피 급등 이유']);
  // 화면 머리
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ briefLook })', {});
  // 154차 — 꼬리표 색(tagCls)은 분석 시각을 안 넘기면 등락 색과 같음(아래 기대값엔 빼고 견줌)
  const look = (p, st, c = p) => { const o = JSON.parse(JSON.stringify(f.briefLook(p, st ? { marketStatus: st, changePct: c } : undefined))); assert.equal(o.tagCls, o.dirCls, '꼬리표 색 = 등락 색'); delete o.tagCls; return o; };
  assert.deepEqual(look(-8.21, 'PREOPEN'), { est: true, dirCls: 'flat', cardCls: '', arrow: '▼', label: '지난 장 핵심' }, '예상 지수');
  assert.deepEqual(look(0, 'PREOPEN'), { est: false, dirCls: 'flat', cardCls: '', arrow: '–', label: '지난 장 핵심' }, '개장 전 0%');
  assert.deepEqual(look(-2, 'OPEN'), { est: false, dirCls: 'down', cardCls: 'brief-down', arrow: '▼', label: '급락 핵심 이유' });
  assert.deepEqual(look(2, 'CLOSE'), { est: false, dirCls: 'up', cardCls: 'brief-up', arrow: '▲', label: '급등 핵심 이유' });
  assert.deepEqual(look(-1.55, 'OPEN'), { est: false, dirCls: 'down', cardCls: 'brief-down', arrow: '▼', label: '하락 핵심 이유' }, '±1~2%는 하락·상승(106차 — 98차 분위기 문구와 같은 기준)');
  assert.deepEqual(look(1.2, 'OPEN'), { est: false, dirCls: 'up', cardCls: 'brief-up', arrow: '▲', label: '상승 핵심 이유' });
  assert.deepEqual(look(0.4, 'OPEN'), { est: false, dirCls: 'up', cardCls: 'brief-up', arrow: '▲', label: '오늘의 핵심' });
  assert.deepEqual(look(0, null), { est: false, dirCls: 'flat', cardCls: '', arrow: '–', label: '오늘의 핵심' });
});
await test('지수 핵심 폭(100차): AI 핵심 속 두 지수 이름 바로 뒤의 "N%대"·"N.NN%"·"N% 넘게"는 지금 등락으로(11/20 코스피 -5.9%에 "코스피 4%대 급락") · 다른 지수·떨어진 숫자·어림·전날 숫자·보합·오늘 09시 전 분석은 그대로 · 화면 배너에 씀', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const fn = appJs.slice(appJs.indexOf('function coreMag('), appJs.indexOf('function renderBriefs('));
  const f = vm.runInNewContext(fn + '; ({ coreMag })', {});
  const NOW = Date.parse('2026-11-20T15:00:00+09:00'), AT = Date.parse('2026-11-20T14:20:00+09:00');
  const m = (t, idx, at = AT) => f.coreMag(t, idx, at, NOW);
  const K = (p) => [['코스피', p]];
  assert.equal(m('미국 빅테크 급락 여파, 코스피 4%대 급락', K(-5.9)), '미국 빅테크 급락 여파, 코스피 5%대 급락');
  assert.equal(m('외국인 매도세로 코스닥이 5%대 급락하며 매도 사이드카가 발동했습니다.', [['코스닥', -5.9]]), '외국인 매도세로 코스닥이 5%대 급락하며 매도 사이드카가 발동했습니다.', '이미 맞으면 그대로');
  assert.equal(m('코스피가 4.36% 하락하며 나스닥 2%대 약세 여파가 이어졌습니다', K(-5.25)), '코스피가 5.25% 하락하며 나스닥 2%대 약세 여파가 이어졌습니다', '소수 % · 다른 지수 숫자는 그대로');
  assert.equal(m('코스피지수가 3%대 반등', K(4.1)), '코스피지수가 4%대 반등', "'지수'가 붙어도");
  assert.equal(m('코스피 지수는 3%대 반등', K(4.1)), '코스피 지수는 4%대 반등', "'지수'·조사가 붙어도");
  assert.equal(m('코스피가 5% 넘게 폭락했습니다', K(-6.3)), '코스피가 6% 넘게 폭락했습니다', "'N% 넘게'는 지금 등락의 정수");
  assert.equal(m('코스피가 5% 넘게 폭락했습니다', K(-5.21)), '코스피가 5% 넘게 폭락했습니다');
  assert.equal(m('코스피가 5% 가까이 빠졌다', K(-4.8)), '코스피가 5% 가까이 빠졌다', '어림(가까이)은 그대로');
  assert.equal(m('코스피가 장중 4%대까지 밀렸다가 낙폭을 줄였다', K(-2.5)), '코스피가 장중 4%대까지 밀렸다가 낙폭을 줄였다', '이름과 떨어진 숫자는 그대로');
  assert.equal(m('전날 코스피 4%대 급락에 이어 코스닥도 3%대 하락', [['코스피', -1.5], ['코스닥', -2.2]]), '전날 코스피 4%대 급락에 이어 코스닥도 2%대 하락', '전날 숫자는 그대로 · 다른 지수도 제 등락으로');
  assert.equal(m('코스피 4%대·코스닥 3%대 급락', [['코스피', -5.9], ['코스닥', -5.1]]), '코스피 5%대·코스닥 5%대 급락', '두 지수 모두');
  // 2% 안쪽이면 이름 바로 뒤의 '급락·급등(세)'은 '하락·상승(세)'(106차 — 11/25 코스닥 -1.55%에 '…코스닥이 1%대 급락세')
  assert.equal(m('투심 악화와 수급 이탈이 지속되며 코스닥이 1%대 급락세를 보이고 있다', [['코스닥', -1.55]]), '투심 악화와 수급 이탈이 지속되며 코스닥이 1%대 하락세를 보이고 있다', "2% 안쪽 '급락세' → '하락세'");
  assert.equal(m('투심 악화로 코스닥이 1%대 급락세', [['코스닥', -2.3]]), '투심 악화로 코스닥이 2%대 급락세', "2% 넘으면 '급락' 그대로(숫자만)");
  assert.equal(m('외국인 매수에 코스피 급등', K(1.3)), '외국인 매수에 코스피 상승', "'급등' → '상승'");
  assert.equal(m('나스닥 급락 여파에 코스닥 1%대 하락', [['코스닥', -1.2]]), '나스닥 급락 여파에 코스닥 1%대 하락', '다른 지수의 급락은 그대로');
  assert.equal(m('코스피 1%대 상승 출발 뒤 보합권', K(0.5)), '코스피 1%대 상승 출발 뒤 보합권', '보합(±1% 안쪽)엔 손대지 않음');
  assert.equal(m('코스피 4880선 붕괴, 4%대 급락', K(-5.9)), '코스피 4880선 붕괴, 4%대 급락', '지수 수준(선)은 % 아님');
  assert.equal(m('코스피 4%대 급락', K(-5.9), Date.parse('2026-11-19T14:20:00+09:00')), '코스피 4%대 급락', '어제 분석은 그대로');
  assert.equal(m('코스피 4%대 급락', K(-5.9), Date.parse('2026-11-20T08:40:00+09:00')), '코스피 4%대 급락', '오늘 09시 전 분석은 그대로(개장 전)');
  assert.equal(m('코스피 4%대 급락', K(-5.9), null), '코스피 4%대 급락', '분석 시각을 모르면 그대로');
  assert.equal(m('', K(-5)), ''); assert.equal(m('코스피 4%대 급락', [['', -5]]), '코스피 4%대 급락');
  // 화면 배너 — 두 지수 등락으로 맞춰 그린다
  const rb = appJs.slice(appJs.indexOf('function coreMag('), appJs.indexOf('const isNarrow = '));
  const el = { innerHTML: '', querySelectorAll: () => [] };
  const ctx = { $: () => el, state: { market: { indices: [] }, briefOpen: new Map() }, briefLook: () => ({ est: false, dirCls: 'down', tagCls: 'down', cardCls: 'brief-down', arrow: '▼', label: '급락 핵심 이유' }),
    fmtAiTime: () => '14:20', extLink: (l, t) => t, isNarrow: () => false, flowWhen: () => '', fmtFlow: String, dirClass: () => 'down', fmtPct: String, esc: (x) => String(x), EST_TIP: '' };
  const pe = appJs.slice(appJs.indexOf('function plainEnd('), appJs.indexOf('\n}', appJs.indexOf('function plainEnd(')) + 2);
  const g = vm.runInNewContext(pe + '\n' + rb + '; ({ renderBriefs })', ctx);
  const today = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10), at = Date.parse(today + 'T09:30:00+09:00');
  const br = (name, pct, summary) => ({ key: name, name, changePct: pct, reason: { ai: { summary, items: [{ title: '기사', link: 'https://news.example.com/1' }] }, aiAt: at } });
  g.renderBriefs([br('코스피', -5.9, '미국 빅테크 급락 여파, 코스피 4%대 급락'), br('코스닥', -5.1, '코스피 4%대 급락에 코스닥도 3%대 하락')]);
  assert.ok(el.innerHTML.includes('미국 빅테크 급락 여파, 코스피 5%대 급락'), '배너에 씀');
  assert.ok(el.innerHTML.includes('코스피 5%대 급락에 코스닥도 5%대 하락'), '다른 지수 숫자도 그 지수 등락으로');
  // 120차 — 문장 끝은 종목 진단처럼 뗌(실제 11/27 코스닥 +6.17%: '…코스닥이 5%대 급등세를 보이고 있습니다.')
  g.renderBriefs([br('코스닥', 6.17, '증안펀드 기대감과 매수 사이드카 발동으로 코스닥이 5%대 급등세를 보이고 있습니다.'), br('코스피', 3.26, '외국인과 기관의 매수세 유입 속 코스피가 장중 2.5% 넘게 급등세')]);
  assert.ok(el.innerHTML.includes('증안펀드 기대감과 매수 사이드카 발동으로 코스닥이 6%대 급등세 <span class="ai-at">'), '문장 끝 뗌·숫자는 지금 등락: ' + el.innerHTML);
  assert.ok(el.innerHTML.includes('외국인과 기관의 매수세 유입 속 코스피가 장중 2.5% 넘게 급등세 <span class="ai-at">'), '이미 짧으면 그대로');
});
await test('시장 분위기 문구(98차): 가장 크게 움직인 지수 말 — ±2% 넘으면 급등·급락, ±0.3% 안쪽은 보합, 그 사이는 강세·약세(11/20 코스피 -4.36%가 "약세")', async () => {
  const word = (p) => src.computeMood([{ name: '코스피', symbol: '^KS11', changePct: p, marketStatus: 'OPEN' }], 20).summary.split(' · ')[0];
  assert.deepEqual([-4.36, -2, -1.99, -0.3, -0.29, 0, 0.29, 0.3, 1.09, 1.99, 2, 2.63].map(word), ['코스피 급락(-4.36%)', '코스피 급락(-2.00%)', '코스피 약세(-1.99%)', '코스피 약세(-0.30%)', '코스피 보합(-0.29%)', '코스피 보합(0.00%)',
    '코스피 보합(0.29%)', '코스피 강세(0.30%)', '코스피 강세(1.09%)', '코스피 강세(1.99%)', '코스피 급등(2.00%)', '코스피 급등(2.63%)']);
});
await test('시장 분위기 VIX 말(108차): 높이는 수준 말(25 이상 높음·20 이상 다소 높음·그 아래 안정) · 그날 ±10% 넘게 움직였을 때만 급등·급락(11/24 VIX -25.83%에 "VIX 급등(26.6)"이었다)', async () => {
  const vix = (v, p) => src.computeMood([{ name: '코스피', symbol: '^KS11', changePct: -5.58, marketStatus: 'OPEN' }], v, p).summary.split(' · ')[1].split(' → ')[0];
  assert.deepEqual([[26.36, -0.98], [26.62, -25.83], [29.41, 10.48], [25, 9.99], [24.9, -9.99], [22, -10], [20, undefined], [19.9, 3.58], [18.31, 10], [17.49, -10.12], [17, null]].map(([v, p]) => vix(v, p)),
    ['VIX 높음(26.4)', 'VIX 급락(26.6)', 'VIX 급등(29.4)', 'VIX 높음(25.0)', 'VIX 다소 높음(24.9)', 'VIX 급락(22.0)', 'VIX 다소 높음(20.0)', 'VIX 안정(19.9)', 'VIX 급등(18.3)', 'VIX 급락(17.5)', 'VIX 안정(17.0)']);
  // 봇 시장 파일 — 야후 VIX 등락도 넘긴다(가짜 VIX 20.3이 -25%)
  const root = workspace();
  await pipeline(root, { usPct: { '^VIX': -25 } });
  const m = read(root, 'market.json');
  assert.ok(m.mood.summary.includes(' · VIX 급락(20.3) → '), m.mood.summary);
});
await test('이유(99차): 지수와 같은 방향으로 더 움직인 종목은 이유 기사가 없거나 나열·전망 글·물음 제목뿐이면 "코스피 -5.37%보다 7.84%p 더 하락"(화면·급등락 기록) · AI 꺼 둔 종목은 "AI 꺼 둠" · "…나"로 끝나는 물음은 맨 뒤 · 가격 화살표·잭팟·호조·먹구름도 호재·악재 낱말', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const fmt = appJs.slice(appJs.indexOf('function fmtPct('), appJs.indexOf('function dirClass('));
  const escFn = appJs.slice(appJs.indexOf('function esc('), appJs.indexOf('\n', appJs.indexOf('function esc(')));
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd };
  const f = vm.runInNewContext(fmt + '\n' + escFn + '\n' + block + '\n' + why + '; ({ whyCell, vsMarket, weakTitle })', ctx);
  let ip = -5.37;
  const q = (pct, name = '한화솔루션', ai) => ({ code: 'B', name, market: 'KR', exch: 'KOSPI', ok: true, changePct: pct, asOf: new Date().toISOString(), ...(ai === false ? { ai } : {}) });
  const cell = (pct, name, ai) => { const x = q(pct, name, ai); return f.whyCell(x, f.vsMarket(x, [{ symbol: '^KS11', changePct: ip }])); };
  const news = (title) => { ctx.state.news.B = { items: title ? [{ title, pubMs: Date.now() - 600e3, sentiment: { tone: 'neutral' } }] : [] }; };
  // 실제 11/20 — 코스피 -5.37%에 한화솔루션 -6.59%의 이유가 Simply Wall St 물음 글, LS ELECTRIC -9.35%의 이유가 '…'잭팟' 터지나'였다
  news('지금이 한화솔루션(KRX:009830)을 살펴볼 적기일까요?');
  assert.ok(cell(-6.59).includes('코스피 -5.37%보다 1.22%p 더 하락 — 종목만의 이유 기사 없음(AI 대기)'), cell(-6.59));
  assert.ok(cell(-6.59, '한화솔루션', false).includes('— 종목만의 이유 기사 없음(AI 꺼 둠)'), 'AI 꺼 둔 종목: ' + cell(-6.59, '한화솔루션', false));
  news("\"없어서 못 판다\" 미국 전력망 슈퍼사이클… 효성중공업·LS ELECTRIC '잭팟' 터지나");
  assert.ok(cell(-9.35, 'LS ELECTRIC').includes('코스피 -5.37%보다 3.98%p 더 하락'), "'…나'로 끝나는 물음 → 시장 흐름: " + cell(-9.35, 'LS ELECTRIC'));
  news('한화솔루션, 마천1구역 입찰 불참');
  assert.ok(cell(-6.59).includes('한화솔루션, 마천1구역 입찰 불참'), '방향 모를 기사(물음·나열 아님)는 그대로');
  news('');
  assert.ok(cell(-13.21, '대덕전자', false).includes('코스피 -5.37%보다 7.84%p 더 하락 — 종목만의 이유 기사 없음(AI 꺼 둠)'), '이유가 없을 때도: ' + cell(-13.21, '대덕전자', false));
  assert.ok(cell(-5.0).includes('코스피 -5.37% 흐름 — 종목만의 이유 기사 없음') && !cell(-5.0).includes('AI'), '시장보다 덜 움직였으면 예전처럼(31차)');
  ip = 2;
  assert.ok(cell(5).includes('코스피 +2.00%보다 3.00%p 더 상승 — 종목만의 이유 기사 없음(AI 대기)'), '오른 날: ' + cell(5));
  assert.ok(cell(-5).includes('아직 이유 정보가 없어요(뉴스·공시·AI 대기)'), '지수와 반대 방향이면 시장 흐름 아님');
  ip = -0.5;
  assert.ok(cell(-5).includes('아직 이유 정보가 없어요(뉴스·공시·AI 대기)') && cell(-5, 'x', false).includes('아직 이유 정보가 없어요(뉴스·공시 대기 · AI 꺼 둠)'), '지수가 1% 안쪽이면 예전처럼 · AI 꺼 둔 종목');
  news('지금이 한화솔루션(KRX:009830)을 살펴볼 적기일까요?');
  assert.ok(cell(-5).includes('살펴볼 적기일까요?'), '지수가 1% 안쪽이면 물음 글도 마지막 이유로 그대로');
  // '…나'로 끝나는 물음 — 봇·화면 같게(실제 10/20~11/20 제목) · 증권사 출처 '-하나'·'늘어나'·가운데 물음은 아님
  for (const [t, w] of [["\"없어서 못 판다\" 미국 전력망 슈퍼사이클… 효성중공업·LS ELECTRIC '잭팟' 터지나", true], ['SK하이닉스, 저점서 20% 반등…주가 재평가 본격화하나', true],
    ['“삼전 31만원 vs 67만원·닉스 160만원 vs 470만원”…누구 말 믿어야 하나', true], ['"한화오션, 환율·일회성 비용에 3분기 실적 부진…목표가↓"-하나', false],
    ['삼전·닉스 급락, 직원들 성과급 주식 수는 늘어나', false], ['한화솔루션, 부진 털고 부활하나...신재생에너지 수익성 개선에 3분기 흑자전환', false]]) {
    assert.equal(src.weakTitle(t), w, '봇: ' + t); assert.equal(f.weakTitle(t), w, '화면: ' + t);
  }
  // 호재·악재 낱말 — 가격 화살표·잭팟·대박·호조·청신호·먹구름·직격탄·적신호(실제 10/20~11/20 제목)
  for (const [t, l] of [['삼성E&A 6만2700원으로 2.18%↓…수주·주주환원 효과는 후속 확인', '중립'], ['LS ELECTRIC 10.25%↓…11만6500원서 전력기기 수급 시험', '악재'],
    ['효성중공업 177만6000원…전력기기 기대에 1.72%↑', '호재'], ["\"없어서 못 판다\" 미국 전력망 슈퍼사이클… 효성중공업·LS ELECTRIC '잭팟' 터지나", '호재'],
    ["[단독] DL이앤씨·두산에너빌 파트너 '엑스에너지' 대박 예고...아마존과 SMR 프로젝트 파트너십", '호재'], ['한화솔루션, 3분기 영업익 905억원…태양광 사업 호조', '호재'],
    ['삼성전자·SK하이닉스 수급 청신호', '호재'], ['2.5조 현금화 나선 LG화학…LG엔솔 주가엔 ‘오버행’ 먹구름', '악재'],
    ['“환율·비용 직격탄에 꺾인 3분기 실적…하지만 한화오션엔 ‘3년치 곳간’이 있다”', '악재'], ['현대차, 美 관세에 수익성 적신호', '악재']]) assert.equal(src.tagSentiment(t).label, l, t);
  // 급등락 기록 — 같은 기준(코스피 -6%에 삼성전자 -8%)
  const list = { v: 2, kr: [['005930', '삼성전자', 'KOSPI', 1], ['000660', 'SK하이닉스', 'KOSPI', 2]], us: [['AAPL', '애플', 'Apple Inc.', 'NASDAQ', 1]], meta: {} };
  const item = (t) => '<item><title>' + t + ' - 테스트일보</title><link>https://news.example.com/1</link><pubDate>' + PUB10 + '</pubDate><source url="https://news.example.com">테스트일보</source></item>';
  const newsOf = (tail) => (m, u) => text('<?xml version="1.0"?><rss><channel>' + (tail ? item(queryName(u) + tail) : '') + '</channel></rss>');
  const base = { gemini: () => text('upstream error', 500), krAt: NOW_KR, idxPct: -6 };
  const mv = (root) => read(root, 'moves.json')['005930'][0];
  const ws = () => { const r = workspace(); writeData(r, 'stocklist.json', list); return r; };
  const BEY = '코스피 -6.00%보다 2.00%p 더 하락 — 종목만의 이유 기사 없음';
  for (const tail of [', 지금 살펴볼 적기일까요?', ', 미국에 공장 짓나']) {
    const r = ws();
    await pipeline(r, { ...base, krPct: { '005930': -8, '000660': 0.3 }, news: newsOf(tail) });
    assert.deepEqual(mv(r), { d: '20261015', p: -8, r: BEY, s: 'mkt' }, '물음 제목뿐 → 시장보다 더 움직인 폭: ' + tail);
  }
  const r2 = ws();
  writeData(r2, 'moves.json', { '005930': [{ d: '20261015', p: -7, r: '삼성전자, 미국에 공장 짓나', s: 'news' }] });
  await pipeline(r2, { ...base, krPct: { '005930': -8, '000660': 0.3 }, news: newsOf('') });
  assert.deepEqual([mv(r2).r, mv(r2).s], [BEY, 'mkt'], '예전 물음 제목 이유도 → 시장보다 더 움직인 폭');
  const r3 = ws();
  await pipeline(r3, { ...base, idxPct: 6, krPct: { '005930': 8, '000660': 0.3 }, news: newsOf('') });
  assert.deepEqual([mv(r3).r, mv(r3).s], ['코스피 +6.00%보다 2.00%p 더 상승 — 종목만의 이유 기사 없음', 'mkt'], '오른 날');
});
await test('방향 낱말(36차): 휘청·무너·붕괴·밀려·껑충·뛰었 · 환율 강세·약세는 종목 방향 아님 · 여러 종목 제목은 이름이 든 절로 · [마감분석] "…% 내린 …원 마감"은 시세 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews, priceOnly })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-10T09:30:00+09:00'), sentiment: src.tagSentiment(title) });
  const pick = (title, pct, names) => {
    const a = src.pickReasonNews([it(title)], pct, '20261110', kst, names), b = f.pickReasonNews([it(title)], pct, '20261110', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + title);
    return !!a;
  };
  // 실제 11/10 '왜 움직였나'에 붙었던 제목 — 오른 날의 이유가 아니다
  const opt = '[코스피 지수선물 옵션] 삼성SDI·효성중공업·삼양식품 휘청...한진칼·한미약품은 상승';
  assert.equal(pick(opt, 11.17, ['효성중공업']), false, '이름 바로 뒤 휘청');
  assert.equal(pick(opt, 7.35, ['삼성SDI']), false, '10자를 넘어도 같은 절의 휘청');
  assert.equal(pick(opt, 3, ['한미약품']), true, '다른 절의 상승은 그 종목 것');
  assert.equal(pick('19만 원 무너진 삼성전자…증권가 저가 매수론', 5.32, ['삼성전자']), false, '무너진');
  assert.equal(pick('한화證 “현대차, 원화 강세·원자재 부담…목표가 49만원으로 하향”', 3.13, ['현대차']), false, '원화 강세는 종목 강세 아님 — 목표가 하향');
  // 내림·오름 낱말
  // '가나 3% 내린 5만원'만이면 시세 안내(115차 — 꾸미는 꼴도 시세 말)라 호재·악재 낱말 없는 말('…공시 앞두고')을 붙여 방향 낱말만으로 본다
  // ('[속보] 두산에너빌리티 주가 장초반 9%대 껑충…VI 발동'도 165차에 '장초반·껑충'이 시세 말이 되어 시세 안내 — 같은 말을 붙임)
  for (const t of ['삼성전기, 80만원선까지 밀려', '코스피 5000선 붕괴에 가나 곤두박질', '가나 3% 내린 5만원…공시 앞두고', '가나 주가 주저앉아', '가나 5% 빠졌다']) { assert.equal(pick(t, 4, ['가나', '삼성전기']), false, '오른 날 제외: ' + t); assert.equal(pick(t, -4, ['가나', '삼성전기']), true, '내린 날 이유: ' + t); }
  for (const t of ['[속보] 두산에너빌리티 주가 장초반 9%대 껑충…공시 앞두고', '가나 하루 만에 30% 뛰었다', '가나 3% 오른 5만원…공시 앞두고', '가나 불기둥']) { assert.equal(pick(t, -4, ['가나', '두산에너빌리티']), false, '내린 날 제외: ' + t); assert.equal(pick(t, 4, ['가나', '두산에너빌리티']), true, '오른 날 이유: ' + t); }
  // 낱말 경계 — 뜻이 다른 말
  assert.equal(pick('가나 주문 밀려들어 공장 풀가동', 4, ['가나']), true, '밀려들어는 내림 아님');
  assert.equal(pick('가나 오른쪽 날개 신규 생산', -4, ['가나']), true, '오른쪽은 오름 아님');
  // 환율 말만 빼고 — 종목 강세는 그대로
  assert.deepEqual(['달러 강세 지속', '원화 약세 전망', '반도체주 강세', '가나 휘청', '가나 껑충'].map((t) => src.tagSentiment(t).tone), ['neutral', 'neutral', 'pos', 'neg', 'pos']);
  // 시세 안내
  for (const t of ['[마감분석] 두산에너빌리티 3.02% 내린 4만3350원 마감 : 기업주식정보', '[마감분석] 대덕전자 19.80% 급락 마감 7만9800원 기록']) { assert.equal(src.priceOnly(t), true, '봇: ' + t); assert.equal(f.priceOnly(t), true, '화면: ' + t); }
});
await test('뉴스 검색어(37차): 미국은 영문 이름·영문 별칭과 티커(영문 이름을 모르면 예전 검색어) · 3건이 안 되면 넓혀서 한 번 더(국내 이름·별칭, 미국 예전 검색어) · 합쳐서 고름 · 두 번째가 실패해도 첫 결과 유지', async () => {
  const qs = () => NET.calls.filter((u) => /news\.google\.com/.test(u)).map((u) => new URL(u).searchParams.get('q').replace(/\s+when:\S+/, ''));
  const items = [{ code: '005930', market: 'KR', name: '삼성전자' }, { code: '010120', market: 'KR', name: 'LS ELECTRIC' }, { code: 'PLUG', market: 'US', name: '플러그파워' }, { code: 'SPCX', market: 'US', name: '스페이스X' }, { code: 'AAPL', market: 'US', name: '애플' }];
  const list = { v: 2, kr: [], us: [['PLUG', '플러그 파워', 'Plug Power, Inc.', 'NASDAQ', 2], ['SPCX', '스페이스X', 'Space Exploration Technologies Corp. Class A', 'NASDAQ', 7]], meta: {} };
  const xml = (titles) => '<?xml version="1.0"?><rss><channel>' + titles.map((t, i) => '<item><title>' + t + ' - 일보' + '</title><link>https://news.example.com/' + encodeURIComponent(t) + i + '</link><pubDate>' + new Date(Date.now() - (i + 1) * 600e3).toUTCString() + '</pubDate><source url="https://news.example.com">일보</source></item>').join('') + '</channel></rss>';
  const many = (m, u) => { const q = new URL(u).searchParams.get('q'); const n = /삼성전자|LS/.test(q) ? (/LS/.test(q) ? 'LS ELECTRIC' : '삼성전자') : /Plug/.test(q) ? 'Plug Power' : /SpaceX/.test(q) ? 'SpaceX' : /AAPL/.test(q) ? 'AAPL' : '기타'; return text(xml([n + ' 수주 소식', n + ' 신공장 착공', n + ' 임원 인사'])); };
  const r1 = workspace(items);
  writeData(r1, 'stocklist.json', list);
  await pipeline(r1, { news: many, krPct: {}, usPct: {} });
  const q1 = qs();
  assert.ok(q1.includes('Plug Power PLUG stock') && q1.includes('SpaceX SPCX stock'), '영문 이름·영문 별칭 — ' + q1.join(' / '));
  assert.ok(q1.includes('애플 AAPL stock'), '영문 이름을 모르면 예전 검색어');
  assert.ok(q1.includes('삼성전자 주가') && q1.includes('LS ELECTRIC 주가'));
  assert.ok(!q1.some((q) => q.includes('플러그파워 PLUG')) && !q1.some((q) => / OR /.test(q)), '3건이면 넓혀 찾지 않음 — ' + q1.join(' / '));
  // 적으면 넓혀서 — 첫 검색 1건 + 두 번째 다른 기사 = 합침
  const thin = (m, u) => {
    const q = new URL(u).searchParams.get('q').replace(/\s+when:\S+/, '');
    if (q === 'LS ELECTRIC 주가') return text(xml(['LS ELECTRIC 주가 급등 배경']));
    if (q === 'LS ELECTRIC OR LS일렉트릭') return text(xml(['LS일렉트릭, 북미 변압기 수주', 'LS ELECTRIC 주가 급등 배경']));
    if (q === 'Plug Power PLUG stock') return text(xml([]));
    if (q === '플러그파워 PLUG stock') return text(xml(['Why PLUG stock jumped today']));
    if (q === 'SpaceX SPCX stock') return text(xml(['SpaceX wins contract']));
    if (q === '스페이스X SPCX stock') return text('error', 500);
    return text(xml([]));
  };
  const r2 = workspace(items);
  writeData(r2, 'stocklist.json', list);
  await pipeline(r2, { news: thin, krPct: {}, usPct: {} });
  const n2 = read(r2, 'news.json'), q2 = qs();
  assert.ok(q2.includes('LS ELECTRIC OR LS일렉트릭') && q2.includes('플러그파워 PLUG stock'), '넓혀서 한 번 더 — ' + q2.join(' / '));
  assert.deepEqual(n2['010120'].items.map((x) => x.title).sort(), ['LS ELECTRIC 주가 급등 배경', 'LS일렉트릭, 북미 변압기 수주'].sort(), '합치고 같은 기사는 하나');
  assert.deepEqual(n2.PLUG.items.map((x) => x.title), ['Why PLUG stock jumped today'], '영문 검색이 0건이어도 예전 검색어로');
  assert.deepEqual([n2.SPCX.ok, n2.SPCX.items.map((x) => x.title)], [true, ['SpaceX wins contract']], '두 번째가 실패해도 첫 결과 유지');
});
await test('무산 말(117차): 수주·계약·승인·협상 뒤 불발·무산·실패·결렬·해지는 악재(좋은 낱말은 빼고 셈)·흔들은 악재 · 흔들리지 않는·흔들림 없는·흔들려도·경쟁입찰 무산·상장 중단은 그대로 · 오른 날 이유 아님 · 봇·화면 같음', async () => {
  const tone = (t) => src.tagSentiment(t).tone;
  // 실제 11/26 기사 — 11/27 한화오션 +7.00%의 '왜 움직였나'에 떴다('수주'만 보고 호재)
  const hw = '한화오션, 6800억 수주 불발…4조원대 사업도 흔들';
  assert.deepEqual([tone(hw), src.tagSentiment(hw).keywords.join(',')], ['neg', '불발,흔들'], '무산 말만 셈 — 표시 낱말도 제목에 있는 말');
  assert.deepEqual(['삼성중공업 LNG선 수주 실패', '가나, 1천억 공급계약 해지', 'FDA 승인 불발에 하한가', '두산에너빌리티·대우건설, 체코 원전 시공협상 결렬', '체코 원전 시공 계약 무산…대우건설·두산에너빌리티 주가 급락',
    '한화임팩트 지분 매각 불발된 한화솔루션, PRS 활용 검토', 'SK하이닉스, 실적 잔치에 주가 흔들…중복 상장 논란', '가나 수주전 불발'].map(tone), ['neg', 'neg', 'neg', 'neg', 'neg', 'neg', 'neg', 'neg']);
  assert.deepEqual([src.tagSentiment('삼성중공업 LNG선 수주 실패').keywords.join(','), src.tagSentiment('가나, 1천억 공급계약 해지').keywords.join(',')], ['불발', '취소'], "'실패'는 '불발', '해지'는 '취소'로 셈");
  // 119차 — '신주인수권부사채'·'무인수상함' 속 '인수'는 인수합병이 아님(실제 11/27·11월)
  assert.deepEqual(['심텍, 1500억원 규모 영구 신주인수권부사채 사모 발행 결정', 'HD현대중공업·안두릴, 600t급 무인수상함 진수…내년 초 미국서 시험', '가나, 경쟁사 인수 추진'].map(tone), ['neutral', 'neutral', 'pos']);
  // 그대로 — 흔들리지 않는·흔들림 없는·흔들려도 · 경쟁입찰 무산(단독 응찰) · 상장 중단(쪽마다 뜻이 갈림) · 수주 기대
  assert.deepEqual(['[TECH한주] 엔비디아 위기에도 흔들리지 않는 HBM 적층 기술의 절대 강자 ‘한미반도체’', "[리포트 브리핑]HD건설기계, '일시적 물류 차질, 흔들림 없는 성장과 엔진' 목표가 140,000원 - 신한투자증권",
    '"주가 흔들려도 걱정 없다?"…삼전닉스 \'역대급 전망\'에 깜짝 [종목+]', '1.6조 목동4단지 현대건설만 입찰…경쟁입찰 또 무산', 'SK하이닉스, 솔리다임 美 상장 검토 중단…"기존 주주 이익 고려"', '수주 기대감에 상승'].map(tone),
    ['neutral', 'pos', 'neutral', 'neutral', 'neutral', 'pos']);
  // 이유 고르기 — 오른 날엔 이유 아님 · 내린 날엔 이유(봇·화면 같음)
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const list = [{ title: hw, pubMs: T('2026-11-27T09:30:00+09:00'), sentiment: src.tagSentiment(hw) }];
  for (const [pct, want] of [[7, null], [-3, hw]]) {
    const a = src.pickReasonNews(list, pct, '20261127', kst, ['한화오션']), b = f.pickReasonNews(list, pct, '20261127', kst, ['한화오션']);
    assert.equal(a ? a.title : null, want, `${pct > 0 ? '오른' : '내린'} 날`);
    assert.equal(b ? b.title : null, want, `화면 ${pct > 0 ? '오른' : '내린'} 날`);
  }
});
await test('방향 낱말(38차): 증발·반토막·들썩 · 낮춰·물린·눈물 / 쾌재·높여·수혜 · "무슨 일이"·"…할까…"는 원인을 말하지 않아 맨 뒤 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-10T09:30:00+09:00'), sentiment: src.tagSentiment(title) });
  const pick = (titles, pct, names) => {
    const list = titles.map(it), a = src.pickReasonNews(list, pct, '20261110', kst, names), b = f.pickReasonNews(list, pct, '20261110', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + titles.join(' / '));
    return a ? a.title : null;
  };
  // 실제 11/10 삼성SDI +6.14%에 붙은 제목 — 내림 말(증발) + 원인을 말하지 않는 꼭지(무슨 일이)
  const sdi = '사흘 만에 시총 10조 증발…삼성SDI에 무슨 일이 [이런국장 저런주식]';
  assert.equal(pick([sdi], 6.14, ['삼성SDI']), null, '오른 날 증발 기사는 이유 아님');
  assert.equal(pick([sdi, '삼성SDI 업황 점검'], -6, ['삼성SDI']), '삼성SDI 업황 점검', "내린 날이어도 '무슨 일이'는 맨 뒤");
  assert.equal(pick([sdi], -6, ['삼성SDI']), sdi, '그것뿐이면 그것');
  for (const [t, up] of [["하반기 '반토막' 145종목 … 가나도 못 피했다", false], ['신재생에너지 관련주 들썩…가나 주목', true], ['메리츠증권 가나 목표가 14만원서 12만원으로 낮춰', false],
    ['반도체 특수에 가나 쾌재', true], ['가나 목표가 높여', true], ['가나 250층 물린 개미의 눈물', false]]) {
    assert.equal(pick([t], up ? -3 : 3, ['가나']), null, '반대 방향 제외: ' + t);
    assert.equal(pick([t], up ? 3 : -3, ['가나']), t, '같은 방향 이유: ' + t);
  }
  assert.equal(pick(['가나, 월요일 주가 반전할까…미 해군 고위급 방한', '가나 업황 점검'], 3, ['가나']), '가나 업황 점검', "'…할까…'도 맨 뒤");
  // 호재·악재 낱말이 맞서면(악재 1·호재 1 = 중립) 방향 낱말이 정한다
  assert.equal(pick(['가나 시총 10조 증발…신제품 기대'], 3, ['가나']), null, '증발 — 호재 낱말이 있어도 내림');
  assert.equal(pick(['가나 주가 반토막…수주 기대'], 3, ['가나']), null, '반토막 — 호재 낱말이 있어도 내림');
  assert.equal(pick(['가나 관련주 들썩…규제 우려'], -3, ['가나']), null, '들썩 — 악재 낱말이 있어도 오름');
  assert.deepEqual(['시총 10조 증발', '관련주 들썩', '목표가 낮춰', '수혜 기대'].map((t) => src.tagSentiment(t).tone), ['neg', 'pos', 'neg', 'pos']);
});
await test('이유(39차): 채용(공채)·사내 행사 기사도 이유 후보에서 뺌 — 사업 기사(채용 플랫폼 진출 등)는 그대로 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-10T09:30:00+09:00'), sentiment: { tone: 'neutral' } });
  const pick = (titles, pct) => {
    const list = titles.map(it), a = src.pickReasonNews(list, pct, '20261110', kst, []), b = f.pickReasonNews(list, pct, '20261110', kst, []);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + titles.join(' / '));
    return a ? a.title : null;
  };
  // 실제 11/10 뉴스 목록 제목
  for (const t of ['안랩, 하반기 공채…전 직군 두 자릿수 모집', '안랩·클라우드메이트 하반기 공채…29일까지 접수', "HD현대중공업, '난타' 공연 관람...내·외국인 근로자 화합 목적",
    'K리그-HD현대일렉트릭, 베트남 껀터서 축구 교실', '한화오션 현직자가 알려주는 실속 직업훈련 ‘주목’', '가나, 신입사원 채용 공고', '가나 인턴 모집']) {
    assert.equal(pick([t, '가나 업황 점검'], 3), '가나 업황 점검', '이유 아님: ' + t);
    assert.equal(pick([t], 3), null, '그것뿐이어도 이유 아님: ' + t);
  }
  for (const t of ['가나, AI 채용 플랫폼 사업 진출', '가나 신공장 착공']) assert.equal(pick([t], 3), t, '사업 기사는 그대로: ' + t);
});
await test('AI 종합분석 순서(40차): 시장과 비슷하게 움직인 종목(시장 따라)은 맨 뒤 — 그 종목만의 이유가 있는 종목 먼저(무료 한도) · 상장 시장을 모르면 등락 순', async () => {
  const geminiNames = () => NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && !b.includes('뉴스 목록')).map((b) => (b.match(/'(삼성전자|SK하이닉스|애플)'/) || [])[1]).filter(Boolean);
  const list = { v: 2, kr: [['005930', '삼성전자', 'KOSPI', 1], ['000660', 'SK하이닉스', 'KOSPI', 2]], us: [], meta: {} };
  // 코스피 +5.5% · 삼성전자 +6%(시장 따라 — 차이 0.5%p) · SK하이닉스 +3%(차이 -2.5%p — 그 종목만의 움직임)
  const r1 = workspace();
  writeData(r1, 'stocklist.json', list);
  await pipeline(r1, { idxPct: 5.5, krPct: { '005930': 6, '000660': 3 }, krAt: NOW_KR });
  assert.deepEqual(geminiNames().slice(0, 2), ['SK하이닉스', '삼성전자'], '시장 따라는 맨 뒤');
  // 상장 시장을 모르면(검색 목록 없음) 많이 움직인 순서 그대로
  const r2 = workspace();
  await pipeline(r2, { idxPct: 5.5, krPct: { '005930': 6, '000660': 3 }, krAt: NOW_KR });
  assert.deepEqual(geminiNames().slice(0, 2), ['삼성전자', 'SK하이닉스'], '시장을 모르면 등락 순');
});
await test('이유·뉴스(41차): 시세 안내 "…원 10,000원 6.22% 상승" · 유튜브 낚시 제목은 스팸 · "주가 전망."·"…봤더니"는 맨 뒤 · "·"로 4종목 넘게 나열은 나열 기사 · 산학협력·인재 양성은 이유 아님 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews, priceOnly })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-10T09:30:00+09:00'), sentiment: { tone: 'neutral' } });
  const pick = (titles, pct, names = []) => {
    const list = titles.map(it), a = src.pickReasonNews(list, pct, '20261110', kst, names), b = f.pickReasonNews(list, pct, '20261110', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + titles.join(' / '));
    return a ? a.title : null;
  };
  // 실제 11/10 '왜 움직였나'에 붙었던 제목
  const price = '한미반도체 주가, 11월 10일 장중 170,700원 10,000원 6.22% 상승';
  assert.equal(src.priceOnly(price), true); assert.equal(f.priceOnly(price), true);
  assert.equal(src.priceOnly('한미반도체 주가, 11월 10일 장중 170,700원 6.22% 상승'), true, '예전 꼴도 그대로');
  const yt = 'SK텔레콤 주가 전망. 오늘 심상치 않았죠? 가장 중요한 시기입니다. 반드시 체크해보세요. #k인베스터랩 #sk텔레콤 #sk텔레콤주가전망';
  for (const t of [yt, '[SK텔레콤 주가전망] *오후 속보* 이 영상 주가 예측 모든걸 담았습니다, 틀리면 채널 지웁니다', '[LG에너지솔루션 주가전망] *새벽 속보* 와..이번주 실적발표'])
    assert.equal(src.SPAM_RE.test(t), true, '유튜브 낚시: ' + t);
  for (const t of ['SK텔레콤, 구독 서비스 출시', '삼성전자 #갤럭시 신제품 공개', '[속보] 두산에너빌리티 주가 장초반 9%대 껑충']) assert.equal(src.SPAM_RE.test(t), false, '보통 기사: ' + t);
  assert.equal(pick(['SK텔레콤 주가 전망, 반등 이어질까', 'SK텔레콤 업황 점검'], 3), 'SK텔레콤 업황 점검', '주가 전망 글은 맨 뒤');
  assert.equal(pick(['"주당 2,500원 나옵니다.." 현대차 11월 배당, 60대 100주 계산해봤더니', '현대차 업황 점검'], 2, ['현대차']), '현대차 업황 점검', '…봤더니 해설은 맨 뒤');
  assert.equal(pick(['[N2 증시 풍향계] 삼성전자·SK하이닉스·한진칼·대한항공·NHN ‘강세’', 'SK하이닉스 신공장 착공'], 6, ['SK하이닉스']), 'SK하이닉스 신공장 착공', '나열 기사는 맨 뒤');
  // 꼭지 이름 없이 가운뎃점만으로도(62차 — 위 제목은 42차부터 '풍향계' 꼭지 규칙에도 걸려 가운뎃점 규칙이 가려져 있었다)
  assert.equal(pick(['삼성전자·SK하이닉스·한진칼·대한항공·NHN 동반 강세', 'SK하이닉스 신공장 착공'], 6, ['SK하이닉스']), 'SK하이닉스 신공장 착공', '가운뎃점 4종목 넘게 나열은 맨 뒤');
  assert.equal(pick(["[특징주] 삼성전자·SK하이닉스, 美 기술주 급반등.. 동반 '강세'", '삼성전자 신공장 착공'], 5, ['삼성전자']), "[특징주] 삼성전자·SK하이닉스, 美 기술주 급반등.. 동반 '강세'", '두 종목은 나열 아님');
  assert.equal(pick(['재능대·유진로봇, 로봇·AI 실무인재 양성 산학협력 협약'], 7, ['유진로봇']), null, '산학협력·인재 양성은 이유 아님');
});
await test('이유(42차): "미미" 평가는 악재 · "‘이것’을 봐라" 낚시 해설·[CEO 탐구생활]·[증시 풍향계] 기획 꼭지는 맨 뒤 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-10T09:30:00+09:00'), sentiment: src.tagSentiment(title) });
  const pick = (titles, pct, names = []) => {
    const list = titles.map(it), a = src.pickReasonNews(list, pct, '20261110', kst, names), b = f.pickReasonNews(list, pct, '20261110', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + titles.join(' / '));
    return a ? a.title : null;
  };
  // 실제 11/10 제목
  assert.equal(src.tagSentiment("한화오션 미국 해군 중형상륙함 수주는 '미미' 평가").tone, 'neutral', '수주(호재)와 미미(악재)가 맞섬');
  for (const t of ['삼전닉스 올해 200조 주주환원에…“주가, 자사주 매입 아닌 ‘이것’을 봐라”', '곽동신 한미반도체 회장, HBM 장비 혁신 주도⋯3년 연속 매출 신기록 가시권 [CEO 탐구생활]', '[N2 증시 풍향계] 가나 ‘강세’'])
    assert.equal(pick([t, '가나 업황 점검'], 6, ['가나']), '가나 업황 점검', '맨 뒤: ' + t);
  assert.equal(pick(['[특징주] 가나 신공장 착공에 강세', '가나 업황 점검'], 6, ['가나']), '[특징주] 가나 신공장 착공에 강세', '사실을 전하는 꼭지는 그대로');
});
await test('뉴스 기간·지금 가격 끝값(43차): 뉴스는 마지막 거래일 기준(같은 날 2일 · 하루 지날 때마다 +1 · 최대 5일 · 156차: 월요일엔 시세 시각이 오늘이어도 금요일 기사까지 4일) · 기간 수익률·예측·차트는 그날 봉 대신 지금 가격(개장 전·첫 체결 전은 그대로)', async () => {
  const days = () => NET.calls.filter((u) => /news\.google\.com/.test(u)).map((u) => new URL(u).searchParams.get('q')).filter((q) => /삼성전자 주가/.test(q)).map((q) => (q.match(/when:(\d)d/) || [])[1]);
  const r1 = workspace();
  await pipeline(r1, { krAt: NOW_KR });
  assert.deepEqual([...new Set(days())], ['2'], '같은 날이면 2일');
  const r2 = workspace();
  await pipeline(r2, { krAt: NOW_KR, krStatus: 'CLOSE' }, NOW_KR + 3 * 1440 * MIN); // 목요일 시세를 일요일에
  assert.deepEqual([...new Set(days())], ['5'], '사흘 지나면 5일');
  const r3 = workspace();
  await pipeline(r3, { krAt: NOW_KR, krStatus: 'CLOSE' }, NOW_KR + 1440 * MIN);
  assert.deepEqual([...new Set(days())], ['3'], '하루 지나면 3일');
  const r4 = workspace();
  await pipeline(r4, { krAt: NOW_KR, krStatus: 'CLOSE' }, NOW_KR + 6 * 1440 * MIN);
  assert.deepEqual([...new Set(days())], ['5'], '엿새가 지나도 5일(상한)');
  // 156차 — 월요일엔 시세 시각이 오늘이어도(장중 · 넥스트레이드 프리마켓 08:00~의 시세 시각) 금요일 기사까지: 앞 평일까지 날 수 + 1 = 4일
  const MON = NOW_KR + 4 * 1440 * MIN; // 10/19(월) 12:00
  const r5 = workspace();
  await pipeline(r5, { krAt: MON }, MON);
  assert.deepEqual([...new Set(days())], ['4'], '월요일 장중이면 4일(금요일 기사까지 — 예전 2일은 토요일부터)');
  const r6 = workspace();
  await pipeline(r6, { krAt: MON - 211 * MIN, krStatus: 'PREOPEN' }, MON - 211 * MIN);
  assert.deepEqual([...new Set(days())], ['4'], '월요일 개장 전 — 시세 시각이 오늘 08:29(넥스트레이드 프리마켓)여도 4일');
  const r7 = workspace();
  await pipeline(r7, { krAt: MON + 1440 * MIN }, MON + 1440 * MIN);
  assert.deepEqual([...new Set(days())], ['2'], '화요일 장중은 그대로 2일');
  // 화면 — 그날 봉은 지금 가격으로, 없으면 덧붙임
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ liveSeries })', {});
  const d = (s) => T(s + 'T00:00:00Z'); // 야후 일봉 시각(한국 09:00)
  const h = { closes: [100, 101, 102], dates: [d('2026-11-06'), d('2026-11-09'), d('2026-11-10')] };
  const q = (x) => ({ ok: true, market: 'KR', price: 110, volume: 100, marketStatus: 'OPEN', asOf: '2026-11-10T10:30:00+09:00', ...x });
  const plain = (x) => JSON.parse(JSON.stringify(x));
  assert.deepEqual(plain(f.liveSeries(q(), h)), { closes: [100, 101, 110], dates: [h.dates[0], h.dates[1], T('2026-11-10T10:30:00+09:00')] }, '그날 봉 → 지금 가격');
  assert.deepEqual(plain(f.liveSeries(q(), { closes: [100, 101], dates: [h.dates[0], h.dates[1]] })).closes, [100, 101, 110], '그날 봉이 아직 없으면 덧붙임');
  assert.deepEqual(plain(f.liveSeries(q({ marketStatus: 'PREOPEN', asOf: '2026-11-11T08:30:00+09:00' }), h)).closes, [100, 101, 102], '개장 전은 그대로');
  assert.deepEqual(plain(f.liveSeries(q({ volume: null }), h)).closes, [100, 101, 102], '첫 체결 전은 그대로');
  assert.deepEqual(plain(f.liveSeries(q({ asOf: '2026-11-09T15:30:00+09:00' }), h)).closes, [100, 101, 102], '일봉이 더 새로우면 그대로');
  assert.deepEqual(plain(f.liveSeries(q({ ok: false }), h)).closes, [100, 101, 102], '시세 실패면 그대로');
  assert.equal(f.liveSeries(q(), null), null);
});
await test('AI 입력 과거 흐름(44차): 1주·1개월·3개월·고점 대비도 지금 가격 끝값(그날 봉 대신 · 없으면 덧붙임 · 개장 전·첫 체결 전은 그대로) · 실제 요청 본문도', async () => {
  const d = (s) => T(s + 'T00:00:00Z');
  const dates = Array.from({ length: 70 }, (_, i) => d('2026-08-01') + i * 86400e3);
  const closes = dates.map(() => 100);
  const lastDay = new Date(dates[69] + 9 * 3600e3).toISOString().slice(0, 10);
  const q = (x) => ({ ok: true, market: 'KR', price: 110, volume: 1, marketStatus: 'OPEN', asOf: lastDay + 'T10:30:00+09:00', ...x });
  const st = src.historyStats({ closes, dates }, q());
  assert.deepEqual([Math.round(st.w1), Math.round(st.m1), Math.round(st.m3), Math.round(st.fromHigh)], [10, 10, 10, 0], '그날 봉 → 지금 가격 110');
  assert.equal(src.liveCloses({ closes, dates }, q()).length, 70, '바꿈(길이 그대로)');
  const next = new Date(dates[69] + 86400e3 + 9 * 3600e3).toISOString().slice(0, 10);
  assert.equal(src.liveCloses({ closes, dates }, q({ asOf: next + 'T10:30:00+09:00' })).length, 71, '그날 봉이 없으면 덧붙임');
  assert.equal(src.liveCloses({ closes, dates }, q({ marketStatus: 'PREOPEN' })).at(-1), 100, '개장 전은 그대로');
  assert.equal(src.liveCloses({ closes, dates }, q({ volume: null })).at(-1), 100, '첫 체결 전은 그대로');
  assert.equal(Math.round(src.historyStats({ closes, dates }).w1), 0, '시세를 안 넘기면 예전처럼 일봉만');
  // 실제 AI 요청 본문 — 과거 흐름 줄이 지금 가격 기준
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.aiStockAnalysis({ quote: { ...q(), code: '005930', name: '가나', changePct: 10, high: 111, low: 100 }, news: { items: [] }, flow: null, history: { closes, dates }, disclosures: null, schedule: [], now: T(lastDay + 'T10:31:00+09:00') });
  const body = NET.bodies.find((b, i) => isGemini(NET.calls[i])) || '';
  assert.ok(body.includes('과거 흐름: 1주 +10.0% · 1개월 +10.0% · 3개월 +10.0% · 6개월 고점대비 +0.0%'), body.slice(0, 700));
});
await test('이유·뉴스(45차): 시세 페이지는 뉴스에서 뺌 · 제목 끝 매체 꼭지(" : 금융") 뗌 · MarketWatch 자동 시세 기사·"Moved Up by 3.24% on Nov 9"는 시세 안내 · [장중수급포착]·[거래소 외국인]·[공매도 브리핑]·[MK시그널]·Price Forecast·Trending Stock은 맨 뒤 · 브랜드평판은 이유 아님 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews, priceOnly })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-10T10:30:00+09:00'), sentiment: src.tagSentiment(title) });
  const pick = (titles, pct, names = []) => {
    const list = titles.map(it), a = src.pickReasonNews(list, pct, '20261110', kst, names), b = f.pickReasonNews(list, pct, '20261110', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + titles.join(' / '));
    return a ? a.title : null;
  };
  // 시세 안내(봇·화면 같게) — 실제 11/10 제목과 MarketWatch 자동 기사 꼴
  for (const t of ['Plug Power Inc. stock outperforms competitors on strong trading day', 'Apple Inc. stock rises Monday, outperforms market', 'Tesla Inc. stock falls Tuesday, still outperforms market',
    'Amazon.com Inc. stock underperforms Wednesday when compared to competitors', 'Nvidia Corp. stock outperforms market despite losses on the day',
    'Microsoft Corp Stock (MSFT) Moved Up by 3.24% on Nov 9: Facts Behind the Movement', 'Taiwan Semiconductor Manufacturing Co Ltd Stock (TSM) Opened Up by 3.14% on Nov 9: Drivers Behind the Movement']) {
    assert.equal(src.priceOnly(t), true, '시세 안내: ' + t); assert.equal(f.priceOnly(t), true, '시세 안내(화면): ' + t);
  }
  for (const t of ['Plug Power stock rises after earnings beat', 'Apple (NASDAQ:AAPL) Stock Price Down 1.5% After Analyst Downgrade', 'Stock Market Today, Nov. 9: Plug Power Rises 3.45% on Positioning Ahead of Q3 Report']) {
    assert.equal(src.priceOnly(t), false, '이유가 붙은 기사: ' + t); assert.equal(f.priceOnly(t), false, '이유가 붙은 기사(화면): ' + t);
  }
  assert.equal(pick(['Plug Power Inc. stock outperforms competitors on strong trading day', 'Stock Market Today, Nov. 9: Plug Power Rises 3.45% on Positioning Ahead of Q3 Report'], 3.45, ['Plug Power']),
    'Stock Market Today, Nov. 9: Plug Power Rises 3.45% on Positioning Ahead of Q3 Report', 'PLUG 11/9 — 자동 시세 기사 대신 이유가 붙은 기사');
  // 맨 뒤 — 실제 11/10 두산에너빌리티
  assert.equal(pick(['[장중수급포착] 두산에너빌리티, 외국인/기관 동시 순매수… 주가 +6.00%', "원전주 급등, 두산에너빌리티 9%·현대건설 8%대 상승…미국 '블루쓰나미' 이후 에너지 정책 변화 주목"], 7.2, ['두산에너빌리티']),
    "원전주 급등, 두산에너빌리티 9%·현대건설 8%대 상승…미국 '블루쓰나미' 이후 에너지 정책 변화 주목", '수급만 전하는 자동 기사는 맨 뒤');
  for (const [t, name, pct] of [['[MK시그널] 가나, 태양광 토탈 솔루션 프로바이더로의 도약 기대감 등에 주가상승률 26.90%', '가나', 3], ['[거래소 외국인] 가나·삼성전자우 사고 삼성전자 팔았다', '가나', -3],
    ['[공매도 브리핑] 11월6일 가나 2357억…외국인 비중 83%', '가나', -3], ['Gana Stock Price Forecast: Shares Could Gain Another 30%', 'Gana', 3], ['Gana, Inc. (GANA) Is a Trending Stock: Facts to Know Before Betting on It', 'Gana', 3]])
    assert.equal(pick([t, name + ' 업황 점검'], pct, [name]), name + ' 업황 점검', '맨 뒤: ' + t);
  assert.equal(pick(['[장중수급포착] 가나, 기관 5일 연속 순매수행진... 주가 +5.81%'], 5.6, ['가나']), '[장중수급포착] 가나, 기관 5일 연속 순매수행진... 주가 +5.81%', '다른 기사가 없으면 그대로');
  assert.equal(pick(['[이넷뉴스 브랜드평판] 가나, 에너지장비 상장기업 11월 1위'], 3, ['가나']), null, '브랜드평판 순위는 이유 아님');
  // 시세 페이지
  for (const t of ['NVIDIA Corporation (NVDA) Stock Price, News, Quote & History', 'Super Micro Computer, Inc. (SMCI) stock price, news, quote and history - Yahoo Finance', 'Taiwan Semiconductor Manufacturing (TSM) Stock Price, News & Analysis',
    'Microsoft (MSFT) Stock Price, Quote, News & History', 'Apple AAPL Stock Price and Chart | Live AAPL Quote Today', 'TSM Stock Price — TSMC Chart'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), true, '시세 페이지: ' + t);
  for (const t of ['Nvidia Stock Price Today: NVDA Rebounds 3% From $200 Support Level', 'AAPL Stock Price Target Hiked Ahead Of iPhone Launch', 'Analysts revise SMCI stock price target after Supermicro earnings', 'Nvidia stock falls as board probe exposes succession void for Jensen Huang'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), false, '기사: ' + t);
  // 봇 — 받을 때 시세 페이지는 빼고 제목 끝 매체 꼭지는 뗀다
  const item = (t, i) => '<item><title>' + t + ' - 테스트일보</title><link>https://news.example.com/x' + i + '</link><pubDate>' + RSS_PUB + '</pubDate><source url="https://news.example.com">테스트일보</source></item>';
  const feed = (ts) => text('<?xml version="1.0"?><rss><channel>' + ts.map(item).join('') + '</channel></rss>');
  const root = workspace();
  await pipeline(root, { news: (m, u) => {
    const q = new URL(u).searchParams.get('q');
    if (/AAPL/.test(q)) return feed(['Apple Inc. (AAPL) stock price, news, quote and history', 'Apple AAPL Stock Price and Chart | Live AAPL Quote Today', 'Apple (AAPL) wins EU approval for new chip plant', 'AAPL shares rise on iPhone demand', 'Apple AAPL supplier deal expands']);
    if (/삼성전자/.test(q)) return feed(['삼성전자 5%·SK하이닉스 8% 급등…반도체주 반등 : 금융', '삼성전자, 평택 새 공장 착공 : 기업·산업', '삼성전자 노조 임금 협상 타결']);
    return text(rss('', queryName(u)));
  } });
  const titles = (code) => (read(root, 'news.json')[code]?.items || []).map((x) => x.title);
  assert.ok(titles('AAPL').length >= 3 && !titles('AAPL').some((t) => src.QUOTE_PAGE_RE.test(t)), '시세 페이지 뺌: ' + titles('AAPL').join(' / '));
  assert.ok(titles('005930').includes('삼성전자 5%·SK하이닉스 8% 급등…반도체주 반등') && titles('005930').includes('삼성전자, 평택 새 공장 착공'), '매체 꼭지 뗌: ' + titles('005930').join(' / '));
});
await test('늦게 여는 날(46차): 수능일 10:00~16:30·새해 첫 거래일 10시 개장 — 장 시간·휴장 확인·예상 지수·집중 갱신·정규장 종가(봇)와 지연 경고·개장 전·체결 전 안내·20초 확인(화면)이 그날 장 시간 기준 · 표는 봇·화면 같음', async () => {
  const at = (s) => T(s + '+09:00');
  // 봇 — 장 시간 표
  assert.deepEqual(bud.krHours(at('2026-11-19T12:00:00')), [600, 990], '수능일');
  assert.deepEqual(bud.krHours(at('2027-01-04T09:30:00')), [600, 930], '새해 첫 거래일');
  assert.deepEqual(bud.krHours(at('2026-11-18T12:00:00')), [540, 930], '평일');
  assert.equal(bud.isKrSession(at('2026-11-19T09:30:00')), false, '수능일 10시 전은 장 밖');
  assert.equal(bud.isKrSession(at('2026-11-19T16:45:00')), true, '수능일은 16:30 마감 뒤 30분까지');
  assert.equal(bud.isKrSession(at('2026-11-18T16:45:00')), false, '평일은 16시까지');
  assert.equal(bud.closedCheckDay('KR', at('2026-11-19T09:30:00')), null, '수능일 10시 전엔 휴장 확인 안 함');
  assert.equal(bud.closedCheckDay('KR', at('2026-11-19T10:10:00')), '2026-11-19');
  assert.equal(bud.closedCheckDay('KR', at('2026-11-19T16:19:00')), '2026-11-19');
  assert.equal(bud.closedCheckDay('KR', at('2026-11-19T16:20:00')), null);
  // 예상 지수 — 개장 5분 전부터
  const pre = { symbol: '^KS11', name: '코스피', price: 5000, change: -100, changePct: -1.96, marketStatus: 'PREOPEN' };
  assert.equal(src.calmExpected([pre], at('2026-11-19T09:50:00'))[0].changePct, 0, '수능일 09:55 전은 되돌림');
  assert.equal(src.calmExpected([pre], at('2026-11-19T09:55:00'))[0].changePct, -1.96, '09:55부터 예상');
  assert.equal(src.calmExpected([pre], at('2026-11-18T09:50:00'))[0].changePct, -1.96, '평일은 08:55부터');
  // 집중 갱신 — 10시 개장이면 09:00~11:00(개장 첫 눈금 10:00:10 — 185차, 전엔 10:10:10까지 이어서)
  const q = (s) => ({ quotes: [{ code: '005930', market: 'KR', ok: true, marketStatus: s }] });
  assert.deepEqual(burst.burstPlan(at('2026-11-19T08:55:30'), q('PREOPEN')), { at: at('2026-11-19T09:00:10') }, '수능일 08:55 회차는 09:00:10 프리장 첫 눈금까지 기다림(193차 — 전엔 끝)');
  assert.deepEqual(burst.burstPlan(at('2026-11-19T08:54:30'), q('PREOPEN')), { stop: '창 밖' }, '수능일 08:54:30은 5분 넘게 남음');
  assert.deepEqual(burst.burstPlan(at('2026-11-19T09:55:30'), q('PREOPEN')), { at: at('2026-11-19T09:56:10') }, '09:55 회차');
  assert.deepEqual(burst.burstPlan(at('2026-11-19T09:59:30'), q('PREOPEN')), { at: at('2026-11-19T10:00:10') }, '10:00:10 첫 눈금은 이어서');
  assert.deepEqual(burst.burstPlan(at('2026-11-19T10:10:05'), q('OPEN')), { stop: '다음 회차' }, '10:10:10도 다음 회차(185차)');
  assert.deepEqual(burst.burstPlan(at('2026-11-19T10:00:16'), q('OPEN'), at('2026-11-19T09:55:50')), { stop: '개장 뒤 회차' }, '개장 전에 시작한 회차는 10:00:10까지(185차)');
  assert.deepEqual(burst.burstPlan(at('2026-11-19T09:04:20'), q('PREOPEN'), at('2026-11-19T09:00:50')), { stop: '다음 회차' }, '9시는 개장 순간이 아님');
  assert.deepEqual(burst.burstPlan(at('2026-11-19T10:14:20'), q('OPEN')), { stop: '다음 회차' });
  assert.deepEqual(burst.burstPlan(at('2026-11-19T10:59:20'), q('OPEN')), { stop: '창 끝' }, '11:00 넘는 눈금');
  // 정규장 종가 — 수능일 16:30 시세(시간외 단일가 17시 전)는 closeFix · 놓쳤으면 야후 일봉 종가(시각은 그날 마감 16:30)
  const kr = (root) => read(root, 'quotes.json').quotes.find((x) => x.code === '005930');
  const r1 = workspace();
  await pipeline(r1, { idxStatus: 'CLOSE', krAt: at('2026-11-19T16:30:00') }, at('2026-11-19T16:35:00'));
  assert.deepEqual([kr(r1).marketStatus, kr(r1).closeFix], ['CLOSE', 1], '수능일 16:30 값이 정규장 종가');
  const r2 = workspace();
  writeData(r2, 'quotes.json', { quotes: [{ market: 'KR', code: '005930', name: '삼성전자', ok: true, currency: 'KRW', price: 70800, prevClose: 67178, change: 3622, changePct: 5.39, volume: 1234567, marketStatus: 'CLOSE', asOf: '2026-11-19T17:55:00+09:00' }] });
  writeData(r2, 'history.json', { '005930': { dates: [T('2026-11-18T00:00:00Z'), T('2026-11-19T00:00:00Z')], closes: [67000, 69000] } });
  await pipeline(r2, { idxStatus: 'CLOSE', krAt: at('2026-11-19T18:00:00'), krExtra: { '005930': { closePrice: '71,000' } } }, at('2026-11-19T18:05:00'));
  assert.deepEqual([kr(r2).price, kr(r2).asOf], [69000, '2026-11-19T16:30:00+09:00'], '야후 종가 · 그날 마감 시각');
  // 화면
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const f = vm.runInNewContext(a + b + '; ({ KRX_LATE, krHours, staleOf, pollSec, preOpenNote, pendingNote, boardNote })', { lastTimeOf: () => '' });
  assert.deepEqual(JSON.parse(JSON.stringify(f.KRX_LATE)), bud.KRX_LATE, '표는 봇·화면 같음');
  assert.deepEqual([...f.krHours(at('2026-11-19T12:00:00'))], [600, 990]);
  const old = (s, min, ms) => [{ ok: true, marketStatus: s, asOf: new Date(ms - min * MIN).toISOString() }];
  assert.equal(f.staleOf('KR', old('PREOPEN', 600, at('2026-11-19T10:15:00')), null, at('2026-11-19T10:15:00')), '', '수능일 10:30 전은 첫 수집 대기');
  assert.equal(f.staleOf('KR', old('PREOPEN', 600, at('2026-11-19T10:30:00')), null, at('2026-11-19T10:30:00')), '개장 후 갱신 없음');
  assert.equal(f.staleOf('KR', old('CLOSE', 600, at('2026-11-19T16:15:00')), null, at('2026-11-19T16:15:00')), '개장 후 갱신 없음', '수능일 16:30까지 정규장');
  assert.equal(f.staleOf('KR', old('PREOPEN', 600, at('2026-11-18T09:45:00')), null, at('2026-11-18T09:45:00')), '개장 후 갱신 없음', '평일은 9:30부터');
  assert.equal(f.pollSec(60, at('2026-11-19T08:59:00')), 60, '수능일 9시 전은 평소대로');
  assert.equal(f.pollSec(60, at('2026-11-19T09:00:00')), 20, '수능일 09:00부터 20초');
  assert.equal(f.pollSec(60, at('2026-11-19T11:01:00')), 20);
  assert.equal(f.pollSec(60, at('2026-11-19T11:02:00')), 60);
  const preQ = [{ ok: true, market: 'KR', marketStatus: 'PREOPEN', changePct: 0 }];
  assert.match(f.preOpenNote('KR', preQ, at('2026-11-19T09:40:00')), /^10시 개장 전.*11시까지는 1분마다/);
  assert.match(f.preOpenNote('KR', preQ, at('2026-11-18T08:40:00')), /^9시 개장 전.*10시까지는 1분마다/);
  assert.match(f.boardNote('KR', preQ, at('2026-11-19T09:40:00')), /^10시 개장 전/, '한눈에 안내도 그날 시각');
  const pend = { ok: true, market: 'KR', marketStatus: 'OPEN', volume: null, changePct: 0 };
  assert.match(f.pendingNote('KR', [pend], at('2026-11-19T10:10:00')), /^1종목/, '수능일 10시~10시 30분');
  assert.equal(f.pendingNote('KR', [pend], at('2026-11-19T09:10:00')), '');
  assert.equal(f.pendingNote('KR', [pend], at('2026-11-19T10:30:00')), '');
});
await test('이유(47차): 미국 종목은 같은 방향 기사 중 티커 뒤에 움직임 + 원인이 오는 제목 먼저(소수점 허용) · 티커 앞의 다른 회사 움직임은 아님 · 국내 종목은 그대로 · 화면·봇 이름에 미국 티커 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews, reasonNames })', {});
  const ny = (ms) => new Date(ms - 5 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title, tone) => ({ title, pubMs: T('2026-11-09T15:00:00-05:00'), sentiment: { tone } });
  const pick = (list, pct, names) => {
    const a = src.pickReasonNews(list, pct, '20261109', ny, names), b = f.pickReasonNews(list, pct, '20261109', ny, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + list.map((x) => x.title).join(' / '));
    return a ? a.title : null;
  };
  // 실제 11/10 아마존 — 더 최신인 위성 기사보다 'Soar After JPMorgan …'
  assert.equal(pick([it('Amazon to deploy record 40 satellites on first Vulcan flight (AMZN:NASDAQ)', 'pos'), it('Amazon (AMZN) and Meta (META) Soar After JPMorgan Hails Them as ‘Top Internet Picks’', 'pos')], 2.94, ['아마존닷컴', 'AMZN']),
    'Amazon (AMZN) and Meta (META) Soar After JPMorgan Hails Them as ‘Top Internet Picks’');
  assert.equal(pick([it('NVIDIA (NVDA) to host investor day next month', 'pos'), it('NVIDIA (NVDA) Stocks Rebound 6.78% as Lawmakers Call Jensen Huang to Closed-Door Briefing', 'pos')], 2.39, ['엔비디아', 'NVDA']),
    'NVIDIA (NVDA) Stocks Rebound 6.78% as Lawmakers Call Jensen Huang to Closed-Door Briefing', '소수점이 끼어도');
  // 티커 앞의 움직임은 다른 회사 얘기 · 티커가 없으면 해당 없음(그대로 최신순)
  assert.equal(pick([it('NVIDIA (NVDA) to host investor day next month', 'pos'), it('TSMC jumps as Nvidia (NVDA) orders more chips', 'pos')], 3, ['엔비디아', 'NVDA']), 'NVIDIA (NVDA) to host investor day next month', '티커 앞 움직임은 아님');
  // (65차부터 Seeking Alpha 분석 글 'Microsoft Stock: … (NASDAQ:MSFT)'은 맨 뒤라 비교 기사를 보통 뉴스로)
  assert.equal(pick([it('Microsoft shares slip in late trading (MSFT:NASDAQ)', 'neg'), it('IREN stock plunges 18% as Microsoft raises concerns over data center delays', 'neg')], -3.58, ['마이크로소프트', 'MSFT']),
    'Microsoft shares slip in late trading (MSFT:NASDAQ)', '다른 회사가 주어');
  assert.equal(pick([it('삼성전자, 평택 신공장 착공', 'pos'), it('Samsung Electronics shares jump as chip demand surges', 'pos')], 3, ['삼성전자']), '삼성전자, 평택 신공장 착공', '국내 종목은 그대로');
  // 이름 목록 — 미국만 티커
  assert.deepEqual([...f.reasonNames({ market: 'US', name: '아마존닷컴', code: 'AMZN' })].slice(-1), ['AMZN']);
  assert.equal([...f.reasonNames({ market: 'KR', name: '삼성전자', code: '005930' })].includes('005930'), false);
  // 봇 급등락 기록도 — 더 최신인 같은 방향 기사보다 움직임 + 원인 제목
  const fresh = 'Apple (AAPL) wins record order from carrier', why = 'Apple (AAPL) Stock Rises 3% as iPhone Demand Beats Forecast';
  assert.deepEqual([src.tagSentiment(fresh).tone, src.tagSentiment(why).tone], ['pos', 'pos'], '전제: 둘 다 호재');
  // 기사 시각은 시세 시각(지금)과 같은 날로 — RSS_PUB(1시간 전)이면 미국 동부 자정~01시(한국 14~15시)에 전날 기사가 되어 97차 규칙으로 빠졌다(99차)
  const item = (t, i) => '<item><title>' + t + ' - 테스트일보</title><link>https://news.example.com/y' + i + '</link><pubDate>' + new Date().toUTCString() + '</pubDate><source url="https://news.example.com">테스트일보</source></item>';
  const feed = (ts) => text('<?xml version="1.0"?><rss><channel>' + ts.map(item).join('') + '</channel></rss>');
  const root = workspace();
  await pipeline(root, { usPct: { AAPL: 3 }, gemini: () => text('upstream error', 500), news: (m, u) => (/AAPL/.test(new URL(u).searchParams.get('q')) ? feed([fresh, why, 'Apple AAPL supplier deal expands']) : text(rss('', queryName(u)))) });
  const rec = (read(root, 'moves.json').AAPL || []).find((x) => x.s === 'news');
  assert.equal(rec && rec.r, why, JSON.stringify(read(root, 'moves.json').AAPL));
});
await test('호재·악재(110차): 영어 retreats·dips·dipped·plummet·loses·sheds·move(s) lower는 악재, pops·popped·move(s)·trading higher는 호재 · 이름씨 dip("buy the dip")·"turn lower"는 아님 · 미국 티커 뒤 "Dips·Retreats … after/as"도 움직임 + 원인(봇·화면 같음)', async () => {
  const tone = (t) => src.tagSentiment(t).tone;
  for (const t of ['TSM retreats over 4% as stock trades below key moving averages and chip export restrictions weigh', 'TSMC Stock (TSM) Dips After Hackers Ransom Employee Data for Bitcoin',
    'Nvidia Stock Loses Key Support, Enters Bear Market as Earnings Loom', 'Nvidia Just Dipped Below $200 for the First Time Since August', 'Super Micro, Dell, Everpure, and Diebold Nixdorf shares plummet, what you need to know',
    'Microsoft Stocks Move Lower as $1 Billion Anthropic Bet Precedes Ignite']) assert.equal(tone(t), 'neg', t);
  for (const t of ['Microsoft pops as Q1 results, guidance top estimates (MSFT:NASDAQ)', 'Why Is SMCI Stock Trading Higher on Thursday?', "Amazon Stock Moves Higher: What's Going On?", 'Why Super Micro Computer Stock Popped Today'])
    assert.equal(tone(t), 'pos', t);
  for (const t of ['Is It Time To Buy The Dip On Nvidia Stock?', 'Can Plug Power (NASDAQ:PLUG) Turn Lower Cash Burn Into EBITDAS?', 'With Jensen Huang Back as CEO, Is It More Likely That Nvidia Will Rebound to $243.37 or Plummet to $100?'])
    assert.equal(tone(t), 'neutral', t);
  // 이유 — 내린 날 티커 뒤 'Dips … After'·'Retreats as'가 움직임 + 원인(47차 규칙)으로 먼저 · 봇·화면 같음
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', {});
  const ny = (ms) => new Date(ms - 5 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-24T15:00:00-05:00'), sentiment: src.tagSentiment(title) });
  for (const [list, pct, names, want] of [
    [[it('TSMC shares fall in broad chip selloff'), it('TSMC Stock (TSM) Dips After Hackers Ransom Employee Data for Bitcoin')], -3.96, ['TSMC', 'TSM'], 'TSMC Stock (TSM) Dips After Hackers Ransom Employee Data for Bitcoin'],
    [[it('Nvidia shares fall in broad chip selloff'), it('NVDA Stock Retreats as Google TPUs and Nvidia Debt Risk Challenge the Growth Outlook')], -2.5, ['엔비디아', 'NVDA'], 'NVDA Stock Retreats as Google TPUs and Nvidia Debt Risk Challenge the Growth Outlook'],
  ]) {
    const a = src.pickReasonNews(list, pct, '20261124', ny, names), b = f.pickReasonNews(list, pct, '20261124', ny, names);
    assert.equal(a && a.title, want, '봇'); assert.equal(b && b.title, want, '화면');
  }
});
await test('뉴스(48차): 미국 13F 보유 변동 공시("… $AMZN Shares Sold by … LLC")는 받을 때 빼고 이유로도 안 씀 · 캐시태그 없는 보통 기사는 그대로 · 봇·화면 같음', async () => {
  const real = ['Apple Inc. $AAPL Stock: Axxcess Wealth Management LLC Lowers Stake', '2,311 Amazon.com, Inc. $AMZN Shares Sold by Gibson Capital LLC', 'Madrona Financial Services LLC Acquires 6,973 Shares of Amazon.com, Inc. $AMZN',
    'Amazon.com, Inc. $AMZN Stock Holdings Lessened by Sterling Capital Management LLC', 'NVIDIA Corporation $NVDA Stock Acquired by Fortitude Family Office LLC', 'Taiwan Semiconductor Manufacturing Company Ltd. $TSM Stock: University of Texas Texas AM Investment Management Co. Boosts Position'];
  for (const t of real) assert.equal(src.HOLDINGS_RE.test(t), true, '13F: ' + t);
  for (const t of ['Amazon (AMZN) and Meta (META) Soar After JPMorgan Hails Them as ‘Top Internet Picks’', 'Apple Stock (AAPL) Rises 5.3% as Big Tech Gains on Midterms (Nov 4)', 'Cathie Wood Makes $437 Million In Trades. Adds Nvidia, SpaceX; Offloads Broadcom', 'Nvidia shares jump as chip demand surges'])
    assert.equal(src.HOLDINGS_RE.test(t), false, '보통 기사: ' + t);
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', {});
  const ny = (ms) => new Date(ms - 5 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-05T15:00:00-05:00'), sentiment: src.tagSentiment(title) });
  for (const [list, want] of [[[it('Amazon.com, Inc. $AMZN Stock Position Cut by Investment House LLC')], null],
    [[it('Amazon.com, Inc. $AMZN Stock Position Cut by Investment House LLC'), it('Stock Market Today, Nov. 5: Amazon Shares Slide as Technology Selloff Deepens')], 'Stock Market Today, Nov. 5: Amazon Shares Slide as Technology Selloff Deepens']]) {
    const a = src.pickReasonNews(list, -2.19, '20261105', ny, ['아마존닷컴', 'AMZN']), b = f.pickReasonNews(list, -2.19, '20261105', ny, ['아마존닷컴', 'AMZN']);
    assert.equal(a ? a.title : null, want, '봇'); assert.equal(b ? b.title : null, want, '화면');
  }
  // 봇 — 받을 때 뺀다
  const item = (t, i) => '<item><title>' + t + ' - 테스트일보</title><link>https://news.example.com/z' + i + '</link><pubDate>' + RSS_PUB + '</pubDate><source url="https://news.example.com">테스트일보</source></item>';
  const feed = (ts) => text('<?xml version="1.0"?><rss><channel>' + ts.map(item).join('') + '</channel></rss>');
  const root = workspace();
  await pipeline(root, { news: (m, u) => (/AAPL/.test(new URL(u).searchParams.get('q'))
    ? feed(['Apple Inc. $AAPL Stock: Axxcess Wealth Management LLC Lowers Stake', 'Apple Inc. $AAPL Shares Sold by Gibson Capital LLC', 'Apple (AAPL) wins EU approval for new chip plant', 'AAPL shares rise on iPhone demand', 'Apple AAPL supplier deal expands'])
    : text(rss('', queryName(u)))) });
  const titles = (read(root, 'news.json').AAPL?.items || []).map((x) => x.title);
  assert.ok(titles.length === 3 && !titles.some((t) => src.HOLDINGS_RE.test(t)), titles.join(' / '));
});
await test('이유(49차): 국내 자동 시세 기사(자동 [특징주] "장중 4%대 상승…87만원선 돌파"·[마감분석]·"4일 … N원 Y% 상승"·"…거래대금 N억원" 등)는 시세 안내 · 원인이 붙은 제목은 그대로 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews, priceOnly })', {});
  // 실제 11/02~11/10 제목
  const auto = ['[특징주] 삼성전기, 장중 4%대 상승…87만원선 돌파', '[특징주] 두산에너빌리티, 장중 6%대 강세 나타내며 4만6000원선 기록', '[특징주] LG에너지솔루션 장중 3.93% 상승하며 33만원선 회복',
    '[특징주] 삼성SDI, 장중 8%대 하락세…42만원대로 밀려 : 기업주식정보', '[특징주] 삼성전기, 장중 약세… 2%대 하락하며 116만원대 : 기업주식정보', '[특징주] 두산에너빌리티, 장중 2%대 약세 기록',
    '[마감분석] 심텍 6%대 급등 9만9900원 마감', '[마감분석] 삼성SDI, 11%대 급락하며 41만5000원에 거래 마감', '[마감분석] 두산에너빌리티, 9.33% 내린 4만4700원에 마감 : 기업주식정보',
    '4일 심텍 121,600원 8.28% 상승 동일업종 등락과 반대 방향', '4일 LS ELECTRIC 147,800원 2.44% 하락, 장중 변동폭 지난 거래일 1.5배', '현대차 주가, 11월 9일 장중 27만 5,000원 1.61% 하락',
    '두산에너빌리티 주가, 11월 4일 장중 52,500원 0.57% 소폭 오름세', 'HD현대일렉트릭 66만원으로 3.08% 하락…거래대금 1926억원', '한미반도체 거래대금 1946억원…16만1400원으로 4.55% 하락',
    '효성중공업 157만7000원 마감…하루 11.95% 급락', '삼성E&A 6만500원 마감…5.91% 하락에도 거래량 308만주', 'LIG디펜스앤에어로스페이스 12.69% 급락…31만3000원',
    '효성중공업 주가 214,000원 하락 후 마감', 'LG에너지솔루션 33만7500원…고가 대비 1만1000원 밀려'];
  for (const t of auto) { assert.equal(src.priceOnly(t), true, '시세 안내: ' + t); assert.equal(f.priceOnly(t), true, '시세 안내(화면): ' + t); }
  const why = ['삼성E&A 6만4500원…수주 목표 상향에 4.71% 상승', '심텍 실적 서프라이즈에 9.62% 급등…12만원대 안착 시도', '한미반도체 19만2900원…HBM 장비 수요에 5.58% 상승',
    'HD현대중공업 28만7500원…3분기 호실적 뒤 4.93% 상승', '[특징주] 현대건설 10% 급등·DL이앤씨 대우건설도 강세…건설주 동반 상승', '효성중공업 주가 7.56% 급락, 189만4000원…미국 중간선거 변수에 목표가 300만원 하향',
    "두산에너빌리티 주가 5만1100원으로 하락…'체코 원전 내부 갈등 뼈아파' 평가 주목", '사상 최대 분기 실적에도 LS ELECTRIC 5.17% 조정', '심텍 10만원선까지 밀려…패키지기판 기대 속 18.70% 급락',
    '[특징주] 한화솔루션, 美 태양광 수혜 기대에 장중 15%대 급등'];
  for (const t of why) { assert.equal(src.priceOnly(t), false, '원인이 붙은 제목: ' + t); assert.equal(f.priceOnly(t), false, '원인이 붙은 제목(화면): ' + t); }
  // 실제 11/10 13:46 두산에너빌리티 — 자동 [특징주] 대신 원인 기사
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-10T10:40:00+09:00'), sentiment: src.tagSentiment(title) });
  const list = [it('[특징주] 두산에너빌리티, 장중 6%대 강세 나타내며 4만6000원선 기록'), it("원전주 급등, 두산에너빌리티 9%·현대건설 8%대 상승…미국 '블루쓰나미' 이후 에너지 정책 변화 주목")];
  const a = src.pickReasonNews(list, 7.38, '20261110', kst, ['두산에너빌리티']), b = f.pickReasonNews(list, 7.38, '20261110', kst, ['두산에너빌리티']);
  assert.equal(a && a.title, list[1].title); assert.equal(b && b.title, list[1].title, '화면');
});
await test('관련도(50차): 제목 끝 "-현대차"(증권사 리포트 출처 표기)로만 이름이 나오면 그 종목 뉴스가 아님 · 제목 안에 제대로 된 언급이 있으면 관련', () => {
  const hy = { code: '005380', market: 'KR', name: '현대차' };
  for (const t of ['고려아연, 금속값·환율 부담에 목표가 129만원으로 하향-현대차', '한전KPS, 원전 정비 장기화에 실적 부진…목표가 22%↓-현대차', '카카오게임즈, 오딘Q 일평균 매출 15억 전망…목표가 23%↑- 현대차'])
    assert.equal(src.isRelevantNews(t, hy), false, '출처 표기: ' + t);
  for (const t of ['현대차, 美 관세 15% 유지에 강세-현대차', '현대차 3분기 실적 호조…목표가 상향-키움', '현대차·기아 동반 강세', '기아-현대차 공동 개발 착수'])
    assert.equal(src.isRelevantNews(t, hy), true, '관련 기사: ' + t);
});
await test('공시 방향·이유(50차): 전환청구권·신주인수권·교환청구권 행사는 희석이라 내림 쪽(오른 날 이유 아님 — 11/10 심텍) · [산업오늘] 소식 모음은 맨 뒤 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews, discDir })', {});
  for (const [t, d] of [['전환청구권행사', -1], ['신주인수권행사', -1], ['교환청구권 행사', -1], ['주식소각결정', 1], ['영업(잠정)실적(공정공시)', 0]]) {
    assert.equal(dartm.discDir(t), d, '봇: ' + t); assert.equal(f.discDir(t), d, '화면: ' + t);
  }
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-10T10:30:00+09:00'), sentiment: { tone: 'pos' } });
  const list = [it('김동선, 한화M&S 주식 338만주 추가 공개매수…한화오션·ABB, 부유식 데이터센터 기술 협력 [산업오늘]'), it('한화오션 업황 점검')];
  const a = src.pickReasonNews(list, 3.4, '20261110', kst, ['한화오션']), b = f.pickReasonNews(list, 3.4, '20261110', kst, ['한화오션']);
  assert.equal(a && a.title, '한화오션 업황 점검'); assert.equal(b && b.title, '한화오션 업황 점검', '화면');
});
await test('달력(51차): 시작과 끝이 같은 날인 기간 일정은 한 줄(하루) · 여러 날 기간은 그대로 · 같은 일정 하나로 · 날짜순', async () => {
  const cal = await import('./calendar.mjs');
  const e = (c, d, t, s) => ({ c, d, k: 'cap', t, s, m: 'KR', n: c });
  const out = JSON.parse(JSON.stringify(cal.finalizeEvents([
    e('005380', '20261120', '자사주 처분 시작', '2026.11.20 ~ 2026.11.20'), e('005380', '20261120', '자사주 처분 끝', '2026.11.20 ~ 2026.11.20'),
    e('005930', '20261121', '자사주 매입 끝', '2026.08.24 ~ 2026.11.21'), e('005930', '20260824', '자사주 매입 시작', '2026.08.24 ~ 2026.11.21'),
    e('005930', '20261121', '자사주 매입 끝', '2026.08.24 ~ 2026.11.21'),
  ])));
  assert.deepEqual(out.map((x) => [x.c, x.d, x.t, x.s]), [
    ['005930', '20260824', '자사주 매입 시작', '2026.08.24 ~ 2026.11.21'],
    ['005380', '20261120', '자사주 처분', '2026.11.20 하루'],
    ['005930', '20261121', '자사주 매입 끝', '2026.08.24 ~ 2026.11.21'],
  ]);
});
await test('이유(52차): 기간 요약 자동 기사·가운데 물음 낚시·"\'이 주식\'"·"…전망 및 대응전략"은 맨 뒤 · 인버스 상품·관람 행사·수상 홍보는 이유 아님 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-08T10:00:00+09:00'), sentiment: src.tagSentiment(title) });
  const pick = (titles, pct, names) => {
    const list = titles.map(it), a = src.pickReasonNews(list, pct, '20261108', kst, names), b = f.pickReasonNews(list, pct, '20261108', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + titles.join(' / '));
    return a ? a.title : null;
  };
  // 실제 11/03~11/10 제목 — 맨 뒤
  for (const [t, name, pct] of [['11월 1주차 심텍 주가 12만원대서 9만원대로 하락 마감', '심텍', -7.33], ['최근 5거래일 LS ELECTRIC 주가 하락세 뚜렷', 'LS ELECTRIC', -10.25],
    ['한화오션 주가 5거래일 연속 하락세 47650원 종가 형성', '한화오션', -3.86], ['삼성전기 주가, 11월 첫째주 89만원대 마감 5거래일 하락', '삼성전기', -7.84],
    ["삼성전자도 현대차도 아니다…하락장 속 개미들 돈 뭉친 '이 주식'", '현대차', -2.86], ['코어위브 11월 10일 실적발표 : SK하이닉스 주가 추가 하락할까? 아니면 반등할까? (feat. Soxl 투자)', 'SK하이닉스', -10.44],
    ['삼성전기(009150)저점을 줄때마다 물량 모아둘 기회로 보이며 이후 전망 및 대응전략.', '삼성전기', 5.22]])
    assert.equal(pick([t, name + ' 업황 점검'], pct, [name]), name + ' 업황 점검', '맨 뒤: ' + t);
  // 이유 아님
  for (const [t, name, pct] of [["반도체 급락에... 'SOL SK하이닉스 인버스2X' 지난주 수익률 45.4% 1위", 'SK하이닉스', -10.44], ['HD현대중공업 근로자 난타 관람…1800여명 초청', 'HD현대중공업', -3.14],
    ['우태희 효성중공업 대표 글로벌품질경영인대상 수상', '효성중공업', -11.95]])
    assert.equal(pick([t], pct, [name]), null, '이유 아님: ' + t);
  assert.equal(pick(['가나, 수상한 자금 흐름 포착'], -3, ['가나']), '가나, 수상한 자금 흐름 포착', "'수상한'은 수상 홍보 아님");
  assert.equal(pick(['외국인, 이번주 삼전닉스 7.6조원어치 매도…보유율 수년만 최저치'], -10.44, ['SK하이닉스', '삼전닉스']), '외국인, 이번주 삼전닉스 7.6조원어치 매도…보유율 수년만 최저치', '보통 기사는 그대로');
});
await test('스팸(53차): 씽크풀 자동 글("…물량 모아둘 기회로 보이며 이후 전망 및 대응전략")·끝에 무작위 영문 10자가 붙은 낚시("… Idris Elba (PpuuHQKAIs)")는 뉴스에서 뺌 · 보통 괄호 이름은 그대로', () => {
  for (const t of ['씽크풀 : 삼성SDI(006400)눌릴때마다 물량 모아둘 기회로 보이며 이후 전망 및 대응전략.', '한미반도체(042700)저점을 줄때마다 물량 모아둘 기회로 보이며 이후 전망 및 대응전략.',
    '[sk텔레콤 주가전망]매도 출회 이후 지금 이 자리 대응 전략 Idris Elba (PpuuHQKAIs)', 'LG에너지솔루션 주가전망 전기차 시장 점유율 1위의 위엄과 실적 턴어라운드를 위한 반등 시나리오 Mothers Day Greetings (cMCLZHuPUw)',
    '2차전지 반등의 서막이 올랐다! LG에너지솔루션·삼성SDI 진짜 마지막 기회! Infodimanche (IMBqvsXDyY)'])
    assert.equal(src.SPAM_RE.test(t), true, '스팸: ' + t);
  for (const t of ['Nvidia expands partnership with Salesforce (Salesforce)', '삼성전자, 미국 판매 법인 개편 (SamsungUSA)', 'Apple unveils new chip (AppleSilic)', '코스피 마감 지수 정리 (KOSPIindex)', '심텍, 장기공급계약 협의…물량 60% 공급 전망'])
    assert.equal(src.SPAM_RE.test(t), false, '보통 기사: ' + t);
});
await test('AI 종합분석 순서(54차): 그날 진단이 아직 없는 종목 먼저 — 이미 그날 진단이 있는 종목의 재분석은 그 뒤 · 지난날 진단은 없는 것으로', async () => {
  const geminiNames = () => NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && !b.includes('뉴스 목록')).map((b) => (b.match(/'(삼성전자|SK하이닉스|애플)'/) || [])[1]).filter(Boolean);
  const seed = (at) => ({ '005930': { headline: '이전 진단', summary: '이전', model: 'model-primary', sig: '5|옛 시그니처', at } });
  // 삼성전자 +6%(그날 진단 있음 — 입력이 바뀌어 다시 분석할 차례) · SK하이닉스 +3%(진단 없음) → SK하이닉스 먼저
  const r1 = workspace();
  writeData(r1, 'analysis.json', seed(NOW_KR - 30 * MIN));
  await pipeline(r1, { krPct: { '005930': 6, '000660': 3 }, krAt: NOW_KR });
  assert.deepEqual(geminiNames().slice(0, 2), ['SK하이닉스', '삼성전자'], '진단 없는 종목 먼저');
  // 삼성전자 진단이 지난날 것이면 둘 다 진단 없음 — 많이 움직인 순
  const r2 = workspace();
  writeData(r2, 'analysis.json', seed(NOW_KR - 1440 * MIN));
  await pipeline(r2, { krPct: { '005930': 6, '000660': 3 }, krAt: NOW_KR });
  assert.deepEqual(geminiNames().slice(0, 2), ['삼성전자', 'SK하이닉스'], '지난날 진단은 없는 것으로');
  // 그날 진단이 있어도 방향이 바뀌었으면(-3% 때 진단 → 지금 +6%) 진단 없는 종목과 같은 차례 — 많이 움직인 순
  const r3 = workspace();
  writeData(r3, 'analysis.json', { '005930': { ...seed(NOW_KR - 30 * MIN)['005930'], sig: '-3|옛' } });
  await pipeline(r3, { krPct: { '005930': 6, '000660': 3 }, krAt: NOW_KR });
  assert.deepEqual(geminiNames().slice(0, 2), ['삼성전자', 'SK하이닉스'], '방향이 바뀐 진단은 없는 것과 같은 차례');
});
await test('AI 진단 유지(55차): 그날 진단은 등락이 잠깐 ±2% 아래로 내려가도 남김(다시 분석 안 함) · 방향이 바뀌었거나 지난날 진단·AI 끈 종목은 버림', async () => {
  const geminiNames = () => NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && !b.includes('뉴스 목록')).map((b) => (b.match(/'(삼성전자|SK하이닉스|애플)'/) || [])[1]).filter(Boolean);
  const entry = (sig, at) => ({ headline: '오전 진단', summary: '오전', model: 'model-primary', sig, at, pv: src.ANALYSIS_PV });
  // SK하이닉스 +1.5%(2% 아래) — 오늘 +2% 때 만든 진단은 남고 다시 부르지 않음
  const r1 = workspace();
  writeData(r1, 'analysis.json', { '000660': entry('2|오전', NOW_KR - 60 * MIN) });
  await pipeline(r1, { krPct: { '005930': 4.2, '000660': 1.5 }, krAt: NOW_KR });
  assert.equal(read(r1, 'analysis.json')['000660']?.headline, '오전 진단', '그날 진단 유지');
  assert.equal(geminiNames().includes('SK하이닉스'), false, '다시 분석하지 않음');
  // 방향이 바뀌었으면(-2% 때 진단 → 지금 +1.5%) 버림 · 지난날 진단도 버림
  const r2 = workspace();
  writeData(r2, 'analysis.json', { '000660': entry('-2|오전', NOW_KR - 60 * MIN) });
  await pipeline(r2, { krPct: { '005930': 4.2, '000660': 1.5 }, krAt: NOW_KR });
  assert.equal('000660' in read(r2, 'analysis.json'), false, '방향 바뀜 → 버림');
  const r3 = workspace();
  writeData(r3, 'analysis.json', { '000660': entry('2|어제', NOW_KR - 1440 * MIN) });
  await pipeline(r3, { krPct: { '005930': 4.2, '000660': 1.5 }, krAt: NOW_KR });
  assert.equal('000660' in read(r3, 'analysis.json'), false, '지난날 진단 → 버림');
  // AI를 꺼 둔 종목은 남기지 않음
  const r4 = workspace([{ code: '005930', market: 'KR', name: '삼성전자' }, { code: '000660', market: 'KR', name: 'SK하이닉스', ai: false }]);
  writeData(r4, 'analysis.json', { '000660': entry('2|오전', NOW_KR - 60 * MIN) });
  await pipeline(r4, { krPct: { '005930': 4.2, '000660': 1.5 }, krAt: NOW_KR });
  assert.equal('000660' in read(r4, 'analysis.json'), false, 'AI 끈 종목 → 버림');
  // 지시문 판이 다른(또는 없는) 예전 진단은 남기지 않음(72차) — 2% 아래 종목은 다시 분석하지 않으니
  const r5 = workspace();
  writeData(r5, 'analysis.json', { '000660': { ...entry('2|오전', NOW_KR - 60 * MIN), pv: src.ANALYSIS_PV - 1 } });
  await pipeline(r5, { krPct: { '005930': 4.2, '000660': 1.5 }, krAt: NOW_KR });
  assert.equal('000660' in read(r5, 'analysis.json'), false, '판이 다른 진단 → 버림');
  assert.equal(geminiNames().includes('SK하이닉스'), false, '2% 아래라 다시 분석도 안 함');
  const r6 = workspace();
  writeData(r6, 'analysis.json', { '000660': { ...entry('2|오전', NOW_KR - 60 * MIN), pv: undefined } });
  await pipeline(r6, { krPct: { '005930': 4.2, '000660': 1.5 }, krAt: NOW_KR });
  assert.equal('000660' in read(r6, 'analysis.json'), false, '판 없는 진단 → 버림');
});
await test('AI 입력(56차): 종합분석에 넘기는 뉴스에서 원인이 아닌 기사(산학협력·수상·채용·행사 등)는 뺌 · 나머지는 그대로', async () => {
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const it = (title) => ({ title, pubMs: T('2026-11-11T10:00:00+09:00'), source: '테스트일보', sentiment: src.tagSentiment(title) });
  const news = { ok: true, items: [it('재능대·유진로봇, 로봇·AI 실무인재 양성 산학협력 협약'), it('안랩, 디지털포렌식 챌린지 우수상 수상'), it('유진로봇, 물류 로봇 대규모 공급 계약')] };
  const quote = { ok: true, code: '056080', market: 'KR', name: '유진로봇', price: 10000, changePct: 3.8, high: 10200, low: 9600, asOf: '2026-11-11T10:30:00+09:00' };
  await src.aiStockAnalysis({ quote, news, flow: null, history: null, disclosures: null, schedule: [], now: T('2026-11-11T10:31:00+09:00') });
  const body = NET.bodies.find((b, i) => isGemini(NET.calls[i])) || '';
  assert.ok(body.includes('유진로봇, 물류 로봇 대규모 공급 계약'), '보통 기사는 넘김');
  assert.ok(!body.includes('산학협력') && !body.includes('우수상'), '원인이 아닌 기사는 뺌: ' + body.slice(0, 600));
});
await test('AI 입력(104차): 거래일 전에 그날 시세를 전한 기사(…6.49% 상승·원전주 동반 강세·장 초반·불기둥)는 종합분석·한 줄 진단에 넘기지 않음 · 그날 기사·시세 말 없는 지난 기사는 그대로', async () => {
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const it = (title, iso) => ({ title, pubMs: T(iso), source: '테스트일보', sentiment: src.tagSentiment(title) });
  const items = [it('두산에너빌리티 5%대 급락…원전주 차익 매물', '2026-11-25T10:20:00+09:00'), it('두산에너빌리티 주가 껑충, 연속 하락 딛고 반등…25일 향방은?', '2026-11-25T00:17:00+09:00'),
    it('두산에너빌리티, 체코 원전 후속 협상 지연', '2026-11-24T18:00:00+09:00'), it("금양그린파워 주가 '불기둥'…두산에너빌리티·효성중공업도 원전주 견인", '2026-11-24T15:23:00+09:00'),
    it('원전·가스터빈 수주잔고 부각…두산에너빌리티 6.49% 상승', '2026-11-24T13:33:00+09:00'), it('두산에너빌리티·우리기술·한전기술 등 원자력발전주 동반 강세…장 초반 상승세 눈길', '2026-11-24T09:20:00+09:00')];
  const quote = { ok: true, code: '034020', market: 'KR', name: '두산에너빌리티', price: 40000, changePct: -5.13, high: 42000, low: 39800, asOf: '2026-11-25T10:30:00+09:00' };
  await src.aiStockAnalysis({ quote, news: { ok: true, items }, flow: null, history: null, disclosures: null, schedule: [], now: T('2026-11-25T10:31:00+09:00') });
  const body = NET.bodies.find((b, i) => isGemini(NET.calls[i])) || '';
  assert.ok(body.includes('5%대 급락…원전주 차익 매물') && body.includes('25일 향방은') && body.includes('체코 원전 후속 협상 지연'), '그날 기사·시세 말 없는 지난 기사는 넘김: ' + body.slice(0, 900));
  assert.ok(!body.includes("'불기둥'") && !body.includes('6.49% 상승') && !body.includes('원자력발전주 동반 강세'), '거래일 전 시세 기사는 뺌');
  // 한 줄 진단 묶음 — 최신 3건을 고르기 전에 뺀다(빼지 않으면 11/24 시세 기사가 3건 안에 든다)
  src.resetState(); src.setAiBudget(null);
  NET.routes = routes({ gemini: () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ items: [{ no: 1, headline: '원전주 차익 매물에 급락' }] }) }] } }] }) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const recent = [items[0], items[3], items[4], items[5], items[2]];
  await src.aiStockBriefs([{ quote, news: { items: recent } }, { quote: { ...quote, code: '267260', name: 'HD현대일렉트릭', changePct: -4.38 }, news: { items: [] } }], T('2026-11-25T10:31:00+09:00'));
  const b2 = NET.bodies.find((b, i) => isGemini(NET.calls[i])) || '';
  assert.ok(b2.includes('5%대 급락…원전주 차익 매물') && b2.includes('체코 원전 후속 협상 지연'), '한 줄 진단 — 그날·지난 원인 기사: ' + b2.slice(0, 900));
  assert.ok(!b2.includes("'불기둥'") && !b2.includes('6.49% 상승') && !b2.includes('원자력발전주 동반 강세'), '한 줄 진단 — 거래일 전 시세 기사는 뺌');
});
await test('AI 지시(57차): 등락 폭에 맞는 말(±5% 안쪽은 상승·하락, 넘을 때만 급등·급락) · 재료가 없으면 막연한 말로 채우지 않기', async () => {
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const quote = { ok: true, code: 'TSM', market: 'US', name: 'TSMC', currency: 'USD', price: 300, changePct: 2.02, high: 305, low: 295, asOf: '2026-11-10T16:00:00-05:00' };
  await src.aiStockAnalysis({ quote, news: { ok: true, items: [] }, flow: null, history: null, disclosures: null, schedule: [], now: T('2026-11-11T10:00:00+09:00') });
  const body = NET.bodies.find((b, i) => isGemini(NET.calls[i])) || '';
  assert.ok(body.includes('5%를 넘을 때만'), '등락 폭에 맞는 말');
  assert.ok(body.includes('막연한 말로 채우지 말고'), '막연한 말 금지');
});
await test('이름표(58차): 정규장 뒤 시간외 가격이 있으면 "정규장 마감 · 15:30 · 시간외 17:40"(미국은 애프터·프리) · 없으면 그대로 "마감" · 장중·개장 전은 그대로', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const lt = appJs.slice(appJs.indexOf('function lastTimeOf('), appJs.indexOf('// ---------- 시장 비교'));
  const f = vm.runInNewContext(lt + block + '; ({ groupInfo })', {});
  // 시세 시각은 5분 전 — 1시간 전으로 두면 국내·미국 장중에 돌릴 때 '개장 후 갱신 없음' 경고로 빠져 시각에 따라 결과가 달랐다(59차에 고침)
  const now = Date.now(), asOf = new Date(now - 5 * MIN).toISOString();
  const kr = (x) => ({ ok: true, market: 'KR', marketStatus: 'CLOSE', asOf, ...x });
  const a = f.groupInfo({ key: 'KR' }, [kr({ ext: { session: 'post', price: 206500, at: now - 5 * MIN } }), kr({})], null);
  assert.match(a.status, /정규장 마감$/); assert.match(a.et, /^시간외 /);
  const b = f.groupInfo({ key: 'KR' }, [kr({})], null);
  assert.match(b.status, /마감$/); assert.doesNotMatch(b.status, /정규장/); assert.equal(b.et, '');
  const us = (x) => ({ ok: true, market: 'US', marketStatus: 'CLOSE', asOf, ...x });
  assert.match(f.groupInfo({ key: 'US' }, [us({ ext: { session: 'post', price: 1, at: now - 5 * MIN } })], null).et, /^애프터 /);
  assert.match(f.groupInfo({ key: 'US' }, [us({ ext: { session: 'pre', price: 1, at: now - 5 * MIN } })], null).et, /^프리 /);
  const o = f.groupInfo({ key: 'KR' }, [kr({ marketStatus: 'OPEN', asOf: new Date(now).toISOString(), ext: { session: 'post', price: 1, at: now } })], null);
  assert.match(o.status, /장중/); assert.equal(o.et, '', '장중엔 시간외 시각 없음');
});
await test('관련도(59차): 종목 이름 바로 뒤 "홀딩스"·"지주"는 따로 상장된 지주회사 — 다른 회사 기사 · 제대로 된 언급이 있으면 관련 · 이름에 홀딩스가 든 종목은 그대로', () => {
  const st = { code: '222800', market: 'KR', name: '심텍' };
  assert.equal(src.isRelevantNews('심텍홀딩스 장중 13.47% 상승…반도체 기판주 강세', st), false, '지주회사 기사');
  assert.equal(src.isRelevantNews('[잠정실적]심텍홀딩스, 올해 3Q 영업이익 1047억원', st), false);
  assert.equal(src.isRelevantNews('심텍·심텍홀딩스 동반 강세…기판 수요 회복', st), true, '심텍도 따로 언급');
  assert.equal(src.isRelevantNews('심텍, 메모리 3사와 장기공급계약 협의', st), true);
  assert.equal(src.isRelevantNews('OCI홀딩스, 폴리실리콘 공급 확대', { code: '010060', market: 'KR', name: 'OCI홀딩스' }), true, '이름에 홀딩스가 든 종목');
});
await test('한 줄 진단 묶음(60·61차, AI 요청): 종목마다 [번호] 이름(시장 코드)·거래일 등락(장 상태)·시장 흐름·오늘 공시(국내만)·원인 아닌 기사·시세 안내 뺀 최신 뉴스 3건 · 등락 폭 말·재료 없으면 없다고·반대 소식 금지·짧은 끝맺음 · 번호로 받기(엉뚱한 번호·빈 진단·겹침은 버림) · 두 종목 미만이면 안 부름', async () => {
  src.resetState(); src.setAiBudget(null);
  const it = (title, iso) => ({ title, pubMs: T(iso) });
  const kr = { quote: { code: '000001', name: '가나', market: 'KR', changePct: 4.2, marketStatus: 'OPEN', asOf: '2026-11-13T09:58:00+09:00' }, market: { name: '코스피', pct: 1.2, events: ['매수 사이드카 09:12'] },
    news: { items: [it('가나 지난주 기사', '2026-11-10T09:00:00+09:00'), it('가나, 산학협력 인재 양성 협약', '2026-11-13T09:00:00+09:00'), it('가나 주가, 11월 13일 장중 10,000원 4.20% 상승', '2026-11-13T09:50:00+09:00'),
      it('가나 신제품 출시', '2026-11-12T15:00:00+09:00'), it('가나, 대규모 공급 계약', '2026-11-13T09:10:00+09:00'), it('가나 실적 기대', '2026-11-12T10:00:00+09:00')] },
    disclosures: { items: [{ date: '20261113', tag: '계약', title: '단일판매ㆍ공급계약체결' }, { date: '20261112', tag: '실적', title: '영업(잠정)실적(공정공시)' }] } };
  const us = { quote: { code: 'NVDA', name: '엔비디아', market: 'US', changePct: -3.1, marketStatus: 'CLOSE', asOf: '2026-11-12T21:00:00Z' }, news: { items: [it('Nvidia falls on export curbs', '2026-11-12T18:00:00Z')] },
    disclosures: { items: [{ date: '20261113', tag: '계약', title: '미국 종목엔 없는 공시' }] } };
  const none = { quote: { code: '000002', name: '다라', market: 'KR', changePct: -2.5, asOf: '2026-11-13T09:58:00+09:00' } };
  const reply = { items: [{ no: 1, headline: '  공급 계약에 상승  ' }, { no: '2', headline: '수출 규제 우려에 하락' }, { no: 9, headline: '엉뚱한 번호' }, { no: 3, headline: '' }, { no: 1, headline: '겹침' }] };
  NET.routes = routes({ gemini: () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] }) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const got = await src.aiStockBriefs([kr, us, none], T('2026-11-13T10:00:00+09:00'));
  assert.deepEqual(Object.entries(got || {}).map(([c, v]) => [c, v.headline]), [['000001', '공급 계약에 상승'], ['NVDA', '수출 규제 우려에 하락']], '번호로 받기 — 엉뚱한 번호·빈 진단·겹침은 버림');
  assert.equal(geminiCalls(), 1, 'AI 한 번');
  const prompt = JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text;
  assert.ok(prompt.includes('[1] 가나(한국 000001) · 11/13 거래일 +4.20%(장중) · 시장 코스피 +1.20%(오늘 매수 사이드카 09:12)\n'), prompt);
  assert.ok(prompt.includes('  오늘 공시: [계약] 단일판매ㆍ공급계약체결\n') && !prompt.includes('영업(잠정)실적'), '국내는 오늘 공시만');
  assert.ok(prompt.includes('  뉴스: [11/13] 가나, 대규모 공급 계약 / [11/12] 가나 신제품 출시 / [11/12] 가나 실적 기대\n') && !prompt.includes('장중 10,000원') && !prompt.includes('지난주 기사'),
    '원인 아닌 기사·시세 안내 빼고 최신 3건 · 기사 날짜: ' + prompt);
  assert.ok(prompt.includes('[2] 엔비디아(미국 NVDA) · 11/12 거래일 -3.10%(장 마감)\n  뉴스: [11/12] Nvidia falls on export curbs\n') && !prompt.includes('미국 종목엔 없는 공시'), '미국 — 뉴욕 날짜·공시 없음');
  assert.ok(prompt.includes('[3] 다라(한국 000002) · 11/13 거래일 -2.50%\n  뉴스: (수집된 뉴스 없음)\n'), prompt);
  assert.ok(prompt.includes("5%를 넘을 때만 '급등·급락'") && prompt.includes('막연한 말로 채우지 말고'), '등락 폭 말 지시(57차와 같음)');
  assert.ok(prompt.includes('외국인·기관 매매(수급)는 주어지지 않았으니 지어내지 말 것'), '수급은 주지 않았으니 지어내지 않기(64차)');
  assert.ok(prompt.includes("'뚜렷한 재료 없이 시장 흐름 따라 상승'처럼 재료가 없다고") && prompt.includes('오늘 방향과 반대인 소식') && prompt.includes("'…에 상승'·'…로 하락'처럼 짧게 끝맺어라"),
    '재료가 없으면 없다고 · 반대 방향 소식은 원인 아님 · 짧은 끝맺음(61차)');
  NET.calls = []; NET.bodies = [];
  assert.equal(await src.aiStockBriefs([kr], T('2026-11-13T10:00:00+09:00')), null, '한 종목이면 안 부름');
  assert.equal(geminiCalls(), 0);
});
await test('한 줄 진단 묶음(60차, 봇): 그날 진단 없는 종목이 회차 몫보다 2개 넘게 많으면 묶음 1번 — 앞쪽은 종합분석, 그 다음 종목들(최대 5개)은 한 줄 진단 · 다음 회차엔 입력이 그대로여도 종합분석으로(재분석보다 먼저, 다시 묶지 않음) · 몫이 1번이면 앞 5종목 묶음', async () => {
  const LIST = [['005930', '삼성전자', 9], ['000660', 'SK하이닉스', 8], ['035420', 'NAVER', 7], ['005380', '현대차', 6], ['051910', 'LG화학', 5], ['035720', '카카오', 4], ['068270', '셀트리온', 3]];
  const itemsOf = (n) => LIST.slice(0, n).map(([code, name]) => ({ code, market: 'KR', name }));
  const pctOf = (n) => Object.fromEntries(LIST.slice(0, n).map(([c, , p]) => [c, p]));
  const promptOf = (b) => JSON.parse(b).contents[0].parts[0].text;
  // 묶음 요청이면 번호마다 '간단 진단 코드', 아니면 보통 응답
  const briefReply = () => {
    const body = NET.bodies.at(-1);
    if (!body.includes('종목마다')) return json(geminiOk);
    const items = [...promptOf(body).matchAll(/^\[(\d+)\] [^(\n]+\(한국 (\d{6})\)/gm)].map((m) => ({ no: +m[1], headline: `간단 진단 ${m[2]}` }));
    return json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ items }) }] } }] });
  };
  // 종목 AI 요청 차례 — 묶음은 'batch:종목들', 종합분석은 종목 이름
  const order = () => NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && !b.includes('뉴스 목록'))
    .map((b) => (b.includes('종목마다') ? `batch:${[...promptOf(b).matchAll(/^\[\d+\] ([^(\n]+)\(/gm)].map((m) => m[1]).join(',')}` : (b.match(/'([^']+)'이\(가\)/) || [])[1]));
  const view = (root) => Object.fromEntries(Object.entries(read(root, 'analysis.json')).map(([c, v]) => [c, v.lite ? `간단:${v.headline}` : v.headline]));
  // ① 6종목·몫 4번 — 많이 움직인 셋은 종합분석, 그 다음 셋은 묶음 1번(현대차의 어제 진단은 오늘 한 줄 진단으로)
  const r1 = workspace(itemsOf(6));
  writeData(r1, 'analysis.json', { '005380': { headline: '어제 진단', summary: '어제', model: 'model-primary', sig: '6|어제', at: NOW_KR - 1440 * MIN } });
  await pipeline(r1, { krPct: pctOf(6), krAt: NOW_KR, gemini: briefReply });
  assert.deepEqual(order(), ['batch:현대차,LG화학,카카오', '삼성전자', 'SK하이닉스', 'NAVER'], '묶음 1번 + 종합분석 3번');
  assert.deepEqual(view(r1), { '005930': '테스트 진단', '000660': '테스트 진단', '035420': '테스트 진단', '005380': '간단:간단 진단 005380', '051910': '간단:간단 진단 051910', '035720': '간단:간단 진단 035720' });
  assert.equal(read(r1, 'analysis.json')['005380'].pv, src.ANALYSIS_PV, '한 줄 진단에도 지시문 판(69차 — 판이 같아도 재사용 안 함)');
  // ② 다음 회차(입력 그대로) — 한 줄 진단 종목은 종합분석으로, 종합분석 종목은 재사용
  await pipeline(r1, { krPct: pctOf(6), krAt: NOW_KR + 10 * MIN, gemini: briefReply }, NOW_KR + 10 * MIN);
  assert.deepEqual(order(), ['현대차', 'LG화학', '카카오'], '입력이 그대로여도 한 줄 진단은 종합분석 차례');
  assert.ok(Object.values(view(r1)).every((v) => v === '테스트 진단'), JSON.stringify(view(r1)));
  // ③ 한 줄 진단 6종목 + 종합분석 1종목, 입력이 모두 바뀜 — 한 줄 진단 종목 먼저(다시 묶지 않음), 종합분석 재분석은 그 뒤
  const r2 = workspace(itemsOf(7));
  writeData(r2, 'analysis.json', Object.fromEntries(LIST.map(([c, , p], i) => [c, { headline: i ? '옛 간단' : '옛 종합', ...(i ? { lite: true } : { summary: '옛' }), model: 'model-primary', sig: `${p}|옛`, at: NOW_KR - 30 * MIN }])));
  await pipeline(r2, { krPct: pctOf(7), krAt: NOW_KR, gemini: briefReply });
  assert.deepEqual(order(), ['SK하이닉스', 'NAVER', '현대차', 'LG화학'], '한 줄 진단 종목 먼저(많이 움직인 순)');
  assert.equal(view(r2)['005930'], '옛 종합', '종합분석 종목의 재분석은 그 뒤');
  // ④ 5종목·몫 4번 — 묶어도 1종목만 더 덮어 묶지 않음
  const r3 = workspace(itemsOf(5));
  await pipeline(r3, { krPct: pctOf(5), krAt: NOW_KR, gemini: briefReply });
  assert.deepEqual(order(), ['삼성전자', 'SK하이닉스', 'NAVER', '현대차'], '묶지 않음');
  // ⑤ 시간 배분 몫이 1번뿐(지수 AI 없음) — 앞 5종목을 묶음 1번, 나머지 둘은 다음 회차
  const r4 = workspace(itemsOf(7));
  const b = bud.startBudget(null, NOW_KR), cap = Math.floor(bud.capacity(b, ['model-primary', 'model-fallback']) * b.fraction);
  writeData(r4, 'status.json', statusSeed({ 'model-primary': Math.ceil((cap - 1) / 2), 'model-fallback': Math.floor((cap - 1) / 2) }));
  const noIdx = (m, u) => text(/이유|마감/.test(new URL(u).searchParams.get('q')) ? '<?xml version="1.0"?><rss><channel></channel></rss>' : rss('', queryName(u)));
  await pipeline(r4, { krPct: pctOf(7), krAt: NOW_KR, gemini: briefReply, news: noIdx });
  assert.deepEqual(order(), ['batch:삼성전자,SK하이닉스,NAVER,현대차,LG화학'], '몫 1번 → 앞 5종목 묶음');
  assert.deepEqual(Object.keys(view(r4)).sort(), ['000660', '005380', '005930', '035420', '051910']);
});
await test('진단 끝 방향(96차): 오름·내림 말 중 끝나는 자리가 가장 뒤인 것이 진단의 방향 · 그때 등락과 반대면 버림(한 줄 진단 묶음·종합분석·애프터마켓 진단) · 저장된 진단도 지금 등락과 반대면 지움', async () => {
  src.resetState(); src.setAiBudget(null);
  // 실제 11/13~11/20 — 방향이 반대인 한 줄 진단 5건(진단 486건 중)
  for (const [h, p] of [['미국 보안주 강세에 동반 상승 기대감으로 관심 집중', -5], ['데이터센터·AI 모듈러 사업 경쟁력 부각에 급등', -6], ['AI 슈퍼사이클 및 HBM 기술 강점으로 상승', -2],
    ['뚜렷한 재료 없이 시장 흐름 따라 상승', -3], ['IBK투자증권의 긍정적 실적 전망에 급등', -2]])
    assert.equal(src.againstMove(h, p), true, h);
  for (const [h, p, d] of [['장중 상승분 반납', -3, -1], ['기술적 반등에 실패하며 약세', -3, -1], ['반등에 실패', -3, -1], ['장중 하락분 만회', 3, 1], ['목표가 상향 조정에 상승', 3, 1],
    ['증권사 목표가 상향 조정', 3, 0], ['원화 강세 수혜 기대', -3, 0], ['코스피 급락에도 선방하며 상승', 2, 1], ['급등 뒤 차익 실현에 하락', -2, -1],
    ['829억원 규모 풍력타워 공급 계약에도 불구하고 하락', -4, -1], ['실망스러운 매출 가이던스로 투자 심리 악화', -12, 0]]) {
    assert.equal(src.headDir(h), d, h);
    assert.equal(src.againstMove(h, p), false, h);
  }
  assert.equal(src.againstMove('실적 호조에 상승', 0), false, '등락 0');
  assert.equal(src.againstMove('뚜렷한 재료 없음', 0), false, '등락 0 · 방향 말 없음');
  // 봇 — 한 줄 진단 묶음(60차 ①과 같은 6종목 — 앞 셋 종합분석, 뒤 셋 묶음): +6%에 '…급락'은 버림
  const LIST = [['005930', '삼성전자', 9], ['000660', 'SK하이닉스', 8], ['035420', 'NAVER', 7], ['005380', '현대차', 6], ['051910', 'LG화학', 5], ['035720', '카카오', 4]];
  const H = { '005380': '데이터센터 경쟁력 부각에 급락', '051910': '배터리 수주 기대에 상승', '035720': '뚜렷한 재료 없이 시장 흐름 따라 상승' };
  const promptOf = (b) => JSON.parse(b).contents[0].parts[0].text;
  const reply = () => {
    const body = NET.bodies.at(-1);
    if (!body.includes('종목마다')) return json(geminiOk);
    const its = [...promptOf(body).matchAll(/^\[(\d+)\] [^(\n]+\(한국 (\d{6})\)/gm)].map((m) => ({ no: +m[1], headline: H[m[2]] || '기타' }));
    return json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ items: its }) }] } }] });
  };
  const r1 = workspace(LIST.map(([code, name]) => ({ code, market: 'KR', name })));
  await pipeline(r1, { krPct: Object.fromEntries(LIST.map(([c, , p]) => [c, p])), krAt: NOW_KR, gemini: reply });
  const a1 = read(r1, 'analysis.json');
  assert.deepEqual([a1['005380'], a1['051910'] && a1['051910'].headline, a1['035720'] && a1['035720'].headline], [undefined, '배터리 수주 기대에 상승', '뚜렷한 재료 없이 시장 흐름 따라 상승'], JSON.stringify(a1));
  // 종합분석 — +4.2%에 '…급락'은 버림
  const bad = { candidates: [{ content: { parts: [{ text: JSON.stringify({ headline: '실적 우려에 급락', summary: 's', factors: ['f'], outlook: 'o' }) }] } }] };
  const r2 = workspace();
  writeData(r2, 'analysis.json', { '005930': { headline: '어제 진단', summary: '어제', model: 'model-primary', sig: '4|어제', at: NOW_KR - 1440 * MIN, pv: src.ANALYSIS_PV } });
  await pipeline(r2, { krPct: { '005930': 4.2 }, krAt: NOW_KR, gemini: () => json(NET.bodies.at(-1).includes("'삼성전자'이(가)") ? bad : geminiOk) });
  assert.equal(read(r2, 'analysis.json')['005930'].headline, '어제 진단', '종합분석도 버리고 직전 분석 유지');
  // 저장된 진단 — AI 차례가 아니어도(몫 없음) 지금 등락과 반대면 지움, 같은 방향은 그대로
  const r3 = workspace();
  writeData(r3, 'analysis.json', { '005930': { headline: '미국 보안주 강세에 동반 상승 기대감으로 관심 집중', lite: true, model: 'm', sig: '-5|x', at: NOW_KR - 10 * MIN, pv: src.ANALYSIS_PV },
    '000660': { headline: '반도체 업황 우려에 하락', lite: true, model: 'm', sig: '-4|x', at: NOW_KR - 10 * MIN, pv: src.ANALYSIS_PV } });
  const b = bud.startBudget(null, NOW_KR), cap = Math.floor(bud.capacity(b, ['model-primary', 'model-fallback']) * b.fraction);
  writeData(r3, 'status.json', statusSeed({ 'model-primary': Math.ceil(cap / 2), 'model-fallback': Math.floor(cap / 2) }));
  await pipeline(r3, { krPct: { '005930': -4.2, '000660': -3.8 }, krAt: NOW_KR });
  const a3 = read(r3, 'analysis.json');
  assert.deepEqual([a3['005930'], a3['000660'] && a3['000660'].headline], [undefined, '반도체 업황 우려에 하락'], JSON.stringify(a3));
  // 애프터마켓 진단(85차) — 시간외 등락(+)과 반대인 '…급락'은 버림
  const S = (s) => T(s) / 1000, REG_CLOSE = '2026-10-15T20:00:00Z';
  const closedQuote = (sym) => { const j = yahooChart(sym), now = Math.floor(Date.now() / 1000); Object.assign(j.chart.result[0].meta, { regularMarketTime: S(REG_CLOSE), currentTradingPeriod: { regular: { start: now - 7200, end: now - 3600 } } }); return j; };
  const extChart = { chart: { result: [{ meta: { currentTradingPeriod: { regular: { start: S('2026-10-15T13:30:00Z'), end: S(REG_CLOSE) } } }, timestamp: [S('2026-10-15T19:55:00Z'), S('2026-10-15T21:55:00Z')], indicators: { quote: [{ close: [225, 235] }] } }] } };
  const yahoo = (m, u) => { const sym = decodeURIComponent(m[1]); if (/interval=5m/.test(u)) return json(extChart); return json(sym === 'AAPL' ? closedQuote(sym) : yahooChart(sym)); };
  const extBad = () => json(NET.bodies.at(-1).includes('애프터마켓(시간외 거래)') ? { candidates: [{ content: { parts: [{ text: JSON.stringify({ items: [{ no: 1, headline: '실적 우려에 급락' }] }) }] } }] } : geminiOk);
  const r4 = workspace();
  writeData(r4, 'news.json', { AAPL: { ok: true, items: [{ title: 'Apple beats estimates as iPhone sales jump', pubMs: T('2026-10-15T20:40:00Z'), link: 'https://news.example.com/beat', source: 'Reuters' }] }, '005930': { ok: true, items: [] }, '000660': { ok: true, items: [] } });
  await pipeline(r4, { ...CALM, yahoo, gemini: extBad }, T('2026-10-15T22:07:00Z'), { refreshAll: false, extWhy: true });
  assert.ok(read(r4, 'quotes.json').quotes.find((y) => y.code === 'AAPL').ext.changePct >= 2, '애프터마켓 +');
  assert.equal(fs.existsSync(path.join(r4, 'docs', 'data', 'extwhy.json')), false, '시간외 등락과 반대 — 저장 안 함');
});
await test('한 줄 진단 묶음(60차, 화면): 카드는 "AI 간단" 배지와 진단 한 줄(펼침 없음 · 지난 거래일 것이면 주황 배지에 날짜) · "왜 움직였나" 출처도 "AI 간단" · 종합분석은 그대로', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const line = (k) => appJs.slice(appJs.indexOf(k), appJs.indexOf('\n', appJs.indexOf(k)));
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const ra = appJs.slice(appJs.indexOf('function renderAnalysis('), appJs.indexOf('// 수급 날짜 표시'));
  const why = appJs.slice(appJs.indexOf('function whyOf('), appJs.indexOf('function tileHtml('));
  const el = { innerHTML: '', classList: { toggle() {} }, querySelector: () => ({ addEventListener() {} }) };
  const ctx = { document: { getElementById: () => el }, state: { analysis: {}, news: {}, status: null, openAnalysis: new Set() }, keyDiscToday: () => null,
    fmtAiTime: () => '09:55', fmtNextAt: () => '', basisOf: () => '뉴스', WHY_MIN: 2 };
  const f = vm.runInNewContext([line('function cssId('), line('function esc('), block, ra, why].join('\n') + '; ({ renderAnalysis, whyOf })', ctx);
  const q = { code: 'A', name: '가나', market: 'KR', ok: true, changePct: 4.2, asOf: '2026-11-13T10:00:00+09:00' };
  const lite = { headline: '공급 계약 기대에 상승', lite: true, at: T('2026-11-13T09:55:00+09:00') };
  f.renderAnalysis(q, lite);
  assert.ok(el.innerHTML.startsWith('<div class="an-lite up"') && el.innerHTML.includes('<span class="an-badge">AI 간단</span><span class="an-head">공급 계약 기대에 상승</span>') && !el.innerHTML.includes('an-toggle'), el.innerHTML);
  f.renderAnalysis(q, { ...lite, at: T('2026-11-12T14:00:00+09:00') });
  assert.ok(el.innerHTML.includes('<span class="an-badge old">AI 간단 · 11/12</span>'), '지난 거래일 것: ' + el.innerHTML);
  f.renderAnalysis(q, { headline: '종합 진단', summary: '요약', factors: ['요인'], at: lite.at });
  assert.ok(el.innerHTML.includes('an-toggle') && el.innerHTML.includes('AI 종합분석') && !el.innerHTML.includes('AI 간단'), '종합분석은 그대로: ' + el.innerHTML);
  ctx.state.analysis.A = lite;
  assert.deepEqual([f.whyOf(q).src, f.whyOf(q).text], ['AI 간단', '공급 계약 기대에 상승']);
  ctx.state.analysis.A = { headline: '종합 진단', at: lite.at };
  assert.equal(f.whyOf(q).src, 'AI');
});
await test('이유(62차): 잡포스트식 자동 시세 기사(…원 형성·…원 기록한…거래대금·…원 약보합)는 시세 안내 · 자동 해설 틀(N% 하락한 X,·…점검한 X, N% 상승·N% 하락…이 변수·…에 시선)은 맨 뒤 · 동반성장·추모는 이유 아님 · 목표주가 방향은 호재·악재로 · 규제·제재 완화는 호재 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews, priceOnly })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-13T10:00:00+09:00'), sentiment: src.tagSentiment(title) });
  const pick = (titles, pct, names) => {
    const list = titles.map(it), a = src.pickReasonNews(list, pct, '20261113', kst, names), b = f.pickReasonNews(list, pct, '20261113', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + titles.join(' / '));
    return a ? a.title : null;
  };
  // 시세 안내(실제 11/12~11/13 잡포스트 제목) — 봇·화면 같게
  for (const t of ['한화오션 거래량 587,295주…47,650원 형성', '109,100원 기록한 안랩, 거래대금 43,839백만원', 'LS ELECTRIC 12만400원 약보합…장중 낙폭 축소', '대덕전자 14만6200원 보합권…고사양 기판 수율이 관건', '한화솔루션 2만4500원 강보합…거래량 359만주']) {
    assert.equal(src.priceOnly(t), true, '봇: ' + t); assert.equal(f.priceOnly(t), true, '화면: ' + t);
  }
  for (const t of ['삼성전자 7만원 돌파…외국인 순매수', '현대차 거래량 급증…로봇 기대감에 5% 상승', '한화오션, 보합권 등락 속 수주 소식']) {
    assert.equal(src.priceOnly(t), false, '봇: ' + t); assert.equal(f.priceOnly(t), false, '화면: ' + t);
  }
  // 자동 해설 틀은 맨 뒤 — 보통 기사가 있으면 그것
  for (const [t, name, pct] of [['5.88% 하락한 한화솔루션, 태양광 모듈·미국 생산 점검', '한화솔루션', -5], ['해외 플랜트 수주와 원가 관리 점검한 삼성E&A, 2.79% 상승', '삼성E&A', 4.4],
    ['한화오션 6.39% 하락…LNG선 수주잔고와 공정 손익이 변수', '한화오션', -6.4], ['현대건설 8만4700원 마감…원가 정상화와 수주잔고에 시선', '현대건설', 2.9],
    ['조선 수주잔고와 고선가 선박 인도에 시선…HD현대중공업 장중 271,500원', 'HD현대중공업', 3.4]])
    assert.equal(pick([t, name + ' 업황 점검'], pct, [name]), name + ' 업황 점검', '맨 뒤: ' + t);
  // 이유 아님
  for (const [t, name] of [['두산에너빌리티, 동반위 동반성장지수평가 ‘최우수 명예기업’ 선정', '두산에너빌리티'], ["[기업] HD건설기계, 에티오피아에 6·25 '추모의 벽' 건립", 'HD건설기계'],
    ["한화솔루션, 물류개선경진'대상'", '한화솔루션'], ["삼성E&A, 중동 'MEED 프로젝트상' 쾌거", '삼성E&A'], ['안랩, ‘디지털포렌식 챌린지 2026’ 우수상…민간 부문 1위', '안랩']])
    assert.equal(pick([t], 2.5, [name]), null, '이유 아님: ' + t);
  // 목표주가 방향 — 오른 날의 목표가 하향 기사는 이유 아님, 내린 날엔 이유
  const tp = '유안타증권 "HD현대중공업 목표주가 하향, 마스가 수혜 기대감 낮아져"';
  assert.equal(src.tagSentiment(tp).tone, 'neg', '[수혜·하향]이어도 목표주가 하향이면 악재');
  assert.equal(pick([tp], 4.3, ['HD현대중공업']), null, '오른 날의 목표가 하향 기사');
  assert.equal(pick([tp], -3, ['HD현대중공업']), tp, '내린 날엔 이유');
  assert.equal(src.tagSentiment('LS증권 "LIG D&A, 방사청 제재 정지·수주 증가 확인 필요"…목표가↓').tone, 'neg', '목표가↓');
  assert.equal(src.tagSentiment('"삼성전자 69만원"…목표주가 더 높인 반도체 애널리스트의 근거는?').tone, 'pos', '목표주가 높임');
  // 규제·제재 완화·유예는 호재 · 규제 강화는 그대로 악재
  const rx = '씨에스윈드 미국 해상풍력 규제 완화 논의에 기대감, 방성훈 보조금 공백에 대비 가능해져';
  assert.equal(src.tagSentiment(rx).tone, 'pos', '규제 완화');
  assert.equal(pick([rx], -5.9, ['씨에스윈드']), null, '내린 날의 규제 완화 기사');
  assert.equal(src.tagSentiment('中, 한화오션 美자회사 제재 유예 2개월 연장').tone, 'pos', '제재 유예');
  assert.equal(src.tagSentiment('정부, 플랫폼 규제 강화 추진').tone, 'neg', '규제 강화');
  assert.equal(src.tagSentiment('현대차, 원화 강세·원자재 부담…목표가 하향').tone, 'neg');
});
await test('이유(63차): "…까"로 묻는 제목(…씻어낼까·…반전 올까·…걸릴까…·…재현할까 : 부제·…팔까 말까?…)은 낱말 목록 없이 맨 뒤 · "까지"는 물음 아님 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-13T10:00:00+09:00'), sentiment: src.tagSentiment(title) });
  const pick = (titles, pct, names) => {
    const list = titles.map(it), a = src.pickReasonNews(list, pct, '20261113', kst, names), b = f.pickReasonNews(list, pct, '20261113', kst, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + titles.join(' / '));
    return a ? a.title : null;
  };
  // 실제 11/05~11/13 제목
  for (const [t, name, pct] of [["한화솔루션 박승덕 '블루웨이브'에 한시름 놔, 흔들리는 태양광 의구심 씻어낼까", '한화솔루션', 3],
    ['씨에스윈드, 해상풍력 수주 공백에 실적 후퇴…미국발 반전 올까', '씨에스윈드', -4],
    ['트럼프 관세 제동 걸릴까… 현대차·기아 주가 반등에도 기대·현실 엇갈려', '현대차', 3],
    ["HD현대중공업·한화오션·삼성중공업, 부유식 데이터센터에서 ‘드릴십 천하’ 재현할까 : 조선3사 '블루웨이브' 타고 수익원 찾기 분주", 'HD현대중공업', 3],
    ['삼성전자·하이닉스 급락에 팔까 말까?…존리가 짚은 3가지 [숫자 뒤의 진실]', '삼성전자', -4]])
    assert.equal(pick([t, name + ' 업황 점검'], pct, [name]), name + ' 업황 점검', '맨 뒤: ' + t);
  assert.equal(pick(['삼성전자, 3분기까지 누적 영업이익 30조…반도체 회복', '삼성전자 업황 점검'], 3, ['삼성전자']), '삼성전자, 3분기까지 누적 영업이익 30조…반도체 회복', "'까지'는 물음이 아님");
});
await test('AI 지시(64차): 수급이 전날 확정치면 오늘 원인으로 쓰지 말라(쓰려면 날짜) · 수급이 없으면 지어내지 말라 · 그날 수급·미국 종목은 그 말 없음 · 막연한 말은 늘 금지(수급을 근거로 부추기지 않음)', async () => {
  src.resetState(); src.setAiBudget(null); // 앞 파이프라인 테스트의 한도 배분(몫 0)을 끌고 오지 않게
  const quote = { ok: true, code: '353200', market: 'KR', name: '대덕전자', price: 146200, changePct: 2.4, high: 150000, low: 142000, asOf: '2026-11-13T10:00:00+09:00' };
  const body = async (flow, q = quote) => {
    NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
    await src.aiStockAnalysis({ quote: q, news: { ok: true, items: [] }, flow, history: null, disclosures: null, schedule: [], now: T('2026-11-13T10:01:00+09:00') });
    const b = NET.bodies.find((x, i) => isGemini(NET.calls[i]));
    assert.ok(b, 'AI 요청이 있어야 함');
    return JSON.parse(b).contents[0].parts[0].text;
  };
  const yday = await body({ date: '20261112', foreign: -153281, institution: 197210, individual: -40034 });
  assert.ok(yday.includes("수급은 11/12 확정치다 — 오늘 장중 매매가 아니니 오늘 움직임의 원인('기관·외국인 매수세 유입'·'외국인 매도 우위')으로 쓰지 말 것. 한 줄 진단(headline)에는 쓰지 말고"), yday);
  const none = await body(null);
  assert.ok(none.includes('수급 정보가 없다 — 외국인·기관 매매(매수세 유입·순매수)를 지어내지 말 것'), none);
  const nodate = await body({ foreign: 1, institution: 2, individual: -3 });
  assert.ok(nodate.includes('수급은 최근 거래일 값이다 — 오늘 장중 매매가 아니니'), '날짜를 모르면 최근 거래일 값');
  const today = await body({ date: '20261113', foreign: 1, institution: 2, individual: -3 });
  assert.ok(!today.includes('오늘 장중 매매가 아니니') && !today.includes('수급 정보가 없다'), '그날 확정치면 지시 없음');
  const us = await body(null, { ...quote, code: 'TSM', market: 'US', name: 'TSMC', currency: 'USD', price: 300, asOf: '2026-11-12T21:00:00Z' });
  assert.ok(!us.includes('수급 정보가 없다') && !us.includes('오늘 장중 매매가 아니니'), '미국 종목은 수급 지시 없음');
  assert.ok(yday.includes('뉴스·공시·시장 흐름처럼 위에서 확인되는 사실을 근거로') && !yday.includes('시장 흐름·수급처럼') && !yday.includes('재료가 보이지 않으면'), '막연한 말 늘 금지 · 수급을 근거로 부추기지 않음');
  // 66차 — '차익 실현 매물 출회'도 상투어 · 장중이면 장 상태와 '마감' 금지, 장 마감이면 그 말 없음
  assert.ok(yday.includes("'차익 실현 매물 출회'"), '차익 실현 매물도 상투어');
  const open = await body(null, { ...quote, marketStatus: 'OPEN' });
  assert.ok(open.includes('오늘 등락(11/13 거래일 · 장중): 2.40%') && open.includes("아직 장중이다 — '마감'·'마감했다'로 쓰지 말 것"), open);
  const closed = await body(null, { ...quote, marketStatus: 'CLOSE' });
  assert.ok(closed.includes('오늘 등락(11/13 거래일 · 장 마감): 2.40%') && !closed.includes('아직 장중이다'), '장 마감이면 그 말 없음');
  assert.ok(yday.includes('오늘 등락(11/13 거래일): 2.40%'), '장 상태를 모르면 예전 그대로');
});
await test('이유(65차): 미국 투자 의견·해설 글(Seeking Alpha "X: … (NASDAQ:XXX)"·"(Rating Upgrade/Downgrade)"·"X: Buy/Sell/Hold …"·"Looks Fully Priced"·"May Be Undervalued"·"Prediction: …"·"… - Here\'s Why")은 맨 뒤 · 뉴스(Benzinga "… - Tesla (NASDAQ:TSLA)"·SA 뉴스 "… (SMCI:NASDAQ)")는 그대로 · 봇·화면 같음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', {});
  const ny = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: T('2026-11-12T18:00:00Z'), sentiment: src.tagSentiment(title) });
  const pick = (titles, pct, names) => {
    const list = titles.map(it), a = src.pickReasonNews(list, pct, '20261112', ny, names), b = f.pickReasonNews(list, pct, '20261112', ny, names);
    assert.equal(b ? b.title : null, a ? a.title : null, '봇·화면 같은 선택: ' + titles.join(' / '));
    return a ? a.title : null;
  };
  // 실제 11/05~11/13 제목 — 방향 모를 보통 기사가 있으면 그것
  for (const [t, name, code, pct] of [['Plug Power: Sell On Increased Risk Of Near-Term Dilution (Rating Downgrade) (NASDAQ:PLUG)', '플러그파워', 'PLUG', -8.9],
    ['Nvidia: Goodbye Jensen Huang (NASDAQ:NVDA)', '엔비디아', 'NVDA', -4.3], ['Apple: Capex-Light AI Amid Regulatory Uncertainty (Rating Upgrade)', '애플', 'AAPL', 2.5],
    ['Apple: Sell - The Premium Without The Growth', '애플', 'AAPL', -2.5], ['Plug Power (PLUG) Stock Looks Fully Priced On Its 97% Five Year Slump', '플러그파워', 'PLUG', -8.9],
    ['Supermicro (SMCI) Stock May Be Undervalued Following Fresh AI Server Launches', '슈퍼 마이크로 컴퓨터', 'SMCI', 3],
    ['Prediction: After Losing Over $1.7 Trillion in Market Cap This Year, Nvidia Stock Will Rebound in Epic Fashion', '엔비디아', 'NVDA', 3],
    ["Amazon.com (NASDAQ:AMZN) Stock Falls 1.7% - Here's Why", '아마존닷컴', 'AMZN', -2.1]])
    assert.equal(pick([t, `${code} annual shareholder meeting scheduled`], pct, [name, code]), `${code} annual shareholder meeting scheduled`, '맨 뒤: ' + t);
  // 뉴스는 그대로
  for (const [t, name, code, pct] of [['Tesla Stock Best Run in a Year on SpaceX Merger Report - Tesla (NASDAQ:TSLA)', '테슬라', 'TSLA', 3],
    ["Super Micro Computer falls 5%, retracing some of Wednesday's gains (SMCI:NASDAQ)", '슈퍼 마이크로 컴퓨터', 'SMCI', -5]])
    assert.equal(pick([t, `${code} annual shareholder meeting scheduled`], pct, [name, code]), t, '뉴스: ' + t);
});
await test('지수 핵심 이유(67차): 장중 보합이면 "○○ 장중" 기사·장 밖 보합은 "○○ 증시 마감" · AI에 장중이면 "지금 …% 보합 중"과 "마감 금지", 장 밖이면 "…% 보합했다"', async () => {
  src.resetState(); src.setAiBudget(null);
  const now = T('2026-11-13T12:10:00+09:00');
  const q = () => NET.calls.map((u) => decodeURIComponent(u)).filter((u) => /news\.google\.com/.test(u)).map((u) => new URL(u).searchParams.get('q').replace(/\s+when:\S+/, ''));
  const body = () => { const b = NET.bodies.find((x, i) => isGemini(NET.calls[i])); return b ? JSON.parse(b).contents[0].parts[0].text : ''; };
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.getIndexReason('코스피', -0.35, null, now, true);
  assert.ok(q().includes('코스피 장중') && !q().includes('코스피 증시 마감'), '장중 보합 → 장중 기사: ' + q().join(' / '));
  assert.ok(body().includes('오늘(11/13 장중) 코스피이(가) 지금 -0.35%로 보합 중이다') && body().includes("아직 장중이다 — '마감'·'마감했다'로 쓰지 말고"), body().slice(0, 400));
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.getIndexReason('코스피', -0.35, null, T('2026-11-13T16:30:00+09:00'), false);
  assert.ok(q().includes('코스피 증시 마감') && !q().includes('코스피 장중'), '장 밖 보합 → 증시 마감 기사');
  assert.ok(body().includes('오늘(11/13) 코스피이(가) -0.35% 보합했다') && !body().includes('아직 장중이다'), body().slice(0, 300));
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.getIndexReason('코스닥', 2.4, null, now, true);
  assert.ok(q().includes('코스닥 급등 이유'), '급등락은 그대로 이유 기사');
});
await test('지수 핵심 이유(93차): 보합은 ±0.5% 안쪽만 — ±0.5~1%는 AI에 "지금 …% 상승·하락 중"(검색어·화면 머리의 ±1% 구간은 그대로) · 기사 속 등락은 기사를 쓴 때의 것이니 지금 등락에 맞추라는 지시', async () => {
  src.resetState(); src.setAiBudget(null);
  assert.deepEqual([-1.2, -1, -0.62, -0.5, -0.49, 0, 0.35, 0.49, 0.5, 0.8, 1, 2.6].map(src.coreDir), ['급락', '급락', '하락', '하락', '보합', '보합', '보합', '보합', '상승', '상승', '급등', '급등']);
  const q = () => NET.calls.map((u) => decodeURIComponent(u)).filter((u) => /news\.google\.com/.test(u)).map((u) => new URL(u).searchParams.get('q').replace(/\s+when:\S+/, ''));
  const body = () => { const b = NET.bodies.find((x, i) => isGemini(NET.calls[i])); return b ? JSON.parse(b).contents[0].parts[0].text : ''; };
  // 11/19 15:50 코스피 +0.8% — '지금 0.8x%로 보합 중'으로 넘겨 '…하락했으나 기관 매수에 보합권 회복'(14:07 기사 그대로)이 됐다
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const r = await src.getIndexReason('코스피', 0.8, null, T('2026-11-19T15:50:00+09:00'), true);
  assert.equal(r.dir, 'flat', '검색어·화면 머리 구간은 ±1% 그대로');
  assert.ok(q().includes('코스피 장중'), q().join(' / '));
  assert.ok(body().includes('오늘(11/19 장중) 코스피이(가) 지금 0.80%로 상승 중이다') && body().includes('"summary":"오늘 코스피 상승 핵심 이유'), body().slice(0, 600));
  assert.ok(body().includes('기사 속 지수 등락(보합권·하락 전환·반등 등)은 기사를 쓴 때의 것이라 지금과 다를 수 있다') && body().includes('지금 등락(0.80% 상승)에 맞춰 써라'), '기사 시점 지시');
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.getIndexReason('코스닥', -0.62, null, T('2026-11-19T17:00:00+09:00'), false);
  assert.ok(body().includes('오늘(11/19) 코스닥이(가) -0.62% 하락했다') && body().includes('지금 등락(-0.62% 하락)'), body().slice(0, 300));
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.getIndexReason('코스피', 0.3, null, T('2026-11-19T11:00:00+09:00'), true);
  assert.ok(body().includes('지금 0.30%로 보합 중이다'), '±0.5% 안쪽은 보합');
});
await test('지수 핵심 이유(68차): 판단 근거 검색어(aiQuery)를 남겨 장중엔 지금 검색어와 다른 기사로 만든 판단을 다시 함(90분 안이어도) · 같으면 재사용 · 장 밖은 그대로 · aiQuery 없던 예전 보합 판단은 장중이면 다시, 급등락은 그대로', async () => {
  src.resetState(); src.setAiBudget(null);
  const now = T('2026-11-13T13:50:00+09:00');
  const run = async (prev, open, pct = -0.5, opts = {}) => {
    NET.routes = routes(opts); NET.calls = []; NET.bodies = []; NET.blocked = [];
    const r = await src.getIndexReason('코스피', pct, prev, now, open);
    return { r, n: NET.calls.filter((u) => isGemini(u)).length };
  };
  const ai = { summary: '13:45 판단', items: [{ title: 't', why: 'w' }], model: 'm' };
  // 예전 형식(aiQuery 없음) 보합 판단 — 장중이면 5분 전 것이어도 다시
  let x = await run({ dir: 'flat', query: '코스피 장중', ai, aiAt: now - 5 * MIN, aiSig: '-1|x' }, true);
  assert.deepEqual([x.n, x.r.aiQuery], [1, '코스피 장중'], '예전 보합 판단은 장중에 다시');
  // 방금 만든 판단(근거 검색어 같음) — 90분 안이면 재사용
  const again = await run(x.r, true);
  assert.deepEqual([again.n, again.r.ai.summary], [0, x.r.ai.summary], '같은 검색어 판단은 재사용');
  // 장 밖에 '증시 마감' 기사로 만든 판단 — 장중이면 다시
  x = await run({ dir: 'flat', query: '코스피 증시 마감', ai, aiAt: now - 5 * MIN, aiSig: '-1|x', aiQuery: '코스피 증시 마감' }, true);
  assert.equal(x.n, 1, '다른 검색어 판단은 장중에 다시');
  // 장 밖이면 다른 검색어로 만든 판단도 그대로(등락 구간 그대로) — 오늘 마감 기사가 아직 없을 때(73차 — 나오면 한 번 다시)
  x = await run({ dir: 'flat', query: '코스피 장중', ai, aiAt: now - 5 * MIN, aiSig: '-1|x', aiQuery: '코스피 장중' }, false, -0.6, { news: () => text(rss('', '코스피')) });
  assert.deepEqual([x.n, x.r.ai.summary], [0, '13:45 판단'], '장 밖은 그대로');
  // 예전 형식 급락 판단 — 검색어가 늘 같아 그대로(90분 안 재사용)
  x = await run({ dir: 'down', query: '코스피 급락 이유', ai, aiAt: now - 5 * MIN, aiSig: '-2|x' }, true, -2.1);
  assert.deepEqual([x.n, x.r.aiQuery], [0, '코스피 급락 이유'], '예전 급락 판단은 그대로');
  // 장 밖에서 방향이 바뀌면(급락 → 보합) 예전 판단은 버림 — 방향 확인(장중엔 검색어도 달라 함께 걸려 따로 본다)
  x = await run({ dir: 'down', query: '코스피 급락 이유', ai, aiAt: now - 5 * MIN, aiSig: '-2|x', aiQuery: '코스피 급락 이유' }, false, -0.5);
  assert.equal(x.n, 1, '장 밖 방향 바뀜 → 다시');
});
await test('AI 종합분석 판(69차): 지시문 판(ANALYSIS_PV)이 다르거나 없는 예전 진단은 입력이 같아도 다시 · 같은 판은 재사용 · 새 분석엔 판을 남김', async () => {
  const stockCalls = () => NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && b.includes("'삼성전자'이(가)")).length;
  const r = workspace();
  await pipeline(r, { krPct: { '005930': 4.2, '000660': 0.3 }, krAt: NOW_KR });
  const a1 = read(r, 'analysis.json')['005930'];
  assert.equal(a1.pv, src.ANALYSIS_PV, '새 분석엔 판');
  // 같은 판·같은 입력 → 재사용
  await pipeline(r, { krPct: { '005930': 4.2, '000660': 0.3 }, krAt: NOW_KR + 5 * MIN }, NOW_KR + 5 * MIN);
  assert.equal(stockCalls(), 0, '같은 판은 재사용');
  // 판이 없으면(예전 지시문) 입력이 같아도 다시 · 다른 판도
  writeData(r, 'analysis.json', { '005930': { ...a1, pv: undefined } });
  await pipeline(r, { krPct: { '005930': 4.2, '000660': 0.3 }, krAt: NOW_KR + 10 * MIN }, NOW_KR + 10 * MIN);
  assert.equal(stockCalls(), 1, '판 없는 예전 진단은 다시');
  assert.equal(read(r, 'analysis.json')['005930'].pv, src.ANALYSIS_PV);
  writeData(r, 'analysis.json', { '005930': { ...a1, pv: src.ANALYSIS_PV - 1 } });
  await pipeline(r, { krPct: { '005930': 4.2, '000660': 0.3 }, krAt: NOW_KR + 15 * MIN }, NOW_KR + 15 * MIN);
  assert.equal(stockCalls(), 1, '다른 판도 다시');
});
await test('AI 지시(70차): 위에 없는 사건을 배경지식으로 원인 삼지 않기(지금 연·월을 밝힘 — 한 줄 진단 묶음도) · 수집된 뉴스(원인 아닌 기사·시세 안내 뺀)도 오늘 공시도 없으면 재료가 없다고·요인도 확인되는 것만 · 시세 안내 기사는 AI에 안 넘김', async () => {
  src.resetState(); src.setAiBudget(null);
  const quote = { ok: true, code: '322000', market: 'KR', name: 'HD현대에너지솔루션', price: 30000, changePct: -3.58, high: 31500, low: 29800, marketStatus: 'CLOSE', asOf: '2026-11-13T15:30:00+09:00' };
  const it = (title) => ({ title, pubMs: T('2026-11-13T10:00:00+09:00'), source: '테스트일보', sentiment: src.tagSentiment(title) });
  const bodyOf = async (items, discs) => {
    NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
    await src.aiStockAnalysis({ quote, news: { ok: true, items }, flow: null, history: null, disclosures: { ok: true, items: discs }, schedule: [], now: T('2026-11-13T16:05:00+09:00') });
    return NET.bodies.find((b, i) => isGemini(NET.calls[i])) || '';
  };
  const NOMAT = '이 종목만의 뉴스·오늘 공시가 없다';
  let b = await bodyOf([], []);
  assert.ok(b.includes('배경지식으로 끌어와 원인으로 쓰지 말 것') && b.includes('지금(2026년 11월)'), '배경지식 금지 · 지금 연·월: ' + b.slice(0, 1500));
  assert.ok(!b.includes('서킷브레이커'), '시장 줄이 없으면 시장 조치 지시도 없음(114차)');
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.aiStockAnalysis({ quote, news: { ok: true, items: [] }, flow: null, history: null, disclosures: { ok: true, items: [] }, schedule: [], market: { name: '코스피', pct: -6.16, events: ['매도 사이드카 09:02'] }, now: T('2026-11-13T16:05:00+09:00') });
  const bm = NET.bodies.find((x, i) => isGemini(NET.calls[i])) || '';
  assert.ok(bm.includes('(오늘 매도 사이드카 09:02)') && bm.includes("적혀 있지 않은 서킷브레이커를 쓰거나 '서킷브레이커급'처럼 부풀리지 말 것"), '국내 종목의 시장 줄이 있으면 적혀 있지 않은 시장 조치 금지(114차): ' + bm.slice(0, 1800));
  assert.ok(b.includes(NOMAT) && b.includes("'뚜렷한 재료 없이 하락'") && b.includes('1~2개도 된다'), '뉴스·공시가 없으면 재료가 없다고 · 요인도 확인되는 것만');
  b = await bodyOf([it('HD현대에너지솔루션, 태양광 모듈 대규모 수주')], []);
  assert.ok(!b.includes(NOMAT) && b.includes('배경지식으로 끌어와'), '뉴스가 있으면 재료 없음 지시는 없음 · 배경지식 금지는 늘');
  b = await bodyOf([it('HD현대에너지솔루션 주가, 11월 13일 장중 30,000원 3.58% 하락'), it('HD현대에너지솔루션, 산학협력 인재 양성 협약')], []);
  assert.ok(b.includes(NOMAT) && !b.includes('30,000원 3.58%'), '시세 안내·원인 아닌 기사뿐이면 재료 없는 날(시세 안내도 AI에 안 넘김)');
  b = await bodyOf([], [{ date: '20261113', tag: '계약', title: '단일판매ㆍ공급계약체결' }]);
  assert.ok(!b.includes(NOMAT), '오늘 공시가 있으면 재료 없음 지시는 없음');
  b = await bodyOf([], [{ date: '20261111', tag: 'IR', title: '기업설명회(IR)개최' }]);
  assert.ok(b.includes(NOMAT), '지난 공시만 있으면 재료 없는 날');
  // 한 줄 진단 묶음도 배경지식 금지
  const reply = { items: [{ no: 1, headline: '가' }, { no: 2, headline: '나' }] };
  NET.routes = routes({ gemini: () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] }) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const row = (code, pct) => ({ quote: { code, name: code, market: 'KR', changePct: pct, asOf: '2026-11-13T09:58:00+09:00' } });
  await src.aiStockBriefs([row('000001', 3), row('000002', -3)], T('2026-11-13T10:00:00+09:00'));
  const raw = NET.bodies.find((x, i) => isGemini(NET.calls[i])) || '{}';
  const prompt = JSON.parse(raw).contents?.[0]?.parts?.[0]?.text || '';
  assert.ok(prompt.includes('배경지식으로 끌어와 원인으로 쓰지 말 것') && prompt.includes('지금(2026년 11월)'), '한 줄 진단 묶음도: ' + prompt.slice(0, 900));
  assert.ok(!prompt.includes('서킷브레이커'), '한 줄 진단 묶음 — 시장이 없으면 시장 조치 지시도 없음(114차)');
  NET.calls = []; NET.bodies = [];
  const rowM = (code, pct) => ({ ...row(code, pct), market: { name: '코스피', pct: -6.16, events: ['매도 사이드카 09:02'] } });
  await src.aiStockBriefs([rowM('000001', 3), rowM('000002', -3)], T('2026-11-13T10:00:00+09:00'));
  const pm = JSON.parse(NET.bodies.find((x, i) => isGemini(NET.calls[i])) || '{}').contents?.[0]?.parts?.[0]?.text || '';
  assert.ok(pm.includes("적혀 있지 않은 서킷브레이커를 쓰거나 '서킷브레이커급'처럼 부풀리지 말 것"), '한 줄 진단 묶음도 국내 종목의 시장이 있으면 시장 조치 금지(114차): ' + pm.slice(0, 900));
});
await test('AI 재분석(71차): 장중 등락만 조금 바뀌면(방향·5% 선·뉴스·수급·공시 그대로, 차이 max(2%p, 직전의 30%) 안쪽) 직전 분석 그대로 · 많이 바뀌면 다시 · 장이 끝나면 마감 등락 구간이 다를 때 한 번 다시', async () => {
  assert.equal(util.nearSig('12|f|뉴스', '13|f|뉴스'), true, '12→13');
  assert.equal(util.nearSig('12|f|뉴스', '9|f|뉴스'), true, '12→9 — 차이 3 < 3.6');
  assert.equal(util.nearSig('12|f|뉴스', '8|f|뉴스'), false, '12→8 — 차이 4 ≥ 3.6');
  assert.equal(util.nearSig('3|f|뉴스', '4|f|뉴스'), true, '3→4 — 차이 1 < 2');
  assert.equal(util.nearSig('3|f|뉴스', '5|f|뉴스'), false, '3→5 — 차이 2면 다시');
  assert.equal(util.nearSig('-12|f|뉴스|d:1', '-11|f|뉴스|d:1'), true, '내린 쪽·공시 그대로');
  assert.equal(util.nearSig('2|f|뉴스', '-2|f|뉴스'), false, '방향이 바뀌면 다시');
  assert.equal(util.nearSig('1|f|뉴스', '0|f|뉴스'), false, '부호가 다르면(0 포함) 차이가 작아도 다시 — 기준이 바뀌어도 방향은 늘 따로 본다');
  assert.equal(util.nearSig('6|f|뉴스', '5|f|뉴스'), false, '5% 선을 넘나들면 다시(급등·급락 말)');
  assert.equal(util.nearSig('5|f|뉴스', '4|f|뉴스'), true, '5% 선 안쪽끼리');
  assert.equal(util.nearSig('12|f|뉴스', '12|f|새 뉴스'), false, '뉴스가 바뀌면 다시');
  assert.equal(util.nearSig('12|f|뉴스', '13|g|뉴스'), false, '수급이 바뀌면 다시');
  assert.equal(util.nearSig('12|f|뉴스|d:1', '13|f|뉴스|d:2'), false, '공시가 바뀌면 다시');
  assert.equal(util.nearSig(null, '3|f'), false);
  assert.equal(util.nearSig('x|f', 'y|f'), false, '등락이 숫자가 아니면 다시');
  // 봇 — 장중 12% 분석 → 13% 그대로 → 8% 다시 → 마감 9%(구간 다름) 한 번 다시 → 마감 9% 그대로
  const stockCalls = () => NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && b.includes("'삼성전자'이(가)")).length;
  const r = workspace();
  await pipeline(r, { krPct: { '005930': 12, '000660': 0.3 }, krAt: NOW_KR });
  assert.equal(stockCalls(), 1);
  await pipeline(r, { krPct: { '005930': 13, '000660': 0.3 }, krAt: NOW_KR + 5 * MIN }, NOW_KR + 5 * MIN);
  assert.equal(stockCalls(), 0, '장중 12→13% — 직전 분석 그대로');
  assert.equal(read(r, 'analysis.json')['005930'].sig.split('|')[0], '12', '비교 기준은 직전 분석 때 등락(조금씩 밀려도 쌓임)');
  await pipeline(r, { krPct: { '005930': 8, '000660': 0.3 }, krAt: NOW_KR + 10 * MIN }, NOW_KR + 10 * MIN);
  assert.equal(stockCalls(), 1, '장중 12→8% — 다시');
  await pipeline(r, { krPct: { '005930': 9, '000660': 0.3 }, krAt: NOW_KR + 15 * MIN, krStatus: 'CLOSE' }, NOW_KR + 15 * MIN);
  assert.equal(stockCalls(), 1, '마감 9%(분석 때 8%) — 한 번 다시');
  await pipeline(r, { krPct: { '005930': 9, '000660': 0.3 }, krAt: NOW_KR + 20 * MIN, krStatus: 'CLOSE' }, NOW_KR + 20 * MIN);
  assert.equal(stockCalls(), 0, '마감 9% 그대로 — 재사용');
});
await test('지수 핵심 이유(73차): 장이 끝나면 장중 기사로 만든 보합 판단을 마감 기사로 한 번 다시 — 오늘 날짜에 제목에 "마감"이 든 기사가 나온 뒤에만 · 다시 만든 뒤엔 그대로 · 급등락(검색어 같음)은 그대로', async () => {
  src.resetState(); src.setAiBudget(null);
  const now = Date.now(); // 구글 뉴스 '최근 2일' 거름이 실제 시각 기준이라 실제 시각으로(장 안팎은 open으로 넘김)
  const feed = (list) => `<?xml version="1.0"?><rss><channel>${list.map(([t, ms], i) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/c${i}</link><pubDate>${new Date(ms).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item>`).join('')}</channel></rss>`;
  const run = async (prev, list, pct = -0.98, open = false) => {
    NET.routes = routes({ news: () => text(feed(list)) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
    const r = await src.getIndexReason('코스피', pct, prev, now, open);
    return { r, n: NET.calls.filter((u) => isGemini(u)).length };
  };
  const ai = { summary: '15:25 장중 판단', items: [{ title: 't', why: 'w' }], model: 'm' };
  const intraday = { dir: 'flat', query: '코스피 장중', ai, aiAt: now - 10 * MIN, aiSig: '-1|x', aiQuery: '코스피 장중' };
  const todayClose = ['코스피, 외국인 매도에 0.98% 내린 5290 마감', now];
  const ydayClose = ['코스피, 1% 오른 5342 마감', now - 26 * 3600e3];
  const todayOther = ['[fn오후시황] 코스피 하락 전환', now];
  let x = await run(intraday, [ydayClose, todayOther]);
  assert.deepEqual([x.n, x.r.ai.summary], [0, '15:25 장중 판단'], '오늘 마감 기사가 아직 없으면 그대로(어제 마감 기사·오늘 다른 기사뿐)');
  x = await run(intraday, [todayClose, ydayClose]);
  assert.deepEqual([x.n, x.r.aiQuery], [1, '코스피 증시 마감'], '오늘 마감 기사가 나오면 한 번 다시');
  const again = await run(x.r, [todayClose, ydayClose]);
  assert.deepEqual([again.n, again.r.aiQuery], [0, '코스피 증시 마감'], '다시 만든 뒤엔 그대로');
  x = await run({ ...intraday, dir: 'down', query: '코스피 급락 이유', aiQuery: '코스피 급락 이유', aiSig: '-2|x' }, [todayClose], -2.1);
  assert.equal(x.n, 0, '급락 판단은 장 안팎 검색어가 같아 그대로');
});
await test('AI 지시(74차): 종합분석 진단도 짧게 끝맺기("…에 하락"·"…로 하락", "~했습니다" 금지) · 진단 끝 마침표는 뗌(종합분석·한 줄 진단)', async () => {
  src.resetState(); src.setAiBudget(null);
  const reply = (o) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] });
  NET.routes = routes({ gemini: reply({ headline: '수출 규제 우려에 하락. ', summary: 's', factors: ['f'], outlook: 'o' }) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const quote = { ok: true, code: '005930', market: 'KR', name: '삼성전자', price: 100000, changePct: -3.2, high: 103000, low: 99000, marketStatus: 'CLOSE', asOf: '2026-11-13T15:30:00+09:00' };
  const a = await src.aiStockAnalysis({ quote, news: { ok: true, items: [] }, flow: null, history: null, disclosures: null, schedule: [], now: T('2026-11-13T16:00:00+09:00') });
  const body = NET.bodies.find((b, i) => isGemini(NET.calls[i])) || '';
  assert.ok(body.includes("'…에 하락'·'…로 하락'처럼 짧게 끝맺고 '~했습니다'·'~보였다' 같은 문장 끝은 쓰지 말 것"), '짧게 끝맺기 지시: ' + body.slice(-500));
  assert.equal(a && a.headline, '수출 규제 우려에 하락', '끝 마침표 뗌');
  NET.routes = routes({ gemini: reply({ items: [{ no: 1, headline: '공급 계약에 상승.' }, { no: 2, headline: '시장 흐름 따라 하락。' }] }) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const row = (code, pct) => ({ quote: { code, name: code, market: 'KR', changePct: pct, asOf: '2026-11-13T09:58:00+09:00' } });
  const got = await src.aiStockBriefs([row('000001', 3), row('000002', -3)], T('2026-11-13T10:00:00+09:00'));
  assert.deepEqual(Object.values(got || {}).map((v) => v.headline), ['공급 계약에 상승', '시장 흐름 따라 하락'], '한 줄 진단도 끝 마침표 뗌');
});
await test('미국 실적 일정(75차): 나스닥이 다음 분기 날짜를 주거나 날짜를 안 줘도 지난·당일 실적 일정은 남김 · 날짜를 못 받으면 앞으로의 일정도 남김 · 받은 날과 같은 날은 받은 것으로 · 날짜를 못 읽으면 나스닥 문구를 진단으로', async () => {
  const cal = await import('./calendar.mjs');
  const e = (d, t = '실적 발표') => ({ d, k: 'earn', t, c: 'AAPL', n: '애플', m: 'US' });
  const days = (l) => l.map((x) => x.d).sort();
  assert.deepEqual(days(cal.mergeEarn([], [e('20261001'), e('20261015'), e('20261029')], '20261015')), ['20261001', '20261015', '20261029'], '날짜를 못 받으면 모두 남김');
  assert.deepEqual(days(cal.mergeEarn([e('20270128')], [e('20261001'), e('20261015'), e('20261029')], '20261015')), ['20261001', '20261015', '20270128'], '다음 분기 날짜 — 지난·오늘 것은 남기고 앞으로의 옛 날짜는 버림');
  assert.deepEqual(cal.mergeEarn([e('20261029')], [e('20261029', '실적 발표(예상일)')], '20261015').map((x) => x.t), ['실적 발표'], '같은 날은 받은 것으로');
  assert.deepEqual(cal.mergeEarn([e('20261015')], [e('20261015', '실적 발표(예상일)')], '20261015').map((x) => x.t), ['실적 발표'], '오늘 날짜도 받은 것으로');
  // 봇 — 직전 달력의 애플 실적 일정(지난 10/1·앞으로 10/29)이 나스닥이 날짜를 안 줘도 남고, 나스닥 문구를 진단으로
  const items = [{ code: 'AAPL', market: 'US', name: '애플' }, { code: 'TSLA', market: 'US', name: '테슬라' }];
  const root = workspace(items);
  writeData(root, 'calendar.json', { v: 1, pv: cal.PARSER_V, at: NOW_KR - 4 * 3600e3, codes: ['AAPL', 'TSLA'], kr: 'off', us: 'ok', docs: {}, diag: [], events: [e('20261001'), e('20261029', '실적 발표(예상일)')] });
  const noDate = (kind, sym) => (sym !== 'AAPL' ? text('not found', 404) : json(kind === 'earn' ? { data: { announcement: 'Earnings announcement for AAPL: N/A', reportText: 'No upcoming   earnings date' } } : NASDAQ_DIV));
  await pipeline(root, { nasdaq: noDate }, NOW_KR, { calendar: true });
  let c = read(root, 'calendar.json');
  assert.deepEqual(c.events.filter((x) => x.c === 'AAPL' && x.k === 'earn').map((x) => x.d), ['20261001', '20261029'], '날짜를 못 받아도 지난·앞으로 일정 남김');
  assert.deepEqual(c.usDiag, [{ c: 'AAPL', a: 'Earnings announcement for AAPL: N/A', r: 'No upcoming earnings date' }, { c: 'TSLA', st: 'HTTP 404' }], '진단 — 나스닥 문구·자료 없는 종목');
  // 다음 분기 날짜(1/28)를 받으면 — 지난 10/1은 남고 앞으로의 옛 날짜(10/29)는 버림
  writeData(root, 'calendar.json', { ...c, at: NOW_KR - 4 * 3600e3 });
  const next = (kind, sym) => (sym !== 'AAPL' ? text('not found', 404) : json(kind === 'earn' ? { data: { announcement: 'Earnings announcement* for AAPL: Jan 28, 2027', reportText: 'expected* to report earnings on 01/28/2027 after market close.' } } : NASDAQ_DIV));
  await pipeline(root, { nasdaq: next }, NOW_KR, { calendar: true });
  c = read(root, 'calendar.json');
  assert.deepEqual(c.events.filter((x) => x.c === 'AAPL' && x.k === 'earn').map((x) => x.d), ['20261001', '20270128']);
  assert.deepEqual(c.usDiag, [{ c: 'TSLA', st: 'HTTP 404' }], '날짜를 읽은 종목은 진단에 없음');
});
await test('정규장 종가 표시(76차): 시간외 줄이 있으면 큰 등락 옆에 "정규장 종가"(미국 애프터·프리, 국내 시간외) · 장중이거나 시간외 가격이 없으면 안 붙음 · 카드 큰 등락 옆', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const mo = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('\n', appJs.indexOf('function marketOf(')));
  const ct = appJs.slice(appJs.indexOf('function closeTag('), appJs.indexOf('function renderBoard('));
  const g = vm.runInNewContext(`${mo}\n${appJs.slice(appJs.indexOf('function extOf('), appJs.indexOf('function extRow('))}\n${ct}; ({ closeTag })`, {});
  const ext = { session: 'post', price: 25.52, change: 1.38, changePct: 5.71, at: 1 };
  assert.ok(g.closeTag({ ok: true, market: 'US', marketStatus: 'CLOSE', ext }).includes('>정규장 종가<'), '애프터가 있으면 붙음');
  assert.ok(g.closeTag({ ok: true, market: 'US', marketStatus: 'CLOSE', ext: { ...ext, session: 'pre' } }).includes('>정규장 종가<'), '프리도');
  assert.ok(g.closeTag({ ok: true, market: 'KR', marketStatus: 'CLOSE', ext }).includes('>정규장 종가<'), '국내 시간외도');
  assert.equal(g.closeTag({ ok: true, market: 'US', marketStatus: 'OPEN', ext }), '', '장중엔 안 붙음');
  assert.equal(g.closeTag({ ok: true, market: 'US', marketStatus: 'CLOSE' }), '', '시간외 가격이 없으면 안 붙음');
  assert.ok(appJs.includes('(${fmtPct(q.changePct)})</span>${closeTag(q)}\n    </div>\n    ${extRow(q)}') || appJs.includes('(${fmtPct(q.changePct)})</span>${closeTag(q)}\r\n    </div>\r\n    ${extRow(q)}'), '카드 큰 등락 바로 옆');
});
await test('뉴스(77차): 미국 내부자 거래 보고(Form 4) 자동 기사(임원 보상 주식 전환·세금 원천징수·계획 매도)는 받을 때 뺌 · 직함만 나오는 보통 기사는 그대로', async () => {
  const real = ['Amazon (AMZN) executive converts 9,352 stock awards and sells shares under a trading plan.', 'Amazon (AMZN) director Brad D. Smith converts a stock award into shares held in trust.',
    'Amazon (AMZN) director Edith W. Cooper holds 10,264 shares after stock award conversion.', 'Amazon (AMZN) director holds 55,204 shares after converting a stock award.',
    'Microsoft (MSFT) EVP Amy Coleman delivers or withholds 89 shares for exercise price or tax liability.', 'Super Micro Computer (SMCI) withholds executive shares for taxes at $27.79 each.',
    'Tax withholding at $27.79 a share at Super Micro Computer (SMCI) involved no market sales.', "Super Micro Computer (SMCI) withholds shares from its CEO's spouse for taxes, not a market trade.",
    "214 shares were withheld for taxes in a Super Micro Computer (SMCI) executive's stock settlement.", 'Microsoft (MSFT) EVP and CFO Amy Hood Sells 7,305 Shares',
    'After buying 1,715 shares, Super Micro Computer (SMCI) director Scott Angel holds 8,770.', 'Microsoft (MSFT) CFO sells 5,912 and 1,393 shares under a prearranged trading plan.'];
  for (const t of real) assert.equal(src.INSIDER_RE.test(t), true, '내부자 거래: ' + t);
  for (const t of ['What Does Nvidia (NVDA) CEO Resignation Mean For Its AI Leadership?', 'Amazon Stock (AMZN) Falls 1.7% on Anthropic IPO Filing (Nov 11)', 'Nvidia (NVDA) CEO Jensen Huang resigns amid board probe',
    'Microsoft (MSFT) executive says AI demand holds up into 2027', 'Tesla (TSLA) director warns on robotaxi timeline as shares slide', 'Nvidia interim-CEO Colette Kress speaks on quarterly revenue hitting $116B'])
    assert.equal(src.INSIDER_RE.test(t), false, '보통 기사: ' + t);
  // 봇 — 받을 때 뺀다
  const item = (t, i) => '<item><title>' + t + ' - Stock Titan</title><link>https://news.example.com/f' + i + '</link><pubDate>' + RSS_PUB + '</pubDate><source url="https://news.example.com">Stock Titan</source></item>';
  const feed = (ts) => text('<?xml version="1.0"?><rss><channel>' + ts.map(item).join('') + '</channel></rss>');
  const root = workspace();
  await pipeline(root, { news: (m, u) => (/AAPL/.test(new URL(u).searchParams.get('q'))
    ? feed(['Apple (AAPL) director Art Levinson sells 90,000 shares under a trading plan.', 'Apple (AAPL) withholds 12,000 shares for taxes on RSU vesting.', 'Apple (AAPL) wins EU approval for new chip plant', 'AAPL shares rise on iPhone demand'])
    : text(rss('', queryName(u)))) });
  const titles = (read(root, 'news.json').AAPL?.items || []).map((x) => x.title);
  assert.deepEqual(titles.sort(), ['AAPL shares rise on iPhone demand', 'Apple (AAPL) wins EU approval for new chip plant'], titles.join(' / '));
});
await test('뉴스(93차): 미국 시세 페이지·내부자 거래 자동 기사의 다른 꼴도 받을 때 뺌 — 복수형 Quotes·IBD·Reuters 시세 페이지 · 거래소 붙은 티커·"Stock: Insider"·gave away·"At $… apiece"·계획 매도·"$… in 티커 shares"·"Insider trades:" · 취재 기사·투자자 소식은 그대로', async () => {
  for (const t of ['Tesla (TSLA) Stock Price, News, Quotes, Financial Reports', 'Tesla Stock Quotes, Company News And Chart Analysis', 'Microsoft Corporation (MSFT.O) | Stock Price & Latest News'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), true, '시세 페이지: ' + t);
  for (const t of ['Don’t Know What to Do With Nvidia Stock After Jensen Huang Stepped Down as CEO? Consider These 5 Warren Buffett Quotes.', 'Tesla Stock News: Robotaxi Expansion Lifts Shares',
    'Microsoft Stock (MSFT) Forecast – Mizuho Stays Bullish on Strong Revenue Growth Prospects', 'Tesla (TSLA) Stock Price Prediction: Robotaxi progress keeps Tesla above the key moving-average cluster'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), false, '기사: ' + t);
  const real = ['Apple(AAPL.US) Director Sells US$31.77 Million in Common Stock', 'Plug Power (NASDAQ:PLUG) Stock: Insider Benjamin Haycraft Sells 13,312 Shares',
    'An Apple (AAPL) director gave away 50,000 shares the same day he sold stock.', 'At $1.10 apiece, Benjamin Haycraft sold 13,312 shares of Plug Power (PLUG) on Nov. 16.',
    'Officer Benjamin Haycraft proposes selling 13,312 Plug Power (PLUG) shares under a trading plan.', 'Plug Power Officer Benjamin Haycraft Announces Intent to Sell 13,312 Shares Under Rule 10b5-1 Plan',
    'Super Micro director Scott Angel buys $49,940 in SMCI shares', 'Plug Power CSO & GM EMEA Benjamin Haycraft sells $14,643 in stock', 'Insider trades: Microsoft, Netflix, Boeing among notable names (BA:NYSE)'];
  for (const t of real) assert.equal(src.INSIDER_RE.test(t), true, '내부자 거래: ' + t);
  for (const t of ['Nvidia director sold nearly $1B in stock weeks before the Jensen Huang scandal broke — and no trading plan was flagged', "Billionaire Bill Ackman Sold 2 Million Shares of Microsoft Stock. But Here's Why He Says He's Still Bullish",
    'Pershing Square remains bullish on Microsoft despite selling 2M shares', 'Berkshire Hathaway sold 10,000,000 shares of Apple (AAPL) in the third quarter', 'Apple (AAPL) Puts Tim Cook At The Center Of A Surprise CEO Search',
    'Elon Musk, Tom Lee, Shopify CEO Sign ‘Stand With Jensen’ Petition To Reinstate Him As Nvidia CEO', 'Tesla CEO Elon Musk sells $5B in Tesla stock', 'Billionaire investor sells $12,500 in AAPL shares after rally'])
    assert.equal(src.INSIDER_RE.test(t), false, '보통 기사: ' + t);
  // 봇 — 받을 때 뺀다
  const item = (t, i) => '<item><title>' + t + ' - Moomoo</title><link>https://news.example.com/g' + i + '</link><pubDate>' + RSS_PUB + '</pubDate><source url="https://news.example.com">Moomoo</source></item>';
  const feed = (ts) => text('<?xml version="1.0"?><rss><channel>' + ts.map(item).join('') + '</channel></rss>');
  const root = workspace();
  await pipeline(root, { news: (m, u) => (/AAPL/.test(new URL(u).searchParams.get('q'))
    ? feed(['Apple(AAPL.US) Director Sells US$31.77 Million in Common Stock', 'An Apple (AAPL) director gave away 50,000 shares the same day he sold stock.', 'Apple (AAPL) Stock Price, News, Quotes, Financial Reports',
      'Apple (AAPL) wins EU approval for new chip plant', 'AAPL shares rise on iPhone demand'])
    : text(rss('', queryName(u)))) });
  const titles = (read(root, 'news.json').AAPL?.items || []).map((x) => x.title);
  assert.deepEqual(titles.sort(), ['AAPL shares rise on iPhone demand', 'Apple (AAPL) wins EU approval for new chip plant'], titles.join(' / '));
});
await test('뉴스(113차): 미국 내부자 거래 자동 기사의 또 다른 꼴(Stock Titan·Investing.com)도 받을 때 뺌 — 직함 앞 낱말·VP·chief·counsel·proposes selling·(Nasdaq: 티커)·withheld for taxes·Form 144·Employee plan·stock awards gave·N-unit stock award · 보통 기사는 그대로', async () => {
  const real = ['Solely to cover taxes, Plug Power (PLUG) CFO proposes selling shares valued at $66,477.', 'Three stock awards gave Douglas Herrington 15,905 Amazon (AMZN) shares. He later sold 6,362 shares.',
    'Amazon (AMZN) VP Shelley Reynolds sold 2,343 shares in 10 trades under a preset plan.', 'Microsoft (MSFT) marketing chief sells shares at $531 each.', 'Apple (AAPL) legal chief sells shares at $325.75 under a preset trading plan.',
    'Apple (AAPL) counsel sells 2,399 shares under a preset trading plan.', 'After a $2.39M sale, Microsoft (Nasdaq: MSFT) officer proposes selling more shares.',
    'Of 3,000 shares acquired from a stock grant at Super Micro Computer (SMCI), 1,527 were withheld for taxes.', 'A stock award converted into 5,000 shares at Super Micro Computer (SMCI), which withheld 2,544 for taxes.',
    'The CEO’s spouse received 5,000 Super Micro Computer (SMCI) shares, with 2,698 withheld for taxes.', 'Super Micro Computer (SMCI) accounting chief had shares withheld at $27.79 for taxes, not market sales.',
    'Form 144 PLUG POWER INC For: 24 November By Investing.com', 'Employee plan buys 43 shares for TSMC (TSM) VP and 6 for his family member.',
    'A 9,000-unit stock award at Super Micro Computer (SMCI) vests in two stages, subject to continued service.',
    // 꼴마다 하나씩만 걸리는 표본(위 실제 제목은 두 꼴에 함께 걸리기도 한다)
    'Two stock awards gave Andy Jassy 10,000 Amazon (AMZN) shares.', 'A director received 4,000 Apple (AAPL) shares. She later sold 1,200 shares.'];
  for (const t of real) assert.equal(src.INSIDER_RE.test(t), true, '내부자 거래: ' + t);
  for (const t of ['Supermicro Files New Form 4 as Shares Slip Nearly 2%', 'Rep. Pete Sessions Sells Shares of Amazon.com, Inc. (NASDAQ:AMZN)', 'Can Elon Musk sell his SpaceX stock on December 8? No, his shares stay locked until June 12, 2027',
    "Binance’s Yi He says revenue can cover hack losses without selling SpaceX shares", 'Elon Musk’s 2018 stock award vests after court ruling', 'Apple (AAPL) Puts Tim Cook At The Center Of A Surprise CEO Search',
    'Nvidia (NVDA) chief Jensen Huang says Blackwell demand stays strong', 'Microsoft (Nasdaq: MSFT) unveils new Copilot features at Ignite'])
    assert.equal(src.INSIDER_RE.test(t), false, '보통 기사: ' + t);
  // 봇 — 받을 때 뺀다
  const item = (t, i) => '<item><title>' + t + ' - Stock Titan</title><link>https://news.example.com/h' + i + '</link><pubDate>' + RSS_PUB + '</pubDate><source url="https://news.example.com">Stock Titan</source></item>';
  const feed = (ts) => text('<?xml version="1.0"?><rss><channel>' + ts.map(item).join('') + '</channel></rss>');
  const root = workspace();
  await pipeline(root, { news: (m, u) => (/AAPL/.test(new URL(u).searchParams.get('q'))
    ? feed(['Apple (AAPL) counsel sells 2,399 shares under a preset trading plan.', 'Apple (AAPL) legal chief sells shares at $325.75 under a preset trading plan.', 'Apple (AAPL) wins EU approval for new chip plant', 'AAPL shares rise on iPhone demand'])
    : text(rss('', queryName(u)))) });
  const titles = (read(root, 'news.json').AAPL?.items || []).map((x) => x.title);
  assert.deepEqual(titles.sort(), ['AAPL shares rise on iPhone demand', 'Apple (AAPL) wins EU approval for new chip plant'], titles.join(' / '));
});
await test('큰 소식(93차, 봇): 이름·요약은 사건만 — AI에 주가 등락·수준을 쓰지 말라는 지시 · 그래도 남은 움직임 말은 이름 끝에서 떼고(가운데 남으면 그 소식은 버림) 요약은 비움 · 11/18·19 실제 큰 소식 12건', async () => {
  src.resetState(); src.setAiBudget(null);
  // [이름, 요약, 정리된 이름, 요약 남김] — 11/18 16:00 '…두산에너빌리티 주가가 상승 전환했다'는 그날 -5.12% 마감, 11/19 16:00 '…AI 투자 우려 속 약세'는 그때 +0.51%·+3.15%
  const real = [
    ['삼성전자·SK하이닉스, AI 투자 우려 속 약세', 'AI 투자에 대한 우려가 지속되며 삼성전자와 SK하이닉스 주가가 약세를 보였습니다', '삼성전자·SK하이닉스, AI 투자 우려', false],
    ['SK텔레콤, 앤트로픽 상장 기대감 소멸에 급락', '앤트로픽 나스닥 상장 기대감으로 올랐던 SK텔레콤 주가가 차익 실현 매물 출회로 급락했습니다', 'SK텔레콤, 앤트로픽 상장 기대감 소멸', false],
    ['한화오션, 초대형 원유운반선 2척 수주', '한화오션이 3642억원 규모의 초대형 원유운반선 2척을 추가 수주하며 올해 누적 수주액 11조원을 돌파했습니다', '한화오션, 초대형 원유운반선 2척 수주', true],
    ['HD현대일렉트릭, 수주잔고 바탕으로 40만원대 회복', 'HD현대일렉트릭이 88억 달러 규모의 수주잔고를 바탕으로 장중 40만원선을 회복했습니다', 'HD현대일렉트릭, 수주잔고', false],
    ['아마존, 앤트로픽 투자 가치 부각', '아마존이 투자한 앤트로픽의 상장 추진과 함께 해당 지분 가치가 1,500억 달러에 달할 것으로 평가받으며 주가 상승 동력으로 작용하고 있습니다', '아마존, 앤트로픽 투자 가치 부각', false],
    ['엔비디아 경영진 교체 및 불확실성', '엔비디아 이사회 의장이 젠슨 황의 복귀 가능성을 일축하며 투자자들 사이에서 경영 공백에 대한 우려와 불확실성이 커지고 있습니다', '엔비디아 경영진 교체 및 불확실성', true],
    ['슈퍼마이크로컴퓨터 신제품 출시', '슈퍼마이크로컴퓨터가 AMD 칩을 탑재한 차세대 AI 스토리지 서버와 PCIe Gen 6 서버를 공개하며 기술적 돌파구를 마련했습니다', '슈퍼마이크로컴퓨터 신제품 출시', true],
    ['마이크로소프트-인텔 인프라 협력', '마이크로소프트가 인텔과 장기적인 애저(Azure) 인프라 구축을 위한 협력을 확대하며 AI 수요 대응을 강화하고 있습니다', '마이크로소프트-인텔 인프라 협력', true],
    ['삼성전기 엔비디아 공급 계약', '삼성전기가 엔비디아와 공급 계약 및 협력 확대 소식에 주가가 급등했다', '삼성전기 엔비디아 공급 계약', false],
    ['두산에너빌리티 체코 원전 추진', '체코 원전의 정상 추진 소식에 두산에너빌리티 주가가 상승 전환했다', '두산에너빌리티 체코 원전 추진', false],
    ['LIG D&A 입찰 자격 유지', '법원의 결정으로 LIG디펜스앤에어로스페이스가 입찰 자격을 유지하게 되었다', 'LIG D&A 입찰 자격 유지', true],
    ['엔비디아 호실적 및 경영 소식', '엔비디아가 호실적을 발표한 가운데 실적과 경영진 관련 소식들이 전해졌다', '엔비디아 호실적 및 경영 소식', true]];
  for (const [t, s, et, keep] of real) assert.deepEqual(src.themeClean(t, s), { title: et, summary: keep ? s : '' }, t);
  // 요약 — '주가' 없이도: '…급등했다'·'…약세를 보였다'·'…상승 전환했다'
  for (const s of ['엔비디아와 공급 계약 소식에 급등했다', '두 종목 모두 약세를 보였다', '체코 원전 추진 소식에 상승 전환했다']) assert.equal(src.themeClean('공급 계약', s).summary, '', s);
  // 이름 끝 떼기 — 연결 말 두 개까지 · 가운데 남으면 버림 · 다른 것의 오르내림(금리 상승·환율 약세·원유 가격 급등에)은 그대로
  assert.equal(src.themeClean('반도체 수주에 힘입어 급등', '').title, '반도체 수주');
  assert.equal(src.themeClean('SK하이닉스 급등에 삼성전자도 강세', '').title, '', '떼고도 가운데 움직임 말');
  assert.equal(src.themeClean('두산에너빌리티 상승 전환 기대', '').title, '', '가운데 상승 전환');
  assert.equal(src.themeClean('SK텔레콤, 급락', '').title, 'SK텔레콤', '뗀 뒤 끝 쉼표도');
  assert.equal(src.themeClean('급락', '').title, '', '움직임 말뿐');
  assert.deepEqual(src.themeClean('금리 상승 부담', '원유 가격 급등에 정유사 수혜 기대.'), { title: '금리 상승 부담', summary: '원유 가격 급등에 정유사 수혜 기대' });
  assert.deepEqual(src.themeClean('원화 약세 수혜', '수출 기업 실적 개선 기대'), { title: '원화 약세 수혜', summary: '수출 기업 실적 개선 기대' });
  // AI 요청·받기
  const now = T('2026-11-19T16:00:00+09:00');
  const n = (title, h) => ({ title, pubMs: now - h * 3600e3, link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  const items = [{ code: '005930', name: '삼성전자', market: 'KR' }, { code: '000660', name: 'SK하이닉스', market: 'KR' }, { code: '042660', name: '한화오션', market: 'KR' }];
  const news = { '005930': { items: [n("[특징주] 삼성전자·SK하이닉스, AI 투자 우려 여전.. '약세'", 5)] }, '000660': { items: [n("[특징주] 삼성전자·SK하이닉스, AI 투자 우려 여전.. '약세'", 5)] },
    '042660': { items: [n('한화오션, VLCC 2척 추가 수주…올해 누적 11조원 돌파', 2), n('한화오션, 초대형 원유운반선 2척 수주…3642억원 규모', 3)] } };
  const heads = src.themeHeads(items, news, now);
  const reply = (o) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] });
  NET.routes = routes({ gemini: reply({ items: [{ title: '삼성전자·SK하이닉스, AI 투자 우려 속 약세', summary: 'AI 투자 우려가 지속되며 두 종목 주가가 약세를 보였습니다.', refs: [1] },
    { title: '한화오션, 초대형 원유운반선 2척 수주', summary: '한화오션이 VLCC 2척을 추가 수주하며 올해 누적 수주액 11조원을 돌파했습니다.', refs: [2, 3] }, { title: 'SK하이닉스 급등에 삼성전자도 강세', refs: [1] }] }) });
  NET.calls = []; NET.bodies = []; NET.blocked = [];
  const got = await src.aiThemes(heads, now);
  const prompt = JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text;
  assert.ok(prompt.includes('이름·요약은 사건을 써라 — 주가 등락·주가 수준(급등·급락·강세·약세·상승·하락·○만원선 회복 등)은 쓰지 말 것') && prompt.includes('주가가 움직였다는 것만 다룬 기사는 큰 소식이 아니다'), '사건만 지시');
  assert.deepEqual(JSON.parse(JSON.stringify(got.items)), [{ title: '삼성전자·SK하이닉스, AI 투자 우려', summary: '', tone: 'neg', refs: [1] },
    { title: '한화오션, 초대형 원유운반선 2척 수주', summary: '한화오션이 VLCC 2척을 추가 수주하며 올해 누적 수주액 11조원을 돌파했습니다', tone: 'pos', refs: [2, 3] }], '이름 끝 떼고 요약 비움 · 가운데 남은 소식은 버림 · 호재·악재는 AI가 안 줘서 이름·요약 낱말로(169차)');
  // 봇 — 묶을 때가 아닌 회차엔 저장된 큰 소식을 지금 규칙으로 정리(시각 그대로 · 이름이 비면 뺌) — 배포 전에 묶은 16:00 큰 소식이 다음 묶음까지 남지 않게
  const r = workspace(), t1 = T('2026-11-19T16:20:00+09:00'); // 수능일 마감(16:30) 전 — 16:30이면 기사 기간이 막 시작돼 다시 묶을 때(147차)
  writeData(r, 'themes.json', { at: t1 - 30 * MIN, model: 'm', items: [
    { title: '삼성전자·SK하이닉스, AI 투자 우려 속 약세', summary: 'AI 투자에 대한 우려가 지속되며 삼성전자와 SK하이닉스 주가가 약세를 보였습니다', codes: ['005930', '000660'], refs: [{ t: "[특징주] 삼성전자·SK하이닉스, AI 투자 우려 여전.. '약세'", link: 'https://news.example.com/a', src: '글로벌이코노믹', ms: t1 - 5 * 60 * MIN }] },
    { title: '한화오션, 초대형 원유운반선 2척 수주', summary: '한화오션이 초대형 원유운반선 2척을 추가 수주했습니다', codes: ['042660'], refs: [] },
    { title: 'SK하이닉스 급등에 삼성전자도 강세', summary: '', codes: ['000660'], refs: [] },
    { title: '애플-삼성전자 DRAM 공급 계약', summary: '애플이 삼성전자와 장기 DRAM 공급 계약을 추진', codes: ['AAPL'], refs: [{ t: 'Apple Nears a Rare Long-Term DRAM Supply Deal With Samsung Electronics', link: 'https://news.example.com/d', src: 'Barchart.com', ms: t1 - 60 * MIN }] }] });
  NET.calls = []; NET.bodies = [];
  await pipeline(r, {}, t1, { refreshAll: false, themes: true });
  assert.equal(NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && b.includes("'큰 소식'")).length, 0, '묶을 때가 아님(30분 전)');
  const th = read(r, 'themes.json');
  assert.equal(th.at, t1 - 30 * MIN, '시각 그대로');
  assert.deepEqual(th.items.map((x) => [x.title, x.summary, x.codes.join(',')]), [['삼성전자·SK하이닉스, AI 투자 우려', '', '005930,000660'], ['한화오션, 초대형 원유운반선 2척 수주', '한화오션이 초대형 원유운반선 2척을 추가 수주했습니다', '042660'],
    ['애플-삼성전자 DRAM 공급 계약', '애플이 삼성전자와 장기 DRAM 공급 계약을 추진', 'AAPL,005930']], JSON.stringify(th.items) + ' — 저장된 것도 기사 제목에 나온 내 종목(94차)');
});
await test('큰 소식(94차, 봇): 기사 제목에 나온 다른 내 종목도 관련 — 이름·별칭·미국 영문 핵심 이름·국내 종목 영어 이름(Samsung·SK hynix …, 계열사 이름이 이어지면 아님) · AI 입력 괄호·순서에도 · 봇은 미국 영문명을 넘김', async () => {
  src.resetState(); src.setAiBudget(null);
  const now = T('2026-11-20T07:00:00+09:00');
  const n = (title, h) => ({ title, pubMs: now - h * 3600e3, link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  const items = [{ code: 'AAPL', name: '애플', market: 'US', en: 'Apple Inc.' }, { code: '005930', name: '삼성전자', market: 'KR' }, { code: '006400', name: '삼성SDI', market: 'KR' },
    { code: '009150', name: '삼성전기', market: 'KR' }, { code: 'NVDA', name: '엔비디아', market: 'US', en: 'NVIDIA Corporation' }, { code: 'TSM', name: 'TSMC', market: 'US', en: 'Taiwan Semiconductor Manufacturing Company Ltd.' }];
  // 11/20 07:00 실제 — '애플-삼성전자 DRAM 공급 계약'의 영어 기사는 애플 뉴스에만 있었다
  const news = { AAPL: { items: [n('Apple Nears a Rare Long-Term DRAM Supply Deal With Samsung Electronics', 1)] },
    TSM: { items: [n('TSMC and Samsung pause some chip shipments to China due to new US export rules: report', 2)] },
    '006400': { items: [n('Samsung SDI wins battery order from GM', 3)] },
    '009150': { items: [n('Samsung Electro-Mechanics supplies glass substrates to Nvidia', 4), n('삼성전기, 엔비디아에 기판 공급 확대', 5)] } };
  const heads = src.themeHeads(items, news, now);
  assert.deepEqual(heads.map((h) => [h.t.slice(0, 16), h.codes.join(','), h.names.join('·')]), [
    ['Apple Nears a Ra', 'AAPL,005930', '애플·삼성전자'], ['TSMC and Samsung', 'TSM,005930', 'TSMC·삼성전자'], ['Samsung Electro-', '009150,NVDA', '삼성전기·엔비디아'],
    ['삼성전기, 엔비디아에 기판 공', '009150,NVDA', '삼성전기·엔비디아'], ['Samsung SDI wins', '006400', '삼성SDI']], '제목에 나온 내 종목 더함 · Samsung SDI·Electro-Mechanics는 삼성전자 아님 · 여러 종목 소식 먼저');
  // 제목에 이름이 없어도 같은 기사가 여러 종목 뉴스에 있으면 모두(78차 그대로)
  assert.deepEqual(src.themeHeads([{ code: '005930', name: '삼성전자', market: 'KR' }, { code: '000660', name: 'SK하이닉스', market: 'KR' }],
    { '005930': { items: [n('반도체 수출 규제 강화', 1)] }, '000660': { items: [n('반도체 수출 규제 강화', 1)] } }, now).map((h) => h.codes.join(',')), ['005930,000660'], '여러 종목 뉴스에 실린 기사');
  for (const [t, code, yes] of [['SK hynix and Samsung lead memory rally', '000660', true], ['Samsung Biologics expands plant', '005930', false], ["Samsung's HBM4 passes Nvidia qualification", '005930', true],
    ['Hanwha Qcells opens Georgia plant', '009830', true], ['Hanwha Ocean wins LNG carrier order', '042660', true], ['Samsung E&A wins UAE gas plant deal', '028050', true], ['Samsung E&A wins UAE gas plant deal', '005930', false]])
    assert.equal(src.themeMentions(t, { code, name: '이름', market: 'KR' }), yes, `${code}: ${t}`);
  // AI 입력 괄호에도
  const reply = (o) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] });
  NET.routes = routes({ gemini: reply({ items: [{ title: '애플-삼성전자 DRAM 공급 계약', summary: '애플이 삼성전자와 장기 DRAM 공급 계약을 추진', refs: [1] }, { title: '수출 규제', refs: [2] }] }) });
  NET.calls = []; NET.bodies = []; NET.blocked = [];
  const got = await src.aiThemes(heads, now);
  const prompt = JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text;
  assert.ok(prompt.includes('[1] (애플·삼성전자) Apple Nears a Rare Long-Term DRAM Supply Deal With Samsung Electronics [11/20 06:00]'), prompt.slice(-600));
  assert.deepEqual(src.themeOut(got.items[0], heads).codes, ['AAPL', '005930'], '관련 애플·삼성전자');
  // 봇 — 미국 종목 영문명(검색 목록)을 넘겨 다른 종목 기사 제목의 'Apple'도 애플로
  const t0 = T('2026-11-20T10:07:00+09:00');
  const r = workspace();
  writeData(r, 'stocklist.json', { v: 2, kr: [['005930', '삼성전자', 'KOSPI', 1], ['000660', 'SK하이닉스', 'KOSPI', 2]], us: [['AAPL', '애플', 'Apple Inc.', 'NASDAQ', 1]], meta: {} });
  const m = (title, h) => ({ title, pubMs: t0 - h * 3600e3, link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  writeData(r, 'news.json', { '005930': { ok: true, items: [m('Samsung wins Apple display order', 1), m('삼성전자 새 공장 착공', 2), m('삼성전자 노조 임금 협상 타결', 3)] } });
  const themeReply = { candidates: [{ content: { parts: [{ text: JSON.stringify({ items: [{ title: '삼성전자-애플 디스플레이 공급', summary: '', refs: [1] }] }) }] } }] };
  await pipeline(r, { gemini: () => json(NET.bodies.at(-1).includes("'큰 소식'") ? themeReply : geminiOk) }, t0, { refreshAll: false, themes: true });
  assert.deepEqual(read(r, 'themes.json').items.map((x) => [x.title, x.codes.join(',')]), [['삼성전자-애플 디스플레이 공급', '005930,AAPL']], JSON.stringify(read(r, 'themes.json')));
});
await test('큰 소식(78차, 봇): 내 종목들의 최근 48시간 기사(원인 아닌 기사·시세 안내 빼고 같은 제목은 하나로 — 여러 종목에 걸린 것 먼저)를 AI가 묶음 · 엉뚱한 번호·빈 이름은 버리고 4개까지 · 관련 종목은 고른 기사가 걸린 종목 · 3시간 안엔 다시 안 함 · 한도 배분 몫이 없으면 안 부름', async () => {
  src.resetState(); src.setAiBudget(null);
  const now = T('2026-11-13T10:00:00+09:00');
  const n = (title, h) => ({ title, pubMs: now - h * 3600e3, link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  const items = [{ code: '005930', name: '삼성전자', market: 'KR' }, { code: '000660', name: 'SK하이닉스', market: 'KR' }, { code: 'AMZN', name: '아마존닷컴', market: 'US' }];
  const news = {
    '005930': { items: [n('앤트로픽 IPO 기대감에 삼성전자·SK하이닉스 상승', 2), n('삼성전자 새 공장 착공', 1), n('삼성전자 주가, 11월 13일 장중 100,000원 1.00% 상승', 1), n('삼성전자, 하반기 신입 공채', 3), n('삼성전자 오래된 기사', 60)] },
    '000660': { items: [n('앤트로픽 IPO 기대감에 삼성전자·SK하이닉스 상승', 2), n('SK하이닉스 HBM4 양산', 5)] },
    AMZN: { items: [n('Anthropic IPO: What It Means For Amazon', 4)] },
  };
  const heads = src.themeHeads(items, news, now);
  assert.deepEqual(heads.map((h) => [h.t, h.codes.join(',')]), [['앤트로픽 IPO 기대감에 삼성전자·SK하이닉스 상승', '005930,000660'], ['삼성전자 새 공장 착공', '005930'], ['Anthropic IPO: What It Means For Amazon', 'AMZN'], ['SK하이닉스 HBM4 양산', '000660']],
    '같은 제목은 하나로(걸린 종목 모음) · 여러 종목에 걸린 것 먼저, 그다음 최신순 · 시세 안내·원인 아닌 기사·48시간 넘은 기사 뺌');
  // AI 요청·받기
  const reply = (o) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] });
  const ok = { items: [{ title: '앤트로픽 상장 추진', summary: '앤트로픽 IPO 기대에 메모리·클라우드 수혜 기대.', refs: [1, 3, 9] }, { title: '', refs: [2] }, { title: '근거 없음', refs: [] }] };
  NET.routes = routes({ gemini: reply(ok) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const got = await src.aiThemes(heads, now);
  const prompt = JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text;
  assert.ok(prompt.includes('[1] (삼성전자·SK하이닉스) 앤트로픽 IPO 기대감에 삼성전자·SK하이닉스 상승 [11/13 08:00]\n') && prompt.includes('[3] (아마존닷컴) Anthropic IPO: What It Means For Amazon [11/13 06:00]'), prompt);
  assert.ok(prompt.includes('기사 제목에 있는 사실만으로 써라') && prompt.includes('배경지식으로 끌어와') && prompt.includes('지금(2026년 11월)'), '기사에 있는 사실만 · 배경지식 금지');
  assert.deepEqual(JSON.parse(JSON.stringify(got.items)), [{ title: '앤트로픽 상장 추진', summary: '앤트로픽 IPO 기대에 메모리·클라우드 수혜 기대', tone: 'pos', refs: [1, 3] }], '엉뚱한 번호·빈 이름·근거 없는 것은 버림 · 끝 마침표 뗌');
  assert.deepEqual(JSON.parse(JSON.stringify(src.themeOut(got.items[0], heads))), { title: '앤트로픽 상장 추진', summary: '앤트로픽 IPO 기대에 메모리·클라우드 수혜 기대', tone: 'pos', codes: ['005930', '000660', 'AMZN'],
    refs: [{ t: '앤트로픽 IPO 기대감에 삼성전자·SK하이닉스 상승', link: heads[0].link, src: '테스트일보', ms: now - 2 * 3600e3 }, { t: 'Anthropic IPO: What It Means For Amazon', link: heads[2].link, src: '테스트일보', ms: now - 4 * 3600e3 }] }, '관련 종목은 고른 기사가 걸린 종목 · 기사는 최신순');
  NET.routes = routes({ gemini: reply({ items: [1, 2, 3, 4, 1].map((r, i) => ({ title: `소식 ${i + 1}`, refs: [r] })) }) }); NET.calls = []; NET.bodies = [];
  assert.equal((await src.aiThemes(heads, now)).items.length, 4, '4개까지');
  NET.calls = []; NET.bodies = [];
  assert.equal(await src.aiThemes(heads.slice(0, 2), now), null, '기사 3건 미만이면 안 부름');
  assert.equal(NET.calls.filter((u) => isGemini(u)).length, 0);
  // 새로 묶을 때 — 직전 것이 없거나 3시간 지났고(시계가 거꾸로 가도), 한도 배분 몫이 2번 넘게 남을 때(1번은 종목 분석에 남김)
  assert.equal(src.themeDue(null, now, 2), true);
  assert.equal(src.themeDue(null, now, 1), false, '몫 1번 — 종목 분석에 남김');
  assert.equal(src.themeDue({ at: now - 60 * MIN }, now, 10), false, '3시간 안');
  assert.equal(src.themeDue({ at: now - 180 * MIN }, now, 10), true, '3시간 지남');
  assert.equal(src.themeDue({ at: now + 60 * MIN }, now, 10), true, '시계가 거꾸로');
  assert.equal(src.themeDue({ seed: 1 }, now, Infinity), true, '형식이 다른 직전 파일 · 리셋 전 1시간(몫 무한)');
  // 아침 큰 소식(88차) — 평일 07:00~08:59 · 직전 것이 그날 06:00(미국 정규장 마감) 전 것(109차) · 1번 앞당긴 몫
  const kst = (s) => T(s + '+09:00');
  assert.deepEqual(['2026-11-13T06:59:00', '2026-11-13T07:00:00', '2026-11-13T08:59:00', '2026-11-13T09:00:00', '2026-11-14T07:30:00', '2026-11-16T07:30:00'].map((s) => src.themeMorning(kst(s))),
    [false, true, true, false, false, true], '평일 아침 7·8시만(토요일 아님 · 월요일)');
  const m = kst('2026-11-13T07:30:00');
  assert.equal(src.themeDue({ at: m - 15 * 3600e3 }, m, 0, 1), true, '아침 · 15시간 지남 · 앞당긴 몫 1번');
  assert.equal(src.themeDue({ at: m - 15 * 3600e3 }, m, 0, 0), false, '앞당긴 몫도 없음');
  // 109차 — 밤사이(01:35) 묶은 것도 미국 마감 전 것이면 다시(11/25 미국 반도체 급락이 빠진 '젠슨 황 복귀…훈풍'이 국내 급락장 내내 떠 있었다) · 06:00 뒤에 묶었으면 그대로
  assert.deepEqual(['2026-11-13T01:35:00', '2026-11-13T05:59:00', '2026-11-13T06:00:00', '2026-11-13T06:21:00', '2026-11-12T20:30:00'].map((s) => src.themeDue({ at: kst(s) }, m, 0, 1)),
    [true, true, false, false, true], '그날 06:00 전에 묶은 것만');
  assert.equal(src.themeDue(null, m, 0, 1), true, '직전 것 없음');
  assert.equal(src.themeDue({ at: m + 60 * MIN }, m, 0, 1), true, '시계가 거꾸로');
  assert.equal(src.themeDue({ at: kst('2026-11-13T10:00:00') - 15 * 3600e3 }, kst('2026-11-13T10:00:00'), 0, 1), false, '아침이 아님');
  assert.equal(src.THEME_EARLY_AHEAD, src.EXT_AHEAD + 2, '애프터 진단 몫(2번)과 따로 — 07시에 1번(116차)·08:30~개장 전에 1번(147차)');
  // 봇 — 뉴스 갱신이 아닌 회차(7분)라 넣어 둔 뉴스로, 3시간마다
  const themeCalls = () => NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && b.includes("'큰 소식'")).length;
  const route = () => json(NET.bodies.at(-1).includes("'큰 소식'") ? { candidates: [{ content: { parts: [{ text: JSON.stringify(ok) }] } }] } : geminiOk);
  const seedNews = (root) => writeData(root, 'news.json', { '005930': { ok: true, items: news['005930'].items }, '000660': { ok: true, items: news['000660'].items }, AAPL: { ok: true, items: [n('Apple AAPL supplier deal expands', 1)] } });
  const t0 = T('2026-11-13T10:07:00+09:00');
  const r = workspace();
  seedNews(r);
  await pipeline(r, { gemini: route }, t0, { refreshAll: false, themes: true });
  assert.equal(themeCalls(), 1, '처음 — 묶음');
  const th = read(r, 'themes.json');
  assert.deepEqual([th.at, th.items.length, th.items[0].title, th.items[0].codes.join(',')], [t0, 1, '앤트로픽 상장 추진', '005930,000660,AAPL'], JSON.stringify(th));
  assert.ok(Array.isArray(th.firsts), 'AI에게 넘긴 공시·단독 목록도(153차 — 화면 새 공시·단독 띠)');
  assert.match(read(r, 'manifest.json').files['themes.json'] || '', /^[0-9a-f]{10}$/, '파일 지문에 포함');
  await pipeline(r, { gemini: route }, t0 + 60 * MIN, { refreshAll: false, themes: true });
  assert.equal(themeCalls(), 0, '3시간 안 — 다시 안 함');
  await pipeline(r, { gemini: route }, t0 + 180 * MIN, { refreshAll: false, themes: true });
  assert.equal(themeCalls(), 1, '3시간 뒤 — 다시');
  // 한도 배분 몫이 없으면 안 부름
  const r2 = workspace();
  seedNews(r2);
  const b = bud.startBudget(null, t0), cap = Math.floor(bud.capacity(b, ['model-primary', 'model-fallback']) * b.fraction);
  writeData(r2, 'status.json', { ai: { state: 'ok', model: 'model-primary', used: cap, cap: 40 }, budget: { day: b.day, used: { 'model-primary': Math.ceil(cap / 2), 'model-fallback': Math.floor(cap / 2) }, out: {} } });
  await pipeline(r2, { gemini: route }, t0, { refreshAll: false, themes: true });
  assert.equal(themeCalls(), 0, '몫 없음 — 안 부름');
  assert.equal(fs.existsSync(path.join(r2, 'docs', 'data', 'themes.json')), false);
  // 꺼 두면(themes: false — 자체 테스트 기본) 기사가 있어도 안 부름
  const r3 = workspace();
  seedNews(r3);
  await pipeline(r3, { gemini: route }, t0, { refreshAll: false });
  assert.equal(themeCalls(), 0, '꺼 두면 안 부름');
  assert.equal(fs.existsSync(path.join(r3, 'docs', 'data', 'themes.json')), false);
  // 아침 큰 소식(88차) — 평일 07:05, 몫이 없어도 1번 앞당겨(마지막 큰 소식 15시간 전)
  const tm = T('2026-11-13T07:05:00+09:00');
  const nm = (title, h) => ({ title, pubMs: tm - h * 3600e3, link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  const seedMorning = (root, used) => {
    writeData(root, 'news.json', { '005930': { ok: true, items: [nm('앤트로픽 IPO 기대감에 삼성전자·SK하이닉스 상승', 2), nm('삼성전자 새 공장 착공', 1)] }, '000660': { ok: true, items: [nm('앤트로픽 IPO 기대감에 삼성전자·SK하이닉스 상승', 2)] },
      AAPL: { ok: true, items: [nm('Apple AAPL supplier deal expands', 1)] } });
    writeData(root, 'themes.json', { at: tm - 15 * 3600e3, model: 'model-primary', items: [{ title: '어제 소식', summary: '', codes: ['005930'], refs: [] }] });
    const bm = bud.startBudget(null, tm), capM = Math.floor(bud.capacity(bm, ['model-primary', 'model-fallback']) * bm.fraction) + used;
    writeData(root, 'status.json', { ai: { state: 'wait', model: 'model-primary', used: capM, cap: 40 }, budget: { day: bm.day, used: { 'model-primary': Math.ceil(capM / 2), 'model-fallback': Math.floor(capM / 2) }, out: {} } });
  };
  const r5 = workspace();
  seedMorning(r5, 0);
  await pipeline(r5, { gemini: route }, tm, { refreshAll: false, themes: true });
  assert.equal(themeCalls(), 1, '아침 — 몫이 없어도 1번 앞당겨 묶음');
  assert.equal(read(r5, 'themes.json').at, tm);
  // 116차 — 애프터마켓 진단이 먼저 2번 앞당겨 썼어도(11/26 아침 06:35·07:45) 1번 더 · 이미 4번 앞당겼으면 안 부름(147차 — 4번까지)
  const r6 = workspace();
  seedMorning(r6, 2);
  await pipeline(r6, { gemini: route }, tm, { refreshAll: false, themes: true });
  assert.equal(themeCalls(), 1, '애프터 진단이 2번 앞당겼어도 1번 더 묶음');
  assert.equal(read(r6, 'themes.json').at, tm);
  const r7 = workspace();
  seedMorning(r7, 4);
  await pipeline(r7, { gemini: route }, tm, { refreshAll: false, themes: true });
  assert.equal(themeCalls(), 0, '이미 4번 앞당겼으면 안 부름');
});
await test('큰 소식(87차): 지시문 — 같은 사건이면 다른 내 종목 기사도 모두 refs에(관련 종목은 고른 기사로 정해짐)·여러 종목 소식부터 · 저장은 관련 종목이 많은 소식부터(같으면 AI 순서)', async () => {
  src.resetState(); src.setAiBudget(null);
  const now = T('2026-11-13T10:00:00+09:00');
  const n = (title, h) => ({ title, pubMs: now - h * 3600e3, link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  const heads = src.themeHeads([{ code: '005930', name: '삼성전자', market: 'KR' }, { code: '000660', name: 'SK하이닉스', market: 'KR' }],
    { '005930': { items: [n('삼성전자 새 공장 착공', 1), n('엔비디아 호실적에 삼성전자 상승', 2)] }, '000660': { items: [n('SK하이닉스, 엔비디아 호실적에 급등', 2)] } }, now);
  NET.routes = routes({ gemini: () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ items: [] }) }] } }] }) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.aiThemes(heads, now);
  const prompt = JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text;
  assert.ok(prompt.includes('다른 내 종목에 걸린 기사도 같은 사건이면 모두 refs에 넣을 것') && prompt.includes('관련 종목은 고른 기사가 걸린 종목으로 정해진다'), '같은 사건의 다른 종목 기사도: ' + prompt);
  assert.ok(prompt.includes('여러 내 종목에 걸친 소식부터'), '여러 종목 소식부터');
  // 봇 — 관련 종목이 많은 소식부터 저장(같으면 AI 순서)
  const t0 = T('2026-11-13T10:07:00+09:00');
  const nn = (title, h) => ({ title, pubMs: t0 - h * 3600e3, link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  const r = workspace();
  writeData(r, 'news.json', { '005930': { ok: true, items: [nn('앤트로픽 IPO 기대감에 삼성전자·SK하이닉스 상승', 2), nn('삼성전자 새 공장 착공', 1)] },
    '000660': { ok: true, items: [nn('앤트로픽 IPO 기대감에 삼성전자·SK하이닉스 상승', 2), nn('SK하이닉스 HBM4 양산', 5)] }, AAPL: { ok: true, items: [nn('Apple AAPL supplier deal expands', 1)] } });
  const three = { items: [{ title: '한 종목 소식', summary: '공장', refs: [2] }, { title: '여러 종목 소식', summary: '앤트로픽', refs: [1, 3] }, { title: '또 한 종목 소식', summary: 'HBM', refs: [4] }] };
  const route = () => json(NET.bodies.at(-1).includes("'큰 소식'") ? { candidates: [{ content: { parts: [{ text: JSON.stringify(three) }] } }] } : geminiOk);
  await pipeline(r, { gemini: route }, t0, { refreshAll: false, themes: true });
  assert.deepEqual(read(r, 'themes.json').items.map((x) => `${x.title}:${x.codes.length}`), ['여러 종목 소식:3', '한 종목 소식:1', '또 한 종목 소식:1'], '관련 종목이 많은 소식부터 · 같으면 AI 순서');
});
await test('큰 소식(78차, 화면): 소식 이름·한 줄 요약·관련 종목(누르면 그 카드로)·기사 링크(출처·시각) · 36시간 넘었거나 비었으면 안 보임 · "왜 움직였나" 아래', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const links = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const block = appJs.slice(appJs.indexOf('const THEME_STALE_MS'), appJs.indexOf('function renderBoard('));
  const clock = appJs.slice(appJs.indexOf('function marketClock('), appJs.indexOf('\n', appJs.indexOf('const krHours = ')) + 1); // 기사 기간(147차)
  const ctx = { state: { data: { quotes: [{ code: '005930', name: '삼성전자' }, { code: 'AMZN', name: '아마존닷컴' }] } }, location: { href: 'https://example.com/' }, URL };
  const g0 = vm.runInNewContext(`${top}\n${links}\n${clock}\n${block}; ({ themesHtml })`, ctx);
  const now = T('2026-12-04T11:00:00+09:00'), g = { themesHtml: (th) => g0.themesHtml(th, now) }; // 147차 — 지난 장 마감(12/3 15:30) 뒤 기사만 보여서 시각을 정함
  const th = { at: now - 3600e3, items: [{ title: '앤트로픽 상장 추진', summary: '앤트로픽 IPO 기대에 메모리·클라우드 수혜 기대', codes: ['005930', 'AMZN'], refs: [{ t: 'Anthropic IPO: What It Means For Amazon', link: 'https://news.example.com/a', src: 'Benzinga', ms: now - 7200e3 }] }] };
  const html = g.themesHtml(th);
  assert.ok(html.includes('>앤트로픽 상장 추진<') && html.includes('>앤트로픽 IPO 기대에 메모리·클라우드 수혜 기대<'), html);
  assert.ok(html.includes('data-code="005930">삼성전자<') && html.includes('data-code="AMZN">아마존닷컴<'), '관련 종목 — 누르면 그 카드로');
  assert.ok(html.includes('href="https://news.example.com/a"') && html.includes('target="_blank"') && html.includes('Benzinga'), '기사 링크·출처');
  assert.equal(g.themesHtml({ ...th, at: now - 37 * 3600e3 }), '', '36시간 넘으면 안 보임');
  assert.equal(g.themesHtml({ at: now, items: [] }), '', '비었으면 안 보임');
  assert.equal(g.themesHtml(null), '');
  assert.ok(appJs.includes('</div>${themesHtml(state.themes)}`;'), '"왜 움직였나" 아래');
});
await test('큰 소식(147차, 12/4 사용자 요청 — 단타라 08~10시 큰 소식이 중요한데 이미 반영된 지난 얘기가 보였다): 기사는 지난 국내 장 마감 뒤 것만(봇·화면 같음 · 휴장일 건너뜀) · 정규장 밖에 나온 지난 장 되짚기는 뺌(시간외·프리마켓·다른 회사 움직임은 그대로) · 약한 글은 뒤로 · 아침 7~10시엔 새 기사가 있으면 40분마다(남는 몫 3번) · 08:30~개장 전엔 08:00 전 것이면 앞당겨 한 번 · 리셋 전 1시간에도 · 마감 뒤 첫 묶음 · AI에 기간·시각 · 화면은 기간 앞 기사를 숨기고 머리글에 기간', async () => {
  src.resetState(); src.setAiBudget(null);
  const kst = (s) => T(s + '+09:00'), hm = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
  // ① 기간 시작 — 지금 이전의 마지막 국내 정규장 마감(수능일 16:30 · 주말 건너뜀 · 봇이 확인한 휴장일 건너뜀) · 화면과 같음
  for (const [at, want] of [['2026-12-04T07:00', '2026-12-03 15:30'], ['2026-12-04T15:29', '2026-12-03 15:30'], ['2026-12-04T15:30', '2026-12-04 15:30'], ['2026-12-04T23:00', '2026-12-04 15:30'],
    ['2026-12-05T10:00', '2026-12-04 15:30'], ['2026-12-07T07:00', '2026-12-04 15:30'], ['2026-11-19T16:00', '2026-11-18 15:30'], ['2026-11-19T16:30', '2026-11-19 16:30'], ['2026-11-20T07:00', '2026-11-19 16:30']])
    assert.equal(hm(src.themeSince(kst(at + ':00'))), want, at);
  assert.equal(hm(src.themeSince(kst('2026-12-28T07:00:00'), '2026-12-25')), '2026-12-24 15:30', '휴장(12/25 금)이면 그 앞 평일 마감부터');
  assert.equal(hm(src.themeSince(kst('2026-12-28T07:00:00'), '2026-12-24')), '2026-12-25 15:30', '다른 날 휴장 기록이면 그대로');
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const links = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const clock = appJs.slice(appJs.indexOf('function marketClock('), appJs.indexOf('\n', appJs.indexOf('const krHours = ')) + 1);
  const block = appJs.slice(appJs.indexOf('const THEME_STALE_MS'), appJs.indexOf('function renderBoard('));
  const ctx = { state: { data: { quotes: [{ code: '005930', name: '삼성전자' }, { code: '000660', name: 'SK하이닉스' }], closed: {} } }, location: { href: 'https://example.com/' }, URL };
  const g = vm.runInNewContext(`${top}\n${links}\n${clock}\n${block}; ({ themesHtml, themeSince })`, ctx);
  for (let t = kst('2026-11-16T00:00:00'), end = kst('2026-12-01T00:00:00'); t < end; t += 37 * MIN) assert.equal(g.themeSince(t), src.themeSince(t), '화면과 봇: ' + hm(t));
  for (const c of ['2026-12-25', '2026-12-24', '']) assert.equal(g.themeSince(kst('2026-12-28T07:00:00'), c), src.themeSince(kst('2026-12-28T07:00:00'), c), '휴장 기록 ' + c);
  // ② 정규장 밖에 나온 지난 장 되짚기(12/3~12/4 실제 제목) — 이름 바로 뒤 10자나 그 이름의 구절에 그 장의 시세 말 · [특징주]·[마감분석]
  const K = (code, name) => ({ code, name, market: 'KR' });
  const HE = K('267260', 'HD현대일렉트릭'), HS = K('298040', '효성중공업'), SS = K('005930', '삼성전자'), HY = K('000660', 'SK하이닉스'), SM = K('009150', '삼성전기');
  for (const [t, ks] of [['美 에너지 인허가 완화법 의회 통과…HD현대일렉트릭 20%·효성중공업 13% 급등', [HE, HS]], ['HD현대일렉트릭·효성중공업 주가 급등…공매도까지 몰렸다', [HE, HS]],
    ['삼성SDI 47만8,500원으로 마감…장 초반 고점 뒤 상승분 일부 반납', [K('006400', '삼성SDI')]], ['HD현대일렉트릭 59만2000원 마감…6거래일 연속 상승', [HE]], ['한화솔루션 5거래일간 28.47% 상승', [K('009830', '한화솔루션')]],
    ['[특징주] 한화에어로스페이스, 방산 강세에 4%대 상승…두산에너빌리티도 전력 인프라 기대에 강세', [K('012450', '한화에어로스페이스')]], ["삼전닉스, 2~3%대 상승…'20만전자·130만닉스' 회복", [SS, HY]],
    ['삼성전기, 주가 껑충…장중 109만원대까지 상승', [SM]], ['[마감분석] 레인보우로보틱스 5.11% 상승, 59만 6,000원에 거래 마쳐', [K('277810', '레인보우로보틱스')]],
    ['외국인 매수에 시장 전망 밝아져…삼성전자 5% 급등 마감', [SS]], // '시장 전망'의 '장 전'은 장 전 거래가 아님 — '상장 전'·'성장 전망'도
    ['SK텔레콤 주가 장중 7%대 내려, 앤트로픽 상장 전 차익실현 매물 출회', [K('017670', 'SK텔레콤')]], ['두산에너빌리티 주가 3%대 상승…교보증권, 2027년 원전·가스터빈 이익 성장 전망', [K('034020', '두산에너빌리티')]],
    ['[마감분석] 안랩, 특별한 공시 없이 7%대 하락하며 17만 원선 턱걸이', [K('053800', '안랩')]], ['외국인 매수에 시장 전망 밝아져…삼성전자 5% 급등 마감', [K('005935', '삼성전자우')]]]) // 이름 뒤 시세 말 없는 [마감분석] · 우선주는 본주 이름으로
    assert.equal(src.themeRecap(t, ks), true, '되짚기: ' + t);
  for (const [t, ks] of [["SK하이닉스 ADR·마이크론 7% 급등…한미반도체부터 HPSP까지 K반도체 '잭팟' 터지나", [HY]], ['엔비디아 4% 하락에도…SK하이닉스 프리마켓서 2% 상승 [줍줍리포트]', [HY]],
    ['LS ELECTRIC 주가, 12월 1일 애프터마켓 140,900원 7.07% 상승', [K('010120', 'LS ELECTRIC')]], ['인텔 주가 20% 폭락…삼성전자·SK하이닉스까지 불똥 튀나', [SS, HY]],
    ['SK하이닉스·삼성전자, 마이크론 7% 급등에 동반 기대', [HY, SS]], ['[속보] 삼성전자·SK하이닉스 장전 NXT서 급등…삼성전기·SK스퀘어도 두 자릿수 상승률', [SS, HY, SM]],
    ["[이슈&논란] 금성TV 60년의 마침표? LG전자, TV 사업 중국에 넘긴다…소니 따라가는 LG, 로봇·전장으로 '피벗'", [K('066575', 'LG전자우')]],
    ['김주선 SK하이닉스 사장, 스톡옵션 행사…4.8억원 규모 주식 취득', [HY]], ['美 에너지 인허가 완화법 의회 통과…HD현대일렉트릭 20%·효성중공업 13% 급등', []]])
    assert.equal(src.themeRecap(t, ks), false, '되짚기 아님: ' + t);
  // ③ 입력 기사 — 12/4 07:00: 기간(12/3 15:30) 앞 기사·정규장 밖 되짚기 뺌 · 약한 글은 같은 무게에서 뒤로 · 장중 기사는 그대로(AI가 시세 기사를 가림)
  const now = kst('2026-12-04T07:00:00'), since = src.themeSince(now);
  const n = (title, at) => ({ title, pubMs: kst(at), link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  const items = [HE, HS, SS, { code: 'TSLA', name: '테슬라', market: 'US', en: 'Tesla, Inc.' }];
  const news = {
    '267260': { items: [n("AI 데이터센터 전력난에 ESS주 매수 폭발…HD현대일렉트릭·LS ELECTRIC '불기둥'", '2026-12-03T13:19:00'), n('HD현대일렉트릭 59만2000원 마감…6거래일 연속 상승', '2026-12-04T00:36:00'),
      n('美 에너지 인허가 완화법 의회 통과…HD현대일렉트릭 20%·효성중공업 13% 급등', '2026-12-03T17:40:00')] },
    '298040': { items: [n('美 에너지 인허가 완화법 의회 통과…HD현대일렉트릭 20%·효성중공업 13% 급등', '2026-12-03T17:40:00'), n('효성중공업, 美 765kV 변압기 2천억 수주', '2026-12-03T18:10:00')] },
    '005930': { items: [n('삼성전자, 4조원 규모 HBM 공급 계약 체결', '2026-12-04T06:40:00'), n("20만원선 회복한 삼성전자…'60만전자' 다시 꿈꿔도 될까", '2026-12-04T06:00:00')] },
    TSLA: { items: [n('Tesla, SpaceX deal may come before Christmas - CNBC (update)', '2026-12-04T06:31:00'), n('Prediction: Tesla Stock Will Be Worth This Much by 2028', '2026-12-04T06:50:00'),
      n('테슬라, 스페이스X 합병 기대에 5% 급등', '2026-12-04T06:10:00')] }, // 미국 종목의 움직임은 국내 장 되짚기가 아님(밤사이 새 소식)
  };
  const heads = src.themeHeads(items, news, now, since);
  assert.deepEqual(heads.map((h) => h.t), ['삼성전자, 4조원 규모 HBM 공급 계약 체결', 'Tesla, SpaceX deal may come before Christmas - CNBC (update)', '테슬라, 스페이스X 합병 기대에 5% 급등', '효성중공업, 美 765kV 변압기 2천억 수주',
    'Prediction: Tesla Stock Will Be Worth This Much by 2028', "20만원선 회복한 삼성전자…'60만전자' 다시 꿈꿔도 될까"], '기간 앞·정규장 밖 되짚기 뺌 · 약한 글은 뒤로: ' + heads.map((h) => h.t).join(' / '));
  assert.ok(src.themeHeads(items, news, now).some((h) => h.t.includes('불기둥')), '기간을 안 주면 예전처럼 48시간');
  assert.equal(src.themeHeads([SS], { '005930': { items: Array.from({ length: 95 }, (_, i) => n(`삼성전자 소식 ${i}`, '2026-12-04T06:00:00')) } }, now, since).length, 90, '90건까지(147차 — 예전 70)');
  const jang = { '267260': { items: [n('[특징주] HD현대일렉트릭, 美 데이터센터 변압기 수주에 9% 급등', '2026-12-04T10:05:00')] } };
  assert.equal(src.themeHeads([HE], jang, kst('2026-12-04T11:00:00'), src.themeSince(kst('2026-12-04T11:00:00'))).length, 1, '장중 기사는 그대로');
  assert.equal(src.themeHeads([{ code: 'INTC', name: '인텔', market: 'US' }], { INTC: { items: [n('인텔 주가 20% 폭락…삼성전자·SK하이닉스까지 불똥 튀나', '2026-12-04T06:20:00')] } }, now, since).length, 1, '미국 종목의 밤사이 움직임은 되짚기 아님');
  assert.equal(src.themeHeads([{ code: 'TSM', name: 'TSMC', market: 'US' }], { TSM: { items: [n('TSMC Stocks Slide 2.62% as China Curbs and Nvidia Scrutiny Rattle Chips', '2026-12-03T20:21:00')] } }, now, since).length, 1,
    '미국 종목 이름 바로 뒤 시세 말도 국내 장 되짚기 아님(12/3 20:21 실제 제목)');
  const sat = { '267260': { items: [n('美 에너지 인허가 완화법 의회 통과…HD현대일렉트릭 20%·효성중공업 13% 급등', '2026-12-05T10:00:00')] } };
  assert.equal(src.themeHeads([HE, HS], sat, kst('2026-12-07T07:00:00'), src.themeSince(kst('2026-12-07T07:00:00'))).length, 0, '토요일 낮도 정규장 밖');
  const after = { '267260': { items: [n('[특징주] HD현대일렉트릭, 美 데이터센터 변압기 수주에 9% 급등', '2026-12-04T15:50:00'), n('HD현대일렉트릭, 사우디 변압기 3천억 수주', '2026-12-04T16:05:00'),
    n('HD현대일렉트릭, 사우디 수주 소식에 시간외 5% 급등', '2026-12-04T16:20:00')] } };
  assert.deepEqual(src.themeHeads([HE], after, kst('2026-12-04T16:30:00'), src.themeSince(kst('2026-12-04T16:30:00'))).map((h) => h.t),
    ['HD현대일렉트릭, 사우디 수주 소식에 시간외 5% 급등', 'HD현대일렉트릭, 사우디 변압기 3천억 수주'], '마감 뒤 되짚기([특징주] 15:50)는 뺌 · 시간외 움직임은 그대로');
  // ④ 다시 묶을 때
  const am = (s) => kst('2026-12-04T' + s + ':00'), s16 = src.themeSince(am('16:00')), s7 = src.themeSince(am('07:40'));
  assert.equal(src.themeDue({ at: am('09:40') }, am('16:00'), 2, 0, 0, s16), true, '16:00 — 09:40에 묶은 것은 오늘 15:30 마감 앞(마감 뒤 첫 묶음)');
  assert.equal(src.themeDue({ at: am('09:40') }, am('16:00'), 1, 0, 0, s16), false, '몫 1번이면 아님');
  assert.equal(src.themeDue({ at: am('15:40') }, am('16:00'), 2, 0, 0, s16), false, '마감 뒤에 묶은 것');
  assert.equal(src.themeDue({ at: am('07:00') }, am('07:40'), 3, 3, 1, s7), true, '07:40 — 40분 지남 · 새 기사 · 남는 몫 3번');
  assert.equal(src.themeDue({ at: am('07:00') }, am('07:40'), 2, 2, 1, s7), false, '몫 2번 — 장 초반 종목 분석에 남김');
  assert.equal(src.themeDue({ at: am('07:00') }, am('07:40'), 3, 3, 0, s7), false, '새 기사 없음');
  assert.equal(src.themeDue({ at: am('07:01') }, am('07:40'), 3, 3, 1, s7), false, '40분 안');
  assert.equal(src.themeDue({ at: am('09:15') }, am('09:55'), 3, 3, 1, s7), true, '장중 10시 전 — 종목 분석이 쓰고 남은 몫');
  assert.equal(src.themeDue({ at: am('09:20') }, am('10:00'), 3, 3, 1, s7), false, '10시 — 아침 새 소식 시간이 아님');
  assert.equal(src.themeDue({ at: kst('2026-12-05T07:00:00') }, kst('2026-12-05T07:40:00'), 3, 3, 1, s7), false, '토요일 아님');
  assert.equal(src.themeDue({ at: kst('2026-12-05T07:00:00') }, kst('2026-12-05T08:40:00'), 0, 1, 1, s7), false, '토요일 08:40도 앞당기지 않음');
  assert.equal(src.themeDue({ at: am('07:00') }, am('08:30'), 0, 1, 1, s7), true, '08:30~개장 전 — 07:00 것 · 몫이 없어도 앞당겨');
  assert.equal(src.themeDue({ at: am('07:00') }, am('08:29'), 0, 1, 1, s7), false, '08:29');
  assert.equal(src.themeDue({ at: am('07:00') }, am('09:00'), 0, 1, 1, s7), false, '개장 뒤');
  assert.equal(src.themeDue({ at: am('08:01') }, am('08:45'), 0, 1, 1, s7), false, '08:00 뒤에 묶은 것');
  assert.equal(src.themeDue({ at: am('07:00') }, am('08:30'), 0, 0, 1, s7), false, '앞당긴 몫도 없음');
  assert.equal(src.themeDue({ at: am('07:00') }, am('08:30'), 0, 1, 0, s7), false, '새 기사 없음');
  assert.equal(src.themeDue({ at: kst('2026-11-19T07:00:00') }, kst('2026-11-19T09:30:00'), 0, 1, 1, src.themeSince(kst('2026-11-19T09:30:00'))), true, '수능일(10시 개장) 09:30도 개장 전');
  assert.deepEqual(['2026-12-04T06:59', '2026-12-04T07:00', '2026-12-04T09:59', '2026-12-04T10:00', '2026-11-19T10:59', '2026-11-19T11:00', '2026-12-05T08:00'].map((s) => src.themeAm(kst(s + ':00'))),
    [false, true, true, false, true, false, false], '아침 새 소식 시간 — 평일 07:00 ~ 개장 1시간 뒤');
  assert.equal(src.themeDue({ at: am('16:00') }, am('16:40'), Infinity, 0, 1, s16), true, '16:40 — 리셋 전 1시간 · 40분 지남 · 새 기사');
  assert.equal(src.themeDue({ at: am('16:10') }, am('16:40'), Infinity, 0, 1, s16), false, '40분 안');
  assert.equal(src.themeFresh(heads, { at: am('06:35') }), 1, '새 기사 — 06:40 계약만(06:50 Prediction은 약한 글)');
  assert.equal(src.themeFresh(heads, null), 0);
  // ⑤ AI 입력 — 기간과 기사 시각
  const reply = (o) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] });
  NET.routes = routes({ gemini: reply({ items: [{ title: '삼성전자 HBM 공급 계약', summary: '', refs: [1] }] }) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.aiThemes(heads, now, 0, since);
  const prompt = JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text;
  assert.ok(prompt.includes('모두 지난 국내 장 마감(12/3 15:30) 뒤에 나온 기사다') && prompt.includes('지난 국내 장에서 이미 주가가 움직인 일을 되짚는 글은 빼라'), prompt.slice(0, 700));
  assert.ok(prompt.includes('[1] (삼성전자) 삼성전자, 4조원 규모 HBM 공급 계약 체결 [12/4 06:40]') && prompt.includes('같은 무게면 새로 나온 것부터'), '기사 시각: ' + prompt.slice(-700));
  NET.calls = []; NET.bodies = [];
  await src.aiThemes(heads, now);
  assert.ok(!JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text.includes('지난 국내 장 마감('), '기간을 안 주면 그 말 없음');
  // ⑥ 봇 — 07:41: 07:00에 묶은 것 뒤로 새 기사(07:20)가 있어도 아침 7시대엔 다시 묶지 않음(194차 — 밤사이엔 풀리는 몫이 없어 국내 개장 몫을 남김) →
  //    08:36 개장 전 묶음(앞당긴 몫)에 그 기사까지(기간도 적음 · 08:30~08:34는 뉴스를 새로 받는 차례라 시드한 기사가 바뀐다) · 직전 것이 08:00 뒤(08:05)면 새 기사가 있어도 안 묶음
  const themeCalls = () => NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && b.includes("'큰 소식'")).length;
  const route = () => json(NET.bodies.at(-1).includes("'큰 소식'") ? { candidates: [{ content: { parts: [{ text: JSON.stringify({ items: [{ title: '삼성전자 HBM 공급 계약', summary: '', refs: [1] }] }) }] } }] } : geminiOk);
  const seed = (root, prevAt) => {
    writeData(root, 'news.json', { '005930': { ok: true, items: [...news['005930'].items, n('삼성전자, 美 텍사스 공장 2나노 양산 시작', '2026-12-04T07:20:00'), n('삼성전자, 어제 장중 HBM 신제품 공개', '2026-12-03T11:00:00')] },
      '000660': { ok: true, items: [n('김주선 SK하이닉스 사장, 스톡옵션 행사…4.8억원 규모 주식 취득', '2026-12-03T17:26:00'), n("삼전닉스, 2~3%대 상승…'20만전자·130만닉스' 회복", '2026-12-03T16:22:00')] } });
    writeData(root, 'themes.json', { at: prevAt, model: 'm', items: [{ title: '어제 소식', summary: '', codes: ['005930'], refs: [{ t: '어제 기사', link: 'https://news.example.com/y', src: 'x', ms: kst('2026-12-03T13:19:00') }] }] });
  };
  const r = workspace();
  seed(r, am('07:00'));
  NET.calls = []; NET.bodies = [];
  await pipeline(r, { gemini: route }, am('07:41'), { refreshAll: false, themes: true });
  assert.equal(themeCalls(), 0, '07:41 — 새 기사가 있어도 아침 몫이 없음(194차)');
  seed(r, am('07:00'));
  await pipeline(r, { gemini: route }, am('08:36'), { refreshAll: false, themes: true });
  assert.equal(themeCalls(), 1, '08:36 — 개장 전 묶음(앞당긴 몫)');
  const th = read(r, 'themes.json');
  assert.deepEqual([th.at, th.since, th.items[0].title], [am('08:36'), kst('2026-12-03T15:30:00'), '삼성전자 HBM 공급 계약'], JSON.stringify(th));
  const inPrompt = NET.bodies.find((b, i) => isGemini(NET.calls[i]) && b.includes("'큰 소식'"));
  assert.ok(inPrompt.includes('김주선 SK하이닉스 사장') && !inPrompt.includes('삼전닉스, 2~3%대 상승') && !inPrompt.includes('어제 장중 HBM 신제품'), '마감 뒤 되짚기·기간 앞 기사는 AI 입력에서도 뺌');
  assert.ok(inPrompt.includes('모두 지난 국내 장 마감(12/3 15:30) 뒤에 나온 기사다'), 'AI에 기간');
  const r2 = workspace();
  seed(r2, am('08:05'));
  const nw2 = read(r2, 'news.json');
  nw2['005930'].items.push(n('삼성전자, 美 텍사스 공장 추가 투자 검토', '2026-12-04T08:20:00'));
  writeData(r2, 'news.json', nw2);
  NET.calls = []; NET.bodies = [];
  await pipeline(r2, { gemini: route }, am('08:50'), { refreshAll: false, themes: true });
  assert.equal(themeCalls(), 0, '08:00 뒤(08:05)에 묶었으면 새 기사(08:20)가 있어도 개장 전 묶음 안 함');
  // 봇이 확인한 국내 휴장일(quotes.json closed.KR)은 건너뜀 — 12/3이 휴장이면 12/2 마감부터
  const r3 = workspace();
  seed(r3, am('07:00'));
  writeData(r3, 'quotes.json', { quotes: [], closed: { KR: '2026-12-03' } });
  await pipeline(r3, { gemini: route }, am('08:36'), { refreshAll: false, themes: true });
  assert.equal(read(r3, 'themes.json').since, kst('2026-12-02T15:30:00'), '휴장 다음 날');
  // 기간이 시작되기 전에 묶은 것 — 15:50엔(아침도 리셋 전 1시간도 아님 · 뉴스를 새로 받지 않는 회차) 14:00에 묶은 것이라도 오늘 15:30 마감 뒤 기사로 다시
  const r4 = workspace();
  writeData(r4, 'news.json', { '005930': { ok: true, items: [n('삼성전자, 장 마감 뒤 자사주 10조 소각 공시', '2026-12-04T15:35:00'), n('삼성전자, 美 공장 증설 확정', '2026-12-04T15:38:00')] },
    '000660': { ok: true, items: [n('SK하이닉스, 장 마감 뒤 실적 예비 발표', '2026-12-04T15:40:00')] } });
  writeData(r4, 'themes.json', { at: am('14:00'), model: 'm', items: [] });
  NET.calls = []; NET.bodies = [];
  await pipeline(r4, { gemini: route }, am('15:50'), { refreshAll: false, themes: true });
  assert.equal(themeCalls(), 1, '15:50 — 장 마감 뒤 첫 묶음');
  assert.equal(read(r4, 'themes.json').since, am('15:30'));
  // ⑦ 화면 — 기간 앞 기사는 숨기고 남는 기사가 없는 소식은 뺌 · 머리글에 기간(오늘·어제·요일)
  const ref = (t, at) => ({ t, link: 'https://news.example.com/' + encodeURIComponent(t), src: '테스트일보', ms: kst(at) });
  const sh = { at: am('07:41'), items: [{ title: '삼성전자 HBM 공급 계약', summary: '', codes: ['005930'], refs: [ref('삼성전자, 4조원 규모 HBM 공급 계약 체결', '2026-12-04T06:40:00'), ref('삼성전자 장중 기사', '2026-12-03T14:00:00'),
    { t: '시각 모르는 기사', link: 'https://news.example.com/n', src: '테스트일보' }] },
    { title: '어제 장중 소식', summary: '', codes: ['000660'], refs: [ref('어제 장중 기사', '2026-12-03T13:19:00')] }, { title: '기사 없는 소식', summary: '', codes: ['005930'], refs: [] }] };
  const html = g.themesHtml(sh, am('08:00'));
  assert.ok(html.includes('>삼성전자 HBM 공급 계약<') && html.includes('4조원 규모 HBM') && html.includes('시각 모르는 기사') && !html.includes('삼성전자 장중 기사') && !html.includes('어제 장중'),
    '기간 앞 기사 숨김(시각 모르는 기사는 그대로) · 남는 기사 없는 소식 뺌: ' + html);
  assert.ok(html.includes('>기사 없는 소식<'), '처음부터 기사가 없던 소식(예전 파일)은 그대로');
  assert.ok(html.includes('어제 15:30 장 마감 뒤 · AI가 기사 제목으로 묶음'), '머리글: ' + html.slice(0, 300));
  assert.equal(g.themesHtml({ at: kst('2026-12-03T16:00:00'), items: [sh.items[1]] }, am('08:00')), '', '어제 묶은 장중 소식뿐이면 안 보임');
  assert.ok(g.themesHtml({ at: kst('2026-12-07T07:00:00'), items: [{ ...sh.items[0], refs: [ref('주말 기사', '2026-12-06T10:00:00')] }] }, kst('2026-12-07T08:00:00')).includes('12/4(금) 15:30 장 마감 뒤'), '월요일 — 금요일 마감 뒤');
  assert.ok(g.themesHtml({ at: am('16:05'), items: [{ ...sh.items[0], refs: [ref('마감 뒤 기사', '2026-12-04T15:50:00')] }] }, am('16:10')).includes('오늘 15:30 장 마감 뒤'), '마감 뒤 — 오늘');
  ctx.state.data.closed = { KR: '2026-12-03' };
  assert.ok(g.themesHtml({ at: am('07:41'), items: [sh.items[0]] }, am('08:00')).includes('12/2(수) 15:30 장 마감 뒤'), '봇이 확인한 휴장일(12/3)이면 그 앞 평일 마감부터');
  ctx.state.data.closed = {};
  ctx.state.data.closed = { KR: '2026-12-04' };
  assert.ok(g.themesHtml({ at: kst('2026-12-07T07:00:00'), items: [{ ...sh.items[0], refs: [ref('목요일 밤 기사', '2026-12-03T20:00:00')] }] }, kst('2026-12-07T08:00:00')).includes('12/3(목) 15:30 장 마감 뒤'), '금요일이 휴장이면 목요일 마감 뒤');
  ctx.state.data.closed = {};
});
await test("큰 소식 공시(148차, 12/4 사용자 요청 — 남들은 빠르게 확인 못 하는 영향력 큰 소식): 봇이 공시를 처음 본 시각(seen)을 적고(직전 파일에 있던 것은 이음 · 처음 받는 종목은 모름) · 지난 국내 장 마감 뒤 처음 본 주요 공시를 큰 소식 입력에 '[공시] 회사 제목'으로(정정·결과보고서·자회사·주요 아닌 공시·시각 모르는 것·기간 앞 것은 뺌 · 링크는 DART)", async () => {
  src.resetState(); src.setAiBudget(null);
  const kst = (s) => T(s + '+09:00');
  // ① 처음 본 시각
  const A = { title: '주요사항보고서(회사합병결정)', date: '20261123', no: '20261123000512', tag: 'M&A', key: true, seen: 111 }, B = { title: '임원ㆍ주요주주특정증권등소유상황보고서', date: '20261120', no: '20261120000300', tag: '지분' };
  const C = { title: '주식소각결정', date: '20261125', no: '20261125000700', tag: '자사주', key: true }, OLD = { title: '풍문또는보도에대한해명(미확정)', date: '20261120', no: '20261120000400', tag: '해명', key: true };
  const at1 = kst('2026-11-26T00:10:00'); // 자정 직후 — 어제 접수한 공시도 새로 본 것
  const out = dartm.discSeen({ '009830': { ok: true, items: [C, A, B, OLD] }, '009150': { ok: true, items: [C] } }, { '009830': { ok: true, items: [A, B] } }, at1);
  assert.deepEqual(out['009830'].items, [{ ...C, seen: at1 }, A, B, OLD], '새 공시는 지금(어제 접수도) · 있던 것은 그 시각을 이음 · 시각이 없던 것은 그대로 · 옛 공시는 다시 보여도 모름');
  assert.deepEqual(out['009150'].items, [C], '직전 파일에 없던 종목은 모름(오래된 공시가 새 소식으로 섞이지 않게)');
  assert.deepEqual(dartm.discSeen({ '009830': { ok: true, items: [C] } }, null, at1)['009830'].items, [C], '직전 파일이 없으면 모름');
  assert.deepEqual(dartm.discSeen({ '009830': { ok: true, items: [C] } }, { '009830': { ok: true, items: [] } }, at1)['009830'].items, [{ ...C, seen: at1 }], '공시가 없던 종목의 첫 공시');
  // ② 입력 — 11/26 07:00(기간 11/25 15:30 뒤) · 11/16~12/4 실제로 장 마감 뒤에 처음 보인 주요 공시 꼴
  const K = (code, name) => ({ code, name, market: 'KR' });
  const now = kst('2026-11-26T07:00:00'), since = src.themeSince(now);
  const d = (no, title, tag, at, key = true) => ({ title, date: no.slice(0, 8), no, tag, ...(key ? { key: true } : {}), ...(at ? { seen: kst(at) } : {}) });
  const disc = {
    '009150': { ok: true, items: [d('20261125000801', '주식소각결정', '자사주', '2026-11-25T17:31:00')] },
    '042660': { ok: true, items: [d('20261125000910', '투자판단관련주요경영사항', '주요사항', '2026-11-25T17:45:00'), d('20261125000610', '투자판단관련주요경영사항', '주요사항', '2026-11-25T16:10:00'),
      d('20261125000300', '자기주식취득결과보고서', '자사주', '2026-11-25T16:00:00')] },
    '012450': { ok: true, items: [d('20261125000960', '임원ㆍ주요주주특정증권등소유상황보고서', '지분', '2026-11-25T18:00:00', false), d('20261125000950', '[기재정정]단일판매ㆍ공급계약체결', '계약', '2026-11-25T18:00:00'),
      d('20261125000420', '특수관계인에대한자산양도', 'M&A', '2026-11-25T16:01:00'), d('20261125000111', '주요사항보고서(자기주식취득결정)', '자사주', null)] },
    '009830': { ok: true, items: [d('20261125000777', '기타경영사항(종속회사의주요경영사항)', '주요사항', '2026-11-25T16:16:00'), d('20261120000400', '풍문또는보도에대한해명(미확정)', '해명', '2026-11-20T15:45:00')] },
  };
  const items = [K('009150', '삼성전기'), K('042660', '한화오션'), K('012450', '한화에어로스페이스'), K('009830', '한화솔루션')];
  const heads = src.themeHeads(items, {}, now, since, disc);
  assert.deepEqual(heads.map((h) => [h.t, h.codes, h.src, h.ms]), [
    ['[공시] 한화오션 투자판단관련주요경영사항', ['042660'], 'DART', kst('2026-11-25T17:45:00')],
    ['[공시] 삼성전기 주식소각결정', ['009150'], 'DART', kst('2026-11-25T17:31:00')],
    ['[공시] 한화에어로스페이스 특수관계인에대한자산양도', ['012450'], 'DART', kst('2026-11-25T16:01:00')]],
    '기간 안에 처음 본 주요 공시만 · 같은 제목은 새것 하나(정정·결과보고서·자회사 공시·주요 아닌 공시·시각 모르는 것·기간 앞 것은 뺌): ' + heads.map((h) => h.t).join(' / '));
  assert.equal(heads[1].link, 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261125000801', 'DART 원문');
  assert.equal(src.themeHeads(items, {}, now, since).length, 0, '공시를 안 주면 예전 그대로');
  assert.equal(src.themeFresh(heads, { at: kst('2026-11-25T17:40:00') }), 1, '새 공시도 새 소식으로 셈(17:45 한화오션)');
  // 같은 무게면 공시가 기사보다 앞 — 밤사이 새 기사가 90건 넘어도 공시는 남음(여러 종목 기사는 그 앞)
  const many = { '009150': { ok: true, items: Array.from({ length: 95 }, (_, i) => ({ title: `삼성전기 해외 소식 ${i + 1}호`, pubMs: kst('2026-11-26T06:00:00') + i * MIN, link: 'https://news.example.com/m' + i, source: '테스트일보' })) },
    '042660': { ok: true, items: [{ title: '한화오션·삼성전기 美 조선 협력', pubMs: kst('2026-11-25T20:00:00'), link: 'https://news.example.com/x', source: '테스트일보' }] } };
  const hm = src.themeHeads(items, many, now, since, disc);
  assert.deepEqual([hm.length, hm[0].t, hm.slice(1, 4).map((h) => h.src), hm[4].t], [src.THEME_HEADS, '한화오션·삼성전기 美 조선 협력', ['DART', 'DART', 'DART'], '삼성전기 해외 소식 95호'], hm.slice(0, 6).map((h) => h.t).join(' / '));
  // ③ AI 입력 — 공시 줄 설명 · 기사 줄은 DART 원문
  const reply = (o) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] });
  NET.routes = routes({ gemini: reply({ items: [{ title: '삼성전기 주식 소각', summary: '', refs: [2] }] }) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const got = await src.aiThemes(heads, now, 0, since);
  const prompt = JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text;
  assert.ok(prompt.includes("'[공시]'로 시작하는 줄은 그 회사가 직접 낸 공시(DART) 제목이다") && prompt.includes('[2] (삼성전기) [공시] 삼성전기 주식소각결정 [11/25 17:31]'), prompt.slice(0, 900));
  assert.deepEqual(src.themeOut(got.items[0], heads).refs, [{ t: '[공시] 삼성전기 주식소각결정', link: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261125000801', src: 'DART', ms: kst('2026-11-25T17:31:00') }]);
  NET.calls = []; NET.bodies = [];
  await src.aiThemes(heads.map((h) => ({ ...h, src: '테스트일보' })), now, 0, since);
  assert.ok(!JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text.includes("'[공시]'로 시작하는 줄은"), '공시가 없으면 그 말 없음');
  // ④ 봇 — 10/15 15:45(10월은 서머타임이라 리셋 16:00 — 그 전 1시간 · 기간 10/15 15:30 뒤 · 공시를 받는 회차): 새로 본 공시에만 처음 본 시각 · 큰 소식 입력과 기사 줄에 · 다음 회차에도 그 시각 그대로
  await withDartKey(async () => {
    const r = workspace(), at = kst('2026-10-15T15:45:00');
    writeData(r, 'disclosures.json', { '005930': { ok: true, items: [
      { title: '[기재정정]연결재무제표기준영업(잠정)실적(공정공시)', date: '20261015', no: '20261015000100', tag: '실적', key: true },
      { title: '임원ㆍ주요주주특정증권등소유상황보고서', date: '20261014', no: '20261014000500', tag: '지분' },
      { title: '현금ㆍ현물배당결정', date: '20261013', no: '20261013000200', tag: '배당', key: true },
      { title: '기업설명회(IR)개최(안내공시)', date: '20261010', no: '20261010000050', tag: 'IR' }] } });
    const themeBody = () => NET.bodies.find((b, i) => isGemini(NET.calls[i]) && b.includes("'큰 소식'"));
    const route = () => {
      const b = NET.bodies.at(-1), m = b.match(/\[(\d+)\] \(삼성전자\) \[공시\] 삼성전자 단일판매ㆍ공급계약체결/);
      return json(b.includes("'큰 소식'") ? { candidates: [{ content: { parts: [{ text: JSON.stringify({ items: [{ title: '삼성전자 공급 계약', summary: '', refs: [m ? +m[1] : 1] }] }) }] } }] } : geminiOk);
    };
    // 기간 안 기사(큰 소식은 입력이 3건은 넘어야 부름) — 뉴스 받기는 실패라 넣어 둔 것 그대로
    const nw = (title, hm) => ({ title, pubMs: kst('2026-10-15T' + hm + ':00'), link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
    writeData(r, 'news.json', { '005930': { ok: true, items: [nw('삼성전자, 美 텍사스 공장 2나노 양산 시작', '15:35'), nw('삼성전자, 美 공장 증설 확정', '15:38')] }, '000660': { ok: true, items: [nw('SK하이닉스, 장 마감 뒤 실적 예비 발표', '15:40')] } });
    const newsFail = () => text('upstream error', 500);
    await pipeline(r, { gemini: route, news: newsFail }, at, { refreshAll: false, themes: true });
    const dd = read(r, 'disclosures.json');
    assert.deepEqual(dd['005930'].items.map((x) => [x.no, x.seen]), [['20261015000321', at], ['20261015000100', undefined], ['20261014000500', undefined], ['20261013000200', undefined], ['20261010000050', undefined]], '새 공시만 처음 본 시각');
    assert.ok(!dd['000660'].items.some((x) => 'seen' in x), '직전 파일에 없던 종목은 모름');
    assert.ok(themeBody() && themeBody().includes('[공시] 삼성전자 단일판매ㆍ공급계약체결 [10/15 15:45]'), '큰 소식 입력에 공시');
    assert.deepEqual(read(r, 'themes.json').items[0].refs[0], { t: '[공시] 삼성전자 단일판매ㆍ공급계약체결', link: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261015000321', src: 'DART', ms: at });
    await pipeline(r, { gemini: route, news: newsFail }, at + 15 * MIN, { refreshAll: false, themes: true });
    assert.equal(read(r, 'disclosures.json')['005930'].items[0].seen, at, '다음 회차에도 처음 본 시각 그대로');
  });
});
await test("큰 소식 단독(149차, 12/4 사용자 요청 — 남들은 빠르게 확인 못 하는 소식): '[단독]' 기사는 같은 무게면 공시와 함께 앞에(밤사이 기사가 90건 넘어도 안 밀림) · 장 마감 뒤에 나와도 지난 장 되짚기로 안 봄(원 단위 가격·상한가·하한가가 든 시세 글은 그대로) · AI에 '[단독]' 설명(큰 일이면 한 건이어도 · 작은 일은 빼라)", async () => {
  src.resetState(); src.setAiBudget(null);
  const kst = (s) => T(s + '+09:00'), K = (code, name) => ({ code, name, market: 'KR' });
  // ① 되짚기 — 11/16~12/4 실제 '[단독]' 제목(가격 꼴 2개는 그 제목에서 한 군데만 남긴 것)
  const hy = [K('000660', 'SK하이닉스')], hu = [K('090710', '휴림로봇')];
  assert.equal(src.themeRecap("[단독] 美 대형 로펌, SK하이닉스 주가 급락 '집단소송' 조사 착수…투자자 손실 보상 추진", hy), false, '단독은 새 소식');
  assert.equal(src.themeRecap("美 대형 로펌, SK하이닉스 주가 급락 '집단소송' 조사 착수…투자자 손실 보상 추진", hy), true, '단독이 없으면 예전처럼 되짚기');
  assert.deepEqual(['[단독] 휴림로봇 5720원 상한가 직행 - 로봇 모멘텀과 수급 폭발 집중 분석', '[단독] 휴림로봇 5720원 급등 마감 - 로봇 모멘텀과 수급 폭발 집중 분석',
    '[단독] 휴림로봇 상한가 직행 - 로봇 모멘텀과 수급 폭발 집중 분석', '[단독] 휴림로봇 하한가 직행 - 로봇 모멘텀과 수급 폭발 집중 분석'].map((t) => src.themeRecap(t, hu)),
    [true, true, true, true], '원 단위 가격·상한가·하한가가 든 단독은 시세 글이라 되짚기');
  // ② 입력 순서 — 12/3 07:00(기간 12/2 15:30 뒤): 여러 종목 기사 → 단독·공시(새것부터) → 나머지(밤사이 새 기사 95건이어도 단독은 90건 안)
  const now = kst('2026-12-03T07:00:00'), since = src.themeSince(now);
  const n = (title, ms) => ({ title, pubMs: ms, link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  const both = n('한화에어로스페이스·LIG D&A, 폴란드 방산 협력 확대', kst('2026-12-02T20:00:00'));
  const items = [K('079550', 'LIG디펜스앤에어로스페이스'), K('012450', '한화에어로스페이스')];
  const news = { '079550': { ok: true, items: [n('[단독] LIG D&A 최대 1600억 제재 해 넘길 듯…원가조사단 구성', kst('2026-12-03T05:00:00')), both,
    ...Array.from({ length: 95 }, (_, i) => n(`LIG D&A 해외 방산 소식 ${i + 1}호`, kst('2026-12-03T05:30:00') + i * MIN))] }, '012450': { ok: true, items: [both] } };
  const disc = { '079550': { ok: true, items: [{ title: '단일판매ㆍ공급계약체결', date: '20261202', no: '20261202000900', tag: '계약', key: true, seen: kst('2026-12-02T17:10:00') }] } };
  const hm = src.themeHeads(items, news, now, since, disc);
  assert.deepEqual([hm.length, ...hm.slice(0, 4).map((h) => h.t)], [src.THEME_HEADS, '한화에어로스페이스·LIG D&A, 폴란드 방산 협력 확대', '[단독] LIG D&A 최대 1600억 제재 해 넘길 듯…원가조사단 구성',
    '[공시] LIG디펜스앤에어로스페이스 단일판매ㆍ공급계약체결', 'LIG D&A 해외 방산 소식 95호'], hm.slice(0, 5).map((h) => h.t).join(' / '));
  // 장 마감 뒤에 나온 단독도 입력에(되짚기로 안 뺌)
  const late = src.themeHeads([K('000660', 'SK하이닉스')], { '000660': { ok: true, items: [n("[단독] 美 대형 로펌, SK하이닉스 주가 급락 '집단소송' 조사 착수…투자자 손실 보상 추진", kst('2026-12-02T16:30:00')),
    n("美 대형 로펌, SK하이닉스 주가 급락 '집단소송' 조사 착수", kst('2026-12-02T16:40:00'))] } }, now, since);
  assert.deepEqual(late.map((h) => h.t), ["[단독] 美 대형 로펌, SK하이닉스 주가 급락 '집단소송' 조사 착수…투자자 손실 보상 추진"], '단독만 남음(단독이 없는 같은 글은 되짚기로 뺌)');
  // ③ AI 입력 — 단독이 있으면 설명 · 없으면 그 말 없음
  const reply = () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ items: [] }) }] } }] });
  NET.routes = routes({ gemini: reply }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.aiThemes(hm.slice(0, 5), now, 0, since);
  const prompt = JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text;
  assert.ok(prompt.includes("'[단독]'이 붙은 기사는 그 매체가 처음 알린 소식") && prompt.includes('[2] (LIG디펜스앤에어로스페이스) [단독] LIG D&A 최대 1600억 제재 해 넘길 듯…원가조사단 구성 [12/3 05:00]'), prompt.slice(0, 1200));
  NET.calls = []; NET.bodies = [];
  await src.aiThemes(hm.slice(3, 8), now, 0, since);
  assert.ok(!JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text.includes("'[단독]'이 붙은 기사는"), '단독이 없으면 그 말 없음');
});
await test('한눈에 칸(79차): 시간외 가격이 있으면 큰 숫자 앞에 "정규장"·칸 아래 띠에 애프터·프리·시간외 등락(방향 색) · 국내 개장 전은 "+0.00%" 대신 "개장 전"(평균·오른/내린 수에서도 뺌) · 장중·체결 전·정지는 그대로', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const c = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function extRow('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const f = vm.runInNewContext(`${top}${a}${b}${c}; ({ tileHtml, preOf, avgPct })`, { state: { disc: {}, hist: {}, market: {}, analysis: {}, moves: {}, cal: null }, lastTimeOf: () => '', kstYmd });
  const us = (x) => ({ ok: true, code: 'SMCI', name: '슈퍼 마이크로 컴퓨터', market: 'US', currency: 'USD', marketStatus: 'CLOSE', changePct: -3.54, asOf: '2026-11-17T21:00:00Z', ...x });
  const ext = { session: 'post', price: 25.17, change: 1.03, changePct: 4.27, at: 1 };
  const t1 = f.tileHtml(us({ ext }));
  assert.ok(t1.includes('<span class="t-pct"><span class="t-lab">정규장</span>-3.54%</span>'), '큰 숫자 앞에 정규장: ' + t1);
  assert.ok(t1.includes('<span class="t-ext up">애프터 +4.27%</span>') && /class="tile down h3/.test(t1), '칸 색은 정규장(파랑) · 아래 띠는 애프터 방향색(빨강)');
  assert.ok(f.tileHtml(us({ ext: { ...ext, session: 'pre', changePct: -1.2 } })).includes('<span class="t-ext down">프리 -1.20%</span>'), '프리 · 내리면 파랑');
  const t2 = f.tileHtml(us({ marketStatus: 'OPEN', ext }));
  assert.ok(t2.includes('<span class="t-pct">-3.54%</span>') && !t2.includes('t-ext') && !t2.includes('정규장'), '장중엔 시간외 띠·정규장 표시 없음');
  const kr = (x) => ({ ok: true, code: '005930', name: '삼성전자', market: 'KR', currency: 'KRW', exch: 'KOSPI', marketStatus: 'PREOPEN', changePct: 0, volume: null, asOf: '2026-11-18T08:55:00+09:00', ...x });
  const t3 = f.tileHtml(kr({}));
  assert.ok(t3.includes('<span class="t-pct">개장 전</span>') && !t3.includes('+0.00%') && /class="tile flat h0 pend"/.test(t3), '개장 전: ' + t3);
  assert.ok(f.tileHtml(kr({ marketStatus: 'OPEN' })).includes('<span class="t-pct">체결 전</span>'), '장중 첫 체결 전은 그대로');
  assert.ok(f.tileHtml(kr({ marketStatus: 'OPEN', volume: 10, changePct: 1.5, halt: 'stock' })).includes('<span class="t-ext halt">매매 정지</span>'), '정지');
  assert.equal(f.preOf(kr({})), true);
  assert.equal(f.preOf(kr({ marketStatus: 'OPEN' })), false);
  assert.equal(f.preOf(us({ marketStatus: 'PREOPEN' })), false, '해외는 해당 없음');
  assert.equal(f.avgPct([kr({}), kr({ code: '000660' })]), null, '모두 개장 전이면 평균 없음');
  assert.equal(f.avgPct([kr({}), kr({ marketStatus: 'OPEN', volume: 5, changePct: 2 })]), 2, '개장 전은 평균에서 뺌');
  // 머리 — 모두 개장 전이면 오른/내린 수 안 보임, 평균이 없어도 예상 지수는 보임(한눈에·카드 묶음 둘 다)
  assert.equal(appJs.split('${valid.length && !valid.every(preOf) ? `<span class="mgroup-updown">').length - 1, 2, '오른/내린 수 — 한눈에·카드 묶음');
  assert.ok(appJs.includes('const cmp = avg == null && !bench.length ? \'\' :') && appJs.includes('${avg == null ? \'\' : `평균 <b class="${dirClass(avg)}-c">${fmtPct(avg)}</b>`}'), '평균 없어도 예상 지수');
});
await test('애프터마켓 이유(85차, 봇): 미국 종목 애프터마켓 ±2%만(장중·국내·AI 끈 종목·6시간 넘은 값 빼고 많이 움직인 순) · 마감 뒤 기사(원인 아닌 기사·국내 기사 빼고 같은 제목 하나로) · 걸린 기사가 있어야 부름 · 15분·1시간·3번 · AI 한 번에 묶어 받음', async () => {
  src.resetState(); src.setAiBudget(null);
  const now = T('2026-11-17T22:20:00Z'); // 뉴욕 17:20 — 애프터마켓(한국 11/18 07:20)
  const close = '2026-11-17T21:00:00Z';
  const q = (code, name, pct, x) => ({ ok: true, code, name, market: 'US', currency: 'USD', marketStatus: 'CLOSE', changePct: pct, asOf: close, ext: { session: 'post', price: 1, change: 0.1, changePct: x, at: now - 5 * MIN } });
  const items = [{ code: 'NVDA', name: '엔비디아', market: 'US' }, { code: 'TSM', name: 'TSMC', market: 'US' }, { code: 'SMCI', name: '슈퍼 마이크로 컴퓨터', market: 'US' },
    { code: 'MSFT', name: '마이크로소프트', market: 'US' }, { code: 'PLUG', name: '플러그파워', market: 'US', ai: false }, { code: '005930', name: '삼성전자', market: 'KR' }];
  const quotes = { NVDA: q('NVDA', '엔비디아', -0.44, 3.09), TSM: q('TSM', 'TSMC', -3.68, 5.25), SMCI: q('SMCI', '슈퍼 마이크로 컴퓨터', -3.54, 2.9), MSFT: q('MSFT', '마이크로소프트', -2.27, -0.19),
    PLUG: q('PLUG', '플러그파워', -1.87, 6), '005930': { ok: true, code: '005930', name: '삼성전자', market: 'KR', marketStatus: 'CLOSE', changePct: 1, asOf: close, ext: { session: 'post', price: 1, change: 1, changePct: 7, at: now } } };
  const mv = src.extMovers(items, quotes, now);
  assert.deepEqual(mv.map((m) => m.it.code), ['TSM', 'NVDA', 'SMCI'], '많이 움직인 순 · ±2% 안쪽(마이크로소프트)·AI 끈 종목(플러그파워)·국내 시간외 뺌');
  assert.deepEqual(src.extMovers(items, { ...quotes, TSM: { ...quotes.TSM, marketStatus: 'OPEN' } }, now).map((m) => m.it.code), ['NVDA', 'SMCI'], '장중이면 뺌');
  assert.deepEqual(src.extMovers(items, { ...quotes, TSM: { ...quotes.TSM, ext: { ...quotes.TSM.ext, session: 'pre' } } }, now).map((m) => m.it.code), ['NVDA', 'SMCI'], '프리마켓은 아님');
  assert.deepEqual(src.extMovers(items, quotes, now + 6 * 3600e3).map((m) => m.it.code), [], '6시간 넘은 시간외 값');
  // 마감 뒤 기사
  const n = (title, ms) => ({ title, pubMs: ms });
  const NV_BEAT = 'Instant view: Nvidia earnings beat estimates; attention turns to call';
  const news = {
    NVDA: { items: [n(NV_BEAT, now - 10 * MIN), n('Nvidia stock slips ahead of earnings', T(close) - 30 * MIN), n('Wealth Fund Raises Stake in $NVDA', now - 2 * MIN)] },
    TSM: { items: [n('TSMC Falls on New US Chip Export Rule', now - 5 * MIN)] },
    SMCI: { items: [n(NV_BEAT, now - 10 * MIN), n('Super Micro Computer to present at investor conference', now - 60 * MIN)] },
    '005930': { items: [n('삼성전자 시간외 급등', now - MIN)] },
  };
  const heads = src.extHeads(items, news, T(close), now);
  assert.deepEqual(heads.map((h) => [h.t, h.codes.join(',')]), [['TSMC Falls on New US Chip Export Rule', 'TSM'], [NV_BEAT, 'NVDA,SMCI'], ['Super Micro Computer to present at investor conference', 'SMCI']],
    '마감 뒤 것만 · 같은 제목은 하나로(걸린 종목 모음) · 최신순 · 원인 아닌 기사·국내 종목 기사 뺌');
  // 부를 때
  const day = '20261117';
  assert.equal(src.extDue(null, mv, heads, day, now), true, '첫 진단');
  assert.equal(src.extDue(null, mv, [], day, now), false, '마감 뒤 기사 없음 — 안 부름');
  assert.equal(src.extDue(null, mv, [{ t: 'Microsoft news', codes: ['MSFT'], names: ['마이크로소프트'], ms: now }], day, now), false, '진단할 종목에 걸린 기사 없음');
  assert.equal(src.extDue(null, [], heads, day, now), false);
  const prev = { day, sess: 'post', at: now - 10 * MIN, n: 1, hn: 3, items: { TSM: { h: 'x', pct: 5 }, NVDA: { h: 'y', pct: 3 }, SMCI: { h: 'z', pct: 2.5 } } };
  assert.equal(src.extDue(prev, mv, heads, day, now), false, '모두 진단 · 기사 그대로');
  assert.equal(src.extDue({ ...prev, at: now - 60 * MIN }, mv, heads, day, now), false, '기사 그대로면 1시간 지나도 안 함');
  const two = { TSM: prev.items.TSM, NVDA: prev.items.NVDA };
  assert.equal(src.extDue({ ...prev, items: two }, mv, heads, day, now), false, '진단 없는 종목 — 15분 안');
  assert.equal(src.extDue({ ...prev, at: now - 15 * MIN, items: two }, mv, heads, day, now), true, '진단 없는 종목 — 15분 뒤');
  assert.equal(src.extDue({ ...prev, at: now - 15 * MIN, items: { ...prev.items, NVDA: { h: 'y', pct: -3 } } }, mv, heads, day, now), true, '방향이 바뀐 종목');
  assert.equal(src.extDue({ ...prev, hn: 2, at: now - 59 * MIN }, mv, heads, day, now), false, '걸린 기사가 늘었어도 1시간 안');
  assert.equal(src.extDue({ ...prev, hn: 2, at: now - 60 * MIN }, mv, heads, day, now), true, '걸린 기사가 늘고 1시간 뒤');
  assert.equal(src.extDue({ ...prev, hn: 2, at: now - 60 * MIN, n: 3 }, mv, heads, day, now), false, '한 애프터마켓에 3번까지');
  assert.equal(src.extDue({ ...prev, day: '20261116' }, mv, heads, day, now), true, '다른 날 것 — 새로');
  assert.equal(src.extDue({ ...prev, at: now + MIN }, mv, heads, day, now), true, '시계가 거꾸로 — 새로');
  // AI 요청·받기
  const reply = (o) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] });
  NET.routes = routes({ gemini: reply({ items: [{ no: 1, headline: '엔비디아 호실적에 반도체주 동반 상승.' }, { no: 2, headline: '3분기 실적이 예상을 웃돌아 상승' }, { no: 9, headline: '엉뚱한 번호' }, { no: 3, headline: '' }] }) });
  NET.calls = []; NET.bodies = []; NET.blocked = [];
  const got = await src.aiExtBriefs(mv, heads, now);
  const prompt = JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text;
  assert.ok(prompt.includes('[1] TSMC(TSM) · 정규장 -3.68% → 애프터마켓 +5.25%(정규장 종가 대비)\n[2] 엔비디아(NVDA) · 정규장 -0.44% → 애프터마켓 +3.09%'), prompt);
  assert.ok(prompt.includes(`2. (엔비디아·슈퍼 마이크로 컴퓨터) ${NV_BEAT}`), '기사가 걸린 종목');
  assert.ok(prompt.includes('다른 종목의 소식') && prompt.includes('정규장 등락의 이유가 아니라') && prompt.includes('방향과 반대인 소식') && prompt.includes('지어내지 말고') && prompt.includes('지금(2026년 11월)'),
    '다른 종목 소식 · 정규장 이유 아님 · 반대 방향 · 재료 없음 · 배경지식 금지');
  assert.ok(prompt.includes("'투자 심리 개선' 같은 말로 끝내지 말 것"), '방향으로 끝맺기(86차 — 11/18 TSMC \'…반도체 업종 투자 심리 개선\')');
  assert.deepEqual(JSON.parse(JSON.stringify(got)), { TSM: { headline: '엔비디아 호실적에 반도체주 동반 상승', model: got.TSM.model }, NVDA: { headline: '3분기 실적이 예상을 웃돌아 상승', model: got.NVDA.model } },
    '엉뚱한 번호·빈 진단은 버림 · 끝 마침표 뗌');
  NET.calls = []; NET.bodies = [];
  assert.equal(await src.aiExtBriefs(mv, [], now), null, '기사 없으면 안 부름');
  assert.equal(NET.calls.filter((u) => isGemini(u)).length, 0);
  // 앞당겨 쓰기 — 시간 배분보다 2번까지(하루 총량은 넘지 않음) · 다른 AI 호출은 앞당기지 않음(기본 0)
  const M2 = ['m1', 'm2'], capAll = bud.DAILY_PER_MODEL * 2, b0 = { out: {}, used: { m1: Math.floor(capAll * 0.1) + 1 }, fraction: 0.1, lastHour: false };
  assert.equal(bud.allowance(b0, M2), 0, '시간 배분보다 1번 더 씀 — 몫 없음');
  assert.equal(bud.allowance(b0, M2, 2), 1, '2번까지 앞당김 — 1번 더');
  assert.equal(bud.allowance({ ...b0, fraction: 1, used: { m1: capAll - 1 } }, M2, 2), 1, '하루 총량은 넘지 않음');
  assert.equal(src.EXT_AHEAD, 2);
});
await test('애프터마켓 이유(85차, 봇 회차): 애프터마켓 ±2% 넘고 마감 뒤 기사가 있으면 AI 한 번에 진단해 extwhy.json(정규장 날짜·횟수·걸린 기사 수·종목별 진단·그때 등락) · 다시 안 할 때·1시간 뒤 다시(이어 씀) · 기사 없으면·꺼 두면 안 부름 · 파일 지문', async () => {
  const S = (s) => T(s) / 1000;
  const REG_CLOSE = '2026-10-15T20:00:00Z';
  const closedQuote = (sym) => {
    const j = yahooChart(sym); const now = Math.floor(Date.now() / 1000);
    Object.assign(j.chart.result[0].meta, { regularMarketTime: S(REG_CLOSE), currentTradingPeriod: { regular: { start: now - 7200, end: now - 3600 } } });
    return j;
  };
  const extChart = { chart: { result: [{ meta: { currentTradingPeriod: { regular: { start: S('2026-10-15T13:30:00Z'), end: S(REG_CLOSE) } } },
    timestamp: [S('2026-10-15T19:55:00Z'), S('2026-10-15T21:55:00Z')], indicators: { quote: [{ close: [225, 235] }] } }] } };
  const yahoo = (m, u) => { const sym = decodeURIComponent(m[1]); if (/interval=5m/.test(u)) return json(extChart); return json(sym === 'AAPL' ? closedQuote(sym) : yahooChart(sym)); };
  const isExt = (b) => b.includes('애프터마켓(시간외 거래)');
  const route = () => json(isExt(NET.bodies.at(-1)) ? { candidates: [{ content: { parts: [{ text: JSON.stringify({ items: [{ no: 1, headline: '아이폰 판매 호조 실적에 급등' }] }) }] } }] } : geminiOk);
  const extCalls = () => NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && isExt(b)).length;
  const art = (title, at) => ({ title, pubMs: T(at), link: 'https://news.example.com/' + encodeURIComponent(title), source: 'Reuters' });
  const seed = (root, list) => writeData(root, 'news.json', { AAPL: { ok: true, items: list }, '005930': { ok: true, items: [] }, '000660': { ok: true, items: [] } });
  const BEAT = art('Apple beats estimates as iPhone sales jump', '2026-10-15T20:40:00Z'), SLIP = art('Apple stock slips before earnings', '2026-10-15T19:00:00Z');
  const t0 = T('2026-10-15T22:07:00Z'); // 뉴욕 18:07 — 애프터마켓, 뉴스 갱신이 아닌 회차(넣어 둔 뉴스로)
  const go = (root, at, on = true) => pipeline(root, { ...CALM, yahoo, gemini: route }, at, { refreshAll: false, extWhy: on });
  const r = workspace();
  seed(r, [BEAT, SLIP]);
  await go(r, t0);
  assert.equal(extCalls(), 1, '처음 — 진단');
  const prompt = NET.bodies.find((b, i) => isGemini(NET.calls[i]) && isExt(b));
  assert.ok(prompt.includes('Apple beats estimates as iPhone sales jump') && !prompt.includes('Apple stock slips before earnings'), '마감 뒤 기사만');
  const q = read(r, 'quotes.json').quotes.find((y) => y.code === 'AAPL');
  assert.ok(q.ext.session === 'post' && q.ext.changePct >= 2, '애프터마켓 ±2% 넘음: ' + JSON.stringify(q.ext));
  const x = read(r, 'extwhy.json');
  assert.deepEqual(x, { day: '20261015', sess: 'post', at: t0, model: x.model, n: 1, hn: 1, items: { AAPL: { h: '아이폰 판매 호조 실적에 상승', pct: q.ext.changePct, at: t0 } } }, JSON.stringify(x) + ' — 끝말은 등락 폭에 맞춤(86차, 애프터 +4%대의 급등 → 상승)');
  assert.match(read(r, 'manifest.json').files['extwhy.json'] || '', /^[0-9a-f]{10}$/, '파일 지문에 포함');
  await go(r, t0 + 5 * MIN); // 12분 — 뉴스 갱신이 아닌 회차
  assert.equal(extCalls(), 0, '모두 진단 · 기사 그대로 — 다시 안 함');
  seed(r, [art('Apple raises guidance on services strength', '2026-10-15T22:30:00Z'), BEAT, SLIP]);
  writeData(r, 'extwhy.json', { ...x, items: { ...x.items, TSLA: { h: '먼저 받은 진단', pct: 3, at: t0 } } });
  await go(r, t0 + 52 * MIN);
  assert.equal(extCalls(), 0, '걸린 기사가 늘었어도 1시간 안');
  await go(r, t0 + 60 * MIN);
  assert.equal(extCalls(), 1, '걸린 기사가 늘고 1시간 뒤 — 다시');
  const x2 = read(r, 'extwhy.json');
  assert.deepEqual([x2.n, x2.hn, x2.at, x2.items.TSLA?.h, x2.items.AAPL.at], [2, 2, t0 + 60 * MIN, '먼저 받은 진단', t0 + 60 * MIN], '횟수·걸린 기사 수 · 같은 애프터마켓 것은 이어 씀');
  // 마감 뒤 기사가 없으면 안 부름
  const r2 = workspace();
  seed(r2, [SLIP]);
  await go(r2, t0);
  assert.equal(extCalls(), 0, '마감 뒤 기사 없음');
  assert.equal(fs.existsSync(file(r2, 'extwhy.json')), false);
  // 꺼 두면(자체 테스트 기본) 안 부름
  const r3 = workspace();
  seed(r3, [BEAT]);
  await go(r3, t0, false);
  assert.equal(extCalls(), 0, '꺼 두면 안 부름');
  assert.equal(fs.existsSync(file(r3, 'extwhy.json')), false);
  // 시간 배분 몫이 없어도 2번까지 앞당겨 부름(미국 장 몫을 새벽에 다 써도 한국 오전에 진단) · 이미 2번 앞당겼으면 안 부름
  const bq = bud.startBudget(null, t0), capNow = Math.floor(bud.capacity(bq, ['model-primary', 'model-fallback']) * bq.fraction);
  const seedStatus = (root, used) => writeData(root, 'status.json', { ai: { state: 'wait', model: 'model-primary', used, cap: 40 },
    budget: { day: bq.day, used: { 'model-primary': Math.ceil(used / 2), 'model-fallback': Math.floor(used / 2) }, out: {} } });
  const r4 = workspace();
  seed(r4, [BEAT]); seedStatus(r4, capNow);
  await go(r4, t0);
  assert.equal(extCalls(), 1, '몫이 없어도 앞당겨 부름');
  const r5 = workspace();
  seed(r5, [BEAT]); seedStatus(r5, capNow + 2);
  await go(r5, t0);
  assert.equal(extCalls(), 0, '이미 2번 앞당겼으면 안 부름');
});
await test('시간외 줄 이유(115차, 화면): 정규장 등락 숫자를 전한 마감 뒤 기사(엔비디아 정규장 -5.86% · 애프터 -2.07%에 \'Falls 5.9% as Chip Stocks Slide (Nov 24)\')는 시간외 움직임의 이유가 아님 · 숫자가 시간외 등락과도 같거나 시간외를 말하는 기사는 그대로', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const links = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const c = appJs.slice(appJs.indexOf('// ---------- 내 종목 한눈에'), appJs.indexOf('const THEME_STALE_MS'));
  const ctx = { state: { news: {}, analysis: {}, disc: {}, market: {}, hist: {}, moves: {}, cal: null, extwhy: null }, location: { href: 'https://example.com/' }, URL, lastTimeOf: () => '', kstYmd: () => '' };
  const f = vm.runInNewContext(`${top}${links}${a}${b}${c}; ({ extReason, regularMove })`, ctx);
  const NV = { ok: true, code: 'NVDA', name: '엔비디아', market: 'US', currency: 'USD', marketStatus: 'CLOSE', price: 100, change: -5.86, changePct: -5.86, asOf: '2026-11-24T21:00:00Z',
    ext: { session: 'post', price: 98, change: -2, changePct: -2.07, at: T('2026-11-24T23:30:00Z') } };
  const n = (title, min) => ({ title, pubMs: T('2026-11-24T21:00:00Z') + min * MIN, link: 'https://news.example.com/' + encodeURIComponent(title), sentiment: { tone: 'neg' } });
  ctx.state.news.NVDA = { items: [n('Nvidia Stock (NVDA) Falls 5.9% as Chip Stocks Slide (Nov 24)', 90)] };
  assert.equal(f.extReason(NV), null, '정규장 -5.86%를 전한 기사 — 애프터 -2.07%의 이유 아님');
  ctx.state.news.NVDA.items.push(n('Nvidia, Chip Stocks Fall As Data Center Spending Fears Return', 60));
  assert.equal(f.extReason(NV).text, 'Nvidia, Chip Stocks Fall As Data Center Spending Fears Return', '숫자 없는 마감 뒤 기사는 그대로');
  // 주가 예측·기술적 해설 같은 약한 제목은 시간외 이유로 안 씀(127차 — 11/30 TSMC 프리 +3.53%의 이유가 'TSMC (TSM) Stock Price Prediction: …'였다)
  ctx.state.news.NVDA = { items: [n('Nvidia (NVDA) Stock Price Prediction: Selling Pressure Builds Below Resistance', 50)] };
  assert.equal(f.extReason(NV), null, '주가 예측 글뿐이면 이유 없음');
  ctx.state.news.NVDA.items.push(n('Nvidia, Chip Stocks Fall As Data Center Spending Fears Return', 60));
  assert.equal(f.extReason(NV).text, 'Nvidia, Chip Stocks Fall As Data Center Spending Fears Return', '보통 기사가 있으면 그것');
  // 판별 — 정규장 숫자와 같고 시간외 숫자와 다를 때만 · 'N%대'는 정수 부분 · 시간외를 말하는 기사는 그대로
  const R = (t, reg = -5.86, ext = -2.07) => f.regularMove(t, reg, ext);
  assert.equal(R('Nvidia Stock (NVDA) Falls 5.9% as Chip Stocks Slide (Nov 24)'), true);
  assert.equal(R('엔비디아 5%대 하락 마감…반도체주 동반 약세'), true, "'5%대' — 정규장 -5.86%");
  assert.equal(R('엔비디아 2%대 하락'), false, "'2%대' — 시간외 -2.07%");
  assert.equal(R('Nvidia Shares Fall 2.1% as Data Center Fears Return'), false, '숫자가 시간외 등락과 같음');
  assert.equal(R('Tesla Stock Falls 2.3% as Growth Stocks Slide', -2.43, -2.20), false, '정규장·시간외 숫자에 둘 다 가까우면 그대로');
  assert.equal(R('Nvidia Falls 5.9% in After-Hours Trading'), false, '시간외를 말함');
  assert.equal(R('Nvidia Stock Down 5.8% Amid Chip Rout'), true, "'Down 5.8%'");
  assert.equal(R('Nvidia Stock Falls 40% From Its High'), false, '정규장·시간외 숫자 둘 다 아님');
  assert.equal(R("Taiwan Semiconductor Manufacturing (NYSE:TSM) Stock Falls 1.9% - Here's What Happened", -1.75, -4.02), true, '0.15%p 안(실제 10/30 TSMC 프리 -4.02%)');
  assert.equal(R('TSMC Stock Falls 1.9% on Export Worries', -1.6, -4.02), false, '0.3%p 차이 — 정규장 숫자 아님');
  assert.equal(R('Nvidia Stock (NVDA) Falls 5.9% (Nov 24)', -5.86, NaN), false, '시간외 등락이 없으면 그대로');
  assert.equal(R('Nvidia rises on AI demand'), false, '숫자 없음');
});
await test("이유(127차): 끝 '…노려라·…눈여겨 봐라·…주목을' 종목 추천 꼭지·'ㆍ' 나열·꼭지 뒤 이름만 늘어놓은 모음은 맨 뒤 · 이평선 위치만 붙인 영어 자동 시세 기사 · 축구 승부 예측 기사 · AI '뚜렷한 재료 없이 … 동조'인데 지수보다 3%p 넘게 더 움직였으면 시장 흐름과 폭으로 · 출처 주소는 이름처럼", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const fmt = appJs.slice(appJs.indexOf('function fmtPct('), appJs.indexOf('function dirClass('));
  const escFn = appJs.slice(appJs.indexOf('function esc('), appJs.indexOf('\n', appJs.indexOf('function esc(')));
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd };
  const f = vm.runInNewContext(fmt + '\n' + escFn + '\n' + block + '\n' + why + '; ({ whyCell, vsMarket, weakTitle, priceOnly, pickReasonNews })', ctx);
  // 실제 10/20~11/30 제목 — 추천 꼭지·모음은 맨 뒤(약한 제목) · 사실을 전하는 꼭지·따옴표 속 추천·'주목해야 할'은 그대로
  for (const [t, w] of [
    ['AI 데이터센터 전력망 투자 확대…LS ELECTRIC·HD현대일렉트릭 노려라', true], ['AI 데이터센터 투자 확대에 이수페타시스 수주 급증…삼성전기·대덕전자 눈여겨 봐라', true],
    ['AI 반도체 투자축 넓어지나…한미반도체·이수페타시스 눈여겨봐라', true], ['앤트로픽 지분에 데이터센터까지…SK텔레콤 숨은 기업가치 주목을', true],
    ['[유통가 오늘] 코웨이ㆍ이랜드이츠ㆍLG생활건강', true], ['[전일 주요공시] SK하이닉스ㆍLG화학ㆍ현대건설ㆍ삼성전기 등', true],
    ['美반도체 급락에 삼전닉스 휘청… 증권가 “지금 더 담아라”', false], ['LG전자, 3Q 컨센 하회했지만 AI 냉각 사업 성장성 주목해야 할 때', false],
    ['[1126시황레이더] 삼성전기, AI 서버용 MLCC·FC-BGA 판가 인상 기대감 등에 강세', false], ['남부발전ㆍ두산에너빌리티, 발전기 고장 AI로 막는다', false],
    ['[핫타임] 효성중공업, SK에코플랜트와 AIDC 전력 협력…주가 9%대 강세', false]]) {
    assert.equal(src.weakTitle(t), w, '봇: ' + t); assert.equal(f.weakTitle(t), w, '화면: ' + t);
  }
  // 이평선 위치만 붙인 영어 자동 시세 기사 — 원인이 이어지면 아님
  for (const [t, p] of [['TSMC Shares Rebound 3.91% but Remain Below Key Averages', true], ['Super Micro Computer Shares Rise 2.99% Below Key Moving Averages', true],
    ['TSM retreats over 4% as stock trades below key moving averages and chip export restrictions weigh', false], ['Nvidia Shares Rise 2.1% Above Key Averages as Blackwell Orders Jump', false]]) {
    assert.equal(src.priceOnly(t), p, '봇: ' + t); assert.equal(f.priceOnly(t), p, '화면: ' + t);
  }
  // 축구 승부 예측 기사('파두츠'가 '파두'로 잡혔다) — 받을 때 뺀다 · 경제 '경기 예측'은 아님
  assert.equal(src.SPORTS_RE.test('파두츠 대 BSC 영 보이스 경기 예측·스코어 예측·승리 확률 | 스위스 슈퍼리그'), true);
  assert.equal(src.SPORTS_RE.test('한은, 내년 경기 예측 하향…반도체 수출은 견조'), false);
  assert.equal(appJs.match(/const SPORTS_RE = (\/.+\/);/)[1], String(src.SPORTS_RE), '화면 = 봇 SPORTS_RE');
  // 실제 11/30 LS ELECTRIC +8.13% — 이유가 11/29 '…노려라'였다 → 추천 꼭지·나열보다 오늘 기사
  const at = (s) => T(s + '+09:00');
  const items = [
    { title: '전력망 현대화 투자 본격화에 스마트그리드·전력기기주 동반 강세…CS·일진전기·LS ELECTRIC 노려라', pubMs: at('2026-11-30T13:19:00'), sentiment: { tone: 'pos' } },
    { title: 'LS ELECTRIC 아모텍 기세등등…초전도체 관련주에 수급 집중', pubMs: at('2026-11-30T11:02:00'), sentiment: { tone: 'neutral' } },
    { title: 'AI 데이터센터 전력망 투자 확대…LS ELECTRIC·HD현대일렉트릭 노려라', pubMs: at('2026-11-29T17:55:00'), sentiment: { tone: 'pos' } },
  ];
  for (const g of [src.pickReasonNews, f.pickReasonNews]) assert.equal(g(items, 8.13, '20261130', kstYmd, ['LS ELECTRIC']).title, 'LS ELECTRIC 아모텍 기세등등…초전도체 관련주에 수급 집중');
  // AI '뚜렷한 재료 없이 … 동조' — 지수와 같은 방향으로 3%p 넘게 더 움직였으면 시장 흐름과 폭으로(11/30 샌즈랩 +10.21%, 코스닥 +3.89%)
  const idx = [{ symbol: '^KQ11', changePct: 3.89 }, { symbol: '^KS11', changePct: 6.21 }];
  const cell = (pct, h, exch = 'KOSDAQ') => {
    ctx.state.analysis.S = { headline: h, at: Date.now() }; ctx.state.news.S = { items: [] };
    const x = { code: 'S', name: '샌즈랩', market: 'KR', exch, ok: true, changePct: pct, asOf: new Date().toISOString() };
    return f.whyCell(x, f.vsMarket(x, idx));
  };
  const NC = '코스닥 강세 속 샌즈랩, 뚜렷한 재료 없이 시장 흐름에 동조하며 상승';
  assert.ok(cell(10.21, NC).includes('코스닥 +3.89%보다 6.32%p 더 상승 — 종목만의 이유 기사 없음(AI도 뚜렷한 재료 못 찾음)') && !cell(10.21, NC).includes(NC), cell(10.21, NC));
  assert.ok(cell(6.5, NC).includes(NC), '3%p 안쪽이면 AI 진단 그대로: ' + cell(6.5, NC));
  assert.ok(cell(2.5, '코스피 급등에 동조했으나 뚜렷한 재료 없이 상승폭 제한', 'KOSPI').includes('뚜렷한 재료 없이 상승폭 제한'), '시장보다 덜 움직였으면 그대로');
  assert.ok(cell(10.21, '딥페이크 탐지 수요 확대 기대감에 급등').includes('딥페이크 탐지 수요 확대 기대감에 급등'), '원인을 말한 진단은 그대로');
  assert.ok(cell(10.21, '반도체 업황 기대감에 코스닥 강세와 동반 급등').includes('반도체 업황 기대감에 코스닥 강세와 동반 급등'), "'재료 없이'가 아니면 그대로");
  assert.ok(cell(10.21, '뚜렷한 재료 없이 급등').includes('뚜렷한 재료 없이 급등'), "'동조'를 말하지 않으면 그대로");
  // 출처 — 구글 뉴스가 주소를 줄 때는 이름처럼
  const sn = vm.runInNewContext(appJs.match(/const srcName = .+;/)[0] + '; srcName', {});
  assert.deepEqual(['https://www.2news.co.kr/', 'www.thecommoditiesnews.com', '핀포인트뉴스', '', null].map(sn), ['2news.co.kr', 'thecommoditiesnews.com', '핀포인트뉴스', '', '']);
  assert.ok(appJs.includes('esc(srcName(it.source))') && appJs.includes('esc(srcName(top.source))') && appJs.includes('esc(srcName(r.src))'), '뉴스 목록·지수 근거·큰 소식 출처');
});
await test("아침 흐름 칸(128차): 고가 시각·평소 거래량(오늘 지금까지 ÷ 최근 20거래일 하루 평균) · 평소 하루치의 절반 넘게 거래한 종목은 줄을 옅은 노랑(접지 않음·개수·진한 등락 글씨) · 휴대폰은 시가 대비 뺌 · 봇 — 고가 시각 잇기(개장 15분·마감 뒤·개장 전)·거래량 평균(오늘 봉 뺌·10일·지수 안 씀)·정규 회차와 아침 1분 둘 다", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const am = appJs.slice(appJs.indexOf('// ---------- 아침 흐름(122차)'), appJs.indexOf('function renderBoard('));
  const ctx = { state: { amAll: false, hist: { 440110: { vol20: 1290000 }, '056080': { vol20: 1000000 }, '005930': { vol20: 20000000 } } }, lastTimeOf: () => '' };
  const f = vm.runInNewContext(`${top}${a}${b}${am}; ({ amHtml })`, ctx);
  const at = (s) => T(s + '+09:00');
  const kr = (code, name, extra) => ({ ok: true, code, name, market: 'KR', currency: 'KRW', marketStatus: 'OPEN', asOf: '2026-11-30T09:20:11+09:00', ...extra });
  const G = (list) => [{ g: { key: 'KR' }, list }];
  // 실제 11/30 09:20 꼴 — 파두 51%·유진로봇 87%(아래쪽이지만 접지 않음)·삼성전자 20% · 거래량 평균을 모르는 종목은 —
  const L = [
    kr('440110', '파두', { changePct: 12.09, price: 32450, open: 29600, high: 32800, volume: 658000, hiAt: at('2026-11-30T09:20:00') }),
    ...['A1', 'A2', 'A3', 'A4', 'A5'].map((c, i) => kr(c, '가' + i, { changePct: 7 - i, price: 1000, open: 990, high: 1000, volume: 10 })),
    kr('005930', '삼성전자', { changePct: 1.5, price: 182000, open: 180000, high: 183000, volume: 4000000, hiAt: at('2026-11-30T09:03:00') }),
    kr('056080', '유진로봇', { changePct: 1.1, price: 10140, open: 10620, high: 10940, volume: 870000, hiAt: at('2026-11-30T09:01:00') }),
  ];
  const pc = f.amHtml(G(L), at('2026-11-30T09:21:00'), false);
  assert.ok(pc.includes('<th>지금</th><th>시가 대비</th><th>고가 대비</th><th>고가 시각</th><th>평소 거래량</th>') && pc.includes('<col class="c-nm"><col><col><col><col><col>'), pc.slice(0, 700));
  assert.ok(pc.includes('<tr data-code="440110" class="hot"><td class="nm">파두</td><td class="pc up-c">+12.09%</td><td class="up-c">+9.6%</td><td class="dim">-1.1%</td><td class="dim">09:20</td><td class="vr"><b>51%</b></td></tr>'), '거래가 몰린 종목: ' + pc);
  assert.ok(pc.includes('<td class="nm">삼성전자</td><td class="pc up-c">+1.50%</td><td class="up-c">+1.1%</td><td class="dim">-0.5%</td><td class="dim">09:03</td><td class="vr">20%</td></tr>'), '삼성전자 20%');
  assert.ok(pc.includes('<td class="nm">가0</td><td class="pc up-c">+7.00%</td><td class="up-c">+1.0%</td><td class="dim">고가</td><td class="dim">—</td><td class="vr"><span class="dim">—</span></td>'), '고가 시각·평균을 모르면 —');
  assert.ok(pc.includes('<span class="am-key"><i class="am-swatch"></i>거래가 몰린 종목 2개</span> — 거래량이 벌써 평소 하루치의 절반을 넘음(오르내림 예측 아님)'), '개수·기준');
  // 휴대폰 — 시가 대비 뺌 · 5줄 · 아래쪽의 거래가 몰린 종목(유진로봇)은 접지 않음
  const mo = f.amHtml(G(L), at('2026-11-30T09:21:00'), true);
  assert.ok(mo.includes('<th>지금</th><th>고가 대비</th><th>고가 시각</th><th>평소 거래량</th>') && mo.includes('<col style="width:26%">') && !mo.includes('시가 대비</th>'), mo.slice(0, 700));
  assert.ok(mo.includes('<tr data-code="056080" class="hot"><td class="nm">유진로봇</td><td class="pc up-c">+1.10%</td><td class="dim">-7.3%</td><td class="dim">09:01</td><td class="vr"><b>87%</b></td></tr>'), mo);
  assert.equal((mo.match(/class="more"/g) || []).length, 2, '가4·삼성전자만 접음');
  assert.match(mo, /data-am="all">2종목 더 보기/);
  // 거래가 몰린 종목이 없으면 '없음' · 9시 전(프리마켓) 표는 그대로
  ctx.state.hist = {};
  const none = f.amHtml(G(L), at('2026-11-30T09:21:00'), false);
  assert.ok(none.includes('거래가 몰린 종목 없음') && !none.includes('class="hot"'), '없음');
  const pre = f.amHtml(G([kr('278470', '에이피알', { marketStatus: 'PREOPEN', changePct: 0, price: 298500, over: { tradingSessionType: 'PRE_MARKET', overMarketStatus: 'OPEN', overPrice: '328,500', fluctuationsRatio: '10.05', accumulatedTradingVolumeRaw: '86000', localTradedAt: '2026-11-30T08:31:02+09:00' } })]), at('2026-11-30T08:32:00'), false);
  assert.ok(pre.includes('<th>프리 등락</th><th class="c-px">프리 가격</th><th>거래량</th>') && !pre.includes('am-note') && !pre.includes('고가 시각'), '프리마켓 표는 그대로');
  // 색 — 밝은·어두운 화면 둘 다 · 노랑 위 등락 글씨는 진한 빨강·파랑
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8');
  assert.equal((css.match(/--hot-bg:/g) || []).length, 3, '밝은 · 어두운(고른 것) · 어두운(기기 설정)');
  assert.ok(css.includes('.am-t tr.hot td { background: var(--hot-bg); }') && css.includes('.am-t tr.hot .up-c { color: var(--up-deep); }') && css.includes('.am-t tr.hot .down-c { color: var(--down-deep); }'));
  // 봇 — 평소 거래량: 오늘 봉 빼고 최근 20거래일 평균 · 10일 넘을 때만 · 지수는 안 씀
  const D = Array.from({ length: 25 }, (_, i) => T('2026-11-01T00:00:00Z') + i * 864e5);
  const V = D.map((_, i) => (i + 1) * 1000);
  assert.equal(src.vol20Of(D, V, 'KR', T('2026-11-25T12:00:00+09:00')), 14500, '오늘(11/25) 봉 빼고 11/5~11/24');
  assert.equal(src.vol20Of(D, V, 'KR', T('2026-11-26T12:00:00+09:00')), 15500, '다음 날엔 11/25도');
  assert.equal(src.vol20Of(D, V.map((v, i) => (i < 16 ? null : v)), 'KR', T('2026-11-26T12:00:00+09:00')), null, '거래량 있는 날 9일 — 없음');
  const chart = () => ({ chart: { result: [{ meta: {}, timestamp: D.map((d) => d / 1000), indicators: { quote: [{ close: D.map((_, i) => 100 + i), volume: V }] } }] } });
  NET.routes = [{ re: /query1\.finance\.yahoo\.com\/v8\/finance\/chart\//, fn: () => json(chart()) }];
  const hUs = await src.getHistory({ code: 'AAPL', market: 'US' }), hIx = await src.getHistory({ code: '^KS11', market: 'INDEX' }, '1y');
  NET.routes = [];
  assert.ok(hUs && hUs.vol20 > 0 && hUs.closes.length === 25, '종목은 vol20: ' + JSON.stringify(hUs && hUs.vol20));
  assert.ok(hIx && !('vol20' in hIx), '지수는 안 씀');
  // 봇 — 고가 시각
  const q = (high, status, asOf, extra) => ({ ok: true, code: '440110', market: 'KR', high, marketStatus: status, asOf, ...extra });
  const P = (x) => ({ quotes: [x] });
  const one = (prev, cur, now) => src.carryHiAt(prev, [cur], at(now))[0].hiAt;
  assert.equal(one(P(q(34500, 'PREOPEN', '2026-11-28T15:30:00+09:00')), q(29800, 'OPEN', '2026-11-30T09:00:30+09:00'), '2026-11-30T09:01:10'), at('2026-11-30T09:00:30'), '개장 직후 첫 장중 값 — 그 체결 시각');
  const H0 = { hiAt: at('2026-11-30T09:00:30') };
  assert.equal(one(P(q(29800, 'OPEN', '2026-11-30T09:00:30+09:00', H0)), q(29800, 'OPEN', '2026-11-30T09:02:05+09:00'), '2026-11-30T09:02:10'), H0.hiAt, '고가 그대로 — 잇기');
  assert.equal(one(P(q(29800, 'OPEN', '2026-11-30T09:00:30+09:00', H0)), q(30400, 'OPEN', '2026-11-30T09:03:02+09:00'), '2026-11-30T09:03:10'), at('2026-11-30T09:03:02'), '고가 바뀜 — 이번 체결 시각');
  assert.equal(one({ quotes: [] }, q(30400, 'OPEN', '2026-11-30T10:20:00+09:00'), '2026-11-30T10:20:10'), undefined, '개장 15분 뒤 처음 본 종목은 모름');
  assert.equal(one(P(q(30400, 'OPEN', '2026-11-30T10:20:00+09:00')), q(30400, 'OPEN', '2026-11-30T10:25:00+09:00'), '2026-11-30T10:25:10'), undefined, '배포 직후(직전에 시각 없음) — 고가가 그대로인 동안 모름');
  assert.equal(one({ quotes: [] }, q(30400, 'OPEN', '2026-11-19T10:05:00+09:00'), '2026-11-19T10:05:10'), at('2026-11-19T10:05:00'), '늦게 여는 날(수능일 10시)도 개장 15분 안');
  const H1 = { hiAt: at('2026-11-30T13:05:00') };
  assert.equal(one(P(q(34500, 'OPEN', '2026-11-30T15:19:00+09:00', H1)), q(34500, 'CLOSE', '2026-11-30T15:30:00+09:00'), '2026-11-30T15:40:00'), H1.hiAt, '마감 뒤 같은 날·같은 고가 — 잇기');
  assert.equal(one(P(q(34500, 'OPEN', '2026-11-30T15:19:00+09:00', H1)), q(35000, 'CLOSE', '2026-11-30T15:30:00+09:00'), '2026-11-30T15:40:00'), undefined, '마감 뒤 고가가 달라짐 — 새로 잡지 않음');
  assert.equal(one(P(q(34500, 'CLOSE', '2026-11-30T15:30:00+09:00', H1)), q(34500, 'PREOPEN', '2026-11-30T15:30:00+09:00'), '2026-12-01T08:10:00'), undefined, '개장 전 — 버림');
  assert.equal(one({ quotes: [] }, q(1, 'PREOPEN', '2026-12-01T08:00:00+09:00', { hiAt: 7 }), '2026-12-01T08:00:10'), undefined, '지난 값은 지움');
  const us = { ok: true, code: 'AAPL', market: 'US', high: 1, marketStatus: 'OPEN', hiAt: 5 };
  assert.equal(src.carryHiAt({ quotes: [] }, [us], at('2026-11-30T23:00:00'))[0].hiAt, 5, '해외 종목은 그대로');
  // 정규 회차는 정규장 뒤 종가 지키기 다음 쓰기 직전에, 아침 1분은 합친 다음에
  const fsrc = fs.readFileSync(new URL('./fetch.mjs', import.meta.url), 'utf8'), bsrc = fs.readFileSync(new URL('./burst.mjs', import.meta.url), 'utf8');
  const i1 = fsrc.indexOf('carryHiAt(prevQuotesFile, quotes, now);'), w1 = fsrc.indexOf("write('quotes.json'");
  assert.ok(i1 > fsrc.lastIndexOf("q.marketStatus = 'CLOSE';") && i1 < w1 && w1 - i1 < 400, '정규 회차');
  const i2 = bsrc.indexOf('carryHiAt(prevQuotes, file.quotes, clock());');
  assert.ok(i2 > bsrc.indexOf('const { file, n } = mergeKrQuotes(prevQuotes, fresh);') && i2 < bsrc.indexOf("writeJsonAtomic(path.join(dataDir, 'quotes.json'), file);"), '아침 1분');
});
await test("뉴스 관련도(129차): 한글 낱말 사이의 띄어쓰기는 다른 말('한국 화장품'은 한국화장품 아님 · '뷰티 스킨케어'는 뷰티스킨 아님 · '한미 반도체'는 한미반도체 아님) · 'SK 하이닉스'·'LG 에너지솔루션'·'LS ELECTRIC'·'삼전·닉스'는 그대로", async () => {
  const kr = (code, name) => ({ code, name, market: 'KR' });
  // 실제 11/24~11/30 제목 — 띄어쓴 일반 낱말(빠짐) · 붙여 쓴 회사 이름(그대로)
  for (const [t, it, w] of [
    ['한국 화장품 산업이 호황을 누리고 있으며, 해외 투자자들이 막대한 자금을 쏟아붓고 있습니다.', kr('123690', '한국화장품'), false],
    ['美 블랙프라이데이 휩쓰는 K뷰티… 아마존 인기 제품 절반이 한국 화장품', kr('123690', '한국화장품'), false],
    ['한국화장품, 3분기 영업이익 흑자 전환', kr('123690', '한국화장품'), true],
    ['2026 여성 뷰티 스킨케어 필수 아이템 추천 가이드', kr('406820', '뷰티스킨'), false],
    ['[주간경제일정] FOMC 금리 결정·한미 반도체 실적·빅테크 어닝 주목', kr('042700', '한미반도체'), false],
    ['한미반도체, 7공장 투자금액 445억원으로 확대', kr('042700', '한미반도체'), true],
    ['SK 하이닉스, HBM4 양산 앞당겨', kr('000660', 'SK하이닉스'), true],
    ['삼전·닉스 폭락…7개월 전으로 돌아간 주가', kr('000660', 'SK하이닉스'), true],
    ['LS ELECTRIC 13만원 진입…3분기 영업이익 2335억원', kr('010120', 'LS ELECTRIC'), true],
    ['LG 에너지솔루션, ESS 수주', kr('373220', 'LG에너지솔루션'), true],
  ]) assert.equal(src.isRelevantNews(t, it), w, t);
});
await test("이유(130차): 지난 거래일의 '[ET특징주]'·'[美특징주]'와 '이름 가격원…' 자동 기사는 오늘 이유 아님(그날 거래를 전한 말 — AI 입력에서도) · 오늘 '[ET특징주]'는 [특징주]처럼 맨 앞 · 봇=화면", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const at = (s) => T(s + '+09:00');
  const it = (title, s, tone = 'pos') => ({ title, pubMs: at(s), sentiment: { tone } });
  // 실제 12/1 — 효성중공업 +2.43%의 이유가 11/30 '[ET특징주]…상승세', 한화솔루션 +3.46%가 11/30 '한화솔루션 2만1600원…3분기 영업흑자 전환'
  for (const g of [src.pickReasonNews, f.pickReasonNews]) {
    assert.equal(g([it('[ET특징주]효성중공업, SK에코플랜트와 AIDC 협업 소식에 상승세', '2026-11-30T13:33:00')], 2.43, '20261201', kst, ['효성중공업']), null, '지난 [ET특징주]');
    assert.equal(g([it('한화솔루션 2만1600원…3분기 영업흑자 전환', '2026-11-30T14:19:00')], 3.46, '20261201', kst, ['한화솔루션']), null, '지난 이름 가격원… 자동 기사');
    assert.equal(g([it('LS ELECTRIC 13만원 진입…3분기 영업이익 2335억원', '2026-11-30T14:18:00')], 4.79, '20261201', kst, ['LS ELECTRIC']), null, '영문 이름·진입');
    // 오늘 것은 그대로 · 오늘 [ET특징주]는 같은 방향 기사보다 먼저
    assert.equal(g([it('한화솔루션 2만2450원…태양광 모듈 판가 상승', '2026-12-01T10:05:00')], 3.46, '20261201', kst, ['한화솔루션']).title, '한화솔루션 2만2450원…태양광 모듈 판가 상승', '오늘 것은 그대로');
    const today = [it('효성중공업, 美 변압기 수주 확대 기대에 강세', '2026-12-01T10:20:00'), it('[ET특징주]효성중공업, 데이터센터 전력 수요에 상승세', '2026-12-01T09:40:00')];
    assert.equal(g(today, 2.43, '20261201', kst, ['효성중공업']).title, '[ET특징주]효성중공업, 데이터센터 전력 수요에 상승세', '오늘 [ET특징주] 먼저');
    // 지난 거래일 사실 기사(그날 시세 말 없음)는 방향이 같으면 그대로(97차)
    assert.equal(g([it('한미반도체, HBM 하이브리드 본더 전용공장 투자 446억원으로 확대', '2026-11-30T13:09:00')], 2.08, '20261201', kst, ['한미반도체']).title, '한미반도체, HBM 하이브리드 본더 전용공장 투자 446억원으로 확대');
  }
  assert.equal(src.PAST_MOVE_RE.test('[美특징주] 테슬라, 합병 기대에 5% 급등'), true, '[美특징주]');
  assert.equal(src.PAST_MOVE_RE.test('[오늘의 특징주] 삼성전기·안랩·삼성전자'), false, '모음은 따로(약한 제목)');
  assert.equal(appJs.match(/const PAST_MOVE_RE = (\/.+\/i);/)[1], String(src.PAST_MOVE_RE), '화면 = 봇');
  // 따로 상장된 '한국화장품제조' 기사는 한국화장품 기사 아님(제대로 된 언급이 함께 있으면 그대로)
  const KC = { code: '123690', name: '한국화장품', market: 'KR' };
  assert.equal(src.isRelevantNews('[특징주] 한국화장품제조, 연말 성수기·한중 FTA 수혜 기대감에 12%대 급등', KC), false);
  assert.equal(src.isRelevantNews('한국화장품, 3분기 흑자 전환…한국화장품제조도 강세', KC), true);
});
await test("시세 안내(131차): 날짜('11월'·'30일'·'12월1일')도 시세 말과 함께면 시세 안내('한화솔루션 11월 30일 2만1700원 마감'·'… 30일 1만4000원에 장 마쳐') · 날짜와 마감만·일정·소식 제목은 아님 · 봇=화면", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(block + '; ({ priceOnly })', {});
  // 실제 12/1 화면(한화솔루션 +3.46%의 이유)·뉴스와 10/20~11/30 제목
  for (const [t, p] of [
    ['한화솔루션 11월 30일 2만1700원 마감', true], ['한국화장품제조 30일 1만4000원에 장 마쳐', true], ['대덕전자, 26일 오전 장중 4.11% 하락', true],
    ['[특징주] 한미반도체 22일 20만원선 밑돌아', true], ['파두 12월1일 3만원 돌파', true],
    ['삼성전기, 12월 2일 자사주 전량 소각 예정', false], ['SK텔레콤, 12월 1일 5G 단독모드 상용화', false], ['삼성전자 12월 3일 실적 발표', false],
    ['삼성전자 12월 3일 마감', false], ['현대차 장 초반 급등', false],
  ]) { assert.equal(src.priceOnly(t), p, '봇: ' + t); assert.equal(f.priceOnly(t), p, '화면: ' + t); }
});
await test("시세 안내·이유(132차): '상승해·마감하며·거래 종료·장중 한때·전 거래일·1천 원·[종목 브리핑]'처럼 시세 말뿐인 제목은 시세 안내(원인·사업 말이 섞이면 아님) · 개별 주식선물 꼭지는 맨 뒤 · 날짜만 붙은 자동 분석 쪽은 뺌 · 자기주식 결과보고서는 정정 공시처럼 맞는 뉴스가 없을 때만 · 봇=화면", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const today = kstYmd(Date.now());
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd };
  const f = vm.runInNewContext(`${block}\n${why}; ({ priceOnly, weakTitle, whyOf })`, ctx);
  // 실제 12/1 화면(삼성전기 +2.84%의 이유)·11/30 급등락 기록(심텍·한화오션의 이유)·10/20~12/1 제목
  for (const [t, p] of [
    ['삼성전기, 94만 1천 원 마감…전 거래일 대비 2.84% 상승', true], ['심텍, 4.3% 상승해 11만1500원 마감', true], ['[종목 브리핑] 한화오션 3.92% 상승해 4만6400원 마감', true],
    ['두산에너빌리티 3.63% 상승 마감하며 48500원 기록', true], ['안랩 3.65% 상승 마감, 18만 4,500원에 거래 종료', true], ['[종목 브리핑] LS ELECTRIC, 13만1600원 마감…8.13% 상승', true],
    ['LG에너지솔루션 31만500원…장중 한때 31만5500원', true], ['파두, 장중 3만4500원…오전 11시 57분 13.47% 상승', true], ['[급등주] 한화오션, +10.80% 상승', true],
    ['삼성전자, 장중 20만원 선 아래로', true], ['안랩 주가 17% 급등…52주 신고가 경신', true], ['현대차 8%대 강세, 26만 8천 원대 거래 중', true],
    ['로보티즈, 31만6000원 출발 뒤 장중 29만9000원까지 하락', true], ['HD건설기계 장중 7만8000원…전일 종가보다 14.6% 하락', true],
    ['[종목 브리핑] 파수AI, 12월 1일 투자자 대상 3분기 IR 개최', false], ['두산에너빌리티, 고양창릉복합발전소 5400억원에 수주', false],
    ['[특징주]HD현대일렉트릭, 외국인 순매수에 4.81% 반등 마감', false], ['한화에어로스페이스 67만8000원…3분기 영업익 4520억원', false],
    ['삼성전자 3분기 실적 발표 전 2% 상승', false], ['LG에너지솔루션 공매도 52% 급증…주가 7.89% 상승', false], ['한화오션, 자기주식 56만975주 취득 완료…239억9998만원 규모', false],
  ]) { assert.equal(src.priceOnly(t), p, '봇: ' + t); assert.equal(f.priceOnly(t), p, '화면: ' + t); }
  // 개별 주식선물 꼭지는 원인이 아니라 맨 뒤(실제 12/1 효성중공업 +4.75%의 이유)
  for (const [t, w] of [
    ["[코스피 지수선물 옵션] 삼성전자·SK하이닉스 선물 동반 상승…효성중공업·HD현대일렉트릭도 '날개'", true], ['[온체인 주식선물] 현대차, 정규장 종가보다 0.81% 웃돈', true],
    ['미국 조선업 재건 수혜 정조준… 삼성중공업·한화오션 주가 날개다', false], ['코스피200 선물 만기 앞두고 변동성 확대', false],
  ]) { assert.equal(src.weakTitle(t), w, '봇: ' + t); assert.equal(f.weakTitle(t), w, '화면: ' + t); }
  // 날짜만 붙은 자동 분석 쪽(주달)은 받을 때 뺀다(10/29 유진로봇 -2.65%의 이유였다)
  for (const t of ['유진로봇 투자분석 2026. 10. 28', 'LS ELECTRIC 투자분석 2026. 10. 30']) assert.equal(src.SPAM_RE.test(t), true, t);
  for (const t of ['[투자분석] 삼성전자, 내년 실적 전망 상향', '삼성전자 투자분석 보고서 발간']) assert.equal(src.SPAM_RE.test(t), false, t);
  // 자기주식 취득·처분 결과보고서는 정정 공시처럼 — 같은 방향 뉴스가 있으면 뉴스, 없으면 결과보고서(실제 12/1 한화오션 +3.88%)
  assert.equal(appJs.match(/const MINOR_DISC_RE = (\/.+\/);/)[1], String(dartm.MINOR_DISC_RE), '화면 = 봇');
  for (const [t, m] of [['자기주식취득결과보고서', true], ['자기주식처분결과보고서', true], ['주요사항보고서(자기주식취득결정)', false], ['임원ㆍ주요주주특정증권등소유상황보고서', false]]) assert.equal(dartm.MINOR_DISC_RE.test(t), m, t);
  const q = { code: 'A', name: '가나', market: 'KR', ok: true, changePct: 3.88, asOf: new Date().toISOString() };
  ctx.state.disc.A = { items: [{ key: true, date: today, tag: '자사주', title: '자기주식취득결과보고서' }] };
  ctx.state.news.A = { items: [{ title: '미국 조선업 재건 수혜 정조준… 가나 주가 날개다', pubMs: Date.now() - 600e3, sentiment: { label: '호재', tone: 'pos' } }] };
  assert.equal(f.whyOf(q).text, '미국 조선업 재건 수혜 정조준… 가나 주가 날개다', '결과보고서보다 같은 방향 뉴스');
  ctx.state.news.A = { items: [] };
  assert.equal(f.whyOf(q).text, '[자사주] 자기주식취득결과보고서', '맞는 뉴스가 없으면 결과보고서');
});
await test("관련 기사(133차): 줄임 이름 — 'SKT'(SK텔레콤, 앞뒤가 영문·숫자면 아님)·하이닉스와 함께인 '삼성'(삼성전자, 계열사 이름이 이어지면 아님)·'HD현대일렉'·'효성重'·'두산에너빌'·'HD현대중' · 큰 소식 관련 종목에도", async () => {
  const K = (code, name) => ({ code, name, market: 'KR' });
  const SKT = K('017670', 'SK텔레콤'), SS = K('005930', '삼성전자');
  // 10/20~12/1 제목(SKT 22건은 효성중공업 뉴스에만, '삼성·SK하이닉스' 36건은 SK하이닉스 뉴스에만 걸렸다)
  for (const [t, it, r] of [
    ['SKT, 효성중공업과 GW급 AIDC 구축', SKT, true], ['효성중공업, SKT와 AI 데이터센터 협력', SKT, true], ['SKT·효성중공업 맞손… GW급 AI 데이터센터 구축 전략적 파트너십 체결', SKT, true],
    ['Microsoft adds Copilot to desktop apps', SKT, false], ['SKTX 상장 추진', SKT, false],
    ['아마존 AI칩 외판에 HBM 새 판…삼성·SK하이닉스 공급권 재격돌', SS, true], ['삼성·하이닉스 주가 급락…증권가 장밋빛 전망 왜?', SS, true],
    ['삼성 vs SK하이닉스: 어떤 AI 메모리 주식이 더 나은가?', SS, true], ['미국, 중국 AI 칩 접근 제한 강화로 삼성 및 SK하이닉스 주가 하락', SS, true],
    ['삼성전기·SK하이닉스, 유리기판 협력', SS, false], ['삼성SDI·SK하이닉스 사외이사 교체', SS, false], ['삼성 갤럭시 신제품 공개', SS, false], ['삼성그룹·SK하이닉스 총수 회동', SS, false],
    ['목표가 낮춰도 주가는 한참 아래…효성중공업·HD현대일렉 저평가론 고개', K('267260', 'HD현대일렉트릭'), true],
    ['효성重·HD건설기계, 결국 파업…포스코도 동투 가나', K('298040', '효성중공업'), true],
    ['HD현대중은 합의했는데…한화오션, 29차례 교섭에도 제자리', K('329180', 'HD현대중공업'), true],
    ['[오늘의 증권가 콜] 삼성SDI, 삼성전자, 현대차, 두산에너빌, 한화솔루션 등', K('034020', '두산에너빌리티'), true],
    ['SKT, 효성중공업과 GW급 AIDC 구축', SS, false], ['삼성·SK하이닉스 공급권 재격돌', K('009150', '삼성전기'), false],
  ]) assert.equal(src.isRelevantNews(t, it), r, `${it.name}: ${t}`);
  // 큰 소식 관련 종목에도(실제 12/1 16:00 '삼성전자·SK하이닉스 HBM 공급권 경쟁'의 관련이 SK하이닉스뿐이었다)
  assert.equal(src.themeMentions('아마존 AI칩 외판에 HBM 새 판…삼성·SK하이닉스 공급권 재격돌', SS), true);
  assert.equal(src.themeMentions('SKT·효성중공업, 초대형 AI 데이터센터 전력망 구축 협력', SKT), true);
  const heads = src.themeHeads([{ ...SS }, K('000660', 'SK하이닉스')], { '000660': { items: [{ title: '아마존 AI칩 외판에 HBM 새 판…삼성·SK하이닉스 공급권 재격돌', pubMs: Date.now() - 3600e3 }] } }, Date.now());
  assert.deepEqual(heads[0].codes, ['000660', '005930'], '기사가 SK하이닉스 뉴스에만 있어도 삼성전자도 관련');
});
await test("이유(134차): 그 거래일이 지난 뒤(다음 날 개장 전·주말)엔 그날 뒤에 나온 기사를 그날 이유로 안 씀 — 급등락 기록·개장 전 '왜 움직였나' · 그날 장 마감 뒤 기사는 그대로 · now 없이 부르면(지난 기록 다시 보기·애프터마켓 이유) 그대로 · 봇=화면", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title, iso, tone = 'pos') => ({ title, pubMs: T(iso), sentiment: { label: tone === 'pos' ? '호재' : '중립', tone } });
  // 실제 11/30 대덕전자 +9.74%: 12/1 07:28 기사가 그날 이유로 남았다
  const next = it('AI 서버가 키운 부품 수요… 삼성전기·심텍·대덕전자에 기회', '2026-12-01T07:28:00+09:00');
  const same = it('대덕전자, AI 기판 수요 급증에 9%대 급등', '2026-11-30T14:10:00+09:00');
  const evening = it('대덕전자, 코스피200 편입 확정 소식에 강세 마감', '2026-11-30T18:30:00+09:00');
  const pre = T('2026-12-01T08:00:00+09:00'), sat = T('2026-11-29T12:00:00+09:00');
  for (const [g, who] of [[src.pickReasonNews, '봇'], [f.pickReasonNews, '화면']]) {
    assert.equal(g([next, same], 9.74, '20261130', kst, ['대덕전자'], pre)?.title, same.title, who + ': 다음 날 개장 전 — 그날 기사');
    assert.equal(g([next], 9.74, '20261130', kst, ['대덕전자'], pre), null, who + ': 다음 날 기사뿐이면 없음');
    assert.equal(g([next, evening], 9.74, '20261130', kst, ['대덕전자'], pre)?.title, evening.title, who + ': 그날 장 마감 뒤 기사는 그대로');
    assert.equal(g([next], 9.74, '20261201', kst, ['대덕전자'], pre)?.title, next.title, who + ': 그 날이 거래일이면 그대로');
    assert.equal(g([next], 9.74, '20261130', kst, ['대덕전자'])?.title, next.title, who + ': now 없이(지난 기록 다시 보기)');
    assert.equal(g([next], 9.74, '', kst, ['대덕전자'], pre)?.title, next.title, who + ': 날짜 없이(애프터마켓 이유)');
    // 주말: 금요일(11/27) 기록에 토요일 기사는 아님(실제 한화솔루션 +8.32%)
    assert.equal(g([it('탠덤셀에 2.1조원 쏟는다…한화솔루션, 기술 투자와 재무 부담 사이', '2026-11-29T10:46:00+09:00', 'neutral')], 8.32, '20261127', kst, ['한화솔루션'], sat), null, who + ': 주말');
  }
  // 화면 '왜 움직였나': 시세가 지난 거래일(이틀 전) 것이면 오늘 나온 기사는 그날 이유가 아님(개장 전 화면)
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd: kst };
  const w = vm.runInNewContext(`${block}\n${why}; ({ whyOf })`, ctx);
  ctx.state.news.A = { items: [{ title: '가나, 대규모 수주 소식에 급등', pubMs: Date.now(), sentiment: { label: '호재', tone: 'pos' } }] };
  assert.equal(w.whyOf({ code: 'A', name: '가나', market: 'KR', ok: true, changePct: 5, asOf: new Date(Date.now() - 2 * 864e5).toISOString() }), null, '화면 — 지난 거래일 움직임에 오늘 기사 아님');
  assert.equal(w.whyOf({ code: 'A', name: '가나', market: 'KR', ok: true, changePct: 5, asOf: new Date().toISOString() })?.text, '가나, 대규모 수주 소식에 급등', '화면 — 오늘 움직임엔 오늘 기사');
  // 봇 급등락 기록: 시세는 10/15 것, 지금은 다음 날 개장 전 — 그 뒤에 나온 기사는 10/15 이유가 아니다(같은 기사도 10/15 장중이면 이유)
  const news = (m, u) => text(`<?xml version="1.0"?><rss><channel><item><title>${queryName(u)}, 대규모 수주 소식에 급등 - 테스트일보</title><link>https://news.example.com/n</link><pubDate>${PUB10}</pubDate><source url="https://news.example.com">테스트일보</source></item></channel></rss>`);
  const r1 = workspace(), r2 = workspace();
  await pipeline(r1, { gemini: () => text('upstream error', 500), krAt: NOW_KR, news });
  assert.equal(read(r1, 'moves.json')['005930'][0].s, 'news', '그날 장중엔 기사');
  await pipeline(r2, { gemini: () => text('upstream error', 500), krAt: NOW_KR, news }, T('2026-10-16T07:30:00+09:00'));
  assert.notEqual(read(r2, 'moves.json')['005930'][0].s, 'news', '다음 날 개장 전 — 그 뒤 기사는 그날 이유 아님');
});
await test("이유 방향(135차): '반등 열쇠·조건·가능성·기대·여부·시도·신호·불씨'처럼 전망으로 쓴 반등은 오름 말이 아님 — 오른 날의 이유로 앞세우지 않음 · 실제 반등('저가 매수세에 반등'·'반등에 성공'·'반등세')은 그대로 · 봇=화면", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const at = (h) => T(`2026-12-02T${String(h).padStart(2, '0')}:00:00+09:00`);
  const it = (title, h, tone = 'neutral') => ({ title, pubMs: at(h), sentiment: { label: { pos: '호재', neg: '악재', neutral: '중립' }[tone], tone } });
  for (const [g, who] of [[src.pickReasonNews, '봇'], [f.pickReasonNews, '화면']]) {
    // 실제 12/2 LG생활건강 +2.49%: 부진 분석 글(악재)이 '반등' 때문에 같은 방향 이유가 됐다
    const lg = it('“음료·치약 팔아 번 돈, 화장품 부진으로 녹아내렸다…LG생활건강, 반등 열쇠는 ‘북미·수익성’ 검증”', 10, 'neg');
    assert.equal(g([lg], 2.49, '20261202', kst, ['LG생활건강']), null, who + ': 오른 날의 부진 분석 글은 이유 아님');
    // 전망 글(방향 모름)보다 실제로 오른 기사 먼저
    const spec = it('현대차, 전기차 세액공제 추진에 내수 반등 기대-다올證', 11), real = it('현대차, 美 관세 인하 소식에 4% 상승', 9);
    assert.equal(g([spec, real], 4, '20261202', kst, ['현대차'])?.title, real.title, who + ': 전망 글보다 오른 기사');
    for (const t of ['삼성전자, 저가 매수세 유입에 반등', 'SK하이닉스, 사흘 만에 반등에 성공', '파두, 대규모 수주에 반등세']) {
      assert.equal(g([it(t, 10)], 3, '20261202', kst, ['삼성전자', 'SK하이닉스', '파두'])?.title, t, who + ': 실제 반등 — ' + t);
      assert.equal(g([it(t, 10)], -3, '20261202', kst, ['삼성전자', 'SK하이닉스', '파두']), null, who + ': 내린 날엔 아님 — ' + t);
    }
    // 내림 말과 함께인 전망 반등은 내림('…4만빌리티 무너졌다…반등 여부 촉각')
    assert.equal(g([it("두산에너빌리티 주가, 장중 4만빌리티 무너졌다…반등 여부 '촉각'", 10)], 3, '20261202', kst, ['두산에너빌리티']), null, who + ': 내림 기사는 오른 날 이유 아님');
  }
});
await test("이유 고르기(136차): 물음표 없이 '…이유는·까닭은·배경은·비결은·원인은'으로 끝나는 제목도 '…이유는?'처럼 맨 뒤 — 시장보다 더 움직였으면 시장 흐름 · 원인이 뒤에 오는 제목은 그대로 · 봇=화면", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ weakTitle, pickReasonNews })`, {});
  // 실제 12/2 LS ELECTRIC +8.49%·11/3 SK텔레콤 -2.11%의 이유였던 제목과 10/20~12/1 제목
  for (const [t, w] of [
    ['트럼프 가족 AI 데이터센터 투자 확대…LS ELECTRIC·HD현대일렉트릭 주목 받은 이유는', true], ['"고객 손실부터 떠안았다"…SK텔레콤이 신뢰 회복한 비결은', true],
    ['SK하이닉스, 자사주 일일 매수 주문량 2배 대폭 늘린 까닭은', true], ['삼성전자·SK하이닉스 프리마켓 주가 2%대 강세 배경은', true],
    ['“어닝쇼크 맞은 한화에어로스페이스…‘내년 실적엔 문제 없다’ 자신하는 이유”', true], ['방산 선도주 한화에어로스페이스 12% 폭락한 이유', true],
    ['삼성전자, 3분기 호실적 이유는 HBM 판매 확대', false], ['SK하이닉스, 美 빅테크 수주에 급등…배경엔 HBM4 공급 계약', false], ['LG전자, 이유 있는 반등…가전 흑자 지켜', false],
  ]) { assert.equal(src.weakTitle(t), w, '봇: ' + t); assert.equal(f.weakTitle(t), w, '화면: ' + t); }
  // 같은 방향 기사 중에선 원인을 말하는 기사가 먼저
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title, h, tone = 'pos') => ({ title, pubMs: T(`2026-12-02T${String(h).padStart(2, '0')}:00:00+09:00`), sentiment: { label: '호재', tone } });
  const tease = it('트럼프 가족 AI 데이터센터 투자 확대…LS ELECTRIC·HD현대일렉트릭 주목 받은 이유는', 11), cause = it('LS ELECTRIC, 북미 변압기 수주 확대에 강세', 9);
  for (const g of [src.pickReasonNews, f.pickReasonNews]) assert.equal(g([tease, cause], 8.49, '20261202', kst, ['LS ELECTRIC'])?.title, cause.title);
});
await test("이유(138차): 지난 날의 약한 글(나열·전망·물음·칼럼·추천 꼭지·매매 정리)은 오늘 이유 아님 · 장 마감 뒤 나온 증권사 리포트 요약은 그대로 · 오늘 나온 약한 글은 그대로(맨 뒤) · 봇=화면", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title, iso, tone = 'pos') => ({ title, pubMs: T(iso), sentiment: { label: tone === 'pos' ? '호재' : '중립', tone } });
  for (const [g, who] of [[src.pickReasonNews, '봇'], [f.pickReasonNews, '화면']]) {
    // 실제 급등락 기록의 이유였던 지난 날 약한 글
    for (const [t, iso, pct, day, name] of [
      ['AI 데이터센터 투자 확대에 이수페타시스 수주 급증…삼성전기·대덕전자 눈여겨 봐라', '2026-11-29T10:00:00+09:00', 9.74, '20261130', '대덕전자'],
      ["[코스피 지수선물 옵션] 삼성전자·SK하이닉스 선물 동반 상승…효성중공업·HD현대일렉트릭도 '날개'", '2026-12-01T16:51:00+09:00', 7.91, '20261202', '효성중공업'],
      ['한화에어로스페이스 주가 전망: ₩729,500 지지선이 무너지지 않는 한 횡보세 예상', '2026-11-03T09:00:00+09:00', 2.5, '20261104', '한화에어로스페이스'],
    ]) assert.equal(g([it(t, iso)], pct, day, kst, [name]), null, `${who}: ${t}`);
    // 장 마감 뒤 나온 리포트 요약은 다음 날 이유로 그대로(실제 12/1 19:43 → 12/2 LS ELECTRIC +7%)
    const rep = it("[리포트 브리핑]LS ELECTRIC, 'AI 논쟁에 따른 조정, 부득이한 측면 있으나 과도' 목표가 215,000원 - LS증권", '2026-12-01T19:43:00+09:00', 'neutral');
    assert.equal(g([rep], 7.15, '20261202', kst, ['LS ELECTRIC'])?.title, rep.title, who + ': 리포트 요약은 그대로');
    // 오늘 나온 약한 글은 그대로(맨 뒤) — 다른 게 없으면 그것
    const today = it('AI 데이터센터 전력망 투자 확대…LS ELECTRIC·HD현대일렉트릭 노려라', '2026-12-02T08:00:00+09:00');
    assert.equal(g([today], 7.15, '20261202', kst, ['LS ELECTRIC'])?.title, today.title, who + ': 오늘 약한 글은 그대로');
  }
});
await test("지수 수급(139차): 개장 전(동시호가)엔 오늘 수급이 아직 0이라 지난 장 확정치를 그대로('12/3 기준') · 개장 전이어도 숫자가 있으면 오늘 값 · 장중엔 오늘 값 · 지난 값이 없으면 받은 그대로", async () => {
  const root = workspace();
  const PRE = T('2026-10-15T23:40:00Z'); // 10/16(금) 08:40 KST — 동시호가
  const zeros = { bizdate: '20261016', personalValue: '0', foreignValue: '0', institutionalValue: '0' };
  const flow = (r) => read(r, 'market.json').briefs[0].flow;
  await pipeline(root, {}); // 10/15 장중 — 외국인 -800억
  assert.equal(flow(root).date, '20261015');
  await pipeline(root, { idxStatus: 'PREOPEN', idxTrend: zeros }, PRE);
  assert.deepEqual(flow(root), { date: '20261015', personal: 1000, foreign: -800, institution: -200 }, '개장 전 — 지난 장 확정치');
  await pipeline(root, { idxStatus: 'PREOPEN', idxTrend: zeros }, PRE + 10 * MIN);
  assert.equal(flow(root).date, '20261015', '다음 회차에도 그대로');
  await pipeline(root, { idxStatus: 'PREOPEN', idxTrend: { bizdate: '20261016', personalValue: '+5', foreignValue: '-3', institutionalValue: '-2' } }, PRE + 15 * MIN);
  assert.equal(flow(root).date, '20261016', '개장 전이어도 숫자가 있으면 오늘 값');
  await pipeline(root, { idxTrend: { bizdate: '20261016', personalValue: '+50', foreignValue: '-30', institutionalValue: '-20' } }, T('2026-10-16T00:10:00Z'));
  assert.deepEqual(flow(root), { date: '20261016', personal: 50, foreign: -30, institution: -20 }, '장중엔 오늘 값');
  const r2 = workspace();
  await pipeline(r2, { idxStatus: 'PREOPEN', idxTrend: zeros }, PRE);
  assert.deepEqual(flow(r2), { date: '20261016', personal: 0, foreign: 0, institution: 0 }, '지난 값이 없으면 받은 그대로');
  // 지난 날 '…강세…3.01%' 자동 기사는 오늘 이유 아님(실제 12/3 로보티즈 +2.03%) · 그날 기사면 그대로 · 화면 = 봇
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  assert.equal(appJs.match(/const PAST_MOVE_RE = (\/.+\/i);/)[1], String(src.PAST_MOVE_RE), '화면 = 봇');
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = { title: '로보티즈, 증권사 목표가 상향에 강세…3.01%', pubMs: T('2026-12-02T09:37:00+09:00'), sentiment: { label: '호재', tone: 'pos' } };
  assert.equal(src.pickReasonNews([it], 2.03, '20261203', kst, ['로보티즈']), null, '지난 날 기사');
  assert.equal(src.pickReasonNews([it], 3.01, '20261202', kst, ['로보티즈'])?.title, it.title, '그날 기사는 그대로');
  assert.equal(src.PAST_MOVE_RE.test("삼성E&A 'AI와 모듈러가 체급이 다른 EPC를 만들다' 증권사 발표에 강세…4.87%"), true);
  assert.equal(src.PAST_MOVE_RE.test('로보티즈, 증권사 목표가 상향…협동로봇 수주 기대'), false);
});
await test("시세 안내(140차): '3.25퍼센트'는 '3.25%'처럼('…565,000원 3.25퍼센트 하락'·'…12월 3일 장중 1,015,000원 2.01퍼센트 상승') · '7거래일째'도 시세 말 · 원인·매매 말이 섞이면 아님 · 지난 '…퍼센트 상승' 기사는 그날 거래 말 · 봇=화면", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ priceOnly })`, {});
  // 실제 12/4 09:02 화면(레인보우로보틱스 -3.86%·파수AI +13.50%의 이유)·10/20~12/4 제목
  for (const [t, p] of [
    ['레인보우로보틱스 주가, 565,000원 3.25퍼센트 하락', true], ['삼성전기 주가, 12월 3일 장중 1,015,000원 2.01퍼센트 상승', true],
    ['한미반도체 주가, 12월 3일 애프터마켓 182,700원 3.51퍼센트 상승', true], ['파수AI, 3일 8520원 마감…7거래일째 상승', true],
    ['[종목 브리핑] LIG디펜스앤에어로스페이스 6거래일째 상승', true],
    ['LIG D&A, 방사청 추가 제재에 9.78% 급락…5거래일째 내리막', false], ['HD현대중공업 3일 4.21% 상승 마감…외국인은 3거래일째 매도', false],
    ['삼성전자·SK하이닉스 나란히 4거래일째 상승', false], ['삼성전기, 엔비디아 기판 공급에 3퍼센트 넘게 올라…AI 수요 기대', false],
  ]) { assert.equal(src.priceOnly(t), p, '봇: ' + t); assert.equal(f.priceOnly(t), p, '화면: ' + t); }
  assert.equal(appJs.match(/const PAST_MOVE_RE = (\/.+\/i);/)[1], String(src.PAST_MOVE_RE), '화면 = 봇');
  assert.equal(src.PAST_MOVE_RE.test('삼성전기 2.01퍼센트 상승…엔비디아 협력 기대'), true, '지난 날 퍼센트 기사');
});
await test("간밤 미국(141차): 국내 평일 06:10~10:00(늦게 여는 날은 그만큼)에만 업종 대표 ETF 등락·'뉴욕증시 마감' 기사를 받아 overnight.json · 그 밖엔 안 받음 · 내용이 같으면 다시 안 씀 · 지문 목록에 · 화면은 오늘 받은 것만 아침에, 크게 움직인 순 · ±3% 굵게 · 내 종목은 지금 보유한 것만(누르면 카드로) · 5줄 뒤 더 보기 · 기사", async () => {
  const at = (s) => T(s + '+09:00');
  assert.deepEqual(['2026-12-04T06:09', '2026-12-04T06:10', '2026-12-04T09:59', '2026-12-04T10:00', '2026-12-05T07:00', '2026-11-19T10:59', '2026-11-19T11:00'].map((s) => src.overnightDue(at(s + ':00'))),
    [false, true, true, false, false, true, false], '06:10~10:00 · 토요일 아님 · 수능일 11시까지');
  assert.ok(util.MANIFEST_FILES.includes('overnight.json'), '지문 목록');
  // 봇 — 아침 회차(10/16 금 07:30)
  const MORN = T('2026-10-15T22:30:00Z'), PCT = { CIBR: 9.6, 'BTC-USD': 0.23, SOXX: 1.1, GRID: -0.8 };
  // 비트코인은 1시간 봉으로 24시간 전과 비교(142차) — 야후 '전날 종가'(그날 0시 UTC 값)로는 +0.23%, 24시간 전 100,000 → 지금 87,000이면 -13%
  const h1 = Math.floor(Date.now() / 1000), BTC1H = { chart: { result: [{ meta: { regularMarketPrice: 87000, chartPreviousClose: 86800, currency: 'USD', shortName: 'BTC-USD' },
    timestamp: Array.from({ length: 30 }, (_, i) => h1 - (29 - i) * 3600), indicators: { quote: [{ close: Array.from({ length: 30 }, (_, i) => (i <= 5 ? 100000 : 87000)) }] } }] } };
  const yahooNx = (m, u) => {
    const sym = decodeURIComponent(m[1]);
    if (/interval=5m/.test(u)) return json({ chart: { result: [{ meta: {}, timestamp: [], indicators: { quote: [{ close: [] }] } }] } });
    return json(sym === 'BTC-USD' && /interval=1h/.test(u) ? BTC1H : yahooChart(sym, PCT[sym]));
  };
  const root = workspace();
  await pipeline(root, { usPct: PCT, yahoo: yahooNx }, MORN);
  const nx = read(root, 'overnight.json');
  assert.equal(nx.sectors.length, src.US_SECTORS.length, '업종 모두');
  const cy = nx.sectors.find((s) => s.etf === 'CIBR');
  assert.equal(cy.pct, 9.6);
  assert.deepEqual(cy.codes, ['053800', '042510', '411080', '150900']);
  assert.deepEqual([nx.sectors.find((s) => s.etf === 'BTC-USD').pct, nx.sectors.find((s) => s.etf === 'BTC-USD').sub], [-13, '24시간'], '비트코인은 24시간 등락');
  assert.equal(nx.sectors.find((s) => s.etf === 'CIBR').sub, undefined);
  assert.ok(/^\d{8}$/.test(nx.session), '미국 날짜');
  assert.ok(nx.news.length >= 1 && nx.news.every((n) => n.t && n.link && n.src && Number.isFinite(n.ms)), "'뉴욕증시 마감' 기사");
  assert.equal(nx.at, MORN);
  await pipeline(root, { usPct: PCT, yahoo: yahooNx }, MORN + 10 * MIN);
  assert.equal(read(root, 'overnight.json').at, MORN, '내용이 같으면 다시 안 씀');
  PCT.CIBR = 9.9;
  await pipeline(root, { usPct: PCT, yahoo: yahooNx }, MORN + 20 * MIN);
  assert.equal(read(root, 'overnight.json').at, MORN + 20 * MIN, '바뀌면 다시 씀');
  const r2 = workspace();
  await pipeline(r2, { usPct: PCT }); // 10/15 12:00 — 아침이 아니면 안 받음
  assert.throws(() => read(r2, 'overnight.json'), '아침이 아니면 파일 없음');
  // 화면
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const nxs = appJs.slice(appJs.indexOf('// ---------- 간밤 미국(141차)'), appJs.indexOf('function renderBoard('));
  const lk = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const ctx = { state: { nxAll: false, data: { quotes: [{ code: '053800', name: '안랩' }, { code: '042510', name: '라온시큐어' }, { code: '010120', name: 'LS ELECTRIC' }, { code: '005930', name: '삼성전자' }] } }, lastTimeOf: () => '', location: { href: 'https://rok-ljm.github.io/RealTime_StockNews/' }, URL };
  const npo = appJs.slice(appJs.indexOf('function nxtPreOf('), appJs.indexOf('function extRow(')); // 개장 전 넥스트레이드 프리마켓(179차 — 내 종목 오늘 등락)
  const f = vm.runInNewContext(`${top}${lk}${a}${b}${npo}${nxs}; ({ overnightHtml })`, ctx);
  const D = { at: at('2026-12-04T06:40:00'), session: '20261203', sectors: [
    { name: '반도체', etf: 'SOXX', pct: 1.1, codes: ['005930', '000660'] }, { name: '사이버보안', etf: 'CIBR', pct: 9.6, codes: ['053800', '042510', '411080', '150900'] },
    { name: '비트코인', etf: 'BTC-USD', sub: '24시간', pct: -13, codes: [] }, { name: '전력망', etf: 'GRID', pct: -0.8, codes: ['010120'] }, { name: '원전', etf: 'NLR', pct: 0.4, codes: ['034020'] },
    { name: '태양광', etf: 'TAN', pct: 1.6, codes: [] }, { name: '로봇', etf: 'BOTZ', pct: -1.2, codes: [] }],
    news: [{ t: 'AI가 암호체계까지 뚫는다? 뉴욕증시 뒤흔든 보안 위협…안랩·드림시큐리티 주목', link: 'https://news.example.com/x', src: '핀포인트뉴스', ms: at('2026-12-04T06:54:00') }] };
  const h = f.overnightHtml(D, at('2026-12-04T07:30:00'), false);
  const names = [...h.matchAll(/<td class="sec">([^<]+)</g)].map((m) => m[1]);
  assert.deepEqual(names, ['비트코인', '사이버보안', '태양광', '로봇', '반도체', '전력망', '원전'], '크게 움직인 순');
  assert.ok(/12\/3\(목\) 마감/.test(h), '미국 날짜·요일');
  assert.ok(h.includes('<b>+9.6%</b>') && h.includes('<b>−13.0%</b>') && !h.includes('<b>+1.6%</b>'), '±3% 넘으면 굵게');
  assert.ok(h.includes('<small>BTC-USD · 24시간</small>') && h.includes('<small>CIBR</small>'), '비트코인은 24시간이라고');
  assert.ok(h.includes('data-code="053800">안랩') && h.includes('data-code="042510">라온시큐어') && !h.includes('data-code="411080"'), '내 종목은 지금 보유한 것만 · 누르면 카드로');
  assert.ok(/data-code="053800">안랩<\/button><span class="dim">&nbsp;·<\/span><\/span> <span class="nx-one"><button type="button" class="th-code" data-code="042510">라온시큐어<\/button><\/span>/.test(h), '가운뎃점은 앞 덩이 안에 · 덩이 사이는 띄움 · 마지막 덩이엔 없음(195차 — 줄 앞에 혼자 오지 않게)');
  assert.equal((h.match(/<tr class="more">/g) || []).length, 2, 'PC 5줄 뒤 더 보기');
  assert.ok(h.includes('data-nx="all">2업종 더 보기'));
  assert.ok(h.includes('href="https://news.example.com/x"') && h.includes('핀포인트뉴스'), '간밤 기사');
  // 내 종목 오늘 등락(179차 — 시안 A '이름 옆'): 정규장 오늘 등락 · 개장 전엔 넥스트레이드 프리마켓(오늘 체결된 것만) · 첫 체결 전·'장 마감' 상태·지난 시세는 비움
  assert.ok(h.includes('<th>내 종목 · 오늘</th>') && !h.includes('nx-td'), '머리글 · 시세를 모르면 숫자 없음');
  assert.ok(h.includes('옆 숫자는 오늘 국내 등락(9시 전엔 넥스트레이드 프리마켓에서 체결된 종목만)'), '아래 설명');
  const Q0 = ctx.state.data.quotes;
  const pre = (pct, vol, iso, type = 'PRE_MARKET') => ({ tradingSessionType: type, overMarketStatus: 'OPEN', overPrice: '100,000', fluctuationsRatio: String(pct), accumulatedTradingVolumeRaw: String(vol), localTradedAt: iso });
  const kq = (code, name, x) => ({ code, name, ok: true, market: 'KR', price: 100000, changePct: 0, volume: 0, asOf: '2026-12-03T15:30:00+09:00', ...x });
  const tds = (html) => [...html.matchAll(/data-code="(\d+)">[^<]+<\/button>(?:<span class="nx-td (\w+)-c">([^<]+)<\/span>)?/g)].map((m) => [m[1], m[3] || '', m[2] || '']);
  ctx.state.data.quotes = [
    kq('053800', '안랩', { marketStatus: 'PREOPEN', over: pre(2.15, 1200, '2026-12-04T08:12:00+09:00') }),
    kq('042510', '라온시큐어', { marketStatus: 'PREOPEN', over: pre(1.5, 0, '2026-12-04T08:12:00+09:00') }),
    kq('010120', 'LS ELECTRIC', { marketStatus: 'PREOPEN', over: pre(-3.3, 900, '2026-12-03T19:40:00+09:00', 'AFTER_MARKET') }),
    kq('005930', '삼성전자', { marketStatus: 'PREOPEN', over: pre(0.8, 500, '2026-12-03T08:20:00+09:00') }),
  ];
  assert.deepEqual(tds(f.overnightHtml(D, at('2026-12-04T08:20:00'), false)), [['053800', '+2.15%', 'up'], ['042510', '', ''], ['005930', '', ''], ['010120', '', '']],
    '개장 전 — 오늘 넥스트레이드 프리마켓 체결만(거래 없음·지난 애프터마켓·어제 프리는 비움)');
  ctx.state.data.quotes = [
    kq('053800', '안랩', { marketStatus: 'OPEN', changePct: -1.19, volume: 30000, asOf: '2026-12-04T09:29:00+09:00' }),
    kq('042510', '라온시큐어', { marketStatus: 'OPEN', changePct: 0, volume: 0, asOf: '2026-12-04T09:00:00+09:00' }),
    kq('010120', 'LS ELECTRIC', { marketStatus: 'OPEN', halt: 'stock', changePct: 3.5, volume: 0, asOf: '2026-12-04T09:10:00+09:00' }),
    kq('005930', '삼성전자', { marketStatus: 'CLOSE', changePct: 1.1, volume: 9000, asOf: '2026-12-04T09:20:00+09:00' }),
  ];
  assert.deepEqual(tds(f.overnightHtml(D, at('2026-12-04T09:30:00'), false)), [['053800', '-1.19%', 'down'], ['042510', '', ''], ['005930', '', ''], ['010120', '+3.50%', 'up']],
    '장중 — 오늘 등락(첫 체결 전은 비움·매매 정지는 멈추기 직전 값·장 마감 상태는 비움)');
  ctx.state.data.quotes[0] = { ...ctx.state.data.quotes[0], asOf: '2026-12-03T15:30:00+09:00' };
  assert.equal(tds(f.overnightHtml(D, at('2026-12-04T09:30:00'), false))[0][1], '', '오늘 시세가 아니면 비움');
  ctx.state.data.quotes[0] = { ...ctx.state.data.quotes[0], asOf: '2026-12-04T09:29:00+09:00', ok: false };
  assert.equal(tds(f.overnightHtml(D, at('2026-12-04T09:30:00'), false))[0][1], '', '시세를 받지 못했으면 비움');
  ctx.state.data.quotes = Q0;
  assert.ok(f.overnightHtml({ ...D, at: at('2026-11-19T06:40:00') }, at('2026-11-19T09:30:00'), false).includes('(10시 전엔 넥스트레이드 프리마켓'), '늦게 여는 날은 그 시각');
  assert.ok(fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8').includes('.nx-t .nx-one { display: inline-block;'), '이름·숫자 한 덩이(195차부터 inline-block — 덩이째 다음 줄로)');
  assert.equal((f.overnightHtml(D, at('2026-12-04T07:30:00'), true).match(/<tr class="more">/g) || []).length, 3, '휴대폰 4줄');
  ctx.state.nxAll = true;
  assert.equal((f.overnightHtml(D, at('2026-12-04T07:30:00'), false).match(/<tr class="more">/g) || []).length, 0, '펼침');
  for (const ms of [at('2026-12-04T05:59:00'), at('2026-12-04T10:00:00'), at('2026-12-05T07:30:00')]) assert.equal(f.overnightHtml(D, ms, false), '', '아침 창 밖·주말엔 없음');
  assert.equal(f.overnightHtml({ ...D, at: at('2026-12-03T07:00:00') }, at('2026-12-04T07:30:00'), false), '', '오늘 받은 것만');
  assert.ok(appJs.includes("loadData('overnight.json', true)") && appJs.includes('${overnightHtml(state.overnight)}${newWireHtml()}<div class="board-head">'), '받기·한눈에 위(153차 — 새 공시·단독 띠와 함께)');
});
await test("왜 움직였나(143차): 국내 종목의 업종 대표 ETF가 간밤 ±3% 넘게 같은 방향이면(오늘 아침에 받은 것·오늘 거래) 이유 기사가 없거나 약할 때 '간밤 미국 사이버보안(CIBR) +8.33% — 종목만의 이유 기사 없음' · 같은 방향 기사·시장 흐름 안이면 그대로 · 반대 방향·3% 안쪽·지난날·미국 종목은 아님 · 급등락 기록도 · 봇=화면", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const now = Date.now();
  const NX = { at: now, session: '20261203', sectors: [{ name: '사이버보안', etf: 'CIBR', pct: 8.33, codes: ['053800', '042510'] }, { name: '반도체', etf: 'SOXX', pct: 2.5, codes: ['005930'] }] };
  const ctx = { state: { analysis: {}, news: {}, disc: {}, overnight: NX }, kstYmd, lastTimeOf: () => '' };
  const f = vm.runInNewContext(`${top}${a}${b}${why}; ({ whyCell, usSectorOf })`, ctx);
  const q = (code, pct, extra) => ({ code, name: code, market: 'KR', ok: true, changePct: pct, asOf: new Date(now).toISOString(), ...extra });
  const flat = { name: '코스닥', pct: -0.66, diff: 12.05, same: false, follows: false, within: false };
  const US_LINE = '간밤 미국 사이버보안(CIBR) +8.33% — 종목만의 이유 기사 없음';
  // 실제 12/4 안랩 +11.39%(코스닥 -0.66%) — 이유 기사가 없으면 간밤 미국 업종
  assert.ok(f.whyCell(q('053800', 11.39), flat).includes(US_LINE + '(AI 대기)'), '기사 없음 → 간밤 미국 업종');
  assert.ok(f.whyCell(q('053800', 11.39, { ai: false }), flat).includes(US_LINE + '(AI 꺼 둠)'));
  // 같은 방향 기사가 있으면 기사, 약한 글이면 간밤 미국 업종
  ctx.state.news['053800'] = { items: [{ title: '안랩, 美 보안 위협 커지자 보안 솔루션 수요 기대에 급등', pubMs: now - 600e3, sentiment: { label: '호재', tone: 'pos' } }] };
  assert.ok(f.whyCell(q('053800', 11.39), flat).includes('보안 솔루션 수요 기대에 급등'), '같은 방향 기사는 그대로');
  ctx.state.news['053800'] = { items: [{ title: '안랩·라온시큐어 주가 전망, 지지선 지킬까?', pubMs: now - 600e3, sentiment: { label: '중립', tone: 'neutral' } }] };
  assert.ok(f.whyCell(q('053800', 11.39), flat).includes(US_LINE), '약한 글보다 간밤 미국 업종');
  ctx.state.news['053800'] = { items: [] };
  // 시장 흐름 안이면 시장 흐름 줄 · 시장보다 더 움직였으면 간밤 미국 업종이 먼저
  assert.ok(f.whyCell(q('053800', 3.2), { name: '코스닥', pct: 3.0, diff: 0.2, same: true, follows: true, within: true }).includes('코스닥 +3.00% 흐름'), '시장 흐름 안');
  assert.ok(f.whyCell(q('053800', 11.39), { name: '코스닥', pct: 1.5, diff: 9.89, same: true, follows: false, within: false }).includes(US_LINE), '시장보다 더 → 간밤 미국 업종 먼저');
  // 아닌 때
  assert.equal(f.usSectorOf(q('053800', -2.5)), null, '반대 방향');
  assert.equal(f.usSectorOf(q('005930', 3.0)), null, '업종이 3% 안쪽');
  assert.equal(f.usSectorOf(q('053800', 11.39, { market: 'US' })), null, '미국 종목');
  assert.equal(f.usSectorOf(q('053800', 11.39, { asOf: new Date(now - 2 * 864e5).toISOString() })), null, '지난 거래일 시세');
  assert.equal(f.usSectorOf(q('053800', 11.39), { ...NX, at: now - 2 * 864e5 }), null, '지난날 받은 것');
  assert.ok(f.whyCell(q('053800', -2.5), flat).includes('아직 이유 정보가 없어요'));
  // 봇 급등락 기록 — 10/15 12:00, 그날 아침 overnight.json(반도체 +4.35%에 005930) · 기사 없음·지수 반대 방향
  assert.deepEqual(src.usSectorFor(NX, '053800', 11.39)?.etf, 'CIBR');
  assert.equal(src.usSectorFor(NX, '053800', -1), null);
  assert.equal(src.usSectorFor(NX, '005930', 3.0), null, '봇도 3% 안쪽 업종은 아님');
  const root = workspace();
  writeData(root, 'overnight.json', { at: T('2026-10-14T22:30:00Z'), session: '20261014', sectors: [{ name: '반도체', etf: 'SOXX', pct: 4.35, codes: ['005930'] }], news: [] });
  const none = () => text('<?xml version="1.0"?><rss><channel></channel></rss>');
  await pipeline(root, { gemini: () => text('upstream error', 500), news: none, krAt: NOW_KR });
  assert.deepEqual(read(root, 'moves.json')['005930'][0], { d: '20261015', p: 4.2, r: '간밤 미국 반도체(SOXX) +4.35% — 종목만의 이유 기사 없음', s: 'mkt' }, '급등락 기록');
  const r2 = workspace();
  writeData(r2, 'overnight.json', { at: T('2026-10-13T22:30:00Z'), session: '20261013', sectors: [{ name: '반도체', etf: 'SOXX', pct: 4.35, codes: ['005930'] }], news: [] });
  await pipeline(r2, { gemini: () => text('upstream error', 500), news: none, krAt: NOW_KR });
  assert.notEqual(read(r2, 'moves.json')['005930'][0].r, '간밤 미국 반도체(SOXX) +4.35% — 종목만의 이유 기사 없음', '지난날 받은 것은 안 씀');
  // 약한 글뿐이면 간밤 미국 업종 · 시장 흐름 안(코스피 +4%에 +4.2%)이면 시장 흐름 줄
  const NXF = { at: T('2026-10-14T22:30:00Z'), session: '20261014', sectors: [{ name: '반도체', etf: 'SOXX', pct: 4.35, codes: ['005930'] }], news: [] };
  const weak = (m, u) => text(`<?xml version="1.0"?><rss><channel><item><title>${queryName(u)} 주가 전망, 지지선 지킬까? - 테스트일보</title><link>https://news.example.com/w</link><pubDate>${PUB10}</pubDate><source url="https://news.example.com">테스트일보</source></item></channel></rss>`);
  const r3 = workspace();
  writeData(r3, 'overnight.json', NXF);
  await pipeline(r3, { gemini: () => text('upstream error', 500), news: weak, krAt: NOW_KR });
  assert.equal(read(r3, 'moves.json')['005930'][0].r, '간밤 미국 반도체(SOXX) +4.35% — 종목만의 이유 기사 없음', '약한 글보다 간밤 미국 업종');
  const r4 = workspace();
  writeData(r4, 'overnight.json', NXF);
  writeData(r4, 'stocklist.json', { v: 2, kr: [['005930', '삼성전자', 'KOSPI', 1], ['000660', 'SK하이닉스', 'KOSPI', 2]], us: [['AAPL', '애플', 'Apple Inc.', 'NASDAQ', 1]], meta: {} }); // 상장 시장(코스피)을 알아야 시장 흐름 비교
  await pipeline(r4, { gemini: () => text('upstream error', 500), news: none, idxPct: 4.0, krAt: NOW_KR });
  assert.equal(read(r4, 'moves.json')['005930'][0].r, '코스피 +4.00% 흐름 — 종목만의 이유 기사 없음', '시장 흐름 안이면 시장 흐름 줄');
});
await test('조건 알림(123차, 텔레그램): 평일 08:00~10:00(늦게 여는 날 09:00~11:00)만 · 등락 +N%·시가 대비 +N%·프리마켓 +N%(첫 체결 전·오늘 체결만) 처음 넘을 때 · 같은 종목·조건 하루 한 번 · 한 메시지로 · 기준은 config/alerts.json(이상하면 기본) · 토큰·대화 번호 없으면 안 보냄 · 보내기 실패면 기록 안 함 · 워크플로', async () => {
  const al = await import(new URL('./alerts.mjs', import.meta.url));
  const at = (s) => T(s + '+09:00');
  assert.deepEqual(['2026-11-27T07:59', '2026-11-27T08:00', '2026-11-27T09:59', '2026-11-27T10:00', '2026-11-28T09:00', '2026-11-19T08:59', '2026-11-19T09:00', '2026-11-19T10:59', '2026-11-19T11:00'].map((s) => al.alertWindow(at(s + ':00'))),
    [false, true, true, false, false, false, true, true, false], '평일 08:00~10:00 · 토요일 아님 · 수능일 09:00~11:00');
  assert.deepEqual(al.alertRules(null), { pct: 3, fromOpen: 2, pre: 2, idx: 1.5 }, '기본(지수 급변 1.5%p — 153차)');
  assert.deepEqual(al.alertRules({ pct: 5, fromOpen: '1.5', pre: -1, note: 'x' }), { pct: 5, fromOpen: 1.5, pre: 2, idx: 1.5 }, '이상한 값은 기본');
  assert.deepEqual(al.alertRules({ pct: 30, fromOpen: 0, idx: 2 }), { pct: 3, fromOpen: 2, pre: 2, idx: 2 });
  const R = { pct: 3, fromOpen: 2, pre: 2 };
  const kr = (code, name, extra) => ({ ok: true, code, name, market: 'KR', currency: 'KRW', ...extra });
  const pm = (pct, price, vol, tAt, type = 'PRE_MARKET') => ({ tradingSessionType: type, overMarketStatus: 'OPEN', overPrice: price, fluctuationsRatio: pct, accumulatedTradingVolumeRaw: vol, localTradedAt: tAt });
  const now = at('2026-11-27T09:07:00');
  const Q = [
    kr('053800', '안랩', { marketStatus: 'OPEN', changePct: 3.12, price: 155000, open: 151400, high: 155500 }),
    kr('056080', '유진로봇', { marketStatus: 'OPEN', changePct: 2.1, price: 7400, open: 7250, high: 7400 }),
    kr('005930', '삼성전자', { marketStatus: 'OPEN', changePct: 2.9, price: 176000, open: 174000, high: 177000 }),
    kr('000660', 'SK하이닉스', { marketStatus: 'OPEN', changePct: 4, price: 1000, open: null, high: null }),
    kr('278470', '에이피알', { marketStatus: 'OPEN', changePct: 1, price: 300000, open: 299000, high: 301000, over: pm('10.05', '328,500', '86000', '2026-11-27T08:31:00+09:00') }),
    { ok: true, code: 'PLUG', name: '플러그파워', market: 'US', marketStatus: 'OPEN', changePct: 14, price: 2, open: 1.7, high: 2 },
  ];
  const keys = (list) => list.map((a) => `${a.code}|${a.kind}`);
  assert.deepEqual(keys(al.findAlerts(Q, R, new Set(), now)), ['053800|pct', '053800|fromOpen', '056080|fromOpen', '000660|pct'], '등락 3%·시가 대비 2%를 넘은 것(개장 뒤 남은 프리마켓 값·해외는 아님)');
  assert.deepEqual(keys(al.findAlerts(Q, R, new Set(['053800|pct', '056080|fromOpen']), now)), ['053800|fromOpen', '000660|pct'], '오늘 보낸 것은 다시 안 보냄');
  const P = [
    kr('278470', '에이피알', { marketStatus: 'PREOPEN', changePct: 0, price: 298500, over: pm('10.05', '328,500', '86000', '2026-11-27T08:31:00+09:00') }),
    kr('006400', '삼성SDI', { marketStatus: 'PREOPEN', changePct: 0, price: 418000, over: pm('1.67', '425,000', '31000', '2026-11-27T08:30:40+09:00') }),
    kr('035420', 'NAVER', { marketStatus: 'PREOPEN', changePct: 0, price: 200000, over: pm('3.00', '206,000', '1000', '2026-11-27T08:31:20+09:00', 'REGULAR_MARKET') }),
    kr('000660', 'SK하이닉스', { marketStatus: 'PREOPEN', changePct: 0, price: 1030000, over: pm('5.0', '1,081,500', '500', '2026-11-26T19:50:00+09:00', 'AFTER_MARKET') }),
    kr('009150', '삼성전기', { marketStatus: 'PREOPEN', changePct: 0, price: 755000, over: pm('4.0', '785,000', '900', '2026-11-26T08:40:00+09:00') }),
    kr('005930', '삼성전자', { marketStatus: 'PREOPEN', changePct: 0, price: 171300, over: pm('3.0', '176,400', '0', '2026-11-27T08:30:00+09:00') }),
  ];
  const f2 = al.findAlerts(P, R, new Set(), at('2026-11-27T08:32:00'));
  assert.deepEqual(keys(f2), ['278470|pre'], '프리마켓 — 장 구분이 프리마켓·오늘 체결·2% 넘은 것만');
  assert.equal(al.alertText([...al.findAlerts(Q, R, new Set(), now), ...f2], R, now), ['[아침 알림 09:07]', '안랩 +3.12% — 등락 3% 넘음 (시가 대비 +2.4% · 고가 대비 -0.3%)', '안랩 시가 대비 +2.4% — 2% 넘음 (지금 +3.12% · 고가 대비 -0.3%)',
    '유진로봇 시가 대비 +2.1% — 2% 넘음 (지금 +2.10% · 지금이 고가)', 'SK하이닉스 +4.00% — 등락 3% 넘음', '에이피알 프리마켓 +10.05% — 2% 넘음 (328,500원)', 'https://rok-ljm.github.io/RealTime_StockNews/'].join('\n'));
  // 실행 — 토큰·대화 번호 없으면 안 보냄 · 보냄·기록 · 다시 안 보냄 · 다음 거래일 다시 · 실패면 기록 안 함 · 기준 파일
  const root = workspace();
  writeData(root, 'quotes.json', { quotes: Q });
  const tg = () => NET.calls.filter((u) => u.includes('api.telegram.org')).length;
  NET.calls = []; NET.bodies = []; NET.routes = [{ re: /api\.telegram\.org\/bot[^/]+\/sendMessage/, fn: () => json({ ok: true, result: {} }) }];
  const ENV = { TELEGRAM_BOT_TOKEN: '123:TEST', TELEGRAM_CHAT_ID: '42' };
  assert.equal(await al.runAlerts({ root, now, env: {} }), '설정 없음');
  assert.equal(await al.runAlerts({ root, now, env: { TELEGRAM_BOT_TOKEN: '123:TEST' } }), '설정 없음', '대화 번호 없음');
  assert.equal(await al.runAlerts({ root, now: at('2026-11-27T10:00:00'), env: ENV }), '창 밖');
  assert.equal(tg(), 0, '안 보냄');
  assert.equal(await al.runAlerts({ root, now, env: ENV }), '보냄 4');
  assert.equal(tg(), 1, '한 메시지로');
  const body = JSON.parse(NET.bodies[NET.calls.findIndex((u) => u.includes('api.telegram.org'))]);
  assert.equal(body.chat_id, '42'); assert.ok(body.text.startsWith('[아침 알림 09:07]\n안랩 +3.12% — 등락 3% 넘음'), body.text);
  const stPath = path.join(root, 'state', 'alerts.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(stPath, 'utf8')), { day: '2026-11-27', sent: ['053800|pct', '053800|fromOpen', '056080|fromOpen', '000660|pct'] }, '보낸 기록');
  assert.equal(await al.runAlerts({ root, now: now + 60e3, env: ENV }), '새 알림 없음', '같은 날 다시 안 보냄');
  assert.equal(tg(), 1);
  assert.equal(await al.runAlerts({ root, now: at('2026-11-30T09:07:00'), env: ENV }), '보냄 4', '다음 거래일엔 다시');
  fs.rmSync(stPath);
  NET.routes = [{ re: /api\.telegram\.org/, fn: () => json({ ok: false, description: 'Unauthorized' }, 401) }];
  await assert.rejects(al.runAlerts({ root, now, env: ENV }), /텔레그램 보내기 실패\(401\)/);
  assert.equal(fs.existsSync(stPath), false, '실패면 기록 없음 — 다음에 다시');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'alerts.json'), JSON.stringify({ pct: 5, fromOpen: 2, pre: 2 }));
  NET.routes = [{ re: /api\.telegram\.org/, fn: () => json({ ok: true, result: {} }) }];
  assert.equal(await al.runAlerts({ root, now, env: ENV }), '보냄 2', '등락 5%면 시가 대비 2개만');
  // 저장소의 기준 파일 값은 모두 그대로 쓰인다(이상한 값이라 기본으로 바뀌는 것 없음 — 126차 사용자 요청으로 등락 5%, 기본 3%는 파일이 없거나 깨졌을 때만)
  // 워크플로 — 정규 회차 뒤·아침 눈금마다 부르고, 보낸 기록도 커밋 · Secret은 이 두 단계에만 · 기록 폴더
  const repoCfg = JSON.parse(fs.readFileSync(new URL('../config/alerts.json', import.meta.url), 'utf8'));
  assert.deepEqual(al.alertRules(repoCfg), { pct: repoCfg.pct, fromOpen: repoCfg.fromOpen, pre: repoCfg.pre, idx: repoCfg.idx }, '저장소 기준 파일 값이 모두 쓰임');
  assert.equal(repoCfg.idx, 1.5, '지수 급변 1.5%p(153차 — 사용자가 고름)');
  // 아침 조건 기준 — 등락 5%(126차 사용자) · 시가 대비·프리마켓 2%(194차 — 12/10 사용자 '3% 올랐을 때 … 말고 2% 정도 올랐을 때 알려줘야 내가 단타를 칠 수 있을 것 같아' ·
  // 126차엔 3%로 올렸었다) · 도움말 숫자도 같게
  assert.deepEqual([repoCfg.pct, repoCfg.fromOpen, repoCfg.pre], [5, 2, 2], '아침 조건 기준(194차)');
  const helpCfg = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(helpCfg.includes(`<b>등락</b>(전날 종가 대비) +${repoCfg.pct}%, <b>시가 대비</b> +${repoCfg.fromOpen}%(장 시작 뒤 더 오름), <b>넥스트레이드 프리마켓</b> +${repoCfg.pre}%(8시~8시 50분`), '도움말 숫자 = 저장소 기준(194차)');
  const yml = fs.readFileSync(new URL('../.github/workflows/update.yml', import.meta.url), 'utf8');
  assert.equal((yml.match(/node scripts\/alerts\.mjs/g) || []).length, 2, '정규 회차 뒤·아침 눈금마다');
  assert.equal((yml.match(/git add docs\/data state/g) || []).length, 2, '보낸 기록도 커밋');
  assert.equal((yml.match(/TELEGRAM_BOT_TOKEN: \$\{\{ secrets\.TELEGRAM_BOT_TOKEN \}\}/g) || []).length, 2, 'Secret은 알림을 부르는 두 단계에만');
  assert.ok(fs.existsSync(new URL('../state/.gitkeep', import.meta.url)), '기록 폴더');
});
await test('텔레그램 연결 확인(124차): 값이 없으면 \'설정 없음\'(대화 번호만·토큰만도) · 있으면 아침 창과 상관없이 확인 메시지 한 번(기준 숫자 포함) · 실패면 오류 · 알림 기록엔 안 남김 · Actions에서 누르는 워크플로 · 값이 없거나 실패하면 빨간 X', async () => {
  const al = await import(new URL('./alerts.mjs', import.meta.url));
  const root = workspace();
  NET.calls = []; NET.bodies = []; NET.routes = [{ re: /api\.telegram\.org\/bot[^/]+\/sendMessage/, fn: () => json({ ok: true, result: {} }) }];
  const now = T('2026-11-28T15:00:00+09:00'); // 토요일 오후 — 아침 창 밖이어도 보냄
  const ENV = { TELEGRAM_BOT_TOKEN: '123:TEST', TELEGRAM_CHAT_ID: '42' };
  assert.equal(await al.runTest({ root, now, env: {} }), '설정 없음');
  assert.equal(await al.runTest({ root, now, env: { TELEGRAM_CHAT_ID: '42' } }), '설정 없음', '토큰 없음');
  assert.equal(await al.runTest({ root, now, env: { TELEGRAM_BOT_TOKEN: '123:TEST', TELEGRAM_CHAT_ID: ' ' } }), '설정 없음', '대화 번호가 빈칸');
  assert.equal(NET.calls.length, 0, '안 보냄');
  assert.equal(await al.runTest({ root, now, env: ENV }), '보냄');
  assert.equal(NET.calls.length, 1);
  const body = JSON.parse(NET.bodies[0]);
  assert.equal(body.chat_id, '42');
  assert.equal(body.text, '[연결 확인 15:00]\n아침 조건 알림이 이 대화로 옵니다 — 평일 8~10시, 등락 +3% · 시가 대비 +2% · 프리마켓 +2%를 처음 넘으면(같은 종목·조건은 하루 한 번)\n'
    + '장중 종목 급변 — 국내 장중에 내 종목 등락이 ±5%의 배수를 처음 넘으면(오늘 이유 · 같은 종목·방향·단계는 하루 한 번)\n'
    + '지수 급변 — 장중 코스피·코스닥이 30분 새 1.5%p 넘게 움직이면(오늘 기사 제목 · AI 원인은 나오면 한 번 더)\n'
    + '장 마감 뒤·장중 새 소식 — 내 종목 주요 공시·[단독] 기사가 들어오는 대로(밤 22시~아침 7시 것은 7시에 모아서)\nhttps://rok-ljm.github.io/RealTime_StockNews/');
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'alerts.json'), JSON.stringify({ pct: 4, fromOpen: 2.5, pre: 3 }));
  await al.runTest({ root, now, env: ENV });
  assert.match(JSON.parse(NET.bodies[1]).text, /등락 \+4% · 시가 대비 \+2\.5% · 프리마켓 \+3%를 처음 넘으면/, '기준 파일 숫자');
  NET.routes = [{ re: /api\.telegram\.org/, fn: () => json({ ok: false, description: 'Bad Request: chat not found' }, 400) }];
  await assert.rejects(al.runTest({ root, now, env: ENV }), /텔레그램 보내기 실패\(400\)/);
  assert.equal(fs.existsSync(path.join(root, 'state', 'alerts.json')), false, '알림 기록엔 안 남김');
  const wf = fs.readFileSync(new URL('../.github/workflows/alert-test.yml', import.meta.url), 'utf8');
  assert.match(wf, /^on:\s*\r?\n\s+workflow_dispatch:/m, 'Actions 탭에서 누를 때만');
  assert.match(wf, /run: node scripts\/alerts\.mjs --test/);
  assert.equal((wf.match(/TELEGRAM_(?:BOT_TOKEN|CHAT_ID): \$\{\{ secrets\.TELEGRAM_(?:BOT_TOKEN|CHAT_ID) \}\}/g) || []).length, 2, 'Secret 둘');
  const src = fs.readFileSync(new URL('./alerts.mjs', import.meta.url), 'utf8');
  assert.ok(src.includes("process.exitCode = r === '보냄' ? 0 : 1;") && src.includes("if (isMain && process.argv.includes('--test')) {"), '연결 확인은 값이 없거나 실패하면 빨간 X');
});
await test('아침 흐름(122차, 화면): 평일 08:00~10:00에만 · 첫 체결 뒤엔 지금 등락 순으로 시가 대비·고가 대비(지금이 고가면 \'고가\') · 9시 전엔 오늘 넥스트레이드 프리마켓 체결 종목만 프리 등락 순(가격·거래량) · PC 8줄·휴대폰 5줄·더 보기 · 휴장·주말·창 밖엔 없음 · 늦게 여는 날 09:00~11:00', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const am = appJs.slice(appJs.indexOf('// ---------- 아침 흐름(122차)'), appJs.indexOf('function renderBoard('));
  const ctx = { state: { amAll: false }, lastTimeOf: () => '' };
  const f = vm.runInNewContext(`${top}${a}${b}${am}; ({ amHtml })`, ctx);
  const at = (s) => T(s + '+09:00');
  const kr = (code, name, extra) => ({ ok: true, code, name, market: 'KR', currency: 'KRW', ...extra });
  const pm = (pct, price, vol, tAt, type = 'PRE_MARKET') => ({ tradingSessionType: type, overMarketStatus: 'OPEN', overPrice: price, fluctuationsRatio: pct, accumulatedTradingVolumeRaw: vol, localTradedAt: tAt });
  const G = (list) => [{ g: { key: 'KR' }, list }, { g: { key: 'US' }, list: [{ ok: true, code: 'AAPL', market: 'US', changePct: 5 }] }];
  const codes = (h) => [...h.matchAll(/data-code="(\w+)"/g)].map((m) => m[1]);
  // 9시 전 — 넥스트레이드 프리마켓(실제 11/27 08:31 꼴)
  const PRE = [
    kr('006400', '삼성SDI', { marketStatus: 'PREOPEN', changePct: 0, price: 418000, over: pm('1.67', '425,000', '31000', '2026-11-27T08:30:40+09:00') }),
    kr('278470', '에이피알', { marketStatus: 'PREOPEN', changePct: 0, price: 298500, over: pm('10.05', '328,500', '86000', '2026-11-27T08:31:02+09:00') }),
    kr('035420', 'NAVER', { marketStatus: 'PREOPEN', changePct: 0, price: 200000, over: pm('3.00', '206,000', '1000', '2026-11-27T08:31:20+09:00', 'REGULAR_MARKET') }),
    kr('005930', '삼성전자', { marketStatus: 'PREOPEN', changePct: 0, price: 171300, over: pm('-0.40', '170,600', '0', '2026-11-27T08:30:00+09:00') }),
    kr('000660', 'SK하이닉스', { marketStatus: 'PREOPEN', changePct: 0, price: 1030000, over: pm('-0.78', '1,022,000', '5000', '2026-11-26T19:59:00+09:00', 'AFTER_MARKET') }),
    kr('009150', '삼성전기', { marketStatus: 'PREOPEN', changePct: 0, price: 755000, over: pm('2.50', '774,000', '900', '2026-11-26T08:40:00+09:00') }),
    kr('042700', '한미반도체', { marketStatus: 'PREOPEN', changePct: 0, price: 150000 }),
  ];
  const h1 = f.amHtml(G(PRE), at('2026-11-27T08:32:00'), false);
  assert.match(h1, /아침 흐름 <span class="muted">08:31 · 넥스트레이드 프리마켓 · 1분마다 · 체결 2\/7종목<\/span>/, h1.slice(0, 300));
  assert.deepEqual(codes(h1), ['278470', '006400'], '오늘 체결된 프리마켓만 · 프리 등락 순(체결 없음·장 구분이 프리마켓 아님·밤사이 애프터마켓·지난날 프리마켓·넥스트레이드 없음은 뺌)');
  assert.ok(h1.includes('<td class="pc up-c">+10.05%</td><td class="dim c-px">328,500원</td><td class="dim">8.6만주</td>'), '프리 등락·가격·거래량');
  assert.ok(h1.includes('<th>프리 등락</th><th class="c-px">프리 가격</th><th>거래량</th>'));
  // 첫 체결 뒤 — 지금 등락 순 · 시가 대비 · 고가 대비(실제 11/27 09:20 꼴)
  const OPEN = [
    kr('053800', '안랩', { marketStatus: 'OPEN', changePct: 9.24, price: 167900, open: 156200, high: 169600, volume: 900000, asOf: '2026-11-27T09:20:11+09:00' }),
    kr('056080', '유진로봇', { marketStatus: 'OPEN', changePct: 9.2, price: 7600, open: 7266, high: 8261, volume: 2000000, asOf: '2026-11-27T09:20:11+09:00' }),
    kr('411080', '샌즈랩', { marketStatus: 'OPEN', changePct: 8.05, price: 12350, open: 11425, high: 12350, volume: 300000, asOf: '2026-11-27T09:20:12+09:00' }),
    kr('005930', '삼성전자', { marketStatus: 'OPEN', changePct: -0.5, price: 170400, open: 171200, high: 171500, volume: 5000000, asOf: '2026-11-27T09:20:10+09:00' }),
    kr('009150', '삼성전기', { marketStatus: 'OPEN', changePct: 0, price: 755000, open: null, high: null, volume: null, asOf: '2026-11-27T09:20:10+09:00' }),
    ...['A1', 'A2', 'A3', 'A4'].map((c, i) => kr(c, '가' + i, { marketStatus: 'OPEN', changePct: 1 - i, price: 1000, open: 1000, high: 1010, volume: 10, asOf: '2026-11-27T09:19:00+09:00' })),
  ];
  const h2 = f.amHtml(G(OPEN), at('2026-11-27T09:21:00'), false);
  assert.match(h2, /아침 흐름 <span class="muted">09:20 · 1분마다 · 10시까지만<\/span>/, h2.slice(0, 300));
  assert.deepEqual(codes(h2), ['053800', '056080', '411080', 'A1', 'A2', '005930', 'A3', 'A4'], '지금 등락 순 · 체결 전은 뺌');
  assert.ok(h2.includes('<td class="nm">안랩</td><td class="pc up-c">+9.24%</td><td class="up-c">+7.5%</td><td class="dim">-1.0%</td>'), '시가 대비·고가 대비: ' + h2);
  assert.ok(h2.includes('<td class="nm">유진로봇</td><td class="pc up-c">+9.20%</td><td class="up-c">+4.6%</td><td class="dim">-8.0%</td>'), '치솟았다 밀림');
  assert.ok(h2.includes('<td class="nm">샌즈랩</td><td class="pc up-c">+8.05%</td><td class="up-c">+8.1%</td><td class="dim">고가</td>'), '지금이 고가');
  assert.ok(h2.includes('<td class="nm">삼성전자</td><td class="pc down-c">-0.50%</td><td class="down-c">-0.5%</td>'), '내린 종목');
  assert.ok(h2.includes('<th>지금</th><th>시가 대비</th><th>고가 대비</th>'));
  assert.equal((h2.match(/class="more"/g) || []).length, 0, 'PC 8줄 — 8종목이면 다 보임');
  // 휴대폰 5줄 · 더 보기 · 누르면 다 보임
  const h3 = f.amHtml(G(OPEN), at('2026-11-27T09:21:00'), true);
  assert.equal((h3.match(/class="more"/g) || []).length, 3, '휴대폰 5줄');
  assert.match(h3, /<button type="button" class="why-more" data-am="all">3종목 더 보기/);
  ctx.state.amAll = true;
  const h4 = f.amHtml(G(OPEN), at('2026-11-27T09:21:00'), true);
  assert.ok(!h4.includes('class="more"') && !h4.includes('data-am="all"'), '더 보기를 누르면 다 보임');
  ctx.state.amAll = false;
  // 창 밖·주말·휴장
  assert.equal(f.amHtml(G(OPEN), at('2026-11-27T07:59:00'), false), '', '08:00 전');
  assert.equal(f.amHtml(G(OPEN), at('2026-11-27T10:00:00'), false), '', '10:00부터 없음');
  assert.ok(f.amHtml(G(OPEN), at('2026-11-27T09:59:00'), false).includes('class="am"'), '09:59');
  assert.ok(f.amHtml(G(PRE), at('2026-11-27T08:00:00'), false).includes('class="am"'), '08:00');
  assert.equal(f.amHtml(G(OPEN), at('2026-11-28T09:21:00'), false), '', '토요일');
  assert.equal(f.amHtml(G(OPEN.map((q) => ({ ...q, marketStatus: 'CLOSE' }))), at('2026-11-27T09:21:00'), false), '', '휴장(국내 시세가 마감)·프리마켓 없음');
  assert.equal(f.amHtml([{ g: { key: 'US' }, list: [] }], at('2026-11-27T09:21:00'), false), '', '국내 묶음 없음');
  // 늦게 여는 날(수능일 10시 개장) — 09:00~11:00, '11시까지만'
  assert.equal(f.amHtml(G(OPEN), at('2026-11-19T08:30:00'), false), '', '수능일 9시 전');
  assert.match(f.amHtml(G(OPEN.map((q) => ({ ...q, asOf: '2026-11-19T10:20:00+09:00' }))), at('2026-11-19T10:21:00'), false), /1분마다 · 11시까지만/);
  // '한눈에' 제목 아래에 넣음 · 더 보기 누르기
  assert.ok(appJs.includes('<span class="board-hint">진한 색일수록 크게 움직임 · 누르면 그 종목 카드로</span></div>${amHtml(groups)}'), '한눈에 제목 아래');
  assert.ok(appJs.includes(`if (e.target.closest('[data-am="all"]')) { state.amAll = true; renderQuotes(); return; }`), '더 보기 누르기');
});
await test('애프터마켓 이유(85차, 화면): "왜 움직였나"에 미국 시간외 ±2% 줄(정규장 줄 바로 뒤 · 정규장 ±2% 안쪽이면 시간외 줄만 · 더 크게 움직인 쪽 순) · 이유는 AI 진단(그 애프터마켓·같은 방향만) → 마감 뒤 같은 방향 기사 · 카드 시간외 줄 아래 이유', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const links = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const c = appJs.slice(appJs.indexOf('// ---------- 내 종목 한눈에'), appJs.indexOf('const THEME_STALE_MS'));
  const AT = T('2026-11-17T23:20:00Z');
  const ctx = { state: { news: {}, analysis: {}, disc: {}, market: {}, hist: {}, moves: {}, cal: null, extwhy: { day: '20261117', sess: 'post', at: AT, n: 2, hn: 8, items: {
    NVDA: { h: '3분기 실적이 예상을 웃돌고 전망을 올려 상승', pct: 4.99, at: AT }, TSM: { h: '엔비디아 호실적에 반도체주 동반 상승', pct: 6.84, at: AT }, SMCI: { h: '반대 방향 진단', pct: -2.1, at: AT } } } },
    location: { href: 'https://example.com/' }, URL, lastTimeOf: () => '', kstYmd: () => '' };
  const f = vm.runInNewContext(`${top}${links}${a}${b}${c}; ({ whyMovers, extWhyCell, extReason, extWhyOf, extRow, extOf })`, ctx);
  const us = (code, name, pct, x) => ({ ok: true, code, name, market: 'US', currency: 'USD', marketStatus: 'CLOSE', price: 100, change: pct, changePct: pct, asOf: '2026-11-17T21:00:00Z',
    ext: { session: 'post', price: 100 + x, change: x, changePct: x, at: T('2026-11-18T00:55:00Z') } });
  const NV = us('NVDA', '엔비디아', -0.44, 4.57), TS = us('TSM', 'TSMC', -3.68, 4.98), SM = us('SMCI', '슈퍼 마이크로 컴퓨터', -3.54, 5.31), SP = us('SPCX', '스페이스X', 3.16, 1.12), MS = us('MSFT', '마이크로소프트', -2.27, 0.78);
  const KR1 = { ok: true, code: '005930', name: '삼성전자', market: 'KR', currency: 'KRW', marketStatus: 'CLOSE', price: 1, change: 1, changePct: 2.5, asOf: '2026-11-18T06:30:00Z', ext: { session: 'post', price: 1, change: 1, changePct: 5, at: 1 } };
  const rows = (groups) => [...f.whyMovers(groups)].map((m) => `${m.q.code}${m.x ? ':' + m.x.short : ''}`);
  assert.deepEqual(rows([{ g: { key: 'KR' }, list: [KR1] }, { g: { key: 'US' }, list: [NV, TS, SM, SP, MS] }]), ['005930', 'SMCI', 'SMCI:애프터', 'TSM', 'TSM:애프터', 'NVDA:애프터', 'SPCX', 'MSFT'],
    '시장 순서 · 더 크게 움직인 쪽 순 · 정규장 줄 바로 뒤 시간외 줄 · 정규장 ±2% 안쪽이면 시간외 줄만 · 시간외 ±2% 안쪽(스페이스X·마이크로소프트)·국내는 시간외 줄 없음');
  assert.deepEqual(rows([{ g: { key: 'US' }, list: [{ ...TS, marketStatus: 'OPEN' }] }]), ['TSM'], '장중엔 시간외 줄 없음');
  // 이유 칸
  const cell = (q) => f.extWhyCell(q, f.extOf(q));
  assert.ok(cell(NV).startsWith('<span class="src mkt" title="애프터마켓 — 정규장 종가 대비 +4.57%">애프터</span><span class="src" title="AI 애프터마켓 진단(정규장 마감 뒤 기사로)">AI</span>3분기 실적이 예상을 웃돌고 전망을 올려 상승'), cell(NV));
  assert.equal(f.extWhyOf(SM), null, '방향이 다른 진단은 안 씀');
  assert.ok(cell(SM).includes('아직 이유 정보가 없어요(마감 뒤 기사 대기)'), '이유 없음(194차 — 시간외 움직임은 AI에게 묻지 않음): ' + cell(SM));
  assert.ok(cell({ ...SM, ai: false }).includes('아직 이유 정보가 없어요(마감 뒤 기사 대기)'), 'AI 꺼 둔 종목도 같은 말(194차): ' + cell({ ...SM, ai: false }));
  assert.equal(f.extWhyOf({ ...NV, asOf: '2026-11-18T21:00:00Z' }), null, '다른 날(다음 정규장) 것은 안 씀');
  assert.equal(f.extWhyOf({ ...NV, ext: { ...NV.ext, session: 'pre' } }), null, '프리마켓엔 안 씀');
  assert.equal(f.extWhyOf({ ...NV, marketStatus: 'OPEN' }), null, '장중엔 없음');
  // 진단이 없을 때 — 마감 뒤 같은 방향 기사
  ctx.state.news.SMCI = { items: [
    { title: 'Super Micro Computer Inc (SMCI) Stock Down 3.5% -- Now Undervalued?', pubMs: T('2026-11-17T23:34:00Z'), sentiment: { tone: 'neg' } },
    { title: 'Super Micro Computer jumps after Nvidia results', pubMs: T('2026-11-17T23:40:00Z'), link: 'https://news.example.com/s', sentiment: { tone: 'pos' } },
    { title: 'Super Micro Computer to present at investor conference', pubMs: T('2026-11-17T23:50:00Z') },
    { title: 'Super Micro rises on AI server demand', pubMs: T('2026-11-17T20:00:00Z'), sentiment: { tone: 'pos' } }] };
  const w = f.extReason(SM);
  assert.deepEqual([w.src, w.text], ['뉴스', 'Super Micro Computer jumps after Nvidia results'], '마감 뒤 · 같은 방향 기사');
  ctx.state.news.SMCI.items.splice(1, 1);
  assert.equal(f.extReason(SM), null, '마감 전 기사·반대 방향·방향 모를 기사는 안 씀');
  assert.equal(f.extReason(KR1), null, '국내는 없음');
  // 카드 — 시간외 줄 아래 이유
  const card = f.extRow(NV);
  assert.ok(card.includes('<div class="ext-why"><span class="src" title="AI 애프터마켓 진단(정규장 마감 뒤 기사로)">AI</span>3분기 실적이 예상을 웃돌고 전망을 올려 상승 <span class="muted">· '), card);
  assert.ok(!f.extRow(SM).includes('ext-why'), '이유 없으면 줄 없음');
  ctx.state.news.MSFT = { items: [{ title: 'Microsoft climbs on cloud deal', pubMs: T('2026-11-17T22:00:00Z'), link: 'https://news.example.com/m', sentiment: { tone: 'pos' } }] };
  assert.ok(!f.extRow(MS).includes('ext-why'), '기사 이유는 시간외 ±2% 넘을 때만(마이크로소프트 +0.78%)');
  assert.ok(f.extRow({ ...MS, ext: { ...MS.ext, changePct: 2.5 } }).includes('<span class="src" title="정규장 마감 뒤 기사">뉴스</span><a href="https://news.example.com/m"'), '±2% 넘으면 기사 링크');
  // 한눈에 — 시간외 줄은 extWhyCell
  assert.ok(appJs.includes('${x ? extWhyCell(q, x) : whyCell(q, vsMarket(q, state.market?.indices))}') && appJs.includes('const movers = whyMovers(groups);'), '한눈에 줄');
  // 아직 없을 수 있는 파일(큰 소식·애프터마켓 이유) — 지문 파일을 받았는데 지문이 없으면 요청하지 않음 · 지문 파일을 못 받았으면 예전처럼 받아 봄
  const ld = appJs.slice(appJs.indexOf('async function loadJson('), appJs.indexOf('// ---------- 통계 / 예측'));
  const loader = (manifestOk) => {
    const calls = [];
    const fetch = async (u) => { calls.push(u); const m = u.includes('manifest.json'), ok = m ? manifestOk : u.includes('quotes.json');
      return { ok, status: ok ? 200 : 404, json: async () => (m ? { files: { 'quotes.json': 'abcdef1234' } } : { x: 1 }), arrayBuffer: async () => new TextEncoder().encode('{"x":1}').buffer }; };
    return { calls, L: vm.runInNewContext(`${ld}; ({ loadManifest, loadData })`, { fetch, TextDecoder, TextEncoder }) };
  };
  const one = loader(true);
  await one.L.loadManifest();
  assert.equal(await one.L.loadData('extwhy.json', true), null, '지문 파일에 없음 — 아직 없는 파일');
  assert.equal(one.calls.filter((u) => u.includes('extwhy')).length, 0, '요청하지 않음');
  assert.deepEqual(JSON.parse(JSON.stringify(await one.L.loadData('quotes.json'))), { x: 1 }, '지문이 있으면 받음');
  const two = loader(false);
  await two.L.loadManifest();
  await assert.rejects(() => two.L.loadData('extwhy.json', true), /extwhy\.json 404/, '지문 파일을 못 받았으면 예전처럼 받아 봄');
  assert.ok(appJs.includes("loadData('themes.json', true)") && appJs.includes("loadData('extwhy.json', true)"), '큰 소식·애프터마켓 이유');
  // 받은 파일 수(91차 새로고침 결과) — 지문이 바뀐 파일·지문 없이 받은 파일만, 이미 받은 것을 쓴 건 세지 않음
  const L3 = vm.runInNewContext(`${ld}; ({ loadManifest, loadData, fetched: () => _netFetches })`, { fetch: async (u) => { const m = u.includes('manifest.json');
    return { ok: true, status: 200, json: async () => (m ? { files: { 'quotes.json': 'abcdef1234' } } : { x: 1 }), arrayBuffer: async () => new TextEncoder().encode('{"x":1}').buffer }; }, TextDecoder, TextEncoder });
  await L3.loadManifest();
  await L3.loadData('quotes.json');
  assert.equal(L3.fetched(), 1, '지문이 바뀐 파일');
  await L3.loadData('quotes.json');
  assert.equal(L3.fetched(), 1, '같은 지문 — 이미 받은 것(세지 않음)');
  await L3.loadData('market.json');
  assert.equal(L3.fetched(), 2, '지문 없는 파일은 예전처럼 받음');
});
await test('진단 끝말(86차): 5% 안쪽 움직임의 끝 "급등·급락(세)"은 "상승·하락(세)"으로 — 종합분석·한 줄 진단·애프터마켓 진단을 저장할 때 · 가운데 말·5%부터·등락 모를 때는 그대로', async () => {
  assert.equal(src.toneTail('3분기 실적 호조에 급등', 4.57), '3분기 실적 호조에 상승');
  assert.equal(src.toneTail('규제 우려로 급락세', -3.2), '규제 우려로 하락세');
  assert.equal(src.toneTail('공급 계약에 급등', 6.1), '공급 계약에 급등', '5% 넘으면 그대로');
  assert.equal(src.toneTail('공급 계약 해지에 급락', -5), '공급 계약 해지에 급락', '5%부터는 그대로');
  assert.equal(src.toneTail('단기 급등에 따른 차익 실현으로 하락', -2.5), '단기 급등에 따른 차익 실현으로 하락', '가운데 말은 그대로');
  assert.equal(src.toneTail('수주 기대에 급등', NaN), '수주 기대에 급등', '등락을 모르면 그대로');
  // 끝 'N%대 급락'의 숫자도 지금 등락(101차 — 11/20 SK텔레콤 -13.09%에 '…12%대 급락')
  assert.equal(src.toneTail('앤트로픽 지분 가치 부각에도 시장 급락세와 재료 소진 심리가 겹치며 12%대 급락', -13.09), '앤트로픽 지분 가치 부각에도 시장 급락세와 재료 소진 심리가 겹치며 13%대 급락', "끝 'N%대 급락' 숫자도 지금 등락");
  assert.equal(src.toneTail('코스닥 시장 급락에 따른 투매 심리 확산과 지속적인 주가 하락 추세로 인한 14%대 급락', -14.35), '코스닥 시장 급락에 따른 투매 심리 확산과 지속적인 주가 하락 추세로 인한 14%대 급락', '이미 맞으면 그대로');
  assert.equal(src.toneTail('차익 실현 매물에 5%대 급락', -4.2), '차익 실현 매물에 4%대 하락', '숫자와 끝말 함께');
  assert.equal(src.toneTail('규제 우려로 6%대 하락세', -7.8), '규제 우려로 7%대 하락세', "끝이 '…세'여도");
  assert.equal(src.toneTail('외국인 매도에 코스피 5%대 급락', -7.3), '외국인 매도에 코스피 5%대 급락', '지수 뒤 숫자는 그대로');
  assert.equal(src.toneTail('공급 우려로 장중 15%대 급락', -13), '공급 우려로 장중 15%대 급락', "'장중' 숫자는 그대로");
  assert.equal(src.toneTail('수주 기대에 2%대 상승', 0.6), '수주 기대에 2%대 상승', '1% 안쪽이면 숫자 그대로');
  assert.equal(src.toneTail('실적 호조에 12.5%대 급등', 9.1), '실적 호조에 12.5%대 급등', '소수 숫자는 그대로');
  assert.equal(src.toneTail('실적 호조에 7%대 급등', NaN), '실적 호조에 7%대 급등', '등락을 모르면 숫자도 그대로');
  // 문장 끝은 뗀다(112차 — 11/25 엔비디아 애프터마켓 진단 '…하락 마감했다' · 74차 전 급등락 기록)
  for (const [h, p, want] of [
    ['월가 목표주가 하향 조정에 하락 마감했다', -2.07, '월가 목표주가 하향 조정에 하락 마감'],
    ['중동 긴장 완화에 따른 재건 기대감과 원전 정책 수혜가 맞물리며 시장 대비 초과 상승했습니다.', 11.97, '중동 긴장 완화에 따른 재건 기대감과 원전 정책 수혜가 맞물리며 시장 대비 초과 상승'],
    ['엔비디아 실적 호조에 급등했습니다', 3, '엔비디아 실적 호조에 상승'], // 뗀 뒤 끝말도 등락 폭에
    ['3분기 실적 발표 뒤 차익 실현 매물로 하락하였다', -2.4, '3분기 실적 발표 뒤 차익 실현 매물로 하락'],
    ['차익 실현 매도세가 지속되며 시장 대비 약세를 보이고 있습니다.', -3.1, '차익 실현 매도세가 지속되며 시장 대비 약세'],
    ['상승 추세와 모멘텀 둔화 우려로 5%대 급락세를 보였습니다.', -5.4, '상승 추세와 모멘텀 둔화 우려로 5%대 급락세'],
    ['외국인 매도세가 겹치며 투자 심리가 크게 위축되었습니다.', -4, '외국인 매도세가 겹치며 투자 심리가 크게 위축'],
    ['대규모 매물이 겹치며 20만 원선이 붕괴됐다', -6, '대규모 매물이 겹치며 20만 원선이 붕괴'],
    ['투자심리 위축으로 하락세가 지속되고 있습니다.', -2.5, '투자심리 위축으로 하락세가 지속'],
    ['저가 매수세 유입이 주가 상승을 견인하고 있습니다', 2.2, '저가 매수세 유입이 주가 상승을 견인'],
    ['실적 부진에 따른 장기 하락 추세가 맞물린 결과입니다.', -6.6, '실적 부진에 따른 장기 하락 추세가 맞물린 결과'],
    ['장중 반등을 시도했지만 회복하지 못했다', -3, '장중 반등을 시도했지만 회복하지 못했다'], // '…못했다'는 그대로
    ['아시아 공급망의 부진한 전망이 투자 심리를 위축시켰습니다.', -2.4, '아시아 공급망의 부진한 전망이 투자 심리를 위축시켰습니다.'], // 떼면 말이 안 되는 끝
    ['Q3 beat했다', 3, 'Q3 beat했다'], // 한글 낱말 뒤가 아니면 그대로
    // 114차 — 사이드카만 난 날의 '서킷브레이커급'·'…수준의'·'…동반' 부풀린 말은 뗌(11/25 SK하이닉스·11/23 SK하이닉스·11/20 LIG디펜스앤에어로스페이스) · 조치를 말하는 '서킷브레이커 발동'은 그대로
    ['코스피 서킷브레이커급 폭락과 엔비디아 반락 여파로 11%대 급락', -11.05, '코스피 폭락과 엔비디아 반락 여파로 11%대 급락'],
    ['코스피 서킷브레이커 수준의 급락과 프로그램 매도세에 하락', -2.52, '코스피 급락과 프로그램 매도세에 하락'],
    ['코스피 서킷브레이커 동반 급락 속 입찰제한 소송 불확실성과 거래중단 공시 여파로 하락', -6.2, '코스피 동반 급락 속 입찰제한 소송 불확실성과 거래중단 공시 여파로 하락'],
    ['코스피가 서킷브레이커 수준으로 밀리며 동반 급락', -7.1, '코스피가 밀리며 동반 급락'],
    ['코스피 서킷브레이커 발동에 따른 투매로 급락', -9, '코스피 서킷브레이커 발동에 따른 투매로 급락'],
    // 118차 — ±3% 넘게 움직인 날 끝 방향 말 앞 '소폭·완만한·다소'는 뗌(실제 11/27 샌즈랩 +9.48%·11/06 플러그파워 +7.41%) · ±3% 안쪽·끝이 아닌 자리·시장 대비 '제한적'은 그대로
    ['코스닥 지수 강세 속 뚜렷한 개별 재료 없이 완만한 상승', 9.48, '코스닥 지수 강세 속 뚜렷한 개별 재료 없이 상승'],
    ['나스닥 강세 속 실적 발표 경계감과 저가 매수세가 유입되며 소폭 반등했습니다.', 7.41, '나스닥 강세 속 실적 발표 경계감과 저가 매수세가 유입되며 반등'],
    ['단기 급등 부담에 다소 하락세', -4.2, '단기 급등 부담에 하락세'],
    ['코스피 약세 속 전일 급등에 따른 피로감으로 소폭 하락', -2.25, '코스피 약세 속 전일 급등에 따른 피로감으로 소폭 하락'],
    ['소폭 상승 출발 뒤 차익 매물 출회로 급락', -6.1, '소폭 상승 출발 뒤 차익 매물 출회로 급락'],
    ['코스피 급락에 따른 동반 하락이나, 최근 수주 모멘텀 부각으로 시장 대비 낙폭은 제한적', -3.6, '코스피 급락에 따른 동반 하락이나, 최근 수주 모멘텀 부각으로 시장 대비 낙폭은 제한적'],
  ]) assert.equal(src.toneTail(h, p), want, h);
  // 종합분석 — 삼성전자 +4.2%는 맞춤, +7.5%는 그대로
  const withHead = (headline) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ ...JSON.parse(geminiOk.candidates[0].content.parts[0].text), headline }) }] } }] });
  const r1 = workspace();
  await pipeline(r1, { gemini: withHead('실적 기대감에 급등') });
  assert.equal(read(r1, 'analysis.json')['005930']?.headline, '실적 기대감에 상승', '종합분석(+4.2%)');
  const r2 = workspace();
  await pipeline(r2, { krPct: { '005930': 7.5, '000660': 0.3 }, gemini: withHead('실적 기대감에 급등') });
  assert.equal(read(r2, 'analysis.json')['005930']?.headline, '실적 기대감에 급등', '종합분석(+7.5%) — 그대로');
  // 한 줄 진단 묶음 — 6종목·몫 4번(뒤 셋 묶음: 현대차 +6%·LG화학 +5%·카카오 +4%)
  const LIST = [['005930', '삼성전자', 9], ['000660', 'SK하이닉스', 8], ['035420', 'NAVER', 7], ['005380', '현대차', 6], ['051910', 'LG화학', 5], ['035720', '카카오', 4]];
  const promptOf = (b) => JSON.parse(b).contents[0].parts[0].text;
  const briefReply = () => {
    const body = NET.bodies.at(-1);
    if (!body.includes('종목마다')) return json(geminiOk);
    const items = [...promptOf(body).matchAll(/^\[(\d+)\] [^(\n]+\(한국 (\d{6})\)/gm)].map((m) => ({ no: +m[1], headline: `${m[2]} 수주 기대에 급등` }));
    return json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ items }) }] } }] });
  };
  const r3 = workspace(LIST.map(([code, name]) => ({ code, market: 'KR', name })));
  await pipeline(r3, { krPct: Object.fromEntries(LIST.map(([c, , p]) => [c, p])), krAt: NOW_KR, gemini: briefReply });
  const a3 = read(r3, 'analysis.json');
  assert.deepEqual([a3['005380']?.lite, a3['005380']?.headline, a3['035720']?.lite, a3['035720']?.headline], [true, '005380 수주 기대에 급등', true, '035720 수주 기대에 상승'],
    '한 줄 진단 — 현대차 +6% 그대로 · 카카오 +4% 상승: ' + JSON.stringify(a3));
});
await test('진단 끝말 — 지금 등락(89차): 화면("왜 움직였나"·카드·애프터 줄)은 그날 진단의 끝말을 지금 등락에 맞춤(지난 거래일 진단은 그대로) · 지난 급등락 기록도 그날 등락으로 · 화면 규칙 = 봇 규칙', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const line = (k) => appJs.slice(appJs.indexOf(k), appJs.indexOf('\n', appJs.indexOf(k)));
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const ra = appJs.slice(appJs.indexOf('function renderAnalysis('), appJs.indexOf('// 수급 날짜 표시'));
  const why = appJs.slice(appJs.indexOf('function whyOf('), appJs.indexOf('function tileHtml('));
  const el = { innerHTML: '', classList: { toggle() {} }, querySelector: () => ({ addEventListener() {} }) };
  const ctx = { document: { getElementById: () => el }, state: { analysis: {}, news: {}, status: null, openAnalysis: new Set() }, keyDiscToday: () => null,
    fmtAiTime: () => '10:45', fmtNextAt: () => '', basisOf: () => '뉴스', WHY_MIN: 2 };
  const f = vm.runInNewContext([line('function cssId('), line('function esc('), block, ra, why].join('\n') + '; ({ renderAnalysis, whyOf, toneTail })', ctx);
  // 화면 규칙 = 봇 규칙
  for (const [h, p] of [['…선보여 급등', 3.31], ['…공시에 급락', -4.59], ['…급락세', -2], ['…급등', 6.08], ['…급등', -5], ['단기 급등에 따른 하락', -3], ['…급등', NaN], ['…겹치며 12%대 급락', -13.09], ['…5%대 급락', -4.2], ['…6%대 하락세', -7.8], ['코스피 5%대 급락', -7.3], ['장중 15%대 급락', -13], ['2%대 상승', 0.6], ['12.5%대 급등', 9.1], ['7%대 급등', NaN], ['', 1], ['월가 목표주가 하향 조정에 하락 마감했다', -2.07], ['…시장 대비 초과 상승했습니다.', 11.97], ['실적 호조에 급등했습니다', 3], ['…하락세를 보였습니다.', -3], ['…약세를 보이고 있습니다', -3],
    ['…크게 위축되었습니다.', -4], ['…원선이 붕괴됐다', -6], ['…지속되고 있습니다.', -2.5], ['…맞물린 결과입니다.', -6.6], ['회복하지 못했다', -3], ['…위축시켰습니다.', -2.4],
    ['코스피 서킷브레이커급 폭락과 반락 여파로 11%대 급락', -11.05], ['코스피 서킷브레이커 수준의 급락에 하락', -2.5], ['코스피 서킷브레이커 동반 급락 속 하락', -6.2], ['서킷브레이커 발동에 따른 투매로 급락', -9],
    ['코스닥 지수 강세 속 뚜렷한 개별 재료 없이 완만한 상승', 9.48], ['…유입되며 소폭 반등했습니다.', 7.41], ['…부담에 다소 하락세', -4.2], ['…피로감으로 소폭 하락', -2.25], ['소폭 상승 출발 뒤 급락', -6.1], ['…완만한 상승', NaN]])
    assert.equal(f.toneTail(h, p), src.toneTail(h, p), `화면 = 봇: ${h} ${p}`);
  // 왜 움직였나 · 카드 — 그날 진단(10:45 +6.08%에 만든 '…급등')은 지금 +3.31%면 '…상승'
  const q = { code: 'A', name: '샌즈랩', market: 'KR', ok: true, changePct: 3.31, asOf: '2026-11-19T11:20:00+09:00' };
  const lite = { headline: 'AI 보안 플랫폼 선보여 급등', lite: true, at: T('2026-11-19T10:45:00+09:00') };
  ctx.state.analysis.A = lite;
  assert.equal(f.whyOf(q).text, 'AI 보안 플랫폼 선보여 상승', '왜 움직였나');
  f.renderAnalysis(q, lite);
  assert.ok(el.innerHTML.includes('<span class="an-head">AI 보안 플랫폼 선보여 상승</span>'), '카드(한 줄 진단): ' + el.innerHTML);
  f.renderAnalysis(q, { headline: '실적 기대에 급등', summary: '요약', at: lite.at });
  assert.ok(el.innerHTML.includes('<span class="an-head">실적 기대에 상승</span>'), '카드(종합분석): ' + el.innerHTML);
  f.renderAnalysis({ ...q, changePct: 6.2 }, lite);
  assert.ok(el.innerHTML.includes('>AI 보안 플랫폼 선보여 급등</span>'), '5% 넘으면 그대로');
  f.renderAnalysis(q, { ...lite, at: T('2026-11-18T14:00:00+09:00') });
  assert.ok(el.innerHTML.includes('AI 간단 · 11/18') && el.innerHTML.includes('>AI 보안 플랫폼 선보여 급등</span>'), '지난 거래일 진단은 그날 말 그대로: ' + el.innerHTML);
  // 애프터 줄 — 지금 시간외 등락으로
  assert.ok(appJs.includes("text: toneTail(a.text, extOf(q).changePct), at: a.at }"), '애프터 줄');
  // 지난 급등락 기록 — 몫이 없어 그날 진단('…급등', +4.2%)을 그대로 두는 회차에도 기록은 그날 등락에 맞춤
  const r = workspace();
  const b = bud.startBudget(null, NOW_KR), cap = Math.floor(bud.capacity(b, ['model-primary', 'model-fallback']) * b.fraction);
  writeData(r, 'status.json', statusSeed({ 'model-primary': Math.ceil(cap / 2), 'model-fallback': Math.floor(cap / 2) }));
  writeData(r, 'analysis.json', { '005930': { headline: '수주 기대감에 급등', summary: '요약', model: 'model-primary', sig: '7|옛', at: NOW_KR - 10 * MIN, pv: src.ANALYSIS_PV } });
  await pipeline(r, { krAt: NOW_KR });
  assert.equal(read(r, 'analysis.json')['005930']?.headline, '수주 기대감에 급등', '진단은 그대로(몫 없음)');
  assert.equal(read(r, 'moves.json')['005930']?.[0]?.r, '수주 기대감에 상승', '기록은 그날 등락(+4.2%)에 맞춤');
});
await test('큰 소식 기사(89차): 관련 종목마다 그 종목에 걸린 가장 새 기사 하나씩 먼저 · 남은 자리는 새 기사순 · 3건까지 · 보이는 순서는 새 기사순', async () => {
  const now = T('2026-11-19T07:00:00+09:00');
  const h = (t, codes, hAgo) => ({ t, codes, names: codes, ms: now - hAgo * 3600e3, link: 'https://news.example.com/' + encodeURIComponent(t), src: '테스트' });
  const heads = [h('Amazon Anthropic stake worth $150B', ['AMZN'], 1), h('Amazon stock gains on Anthropic', ['AMZN'], 4), h('Amazon and Alphabet to own 28% of Anthropic', ['AMZN'], 5), h('삼성전기 주가…앤트로픽 상장 주목', ['009150'], 20)];
  const out = src.themeOut({ title: '앤트로픽', summary: '', refs: [1, 2, 3, 4] }, heads);
  assert.deepEqual(out.codes, ['AMZN', '009150']);
  assert.deepEqual(out.refs.map((x) => x.t), ['Amazon Anthropic stake worth $150B', 'Amazon stock gains on Anthropic', '삼성전기 주가…앤트로픽 상장 주목'], '삼성전기 기사도 보임: ' + out.refs.map((x) => x.t).join(' / '));
  const one = src.themeOut({ title: 'x', summary: '', refs: [3, 2, 1] }, heads);
  assert.deepEqual(one.refs.map((x) => x.t), ['Amazon Anthropic stake worth $150B', 'Amazon stock gains on Anthropic', 'Amazon and Alphabet to own 28% of Anthropic'], '한 종목이면 새 기사순 3건');
  const many = src.themeOut({ title: 'y', summary: '', refs: [1, 4] }, [h('a', ['A', 'B'], 1), h('b', ['C'], 2), h('c', ['D'], 3), h('d', ['E'], 4)]);
  assert.deepEqual(many.refs.map((x) => x.t), ['a', 'd'], '고른 기사만');
});
await test('넥스트레이드 프리마켓(90차, P11): 국내 개장 전 칸 아래 띠 "NXT 프리 ±x%"(전날 종가 대비 — 체결이 있을 때만)·말풍선·카드 시간외 줄 · 장이 열렸거나 장 구분이 다르면 없음 · 봇은 화면이 쓰는 칸만 저장', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const links = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const c = appJs.slice(appJs.indexOf('// ---------- 내 종목 한눈에'), appJs.indexOf('const THEME_STALE_MS'));
  const f = vm.runInNewContext(`${top}${links}${a}${b}${c}; ({ tileHtml, extRow, extOf })`, { state: { disc: {}, hist: {}, market: {}, analysis: {}, moves: {}, news: {}, cal: null, extwhy: null },
    location: { href: 'https://example.com/' }, URL, lastTimeOf: () => '', kstYmd: () => '' });
  const over = { tradingSessionType: 'PRE_MARKET', overMarketStatus: 'OPEN', overPrice: '196,000', fluctuationsRatio: '0.67', localTradedAt: '2026-11-20T08:35:12.1+09:00', accumulatedTradingVolumeRaw: '152300' };
  const kr = (x) => ({ ok: true, code: '005930', name: '삼성전자', market: 'KR', currency: 'KRW', exch: 'KOSPI', marketStatus: 'PREOPEN', price: 194700, change: 0, changePct: 0, volume: null, asOf: '2026-11-20T08:35:00+09:00', over, ...x });
  const t = f.tileHtml(kr({}));
  assert.ok(t.includes('<span class="t-pct">개장 전</span>') && t.includes('<span class="t-ext up">NXT 프리 +0.67%</span>') && /class="tile flat h0 pend"/.test(t), '칸은 개장 전 그대로 · 아래 띠: ' + t);
  assert.ok(t.includes('넥스트레이드 프리마켓 +0.67%(전날 종가 대비)'), '말풍선: ' + t);
  assert.ok(f.tileHtml(kr({ over: { ...over, fluctuationsRatio: '-1.25', overPrice: '192,266' } })).includes('<span class="t-ext down">NXT 프리 -1.25%</span>'), '내리면 파랑');
  assert.ok(!f.tileHtml(kr({ over: { ...over, accumulatedTradingVolumeRaw: '' } })).includes('t-ext'), '체결 없음(수능일처럼 안 열린 날)');
  assert.ok(!f.tileHtml(kr({ over: { ...over, tradingSessionType: 'AFTER_MARKET' } })).includes('t-ext'), '장 구분이 다름(밤사이 남은 애프터마켓 값)');
  assert.ok(!f.tileHtml(kr({ over: { ...over, overMarketStatus: 'PREOPEN' } })).includes('t-ext'), '넥스트레이드도 개장 전');
  assert.ok(!f.tileHtml(kr({ marketStatus: 'OPEN', volume: 10, changePct: 0.5 })).includes('NXT'), '장이 열리면 정규장');
  assert.equal(f.extOf({ ...kr({}), market: 'US', currency: 'USD' }), null, '국내만');
  const row = f.extRow(kr({}));
  assert.ok(row.includes('>넥스트레이드 프리마켓</span>') && row.includes('<b>196,000</b>') && row.includes('+1,300 (+0.67%)'), '카드 시간외 줄: ' + row);
  // 봇 — 화면이 쓰는 칸만(그 밖의 시가·누적 거래대금 등은 뺌)
  assert.deepEqual(JSON.parse(JSON.stringify(src.overOf({ ...over, openPrice: '197,800', accumulatedTradingValue: '1조', tradableStatus: 'tradable', compareToPreviousPrice: { code: '2', name: 'RISING' } }))),
    { ...over, compareToPreviousPrice: 'RISING' }, '화면이 쓰는 칸만');
});
await test('새로고침 버튼(91·92차): 누르면 아이콘이 돎(끝날 때까지)·겹쳐 눌러도 한 번 · 끝나면 버튼 아래 알림창 — 새 데이터를 반영했어요·이미 최신이에요 2초, 시세를 못 받으면 새로고침하지 못했어요 3초 · 버튼 가운데·화면 안 · 시계는 확인 시각(분까지)', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const html = fs.readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8');
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8');
  const blk = appJs.slice(appJs.indexOf('// ---------- 새로고침 버튼·알림(91·92차)'), appJs.indexOf('async function tick('));
  const el = (x = {}) => { const cls = new Set(); return { innerHTML: '', textContent: '', title: '', style: {}, cls, attrs: {}, ...x,
    classList: { add: (c) => cls.add(c), remove: (c) => cls.delete(c), contains: (c) => cls.has(c), toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)) },
    setAttribute(k, v) { this.attrs[k] = v; }, removeAttribute(k) { delete this.attrs[k]; } }; };
  const use = el(), msg = el();
  const toast = el({ offsetWidth: 190, querySelector: (s) => (s === 'use' ? use : s === '.rf-msg' ? msg : null) });
  let rect = { left: 1040, width: 34, bottom: 44 };
  const clock = el(), btn = el({ getBoundingClientRect: () => rect }), bar = el({ getBoundingClientRect: () => ({ bottom: 55 }) });
  const doc = { documentElement: { clientWidth: 1280 } }, hides = [];
  let ticks = 0, add = 0, fail = false, boom = false;
  const ctx = { $: (s) => ({ '#clock': clock, '#refreshBtn': btn, '#rfToast': toast, '.topbar': bar })[s] || null, state: { checkedAt: 1 }, console: { warn() {} }, document: doc, _netFetches: 0,
    setTimeout: (fn, ms) => { if (ms >= 1000) { hides.push({ fn, ms }); return hides.length; } return setTimeout(fn, ms); }, clearTimeout: () => {},
    tick: async (full) => { ticks++; assert.equal(full, true, '끝까지 기다리는 새로고침'); if (boom) throw new Error('x'); ctx._netFetches += add;
      if (fail) { clock.textContent = '갱신 실패'; clock.classList.add('warn'); } else ctx.state.checkedAt += 1000; } };
  const f = vm.runInNewContext(`${blk}; ({ refreshNow, renderClock, showRefreshToast })`, ctx);
  add = 2;
  const p = f.refreshNow();
  assert.ok(btn.cls.has('busy') && btn.attrs['aria-busy'] === 'true', '누르는 즉시 아이콘이 돎');
  const p2 = f.refreshNow(); // 도는 중에 또 누름
  await Promise.all([p, p2]);
  assert.equal(ticks, 1, '겹쳐 눌러도 한 번');
  assert.ok(!btn.cls.has('busy') && !('aria-busy' in btn.attrs), '끝나면 멈춤');
  assert.ok(toast.cls.has('show') && !toast.cls.has('bad') && use.attrs.href === '#i-ok' && msg.textContent === '새 데이터를 반영했어요', '알림창 — 새 데이터: ' + msg.textContent);
  assert.deepEqual([toast.style.left, toast.style.top], ['962px', '63px'], '버튼 가운데·상단바 바로 아래');
  assert.equal(hides.at(-1).ms, 2000, '2초 뒤');
  hides.at(-1).fn();
  assert.ok(!toast.cls.has('show'), '사라짐');
  add = 0;
  await f.refreshNow();
  assert.ok(toast.cls.has('show') && msg.textContent === '이미 최신이에요', '이미 최신: ' + msg.textContent);
  // 화면 밖으로 나가지 않게 — 오른쪽(휴대폰 좁은 화면)·왼쪽 끝 12px 안
  doc.documentElement.clientWidth = 390; rect = { left: 256, width: 30, bottom: 42 }; toast.offsetWidth = 260;
  f.showRefreshToast(true, '이미 최신이에요');
  assert.equal(toast.style.left, '118px', '오른쪽 끝 12px 안');
  rect = { left: 10, width: 30, bottom: 42 };
  f.showRefreshToast(true, '이미 최신이에요');
  assert.equal(toast.style.left, '12px', '왼쪽 끝 12px 안');
  doc.documentElement.clientWidth = 1280; rect = { left: 1040, width: 34, bottom: 44 }; toast.offsetWidth = 190;
  // 실패 — 시세를 못 받음(시계는 갱신 실패 그대로)·새로고침 중 오류
  fail = true;
  await f.refreshNow();
  assert.ok(toast.cls.has('bad') && use.attrs.href === '#i-alert' && msg.textContent === '새로고침하지 못했어요' && hides.at(-1).ms === 3000, '실패 3초: ' + msg.textContent);
  assert.equal(clock.textContent, '갱신 실패', '시계는 갱신 실패 그대로');
  fail = false; boom = true;
  await f.refreshNow();
  assert.ok(toast.cls.has('bad') && msg.textContent === '새로고침하지 못했어요' && !btn.cls.has('busy'), '새로고침 중 오류도 못 함(아이콘은 멈춤)');
  boom = false;
  await f.refreshNow();
  assert.ok(!toast.cls.has('bad') && use.attrs.href === '#i-ok' && msg.textContent === '이미 최신이에요', '다시 되면 초록 체크');
  // 시계 — 확인 시각(분까지)·경고 지움
  f.renderClock();
  assert.ok(/^<span class="clock-l">확인 <\/span>\d{2}:\d{2}$/.test(clock.innerHTML) && !clock.cls.has('warn'), '시계: ' + clock.innerHTML);
  // 화면·스타일 — 알림창 자리(읽어 주는 상태 영역)·아이콘 두 개·아이콘 색(밝은 화면·어두운 화면·기기 설정 세 곳)
  assert.ok(html.includes('<div id="rfToast" class="rf-toast" role="status" aria-live="polite">') && html.includes('<symbol id="i-ok"') && html.includes('<symbol id="i-alert"'), '알림창 자리·아이콘');
  assert.ok(css.includes('.rf-toast.show {') && (css.match(/--toast-ok:/g) || []).length === 3 && (css.match(/--toast-bad:/g) || []).length === 3, '보임·색 세 곳');
  const clockOnLoad = appJs.includes('state.checkedAt = Date.now();\r\n  renderClock();') || appJs.includes('state.checkedAt = Date.now();\n  renderClock();');
  assert.ok(appJs.includes("$('#refreshBtn')?.addEventListener('click', refreshNow);") && appJs.includes('if (full) await q;') && clockOnLoad, '버튼·끝까지 기다림·시세 받을 때 시계');
});
await test('넥스트레이드 애프터마켓(95차): 정규장 마감 뒤 30분처럼 시간외 가격이 없을 때 그날 마감 뒤 넥스트레이드 애프터마켓 체결가를 시간외 줄로(정규장 종가 대비) · 첫 회차·다음 회차 · 장 구분·거래량·체결 시각이 맞을 때만 · 30분 뒤 시간외 가격이 나오면 그것 · 카드 말풍선에 출처', async () => {
  const at = (hm) => T('2026-10-15T' + hm + ':00+09:00');
  const kr = (root) => read(root, 'quotes.json').quotes.find((q) => q.code === '005930');
  const nxt = (o = {}) => ({ overMarketPriceInfo: { tradingSessionType: 'AFTER_MARKET', overMarketStatus: 'OPEN', overPrice: '69,800', fluctuationsRatio: '3.90', accumulatedTradingVolumeRaw: '12345', localTradedAt: '2026-10-15T15:44:00+09:00', ...o } });
  const want = { session: 'post', src: 'nxt', price: 69800, change: -200, changePct: -0.29, at: at('15:44') };
  // ① 마감 뒤 첫 회차(네이버 시각 15:30 — 종가 고정) · 넥스트레이드 애프터마켓 15:44 체결 69,800원 → 시간외 줄(정규장 종가 70,000원 대비 -0.29%)
  const r1 = workspace();
  await pipeline(r1, { idxStatus: 'CLOSE', krAt: at('15:30'), krExtra: { '005930': nxt() } }, at('15:45'));
  assert.deepEqual([kr(r1).price, kr(r1).closeFix, kr(r1).ext], [70000, 1, want], JSON.stringify(kr(r1)));
  // ② 다음 회차(직전 파일이 종가 고정 · 네이버 시각 그대로 15:30) — 정규장 종가를 지키고 시간외 줄은 넥스트레이드
  const r2 = workspace();
  writeData(r2, 'quotes.json', { quotes: [{ ...kr(r1), ext: undefined }] });
  await pipeline(r2, { idxStatus: 'CLOSE', krAt: at('15:30'), krExtra: { '005930': nxt({ overPrice: '70,300', localTradedAt: '2026-10-15T15:52:00+09:00' }) } }, at('15:53'));
  assert.deepEqual([kr(r2).price, kr(r2).changePct, kr(r2).ext], [70000, 4.2, { ...want, price: 70300, change: 300, changePct: 0.43, at: at('15:52') }], JSON.stringify(kr(r2)));
  // ③ 맞지 않으면 없음 — 장 구분이 다름·거래량 없음·마감 전 체결·다른 날 체결·넥스트레이드 칸 없음
  for (const [why, o] of [['장 구분', { tradingSessionType: 'REGULAR_MARKET' }], ['거래량', { accumulatedTradingVolumeRaw: '' }], ['마감 전 체결', { localTradedAt: '2026-10-15T15:20:00+09:00' }],
    ['다른 날 체결', { localTradedAt: '2026-10-14T19:50:00+09:00' }]]) {
    const r = workspace();
    await pipeline(r, { idxStatus: 'CLOSE', krAt: at('15:30'), krExtra: { '005930': nxt(o) } }, at('15:45'));
    assert.equal('ext' in kr(r), false, why);
  }
  const r3 = workspace();
  await pipeline(r3, { idxStatus: 'CLOSE', krAt: at('15:30') }, at('15:45'));
  assert.equal('ext' in kr(r3), false, '넥스트레이드 칸 없음(넥스트레이드 종목 아님)');
  // ④ 30분 뒤 시간외 가격(네이버 17:00 71,000원)이 나오면 그것(넥스트레이드 값이 있어도)
  const r4 = workspace();
  writeData(r4, 'quotes.json', { quotes: [{ ...kr(r1), ext: undefined }] });
  await pipeline(r4, { idxStatus: 'CLOSE', krAt: at('17:00'), krExtra: { '005930': { closePrice: '71,000', ...nxt({ localTradedAt: '2026-10-15T16:59:00+09:00' }) } } }, at('17:01'));
  assert.deepEqual(kr(r4).ext, { session: 'post', price: 71000, change: 1000, changePct: 1.43, at: at('17:00') }, '시간외 가격 그대로');
  // 화면 — 카드 시간외 줄은 '시간외' 그대로, 말풍선에 출처
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const body = appJs.slice(appJs.indexOf('function extRow('), appJs.indexOf('// 큰 등락 옆 \'정규장 종가\'(76차)'));
  const stubs = 'const extOf = (q) => q.ext ? { ...q.ext, label: "시간외", short: "시간외" } : null; const fmtAiTime = () => "15:44"; const marketOf = () => "KR"; const extReason = () => null; const WHY_MIN = 2;'
    + ' const dirClass = (v) => (v > 0 ? "up" : v < 0 ? "down" : "flat"); const fmtPrice = (o) => String(o.price); const fmtChange = (o) => String(o.change); const fmtPct = (v) => `${v}%`; const esc = (s) => String(s); const extLink = () => "";';
  const g = vm.runInNewContext(stubs + body + '; ({ extRow })', {});
  const row = g.extRow({ code: '005930', currency: 'KRW', ext: want });
  assert.ok(row.includes('title="넥스트레이드 애프터마켓 체결가') && row.includes('<span class="ext-label">시간외</span>'), row);
  assert.ok(g.extRow({ code: '005930', currency: 'KRW', ext: { ...want, src: undefined } }).includes('title="정규장 밖(시간외) 거래 가격 — 등락은 정규장 종가 대비"'), '네이버 시간외 가격은 예전 말풍선');
});
await test('시간외 시장 칸(80차): 국내 시세에 네이버 overMarketPriceInfo(넥스트레이드 프리·애프터마켓 등)를 그대로 남김 — 글자·숫자 칸은 그대로, 객체 칸은 name · 없으면 안 붙음', async () => {
  const over = { tradingSessionType: 'PRE_MARKET', overMarketStatus: 'OPEN', overPrice: '71,500', compareToPreviousClosePrice: '1,500', fluctuationsRatio: '2.14',
    compareToPreviousPrice: { code: '2', text: '상승', name: 'RISING' }, localTradedAt: '2026-10-15T08:40:00+09:00', tradeStopType: { code: '1', text: '운영', name: 'TRADING' }, list: [1, 2], nothing: null };
  assert.deepEqual(src.overOf(over), { tradingSessionType: 'PRE_MARKET', overMarketStatus: 'OPEN', overPrice: '71,500', compareToPreviousClosePrice: '1,500', fluctuationsRatio: '2.14',
    compareToPreviousPrice: 'RISING', localTradedAt: '2026-10-15T08:40:00+09:00', tradeStopType: 'TRADING' }, '글자·숫자 그대로 · 객체는 name · 목록·빈 값은 뺌');
  assert.equal(src.overOf(null), null);
  assert.equal(src.overOf({ a: null, b: [] }), null, '남길 칸이 없으면 없음');
  const root = workspace();
  await pipeline(root, { krExtra: { '005930': { overMarketPriceInfo: over } } });
  const q = read(root, 'quotes.json').quotes;
  assert.deepEqual(q.find((x) => x.code === '005930').over, src.overOf(over), '시세 파일에 남김');
  assert.equal('over' in q.find((x) => x.code === '000660'), false, '칸이 없는 종목은 안 붙음');
});
await test('AI 재분석(81차): 장중 기사만 바뀌면(등락 조금·수급·공시 그대로) 직전 분석 1시간 안엔 그대로 · 1시간 지나면 다시 · 새 공시는 바로 · 장이 끝나면 지금처럼', async () => {
  assert.equal(util.newsOnlySig('4|f|기사A', '4|f|기사B'), true, '기사만 바뀜');
  assert.equal(util.newsOnlySig('4|f|기사A|d:1', '5|f|기사B|d:1'), true, '등락 조금 · 공시 그대로');
  assert.equal(util.newsOnlySig('4|f|기사A', '4|f|기사A'), false, '기사도 같음 — 같은 입력');
  assert.equal(util.newsOnlySig('4|f|기사A', '4|g|기사B'), false, '수급이 바뀌면 아님');
  assert.equal(util.newsOnlySig('4|f|기사A|d:1', '4|f|기사B|d:2'), false, '새 공시면 아님');
  assert.equal(util.newsOnlySig('4|f|기사A', '4|f|기사B|d:2'), false, '공시가 생기면 아님');
  assert.equal(util.newsOnlySig('3|f|기사A', '5|f|기사B'), false, '등락 크게');
  assert.equal(util.newsOnlySig('3|f|기사A', '-3|f|기사B'), false, '방향 바뀜');
  assert.equal(util.newsOnlySig('5|f|기사A', '6|f|기사B'), false, '5% 선');
  assert.equal(util.newsOnlySig(null, '4|f|기사B'), false);
  // 봇 — 장중 분석 → 20분 뒤 새 기사만 그대로 → 70분 뒤 새 기사 다시 → 마감 뒤 등락 구간·기사 바뀜은 바로
  const stockCalls = () => NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && b.includes("'삼성전자'이(가)")).length;
  const r = workspace();
  await pipeline(r, { krPct: { '005930': 4.2, '000660': 0.3 }, krAt: NOW_KR, newsTag: 'a' });
  assert.equal(stockCalls(), 1);
  await pipeline(r, { krPct: { '005930': 4.2, '000660': 0.3 }, krAt: NOW_KR + 20 * MIN, newsTag: 'b' }, NOW_KR + 20 * MIN);
  assert.equal(stockCalls(), 0, '20분 — 기사만 바뀜 · 그대로');
  await pipeline(r, { krPct: { '005930': 4.2, '000660': 0.3 }, krAt: NOW_KR + 70 * MIN, newsTag: 'c' }, NOW_KR + 70 * MIN);
  assert.equal(stockCalls(), 1, '70분 — 직전 분석 1시간 넘음 · 다시');
  await pipeline(r, { krPct: { '005930': 5.4, '000660': 0.3 }, krAt: NOW_KR + 80 * MIN, newsTag: 'd', krStatus: 'CLOSE' }, NOW_KR + 80 * MIN);
  assert.equal(stockCalls(), 1, '마감 뒤 — 등락 구간(4→5)·기사 바뀜이면 1시간 안이어도 한 번 다시');
});
await test('AI 지시(82차): 내린 날 최근 크게 오르지 않았으면(1주 +8%·1개월 +15% 미만) "차익 실현" 금지 · 오른 날 최근 크게 내리지 않았으면 "저가 매수" 금지 — 실제 숫자와 함께 · 급등·급락 뒤엔 그 말 없음', async () => {
  src.resetState(); src.setAiBudget(null);
  const dates = Array.from({ length: 30 }, (_, i) => T('2026-10-01T00:00:00Z') + i * 86400e3);
  const bodyOf = async (m1Base, w1Base, pct) => {
    const closes = dates.map(() => 100); closes[8] = m1Base; closes[24] = w1Base;
    NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
    const quote = { ok: true, code: 'NVDA', market: 'US', name: '엔비디아', currency: 'USD', price: 100, changePct: pct, high: 101, low: 99, marketStatus: 'CLOSE', asOf: '2026-10-29T20:00:00Z' };
    await src.aiStockAnalysis({ quote, news: { ok: true, items: [] }, flow: null, history: { closes, dates }, disclosures: null, schedule: [], now: T('2026-10-31T10:00:00+09:00') });
    return NET.bodies.find((b, i) => isGemini(NET.calls[i])) || '';
  };
  let b = await bodyOf(140, 108.7, -2.1);
  assert.ok(b.includes("최근 크게 오르지 않았다(1주 -8.0% · 1개월 -28.6%) — '차익 실현'·'차익 매물'로 쓰지 말 것"), '내린 날 · 계속 내리던 종목: ' + b.slice(0, 1600));
  b = await bodyOf(68.5, 104, -2.1);
  assert.ok(!b.includes('최근 크게 오르지 않았다') && !b.includes('최근 크게 내리지 않았다'), '1개월 +46% 급등 뒤엔 차익 실현 금지 안 함');
  b = await bodyOf(95, 98, 3.2);
  assert.ok(b.includes("최근 크게 내리지 않았다(1주 +2.0% · 1개월 +5.3%) — '저가 매수'로 쓰지 말 것"), '오른 날 · 크게 내린 적 없는 종목');
  b = await bodyOf(125, 101, 3.2);
  assert.ok(!b.includes('최근 크게 내리지 않았다'), '1개월 -20% 급락 뒤엔 저가 매수 금지 안 함');
  NET.routes = routes(); NET.calls = []; NET.bodies = [];
  await src.aiStockAnalysis({ quote: { ok: true, code: 'NVDA', market: 'US', name: '엔비디아', currency: 'USD', price: 100, changePct: -2.1, asOf: '2026-10-30T20:00:00Z' }, news: { ok: true, items: [] }, flow: null, history: null, disclosures: null, schedule: [], now: T('2026-10-31T10:00:00+09:00') });
  assert.ok(!(NET.bodies.find((x, i) => isGemini(NET.calls[i])) || '').includes('최근 크게'), '과거 시세가 없으면 없음');
});
await test('시장 일정(83차): FOMC·미국 CPI·금통위·휴장·조기 폐장·늦은 개장·선물옵션 만기 — 한국 시각(서머타임 반영) · 휴장이면 만기를 앞 영업일로 · 국내 만기는 휴장일을 아는 기간까지 · 판(mv)이 바뀌면 바로 다시 · 미국 실적은 한국 시각도 · 화면 짧은 말·거르기', async () => {
  const cal = await import('./calendar.mjs');
  const ev = cal.marketEvents('20261101', '20271231');
  const one = (d, w) => ev.find((e) => e.d === d && e.w === w);
  assert.deepEqual(JSON.parse(JSON.stringify(one('20261209', 'FOMC'))), { d: '20261209', k: 'mkt', c: '', n: '미국 연준', m: 'US', w: 'FOMC', t: 'FOMC 금리 결정', s: '한국 12/10 새벽 4시 발표', kd: '20261210', b: '새벽 4시 FOMC 금리 결정', at: Date.parse('2026-12-10T04:00:00+09:00') });
  assert.equal(one('20270317', 'FOMC').s, '한국 3/18 새벽 3시 발표', '서머타임(3/14~)이면 한 시간 앞');
  assert.equal(ev.some((e) => e.w === 'FOMC' && e.d === '20271027'), false, '10/26~27 전략 회의는 결정 없음');
  assert.equal(one('20261210', '미국 CPI').s, '한국 12/10 밤 10시 30분');
  assert.equal(one('20270310', '미국 CPI').s, '한국 3/10 밤 10시 30분', '서머타임 전');
  assert.equal(one('20270413', '미국 CPI').s, '한국 4/13 밤 9시 30분', '서머타임');
  assert.equal(one('20261204', '미국 고용').s, '한국 12/4 밤 10시 30분', '고용보고서(BLS 일정표)');
  assert.equal(one('20270402', '미국 고용').s, '한국 4/2 밤 9시 30분', '고용보고서 — 서머타임');
  assert.deepEqual([one('20261126', '금통위').m, one('20261126', '금통위').t], ['KR', '기준금리 결정(금통위)']);
  assert.equal(one('20261126', '미국 휴장').t, '휴장 — 추수감사절');
  assert.equal(one('20261127', '미국 조기 폐장').s, '한국 11/28 새벽 3시');
  assert.equal(one('20261231', '국내 휴장').t, '휴장 — 연말 휴장');
  assert.deepEqual([one('20261119', '국내 늦은 개장').t, one('20261119', '국내 늦은 개장').s], ['10:00 개장 · 16:30 마감', '수능일']);
  assert.equal(one('20261210', '국내 동시 만기').t, '선물·옵션 동시 만기일', '12월 둘째 목요일 — 분기 동시 만기');
  assert.ok(one('20270114', '국내 옵션 만기'), '1월 둘째 목요일');
  assert.ok(!ev.some((e) => /^국내 .*만기$/.test(e.w) && e.d > '20270331'), '국내 만기는 휴장일을 아는 기간(3월)까지만');
  assert.ok(one('20261120', '미국 옵션 만기') && one('20261218', '미국 동시 만기'), '미국 셋째 금요일 · 분기 동시 만기');
  assert.ok(one('20270617', '미국 동시 만기') && !one('20270618', '미국 동시 만기'), '셋째 금요일이 휴장(노예 해방 기념일 대체)이면 목요일');
  assert.equal(cal.marketEvents('20261201', '20261231').some((e) => e.d === '20261126'), false, '기간 밖은 뺌');
  // 판(mv)이 바뀌면 3시간을 기다리지 않고 다시
  assert.equal(cal.calendarDue({ at: NOW_KR - 3600e3, codes: ['AAPL'], pv: cal.PARSER_V, mv: cal.MKT_V }, [{ code: 'AAPL' }], NOW_KR), false);
  assert.equal(cal.calendarDue({ at: NOW_KR - 3600e3, codes: ['AAPL'], pv: cal.PARSER_V }, [{ code: 'AAPL' }], NOW_KR), true, '시장 일정 판이 없는 예전 달력은 바로 다시');
  // 봇 — 달력에 시장 일정·판, 미국 실적은 한국 시각
  const r = workspace([{ code: 'AAPL', market: 'US', name: '애플' }]);
  await pipeline(r, {}, NOW_KR, { calendar: true });
  const c = read(r, 'calendar.json');
  assert.equal(c.mv, cal.MKT_V);
  assert.ok(c.events.some((e) => e.k === 'mkt' && e.w === 'FOMC' && e.d === '20261209'), '달력에 FOMC');
  assert.equal(c.events.find((e) => e.c === 'AAPL' && e.k === 'earn').s, '미국 장 마감 뒤(한국 11/3 새벽)');
  assert.deepEqual(c.events.filter((e) => e.d === '20261225' && e.k === 'mkt').map((e) => e.w).sort(), ['국내 휴장', '미국 휴장'], '국내·미국 같은 이름의 휴장도 둘 다(84차 — 11/18 실제 달력에서 국내 성탄절·새해 휴장이 빠졌다)');
  assert.deepEqual(cal.finalizeEvents([{ d: '20261210', k: 'earn', c: 'AAPL', n: '애플', m: 'US', t: '실적 발표' }, one('20261210', '미국 CPI')]).map((e) => e.k), ['mkt', 'earn'], '그날 맨 앞은 시장 일정');
  // 화면 — 짧은 말·거르기(종목을 고르면 시장 일정은 빠짐)
  const vm = await import('node:vm');
  const js = fs.readFileSync(new URL('../docs/calendar.js', import.meta.url), 'utf8');
  const f = vm.runInNewContext(`${js.slice(js.indexOf('// ---------- 계산'), js.indexOf('// ---------- 화면'))}; ({ passFilter, cellWord, groupOf, DEFAULT_GROUPS, upcomingOf })`, {});
  // 옆 칸 다가오는 일정 — 내일부터 2주 안 16건까지, 전체 수는 따로(넘치면 '목록으로 모두 보기')
  const evs = Array.from({ length: 20 }, (_, i) => ({ d: `202611${String(19 + (i % 10)).padStart(2, '0')}`, k: 'earn' })).concat([{ d: '20261118', k: 'earn' }, { d: '20261203', k: 'earn' }]);
  const up = f.upcomingOf(evs, '20261118');
  assert.deepEqual([up.list.length, up.total], [16, 20], '오늘·2주 뒤(12/3)는 빼고 20건 중 16건');
  assert.deepEqual([f.upcomingOf(evs.slice(0, 5), '20261118').list.length, f.upcomingOf(evs.slice(0, 5), '20261118').total], [5, 5]);
  const m = one('20261209', 'FOMC');
  assert.equal(f.cellWord(m), 'FOMC');
  assert.equal(f.groupOf(m), 'mkt');
  assert.ok(f.DEFAULT_GROUPS.includes('mkt'), '기본으로 보임');
  assert.equal(f.passFilter(m, { mkt: 'all', code: '', groups: new Set(['mkt']) }), true);
  assert.equal(f.passFilter(m, { mkt: 'KR', code: '', groups: new Set(['mkt']) }), false, '시장 거르기 — 미국 일정');
  assert.equal(f.passFilter(m, { mkt: 'all', code: 'AAPL', groups: new Set(['mkt']) }), false, '종목을 고르면 빠짐');
});
await test('한눈에 시장 일정(84차): 봇이 한국 날짜(kd)·짧은 말(b)을 붙임(달 옵션 만기는 없음) · 화면은 그 시장의 오늘·내일만 — 오늘·내일 말 · 순서 · 다른 시장·지난 날·모레는 뺌', async () => {
  const cal = await import('./calendar.mjs');
  const ev = cal.marketEvents('20261101', '20271231');
  const one = (d, w) => ev.find((e) => e.d === d && e.w === w);
  assert.deepEqual([one('20261210', '미국 CPI').kd, one('20261210', '미국 CPI').b], ['20261210', '밤 10시 30분 미국 CPI 발표']);
  assert.deepEqual([one('20270402', '미국 고용').kd, one('20270402', '미국 고용').b], ['20270402', '밤 9시 30분 미국 고용보고서']);
  assert.deepEqual([one('20261127', '미국 조기 폐장').kd, one('20261127', '미국 조기 폐장').b], ['20261128', '새벽 3시 미국 조기 폐장(추수감사절 다음 날)'], '한국 날짜는 다음 날 새벽');
  assert.deepEqual([one('20261126', '미국 휴장').kd, one('20261126', '미국 휴장').b], ['20261126', '밤 미국 휴장(추수감사절)']);
  assert.equal(one('20261126', '금통위').b, '오전 10시쯤 금통위 기준금리 결정');
  assert.equal(one('20261231', '국내 휴장').b, '국내 휴장(연말 휴장)');
  assert.equal(one('20261119', '국내 늦은 개장').b, '국내 10:00 개장·16:30 마감(수능일)');
  assert.equal(one('20261210', '국내 동시 만기').b, '국내 선물·옵션 동시 만기');
  assert.equal(one('20261218', '미국 동시 만기').b, '밤 미국 선물·옵션 동시 만기');
  assert.ok(!one('20270114', '국내 옵션 만기').b && !one('20261120', '미국 옵션 만기').b, '달 옵션 만기는 한눈에 없음');
  // 화면
  const vm = await import('node:vm');
  const js = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const f = vm.runInNewContext(`${js.slice(js.indexOf('// 시장 일정 한 줄(84차)'), js.indexOf('// ---------- 데이터 지연 경고'))}; ({ mktSched })`, {});
  const at = (s) => Date.parse(s);
  const run = (list, key, ms) => [...f.mktSched(list, key, ms)]; // vm 쪽 배열 → 이 쪽 배열
  const txt = (key, ms) => run(ev, key, ms).map((x) => x.text);
  assert.deepEqual(txt('US', at('2026-12-09T12:00:00+09:00')), ['내일 새벽 4시 FOMC 금리 결정', '내일 밤 10시 30분 미국 CPI 발표'], '뉴욕 12/9 FOMC는 한국 12/10 새벽');
  assert.deepEqual(txt('US', at('2026-12-10T08:00:00+09:00')), ['오늘 새벽 4시 FOMC 금리 결정 발표됨', '오늘 밤 10시 30분 미국 CPI 발표'], '발표 시각이 지난 FOMC는 발표됨(192차)');
  assert.deepEqual(txt('US', at('2026-12-10T03:59:00+09:00')), ['오늘 새벽 4시 FOMC 금리 결정', '오늘 밤 10시 30분 미국 CPI 발표'], '발표 1분 전은 그대로');
  assert.deepEqual(txt('US', at('2026-12-10T22:30:00+09:00')), ['오늘 새벽 4시 FOMC 금리 결정 발표됨', '오늘 밤 10시 30분 미국 CPI 발표됨'], "'…발표'로 끝나면 '…발표됨'('발표 발표됨' 아님)");
  assert.deepEqual(run(ev, 'US', at('2026-12-10T08:00:00+09:00')).map((x) => x.past), [true, false], '지난 일정 표시(옅게)');
  assert.deepEqual(txt('KR', at('2026-11-26T10:30:00+09:00')), ['오늘 오전 10시쯤 금통위 기준금리 결정 발표됨']);
  assert.deepEqual(txt('US', at('2026-11-26T23:59:00+09:00')), ['오늘 밤 미국 휴장(추수감사절)'], '시각이 없는 일정(휴장)은 그대로');
  assert.deepEqual(txt('KR', at('2026-12-09T12:00:00+09:00')), ['내일 국내 선물·옵션 동시 만기'], '국내 묶음엔 국내 일정만');
  assert.deepEqual(txt('KR', at('2026-11-25T23:59:00+09:00')), ['내일 오전 10시쯤 금통위 기준금리 결정']);
  assert.deepEqual(txt('US', at('2026-11-26T09:00:00+09:00')), ['오늘 밤 미국 휴장(추수감사절)']);
  assert.deepEqual(txt('US', at('2026-11-27T09:00:00+09:00')), ['내일 새벽 3시 미국 조기 폐장(추수감사절 다음 날)'], '휴장 날은 지났고 조기 폐장은 내일 새벽');
  assert.deepEqual(txt('KR', at('2026-12-07T12:00:00+09:00')), [], '모레(12/10)는 아직');
  assert.deepEqual(txt('US', at('2026-12-11T12:00:00+09:00')), [], '지난 날은 뺌');
  assert.deepEqual(run(ev, 'US', at('2026-12-10T08:00:00+09:00')).map((x) => x.d), ['20261209', '20261210'], '누르면 달력의 그 날(뉴욕 날짜)');
  assert.deepEqual(run(null, 'US', at('2026-12-10T08:00:00+09:00')), []);
  const two = [{ k: 'mkt', m: 'US', d: '20261209', kd: '20261210', b: '나중' }, { k: 'mkt', m: 'US', d: '20261209', kd: '20261209', b: '먼저' }];
  assert.deepEqual(run(two, 'US', at('2026-12-09T12:00:00+09:00')).map((x) => x.text), ['오늘 먼저', '내일 나중'], '한국 날짜순');
});
await test('AI 분석 대기 안내(app.js): 상태별 [지금 상태, 이유] · 순서 대기면 다음 분석 시각 · 키가 없거나 상태를 모르면 안내 안 함', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ aiWaitText })`, {});
  const t = (ai, next) => { const w = f.aiWaitText(ai, next); return w && w.join(' | '); };
  assert.equal(t({ state: 'wait' }, '12:10부터'), '대기 중 — 다음 분석 12:10부터 | 무료 한도를 장 시간에 나눠 쓰는 중');
  assert.equal(t({ state: 'wait' }), '대기 중 — 순서 기다리는 중 | 무료 한도를 장 시간에 나눠 쓰는 중');
  assert.match(t({ state: 'quota' }), /무료 한도를 다 씀/);
  assert.match(t({ state: 'auth' }), /설정 확인/);
  assert.match(t({ state: 'no-model' }), /설정 확인/);
  assert.match(t({ state: 'error' }), /응답 오류/);
  assert.match(t({ state: 'ok' }), /곧 분석/);
  assert.match(t({ state: 'idle' }), /곧 분석/);
  assert.equal(t({ state: 'off' }), null, 'AI 키가 없으면 안내 안 함');
  assert.equal(t(null), null, '상태를 모르면 안내 안 함');
});
await test('다음 일정(app.js): 2주 안 가장 가까운 날 · 그날 두 개까지(시각·미국 장 전후) · 지난 공시·이미 낸 실적 공시·지난 날 빼고 · 나머지 수 · 없으면 없음', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ nextSchedule })`, {});
  const E = (d, k, t, x = {}) => ({ d, c: '005930', m: 'KR', k, t, ...x }); // 달력 데이터처럼 날짜·종류 순
  const ev = [E('20261014', 'ir', '기업설명회(IR)'), E('20261015', 'earn', '실적 공시'), E('20261015', 'disc', '단일판매ㆍ공급계약체결'),
    { d: '20261016', c: '000660', m: 'KR', k: 'ir', t: '기업설명회(IR)' },
    E('20261020', 'earn', '3분기 실적 발표 예정'), E('20261020', 'ir', '기업설명회(IR)', { tm: '15:45' }), E('20261020', 'meet', '주총 기준일'),
    E('20261027', 'div', '배당 기준일'), E('20261030', 'cap', '자사주 매입 끝'),
    { d: '20261102', c: 'AAPL', m: 'US', k: 'earn', t: '실적 발표(예상일)', s: '미국 장 마감 뒤', est: true }];
  const n = (...a) => JSON.parse(JSON.stringify(f.nextSchedule(...a)));
  assert.deepEqual(n(ev, '005930', '20261015'), { d: '20261020', dd: 5, items: ['3분기 실적 발표 예정', '기업설명회(IR) 15:45'], more: 2 },
    '어제 일정·이미 낸 실적 공시·지난 공시·다른 종목은 빼고 그날 셋 중 둘 + 나머지(그날 1·10/27 1) — 10/30은 2주 밖');
  assert.deepEqual(n(ev, '005930', '20261020'), { d: '20261020', dd: 0, items: ['3분기 실적 발표 예정', '기업설명회(IR) 15:45'], more: 3 }, '오늘 일정');
  assert.deepEqual(n(ev, 'AAPL', '20261030'), { d: '20261102', dd: 3, items: ['실적 발표(예상일) · 미국 장 마감 뒤'], more: 0 }, '미국 실적은 장 전·후');
  assert.equal(f.nextSchedule(ev, '005930', '20261031'), null, '2주 안에 없음');
  assert.equal(f.nextSchedule(null, '005930', '20261015'), null);
  assert.equal(f.nextSchedule(ev, '005930', ''), null);
});
await test('지난 AI 분석(app.js): 지금 시세의 거래일에 만든 분석만 "왜 움직였나" 이유로 · 전날 분석이면 오늘 뉴스 · 미국은 뉴욕 날짜 · 시각 모르면 그대로', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function whyOf('), appJs.indexOf('function tileHtml('));
  const ctx = { state: { analysis: {}, news: {} }, keyDiscToday: () => null };
  const f = vm.runInNewContext(`${block}\n${why}; ({ aiFresh, whyOf })`, ctx);
  const at = (iso) => Date.parse(iso);
  const q = { code: 'A', name: '가나', market: 'KR', ok: true, changePct: -3.1, asOf: '2026-10-23T09:05:00+09:00' };
  assert.equal(f.aiFresh(q, { headline: 'x', at: at('2026-10-23T09:01:00+09:00') }), true, '같은 거래일');
  assert.equal(f.aiFresh(q, { headline: 'x', at: at('2026-10-22T15:20:00+09:00') }), false, '전 거래일');
  assert.equal(f.aiFresh({ ...q, asOf: '2026-10-22T15:30:00+09:00' }, { headline: 'x', at: at('2026-10-22T15:20:00+09:00') }), true, '장 열리기 전(시세가 아직 어제) — 어제 분석이 최신');
  assert.equal(f.aiFresh(q, { headline: 'x' }), true, '분석 시각 모름 → 그대로');
  assert.equal(f.aiFresh({ ...q, asOf: undefined }, { headline: 'x', at: at('2026-10-20T10:00:00+09:00') }), true, '시세 시각 모름 → 그대로');
  const u = { code: 'U', name: '유', market: 'US', ok: true, changePct: 5, asOf: '2026-10-22T20:00:00.000Z' };
  assert.equal(f.aiFresh(u, { headline: 'x', at: at('2026-10-22T14:00:00Z') }), true, '미국은 뉴욕 날짜 — 한국 날짜론 다음 날이어도 같은 거래일');
  assert.equal(f.aiFresh(u, { headline: 'x', at: at('2026-10-21T19:45:00Z') }), false, '미국 전 거래일');
  ctx.state.analysis.A = { headline: '어제 이유', at: at('2026-10-22T15:20:00+09:00') };
  ctx.state.news.A = { items: [{ title: '가나, 실적 부진에 급락', pubMs: at('2026-10-23T09:00:00+09:00') }] };
  assert.equal(f.whyOf(q).src, '뉴스', '전날 분석은 건너뛰고 오늘 뉴스');
  ctx.state.analysis.A = { headline: '오늘 이유', at: at('2026-10-23T09:03:00+09:00') };
  assert.equal(f.whyOf(q).text, '오늘 이유');
  assert.equal(f.whyOf({ ...q, ai: false }).src, '뉴스', 'AI를 꺼 둔 종목은 AI 진단을 쓰지 않음(남아 있어도)');
});
await test('상장 시장(quotes.json exch): 검색 목록의 국내 KOSPI·KOSDAQ · 미국 거래소 · 목록에 없으면 없음 · 시세 안내 기사는 "시세" 표시·호재/악재 집계 제외', async () => {
  const root = workspace();
  writeData(root, 'stocklist.json', { v: 2, kr: [['005930', '삼성전자', 'KOSPI', 1]], us: [['AAPL', '애플', 'Apple Inc.', 'NASDAQ', 1]], meta: {} });
  const news = (m, u) => {
    const name = queryName(u), now = Date.now();
    const item = (t, ago) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/${ago}</link><pubDate>${new Date(now - ago).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item>`;
    return text(`<?xml version="1.0"?><rss><channel>${item(`${name} 주가 상승 중`, 600e3)}${item(`${name}, 대규모 수주 소식`, 900e3)}</channel></rss>`);
  };
  await pipeline(root, { news });
  const q = Object.fromEntries(read(root, 'quotes.json').quotes.map((x) => [x.code, x]));
  assert.deepEqual([q['005930'].exch, q.AAPL.exch, q['000660'].exch], ['KOSPI', 'NASDAQ', undefined]);
  const n = read(root, 'news.json')['005930'];
  assert.deepEqual([n.items[1].sentiment.label, n.items[1].sentiment.tone], ['시세', 'neutral'], "'상승'이 들어 있어도 시세 안내 기사는 호재가 아님(목록 끝으로)");
  assert.equal(n.items[0].sentiment.label, '호재');
  assert.deepEqual([n.summary.pos, n.summary.neg, n.summary.label], [1, 0, '호재 우세']);
});
await test('공시 일정(본문): 실적 발표 예정일·IR 일시·기준일(사유로 주총·배당)·배당 기준일·지급일·주총(정정 공시는 고친 본문)·자사주 매입 기간 · 설명 문장·게재일시·정정일자는 날짜로 안 씀', async () => {
  const cal = await import('./calendar.mjs');
  const ev = (k) => JSON.parse(JSON.stringify(cal.parseDocEvents(...DOCS[k])));
  assert.deepEqual(ev('earnNotice'), [{ d: '20261029', k: 'earn', t: '3분기 실적 발표 예정', s: '결산실적 공시 예정일' }], "'상기 공시예정일에…' 설명 칸이 아니라 항목 칸");
  assert.deepEqual(ev('ir'), [{ d: '20261029', tm: '15:45', k: 'ir', t: '기업설명회(IR)', s: '2026년 3분기 경영실적 발표 · 컨퍼런스 콜' }], "'게재일시 10/30'은 IR 날짜가 아님");
  assert.deepEqual(ev('record'), [{ d: '20261029', k: 'meet', t: '주총 기준일', s: '임시주주총회 개최를 위한 권리주주 확정' }]);
  assert.deepEqual(ev('retire'), [{ d: '20261023', k: 'cap', t: '자사주 매입 시작', s: '2026.10.23 ~ 2027.01.22' }, { d: '20270122', k: 'cap', t: '자사주 매입 끝', s: '2026.10.23 ~ 2027.01.22' }], "소각 예정일 '-'은 일정 없음");
  assert.deepEqual(ev('meetFix'), [{ d: '20261211', tm: '09:00', k: 'meet', t: '임시주주총회', s: '서울특별시 영등포구 국제금융로2길 28 본사 5층 강당' },
    { d: '20261106', k: 'meet', t: '주총 기준일', s: '임시주주총회 의결권 기준' }], "'정정일자'·'제출일'·정정 전 일시(12/04)는 주총 날짜가 아님, '09 : 00' 시각");
  assert.deepEqual(ev('dividend'), [{ d: '20260930', k: 'div', t: '배당 기준일', s: '주당 370원' }, { d: '20261120', k: 'div', t: '배당 지급', s: '주당 370원' }]);
  assert.deepEqual(ev('buyback'), [{ d: '20261023', k: 'cap', t: '자사주 매입 시작', s: '2026.10.23 ~ 2027.01.22' }, { d: '20270122', k: 'cap', t: '자사주 매입 끝', s: '2026.10.23 ~ 2027.01.22' }],
    "주요사항보고서(dart4 XML) — '보유예상기간'의 시작·종료 '-'는 매입 기간이 아님");
  assert.deepEqual(ev('irMulti'), [{ d: '20261012', tm: '09:00', k: 'ir', t: '기업설명회(IR)', s: '2026.10.12 ~ 2026.10.16 · 당사 경영현황에 대한 투자자 이해증진 · NDR (Non-Deal Roadshow)' }],
    '날짜가 머리 줄 아래 값 줄에 있는 꼴 · 여러 날 IR은 기간');
  assert.deepEqual(cal.parseDocEvents('주식소각결정', docXml('소각', [docRow('7. 소각 예정일', '-'), docRow('비고', '2026-12-31 이후 결정')])), [], "값이 '-'면 아래 줄 날짜를 끌어오지 않음");
  // 실제 원본은 태그마다 줄을 바꿔 쓴다 — 원본 줄바꿈은 표의 줄이 아니고, <style>의 CSS는 칸이 아님
  assert.deepEqual(cal.docRows(DOCS.ir[1]).find((r) => r[0] === '1. 일시 및 장소'), ['1. 일시 및 장소', '일시', '2026-10-29', '15:45'], '태그마다 줄바꿈해도 표의 한 줄');
  assert.ok(!cal.docRows(DOCS.ir[1]).flat().some((c) => /font-family|line-height/.test(c)), '꾸밈(style) 글은 칸이 아님');
  assert.equal(cal.dateIn('2026년 3월 20일 (금)'), '20260320');
  assert.equal(cal.dateIn('2026년 3분기'), null);
  assert.equal(cal.timeIn('오후 3시 30분'), '15:30');
  assert.equal(cal.timeIn('오전 10시'), '10:00');
  assert.deepEqual(JSON.parse(JSON.stringify(cal.parseDocEvents('기업설명회(IR)개최(안내공시)', docXml('IR', [docRow('1. 일시', '2026년 11월 5일 오후 4시')])))),
    [{ d: '20261105', tm: '16:00', k: 'ir', t: '기업설명회(IR)' }], '한글 날짜·시각');
  assert.deepEqual(cal.parseDocEvents('단일판매ㆍ공급계약체결', DOCS.ir[1]), [], '일정이 없는 공시');
  // 제3자 배정 유상증자 — 핵심 날짜는 납입일(정정 신고서는 앞 표의 정정 전 날짜가 아니라 고친 본문의 날짜)
  assert.deepEqual(JSON.parse(JSON.stringify(cal.parseDocEvents('[기재정정]주요사항보고서(유상증자결정)', dartXml('주요사항보고서(유상증자결정)', [
    dartRow('항 목', '정정사유', '정 정 전', '정 정 후'), dartRow('9. 납입일', '발행조건 변경', '2026년 09월 16일', '2026년 11월 13일'),
    dartRow('1. 신주의 종류와 수', '기타주식 (주)', '1,150,000'), dartRow('8. 배정방법', '제3자배정증자'), dartRow('9. 납입일', '2026년 11월 13일'),
    dartRow('10. 신주의 배당기산일', '2026년 01월 01일'), dartRow('12. 신주의 상장 예정일', '-')])))),
    [{ d: '20261113', k: 'cap', t: '유상증자 납입' }], '납입일(고친 본문) · 상장 예정일 \'-\'은 일정 없음');
  // 원본 형식이 달라도 — CDATA 속 HTML(닫는 칸 태그 없음) · 글자로 이스케이프된 표 · 닫는 줄 태그 없음 · 값이 속성에만 있는 칸 · 칸 안 줄바꿈 · 붙여 쓴 날짜
  const pd = (t, x) => JSON.parse(JSON.stringify(cal.parseDocEvents(t, x)));
  const IR_T = '기업설명회(IR)개최(안내공시)';
  assert.deepEqual(pd(IR_T, '<DOCUMENT><BODY><![CDATA[<table><tr><td>1. 일시<td>2026-11-05<td>16:00</tr></table>]]></BODY></DOCUMENT>'),
    [{ d: '20261105', tm: '16:00', k: 'ir', t: '기업설명회(IR)' }], 'CDATA 속 HTML');
  assert.deepEqual(pd(IR_T, '<BODY>&lt;TABLE&gt;&lt;TR&gt;&lt;TD&gt;1. 일시&lt;/TD&gt;&lt;TD&gt;2026-11-05 16:00&lt;/TD&gt;&lt;/TR&gt;&lt;/TABLE&gt;</BODY>'),
    [{ d: '20261105', tm: '16:00', k: 'ir', t: '기업설명회(IR)' }], '이스케이프된 표');
  assert.deepEqual(pd(IR_T, '<table><tr><td>1. 일시<td>미정<tr><td>7. 결정일자<td>2026-10-22</table>'), [], '닫는 줄 태그가 없어도 다음 줄 날짜를 끌어오지 않음');
  assert.deepEqual(pd('주주명부폐쇄기간또는기준일설정', docXml('기준일', ['<TR><TD>1. 기준일</TD><TU AUNIT="DATE" AUNITVALUE="20261029"/></TR>'])),
    [{ d: '20261029', k: 'rec', t: '권리 기준일' }], '값이 속성에만 있는 칸');
  assert.deepEqual(pd('결산실적공시예고(안내공시)', docXml('예고', ['<TR><TD>3. 결산실적 공시&cr;예정일</TD><TD>2026-10-29</TD></TR>'])).map((e) => e.d), ['20261029'], '칸 안 줄바꿈');
  assert.deepEqual(pd(IR_T, docXml('IR', [docRow('1. 일시', '20261105 16:00')])).map((e) => [e.d, e.tm]), [['20261105', '16:00']], '붙여 쓴 날짜 뒤 시각');
  assert.equal(cal.dateIn('20261022800612'), null, '접수번호는 날짜가 아님');
  // 진단 고르기 — 공시 종류가 다른 것부터 최근 순으로 4건
  const dl = [['20261001000001', '기업설명회(IR)개최'], ['20261003000003', '기업설명회(IR)개최'], ['20261002000002', '결산실적공시예고'], ['20261004000004', '기업설명회(IR)개최'],
    ['20261001000005', '주주총회소집결의'], ['20261005000006', '기업설명회(IR)개최']].map(([no, t]) => ({ no, t }));
  assert.deepEqual(cal.pickDiag(dl).map((d) => d.no), ['20261005000006', '20261002000002', '20261001000005', '20261004000004'], '종류가 다른 것부터 최근 순');
  // 미국 — 나스닥
  assert.deepEqual(cal.parseNasdaqEarnings(NASDAQ_EARN), { d: '20261102', when: 'amc', est: true });
  assert.deepEqual(cal.parseNasdaqEarnings({ data: { announcement: 'Earnings announcement for MSFT: Jan 28, 2027', reportText: 'scheduled before market open' } }), { d: '20270128', when: 'bmo', est: false });
  assert.equal(cal.parseNasdaqEarnings({ data: null }), null);
  assert.deepEqual(JSON.parse(JSON.stringify(cal.parseNasdaqDividends(NASDAQ_DIV))).slice(0, 2), [{ d: '20260810', k: 'div', t: '배당락', s: '주당 $0.27' }, { d: '20260813', k: 'div', t: '배당 지급', s: '주당 $0.27' }]);
  assert.equal(cal.parseNasdaqDividends(NASDAQ_DIV).length, 4, "'N/A' 줄은 뺌");
  // 다시 만들 때
  const items = [{ code: '005930' }, { code: 'AAPL' }];
  assert.equal(cal.calendarDue(null, items, NOW_KR), true);
  const pv = cal.PARSER_V, mv = cal.MKT_V; // mv: 시장 일정 판(83차)
  assert.equal(cal.calendarDue({ at: NOW_KR - 2 * 3600e3, codes: ['005930', 'AAPL'], pv, mv }, items, NOW_KR), false, '3시간 안');
  assert.equal(cal.calendarDue({ at: NOW_KR - 3 * 3600e3, codes: ['005930', 'AAPL'], pv, mv }, items, NOW_KR), true, '3시간 지남');
  assert.equal(cal.calendarDue({ at: NOW_KR - 600e3, codes: ['005930'], pv, mv }, items, NOW_KR), true, '종목이 바뀌면 바로');
  assert.equal(cal.calendarDue({ at: NOW_KR - 600e3, codes: ['005930', 'AAPL'], pv: pv - 1, mv }, items, NOW_KR), true, '본문 읽는 방식이 바뀌면 바로');
  assert.equal(cal.calendarDue({ at: NOW_KR - 600e3, codes: ['005930', 'AAPL'], mv }, items, NOW_KR), true, '판이 없는 옛 파일도 바로');
});
await test('공시 일정(파이프라인): 국내 지난 공시·공시에 적힌 일정 + 미국 실적·배당 → calendar.json · 본문은 한 번만 · 3시간 안엔 다시 안 받음 · 실패하면 직전 일정 · 키 없으면 미국만', async () => {
  const cal = await import('./calendar.mjs');
  await withDartKey(async () => {
    const rows = { ...DART_ROWS, '00126380': [...DART_ROWS['00126380'], ['20261011000300', '결산실적공시예고(안내공시)'],
      ['20261008000111', '결산실적공시예고(안내공시)'], ['20261009000222', '기업설명회(IR)개최(안내공시)'],
      ['20261012000778', '유상증자결정(종속회사의주요경영사항)'], ['20261007000888', '기업설명회(IR)개최(안내공시)'],
      ['20261001000999', '현금ㆍ현물배당결정'], ['20261015000998', '현금ㆍ현물배당결정']] };
    const notice1015 = DOCS.earnNotice[1].replace('2026-10-29', '2026-10-15'); // 실적을 실제로 낸 날(10/15)을 예고한 공시
    const dartDocs = { '20261013000200': DOCS.dividend[1], '20261010000050': DOCS.ir[1], '20261011000300': DOCS.earnNotice[1],
      '20261008000111': notice1015, '20261009000222': DOCS.ir[1],
      '20261012000778': docXml('유상증자', [docRow('9. 신주의 상장 예정일', '2026-12-01')]), // 자회사 일정 — 받지 않아야 함
      '20261007000888': docXml('IR', [docRow('1. 일시', '미정'), docRow('3. 개최목적', '기업 설명')]) }; // 날짜가 없는 본문 → 진단
    const root = workspace();
    await pipeline(root, { dartRows: rows, dartDocs }, NOW_KR, { calendar: true });
    const c = read(root, 'calendar.json');
    assert.equal(c.v, 1); assert.equal(c.at, NOW_KR); assert.deepEqual(c.codes, ['000660', '005930', 'AAPL']);
    assert.equal(c.kr, 'ok'); assert.equal(c.us, 'ok');
    const find = (q) => c.events.filter((e) => Object.entries(q).every(([k, v]) => e[k] === v));
    assert.equal(find({ d: '20261029', c: '005930', k: 'ir', tm: '15:45', n: '삼성전자', m: 'KR', no: '20261010000050' }).length, 1, 'IR 일시');
    assert.equal(find({ d: '20261029', c: '005930', k: 'earn', t: '3분기 실적 발표 예정' }).length, 1);
    assert.equal(find({ d: '20260930', c: '005930', k: 'div', t: '배당 기준일', s: '주당 370원' }).length, 1);
    assert.equal(find({ d: '20261120', c: '005930', k: 'div', t: '배당 지급' }).length, 1);
    assert.equal(find({ d: '20261015', c: '005930', k: 'earn', t: '실적 공시' }).length, 1, '잠정실적 공시 = 그날 발표');
    assert.equal(find({ d: '20261015', c: '005930', k: 'earn', t: '3분기 실적 발표 예정' }).length, 0, '실적을 낸 날의 발표 예정은 뺌');
    assert.equal(find({ d: '20261029', c: '005930', k: 'ir' }).length, 1, '같은 IR을 두 번 공시해도 한 번');
    assert.equal(find({ d: '20261015', c: '005930', k: 'disc', t: '단일판매ㆍ공급계약체결', tag: '계약' }).length, 1, '지난 공시는 공시한 날');
    assert.equal(find({ no: '20261014000400' }).length, 0, '철회된 공시 제외');
    assert.equal(find({ d: '20261102', c: 'AAPL', k: 'earn', t: '실적 발표(예상일)', s: '미국 장 마감 뒤(한국 11/3 새벽)', est: true, m: 'US' }).length, 1);
    assert.equal(find({ d: '20260810', c: 'AAPL', k: 'div', t: '배당락', s: '주당 $0.27' }).length, 1);
    assert.equal(find({ c: 'AAPL', d: '20260511' }).length, 0, '90일보다 오래된 배당락은 뺌');
    assert.deepEqual(c.events.map((e) => e.d), [...c.events.map((e) => e.d)].sort(), '날짜순');
    assert.deepEqual(Object.keys(c.docs).sort(), ['20261001000999', '20261007000888', '20261008000111', '20261009000222', '20261010000050', '20261011000300', '20261013000200'],
      '일정이 적힌 공시만 본문을 받아 기억 — 원문 없음(014)은 이틀 지난 것만 빈 결과로 기억, 자회사 공시는 받지 않음');
    assert.equal(NET.calls.filter((u) => /document\.xml/.test(u)).length, 8);
    assert.ok(!NET.calls.some((u) => /document\.xml/.test(u) && /rcept_no=20261012000778/.test(u)), '자회사 공시는 본문을 받지 않음');
    assert.equal(find({ no: '20261012000778', k: 'disc' }).length, 1, '자회사 공시도 공시한 날에는 둠');
    assert.equal(find({ no: '20261012000778', k: 'cap' }).length, 0);
    assert.deepEqual(c.docs['20261001000999'], [], '원문 없음 — 이틀 지난 공시는 다시 받지 않게 빈 결과로');
    assert.equal(c.pv, cal.PARSER_V, '본문 읽는 방식의 판');
    // 진단 — 일정을 못 찾은 본문의 생김새(받은 파일·고른 파일·인코딩·태그·앞부분 줄)
    assert.equal(c.diag.length, 1, '일정을 못 찾은 본문만 진단');
    const dg = c.diag[0];
    assert.deepEqual([dg.no, dg.pick, dg.enc, dg.files.map((f) => f[0])], ['20261007000888', '20261007000888.xml', 'utf8', ['20261007000888_00760.xml', '20261007000888.xml']]);
    assert.ok(dg.rows.includes('1. 일시 | 미정') && /TABLE 1/.test(dg.tags) && /^<body>/i.test(dg.head) && dg.bad === 0, JSON.stringify(dg));
    assert.ok(NET.calls.filter((u) => /list\.json/.test(u) && /pblntf_ty=I/.test(u)).length >= 1, '유형별 목록');
    assert.ok(NET.calls.filter((u) => /pblntf_ty/.test(u)).every((u) => /last_reprt_at=Y/.test(u)), '정정 전 공시는 빼고 최종 보고서만');
    assert.match(read(root, 'manifest.json').files['calendar.json'], /^[0-9a-f]{10}$/, '파일 지문에 포함');
    assert.equal(NET.blocked.length, 0, `차단된 호출: ${NET.blocked.join(', ')}`);
    assert.ok(!JSON.stringify(c).includes(DART_KEY), '키가 파일에 없음');
    // 3시간 안 — 다시 받지 않음 · 3시간 뒤 — 목록은 다시, 본문은 기억한 것 그대로
    await pipeline(root, { dartRows: rows, dartDocs }, NOW_KR + 2 * 3600e3, { calendar: true });
    assert.equal(NET.calls.filter((u) => /pblntf_ty|document\.xml|api\.nasdaq/.test(u)).length, 0);
    assert.equal(read(root, 'calendar.json').at, NOW_KR);
    await pipeline(root, { dartRows: rows, dartDocs }, NOW_KR + 3 * 3600e3, { calendar: true });
    assert.deepEqual(NET.calls.filter((u) => /document\.xml/.test(u)).map((u) => new URL(u).searchParams.get('rcept_no')), ['20261015000998'],
      '본문 다시 안 받음 — 원문이 아직 없던 막 올라온 공시만 다시');
    assert.equal(read(root, 'calendar.json').diag.length, 1, '진단은 다음 회차에도 유지');
    assert.equal(NET.calls.filter((u) => /api\.nasdaq/.test(u)).length, 2);
    assert.equal(read(root, 'calendar.json').events.filter((e) => e.k === 'ir').length, 1, '기억한 본문으로 일정 유지');
    // 나스닥 실패 — 직전 미국 일정 유지
    await pipeline(root, { dartRows: rows, dartDocs, nasdaq: () => text('busy', 503) }, NOW_KR + 6 * 3600e3, { calendar: true });
    const c4 = read(root, 'calendar.json');
    assert.equal(c4.us, '받기 실패 — 직전 일정 유지');
    assert.equal(c4.events.filter((e) => e.c === 'AAPL' && e.k === 'earn' && e.d === '20261102').length, 1);
    // 읽는 방식이 바뀌면(pv) 3시간을 기다리지 않고 바로, 기억한 본문 결과를 버리고 다시 받는다 — 옛 판에서 일정이 모두 0건이던 기억(20차 배포 직후 실제 상태)
    writeData(root, 'calendar.json', { ...c4, pv: 1, docs: Object.fromEntries(Object.keys(c4.docs).map((k) => [k, []])), diag: undefined });
    await pipeline(root, { dartRows: rows, dartDocs }, NOW_KR + 7 * 3600e3, { calendar: true });
    const c5 = read(root, 'calendar.json');
    assert.equal(c5.pv, cal.PARSER_V);
    assert.equal(NET.calls.filter((u) => /document\.xml/.test(u)).length, 8, '기억한 본문을 모두 다시 받음');
    assert.equal(c5.events.filter((e) => e.k === 'ir' && e.d === '20261029').length, 1, '다시 받은 본문으로 IR 일정 복구');
  });
  // 공시 키가 없으면 미국만
  const r2 = workspace();
  await pipeline(r2, {}, NOW_KR, { calendar: true });
  const c2 = read(r2, 'calendar.json');
  assert.equal(c2.kr, 'off');
  assert.ok(c2.events.length > 0 && c2.events.filter((e) => e.k !== 'mkt').every((e) => e.m === 'US'), '종목 일정은 미국만(시장 일정은 국내·미국 둘 다 — 83차)');
  assert.equal(NET.calls.filter((u) => /opendart/.test(u)).length, 0);
});
await test('공시 일정 화면(calendar.js): 달 칸(일요일 시작·5~6주) · D-day · 올해가 아니면 연도 · 시장·종목·종류 거르기 · 칸 문구 · 원문 주소', async () => {
  const vm = await import('node:vm');
  const js = fs.readFileSync(new URL('../docs/calendar.js', import.meta.url), 'utf8');
  const block = js.slice(js.indexOf('// ---------- 계산'), js.indexOf('// ---------- 화면'));
  const f = vm.runInNewContext(`${block}; ({ monthCells, ddayLabel, fmtDay, passFilter, cellWord, sourceUrl, kstToday, groupOf, byDate })`, {});
  const oct = f.monthCells(2026, 10);
  assert.equal(oct.length, 35, '10월 2026은 5주');
  assert.equal(oct[0].d, '20260927', '첫 칸 = 10/1(목) 앞 일요일');
  assert.equal(oct.find((c) => c.d === '20261001').dow, 4);
  assert.equal(oct.filter((c) => c.inMonth).length, 31);
  assert.equal(f.monthCells(2026, 8).length, 42, '8월 2026(토요일 1일)은 6주');
  assert.equal(f.monthCells(2027, 2)[0].d, '20270131', '해 넘김');
  assert.equal(f.ddayLabel('20261023', '20261023'), '오늘');
  assert.equal(f.ddayLabel('20261024', '20261023'), '내일');
  assert.equal(f.ddayLabel('20261029', '20261023'), 'D-6');
  assert.equal(f.ddayLabel('20261020', '20261023'), '3일 전');
  assert.equal(f.ddayLabel('20270122', '20261023'), 'D-91', '해 넘어서도 날 수');
  assert.equal(f.fmtDay('20261029', '20261023'), '10월 29일 (목)');
  assert.equal(f.fmtDay('20270122', '20261023'), '2027년 1월 22일 (금)', '올해가 아니면 연도');
  assert.equal(f.kstToday(Date.parse('2026-10-22T15:30:00Z')), '20261023', '한국 날짜(자정 넘음)');
  const ev = [{ d: '20261029', c: '034020', m: 'KR', k: 'earn', t: '3분기 실적 발표 예정' }, { d: '20261029', c: '034020', m: 'KR', k: 'ir', t: '기업설명회(IR)' },
    { d: '20261029', c: '329180', m: 'KR', k: 'meet', t: '주총 기준일' }, { d: '20261102', c: 'AAPL', m: 'US', k: 'earn', t: '실적 발표(예상일)' },
    { d: '20261015', c: '005930', m: 'KR', k: 'disc', t: '단일판매ㆍ공급계약체결', tag: '계약', no: '20261015000321' }, { d: '20261106', c: '329180', m: 'KR', k: 'rec', t: '권리 기준일' }];
  const flt = (mkt, code, groups) => ev.filter((e) => f.passFilter(e, { mkt, code, groups: new Set(groups) })).map((e) => `${e.c}:${e.k}`);
  assert.deepEqual(flt('all', '', ['earn', 'ir', 'div', 'meet', 'cap']), ['034020:earn', '034020:ir', '329180:meet', 'AAPL:earn', '329180:rec'], '기본은 지난 공시 숨김 · 권리 기준일은 주총·기준일 묶음');
  assert.deepEqual(flt('US', '', ['earn', 'ir', 'div', 'meet', 'cap', 'disc']), ['AAPL:earn']);
  assert.deepEqual(flt('all', '329180', ['meet']), ['329180:meet', '329180:rec']);
  assert.deepEqual(flt('KR', '', ['disc']), ['005930:disc']);
  assert.deepEqual(ev.map(f.cellWord), ['실적', 'IR', '기준일', '실적', '계약 공시', '기준일']);
  assert.equal(f.cellWord({ k: 'disc', tag: '예고' }), '실적 예고');
  assert.equal(f.cellWord({ k: 'disc', tag: '기타' }), '공시');
  assert.equal(f.cellWord({ k: 'div', t: '배당락' }), '배당락');
  assert.equal(f.cellWord({ k: 'div', t: '배당 지급' }), '배당 지급');
  assert.equal(f.cellWord({ k: 'cap', t: '자사주 매입 시작' }), '자사주');
  assert.equal(f.cellWord({ k: 'cap', t: '무상증자 신주 상장' }), '증자');
  assert.equal(f.sourceUrl(ev[4]), 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261015000321');
  assert.equal(f.sourceUrl(ev[3]), 'https://www.nasdaq.com/market-activity/stocks/aapl/earnings');
  assert.equal(f.sourceUrl({ m: 'US', c: 'AAPL', k: 'div' }), 'https://www.nasdaq.com/market-activity/stocks/aapl/dividend-history');
  assert.equal(f.sourceUrl({ m: 'US', c: 'javascript:alert(1)', k: 'earn' }), '', '이상한 코드는 주소를 만들지 않음');
  assert.deepEqual([...f.byDate(ev).keys()], ['20261029', '20261102', '20261015', '20261106']);
});
await test('공시 도구: ZIP(압축·무압축·데이터 설명자) 속 XML · 본문 파일 고르기 · 글자는 바이트로 판단 · 상장사만 표로 · 우선주는 보통주 회사 · 종류 판정 · 한국 날짜', () => {
  const xml = corpXml();
  for (const opt of [{}, { method: 0 }, { descriptor: true }]) {
    assert.equal(dartm.unzipXml(makeZip([['안내.txt', '설명'], ['CORPCODE.xml', xml]], opt)), xml, JSON.stringify(opt));
  }
  assert.throws(() => dartm.unzipXml(Buffer.from('<result><status>010</status></result>')), /ZIP 형식이 아님/);
  assert.throws(() => dartm.unzipXml(makeZip([['a.txt', 'x']])), /XML 없음/);
  // 글자는 바이트로 판단 — XML 선언이 없거나 실제와 달라도('공시' EUC-KR = B0F8 BDC3)
  const euc = Buffer.from([0xb0, 0xf8, 0xbd, 0xc3]);
  const eucDoc = (head) => makeZip([['doc.xml', Buffer.concat([Buffer.from(`${head}<P>`), euc, Buffer.from('</P>')])]]);
  assert.match(dartm.unzipXml(eucDoc('<?xml version="1.0" encoding="euc-kr"?>')), /<P>공시<\/P>/, 'EUC-KR');
  assert.match(dartm.unzipXml(eucDoc('')), /<P>공시<\/P>/, '선언 없는 EUC-KR');
  assert.match(dartm.unzipXml(eucDoc('<?xml version="1.0" encoding="utf-8"?>')), /<P>공시<\/P>/, 'UTF-8이라고 선언한 EUC-KR');
  assert.match(dartm.unzipXml(makeZip([['doc.xml', '<?xml version="1.0" encoding="euc-kr"?><P>공시</P>']])), /<P>공시<\/P>/, 'EUC-KR이라고 선언한 UTF-8');
  assert.equal(dartm.decodeBytes(Buffer.from('<?xml version="1.0"?><A>2026-10-29</A>')).enc, 'utf8', '영문·숫자뿐이면 UTF-8');
  assert.equal(dartm.decodeBytes(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('<P>공시</P>', 'utf16le')])).text, '<P>공시</P>', 'BOM 있는 UTF-16');
  const broken = dartm.decodeBytes(Buffer.concat([Buffer.from('<P>결산실적 공시예정일</P>'), Buffer.from([0xff]), Buffer.from('<P>기업설명회 일시</P>')]));
  assert.deepEqual([broken.enc, /결산실적 공시예정일/.test(broken.text), /기업설명회 일시/.test(broken.text)], ['utf8(깨짐)', true, true], '한 바이트 깨진 UTF-8은 UTF-8로');
  assert.match(dartm.decodeBytes(Buffer.concat([Buffer.from('<P>결과</P>'), Buffer.from([0xff])])).text, /<P>결과<\/P>/, '짧은 글도 — 잘못 읽어 한자가 쏟아지는 쪽은 감점');
  // 본문 파일 고르기 — '{접수번호}.xml' · 첨부(번호 붙은 파일) 제외 · 그 밖엔 가장 큰 것
  const no = '20261022000123', big = (w) => `<A>${w.repeat(50)}</A>`;
  assert.equal(dartm.unzipXml(makeZip([[`${no}_00760.xml`, big('첨부 ')], [`${no}.xml`, '<A>본문</A>']]), no), '<A>본문</A>', '첨부가 앞에 있고 더 커도 본문');
  assert.equal(dartm.unzipXml(makeZip([[`${no}.xml`, '<A>본문</A>'], ['cover.xml', big('표지 ')]]), no), '<A>본문</A>', '이름이 접수번호인 파일');
  assert.equal(dartm.unzipXml(makeZip([['x_00760.xml', big('첨부 ')], ['y.xml', '<A>본문</A>']])), '<A>본문</A>', '접수번호를 몰라도 첨부는 피함');
  assert.equal(dartm.unzipXml(makeZip([['cover.xml', '<A>표지</A>'], ['main.xml', big('본문 ')]])), big('본문 '), '그 밖엔 가장 큰 파일');
  const map = dartm.parseCorpXml(xml);
  assert.equal(Object.keys(map).length, 1102, '비상장사(종목코드 빈칸) 제외');
  assert.equal(map['005930'], '00126380');
  assert.equal(dartm.corpOf(map, '005935'), '00126380', '우선주 → 보통주 회사');
  assert.equal(dartm.corpOf(map, '005936'), null);
  assert.equal(dartm.corpOf(map, 'AAPL'), null);
  const titles = ['단일판매ㆍ공급계약체결', '연결재무제표기준영업(잠정)실적(공정공시)', '유상증자결정', '자기주식취득결정', '현금ㆍ현물배당결정',
    '회사합병결정', '횡령ㆍ배임혐의발생', '조회공시요구(현저한시세변동)에대한답변', '반기보고서 (2026.06)', '임원ㆍ주요주주특정증권등소유상황보고서',
    '기업설명회(IR)개최(안내공시)', '투자판단관련주요경영사항', '주주총회소집공고',
    '결산실적공시예고(안내공시)', '전환청구권행사', '불성실공시법인지정예고']; // 아래 3건은 배포 후 실제 공시 제목에서 발견
  assert.deepEqual(titles.map(dartm.tagOf), ['계약', '실적', '증자·사채', '자사주', '배당', 'M&A', '위험', '해명', '정기보고', '지분', 'IR', '주요사항', '기타',
    '예고', '증자·사채', '위험']);
  assert.equal(dartm.kstYmd(T('2026-10-15T15:30:00Z')), '20261016', '한국은 이미 다음 날 00:30');
});
await test('공시(OpenDART): 키 있을 때만 · 국내 종목만(ETF 제외·우선주는 보통주 회사) · 2주 · 철회 제외 · 최신 5건 · 종류 · 키는 파일·로그에 없음', async () => {
  const off = workspace();
  await pipeline(off);
  assert.equal(callsTo(/opendart/), 0, '키 없음 → 요청 0건');
  assert.ok(!fs.existsSync(file(off, 'disclosures.json')) && !('dart' in read(off, 'status.json')), '키 없음 → 파일·상태 그대로');
  await withDartKey(async () => {
    const items5 = [...ITEMS, { code: '069500', market: 'KR', name: 'KODEX 200' }, { code: '005935', market: 'KR', name: '삼성전자우' }];
    const root = workspace(items5);
    const { lines } = await pipeline(root);
    assert.equal(callsTo(/corpCode\.xml/), 1);
    const lists = NET.calls.filter((u) => /list\.json/.test(u)).map((u) => new URL(u));
    assert.deepEqual(lists.map((u) => u.searchParams.get('corp_code')).sort(), ['00126380', '00126380', '00164779'], 'ETF·미국 종목은 요청 안 함');
    assert.deepEqual(['bgn_de', 'end_de', 'last_reprt_at'].map((k) => lists[0].searchParams.get(k)), ['20261001', '20261015', 'Y']);
    const d = read(root, 'disclosures.json');
    assert.deepEqual(Object.keys(d).sort(), ['000660', '005930', '005935']);
    assert.deepEqual(d['005930'].items, [
      { title: '단일판매ㆍ공급계약체결', date: '20261015', no: '20261015000321', tag: '계약', key: true },
      { title: '[기재정정]연결재무제표기준영업(잠정)실적(공정공시)', date: '20261015', no: '20261015000100', tag: '실적', key: true },
      { title: '임원ㆍ주요주주특정증권등소유상황보고서', date: '20261014', no: '20261014000500', tag: '지분' },
      { title: '현금ㆍ현물배당결정', date: '20261013', no: '20261013000200', tag: '배당', key: true },
      { title: '기업설명회(IR)개최(안내공시)', date: '20261010', no: '20261010000050', tag: 'IR' },
    ]);
    assert.deepEqual(d['005935'], d['005930']);
    assert.deepEqual(d['000660'].items.map((x) => x.tag), ['지분']);
    const corp = read(root, 'dartcorp.json');
    assert.equal(corp.map['005930'], '00126380');
    assert.deepEqual([corp.at, corp.tried, corp.none], [NOW_KR, NOW_KR, ['069500']]);
    assert.equal(read(root, 'status.json').dart, 'ok');
    for (const f of fs.readdirSync(path.join(root, 'docs', 'data'))) assert.ok(!raw(root, f).includes(DART_KEY), `${f}에 키 없음`);
    assert.ok(!lines.join('\n').includes(DART_KEY), '로그에 키 없음');
    await pipeline(root, {}, NOW_KR + 5 * MIN);
    assert.equal(callsTo(/corpCode\.xml/), 0, '표가 새것 → 다시 받지 않음');
    await pipeline(root, {}, NOW_KR + 7 * 60 * MIN);
    assert.equal(callsTo(/corpCode\.xml/), 0, 'ETF는 없음 목록에 기억 → 6시간이 지나도 다시 받지 않음');
    fs.writeFileSync(path.join(root, 'config', 'watchlist.json'), JSON.stringify({ items: [...items5, { code: '123456', market: 'KR', name: '새 종목' }] }));
    await pipeline(root, {}, NOW_KR + 7 * 60 * MIN + 5 * MIN);
    assert.equal(callsTo(/corpCode\.xml/), 1, '표에 없는 새 종목 → 다시 받음');
    assert.deepEqual(read(root, 'dartcorp.json').none, ['069500', '123456']);
    await pipeline(root, {}, NOW_KR + 8 * 1440 * MIN);
    assert.equal(callsTo(/corpCode\.xml/), 1, '7일 지나면 다시 받음');
  });
});
await test('공시 오류: 키 오류면 이유 기록·30분 뒤 재시도 · 한도 초과면 그 회차 중단 · 공시 없음·일시 오류는 종목별로', async () => {
  await withDartKey(async () => {
    const root = workspace();
    const keyErr = () => text('<?xml version="1.0" encoding="UTF-8"?>\n<result><status>010</status><message>등록되지 않은 키입니다.</message></result>');
    await pipeline(root, { corpZip: keyErr });
    assert.equal(callsTo(/list\.json/), 0, '고유번호 표가 없으면 목록 요청 안 함');
    assert.equal(read(root, 'status.json').dart, '등록되지 않은 인증키(010)');
    assert.deepEqual([read(root, 'dartcorp.json').at, read(root, 'dartcorp.json').tried], [null, NOW_KR]);
    await pipeline(root, { corpZip: keyErr }, NOW_KR + 20 * MIN);
    assert.equal(callsTo(/corpCode\.xml/), 0, '30분 안에는 다시 받지 않음');
    await pipeline(root, {}, NOW_KR + 31 * MIN); // 키를 고친 뒤
    assert.equal(callsTo(/corpCode\.xml/), 1);
    assert.equal(read(root, 'status.json').dart, 'ok');
    const before = read(root, 'disclosures.json');
    assert.equal(before['005930'].items.length, 5);
    await pipeline(root, { dartList: () => json({ status: '020', message: '요청 제한을 초과하였습니다.' }) }, NOW_KR + 45 * MIN);
    assert.equal(callsTo(/list\.json/), 1, '첫 요청에서 멈춤');
    assert.deepEqual(read(root, 'disclosures.json'), before, '직전 값 유지');
    assert.equal(read(root, 'status.json').dart, '하루 요청 한도 초과(020)');
    const mixed = (corp) => (corp === '00126380' ? text('error', 500) : json({ status: '013', message: '조회된 데이타가 없습니다.' }));
    await pipeline(root, { dartList: mixed }, NOW_KR + 60 * MIN);
    const d = read(root, 'disclosures.json');
    assert.deepEqual(d['005930'], before['005930'], '일시 오류 → 그 종목만 직전 값');
    assert.deepEqual(d['000660'], { ok: true, items: [] }, '기간 안에 공시 없음');
    assert.equal(read(root, 'status.json').dart, 'ok', '일시 오류는 중단 사유가 아님');
    const bad = workspace();
    await pipeline(bad, { corpZip: () => new Response(makeZip([['CORPCODE.xml', corpXml().slice(0, 3000)]])) });
    assert.match(read(bad, 'status.json').dart, /고유번호 목록 받기 실패 — 고유번호 목록이 너무 적음/, '잘린 목록은 쓰지 않음');
    assert.deepEqual(read(bad, 'dartcorp.json').map, {});
  });
});
await test('공시 서버 응답 없음(203차 — 12/11 개장 무렵 회차가 8분씩 걸려 1분 시세가 멈춤): 시간 초과 2번이면 그 회차 남은 공시 요청 안 보냄 · 직전 값 · 다음 회차에 다시', async () => {
  await withDartKey(async () => {
    const extra = { 111111: '00111111', 222222: '00222222', 333333: '00333333' };
    const items = [...ITEMS, { code: '111111', market: 'KR', name: '가나' }, { code: '222222', market: 'KR', name: '다라' }, { code: '333333', market: 'KR', name: '마바' }];
    const corpZip = () => new Response(makeZip([['CORPCODE.xml', corpXml(extra)]]));
    const root = workspace(items);
    await pipeline(root, { corpZip });
    assert.equal(callsTo(/list\.json/), 5, '국내 5종목');
    const before = read(root, 'disclosures.json');
    assert.equal(before['005930'].items.length, 5);
    const late = () => { throw new DOMException('This operation was aborted', 'AbortError'); }; // 10초 기다린 끝의 시간 초과(실제로 기다리지 않음)
    await pipeline(root, { corpZip, dartList: late }, NOW_KR + 5 * MIN);
    assert.equal(callsTo(/list\.json/), 2, '두 번 시간 초과 뒤엔 보내지 않음');
    assert.ok(dartm.dartSlow(), '이번 회차는 늦음');
    assert.deepEqual(read(root, 'disclosures.json'), before, '직전 값 유지');
    assert.equal(read(root, 'status.json').dart, 'ok', '키·한도 오류의 멈춤 표시가 아님');
    await pipeline(root, { corpZip }, NOW_KR + 10 * MIN);
    assert.equal(callsTo(/list\.json/), 5, '다음 회차엔 다시 모두');
    // 본문을 받다 끊긴 것도 시간 초과로 셈
    const cut = () => new Response(new ReadableStream({ start(c) { c.error(new DOMException('This operation was aborted', 'AbortError')); } }));
    await pipeline(root, { corpZip, dartList: cut }, NOW_KR + 15 * MIN);
    assert.equal(callsTo(/list\.json/), 2, '본문 시간 초과도 셈');
    assert.deepEqual(read(root, 'disclosures.json'), before);
    // 한 번만 늦으면 그냥 넘어감 · 접속 실패(곧바로 끊김)는 기다린 게 아니라 세지 않음
    let n = 0;
    await pipeline(root, { corpZip, dartList: (corp) => (n++ === 0 ? late() : json(dartList(corp, DART_ROWS[corp] || []))) }, NOW_KR + 20 * MIN);
    assert.equal(callsTo(/list\.json/), 5, '한 번 늦은 것은 넘어감');
    await pipeline(root, { corpZip, dartList: () => { throw new TypeError('fetch failed'); } }, NOW_KR + 25 * MIN);
    assert.equal(callsTo(/list\.json/), 5, '접속 실패는 세지 않음');
    assert.deepEqual(read(root, 'disclosures.json'), before);
  });
});
await test('공시 → AI 분석: 국내 급등락 종목 요청에 최근 공시(오늘 표시) · 새 공시면 다시 분석 · 키 없으면 예전 그대로', async () => {
  const stockBodies = () => NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && b.includes("'삼성전자'"));
  const plain = workspace();
  await pipeline(plain);
  assert.ok(stockBodies().length === 1 && !stockBodies()[0].includes('최근 공시'), '키 없음 → 공시 줄 없음');
  assert.ok(!read(plain, 'analysis.json')['005930'].sig.includes('|d:'), '시그니처도 예전 형식');
  await withDartKey(async () => {
    const root = workspace();
    await pipeline(root);
    const body = stockBodies()[0];
    assert.ok(body.includes('최근 공시(전자공시 2주, 최신순)') && body.includes('- 오늘 [계약] 단일판매ㆍ공급계약체결')
      && body.includes('- 10/13 [배당] 현금ㆍ현물배당결정') && body.includes('뉴스+공시+수급+추세'), body.slice(0, 800));
    assert.ok(read(root, 'analysis.json')['005930'].sig.endsWith('|d:20261015000321,20261015000100,20261014000500'));
    await pipeline(root, {}, NOW_KR + 5 * MIN);
    assert.equal(stockBodies().length, 0, '같은 공시 → 재사용');
    const rows = { ...DART_ROWS, '00126380': [['20261015000999', '투자판단관련주요경영사항'], ...DART_ROWS['00126380']] };
    await pipeline(root, { dartRows: rows }, NOW_KR + 10 * MIN);
    assert.equal(stockBodies().length, 1, '새 공시 → 다시 분석');
  });
});
await test('다음 분석 가능 시각: 리셋 직후·모델 수·몫 소진·지금 가능·주말·쓸 모델 없음', () => {
  const mk = (ms, used = {}) => ({ ...bud.startBudget(null, ms), used });
  assert.equal(bud.nextAllowanceAt(mk(NOW_EVE), ['a', 'b'], NOW_EVE), T('2026-10-15T00:01:00Z'), '다음 날 국내 개장 몫(194차) — 09:01 KST');
  assert.equal(bud.nextAllowanceAt(mk(NOW_EVE), ['a', 'b', 'c'], NOW_EVE), T('2026-10-15T00:01:00Z'), '모델 수와 상관없이 개장 몫(194차 — 예전엔 모델 3개면 더 빨리)');
  assert.equal(bud.nextAllowanceAt(mk(NOW_KR, { a: 12, b: 10 }), ['a', 'b'], NOW_KR), T('2026-10-15T03:07:00Z'), '몫을 다 썼으면 7분 뒤');
  assert.equal(bud.nextAllowanceAt(mk(NOW_KR, { a: 12, b: 10, c: 11 }), ['a', 'b', 'c'], NOW_KR), T('2026-10-15T03:02:00Z'), '모델 3개면 더 빨리(2분 뒤)');
  assert.equal(bud.nextAllowanceAt(mk(NOW_KR), ['a', 'b'], NOW_KR), NOW_KR, '지금 쓸 수 있으면 지금');
  assert.equal(bud.nextAllowanceAt(mk(NOW_KR, { a: 20, b: 19 }), ['a', 'b'], NOW_KR), T('2026-10-15T06:00:00Z'), '거의 다 썼으면 리셋 1시간 전(15:00 KST)');
  assert.equal(bud.nextAllowanceAt(mk(T('2026-10-18T03:00:00Z')), ['a', 'b'], T('2026-10-18T03:00:00Z')), T('2026-10-18T06:00:00Z'), '일요일 — 리셋 1시간 전(15:00 KST)');
  assert.equal(bud.nextAllowanceAt({ ...mk(NOW_KR), out: { a: 'quota', b: 'quota' } }, ['a', 'b'], NOW_KR), null);
});

// ===== 종목 검색 목록(stocklist) =====
// 국내: 네이버 시가총액 목록(KOSPI 150개 = 2쪽, KOSDAQ 30개, 형식이 다른 코드 1개 섞음) / KIND(EUC-KR 표)
// 시가총액(억원, 쉼표 문자열): KOSPI i번째 (150−i)×1000, 맨 앞 005930은 9,000,000 / KOSDAQ i번째 (30−i)×3000+500
//  → 합친 시가총액 순위: 005930 1위, KOSDAQ 첫 종목(90,500)은 KOSPI 1~59번째(149,000~91,000) 다음인 61위
// caps: 'normal' | 'none'(시가총액 값 없음) | 'flip'(KOSDAQ이 모두 더 큼 — 순위만 바뀐 상황)
const krCap = (market, i, caps) => {
  if (caps === 'none') return undefined;
  if (market === 'KOSPI') return i === 0 ? 9000000 : (150 - i) * 1000;
  return caps === 'flip' ? 20000000 - i : (30 - i) * 3000 + 500;
};
const krPage = (market, page, caps = 'normal') => {
  const total = market === 'KOSPI' ? 150 : 30;
  const from = (page - 1) * 100, to = Math.min(total, page * 100);
  const stocks = [];
  for (let i = from; i < to; i++) {
    const cap = krCap(market, i, caps);
    stocks.push({ itemCode: i === 0 && market === 'KOSPI' ? '005930' : String((market === 'KOSPI' ? 100000 : 200000) + i),
      stockName: i === 0 && market === 'KOSPI' ? '삼성전자' : `${market}종목${i}`, stockEndType: 'stock',
      ...(cap === undefined ? {} : { marketValue: cap.toLocaleString('en-US') }) });
  }
  if (market === 'KOSDAQ' && page === 1) stocks.push({ itemCode: '0000J0', stockName: '새형식코드', stockEndType: 'stock', marketValue: '1' });
  return { stocks, totalCount: total };
};
const EUCKR_SAMSUNG = [0xBB, 0xEF, 0xBC, 0xBA, 0xC0, 0xFC, 0xC0, 0xDA]; // '삼성전자'
function kindBytes(market) {
  const enc = (s) => [...Buffer.from(s, 'latin1')];
  const rows = [enc('<tr><td>'), EUCKR_SAMSUNG, enc('</td><td>KOSPI</td><td>005930</td><td>x</td></tr>')].flat();
  const more = Array.from({ length: 12 }, (_, i) => enc(`<tr><td>KIND ${market} Corp ${i}</td><td>${market}</td><td>${String((market === 'KOSPI' ? 300000 : 400000) + i)}</td></tr>`)).flat();
  const head = enc('<html><head><meta http-equiv="Content-Type" content="text/html; charset=EUC-KR"></head><table><tr><th>name</th><th>code</th></tr>');
  return Uint8Array.from([...head, ...(market === 'KOSPI' ? rows : []), ...more, ...enc('</table></html>')]);
}
const NASDAQ_TXT = [
  'Symbol|Security Name|Market Category|Test Issue|Financial Status|Round Lot Size|ETF|NextShares',
  'NVDA|NVIDIA Corporation - Common Stock|Q|N|N|100|N|N',
  'AAPL|Apple Inc. - Common Stock|Q|N|N|100|N|N',
  'GOOGL|Alphabet Inc. - Class A Common Stock|Q|N|N|100|N|N',
  'QQQ|Invesco QQQ Trust, Series 1|G|N|N|100|Y|N',
  'PLUG|Plug Power, Inc. - Common Stock|Q|N|N|100|N|N',
  'ZXZZT|NASDAQ TEST STOCK|G|Y|N|100|N|N',
  'ABCDW|ABC Acquisition Corp - Warrants|S|N|N|100|N|N',
  'ABCDU|ABC Acquisition Corp - Units|S|N|N|100|N|N',
  'File Creation Time: 1015202608:00|||||||',
].join('\r\n');
const OTHER_TXT = [
  'ACT Symbol|Security Name|Exchange|CQS Symbol|ETF|Round Lot Size|Test Issue|NASDAQ Symbol',
  'BRK.B|Berkshire Hathaway Inc. Class B Common Stock|N|BRK.B|N|100|N|BRK.B',
  'KO|Coca-Cola Company (The) Common Stock|N|KO|N|100|N|KO',
  'SPY|SPDR S&P 500 ETF Trust|P|SPY|Y|100|N|SPY',
  'BAC$K|Bank of America Corporation 6.45% Preferred Stock|N|BACpK|N|100|N|BAC-K',
  'XYZP|XYZ Corp 5% Series A Preferred Stock|N|XYZP|N|100|N|XYZP',
  'File Creation Time: 1015202608:00|||||||',
].join('\n');
// 네이버 해외 목록(시가총액 순) — 합친 순위: NVDA 1 · AAPL 2 · BRK-B 3 · KO 4 · PLUG 5 (GOOGL·QQQ·SPY는 목록 밖 → 순위 없음)
const US_KO = { NASDAQ: [{ symbolCode: 'NVDA', stockName: '엔비디아', stockNameEng: 'NVIDIA Corp', marketValue: '4,500' }, { symbolCode: 'AAPL', stockName: '애플', marketValue: '3,500' },
  { symbolCode: 'PLUG', stockName: '플러그 파워', marketValue: '5' }],
  NYSE: [{ symbolCode: 'BRK.B', stockName: '버크셔 해서웨이 B', marketValue: '1,000' }, { symbolCode: 'KO', stockName: 'Coca-Cola', marketValue: '300' }] };
function listRoutes({ naverKr = true, kind = true, nasdaq = true, usKo = true, caps = 'normal' } = {}) {
  const fail = () => text('blocked', 403);
  return [
    { re: /m\.stock\.naver\.com\/api\/stocks\/marketValue\/(KOSPI|KOSDAQ)\?page=(\d+)/, fn: (m) => (naverKr ? json(krPage(m[1], +m[2], caps)) : fail()) },
    { re: /kind\.krx\.co\.kr\/corpgeneral\/corpList\.do\?.*marketType=(stockMkt|kosdaqMkt)/, fn: (m) => (kind ? new Response(kindBytes(m[1] === 'stockMkt' ? 'KOSPI' : 'KOSDAQ'), { headers: { 'content-type': 'text/html; charset=euc-kr' } }) : fail()) },
    { re: /nasdaqtrader\.com\/dynamic\/SymDir\/(nasdaqlisted|otherlisted)\.txt/, fn: (m) => (nasdaq ? text(m[1] === 'nasdaqlisted' ? NASDAQ_TXT : OTHER_TXT) : fail()) },
    { re: /api\.stock\.naver\.com\/stock\/exchange\/(NASDAQ|NYSE|AMEX)\/marketValue\?page=(\d+)/, fn: (m) => (usKo && US_KO[m[1]] && m[2] === '1' ? json({ stocks: US_KO[m[1]] }) : text('not found', 404)) },
  ];
}
async function buildList(root, opts, buildOpts = {}) {
  NET.routes = listRoutes(opts); NET.calls = []; NET.bodies = []; NET.blocked = [];
  return quiet(() => stocklist.build({ root, now: NOW_KR, minKr: 10, minUs: 3, ...buildOpts }));
}
const listOf = (root) => read(root, 'stocklist.json');
const usRow = (l, sym) => l.us.find((r) => r[0] === sym);

await test('검색 목록: 네이버 국내(쪽 넘김·새 형식 코드 제외) + 미국 디렉터리(시험·워런트·유닛·우선주 제외) + 한글명', async () => {
  const root = workspace();
  const { value } = await buildList(root);
  assert.equal(value.written, true);
  const l = listOf(root);
  assert.equal(l.kr.length, 180, 'KOSPI 150 + KOSDAQ 30');
  assert.deepEqual(l.kr.find((r) => r[0] === '005930'), ['005930', '삼성전자', 'KOSPI', 1], '시가총액 1위');
  assert.ok(!l.kr.some((r) => r[0] === '0000J0'), '6자리 숫자가 아닌 코드는 제외(파이프라인이 처리 못함)');
  const krRank = (code) => l.kr.find((r) => r[0] === code)[3];
  assert.deepEqual([krRank('200000'), krRank('100060')], [61, 62], '두 시장을 합쳐 시가총액 순(코스닥 1위 90,500 > 코스피 90,000)');
  assert.deepEqual(l.kr.map((r) => r[3]).sort((a, b) => a - b), Array.from({ length: 180 }, (_, i) => i + 1), '순위는 1~180 빠짐없이');
  assert.deepEqual(l.us.map((r) => r[0]).sort(), ['AAPL', 'BRK-B', 'GOOGL', 'KO', 'NVDA', 'PLUG', 'QQQ', 'SPY']);
  assert.deepEqual(usRow(l, 'NVDA'), ['NVDA', '엔비디아', 'NVIDIA Corporation', 'NASDAQ', 1], '한글명은 네이버 우선 · 시가총액 1위');
  assert.deepEqual(usRow(l, 'PLUG'), ['PLUG', '플러그 파워', 'Plug Power, Inc.', 'NASDAQ', 5], '네이버 이름이 별칭보다 우선');
  assert.deepEqual(usRow(l, 'GOOGL'), ['GOOGL', '알파벳 A(구글)', 'Alphabet Inc. Class A', 'NASDAQ'], '네이버에 없으면 기본 별칭 · 순위 없음');
  assert.deepEqual(usRow(l, 'BRK-B'), ['BRK-B', '버크셔 해서웨이 B', 'Berkshire Hathaway Inc. Class B', 'NYSE', 3], 'BRK.B → 야후 표기 BRK-B · 거래소 합쳐 순위');
  assert.deepEqual(usRow(l, 'KO'), ['KO', '코카콜라', 'Coca-Cola Company (The)', 'NYSE', 4], '한글이 아닌 이름은 별칭으로');
  assert.equal(usRow(l, 'SPY')[3], 'NYSE Arca ETF');
  assert.equal(usRow(l, 'QQQ')[3], 'NASDAQ ETF');
  assert.deepEqual([l.meta.src.KOSPI, l.meta.src.KOSDAQ, l.meta.src.US, l.meta.src.krCap, l.meta.src.usCap], ['naver-KOSPI:150', 'naver-KOSDAQ:30', 'nasdaqtrader:8', 180, 5]);
  assert.equal(l.v, 2);
  assert.equal(NET.blocked.length, 0, `차단된 호출: ${NET.blocked.join(', ')}`);
});
await test('검색 목록: 네이버 국내가 막히면 KRX KIND(EUC-KR) 목록으로 · 한글명 소스가 막혀도 별칭으로', async () => {
  const root = workspace();
  await buildList(root, { naverKr: false, usKo: false });
  const l = listOf(root);
  assert.deepEqual(l.kr.find((r) => r[0] === '005930'), ['005930', '삼성전자', 'KOSPI'], 'EUC-KR 한글 해독');
  assert.equal(l.kr.length, 25, 'KOSPI 13 + KOSDAQ 12');
  assert.equal(l.meta.src.KOSPI, 'kind-KOSPI:13');
  assert.ok(l.kr.every((r) => r.length === 3), 'KIND엔 시가총액이 없어 순위 없음');
  assert.deepEqual(usRow(l, 'NVDA'), ['NVDA', '엔비디아', 'NVIDIA Corporation', 'NASDAQ'], '별칭 · 순위 없음');
  assert.equal(usRow(l, 'SPY')[1], 'SPDR S&P500 ETF');
});
await test('검색 목록: 너무 적거나 실패한 시장은 기존 목록 유지 · 전부 실패면 파일 그대로 · 내용이 같으면 다시 안 씀', async () => {
  const root = workspace();
  await buildList(root);
  const first = raw(root, 'stocklist.json');
  const again = await buildList(root, {}, { now: NOW_KR + 86400e3 });
  assert.equal(again.value.written, false, '날짜만 바뀐 재생성은 쓰지 않음');
  assert.equal(raw(root, 'stocklist.json'), first);
  const allFail = await buildList(root, { naverKr: false, kind: false, nasdaq: false, usKo: false });
  assert.equal(allFail.value.written, true, '소스 상태(실패)는 기록');
  const l = listOf(root);
  assert.equal(l.kr.length, 180, '국내 기존 목록 유지');
  assert.equal(l.us.length, 8, '미국 기존 목록 유지');
  assert.equal(l.kr.find((r) => r[0] === '005930')[3], 1, '유지한 목록의 순위도 그대로');
  assert.equal(l.meta.src.krKept, true);
  const empty = workspace();
  const none = await buildList(empty, { naverKr: false, kind: false, nasdaq: false });
  assert.equal(none.value.written, false);
  assert.equal(fs.existsSync(file(empty, 'stocklist.json')), false, '만들 게 없으면 파일을 만들지 않음');
  const few = await buildList(workspace(), {}, { minKr: 500 });
  assert.equal(few.value.kr, 0, '기준(500)보다 적으면 국내는 기존(없음) 유지');
});

await test('검색 순위: 시가총액 값이 없으면 목록 순서 · 순위만 바뀐 건 7일마다 반영 · 한글명 유지 · 옛 형식은 바로 갱신', async () => {
  const rk = (l, code) => l.kr.find((r) => r[0] === code)[3];
  const none = workspace();
  await buildList(none, { caps: 'none' });
  const ln = listOf(none);
  assert.deepEqual([rk(ln, '005930'), rk(ln, '200000'), rk(ln, '100001'), rk(ln, '200001')], [1, 2, 3, 4], '값이 없으면 시장별 목록 순서를 번갈아(같은 순번은 코스피 먼저)');
  assert.equal(ln.meta.src.krCap, 0);

  const root = workspace();
  await buildList(root);
  assert.equal(rk(listOf(root), '200000'), 61);
  const flip1 = await buildList(root, { caps: 'flip' }, { now: NOW_KR + 86400e3 });
  assert.equal(flip1.value.written, false, '종목·이름이 같고 순위만 바뀌면 7일 안에는 다시 쓰지 않음');
  const flip8 = await buildList(root, { caps: 'flip' }, { now: NOW_KR + 8 * 86400e3 });
  assert.equal(flip8.value.written, true, '7일이 지나면 순위 갱신');
  assert.equal(rk(listOf(root), '200000'), 1, '코스닥이 모두 커진 순위 반영');
  // 네이버 해외 목록이 막혀도 전에 받은 한글명은 그대로(별칭으로 바뀌지 않음) — 순위만 빠짐
  const noKo = await buildList(root, { caps: 'flip', usKo: false }, { now: NOW_KR + 9 * 86400e3 });
  assert.equal(noKo.value.written, false, '이름이 그대로라 바뀐 것 없음');
  const noKo2 = await buildList(root, { caps: 'flip', usKo: false }, { now: NOW_KR + 16 * 86400e3 });
  assert.equal(noKo2.value.written, true);
  assert.deepEqual(usRow(listOf(root), 'PLUG'), ['PLUG', '플러그 파워', 'Plug Power, Inc.', 'NASDAQ'], '네이버 한글명 유지 · 순위 없음');

  // 옛 형식(v1, 순위 없음) 파일은 내용이 같아도 바로 새 형식으로
  const old = workspace();
  await buildList(old);
  const v1 = listOf(old);
  writeData(old, 'stocklist.json', { v: 1, kr: v1.kr.map((r) => r.slice(0, 3)), us: v1.us.map((r) => r.slice(0, 4)), meta: v1.meta });
  const up = await buildList(old, {}, { now: NOW_KR + 3600e3 });
  assert.equal(up.value.written, true);
  assert.deepEqual([listOf(old).v, rk(listOf(old), '005930')], [2, 1]);
});

// ===== 종목 편집 요청 반영(watchlist-apply) =====
const issueBody = (req) => `대시보드에서 보낸 변경 요청입니다.\n\n\`\`\`json\n${typeof req === 'string' ? req : JSON.stringify(req)}\n\`\`\`\n`;
function applyIn(root, body) {
  const out = path.join(root, 'gh-output.txt'), res = path.join(root, 'result.md');
  const log = console.log;
  console.log = () => {}; // 결과 요약 출력은 감춘다(파일로 확인)
  let r;
  try { r = wl.run({ root, body, outputFile: out, resultFile: res }); } finally { console.log = log; }
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(path.join(root, 'config', 'watchlist.json'), 'utf8')); } catch {}
  return { ...r, output: fs.readFileSync(out, 'utf8'), result: fs.readFileSync(res, 'utf8'), cfg };
}
const cfgRaw = (root) => fs.readFileSync(path.join(root, 'config', 'watchlist.json'), 'utf8');

await test('종목 편집 반영: 추가·삭제 · 형식 오류·중복 건너뜀 · 없는 종목 삭제 알림 · 한 줄에 한 종목 형식', async () => {
  const root = workspace();
  const r = applyIn(root, issueBody({
    add: [{ code: 'NVDA', market: 'US', name: '엔비디아' }, { code: 'ABC123', market: 'KR', name: '오타' }, { code: '005930', market: 'KR', name: '삼성전자' }],
    remove: ['000660', 'ZZZZ'],
  }));
  assert.equal(r.changed, true);
  assert.equal(r.output, 'changed=true\n');
  assert.deepEqual(r.cfg.items.map((x) => x.code), ['005930', 'AAPL', 'NVDA']);
  assert.ok(r.result.includes('추가: 엔비디아(NVDA)'), r.result);
  assert.ok(r.result.includes('삭제: SK하이닉스(000660)'));
  assert.ok(r.result.includes('ABC123(코드 형식 오류)') && r.result.includes('005930(이미 있음)'));
  assert.ok(r.result.includes('목록에 없어 삭제하지 않음: ZZZZ'));
  assert.equal(cfgRaw(root).split('\n').filter((l) => l.includes('"code"')).length, 3, '한 줄에 한 종목');
  assert.ok(cfgRaw(root).includes('{ "code": "NVDA", "market": "US", "name": "엔비디아" }'));
  // 깃허브 웹 양식으로 만든 이슈는 줄바꿈이 CRLF — 같은 요청으로 읽혀야 한다
  const crlf = applyIn(workspace(), issueBody({ add: [{ code: 'NVDA', market: 'US', name: '엔비디아' }] }).replace(/\n/g, '\r\n'));
  assert.equal(crlf.changed, true);
  assert.ok(crlf.cfg.items.some((x) => x.code === 'NVDA'));
});
await test('종목 편집 반영: 최대 60개 · 소문자 티커·숫자 코드 보정 · 이름 속 @멘션·서식 순화', async () => {
  const items = Array.from({ length: 59 }, (_, i) => ({ code: String(100000 + i), market: 'KR', name: `종목${i}` }));
  const root = workspace(items);
  const r = applyIn(root, issueBody({ add: [{ code: 'msft', name: '@everyone `x`' }, { code: 'AAPL' }, { code: 'TSLA' }] }));
  assert.equal(r.cfg.items.length, 60);
  assert.equal(r.cfg.items[59].code, 'MSFT', '소문자 티커 대문자로');
  assert.ok(r.result.includes('AAPL(최대 60개)') && r.result.includes('TSLA(최대 60개)'));
  assert.ok(!r.result.includes('@everyone') && r.result.includes('＠everyone'), '멘션 알림 방지');
  const pad = applyIn(workspace(), issueBody({ add: [{ code: 5930 + 1, market: 'KR', name: '숫자코드' }] }));
  assert.ok(pad.cfg.items.some((x) => x.code === '005931'), '숫자로 온 국내 코드는 6자리로');
});
await test('종목 편집 반영: AI 켜고 끄기 — 끄면 "ai": false 한 줄 · 켜면 표시 지움 · 이미 그 상태면 바뀐 것 없음 · 목록에 없는 종목 알림 · 새로 추가하며 끄기', async () => {
  const root = workspace(); // 삼성전자 · SK하이닉스 · 애플
  const off = applyIn(root, issueBody({ ai: { '005930': false, aapl: false, ZZZZ: false, '000660': 'no' } }));
  assert.equal(off.changed, true);
  assert.equal(off.output, 'changed=true\n');
  assert.deepEqual(off.cfg.items.map((x) => [x.code, x.ai]), [['005930', false], ['000660', undefined], ['AAPL', false]], '소문자 티커도 · 참·거짓이 아닌 값은 무시');
  assert.ok(cfgRaw(root).includes('{ "code": "005930", "market": "KR", "name": "삼성전자", "ai": false }'), cfgRaw(root));
  assert.ok(off.result.includes('AI 분석 끔: 삼성전자(005930), 애플(AAPL)') && off.result.includes('목록에 없어 AI 설정 안 함: ZZZZ'), off.result);
  assert.ok(off.result.includes('총 3개 · AI 분석 1개'), off.result);
  const on = applyIn(root, issueBody({ ai: { '005930': true, '000660': true } }));
  assert.equal(on.changed, true);
  assert.equal(on.cfg.items[0].ai, undefined, '켜면 표시를 지운다(기본 켜짐)');
  assert.ok(on.result.includes('AI 분석 켬: 삼성전자(005930)') && !on.result.includes('SK하이닉스'), '이미 켜진 종목은 바뀐 것으로 안 셈');
  const same = applyIn(root, issueBody({ ai: { '000660': true, AAPL: false } })); // 이미 켜짐 · 이미 꺼짐
  assert.equal(same.changed, false);
  assert.ok(same.result.startsWith('ℹ️ 바뀐 내용이 없습니다'));
  const addOff = applyIn(root, issueBody({ add: [{ code: 'NVDA', market: 'US', name: '엔비디아' }], ai: { NVDA: false } }));
  assert.deepEqual(addOff.cfg.items.find((x) => x.code === 'NVDA'), { code: 'NVDA', market: 'US', name: '엔비디아', ai: false }, '새로 추가하면서 끄기');
});
await test('종목 편집 반영: 잘못된 요청·읽을 수 없는 설정 파일이면 아무것도 바꾸지 않음', async () => {
  const bad = [
    '그냥 글만 있는 본문',
    issueBody('{ 깨진 json'),
    issueBody({ add: [], remove: [] }),
    issueBody([1, 2]),
    issueBody({ add: Array.from({ length: 151 }, (_, i) => ({ code: String(100000 + i) })) }),
    issueBody({ ai: {} }), // AI 켜고 끄기도 비어 있으면 바꿀 것 없음
    issueBody({ add: [{ code: 'NVDA' }] }) + 'x'.repeat(20001), // 요청은 멀쩡해도 본문이 너무 길면 거절
  ];
  for (const body of bad) {
    const root = workspace();
    const before = cfgRaw(root);
    const r = applyIn(root, body);
    assert.equal(r.changed, false);
    assert.equal(r.output, 'changed=false\n');
    assert.ok(r.result.startsWith('⚠️ 반영하지 못했습니다'), r.result);
    assert.equal(cfgRaw(root), before);
  }
  const root = workspace('{ 깨진 설정');
  const r = applyIn(root, issueBody({ add: [{ code: 'NVDA' }] }));
  assert.equal(r.changed, false);
  assert.ok(r.result.includes('읽지 못해 반영하지 않았습니다'));
  assert.equal(cfgRaw(root), '{ 깨진 설정', '깨진 파일을 덮어쓰지 않음');
  const same = applyIn(workspace(), issueBody({ add: [{ code: '005930' }] }));
  assert.equal(same.changed, false, '이미 있는 종목만 → 바뀐 것 없음');
  assert.ok(same.result.startsWith('ℹ️ 바뀐 내용이 없습니다'));
});

// ---------- 매매 돌아보기(125차) — 시험 파일 만들기: EUC-KR 글자 · UTF-16 · xlsx(zip) · xls(복합 문서 + BIFF8) ----------
let EUC_MAP = null;
function eucKr(s) { // TextDecoder로 거꾸로 표를 만든 CP949 인코더(시험용)
  if (!EUC_MAP) {
    EUC_MAP = new Map();
    const dec = new TextDecoder('euc-kr');
    for (let a = 0x81; a <= 0xFE; a++) for (let b = 0x41; b <= 0xFE; b++) {
      const ch = dec.decode(Uint8Array.of(a, b));
      if (ch.length === 1 && ch.charCodeAt(0) !== 0xFFFD && !EUC_MAP.has(ch)) EUC_MAP.set(ch, [a, b]);
    }
  }
  const out = [];
  for (const ch of s) { const c = ch.charCodeAt(0); if (c < 0x80) out.push(c); else { const p = EUC_MAP.get(ch); if (!p) throw new Error(`EUC-KR에 없는 글자: ${ch}`); out.push(...p); } }
  return Uint8Array.from(out);
}
const utf16le = (s, bom = true) => { const b = Buffer.alloc((bom ? 2 : 0) + s.length * 2); let o = 0; if (bom) { b[0] = 0xFF; b[1] = 0xFE; o = 2; } for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), o + 2 * i); return new Uint8Array(b); };
const leN = (n, bytes) => { const b = Buffer.alloc(bytes); for (let i = 0; i < bytes; i++) b[i] = Math.floor(n / 2 ** (8 * i)) & 255; return b; };
// rows: [[값...]] — 짝수 열 글자는 공유 문자열, 홀수 열은 인라인 글자, 숫자는 그대로. 첫 공유 문자열은 글자 조각 둘 + 읽는 법(rPh)
function xlsxBytes(rows, method = 8) {
  const sst = [], sidx = new Map();
  const col = (i) => { let s = ''; i++; while (i) { s = String.fromCharCode(65 + ((i - 1) % 26)) + s; i = Math.floor((i - 1) / 26); } return s; };
  const xe = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let body = '';
  rows.forEach((r, ri) => {
    body += `<row r="${ri + 1}">`;
    r.forEach((v, ci) => {
      if (v === '' || v == null) return;
      const ref = `${col(ci)}${ri + 1}`;
      if (typeof v === 'number') body += `<c r="${ref}" s="1"><v>${v}</v></c>`;
      else if (ci % 2) body += `<c r="${ref}" t="inlineStr"><is><t>${xe(v)}</t></is></c>`;
      else { if (!sidx.has(v)) { sidx.set(v, sst.length); sst.push(v); } body += `<c r="${ref}" t="s"><v>${sidx.get(v)}</v></c>`; }
    });
    body += '</row>';
  });
  const sstXml = `<sst count="${sst.length}">${sst.map((s, i) => (i ? `<si><t>${xe(s)}</t></si>` : `<si><r><t>${xe(s.slice(0, 1))}</t></r><r><rPr><b/></rPr><t xml:space="preserve">${xe(s.slice(1))}</t></r><rPh sb="0" eb="1"><t>ヨミ</t></rPh></si>`)).join('')}</sst>`;
  return new Uint8Array(makeZip([
    ['[Content_Types].xml', '<Types/>'],
    ['xl/workbook.xml', '<workbook xmlns:r="x"><sheets><sheet name="체결" sheetId="1" r:id="rId3"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Type="x/styles" Target="styles.xml"/><Relationship Target="worksheets/sheet7.xml" Type="x/worksheet" Id="rId3"/></Relationships>'],
    ['xl/worksheets/sheet1.xml', '<worksheet><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>다른 시트</t></is></c></row></sheetData></worksheet>'],
    ['xl/worksheets/sheet7.xml', `<worksheet><cols><col min="1" max="3" width="12"/></cols><sheetData>${body}</sheetData></worksheet>`],
    ['xl/sharedStrings.xml', sstXml],
  ], { method }));
}
// xls(BIFF8) — cells: [[행, 열, 값, 꼴]] 꼴: sst·label·num·rk·rkc(×100 정수)·mulrk([값...])·fnum·fstr(수식 글자 결과 → STRING)
// splitAt = [공유 문자열 번호, 글자 수]면 그 글자 가운데서 SST를 CONTINUE로 나눈다 · mini면 4KB 미만(작은 섹터)
function xlsBytes(cells, { mini = false, splitAt = null, pad = true, encrypted = false } = {}) {
  const rec = (type, data) => Buffer.concat([leN(type, 2), leN(data.length, 2), data]);
  const wide = (s) => [...s].some((c) => c.charCodeAt(0) > 255);
  const chars = (s, w) => (w ? Buffer.from(utf16le(s, false)) : Buffer.from([...s].map((c) => c.charCodeAt(0))));
  const xlStr = (s) => { const w = wide(s); return Buffer.concat([leN(s.length, 2), Buffer.from([w ? 1 : 0]), chars(s, w)]); };
  const f64 = (n) => { const b = Buffer.alloc(8); b.writeDoubleLE(n); return b; };
  const rkInt = (n) => leN(((n << 2) | 2) >>> 0, 4), rkCent = (x) => leN(((Math.round(x * 100) << 2) | 3) >>> 0, 4);
  const strs = [], sidx = new Map();
  for (const c of cells) if (c[3] === 'sst' && !sidx.has(c[2])) { sidx.set(c[2], strs.length); strs.push(c[2]); }
  const sstParts = [leN(strs.length, 4), leN(strs.length, 4)], cont = [];
  let cur = sstParts;
  strs.forEach((s, i) => {
    const w = wide(s);
    if (splitAt && splitAt[0] === i) {
      const w2 = wide(s.slice(splitAt[1])); // 이어지는 레코드의 글자 꼴은 따로(앞이 2바이트여도 뒤가 영문이면 1바이트)
      cur.push(Buffer.concat([leN(s.length, 2), Buffer.from([w ? 1 : 0]), chars(s.slice(0, splitAt[1]), w)]));
      cur = cont;
      cur.push(Buffer.from([w2 ? 1 : 0]), chars(s.slice(splitAt[1]), w2));
    } else cur.push(xlStr(s));
  });
  const glob = [rec(0x0809, Buffer.concat([leN(0x0600, 2), leN(0x0005, 2), Buffer.alloc(12)]))];
  if (encrypted) glob.push(rec(0x002F, Buffer.alloc(6)));
  glob.push(rec(0x00FC, Buffer.concat(sstParts)));
  if (cont.length) glob.push(rec(0x003C, Buffer.concat(cont)));
  if (pad) glob.push(rec(0x00EF, Buffer.alloc(mini ? 64 : 4200))); // 크기 채우기 — 모르는 레코드는 건너뛴다
  glob.push(rec(0x000A, Buffer.alloc(0)));
  const sheet = [rec(0x0809, Buffer.concat([leN(0x0600, 2), leN(0x0010, 2), Buffer.alloc(12)]))];
  for (const [r, c, v, kind] of cells) {
    const rc = Buffer.concat([leN(r, 2), leN(c, 2), leN(15, 2)]);
    if (kind === 'sst') sheet.push(rec(0x00FD, Buffer.concat([rc, leN(sidx.get(v), 4)])));
    else if (kind === 'label') sheet.push(rec(0x0204, Buffer.concat([rc, xlStr(v)])));
    else if (kind === 'num') sheet.push(rec(0x0203, Buffer.concat([rc, f64(v)])));
    else if (kind === 'rk') sheet.push(rec(0x027E, Buffer.concat([rc, rkInt(v)])));
    else if (kind === 'rkc') sheet.push(rec(0x027E, Buffer.concat([rc, rkCent(v)])));
    else if (kind === 'mulrk') sheet.push(rec(0x00BD, Buffer.concat([leN(r, 2), leN(c, 2), ...v.map((x) => Buffer.concat([leN(15, 2), Number.isInteger(x) ? rkInt(x) : rkCent(x)])), leN(c + v.length - 1, 2)])));
    else if (kind === 'fnum') sheet.push(rec(0x0006, Buffer.concat([rc, f64(v), Buffer.alloc(8)])));
    else if (kind === 'fstr') { sheet.push(rec(0x0006, Buffer.concat([rc, Buffer.from([0, 0, 0, 0, 0, 0, 0xFF, 0xFF]), Buffer.alloc(8)]))); sheet.push(rec(0x0207, xlStr(v))); }
  }
  sheet.push(rec(0x000A, Buffer.alloc(0)));
  const data = Buffer.concat([...glob, ...sheet]);
  // 복합 문서 — 512바이트 섹터: 0 = FAT, 그다음 (작은 섹터 표·작은 스트림) · 통합 문서 · 디렉터리
  const SS = 512, sectors = [Buffer.alloc(SS)], fat = [0xFFFFFFFD];
  const alloc = (bytes) => {
    const start = sectors.length, n = Math.max(1, Math.ceil(bytes.length / SS));
    for (let i = 0; i < n; i++) { const s = Buffer.alloc(SS); bytes.copy(s, 0, i * SS, Math.min((i + 1) * SS, bytes.length)); sectors.push(s); fat.push(i === n - 1 ? 0xFFFFFFFE : start + i + 1); }
    return start;
  };
  let wbStart, rootStart = 0xFFFFFFFE, rootSize = 0, mfStart = 0xFFFFFFFE, nMf = 0;
  if (!mini) { assert.ok(data.length >= 4096, '일반 섹터 시험 파일은 4KB 이상'); wbStart = alloc(data); }
  else {
    assert.ok(data.length < 4096, '작은 섹터 시험 파일은 4KB 미만');
    const nm = Math.ceil(data.length / 64), mf = Buffer.alloc(SS);
    for (let i = 0; i < 128; i++) mf.writeUInt32LE(i < nm ? (i === nm - 1 ? 0xFFFFFFFE : i + 1) : 0xFFFFFFFF, i * 4);
    mfStart = alloc(mf); nMf = 1;
    const ms = Buffer.alloc(nm * 64); data.copy(ms);
    rootStart = alloc(ms); rootSize = ms.length; wbStart = 0;
  }
  const dir = Buffer.alloc(SS);
  const ent = (o, nm, type, start, size, child) => {
    for (let i = 0; i < nm.length; i++) dir.writeUInt16LE(nm.charCodeAt(i), o + 2 * i);
    dir.writeUInt16LE((nm.length + 1) * 2, o + 64); dir[o + 66] = type; dir[o + 67] = 1;
    dir.writeUInt32LE(0xFFFFFFFF, o + 68); dir.writeUInt32LE(0xFFFFFFFF, o + 72); dir.writeUInt32LE(child, o + 76);
    dir.writeUInt32LE(start, o + 116); dir.writeUInt32LE(size, o + 120);
  };
  ent(0, 'Root Entry', 5, rootStart, rootSize, 1);
  ent(128, 'Workbook', 2, wbStart, data.length, 0xFFFFFFFF);
  for (const o of [256, 384]) { dir.writeUInt32LE(0xFFFFFFFF, o + 68); dir.writeUInt32LE(0xFFFFFFFF, o + 72); dir.writeUInt32LE(0xFFFFFFFF, o + 76); }
  const dirStart = alloc(dir);
  for (let i = 0; i < 128; i++) sectors[0].writeUInt32LE(i < fat.length ? fat[i] : 0xFFFFFFFF, i * 4);
  const hdr = Buffer.alloc(512);
  Buffer.from([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1]).copy(hdr);
  hdr.writeUInt16LE(0x3E, 0x18); hdr.writeUInt16LE(3, 0x1A); hdr.writeUInt16LE(0xFFFE, 0x1C); hdr.writeUInt16LE(9, 0x1E); hdr.writeUInt16LE(6, 0x20);
  hdr.writeUInt32LE(1, 0x2C); hdr.writeUInt32LE(dirStart, 0x30); hdr.writeUInt32LE(4096, 0x38); hdr.writeUInt32LE(mfStart, 0x3C); hdr.writeUInt32LE(nMf, 0x40); hdr.writeUInt32LE(0xFFFFFFFE, 0x44);
  hdr.writeUInt32LE(0, 0x4C); for (let i = 1; i < 109; i++) hdr.writeUInt32LE(0xFFFFFFFF, 0x4C + i * 4);
  return new Uint8Array(Buffer.concat([hdr, ...sectors]));
}
// review.js의 계산부(화면 앞까지)를 따로 띄운다 — 화면 코드(document)는 빼고, 브라우저 내장(TextDecoder·DecompressionStream·Response)은 Node 것을 넘긴다
async function reviewCalc() {
  const vm = await import('node:vm');
  const js = fs.readFileSync(new URL('../docs/review.js', import.meta.url), 'utf8');
  const block = js.slice(js.indexOf('// ---------- 계산'), js.indexOf('// ---------- 화면'));
  return vm.runInNewContext(`${block}; ({ readTable, textTable, parseTrades, buildRounds, review, makeCtx, renderReview, mergeExecs, toDay, toSec, toNum, toSide, splitName, decodeText, ERR_TEXT })`,
    { TextDecoder, TextEncoder, DecompressionStream, Blob, Response, Uint8Array, DataView, ArrayBuffer });
}
const plainJ = (x) => JSON.parse(JSON.stringify(x)); // vm 안 배열·객체는 다른 영역 — 깊은 비교 전에 평범한 값으로
const nearly = (a, b, eps, what) => assert.ok(Math.abs(a - b) <= eps, `${what}: ${a} ≠ ${b}`);
const RV_TODAY = '20261127';

await test('매매 돌아보기(파일 읽기): EUC-KR CSV·UTF-8 BOM·UTF-16 탭·HTML 표(rowspan·colspan)·엑셀 2003 XML·xlsx·xls(BIFF8 — CONTINUE·작은 섹터) → 같은 체결', async () => {
  const R = await reviewCalc();
  const parse = async (bytes) => R.parseTrades(await R.readTable(bytes), RV_TODAY);
  // 체결내역 CSV(EUC-KR) — 제목 줄·최근 것부터·'A' 붙은 코드·합계 줄
  const f1 = await parse(eucKr(['체결내역 조회 (기간: 2026/11/24 ~ 2026/11/26)',
    '체결일자,체결시간,종목코드,종목명,매매구분,체결수량,체결단가,체결금액,수수료,제세금',
    '2026/11/26,09:12:30,A005930,삼성전자,현금매도,10,"103,000","1,030,000",150,"2,060"',
    '2026/11/26,09:01:05,A005930,삼성전자,현금매수,10,"100,000","1,000,000",150,0',
    '2026/11/25,09:40:00,A000660,SK하이닉스,매도,5,"190,000","950,000",140,"1,900"',
    '2026/11/25,09:02:00,A000660,SK하이닉스,매수,5,"200,000","1,000,000",150,0',
    '합계,,,,,30,,"3,980,000",590,"3,960"'].join('\r\n')));
  assert.ok(!f1.error, f1.error);
  assert.deepEqual(plainJ(f1.execs.map((e) => e.side + e.day.slice(6) + e.code)), ['B25000660', 'S25000660', 'B26005930', 'S26005930'], '일어난 순서·합계 줄 뺌');
  assert.equal(f1.info.hasCost, true); assert.equal(f1.info.hasTime, true); assert.equal(f1.info.kind, 'text');
  const r1 = R.buildRounds(f1.execs).rounds;
  assert.equal(r1.length, 2);
  const ss = r1.find((x) => x.code === '005930');
  nearly(ss.pnl, 1030000 - 150 - 2060 - 1000150, 0.01, '삼성 손익(수수료·세금 뺌)');
  nearly(ss.ret, ss.pnl / 1000150 * 100, 1e-9, '수익률 = 손익 ÷ 산 돈');
  assert.equal(ss.s0, 9 * 3600 + 65); assert.equal(ss.s1, 9 * 3600 + 750);
  // 거래내역(UTF-8 BOM) — 입출금·배당 줄 섞임, 정산금액 믿음, 시각 없음
  const f2 = await parse(new TextEncoder().encode(String.fromCharCode(0xFEFF) + ['거래일자,거래종류,종목명,거래수량,거래단가,거래금액,수수료,제세금,정산금액,예수금잔액',
    '2026.11.20,이체입금,,0,0,"5,000,000",0,0,"5,000,000","5,000,000"',
    '2026.11.20,이자입금,,0,0,12,0,2,10,"5,000,010"',
    '2026.11.20,장내매수,에코프로비엠,20,"150,000","3,000,000",450,0,"3,000,450","1,999,560"',
    '2026.11.21,장내매도,에코프로비엠,20,"156,000","3,120,000",468,"5,616","3,113,900","5,113,460"',
    '2026.11.21,배당금입금,삼성전자,0,0,"3,610",0,550,"3,060","5,116,520"',
    '2026.11.22,출금,,0,0,"100,000",0,0,"100,000","5,016,520"'].join('\n')));
  assert.equal(f2.execs.length, 2, '입출금·배당 줄은 뺌(그런 줄이 많아도 매매 구분 열을 찾음)');
  assert.equal(f2.info.hasTime, false);
  nearly(R.buildRounds(f2.execs).rounds[0].pnl, 3113900 - 3000450, 0.01, '정산금액 손익(열에 없는 비용까지)');
  // HTML 표(EUC-KR) — 제목 줄 + 두 줄 머리(rowspan·colspan) · 날짜는 묶음 첫 줄에만 · 이름 속 코드 · 오전/오후
  const html = `<html><head><meta charset="euc-kr"><style>td{x:1}</style></head><body><table border=1>
<tr><td colspan=6>주식 체결내역</td></tr>
<tr><th rowspan=2>일자</th><th rowspan=2>종목명</th><th rowspan=2>구분</th><th colspan=2>체결</th><th rowspan=2>시간</th></tr>
<tr><th>수량</th><th>단가</th></tr>
<tr><td>2026-11-26</td><td>삼성전자 (005930)</td><td>매수</td><td>10</td><td>100,000</td><td>오전 9:01:05</td></tr>
<tr><td></td><td>삼성전자 (005930)</td><td>매도</td><td>10</td><td>99,000</td><td>오후 1:30:00</td></tr>
</table></body></html>`;
  const t4 = await R.readTable(eucKr(html));
  assert.equal(t4.kind, 'html');
  const f4 = R.parseTrades(t4, RV_TODAY);
  assert.deepEqual(plainJ(f4.execs.map((e) => [e.side, e.day, e.sec, e.code, e.name])), [['B', '20261126', 32465, '005930', '삼성전자'], ['S', '20261126', 48600, '005930', '삼성전자']]);
  assert.equal(f4.info.hasCost, false, '수수료 열 없음');
  // 엑셀 2003 XML — 일시 한 칸 · '매도/매수' · ss:Index · 엔티티
  const cell = (v, t = 'String', a = '') => `<Cell${a}><Data ss:Type="${t}">${v}</Data></Cell>`;
  const t5 = await R.readTable(new TextEncoder().encode(`<?xml version="1.0"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet ss:Name="a"><Table>
<Row>${cell('주문일시')}${cell('종목명')}${cell('매도/매수')}${cell('체결량')}${cell('체결가')}</Row>
<Row>${cell('2026-11-25 08:45:10')}${cell('LG전자 &amp; 우')}${cell('매수', 'String', ' ss:Index="3"')}${cell(7, 'Number')}${cell(95000, 'Number')}</Row>
<Row>${cell('2026-11-25 09:03:00')}${cell('LG전자 &amp; 우')}${cell('매도')}${cell(7, 'Number')}${cell(97850, 'Number')}</Row></Table></Worksheet></Workbook>`));
  assert.equal(t5.kind, 'xml');
  const f5 = R.parseTrades(t5, RV_TODAY);
  assert.equal(f5.execs[0].name, 'LG전자 & 우'); assert.equal(f5.execs[0].sec, 8 * 3600 + 2710);
  // xlsx — 엑셀 날짜·시각 숫자 · 나눠 팔기 · rels로 고른 시트 · 공유/인라인 글자 · 저장(무압축)도
  const serial = (Date.UTC(2026, 10, 23) - Date.UTC(1899, 11, 30)) / 86400e3;
  const xrows = [['체결일자', '체결시각', '종목명', '매매구분', '체결수량', '체결단가', '수수료', '세금'],
    [serial, 0.37645833, '파두', '매수', 50, 30000, 225, 0], [serial, 0.38541667, '파두', '매도', 30, 31500, 142, 1890], [serial, 0.39583333, '파두', '매도', 20, 29000, 87, 1160]];
  for (const method of [8, 0]) {
    const t6 = await R.readTable(xlsxBytes(xrows, method));
    assert.equal(t6.kind, 'xlsx');
    assert.equal(t6.rows[0][0], '체결일자', '글자 조각 잇기·읽는 법 뺌');
    const f6 = R.parseTrades(t6, RV_TODAY);
    assert.ok(!f6.error, `${f6.error} ${JSON.stringify(f6.diag)}`);
    assert.equal(f6.execs[0].day, '20261123'); assert.equal(f6.execs[0].sec, 9 * 3600 + 126);
    const r6 = R.buildRounds(f6.execs).rounds;
    assert.equal(r6.length, 1, '나눠 판 것도 한 회차');
    nearly(r6[0].pnl, 945000 - 142 - 1890 + 580000 - 87 - 1160 - 1500225, 0.02, 'xlsx 손익(이동평균)');
    assert.equal(r6[0].s1, 9 * 3600 + 1800, '마지막 판 시각');
  }
  // xls(BIFF8) — SST가 글자 가운데서 CONTINUE로 나뉨(뒤 글자 꼴 바뀜) · LABELSST·LABEL·NUMBER·RK·MULRK·수식(숫자·글자)
  const xc = [[0, 0, '일자', 'sst'], [0, 1, '시간', 'sst'], [0, 2, '종목명', 'sst'], [0, 3, '매매구분', 'sst'], [0, 4, '체결수량', 'sst'], [0, 5, '체결단가', 'sst'], [0, 6, '체결금액', 'label'], [0, 7, '수수료', 'fstr'], [0, 8, '비고', 'sst'],
    [1, 0, '20261126', 'label'], [1, 1, '090105', 'label'], [1, 2, 'SK하이닉스', 'sst'], [1, 3, '매수', 'sst'], [1, 4, [10, 200000, 2000000], 'mulrk'], [1, 7, 300, 'num'], [1, 8, '코드 KRX', 'sst'],
    [2, 0, '20261126', 'fstr'], [2, 1, '091500', 'label'], [2, 2, 'SK하이닉스', 'sst'], [2, 3, '매도', 'sst'], [2, 4, 10, 'rk'], [2, 5, 210000, 'num'], [2, 6, 2100000, 'rkc'], [2, 7, 315, 'fnum']];
  const t7 = await R.readTable(xlsBytes(xc, { splitAt: [9, 3] }));
  assert.equal(t7.kind, 'xls');
  assert.equal(t7.rows[1][2], 'SK하이닉스');
  assert.equal(t7.rows[1][8], '코드 KRX', 'CONTINUE로 넘어가며 2바이트 → 1바이트 글자');
  assert.equal(t7.rows[2][3], '매도', '나뉜 뒤 공유 문자열');
  assert.equal(t7.rows[0][7], '수수료', '수식 글자 결과');
  assert.equal(t7.rows[2][6], '2100000', 'RK ×100');
  const f7 = R.parseTrades(t7, RV_TODAY);
  nearly(R.buildRounds(f7.execs).rounds[0].pnl, 2100000 - 315 - 2000300, 0.01, 'xls 손익');
  const t8 = await R.readTable(xlsBytes([[0, 0, '체결일자', 'sst'], [0, 1, '종목명', 'sst'], [0, 2, '구분', 'sst'], [0, 3, '수량', 'sst'], [0, 4, '단가', 'sst'],
    [1, 0, '2026-11-20', 'label'], [1, 1, '두산에너빌리티', 'sst'], [1, 2, '매수', 'sst'], [1, 3, 100, 'rk'], [1, 4, 50000, 'rk'],
    [2, 0, '2026-11-20', 'label'], [2, 1, '두산에너빌리티', 'sst'], [2, 2, '매도', 'sst'], [2, 3, 100, 'rk'], [2, 4, 51500.5, 'num']], { mini: true, pad: false }));
  nearly(R.buildRounds(R.parseTrades(t8, RV_TODAY).execs).rounds[0].pnl, 150050, 0.01, '작은 섹터 xls');
  await assert.rejects(R.readTable(xlsBytes(xc, { encrypted: true })), /암호가 걸린/, '암호 걸린 xls는 이유를 말함');
  await assert.rejects(R.readTable(new TextEncoder().encode('%PDF-1.7 ...')), /PDF는 읽을 수 없어요/);
  // UTF-16 탭(BOM) · 날짜 열 없는 당일 화면 → 오늘
  const f9 = await parse(utf16le(['종목명\t매매구분\t체결수량\t체결단가\t체결시간', '셀트리온\t매수\t5\t180,000\t09:00:12', '셀트리온\t매도\t5\t184,000\t09:03:40'].join('\r\n')));
  assert.equal(f9.info.dated, false);
  assert.deepEqual(plainJ(f9.execs.map((e) => e.day)), [RV_TODAY, RV_TODAY]);
});

await test('매매 돌아보기(열 찾기): 매매일지(한 줄에 매수·매도)·두 줄이 한 기록·구분 열이 시장이면 내용으로·해외 통화·못 읽으면 열 이름 줄(숫자 가림)', async () => {
  const R = await reviewCalc();
  const P = (s) => R.parseTrades(R.textTable(s), RV_TODAY);
  const j = P(['일자\t종목명\t매수수량\t매수평균가\t매수금액\t매도수량\t매도평균가\t매도금액\t수수료\t세금\t손익', '2026-11-24\t한화오션\t30\t100,000\t3,000,000\t30\t103,500\t3,105,000\t915\t5,589\t98,496',
    '합계\t\t30\t\t3,000,000\t30\t\t3,105,000\t915\t5,589\t98,496'].join('\n'));
  assert.equal(j.info.split, true);
  assert.deepEqual(plainJ(j.execs.map((e) => e.side)), ['B', 'S'], '같은 날 산 것 먼저');
  nearly(R.buildRounds(j.execs).rounds[0].pnl, 98496, 0.01, '매매일지 손익 — 수수료는 금액 비율, 세금은 판 쪽');
  const st = P(['주문번호\t종목명\t매매구분\t체결수량\t체결시간', '원주문번호\t종목코드\t주문유형\t체결단가\t체결일자',
    '0001\t카카오\t매수\t10\t09:05:00', '\t035720\t지정가\t45,000\t2026/11/24', '0002\t카카오\t매도\t10\t09:20:00', '\t035720\t지정가\t46,500\t2026/11/24'].join('\n'));
  assert.deepEqual(plainJ(st.execs.map((e) => [e.side, e.code, e.price, e.sec, e.day])), [['B', '035720', 45000, 32700, '20261124'], ['S', '035720', 46500, 33600, '20261124']]);
  const mk = P(['일자,구분,종목명,내용,수량,단가', '2026-11-23,코스닥,알테오젠,매수,3,"400,000"', '2026-11-23,코스닥,알테오젠,매도,3,"412,000"'].join('\n'));
  assert.deepEqual(plainJ(mk.execs.map((e) => e.side)), ['B', 'S'], "'구분'이 시장 구분이면 내용으로 찾은 열");
  const fx = P(['체결일자,종목명,매매구분,체결수량,체결단가,통화', '2026-11-20,TSLA,매수,1,350.5,USD', '2026-11-20,삼성전자,매도,5,"101,000",KRW', '2026-11-21,HD현대중공업,매수,2,"400,000",KRW'].join('\n'));
  assert.equal(fx.info.skip.foreign, 1, '원화가 아닌 줄 뺌');
  const v = R.review(fx.execs, R.makeCtx(), 3);
  assert.equal(v.rounds.length, 0); assert.equal(v.orphans.length, 1, '산 기록 없는 매도'); assert.equal(v.open.length, 1, '보유 중');
  assert.match(R.renderReview(v, { today: RV_TODAY }), /끝난 회차가 없어요/);
  const bad = P('가나,다라,마바\n1,234,567\n8,9,10');
  assert.equal(bad.error, 'head');
  assert.deepEqual(plainJ(bad.diag), ['가나 | 다라 | 마바', '0 | 000 | 000', '0 | 0 | 00'], '숫자는 0으로 가림');
  assert.equal(P('일자,종목명,수량,단가\n2026-11-20,삼성전자,1,100').error, 'side');
  assert.equal(P('일자,종목명,구분,수량,단가\n2026-11-20,삼성전자,입고,0,100').error, 'empty');
  // 최근 것부터 적힌 파일에서 같은 초에 사고판 것 — 뒤집어야 산 것이 먼저
  const tie = P(['체결일시,종목명,매매구분,체결수량,체결단가', '2026-11-26 09:30:00,셀트리온,매도,5,"184,000"', '2026-11-26 09:30:00,셀트리온,매수,5,"180,000"',
    '2026-11-26 09:10:00,카카오,매수,1,"45,000"', '2026-11-25 15:00:00,카카오,매도,2,"44,000"'].join('\n'));
  const tr = R.buildRounds(tie.execs);
  assert.equal(tr.rounds.length, 1, '같은 시각이면 파일 순서를 거꾸로(최근 것부터인 파일)'); assert.equal(tr.orphans.length, 1, '앞선 날 판 것만 산 기록 없음');
  assert.ok(R.ERR_TEXT.head && R.ERR_TEXT.side && R.ERR_TEXT.empty);
  // 낱개 — 날짜·시각·숫자·구분·종목
  assert.equal(R.toDay('2026년 11월 7일', RV_TODAY), '20261107'); assert.equal(R.toDay('26.11.07', RV_TODAY), '20261107');
  assert.equal(R.toDay('12/30', RV_TODAY), '20251230', '연도 없으면 올해 — 오늘보다 뒤면 지난해');
  assert.equal(R.toDay('11/26', RV_TODAY), '20261126'); assert.equal(R.toDay('46353', RV_TODAY), '20261127', '엑셀 날짜 숫자');
  assert.equal(R.toSec('090123'), 32483); assert.equal(R.toSec('90123'), 32483); assert.equal(R.toSec('0905'), 32700);
  assert.equal(R.toSec('오후 12:10'), 43800); assert.equal(R.toSec('오전 12:10'), 600); assert.equal(R.toSec('20261127093012'), 34212); assert.equal(R.toSec('0.5'), 43200);
  assert.equal(R.toNum('(1,234)'), -1234); assert.equal(R.toNum('△500'), -500); assert.equal(R.toNum('▲3.5%'), 3.5); assert.equal(R.toNum('1,000원'), 1000); assert.ok(Number.isNaN(R.toNum('2026-11-27')));
  assert.equal(R.toSide('신용매도상환'), 'S'); assert.equal(R.toSide('현금매수'), 'B'); assert.equal(R.toSide('매수/매도'), null); assert.equal(R.toSide('BUY'), 'B');
  assert.deepEqual(plainJ(R.splitName('KODEX 200', '')), { name: 'KODEX 200', code: '' });
  assert.deepEqual(plainJ(R.splitName('삼성전자', 'KR7005930003')), { name: '삼성전자', code: '005930' });
  assert.deepEqual(plainJ(R.splitName('A0001A0 신규', '')), { name: '신규', code: '0001A0' });
});

await test('매매 돌아보기(회차·묶음·그리기): 이동평균 회차 · 겹친 파일 한 번만 · 그날 시장·산 위치·판 뒤 종가·급등락 기록 · 시각별 · 목표 · 이름 이스케이프', async () => {
  const R = await reviewCalc();
  const e = (side, day, sec, name, code, qty, price, fee = 0, tax = 0) => ({ side, day, sec, name, code, qty, price, amt: qty * price, fee, tax, cash: side === 'B' ? qty * price + fee + tax : qty * price - fee - tax });
  // 겹침 — 같은 파일을 두 번 넣으면 한 번만, 한 파일 안 똑같은 줄(나눠 체결)은 그대로
  const a = [e('B', '20261126', 100, '가', '000001', 1, 100), e('B', '20261126', 100, '가', '000001', 1, 100), e('S', '20261126', 200, '가', '000001', 2, 100)];
  assert.equal(R.mergeExecs(a, a).length, 3);
  assert.equal(R.mergeExecs(a, [a[0], a[0], a[0]]).length, 4);
  // 물타기·나눠 팔기 — 보유가 0이 될 때까지 한 회차, 판 뒤 다시 사면 새 회차
  const w = R.buildRounds([e('B', '20261120', 33000, '나', '000002', 10, 1000), e('B', '20261120', 33100, '나', '000002', 10, 900), e('S', '20261120', 33200, '나', '000002', 5, 1000),
    e('S', '20261121', 33300, '나', '000002', 15, 980), e('B', '20261121', 34000, '나', '000002', 3, 1000)]);
  assert.equal(w.rounds.length, 1); assert.equal(w.open.length, 1, '다시 산 것은 보유 중');
  nearly(w.rounds[0].pnl, 5 * 1000 + 15 * 980 - 19000, 1e-6, '이동평균 손익');
  assert.equal(w.rounds[0].d1, '20261121');
  const d = (m, day) => Date.UTC(2026, m - 1, day);
  const ctx = R.makeCtx({
    list: { kr: [['005930', '삼성전자', 'KOSPI', 1], ['000660', 'SK하이닉스', 'KOSPI', 2]] },
    idx: { KOSPI: { dates: [d(11, 24), d(11, 25), d(11, 26)], closes: [4000, 4040, 3960] }, KOSDAQ: null },
    hist: { '005930': { dates: [d(11, 24), d(11, 25), d(11, 26)], closes: [98000, 99000, 104000] } },
    moves: { '005930': [{ d: '20261126', p: 5.05, r: '[특징주] 삼성전자, <b>HBM</b> 공급 기대' }] },
  });
  const execs = [
    e('B', '20261126', 32465, '삼성전자', '', 10, 100000, 150), e('S', '20261126', 33150, '삼성전자', '', 10, 103000, 150, 2060),
    e('B', '20261125', 32760, 'SK하이닉스', '000660', 5, 200000, 150), e('S', '20261125', 34800, 'SK하이닉스', '000660', 5, 190000, 140, 1900),
    e('B', '20261124', 31000, '<img src=x onerror=alert(1)>', '', 1, 1000), e('S', '20261124', 31100, '<img src=x onerror=alert(1)>', '', 1, 1100),
  ];
  const v = R.review(execs, ctx, 3);
  const ss = v.rounds.find((r) => r.code === '005930');
  assert.equal(ss.mkt, 'KOSPI', '이름으로 코드·시장 찾음');
  nearly(ss.mktPct, (3960 / 4040 - 1) * 100, 1e-9, '그날 코스피');
  nearly(ss.prem, (100000 / 99000 - 1) * 100, 1e-9, '산 위치(전날 종가 대비)');
  nearly(ss.after, (104000 / 103000 - 1) * 100, 1e-9, '판 뒤 그날 종가');
  assert.equal(ss.move.p, 5.05);
  const s = v.sum;
  assert.equal(s.all.n, 3); assert.equal(s.all.win, 2); assert.equal(s.hit, 1, '+3% 넘은 회차'); assert.equal(s.gain, 1); assert.equal(s.loss, 1);
  assert.equal(R.review(execs, ctx, 2.5).sum.hit, 2, '목표를 낮추면 늘어남');
  assert.deepEqual(plainJ(s.byTime.map((g) => [g.label, g.n])), [['9시 전 (프리마켓)', 1], ['09:00~09:04', 1], ['09:05~09:14', 1]]);
  assert.deepEqual(plainJ(s.byMkt.map((g) => g.label)), ['상승 (+0.5~2%)', '하락 (-0.5~2%)']);
  assert.deepEqual(plainJ(s.byPrem.map((g) => [g.label, g.n])), [['0~3% 위', 1]]);
  assert.equal(s.holdN, 3); nearly(s.holdLoss, (34800 - 32760) / 60, 1e-9, '손실 회차 보유(분)');
  assert.equal(s.afterN, 1); assert.equal(s.afterUp, 1);
  assert.deepEqual(plainJ(s.stocks.map((x) => x.name)), ['삼성전자', '<img src=x onerror=alert(1)>', 'SK하이닉스'], '종목별 손익 큰 순');
  // 하루 제한폭을 넘는 차이(분할 등)는 산 위치에서 뺌
  const split = R.review([e('B', '20261126', 32465, '삼성전자', '005930', 1, 20000), e('S', '20261126', 33000, '삼성전자', '005930', 1, 20500)], ctx, 3);
  assert.equal(split.rounds[0].prem, null);
  // 다음 날 판 회차 — 산 위치는 산 날의 전날 종가, 판 뒤 그날 종가는 같은 날 판 것만
  const over = R.review([e('B', '20261125', 32465, '삼성전자', '005930', 1, 99000), e('S', '20261126', 33000, '삼성전자', '005930', 1, 103000)], ctx, 3).rounds[0];
  nearly(over.prem, (99000 / 98000 - 1) * 100, 1e-9, '산 날(11/25)의 전날(11/24) 종가');
  assert.equal(over.after, null);
  const html = R.renderReview(v, { today: RV_TODAY, info: { hasCost: true } });
  assert.ok(!html.includes('<img src=x'), '종목 이름 이스케이프');
  assert.ok(!html.includes('<b>HBM</b>'), '급등락 이유 이스케이프');
  assert.match(html, /<b class="rv-v ">67%<\/b>/, '승률');
  assert.match(html, /목표 \+3% 이상/);
  assert.match(html, /수수료·세금 4,550원 뺀 값/);
  assert.match(html, /코스피 <span class="down-c">-2\.0%<\/span>/);
  assert.match(html, /그날 \+5\.05% · \[특징주\]/);
  assert.match(html, /11\/26\(목\)/, '올해면 연도 없이');
  assert.match(html, /09:01→09:12/);
  assert.match(html, /이익 회차는 평균 <b>7분<\/b>, 손실 회차는 평균 <b>34분<\/b>/);
  assert.match(R.renderReview(v, { today: RV_TODAY, info: { hasCost: false } }), /수수료·세금 열이 없어 빼기 전 금액/);
  // 많으면 '모두 보기' — 회차 30개·종목 10개까지 먼저
  const many = [];
  for (let i = 0; i < 35; i++) { const code = String(100000 + (i % 12)); many.push(e('B', '20261120', 33000 + i * 10, `종목${i % 12}`, code, 1, 1000), e('S', '20261120', 33005 + i * 10, `종목${i % 12}`, code, 1, 1010)); }
  const vm2 = R.review(many, R.makeCtx(), 3);
  const h2 = R.renderReview(vm2, { today: RV_TODAY });
  assert.match(h2, /data-more="rounds">모두 보기 \(35회\)/); assert.match(h2, /data-more="stocks">모두 보기 \(12종목\)/);
  assert.equal((h2.match(/<td class="c-day">/g) || []).length, 30);
  const h3 = R.renderReview(vm2, { today: RV_TODAY, all: true, allStocks: true });
  assert.equal((h3.match(/<td class="c-day">/g) || []).length, 35); assert.ok(!h3.includes('data-more'));
});

await test('매매 돌아보기 화면: 외부 통신 막힘(CSP connect-src self·form-action none)·스크립트는 이 사이트 것만·요소 id 맞음 · 대시보드 바닥글·설명서 링크', async () => {
  const page = fs.readFileSync(new URL('../docs/review.html', import.meta.url), 'utf8');
  const csp = /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(page)?.[1] || '';
  assert.match(csp, /connect-src 'self'/); assert.match(csp, /script-src 'self'/); assert.match(csp, /form-action 'none'/); assert.match(csp, /default-src 'self'/);
  assert.deepEqual([...page.matchAll(/<script\b[^>]*src="([^"]+)"/g)].map((m) => m[1]), ['./theme.js', './review.js'], '스크립트는 이 사이트 파일만');
  assert.ok(!/<form\b/i.test(page), '폼 없음');
  assert.match(page, /name="robots" content="noindex, nofollow"/);
  const js = fs.readFileSync(new URL('../docs/review.js', import.meta.url), 'utf8');
  const ids = [...new Set([...js.matchAll(/\$\('#([A-Za-z]+)'\)/g)].map((m) => m[1]))];
  assert.ok(ids.length >= 10, ids.join(','));
  for (const id of ids) assert.ok(page.includes(`id="${id}"`), `review.html에 #${id}`);
  assert.ok(!/https?:\/\//.test(js.replace(/^\s*\/\/.*$/gm, '')), '스크립트에 바깥 주소 없음');
  assert.match(js, /fetch\(v \? `\.\/data\/\$\{name\}\?v=\$\{v\}` : `\.\/data\/\$\{name\}`\)/, '대시보드 데이터만 읽음');
  assert.match(fs.readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8'), /<a href="\.\/review\.html">내 매매 돌아보기<\/a>/);
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.match(help, /<a href="#s11">매매 돌아보기<\/a>/); assert.match(help, /\{id:"s11", title:"⑪ 내 매매 돌아보기"/);
});

await test('봇: 코스피·코스닥 하루 종가 1년(indexhist.json — 매매 돌아보기의 그날 시장) · 30분 간격 · 못 받으면 직전 값 · 파일 지문', async () => {
  const root = workspace();
  await pipeline(root, CALM);
  const ix = read(root, 'indexhist.json');
  assert.ok(ix.KOSPI.closes.length >= 100 && ix.KOSDAQ.closes.length >= 100, '두 지수 모두');
  assert.equal(ix.KOSPI.dates.length, ix.KOSPI.closes.length);
  for (const sym of ['%5EKS11', '%5EKQ11']) assert.ok(NET.calls.some((u) => u.includes(`/chart/${sym}?interval=1d&range=1y`)), `${sym} 1년 일봉`);
  assert.match(read(root, 'manifest.json').files['indexhist.json'], /^[0-9a-f]{10}$/, '화면용 파일 지문');
  // 간격 밖(10분 뒤, 매번 새로 받기 아님) — 다시 받지 않음
  await pipeline(root, CALM, NOW_KR + 10 * MIN, { refreshAll: false });
  assert.ok(!NET.calls.some((u) => u.includes('range=1y')), '30분 간격 안엔 다시 안 받음');
  // 코스닥만 실패 — 코스피는 새 값, 코스닥은 직전 값
  const prev = read(root, 'indexhist.json');
  writeData(root, 'indexhist.json', { ...prev, KOSPI: { dates: prev.KOSPI.dates.slice(0, 50), closes: prev.KOSPI.closes.slice(0, 50) } });
  await pipeline(root, { ...CALM, yahoo: (m, u) => (/KQ11/.test(decodeURIComponent(m[1])) ? text('err', 500) : json(yahooChart(decodeURIComponent(m[1])))) });
  const after = read(root, 'indexhist.json');
  assert.ok(after.KOSPI.closes.length >= 100, '코스피 새로 받음');
  assert.deepEqual(after.KOSDAQ, prev.KOSDAQ, '코스닥은 직전 값 유지');
  // 처음부터 둘 다 실패하면 파일을 만들지 않음
  const r2 = workspace();
  await pipeline(r2, { ...CALM, yahoo: (m, u) => (/K[SQ]11/.test(decodeURIComponent(m[1])) ? text('err', 500) : json(yahooChart(decodeURIComponent(m[1])))) });
  assert.ok(!fs.existsSync(file(r2, 'indexhist.json')));
});

await test('Pages 배포 기다리기(pages-wait.mjs, 144차): 진행·대기 중인 Pages 배포만 셈(다른 워크플로·끝난 것·10분 넘게 도는 것은 아님) · wait — 끝날 때까지 최대 시간만큼 · busy — 아직 돌면 0(이번 분은 안 밂)·끝났거나 모르면 1 · 확인 실패·토큰 없음이면 안 기다림 · 워크플로가 푸시 전에 부름 · .nojekyll', async () => {
  const pw = await import(new URL('./pages-wait.mjs', import.meta.url));
  const now = T('2026-12-04T09:40:00+09:00');
  const iso = (ms) => new Date(ms).toISOString();
  const run = (o = {}) => ({ name: 'pages build and deployment', path: pw.PAGES_PATH, status: 'in_progress', created_at: iso(now - 61e3), run_started_at: iso(now - 60e3), ...o });
  // 어떤 실행을 '배포 중'으로 보나
  assert.equal(pw.busyPages([], now), null, '없음');
  assert.equal(pw.busyPages(null, now), null, '목록 아님');
  assert.ok(pw.busyPages([run()], now), '진행 중');
  assert.ok(pw.busyPages([run({ status: 'queued' })], now), '대기 중도 — 밀면 같이 취소된다');
  assert.equal(pw.busyPages([run({ status: 'completed' })], now), null, '끝난 것');
  assert.equal(pw.busyPages([run({ path: '.github/workflows/update.yml' })], now), null, '다른 워크플로');
  assert.equal(pw.busyPages([run({ run_started_at: iso(now - 11 * 60e3) })], now), null, '10분 넘게 도는 건 멈춘 것으로 — 안 기다림');
  assert.ok(pw.busyPages([run({ run_started_at: iso(now - 9 * 60e3) })], now), '9분째는 기다림');
  assert.ok(pw.busyPages([run({ run_started_at: null })], now), '시작 시각이 없으면 만든 시각');
  assert.equal(pw.busyPages([run({ run_started_at: null, created_at: 'x' })], now), null, '시각을 모르면 안 기다림');
  assert.ok(pw.busyPages([run({ status: 'completed' }), run({ status: 'queued' })], now), '목록 어디에 있든');
  // 기다리기 — 시계·잠은 가짜(잠이 50번 넘으면 끝없는 기다림으로 실패)
  let t, calls, naps;
  const reset = () => { t = now; calls = 0; naps = []; };
  const clock = () => t;
  const sleep = async (ms) => { naps.push(ms); if (naps.length > 50) throw new Error('끝없이 기다림'); t += ms; };
  const seq = (...lists) => async () => { const l = lists[Math.min(calls, lists.length - 1)]; calls++; if (l instanceof Error) throw l; return l; };
  reset();
  assert.deepEqual(await pw.waitPages({ listRuns: seq([run({ status: 'completed' })]), maxMs: 240e3, clock, sleep }), { r: 'free', waited: 0 }, '돌던 배포 없음 — 바로');
  assert.deepEqual(naps, []);
  reset();
  assert.deepEqual(await pw.waitPages({ listRuns: seq([run()], [run()], []), maxMs: 240e3, clock, sleep }), { r: 'free', waited: 16e3 }, '8초마다 다시 보다가 끝나면 바로');
  assert.equal(calls, 3);
  reset();
  assert.deepEqual(await pw.waitPages({ listRuns: seq([run()]), maxMs: 30e3, clock, sleep }), { r: 'timeout', waited: 30e3 }, '최대 시간까지만');
  assert.deepEqual(naps, [8e3, 8e3, 8e3, 6e3], '마지막은 남은 만큼만');
  reset();
  assert.deepEqual(await pw.waitPages({ listRuns: seq([run()]), maxMs: 0, clock, sleep }), { r: 'timeout', waited: 0 }, '0초면 보기만');
  reset();
  assert.deepEqual(await pw.waitPages({ listRuns: seq(new Error('HTTP 502')), maxMs: 240e3, clock, sleep }), { r: 'unknown', waited: 0 }, '확인 실패 — 안 기다림');
  reset();
  assert.deepEqual(await pw.waitPages({ listRuns: seq([run()], new Error('timeout')), maxMs: 240e3, clock, sleep }), { r: 'unknown', waited: 8e3 }, '기다리다 실패해도 더 안 기다림');
  // 종료 코드 — busy: 아직 돌면 0(이번엔 안 밂) · wait: 늘 0
  assert.deepEqual(['free', 'timeout', 'unknown'].map((r) => pw.exitCodeOf('busy', r)), [1, 0, 1]);
  assert.deepEqual(['free', 'timeout', 'unknown'].map((r) => pw.exitCodeOf('wait', r)), [0, 0, 0]);
  // Actions 목록 받기 — 이 저장소의 Pages 배포(event=dynamic)만 · 워크플로 자체 토큰 · 시간 제한
  const seen = [];
  const fake = (status, body) => async (u, o) => { seen.push({ u, o }); return { ok: status === 200, status, json: async () => body }; };
  const list = await pw.runsLister({ token: 'TKN', repo: 'ROK-LJM/RealTime_StockNews', fetchImpl: fake(200, { workflow_runs: [run()] }) })();
  assert.equal(list.length, 1);
  assert.equal(seen[0].u, 'https://api.github.com/repos/ROK-LJM/RealTime_StockNews/actions/runs?event=dynamic&per_page=10');
  assert.equal(seen[0].o.headers.Authorization, 'Bearer TKN');
  assert.ok(seen[0].o.signal, '시간 제한');
  await assert.rejects(pw.runsLister({ token: 'TKN', repo: 'a/b', fetchImpl: fake(403, {}) })(), /403/);
  await assert.rejects(pw.runsLister({ token: 'TKN', repo: 'a/b', fetchImpl: fake(200, { message: 'x' }) })(), /모양/);
  // 명령 — 기본 시간(wait 240초·busy 40초) · 초를 주면 그만큼 · 토큰·저장소가 없으면 안 기다림(받지도 않음)
  const ENV = { GITHUB_TOKEN: 'TKN', GITHUB_REPOSITORY: 'a/b' };
  const busyRuns = () => fake(200, { workflow_runs: [run()] });
  reset();
  assert.deepEqual(await pw.runCli(['busy'], ENV, { fetchImpl: busyRuns(), clock, sleep }), { r: 'timeout', waited: 40e3, code: 0 }, 'busy 기본 40초 — 아직 돌면 이번엔 안 밂');
  reset();
  assert.deepEqual(await pw.runCli(['wait'], ENV, { fetchImpl: busyRuns(), clock, sleep }), { r: 'timeout', waited: 240e3, code: 0 }, 'wait 기본 240초 — 그래도 민다');
  reset();
  assert.deepEqual(await pw.runCli(['busy', '16'], ENV, { fetchImpl: busyRuns(), clock, sleep }), { r: 'timeout', waited: 16e3, code: 0 }, '초를 주면 그만큼');
  reset();
  assert.deepEqual(await pw.runCli(['busy'], ENV, { fetchImpl: fake(200, { workflow_runs: [] }), clock, sleep }), { r: 'free', waited: 0, code: 1 }, '돌던 배포 없음 — 민다');
  reset();
  assert.deepEqual(await pw.runCli(['busy'], ENV, { fetchImpl: fake(500, {}), clock, sleep }), { r: 'unknown', waited: 0, code: 1 }, 'API 실패 — 민다');
  reset(); seen.length = 0;
  assert.deepEqual(await pw.runCli(['busy'], {}, { fetchImpl: busyRuns(), clock, sleep }), { r: 'unknown', waited: 0, code: 1 }, '토큰 없음(로컬) — 민다');
  assert.deepEqual(await pw.runCli(['wait'], { GITHUB_TOKEN: 'TKN' }, { fetchImpl: busyRuns(), clock, sleep }), { r: 'unknown', waited: 0, code: 0 }, '저장소 이름 없음');
  assert.equal(seen.length, 0, '받지도 않음');
  // 워크플로 — 권한(읽기만) · 정규 회차는 커밋 뒤 푸시 전에 기다림 · 아침 눈금은 아직 돌면 그 분은 건너뛰고 끝에서 꼭 민다 · 토큰은 푸시하는 두 단계에만
  const yml = fs.readFileSync(new URL('../.github/workflows/update.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(yml, /^permissions:\n  contents: write\n(?:  #.*\n)?  actions: read\n/m, 'actions: read 권한');
  assert.match(yml, /git commit -m "data: [^\n]*\n(?:\s*#[^\n]*\n)*\s*node scripts\/pages-wait\.mjs wait 240 \|\| true\n(?:\s*#[^\n]*\n)*\s*for i in 1 2 3 4 5; do/, '정규 회차 — 커밋 뒤 푸시 전에 기다림');
  assert.match(yml, /^ {10}pending=0\n {10}for n in \$\(seq 1 22\); do/m, '처음엔 밀 것 없음');
  assert.match(yml, /git commit -q -m "data\(개장\): [^\n]*"; pending=1; fi\n\s*if \[ "\$pending" = 0 \]; then continue; fi\n\s*if node scripts\/pages-wait\.mjs busy 40; then continue; fi\n\s*for i in 1 2 3; do\n\s*if git pull -q --rebase --autostash origin main && git push -q origin HEAD:main; then pending=0; break; fi/, '아침 눈금 — 아직 돌면 이번 분은 건너뜀');
  assert.match(yml, /\n {10}done\n {10}if \[ "\$pending" = 1 \]; then\n {12}node scripts\/pages-wait\.mjs wait 120 \|\| true\n {12}for i in 1 2 3; do\n {14}if git pull -q --rebase --autostash origin main && git push -q origin HEAD:main; then break; fi/, '끝에서 못 민 커밋을 꼭 민다');
  assert.equal((yml.match(/GITHUB_TOKEN: \$\{\{ github\.token \}\}/g) || []).length, 2, '토큰은 푸시하는 두 단계에만');
  assert.ok(fs.existsSync(new URL('../docs/.nojekyll', import.meta.url)), 'Jekyll 빌드 건너뜀(배포가 짧아지게)');
});

await test('이유(145차): 내린 날엔 방향 말 없는 홍보성 소식(출시·공동 구축·업무협약·MOU·맞손·인증 획득…)을 이유로 안 씀(봇·화면 같음) · 무산·지연·논란 말이 붙으면·방향 말이 있으면·오른 날은 그대로 · 지난 급등락 기록도 비움', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const f = vm.runInNewContext(block + '; ({ pickReasonNews })', { state: { analysis: {}, news: {}, disc: {} }, kstYmd });
  const day = '20261204', at = T('2026-12-04T10:09:00+09:00');
  const it = (title) => ({ title, pubMs: at, sentiment: src.tagSentiment(title) });
  const both = (list, pct, names = []) => {
    const a = src.pickReasonNews(list, pct, day, kstYmd, names), b = f.pickReasonNews(list, pct, day, kstYmd, names);
    assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음: ' + list.map((x) => x.title).join(' / '));
    return a?.title ?? null;
  };
  // 실제 제목 — 11/30 LG생활건강 -5.94% · 12/4 로보티즈 -4.64%(그날 기사 그대로)
  const PR = ['LG생활건강, ‘플라셀 나이트 콜라겐’ 출시…저분자 어린연어콜라겐펩타이드 최대 함량', '무빈·로보티즈, 휴머노이드 학습 데이터 공동 구축',
    '라이다 모션 데이터 무빈, 로보티즈와 휴머노이드 학습용 데이터 MOU', 'GS건설, 현대건설·현대ENG와 건설로봇 도입 ‘맞손’',
    '해수부·한화오션, 거제 바다숲 조성 업무협약', 'LIG D&A, NATO 품질보증시스템(AQAP-2110) 인증 획득', '한화에어로스페이스, 1만파운드급 항공엔진 개발 착수…국산 엔진 기술 자립 가속',
    "에이피알, 첫 EBD 의료기기 '메디큐브 맥스트리' 론칭", 'LS머트리얼즈·LS일렉트릭, 순간 전력 변동 대응 기술 공동 개발'];
  for (const t of PR) {
    assert.equal(src.tagSentiment(t).tone, 'neutral', '방향 말 없는 홍보성: ' + t);
    assert.equal(both([it(t)], -4.64), null, '내린 날엔 이유 아님: ' + t);
    assert.equal(both([it(t)], 4.64), t, '오른 날은 그대로: ' + t);
    assert.equal(both([it(t), it('반도체 업황 점검')], -3), '반도체 업황 점검', '다른 기사가 있으면 그것: ' + t);
  }
  // 무산·지연·논란 말이 붙으면 내린 날의 이유가 될 수 있다 · 방향 말이 있으면 그 방향대로 · 홍보 말이 없으면 그대로
  for (const t of ['로보티즈, 휴머노이드 공동 개발 중단', '에이피알, 의료기기 출시 지연', 'MOU 체결 논란', '에이피알, 기기 출시 일정 해지 통보']) assert.equal(both([it(t)], -4.64), t, '무산·지연: ' + t);
  assert.equal(both([it('로보티즈, MOU 소식에도 하락')], -4.64), '로보티즈, MOU 소식에도 하락', '내림 말이 있으면 그대로');
  assert.equal(both([it('로보티즈, 휴머노이드 데이터 MOU에 상승')], -4.64), null, '오름 말은 원래대로 반대 방향이라 빠짐');
  assert.equal(both([it('로보티즈, 휴머노이드 학습 데이터 점검')], -4.64), '로보티즈, 휴머노이드 학습 데이터 점검', '홍보 말 없음');
  assert.equal(both([it(PR[1])], 0), PR[1], '보합(0%)은 그대로');
  // 급등락 기록 — 지난날 내린 날의 홍보성 이유는 비운다(오른 날의 것·다른 이유는 그대로)
  const root = workspace();
  writeData(root, 'moves.json', { '005930': [
    { d: '20261013', p: -5.94, r: 'LG생활건강, ‘플라셀 나이트 콜라겐’ 출시…저분자 어린연어콜라겐펩타이드 최대 함량', s: 'news' },
    { d: '20261012', p: 4.1, r: '삼성전자, 냉장·냉동 통합 솔루션 출시…콜드체인 시장 공략', s: 'news' },
    { d: '20261010', p: -2.5, r: '삼성전자, 반도체 우려에 하락', s: 'news' },
  ] });
  await pipeline(root, { krAt: NOW_KR });
  const byDay = Object.fromEntries(read(root, 'moves.json')['005930'].map((x) => [x.d, [x.r, x.s]]));
  assert.deepEqual(byDay['20261013'], ['', ''], '내린 날의 출시 소식은 비움');
  assert.deepEqual(byDay['20261012'], ['삼성전자, 냉장·냉동 통합 솔루션 출시…콜드체인 시장 공략', 'news'], '오른 날은 그대로');
  assert.deepEqual(byDay['20261010'], ['삼성전자, 반도체 우려에 하락', 'news'], '맞는 이유는 그대로');
});

await test("이유·호재악재(146차): 이유 기사는 앞 평일부터(봇·화면 같음 — 이틀 넘게 지난 기사는 오늘 이유 아님, 월요일엔 금요일·토요일 기사도) · '우려 과도·우려 해소·우려를 불식·앞서간 우려 속 기회'는 호재('공급과잉 우려'·'불확실성 해소 필요'는 그대로)", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews, prevWeekdayYmd })`, {});
  for (const d of ['20261204', '20261207', '20261208', '20261205', '20261206', '20261201']) assert.equal(f.prevWeekdayYmd(d), util.prevWeekday(d), '앞 평일 봇·화면 같음: ' + d);
  const it = (title, iso) => ({ title, pubMs: T(iso), sentiment: src.tagSentiment(title) });
  const both = (list, pct, day, names = []) => {
    const a = src.pickReasonNews(list, pct, day, kst, names), b = f.pickReasonNews(list, pct, day, kst, names);
    assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음: ' + list.map((x) => x.title).join(' / ') + ' @' + day);
    return a?.title ?? null;
  };
  // 실제 12/4(금) — 로보티즈 -6.63%에 12/2 22:41 기사, 대덕전자 -2.42%에 12/2 17:53 기사가 화면 '왜 움직였나'에 떴다(봇 기록은 이미 안 씀)
  const robo = it('[종목 브리핑] 로보티즈 기관 3거래일 469억원 순매도', '2026-12-02T22:41:00+09:00');
  const daed = it('대덕전자 10%이상주주 국민연금공단, 소유 주식 수량 14만1196주 감소…소유 지분율 0.27%p 하락', '2026-12-02T17:53:00+09:00');
  assert.equal(both([robo], -6.63, '20261204', ['로보티즈']), null, '이틀 전 기사는 오늘 이유 아님');
  assert.equal(both([daed], -2.42, '20261204', ['대덕전자']), null, '이틀 전 기사는 오늘 이유 아님(대덕전자)');
  assert.equal(both([daed], -2.42, '20261203', ['대덕전자']), daed.title, '다음 날(앞 평일 기사)은 그대로');
  assert.equal(both([robo], -6.63, '20261203', ['로보티즈']), null, '다음 날 — 외국인·기관 매매만 전하는 제목은 지난 날 것이면 이유 아님(160차 · 138차)');
  assert.equal(both([robo], -6.63, '20261202', ['로보티즈']), robo.title, '그날은 그대로');
  // 월요일(12/7) — 금·토 기사는 앞 평일 안, 목요일 기사는 아님
  const thu = it('로보티즈, 액추에이터 대규모 수주 계약', '2026-12-03T18:10:00+09:00'), fri = it('로보티즈, 휴머노이드 대규모 수주 계약', '2026-12-04T18:10:00+09:00');
  const sat = it('로보티즈, 미국 물류사와 공급 계약 체결', '2026-12-05T09:00:00+09:00');
  assert.equal(both([fri], 5, '20261207', ['로보티즈']), fri.title, '월요일엔 금요일 기사까지');
  assert.equal(both([sat], 5, '20261207', ['로보티즈']), sat.title, '월요일엔 토요일 기사도');
  assert.equal(both([thu], 5, '20261207', ['로보티즈']), null, '월요일에 목요일 기사는 아님');
  assert.equal(both([thu, fri], 5, '20261207', ['로보티즈']), fri.title, '목요일 기사를 건너뛰고 금요일 것');
  // 날짜를 모르는 기사·거래일 없이(애프터마켓 이유)는 그대로
  assert.equal(both([{ title: thu.title, sentiment: thu.sentiment }], 5, '20261207', ['로보티즈']), thu.title, '날짜 모르는 기사는 그대로');
  assert.equal(both([thu], 5, '', ['로보티즈']), thu.title, '거래일 없이는 그대로');
  // 태그 — 우려가 지나갔다·과하다·기회라는 말은 호재(실제 제목 · 마지막은 '우려 속 기회'만 든 꼴)
  const UP = ["[리포트 브리핑]효성중공업, '앞서간 우려 속 기회' 목표가 3,000,000원 - 키움증권", 'KB증권 “메모리 공급과잉 우려 과도”…삼성전자·SK하이닉스 반등 기대',
    '신한證 “파두, 낸드 우려 과도…2027년 매출 6000억원 넘을 것”', "[리포트 브리핑]SK하이닉스, '실적은 우려를 불식시킬 것' 목표가 3,200,000원 - IBK투자증권",
    "[리포트 브리핑]HD현대중공업, '실적&임단협 우려 해소, 발전엔진 수요 폭발적' 목표가 640,000원 - SK증권", "[리포트 브리핑]HD현대중공업, '피크아웃 우려를 이겨낼 조선사' 목표가 610,000원 - 유진투자증권",
    '에이피알, 美 블랙프라이데이 ‘독주’…성장 둔화 우려 잠재운다', 'LIG D&A, 입찰 제한 집행 정지 인용…수주 공백 우려 덜고 법정 공방으로', "[특징주] 삼성전자·SK하이닉스, 코어위브 자금 우려 완화.. '상승세'",
    '“LIG디펜스에어로스페이스, 불확실성 해소가 반등 시작”', '삼전·닉스 고점 대비 55% 급락에…KB證 "과도한 공포·반등 가능성↑"', '조선주, 수요 우려 속 기회 — 증권가'];
  for (const t of UP) assert.equal(src.tagSentiment(t).label, '호재', '우려가 지나감·과함·기회: ' + t);
  // 그대로 — 공급과잉 우려·아직 남은 불확실성·목표가 하향·우려만·급락 기사
  assert.equal(src.tagSentiment('AI 투자 둔화·공급 과잉 우려에 주가 ‘반토막’…삼성전기, 10조 투자·차입금 급증 이중고').label, '악재', '공급 과잉 우려');
  assert.equal(src.tagSentiment('[증시키워드] 골드만삭스, 삼성전자·SK하이닉스 목표가↓⋯공급과잉 우려').label, '악재', '공급과잉 우려·목표가↓');
  assert.equal(src.tagSentiment('LIG D&A, 입찰제한 제재 불확실성 해소 필요').label, '악재', '아직 남은 불확실성');
  assert.equal(src.tagSentiment('"LIG D&A, 입찰제한 제재 불확실성 해소 필요…목표가↓"-한국').label, '악재', '목표가 하향');
  assert.equal(src.tagSentiment('삼성전자, 반도체 우려에 급락').label, '악재', '우려만');
  assert.notEqual(src.tagSentiment('美 ′블루웨이브′ 후폭풍…삼성전자·SK하이닉스 동반 급락, ＂과도한 우려로 저점 도달＂ 분석도').label, '호재', '급락 기사는 호재 아님');
  // 실제 12/4 효성중공업 -3.83% — 12/3 '앞서간 우려 속 기회' 리포트는 이제 호재라 내린 날의 이유 아님(오른 날엔 그대로)
  const hs = it(UP[0], '2026-12-03T10:04:00+09:00');
  assert.equal(both([hs], -3.83, '20261204', ['효성중공업']), null, '내린 날엔 좋은 리포트 아님');
  assert.equal(both([hs], 3.83, '20261204', ['효성중공업']), hs.title, '오른 날엔 그대로');
  // 급등락 기록(봇) — 월요일 기록에 토요일 기사(예전엔 하루 전 날짜부터라 빠졌다) · 금요일 기록에 수요일 기사는 아님
  const rss1 = (title, iso) => (m, u) => text(`<?xml version="1.0"?><rss><channel><item><title>${queryName(u)}, ${title} - 테스트일보</title><link>https://news.example.com/n</link><pubDate>${new Date(T(iso)).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item></channel></rss>`);
  const realNow = Date.now;
  try {
    const mon = T('2026-12-07T03:00:00Z'), fri2 = T('2026-12-04T03:00:00Z');
    const r1 = workspace(), r2 = workspace();
    Date.now = () => mon + 5 * MIN; // 뉴스 받기의 '최근 2일' 기준도 그 시각으로
    await pipeline(r1, { gemini: () => text('upstream error', 500), krAt: mon, news: rss1('대규모 수주 계약 체결', '2026-12-05T14:00:00+09:00') }, mon + 5 * MIN);
    const m1 = read(r1, 'moves.json')['005930'][0];
    assert.deepEqual([m1.d, m1.s], ['20261207', 'news'], '월요일 기록에 토요일 기사');
    Date.now = () => fri2 + 5 * MIN;
    await pipeline(r2, { gemini: () => text('upstream error', 500), krAt: fri2, news: rss1('대규모 수주 계약 체결', '2026-12-02T22:41:00+09:00') }, fri2 + 5 * MIN);
    const m2 = read(r2, 'moves.json')['005930'][0];
    assert.equal(m2.d, '20261204', '금요일 기록');
    assert.notEqual(m2.s, 'news', '금요일 기록에 수요일 기사는 아님');
  } finally { Date.now = realNow; }
});

await test('지수 원인 빨리(150차): 원인 말(따옴표 말·發·소식에·우려에·쇼크…, 흔한 말은 뺌) · 두 지수가 같은 방향이면 서로의 오늘 기사를 함께 · 판단 뒤 새 원인 기사가 그 판단에 없으면 90분 안이어도 15분 뒤부터 다시(장중·급등락만, 한도 2번 앞당김) · 화면 "분석 뒤 새 기사"', async () => {
  src.resetState(); src.setAiBudget(null);
  // ① 원인 말 — 실제 12/4 제목들
  for (const [t, w] of [
    ["코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환", ['오픈AI', '매출부진']],
    ['코스피 상승 폭 반납하고 하락 전환…미국 AI發 투심 악화', ['AI']],
    ['오픈AI 매출 부진 소식에 코스닥 급락…매도 사이드카 발동', ['오픈AI', '매출']],
    ['[서학개미 레이더] 삼성전자 주가 -3.2%…오픈AI 쇼크에 외인 1조 던졌다', ['오픈AI']],
    ['[특징주] 오픈AI 성장 둔화 우려에 삼성전자·SK하이닉스 하락 전환', ['오픈AI', '성장']],
    ['트럼프 관세 쇼크에 코스피 급락', ['트럼프', '관세']],
    ['[단독] 관세 쇼크에 코스피 급락', ['관세']],
    ['AI 거품 우려 확산에 반도체주 약세', ['AI', '거품']],
    ['트럼프 발언… 엔비디아 실적 쇼크에 반도체 약세', ['엔비디아', '실적']],
  ]) assert.deepEqual(src.causeWords(t), w, t);
  for (const t of ['[속보] 급락 전환에 코스닥·코스피 잇단 매도 사이드카 발동', "코스피 돌연 '급제동'.. 삼성전자·SK하이닉스 일제히 뚝 > 뉴스", "美증시 공포지수 급락… '산타랠리' 올까",
    '외국인 매도 우려에 코스피 하락', '코스닥 반등의 ‘복병’ 된 CB…주가 급락에 불어난 잠재 매물 [투자360]', '코스피·코스닥 매도 사이드카 발동.. 매도 폭탄에 증시 패닉 > 뉴스',
    '코스피, 5700선 문턱서 하락 전환…단기 급등에 차익실현[장중시황]', '코스피 1% 넘게 급락 전환…나스닥 선물도 음전(상보)', '반등 기대감에 코스피 상승', '뉴욕증시 VIX 공포지수 급등'])
    assert.deepEqual(src.causeWords(t), [], '원인 말 아님: ' + t);
  // ② 기사 합치기 — 12/4 코스닥 검색은 어제·아침 기사뿐, 코스피 검색엔 오늘 원인 기사
  const at = (hm, d = '2026-12-04') => T(`${d}T${hm}:00+09:00`);
  const h = (title, hm, d) => ({ title, source: '테스트일보', pubMs: at(hm, d), link: 'https://news.example.com/' + hm.replace(':', '') + (d || '') });
  const OPEN_AI = h("코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환", '12:50');
  const US_AI = h('코스피 상승 폭 반납하고 하락 전환…미국 AI發 투심 악화', '11:45');
  const KOSPI_OLD = h('‘20만 전자’ 고지 일단 탈환…코스피, 3%대 급등해 5500선 회복', '16:29', '2026-12-03');
  const KQ = [h('[서울데이터랩] 코스닥, 상승 출발 뒤 하락 전환…외국인·기관 매도에 751.13 마감', '09:25'), h('코스닥 반등의 ‘복병’ 된 CB…주가 급락에 불어난 잠재 매물 [투자360]', '16:50', '2026-12-03')];
  const NOW = at('12:55');
  assert.deepEqual(src.mergeHeads(KQ, [OPEN_AI, US_AI, KOSPI_OLD], NOW).map((x) => x.title), [OPEN_AI.title, US_AI.title, KQ[0].title, KQ[1].title], '새 기사부터 · 다른 지수의 지난 날 기사는 뺌');
  assert.deepEqual(src.mergeHeads(KQ, null, NOW), KQ, '함께 쓸 기사가 없으면 그대로');
  assert.equal(src.mergeHeads([OPEN_AI], [{ ...OPEN_AI, link: 'https://news.example.com/other' }], NOW).length, 1, '같은 소식은 하나');
  // ③ 판단 뒤 새 원인 기사
  const SIDECAR = h('[속보] 코스닥 매도 사이드카…SK하이닉스 -5% 급락', '12:52');
  const AI1220 = { summary: '미국 AI 관련 투자 심리 악화와 단기 급등에 따른 차익 실현 매물이 쏟아지며 코스피가 2% 넘게 급락하고 있습니다.', items: [{ title: US_AI.title, why: 'w' }], model: 'm' };
  const pool = [SIDECAR, OPEN_AI, US_AI];
  assert.equal(src.freshCause(pool, AI1220, at('12:20'), -2.52, NOW), OPEN_AI, '판단에 없는 원인(오픈AI)');
  assert.equal(src.freshCause(pool, { ...AI1220, summary: '오픈AI 매출 부진 우려에 코스피 급락' }, at('12:20'), -2.52, NOW), null, '이미 판단에 있으면 아님');
  assert.equal(src.freshCause(pool, AI1220, at('12:51'), -2.52, NOW), null, '판단 전 기사는 아님');
  assert.equal(src.freshCause([h("'반도체 훈풍'에 코스피 상승 전환", '12:50')], AI1220, at('12:20'), -2.52, NOW), null, '지금 방향과 반대 제목은 아님');
  assert.equal(src.freshCause([OPEN_AI], AI1220, at('12:20'), -2.52, at('09:10', '2026-12-05')), null, '다른 날 기사는 아님');
  assert.equal(src.freshCause([US_AI], { summary: '외국인과 기관의 동반 매도세가 거세지며 코스닥 지수가 1% 넘게 급락', items: [] }, at('11:25'), -3.52, at('12:20')), US_AI, "코스닥 판단엔 'AI'가 없음");
  // ④ 다시 판단 — 12:20 판단을 이어 쓰던 12:55에 오픈AI 기사(90분 안)
  const prev = { dir: 'down', query: '코스피 급락 이유', ai: AI1220, aiAt: at('12:20'), aiSig: `-2|${US_AI.title}`, aiQuery: '코스피 급락 이유', aiPct: -2.17 };
  const body = () => { const b = NET.bodies.find((x, i) => isGemini(NET.calls[i])); return b ? JSON.parse(b).contents[0].parts[0].text : ''; };
  const go = async (o = {}) => {
    NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
    const r = await src.getIndexReason(o.name || '코스피', o.pct ?? -2.52, o.prev || prev, o.now ?? NOW, o.open ?? true, { items: o.items || pool, peer: o.peer || null });
    return { r, n: NET.calls.filter((u) => isGemini(u)).length, news: NET.calls.filter((u) => /news\.google/.test(u)).length };
  };
  let x = await go();
  assert.deepEqual([x.n, x.news, x.r.aiAt], [1, 0, NOW], '90분 안이어도 다시 · 미리 받은 기사로(검색 안 함)');
  assert.ok(body().includes('2번 기사는 앞선 판단(12:20) 뒤에 새로 나온, 원인을 담은 기사다 — 오늘 이 움직임과 이어지면 핵심 이유에 넣어라.'), body().slice(0, 900));
  assert.equal((await go({ prev: x.r, now: at('13:15') })).n, 0, '다시 판단한 뒤엔 그 기사로 또 부르지 않음');
  assert.equal((await go({ now: at('12:30') })).n, 0, '판단 15분 안은 그대로');
  assert.equal((await go({ open: false })).n, 0, '장 밖은 그대로');
  assert.equal((await go({ items: [SIDECAR, US_AI] })).n, 0, '원인 말 없는 새 기사(사이드카 속보)는 그대로');
  assert.equal((await go({ prev: { ...prev, ai: { ...AI1220, summary: '오픈AI 매출 부진 우려에 코스피 급락' } } })).n, 0, '판단에 이미 있는 원인은 그대로');
  assert.equal((await go({ pct: -0.8, prev: { ...prev, dir: 'flat', query: '코스피 장중', aiQuery: '코스피 장중', aiPct: -0.7 } })).n, 0, '보합(±1% 안쪽)은 그대로');
  // 다른 지수 기사 — 코스닥 검색은 어제·아침 기사뿐, 코스피 기사(오픈AI)와 함께
  const kqPrev = { dir: 'down', query: '코스닥 급락 이유', ai: { summary: '외국인과 기관의 동반 매도세가 거세지며 코스닥 지수가 1% 넘게 급락하고 있습니다.', items: [{ title: KQ[0].title, why: 'w' }], model: 'm' }, aiAt: at('12:20'), aiSig: `-4|${KQ[0].title}`, aiQuery: '코스닥 급락 이유', aiPct: -3.52 };
  x = await go({ name: '코스닥', pct: -3.97, prev: kqPrev, items: KQ, peer: [OPEN_AI, US_AI, KOSPI_OLD] });
  assert.equal(x.n, 1, '코스닥도 다시');
  assert.ok(body().includes(`1. [12/4] ${OPEN_AI.title}`) && body().includes('1번 기사는 앞선 판단(12:20) 뒤에') && !body().includes(KOSPI_OLD.title), body().slice(0, 900));
  assert.deepEqual(x.r.headlines.map((y) => y.title), [OPEN_AI.title, US_AI.title, KQ[0].title, KQ[1].title], '화면 기사 목록도 함께');
  // 한도 — 시간 배분 몫이 없어도 원인 다시 판단은 2번까지 앞당김 · 보통 다시 판단(90분 지남)은 기다림
  const models = src.aiModels(), b0 = bud.startBudget(null, NOW), cap = Math.floor(bud.capacity(b0, models) * b0.fraction);
  src.setAiBudget({ ...b0, used: { [models[0]]: cap }, out: {} });
  assert.equal((await go()).n, 1, '몫이 없어도 원인 다시 판단은 부름');
  src.setAiBudget({ ...b0, used: { [models[0]]: cap + 2 }, out: {} });
  assert.equal((await go()).n, 0, '앞당김 2번을 다 쓰면 기다림');
  src.setAiBudget({ ...b0, used: { [models[0]]: cap }, out: {} });
  assert.equal((await go({ items: [SIDECAR, US_AI], prev: { ...prev, aiAt: at('10:50'), aiSig: '-2|x' } })).n, 0, '보통 다시 판단은 몫이 없으면 기다림');
  src.setAiBudget(null);
  // ⑤ 봇 — 두 지수 기사를 먼저 받아 같은 방향이면 함께(둘 다 -2.5%) · 방향이 다르면(코스닥 +0.3% 보합) 따로
  const feed = (list) => `<?xml version="1.0"?><rss><channel>${list.map((y, i) => `<item><title>${y.title} - 테스트일보</title><link>https://news.example.com/f${i}</link><pubDate>${new Date(y.pubMs).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item>`).join('')}</channel></rss>`;
  // 가짜 지수 값은 2,600 — 제목 속 지수 수준도 그 근처로(162차부터 지금·전날 종가 ±5% 밖 수준을 적은 지수 기사는 뺌)
  const OPEN_AI_B = { ...OPEN_AI, title: "코스피 장중 2600 반납…'오픈AI 매출부진'에 하락 전환" };
  const byQ = (m, u) => { const q = new URL(u).searchParams.get('q'); return text(feed(/^코스피 급락 이유/.test(q) ? [OPEN_AI_B, US_AI] : /^코스닥 (?:급락 이유|장중)/.test(q) ? KQ : [])); };
  const realNow = Date.now;
  try {
    Date.now = () => NOW; // 구글 뉴스 '최근 2일' 거름도 그 시각으로
    const runAt = async (kqPct) => {
      const root = workspace();
      NET.routes = [...(kqPct == null ? [] : [{ re: /domestic\/index\/KOSDAQ/, fn: () => json(naverIndex(kqPct)) }]), ...routes({ idxPct: -2.5, krAt: NOW, news: byQ })];
      NET.calls = []; NET.bodies = []; NET.blocked = [];
      await quiet(() => run({ root, now: NOW, refreshAll: true, calendar: false, themes: false, extWhy: false }));
      const bs = read(root, 'market.json').briefs;
      const prompt = (nm) => { const b = NET.bodies.find((y, i) => isGemini(NET.calls[i]) && y.includes(`${nm}이(가)`)); return b ? JSON.parse(b).contents[0].parts[0].text : ''; };
      return { kospi: bs.find((y) => y.key === 'KOSPI'), kosdaq: bs.find((y) => y.key === 'KOSDAQ'), prompt };
    };
    let p = await runAt(null);
    assert.equal(p.kosdaq.reason.headlines[0].title, OPEN_AI_B.title, '코스닥 목록에 코스피 기사(오픈AI)');
    assert.ok(p.prompt('코스닥').includes(OPEN_AI_B.title), '코스닥 AI 입력에도');
    assert.ok(p.kospi.reason.headlines.some((y) => y.title === KQ[0].title), '코스피에도 코스닥 오늘 기사');
    assert.ok(!p.kospi.reason.headlines.some((y) => y.title === KQ[1].title), '다른 지수의 지난 날 기사는 아님');
    p = await runAt(0.3);
    assert.deepEqual(p.kosdaq.reason.headlines.map((y) => y.title), [KQ[0].title, KQ[1].title], '방향이 다르면 코스닥은 제 기사만');
    assert.deepEqual(p.kospi.reason.headlines.map((y) => y.title), [OPEN_AI_B.title, US_AI.title], '코스피도 제 기사만');
  } finally { Date.now = realNow; }
  // ⑥ 화면 — 분석 뒤 새 기사(오늘·근거 뉴스와 다른 것·지금 방향과 반대 말만 있는 제목은 뺌) 최신 2건
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const dirSrc = appJs.slice(appJs.indexOf('const UP_RE = '), appJs.indexOf('\n', appJs.indexOf('const titleDir = ')));
  const f = vm.runInNewContext(dirSrc + '\n' + appJs.slice(appJs.indexOf('// 151차 — 그 안의 순서'), appJs.indexOf('function renderBriefs(')) + '; ({ newerHeads })', {});
  const UP = h('코스피, 7거래일째 상승 출발', '12:40');
  const reason = { ai: AI1220, aiAt: at('12:20'), headlines: [OPEN_AI, SIDECAR, US_AI, UP] };
  const nt = (r, pct, now = NOW) => Array.from(f.newerHeads(r, pct, now), (y) => y.title); // vm 안에서 만든 빈 배열은 엄격 비교에서 다른 배열로 보여 이쪽 배열로 옮김
  assert.deepEqual(nt(reason, -2.52), [OPEN_AI.title, SIDECAR.title], '분석 뒤 오늘 기사 2건(반대 방향·근거 뉴스 뺌 · 151차부터 원인을 담은 제목 먼저)');
  assert.deepEqual(nt({ ...reason, aiAt: at('12:55') }, -2.52), [], '분석 뒤 기사가 없으면 없음');
  assert.deepEqual(nt({ ...reason, ai: null }, -2.52), [], 'AI 핵심이 없으면 없음(그땐 기사 목록이 그대로 보임)');
  assert.deepEqual(nt(reason, -2.52, at('09:05', '2026-12-07')), [], '지난 날 기사는 아님');
  assert.deepEqual(nt({ ...reason, headlines: [UP] }, 0), [UP.title], '등락 0이면 방향으로 빼지 않음');
  assert.deepEqual(nt({ ...reason, headlines: [h('미 연준 의장 발언 대기', '12:45')] }, 0), ['미 연준 의장 발언 대기'], '등락 0이면 방향 말 없는 제목도 그대로');
  assert.deepEqual(nt({ ...reason, headlines: [OPEN_AI, { ...UP, pubMs: at('12:53') }] }, -2.52), [OPEN_AI.title], '더 새것이어도 지금 방향과 반대 말만 있는 제목은 뺌');
  assert.deepEqual(nt({ ...reason, headlines: [{ ...US_AI, pubMs: at('12:30') }] }, -2.52), [], '근거 뉴스와 같은 기사는 아님');
  // 배너에 그림(분석 뒤 새 기사 · 시각 · 출처)
  const rb = appJs.slice(appJs.indexOf('function coreMag('), appJs.indexOf('const isNarrow = '));
  const pe = appJs.slice(appJs.indexOf('function plainEnd('), appJs.indexOf('\n}', appJs.indexOf('function plainEnd(')) + 2);
  const el = { innerHTML: '', querySelectorAll: () => [] };
  const ctx = { $: () => el, state: { market: { indices: [] }, briefOpen: new Map() }, briefLook: () => ({ est: false, dirCls: 'down', tagCls: 'down', cardCls: 'brief-down', arrow: '▼', label: '급락 핵심 이유' }),
    fmtAiTime: () => '12:20', extLink: (l, t) => `<a>${t}</a>`, isNarrow: () => false, flowWhen: () => '', fmtFlow: String, dirClass: () => 'down', fmtPct: String, esc: (y) => String(y), EST_TIP: '',
    newsTime: () => '12:50', srcName: (s) => `[${s}]` };
  const g = vm.runInNewContext(dirSrc + '\n' + pe + '\n' + rb + '; ({ renderBriefs })', ctx);
  const nowMs = T('2026-12-04T13:20:00+09:00'); // 151차 — 화면이 주말·휴장일엔 안 그려 평일 시각으로
  g.renderBriefs([{ key: 'KOSPI', name: '코스피', changePct: -2.52, reason: { ai: AI1220, aiAt: nowMs - 30 * MIN, headlines: [{ ...OPEN_AI, pubMs: nowMs }] } }], nowMs);
  assert.ok(el.innerHTML.includes(`<div class="brief-new"><span class="bn-lab">분석 뒤 새 기사</span><div class="bn-it"><span class="bn-t">12:50</span><a>${OPEN_AI.title}</a><span class="brief-src">[테스트일보]</span></div></div>`), el.innerHTML);
  g.renderBriefs([{ key: 'KOSPI', name: '코스피', changePct: -2.52, reason: { ai: AI1220, aiAt: nowMs - 30 * MIN, headlines: [{ ...OPEN_AI, pubMs: nowMs - 40 * MIN }] } }], nowMs);
  assert.ok(!el.innerHTML.includes('분석 뒤 새 기사'), '분석 전 기사뿐이면 줄 없음');
  ctx.state.data = { closed: { KR: '2026-12-04' } };
  g.renderBriefs([{ key: 'KOSPI', name: '코스피', changePct: -2.52, reason: { ai: AI1220, aiAt: nowMs - 30 * MIN, headlines: [{ ...OPEN_AI, pubMs: nowMs }] } }], nowMs);
  assert.ok(!el.innerHTML.includes('분석 뒤 새 기사'), '봇이 확인한 국내 휴장일엔 줄 없음(151차)');
});

await test('분석 뒤 새 기사 순서(151차): 지금 방향으로 움직였다며 원인을 담은 제목 먼저 · 물음·전망 제목은 맨 뒤(지수 기사의 \'N거래일 연속\'·\'···\'는 그대로) · 같은 등급은 새것부터', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const code = appJs.slice(appJs.indexOf('const UP_RE = '), appJs.indexOf('\n', appJs.indexOf('const titleDir = '))) + '\n'
    + appJs.slice(appJs.indexOf('const CAUSE_HINT_RE = '), appJs.indexOf('function renderBriefs('));
  const f = vm.runInNewContext(code + '; ({ newerHeads, headRank })', {});
  const at = (hm) => T(`2026-12-04T${hm}:00+09:00`);
  const h = (title, hm) => ({ title, source: '테스트일보', pubMs: at(hm), link: 'https://news.example.com/' + hm.replace(':', '') });
  // 원인 꼴(봇 causeWords와 같음 — 흔한 말도 순서엔 그대로) + 지금 방향의 내림 말
  for (const t of ["코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환", '오픈AI 매출 부진 소식에 코스닥 급락…매도 사이드카 발동', '[특징주] 오픈AI 성장 둔화 우려에 삼성전자·SK하이닉스 하락 전환',
    '트럼프 관세 쇼크에 코스피 급락', 'AI 거품 우려 확산에 반도체주 약세', '외국인 매도 우려에 코스피 하락', '美 금리 여파 코스피 하락', '중국發 악재에 코스닥 급락'])
    assert.equal(f.headRank(t, -2.5), 0, '원인: ' + t);
  assert.equal(f.headRank('트럼프 관세 쇼크에 코스피 급락', 2.5), 1, '지금 방향(오름)과 다른 내림 말이면 앞세우지 않음');
  assert.equal(f.headRank('트럼프 관세 쇼크에 코스피 급락', 0), 1, '보합이면 앞세우지 않음');
  assert.equal(f.headRank('[비트코인 폭락] AI發 암호 위협에 ‘양자컴·보안株’ 강세', -5.01), 1, '오름·내림 말이 함께면 앞세우지 않음');
  assert.equal(f.headRank('AI發 투심 악화', -2.5), 1, '내림 말이 없으면 앞세우지 않음');
  assert.equal(f.headRank('AI發 투심 악화', 0), 1, '보합이면 방향 말 없는 원인 꼴도 앞세우지 않음');
  assert.equal(f.headRank('공포지수 경계 속 코스피 하락', -2.5), 1, "'공포지수'는 원인 말 아님");
  // 물음·전망 꼴 하나씩(그 꼴만 걸리는 제목)
  for (const t of ['갑작스런 국내증시, 미국증시 급락 : 다시 하락장이 시작되는 걸까? 향후 전망', 'SK하이닉스 주가가 오늘 급락한 이유는?', '코스피 어디까지 빠지나', '[증시 전망] 코스피 5000선 지킬까',
    '코스피 5000선 지킬까', '코스피 5% 급락한 이유는', '코스피 하락…증시 전망 엇갈려', '[주간 전망대] 코스피 5000선 공방', '코스피 5% 급락, 무슨 일', '외국인 매도 종목 봤더니'])
    assert.equal(f.headRank(t, -5.01), 2, '물음·전망: ' + t);
  // 지수 기사의 사실 제목은 그대로('N거래일 연속'·'···'·가운뎃점 — 종목 뉴스의 weakTitle엔 걸린다)
  for (const t of ["'전강후약' 코스피, 5% 급락해 5200선 후퇴⋯외인 1조 '팔자'", '코스피·코스닥 5% 넘게 급락…양 시장서 매도 사이드카도', '뉴욕증시 VIX 공포지수 급등', '3% 상승하다 5% 급락한 롤러코스피…양 시장 매도 사이드카 [코주부]',
    '코스피, 외국인 매수에 5거래일 연속 상승…5300선 마감', '코스피, 美 반도체주 강세에 장 초반 2%대 급등···5400선 돌파', '삼성전자·SK하이닉스·현대차·LG엔솔 동반 하락', '코스피, 외국인 1조 매도에 하락…한때 5200선도 내줘', 'KB증권 "코스피 하단 4800" - 하나', '코스닥 거래대금 늘어나'])
    assert.equal(f.headRank(t, -5.01), 1, '보통: ' + t);
  // 12/4 16:44 화면 — 두 지수 모두 맨 위가 추측 글이었다
  const AI = { summary: '오픈AI의 매출 부진 우려와 투심 악화로 코스피가 매도 사이드카 발동 속 급락세를 보이고 있습니다.', items: [{ title: "코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환", why: 'w' }] };
  const SPEC = h('갑작스런 국내증시, 미국증시 급락 : 다시 하락장이 시작되는 걸까? 향후 전망', '16:17'), JEON = h("'전강후약' 코스피, 5% 급락해 5200선 후퇴⋯외인 1조 '팔자'", '16:10');
  const BOTH = h('코스피·코스닥 5% 넘게 급락…양 시장서 매도 사이드카도', '15:48'), BTC = h('[비트코인 폭락] AI發 암호 위협에 ‘양자컴·보안株’ 강세', '15:49');
  const nt = (heads, pct = -5.01, ai = AI, aiAt = at('15:25'), now = at('16:44')) => Array.from(f.newerHeads({ ai, aiAt, headlines: heads }, pct, now), (y) => y.title);
  assert.deepEqual(nt([SPEC, JEON, BOTH, BTC]), [JEON.title, BTC.title], '추측 글은 사실 기사 뒤로');
  assert.deepEqual(nt([SPEC, BOTH]), [BOTH.title, SPEC.title], '자리가 남으면 추측 글도 보임');
  // 원인을 담은 제목은 더 새 기사보다 먼저 — 12/4 12:55 화면이었다면(12:20 판단 뒤 사이드카 속보가 더 새것)
  const AI12 = { summary: '미국 AI 관련 투자 심리 악화와 단기 급등에 따른 차익 실현 매물이 쏟아지며 코스피가 2% 넘게 급락하고 있습니다.', items: [{ title: 'x', why: 'w' }] };
  const OPEN = h("코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환", '12:50'), SIDE = h('[속보] 코스닥 매도 사이드카…SK하이닉스 -5% 급락', '12:52'), SIDE2 = h('[속보] 코스피도 매도 사이드카 발동', '12:54');
  assert.deepEqual(nt([SIDE2, SIDE, OPEN], -2.52, AI12, at('12:20'), at('12:55')), [OPEN.title, SIDE2.title], '원인 기사 먼저, 다음은 새것부터');
  assert.deepEqual(nt([SIDE2, SIDE, OPEN], 0, AI12, at('12:20'), at('12:55')), [SIDE2.title, SIDE.title], '보합이면 새것부터');
  // 국내 휴장일(주말·봇이 확인한 휴장일)엔 안 보임 — 11/28(토) 금요일 판단 아래 주말 기사가 붙었다
  const MUSK = { title: '일론 머스크, 어린이들에게 스페이스X 주식 선물한다고?', source: '테스트일보', pubMs: T('2026-11-28T13:05:00+09:00'), link: 'https://news.example.com/musk' };
  const FRI = { ai: AI, aiAt: T('2026-11-27T15:07:00+09:00'), headlines: [MUSK] };
  const ttl = (r, pct, now, closed) => Array.from(f.newerHeads(r, pct, now, closed), (y) => y.title);
  assert.deepEqual(ttl(FRI, 4.34, T('2026-11-28T14:01:00+09:00')), [], '토요일엔 없음');
  assert.deepEqual(ttl({ ...FRI, headlines: [{ ...MUSK, pubMs: T('2026-11-28T07:00:00+09:00') }] }, 4.34, T('2026-11-28T08:00:00+09:00')), [], '토요일 아침(한국 시각)도 없음');
  assert.deepEqual(ttl({ ...FRI, headlines: [{ ...MUSK, pubMs: T('2026-11-29T13:05:00+09:00') }] }, 4.34, T('2026-11-29T14:01:00+09:00')), [], '일요일엔 없음');
  assert.deepEqual(ttl({ ...FRI, headlines: [{ ...MUSK, pubMs: T('2026-11-27T16:05:00+09:00') }] }, 4.34, T('2026-11-27T17:01:00+09:00')), [MUSK.title], '평일(금) 장 마감 뒤엔 보임');
  assert.deepEqual(ttl({ ai: AI, aiAt: at('15:25'), headlines: [JEON] }, -5.01, at('16:44'), '2026-12-04'), [], '봇이 확인한 국내 휴장일엔 없음');
  assert.deepEqual(ttl({ ai: AI, aiAt: at('15:25'), headlines: [JEON] }, -5.01, at('16:44'), '2026-12-03'), [JEON.title], '다른 날 휴장은 상관없음');
});

await test('원인 꼴 더함(152차): 봇 원인 말에 \'…발 악재\'·\'… 기대(감)에\'·\'… 악재·호재·훈풍·리스크에\'(\'…에도\'는 거꾸로 말이라 아님) · 흔한 말에 \'사자·팔자\'·\'폭풍\'·\'전강후약\'·꼴 말(외인 \'사자\'에로 다시 판단하지 않음) · 말 끊김 물음표·낱말 끝 \'발\' · 화면 순서도 같은 꼴, 물음·전망에 따옴표 속 \'…이유"\'·\'대응 전략·기준\'', async () => {
  src.resetState(); src.setAiBudget(null);
  // ① 봇 원인 말 — 11/27~12/4 지수 기사(앞 6건은 151차까지 원인 말 없음이던 실제 제목)
  for (const [t, w] of [
    ['이제 제대로 반등하나 했더니...오픈AI발 악재에 코스피 5% 급락하며 휘청', ['오픈AI']],
    ['증안펀드 기대에 코스닥 5%대 급등…코스피 4800선 회복', ['증안펀드']],
    ["코스피, 장 초반 2%대 상승…증안펀드 기대감에 '5천피' 탈환", ['증안펀드']],
    ["전선·전기 '스위치 온'…美 인프라 투자 기대감에 전력株 급등", ['인프라']],
    ['코스피, 美 반도체 훈풍에 장중 5600선 회복…코스닥은 하락', ['반도체']],
    ['코스피, 외인 2.8조 ‘순매수’·‘증안펀드’ 호재에 6.21% 급등…5220선 탈환', ['증안펀드']],
    ['오픈AI발 악재, 코스피 5% 급락', ['오픈AI']],
    ['중동 리스크에 코스피 2% 하락', ['중동']],
    ['관세 악재로 코스닥 급락', ['관세']],
    ['트럼프발 관세 쇼크에 코스피 급락', ['트럼프', '관세']],
    ["코스피, '증안펀드 기대'에 급등", ['증안펀드']],
    ["'금리 인하 기대감'에 코스피 상승", ['금리', '인하']],
    ["'반도체 훈풍'에 코스피 상승", ['반도체']],
    ["코스피, '관세 리스크'에 하락", ['관세']],
    ['코스피 5%대 급락, 하루 만에 5000선 반납한 이유는? 엔비디아發 반도체 충격', ['엔비디아']],
  ]) assert.deepEqual(src.causeWords(t), w, t);
  for (const t of ["코스피, 외인 '사자'에 7일째 상승…장 초반 5600선 회복[개장시황]", "코스피 5% 급락해 4880선 붕괴…외국인 4300억 '팔자'에 반도체주 직격탄",
    '외국인 2.9조 ‘폭풍 매수’에 코스피 6% 급등…SK하이닉스 11%↑ [투자360]', "[1126마감체크] 코스피, '전강후약'에 강보합 마감... 4700선 회복", "코스피, '전약후강'에 상승 마감",
    '금리 인하 기대에도 코스피 하락', '관세 호재에도 코스닥 하락', '코스피 하락 출발…반발 매수 유입', '[속보] 급락 전환에 코스닥·코스피 잇단 매도 사이드카 발동'])
    assert.deepEqual(src.causeWords(t), [], '원인 말 아님: ' + t);
  // ② 다시 판단 계기(freshCause) — 11/19~12/4 되짚기: 옛 9번 중 '사자·팔자' 4번 빠지고 '증안펀드 기대감에'·'美 인프라 투자 기대감에' 2번 더함
  const at = (hm) => T(`2026-12-04T${hm}:00+09:00`);
  const h = (title, hm) => ({ title, source: '테스트일보', pubMs: at(hm), link: 'https://news.example.com/' + hm.replace(':', '') });
  const BAL = h('이제 제대로 반등하나 했더니...오픈AI발 악재에 코스피 5% 급락하며 휘청', '13:10');
  const SAJA = h("코스피, 외인 '사자'에 7일째 상승…장 초반 5600선 회복[개장시황]", '09:18');
  const GIDAE = h("코스피, 장 초반 2%대 상승…증안펀드 기대감에 '5천피' 탈환", '09:16');
  const SELL = { summary: '외국인과 기관의 동반 매도세가 거세지며 코스피가 3% 넘게 급락하고 있습니다.', items: [] };
  const BUY = { summary: '미국 반도체주 강세와 외국인 순매수에 코스피가 2% 넘게 오르고 있습니다.', items: [] };
  assert.equal(src.freshCause([BAL], SELL, at('12:20'), -3.2, at('13:25')), BAL, "판단에 없는 '…발 악재' 원인");
  assert.equal(src.freshCause([BAL], { summary: '오픈AI 성장 둔화 쇼크에 코스피가 5% 급락했습니다.', items: [] }, at('12:20'), -5.01, at('13:25')), null, '이미 판단에 있으면 아님');
  assert.equal(src.freshCause([SAJA], BUY, at('09:15'), 1.5, at('09:46')), null, "외인 '사자'에는 원인 말 아님(12/4 09:46 다시 판단 계기였다)");
  assert.equal(src.freshCause([GIDAE], BUY, at('09:14'), 2.1, at('09:31')), GIDAE, "판단에 없는 '…기대감에' 원인(11/30 09:31)");
  // 지수와 거꾸로 간 종목 글은 지수 원인 아님 — 11/23 되짚기: 금요일 판단 아래 월요일 09:00 코스닥 급락의 새 원인으로 'CES'가 잡혔다
  const CES = h('[CES] 코스닥 7.7% 급락에도 레인보우로보틱스 12%↑…CES 기대에 로봇株 선방', '08:40');
  assert.deepEqual(src.causeWords(CES.title), ['CES'], '원인 말은 있음');
  assert.equal(src.freshCause([CES], SELL, at('08:00'), -3.2, at('09:00')), null, "'…급락에도' 글은 지수 원인 아님");
  assert.equal(src.freshCause([h('코스피 급락 속에도 2차전지 호재에 에코프로 선방', '09:10')], SELL, at('08:00'), -3.2, at('09:20')), null, "'…급락 속에도' 글도 아님(끝이 '급등'이면 반대 방향으로도 빠져 따로 못 봄)");
  assert.equal(src.freshCause([h('코스닥, 바이오 호재에 2% 상승', '09:10')], BUY, at('08:00'), 2.1, at('09:20'))?.title, '코스닥, 바이오 호재에 2% 상승', '엇갈림 말이 없으면 원인');
  assert.equal(src.freshCause([h('美 기술주 약세에도 증안펀드 기대에 코스피 상승', '09:10')], BUY, at('08:00'), 2.1, at('09:20'))?.title, '美 기술주 약세에도 증안펀드 기대에 코스피 상승', '다른 시장이 거꾸로 간 얘기는 지수 원인 그대로');
  // ③ 화면 순서(app.js headRank) — 같은 꼴 · 화면은 흔한 말도 그대로
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const code = appJs.slice(appJs.indexOf('const UP_RE = '), appJs.indexOf('\n', appJs.indexOf('const titleDir = '))) + '\n'
    + appJs.slice(appJs.indexOf('const CAUSE_HINT_RE = '), appJs.indexOf('function renderBriefs('));
  const f = vm.runInNewContext(code + '; ({ newerHeads, headRank })', {});
  for (const [t, p] of [['이제 제대로 반등하나 했더니...오픈AI발 악재에 코스피 5% 급락하며 휘청', -5.01], ['오픈AI발 악재, 코스피 5% 급락', -5.01], ['미국 AI發 투심 악화에 코스피 급락', -2.5],
    ['증안펀드 기대에 코스닥 5%대 급등…코스피 4800선 회복', 5.2], ["코스피, 장 초반 2%대 상승…증안펀드 기대감에 '5천피' 탈환", 2.1], ['코스피, 美 반도체 훈풍에 2%대 상승', 2.1],
    ['코스피, 외인 2.8조 ‘순매수’·‘증안펀드’ 호재에 6.21% 급등…5220선 탈환', 6.21], ['중동 리스크에 코스피 2% 하락', -2], ['관세 악재로 코스닥 급락', -2]])
    assert.equal(f.headRank(t, p), 0, '원인: ' + t);
  assert.equal(f.headRank('금리 인하 기대에도 코스피 하락', -1.5), 1, "'…기대에도'는 원인 꼴 아님");
  assert.equal(f.headRank('관세 악재에도 코스피 상승', 1.5), 1, "'…악재에도'는 원인 꼴 아님");
  assert.equal(f.headRank('코스피 하락 출발…반발 매수 유입', -1.2), 1, "'출발·반발'은 원인 꼴 아님");
  for (const t of ['"코스피 급락한 날 또 폭등한 양자·보안주, 지금 올라타면 위험한 이유" 차트에 나타난 과열 신호와 대응 기준', '"지금 올라타면 위험한 이유" 차트에 나타난 과열 신호',
    '코스피 급락 대응 전략', '코스피 급락장 대응 기준은'])
    assert.equal(f.headRank(t, -5.01), 2, '투자 해설: ' + t);
  // 12/4 17:20 실사이트 코스피 '분석 뒤 새 기사' — [프리미엄 의견 글, '…오픈AI발 악재에…'] → ['…오픈AI발 악재에…', 마감 기사]
  const PREM = h('"코스피 급락한 날 또 폭등한 양자·보안주, 지금 올라타면 위험한 이유" 차트에 나타난 과열 신호와 대응 기준', '17:09');
  const BAL2 = h('이제 제대로 반등하나 했더니...오픈AI발 악재에 코스피 5% 급락하며 휘청', '16:59');
  const CLOSE = h('코스피, 7거래일만에 상승세 꺾여...5% 급락 마감', '16:17');
  const r = { ai: { summary: '오픈AI 성장 둔화 쇼크에 코스피가 5% 급락했습니다.', items: [] }, aiAt: at('15:25'), headlines: [PREM, BAL2, CLOSE] };
  assert.deepEqual(Array.from(f.newerHeads(r, -5.01, at('17:20'), ''), (y) => y.title), [BAL2.title, CLOSE.title], '원인 기사 먼저 · 투자 해설은 맨 뒤');
});

await test('지수 급변 알림(153차, 12/4 사용자 요청 — 텔레그램): 장중 코스피·코스닥 등락이 30분 새 1.5%p 넘게 바뀌면(30분 전 값은 30분 안 가장 이른 것) · 같은 지수·같은 방향은 60분에 한 번 · 기사는 원인 말 든 것 먼저(반대 방향 빼고 · 언제든)·2시간 안 같은 방향 지수 기사(이름 뒤 방향 · 물음·전망 뺌) · 급변 사이 AI 핵심(거꾸로 말하면 뺌) · 2시간 안에 AI가 새로 판단하면 한 번 더(같은 요약·거꾸로 말하면 기다림) · 기록 40분 · 실패면 알림 기록 안 함 · 기준 config idx · 지수 AI도 1.5%p 더 움직이면 다시', async () => {
  const al = await import(new URL('./alerts.mjs', import.meta.url));
  const at = (hm, d = '2026-12-04') => T(`${d}T${hm}:00+09:00`);
  // ① 지금 값 — 장중(OPEN)만
  const mk = (kp, kq, st = 'OPEN') => ({ indices: [{ name: '코스피', changePct: kp, marketStatus: st }, { name: '코스닥', changePct: kq, marketStatus: st }, { name: 'S&P 500', changePct: 1, marketStatus: 'OPEN' }] });
  assert.deepEqual(al.idxNow(mk(-2.41, -1.52)), { KOSPI: -2.41, KOSDAQ: -1.52 });
  assert.deepEqual(al.idxNow(mk(2.29, 0.73, 'PREOPEN')), {}, '개장 전(예상 지수)은 아님');
  assert.deepEqual(al.idxNow(mk(-4.75, -5.81, 'CLOSE'), false), { KOSPI: -4.75, KOSDAQ: -5.81 }, '원인 알림의 지금 값은 마감 뒤에도');
  // ② 급변 찾기 — 12/4 11:31 실제 값(코스피 +2.69%→+0.85%, 코스닥 +0.13%→-1.52%)
  const N = at('11:31');
  const pts = [{ t: at('10:56'), KOSPI: 1, KOSDAQ: 2 }, { t: at('11:01'), KOSPI: 2.69, KOSDAQ: 0.13 }, { t: at('11:06'), KOSPI: 2.6, KOSDAQ: 0 }, { t: at('11:26'), KOSPI: 1.2, KOSDAQ: -1 }, { t: N, KOSPI: 0.85, KOSDAQ: -1.52 }];
  assert.deepEqual(al.findJumps(pts, {}, N, 1.5).map((j) => [j.key, j.d, j.pct, j.baseAt]), [['KOSPI', -1.84, 0.85, at('11:01')], ['KOSDAQ', -1.65, -1.52, at('11:01')]], '30분 안 가장 이른 것(11:01)과 견줌');
  assert.equal(al.findJumps(pts, {}, N, 2).length, 0, '기준 2%p면 없음');
  assert.deepEqual(al.findJumps(pts, { 'KOSPI|-1': at('10:32') }, N, 1.5).map((j) => j.key), ['KOSDAQ'], '같은 지수·같은 방향은 60분 안 다시 안 보냄(59분 전)');
  assert.deepEqual(al.findJumps(pts, { 'KOSPI|-1': at('10:31') }, N, 1.5).map((j) => j.key), ['KOSPI', 'KOSDAQ'], '60분 지나면 다시');
  assert.deepEqual(al.findJumps(pts, { 'KOSPI|1': at('11:00') }, N, 1.5).map((j) => j.key), ['KOSPI', 'KOSDAQ'], '반대 방향은 막지 않음');
  assert.deepEqual(al.findJumps([{ t: at('11:11'), KOSPI: -0.8 }, { t: at('11:20'), KOSPI: -1.2 }, { t: N, KOSPI: -2.3 }], {}, N, 1.5).map((j) => [j.key, j.d, j.baseAt]), [['KOSPI', -1.5, at('11:11')]],
    '30분 전 값이 빠졌으면 30분 안 가장 이른 것 · 딱 1.5%p도(소수 오차 없이)');
  assert.equal(al.findJumps(pts.slice(0, -1), {}, N, 1).length, 0, '지금 값이 없으면(장 밖) 안 봄 — 11:26 값(-1.49·-1.13%p)으로 알리지 않음');
  // ③ 붙일 기사 — 12/4 실제 제목
  const hd = (title, hm, d) => ({ title, source: '테스트일보', pubMs: at(hm, d), link: 'https://news.example.com/' + hm.replace(':', '') });
  const R1 = { headlines: [hd('코스피 반도체주 강세에 장중 5650선 상승, 코스닥은 소폭 내려', '10:38'), hd('코스피, 7거래일째 오르며 장중 5,600선 탈환', '11:09'),
    hd('[서울데이터랩] 코스닥, 상승 출발 뒤 하락 전환…외국인·기관 매도에 751.13 마감', '09:25'), hd('‘20만 전자’ 고지 일단 탈환…코스피, 3%대 급등해 5500선 회복', '16:29', '2026-12-03')] };
  assert.deepEqual(al.jumpHeads(R1, { key: 'KOSPI', name: '코스피', d: -1.84 }, N), [], '코스피 급락엔 — 이름 뒤가 오름·방향 없음·2시간 넘음·어제 기사는 아님');
  assert.deepEqual(al.jumpHeads(R1, { key: 'KOSDAQ', name: '코스닥', d: -1.65 }, N).map((x) => x.title), ['코스피 반도체주 강세에 장중 5650선 상승, 코스닥은 소폭 내려'], '코스닥엔 이름 뒤 내림(2시간 안)');
  const N2 = at('14:35');
  const R2 = { headlines: [hd('SK텔레콤: 급락에도 버티는 비결은 본업 밖에 있다', '14:12'), hd('[경제읽기] 코스피 장중 하락 전환…2년 만에 최저 비트코인', '13:10'),
    hd("코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환", '12:20'), hd('美 반도체 훈풍에 코스피 2% 상승', '10:20')] };
  const KP = { key: 'KOSPI', name: '코스피', d: -1.62, pct: -4.81, baseAt: at('14:05') }, KQ = { key: 'KOSDAQ', name: '코스닥', d: -1.55, pct: -5.2, baseAt: at('14:05') };
  assert.deepEqual(al.jumpHeads(R2, KP, N2).map((x) => x.title), ["코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환", '[경제읽기] 코스피 장중 하락 전환…2년 만에 최저 비트코인'],
    '원인 말 든 것 먼저(2시간 넘어도) · 지수 얘기 아닌 것·반대 방향 원인 기사는 아님');
  assert.deepEqual(al.jumpHeads({ headlines: [hd('[굿모닝 증시]단기 급등 피로감에…코스피 숨고르기 장세 전망', '08:09'), hd("코스피, 외인 '사자'에 7일째 상승…장 초반 5600선 회복[개장시황]", '09:18')] },
    { key: 'KOSPI', name: '코스피', d: 1.51 }, at('09:50')).map((x) => x.title), ["코스피, 외인 '사자'에 7일째 상승…장 초반 5600선 회복[개장시황]"], '전망 글은 아님');
  const one = (title, hm, d) => al.jumpHeads({ headlines: [hd(title, hm, d)] }, KP, N2).length;
  assert.deepEqual([one('코스피 장중 하락 전환', '12:10'), one('코스피 2% 급락, 바닥은 어디?', '14:20'), one('코스피 급락…바닥은 언제쯤일까', '14:25'), one("'오픈AI 매출부진'에 코스피 하락", '15:00', '2026-12-03'),
    one('코스피 장중 하락 전환', '14:50'), one('오후 증시 하락 전환', '14:30')], [0, 0, 0, 0, 0, 1], '방향만 맞는 기사는 2시간 안·물음 아닌 것만 · 어제·10분 넘게 뒤 기사는 아님 · 지수 이름 대신 증시도');
  assert.deepEqual(al.jumpHeads({ headlines: [hd('[오후시황] 코스피 하락폭 키워', '14:10'), hd('오후 증시 하락 전환', '14:30'), hd('코스피 장중 하락 전환', '14:20')] }, KP, N2).map((x) => x.title),
    ['오후 증시 하락 전환', '코스피 장중 하락 전환'], '2건까지 · 새것부터');
  assert.equal(al.jumpText([{ key: 'KOSPI', name: '코스피', d: 1.51, pct: 2.29, baseAt: at('09:20') }], new Map([['KOSPI', { reason: { headlines: [{ title: '코스피 상승 출발…외국인 매수에 2% 강세', source: 'https://www.yna.co.kr/', pubMs: at('09:40') }] } }]]), at('09:50')).split('\n').slice(0, 3).join('\n'),
    '[지수 급변 09:50]\n코스피 30분 새 +1.51%p (지금 +2.29%)\n· 코스피 상승 출발…외국인 매수에 2% 강세 — yna.co.kr 09:40', '오름은 + · 출처 주소는 이름처럼');
  // ④ 메시지 — 급변 사이 AI 핵심(같은 방향)만 · 거꾸로 말하면 뺌
  const reason = (headlines, summary, hm, items = []) => ({ headlines, ai: summary ? { summary, items, model: 'm' } : null, aiAt: hm ? at(hm) : null });
  const OPENAI_SUM = '오픈AI 매출 부진 우려에 코스피가 급락세를 보이고 있습니다.';
  const briefs = new Map([['KOSPI', { key: 'KOSPI', reason: reason(R2.headlines, OPENAI_SUM, '14:35') }], ['KOSDAQ', { key: 'KOSDAQ', reason: reason([], '외국인과 기관의 매도세가 집중되면서 코스닥 지수가 4%대 급락세', '13:05') }]]);
  const JUMP_TEXT = ['[지수 급변 14:35]', '코스피 30분 새 -1.62%p (지금 -4.81%)', "· 코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환 — 테스트일보 12:20", '· [경제읽기] 코스피 장중 하락 전환…2년 만에 최저 비트코인 — 테스트일보 13:10',
    'AI 핵심(14:35 분석): 오픈AI 매출 부진 우려에 코스피가 급락세', '코스닥 30분 새 -1.55%p (지금 -5.20%)', '· 아직 이 움직임을 다룬 기사 없음', 'AI 원인 분석이 새로 나오면 한 번 더 알려 드려요', 'https://rok-ljm.github.io/RealTime_StockNews/'].join('\n');
  assert.equal(al.jumpText([KP, KQ], briefs, N2), JUMP_TEXT);
  assert.equal(al.aiSince(reason([], '외국인 매수와 미국 반도체 훈풍에 코스피 상승', '11:30'), at('11:01'), -1), '', '오른 날의 급락에 \'…코스피 상승\'은 붙이지 않음');
  assert.equal(al.aiSince(reason([], '외국인 매수세 약화 및 반도체 업종 차익실현 매물 출회', '11:30'), at('11:01'), -1), '외국인 매수세 약화 및 반도체 업종 차익실현 매물 출회', '방향 말 없으면 붙임');
  assert.equal(al.aiSince(reason([], OPENAI_SUM, '14:00'), at('14:05'), -1), '', '30분 전 값 앞에 만든 판단은 아님');
  // ⑤ 실행 — 14:05·14:20·14:35(급변) → 14:40(쉼) → 15:00(코스닥 원인 · 코스피는 같은 요약) → 15:10(코스피 거꾸로) → 15:40 마감 뒤(코스피 원인, 지금 값은 마감 값)
  const root = workspace();
  const tgN = () => NET.calls.filter((u) => u.includes('api.telegram.org')).length;
  const lastText = () => { const i = NET.calls.map((u, k) => (u.includes('api.telegram.org') ? k : -1)).filter((k) => k >= 0).pop(); return i == null ? '' : JSON.parse(NET.bodies[i]).text; };
  const OK_TG = [{ re: /api\.telegram\.org\/bot[^/]+\/sendMessage/, fn: () => json({ ok: true, result: {} }) }];
  NET.calls = []; NET.bodies = []; NET.routes = OK_TG;
  const ENV = { TELEGRAM_BOT_TOKEN: '123:TEST', TELEGRAM_CHAT_ID: '42' };
  const put = (kp, kq, st, kpR, kqR) => writeData(root, 'market.json', { ...mk(kp, kq, st), briefs: [{ key: 'KOSPI', name: '코스피', changePct: kp, reason: kpR }, { key: 'KOSDAQ', name: '코스닥', changePct: kq, reason: kqR }] });
  const stPath = path.join(root, 'state', 'idxjump.json'), st = () => JSON.parse(fs.readFileSync(stPath, 'utf8'));
  const kpOld = reason(R2.headlines, '외국인 매도에 코스피 급락', '13:40'), kqOld = briefs.get('KOSDAQ').reason;
  put(-3.19, -3.65, 'OPEN', kpOld, kqOld);
  assert.equal(await al.runIndexJump({ root, now: at('14:05'), env: {} }), '설정 없음');
  assert.equal(await al.runIndexJump({ root, now: at('14:05'), env: ENV }), '새 알림 없음');
  put(-3.9, -4.3, 'OPEN', kpOld, kqOld);
  assert.equal(await al.runIndexJump({ root, now: at('14:20'), env: ENV }), '새 알림 없음');
  put(-4.81, -5.2, 'OPEN', briefs.get('KOSPI').reason, kqOld);
  assert.equal(await al.runIndexJump({ root, now: N2, env: ENV }), '보냄 급변 2 · 원인 0');
  assert.equal(tgN(), 1, '두 지수를 한 메시지로');
  assert.equal(lastText(), JUMP_TEXT);
  assert.deepEqual(st().last, { 'KOSPI|-1': N2, 'KOSDAQ|-1': N2 });
  assert.deepEqual(st().wait, [{ key: 'KOSPI', s: -1, at: N2, aiAt: at('14:35'), sum: '오픈AI 매출 부진 우려에 코스피가 급락세' }, { key: 'KOSDAQ', s: -1, at: N2, aiAt: at('13:05'), sum: '' }]);
  assert.deepEqual(st().pts.map((p) => p.t), [at('14:05'), at('14:20'), N2]);
  put(-4.9, -5.3, 'OPEN', briefs.get('KOSPI').reason, kqOld);
  assert.equal(await al.runIndexJump({ root, now: at('14:40'), env: ENV }), '새 알림 없음', '60분 쉼 · AI 새 판단 없음');
  const kqNew = reason([], '오픈AI 매출 부진 소식에 코스닥 급락', '14:55', [{ title: '오픈AI 매출 부진 소식에 코스닥 급락…매도 사이드카 발동', source: '연합뉴스' }]);
  put(-4.6, -5.4, 'OPEN', { ...briefs.get('KOSPI').reason, aiAt: at('14:58') }, kqNew);
  assert.equal(await al.runIndexJump({ root, now: at('15:00'), env: ENV }), '보냄 급변 0 · 원인 1', '코스닥만(코스피는 같은 요약 — 기다림)');
  assert.equal(lastText(), ['[지수 급변 원인 15:00]', '코스닥 AI 핵심(14:55 분석, 지금 -5.40%): 오픈AI 매출 부진 소식에 코스닥 급락', '· 오픈AI 매출 부진 소식에 코스닥 급락…매도 사이드카 발동 — 연합뉴스', 'https://rok-ljm.github.io/RealTime_StockNews/'].join('\n'));
  assert.deepEqual(st().wait.map((w) => [w.key, w.aiAt]), [['KOSPI', at('14:58')]]);
  put(-4.2, -5.0, 'OPEN', reason(R2.headlines, '저가 매수세에 코스피 낙폭 줄이며 반등', '15:05'), kqNew);
  assert.equal(await al.runIndexJump({ root, now: at('15:10'), env: ENV }), '새 알림 없음', '급변과 거꾸로 말하는 판단은 건너뜀');
  assert.deepEqual(st().wait.map((w) => [w.key, w.aiAt]), [['KOSPI', at('15:05')]]);
  put(-4.75, -5.81, 'CLOSE', reason(R2.headlines, '오픈AI의 매출 부진 우려와 투심 악화로 코스피가 매도 사이드카 발동 속 급락세를 보이고 있습니다.', '15:25',
    [{ title: "코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환", source: '머니투데이' }, { title: '[속보] 코스피 매도 사이드카 발동', source: 'https://www.yna.co.kr' }, { title: '코스피 5% 급락…2년 만에 최대 낙폭', source: '한국경제' }]), kqNew);
  assert.equal(await al.runIndexJump({ root, now: at('15:40'), env: ENV }), '보냄 급변 0 · 원인 1');
  assert.equal(lastText(), ['[지수 급변 원인 15:40]', '코스피 AI 핵심(15:25 분석, 지금 -4.75%): 오픈AI의 매출 부진 우려와 투심 악화로 코스피가 매도 사이드카 발동 속 급락세',
    "· 코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환 — 머니투데이", '· [속보] 코스피 매도 사이드카 발동 — yna.co.kr', 'https://rok-ljm.github.io/RealTime_StockNews/'].join('\n'), '마감 뒤면 지금 값은 마감 값 · AI가 고른 기사 2건(출처 주소는 이름처럼)');
  assert.deepEqual(st().wait, [], '원인을 보냈으면 그만 기다림');
  assert.deepEqual(st().last, {}, '60분 지난 쉼 기록은 지움');
  assert.deepEqual(st().pts.map((p) => p.t), [at('15:00'), at('15:10')], '등락 기록은 40분치 · 마감 뒤엔 안 더함');
  assert.equal(await al.runIndexJump({ root, now: at('15:45'), env: ENV }), '장 밖');
  assert.equal(tgN(), 3);
  // 2시간 지나면 그만 기다림
  fs.writeFileSync(stPath, JSON.stringify({ pts: [], last: {}, wait: [{ key: 'KOSPI', s: -1, at: at('13:39'), aiAt: 0, sum: '' }, { key: 'NASDAQ', s: -1, at: at('15:30'), aiAt: 0, sum: '' }] }));
  assert.equal(await al.runIndexJump({ root, now: at('15:40'), env: ENV }), '장 밖', '2시간 지난 것·모르는 지수는 원인이 나와도 안 보냄');
  assert.deepEqual(st().wait, []);
  // 실패 — 알림 기록(쉼·기다림)은 안 쓰고 등락 기록만 · 움직임이 이어지면 다음 회차에 다시 · 기준 파일
  const r2 = workspace(), st2 = () => JSON.parse(fs.readFileSync(path.join(r2, 'state', 'idxjump.json'), 'utf8'));
  const put2 = (kp, kq) => writeData(r2, 'market.json', { ...mk(kp, kq), briefs: [] });
  put2(2.69, 0.13); await al.runIndexJump({ root: r2, now: at('11:01'), env: ENV });
  put2(2.6, 0); await al.runIndexJump({ root: r2, now: at('11:06'), env: ENV });
  put2(0.85, -1.52);
  NET.routes = [{ re: /api\.telegram\.org/, fn: () => json({ ok: false, description: 'Unauthorized' }, 401) }];
  await assert.rejects(al.runIndexJump({ root: r2, now: N, env: ENV }), /텔레그램 보내기 실패\(401\)/);
  assert.deepEqual([st2().pts.map((p) => p.t), st2().last, st2().wait], [[at('11:01'), at('11:06'), N], {}, []], '실패면 알림 기록 없음 — 등락 기록은 남김');
  NET.routes = OK_TG;
  assert.equal(await al.runIndexJump({ root: r2, now: at('11:36'), env: ENV }), '보냄 급변 2 · 원인 0', '다음 회차에 다시(11:06 값과 견줘 -1.75·-1.52%p)');
  put2(2.5, -1.4);
  assert.equal(await al.runIndexJump({ root: r2, now: at('12:06'), env: ENV }), '보냄 급변 1 · 원인 0', '반대 방향은 쉼과 상관없이');
  assert.deepEqual(st2().wait.map((w) => [w.key, w.s, w.at]), [['KOSDAQ', -1, at('11:36')], ['KOSPI', 1, at('12:06')]], '같은 지수의 앞 기다림은 새 급변으로 바꿈');
  const r3 = workspace();
  fs.writeFileSync(path.join(r3, 'config', 'alerts.json'), JSON.stringify({ idx: 2 }));
  writeData(r3, 'market.json', { ...mk(2.69, 0.13), briefs: [] }); await al.runIndexJump({ root: r3, now: at('11:01'), env: ENV });
  writeData(r3, 'market.json', { ...mk(0.85, -1.52), briefs: [] });
  assert.equal(await al.runIndexJump({ root: r3, now: N, env: ENV }), '새 알림 없음', '기준 파일 idx 2%p면 1.84%p는 아님');
  // ⑥ 지수 AI 핵심도 — 장중에 판단 때보다 1.5%p 넘게 더 움직이면 90분 안이어도 다시(같은 방향 구간 안 · 장 밖은 그대로)
  src.resetState(); src.setAiBudget(null);
  const X = hd('[속보] 코스피 매도 사이드카 발동', '14:20');
  const prev = { dir: 'down', query: '코스피 급락 이유', ai: { summary: '외국인 매도에 코스피 급락', items: [{ title: X.title, why: 'w' }], model: 'm' }, aiAt: at('14:00'), aiSig: `-3|${X.title}`, aiQuery: '코스피 급락 이유', aiPct: -2.99 };
  const go = async (pct, open = true) => {
    NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
    const r = await src.getIndexReason('코스피', pct, prev, N2, open, { items: [X] });
    return [NET.calls.filter((u) => isGemini(u)).length, r.aiPct];
  };
  assert.deepEqual(await go(-4.81), [1, -4.81], '판단 때(-2.99%)보다 1.82%p 더 — 90분 안이어도 다시');
  assert.deepEqual(await go(-4.4), [0, -2.99], '1.41%p — 그대로');
  assert.deepEqual(await go(-4.81, false), [0, -2.99], '장 밖은 그대로');
  NET.routes = [];
});
await test('장 마감 뒤 새 소식(153차, 12/4 사용자 요청 — 텔레그램 \'바로 받기\'): 지난 국내 장 마감 뒤 들어온 내 종목 주요 공시(처음 본 시각 · 정정·결과보고서·자회사·처음 본 시각 모르는 것 뺌)·[단독] 기사(원 가격·상한가·사회공헌·시세 안내 뺌 · 같은 제목은 하나로)를 들어오는 대로 · 정규장 시간 소식은 아님(휴장일 낮은 보냄) · 밤 22시~아침 7시 것은 7시에 모아서 · 한 번만 · 8건씩 나눠 · 실패면 기록 안 함 · 사흘 넘은 기록 지움 · 세 갈래는 하나가 실패해도 나머지 돎 · AI에게 넘긴 공시·단독 id(themes.json firsts)', async () => {
  const al = await import(new URL('./alerts.mjs', import.meta.url));
  const at = (hm, d = '2026-12-04') => T(`${d}T${hm}:00+09:00`);
  const n = (title, hm, d) => ({ title, pubMs: at(hm, d), link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  const D = (no, title, seen, key = true) => ({ title, date: '20261204', no, tag: '기타', ...(key ? { key: true } : {}), ...(seen ? { seen } : {}) });
  const quotes = [{ ok: true, code: '009150', name: '삼성전기', market: 'KR' }, { ok: true, code: '009830', name: '한화솔루션', market: 'KR' }, { ok: true, code: '079550', name: 'LIG디앤에이', market: 'KR' }, { ok: true, code: 'AAPL', name: '애플', market: 'US' }];
  const HS = '[단독] 美시마론 팔고 공장도 매물로… 한화솔루션, 수소탱크 사업 손뗀다';
  const disc = {
    '009150': { ok: true, items: [D('20261204000801', '주식소각결정', at('17:31')), D('20261204000802', '[기재정정]주식소각결정', at('17:40')), D('20261204000803', '임원ㆍ주요주주특정증권등소유상황보고서', at('17:45'), false),
      D('20261204000804', '단일판매ㆍ공급계약체결', null), D('20261204000805', '현금ㆍ현물배당결정', at('14:10')), D('20261204000806', '감자결정(종속회사의주요경영사항)', at('18:00'))] },
    '009830': { ok: true, items: [D('20261205000101', '타법인주식및출자증권처분결정', at('23:10'))] },
  };
  const news = {
    '009150': { items: [n(HS, '22:30')] },
    '009830': { items: [n(HS.replace(' 한화솔루션', '  한화솔루션'), '22:30'), n('[단독] 휴림로봇 5720원 상한가 직행 - 로봇 모멘텀과 수급 폭발 집중 분석', '18:00'), n('한화솔루션, 美 태양광 공장 증설', '18:20')] },
    '079550': { items: [n('[단독] LIG디앤에이, 사랑의 김장 나눔 봉사', '19:00'), n('[단독] [밀덕텔링] LIG D&A, AI 기반 드론 방어 기관포 ‘L-CIWS’ 공개', '09:48')] },
  };
  // ① 고르기(봇) — 기간(12/4 15:30) 뒤 · 시각순
  const since = src.themeSince(at('07:00', '2026-12-05'));
  const picks = src.firstNews(quotes, news, disc, since, at('07:00', '2026-12-05'));
  assert.deepEqual(picks.map((x) => [x.id, x.t, x.codes.join(',')]), [['D:20261204000801', '[공시] 삼성전기 주식소각결정', '009150'], [`N:${HS}`, HS, '009150,009830'], ['D:20261205000101', '[공시] 한화솔루션 타법인주식및출자증권처분결정', '009830']],
    '주요 공시(정정·자회사·주요 아님·처음 본 시각 모름·기간 앞 뺌)·단독(가격·사회공헌·장중 앞 기사 뺌 · 같은 제목은 하나로 종목 모음)');
  assert.equal(picks[0].link, 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261204000801');
  assert.equal(src.firstNews(quotes, news, disc, since, at('17:35')).length, 1, '아직 안 들어온 것(지금 뒤에 본 공시·한 시간 넘게 뒤의 기사)은 아님');
  assert.equal(src.firstNews(quotes, { '009830': { items: [n('[단독] 한화솔루션, 美 공장 매각', '18:20')] } }, {}, since, at('17:35')).length, 1, '한 시간 안 뒤 시각의 기사는 받음(시계 차)');
  // ② 정규장 시간 소식은 아님 — 개장 전 소식은 개장 뒤 회차에도 · 휴장일(봇이 확인) 낮은 보냄 · 보낸 것 빼고
  const mon = { '079550': { items: [n('[단독] LIG디앤에이, 사우디 대공 방어 3조 수주 임박', '09:48', '2026-12-07'), n('[단독] LIG디앤에이, 美 방산 업체 인수 추진', '08:30', '2026-12-07')] } };
  const m10 = at('10:00', '2026-12-07');
  assert.deepEqual(al.nightPicks(quotes, mon, {}, m10, '', new Map(), false).map((x) => x.t), ['[단독] LIG디앤에이, 美 방산 업체 인수 추진'], '장중 것을 끄면(183차 live: false) 장중(09:48) 소식은 아님 · 개장 전(08:30)은 개장 뒤에도');
  assert.deepEqual(al.nightPicks(quotes, mon, {}, m10).map((x) => x.t), ['[단독] LIG디앤에이, 美 방산 업체 인수 추진', '[단독] LIG디앤에이, 사우디 대공 방어 3조 수주 임박'], '기본은 장중 소식도(183차)');
  assert.deepEqual(al.nightPicks(quotes, mon, {}, m10, '2026-12-07').map((x) => x.t), ['[단독] LIG디앤에이, 美 방산 업체 인수 추진', '[단독] LIG디앤에이, 사우디 대공 방어 3조 수주 임박'], '휴장일 낮은 정규장 아님');
  assert.equal(al.nightPicks(quotes, mon, {}, at('17:00', '2026-12-07'), '2026-12-07').length, 2, '휴장일 저녁 — 기간은 앞 거래일 마감부터(그날 낮 소식도)');
  assert.deepEqual(al.nightPicks(quotes, mon, {}, m10, '', new Map([['N:[단독] LIG디앤에이, 美 방산 업체 인수 추진', at('08:30', '2026-12-07')]])).map((x) => x.t), ['[단독] LIG디앤에이, 사우디 대공 방어 3조 수주 임박'], '보낸 것은 아님(183차 — 장중 것은 남음)');
  assert.deepEqual(al.nightPicks(quotes, { '079550': { items: [n('[단독] LIG디앤에이, 美 방산 업체 인수 추진', '08:30', '2026-12-04')] } }, {}, m10).length, 0, '기간(지난 마감) 앞 것은 아님');
  assert.deepEqual(['21:59', '22:00', '06:59', '07:00'].map((s) => al.quietHour(at(s))), [false, true, true, false], '밤 22시~아침 7시');
  // ③ 메시지
  assert.equal(al.nightText(picks, at('07:00', '2026-12-05')), ['[장 마감 뒤 새 소식 07:00]', '[공시] 삼성전기 주식소각결정 — DART 12/4 17:31', 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261204000801',
    `${HS} — 테스트일보 12/4 22:30`, 'https://news.example.com/' + encodeURIComponent(HS), '[공시] 한화솔루션 타법인주식및출자증권처분결정 — DART 12/4 23:10', 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261205000101',
    'https://rok-ljm.github.io/RealTime_StockNews/'].join('\n'));
  assert.equal(al.nightText(picks.slice(0, 1), at('17:35')).split('\n')[1], '[공시] 삼성전기 주식소각결정 — DART 17:31', '오늘이면 시각만');
  // ④ 실행 — 17:35 바로 · 22:35·23:15 밤엔 모음 · 07:00에 한 번에 · 다시 안 보냄
  const root = workspace();
  writeData(root, 'quotes.json', { quotes, closed: {} }); writeData(root, 'news.json', news); writeData(root, 'disclosures.json', disc);
  const tgN = () => NET.calls.filter((u) => u.includes('api.telegram.org')).length;
  const OK_TG = [{ re: /api\.telegram\.org\/bot[^/]+\/sendMessage/, fn: () => json({ ok: true, result: {} }) }];
  NET.calls = []; NET.bodies = []; NET.routes = OK_TG;
  const ENV = { TELEGRAM_BOT_TOKEN: '123:TEST', TELEGRAM_CHAT_ID: '42' };
  const stPath = path.join(root, 'state', 'nightnews.json'), st = () => JSON.parse(fs.readFileSync(stPath, 'utf8'));
  assert.equal(await al.runNightNews({ root, now: at('17:35'), env: {} }), '설정 없음');
  assert.equal(await al.runNightNews({ root, now: at('17:35'), env: ENV }), '보냄 1');
  assert.deepEqual(st(), { sent: { 'D:20261204000801': at('17:31') } });
  assert.equal(await al.runNightNews({ root, now: at('22:35'), env: ENV }), '밤 시간 — 7시에 모아서');
  assert.equal(await al.runNightNews({ root, now: at('23:15'), env: ENV }), '밤 시간 — 7시에 모아서');
  assert.equal(tgN(), 1, '밤엔 안 보냄');
  assert.equal(await al.runNightNews({ root, now: at('07:00', '2026-12-05'), env: ENV }), '보냄 2', '7시에 모아서 한 메시지로');
  assert.equal(tgN(), 2);
  assert.equal(JSON.parse(NET.bodies.at(-1)).text.split('\n')[0], '[장 마감 뒤 새 소식 07:00]');
  assert.equal(await al.runNightNews({ root, now: at('07:05', '2026-12-05'), env: ENV }), '새 소식 없음', '한 번만');
  assert.deepEqual(Object.keys(st().sent), ['D:20261204000801', `N:${HS}`, 'D:20261205000101']);
  // 8건씩 나눠 · 실패면 기록 안 함(앞 묶음은 기록) · 사흘 넘은 기록 지움
  const r2 = workspace(), many = { '009150': { ok: true, items: Array.from({ length: 9 }, (_, i) => D(`2026120400090${i}`, `단일판매ㆍ공급계약체결 ${i}`, at('16:00') + i * MIN)) } };
  writeData(r2, 'quotes.json', { quotes, closed: {} }); writeData(r2, 'news.json', {}); writeData(r2, 'disclosures.json', many);
  fs.mkdirSync(path.join(r2, 'state'), { recursive: true });
  fs.writeFileSync(path.join(r2, 'state', 'nightnews.json'), JSON.stringify({ sent: { 'N:오래된 단독': at('09:00', '2026-11-28'), 'N:사흘 안': at('20:00', '2026-12-01') } }));
  let k = 0;
  NET.calls = []; NET.bodies = [];
  NET.routes = [{ re: /api\.telegram\.org/, fn: () => (k++ === 0 ? json({ ok: true, result: {} }) : json({ ok: false }, 500)) }];
  await assert.rejects(al.runNightNews({ root: r2, now: at('17:00'), env: ENV }), /텔레그램 보내기 실패\(500\)/);
  const s2 = JSON.parse(fs.readFileSync(path.join(r2, 'state', 'nightnews.json'), 'utf8')).sent;
  assert.equal(JSON.parse(NET.bodies[0]).text.split('\n').filter((l) => l.startsWith('[공시]')).length, 8, '한 메시지에 8건');
  assert.deepEqual(Object.keys(s2), ['N:사흘 안', ...Array.from({ length: 8 }, (_, i) => `D:2026120400090${i}`)], '보낸 8건만 기록 · 실패한 1건은 다음에 · 기간보다 사흘 넘게 앞선 기록은 지움');
  NET.routes = OK_TG;
  assert.equal(await al.runNightNews({ root: r2, now: at('17:05'), env: ENV }), '보냄 1', '남은 것은 다음 회차에');
  const r4 = workspace();
  writeData(r4, 'quotes.json', { quotes, closed: { KR: '2026-12-07' } }); writeData(r4, 'news.json', mon); writeData(r4, 'disclosures.json', {});
  assert.equal(await al.runNightNews({ root: r4, now: m10, env: ENV }), '보냄 2', '봇이 확인한 휴장일(quotes.json closed.KR) 낮 소식도');
  // ⑤ 세 갈래 — 하나가 실패해도 나머지는 돎
  const r3 = workspace();
  const pm = { tradingSessionType: 'PRE_MARKET', overMarketStatus: 'OPEN', overPrice: '328,500', fluctuationsRatio: '10.05', accumulatedTradingVolumeRaw: '86000', localTradedAt: '2026-12-07T08:31:00+09:00' };
  writeData(r3, 'quotes.json', { quotes: [...quotes, { ok: true, code: '278470', name: '에이피알', market: 'KR', marketStatus: 'PREOPEN', changePct: 0, price: 298500, over: pm }], closed: {} });
  writeData(r3, 'news.json', mon); writeData(r3, 'disclosures.json', {}); writeData(r3, 'market.json', { indices: [{ name: '코스피', changePct: 0.5, marketStatus: 'PREOPEN' }], briefs: [] });
  NET.routes = [{ re: /api\.telegram\.org/, fn: () => json({ ok: false }, 401) }];
  assert.deepEqual(await al.runAll({ root: r3, now: at('08:35', '2026-12-07'), env: ENV }), ['아침 오류 — 텔레그램 보내기 실패(401)', '종목 새 알림 없음', '지수 장 밖', '소식 오류 — 텔레그램 보내기 실패(401)'], '아침이 실패해도 종목·지수·소식은 돎(188차 종목 급변 넷째 갈래)');
  NET.routes = OK_TG;
  assert.deepEqual(await al.runAll({ root: r3, now: at('08:36', '2026-12-07'), env: ENV }), ['아침 보냄 1', '종목 새 알림 없음', '지수 장 밖', '소식 보냄 1']);
  const srcAl = fs.readFileSync(new URL('./alerts.mjs', import.meta.url), 'utf8');
  assert.ok(srcAl.includes("runAll().then((r) => console.log(`[alerts] ${new Date().toISOString()} ${r.join(' · ')}`)"), '직접 실행은 네 갈래(runAll)');
  // ⑥ AI에게 넘긴 공시·단독 id(themes.json firsts — 화면 띠가 거름)
  assert.deepEqual(src.themeFirsts([{ t: '[공시] 삼성전기 주식소각결정', src: 'DART', link: 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261204000801' }, { t: HS, src: '테스트일보', link: 'x' }, { t: '한화솔루션, 美 태양광 공장 증설', src: '테스트일보' }]),
    ['D:20261204000801', `N:${HS}`]);
  assert.ok(fs.readFileSync(new URL('./fetch.mjs', import.meta.url), 'utf8').includes('firsts: themeFirsts(heads)'), '봇이 묶을 때 넘긴 id를 themes.json에');
  NET.routes = [];
});
await test('새 공시·단독 띠(153차, 화면 — 시안 B \'한눈에\' 위 한 줄): 큰 소식과 같은 기간(지난 국내 장 마감 뒤)의 주요 공시·[단독] 중 AI에게 넘기지 않은 것(themes.json firsts · 예전 파일은 묶은 시각 뒤)만 새것부터 · PC 5건·휴대폰 3건(넘으면 외 N건) · 30분 안은 시각 진하게 · 없으면 안 보임 · 고르기는 봇과 같음 · 한눈에 제목 위', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const links = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const block = appJs.slice(appJs.indexOf('const THEME_STALE_MS'), appJs.indexOf('// ---------- 아침 흐름(122차)'));
  const at = (hm, d = '2026-12-04') => T(`${d}T${hm}:00+09:00`);
  const n = (title, hm, d) => ({ title, pubMs: at(hm, d), link: 'https://news.example.com/' + encodeURIComponent(title), source: 'https://www.chosunbiz.com/' });
  const D = (no, title, seen) => ({ title, date: '20261204', no, key: true, seen });
  const quotes = [{ code: '009150', name: '삼성전기' }, { code: '009830', name: '한화솔루션' }, { code: '042660', name: '한화오션' }];
  const HS = '[단독] 美시마론 팔고 공장도 매물로… 한화솔루션, 수소탱크 사업 손뗀다';
  const disc = { '009150': { ok: true, items: [D('20261204000801', '주식소각결정', at('17:31')), D('20261204000799', '현금ㆍ현물배당결정', at('15:10')), D('20261204000802', '[기재정정]주식소각결정', at('18:00'))] },
    '042660': { ok: true, items: [D('20261205000201', '투자판단관련주요경영사항', at('07:48', '2026-12-05')), D('20261205000202', '단일판매ㆍ공급계약체결', at('08:12', '2026-12-05'))] } };
  const news = { '009830': { items: [n(HS, '08:05', '2026-12-05'), n('[단독] 한화솔루션 3만2천원 상한가', '07:30', '2026-12-05'), n('한화솔루션, 美 태양광 공장 증설', '07:40', '2026-12-05')] } };
  const ctx = { state: { data: { quotes, closed: {} }, news, disc, themes: null }, location: { href: 'https://example.com/' }, URL, lastTimeOf: () => '' };
  const g = vm.runInNewContext(`${top}\n${links}\n${a}\n${b}\n${block}; ({ newWireHtml, firstNews })`, ctx);
  // 고르기 — 봇과 같음
  const now = at('08:20', '2026-12-05'), since = src.themeSince(now);
  assert.deepEqual(JSON.parse(JSON.stringify(g.firstNews(quotes, news, disc, since, now))), src.firstNews(quotes, news, disc, since, now), '화면 = 봇');
  assert.deepEqual(src.firstNews(quotes, news, disc, since, now).map((x) => x.id), ['D:20261204000801', 'D:20261205000201', `N:${HS}`, 'D:20261205000202']);
  // 빼는 것도 모두 봇과 같음 — 주요 아닌 공시·처음 본 시각 모름·아직 안 본 공시·정정 · 사회공헌·기간 앞·한 시간 넘게 뒤 기사 · 띄어쓰기만 다른 같은 제목(종목 모음)
  const discX = { ...disc, '009830': { ok: true, items: [{ title: '임원ㆍ주요주주특정증권등소유상황보고서', no: '20261204000901', seen: at('17:45') }, { title: '단일판매ㆍ공급계약체결', no: '20261204000902', key: true },
    D('20261205000903', '타법인주식및출자증권처분결정', at('09:10', '2026-12-05'))] } };
  const newsX = { '009830': { items: [...news['009830'].items, n('[단독] 한화솔루션, 사랑의 김장 나눔 봉사', '19:00'), n('[단독] 한화솔루션 옛 기사', '09:00'), n('[단독] 한화솔루션, 美 공장 매각', '09:10', '2026-12-05'),
    n('[단독] 한화솔루션, 美 공장 매각 추진', '10:00', '2026-12-05')] }, '042660': { items: [n(HS.replace(' 한화솔루션', '  한화솔루션'), '08:05', '2026-12-05')] } };
  for (const t of [now, at('18:30')]) {
    const s = src.themeSince(t), bot = src.firstNews(quotes, newsX, discX, s, t);
    assert.deepEqual(JSON.parse(JSON.stringify(g.firstNews(quotes, newsX, discX, s, t))), bot, '화면 = 봇(빼는 것 모두)');
    if (t === now) assert.deepEqual(bot.map((x) => [x.id, x.codes.join(',')]), [['D:20261204000801', '009150'], ['D:20261205000201', '042660'], [`N:${HS}`, '009830,042660'], ['D:20261205000202', '042660'], ['N:[단독] 한화솔루션, 美 공장 매각', '009830']]);
    else assert.deepEqual(bot.map((x) => x.id), ['D:20261204000801']);
  }
  // 07:00에 묶을 때 삼성전기 공시를 넘김 → 띠엔 그 뒤 것만 새것부터 · 08:12·08:05는 30분 안(진하게) · 07:48은 아님
  ctx.state.themes = { at: at('07:00', '2026-12-05'), firsts: ['D:20261204000801'], items: [] };
  const h = g.newWireHtml(now, false);
  const titles = (s) => [...s.matchAll(/<a href="[^"]*" target="_blank" rel="noopener noreferrer">([^<]*)<\/a>/g)].map((m) => m[1]);
  assert.deepEqual(titles(h), ['[공시] 한화오션 단일판매ㆍ공급계약체결', '[단독] 美시마론 팔고 공장도 매물로… 한화솔루션, 수소탱크 사업 손뗀다', '[공시] 한화오션 투자판단관련주요경영사항'], h);
  assert.ok(h.startsWith('<div class="nw"><span class="lab">새 공시·단독<span class="muted">큰 소식에 묶기 전</span></span><span class="it fresh"><span class="tm">'), h);
  assert.equal((h.match(/class="it fresh"/g) || []).length, 2, '30분 안 2건만 진하게');
  assert.ok(h.includes('href="https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261205000202"') && h.includes('<span class="nsrc">DART</span>') && h.includes('<span class="nsrc">chosunbiz.com</span>'), '공시 원문 링크 · 출처 이름');
  assert.ok(!h.includes('nw-more'), '5건 안이면 외 N건 없음');
  // 묶을 때 넘긴 것은 빠짐(늦게 들어와 넘기지 않은 기사는 발행이 앞서도 남음) · firsts 없는 예전 파일은 묶은 시각 뒤만
  ctx.state.themes = { at: at('08:10', '2026-12-05'), firsts: ['D:20261204000801', 'D:20261205000201'], items: [] };
  assert.deepEqual(titles(g.newWireHtml(now, false)), ['[공시] 한화오션 단일판매ㆍ공급계약체결', HS], '08:10에 넘기지 않은 08:05 단독은 남음');
  ctx.state.themes = { at: at('08:10', '2026-12-05'), items: [] };
  assert.deepEqual(titles(g.newWireHtml(now, false)), ['[공시] 한화오션 단일판매ㆍ공급계약체결'], '예전 파일은 묶은 시각 뒤만');
  ctx.state.themes = { at: at('08:15', '2026-12-05'), firsts: ['D:20261204000801', 'D:20261205000201', `N:${HS}`, 'D:20261205000202'], items: [] };
  assert.equal(g.newWireHtml(now, false), '', '모두 넘겼으면 안 보임');
  // 많을 때 — PC 5건·휴대폰 3건 + 외 N건
  ctx.state.themes = null;
  ctx.state.disc = { '009150': { ok: true, items: Array.from({ length: 7 }, (_, i) => D(`2026120400090${i}`, `단일판매ㆍ공급계약체결 ${i}`, at('16:00') + i * MIN)) } };
  ctx.state.news = {};
  const pc = g.newWireHtml(now, false), ph = g.newWireHtml(now, true);
  assert.deepEqual([titles(pc).length, titles(ph).length], [5, 3]);
  assert.ok(pc.includes('<span class="nw-more muted">외 2건</span>') && ph.includes('<span class="nw-more muted">외 4건</span>'), pc);
  assert.equal(titles(pc)[0], '[공시] 삼성전기 단일판매ㆍ공급계약체결 6', '새것부터');
  assert.ok(appJs.includes('${overnightHtml(state.overnight)}${newWireHtml()}<div class="board-head">'), '간밤 미국 아래 · 한눈에 제목 위');
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8');
  assert.ok(/\.nw \{[^}]*border: 1px solid var\(--line\)[^}]*border-radius: 10px/.test(css) && !/\.nw \{[^}]*(?:gradient|background:)/.test(css), '간밤 미국 칸과 같은 테두리 상자(바탕색·그라데이션 없음)');
});
await test('지난 장 머리(154차, 화면 — 12/7 아침 점검): 장중인데 AI 핵심이 오늘 개장 전 판단이면(12/7 09:01 코스피 +1.91%에 12/4 15:25 \'…급락세\') 꼬리표는 \'지난 장 핵심\'·색 없음 · 등락 숫자·카드 색은 오늘 것 · 개장 뒤 판단·장 밖·AI 없음은 그대로 · 수능일은 10시 개장 기준', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const kday = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
  const f = vm.runInNewContext(block + '; ({ briefLook })', { krHours: (ms) => (kday(ms) === '2026-11-19' ? [600, 990] : [540, 930]) });
  const at = (hm, d = '2026-12-07') => T(`${d}T${hm}:00+09:00`), FRI = at('15:25', '2026-12-04');
  const look = (p, st, aiAt, now = at('09:01')) => JSON.parse(JSON.stringify(f.briefLook(p, { marketStatus: st, changePct: p }, aiAt, now)));
  assert.deepEqual(look(1.91, 'OPEN', FRI), { est: false, dirCls: 'up', tagCls: 'flat', cardCls: 'brief-up', arrow: '▲', label: '지난 장 핵심' }, '12/7 09:01 — 금요일 판단');
  assert.deepEqual(look(-2.3, 'OPEN', FRI), { est: false, dirCls: 'down', tagCls: 'flat', cardCls: 'brief-down', arrow: '▼', label: '지난 장 핵심' }, '같은 방향이어도(금 내림 → 월 내림)');
  assert.deepEqual([look(1.91, 'OPEN', at('08:40')).label, look(1.91, 'OPEN', at('08:40')).tagCls], ['지난 장 핵심', 'flat'], '오늘 개장 전 판단');
  assert.deepEqual(look(1.91, 'OPEN', at('09:15'), at('09:20')), { est: false, dirCls: 'up', tagCls: 'up', cardCls: 'brief-up', arrow: '▲', label: '상승 핵심 이유' }, '개장 뒤 판단');
  assert.deepEqual(look(1.91, 'OPEN', null), { est: false, dirCls: 'up', tagCls: 'up', cardCls: 'brief-up', arrow: '▲', label: '상승 핵심 이유' }, 'AI 없음(대표 헤드라인)');
  assert.deepEqual(look(-1.2, 'CLOSE', FRI, at('16:00')), { est: false, dirCls: 'down', tagCls: 'down', cardCls: 'brief-down', arrow: '▼', label: '하락 핵심 이유' }, '장 밖은 그대로(휴장일 낮에 지난 장 판단)');
  assert.equal(look(0, 'PREOPEN', FRI, at('08:50')).label, '지난 장 핵심', '개장 전은 예전처럼');
  assert.equal(look(1.5, 'OPEN', at('09:30', '2026-11-19'), at('10:05', '2026-11-19')).label, '지난 장 핵심', '수능일(10:00 개장) 09:30 판단은 개장 전');
  assert.equal(look(1.5, 'OPEN', at('10:01', '2026-11-19'), at('10:05', '2026-11-19')).label, '상승 핵심 이유', '수능일 10:01 판단은 오늘');
  // 배너 — 실제 briefLook으로 그림: 꼬리표 색 없음·등락 숫자와 카드는 오늘 색 · AI가 없으면 분석 시각을 안 봄
  const rb = appJs.slice(appJs.indexOf('function coreMag('), appJs.indexOf('const isNarrow = '));
  const pe = appJs.slice(appJs.indexOf('function plainEnd('), appJs.indexOf('\n}', appJs.indexOf('function plainEnd(')) + 2);
  const el = { innerHTML: '', querySelectorAll: () => [] };
  const ctx = { $: () => el, state: { market: { indices: [{ name: '코스피', currency: 'KRW', marketStatus: 'OPEN', changePct: 1.91 }] }, briefOpen: new Map() }, briefLook: f.briefLook,
    fmtAiTime: () => '12. 04. 15:25', extLink: (l, t) => t, isNarrow: () => false, flowWhen: () => '', fmtFlow: String, dirClass: () => 'up', fmtPct: String, esc: (x) => String(x), EST_TIP: '', newsTime: () => '', srcName: String, titleDir: () => 0 };
  const g = vm.runInNewContext(pe + '\n' + rb + '; ({ renderBriefs })', ctx);
  const AI = { summary: '매도 사이드카 발동 속 급락세', items: [{ title: '기사', link: 'https://news.example.com/1' }] };
  const br = (ai, aiAt) => ({ key: '코스피', name: '코스피', changePct: 1.91, reason: { ai, aiAt, headlines: [{ title: '기사', link: 'https://news.example.com/1', source: 's' }] } });
  g.renderBriefs([br(AI, FRI)], at('09:01'));
  assert.ok(el.innerHTML.includes('<span class="brief-tag flat">지난 장 핵심</span>') && el.innerHTML.includes('<span class="brief-chg up-c">') && el.innerHTML.includes('<div class="brief brief-up">'), el.innerHTML.slice(0, 700));
  g.renderBriefs([br(AI, at('09:15'))], at('09:20'));
  assert.ok(el.innerHTML.includes('<span class="brief-tag up">상승 핵심 이유</span>'), '개장 뒤 판단');
  g.renderBriefs([br(AI, at('10:01', '2026-11-19'))], at('10:05', '2026-11-19'));
  assert.ok(el.innerHTML.includes('<span class="brief-tag up">상승 핵심 이유</span>'), '화면 시각(그리는 때)으로 견줌 — 수능일 10:01 판단');
  g.renderBriefs([br(null, FRI)], at('09:01'));
  assert.ok(el.innerHTML.includes('<span class="brief-tag up">상승 핵심 이유</span>'), 'AI가 없으면 분석 시각을 안 봄');
});
await test('지수 첫 판단 앞당김(154차, 봇 — 12/7 아침 점검): 장중 ±1% 넘게 움직이는데 지금 방향의 판단이 오늘 개장 뒤 것이 아니면(첫 판단·방향이 바뀜(오늘 판단이 있었어도)·지난 장 판단 이어 씀) 한도 2번까지 앞당김 — 12/7(월) 09:15 시간 배분 몫 0이던 것 · 보합·장 밖·오늘 판단의 보통 다시 판단은 기다림 · 개장 시각(수능일)', async () => {
  src.resetState();
  const at = (hm, d = '2026-12-07') => T(`${d}T${hm}:00+09:00`);
  assert.equal(src.krOpenAt(at('09:15')), at('09:00'));
  assert.equal(src.krOpenAt(at('00:30')), at('09:00'), '한국 날짜(UTC로는 전날)');
  assert.equal(src.krOpenAt(at('23:50')), at('09:00'));
  assert.equal(src.krOpenAt(at('10:05', '2026-11-19')), at('10:00', '2026-11-19'), '수능일 10시 개장');
  const NOW = at('09:15');
  const models = src.aiModels(), b0 = bud.startBudget(null, NOW), cap = Math.floor(bud.capacity(b0, models) * b0.fraction);
  assert.equal(cap, Math.floor(bud.capacity(b0, models) * 435 / 1650), '월요일 09:15 몫 = 하루 몫 × 435/1650(194차 — 개장 몫 393 + 14분 × 3)');
  const H = [{ title: '코스피, 美 반도체 훈풍에 1%대 상승 출발', pubMs: at('09:05'), source: 's', link: 'https://news.example.com/1' }];
  const FRI = { dir: 'down', query: '코스피 급락 이유', ai: { summary: '매도 사이드카 발동 속 급락세', items: [{ title: 'x', why: 'w' }], model: 'm' }, aiAt: at('15:25', '2026-12-04'), aiSig: '-5|x', aiQuery: '코스피 급락 이유', aiPct: -5.01 };
  const go = async (o = {}) => {
    NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
    src.setAiBudget({ ...b0, used: { [models[0]]: cap + (o.extra ?? 0) }, out: {} });
    const r = await src.getIndexReason('코스피', o.pct ?? 1.3, o.prev === undefined ? FRI : o.prev, o.now ?? NOW, o.open ?? true, { items: o.items || H });
    return { r, n: NET.calls.filter((u) => isGemini(u)).length };
  };
  const x = await go();
  assert.deepEqual([x.n, x.r.dir, x.r.aiAt], [1, 'up', NOW], '방향이 바뀌어 금요일 판단을 버림 — 몫이 없어도 부름');
  assert.equal((await go({ prev: null })).n, 1, '그날 첫 판단');
  assert.equal((await go({ pct: -2.3, items: [{ ...H[0], title: '코스피 2%대 하락 출발…외국인 매도' }] })).n, 1, '같은 방향 — 금요일 판단을 이어 쓰던 때도');
  assert.equal((await go({ extra: 2 })).n, 0, '앞당김 2번을 다 쓰면 기다림');
  assert.equal((await go({ pct: 0.5 })).n, 0, '보합(±1% 안쪽)은 기다림');
  assert.equal((await go({ open: false, now: at('16:10') })).n, 0, '장 밖은 기다림');
  const MON = { dir: 'up', query: '코스피 급등 이유', ai: { summary: '반도체 훈풍에 상승', items: [{ title: 'y', why: 'w' }], model: 'm' }, aiAt: at('09:20'), aiSig: '1|y', aiQuery: '코스피 급등 이유', aiPct: 1.2 };
  assert.equal((await go({ prev: MON, now: at('11:00') })).n, 0, '오늘 개장 뒤 판단이 있으면 보통 다시 판단(90분 지남·기사 바뀜)은 기다림');
  assert.equal((await go({ prev: MON, now: at('11:00'), pct: -1.3, items: [{ ...H[0], title: '코스피, 외국인 매도에 1%대 하락 전환', pubMs: at('10:50') }] })).n, 1, '오늘 판단이 있었어도 방향이 바뀌면(상승 → 하락) 앞당김');
  src.setAiBudget(null);
});
await test('지어낸 큰 사건(154차, 봇 — 12/7 아침 점검): AI 결과에 입력에 없는 계엄·탄핵·전쟁·테러 같은 큰 사건 말이 있으면 버림(12/4 16:00 LS ELECTRIC -9.48% \'비상계엄 선포에 따른 코스피 급락…\') — 종합분석(진단·요인)·한 줄 진단·지수 AI 핵심(요약·근거 이유)·애프터 이유·큰 소식(이름·요약) · 입력에 있으면·\'무역 전쟁\' 같은 빗댄 말은 그대로', async () => {
  for (const w of ['계엄', '탄핵', '쿠데타', '내란', '전쟁', '테러', '교전', '폭격', '공습', '침공']) assert.equal(src.inventedEvent(`${w} 여파에 급락`, '뉴스: 수주 공시'), w, w);
  assert.equal(src.inventedEvent('비상계엄 선포에 따른 코스피 급락과 단기 급등에 따른 차익 실현 매물 출회로 급락', '뉴스: [Hot 종목 체크] LS일렉트릭, 美 AIDC 단납기 배전 수주로 내년 실적 고성장할까'), '계엄', '12/4 LS ELECTRIC');
  assert.equal(src.inventedEvent('미국·이란 간 지정학적 긴장 고조 — 이란 전쟁 변수', '뉴스: HD현대중공업·HD한국조선해양 2%대 하락…미국·이란 전쟁 변수 속 조선주 약세'), null, '입력에 있으면 그대로(11/11 조선주)');
  assert.equal(src.inventedEvent('비상계엄 해제 여파', '뉴스: 비상계엄령 선포 뒤 코스피 급락'), null, "입력의 '계엄령'에 든 계엄");
  for (const t of ['미중 무역 전쟁 우려', '관세전쟁 격화', '반도체 전쟁 속 수혜', 'AI 패권 전쟁', 'AI 전쟁', '가격 전쟁에 마진 악화', '인재 전쟁']) assert.equal(src.inventedEvent(t, ''), null, `빗댄 말: ${t}`);
  assert.equal(src.inventedEvent('중동 전쟁 확전에 유가 급등', ''), '전쟁');
  assert.equal(src.inventedEvent('이란 전쟁에 이어 계엄까지', '뉴스: 이란 전쟁 우려'), '계엄', '입력에 있는 말 다음의 없는 말');
  assert.deepEqual([src.inventedEvent('', 'x'), src.inventedEvent(null, null), src.inventedEvent('수주 공시에 상승', '')], [null, null, null]);
  // AI 받기
  src.resetState(); src.setAiBudget(null);
  const reply = (o) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] });
  const ask = async (o, fn) => { NET.routes = routes({ gemini: reply(o) }); NET.calls = []; NET.bodies = []; NET.blocked = []; return fn(); };
  const now = T('2026-12-04T16:00:00+09:00');
  const nw = (title) => ({ title, pubMs: T('2026-12-04T10:00:00+09:00'), link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  // 종합분석 — 진단·요인
  const quote = { ok: true, code: '010120', market: 'KR', name: 'LS ELECTRIC', price: 100000, changePct: -9.48, high: 110000, low: 99000, marketStatus: 'CLOSE', asOf: '2026-12-04T15:30:00+09:00' };
  const NEWS = { ok: true, items: [nw('[Hot 종목 체크] LS일렉트릭, 美 AIDC 단납기 배전 수주로 내년 실적 고성장할까')] };
  const SA = (h, extra = {}) => ({ headline: h, summary: '코스피가 5.01% 하락하며 매도 사이드카가 발동되는 등 투자 심리가 위축', factors: ['차익 실현'], outlook: '변동성 유의', ...extra });
  const analyze = (news = NEWS) => src.aiStockAnalysis({ quote, news, flow: null, history: null, disclosures: null, schedule: [], now });
  assert.equal(await ask(SA('비상계엄 선포에 따른 코스피 급락과 차익 실현 매물 출회로 급락'), analyze), null, '종합분석 — 진단');
  assert.equal(await ask(SA('시장 급락과 차익 실현 매물로 급락', { factors: ['전쟁 리스크 재점화'] }), analyze), null, "종합분석 — 요인(6/29 '전쟁 리스크 등 지정학적 불확실성')");
  const legit = await ask(SA('비상계엄 선포 여파에 급락'), () => analyze({ ok: true, items: [nw('정부, 비상계엄 선포…여야 긴급 회동')] }));
  assert.equal(legit && legit.headline, '비상계엄 선포 여파에 급락', '입력 기사에 있으면 그대로');
  assert.equal((await ask(SA('시장 급락과 차익 실현 매물로 급락'), analyze))?.headline, '시장 급락과 차익 실현 매물로 급락', '큰 사건 말이 없으면 그대로');
  // 한 줄 진단 — 그 종목만 버림
  const row = (code, pct, title) => ({ quote: { code, name: code, market: 'KR', changePct: pct, asOf: '2026-12-04T15:30:00+09:00' }, news: { items: title ? [nw(title)] : [] } });
  let got = await ask({ items: [{ no: 1, headline: '비상계엄 여파에 급락' }, { no: 2, headline: '오픈AI 성장 둔화 우려에 하락' }, { no: 3, headline: '이란 전쟁 우려에 하락' }] },
    () => src.aiStockBriefs([row('000001', -6), row('000002', -4, '오픈AI 성장 둔화 우려에 반도체주 하락 전환'), row('000003', -3, '이란 전쟁 우려에 조선주 약세')], now));
  assert.deepEqual(Object.keys(got || {}), ['000002', '000003'], '한 줄 진단 — 입력에 없는 계엄만 버림');
  // 지수 AI 핵심 — 요약·근거 이유
  const heads = [{ title: "코스피 장중 5400 반납…'오픈AI 매출부진'에 하락 전환", pubMs: T('2026-12-04T12:50:00+09:00'), source: 'yna', link: 'https://news.example.com/k1' }];
  const core = (o) => ask(o, () => src.aiCoreNews('코스피', -5.01, heads, now, false));
  assert.equal(await core({ summary: '비상계엄 선포 여파로 코스피 급락', items: [{ index: 1, why: 'w' }] }), null, '지수 AI 핵심 — 요약');
  assert.equal(await core({ summary: '오픈AI 매출 부진 우려에 코스피 급락', items: [{ index: 1, why: '전쟁 위기 고조' }] }), null, '지수 AI 핵심 — 근거 이유');
  assert.equal((await core({ summary: '오픈AI 매출 부진 우려에 코스피 급락', items: [{ index: 1, why: '원인 기사' }] }))?.summary, '오픈AI 매출 부진 우려에 코스피 급락', '그대로');
  // 애프터마켓 이유
  const xNow = T('2026-11-17T22:20:00Z'), close = '2026-11-17T21:00:00Z';
  const xItems = [{ code: 'NVDA', name: '엔비디아', market: 'US' }];
  const xq = { ok: true, code: 'NVDA', name: '엔비디아', market: 'US', currency: 'USD', marketStatus: 'CLOSE', changePct: -0.44, asOf: close, ext: { session: 'post', price: 1, change: 0.1, changePct: 3.09, at: xNow - 5 * MIN } };
  const mv = src.extMovers(xItems, { NVDA: xq }, xNow);
  const xHeads = src.extHeads(xItems, { NVDA: { items: [{ title: 'Instant view: Nvidia earnings beat estimates; attention turns to call', pubMs: xNow - 10 * MIN }] } }, T(close), xNow);
  got = await ask({ items: [{ no: 1, headline: '중동 전쟁 우려 속 실적 호조로 상승' }] }, () => src.aiExtBriefs(mv, xHeads, xNow));
  assert.deepEqual(JSON.parse(JSON.stringify(got)), {}, '애프터 이유 — 버림');
  got = await ask({ items: [{ no: 1, headline: '실적이 예상을 웃돌아 상승' }] }, () => src.aiExtBriefs(mv, xHeads, xNow));
  assert.equal(got && got.NVDA && got.NVDA.headline, '실적이 예상을 웃돌아 상승', '애프터 이유 — 그대로');
  // 큰 소식 — 이름·요약
  const tNow = T('2026-11-19T16:00:00+09:00');
  const tn = (title, h) => ({ title, pubMs: tNow - h * 3600e3, link: 'https://news.example.com/' + encodeURIComponent(title), source: '테스트일보' });
  const tItems = [{ code: '042660', name: '한화오션', market: 'KR' }, { code: '005930', name: '삼성전자', market: 'KR' }];
  const tNews = { '042660': { items: [tn('한화오션, VLCC 2척 추가 수주…올해 누적 11조원 돌파', 2), tn('한화오션, 초대형 원유운반선 2척 수주…3642억원 규모', 3)] }, '005930': { items: [tn('삼성전자, 美 테일러 공장 2나노 양산 돌입', 1)] } };
  const tHeads = src.themeHeads(tItems, tNews, tNow);
  got = await ask({ items: [{ title: '중동 전쟁 확전 우려', summary: '확전 우려로 조선주가 주목받았다', refs: [1, 2] }, { title: '방산 수요 확대 기대', summary: '테러 위협이 커지며 방산 수요가 늘 것이란 기대', refs: [3] },
    { title: '한화오션, 초대형 원유운반선 2척 수주', summary: '한화오션이 VLCC 2척을 추가 수주', refs: [1, 2] }] }, () => src.aiThemes(tHeads, tNow));
  assert.deepEqual(got.items.map((y) => y.title), ['한화오션, 초대형 원유운반선 2척 수주'], '큰 소식 — 이름(전쟁)·요약(테러)에 입력에 없는 사건이면 버림');
});
await test('지난 시세 말 더함(154차, 봇·화면 — 12/7 아침 점검): \'…134% 폭등\'·\'주가 폭락\'·\'[이주의 Bull기둥]\'도 그날 거래를 전한 말 — 12/7 엑스게이트 이유가 12/5 \'…일주일 새 134% 폭등 [이주의 Bull기둥]\'이던 것 · 봇·화면 같음', async () => {
  const P = (t) => src.PAST_MOVE_RE.test(t);
  assert.equal(P('AI ‘보안 공포’에 엑스게이트 일주일 새 134% 폭등 [이주의 Bull기둥]'), true);
  assert.equal(P('인텔 주가 20% 폭락…삼성전자·SK하이닉스까지'), true, "'…% 폭락'");
  assert.equal(P('레인보우로보틱스, 증시 급락 속 30% ‘껑충’… [이주의 Bull기둥]'), true, "'[이주의 Bull기둥]'만");
  assert.equal(P('[이주의 bull 기둥] 로보티즈'), true, '띄어 쓰거나 소문자');
  assert.equal(P('삼성전자 주가 폭등…외국인 매수 몰려'), true, "'주가 폭등'");
  assert.equal(P('폭등 예고…증권가 2027년 전망'), false, '숫자·주가 없는 폭등은 아님');
  assert.equal(P('엑스게이트, AI 보안 공포 수혜 기대'), false);
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  assert.equal(appJs.match(/const PAST_MOVE_RE = (\/.+\/i);/)[1], String(src.PAST_MOVE_RE), '화면 = 봇');
  // 이유 고르기 — 12/7(월) 엑스게이트 +2.5%: 지난 토요일 시세 기사는 오늘 이유 아님
  const ymd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const XG = { title: 'AI ‘보안 공포’에 엑스게이트 일주일 새 134% 폭등 [이주의 Bull기둥]', pubMs: T('2026-12-05T18:00:00+09:00') };
  assert.equal(src.pickReasonNews([XG], 2.5, '20261207', ymd, ['엑스게이트']), null, '지난 시세 기사는 이유 아님');
});
await test('뒤집는 말(155차, 봇·화면 — 12/7 지수 급변 알림): \'상승폭 반납\'·\'상승세 … 제동·꺾여·주춤\'·\'반등 실패\'·\'연승 마침표\'는 내림, \'하락폭·낙폭 만회·회복\'·\'하락세 멈춰\'·\'연패 탈출\'은 오름 — 그 말 속 상승·하락은 세지 않음(12/7 09:40 코스피 급변 알림에서 \'코스피, 장중 상승폭 반납…美 FOMC·CPI 앞두고 경계감 여전\'이 반대 방향으로 빠지던 것) · 이름 뒤 10자에서 끊긴 뒤집는 말도 끝까지 · \'상승분 일부 반납\'·상승폭 축소·하락폭 확대·연속 상승 마감은 그대로 · 화면 \'분석 뒤 새 기사\'도 · 화면 = 봇', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const s0 = appJs.indexOf('function nameDir(');
  const g = vm.runInNewContext(appJs.slice(appJs.indexOf('const UP_RE = '), s0) + appJs.slice(s0, appJs.indexOf('\n}', s0) + 2) + '; ({ nameDir })', {});
  const both = (t, names = []) => { const b = src.nameDir(t, names); assert.equal(g.nameDir(t, names), b, `화면 = 봇: ${t} ${names}`); return b; };
  for (const t of ['코스피, 장중 상승폭 반납…美 FOMC·CPI 앞두고 경계감 여전', '[마켓 프리뷰] 코스피 상승세 7거래일 만에 제동…AI 우려 재부각', '코스닥, 장중 상승분 반납하고 0.66% 하락 마감',
    '코스피, 7거래일만에 상승세 꺾여...5% 급락 마감', '[특징주] 삼성SDI, 수조원대 LFP 배터리 수주에도 3.24% 하락…코스피 급락에 상승분 반납', '11월 2주차 안랩 주가 주중 상승분 반납',
    '현대건설 주가 주간 상승분 반납 후 급락 마감', '코스피, 반등에 실패…외국인 매도 지속', '삼성전자 7연승 행진 마침표', '코스닥 랠리에 제동…2차전지 차익 실현', "SK하이닉스 상승세 '주춤'"])
    assert.equal(both(t), -1, '내림: ' + t);
  for (const t of ['코스닥, 장 초반 하락폭 만회…2차전지 반등', '코스피, 낙폭 모두 회복하고 5200선', 'SK하이닉스 5거래일 하락세 멈춰', '현대차 4연패 탈출'])
    assert.equal(both(t), 1, '오름: ' + t);
  for (const [t, d] of [['삼성SDI 47만8,500원으로 마감…장 초반 고점 뒤 상승분 일부 반납', 1], ['코스피 7거래일 연속 상승 마감', 1], ['코스피 상승폭 축소…외국인 매도', 1], ['코스닥 하락폭 확대', -1],
    ['코스피, 낙폭 일부 만회하며 2% 하락 마감', -1], ['코스피 반등 기대…외인 매수 나설까?', 0], ['MASGA 기대에 치솟더니 상승분 모두 반납…한화오션 다시 평가받나', 0], ['원화 약세 진정에 외국인 매수', 0]])
    assert.equal(both(t), d, '그대로·둘 다: ' + t);
  // 여러 종목 — 이름 뒤 10자에서 끊긴 뒤집는 말도 끝까지
  assert.equal(both('코스피, 장중 상승폭 반납…美 FOMC·CPI 앞두고 경계감 여전', ['코스피']), -1, "이름 뒤 10자 ', 장중 상승폭 반'에서 끊기면 오름이 됐다");
  assert.equal(both('코스피, 상승폭 반납하고 5200선으로…코스닥은 0.9% 오름세', ['코스피']), -1);
  assert.equal(both('코스피, 상승폭 반납하고 5200선으로…코스닥은 0.9% 오름세', ['코스닥']), 1);
  assert.equal(both('코스피 5거래일 연속 상승… 외국인 3641억원 사들인 SK하이닉스 상승폭 반납', ['SK하이닉스']), -1);
  assert.equal(both('코스피 5거래일 연속 상승… 외국인 3641억원 사들인 SK하이닉스 상승폭 반납', ['코스피']), 1);
  // 지수 급변 알림 기사 — 12/7 09:40 코스피 30분 새 -1.6%p(09:41 회차의 실제 제목)
  const al = await import(new URL('./alerts.mjs', import.meta.url));
  const at = (hm) => T(`2026-12-07T${hm}:00+09:00`);
  const hd = (title, hm) => ({ title, source: '테스트일보', pubMs: at(hm), link: 'https://news.example.com/' + hm.replace(':', '') });
  const R = { headlines: [hd('[속보] 코스피, 외인 매도세에 장중 하락 전환', '09:31'), hd('코스피, 장중 상승폭 반납…美 FOMC·CPI 앞두고 경계감 여전', '09:26'),
    hd('"코스피 단기 반등 어려워…엔비디아 리스크·AI 수익화 우려"', '09:02'), hd('코스피 반등 기대…외인, 반도체 매수 다시 나설까?', '08:36')] };
  assert.deepEqual(al.jumpHeads(R, { key: 'KOSPI', name: '코스피', d: -1.6 }, at('09:40')).map((x) => x.title),
    ['[속보] 코스피, 외인 매도세에 장중 하락 전환', '코스피, 장중 상승폭 반납…美 FOMC·CPI 앞두고 경계감 여전'], "'상승폭 반납'은 급락과 같은 방향");
  // 화면 '분석 뒤 새 기사' — 내린 날 '상승세 … 제동'·'상승폭 반납'은 반대 방향이 아님
  const code = appJs.slice(appJs.indexOf('const UP_RE = '), appJs.indexOf('\n', appJs.indexOf('const titleDir = '))) + '\n'
    + appJs.slice(appJs.indexOf('const CAUSE_HINT_RE = '), appJs.indexOf('function renderBriefs('));
  const f = vm.runInNewContext(code + '; ({ newerHeads })', {});
  const r = { ai: { summary: '미국 FOMC와 CPI를 앞둔 경계감 속에서 코스피가 보합세', items: [] }, aiAt: at('09:35'),
    headlines: [hd('코스피 상승세 7거래일 만에 제동…외국인 매도', '09:50'), hd('코스피, 장중 상승폭 반납…외인 매도', '09:45')] };
  assert.deepEqual(Array.from(f.newerHeads(r, -1.22, at('10:02'), ''), (y) => y.title), ['코스피 상승세 7거래일 만에 제동…외국인 매도', '코스피, 장중 상승폭 반납…외인 매도'], '내린 날에도 빠지지 않음');
});
await test("AI '재료 없이 시장 따라'(157차, 화면 — 12/7 11:05 OCI홀딩스 -6.14%·코스피 +0.84%에 '뚜렷한 재료 없이 시장 흐름 따라 급락'): '흐름 따라'('에' 없이)·'연동'도 시장 따라 말 · 지수가 1% 넘게 같은 방향이 아닌 날에도 시장 말로 따라갔다는데 지수가 반대면 '코스피 +0.84%와 달리 하락', 보합(±0.5% 안)이거나 같은 방향 작은 지수보다 3%p 넘게 더면 '…보다 N%p 더' + '종목만의 이유 기사 없음(AI도 뚜렷한 재료 못 찾음)' · 같은 방향 3%p 안쪽·반대라고 한 진단·업종을 함께 말함·시장 말 없는 '동반'·원인을 말함·선방은 그대로", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const fmt = appJs.slice(appJs.indexOf('function fmtPct('), appJs.indexOf('function dirClass('));
  const escFn = appJs.slice(appJs.indexOf('function esc('), appJs.indexOf('\n', appJs.indexOf('function esc(')));
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd };
  const f = vm.runInNewContext(fmt + '\n' + escFn + '\n' + block + '\n' + why + '; ({ whyCell, vsMarket })', ctx);
  const cell = (pct, h, ks, kq, exch) => {
    ctx.state.analysis.S = { headline: h, at: Date.now() }; ctx.state.news.S = { items: [] };
    const x = { code: 'S', name: '종목', market: 'KR', exch, ok: true, changePct: pct, asOf: new Date().toISOString() };
    return f.whyCell(x, f.vsMarket(x, [{ symbol: '^KS11', changePct: ks }, { symbol: '^KQ11', changePct: kq }]));
  };
  const TAIL = ' — 종목만의 이유 기사 없음(AI도 뚜렷한 재료 못 찾음)';
  // 실제 '왜 움직였나'(10/20~12/7 한 시간마다 · 로컬 git 기록) — 지수가 1% 넘게 같은 방향이 아닌 날 · 지수가 1% 넘게 같은 방향(127차)도 '흐름 따라'·'연동'
  for (const [pct, h, ks, kq, exch, want] of [
    [-6.14, '뚜렷한 재료 없이 시장 흐름 따라 급락', 0.84, 0.51, 'KOSPI', '코스피 +0.84%와 달리 하락'], // 12/7 11:05 OCI홀딩스
    [4.48, '뚜렷한 재료 없이 시장 흐름 따라 상승', 0.84, 0.51, 'KOSDAQ', '코스닥 +0.51%보다 3.97%p 더 상승'], // 12/7 11:05 휴림로봇
    [-9.13, '뚜렷한 재료 없이 시장 전반의 약세 심리에 동조하며 하락', 0.3, 0.78, 'KOSDAQ', '코스닥 +0.78%와 달리 하락'], // 11/26 16:10 뷰티스킨
    [2.85, '뚜렷한 재료 없이 시장 흐름 따라 상승', -0.32, 0.2, 'KOSPI', '코스피 -0.32%와 달리 상승'], // 11/16 09:55 HD현대에너지솔루션
    [-2.2, '뚜렷한 재료 없이 시장 흐름 따라 하락', 0.7, 0.1, 'KOSPI', '코스피 +0.70%와 달리 하락'], // 반대면 3%p 안쪽이어도
    [-2.27, '뚜렷한 재료 없이 시장 흐름 따라 하락', -0.07, 0.1, 'KOSPI', '코스피 -0.07%보다 2.20%p 더 하락'], // 11/19 12:55 HD현대에너지솔루션 — 보합이면 3%p 안쪽이어도
    [17.97, '뚜렷한 재료 없이 시장 흐름 따라 급등', 2.1, 4.88, 'KOSDAQ', '코스닥 +4.88%보다 13.09%p 더 상승'], // 11/24 09:55 유진로봇
    [-5.94, '뚜렷한 재료 없이 코스닥 시장 약세에 연동된 하락', -0.5, -1.05, 'KOSDAQ', '코스닥 -1.05%보다 4.89%p 더 하락'], // 11/17 12:55 샌즈랩
  ]) {
    const c = cell(pct, h, ks, kq, exch);
    assert.ok(c.includes(want + TAIL) && !c.includes(h), `${h} ${pct}: ${c}`);
  }
  // 그대로 — 같은 방향 작은 지수보다 3%p 안쪽 · 반대라고 한 진단 · 업종을 함께 말함 · 시장 말 없는 '동반' · 원인을 말함 · 시장보다 덜 움직였다고 함
  for (const [pct, h, ks] of [
    [-2.5, '뚜렷한 재료 없이 시장 흐름 따라 하락', -0.6],
    [-3.2, '뚜렷한 재료 없이 시장 흐름과 반대로 하락', 0.8],
    [-3.2, '뚜렷한 재료 없이 반도체 업종과 시장 약세에 동반 하락', 0.8],
    [5.1, '뚜렷한 재료 없이 거래량 동반 급등', 0.2],
    [-6.2, '외국인 매도세에 시장 흐름 따라 급락', 0.8],
    [-2.4, '뚜렷한 재료 없이 시장 흐름 대비 선방하며 하락', -3.5],
  ]) {
    const c = cell(pct, h, ks, 0, 'KOSPI');
    assert.ok(c.includes(h) && !c.includes('AI도 뚜렷한 재료 못 찾음'), `${h} ${pct}: ${c}`);
  }
});
await test("급등락 기록 AI '재료 없이 시장 따라'(158차, 봇 — 12/7 OCI홀딩스 기록이 10:31부터 '코스피 -1.48%보다 7.63%p 더 하락 — …'에서 '뚜렷한 재료 없이 시장 흐름 따라 급락'으로 바뀌어 코스피가 오른 뒤에도 남음): 화면 '왜 움직였나'(127·157차)와 같은 판단·같은 사실 줄 · 예전에 남긴 그 AI 이유도 안 지킴 · 간밤 미국 업종이 크게 같은 방향이면 그것 · 지수와 같은 방향 3%p 안쪽이면 AI 진단 그대로 · 화면 = 봇", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  for (const k of ['AI_NOCAUSE_RE', 'AI_FOLLOW_RE']) assert.equal(appJs.match(new RegExp(`const ${k} = (\\/.+\\/);`))[1], String(src[k]), '화면 = 봇 ' + k);
  assert.equal(appJs.match(/const AI_MKT_RE = (\/.+?\/), AI_PEER_RE = (\/.+\/);/).slice(1).join(' '), `${src.AI_MKT_RE} ${src.AI_PEER_RE}`, '화면 = 봇 AI_MKT_RE·AI_PEER_RE');
  // 화면 whyCell(aiNoCause)과 봇 aiNoCauseOf·noCauseLine — 같은 판단·같은 줄(157차 표 · 그대로인 것)
  const fmt = appJs.slice(appJs.indexOf('function fmtPct('), appJs.indexOf('function dirClass('));
  const escFn = appJs.slice(appJs.indexOf('function esc('), appJs.indexOf('\n', appJs.indexOf('function esc(')));
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd };
  const f = vm.runInNewContext(fmt + '\n' + escFn + '\n' + block + '\n' + why + '; ({ whyCell, vsMarket })', ctx);
  let hit = 0;
  for (const [pct, h, ks, kq, exch] of [
    [-6.14, '뚜렷한 재료 없이 시장 흐름 따라 급락', 0.84, 0.51, 'KOSPI'], [4.48, '뚜렷한 재료 없이 시장 흐름 따라 상승', 0.84, 0.51, 'KOSDAQ'],
    [-9.13, '뚜렷한 재료 없이 시장 전반의 약세 심리에 동조하며 하락', 0.3, 0.78, 'KOSDAQ'], [2.85, '뚜렷한 재료 없이 시장 흐름 따라 상승', -0.32, 0.2, 'KOSPI'],
    [-2.2, '뚜렷한 재료 없이 시장 흐름 따라 하락', 0.7, 0.1, 'KOSPI'], [-2.27, '뚜렷한 재료 없이 시장 흐름 따라 하락', -0.07, 0.1, 'KOSPI'],
    [17.97, '뚜렷한 재료 없이 시장 흐름 따라 급등', 2.1, 4.88, 'KOSDAQ'], [-5.94, '뚜렷한 재료 없이 코스닥 시장 약세에 연동된 하락', -0.5, -1.05, 'KOSDAQ'],
    [10.21, '코스닥 강세 속 샌즈랩, 뚜렷한 재료 없이 시장 흐름에 동조하며 상승', 6.21, 3.89, 'KOSDAQ'],
    [-2.5, '뚜렷한 재료 없이 시장 흐름 따라 하락', -0.6, 0, 'KOSPI'], [-3.2, '뚜렷한 재료 없이 시장 흐름과 반대로 하락', 0.8, 0, 'KOSPI'],
    [-3.2, '뚜렷한 재료 없이 반도체 업종과 시장 약세에 동반 하락', 0.8, 0, 'KOSPI'], [5.1, '뚜렷한 재료 없이 거래량 동반 급등', 0.2, 0, 'KOSPI'],
    [-6.2, '외국인 매도세에 시장 흐름 따라 급락', 0.8, 0, 'KOSPI'], [-2.4, '뚜렷한 재료 없이 시장 흐름 대비 선방하며 하락', -3.5, 0, 'KOSPI'],
    [6.5, '코스닥 강세 속 샌즈랩, 뚜렷한 재료 없이 시장 흐름에 동조하며 상승', 6.21, 3.89, 'KOSDAQ'], [2.5, '코스피 급등에 동조했으나 뚜렷한 재료 없이 상승폭 제한', 6.21, 3.89, 'KOSPI'],
  ]) {
    ctx.state.analysis.S = { headline: h, at: Date.now() }; ctx.state.news.S = { items: [] };
    const x = { code: 'S', name: '종목', market: 'KR', exch, ok: true, changePct: pct, asOf: new Date().toISOString() };
    const c = f.whyCell(x, f.vsMarket(x, [{ symbol: '^KS11', changePct: ks }, { symbol: '^KQ11', changePct: kq }]));
    const ix = exch === 'KOSPI' ? { name: '코스피', pct: ks } : { name: '코스닥', pct: kq }, bot = src.aiNoCauseOf(h, pct, ix);
    assert.equal(bot, c.includes('AI도 뚜렷한 재료 못 찾음'), `판단 화면 = 봇: ${h} ${pct} — ${c}`);
    if (bot) { hit++; assert.ok(c.includes(src.noCauseLine(pct, ix)), `줄 화면 = 봇: ${c} / ${src.noCauseLine(pct, ix)}`); }
  }
  assert.equal(hit, 9, '바꾸는 것 9개');
  assert.equal(src.aiNoCauseOf('뚜렷한 재료 없이 시장 흐름 따라 급락', -6.14, null), false, '지수를 모르면 아님');
  // 봇 급등락 기록(10/15 12:00 · 삼성전자는 코스피) — AI가 그 진단을 냈을 때
  const nc = (h) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: '테스트 요약', items: [{ index: 1, why: '핵심 재료' }], headline: h, factors: ['요인1'], outlook: '관전 포인트' }) }] } }] });
  const none = () => text('<?xml version="1.0"?><rss><channel></channel></rss>');
  const mv = (r) => read(r, 'moves.json')['005930'][0];
  const DROP = '뚜렷한 재료 없이 시장 흐름 따라 급락';
  const list = { v: 2, kr: [['005930', '삼성전자', 'KOSPI', 1], ['000660', 'SK하이닉스', 'KOSPI', 2]], us: [['AAPL', '애플', 'Apple Inc.', 'NASDAQ', 1]], meta: {} }; // 상장 시장(같은 시장 지수)
  const workspaceL = () => { const r = workspace(); writeData(r, 'stocklist.json', list); return r; };
  const r1 = workspaceL();
  await pipeline(r1, { gemini: nc(DROP), news: none, krAt: NOW_KR, idxPct: 0.84, krPct: { '005930': -6.14, '000660': 0.3 } });
  assert.deepEqual(mv(r1), { d: '20261015', p: -6.14, r: '코스피 +0.84%와 달리 하락 — 종목만의 이유 기사 없음(AI도 뚜렷한 재료 못 찾음)', s: 'mkt' }, '지수 반대');
  // 예전에 남긴 그 AI 이유(순위가 높아 그대로 남던 것)도 안 지킴 · 지수 보합
  const r2 = workspaceL();
  writeData(r2, 'moves.json', { '005930': [{ d: '20261015', p: -8.09, r: DROP, s: 'ai' }] });
  await pipeline(r2, { gemini: nc(DROP), news: none, krAt: NOW_KR, idxPct: -0.07, krPct: { '005930': -2.27, '000660': 0.3 } });
  assert.deepEqual([mv(r2).r, mv(r2).s], ['코스피 -0.07%보다 2.20%p 더 하락 — 종목만의 이유 기사 없음(AI도 뚜렷한 재료 못 찾음)', 'mkt'], '예전 AI 이유 · 지수 보합');
  // 지수와 같은 방향 3%p 안쪽이면 AI 진단 그대로
  const r3 = workspaceL();
  await pipeline(r3, { gemini: nc(DROP), news: none, krAt: NOW_KR, idxPct: -6, krPct: { '005930': -8, '000660': 0.3 } });
  assert.deepEqual([mv(r3).r, mv(r3).s], [DROP, 'ai'], '같은 방향 3%p 안쪽');
  // 간밤 미국 업종이 크게 같은 방향이면 그것(143차 — 코스피 -1.2%에 +4.2%, 그날 아침 반도체 +4.35%)
  const r4 = workspaceL();
  writeData(r4, 'overnight.json', { at: T('2026-10-14T22:30:00Z'), session: '20261014', sectors: [{ name: '반도체', etf: 'SOXX', pct: 4.35, codes: ['005930'] }], news: [] });
  await pipeline(r4, { gemini: nc('뚜렷한 재료 없이 시장 흐름 따라 상승'), news: none, krAt: NOW_KR });
  assert.deepEqual([mv(r4).r, mv(r4).s], ['간밤 미국 반도체(SOXX) +4.35% — 종목만의 이유 기사 없음', 'mkt'], '간밤 미국 업종 먼저');
});
await test("이유에서 뺄 글(159차, 봇·화면 같음 — 12/7 SK텔레콤 +4.70%의 AI 진단 '여행 일정 등록 고객 대상 포인트 제공 이벤트로 상승'·HD건설기계 +2.80% 'CDP 기후변화 대응 평가 2년 연속 최고 등급'·삼성E&A +3.63% '[💸이 기업은 어떻게 돈을 버는가?] …'): 고객 행사·경품·포인트·할인·ESG 평가 기사는 이유·AI 입력에서 뺌 · 그런 행사를 원인으로 쓴 AI 진단은 버림(급등락 기록의 예전 AI 이유도) · 물음표 꼭지 연재·영어 낚시 제목은 맨 뒤 · '무인수상함·무인수상정·수상태양광'은 시상이 아니라 그대로", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  assert.equal(appJs.match(/const PROMO_RE = (\/.+\/);/)[1], String(src.PROMO_RE), '화면 = 봇 PROMO_RE');
  for (const k of ['CSR_RE', 'SPEC_RE']) assert.equal(appJs.match(new RegExp(`const ${k} = (.+);`))[1], srcJs.match(new RegExp(`const ${k} = (.+);`))[1], '화면 = 봇 ' + k);
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews, weakTitle })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const day = '20261207', at = T('2026-12-07T10:20:00+09:00');
  const it = (title) => ({ title, pubMs: at, sentiment: src.tagSentiment(title) });
  const both = (list, pct, names = []) => {
    const a = src.pickReasonNews(list, pct, day, kst, names), b = f.pickReasonNews(list, pct, day, kst, names);
    assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음: ' + list.map((x) => x.title).join(' / '));
    return a?.title ?? null;
  };
  // 실제 제목 — 12/7 SK텔레콤 'T 로밍' 행사 보도자료 · 12/4 갤럭시 체험 · 11/22 무신사 특가 · 10/27 LG전자 할인 쿠폰 · 12/6~7 CDP·ESG 평가
  const PROMO = ['SK텔레콤, 여행일정 등록 고객에 N페이 최대 1만 포인트', "[통신픽] 여행 일정만 등록해도 경품…SKT 'T 로밍' 이벤트", 'SKT, 해외여행 일정 등록하면 최대 1만 포인트…로밍 경품도 제공',
    'SK텔레콤, 연말연시 해외여행객 대상 로밍 이벤트…최대 100만원 혜택', '"청년은 9GB 9500원"…SKT, 연말 T 로밍 혜택 확대', 'SKT, 연말연시 로밍 고객에 N페이 포인트 증정',
    'SKT, 연말 출국 수요 선점..T 로밍 여행일정 등록 마케팅 실시', 'SKT, 삼성전자와 갤럭시 체험 이벤트…연말 고객 혜택 강화', 'SK텔레콤, 무신사와 손잡고 에어 요금제 특가…최대 11만원 쇼핑 혜택',
    '“냉장고·TV 바꿀 때 됐는데”…LG전자, 100만원 상당 할인 쿠폰 푼다', 'HD건설기계, CDP 기후변화 대응 평가 2년 연속 최고 등급', '대덕전자, 국내 주요 ESG 평가 종합 A·최고 AA 등급 석권',
    'OCI홀딩스, KCGS ESG 평가 종합 A등급⋯한 단계 상승',
    '이마트, 연말 프로모션 돌입', '신세계, 구매 고객에 사은품 증정', '롯데마트, 연말 혜택 풍성', '현대카드, 연말 최대 10만 포인트 준다']; // 뒤 넷은 지어낸 예 — 정규식 조각마다
  for (const t of PROMO) {
    assert.equal(src.PROMO_RE.test(t), true, '고객 행사·ESG 평가: ' + t);
    assert.equal(both([it(t)], 4.7), null, '오른 날 이유 아님: ' + t);
    assert.equal(both([it(t)], -3.2), null, '내린 날 이유 아님: ' + t);
    assert.equal(both([it(t), it('SK텔레콤, AI 데이터센터 수주 확대')], 4.7), 'SK텔레콤, AI 데이터센터 수주 확대', '다른 기사가 있으면 그것: ' + t);
  }
  // 그대로 — 특가법·세제 혜택·지수 포인트·투자 포인트·빅이벤트 · 무인수상함·무인수상정(배)·수상태양광(발전) · 시상은 원래대로 뺌
  for (const [t, pct] of [['○○그룹 회장 특가법 위반 혐의 기소', -3.2], ['반도체 세액공제 혜택 확대…설비 투자 늘린다', 3], ["미 '블루웨이브 쇼크'에 코스피 300포인트 '뚝'…삼성전자 7%·SK하이닉스 9%대 급락", -7],
    ['삼성전기 목표주가 괴리율 확대 속 투자자가 주목할 핵심 포인트', 3], ["FOMC·삼전닉스 실적 발표… 코스피 '빅이벤트' 버텨낼까", 3],
    ['HD현대중공업·안두릴, 600t급 무인수상함 진수…내년 초 미국서 시험', 3], ['LIG D&A, 무인수상정에 유도로켓 탑재… 시험발사 모두 ‘명중’', 3], ['한화솔루션, 수상태양광 발전소 준공', 3]]) {
    assert.equal(src.PROMO_RE.test(t), false, '고객 행사 아님: ' + t);
    assert.equal(both([it(t)], pct), t, '이유 후보 그대로: ' + t);
  }
  for (const t of ['LG전자, 투명 OLED TV로 CES 최고 혁신상…5년 연속 수상 By EBN', '한미반도체, SK하이닉스서 HBM 기술혁신 공로 감사패 수상 By EBN']) assert.equal(both([it(t)], 3), null, '시상은 원래대로 이유 아님: ' + t);
  // 물음표 꼭지 연재·영어 낚시 제목은 맨 뒤(약한 제목) · 묻고 원인을 잇는 제목·원인이 붙은 GF Score 제목은 그대로
  for (const [t, w] of [
    ['[💸이 기업은 어떻게 돈을 버는가?] 삼성E&A, 3조 6천억 원 화공플랜트 계약으로 살펴보는 EPC 기업의 수익 구조', true], ['[Who Is ?] 박상현 두산에너빌리티 대표이사 부회장', true],
    ['곽범 "주식 1원도 안 잃었다"…삼전 1억 넣고 얼마 벌었길래 [이거 봤어?]', true], ["Did Plug Power's Fall Catch You Out? What Investors Missed", true],
    ['Did Billionaire Bill Ackman Lose Confidence in Microsoft? The Answer Might Surprise You', true], ["Is Nvidia a Buy at $157? Here's My Honest Take.", true],
    ['SA Asks: Did Nvidia make a mistake bringing back Jensen Huang? (NVDA:NASDAQ)', true], ['Microsoft Corp (MSFT) Stock Down 3.7% -- Now Undervalued? GF Score: 100/100', true],
    ['Super Micro Computer Inc (SMCI) Shares Fall 5.4% -- What GF Score of 86 Tells Investors', true], ['Got $4,200? This Dividend Stock Could Pay for Your Amazon Prime Membership Each Year.', true],
    ['[특징주] 삼성E&A, 3조6천억원대 초대형 공사 본계약…주가 6.48% 급등', false], ['Why Is Super Micro Stock Up Today? Shares Jump 8% to $25.73 as Supermicro Unveils AI Storage Server', false],
    ['Microsoft Stocks Rise 3.9% With a Perfect GF Score as OpenAI Contingency Plans Surface', false], ["Nvidia Just Admitted Its Financial Controls Failed and Delayed Its 10-Q. Here's What Investors Should Do", false],
  ]) { assert.equal(src.weakTitle(t), w, '봇: ' + t); assert.equal(f.weakTitle(t), w, '화면: ' + t); }
  // AI 입력 — 종합분석·한 줄 진단 모두 고객 행사·ESG 평가 기사를 넘기지 않음
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const quote = { ok: true, code: '017670', market: 'KR', name: 'SK텔레콤', price: 73000, changePct: 4.7, high: 73500, low: 70000, asOf: '2026-12-07T10:50:00+09:00' };
  const news = { ok: true, items: [it(PROMO[0]), it(PROMO[1]), it(PROMO[3]), it('SK텔레콤, AI 데이터센터 수주 확대')] };
  await src.aiStockAnalysis({ quote, news, flow: null, history: null, disclosures: null, schedule: [], now: T('2026-12-07T10:55:00+09:00') });
  const body = NET.bodies.find((b, i) => isGemini(NET.calls[i])) || '';
  assert.ok(body.includes('AI 데이터센터 수주 확대') && !body.includes('N페이') && !body.includes('경품') && !body.includes('로밍 이벤트'), '종합분석 입력: ' + body.slice(0, 600));
  src.resetState(); src.setAiBudget(null);
  NET.routes = routes({ gemini: () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ items: [{ no: 1, headline: 'AI 데이터센터 수주 확대에 상승' }] }) }] } }] }) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await src.aiStockBriefs([{ quote, news }, { quote: { ...quote, code: '267270', name: 'HD건설기계', changePct: 2.8 }, news: { items: [it(PROMO[10])] } }], T('2026-12-07T10:55:00+09:00'));
  const b2 = NET.bodies.find((b, i) => isGemini(NET.calls[i])) || '';
  assert.ok(b2.includes('AI 데이터센터 수주 확대') && !b2.includes('N페이') && !b2.includes('CDP'), '한 줄 진단 입력: ' + b2.slice(0, 600));
  src.resetState(); src.setAiBudget(null);
  // 봇(10/15 12:00) — 그런 행사를 원인으로 쓴 진단은 버리고(analysis.json), 급등락 기록에 남은 예전 AI 이유도 안 지킴 · 다른 진단은 그대로
  const ai = (h) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify({ summary: '테스트 요약', items: [{ index: 1, why: '핵심 재료' }], headline: h, factors: ['요인1'], outlook: '관전 포인트' }) }] } }] });
  const none = () => text('<?xml version="1.0"?><rss><channel></channel></rss>');
  const EV = '여행 일정 등록 고객 대상 포인트 제공 이벤트로 상승', OK = 'AI 데이터센터 수주 확대에 상승';
  const mv = (r) => read(r, 'moves.json')['005930'][0];
  const r1 = workspace();
  await pipeline(r1, { gemini: ai(EV), news: none, krAt: NOW_KR, idxPct: 0.87, krPct: { '005930': 4.7, '000660': 0.3 } });
  assert.equal(read(r1, 'analysis.json')['005930'], undefined, '고객 행사를 원인으로 쓴 진단은 버림');
  assert.deepEqual(mv(r1), { d: '20261015', p: 4.7, r: '', s: '' }, '급등락 기록에도 안 씀');
  const r2 = workspace();
  writeData(r2, 'moves.json', { '005930': [{ d: '20261015', p: 4.7, r: EV, s: 'ai' }] });
  await pipeline(r2, { gemini: ai(EV), news: none, krAt: NOW_KR, idxPct: 0.87, krPct: { '005930': 4.7, '000660': 0.3 } });
  assert.deepEqual(mv(r2), { d: '20261015', p: 4.7, r: '', s: '' }, '예전에 남긴 그 AI 이유도 안 지킴');
  const r3 = workspace();
  await pipeline(r3, { gemini: ai(OK), news: none, krAt: NOW_KR, idxPct: 0.87, krPct: { '005930': 4.7, '000660': 0.3 } });
  assert.equal(read(r3, 'analysis.json')['005930']?.headline, OK, '다른 진단은 그대로');
  assert.deepEqual([mv(r3).r, mv(r3).s], [OK, 'ai'], '급등락 기록도 그 진단');
  // 지난 급등락 기록의 고객 행사·ESG 평가 뉴스 이유는 지금 규칙으로 비움(33차 다시 보기) · 무인수상함은 그대로
  const r4 = workspace();
  writeData(r4, 'moves.json', { '005930': [
    { d: '20261013', p: 2.8, r: 'HD건설기계, CDP 기후변화 대응 평가 2년 연속 최고 등급', s: 'news' },
    { d: '20261012', p: 4.1, r: 'SKT, 연말연시 로밍 고객에 N페이 포인트 증정', s: 'news' },
    { d: '20261010', p: 3.5, r: 'HD현대중공업·안두릴, 600t급 무인수상함 진수…내년 초 미국서 시험', s: 'news' },
  ] });
  await pipeline(r4, { krAt: NOW_KR });
  const byDay = Object.fromEntries(read(r4, 'moves.json')['005930'].map((x) => [x.d, [x.r, x.s]]));
  assert.deepEqual(byDay['20261013'], ['', ''], 'ESG 평가'); assert.deepEqual(byDay['20261012'], ['', ''], '포인트 증정');
  assert.deepEqual(byDay['20261010'], ['HD현대중공업·안두릴, 600t급 무인수상함 진수…내년 초 미국서 시험', 'news'], '무인수상함은 그대로');
  // 급등락 기록에 남은 뉴스 이유도 받은 뉴스 목록에 있으면 기사 날짜까지(12/7 삼성E&A — 12/4 해설 연재가 남던 것): 지난 날(10/14)의 약한 글은 안 지킴 · 지난 날 같은 방향 기사는 그대로
  const EXPL = '[💸이 기업은 어떻게 돈을 버는가?] 삼성전자, 3조 6천억 원 HBM 공급 계약으로 살펴보는 반도체 기업의 수익 구조', DEAL = '삼성전자, 3조 6천억 원 HBM 공급 계약';
  const feed = (list) => text(`<?xml version="1.0"?><rss><channel>${list.map((t, i) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/k${i}</link><pubDate>${new Date(T('2026-10-14T17:00:00+09:00')).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item>`).join('')}</channel></rss>`);
  const realNow = Date.now;
  try {
    Date.now = () => NOW_KR; // 구글 뉴스 '최근 2일' 거름도 그 시각으로
    for (const [r, want] of [[EXPL, ['', '']], [DEAL, [DEAL, 'news']]]) {
      const w = workspace();
      writeData(w, 'moves.json', { '005930': [{ d: '20261015', p: 4.2, r, s: 'news' }] });
      await pipeline(w, { gemini: () => text('upstream error', 500), krAt: NOW_KR, news: (m, u) => (queryName(u).includes('삼성전자') ? feed([r]) : text(rss('', queryName(u)))) });
      assert.ok((read(w, 'news.json')['005930']?.items || []).some((x) => x.title === r), '받은 목록에 그 기사: ' + r);
      assert.deepEqual([mv(w).r, mv(w).s], want, '예전 뉴스 이유: ' + r);
    }
  } finally { Date.now = realNow; }
});
await test("자동 시세·수급 기사(160차, 봇·화면 같음 — 12/7 SK텔레콤 카드 뉴스 'SK텔레콤, 4일 7만200원 마감…5거래일간 7.67% 올라'·'SK텔레콤 주가 12월 1주차 70,600원대 마감 변동성 확대'(호재로 떴다)): '5거래일간·주간·닷새째·상승률·…낮아·2시23분·1주차'도 시세 말 · 외국인·기관 매매만 전하는 제목은 맨 뒤 · 나쁜 말 뒤의 '확대'는 호재 아님", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  for (const k of ['PW_NUM', 'PW_WORD', 'PW_DATE', 'FLOW_MUST', 'FLOW_WORD']) assert.equal(appJs.match(new RegExp(`const ${k} = (/.+?/);`))[1], srcJs.match(new RegExp(`const ${k} = (/.+?/);`))[1], '화면 = 봇 ' + k);
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ priceOnly, weakTitle, pickReasonNews })`, {});
  // 새로 시세 안내 — 실제 제목(10/31~12/7 비건뉴스·중앙이코노미뉴스·톱스타뉴스·CBC뉴스) · 끝 둘은 지어낸 예('3일간'·'하락 전환')
  const PRICE = ['SK텔레콤, 4일 7만200원 마감…5거래일간 7.67% 올라', 'SK텔레콤 주가 12월 1주차 70,600원대 마감 변동성 확대', '두산에너빌리티 4일 9.51% 하락, 주간 12.76% 상승',
    'HD현대일렉트릭, 4일 52만8000원 마감…주간 26.16% 상승', '효성중공업 한 주간 25.70% 상승…종가 216만7000원', '한화솔루션 5거래일간 28.47% 상승', '한화에어로스페이스 닷새째 상승해 75만1000원 마감',
    'HD현대일렉트릭 59만2000원 마감…6거래일 연속 상승', '삼성전자 주간 9700원 올라…상승률 5.42%', '라온시큐어, 5거래일 상승 후 2일 9.19% 하락', 'LIG디펜스앤에어로스페이스, 오후 2시23분 6.94% 하락',
    '한미반도체 장중 18만6200원…오전 9시28분 18만200원', 'LG에너지솔루션 주가 주간 변동성 속 31만원대 안착', 'OCI홀딩스 장중 14만3300원…전 거래일 종가보다 9.2% 낮아',
    '삼성전기 주가 8.96% 급락…6거래일 상승 마감, 100만원선 이탈', '안랩 주가 10월 4주차 8만원대서 12만원대 급등', '삼성전자 3일간 5.2% 상승', '현대차 2.1% 하락 전환'];
  for (const t of PRICE) { assert.equal(src.priceOnly(t), true, '봇 시세: ' + t); assert.equal(f.priceOnly(t), true, '화면 시세: ' + t); }
  // 시세 아님 — 숫자가 없거나 시세 말 밖의 말이 섞이면
  for (const t of ['현대건설 주가 주간 상승분 반납 후 급락 마감', '효성중공업 사무기술직 노조, 내일부터 3일간 파업 돌입', 'SK텔레콤, 앤트로픽 상장 뒤 2거래일간 20% 급락',
    '삼성E&A 10%대 급락…호실적·대규모 자사주 취득에도 변동성 확대', '한화솔루션 4%대 하락…태양광 흑자전환 뒤 변동성 확대', '삼성전기 주가 5.74% 상승…코스피 5300선 회복',
    '나노신소재, 주간 순매수 281억원…심텍보다 38억원 앞서', '레인보우로보틱스, 외국인 순매수 439억원 코스닥 3위']) {
    assert.equal(src.priceOnly(t), false, '봇 시세 아님: ' + t); assert.equal(f.priceOnly(t), false, '화면 시세 아님: ' + t);
  }
  // 외국인·기관 매매만 전하는 제목 — 맨 뒤(약한 제목) · 실제 12/2~12/7 비건뉴스(끝은 지어낸 예 — '외국인/기관')
  const FLOW = ['대덕전자 기관 주간 460억원 순매수…5일 연속 매수 우위', '아이씨티케이 상한가 마감…외국인 26억대 순매도', '로보티즈, 외국인 순매수·기관 순매도 1위',
    '삼성E&A, 5거래일간 외국인 순매수·기관 순매도', '레인보우로보틱스, 외국인 순매수 439억원 코스닥 3위', '한화솔루션, 5거래일 외국인·기관 순매수 664억원',
    '[종목 브리핑] 심텍, 주간 외국인·기관 순매수 코스닥 2위', '심텍 외국인·기관 순매수 230억원 웃돌아…4거래일 상승', '[종목 브리핑] 안랩 장중 19만6600원…코스닥 외국인 순매수 4위',
    'HD현대중공업 3일 4.21% 상승 마감…외국인은 3거래일째 매도', 'OCI홀딩스 4.37% 상승 마감…기관 순매수 104억원대', '[종목 브리핑] 로보티즈 기관 3거래일 469억원 순매도',
    '[종목 브리핑] 두산에너빌리티 2일 외국인 53억·기관 94억 순매도', '삼성E&A 외국인 101억원 순매수…기관은 169억원 매도', '삼성E&A 기관 매도 상위 4위…1일 325억원 순매도',
    'SK텔레콤 외국인, 68억원 순매도 전환', '삼성전기, 외국인/기관 순매수 520억원'];
  for (const t of FLOW) { assert.equal(src.weakTitle(t), true, '봇 맨 뒤: ' + t); assert.equal(f.weakTitle(t), true, '화면 맨 뒤: ' + t); }
  for (const t of ['[특징주]현대건설, 외국인 순매수에 7.29% 오른 8만9,700원 마감', '삼성전자, 외국인 매수에 3% 상승', '나노신소재, 주간 순매수 281억원…심텍보다 38억원 앞서',
    '삼성전기 주가 5.74% 상승…코스피 5300선 회복', 'SK하이닉스, 외국인 순매수 1조…HBM 수주 기대']) {
    assert.equal(src.weakTitle(t), false, '봇 맨 뒤 아님: ' + t); assert.equal(f.weakTitle(t), false, '화면 맨 뒤 아님: ' + t);
  }
  // 이유 고르기 — 시세 안내는 빼고, 수급만 전하는 제목은 맨 뒤, 지난 날의 그런 제목은 오늘 이유 아님(138차)
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const day = '20261207', at = T('2026-12-07T10:20:00+09:00');
  const it = (title, ms = at) => ({ title, pubMs: ms, sentiment: src.tagSentiment(title) });
  const both = (list, pct) => {
    const a = src.pickReasonNews(list, pct, day, kst, []), b = f.pickReasonNews(list, pct, day, kst, []);
    assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음: ' + list.map((x) => x.title).join(' / '));
    return a?.title ?? null;
  };
  assert.equal(both([it(PRICE[0])], 4.06), null, '시세 안내는 이유 아님');
  assert.equal(both([it(FLOW[4], at + 600e3), it('레인보우로보틱스, 협동로봇 신제품 공개')], 4), '레인보우로보틱스, 협동로봇 신제품 공개', '수급만 전하는 제목은 맨 뒤');
  assert.equal(both([it(FLOW[7], T('2026-12-04T15:40:00+09:00'))], 3.4), null, '지난 날의 수급 제목은 오늘 이유 아님');
  // 태그 — 나쁜 말 뒤의 '확대'는 호재로 세지 않음(실제 제목 · '피해'·'…이 확대'·'매도세'는 지어낸 예) · '격차 확대'·'수주 확대'는 그대로
  for (const [t, label] of [['SK텔레콤 주가 12월 1주차 70,600원대 마감 변동성 확대', '중립'], ['최근 5거래일 SK텔레콤 주가 변동성 확대', '중립'], ['골드만삭스, 삼성전자 8일 주가 변동성 확대 전망', '중립'],
    ['휴림로봇 7150원…3분기 누적 영업손실 확대', '악재'], ['상선 마진 17.4% 지킨 한화오션…특수선 적자 확대는 숙제 (종합)', '악재'], ['[공매도 브리핑] 한미반도체 428억·60% 급증…기관 공매도 확대', '악재'],
    ['현대차 주가 기술적 분석: 약세 흐름이 지속되며 변동성과 하방 위험 확대', '악재'], ['삼성전자·SK하이닉스에 빚투 7조원 집중…증시 변동성 확대 우려', '악재'],
    ['LG에너지솔루션, 사이버 공격 피해 확대', '중립'], ['휴림로봇, 영업손실이 확대', '악재'], ['한화오션, 외국인 매도세 확대', '악재'],
    ['SK하이닉스, HBM 경쟁사와 격차 확대', '호재'], ['LS ELECTRIC, 북미 수주 확대', '호재'], ['"SK텔레콤, 배당 불확실성 확대…11월 이후 매수 권고"-하나', '호재']]) assert.equal(src.tagSentiment(t).label, label, '태그: ' + t);
});

await test("이유(161차 — 12/7 현대건설 +2~4%의 '왜 움직였나'·급등락 기록 이유가 하루 내내 '[주요사항] 투자판단관련주요경영사항'이었다): 이름만으론 무슨 일인지 모르는 공시는 그날 맞는 기사(약한 제목 아닌 것)가 있으면 그 기사 · 약한 제목뿐이거나 없으면 그 공시 · 기사가 시장 흐름에 밀리면 공시가 시장 흐름보다 먼저 · 같은 날 내용이 있는 공시 먼저 · 예전 기록도 기사가 생기면 바꿈(순위는 뉴스 아래·시장 흐름 위) · 봇·화면 같음", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  assert.equal(appJs.match(/const VAGUE_DISC_RE = (\/.+\/);/)[1], String(dartm.VAGUE_DISC_RE), '화면 = 봇');
  for (const [t, m] of [['투자판단관련주요경영사항', true], ['풍문또는보도에대한해명(미확정)', true], ['기타경영사항(자율공시)', true], ['기타시장안내', true], ['조회공시요구(현저한시황변동)', true],
    ['단일판매ㆍ공급계약체결', false], ['주요사항보고서(유상증자결정)', false], ['연결재무제표기준영업(잠정)실적(공정공시)', false], ['타법인주식및출자증권취득결정', false]]) assert.equal(dartm.VAGUE_DISC_RE.test(t), m, t);
  // 화면 '왜 움직였나'(whyOf · 이유 칸 whyCell)
  const fmt = appJs.slice(appJs.indexOf('function fmtPct('), appJs.indexOf('function dirClass('));
  const escFn = appJs.slice(appJs.indexOf('function esc('), appJs.indexOf('\n', appJs.indexOf('function esc(')));
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const kstYmd = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const today = kstYmd(Date.now());
  const ctx = { state: { analysis: {}, news: {}, disc: {} }, kstYmd };
  const f = vm.runInNewContext(fmt + '\n' + escFn + '\n' + block + '\n' + why + '; ({ whyOf, whyCell, vsMarket })', ctx);
  const q = (pct = 3.52) => ({ code: 'H', name: '현대건설', market: 'KR', exch: 'KOSPI', ok: true, changePct: pct, asOf: new Date().toISOString() });
  const VG = { key: true, date: today, tag: '주요사항', title: '투자판단관련주요경영사항' };
  const RUMOR = { key: true, date: today, tag: '해명', title: '풍문또는보도에대한해명(미확정)' };
  const DEAL = { key: true, date: today, tag: '계약', title: '단일판매ㆍ공급계약체결' };
  const MINOR = { key: true, date: today, tag: 'M&A', title: '[기재정정]타법인주식및출자증권취득결정' };
  const REAL = '현대건설, 1조 1000억원 규모 마천5구역 재개발사업 수주', FLOW = '현대건설 외국인·기관 순매수 230억원 웃돌아…4거래일 상승', PLAIN = '현대건설, 정기 임원 인사 발표';
  const VGT = '[주요사항] 투자판단관련주요경영사항';
  const set = (discs, ...titles) => { ctx.state.disc.H = { items: discs }; ctx.state.news.H = { items: titles.map((title, i) => ({ title, pubMs: Date.now() - (i + 1) * 600e3 })) }; };
  const w = (pct) => { const x = f.whyOf(q(pct)); return x && [x.src, x.text]; };
  set([VG], REAL);
  assert.deepEqual(w(), ['뉴스', REAL], '이름만으론 모르는 공시보다 그날 맞는 기사');
  assert.equal(f.whyOf(q()).alt.text, VGT, '고른 기사에 그 공시를 alt로');
  set([RUMOR], REAL);
  assert.deepEqual(w(), ['뉴스', REAL], "'[해명] 풍문또는보도에대한해명(미확정)'도");
  set([VG], FLOW);
  assert.deepEqual(w(), ['공시', VGT], '맞는 기사가 약한 제목(외국인·기관 매매만 — 160차)뿐이면 그 공시');
  set([VG]);
  assert.deepEqual(w(), ['공시', VGT], '기사가 없으면 그 공시');
  set([VG, DEAL], REAL);
  assert.deepEqual(w(), ['공시', '[계약] 단일판매ㆍ공급계약체결'], '같은 날 내용이 있는 공시가 먼저');
  set([MINOR, VG]);
  assert.deepEqual(w(), ['공시', VGT], '정정 공시보다는 이름만으론 모르는 공시');
  set([MINOR], FLOW);
  assert.deepEqual(w(), ['뉴스', FLOW], '정정 공시는 약한 제목 기사보다도 아래(23차 그대로)');
  // 시장 흐름(31차) — 기사가 시장 흐름에 밀리면 이름만으론 모르는 공시가 시장 흐름보다 먼저(봇과 같음)
  const idx = [{ symbol: '^KS11', changePct: 3 }];
  const cell = (pct = 2.5) => f.whyCell(q(pct), f.vsMarket(q(pct), idx));
  set([], PLAIN);
  assert.ok(cell().includes('코스피 +3.00% 흐름 — 종목만의 이유 기사 없음'), '공시가 없으면 시장 흐름(31차 그대로): ' + cell());
  set([VG], PLAIN);
  assert.ok(cell().includes(VGT) && !cell().includes('흐름 —'), '방향 모를 기사가 시장 흐름에 밀리면 그 공시: ' + cell());
  // 봇 급등락 기록(moves.json)
  await withDartKey(async () => {
    const list = { v: 2, kr: [['005930', '삼성전자', 'KOSPI', 1], ['000660', 'SK하이닉스', 'KOSPI', 2]], us: [['AAPL', '애플', 'Apple Inc.', 'NASDAQ', 1]], meta: {} };
    const item = (t, i) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/${i}</link><pubDate>${new Date(Date.now() - (i + 1) * 600e3).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item>`;
    const newsOf = (...tails) => (m, u) => text(`<?xml version="1.0"?><rss><channel>${tails.map((t, i) => item(queryName(u) + t, i)).join('')}</channel></rss>`);
    const VAGUE = ['20261015000999', '투자판단관련주요경영사항'], DEALR = ['20261015000321', '단일판매ㆍ공급계약체결'], MINORR = ['20261015001000', '[기재정정]타법인주식및출자증권취득결정'];
    const base = { gemini: () => text('upstream error', 500), krAt: NOW_KR, idxPct: -1.2, dartRows: { '00126380': [VAGUE] } };
    const mv = async (opts, old) => {
      const r = workspace();
      writeData(r, 'stocklist.json', list);
      if (old) writeData(r, 'moves.json', { '005930': [{ d: '20261015', p: 4, ...old }] });
      await pipeline(r, { ...base, ...opts });
      const x = read(r, 'moves.json')['005930'][0];
      return [x.s, x.r];
    };
    const DISC = ['disc', VGT], NEWS = ['news', '삼성전자, 5조원 규모 재건축 본계약 체결'];
    assert.deepEqual(await mv({ news: newsOf(', 5조원 규모 재건축 본계약 체결') }), NEWS, '그날 맞는 기사');
    assert.deepEqual(await mv({ news: newsOf(' 외국인·기관 순매수 230억원 웃돌아…4거래일 상승') }), DISC, '약한 제목뿐이면 그 공시');
    assert.deepEqual(await mv({ news: newsOf() }), DISC, '기사가 없으면 그 공시');
    assert.deepEqual(await mv({ idxPct: 3.5, news: newsOf(', 정기 임원 인사 발표') }), DISC, '방향 모를 기사가 시장 흐름(코스피 +3.50%)에 밀리면 시장 흐름보다 그 공시');
    assert.deepEqual(await mv({ idxPct: 3.5, news: newsOf(', 정기 임원 인사 발표'), dartRows: {} }), ['mkt', '코스피 +3.50% 흐름 — 종목만의 이유 기사 없음'], '공시가 없으면 시장 흐름(32차 그대로)');
    assert.deepEqual(await mv({ news: newsOf(', 5조원 규모 재건축 본계약 체결'), dartRows: { '00126380': [VAGUE, DEALR] } }), ['disc', '[계약] 단일판매ㆍ공급계약체결'], '같은 날 내용이 있는 공시가 먼저');
    assert.deepEqual(await mv({ news: newsOf(), dartRows: { '00126380': [MINORR, VAGUE] } }), DISC, '정정 공시보다는 이름만으론 모르는 공시');
    // 예전 기록 — 이름만으론 모르는 공시 이유는 뉴스 아래(그날 맞는 기사가 생기면 바꿈)·시장 흐름 위(공시 목록에서 빠져도 시장 흐름으로 안 바꿈) · 예전 기사 이유는 그 공시로 안 바꿈
    const OLD = { r: VGT, s: 'disc' };
    assert.deepEqual(await mv({ news: newsOf(', 5조원 규모 재건축 본계약 체결'), dartRows: {} }, OLD), NEWS, '예전 공시 이유 → 그날 맞는 기사');
    assert.deepEqual(await mv({ idxPct: 3.5, news: newsOf(), dartRows: {} }, OLD), DISC, '예전 공시 이유는 시장 흐름으로 안 바꿈');
    assert.deepEqual(await mv({ news: newsOf() }, { r: NEWS[1], s: 'news' }), NEWS, '예전 기사 이유는 그 공시로 안 바꿈');
  });
});
await test("지수 핵심 기사(162차 — 12/8 09:29 코스피 5,222 '오늘의 핵심'에 TradingView가 01:19로 다시 올린 '…코스피, 장중 5580 돌파 '새 역사''·12/7 17:05 '…약보합 마감'이, 09:20 코스닥 AI 핵심 근거에 12/7 'AI 투심 위축 속 코스피 5220선 마감…'이 있었다): 장중엔 오늘 개장 전에 나온 국내 '…마감' 기사는 빼고(미국 장 마감 기사는 그대로) · 제목 속 지수 수준이 모두 지금 지수·전날 종가 ±5% 밖이면 뺌 · 봇이 지수별 띠를 넘김", async () => {
  // 수준 띠 — 지금 지수·전날 종가(등락으로 셈) ±5%
  const band = src.levelBand(5222.55, -0.03);
  assert.ok(band[0] > 4961 && band[0] < 4962 && band[1] > 5485 && band[1] < 5486, String(band));
  assert.equal(src.levelBand(0, 1), null, '지수 값이 없으면 띠 없음');
  const bands = { 코스피: band, 코스닥: src.levelBand(698, -1.31) };
  // 수준이 모두 띠 밖 — 11/16~12/8 되짚기 실제 제목 + 지어낸 것
  for (const t of ["삼전·하이닉스 쌍끌이…코스피, 장중 5580 돌파 '새 역사'", '’9000피’ 때 팔린 ELS, 내달부터 만기…코스피 42% 급락에 긴장 By EBN', "\"코스피 3900선까지 급락할 수도…의무공개매수제도 '원점 재검토' 필요\"",
    '코스피 5% 급락한 날 나온 ‘7000 전망’··· 자문사 CEO 3명 중 2명 예상', '내일 증시 ‘블랙먼데이’ 오나…삼성·하이닉스 해외 추정가 급락, 코스피 4500선 위협', '인공지능 투자 불확실성과 미국 금리 인상, 코스피 4,200선 위기',
    '[AI 대전환의 명암] ③ 코스피 9000 끌어올렸다 반토막 ‘거품일까 혁명일까’', '코스닥 1000 시대 열릴까'])
    assert.equal(src.levelOff(t, bands), true, '벗어남: ' + t);
  // 그대로 — 띠 안 수준·수준 아닌 숫자(단위·날짜·더 긴 숫자·다른 지수 이름 없음)·둘 중 하나라도 띠 안
  for (const t of ['엔비디아 급락에 삼전닉스도 ‘파란불’…코스피 장중 5100선 후퇴', 'AI 투심 위축 속 코스피 5220선 마감…코스닥도 0.58% 하락', '[속보] 코스피, 美 반도체주 약세에 2.11% 하락 출발...장중 낙폭 만회 시도',
    '코스피 5,222.55(-0.03%) 마감', '코스닥 700선 붕괴', '코스피, 외국인 3,200억 순매수에 5300선 회복', '코스피 외국인 3,200억 순매도…기관은 매수', '[1201마감체크] 코스피, 외국인 매수에 4거래일 연속 상승... 코스닥은 하락',
    '코스피200 선물 강세', '코스닥150 지수 하락', '코스피, 2026년 마지막 거래일 약보합', 'YEST(코스닥:122640)를 주목해야 할 이유는 다음과 같습니다.', 'S&P 500, 7,222선 마감…나스닥도 하락',
    '코스피 장중 5580 돌파·코스닥 700선', '“어제는 5100, 오늘은 5580”…코스피 급등',
    '코스닥 반등의 ‘복병’ 된 CB…주가 급락에 불어난 잠재 매물 [투자360]', '[1208 장중시황] 코스닥, 외국인 매도에 하락', '【1208 장중】 코스닥, 외국인 매도에 약세'])
    assert.equal(src.levelOff(t, bands), false, '그대로: ' + t);
  assert.equal(src.levelOff("삼전·하이닉스 쌍끌이…코스피, 장중 5580 돌파 '새 역사'", null), false, '띠가 없으면 안 봄');
  assert.equal(src.levelOff('코스피 5%대 급락, 하루 만에 5000선 반납한 이유는? 엔비디아發 반도체 충격', { 코스피: src.levelBand(4697.51, -6.16) }), false, '전날 종가(5,006) 쪽 수준은 그날 기사(11/25)');
  // 지난 장 국내 마감 기사 — 오늘 개장(12/8 09:00) 전에 나온 '…마감'
  const openMs = src.krOpenAt(T('2026-12-08T09:29:00+09:00'));
  const h = (title, at) => ({ title, pubMs: T(at) });
  for (const x of [h('코스피, 장중 등락 거듭 약보합 마감…코스닥도 소폭 하락', '2026-12-07T17:05:00+09:00'), h('AI 투심 위축 속 코스피 5220선 마감…코스닥도 0.58% 하락', '2026-12-07T15:40:00+09:00'),
    h('[환율마감] 강달러에 증시 급락까지 겹쳤는데… 원/달러 환율이 오히려 하락한 이유는?', '2026-12-07T15:50:00+09:00'), h('[11.26(목) 한국장 마감] 동반 상승 (코스피 +0.29%, 코스닥 +0.78%)', '2026-12-07T16:00:00+09:00')])
    assert.equal(src.pastCloseHead(x, openMs), true, '지난 장 마감: ' + x.title);
  for (const x of [h('뉴욕증시, 테슬라·엔비디아 급락에 3대 지수 모두 하락 마감…나스닥 1.49%↓', '2026-12-08T08:28:00+09:00'), h('반도체주 반등에 나스닥 상승, 11월은 하락 마감', '2026-12-08T06:30:00+09:00'),
    h('[속보] 코스피, 美 반도체주 약세에 2.11% 하락 출발...장중 낙폭 만회 시도', '2026-12-08T09:05:00+09:00'), h('코스피 장중 등락…오전 장 마감 앞두고 약세', '2026-12-08T11:50:00+09:00'),
    h("삼전·하이닉스 쌍끌이…코스피, 장중 5580 돌파 '새 역사'", '2026-12-08T01:19:00+09:00')])
    assert.equal(src.pastCloseHead(x, openMs), false, '그대로: ' + x.title);
  // getIndexReason — 장중엔 둘 다 빼고(다른 지수 기사도), 띠가 없으면 수준은 안 봄, 장 밖엔 마감 기사 그대로
  src.resetState(); src.setAiBudget(null);
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const now = T('2026-12-08T09:29:00+09:00');
  const items = [h('엔비디아 급락에 삼전닉스도 ‘파란불’…코스피 장중 5100선 후퇴', '2026-12-08T09:18:00+09:00'), h('[속보] 코스피, 美 반도체주 약세에 2.11% 하락 출발...장중 낙폭 만회 시도', '2026-12-08T09:05:00+09:00'),
    h("삼전·하이닉스 쌍끌이…코스피, 장중 5580 돌파 '새 역사'", '2026-12-08T01:19:00+09:00'), h('코스피, 장중 등락 거듭 약보합 마감…코스닥도 소폭 하락', '2026-12-07T17:05:00+09:00'),
    h('뉴욕증시, 테슬라·엔비디아 급락에 3대 지수 모두 하락 마감…나스닥 1.49%↓', '2026-12-08T08:28:00+09:00')];
  const titles = (r) => r.headlines.map((x) => x.title);
  assert.deepEqual(titles(await src.getIndexReason('코스피', -0.03, null, now, true, { items, bands })), [items[0].title, items[1].title, items[4].title], '장중');
  assert.equal((await src.getIndexReason('코스피', -0.03, null, now, true, { items })).headlines.length, 4, '띠가 없으면 지난 장 마감 기사만 뺌');
  const r3 = titles(await src.getIndexReason('코스피', -0.03, null, T('2026-12-08T16:30:00+09:00'), false, { items, bands }));
  assert.ok(r3.includes(items[3].title) && !r3.includes(items[2].title), '장 밖엔 마감 기사 그대로 · 수준 벗어난 기사는 뺌: ' + r3.join(' / '));
  const peer = [h('코스닥 1000선 돌파 새 역사', '2026-12-08T01:30:00+09:00'), h('코스닥, 외국인 매도에 690선 후퇴', '2026-12-08T09:20:00+09:00')];
  const r4 = titles(await src.getIndexReason('코스피', -1.5, null, now, true, { items: items.slice(0, 2), peer, bands }));
  assert.ok(r4.includes(peer[1].title) && !r4.includes(peer[0].title), '다른 지수 기사도 같은 규칙: ' + r4.join(' / '));
  // 봇(fetch.mjs) — 지수별 띠를 넘김: 코스피 2,600(-1.2%, 전날 2,631)에 '…3200선 돌파'는 빼고 '…2750선에서 밀려'·'…2600선 후퇴'는 그대로 · 장중이라 지난 장 마감 기사도 뺌
  const idxItem = (t, ms) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/${encodeURIComponent(t)}</link><pubDate>${new Date(ms).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item>`;
  const idxNews = (m, u) => (!/코스피|코스닥/.test(decodeURIComponent(u)) ? text(rss('', queryName(u)))
    : text(`<?xml version="1.0"?><rss><channel>${idxItem('코스피, 외국인 매도에 2600선 후퇴', NOW_KR - 10 * MIN)}${idxItem("코스피, 장중 3200선 돌파 '새 역사'", NOW_KR - 20 * MIN)}${idxItem('코스피, 2750선에서 밀려 하락 출발', NOW_KR - 150 * MIN)}${idxItem('코스피, 기관 매수에 약보합 마감', NOW_KR - 20 * 3600e3)}</channel></rss>`));
  const root = workspace(), realNow = Date.now;
  let heads;
  try {
    Date.now = () => NOW_KR; // 구글 뉴스 '최근 2일' 거름도 그 시각으로(150차 시험과 같음)
    await pipeline(root, { news: idxNews, krAt: NOW_KR });
    heads = read(root, 'market.json').briefs.find((b) => b.key === 'KOSPI').reason.headlines.map((x) => x.title);
  } finally { Date.now = realNow; }
  assert.deepEqual(heads, ['코스피, 외국인 매도에 2600선 후퇴', '코스피, 2750선에서 밀려 하락 출발'], heads.join(' / '));
});
await test("이유에서 뺄 글(163차, 봇·화면 같음 — 12/8 LIG D&A -6.21%의 이유가 '[개장 전 주요 공시]롯데렌탈·코오롱티슈진·배럴·LIG D&A 등', 심텍 -2.74%가 12/7 18:35 '07일, 기관 코스닥에서 …', HD현대일렉트릭 -5.22%가 12/7 08:32 '…10종목 오늘 공매도 금지'): 공시 모음은 뺌 · 'DD일, …' 자동 수급은 그 날짜가 거래일일 때만(약한 글) · 주간 수급 꼭지는 약한 글 · 거래일 전 '오늘·금일' 기사는 이유·AI 입력에서 뺌(큰 소식 되짚기엔 안 씀) · 스포츠 더함", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  for (const k of ['DISC_ROUNDUP_RE', 'TODAY_WORD_RE', 'SPEC_RE', 'SPORTS_RE', 'PAST_MOVE_RE', 'otherDayLead']) assert.equal(appJs.match(new RegExp(`const ${k} = (.+);`))[1], srcJs.match(new RegExp(`const ${k} = (.+);`))[1], '화면 = 봇 ' + k);
  // 공시 모음 — 10/20~12/8 뉴스 제목 18,166건 중 27건(모두 여러 회사의 공시를 늘어놓은 것) · 회사 하나의 공시 기사·끝의 '급등'·다른 꼭지는 아님
  for (const t of ['[개장 전 주요 공시]롯데렌탈·코오롱티슈진·배럴·LIG D&A 등', '[주요공시] 삼성전자, SK하이닉스, 삼성이앤에이, 인화정공, 진도, 미래아이앤지 외',
    "[공시] CJ ENM·휴림로봇 '공매도 금지', 대한광통신·썸에이지 '투자경고' 등...52건", '[전일 주요공시] SK하이닉스ㆍLG화학ㆍ현대건설ㆍ삼성전기 등', '[전날 주요공시] 삼성전자·기아·삼성전기 등'])
    assert.equal(src.DISC_ROUNDUP_RE.test(t), true, t);
  for (const t of ['[공시] 삼성E&A, 삼성전자 기흥 골조공사 계약', '[공시]HD현대중공업, 1조원 규모 LNG선 수주', '[공시] 삼성전자, 자사주 소각 등', '[공시 Pick] 삼성E&A, 3분기 호실적·자사주 소각 결정에 주가 15% 급등',
    '롯데렌탈·코오롱티슈진·배럴·LIG D&A 등 [개장 전 주요 공시]', '[단독] 삼성전자·SK하이닉스·LG전자, 美 관세 대응 협의체 구성 등'])
    assert.equal(src.DISC_ROUNDUP_RE.test(t), false, t);
  // 거래일 전 기사 제목의 '오늘·금일' — '오늘날'은 아님 · 지난 시세 말(PAST_MOVE_RE)엔 안 넣음: 큰 소식 되짚기에서 개장 전 '…오늘 3분기 실적 발표'가 빠지지 않게
  for (const [t, m] of [['HD현대일렉트릭·카카오페이 등 10종목 오늘 공매도 금지', true], ['삼성전자 주가, 오늘 왜 급락했나?', true], ['금일 상한가 종목', true], ['오늘날 반도체 산업의 위상', false], ['HD현대일렉트릭, 美 변압기 수주', false]])
    assert.equal(src.TODAY_WORD_RE.test(t), m, t);
  assert.equal(src.PAST_MOVE_RE.test('SK하이닉스, 오늘 3분기 실적·주주환원 발표'), false, '지난 시세 말은 그대로');
  assert.equal(src.themeRecap('SK하이닉스, 오늘 3분기 실적·주주환원 발표', [{ code: '000660', name: 'SK하이닉스' }]), false, '큰 소식 되짚기 아님');
  // 이유 고르기(pickReasonNews) — 봇·화면 같음
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews, weakTitle })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const day = '20261208';
  const it = (title, iso) => ({ title, pubMs: T(iso), sentiment: src.tagSentiment(title) });
  const both = (list, pct, names = []) => {
    const a = src.pickReasonNews(list, pct, day, kst, names), b = f.pickReasonNews(list, pct, day, kst, names);
    assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음: ' + list.map((x) => x.title).join(' / '));
    return a?.title ?? null;
  };
  const HDX = 'HD현대일렉트릭·카카오페이 등 10종목 오늘 공매도 금지', HDT = 'HD현대일렉트릭, 오늘 블록딜 물량에 급락';
  assert.equal(both([it(HDX, '2026-12-07T08:32:00+09:00')], -5.22, ['HD현대일렉트릭']), null, '거래일 전 오늘 기사는 이유 아님');
  assert.equal(both([it(HDT, '2026-12-07T08:32:00+09:00')], -5.22, ['HD현대일렉트릭']), null, '거래일 전 오늘 기사는 이유 아님(내림 말이 있어도)');
  assert.equal(both([it(HDT, '2026-12-08T08:32:00+09:00')], -5.22, ['HD현대일렉트릭']), HDT, '그날 나온 오늘 기사는 그대로');
  assert.equal(both([it(HDX, '2026-12-08T08:32:00+09:00')], -5.22, ['HD현대일렉트릭']), null, '공매도 금지 안내는 그날 것이어도 내린 날 이유 아님(173차)');
  const F7 = '07일, 기관 코스닥에서 주성엔지니어링(-5.89%), 심텍(-5.87%) 등 순매도', F8 = '08일, 기관 코스닥에서 심텍(-3.02%), 주성엔지니어링(-2.11%) 등 순매도';
  assert.equal(both([it(F7, '2026-12-07T18:35:00+09:00')], -2.74, ['심텍']), null, '지난 날 자동 수급');
  assert.equal(both([it(F7, '2026-12-08T00:20:00+09:00')], -2.74, ['심텍']), null, '날짜가 거래일과 다름(그날 새벽에 나온 07일 기사)');
  assert.equal(both([it(F8, '2026-12-08T18:35:00+09:00')], -3.02, ['심텍']), F8, '날짜가 거래일이면 그대로(약한 글이라 다른 원인이 없을 때만)');
  const REAL = '심텍, 4분기 실적 눈높이 하향에 약세';
  assert.equal(both([it(F8, '2026-12-08T18:35:00+09:00'), it(REAL, '2026-12-08T10:00:00+09:00')], -3.02, ['심텍']), REAL, '원인 기사 먼저');
  const NC = '12일 美 소비자물가 발표 앞두고 심텍 등 반도체 기판주 약세';
  assert.equal(both([it(NC, '2026-12-08T10:00:00+09:00')], -3.02, ['심텍']), NC, "'DD일 …'(쉼표 없음)은 날짜로 시작하는 기사 아님");
  const LIG = '[개장 전 주요 공시]롯데렌탈·코오롱티슈진·배럴·LIG D&A 등';
  assert.equal(both([it(LIG, '2026-12-08T08:25:00+09:00')], -6.21, ['LIG D&A']), null, '공시 모음은 이유 아님');
  const ONE = '[공시] 삼성E&A, 삼성전자 기흥 골조공사 계약';
  assert.equal(both([it(ONE, '2026-12-08T08:25:00+09:00')], 3.1, ['삼성E&A']), ONE, '회사 하나의 공시 기사는 그대로');
  // 약한 글 — 날짜로 시작하는 자동 수급·주간 수급 꼭지('주가'로 잘못 쓴 것 포함)
  for (const t of [F7, '[주간 코스닥 기관] 로봇주 팔았다…', '[주가 코스닥 외국인] 로보티즈·레인보우로보틱스 집중 매수', '삼성전자 1위 [주간 코스닥 순매수- 2026년 11월30일~12월4일]']) {
    assert.equal(src.weakTitle(t), true, t); assert.equal(f.weakTitle(t), true, '화면 ' + t);
  }
  for (const t of ['07일, 삼성전자 HBM4 공급 계약', '주간 외국인 순매수 1위 삼성전자, HBM 공급 확대', NC]) { assert.equal(src.weakTitle(t), false, t); assert.equal(f.weakTitle(t), false, '화면 ' + t); }
  // 스포츠 — 해외 축구 경기 결과·라인업·리그 이름·예능 '신인감독 김연경' 직관 경기 · '축구장 10배'·'직관적'·'경기 둔화'·'경기도'는 아님
  for (const t of ['루체른 대 파두츠 경기 결과', '신인감독 김연경 원더독스 직관 경기', '프리미어리그 선발 라인업 발표', '챔피언스리그 16강 대진', '세리에 A 개막전', '토트넘 경기일정', '분데스리가 득점 순위', '라리가 엘클라시코', '슈퍼리그 개막'])
    assert.equal(src.SPORTS_RE.test(t), true, t);
  for (const t of ['축구장 10배 규모 데이터센터', '직관적인 UI로 승부', '경기 둔화 우려에 코스피 하락', '경기 부양책 기대', '경기도 일정 조율']) assert.equal(src.SPORTS_RE.test(t), false, t);
  // AI 입력 — 거래일 전 '오늘' 기사는 종합분석에 넘기지 않음 · 그날 '오늘' 기사·'오늘' 없는 지난 기사는 그대로
  src.resetState(); src.setAiBudget(null);
  NET.routes = routes(); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const quote = { ok: true, code: '267260', market: 'KR', name: 'HD현대일렉트릭', price: 700000, changePct: -5.22, high: 740000, low: 695000, asOf: '2026-12-08T10:30:00+09:00' };
  const items = [it('HD현대일렉트릭, 오늘 美 변압기 공장 증설 발표', '2026-12-08T09:10:00+09:00'), it(HDX, '2026-12-07T08:32:00+09:00'), it('HD현대일렉트릭, 북미 변압기 수주 2조 돌파', '2026-12-07T15:00:00+09:00')];
  await src.aiStockAnalysis({ quote, news: { ok: true, items }, flow: null, history: null, disclosures: null, schedule: [], now: T('2026-12-08T10:31:00+09:00') });
  const body = NET.bodies.find((b, i) => isGemini(NET.calls[i])) || '';
  assert.ok(body.includes('오늘 美 변압기 공장 증설') && body.includes('북미 변압기 수주 2조'), '그날 오늘 기사·오늘 없는 지난 기사는 넘김: ' + body.slice(0, 700));
  assert.ok(!body.includes('10종목 오늘 공매도 금지'), '거래일 전 오늘 기사는 뺌');
});
await test("기사 아닌 페이지·물음 꼬리(164차 — 12/7 플러그파워 -4.53%의 급등락 기록 이유가 야후 옵션 시세 페이지 'PLUG Dec 2026 1.500 put (PLUG261231P00001500) Interactive Stock Chart - Yahoo Finance', LG생활건강 +2.05%가 토스 쇼핑 '…명절 선물세트, 쇼핑백 포함, 9세트'): 시세·토큰 주식·옵션·토론방 페이지와 쇼핑 상품 목록은 받을 때 뺌 · 물음표 뒤에 꼭지 꼬리가 붙은 제목도 약한 글(봇·화면 같음)", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  assert.equal(appJs.match(/const SPEC_RE = (.+);/)[1], srcJs.match(/const SPEC_RE = (.+);/)[1], '화면 = 봇 SPEC_RE');
  // 기사 아닌 페이지 — 10/20~12/8 뉴스 제목 18,166건 중 55건(모두 기사 아님)
  for (const t of ['PLUG Dec 2026 1.500 put (PLUG261231P00001500) Interactive Stock Chart - Yahoo Finance', 'Apple Inc. (AAPL19.BK) interactive stock chart', 'PLUG 261120 1.00C (PLUG261120C1000)',
    'MSFT,KLAC,YUM,AAPL,MGM,MA,QCOM,V,CAKE,AMT,FE | stock prices | quote comparison', 'SPCX Stock Quote Price and Forecast',
    'Apple Tokenized Stock (Robinhood) price today, AAPL to USD live price, marketcap and chart', 'Microsoft (Ondo Tokenized Stock) Price: MSFTON/USD Live Price Chart, Market Cap & News Today',
    'ChangXin Memory Technologies (Derivatives) Price (CXMT/USD) Today | Live Price, Market Cap & Chart', 'Super Micro Computer Stock Price: SMCI Stock Chart, Market Cap & News Today',
    'SpaceX (SPCX) Stock Live Price, Chart & News', 'TSMC Tokenized Stock (Robinhood) Price ()', 'MSFT to SGD: Microsoft (Securitize Tokenized Stock) Price in Singapore Dollar',
    'TSLA 261111 297.50P (TSLA261111P297500) Stock Options Chain | Quotes & News', 'Apple(AAPL) Stock Options Chain | Quotes & News', 'TSM 261120 560.00C (TSM261120C560000) Stock Community & Discussion',
    'Plug Power Inc. (PLUG.SW) Stock Forum & Discussion - Yahoo Finance', 'Amazon (AMZN) Stock Forum and Discussion', 'Amazon.com, Inc. | AMZN Stock Price & Real-time Quotes', 'Tesla Inc (TSLA) stock price, chart and posts'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), true, '페이지: ' + t);
  // 옵션·토큰 주식·차트를 다룬 기사는 그대로
  for (const t of ['Amazon options chain signals 8% earnings swing as huge call wall looms (AMZN:NASDAQ)', 'Microsoft earnings: Options traders bet on $555 calls while stacking $460 puts (MSFT:NASDAQ)',
    'Robinhood launches tokenized stocks for EU customers', 'This Nvidia chart shows why the AI compute shortage remains acute', 'Nvidia Rebounds but Its Stock Chart Is Looking Really Ugly',
    'Mizuho Issues Positive Forecast for Amazon.com (NASDAQ:AMZN) Stock Price', 'Apple stock may move 3.6% on earnings release, options show', 'Nvidia stock: live price updates as earnings near'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), false, '기사: ' + t);
  // 쇼핑 상품 목록 — 끝이 ', 9세트'·', 2개입'처럼 수량이거나 '쇼핑백 포함' · 가운데 ', 3개 사업부'·'선물세트 120종'은 아님
  for (const t of ['LG생활건강 유럽트레블 뉴월드에디션 명절 선물세트, 쇼핑백 포함, 9세트', '아모레퍼시픽 설화수 윤조에센스 세트, 2개입', 'CJ제일제당 비비고 왕교자, 1.05kg, 2개입', '아모레퍼시픽 설화수 명절 선물세트 (쇼핑백 포함)'])
    assert.equal(src.SPAM_RE.test(t), true, '쇼핑: ' + t);
  for (const t of ['LG생활건강, 설 선물세트 120종 출시', 'CJ제일제당, 3개 사업부 통합…식품 경쟁력 강화', '삼성전자, 갤럭시 신제품 3종 공개…AI 기능 강화', '아모레퍼시픽 3분기 영업익 32% 증가'])
    assert.equal(src.SPAM_RE.test(t), false, '기사: ' + t);
  // 물음표 뒤 꼬리 — 약한 글(봇·화면 같음) · 가운데서 묻고 원인을 잇는 제목·물음표 없는 꼭지 꼬리는 그대로
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ weakTitle, pickReasonNews, priceOnly })`, {});
  // 비건뉴스 자동 시세·수급 기사 꼴 — '전일보다'·'43억8000만원'·'1조2000억원'·매매 글의 '대금'(봇·화면 같음) · 다른 말이 섞이거나 매매 말이 없으면 아님
  for (const [t, p, w] of [['샌즈랩 8110원 마감…전일보다 12.48% 상승', true, false], ['삼성전자 25만3000원 마감…거래대금 1조2000억원', true, false], ['로보티즈 기관 1만6503주 순매도…대금 43억8000만원', false, true],
    ['샌즈랩, 전일보다 12% 상승…AI 보안 수요 기대', false, false], ['로보티즈, 휴머노이드 부품 대금 43억원 수령', false, false]]) {
    assert.equal(src.priceOnly(t), p, '시세 안내: ' + t); assert.equal(f.priceOnly(t), p, '화면 시세 안내: ' + t);
    assert.equal(src.weakTitle(t), w, '약한 글: ' + t); assert.equal(f.weakTitle(t), w, '화면 약한 글: ' + t);
  }
  for (const t of ['“141만원이 400만원 된다고?”…SK하이닉스, 지금이 기회?[종목e슈]', '고점 대비 64% 폭락, 현대차 주가 반등 조건은? [뉴스Q]', 'Will Nvidia Come Unglued? (NVDA)',
    'Tesla earnings preview: Fireworks or the calm before the SpaceX merger? (TSLA:NASDAQ)', '외국인 1.1조 차익 실현! 빠져나간 자금이 이틀 연속 몰린 의외의 업종은? (12.04)', '현대차, 판매량 11% 감소에도 이익은 증가…실적 방어의 비결은?(2026년_2Q)',
    'Is Nvidia Stock a Buy After Its Latest Pullback? (Hint: The Valuation Says Yes)']) {
    assert.equal(src.weakTitle(t), true, t); assert.equal(f.weakTitle(t), true, '화면 ' + t);
  }
  for (const t of ['Why Is Super Micro Stock Up Today? Shares Jump 8% as Supermicro Unveils New AI Servers (SMCI)', '삼성전자, 3분기 영업익 12조…시장 예상 웃돌아 [종목+]']) {
    assert.equal(src.weakTitle(t), false, t); assert.equal(f.weakTitle(t), false, '화면 ' + t);
  }
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const day = '20261202', at = T('2026-12-02T11:40:00+09:00');
  const it = (title) => ({ title, pubMs: at, sentiment: src.tagSentiment(title) });
  const Q = '고점 대비 64% 폭락, 현대차 주가…기아와 엇갈린 美 판매량, 반등 조건은? [뉴스큐]', CAUSE = '현대차, 11월 美 판매량 12% 감소…관세 부담에 약세';
  assert.equal(src.pickReasonNews([it(Q), it(CAUSE)], -2.3, day, kst, ['현대차'])?.title, CAUSE, '원인 기사 먼저(봇)');
  assert.equal(f.pickReasonNews([it(Q), it(CAUSE)], -2.3, day, kst, ['현대차'])?.title, CAUSE, '원인 기사 먼저(화면)');
  // 봇 — 받을 때 뺀다(뉴스 칸·AI 입력·이유 모두)
  const item = (t, i) => '<item><title>' + t + ' - 테스트일보</title><link>https://news.example.com/p164-' + i + '</link><pubDate>' + RSS_PUB + '</pubDate><source url="https://news.example.com">테스트일보</source></item>';
  const feed = (ts) => text('<?xml version="1.0"?><rss><channel>' + ts.map(item).join('') + '</channel></rss>');
  const root = workspace();
  await pipeline(root, { news: (m, u) => {
    const q = new URL(u).searchParams.get('q');
    if (/AAPL/.test(q)) return feed(['Apple Inc. (AAPL19.BK) interactive stock chart', 'Apple Tokenized Stock (Robinhood) price today, AAPL to USD live price, marketcap and chart',
      'AAPL 261123 320.00C (AAPL261123C320000) Stock Options Chain | Quotes & News', 'Apple (AAPL) Stock Forum and Discussion', 'Apple (AAPL) wins EU approval for new chip plant', 'AAPL shares rise on iPhone demand', 'Apple AAPL supplier deal expands']);
    if (/삼성전자/.test(q)) return feed(['삼성전자 비스포크 큐커 멀티 명절 선물세트, 쇼핑백 포함, 1세트', '삼성전자, 평택 새 공장 착공', '삼성전자 노조 임금 협상 타결']);
    return text(rss('', queryName(u)));
  } });
  const titles = (code) => (read(root, 'news.json')[code]?.items || []).map((x) => x.title);
  assert.deepEqual(titles('AAPL').filter((t) => /chart|Tokenized|Options Chain|Forum/i.test(t)), [], '페이지 뺌: ' + titles('AAPL').join(' / '));
  assert.ok(titles('AAPL').includes('Apple (AAPL) wins EU approval for new chip plant'), '기사는 그대로: ' + titles('AAPL').join(' / '));
  assert.ok(!titles('005930').some((t) => /쇼핑백/.test(t)) && titles('005930').includes('삼성전자, 평택 새 공장 착공'), '쇼핑 상품 목록 뺌: ' + titles('005930').join(' / '));
});
await test("시세 말뿐인 [특징주]·[속보](165차 — 12/8 안랩 -2.70%의 급등락 기록·'왜 움직였나' 이유가 그날 [특징주]라 맨 앞에 뜬 '[특징주] 안랩, 18만 원대 초반으로 하락세 지속', 휴림로봇은 '[속보] 휴림로봇 주가 장초반부터 급등세…VI 발동까지'): 시세 말 더함('초반으로·장초반부터·발동까지·껑충·육박·누적…'·'...'·'4.49프로') · 꼬리표가 붙으면 숫자가 없어도 시세 안내(봇·화면 같음)", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  for (const k of ['PW_WORD', 'PW_TAG_RE', 'coreTitle']) assert.equal(appJs.match(new RegExp(`const ${k} = (.+);`))[1], srcJs.match(new RegExp(`const ${k} = (.+);`))[1], '화면 = 봇 ' + k);
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews, weakTitle, priceOnly })`, {});
  const po = (t, want, why) => { assert.equal(src.priceOnly(t), want, why + ': ' + t); assert.equal(f.priceOnly(t), want, '화면 ' + why + ': ' + t); };
  // 새로 시세 안내가 되는 꼴 — 10/20~12/8 뉴스 제목 18,166건 중 37건(모두 자동 시세 기사) · 14차 '아님' 목록에 있던 '[특징주] SK텔레콤, 뚜렷한 공시 없이 장중 소폭 하락세'도
  // 여기로 옮김(103차 '[특징주] 삼성전기, 뚜렷한 공시 없이 장중 8%대 하락세'(시세 안내)와 같은 말 — 숫자만 없음)
  for (const t of ['[특징주] 안랩, 18만 원대 초반으로 하락세 지속', '[속보] 휴림로봇 주가 장초반부터 급등세…VI 발동까지', '[특징주] 삼성전기, 장 초반 상한가…',
    '[특징주] SK텔레콤, 뚜렷한 공시 없이 장중 소폭 하락세 : 기업주식정보', '[특징주] SK하이닉스 주가, 8%대 급등... 120만원 돌파', '효성중공업 주가, 12월 3일 장중 2,211,000원 4.49프로 상승',
    '드림시큐리티 주가, 12월 3일 애프터마켓 3,495원 26.17프로 상승', '삼성전기 장중 강보합…거래대금 5000억원 육박', '휴림로봇 주가 5%대 껑충…2거래일 하락 후 반등', 'HD현대일렉트릭 5거래일 연속 상승…누적 28.72%',
    '[특징주] 현대차, 27만 원대서 1.46% 상승세', '[특징주] 파수AI, 14.91% 오르며 9,790원에 거래 중', '두산에너빌리티 주가 0.1% 상승…애프터마켓서 5만원선 회복', '삼성전자, 시가총액 1000조원 붕괴',
    'HD현대중공업 주가 최근 5거래일 하락 속 30만원대 마감', '[특징주] 현대차, 장중 약세 나타내며 27만3000원선 기록 : 기업주식정보', 'OCI홀딩스 19만9900원…2.01% 조정, 장중 변동폭 확대',
    'HD현대중공업 24만2000원…장중 한때 24만원 아래', '두산에너빌리티 4만1350원…장중 고가에 100원 차', '삼성전자 장중 20만원 넘어…오후엔 19만5350원', '삼성전기 주가 5%대 상승…장중 103만원선 넘어서',
    '휴림로봇 3% 도약…7000원선 안착', '두산에너빌리티 주가 장 초반부터 껑충…5만원선 회복'])
    po(t, true, '시세 안내');
  // 다른 말이 섞이거나(원인·업종) 꼬리표 없이 숫자도 없으면 아님 · 소수점 없는 '17프로'는 '%' 아님
  for (const t of ['삼전닉스 주가 하락', '삼성전자 장중 강세', '삼성전자 107조 실적에도 주가 4.13% 급락', '한화에어로스페이스 73만5000원…방산주 숨 고르기', '[속보] 삼성전기 VI 발동에 4만7000원선 돌파',
    '[특징주] 휴림로봇, 로봇 수주 기대에 상한가', '[특징주] 삼성전자, 외국인 매수에 장중 강세', '[특징주] SK하이닉스, HBM 공급 확대 기대에 8%대 급등... 120만원 돌파', '아이폰 17프로 3% 상승'])
    po(t, false, '시세 안내 아님');
  // 이유 고르기 — 그날 [특징주]라도 시세 말뿐이면 이유 아님(원인 기사가 이유, 없으면 비움)
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const day = '20261208', at = T('2026-12-08T11:05:00+09:00');
  const it = (title) => ({ title, pubMs: at, sentiment: src.tagSentiment(title) });
  const both = (list, pct, names) => {
    const a = src.pickReasonNews(list, pct, day, kst, names), b = f.pickReasonNews(list, pct, day, kst, names);
    assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음: ' + list.map((x) => x.title).join(' / '));
    return a?.title ?? null;
  };
  const PRICE = '[특징주] 안랩, 18만 원대 초반으로 하락세 지속', CAUSE = '안랩, 양자 보안 테마 차익 매물에 약세';
  assert.equal(both([it(PRICE), it(CAUSE)], -2.7, ['안랩']), CAUSE, '원인 기사가 이유');
  assert.equal(both([it(PRICE)], -2.7, ['안랩']), null, '시세 말뿐인 [특징주]는 이유 아님');
  assert.equal(both([it('[속보] 휴림로봇 주가 장초반부터 급등세…VI 발동까지')], 2.5, ['휴림로봇']), null, '시세 말뿐인 [속보]는 이유 아님');
  // 매매 말뿐인 꼬리표 기사는 숫자가 없어도 약한 글
  assert.equal(src.weakTitle('[특징주] 삼성전자, 외국인 순매수 지속'), true, '매매 말뿐(봇)'); assert.equal(f.weakTitle('[특징주] 삼성전자, 외국인 순매수 지속'), true, '매매 말뿐(화면)');
});
await test("기사 아닌 것·공지 꼭지(166차 — 12/8 미국 뉴스 칸에 비즈니스 인사이더 시세 페이지 'Amazon.Com Inc (AMZN) Stock Price and Data'가 3건 떴다): 그 시세 페이지와 '[인사]·[부고]·[게시판]' 공지는 받을 때 뺌 · '[내가샀다]' 투자 손익담은 칼럼 꼭지(봇·화면 같음)", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  assert.equal(appJs.match(/const SPEC_RE = (.+);/)[1], srcJs.match(/const SPEC_RE = (.+);/)[1], '화면 = 봇 SPEC_RE');
  // 비즈니스 인사이더 시세 페이지 — 10/20~12/8 뉴스 제목 18,166건 중 5건 · 끝이 아니면('… stock price and data center demand …') 기사
  for (const t of ['Amazon.Com Inc (AMZN) Stock Price and Data', 'Super Micro Computer, Inc. Common Stock (SMCI) Stock Price and Data', 'Tesla, Inc. Common Stock (TSLA) Stock Price and Data', 'Nvidia Corp (NVDA) Stock Price and Data'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), true, '페이지: ' + t);
  for (const t of ['Nvidia stock price and data center demand: what analysts expect next', 'Microsoft stock: price and data show cloud growth holding up'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), false, '기사: ' + t);
  // 맨 앞이 '[인사]·[부고]·[게시판]'인 공지 — 같은 기간 18건 · '[인사이트]'·가운데 '임원 인사'는 기사
  for (const t of ['[인사] 삼성전자 DS 상무', '[인사]삼성SDI', "[인사] '현장 성과주의' 앞세운 삼성E&A…부사장 3명·상무 6명 리더십 보강", '[부고] 김기인(안랩 부사장)씨 장인상',
    '[게시판] 현대커머셜·HD건설기계, 120개월 초장기 할부 프로그램', '[ 인사 ] SK텔레콤'])
    assert.equal(src.SPAM_RE.test(t), true, '공지: ' + t);
  for (const t of ['[인사이트] 삼성전자, HBM4 공급 확대로 반등 노린다', '삼성전자, 연말 임원 인사 단행…DS부문 세대교체', 'SK하이닉스, 협력사 게시판 통해 금융 지원 안내', '[인사 태풍] 삼성전자 사장단 절반 교체'])
    assert.equal(src.SPAM_RE.test(t), false, '기사: ' + t);
  // '[내가샀다]' 투자 손익담 — 약한 글(봇·화면 같음)
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ weakTitle })`, {});
  for (const t of ['하이닉스 물린 서동주 “-50% 넘어”…존 리 “50% 할인” [내가샀다]', '17만원대 삼성전자…‘4만전자’ 경고 나온 이유 [내가 샀다]']) {
    assert.equal(src.weakTitle(t), true, t); assert.equal(f.weakTitle(t), true, '화면 ' + t);
  }
  for (const t of ['내가 산 HBM 장비주…한미반도체, 마이크론 수주에 8% 급등', '삼성전자, 4분기 영업익 20조…시장 예상 웃돌아']) {
    assert.equal(src.weakTitle(t), false, t); assert.equal(f.weakTitle(t), false, '화면 ' + t);
  }
  // 봇 — 받을 때 뺀다(뉴스 칸·AI 입력·이유 모두)
  const item = (t, i) => '<item><title>' + t + ' - 테스트일보</title><link>https://news.example.com/p166-' + i + '</link><pubDate>' + RSS_PUB + '</pubDate><source url="https://news.example.com">테스트일보</source></item>';
  const feed = (ts) => text('<?xml version="1.0"?><rss><channel>' + ts.map(item).join('') + '</channel></rss>');
  const root = workspace();
  await pipeline(root, { news: (m, u) => {
    const q = new URL(u).searchParams.get('q');
    if (/AAPL/.test(q)) return feed(['Apple Inc. (AAPL) Stock Price and Data', 'Apple (AAPL) wins EU approval for new chip plant', 'AAPL shares rise on iPhone demand', 'Apple AAPL supplier deal expands']);
    if (/삼성전자/.test(q)) return feed(['[인사] 삼성전자 DS 상무', '[부고] 홍길동(삼성전자 부사장)씨 부친상', '삼성전자, 평택 새 공장 착공', '삼성전자 노조 임금 협상 타결']);
    return text(rss('', queryName(u)));
  } });
  const titles = (code) => (read(root, 'news.json')[code]?.items || []).map((x) => x.title);
  assert.ok(!titles('AAPL').some((t) => /Stock Price and Data/.test(t)) && titles('AAPL').includes('Apple (AAPL) wins EU approval for new chip plant'), '시세 페이지 뺌: ' + titles('AAPL').join(' / '));
  assert.ok(!titles('005930').some((t) => /^\[(?:인사|부고)\]/.test(t)) && titles('005930').includes('삼성전자, 평택 새 공장 착공'), '공지 뺌: ' + titles('005930').join(' / '));
});
await test("시상·ESG 평가·상생경영 홍보(167차 — 12/8 대덕전자 +2.44%의 급등락 기록 이유가 '[종목 브리핑] 대덕전자, ESG 우수기업 100 첫 진입', 12/4 효성중공업 -9.86%가 '효성티앤씨, 10억달러 수출의 탑…효성중공업 김정현 전무 석탑산업훈장'이었다): 이유·AI 입력에서 뺌(봇·화면 같음) · 티커 괄호 뒤 'Stock Chart·Stock Price Today'·'| PLUG.USD' 시세 페이지는 받을 때 뺌", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  assert.equal(appJs.match(/const PROMO_RE = (\/.+\/);/)[1], String(src.PROMO_RE), '화면 = 봇 PROMO_RE');
  assert.equal(appJs.match(/const CSR_RE = (.+);/)[1], srcJs.match(/const CSR_RE = (.+);/)[1], '화면 = 봇 CSR_RE');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const day = '20261208', at = T('2026-12-08T10:20:00+09:00');
  const it = (title) => ({ title, pubMs: at, sentiment: src.tagSentiment(title) });
  const both = (list, pct) => {
    const a = src.pickReasonNews(list, pct, day, kst, []), b = f.pickReasonNews(list, pct, day, kst, []);
    assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음: ' + list.map((x) => x.title).join(' / '));
    return a?.title ?? null;
  };
  // ESG 평가 꼴(PROMO_RE — 그런 평가를 원인으로 쓴 AI 진단도 버림) · 실제 제목(10/20~12/8 — 끝 하나는 지어낸 '최우수')
  const ESG = ['[종목 브리핑] 대덕전자, ESG 우수기업 100 첫 진입', '이사회 독립성 높인 OCI홀딩스, ESG 종합 A 획득', 'OCI홀딩스·OCI, 한국ESG기준원 평가서 나란히 A등급',
    '삼성SDI 울산사업장, 폐수 재이용률 90%…녹색경영 대상', '삼성SDI, 울산사업장 온실가스 年 5,000톤 감축…녹색경영 우수기업 대상', 'LG에너지솔루션 국무총리 표창…ESG 성과 인정',
    '[ESG] 한화에어로스페이스, 육군 백마부대에 위문금 전달...50년 인연 이어가', '[ESG 경영] 롯데장학재단 청년기업가대상 시상·교보교육대상 개최·LIG D&A 참전용사 방문 外',
    '[2026 대한민국 지속가능경영 소통대상] LG생활건강, 국회 산자중기위원장상 수상…ESG 공급망 구축 성과', 'OCI홀딩스, ESG 최우수 기업 선정'];
  const CAUSE = '대덕전자, 엔비디아向 패키지 기판 공급 계약';
  for (const t of ESG) {
    assert.equal(src.PROMO_RE.test(t), true, 'ESG 평가: ' + t);
    assert.equal(both([it(t)], 2.44), null, '오른 날 이유 아님: ' + t);
    assert.equal(both([it(t)], -3), null, '내린 날 이유 아님: ' + t);
    assert.equal(both([it(t), it(CAUSE)], 2.44), CAUSE, '다른 기사가 있으면 그것: ' + t);
  }
  assert.equal(src.PROMO_RE.test('ESG 우수기업 선정 기대감에 상승'), true, '그런 평가를 원인으로 쓴 AI 진단은 버림');
  // 표창·훈장·'수출의 탑'·상생경영(상생기업) 홍보(CSR_RE — 시상·사회공헌과 같음) · 실제 제목
  const AWARD = ['보은군, 한화에어로스페이스 등 우수 납세기업 표창', '한미반도체 김병석 상무, HBM 장비 기술개발 공로로 은탑산업훈장', '홍태민 한화오션 연구위원, 동탑산업훈장 수여',
    '효성티앤씨, 10억달러 수출의 탑…효성중공업 김정현 전무 석탑산업훈장', "HD현대중공업 100억달러'수출의 탑'", '삼성전자, 사상 첫 2000억 달러 수출의 탑…SK하이닉스 700억 달러',
    '안랩, 무역의 날 ‘2천만 불 수출의 탑’·‘특별탑’ 2관왕', 'LIG D&A, 협력사 31곳에 응급·건강관리 장비 지원…상생경영 강화', 'LIG D&A, 협력사 안전·건강 관리 지원…“상생 경영 강화”',
    'LG생활건강, 국민이 뽑은 ‘올해의 상생기업’', '[상생경영] HD현대중공업, 크리스마스 불빛에 나눔의 온기 더한다'];
  const CAUSE2 = '효성중공업, 美 빅테크와 765kV 변압기 공급 계약';
  for (const t of AWARD) {
    assert.equal(both([it(t)], 3), null, '오른 날 이유 아님: ' + t);
    assert.equal(both([it(t)], -9.86), null, '내린 날 이유 아님: ' + t);
    assert.equal(both([it(t), it(CAUSE2)], 3), CAUSE2, '다른 기사가 있으면 그것: ' + t);
  }
  // 그대로 — 지수 정기변경 편입·우선협상대상자 선정·'상생형 로봇'·'지역상생 해법'('상생 모범 … 원청교섭 난항'은 171차부터 노사 기사라 이유 아님 — 상생경영 홍보로 빠지는 것은 아님은 아래)
  for (const [t, pct] of [['정기변경 앞둔 코스피200·코스닥150…대덕전자·대한광통신 편입 주목', 2.44], ['현대건설, 1조7167억원 규모 철산주공13단지 재건축 우선협상대상자 선정', 3],
    ['LG전자, ‘상생형 로봇 데이터팩토리’ 개소…2030년까지 6만 시간 데이터 구축', 3], ['거제시의회·한화오션, 지역상생 해법 찾는다', 3]]) {
    assert.equal(src.PROMO_RE.test(t), false, 'ESG 평가 아님: ' + t);
    assert.equal(both([it(t)], pct), t, '이유 후보 그대로: ' + t);
  }
  const sang = "'상생 모범' 한화오션의 역설…하청 원청교섭 난항";
  assert.equal(src.PROMO_RE.test(sang), false, 'ESG 평가 아님: ' + sang);
  assert.ok(src.laborNews(sang), '171차부터 노사 기사(원청교섭): ' + sang);
  assert.equal(both([it("'상생 모범' 한화오션의 역설")], -3), "'상생 모범' 한화오션의 역설", "'상생 모범'은 상생경영 홍보 아님(노사 말을 뺀 꼴)");
  // 시세 페이지(봇이 받을 때 뺌) — 10/20~12/8 제목 18,166건 중 13건 · 괄호 티커가 없거나 끝이 아니면 기사
  for (const t of ['Tesla (TSLA) Stock Chart', 'Microsoft (MSFT) Stock Chart', 'Plug Power Inc (PLUG) Stock Price Today: $1.22', 'Apple (AAPL) Stock Price Today',
    'Tesla, Inc. (TSLA) Stock Price Today: $345.82', 'YieldMax AMZN Option Income Strategy ETF (AMZY) Stock Price Today: $10', 'Plug Power Inc. Research & Ratings | PLUG.USD',
    'Plug Power Inc. Financials | PLUG.USD', 'Microsoft Stock Price Today | MSFT Live Chart & News'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), true, '페이지: ' + t);
  for (const t of ['TSM stock price today: TSMC rises to $375.86', "SpaceX stock price today: Why are Elon Musk's Space Exploration Technologies Corp shares down?",
    'Microsoft stock price today: MSFT tests $478.29 support', 'Nvidia (NVDA) stock chart flashes buy signal as AI demand holds', 'Plug Power (PLUG) stock price today slips 4% as cash burn worries return'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), false, '기사: ' + t);
});
await test("이유(168차): 내린 날엔 연구 성과 홍보('…규명'·'기전 확인'·'가능성 제시·열었다'·'연구 성과'·'세계 최초'·'시각화'·'국제학술지 게재'·맨 앞 '회사·OO대,'·'OO대와 연구')도 이유로 안 씀(봇·화면 같음 — 12/8 LG생활건강 -2.01%) · '진상·원인 규명'·'회복 확인'·대학이 아닌 '…대'는 그대로 · '반등 가능성'은 연구 홍보 아님(172차부터 내린 날엔 전망 글이라 빠짐)", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  assert.equal(appJs.match(/const PR_RE = (\/.+\/);/)[1], srcJs.match(/const PR_RE = (\/.+\/);/)[1], '화면 = 봇 PR_RE');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const day = '20261208', at = T('2026-12-08T11:20:00+09:00');
  const it = (title) => ({ title, pubMs: at, sentiment: src.tagSentiment(title) });
  const both = (list, pct) => {
    const a = src.pickReasonNews(list, pct, day, kst, ['LG생활건강']), b = f.pickReasonNews(list, pct, day, kst, ['LG생활건강']);
    assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음: ' + list.map((x) => x.title).join(' / '));
    return a?.title ?? null;
  };
  // 실제 제목 — 12/8 LG생활건강 뉴스 8건(모두 한양대 공동 연구 보도자료)과 10/20~12/7 연구·'세계 최초' 홍보
  const REAL = ['LG생활건강, 유산균 엑소좀의 피부 세포 회복 기전 확인…역노화 가능성 제시', 'LG생활건강, 유산균 엑소좀으로 피부세포 회복 규명', 'LG생활건강·한양대, 자외선에 손상된 피부 세포의 구조 회복 확인',
    'LG생활건강·한양대, 유산균 유래 엑소좀으로 ‘노화 세포 회복 과정’ 규명', 'LG생활건강, 유산균 엑소좀 활용 피부 세포 구조 회복 과정 세계 최초 시각화', 'LG생활건강, 유산균으로 손상된 피부 세포 회복 가능성 열었다',
    "LG생활건강, '엑소좀' 활용해 자외선 노출 피부 회복 과정 규명", 'LG생활건강, 피부 세포 노화 연구 성과..한양대와 회복 과정 규명', 'LG생활건강, 유산균 엑소좀 활용한 피부 세포 회복 원리 규명…국제학술지 게재',
    'LG생활건강·한양대, 유산균 유래 엑소좀으로 피부 세포 회복 가능성 확인', 'HD건설기계, 수소엔진 ‘EURO 6’ 기준 통과 ‘세계 최초’… 내년 초 ‘양산’', "한화오션 건조 세계 최초 '돛' 단 LNG선 상업운항 돌입",
    'LG전자, 세계 최초 IPMX 내장 사이니지 공개'];
  // 홍보 말 하나씩만 든 꼴(실제 제목을 줄인 것 · 맨 끝 둘은 맨 앞 '회사·OO대,'와 'OO대와 연구')
  const ONE = ['LG생활건강, 유산균 엑소좀의 피부 세포 회복 기전 확인', 'LG생활건강, 유산균 엑소좀으로 역노화 가능성 제시', 'LG생활건강, 피부 세포 노화 연구 성과 발표',
    'LG생활건강, 피부 세포 구조 회복 과정 첫 시각화', 'LG생활건강, 피부 세포 회복 원리 국제학술지 게재', 'LG전자, 美 밴더빌트대와 연구협력'];
  const CAUSE = 'LG생활건강, 중국 면세 채널 매출 감소';
  for (const t of [...REAL, ...ONE]) {
    assert.equal(src.tagSentiment(t).tone, 'neutral', '방향 말 없는 연구 홍보: ' + t);
    assert.equal(both([it(t)], -2.01), null, '내린 날엔 이유 아님: ' + t);
    assert.equal(both([it(t)], 2.01), t, '오른 날은 그대로: ' + t);
    assert.equal(both([it(t), it(CAUSE)], -2.01), CAUSE, '다른 기사가 있으면 그것: ' + t);
  }
  // 그대로 — 조사('진상·원인 규명')·분석('수익성 회복 확인 필요')·대학이 아닌 '…대'(세대·현대) · 실제 제목 둘(체코 원전 '진상 규명'은 '논란'이 붙어 145차부터 그대로)
  for (const t of ['한수원 진상 규명 청문회 열려', '한화오션, 화재 원인 규명 착수', '교보證 “한화솔루션, 3분기 실적 쇼크…태양광 수익성 회복 확인 필요”',
    '신세대·구세대, 반도체 업황 점검', '기아·현대, 美 관세 대응 점검', '삼성전자, 신세대와 연구 문화 점검', '체코 원전 시공사 교체 논란에 ’현대건설 유력설’ 급부상…국회 청문회서 한수원 진상 규명'])
    assert.equal(both([it(t)], -2.01), t, '이유 후보 그대로: ' + t);
  // 전망('반등 가능성')은 연구 홍보가 아님 — 172차부터 오르내림 말 없는 전망 반등 글이라 내린 날엔 빠지고, 오른 날 홀로면 그대로
  const g = vm.runInNewContext(`${block}; ({ prNews })`, {});
  assert.equal(g.prNews('삼성전자 반등 가능성 주목'), false, "'반등 가능성'은 연구 홍보 아님");
  assert.equal(src.outlookNews('삼성전자 반등 가능성 주목'), true, '172차 전망 반등 글');
  assert.equal(both([it('삼성전자 반등 가능성 주목')], 2.01), '삼성전자 반등 가능성 주목', '오른 날 홀로면 그대로');
});

await test('큰 소식 호재·악재(169차, 12/8 사용자 요청 — \'큰 소식 보면 좋은 소식인지 나쁜 소식인지 모르겠다\', 시안 A): AI가 묶을 때 같은 호출에서 호재·악재·엇갈림도 고름 · 이름·요약의 낱말 어조와 반대면 안 붙임 · AI가 안 줬거나 다른 말이면 낱말 어조로(중립이면 없음) · 지난 큰 소식은 정리한 이름·요약 낱말로 채우고 AI가 정한 것(\'\' 포함)은 그대로 · 화면은 소식 이름 앞에 카드 뉴스와 같은 칸(호재 빨강·악재 파랑·엇갈림 회색)', async () => {
  src.resetState(); src.setAiBudget(null);
  // ① 판정 — 12/8 13:05 실제 큰 소식 이름
  const tone = src.themeTone;
  assert.equal(tone('악재', '테슬라-스페이스X 합병 무산', ''), 'neg', '낱말은 합병·무산 1:1 중립 — AI대로');
  assert.equal(tone('호재', 'LG에너지솔루션 생산시설 정상화', ''), 'pos', '낱말 없음 — AI대로');
  assert.equal(tone('엇갈림', '엔비디아, 슈퍼 마이크로 컴퓨터 일부 거래 중단', ''), 'mixed');
  assert.equal(tone('악재', '삼성전자·SK하이닉스 목표주가 하향', '메모리 가격 정점 근접 우려로 번스타인이 삼성전자와 SK하이닉스의 목표주가를 하향 조정했습니다'), 'neg', '같은 방향');
  assert.equal(tone('호재', '삼성전자·SK하이닉스 목표주가 하향', ''), '', 'AI 호재인데 낱말은 악재(목표주가 하향) — 안 붙임');
  assert.equal(tone('악재', '한화오션, 초대형 원유운반선 2척 수주', ''), '', 'AI 악재인데 낱말은 호재(수주) — 안 붙임');
  assert.equal(tone('엇갈림', '삼성전자 목표주가 하향', ''), 'mixed', '엇갈림은 낱말과 상관없이');
  assert.equal(tone(' 호재 ', 'LG에너지솔루션 생산시설 정상화', ''), 'pos', '앞뒤 빈칸');
  // AI가 안 줬거나 다른 말 — 이름·요약 낱말로, 낱말로도 모르면 없음
  assert.equal(tone(undefined, '삼성전자·SK하이닉스 목표주가 하향', ''), 'neg');
  assert.equal(tone(null, '한화오션, 초대형 원유운반선 2척 수주', ''), 'pos');
  assert.equal(tone('', 'LG에너지솔루션 생산시설 정상화', ''), '', '낱말로 모르면 없음');
  assert.equal(tone('중립', 'LG에너지솔루션 새 소식', '대형 수주 계약 체결'), 'pos', '모르는 말은 안 준 것 — 요약 낱말까지 봄');
  assert.equal(tone('positive', 'LG에너지솔루션 생산시설 정상화', ''), '', '영어·다른 말은 안 받음');
  // ② AI — 같은 호출에서 함께(지시·JSON 칸) · 받은 판단을 낱말과 맞춰 봄 · themes.json에도
  const now = T('2026-12-08T13:05:00+09:00');
  const h = (t, codes, names, hAgo) => ({ t, codes, names, ms: now - hAgo * 3600e3, link: 'https://news.example.com/' + encodeURIComponent(t), src: '테스트' });
  const heads = [h('테슬라 10% 폭락에 합병 무산까지…LG에너지솔루션·삼성SDI도 부담', ['TSLA', '373220', '006400'], ['테슬라', 'LG에너지솔루션', '삼성SDI'], 5),
    h('LG에너지솔루션, 생산 재개에 장중 32만원대 회복', ['373220'], ['LG에너지솔루션'], 1), h('번스타인, 삼성전자·SK하이닉스 목표가 하향', ['005930', '000660'], ['삼성전자', 'SK하이닉스'], 2),
    h('삼성SDI, 전고체 배터리 시제품 공개', ['006400'], ['삼성SDI'], 3)];
  const reply = (o) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] });
  NET.routes = routes({ gemini: reply({ items: [{ title: '테슬라-스페이스X 합병 무산', summary: '', tone: '악재', refs: [1] }, { title: 'LG에너지솔루션 생산시설 정상화', summary: '', tone: '호재', refs: [2] },
    { title: '삼성전자·SK하이닉스 목표주가 하향', summary: '', tone: '호재', refs: [3] }, { title: '삼성SDI 전고체 배터리 시제품 공개', summary: '', refs: [4] }] }) });
  NET.calls = []; NET.bodies = []; NET.blocked = [];
  const got = await src.aiThemes(heads, now);
  const prompt = JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text;
  assert.ok(prompt.includes("좋으면 '호재', 나쁘면 '악재', 종목마다 다르거나 좋고 나쁜 면이 함께 있으면 '엇갈림'") && prompt.includes('"tone":"호재·악재·엇갈림 중 하나"'), '같은 호출에서 함께 고르게');
  assert.equal(NET.calls.filter((u) => isGemini(u)).length, 1, 'AI 호출은 그대로 한 번');
  assert.deepEqual(got.items.map((x) => [x.title, x.tone]), [['테슬라-스페이스X 합병 무산', 'neg'], ['LG에너지솔루션 생산시설 정상화', 'pos'], ['삼성전자·SK하이닉스 목표주가 하향', ''], ['삼성SDI 전고체 배터리 시제품 공개', '']],
    'AI대로 · 낱말과 반대면 안 붙임 · AI가 안 줬고 낱말로도 모르면 없음');
  assert.equal(JSON.parse(JSON.stringify(src.themeOut(got.items[0], heads))).tone, 'neg', 'themes.json에도');
  // ③ 봇 — 묶을 때가 아닌 회차의 지난 큰 소식: 없던 호재·악재는 정리한 이름·요약 낱말로 채움(주가 움직임 요약은 비운 뒤) · AI가 정한 것(''·안 붙임 포함)은 그대로
  const r = workspace(), t1 = T('2026-12-08T13:35:00+09:00');
  writeData(r, 'themes.json', { at: t1 - 30 * MIN, model: 'm', items: [
    { title: '삼성전자·SK하이닉스 목표주가 하향', summary: '', codes: ['005930'], refs: [] },
    { title: 'LG에너지솔루션 생산시설 정상화', summary: '생산 재개 소식에 주가가 강세를 보였습니다', codes: ['373220'], refs: [] },
    { title: '한화오션, 초대형 원유운반선 2척 수주', summary: '', tone: '', codes: ['042660'], refs: [] },
    { title: '테슬라-스페이스X 합병 무산', summary: '', tone: 'neg', codes: ['TSLA'], refs: [] }] });
  NET.calls = []; NET.bodies = [];
  await pipeline(r, {}, t1, { refreshAll: false, themes: true });
  assert.equal(NET.bodies.filter((b, i) => isGemini(NET.calls[i]) && b.includes("'큰 소식'")).length, 0, '묶을 때가 아님(30분 전)');
  assert.deepEqual(read(r, 'themes.json').items.map((x) => [x.title, x.summary, x.tone]), [['삼성전자·SK하이닉스 목표주가 하향', '', 'neg'], ['LG에너지솔루션 생산시설 정상화', '', ''],
    ['한화오션, 초대형 원유운반선 2척 수주', '', ''], ['테슬라-스페이스X 합병 무산', '', 'neg']], '낱말로 채움(요약의 강세는 주가 말이라 비운 뒤 — 호재 아님) · AI가 정한 것은 그대로');
  // ④ 화면 — 소식 이름 앞에 카드 뉴스와 같은 칸 · 없거나 모르는 값이면 칸 없음
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const links = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const clock = appJs.slice(appJs.indexOf('function marketClock('), appJs.indexOf('\n', appJs.indexOf('const krHours = ')) + 1);
  const block = appJs.slice(appJs.indexOf('const THEME_STALE_MS'), appJs.indexOf('function renderBoard('));
  const ctx = { state: { data: { quotes: [{ code: '005930', name: '삼성전자' }], closed: {} } }, location: { href: 'https://example.com/' }, URL };
  const g = vm.runInNewContext(`${top}\n${links}\n${clock}\n${block}; ({ themesHtml })`, ctx);
  const it = (title, tn) => ({ title, summary: '', ...(tn === undefined ? {} : { tone: tn }), codes: ['005930'], refs: [{ t: title + ' 기사', link: 'https://news.example.com/x', src: '테스트', ms: t1 - 3600e3 }] });
  const html = g.themesHtml({ at: t1 - 1800e3, items: [it('가 소식', 'pos'), it('나 소식', 'neg'), it('다 소식', 'mixed'), it('라 소식', ''), it('마 소식'), it('바 소식', 'constructor'), it('사 소식', '<b>x</b>')] }, t1);
  const tag = (name) => { const m = html.match(new RegExp(`<div class="th-title">(?:<span class="tag (\\w+) th-tone"[^>]*>([^<]+)</span>)?${name}</div>`)); return m ? [m[1] || '', m[2] || ''] : null; };
  assert.deepEqual(tag('가 소식'), ['pos', '호재'], html);
  assert.deepEqual(tag('나 소식'), ['neg', '악재']);
  assert.deepEqual(tag('다 소식'), ['neutral', '엇갈림'], '엇갈림은 회색(카드 뉴스 중립 칸)');
  for (const k of ['라 소식', '마 소식', '바 소식', '사 소식']) assert.deepEqual(tag(k), ['', ''], k + ' — 없거나 모르는 값이면 칸 없음');
  assert.ok(!html.includes('<b>x</b>'), '모르는 값은 그대로 쓰지 않음');
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8'), help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(css.includes('.th-title .th-tone { display: inline-block; margin: 0 6px 0 0; vertical-align: 1px; }'), '이름 앞 글줄 안에');
  assert.ok(help.includes('소식 이름 앞의 <b>호재·악재·엇갈림</b>은 AI가 묶을 때 함께 판단한 것'), '도움말');
});
await test("내림 말 '밀렸다'(170차, 봇·화면 — 12/8 HD현대중공업 +3.08%의 급등락 기록 이유가 12/7 'HD현대중공업 수주는 넘치는데…주가는 27만원대로 밀렸다'였다): '밀려·밀린'처럼 '밀렸'도 내림 · 앞에 '안'이 붙으면 아님 · 오른 날엔 그 지난 기사 대신 그날 블룸버그 기사 · 가격과 함께인 '…원대로 밀렸다'는 지난 시세 말이라 내린 날에도 다음 날 이유 아님", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  assert.equal(appJs.match(/const DOWN_RE = (\/.+\/);/)[1], srcJs.match(/const DOWN_RE = (\/.+\/);/)[1], '화면 = 봇 DOWN_RE');
  const s0 = appJs.indexOf('function nameDir(');
  const g = vm.runInNewContext(appJs.slice(appJs.indexOf('const UP_RE = '), s0) + appJs.slice(s0, appJs.indexOf('\n}', s0) + 2) + '; ({ nameDir })', {});
  const dir = (t) => { const b = src.nameDir(t, []); assert.equal(g.nameDir(t, []), b, '화면 = 봇: ' + t); return b; };
  // 10/20~12/8 제목 중 '밀렸' 든 것 셋(실제) + 꼴 하나
  for (const t of ['HD현대중공업 수주는 넘치는데…주가는 27만원대로 밀렸다', '“110만원대까지 밀렸는데 290만원 그대로”…JP모건·씨티가 다르게 본 SK하이닉스', '삼성전자, 장중 10만원선 밀렸다'])
    assert.equal(dir(t), -1, '내림: ' + t);
  assert.equal(dir('[ETF 열전] 하이닉스 2배 ETF에 안 밀렸다…전력설비 ETF 25%↑'), 1, "'안 밀렸다'는 내림 아님 — ↑만");
  assert.equal(dir('전력설비 ETF, 하이닉스 2배 ETF에 안밀렸다'), 0, "붙여 쓴 '안밀렸다'도 아님");
  // 지난 시세 말 — 가격과 함께인 '밀려·밀린·밀렸'(10/20~12/8 제목 중 새로 걸리는 5건은 실제, 마지막은 꼴 — '5만 원'처럼 띄어 쓴 가격·'밀린')
  assert.equal(appJs.match(/const PAST_MOVE_RE = (\/.+\/i);/)[1], String(src.PAST_MOVE_RE), '화면 = 봇 PAST_MOVE_RE');
  for (const t of ['방산업체 지정 취소 검토에 ‘급락’…LIG D&A 43만원대로 밀려', '한미반도체 18만원으로 밀려…HBM 장비 수요와 수주 흐름 주목', "삼성전기, 급락에 80만원선까지 밀려…반등 여부 '촉각'",
    '“110만원대까지 밀렸는데 290만원 그대로”…JP모건·씨티가 다르게 본 SK하이닉스', 'HD현대중공업 수주는 넘치는데…주가는 27만원대로 밀렸다', '가나 5만 원대로 밀린 주가, 반등 열쇠는'])
    assert.ok(src.PAST_MOVE_RE.test(t), '지난 시세 말: ' + t);
  for (const t of ['가나 매출 100억원으로 밀려', '가나 시총 3조원까지 밀렸다', '가나 주문 밀려들어', '가나, 경쟁사에 밀린 점유율'])
    assert.ok(!src.PAST_MOVE_RE.test(t), '지난 시세 말 아님(억·조 단위 금액·가격 없는 밀려): ' + t);
  // 이유 고르기 — 12/8 HD현대중공업 +3.08%(그날 실제 뉴스 7건 · 시각도 실제)
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews })`, {});
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title, at) => ({ title, pubMs: T(at + '+09:00'), sentiment: src.tagSentiment(title) });
  const list = [it('HD현대중공업, 블룸버그 50대 기업…조선사 중 유일', '2026-12-08T11:05:00'), it('“삼성전자 다음은 HD현대중공업”…블룸버그의 선택, 주가도 오를까 [이슈+]', '2026-12-08T10:51:00'),
    it("HD현대중공업, 블룸버그 '내년 주목할 50대 기업'…韓 기업 유일", '2026-12-08T09:41:00'), it('HD현대중공업 25만2500원 약세…3분기 영업이익 8917억원', '2026-12-07T14:40:00'),
    it('조선주 혼조…HD한국조선해양 상승·HD현대중공업 하락, 향후 주가 흐름은?', '2026-12-07T14:27:00'), it('HD현대중공업 수주는 넘치는데…주가는 27만원대로 밀렸다', '2026-12-07T10:16:00'),
    it('[코스피 현미경 분석] HD현대중공업, AIDC 발전엔진 수주로 주가 기지개?', '2026-12-07T08:50:00')];
  const a = src.pickReasonNews(list, 3.08, '20261208', kst, ['HD현대중공업']), b = f.pickReasonNews(list, 3.08, '20261208', kst, ['HD현대중공업']);
  assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음');
  assert.equal(a?.title, 'HD현대중공업, 블룸버그 50대 기업…조선사 중 유일', "오른 날 — '주가는 27만원대로 밀렸다'(지난 기사)는 반대 방향이라 이유 아님");
  // 내린 날 — 지난 날 '…원대로 밀렸다'는 그날 이유 아님(봇·화면), 그날 기사면 이유
  const names = ['HD현대중공업', 'SK하이닉스'];
  for (const x of [list[5], it('“110만원대까지 밀렸는데 290만원 그대로”…JP모건·씨티가 다르게 본 SK하이닉스', '2026-12-07T15:10:00')])
    assert.deepEqual([src.pickReasonNews([x], -3.08, '20261208', kst, names), f.pickReasonNews([x], -3.08, '20261208', kst, names)].map((y) => y?.title ?? null), [null, null],
      "내린 날에도 지난 날 '…원대로 밀렸다'는 그날 이유 아님 — 가격과 함께인 '밀렸다'는 지난 시세 말(170차): " + x.title);
  const same = it('HD현대중공업 수주는 넘치는데…주가는 27만원대로 밀렸다', '2026-12-08T10:16:00');
  assert.deepEqual([src.pickReasonNews([same], -3.08, '20261208', kst, names), f.pickReasonNews([same], -3.08, '20261208', kst, names)].map((y) => y?.title ?? null), [same.title, same.title],
    "그날 기사면 내린 날의 이유('밀렸다'는 내림 말)");
});
await test("노사 갈등 기사는 이유 아님(171차, 봇·화면 — 12/8 HD현대중공업 +2.98%의 급등락 기록·'왜 움직였나' 이유가 그날 13:54 'HD현대중공업 이주노동자 ‘표적해고’ 의혹…노동권 분쟁 확산'이었다): 이주노동자·하청노조·농성·해고 논란·임단협·교섭 소식은 빼고, 파업·생산 차질·투자·수주·리포트·자사주가 함께면 그대로 · 노사 기사뿐이면 이유 없음(지난 기록 다시 보기도)", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  assert.equal(appJs.match(/const LABOR_RE = (\/.+\/);/)[1], String(src.LABOR_RE), '화면 = 봇 LABOR_RE');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews, laborNews })`, {});
  // 뺄 것 — 실제 제목(10/20~12/8)과 꼴('가나…') · 꼴마다 그 말 하나만 걸리는 제목이 하나씩 있다
  const out = ['HD현대중공업 이주노동자 ‘표적해고’ 의혹…노동권 분쟁 확산', '이주민인권단체 "HD현대중공업, 이주노동자 표적해고 중단해야"(종합)', '한화오션 지붕서 미끄러진 하청노조 지회장, 농성 내려와',
    'HD현대중공업, 직영 이주노동자 계약 종료 통보 논란', '가나조선, 외국인 노동자 숙소 갈등', '한화오션 감독자들 “하청노조 불법 점거 중단하라”', '가나 노조원, 본사 앞 농성', '가나 해고자, 단식투쟁 돌입',
    '가나, 조합원 표적해고 의혹', '가나 부당해고 판정', '가나, 직원 40명 해고 통보', '가나 노동권 침해 논란', '인권단체, 가나 공장 조사 촉구', '가나 성과급 개편에 노조 반발',
    '[속보] 한화오션 노사, 임단협 최종 타결', '효성중공업 노조, 임금 협상 거부…갈등 심화되나?', '한화오션 원·하청 단체교섭 9차서도 진전없어', "'상생 모범' 한화오션의 역설···하청 원청교섭 난항",
    '기본급 12만원·일시금 1150만원…HD현대중공업 노사 2차 합의', '가나, 노사 갈등 장기화', '가나 노사, 2차 잠정합의', 'HD현대중공업 노조 찬반투표…임단협 2차 잠정합의안 : 기업·산업'];
  for (const t of out) { assert.ok(src.laborNews(t), '노사 갈등(봇): ' + t); assert.ok(f.laborNews(t), '노사 갈등(화면): ' + t); }
  // 그대로 — 파업·생산 차질·투자·자사주가 함께인 것(실제)과 노사 말 없는 잠정 합의·찬반 투표·외국인 매매
  const keep = ['한화오션 하청노조, 내달 9일 공동파업 예고', '현대차 울산공장 제네시스 라인 멈췄다…신차 투입 놓고 노사 갈등', '한화오션, 거제에 설비 투자 8619억….하청노조, 16일부터 단식…임금 ·고용 ·교섭 요구',
    "[리포트 브리핑]HD현대중공업, '실적&임단협 우려 해소, 발전엔진 수요 폭발적' 목표가 640,000원 - SK증권", '[속보] 현대차, 임금협상 주식 지급 위해 자사주 91만7385주 처분…2715억원 규모',
    '한미 관세 협상 잠정 합의에 자동차주 강세', '주주총회 찬반 투표 앞둔 고려아연', '외국인 순매수에 HD현대중공업 강세'];
  for (const t of keep) { assert.ok(!src.laborNews(t), '그대로(봇): ' + t); assert.ok(!f.laborNews(t), '그대로(화면): ' + t); }
  // 12/8 HD현대중공업 +2.98% — 그날 사이트 뉴스 8건(시각도 실제)
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title, at) => ({ title, pubMs: T(at + '+09:00'), sentiment: src.tagSentiment(title) });
  const list = [it('HD현대중공업 이주노동자 ‘표적해고’ 의혹…노동권 분쟁 확산', '2026-12-08T13:54:00'), it('이주민인권단체 "HD현대중공업, 이주노동자 표적해고 중단해야"(종합)', '2026-12-08T13:50:00'),
    it('HD현대중공업, 블룸버그 50대 기업…조선사 중 유일', '2026-12-08T11:05:00'), it('“삼성전자 다음은 HD현대중공업”…블룸버그의 선택, 주가도 오를까 [이슈+]', '2026-12-08T10:51:00'),
    it("HD현대중공업, 블룸버그 '내년 주목할 50대 기업'…韓 기업 유일", '2026-12-08T09:41:00'), it('HD현대중공업, 블룸버그 ‘2027년 주목 기업’ 선정', '2026-12-08T08:50:00'),
    it('HD현대중공업 25만2500원 약세…3분기 영업이익 8917억원', '2026-12-07T14:40:00'), it('조선주 혼조…HD한국조선해양 상승·HD현대중공업 하락, 향후 주가 흐름은?', '2026-12-07T14:27:00')];
  const names = ['HD현대중공업'];
  const a = src.pickReasonNews(list, 2.98, '20261208', kst, names), b = f.pickReasonNews(list, 2.98, '20261208', kst, names);
  assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음');
  assert.equal(a?.title, 'HD현대중공업, 블룸버그 50대 기업…조선사 중 유일', '노사 갈등 기사 둘을 건너뛰고 그날 블룸버그 기사');
  // 노사 기사뿐이면 이유 없음(봇·화면) — 지난 기록 다시 보기(33차)도 같은 함수라 11/20 한화오션 -6.44%의 '…지붕서 미끄러진 하청노조 지회장, 농성 내려와'는 비운다
  assert.deepEqual([src.pickReasonNews(list.slice(0, 2), 2.98, '20261208', kst, names), f.pickReasonNews(list.slice(0, 2), 2.98, '20261208', kst, names)], [null, null], '노사 기사뿐이면 이유 없음');
  const roof = '한화오션 지붕서 미끄러진 하청노조 지회장, 농성 내려와';
  assert.equal(src.pickReasonNews([{ title: roof, sentiment: src.tagSentiment(roof) }], -6.44, '20261120', kst, ['한화오션']), null, '11/20 한화오션 기록 다시 보기 — 비움');
  // 파업 예고는 내린 날 이유 그대로(봇·화면)
  const strike = [it('한화오션 하청노조, 내달 9일 공동파업 예고', '2026-11-23T10:00:00')];
  assert.deepEqual([src.pickReasonNews(strike, -5.23, '20261123', kst, ['한화오션']), f.pickReasonNews(strike, -5.23, '20261123', kst, ['한화오션'])].map((x) => x?.title ?? null),
    ['한화오션 하청노조, 내달 9일 공동파업 예고', '한화오션 하청노조, 내달 9일 공동파업 예고'], '파업 예고는 내린 날 이유');
});
await test("전망 반등 글(172차, 봇·화면 — 12/4 심텍 -9.64%·대덕전자 -8.25%의 급등락 기록 이유가 그날 '다시 주목받는 부품주…삼성전기·대덕전자·심텍 '반등 기대''였다): 오르내림 말 없이 '반등 기대·가능성·열쇠…'만 있는 제목은 맨 뒤(약한 글) · 내린 날엔 이유 아님 · 그날 오르내림 말이 함께면 그대로", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  // 전망 반등 말 목록은 UP_RE가 오름 말로 세지 않는 목록(135차)과 같다 · 화면 = 봇
  // 목록 안에 괄호 한 겹('[가-힣]{0,3}까(?![가-힣])' — 177차)까지
  const m135 = srcJs.match(/const UP_RE = \/.*?반등\(\?!(\[[^\]]*\]\?)?\\s\?\(\?:의\\s\)\?\(\?:((?:[^()]|\([^()]*\))+)\)\)/), mOut = srcJs.match(/const OUTLOOK_RE = \/반등(\[[^\]]*\]\?)?\\s\?\(\?:의\\s\)\?\(\?:((?:[^()]|\([^()]*\))+)\)\//);
  assert.deepEqual([mOut[1], mOut[2]], [m135[1], m135[2]], '전망 반등 목록 = UP_RE 135차 목록(반등 뒤 닫는 따옴표 꼴도 — 176차)');
  assert.equal(appJs.match(/const OUTLOOK_RE = (\/.+\/);/)[1], srcJs.match(/const OUTLOOK_RE = (\/.+\/);/)[1], '화면 = 봇 OUTLOOK_RE');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews, weakTitle, outlookNews })`, {});
  // 오르내림 말 없는 전망 반등 글(실제 10/20~12/8 제목 · 마지막은 '반등의' 꼴) — 약한 글
  const out = ["다시 주목받는 부품주…삼성전기·대덕전자·심텍 '반등 기대'", '목표價 낮춘 한화오션…"美특수선 수주가 반등 열쇠"', 'KB증권 "삼성전자株 비관 정점…반등 가능성에 주목할 때"',
    "\"아이오닉5 4000만원대 가능\"…현대차 반등 기대감 '쑥'", 'DS證, “현대건설, AI 데이터센터 역량 우수하지만⋯주가 반등 열쇠는 원전”', '가나, 반등의 조건은 수주'];
  for (const t of out) {
    assert.ok(src.outlookNews(t) && f.outlookNews(t), '전망 반등 글(봇·화면): ' + t);
    assert.ok(src.weakTitle(t) && f.weakTitle(t), '약한 글(봇·화면): ' + t);
  }
  // 그날 오르내림 말이 함께인 것(실제)과 전망 말 없는 반등은 아님
  for (const t of ['SK하이닉스, 솔리다임 상장 철회에 4.42%↑…반등 기대', "삼성전기, 급락에 80만원선까지 밀려…반등 여부 '촉각'", "삼전닉스, 美 반도체주 강세에 '급등'…반등 신호탄", '가나 3% 반등…수주 소식'])
    assert.ok(!src.outlookNews(t) && !f.outlookNews(t), '전망 반등 글 아님(봇·화면): ' + t);
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title, at) => ({ title, pubMs: T(at + '+09:00'), sentiment: src.tagSentiment(title) });
  const both = (items, pct, day, names) => { const a = src.pickReasonNews(items, pct, day, kst, names), b = f.pickReasonNews(items, pct, day, kst, names); assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음'); return a?.title ?? null; };
  // 12/4 심텍 -9.64% — 그 글뿐이면 이유 없음(내린 날) · 지난 기록 다시 보기(시각 없는 제목 하나)도 비움
  const parts = "다시 주목받는 부품주…삼성전기·대덕전자·심텍 '반등 기대'";
  assert.equal(both([it(parts, '2026-12-04T10:20:00')], -9.64, '20261204', ['심텍']), null, '내린 날 이유 아님');
  assert.equal(both([{ title: parts, sentiment: src.tagSentiment(parts) }], -8.25, '20261204', ['대덕전자']), null, '지난 기록 다시 보기 — 비움');
  // 오른 날엔 맨 뒤 — 다른 방향 모를 기사가 있으면 그것, 그 글뿐이면 그 글
  const other = '심텍, 북미 고객사에 기판 공급 확대';
  assert.equal(both([it(parts, '2026-12-08T10:20:00'), it(other, '2026-12-08T08:00:00')], 3, '20261208', ['심텍']), other, '오른 날 — 다른 기사 먼저');
  assert.equal(both([it(parts, '2026-12-08T10:20:00')], 3, '20261208', ['심텍']), parts, '오른 날 — 그 글뿐이면 그 글');
  // 그날 오르내림 말이 함께면 그대로 이유
  const sk = 'SK하이닉스, 솔리다임 상장 철회에 4.42%↑…반등 기대';
  assert.equal(both([it(sk, '2026-12-08T10:00:00'), it(other, '2026-12-08T09:00:00')], 4.42, '20261208', ['SK하이닉스']), sk, '그날 움직임이 적힌 제목은 그대로 먼저');
  // 내린 날도 — 내림 말이 함께인 전망 글(실제 11월 제목)은 그날 움직임이 적힌 것이라 그대로 이유
  const sam = '삼성전자, 주주환원 기대에도 약세…반등 열쇠는 배당·실적';
  assert.equal(both([it(sam, '2026-12-08T10:00:00')], -2, '20261208', ['삼성전자']), sam, '내림 말이 함께면 내린 날에도 이유');
});
await test("조건 말·거래소 시장경보 안내·전망 글(173차, 봇·화면 — 12/8 안랩 +3.22%의 급등락 기록·'왜 움직였나' 이유가 '안랩, 투자경고종목 주가 추가 상승시 매매거래정지 예고'였다): '상승 시·하락할 경우·급등하면·떨어지면·올라야 본전·상승 제한적'의 오르내림은 가정이라 세지 않음(제목 전체에서 찾아 같은 길이의 빈칸으로 — 이름 뒤 10자 창 끝에서 끊겨도 잘못 지우지 않음) · 오르내림 말이 조건 말뿐인 제목·'반등 전망·여지·여력·시나리오'·'떨어질 수도·추락 가능' 전망 글은 맨 뒤 · 시장경보 안내는 오르내림 말이 없으면 오른 날 이유 아님 · 내린 날엔 투자경고·투자위험·단기과열 지정만 그대로(투자주의·소수계좌·지정 예고·매매거래정지 예고는 아님) · 공매도 과열·금지 안내는 내린 날 이유 아님 · 해제는 아님", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const srcJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  for (const k of ['COND_MOVE_RE', 'MKT_ALERT_RE', 'ALERT_LIFT_RE', 'ALERT_HARD_RE', 'SHORT_ALERT_RE', 'OUTLOOK_RE']) {
    const re = new RegExp('const ' + k + ' = (/.+/g?);');
    assert.equal(appJs.match(re)[1], srcJs.match(re)[1], '화면 = 봇 ' + k);
  }
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ pickReasonNews, nameDir, mktAlert, alertDownOk, shortAlert, weakTitle, outlookNews })`, {});
  // ① 조건 말 — 가정으로 쓴 오르내림은 세지 않음(실제 제목 + 꼴마다 하나)
  const COND = ['안랩, 투자경고종목 주가 추가 상승시 매매거래정지 예고', '아이씨티케이, 투자경고종목 주가 추가 상승 시 매매거래정지 예고', '라온시큐어, 투자경고종목 추가 상승 시 매매거래정지 예고',
    'KB증권, 삼성전자 상승 시 최대 연 37% ELB 모집', "SK하이닉스 주가 반등 시 더 빠르게 오를 '이 종목'", '가나 주가 하락할 경우 대응', '가나 급등하면 대응', '가나 주가 급락할 시 대응',
    '가나 폭등한다면 대응', '가나 폭락 시엔 대응', '가나 주가 떨어지면 대응', '가나 주가 올라가면 대응', '가나 주가 내려가면 대응', '가나 주가 떨어질 경우 대응', '가나 주가 올라갈 경우 대응', '가나 주가 내려갈 경우 대응',
    '가나 주가 하락 시에는 대응', '가나 주가 상승 시에 대응', '가나 주가 하락할경우 대응', '가나 주가 떨어질경우 대응',
    // 아직 일어나지 않은 것('…해야')·오르기 어렵다는 전망('상승 제한')
    '삼성전자 30만원에 샀다면…35% 잃었는데 54% 올라야 본전 [숫자 뒤의 진실]', 'IBK證 “삼성전자, 부족한 주주환원으로 주가 상승 제한적일 것…목표가 하향"', '가나 133% 올라야 본전', '가나 주가 50% 올라야만 본전',
    '가나 주가 더 올라가야 본전', '가나 주가 내려가야 매수', '가나 금리 더 내려야', '가나 주가 떨어져야 이득', '가나 주가 더 밀려야 바닥', '가나 주가 상승해야 본전', '가나 주가 급등해야 본전',
    '가나 주가 상승 제한적', '가나 주가 하락 제한', '가나 주가 상승이 제한될 듯', '가나 주가 상승은 제한', '가나 주가 하락도 제한'];
  for (const t of COND) { assert.equal(src.nameDir(t, []), 0, '조건 말(봇): ' + t); assert.equal(f.nameDir(t, []), 0, '조건 말(화면): ' + t); }
  // 일어난 일 — '상승시킨'·'상승 시작'·'하락 시대'·'급락할 시기'·'…하면서'·'…한다면서'·'…떨어지면서'·'하락할 때'(실제)·'상승폭 제한'은 그대로
  const KEEP = [['가나, 주가 상승시킨 수주', 1], ['가나 주가 상승 시작', 1], ['가나 하락 시대', -1], ['가나 주가 급락할 시기', -1], ['가나 주가 상승하면서 대응', 1], ['가나 주가 상승한다면서 매수 권유', 1],
    ['가나 주가 떨어지면서 대응', -1], ['[오늘의 경제뉴스] 삼성전자 17% 하락할 때 하이닉스 34% 급락…세 가지 악재', -1], ['가나 17% 하락할 때 외국인은 샀다', -1], ['가나 상승폭 제한', 1], ['가나 올라 야간 거래도 강세', 1]];
  for (const [t, d] of KEEP) { assert.equal(src.nameDir(t, []), d, '그대로(봇): ' + t); assert.equal(f.nameDir(t, []), d, '그대로(화면): ' + t); }
  // 이름 뒤 10자 — '…추가 상승 / 시'로 끊겨도 조건 말은 제목 전체에서 찾아 지움 · 창 끝에서 끊긴 '급락하면|서'·'반등 시|작'·'떨어지면|서'는 조건 말로 잘못
  // 지우지 않음 · 조건 말 자리는 같은 길이의 빈칸이라 그 뒤 이름의 위치가 어긋나지 않음
  for (const [t, d] of [['가나 주가 추가 상승 시 매매거래정지 예고', 0], ['가나 장 초반 급락하면서 다나는 상승', -1], ['가나 장 초반 반등 시작 다나는 하락', 1], ['가나 주가 추가 상승시작 다라 하락', 1],
    ['가나 주가 또 떨어지면서 다라 상승', -1], ['다라 상승 시 정지 예고·마바 상승, 가나 급락', -1]]) {
    assert.equal(src.nameDir(t, ['가나']), d, '이름 뒤 10자(봇): ' + t);
    assert.equal(f.nameDir(t, ['가나']), d, '이름 뒤 10자(화면): ' + t);
  }
  // ② 시장경보 안내 — 12/8 안랩: 그 안내뿐이면 이유 없음 · 다른 기사가 있으면 그것 · 지난 기록 다시 보기(시각 없는 제목 하나)도 비움
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const day = '20261208', it = (title) => ({ title, pubMs: T('2026-12-08T11:00:00+09:00'), sentiment: src.tagSentiment(title) });
  const both = (list, pct, names = []) => {
    const a = src.pickReasonNews(list, pct, day, kst, names), b = f.pickReasonNews(list, pct, day, kst, names);
    assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음: ' + list.map((x) => x.title).join(' / '));
    return a?.title ?? null;
  };
  const ahn = '안랩, 투자경고종목 주가 추가 상승시 매매거래정지 예고', other = '안랩, 클라우드 보안 신제품 공개';
  assert.equal(both([it(ahn)], 3.22, ['안랩']), null, '12/8 안랩 — 그 안내뿐이면 이유 없음');
  assert.equal(both([it(ahn), it(other)], 3.22, ['안랩']), other, '다른 기사가 있으면 그것');
  assert.equal(both([{ title: ahn, sentiment: src.tagSentiment(ahn) }], 3.22, ['안랩']), null, '지난 기록 다시 보기 — 비움');
  // 오른 날 이유 아님 — 오르내림 말 없는 안내(꼴마다 하나 · 띄어 쓴 꼴 · 안내 속 '매수'가 호재 말로, '경고'가 악재 말로 잡혀도)
  const UPX = ['심텍홀딩스, 소수계좌 거래집중으로 투자주의종목 지정', '가나, 투자주의종목 지정', '가나, 수주 기대감 속 투자경고종목 지정', '가나, 투자위험종목 지정', '가나, 투자위험 지정',
    '가나, 거래소 투자주의 공시', '가나, 소수계좌 매수관여 과다', '가나, 단기과열종목 지정', '가나, 단기과열 지정', '가나, 매매거래정지 예고', '가나, 투자 경고 종목 지정', '가나, 단기 과열 종목 지정',
    '가나, 소수 계좌 거래 집중'];
  for (const t of UPX) {
    assert.ok(src.mktAlert(t) && f.mktAlert(t), '시장경보 안내(봇·화면): ' + t);
    assert.equal(both([it(t)], 3), null, '오른 날 이유 아님: ' + t);
  }
  // 내린 날 — 매매가 막히는 지정(투자경고·투자위험·단기과열)만 그대로 · 투자주의·소수계좌(매매 제한 없는 안내)·지정 예고·매매거래정지 예고는 아님
  assert.equal(both([it('아이씨티케이, 투자경고종목 주가 추가 상승 시 매매거래정지 예고')], -7.47, ['아이씨티케이']), null, '정지 예고는 내린 날에도 아님');
  for (const t of ['가나, 매매거래정지 예고', '심텍홀딩스, 소수계좌 거래집중으로 투자주의종목 지정', '가나, 거래소 투자주의 공시', '가나, 투자주의종목 지정', '가나, 투자경고종목 지정예고', '가나, 단기과열종목 지정 예고']) {
    assert.ok(!src.alertDownOk(t) && !f.alertDownOk(t), '매매 제한 없는 안내(봇·화면): ' + t);
    assert.equal(both([it(t)], -3), null, '내린 날도 이유 아님: ' + t);
  }
  for (const t of ['[종목 브리핑] 파수AI, 8일부터 투자경고종목 지정', '가나, 단기과열종목 지정', '가나, 투자위험종목 지정', '가나, 투자위험 지정', '가나, 투자 경고 종목 지정', '가나, 단기 과열 종목 지정']) {
    assert.ok(src.alertDownOk(t) && f.alertDownOk(t), '매매가 막히는 지정(봇·화면): ' + t);
    assert.equal(both([it(t)], -3), t, '지정은 내린 날 그대로: ' + t);
  }
  // 그대로 — 오르내림 말이 함께인 것(다른 종목 이름 뒤 오름 말 포함) · 지정 해제 · 안내가 아닌 '투자경고 주목'
  for (const [t, p, n] of [['[특징주] 엑스게이트, 3만3600원 상한가…투자주의 지정에도 PQC 전환 기대 커져', 3], ['가나 3% 상승…투자주의종목 지정', 3], ['[특징주] 파수AI, 투자경고종목으로 지정…10%대 하락', -4.14],
    ['가나 5% 급락…투자주의종목 지정', -3], ['가나, 투자주의종목 지정 해제', 3], ['휴림로봇, 항소심 무죄에도 검찰 상고 공지…로봇 공급 계약·투자경고 주목', 3], ['다라 9% 급등…가나는 하락 속 투자주의종목 지정', 3, ['다라']]])
    assert.equal(both([it(t)], p, n || []), t, '그대로: ' + t);
  // 공매도 과열종목 지정·공매도 금지 — 주가가 내린 뒤 나오는 안내라 내린 날 이유 아님('공매도' 속 '매도'를 악재로 세어 같은 방향이 되던 것) · 오르내림 말이 있거나
  // 해제·종료·재개면 그대로
  for (const [t, n] of [['안랩, 공매도 과열종목 지정기간 10월 30일 하루 연장', ['안랩']], ['HD현대일렉트릭·카카오페이 등 10종목 오늘 공매도 금지', ['HD현대일렉트릭']], ['가나 공매도 과열종목 지정', []]]) {
    assert.ok(src.shortAlert(t) && f.shortAlert(t), '공매도 안내(봇·화면): ' + t);
    assert.equal(both([it(t)], -3, n), null, '공매도 안내 — 내린 날 이유 아님: ' + t);
  }
  for (const t of ['가나, 공매도 과열종목 지정 해제', '가나, 공매도 금지 종료', '가나, 공매도 금지 풀려 31일부터 재개', '가나 7% 급락…공매도 과열종목 지정'])
    assert.equal(both([it(t)], -3), t, '공매도 — 그대로: ' + t);
  // ③ 전망 글 — 오르내림 말이 조건 말뿐인 제목·'반등 전망·여지·여력·시나리오'는 맨 뒤(약한 글) · 방향을 모르면 내린 날 이유 아님
  const N = '가나, 사장단 인사 단행';
  for (const t of ['가나, 연말 반등 전망', '가나 반등 여지', '가나 반등 여력 커', '가나 반등 시나리오', 'KB증권, 삼성전자 상승 시 최대 연 37% ELB 모집', "SK하이닉스 주가 반등 시 더 빠르게 오를 '이 종목'",
    '금리 내려가면 바이오·이차전지 뜬다… 삼성바이오로직스·LG엔솔 주목'])
    assert.ok(src.outlookNews(t) && f.outlookNews(t) && src.weakTitle(t) && f.weakTitle(t), '전망 글(봇·화면): ' + t);
  for (const t of ['가나, 연말 반등 전망', '가나 반등 여지', '가나 반등 여력 커', '가나 반등 시나리오']) {
    assert.equal(both([it(N), it(t)], 3), N, '오른 날 맨 뒤: ' + t);
    assert.equal(both([it(t)], -3), null, '내린 날 이유 아님: ' + t);
  }
  assert.equal(both([it(N), it('KB증권, 삼성전자 상승 시 최대 연 37% ELB 모집')], 3, ['삼성전자']), N, 'ELB 광고 — 오른 날 맨 뒤(태그가 호재여도)');
  assert.equal(both([it(N), it('KB증권 "삼성전자·SK하이닉스 저평가…연말 코스피 반등 전망"')], 3, ['삼성전자']), N, '증권가 반등 전망 — 오른 날 맨 뒤');
  assert.equal(both([it("SK하이닉스 주가 반등 시 더 빠르게 오를 '이 종목'")], -3, ['SK하이닉스']), null, '조건 말뿐 — 내린 날 이유 아님');
  const rate = '금리 내려가면 바이오·이차전지 뜬다… 삼성바이오로직스·LG엔솔 주목';
  assert.equal(both([it(rate)], -3, ['LG에너지솔루션']), null, "조건 말뿐 — 내린 날 이유 아님('내려가면'을 내림 말로 읽던 것)");
  assert.equal(both([it(rate)], 3, ['LG에너지솔루션']), rate, '홀로면 오른 날 맨 뒤로라도');
  const crash = '코스피 5,000선 붕괴...반등 전망 엇갈려, 삼성전자 배당금 변수';
  assert.equal(both([it(crash)], -3, ['삼성전자']), crash, '내림 말이 함께면 내린 날 이유');
  assert.equal(both([it(crash)], 3, ['삼성전자']), null, '…오른 날엔 반대 방향');
  // 그럴 수 있다는 말뿐인 전망('떨어질 수도·내려갈 수도·추락할 수도·추락 가능·하락 가능성')도 맨 뒤
  for (const t of ['"삼성전자 4만원까지 떨어질 수도"…전문가 \'경고\'', '“삼성전자 4만원대까지 추락할 수도”…17만원대 반등했는데 나온 충격 전망', '이주완 "삼성전자 4만원까지 내려갈 수도" 4만전자 전망 …이유 주시해야',
    "'7만전자·20만닉스' 말한 전문가 \"삼성전자 4만원대까지 추락 가능\"", '가나 주가 올라갈 수도', '가나 반등할 수 있다', 'InvestingPro 적정가치, 6개월 전 LS ELECTRIC의 54% 하락 가능성 포착 By Investing.com'])
    assert.ok(src.weakTitle(t) && f.weakTitle(t), '그럴 수 있다는 전망(봇·화면): ' + t);
  assert.equal(both([it(N), it('"삼성전자 4만원까지 떨어질 수도"…전문가 \'경고\'')], -3, ['삼성전자']), N, '내린 날 맨 뒤');
  assert.equal(both([it(N), it('"삼성전자 주가, 단기 반등 후 내년 봄 다시 하락할 수도"…김영익 교수')], 3, ['삼성전자']), N, '오른 날 맨 뒤(예전엔 같은 방향 이유)');
  const ibk = 'IBK證 “삼성전자, 부족한 주주환원으로 주가 상승 제한적일 것…목표가 하향"';
  assert.equal(both([it(N), it(ibk)], -3, ['삼성전자']), N, "'상승 제한적' — 맨 뒤");
  assert.equal(both([it(ibk)], 3, ['삼성전자']), null, "'상승 제한적' — 오른 날 이유 아님(예전엔 '상승'을 오름 말로)");
  assert.equal(both([it(N), it('가나 133% 올라야 본전')], 3), N, "'올라야 본전' — 오른 날 맨 뒤");
});
await test("호재·악재 낱말 보강·시세 페이지 더함(174차, 봇 — 12/8 TSLA 카드 머리글이 'TSLA Stock ‘Definitely Moving Lower’ Without SpaceX Deal…'을 'deal' 한 낱말로 호재로 봐 '호재 2·악재 2'였다): 한국어 내림 말 '추락·털썩·고꾸라·와르르·폭삭·하회·뚝'(뚝심·뚝섬·뚝딱·뚝배기·'운송비 25% 뚝'은 아님) · '급등락'·'성장통'은 오름·성장 말 아님 · 영어 거래 무산은 악재(앞에 despite면 안 셈, 어느 쪽이든 'deal'은 호재 아님) · 'Since/From/Below … Record'의 record는 호재 아님('Since Record Earnings'는 그대로) · 'crashed·crashing·Stock Crashes'(차가 부딪힌 crashed는 아님) · 기사 아닌 시세·토큰 회사 정보·배당 안내 페이지", async () => {
  const S = (t) => src.tagSentiment(t);
  const tk = (t) => [S(t).tone, S(t).keywords.join(',')];
  // ① 한국어 내림 말 — 실제 제목(173차까지 모두 중립)
  for (const [t, w] of [["현대차그룹, 새만금 AI 밸리 '속도'...장중 현대차 주가는 '추락'", '추락'], ["두산에너빌리티 주가 털썩…'6만빌리티' 사수하나?", '털썩'],
    ['사상 최대 실적에도 고꾸라진 삼전닉스…증권가는 "역사적 저평가"', '고꾸라'], ['[쇼츠] 엔비디아 주가 6% 가까이 와르르…삼전닉스 어쩌나', '와르르'],
    ["“올랐다가 폭삭”…삼전닉스 개미들 멘붕, 증권가도 의견 ‘분분’", '폭삭'], ['HD현대중공업, 3분기 환율·조업일수 탓 실적 하회', '하회'],
    ["LG화학, LG엔솔 지분 2.5조 매각… LG엔솔 주가는 6%대 '뚝'", '뚝'], ['가나 주가 뚝 떨어져', '뚝']])
    assert.deepEqual(tk(t), ['neg', w], '내림 말: ' + t);
  // '뚝'은 뚝심·뚝섬·뚝딱·뚝배기가 아니고, 줄면 좋은 것(비용·운송비·물류비·공매도 비중…)이 뚝 떨어진 말도 아님
  for (const t of ['가나, 뚝심 경영으로 성과', '가나 뚝섬 부지 개발', '가나 공장 뚝딱 지어', '가나 뚝배기 불고기 출시', "한화오션까지 손잡았다…조선 빅3 운송비 25% '뚝'", '가나, 물류비 30% 뚝',
    '가나 원가 뚝', '가나 대기시간 ‘뚝’', '가나 연체율 0.3%p 뚝'])
    assert.deepEqual(tk(t), ['neutral', ''], "'뚝' 아님: " + t);
  assert.ok(!S("털 만큼 털었나…삼전닉스 공매도 비중 '뚝'").keywords.includes('뚝'), '공매도 비중 뚝 — 뚝은 안 셈');
  // 섞인 제목은 1:1 — 예전엔 좋은 낱말만 보고 호재('수주 풍년에도…목표주가 '뚝''·''107조 잭팟'에도 주가는 뚝'은 175차부터 양보 꼴을 지워 악재 — 175차 묶음)
  // (처음 든 예 '“투자 늘고 잉여현금흐름은 13% 뚝…SK텔레콤, ‘피지컬 AI 요금제’로 돌파구 찾을까”'의 좋은 낱말은 '돌파구' 속 '돌파'였다 — 202차부터 돌파구는 안 세어 악재('뚝') · 202차 묶음)
  assert.equal(S('가나, 해외 수주 늘고 잉여현금흐름은 13% 뚝').tone, 'neutral', '좋은 낱말과 뚝 1:1');
  // ② '급등락'·'성장통'
  for (const t of ['11월 4주차 한미반도체 주가 급등락 속 16만원대 마감', '삼성전자·SK하이닉스 주가 왜 급등락하나…AI 반도체 호황 속 5가지 변수', '“‘매출 3조의 역설’ 디바이스 꺾이고 재고 4550억…에이피알, 성장통인가 한계인가”'])
    assert.deepEqual(tk(t), ['neutral', ''], "급등락·성장통은 오름·성장 말 아님: " + t);
  assert.deepEqual([tk('가나 주가 급등'), tk('가나 매출 성장')], [['pos', '급등'], ['pos', '성장']], '급등·성장은 그대로');
  // ③ 영어 거래 무산 — 그 말을 악재로(표시 낱말도 제목에 있는 말)
  assert.deepEqual(tk('Tesla stock crashes 12% as SpaceX merger talks collapse'), ['neg', 'merger talks collapse,crashes'], '거래 무산 + Stock Crashes');
  assert.deepEqual(tk('No Deal: Tesla Stock Downgraded Now That It’s Losing the SpaceX Safety Net'), ['neg', 'downgraded,no deal'], "'No Deal' — 'deal' 호재로 안 셈");
  for (const t of ['SpaceX-Tesla Merger Called Off: Time To Buy Both (NASDAQ:SPCX)', 'Tesla Lost $170 Billion in Value as SpaceX Deal Collapsed, and Analysts Cut Price Targets by Up to 21%. Should You Buy?',
    'Tesla (TSLA) Chairman Says SpaceX Merger Talks Continue Without a Deal', 'What analysts are saying about Tesla with the SpaceX merger off (TSLA:NASDAQ)', 'SpaceX Stock $132: Tesla Merger Talks End Before Lock-Up',
    'Cathie Wood Sold Tesla and Bought SpaceX Days Before Their Merger Talks Ended', 'Deal Falls Through for Gana', 'Gana Deal Terminated', 'Gana Deal Canceled', 'Gana Deal Fizzles'])
    assert.equal(S(t).tone, 'neg', '거래 무산: ' + t);
  // despite 쪽의 무산 말은 세지 않음(175차부터 양보 꼴로 지움) — 'deal'도 호재로 안 셈 · 무산 꼴이 아닌 'deal'은 그대로 호재
  assert.deepEqual(tk('TSLA Stock Outlook: Uptrend Holds Despite Tesla-SpaceX Merger Collapse as Investors Refocus on Robotaxi'), ['neutral', ''], 'despite 뒤 무산 — 안 셈');
  assert.deepEqual(tk('Tesla Rises Despite No Deal With SpaceX'), ['pos', 'rises'], "despite 뒤 'No Deal' — deal도 안 셈");
  assert.deepEqual(tk('Tesla Stock Ended Higher After SpaceX Deal'), ['pos', 'deal'], "'Ended … Deal'은 무산 아님");
  assert.deepEqual(tk('Nvidia Signs $5 Billion Deal With Gana'), ['pos', 'deal'], "'deal'은 그대로 호재");
  // ④ 기록에서 떨어진 꼴의 record는 호재 아님 — 실제 기록은 그대로
  for (const t of ["Nvidia Stock Has Lost About 45% Since Its October Record. Here's Why I'm Staying on the Sidelines.", 'Nvidia Has Lost Nearly $1.4 Trillion Since Its October Record',
    'Microsoft Pulls Back 8% From Record High as Technicals Warn of Over 10% Further Downside', 'Microsoft Is Off Its Record High. Next Week Could See the Stock Reignited.',
    'An Apple Executive Just Filed to Sell $19 Million of Apple Stock With Shares a Hair Below Their Record', 'Gana Trades Under the Record Highs'])
    assert.deepEqual(tk(t), ['neutral', ''], '지난 기록: ' + t);
  assert.deepEqual([tk('Nvidia Stock Hits Record High'), tk('Nvidia Up 5% Since Record Earnings Report'), tk('Gana Shares From Record Revenue Quarter')], [['pos', 'record'], ['pos', 'record'], ['pos', 'record']], '실제 기록은 그대로');
  // ⑤ crashed·crashing·주가 crashes — 차가 부딪힌 crashed·'Eight Crashes'는 아님
  assert.deepEqual([tk('Why Nvidia Stock Crashed Today'), tk('Why Are Nvidia, AMD and Micron Stocks Crashing Today? AI Spending Fears Hit Chips'), tk('CoreWeave (NASDAQ:CRWV) Stock Crashes Nearly 10% as Nvidia CEO Flags AI Funding Crunch'),
    tk('Gana Shares Crashes'), tk('Amazon Stock Falls 4% as Nasdaq Crashes 5%: Is AMZN a Buy?'), tk('Lucid Crashes Nearly 20% After Earnings'), tk('Gana Stock Just Crashes'), tk('Gana Stock Crashes 9% as Bitcoin Crashed')],
    [['neg', 'crashed'], ['neg', 'crashing'], ['neg', 'crashes'], ['neg', 'crashes'], ['neg', 'falls,crashes'], ['neg', 'crashes'], ['neg', 'crashes'], ['neg', 'crashed']], 'crash 꼴(crashed와 함께면 한 번만)');
  for (const t of ['Tesla Cybercab Logs Eight Crashes as New Data Shows Major Gaps', 'Tesla Model Y crashed into a tree', 'In 2000, Elon Musk Crashed His Uninsured $1 Million McLaren Trying to Show Peter Thiel What It Could Do'])
    assert.deepEqual(tk(t), ['neutral', ''], '주가 아닌 crash: ' + t);
  // ⑥ 12/8 TSLA 뉴스 칸 8건 — 머리글 '호재 2·악재 2' → '호재 1·악재 3'(악재 우세)
  const TSLA = ['Tesla Stock (TSLA) Sinks 10% as SpaceX Merger Talks End — Here’s What Top Analysts See Next', 'Tesla Stock News: SpaceX Merger Talks End as TSLA Loses $175 Billion',
    'Tesla (TSLA) Shares Just Hit a Speed Bump. Here’s What Went Wrong', 'TSLA Stock Outlook: Uptrend Holds Despite Tesla-SpaceX Merger Collapse as Investors Refocus on Robotaxi',
    'TSLA Stock ‘Definitely Moving Lower’ Without SpaceX Deal, Analyst Warns — CFO Plans Share Sale, Retail Sees More Long-Term Trouble',
    'S&P 500, Nasdaq End Lower, Pulled Down By Weakness In Nvidia, Tesla — NVDA, TSLA, SPCX, MSFT In Focus', 'Elon Musk sends strong signal to Tesla and SpaceX stock investors',
    'Where Next For Tesla? We Think A Merger May Yet Happen. (NASDAQ:TSLA)'];
  const cnt = (tone) => TSLA.filter((t) => S(t).tone === tone).length;
  assert.deepEqual([cnt('pos'), cnt('neg')], [1, 3], '12/8 TSLA 호재 1·악재 3');
  // ⑦ 이유 고르기 — 태그가 방향이 되는 제목(이름 뒤 방향 말 없음): 폭락 글은 오른 날 이유 아님 · 지난 기록 글은 내린 날 이유가 될 수 있음(예전엔 'record'로 호재라 반대)
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: Date.parse('2026-12-08T11:00:00+09:00'), sentiment: S(title) });
  assert.equal(src.pickReasonNews([it('Why Nvidia Stock Crashed Today')], 3, '20261208', kst, ['NVDA'])?.title ?? null, null, '폭락 글 — 오른 날 이유 아님');
  assert.equal(src.pickReasonNews([it('Why Nvidia Stock Crashed Today')], -3, '20261208', kst, ['NVDA'])?.title, 'Why Nvidia Stock Crashed Today', '…내린 날 이유');
  const lost = 'Nvidia Has Lost Nearly $1.4 Trillion Since Its October Record';
  assert.equal(src.pickReasonNews([it(lost)], -3, '20261208', kst, ['NVDA'])?.title, lost, '지난 기록 글 — 내린 날 이유가 될 수 있음');
  assert.equal(src.pickReasonNews([it("HD현대중공업, 3분기 기대치 하회···목표주가 '뚝'")], 3, '20261208', kst, ['HD현대중공업'])?.title ?? null, null, '하회·뚝 — 오른 날 이유 아님');
  // ⑧ 기사 아닌 페이지(10/20~12/8 제목 17건 — 모두) · 뒤에 소식이 붙은 자동 기사는 그대로
  for (const t of ['Amazon Stock Price Today | NASDAQ: AMZN Live', 'Taiwan Semiconductor Stock Price Today | NYSE: TSM Live', 'Tesla Stock Price Today | NASDAQ: TSLA Live',
    'Apple (AAPL) Stock Price, News & Forecasts', 'Super Micro Computer Inc (SMCI) Stock Price, Trades & News', 'Apple (AAPL) Stock Price Today (NASDAQ), Market News',
    'SpaceX(SPCX) Stock Price Today | Quotes & News', 'Amazon(AMZN) Stock Price Today | Quotes & News', 'Microsoft(MSFT) Stock Price Today | Quotes & News', 'Apple(AAPL) Stock Price Today | Quotes & News',
    'Amazon.com Inc (AMZN) Stock Price, Trades & News', 'Tesla Stock Price, Chart, and Forecast', 'Apple (Securitize Tokenized Stock): Funding, Investors, Team and Key Events',
    'Amazon (Securitize Tokenized Stock): Funding, Investors, Team and Key Events', 'Microsoft (Securitize Tokenized Stock): Funding, Investors, Team and Key Events',
    'Plug Power Inc (CHIX:1PLUGm) Stock Price, Trades & News', 'CHIX:1PLUGm Dividend: Does Plug Power Inc Pay a Dividend?', 'Gana (Securitize Tokenized Stock) Overview', 'Gana Corp: Funding, Investors, Team and Key Events'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), true, '시세 페이지: ' + t);
  for (const t of ['Nvidia Stock Price Today: NVDA Rebounds 3% From $200 Support Level', 'TSM stock price today: TSMC rises to $375.86', 'Microsoft stock price today: MSFT tests $478.29 support',
    "SpaceX stock price today: Why are Elon Musk's Space Exploration Technologies Corp shares down?", 'Nvidia Stock Price Today: NVDA Drops 2.18% As AI Demand Doubts And Export Curbs Bite',
    'Does Apple Pay a Dividend? What Investors Should Know', 'Tesla Stock Price Forecast: Analysts See Upside', 'Apple stock price, news and forecast after earnings beat',
    'Tesla Stock Price Today | Shares Slide After Delivery Miss', 'Tesla Stock Price Today | NASDAQ: TSLA Live Updates as Shares Slide', 'Gana Raises Funding, Investors Cheer'])
    assert.equal(src.QUOTE_PAGE_RE.test(t), false, '기사: ' + t);
});
await test("양보 꼴은 그 뒤가 그날 일(175차, 봇 — '삼성전자 '107조 잭팟'에도 주가는 뚝'·'수주 풍년에도…목표주가 '뚝''이 1:1 중립, 'HD현대일렉트릭, 수주잔고 확대에도 6.98% 약세'·'Apple Stock Drops Despite Fiscal Q4 Earnings Beat'가 중립·호재였다): '…에도(불구하고)'·받침 ㅆ 뒤 '지만'·despite·in spite of·even as·even though·although 쪽 낱말은 안 셈 · 앞 구분자(…·,·|·?·!·]·'...'·'···')부터 30자, 가운뎃점 하나는 넘어감 · 때 '에도'·목표가 바꿈(뒤따르는 말에 오르내림 없을 때)·'A는 …지만 B는'은 그대로 · '괴리 확대'는 호재 아님", async () => {
  const S = (t) => src.tagSentiment(t);
  const tk = (t) => [S(t).tone, S(t).keywords.join(',')];
  // ① 실제 제목(174차까지 중립·반대)
  for (const [t, want] of [["삼성전자 '107조 잭팟'에도 주가는 뚝…코스피 6000선 내줬다", ['neg', '뚝']], ["수주 풍년에도…HD한국조선해양, 목표주가 '뚝'", ['neg', '뚝']],
    ['HD현대일렉트릭, 수주잔고 확대에도 6.98% 약세', ['neg', '약세']], ['[특징주] 엔비디아가 공식 파트너로 낙점…삼성전기, 코스피 약세에도 3% ↑', ['pos', '↑']],
    ['삼성전자 주가 급락했지만…내년 영업익 555조원 ‘잭팟’ 전망', ['pos', '잭팟']], ['엔비디아 호재 터졌지만 주가 하락…삼성전기 전망은?', ['neg', '하락']],
    ['[공시 Pick] 삼성전자 주가 왜…30조원 배당·역대급 실적에도 하락 전환', ['neg', '하락']], ['삼성E&A 10%대 급락…호실적·대규모 자사주 취득에도 변동성 확대', ['neg', '급락']],
    ['[뉴욕증시 마감시황] 필라델피아 반도체지수 3.4% 급락에도…SK하이닉스는 버텨냈다', ['neutral', '']], ['SK하이닉스, 주가 반토막 났지만…“HBM 가치만으로 시총 설명 가능”', ['neutral', '']],
    ['가나, 실적 부진에도 불구하고 주가 상승', ['pos', '상승']], ['가나, 실적 부진에도불구하고 주가 상승', ['pos', '상승']]])
    assert.deepEqual(tk(t), want, '양보 꼴: ' + t);
  // ② 영어 — despite·in spite of·even as·even though·although부터 다음 구분자(, ; : — –)까지
  for (const [t, want] of [['Apple Stock Drops Despite Fiscal Q4 Earnings Beat', ['neg', 'drops']], ['Nvidia (NVDA) Shares Rise Despite Baird Downgrade and Morgan Stanley Removing as Top Pick', ['pos', 'rise']],
    ["Despite Apple's earnings beat, Wall Street has a big 'concern' about next quarter", ['neutral', '']], ['Nvidia Gains in Spite of Export Curb Warning', ['pos', 'gains']],
    ['Tesla beats on earnings and sales even as auto revenue declines', ['pos', 'beats']], ['Gana Rises Even Though Sales Fell', ['pos', 'rises']], ['Gana Falls Although Sales Rose', ['neg', 'falls']],
    ['Despite Gains, Merger Talks Collapse', ['neg', 'merger talks collapse']]])
    assert.deepEqual(tk(t), want, '영어 양보: ' + t);
  for (const sep of [':', ';', ' —', ' –', ','])
    assert.deepEqual(tk(`Gana Rises Despite Weak Sales${sep} Shares Drop Later`), ['neutral', 'rises,drop'], 'despite 끝: ' + sep);
  // ③ 앞 구분자 — 그 앞 낱말은 그대로 셈 · 가운뎃점 하나는 낱말 묶음이라 넘어감 · 30자까지
  for (const d of ['…', ', ', '| ', '? ', '! ', '... ', '··· '])
    assert.deepEqual(tk(`가나 급락${d}다라 호재에도 하락`), ['neg', '급락,하락'], '앞 구분자: ' + d);
  assert.deepEqual(tk('[가나 급락] 다라 호재에도 하락'), ['neg', '급락,하락'], "꼬리표 ']' 뒤부터");
  assert.deepEqual(tk('가나 급락·다라 호재에도 하락'), ['neg', '하락'], '가운뎃점 하나는 넘어감');
  assert.deepEqual([tk('가'.repeat(27) + ' 수주에도 하락'), tk('가'.repeat(28) + ' 수주에도 하락')], [['neg', '하락'], ['neutral', '수주,하락']], '30자까지만');
  // ④ 받침 ㅆ 뒤 '지만'(했·됐·되었·었·았·졌·렸·냈·났·섰·있·겠) · 받침 ㅆ 아닌 '많지만'·'하지만'은 그대로
  for (const v of ['수주 확대했지만', '수주 확대됐지만', '수주 확대되었지만', '수주 늘었지만', '실적 좋았지만', '수주 커졌지만', '수주 늘렸지만', '최대 실적 냈지만', '수주 대박 났지만', '수주 1조 넘어섰지만', '수주 기대 있지만', '수주 좋겠지만'])
    assert.deepEqual(tk(`가나 ${v} 주가는 하락`), ['neg', '하락'], '지만: ' + v);
  assert.deepEqual([tk('가나 수주 많지만 하락'), tk('가나 수주…하지만 하락')], [['neutral', '수주,하락'], ['neutral', '수주,하락']], "받침 ㅆ 아닌 '지만'은 그대로");
  // ⑤ 그대로 두는 것 — 때 '에도' · 목표가 바꿈(뒤따르는 말에 오르내림 없을 때) · 'A는 …지만 B는' 견줌
  for (const t of ['4분기 호실적 내년에도 이어진다', '가나 호실적 이번에도', '가나 호실적 3월에도 지속', '가나 호실적 4분기에도 지속', '가나 호실적 하반기에도 지속'])
    assert.deepEqual(tk(t), ['pos', '호실적'], "때 '에도': " + t);
  assert.deepEqual(tk('삼성전기 목표가 하향에도 매수 유지'), ['neg', '매수,하향'], '목표가 하향에도 매수 유지 — 목표가 하향이 그 기사의 일');
  assert.deepEqual(tk('한화오션 목표가 28% 낮췄지만…“해양플랜트·특수선 수주 기회 유효”'), ['neg', '수주,낮췄'], '목표가 낮췄지만');
  assert.deepEqual(tk("두산에너빌리티 주가, 주말 앞두고 또 약세…목표주가 낮췄지만 '매수' 유지한 증권가, 왜?"), ['neg', '매수,약세,낮췄'], '앞 마디의 약세는 상관없음');
  assert.deepEqual(tk('가나, 목표가 하향에도 강세'), ['pos', '강세'], '목표가 하향에도 강세 — 지움');
  assert.deepEqual(tk('나란히 실적 발표한 ‘삼전닉스’…닉스는 연일 상승했지만 삼전은 하락'), ['neutral', '상승,하락'], "'A는 …지만 B는' 견줌");
  assert.deepEqual([tk('가나는 급등했지만 다라 하락'), tk('가나 급등했지만 다라는 하락')], [['neg', '하락'], ['neg', '하락']], '한쪽만 은·는이면 지움');
  assert.deepEqual(tk('가나 실적은 호조에도 주가는 하락'), ['neg', '하락'], "'에도'는 견줌으로 안 봄");
  assert.deepEqual(tk('가나 목표가 하향에도 매수 유지…다라 주가 상승'), ['neg', '상승,매수,하향'], '목표가 양보 — 다음 구분자 뒤 오르내림은 상관없음');
  // 뒤 경계 — '에도' 뒤가 빈칸·문장부호·가운뎃점이어야('호재에도약'은 '에 도약')
  assert.deepEqual([tk('가나 수주 호재에도약 기대'), tk('가나, 실적 부진에도··· 주가 상승')], [['pos', '수주,호재'], ['pos', '상승']], '뒤 경계');
  // ⑥ '괴리(율) 확대'는 호재 아님 · '수주 확대'는 그대로
  assert.deepEqual([tk('삼성전자·SK하이닉스 주가 급락에도 노무라 목표가 고수…시장과 괴리 확대'), tk('삼성전기 목표주가 괴리율 확대 속 투자자가 주목할 핵심 포인트'), tk('가나 수주 확대')],
    [['neutral', ''], ['neutral', ''], ['pos', '수주,확대']], '괴리 확대');
  // ⑦ 이유 고르기 — 이름 뒤 방향 말이 없는 영어 제목은 태그가 방향: despite 앞이 그날 일
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: Date.parse('2026-12-08T11:00:00+09:00'), sentiment: S(title) });
  const pick = (t, pct, names) => src.pickReasonNews([it(t)], pct, '20261208', kst, names)?.title ?? null;
  const drop = 'Apple Stock Drops Despite Fiscal Q4 Earnings Beat', rise = 'Nvidia (NVDA) Shares Rise Despite Baird Downgrade and Morgan Stanley Removing as Top Pick';
  assert.deepEqual([pick(drop, 3, ['애플']), pick(drop, -3, ['애플'])], [null, drop], 'Drops Despite Beat — 오른 날 이유 아님, 내린 날 이유');
  assert.deepEqual([pick(rise, -3, ['엔비디아']), pick(rise, 3, ['엔비디아'])], [null, rise], 'Rise Despite Downgrade — 내린 날 이유 아님, 오른 날 이유');
});
await test("양보 마디는 방향에서도 빼고 봄(176차, 봇·화면 같음 — '[특징주] 엔비디아가 공식 파트너로 낙점…삼성전기, 코스피 약세에도 3% ↑'의 삼성전기가 이름 뒤 10자 '코스피 약세'로 내림, '수주 풍년에도…HD한국조선해양, 목표주가 '뚝''은 악재 태그인데 '에도'라 방향 모름이었다): 그 이름이 들지 않은 '…에도' 마디를 지운 제목에서 먼저 · 방향이 없으면 이름 뒤에 온 양보 마디가 있을 때만 예전대로 · '…했지만'은 방향에선 그대로 · 따옴표 닫힌 ''W자 반등' 기대'도 전망 · '무배당'은 악재", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const botJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ nameDir, pickReasonNews, outlookNews })`, {});
  const dir = (t, names) => { const a = src.nameDir(t, names), b = f.nameDir(t, names); assert.equal(b, a, '봇·화면 같음: ' + t); return a; };
  // ① 그 이름이 들지 않은 '…에도' 마디는 지우고 봄(175차까지 반대·모름)
  for (const [t, nm, want] of [
    ['[특징주] 엔비디아가 공식 파트너로 낙점…삼성전기, 코스피 약세에도 3% ↑', '삼성전기', 1], ['삼성SDI 주가, 양대지수 동반 강세에도 하락', '삼성SDI', -1],
    ["삼성E&A 주가, 양대지수 강세에도 6%대 털썩…국내증시 흐름과 '엇박자'", '삼성E&A', -1], ['한화솔루션·한화솔루션우, 코스피·코스닥 동반 하락에도 나란히 강세', '한화솔루션', 1],
    ["[속보] 안랩 장초반 VI 두 차례 발동…주가 증시 급락에도 11% '껑충'", '안랩', 1], ['엔비디아 4% 하락에도…SK하이닉스 프리마켓서 2% 상승 [줍줍리포트]', 'SK하이닉스', 1],
    ['美반도체 2.5% 반등에도 SK하이닉스 외국인 매도 지속…40조 자사주가 주가 방어', 'SK하이닉스', 0], ['[뉴욕증시 마감시황] 필라델피아 반도체지수 3.4% 급락에도…SK하이닉스는 버텨냈다', 'SK하이닉스', 0],
    ["[증시키워드] 반도체 급락에도 'W자 반등' 기대…HLB FDA 심사·한화오션 美 군함 수주 주목", '한화오션', 0],
    ["美반도체 4% 반등에도 SOXL 주간 40% 폭락…외국인 2.8조 매도한 '삼전닉스', 월요일 분수령", '삼성전자', -1]])
    assert.equal(dir(t, [nm]), want, `양보 마디 지움 [${nm}] ${t}`);
  // ② 그대로 두는 것 — 이름 뒤에 온 양보 마디에만 오르내림 말(그 종목 일) · 제 이름이 든 마디 · '…했지만'
  assert.equal(dir("삼성전자, 주가 급락에도…이익 전망 '상향'", ['삼성전자']), -1, '이름 뒤 양보 마디에만 방향 — 그대로');
  assert.deepEqual([dir('삼성전자·SK하이닉스 하락에도 SFA반도체 12% 급등', ['삼성전자']), dir('삼성전자·SK하이닉스 하락에도 SFA반도체 12% 급등', ['SFA반도체'])], [-1, 1], '제 이름이 든 마디는 그대로');
  assert.equal(dir('삼성전자, 역사적 급락했지만...KB證 “반등 전환점”', ['삼성전자']), -1, "'…했지만'은 방향에선 그대로");
  assert.equal(dir('가나, 주가 급락했지만…다라 반등', ['가나']), -1, "'…했지만'은 방향에선 그대로 — 뒤에 오름 말(177차부터 '반등 전환점'은 전망 말)");
  assert.equal(dir('가나 상승에도…다라 하락, 마바 상승', ['다라']), -1, '빈칸은 같은 길이 — 이름 뒤 10자 자리 그대로');
  assert.equal(dir('삼성전자·SK하이닉스 하락에도 SFA반도체 12% 급등', ['SEC', '삼성전자']), -1, '이름이 여럿이면 제목에 든 이름의 자리로');
  // ③ 따옴표 닫힌 반등 전망(''W자 반등' 전망'·'반등” 전망'·'‘V자 반등’의 열쇠')은 오름 말이 아님 · 전망 글
  for (const t of ["삼성전자·SK하이닉스 역대급 저평가···11월부터 'W자 반등' 전망", '삼전닉스, 여기가 바닥인가···증권가 “코스피 W자 바닥 확인, 삼전닉스 11월 반등” 전망', '가나 연말 ‘V자 반등’의 열쇠', '가나 "연말 반등" 기대']) {
    assert.equal(dir(t, ['삼성전자']), 0, '따옴표 반등 전망: ' + t);
    assert.deepEqual([src.outlookNews(t), f.outlookNews(t)], [true, true], '전망 글: ' + t);
  }
  assert.equal(dir('SK하이닉스, 솔리다임 상장 철회에 4.42%↑…반등 기대', ['SK하이닉스']), 1, '그날 오름 말이 함께면 그대로');
  assert.equal(dir("가나 'V자 반등' 성공", ['가나']), 1, '따옴표 반등 뒤가 전망 말이 아니면 오름');
  // ④ 이유 고르기 — 지운 제목에 '에도'가 없으면 태그로 방향(봇·화면 같음)
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: Date.parse('2026-12-08T11:00:00+09:00'), sentiment: src.tagSentiment(title) });
  const both = (t, pct, names) => { const a = src.pickReasonNews([it(t)], pct, '20261208', kst, names), b = f.pickReasonNews([it(t)], pct, '20261208', kst, names); assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음'); return a?.title ?? null; };
  const hd = "수주 풍년에도…HD한국조선해양, 목표주가 '뚝'";
  assert.deepEqual([both(hd, 3, ['HD한국조선해양']), both(hd, -3, ['HD한국조선해양'])], [null, hd], '악재 태그 — 오른 날 이유 아님, 내린 날 이유');
  const sem = '[특징주] 엔비디아가 공식 파트너로 낙점…삼성전기, 코스피 약세에도 3% ↑';
  assert.deepEqual([both(sem, -3, ['삼성전기']), both(sem, 3, ['삼성전기'])], [null, sem], '삼성전기 3% ↑ — 내린 날 이유 아님, 오른 날 이유');
  // ⑤ '무배당'은 배당이 아니라 악재
  const tk = (t) => [src.tagSentiment(t).tone, src.tagSentiment(t).keywords.join(',')];
  assert.deepEqual(tk('1.4조 자사주 소각에도 주주들 손에는 "한푼도 없다"…삼성SDI, 2027년까지 "무배당"'), ['neg', '무배당'], '무배당');
  assert.deepEqual(tk('“영업이익률 3%·4년 연속 무배당…삼성SDI, 흑자전환 뒤 가려진 민낯”'), ['neutral', '흑자,무배당'], '무배당 — 흑자와 1:1');
  assert.deepEqual(tk('가나 배당 확대'), ['pos', '배당,확대'], '배당은 그대로');
  // ⑥ 화면의 양보 꼴·방향 말 줄은 봇과 글자까지 같음
  const stmt = (s, n) => { const m = s.match(new RegExp(`\\n(?:export )?(const ${n} = [^\\n]*(?:\\n[ \\t][^\\n]*)*)`)); assert.ok(m, n); return m[1].replace(/\r/g, ''); };
  for (const n of ['TARGET_RE', 'PAST_SS', 'CONCEDE_RE', 'CONCEDE_TIME_RE', 'concedeOff', 'concedeSpans', 'concedeBlank', 'nameAt', 'UP_RE', 'DOWN_RE', 'OUTLOOK_RE', 'FLIP_UP_RE', 'FLIP_DOWN_RE', 'COND_MOVE_RE', 'CONTRA_RE', 'dirRaw', 'condOff', 'titleDir', 'segAfter'])
    assert.equal(stmt(appJs, n), stmt(botJs, n), '화면·봇 글자까지 같음: ' + n);
  const ret = 'return dirIn(concedeBlank(u, at)) || (concedeSpans(u).some(([a]) => at < a) ? dirIn(u) : 0);';
  assert.ok(appJs.includes(ret) && botJs.includes(ret), 'nameDir 끝 줄 같음');
});
await test("뒤집는 말·자사주 매입 끝·전망 반등 더함(177차, 봇 태그·봇·화면 방향 — '10월 4주차 대덕전자 주가 상승분 반납'·'삼전닉스, 7일만 상승세 꺾여…'가 속의 '상승'으로 호재, '[특징주] 55조 자사주 매수 끝났다…삼성전자·SK하이닉스 약세'가 '자사주·매수'로 호재, 'KB증권 \"기술주 공매도 정점…삼전·닉스 반등 탄력 커질 것\"'이 오름 기사였다): 태그도 뒤집는 말 하나로 셈(낱말은 앞뒤 두 말) · 자사주 매입이 끝났다는 말은 호재 아님 · '반등 전환점·확률·탄력·분수령·시험대…'·'반등론'·'반등 온다'·'…까' 물음은 전망 말 · 이름 뒤 10자 창에서 시작한 전망 반등 말은 끝까지 · '반등까지'·'반등 주도'·'반등 시동'은 그대로", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const botJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ nameDir, pickReasonNews, outlookNews })`, {});
  const tk = (t) => { const s = src.tagSentiment(t); return [s.tone, s.keywords.join(',')]; };
  // ① 뒤집는 말은 태그에서도 그 말 하나로 — 속의 상승·하락은 안 셈(낱말은 앞뒤 두 말, 따옴표 뗌)
  for (const [t, want] of [
    ['10월 4주차 대덕전자 주가 상승분 반납', ['neg', '상승분 반납']], ['삼전닉스, 7일만 상승세 꺾여...시장 "현재 주가, 비관론 과도하게 반영"', ['neg', '상승세 꺾여']],
    ["[속보] 휴림로봇 VI 발동, 주가 8%대 급락…최근 이틀 연속 상한가 이후 상승세 '제동'", ['neg', '상한가,급락,상승세 제동']],
    ['휴림로봇 주가 반등, 장초반 7000원선 터치…전일 하락분 만회는 아직', ['pos', '하락분 만회']], ['가나 상승세 7거래일 만에 제동', ['neg', '상승세 제동']],
    ['가나 하락세 멈춰', ['pos', '하락세 멈춰']], ['가나 연승 마침표', ['neg', '연승 마침표']], ['가나 연패 탈출', ['pos', '연패 탈출']], ['가나 상승분 일부 반납', ['pos', '상승']]])
    assert.deepEqual(tk(t), want, '뒤집는 말 태그: ' + t);
  // ② 자사주 매입이 끝났다는 말은 호재 아님(사이엔 짧은 말 하나까지 · '마감'은 아님)
  for (const [t, want] of [
    ['[특징주] 55조 자사주 매수 끝났다…삼성전자·SK하이닉스 약세', ['neg', '약세']], ['SK하이닉스, 자사주 매입 작업 마무리…40조원 규모', ['neutral', '']],
    ['SK하이닉스, 40조 자사주 매입 종료…증시 ‘수급 공백’ 우려', ['neg', '우려']], ['가나 자사주 매입 중단', ['neutral', '']],
    ["자사주 끝난 삼전·닉스 흔들…반등 열쇠는 '3분기 실적'", ['neg', '흔들']], ['가나 자사주 매입 결정', ['pos', '자사주']], ['가나 자사주 소각 결정에 하락세 멈춰', ['pos', '자사주,하락세 멈춰']], ['가나 자사주 매입 마감', ['pos', '자사주']]])
    assert.deepEqual(tk(t), want, '자사주 매입 끝: ' + t);
  // ③ 전망 반등 더함 — 봇·화면 같음
  const dir = (t) => { const a = src.nameDir(t, ['가나']), b = f.nameDir(t, ['가나']); assert.equal(b, a, '봇·화면 같음: ' + t); return a; };
  const outlook = (t) => { assert.equal(dir(t), 0, '전망 반등: ' + t); assert.deepEqual([src.outlookNews(t), f.outlookNews(t)], [true, true], '전망 글: ' + t); };
  for (const w of ['전환점', '확률 97%', '탄력 커질 것', '모멘텀 여부는', '분수령', '시험대', '요원', '예고', '선결조건', '실마리는', '트리거', '기로에 선', '서막', '지속성 불투명', '공식', '온다', '언제오나', '가를 변수', '막는 변수', '승부수', '이끌까', '이어갈까', '가능할까'])
    outlook('가나 반등 ' + w);
  for (const t of ['가나 주가 반등론 부상', '가나 4분기부터 반등할 것', '가나 4분기 반등한다는데', "가나 'W자 반등' 열릴까", '가나 반등의 트리거']) outlook(t);
  for (const t of ['가나 반등까지 사흘', '가나 반등 주도', '가나 5% 반등', '가나 반등 시동', '가나 장 초반 7%대 급등…반등 탄력', '가나 반등 가까이']) assert.equal(dir(t), 1, '그대로 오름: ' + t);
  // ④ 이름 뒤 10자 창에서 시작한 전망 반등 말은 끝까지(창 끝에서 '반등 시나리'·'반등 선결조'로 끊겨 오름이던 것)
  for (const t of ['가나 주가 반등 시나리오', '가나 주가 반등 선결조건', '가나, 내년 마진 반등 온다', '가나 주가 반등 이어갈까']) outlook(t);
  assert.equal(dir('가나 주가 반등 시도…3% 상승'), 1, '창 끝까지 봐도 다른 오름 말은 그대로');
  // ⑤ 이유 고르기 — 상승분 반납·자사주 매입 끝은 오른 날 이유 아님, 전망 반등은 내린 날 이유 아님(봇·화면 같음)
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title) => ({ title, pubMs: Date.parse('2026-12-08T11:00:00+09:00'), sentiment: src.tagSentiment(title) });
  const both = (t, pct, names) => { const a = src.pickReasonNews([it(t)], pct, '20261208', kst, names), b = f.pickReasonNews([it(t)], pct, '20261208', kst, names); assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음'); return a?.title ?? null; };
  const masga = 'MASGA 기대에 치솟더니 상승분 모두 반납…한화오션 다시 평가받나', buy = 'SK하이닉스, 40조 자사주 매입 종료…증시 ‘수급 공백’ 우려';
  assert.deepEqual([both(masga, 3, ['한화오션']), both(masga, -3, ['한화오션'])], [null, masga], '상승분 반납 — 오른 날 이유 아님, 내린 날 이유');
  assert.deepEqual([both(buy, 3, ['SK하이닉스']), both(buy, -3, ['SK하이닉스'])], [null, buy], '자사주 매입 종료 우려 — 오른 날 이유 아님');
  const eg = 'SK하이닉스, 100조원 주주환원 승부수…주가 반등 이끌까';
  assert.equal(both(eg, -3, ['SK하이닉스']), null, '전망 반등 — 내린 날 이유 아님');
  // ⑥ 창 끝까지 보는 전망 반등 말 줄은 봇과 글자까지 같음
  const stmt = (s, n) => { const m = s.match(new RegExp(`\\n(?:export )?(const ${n} = [^\\n]*(?:\\n[ \\t][^\\n]*)*)`)); assert.ok(m, n); return m[1].replace(/\r/g, ''); };
  for (const n of ['OUTLOOK_G', 'segAfter', 'UP_RE', 'OUTLOOK_RE']) assert.equal(stmt(appJs, n), stmt(botJs, n), '화면·봇 글자까지 같음: ' + n);
});
await test("시장 국면 말은 그 종목 오르내림·호재·악재 아님(178차, 봇·화면 방향과 봇 태그 — 12/9 삼성E&A -4.22%의 급등락 기록 이유가 12/8 '삼성E&A: 수주도 크게 늘었고 이익 체력으로 하락장을 버텨내는 중'이었고, '급락장 뚫고 … 에이피알 나홀로 웃었다'가 내림·악재, '[특징주]하락장 속 로봇주 강세…휴림로봇 27%…'가 방향 모름이던 것)", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const botJs = fs.readFileSync(new URL('./sources.mjs', import.meta.url), 'utf8');
  const block = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const f = vm.runInNewContext(`${block}; ({ nameDir, pickReasonNews })`, {});
  const dir = (t, nm = '가나') => { const a = src.nameDir(t, [nm]), b = f.nameDir(t, [nm]); assert.equal(b, a, '봇·화면 같음: ' + t); return a; };
  const tk = (t) => { const s = src.tagSentiment(t); return [s.tone, s.keywords.join(',')]; };
  // ① 시장 국면 말(붙여 쓴 '…장'과 '…장세')은 방향·태그에서 안 셈 — 낱말마다
  for (const w of ['하락장', '상승장', '약세장', '강세장', '급락장', '급등장', '폭락장', '폭등장', '하락 장세', '강세 장세', '급락 장세', '상승장세']) {
    const t = `가나, ${w} 속 버텨`;
    assert.equal(dir(t), 0, '국면 말 방향 아님: ' + t);
    assert.deepEqual(tk(t), ['neutral', ''], '국면 말 태그 아님: ' + t);
  }
  // ② 실제 제목 — 국면 말을 빼면 그날 말만 남는다
  for (const [t, nm, want, tag] of [
    ['급락장 뚫고 … 에이피알 나홀로 웃었다', '에이피알', 0, ['neutral', '']],
    ["해킹에 공장 15곳 멈췄다더니…LG엔솔 하락장서 '반전'", 'LG엔솔', 0, ['neutral', '']],
    ["[특징주]하락장 속 로봇주 강세…휴림로봇 27%·빅웨이브로보틱스 13% '상승'", '휴림로봇', 1, ['pos', '상승,강세']],
    ['삼성E&A: 수주도 크게 늘었고 이익 체력으로 하락장을 버텨내는 중', '삼성E&A', 0, ['pos', '수주']],
    ['[마켓 인사이트] 급락장 뚫은 로봇주…삼성·현대차 휴머노이드 양산 경쟁에 시장 주목', '현대차', 0, ['neutral', '']],
    ['가나, 하락장에서 홀로 상승', '가나', 1, ['pos', '상승']], ['가나, 하락장 속 3% 급락', '가나', -1, ['neg', '급락']]]) {
    assert.equal(dir(t, nm), want, '방향: ' + t);
    assert.deepEqual(tk(t), tag, '태그: ' + t);
  }
  assert.equal(dir('급락장 속 가나 3%대 상승 다 급락'), 1, '국면 말 빈칸은 같은 길이 — 이름 뒤 10자 창 자리 그대로');
  // ③ 그대로 — 띄어 쓴 '급락 장 마감'·'하락장 마감'(그날 장을 마친 말)·'약세장 진입·강세장 돌입'(그날 들어선 것)·'하락장기화'·'조정 장세'(예전대로 내림 말)
  for (const [t, want, tag] of [
    ['11월 1주차 가나 주가 급락 장 마감', -1, ['neg', '급락']], ['가나 하락장 마감', -1, ['neg', '하락']], ['가나 하락장마감', -1, ['neg', '하락']],
    ['가나 약세장 진입', -1, ['neg', '약세']], ['가나 강세장 돌입', 1, ['pos', '강세']], ['가나 하락장기화 우려', -1, ['neg', '하락,우려']], ['가나 조정 장세', -1, ['neutral', '']]]) {
    assert.equal(dir(t), want, '그대로 방향: ' + t);
    assert.deepEqual(tk(t), tag, '그대로 태그: ' + t);
  }
  // ④ 이유 고르기(봇·화면 같음) — 12/9 삼성E&A -4.22%에 12/8 '…하락장을 버텨내는 중'은 이유 아님 · '…코스피 급락장 이겨낸 삼성E&A'는 내린 날이 아니라 오른 날 이유
  const kst = (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const it = (title, at = '2026-12-08T11:00:00+09:00') => ({ title, pubMs: Date.parse(at), sentiment: src.tagSentiment(title) });
  const both = (x, pct, day, nm) => { const a = src.pickReasonNews([x], pct, day, kst, [nm]), b = f.pickReasonNews([x], pct, day, kst, [nm]); assert.equal(b?.title ?? null, a?.title ?? null, '봇·화면 같음: ' + x.title); return a?.title ?? null; };
  const se = it('삼성E&A: 수주도 크게 늘었고 이익 체력으로 하락장을 버텨내는 중', '2026-12-08T13:27:00+09:00');
  assert.equal(both(se, -4.22, '20261209', '삼성E&A'), null, '12/9 삼성E&A — 지난 날의 국면 말 기사는 내린 날 이유 아님');
  const ho = it('호실적에 자사주매입까지 쐈더니…코스피 급락장 이겨낸 삼성E&A [이주의 Bull기둥]');
  assert.deepEqual([both(ho, 3, '20261208', '삼성E&A'), both(ho, -3, '20261208', '삼성E&A')], [ho.title, null], '급락장 이겨낸 — 오른 날 이유, 내린 날 이유 아님');
  // ⑤ 시장 국면 말 줄과 조건 말 지우개 줄은 봇과 글자까지 같음
  const stmt = (s, n) => { const m = s.match(new RegExp(`\\n(?:export )?(const ${n} = [^\\n]*(?:\\n[ \\t][^\\n]*)*)`)); assert.ok(m, n); return m[1].replace(/\r/g, ''); };
  for (const n of ['MKT_PHASE_RE', 'condOff']) assert.equal(stmt(appJs, n), stmt(botJs, n), '화면·봇 글자까지 같음: ' + n);
});
await test("시장 일정 소식(180차, 12/9 사용자 '왜 큰 소식에 곧 있을 미국 금리인상 같은건 없어?'): 발표 36시간 전~12시간 뒤인 FOMC·CPI·고용·금통위(공식 발표 시각) · 구글 뉴스에서 그 일정 낱말 제목 3건(최근 2일 · 최신순 — 발표 뒤엔 발표 뒤에 나온 결과 기사만, 192차) · 30분마다(발표 뒤 2시간은 10분) · 받기에 실패하면 직전 기사", async () => {
  const cal = await import('./calendar.mjs');
  const kst = (s) => Date.parse(s + '+09:00');
  // 발표 시각(한국) — FOMC 12/10 04:00 · CPI 12/10 22:30 · 고용 12/4 22:30 · 금통위 11/26 10:00(쯤) · 서머타임이면 한 시간 앞
  const ev = cal.marketEvents('20261101', '20270430');
  const atOf = (d, w) => ev.find((e) => e.d === d && e.w === w).at;
  assert.deepEqual([atOf('20261209', 'FOMC'), atOf('20261210', '미국 CPI'), atOf('20261204', '미국 고용'), atOf('20261126', '금통위'), atOf('20270413', '미국 CPI')],
    [kst('2026-12-10T04:00:00'), kst('2026-12-10T22:30:00'), kst('2026-12-04T22:30:00'), kst('2026-11-26T10:00:00'), kst('2027-04-13T21:30:00')]);
  assert.ok(ev.filter((e) => /휴장|만기|조기 폐장|늦은 개장/.test(e.w)).every((e) => e.at === undefined), '발표가 아닌 일정은 시각 없음');
  const ids = (ms) => cal.macroEvents(ms).map((e) => e.id);
  assert.deepEqual(ids(kst('2026-12-08T15:59:00')), [], '36시간 전 앞은 없음');
  assert.deepEqual(ids(kst('2026-12-08T16:00:00')), ['FOMC-20261209'], 'FOMC 36시간 전부터');
  assert.deepEqual(ids(kst('2026-12-09T10:29:00')), ['FOMC-20261209'], 'CPI는 아직');
  assert.deepEqual(ids(kst('2026-12-09T11:00:00')), ['FOMC-20261209', '미국 CPI-20261210'], '둘 다 · 발표 순');
  assert.deepEqual(ids(kst('2026-12-10T15:59:00')), ['FOMC-20261209', '미국 CPI-20261210'], '발표 뒤 12시간까지');
  assert.deepEqual(ids(kst('2026-12-10T16:00:00')), ['미국 CPI-20261210'], '12시간 지나면 뺌');
  assert.deepEqual(ids(kst('2026-12-11T10:30:00')), [], 'CPI도 12시간 뒤 끝');
  assert.deepEqual(ids(kst('2026-11-25T10:00:00')), ['금통위-20261126'], '금통위');
  assert.deepEqual(cal.macroEvents(kst('2026-12-09T11:00:00'))[0], { id: 'FOMC-20261209', w: 'FOMC', t: 'FOMC 금리 결정', m: 'US', kd: '20261210', b: '새벽 4시 FOMC 금리 결정', at: kst('2026-12-10T04:00:00') });
  // 다시 받을 때
  const E = cal.macroEvents(kst('2026-12-09T11:00:00'));
  const P = (ms, list = E.map((e) => e.id)) => ({ at: ms, items: list.map((id) => ({ id })) });
  const due = (p, ms, evs = E) => src.macroDue(p, evs, ms);
  assert.equal(due(null, kst('2026-12-09T11:00:00')), true, '처음');
  assert.equal(due({ at: kst('2026-12-09T11:00:00') }, kst('2026-12-09T11:01:00')), true, '목록이 없는 파일');
  assert.equal(due(P(kst('2026-12-09T11:00:00')), kst('2026-12-09T11:29:00')), false, '30분 안');
  assert.equal(due(P(kst('2026-12-09T11:00:00')), kst('2026-12-09T11:30:00')), true, '30분');
  assert.equal(due(P(kst('2026-12-09T11:00:00'), ['FOMC-20261209']), kst('2026-12-09T11:01:00')), true, '일정이 바뀌면 바로');
  assert.equal(due(P(kst('2026-12-10T03:55:00')), kst('2026-12-10T04:00:00')), true, '받은 뒤 발표 시각이 지나면 바로');
  assert.equal(due(P(kst('2026-12-10T04:16:00')), kst('2026-12-10T04:25:00')), false, '발표 뒤 10분 안(발표 15분 뒤에 받은 판)');
  assert.equal(due(P(kst('2026-12-10T04:16:00')), kst('2026-12-10T04:26:00')), true, '발표 뒤 2시간은 10분마다');
  assert.equal(due(P(kst('2026-12-10T04:00:30')), kst('2026-12-10T04:05:00')), true, '발표 직후 15분 안에 받은 판이면 회차마다(192차 — 12/10 04:00 회차엔 결과 기사가 아직 없었다)');
  assert.equal(due(P(kst('2026-12-10T04:14:59')), kst('2026-12-10T04:19:00')), true, '15분 안에 받은 판 — 한 번 더');
  assert.equal(due(P(kst('2026-12-10T04:15:00')), kst('2026-12-10T04:20:00')), false, '15분 뒤에 받은 판부터 10분 간격');
  assert.equal(due(P(kst('2026-12-10T03:50:00')), kst('2026-12-10T03:55:00')), false, '발표 전엔 회차마다 아님');
  assert.equal(due(P(kst('2026-12-10T06:05:00')), kst('2026-12-10T06:15:00')), false, '2시간 지나면 다시 30분');
  assert.equal(due(P(kst('2026-12-09T11:00:00')), kst('2026-12-09T12:00:00'), []), false, '일정이 없으면 안 받음');
  // 봇 — macro.json (발표 1시간 뒤 · FOMC 기사는 결과 먼저, CPI는 받기 실패 → 직전 기사)
  const NOW = kst('2026-12-10T05:00:00');
  const item = ([t, iso], i) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/m${i}</link><pubDate>${new Date(kst(iso)).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item>`;
  const feed = (list) => text(`<?xml version="1.0"?><rss><channel>${list.map(item).join('')}</channel></rss>`);
  const FOMC_NEWS = [['파월 기자회견 주목…연준 점도표 관심', '2026-12-09T09:00:00'], ['삼성전자, 美 모덱서스 인수 마무리', '2026-12-10T04:30:00'],
    ['FOMC 앞두고 원·달러 환율 하락', '2026-12-09T15:00:00'], ['[속보] 美 연준, 기준금리 0.25%p 인하', '2026-12-10T04:03:00'],
    ['내일 새벽 FOMC·엔비디아 빅데이…내년 인하 2번이면 비둘기[오미주]', '2026-12-10T04:40:00'], ['연준, 내년에도 또 내릴까?', '2026-12-10T04:35:00'],
    ['연준 점도표, 내년 인하 횟수 줄여', '2026-12-10T04:20:00'], ['파월, 추가 인하엔 신중한 입장', '2026-12-10T04:10:00'], ['연준 성명, 고용 둔화 언급', '2026-12-10T04:01:00'],
    // 발표 뒤 시각으로 다시 찍힌 예고 기사 다섯 — 최신 8건으로 자른 뒤에 거르면 결과 기사가 밀려난다(192차 — 거르기는 자르기 전)
    ['FOMC D-1, 시장은 숨죽여', '2026-12-10T04:45:00'], ['연준 결정 임박…환율 출렁', '2026-12-10T04:44:00'], ['FOMC 관전 포인트 셋', '2026-12-10T04:43:00'],
    ['오늘 밤 연준 회의 결과 나온다', '2026-12-10T04:42:00'], ['파월 입 앞둔 월가', '2026-12-10T04:41:00'],
    ['연준 금리 결정 앞두고 관망세 짙어진 뉴욕증시', '2026-12-09T20:00:00'], ['지난주 FOMC 의사록 분석', '2026-12-07T20:00:00']];
  const root = workspace();
  writeData(root, 'macro.json', { at: kst('2026-12-10T03:30:00'), items: [{ id: 'FOMC-20261209', heads: [] }, { id: '미국 CPI-20261210', heads: [{ t: '美 11월 CPI 발표 앞두고…', link: 'https://news.example.com/old', src: '테스트일보', ms: kst('2026-12-09T23:00:00') }] }] });
  const news = (m, u) => { const q = queryName(u); return q === 'FOMC 금리' ? feed(FOMC_NEWS) : q === '미국 소비자물가 CPI' ? text('fail', 500) : text(rss('', q)); };
  await pipeline(root, { news }, NOW, { macro: true });
  const M = read(root, 'macro.json');
  assert.equal(M.at, NOW, '받은 시각');
  assert.deepEqual(M.items.map((x) => [x.id, x.kd, x.b, x.at]), [['FOMC-20261209', '20261210', '새벽 4시 FOMC 금리 결정', kst('2026-12-10T04:00:00')], ['미국 CPI-20261210', '20261210', '밤 10시 30분 미국 CPI 발표', kst('2026-12-10T22:30:00')]]);
  assert.deepEqual(M.items[0].heads.map((h) => h.t), ['연준 점도표, 내년 인하 횟수 줄여', '파월, 추가 인하엔 신중한 입장', '[속보] 美 연준, 기준금리 0.25%p 인하'],
    '발표 뒤 — 발표 뒤에 나온 결과 기사만 최신순 3건(192차: 발표 뒤 시각으로 찍힌 예고 기사·물음 제목, 발표 전 기사는 뺌) · 일정 낱말 없는 제목·최근 2일 밖은 뺌');
  assert.deepEqual(Object.keys(M.items[0].heads[0]).sort(), ['link', 'ms', 'src', 't']);
  assert.equal(M.items[0].heads[0].ms, kst('2026-12-10T04:20:00'));
  assert.deepEqual(M.items[1].heads.map((h) => h.t), ['美 11월 CPI 발표 앞두고…'], '받기에 실패하면 직전 기사');
  assert.ok(NET.calls.some((u) => /news\.google\.com/.test(u) && /when%3A2d/.test(u) && /FOMC/.test(decodeURIComponent(u))), '검색어에 최근 2일');
  // 발표 전엔 최신순 그대로 · 10분 안엔 다시 안 받음
  const r2 = workspace();
  const CPI_NEWS = [['美 CPI 발표 앞두고 경계감', '2026-12-10T02:00:00'], ['지난달 미국 소비자물가 돌아보기', '2026-12-08T02:30:00']];
  const news2 = (m, u) => { const q = queryName(u); return q === 'FOMC 금리' ? feed(FOMC_NEWS) : q === '미국 소비자물가 CPI' ? feed(CPI_NEWS) : text(rss('', q)); };
  await pipeline(r2, { news: news2 }, kst('2026-12-10T03:00:00'), { macro: true });
  const M2 = read(r2, 'macro.json');
  assert.deepEqual(M2.items[0].heads.map((h) => h.t), ['연준 금리 결정 앞두고 관망세 짙어진 뉴욕증시', 'FOMC 앞두고 원·달러 환율 하락', '파월 기자회견 주목…연준 점도표 관심'], '발표 전 — 최신순(발행 시각이 지금보다 1시간 넘게 뒤인 기사는 뺌)');
  assert.deepEqual(M2.items[1].heads.map((h) => h.t), ['美 CPI 발표 앞두고 경계감'], '최근 2일 밖(12/8 02:30)은 뺌');
  await pipeline(root, { news }, NOW + 5 * MIN, { macro: true });
  assert.equal(read(root, 'macro.json').at, NOW, '발표 뒤 2시간 — 10분 안엔 다시 안 받음');
  const r3 = workspace();
  await pipeline(r3, { news }, NOW);
  assert.throws(() => read(r3, 'macro.json'), '단계를 끄면 없음');
  const r4 = workspace();
  NET.routes = routes({ news }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await quiet(() => run({ root: r4, now: NOW, refreshAll: true, calendar: false, themes: false, extWhy: false }));
  assert.equal(read(r4, 'macro.json').items.length, 2, '봇 기본은 켬');
});

await test("자회사 공시는 자회사의 일로(181차, AI 입력·결과 — 12/9 삼성전자 한 줄 진단 '모덱서스 인수 결정에도 불구하고 유상증자 등 공시 영향으로 하락': 그날 유상증자는 자회사 공시)", async () => {
  // 공시를 AI 글로
  assert.equal(src.discForAi({ tag: '증자·사채', title: '유상증자결정(종속회사의주요경영사항)' }), '[자회사 공시] 유상증자결정 — 이 회사가 아니라 자회사(종속회사)의 일');
  assert.equal(src.discForAi({ tag: 'M&A', title: '타법인주식및출자증권취득결정(자회사의주요경영사항)' }), '[자회사 공시] 타법인주식및출자증권취득결정 — 이 회사가 아니라 자회사(종속회사)의 일', '자회사의주요경영사항도');
  assert.equal(src.discForAi({ tag: 'M&A', title: '타법인주식및출자증권취득결정' }), '[M&A] 타법인주식및출자증권취득결정', '자체 공시는 그대로');
  assert.equal(src.discForAi({ title: '기업설명회(IR)개최(안내공시)' }), '[기타] 기업설명회(IR)개최(안내공시)', '태그 없으면 기타');
  // 결과 검사
  const SUBL = '  오늘 공시: [M&A] 타법인주식및출자증권취득결정 / [자회사 공시] 유상증자결정 — 이 회사가 아니라 자회사(종속회사)의 일\n  뉴스: [12/9] 삼성전자, 美 모덱서스 19조원에 인수';
  assert.equal(src.subMisread('모덱서스 인수 결정에도 불구하고 유상증자 등 공시 영향으로 하락', SUBL), '증자', '자회사 공시의 증자를 이 회사 일로');
  assert.equal(src.subMisread('자회사 유상증자 결정에 하락', SUBL), null, '자회사라고 밝히면 그대로');
  assert.equal(src.subMisread('종속회사 증자 부담에 하락', SUBL), null, '종속회사라고 밝혀도');
  assert.equal(src.subMisread('모덱서스 인수 부담에 하락', SUBL), null, '증자·감자 말이 없으면 그대로');
  assert.equal(src.subMisread('유상증자 결정에 급락', '  오늘 공시: [증자·사채] 유상증자결정\n  뉴스: (수집된 뉴스 없음)'), null, '자체 공시에 있으면 그대로');
  assert.equal(src.subMisread('유상증자 결정에 급락', '  오늘 공시: [자회사 공시] 감자결정 — 이 회사가 아니라 자회사(종속회사)의 일 / [증자·사채] 유상증자결정'), null, '자회사 마디 뒤의 자체 공시');
  assert.equal(src.subMisread('대규모 유상증자 우려에 하락', '  뉴스: [12/9] 가나, 3000억 유증 추진'), null, "기사의 '유증'");
  assert.equal(src.subMisread('감자 결정에 하락', '  오늘 공시: [자회사 공시] 감자결정 — 이 회사가 아니라 자회사(종속회사)의 일'), '감자', '감자도');
  assert.equal(src.subMisread('무상증자 기대에 상승', ''), '증자', '입력 어디에도 없으면');
  assert.deepEqual([src.subMisread('', 'x'), src.subMisread(null, null)], [null, null]);
  // 한 줄 진단 — 자체 공시 먼저·자회사 공시는 자회사의 일로 · 그 종목 줄만 보고 그 종목만 버림
  src.resetState(); src.setAiBudget(null);
  const reply = (o) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(o) }] } }] });
  const ask = async (o, fn) => { NET.routes = routes({ gemini: reply(o) }); NET.calls = []; NET.bodies = []; NET.blocked = []; const r = await quiet(fn); ask.lines = r.lines; return r.value; };
  const body = () => JSON.parse(NET.bodies.find((b, i) => isGemini(NET.calls[i]))).contents[0].parts[0].text;
  const D = (no, title, tag) => ({ date: '20261209', no, title, tag, key: true });
  const SE_D = { ok: true, items: [D('20261209800011', '유상증자결정(종속회사의주요경영사항)', '증자·사채'), D('20261209800009', '타법인주식및출자증권취득결정(종속회사의주요경영사항)', 'M&A'), D('20261209800008', '타법인주식및출자증권취득결정', 'M&A')] };
  const SE_N = { ok: true, items: [{ title: '삼성전자, 美 모덱서스 19조원에 인수', pubMs: T('2026-12-09T08:00:00+09:00'), link: 'https://news.example.com/se', source: '테스트일보' }] };
  const SE = { quote: { code: '005930', name: '삼성전자', market: 'KR', changePct: -2.41, marketStatus: 'OPEN', asOf: '2026-12-09T10:59:00+09:00' }, news: SE_N, disclosures: SE_D };
  const OT = { quote: { code: '000001', name: '가나', market: 'KR', changePct: -3.2, marketStatus: 'OPEN', asOf: '2026-12-09T10:59:00+09:00' }, news: { items: [] }, disclosures: { items: [D('20261209000001', '유상증자결정', '증자·사채')] } };
  const now = T('2026-12-09T11:00:00+09:00');
  const got = await ask({ items: [{ no: 1, headline: '모덱서스 인수 결정에도 불구하고 유상증자 등 공시 영향으로 하락' }, { no: 2, headline: '유상증자 결정에 하락' }] }, () => src.aiStockBriefs([SE, OT], now));
  assert.deepEqual(Object.keys(got || {}), ['000001'], '자회사 공시의 증자를 쓴 삼성전자만 버림 — 가나는 자체 공시(다른 종목 줄의 유상증자는 안 셈)');
  assert.ok(ask.lines.some((l) => l.includes("한 줄 진단 버림(005930 — 자회사 공시의 '증자'를 이 회사 일로): 모덱서스 인수")), ask.lines.join(' | '));
  const p1 = body();
  assert.ok(p1.includes('  오늘 공시: [M&A] 타법인주식및출자증권취득결정 / [자회사 공시] 유상증자결정 — 이 회사가 아니라 자회사(종속회사)의 일\n'), '자체 공시 먼저 · 2건까지: ' + p1);
  assert.ok(p1.includes('  오늘 공시: [증자·사채] 유상증자결정\n'), '자체 공시는 그대로');
  const ok2 = await ask({ items: [{ no: 1, headline: '모덱서스 인수 결정 속 반도체 약세에 하락' }, { no: 2, headline: '유상증자 결정에 하락' }] }, () => src.aiStockBriefs([SE, OT], now));
  assert.deepEqual(Object.keys(ok2 || {}), ['005930', '000001'], '증자를 안 쓰면 그대로');
  // 종합분석 — 공시 줄도 자회사의 일로 · 결과 버림
  const quote = { ok: true, code: '005930', market: 'KR', name: '삼성전자', price: 100000, changePct: -2.41, high: 103000, low: 99000, marketStatus: 'CLOSE', asOf: '2026-12-09T15:30:00+09:00' };
  const SA = (h, extra = {}) => ({ headline: h, summary: '모덱서스 인수 소식에도 반도체 업종 약세로 하락', factors: ['반도체 업종 약세'], outlook: '인수 세부 조건 확인 필요', ...extra });
  const analyze = () => src.aiStockAnalysis({ quote, news: SE_N, flow: null, history: null, disclosures: SE_D, schedule: [], now: T('2026-12-09T16:00:00+09:00') });
  assert.equal(await ask(SA('모덱서스 인수에도 유상증자 공시 영향으로 하락'), analyze), null, '종합분석 — 진단');
  assert.ok(ask.lines.some((l) => l.includes("종합분석 버림(005930 — 자회사 공시의 '증자'를 이 회사 일로): 모덱서스 인수에도")), ask.lines.join(' | '));
  const p2 = body();
  assert.ok(p2.includes('- 오늘 [자회사 공시] 유상증자결정 — 이 회사가 아니라 자회사(종속회사)의 일\n') && p2.includes('- 오늘 [M&A] 타법인주식및출자증권취득결정\n'), '종합분석 공시 줄: ' + p2.slice(0, 1500));
  assert.equal(await ask(SA('반도체 업종 약세로 하락', { factors: ['유상증자에 따른 지분 희석 우려'] }), analyze), null, '종합분석 — 요인');
  assert.equal((await ask(SA('반도체 업종 약세로 하락', { factors: ['자회사 유상증자 참여 부담'] }), analyze))?.headline, '반도체 업종 약세로 하락', '자회사라고 밝히면 그대로');
  assert.equal((await ask(SA('반도체 업종 약세로 하락'), analyze))?.headline, '반도체 업종 약세로 하락', '증자 말이 없으면 그대로');
  // 도움말
  assert.ok(fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8').includes('자회사(종속회사) 공시는 AI에게 ‘자회사의 일’이라고 밝혀 넘기고'), '도움말');
});

await test('뉴스·공시는 그 시장이 움직이는 시간대엔 회차마다(182차, 국내 평일 07~20시·미국 평일 04~20시 뉴욕 — 그 밖엔 15분) · 구글 결과는 100건까지 읽고 기사 8건이 차면 같은 소식 비교를 멈춤(남는 것은 다 비교한 것과 같게)', async () => {
  // ① 시간대 — 한국 시각으로 넣음(뉴욕 = 한국 - 14시간, 여름엔 - 13시간)
  const k = (s) => T(`${s}:00+09:00`);
  assert.deepEqual(['2026-12-09T06:59', '2026-12-09T07:00', '2026-12-09T19:59', '2026-12-09T20:00', '2026-12-12T12:00', '2026-12-13T12:00'].map((s) => bud.fastNews('KR', k(s))),
    [false, true, true, false, false, false], '국내 평일 07:00~19:59 · 토·일은 아님');
  assert.deepEqual(['2026-12-09T17:59', '2026-12-09T18:00', '2026-12-10T09:59', '2026-12-10T10:00', '2026-12-12T09:00', '2026-12-12T20:00', '2026-12-15T03:00'].map((s) => bud.fastNews('US', k(s))),
    [false, true, true, false, true, false, true], '미국 평일 뉴욕 04:00~19:59(겨울 한국 18:00~다음 날 09:59) · 토요일 아침은 뉴욕 금요일 저녁 · 뉴욕 토요일은 아님');
  assert.deepEqual(['2026-10-15T16:59', '2026-10-15T17:00'].map((s) => bud.fastNews('US', k(s))), [false, true], '여름(뉴욕 서머타임)엔 한국 17:00부터');
  // ② 회차 — 10/15(목) 12:06 국내 장 시간대: 국내 뉴스·공시는 회차마다 · 미국 뉴스(뉴욕 23:06)·과거시세·수급은 아님 · 21:06엔 거꾸로 · 주말은 15분마다
  const LIST_RE = /opendart\.fss\.or\.kr\/api\/list\.json/;
  const stockQ = () => NET.calls.filter((u) => STOCK_NEWS_RE.test(decodeURIComponent(u))).map(queryName).sort();
  await withDartKey(async () => {
    const root = workspace(), opt = { refreshAll: false, fast: true };
    await pipeline(root, {}, NOW_KR, opt);                                            // 12:00 — 모두 받는 시각
    assert.deepEqual([callsTo(LIST_RE), stockQ().length], [2, 3]);
    await pipeline(root, {}, NOW_KR + 6 * MIN, opt);                                  // 12:06
    assert.deepEqual([callsTo(LIST_RE), stockQ(), callsTo(HIST_RE), callsTo(STOCK_TREND_RE)], [2, ['SK하이닉스', '삼성전자'], 0, 0], '국내 공시·뉴스는 회차마다');
    await pipeline(root, {}, NOW_KR + (9 * 60 + 6) * MIN, opt);                       // 21:06 — 국내는 15분마다 · 미국은 뉴욕 08:06(프리마켓)이라 회차마다
    assert.deepEqual([callsTo(LIST_RE), stockQ().length], [0, 1]);
    assert.match(stockQ()[0], /AAPL/);
    await pipeline(root, {}, T('2026-10-17T03:06:00Z'), opt);                         // 토 12:06 — 모두 15분마다
    assert.deepEqual([callsTo(LIST_RE), stockQ().length], [0, 0], '주말엔 15분마다');
    await pipeline(root, {}, T('2026-10-17T03:15:00Z'), opt);
    assert.deepEqual([callsTo(LIST_RE), stockQ().length], [2, 3], '15분 눈금엔 모두');
  });
  // 봇 기본은 켬(update.yml은 옵션 없이 부름) — 12:06에 국내 뉴스를 받음 · 끄면(자체 테스트 기본) 안 받음
  const r0 = workspace();
  await pipeline(r0, {}, NOW_KR, { refreshAll: false });
  NET.routes = routes({}); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await quiet(() => run({ root: r0, now: NOW_KR + 6 * MIN }));
  assert.equal(stockQ().length, 2, '봇 기본 — 장 시간대 국내 뉴스는 회차마다');
  await pipeline(r0, {}, NOW_KR + 12 * MIN, { refreshAll: false });
  assert.equal(stockQ().length, 0, '끄면 15분마다');
  // ③ 구글 결과 100건 — 가장 새 기사가 50번째로 와도 들어온다 · 같은 소식은 앞선 모든 기사와 비교(A~B·B~C면 C도 뺌 — 남은 것끼리만 보면 C가 남음) ·
  //    시세 안내는 뒤로(기사 8건이 차면 빠짐)
  const base = Date.parse(RSS_PUB), at = (m) => new Date(base + m * MIN).toUTCString();
  const W1 = ['반도체', '배터리', '로봇팔', '바이오', '조선소', '방산업', '원전용', '자동차', '게임기', '통신망'], W2 = ['미국행', '유럽산', '일본발', '중동권', '인도향', '남미쪽'];
  const rows = Array.from({ length: 60 }, (_, i) => [`삼성전자 ${W1[i % 10]}${W2[Math.floor(i / 10)]} 협력`, at(-i)]);
  rows[41] = ['삼성전자 가나다라마바사아', at(40)];
  rows[42] = ['삼성전자 가나다라마바사아자차카타파하거너', at(39)];
  rows[43] = ['삼성전자 자차카타파하거너더', at(38)];
  rows[45] = ['삼성전자, 3.2% 상승 마감', at(45)];
  rows[49] = ['삼성전자 차세대 메모리 양산 돌입', at(50)];
  const xml = `<?xml version="1.0"?><rss><channel>${rows.map(([t, p], i) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/g${i}</link><pubDate>${p}</pubDate><source url="https://news.example.com">테스트일보</source></item>`).join('')}</channel></rss>`;
  const r3 = workspace();
  await pipeline(r3, { news: (m, u) => text(queryName(u) === '삼성전자' ? xml : rss('', queryName(u))) });
  assert.deepEqual(read(r3, 'news.json')['005930'].items.map((x) => x.title), ['삼성전자 차세대 메모리 양산 돌입', '삼성전자 가나다라마바사아', ...rows.slice(0, 6).map((x) => x[0])]);
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('국내 종목은 평일 아침 7시~저녁 8시, 미국 종목은 프리마켓~애프터마켓(평일 뉴욕 4시~20시, 한국 시각 겨울 18시~다음 날 10시) — 엔 5분마다, 그 밖엔 15분마다'), '도움말');
  assert.ok(!help.includes('공시는 봇이 15분마다'), '도움말 — 15분마다만이라는 말 없음');
});

await test('장중에 나온 내 종목 주요 공시·[단독]도 텔레그램으로 바로(183차, 12/9 사용자 \'정보를 누가 더 빨리 얻느냐\' — config/alerts.json live: false면 장 마감 뒤 것만) · 머리 \'[장중 새 소식 …]\'', async () => {
  const al = await import(new URL('./alerts.mjs', import.meta.url));
  const at = (hm, d = '2026-12-09') => T(`${d}T${hm}:00+09:00`);
  const quotes = [{ ok: true, code: '042660', name: '한화오션', market: 'KR' }, { ok: true, code: '005930', name: '삼성전자', market: 'KR' }];
  const disc = { '042660': { ok: true, items: [{ title: '단일판매ㆍ공급계약체결', date: '20261209', no: '20261209800092', tag: '계약', key: true, seen: at('09:30') }] } };
  const news = { '005930': { items: [{ title: '[단독] 삼성전자, 美 모덱서스 인수 마무리 수순', pubMs: at('10:02'), link: 'https://news.example.com/x', source: '테스트일보' }] } };
  // ① 고르기 — 기본은 장중 것도 · live: false면 장중 것은 아님
  const picks = al.nightPicks(quotes, news, disc, at('10:05'));
  assert.deepEqual(picks.map((x) => x.t), ['[공시] 한화오션 단일판매ㆍ공급계약체결', '[단독] 삼성전자, 美 모덱서스 인수 마무리 수순']);
  assert.deepEqual(al.nightPicks(quotes, news, disc, at('10:05'), '', new Map(), false), [], '장중 것 끔');
  assert.deepEqual(al.nightPicks(quotes, news, disc, at('10:05'), '2026-12-09', new Map(), false).map((x) => x.t), picks.map((x) => x.t), '꺼 두어도 봇이 확인한 휴장일의 낮 것은 보냄(장이 안 열린 날)');
  assert.deepEqual([al.liveOn(null), al.liveOn({}), al.liveOn({ live: true }), al.liveOn({ live: false }), al.liveOn({ live: 'false' })], [true, true, true, false, false], 'false만 끔');
  // ② 머리 — 국내 정규장 시간이면 '장중 새 소식', 마감 시각부터·봇이 확인한 휴장일엔 '장 마감 뒤 새 소식'
  assert.equal(al.nightText(picks, at('10:05')).split('\n')[0], '[장중 새 소식 10:05]');
  assert.equal(al.nightText(picks, at('15:30')).split('\n')[0], '[장 마감 뒤 새 소식 15:30]', '마감 시각부터');
  assert.equal(al.nightText(picks, at('10:05'), '2026-12-09').split('\n')[0], '[장 마감 뒤 새 소식 10:05]', '휴장일');
  // ③ 실행 — 10:05 바로 · 한 번만 · 휴장일 머리 · 설정에서 끄면 장중 것은 안 보냄(마감 뒤에도)
  const ENV = { TELEGRAM_BOT_TOKEN: '123:TEST', TELEGRAM_CHAT_ID: '42' };
  const OK_TG = [{ re: /api\.telegram\.org\/bot[^/]+\/sendMessage/, fn: () => json({ ok: true, result: {} }) }];
  const ws = (closed = {}, cfg = null) => {
    const r = workspace();
    writeData(r, 'quotes.json', { quotes, closed }); writeData(r, 'news.json', news); writeData(r, 'disclosures.json', disc);
    if (cfg) fs.writeFileSync(path.join(r, 'config', 'alerts.json'), JSON.stringify(cfg));
    return r;
  };
  NET.calls = []; NET.bodies = []; NET.routes = OK_TG;
  const root = ws();
  assert.equal(await al.runNightNews({ root, now: at('10:05'), env: ENV }), '보냄 2');
  assert.equal(JSON.parse(NET.bodies[0]).text, ['[장중 새 소식 10:05]', '[공시] 한화오션 단일판매ㆍ공급계약체결 — DART 09:30', 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261209800092',
    '[단독] 삼성전자, 美 모덱서스 인수 마무리 수순 — 테스트일보 10:02', 'https://news.example.com/x', 'https://rok-ljm.github.io/RealTime_StockNews/'].join('\n'));
  assert.equal(await al.runNightNews({ root, now: at('10:10'), env: ENV }), '새 소식 없음', '한 번만');
  assert.equal(await al.runNightNews({ root: ws({ KR: '2026-12-09' }), now: at('10:05'), env: ENV }), '보냄 2');
  assert.equal(JSON.parse(NET.bodies.at(-1)).text.split('\n')[0], '[장 마감 뒤 새 소식 10:05]', '봇이 확인한 휴장일');
  const off = ws({}, { live: false });
  assert.equal(await al.runNightNews({ root: off, now: at('10:05'), env: ENV }), '새 소식 없음', 'live: false — 장중 것은 안 보냄');
  assert.equal(await al.runNightNews({ root: off, now: at('15:35'), env: ENV }), '새 소식 없음', '마감 뒤에도 장중에 나온 것은 아님');
  await al.runTest({ root: off, now: at('15:40'), env: ENV });
  assert.match(JSON.parse(NET.bodies.at(-1)).text, /새 소식 — 내 종목 주요 공시·\[단독\] 기사가 들어오는 대로\(장중 것은 꺼 둠 · 밤 22시/, '연결 확인에 꺼 둠 표시');
  // ④ 저장소 설정·도움말
  const repoCfg = JSON.parse(fs.readFileSync(new URL('../config/alerts.json', import.meta.url), 'utf8'));
  assert.equal(repoCfg.live, true, '저장소 설정은 켬');
  assert.match(repoCfg['설명'], /live\(183차\): 장중에 나온 내 종목 주요 공시·\[단독\]도 바로 보낼지/);
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('장중에 나온 것도 바로 보내요(머리 ‘[장중 새 소식 10:05]’'), '도움말');
  assert.ok(!help.includes('장중에 나온 소식은 화면에서 보도록 보내지 않고'), '예전 말 없음');
  NET.routes = [];
});

// ---------- 184차 — 종목 뉴스 보충(네이버 증권·야후 파이낸스) ----------
await test('종목 뉴스는 네이버 증권(국내)·야후 파이낸스(미국)의 종목 기사 목록도 함께 받는다(184차, 12/9 사용자 \'주식은 정보를 누가 더 빨리 얻느냐\' — 12/8 새 기사가 들어오기까지 국내 중앙 20.5분·미국 49분) · 기사 꼴이 아니면 버리고 못 받거나 4초 넘게 걸리면 구글 결과만', async () => {
  const now = Date.now(), at = (min) => Math.floor((now - min * MIN) / MIN) * MIN, atS = (min) => Math.floor((now - min * MIN) / 1000) * 1000;
  const stamp = (ms) => new Date(ms + 9 * 3600e3).toISOString().replace(/\D/g, '').slice(0, 12);
  assert.equal(src.kstStamp('202612091003'), T('2026-12-09T10:03:00+09:00'), '네이버 시각은 한국 시각 12자리');
  assert.deepEqual(['2026-12-09 10:03', '20261209100', '', null].map((s) => Number.isNaN(src.kstStamp(s))), [true, true, true, true]);
  // ① 네이버 — 묶음([{ total, items }]) 안이든 다른 꼴({ result: { list } }) 안이든 기사 꼴(매체 번호·기사 번호·시각·제목)이면 읽고, 같은 기사는 한 번만
  const art = (o, a, min, title, more = {}) => ({ officeId: o, articleId: a, officeName: '한국경제', datetime: stamp(now - min * MIN), title, ...more });
  const body = [
    { total: 2, items: [art('015', '0005012345', 20, '삼성전자, HBM4 엔비디아 공급 확정'), art('015', '0005012345', 20, '삼성전자, HBM4 엔비디아 공급 확정')] },
    { total: 1, items: [art(15, 5012399, 30, '삼성전자 &quot;파운드리 2나노&quot; 수주…', { titleFull: '삼성전자 &quot;파운드리 2나노&quot; 수주 연내 본격화', officeName: '<b>매일경제</b>' })] },
    { total: 2, items: [art('009', '0005400001', 40, '삼성전자 노조와 임금 협상', { titleFull: '삼성전자 노조와 임금 협상 — 부제가 붙은 글' }), art('009', '0005400007', 45, '삼성전자 노사 합의…', { titleFull: '전혀 다른 글' })] },
    { total: 6, items: [art('', '0005400002', 10, '삼성전자 매체 번호 없음'), art('009', 'A12', 10, '삼성전자 기사 번호 꼴 아님'), { ...art('009', '0005400003', 10, '삼성전자 시각 꼴 아님'), datetime: '2026-12-09 10:03' },
      art('009', '0005400004', -60, '삼성전자 1시간 뒤 시각'), art('009', '0005400005', 8 * 1440, '삼성전자 8일 전 기사'), art('009', '0005400006', 5, '  <b></b> ')] },
  ];
  const nest = { result: { list: [art('008', '0004999999', 50, 'SK하이닉스, 美 공장 가동')] } };
  NET.routes = routes({ naverNews: (code) => json(code === '005930' ? body : nest) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
  const nv = await src.naverStockNews('005930', now);
  assert.deepEqual(nv.map((x) => [x.title, x.source, x.link, x.pubMs]), [
    ['삼성전자, HBM4 엔비디아 공급 확정', '한국경제', 'https://n.news.naver.com/mnews/article/015/0005012345', at(20)],
    ['삼성전자 "파운드리 2나노" 수주 연내 본격화', '매일경제', 'https://n.news.naver.com/mnews/article/015/0005012399', at(30)],
    ['삼성전자 노조와 임금 협상', '한국경제', 'https://n.news.naver.com/mnews/article/009/0005400001', at(40)],
    ['삼성전자 노사 합의…', '한국경제', 'https://n.news.naver.com/mnews/article/009/0005400007', at(45)],
  ], '줄인 제목(…)이고 전체 제목이 그 앞부분으로 시작할 때만 전체 제목 · 숫자 번호는 자릿수 맞춤 · 꼴이 아니거나 10분 넘게 뒤·7일 넘게 지난 시각은 버림');
  assert.equal(nv[0].time, new Date(at(20)).toLocaleString('ko-KR', { timeZone: 'Asia/Seoul', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }), '시각 글자는 구글 기사와 같은 꼴');
  assert.equal(nv[0].sentiment.tone, src.tagSentiment('삼성전자, HBM4 엔비디아 공급 확정').tone);
  assert.deepEqual((await src.naverStockNews('000660', now)).map((x) => [x.title, x.link]), [['SK하이닉스, 美 공장 가동', 'https://n.news.naver.com/mnews/article/008/0004999999']], '다른 꼴 안이어도 찾음');
  assert.equal(callsTo(/m\.stock\.naver\.com\/api\/news\/stock\/005930\?pageSize=20&page=1$/), 1);
  // ② 야후 — RSS 기사 중 제목·http(s) 주소·시각이 맞는 것 · 출처는 주소의 사이트(야후에 실린 것은 'Yahoo Finance')
  const yRss = (rows) => `<?xml version="1.0"?><rss><channel><title>Yahoo! Finance: AAPL News</title>${rows.map(([t, l, min]) => `<item><title>${t}</title><link>${l}</link>${min == null ? '' : `<pubDate>${new Date(now - min * MIN).toUTCString()}</pubDate>`}<guid isPermaLink="false">g</guid></item>`).join('')}</channel></rss>`;
  NET.routes = routes({ yahooNews: () => text(yRss([
    ['Apple (AAPL) shares climb after iPhone 18 demand report', 'https://finance.yahoo.com/news/apple-shares-climb-140000123.html?.tsrc=rss', 15],
    ['Apple &amp; Google AI deal: what it means for AAPL', 'https://www.fool.com/investing/2026/12/09/apple-google/', 25],
    ['AAPL bad link', 'javascript:alert(1)', 5], ['AAPL relative link', '/news/rel.html', 5], ['AAPL no date', 'https://finance.yahoo.com/news/no-date.html', null],
    ['AAPL old news', 'https://finance.yahoo.com/news/old.html', 8 * 1440], ['AAPL future', 'https://finance.yahoo.com/news/future.html', -60], ['', 'https://finance.yahoo.com/news/empty.html', 5],
  ])) }); NET.calls = [];
  const yh = await src.yahooStockNews('AAPL', now);
  assert.deepEqual(yh.map((x) => [x.title, x.source, x.link, x.pubMs]), [
    ['Apple (AAPL) shares climb after iPhone 18 demand report', 'Yahoo Finance', 'https://finance.yahoo.com/news/apple-shares-climb-140000123.html?.tsrc=rss', atS(15)],
    ['Apple & Google AI deal: what it means for AAPL', 'fool.com', 'https://www.fool.com/investing/2026/12/09/apple-google/', atS(25)],
  ]);
  assert.equal(callsTo(/feeds\.finance\.yahoo\.com\/rss\/2\.0\/headline\?s=AAPL&region=US&lang=en-US$/), 1);
  // ③ 종목 뉴스(getNews) — 구글 결과와 합쳐 최신순 · 같은 소식은 하나만 · 관련도 거르기도 같음 · 3건이 안 돼 넓혀 찾아도 보충 기사는 남음
  const gRss = (rows) => `<?xml version="1.0"?><rss><channel>${rows.map(([t, min]) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/${encodeURIComponent(t)}</link><pubDate>${new Date(now - min * MIN).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item>`).join('')}</channel></rss>`;
  const krG = gRss([['삼성전자, 3분기 영업이익 10조 돌파', 50], ['삼성전자 HBM4 엔비디아 공급 확정', 22]]);
  const krN = [{ total: 3, items: [art('015', '0005012345', 20, '삼성전자, HBM4 엔비디아 공급 확정'), art('015', '0005012401', 10, '반도체 업황 회복 기대감 커져'), art('011', '0004400001', 5, '삼성전자, 美 텍사스 공장 2나노 양산 돌입', { officeName: '서울경제' })] }];
  src.resetState();
  NET.routes = routes({ news: () => text(krG), naverNews: (code) => json(code === '005930' ? krN : []) }); NET.calls = []; NET.blocked = [];
  const kr = await src.getNews({ code: '005930', market: 'KR', name: '삼성전자' });
  assert.equal(kr.ok, true);
  assert.deepEqual(kr.items.map((x) => [x.title, x.source]), [
    ['삼성전자, 美 텍사스 공장 2나노 양산 돌입', '서울경제'],
    ['삼성전자, HBM4 엔비디아 공급 확정', '한국경제'],
    ['삼성전자, 3분기 영업이익 10조 돌파', '테스트일보'],
  ], '네이버 기사가 먼저(더 새것) · 구글의 같은 소식은 하나만 · 종목 이름 없는 기사는 뺌');
  assert.equal(callsTo(/m\.stock\.naver\.com\/api\/news\/stock\/005930\?/), 1);
  assert.equal(callsTo(/feeds\.finance\.yahoo\.com/), 0, '국내 종목은 야후 안 부름');
  src.resetState();
  NET.routes = routes({ news: () => text(gRss([['삼성전자, 3분기 영업이익 10조 돌파', 50]])), naverNews: () => json([{ items: [art('011', '0004400001', 5, '삼성전자, 美 텍사스 공장 2나노 양산 돌입', { officeName: '서울경제' })] }]) }); NET.calls = [];
  const kr2 = await src.getNews({ code: '005930', market: 'KR', name: '삼성전자' });
  assert.deepEqual(kr2.items.map((x) => x.title), ['삼성전자, 美 텍사스 공장 2나노 양산 돌입', '삼성전자, 3분기 영업이익 10조 돌파'], '넓혀 찾은 뒤에도 네이버 기사는 남음');
  assert.equal(callsTo(/news\.google\.com\/rss\/search/), 2, '3건이 안 돼 넓혀 한 번 더 찾음');
  // ④ 네이버를 못 받거나 못 읽으면 구글 결과만(그 종목 뉴스는 받은 것으로)
  for (const bad of [() => text('<html>점검 중</html>'), () => text('err', 500), () => { throw new TypeError('fetch failed'); }, () => json({ items: [{ title: '삼성전자 기사 꼴 아님' }] })]) {
    src.resetState();
    NET.routes = routes({ news: () => text(krG), naverNews: bad }); NET.calls = [];
    const r = await src.getNews({ code: '005930', market: 'KR', name: '삼성전자' });
    assert.equal(r.ok, true);
    assert.deepEqual(r.items.map((x) => x.title), ['삼성전자 HBM4 엔비디아 공급 확정', '삼성전자, 3분기 영업이익 10조 돌파'], '구글 결과만');
  }
  // ⑤ 미국 종목은 야후 — 구글 결과와 합침, 네이버는 안 부름
  src.resetState();
  NET.routes = routes({ news: () => text(gRss([['Apple (AAPL) stock slips as iPhone sales slow', 60]])), yahooNews: (sym) => text(yRss(sym === 'AAPL' ? [['Apple (AAPL) shares climb after iPhone 18 demand report', 'https://finance.yahoo.com/news/apple-shares-climb-140000123.html', 15]] : [])) }); NET.calls = [];
  const us = await src.getNews({ code: 'AAPL', market: 'US', name: '애플' });
  assert.deepEqual(us.items.map((x) => [x.title, x.source]), [['Apple (AAPL) shares climb after iPhone 18 demand report', 'Yahoo Finance'], ['Apple (AAPL) stock slips as iPhone sales slow', '테스트일보']]);
  assert.equal(callsTo(/feeds\.finance\.yahoo\.com\/rss\/2\.0\/headline\?s=AAPL&/), 1);
  assert.equal(callsTo(/m\.stock\.naver\.com\/api\/news/), 0, '미국 종목은 네이버 안 부름');
  // ⑥ 봇 회차 — news.json에 네이버 기사가 구글 기사와 함께(더 새것이 먼저)
  const root = workspace();
  const r6 = await pipeline(root, { naverNews: (code) => json(code === '005930' ? [{ total: 1, items: [art('015', '0005012345', 20, '삼성전자, HBM4 엔비디아 공급 확정')] }] : []) });
  const n6 = read(root, 'news.json')['005930'].items;
  assert.deepEqual([n6[0].title, n6[0].link, n6[0].source], ['삼성전자, HBM4 엔비디아 공급 확정', 'https://n.news.naver.com/mnews/article/015/0005012345', '한국경제'], r6.lines.join('\n').slice(-600));
  assert.ok(n6.length > 1 && n6.slice(1).every((x) => x.source === '테스트일보'), '구글 기사도 함께');
  assert.equal(NET.blocked.length, 0, `차단된 호출: ${NET.blocked.join(', ')}`);
  // ⑦ 보충은 4초까지만 기다린다(구글과 함께 받으니 회차가 늘지 않게) — 응답이 없으면 4초에 끊고 빈 목록
  const hang = (code, u, o) => new Promise((res, rej) => o.signal.addEventListener('abort', () => rej(new Error('aborted'))));
  NET.routes = routes({ naverNews: hang, yahooNews: hang });
  const t0 = Date.now();
  const got = await Promise.all([src.naverStockNews('005930', now).catch(() => 'x'), src.yahooStockNews('AAPL', now).catch(() => 'x')]);
  const dt = Date.now() - t0;
  assert.deepEqual(got, ['x', 'x']);
  assert.ok(dt >= 3500 && dt < 7000, `4초에 끊음(${dt}ms)`);
  // ⑧ 텔레그램 새 소식 — 같은 [단독]을 네이버(먼저 들어옴)·구글(다음 회차) 두 곳에서 받아 제목이 조금 달라도 한 번만 · 다른 소식은 그대로
  const al = await import(new URL('./alerts.mjs', import.meta.url));
  const atK = (hm) => T(`2026-12-09T${hm}:00+09:00`);
  const qs = [{ ok: true, code: '005930', name: '삼성전자', market: 'KR' }, { ok: true, code: '000660', name: 'SK하이닉스', market: 'KR' }];
  const sentN = new Map([['N:[단독] 삼성전자, 美 모덱서스 인수 마무리 수순', atK('10:05')]]);
  const nws = { '005930': { items: [
    { title: '[단독] 삼성전자 美 모덱서스 인수 마무리 수순', pubMs: atK('10:02'), link: 'https://news.example.com/g', source: '테스트일보' },
    { title: '[단독] 삼성전자, 파운드리 2나노 고객 추가 확보', pubMs: atK('10:06'), link: 'https://n.news.naver.com/mnews/article/015/0005012399', source: '한국경제' },
  ] } };
  assert.deepEqual(al.nightPicks(qs, nws, {}, atK('10:10'), '', sentN).map((x) => x.t), ['[단독] 삼성전자, 파운드리 2나노 고객 추가 확보'], '보낸 것과 같은 소식은 제목이 조금 달라도 뺌');
  assert.equal(al.nightPicks(qs, nws, {}, atK('10:10')).length, 2, '보낸 것이 없으면 둘 다');
  const both = { '005930': { items: [{ title: '[단독] 삼성전자, 美 모덱서스 인수 마무리 수순', pubMs: atK('10:01'), link: 'https://n.news.naver.com/mnews/article/015/0005012345', source: '한국경제' }] },
    '000660': { items: [{ title: '[단독] 삼성전자 美 모덱서스 인수 마무리 수순', pubMs: atK('10:02'), link: 'https://news.example.com/g', source: '테스트일보' }] } };
  assert.deepEqual(al.nightPicks(qs, both, {}, atK('10:10')).map((x) => x.t), ['[단독] 삼성전자, 美 모덱서스 인수 마무리 수순'], '한 번에 들어온 같은 소식도 하나만(먼저 것)');
  // ⑨ 도움말
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('기사는 구글 뉴스 검색과 함께 국내 종목은 네이버 증권, 미국 종목은 야후 파이낸스의 종목 기사 목록에서도 받아요'), '도움말');
  assert.ok(help.includes('무료 공개 데이터(네이버·야후 금융, 구글 뉴스·네이버 증권·야후 파이낸스 기사, 전자공시 OpenDART)'), '도움말 첫머리 출처');
  assert.ok(!help.includes('기사는 구글 뉴스 검색에 잡힌 뒤에야 받을 수 있어'), '예전 말 없음');
  src.resetState();
  NET.routes = [];
});

await test('개장 첫 눈금(09:00:10)은 개장 전에 시작한 회차가 받고 끝 — 바로 뒤 09:00 회차가 뉴스·공시·AI·텔레그램을 돈다(185차, 12/9 사용자 \'주식은 정보를 누가 더 빨리 얻느냐\' — 전엔 08:55 회차가 09:00:10~09:14:10을 이어 받아 09:00·09:05 회차가 취소되고 뉴스·공시가 08:45~09:15 30분 동안 안 바뀌었다, 12/4·12/7~12/9) · 시작 시각은 워크플로가 BURST_T0로 · 모르면 다음 5분 눈금 직전까지', async () => {
  const at = (hms, d = '2026-12-10') => T(`${d}T${hms}+09:00`);
  const q = (status = 'PREOPEN') => ({ quotes: [{ code: '005930', market: 'KR', ok: true, marketStatus: status }] });
  const plan = burst.burstPlan, s0855 = at('08:55:50'), s0901 = at('09:01:05');
  // ① 08:55 회차(개장 전에 이 단계를 시작) — 08:56:10~09:00:10을 받고 그다음 눈금에서 끝
  assert.deepEqual(plan(at('08:55:50'), q(), s0855), { at: at('08:56:10') }, '개장 전 눈금');
  assert.deepEqual(plan(at('08:59:30'), q(), s0855), { at: at('09:00:10') }, '개장 첫 눈금은 5분 눈금이어도 받음');
  assert.deepEqual(plan(at('09:00:10'), q('OPEN'), s0855), { at: at('09:00:10') }, '눈금 그 시각');
  assert.deepEqual(plan(at('09:00:16'), q('OPEN'), s0855), { stop: '개장 뒤 회차' }, '첫 눈금을 받았으면 끝 — 09:00 회차가 이어 받음');
  // ② 09:00 회차(개장 뒤에 시작) — 다음 5분 눈금 직전까지 · 개장 순간(09:00:00) 뒤 첫 눈금 전에 시작한 것도 개장 뒤 회차
  assert.deepEqual(plan(at('09:01:05'), q('OPEN'), s0901), { at: at('09:01:10') });
  assert.deepEqual(plan(at('09:03:20'), q('OPEN'), s0901), { at: at('09:04:10') });
  assert.deepEqual(plan(at('09:04:20'), q('OPEN'), s0901), { stop: '다음 회차' }, '09:05:10은 09:05 회차');
  assert.deepEqual(plan(at('09:00:16'), q('OPEN'), at('09:00:05')), { at: at('09:01:10') }, '09:00:05에 시작했으면 이어 받음');
  // ③ 시작 시각을 모르면(직접 실행) 첫 눈금 뒤 다음 5분 눈금 직전까지
  assert.deepEqual(plan(at('09:00:16'), q('OPEN')), { at: at('09:01:10') });
  assert.deepEqual(plan(at('09:04:20'), q('OPEN')), { stop: '다음 회차' });
  // ④ 시작 시각 읽기 — 워크플로의 BURST_T0(초) · 없거나 0·글자·초가 아닌 수면 모름
  assert.equal(burst.stepStart('1796864150'), 1796864150000, '초 → ms');
  assert.ok([undefined, null, '', '0', 'abc', '-5', '12345', 'Infinity'].every((v) => Number.isNaN(burst.stepStart(v))), '없거나 이상하면 모름');
  // ⑤ burstOnce — 워크플로가 넘긴 시작 시각으로: 08:55 회차는 09:00:10을 받고 다음 부름에서 끝(더 받지 않음) · 09:00 회차는 이어 받음
  const root = workspace();
  writeData(root, 'quotes.json', { quotes: [{ code: '005930', market: 'KR', name: '삼성전자', currency: 'KRW', price: 70000, prevClose: 70000, change: 0, changePct: 0, marketStatus: 'PREOPEN', asOf: '2026-12-10T08:55:23+09:00', ok: true }] });
  NET.routes = routes({ krPct: { '005930': 1.2 }, krAt: at('09:00:11') });
  NET.calls = []; NET.bodies = []; NET.blocked = [];
  let now = at('08:59:50');
  const sleep = async (ms) => { now += ms; };
  const prevT0 = process.env.BURST_T0;
  try {
    process.env.BURST_T0 = String(s0855 / 1000);
    assert.equal(await burst.burstOnce({ root, clock: () => now, sleep }), 'written', '개장 첫 눈금');
    assert.equal(now, at('09:00:10'));
    assert.equal(read(root, 'quotes.json').quotes[0].marketStatus, 'OPEN');
    const calls = NET.calls.length;
    now = at('09:00:16');
    assert.equal(await burst.burstOnce({ root, clock: () => now, sleep }), '개장 뒤 회차', '08:55 회차는 끝');
    assert.equal(NET.calls.length, calls, '더 받지 않음');
    process.env.BURST_T0 = String(s0901 / 1000);
    now = at('09:01:05');
    assert.equal(await burst.burstOnce({ root, clock: () => now, sleep }), 'written', '09:00 회차는 이어 받음');
    assert.equal(now, at('09:01:10'));
  } finally { if (prevT0 === undefined) delete process.env.BURST_T0; else process.env.BURST_T0 = prevT0; }
  assert.equal(burst.exitCodeOf('개장 뒤 회차'), 3, '되풀이 멈춤');
  // ⑥ 워크플로 — 되풀이 전에 이 단계를 시작한 시각을 BURST_T0로
  const yml = fs.readFileSync(new URL('../.github/workflows/update.yml', import.meta.url), 'utf8');
  assert.match(yml, /export BURST_T0=\$\(date \+%s\)\r?\n[\s\S]*?for n in \$\(seq 1 \d+\); do\r?\n\s*node scripts\/burst\.mjs \|\| break/, '되풀이 전에 시작 시각을 넘김');
});

await test('프리장 첫 눈금(08:00:10)은 08:00 전 5분 안에 이 단계에 온 회차(07:55)가 기다렸다 받고 끝 — 바로 뒤 08:00 회차가 뉴스·공시·AI를 돈다 · 그 눈금엔 받은 국내 시세가 모두 개장 전일 때만 씀(193차, 12/10 사용자 \'매번 8시 프리장 시작할떄마다 화면이 바로 안 바뀌던데 그것도 좀 개선해줘\' — 전엔 07:55 회차가 창 밖으로 끝나 첫 프리장 값이 08:00 회차 본 작업 뒤 08:01:25~08:01:48에야 올라감)', async () => {
  const at = (hms, d = '2026-12-10') => T(`${d}T${hms}+09:00`);
  const q = (status = 'CLOSE', extra = {}) => ({ quotes: [{ code: '005930', market: 'KR', ok: true, marketStatus: status }], ...extra });
  const plan = burst.burstPlan, s0755 = at('07:56:05');
  // 프리장 첫 눈금 — 그날 08:00:10(늦게 여는 날은 그만큼 늦게 — 수능일 09:00:10)
  assert.equal(burst.preTickOf(at('07:56:05')), at('08:00:10'));
  assert.equal(burst.preTickOf(at('08:56:05', '2026-11-19')), at('09:00:10', '2026-11-19'));
  // ① 07:55 회차 — 8시 전 국내 시세는 어제 장 '마감'(12/10 07:56 quotes.json 45종목 모두 CLOSE)이어도 08:00:10까지 기다려 받고, 다음 부름에서 끝
  assert.deepEqual(plan(at('07:56:05'), q(), s0755), { at: at('08:00:10') }, '07:55 회차는 08:00:10까지 기다림');
  assert.deepEqual(plan(at('07:55:10'), q(), at('07:55:10')), { at: at('08:00:10') }, '딱 5분 남음 — 기다림');
  assert.deepEqual(plan(at('07:55:09'), q(), at('07:55:09')), { stop: '창 밖' }, '5분 넘게 남음 — 07:50 회차는 끝');
  assert.deepEqual(plan(at('08:00:10'), q('PREOPEN'), s0755), { at: at('08:00:10') }, '눈금 그 시각이면 바로');
  assert.deepEqual(plan(at('08:00:16'), q('PREOPEN'), s0755), { stop: '프리장 뒤 회차' }, '첫 눈금을 받았으면 끝 — 08:00 회차가 이어 받음');
  assert.equal(burst.exitCodeOf('프리장 뒤 회차'), 3, '되풀이 멈춤');
  // ② 8시 전에도 주말·오늘 휴장 기록·국내 시세 없음은 바로 끝(장 상태로는 휴장을 모르는 때 — 받은 값에 프리장 체결이 없으면 쓰지 않음)
  assert.deepEqual(plan(at('07:56:05', '2026-12-12'), q(), at('07:56:05', '2026-12-12')), { stop: '주말' }, '토요일');
  assert.deepEqual(plan(at('07:56:05'), q('CLOSE', { closed: { KR: '2026-12-10' } }), s0755), { stop: '휴장' }, '오늘 휴장 기록');
  assert.deepEqual(plan(at('07:56:05'), q('CLOSE', { closed: { KR: '2026-12-09' } }), s0755), { at: at('08:00:10') }, '어제 휴장 기록은 무관');
  assert.deepEqual(plan(at('07:56:05'), { quotes: [] }, s0755), { stop: '국내 시세 없음' });
  assert.deepEqual(plan(at('08:00:16'), q('CLOSE')), { stop: '휴장' }, '8시 뒤엔 그대로 장 상태로(휴장일 — 국내 시세가 마감)');
  // ③ 08:00 회차(8시 뒤에 시작)는 다음 5분 눈금 직전까지 그대로 · 8시 몇 초 뒤 첫 눈금 전에 시작한 것은 첫 눈금만 받고 끝 · 시작 시각을 모르면(직접 실행) 이어 받음
  assert.deepEqual(plan(at('08:01:50'), q('PREOPEN'), at('08:01:50')), { at: at('08:02:10') });
  assert.deepEqual(plan(at('08:04:20'), q('PREOPEN'), at('08:01:50')), { stop: '다음 회차' }, '08:05:10은 08:05 회차');
  assert.deepEqual(plan(at('08:00:05'), q('PREOPEN'), at('08:00:05')), { at: at('08:00:10') }, '프리장 첫 눈금은 5분 눈금이어도 받음');
  assert.deepEqual(plan(at('08:00:16'), q('PREOPEN'), at('08:00:05')), { stop: '프리장 뒤 회차' }, '첫 눈금 전에 시작했으면 끝');
  assert.deepEqual(plan(at('08:00:16'), q('PREOPEN')), { at: at('08:01:10') }, '시작 시각 모름 — 이어 받음');
  // 늦게 여는 날(수능일 — 10시 개장)은 프리장 첫 눈금도 한 시간 늦게(09:00:10)
  assert.deepEqual(plan(at('08:56:05', '2026-11-19'), q(), at('08:56:05', '2026-11-19')), { at: at('09:00:10', '2026-11-19') });
  assert.deepEqual(plan(at('09:00:16', '2026-11-19'), q('PREOPEN'), at('08:56:05', '2026-11-19')), { stop: '프리장 뒤 회차' });
  // ④ burstOnce — 07:55 회차(BURST_T0): 08:00:10까지 기다려 받고, 받은 국내 시세가 모두 '개장 전'이고 프리장 값이 바뀌었으면 시세만 씀(지수는 정규 회차가) · 다음 부름에서 끝(더 받지 않음)
  const root = workspace();
  const pm = (price, ratio, tAt) => ({ overMarketPriceInfo: { tradingSessionType: 'PRE_MARKET', overMarketStatus: 'OPEN', overPrice: price, fluctuationsRatio: ratio, accumulatedTradingVolumeRaw: '1200', localTradedAt: tAt } });
  // 07:56 시세 — 정규 회차가 고친 밤사이 값(12/10 실제: 45종목 모두 마감·정규장 종가 표시(closeFix)·어제 시간외 줄(ext))
  const kq = (code, name, price, status = 'CLOSE') => ({ code, market: 'KR', name, currency: 'KRW', price, prevClose: price, change: 0, changePct: 0, marketStatus: status, asOf: '2026-12-09T15:30:00+09:00', ok: true,
    ...(status === 'CLOSE' ? { closeFix: 1, ext: { session: 'post', price, change: 0, changePct: 0, at: at('18:00:00', '2026-12-09') } } : {}) });
  const q0 = { quotes: [kq('005930', '삼성전자', 182400), kq('000660', 'SK하이닉스', 640000)] };
  writeData(root, 'quotes.json', q0);
  writeData(root, 'market.json', { indices: [{ name: '코스피', symbol: '^KS11', currency: 'KRW', price: 5300, change: 26, changePct: 0.5, marketStatus: 'CLOSE' }], briefs: [] });
  const m0 = raw(root, 'market.json'), q0raw = raw(root, 'quotes.json');
  const nxt = { '005930': pm('189,600', '3.95', '2026-12-10T08:00:05+09:00') }, zero = { '005930': 0, '000660': 0 };
  NET.routes = routes({ krStatus: 'PREOPEN', krPct: zero, krExtra: nxt });
  NET.calls = []; NET.bodies = []; NET.blocked = [];
  let now = at('07:56:05');
  const slept = [];
  const sleep = async (ms) => { slept.push(ms); now += ms; };
  const once = () => burst.burstOnce({ root, clock: () => now, sleep });
  const prevT0 = process.env.BURST_T0;
  try {
    process.env.BURST_T0 = String(s0755 / 1000);
    assert.equal(await once(), 'written', '프리장 첫 값');
    assert.deepEqual(slept, [at('08:00:10') - at('07:56:05')], '08:00:10까지 기다림');
    const s = read(root, 'quotes.json').quotes[0];
    assert.equal(s.marketStatus, 'PREOPEN');
    assert.equal(s.over.fluctuationsRatio, '3.95');
    assert.equal(s.ext, undefined, '어제 시간외 줄은 안 남김(정규 회차의 개장 전 값과 같음)');
    assert.equal(raw(root, 'market.json'), m0, '지수는 그대로');
    const calls = NET.calls.length;
    now = at('08:00:16');
    assert.equal(await once(), '프리장 뒤 회차', '07:55 회차는 끝');
    assert.equal(NET.calls.length, calls, '더 받지 않음');
    // ⑤ 그 눈금에 네이버가 아직 밤사이 상태면 안 씀 — 장 끝난 뒤처럼 '장중'(가격에 시간외 체결이 섞임 — 34차)·'마감'·일부만 개장 전.
    // 정규장 종가를 되살리는 처리(fetch.mjs)가 1분 갱신엔 없어 틀린 가격('장중'이면 아침 등락 알림까지)이 된다 — 08:00 회차가 받는다
    const tick = (r) => { writeData(root, 'quotes.json', q0); NET.routes = r; now = at('07:57:00'); return once(); };
    for (const [r, label] of [
      [routes({ krStatus: 'OPEN', krPct: { '005930': 1.2, '000660': -0.4 }, krExtra: nxt }), '장중(밤사이)'],
      [routes({ krStatus: 'CLOSE', krPct: zero, krExtra: nxt }), '마감'],
      [routes({ krStatus: 'PREOPEN', krPct: zero, krExtra: { ...nxt, '000660': { marketStatus: 'CLOSE' } } }), '일부만 개장 전'],
    ]) {
      assert.equal(await tick(r), '밤사이 시세', label);
      assert.equal(raw(root, 'quotes.json'), q0raw, `${label} — 시세 그대로`);
      assert.equal(raw(root, 'market.json'), m0, `${label} — 지수 그대로`);
    }
    assert.equal(burst.exitCodeOf('밤사이 시세'), 3, '되풀이 멈춤 — 08:00 회차가 받음');
    // 받기 실패한 종목은 빼고 센다 — SK하이닉스 실패·삼성전자 개장 전이면 씀(실패한 종목은 직전 값)
    assert.equal(await tick([{ re: /domestic\/stock\/000660/, fn: () => text('upstream error', 500) }, ...routes({ krStatus: 'PREOPEN', krPct: zero, krExtra: nxt })]), 'written', '실패한 종목은 빼고 셈');
    const qf = read(root, 'quotes.json').quotes;
    assert.equal(qf[0].marketStatus, 'PREOPEN');
    assert.deepEqual(qf[1], q0.quotes[1], '실패한 종목은 직전 값');
    // ⑥ 프리장 첫 눈금이 아닌 때(08:00 회차 뒤 · 시작 시각 모름)엔 국내 시세가 하나도 '장중'이 아니면 프리장 값이 바뀐 때만 시세만 씀(장중처럼 지수까지 쓰지 않음)
    delete process.env.BURST_T0;
    const qp = { quotes: [kq('005930', '삼성전자', 182400, 'PREOPEN'), kq('000660', 'SK하이닉스', 640000, 'PREOPEN')] };
    writeData(root, 'quotes.json', qp);
    NET.routes = routes({ krStatus: 'CLOSE', krPct: zero, krExtra: nxt });
    now = at('08:20:30');
    assert.equal(await once(), 'written', '마감으로 와도 프리장 값이 바뀌었으면 씀');
    assert.equal(read(root, 'quotes.json').quotes[0].over.fluctuationsRatio, '3.95');
    assert.equal(raw(root, 'market.json'), m0, '지수는 그대로(장중이 아님)');
    writeData(root, 'quotes.json', qp);
    const qpraw = raw(root, 'quotes.json');
    NET.routes = routes({ krStatus: 'CLOSE', krPct: zero });
    now = at('08:20:30');
    assert.equal(await once(), '개장 전', '프리장 체결이 없으면 안 씀');
    assert.equal(raw(root, 'quotes.json'), qpraw, '시세 그대로');
    assert.equal(raw(root, 'market.json'), m0, '지수 그대로');
  } finally { if (prevT0 === undefined) delete process.env.BURST_T0; else process.env.BURST_T0 = prevT0; }
  // ⑦ 도움말 — 8시 프리장 첫 값 시각(늦어지는 때도)
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('8시 프리장 첫 값은 봇이 8시 0분 10초에 받아 올려 8시 1분 안팎에 보여요. 그때 네이버 시세가 아직 바뀌기 전이면 8시 2분쯤이에요.'), '도움말');
});

// ---------- 186차 — 네이버 목록의 줄인 제목 ----------
await test('네이버 증권 목록의 줄인 제목(\'...\')은 전체 제목으로(186차 — 12/9 14:21 news.json 네이버 기사 51건 중 13건이 40자 안팎에서 잘림) — 같은 기사 안의 더 긴 같은 제목 칸 → 지난 회차에 찾아 둔 것 → 함께 받은 구글 결과의 같은 기사 · 못 찾으면 그대로 · 기사 페이지(robots.txt가 봇·AI 목적 금지)는 안 엶', async () => {
  const now = Date.now(), stamp = (ms) => new Date(ms + 9 * 3600e3).toISOString().replace(/\D/g, '').slice(0, 12);
  const art = (o, a, min, title, more = {}) => ({ officeId: o, articleId: a, officeName: '세계일보', datetime: stamp(now - min * MIN), title, ...more });
  const L = (o, a) => `https://n.news.naver.com/mnews/article/${o}/${a}`;
  // ① 줄인 제목 알아보기 · 더 긴 같은 제목인지
  const C = '지니언스, 3분기 실적 발표…영업이익 시장 기대 크게', CUT = C + '...', FULL = C + ' 못 미친 어닝 쇼크';
  assert.deepEqual([CUT, C + ' …', '삼성전자 노사 합의…', '삼성전자 주가', '삼성전자...그 뒤', '...', '…', '', null, '삼성전자 2..', '삼성전자 ‥'].map(src.cutTitle),
    [C, C, '삼성전자 노사 합의', '', '', '', '', '', '', '', '']);
  assert.equal(src.fullerTitle(C, FULL), true);
  assert.equal(src.fullerTitle(C, FULL.replace('발표…영업이익', '발표… 영업이익')), true, '띄어쓰기만 다르면 같은 제목');
  assert.deepEqual([CUT, C + '…', C, C + ' ', null].map((s) => src.fullerTitle(C, s)), [false, false, false, false, false], '뒤가 점·줄임표뿐이거나 같은 제목이면 아님');
  assert.equal(src.fullerTitle(C, '3분기 실적 발표한 지니언스…영업이익 시장 기대 크게 못 미친 어닝 쇼크'), false, '앞부분이 다르면 아님');
  const pad = (n) => C + ' ' + '가'.repeat(n - C.length - 1);
  assert.deepEqual([pad(200).length, src.fullerTitle(C, pad(200)), pad(201).length, src.fullerTitle(C, pad(201))], [200, true, 201, false], '200자까지(기사 본문 같은 긴 글은 아님)');
  assert.equal(src.fullerTitle('증시 어디로 가나', '증시 어디로 가나 — 외국인 순매도 이어져'), false, '앞부분이 띄어쓰기 빼고 8자보다 짧으면 아님(일부러 …로 끝낸 짧은 제목)');
  assert.equal(src.fullerTitle('증시 어디로 가나요', '증시 어디로 가나요 — 외국인 순매도 이어져'), true, '8자부터');
  assert.deepEqual([src.tagSentiment(CUT).tone, src.tagSentiment(FULL).tone], ['neutral', 'neg'], '시험 제목 — 잘린 뒷부분에 악재 말');
  // ② 네이버 응답 — 이름에 title·headline·subject가 든 칸의 더 긴 같은 제목(줄이지 않은 것 먼저, 그다음 긴 것 · HTML 엔티티 풂) · 본문 칸(summary 등)은 첫머리가 제목과 같아도 아님 ·
  //    200자 넘는 글은 아님 · 지난 회차에 찾아 둔 것(seedFullTitles — 앞뒤 빈칸 뗌)
  src.resetState();
  const CUT2 = '지니언스, 83억원 규모 교환청구권 행사 — 자사주 EB 투자자 대거 차익 실...';
  const FULL3 = '제2의 에이피알?…구다이글로벌 \'불편한 숫자\' 뜯어보니 [참견하는 기자]', CUT3 = '제2의 에이피알?…구다이글로벌 \'불편한 숫자\' 뜯어보니 [참견하는 기...';
  const FULL5 = "지니언스 'NAC' 공공 수주 잇따라…보안 투자 확대 수혜 기대감 커져", CUT5 = "지니언스 'NAC' 공공 수주 잇따라…보안 투자 확대 수혜 기대감 커...";
  NET.routes = routes({ naverNews: () => json([{ total: 5, items: [
    art('022', '0004181677', 30, CUT, { headline: C + ' 못 미친…', seoTitle: FULL, titleLong: FULL + '에 주가 하락세 이어지나 시장 관심 집중…',
      summary: FULL + ' — 지니언스가 3분기 실적을 발표했다. 영업이익은 시장 기대를 크게 밑돌았다.', body: '지니언스가 3분기 실적을 발표했다.' }),
    art('018', '0006421561', 40, CUT2, { body: '지니언스, 83억원 규모 교환청구권 행사 — 자사주 EB 투자자 대거 차익 실현에 나섰다. ' + '가'.repeat(200) }),
    art('215', '0001275463', 50, CUT3),
    art('001', '0015000009', 55, '지니언스 노사…', { titleFull: '지니언스 노사… 임금 협상 타결' }),
    art('001', '0015000010', 58, CUT5, { titleFull: FULL5.replace(/'/g, '&#39;') }),
  ] }]) }); NET.calls = []; NET.blocked = [];
  src.seedFullTitles(null); src.seedFullTitles('x');
  src.seedFullTitles({ 278470: { items: [null, { title: ' ' + FULL3 + ' ', link: L('215', '0001275463') }] }, x: null, y: { items: 5 },
    z: { items: [{ title: 5, link: L('001', '0015000009') }, { title: '링크 없음 — 지니언스 노사… 임금 협상 타결' }] } });
  const nv = await src.naverStockNews('263860', now);
  assert.deepEqual(nv.map((x) => x.title), [FULL, CUT2, FULL3, '지니언스 노사…', FULL5],
    '제목 칸의 줄이지 않은 더 긴 같은 제목 · 본문 칸·200자 넘는 글은 아님 · 찾아 둔 것 · 앞부분이 짧은 제목은 그대로 · 엔티티 풂');
  assert.equal(nv[0].sentiment.tone, 'neg', '호재·악재도 전체 제목으로');
  src.resetState();
  assert.equal((await src.naverStockNews('263860', now))[2].title, CUT3, '찾아 둔 제목은 회차마다 비움(봇은 직전 news.json으로 다시 채움)');
  assert.deepEqual([callsTo(/n\.news\.naver\.com/), NET.blocked.length], [0, 0], '기사 페이지 안 엶');
  // ③ 종목 뉴스(getNews) — 함께 받은 구글 결과에 같은 기사가 있으면 그 제목으로(관련도 거르기 전에 — 종목 이름이 잘린 뒷부분에만 있어도 남음) · 구글 쪽 '…' 제목은 그대로
  const gRss = (rows) => `<?xml version="1.0"?><rss><channel>${rows.map(([t, min]) => `<item><title>${t} - 테스트일보</title><link>https://news.example.com/${encodeURIComponent(t)}</link><pubDate>${new Date(now - min * MIN).toUTCString()}</pubDate><source url="https://news.example.com">테스트일보</source></item>`).join('')}</channel></rss>`;
  const N1 = '정부, 내년 사이버보안 예산 두 배로…공공기관 보안 사업 수주 기대 지니언스 주목', N1C = '정부, 내년 사이버보안 예산 두 배로…공공기관 보안 사업 수주 기대 ...';
  const G3 = '지니언스 클라우드 보안 서비스 국내 첫 상용화…';
  src.resetState();
  NET.routes = routes({
    news: () => text(gRss([[N1, 25], [FULL, 35], [G3, 80], [G3 + ' 공공 시장 공략', 90]])),
    naverNews: () => json([{ items: [art('001', '0015000001', 20, N1C), art('022', '0004181677', 30, CUT)] }]),
  }); NET.calls = []; NET.blocked = [];
  const r3 = await src.getNews({ code: '263860', market: 'KR', name: '지니언스' });
  assert.deepEqual(r3.items.map((x) => [x.title, x.link]), [[N1, L('001', '0015000001')], [FULL, L('022', '0004181677')], [G3, `https://news.example.com/${encodeURIComponent(G3)}`]],
    '네이버 기사(더 새것)가 구글의 같은 기사 제목으로 남음 · 종목 이름이 잘렸던 기사도 · 구글의 일부러 …로 끝낸 제목은 그대로');
  assert.equal(r3.items[1].sentiment.tone, 'neg', '호재·악재도 전체 제목으로');
  // ④ 구글에도 없으면 줄인 제목 그대로(구글 검색에 실리면 그 회차에 바뀜) — 기사 페이지(n.news.naver.com)는 열지 않음(robots.txt가 모든 봇을 막고 AI·RAG 목적 접근을 금지 ·
  //    그 주소는 가짜 네트워크에 등록하지 않아 열면 차단 기록에 남는다)
  const F3C = "대한항공, 3분기 실적 발표…'영업이익 시장 기대 크게 못 미친 어...", N0 = '대한항공, 인천~부다페스트 신규 취항 기념식', G0 = '대한항공, 신규 항공기 30대 도입 계약 체결';
  src.resetState();
  NET.routes = routes({ news: () => text(gRss([[G0, 60]])), naverNews: () => json([{ items: [art('001', '0015000003', 10, F3C), art('001', '0015000000', 40, N0)] }]) }); NET.calls = []; NET.blocked = [];
  const r4 = await src.getNews({ code: '003490', market: 'KR', name: '대한항공' });
  assert.deepEqual(r4.items.map((x) => x.title), [F3C, N0, G0]);
  assert.deepEqual([callsTo(/n\.news\.naver\.com/), NET.blocked.length], [0, 0], `기사 페이지 안 엶 — 차단된 호출: ${NET.blocked.join(', ')}`);
  // ⑤ 봇 회차 — 직전 news.json에 있던 전체 제목을 씀(구글 검색에서 밀려난 뒤에도) · 새 줄인 제목은 그대로 · 기사 페이지 안 엶
  const F7 = '삼성전자, 美 텍사스 테일러 공장서 2나노 양산 돌입…테슬라 AI칩 첫 출하 임박', F7C = '삼성전자, 美 텍사스 테일러 공장서 2나노 양산 돌입…테슬라 AI칩...';
  const F8C = '삼성전자 노사, 임금 협상 잠정 합의…성과급 제도 개선안 담겨...';
  const root = workspace();
  writeData(root, 'news.json', { '005930': { ok: true, items: [{ title: F7, link: L('015', '0005012345'), source: '한국경제', time: '', pubMs: now - 30 * MIN }], summary: null } });
  const r5 = await pipeline(root, { naverNews: (code) => json(code === '005930' ? [{ items: [art('015', '0005012345', 30, F7C), art('015', '0005012346', 25, F8C)] }] : []) });
  const n5 = read(root, 'news.json')['005930'].items;
  assert.deepEqual([F7, F7C, F8C].map((t) => n5.filter((x) => x.title === t).length), [1, 0, 1], r5.lines.join('\n').slice(-600));
  assert.deepEqual([callsTo(/n\.news\.naver\.com/), NET.blocked.length], [0, 0], `기사 페이지 안 엶 — 차단된 호출: ${NET.blocked.join(', ')}`);
});

await test('미국 지수 선물(187차, 봇): 지난 미국 정규장 마감(16:00 ET · 조기 폐장 13:00 · 휴장·주말 건너뜀) 때 15분봉 값 대비 · 일봉·마감에서 먼 봉·마감 전 체결은 버림 · market.json futures · 받기 실패한 선물만 뺌', async () => {
  const cal = await import('./calendar.mjs');
  const kst = (s) => T(`${s}+09:00`);
  const lc = (s) => new Date(cal.usLastClose(kst(s)) + 9 * 3600e3).toISOString().slice(0, 16);
  assert.deepEqual(['2026-12-09T15:00:00', '2026-12-10T05:59:00', '2026-12-10T06:00:00', '2026-12-12T10:00:00', '2026-11-27T12:00:00', '2026-11-28T03:00:00', '2026-11-30T09:00:00',
    '2026-12-26T09:00:00', '2027-01-04T09:00:00', '2027-03-15T09:00:00', '2026-10-15T12:00:00'].map(lc),
  ['2026-12-09T06:00', '2026-12-09T06:00', '2026-12-10T06:00', '2026-12-12T06:00', '2026-11-26T06:00', '2026-11-28T03:00', '2026-11-28T03:00',
    '2026-12-25T03:00', '2027-01-01T06:00', '2027-03-13T06:00', '2026-10-15T05:00'],
  '평일 · 마감 1분 전·마감 때 · 토요일 · 추수감사절 휴장 · 그다음 날 조기 폐장(13:00 ET) · 주말 뒤 월요일 · 성탄 휴장(전날 조기 폐장) · 새해 휴장 · 서머타임 시작 주말 · 서머타임(05:00)');
  const now = kst('2026-11-30T09:00:00'), close = cal.usLastClose(now); // 월요일 아침 — 지난 금요일 조기 폐장(11/27 13:00 ET = 11/28 03:00 KST)
  // 15분봉 — 마감 2시간 전부터 지금 15분 전까지 · 마감에 끝나는 봉 baseVal, 그 앞 6790, 그 뒤 6820
  const chart = ({ start = close - 2 * 3600e3, end = now - 900e3, step = 900, price = 6834, at = now - 60e3, baseVal = 6800 } = {}) => {
    const ts = [], cl = [];
    for (let t = start; t <= end; t += step * 1000) { ts.push(t / 1000); cl.push(t + 900e3 === close ? baseVal : t + 900e3 < close ? 6790 : 6820); }
    return { chart: { result: [{ meta: { regularMarketPrice: price ?? undefined, regularMarketTime: at == null ? undefined : at / 1000 }, timestamp: ts, indicators: { quote: [{ close: cl }] } }] } };
  };
  assert.deepEqual(src.futFromChart(chart(), close), { price: 6834, change: 34, changePct: 0.5, base: 6800, baseAt: close, at: now - 60e3 });
  assert.deepEqual(src.futFromChart(chart({ price: null, at: null }), close), { price: 6820, change: 20, changePct: 0.29, base: 6800, baseAt: close, at: now - 900e3 }, '야후 마지막 체결이 없으면 마지막 봉(값·시각)');
  const j1 = chart(), r1 = j1.chart.result[0];
  r1.indicators.quote[0].close[r1.timestamp.indexOf((close - 900e3) / 1000)] = null;
  assert.equal(src.futFromChart(j1, close)?.base, 6790, '마감 봉 값이 비면 그 앞 봉(마감 15분 전에 끝남)');
  assert.equal(src.futFromChart(chart({ end: close - 45 * 60e3 }), close)?.base, 6790, '마감 30분 전에 끝난 봉까지는 씀');
  assert.equal(src.futFromChart(chart({ start: close - 2 * 3600e3 - 60e3, end: close - 45 * 60e3 }), close), null, '마지막 봉이 마감 31분 전에 끝났으면 모름');
  assert.equal(src.futFromChart(chart({ step: 1800 }), close), null, '15분 간격이 아닌 봉(30분봉)');
  assert.equal(src.futFromChart(yahooChart('ES=F'), close), null, '일봉(다른 꼴 응답)');
  assert.equal(src.futFromChart(chart({ at: close - 60e3 }), close), null, '마지막 체결이 마감 전이면(마감 뒤 체결 없음) 모름');
  assert.equal(src.futFromChart(chart({ start: close - 900e3, end: close - 900e3 }), close), null, '봉 하나뿐');
  assert.equal(src.futFromChart(chart({ baseVal: 0 }), close), null, '기준 값 0');
  assert.equal(src.futFromChart(chart(), NaN), null, '마감 시각 모름');
  assert.equal(src.futFromChart({ chart: { result: [] } }, close), null);
  // 회차 — 두 선물을 15분봉 5일치로 받아 market.json futures에 · 받기 실패한 선물만 뺌 · 기본 응답(일봉)이면 빈 목록
  const yahooFut = (fail = '') => (m, u) => {
    const sym = decodeURIComponent(m[1]);
    if (/=F$/.test(sym)) return fail === sym ? text('error', 500) : json(chart(sym === 'NQ=F' ? { price: 25125, baseVal: 25000 } : {}));
    return json(/interval=5m/.test(u) ? { chart: { result: [{ meta: {}, timestamp: [], indicators: { quote: [{ close: [] }] } }] } } : yahooChart(sym));
  };
  const root = workspace();
  const p1 = await pipeline(root, { ...CALM, yahoo: yahooFut() }, now, { refreshAll: false });
  const mk = read(root, 'market.json');
  assert.deepEqual((mk.futures || []).map((f) => [f.name, f.symbol, f.price, f.change, f.changePct, f.base, f.baseAt, f.at]),
    [['S&P 500 선물', 'ES=F', 6834, 34, 0.5, 6800, close, now - 60e3], ['나스닥100 선물', 'NQ=F', 25125, 125, 0.5, 25000, close, now - 60e3]], p1.lines.join('\n').slice(-800));
  assert.deepEqual([callsTo(/chart\/ES=F\?interval=15m&range=5d&includePrePost=true$/), callsTo(/chart\/NQ=F\?interval=15m&range=5d&includePrePost=true$/)], [1, 1], '15분봉 5일치(프리·애프터 포함) 한 번씩');
  assert.ok(mk.indices.some((i) => i.symbol === '^GSPC') && mk.vix, '지수·VIX는 그대로');
  const root2 = workspace();
  await pipeline(root2, { ...CALM, yahoo: yahooFut('NQ=F') }, now, { refreshAll: false });
  assert.deepEqual((read(root2, 'market.json').futures || []).map((f) => f.symbol), ['ES=F'], '받기 실패한 선물만 뺌');
  const root3 = workspace();
  await pipeline(root3, CALM, now, { refreshAll: false });
  assert.deepEqual(read(root3, 'market.json').futures, [], '기본 응답(일봉)은 15분봉이 아니라 버림');
});
await test('미국 지수 선물(187차, 화면): 미국 정규장 밖에서만 나스닥 다음 두 줄(가격 소수 둘째 자리) · 묶음 이름 옆 마지막 체결 시각 · 미국 장중이거나 6시간 넘었으면 안 보임 · 줄 도움말에 기준(지난 정규장 마감 때 값) · 도움말', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const fut = appJs.slice(appJs.indexOf('// ---------- 미국 지수 선물(187차)'), appJs.indexOf('// ---------- 코스피·코스닥 급등락 핵심 이유'));
  const el = {}, ctx = { state: {}, EST_TIP: '예상', expIdx: () => false, renderMood() {}, renderBriefs() {}, console, M: null };
  ctx.$ = (s) => (el[s] ??= { textContent: '', innerHTML: '', classList: { add() {} } });
  ctx.loadData = async () => ctx.M;
  const g = vm.runInNewContext(`${top}\n${fut}; ({ futView, futTip, loadMarket })`, ctx);
  const now = Date.now(), at = now - 5 * 60e3, baseAt = now - 9 * 3600e3; // 화면은 지금 시각으로 판단
  const us = (symbol, name, marketStatus = 'CLOSED') => ({ name, symbol, currency: 'USD', price: 7000, change: 10, changePct: 0.14, marketStatus });
  const FUT = [{ name: 'S&P 500 선물', symbol: 'ES=F', price: 6834, change: 34, changePct: 0.5, base: 6800, baseAt, at: at - 60e3 },
    { name: '나스닥100 선물', symbol: 'NQ=F', price: 25125.25, change: -125.5, changePct: -0.5, base: 25250.75, baseAt, at }];
  const M = ({ st = 'CLOSED', futures = FUT, drop = [] } = {}) => ({ mood: {}, forex: [], futures,
    indices: [{ name: '코스피', symbol: '^KS11', currency: 'KRW', price: 5000, change: -10, changePct: -0.2, marketStatus: 'OPEN' }, us('^GSPC', 'S&P 500', st), us('^IXIC', '나스닥', st), us('^VIX', 'VIX', st)]
      .filter((i) => !drop.includes(i.symbol)) });
  const render = async (o) => { ctx.M = M(o); await g.loadMarket(); return el['#indices'].innerHTML; };
  const names = (h) => [...h.matchAll(/<span class="nm">([^<]+)/g)].map((x) => x[1]);
  const html = await render();
  assert.deepEqual(names(html), ['코스피', 'S&amp;P 500', '나스닥', 'S&amp;P 500 선물', '나스닥100 선물', 'VIX'], '나스닥 다음 두 줄');
  const hm = new Date(at + 9 * 3600e3).toISOString().slice(11, 16);
  assert.ok(html.includes(`미국 지수 <small>· 선물은 ${hm} 기준</small>`), '두 선물 중 마지막 체결 시각(한국 시각)');
  assert.ok(['6,834.00', '25,125.25', '▼ 125.50', '-0.50%', '▲ 34.00', '+0.50%'].every((s) => html.includes(s)), '가격 소수 둘째 자리 · 등락폭·%');
  assert.match(html, /<div class="idx-row fut" title="CME 지수 선물\(야후 ES=F\) — 지난 미국 정규장 마감\(\d{1,2}\/\d{1,2} \d\d:\d\d\) 때 6,800\.00 대비 · 마지막 체결 \d{1,2}\/\d{1,2} \d\d:\d\d\(한국 시각\)">/, '줄 도움말 — 무엇 대비인지');
  assert.ok(!(await render({ st: 'OPEN' })).includes('선물'), '미국 정규장 중엔 안 보임');
  assert.equal(g.futView({ indices: [us('^IXIC', '나스닥', 'OPEN')], futures: FUT }, now), null, '나스닥만 열려 있어도');
  assert.ok(!(await render({ futures: [] })).includes('<small>'), '선물이 없으면 시각도 없음');
  assert.deepEqual(names(await render({ drop: ['^IXIC'] })), ['코스피', 'S&amp;P 500', 'S&amp;P 500 선물', '나스닥100 선물', 'VIX'], '나스닥이 없으면 VIX 앞');
  assert.deepEqual(names(await render({ drop: ['^IXIC', '^VIX'] })), ['코스피', 'S&amp;P 500', 'S&amp;P 500 선물', '나스닥100 선물'], '둘 다 없으면 끝');
  const old = (ms) => FUT.map((f) => ({ ...f, at: now - ms }));
  assert.equal(g.futView(M({ futures: old(6 * 3600e3) }), now), null, '마지막 체결이 6시간 지났으면(주말) 안 보임');
  assert.equal(g.futView(M({ futures: old(6 * 3600e3 - 60e3) }), now)?.fut.length, 2);
  assert.deepEqual(g.futView(M({ futures: [{ ...FUT[0], price: 0 }, { ...FUT[1], changePct: null }, { ...FUT[1], at: undefined }, FUT[1]] }), now)?.fut.map((f) => f.symbol), ['NQ=F'], '값 빠진 선물은 뺌');
  assert.ok(g.futTip({ ...FUT[0], base: undefined }).includes('— 지난 미국 정규장 마감 때 대비 ·'), '기준 값을 모르면 말로만');
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8'), help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(css.includes('.idx-gt small { margin-left: 4px; font-weight: 500; }'), '시각은 묶음 이름보다 옅게');
  assert.ok(help.includes('{lab:"미국 지수 선물"') && help.includes('지난 미국 정규장 마감 때의 선물 값 대비'), '도움말');
});
await test('큰 소식 일정 칸(187차, 화면): 발표 36시간 전부터 12시간 뒤까지인 시장 일정(macro.json)을 큰 소식 맨 앞에 — 이름·발표 때(오늘·내일·모레·어제, 한국 시각 · 지나면 발표됨)·기사 링크 · 다른 큰 소식이 없어도 일정만으로 · 화면이 받는 파일', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const links = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const block = appJs.slice(appJs.indexOf('const THEME_STALE_MS'), appJs.indexOf('function renderBoard('));
  const clock = appJs.slice(appJs.indexOf('function marketClock('), appJs.indexOf('\n', appJs.indexOf('const krHours = ')) + 1);
  const ctx = { state: { data: { quotes: [{ code: '005930', name: '삼성전자' }] } }, location: { href: 'https://example.com/' }, URL };
  const g = vm.runInNewContext(`${top}\n${links}\n${clock}\n${block}; ({ themesHtml, macroWhen })`, ctx);
  const kst = (s) => T(`${s}+09:00`);
  const fomc = { id: 'FOMC-20261209', w: 'FOMC', t: 'FOMC 금리 결정', m: 'US', kd: '20261210', b: '새벽 4시 FOMC 금리 결정', at: kst('2026-12-10T04:00:00'),
    heads: [{ t: '美 연준, 오늘 밤 금리 결정…인하 폭 주목', link: 'https://news.example.com/f1', src: '뉴시스', ms: kst('2026-12-09T13:00:00') }, { t: '주소 없는 기사', link: '' }] };
  const cpi = { id: '미국 CPI-20261210', w: '미국 CPI', t: '소비자물가(CPI) 발표', m: 'US', kd: '20261210', b: '밤 10시 30분 미국 CPI 발표', at: kst('2026-12-10T22:30:00'), heads: [] };
  const mac = { at: kst('2026-12-09T14:30:00'), items: [cpi, fomc] };
  const evs = (h) => [...h.matchAll(/th-tone">일정<\/span>([^<]+)<\/div>\s*<div class="th-sum"><b>([^<]+)<\/b> (발표됨?) /g)].map((x) => `${x[1]} | ${x[2]} ${x[3]}`);
  const h1 = g.themesHtml(null, kst('2026-12-09T15:00:00'), mac);
  assert.deepEqual(evs(h1), ['미국 FOMC 금리 결정 | 내일(12/10 목) 새벽 4시 발표', '미국 소비자물가(CPI) 발표 | 내일(12/10 목) 밤 10시 30분 발표'], h1.slice(0, 600));
  assert.ok(h1.includes('<div class="why-head">큰 소식 <span class="muted">시장 일정 · 발표 36시간 전부터 12시간 뒤까지</span></div>'), '다른 큰 소식이 없으면 머리글은 일정');
  assert.ok(h1.includes('href="https://news.example.com/f1"') && h1.includes('뉴시스') && !h1.includes('주소 없는 기사'), '기사 링크·출처(주소 없는 기사 뺌)');
  assert.ok(h1.includes('시장 전체에 걸리는 일정(관련 종목 따로 없음)') && !h1.includes('th-codes'), '관련 종목 없음');
  assert.deepEqual(evs(g.themesHtml(null, kst('2026-12-10T08:00:00'), mac)), ['미국 FOMC 금리 결정 | 오늘(12/10 목) 새벽 4시 발표됨', '미국 소비자물가(CPI) 발표 | 오늘(12/10 목) 밤 10시 30분 발표'], '발표 뒤엔 발표됨');
  assert.equal(evs(g.themesHtml(null, fomc.at + 12 * 3600e3 - 1, mac)).length, 2, '발표 12시간 뒤까지');
  assert.deepEqual(evs(g.themesHtml(null, fomc.at + 12 * 3600e3, mac)), ['미국 소비자물가(CPI) 발표 | 오늘(12/10 목) 밤 10시 30분 발표']);
  assert.deepEqual(evs(g.themesHtml(null, kst('2026-12-11T09:00:00'), mac)), ['미국 소비자물가(CPI) 발표 | 어제(12/10 목) 밤 10시 30분 발표됨']);
  assert.deepEqual(evs(g.themesHtml(null, fomc.at - 36 * 3600e3, mac)), ['미국 FOMC 금리 결정 | 모레(12/10 목) 새벽 4시 발표'], '발표 36시간 전부터');
  assert.equal(g.themesHtml(null, fomc.at - 36 * 3600e3 - 1, mac), '', '그 전엔(다른 큰 소식도 없으면) 안 보임');
  const bok = { id: '금통위-20270114', w: '금통위', t: '기준금리 결정(금통위)', m: 'KR', kd: '20270114', b: '오전 10시쯤 금통위 기준금리 결정', at: kst('2027-01-14T10:00:00'), heads: [] };
  assert.deepEqual(evs(g.themesHtml(null, kst('2027-01-14T08:00:00'), { items: [bok] })), ['기준금리 결정(금통위) | 오늘(1/14 목) 오전 10시쯤 발표'], '국내 일정은 미국 안 붙임');
  assert.equal(g.macroWhen({ ...cpi, b: '', kd: undefined }, kst('2026-12-09T15:00:00')), '내일(12/10 목) 22:30', '시각 말이 없으면 HH:MM · 날짜는 발표 시각으로');
  assert.equal(g.macroWhen(cpi, kst('2026-12-05T10:00:00')), '12/10 목 밤 10시 30분', '사흘 넘게 떨어지면 날짜만');
  const th = { at: kst('2026-12-09T14:00:00'), items: [{ title: '앤트로픽 상장 추진', summary: '앤트로픽 IPO 기대', codes: ['005930'], refs: [{ t: 'Anthropic IPO', link: 'https://news.example.com/a', src: 'Benzinga', ms: kst('2026-12-09T13:30:00') }] }] };
  const h2 = g.themesHtml(th, kst('2026-12-09T15:00:00'), mac);
  assert.ok(h2.includes('장 마감 뒤 · AI가 기사 제목으로 묶음') && h2.indexOf('th-ev') > 0 && h2.indexOf('th-ev') < h2.indexOf('앤트로픽 상장 추진'), '일정 칸이 맨 앞');
  ctx.state.macro = mac;
  assert.equal(evs(g.themesHtml(null, kst('2026-12-09T15:00:00'))).length, 2, '받아 둔 macro.json(state.macro)');
  ctx.state.macro = { at: 0, items: [{ ...fomc, at: kst('2026-11-01T04:00:00') }] };
  assert.equal(g.themesHtml(null, kst('2026-12-09T15:00:00')), '', '지난 일정만 남은 파일이면 안 보임');
  assert.ok(util.MANIFEST_FILES.includes('macro.json') && appJs.includes("loadData('macro.json', true)") && appJs.includes('if (mac && Array.isArray(mac.items)) state.macro = mac;'), '화면이 1분마다 받는 파일');
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8'), help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(css.includes('.th-ev .th-sum b { color: var(--text); font-weight: 700; }'), '발표 때 굵게');
  assert.ok(help.includes('{lab:"큰 소식의 일정 칸"') && help.includes('발표 36시간 전부터 12시간 뒤까지 큰 소식 맨 앞에'), '도움말');
});
await test("발표 지난 일정(192차, 12/10 사용자 '뭐야 연준금리인상 이미 한거야? 오늘 밤이라고 하지 않았나?'): 발표 뒤 큰 소식 일정 칸엔 발표 뒤에 나온 결과 기사만(발표 전 기사·예고 꼴 제목은 뺌 — 봇·화면 같은 낱말) · 한눈에 시장 일정 줄의 지난 일정은 '발표됨'·옅게", async () => {
  const kst = (s) => Date.parse(`${s}+09:00`);
  const AT = kst('2026-12-10T04:00:00');
  // 예고 꼴 제목 — 12/10 macro.json FOMC 칸에 발표 뒤 시각으로 끼었던 발표 전 기사(05:15·08:25 '내일 새벽 FOMC·…' 머니투데이 05:07·08:12 · 04:30 '[뉴욕 금가격] FOMC 대기 속 …' 04:23)와 같은 꼴
  const PRE = ['내일 새벽 FOMC·엔비디아·브로드컴 빅데이…내년 금리 인상 2번이면 매파적[오미주]', '美 연준, 오늘 밤 금리 결정…인하 폭 주목', 'FOMC 앞두고 원·달러 환율 하락', '금리 결정 앞둔 뉴욕증시',
    'FOMC 결과 발표 임박', 'FOMC D-1, 시장은', '12월 FOMC 관전 포인트', 'FOMC 미리 보기', '연준, 내년에도 또 내릴까?', '연준 금리 올릴까', '연준, 금리 더 올릴까…[분석]',
    'Stocks Edge Up Ahead Of Fed Decision', 'Fed preview: what to expect', 'Wall Street awaits Fed',
    '[뉴욕 금가격] FOMC 대기 속 美 국채금리 하락에 상승…6일째↑', 'CPI 발표 대기하며 관망', 'FOMC 경계감에 코스피 약보합', '고용지표 대기 속 달러 약세'];
  const POST = ['연준, 기준금리 0.25%p 인상…내년 두 차례 추가 인상 예고', '[3분증시] 미 연준 금리 인상 여파…뉴욕증시 혼조 마감', '뉴욕증시, 연준 매파적 금리 전망에 혼조…브로드컴 깜짝 실적',
    'Markets Drift Higher After Fed Hikes Interest Rates', '파월 "인하 서두르지 않겠다"', '금리 어디까지 오르나…연준 점도표', '연준 인상 폭 0.25%p, 시장 예상 부합', '오늘 새벽 연준 금리 인상', '연준 금리 인상, 내일 코스피 영향은', '연준 금리 인상에 경계 매물 출회', '연준 금리 인상 뒤 대기 자금 증시로'];
  for (const t of PRE) assert.ok(src.MACRO_PRE_RE.test(t), `예고 꼴: ${t}`);
  for (const t of POST) assert.ok(!src.MACRO_PRE_RE.test(t), `결과 기사: ${t}`);
  const ok = (t, ms, now, at = AT) => src.macroHeadOk(t, ms, at, now);
  assert.equal(ok(PRE[0], kst('2026-12-10T08:12:00'), kst('2026-12-10T08:25:00')), false, '12/10 — 발표 뒤 시각으로 찍힌 예고 기사');
  assert.equal(ok(POST[0], kst('2026-12-10T08:16:00'), kst('2026-12-10T08:25:00')), true);
  assert.equal(ok('파월 기자회견 주목…연준 점도표 관심', kst('2026-12-09T09:00:00'), kst('2026-12-10T05:00:00')), false, '발표 전에 나온 기사(예고 낱말이 없어도)');
  assert.equal(ok(POST[0], AT, AT), true, '발표 시각에 나온 기사는 남김');
  assert.equal(ok(PRE[1], kst('2026-12-09T13:00:00'), AT), false, '발표 시각부터 거름');
  assert.equal(ok(POST[0], undefined, kst('2026-12-10T05:00:00')), false, '발표 뒤 — 시각 모르는 기사는 뺌');
  assert.equal(ok(PRE[1], kst('2026-12-09T13:00:00'), AT - 60e3), true, '발표 전엔 다 남김');
  assert.equal(src.macroHeadOk(PRE[1], kst('2026-12-09T13:00:00'), undefined, kst('2026-12-10T05:00:00')), true, '발표 시각을 모르면 그대로');
  // 화면 — 봇과 같은 낱말 · 일정 칸 기사
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const linkFns = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const block = appJs.slice(appJs.indexOf('const THEME_STALE_MS'), appJs.indexOf('function renderBoard('));
  const clock = appJs.slice(appJs.indexOf('function marketClock('), appJs.indexOf('\n', appJs.indexOf('const krHours = ')) + 1);
  const ctx = { state: { data: { quotes: [] } }, location: { href: 'https://example.com/' }, URL };
  const g = vm.runInNewContext(`${top}\n${linkFns}\n${clock}\n${block}; ({ themesHtml, MACRO_PRE_RE, macroHeadOk })`, ctx);
  assert.equal(g.MACRO_PRE_RE.source, src.MACRO_PRE_RE.source, '화면·봇 예고 낱말이 같음');
  assert.equal(g.MACRO_PRE_RE.flags, src.MACRO_PRE_RE.flags);
  for (const [t, ms, now] of [[PRE[0], kst('2026-12-10T08:12:00'), kst('2026-12-10T08:25:00')], [POST[0], kst('2026-12-10T08:16:00'), kst('2026-12-10T08:25:00')], ['파월 기자회견 주목', kst('2026-12-09T09:00:00'), kst('2026-12-10T05:00:00')], [PRE[1], kst('2026-12-09T13:00:00'), AT - 60e3]])
    assert.equal(g.macroHeadOk(t, ms, AT, now), src.macroHeadOk(t, ms, AT, now), `화면·봇 같은 판단: ${t}`);
  const H = (t, ms, i) => ({ t, link: `https://news.example.com/p${i}`, src: '테스트일보', ms });
  const fomc = { id: 'FOMC-20261209', w: 'FOMC', t: 'FOMC 금리 결정', m: 'US', kd: '20261210', b: '새벽 4시 FOMC 금리 결정', at: AT,
    heads: [H(POST[0], kst('2026-12-10T08:16:00'), 1), H(PRE[0], kst('2026-12-10T08:12:00'), 2), H(POST[2], kst('2026-12-10T08:06:00'), 3), H(PRE[1], kst('2026-12-09T13:00:00'), 4), H('파월 기자회견 주목…연준 점도표 관심', kst('2026-12-09T09:00:00'), 5)] };
  const shown = (h) => [...h.matchAll(/href="https:\/\/news\.example\.com\/(p\d)"/g)].map((x) => x[1]);
  assert.deepEqual(shown(g.themesHtml(null, kst('2026-12-10T08:25:00'), { items: [fomc] })), ['p1', 'p3'], '발표 뒤 — 예고 기사·발표 전 기사(예고 낱말이 없어도)는 안 보임(봇이 받기에 실패해 직전 기사를 둔 때에도)');
  assert.deepEqual(shown(g.themesHtml(null, kst('2026-12-09T15:00:00'), { items: [{ ...fomc, heads: [fomc.heads[3]] }] })), ['p4'], '발표 전엔 그대로');
  // 한눈에 시장 일정 줄 — 지난 일정은 class past(옅게) · 도움말
  assert.ok(appJs.includes("sched.map((x) => `<a href=\"./calendar.html?d=${esc(x.d)}\"${x.past ? ' class=\"past\" title=\"발표 시각이 지남\"' : ''}>${esc(x.text)}</a>`)"), '지난 일정은 class past');
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8'), help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(css.includes('.bm-sched a.past { color: var(--muted); font-weight: 400; }'), '지난 일정은 옅게');
  assert.ok(help.includes('발표 시각이 지난 일정은 ‘오늘 새벽 4시 FOMC 금리 결정 발표됨’처럼 옅게') && help.includes('‘내일 새벽’·‘앞두고’ 같은 예고 기사는 빼요') && help.includes('발표 뒤 15분은 봇이 돌 때마다(약 5분)'), '도움말');
});

await test('장중 내 종목 급변(188차, 12/9 사용자 요청 — 텔레그램 · 국내만): 국내 정규장 동안 내 국내 종목 등락이 ±5%의 배수(5·10·…·25%)를 처음 넘으면 바로(같은 종목·방향·단계는 하루 한 번 · 건너뛴 단계는 높은 것 하나) · 이유는 급등락 기록의 오늘 줄(거꾸로 말하는 AI 진단은 뺌) · 이유가 없거나 시장 흐름뿐이면 2시간 안에 생길 때 한 번 더 · 아침 조건 알림과 같은 움직임은 안 보냄 · 체결 전·장 밖·미국·지난날·묵은 시세는 안 봄 · move false면 끔', async () => {
  const al = await import(new URL('./alerts.mjs', import.meta.url));
  const at = (hm, d = '2026-12-09') => T(`${d}T${hm}:00+09:00`);
  const SITE = 'https://rok-ljm.github.io/RealTime_StockNews/';
  // ① 기준 — 없거나 이상하면 5 · false·0이면 끔
  assert.deepEqual([undefined, { move: 7 }, { move: '3.5' }, { move: true }, { move: 30 }, { move: -1 }, { move: '' }, { move: 'x' }].map((c) => al.moveStep(c)), [5, 7, 3.5, 5, 5, 5, 5, 5]);
  assert.deepEqual([{ move: false }, { move: 'false' }, { move: 0 }, { move: '0' }].map((c) => al.moveStep(c)), [0, 0, 0, 0], '끔');
  assert.equal(al.moveStep(null), 5);
  // ② 단계 — 30% 아래 배수까지(소수 기준도 오차 없이)
  assert.deepEqual([[4.99, 5], [5, 5], [-5.01, 5], [10, 5], [24.99, 5], [29.9, 5], [100, 5], [NaN, 5], [7, 0], [2.1, 0.7], [29.9, 7.5], [-30, 10]].map(([p, s]) => al.moveLevel(p, s)),
    [0, 1, 1, 2, 4, 5, 5, 0, 0, 3, 3, 2]);
  // ③ 새로 넘은 것 — 12/9 13:42
  const N = at('13:42');
  const kq = (code, name, pct, price, more = {}) => ({ ok: true, code, name, market: 'KR', marketStatus: 'OPEN', changePct: pct, price, volume: 1000, asOf: new Date(N).toISOString(), ...more });
  const Q = [kq('411080', '샌즈랩', -5.31, 4120), kq('009150', '삼성전기', 10.2, 318500), kq('005930', '삼성전자', 6, 101000), kq('042700', '한미반도체', 5.5, 98000, { volume: 0 }),
    kq('012450', '한화에어로스페이스', -7, 1200000, { marketStatus: 'CLOSE' }), { ...kq('TSLA', '테슬라', -8, 400), market: 'US' }, kq('278470', '에이피알', 5.2, 300000), kq('000660', 'SK하이닉스', 10.5, 600000),
    kq('034020', '두산에너빌리티', -6, 70000, { asOf: new Date(at('15:30', '2026-12-08')).toISOString() }), { ok: false, code: '010120', name: 'LS ELECTRIC', market: 'KR' }];
  const sent0 = new Set(['009150|1|1', '005930|1|1']), morning0 = new Set(['278470|pct', '000660|pct', '411080|pct']);
  assert.deepEqual(al.findMoves(Q, 5, sent0, morning0, 5, N).map((m) => [m.code, m.s, m.k, m.cover]),
    [['411080', -1, 1, false], ['009150', 1, 2, false], ['278470', 1, 1, true], ['000660', 1, 2, false]],
    '이미 보낸 단계·체결 전·장 밖·미국·지난날 시세·못 받은 종목은 아님 · 아침 등락 알림이 알린 5% 단계는 보낸 것으로(10% 단계·내림은 보냄)');
  assert.equal(al.findMoves(Q, 5, new Set(), new Set(), 5, N + 21 * 60e3).length, 0, '시세 파일이 20분 넘게 묵었으면 안 봄');
  assert.equal(al.findMoves(Q, 5, new Set(), new Set(), 5, N + 20 * 60e3).length, 5, '딱 20분은 봄');
  assert.deepEqual([5.2, 6.1].map((p) => al.findMoves([kq('278470', '에이피알', p, 300000)], 3, new Set(), new Set(['278470|pct']), 5, N)[0].cover), [true, false], '아침 기준(5%) 아래 단계만 겹침');
  // ④ 오늘 이유 — 급등락 기록(moves.json)
  const MV = { '411080': [{ d: '20261209', p: -5.3, r: '샌즈랩, 최대주주 지분 매각 소식에 급락', s: 'news' }, { d: '20261208', p: 3, r: '어제 일', s: 'news' }],
    '009150': [{ d: '20261209', p: 10.2, r: '', s: '' }], '005930': [{ d: '20261209', p: -6, r: '실적 호조에 급등', s: 'ai' }], '000660': [{ d: '20261208', p: 9, r: '어제 이유', s: 'news' }] };
  assert.deepEqual(al.moveWhyOf(MV, '411080', '20261209', -5.31), { r: '샌즈랩, 최대주주 지분 매각 소식에 급락', s: 'news' });
  assert.equal(al.moveWhyOf(MV, '009150', '20261209', 10.2), null, '이유가 빈 줄');
  assert.equal(al.moveWhyOf(MV, '005930', '20261209', -6), null, '지금 방향과 거꾸로 말하는 AI 진단');
  assert.deepEqual(al.moveWhyOf(MV, '005930', '20261209', 6), { r: '실적 호조에 급등', s: 'ai' });
  assert.equal(al.moveWhyOf(MV, '000660', '20261209', 10.5), null, '어제 줄은 아님');
  assert.equal(al.moveWhyOf(null, '000660', '20261209', 10.5), null);
  assert.deepEqual([null, { s: 'ai' }, { s: 'disc' }, { s: 'news' }, { s: 'mkt' }, { s: '' }].map((w) => al.whyRank(w)), [-1, 3, 2, 1, 0, 0]);
  // ⑤ 메시지
  const byCode = (c) => Q.find((q) => q.code === c);
  const L = [{ code: '411080', q: byCode('411080'), s: -1, k: 1 }, { code: '009150', q: byCode('009150'), s: 1, k: 2 }];
  assert.equal(al.moveText(L, 5, new Map([['411080', al.moveWhyOf(MV, '411080', '20261209', -5.31)], ['009150', { r: '[계약] 단일판매ㆍ공급계약체결', s: 'disc' }]]), N),
    ['[장중 급변 13:42]', '샌즈랩 -5.31% — 등락 -5% 넘음 (4,120원)', '· 기사: 샌즈랩, 최대주주 지분 매각 소식에 급락', '삼성전기 +10.20% — 등락 +10% 넘음 (318,500원)', '· 공시 [계약] 단일판매ㆍ공급계약체결', SITE].join('\n'));
  assert.equal(al.moveText(L, 5, new Map([['411080', { r: '코스피 -2.10% 흐름 — 종목만의 이유 기사 없음', s: 'mkt' }]]), N),
    ['[장중 급변 13:42]', '샌즈랩 -5.31% — 등락 -5% 넘음 (4,120원)', '· 시장 흐름: 코스피 -2.10% 흐름 — 종목만의 이유 기사 없음', '삼성전기 +10.20% — 등락 +10% 넘음 (318,500원)', '· 아직 이유 기사·공시 없음',
      '이유 기사·공시·AI 진단이 새로 나오면 한 번 더 알려 드려요', SITE].join('\n'), '이유가 없거나 시장 흐름뿐이면 한 번 더 알린다는 줄');
  assert.equal(al.moveText([L[0]], 2.5, new Map([['411080', { r: '외국인 매도에 급락', s: 'ai' }]]), N), ['[장중 급변 13:42]', '샌즈랩 -5.31% — 등락 -2.5% 넘음 (4,120원)', '· AI 진단: 외국인 매도에 급락', SITE].join('\n'), '소수 기준');
  // ⑥ 실행 — 13:42(둘 보냄 · 아침 알림과 겹친 것은 적기만) → 13:47(이유 한 번 더) → 13:52(없음) → 14:10(다음 단계)
  const root = workspace();
  const ENV = { TELEGRAM_BOT_TOKEN: '123:TEST', TELEGRAM_CHAT_ID: '42' };
  const OK_TG = [{ re: /api\.telegram\.org\/bot[^/]+\/sendMessage/, fn: () => json({ ok: true, result: {} }) }];
  NET.calls = []; NET.bodies = []; NET.routes = OK_TG;
  const tgN = () => NET.calls.filter((u) => u.includes('api.telegram.org')).length;
  const lastText = () => { const i = NET.calls.map((u, k) => (u.includes('api.telegram.org') ? k : -1)).filter((k) => k >= 0).pop(); return i == null ? '' : JSON.parse(NET.bodies[i]).text; };
  const stPath = path.join(root, 'state', 'stockmoves.json'), st = () => JSON.parse(fs.readFileSync(stPath, 'utf8'));
  const putQ = (list, t) => writeData(root, 'quotes.json', { quotes: list.map((q) => ({ ...q, asOf: new Date(t).toISOString() })), closed: {} });
  fs.writeFileSync(path.join(root, 'config', 'alerts.json'), JSON.stringify({ pct: 5 })); // 저장소처럼 아침 등락 기준 5%(기본 3%면 5% 단계는 아침 알림과 다른 움직임이라 보냄)
  assert.equal(await al.runStockMoves({ root, now: N, env: {} }), '설정 없음');
  assert.equal(await al.runStockMoves({ root, now: N, env: ENV }), '시세 없음');
  const Q2 = [kq('411080', '샌즈랩', -5.31, 4120), kq('009150', '삼성전기', 10.2, 318500), kq('278470', '에이피알', 5.4, 300000)];
  putQ(Q2, N);
  writeData(root, 'moves.json', { '411080': MV['411080'] });
  fs.mkdirSync(path.join(root, 'state'), { recursive: true });
  fs.writeFileSync(path.join(root, 'state', 'alerts.json'), JSON.stringify({ day: '2026-12-09', sent: ['278470|pct'] }));
  assert.equal(await al.runStockMoves({ root, now: N, env: ENV }), '보냄 급변 2 · 이유 0');
  assert.equal(tgN(), 1, '한 메시지로');
  assert.equal(lastText(), ['[장중 급변 13:42]', '샌즈랩 -5.31% — 등락 -5% 넘음 (4,120원)', '· 기사: 샌즈랩, 최대주주 지분 매각 소식에 급락', '삼성전기 +10.20% — 등락 +10% 넘음 (318,500원)', '· 아직 이유 기사·공시 없음',
    '이유 기사·공시·AI 진단이 새로 나오면 한 번 더 알려 드려요', SITE].join('\n'));
  assert.deepEqual(st().sent.sort(), ['009150|1|1', '009150|1|2', '278470|1|1', '411080|-1|1'], '보낸 단계 아래도 적음 · 아침 알림과 겹친 것도');
  assert.deepEqual(st().wait, [{ code: '009150', s: 1, at: N }], '이유 없이 보낸 것만 기다림');
  const N2 = at('13:47');
  putQ(Q2, N2);
  writeData(root, 'moves.json', { '411080': MV['411080'], '009150': [{ d: '20261209', p: 10.2, r: '수주 기대에 급등', s: 'ai' }] });
  assert.equal(await al.runStockMoves({ root, now: N2, env: ENV }), '보냄 급변 0 · 이유 1');
  assert.equal(lastText(), ['[장중 급변 이유 13:47]', '삼성전기 (지금 +10.20%)', '· AI 진단: 수주 기대에 급등', SITE].join('\n'));
  assert.deepEqual(st().wait, []);
  assert.equal(await al.runStockMoves({ root, now: at('13:52'), env: ENV }), '새 알림 없음');
  const N3 = at('14:10');
  putQ([kq('411080', '샌즈랩', -10.4, 3700), kq('009150', '삼성전기', 9, 312000), kq('278470', '에이피알', 5.6, 301000)], N3);
  assert.equal(await al.runStockMoves({ root, now: N3, env: ENV }), '보냄 급변 1 · 이유 0');
  assert.match(lastText(), /^\[장중 급변 14:10\]\n샌즈랩 -10\.40% — 등락 -10% 넘음 \(3,700원\)\n· 기사: 샌즈랩, 최대주주 지분 매각 소식에 급락\nhttps:/);
  assert.equal(tgN(), 3);
  // 아침 알림과 겹친 것만 → 보내지 않고 적기만 · 어제 기록·어제 아침 알림은 안 셈
  const r2 = workspace();
  const st2 = () => JSON.parse(fs.readFileSync(path.join(r2, 'state', 'stockmoves.json'), 'utf8'));
  fs.writeFileSync(path.join(r2, 'config', 'alerts.json'), JSON.stringify({ pct: 5 }));
  writeData(r2, 'quotes.json', { quotes: [kq('278470', '에이피알', 5.4, 300000)], closed: {} });
  fs.mkdirSync(path.join(r2, 'state'), { recursive: true });
  fs.writeFileSync(path.join(r2, 'state', 'alerts.json'), JSON.stringify({ day: '2026-12-09', sent: ['278470|pct'] }));
  assert.equal(await al.runStockMoves({ root: r2, now: N, env: ENV }), '아침 알림과 겹침');
  assert.equal(tgN(), 3);
  assert.deepEqual(st2().sent, ['278470|1|1']);
  fs.writeFileSync(path.join(r2, 'state', 'alerts.json'), JSON.stringify({ day: '2026-12-08', sent: ['278470|pct'] }));
  fs.writeFileSync(path.join(r2, 'state', 'stockmoves.json'), JSON.stringify({ day: '2026-12-08', sent: ['278470|1|1'], wait: [{ code: '278470', s: 1, at: at('14:00', '2026-12-08') }] }));
  assert.equal(await al.runStockMoves({ root: r2, now: N, env: ENV }), '보냄 급변 1 · 이유 0', '어제 기록·어제 아침 알림은 안 셈');
  assert.deepEqual(st2(), { day: '2026-12-09', sent: ['278470|1|1'], wait: [{ code: '278470', s: 1, at: N }] });
  // 시장 흐름 이유만 생기면 계속 기다림 · 방향이 바뀐 종목·2시간 지난 기다림은 이유가 생겨도 안 보냄
  writeData(r2, 'moves.json', { '278470': [{ d: '20261209', p: 5.4, r: '코스피 +2.10% 흐름 — 종목만의 이유 기사 없음', s: 'mkt' }] });
  writeData(r2, 'quotes.json', { quotes: [kq('278470', '에이피알', 5.4, 300000, { asOf: new Date(at('14:20')).toISOString() })], closed: {} });
  assert.equal(await al.runStockMoves({ root: r2, now: at('14:20'), env: ENV }), '새 알림 없음', '시장 흐름은 한 번 더 보낼 이유가 아님');
  assert.equal(st2().wait.length, 1);
  writeData(r2, 'moves.json', { '278470': [{ d: '20261209', p: -1.2, r: '외국인 매도에 하락', s: 'news' }] });
  writeData(r2, 'quotes.json', { quotes: [kq('278470', '에이피알', -1.2, 290000, { asOf: new Date(at('14:30')).toISOString() })], closed: {} });
  assert.equal(await al.runStockMoves({ root: r2, now: at('14:30'), env: ENV }), '새 알림 없음', '오름으로 알린 뒤 내림으로 바뀜');
  assert.equal(st2().wait.length, 1, '기다림은 남음');
  writeData(r2, 'moves.json', { '278470': [{ d: '20261209', p: 5.5, r: '신제품 기대에 상승', s: 'news' }] });
  writeData(r2, 'quotes.json', { quotes: [kq('278470', '에이피알', 5.5, 300500, { asOf: new Date(at('15:43')).toISOString() })], closed: {} });
  assert.equal(await al.runStockMoves({ root: r2, now: at('15:43'), env: ENV }), '새 알림 없음', '2시간 지난 기다림');
  assert.deepEqual(st2().wait, []);
  // 실패 — 보낸 것으로 안 적어 다음 회차에 다시 · 9종목이면 8·1로 나눔 · 끔
  const r3 = workspace();
  writeData(r3, 'quotes.json', { quotes: Array.from({ length: 9 }, (_, i) => kq(String(100000 + i), `종목${i}`, -5 - i * 0.1, 1000 + i)), closed: {} });
  NET.routes = [{ re: /api\.telegram\.org/, fn: () => json({ ok: false }, 401) }];
  await assert.rejects(al.runStockMoves({ root: r3, now: N, env: ENV }), /텔레그램 보내기 실패\(401\)/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r3, 'state', 'stockmoves.json'), 'utf8')).sent, [], '실패면 보낸 기록 없음');
  NET.routes = OK_TG;
  const c0 = tgN();
  assert.equal(await al.runStockMoves({ root: r3, now: N, env: ENV }), '보냄 급변 9 · 이유 0');
  assert.equal(tgN() - c0, 2, '8종목씩 나눠 보냄');
  fs.writeFileSync(path.join(r3, 'config', 'alerts.json'), JSON.stringify({ move: false }));
  assert.equal(await al.runStockMoves({ root: r3, now: N, env: ENV }), '꺼 둠');
  // 저장소 기준 파일(5%) · 설명서
  const cfgRepo = JSON.parse(fs.readFileSync(new URL('../config/alerts.json', import.meta.url), 'utf8'));
  assert.equal(cfgRepo.move, 5);
  assert.equal(al.moveStep(cfgRepo), 5);
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('<b>④ 장중 종목 급변</b>') && help.includes('config/alerts.json의 <code>move</code>') && help.includes('네 가지를 알려 줘요'), '설명서');
});

await test("간밤 미국 한국 증시·지난 연동 기록(189차, 12/9 사용자 요청 — 2·5번): 업종 칸 맨 위에 미국 상장 한국 주식 ETF(EWY — 달러 기준, 오른쪽은 오늘 코스피) · 업종 대표 ETF가 간밤 ±2% 넘게 움직인 줄엔 최근 6개월 일봉으로 센 'ETF가 같은 쪽으로 ±2% 넘게 움직인 날 N번 · 다음 국내 거래일에 함께 움직인 날 M번'(국내 연속 두 거래일 사이 미국 장이 딱 하나일 때만 짝 · 국내 오늘 봉 빼고 · 보합은 안 셈 · 3번 이상인 종목만) · ETF 일봉은 국내 하루 한 번", async () => {
  // 봇 — 짝짓기·세기
  const kd = (d, h = '00:00') => T(`${d}T${h}:00Z`); // 국내 일봉(한국 09:00)
  const ud = (d) => T(`${d}T14:30:00Z`); // 미국 일봉(뉴욕 09:30, 겨울)
  const US = { dates: ['2026-11-24', '2026-11-25', '2026-11-27', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09'].map(ud),
    closes: [100, 97, 100, 102, 99.96, 103, 107, 109.1357, 106, 108.12, 115] };
  // 11/26 미국 추수감사절 휴장(낀 장 없음) · 12/3 국내 휴장(미국 12/2·12/3 두 장이 낌) · 12/1 뒤에 날짜가 거꾸로 된 봉(무시) · 12/8 같은 날 봉 둘(뒤 것) · 12/9는 오늘(덜 찬 봉)
  const KR = { dates: [kd('2026-11-24'), kd('2026-11-25'), kd('2026-11-26'), kd('2026-11-27'), kd('2026-11-30'), kd('2026-12-01'), kd('2026-11-25'), kd('2026-12-02'), kd('2026-12-04'), kd('2026-12-07'), kd('2026-12-08'), kd('2026-12-08', '06:30'), kd('2026-12-09')],
    closes: [1000, 1000, 1000, 1000, 1000, 1000, 500, 990, 1010, 1020, 1030, 1010, 1500] };
  // 11/24는 앞 봉 없는 첫 장(뺌) · 11/25 −3.00%→보합 · 11/27 +3.09%→보합 · 11/30 +2.00%→보합 · 12/1 −2.00%→내림 · 12/4 +1.996%(반올림 2.00%)→오름 · 12/7 −2.87%→내림
  assert.deepEqual(src.coMoves(US, KR, { krToday: '20261209' }), [1, 3, 2, 3, '20261126']);
  assert.deepEqual(src.coMoves(US, KR, { krToday: '20261209', th: 3 }), [0, 1, 0, 1, '20261126'], '기준을 바꾸면(첫 날짜는 그대로)');
  assert.deepEqual(src.coMoves(US, KR, {}), [2, 4, 2, 3, '20261126'], '오늘 봉을 넣으면 12/8 +2.00% 다음 12/9도 셈(그래서 뺌)');
  assert.deepEqual(src.coMoves(null, KR, {}), [0, 0, 0, 0, ''], '미국 일봉이 없으면 0');
  assert.equal(src.CO_TH, 2);
  // 봇 — 파일에 붙이기(하루 한 번 받기·이어 쓰기)
  const flat = { dates: KR.dates.slice(0, 6), closes: [1000, 1000, 1000, 1000, 1000, 1000] };
  const hist = { '053800': KR, '042510': flat, '005930': KR };
  const ix = { KOSPI: KR };
  const calls = [], fail = new Set();
  const fetchHist = async (item, range) => { calls.push(`${item.code}|${item.market}|${range}`); if (fail.has(item.code)) throw new Error('받기 실패'); return US; };
  const AT = T('2026-12-09T07:30:00+09:00');
  const NX = () => ({ at: AT, sectors: [{ name: '사이버보안', etf: 'CIBR', pct: 4.5, codes: ['053800', '042510', '411080', '150900'] }, { name: '한국 증시', etf: 'EWY', sub: '달러 기준', kr: true, pct: 2.1, codes: [] },
    { name: '비트코인', etf: 'BTC-USD', sub: '24시간', pct: -3, codes: [] }, { name: '로봇', etf: 'BOTZ', pct: 1, codes: ['277810'] }] });
  const n1 = await src.overnightCo(NX(), null, hist, ix, AT, fetchHist);
  assert.deepEqual(calls, ['CIBR|US|6mo', 'EWY|US|6mo'], '내 종목(과거 시세가 있는 것)이 든 업종·한국 증시만 받음(비트코인·내 종목 없는 업종은 안 받음)');
  assert.deepEqual(n1.co, { CIBR: { '053800': [1, 3, 2, 3, '20261126'], '042510': [0, 2, 0, 1, '20261126'] }, EWY: { KOSPI: [1, 3, 2, 3, '20261126'] } });
  assert.deepEqual([n1.coTh, n1.coDay], [2, '20261209']);
  calls.length = 0;
  const n2 = await src.overnightCo(NX(), n1, hist, ix, AT + 10 * MIN, fetchHist);
  assert.deepEqual([calls, n2.co], [[], n1.co], '같은 날 다시 세면 직전 것을 이음(안 받음)');
  const n3 = await src.overnightCo(NX(), n2, { ...hist, '411080': KR }, ix, AT + 20 * MIN, fetchHist);
  assert.deepEqual(calls, ['CIBR|US|6mo'], '그날 새로 든 종목이 있는 업종만 다시');
  assert.deepEqual(Object.keys(n3.co.CIBR).sort(), ['042510', '053800', '411080']);
  assert.deepEqual(n3.co.EWY, n1.co.EWY);
  calls.length = 0;
  const n4 = await src.overnightCo(NX(), n3, { '053800': KR }, ix, AT + 30 * MIN, fetchHist);
  assert.deepEqual([calls, Object.keys(n4.co.CIBR)], [[], ['053800']], '뺀 종목은 지움');
  const n5 = await src.overnightCo(NX(), n4, hist, ix, T('2026-12-10T07:30:00+09:00'), fetchHist);
  assert.deepEqual([calls, n5.coDay], [['CIBR|US|6mo', 'EWY|US|6mo'], '20261210'], '다음 날엔 다시 받음');
  calls.length = 0; fail.add('CIBR');
  const n6 = await src.overnightCo(NX(), null, hist, ix, AT, fetchHist);
  assert.deepEqual([calls, Object.keys(n6.co)], [['CIBR|US|6mo', 'EWY|US|6mo'], ['EWY']], '못 받은 ETF는 빼고(다음 회차에 다시)');
  fail.add('EWY');
  const n7 = await src.overnightCo(NX(), null, hist, ix, AT, fetchHist);
  assert.ok(!('co' in n7) && !('coDay' in n7) && !('coTh' in n7), '하나도 못 세면 붙이지 않음');
  assert.equal((await src.overnightCo(NX(), null, hist, null, AT, async () => US)).co.EWY, undefined, '코스피 하루 종가가 없으면 한국 증시는 없음');
  assert.ok(src.US_SECTORS.some((s) => s.etf === 'EWY' && s.kr && s.name === '한국 증시' && s.sub === '달러 기준' && !s.codes.length), '한국 증시는 내 종목 없이(급등락 기록·왜 움직였나의 간밤 업종 줄에 안 씀)');
  // 봇 — 회차(fetch.mjs): 과거 시세 뒤에 세어 overnight.json에 · 못 셌다가 세면 다시 씀 · 같은 날엔 ETF 일봉을 다시 안 받음
  const MORN = T('2026-10-15T22:30:00Z'); // 10/16(금) 07:30
  let coFail = true, coCalls = 0;
  const yahooCo = (m, u) => {
    const sym = decodeURIComponent(m[1]);
    if (/interval=5m/.test(u)) return json({ chart: { result: [{ meta: {}, timestamp: [], indicators: { quote: [{ close: [] }] } }] } });
    if (/range=6mo/.test(u) && (sym === 'SOXX' || sym === 'EWY')) { coCalls++; if (coFail) return json({ chart: { result: null } }); }
    return json(yahooChart(sym, null));
  };
  const root = workspace();
  await pipeline(root, { yahoo: yahooCo }, MORN);
  const o1 = read(root, 'overnight.json');
  assert.ok(o1.sectors.some((s) => s.etf === 'EWY' && s.kr === true && s.sub === '달러 기준' && s.name === '한국 증시' && Number.isFinite(s.pct)), '한국 증시 줄');
  assert.ok(!('co' in o1), '못 세면 등락만');
  coFail = false;
  await pipeline(root, { yahoo: yahooCo }, MORN + 10 * MIN);
  const o2 = read(root, 'overnight.json');
  assert.equal(o2.at, MORN + 10 * MIN, '지난 연동 기록이 생기면 다시 씀');
  assert.deepEqual(Object.keys(o2.co).sort(), ['EWY', 'SOXX']);
  assert.deepEqual(Object.keys(o2.co.SOXX).sort(), ['000660', '005930'], '내 종목(과거 시세가 있는 것)만');
  assert.deepEqual(Object.keys(o2.co.EWY), ['KOSPI'], '한국 증시는 코스피(지수 하루 종가)');
  assert.ok([...Object.values(o2.co.SOXX), o2.co.EWY.KOSPI].every((a) => Array.isArray(a) && a.length === 5 && a.slice(0, 4).every(Number.isInteger)));
  assert.deepEqual([o2.coTh, o2.coDay], [2, '20261016']);
  const c2 = coCalls;
  await pipeline(root, { yahoo: yahooCo }, MORN + 20 * MIN);
  assert.deepEqual([coCalls, read(root, 'overnight.json').at], [c2, MORN + 10 * MIN], '같은 날엔 ETF 일봉을 다시 안 받고 · 같으면 안 씀');
  // 화면
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const nxs = appJs.slice(appJs.indexOf('// ---------- 간밤 미국(141차)'), appJs.indexOf('function renderBoard('));
  const lk = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const npo = appJs.slice(appJs.indexOf('function nxtPreOf('), appJs.indexOf('function extRow('));
  const ctx = { state: { nxAll: false, data: { quotes: [{ code: '053800', name: '안랩' }, { code: '042510', name: '라온시큐어' }, { code: '411080', name: '샌즈랩' }, { code: '150900', name: '파수' }, { code: '010120', name: 'LS ELECTRIC' }, { code: '005930', name: '삼성전자' }] } },
    lastTimeOf: () => '', location: { href: 'https://rok-ljm.github.io/RealTime_StockNews/' }, URL };
  const f = vm.runInNewContext(`${top}${lk}${a}${b}${npo}${nxs}; ({ overnightHtml })`, ctx);
  const at = (s) => T(s + '+09:00');
  const D = { at: at('2026-12-09T06:40:00'), session: '20261208', coTh: 2, sectors: [
    { name: '한국 증시', etf: 'EWY', sub: '달러 기준', kr: true, pct: 2.4, codes: [] }, { name: '사이버보안', etf: 'CIBR', pct: 4.55, codes: ['053800', '042510', '411080', '150900'] },
    { name: '반도체', etf: 'SOXX', pct: 1.1, codes: ['005930'] }, { name: '전력망', etf: 'GRID', pct: -2.5, codes: ['010120'] }, { name: '원전', etf: 'NLR', pct: 0.4, codes: [] },
    { name: '태양광', etf: 'TAN', pct: 1.6, codes: [] }, { name: '로봇', etf: 'BOTZ', pct: -1.2, codes: [] }, { name: '방산', etf: 'ITA', pct: 0.2, codes: [] }],
    co: { EWY: { KOSPI: [6, 9, 5, 7, '20260610'] }, CIBR: { '053800': [7, 11, 4, 8, '20260701'], '042510': [5, 11, 3, 8, '20260901'], '411080': [1, 2, 1, 2, '20260610'], '150900': [9, 11, 6, 8, '20260610'] },
      SOXX: { '005930': [8, 12, 6, 9, '20260610'] }, GRID: { '010120': [2, 2, 3, 5, '20260801'] } }, news: [] };
  const h = f.overnightHtml(D, at('2026-12-09T09:30:00'), false);
  assert.deepEqual([...h.matchAll(/<td class="sec">([^<]+)</g)].map((m) => m[1]), ['한국 증시', '사이버보안', '전력망', '태양광', '로봇', '반도체', '원전', '방산'], '한국 증시는 맨 위 · 업종은 크게 움직인 순');
  assert.ok(h.includes('<small>EWY · 달러 기준</small>'), '달러 기준이라고');
  assert.equal((h.match(/<tr class="more">/g) || []).length, 2, '더 보기는 업종만 셈(한국 증시는 늘 보임)');
  assert.ok(h.includes('data-nx="all">2업종 더 보기'));
  assert.ok(h.includes('<td class="my"><span class="nx-one">코스피</span><div class="nx-co">EWY +2% 넘게 오른 날 9번 · 다음 국내 거래일에 함께 오른 날 — 코스피 6번 <span class="dim">(6/10부터)</span></div></td>'), '코스피 숫자 없이(지수 시세 없음) · 지난 기록은 코스피');
  assert.ok(h.includes('<div class="nx-co">CIBR +2% 넘게 오른 날 11번 · 다음 국내 거래일에 함께 오른 날 — 안랩 7번 · 라온시큐어 5번 · 파수 9번 <span class="dim">(6/10부터)</span></div>'),
    '보이는 종목 중 3번 이상만(샌즈랩 2번은 뺌) · 날 수가 같으면 한 번만 · 가장 이른 날짜부터');
  assert.ok(h.includes('<div class="nx-co">GRID −2% 넘게 내린 날 5번 · 다음 국내 거래일에 함께 내린 날 — LS ELECTRIC 3번 <span class="dim">(8/1부터)</span></div>'), '내린 날은 내린 기록');
  assert.ok(!h.includes('SOXX +2%'), '±2% 안쪽 줄엔 없음');
  assert.ok(h.includes('· 한국 증시(EWY)는 미국에 상장된 한국 주식 ETF라 원/달러 움직임도 섞여 있고, 옆은 오늘 코스피 · 작은 글은 최근 6개월 일봉으로 센 지난 기록 · 간밤 미국 등락도 지난 기록도 오늘 국내 종목의 오르내림 예측이 아니에요'), '아래 설명');
  assert.ok(f.overnightHtml(D, at('2026-12-09T09:30:00'), true).includes('<div class="nx-co">CIBR +2% 넘게 오른 날 11번 · 다음 국내 거래일에 함께 오른 날 — 안랩 7번 · 라온시큐어 5번 <span class="dim">(7/1부터)</span></div>'), '휴대폰은 보이는 3종목만(날짜도 그 안에서 가장 이른 것)');
  D.co.CIBR['042510'] = [5, 10, 3, 8, '20260901'];
  assert.ok(f.overnightHtml(D, at('2026-12-09T09:30:00'), false).includes('<div class="nx-co">CIBR +2% 넘게 오른 날 · 다음 국내 거래일에 함께 오른 날 — 안랩 11번 중 7번 · 라온시큐어 10번 중 5번 · 파수 11번 중 9번 <span class="dim">(6/10부터)</span></div>'), '종목마다 날 수가 다르면 N번 중 M번');
  ctx.state.market = { indices: [{ symbol: '^KS11', marketStatus: 'OPEN', changePct: 0.52 }] };
  assert.ok(f.overnightHtml(D, at('2026-12-09T09:30:00'), false).includes('<span class="nx-one">코스피<span class="nx-td up-c">+0.52%</span></span>'), '장중엔 오늘 코스피');
  for (const st of ['PREOPEN', 'CLOSE']) {
    ctx.state.market = { indices: [{ symbol: '^KS11', marketStatus: st, changePct: -0.4 }] };
    assert.ok(f.overnightHtml(D, at('2026-12-09T08:30:00'), false).includes('<span class="nx-one">코스피</span>'), `${st} — 예상 지수·전날 값은 숫자 없이`);
  }
  const plain = { ...D, coTh: undefined, sectors: D.sectors.filter((s) => !s.kr) };
  const hp = f.overnightHtml(plain, at('2026-12-09T09:30:00'), false);
  assert.ok(!hp.includes('nx-co') && !hp.includes('한국 증시') && hp.includes('체결된 종목만) · 간밤 미국 등락은 오늘 국내 종목의 오르내림 예측이 아니에요'), '기준·한국 증시가 없으면(지난 파일) 지난 기록·설명 없음');
  assert.ok(!f.overnightHtml({ ...D, co: { CIBR: {} } }, at('2026-12-09T09:30:00'), false).includes('nx-co'), '기록이 없는 종목뿐이면 없음');
  assert.ok(fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8').includes('.nx-t .nx-co { margin-top: 3px; color: var(--muted); font-size: 12px; line-height: 1.45; }'), '작은 글');
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('맨 위 <b>‘한국 증시’</b>는 미국에 상장된 한국 주식 ETF(EWY)의 간밤 등락이에요') && help.includes('달러로 거래돼 원/달러 환율 움직임도 섞여 있어요') && help.includes('그 줄 오른쪽엔 오늘 코스피 등락'), '도움말 — 한국 증시');
  assert.ok(help.includes('±2% 넘게 움직인 줄에는 내 종목 아래에 <b>지난 기록</b>이 작은 글로 붙어요') && help.includes('그런 날이 3번 이상 있었던 종목만') && help.includes('국내 휴장으로 미국 장이 둘 낀 날·미국 휴장일은 빼요') && help.includes('지난 기록일 뿐 앞으로도 그렇다는 뜻(예측)이 아니에요'), '도움말 — 지난 기록');
});
await test('보유 손익·지난번 본 뒤 새 기사(190차): 이 브라우저에만 저장 · 카드 보유 줄 · 한눈에 내 보유 합계 · 뉴스·공시 새 표시 · 보유 입력 창', async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const cut = (a, b) => { const i = appJs.indexOf(a), j = appJs.indexOf(b, i + 1); assert.ok(i >= 0 && j > i, '구역 ' + a); return appJs.slice(i, j); };
  const H = '// ---------- 보유 수량·평단(190차)', S = '// ---------- 지난번 본 뒤 새 기사·공시(190차)', W = '// ---------- 보유 입력 창 · 새 기사 줄 · 나갈 때 기록(190차)';
  const hold = cut(H, S), seen = cut(S, W), wire = cut(W, '// ---------- 화면 테마');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const grp = cut('const MARKET_GROUPS', '// 그 시장의 마지막 시세 시각');
  const clock = appJs.slice(appJs.indexOf('function marketClock('), appJs.indexOf('\n', appJs.indexOf('const krHours = ')) + 1);
  const hmF = appJs.slice(appJs.indexOf('function hmKst('), appJs.indexOf('\n}', appJs.indexOf('function hmKst(')) + 2);
  const ymd = appJs.slice(appJs.indexOf('const kstYmd = '), appJs.indexOf('\n', appJs.indexOf('const kstYmd = ')) + 1);
  const J = (x) => JSON.parse(JSON.stringify(x)); // 다른 실행 환경에서 만든 값 견주기
  const store = new Map();
  const ls = { fail: false, getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => { if (ls.fail) throw new Error('quota'); store.set(k, String(v)); } };
  const T0 = Date.parse('2026-12-09T09:10:00+09:00');
  store.set('stockdash.holdings', JSON.stringify({ v: 1, items: { '005930': { q: 10, a: 70000 }, 'bad code': { q: 1, a: 1 } } }));
  store.set('stockdash.seen', JSON.stringify({ at: T0, ids: {} }));
  const mk = (x = {}) => Object.assign({ innerHTML: '', value: '', textContent: '', className: '', hidden: false, on: {}, addEventListener(t, f) { this.on[t] = f; }, setAttribute(k, v) { this[k] = v; }, removeAttribute(k) { delete this[k]; } }, x);
  const els = { '#holder': mk({ open: false, showModal() { this.open = true; }, close() { this.open = false; } }), '#hdText': mk({ select() { this.selected = true; } }) };
  for (const id of ['#hdList', '#hdMsg', '#holdBtn', '#hdClose', '#hdSave', '#hdClear', '#hdCopy', '#hdFill', '#seenLine']) els[id] = mk();
  let rows = [];
  const row = (code, name, q, a) => { const iq = { value: q }, ia = { value: a }; return { dataset: { code, name }, iq, ia, querySelector: (s) => (s === '[data-k="q"]' ? iq : s === '[data-k="a"]' ? ia : null) }; };
  const docOn = {}, winOn = {}, calls = { render: 0, go: [], copy: [] };
  const sb = { state: { news: {}, disc: {} }, localStorage: ls, MOVER_THRESHOLD: 3, location: { href: 'https://rok-ljm.github.io/RealTime_StockNews/' }, URL, NOW: T0, copyFail: false,
    $: (s) => els[s] || null, window: { addEventListener: (t, f) => { winOn[t] = f; } },
    document: { hidden: false, addEventListener: (t, f) => { docOn[t] = f; }, querySelectorAll: (s) => (s === '#hdList .hd-row' ? rows : s === '#hdList input' ? rows.flatMap((r) => [r.iq, r.ia]) : []) },
    navigator: { clipboard: { writeText: async (t) => { if (sb.copyFail) throw new Error('거부'); calls.copy.push(t); } } },
    renderQuotes: () => { calls.render++; }, goToCard: (c) => { calls.go.push(c); } };
  const ctx = vm.createContext(sb);
  vm.runInContext(`Date.now = () => globalThis.NOW;\n${top}${grp}${clock}${hmF}\n${ymd}${hold}${seen}${wire}
globalThis.F = { holdNum, holdParse, holdMoney, holdUnit, holdQty, holdRow, holdSum, holdSumHtml, holdCollect, holdText, holdFromText, seenHash, seenParse, newsNew, discNew, seenNext, seenCommit, seenCount, seenWhen, seenLineHtml, renderSeenLine, HOLD_TIP };`, ctx);
  const F = sb.F, st = sb.state, TIP = F.HOLD_TIP;
  assert.deepEqual(J(st.hold), { '005930': { q: 10, a: 70000 } }, '저장된 보유를 읽음(이상한 코드는 버림)');
  assert.deepEqual(J(st.seenBase), { at: T0, ids: {} }, '지난번 나간 때를 읽음');
  // 넣은 글 읽기
  const nums = ['10', '1,000', ' 70,000원 ', '$12.5', '2.5주', '.5', '10.', '1000000000'].map(F.holdNum);
  assert.deepEqual(nums, [10, 1000, 70000, 12.5, 2.5, 0.5, 10, 1e9], '쉼표·원·$·주·띄어쓰기는 무시');
  assert.deepEqual(['', '  ', null, undefined].map(F.holdNum), [null, null, null, null], '비면 null');
  assert.ok(['0', '-5', 'abc', '1e3', '1.2.3', '2000000000', '0.0'].every((v) => Number.isNaN(F.holdNum(v))), '0 이하·숫자 아님·너무 크면 NaN');
  assert.deepEqual(J(F.holdParse(JSON.stringify({ v: 1, items: { '005930': { q: 10, a: 70000 }, 'BRK.B': { q: 0.5, a: 410.25 }, A: { q: 0, a: 1 }, B: { q: 1, a: -1 }, C: { q: 'x', a: 1 }, D: { q: 2e9, a: 1 }, E: null } }))),
    { '005930': { q: 10, a: 70000 }, 'BRK.B': { q: 0.5, a: 410.25 } }, '이상한 값은 버림');
  assert.deepEqual([F.holdParse(JSON.stringify({ v: 2, items: { A: { q: 1, a: 1 } } })), F.holdParse('{깨짐'), F.holdParse(null)].map(J), [{}, {}, {}], '판이 다르거나 깨졌으면 빈 값');
  // 금액 꼴
  assert.deepEqual([F.holdMoney(40000, 'KRW', true), F.holdMoney(-1234.5, 'KRW', true), F.holdMoney(0.4, 'KRW', true), F.holdMoney(-0.4, 'KRW', true), F.holdMoney(740000, 'KRW'), F.holdMoney(-500, 'KRW')],
    ['+40,000원', '-1,235원', '0원', '0원', '740,000원', '-500원'], '원은 정수(반올림은 0에서 먼 쪽) · 0은 부호 없음');
  assert.deepEqual([F.holdMoney(7.375, 'USD', true), F.holdMoney(-7.375, 'USD', true), F.holdMoney(1234.5, 'USD'), F.holdMoney(12, 'KRW2', true)], ['+$7.38', '-$7.38', '$1,234.50', '+12원'], '달러는 센트까지');
  assert.deepEqual([F.holdUnit(70123.45, 'KRW'), F.holdUnit(120.5, 'USD'), F.holdUnit(120.1234, 'USD'), F.holdQty(2.5), F.holdQty(1000)], ['70,123.45원', '$120.50', '$120.1234', '2.5주', '1,000주']);
  // 카드 보유 줄
  const kr = { ok: true, code: '005930', currency: 'KRW', price: 74000, change: 2000 };
  assert.equal(F.holdRow(kr, { q: 10, a: 70000 }), `<div class="hold-row" title="${TIP}"><span class="hold-label">보유</span>10주 · 평단 70,000원 · 평가 740,000원 · 손익 <b class="up-c">+40,000원 (+5.71%)</b> · 전일 대비 <b class="up-c">+20,000원</b></div>`);
  assert.equal(F.holdRow({ ok: true, code: 'NVDA', currency: 'USD', price: 118.25, change: -1.5 }, { q: 2.5, a: 120.5 }),
    `<div class="hold-row" title="${TIP}"><span class="hold-label">보유</span>2.5주 · 평단 $120.50 · 평가 $295.63 · 손익 <b class="down-c">-$5.63 (-1.87%)</b> · 전일 대비 <b class="down-c">-$3.75</b></div>`, '미국은 달러 그대로');
  assert.ok(F.holdRow({ ...kr, price: 70000, change: 0 }, { q: 10, a: 70000 }).includes('손익 <b class="flat-c">0원 (+0.00%)</b> · 전일 대비 <b class="flat-c">0원</b>'), '본전');
  assert.ok(F.holdRow({ ...kr, price: 70000 }, { q: 3, a: 70123.45 }).includes('평단 70,123.45원 · 평가 210,000원 · 손익 <b class="down-c">-370원 (-0.18%)</b>'), '평단 소수');
  assert.ok(F.holdRow({ ...kr, price: 69999, change: 0 }, { q: 1, a: 70000 }).includes('손익 <b class="down-c">-1원 (-0.00%)</b>'), '아주 작은 손실도 수익률 부호는 손익과 같게');
  assert.ok(!F.holdRow({ ...kr, change: undefined }, { q: 1, a: 1 }).includes('전일 대비'), '등락이 없으면 전일 대비 없음');
  assert.deepEqual([F.holdRow({ ...kr, ok: false }, { q: 1, a: 1 }), F.holdRow({ ...kr, price: 0 }, { q: 1, a: 1 }), F.holdRow({ ...kr, price: null }, { q: 1, a: 1 }), F.holdRow(kr, undefined)], ['', '', '', ''], '시세 없거나 보유 아님');
  // 한눈에 내 보유 합계
  const list = [kr, { ok: true, code: '000660', currency: 'KRW', price: 150000, change: -3000 }, { ok: false, code: '035420', currency: 'KRW' }, { ok: true, code: '373220', currency: 'KRW', price: 400000, change: 1000 }];
  const hd = { '005930': { q: 10, a: 70000 }, '000660': { q: 2, a: 160000 }, '035420': { q: 1, a: 100 } };
  assert.equal(F.holdSumHtml(list, hd), `<p class="bm-hold" title="${TIP}"><span>내 보유 2종목</span>평가 1,040,000원 · 손익 <b class="up-c">+20,000원 (+1.96%)</b> · 전일 대비 <b class="up-c">+14,000원</b> <span class="muted">(시세 없는 1종목 빼고)</span></p>`, '시세 있는 보유만 더함');
  assert.equal(F.holdSumHtml(list, { '000660': { q: 2, a: 160000 } }), `<p class="bm-hold" title="${TIP}"><span>내 보유 1종목</span>평가 300,000원 · 손익 <b class="down-c">-20,000원 (-6.25%)</b> · 전일 대비 <b class="down-c">-6,000원</b></p>`);
  assert.ok(!F.holdSumHtml([{ ...kr, change: undefined }], hd).includes('전일 대비'), '등락 없으면 전일 대비 없음');
  assert.deepEqual([F.holdSumHtml(list, {}), F.holdSumHtml(list, { '035420': { q: 1, a: 1 } }), F.holdSumHtml([kr, { ok: true, code: 'NVDA', currency: 'USD', price: 100 }], { '005930': { q: 1, a: 1 }, NVDA: { q: 1, a: 1 } }), F.holdSumHtml(list, null)], ['', '', '', ''], '보유 없음·시세 없는 것뿐·원과 달러 섞임');
  assert.equal(J(F.holdSum(list, hd)).miss, 1);
  // 창의 칸 → 저장 값 · 옮기기 글
  assert.deepEqual(J(F.holdCollect([{ code: '005930', name: '삼성전자', q: '10', a: '70,000' }, { code: '000660', name: 'SK하이닉스', q: '', a: ' ' }, { code: 'NVDA', name: '엔비디아', q: '2.5', a: '' }, { code: '035420', name: 'NAVER', q: '0', a: '100' }, { code: 'AAPL', q: 'x', a: '1' }])),
    { items: { '005930': { q: 10, a: 70000 } }, bad: ['엔비디아', 'NAVER', 'AAPL'] }, '둘 다 비면 보유 아님 · 하나만이거나 0·글자면 이름을');
  assert.equal(F.holdText({ '005930': { q: 10, a: 70000 }, NVDA: { q: 2.5, a: 120.5 } }), '005930 10 70000\nNVDA 2.5 120.5');
  assert.equal(F.holdText(null), '');
  assert.deepEqual(J(F.holdFromText('005930 10 70000\r\n  nvda   2.5 $120.5 \n\nXXXX 1 1\n000660 3\n035420 1 2 3\n373220 0 5', ['005930', 'NVDA', '000660', '035420', '373220'])),
    { fill: { '005930': { q: 10, a: 70000 }, NVDA: { q: 2.5, a: 120.5 } }, unknown: ['XXXX'], bad: ['000660 3', '035420 1 2 3', '373220 0 5'] }, '대소문자 상관없이 · 칸이 셋이 아니거나 0이면 못 읽음');
  // 지난번 본 뒤 새 기사·공시
  assert.equal(F.seenHash('a'), (0xe40c292c).toString(36), 'FNV-1a 32비트');
  assert.ok(/^[0-9a-z]{1,7}$/.test(F.seenHash('https://news.example.com/1')) && F.seenHash('https://n/1') !== F.seenHash('https://n/2'));
  assert.deepEqual([F.seenParse(JSON.stringify({ at: 5, ids: { a: 1 } })), F.seenParse(JSON.stringify({ ids: {} })), F.seenParse(JSON.stringify({ at: 5, ids: [] })), F.seenParse('{'), F.seenParse(null)].map(J), [{ at: 5, ids: { a: 1 } }, null, null, null, null]);
  const base = { at: T0, ids: { [F.seenHash('https://n/1')]: T0 - 1000 } }, HR = 3600e3;
  assert.deepEqual([{ link: 'https://n/1', pubMs: T0 + 6e4 }, { link: 'https://n/2', pubMs: T0 - 2 * HR }, { link: 'https://n/3', pubMs: T0 - 3 * HR }, { link: 'https://n/4', pubMs: T0 - 3 * HR - 1 }, { link: 'https://n/5' }, { pubMs: T0 }].map((it) => F.newsNew(it, base)),
    [false, true, true, false, false, false], '본 주소는 아님 · 늦게 잡힌 기사는 3시간 전 게시까지 · 게시 시각 없으면 아님');
  assert.equal(F.newsNew({ link: 'https://n/2', pubMs: T0 }, null), false, '처음 보는 브라우저는 표시 없음');
  assert.deepEqual([{ seen: T0 + 1 }, { seen: T0 }, {}].map((x) => F.discNew(x, base)).concat(F.discNew({ seen: T0 + 1 }, null)), [true, false, false, false], '공시는 봇이 처음 본 시각이 지난번 나간 뒤');
  // 같은 기사가 다른 주소로(구글·네이버 중 남는 쪽이 바뀜) — 제목(띄어쓰기·문장부호 빼고)+게시 날짜(한국)가 같으면 본 것 · 날이 다른 같은 제목은 다른 기사
  const tb = F.seenNext(null, { '005930': { items: [{ title: '삼성전자, 19兆 빅딜… 美 모덱서스 품는다', link: 'https://g/1', pubMs: T0 - 8 * HR }] } }, T0);
  assert.equal(Object.keys(tb.ids).length, 2, '주소·제목 지문 둘');
  assert.deepEqual([
    { title: '삼성전자 19兆 빅딜... 美 모덱서스 품는다', link: 'https://nv/1', pubMs: T0 - 2 * HR },
    { title: '삼성전자, 19兆 빅딜… 美 모덱서스 품는다', link: 'https://nv/2', pubMs: Date.parse('2026-12-10T00:30:00+09:00') },
    { title: '삼성전자 19조 빅딜 美 모덱서스 품는다', link: 'https://nv/3', pubMs: T0 - 2 * HR },
    { title: '삼성전자, 19兆 빅딜… 美 모덱서스 품는다', link: 'https://g/1', pubMs: T0 + 6e4 },
  ].map((it) => F.newsNew(it, tb)), [false, true, true, false], '다른 주소라도 같은 날 같은 제목은 본 것 · 다음 날 같은 제목·다른 제목은 새 · 본 주소는 아님');
  const old = { at: T0, ids: { a: T0 - 864e5, b: T0 - 3 * 864e5, c: T0 + 5, d: 'x', [F.seenHash('https://n/9')]: T0 - 1000 } };
  assert.deepEqual(J(F.seenNext(old, { '005930': { items: [{ link: 'https://n/1' }, { link: 'https://n/9' }, { title: '주소 없음' }] }, NVDA: { items: '깨짐' }, X: null }, T0)),
    { at: T0, ids: { a: T0 - 864e5, [F.seenHash('https://n/9')]: T0 - 1000, [F.seenHash('https://n/1')]: T0 } }, '3일 지난 것·앞날·숫자 아닌 것은 지우고 · 받아 둔 기사는 지금 시각(전에 본 건 그 시각 그대로)');
  store.delete('stockdash.seen');
  st.news = {};
  F.seenCommit(T0);
  assert.equal(store.has('stockdash.seen'), false, '뉴스를 못 받았으면 기록을 안 바꿈');
  st.news = { '005930': { items: [{ link: 'https://n/7' }] } };
  F.seenCommit(T0 + 5);
  assert.deepEqual(JSON.parse(store.get('stockdash.seen')), { at: T0 + 5, ids: { [F.seenHash('https://n/7')]: T0 + 5 } });
  ls.fail = true; F.seenCommit(T0 + 9); ls.fail = false; // 저장이 막혀도 멈추지 않음
  const nw = (i, ms = T0 + 6e4) => ({ title: '기사' + i, link: 'https://n/new' + i, pubMs: ms });
  st.news = { '005930': { items: [nw(1), { link: 'https://n/1', pubMs: T0 + 1 }, nw(2), nw(3)] }, NVDA: { items: [nw(4)] }, '000660': { items: [{ link: 'https://n/old', pubMs: T0 - 5 * HR }] } };
  st.disc = { '005930': { items: [{ no: '20261209000111', title: '공시A', seen: T0 + 1 }, { no: 'bad', title: 'B', seen: T0 + 1 }, { no: '20261209000222', title: '', seen: T0 + 1 }, { no: '20261209000333', title: '공시C', seen: T0 - 1 }] }, NVDA: { items: [{ no: '20261209000444', title: 'x', seen: T0 + 1 }] } };
  const q1 = { ok: true, code: '005930', name: '삼성전자', market: 'KR', currency: 'KRW', changePct: 1 }, q2 = { ok: true, code: 'NVDA', name: '엔비디아', market: 'US', currency: 'USD', changePct: 0.5 }, q3 = { ok: true, code: '000660', name: 'SK하이닉스', market: 'KR', currency: 'KRW', changePct: -1 };
  assert.deepEqual([q1, { ...q1, changePct: -4 }, q2, q3, { ...q1, ok: false }].map((q) => J(F.seenCount(q, base))),
    [{ news: 2, disc: 1 }, { news: 3, disc: 1 }, { news: 1, disc: 0 }, { news: 0, disc: 0 }, { news: 0, disc: 0 }], '카드에 보이는 것만(급등락 5·그 밖 3) · 공시는 국내만 · 깨진 공시는 셈 안 함');
  assert.deepEqual([F.seenWhen(T0, T0 + 3 * HR), F.seenWhen(Date.parse('2026-12-08T18:20:00+09:00'), T0)], ['09:10', '12/8 18:20'], '오늘이면 시각만');
  assert.equal(F.seenLineHtml([q1, q2, q3], base, T0 + 3 * HR), '<span class="seen-lab">지난번(09:10) 본 뒤 새 기사 3건·공시 1건</span><button type="button" data-code="005930">삼성전자 3</button><button type="button" data-code="NVDA">엔비디아 1</button>');
  assert.equal(F.seenLineHtml([q3], base, T0), '', '새 것이 없으면 줄 없음');
  assert.equal(F.seenLineHtml([q1, q2], null, T0), '', '처음 보는 브라우저');
  st.news = {};
  assert.equal(F.seenLineHtml([q1], base, T0), '<span class="seen-lab">지난번(09:10) 본 뒤 새 공시 1건</span><button type="button" data-code="005930">삼성전자 1</button>', '공시만');
  const many = Array.from({ length: 10 }, (_, i) => ({ ok: true, code: 'C' + i, name: '종목' + i, market: 'US', currency: 'USD', changePct: 0 }));
  st.news = Object.fromEntries(many.map((q, i) => [q.code, { items: [nw(10 + i)] }]));
  const ml = F.seenLineHtml(many, base, T0);
  assert.ok(ml.startsWith('<span class="seen-lab">지난번(09:10) 본 뒤 새 기사 10건</span>') && (ml.match(/<button /g) || []).length === 8 && ml.endsWith('<button type="button" data-code="C7">종목7 1</button><span class="muted">외 2종목</span>'), '이름은 8개까지');
  st.seenBase = base;
  F.renderSeenLine([q2]);
  assert.deepEqual([els['#seenLine'].innerHTML, els['#seenLine'].hidden], ['', true], '없으면 숨김');
  F.renderSeenLine(many.slice(0, 1));
  assert.ok(els['#seenLine'].innerHTML.includes('data-code="C0"') && els['#seenLine'].hidden === false);
  // 보유 입력 창
  st.data = { quotes: [{ ok: true, code: '005930', name: '삼성전자', market: 'KR', currency: 'KRW' }, { ok: true, code: 'NVDA', name: '엔비디아<b>', market: 'US', currency: 'USD' }, { ok: false, code: '0126Z0', name: '새종목', market: 'KR' }] };
  els['#holdBtn'].on.click();
  const lh = els['#hdList'].innerHTML;
  assert.ok(lh.startsWith('<div class="hd-group"><div class="ed-gl">국내 증시</div><div class="hd-row" data-code="005930" data-name="삼성전자"><span class="hd-nm">삼성전자<span class="code">005930</span></span><label>수량<input type="text" inputmode="decimal" autocomplete="off" data-k="q" value="10" placeholder="주" aria-label="삼성전자 수량"></label><label>평단<input type="text" inputmode="decimal" autocomplete="off" data-k="a" value="70000" placeholder="원" aria-label="삼성전자 평단"></label></div>'), '저장된 값으로 채움 · 원');
  assert.ok(lh.includes('data-code="0126Z0"') && lh.includes('<div class="ed-gl">해외 증시</div><div class="hd-row" data-code="NVDA" data-name="엔비디아&lt;b&gt;">') && lh.includes('data-k="a" value="" placeholder="$"'), '시세 없는 종목도 · 이름은 이스케이프 · 달러');
  assert.deepEqual([els['#hdText'].value, els['#holder'].open, els['#hdMsg'].textContent, els['#hdMsg'].className], ['005930 10 70000', true, '', 'ed-msg'], '옮기기 글 · 창 열림');
  const sd = st.data; st.data = null;
  els['#holdBtn'].on.click();
  assert.equal(els['#hdList'].innerHTML, '<div class="ed-hint">종목 시세를 받은 뒤에 넣을 수 있어요.</div>');
  st.data = sd;
  els['#hdClose'].on.click();
  assert.equal(els['#holder'].open, false, '닫기');
  st.hold = { '005930': { q: 10, a: 70000 }, OLD: { q: 1, a: 1 } };
  rows = [row('005930', '삼성전자', '12', '71,000원'), row('NVDA', '엔비디아', '2.5', '$120.5'), row('0126Z0', '새종목', '', '')];
  els['#holder'].open = true;
  els['#hdSave'].on.click();
  assert.deepEqual(JSON.parse(store.get('stockdash.holdings')), { v: 1, items: { '005930': { q: 12, a: 71000 }, NVDA: { q: 2.5, a: 120.5 } } }, '저장 — 목록에서 뺀 종목(OLD)은 지움');
  assert.deepEqual([J(st.hold), els['#holder'].open, calls.render], [{ '005930': { q: 12, a: 71000 }, NVDA: { q: 2.5, a: 120.5 } }, false, 1], '바로 다시 그림 · 창 닫힘');
  const kept = store.get('stockdash.holdings');
  rows = [row('005930', '삼성전자', '12', ''), row('NVDA', '엔비디아', '-1', '3')];
  els['#hdSave'].on.click();
  assert.deepEqual([els['#hdMsg'].textContent, els['#hdMsg'].className, store.get('stockdash.holdings'), calls.render], ['수량과 평단을 둘 다 0보다 큰 숫자로 넣어 주세요 — 삼성전자, 엔비디아', 'ed-msg err', kept, 1], '잘못 넣으면 저장 안 함');
  rows = [row('005930', '삼성전자', '1', '1')];
  ls.fail = true;
  els['#hdSave'].on.click();
  ls.fail = false;
  assert.deepEqual([els['#hdMsg'].textContent, J(st.hold).NVDA, calls.render], ['이 브라우저에 저장하지 못했어요(사생활 보호 모드 등).', { q: 2.5, a: 120.5 }, 1], '저장이 막히면 그대로');
  rows = [];
  els['#hdSave'].on.click();
  assert.equal(els['#hdMsg'].textContent, '넣을 종목이 없어요.');
  rows = [row('005930', '삼성전자', '3', '50000'), row('NVDA', '엔비디아', '1', '')];
  els['#hdClear'].on.click();
  assert.deepEqual([rows.flatMap((r) => [r.iq.value, r.ia.value]), els['#hdMsg'].textContent], [['', '', '', ''], '칸을 모두 비웠어요 — 저장을 눌러야 지워져요.'], '모두 비우기는 칸만');
  rows = [row('005930', '삼성전자', '', ''), row('NVDA', '엔비디아', '', ''), row('000660', 'SK하이닉스', '9', '9')];
  els['#hdText'].value = '005930 5 65000\nnvda 1 100\nZZZ 1 1\n000660 x 1';
  els['#hdFill'].on.click();
  assert.deepEqual(rows.flatMap((r) => [r.iq.value, r.ia.value]), ['5', '65000', '1', '100', '9', '9'], '글로 칸 채우기(못 읽은 줄의 칸은 그대로)');
  assert.deepEqual([els['#hdMsg'].textContent, els['#hdMsg'].className], ['2종목을 칸에 채웠어요 — 저장을 눌러야 반영돼요. 목록에 없는 종목: ZZZ 못 읽은 줄 1개', 'ed-msg err']);
  els['#hdText'].value = '005930 7 7';
  els['#hdFill'].on.click();
  assert.deepEqual([rows[0].iq.value, els['#hdMsg'].textContent, els['#hdMsg'].className], ['7', '1종목을 칸에 채웠어요 — 저장을 눌러야 반영돼요.', 'ed-msg ok']);
  rows = [row('005930', '삼성전자', '3', '50000'), row('NVDA', '엔비디아', '', '')];
  await els['#hdCopy'].on.click();
  assert.deepEqual([els['#hdText'].value, calls.copy, els['#hdMsg'].className], ['005930 3 50000', ['005930 3 50000'], 'ed-msg ok'], '복사는 지금 칸 값으로');
  sb.copyFail = true;
  await els['#hdCopy'].on.click();
  assert.deepEqual([els['#hdText'].selected, els['#hdMsg'].textContent, els['#hdMsg'].className], [true, '자동 복사가 안 돼요 — 글이 선택돼 있으니 직접 복사하세요.', 'ed-msg err']);
  // 새 기사 줄 누르기 · 나갈 때 기록 · 돌아올 때 기준
  els['#seenLine'].on.click({ target: { closest: (s) => (s === '[data-code]' ? { dataset: { code: 'NVDA' } } : null) } });
  els['#seenLine'].on.click({ target: { closest: () => null } });
  assert.deepEqual(calls.go, ['NVDA'], '이름을 누르면 그 카드로');
  st.news = { '005930': { items: [{ link: 'https://n/a1', pubMs: T0 }] } };
  st.seenBase = base;
  const T1 = T0 + 2 * HR;
  sb.NOW = T1; sb.document.hidden = true; docOn.visibilitychange();
  assert.equal(JSON.parse(store.get('stockdash.seen')).at, T1, '숨을 때 기록');
  sb.NOW = T1 + 5 * 6e4; sb.document.hidden = false; docOn.visibilitychange();
  assert.equal(st.seenBase, base, '10분 안에 돌아오면 표시 그대로');
  const T2 = T1 + HR;
  sb.NOW = T2; sb.document.hidden = true; docOn.visibilitychange();
  sb.NOW = T2 + 10 * 6e4; sb.document.hidden = false; docOn.visibilitychange();
  assert.equal(st.seenBase.at, T2, '오래 나가 있었으면 나간 때가 새 기준');
  assert.ok(Number.isFinite(st.seenBase.ids[F.seenHash('https://n/a1')]), '나갈 때 받아 둔 기사는 본 것');
  sb.NOW = T2 + 11 * 6e4; sb.document.hidden = false; docOn.visibilitychange();
  assert.equal(st.seenBase.at, T2, '숨지 않았으면 그대로');
  sb.NOW = T2 + 2 * HR; winOn.pagehide();
  assert.equal(JSON.parse(store.get('stockdash.seen')).at, T2 + 2 * HR, '닫을 때도 기록');
  sb.NOW = T2 + 3 * HR; sb.document.hidden = false; docOn.visibilitychange();
  assert.equal(st.seenBase.at, T2, '숨은 적 없이 보이면 기준 그대로(지난 숨김 시각은 지움)');
  // 화면 연결 — 카드·한눈에·뉴스·공시·새 기사 줄
  const rc = cut('function renderCard(', 'function renderNews(');
  assert.ok(rc.indexOf('${vsRow(q)}') < rc.indexOf('${holdRow(q, (state.hold || {})[q.code])}') && rc.indexOf('${holdRow(q, (state.hold || {})[q.code])}') < rc.indexOf('<div class="analysis"'), '카드 보유 줄은 시장 대비 아래');
  assert.ok(appJs.includes(".join('')}</p>` : ''}${holdSumHtml(list)}<div class=\"tiles\">"), '한눈에 시장 묶음 타일 위');
  assert.ok(appJs.includes("  try { renderSeenLine(ordered.flatMap((x) => x.list)); } catch (e) { console.warn('새 기사 줄 렌더 실패:', e); }"), '카드를 그린 뒤 새 기사 줄');
  const lk = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const el = { innerHTML: '', hidden: true };
  const rn = vm.runInNewContext(`${top}${lk}${cut('function renderNews(', '// ---------- 루프')}; renderNews`,
    { document: { getElementById: () => el }, location: { href: 'https://rok-ljm.github.io/' }, MOVER_THRESHOLD: 3, URL, newsNew: (it) => it.link.endsWith('/2') });
  rn({ code: '005930', changePct: 1 }, { items: [{ title: '기사1', link: 'https://n/1', pubMs: T0 }, { title: '기사2', link: 'https://n/2', pubMs: T0 }] });
  assert.equal((el.innerHTML.match(/class="new-mark"/g) || []).length, 1, '새 기사에만 — ' + el.innerHTML);
  assert.ok(el.innerHTML.includes('<span><b class="new-mark" title="지난번 본 뒤 새로 들어온 기사">새</b><a href="https://n/2"'), '제목 앞');
  const rd = vm.runInNewContext(`${top}${lk}const DART_VIEW = 'https://dart.fss.or.kr/dsaf001/main.do?rcpNo=';\nconst kstYmd = () => '20261209';\n${cut('function renderDisc(', '// 급등락 종목 AI 종합분석')}; renderDisc`,
    { document: { getElementById: () => el }, location: { href: 'https://rok-ljm.github.io/' }, MOVER_THRESHOLD: 3, URL, discNew: (x) => x.seen > T0 });
  rd({ code: '005930', changePct: 1 }, { items: [{ no: '20261209000111', title: '공시A', date: '20261209', tag: '지분', seen: T0 + 1 }, { no: '20261208000222', title: '공시B', date: '20261208', tag: '기타', seen: T0 - 1 }] });
  assert.equal((el.innerHTML.match(/class="new-mark"/g) || []).length, 1, '새 공시에만');
  assert.ok(el.innerHTML.includes('<span><b class="new-mark" title="지난번 본 뒤 새로 나온 공시">새</b><a href="https://dart.fss.or.kr/dsaf001/main.do?rcpNo=20261209000111"'));
  // 밖으로 안 나감 · 화면 틀 · 모양 · 도움말
  assert.ok(!/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|api\.github|navigator\.share|\.open\(/.test(hold + seen + wire), '보유·본 기록 코드엔 네트워크 호출이 없음');
  const ed = fs.readFileSync(new URL('../docs/editor.js', import.meta.url), 'utf8');
  assert.ok(!/stockdash\.holdings|HOLD_KEY|state\.hold|stockdash\.seen/.test(ed), '종목 편집(깃허브 이슈)은 보유 값을 안 읽음');
  const ix = fs.readFileSync(new URL('../docs/index.html', import.meta.url), 'utf8');
  assert.ok(ix.includes("connect-src 'self' https://api.github.com;"), '보안 정책 그대로');
  assert.ok(ix.includes('<button id="holdBtn" class="btn edit-btn" type="button" aria-haspopup="dialog"><svg class="ic" aria-hidden="true"><use href="#i-hold"/></svg>보유 입력</button>') && ix.includes('<symbol id="i-hold" viewBox="0 0 24 24">'), '보유 입력 버튼');
  assert.ok(ix.includes('<p id="seenLine" class="seen-line" hidden></p>') && ix.indexOf('id="seenLine"') < ix.indexOf('<section id="grid">'), '새 기사 줄은 카드 위');
  assert.ok(['<dialog id="holder" class="editor holder" aria-labelledby="hdTitle">', 'id="hdList"', 'id="hdMsg"', 'id="hdClear"', 'id="hdSave"', 'id="hdClose"', 'id="hdText"', 'id="hdCopy"', 'id="hdFill"', '<b>이 브라우저에만 저장</b>되고 어디로도 보내지 않아요'].every((s) => ix.includes(s)), '보유 입력 창');
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8');
  assert.ok(['.hold-row { margin-top: 4px;', '.bm-hold { margin: -2px 0 6px;', '.seen-line { margin: 8px 0 0;', '.new-mark { margin-right: 5px; font-size: 11.5px; font-weight: 700; color: var(--ok); }', '.hd-row { display: grid;', '.hd-move textarea {', '@media (max-width: 480px) { .hh-left .edit-btn .ic { display: none; } }'].every((s) => css.includes(s)), '모양');
  const help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(help.includes('{lab:"보유 줄 (보유 입력)"') && help.includes('<b>이 브라우저에만 저장</b>되고 어디로도 보내지 않아요') && help.includes('{lab:"새 (지난번 본 뒤)"') && help.includes('10분 안에 돌아오면 표시는 그대로')
    && help.includes('{lab:"내 보유 합계"') && help.includes('{q:"보유 수량·평단은 어디에 저장되나요?"'), '도움말');
});

await test('변이 도구(191차): --list는 고른 목록만 · ONLY_FILE은 이름이 똑같은 것만(목록 순서) · SHARD=k/n은 겹치거나 빠지지 않게 나눔 · 잘못된 SHARD는 멈춤', async () => {
  // mutate-par.mjs가 이 길로 변이를 나눠 갈래마다 돌린다 — --list는 대상 파일을 읽지 않아, 변이 검사 중(다른 파일이 망가진 때)에도 결과가 같다
  const root = workspace(), cwd = fileURLToPath(new URL('..', import.meta.url));
  const run = (args, env = {}) => execFileSync(process.execPath, ['scripts/mutate.mjs', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, SHARD: '', ONLY_FILE: '', ...env } });
  let n = 0;
  const listOf = (env = {}, pre = []) => { const f = path.join(root, `list${n++}.json`); run([...pre, '--list', f], env); return JSON.parse(fs.readFileSync(f, 'utf8')); };
  const names = (l) => l.map(([nm]) => nm);
  const all = listOf();
  assert.ok(all.length > 2000 && all.every((m) => Array.isArray(m) && m.length === 4 && m.every((x) => typeof x === 'string')), '전체 목록 꼴 [이름, 파일, 찾을 글, 바꿀 글]');
  assert.equal(new Set(names(all)).size, all.length, '이름이 겹치지 않음(이름으로 고름)');
  const pickN = [all[all.length - 2][0], all[3][0], all[200][0], all[10][0], all[all.length - 1][0]];
  const nf = path.join(root, 'names.txt');
  fs.writeFileSync(nf, pickN.join('\r\n') + '\r\n');
  const only = listOf({ ONLY_FILE: nf });
  assert.deepEqual(names(only), names(all).filter((nm) => pickN.includes(nm)), 'ONLY_FILE — 그 이름만, 목록 순서대로(CRLF 줄도)');
  const s0 = listOf({ ONLY_FILE: nf, SHARD: '0/2' }), s1 = listOf({ ONLY_FILE: nf, SHARD: '1/2' });
  assert.deepEqual([s0.length, s1.length], [3, 2], '두 갈래로');
  assert.deepEqual([...names(s0), ...names(s1)].sort(), names(only).sort(), '겹치지도 빠지지도 않음');
  const re = listOf({}, ['^\\[190 ']);
  assert.ok(re.length >= 100 && re.every(([nm]) => nm.startsWith('[190 ')), '이름 정규식');
  const bad = path.join(root, 'bad.json');
  assert.throws(() => run(['--list', bad], { SHARD: '2/2' }), '잘못된 SHARD는 멈춤');
  assert.ok(!fs.existsSync(bad), '목록도 안 씀');
});

await test('시안 GIF 도구(191차): PNG 해독(필터 Sub·Up·Paeth, RGB·RGBA) · 그림 붙이기 자리 · GIF 꼴(머리·크기·프레임 수·끝) · 크기 다른 프레임은 멈춤', async () => {
  const g = await import(new URL('./giftools.mjs', import.meta.url));
  // 작은 PNG를 직접 만듦 — 줄마다 다른 필터(브라우저 스크린샷은 줄마다 필터가 바뀜) · CRC는 해독에서 안 봄
  const png = (w, h, bpp, px, filters) => {
    const paeth = (a, b, c) => { const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); return pa <= pb && pa <= pc ? a : pb <= pc ? b : c; };
    const raw = Buffer.alloc(h * (w * bpp + 1)), stride = w * bpp;
    for (let y = 0; y < h; y++) {
      const f = filters[y]; raw[y * (stride + 1)] = f;
      for (let x = 0; x < stride; x++) {
        const v = px[y * stride + x], a = x >= bpp ? px[y * stride + x - bpp] : 0, b = y ? px[(y - 1) * stride + x] : 0, c = y && x >= bpp ? px[(y - 1) * stride + x - bpp] : 0;
        raw[y * (stride + 1) + 1 + x] = (v - (f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : f === 4 ? paeth(a, b, c) : 0)) & 255;
      }
    }
    const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); return Buffer.concat([len, Buffer.from(type, 'ascii'), data, Buffer.alloc(4)]); };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = bpp === 4 ? 6 : 2;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  };
  const px = [200, 10, 30, 255, 15, 250, 40, 255, 90, 90, 240, 255, 30, 60, 90, 255, 120, 33, 7, 200, 250, 251, 252, 128, 5, 6, 7, 255, 99, 140, 180, 255, 77, 66, 55, 0];
  const img = g.decodePng(png(3, 3, 4, px, [1, 4, 2]));
  assert.deepEqual([img.width, img.height, [...img.rgba]], [3, 3, px], 'RGBA — Sub·Paeth·Up 줄');
  const rgb = [10, 200, 30, 40, 50, 60, 255, 0, 128, 1, 2, 3];
  assert.deepEqual([...g.decodePng(png(2, 2, 3, rgb, [3, 4])).rgba], [10, 200, 30, 255, 40, 50, 60, 255, 255, 0, 128, 255, 1, 2, 3, 255], 'RGB — Average·Paeth 줄, 불투명');
  const c = g.canvas(6, 5, [1, 2, 3]);
  g.blit(c, img, 2, 1);
  const at = (x, y) => [...c.rgba.subarray((y * 6 + x) * 4, (y * 6 + x) * 4 + 4)];
  assert.deepEqual([at(0, 0), at(2, 1), at(4, 3), at(5, 4)], [[1, 2, 3, 255], [200, 10, 30, 255], [77, 66, 55, 0], [1, 2, 3, 255]], '붙인 자리');
  const gif = g.encodeGif([c, c, c], { delayCs: 120 });
  assert.deepEqual([gif.toString('ascii', 0, 6), gif.readUInt16LE(6), gif.readUInt16LE(8), gif[gif.length - 1]], ['GIF89a', 6, 5, 0x3b], '머리·크기·끝');
  let p = 13 + 256 * 3, frames = 0, delays = [];
  while (p < gif.length && gif[p] !== 0x3b) {
    if (gif[p] === 0x21) { if (gif[p + 1] === 0xf9) delays.push(gif.readUInt16LE(p + 4)); p += 2; while (gif[p]) p += gif[p] + 1; p++; }
    else if (gif[p] === 0x2c) { frames++; p += 11; while (gif[p]) p += gif[p] + 1; p++; }
    else throw new Error(`알 수 없는 블록 ${gif[p]} @${p}`);
  }
  assert.deepEqual([frames, delays], [3, [120, 120, 120]], '프레임 수·간격');
  assert.throws(() => g.encodeGif([c, g.canvas(5, 5)]), /프레임 크기가 다름/, '크기 다른 프레임');
});

await test('갱신 워크플로 푸시 조건(191차): 문서·개발 도구만 바뀐 푸시는 봇을 안 돌림 · 봇이 쓰는 파일(워크플로가 부르는 스크립트와 그 import)·설정·워크플로·사이트는 무시 목록에 없음', async () => {
  const yml = fs.readFileSync(new URL('../.github/workflows/update.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const m = yml.match(/\n {2}push:\n {4}branches: \[ main \]\n(?: {4}#[^\n]*\n)* {4}paths-ignore:\n((?: {6}- "[^"]+"\n)+)/);
  assert.ok(m, 'push에 paths-ignore');
  const ign = [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
  for (const p of ['devdocs/**', 'CLAUDE.md', 'README.md', '.claude/**', 'scripts/selftest.mjs', 'scripts/mutate.mjs']) assert.ok(ign.includes(p), `무시: ${p}`);
  const used = new Set(), q = [...new Set([...yml.matchAll(/node (scripts\/[\w.-]+\.mjs)/g)].map((x) => x[1]))];
  while (q.length) {
    const f = q.shift();
    if (used.has(f)) continue;
    used.add(f);
    const src = fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8');
    for (const im of src.matchAll(/from '\.\/([\w.-]+\.mjs)'|import\(['"`]\.\/([\w.-]+\.mjs)/g)) q.push('scripts/' + (im[1] || im[2]));
  }
  assert.ok(['scripts/fetch.mjs', 'scripts/sources.mjs', 'scripts/alerts.mjs', 'scripts/burst.mjs', 'scripts/dart.mjs', 'scripts/util.mjs'].every((f) => used.has(f)), '봇 파일을 따라 찾음');
  const hit = (p, f) => (p.endsWith('/**') ? f.startsWith(p.slice(0, -2)) : p === f);
  for (const f of used) assert.ok(!ign.some((p) => hit(p, f)), `봇이 쓰는 ${f}는 무시하면 안 됨`);
  assert.ok(!ign.some((p) => /^(config|\.github|docs|state)\b/.test(p)), '설정·워크플로·사이트·봇 기록은 무시 안 함');
});

// ===== 194차 — 미국 종목 AI는 장 마감 때 한 번만 정리 · 그 몫을 국내 개장 때(12/10 사용자 '미장은 안 하니까 AI는 국내 개장 쪽으로 돌려줘. 대신 미장은 장 마감시 …
// 딱 한번 ai로 전체 내용 돌리면 될 것 같네') =====
await test('AI 시간 배분(194차): 밤·아침엔 풀리는 몫이 없고(앞당긴 몫만) · 09:00 개장 때 하루 몫의 393/1650을 한꺼번에 · 그 뒤 분마다 3 · 주말 0 · 수능일은 10시', () => {
  const models = ['a', 'b', 'c']; // 하루 60회
  const mk = (ms, used = {}) => ({ ...bud.startBudget(null, ms), used });
  const al = (iso, used = {}, ahead = 0) => bud.allowance(mk(T(iso), used), models, ahead);
  assert.equal(al('2026-10-14T15:00:00Z'), 0, '00:00 KST — 몫 없음(예전엔 미국 장 몫)');
  assert.equal(al('2026-10-14T21:20:00Z', {}, 2), 2, '06:20 미국 장 마감 정리 — 앞당긴 2번만');
  assert.equal(al('2026-10-14T23:30:00Z', { a: 1 }, 4), 3, '08:30 개장 전 큰 소식 — 앞당긴 4번에서 쓴 1번을 빼고');
  assert.equal(al('2026-10-14T23:59:59Z'), 0, '08:59:59 — 아직');
  assert.equal(al('2026-10-15T00:00:10Z'), 14, '09:00:10 — 개장 몫 floor(60 × 393/1650) = 14');
  assert.equal(al('2026-10-15T00:00:10Z', { a: 2, b: 1, c: 1 }), 10, '아침에 앞당겨 쓴 4번은 개장 몫에서 갚음');
  assert.equal(al('2026-10-15T00:10:00Z'), 15, '09:10 — (393 + 9 × 3)/1650');
  assert.equal(mk(NOW_KR).dw.total, 1650, '국내 장이 있는 날의 가중치 합(420분 × 3 + 390)');
  assert.equal(mk(T('2026-10-16T21:00:00Z')).dw.total, 0, '토요일 아침이 든 한도일 — 국내 장 없음');
  assert.equal(al('2026-10-16T21:20:00Z', {}, 2), 2, '토 06:20 금요일 장 마감 정리 — 앞당긴 몫으로');
  assert.equal(al('2026-11-19T00:30:00Z'), 0, '수능일 09:30 — 10시 개장 전');
  assert.equal(al('2026-11-19T01:00:10Z'), 14, '수능일 10:00:10 — 개장 몫');
  assert.equal(bud.nextAllowanceAt(mk(T('2026-10-14T21:20:00Z')), models, T('2026-10-14T21:20:00Z')), T('2026-10-15T00:01:00Z'), '06:20의 다음 몫 — 09:01');
});
await test('미국 장 마감 정리 시점(194차): S&P 500이 장중이 아니면 마지막 체결 시각이 그 장(뉴욕 날짜) · 마감 20분 뒤~4시간 안 · 요약이 있거나 2번 버리면 끝 · 기사 2건(마감 1시간 뒤엔 1건)', () => {
  const CL = T('2026-12-09T21:00:00Z'); // 12/9(수) 16:00 EST
  const sp = (x) => [{ symbol: '^KS11', marketStatus: 'CLOSE', asOf: '2026-12-10T06:30:00Z' }, { symbol: '^GSPC', marketStatus: 'CLOSE', asOf: new Date(CL).toISOString(), ...x }];
  assert.deepEqual(src.usCloseOf(sp()), { day: '20261209', close: CL });
  assert.equal(src.usCloseOf(sp({ marketStatus: 'OPEN' })), null, '장중');
  assert.equal(src.usCloseOf(sp({ asOf: undefined })), null, '체결 시각 모름');
  assert.equal(src.usCloseOf([{ symbol: '^IXIC', marketStatus: 'CLOSE', asOf: new Date(CL).toISOString() }]), null, 'S&P 500 없음');
  assert.equal(src.usCloseOf(null), null);
  assert.equal(src.usCloseOf(sp({ asOf: '2026-12-10T01:00:00Z' })).day, '20261209', '뉴욕 날짜(한국은 12/10)');
  const S = { day: '20261209', close: CL };
  const win = (prev, m) => src.usCloseWindow(prev, S, CL + m * MIN);
  assert.deepEqual([win(null, 19), win(null, 20), win(null, 239), win(null, 240)], [false, true, true, false], '20분 뒤 ~ 4시간 안');
  assert.equal(src.usCloseWindow(null, null, CL + 30 * MIN), false, '장 모름');
  assert.equal(win({ day: '20261209', summary: '요약' }, 30), false, '요약이 있으면 끝');
  assert.equal(win({ day: '20261209', summary: '', tries: 1 }, 30), true, '1번 버림 — 한 번 더');
  assert.equal(win({ day: '20261209', summary: '', tries: 2 }, 30), false, '2번 버리면 끝');
  assert.equal(win({ day: '20261208', summary: '지난 장 요약' }, 30), true, '지난 장 것은 상관없음');
  assert.equal(src.usCloseDone({ day: '20261209', summary: '', tries: 2 }, S), true);
  const due = (n, m, prev = null) => src.usCloseDue(prev, S, Array.from({ length: n }, (_, i) => ({ title: `기사${i}` })), CL + m * MIN);
  assert.deepEqual([due(2, 20), due(1, 59), due(1, 60), due(0, 100), due(2, 240), due(3, 30, { day: '20261209', summary: '요약' })], [true, false, true, false, false, false]);
  assert.equal(src.usCloseDue(null, S, null, CL + 90 * MIN), false, '기사 목록 없음');
});
await test('미국 장 마감 정리 입력(194차): 결과 속 숫자(%)는 입력 자료에 있는 것만(반올림·N%대 허용 · 지시문 숫자는 안 봄) · 종목 기사는 마감 하루 전 뒤·시세 안내·사회공헌 빼고 최신 3건(뉴욕 날짜)', () => {
  const F = 'S&P 500 +0.62% · 나스닥 +1.05%\n1. [12/10] 뉴욕증시, 엔비디아 실적 기대에 상승\n[1] 애플(AAPL) +3.10%';
  assert.equal(src.strangePct('S&P 500 0.62%·나스닥 1.05% 상승', F), null);
  assert.equal(src.strangePct('나스닥 0.6% 상승', 'S&P 500 +0.62%'), null, '반올림(소수 첫째 자리)');
  assert.equal(src.strangePct('나스닥 1% 상승', F), null, '반올림(정수)');
  assert.equal(src.strangePct('애플 3%대 상승', F), null, 'N%대 — 정수 자리');
  assert.equal(src.strangePct('애플 4%대 상승', F), '4%대');
  assert.equal(src.strangePct('애플 3%대 상승', '[1] 애플(AAPL) +3.60%'), null, 'N%대는 버림(3.60% → 3%대 — 반올림하면 4)');
  assert.equal(src.strangePct('다우 0.4% 상승에', F), '0.4%', '기사·지수에 없는 숫자');
  assert.equal(src.strangePct('기술주가 5% 넘게 올라', F), '5%', "지시문 속 '±5%'는 입력 자료가 아님");
  assert.equal(src.strangePct('숫자 없는 글', F), null);
  assert.equal(src.strangePct(null, F), null);
  const S = { day: '20261209', close: T('2026-12-09T21:00:00Z') };
  const PO = 'LG전자 주가, 11월 5일 142,800원 2.39% 하락 마감';
  assert.equal(src.priceOnly(PO), true, '전제: 시세 안내 기사');
  const nw = { ok: true, items: [
    { title: '애플 중국 판매 호조', pubMs: T('2026-12-09T18:00:00Z') },
    { title: PO, pubMs: T('2026-12-09T23:00:00Z') },
    { title: '애플 임직원 연말 봉사활동', pubMs: T('2026-12-09T23:30:00Z') },
    { title: '애플 지난주 소식', pubMs: T('2026-12-08T20:00:00Z') },
    { title: '애플 신제품 공개', pubMs: T('2026-12-10T02:00:00Z') },
    { title: '시각 모르는 기사' },
  ] };
  assert.deepEqual(src.usCloseHeads(nw, S), ['[12/9] 애플 신제품 공개', '[12/9] 애플 중국 판매 호조'], '최신순 · 뉴욕 날짜(한국은 12/10)');
  const many = { items: [1, 2, 3, 4, 5].map((i) => ({ title: `애플 소식 ${i}번`, pubMs: S.close + i * MIN })) };
  assert.deepEqual(src.usCloseHeads(many, S), ['[12/9] 애플 소식 5번', '[12/9] 애플 소식 4번', '[12/9] 애플 소식 3번']);
  assert.deepEqual(src.usCloseHeads(null, S), []);
});
await test('미국 장 마감 정리 AI(194차): 지시문(뉴욕 날짜·두 지수·기사 번호·내 종목) · 고른 기사(번호 틀림·겹침 뺌) · 요약·소식에 입력에 없는 숫자·큰 사건이 있거나 두 지수와 반대로 끝맺으면 요약·소식 비움(종목 진단은 따로) · 응답 없으면 null', async () => {
  const gem = (rep) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(rep) }] } }] });
  const promptOf = (b) => JSON.parse(b).contents[0].parts[0].text;
  const HEADS = [
    { title: '뉴욕증시, 엔비디아 실적 기대에 상승', link: 'https://news.example.com/u1', source: '연합뉴스', pubMs: T('2026-12-09T21:30:00Z') },
    { title: '미 국채금리 하락에 기술주 강세 이어져', link: 'https://news.example.com/u2', source: '한국경제', pubMs: T('2026-12-09T21:50:00Z') },
    { title: '뉴욕증시 마감 시황 — 애플 신제품', link: 'https://news.example.com/u3', source: '머니투데이', pubMs: T('2026-12-09T22:10:00Z') },
  ];
  const IDX = [{ name: 'S&P 500', pct: 0.62 }, { name: '나스닥', pct: 1.05 }];
  const ROWS = [{ code: 'AAPL', name: '애플', pct: 3.1, heads: ['[12/9] 애플 신제품 공개'] }, { code: 'NVDA', name: '엔비디아', pct: -2.4, heads: [] }];
  const OK = { summary: '엔비디아 실적 기대와 국채금리 하락에 상승.', items: [{ index: 1, why: '기술주 상승을 이끈 재료' }, { index: 1, why: '겹침' }, { index: 9, why: '없는 번호' }, { index: 2, why: '금리 부담 완화' }],
    stocks: [{ no: 1, headline: '신제품 공개 기대에 상승' }, { no: 2, headline: '뚜렷한 재료 없이 차익 매물에 하락' }, { no: 5, headline: '없는 종목' }, { no: 1, headline: '겹친 진단' }] };
  const call = async (rep, x = {}) => {
    src.resetState(); src.setAiBudget(null);
    NET.routes = routes({ gemini: typeof rep === 'function' ? rep : gem(rep) }); NET.calls = []; NET.bodies = []; NET.blocked = [];
    const { value } = await quiet(() => src.aiUsClose({ day: '20261209', idx: IDX, heads: HEADS, rows: ROWS, now: T('2026-12-09T21:30:00Z'), ...x }));
    return value;
  };
  const r = await call(OK);
  const p = promptOf(NET.bodies[NET.calls.findIndex(isGemini)]);
  assert.ok(p.includes('미국 증시 12/9(뉴욕 날짜) 정규장이 끝났다 — S&P 500 +0.62% · 나스닥 +1.05%.'), p.slice(0, 300));
  assert.ok(p.includes('1. [12/10] 뉴욕증시, 엔비디아 실적 기대에 상승 (연합뉴스)\n2. [12/10] 미 국채금리'), '기사 번호·한국 날짜·매체');
  assert.ok(p.includes('[1] 애플(AAPL) +3.10%\n  뉴스: [12/9] 애플 신제품 공개\n[2] 엔비디아(NVDA) -2.40%\n  뉴스: (수집된 뉴스 없음)'), '내 종목');
  assert.ok(p.includes('"stocks":[{"no":종목번호') && p.includes('재료가 없다고 써라') && p.includes('±5%'), '종목 진단 형식 · 재료 없음 · 등락 폭 말');
  assert.deepEqual(r, { summary: '엔비디아 실적 기대와 국채금리 하락에 상승', items: [
    { t: HEADS[0].title, link: HEADS[0].link, src: '연합뉴스', ms: HEADS[0].pubMs, why: '기술주 상승을 이끈 재료' },
    { t: HEADS[1].title, link: HEADS[1].link, src: '한국경제', ms: HEADS[1].pubMs, why: '금리 부담 완화' }],
    stocks: { AAPL: { h: '신제품 공개 기대에 상승' }, NVDA: { h: '뚜렷한 재료 없이 차익 매물에 하락' } }, model: 'model-primary' });
  // 입력에 없는 숫자·큰 사건 — 요약·소식은 비우고 종목 진단은 그대로
  for (const bad of [{ summary: '다우 0.4% 상승에 동반 상승' }, { items: [{ index: 1, why: '다우 0.8% 상승' }] }, { summary: '기술주가 5% 넘게 올라 상승' }, { summary: '중동 전쟁 우려 완화에 상승' }]) {
    const x = await call({ ...OK, ...bad });
    assert.deepEqual([x.summary, x.items, Object.keys(x.stocks)], ['', [], ['AAPL', 'NVDA']], JSON.stringify(bad));
  }
  assert.equal((await call({ ...OK, summary: 'S&P 500 0.6%·나스닥 1% 상승 — 엔비디아 실적 기대' })).summary, 'S&P 500 0.6%·나스닥 1% 상승 — 엔비디아 실적 기대', '반올림한 지수 숫자는 그대로');
  const s7 = await call({ ...OK, stocks: [{ no: 1, headline: '신제품 기대에 7% 급등' }, { no: 2, headline: '차익 매물에 2.4% 하락' }] });
  assert.deepEqual([s7.summary !== '', s7.stocks], [true, { NVDA: { h: '차익 매물에 2.4% 하락' } }], '종목 진단은 그 종목만 버림');
  // 두 지수가 같은 쪽으로 0.5% 넘게 움직였는데 반대로 끝맺으면 버림 · 엇갈렸거나 작으면 그대로
  const flip = await call({ ...OK, summary: '금리 부담에 하락' }, { idx: [{ name: 'S&P 500', pct: 1.2 }, { name: '나스닥', pct: 1.8 }] });
  assert.deepEqual([flip.summary, flip.items], ['', []], '지수와 반대 방향');
  assert.equal((await call({ ...OK, summary: '금리 부담에 하락' }, { idx: [{ name: 'S&P 500', pct: 1.2 }, { name: '나스닥', pct: -0.3 }] })).summary, '금리 부담에 하락', '지수가 엇갈리면 그대로');
  assert.equal((await call({ ...OK, summary: '금리 부담에 하락' }, { idx: [{ name: 'S&P 500', pct: 0.3 }, { name: '나스닥', pct: 0.8 }] })).summary, '금리 부담에 하락', '0.5% 안쪽 지수가 있으면 그대로');
  assert.deepEqual(Object.values(await call({ ...OK, summary: '' })).slice(0, 2), ['', []], '요약 없음');
  assert.equal((await call({ ...OK, items: [{ index: 7 }] })).summary, '', '고른 기사가 없으면 요약도 버림');
  await call(OK, { rows: [] });
  const p0 = promptOf(NET.bodies[NET.calls.findIndex(isGemini)]);
  assert.ok(!p0.includes('내 종목') && !p0.includes('"stocks"'), '내 종목이 없으면 그 줄·형식 없음');
  assert.equal(await call(() => json({ error: { code: 500 } }, 500)), null, '응답 없음');
  assert.equal(await call(OK, { heads: [] }), null, '기사 없음 → 부르지 않음');
  assert.equal(NET.calls.filter(isGemini).length, 0);
});
await test("미국 장 마감 정리(194차, 봇): 마감 20분 뒤 그 장 기사가 나오면 AI 한 번 — usclose.json · 내 미국 종목(±2%·그 장 시세·AI 켠 것) 진단은 카드 'AI 간단' · 다시 안 부름 · 요약 버리면 그 장에 2번까지 · 기사·몫 없으면 안 부름 · 새 장이 열리면 진단 뺌 · 봇 기본 켜짐", async () => {
  const CLOSE = T('2026-10-14T20:00:00Z'), AT = CLOSE + 25 * MIN; // 10/14(수) 16:00 EDT 마감 → 10/15 05:25 KST
  const PCT = { '^GSPC': 0.62, '^IXIC': 1.05, AAPL: 3.1, MSFT: 0.8, TSLA: 5, NVDA: 4 };
  const nowS = () => Math.floor(Date.now() / 1000);
  const closed = (sym, endMs) => {
    const c = yahooChart(sym, PCT[sym]);
    Object.assign(c.chart.result[0].meta, { regularMarketTime: endMs / 1000, currentTradingPeriod: { regular: { start: nowS() - 20 * 3600, end: nowS() - 10 * 3600 } } });
    return c;
  };
  const yahooUs = (m, u) => {
    const sym = decodeURIComponent(m[1]);
    if (/interval=5m/.test(u)) return json({ chart: { result: [{ meta: {}, timestamp: [], indicators: { quote: [{ close: [] }] } }] } });
    if (['^GSPC', '^IXIC', 'AAPL', 'MSFT', 'NVDA'].includes(sym)) return json(closed(sym, CLOSE));
    if (sym === 'TSLA') return json(closed(sym, CLOSE - 1440 * MIN)); // 지난 장 시세(이번 장 거래 없음)
    return json(yahooChart(sym, PCT[sym]));
  };
  const item = (t, ms, s) => `<item><title>${t} - ${s}</title><link>https://news.example.com/${ms}</link><pubDate>${new Date(ms).toUTCString()}</pubDate><source url="https://news.example.com">${s}</source></item>`;
  const HEADS = [['뉴욕증시, 엔비디아 실적 기대에 상승', CLOSE + 15 * MIN, '연합뉴스'], ['미 국채금리 하락에 기술주 강세 이어져', CLOSE + 5 * MIN, '한국경제'], ['뉴욕증시 장중 혼조세', CLOSE - 30 * MIN, '머니투데이']];
  const newsUs = (heads) => (m, u) => text(queryName(u) === '뉴욕증시 마감' ? `<?xml version="1.0"?><rss><channel>${heads.map((h) => item(...h)).join('')}</channel></rss>` : rss('', queryName(u)));
  const gem = (rep) => () => json({ candidates: [{ content: { parts: [{ text: JSON.stringify(rep) }] } }] });
  const REP = { summary: '엔비디아 실적 기대와 국채금리 하락에 상승', items: [{ index: 1, why: '기술주 상승을 이끈 재료' }, { index: 2, why: '금리 부담 완화' }], stocks: [{ no: 1, headline: '신제품 기대에 상승' }] };
  const isUc = (u, i) => isGemini(u) && NET.bodies[i].includes('정규장이 끝났다');
  const ucCalls = () => NET.calls.filter(isUc).length;
  const WL = [...ITEMS, { code: 'MSFT', market: 'US', name: '마이크로소프트' }, { code: 'TSLA', market: 'US', name: '테슬라' }, { code: 'NVDA', market: 'US', name: '엔비디아', ai: false }];
  const R = (x = {}) => ({ krStatus: 'CLOSE', idxStatus: 'CLOSE', krPct: { '005930': 0.4, '000660': 0.3 }, yahoo: yahooUs, news: newsUs(HEADS), gemini: gem(REP), ...x });
  const go = (root, x, now = AT) => pipeline(root, R(x), now, { usClose: true });
  const root = workspace(WL);
  await go(root);
  assert.equal(ucCalls(), 1, '한 번');
  const p = JSON.parse(NET.bodies[NET.calls.findIndex(isUc)]).contents[0].parts[0].text;
  assert.ok(p.includes('미국 증시 10/14(뉴욕 날짜) 정규장이 끝났다 — S&P 500 +0.62% · 나스닥 +1.05%.'), p.slice(0, 300));
  assert.ok(p.includes('[1] 애플(AAPL) +3.10%') && !p.includes('[2]') && !/MSFT|TSLA|NVDA/.test(p), '내 종목 — ±2%·그 장 시세·AI 켠 것만: ' + p);
  assert.ok(p.includes('1. [10/15] 뉴욕증시, 엔비디아 실적 기대에 상승 (연합뉴스)\n2. [10/15] 미 국채금리 하락에') && !p.includes('장중 혼조세'), '그 장 마감 10분 전 뒤 기사만(최신순): ' + p);
  const uc = read(root, 'usclose.json');
  assert.deepEqual([uc.day, uc.close, uc.at, uc.model, uc.idx, uc.summary, uc.items.map((x) => [x.t, x.src, x.why]), uc.stocks, 'tries' in uc],
    ['20261014', CLOSE, AT, 'model-primary', [{ name: 'S&P 500', pct: 0.62 }, { name: '나스닥', pct: 1.05 }], REP.summary,
      [['뉴욕증시, 엔비디아 실적 기대에 상승', '연합뉴스', '기술주 상승을 이끈 재료'], ['미 국채금리 하락에 기술주 강세 이어져', '한국경제', '금리 부담 완화']], { AAPL: { h: '신제품 기대에 상승' } }, false]);
  const an = read(root, 'analysis.json');
  assert.deepEqual([an.AAPL.headline, an.AAPL.lite, an.AAPL.at, an.AAPL.model], ['신제품 기대에 상승', true, AT, 'model-primary'], "카드 'AI 간단'");
  assert.ok(!an.MSFT && !an.TSLA && !an.NVDA, '정리에 안 넣은 종목은 진단 없음');
  assert.ok(read(root, 'manifest.json').files['usclose.json'], '화면이 받는 파일(지문)');
  await go(root, {}, AT + 5 * MIN);
  assert.equal(ucCalls(), 0, '그 장은 끝 — 다시 안 부름');
  assert.equal(read(root, 'analysis.json').AAPL.at, AT, '진단 그대로');
  // 새 정규장이 열리면(그 장 시세가 아니면) 진단을 뺀다
  await pipeline(root, { krStatus: 'CLOSE', idxStatus: 'CLOSE', krPct: { '005930': 0.4, '000660': 0.3 }, usPct: { AAPL: 3.1 } }, T('2026-10-15T14:00:00Z'), { usClose: true });
  assert.equal(read(root, 'analysis.json').AAPL, undefined, '새 장 시세 — 지난 장 진단 뺌');
  // 요약을 버리면(입력에 없는 숫자) 그 장에 2번까지 — 종목 진단은 버린 회차 것도 씀
  const BAD = { ...REP, summary: '다우 0.4% 상승에 동반 상승' };
  const r2 = workspace(WL);
  await go(r2, { gemini: gem(BAD) });
  const u2 = read(r2, 'usclose.json');
  assert.deepEqual([ucCalls(), u2.summary, u2.items, u2.tries, u2.stocks], [1, '', [], 1, { AAPL: { h: '신제품 기대에 상승' } }], '요약 버림 — 1번째');
  assert.equal(read(r2, 'analysis.json').AAPL.headline, '신제품 기대에 상승', '종목 진단은 그대로 씀');
  await go(r2, { gemini: gem(BAD) }, AT + 5 * MIN);
  assert.deepEqual([ucCalls(), read(r2, 'usclose.json').tries], [1, 2], '그 장에 한 번 더');
  await go(r2, { gemini: gem(BAD) }, AT + 10 * MIN);
  assert.equal(ucCalls(), 0, '2번 버리면 그 장은 끝');
  const r3 = workspace(WL);
  writeData(r3, 'usclose.json', { day: '20261013', close: CLOSE - 1440 * MIN, at: AT - 1440 * MIN, model: 'model-primary', idx: [], summary: '', items: [], stocks: {}, tries: 1 });
  await go(r3, { gemini: gem(BAD) });
  assert.deepEqual([ucCalls(), read(r3, 'usclose.json').day, read(r3, 'usclose.json').tries], [1, '20261014', 1], '지난 장의 버린 횟수는 세지 않음');
  // 기사 1건은 마감 1시간 뒤부터 · 그 장 기사가 없으면 안 부름
  const r4 = workspace(WL);
  await go(r4, { news: newsUs(HEADS.slice(0, 1)) }, CLOSE + 40 * MIN);
  assert.equal(ucCalls(), 0, '기사 1건 — 마감 1시간 전엔 더 기다림');
  await go(r4, { news: newsUs(HEADS.slice(0, 1)) }, CLOSE + 61 * MIN);
  assert.deepEqual([ucCalls(), read(r4, 'usclose.json').items.length], [1, 1], '마감 1시간 뒤엔 1건으로');
  const r5 = workspace(WL);
  await go(r5, { news: newsUs(HEADS.slice(2)) }, CLOSE + 90 * MIN);
  assert.equal(ucCalls(), 0, '그 장 마감 기사가 없으면 안 부름(장중 기사뿐)');
  assert.throws(() => read(r5, 'usclose.json'), '파일 없음');
  // 앞당긴 몫(2번)을 다 썼으면 — 국내 개장 몫을 남김
  const r6 = workspace(WL);
  writeData(r6, 'status.json', statusSeed({ 'model-primary': 2 }));
  await go(r6);
  assert.equal(ucCalls(), 0, '몫 없음');
  // AI를 꺼 둔 종목은 장 마감 진단도 안 붙임
  const r7 = workspace([...ITEMS.slice(0, 2), { code: 'AAPL', market: 'US', name: '애플', ai: false }]);
  writeData(r7, 'usclose.json', uc);
  await go(r7, {}, AT + 5 * MIN);
  assert.deepEqual([ucCalls(), read(r7, 'analysis.json').AAPL], [0, undefined]);
  // 봇 기본 — 장 마감 정리 켬(usClose를 안 줘도) · 애프터마켓 이유(6-1)는 끔
  const r8 = workspace(WL);
  NET.routes = routes(R()); NET.calls = []; NET.bodies = []; NET.blocked = [];
  await quiet(() => run({ root: r8, now: AT, refreshAll: true, calendar: false, themes: false, macro: false, fast: false }));
  assert.equal(ucCalls(), 1, '봇 기본 켜짐');
  const fetchSrc = fs.readFileSync(new URL('./fetch.mjs', import.meta.url), 'utf8');
  assert.ok(/ extWhy = false,[^}]* usClose = true \} = \{\}\) \{/.test(fetchSrc), '봇 기본 — 애프터마켓 이유 끔 · 장 마감 정리 켬');
});
await test('간밤 미국 표 휴대폰 폭(195차): 이름·오늘 등락 덩이는 덩이째 다음 줄로(inline-block) · 덩이가 칸보다 길 때만 그 안에서 줄바꿈(폭 100%·긴 이름 끊음 — 전엔 줄바꿈을 막아 360px 폭에서 표가 칸보다 38px 넓었다)', () => {
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8');
  const rule = (css.match(/\.nx-t \.nx-one \{([^}]*)\}/) || [])[1] || '';
  assert.ok(/display:\s*inline-block/.test(rule), '덩이째 다음 줄로');
  assert.ok(/max-width:\s*100%/.test(rule), '칸보다 넓지 않게');
  assert.ok(/overflow-wrap:\s*anywhere/.test(rule), '띄어 쓰지 않은 긴 이름도 끊음');
  assert.ok(!/white-space:\s*nowrap/.test(rule), '줄바꿈을 막지 않음');
});
await test("미국 장 마감 정리(194차, 화면): 간밤 미국 칸 맨 위 'AI 핵심' · 기사 자리 '중요한 소식'(AI가 고른 기사와 왜) — 같은 장 정리만, 그 전엔 '간밤 기사' · 미국 종목 'AI는 장 마감 뒤'는 장중·마감 4시간 안·정리 전에만 · 카드 대기 안내", async () => {
  const vm = await import('node:vm');
  const appJs = fs.readFileSync(new URL('../docs/app.js', import.meta.url), 'utf8');
  const top = appJs.slice(appJs.indexOf('function fmtPrice('), appJs.indexOf('\n', appJs.indexOf('function esc(')) + 1);
  const lk = appJs.slice(appJs.indexOf('function safeUrl('), appJs.indexOf('\n', appJs.indexOf('function extLink(')) + 1);
  const a = appJs.slice(appJs.indexOf('function marketOf('), appJs.indexOf('// ---------- 데이터 지연 경고'));
  const b = appJs.slice(appJs.indexOf('// ---------- 데이터 지연 경고'), appJs.indexOf('// ---------- 내 종목 한눈에'));
  const why = appJs.slice(appJs.indexOf('function keyDiscToday('), appJs.indexOf('function tileHtml('));
  const npo = appJs.slice(appJs.indexOf('function nxtPreOf('), appJs.indexOf('function extRow('));
  const nxs = appJs.slice(appJs.indexOf('// ---------- 간밤 미국(141차)'), appJs.indexOf('function renderBoard('));
  const ra = appJs.slice(appJs.indexOf('function renderAnalysis('), appJs.indexOf('// 수급 날짜 표시'));
  const el = { innerHTML: '', classList: { toggle() {} }, querySelector: () => ({ addEventListener() {} }) };
  const ctx = { state: { nxAll: false, data: { quotes: [] }, analysis: {}, news: {}, disc: {}, overnight: null, status: null, openAnalysis: new Set(), usclose: null },
    lastTimeOf: () => '', location: { href: 'https://rok-ljm.github.io/RealTime_StockNews/' }, URL, document: { getElementById: () => el },
    kstYmd: (ms) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, ''), fmtNextAt: () => '', basisOf: () => '뉴스', WHY_MIN: 2 };
  const f = vm.runInNewContext(`${top}${lk}${a}${b}${why}${npo}${nxs}${ra}; ({ overnightHtml, whyCell, renderAnalysis })`, ctx);
  // 간밤 미국 칸
  const at = (s) => T(s + '+09:00');
  const NX = { at: at('2026-12-10T06:40:00'), session: '20261209', sectors: [{ name: '반도체', etf: 'SOXX', pct: 1.1, codes: [] }], news: [{ t: '간밤 기사 제목', link: 'https://news.example.com/x', src: '연합뉴스', ms: at('2026-12-10T06:30:00') }] };
  const U = { day: '20261209', close: T('2026-12-09T21:00:00Z'), at: at('2026-12-10T06:25:00'), model: 'm', summary: '엔비디아 실적 기대와 국채금리 하락에 상승했다.',
    items: [{ t: '뉴욕증시, 엔비디아 실적 기대에 상승', link: 'https://news.example.com/u1', src: '연합뉴스', ms: at('2026-12-10T06:15:00'), why: '기술주 상승을 이끈 재료' }], stocks: {} };
  const nx = (u) => { ctx.state.usclose = u; return f.overnightHtml(NX, at('2026-12-10T07:30:00'), false); };
  const h = nx(U);
  assert.ok(h.includes('<div class="nx-ai"><span class="ai-badge">AI 핵심</span>엔비디아 실적 기대와 국채금리 하락에 상승') && !h.includes('상승했다'), 'AI 핵심 — 문장 끝 다듬음: ' + h);
  assert.ok(h.includes('<span class="nx-lab">중요한 소식</span>') && h.includes('href="https://news.example.com/u1"') && h.includes('<span class="ai-why">— 기술주 상승을 이끈 재료</span>'), '중요한 소식');
  assert.ok(!h.includes('간밤 기사'), '기사 목록 대신');
  for (const [u, why2] of [[{ ...U, day: '20261208' }, '다른 장 정리'], [{ ...U, summary: '' }, '요약 버린 정리'], [null, '정리 전']]) {
    const h2 = nx(u);
    assert.ok(h2.includes('<span class="nx-lab">간밤 기사</span>') && !h2.includes('nx-ai') && !h2.includes('중요한 소식'), `${why2} — 예전대로`);
  }
  // '왜 움직였나' 이유 칸 — 미국 종목
  const NOW = Date.now(), iso = (ms) => new Date(ms).toISOString();
  const nyDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms).replace(/-/g, '');
  const uq = (x) => ({ code: 'AAPL', name: '애플', market: 'US', ok: true, changePct: 3.1, marketStatus: 'CLOSE', asOf: iso(NOW - 3600e3), ...x });
  const vsN = { name: '나스닥', pct: 0.5, diff: 2.6, same: false, follows: false, within: false };
  const cell = (x, u, vs = vsN) => { ctx.state.usclose = u; return f.whyCell(uq(x), vs); };
  const D1 = nyDay(NOW - 3600e3);
  assert.ok(cell({ marketStatus: 'OPEN', asOf: iso(NOW - 60e3) }, null).includes('아직 이유 정보가 없어요(뉴스 대기 · AI는 장 마감 뒤)'), '장중');
  assert.ok(cell({}, null).includes('(뉴스 대기 · AI는 장 마감 뒤)'), '마감 1시간 뒤 — 정리 전');
  assert.ok(cell({ asOf: iso(NOW - 5 * 3600e3) }, null).includes('아직 이유 정보가 없어요(뉴스 대기)</span>'), '마감 4시간 넘음 — 기다린다고 하지 않음');
  assert.ok(cell({ marketStatus: 'OPEN', asOf: iso(NOW - 5 * 3600e3) }, null).includes('AI는 장 마감 뒤'), '장중이면 체결 시각과 상관없이');
  assert.ok(cell({}, { day: D1, summary: '요약' }).includes('(뉴스 대기)</span>'), '그 장 정리 끝');
  assert.ok(cell({}, { day: D1, summary: '', tries: 2 }).includes('(뉴스 대기)</span>'), '2번 버림 — 끝');
  assert.ok(cell({}, { day: D1, summary: '', tries: 1 }).includes('AI는 장 마감 뒤'), '1번 버림 — 한 번 더 기다림');
  assert.ok(cell({}, { day: '20200101', summary: '지난 장' }).includes('AI는 장 마감 뒤'), '지난 장 정리는 상관없음');
  assert.ok(cell({ ai: false }, null).includes('(뉴스·공시 대기 · AI 꺼 둠)'), 'AI 꺼 둔 종목');
  assert.ok(cell({}, null, { ...vsN, same: true }).includes('보다 2.60%p 더 상승 — 종목만의 이유 기사 없음(AI는 장 마감 뒤)'), '시장보다 더 움직인 줄');
  assert.ok(cell({}, { day: D1, summary: '요약' }, { ...vsN, same: true }).includes('종목만의 이유 기사 없음</span>'), '정리 끝 — 꼬리말 없음');
  assert.ok(cell({ code: '005930', name: '삼성전자', market: 'KR' }, null, { ...vsN, name: '코스피' }).includes('(뉴스·공시·AI 대기)'), '국내는 그대로');
  // 카드 — 진단이 없으면 정리 전일 때만 대기 안내
  const box = (x, u, data = null) => { ctx.state.usclose = u; el.innerHTML = 'X'; f.renderAnalysis(uq(x), data); return el.innerHTML; };
  assert.ok(box({}, null).includes('<span class="an-badge">AI 간단</span><span class="aw"><span>장 마감 뒤 한 번 정리</span>'), '정리 전 — 대기 안내');
  assert.equal(box({}, { day: D1, summary: '요약' }), '', '정리 끝 — 진단이 없으면 비움');
  assert.equal(box({ asOf: iso(NOW - 5 * 3600e3) }, null), '', '마감 4시간 넘음 — 비움');
  assert.equal(box({ changePct: 1.2 }, null), '', '±2% 안쪽은 비움');
  assert.ok(box({}, null, { headline: '신제품 기대에 상승', lite: true, at: NOW - 30 * 60e3 }).includes('<span class="an-head">신제품 기대에 상승</span>'), '장 마감 진단은 AI 간단으로');
  // 화면 정리 시간 = 봇 · 받는 파일 · 지문 · 스타일 · 도움말
  assert.equal(Number(/const US_CLOSE_UNTIL_MS = ([\d.]+) \* 3600e3;/.exec(appJs)[1]) * 3600e3, src.US_CLOSE_UNTIL_MS, '화면 정리 시간 = 봇');
  assert.ok(appJs.includes("loadData('usclose.json', true)") && appJs.includes("if (usc && typeof usc.day === 'string') state.usclose = usc;"), '화면이 받는 파일');
  assert.ok(util.MANIFEST_FILES.includes('usclose.json'), '지문 목록');
  const css = fs.readFileSync(new URL('../docs/style.css', import.meta.url), 'utf8'), help = fs.readFileSync(new URL('../docs/help.html', import.meta.url), 'utf8');
  assert.ok(css.includes('.nx-ai {') && css.includes('.nx-ai .ai-badge { margin-right: 6px; }'), '스타일');
  assert.ok(help.includes(`칸 맨 위에 "+T('AI 핵심')+" 미국 증시가 왜 올랐(내렸)는지 한 문장을`) && help.includes('그 전엔 ‘AI는 장 마감 뒤’가 붙어요') && help.includes('시간외 움직임은 AI에게 묻지 않아요'), '도움말');
});
// ---------- 정리 · 결과 ----------
for (const d of workspaces) fs.rmSync(d, { recursive: true, force: true });
for (const r of results) console.log(`  ${r.ok ? '✅' : '❌'} ${r.name}${r.ok ? '' : `\n     → ${r.err?.message}`}`);
const failed = results.filter((r) => !r.ok).length;
console.log(`\n결과: ${results.length}개 중 ${results.length - failed}개 통과${failed ? ` · ${failed}개 실패` : ''}`);
if (ONLY_T.length) console.log(results.length ? `(SELFTEST_ONLY='${ONLY_T.join('|')}' — 일부만 돌림 · 배포 전엔 전체를 돌릴 것)` : `SELFTEST_ONLY='${ONLY_T.join('|')}'에 맞는 시험이 없음`);
const skipped = ONLY_T.length ? 0 : registered - results.length;
if (skipped) console.log(`전체 실행인데 시험 ${skipped}개가 돌지 않음`);
process.exitCode = failed || !results.length || skipped ? 1 : 0;
