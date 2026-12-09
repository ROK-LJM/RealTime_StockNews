# CLAUDE.md — 실시간 주식시장 파악 대시보드

이 저장소에서 일하는 Claude Code가 먼저 읽는 안내다(어느 PC에서든 같다). **자세한 기준은 [`devdocs/작업지침서.md`](devdocs/작업지침서.md)(단일 기준 문서)** — 개선 요청을 받으면 §0(한눈에·확인 남음·사용자 결정)과 관련 장을 먼저 읽는다. 지난 회차별 기록은 [`devdocs/작업이력.md`](devdocs/작업이력.md)(약 700KB — 통째로 읽지 말고 `### 14.N`·차수 번호·낱말로 찾아 필요한 곳만).

## 무엇인가
- 개인 주식시장 파악용 대시보드 — 시장 분위기와 내 종목이 **왜** 오르내리는지. 매매·주문 기능 없음, 상업 이용 계획 없음. 사용자는 사이트로만 본다.
- 사이트 https://rok-ljm.github.io/RealTime_StockNews/ (GitHub Pages가 `docs/`를 서빙) · 봇 `.github/workflows/update.yml`이 5분마다 `scripts/fetch.mjs`로 `docs/data/*.json`을 만들어 커밋한다(평일 08:00~10:00은 1분마다 국내 시세).
- 설치할 패키지 없음 — Node.js 24 내장 기능만. 구성·파일별 역할은 작업지침서 §3·§4.
- 코드 머리말·옛 기록의 `pages/…`는 이 저장소 루트다(처음 만든 PC에선 저장소 폴더 이름이 `pages`였다).

## 사용자 원칙(반드시)
1. **한국어로만** 쓴다 — 최종 답변과 작업 중 진행 문장 모두(코드·명령·파일 이름만 예외).
2. **접속정보 사용 금지** — API 키·토큰·비밀번호·계정으로 시험하거나 직접 접속하지 않는다. 개발 중에 외부 데이터 API(네이버·야후·구글 뉴스·Gemini·OpenDART·나스닥·텔레그램)를 직접 부르지 않는다 — 검증은 오프라인 자체 시험·로컬 미리보기·공개 사이트·인증 없는 공개 GitHub API로만. 사용자가 접속해서 넣어야 하는 일은 정리해서 알린다.
   - 허용(사용자 결정): 배포를 위한 `git pull --rebase`·`git push`, 공개 Actions API·공개 사이트·봇 데이터 파일로 배포 확인.
3. **무료만** — 유료 플랜·새 금융 계좌가 필요한 방안은 먼저 제안하지 않는다(꼭 필요하면 무엇을 새로 만들어야 하는지 첫 줄에). AI 호출은 무료 한도 안에서만(작업지침서 §9).
4. **정보는 정확하게** — 답변의 시세·등락·시각은 데이터(`docs/data/*.json`, 공개 사이트)로 그 자리에서 확인한 값만 쓰고 범위도 정확히. 확인 못 한 것은 '확인 못 함'·'어림'이라 밝히고 시각을 붙인다. 화면도 틀린 표시보다 표시하지 않는 쪽을 고른다.
5. **사실만** — 오를 종목 추천·사고팔 시점·상승 확률 같은 예측·매매 신호는 만들지 않는다(지난 기록은 '예측 아님'을 밝혀 보여 줄 수 있음).
6. **디자인** — 이모지 아이콘·남색 다크·그라데이션·알약 배지·색 세로 막대 금지(AI가 만든 티). 무채색 + 의미색(상승 빨강·하락 파랑), 선 아이콘(SVG). 이미 보이는 정보를 다시 요약하는 시각물은 넣지 않는다.
7. **화면 모양을 고르는 변경**은 바로 만들지 않고 실제 사이트 위에 그린 시안 2개를 GIF로 먼저 보여 준 뒤 고르게 한다(PC 어두운 화면·휴대폰 밝은 화면 — `scripts/giftools.mjs`). 사용자가 "다 해줘"처럼 맡기면 보수적으로 만들고 배포 뒤 화면 사진을 보여 준다.
8. **자율 개선·자동 배포** — 필요한 개선은 스스로 찾아 계속한다. **자체 시험 전체 통과 + 관련 변이 모두 검출**이면 묻지 않고 커밋·푸시·배포 확인까지 하고 보고한다. 데이터 소스 교체·유료·삭제·접속정보·큰 동작 변경·지난 데이터 고치기(`docs/data/moves.json` 등)·예약 작업 만들기는 먼저 묻는다. 더 고칠 게 없으면 다음에 무엇을 할지 묻는다.
9. **개인 데이터는 브라우저 밖으로 안 나간다** — 보유 수량·평단(`stockdash.holdings`)·지난번 본 기록(`stockdash.seen`)·거래 내역(`review.html`)은 그 브라우저(localStorage·메모리)에서만 다룬다. 저장소·이슈·네트워크로 보내는 코드를 넣지 않는다.
- 사용자가 내린 결정 목록은 작업지침서 §0 '사용자 결정'·§15.

## 개발 환경
- Node.js 24(Actions와 같음). Python은 쓰지 않는다. 저장소 밖 도구·패키지를 새로 들이지 않는다.
- 줄 끝: 저장소는 LF(`.gitattributes`), Windows 작업 폴더는 보통 CRLF. 파일을 고칠 때 줄 끝을 지킨다 — Edit 도구나 Node 스크립트로, `sed -i`는 쓰지 않는다. bash heredoc은 `\\`를 `\`로 줄일 수 있어 역슬래시가 든 글(정규식 등)은 Write·Edit 도구로 쓴다.
- 미리보기: `node scripts/serve.mjs`(http://localhost:5175 — 저장소의 `docs/data` 그대로) · `node scripts/serve.mjs --mock-github --port=5176`(종목 편집 저장 시험, `?ghapi=/__gh`). Claude Code 데스크톱은 `.claude/launch.json`.
- `docs/data/*.json`·`state/*.json`은 봇이 쓰는 파일 — 직접 고쳐 커밋하지 않는다(화면 확인용으로 고쳤으면 `git checkout -- docs/data state`). 봇이 5분마다 커밋하므로 작업 전 `git pull --rebase`.

## 시험 → 변이 → 배포
1. **자체 시험**: `node scripts/selftest.mjs`(외부 접속 없음, 약 1.5분). 개발 중 일부만: `SELFTEST_ONLY='190차|뉴스 시각' node scripts/selftest.mjs`(이름에 든 낱말 — 배포 전엔 늘 전체). 새 기능에는 시험을 함께 넣고 이름에 `(N차)`를 붙인다.
2. **변이 검사**: `scripts/mutate.mjs`의 `MUTANTS`에 `[이름, 파일, 찾을 글, 바꿀 글]`을 한 줄에 하나씩(이름 앞머리 `[N …]` · 찾을 글은 그 파일에 정확히 한 번 — `node scripts/mutate.mjs --check`). 함께 돌리기: `node scripts/mutate-par.mjs "^\[N " --since <작업 바탕 커밋>`(이번 차수 변이 + 바뀐 줄에 걸친 예전 변이, 갈래마다 임시 worktree · `--dry`는 목록만). **모두 잡혀야** 배포한다. 잡은 시험이 그 기능의 시험인지도 본다.
3. **커밋**: 제목 `fix: N차 — 무엇을`(사용자 요청이면 그 말을 따옴표로) · 본문에 바뀐 것(파일별)·미리 막은 문제·자체 시험 수·변이 수 · 끝 줄 `Co-Authored-By: …`. 차수 N은 작업지침서 §0 '배포'의 최신 차수 다음 번호.
4. **푸시**: `git pull --rebase origin main` 뒤 `git push origin HEAD:main`(봇 커밋에 밀리면 다시).
5. **배포 확인**: 공개 Actions API(`https://api.github.com/repos/ROK-LJM/RealTime_StockNews/actions/runs?head_sha=<커밋>`)로 push 회차·`pages build and deployment` 성공 → 공개 사이트 파일에 새 코드(`curl -s "https://rok-ljm.github.io/RealTime_StockNews/app.js?v=$(date +%s)" | grep …`) → 화면(헤드리스 브라우저 사진은 `scripts/giftools.mjs`). 봇 쪽 변경은 다음 회차 데이터 파일로 확인.
6. **기록**: 같은 커밋에 `devdocs/` 문서도 고친다 — 작업지침서 §0('배포'·'검증'·'최근'·'확인 남음'), 관련 장, §16 한 줄 · 작업이력 A 표에 `| N차 개선 |` 한 줄과 B에 `### 14.(N−6) N차` 절(ID·항목·분류·상태·검증 표, 근거·미리 막은 문제·배포 확인). 커밋 해시·배포 확인 시각은 다음 커밋에 적거나 작은 `docs: N차 배포 기록` 커밋으로(문서만 바뀐 푸시는 봇이 돌지 않음). 다음 날 아침에야 확인되는 것은 '확인 남음'에 적고 다음 작업 때 확인한다.

## 비밀정보·공개 저장소
- 키는 GitHub Secrets에만 있다(`GEMINI_API_KEY`·`DART_API_KEY`·`TELEGRAM_BOT_TOKEN`·`TELEGRAM_CHAT_ID`) — 로컬에 둘 것이 없다. 공개 저장소이므로 값은 코드·문서·커밋 메시지·로그 어디에도 적지 않는다.
- Claude Code 개인 설정(`.claude/settings.local.json` 등)·`CLAUDE.local.md`는 커밋하지 않는다(`.gitignore`). 개인 경로·메일 주소를 문서·코드에 적지 않는다.
- 커밋 작성자 메일은 깃허브 noreply 주소를 쓴다(공개 저장소라 커밋에 적힌 메일이 그대로 보인다).
