# 실시간 주식시장 파악 — 100% 깃허브 무료 버전

**GitHub Pages + GitHub Actions만 사용** → 청구 개념 자체가 없어 **과금이 구조적으로 불가능**합니다. PC가 꺼져 있어도 링크로 어디서나 접속됩니다.

- **GitHub Actions 봇**이 약 5분마다 시세·뉴스를 받아 `docs/data/*.json`으로 저장 (공개 저장소는 Actions 무제한 무료)
- **GitHub Pages**가 그 JSON을 정적으로 서빙 (무료)
- 데이터: 네이버 금융(국내 실시간 시세·수급) · Yahoo Finance(해외 시세·과거 일봉·환율) · Google 뉴스 RSS · Google Gemini(선택, AI 요약 — `GEMINI_API_KEY` Secret, 무료 한도를 국내 장 시간 우선으로 배분) · 금융감독원 OpenDART(선택, 국내 종목 최근 공시 — `DART_API_KEY` Secret)
- 추적 종목: `config/watchlist.json` 파일로 관리(최대 60개, 종목별 `"ai": false`면 그 종목은 AI 종합분석을 하지 않음)

> 무료 Pages는 **공개(public) 저장소**여야 합니다. 종목 코드 목록이 공개되니(수량·금액은 아님) 감안하세요.
>
> 위 시세·뉴스는 비공식 공개 데이터로, **개인 모니터링 용도**로만 사용합니다.

---

## 설치 (한 번만)

### 1) GitHub에 빈 저장소 만들기
github.com → New repository → 이름 입력(예: `my-market`) → **Public** 선택 → Create.

### 2) 이 폴더를 그 저장소에 올리기
터미널에서 이 폴더로 이동한 뒤 (USERNAME/REPO는 본인 것으로):
```bash
git init
git add .
git commit -m "init: 실시간 주식 대시보드"
git branch -M main
git remote add origin https://github.com/USERNAME/REPO.git
git push -u origin main
```

### 3) Actions 쓰기 권한 켜기
저장소 → **Settings → Actions → General → Workflow permissions** → **Read and write permissions** 선택 → Save.
(봇이 데이터 JSON을 커밋하려면 필요합니다.)

### 4) GitHub Pages 켜기
저장소 → **Settings → Pages** → Source: **Deploy from a branch** → Branch: **main**, 폴더: **/docs** → Save.

### 5) 첫 데이터 생성 실행
저장소 → **Actions 탭** → 좌측 "시세·뉴스 갱신" → **Run workflow** 클릭.
(이후에는 5분마다 자동 실행됩니다.)

### 6) 접속
1~2분 뒤 **`https://USERNAME.github.io/REPO/`** 로 접속. (휴대폰·다른 PC 어디서나)
휴대폰은 브라우저 메뉴의 **홈 화면에 추가**로 두면 로고 아이콘으로 주소창 없이 앱처럼 열립니다.

### (선택) AI 요약·공시 켜기
저장소 → **Settings → Secrets and variables → Actions → New repository secret**
- `GEMINI_API_KEY` — Google AI Studio 무료 키 → 지수 AI 핵심·종목 AI 종합분석
- `DART_API_KEY` — opendart.fss.or.kr 무료 인증키 → 국내 종목 카드의 최근 공시(AI 분석·지난 급등락 이유에도 반영)
- `TELEGRAM_BOT_TOKEN`·`TELEGRAM_CHAT_ID` — 텔레그램 알림(아침 조건·지수 급변·장 마감 뒤 새 소식·장중 내 종목 급변 — 기준은 `config/alerts.json`) · Actions 탭의 "텔레그램 연결 확인"으로 시험

키가 없으면 그 기능만 꺼지고 나머지는 그대로 동작합니다.

---

## 종목 추가/삭제
대시보드의 **종목 편집**(연필) 버튼 → 종목명·코드·티커로 검색해 추가·삭제(최대 60개) → **저장**하면 1~2분 뒤 반영됩니다.
- 칩마다 있는 **AI**로 종목별 AI 종합분석을 켜고 끌 수 있습니다(꺼 둔 종목은 무료 AI 한도를 쓰지 않음 · AI 모두 켜기/끄기).
- 저장은 제목이 `watchlist:`인 깃허브 이슈로 변경 요청을 남기고, 봇(`.github/workflows/watchlist.yml`)이 저장소 주인의 요청만 반영합니다.
- 토큰 없이: 저장 때 열리는 깃허브 창에서 **Create** 한 번 / 버튼 한 번으로: **이슈 쓰기(Issues: Read and write) 권한만 있는** Fine-grained 토큰을 편집 창에 넣어 두기(그 브라우저에만 저장).
- 검색용 전체 종목 목록은 봇(`stocklist.yml`)이 매일 07:40 KST에 만듭니다.
- 저장소 Settings에서 **Issues** 기능이 켜져 있어야 합니다(기본값 켜짐).

직접 고치려면 저장소의 **`config/watchlist.json`** 파일을 깃허브 웹에서 편집(연필 아이콘) → 커밋하면 5분 안에 반영됩니다.
```json
{
  "items": [
    { "code": "005930", "market": "KR", "name": "삼성전자" },
    { "code": "AAPL",   "market": "US", "name": "Apple" }
  ]
}
```
한국 종목은 6자리 코드, 미국은 티커. `name`은 화면에 표시할 별칭(선택).

---

## 개발 · 미리보기 (어느 PC에서든)
Git·Node.js 24만 있으면 됩니다(설치할 패키지·로컬에 둘 키 없음 — 키는 깃허브 Secret에만).
```bash
git clone https://github.com/ROK-LJM/RealTime_StockNews.git
cd RealTime_StockNews
node scripts/selftest.mjs                      # 오프라인 자체 테스트(외부 접속 없음, 1~2분)
node scripts/mutate-par.mjs "^\[190 " --dry    # 변이 검사 목록 보기(--dry를 빼면 갈래마다 임시 작업 폴더에서 함께 돌림)
node scripts/serve.mjs                         # http://localhost:5175 — 저장소의 데이터로 화면 확인
```
- Claude Code로 개선을 맡길 때는 이 폴더에서 열면 [`CLAUDE.md`](CLAUDE.md)(작업 원칙·시험·배포 절차)를 먼저 읽고, 자세한 기준은 [`devdocs/작업지침서.md`](devdocs/작업지침서.md)를 봅니다.
- 봇이 5분마다 데이터를 커밋하므로 작업 전 `git pull --rebase`, 올릴 때도 `git pull --rebase` 뒤 `git push`.
- `node scripts/fetch.mjs`는 외부 데이터 소스에 실제로 접속하므로 개발 중에는 돌리지 않습니다(자체 테스트가 가짜 응답으로 대신함).
- 공개 저장소라 커밋 작성자 메일이 그대로 보입니다 — `git config user.email`은 깃허브 noreply 주소(Settings → Emails)로.

---

## 한계
- 깃허브 예약작업 특성상 **갱신은 약 5분 주기**(실시간 10~30초 아님 — 평일 08:00~10:00만 국내 시세·지수를 1분마다). "왜 급등/급락했는지" 파악엔 충분합니다.
- 야후·구글뉴스는 비공식 공개 데이터입니다(개인용).
- 저장소가 60일간 활동이 없으면 예약작업이 자동 비활성화됩니다(봇이 매 5분 커밋하므로 보통 유지됨).
- Gemini 무료 한도는 모델당 하루 수십 회뿐이라 무료 Flash-Lite 모델 3개(2.5·3.5·3.1)를 함께 쓰고 국내 장 시간에 우선 배분합니다(매일 16:00 KST, 겨울 17:00 초기화). 한도를 다 쓰면 그날 AI만 쉬고 요금은 없습니다(결제 계정 미연결). 사용량·상태는 화면 하단 'AI 상태'에서 확인.
- 공개 저장소·공개 사이트라 주소를 아는 사람은 볼 수 있습니다(검색 결과에는 나오지 않게 `noindex` 표시). 그래서 저장소에는 종목 이름만 두고 수량·금액·계좌는 넣지 않습니다 — 화면의 **보유 입력**(수량·평단)과 **내 매매 돌아보기**(거래 내역 파일)는 그 브라우저 안에서만 쓰이고 어디로도 보내지 않습니다.
- 매매·주문 기능 없음(모니터링 전용).

## 구조
```
RealTime_StockNews/
  CLAUDE.md                      Claude Code 작업 안내(원칙·시험·배포 — 어느 PC에서든 이것부터)
  devdocs/작업지침서.md · 작업이력.md   개발 기준 문서 · 지난 회차별 기록(사이트에는 안 나감)
  .claude/launch.json            로컬 미리보기 설정(5175 · 편집 시험 5176)
  .gitattributes                 저장소는 LF로
  .github/workflows/update.yml   5분마다 데이터 갱신 + 커밋(평일 08:00~10:00은 1분마다 국내 시세·지수 · 문서·개발 도구만 바뀐 푸시는 안 돎)
  .github/workflows/watchlist.yml  '종목 편집' 이슈 → watchlist.json 반영 → 시세 갱신 실행
  .github/workflows/stocklist.yml  매일 검색용 전체 종목 목록 갱신
  .github/workflows/alert-test.yml 텔레그램 연결 확인(누를 때만)
  config/watchlist.json          추적 종목 목록(최대 60개 · "ai": false = AI 종합분석 끔)
  config/alerts.json             텔레그램 알림 기준
  state/*.json                   봇의 알림 기록(보낸 것·기다리는 것)
  scripts/
    fetch.mjs                    시세·뉴스 → docs/data/*.json 생성(급등락 기록·파일 지문 포함)
    sources.mjs                  시세·뉴스·수급 수집, 태깅, 분위기 산출, AI(Gemini)
    dart.mjs                     국내 종목 최근 공시(OpenDART, 키가 있을 때만)
    calendar.mjs                 공시 일정 달력 — 국내 공시에 적힌 일정(실적 발표 예정·IR·배당·주총…) + 미국 실적·배당(나스닥), 3시간마다
    aibudget.mjs                 AI 무료 한도 하루 배분(장 시간 가중치·모델 배분)
    stocklist.mjs                검색용 국내·미국 전체 종목 목록 생성
    watchlist-apply.mjs          '종목 편집' 요청 검증·반영
    burst.mjs                    아침 집중 갱신 — 평일 08:00~10:00 1분마다 국내 시세·코스피·코스닥만(update.yml 마지막 단계)
    alerts.mjs                   텔레그램 알림(아침 조건·지수 급변·새 소식·장중 급변)
    pages-wait.mjs               푸시 전 앞 커밋의 Pages 배포가 끝났는지 확인
    util.mjs                     설정 검증·원자적 쓰기·파일 지문 등 공통 유틸
    selftest.mjs                 오프라인 자체 테스트(가짜 네트워크)
    mutate.mjs · mutate-par.mjs  변이 검사(개발용 — 핵심 줄을 일부러 망가뜨려 자체 테스트가 잡는지 · 여러 갈래로 함께)
    giftools.mjs                 화면 시안 GIF·확인 사진(개발용 — 헤드리스 Edge/Chrome)
    serve.mjs                    로컬 미리보기용(배포 미사용, --mock-github로 편집 저장 시험)
    make-icons.mjs               홈 화면 아이콘 PNG 생성(로고 모양을 직접 그림)
  docs/                          ← GitHub Pages가 서빙하는 폴더
    index.html / style.css / app.js
    theme.js                     화면 밝기(밝게·어둡게 — 기기 설정 따름, 버튼으로 전환)
    editor.js                    종목 편집(검색·추가·삭제·저장)
    help.html                    사용설명서
    calendar.html / calendar.js / calendar.css   공시 일정 달력(상단바 '일정')
    review.html / review.js / review.css         내 매매 돌아보기(거래 내역 파일을 브라우저 안에서만 읽음)
    favicon.svg · icon-*.png · manifest.webmanifest   로고·홈 화면 아이콘·앱 설명
    data/*.json                  봇이 생성 (시세·뉴스·분위기·급등락 기록·종목 목록·공시 일정, manifest.json = 파일별 지문)
```
