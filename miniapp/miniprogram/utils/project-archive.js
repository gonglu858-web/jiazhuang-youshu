const { sha256Hex } = require('./sha256-hex');

function localTransport(projectId) {
  const runtime = typeof getApp === 'function' ? getApp()?.projectArchive : null;
  return runtime?.allowedProjectIds?.includes(projectId) && typeof runtime.request === 'function' ? runtime : null;
}

function saveArchive(result, content) {
  const fs = wx.getFileSystemManager();
  const directory = wx.env.USER_DATA_PATH + '/' + result.archiveId;
  const filePath = directory + '/' + result.filename;
  return new Promise((resolve, reject) => {
    const failed = () => reject(new Error('完整档案已生成，但无法保存到本机，请检查空间后重试。'));
    fs.mkdir({ dirPath: directory, success() {
      fs.writeFile({ filePath, data: content, success: () => resolve(filePath), fail: failed });
    }, fail: failed });
  });
}

async function verifyReceipt(runtime, file) {
  const receipt = await runtime.request({ action: 'verifyProjectArchive', projectId: file.projectId,
    expectedActor: file.actorUserId, archiveId: file.archiveId });
  if (receipt?.ok !== true || !['projectId', 'actorUserId', 'archiveId', 'filename', 'bytes', 'sha256']
    .every(key => receipt[key] === file[key])) {
    const error = new Error('无法核实本账号及项目的导出记录，请重试。');
    error.invalidArchive = receipt?.ok === true || (receipt?.ok === false &&
      ['NO_ACCESS', 'ENTRY_DISABLED', 'IDENTITY_UNAVAILABLE', 'BAD_INPUT'].includes(receipt.code));
    throw error;
  }
}

function verifyBytes(file, content) {
  const bytes = new Uint8Array(content);
  if (bytes.length !== file.bytes || sha256Hex(bytes) !== file.sha256) {
    throw new Error('档案长度或摘要不符，请重新导出。');
  }
}

function readSaved(file) {
  const data = wx.getFileSystemManager().readFileSync(file.filePath);
  verifyBytes(file, data);
  return data;
}

async function exportArchive(runtime, projectId, actorUserId, stillCurrent) {
  const body = await runtime.request({ action: 'exportProjectArchive', projectId, expectedActor: actorUserId });
  if (!stillCurrent()) return null;
  if (body?.ok !== true) throw new Error(body?.message || '档案导出失败，请重试。');
  if (body.projectId !== projectId || body.actorUserId !== actorUserId ||
      !/^archive_[a-zA-Z0-9_-]+$/.test(body.archiveId) ||
      typeof body.filename !== 'string' || body.filename.length > 120 ||
      /[\\/:*?"<>|\x00-\x1f]/.test(body.filename) || body.filename.startsWith('.') ||
      !/\+\d{4}-\d{2}-\d{2}\.zip$/.test(body.filename) ||
      !Number.isSafeInteger(body.bytes) || body.bytes < 22 || body.bytes > 64 * 1024 * 1024 ||
      !/^[a-f0-9]{64}$/.test(body.sha256) || typeof body.base64 !== 'string' ||
      body.base64.length !== Math.ceil(body.bytes / 3) * 4 || !body.base64.startsWith('UEsDB')) {
    throw new Error('档案回包与当前项目、账号或文件不符，请重新进入。');
  }
  const { archiveId, filename, bytes, sha256 } = body;
  const file = { projectId, actorUserId, archiveId, filename, bytes, sha256 };
  await verifyReceipt(runtime, file);
  if (!stillCurrent()) return null;
  const content = wx.base64ToArrayBuffer(body.base64);
  verifyBytes(file, content);
  file.filePath = await saveArchive(file, content);
  try {
    readSaved(file);
  } catch (error) {
    wx.getFileSystemManager().unlink({ filePath: file.filePath, fail() {} });
    throw error;
  }
  return file;
}

async function collectArchive(runtime, file, stillCurrent, startReceive) {
  if (typeof runtime.chooseLocalReceiver !== 'function') throw new Error('本地取件入口未开启。');
  const receive = await runtime.chooseLocalReceiver();
  if (!stillCurrent() || !receive) return false;
  await verifyReceipt(runtime, file);
  if (!stillCurrent()) return false;
  let content;
  try {
    content = readSaved(file);
  } catch (error) {
    error.invalidArchive = true;
    throw error;
  }
  // 核对接口绑定本次选定的接收端和交付尝试。
  startReceive(typeof receive.checkReceipt === 'function' ? receive.checkReceipt.bind(receive) : null);
  await receive({ archiveId: file.archiveId, filename: file.filename, content });
  return true;
}
async function checkDeliveryReceipt(checkReceipt, file) {
  const { archiveId, filename, bytes, sha256 } = file;
  try {
    const result = await checkReceipt({ archiveId, filename, bytes, sha256 });
    if (result?.archiveId === archiveId && result.filename === filename &&
        result.bytes === bytes && result.sha256 === sha256) {
      // notReceived 只用于接收端已证实本次未写入且不会再写入。
      if (result.status === 'received' || result.status === 'notReceived') return result.status;
    }
  } catch { /* 核对未取得可信结果，保留原笔。 */ }
  return 'unknown';
}

module.exports = { localTransport, exportArchive, collectArchive, verifyReceipt, checkDeliveryReceipt };
