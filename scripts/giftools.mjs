// scripts/giftools.mjs — 화면 시안 GIF·확인 사진 도구(개발용, 외부 패키지 없음 · 191차에 저장소로)
// 헤드리스 Edge/Chrome(CDP — Node 내장 WebSocket) · PNG 해독 · 그림 합치기 · GIF 인코딩. 봇·사이트는 이 파일을 쓰지 않는다.
//
// 쓰는 법(시안마다 작은 스크립트를 임시 폴더에 쓰고 이 파일을 import):
//   import fs from 'node:fs';
//   import { launchBrowser, connect, decodePng, canvas, blit, encodeGif } from '<저장소>/scripts/giftools.mjs';
//   const { proc, wsUrl } = await launchBrowser({ profile: '<임시 폴더>/prof' });   // 임시 프로필 — 사용자 브라우저와 무관
//   const cdp = await connect(wsUrl);
//   await cdp.send('Page.enable');
//   await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
//   await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'light' }] });
//   const loaded = cdp.once('Page.loadEventFired', 60000);
//   await cdp.send('Page.navigate', { url: 'https://rok-ljm.github.io/RealTime_StockNews/?v=' + Date.now() });  // 또는 로컬 미리보기
//   await loaded;
//   await cdp.evaluate(`/* 시안: DOM에 덧그리기 — 앱 갱신 타이머는 멈춤 */ clearInterval(state.timer); 1`);
//   const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
//   const img = decodePng(Buffer.from(shot.data, 'base64'));
//   const c = canvas(img.width + 32, img.height + 32); blit(c, img, 16, 16);
//   fs.writeFileSync('<임시 폴더>/시안A.gif', encodeGif([c], { delayCs: 300 }));
//   cdp.close(); proc.kill();
// · 사용자 규칙: 화면 모양을 고르는 변경은 실제 사이트 위 시안 2개를 GIF로(PC 어두운 화면·휴대폰 밝은 화면) 보여 주고 고르게 한다(CLAUDE.md).
// · 브라우저 실행 파일은 BROWSER_PATH(없으면 Windows·macOS·Linux의 보통 설치 경로에서 Edge → Chrome 차례로 찾음).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import zlib from 'node:zlib';

// ---------- 헤드리스 브라우저 ----------
const BROWSERS = [
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/microsoft-edge',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];
export function findBrowser() {
  const exe = [process.env.BROWSER_PATH, ...BROWSERS].find((p) => p && fs.existsSync(p));
  if (!exe) throw new Error('Edge·Chrome을 못 찾음 — 환경 변수 BROWSER_PATH에 실행 파일 경로를 넣을 것');
  return exe;
}
export async function launchBrowser({ port = 9333, profile }) {
  if (!profile) throw new Error('profile(임시 폴더)이 필요함 — 사용자 브라우저 프로필을 쓰지 않게');
  fs.mkdirSync(profile, { recursive: true });
  const p = spawn(findBrowser(), ['--headless=new', '--disable-gpu', `--remote-debugging-port=${port}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', 'about:blank'], { stdio: 'ignore' });
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/list`); const list = await r.json(); const pg = list.find((t) => t.type === 'page'); if (pg) return { proc: p, wsUrl: pg.webSocketDebuggerUrl }; } catch { /* 아직 안 뜸 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  p.kill(); throw new Error('브라우저 디버그 포트 응답 없음');
}
export const launchEdge = launchBrowser; // 예전 이름
export async function connect(wsUrl) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let id = 0; const pend = new Map(), waiters = [];
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && pend.has(m.id)) { const { res, rej } = pend.get(m.id); pend.delete(m.id); m.error ? rej(new Error(m.error.message)) : res(m.result); }
    else if (m.method) for (const w of [...waiters]) if (w.method === m.method) { waiters.splice(waiters.indexOf(w), 1); w.res(m.params); }
  };
  const send = (method, params = {}) => new Promise((res, rej) => { const i = ++id; pend.set(i, { res, rej }); ws.send(JSON.stringify({ id: i, method, params })); });
  const once = (method, ms = 30000) => new Promise((res, rej) => { const w = { method, res }; waiters.push(w); setTimeout(() => rej(new Error('기다림 초과: ' + method)), ms); });
  const evaluate = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error('평가 오류: ' + JSON.stringify(r.exceptionDetails).slice(0, 400)); return r.result.value; };
  return { ws, send, once, evaluate, close: () => ws.close() };
}

// ---------- PNG 해독(8비트 RGB/RGBA, 비월 없음 — 브라우저 스크린샷 꼴) ----------
export function decodePng(buf) {
  let p = 8, w = 0, h = 0, ct = 0; const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('ascii', p + 4, p + 8), data = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); if (data[8] !== 8 || data[12] !== 0) throw new Error('지원 안 하는 PNG'); ct = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    p += 12 + len;
  }
  const bpp = ct === 6 ? 4 : ct === 2 ? 3 : 0; if (!bpp) throw new Error('색 형식 ' + ct);
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp, out = Buffer.alloc(w * h * 4);
  let prev = Buffer.alloc(stride), cur = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? cur[x - bpp] : 0, b = prev[x], c = x >= bpp ? prev[x - bpp] : 0;
      let v = row[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      cur[x] = v & 255;
    }
    for (let x = 0; x < w; x++) { const o = (y * w + x) * 4; out[o] = cur[x * bpp]; out[o + 1] = cur[x * bpp + 1]; out[o + 2] = cur[x * bpp + 2]; out[o + 3] = bpp === 4 ? cur[x * bpp + 3] : 255; }
    [prev, cur] = [cur, prev];
  }
  return { width: w, height: h, rgba: out };
}

// ---------- 그림 합치기 ----------
export function canvas(w, h, rgb = [40, 42, 46]) { const c = { width: w, height: h, rgba: Buffer.alloc(w * h * 4) }; for (let i = 0; i < w * h; i++) { c.rgba[i * 4] = rgb[0]; c.rgba[i * 4 + 1] = rgb[1]; c.rgba[i * 4 + 2] = rgb[2]; c.rgba[i * 4 + 3] = 255; } return c; }
export function blit(dst, src, dx, dy) {
  for (let y = 0; y < src.height && dy + y < dst.height; y++) src.rgba.copy(dst.rgba, ((dy + y) * dst.width + dx) * 4, y * src.width * 4, y * src.width * 4 + Math.min(src.width, dst.width - dx) * 4);
}

// ---------- GIF 인코딩(전체 팔레트 256색 — 중앙값 자르기 · 모든 프레임은 같은 크기) ----------
function medianCut(samples, n) {
  let boxes = [samples];
  while (boxes.length < n) {
    let bi = -1, best = -1, ch = 0;
    boxes.forEach((b, i) => { if (b.length < 2) return; for (let c = 0; c < 3; c++) { let lo = 255, hi = 0; for (const p of b) { const v = (p >> (16 - 8 * c)) & 255; if (v < lo) lo = v; if (v > hi) hi = v; } const r = (hi - lo) * Math.sqrt(b.length); if (r > best) { best = r; bi = i; ch = c; } } });
    if (bi < 0) break;
    const b = boxes[bi].sort((x, y) => ((x >> (16 - 8 * ch)) & 255) - ((y >> (16 - 8 * ch)) & 255));
    boxes.splice(bi, 1, b.slice(0, b.length >> 1), b.slice(b.length >> 1));
  }
  return boxes.filter((b) => b.length).map((b) => { let r = 0, g = 0, bl = 0; for (const p of b) { r += (p >> 16) & 255; g += (p >> 8) & 255; bl += p & 255; } return [Math.round(r / b.length), Math.round(g / b.length), Math.round(bl / b.length)]; });
}
function lzw(indices, minCode = 8) {
  const out = []; let cur = 0, nbits = 0;
  const clear = 1 << minCode, eoi = clear + 1;
  let size = minCode + 1, next = eoi + 1, dict = new Map();
  const put = (code) => { cur |= code << nbits; nbits += size; while (nbits >= 8) { out.push(cur & 255); cur >>>= 8; nbits -= 8; } };
  put(clear);
  let w = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i], key = w * 4096 + k;
    if (dict.has(key)) { w = dict.get(key); continue; }
    put(w);
    if (next < 4096) { dict.set(key, next++); if (next > (1 << size) && size < 12) size++; }
    else { put(clear); dict = new Map(); size = minCode + 1; next = eoi + 1; }
    w = k;
  }
  put(w); put(eoi); if (nbits > 0) out.push(cur & 255);
  return Buffer.from(out);
}
export function encodeGif(frames, { delayCs = 250 } = {}) {
  const { width: W, height: H } = frames[0];
  if (frames.some((f) => f.width !== W || f.height !== H)) throw new Error('프레임 크기가 다름 — canvas로 같은 크기에 붙일 것');
  const samples = [];
  for (const f of frames) for (let i = 0; i < W * H; i += 7) { const o = i * 4; samples.push((f.rgba[o] << 16) | (f.rgba[o + 1] << 8) | f.rgba[o + 2]); }
  const pal = medianCut(samples, 256); while (pal.length < 256) pal.push([0, 0, 0]);
  const cache = new Map();
  const nearest = (rgb) => { let c = cache.get(rgb); if (c !== undefined) return c; const r = (rgb >> 16) & 255, g = (rgb >> 8) & 255, b = rgb & 255; let bi = 0, bd = 1e9; for (let i = 0; i < 256; i++) { const p = pal[i], d = (p[0] - r) ** 2 + (p[1] - g) ** 2 + (p[2] - b) ** 2; if (d < bd) { bd = d; bi = i; } } cache.set(rgb, bi); return bi; };
  const parts = [Buffer.from('GIF89a', 'ascii')];
  const lsd = Buffer.alloc(7); lsd.writeUInt16LE(W, 0); lsd.writeUInt16LE(H, 2); lsd[4] = 0xf7; parts.push(lsd);
  parts.push(Buffer.from(pal.flat()));
  parts.push(Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0', 'ascii'), 0x03, 0x01, 0x00, 0x00, 0x00]));
  for (const f of frames) {
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x00, delayCs & 255, delayCs >> 8, 0x00, 0x00]));
    const id = Buffer.alloc(10); id[0] = 0x2c; id.writeUInt16LE(0, 1); id.writeUInt16LE(0, 3); id.writeUInt16LE(W, 5); id.writeUInt16LE(H, 7); id[9] = 0; parts.push(id);
    const idx = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) { const o = i * 4; idx[i] = nearest((f.rgba[o] << 16) | (f.rgba[o + 1] << 8) | f.rgba[o + 2]); }
    const data = lzw(idx, 8); parts.push(Buffer.from([8]));
    for (let p = 0; p < data.length; p += 255) { const n = Math.min(255, data.length - p); parts.push(Buffer.from([n]), data.subarray(p, p + n)); }
    parts.push(Buffer.from([0]));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}
