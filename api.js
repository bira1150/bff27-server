// Adaptor Netlify Functions. Logika pembayaran yang sesungguhnya ada di
// server.js (buatLayani); file ini hanya menerjemahkan format permintaan
// Netlify menjadi req/res seperti yang dipakai server.js, lalu sebaliknya.
const { Readable } = require('node:stream');
const fs = require('node:fs');
const { buatLayani } = require('../../server');
const { buatGateway } = require('../../gateway');

function wajib(n) {
  if (!process.env[n]) throw new Error('Variabel ' + n + ' belum diisi');
  return process.env[n];
}

function bacaAkun(v) {
  try { return JSON.parse(v); } catch { return JSON.parse(fs.readFileSync(v, 'utf8')); }
}

// Dibuat sekali saat function "dingin", dipakai ulang selama masih "hangat".
let layani;
function ambilLayani() {
  if (!layani) {
    layani = buatLayani({
      projectId: wajib('FIREBASE_PROJECT_ID'),
      dbUrl: wajib('FIREBASE_DB_URL'),
      akun: bacaAkun(wajib('GOOGLE_SERVICE_ACCOUNT')),
      hargaSecret: wajib('HARGA_SECRET'),
      gateway: buatGateway(process.env),
    });
  }
  return layani;
}

exports.handler = async (event) => {
  // Alamat asli (/order, /harga, /webhook), tanpa awalan /.netlify/functions/api
  const segmen = event.path.replace(/\/+$/, '').split('/');
  const jalur = '/' + segmen[segmen.length - 1];

  const isiMentah = event.body == null ? Buffer.alloc(0)
    : Buffer.from(event.body, event.isBase64Encoded ? 'base64' : 'utf8');

  const req = new Readable({ read() {} });
  req.method = event.httpMethod;
  req.url = jalur + (event.rawQuery ? '?' + event.rawQuery : '');
  req.headers = Object.fromEntries(Object.entries(event.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
  req.push(isiMentah);
  req.push(null);

  return new Promise((selesai) => {
    let kode = 200, headerBalasan = {};
    const res = {
      headersSent: false,
      writeHead(k, h) { kode = k; headerBalasan = h || {}; res.headersSent = true; },
      end(isi) { selesai({ statusCode: kode, headers: headerBalasan, body: isi || '' }); },
    };
    ambilLayani()(req, res).catch((e) => {
      console.error(e.message);
      selesai({ statusCode: 500, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' });
    });
  });
};
