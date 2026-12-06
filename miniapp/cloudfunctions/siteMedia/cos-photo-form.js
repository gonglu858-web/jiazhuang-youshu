'use strict';
const { createHash, createHmac, randomBytes } = require('node:crypto');
const https = require('node:https');

function signedForm(bucket, key, bytes, start, end, credentials) {
  const keyTime = [Math.floor(start / 1000), Math.floor(end / 1000)].join(';');
  const fields = {
    key, 'Content-Type': 'image/jpeg', 'x-cos-forbid-overwrite': 'true',
    'x-cos-security-token': credentials.token, 'q-sign-algorithm': 'sha1', 'q-ak': credentials.id
  };
  const policy = JSON.stringify({
    expiration: new Date(end).toISOString(),
    conditions: [{ bucket }, ...Object.entries(fields).map(([k, v]) => ({ [k]: v })),
      { 'q-sign-time': keyTime }, ['content-length-range', bytes.length, bytes.length]]
  });
  const hmac = (secret, message) => createHmac('sha1', secret).update(message).digest('hex');
  const signingKey = hmac(credentials.secret, keyTime);
  return { ...fields, 'q-key-time': keyTime,
    'Content-MD5': createHash('md5').update(bytes).digest('base64'),
    policy: Buffer.from(policy).toString('base64'),
    'q-signature': hmac(signingKey, createHash('sha1').update(policy).digest('hex')), file: bytes };
}

// 临时凭证、签名和私有路径始终留在服务端。
async function postPhoto({ bucket, key, bytes, start, end }, credentials = {
  id: process.env.TENCENTCLOUD_SECRETID, secret: process.env.TENCENTCLOUD_SECRETKEY, token: process.env.TENCENTCLOUD_SESSIONTOKEN
}) {
  if (!credentials.token || !credentials.id || !credentials.secret || !/^[a-z0-9-]+-\d+$/.test(bucket)) return 403;
  const form = signedForm(bucket, key, bytes, start, end, credentials);
  const boundary = 'wood-' + randomBytes(24).toString('hex');
  const parts = [];
  for (const [name, value] of Object.entries(form)) {
    const disposition = 'Content-Disposition: form-data; name="' + name + '"';
    const header = name === 'file' ? disposition + '; filename="photo.jpg"\r\nContent-Type: image/jpeg' : disposition;
    parts.push(Buffer.from('--' + boundary + '\r\n' + header + '\r\n\r\n'), Buffer.from(value), Buffer.from('\r\n'));
  }
  parts.push(Buffer.from('--' + boundary + '--\r\n'));
  const body = Buffer.concat(parts);
  return new Promise((resolve, reject) => {
    const req = https.request({ method: 'POST', hostname: bucket + '.cos.ap-shanghai.myqcloud.com',
      path: '/', headers: { 'Content-Type': 'multipart/form-data; boundary=' + boundary, 'Content-Length': body.length }
    }, res => { res.resume(); resolve(res.statusCode); });
    const timer = setTimeout(() => req.destroy(new Error('上传响应超时，请继续原笔。')), 15000);
    req.on('close', () => clearTimeout(timer));
    req.on('error', reject);
    req.end(body);
  });
}

module.exports = { signedForm, postPhoto };
