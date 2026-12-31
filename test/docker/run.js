// 도커 안에서 테스트를 돌린다. 이 이미지에는 필요한 것이 다 있으므로, 건너뛴 테스트가 하나라도 있으면 실패로 끝낸다.
//   인자가 없으면 전체, 있으면 그 파일만: docker compose -f docker-compose.test.yml run --rm test test/agent/mq.test.js
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const args = process.argv.slice(2);
const tap = path.join(os.tmpdir(), 'watching-test.tap');
const r = spawnSync(process.execPath, ['--test', '--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=tap', '--test-reporter-destination=' + tap, ...(args.length ? args : ['test/*/*.test.js'])], { stdio: 'inherit' });
const skipped = fs.existsSync(tap) ? fs.readFileSync(tap, 'utf8').split('\n').filter((l) => /^\s*ok \d+ .* # SKIP/.test(l)) : [];
if (skipped.length) console.error(`\n건너뛴 테스트가 ${skipped.length}개 있습니다. 도커 환경에 빠진 것이 있습니다:\n` + skipped.map((l) => l.trim()).join('\n'));
process.exit(r.status || (skipped.length ? 1 : 0));
