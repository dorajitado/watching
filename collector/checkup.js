// 예방 점검: 아직 장애는 아니지만 그대로 두면 문제가 될 것을 미리 찾아 한 장으로 정리한다.
//  - 보고서가 "지난 기간에 무슨 일이 있었나"라면, 예방 점검은 "앞으로 무엇이 터질 수 있나"이다.
//  - 최근 7일의 추세로 본다 (디스크가 지금 속도로 차면 며칠 뒤 가득 차는가 등).
//  - 항목마다 등급(fail 조치 필요 · warn 주의 · ok 정상 · info 판단할 수 없음)과 "무엇을 하면 되는지"를 붙인다.
const DAY = 86400000;

// 시간에 따른 값의 기울기 (하루에 몇 % 포인트씩 느는가). 점이 적거나 지켜본 기간이 이틀이 안 되면 null:
// 몇 시간의 변화(큰 파일 하나를 받은 것 등)를 "며칠 뒤 가득 찬다"로 부풀려 말하지 않기 위해서다.
function slopePerDay(points) {
  const p = points.filter((x) => Number.isFinite(x.v));
  if (p.length < 6 || p[p.length - 1].t - p[0].t < 2 * DAY) return null;
  const mt = p.reduce((a, x) => a + x.t, 0) / p.length, mv = p.reduce((a, x) => a + x.v, 0) / p.length;
  let num = 0, den = 0;
  for (const x of p) { num += (x.t - mt) * (x.v - mv); den += (x.t - mt) ** 2; }
  return den ? (num / den) * DAY : null;
}

module.exports = function createCheckup(S) {
  const { storage, targets, servers } = S;
  const pct = (v) => (v >= 10 ? Math.round(v) : Math.round(v * 10) / 10) + '%';

  function build(now = Date.now(), can = () => true) {
    const from = now - 7 * DAY + 3600000; // 초 단위 원본이 남아 있는 구간 (그보다 오래된 요약에는 디스크 값이 없다)
    const items = [];
    const add = (level, area, target, title, detail, todo) => items.push({ level, area, target: target || null, title, detail, todo: todo || '' });
    const mine = [...targets.values()].filter((t) => can(t.kind, t.name));

    // ---------- 서버 ----------
    for (const t of mine.filter((x) => x.kind === 'server')) {
      const tg = { kind: 'server', name: t.name };
      const rows = storage.history('server', t.name, from, now);
      if (!rows.length) { add('info', '서버', tg, '최근 7일 동안 받은 지표가 없습니다', '에이전트가 꺼져 있거나 오래전에 지운 서버일 수 있습니다.', '더 쓰지 않는 서버면 "이 대상 지우기"로 정리하세요.'); continue; }
      const silentMin = (now - (t.last || 0)) / 60000;
      if (silentMin > 10) add('fail', '서버', tg, `에이전트가 ${silentMin >= 120 ? Math.round(silentMin / 60) + '시간' : Math.round(silentMin) + '분'}째 데이터를 보내지 않습니다`, '서버가 꺼졌거나 에이전트가 멈췄습니다. 그동안 이 서버의 문제는 알 수 없습니다.', '서버에서 에이전트 서비스가 떠 있는지 확인하세요.');
      // 디스크: 지금 얼마나 찼고, 지금 속도면 언제 가득 차는가
      const sv = servers.get(t.name);
      const last = sv && sv.samples[sv.samples.length - 1];
      const disks = (last && Array.isArray(last.disks) ? last.disks : []).filter((d) => d && d.total > 0);
      const slope = slopePerDay(rows.map((r) => ({ t: r.t, v: r.disk })));
      const seenDays = Math.max(2, Math.round((rows[rows.length - 1].t - rows[0].t) / DAY));
      const worst = disks.map((d) => ({ name: d.name, used: (d.used / d.total) * 100 })).sort((a, b) => b.used - a.used)[0];
      if (worst) {
        const daysLeft = slope && slope > 0.05 ? (100 - worst.used) / slope : null;
        const trend = daysLeft != null ? ` 최근 ${seenDays}일 동안 하루 ${slope.toFixed(1)}% 포인트씩 늘어, 이 속도면 약 ${Math.max(1, Math.round(daysLeft))}일 뒤 가득 찹니다.` : '';
        if (worst.used >= 90 || (daysLeft != null && daysLeft <= 7)) add('fail', '서버', tg, `디스크(${worst.name})가 ${pct(worst.used)} 찼습니다`, `가득 차면 로그 · DB 가 쓰지 못해 서비스가 멈춥니다.${trend}`, '오래된 로그 · 백업 · 임시 파일을 정리하거나 디스크를 늘리세요.');
        else if (worst.used >= 80 || (daysLeft != null && daysLeft <= 30)) add('warn', '서버', tg, `디스크(${worst.name})가 ${pct(worst.used)} 찼습니다`, `아직 여유는 있지만 미리 계획이 필요합니다.${trend}`, '정리 일정 또는 증설 일정을 잡으세요.');
        else add('ok', '서버', tg, `디스크 여유 충분 (가장 많이 찬 ${worst.name} ${pct(worst.used)})`, trend.trim());
      }
      const mem = rows.map((r) => r.mem).filter(Number.isFinite), cpu = rows.map((r) => r.cpu).filter(Number.isFinite);
      const avg = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
      const high = (a, lim) => (a.length ? (a.filter((v) => v >= lim).length / a.length) * 100 : 0);
      if (mem.length) {
        const peak = Math.max(...mem), share = high(mem, 90);
        if (share >= 20) add('fail', '서버', tg, `메모리가 7일 중 ${pct(share)} 의 시간 동안 90% 를 넘었습니다`, `평균 ${pct(avg(mem))}, 가장 높았을 때 ${pct(peak)}. 메모리가 모자라면 프로그램이 강제로 종료되거나 서버 전체가 느려집니다.`, '"프로세스" 메뉴에서 메모리를 많이 쓰는 프로그램을 확인하고, 줄일 수 없으면 메모리를 늘리세요.');
        else if (peak >= 90) add('warn', '서버', tg, `메모리가 한때 ${pct(peak)} 까지 올랐습니다`, `평균은 ${pct(avg(mem))} 입니다. 순간적으로 몰릴 때 여유가 거의 없습니다.`, '그 시각에 무엇이 돌았는지 "지표 탐색"에서 확인하세요.');
        else add('ok', '서버', tg, `메모리 여유 충분 (평균 ${pct(avg(mem))}, 최고 ${pct(peak)})`, '');
      }
      if (cpu.length) {
        const a = avg(cpu), share = high(cpu, 85);
        if (share >= 20) add('fail', '서버', tg, `CPU 가 7일 중 ${pct(share)} 의 시간 동안 85% 를 넘었습니다`, `평균 ${pct(a)}. 사용자가 조금만 늘어도 응답이 느려질 수 있습니다.`, 'CPU 를 많이 쓰는 프로그램을 확인하고, 서버를 늘리거나 사양을 올리세요.');
        else if (a >= 60 || share >= 5) add('warn', '서버', tg, `CPU 사용이 높은 편입니다 (평균 ${pct(a)})`, `85% 를 넘은 시간이 ${pct(share)} 입니다.`, '증설 계획을 세울 때입니다.');
        else add('ok', '서버', tg, `CPU 여유 충분 (평균 ${pct(a)})`, '');
      }
    }

    // ---------- 애플리케이션 ----------
    for (const t of mine.filter((x) => x.kind === 'app')) {
      const tg = { kind: 'app', name: t.name };
      const rows = storage.history('app', t.name, from, now);
      const secs = rows.length;
      if (!secs) { add('info', '애플리케이션', tg, '최근 7일 동안 받은 요청 기록이 없습니다', '', '더 쓰지 않는 애플리케이션이면 지우세요.'); continue; }
      const st = storage.db.prepare('SELECT sum(tps) AS n, sum(err) AS e, CASE WHEN sum(tps) > 0 THEN sum(avg * tps) / sum(tps) END AS avg FROM app_stats WHERE name = ? AND t BETWEEN ? AND ?').get(t.name, from, now) || {};
      const old = storage.db.prepare('SELECT sum(reqs) AS n, sum(err) AS e, CASE WHEN sum(reqs) > 0 THEN sum(wsum) / sum(reqs) END AS avg FROM app_roll WHERE name = ? AND t BETWEEN ? AND ?').get(t.name, from, now) || {};
      const n = Math.max(st.n || 0, old.n || 0), e = (st.n || 0) >= (old.n || 0) ? st.e || 0 : old.e || 0, avgMs = (st.n || 0) >= (old.n || 0) ? st.avg : old.avg;
      if (n >= 20) {
        const rate = (e / n) * 100;
        if (rate >= 5) add('fail', '애플리케이션', tg, `요청 ${Math.round(n).toLocaleString()}건 중 ${pct(rate)} 가 실패했습니다`, '사용자 스무 명 중 한 명 이상이 오류를 보고 있습니다.', '"에러" 메뉴에서 가장 많은 종류부터 고치세요.');
        else if (rate >= 1) add('warn', '애플리케이션', tg, `에러율 ${pct(rate)} (요청 ${Math.round(n).toLocaleString()}건)`, '평소보다 높다면 최근 배포를 의심해 보세요.', '"에러" · "배포 비교" 메뉴를 확인하세요.');
        else add('ok', '애플리케이션', tg, `에러율 낮음 (${pct(rate)}, 요청 ${Math.round(n).toLocaleString()}건)`, '');
        if (avgMs >= 3000) add('fail', '애플리케이션', tg, `평균 응답 시간이 ${(avgMs / 1000).toFixed(1)}초입니다`, '사용자가 기다리다 떠나는 수준입니다.', '"통계" 메뉴에서 시간을 가장 많이 쓰는 기능과 SQL 을 확인하세요.');
        else if (avgMs >= 1000) add('warn', '애플리케이션', tg, `평균 응답 시간이 ${(avgMs / 1000).toFixed(1)}초입니다`, '', '"통계" 메뉴에서 느린 기능을 확인하세요.');
      }
      // 메모리: 힙이 한도에 얼마나 가까웠는가, 계속 늘고 있는가
      const rt = storage.db.prepare("SELECT max(heap) AS peak, max(json_extract(json, '$.rt.heapMax')) AS lim FROM app_rt WHERE name = ? AND t BETWEEN ? AND ?").get(t.name, from, now) || {};
      if (rt.lim > 0 && rt.peak > 0) {
        const p = (rt.peak / rt.lim) * 100;
        if (p >= 90) add('fail', '애플리케이션', tg, `힙 메모리가 한도의 ${pct(p)} 까지 찼습니다`, '더 차면 메모리 부족으로 프로세스가 죽습니다.', '메모리 한도를 올리거나, "런타임 · 진단"에서 무엇이 메모리를 쓰는지 확인하세요.');
        else if (p >= 75) add('warn', '애플리케이션', tg, `힙 메모리가 한도의 ${pct(p)} 까지 올랐습니다`, '', '계속 늘고 있는지 "런타임 · 진단"의 그래프를 확인하세요.');
      }
    }

    // ---------- DB ----------
    for (const t of mine.filter((x) => x.kind === 'db')) {
      const tg = { kind: 'db', name: t.name };
      let r = {};
      try { r = storage.db.prepare("SELECT max(conn) AS conn, max(max_conn) AS lim, count(*) AS n FROM db_samples WHERE name = ? AND t BETWEEN ? AND ?").get(t.name, from, now) || {}; } catch { /* 표가 아직 없다 */ }
      if (!r.n) { add('info', 'DB', tg, '최근 7일 동안 받은 지표가 없습니다', '', 'DB 에이전트가 떠 있는지 확인하세요.'); continue; }
      if (r.lim > 0 && r.conn >= 0) {
        const p = (r.conn / r.lim) * 100;
        if (p >= 90) add('fail', 'DB', tg, `접속 수가 한도의 ${pct(p)} 까지 찼습니다 (${Math.round(r.conn)} / ${Math.round(r.lim)})`, '한도에 닿으면 새 접속이 거부되어 애플리케이션이 오류를 냅니다.', '애플리케이션의 커넥션 풀 크기를 줄이거나 DB 의 최대 접속 수를 올리세요.');
        else if (p >= 70) add('warn', 'DB', tg, `접속 수가 한도의 ${pct(p)} 까지 올랐습니다 (${Math.round(r.conn)} / ${Math.round(r.lim)})`, '', '사용자가 늘기 전에 한도를 점검하세요.');
        else add('ok', 'DB', tg, `접속 수 여유 충분 (최고 ${Math.round(r.conn)} / 한도 ${Math.round(r.lim)})`, '');
      }
    }

    // ---------- URL ----------
    for (const u of (S.urls || []).filter((x) => can('url', x.name))) {
      const tg = { kind: 'url', name: u.name };
      const r = storage.db.prepare('SELECT count(*) AS n, avg(ok) * 100 AS up, avg(ms) AS ms FROM url_checks WHERE name = ? AND t BETWEEN ? AND ?').get(u.name, from, now) || {};
      if (!r.n) { add('info', 'URL', tg, '아직 확인한 기록이 없습니다', '', ''); continue; }
      if (r.up < 99) add('fail', 'URL', tg, `7일 동안 접속 성공률 ${r.up.toFixed(2)}%`, `${r.n.toLocaleString()}번 확인한 것 중 ${Math.round(r.n * (100 - r.up) / 100)}번 실패했습니다.`, '실패한 시각을 "알림 기록"에서 확인하세요.');
      else if (r.up < 99.9) add('warn', 'URL', tg, `7일 동안 접속 성공률 ${r.up.toFixed(2)}%`, '', '');
      else add('ok', 'URL', tg, `접속 안정적 (성공률 ${r.up.toFixed(2)}%, 평균 ${Math.round(r.ms || 0)}ms)`, '');
    }

    // ---------- 풀리지 않은 알림 ----------
    for (const f of S.firingList ? S.firingList() : []) {
      if (!f.target || !can(f.target.kind, f.target.name)) continue;
      const h = (now - f.since) / 3600000;
      if (h >= 24) add(f.ack ? 'warn' : 'fail', '알림', f.target, `"${f.title}" 문제가 ${Math.round(h / 24) >= 2 ? Math.round(h / 24) + '일' : Math.round(h) + '시간'}째 풀리지 않았습니다`, f.ack ? `담당: ${f.ack.owner}${f.ack.note ? ' · ' + f.ack.note : ''}` : '아무도 확인 표시를 하지 않았습니다.', f.ack ? '진행 상황을 확인하세요.' : '"알림 기록"에서 확인 표시를 하고 담당자를 정하세요.');
    }

    // ---------- 모니터링 자체 (전체를 보는 계정에게만) ----------
    if (can('*', '*')) {
      const r = S.rules || {}, up = S.upkeep ? S.upkeep.view() : {};
      // 웹훅 · 메일 모두 "보낼 등급"에 든 알림만 나간다. 등급이 다 꺼져 있으면 받을 곳이 있어도 아무것도 가지 않는다.
      const levels = ((r.webhook && r.webhook.levels) || []).length > 0;
      const hookSet = !!(r.webhook && r.webhook.url), mailSet = !!(r.mail && r.mail.host && r.mail.to);
      const hook = hookSet && levels, mail = mailSet && levels;
      if ((hookSet || mailSet) && !levels) add('fail', '모니터링', null, '알림을 받을 곳은 있지만 보낼 등급이 모두 꺼져 있습니다', '지금은 어떤 알림도 밖으로 나가지 않습니다. 대시보드를 보고 있지 않으면 문제가 나도 모릅니다.', '"관리 → 알림 설정"에서 보낼 등급(심각 · 위험 등)을 켜세요.');
      else if (!hook && !mail) add('fail', '모니터링', null, '알림을 받을 곳이 정해져 있지 않습니다', '문제가 생겨도 대시보드를 보고 있지 않으면 아무도 모릅니다.', '"관리 → 알림 설정"에서 웹훅 또는 메일을 넣으세요.');
      else add('ok', '모니터링', null, `알림 전송 설정됨 (${[hook && '웹훅', mail && '메일'].filter(Boolean).join(' · ')})`, '');
      if (!(up.heartbeat && up.heartbeat.url)) add('warn', '모니터링', null, '수집 서버가 죽었을 때 알려 줄 장치가 없습니다', '수집 서버가 멈추면 모든 알림이 함께 멈춥니다.', '"관리 → 수집 서버 관리"에서 살아 있다는 신호를 받을 주소를 넣으세요.');
      else if (up.beat && !up.beat.ok) add('fail', '모니터링', null, '살아 있다는 신호를 보내지 못하고 있습니다', String(up.beat.error || 'HTTP ' + up.beat.status), '받는 쪽 주소를 확인하세요.');
      else add('ok', '모니터링', null, '수집 서버가 죽으면 알 수 있게 신호를 보내고 있습니다', '');
      const lastBk = (up.backups || [])[0];
      if (!lastBk) add(up.backup && up.backup.on ? 'warn' : 'fail', '모니터링', null, '백업이 하나도 없습니다', '저장 파일이 깨지면 기록과 설정을 모두 잃습니다.', '"관리 → 수집 서버 관리"에서 "지금 백업"을 누르고 자동 백업을 켜세요.');
      else if (now - lastBk.t > 3 * DAY) add('warn', '모니터링', null, `마지막 백업이 ${Math.round((now - lastBk.t) / DAY)}일 전입니다`, '', '자동 백업이 켜져 있는지 확인하세요.');
      else add('ok', '모니터링', null, '백업이 최근에 떠졌습니다', '');
      if (up.certUntil) {
        const d = (up.certUntil - now) / DAY;
        if (d <= 14) add(d <= 3 ? 'fail' : 'warn', '모니터링', null, `수집 서버 인증서가 ${d < 0 ? '만료됐습니다' : Math.round(d) + '일 뒤 만료됩니다'}`, '만료되면 에이전트가 데이터를 보내지 못합니다.', '인증서를 새로 발급해 교체하세요.');
      }
    }

    const order = { fail: 0, warn: 1, info: 2, ok: 3 };
    items.sort((a, b) => order[a.level] - order[b.level]);
    const count = (l) => items.filter((i) => i.level === l).length;
    return { at: now, from, days: 7, items, fail: count('fail'), warn: count('warn'), ok: count('ok'), info: count('info') };
  }

  return { build, slopePerDay };
};
module.exports.slopePerDay = slopePerDay;
