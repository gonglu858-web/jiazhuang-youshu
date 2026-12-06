'use strict';

// 三人验收共用默认关闭候选的构建与逐件校验。
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../..');
const artifacts = path.join(root, 'artifacts');
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const compactPages = ['pages/index/index', 'pages/issues/index', 'pages/stage-acceptance/stage-acceptance', 'pages/issue-detail/index'];
const profiles = {
  painting: { route: 'paintingTrial', label: '油漆' },
  grouting: { route: 'groutingTrial', label: '美缝', pages: compactPages },
  installation: { route: 'installationTrial', label: '安装与收口', pages: compactPages },
  cleaning: { route: 'cleaningTrial', label: '保洁', pages: compactPages }
};

function fileBytes(file) {
  if (!fs.lstatSync(file).isFile()) throw new Error('候选只接受源码中的普通文件。');
  return fs.readFileSync(file);
}

function previewSources(sources, pages) {
  const base = 'miniapp/miniprogram/';
  const available = new Set(sources);
  const visited = new Set();
  function visit(relative) {
    const source = base + relative;
    if (visited.has(source)) return;
    if (!available.has(source)) throw new Error('预览依赖缺少受控源码 ' + source);
    visited.add(source);
    const ext = path.posix.extname(relative);
    const imports = ext === '.js' ? /require\(\s*['"]([^'"]+)['"]\s*\)/g :
      ext === '.wxml' ? /<(?:include|import)\s+src=['"]([^'"]+)['"]/g :
        ext === '.wxss' ? /@import\s+['"]([^'"]+)['"]/g : null;
    if (!imports) return;
    for (const [, ref] of fileBytes(path.join(root, source)).toString().matchAll(imports)) {
      if (!ref.startsWith('.')) throw new Error('预览依赖需要核对 ' + ref);
      const child = path.posix.join(path.posix.dirname(relative), ref);
      visit(ext === '.js' && !path.posix.extname(child) ? child + '.js' : child);
    }
  }
  ['app.js', 'app.json', 'app.wxss', ...pages.flatMap(page => ['js', 'json', 'wxml', 'wxss'].map(ext => page + '.' + ext))]
    .forEach(visit);
  return visited;
}

function previewBytes(relative, original, kind, pages) {
  if (relative === 'preview/miniprogram/app.json') {
    return Buffer.from(JSON.stringify({ ...JSON.parse(original), pages }, null, 2) + '\n');
  }
  if (relative === 'preview/project.config.json') {
    const config = JSON.parse(original);
    delete config.cloudfunctionRoot;
    return Buffer.from(JSON.stringify({ ...config, projectname: kind + '-01-preview' }, null, 2) + '\n');
  }
  if (relative === 'preview/miniprogram/config/issue-entry-proof.js') {
    return Buffer.concat([original, Buffer.from('\nmodule.exports = Object.freeze({ ...module.exports, ' + kind + 'PreviewOnly: true });\n')]);
  }
  return original;
}

function build(kind) {
  const { route, label, pages } = profiles[kind];
  const closedGuard = '\n// ' + label + ' 01 候选未绑定项目、账号或窗口。\n' +
    'module.exports = Object.freeze({ ...module.exports, demolitionTrial: Object.freeze({ route: ' + JSON.stringify(route) + ' }) });\n';
  const scopes = ['miniapp/miniprogram', 'miniapp/project.config.json',
    'miniapp/cloudfunctions/memberAccess', 'miniapp/cloudfunctions/siteMedia'];
  const sources = execFileSync('git', ['ls-files', '-z', '--', ...scopes], { cwd: root, encoding: 'utf8' })
    .split('\0').filter(Boolean);
  const preview = pages && previewSources(sources, pages);
  const files = new Map();
  const records = [];
  for (const source of sources) {
    if (/private|credentials|session|cache|qr-code|截图|二维码/i.test(path.basename(source)) &&
        !source.endsWith('/schedule-session.js')) continue;
    if (preview && source.startsWith('miniapp/miniprogram/') && !preview.has(source)) continue;
    const frontend = source.startsWith('miniapp/miniprogram/') || source === scopes[1];
    const rel = frontend ? `preview/${source.slice('miniapp/'.length)}` : source.slice('miniapp/cloudfunctions/'.length);
    if (!frontend && !/^[^/]+\/[^/]+\.(?:js|json)$/.test(rel)) continue;
    const original = fileBytes(path.join(root, source));
    const guard = ['memberAccess/media-config.js', 'siteMedia/config.js'].includes(rel);
    if (guard) {
      const cfg = require(path.join(root, source));
      if (cfg.enabled !== false || cfg.demolitionTrial != null || cfg.envId || cfg.bucket) throw new Error('函数源配置须保持关闭。');
    }
    const bytes = guard ? Buffer.concat([original, Buffer.from(closedGuard)]) :
      frontend && pages ? previewBytes(rel, original, kind, pages) : original;
    files.set(rel, bytes);
    records.push({ file: rel, source, bytes: bytes.length, sha256: sha256(bytes), sourceSha256: sha256(original) });
  }
  const proof = require('../miniprogram/config/issue-entry-proof');
  if (proof.enabled !== false || proof.allowedProjectIds.length || proof.paintingTrialBatchId !== undefined ||
      proof.groutingTrialBatchId !== undefined || proof.groutingPreviewOnly !== undefined ||
      proof.installationTrialBatchId !== undefined || proof.installationPreviewOnly !== undefined ||
      proof.cleaningTrialBatchId !== undefined || proof.cleaningPreviewOnly !== undefined) {
    throw new Error('预览源配置须保持关闭。');
  }
  for (const required of ['preview/project.config.json', 'preview/miniprogram/config/issue-entry-proof.js',
    'memberAccess/index.js', 'memberAccess/package.json', 'memberAccess/media-config.js',
    'siteMedia/index.js', 'siteMedia/package.json', 'siteMedia/config.js']) {
    if (!files.has(required)) throw new Error(`候选缺少 ${required}`);
  }
  if (preview && [...preview].some(source => !files.has('preview/' + source.slice('miniapp/'.length)))) {
    throw new Error('精简预览缺少受控依赖。');
  }
  if (!files.get('memberAccess/media-config.js').equals(files.get('siteMedia/config.js'))) throw new Error('两份函数关闭配置不同源。');
  files.set('storage-closed.json', Buffer.from(JSON.stringify({ read: false, write: false }, null, 2) + '\n'));
  files.set('manifest.json', Buffer.from(JSON.stringify({ schema: kind + '-01-local-candidate/1', enabled: false, files: records,
    storage: { file: 'storage-closed.json', sha256: sha256(files.get('storage-closed.json')) } }, null, 2) + '\n'));
  return files;
}

function main(kind, [name = kind + '-01-disabled-20261204', mode, ...extra]) {
  if (!Object.hasOwn(profiles, kind)) throw new Error('未知专项');
  if (!new RegExp('^' + kind + '-01-[A-Za-z0-9-]{1,55}$').test(name) || (mode !== undefined && mode !== '--verify') || extra.length) {
    throw new Error('用法为 node miniapp/scripts/package-' + kind + '-01.cjs [' + kind + '-01-目录名] [--verify]。');
  }
  const files = build(kind);
  if (!fs.existsSync(artifacts)) fs.mkdirSync(artifacts);
  if (!fs.lstatSync(artifacts).isDirectory() || fs.realpathSync(artifacts) !== artifacts) throw new Error('artifacts 必须是本仓库的普通目录。');
  const target = path.join(artifacts, name);
  if (mode === '--verify') {
    if (fs.realpathSync(target) !== target) throw new Error('候选必须是本仓库的普通目录。');
    const readTree = (dir, prefix = '') => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
      const rel = prefix + entry.name;
      if (entry.isDirectory()) return readTree(path.join(dir, entry.name), rel + '/');
      if (!entry.isFile()) throw new Error(`候选含非普通文件 ${rel}`);
      return [rel];
    });
    const present = readTree(target);
    if (present.length !== files.size || present.some(rel => !files.get(rel)?.equals(fileBytes(path.join(target, rel))))) {
      throw new Error('候选文件与本地源码、关闭配置或清单不一致。');
    }
  } else {
    fs.mkdirSync(target);
    for (const [rel, bytes] of files) {
      const dest = path.join(target, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, bytes, { flag: 'wx' });
    }
  }
  const counts = Object.fromEntries(['preview', 'memberAccess', 'siteMedia'].map(folder =>
    [folder, Array.from(files.keys()).filter(file => file.startsWith(folder + '/')).length]));
  const bytes = Object.fromEntries(Object.keys(counts).map(folder => [folder, Array.from(files)
    .filter(([file]) => file.startsWith(folder + '/')).reduce((n, [, data]) => n + data.length, 0)]));
  console.log(JSON.stringify({ target, counts, bytes, total: files.size, manifestSha256: sha256(files.get('manifest.json')), enabled: false }));
}

module.exports = { main };
if (require.main === module) main('painting', process.argv.slice(2));
