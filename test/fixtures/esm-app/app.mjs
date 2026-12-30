// ESM 애플리케이션: import 로 pg · mysql2/promise · http 를 쓴다
import http, { request as httpRequest } from 'node:http';
import pg from 'pg';
import { Pool } from 'pg';
import mysql from 'mysql2/promise';
const pool = new Pool({ database: 'shop', host: 'dbhost' });
const my = await mysql.createConnection({});
process.on('uncaughtException', (e) => console.log('APP uncaughtException:', e.message));
const srv = http.createServer(async (req, res) => {
  if (req.url === '/boom') throw new Error('handler exploded');
  if (req.url === '/undef') { try { await my.execute('SELECT * FROM p WHERE id = ?', [undefined]); } catch (e) { res.statusCode = 400; return res.end('caught: ' + e.message); } }
  if (req.url === '/out') { return new Promise((ok) => httpRequest(`http://127.0.0.1:${srv.address().port}/pong`, (r) => { r.resume(); r.on('end', () => { res.end('out ok'); ok(); }); }).end()); }
  if (req.url === '/pong') return res.end('pong');
  const c = new pg.Client({});
  await c.query("SELECT * FROM users WHERE name = 'O\\'Brien' AND age = 41");
  await pool.query('SELECT 1 FROM orders WHERE id = $1', [7]);
  await my.query("SELECT * FROM points WHERE who = 'kim\\'s' AND n = 3");
  res.end('ok');
});
srv.listen(0, async () => {
  const base = `http://127.0.0.1:${srv.address().port}`;
  const get = (p) => new Promise((ok) => { const t = setTimeout(() => ok('TIMEOUT(응답 없음)'), 1500); fetch(base + p).then((r) => r.text()).then((x) => { clearTimeout(t); ok(x); }, (e) => { clearTimeout(t); ok('ERR ' + e.message); }); });
  console.log('/ ->', await get('/'));
  console.log('/undef ->', await get('/undef'));
  console.log('/out ->', await get('/out'));
  console.log('/boom ->', await get('/boom'));
  setTimeout(() => process.exit(0), 2500);
});
