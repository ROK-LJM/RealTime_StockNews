// pages/docs/review.js — 내 매매 돌아보기(125차, 11/27 사용자 요청)
// 증권사 HTS·홈페이지에서 내려받은 체결·거래 내역 파일(엑셀 .xlsx·.xls, CSV)이나 표를 복사해 붙여넣은 글을 **이 브라우저 안에서만** 읽어
// 회차(산 뒤 다 팔 때까지)별 손익을 내고, 산 시각 · 그날 시장 흐름 · 산 위치(전날 종가 대비)별로 묶어 보여 준다.
// 거래 내용은 어디에도 보내지 않는다 — review.html의 CSP가 connect-src 'self'라 이 사이트 밖으로는 통신 자체가 막혀 있고,
// 같은 사이트의 대시보드 데이터(data/indexhist.json·history.json·moves.json·stocklist.json)만 읽는다.
// 공개 저장소라 거래 파일·결과는 절대 커밋하지 않는다(이 기기에 기억은 사용자가 고를 때만 — 이 브라우저 localStorage).
// 나무증권 내보내기 꼴은 공개 자료로 확인하지 못해 열 이름으로 역할을 찾는다 — 못 찾으면 열 이름 줄(숫자는 0으로 가림)을 보여 주고 그걸 받아 맞춘다.

// ---------- 계산(자체 테스트 대상 — 아래 '화면' 구획 앞까지) ----------

// 1) 바이트·글자
const u16 = (b, o) => b[o] | (b[o + 1] << 8);
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000;
const latin1 = (b, o, n) => { let s = ''; for (let i = 0; i < n && o + i < b.length; i++) s += String.fromCharCode(b[o + i]); return s; };
const utf16 = (b, o, n) => { let s = ''; for (let i = 0; i < n && o + 2 * i + 1 < b.length; i++) s += String.fromCharCode(b[o + 2 * i] | (b[o + 2 * i + 1] << 8)); return s; };
const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const codePt = (n) => (n > 0 && n < 0x110000 && !(n >= 0xD800 && n < 0xE000) ? String.fromCodePoint(n) : '');
const unent = (s) => String(s ?? '').replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (m, e) => (e[0] === '#' ? codePt(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : +e.slice(1)) : ENT[e.toLowerCase()] ?? m));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// 글자 꼴 — BOM이 있으면 그대로, 없으면 UTF-8로 읽어 보고 깨지면 EUC-KR(국내 HTS가 내보내는 CSV는 대개 EUC-KR·CP949)
function decodeText(u8) {
  const dec = (enc, b) => new TextDecoder(enc).decode(b);
  if (u8[0] === 0xEF && u8[1] === 0xBB && u8[2] === 0xBF) return dec('utf-8', u8.subarray(3));
  if (u8[0] === 0xFF && u8[1] === 0xFE) return dec('utf-16le', u8.subarray(2));
  if (u8[0] === 0xFE && u8[1] === 0xFF) return dec('utf-16be', u8.subarray(2));
  const n = Math.min(u8.length, 400);
  let odd = 0, even = 0;
  for (let i = 0; i < n; i++) if (u8[i] === 0) { if (i % 2) odd++; else even++; }
  if (n >= 8 && odd > n / 6 && even < n / 50) return dec('utf-16le', u8); // BOM 없는 UTF-16
  if (n >= 8 && even > n / 6 && odd < n / 50) return dec('utf-16be', u8);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(u8); } catch { return dec('euc-kr', u8); }
}

// 2) 글자 표 — CSV·탭(붙여넣기)·HTML 표(웹에서 받은 .xls가 대개 이것)·엑셀 2003 XML
function delimitedRows(text) {
  const sample = text.slice(0, 20000).split(/\r\n|\n|\r/).slice(0, 30);
  const count = (line, ch) => { let n = 0, q = false; for (const c of line) { if (c === '"') q = !q; else if (c === ch && !q) n++; } return n; };
  const score = (ch) => sample.reduce((s, l) => s + (count(l, ch) > 0 ? 1000 : 0) + count(l, ch), 0);
  const delim = ['\t', ',', ';', '|'].reduce((best, ch) => (score(ch) > score(best) ? ch : best), '\t');
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; } else q = false;
      continue;
    }
    if (c === '"' && cell.trim() === '') { q = true; cell = ''; continue; }
    if (c === delim) { row.push(cell); cell = ''; continue; }
    if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
      continue;
    }
    cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
// HTML 표 — 칸 합치기(colspan·rowspan)를 빈 칸으로 채워 열 위치를 맞춘다
function htmlRows(html) {
  const doc = String(html).replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, '');
  const rows = [], occ = new Set();
  let r = 0;
  for (const tr of doc.split(/<tr(?=[\s>])[^>]*>/i).slice(1)) {
    const seg = tr.split(/<\/tr\s*>/i)[0];
    const row = [];
    let c = 0;
    const skipOcc = () => { while (occ.has(`${r},${c}`)) { row[c] = ''; c++; } };
    for (const piece of seg.split(/<t[dh](?=[\s>])/i).slice(1)) {
      const gt = piece.indexOf('>');
      const attrs = gt >= 0 ? piece.slice(0, gt) : '';
      const inner = (gt >= 0 ? piece.slice(gt + 1) : '').split(/<\/t[dh]\s*>/i)[0];
      const text = unent(inner.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '')).replace(/[\s\u00a0]+/g, ' ').trim();
      const cs = Math.min(Math.max(+(/colspan\s*=\s*["']?(\d+)/i.exec(attrs)?.[1] || 1), 1), 50);
      const rs = Math.min(Math.max(+(/rowspan\s*=\s*["']?(\d+)/i.exec(attrs)?.[1] || 1), 1), 50);
      skipOcc();
      row[c] = text;
      for (let dr = 0; dr < rs; dr++) {
        for (let dc = 0; dc < cs; dc++) {
          if (!dr && !dc) continue;
          occ.add(`${r + dr},${c + dc}`);
          if (!dr) row[c + dc] = '';
        }
      }
      c += cs;
    }
    skipOcc();
    rows.push(Array.from(row, (v) => v ?? ''));
    r++;
  }
  return rows;
}
// 엑셀 2003 XML(SpreadsheetML) — 첫 시트
function xmlssRows(xml) {
  const ws = xml.split(/<(?:ss:)?Worksheet\b/i)[1] || xml;
  const rows = [];
  for (const part of ws.split(/<(?:ss:)?Row\b/i).slice(1)) {
    const body = part.split(/<\/(?:ss:)?Row>/i)[0];
    const row = [];
    let c = 0;
    for (const cp of body.split(/<(?:ss:)?Cell\b/i).slice(1)) {
      const gt = cp.indexOf('>');
      const attrs = gt >= 0 ? cp.slice(0, gt) : '';
      const idx = /ss:Index\s*=\s*"(\d+)"/i.exec(attrs);
      if (idx) c = Math.max(0, +idx[1] - 1);
      const data = /<(?:ss:)?Data\b[^>]*>([\s\S]*?)<\/(?:ss:)?Data>/i.exec(cp);
      row[c] = data ? unent(data[1].replace(/<[^>]*>/g, '')).trim() : '';
      const ma = /ss:MergeAcross\s*=\s*"(\d+)"/i.exec(attrs);
      c += 1 + (ma ? Math.min(+ma[1], 50) : 0);
    }
    rows.push(Array.from(row, (v) => v ?? ''));
  }
  return rows;
}
function textTable(text) {
  const t = String(text ?? '').replace(/^\uFEFF/, '');
  if (/^\s*</.test(t)) {
    if (/urn:schemas-microsoft-com:office:spreadsheet/i.test(t.slice(0, 5000)) && /<(?:ss:)?Row\b/i.test(t)) return { kind: 'xml', rows: xmlssRows(t) };
    if (/<tr[\s>]/i.test(t)) return { kind: 'html', rows: htmlRows(t) };
  }
  return { kind: 'text', rows: delimitedRows(t) };
}

// 3) 새 엑셀(.xlsx — zip 안 XML). 압축은 브라우저 내장 DecompressionStream으로 푼다(외부 라이브러리 없음)
async function unzip(u8) {
  let eo = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) {
    if (u8[i] === 0x50 && u8[i + 1] === 0x4B && u8[i + 2] === 0x05 && u8[i + 3] === 0x06) { eo = i; break; }
  }
  if (eo < 0) throw new Error('엑셀(.xlsx) 파일이 깨졌어요 — 다시 내려받아 주세요');
  const n = u16(u8, eo + 10), files = new Map();
  let p = u32(u8, eo + 16);
  for (let i = 0; i < n && p + 46 <= u8.length && u32(u8, p) === 0x02014b50; i++) {
    const nameLen = u16(u8, p + 28);
    files.set(new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nameLen)).replace(/\\/g, '/'), { method: u16(u8, p + 10), size: u32(u8, p + 20), lo: u32(u8, p + 42) });
    p += 46 + nameLen + u16(u8, p + 30) + u16(u8, p + 32);
  }
  const get = async (name) => {
    const f = files.get(name);
    if (!f || f.lo + 30 > u8.length) return null;
    const start = f.lo + 30 + u16(u8, f.lo + 26) + u16(u8, f.lo + 28);
    const raw = u8.subarray(start, start + f.size);
    if (f.method === 0) return raw;
    if (f.method !== 8) throw new Error('엑셀(.xlsx) 압축 방식을 읽을 수 없어요 — CSV로 저장해 주세요');
    return new Uint8Array(await new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  };
  return { names: [...files.keys()], get };
}
// 공유 문자열·인라인 글자 — 글자 조각(<t>)을 잇는다(읽는 법 표시 rPh는 뺌)
const xmlText = (s) => unent((String(s).replace(/<rPh\b[\s\S]*?<\/rPh>/g, '').replace(/<t\b[^>]*\/>/g, '').match(/<t\b[^>]*>[\s\S]*?<\/t>/g) || [])
  .map((t) => t.replace(/^<t\b[^>]*>/, '').replace(/<\/t>$/, '')).join('')).replace(/_x([0-9A-Fa-f]{4})_/g, (m, h) => String.fromCharCode(parseInt(h, 16)));
const colIndex = (letters) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
function sheetRows(xml, sst) {
  const sd = (xml.split(/<sheetData\b[^>]*>/)[1] || '').split('</sheetData>')[0];
  const rows = [];
  let next = 0;
  for (const rp of sd.split(/<row\b/).slice(1)) {
    const gt = rp.indexOf('>');
    const attrs = rp.slice(0, gt);
    const rn = /\br="(\d+)"/.exec(attrs);
    const ri = Math.min(rn ? +rn[1] - 1 : next, 200000);
    next = ri + 1;
    const row = [];
    if (!attrs.endsWith('/')) {
      const body = rp.slice(gt + 1).split('</row>')[0];
      const re = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
      let m, ci = 0;
      while ((m = re.exec(body))) {
        const a = m[1], inner = m[2] || '';
        const ref = /\br="([A-Z]{1,3})\d*"/.exec(a);
        if (ref) ci = colIndex(ref[1]);
        const t = /\bt="(\w+)"/.exec(a)?.[1] || 'n';
        const v = /<v\b[^>]*>([\s\S]*?)<\/v>/.exec(inner)?.[1];
        row[ci] = t === 's' ? sst[+v] ?? '' : t === 'inlineStr' ? xmlText(/<is\b[^>]*>([\s\S]*?)<\/is>/.exec(inner)?.[1] || '') : t === 'b' ? (v === '1' ? 'TRUE' : 'FALSE') : v != null ? unent(v) : '';
        ci++;
      }
    }
    rows[ri] = Array.from(row, (x) => x ?? '');
  }
  return Array.from(rows, (r) => r || []);
}
async function xlsxRows(u8) {
  const z = await unzip(u8);
  const txt = async (name) => { const b = await z.get(name); return b ? new TextDecoder().decode(b) : ''; };
  if (!z.names.some((nm) => nm.startsWith('xl/'))) throw new Error('엑셀(.xlsx) 파일이 아니에요 — 엑셀이나 CSV로 저장한 파일을 골라 주세요');
  const wb = await txt('xl/workbook.xml'), rels = await txt('xl/_rels/workbook.xml.rels');
  let path = '';
  const rid = /<(?:\w+:)?sheet\b[^>]*?\s(?:\w+:)?id="([^"]+)"/.exec(wb)?.[1];
  if (rid) {
    const tag = (rels.match(/<(?:\w+:)?Relationship\b[^>]*>/g) || []).find((x) => x.includes(`Id="${rid}"`));
    const target = tag && /\bTarget="([^"]+)"/.exec(tag)?.[1];
    if (target) path = target.startsWith('/') ? target.slice(1) : `xl/${target.replace(/^\.\//, '')}`;
  }
  if (!path || !z.names.includes(path)) path = z.names.filter((nm) => /^xl\/worksheets\/[^/]+\.xml$/.test(nm)).sort()[0];
  if (!path) throw new Error('엑셀(.xlsx) 안에서 시트를 찾지 못했어요');
  const sst = (await txt('xl/sharedStrings.xml')).split(/<si\b[^>]*>/).slice(1).map((si) => xmlText(si.split('</si>')[0]));
  return sheetRows(await txt(path), sst);
}

// 4) 옛 엑셀(.xls — 복합 문서 안 BIFF8). 첫 시트의 칸만 — 글자(공유 문자열·LABEL)·숫자(NUMBER·RK·MULRK)·수식 결과
const FREE = 0xFFFFFFFA; // 이 값부터는 체인 끝·빈 칸 표시
function cfbStream(u8, names) {
  if (u8.length < 512 || u32(u8, 0) !== 0xE011CFD0) return null;
  const ss = 2 ** Math.min(u16(u8, 0x1E), 16), ms = 2 ** Math.min(u16(u8, 0x20), 16);
  const nFat = u32(u8, 0x2C), dir0 = u32(u8, 0x30), cutoff = u32(u8, 0x38), mf0 = u32(u8, 0x3C);
  let difat = u32(u8, 0x44);
  const nDifat = u32(u8, 0x48), off = (s) => (s + 1) * ss, per = ss / 4;
  const fatSecs = [];
  for (let i = 0; i < 109 && fatSecs.length < nFat; i++) { const s = u32(u8, 0x4C + i * 4); if (s < FREE) fatSecs.push(s); }
  for (let k = 0; k < nDifat && difat < FREE && off(difat) + ss <= u8.length; k++) {
    const o = off(difat);
    for (let i = 0; i < per - 1 && fatSecs.length < nFat; i++) { const s = u32(u8, o + i * 4); if (s < FREE) fatSecs.push(s); }
    difat = u32(u8, o + ss - 4);
  }
  const fat = [];
  for (const s of fatSecs) { const o = off(s); for (let j = 0; j < per; j++) fat.push(o + j * 4 + 4 <= u8.length ? u32(u8, o + j * 4) : 0xFFFFFFFE); }
  const chain = (s, table) => { const out = [], seen = new Set(); while (s < FREE && s < table.length && !seen.has(s)) { seen.add(s); out.push(s); s = table[s]; } return out; };
  const join = (secs, size, at, unit) => {
    const out = new Uint8Array(secs.length * unit);
    secs.forEach((s, i) => out.set(at(s), i * unit));
    return size == null ? out : out.subarray(0, Math.min(size, out.length));
  };
  const big = (s0, size) => join(chain(s0, fat), size, (s) => u8.subarray(Math.min(off(s), u8.length), Math.min(off(s) + ss, u8.length)), ss);
  const dir = big(dir0), ents = [];
  for (let o = 0; o + 128 <= dir.length; o += 128) {
    ents.push({ name: utf16(dir, o, Math.max(0, u16(dir, o + 64) / 2 - 1)), type: dir[o + 66], start: u32(dir, o + 116), size: u32(dir, o + 120) });
  }
  if (ents.some((e) => e.name === 'EncryptedPackage')) throw new Error('암호가 걸린 엑셀 파일이에요 — 엑셀에서 암호를 풀고 다시 저장해 주세요');
  const e = ents.find((x) => x.type === 2 && names.includes(x.name));
  if (!e) return null;
  if (e.size >= cutoff) return big(e.start, e.size);
  const root = ents.find((x) => x.type === 5);
  if (!root) return null;
  const mini = big(root.start, root.size), mfb = big(mf0), mfat = [];
  for (let o = 0; o + 4 <= mfb.length; o += 4) mfat.push(u32(mfb, o));
  return join(chain(e.start, mfat), e.size, (s) => mini.subarray(Math.min(s * ms, mini.length), Math.min(s * ms + ms, mini.length)), ms);
}
function rkNum(v) {
  let n;
  if (v & 2) n = v >> 2; // 30비트 정수
  else { const dv = new DataView(new ArrayBuffer(8)); dv.setUint32(4, (v & 0xFFFFFFFC) >>> 0, true); n = dv.getFloat64(0, true); }
  return v & 1 ? n / 100 : n;
}
const f64 = (b, o) => new DataView(b.buffer, b.byteOffset + o, 8).getFloat64(0, true);
const numStr = (n) => (Number.isFinite(n) ? String(Math.round(n * 1e8) / 1e8) : '');
function biffStr(d, o) { // 글자 수(2바이트) + 꼴 + 글자(1바이트 라틴 또는 UTF-16)
  const n = u16(d, o), fl = d[o + 2];
  let p = o + 3;
  if (fl & 8) p += 2;
  if (fl & 4) p += 4;
  return fl & 1 ? utf16(d, p, n) : latin1(d, p, n);
}
// 공유 문자열(SST) — 글자가 다음 이어짐(CONTINUE) 레코드로 넘어가면 그 첫 바이트가 남은 글자의 꼴(1바이트·2바이트)
function parseSst(segs) {
  let si = 0, p = 8;
  const adv = () => { while (si < segs.length && p >= segs[si].length) { si++; p = 0; } return si < segs.length; };
  const rd = (n) => { let v = 0; for (let k = 0; k < n; k++) { if (!adv()) return v; v += segs[si][p++] * 2 ** (8 * k); } return v; };
  const skip = (n) => { while (n > 0 && adv()) { const t = Math.min(n, segs[si].length - p); p += t; n -= t; } };
  const total = segs[0] && segs[0].length >= 8 ? u32(segs[0], 4) : 0, out = [];
  for (let i = 0; i < total && adv(); i++) {
    const n = rd(2);
    let fl = rd(1);
    const runs = fl & 8 ? rd(2) : 0, ext = fl & 4 ? rd(4) : 0;
    let s = '', left = n;
    while (left > 0) {
      if (p >= segs[si].length) { si++; p = 0; if (si >= segs.length || !segs[si].length) break; fl = segs[si][p++]; }
      const wide = fl & 1, avail = segs[si].length - p, take = Math.min(left, wide ? avail >> 1 : avail);
      if (take <= 0) { p = segs[si].length; continue; }
      s += wide ? utf16(segs[si], p, take) : latin1(segs[si], p, take);
      p += wide ? take * 2 : take;
      left -= take;
    }
    skip(runs * 4 + ext);
    out.push(s);
  }
  return out;
}
function xlsRows(u8) {
  const wb = cfbStream(u8, ['Workbook', 'Book']);
  if (!wb) throw new Error('엑셀(.xls) 안에서 표를 찾지 못했어요 — 엑셀에서 .xlsx나 CSV로 다시 저장해 주세요');
  const rows = [];
  const put = (r, c, v) => { if (r < 200000 && c < 512) (rows[r] || (rows[r] = []))[c] = v; };
  let sst = [], sheet = -1, depth = 0, first = false, pend = null, p = 0, biff8 = true;
  while (p + 4 <= wb.length) {
    const type = u16(wb, p), len = u16(wb, p + 2), d = wb.subarray(p + 4, p + 4 + len);
    let next = p + 4 + len;
    if (type === 0x00FC) { // SST + 이어지는 CONTINUE
      const segs = [d];
      while (next + 4 <= wb.length && u16(wb, next) === 0x003C) { const l2 = u16(wb, next + 2); segs.push(wb.subarray(next + 4, next + 4 + l2)); next += 4 + l2; }
      sst = parseSst(segs);
    } else if (type === 0x002F && depth === 1 && sheet < 0) {
      throw new Error('암호가 걸린 엑셀 파일이에요 — 엑셀에서 암호를 풀고 다시 저장해 주세요');
    } else if (type === 0x0809) { // BOF — 시트 안에 차트가 끼면 BOF·EOF가 겹친다
      depth++;
      if (u16(d, 0) !== 0x0600) biff8 = false;
      if (depth === 1 && u16(d, 2) === 0x0010) { sheet++; first = sheet === 0; }
    } else if (type === 0x000A) { // EOF
      depth--;
      if (depth <= 0 && first) break;
    } else if (first && depth === 1 && len >= 4) {
      const r = u16(d, 0), c = u16(d, 2);
      if (type === 0x00FD && len >= 10) put(r, c, sst[u32(d, 6)] ?? '');
      else if (type === 0x0203 && len >= 14) put(r, c, numStr(f64(d, 6)));
      else if (type === 0x027E && len >= 10) put(r, c, numStr(rkNum(u32(d, 6))));
      else if (type === 0x00BD && len >= 12) { for (let k = 0; 6 + k * 6 + 4 <= len - 2; k++) put(r, c + k, numStr(rkNum(u32(d, 6 + k * 6)))); }
      else if ((type === 0x0204 || type === 0x00D6) && len >= 9) put(r, c, biffStr(d, 6));
      else if (type === 0x0006 && len >= 20) {
        if (d[12] === 0xFF && d[13] === 0xFF) { if (d[6] === 0) pend = [r, c]; else if (d[6] === 1) put(r, c, d[8] ? 'TRUE' : 'FALSE'); }
        else put(r, c, numStr(f64(d, 6)));
      } else if (type === 0x0207 && pend) { put(pend[0], pend[1], biffStr(d, 0)); pend = null; }
    }
    p = next;
  }
  if (!biff8) throw new Error('아주 옛 엑셀(.xls 95) 꼴이에요 — 엑셀에서 .xlsx나 CSV로 다시 저장해 주세요');
  return Array.from(rows, (r) => Array.from(r || [], (v) => v ?? ''));
}

// 파일 → 표 { kind, rows } — 앞 바이트로 꼴을 고른다(확장자는 믿지 않음 — 웹에서 받은 .xls는 대개 HTML)
async function readTable(u8) {
  if (u8[0] === 0x50 && u8[1] === 0x4B && u8[2] === 0x03 && u8[3] === 0x04) return { kind: 'xlsx', rows: await xlsxRows(u8) };
  if (u8.length >= 8 && u32(u8, 0) === 0xE011CFD0) return { kind: 'xls', rows: xlsRows(u8) };
  if (u8[0] === 0x25 && u8[1] === 0x50 && u8[2] === 0x44 && u8[3] === 0x46) throw new Error('PDF는 읽을 수 없어요 — 엑셀(.xlsx·.xls)이나 CSV로 저장하거나, 표를 복사해 붙여넣어 주세요');
  return textTable(decodeText(u8));
}

// 5) 표 → 체결 — 증권사마다 열 이름·순서가 달라 이름으로 역할을 찾는다(먼저 맞는 규칙 하나만, 같은 역할이면 우선순위 높은 열)
const nh = (s) => String(s ?? '').replace(/[\s\u00a0]+/g, '').replace(/[()[\]{}<>·:._\-/*]/g, '').replace(/^(.{2,})(주|원)$/, '$1');
const ROLE_RULES = [
  // 매수·매도가 한 줄에 따로 적힌 꼴(매매일지) — 일반 규칙보다 먼저
  ['bqty', /^매수(체결)?(수량|량)$/],
  ['sqty', /^매도(체결)?(수량|량)$/],
  ['bprice', /^매수(체결)?(평균)?(단가|가격|가)$/],
  ['sprice', /^매도(체결)?(평균)?(단가|가격|가)$/],
  ['bamt', /^매수(체결|약정)?(금액|대금)$/],
  ['samt', /^매도(체결|약정)?(금액|대금)$/],
  ['bdate', /^매수(일자|일)$/],
  ['sdate', /^매도(일자|일)$/],
  ['datetime', /^(체결|거래|매매|주문)?일시$/],
  ['date', /^(체결|매매|거래)(일자|일)$/, 3], ['date', /^주문(일자|일)$/, 2], ['date', /^(일자|날짜|거래날짜|매매날짜|일)$/, 1],
  ['time', /^체결(시간|시각)$/, 3], ['time', /^(시간|시각|거래시간|매매시간)$/, 2], ['time', /^주문(시간|시각)$/, 1],
  ['code', /^(종목코드|단축코드|종목번호|코드|표준코드|상품코드)$/],
  ['name', /^(종목명|종목|종목이름|상품명|종목명코드|종목코드명|상품|종목명칭)$/],
  ['side', /^(매매구분|매도매수구분|매수매도구분|매도수구분|매수매도|매도매수|매매유형|매매종류|체결구분)$/, 3],
  ['side', /^(주문구분|거래구분|거래종류|거래유형|매매)$/, 2],
  ['side', /^(구분|적요|적요명|거래명|종류|내용|거래내용)$/, 1],
  ['qty', /^체결(수량|량)$/, 3], ['qty', /^(거래|매매)수량$/, 2], ['qty', /^수량$/, 1], ['qty', /^주문수량$/, 0],
  ['price', /^체결(단가|가격|가|평균가|평균단가)$/, 3], ['price', /^(거래|매매)(단가|가격)$/, 2], ['price', /^(단가|가격|평균단가|평균가)$/, 1], ['price', /^주문(단가|가격|가)$/, 0],
  ['amount', /^체결(금액|대금)$/, 3], ['amount', /^(거래|매매|약정)(금액|대금)$/, 2], ['amount', /^금액$/, 1],
  ['settle', /^(정산|결제|실결제|실정산)금액$/],
  ['fee', /수수료(?!율)/],
  ['tax', /^(세금|제세금|제세공과금|거래세|증권거래세|농특세|농어촌특별세|제세|세금합계|세액|제세금합계)$/],
  ['cur', /^(통화|통화코드|통화구분|결제통화)$/],
];
function mapHeader(cells) {
  const best = {}, fee = [], tax = [];
  cells.forEach((raw, c) => {
    const h = nh(raw);
    if (!h || h.length > 24) return;
    for (const [role, re, pr = 3] of ROLE_RULES) {
      if (!re.test(h)) continue;
      if (role === 'fee') fee.push(c);
      else if (role === 'tax') tax.push(c);
      else if (!best[role] || pr > best[role].pr) best[role] = { c, pr };
      break;
    }
  });
  const m = { fee, tax };
  for (const [k, v] of Object.entries(best)) m[k] = v.c;
  return m;
}
const isSplit = (m) => m.bqty != null && m.sqty != null;
const headerOk = (m) => (m.name != null || m.code != null)
  && (isSplit(m) ? (m.bprice != null || m.bamt != null) && (m.sprice != null || m.samt != null) : m.qty != null && (m.price != null || m.amount != null));
const headerScore = (m) => Object.values(m).reduce((n, v) => n + ((Array.isArray(v) ? v.length : v != null) ? 1 : 0), 0);
const padRow = (r, w) => Array.from({ length: w }, (_, k) => r[k] ?? '');
// 두 줄 머리(위 '체결' 아래 '수량·단가')는 위 이름을 이어 붙인다
function mergeHeader(a, b) {
  const out = [];
  let carry = '';
  for (let c = 0; c < Math.max(a.length, b.length); c++) {
    const x = String(a[c] ?? '').trim(), y = String(b[c] ?? '').trim();
    if (x) carry = x;
    out.push(!y ? x : x ? (x === y ? x : x + y) : carry + y);
  }
  return out;
}
// 열 이름 줄 찾기 — 한 줄 · 두 줄 머리 · 두 줄씩 한 건(HTS 표처럼 위아래 두 줄이 한 기록) 중 역할을 가장 많이 찾은 것
function findHeader(rows) {
  let best = null;
  const consider = (i, kind, cells) => {
    const m = mapHeader(cells);
    if (!headerOk(m)) return;
    const s = headerScore(m) * 10 - (kind === 'one' ? 0 : 1);
    if (!best || s > best.s) best = { i, kind, cells, m, s };
  };
  for (let i = 0; i < Math.min(rows.length, 60); i++) {
    consider(i, 'one', rows[i]);
    if (i + 1 >= rows.length) continue;
    consider(i, 'two', mergeHeader(rows[i], rows[i + 1]));
    if (headerScore(mapHeader(rows[i])) >= 2 && headerScore(mapHeader(rows[i + 1])) >= 2) {
      const w = Math.max(rows[i].length, rows[i + 1].length);
      consider(i, 'stack', [...padRow(rows[i], w), ...padRow(rows[i + 1], w)]);
    }
  }
  if (best) best.w = best.kind === 'stack' ? best.cells.length / 2 : 0;
  return best;
}
function dataRows(rows, h) {
  const out = [];
  if (h.kind === 'stack') for (let j = h.i + 2; j < rows.length; j += 2) out.push([...padRow(rows[j], h.w), ...padRow(rows[j + 1] || [], h.w)]);
  else for (let j = h.i + (h.kind === 'two' ? 2 : 1); j < rows.length; j++) out.push(rows[j]);
  return out;
}
const cleanCell = (c) => String(c ?? '').replace(/^="(.*)"$/, '$1').replace(/^'(?=[\d.-])/, '').replace(/[\s\u00a0]+/g, ' ').trim();
function toNum(v) {
  let s = String(v ?? '').replace(/[,\s\u00a0원₩￦$]/g, '').replace(/주$/, '');
  if (!s) return NaN;
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  if (/^[-−▼△]/.test(s)) { neg = true; s = s.slice(1); } else if (/^[+▲]/.test(s)) s = s.slice(1); // △는 회계식 음수
  s = s.replace(/%$/, '');
  if (!/^(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s)) return NaN;
  return neg ? -parseFloat(s) : parseFloat(s);
}
const ymdOk = (y, mo, d) => (y >= 1990 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31 ? `${y}${String(mo).padStart(2, '0')}${String(d).padStart(2, '0')}` : null);
const ymdOfMs = (ms) => new Date(ms).toISOString().slice(0, 10).replace(/-/g, '');
const kstDay = (ms) => ymdOfMs(ms + 9 * 3600e3);
// 날짜 — '2026-11-27' '2026.11.27' '2026/11/27' '2026년 11월 27일' '20261127' '26/11/27' 엑셀 날짜 숫자 · 연도 없는 '11/27'은 올해(오늘보다 뒤면 지난해)
function toDay(v, today = '') {
  const s = String(v ?? '').trim();
  if (!s) return null;
  let m = /^(\d{4})\s*[-./년]\s*(\d{1,2})\s*[-./월]\s*(\d{1,2})/.exec(s) || /^(\d{4})(\d{2})(\d{2})(?!\d)/.exec(s);
  if (m) return ymdOk(+m[1], +m[2], +m[3]);
  if ((m = /^(\d{2})[-./](\d{1,2})[-./](\d{1,2})(?!\d)/.exec(s))) return ymdOk(2000 + +m[1], +m[2], +m[3]);
  if ((m = /^(\d{5})(\.\d+)?$/.exec(s)) && +m[1] > 30000 && +m[1] < 80000) return ymdOfMs(Date.UTC(1899, 11, 30) + +m[1] * 86400e3);
  if ((m = /^(\d{1,2})[-./](\d{1,2})(?:\s|$)/.exec(s)) && /^\d{8}$/.test(today)) {
    const y = +today.slice(0, 4), d = ymdOk(y, +m[1], +m[2]);
    return d && d > today ? ymdOk(y - 1, +m[1], +m[2]) : d;
  }
  return null;
}
// 시각(자정부터 초) — '09:01:23' '오후 1:05' '090123' '0901' 엑셀 시각(하루의 비율)
function toSec(v) {
  const s = String(v ?? '').trim();
  if (!s) return null;
  const ok = (h, mi, se) => (h >= 0 && h < 24 && mi >= 0 && mi < 60 && se >= 0 && se < 60 ? h * 3600 + mi * 60 + se : null);
  let m = /(오전|오후|AM|PM)?\s*(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?\s*(AM|PM)?/i.exec(s);
  if (m) {
    let h = +m[2];
    const ap = (m[1] || m[5] || '').toUpperCase();
    if ((ap === '오후' || ap === 'PM') && h < 12) h += 12;
    if ((ap === '오전' || ap === 'AM') && h === 12) h = 0;
    return ok(h, +m[3], +(m[4] || 0));
  }
  if (/^\d{5,6}$/.test(s)) { const p = s.padStart(6, '0'); return ok(+p.slice(0, 2), +p.slice(2, 4), +p.slice(4, 6)); }
  if (/^\d{3,4}$/.test(s)) { const p = s.padStart(4, '0'); return ok(+p.slice(0, 2), +p.slice(2, 4), 0); }
  if ((m = /^\d{8}\s?(\d{6})$/.exec(s))) return ok(+m[1].slice(0, 2), +m[1].slice(2, 4), +m[1].slice(4, 6));
  if ((m = /^(?:\d{5}|0)?(\.\d+)$/.exec(s))) return Math.min(86399, Math.round(parseFloat(`0${m[1]}`) * 86400));
  return null;
}
function toSide(v) {
  const s = String(v ?? '').replace(/[\s\u00a0]+/g, '');
  if (!s) return null;
  const b = /매수|買/.test(s) || /^(buy|b|bid)$/i.test(s), sl = /매도|賣/.test(s) || /^(sell|s|ask)$/i.test(s);
  return b === sl ? null : b ? 'B' : 'S';
}
// 종목 — 코드 칸(앞 'A' 뗌·ISIN이면 가운데 6자리) 또는 이름 속 '(005930)'
function splitName(nameCell, codeCell) {
  let name = String(nameCell ?? '').trim(), code = '';
  const cc = String(codeCell ?? '').replace(/\s/g, '').toUpperCase().replace(/^[AQJ](?=[0-9][0-9A-Z]{5}$)/, '');
  const isin = /^KR7([0-9A-Z]{6})[0-9A-Z]{3}$/.exec(cc);
  if (/^[0-9][0-9A-Z]{5}$/.test(cc)) code = cc; else if (isin) code = isin[1];
  const m = /(?:^|[\s([])A?([0-9][0-9A-Z]{5})(?=$|[\s)\]])/.exec(name);
  if (m && (m[1].match(/\d/g) || []).length >= 4) {
    if (!code) code = m[1];
    name = (name.slice(0, m.index) + name.slice(m.index + m[0].length)).replace(/[()[\]]/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return { name, code };
}
const normName = (s) => String(s ?? '').replace(/[\s()[\]·.]/g, '').toUpperCase();
const isTotal = (cells) => cells.slice(0, 4).some((c) => /^(합계|소계|총계|계|누계|총합계|평균)$/.test(nh(c)));
const sumAt = (cells, cols) => cols.reduce((s, c) => s + (Math.abs(toNum(cells[c])) || 0), 0);
// 한 체결 — cash: 산 쪽은 낸 돈(금액+수수료·세금), 판 쪽은 받은 돈(금액−수수료·세금). 정산금액이 금액과 맞으면 그것을 믿는다
function mkExec(side, day, sec, name, code, qty, price, amt, fee, tax, settle) {
  let p = Math.abs(price), a = Math.abs(amt);
  if (!(a > 0) && p > 0) a = qty * p;
  if (!(a > 0)) return null;
  if (!(p > 0) || Math.abs(qty * p - a) > a * 0.2) p = a / qty; // 단가 칸이 비었거나 다른 값(주문가 등)이면 금액으로
  const s = Math.abs(settle);
  const cash = side === 'B' ? (s >= a * 0.98 && s <= a * 1.05 ? s : a + fee + tax) : (s >= a * 0.95 && s <= a * 1.02 ? s : a - fee - tax);
  return { side, day, sec, name, code, qty, price: p, amt: a, fee, tax, cash };
}
const secOf = (e) => (e.sec != null ? e.sec : e.side === 'B' ? -1 : 86400); // 시각 없으면 그날 산 것 먼저·판 것 나중
const cmpExec = (a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : secOf(a) - secOf(b));
// 일어난 순서 — HTS 목록은 대개 최근 것부터라 이웃한 줄이 거꾸로 가는 쪽이 많으면 뒤집은 뒤(같은 시각 체결끼리도 순서대로) 안정 정렬
function chrono(execs) {
  let up = 0, down = 0;
  for (let i = 1; i < execs.length; i++) { const c = cmpExec(execs[i - 1], execs[i]); if (c < 0) up++; else if (c > 0) down++; }
  return (down > up ? [...execs].reverse() : [...execs]).sort(cmpExec);
}
// 앞쪽에서 칸이 가장 많은 줄(열 이름일 가능성)과 그 뒤 두 줄 — 숫자는 0으로 가려 사용자가 복사해 보낼 수 있게
function diagOf(rows) {
  const cand = rows.slice(0, 40).map((r, i) => ({ i, n: r.filter((c) => String(c ?? '').trim()).length })).filter((x) => x.n >= 2);
  if (!cand.length) return [];
  const top = cand.reduce((a, b) => (b.n > a.n ? b : a));
  return rows.slice(top.i, top.i + 3).map((r) => r.map((c) => String(c ?? '').trim().replace(/\d/g, '0')).join(' | ').slice(0, 400));
}
// 표 → { execs, info } 또는 { error: 'head'|'side'|'empty', diag }
function parseTrades(table, today = '') {
  const rows = (table?.rows || []).map((r) => Array.from(r || [], cleanCell));
  const h = findHeader(rows);
  if (!h) return { error: 'head', diag: diagOf(rows) };
  const m = h.m, split = isSplit(m), recs = dataRows(rows, h);
  const numAt = (cells, c) => (c == null ? NaN : toNum(cells[c]));
  let side = m.side;
  if (!split) {
    // 매수·매도 열 — 이름으로 찾은 열에 매수·매도가 거의 없으면(예: '구분'이 시장 구분) 내용으로 다시 찾는다. 수량 있는 줄만 본다(입출금 줄 제외)
    const traded = recs.filter((cells) => Math.abs(numAt(cells, m.qty)) > 0);
    if (!traded.length) return { error: 'empty', diag: diagOf(rows) };
    const rate = (c) => { let n = 0, ok = 0; for (const cells of traded) { if (!cells[c]) continue; n++; if (toSide(cells[c])) ok++; } return n ? ok / n : 0; };
    if (side == null || rate(side) < 0.5) {
      side = null;
      let best = 0;
      const width = traded.slice(0, 300).reduce((w, cells) => Math.max(w, cells.length), 0);
      for (let c = 0; c < width; c++) { const r = rate(c); if (r >= 0.6 && r > best) { best = r; side = c; } }
    }
    if (side == null) return { error: 'side', diag: diagOf(rows) };
  }
  const dated = m.datetime != null || m.date != null || (split && (m.bdate != null || m.sdate != null));
  const execs = [], skip = { foreign: 0, zero: 0, side: 0, day: 0 };
  let lastDay = null, lastName = null;
  for (const cells of recs) {
    if (!cells.some((c) => c) || isTotal(cells) || headerOk(mapHeader(cells))) continue;
    const cur = m.cur != null ? cells[m.cur] : '';
    if (cur && !/^(KRW|원|원화|WON|₩|￦)$/i.test(cur)) { skip.foreign++; continue; }
    let { name, code } = splitName(m.name != null ? cells[m.name] : '', m.code != null ? cells[m.code] : '');
    if (name || code) lastName = { name, code }; else if (lastName) ({ name, code } = lastName); else continue;
    const dt = m.datetime != null ? cells[m.datetime] : '';
    let day = m.datetime != null ? toDay(dt, today) : m.date != null ? toDay(cells[m.date], today) : null;
    if (day) lastDay = day; else if (m.datetime != null || m.date != null) day = lastDay; // 날짜를 묶음 첫 줄에만 적는 화면
    if (!dated) day = /^\d{8}$/.test(today) ? today : null; // 날짜 열이 없는 당일 체결 화면 — 오늘
    const sec = m.time != null ? toSec(cells[m.time]) : m.datetime != null ? toSec(dt) : null;
    const fee = sumAt(cells, m.fee), tax = sumAt(cells, m.tax);
    if (split) {
      const legs = [['B', m.bqty, m.bprice, m.bamt, m.bdate], ['S', m.sqty, m.sprice, m.samt, m.sdate]]
        .map(([sd, qc, pc, ac, dc]) => ({ sd, q: Math.abs(numAt(cells, qc)), p: numAt(cells, pc), a: numAt(cells, ac), d: (dc != null && toDay(cells[dc], today)) || day }))
        .filter((l) => l.q > 0);
      const amtOf = (l) => (Math.abs(l.a) > 0 ? Math.abs(l.a) : Math.abs(l.p) * l.q || 0);
      const total = legs.reduce((s, l) => s + amtOf(l), 0);
      for (const l of legs) {
        if (!l.d) { skip.day++; continue; }
        const share = total > 0 ? amtOf(l) / total : 1 / legs.length; // 한 줄에 함께 적힌 수수료는 금액 비율로, 세금은 판 쪽에
        const e = mkExec(l.sd, l.d, null, name, code, l.q, l.p, l.a, fee * share, l.sd === 'S' || legs.length === 1 ? tax : 0, NaN);
        if (e) execs.push(e);
      }
      continue;
    }
    const q = Math.abs(numAt(cells, m.qty));
    if (!(q > 0)) { skip.zero++; continue; }
    const sd = toSide(cells[side]);
    if (!sd) { skip.side++; continue; }
    if (!day) { skip.day++; continue; }
    const e = mkExec(sd, day, sec, name, code, q, numAt(cells, m.price), numAt(cells, m.amount), fee, tax, numAt(cells, m.settle));
    if (e) execs.push(e);
  }
  if (!execs.length) return { error: 'empty', diag: diagOf(rows) };
  return {
    execs: chrono(execs),
    info: { kind: table.kind || '', header: h.cells.filter((c) => c).slice(0, 30), split, dated, hasTime: execs.some((e) => e.sec != null), hasCost: !!(m.fee.length || m.tax.length || m.settle != null), skip },
  };
}
// 여러 파일 합치기 — 같은 체결이 겹친 기간은 한 번만(같은 파일 안 똑같은 줄은 나눠 체결된 것일 수 있어 그대로)
const execKey = (e) => [e.day, e.sec ?? '', e.code || normName(e.name), e.side, e.qty, Math.round(e.price * 100)].join('|');
function mergeExecs(a, b) {
  const have = new Map(), seen = new Map(), out = [...a];
  for (const e of a) have.set(execKey(e), (have.get(execKey(e)) || 0) + 1);
  for (const e of b) {
    const k = execKey(e), n = (seen.get(k) || 0) + 1;
    seen.set(k, n);
    if (n > (have.get(k) || 0)) out.push(e);
  }
  return out;
}

// 6) 체결 → 회차. 종목마다 보유 수량이 0에서 시작해 다시 0이 될 때까지가 한 회차(이동평균 단가 — 국내 증권사 평균단가와 같은 방식)
function buildRounds(execs) {
  const pos = new Map(), rounds = [], orphans = [];
  for (const e of [...execs].sort(cmpExec)) {
    const k = e.code || normName(e.name);
    let st = pos.get(k);
    if (!st) pos.set(k, (st = { qty: 0, cost: 0, r: null }));
    if (e.side === 'B') {
      if (st.qty <= 0) st.r = { key: k, name: e.name, code: e.code, d0: e.day, s0: e.sec, buyQty: 0, buyAmt: 0, sellQty: 0, sellAmt: 0, cost: 0, proceeds: 0, fees: 0, fills: 0, d1: e.day, s1: e.sec };
      const r = st.r;
      st.qty += e.qty; st.cost += e.cash;
      r.buyQty += e.qty; r.buyAmt += e.amt; r.fees += e.fee + e.tax; r.fills++;
      if (!r.name) r.name = e.name;
      if (!r.code) r.code = e.code;
      continue;
    }
    if (st.qty <= 0) { orphans.push(e); continue; } // 파일 기간 전에 산 주식을 판 것
    const q = Math.min(e.qty, st.qty), f = q / e.qty, basis = st.cost * (q / st.qty), r = st.r;
    r.sellQty += q; r.sellAmt += e.amt * f; r.proceeds += e.cash * f; r.cost += basis; r.fees += (e.fee + e.tax) * f; r.fills++;
    r.d1 = e.day; r.s1 = e.sec;
    st.qty -= q; st.cost -= basis;
    if (q < e.qty) orphans.push({ ...e, qty: e.qty - q, amt: e.amt * (1 - f), cash: e.cash * (1 - f) });
    if (st.qty > 1e-9) continue;
    st.qty = 0; st.cost = 0; st.r = null;
    const pnl = Math.round((r.proceeds - r.cost) * 100) / 100;
    rounds.push({ key: r.key, name: r.name, code: r.code, d0: r.d0, s0: r.s0, d1: r.d1, s1: r.s1, qty: r.buyQty, buyAvg: r.buyAmt / r.buyQty, sellAvg: r.sellAmt / r.sellQty, cost: r.cost, pnl, ret: r.cost > 0 ? (pnl / r.cost) * 100 : 0, fees: r.fees, fills: r.fills });
  }
  const open = [...pos.values()].filter((s) => s.qty > 0 && s.r).map((s) => ({ name: s.r.name, code: s.r.code, qty: s.qty, d0: s.r.d0 }));
  return { rounds, open, orphans };
}

// 7) 대시보드 데이터로 덧붙이기 — 그날 시장(코스피·코스닥 종가 등락) · 산 위치(전날 종가 대비) · 판 뒤 그날 종가 · 그날 급등락 기록
function mkSeries(h) {
  if (!h || !Array.isArray(h.dates) || !Array.isArray(h.closes) || h.dates.length !== h.closes.length) return null;
  const dates = h.dates.map(kstDay), at = new Map();
  dates.forEach((d, i) => at.set(d, i));
  return { dates, closes: h.closes, at };
}
function makeCtx({ list = null, hist = null, idx = null, moves = null } = {}) {
  const byCode = new Map(), byName = new Map();
  for (const it of list && Array.isArray(list.kr) ? list.kr : []) {
    if (!Array.isArray(it)) continue;
    const v = { code: String(it[0]), name: String(it[1] ?? ''), mkt: String(it[2] ?? '') };
    byCode.set(v.code, v);
    if (!byName.has(normName(v.name))) byName.set(normName(v.name), v);
  }
  return { byCode, byName, hist: hist && typeof hist === 'object' ? hist : {}, moves: moves && typeof moves === 'object' ? moves : {}, idx: { KOSPI: mkSeries(idx?.KOSPI), KOSDAQ: mkSeries(idx?.KOSDAQ) }, cache: new Map() };
}
const seriesOf = (ctx, code) => { if (!ctx.cache.has(code)) ctx.cache.set(code, mkSeries(ctx.hist[code])); return ctx.cache.get(code); };
const prevAt = (s, day) => { const i = s.at.get(day); if (i != null) return i - 1; let k = -1; for (let j = 0; j < s.dates.length && s.dates[j] < day; j++) k = j; return k; };
const LIMIT_PCT = 31; // 하루 가격 제한(±30%)을 넘는 차이는 분할·다른 종목으로 보고 버린다
function enrich(r, ctx) {
  const info = (r.code && ctx.byCode.get(r.code)) || ctx.byName.get(normName(r.name)) || null;
  const code = r.code || info?.code || '', mkt = info?.mkt || '';
  const ix = mkt === 'KOSDAQ' ? ctx.idx.KOSDAQ : mkt === 'KOSPI' ? ctx.idx.KOSPI : null;
  let mktPct = null, prem = null, after = null;
  const i = ix ? ix.at.get(r.d0) : null;
  if (i != null && i > 0 && ix.closes[i - 1] > 0) mktPct = (ix.closes[i] / ix.closes[i - 1] - 1) * 100;
  const s = code ? seriesOf(ctx, code) : null;
  if (s) {
    const pi = prevAt(s, r.d0), prev = pi >= 0 ? s.closes[pi] : 0;
    if (prev > 0 && Math.abs(r.buyAvg / prev - 1) * 100 <= LIMIT_PCT) prem = (r.buyAvg / prev - 1) * 100;
    const j = s.at.get(r.d1);
    if (r.d1 === r.d0 && j != null && s.closes[j] > 0 && r.sellAvg > 0 && Math.abs(s.closes[j] / r.sellAvg - 1) * 100 <= LIMIT_PCT) after = (s.closes[j] / r.sellAvg - 1) * 100;
  }
  const mv = code && Array.isArray(ctx.moves[code]) ? ctx.moves[code].find((x) => x && x.d === r.d0) : null;
  return { ...r, code, name: r.name || info?.name || code, mkt, mktPct, prem, after, move: mv ? { p: +mv.p, r: String(mv.r || '') } : null };
}

// 8) 묶어 세기
const TIME_BUCKETS = [[0, 32400, '9시 전 (프리마켓)'], [32400, 32700, '09:00~09:04'], [32700, 33300, '09:05~09:14'], [33300, 34200, '09:15~09:29'], [34200, 36000, '09:30~09:59'], [36000, 43200, '10시~11시대'], [43200, 55800, '12시~15:29'], [55800, 86400, '15:30 뒤 (시간외)']];
const MKT_LABELS = ['급등 (+2% 넘게)', '상승 (+0.5~2%)', '보합 (±0.5% 안)', '하락 (-0.5~2%)', '급락 (-2% 넘게)'];
const mktBucket = (p) => (p >= 2 ? 0 : p >= 0.5 ? 1 : p > -0.5 ? 2 : p > -2 ? 3 : 4);
const PREM_LABELS = ['전날 종가 아래', '0~3% 위', '3~6% 위', '6~10% 위', '10% 넘게 위'];
const premBucket = (p) => (p < 0 ? 0 : p < 3 ? 1 : p < 6 ? 2 : p < 10 ? 3 : 4);
const mean = (list, f) => (list.length ? list.reduce((s, r) => s + f(r), 0) / list.length : null);
function agg(list) {
  const n = list.length, win = list.filter((r) => r.pnl > 0).length;
  return { n, win, rate: n ? (win / n) * 100 : null, avg: mean(list, (r) => r.ret), pnl: list.reduce((s, r) => s + r.pnl, 0) };
}
function summarize(rounds, target = 3) {
  const t = +target > 0 && +target < 100 ? +target : 3;
  const wins = rounds.filter((r) => r.pnl > 0), losses = rounds.filter((r) => r.pnl < 0);
  const groups = (list, labels, of) => labels.map((label, k) => ({ label, ...agg(list.filter((r) => of(r) === k)) })).filter((g) => g.n);
  const timed = rounds.filter((r) => r.s0 != null);
  const sameDay = rounds.filter((r) => r.d0 === r.d1 && r.s0 != null && r.s1 != null && r.s1 >= r.s0);
  const holdMin = (list) => mean(list, (r) => (r.s1 - r.s0) / 60);
  const aft = rounds.filter((r) => r.after != null);
  const stocks = new Map();
  for (const r of rounds) {
    const k = r.code || normName(r.name);
    if (!stocks.has(k)) stocks.set(k, { name: r.name, code: r.code, list: [] });
    stocks.get(k).list.push(r);
  }
  const days = rounds.flatMap((r) => [r.d0, r.d1]).sort();
  return {
    target: t, all: agg(rounds), avgWin: mean(wins, (r) => r.ret), avgLoss: mean(losses, (r) => r.ret),
    hit: rounds.filter((r) => r.ret >= t).length, gain: wins.filter((r) => r.ret < t).length, loss: losses.length, even: rounds.length - wins.length - losses.length,
    from: days[0] || '', to: days[days.length - 1] || '', fees: rounds.reduce((s, r) => s + r.fees, 0),
    byTime: groups(timed, TIME_BUCKETS.map((b) => b[2]), (r) => TIME_BUCKETS.findIndex(([a, b]) => r.s0 >= a && r.s0 < b)), timedN: timed.length,
    byMkt: groups(rounds.filter((r) => r.mktPct != null), MKT_LABELS, (r) => mktBucket(r.mktPct)),
    byPrem: groups(rounds.filter((r) => r.prem != null), PREM_LABELS, (r) => premBucket(r.prem)),
    holdN: sameDay.length, holdWin: holdMin(sameDay.filter((r) => r.pnl > 0)), holdLoss: holdMin(sameDay.filter((r) => r.pnl < 0)),
    afterN: aft.length, after: mean(aft, (r) => r.after), afterUp: aft.filter((r) => r.after > 0).length,
    stocks: [...stocks.values()].map((st) => ({ name: st.name, code: st.code, ...agg(st.list) })).sort((a, b) => b.pnl - a.pnl || b.n - a.n),
  };
}
function review(execs, ctx = makeCtx(), target = 3) {
  const { rounds, open, orphans } = buildRounds(execs);
  const list = rounds.map((r) => enrich(r, ctx));
  return { rounds: list, open, orphans, execN: execs.length, buyN: execs.filter((e) => e.side === 'B').length, sum: summarize(list, target) };
}

// 9) 그리기(문자열) — 상승 빨강·하락 파랑(대시보드와 같은 관례)
const WD = ['일', '월', '화', '수', '목', '금', '토'];
const commas = (n) => String(Math.round(Math.abs(n))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const wonS = (n) => `${Math.round(n) > 0 ? '+' : Math.round(n) < 0 ? '-' : ''}${commas(n)}원`;
const pctS = (n, d = 2) => { if (n == null || !Number.isFinite(n)) return '—'; const v = Math.abs(n).toFixed(d); return `${+v === 0 ? '' : n > 0 ? '+' : '-'}${v}%`; };
const toneOf = (n) => (n > 0 ? 'up-c' : n < 0 ? 'down-c' : 'flat-c');
const hhmm = (sec) => (sec == null ? '' : `${String(Math.floor(sec / 3600)).padStart(2, '0')}:${String(Math.floor((sec % 3600) / 60)).padStart(2, '0')}`);
const utcOf = (d) => Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8));
const dayLabel = (d, today = '') => `${today && today.slice(0, 4) === d.slice(0, 4) ? '' : `${d.slice(2, 4)}.`}${+d.slice(4, 6)}/${+d.slice(6, 8)}(${WD[new Date(utcOf(d)).getUTCDay()]})`;
const dotDay = (d) => (d ? `${d.slice(0, 4)}.${d.slice(4, 6)}.${d.slice(6, 8)}` : '');
const minLabel = (m) => (m == null ? '—' : m < 1 ? '1분 안' : m < 60 ? `${Math.round(m)}분` : `${Math.floor(m / 60)}시간 ${Math.round(m % 60)}분`);
function holdOf(r) {
  if (r.d0 !== r.d1) return `${Math.round((utcOf(r.d1) - utcOf(r.d0)) / 86400e3)}일`;
  return r.s0 != null && r.s1 != null && r.s1 >= r.s0 ? minLabel((r.s1 - r.s0) / 60) : '';
}
const ERR_TEXT = { head: '열 이름(종목명·수량·단가 같은)을 찾지 못했어요', side: '매수·매도를 구분하는 열을 찾지 못했어요', empty: '체결 기록이 한 줄도 없어요(수량이 0이거나 매수·매도가 아닌 줄뿐)' };
function groupTable(groups, head) {
  return `<table class="rv-t"><colgroup><col class="c-lb"><col class="c-n"><col class="c-r"><col class="c-a"><col class="c-pnl"></colgroup><thead><tr><th>${head}</th><th>회차</th><th>승률</th><th>평균</th><th class="c-pnl">손익</th></tr></thead><tbody>${groups.map((g) => `<tr><td>${esc(g.label)}</td><td>${g.n}</td><td>${Math.round(g.rate)}%</td><td class="${toneOf(g.avg)}">${pctS(g.avg)}</td><td class="c-pnl ${toneOf(g.pnl)}">${wonS(g.pnl)}</td></tr>`).join('')}</tbody></table>`;
}
const panel = (title, sub, body, cls = '') => `<section class="panel rv-sec${cls ? ` ${cls}` : ''}"><div class="rv-h"><h2>${title}</h2>${sub ? `<span class="muted">${sub}</span>` : ''}</div>${body}</section>`;
const STOCK_LIM = 10, ROUND_LIM = 30;
function renderReview(v, { today = '', info = {}, all = false, allStocks = false } = {}) {
  const s = v.sum, a = s.all;
  if (!a.n) {
    return panel('끝난 회차가 없어요', '', `<p class="rv-empty">산 뒤 다 판 기록이 아직 없어요 — 매수 ${v.buyN}건 · 매도 ${v.execN - v.buyN}건 · 다 팔면 회차로 셉니다${v.open.length ? ` · 보유 중 ${v.open.length}종목` : ''}</p>`);
  }
  const stat = (k, val, sub, cls = '') => `<div class="rv-stat"><span class="rv-k">${k}</span><b class="rv-v ${cls}">${val}</b>${sub ? `<span class="rv-s">${sub}</span>` : ''}</div>`;
  const notes = [];
  if (v.open.length) notes.push(`아직 다 팔지 않은 ${v.open.length}종목(${v.open.slice(0, 3).map((o) => esc(o.name || o.code)).join('·')}${v.open.length > 3 ? ' 등' : ''})은 셈에서 뺐어요`);
  if (v.orphans.length) notes.push(`산 기록이 파일 기간보다 앞선 매도 ${v.orphans.length}건은 셈에서 뺐어요`);
  if (info.foreign) notes.push(`원화가 아닌(해외) 거래 ${info.foreign}건은 뺐어요`);
  if (info.dateless) notes.push('날짜 열이 없는 파일은 오늘 거래로 봤어요');
  const summary = panel('요약', `${dotDay(s.from)} ~ ${dotDay(s.to)} · 체결 ${v.execN}건 · 회차 ${a.n}`, `<div class="rv-stats">${[
    stat('승률', `${Math.round(a.rate)}%`, `${a.win}번 이익 · ${s.loss}번 손실${s.even ? ` · ${s.even}번 본전` : ''}`),
    stat('회차 평균 수익률', pctS(a.avg), `이익 평균 <span class="${toneOf(s.avgWin)}">${pctS(s.avgWin)}</span> · 손실 평균 <span class="${toneOf(s.avgLoss)}">${pctS(s.avgLoss)}</span>`, toneOf(a.avg)),
    stat('실현 손익', wonS(a.pnl), info.hasCost === false ? '수수료·세금 열이 없어 빼기 전 금액' : `수수료·세금 ${commas(s.fees)}원 뺀 값`, toneOf(a.pnl)),
    stat(`목표 +${+s.target}% 이상`, `${s.hit}번<span class="rv-v2">${Math.round((s.hit / a.n) * 100)}%</span>`, `이익이지만 그 아래 ${s.gain}번 · 손실 ${s.loss}번`),
  ].join('')}</div>${notes.length ? `<ul class="rv-notes">${notes.map((x) => `<li>${x}</li>`).join('')}</ul>` : ''}`, 'rv-sum');
  const byTime = s.byTime.length ? groupTable(s.byTime, '산 시각') : '<p class="rv-empty">파일에 체결 시각이 없어 셀 수 없어요 — 시각이 있는 체결내역 파일이면 나와요</p>';
  const byMkt = s.byMkt.length ? groupTable(s.byMkt, '그날 시장') : '<p class="rv-empty">그날 시장 기록(최근 1년 코스피·코스닥)과 맞는 회차가 없어요</p>';
  const byPrem = s.byPrem.length ? groupTable(s.byPrem, '산 값') : '<p class="rv-empty">대시보드에 등록된 종목의 최근 6개월 기록과 맞는 회차가 없어요</p>';
  const hold = [];
  if (s.holdN) hold.push(`<p>같은 날 사고판 ${s.holdN}회 — 이익 회차는 평균 <b>${minLabel(s.holdWin)}</b>, 손실 회차는 평균 <b>${minLabel(s.holdLoss)}</b> 들고 있었어요</p>`);
  if (s.afterN) hold.push(`<p>판 뒤 그날 종가는 판 값보다 평균 <b class="${toneOf(s.after)}">${pctS(s.after)}</b> — ${s.afterN}회 중 ${s.afterUp}회는 판 값보다 높게 끝났어요 <span class="muted">(대시보드 종목만)</span></p>`);
  const grid = `<div class="rv-grid">${[
    panel('산 시각별', '첫 매수 시각', byTime),
    panel('그날 시장 흐름별', '그 종목 시장(코스피·코스닥)의 그날 종가 등락', byMkt),
    panel('산 위치별', '첫 매수 평균값이 전날 종가보다 얼마나 위였나 · 대시보드 종목만', byPrem),
    panel('보유 시간 · 판 뒤', '', hold.length ? hold.join('') : '<p class="rv-empty">체결 시각이 있는 같은 날 회차나 대시보드 종목 기록이 없어 셀 수 없어요</p>'),
  ].join('')}</div>`;
  const stockRows = (allStocks ? s.stocks : s.stocks.slice(0, STOCK_LIM)).map((st) => `<tr><td class="nm">${esc(st.name || st.code)}</td><td>${st.n}</td><td>${Math.round(st.rate)}%</td><td class="${toneOf(st.avg)}">${pctS(st.avg)}</td><td class="c-pnl ${toneOf(st.pnl)}">${wonS(st.pnl)}</td></tr>`).join('');
  const stocks = panel('종목별', `손익 큰 순 · ${s.stocks.length}종목`, `<table class="rv-t"><colgroup><col class="c-lb"><col class="c-n"><col class="c-r"><col class="c-a"><col class="c-pnl"></colgroup><thead><tr><th>종목</th><th>회차</th><th>승률</th><th>평균</th><th class="c-pnl">손익</th></tr></thead><tbody>${stockRows}</tbody></table>${!allStocks && s.stocks.length > STOCK_LIM ? `<button class="btn rv-more" type="button" data-more="stocks">모두 보기 (${s.stocks.length}종목)</button>` : ''}`);
  const list = [...v.rounds].sort((x, y) => (x.d1 < y.d1 ? 1 : x.d1 > y.d1 ? -1 : (y.s1 ?? 0) - (x.s1 ?? 0)));
  const roundRows = (all ? list : list.slice(0, ROUND_LIM)).map((r) => {
    const tm = r.s0 != null ? `${hhmm(r.s0)}→${r.d1 === r.d0 ? hhmm(r.s1) : dayLabel(r.d1, today)}` : r.d1 !== r.d0 ? `→${dayLabel(r.d1, today)}` : '';
    const why = r.move ? `<div class="rv-why" title="${esc(r.move.r)}">그날 ${pctS(r.move.p)} · ${esc(r.move.r)}</div>` : '';
    const mk = r.mktPct != null ? `${r.mkt === 'KOSDAQ' ? '코스닥' : '코스피'} <span class="${toneOf(r.mktPct)}">${pctS(r.mktPct, 1)}</span>` : '';
    const hold = holdOf(r), sub = [dayLabel(r.d0, today).replace(/\(.\)$/, ''), tm, hold].filter(Boolean).join(' · '); // 좁은 화면 — 날짜·시각·보유 칸 대신 이름 아래 한 줄
    return `<tr><td class="c-day">${dayLabel(r.d0, today)}</td><td class="nm"><div class="rv-nm">${esc(r.name || r.code)}</div>${sub ? `<div class="rv-sub">${sub}</div>` : ''}${why}</td><td class="c-tm">${tm}</td><td class="c-hold">${hold}</td><td class="pc ${toneOf(r.ret)}">${pctS(r.ret)}</td><td class="c-pnl ${toneOf(r.pnl)}">${wonS(r.pnl)}</td><td class="c-mkt">${mk}</td><td class="c-prem">${r.prem != null ? pctS(r.prem, 1) : ''}</td><td class="c-aft">${r.after != null ? `<span class="${toneOf(r.after)}">${pctS(r.after, 1)}</span>` : ''}</td></tr>`;
  }).join('');
  const rounds = panel('회차 목록', `최근 것부터 · ${list.length}회`, `<div class="rv-scroll"><table class="rv-t rv-rounds"><colgroup><col class="c-day"><col class="c-nm"><col class="c-tm"><col class="c-hold"><col class="c-pc"><col class="c-pnl"><col class="c-mkt"><col class="c-prem"><col class="c-aft"></colgroup><thead><tr><th class="c-day">날짜</th><th>종목</th><th class="c-tm">시각</th><th class="c-hold">보유</th><th>수익률</th><th class="c-pnl">손익</th><th class="c-mkt">그날 시장</th><th class="c-prem" title="첫 매수 평균값이 전날 종가보다 몇 % 위였나">산 위치</th><th class="c-aft" title="그날 종가가 판 값보다 몇 % 위였나">판 뒤 종가</th></tr></thead><tbody>${roundRows}</tbody></table></div>${!all && list.length > ROUND_LIM ? `<button class="btn rv-more" type="button" data-more="rounds">모두 보기 (${list.length}회)</button>` : ''}`);
  return `${summary}${grid}${stocks}${rounds}<p class="rv-disc">기록을 정리한 통계일 뿐 투자 판단이나 조언이 아니에요. 회차는 산 뒤 그 종목을 다 팔 때까지(이동평균 단가)로 셉니다.</p>`;
}

// ---------- 화면 ----------
const $ = (s) => document.querySelector(s);
const KEEP = 'stockdash.review', PREF = 'stockdash.review.pref';
const state = { execs: [], files: [], target: 3, keep: false, ctx: null, ctxP: null, all: false, allStocks: false };
const todayKst = () => kstDay(Date.now());
const goodExec = (e) => !!e && (e.side === 'B' || e.side === 'S') && /^\d{8}$/.test(e.day) && e.qty > 0 && e.amt > 0 && Number.isFinite(e.cash) && (e.sec == null || (e.sec >= 0 && e.sec < 86400));
const fileInfo = () => ({
  hasCost: state.files.length > 0 && state.files.every((f) => f.hasCost),
  dateless: state.files.some((f) => f.dated === false),
  foreign: state.files.reduce((n, f) => n + (f.foreign || 0), 0),
});

function msg(html, bad = false) {
  const el = $('#rvMsg');
  el.innerHTML = html;
  el.classList.toggle('bad', bad);
}
function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREF) || 'null');
    if (p && +p.target > 0 && +p.target < 100) state.target = +p.target;
  } catch { /* 저장 못 하는 환경 — 기본값 */ }
  try {
    const k = JSON.parse(localStorage.getItem(KEEP) || 'null');
    if (k && k.v === 1 && Array.isArray(k.execs)) {
      state.execs = k.execs.filter(goodExec);
      state.files = Array.isArray(k.files) ? k.files.filter((f) => f && typeof f.name === 'string') : [];
      state.keep = true;
    }
  } catch { /* 깨진 기억 — 무시 */ }
}
function savePrefs() { try { localStorage.setItem(PREF, JSON.stringify({ target: state.target })); } catch { /* 무시 */ } }
function saveKeep() {
  try {
    if (state.keep && state.execs.length) localStorage.setItem(KEEP, JSON.stringify({ v: 1, at: Date.now(), files: state.files, execs: state.execs }));
    else localStorage.removeItem(KEEP);
  } catch { msg('이 기기에 기억하지 못했어요 — 저장 공간이 모자라거나 사생활 보호 창이에요', true); }
}

// 대시보드 데이터 — 지문(manifest)이 있으면 '?v=지문', 없으면 그냥(브라우저 캐시) 받는다. 못 받아도 손익·시각별은 그대로
async function loadCtx() {
  if (!state.ctxP) {
    state.ctxP = (async () => {
      let man = null;
      try { const r = await fetch(`./data/manifest.json?t=${Date.now()}`, { cache: 'no-store' }); man = r.ok ? await r.json() : null; } catch { man = null; }
      const get = async (name) => {
        const v = man && man.files && typeof man.files[name] === 'string' && /^[0-9a-f]{8,40}$/.test(man.files[name]) ? man.files[name] : null;
        try { const r = await fetch(v ? `./data/${name}?v=${v}` : `./data/${name}`); return r.ok ? await r.json() : null; } catch { return null; }
      };
      const [idx, hist, moves, list] = await Promise.all(['indexhist.json', 'history.json', 'moves.json', 'stocklist.json'].map(get));
      return makeCtx({ idx, hist, moves, list });
    })();
  }
  state.ctx = await state.ctxP;
  return state.ctx;
}

function render() {
  const out = $('#rvOut');
  $('#rvClear').hidden = !state.execs.length;
  $('#rvKeep').checked = state.keep;
  $('#rvTarget').value = String(state.target);
  if (!state.execs.length) { out.innerHTML = ''; return; }
  const v = review(state.execs, state.ctx || makeCtx(), state.target);
  out.innerHTML = renderReview(v, { today: todayKst(), info: fileInfo(), all: state.all, allStocks: state.allStocks });
}

// 파일·붙여넣기 → 체결 합치기 → 다시 그리기. 못 읽은 것은 이유와 열 이름 줄(숫자 가림)을 보여 준다
async function addSources(sources) {
  const done = [], bad = [];
  for (const src of sources) {
    try {
      const res = parseTrades(await src.table(), todayKst());
      if (res.error) { bad.push({ name: src.name, text: ERR_TEXT[res.error], diag: res.diag }); continue; }
      const before = state.execs.length;
      state.execs = mergeExecs(state.execs, res.execs);
      const i = res.info;
      state.files.push({ name: src.name, n: res.execs.length, hasCost: i.hasCost, hasTime: i.hasTime, dated: i.dated, foreign: i.skip.foreign });
      done.push({ name: src.name, n: res.execs.length, added: state.execs.length - before, info: i });
    } catch (e) {
      const t = String((e && e.message) || e || '');
      bad.push({ name: src.name, text: /[가-힣]/.test(t) ? t : '이 브라우저에서 파일을 풀지 못했어요 — 최신 크롬·엣지·사파리에서 열거나 CSV로 저장해 주세요', diag: [] });
    }
  }
  const parts = [];
  if (done.length) {
    const tips = [];
    if (done.some((d) => !d.info.hasTime)) tips.push('체결 시각이 없는 파일이 있어 시각별 셈에서 빠져요');
    if (done.some((d) => !d.info.hasCost)) tips.push('수수료·세금 열이 없는 파일이 있어 그 금액은 빼기 전이에요');
    parts.push(`<p>${done.map((d) => `<b>${esc(d.name)}</b> 체결 ${d.n}건${d.added < d.n ? `(겹친 ${d.n - d.added}건 뺌)` : ''}`).join(' · ')} 읽음${tips.length ? ` — ${tips.join(' · ')}` : ''}</p>`);
  }
  for (const b of bad) {
    parts.push(`<div class="rv-diag"><p><b>${esc(b.name)}</b> — ${esc(b.text)}</p>${b.diag && b.diag.length ? `<p class="muted">아래 줄(숫자는 0으로 가림)을 복사해 전해 주시면 이 파일 꼴에 맞게 고칠 수 있어요.</p><pre>${esc(b.diag.join('\n'))}</pre>` : ''}</div>`);
  }
  msg(parts.join(''), !done.length && bad.length > 0);
  if (done.length) {
    state.all = false; state.allStocks = false;
    saveKeep();
    render();
    if (!state.ctx) { await loadCtx(); render(); }
  }
}
const fileSources = (files) => [...files].map((f) => ({ name: f.name, table: async () => readTable(new Uint8Array(await f.arrayBuffer())) }));

function syncThemeBtn() {
  const b = $('#themeBtn');
  if (!b) return;
  const dark = window.stockTheme && window.stockTheme.get() === 'dark';
  const label = dark ? '밝은 화면으로' : '어두운 화면으로';
  b.title = label; b.setAttribute('aria-label', label);
  b.querySelector('use')?.setAttribute('href', dark ? '#i-sun' : '#i-moon');
}
function bind() {
  const input = $('#rvFile'), drop = $('#rvDrop');
  $('#rvPick').addEventListener('click', () => input.click());
  input.addEventListener('change', () => { if (input.files.length) addSources(fileSources(input.files)).finally(() => { input.value = ''; }); });
  for (const t of ['dragenter', 'dragover']) drop.addEventListener(t, (ev) => { ev.preventDefault(); drop.classList.add('over'); });
  for (const t of ['dragleave', 'drop']) drop.addEventListener(t, () => drop.classList.remove('over'));
  drop.addEventListener('drop', (ev) => { ev.preventDefault(); if (ev.dataTransfer?.files?.length) addSources(fileSources(ev.dataTransfer.files)); });
  $('#rvRead').addEventListener('click', async () => {
    const ta = $('#rvText'), text = ta.value;
    if (!text.trim()) { msg('붙여넣은 표가 없어요', true); return; }
    const n = state.execs.length;
    await addSources([{ name: '붙여넣은 표', table: async () => textTable(text) }]);
    if (state.execs.length > n) ta.value = '';
  });
  $('#rvTarget').addEventListener('change', (ev) => {
    const t = +String(ev.target.value).replace(',', '.');
    state.target = t > 0 && t < 100 ? Math.round(t * 10) / 10 : 3;
    savePrefs(); render();
  });
  $('#rvKeep').addEventListener('change', (ev) => { state.keep = ev.target.checked; saveKeep(); });
  $('#rvClear').addEventListener('click', () => {
    state.execs = []; state.files = []; state.all = false; state.allStocks = false;
    saveKeep(); msg('지웠어요 — 이 화면과 이 기기의 기억에서 모두 뺐습니다'); render();
  });
  $('#rvOut').addEventListener('click', (ev) => {
    const b = ev.target.closest('[data-more]');
    if (!b) return;
    if (b.dataset.more === 'rounds') state.all = true; else state.allStocks = true;
    render();
  });
  $('#themeBtn')?.addEventListener('click', () => { if (window.stockTheme) window.stockTheme.toggle(); });
  document.addEventListener('themechange', syncThemeBtn);
}

async function init() {
  loadPrefs();
  syncThemeBtn();
  bind();
  render();
  if (state.execs.length) {
    msg(`이 기기에 기억한 기록 — ${state.files.map((f) => esc(f.name)).join(' · ') || '파일'} · 체결 ${state.execs.length}건`);
    await loadCtx();
    render();
  }
}
init();
