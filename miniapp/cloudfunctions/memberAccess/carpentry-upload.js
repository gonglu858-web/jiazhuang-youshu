'use strict';
const crypto = require('node:crypto');
const { postPhoto } = require('./cos-photo-form');
const { createMediaAccess, demolitionPlan, isTilingRecovery } = require('./site-media-access');

async function uploadPhoto({ get, update, transaction, check, now, config, actor, event, post = postPhoto }) {
  const trial = config.demolitionTrial;
  const tiling = event.action === 'uploadTilingPhoto' && isTilingRecovery(trial);
  const plan = demolitionPlan(trial, event.operation);
  const slot = plan?.photos.find(p => p.uploadId === event.uploadId);
  check((tiling || trial.route === 'carpentryResume') && event.projectId === trial.projectId && slot && plan.userId === actor.user._id &&
    event.expectedActor === plan.userId && plan.requestId === event.requestId && plan.version === event.expectedVersion,
  'NO_ACCESS', '当前账号或原照片编号不符。');
  const { bytes, end, reply } = await transaction(async tx => {
    const a = await get('media_assets', slot.uploadId, tx);
    check(a && a.projectId === trial.projectId && a.ownerUserId === actor.user._id && a.ownerOpenid === actor.user.openid &&
      a.requestId === plan.requestId && a.operation === plan.operation && a.stageVersion === plan.version &&
      a.mode === 'stageAcceptance' && a.stage === (tiling ? '泥瓦铺贴' : '木工施工') && a.cloudPath === slot.cloudPath &&
      a.mediaType === 'image' && a.source === 'camera' && a.declared?.contentType === 'image/jpeg' && !a.recordId,
    'MEDIA_INTENT_BINDING_MISMATCH', '照片与原申请不符。');
    await createMediaAccess({ get, check, now, config }).assertWriteAdmission(a, actor, tx);
    const result = { uploadId: a._id, projectId: a.projectId };
    if (tiling && a.tilingObjectState === 'present') return { reply: { ...result, outcome: 'verify' } };
    if (a.finalization || a.attemptId || a.fileID || a.status === 'confirmed') return { reply: { ...result, outcome: 'verify' } };
    const size = a.declared.bytes;
    const partSize = 96 * 1024;
    const offset = event.offset === undefined ? 0 : event.offset;
    const length = event.offset === undefined ? size : Math.min(partSize, size - offset);
    check(a.status === 'pending' && (!tiling || event.offset !== undefined) &&
      Number.isSafeInteger(size) && size > 0 && size <= 512 * 1024 &&
      Number.isSafeInteger(offset) && offset >= 0 && offset < size && offset % partSize === 0 &&
      typeof event.photoBase64 === 'string' && event.photoBase64.length === 4 * Math.ceil(length / 3),
    'BAD_INPUT', '照片大小不符。');
    const end = Math.min(Date.parse(a.expiresAt), trial.evidenceWindow.endsAtMs);
    check(now().getTime() < end, 'MEDIA_INTENT_EXPIRED', '原上传已到期。');
    const part = Buffer.from(event.photoBase64, 'base64');
    check(part.length === length && part.toString('base64') === event.photoBase64, 'BAD_INPUT', '照片分段无法核对。');
    const index = offset / partSize;
    const savedParts = a.photoParts || [];
    if (tiling && index < savedParts.length) {
      check(savedParts[index] === event.photoBase64, 'MEDIA_PART_CONFLICT', '该分段与已接收内容不一致，请保留原笔并核对照片。');
      return { reply: { ...result, outcome: 'partial', nextOffset: savedParts.length * partSize } };
    }
    const parts = savedParts.slice(0, index);
    check(parts.length === index, 'BAD_INPUT', '缺少前一段，请继续原笔验收。');
    parts.push(event.photoBase64);
    if (offset + length < size) {
      if (a.photoParts?.[index] !== event.photoBase64) {
        await update('media_assets', a._id, { photoParts: parts }, tx);
      }
      return { reply: { ...result, outcome: 'partial', nextOffset: offset + length } };
    }
    const bytes = Buffer.concat(parts.map(p => Buffer.from(p, 'base64')));
    check(bytes.length === size && crypto.createHash('sha256').update(bytes).digest('hex') === a.photoSha256,
      'MEDIA_FACT_MISMATCH', '照片内容与原申请不符。');
    if (a.photoParts?.length) await update('media_assets', a._id, { photoParts: [] }, tx);
    return { bytes, end };
  });
  if (reply) return reply;
  const start = now().getTime();
  check(start < end, 'MEDIA_INTENT_EXPIRED', '原上传已到期。');
  let status;
  try { status = await post({ bucket: config.bucket, key: slot.cloudPath, bytes, start, end }); }
  catch { check(false, 'UPLOAD_UNKNOWN', '上传结果待核对，请继续原笔。'); }
  check(status === 204 || status === 409, 'UPLOAD_REFUSED', '存储未确认写入，请保留原笔。');
  return { uploadId: slot.uploadId, projectId: trial.projectId, outcome: status === 204 ? 'written' : 'verify' };
}
module.exports = { uploadPhoto, postPhoto };
