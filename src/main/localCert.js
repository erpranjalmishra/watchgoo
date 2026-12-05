const crypto = require('crypto');

function encodeLength(len) {
  if (len < 128) return Buffer.from([len]);
  const bytes = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag, content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content);
  return Buffer.concat([Buffer.from([tag]), encodeLength(buf.length), buf]);
}

function derSeq(...items) {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(...items) {
  return derTag(0x31, Buffer.concat(items));
}

function derInt(bufOrNum) {
  let buf;
  if (typeof bufOrNum === 'number') {
    if (bufOrNum === 0) return derTag(0x02, Buffer.from([0]));
    const bytes = [];
    let n = bufOrNum;
    while (n > 0) {
      bytes.unshift(n & 0xff);
      n >>>= 8;
    }
    buf = Buffer.from(bytes);
  } else {
    buf = Buffer.from(bufOrNum);
  }
  if (buf[0] & 0x80) {
    buf = Buffer.concat([Buffer.from([0x00]), buf]);
  }
  return derTag(0x02, buf);
}

function derOid(oidStr) {
  const parts = oidStr.split('.').map(Number);
  const out = [parts[0] * 40 + parts[1]];
  for (let i = 2; i < parts.length; i += 1) {
    let v = parts[i];
    const tmp = [v & 0x7f];
    v >>>= 7;
    while (v > 0) {
      tmp.unshift(0x80 | (v & 0x7f));
      v >>>= 7;
    }
    out.push(...tmp);
  }
  return derTag(0x06, Buffer.from(out));
}

function derBitString(buf) {
  return derTag(0x03, Buffer.concat([Buffer.from([0x00]), Buffer.from(buf)]));
}

function derUtcTime(date) {
  const pad = (n) => String(n).padStart(2, '0');
  const yy = String(date.getUTCFullYear()).slice(-2);
  const str = `${yy}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(str, 'ascii'));
}

function encodeName(cn) {
  return derSeq(
    derSet(
      derSeq(derOid('2.5.4.3'), derTag(0x0c, Buffer.from(cn, 'utf8')))
    )
  );
}

function parseIpv4(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return Buffer.from(nums);
}

function generateLocalHttpsCert({ ips = [], hosts = ['localhost'], commonName = 'WatchTogether Local', days = 365 } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' });
  const keyPem = privateKey.export({ type: 'pkcs8', format: 'pem' });

  const serial = crypto.randomBytes(12);
  serial[0] &= 0x7f;
  if (serial[0] === 0) serial[0] = 0x01;

  const sigAlg = derSeq(derOid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const now = new Date();
  const notBefore = new Date(now.getTime() - 5 * 60 * 1000);
  const notAfter = new Date(now.getTime() + days * 24 * 60 * 60 * 1000);

  const uniqueIps = Array.from(new Set(['127.0.0.1', ...ips.filter(Boolean)]));
  const uniqueHosts = Array.from(new Set(['localhost', ...hosts.filter(Boolean)]));
  const sanEntries = [];
  for (const h of uniqueHosts) {
    sanEntries.push(derTag(0x82, Buffer.from(h, 'ascii')));
  }
  for (const ip of uniqueIps) {
    const raw = parseIpv4(ip);
    if (raw) sanEntries.push(derTag(0x87, raw));
  }

  const extBasicConstraints = derSeq(
    derOid('2.5.29.19'),
    derTag(0x01, Buffer.from([0x00])), // critical: false
    derTag(0x04, derSeq()) // CA:FALSE
  );

  // digitalSignature (bit 0) + keyEncipherment (bit 2) => 0xA0, unused bits: 5
  const extKeyUsage = derSeq(
    derOid('2.5.29.15'),
    derTag(0x01, Buffer.from([0xff])),
    derTag(0x04, derTag(0x03, Buffer.from([0x05, 0xa0])))
  );

  const extExtendedKeyUsage = derSeq(
    derOid('2.5.29.37'),
    derTag(0x04, derSeq(derOid('1.3.6.1.5.5.7.3.1'))) // id-kp-serverAuth
  );

  const extSan = derSeq(
    derOid('2.5.29.17'),
    derTag(0x04, derSeq(...sanEntries))
  );

  const tbsCert = derSeq(
    derTag(0xa0, derInt(2)), // v3
    derInt(serial),
    sigAlg,
    encodeName(commonName),
    derSeq(derUtcTime(notBefore), derUtcTime(notAfter)),
    encodeName(commonName),
    spkiDer,
    derTag(0xa3, derSeq(extBasicConstraints, extKeyUsage, extExtendedKeyUsage, extSan))
  );

  const signature = crypto.sign('sha256', tbsCert, privateKey);
  const certDer = derSeq(tbsCert, sigAlg, derBitString(signature));
  const b64 = certDer.toString('base64').match(/.{1,64}/g).join('\n');
  const certPem = `-----BEGIN CERTIFICATE-----\n${b64}\n-----END CERTIFICATE-----\n`;

  return {
    key: keyPem,
    cert: certPem,
    ips: uniqueIps,
    hosts: uniqueHosts,
  };
}

module.exports = {
  generateLocalHttpsCert,
};
