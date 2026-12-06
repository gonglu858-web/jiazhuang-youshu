const client = require('./issue-client');
const media = require('./site-media');
const { actionLabels, mediaActions } = require('./material-batch');
const isVersioned = row => !!row?.batchId && Number.isSafeInteger(row.expectedVersion) && row.expectedVersion > 0 &&
  row.operation !== 'add' && Object.hasOwn(actionLabels, row.operation);
// 成功回执另行优先核对。只有首次业务拒写，或影像续交尚未发过业务写入，才有资格结束旧版本。
const isRejected = row => isVersioned(row) && row.businessSent === true && !row.businessRetried &&
  row.businessRejection === (row.operation === 'confirm' ? 'MATERIAL_CONFIRM_VERSION_CONFLICT' : 'MATERIAL_BATCH_VERSION_CONFLICT');
const canEndStale = row => isRejected(row) || isVersioned(row) && !row.businessSent && mediaActions.includes(row.operation);

function copyPath(item) {
  const root = wx.env?.USER_DATA_PATH;
  if (!root || !/^m-[A-Za-z0-9-]{1,80}$/.test(item?.id) || !['image', 'video'].includes(item.type)) return '';
  return root + '/renovation-material-' + item.id + (item.type === 'image' ? '.jpg' : '.mp4');
}
async function keepCopy(item) {
  const path = copyPath(item);
  if (!path) throw new Error('无法保存本笔材料影像。');
  await new Promise((resolve, reject) => wx.getFileSystemManager().copyFile({
    srcPath: item.path, destPath: path, success: resolve, fail: reject
  }));
  Object.assign(item, { path, saved: true, materialCopy: true });
}
async function releaseCopies(items) {
  const paths = new Set(items.filter(item => item?.materialCopy === true && item.saved === true &&
    item.path && item.path === copyPath(item)).map(item => item.path));
  await Promise.all([...paths].map(filePath => new Promise(resolve => {
    try { wx.getFileSystemManager().unlink({ filePath, success: resolve, fail: resolve }); }
    catch { resolve(); }
  })));
}

function entry(projectId) {
  const state = projectId ? client.checkEntry(projectId) : client.entryState();
  return state.allowed && !state.cfg?.originalReportTrial && !state.cfg?.sameIssuePhotos ? state : null;
}
const call = (action, projectId, body = {}) => client.call(action, projectId, body);
const key = (projectId, actor) => 'material-batch/1/' + client.checkEntry(projectId).envId + '/' + projectId + '/' + actor;
function read(projectId, actor) {
  const str = wx.getStorageSync(key(projectId, actor));
  if (!str) return null;
  const row = JSON.parse(str);
  if (row.projectId !== projectId || row.expectedActor !== actor || !row.requestId || !Array.isArray(row.items)) {
    throw new Error('无法核对本机材料提交。');
  }
  return row;
}
function save(row) { wx.setStorageSync(key(row.projectId, row.expectedActor), JSON.stringify(row)); }
async function forget(row, verifiedStale = false) {
  const current = read(row.projectId, row.expectedActor);
  if (current?.requestId !== row.requestId || verifiedStale && !canEndStale(current)) return false;
  wx.removeStorageSync(key(row.projectId, row.expectedActor));
  await releaseCopies(current.items);
  return true;
}

function freeze(projectId, actor, batch, input, items) {
  if (read(projectId, actor)) throw new Error('请先继续本机原笔。');
  const row = { projectId, requestId: media.uid(), expectedActor: actor, batchId: batch?.id ?? null,
    expectedVersion: batch?.version ?? 0, ...input, items: items.map(item => ({ ...item, phase: 'new' })) };
  save(row);
  return row;
}
function receipt(row) {
  return call('getMaterialReceipt', row.projectId, { expectedActor: row.expectedActor, requestId: row.requestId });
}
async function send(row, checkPage) {
  const { projectId, expectedActor, expectedVersion, batchId, requestId } = row;
  const binding = { expectedActor, expectedVersion, requestId, batchId, operation: row.operation };
  const scope = { batchId, mode: 'materialBatch', materialVersion: expectedVersion, requestId, operation: row.operation };
  const live = () => {
    checkPage();
    const disk = read(projectId, expectedActor);
    if (disk?.requestId !== requestId) throw new Error('原笔已变化，请重新读取。');
    return disk;
  };
  function advance(index, from, patch) {
    const disk = live();
    if (disk.items[index].phase !== from) throw new Error('原上传已由其他页面推进，请重新读取。');
    Object.assign(disk.items[index], patch);
    save(disk);
    return disk.items[index];
  }
  for (let i = 0; i < row.items.length; i++) {
    let item = live().items[i];
    if (item.phase === 'new') {
      const intent = await call('prepareMaterialMedia', projectId, { ...binding, clientKey: item.id, declared: item.declared });
      item = advance(i, 'new', { phase: intent.confirmed ? 'confirmed' : 'prepared', uploadId: intent.uploadId, cloudPath: intent.cloudPath });
    }
    if (item.phase === 'prepared') {
      item = advance(i, 'prepared', { phase: 'sending' });
      let fileID;
      try { fileID = await media.upload(item.cloudPath, item.path, client.checkEntry(projectId).envId); }
      catch (error) {
        advance(i, 'sending', { phase: error.uploadNotWritten === true ? 'prepared' : 'sending' });
        throw error;
      }
      item = advance(i, 'sending', { phase: 'uploaded', fileID });
    }
    if (item.phase === 'uploaded' || item.phase === 'sending') {
      const confirmed = await client.confirmIssueMedia(projectId, { ...scope, action: 'confirmSiteMediaUpload',
        uploadId: item.uploadId, ...(item.fileID ? { fileID: item.fileID } : {}) });
      if (confirmed.uploadId !== item.uploadId || !confirmed.uploadFileID ||
          item.fileID && item.fileID !== confirmed.uploadFileID) throw new Error('影像确认与原上传不符。');
      advance(i, item.phase, { phase: 'confirmed' });
    }
  }
  const disk = live();
  if (disk.items.some(item => item.phase !== 'confirmed')) throw new Error('原影像尚待确认。');
  if (isRejected(disk)) throw new Error('该版本的材料操作未保存，请核对最新批次。');
  const firstSend = !disk.businessSent;
  if (!firstSend && isVersioned(disk)) disk.businessRetried = true;
  disk.businessSent = true;
  save(disk);
  try {
    return await call('saveMaterialBatch', projectId, { ...binding, note: disk.note, form: disk.form,
      mediaIds: disk.items.map(item => item.uploadId) });
  } catch (error) {
    if (firstSend && error.serverRejection === true && isRejected({ ...disk, businessRejection: error.code })) {
      const current = read(projectId, expectedActor);
      if (current?.requestId === requestId && !current.businessRetried) save({ ...current, businessRejection: error.code });
    }
    throw error;
  }
}
module.exports = { entry, call, read, forget, freeze, receipt, send, canEndStale, keepCopy, releaseCopies };
