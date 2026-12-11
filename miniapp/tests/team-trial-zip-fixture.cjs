// Local only: execute the packaged function entry with a synthetic SDK.
const path = require('node:path');
const { compileFunction } = require('node:vm');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const archiveCache = new Map();

function mainFromZip(file, sdk) {
  if (!archiveCache.has(file)) {
    const reader = "import json,sys,zipfile; z=zipfile.ZipFile(sys.argv[1]); print(json.dumps({n:z.read(n).decode('utf-8') for n in z.namelist() if '/' not in n and n.endswith('.js')}))";
    archiveCache.set(file, JSON.parse(execFileSync('python', ['-c', reader, file], {
      cwd: root, encoding: 'utf8', maxBuffer: 4 * 1024 * 1024
    })));
  }
  const sources = archiveCache.get(file);
  const cache = new Map();
  function load(name) {
    if (name === 'wx-server-sdk') return sdk;
    if (!name.startsWith('./')) return require(name);
    const key = name.slice(2) + '.js';
    if (!cache.has(key)) {
      const mod = { exports: {} };
      cache.set(key, mod);
      compileFunction(sources[key], ['require', 'module', 'exports'], { filename: key })(load, mod, mod.exports);
    }
    return cache.get(key).exports;
  }
  return load('./index').main;
}

module.exports = { mainFromZip };
