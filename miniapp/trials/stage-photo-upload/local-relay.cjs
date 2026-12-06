// 存储与凭证由调用方注入。本模块不发网络请求，隔离试验复用同一个表单签名函数。
const { signedForm } = require('../../cloudfunctions/memberAccess/cos-photo-form');
const { createHash } = require('node:crypto');
const { createMediaAccess, hash } = require('../../cloudfunctions/memberAccess/site-media-access');
const { buildCloudPath } = require('../../cloudfunctions/memberAccess/site-media-service');

const maxBytes = 512 * 1024; // 本试件自设上限，不代表微信平台限额。
function check(ok, code) {
  if (!ok) throw new Error(code);
}

function photoSlots(plan) {
  const eventId = 'sa_' + hash(JSON.stringify([plan.projectId, plan.userId, plan.requestId, '木工施工'])).slice(0, 40);
  return [1, 2, 3].map(i => {
    const uploadId = 'sm_' + hash(JSON.stringify([eventId, 'photo-' + i])).slice(0, 40);
    return { uploadId, key: buildCloudPath(plan.projectId, eventId, uploadId, 'image') };
  });
}

function createLocalRelay({ get, clock, plan, bucket, versioning, credentials, post }) {
  const access = createMediaAccess({ get, check });
  const slots = photoSlots(plan);
  return async function upload(wxContext, event) {
    check(event && Object.keys(event).sort().join(',') === 'photoBase64,uploadId', 'BAD_INPUT');
    check(versioning === 'disabled' && bucket && credentials.token && credentials.id && credentials.secret, 'STORAGE_UNVERIFIED');
    const actor = await access.identity(wxContext);
    check(actor.user._id === plan.userId, 'WRONG_ACTOR');
    const { project, member } = await access.projectAccess(plan.projectId, actor);
    const applying = plan.operation === 'apply';
    check(applying || plan.operation === 'submit', 'WRONG_OPERATION');
    check(applying ? member.roles.includes('师傅') && member.trades?.includes('木工') : member.roles.includes('管家'), 'WRONG_ROLE');
    check(project.stageAcceptanceWriteMode === 'ready' && project.issueWriteMode === 'maintenance' &&
      project.scheduleWriteMode === 'maintenance' && project.version === plan.projectVersion &&
      (project.carpentryVersion ?? 0) === plan.stageVersion &&
      (project.carpentryStatus ?? 'working') === (applying ? 'working' : 'applied'), 'WRONG_STAGE');

    const slot = slots.find(s => s.uploadId === event.uploadId);
    check(slot, 'WRONG_SLOT');
    const a = await get('media_assets', slot.uploadId);
    check(a && a._id === slot.uploadId && a.cloudPath === slot.key && a.projectId === plan.projectId &&
      a.stage === '木工施工' && a.stageVersion === plan.stageVersion && a.operation === plan.operation &&
      a.requestId === plan.requestId && a.mode === 'stageAcceptance' && a.ownerUserId === plan.userId &&
      a.ownerOpenid === actor.user.openid && a.mediaType === 'image' && a.source === 'camera' &&
      a.declared?.contentType === 'image/jpeg' && a.status === 'pending' &&
      !a.finalization && !a.attemptId && !a.recordId && !a.fileID, 'WRONG_ASSET');
    const size = a.declared.bytes;
    check(Number.isSafeInteger(size) && size > 0 && size <= maxBytes &&
      typeof event.photoBase64 === 'string' && event.photoBase64.length === 4 * Math.ceil(size / 3), 'BAD_SIZE');
    const bytes = Buffer.from(event.photoBase64, 'base64');
    check(bytes.length === size && bytes.toString('base64') === event.photoBase64 &&
      createHash('sha256').update(bytes).digest('hex') === plan.digests[slot.uploadId], 'WRONG_BYTES');
    const end = Math.min(plan.endsAtMs, Date.parse(a.expiresAt), credentials.expiresAtMs);
    const at = clock();
    check(Number.isSafeInteger(end) && plan.startsAtMs <= at && at < end, 'WINDOW_CLOSED');
    const form = signedForm(bucket, slot.key, bytes, at, end, credentials);
    // 已存在或回包不明时由原请求核对对象，不能把一次 POST 算作业务确认。
    let status;
    try { status = await post(bucket, form); } catch { return { uploadId: a._id, outcome: 'verify' }; }
    if (status === 409 || status >= 500) return { uploadId: a._id, outcome: 'verify' };
    check(status === 204, 'STORAGE_REFUSED');
    return { uploadId: a._id, outcome: 'written' };
  };
}
module.exports = { createLocalRelay, photoSlots, signedForm };
