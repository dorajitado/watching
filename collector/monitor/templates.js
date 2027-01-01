// 미들웨어 템플릿: 제품 하나 = JSON 파일 하나. 무엇을 읽어 어떻게 보여 주고 언제 알릴지만 적혀 있고, 실행되는 코드는 들어가지 않는다.
//   collector/templates/        기본으로 들어 있는 것
//   <저장 폴더>/templates/      직접 만든 것 (collector/data/templates). 같은 이름이면 이쪽을 쓴다
// 파일을 넣거나 고치면 다시 켜지 않아도 몇 초 안에 반영된다. 잘못 적은 파일은 건너뛰고, 이유를 "대상 추가" 화면에 보여 준다.
const fs = require('node:fs');
const path = require('node:path');
const { READ, CMP } = require('./prom');

const CATS = ['web', 'queue', 'data', 'cont', 'etc'];
const ID = /^[a-z][A-Za-z0-9]{0,30}$/;
const obj = (v) => !!v && typeof v === 'object' && !Array.isArray(v);
const LEVELS = ['warning', 'serious', 'critical'];

// 맞게 적었는지 본다. 틀렸으면 어디가 틀렸는지 적힌 글을, 맞으면 '' 을 돌려준다.
function check(t) {
  if (!obj(t) || typeof t.name !== 'string' || !t.name) return 'name(제품 이름)이 없습니다';
  if (t.cat != null && !CATS.includes(t.cat)) return `cat 은 ${CATS.join(' · ')} 중 하나입니다`;
  // logs: 로그를 잇는 화면에 보여 줄 안내 { files: 흔한 파일 자리, format: { text, code }, trace: { text, code } }
  if (t.logs != null) {
    const tip = (x) => x == null || (obj(x) && typeof x.text === 'string' && typeof x.code === 'string');
    if (!obj(t.logs) || !(t.logs.files == null || (Array.isArray(t.logs.files) && t.logs.files.every((f) => typeof f === 'string'))) || !tip(t.logs.format) || !tip(t.logs.trace)) return 'logs 는 files(글자 목록) · format · trace({ text, code })로 적습니다';
  }
  if (t.guide || t.pick) return '';
  if (!READ[t.read]) return `read 는 ${Object.keys(READ).join(' · ')} 중 하나입니다`;
  if (typeof t.path !== 'string' || t.path[0] !== '/') return 'path 는 /metrics 처럼 / 로 시작합니다';
  if (!obj(t.values) || !Object.keys(t.values).length) return 'values(읽을 값)가 없습니다';
  const cols = t.table ? (Array.isArray(t.table.cols) ? t.table.cols.map((c) => c && c.id) : []) : [];
  const spec = (s, where, before) => {
    if (!obj(s)) return `${where}: 모양이 잘못되었습니다`;
    if (s.metric) return [].concat(s.metric).every((n) => typeof n === 'string') ? (s.calc == null || ['now', 'rate', 'recent', 'resets', 'avg'].includes(s.calc) ? '' : `${where}: calc 는 now · rate · recent · resets · avg 중 하나입니다`) : `${where}: metric 은 글자입니다`;
    const from = s.pct || s.per || s.minus || s.plus;
    if (from) return Array.isArray(from) && from.length > 1 && from.every((x) => before.includes(x)) ? '' : `${where}: 앞에서 정한 값만 쓸 수 있습니다 (${[].concat(from).filter((x) => !before.includes(x)).join(', ')})`;
    if (s.rows) return conds(s.rows, where);
    return `${where}: metric · pct · per · minus · plus · rows 중 하나가 있어야 합니다`;
  };
  const alertIds = (Array.isArray(t.alerts) ? t.alerts : []).map((a) => a && a.id);
  const conds = (list, where) => (Array.isArray(list) && list.every((c) => Array.isArray(c) && cols.includes(c[0]) && CMP[c[1]] && (Number.isFinite(c[2]) || (typeof c[2] === 'string' && alertIds.includes(c[2].slice(1))))) ? '' : `${where}: 표에 있는 칸으로 [칸, 비교, 숫자] 처럼 적습니다`);
  let bad = '';
  if (t.table) {
    if (!cols.length || !Array.isArray(t.table.by) || !t.table.by.length) return 'table 에는 by(묶을 라벨)와 cols(칸)가 있어야 합니다';
    t.table.cols.forEach((c, i) => { bad = bad || (ID.test(c && c.id) ? spec(c, `table 의 ${c.id}`, cols.slice(0, i)) : 'table 의 칸 id 는 영문자로 시작합니다'); });
    for (const s of t.table.states || []) bad = bad || conds(s && s.if, 'table 의 states');
  }
  const ids = Object.keys(t.values);
  ids.forEach((id, i) => { bad = bad || (ID.test(id) ? spec(t.values[id], `values 의 ${id}`, ids.slice(0, i)) : `values 의 이름 "${id}" 은(는) 영문자로 시작하는 짧은 이름이어야 합니다`); });
  for (const id of ids) for (const k of ['title', 'unit']) if (obj(t.values[id]) && t.values[id][k] != null && typeof t.values[id][k] !== 'string') bad = bad || `values 의 ${id}: ${k} 은(는) 글자입니다`;
  for (const k of ['kpis', 'charts']) for (const c of Array.isArray(t[k]) ? t[k] : []) if (!c || !ids.includes(c.value) || (c.of && !ids.includes(c.of))) bad = bad || `${k}: values 에 없는 값을 쓰고 있습니다 (${c && (ids.includes(c.value) ? c.of : c.value)})`;
  if (!Array.isArray(t.charts) || !t.charts.length || t.charts.length > 8) bad = bad || 'charts(그래프)는 1개에서 8개까지입니다';
  for (const a of Array.isArray(t.alerts) ? t.alerts : []) {
    if (!a || !ID.test(a.id) || a.id === 'down' || !a.title) bad = bad || 'alerts 에는 id 와 title 이 있어야 합니다 (down 은 쓸 수 없는 이름)';
    else if (a.level && !LEVELS.includes(a.level)) bad = bad || `alerts 의 ${a.id}: level 은 ${LEVELS.join(' · ')} 중 하나입니다`;
    else if (a.rows) bad = bad || conds(a.rows, `alerts 의 ${a.id}`);
    else if (a.gone) bad = bad || (t.table ? '' : `alerts 의 ${a.id}: gone 은 table 이 있을 때만 쓸 수 있습니다`);
    else if (!ids.includes(a.value) || !(a.op === 'drop' || (CMP[a.op] && Number.isFinite(a.limit)))) bad = bad || `alerts 의 ${a.id}: value · op · limit 를 확인하세요`;
  }
  if (t.unnamed && !['metric', 'id', 'text', 'none'].every((k) => typeof t.unnamed[k] === 'string')) bad = bad || 'unnamed 에는 metric · id · text · none 이 있어야 합니다';
  for (const id of t.need || []) if (!ids.includes(id)) bad = bad || `need: values 에 없는 값입니다 (${id})`;
  return bad;
}

module.exports = function createTemplates(dirs) {
  let list = new Map(), errors = [], at = 0, sign = '';
  function load() {
    if (Date.now() - at < 3000 && at) return;
    at = Date.now();
    const files = [];
    for (const [i, dir] of dirs.entries()) { let names = []; try { names = fs.readdirSync(dir); } catch { continue; } for (const n of names.filter((x) => x.endsWith('.json')).sort()) { try { files.push([path.join(dir, n), n, fs.statSync(path.join(dir, n)).mtimeMs, i > 0]); } catch { } } }
    const now = JSON.stringify(files);
    if (now === sign) return; // 바뀐 파일이 없다
    sign = now;
    const next = new Map(), bad = [];
    for (const [full, file, , own] of files) {
      const id = file.slice(0, -5);
      try {
        if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(id)) throw new Error('파일 이름은 영문 소문자 · 숫자 · - 만 쓸 수 있습니다');
        const raw = fs.readFileSync(full, 'utf8').replace(/^\ufeff/, ''), t = JSON.parse(raw), why = check(t);
        if (why) throw new Error(why);
        next.set(id, { ...t, id, raw, own }); // own: 고객이 직접 만든 것
      } catch (e) { bad.push({ file, error: String(e.message || e).slice(0, 200) }); console.error(`템플릿을 읽지 못했습니다: ${full} — ${e.message}`); }
    }
    list = next;
    errors = bad;
  }
  return {
    all: () => { load(); return [...list.values()]; },
    get: (id) => { load(); return list.get(id) || null; },
    errors: () => { load(); return errors; },
  };
};
module.exports.check = check;
