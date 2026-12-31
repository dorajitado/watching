// 폴더와 파일의 위치. 코드가 어느 하위 폴더에 있든 저장 폴더와 프로젝트 키는 늘 collector/ 바로 아래에 둔다.
// 값을 정하기만 하고 파일은 만들지 않는다 (만드는 것은 config.js).
const path = require('node:path');

const COLLECTOR_DIR = path.join(__dirname, '..');
const ROOT = path.join(COLLECTOR_DIR, '..');
const AGENT_DIR = path.join(ROOT, 'agent');
const WEB_DIR = path.join(ROOT, 'web');
const DATA_DIR = process.env.WATCHING_DATA || path.join(COLLECTOR_DIR, 'data');
const KEY_FILE = process.env.WATCHING_PROJECT_FILE || path.join(COLLECTOR_DIR, 'project.json'); // 테스트는 임시 파일을 쓴다

const RESET_FILE = path.join(DATA_DIR, 'reset-password.json'); // reset-password.js 가 남기고 수집 서버가 가져간다
const SETUP_FILE = path.join(DATA_DIR, 'setup-code.json'); // 첫 관리자 계정을 다른 컴퓨터에서 만들 때 확인하는 코드

// 설치할 때 내려받는 이름(/install/<이름>) → agent 폴더 안의 자리.
// 이름은 이미 설치된 에이전트가 자동 업데이트에 쓰므로 바꾸지 않는다. 여기 없는 이름은 내주지 않는다.
const AGENT_FILES = {
  'install.sh': 'install/install.sh', 'install.ps1': 'install/install.ps1', 'attach.sh': 'install/attach.sh', 'attach.ps1': 'install/attach.ps1',
  'server-agent.js': 'server-agent.js', 'db-agent.js': 'db-agent.js', 'snmp-agent.js': 'snmp-agent.js',
  'tracer.js': 'node/tracer.js', 'auto.js': 'node/auto.js', 'methods.js': 'node/methods.js', 'reqinfo.js': 'node/reqinfo.js', 'mq.js': 'node/mq.js', 'vendor/acorn.js': 'node/vendor/acorn.js',
  'python/watching_agent.py': 'python/watching_agent.py', 'python/watching_run.py': 'python/watching_run.py', 'python/sitecustomize.py': 'python/auto/sitecustomize.py', // 받는 쪽에서 auto/ 폴더에 둔다
  'watching-agent.jar': 'java/watching-agent.jar',
};
const agentFile = (name) => (Object.hasOwn(AGENT_FILES, name) ? path.join(AGENT_DIR, AGENT_FILES[name]) : null);

module.exports = { COLLECTOR_DIR, AGENT_DIR, WEB_DIR, DATA_DIR, KEY_FILE, RESET_FILE, SETUP_FILE, agentFile };
