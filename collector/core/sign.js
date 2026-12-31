// 에이전트 자동 업데이트의 서명. 에이전트는 설치할 때 받은 공개 열쇠로, 받은 파일이 정말 이 수집 서버가 준 것인지 확인한다.
// 비밀 열쇠는 저장 파일 안에 둔다: 예비 서버와 백업에도 함께 가므로, 서버를 옮겨도 설치된 에이전트가 계속 믿는다.
const crypto = require('node:crypto');

module.exports = function createSign(storage) {
  let k = storage.getSetting('updateKey');
  if (!k) {
    const p = crypto.generateKeyPairSync('ed25519');
    k = { pub: p.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'), key: p.privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64') };
    storage.setSetting('updateKey', k);
  }
  const key = crypto.createPrivateKey({ key: Buffer.from(k.key, 'base64'), type: 'pkcs8', format: 'der' });
  // 파일 이름과 시각도 함께 서명한다: 다른 파일이나 예전 파일로 바꿔치기하지 못하게
  const headers = (name, body) => { const at = Date.now(); return { 'x-watching-signed-at': String(at), 'x-watching-sign': crypto.sign(null, Buffer.from(`${name}\n${at}\n${body}`), key).toString('base64') }; };
  return { pub: k.pub, headers };
};
