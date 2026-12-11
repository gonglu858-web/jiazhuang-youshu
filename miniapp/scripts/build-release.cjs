'use strict';
// 正式前端采用逐文件清单。只读公开的应用和环境编号，不复制开发工程或本机配置。
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
function buildFiles() {
  const { appid } = require('../project.config.json');
  const { envId } = require('../miniprogram/config/cloud.js');
  if (!/^wx[0-9a-f]{16}$/.test(appid) || !/^[a-zA-Z0-9_-]+$/.test(envId)) throw Error('请核对正式应用及环境编号');
  const read = file => fs.readFileSync(path.join(root, file), 'utf8');
  const json = value => JSON.stringify(value, null, 2) + '\n';
  const page = 'pages/home/home';
  const { routes, workflows } = require('./release-workflows.cjs');
  const pages = [page, 'pages/schedule/schedule', 'pages/record/record', 'pages/correction/correction', ...routes];
  const files = {
    'project.config.json': json({ appid, projectname: '家装有数', compileType: 'miniprogram',
      miniprogramRoot: 'miniprogram/', setting: { es6: true, postcss: true, minified: true, uploadWithSourceMap: false } }),
    'miniprogram/app.json': json({ pages, sitemapLocation:'sitemap.json', window: { navigationBarTitleText: '家装有数', backgroundColor: '#f4f7fb' } }),
    'miniprogram/sitemap.json': json({rules:[{action:'disallow',page:'*'}]}),
    'miniprogram/app.wxss': read('miniprogram/app.wxss'),
    'miniprogram/app.js': read('release/app.js').replace('__APP_ID__', appid).replace('__ENV_ID__', envId),
    ['miniprogram/' + page + '.js']: read('release/home.js'),
    ['miniprogram/' + page + '.json']: json({ navigationBarTitleText: '家装有数' }),
    ['miniprogram/' + page + '.wxml']: read('release/home.wxml'),
    ['miniprogram/' + page + '.wxss']: read('release/home.wxss')
  };
  for (const [name, title] of Object.entries({ schedule: '施工安排', record: '现场记录', correction: '影像更正与历史' })) {
    const dest = 'miniprogram/pages/' + name + '/' + name;
    files[dest + '.json'] = json({ navigationBarTitleText: title });
    files[dest + '.wxml'] = read('release/' + name + '.wxml');
    files[dest + '.wxss'] = read(name === 'schedule' ? 'release/home.wxss' :
      name === 'record' ? 'miniprogram/pages/record/record.wxss' : 'miniprogram/pages/record-correction/index.wxss');
  }
  files['miniprogram/pages/schedule/schedule.js'] = read('release/schedule.js');
  for (const [name, source] of Object.entries(require('./release-record-pages.cjs').releaseRecords(read)))
    files['miniprogram/' + name + '.js'] = source;
  for (const [file, source] of Object.entries(workflows(read))) files['miniprogram/' + file] = source;
  for (const name of Object.keys(files)) if (name.endsWith('.js'))
    files[name]=files[name].replace(/await wx\.(chooseMedia|chooseMessageFile)\(/g,"await getApp().choose('$1',");
  return files;
}
// 两份独立函数源码与小程序分开生成，禁止把服务端配置放进前端。
// 交付时只生成关闭的配置。后续绑定正式项目仍需核实两端环境及存储能力。
function buildFunctions() {
  const files = {};
  const modules = {
    memberAccess: ['carpentry-upload', 'completion', 'cos-photo-form', 'design-model', 'design-service',
      'extra-work-service', 'extra-work', 'grouting-prep', 'index', 'issue-service', 'material-batch',
      'material-service', 'media-bounded-read', 'project-archive', 'release-archive', 'project-registration', 'release-entry', 'release-tasks', 'release-reminders',
      'schedule-service', 'service', 'site-media-access', 'site-media-persist', 'site-media-runtime',
      'site-media-service', 'site-record-correction', 'site-record-read', 'site-record-service', 'stage-service',
      'warranty-service', 'warranty-upload', 'warranty', 'waterproof'],
    siteMedia: ['access', 'bounded-read', 'cos-photo-form', 'index', 'policy', 'probe-policy', 'probe', 'site-media-persist']
  };
  for (const [source, names] of Object.entries(modules)) {
    const folder = source === 'memberAccess' ? 'releaseMemberAccess/' : 'releaseSiteMedia/';
    const config = source === 'memberAccess' ? 'media-config.js' : 'config.js';
    const read = name => fs.readFileSync(path.join(root, 'cloudfunctions', source, name), 'utf8');
    for (const name of [...names.map(n => n + '.js'), 'package.json']) files[folder + name] = read(name);
    files[folder + 'media-defaults.js'] = read(config);
    files[folder + config] = "module.exports = Object.freeze({ ...require('./media-defaults'), enabled: false, " +
      "release: { enabled: false, projects: [] } });\n";
  }
  for (const [name, text] of Object.entries(files)) {
    if (!name.endsWith('.js')) continue;
    for (const [, dep] of text.matchAll(/require\(['"]\.\/([\w.-]+)['"]\)/g)) {
      if (!Object.hasOwn(files, path.posix.join(path.posix.dirname(name), dep + '.js'))) throw Error('缺少依赖 ' + dep);
    }
  }
  return files;
}
// 仅生成供核对的项目临时区条件。既有桶可能仍承担别的业务，不能自动替换线上规则。
// 仅生成待审核的配置片段，不在默认制品中启用发信或触发器。
function reminderCandidate(templates, state) {
  if(!['trial','formal'].includes(state)) throw Error('请指定消息落地版本');
  const verified={};
  for(const kind of ['daily','stage','invite','rectification','material']) {
    const spec=templates?.[kind];
    if(!/^[a-zA-Z0-9_-]{10,100}$/.test(spec?.id || '') || !/^thing[1-9]\d*$/.test(spec?.field || '') ||
      (state==='formal' && /^synthetic-/i.test(spec.id))) throw Error('请核对订阅模板及字段 '+kind);
    verified[kind]={id:spec.id,field:spec.field};
  }
  return {notifications:{enabled:false,state,templates:verified},
    functionConfig:{permissions:{openapi:['subscribeMessage.send']},
      triggers:[{name:'releaseDailyReminders',type:'timer',config:'0 0 8,17 * * * *'}]}};
}
function storageCandidate(projects) {
  if (!Array.isArray(projects) || !projects.length || projects.some(id =>
    typeof id !== 'string' || !/^p_[0-9a-f]{32}$/.test(id))) throw Error('项目号无效');
  const conditions = [...new Set(projects)].map(id =>
    '/^temp\\/site-records\\/' + id + '\\/[A-Za-z0-9_-]+\\/[A-Za-z0-9_-]+\\.[a-z0-9]+$/.test(resource.path)');
  return { read: false, write: 'auth != null && auth.openid != null && resource.openid == auth.openid && (' +
    conditions.join(' || ') + ')' };
}

if (require.main === module) {
  if (!process.argv[2]) throw Error('请指定新的空目录名');
  if (process.argv.length > 4 || (process.argv[3] && process.argv[3] !== '--functions')) throw Error('参数无效');
  const files = process.argv[3] === '--functions' ? buildFunctions() : buildFiles();
  const dest = path.resolve(process.argv[2]);
  fs.mkdirSync(dest);
  for (const [relative, contents] of Object.entries(files)) {
    const file = path.join(dest, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, contents, { flag: 'wx' });
  }
}
module.exports = { buildFiles, buildFunctions, storageCandidate, reminderCandidate };
