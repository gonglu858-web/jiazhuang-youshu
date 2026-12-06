const siteMedia = require('./site-media');
const client = require('./issue-client');
const pending = require('./issue-pending');

async function select(source, mediaType) {
  let files;
  if (source === 'camera') files = await siteMedia.capture(mediaType);
  else if (mediaType === 'image') files = await siteMedia.pickPhoto(source);
  else files = await siteMedia.pickVideo(source);
  if (!files.length) return null;
  const file = files[0];
  let processed;
  if (mediaType === 'video') processed = await siteMedia.processVideo(file);
  else if (source === 'camera') processed = await siteMedia.processPhoto(file);
  else processed = await siteMedia.compressPhoto(file);
  return { clientKey: file.id, source, mediaType, path: processed.path,
    contentType: processed.contentType, bytes: processed.bytes,
    durationSeconds: processed.durationSeconds || 0,
    capturedAt: source === 'camera' ? file.capturedAt : '' };
}

async function freeze(items, assertCurrent) {
  const result = [];
  const uploadAt = items.some(item => item.source !== 'camera') ? siteMedia.uploadStartedAt() : '';
  for (const item of items) {
    assertCurrent();
    const capturedAt = item.capturedAt || uploadAt;
    const file = item.source !== 'camera' && item.mediaType === 'image'
      ? await siteMedia.exportPhoto(item.path, capturedAt, item.source) : item;
    result.push({ clientKey: item.clientKey, path: file.path, selectionPath: item.path, phase: 'preparing',
      declared: { mediaType: item.mediaType, contentType: file.contentType, bytes: file.bytes,
        durationSeconds: item.durationSeconds, capturedAt, source: item.source } });
  }
  assertCurrent();
  return result;
}

async function completeMedia(record, assertCurrent) {
  const { projectId, requestId } = record;
  const binding = { mode: 'issueReport', requestId, submissionRequestId: requestId };
  for (let i = 0; i < record.reportAttempts.length; i++) {
    let item = record.reportAttempts[i];
    const advance = patch => {
      record = pending.advanceReport(record, i, patch);
      item = record.reportAttempts[i];
    };
    if (item.phase === 'preparing') {
      assertCurrent();
      const intent = await client.prepareIssueMedia(projectId, { ...binding,
        clientKey: item.clientKey, declared: item.declared });
      if (intent.envId !== record.envId) throw new Error('影像准备结果的环境不一致。');
      advance({ phase: intent.confirmed || intent.finalizationState ? 'sending' : 'prepared',
        uploadId: intent.uploadId, cloudPath: intent.cloudPath });
    }
    if (item.phase === 'prepared') {
      assertCurrent();
      advance({ phase: 'sending' });
      let fileID;
      try {
        fileID = await siteMedia.upload(item.cloudPath, item.path, record.envId);
      } catch (error) {
        // UPLOAD_UNAVAILABLE is raised before wx.cloud.uploadFile is invoked.
        advance({ phase: error.code === 'UPLOAD_UNAVAILABLE' ? 'prepared' : 'upload-unknown' });
        throw error;
      }
      advance({ phase: 'uploaded', fileID });
    }
    if (item.phase === 'upload-unknown') {
      assertCurrent();
      const result = await client.issueMediaUploadResult(projectId, { ...binding, uploadId: item.uploadId });
      if (result.found) advance({ phase: 'confirmed', fileID: result.uploadFileID });
      // A lost upload response can leave an object at the signed path. Confirm the same
      // attempt using the stored intent; never issue a second upload for that slot.
    }
    if (item.phase !== 'confirmed') {
      assertCurrent();
      const confirmed = await client.confirmIssueMedia(projectId, { ...binding,
        action: 'confirmSiteMediaUpload', uploadId: item.uploadId,
        ...(item.fileID ? { fileID: item.fileID } : {}) });
      const fileID = confirmed.uploadFileID || item.fileID;
      if (!fileID || (item.fileID && fileID !== item.fileID)) {
        throw new Error('服务端确认的上传坐标与原笔不一致。');
      }
      advance({ phase: 'confirmed', fileID });
    }
  }
  assertCurrent();
  return record;
}

module.exports = { select, freeze, completeMedia };
