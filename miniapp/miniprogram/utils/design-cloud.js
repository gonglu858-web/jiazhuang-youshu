const client = require('./issue-client');
const model = require('./design-model');
const { uid } = require('./site-media');
const { sha256Hex } = require('./sha256-hex');

function entry(projectId) {
  const state = client.checkEntry(projectId);
  return state.allowed && !state.cfg.originalReportTrial && !state.cfg.sameIssuePhotos;
}
const call = (action, projectId, data = {}) => client.call(action, projectId, data);
const key = (projectId, actor, id) => 'design/1/' + client.checkEntry(projectId).envId + '/' + projectId + '/' + actor + '/' + (id || 'new');
function read(projectId, actor, id) {
  const raw = wx.getStorageSync(key(projectId, actor, id));
  if (!raw) return null;
  const row = JSON.parse(raw);
  if (row.projectId !== projectId || row.expectedActor !== actor || row.designId !== id ||
      !model.token(row.requestId) || !Array.isArray(row.items)) throw new Error('无法核对原设计资料草稿。');
  return row;
}
const store = row => wx.setStorageSync(key(row.projectId, row.expectedActor, row.designId), JSON.stringify(row));

function pathOf(id, name, kind) {
  const ext = model.extension(name);
  if (!wx.env?.USER_DATA_PATH || !/^m-[\w-]+$/.test(id) || !model.format(name)) return '';
  return wx.env.USER_DATA_PATH + '/renovation-design-' + kind + '-' + id + '.' + ext;
}
async function keep(file, binding) {
  const id = uid(), name = file.name, bytes = file.size, format = model.format(name);
  const path = pathOf(id, name, 'draft');
  if (!path || !file.path || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > model.maxBytes) {
    throw new Error('请选择 8 MiB 内有效的设计附件。');
  }
  const data = wx.getFileSystemManager().readFileSync(file.path);
  if (data.byteLength !== bytes || !model.matchesHeader(name, new Uint8Array(data))) throw new Error('文件内容与所选格式不符。');
  const digest = sha256Hex(new Uint8Array(data));
  await new Promise((success, fail) => wx.getFileSystemManager().copyFile({ srcPath: file.path, destPath: path, success, fail }));
  return { ...binding, id, name, path, bytes, format, digest };
}
function unlink(filePath) {
  return new Promise(resolve => {
    try { wx.getFileSystemManager().unlink({ filePath, success: resolve, fail: resolve }); }
    catch { resolve(); }
  });
}
const release = items => Promise.all(items.filter(item => item.path === pathOf(item.id, item.name, 'draft')).map(item => unlink(item.path)));
function freeze(projectId, actor, designId, version, form, items) {
  if (read(projectId, actor, designId)) throw new Error('请先核对原笔。');
  if (items.some(item => item.actor !== actor || item.projectId !== projectId || item.designId !== designId ||
      item.version !== version || item.path !== pathOf(item.id, item.name, 'draft'))) throw new Error('附件不属于本次版本。');
  const row = { projectId, expectedActor: actor, designId, expectedVersion: version, requestId: uid(), form,
    items: items.map(item => ({ ...item, part: 0 })) };
  store(row);
  return row;
}
const mayDiscard = row => !!row && (row.sent === undefined || row.rejectedVersion === true && !row.retried);
async function forget(row, discard = false) {
  const latest = read(row.projectId, row.expectedActor, row.designId);
  if (latest?.requestId !== row.requestId || latest.expectedVersion !== row.expectedVersion || discard && !mayDiscard(latest)) return false;
  wx.removeStorageSync(key(row.projectId, row.expectedActor, row.designId));
  await release(latest.items);
  return true;
}
const receipt = row => call('getDesignReceipt', row.projectId, { expectedActor: row.expectedActor, requestId: row.requestId });

async function send(row, checkPage) {
  const { projectId, expectedActor, designId, expectedVersion, requestId } = row;
  const binding = { expectedActor, designId, expectedVersion, requestId };
  const live = () => {
    checkPage();
    const current = read(projectId, expectedActor, designId);
    if (current?.requestId !== requestId) throw new Error('原笔已变化，请重新读取。');
    return current;
  };
  for (let index = 0; index < row.items.length; index++) {
    let item = live().items[index];
    if (item.part === Math.ceil(item.bytes / model.partBytes)) continue;
    const data = wx.getFileSystemManager().readFileSync(item.path);
    if (data.byteLength !== item.bytes || sha256Hex(new Uint8Array(data)) !== item.digest) throw new Error('设计附件原文件已变化。');
    for (let part = item.part; part * model.partBytes < item.bytes; part++) {
      live();
      const chunk = data.slice(part * model.partBytes, (part + 1) * model.partBytes);
      const reply = await call('putDesignFile', projectId, { ...binding, kind: row.form.kind, clientKey: item.id,
        name: item.name, bytes: item.bytes, part, base64: wx.arrayBufferToBase64(chunk) });
      const current = live(), saved = current.items[index];
      if (saved.part !== part || saved.id !== item.id || saved.uploadId && saved.uploadId !== reply.fileId) {
        throw new Error('原附件已由另一页面推进，请重新读取。');
      }
      Object.assign(saved, { part: part + 1, uploadId: reply.fileId });
      store(current);
    }
  }
  const current = live();
  if (current.rejectedVersion) throw new Error('当前版本已更新，请核对后重新建立版本。');
  const first = !current.sent;
  if (!first) current.retried = true;
  current.sent = true;
  store(current);
  try {
    return await call('saveDesign', projectId, { ...binding, form: current.form, fileIds: current.items.map(item => item.uploadId) });
  } catch (error) {
    const latest = read(projectId, expectedActor, designId);
    if (first && error.serverRejection === true && error.code === 'DESIGN_VERSION_CONFLICT' &&
        latest?.requestId === requestId && !latest.retried) store({ ...latest, rejectedVersion: true });
    throw error;
  }
}
function write(filePath, data, append) {
  const fs = wx.getFileSystemManager();
  return new Promise((success, fail) => fs[append ? 'appendFile' : 'writeFile']({ filePath, data, success, fail }));
}
async function open(projectId, designId, version, file, checkPage) {
  const path = pathOf(uid(), file.name, 'view');
  if (!path) throw new Error('附件名称无效。');
  try {
    const count = Math.ceil(file.bytes / model.partBytes);
    for (let part = 0; part < count; part++) {
      const reply = await call('getDesignFile', projectId, { designId, version, fileId: file.id, part });
      checkPage();
      if (reply.name !== file.name || reply.bytes !== file.bytes || reply.count !== count) throw new Error('返回的附件与所选版本不符。');
      const data = wx.base64ToArrayBuffer(reply.base64);
      if (data.byteLength !== model.partLength(file.bytes, part)) throw new Error('附件分段长度不符。');
      await write(path, data, part > 0);
    }
    checkPage();
    return path;
  } catch (error) {
    await unlink(path);
    throw error;
  }
}
module.exports = { entry, call, keep, release, freeze, read, send, receipt, mayDiscard, forget, open, unlink };
