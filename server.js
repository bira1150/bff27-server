// Server pembayaran BFF27. Tanpa paket tambahan, butuh Node 18+.
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');

const NORMAL = 5000;
const b64 = (x) => Buffer.from(x).toString('base64url');

// Promo 15.00-18.00 WIB (UTC+7); harga promo tetap sama sepanjang satu hari.
function harga(sekarang, rahasia) {
  const wib = new Date(sekarang + 7 * 3600e3);
  const jam = wib.getUTCHours();
  if (jam < 15 || jam >= 18) return { harga: NORMAL, normal: NORMAL, promo: false };
  const acak = crypto.createHmac('sha256', rahasia).update(wib.toISOString().slice(0, 10)).digest()[0];
  return { harga: acak % 2 ? 3000 : 2500, normal: NORMAL, promo: true, sampai: '18.00' };
}

// buatLayani: logika HTTP murni (req/res), dipakai oleh buatApp (server biasa)
// maupun oleh netlify/functions/api.js (tanpa server TCP). Jangan diubah terpisah
// dari buatApp, supaya keduanya selalu berperilaku sama.
function buatLayani({ projectId, dbUrl, akun, hargaSecret, gateway, ambil = fetch, jam = Date.now }) {
  let sertifikat = null, sertifikatSampai = 0, akses = null, aksesSampai = 0;
  const pesanan = new Map(); // uid -> QRIS yang masih berlaku, supaya tidak dibuat berulang

  async function verifikasi(token) {
    const [h, p, t] = String(token).split('.');
    const kepala = JSON.parse(Buffer.from(h, 'base64url'));
    const isi = JSON.parse(Buffer.from(p, 'base64url'));
    if (kepala.alg !== 'RS256') throw new Error('alg');
    if (jam() > sertifikatSampai) {
      const r = await ambil('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
      if (!r.ok) throw new Error('sertifikat');
      sertifikat = await r.json();
      sertifikatSampai = jam() + 3600e3;
    }
    if (!Object.hasOwn(sertifikat, kepala.kid)) throw new Error('kid');
    const sah = crypto.verify('RSA-SHA256', Buffer.from(h + '.' + p),
      crypto.createPublicKey(sertifikat[kepala.kid]), Buffer.from(t || '', 'base64url'));
    const detik = jam() / 1000;
    if (!sah || isi.aud !== projectId || isi.iss !== 'https://securetoken.google.com/' + projectId ||
        !(isi.exp > detik) || !(isi.iat <= detik + 60) || typeof isi.sub !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(isi.sub)) throw new Error('token');
    return isi.sub;
  }

  async function tokenAkses() {
    if (jam() < aksesSampai) return akses;
    const detik = Math.floor(jam() / 1000);
    const isi = b64(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64(JSON.stringify({
      iss: akun.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.database https://www.googleapis.com/auth/userinfo.email',
      aud: 'https://oauth2.googleapis.com/token', iat: detik, exp: detik + 3600,
    }));
    const tanda = crypto.sign('RSA-SHA256', Buffer.from(isi), akun.private_key).toString('base64url');
    const r = await ambil('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: isi + '.' + tanda }).toString(),
    });
    if (!r.ok) throw new Error('akses database ditolak');
    akses = (await r.json()).access_token;
    aksesSampai = jam() + 3300e3;
    return akses;
  }

  async function db(jalur, metode = 'GET', data) {
    const r = await ambil(`${dbUrl}/${jalur}.json`, {
      method: metode,
      headers: { Authorization: 'Bearer ' + await tokenAkses(), 'Content-Type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    if (!r.ok) throw new Error('database ' + r.status);
    return r.json();
  }

  const badan = (req) => new Promise((ok, gagal) => {
    const bagian = []; let n = 0;
    req.on('data', (c) => { n += c.length; if (n > 65536) { req.destroy(); gagal(new Error('terlalu besar')); } else bagian.push(c); });
    req.on('end', () => ok(Buffer.concat(bagian)));
    req.on('error', gagal);
  });

  async function layani(req, res) {
    const kirim = (kode, data) => {
      res.writeHead(kode, {
        'Content-Type': 'application/json', 'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Authorization',
      });
      res.end(JSON.stringify(data));
    };
    const jalur = req.url.split('?')[0];
    if (req.method === 'OPTIONS') return kirim(204, {});
    if (req.method === 'GET' && jalur === '/harga') return kirim(200, harga(jam(), hargaSecret));

    if (req.method === 'POST' && jalur === '/order') {
      let uid;
      try { uid = await verifikasi((req.headers.authorization || '').replace(/^Bearer /, '')); }
      catch { return kirim(401, { galat: 'login tidak sah' }); }
      if ((await db('premium/' + uid))?.aktif) return kirim(200, { sudah: true });
      const h = harga(jam(), hargaSecret).harga;
      let p = pesanan.get(uid);
      if (!p || p.harga !== h || jam() > p.kedaluwarsa - 60e3) {
        const orderId = 'BFF' + crypto.randomBytes(12).toString('hex');
        // Disimpan sebelum QRIS dibuat, supaya webhook selalu menemukan pesanannya.
        await db('orders/' + orderId, 'PUT', { uid, harga: h, status: 'menunggu', dibuat: jam() });
        const q = await gateway.buatQris({ orderId, jumlah: h });
        if (q.ref) { if (!/^[A-Za-z0-9_-]{1,128}$/.test(q.ref)) throw new Error('ref'); await db('gw/' + q.ref, 'PUT', orderId); }
        p = { harga: h, total: q.total || h, qr: q.qr, kedaluwarsa: q.kedaluwarsa };
        pesanan.set(uid, p);
      }
      return kirim(200, p);
    }

    if (req.method === 'POST' && jalur === '/webhook') {
      const w = await gateway.bacaWebhook(req.headers, await badan(req)); // null = tanda tangan salah
      if (!w) return kirim(401, { galat: 'tanda tangan salah' });
      if (!w.lunas) return kirim(200, { ok: true });
      if (w.ref) w.orderId = /^[A-Za-z0-9_-]{1,128}$/.test(w.ref) ? await db('gw/' + w.ref) : null;
      if (!/^BFF[0-9a-f]{24}$/.test(w.orderId)) return kirim(404, { galat: 'pesanan tidak dikenal' });
      const o = await db('orders/' + w.orderId);
      if (!o) return kirim(404, { galat: 'pesanan tidak dikenal' });
      if (w.jumlah !== o.harga) return kirim(400, { galat: 'jumlah tidak cocok' });
      // Aman diulang: gateway boleh mengirim webhook yang sama lebih dari sekali.
      await db('premium/' + o.uid, 'PUT', { aktif: true, orderId: w.orderId, harga: o.harga, waktu: jam() });
      await db(`orders/${w.orderId}/status`, 'PUT', 'lunas');
      pesanan.delete(o.uid);
      return kirim(200, { ok: true });
    }
    kirim(404, { galat: 'tidak ada' });
  }

  return layani;
}

function buatApp(opsi) {
  const layani = buatLayani(opsi);
  return http.createServer((req, res) => layani(req, res).catch((e) => {
    console.error(e.message);
    if (!res.headersSent) res.writeHead(500, { 'Access-Control-Allow-Origin': '*' });
    res.end();
  }));
}

module.exports = { buatApp, buatLayani, harga };

if (require.main === module) {
  const wajib = (n) => { if (!process.env[n]) { console.error('Variabel ' + n + ' belum diisi'); process.exit(1); } return process.env[n]; };
  buatApp({
    projectId: wajib('FIREBASE_PROJECT_ID'),
    dbUrl: wajib('FIREBASE_DB_URL'),
    akun: (() => { const v = wajib('GOOGLE_SERVICE_ACCOUNT'); try { return JSON.parse(v); } catch { return JSON.parse(fs.readFileSync(v, 'utf8')); } })(),
    hargaSecret: wajib('HARGA_SECRET'),
    gateway: require('./gateway').buatGateway(process.env),
  }).listen(process.env.PORT || 3000, () => console.log('Server BFF27 jalan'));
}
