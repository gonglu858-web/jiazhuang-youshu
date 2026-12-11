'use strict';

// 只复用现有云端分支。边界缺失或混入演示依赖时停止生成。
const { replaceSpan } = require('./release-record-pages.cjs');
const routes = ['pages/issues/index', 'pages/issue-detail/index', 'pages/stage-acceptance/stage-acceptance', 'pages/materials/index',
  'pages/extras/index', 'pages/design/index', 'pages/warranty/index'];
function workflows(read) {
  const files = {};
  const source = path => read('miniprogram/' + path).replace(/\r/g, '');
  const util = name => source('utils/' + name + '.js');
  for (const route of routes) {
    for (const ext of ['.json','.wxss','.js','.wxml']) files[route + ext] = source(route + ext);
  }
  for (const name of ['warranty','warranty-cloud','extra-work','extra-cloud','design-model','design-cloud','completion','waterproof','stage-trial','material-cloud','material-batch','issue-pending','issue-report-media','site-media']) {
    files['utils/' + name + '.js'] = util(name);
  }
  // 问题登记及整改允许相册和文件，其他页面只引用仅相机版 site-media。
  files['utils/issue-media.js'] = files['utils/site-media.js']
    .replace('请到真机核验，本机示例不可用。', '请检查相机权限并更新微信。')
    .replace('已停止；不会回落本机假成功。', '请稍后重试。');
  delete files['utils/site-media.js'];
  for (const file of ['pages/issue-detail/index.js','utils/issue-report-media.js','pages/warranty/index.js','utils/warranty-cloud.js'])
    files[file] = files[file].replace('/site-media\')', '/issue-media\')');
  const lists = util('seed').split('\n').filter(line => /^const (SPACES|STAGES) = \[.*\];$/.test(line));
  if (lists.length !== 2) throw Error('缺少阶段或空间清单');
  files['utils/seed.js'] = lists.join('\n') + '\nmodule.exports = { SPACES, STAGES };\n';
  files['pages/issues/manager-tasks.wxml'] = source('pages/issues/manager-tasks.wxml');
  files['pages/issues/index.js'] = replaceSpan(files['pages/issues/index.js'], '  openDesigns()', '  openTiling()')
    .replace("const { go } = require('../../utils/ui');", 'const go = url => wx.navigateTo({ url });');
  files['pages/issues/index.wxml'] = files['pages/issues/index.wxml']
    .replace(/^.*bindtap="open(?:Designs|Warranty|Extras|WorkSchedule)".*\n/gm,'');
  let client = replaceSpan(util('issue-client'), 'const proof =', 'const { definitions:', 'const proof = {};\n');
  client = replaceSpan(client, 'function entryState(', 'function resultLooksValid(', `
function entryState() {
  const app = getApp();
  if (!app.ready || !app.session?.actor || !app.runtime)
    return { allowed:false, reason:'请从我的项目重新进入。', code:'NO_ACCESS' };
  return { ...app.runtime, actor:app.session.actor, allowed:true, cfg:{} };
}
function checkEntry(projectId) {
  const state = entryState();
  if (!state.allowed || !projectId || getApp().session.projectId !== projectId)
    return { allowed:false, reason:'账号或项目已变化，请重新进入。', code:'NO_ACCESS' };
  return state;
}
async function invoke(entry, projectId, data, media = false) {
  const live = () => checkEntry(projectId).actor === entry.actor;
  if (!live() || (data.expectedActor != null && data.expectedActor !== entry.actor))
    throw errorOf('账号已变化，请重新进入。','NO_ACCESS','entry');
  const response = await wx.cloud.callFunction({ name: media ? 'releaseSiteMedia' : 'releaseMemberAccess',
    config: {env:entry.envId}, data: { ...data, projectId, expectedActor:entry.actor,
      action:media ? data.action : 'release:' + data.action } });
  if (!live()) throw errorOf('账号已变化，请重新进入。','NO_ACCESS','entry');
  return response;
}
`);
  client = replaceSpan(client, '    const expectedChecks = installation', '    return res.projectId === projectId && shortText(res.actorUserId, 160)', `
    const expectedChecks = stageDefinitions.get(res.stage ?? '拆改')?.checks;
    if (!expectedChecks) return false;
    const expectedCount = expectedChecks.length;
`);
  client = replaceSpan(client, '  const pilot = entry.cfg.', '  const res = response && response.result;', `
  let response;
  try { response = await invoke(entry, projectId, { ...body, action }); }
  catch (err) {
    if (err.kind === 'entry') throw err;
    const classified = classifyError(err);
    throw errorOf(classified.message, classified.code, classified.kind);
  }
`);
  client = replaceSpan(client, '    if (pilot) {', "      throw errorOf('提交结果未知，请核对后重试。', 'RESPONSE_MALFORMED'", `
    if (res.trialPlan || res.trialOnly || res.originalReportTrial ||
        (res.actorUserId && res.actorUserId !== entry.actor) ||
        !validateSuccess(action, res, { projectId, body }) ||
        (body?.historyVersion != null && /^get.*Media$/.test(action) && res.historyVersion !== body.historyVersion)) {
`);
  client = client.replace(/response = await wx\.cloud\.callFunction\(\{\s+name: 'siteMedia',[\s\S]*?\n    \}\);/g,
    match => match.includes('getSiteMediaUploadResult')
      ? "response = await invoke(entry, projectId, { ...body, action:'getSiteMediaUploadResult' }, true);"
      : 'response = await invoke(entry, projectId, body, true);');
  if ((client.match(/await invoke\(/g) || []).length !== 3) throw Error('正式业务分发缺失');
  files['utils/issue-client.js'] = client;
  const model = util('stage-acceptance');
  files['utils/stage-acceptance.js'] = replaceSpan(replaceSpan(model, 'const business =', 'const waterproof ='),
    'function requireFact(', 'function statusText(').split('function entry(')[0] +
    'module.exports = { definitions, checks, statuses, statusText };\n';
  files['utils/stage-cloud.js'] = util('stage-cloud').replace("const pilot = require('./pilot-admission');",
    "const pilot = { stageProof() { throw Error('请从正式项目进入。'); } };");
  const stage = routes[2];
  let js = files[stage + '.js'].replace(/^const (store|pilot|\{ persist \}) = require\(.*\);\n/gm,'')
    .replace("const pilotMode = options.mode === 'pilot';", 'const pilotMode = false;')
    .replace('pilotMode && pilot.singleDemolition', 'false')
    .replace("options.mode === 'cloud' || pilotMode", 'true')
    .replace('this.hidden = false; this.refresh();','this.hidden = false; return this.refresh();');
  js = replaceSpan(js, '    try {\n      const state = store.read();', '  async readCloud()', '  },\n');
  js = replaceSpan(js, '    this.setData({ issueId: this.data.issueId', '  checkCaptureRole(', '  },\n');
  js = replaceSpan(js, '    const v = this.currentView(actor, version);', '  async capture(', '  },\n');
  js = replaceSpan(js, '      if (!this.data.cloudMode) {', 'if (!this.data.media.some(m => m.path', '      ');
  files[stage + '.js'] = replaceSpan(js, '    if (this.data.cloudMode) return this.submitCloud(action, false);', null,
    '    return this.submitCloud(action, false);\n  }\n});\n');
  files[stage + '.wxml'] = replaceSpan(files[stage + '.wxml'], '        <block wx:if="{{issueId === item.id}}">',
    '    <view wx:if="{{cloudMode && hasPending}}"', '      </view>\n    </view>\n')
    .replace("{{cloudMode ? '项目验收' : '本机示例'}}", '项目验收');
  const material = routes[3] + '.js';
  js = files[material].replace(/^const (store|local|\{ persist \}) = require\(.*\);\n/gm,'')
    .replace("cloudMode: options.mode === 'cloud'",'cloudMode: true')
    .replace("mode ? cloud.call('getMaterialBatches', this.projectId, { batchId: id }) :\n        local.read(store.read(), this.projectId, id);",
      "cloud.call('getMaterialBatches', this.projectId, { batchId: id });")
    .replace('      else await persist([file], () => {});\n','');
  files[material] = replaceSpan(js, '      if (!cloudMode) {', '        let row = resume', '      {\n');
  // 保留云端调用和失败恢复，排除原型数据、文件系统替身和角色选择。
  const extra = routes[4] + '.js', design = routes[5] + '.js';
  const online = (file, flag) => files[file].replace(/^const (store|local) = require\(.*\);\n/gm,'')
    .replace(flag + " = options.mode === 'cloud';", flag + ' = true;')
    .replace(/      \} else \{\n        const state = store\.read\(\);[\s\S]*?\n      \}\n/, '      }\n');
  files[extra] = online(extra, 'this.mode')
    .replace(/this\.mode \? ((?:await )?cloud\.(?:call|open)\(.*\)) :\n +local\..*;/g, '$1;')
    .replace(/^ +else \{ const state = store\.read\(\); local\.grant.*\n/m, '');
  files[design] = replaceSpan(online(design, 'this.cloudMode')
    .replace(/^ +if \(!this\.cloudMode\) return local\.view.*\n/m,''),
    '      else {\n        const item = local.readFile(', '      checkPage();');
  const warranty = routes[6] + '.js';
  files[warranty] = online(warranty,'this.cloudMode')
    .replace(/^ +if \(!this\.cloudMode\) return local\.view.*\n/m,'')
    .replace(/this\.cloudMode \? (\(await cloud\.call\(.*\)\)\.url) :\n +local\.open.*;/g,'$1;');
  const warrantyView = routes[6] + '.wxml';
  files[warrantyView] = files[warrantyView].replace('影像选填，每笔最多 9 张照片和 1 段 60 秒以内的视频。</view>\n        <view class="actions">',
    '{{acceptsMedia ? "影像选填，最多 9 张照片和 1 段 60 秒视频。" : "当前可提交文字报修，影像接收暂未开放。"}}</view>\n        <view wx:if="{{acceptsMedia}}" class="actions">');
  for (const [file, content] of Object.entries(files)) {
    if (/require\(.+(?:pilot-admission|issue-entry-proof|\/store|material-local|\/business)['"]\)|store\.(read|write)|local\.(read|save)|await persist\(/.test(content))
      throw Error('正式业务页包含本机依赖 ' + file);
  }
  return files;
}
module.exports = { routes, workflows };
