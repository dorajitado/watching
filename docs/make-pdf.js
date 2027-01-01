// 사용자 가이드(web/guide)를 PDF 로 만든다: node docs/make-pdf.js [크롬 실행 파일]
// 글을 고치면 다시 돌려 docs/watching-guide.pdf 도 함께 올린다. 화면의 "사용자 가이드"와 글 · 사진이 같다.
// 따로 설치할 것은 없고 크롬(또는 엣지 · 크로미움)만 있으면 된다.
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const { spawnSync } = require('node:child_process');
const G = require('../web/views/guide/guide-md.js');

const SRC = path.join(__dirname, '..', 'web', 'guide'), OUT = path.join(__dirname, 'watching-guide.pdf');
const CHROME = [process.argv[2], process.env.CHROME, 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/opt/pw-browsers/chromium'].find((p) => p && fs.existsSync(p));
if (!CHROME) { console.error('크롬을 찾지 못했습니다. 실행 파일의 경로를 적어 주세요: node docs/make-pdf.js <경로>'); process.exit(1); }

const read = (c) => fs.readFileSync(path.join(SRC, `${c}.md`), 'utf8');
const body = G.IDS.map((c) => `<section>${G.html(read(c), { eager: true })}</section>`).join('\n')
  .replace(/href="#\/guide\/([\w-]+)"/g, 'href="#g-$1"').replace(/<a class="ganchor"[^>]*>#<\/a>/g, '').replace(/<button class="chip"[^>]*>복사<\/button>/g, '')
  .replace(/<a class="gopen"[^>]*>(.*?)<\/a>/g, '<b class="gopen">$1</b>')
  .replace(/src="guide\/img\/([\w.-]+)"/g, (_, f) => `src="data:image/webp;base64,${fs.readFileSync(path.join(SRC, 'img', f)).toString('base64')}"`);
const toc = G.CHAPTERS.map(([group, ids]) => `<h3>${group}</h3><ol>${ids.map((c) => { const [top, ...rest] = G.sections(read(c), c); return `<li><a href="#g-${top.id}"><b>${G.esc(top.title)}</b></a><span>${rest.map((s) => (s.id ? `<a href="#g-${s.id}">${G.esc(s.title)}</a>` : G.esc(s.title))).join(' · ')}</span></li>`; }).join('')}</ol>`).join('');
const page = `<!doctype html><html lang="ko"><head><meta charset="utf-8"><title>Watching 사용자 가이드</title><style>
@page { size: A4; margin: 16mm 15mm; }
body { font: 10.3pt/1.65 "Malgun Gothic", "맑은 고딕", "Apple SD Gothic Neo", "Noto Sans CJK KR", sans-serif; color: #1c1f24; word-break: keep-all; overflow-wrap: anywhere; }
section { break-before: page; } a { color: #1c5fc4; text-decoration: none; }
h1 { font-size: 20pt; margin: 0 0 8px; } h2 { font-size: 14pt; margin: 24px 0 6px; padding-bottom: 3px; border-bottom: 2px solid #2f6fed; break-after: avoid; } h3 { font-size: 11.5pt; margin: 15px 0 4px; break-after: avoid; }
p { margin: 5px 0; } ol, ul { margin: 5px 0; padding-left: 22px; } .toc span { display: block; font-size: 9pt; color: #5b6470; } .toc span a { color: inherit; }
figure { margin: 9px 0; break-inside: avoid; } .gimg { display: block; width: 100%; padding: 0; border: 0; background: none; } .gimg img { display: block; max-width: 100%; max-height: 165mm; width: auto; height: auto; margin: 0 auto; border: 1px solid #c9d0da; border-radius: 5px; } figcaption { font-size: 9pt; color: #5b6470; text-align: center; margin-top: 3px; }
pre { background: #f3f5f8; border: 1px solid #dde2ea; border-radius: 5px; padding: 7px 10px; font: 8.6pt/1.5 Consolas, "D2Coding", monospace; white-space: pre-wrap; word-break: break-all; margin: 6px 0; } code { font: 9.2pt Consolas, "D2Coding", monospace; background: #f3f5f8; padding: 0 3px; border-radius: 3px; }
table { border-collapse: collapse; width: 100%; margin: 8px 0; } tr { break-inside: avoid; } th, td { border: 1px solid #d5dae3; padding: 4px 7px; text-align: left; vertical-align: top; font-size: 9.3pt; } th { background: #eef2f8; }
.gdn { border-left: 4px solid #2f6fed; background: #f4f7fd; padding: 5px 11px; margin: 9px 0; break-inside: avoid; } .gdn.warn { border-left-color: #c9820a; background: #fdf7ea; } .gui { border: 1px solid #c9d0da; border-radius: 4px; padding: 0 4px; font-size: 9.4pt; }
</style></head><body><h1>Watching 사용자 가이드</h1><p>대시보드 왼쪽 아래의 "사용자 가이드"와 같은 글입니다. 대시보드에서는 메뉴 이름을 눌러 그 화면을 바로 열 수 있습니다.</p><div class="toc">${toc}</div>${body}
<script>
// PDF 에는 webp 가 들어가지 못해 풀린 채로 커진다: 종이에 알맞은 크기의 JPEG 로 바꿔 넣는다
for (const i of document.images) { const r = Math.min(1, 1050 / i.naturalWidth), c = document.createElement('canvas'); c.width = Math.round(i.naturalWidth * r); c.height = Math.round(i.naturalHeight * r); c.getContext('2d').drawImage(i, 0, 0, c.width, c.height); i.src = c.toDataURL('image/jpeg', 0.6); }
</script></body></html>`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'watching-pdf-')), file = path.join(dir, 'guide.html');
try {
  fs.writeFileSync(file, page.replace('<script>', '<script>addEventListener("load", () => {').replace('</script></body>', '});</script></body>'));
  const r = spawnSync(CHROME, ['--headless', '--no-sandbox', '--disable-gpu', `--user-data-dir=${path.join(dir, 'p')}`, '--no-pdf-header-footer', '--virtual-time-budget=20000', `--print-to-pdf=${OUT}`, `file://${file.replace(/\\/g, '/').replace(/^(?=[A-Za-z]:)/, '/')}`], { encoding: 'utf8', timeout: 110_000 });
  if (r.status !== 0) { console.error(r.stderr || r.error); process.exit(1); }
  console.log(`${OUT} · ${(fs.statSync(OUT).size / 1048576).toFixed(1)}MB`);
} finally { fs.rmSync(dir, { recursive: true, force: true }); }
