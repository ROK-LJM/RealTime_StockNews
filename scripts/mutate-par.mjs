// scripts/mutate-par.mjs — 변이 검사(mutate.mjs)를 여러 갈래로 나눠 함께 돌린다(개발용, 외부 접속 없음 · 191차).
//
// 사용: node scripts/mutate-par.mjs "<이름 정규식>" [-j 갈래 수] [--since <커밋>] [--dry]
//   예) node scripts/mutate-par.mjs "^\[190 " -j 8                  이번 차수 변이만
//       node scripts/mutate-par.mjs "^\[191 " --since HEAD          + 그 커밋 뒤 바뀐 줄(앞뒤 3줄)에 찾을 글이 걸친 예전 변이도(커밋 안 한 수정 포함)
//       node scripts/mutate-par.mjs --since origin/main --dry        고를 변이 목록만 보고 끝(돌리지 않음)
// · mutate.mjs는 파일을 고쳐 가며 자체 테스트를 돌려 한 폴더에서 여럿을 함께 돌릴 수 없다 → 갈래마다 임시 git worktree(지금 HEAD)를 만들고,
//   이 폴더에서 HEAD와 달라진 파일(커밋 안 한 수정·새 파일·지운 파일)을 그대로 옮겨 같은 상태로 맞춘 뒤 SHARD=k/n으로 나눠 돌린다.
// · 갈래 수 기본 = CPU 수 − 2(1~16). 함께 많이 돌리면 자체 테스트 한 번이 느려져 MUT_TIMEOUT 기본 600000(10분)으로 돌린다.
// · 끝나면 임시 worktree를 지우고 잡음·놓침·실행 오류를 모아 보인다 — 모두 잡혔을 때만 종료 코드 0.
// · 돌리는 동안 이 폴더의 파일을 고쳐도 결과에 섞이지 않는다(시작할 때 복사). 중간에 끊겨 남은 worktree는 `git worktree prune`으로 정리.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
let J = Math.max(1, Math.min(16, os.cpus().length - 2)), re = '', since = '', dry = false;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '-j') J = Math.max(1, Math.min(32, Math.floor(Number(argv[++i])) || 1));
  else if (argv[i] === '--since') since = argv[++i] || '';
  else if (argv[i] === '--dry') dry = true;
  else if (!re) re = argv[i];
}
if (!re && !since) { console.log('사용: node scripts/mutate-par.mjs "<이름 정규식>" [-j 갈래 수] [--since <커밋>] [--dry]'); process.exit(2); }

const git = (...a) => execFileSync('git', ['-c', 'core.quotepath=false', ...a], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 << 20 });
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mutpar-'));
const dirs = [], kids = [];
let cleaned = false;
const cleanup = () => {
  if (cleaned) return; cleaned = true;
  for (const d of dirs) { try { git('worktree', 'remove', '--force', d); } catch { /* 아래 prune이 정리 */ } }
  try { fs.rmSync(base, { recursive: true, force: true }); } catch { /* 임시 폴더 */ }
  try { git('worktree', 'prune'); } catch { /* 없음 */ }
};
process.on('SIGINT', () => { for (const p of kids) { try { p.kill(); } catch { /* 이미 끝남 */ } } cleanup(); process.exit(130); });

let ok = false;
try {
  // 고를 변이 — 이름 정규식 + (--since) 그 커밋 뒤 바뀐 줄에 찾을 글이 걸친 변이
  const listFile = path.join(base, 'all.json'), namesFile = path.join(base, 'names.txt');
  execFileSync(process.execPath, ['scripts/mutate.mjs', '--list', listFile], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, SHARD: '', ONLY_FILE: '' } });
  const all = JSON.parse(fs.readFileSync(listFile, 'utf8'));
  const pick = new Set();
  if (re) { const r = new RegExp(re); for (const [name] of all) if (r.test(name)) pick.add(name); }
  const byLines = [];
  if (since) {
    const ranges = new Map(); // 파일 → [[시작 줄, 끝 줄]] (지금 파일 기준, 1부터)
    let cur = null;
    for (const l of git('diff', '-U0', since, '--').split('\n')) {
      if (l.startsWith('+++ ')) { cur = l.startsWith('+++ /dev/null') ? null : l.slice(6).replace(/\r$/, ''); if (cur && !ranges.has(cur)) ranges.set(cur, []); continue; }
      const m = cur && l.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (m) { const a = Number(m[1]), n = m[2] == null ? 1 : Number(m[2]); ranges.get(cur).push([a, a + Math.max(n, 1) - 1]); }
    }
    const text = new Map();
    for (const [name, rel, find] of all) {
      const rs = ranges.get(rel);
      if (!rs || !rs.length || pick.has(name)) continue;
      if (!text.has(rel)) { const p = path.join(ROOT, rel); text.set(rel, fs.existsSync(p) ? fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n') : ''); }
      const t = text.get(rel), f = String(find).replace(/\r\n/g, '\n'), i = t.indexOf(f);
      if (i < 0) continue;
      const a = t.slice(0, i).split('\n').length, b = a + f.split('\n').length - 1;
      if (rs.some(([x, y]) => a - 3 <= y && b + 3 >= x)) { pick.add(name); byLines.push(name); }
    }
  }
  const names = all.map(([n]) => n).filter((n) => pick.has(n));
  if (!names.length) throw new Error('고른 변이가 없음');
  fs.writeFileSync(namesFile, names.join('\n') + '\n');
  console.log(`고른 변이 ${names.length}개${byLines.length ? `(바뀐 줄에 걸친 예전 변이 ${byLines.length}개 포함)` : ''}`);
  for (const n of byLines) console.log(`  + ${n}`);
  const env = { ...process.env, ONLY_FILE: namesFile };

  // 찾을 글 점검(갈래를 만들기 전에 — 틀린 목록이면 여기서 멈춤)
  execFileSync(process.execPath, ['scripts/mutate.mjs', '--check'], { cwd: ROOT, env: { ...env, SHARD: '' }, stdio: 'inherit' });
  if (dry) { for (const n of names) console.log(`  · ${n}`); ok = true; }
  else {
    J = Math.min(J, names.length);
    const split0 = (s) => s.split('\0').map((x) => x.trim()).filter(Boolean);
    const changed = [...new Set([...split0(git('diff', '--name-only', '-z', 'HEAD')), ...split0(git('ls-files', '--others', '--exclude-standard', '-z'))])];
    for (let k = 0; k < J; k++) {
      const d = path.join(base, `w${k}`);
      git('worktree', 'add', '--detach', '-q', d, 'HEAD');
      dirs.push(d);
      for (const f of changed) {
        const src = path.join(ROOT, f), dst = path.join(d, f);
        if (fs.existsSync(src)) { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); }
        else fs.rmSync(dst, { force: true }); // 이 폴더에서 지운 파일
      }
    }
    console.log(`갈래 ${J}개 · HEAD와 다른 파일 ${changed.length}개를 옮겨 돌리는 중…`);
    const t0 = Date.now();
    const outs = await Promise.all(dirs.map((d, k) => new Promise((resolve) => {
      const p = spawn(process.execPath, ['scripts/mutate.mjs'], { cwd: d, env: { ...env, SHARD: `${k}/${J}`, MUT_TIMEOUT: process.env.MUT_TIMEOUT || '600000' }, stdio: ['ignore', 'pipe', 'pipe'] });
      kids.push(p);
      let out = '', buf = '';
      p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
      p.stdout.on('data', (s) => {
        out += s; buf += s;
        for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) { const l = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1); if (/^(✅|❌|⚠️)/.test(l)) console.log(l); }
      });
      p.stderr.on('data', (s) => { out += s; });
      p.on('close', (code) => resolve({ k, code, out }));
    })));
    const lines = outs.flatMap((r) => r.out.split('\n').map((l) => l.replace(/\r$/, ''))).filter((l) => /^(✅|❌|⚠️)/.test(l));
    const caught = lines.filter((l) => l.startsWith('✅')).length, bad = lines.filter((l) => !l.startsWith('✅'));
    const missedN = bad.filter((l) => l.startsWith('❌')).length, brokenN = bad.length - missedN, lost = names.length - lines.length;
    console.log(`\n변이 ${names.length}개 중 ${caught}개 검출${missedN ? ` · 놓침 ${missedN}개` : ''}${brokenN ? ` · 실행 오류 ${brokenN}개` : ''}${lost > 0 ? ` · 결과 없음 ${lost}개` : ''} · ${Math.round((Date.now() - t0) / 6e4)}분`);
    for (const l of bad) console.log(l);
    for (const r of outs) if (r.code !== 0 && !/변이 \d+개 중/.test(r.out)) console.log(`갈래 ${r.k} 비정상 종료(코드 ${r.code}):\n${r.out.slice(-800)}`);
    ok = caught === names.length;
  }
} catch (e) {
  console.log(`멈춤: ${e.message}`);
} finally { cleanup(); }
process.exitCode = ok ? 0 : 1;
