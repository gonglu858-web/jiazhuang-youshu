'use strict';
// 本地自包含打包接线：把受审的共享真源逐字节复制进 siteMedia 包，使两个云函数包
// 「源码同源、自包含可解析」——siteMedia 运行时只 require 包内文件，不跨目录依赖
// memberAccess 的完整管理接口。原文件原字节保留，不复制 140MB 二进制、不部署、不联网。
//
// 用法：node miniapp/scripts/assemble-site-media.cjs [--verify]
//  默认：生成包内副本并打印 sha256；--verify：只校验不同步即非零退出。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.join(__dirname, '..');
const MEMBER = path.join(ROOT, 'cloudfunctions', 'memberAccess');
const SITE = path.join(ROOT, 'cloudfunctions', 'siteMedia');
const PAIRS = Object.freeze([
  { from: 'site-media-persist.js', to: 'site-media-persist.js' },
  { from: 'site-media-access.js', to: 'access.js' },
  { from: 'cos-photo-form.js', to: 'cos-photo-form.js' }
]);
// R1-a：memberAccess 实际入口只复用 siteMedia 的「配置」与「有界只读」，
// 不复制检测器；两处副本逐字节同源，运行时不跨目录 require。
const MEMBER_COPIES = Object.freeze([
  { from: 'config.js', to: 'media-config.js' },
  { from: 'bounded-read.js', to: 'media-bounded-read.js' }
]);
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');

function main() {
  const verifyOnly = process.argv.includes('--verify');
  let mismatch = false;
  for (const pair of PAIRS) {
    const source = fs.readFileSync(path.join(MEMBER, pair.from));
    const target = path.join(SITE, pair.to);
    const present = fs.existsSync(target) ? fs.readFileSync(target) : null;
    const same = !!present && present.equals(source);
    if (!verifyOnly && !same) fs.writeFileSync(target, source);
    const digest = sha(source);
    console.log(`${pair.from} -> siteMedia/${pair.to} | ${verifyOnly ? (same ? '同源' : '不同步') : (same ? '已同源' : '已生成')} | sha256=${digest.slice(0, 16)}… | bytes=${source.length}`);
    if (verifyOnly && !same) mismatch = true;
  }
  for (const pair of MEMBER_COPIES) {
    const source = fs.readFileSync(path.join(SITE, pair.from));
    const target = path.join(MEMBER, pair.to);
    const present = fs.existsSync(target) ? fs.readFileSync(target) : null;
    const same = !!present && present.equals(source);
    if (!verifyOnly && !same) fs.writeFileSync(target, source);
    console.log(`siteMedia/${pair.from} -> memberAccess/${pair.to} | ${verifyOnly ? (same ? '同源' : '不同步') : (same ? '已同源' : '已生成')} | sha256=${sha(source).slice(0, 16)}… | bytes=${source.length}`);
    if (verifyOnly && !same) mismatch = true;
  }
  // 自包含可解析检查：siteMedia 包内所有 require 目标必须是包内文件、node 内置模块或官方 SDK。
  const files = ['index.js', 'config.js', 'policy.js', 'bounded-read.js',
    'site-media-persist.js', 'access.js', 'probe.js', 'probe-policy.js', 'cos-photo-form.js'];
  for (const file of files) {
    const src = fs.readFileSync(path.join(SITE, file), 'utf8');
    const refs = [...src.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(m => m[1]);
    for (const ref of refs) {
      const internal = ref.startsWith('./');
      const builtin = ref.startsWith('node:') || ref === 'wx-server-sdk';
      if (!internal && !builtin) {
        console.error(`非自包含依赖：${file} -> ${ref}`);
        mismatch = true;
      }
      if (internal && !fs.existsSync(path.join(SITE, ref.slice(2) + (ref.endsWith('.js') ? '' : '.js')))) {
        console.error(`包内 require 目标缺失：${file} -> ${ref}`);
        mismatch = true;
      }
    }
  }
  // memberAccess 的新增/改动文件同样不得跨目录依赖 siteMedia 包。
  const memberFiles = ['index.js', 'media-config.js', 'media-bounded-read.js',
    'site-media-runtime.js'];
  for (const file of memberFiles) {
    const src = fs.readFileSync(path.join(MEMBER, file), 'utf8');
    for (const m of src.matchAll(/require\(['"]([^'"]+)['"]\)/g)) {
      const ref = m[1];
      const internal = ref.startsWith('./');
      const builtin = ref.startsWith('node:') || ref === 'wx-server-sdk';
      if (!internal && !builtin) {
        console.error(`memberAccess 非自包含依赖：${file} -> ${ref}`);
        mismatch = true;
      }
      if (internal && !fs.existsSync(path.join(MEMBER,
        ref.slice(2) + (ref.endsWith('.js') ? '' : '.js')))) {
        console.error(`memberAccess 包内 require 目标缺失：${file} -> ${ref}`);
        mismatch = true;
      }
    }
  }
  // 受审检测实现的「有限差分」来源校验：原受审文件原字节保留、不改写；
  // 只核对来源锚点存在，不复制 140MB 程序、不新建通用 runner。
  // 注意：锚点存在不等于生命周期等价，行为验证由产品回归执行真实新 probe 完成。
  const PROBE = path.join(ROOT, 'media-probe-check');
  const anchors = [
    ['media-probe-check/policy.js', 'function verifyProbeOutput'],
    ['media-probe-check/policy.js', 'function parseDuration'],
    ['media-probe-check/index.js', 'function runProbeOnce'],
    ['media-probe-check/index.js', 'readBinary: ('],
    ['media-probe-check/config.js', '-protocol_whitelist'],
    ['siteMedia/probe-policy.js', 'function verifyProbeOutput'],
    ['siteMedia/probe.js', 'async function detectProbe']
  ];
  for (const [rel, anchor] of anchors) {
    const file = rel.startsWith('siteMedia/')
      ? path.join(SITE, path.basename(rel)) : path.join(PROBE, path.basename(rel));
    if (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes(anchor)) {
      console.error(`受审检测来源锚点缺失：${rel} -> ${anchor}`);
      mismatch = true;
    }
  }
  if (!mismatch) console.log('受审检测有限差分来源锚点：7/7 通过（原受审文件原字节保留）');
  process.exitCode = mismatch ? 1 : 0;
}

main();
module.exports = { PAIRS, sha };
