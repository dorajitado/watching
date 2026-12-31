// 대상 추가: 종류 고르기 → 빈칸 두세 개 → 그대로 붙여 넣는 명령 → 연결됐는지 바로 보여 주기.
// 명령에는 손으로 고칠 자리가 남지 않게 한다: 주소 · 키 · 이름은 위의 칸에서 채워 넣는다.
// 미들웨어 제품(주소만 넣는 것)은 mw-view.js 가 그린다.
(() => {
  const KINDS = [
    ['server', '서버', 'CPU · 메모리 · 디스크 · 프로세스', '명령 한 줄', '리눅스 윈도우 linux windows ubuntu centos 우분투 pc 호스트 gpu'],
    ['app', '애플리케이션', '요청별 응답시간 · SQL · 에러', '명령 두 줄 · 코드 수정 없음', 'java 자바 spring boot 스프링 jsp tomcat 톰캣 was node nodejs 노드 express nest python 파이썬 flask django fastapi gunicorn apm jar 앱'],
    ['db', '데이터베이스', '접속 수 · 락 · 느린 쿼리', 'DB 에 설치할 것 없음', 'postgresql postgres mysql mariadb oracle 오라클 mssql ms-sql sqlserver sql server 디비 db sql'],
    ['url', 'URL · 포트', '사이트가 열리는지 · 포트가 열려 있는지', '주소만 입력', 'tcp port 포트 열림 접속 메일 smtp ftp ssh 웹사이트 홈페이지 http https 사이트 인증서 핑'],
    ['web', '브라우저', '방문자가 겪는 로딩 속도 · 화면 에러', '스크립트 한 줄', '프론트 프론트엔드 웹페이지 rum 자바스크립트 react vue 방문자'],
    ['job', '정기 작업', '백업 · 배치가 제때 끝났는지', '명령 한 줄', 'cron 크론 백업 backup 배치 batch 정산 스케줄 schedule 작업 스케줄러'],
    ['net', '네트워크 장비', '스위치 · 라우터의 포트와 통신량', '장비에 설치할 것 없음', 'snmp 스위치 라우터 방화벽 공유기 cisco'],
    ['game', '게임', '프레임 · 끊김 위치', 'Unity 프로젝트', 'unity 유니티'],
  ];
  const LOCAL = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;
  const BAD_NAME = /[\s"'`$\\<>%&|^!()=;,]/;
  const password = () => { const a = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'; for (;;) { const p = [...crypto.getRandomValues(new Uint32Array(20))].map((n) => a[n % a.length]).join(''); if (/[a-z]/.test(p) && /[A-Z]/.test(p) && /\d/.test(p)) return p; } }; // 소문자 · 대문자 · 숫자가 모두 있어야 받는 DB 가 있다 (SQL Server)
  let S = null; // 지금 안내하고 있는 것
  const P = () => project || { port: 7700, key: '', external: false, addrs: [], attach: 1 };

  // ---------- 수집 서버 주소 ----------
  const scheme = () => (P().tls ? 'https' : 'http');
  function addrOf(place) {
    const p = P();
    if (place === 'docker') return `${scheme()}://host.docker.internal:${p.port}`;
    if (place === 'here') return `${scheme()}://127.0.0.1:${p.port}`;
    if (p.publicUrl) return p.publicUrl.replace(/\/+$/, '');
    if (!LOCAL.test(location.hostname)) return location.origin;
    const lan = (p.addrs || [])[0];
    return `${scheme()}://${lan ? lan.address : '127.0.0.1'}:${p.port}`;
  }
  // 미들웨어 준비 안내의 빈칸도 같은 주소로 채운다
  window.collectorAddr = () => addrOf('other');
  // 다른 서버가 부를 주소: 수집 서버가 이 PC 안에서 온 것만 받는 상태면 닿지 않으므로 이 PC 의 주소를 준다
  window.signalAddr = (place) => ({ url: addrOf(place || (P().external ? 'other' : 'here')), external: !!P().external });

  // ---------- 시작 ----------
  window.openAdd = (kind, sample) => {
    const p = P();
    S = {
      kind, place: 'here', os: (p.platform ? p.platform === 'win32' : /Windows/.test(navigator.userAgent)) ? 'win' : 'unix', addr: '', name: '', named: false, cmd: '', sample: sample || 'java',
      auto: false, bg: true, db: { type: 'pg', host: '127.0.0.1', port: '', base: '', pw: password() }, dnet: '', net: { host: '', comm: 'public' },
      opened: Date.now(), was: new Set([...D.targets.values()].filter((t) => t.kind === kind && alive(t)).map((t) => t.name)), found: '', rejected: null,
    };
    if (!LOCAL.test(location.hostname) || kind === 'web') S.place = 'other';
    S.addr = addrOf(S.place);
    draw();
    document.querySelector('.body').scrollTop = 0;
  };
  window.closeAdd = () => { S = null; if ($('addGuide')) { $('addGuide').hidden = true; $('addGuide').innerHTML = ''; } };

  window.renderAdd = () => {
    if (!showing('add')) return;
    if (!S && window.renderCatalog) window.renderCatalog(); // 미들웨어 제품 목록 (mw-view.js)
  };

  // 기본 종류 카드. 찾는 말(java, 톰캣, 스위치 …)로도 걸린다.
  window.baseCards = (q) => KINDS.filter(([, n, d, , words]) => !q || `${n} ${d} ${words}`.toLowerCase().includes(q))
    .map(([k, n, d, how]) => `<button type="button" data-add="${k}"><b>${esc(n)}</b><span>${esc(d)}</span><em class="how easy">${esc(how)}</em></button>`).join('');
  $('addKinds').addEventListener('click', (e) => { const b = e.target.closest('button[data-add]'); if (b) window.openAdd(b.dataset.add, sampleOf($('addQ').value)); });
  const sampleOf = (q) => (/python|파이썬|flask|django|fastapi|gunicorn/i.test(q) ? 'python' : /node|노드|express|nest/i.test(q) ? 'node' : /tomcat|톰캣|jsp|was/i.test(q) ? 'tomcat' : 'java');

  // ====================================================================
  // 부품
  // ====================================================================
  const seg = (key, now, list) => `<span class="seg" role="group">${list.map(([v, n]) => `<button type="button" data-set="${key}" data-v="${v}" aria-pressed="${v === now}">${esc(n)}</button>`).join('')}</span>`;
  const code = (id, label) => `<div class="code"><pre data-code="${id}"></pre><button class="btn" type="button" data-copy="${id}" aria-label="${esc(label || '명령')} 복사">복사</button></div>`;
  const field = (label, key, value, attr = '', note = '') => `<label>${esc(label)}${note ? ` <span class="note">${note}</span>` : ''}<input class="inp" data-in="${key}" value="${esc(value)}" ${attr} spellcheck="false" autocomplete="off"></label>`;
  const step = (n, title, body, note = '') => `<div class="stp"><b>${n}. ${title}</b>${note ? ` <span class="note">${note}</span>` : ''}${body}</div>`;
  const more = (title, body) => `<details class="more"><summary>${title}</summary><div>${body}</div></details>`;
  const head = (title, note) => `<div class="quick"><button class="btn" type="button" data-back>← 다른 것 고르기</button></div><h2 style="margin-top:12px">${title}</h2><p class="note" style="margin-top:-4px">${note}</p>`;
  const osSeg = () => seg('os', S.os, [['win', '윈도우'], ['unix', '리눅스 · macOS']]);
  const where = (n, title, docker) => step(n, title,
    `<div class="quick">${seg('place', S.place, [['here', '수집 서버와 같은 PC'], ['other', '다른 서버'], ...(docker ? [['docker', '도커 컨테이너 안']] : [])])}${S.place === 'docker' ? '' : osSeg()}</div><div class="two">${field('수집 서버 주소', 'addr', S.addr, 'class="inp mono"', '명령에 자동으로 들어갑니다')}</div><div id="addWarn"></div>`);
  const waitBox = (n) => step(n, '연결 확인', '<div id="addWait" class="wait" role="status"></div>', '이 화면을 켜 둔 채로 명령을 실행하세요');

  // ====================================================================
  // 명령 만들기
  // ====================================================================
  const q1 = (v) => `'${String(v).replace(/'/g, "''")}'`; // PowerShell 작은따옴표
  const unix = () => S.place === 'docker' || S.os === 'unix';
  // 수집 서버에서 스크립트를 받아 바로 실행한다. 자체 서명 인증서면 먼저 인증서를 받아 이 화면의 확인값과 대조한다.
  function fetchSh(file, args, sudo) {
    const p = P(), sh = `${sudo ? 'sudo ' : ''}sh -s -- ${args}`;
    return p.tls && p.selfSigned
      ? `curl -fsSLk ${S.addr}/install/ca.crt -o /tmp/watching-ca.pem && echo "${p.caSha256}  /tmp/watching-ca.pem" | sha256sum -c - && curl -fsSL --cacert /tmp/watching-ca.pem -H "x-watching-key: ${p.key}" ${S.addr}/${file} | ${sh} --ca /tmp/watching-ca.pem`
      : `curl -fsSL -H "x-watching-key: ${p.key}" ${S.addr}/${file} | ${sh}`;
  }
  const fetchPs = (file, args) => `& ([scriptblock]::Create((iwr ${S.addr}/${file} -Headers @{'x-watching-key'=${q1(P().key)}} -UseBasicParsing).Content)) ${args}`;
  // 파일 하나 받기
  const getFile = (file) => (unix() ? `curl -fsSL -H "x-watching-key: ${P().key}" ${S.addr}/install/${file} -o ${file}` : `iwr ${S.addr}/install/${file} -Headers @{'x-watching-key'=${q1(P().key)}} -UseBasicParsing -OutFile ${file}`);
  // 환경 변수를 주고 실행하기
  function withEnv(vars, script, log) {
    if (unix()) {
      const env = Object.entries(vars).map(([k, v]) => `${k}='${String(v).replace(/'/g, "'\\''")}'`).join(' \\\n  ');
      return S.bg ? `${env} \\\n  nohup node ${script} > ${log} 2>&1 &` : `${env} \\\n  node ${script}`;
    }
    const env = Object.entries(vars).map(([k, v]) => `$env:${k}=${q1(v)}`).join('; ');
    return S.bg ? `${env}; Start-Process node ${script} -WindowStyle Hidden -RedirectStandardOutput ${log} -RedirectStandardError ${log}.err` : `${env}; node ${script}`;
  }

  const SAMPLES = {
    java: ['Java · Spring', 'java -jar app.jar', 'java -jar app.jar'],
    node: ['Node.js', 'npm start', 'npm start'],
    python: ['Python', 'python app.py', 'gunicorn app:app'],
    tomcat: ['Tomcat', 'bin\\catalina.bat run', 'bin/catalina.sh run'],
  };
  const sampleCmd = () => SAMPLES[S.sample][unix() ? 2 : 1];
  // 실행 명령에서 이름 짐작하기: java -jar target/otmm-search.jar → otmm-search
  function guess(cmd) {
    const base = (s) => s.replace(/["']/g, '').replace(/.*[\\/]/, '');
    let m = /-jar\s+("[^"]+"|\S+)/.exec(cmd);
    if (m) return base(m[1]).replace(/\.(jar|war)$/i, '').replace(/[-_.]v?\d[\w.]*(-SNAPSHOT|-RELEASE)?$/i, '');
    if (/catalina|tomcat/i.test(cmd)) return 'tomcat';
    m = /\b([\w-]+)(?:\.[\w.]+)?:\w+/.exec(cmd);
    if (m && /gunicorn|uvicorn|hypercorn|waitress/.test(cmd)) return m[1];
    m = /\b(?:node|python3?|py)\s+(?:-\S+\s+)*("[^"]+"|\S+\.(?:[cm]?js|py))/.exec(cmd);
    if (m) return base(m[1]).replace(/\.\w+$/, '');
    return '';
  }
  const DULL = new Set(['', 'app', 'index', 'server', 'main', 'manage', 'wsgi', 'asgi']);
  const appName = () => (S.name || (DULL.has(guess(S.cmd)) ? 'my-app' : guess(S.cmd))).trim();

  const DB = {
    pg: { name: 'PostgreSQL', scheme: 'postgres', port: 5432, pkg: 'pg', ver: 8, base: 'postgres', tail: '',
      sql: (pw) => `CREATE USER watching PASSWORD '${pw}';\nGRANT pg_monitor TO watching;` },
    mysql: { name: 'MySQL', scheme: 'mysql', port: 3306, pkg: 'mysql2', ver: 3, base: '', tail: `?ssl=${encodeURIComponent('{"rejectUnauthorized":false}')}`,
      sql: (pw) => `CREATE USER 'watching'@'%' IDENTIFIED BY '${pw}';\nGRANT PROCESS, REFERENCES, REPLICATION CLIENT ON *.* TO 'watching'@'%';\nGRANT SELECT ON sys.* TO 'watching'@'%';\nGRANT SELECT ON performance_schema.* TO 'watching'@'%';` },
    maria: { name: 'MariaDB', scheme: 'mysql', port: 3306, pkg: 'mysql2', ver: 3, base: '', tail: '',
      sql: (pw) => `CREATE USER 'watching'@'%' IDENTIFIED BY '${pw}';\nGRANT PROCESS, REFERENCES ON *.* TO 'watching'@'%';\nGRANT SELECT ON performance_schema.* TO 'watching'@'%';` },
    oracle: { name: 'Oracle', scheme: 'oracle', port: 1521, pkg: 'oracledb', ver: 6, base: 'ORCLPDB1', tail: '', baseName: '서비스 이름',
      note: '12.1 이상을 지원합니다. PDB 를 쓰면 지켜볼 PDB 의 서비스 이름을 적고, 2번 SQL 도 그 PDB 안에서 실행하세요. RAC 는 인스턴스마다 하나씩 더합니다.',
      sql: (pw) => `CREATE USER watching IDENTIFIED BY "${pw}";\nGRANT CREATE SESSION, SELECT_CATALOG_ROLE TO watching;` },
    mssql: { name: 'SQL Server', scheme: 'mssql', port: 1433, pkg: 'tedious', ver: 19, base: '', tail: '?trustServerCertificate=true',
      note: '2014 이상을 지원합니다. SQL Server 인증(계정과 비밀번호로 로그인)이 켜져 있어야 합니다.',
      sql: (pw) => `CREATE LOGIN watching WITH PASSWORD = '${pw}';\nGRANT VIEW SERVER STATE, VIEW ANY DEFINITION, CONNECT ANY DATABASE TO watching;` },
  };

  // 컨테이너 안에서 127.0.0.1 은 그 컨테이너 자신이다. 이 PC 를 뜻한 것이면 도커가 정한 PC 의 이름으로 바꾼다
  const reach = (host) => (S.place === 'docker' && LOCAL.test(host) ? 'host.docker.internal' : host);
  // DB · 네트워크 장비를 지켜보는 프로그램을 컨테이너 하나로 띄운다. PowerShell · sh · Git Bash 에 그대로 붙여 넣을 수 있게, 안쪽 명령에는 따옴표를 쓰지 않고 /로 시작하는 경로도 적지 않는다 (Git Bash 가 윈도우 경로로 바꾼다)
  const boxName = (role) => `watching-${role}-${expected()}`.replace(/[^\w.-]/g, '-');
  function dockerRun(role, what, pkg) {
    const p = P(), file = `${role}-agent.js`, env = { WATCHING_URL: S.addr, WATCHING_KEY: p.key, [role === 'db' ? 'WATCHING_DBS' : 'WATCHING_SNMP']: what };
    let get = `wget -q --header x-watching-key:$WATCHING_KEY -O ${file} $WATCHING_URL/install/${file}`;
    if (p.tls && p.selfSigned) {
      env.WATCHING_CA = 'ca.pem';
      get = `apk add -q curl && curl -fsSLk $WATCHING_URL/install/ca.crt -o ca.pem && echo ${p.caSha256}\\ \\ ca.pem | sha256sum -c - && curl -fsSL --cacert ca.pem -H x-watching-key:$WATCHING_KEY $WATCHING_URL/install/${file} -o ${file}`;
    }
    return `docker run -d --restart unless-stopped --name ${boxName(role)} --add-host host.docker.internal:host-gateway${S.dnet.trim() ? ` --network ${S.dnet.trim()}` : ''} ${Object.entries(env).map(([k, v]) => `-e '${k}=${v}'`).join(' ')} node:22-alpine sh -c 'cd && ${pkg ? `{ test -d node_modules/${pkg.split('@')[0]} || npm install --silent ${pkg}; } && ` : ''}${get} && exec node ${file}'`;
  }
  // DB · 네트워크 장비를 지켜보는 프로그램: 재부팅해도 저절로 켜지게 서비스로 설치한다. 나중에 같은 PC 에서 다시 실행하면 목록에 더해진다
  const monitor = (role, what, pkg) => (S.place === 'docker' ? { install: dockerRun(role, what, pkg), log: `docker logs ${boxName(role)}`, del: `docker rm -f ${boxName(role)}` } : {
    install: unix()
      ? fetchSh('install.sh', `--key ${P().key} --install-node --${role} '${what}'`, true)
      : fetchPs('install.ps1', `-Key ${q1(P().key)} -InstallNode -${role === 'db' ? 'Db' : 'Snmp'} ${q1(what)}`),
    drop: unix()
      ? fetchSh('install.sh', `--key ${P().key} --role ${role} --remove '${what.split('=')[0]}'`, true)
      : fetchPs('install.ps1', `-Key ${q1(P().key)} -Role ${role} -Remove ${q1(what.split('=')[0])}`),
    del: unix() ? fetchSh('install.sh', `--role ${role} --uninstall`, true) : fetchPs('install.ps1', `-Role ${role} -Uninstall`),
  });
  const CODES = {
    server: () => ({
      run: unix()
        ? fetchSh('install.sh', `--key ${P().key} --install-node${S.name ? ` --name '${S.name}'` : ''}${S.auto ? ' --auto-update' : ''}`, S.place !== 'docker')
        : fetchPs('install.ps1', `-Key ${q1(P().key)} -InstallNode${S.name ? ` -Name ${q1(S.name)}` : ''}${S.auto ? ' -AutoUpdate' : ''}`),
      del: unix() ? fetchSh('install.sh', '--uninstall', S.place !== 'docker') : fetchPs('install.ps1', '-Uninstall'),
    }),
    app: () => {
      const n = appName(), cmd = S.cmd.trim() || sampleCmd(), args = `| sh -s -- --name '${n}'`, head = `{'x-watching-key': '${P().key}'}`;
      const viaPy = `python3 -c "import urllib.request as u; print(u.urlopen(u.Request('${S.addr}/attach.sh', headers=${head})).read().decode())" ${args}`;
      const viaNode = `node -e "fetch('${S.addr}/attach.sh', {headers: ${head}}).then(async r => r.ok ? process.stdout.write(await r.text()) : console.error('HTTP ' + r.status))" ${args}`;
      // 가벼운 도커 이미지에는 curl 이 없다. 그 언어의 실행 파일은 반드시 있으므로 그것으로 받는다.
      const slim = S.place === 'docker' && !P().selfSigned ? { python: viaPy, node: viaNode }[S.sample] : '';
      return {
        prep: !unix() ? fetchPs('attach.ps1', `-Name ${q1(n)}`) : slim || fetchSh('attach.sh', `--name '${n}'`),
        run: `${unix() ? './watching/run' : '.\\watching\\run'} ${cmd}`,
        wget: `wget -qO- --header="x-watching-key: ${P().key}" ${S.addr}/attach.sh ${args}`,
        node: viaNode,
        py: viaPy,
        was: unix() ? '. /설치한폴더/watching/env.sh' : 'call "C:\\설치한폴더\\watching\\env.cmd"',
        unit: `ExecStart=/설치한폴더/watching/run /usr/bin/${cmd.replace(/^\.?\//, '')}`,
        docker: `RUN ${({ python: P().selfSigned ? '' : viaPy, node: P().selfSigned ? '' : viaNode }[S.sample] || `curl -fsSL -H "x-watching-key: ${P().key}" ${S.addr}/attach.sh ${args}`)} --dir /opt/watching --shared && test -x /opt/watching/run\nCMD ["/opt/watching/run", ${cmd.split(/\s+/).map((x) => JSON.stringify(x)).join(', ')}]`,
        tracer: `const { createTracer } = require('./watching/tracer');\nconst tracer = createTracer({ agent: '${n}', collector: '${S.addr}', key: '${P().key}' });\n\nawait tracer.transaction('GET /orders', async () => {\n  await tracer.sql('주문DB', 'SELECT * FROM orders WHERE user_id = ?', () => db.query(...));\n  await tracer.api('결제API', 'POST /v1/payments', () => fetch(...));\n});`,
      };
    },
    db: () => {
      const t = DB[S.db.type], base = S.db.base.trim() || t.base, name = S.name || dbName();
      const url = `${name}=${t.scheme}://watching:${encodeURIComponent(S.db.pw)}@${reach(S.db.host.trim() || '127.0.0.1')}:${S.db.port.trim() || t.port}/${base}${t.tail}`;
      return {
        sql: t.sql(S.db.pw),
        ...monitor('db', url, `${t.pkg}@${t.ver}`),
        prep: unix()
          ? `mkdir -p watching-db && cd watching-db\n${getFile('db-agent.js')}\nnpm install --prefix . ${t.pkg}@${t.ver}`
          : `mkdir watching-db -Force | Out-Null; cd watching-db\n${getFile('db-agent.js')}\nnpm.cmd install --prefix . ${t.pkg}@${t.ver}`,
        run: withEnv({ WATCHING_URL: S.addr, WATCHING_KEY: P().key, WATCHING_DBS: url }, 'db-agent.js', 'db-agent.log'),
      };
    },
    net: () => ({
      ...monitor('snmp', `${S.name || netName()}=${S.net.host.trim() || '192.168.0.1'}@${S.net.comm.trim() || 'public'}`),
      prep: getFile('snmp-agent.js'),
      run: withEnv({ WATCHING_URL: S.addr, WATCHING_KEY: P().key, WATCHING_SNMP: `${S.name || netName()}=${S.net.host.trim() || '192.168.0.1'}@${S.net.comm.trim() || 'public'}` }, 'snmp-agent.js', 'snmp-agent.log'),
    }),
    web: () => ({ tag: `<script src="${S.addr}/browser.js" data-app="${S.name || 'my-site'}" data-key="${P().browserKey || ''}"></script>` }),
  };
  // 이미 쓰고 있는 이름은 건너뛴다: postgres-1 이 있으면 postgres-2
  const free = (base) => { let i = 1; while (S.was.has(`${base}-${i}`)) i++; return `${base}-${i}`; };
  const dbName = () => free({ pg: 'postgres', mysql: 'mysql', maria: 'mariadb', oracle: 'oracle', mssql: 'mssql' }[S.db.type]);
  const netName = () => free('switch');
  const expected = () => (S.kind === 'app' ? appName() : S.kind === 'db' ? S.name || dbName() : S.kind === 'net' ? S.name || netName() : S.kind === 'web' ? S.name || 'my-site' : S.name);

  // ====================================================================
  // 안내 화면
  // ====================================================================
  const FIX_NODE = `<table class="rules fix"><tbody>
        <tr><td>node · npm 을 찾을 수 없습니다</td><td><span class="mono">https://nodejs.org</span> 에서 Node.js 를 설치한 뒤 창을 새로 열고 다시 실행하세요.</td></tr>
        <tr><td>아무 반응이 없음</td><td>실행한 폴더의 <span class="mono">.log</span> 파일에 이유가 적혀 있습니다.</td></tr>`;
  // 설치 단계 · 설치하지 않고 돌려 보기 · 지우기 (DB 와 네트워크 장비가 같이 쓴다)
  const installStep = (n) => (S.place === 'docker' ? step(n, '도커가 있는 PC 의 터미널에 붙여 넣기', code('install') + `<div class="two">${field('도커 네트워크', 'dnet', S.dnet, 'class="inp mono"', '선택 · 지켜볼 것도 컨테이너면 그 컨테이너의 네트워크 이름을 넣고, 1번 주소에는 컨테이너 이름을 적으세요')}</div><span class="note">컨테이너가 하나 뜨고, 도커가 켜질 때 저절로 다시 켜집니다. PowerShell 과 리눅스 터미널에서 똑같이 씁니다.</span>`) : step(n, S.os === 'win' ? '관리자 권한 PowerShell 에 붙여 넣기' : '그 PC 의 터미널에 붙여 넣기', code('install') + '<span class="note">재부팅해도 저절로 다시 켜집니다. Node.js 가 없으면 설치 폴더 안에 받아서 씁니다.</span>', S.os === 'win' ? '시작 메뉴에서 PowerShell 을 오른쪽 클릭 → 관리자 권한으로 실행' : ''));
  const tryBox = (what) => (S.place === 'docker' ? more('안 될 때 · 지우는 방법', `<p>무엇 때문에 안 되는지 보기:</p>${code('log')}<p>지우기 (주소나 이름을 바꿔 다시 띄울 때도 먼저 지웁니다):</p>${code('del')}`) : more('설치하지 않고 잠깐 돌려 보기', `<p>관리자 권한이 없을 때 씁니다. 그 PC 에 Node.js 18 이상이 있어야 하고, PC 를 다시 켜면 멈춥니다.</p>${code('prep')}${code('run')}${bgBox()}`) +
    more('지우는 방법', `<p>설치한 PC 에서 실행합니다. 이 ${what}만 빼기:</p>${code('drop')}<p>프로그램까지 모두 지우기:</p>${code('del')}`));
  const bgBox = () => `<label class="ck"><input type="checkbox" data-ck="bg"${S.bg ? ' checked' : ''}><span>창을 닫아도 계속 돌게 하기</span><span class="note">서버를 다시 켜면 이 명령을 한 번 더 실행해야 합니다</span></label>`;
  const VIEWS = {
    server: () => head('서버 연결', 'CPU · 메모리 · 디스크 · 네트워크 · 프로세스를 봅니다. 재부팅해도 저절로 다시 켜집니다.') +
      where(1, '어느 서버를 지켜볼까요?', true) +
      step(2, '이름', `<div class="two">${field('화면에 나올 이름', 'name', S.name, 'placeholder="비워 두면 그 서버의 이름을 씁니다" maxlength="60"', '선택')}</div>`) +
      step(3, S.place === 'docker' ? '컨테이너 안에서 root 로 실행하기' : S.os === 'win' ? '관리자 권한 PowerShell 에 붙여 넣기' : '그 서버의 터미널에 붙여 넣기', code('run') +
        (S.place === 'docker' ? '<div class="note">이 컨테이너 하나를 서버처럼 봅니다. 컨테이너를 다시 켜면 이 명령을 한 번 더 실행해야 하므로, 계속 볼 것이면 시작 명령에 넣으세요. 컨테이너를 돌리는 PC 를 보려면 위에서 그 PC 를 고르고, 여러 컨테이너를 한꺼번에 보려면 목록의 "Docker 컨테이너"를 쓰세요.</div>' : '') +
        `<label class="ck"><input type="checkbox" data-ck="auto"${S.auto ? ' checked' : ''}><span>새 버전이 나오면 스스로 교체하기</span></label>`, S.os === 'win' ? '시작 메뉴에서 PowerShell 을 오른쪽 클릭 → 관리자 권한으로 실행' : '') +
      waitBox(4) +
      more('잘 안 될 때', `<table class="rules fix"><tbody>
        <tr><td>curl: command not found</td><td><span class="mono">apt-get install -y curl</span> (또는 <span class="mono">yum install -y curl</span>) 후 다시 실행하세요.</td></tr>
        <tr><td>sudo: command not found</td><td>이미 관리자(root)로 들어와 있는 것입니다. 명령에서 <span class="mono">sudo</span> 만 지우세요.</td></tr>
        <tr><td>nodejs.org 에 연결할 수 없습니다</td><td>바깥 인터넷이 막힌 서버입니다. Node.js 20 이상을 직접 설치한 뒤 다시 실행하면 그것을 씁니다.</td></tr>
        <tr><td>연결 거부 · 시간 초과</td><td>수집 서버 PC 의 방화벽에서 ${P().port} 포트가 열려 있는지 확인하세요.</td></tr></tbody></table>`) +
      more('지우는 방법', `<p>같은 서버에서 실행하면 에이전트와 자동 시작 등록이 지워집니다.</p>${code('del')}`),
    app: () => head('애플리케이션 연결', '코드는 고치지 않습니다. Java 11 이상(Spring · Tomcat · JSP) · Node.js 18 이상 · Python 3.8 이상(Flask · Django · FastAPI)') +
      where(1, '애플리케이션이 어디에서 실행되나요?', true) +
      step(2, '지금 어떻게 실행하고 있나요?', `<div class="quick" style="margin-top:6px">${Object.entries(SAMPLES).map(([k, v]) => `<button class="chip" type="button" data-set="sample" data-v="${k}" aria-pressed="${k === S.sample}">${esc(v[0])}</button>`).join('')}</div>
        <div class="two">${field('평소 실행 명령', 'cmd', S.cmd, `class="inp mono" placeholder="${esc(sampleCmd())}"`, '그대로 붙여 넣으세요')}${field('화면에 나올 이름', 'name', S.name, `placeholder="${esc(appName())}" maxlength="60"`, '비워 두면 회색 글자를 씁니다')}</div>`) +
      (P().attach ? step(3, '준비', code('prep'), `한 번만 · 애플리케이션 폴더에서 · ${unix() ? '터미널' : 'PowerShell'}`) : step(3, '준비', '<div class="lim">지금 켜져 있는 수집 서버가 이전 버전이라 이 명령을 아직 쓸 수 없습니다. 수집 서버를 한 번 껐다 켠 뒤 이 화면을 새로 고치세요.</div>')) +
      step(4, '앞에 run 을 붙여 다시 켜기', code('run'), '준비 명령이 만든 watching 폴더의 도우미입니다') +
      waitBox(5) +
      more('Tomcat 서비스 · systemd · Dockerfile 처럼 실행 명령을 직접 치지 않을 때', `
        <p><b>Tomcat · JBoss(WildFly)</b> — 아래 파일에 이 한 줄을 넣고 다시 켭니다. 폴더 경로는 준비 명령이 끝날 때 알려 줍니다.<br>Tomcat: <span class="mono">${unix() ? 'bin/setenv.sh' : 'bin\\setenv.bat'}</span> (없으면 만듭니다) · JBoss: <span class="mono">${unix() ? 'bin/standalone.conf' : 'bin\\standalone.conf.bat'}</span> 맨 아래</p>${code('was')}
        <p><b>systemd 서비스</b> — 서비스 파일의 <span class="mono">ExecStart</span> 앞에 run 의 전체 경로를 붙입니다. 준비 명령은 그 서비스를 돌리는 계정(<span class="mono">User=</span>)으로 실행하세요.</p>${code('unit')}
        <p><b>Dockerfile</b> — 이미지를 만들 때 함께 넣습니다. <span class="mono">USER</span> 줄이 있으면 그보다 위에 두세요. 키가 이미지 안에 남으므로 공개 저장소에는 올리지 마세요.</p>${code('docker')}`) +
      more('잘 안 될 때', `<table class="rules fix"><tbody>
        <tr><td>curl: command not found</td><td>아래에서 되는 것을 쓰세요.${code('wget')}${code('py')}${code('node')}</td></tr>
        <tr><td>로그에 [watching] 이 아예 없음</td><td>앞에 run 을 붙이지 않고 켰거나, 다른 방식(서비스)으로 켜진 것입니다. 바로 위 항목을 보세요.</td></tr>
        <tr><td>수집 서버에 닿지 않습니다</td><td>1번의 주소가 맞는지, 수집 서버 PC 의 방화벽에서 ${P().port} 포트가 열려 있는지 확인하세요.</td></tr>
        <tr><td>프로젝트 키를 거부했습니다</td><td>3번 명령을 이 화면에서 다시 복사해 실행하세요.</td></tr>
        <tr><td>Java 8 로 실행되고 있습니다</td><td>모니터링에는 Java 11 이상이 필요합니다. 애플리케이션은 평소처럼 돌아갑니다.</td></tr></tbody></table>`) +
      more('더 자세히: 자동으로 잡히지 않는 구간을 코드에서 직접 표시하기 (Node.js)', code('tracer')) +
      more('떼어 내는 방법', '<p>실행 명령에서 <span class="mono">run</span> 을 빼고 다시 켠 뒤 <span class="mono">watching</span> 폴더를 지우면 됩니다. 애플리케이션 파일은 바뀐 것이 없습니다.</p>'),
    db: () => head('데이터베이스 연결', 'DB 에 접속할 수 있는 PC 한 곳에서 작은 프로그램을 돌립니다. <b>DB 서버에 설치할 것은 없습니다.</b>') +
      step(1, '어떤 DB 인가요?', `<div class="quick" style="margin-top:6px">${seg('dbtype', S.db.type, Object.entries(DB).map(([k, v]) => [k, v.name]))}</div>
        <div class="two">${field('DB 주소', 'db.host', S.db.host, 'class="inp mono" placeholder="127.0.0.1"')}${field('포트', 'db.port', S.db.port, `class="inp mono" inputmode="numeric" placeholder="${DB[S.db.type].port}"`)}
        ${field(DB[S.db.type].baseName || 'DB 이름', 'db.base', S.db.base, `class="inp mono" placeholder="${DB[S.db.type].base || '비워 두면 모든 DB'}"`)}${field('화면에 나올 이름', 'name', S.name, `placeholder="${dbName()}" maxlength="60"`, '비워 두면 회색 글자를 씁니다')}</div>${DB[S.db.type].note ? `<span class="note">${DB[S.db.type].note}</span>` : ''}`) +
      step(2, '모니터링 전용 계정 만들기', `${code('sql', 'SQL')}<div class="two">${field('비밀번호', 'db.pw', S.db.pw, 'class="inp mono"', '방금 만든 무작위 값입니다. 이미 계정이 있으면 그 비밀번호로 바꾸세요')}</div>`, 'DB 관리자 계정으로 실행합니다. 테이블의 내용은 읽지 못합니다') +
      where(3, '프로그램을 어디에서 돌릴까요?', true) +
      installStep(4) +
      waitBox(5) +
      tryBox('DB') +
      more('잘 안 될 때', FIX_NODE + `<tr><td>계정 이름이나 비밀번호가 맞지 않습니다</td><td>2번 SQL 을 실행했는지, 그 비밀번호가 4번 명령의 것과 같은지 확인하세요.</td></tr>
        <tr><td>DB 가 접속을 받지 않습니다</td><td>DB 주소와 포트를 확인하세요. DB 가 다른 서버에 있으면 그 서버의 방화벽과 접속 허용 설정(PostgreSQL <span class="mono">pg_hba.conf</span>, MySQL <span class="mono">bind-address</span>, SQL Server 구성 관리자의 <span class="mono">TCP/IP</span>)도 확인합니다.</td></tr>${S.db.type === 'oracle' ? '<tr><td>그런 서비스 이름이 없습니다</td><td>DB 에서 <span class="mono">SELECT name FROM v$services;</span> 로 이름을 확인하세요. SID 로만 붙는 DB 는 접속 주소의 서비스 이름을 비우고 끝에 <span class="mono">?sid=이름</span> 을 붙입니다.</td></tr><tr><td>비밀번호 기한이 지났습니다</td><td>Oracle 은 보통 180일마다 비밀번호를 바꾸게 합니다. 모니터링 계정은 기한이 없는 프로파일에 넣어 두세요.</td></tr>' : S.db.type === 'mssql' ? '<tr><td>이름 있는 인스턴스</td><td><span class="mono">서버\\SQLEXPRESS</span> 처럼 쓰는 DB 는 그 인스턴스의 포트를 적거나, 접속 주소 끝에 <span class="mono">&amp;instanceName=SQLEXPRESS</span> 를 붙입니다.</td></tr>' : ''}</tbody></table>`) +
      more('더 자세히: 실행 계획 · 쿼리 취소 권한', `<p><b>실행 계획</b>을 보려면 PostgreSQL · MySQL 은 그 계정이 해당 테이블을 읽을 수 있어야 합니다. Oracle · SQL Server 는 DB 가 보관한 계획을 꺼내므로 더 줄 권한이 없습니다. <b>쿼리 취소 · 세션 끊기</b>는 PostgreSQL <span class="mono">pg_signal_backend</span>, MySQL <span class="mono">CONNECTION_ADMIN</span>, Oracle <span class="mono">ALTER SYSTEM</span>, SQL Server <span class="mono">ALTER ANY CONNECTION</span> 권한이 더 필요하고, <span class="mono">WATCHING_DB_CONTROL=0</span> 으로 아예 막아 둘 수 있습니다. 느린 쿼리 기준은 <span class="mono">WATCHING_DB_SLOW_MS</span> (기본 1000) 입니다. 여러 DB 는 이 화면에서 DB 를 바꿔 4번 명령을 한 번씩 더 실행하면 목록에 더해집니다.</p>`),
    net: () => head('네트워크 장비 연결', '장비에 설치할 것은 없습니다. 장비에 닿을 수 있는 PC 한 곳이 10초마다 장비를 읽습니다 (SNMP).') +
      step(1, '장비', `<div class="two">${field('장비 주소', 'net.host', S.net.host, 'class="inp mono" placeholder="192.168.0.1"')}${field('커뮤니티', 'net.comm', S.net.comm, 'class="inp mono"', '장비의 SNMP 설정에 적힌 이름')}${field('화면에 나올 이름', 'name', S.name, `placeholder="${netName()}" maxlength="60"`, '비워 두면 회색 글자를 씁니다')}</div>
        <span class="note">장비에서 SNMP(v2c) 읽기를 켜고, 아래 PC 의 주소만 허용해 두세요.</span>`) +
      where(2, '프로그램을 어디에서 돌릴까요?', true) +
      installStep(3) +
      waitBox(4) +
      tryBox('장비') +
      more('잘 안 될 때', FIX_NODE + `<tr><td>장비가 응답하지 않습니다</td><td>장비에서 SNMP 가 켜져 있는지, 커뮤니티 이름이 맞는지, 이 PC 의 주소를 허용했는지 확인하세요. 방화벽에서는 UDP 161 포트가 열려 있어야 합니다.</td></tr></tbody></table>`) +
      more('더 자세히: 여러 대 · SNMP v3 · 장비가 보내는 알림(트랩)', '<p>여러 대는 이 화면에서 장비를 바꿔 3번 명령을 한 번씩 더 실행하면 목록에 더해집니다.</p><p>SNMP v3(암호로 보호)와 트랩은 설치 폴더의 <span class="mono">watching.conf</span> 에 적고 서비스를 다시 켭니다: <span class="mono">"snmpV3": ["core-sw=사용자:sha256:인증암호:aes:암호화암호"], "snmpTrapPort": 162</span></p>'),
    web: () => head('브라우저 연결', '방문자의 브라우저에서 로딩 속도 · 화면 에러 · 서버 호출을 잽니다. 웹페이지에 한 줄만 넣습니다.') +
      step(1, '사이트', `<div class="two">${field('화면에 나올 이름', 'name', S.name, 'placeholder="my-site" maxlength="60"')}${field('수집 서버 주소', 'addr', S.addr, 'class="inp mono"', '방문자의 브라우저에서 열리는 주소')}</div><div id="addWarn"></div>`) +
      step(2, '모든 페이지의 <span class="mono">&lt;head&gt;</span> 맨 위에 넣기', code('tag', '스크립트')) +
      waitBox(3) +
      more('무엇을 보내고 무엇을 보내지 않나요?', '<p><b>보내지 않는 것</b>: 주소의 ? 뒤(검색어 등), 입력한 값, 쿠키, 화면 내용, 방문자의 IP 주소. 주소 안의 숫자는 <span class="mono">:id</span> 로 바꿔 보냅니다. 누른 것은 버튼 · 링크의 글자만, 입력 칸은 칸의 이름만 보냅니다.</p><p><b>브라우저 키</b>(<span class="mono">wb_</span>로 시작)는 페이지 소스에 그대로 보이는 공개 키입니다. 브라우저 데이터만 보낼 수 있고, 서버 · 애플리케이션용 키와는 다릅니다.</p>') +
      more('더 하고 싶을 때: 누가 겪었는지 · 화면 다시 보기 · 배포 버전', '<p><b>누가 겪은 문제인지</b>: 로그인한 뒤 <span class="mono">Watching.setUser(\'회원번호\')</span> 를 부르면 "방문" 메뉴에서 그 번호로 찾을 수 있습니다. 개인정보이므로 이메일 · 전화번호 대신 회원 번호를 권합니다.</p><p><b>화면 다시 보기</b>: 스크립트 줄에 <span class="mono">data-replay="on"</span> 을 덧붙입니다 (입력값은 ●로만 남습니다). <b>배포 버전</b>은 <span class="mono">data-release="1.4.2"</span>, 다른 주소의 API 서버와 이어 보려면 <span class="mono">data-trace-origins="https://api.example.com"</span> 입니다.</p><p><b>붙인 뒤에</b>: 그 사이트의 "설정" 메뉴에서 데이터를 받을 사이트 주소를 정해 두면 다른 사이트가 키를 가져다 써도 받지 않습니다. 스크립트를 압축해 배포한다면 같은 메뉴에 소스맵을 올려 두세요.</p>'),
    url: () => head('URL · 포트 연결', '수집 서버가 이 주소를 주기적으로 열어 봅니다. 대상 쪽에 설치할 것은 없습니다.') +
      `<form id="urlForm" autocomplete="off">${step(1, '어떤 주소를 볼까요?', `<div class="seg" role="group" aria-label="확인 방법" style="margin:8px 0 4px"><button type="button" data-uhow="web" aria-pressed="true">웹 주소</button><button type="button" data-uhow="tcp" aria-pressed="false">포트 (TCP)</button></div><div class="note" id="urlHow">웹페이지나 API 가 제대로 응답하는지 봅니다.</div><div class="two"><label>주소<input class="inp mono" id="urlAddr" placeholder="https://example.com" required></label><label>화면에 나올 이름 <span class="note">비워 두면 회색 글자를 씁니다</span><input class="inp" id="urlName" maxlength="40" placeholder="example.com"></label></div>`)}
        ${step(2, '언제 알릴까요?', '<div class="two"><label>확인 주기 (초)<input class="inp" id="urlEvery" type="number" min="10" max="3600" value="30"></label><label>느림 기준 (ms) <span class="note">0 = 보지 않음</span><input class="inp" id="urlSlow" type="number" min="0" max="60000" step="100" value="3000"></label><label>들어 있어야 할 글자 <span class="note">선택 · 정상 코드로 뜨는 "점검 중" 페이지를 잡아냅니다</span><input class="inp" id="urlExpect" maxlength="200" placeholder="예: 로그인"></label></div>', '그대로 두어도 됩니다')}
        <div class="quick" style="margin-top:14px"><button class="btn primary" type="submit">추가</button><span class="msg" id="urlMsg" role="status"></span></div></form>
        <p class="note" id="urlFail">응답 코드가 400 이상이거나 8초 안에 응답이 없으면 실패로 봅니다. https 주소는 인증서 만료일도 함께 지켜봅니다.</p>`,
    job: () => window.jobAdd(head, step),
    game: () => head('게임 연결', '지금은 Unity 프로젝트만 지원합니다.') +
      `<ol><li>Wind Island 프로젝트에 들어 있는 <span class="mono">Assets/WindIsland/Scripts/Watching/WatchingAgent.cs</span> 를 대상 프로젝트로 복사합니다.</li>` +
      '<li>파일 위쪽의 수집 서버 주소(<span class="mono">Url</span>)와 이름(<span class="mono">agent</span>)을 맞춥니다.</li>' +
      '<li>에디터에서 플레이를 시작합니다. 에디터와 개발 빌드에서만 동작합니다.</li></ol>' +
      '<p class="note">이 스크립트는 Wind Island 의 전투 · 적 클래스를 참조합니다. 다른 게임에 넣을 때는 그 부분을 지우거나 그 게임의 것으로 바꿔야 합니다.</p>' + waitBox(4),
  };

  function draw() {
    const el = $('addGuide');
    if (!S) return;
    $('addPick').hidden = true;
    el.hidden = false;
    if (ME && ME.role !== 'admin' && S.kind !== 'game') el.innerHTML = head(KIND[S.kind] + ' 연결', '설치 명령에는 프로젝트 키가 들어 있어 관리자만 볼 수 있습니다.') + '<div class="lim">관리자 계정으로 로그인하거나, 관리자에게 이 화면의 명령을 받아 달라고 하세요.</div>';
    else el.innerHTML = VIEWS[S.kind]();
    fill();
    wait();
  }
  // 칸을 고칠 때마다 명령만 다시 만든다 (화면을 새로 그리면 입력하던 자리를 잃는다)
  function fill() {
    const el = $('addGuide'), bad = BAD_NAME.test(S.name);
    const c = CODES[S.kind] ? CODES[S.kind]() : {};
    for (const pre of el.querySelectorAll('[data-code]')) { pre.textContent = c[pre.dataset.code] || ''; pre.parentNode.classList.toggle('off', bad); }
    for (const b of el.querySelectorAll('[data-copy]')) b.disabled = bad;
    const nm = el.querySelector('[data-in="name"]');
    if (nm) {
      if (S.kind === 'app') nm.placeholder = appName();
      nm.classList.toggle('bad', bad);
      let m = nm.parentNode.querySelector('.err');
      if (!m) { m = document.createElement('span'); m.className = 'err'; nm.parentNode.append(m); }
      m.textContent = bad ? '띄어쓰기와 따옴표 · 괄호 · 특수문자는 쓸 수 없습니다. 하이픈(-)으로 이어 주세요.' : '';
    }
    const w = $('addWarn'), p = P();
    if (w) {
      const local = LOCAL.test((/^https?:\/\/([^/:]+|\[[^\]]+\])/.exec(S.addr) || ['', ''])[1]);
      w.innerHTML = S.place === 'docker' && !p.external && p.platform === 'linux'
        ? '<div class="lim"><b>지금 수집 서버는 이 PC 안에서 온 데이터만 받습니다.</b> 리눅스의 도커 컨테이너는 다른 PC 처럼 보이므로 <span class="mono">collector/project.json</span> 에 <span class="mono">"host": "0.0.0.0"</span> 을 넣고 수집 서버를 다시 켜세요.</div>'
        : S.place === 'other' && !p.external
        ? `<div class="lim"><b>지금 수집 서버는 이 PC 안에서 온 데이터만 받습니다.</b> ${S.kind === 'web' ? '다른 사람의 브라우저' : '다른 서버'}에서 받으려면 <span class="mono">collector/project.json</span> 에 <span class="mono">"host": "0.0.0.0"</span> 을 넣고 수집 서버를 다시 켜세요.${S.kind === 'web' ? ' 이 PC 의 브라우저로 시험하는 것은 주소를 127.0.0.1 로 바꾸면 지금도 됩니다.' : ''}</div>`
        : S.place === 'other' && local && S.kind !== 'web' ? '<div class="lim">127.0.0.1 은 "그 서버 자신"을 뜻합니다. 다른 서버에서 닿을 수 있는 이 PC 의 주소로 바꾸세요.</div>'
        : S.place === 'other' && S.kind !== 'web' && (p.addrs || []).length > 1 && !p.publicUrl ? `<span class="note">이 PC 의 주소가 여러 개입니다. 닿지 않으면 다른 것으로 바꿔 보세요: ${p.addrs.map((a) => `<button class="lnk mono" type="button" data-addr="${esc(a.address)}">${esc(a.address)}</button>`).join(' · ')}</span>`
        : '';
    }
  }

  // ====================================================================
  // 연결됐는지 보여 주기
  // ====================================================================
  function wait() {
    const el = $('addWait');
    if (!S || !el) return;
    const set = (h) => { if (el.dataset.h !== h) { el.dataset.h = h; el.innerHTML = h; } };
    const mine = [...D.targets.values()].filter((t) => t.kind === S.kind && t.last > S.opened);
    const want = expected();
    // 이름이 맞는 것 → 이 화면을 연 뒤 새로 나타난 것 순으로 찾는다
    const hit = mine.find((t) => t.name === want && !S.was.has(t.name)) || mine.find((t) => !S.was.has(t.name));
    if (hit) S.found = hit.name;
    if (S.found) {
      const a = S.kind === 'app' ? D.apps[S.found] : null, quiet = a && !a.tx.length;
      const db = S.kind === 'db' ? health(D.targets.get(`db:${S.found}`)) : null;
      if (db && ((D.dbs[S.found] || {}).last || {}).down) return set(`<div class="no"><b>✕ 프로그램은 연결됐지만 DB 에 접속하지 못했습니다</b><div>${esc(downText('db', S.found) || db.reasons.join(' · '))}</div></div>`);
      return set(`<div class="yes"><b>✓ 연결됐습니다 — ${esc(S.found)}</b><div>${quiet ? '아직 들어온 요청이 없습니다. 애플리케이션을 한 번 열어 보면 요청이 나타납니다.' : '데이터가 들어오고 있습니다.'}</div><button class="btn primary" type="button" data-see>${esc(S.found)} 보러 가기</button></div>`);
    }
    if (S.rejected) return set(`<div class="no"><b>✕ 방금 ${esc(S.rejected.from)} 에서 온 데이터를 거부했습니다</b><div>${S.rejected.key ? '프로젝트 키가 맞지 않습니다.' : '프로젝트 키가 없습니다.'} 명령을 이 화면에서 다시 복사해 실행하세요.</div></div>`);
    const same = S.was.has(want) ? `<div>"${esc(want)}" 이름으로 이미 데이터가 들어오고 있습니다. 다른 것을 추가하려면 이름을 바꾸세요.</div>` : '';
    set(`<div class="ing"><i></i><b>연결을 기다리는 중…</b>${same || '<div>명령을 실행하고 몇 초 뒤면 여기에 "연결됐습니다"가 나옵니다.</div>'}</div>`);
  }
  let polled = 0;
  setInterval(() => {
    if (!S || !showing('add') || !$('addWait')) return;
    wait();
    if (S.found || Date.now() - polled < 4000 || !ME || ME.role !== 'admin') return;
    polled = Date.now(); // 키가 틀려 거부한 것이 있는지
    fetch('/api/project').then((r) => (r.ok ? r.json() : Promise.reject())).then((p) => { if (S && p.rejected && p.now - p.rejected.t < 15000 && p.rejected.t - (p.now - Date.now()) > S.opened) S.rejected = p.rejected; else if (S) S.rejected = null; }).catch(() => {});
  }, 1000);
  const downText = (kind, name) => { const t = D.dbs && D.dbs[name]; return kind === 'db' && t && t.error ? t.error : ''; };

  // ====================================================================
  // 누르기 · 입력
  // ====================================================================
  async function copy(text, pre, b) {
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) { // http 로 연 화면에는 클립보드 기능이 없다: 글자를 골라 두고 옛 방식으로 복사한다
      const r = document.createRange(); r.selectNodeContents(pre);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      try { ok = document.execCommand('copy'); } catch (e2) { ok = false; }
    }
    b.textContent = ok ? '복사했습니다' : 'Ctrl+C 를 누르세요';
    clearTimeout(b.t); b.t = setTimeout(() => { b.textContent = '복사'; }, 2500);
  }
  $('addGuide').addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (!b || !S) return;
    if ('back' in b.dataset) { window.closeAdd(); if (window.openCatalog) window.openCatalog(); return; }
    if ('see' in b.dataset) return go(S.kind, S.found);
    if (b.dataset.addr) { S.addr = `${scheme()}://${b.dataset.addr}:${P().port}`; return draw(); }
    if (b.dataset.copy) { const pre = b.parentNode.querySelector('pre'); return void copy(pre.textContent, pre, b); }
    if (!b.dataset.set) return;
    const v = b.dataset.v;
    if (b.dataset.set === 'place') { S.place = v; S.os = v === 'here' && P().platform === 'win32' ? 'win' : v === 'here' ? S.os : 'unix'; S.addr = addrOf(v); }
    else if (b.dataset.set === 'dbtype') { S.db.type = v; S.db.port = ''; }
    else S[b.dataset.set] = v;
    draw();
  });
  $('addGuide').addEventListener('input', (e) => {
    const k = e.target.dataset.in;
    if (!k || !S) return;
    const v = e.target.value;
    if (k === 'addr') S.addr = v.trim().replace(/\/+$/, '');
    else if (k.includes('.')) { const [a, c] = k.split('.'); S[a][c] = v; }
    else S[k] = k === 'name' ? v.trim() : v;
    fill();
  });
  $('addGuide').addEventListener('change', (e) => { const k = e.target.dataset.ck; if (k && S) { S[k] = e.target.checked; fill(); } });
  $('addGuide').addEventListener('input', (e) => { if (e.target.id === 'urlAddr') $('urlName').placeholder = hostOf(e.target.value) || 'example.com'; });
  // http:// 를 빼고 적었으면 채운다. 숫자 주소 · 포트가 붙은 주소 · localhost 는 사내 주소일 때가 많아 http 로 본다
  const URL_FAIL = '응답 코드가 400 이상이거나 8초 안에 응답이 없으면 실패로 봅니다. https 주소는 인증서 만료일도 함께 지켜봅니다.';
  const tcpMode = () => { const b = document.querySelector('#urlForm [data-uhow=tcp]'); return !!b && b.getAttribute('aria-pressed') === 'true'; };
  $('addGuide').addEventListener('click', (e) => {
    const b = e.target.closest('[data-uhow]');
    if (!b) return;
    for (const x of b.parentNode.children) x.setAttribute('aria-pressed', x === b);
    const tcp = tcpMode();
    $('urlHow').textContent = tcp ? 'DB · 메일 서버처럼 웹이 아닌 것의 포트에 연결되는지만 봅니다. 아무 내용도 보내지 않습니다.' : '웹페이지나 API 가 제대로 응답하는지 봅니다.';
    $('urlAddr').placeholder = tcp ? '192.168.0.10:5432' : 'https://example.com';
    $('urlFail').textContent = tcp ? '8초 안에 연결되지 않으면 실패로 봅니다.' : URL_FAIL;
    $('urlExpect').closest('label').hidden = tcp;
    $('urlName').placeholder = hostOf($('urlAddr').value) || (tcp ? '192.168.0.10:5432' : 'example.com');
  });
  const withScheme = (v) => (tcpMode() ? (v ? 'tcp://' + v.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '') : v) : !v || /^https?:\/\//i.test(v) ? v : (/^(localhost|\d+(\.\d+){3})([:/]|$)|^[^/]+:\d+/i.test(v) ? 'http://' : 'https://') + v);
  const hostOf = (v) => { if (tcpMode()) return v.trim().replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, ''); try { return new URL(withScheme(v.trim())).hostname; } catch (e) { return ''; } };
  $('addGuide').addEventListener('submit', async (e) => {
    if (e.target.id !== 'urlForm') return;
    e.preventDefault();
    const url = withScheme($('urlAddr').value.trim());
    const name = $('urlName').value.trim() || hostOf(url);
    const r = await postJson('/api/urls', { name, url, interval: Number($('urlEvery').value), slow: Number($('urlSlow').value), expect: tcpMode() ? '' : $('urlExpect').value });
    if (!r.ok) { $('urlMsg').innerHTML = `<span class="st critical">✕ ${esc(r.error || '추가 실패')}</span>`; return; }
    $('urlMsg').innerHTML = '<span class="st ok">✓ 추가했습니다. 첫 확인을 기다리는 중…</span>';
    D.urls[name] = { url, interval: Number($('urlEvery').value), slowMs: Number($('urlSlow').value) || 0, expect: $('urlExpect').value.trim(), checks: [] };
    const t = setInterval(() => { if (D.targets.has(`url:${name}`)) { clearInterval(t); go('url', name); } }, 300);
    setTimeout(() => clearInterval(t), 15000);
  });

  fetch('/api/project').then((r) => (r.ok ? r.json() : Promise.reject())).then((p) => { project = p; if (S) { S.addr = addrOf(S.place); draw(); } window.renderAdd(); }).catch(() => {});
})();
