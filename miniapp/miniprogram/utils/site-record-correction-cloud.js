const client = require('./site-record-client');
const { sha256Hex } = require('./sha256-hex');

function draftKey(envId, projectId, userId, recordId) {
  return ['site-record-correction-v1', envId, projectId, userId, recordId].join(':');
}

function privateCopy(path, requestId, mediaType) {
  const manager = wx.getFileSystemManager();
  const destPath = wx.env.USER_DATA_PATH + '/' + requestId + (mediaType === 'video' ? '.mp4' : '.jpg');
  return new Promise((resolve, reject) => manager.copyFile({ srcPath: path, destPath,
    success: () => resolve(destPath), fail: () => reject(new Error('无法保留补拍文件，请重新选择。')) }));
}

function removeCopy(path, requestId) {
  if (!path || !wx.env?.USER_DATA_PATH || ![wx.env.USER_DATA_PATH + '/' + requestId + '.jpg',
    wx.env.USER_DATA_PATH + '/' + requestId + '.mp4'].includes(path)) return;
  const fs = wx.getFileSystemManager();
  if (typeof fs.unlink === 'function') fs.unlink({ filePath: path, fail: () => {} });
}

function fileDigest(path, bytes) {
  const content = new Uint8Array(wx.getFileSystemManager().readFileSync(path));
  if (content.length !== bytes) throw new Error('补拍原文件大小已变化，请保留原笔核对。');
  return sha256Hex(content);
}

async function receive(receiver, row, path) {
  const result = await new Promise((success, fail) => wx.uploadFile({ url: receiver.url, filePath: path,
    name: 'file', header: { 'X-Upload-Ticket': receiver.ticket }, success, fail }))
    .catch(() => null);
  if (result?.statusCode === 204) return;
  let body;
  try { body = JSON.parse(result?.data); } catch { /* 未获得明确收件结果。 */ }
  const notWritten = body?.uploadId === row.uploadId &&
    (result.statusCode === 410 && body.code === 'CORRECTION_RECEIVE_EXPIRED_NO_WRITE' ||
      result.statusCode === 403 && body.code === 'CORRECTION_RECEIVE_REJECTED_NO_WRITE');
  throw Object.assign(new Error(notWritten ? '本次影像未写入，请按原编号继续。'
    : '原影像送达结果待核实，已保留原编号和文件。'), { uploadNotWritten: notWritten });
}

async function readReceipt(projectId, recordId, actorUserId, draft) {
  // prepared 只说明最近一次明确未写。旧客户端没有保存更早的投递结果。
  const unsent = draft.recordKind === 'inspection' && draft.operation === 'submit' &&
    draft.upload?.status === 'prepared' &&
    (draft.uploadWasUncertain === undefined || draft.uploadWasUncertain === false)
    ? { uploadId: draft.upload.uploadId, cloudPath: draft.upload.cloudPath,
        mediaVersion: draft.mediaVersion, replacedMediaId: draft.replacedMediaId,
        ...(draft.uploadWasUncertain === false ? { neverUncertain: true } : {}) } : null;
  const receipt = await client.call('getSiteRecordCorrectionReceipt', projectId,
    { recordId, requestId: draft.requestId, expectedActorUserId: actorUserId,
      ...(unsent ? { checkUnsentUpload: unsent } : {}),
      ...(draft.recordKind ? { recordKind: draft.recordKind } : {}) });
  if (receipt.rejection) {
    const rejection = receipt.rejection;
    const bound = rejection.code === 'MEDIA_DUPLICATE'
      ? draft.operation === 'submit' && rejection.replacedMediaId === draft.replacedMediaId
      : draft.operation === 'confirm' && rejection.correctionId === draft.correctionId;
    if (!bound || rejection.mediaVersion !== draft.mediaVersion) {
      throw new Error('拒写结果与原记录或原影像不符，请重新核对。');
    }
  }
  return receipt;
}

async function continueDraft({ projectId, recordId, envId, actorUserId, draft, persist, ensure, canWrite, currentVersion }) {
  const action = (name, body) => client.call(name, projectId, { ...body, expectedActorUserId: actorUserId });
  const kind = draft.recordKind ? { recordKind: draft.recordKind } : {};
  const head = { recordId, requestId: draft.requestId, mediaVersion: draft.mediaVersion, operation: draft.operation, ...kind };
  const receipt = await readReceipt(projectId, recordId, actorUserId, draft);
  ensure();
  if (receipt.found) {
    if (receipt.mediaVersion !== draft.mediaVersion + (draft.operation === 'confirm' ? 1 : 0) ||
        receipt.operation !== draft.operation || draft.operation === 'confirm' && receipt.correctionId !== draft.correctionId) {
      throw new Error('原编号回执与本次更正不符，请重新核对。');
    }
    return receipt;
  }
  if (receipt.rejection) {
    if (!receipt.endAllowed && (!receipt.retakeAllowed || !canWrite || currentVersion !== draft.mediaVersion)) {
      throw new Error('拒写版本或当前岗位已变化，请重新读取。');
    }
    return receipt;
  }
  if (receipt.unsent) return receipt;
  // 旧客户端可能只保存了被拒写的确认请求，服务端尚无拒写凭据。
  // 用冻结的旧确认负载核对原号，服务按原版次和申请校验并返回唯一结果。
  const checkOldConfirmation = draft.operation === 'confirm' && currentVersion > draft.mediaVersion;
  if (!checkOldConfirmation && (!canWrite || currentVersion !== draft.mediaVersion)) {
    if (draft.recordKind === 'inspection' && draft.operation === 'submit') {
      throw new Error('暂不能核实原申请未发送，已保留原编号、说明和补拍文件。');
    }
    throw new Error('当前资料或岗位不可办理，请核对原编号。');
  }
  let payload;
  if (draft.operation === 'submit') {
    const scope = { mode: 'siteRecordCorrection', requestId: draft.requestId, mediaVersion: draft.mediaVersion,
      correctionRecordId: recordId, replacedMediaId: draft.replacedMediaId, ...kind };
    let row = draft.upload;
    if (row?.status !== 'confirmed') {
      const contentDigest = draft.contentDigest;
      if (!contentDigest) throw new Error('此原编号缺少补拍文件摘要，请保留原笔核对。');
      const deliveryUnknown = row?.status === 'sending' || row?.status === 'uploaded';
      const prepared = await action('prepareSiteRecordCorrectionMedia', { ...scope, declared: draft.declared,
        contentDigest, previousUploadId: row?.uploadId, previousPath: row?.cloudPath,
        deliveryUnknown });
      ensure();
      if (Object.keys(draft.declared).some(key => prepared.declared[key] !== draft.declared[key]) ||
          prepared.expectedEnv !== envId || row && prepared.uploadId !== row.uploadId) {
        throw new Error('上传回包与原补拍文件不符。');
      }
      row = { uploadId: prepared.uploadId, cloudPath: prepared.cloudPath, expiresAt: prepared.expiresAt,
        status: prepared.state === 'ready' ? 'prepared' : 'uploaded' };
      if (prepared.state === 'ready') {
        if (fileDigest(draft.path, draft.declared.bytes) !== contentDigest) {
          throw new Error('补拍原文件内容已变化，已保留原编号。');
        }
        // 只在首次实际发起上传前建立明确标记。旧笔缺少的历史不能由一次新拒收补齐。
        const deliveryHistory = deliveryUnknown ? { uploadWasUncertain: true }
          : draft.recordKind === 'inspection' && !draft.upload ? { uploadWasUncertain: false } : {};
        draft = persist({ ...draft, ...deliveryHistory,
          upload: { ...row, status: 'sending' } });
        try { await receive(prepared.receiver, row, draft.path); }
        catch (error) {
          if (error.uploadNotWritten === true) persist({ ...draft, upload: row });
          throw error;
        }
      }
      row = { ...row, status: 'uploaded' };
      draft = persist({ ...draft, upload: row });
      ensure();
      const confirmed = await client.confirmUpload(projectId, { ...scope, uploadId: row.uploadId, permitPath: row.cloudPath });
      ensure();
      if (confirmed.uploadId !== row.uploadId || !confirmed.uploadFileID?.endsWith('/' + row.cloudPath)) {
        throw new Error('固化回包与原上传编号不符。');
      }
      row = { ...row, fileID: confirmed.uploadFileID, status: 'confirmed' };
      draft = persist({ ...draft, upload: row });
    }
    payload = { ...head, reason: draft.reason, replacedMediaId: draft.replacedMediaId,
      replacement: { uploadId: row.uploadId, fileID: row.fileID, declared: draft.declared } };
  } else {
    payload = { ...head, correctionId: draft.correctionId,
      ...(draft.recordKind === 'inspection' ? { reviewCorrectionId: draft.correctionId } : {}) };
  }
  ensure();
  try { return await action('saveSiteRecordCorrection', payload); }
  catch (error) {
    if (!(draft.operation === 'submit' && error.code === 'MEDIA_DUPLICATE' ||
      draft.operation === 'confirm' && error.code === 'SITE_CORRECTION_CONFLICT')) throw error;
    ensure();
    const rejected = await readReceipt(projectId, recordId, actorUserId, draft);
    if (!rejected.rejection || !(rejected.retakeAllowed || rejected.endAllowed)) throw error;
    return rejected;
  }
}

module.exports = { draftKey, privateCopy, removeCopy, fileDigest, readReceipt, continueDraft };
