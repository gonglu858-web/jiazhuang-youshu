const client = require('./issue-client');
const pilot = require('./pilot-admission');
const { stages: threePersonStages, trialRequest } = require('./stage-trial');
const media = require('./site-media');
const labels = { apply: '师傅申请验收', submit: '管家提交验收', sendBack: '管家退回施工',
  accept: '主业主验收通过', reject: '主业主未通过', arrange: '管家安排返工' };
const completion = require('./completion');
const waterproof = require('./waterproof');
const { sha256Hex } = require('./sha256-hex');
const completionGateRejections = ['COMPLETION_MATERIALS_OPEN', 'COMPLETION_MATERIALS_UNAVAILABLE',
  'COMPLETION_STAGES_OPEN', 'STAGE_ISSUES_OPEN', 'COMPLETION_ISSUE_EPOCH_CHANGED'];
const isCompletionAccept = row => row?.stage === completion.name && row.operation === 'accept';
const isWaterproofAccept = row => row?.stage === waterproof.name && row.operation === 'accept';
const isPilotAccept = row => row?.pilotMode === true && row.operation === 'accept';
const isWindowWaterDecision = row => row?.stage === waterproof.name && row.expectedVersion === 6 &&
  /^water-[A-Za-z0-9_-]{1,64}-6-(accept|reject)$/.test(row.requestId) && row.requestId.endsWith('-' + row.operation);
const isThreePersonDraft = row => trialRequest(row?.stage, row?.requestId) && row.requestId.endsWith('-' + row.operation);
const durablePhotos = row => row?.pilotMode === true || isThreePersonDraft(row);
const requiresExactReceipt = row => isWindowWaterDecision(row) || durablePhotos(row);
const canVerifyAccept = row => isCompletionAccept(row) || isWaterproofAccept(row) || isPilotAccept(row);
const explicitlyRejected = (row, code) => isWaterproofAccept(row) ? code === 'WATERPROOF_EVIDENCE_UNVERIFIED' :
  isPilotAccept(row) ? ['STAGE_ISSUES_OPEN', 'PILOT_STAGE_ISSUE_EPOCH_CHANGED'].includes(code) :
  isCompletionAccept(row) && completionGateRejections.includes(code);
const isRejectedAccept = row => canVerifyAccept(row) && row.businessSent === true &&
  !row.businessRetried && explicitlyRejected(row, row.businessRejection);
const actionPrefixes = new Map([['拆改', 'Demolition'], ['砌墙', 'Masonry'], ['水电隐蔽工程', 'Utilities'], ['泥瓦铺贴', 'Tiling'], ['木工施工', 'Carpentry'], ['防水与闭水试验', 'Waterproof'], ['油漆施工', 'Painting'], ['美缝', 'Grouting'], ['安装与收口', 'Installation'], ['保洁', 'Cleaning'], [completion.name, 'Completion']]);
function prefix(stageName = '拆改') {
  if (!actionPrefixes.has(stageName)) throw new Error('无法识别验收阶段。');
  return actionPrefixes.get(stageName);
}
function call(stageName, action, projectId, body, pilotMode = false) {
  return client.call(action.replace('Demolition', prefix(stageName)), projectId, body,
    pilotMode ? pilot.stageProof(projectId, stageName) : undefined);
}
const key = (p, user, stageName, pilotMode) => 'stage-acceptance/1/' +
  (pilotMode ? pilot.stageProof(p, stageName).envId + (pilot.singleDemolition ? '/pilot-demolition-apply' : '/pilot') : client.checkEntry(p).envId) +
  '/' + p + '/' + user + (stageName && stageName !== '拆改' ? '/' + prefix(stageName).toLowerCase() : '');
function read(p, user, stageName = '拆改', pilotMode = false) {
  const value = wx.getStorageSync(key(p, user, stageName, pilotMode));
  if (!value) return null;
  const row = JSON.parse(value);
  if ((row.stage ?? '拆改') !== stageName || row.projectId !== p || row.expectedActor !== user || !row.requestId ||
    (row.pilotMode === true) !== pilotMode || !Array.isArray(row.items)) {
    throw new Error('本机验收记录无法核对。');
  }
  return row;
}
function save(row) { wx.setStorageSync(key(row.projectId, row.expectedActor, row.stage, row.pilotMode), JSON.stringify(row)); }
function forget(row) {
  const current = read(row.projectId, row.expectedActor, row.stage, row.pilotMode);
  if (current?.requestId !== row.requestId) return;
  const draftKey = key(row.projectId, row.expectedActor, row.stage, row.pilotMode);
  if (durablePhotos(current)) {
    try { releaseTrialCopies(current, draftKey); }
    catch { /* 保留业务草稿，后续重新核对回执及回收，不影响已读到的归档结果。 */ }
  } else wx.removeStorageSync(draftKey);
}
function trialCopyPath(row, index) {
  if (!wx.env?.USER_DATA_PATH || !/^m-[A-Za-z0-9-]+$/.test(row.photoCopyId || '') ||
      !Number.isInteger(index) || index < 0 || index >= (row.pilotMode ? 9 : 3)) return '';
  const flow = threePersonStages.get(row.stage);
  if (!row.pilotMode && !flow) return '';
  const ownerScope = row.pilotMode ? key(row.projectId, row.expectedActor, row.stage, true) :
    [client.checkEntry(row.projectId).envId, row.projectId, row.expectedActor].join('/');
  const digest = sha256Hex([ownerScope, row.requestId, row.photoCopyId].join('/'));
  return `${wx.env.USER_DATA_PATH}/renovation-${row.pilotMode ? 'pilot' : flow.requestPrefix}-${digest}-${index + 1}.jpg`;
}
const trialCleanupKey = (projectId, actor, stage, pilotMode) => key(projectId, actor, stage, pilotMode) + '/copy-cleanup';
function readTrialCleanup(storageKey, stage, pilotMode) {
  const saved = wx.getStorageSync(storageKey);
  if (!saved) return [];
  const entries = JSON.parse(saved);
  if (!Array.isArray(entries) || !entries.every(entry => /^m-[A-Za-z0-9-]+$/.test(entry?.photoCopyId || '') &&
    (pilotMode ? /^pilot-m-[A-Za-z0-9-]+$/.test(entry.requestId) : trialRequest(stage, entry.requestId, 'apply|submit')) &&
    Array.isArray(entry.indexes) && entry.indexes.every(i => Number.isInteger(i) && i >= 0 && i < (pilotMode ? 9 : 3)))) {
    throw new Error('无法核对本机验收副本归属。');
  }
  return entries;
}
function rememberTrialCopies(row, indexes) {
  if (!indexes.length) return;
  const storageKey = trialCleanupKey(row.projectId, row.expectedActor, row.stage, row.pilotMode);
  let entries = readTrialCleanup(storageKey, row.stage, row.pilotMode);
  if (!entries.some(entry => entry.photoCopyId === row.photoCopyId)) {
    entries.push({ requestId: row.requestId, photoCopyId: row.photoCopyId, indexes });
    wx.setStorageSync(storageKey, JSON.stringify(entries));
    entries = readTrialCleanup(storageKey, row.stage, row.pilotMode);
  }
  const saved = entries.find(entry => entry.photoCopyId === row.photoCopyId);
  if (saved?.requestId !== row.requestId || !indexes.every(i => saved.indexes.includes(i))) {
    throw new Error('无法核对本笔验收副本归属。');
  }
}
function releaseTrialCopies(row, draftKey) {
  const indexes = row.items.flatMap((item, i) => item.path && item.path === trialCopyPath(row, i) ? [i] : []);
  // 兼容升级前已创建的副本。先保留归属，再解除草稿的引用。
  rememberTrialCopies(row, indexes);
  if (draftKey) wx.removeStorageSync(draftKey);
  if (indexes.length) retryTrialCleanup(row.projectId, row.expectedActor, row.stage, row.photoCopyId, row.pilotMode);
}
function retryTrialCleanup(projectId, actor, stage, onlyCopyId, pilotMode) {
  if (!pilotMode && !threePersonStages.has(stage)) return;
  const storageKey = trialCleanupKey(projectId, actor, stage, pilotMode);
  try {
    const entries = readTrialCleanup(storageKey, stage, pilotMode);
    if (!entries.length) return;
    const active = read(projectId, actor, stage, pilotMode);
    const fs = wx.getFileSystemManager();
    let changed = false;
    for (const entry of entries) {
      if (entry.photoCopyId === active?.photoCopyId || (onlyCopyId && onlyCopyId !== entry.photoCopyId)) continue;
      entry.indexes = entry.indexes.filter(index => {
        const path = trialCopyPath({ ...entry, projectId, stage, expectedActor: actor, pilotMode }, index);
        if (!path) return true;
        try { fs.unlinkSync(path); }
        catch (error) { if (!require('./site-record-draft').isMissingError(error, path)) return true; }
        changed = true;
        return false;
      });
    }
    if (!changed) return;
    const pending = entries.filter(entry => entry.indexes.length);
    if (pending.length) wx.setStorageSync(storageKey, JSON.stringify(pending));
    else wx.removeStorageSync(storageKey);
  } catch { /* 文件系统或本机记录暂不可用，下次正常进页再核对。 */ }
}
function canReadPath(path) {
  try { wx.getFileSystemManager().accessSync(path); return true; } catch { return false; }
}
const needsTrialSource = item => item.phase === 'new' || item.phase === 'prepared';
function trialMissingNotice(row) {
  if (!durablePhotos(row)) return '';
  const missing = row.items.flatMap((item, index) => item.phase !== 'confirmed' && !canReadPath(item.path) ? [index + 1] : []);
  return missing.length ? `本机缺少第 ${missing.join('、')} 张原照片，原笔已保留，请核对原文件。` : '';
}
function trialPhotoDigest(item) {
  const bytes = new Uint8Array(wx.getFileSystemManager().readFileSync(item.path));
  if (!bytes.length || bytes.length !== item.declared.bytes) throw new Error('照片大小与原声明不符。');
  return sha256Hex(bytes);
}
function keepTrialCopies(row) {
  const next = { ...row, photoCopyId: media.uid(), items: row.items.map(item => ({ ...item })) };
  const fs = wx.getFileSystemManager();
  const paths = [];
  let index = 0;
  let step = 'photo';
  try {
    for (const [i, item] of next.items.entries()) {
      index = i;
      if (item.phase === 'confirmed' || !needsTrialSource(item) && !canReadPath(item.path)) continue;
      const target = trialCopyPath(next, i);
      if (!target || canReadPath(target)) throw new Error('无法分配本笔照片位置。');
      paths.push({ index: i, target });
    }
    // 先持久登记并读回归属。复制中断或草稿未落盘时，仍可按本笔的路径回收。
    step = 'register';
    rememberTrialCopies(next, paths.map(path => path.index));
    step = 'photo';
    for (const path of paths) {
      index = path.index;
      const item = next.items[index];
      const digest = trialPhotoDigest(item);
      fs.copyFileSync(item.path, path.target);
      item.path = path.target;
      if (trialPhotoDigest(item) !== digest) throw new Error('副本内容与原照片不符。');
      item.photoSha256 = digest;
    }
    step = 'save';
    save(next);
    return next;
  } catch {
    // 草稿落盘结果若也无法读回，优先保留可能已被原笔引用的副本。
    // 回收函数会核对当前草稿是否仍引用同一个副本编号。
    if (step !== 'register') retryTrialCleanup(row.projectId, row.expectedActor, row.stage, next.photoCopyId);
    if (step === 'register') throw new Error('无法登记本笔照片副本，请检查本机存储后重试。本次尚未复制或上传照片。');
    if (step === 'save') throw new Error('本机原笔保存未能核实，请重新读取验收。本次尚未发送任何照片。');
    throw new Error(`无法保留本笔第 ${index + 1} 张原照片，请检查本机存储后重试。本次尚未发送任何照片。`);
  }
}
function freeze(page, operation) {
  const { actor, stage, note, checked, media: items } = page.data;
  const finalStage = page.data.stageName === completion.name;
  if (read(page.projectId, actor, page.data.stageName, page.data.pilotMode)) throw new Error('请先继续未完成的这笔验收。');
  const node = ['waterNode','waterCorrect'].includes(operation);
  const evidence = operation === 'apply' || (operation === 'submit' && !page.data.water) || node;
  if (!page.data.cloudActions[operation] || !page.data.cloudWritable) throw new Error('当前不能提交。');
  if (operation === 'accept' && page.data.openCount) throw new Error('请先核对并处理本阶段关联问题。');
  if ((operation !== 'accept' || finalStage) && !note.trim()) throw new Error('请填写说明或验收意见。');
  if (finalStage && ['submit', 'accept'].includes(operation) && page.data.completionBlocked) {
    throw new Error('请先处理项目竣工门槛，再重新核对。');
  }
  const handover = finalStage && operation === 'submit' ? completion.normalizeHandover(page.data.handover) : null;
  if (finalStage && operation === 'submit' && !handover) throw new Error('请填写交付物品和数量、交付日期及参与人员。');
  if (operation === 'submit' && page.data.water && (page.data.nodeForm || items.length)) throw new Error('请先完成当前节点，最终送审复用第四节点照片。');
  if (node && (!page.data.nodeForm || (page.data.nodeForm.hours && !['passed','failed'].includes(page.data.outcome)))) throw new Error('请核对节点并选择闭水结果。');
  if (operation === 'waterCorrect' && !page.data.reason.trim()) throw new Error('请填写节点更正原因。');
  if (evidence && items.filter(i => i.type === 'image').length < 3) throw new Error('请现场拍摄至少 3 张照片。');
  if (page.data.singleDemolition && (items.length !== 3 || items.some(i => i.type !== 'image'))) {
    throw new Error('请现场拍摄三张照片。');
  }
  if (page.data.singleDemolition && new Set(items.map(trialPhotoDigest)).size !== 3) {
    throw new Error('请分别拍摄三张不同的现场照片。');
  }
  if (evidence && items.some(item => (item.stage ?? '拆改') !== page.data.stageName ||
      item.actor !== actor || item.projectId !== page.projectId || item.version !== stage.version)) {
    throw new Error('影像不属于当前账号、阶段或验收版本，请重新拍摄。');
  }
  if (operation === 'submit' && !page.data.checks.every((_, i) => checked.includes(String(i)))) throw new Error('请完成全部检查项。');
  const plan = (operation === 'reject' && page.data.trialRejectPlan) || page.data.trialPlan;
  if (page.data.trialWindow && (!plan || plan.userId !== actor || plan.operation !== operation ||
      plan.version !== stage.version || (evidence && (items.length !== 3 || items.some(i => i.type !== 'image'))))) {
    throw new Error('请按本次验收要求重新核对账号和照片。');
  }
  const row = { stage: page.data.stageName, projectId: page.projectId,
    ...(page.data.pilotMode ? { pilotMode: true } : {}),
    requestId: plan ? plan.requestId : (page.data.pilotMode ? 'pilot-' : '') + media.uid(), expectedActor: actor, expectedVersion: stage.version,
    operation, note: note.trim(), checked: operation === 'submit' ? checked : [],
    ...(handover ? { handover } : {}),
    ...(node ? { node: { nodeIndex:page.data.nodeForm.index, outcome:page.data.outcome,
      correctVersion:page.data.correctVersion, reason:page.data.reason.trim(),
      ...(page.data.nodeForm.index === 3 ? { secondCoat:true } : {}) } } : {}),
    items: evidence ? items.map((i, n) => ({ id: plan ? plan.photos[n].clientKey : i.id,
      ...(plan ? { expected: plan.photos[n] } : {}), path: i.path, declared: i.declared, phase: 'new' })) : [] };
  if (row.stage === '木工施工' && plan && evidence) {
    for (const [index, item] of row.items.entries()) {
      const bytes = readPhoto(item, index + 1);
      item.photoSha256 = require('./sha256-hex').sha256Hex(new Uint8Array(bytes));
    }
  }
  if (durablePhotos(row) && row.items.length) return keepTrialCopies(row);
  save(row);
  return row;
}
function readPhoto(item, number) {
  const size = item.declared.bytes;
  if (!Number.isSafeInteger(size) || size < 1) throw new Error(`第 ${number} 张照片的大小无法核实。`);
  if (size > media.CARPENTRY_PHOTO_MAX_BYTES) throw new Error(`第 ${number} 张照片为 ${size} 字节，超过 512 KiB。`);
  const bytes = wx.getFileSystemManager().readFileSync(item.path);
  if (bytes.byteLength !== item.declared.bytes) throw new Error('原照片大小已变化。');
  return bytes;
}
async function send(row, ensurePage, firstPhotoRecovery = false, resumeOriginalDecision = false) {
  const { projectId, expectedVersion, expectedActor, operation, requestId, pilotMode } = row;
  const binding = { requestId, expectedActor, operation, expectedVersion, ...row.node };
  const mediaBinding = { mode: 'stageAcceptance', stage: row.stage ?? '拆改', stageVersion: expectedVersion, operation, requestId };
  const live = () => {
    ensurePage();
    const disk = read(projectId, expectedActor, row.stage, pilotMode);
    if (disk?.requestId !== requestId) throw new Error('原笔已变化，请重新读取。');
    return disk;
  };
  if (durablePhotos(row) && row.items.length) {
    const disk = live();
    const needsSource = item => needsTrialSource(item) || (pilotMode && item.phase === 'sending');
    if (disk.items.some(item => needsSource(item) && !canReadPath(item.path))) {
      throw new Error(trialMissingNotice(disk));
    }
    if (!disk.photoCopyId) keepTrialCopies(disk); // 旧草稿还有原文件时先迁入本笔持久副本。
    const saved = live();
    for (const [i, item] of saved.items.entries()) if (needsSource(item)) {
      let matches = false;
      try { matches = item.path === trialCopyPath(saved, i) && trialPhotoDigest(item) === item.photoSha256; } catch { /* 原件待核对 */ }
      if (!matches) throw new Error(`第 ${i + 1} 张原照片无法核对，已保留原笔和已有文件。`);
    }
  }
  function advance(index, phase, patch) {
    const disk = live();
    if (disk.items[index].phase !== phase) throw new Error('同笔验收已由另一页面推进，请重新读取。');
    Object.assign(disk.items[index], patch);
    save(disk);
    return disk.items[index];
  }
  async function confirmItem(index, item) {
    const result = await client.confirmIssueMedia(projectId, { ...mediaBinding, action: 'confirmSiteMediaUpload',
      uploadId: item.uploadId, ...(item.fileID ? { fileID: item.fileID } : {}) }, pilotMode ? pilot.stageProof(projectId, row.stage) : undefined);
    if (result.uploadId !== item.uploadId || !result.uploadFileID || (item.fileID && result.uploadFileID !== item.fileID)) {
      throw new Error('影像确认与原上传不符。');
    }
    advance(index, item.phase, { phase: 'confirmed' });
  }
  let recoveryPhotos;
  if (firstPhotoRecovery) {
    const disk = live();
    if (disk.items.length !== 3 || disk.stage !== '泥瓦铺贴' || operation !== 'apply' || expectedVersion !== 0 ||
        !['prepared', 'sending', 'uploaded', 'confirmed'].includes(disk.items[0].phase)) throw new Error('找不到相符的原笔首图。');
    recoveryPhotos = disk.items.map((item, index) => {
      if (item.phase === 'confirmed') return null;
      try { return readPhoto(item, index + 1); }
      catch { throw new Error(`第 ${index + 1} 张原照片不可读、大小变化或超过 512 KiB，请保留原笔。`); }
    });
  }
  for (let i = 0; i < row.items.length; i++) {
    let item = live().items[i];
    const partSize = 96 * 1024;
    let offsetToSend = 0;
    let prefixSha256;
    let bytes;
    const segmented = firstPhotoRecovery || (row.stage === '木工施工' && item.expected);
    if (pilotMode && ['prepared', 'sending'].includes(item.phase)) {
      const intent = await call(row.stage, 'prepareDemolitionMedia', projectId, { ...binding, resumePhoto: true,
        uploadId: item.uploadId, photoSha256: item.photoSha256 }, true);
      const priorGeneration = item.permitGeneration ?? 0;
      if (!intent.reused || intent.uploadId !== item.uploadId || !['upload', 'confirm'].includes(intent.recoveryAction) ||
        !Number.isSafeInteger(intent.permitGeneration) || intent.permitGeneration < priorGeneration ||
        (intent.permitGeneration === priorGeneration) !== (intent.cloudPath === item.cloudPath)) {
        throw new Error('原照片收件回执无法核对，已保留原笔。');
      }
      item = advance(i, item.phase, { phase: intent.recoveryAction === 'confirm' ? 'uploaded' : 'sending',
        cloudPath: intent.cloudPath, permitGeneration: intent.permitGeneration });
    }
    if (row.stage === '木工施工' && item.expected && ['prepared','sending','uploaded'].includes(item.phase)) {
      const intent = await call(row.stage, 'prepareDemolitionMedia', projectId, { ...binding, clientKey: item.id,
        declared: item.declared, photoSha256: item.photoSha256, resumePhoto: true });
      if (!intent.reused || intent.uploadId !== item.uploadId || intent.cloudPath !== item.cloudPath ||
          intent.requestId !== requestId) throw new Error('原照片编号无法核对。');
      if (Number.isSafeInteger(intent.partCount) && intent.partCount > 0 && intent.partCount * partSize < item.declared.bytes) {
        offsetToSend = intent.partCount * partSize;
        prefixSha256 = intent.prefixSha256;
      }
    }
    if (firstPhotoRecovery && item.phase !== 'confirmed') {
      bytes = recoveryPhotos[i];
      const { sha256Hex } = require('./sha256-hex');
      const photoSha256 = sha256Hex(new Uint8Array(bytes));
      const intent = await call(row.stage, 'prepareDemolitionMedia', projectId, { ...binding, clientKey: item.id,
        declared: item.declared, photoSha256, resumePhoto: true });
      if (intent.requestId !== requestId || intent.uploadId !== item.expected?.uploadId || intent.cloudPath !== item.expected?.cloudPath ||
          !['upload', 'confirm'].includes(intent.recoveryAction)) throw new Error('原照片恢复许可无法核对，请保留原笔。');
      if (intent.recoveryAction === 'upload' && (intent.partCount !== undefined || intent.prefixSha256 !== undefined)) {
        const offset = intent.partCount * partSize;
        if (!Number.isSafeInteger(intent.partCount) || offset <= 0 || offset >= bytes.byteLength ||
            sha256Hex(new Uint8Array(bytes, 0, offset)) !== intent.prefixSha256) {
          throw new Error('服务端已收照片前缀无法核对，请保留原笔并核对照片。');
        }
        offsetToSend = offset;
      }
      item = advance(i, item.phase, { phase: 'sending', uploadId: intent.uploadId, cloudPath: intent.cloudPath });
      if (intent.recoveryAction === 'confirm') {
        await confirmItem(i, item);
        continue;
      }
    }
    if (item.phase === 'new') {
      const intent = await call(row.stage, 'prepareDemolitionMedia', projectId, { ...binding, clientKey: item.id, declared: item.declared,
        ...(pilotMode && pilot.singleDemolition ? { photoSlot: i } : {}),
        ...(item.photoSha256 ? { photoSha256: item.photoSha256 } : {}) }, pilotMode);
      if (item.expected && (intent.uploadId !== item.expected.uploadId || intent.cloudPath !== item.expected.cloudPath)) {
        throw new Error('签发的上传地址与本批照片不符，已停止上传。');
      }
      if (pilotMode && (!Number.isSafeInteger(intent.permitGeneration) || intent.permitGeneration < 0)) {
        throw new Error('照片收件许可待核实，已保留原笔。');
      }
      item = advance(i, 'new', { phase: 'prepared', uploadId: intent.uploadId, cloudPath: intent.cloudPath,
        ...(pilotMode ? { permitGeneration: intent.permitGeneration } : {}) });
    }
    if (pilotMode && ['prepared', 'sending'].includes(item.phase)) {
      if (item.phase === 'prepared') item = advance(i, 'prepared', { phase: 'sending' });
      const bytes = readPhoto(item, i + 1);
      await call(row.stage, 'receiveDemolitionPhoto', projectId, { ...binding, uploadId: item.uploadId,
        permitGeneration: item.permitGeneration, photoBase64: wx.arrayBufferToBase64(bytes) }, true);
      item = advance(i, 'sending', { phase: 'uploaded' });
    } else if (segmented && ['prepared', 'sending'].includes(item.phase)) {
      if (!firstPhotoRecovery && item.phase === 'sending') {
        try {
          await confirmItem(i, item);
          continue;
        } catch (err) {
          if (!['TEMP_URL_FAILED', 'MEDIA_FACT_UNAVAILABLE', 'HTTP_STATUS_INVALID'].includes(err.code)) throw err;
        }
        live();
      }
      bytes = bytes || readPhoto(item, i + 1);
      const { sha256Hex } = require('./sha256-hex');
      if (!firstPhotoRecovery && sha256Hex(new Uint8Array(bytes)) !== item.photoSha256) throw new Error('原照片内容已变化，请保留原笔。');
      if (!firstPhotoRecovery && offsetToSend && sha256Hex(new Uint8Array(bytes, 0, offsetToSend)) !== prefixSha256) offsetToSend = 0;
      if (item.phase === 'prepared') item = advance(i, 'prepared', { phase: 'sending' });
      for (let offset = offsetToSend; offset < bytes.byteLength; offset += partSize) {
        live();
        const part = bytes.slice(offset, offset + partSize);
        const reply = await client.call(firstPhotoRecovery ? 'uploadTilingPhoto' : 'uploadCarpentryPhoto', projectId, { ...binding, uploadId: item.uploadId,
          offset, photoBase64: wx.arrayBufferToBase64(part) });
        if (reply.outcome === 'verify') break;
        const next = offset + part.byteLength;
        if (next === bytes.byteLength ? reply.outcome !== 'written' :
          reply.outcome !== 'partial' || reply.nextOffset !== next) throw new Error('照片分段回执无法核对，请保留原笔。');
      }
      item = advance(i, 'sending', { phase: 'uploaded' });
    } else if (item.phase === 'prepared') {
      const envId = client.checkEntry(projectId).envId;
      item = advance(i, 'prepared', { phase: 'sending', uploadErrorCode: '' });
      let fileID;
      try {
        fileID = await media.upload(item.cloudPath, item.path, envId);
      } catch (err) {
        const retryable = err.uploadNotWritten === true;
        advance(i, 'sending', { phase: retryable ? 'prepared' : 'sending', uploadErrorCode: err.platformCode || '' });
        const action = retryable ? '恢复上传条件后，点「继续原笔验收」重试这一份。'
          : '上传结果待核对，点「继续原笔验收」只核对这一份的原上传。';
        throw new Error('第 ' + (i + 1) + ' 份影像：' + err.message + action);
      }
      item = advance(i, 'sending', { phase: 'uploaded', fileID });
    }
    if (item.phase === 'sending' || item.phase === 'uploaded') {
      try {
        await confirmItem(i, item);
      } catch (err) {
        if (err.code !== 'TEMP_URL_FAILED') throw err;
        throw new Error('第 ' + (i + 1) + ' 份影像暂不能取得临时链接（TEMP_URL_FAILED）。请保留原笔，由负责人核对上传文件。');
      }

    }
  }
  const disk = live();
  if (!disk.items.every(item => item.phase === 'confirmed')) throw new Error('影像仍待核对。');
  if (isRejectedAccept(disk)) throw new Error('这笔通过未生效，请核对后返回验收决定。');
  const firstSend = !disk.businessSent;
  if (canVerifyAccept(disk) && !firstSend) disk.businessRetried = true;
  disk.businessSent = true;
  save(disk);
  let result;
  try {
    result = await call(row.stage, 'saveDemolitionAcceptance', projectId, { ...binding, checked: disk.checked,
      note: disk.note, mediaIds: disk.items.map(i => i.uploadId), ...(disk.handover ? { handover: disk.handover } : {}),
      ...(resumeOriginalDecision ? { resumeOriginalDecision: true } : {}) }, pilotMode);
  } catch (error) {
    // A gate denial proves this call did not write. A previous or concurrent attempt may still be in flight.
    if (firstSend && error.serverRejection === true && explicitlyRejected(disk, error.code)) {
      const current = read(projectId, expectedActor, row.stage, pilotMode);
      if (current?.requestId === requestId && !current.businessRetried) {
        save({ ...current, businessRejection: error.code });
      }
    }
    throw error;
  }
  if (!requiresExactReceipt(row)) forget(row);
  return result;
}
module.exports = { call, labels, read, freeze, forget, send, isRejectedAccept, isPilotAccept, isWaterproofAccept, isWindowWaterDecision,
  isThreePersonDraft, requiresExactReceipt, trialMissingNotice, retryTrialCleanup };
