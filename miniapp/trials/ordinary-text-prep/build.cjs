'use strict';

const fs = require('node:fs');
const path = require('node:path');
const source = path.resolve(__dirname, '../../miniprogram');
const projectName = '虚构测试 · 普通问题文字专用 01';

function replaceOnce(value, anchor, replacement) {
  if (value.split(anchor).length !== 2) throw new Error('成员准备页模板已变化，请核对 ' + anchor);
  return value.replace(anchor, replacement);
}

// 只打包成员页及它实际引用的脚本，避免其他业务页面占用真机预览的主包额度。
function copyMemberEntry(app, js, wxml, recoverablePrep) {
  const visited = new Set();
  const scripts = new Map([
    ['pages/access/access.js', js],
    ['pages/access/trial-stop.js', fs.readFileSync(path.join(__dirname, 'stop.js'), 'utf8')]
  ]);
  if (recoverablePrep) scripts.set('pages/access/trial-grouting-prep.js', fs.readFileSync(path.join(__dirname, 'grouting-prep.js'), 'utf8'));
  function copy(relative) {
    if (visited.has(relative)) return;
    if (relative.startsWith('../') || path.isAbsolute(relative)) throw new Error('成员预览依赖越出小程序目录');
    visited.add(relative);
    const bytes = scripts.get(relative) ?? fs.readFileSync(path.join(source, relative));
    const target = path.join(app, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes, { flag: 'wx' });
    if (!relative.endsWith('.js')) return;
    for (const match of String(bytes).matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!match[1].startsWith('.')) throw new Error('成员预览需要核对外部依赖');
      const child = path.posix.join(path.posix.dirname(relative), match[1]);
      copy(path.posix.extname(child) ? child : child + '.js');
    }
  }
  for (const file of ['app.js', 'app.wxss', 'pages/access/access.js', 'pages/access/access.json', 'pages/access/access.wxss']) copy(file);
  fs.writeFileSync(path.join(app, 'pages/access/access.wxml'), wxml, { flag: 'wx' });
  const { window } = JSON.parse(fs.readFileSync(path.join(source, 'app.json'), 'utf8'));
  fs.writeFileSync(path.join(app, 'app.json'), JSON.stringify({ pages: ['pages/access/access'], window }), { flag: 'wx' });
}

function build(destination, scope) {
  const output = path.join(fs.realpathSync(path.dirname(path.resolve(destination))), path.basename(destination));
  const relative = path.relative(source, output);
  if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..')) {
    throw new Error('预览输出必须位于小程序源码目录之外');
  }
  if (!/^u_[0-9a-f]{40}$/.test(scope.managerId) || !Array.isArray(scope.existingProjectIds) ||
      !scope.existingProjectIds.length || !scope.existingProjectIds.every(id => /^p_[0-9a-f]{32}$/.test(id))) {
    throw new Error('请提供本批已核对的完整管家账号及开窗前的项目编号清单');
  }
  const projectId = scope.projectId;
  if (projectId !== undefined && (!/^p_[0-9a-f]{32}$/.test(projectId) || scope.existingProjectIds.includes(projectId))) {
    throw new Error('第二张预览只允许已核准的新项目完整编号');
  }
  const name = scope.projectName === undefined ? projectName : scope.projectName;
  const numberedTrial = /^虚构测试 · 拆改三机验收(02|03|04)$/.exec(name);
  const masonry = name === '虚构测试 · 砌墙三机验收01';
  const prepProjects = new Map([
    ['虚构测试 · 防水三机验收01', 'waterproof-01-prep'],
    ['虚构测试 · 泥瓦铺贴三机验收01', 'tiling-01-prep'],
    ['虚构测试 · 木工施工三机验收01', 'carpentry-01-prep'],
    ['虚构测试·油漆三机验收01', 'painting-01-prep'],
    ['虚构测试·美缝三机验收01', 'grouting-01-prep'],
    ['虚构测试·安装与收口三机验收01', 'installation-01-prep'],
    ['虚构测试·保洁三机验收01', 'cleaning-01-prep']
  ]);
  const prepName = projectId === undefined && prepProjects.get(name);
  const utilities = /^虚构测试 · 水电三机验收(01|02)$/.exec(name);
  const demolition = numberedTrial || name === '虚构测试 · 拆改三机验收 01' ||
    (projectId !== undefined && name === '虚构测试 · 拆改三机验收01');
  if (!prepName && !utilities && !masonry && !demolition && ![projectName, '虚构测试 · 普通问题文字专用 02', '虚构测试 · 普通问题文字专用 03'].includes(name)) {
    throw new Error('请核对本批虚构项目名称');
  }
  const preparation = { 'installation-01-prep': 'Installation', 'cleaning-01-prep': 'Cleaning' }[prepName];
  const recoverablePrep = preparation || prepName === 'grouting-01-prep';
  if (recoverablePrep && (!/^u_[0-9a-f]{40}$/.test(scope.ownerId) || scope.ownerId === scope.managerId)) {
    throw new Error('请提供本批已核对、与管家不同的完整负责人账号');
  }
  const config = { managerId: scope.managerId, existingProjectIds: scope.existingProjectIds, projectName: name, projectId,
    ...(recoverablePrep ? { ownerId: scope.ownerId } : {}),
    ...(preparation ? { preparation, enabled: scope.enabled === true } : {}) };
  const scopeJson = JSON.stringify(config);
  const prefix = recoverablePrep ? 'const prepScope = ' + scopeJson + ';\n' +
    'const registerPrepPage = def => Page(require("./trial-grouting-prep")(require("./trial-stop")(def, prepScope), prepScope));\nregisterPrepPage({' :
    'const registerPrepPage = def => Page(require("./trial-stop")(def, ' + scopeJson + '));\nregisterPrepPage({';
  const js = replaceOnce(fs.readFileSync(path.join(source, 'pages/access/access.js'), 'utf8'), 'Page({', prefix);
  const anchor = '    <view wx:if="{{selectedProject && isManager}}" class="card">';
  const block = `    <view wx:if="{{stopTarget}}" class="card">
      <view class="subtitle">本批收尾：停止新项目施工写入</view>
      <input class="field" data-field="stopInput" bindinput="input" value="{{stopInput}}" placeholder="粘贴负责人核准的新项目完整编号" />
      <button class="secondary" disabled="{{busy || stopInput !== stopTarget${recoverablePrep ? " || prepScheduleStop === 'pending' || prepScheduleStop === 'legacy' || prepScheduleStop === 'done'" : ''}}}" bindtap="stopTrialSchedule">${recoverablePrep ? "{{prepScheduleStop === 'retry' ? '继续本笔施工停写' : '停止本批项目施工写入'}}" : '停止本批项目施工写入'}</button>${recoverablePrep ? '\n      <button class="secondary" data-kind="schedule" disabled="{{busy}}" bindtap="checkGroutingStop">核对本笔施工停写</button>' : ''}
      <view class="notice" wx:if="{{stopNotice}}">{{stopNotice}}</view>
    </view>`;
  const issueBlock = recoverablePrep ? `    <view wx:if="{{issueStopTarget}}" class="card">
      <view class="subtitle">本批收尾：停止新项目问题写入</view>
      <input class="field" data-field="issueStopInput" bindinput="input" value="{{issueStopInput}}" placeholder="粘贴本批新项目完整编号" />
      <button class="secondary" disabled="{{busy || issueStopInput !== issueStopTarget || prepIssueStop === 'pending' || prepIssueStop === 'legacy' || prepIssueStop === 'done'}}" bindtap="stopTrialIssue">{{prepIssueStop === 'retry' ? '继续本笔问题停写' : '停止本批项目问题写入'}}</button>
      <button class="secondary" data-kind="issue" disabled="{{busy}}" bindtap="checkGroutingStop">核对本笔问题停写</button>
      <view class="notice" wx:if="{{issueStopNotice}}">{{issueStopNotice}}</view>
    </view>\n` : '';
  let wxml = replaceOnce(fs.readFileSync(path.join(source, 'pages/access/access.wxml'), 'utf8'),
    anchor, block + '\n' + issueBlock + anchor);
  if (numberedTrial || masonry || utilities || prepName) {
    const nameInput = '      <input class="field gap" value="{{projectName}}" data-field="projectName" bindinput="input" maxlength="60" placeholder="以虚构测试开头" />';
    wxml = replaceOnce(wxml, nameInput, '      <view class="readonly gap">{{projectName}}</view>');
    if (projectId) {
      wxml = replaceOnce(wxml, 'wx:if="{{identified && isAdmin}}" class="card">', 'wx:if="{{false}}" class="card">');
    }
  }
  if (recoverablePrep) {
    const create = '      <button class="primary" bindtap="createProject" disabled="{{busy || !projectName}}">创建虚构项目</button>';
    wxml = replaceOnce(wxml, create, `      <button class="primary" bindtap="createProject" disabled="{{busy || prepProjectStatus === 'done' || prepProjectStatus === 'pending'}}">创建本批虚构项目</button>
      <button class="secondary" bindtap="checkGroutingProject" disabled="{{busy}}">核对本批项目</button>
      <view wx:if="{{prepProjectNotice}}" class="notice">{{prepProjectNotice}}</view>
      <view wx:if="{{prepProjectStatus === 'done' && prepProject}}" class="readonly gap">
        <view>项目完整编号：{{prepProject.id}}</view>
        <view>负责人：{{prepProject.ownerUserId}}</view>
      </view>`);
    wxml = replaceOnce(wxml, '<view class="project-select-id id-text">{{item.id}}</view>',
      '<view wx:if="{{!isAdmin || item.name !== projectName}}" class="project-select-id id-text">{{item.id}}</view>');
    wxml = wxml.replaceAll('<view class="small muted project-id id-text gap">{{selectedProject.id}}</view>',
      '<view wx:if="{{!isAdmin || selectedProject.name !== projectName}}" class="small muted project-id id-text gap">{{selectedProject.id}}</view>');
  }
  fs.mkdirSync(destination); // 必须为新目录，绝不覆盖既有项目。
  const app = path.join(destination, 'miniprogram');
  const memberEntryOnly = recoverablePrep || prepName === 'painting-01-prep';
  if (memberEntryOnly) copyMemberEntry(app, js, wxml, recoverablePrep);
  else fs.cpSync(source, app, { recursive: true });
  if (projectId) {
    const proof = path.join(app, 'config/issue-entry-proof.js');
    const enabled = replaceOnce(fs.readFileSync(proof, 'utf8'), 'enabled: false', 'enabled: true');
    fs.writeFileSync(proof, replaceOnce(enabled, 'allowedProjectIds: Object.freeze([])',
      'allowedProjectIds: Object.freeze([' + JSON.stringify(projectId) + '])'));
  }
  if (!memberEntryOnly) {
    const entry = path.join(app, 'pages/access');
    fs.writeFileSync(path.join(entry, 'access.js'), js);
    fs.writeFileSync(path.join(entry, 'access.wxml'), wxml);
    fs.copyFileSync(path.join(__dirname, 'stop.js'), path.join(entry, 'trial-stop.js'));
  }
  const project = JSON.parse(fs.readFileSync(path.join(source, '../project.config.json'), 'utf8'));
  delete project.cloudfunctionRoot;
  project.projectname = demolition ? 'demolition-member-prep' : 'ordinary-text-prep';
  if (numberedTrial) project.projectname = 'demolition-' + numberedTrial[1] + (projectId ? '-trial' : '-prep');
  if (masonry) project.projectname = projectId ? 'masonry-01-trial' : 'masonry-01-prep';
  if (utilities) project.projectname = 'utilities-' + utilities[1] + (projectId ? '-trial' : '-prep');
  if (prepName) project.projectname = prepName;
  fs.writeFileSync(path.join(destination, 'project.config.json'), JSON.stringify(project, null, 2));
}

module.exports = { build, projectName };
if (require.main === module) build(process.argv[2], JSON.parse(fs.readFileSync(process.argv[3], 'utf8')));
