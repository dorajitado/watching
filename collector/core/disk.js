// 디스크가 얼마나 찼나 (%). 리눅스는 디스크의 일부를 관리자 몫으로 떼어 두므로, 쓸 수 있는 공간만 세야 df 와 같은 셈이고 (df 는 올림, 화면은 반올림) "꽉 참"이 100% 가 된다.
// avail 을 보내지 않는 예전 에이전트는 전체 크기로 센다.
module.exports = function diskPct(d) {
  const all = d.avail == null ? d.total : d.used + d.avail;
  return all > 0 ? (d.used / all) * 100 : 0;
};
