'use strict';

// 在存储不可撤回的写入步骤取时。缺收件凭据即拒写，不把接收函数的初检时刻用作回执。
function warrantyReceiptAtWrite(permit, receivedAtMs) {
  if (!Number.isSafeInteger(receivedAtMs) || receivedAtMs < permit.issuedAtMs || receivedAtMs >= permit.expiresAtMs) return null;
  return { uploadId: permit.uploadId, bucket: permit.bucket, cloudPath: permit.cloudPath,
    ownerOpenid: permit.ownerOpenid, receivedAtMs };
}

// writeOnce 在同一个接受操作中检查当前时间、禁止覆盖并写入文件和回执。
async function receiveTimedUpload(permit, incoming, { now, writeOnce }, expiredCode) {
  if (!permit || permit.ownerOpenid !== incoming.ownerOpenid || permit.bytes !== incoming.bytes ||
      !Number.isFinite(permit.expiresAtMs) || !Number.isFinite(permit.issuedAtMs)) {
    return { statusCode: 403 };
  }
  const accepted = warrantyReceiptAtWrite(permit, now().getTime()) ? await writeOnce(permit, incoming) : { expired: true };
  if (accepted?.expired === true) {
    return { statusCode: 410, data: { code: expiredCode, uploadId: permit.uploadId } };
  }
  if (accepted?.accepted !== true) throw new Error('影像收件结果待核实。');
  return { statusCode: 204 };
}

function receiveWarrantyUpload(permit, incoming, deps) {
  return receiveTimedUpload(permit, incoming, deps, 'WARRANTY_RECEIVE_EXPIRED_NO_WRITE');
}

function receiveCorrectionUpload(permit, incoming, deps) {
  if (!permit || permit.contentDigest !== incoming.contentDigest) return { statusCode: 403 };
  return receiveTimedUpload(permit, incoming, deps, 'CORRECTION_RECEIVE_EXPIRED_NO_WRITE');
}

module.exports = { receiveWarrantyUpload, receiveCorrectionUpload, warrantyReceiptAtWrite };
