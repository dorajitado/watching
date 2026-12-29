// 부하 흉내: 가상 서버에서 "무언가 돌고 있는" 상황을 만든다. 실제 업무 프로그램이 아니다.
//  - 평소에는 가볍게 돌다가, 1~2분마다 10~20초 동안 CPU를 많이 쓰는 배치 작업을 흉내 낸다.
//  - 메모리는 천천히 늘었다가 한 번에 비워진다.
const rand = (a, b) => a + Math.random() * (b - a);
const hold = [];

function burn(ms) {
  const end = Date.now() + ms;
  let x = 0;
  while (Date.now() < end) x += Math.sqrt(Math.random());
  return x;
}

// 평소 부하: 100ms 마다 5~15ms 계산
setInterval(() => burn(rand(5, 15)), 100);

// 배치 작업: 일정 시간 동안 한 코어를 거의 다 쓴다
function batch() {
  const until = Date.now() + rand(10000, 20000);
  console.log('배치 작업 시작');
  const step = () => {
    burn(180);
    if (Date.now() < until) setTimeout(step, 20);
    else {
      console.log('배치 작업 종료');
      setTimeout(batch, rand(60000, 120000));
    }
  };
  step();
}
setTimeout(batch, 30000);

// 메모리: 2초마다 8MB씩 쌓다가 400MB 를 넘으면 비운다
setInterval(() => {
  hold.push(Buffer.alloc(8 * 1024 * 1024, 1));
  if (hold.length > 50) hold.length = 0;
}, 2000);

console.log('부하 흉내 시작');
