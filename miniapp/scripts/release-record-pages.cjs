'use strict';

// 正式页面复用原记录页的云端逻辑和持久化状态机。源模板变更时缺少边界即停止生成。
function replaceSpan(source, first, last, replacement = '') {
  const start = source.indexOf(first);
  const end = last ? source.indexOf(last, start + first.length) : source.length;
  if (start < 0 || end < 0) throw Error('记录页模板不匹配 ' + first);
  return source.slice(0, start) + replacement + source.slice(end);
}
function releaseRecords(read) {
  const util = name => read('miniprogram/utils/' + name + '.js').replace(/\r/g, '');
  const page = name => read('miniprogram/pages/' + name + '.js').replace(/\r/g, '');
  let media = replaceSpan(util('site-media'), 'function imageContentType', 'function fileInfo')
    .replace('capture, pickPhoto, pickVideo,', 'capture,')
    .replace('当前基础库不支持相机接口，请到真机核验，本机示例不可用。', '当前微信无法调用相机，请检查权限并更新微信。')
    .replace('云存储上传能力不可用，已停止；不会回落本机假成功。', '暂时无法上传，请稍后重试。');
  let client = replaceSpan(util('site-record-client'), 'const proof =', 'const { sha256Hex }');
  client = replaceSpan(client, 'function entryState(', 'function validateSuccess(', `
function entryState() {
  const app = getApp();
  if (!app.ready || !app.session?.actor || !app.runtime) return { allowed: false, reason: '请从我的项目重新进入。' };
  return { ...app.runtime, actor: app.session.actor, allowed: true, cfg: {} };
}
function checkEntry(projectId) {
  const state = entryState();
  if (!state.allowed || !projectId || getApp().session.projectId !== projectId)
    return { allowed: false, reason: '项目或账号已变化，请重新进入。', code: 'NO_ACCESS' };
  return state;
}
`);
  client = replaceSpan(client, "  if (action === 'getSiteRecordReceipt')", "  if (action === 'listSiteRecords')", `
  if (action === 'getSiteRecordReceipt') {
    return res.readOnly === true && res.recovered === true && res.projectId === projectId &&
      res.requestId === body.requestId && res.actorUserId === body.expectedActorUserId &&
      (body.mode === 'inspection' ? res.kind === 'inspection' :
        res.kind === 'worker' && res.scheduleVersion === body.scheduleVersion) &&
      shortText(res.recordId) && shortText(res.publishedAt);
  }
`);
  client = replaceSpan(client, "res.state === 'ready' && typeof res.receiver", '  }',
    "res.state === 'ready' && res.receiver?.kind === 'releaseTemp');\n");
  client = replaceSpan(client, 'const PILOT_READ_ACTIONS', '  } catch (error) {', `
function functionOf(action) {
  return SITE_MEDIA_ACTIONS.includes(action) ? 'releaseSiteMedia' : 'releaseMemberAccess';
}
async function call(action, projectId, body) {
  const entry = checkEntry(projectId);
  if (!entry.allowed || (body?.expectedActorUserId && body.expectedActorUserId !== entry.actor))
    throw errorOf('账号或项目已变化，请重新进入。', 'NO_ACCESS', 'entry');
  const name = functionOf(action);
  let response;
  try {
    response = await wx.cloud.callFunction({ name, config: { env: entry.envId },
      data: { ...body, projectId, expectedActor: entry.actor,
        action: name === 'releaseMemberAccess' ? 'release:' + action : action } });
    if (checkEntry(projectId).actor !== entry.actor) throw Error('页面已切换。');
`);
  let correctionCloud = replaceSpan(util('site-record-correction-cloud'), 'async function receive(', 'async function readReceipt(', `
async function receive(receiver, row, path, envId) {
  if (receiver?.kind !== 'releaseTemp') throw Error('更正收件许可无效。');
  await require('./site-media').upload(row.cloudPath, path, envId);
}
`).replace('receive(prepared.receiver, row, draft.path)', 'receive(prepared.receiver, row, draft.path, envId)');
  let correction = replaceSpan(page('record-correction/index'), 'const local =', 'const media =');
  correction = replaceSpan(correction, '      } else {\n        view = local.', '      const draft =', '      }\n');
  correction = replaceSpan(correction, '  simulateReplacement()', '  async previewMedia(');
  correction = replaceSpan(correction, '      if (!this.cloudMode) {', '        if (operation) {', '      {\n');
  correction = replaceSpan(correction, '  async saveLocal(', null, '});\n')
    .replace("options.mode === 'site'", 'true').replace("store.uid('site-correction')", "'correction-' + media.uid()")
    .replace('本机合成影像', '记录影像').replace(/    if \(!this.cloudMode\) return store\.read.*\n/, '');
  let record = replaceSpan(page('record/record'), 'const store =', 'const siteMedia =', `
const { validDay } = require('../../utils/date');
const SPACES = ['全屋','厨房','餐厅','前阳台','后阳台','洗衣房','主卧','次卧1','次卧2','儿童房','书房','客卫','主卫'];
const copies = require('../../utils/site-record-correction-cloud');
const copyId = (requestId, item) => 'daily-' + requestId + '-' + item.id;
function releaseCopies(record) {
  for (const item of record?.media || []) {
    const key = copyId(record.requestId, item);
    if (/^daily-site-req-[a-z0-9-]+$/.test(key)) copies.removeCopy(item.path, key);
  }
}
const fail = error => wx.showToast({ title: error.message, icon: 'none' });
`);
  record = replaceSpan(record, '    modes: [', 'saving: false,', '    ');
  record = replaceSpan(record, '    if (this.cloudMode) {', '  onUnload()', `
    this.requestId = 'site-req-' + siteMedia.uid();
    return this.initCloud();
  },
  onHide() {
    if (this.data.capturing) return;
    this.hidden = true;
    this.epoch++;
    this.trusted = null;
    this.setData({ project: null, saving: false });
  },
  async onShow() {
    if (!this.hidden) return;
    this.hidden = false;
    const epoch = ++this.epoch;
    try {
      const ctx = await siteClient.getContext(this.projectId);
      if (epoch !== this.epoch || this.abandoned) return;
      if (ctx.actorUserId !== this.entry?.actor || ctx.project.id !== this.projectId) throw Error('账号已变更。');
      this.trusted = { userId: ctx.actorUserId, envId: this.entry.envId };
      this.setData({ project: ctx.project, error: '' });
      this.restoreDraft();
    } catch (error) {
      if (epoch === this.epoch) this.setData({ project: null, error: error.message });
    }
  },
`);
  record = replaceSpan(record, '      const pending = entry.cfg.pilotRecord', '      const plans =');
  record = record.replace('    this.projectId = options.projectId;', `    this.projectId = options.projectId;
    if (options.todoDate) this.selectedPlan = { id:options.scheduleId, version:Number(options.todoVersion), date:options.todoDate };`)
    .replace('      const plans = (ctx.schedules || []).map', `      const plans = (ctx.schedules || []).filter(item =>
        !this.selectedPlan || (this.selectedPlan.id===item.id && this.selectedPlan.version===item.version &&
          this.selectedPlan.date===ctx.today)).map`);
  record = replaceSpan(record, '  changeMode(event)', '  capture(event)');
  record = replaceSpan(record, '    if (this.cloudMode) return this.captureCloud', '  async captureCloud', '    return this.captureCloud(event);\n  },\n');
  record = replaceSpan(record, '    const controlled =', '    const dailyBinding');
  record = replaceSpan(record, '    const binding = { scheduleId:', '    const existing = new Map', `
    const sendPhoto = (row, item) => siteMedia.upload(row.cloudPath, item.path, snapshot.envId);
`);
  record = replaceSpan(record, '          ...(controlled ?', "          ...(snapshot.mode === 'inspection'", `
          contentDigest: siteClient.photoDigest(item.path), expectedActorUserId: snapshot.userId,
`);
  record = replaceSpan(record, '    const pages = typeof getCurrentPages', '    wx.navigateBack();');
  record = replaceSpan(record, "        if (known.status === 'sending' || known.status === 'upload_unknown') {",
    '        row = { ...known };', `
        if (known.status === 'sending' || known.status === 'upload_unknown') {
          if (check?.found && check.state === 'received' && check.uploadId === known.uploadId &&
              check.requestId === snapshot.requestId && check.uploadFileID?.endsWith('/' + known.cloudPath)) {
            row = { ...known, fileID: check.uploadFileID, status: 'uploaded' };
            uploads.push(row);
            persistUploads();
            await finalize(row, uploads.length - 1);
            continue;
          }
          throw recoverable('尚未核实原件，已保留原编号和文件，请稍后再核对。');
        }
`);
  record = replaceSpan(record, '    const liveToken = draft.newLiveToken();', '    this.liveToken = liveToken;', `
    const liveToken = draft.newLiveToken();
    const fresh = [];
    this.setData({ saving: true, submitError: '', saveProgress: '正在保留拍摄文件…' });
    try {
      for (const item of record.media) {
        const key = copyId(record.requestId, item);
        const owned = wx.env.USER_DATA_PATH + '/' + key + (item.mediaType === 'video' ? '.mp4' : '.jpg');
        if (item.path === owned || record.uploads.some(u => u.mediaId === item.id)) continue;
        if (!/^daily-site-req-[a-z0-9-]+$/.test(key)) throw Error('请核实原文件编号。');
        item.path = await copies.privateCopy(item.path, key, item.mediaType);
        fresh.push(item);
        if (!this.pageActive(snapshot)) throw Error('页面已切换，未发送。');
      }
      draft.save(record, liveToken);
      this.setData({ media: this.data.media.map((item, i) => ({ ...item, path: record.media[i].path })) });
    } catch (error) {
      const saved = draft.read(snapshot);
      if (saved.state === 'empty') releaseCopies({ requestId: record.requestId, media: fresh });
      if (this.pageActive(snapshot)) this.setData({ saving: false, submitError: error.message || '无法保留拍摄文件。' });
      return;
    }
`);
  record = replaceSpan(record, '  async submit() {', null, '  submit() { return this.submitCloud(); }\n});\n')
    .replace("options.mode === 'site'", 'true')
    .replace('本次开工记录只收三张现场照片。', '请核对本次拍摄的照片数量。')
    .replace('现场记录入口或可信身份不可用，已停止；不会回落本机假成功。', '暂时无法核实账号或项目，请从我的项目重新进入。')
    .replace("const saved = draft.finish(snapshot.requestId, { state: 'published' }, scope);",
      "const saved = draft.finish(snapshot.requestId, { state: 'published' }, scope); if (saved) releaseCopies(stored.record);")
    .replace("const saved = draft.finish(snapshot.requestId, { state: 'published' }, snapshot);",
      "const saved = draft.finish(snapshot.requestId, { state: 'published' }, snapshot); if (saved) releaseCopies(record);")
    .replace('const resultBody = row => ({ requestId: snapshot.requestId, uploadId: row.uploadId, ...dailyBinding });',
      "const resultBody = row => { const body = confirmBody(row); delete body.fileID; return { ...body, checkDelivery: ['sending','upload_unknown'].includes(row.status) }; };")
    .replace('item.declared = { ...item.declared, bytes:', "item.declared = { ...item.declared, source: 'camera', bytes:")
    .replaceAll('this.cloudMode ? siteMedia.mediaError(list) : business.mediaError(list)', 'siteMedia.mediaError(list)')
    .replace(/        if \(controlled && prepared.*\n/, '')
    .replace('return this.retryPublish(snapshot);', 'return this.retryPublish(snapshot, true);');
  for (const required of ['siteClient.photoDigest(', 'copies.privateCopy(', 'checkDelivery:', 'releaseCopies(stored.record)', 'releaseCopies(record);']) {
    if (!record.includes(required)) throw Error('正式报工缺少原件核对或恢复逻辑 ' + required);
  }
  const files = { 'pages/record/record': record, 'pages/correction/correction': correction,
    'utils/site-record-client': client, 'utils/site-record-correction-cloud': correctionCloud,
    'utils/site-media': media, 'utils/site-record-draft': util('site-record-draft'),
    'utils/date': util('date'), 'utils/sha256-hex': util('sha256-hex') };
  for (const [key, source] of Object.entries(files)) {
    if (/\b(?:store|business|local)\.(?:read|write|save|uid|mediaError)|captureLocal|simulateReplacement|pickPhoto|pickVideo|pilot:/.test(source))
      throw Error('正式包混入其他入口 ' + key);
  }
  return files;
}
module.exports = { releaseRecords, replaceSpan };
