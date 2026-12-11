// Build a frontend-only DevTools project for the team's first membership check.
const fs = require('node:fs');
const path = require('node:path');

const miniapp = path.resolve(__dirname, '..');
const source = path.join(miniapp, 'miniprogram');
const destination = process.argv[2];
const dailyPhotos = process.argv[3] === '--record-daily-photos';
const controlledPhotos = dailyPhotos || process.argv[3] === '--record-photos';
const record = controlledPhotos || process.argv[3] === '--record';
const dailyRecords = process.argv[3] === '--record-read';
const singleDemolition = process.argv[3] === '--demolition-apply';
const recordProjectId = process.argv[4];
const schedule = record || dailyRecords || process.argv[3] === '--schedule';
if ((record || dailyRecords || singleDemolition) && !/^p_[a-f0-9]{32}$/.test(recordProjectId || '')) throw new Error('请指定一个完整的试点项目号。');
if (!destination || fs.existsSync(destination)) {
  throw new Error('请指定一个尚不存在的本地输出目录。');
}
const project = JSON.parse(fs.readFileSync(path.join(miniapp, 'project.config.json'), 'utf8'));
const route = 'pages/access/access';
const routes = schedule ? [route, 'pages/schedule/schedule'] : [route];
if (record) routes.push('pages/record/record');
if (singleDemolition) routes.push('pages/stage-acceptance/stage-acceptance');
const files = new Map();
function collect(name) {
  if (files.has(name)) return;
  if (name.startsWith('../') || path.isAbsolute(name)) throw new Error('依赖超出小程序目录');
  let contents;
  if (name === 'config/pilot-admission.js') {
    contents = singleDemolition
      ? `module.exports = Object.freeze({ teamTrial: true, enabled: true, stagesEnabled: true, singleDemolition: true, stageProjectId: '${recordProjectId}' });\n`
      : `module.exports = Object.freeze({ teamTrial: true, enabled: true, stagesEnabled: false${schedule ? ', scheduleEnabled: true' : ''} });\n`;
  } else if (name === 'config/site-record-proof.js' && (record || dailyRecords)) {
    contents = `module.exports = Object.freeze({ enabled: true, pilotRecord: true, ${controlledPhotos ? 'controlledPhotos: true, ' : ''}${dailyPhotos ? 'dailyPhotos: true, ' : ''}${dailyRecords ? 'pilotRecordReadOnly: true, ' : ''}envId: require('./cloud').envId, allowedProjectIds: ['${recordProjectId}'] });\n`;
  } else if (name.startsWith('config/') && name !== 'config/cloud.js') {
    // Test identities and proof values are not used by the pilot membership flow.
    contents = 'module.exports = Object.freeze({ enabled: false });\n';
  } else {
    contents = fs.readFileSync(path.join(source, name), 'utf8');
  }
  files.set(name, contents);
  if (!name.endsWith('.js')) return;
  for (const [, dependency] of contents.matchAll(/\brequire\(['"](\.[^'"]+)['"]\)/g)) {
    const filename = path.posix.join(path.posix.dirname(name), dependency);
    collect(path.posix.extname(filename) ? filename : filename + '.js');
  }
}
for (const name of ['app.js', 'app.wxss', route + '.js', route + '.wxml', route + '.wxss']) collect(name);
for (const page of routes.slice(1)) for (const extension of ['js', 'wxml', 'wxss', 'json']) collect(page + '.' + extension);
files.set(route + '.json', JSON.stringify({ navigationBarTitleText: '团队项目与成员' }));
const app = JSON.parse(fs.readFileSync(path.join(source, 'app.json'), 'utf8'));
files.set('app.json', JSON.stringify({ pages: routes, window: app.window }, null, 2));

fs.mkdirSync(destination);
for (const [name, contents] of files) {
  const target = path.join(destination, 'miniprogram', name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, contents);
}
const config = { appid: project.appid, projectname: '家装有数-团队体验', compileType: 'miniprogram',
  miniprogramRoot: 'miniprogram/', setting: { ...project.setting, uploadWithSourceMap: false } };
fs.writeFileSync(path.join(destination, 'project.config.json'), JSON.stringify(config, null, 2));
console.log('团队成员体验候选已生成，小程序文件数 ' + files.size);
