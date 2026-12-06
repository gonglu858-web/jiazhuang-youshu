'use strict';

const { main } = require('./package-painting-01.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { build } = require('../trials/ordinary-text-prep/build.cjs');

function mainWithPreparation(kind, label, args) {
  const [mode, candidate, preparation, ...extra] = args;
  if (mode !== '--prepare') return main(kind, args);
  if (extra.length || !new RegExp('^' + kind + '-01-[A-Za-z0-9-]{1,55}$').test(preparation || '') || typeof candidate !== 'string') {
    throw new Error('用法为 --prepare 验收候选目录 准备候选目录。');
  }
  main(kind, [candidate, '--verify']);
  const artifacts = path.resolve(__dirname, '../../artifacts');
  const target = path.join(artifacts, preparation);
  fs.mkdirSync(target);
  build(path.join(target, 'preview'), {
    projectName: '虚构测试·' + label + '三机验收01', ownerId: 'u_' + 'a'.repeat(40),
    managerId: 'u_' + 'b'.repeat(40), existingProjectIds: ['p_' + 'a'.repeat(32)]
  });
  const members = path.join(target, 'memberAccess');
  fs.cpSync(path.join(artifacts, candidate, 'memberAccess'), members, { recursive: true, force: false, errorOnExist: true });
  const config = path.resolve(__dirname, '../cloudfunctions/memberAccess/media-config.js');
  if (require(config)[kind + 'Prep'] != null) throw new Error('准备函数源配置须保持关闭。');
  fs.copyFileSync(config, path.join(members, 'media-config.js'));
  // 准备候选只有在显式绑定本批配置后才进入普通成员服务。
  const entry = path.join(members, 'index.js');
  fs.appendFileSync(entry, `
const preparationMain = exports.main;
const { validConfig: validPreparation } = require('./grouting-prep');
exports.main = async event => {
  if (!validPreparation(require('./media-config')[${JSON.stringify(kind + 'Prep')}])) {
    return { ok: false, code: 'ENTRY_DISABLED', message: '本批${label}成员准备入口当前关闭。' };
  }
  return preparationMain(event);
};
`);
  console.log(JSON.stringify({ target, enabled: false }));
}

module.exports = { mainWithPreparation };
if (require.main === module) mainWithPreparation('installation', '安装与收口', process.argv.slice(2));
