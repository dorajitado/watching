// QR 코드 그리기 (인증 앱에 등록할 주소용). 바이트 방식 · 오류 복원 M · 버전 1~10 (213바이트까지).
// 돌려주는 값은 줄마다 '1'(검은 칸)과 '0'(흰 칸)을 이은 글자들이다.
const BLOCKS = [null, // 버전마다 [오류 복원 바이트 수, [묶음 수, 묶음마다 데이터 바이트] ...]
  [10, [1, 16]], [16, [1, 28]], [26, [1, 44]], [18, [2, 32]], [24, [2, 43]], [16, [4, 27]], [18, [4, 31]], [22, [2, 38], [2, 39]], [22, [3, 36], [2, 37]], [26, [4, 43], [1, 44]]];
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];

const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = EXP[i + 255] = x; LOG[x] = i; x = (x << 1) ^ (x & 128 ? 0x11d : 0); }
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
function ecOf(data, n) {
  let gen = [1];
  for (let i = 0; i < n; i++) { const next = [...gen, 0]; gen.forEach((g, j) => { next[j + 1] ^= mul(g, EXP[i]); }); gen = next; }
  const rem = [...data, ...Array(n).fill(0)];
  for (let i = 0; i < data.length; i++) { const f = rem[i]; if (f) for (let j = 0; j <= n; j++) rem[i + j] ^= mul(gen[j], f); }
  return rem.slice(data.length);
}
const bch = (v, poly, n) => { let r = v << n; const top = 31 - Math.clz32(poly); while (r && 31 - Math.clz32(r) >= top) r ^= poly << (31 - Math.clz32(r) - top); return (v << n) | r; };
const MASK = [(r, c) => (r + c) % 2, (r) => r % 2, (r, c) => c % 3, (r, c) => (r + c) % 3, (r, c) => ((r >> 1) + Math.floor(c / 3)) % 2, (r, c) => ((r * c) % 2) + ((r * c) % 3), (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2, (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2];

function qr(text) {
  const bytes = Buffer.from(text);
  let ver = 1, cap = 0;
  for (; ver <= 10; ver++) { cap = BLOCKS[ver].slice(1).reduce((s, [n, k]) => s + n * k, 0); if (bytes.length + (ver > 9 ? 3 : 2) <= cap) break; }
  if (ver > 10) throw new Error('QR 코드에 담기에 너무 깁니다');
  // 1. 데이터를 바이트로: 방식(0100) + 길이 + 내용 + 채움
  let bits = '0100' + bytes.length.toString(2).padStart(ver > 9 ? 16 : 8, '0') + [...bytes].map((b) => b.toString(2).padStart(8, '0')).join('');
  bits += '0'.repeat(Math.min(4, cap * 8 - bits.length));
  bits += '0'.repeat((8 - (bits.length % 8)) % 8);
  const data = bits.match(/.{8}/g).map((b) => parseInt(b, 2));
  for (let i = 0; data.length < cap; i++) data.push(i % 2 ? 0x11 : 0xec);
  // 2. 묶음으로 나눠 오류 복원 바이트를 붙이고 번갈아 놓는다
  const [ecn, ...groups] = BLOCKS[ver], parts = [];
  let at = 0;
  for (const [n, k] of groups) for (let i = 0; i < n; i++) { parts.push(data.slice(at, at + k)); at += k; }
  const ecs = parts.map((p) => ecOf(p, ecn)), out = [];
  for (let i = 0; i < Math.max(...parts.map((p) => p.length)); i++) for (const p of parts) if (i < p.length) out.push(p[i]);
  for (let i = 0; i < ecn; i++) for (const e of ecs) out.push(e[i]);
  const stream = out.map((b) => b.toString(2).padStart(8, '0')).join('');
  // 3. 정해진 무늬
  const N = ver * 4 + 17, m = Array.from({ length: N }, () => Array(N).fill(0)), fixed = Array.from({ length: N }, () => Array(N).fill(false));
  const put = (r, c, v) => { if (r >= 0 && c >= 0 && r < N && c < N) { m[r][c] = v ? 1 : 0; fixed[r][c] = true; } };
  for (const [r0, c0] of [[0, 0], [0, N - 7], [N - 7, 0]]) for (let r = -1; r < 8; r++) for (let c = -1; c < 8; c++) { const d = Math.max(Math.abs(r - 3), Math.abs(c - 3)); put(r0 + r, c0 + c, d !== 2 && d !== 4); }
  for (let i = 8; i < N - 8; i++) { put(6, i, i % 2 === 0); put(i, 6, i % 2 === 0); }
  for (const r0 of ALIGN[ver]) for (const c0 of ALIGN[ver]) if (![r0, c0].every((x) => x === 6 || x === N - 7) || (r0 === N - 7 && c0 === N - 7)) for (let r = -2; r < 3; r++) for (let c = -2; c < 3; c++) put(r0 + r, c0 + c, Math.max(Math.abs(r), Math.abs(c)) !== 1);
  const format = (g, mask, set) => {
    const f = bch(mask, 0x537, 10) ^ 0x5412; // 오류 복원 M 의 표시는 00 이라 가림 번호만 남는다
    for (let i = 0; i < 15; i++) {
      const v = (f >> i) & 1;
      set(g, i < 6 ? i : i < 8 ? i + 1 : N - 15 + i, 8, v);
      set(g, 8, i < 8 ? N - 1 - i : i < 9 ? 7 : 14 - i, v);
    }
    set(g, N - 8, 8, 1);
  };
  format(m, 0, (g, r, c, v) => put(r, c, v)); // 자리만 잡아 둔다
  if (ver > 6) { const v = bch(ver, 0x1f25, 12); for (let i = 0; i < 18; i++) { const a = Math.floor(i / 3), b = N - 11 + (i % 3); put(a, b, (v >> i) & 1); put(b, a, (v >> i) & 1); } }
  // 4. 데이터를 오른쪽 아래에서부터 두 칸씩 지그재그로 채운다
  let k = 0, up = true;
  for (let c = N - 1; c > 0; c -= 2, up = !up) {
    if (c === 6) c--;
    for (let i = 0; i < N; i++) { const r = up ? N - 1 - i : i; for (const cc of [c, c - 1]) if (!fixed[r][cc]) m[r][cc] = Number(stream[k++] || 0); }
  }
  // 5. 가림 무늬 여덟 가지 중 가장 읽기 쉬운 것을 고른다
  let best = null;
  MASK.forEach((f, mask) => {
    const g = m.map((row, r) => row.map((v, c) => (!fixed[r][c] && f(r, c) === 0 ? v ^ 1 : v)));
    format(g, mask, (x, r, c, v) => { x[r][c] = v; });
    const rows = g.map((r) => r.join('')), cols = g.map((_, c) => g.map((r) => r[c]).join(''));
    let bad = 0;
    for (const s of [...rows, ...cols]) { for (const run of s.match(/0{5,}|1{5,}/g) || []) bad += run.length - 2; for (let i = 0; i + 11 <= N; i++) if (['10111010000', '00001011101'].includes(s.slice(i, i + 11))) bad += 40; }
    for (let r = 1; r < N; r++) for (let c = 1; c < N; c++) if (g[r][c] === g[r - 1][c] && g[r][c] === g[r][c - 1] && g[r][c] === g[r - 1][c - 1]) bad += 3;
    bad += Math.floor(Math.abs((rows.join('').replace(/0/g, '').length / (N * N)) * 100 - 50) / 5) * 10;
    if (!best || bad < best.bad) best = { bad, rows };
  });
  return best.rows;
}
module.exports = { qr };
