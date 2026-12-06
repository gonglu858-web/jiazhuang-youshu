const client = require('./issue-client');
const media = require('./site-media');
const processing = require('./issue-report-media');
const model = require('./warranty');
const { sha256Hex } = require('./sha256-hex');

function entry(projectId) {
  const state = client.checkEntry(projectId);
  return state.allowed && !state.cfg?.originalReportTrial && !state.cfg?.sameIssuePhotos ? state : null;
}
const call = (action, projectId, body = {}) => client.call(action, projectId, body);
const key = (projectId, actor) => 'warranty/1/' + client.checkEntry(projectId).envId + '/' + projectId + '/' + actor;
function read(projectId, actor) {
  const raw = wx.getStorageSync(key(projectId, actor));
  if (!raw) return null;
  const row = JSON.parse(raw);
  if (row.projectId !== projectId || row.expectedActor !== actor || !model.token(row.requestId) || !Array.isArray(row.items)) {
    throw new Error('无法核对原报修草稿。');
  }
  return row;
}
const store = row => wx.setStorageSync(key(row.projectId, row.expectedActor), JSON.stringify(row));

function pathFor(clientKey, type, use) {
  if (!wx.env?.USER_DATA_PATH || !/^m-[\w-]+$/.test(clientKey) || !['image', 'video'].includes(type)) return '';
  return wx.env.USER_DATA_PATH + '/renovation-warranty-' + use + '-' + clientKey + (type === 'image' ? '.jpg' : '.mp4');
}
async function copy(source, destPath) {
  if (!destPath) throw new Error('不能保存该报修影像。');
  await new Promise((success, fail) => wx.getFileSystemManager().copyFile({ srcPath: source, destPath, success, fail }));
}
function release(items, except = []) {
  const owned = new Set();
  for (const item of items) {
    const type = item.mediaType || item.declared?.mediaType;
    for (const [path, use] of [[item.selectionPath || item.path, 'selected'], [item.path, 'upload']]) {
      if (path && path === pathFor(item.clientKey, type, use) && !except.includes(path)) owned.add(path);
    }
  }
  return Promise.all([...owned].map(filePath => new Promise(resolve => {
    try { wx.getFileSystemManager().unlink({ filePath, success: resolve, fail: resolve }); }
    catch { resolve(); }
  })));
}
async function select(source, type) {
  const item = await processing.select(source, type);
  if (!item) return null;
  const path = pathFor(item.clientKey, type, 'selected');
  await copy(item.path, path);
  return { ...item, path };
}
function content(path, bytes) {
  const fs = wx.getFileSystemManager();
  // 微信按文件事实验证声明，额外保存本地摘要用于同一原笔的上传重试。
  const data = new Uint8Array(fs.readFileSync(path));
  if (data.byteLength !== bytes) throw new Error('报修附件原文件大小已变化。');
  return sha256Hex(data);
}
async function attachments(items, current, digestRequired) {
  const frozen = await processing.freeze(items, current), finished = [];
  try {
    for (const item of frozen) {
      current();
      const { clientKey, declared, selectionPath } = item;
      const path = selectionPath === item.path ? selectionPath : pathFor(clientKey, declared.mediaType, 'upload');
      const next = { ...item, path, phase: 'new' };
      finished.push(next);
      if (path !== selectionPath) await copy(item.path, path);
      if (digestRequired) next.digest = content(path, declared.bytes);
    }
    current();
    return finished;
  } catch (error) {
    await release(finished, items.map(item => item.path));
    throw error;
  }
}

function freeze(projectId, actor, record, input, items) {
  if (read(projectId, actor)) throw new Error('请先核对原笔。');
  const row = { projectId, expectedActor: actor, warrantyId: record?.id ?? null, expectedVersion: record?.version || 0,
    requestId: media.uid(), ...input, items };
  store(row);
  return row;
}
const canClear = row => !!(row?.warrantyId && row.rejectedVersion && !row.retried);
const hasLocalMediaOnly = row => !!(row && row.operation === 'report' && row.warrantyId === null && row.expectedVersion === 0 &&
  !row.sent && row.items.length && row.items.every(item => item.phase === 'new' && !item.uploadId && !item.cloudPath &&
    !item.fileID));
const canRemovePendingMedia = row => hasLocalMediaOnly(row) && row.items.every(item =>
  item.prepareState === undefined || item.prepareState === 'not-issued');
function removableDraft(row, assertCurrent, proven = false) {
  assertCurrent();
  const disk = read(row.projectId, row.expectedActor);
  if (disk?.requestId !== row.requestId || !(proven ? hasLocalMediaOnly(disk) : canRemovePendingMedia(disk))) {
    throw new Error('原报修草稿已变化，请重新读取。');
  }
  return disk;
}
async function applyTextOnly(row, assertCurrent) {
  const disk = removableDraft(row, assertCurrent, true);
  const text = { ...disk, items: [], textOnly: true };
  delete text.removeMediaRequested;
  store(text);
  await release(disk.items);
  return text;
}
async function removePendingMedia(row, assertCurrent) {
  const disk = removableDraft(row, assertCurrent);
  const { projectId, expectedActor, requestId, expectedVersion } = disk;
  const first = !disk.removeMediaRequested;
  if (first) store({ ...disk, removeMediaRequested: true });
  try {
    await call('removeWarrantyDraftMedia', projectId, { expectedActor, requestId, expectedVersion });
  } catch (error) {
    if (first && error.serverRejection) {
      const current = read(projectId, expectedActor);
      if (current?.requestId === requestId && current.removeMediaRequested && canRemovePendingMedia(current)) {
        delete current.removeMediaRequested;
        store(current);
      }
    }
    throw error;
  }
  return applyTextOnly(disk, assertCurrent);
}
const receipt = row => call('getWarrantyReceipt', row.projectId, { requestId: row.requestId, expectedActor: row.expectedActor });
async function recoverTextOnly(row, assertCurrent) {
  const result = await receipt(row);
  if (result.textOnly !== true) throw new Error('移除影像结果待核实，已保留原附件。');
  await applyTextOnly(row, assertCurrent);
}
async function forget(row, stale = false) {
  const disk = read(row.projectId, row.expectedActor);
  if (disk?.requestId !== row.requestId || stale && !canClear(disk)) return false;
  wx.removeStorageSync(key(row.projectId, row.expectedActor));
  await release(disk.items);
  return true;
}
async function upload(item, receiver) {
  if (typeof wx.uploadFile !== 'function') {
    throw Object.assign(new Error('报修影像接收通道不可用。'), { uploadNotWritten: true });
  }
  let result;
  try {
    result = await new Promise((success, fail) => wx.uploadFile({ url: receiver.url, filePath: item.path, name: 'file',
      formData: { ticket: receiver.ticket }, success, fail }));
  } catch {
    throw new Error('报修影像上传结果待核实，请按原编号继续。');
  }
  if (result?.statusCode === 204) return;
  let data;
  try { data = JSON.parse(result?.data); } catch { /* 无法证明未写入，保持待核。 */ }
  const expired = result?.statusCode === 410 && data?.code === 'WARRANTY_RECEIVE_EXPIRED_NO_WRITE';
  const denied = result?.statusCode === 403 && data?.code === 'WARRANTY_RECEIVE_REJECTED_NO_WRITE';
  const uploadNotWritten = (expired || denied) && data.uploadId === item.uploadId;
  throw Object.assign(new Error(uploadNotWritten
    ? (expired ? '报修影像上传许可已到期，未写入，请按原编号继续。' : '报修影像上传失败，未写入。')
    : '报修影像上传结果待核实，请按原编号继续。'), { uploadNotWritten });
}
async function send(row, assertCurrent) {
  const { projectId, expectedActor, warrantyId, expectedVersion, operation, requestId } = row;
  const binding = { expectedActor, warrantyId, expectedVersion, operation, requestId };
  const live = () => {
    assertCurrent();
    const disk = read(projectId, expectedActor);
    if (disk?.requestId !== requestId) throw new Error('原笔已变化，请重新读取。');
    return disk;
  };
  function advance(index, before, patch) {
    const disk = live();
    const item = disk.items[index];
    if (item?.phase !== before || disk.removeMediaRequested) throw new Error('附件已由另一页面推进，请重新读取。');
    Object.assign(item, patch);
    store(disk);
    return item;
  }
  async function prepare(index, item, recover = false) {
    if (content(item.path, item.declared.bytes) !== item.digest) throw new Error('报修附件原文件内容已变化。');
    const first = item.phase === 'new' && item.prepareState !== 'unknown';
    if (first) advance(index, item.phase, { prepareState: 'unknown' });
    let intent;
    try {
      intent = await call('prepareWarrantyMedia', projectId, { ...binding, clientKey: item.clientKey, declared: item.declared,
        ...(item.uploadId ? { previousUploadId: item.uploadId } : {}), ...(recover ? { recoveryPath: item.cloudPath } : {}) });
    } catch (error) {
      if (first && error.serverRejection && error.code === 'WARRANTY_UPLOAD_NOT_CONFIGURED') {
        advance(index, item.phase, { prepareState: 'not-issued' });
      }
      if (error.serverRejection && error.code === 'WARRANTY_DRAFT_TEXT_ONLY' && hasLocalMediaOnly(live())) {
        // 升级前丢过移除回执的草稿没有本机标记，用本人在服务端留下的选择核实。
        if (first) advance(index, item.phase, { prepareState: item.prepareState });
        await recoverTextOnly(row, assertCurrent);
        return { textOnly: true };
      }
      throw error;
    }
    return { item: advance(index, item.phase, { phase: intent.confirmed ? 'confirmed' : 'prepared', uploadId: intent.uploadId,
      cloudPath: intent.cloudPath, prepareState: undefined }), receiver: intent.receiver };
  }
  async function confirm(index, item) {
    assertCurrent();
    const reply = await client.confirmIssueMedia(projectId, { mode: 'warrantyReport', requestId, action: 'confirmSiteMediaUpload',
      uploadId: item.uploadId, permitPath: item.cloudPath, ...(item.fileID ? { fileID: item.fileID } : {}) });
    if (!reply.uploadFileID || item.fileID && reply.uploadFileID !== item.fileID) throw new Error('影像回执与原上传不符。');
    return advance(index, item.phase, { phase: 'confirmed' });
  }
  const current = live();
  if (current.removeMediaRequested) await recoverTextOnly(current, assertCurrent);
  const mediaCount = live().items.length;
  for (let i = 0; i < mediaCount; i++) {
    let item = live().items[i];
    let receiver;
    if (item.phase === 'sending') {
      try { item = await confirm(i, item); }
      catch (error) {
        // 先核实原件。只有服务端明确拒绝确认，才请求核实旧许可失效且原对象缺失。
        if (!error.serverRejection) throw error;
        live();
        ({ item, receiver } = await prepare(i, item, true));
      }
    } else if (item.phase === 'new' || item.phase === 'prepared') {
      const prepared = await prepare(i, item);
      if (prepared.textOnly) break;
      ({ item, receiver } = prepared);
    }
    if (item.phase === 'prepared') {
      item = advance(i, 'prepared', { phase: 'sending' });
      try {
        await upload(item, receiver);
        item = advance(i, 'sending', { phase: 'uploaded' });
      } catch (error) {
        if (error.uploadNotWritten === true) advance(i, 'sending', { phase: 'prepared' });
        throw error;
      }
    }
    if (item.phase === 'uploaded') await confirm(i, item);
  }
  const disk = live();
  if (disk.items.some(item => item.phase !== 'confirmed') || canClear(disk)) throw new Error('原笔需要先核对。');
  const first = !disk.sent;
  disk.sent = true;
  if (!first) disk.retried = true;
  store(disk);
  try {
    return await call('saveWarranty', projectId, { ...binding, form: disk.form, note: disk.note,
      mediaIds: disk.items.map(item => item.uploadId) });
  } catch (error) {
    const current = read(projectId, expectedActor);
    if (first && error.serverRejection && error.code === 'WARRANTY_VERSION_CONFLICT' &&
        current?.requestId === requestId && !current.retried) store({ ...current, rejectedVersion: true });
    throw error;
  }
}
module.exports = { entry, call, read, select, attachments, release, freeze, send, receipt, forget, canClear,
  canRemovePendingMedia, removePendingMedia };
