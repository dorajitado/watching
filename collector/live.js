// 화면이 처음 열릴 때 받는 최근 기록을 알맞은 크기로 줄인다.
// 대상이 적으면 가진 것을 모두 보낸다. 많으면 지금 보는 대상만 모두 보내고, 나머지는 목록 · 요약에 쓰는 만큼만 보낸다 (열면 그때 마저 받는다: /api/<종류>/<이름>/live).
const VIEW = 305000; // 화면의 실시간 그래프가 그리는 길이 (5분)
const RECENT = 62000; // 요약(최근 1분)이 쓰는 길이
const MANY_SAMPLES = 15000, MANY_POINTS = 25000, MOST_POINTS = 60000;

// 최근 1분은 그대로, 그 앞은 5초(5분보다 앞은 10초)에 하나. 마지막 값은 아무리 오래됐어도 남긴다
function fewSamples(list, now) {
  let slot = -1;
  return list.filter((s, i) => {
    const age = now - s.t;
    if (age <= RECENT || i === list.length - 1) return true;
    const w = age <= VIEW ? 5000 : 10000, k = Math.floor(s.t / w) * 2 + (age <= VIEW ? 1 : 0);
    if (k === slot) return false;
    slot = k;
    return true;
  });
}
// 실패한 요청은 모두, 최근 1분의 요청은 모두
const fewTx = (list, now) => list.filter((x) => x.error || now - x.end <= RECENT);
// 지금 보는 애플리케이션이라도 요청이 아주 많으면 최근 1분보다 앞은 고르게 솎는다 (점이 겹쳐 그림은 같다)
function openTx(list, now) {
  const near = list.filter((x) => x.error || now - x.end <= VIEW);
  if (near.length <= MOST_POINTS) return near;
  const step = Math.ceil(near.length / (MOST_POINTS / 2));
  return near.filter((x, i) => x.error || now - x.end <= RECENT || i % step === 0);
}

function pick(servers, apps, open, now) {
  let ns = 0, np = 0;
  for (const s of servers.values()) ns += s.samples.length;
  for (const a of apps.values()) np += a.tx.length;
  const allS = ns <= MANY_SAMPLES, allP = np <= MANY_POINTS;
  return {
    samplesOf: (n, s) => (allS || open === `server:${n}` ? s.samples : fewSamples(s.samples, now)),
    txOf: (n, a) => (allP ? a.tx : open === `app:${n}` ? openTx(a.tx, now) : fewTx(a.tx, now)),
    all: { server: allS, app: allP },
  };
}
module.exports = { pick, fewSamples, fewTx, openTx };
