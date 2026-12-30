// 백업을 뜨는 별도 프로세스: 수집 서버를 멈추지 않고 저장 파일의 온전한 사본을 만든다.
//   node backup-worker.js <저장 파일> <사본을 둘 곳>
const { DatabaseSync } = require('node:sqlite');
const [src, dest] = process.argv.slice(2);
const db = new DatabaseSync(src, { readOnly: true });
db.exec('PRAGMA busy_timeout = 30000');
db.prepare('VACUUM INTO ?').run(dest); // 쓰는 중이어도 한 시점의 일관된 사본이 된다
db.close();
