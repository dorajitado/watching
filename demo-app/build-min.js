// 데모용 "배포 빌드": src/coupon.js 를 한 줄로 압축해 static/shop.min.js 와 소스맵(.map)을 만든다.
// 실제 프로젝트에서는 webpack · vite · esbuild · terser 같은 도구가 이 일을 하고 같은 형식(.map)을 만들어 준다.
//   node demo-app/build-min.js
const fs = require('node:fs');
const path = require('node:path');
const SRC = 'src/coupon.js';
const source = fs.readFileSync(path.join(__dirname, SRC), 'utf8').replace(/\r\n/g, '\n');
const SHORT = { RATES: 'R', findRate: 'a', sumItems: 'b', applyCoupon: 'c', rate: 'r', total: 't', cart: 'k', code: 'o', i: 'i' };

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const vlq = (n) => { let v = n < 0 ? (-n << 1) | 1 : n << 1, out = ''; do { let d = v & 31; v >>>= 5; if (v) d |= 32; out += B64[d]; } while (v); return out; };

let out = '';
const names = [], segs = [];
let last = [0, 0, 0, 0]; // 앞 조각의 [압축 글자 위치, 원본 줄, 원본 글자, 이름 번호]
let prevWord = false;
source.split('\n').forEach((line, lineNo) => {
  if (/^\s*\/\//.test(line)) return;
  const re = /('(?:[^'\\]|\\.)*')|([A-Za-z_$][\w$]*)|(\d+(?:\.\d+)?)|(\s+)|([^\sA-Za-z_$\d'])/g;
  let m, before = '';
  while ((m = re.exec(line))) {
    if (m[4]) continue;
    const word = !!(m[2] || m[3]);
    let text = m[0], nameIdx = -1;
    if (m[2] && SHORT[m[2]] && before !== '.') {
      text = SHORT[m[2]];
      nameIdx = names.indexOf(m[2]);
      if (nameIdx < 0) nameIdx = names.push(m[2]) - 1;
    }
    if (word && prevWord) out += ' ';
    const seg = [out.length - last[0], 0, lineNo - last[1], m.index - last[2]];
    if (nameIdx >= 0) { seg.push(nameIdx - last[3]); last[3] = nameIdx; }
    last[0] = out.length; last[1] = lineNo; last[2] = m.index;
    segs.push(seg.map(vlq).join(''));
    out += text;
    prevWord = word;
    before = m[0];
  }
});
fs.mkdirSync(path.join(__dirname, 'static'), { recursive: true });
fs.writeFileSync(path.join(__dirname, 'static', 'shop.min.js'), out + '\n');
fs.writeFileSync(path.join(__dirname, 'static', 'shop.min.js.map'), JSON.stringify({ version: 3, file: 'shop.min.js', sources: [SRC], sourcesContent: [source], names, mappings: segs.join(',') }));
console.log(`shop.min.js ${out.length}자 · 소스맵 조각 ${segs.length}개`);
