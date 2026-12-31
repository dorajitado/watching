// 백업으로 되돌리기. 수집 서버를 끈 다음에 쓴다.
//   node collector/restore.js                          있는 백업을 보여 준다
//   node collector/restore.js watching-20260101-040000.db   그 백업으로 되돌린다 (latest 라고 쓰면 가장 최근 것)
// 지금 쓰던 기록은 지우지 않고 이름만 바꿔 같은 폴더에 남긴다. 되돌린 것이 마음에 들지 않으면 그것으로 다시 돌아갈 수 있다.
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { DatabaseSync } = require('node:sqlite');

const PORT = Number(process.env.WATCHING_PORT || 7700);
const KEY_FILE = process.env.WATCHING_PROJECT_FILE || path.join(__dirname, 'project.json');
const DATA_DIR = process.env.WATCHING_DATA || path.join(__dirname, 'data');
const DIR = process.env.WATCHING_BACKUP_DIR || path.join(DATA_DIR, 'backup');
const DB = path.join(DATA_DIR, 'watching.db');
const p2 = (n) => String(n).padStart(2, '0');
const when = (t) => { const d = new Date(t); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`; };
const stop = (m) => { console.error(`✕ ${m}`); process.exit(1); };
const used = (host) => new Promise((r) => { const s = net.connect({ port: PORT, host, timeout: 1500 }); s.on('connect', () => { s.destroy(); r(true); }); for (const e of ['error', 'timeout']) s.on(e, () => { s.destroy(); r(false); }); });

(async () => {
  let list = [];
  try { list = fs.readdirSync(DIR).filter((f) => /^watching-\d{8}-\d{6}\.db$/.test(f)).sort().reverse(); } catch { /* 폴더가 없으면 백업도 없다 */ }
  const want = process.argv[2];
  if (!want) {
    if (!list.length) return console.log(`백업이 없습니다 (${DIR})`);
    console.log(`백업 폴더: ${DIR}\n`);
    for (const f of list) { const st = fs.statSync(path.join(DIR, f)); console.log(`  ${f}   ${when(st.mtimeMs)}   ${(st.size / 1048576).toFixed(1)} MB`); }
    return console.log('\n되돌리려면 수집 서버를 끄고: node collector/restore.js <파일 이름>   (가장 최근 것은 latest)');
  }
  const src = want === 'latest' ? list[0] && path.join(DIR, list[0]) : [path.resolve(want), path.join(DIR, path.basename(want))].find((f) => fs.existsSync(f));
  if (!src) stop(`그런 백업이 없습니다: ${want}\n  있는 백업을 보려면: node collector/restore.js`);
  if (path.resolve(src) === path.resolve(DB)) stop('지금 쓰는 기록 파일입니다. 백업 파일을 정해 주세요');

  // 1. 백업이 온전한지 먼저 본다. 깨진 것으로 바꾸면 둘 다 잃는다
  try {
    const b = new DatabaseSync(src, { readOnly: true });
    const ok = b.prepare('PRAGMA quick_check(1)').get(), has = b.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name IN ('settings', 'targets')").get().n;
    b.close();
    if (Object.values(ok)[0] !== 'ok' || !has) stop('이 백업은 깨졌거나 Watching 의 기록이 아닙니다. 아무것도 바꾸지 않았습니다');
  } catch (e) { stop(`이 백업을 읽을 수 없습니다 (${e.message}). 아무것도 바꾸지 않았습니다`); }

  // 2. 수집 서버가 꺼져 있어야 한다. 켜진 채 바꾸면 새 기록이 깨진다
  const on = '수집 서버가 켜져 있습니다. 먼저 끄고 다시 해 주세요. 아무것도 바꾸지 않았습니다';
  if (await used('127.0.0.1')) stop(on);
  if (fs.existsSync(DB)) {
    try { // 다른 프로그램이 열어 두었으면 이 줄에서 막힌다. 아직 옮겨 적지 않은 내용(-wal)도 여기서 본 파일로 합쳐진다
      const d = new DatabaseSync(DB); d.exec('PRAGMA busy_timeout = 500'); d.exec('PRAGMA journal_mode = DELETE'); d.close();
    } catch (e) { if (/lock|busy/i.test(e.message)) stop(on); /* 지금 파일이 깨진 경우: 되돌리려는 까닭이므로 그대로 남기고 간다 */ }
  }

  // 3. 새 파일을 옆에 다 만든 다음에 이름을 바꾼다. 도중에 디스크가 차도 지금 기록은 그대로다
  const tag = new Date(), at = `${tag.getFullYear()}${p2(tag.getMonth() + 1)}${p2(tag.getDate())}-${p2(tag.getHours())}${p2(tag.getMinutes())}${p2(tag.getSeconds())}`, tmp = `${DB}.restoring`;
  const keep = path.join(DATA_DIR, `before-restore-${at}.db`), moved = [];
  try {
    fs.copyFileSync(src, tmp);
    for (const x of ['', '-wal', '-shm']) if (fs.existsSync(DB + x)) { fs.renameSync(DB + x, keep + x); moved.push(x); }
    fs.renameSync(tmp, DB);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    for (const x of moved) try { if (!fs.existsSync(DB + x)) fs.renameSync(keep + x, DB + x); } catch { /* 아래에서 알린다 */ }
    stop(`되돌리지 못했습니다 (${e.message}). 지금 기록은 그대로입니다`);
  }
  // 4. 프로젝트 키. 키가 다르면 에이전트가 모두 거부된다
  const key = src.replace(/\.db$/, '.project.json');
  let note = '이 백업에는 프로젝트 키 파일이 없어, 지금 키를 그대로 씁니다.';
  if (fs.existsSync(key)) {
    const same = fs.existsSync(KEY_FILE) && fs.readFileSync(KEY_FILE, 'utf8') === fs.readFileSync(key, 'utf8');
    if (!same) { if (fs.existsSync(KEY_FILE)) fs.copyFileSync(KEY_FILE, path.join(DATA_DIR, `before-restore-${at}.project.json`)); fs.copyFileSync(key, KEY_FILE); }
    note = same ? '프로젝트 키는 지금과 같습니다.' : '프로젝트 키도 그때 것으로 되돌렸습니다.';
  }
  console.log(`✓ ${path.basename(src)} (${when(fs.statSync(src).mtimeMs)}) 로 되돌렸습니다. ${note}`);
  if (moved.length) console.log(`  조금 전까지 쓰던 기록은 ${keep} 에 남겨 두었습니다. 필요 없으면 직접 지우세요.`);
  console.log('  이제 수집 서버를 다시 켜세요.');
})();
