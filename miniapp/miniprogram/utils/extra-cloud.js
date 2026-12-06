const client = require('./issue-client');
const media = require('./site-media');
const { sha256Hex } = require('./sha256-hex');
const model = require('./extra-work');

function entry(projectId) {
  const state = client.checkEntry(projectId);
  return state.allowed && !state.cfg.originalReportTrial && !state.cfg.sameIssuePhotos ? state : null;
}
const call = (action, projectId, data = {}) => client.call(action, projectId, data);
const key = (projectId, actor, extraId) => 'extra-work/1/' + client.checkEntry(projectId).envId + '/' + projectId + '/' + actor + '/' + (extraId || 'new');
function read(projectId, actor, extraId) {
  const saved = wx.getStorageSync(key(projectId, actor, extraId));
  if (!saved) return null;
  const row = JSON.parse(saved);
  if (row.projectId !== projectId || row.expectedActor !== actor || row.extraId !== extraId ||
      !row.requestId || !Array.isArray(row.items)) throw new Error('无法核对本机原笔。');
  return row;
}
function store(row) {
  wx.setStorageSync(key(row.projectId, row.expectedActor, row.extraId), JSON.stringify(row));
}
function ownPath(item) {
  const root = wx.env?.USER_DATA_PATH;
  const ext = item.kind === 'image' ? 'jpg' : item.kind === 'video' ? 'mp4' : item.name?.split('.').at(-1).toLowerCase();
  return root && /^m-[\w-]+$/.test(item.id) && ['jpg', 'mp4', ...model.allowedExtensions].includes(ext)
    ? root + '/renovation-extra-' + item.id + '.' + ext : '';
}
async function keep(item) {
  const path = ownPath(item);
  if (!path) throw new Error('无法创建增项影像副本。');
  await new Promise((success, fail) => wx.getFileSystemManager().copyFile({ srcPath: item.path, destPath: path, success, fail }));
  return { ...item, path, ownedCopy: true };
}
async function release(items) {
  const paths = new Set(items.filter(item => item.ownedCopy && item.path === ownPath(item)).map(item => item.path));
  await Promise.all([...paths].map(filePath => new Promise(resolve => {
    try { wx.getFileSystemManager().unlink({ filePath, success: resolve, fail: resolve }); }
    catch { resolve(); }
  })));
}
async function forget(row, allowed = () => true) {
  const latest = read(row.projectId, row.expectedActor, row.extraId);
  if (latest?.requestId !== row.requestId || latest.expectedVersion !== row.expectedVersion || !allowed(latest)) return false;
  wx.removeStorageSync(key(row.projectId, row.expectedActor, row.extraId));
  await release(latest.items);
  return true;
}
const rejectedAssignee = row => row?.sent === true && row.assigneeRejected === true && !row.retried &&
  model.dispatchOps.includes(row.input?.operation);
const canEnd = row => !!row && (!row.sent || row.stale === true && !row.retried || rejectedAssignee(row));
const needsLegacyTrade = row => model.proposalOps.includes(row?.input?.operation) &&
  !!row.input.form && !Object.hasOwn(row.input.form, 'trade');
const canSupplyTrade = row => needsLegacyTrade(row) && row.sent !== true && !row.retried;
const canDiscardLegacyRevision = row => canSupplyTrade(row) && row.input.operation === 'revise' &&
  typeof row.extraId === 'string' && !!row.extraId && Number.isSafeInteger(row.expectedVersion) && row.expectedVersion > 0 &&
  (row.sent === undefined || row.sent === false);
function supplyTrade(row, trade) {
  const latest = read(row.projectId, row.expectedActor, row.extraId);
  if (latest?.requestId !== row.requestId || latest.expectedVersion !== row.expectedVersion || !canSupplyTrade(latest)) {
    throw new Error('原报价已变化，请重新核对。');
  }
  const input = { ...latest.input, form: { ...latest.input.form, trade } };
  model.payload(input);
  latest.input = input;
  store(latest);
  return latest;
}
function freeze(projectId, expectedActor, extraId, expectedVersion, input, files) {
  if (read(projectId, expectedActor, extraId)) throw new Error('请先继续原笔。');
  const row = { projectId, expectedActor, extraId, expectedVersion, requestId: media.uid(), input,
    items: files.map(item => ({ ...item, phase: 'new', part: 0 })) };
  store(row);
  return row;
}
function receipt(row) {
  return call('getExtraReceipt', row.projectId, { expectedActor: row.expectedActor, requestId: row.requestId });
}
async function send(row, checkPage) {
  const { projectId, extraId, expectedActor, expectedVersion, requestId } = row;
  const { operation } = row.input;
  const binding = { extraId, expectedActor, expectedVersion, requestId, operation };
  const scope = { mode: 'extraWork', batchId: extraId, materialVersion: expectedVersion, operation, requestId };
  const live = () => {
    checkPage();
    const current = read(projectId, expectedActor, extraId);
    if (current?.requestId !== requestId) throw new Error('增项原笔已变化。');
    return current;
  };
  function advance(i, old, patch) {
    const current = live(), saved = current.items[i];
    if (saved.phase !== old.phase || saved.part !== old.part) throw new Error('原笔已由其他页面推进，请重新读取。');
    Object.assign(saved, patch);
    store(current);
    return saved;
  }
  if (needsLegacyTrade(live())) throw new Error('请先核对旧报价，并补选实际施工工种。');
  for (let i = 0; i < row.items.length; i++) {
    let item = live().items[i];
    if (item.phase === 'confirmed') continue;
    if (item.kind === 'file') {
      const data = wx.getFileSystemManager().readFileSync(item.path);
      if (data.byteLength !== item.bytes) throw new Error('报价依据原文件大小已变化。');
      const digest = sha256Hex(new Uint8Array(data));
      if (item.digest && item.digest !== digest) throw new Error('报价依据原文件内容已变化。');
      if (!item.digest) item = advance(i, item, { digest });
      for (let part = item.part; part * model.partBytes < data.byteLength; part++) {
        live();
        const body = data.slice(part * model.partBytes, (part + 1) * model.partBytes);
        const result = await call('putExtraDocument', projectId, { ...binding, clientKey: item.id, name: item.name,
          bytes: item.bytes, part, base64: wx.arrayBufferToBase64(body) });
        if (item.uploadId && item.uploadId !== result.documentId) throw new Error('报价依据原编号不符。');
        item = advance(i, item, { uploadId: result.documentId, part: part + 1,
          phase: (part + 1) * model.partBytes >= data.byteLength ? 'confirmed' : 'new' });
      }
      continue;
    }
    if (item.phase === 'new') {
      const intent = await call('prepareExtraMedia', projectId, { ...binding, clientKey: item.id, declared: item.declared });
      item = advance(i, item, { phase: intent.confirmed ? 'confirmed' : 'prepared', uploadId: intent.uploadId, cloudPath: intent.cloudPath });
    }
    if (item.phase === 'prepared') {
      item = advance(i, item, { phase: 'sending' });
      let fileID;
      try { fileID = await media.upload(item.cloudPath, item.path, entry(projectId)?.envId); }
      catch (error) {
        if (error.uploadNotWritten === true) advance(i, item, { phase: 'prepared' });
        throw error;
      }
      item = advance(i, item, { phase: 'uploaded', fileID });
    }
    if (['sending', 'uploaded'].includes(item.phase)) {
      const confirmed = await client.confirmIssueMedia(projectId, { ...scope, action: 'confirmSiteMediaUpload',
        uploadId: item.uploadId, ...(item.fileID ? { fileID: item.fileID } : {}) });
      if (confirmed.uploadId !== item.uploadId || !confirmed.uploadFileID ||
          item.fileID && item.fileID !== confirmed.uploadFileID) throw new Error('影像回执与原笔不符。');
      advance(i, item, { phase: 'confirmed' });
    }
  }
  const disk = live();
  if (disk.stale && !disk.retried) throw new Error('旧版本已被拒写，请核对新版。');
  if (rejectedAssignee(disk)) throw new Error('原派工已被拒写，请核对后重新选人。');
  const first = !disk.sent;
  if (!first) disk.retried = true;
  disk.sent = true;
  store(disk);
  try {
    return await call('saveExtraWork', projectId, { ...disk.input, ...binding, evidenceIds: disk.items.map(item => item.uploadId) });
  } catch (error) {
    const assigneeRejected = model.dispatchOps.includes(operation) && error.code === 'EXTRA_ASSIGNEE_UNAVAILABLE';
    if (first && error.serverRejection === true && (error.code === 'EXTRA_VERSION_CONFLICT' || assigneeRejected)) {
      const latest = read(projectId, expectedActor, extraId);
      if (latest?.requestId === requestId && !latest.retried) {
        store({ ...latest, ...(assigneeRejected ? { assigneeRejected: true } : { stale: true }) });
      }
    }
    throw error;
  }
}
function bytesToFile(path, buffer, append) {
  const fs = wx.getFileSystemManager();
  return new Promise((success, fail) => fs[append ? 'appendFile' : 'writeFile']({ filePath: path, data: buffer, success, fail }));
}
async function open(projectId, extraId, historyVersion, evidenceId, stillCurrent) {
  const route = { extraId, historyVersion, evidenceId };
  const first = await call('getExtraEvidence', projectId, { ...route, part: 0 });
  if (first.kind !== 'file') return { ...first, path: first.url };
  const path = wx.env.USER_DATA_PATH + '/renovation-extra-open-' + media.uid() + '.' + first.name.split('.').at(-1).toLowerCase();
  try {
    for (let part = 0; part < first.count; part++) {
      const row = part === 0 ? first : await call('getExtraEvidence', projectId, { ...route, part });
      if (!stillCurrent() || row.count !== first.count || row.name !== first.name) throw new Error('依据读取已变化。');
      await bytesToFile(path, wx.base64ToArrayBuffer(row.base64), part > 0);
    }
    return { ...first, path, temporary: true };
  } catch (error) {
    discardOpen(path);
    throw error;
  }
}
function discardOpen(path) {
  if (typeof path !== 'string' || !path.startsWith(wx.env.USER_DATA_PATH + '/renovation-extra-open-')) return;
  try { wx.getFileSystemManager().unlink({ filePath: path }); } catch { /* 文件可能已由本机移除 */ }
}
module.exports = { entry, call, read, keep, release, freeze, forget, canEnd, rejectedAssignee,
  needsLegacyTrade, canSupplyTrade, canDiscardLegacyRevision, supplyTrade, receipt, send, open, discardOpen };
