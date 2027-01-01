// 성공률을 글로: 한 번이라도 실패했으면 반올림해서 100% 라고 하지 않는다 (버린다)
const upText = (v) => (v == null ? '–' : v >= 100 ? '100%' : (Math.floor(v * 100 + 1e-6) / 100).toFixed(2) + '%');
module.exports = { upText };
