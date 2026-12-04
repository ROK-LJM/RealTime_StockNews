// pages/scripts/pages-wait.mjs — 앞 커밋의 GitHub Pages 배포가 끝나기 전에 다음 커밋을 밀지 않게(144차)
// 봇은 아침(국내 평일 08:00~10:00) 1분마다 데이터를 커밋·푸시한다(121차). Pages 배포(평소 약 40초)가 끝나기 전에 다음 푸시가 오면
// GitHub가 진행 중이던 배포를 취소하고 새것을 처음부터 다시 한다. 평소엔 배포가 1분 안에 끝나 거의 안 겹치지만, GitHub가 느려지면
// (12/4 09:31~10:16 'Incident with Actions' — 배포 한 번에 2~6분) 1분마다 오는 푸시가 배포를 모두 취소해 사이트 데이터가 09:33에서
// 40분 넘게 멈췄다(그 사이 배포 40건 넘게 전부 취소). 그래서 푸시 직전에 진행 중이거나 대기 중인 Pages 배포가 있는지 보고:
//   node scripts/pages-wait.mjs wait <초>  — 끝날 때까지 기다린다(최대 <초>, 기본 240) → 그다음 민다(정규 회차·아침 마지막 푸시) · 종료 코드 늘 0
//   node scripts/pages-wait.mjs busy <초>  — <초>(기본 40) 기다려도 아직 돌면 종료 코드 0(이번 분은 밀지 않고 다음 분에 함께), 끝났거나 모르면 1(민다)
// 확인은 이 저장소의 Actions 실행 목록으로만 — 워크플로 자체 토큰(GITHUB_TOKEN, 권한 actions: read)을 쓴다. 토큰·저장소 값이 없거나(로컬)
// 확인이 실패하면 기다리지 않는다(예전처럼 바로 민다). 너무 오래(PAGES_STUCK_MS) 도는 배포는 멈춘 것으로 보고 기다리지 않는다.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PAGES_PATH = 'dynamic/pages/pages-build-deployment'; // 'pages build and deployment'(브랜치에서 배포) 실행의 path
export const PAGES_STUCK_MS = 10 * 60e3;
export const POLL_MS = 8e3;
export const DEFAULT_SEC = { wait: 240, busy: 40 };
const ACTIVE = new Set(['queued', 'in_progress', 'waiting', 'pending', 'requested']);

// 아직 끝나지 않은 Pages 배포(목록에서 처음 것) — 없거나 PAGES_STUCK_MS 넘게 돈 것뿐이면 null
export function busyPages(runs, now, stuckMs = PAGES_STUCK_MS) {
  return (Array.isArray(runs) ? runs : []).find((r) => {
    if (!r || r.path !== PAGES_PATH || !ACTIVE.has(r.status)) return false;
    const t = Date.parse(r.run_started_at || r.created_at);
    return Number.isFinite(t) && now - t < stuckMs;
  }) || null;
}

// 기다리기 — 돌려줌 { r, waited }: r = 'free'(돌던 배포 없음·끝남) · 'timeout'(maxMs 동안 계속 돎) · 'unknown'(확인 실패 — 더 기다리지 않음)
export async function waitPages({ listRuns, maxMs, clock = Date.now, sleep = (ms) => new Promise((res) => setTimeout(res, ms)), pollMs = POLL_MS, stuckMs = PAGES_STUCK_MS }) {
  const t0 = clock();
  for (;;) {
    let runs;
    try { runs = await listRuns(); } catch { return { r: 'unknown', waited: clock() - t0 }; }
    if (!busyPages(runs, clock(), stuckMs)) return { r: 'free', waited: clock() - t0 };
    const left = maxMs - (clock() - t0);
    if (left <= 0) return { r: 'timeout', waited: clock() - t0 };
    await sleep(Math.min(pollMs, left));
  }
}

// 이 저장소의 최근 Pages 배포 실행 목록(event=dynamic) — 8초 안에 못 받거나 모양이 다르면 오류
export function runsLister({ token, repo, fetchImpl = fetch, timeoutMs = 8000 }) {
  return async () => {
    const res = await fetchImpl(`https://api.github.com/repos/${repo}/actions/runs?event=dynamic&per_page=10`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'realtime-stocknews-bot' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Actions 목록 ${res.status}`);
    const j = await res.json();
    if (!Array.isArray(j?.workflow_runs)) throw new Error('Actions 목록 모양');
    return j.workflow_runs;
  };
}

// 종료 코드 — busy: 아직 돌면 0(이번엔 밀지 않음)·그 밖 1(민다) · wait: 늘 0
export const exitCodeOf = (mode, r) => (mode === 'busy' ? (r === 'timeout' ? 0 : 1) : 0);

// 명령 한 번 — argv: ['wait'|'busy', 초?] · env: GITHUB_TOKEN·GITHUB_REPOSITORY · 돌려줌 { r, waited, code }
export async function runCli(argv, env, deps = {}) {
  const mode = argv[0] === 'busy' ? 'busy' : 'wait';
  const sec = argv[1] != null && argv[1] !== '' ? Number(argv[1]) : NaN;
  const maxMs = (Number.isFinite(sec) && sec >= 0 ? sec : DEFAULT_SEC[mode]) * 1000;
  const token = env.GITHUB_TOKEN, repo = env.GITHUB_REPOSITORY;
  const out = token && repo ? await waitPages({ listRuns: runsLister({ token, repo, fetchImpl: deps.fetchImpl }), maxMs, ...(deps.clock ? { clock: deps.clock } : {}), ...(deps.sleep ? { sleep: deps.sleep } : {}) }) : { r: 'unknown', waited: 0 };
  return { ...out, code: exitCodeOf(mode, out.r) };
}

// 직접 실행(`node scripts/pages-wait.mjs …`)일 때만
const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const mode = process.argv[2] === 'busy' ? 'busy' : 'wait';
  runCli(process.argv.slice(2), process.env).then(({ r, waited, code }) => {
    const what = r === 'free' ? '돌던 Pages 배포 없음' : r === 'timeout' ? (mode === 'busy' ? '아직 배포 중 — 이번엔 밀지 않음' : '아직 배포 중 — 그래도 민다') : '배포 상태 확인 못 함 — 기다리지 않음';
    console.log(`[pages-wait] ${mode} · ${what} · ${Math.round(waited / 1000)}초 기다림`);
    process.exitCode = code;
  }, (e) => { console.log('[pages-wait] 오류 — 기다리지 않음:', e?.message || e); process.exitCode = mode === 'busy' ? 1 : 0; });
}
