// 비밀이 든 파일(프로젝트 키 · 저장 파일 · 백업 · 인증서 열쇠)을 이 프로그램을 돌리는 계정만 읽게 한다.
// 윈도우에는 이런 권한 표시가 없어 아무 일도 하지 않는다 (폴더의 권한을 그대로 따른다).
const fs = require('node:fs');
const path = require('node:path');

process.umask(0o077); // 앞으로 만드는 파일 · 폴더는 처음부터 나만 읽는다

const SECRET = /^(watching|before-restore).*\.db(-wal|-shm)?$|\.json$|\.key$/;
// 예전 버전이 누구나 읽게 만들어 둔 파일을 고친다. 비밀이 든 이름만 고르고 나머지는 건드리지 않는다.
function lock(file) {
  if (process.platform === 'win32') return;
  try { if (fs.lstatSync(file).isFile() && fs.statSync(file).mode & 0o077) fs.chmodSync(file, 0o600); } catch { /* 없거나, 다른 계정의 파일이면 그대로 둔다 */ }
}
function lockDir(dir) {
  let list = [];
  try { list = fs.readdirSync(dir); } catch { return; }
  for (const f of list) if (SECRET.test(f)) lock(path.join(dir, f));
}

module.exports = { lock, lockDir };
