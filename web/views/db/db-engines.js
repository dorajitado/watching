// DB 종류마다 다른 이름 · 안내 · 지표. 화면(db-view.js · db-more.js)은 종류를 묻지 않고 여기에 적힌 것만 읽는다.
// 새 DB 를 더할 때: agent/db-agent.js 의 ENGINES 에 한 줄, 여기에 한 묶음, "대상 추가"(admin/add-view.js)의 DB 에 한 묶음을 더한다.
//   tableEvery  테이블을 얼마마다 재나 (무거울 수 있어 천천히 재는 DB)
//   need   권한이 모자랄 때 알려 줄 SQL (process 세션 · locks 락 관계 · tables 테이블 · repl 복제 · stmts 문장 통계 · usage 인덱스 사용 · spaces 저장 공간)
//   extras 그 DB 에만 있는 지표: [이름, 제목, 모양(n 수 · s 초 · b 크기 · bs 초당 크기), 설명]. 앞의 넷은 그래프로도 보인다
//   waits  대기 이름 → 우리말. 앞에서부터 맞는 것을 쓴다
window.DBE = (() => {
  const PG = 'GRANT pg_monitor TO 계정;', MY = 'GRANT SELECT ON performance_schema.* TO 계정;', ORA = 'GRANT SELECT_CATALOG_ROLE TO 계정;', MS = 'GRANT VIEW SERVER STATE, VIEW ANY DEFINITION TO 계정;';
  const all = (sql) => ({ process: sql, locks: sql, tables: sql, repl: sql, stmts: sql, usage: sql, spaces: sql });
  const BASE = {
    rate: 'tps', rateName: '초당 트랜잭션', sizeNote: '이 데이터베이스 전체', connNote: '', dates: '', cancel: true, extras: [], waits: [], waitCpu: '일하는 중 — 기다리는 것 없이 CPU 를 쓰는 중', isLock: /^Lock\b/, hideRollback: false, hideRows: false,
    temp: { title: '임시 파일', note: '초당 · 메모리가 모자라 디스크에 쓴 양', count: false, tail: '/초' }, since: 'DB 가 켜진 뒤로 쌓인 통계', partial: '다른 사용자의 쿼리가 보이지 않습니다', readNote: '', unusedNote: '',
  };
  const LIST = {
    postgresql: {
      name: 'PostgreSQL', need: all(PG), dates: 'vac', since: '통계를 비운 적이 없어 처음부터 쌓인 통계', temp: { ...BASE.temp, note: '초당 · 메모리(work_mem)가 모자라 디스크에 쓴 양' },
      waits: [[/^Lock:/, '락 대기 — 다른 세션이 쥔 락을 기다림'], [/^LWLock:/, 'DB 내부 잠금 대기 — 여러 세션이 한꺼번에 몰릴 때'], [/^IO:/, '디스크 읽기 · 쓰기를 기다림'], [/^IPC:/, 'DB 안의 다른 프로세스를 기다림 (병렬 쿼리 등)'], [/^Client:/, '애플리케이션이 결과를 받아 가기를 기다림'], [/^BufferPin:/, '다른 세션이 보고 있는 데이터 조각을 기다림'], [/^Timeout:/, '일부러 쉬는 중 (pg_sleep 등)'], [/^Activity:/, 'DB 배경 작업의 대기'], [/^Extension:/, '확장 모듈 안에서 기다림']],
    },
    mysql: {
      name: 'MySQL', rate: 'qps', rateName: '초당 쿼리', sizeNote: '테이블 + 인덱스', waitCpu: '실행 중 (상태 표시 없음)', isLock: /^Lock\b|metadata lock/i, partial: '같은 계정의 세션만 보이고, 열어 둔 트랜잭션도 알 수 없습니다',
      need: { ...all(MY), process: 'GRANT PROCESS ON *.* TO 계정;', tables: 'GRANT REFERENCES ON *.* TO 계정;', repl: 'GRANT REPLICATION CLIENT ON *.* TO 계정;' },
      temp: { title: '디스크 임시 테이블', note: '5초마다 만든 수 · 메모리가 모자라 디스크에 쓴 것', count: true, tail: '개' },
      waits: [[/^Lock: row$/, '락 대기 — 다른 세션이 쥔 행 락을 기다림'], [/metadata lock/i, '락 대기 — 테이블 구조 변경(DDL) 때문에 기다림'], [/^(executing|Sending data)$/i, '실행 중 — 행을 읽고 쓰는 중'], [/^User sleep$/i, '일부러 쉬는 중 (SLEEP)'], [/^statistics$/i, '실행 계획을 세우는 중'], [/sort/i, '정렬하는 중'], [/tmp table|temporary/i, '임시 테이블을 만드는 중'], [/^updating/i, '행을 고치는 중'], [/commit/i, '저장 확정(커밋)을 기다리는 중'], [/lock/i, '락 대기']],
    },
    oracle: {
      name: 'Oracle', need: all(ORA), tableEvery: '10분', dates: 'ana', sizeNote: '테이블스페이스에서 쓰는 크기', connNote: 'DB 자신의 작업 포함', isLock: /enq: |library cache (lock|pin)|row cache lock/,
      temp: { ...BASE.temp, title: '임시 테이블스페이스', note: '초당 · 메모리(PGA)가 모자라 디스크에 쓴 양' },
      readNote: '어떻게 읽었는지는 DB 의 문장 보관함(shared pool)에 남아 있는 문장으로 셉니다.', unusedNote: 'Oracle 은 인덱스 사용을 표본으로 재므로, 아주 드물게 쓰는 인덱스는 빠졌을 수 있습니다.',
      extras: [['execs', '초당 SQL 실행', 'n', '프로시저 안의 것까지'], ['hardParse', '초당 하드 파싱', 'n', '문장을 새로 해석한 수 · 많으면 값을 바인드 변수로 넘기세요'], ['redo', '리두 발생량', 'bs', '변경 기록이 쌓이는 속도'], ['readBytes', '디스크 읽기', 'bs', '데이터 파일에서 읽은 양'], ['sga', 'SGA', 'b', '모든 세션이 함께 쓰는 메모리'], ['pga', 'PGA', 'b', '세션마다 따로 쓰는 메모리의 합']],
      waits: [[/enq: TX - row lock/, '락 대기 — 다른 세션이 쥔 행 락을 기다림'], [/enq: TX - index/, '인덱스 끝이 갈라지기를 기다림 — 같은 자리에 한꺼번에 넣을 때'], [/enq: TX - allocate ITL/, '블록에 트랜잭션 자리(ITL)가 모자라 기다림'], [/enq: TM/, '락 대기 — 테이블 락. 외래 키에 인덱스가 없을 때 흔함'], [/enq: /, '락 대기'], [/library cache|cursor: |row cache/, '문장을 해석하는 자리를 기다림 — 하드 파싱이나 구조 변경이 몰릴 때'],
        [/log file sync/, '커밋이 디스크에 쓰이기를 기다림 — 커밋이 너무 잦거나 디스크가 느릴 때'], [/db file sequential read/, '디스크에서 한 블록 읽기 — 보통 인덱스로 읽는 중'], [/db file (scattered|parallel) read|direct path read(?! temp)/, '디스크에서 여러 블록 읽기 — 보통 테이블 전체를 훑는 중'], [/direct path (read|write) temp/, '정렬 · 조인에 메모리가 모자라 임시 공간을 쓰는 중'], [/buffer busy|latch/, '같은 블록에 여러 세션이 몰림'], [/^Cluster|^gc /, '다른 인스턴스(RAC)에서 블록을 받는 중'], [/PL\/SQL lock timer/, '일부러 쉬는 중 (SLEEP)'], [/^(System|User) I\/O/, '디스크 읽기 · 쓰기를 기다림'], [/^Network|SQL\*Net/, '애플리케이션이 결과를 받아 가기를 기다림'], [/^Commit/, '커밋을 기다림'], [/^Concurrency/, '여러 세션이 같은 자리에 몰려 기다림'], [/resmgr/, '자원 관리자(Resource Manager)가 CPU 를 나눠 주기를 기다림']],
    },
    mssql: {
      name: 'SQL Server', rate: 'qps', rateName: '초당 요청 (배치)', need: all(MS), dates: 'ana', sizeNote: '데이터 + 로그 파일', cancel: false, hideRollback: true, hideRows: true, isLock: /^LCK_/, partial: '자기 자신의 세션만 보입니다',
      temp: { title: 'tempdb 사용량', note: '정렬 · 임시 테이블 · 행 버전이 쓰는 자리', count: false, tail: '' },
      extras: [['ple', '페이지가 메모리에 머무는 시간', 's', 'PLE · 갑자기 뚝 떨어지면 메모리가 모자란 것'], ['compiles', '초당 컴파일', 'n', '문장을 새로 해석한 수 · 많으면 값을 매개 변수로 넘기세요'], ['reads', '초당 페이지 읽기', 'n', '디스크에서 읽은 8KB 조각'], ['log', '로그 쓰기', 'bs', '변경 기록이 쌓이는 속도'], ['writes', '초당 페이지 쓰기', 'n', '디스크에 쓴 8KB 조각'], ['mem', '쓰는 메모리', 'b', 'SQL Server 가 잡고 있는 메모리'], ['grants', '메모리를 기다리는 쿼리', 'n', '0 이 아니면 큰 정렬 · 조인이 몰린 것']],
      waits: [[/^LCK_M_SCH/, '락 대기 — 테이블 구조 변경(DDL) 때문에 기다림'], [/^LCK_/, '락 대기 — 다른 세션이 쥔 락을 기다림'], [/^RUNNABLE$|SOS_SCHEDULER_YIELD/, 'CPU 차례를 기다림 — 이어지면 CPU 가 모자란 것'], [/^PAGEIOLATCH/, '데이터를 디스크에서 읽어 오기를 기다림'], [/^PAGELATCH/, '메모리의 같은 페이지에 여러 세션이 몰림 (tempdb 등)'], [/^WRITELOG|^LOGBUFFER/, '커밋이 로그 파일에 쓰이기를 기다림'], [/^CX(PACKET|CONSUMER|SYNC)/, '병렬로 나눠 돌린 일이 모이기를 기다림'], [/^RESOURCE_SEMAPHORE/, '정렬 · 조인에 쓸 메모리를 기다림'], [/^ASYNC_NETWORK_IO/, '애플리케이션이 결과를 받아 가기를 기다림'], [/^WAITFOR/, '일부러 쉬는 중 (WAITFOR)'], [/^HADR_/, 'Always On 복제본이 받기를 기다림'], [/^THREADPOOL/, '일할 스레드가 모자라 기다림 — 접속이나 락 대기가 몰린 것'], [/^IO_COMPLETION|^ASYNC_IO/, '디스크 읽기 · 쓰기를 기다림'], [/^LATCH_/, 'DB 내부 잠금 대기'], [/^OLEDB|^MSQL_DQ/, '연결된 다른 서버의 답을 기다림']],
    },
  };
  const made = Object.fromEntries(Object.entries(LIST).map(([k, v]) => [k, { ...BASE, ...v, id: k }]));
  const of = (engine) => made[engine] || { ...BASE, id: engine || '', name: engine || 'DB', need: all('') };
  const waitName = (e, w) => (w === 'CPU' ? e.waitCpu : (e.waits.find(([re]) => re.test(w)) || [])[1] || '');
  const show = { n: (v) => (v < 10 && v % 1 ? v.toFixed(1) : Math.round(v).toLocaleString('ko-KR')), s: (v) => (v >= 5400 ? `${(v / 3600).toFixed(1)}시간` : v >= 120 ? `${Math.round(v / 60)}분` : `${Math.round(v)}초`), b: (v) => fmtBytes(v), bs: (v) => `${fmtBytes(v)}/초` };
  const stopped = (e, r) => !!r && r.role === 'replica' && (r.stopped !== undefined ? r.stopped : e.id === 'mysql' ? r.io !== 'Yes' || r.sql !== 'Yes' : r.io === 'stopped');
  return { of, waitName, show, stopped };
})();
