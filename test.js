// Jalankan: node test.js  (Google dan database dipalsukan, tanpa internet)
const assert = require('node:assert');
const crypto = require('node:crypto');
const { buatApp, harga } = require('./server');
const { buatGateway } = require('./gateway');

const kunci = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
const g = kunci(), palsu = kunci(), sa = kunci();
const data = {};
const jawab = (x) => ({ ok: true, json: async () => x });
async function ambil(url, o = {}) {
  if (url.includes('securetoken')) return jawab({ k1: g.publicKey });
  if (url.includes('oauth2')) return jawab({ access_token: 'akses' });
  assert.equal(o.headers.Authorization, 'Bearer akses');
  const j = new URL(url).pathname.slice(1).replace('.json', '');
  if (o.method === 'PUT') data[j] = JSON.parse(o.body);
  return jawab(data[j] ?? null);
}
const b = (x) => Buffer.from(JSON.stringify(x)).toString('base64url');
function token(privat, ubah = {}) {
  const t = Math.floor(Date.now() / 1000);
  const isi = b({ alg: 'RS256', kid: 'k1' }) + '.' + b({ aud: 'p', iss: 'https://securetoken.google.com/p', sub: 'user1', iat: t, exp: t + 600, ...ubah });
  return isi + '.' + crypto.sign('RSA-SHA256', Buffer.from(isi), privat).toString('base64url');
}

(async () => {
  // harga: batas jam promo (WIB) dan konsisten dalam satu hari
  const wib = (s) => Date.parse(`2027-01-05T${s}+07:00`);
  assert.equal(harga(wib('14:59:59'), 'r').harga, 5000);
  assert.equal(harga(wib('18:00:00'), 'r').harga, 5000);
  assert.ok([2500, 3000].includes(harga(wib('15:00:00'), 'r').harga));
  assert.equal(harga(wib('15:00:00'), 'r').harga, harga(wib('17:59:59'), 'r').harga);
  const macam = new Set();
  for (let i = 1; i <= 28; i++) macam.add(harga(Date.parse(`2027-02-${String(i).padStart(2, '0')}T16:00:00+07:00`), 'r').harga);
  assert.equal(macam.size, 2);

  assert.throws(() => buatGateway({ GATEWAY: 'percobaan', WEBHOOK_SECRET: 's', NODE_ENV: 'production' }));
  assert.throws(() => buatGateway({}));

  const app = buatApp({ projectId: 'p', dbUrl: 'https://db.test', akun: { client_email: 'a@b', private_key: sa.privateKey }, hargaSecret: 'r', gateway: buatGateway({ GATEWAY: 'percobaan', WEBHOOK_SECRET: 's' }), ambil });
  await new Promise((ok) => app.listen(0, ok));
  const u = 'http://127.0.0.1:' + app.address().port;
  const order = (t) => fetch(u + '/order', { method: 'POST', headers: { Authorization: 'Bearer ' + t } });
  const hook = (d, rahasia = 's') => {
    const body = JSON.stringify(d);
    return fetch(u + '/webhook', { method: 'POST', body, headers: { 'x-signature': crypto.createHmac('sha256', rahasia).update(body).digest('hex') } });
  };

  for (const t of ['', 'a.b.c', token(palsu.privateKey), token(g.privateKey, { aud: 'lain' }), token(g.privateKey, { exp: 1 }), token(g.privateKey, { sub: '../premium' })])
    assert.equal((await order(t)).status, 401);

  const o = await (await order(token(g.privateKey))).json();
  assert.ok(o.qr.startsWith('data:image/'));
  const id = Object.keys(data).find((k) => k.startsWith('orders/')).slice(7);
  assert.equal((await (await order(token(g.privateKey))).json()).qr, o.qr); // tidak membuat pesanan baru

  assert.equal((await hook({ orderId: id, jumlah: o.harga, status: 'lunas' }, 'salah')).status, 401);
  assert.equal((await hook({ orderId: id, jumlah: 1, status: 'lunas' })).status, 400);
  assert.equal((await hook({ orderId: id, jumlah: o.harga, status: 'batal' })).status, 200);
  assert.equal(data['premium/user1'], undefined);
  assert.equal((await hook({ orderId: id, jumlah: o.harga, status: 'lunas' })).status, 200);
  assert.equal((await hook({ orderId: id, jumlah: o.harga, status: 'lunas' })).status, 200);
  assert.equal(data['premium/user1'].aktif, true);
  assert.equal((await (await order(token(g.privateKey))).json()).sudah, true);
  app.close();
  console.log('SEMUA TES LULUS');
})().catch((e) => { console.error(e); process.exit(1); });
