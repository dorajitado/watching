// 데모 쇼핑몰과 결제를 함께 띄운다. 수집 서버(node start.js)를 먼저 켜 둔다.
const { spawn } = require('node:child_process');
const path = require('node:path');

const kids = ['app.js', 'pay.js'].map((f) => spawn(process.execPath, [path.join(__dirname, f)], { stdio: 'inherit' }));
const stop = () => { for (const k of kids) k.kill(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
