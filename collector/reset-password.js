// 비밀번호를 잊어 아무도 들어갈 수 없을 때: 수집 서버가 도는 컴퓨터에서 실행한다. 수집 서버를 끄지 않아도 된다.
//   node collector/reset-password.js            있는 계정을 보여 준다
//   node collector/reset-password.js <이름>     그 계정의 임시 비밀번호를 만든다 (2단계 인증도 꺼진다)
// 저장 폴더에 쓸 수 있는 사람만 할 수 있다. 저장 폴더를 WATCHING_DATA 로 바꿨으면 같은 값을 주고 실행한다.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
require('./core/private');
const { DATA_DIR, RESET_FILE } = require('./core/paths');
const { newCodes } = require('./http/totp');

const stop = (m) => { console.error(`✕ ${m}`); process.exit(1); };
const DB = path.join(DATA_DIR, 'watching.db');

(async () => {
  if (!fs.existsSync(DB)) stop(`저장 파일이 없습니다 (${DB}). 저장 폴더를 바꿨다면 WATCHING_DATA 로 알려 주세요`);
  let users = [];
  try {
    const db = new DatabaseSync(DB, { readOnly: true });
    const row = db.prepare("SELECT json FROM settings WHERE key = 'users'").get();
    db.close();
    users = row ? JSON.parse(row.json) : [];
  } catch (e) { stop(`저장 파일을 읽지 못했습니다 (${e.message}). 수집 서버를 돌리는 계정으로 실행하세요`); }
  if (!users.length) return console.log('아직 계정이 없습니다. 브라우저에서 대시보드를 열어 관리자 계정을 만드세요.');
  const want = process.argv[2];
  if (!want) {
    for (const u of users) console.log(`  ${u.name}   ${u.role === 'admin' ? '관리자' : '보기 전용'}`);
    return console.log('\n임시 비밀번호를 만들려면: node collector/reset-password.js <이름>');
  }
  const u = users.find((x) => x.name.toLowerCase() === want.toLowerCase());
  if (!u) stop(`그런 계정이 없습니다: ${want}\n  있는 계정: ${users.map((x) => x.name).join(', ')}`);

  const password = newCodes()[0], salt = crypto.randomBytes(16).toString('hex');
  const tmp = `${RESET_FILE}.${process.pid}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ name: u.name, salt, hash: crypto.scryptSync(password, salt, 32).toString('hex'), until: Date.now() + 24 * 3600000 }), { mode: 0o600 });
    // root 로 실행해도 수집 서버의 계정이 읽을 수 있게 주인을 맞춘다
    if (process.getuid && process.getuid() === 0) { const st = fs.statSync(DB); fs.chownSync(tmp, st.uid, st.gid); }
    fs.renameSync(tmp, RESET_FILE);
  } catch (e) { fs.rmSync(tmp, { force: true }); stop(`저장 폴더에 쓰지 못했습니다 (${e.message}). 수집 서버를 돌리는 계정으로 실행하세요`); }
  // 수집 서버가 켜져 있으면 2초 안에 가져간다
  for (let i = 0; i < 25 && fs.existsSync(RESET_FILE); i++) await new Promise((r) => setTimeout(r, 200));
  console.log(`${u.name} 계정의 임시 비밀번호: ${password}`);
  console.log(fs.existsSync(RESET_FILE) ? '수집 서버가 꺼져 있습니다. 켜면 바로 적용됩니다.' : '적용했습니다. 이 계정으로 열려 있던 로그인은 모두 끊겼습니다.');
  console.log('24시간 안에 로그인하면 새 비밀번호를 정하게 됩니다.');
})();
