// SATU-SATUNYA file yang diganti sesuai payment gateway.
// buatQris({orderId, jumlah}) -> { qr: URL/data-URL gambar QR, kedaluwarsa: milidetik }
// bacaWebhook(headers, badanMentah) -> null jika tanda tangan salah,
//                                      atau { orderId, jumlah, lunas }
const crypto = require('node:crypto');

function percobaan(env) {
  if (env.NODE_ENV === 'production') throw new Error('Gateway percobaan tidak boleh dipakai di production');
  if (!env.WEBHOOK_SECRET) throw new Error('WEBHOOK_SECRET belum diisi');
  return {
    async buatQris({ orderId, jumlah }) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="260" height="260"><rect width="260" height="260" fill="#fff"/><text x="130" y="110" text-anchor="middle" font-size="18">QRIS PERCOBAAN</text><text x="130" y="145" text-anchor="middle" font-size="18">Rp${jumlah}</text><text x="130" y="180" text-anchor="middle" font-size="9">${orderId}</text></svg>`;
      return { qr: 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64'), kedaluwarsa: Date.now() + 15 * 60e3 };
    },
    async bacaWebhook(headers, badan) {
      const harus = crypto.createHmac('sha256', env.WEBHOOK_SECRET).update(badan).digest();
      const dapat = Buffer.from(String(headers['x-signature'] || ''), 'hex');
      if (dapat.length !== harus.length || !crypto.timingSafeEqual(dapat, harus)) return null;
      const d = JSON.parse(badan);
      return { orderId: String(d.orderId), jumlah: Number(d.jumlah), lunas: d.status === 'lunas' };
    },
  };
}

// Karuhun QRIS (https://kqris.web.id)
function karuhun(env, ambil = fetch) {
  for (const n of ['API_KEY', 'WEBHOOK_SECRET', 'URL_SERVER']) if (!env[n]) throw new Error(n + ' belum diisi');
  return {
    async buatQris({ orderId, jumlah }) {
      const r = await ambil('https://kqris.web.id/v1/transaction', {
        method: 'POST',
        headers: { 'x-api-key': env.API_KEY, 'Content-Type': 'application/json', 'Idempotency-Key': orderId },
        body: JSON.stringify({ amount: jumlah, callback_url: env.URL_SERVER.replace(/\/$/, '') + '/webhook' }),
      });
      const j = await r.json();
      if (!r.ok || !j.success || !j.data.qris_url) throw new Error('gateway: ' + (j.error || r.status));
      const d = j.data;
      return { qr: d.qris_url, ref: d.token, total: d.amount,
        kedaluwarsa: d.expires_at ? Date.parse(d.expires_at) : Date.now() + 10 * 60e3 };
    },
    async bacaWebhook(headers, badan) {
      const harus = crypto.createHmac('sha256', env.WEBHOOK_SECRET).update(badan).digest();
      const dapat = Buffer.from(String(headers['x-karuhun-signature'] || '').replace(/^sha256=/, ''), 'hex');
      if (dapat.length !== harus.length || !crypto.timingSafeEqual(dapat, harus)) return null;
      const d = JSON.parse(badan);
      return { ref: String(d.token), jumlah: Number(d.amount), lunas: d.event === 'payment.success' && d.status === 'success' };
    },
  };
}

function buatGateway(env) {
  if (env.GATEWAY === 'karuhun') return karuhun(env);
  if (env.GATEWAY === 'percobaan') return percobaan(env);
  throw new Error('Gateway asli belum dipasang (lihat gateway.js). Untuk uji coba: GATEWAY=percobaan');
}

module.exports = { buatGateway };
