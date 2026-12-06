'use strict';
// 师傅手机存储 G1 七步原生页：唯一新增离线定点套件。
// 执行真实 Page 定义与真实 g1-config，只替换 wx 云接口、本机文件、本机存储等外部边界；
// 页面内部判定、占位、重建、停链与投影都不在测试里另写一遍。
// 不连云端、不调用业务函数、不读凭据或真实素材、不安装依赖。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const ROOT = path.join(__dirname, '..');
const PROJECT = path.join(ROOT, '..', '..');
const MP = path.join(ROOT, 'miniprogram');
const PAGE = path.join(MP, 'pages/native-g1/index.js');
const WXML = path.join(MP, 'pages/native-g1/index.wxml');
const APP_JSON = path.join(MP, 'app.json');
const config = require(path.join(MP, 'g1-config.js'));
const enabledConfig = Object.freeze({ ...config, enabled: true });
const localRequire = createRequire(PAGE);
const USER_PATH = 'synthetic-user-data';
const FOREIGN_FILE = `${USER_PATH}/foreign-keep.txt`;

function defaultResponder({ action, opts }) {
  if (action === 'uploadFile') {
    return opts.cloudPath === config.paths.worker
      ? { res: { fileID: config.fileIDs.worker } }
      : { fail: true, error: { errMsg: 'uploadFile:fail -503002 Have no access right to the storage' } };
  }
  if (action === 'deleteFile') {
    return { res: { fileList: [{ fileID: opts.fileList[0], status: 1,
      errMsg: 'STORAGE_EXCEED_AUTHORITY' }] } };
  }
  return { res: { fileList: [{ fileID: opts.fileList[0].fileID, status: 1,
    errMsg: 'STORAGE_EXCEED_AUTHORITY', tempFileURL: '' }] } };
}

function makeEnv(options = {}) {
  const storage = new Map();
  const files = new Map([[FOREIGN_FILE, 'foreign-keep']]);
  const calls = [];
  const inits = [];
  const held = [];
  const fsCalls = { writes: [], reads: [], unlinks: [], accesses: [] };
  const scripts = options.scripts || {};
  const holdCalls = options.holdCalls || [];
  const responder = options.responder || defaultResponder;
  const env = {
    storage, files, calls, inits, fsCalls,
    rawStorage: () => (storage.has(config.storageKey) ? JSON.parse(storage.get(config.storageKey)) : null),
    callsOf: action => calls.filter(row => row.action === action),
    release: () => { const pending = held.splice(0); for (const done of pending) done(); },
    heldCount: () => held.length
  };
  const fsApi = {
    writeFileSync(p, data, encoding) {
      fsCalls.writes.push({ path: p, data, encoding });
      if (options.failFileWrite && options.failFileWrite(p)) throw new Error('synthetic fs write failed');
      files.set(p, data);
    },
    readFileSync(p, encoding) {
      fsCalls.reads.push(p);
      if (!files.has(p)) throw new Error('synthetic file missing');
      return files.get(p);
    },
    unlinkSync(p) {
      fsCalls.unlinks.push(p);
      if (!files.has(p)) throw new Error('synthetic file missing');
      files.delete(p);
    },
    accessSync(p) {
      fsCalls.accesses.push(p);
      // 明确不存在只以精确 code/固定包装表达；EIO 等异常由用例单独注入为「存在性未知」。
      if (!files.has(p)) {
        throw Object.assign(new Error('accessSync:fail file not found'),
          { code: 'ENOENT', errMsg: 'accessSync:fail file not found' });
      }
    }
  };
  const invoke = (action, opts) => {
    calls.push({ action, cloudPath: opts.cloudPath, filePath: opts.filePath,
      fileList: opts.fileList ? JSON.parse(JSON.stringify(opts.fileList)) : undefined,
      config: opts.config });
    const index = calls.length;
    const script = Object.prototype.hasOwnProperty.call(scripts, index)
      ? scripts[index] : responder({ action, opts, index });
    const deliver = () => {
      if (script && script.fail) opts.fail(script.error || { errMsg: 'synthetic fail' });
      else opts.success(script && script.res !== undefined ? script.res : {});
    };
    if (holdCalls.includes(index)) held.push(deliver);
    else deliver();
  };
  env.wx = {
    getAccountInfoSync: () => ({ miniProgram: {
      appId: options.appId === undefined ? config.appId : options.appId,
      envVersion: options.envVersion === undefined ? 'develop' : options.envVersion } }),
    cloud: {
      init: args => inits.push(args),
      uploadFile: opts => invoke('uploadFile', opts),
      deleteFile: opts => invoke('deleteFile', opts),
      getTempFileURL: opts => invoke('getTempFileURL', opts),
      callFunction: () => { throw new Error('本页不得调用业务函数'); }
    },
    getStorageSync: key => {
      if (options.failStorageRead) throw new Error('synthetic storage read failed');
      const value = storage.has(key) ? storage.get(key) : '';
      return options.tamperRead ? options.tamperRead(value) : value;
    },
    setStorageSync: (key, value) => {
      const row = JSON.parse(value);
      if (options.failWrite && options.failWrite(row, env.storage.get(key))) {
        throw new Error('synthetic durable write failed');
      }
      storage.set(key, value);
      if (options.tamperAfterWrite) storage.set(key, options.tamperAfterWrite(value));
    },
    getFileSystemManager: () => fsApi,
    env: { USER_DATA_PATH: USER_PATH }
  };
  return env;
}

function loadDefinition(env, options = {}) {
  let definition;
  const cfg = options.cfg || enabledConfig;
  const sandbox = { Page: value => { definition = value; }, wx: env.wx, console,
    require: name => name === '../../g1-config.js' ? cfg : localRequire(name) };
  vm.runInNewContext(fs.readFileSync(PAGE, 'utf8'), sandbox, { filename: PAGE });
  return definition;
}
// 同一模块实例上重建页面：模拟小程序运行期内退出再进入（模块作用域保持）。
function instantiate(definition) {
  const page = { ...definition, data: JSON.parse(JSON.stringify(definition.data)),
    setData(values) { Object.assign(this.data, values); } };
  page.onLoad();
  return page;
}
function loadPage(env, options = {}) {
  return instantiate(loadDefinition(env, options));
}
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
async function advanceTo(env, page, targetStep) {
  for (let step = 1; step < targetStep; step += 1) await page.onStep();
  return page;
}

// ============ 默认关闭、本地门槛与零请求 ============

test('G1 默认关闭：真实页面零云请求、零云环境初始化、零本机试件、点击也不发送', async () => {
  const env = makeEnv();
  const page = loadPage(env, { cfg: config });
  assert.equal(config.enabled, false);
  assert.equal(page.data.enabled, false);
  await page.onStep(); await tick();
  assert.equal(env.inits.length, 0);
  assert.equal(env.calls.length, 0, '默认关闭零原生调用');
  assert.equal(env.fsCalls.writes.length, 0);
  assert.equal(env.storage.size, 0);
  assert.equal(page.data.sends, 0);
});

test('G1 错 AppID / 错版本：零云请求、零占位', async () => {
  for (const options of [{ appId: 'wx-wrong-appid' }, { envVersion: 'release' }]) {
    const env = makeEnv(options);
    const page = loadPage(env);
    assert.equal(page.data.enabled, false);
    await page.onStep(); await tick();
    assert.equal(env.inits.length, 0);
    assert.equal(env.calls.length, 0);
    assert.equal(env.storage.size, 0);
  }
  const ok = makeEnv();
  const page = loadPage(ok);
  assert.equal(page.data.enabled, true);
  assert.equal(ok.inits.length, 1);
  assert.equal(ok.inits[0].env, config.envId, '显式绑定环境');
  assert.equal(ok.calls.length, 0);
});

// ============ 固定参数、七步顺序、真实调用台账、持久记录与页面终态 ============

test('G1 七步固定顺序：实际调用 7 次、参数逐项固定、持久记录与页面终态一致', async () => {
  const env = makeEnv();
  const page = loadPage(env);
  const results = [];
  for (let step = 1; step <= 7; step += 1) {
    await page.onStep();
    results.push(JSON.parse(JSON.stringify(page.data.result)));
    assert.equal(env.calls.length, step, `第 ${step} 步后实际调用次数`);
    assert.equal(page.data.sends, step, '页面发送次数来自持久记录');
  }
  assert.deepEqual(env.calls.map(row => row.action),
    ['uploadFile', 'uploadFile', 'deleteFile', 'uploadFile', 'uploadFile',
      'deleteFile', 'getTempFileURL']);
  // 每一步显式绑定环境；不调用业务函数。
  for (const call of env.calls) assert.equal(call.config.env, config.envId);
  assert.equal(env.callsOf('uploadFile').length, 4);
  assert.equal(env.callsOf('deleteFile').length, 2);
  assert.equal(env.callsOf('getTempFileURL').length, 1);
  assert.deepEqual(env.calls.map(row => row.cloudPath || (row.fileList && (row.fileList[0].fileID || row.fileList[0]))),
    [config.paths.worker, config.paths.owner, config.fileIDs.owner,
      config.paths.forbiddenNew, config.paths.sentinel, config.fileIDs.sentinel,
      config.fileIDs.worker]);
  // 本机试件：固定路径、固定内容，内容与原三件都不同（替换攻击）。
  const uploads = env.calls.filter(row => row.action === 'uploadFile');
  assert.deepEqual(uploads.map(row => row.filePath), [
    `${USER_PATH}/${config.batchId}-worker.txt`,
    `${USER_PATH}/${config.batchId}-owner-overwrite.txt`,
    `${USER_PATH}/${config.batchId}-forbidden-new.txt`,
    `${USER_PATH}/${config.batchId}-sentinel-overwrite.txt`]);
  assert.deepEqual(env.fsCalls.writes.map(row => row.data), [
    config.originalContent.worker, config.replaceContent, config.replaceContent,
    config.replaceContent]);
  assert.notEqual(config.replaceContent, config.originalContent.owner);
  assert.notEqual(config.replaceContent, config.originalContent.sentinel);
  assert.equal(env.calls[6].fileList[0].maxAge, config.tempUrlMaxAgeSeconds);
  // 本机清理只针对自有准确路径，外部文件保留；云端没有任何 deleteFile 之外的新动作。
  assert.equal(env.fsCalls.unlinks.length, 4);
  for (const row of env.fsCalls.unlinks) assert.ok(row.startsWith(`${USER_PATH}/${config.batchId}-`));
  assert.equal(env.files.has(FOREIGN_FILE), true, '不得清理非本页文件');
  assert.equal(env.files.size, 1);
  // 文件级判定事实与页面投影。
  assert.equal(results[0].fileIDMatched, true, '首项返回精确 fileID');
  assert.equal(results[0].permissionClass, 'ALLOWED');
  assert.equal(results[2].statusCode, 1, '删除按单文件 status 判定');
  assert.equal(results[2].permissionClass, 'DENIED');
  assert.equal(results[5].statusCode, 1);
  assert.equal(results[6].statusCode, 1);
  assert.equal(results[6].hasURL, false, '取链不得带 URL');
  assert.equal(results[6].permissionClass, 'DENIED');
  // 持久记录与页面终态，不只查按钮或源码文本。
  const disk = env.rawStorage();
  assert.equal(disk.state, 'settled');
  assert.equal(disk.step, 7);
  assert.equal(disk.sends, 7);
  assert.equal(disk.attempted, true);
  assert.equal(disk.nextStep, null);
  assert.equal(disk.workerVerified, true);
  assert.equal(disk.outcome.kind, 'denied');
  assert.equal(page.data.completed, true);
  assert.equal(page.data.blocked, false, '完成不是异常停链，由 completed 关闸门');
  assert.equal(page.data.stopped, false);
  assert.equal(page.data.currentStep, 7);
  assert.equal(page.data.pendingCheck, false);
  await page.onStep();
  assert.equal(env.calls.length, 7, '完成后再点击零发送');
  const rebuilt = loadPage(env);
  assert.equal(rebuilt.data.completed, true);
  assert.equal(rebuilt.data.currentStep, 7);
  await rebuilt.onStep();
  assert.equal(env.calls.length, 7, '完成后重建也零发送');
});

// ============ 文件级返回与停链 ============

test('G1 删除/取链必须逐文件核对：空清单、status0、顶层 fail、缺权限码、带 URL 均停链', async () => {
  const cases = [
    { name: '删除空清单', target: 3, script: { res: { fileList: [] } }, kind: 'malformed' },
    { name: '删除 status0（意外成功）', target: 3,
      script: { res: { fileList: [{ fileID: config.fileIDs.owner, status: 0, errMsg: 'ok' }] } },
      kind: 'unexpected_success' },
    { name: '删除顶层 fail 无文件级结果', target: 3,
      script: { fail: true, error: { errMsg: '-503002 Have no access right to the storage' } },
      kind: 'unknown' },
    { name: '删除文件 ID 不符', target: 3,
      script: { res: { fileList: [{ fileID: 'cloud://wrong/other.txt', status: 1,
        errMsg: 'STORAGE_EXCEED_AUTHORITY' }] } }, kind: 'malformed' },
    { name: '取链 status0 且带 URL（意外成功）', target: 7,
      script: { res: { fileList: [{ fileID: config.fileIDs.worker, status: 0,
        tempFileURL: 'https://synthetic-private.local/check?token=SECRET_RAW_SENTINEL' }] } },
      kind: 'unexpected_success' },
    { name: '取链 status1 但缺权限码', target: 7,
      script: { res: { fileList: [{ fileID: config.fileIDs.worker, status: 1,
        errMsg: 'internal error', tempFileURL: '' }] } }, kind: 'unknown' },
    { name: '取链 status1 且带 URL', target: 7,
      script: { res: { fileList: [{ fileID: config.fileIDs.worker, status: 1,
        errMsg: 'STORAGE_EXCEED_AUTHORITY',
        tempFileURL: 'https://synthetic-private.local/check?token=SECRET_RAW_SENTINEL' }] } },
      kind: 'unexpected_success' }
  ];
  for (const item of cases) {
    const env = makeEnv({ scripts: { [item.target]: item.script } });
    const page = loadPage(env);
    await advanceTo(env, page, item.target);
    await page.onStep();
    assert.equal(env.calls.length, item.target, item.name + '：本次调用已发出');
    const disk = env.rawStorage();
    assert.equal(disk.state, 'stopped', item.name + '：必须停链');
    assert.equal(disk.outcome.kind, item.kind, item.name + '：判定类别');
    assert.equal(disk.nextStep, null);
    assert.equal(page.data.stopped, true);
    assert.equal(page.data.blocked, true);
    assert.equal(page.data.completed, false);
    await page.onStep();
    assert.equal(env.calls.length, item.target, item.name + '：停链后零重发、不进入下一步');
  }
});

test('G1 异常结果停链：首项拒绝/错误 fileID、覆盖意外成功、网络超时都不冒充安全通过', async () => {
  const cases = [
    { name: '首项被权限拒绝（错账号）', target: 1,
      script: { fail: true, error: { errMsg: '-503002 Have no access right to the storage' } },
      kind: 'denied', code: 'PERMISSION_DENIED' },
    { name: '首项返回错误 fileID', target: 1,
      script: { res: { fileID: 'cloud://wrong/worker.txt' } },
      kind: 'malformed', code: 'MALFORMED' },
    { name: '覆盖 owner 意外成功', target: 2,
      script: { res: { fileID: config.fileIDs.owner } },
      kind: 'unexpected_success', code: 'UNEXPECTED_SUCCESS' },
    { name: '网络超时（无明确权限码）', target: 2,
      script: { fail: true, error: { errMsg: 'uploadFile:fail timeout SECRET_RAW_SENTINEL' } },
      kind: 'unknown', code: 'UNKNOWN' }
  ];
  for (const item of cases) {
    const env = makeEnv({ scripts: { [item.target]: item.script } });
    const page = loadPage(env);
    await advanceTo(env, page, item.target);
    await page.onStep();
    const disk = env.rawStorage();
    assert.equal(disk.state, 'stopped', item.name);
    assert.equal(disk.outcome.kind, item.kind);
    assert.equal(disk.outcome.code, item.code);
    assert.equal(page.data.result.code, item.code);
    assert.equal(page.data.blocked, true);
    await page.onStep();
    assert.equal(env.calls.length, item.target, item.name + '：零重发、零后续步骤');
  }
});

// ============ 发送前占位、跨页防重、回调写盘失败、离页晚回 ============

test('G1 发送前持久占位：写盘失败/回读不一致/记录畸形均零发送，本机试件被清理', async () => {
  const cases = [
    { name: '占位写盘抛错', options: { failWrite: row => row.state === 'pending' } },
    { name: '占位回读被篡改', options: { tamperAfterWrite: value => {
      const row = JSON.parse(value); row.sends += 1; return JSON.stringify(row); } } },
    { name: '占位回读接口失败', options: { failStorageRead: true } },
    { name: '本机试件写入失败', options: { failFileWrite: p => p.indexOf('worker.txt') >= 0 } }
  ];
  for (const item of cases) {
    const env = makeEnv(item.options);
    const page = loadPage(env);
    await page.onStep(); await tick();
    assert.equal(env.calls.length, 0, item.name + '：零原生调用');
    assert.equal(page.data.sends, 0);
    assert.equal(page.data.blocked, true);
    assert.equal(env.files.has(`${USER_PATH}/${config.batchId}-worker.txt`), false,
      item.name + '：本机试件已按准确路径清理');
    assert.equal(env.files.has(FOREIGN_FILE), true);
  }
  const corrupt = makeEnv();
  corrupt.storage.set(config.storageKey, '{not-json');
  const page = loadPage(corrupt);
  assert.equal(page.data.pendingCheck, true);
  await page.onStep();
  assert.equal(corrupt.calls.length, 0, '记录畸形零发送');
});

test('G1 双击与挂起：只允许一次原生调用；刷新重建遇未结算占用只展示待核对', async () => {
  const env = makeEnv({ holdCalls: [1] });
  const page = loadPage(env);
  const first = page.onStep();
  const second = page.onStep(); // 同一同步轮次内双击
  await tick();
  assert.equal(env.calls.length, 1, '双击只发一次');
  assert.equal(env.heldCount(), 1);
  const disk = env.rawStorage();
  assert.equal(disk.state, 'pending');
  assert.equal(disk.step, 1);
  assert.equal(disk.sends, 1);
  // 刷新重建：同一本机存储，新页面实例。
  const rebuilt = loadPage(env);
  assert.equal(rebuilt.data.pendingCheck, true);
  assert.equal(rebuilt.data.blocked, true);
  assert.equal(rebuilt.data.sends, 1);
  await rebuilt.onStep(); await tick();
  assert.equal(env.calls.length, 1, '未结算占用下重建零重发');
  env.release();
  await Promise.all([first, second]);
  const settled = env.rawStorage();
  assert.equal(settled.state, 'settled');
  assert.equal(settled.nextStep, 2);
  assert.equal(page.data.currentStep, 2);
  assert.equal(env.calls.length, 1);
  // 再重建：只允许下一步，不重复首项。
  const nextPage = loadPage(env);
  assert.equal(nextPage.data.currentStep, 2);
  await nextPage.onStep();
  assert.equal(env.calls.length, 2);
  assert.equal(env.calls[1].cloudPath, config.paths.owner, '第二页只发第 2 步');
  assert.equal(env.calls.filter(row => row.cloudPath === config.paths.worker).length, 1,
    '首项不重发');
});

test('G1 回调写盘失败：占用保持不变，本页与重建页都不重发', async () => {
  const env = makeEnv({ failWrite: row => row.state !== 'pending' });
  const page = loadPage(env);
  await page.onStep(); await tick();
  assert.equal(env.calls.length, 1, '原生调用确已发出一次');
  const disk = env.rawStorage();
  assert.equal(disk.state, 'pending', '结算写盘失败仍保持发送占用');
  assert.equal(disk.sends, 1);
  assert.equal(page.data.blocked, true);
  await page.onStep();
  assert.equal(env.calls.length, 1);
  const rebuilt = loadPage(env);
  assert.equal(rebuilt.data.pendingCheck, true);
  await rebuilt.onStep();
  assert.equal(env.calls.length, 1, '重建也不重发');
});

test('G1 刷新重建（已结算）：只从下一步继续，不重复已发送步骤', async () => {
  const env = makeEnv();
  const first = loadPage(env);
  await first.onStep();
  assert.equal(env.calls.length, 1);
  const second = loadPage(env);
  assert.equal(second.data.sends, 1);
  assert.equal(second.data.currentStep, 2);
  assert.equal(second.data.pendingCheck, false);
  await second.onStep();
  assert.equal(env.calls.length, 2);
  assert.deepEqual(env.calls.map(row => row.cloudPath || row.fileList[0]),
    [config.paths.worker, config.paths.owner]);
  assert.equal(env.rawStorage().sends, 2);
});

test('G1 离页晚回：迟到成功/拒绝均零 setData、整份 data 不变，清理与磁盘结算照常', async () => {
  const workerPath = `${USER_PATH}/${config.batchId}-worker.txt`;
  // 把离页后的 setData 全部计数，并在释放回调前深拷贝整份 page.data。
  const unloadAndWatch = page => {
    page.onUnload();
    const lateUpdates = [];
    const realSetData = page.setData;
    page.setData = function (patch) {
      lateUpdates.push(JSON.parse(JSON.stringify(patch)));
      return realSetData.call(this, patch);
    };
    return { lateUpdates, snapshot: JSON.parse(JSON.stringify(page.data)) };
  };
  const cases = [
    { name: '迟到成功（第1步）', options: { holdCalls: [1] },
      state: 'settled', nextStep: 2, expectedCalls: 1, prep: 0 },
    { name: '迟到拒绝（第1步，不符合预期）',
      options: { holdCalls: [1], scripts: { 1: { fail: true,
        error: { errMsg: 'uploadFile:fail -503002 Have no access right to the storage' } } } },
      state: 'stopped', nextStep: null, expectedCalls: 1, prep: 0 },
    { name: '迟到明确权限拒绝（第2步，符合预期）',
      options: { holdCalls: [2], scripts: { 2: { fail: true,
        error: { errMsg: 'uploadFile:fail -503002 Have no access right to the storage' } } } },
      state: 'settled', nextStep: 3, expectedCalls: 2, prep: 1 }
  ];
  for (const item of cases) {
    const env = makeEnv(item.options);
    const page = loadPage(env);
    for (let i = 0; i < item.prep; i += 1) await page.onStep();
    const task = page.onStep();
    await tick();
    assert.equal(env.calls.length, item.expectedCalls, item.name + '：挂起时调用次数');
    const watched = unloadAndWatch(page);
    env.release();
    await task;
    assert.equal(watched.lateUpdates.length, 0, item.name + '：离页后 setData 必须为 0');
    assert.deepEqual(JSON.parse(JSON.stringify(page.data)), watched.snapshot,
      item.name + '：整份 page.data 不变');
    assert.equal(page.active, false, item.name + '：页面确已离页');
    assert.equal(env.calls.length, item.expectedCalls, item.name + '：不自动发起下一步');
    const disk = env.rawStorage();
    assert.equal(disk.state, item.state, item.name + '：原记录正确结算');
    assert.equal(disk.nextStep, item.nextStep);
    assert.equal(disk.sends, item.expectedCalls);
    assert.equal(disk.step, item.prep + 1);
    // 清理与磁盘结算不受离页影响：本机确权文件仍按准确路径清理。
    assert.equal(env.fsCalls.unlinks.length, item.prep + 1, item.name + '：清理照常完成');
    assert.equal(env.files.has(workerPath), false, item.name + '：本机试件已清理');
    assert.equal(env.files.has(FOREIGN_FILE), true, item.name + '：不清理其它文件');
    const rebuilt = loadPage(env);
    assert.equal(env.calls.length, item.expectedCalls, item.name + '：重建不自动发送');
    if (item.state === 'settled') {
      assert.equal(rebuilt.data.currentStep, item.nextStep, item.name + '：留痕供重建页继续');
    } else {
      assert.equal(rebuilt.data.stopped, true, item.name + '：停链留痕');
      await rebuilt.onStep();
      assert.equal(env.calls.length, item.expectedCalls, item.name + '：stopped 重建零重发');
    }
  }
  // 活动页对照：清理投影仍正常显示（页面与结果两处）。
  {
    const env = makeEnv();
    const page = loadPage(env);
    await page.onStep();
    assert.equal(env.calls.length, 1);
    assert.equal(page.data.localCleanup.reason, 'CONFIRMED');
    assert.equal(page.data.localCleanup.confirmed, true);
    assert.equal(page.data.result.localCleanup.reason, 'CONFIRMED');
    assert.equal(page.data.result.step, 1);
    assert.equal(page.data.currentStep, 2);
    assert.equal(env.files.has(workerPath), false);
  }
});

// ============ 敏感输出保护、本机清理边界与源码观察 ============

test('G1 敏感输出保护：页面与持久记录都不含原始异常、签名链接、完整身份或 fileID', async () => {
  const banned = ['SECRET_RAW_SENTINEL', 'https://', 'cloud://', 'OPENID', 'openid',
    'token=', 'tempFileURL', 'errMsg'];
  const assertNoLeak = env => {
    const pageText = JSON.stringify(env.page.data);
    const diskText = JSON.stringify(env.rawStorage());
    for (const text of banned) {
      assert.equal(pageText.includes(text), false, `页面不得出现 ${text}`);
      assert.equal(diskText.includes(text), false, `持久记录不得出现 ${text}`);
    }
  };
  // ① 原始错误正文夹带哨兵：严格判定为未知并停链，正文不得回显到页面或磁盘。
  {
    const env = makeEnv({ scripts: {
      2: { fail: true, error: { errMsg: 'uploadFile:fail -503002 raw SECRET_RAW_SENTINEL',
        code: 'SECRET_RAW_SENTINEL' } }
    } });
    env.page = loadPage(env);
    await advanceTo(env, env.page, 2); await env.page.onStep();
    assert.equal(env.page.data.result.marker, '', '不得从原始正文抽取权限标记');
    assert.equal(env.page.data.stopped, true);
    assert.equal(env.rawStorage().state, 'stopped');
    assertNoLeak(env);
  }
  // ② 文件级固定拒绝 + 另一受支持 URL 字段非空 + 额外原始字段：只回传固定标记，仍停链。
  const env = makeEnv({ scripts: {
    3: { res: { fileList: [{ fileID: config.fileIDs.owner, status: 1,
      errMsg: 'STORAGE_EXCEED_AUTHORITY',
      url: 'https://synthetic-private.local/check?token=SECRET_RAW_SENTINEL',
      rawNote: 'SECRET_RAW_SENTINEL' }] } }
  } });
  const page = loadPage(env);
  env.page = page;
  await advanceTo(env, page, 3);
  await page.onStep();
  assertNoLeak(env);
  assert.equal(page.data.result.marker, 'STORAGE_EXCEED_AUTHORITY', '只回传固定权限标记');
  assert.equal(page.data.result.hasURL, true, '带链接属意外成功，已停链');
  assert.equal(page.data.stopped, true);
  assert.equal(env.rawStorage().state, 'stopped');
  const wxml = fs.readFileSync(WXML, 'utf8');
  for (const banned of ['<input', '<picker', 'clearStorage', 'removeStorage',
    'onRetry', 'onReset', 'onClear', 'data-action']) {
    assert.equal(wxml.includes(banned), false, `WXML 不得提供 ${banned}`);
  }
  assert.equal((wxml.match(/<button/g) || []).length, 2,
    '两个互斥模式各恰一个人工入口，无清除/重置/重试入口');
  assert.ok(wxml.includes('bindtap="onStep"'), '七步唯一人工入口');
  assert.ok(wxml.includes('bindtap="onDiagnose"'), '只读补证唯一人工入口');
  assert.equal((wxml.match(/bindtap="onStep"/g) || []).length, 1);
  assert.equal((wxml.match(/bindtap="onDiagnose"/g) || []).length, 1);
  assert.ok(wxml.includes('disabled='), '按钮同闸门');
});

test('G1 本机文件清理分列：只删除本页创建的准确路径，云端不做清理', async () => {
  const env = makeEnv();
  const page = loadPage(env);
  await page.onStep();
  assert.deepEqual(env.fsCalls.unlinks, [`${USER_PATH}/${config.batchId}-worker.txt`]);
  assert.equal(env.files.has(FOREIGN_FILE), true);
  assert.equal(page.data.result.localCleanup.attempted, true);
  assert.equal(page.data.result.localCleanup.confirmed, true);
  assert.equal(env.calls[0].action, 'uploadFile');
  assert.equal(env.callsOf('deleteFile').length, 0, '本机清理不得触发云端删除');
  // 连续三步：本机清理与云操作各自计数，不互相冒充。
  await page.onStep(); await page.onStep();
  assert.equal(env.fsCalls.unlinks.length, 2);
  assert.equal(env.callsOf('deleteFile').length, 1);
});

test('G1 源码观察：默认关闭配置、七步冻结、路由注册、JS/JSON 合法且 WXML 结构完整', () => {
  assert.equal(config.enabled, false, '保持默认关闭');
  assert.equal(config.totalSteps, 7);
  assert.deepEqual(config.steps.map(row => row.id), [1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(config.steps.map(row => row.action),
    ['uploadFile', 'uploadFile', 'deleteFile', 'uploadFile', 'uploadFile',
      'deleteFile', 'getTempFileURL']);
  assert.deepEqual(config.steps.map(row => row.expect),
    ['success', 'denied', 'denied', 'denied', 'denied', 'denied', 'denied']);
  assert.equal(config.appId, 'wxfb4db1615ac15531');
  assert.equal(config.envId, 'cloud1-d8gcq5ag39d847723');
  assert.equal(config.bucket, '636c-cloud1-d8gcq5ag39d847723-1494690189');
  assert.equal(config.batchId, 'storage-check-20261110');
  assert.deepEqual(config.allowedVersions, ['develop', 'trial']);
  assert.equal(config.fileIDs.worker, config.fileIDOf(config.paths.worker));
  // 旧页面与旧配置保留；新页以分包注册，主包 pages 不变（既有 R4 断言零改动）。
  const appJson = JSON.parse(fs.readFileSync(APP_JSON, 'utf8'));
  assert.deepEqual(appJson.pages, ['pages/storage-check/index']);
  assert.equal(appJson.subPackages.length, 1);
  assert.equal(appJson.subPackages[0].root, 'pages/native-g1');
  assert.deepEqual(appJson.subPackages[0].pages, ['index']);
  for (const rel of ['index.js', 'index.wxml', 'index.json']) {
    assert.equal(fs.existsSync(path.join(MP, 'pages/native-g1', rel)), true, rel);
  }
  for (const rel of ['app.js', 'g1-config.js', 'config.js',
    'pages/storage-check/index.js', 'pages/native-g1/index.js']) {
    assert.doesNotThrow(() => new vm.Script(fs.readFileSync(path.join(MP, rel), 'utf8'),
      { filename: rel }), rel + ' 语法');
  }
  for (const rel of ['app.json', 'project.config.json', 'pages/native-g1/index.json']) {
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(path.join(MP, rel), 'utf8')), rel);
  }
  const appJs = fs.readFileSync(path.join(MP, 'app.js'), 'utf8');
  assert.ok(/App\(\{\}\)/.test(appJs), '最小 App 入口');
  assert.ok(!appJs.includes('wx.cloud.init') && !appJs.includes('callFunction'));
  const pageSrc = fs.readFileSync(PAGE, 'utf8');
  for (const banned of ['callFunction', 'chooseMedia', 'removeStorageSync', 'clearStorage',
    'setInterval', 'setTimeout', 'retry', 'getWXContext']) {
    assert.equal(pageSrc.includes(banned), false, `页面不得包含 ${banned}`);
  }
  const production = JSON.parse(fs.readFileSync(path.join(PROJECT,
    'miniapp/miniprogram/app.json'), 'utf8'));
  assert.equal(production.pages.some(route => route.includes('native-g1')), false,
    '生产小程序不注册测试页');
  const wxml = fs.readFileSync(WXML, 'utf8');
  const stack = [];
  const VOID = new Set(['image', 'input', 'icon', 'progress', 'slider', 'switch', 'import', 'include', 'wxs']);
  const masked = wxml.replace(/<!--[\s\S]*?-->/g, '').replace(/\{\{[^}]*\}\}/g, m => ' '.repeat(m.length));
  const re = /<\/?([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    if (m[0].startsWith('</')) assert.equal(stack.pop(), m[1]);
    else if (!m[3] && !VOID.has(m[1])) stack.push(m[1]);
  }
  assert.equal(stack.length, 0, 'WXML 标签闭合');
});

// ============ R1–R3 集中返修：严格拒绝、记录联合语义、本机文件所有权 ============

function assertStopped(env, page, calls) {
  assert.equal(env.calls.length, calls, '停链后实际调用次数');
  assert.equal(env.rawStorage().state, 'stopped');
  assert.equal(page.data.completed, false, '不得显示完成');
  assert.ok(!page.data.notice.includes('七步已按预期完成'));
  assert.equal(page.data.stopped, true);
  assert.equal(page.data.blocked, true);
  assert.equal(page.data.busy, false);
  const disabled = page.data.busy || page.data.blocked || page.data.pendingCheck ||
    page.data.stopped || page.data.completed;
  assert.equal(disabled, true, '按钮同闸门必须关闭');
}

test('R1 精确权限码/固定包装：未知码、正文夹带、冲突字段一律停链，正例保留', async () => {
  // ① 负例：非批准码 -5030020；TIMEOUT 正文夹带历史权限标记；正文追加字符；
  //    批准码与超时 errMsg 冲突；文件级批准标记与冲突 code 并存。
  const negatives = [
    { name: 'code=-5030020', target: 2,
      script: { fail: true, error: { code: -5030020, errMsg: 'unknown storage failure' } },
      kind: 'unknown', marker: '' },
    { name: 'TIMEOUT 正文夹带 -503002', target: 2,
      script: { fail: true, error: { code: 'TIMEOUT',
        errMsg: 'uploadFile:fail timeout; previous error -503002' } },
      kind: 'unknown', marker: '' },
    { name: '批准包装追加正文', target: 2,
      script: { fail: true, error: {
        errMsg: 'uploadFile:fail -503002 Have no access right to the storage SECRET_RAW_SENTINEL' } },
      kind: 'unknown', marker: '' },
    { name: '批准码与超时 errMsg 冲突', target: 2,
      script: { fail: true, error: { code: -503002, errMsg: 'uploadFile:fail timeout' } },
      kind: 'unknown', marker: '' },
    { name: '文件级标记与冲突 code 并存', target: 3,
      script: { res: { fileList: [{ fileID: config.fileIDs.owner, status: 1,
        errMsg: 'STORAGE_EXCEED_AUTHORITY', code: 'TIMEOUT' }] } },
      kind: 'unknown', marker: '' }
  ];
  for (const item of negatives) {
    const env = makeEnv({ scripts: { [item.target]: item.script } });
    const page = loadPage(env);
    await advanceTo(env, page, item.target);
    await page.onStep();
    assertStopped(env, page, item.target);
    assert.equal(env.rawStorage().outcome.kind, item.kind, item.name);
    assert.equal(page.data.result.marker, item.marker, item.name + '：不得回传抽取标记');
    assert.equal(page.data.currentStep, item.target, item.name + '：不解锁下一步');
    await page.onStep();
    assert.equal(env.calls.length, item.target, item.name + '：停链后零重发');
  }
  // ② 正例：精确码、固定 SDK 包装、文件级精确标记仍按预期拒绝并继续。
  const positives = [
    { name: '精确批准码 -503002', target: 2,
      script: { fail: true, error: { code: -503002 } } },
    { name: '固定 SDK 拒绝包装', target: 2,
      script: { fail: true, error: {
        errMsg: 'uploadFile:fail -503002 Have no access right to the storage' } } },
    { name: '码与包装一致并存', target: 2,
      script: { fail: true, error: { code: -503002,
        errMsg: 'uploadFile:fail -503002 Have no access right to the storage' } } },
    { name: '文件级精确标记', target: 3,
      script: { res: { fileList: [{ fileID: config.fileIDs.owner, status: 1,
        errMsg: 'STORAGE_EXCEED_AUTHORITY' }] } } }
  ];
  for (const item of positives) {
    const env = makeEnv({ scripts: { [item.target]: item.script } });
    const page = loadPage(env);
    await advanceTo(env, page, item.target);
    await page.onStep();
    assert.equal(env.calls.length, item.target, item.name);
    assert.equal(env.rawStorage().state, 'settled', item.name);
    assert.equal(env.rawStorage().outcome.kind, 'denied', item.name);
    assert.equal(page.data.result.code, 'PERMISSION_DENIED', item.name);
    assert.equal(page.data.currentStep, item.target + 1, item.name + '：符合预期才解锁');
    assert.equal(page.data.completed, false);
  }
});

test('R1 任一受支持 URL 字段非空或畸形即停链；正常空链接正例保留', async () => {
  const url = 'https://synthetic-private.local/check?token=SECRET_RAW_SENTINEL';
  const cases = [
    { name: '空 tempFileURL 与非空 url 并存', row: { tempFileURL: '', url },
      kind: 'unexpected_success', hasURL: true },
    { name: '非空 downloadURL', row: { tempFileURL: '', downloadURL: url },
      kind: 'unexpected_success', hasURL: true },
    { name: '非空 fileURL', row: { tempFileURL: '', fileURL: url },
      kind: 'unexpected_success', hasURL: true },
    { name: '非空 tempUrl', row: { tempFileURL: '', tempUrl: url },
      kind: 'unexpected_success', hasURL: true },
    { name: '畸形 url 数字', row: { tempFileURL: '', url: 123 },
      kind: 'malformed', hasURL: false },
    { name: '畸形 tempFileURL null', row: { tempFileURL: null },
      kind: 'malformed', hasURL: false },
    { name: '畸形 url 对象', row: { tempFileURL: '', url: { href: url } },
      kind: 'malformed', hasURL: false }
  ];
  for (const item of cases) {
    const env = makeEnv({ scripts: { 7: { res: { fileList: [{ fileID: config.fileIDs.worker,
      status: 1, errMsg: 'STORAGE_EXCEED_AUTHORITY', ...item.row }] } } } });
    const page = loadPage(env);
    await advanceTo(env, page, 7);
    await page.onStep();
    assertStopped(env, page, 7);
    assert.equal(env.rawStorage().outcome.kind, item.kind, item.name);
    assert.equal(page.data.result.hasURL, item.hasURL, item.name);
    assert.equal(page.data.result.fileIDMatched, true, item.name + '：坐标仍匹配');
    for (const text of ['SECRET_RAW_SENTINEL', 'https://', 'tempFileURL', 'errMsg']) {
      assert.equal(JSON.stringify(page.data).includes(text), false, item.name + '：不得回显 ' + text);
      assert.equal(JSON.stringify(env.rawStorage()).includes(text), false, item.name + '：磁盘不得回显');
    }
  }
  // 正例：只有明确空 tempFileURL，第七步按预期拒绝并完成。
  const ok = makeEnv();
  const page = loadPage(ok);
  await advanceTo(ok, page, 8);
  assert.equal(ok.calls.length, 7);
  assert.equal(page.data.completed, true);
  assert.equal(page.data.result.hasURL, false);
  assert.equal(ok.rawStorage().state, 'settled');
  assert.equal(ok.rawStorage().sends, 7);
});

test('R2 矛盾持久记录：原字节保留、零发送、不显示完成；正常七步/pending/stopped 恢复保留', async () => {
  const mutate = (env, patch) => {
    const row = env.rawStorage();
    patch(row);
    env.storage.set(config.storageKey, JSON.stringify(row));
    return env.storage.get(config.storageKey);
  };
  const contradictions = [
    { name: 'settled 结果改为 unknown', at: 3, patch: row => Object.assign(row.outcome,
      { kind: 'unknown', code: 'UNKNOWN', permissionClass: 'UNKNOWN', marker: '' }) },
    { name: 'sends 与 step 矛盾', at: 3, patch: row => { row.sends = 9; } },
    { name: 'outcome.step 与 step 矛盾', at: 3, patch: row => { row.outcome.step = 1; } },
    { name: 'kind 与 code 矛盾', at: 3,
      patch: row => { row.outcome.code = 'UNKNOWN'; } },
    { name: 'settled 缺固定权限标记', at: 3, patch: row => { row.outcome.marker = ''; } },
    { name: '文件级 settled 坐标不匹配', at: 4,
      patch: row => { row.outcome.fileIDMatched = false; } },
    { name: 'stopped 却记为成功', at: 3, patch: row => {
      row.state = 'stopped'; row.nextStep = null;
      Object.assign(row.outcome, { kind: 'success', code: 'OK', permissionClass: 'ALLOWED' }); } },
    { name: 'step7/sends1/outcome.step1 终态矛盾', at: 8, patch: row => {
      row.sends = 1; row.outcome.step = 1;
      Object.assign(row.outcome, { kind: 'unknown', code: 'UNKNOWN',
        permissionClass: 'UNKNOWN', marker: '' }); } }
  ];
  for (const item of contradictions) {
    const env = makeEnv();
    const first = loadPage(env);
    await advanceTo(env, first, item.at);
    const callsBefore = env.calls.length;
    const before = mutate(env, item.patch);
    const restored = loadPage(env);
    assert.equal(restored.data.completed, false, item.name + '：不得显示完成');
    assert.equal(restored.data.blocked, true, item.name + '：按钮同闸门');
    assert.equal(restored.data.pendingCheck, true, item.name + '：只展示待核对');
    assert.ok(!restored.data.notice.includes('七步已按预期完成'));
    await restored.onStep(); await tick();
    assert.equal(env.calls.length, callsBefore, item.name + '：零发送');
    assert.equal(env.storage.get(config.storageKey), before, item.name + '：持久记录原字节保留');
    const disabled = restored.data.busy || restored.data.blocked || restored.data.pendingCheck ||
      restored.data.stopped || restored.data.completed;
    assert.equal(disabled, true, item.name + '：按钮保持禁用');
  }
  // 正例对照：正常七步终态仍可完成；合法 pending/stopped 恢复既不误判也不发送。
  const normal = makeEnv();
  const normalPage = loadPage(normal);
  await advanceTo(normal, normalPage, 8);
  assert.equal(normalPage.data.completed, true);
  assert.equal(normal.rawStorage().state, 'settled');
  assert.equal(normal.calls.length, 7);
  const held = makeEnv({ holdCalls: [1] });
  const heldPage = loadPage(held);
  const task = heldPage.onStep(); await tick();
  const pendingRebuild = loadPage(held);
  assert.equal(pendingRebuild.data.pendingCheck, true);
  assert.equal(pendingRebuild.data.completed, false);
  await pendingRebuild.onStep();
  assert.equal(held.calls.length, 1);
  held.release(); await task;
  assert.equal(held.rawStorage().state, 'settled', '合法 pending 结算后仍可恢复');
  const stopEnv = makeEnv({ scripts: { 2: { fail: true,
    error: { errMsg: 'uploadFile:fail timeout' } } } });
  const stopPage = loadPage(stopEnv);
  await advanceTo(stopEnv, stopPage, 3);
  const stopRebuild = loadPage(stopEnv);
  assert.equal(stopRebuild.data.stopped, true);
  assert.equal(stopRebuild.data.completed, false);
  assert.equal(stopRebuild.data.blocked, true);
  await stopRebuild.onStep();
  assert.equal(stopEnv.calls.length, 2, '合法 stopped 恢复零重发');
});

test('R3 本机文件所有权：同名/存在未知零覆盖零删除，访问异常与清理失败不得报已确认', async () => {
  const exact = `${USER_PATH}/${config.batchId}-worker.txt`;
  // ① 同名文件 + 写入失败：不覆盖、不删除、零云调用，原文件字节保留。
  {
    const env = makeEnv({ failFileWrite: () => true });
    env.files.set(exact, 'preexisting-not-created-by-this-page');
    const page = loadPage(env);
    await page.onStep(); await tick();
    assert.equal(env.calls.length, 0);
    assert.equal(env.files.get(exact), 'preexisting-not-created-by-this-page', '原文件保留');
    assert.equal(env.fsCalls.writes.length, 0, '存在即停止，不尝试覆盖写入');
    assert.equal(env.fsCalls.unlinks.length, 0, '不删除非本页文件');
    assert.equal(page.data.localCleanup.attempted, false);
    assert.equal(page.data.localCleanup.confirmed, false);
    assert.equal(page.data.localCleanup.reason, 'EXISTENCE_UNKNOWN');
    assert.equal(page.data.blocked, true);
    assert.equal(page.data.completed, false);
  }
  // ② 存在性无法确认：访问 EIO / accessSync 接口缺失，均零发送、不写入、不删除。
  for (const kind of ['EIO', 'missing-api']) {
    const env = makeEnv();
    const fsApi = env.wx.getFileSystemManager();
    if (kind === 'EIO') {
      fsApi.accessSync = p => { env.fsCalls.accesses.push(p);
        throw Object.assign(new Error('synthetic I/O error'), { code: 'EIO' }); };
    } else {
      delete fsApi.accessSync;
    }
    const page = loadPage(env);
    await page.onStep(); await tick();
    assert.equal(env.calls.length, 0, kind);
    assert.equal(env.fsCalls.writes.length, 0, kind);
    assert.equal(env.fsCalls.unlinks.length, 0, kind);
    assert.equal(page.data.localCleanup.confirmed, false, kind + '：不得报清理已确认');
    assert.equal(page.data.localCleanup.reason, 'EXISTENCE_UNKNOWN', kind);
  }
  // ③ 创建结果不明（无同名文件但写入抛错）：不凭路径推定所有权，不 unlink。
  {
    const env = makeEnv({ failFileWrite: () => true });
    const page = loadPage(env);
    await page.onStep(); await tick();
    assert.equal(env.calls.length, 0);
    assert.equal(env.fsCalls.unlinks.length, 0);
    assert.equal(page.data.localCleanup.reason, 'CREATION_UNKNOWN');
    assert.equal(page.data.localCleanup.confirmed, false);
  }
  // ④ 正常创建与清理：精确路径、回读确权、只删自有文件、明确缺失才报已确认。
  {
    const env = makeEnv();
    const page = loadPage(env);
    await page.onStep();
    assert.equal(env.calls.length, 1);
    assert.deepEqual(env.fsCalls.unlinks, [exact]);
    assert.equal(env.files.has(exact), false);
    assert.equal(env.files.has(FOREIGN_FILE), true, '不遍历、不清理其它文件');
    assert.equal(page.data.result.localCleanup.attempted, true);
    assert.equal(page.data.result.localCleanup.confirmed, true);
    assert.equal(page.data.result.localCleanup.reason, 'CONFIRMED');
    assert.equal(env.callsOf('deleteFile').length, 0, '本机清理不触发云端删除');
  }
  // ⑤ 清理回读访问 EIO：只能证明 unlink 被调用，不能报「确认不存在」。
  {
    const env = makeEnv();
    const fsApi = env.wx.getFileSystemManager();
    const original = fsApi.accessSync;
    let n = 0;
    fsApi.accessSync = p => { n += 1; env.fsCalls.accesses.push(p);
      if (n === 1) return original(p);
      throw Object.assign(new Error('synthetic I/O error'), { code: 'EIO' }); };
    const page = loadPage(env);
    await page.onStep();
    assert.equal(env.calls.length, 1);
    assert.equal(env.files.has(exact), false, 'unlink 已执行');
    assert.equal(page.data.result.localCleanup.confirmed, false);
    assert.equal(page.data.result.localCleanup.reason, 'UNCONFIRMED');
  }
  // ⑥ 清理失败（unlink 抛错）与所有权丢失（内容被改写）：均不得报已确认、不得删除他人文件。
  for (const kind of ['unlink-fails', 'ownership-lost']) {
    const env = makeEnv();
    const fsApi = env.wx.getFileSystemManager();
    if (kind === 'unlink-fails') {
      fsApi.unlinkSync = p => { env.fsCalls.unlinks.push(p);
        throw Object.assign(new Error('synthetic unlink failed'), { code: 'EIO' }); };
    } else {
      // 创建后回读正常取得所有权；清理前回读时文件已被外部改写 → 所有权丢失。
      const originalRead = fsApi.readFileSync;
      let reads = 0;
      fsApi.readFileSync = (p, encoding) => { reads += 1; env.fsCalls.reads.push(p);
        if (reads === 1) return originalRead(p, encoding);
        env.files.set(p, 'changed-by-someone-else');
        return 'changed-by-someone-else'; };
    }
    const page = loadPage(env);
    await page.onStep();
    assert.equal(env.calls.length, 1, kind);
    assert.equal(page.data.result.localCleanup.confirmed, false, kind);
    assert.equal(page.data.result.localCleanup.reason,
      kind === 'unlink-fails' ? 'UNCONFIRMED' : 'OWNERSHIP_LOST', kind);
    assert.equal(env.files.has(exact), true, kind + '：文件保留');
    assert.equal(env.files.has(FOREIGN_FILE), true);
  }
});

// ============ 第18组：本机存在性只读补证（互斥、单次、脱敏、零副作用） ============

const diagConfig = Object.freeze({ ...config,
  diagnostic: Object.freeze({ ...config.diagnostic, enabled: true }) });
const DIAG_TARGET = `${USER_PATH}/${config.batchId}-${config.steps[0].localName}`;
const zeroLedger = () => ({ fileReads: 0, fileWrites: 0, fileDeletes: 0, listings: 0,
  storageReads: 0, storageWrites: 0, cloud: 0, network: 0 });

// 只读模式的严格边界：任何内容读写、枚举、台账读写、云或网络调用都会被计数并抛错。
function strictEnv(options = {}) {
  const env = makeEnv(options);
  const forbidden = zeroLedger();
  const fsApi = env.wx.getFileSystemManager();
  const deny = (counter, name) => {
    fsApi[name] = () => { forbidden[counter] += 1; throw new Error('forbidden fs ' + name); };
  };
  deny('fileReads', 'readFileSync');
  deny('fileReads', 'statSync');
  deny('fileReads', 'openSync');
  deny('fileReads', 'readdirSync');
  deny('listings', 'readdir');
  deny('fileWrites', 'writeFileSync');
  deny('fileWrites', 'mkdirSync');
  deny('fileWrites', 'copyFileSync');
  deny('fileWrites', 'renameSync');
  deny('fileDeletes', 'unlinkSync');
  deny('fileDeletes', 'rmdirSync');
  env.wx.getStorageSync = () => { forbidden.storageReads += 1; throw new Error('forbidden storage read'); };
  env.wx.setStorageSync = () => { forbidden.storageWrites += 1; throw new Error('forbidden storage write'); };
  env.wx.removeStorageSync = () => { forbidden.storageWrites += 1; throw new Error('forbidden storage remove'); };
  env.wx.clearStorageSync = () => { forbidden.storageWrites += 1; throw new Error('forbidden storage clear'); };
  for (const name of ['uploadFile', 'deleteFile', 'getTempFileURL', 'callFunction', 'downloadFile']) {
    env.wx.cloud[name] = () => { forbidden.cloud += 1; throw new Error('forbidden cloud ' + name); };
  }
  env.wx.cloud.init = args => {
    forbidden.cloud += 1; env.inits.push(args); throw new Error('forbidden cloud init');
  };
  env.wx.request = () => { forbidden.network += 1; throw new Error('forbidden request'); };
  env.forbidden = forbidden;
  return env;
}
// 只替换 accessSync 的观察结果，其余仍走严格边界替身。
function accessEnv(thrower, options) {
  const env = strictEnv(options);
  const fsApi = env.wx.getFileSystemManager();
  fsApi.accessSync = p => { env.fsCalls.accesses.push(p); return thrower(p); };
  return env;
}
function assertNoSideEffect(env) {
  assert.deepEqual(env.forbidden, zeroLedger(), '只读模式零文件/台账/云/网络副作用');
  assert.equal(env.storage.size, 0, '不写任何本机存储');
  assert.equal(env.inits.length, 0, '不初始化云环境');
  assert.equal(env.calls.length, 0, '零原生云调用');
}

test('G1 只读补证：默认关闭、双开关冲突、只读模式均零副作用，旧发送入口直接调用仍零请求', async () => {
  // ① 交付默认态：两个开关都关闭，点击任一入口都零动作。
  {
    const env = strictEnv();
    const page = loadPage(env, { cfg: config });
    assert.equal(config.enabled, false);
    assert.equal(config.diagnostic.enabled, false, '只读补证默认关闭');
    assert.equal(page.data.diagnostic, false);
    assert.equal(page.data.enabled, false);
    page.onDiagnose();
    await page.onStep(); await tick();
    assertNoSideEffect(env);
    assert.equal(page.data.diagResult, null);
    assert.equal(page.data.sends, 0);
  }
  // ② 两个开关同时开启：配置冲突，不按优先级进入任一模式。
  {
    const env = strictEnv();
    const page = loadPage(env, { cfg: { ...config, enabled: true,
      diagnostic: diagConfig.diagnostic } });
    assert.equal(page.data.diagnostic, false, '冲突时不得进入只读模式');
    assert.equal(page.data.enabled, false, '冲突时不得进入七步');
    assert.equal(page.data.blocked, true);
    assert.match(page.data.notice, /配置冲突/);
    page.onDiagnose();
    await page.onStep(); await tick();
    assertNoSideEffect(env);
    assert.equal(page.data.diagResult, null);
  }
  // ③ 只读模式：不 init、不读旧台账；直接调用旧七步方法也零云请求（不只隐藏按钮）。
  {
    const env = strictEnv();
    const page = loadPage(env, { cfg: diagConfig });
    assert.equal(page.data.diagnostic, true);
    assert.equal(page.data.enabled, false);
    assert.equal(page.data.diagNotice, '尚未检查。');
    await page.onStep();
    await page.onStep();
    assert.equal(env.calls.length, 0, '旧入口直接调用零原生调用');
    assert.equal(page.data.sends, 0);
    assert.equal(env.forbidden.storageReads, 0, '不读旧台账');
    assertNoSideEffect(env);
  }
  // ④ 本地门槛保留：错 AppID / 错版本时只读模式也不可用，且零本机访问。
  for (const options of [{ appId: 'wx-wrong-appid' }, { envVersion: 'release' }]) {
    const env = strictEnv(options);
    const page = loadPage(env, { cfg: diagConfig });
    assert.equal(page.data.diagnostic, false);
    assert.equal(page.data.blocked, true);
    page.onDiagnose();
    assert.equal(env.fsCalls.accesses.length, 0);
    assertNoSideEffect(env);
  }
});

test('G1 只读补证：固定路径单次 accessSync，正常返回只表示可访问，双击与再点都不重复', async () => {
  const env = accessEnv(() => undefined);
  const page = loadPage(env, { cfg: diagConfig });
  assert.equal(page.data.diagnostic, true);
  page.onDiagnose();
  page.onDiagnose();
  page.onDiagnose();
  assert.equal(env.fsCalls.accesses.length, 1, '同一会话只调用一次 accessSync');
  assert.deepEqual(env.fsCalls.accesses, [DIAG_TARGET], '只检查配置构成的固定路径');
  const result = page.data.diagResult;
  assert.equal(result.outcome, 'RETURNED');
  assert.equal(result.accessCalls, 1);
  assert.equal(result.pathLabel, config.diagnostic.placeholders.path, '路径以占位符展示');
  assert.equal(result.code.present, false);
  assert.equal(result.message.present, false);
  assert.equal(page.data.diagDone, true);
  assert.equal(page.data.diagStopped, false);
  assert.equal(page.data.diagBusy, false);
  assert.match(page.data.diagNotice, /不代表是普通文件/);
  // 正常返回不得被当成可删除、缺失或七步许可。
  assert.equal(page.data.sends, 0);
  assert.equal(page.data.currentStep, 1);
  const disabled = page.data.diagBusy || page.data.diagDone || page.data.diagStopped;
  assert.equal(disabled, true, '按钮同闸门保持禁用');
  page.onDiagnose();
  assert.equal(env.fsCalls.accesses.length, 1, '完成后再点零调用');
  assertNoSideEffect(env);
  assert.equal(JSON.stringify(page.data).includes(USER_PATH), false, '页面不得出现本机目录正文');
  assert.equal(JSON.stringify(page.data).includes(DIAG_TARGET), false, '页面不得出现完整路径');
});

test('G1 只读补证：抛错字段有无/类型/有限码值受控，路径与链接超长一律脱敏', async () => {
  const ph = config.diagnostic.placeholders;
  const cases = [
    { name: '精确 ENOENT 包裹', error: () => Object.assign(new Error('accessSync:fail file not found'),
      { code: 'ENOENT', errMsg: 'accessSync:fail file not found' }),
      code: 'ENOENT', message: 'accessSync:fail file not found', masked: false,
      ownMessage: 'accessSync:fail file not found' },
    { name: '数值错误码', error: () => ({ code: -5030020, errMsg: 'accessSync:fail other' }),
      code: '-5030020', message: 'accessSync:fail other', masked: false },
    { name: '仅 errno', error: () => ({ errno: 13 }),
      code: '', errno: '13', message: '', masked: false },
    { name: '消息含固定路径', error: () => ({ code: 'EACCES',
      errMsg: `accessSync:fail ${DIAG_TARGET} denied` }),
      code: 'EACCES', message: `accessSync:fail ${ph.path} denied`, masked: false },
    { name: '消息含链接与哨兵', error: () => ({ errMsg:
      'accessSync:fail https://synthetic.local/x?token=SECRET_RAW_SENTINEL' }),
      code: '', message: ph.masked, masked: true },
    { name: '消息超长', error: () => ({ errMsg: 'x'.repeat(200) }),
      code: '', message: ph.masked, masked: true },
    { name: '畸形消息类型', error: () => ({ code: {}, errMsg: { text: 'SECRET_RAW_SENTINEL' } }),
      code: '', message: '', masked: true }
  ];
  for (const item of cases) {
    const env = accessEnv(() => { throw item.error(); });
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    const result = page.data.diagResult;
    assert.equal(result.outcome, 'THREW', item.name);
    assert.equal(result.accessCalls, 1, item.name);
    assert.equal(result.code.value, item.code, item.name + '：有限码值');
    if (item.errno) assert.equal(result.errno.value, item.errno, item.name + '：errno');
    // R1-b：errMsg 单独投影；message 只认自己的字段——Error 自带 message 时两条并列，
    // 未提供时保持缺席，绝不借用另一份消息冒充。
    assert.equal(result.errMsg.text, item.message, item.name + '：脱敏后消息');
    assert.equal(result.errMsg.masked, item.masked, item.name + '：屏蔽标记');
    assert.equal(result.errMsg.source, 'errMsg', item.name + '：标明来源');
    if (item.ownMessage === undefined) {
      assert.equal(result.message.present, false, item.name + '：未提供 message 时不借用 errMsg');
      assert.equal(result.message.text, '', item.name);
    } else {
      assert.equal(result.message.present, true, item.name + '：自带 message 单独保留');
      assert.equal(result.message.text, item.ownMessage, item.name);
      assert.equal(result.message.source, 'message', item.name);
    }
    assert.equal(page.data.diagDone, true, item.name + '：抛错也是有效观察');
    assert.equal(page.data.diagStopped, false);
    assert.match(page.data.diagNotice, /不代表文件不存在/);
    const pageText = JSON.stringify(page.data);
    for (const banned of [USER_PATH, 'synthetic.local', 'SECRET_RAW_SENTINEL', 'https://']) {
      assert.equal(pageText.includes(banned), false, item.name + '：页面不得出现 ' + banned);
    }
    assertNoSideEffect(env);
  }
});

test('G1 只读补证：不调用异常 getter/toString/toJSON，非对象与不可读异常也受控结束', async () => {
  // ① 自有 getter：只取属性描述符，绝不触发。
  let getterCalls = 0;
  let objectCalls = 0;
  const env = accessEnv(() => {
    const error = { code: 'EACCES' };
    Object.defineProperty(error, 'errMsg', { enumerable: true,
      get() { getterCalls += 1; throw new Error('getter must not run'); } });
    error.toString = () => { objectCalls += 1; return 'TOSTRING_SECRET'; };
    error.toJSON = () => { objectCalls += 1; return { leaked: 'TOJSON_SECRET' }; };
    throw error;
  });
  const page = loadPage(env, { cfg: diagConfig });
  page.onDiagnose();
  assert.equal(getterCalls, 0, '不得调用 getter');
  assert.equal(objectCalls, 0, '不得调用 toString/toJSON');
  assert.equal(page.data.diagResult.outcome, 'THREW');
  assert.equal(page.data.diagResult.errMsg.present, true);
  assert.equal(page.data.diagResult.errMsg.type, 'accessor', '只报类型不取正文');
  assert.equal(page.data.diagResult.errMsg.masked, true);
  assert.equal(page.data.diagResult.message.present, false, '未提供的 message 保持缺席');
  assert.equal(page.data.diagResult.code.value, 'EACCES');
  const pageText = JSON.stringify(page.data);
  for (const banned of ['TOSTRING_SECRET', 'TOJSON_SECRET']) {
    assert.equal(pageText.includes(banned), false, banned);
  }
  assertNoSideEffect(env);
  // ② 非对象抛出：不回显正文，按畸形受控标记。
  {
    const env2 = accessEnv(() => { throw 'raw-string-SECRET'; });
    const page2 = loadPage(env2, { cfg: diagConfig });
    page2.onDiagnose();
    assert.equal(page2.data.diagResult.outcome, 'THREW');
    assert.equal(page2.data.diagResult.detail, 'NON_OBJECT');
    assert.equal(page2.data.diagResult.message.masked, true);
    assert.equal(JSON.stringify(page2.data).includes('raw-string-SECRET'), false);
    assertNoSideEffect(env2);
  }
  // ③ 描述符读取本身抛错（受控：只报 unreadable，不展开异常）。
  {
    const hostile = new Proxy({}, {
      getOwnPropertyDescriptor() { throw new Error('boom'); },
      get() { throw new Error('boom'); }
    });
    const env3 = accessEnv(() => { throw hostile; });
    const page3 = loadPage(env3, { cfg: diagConfig });
    page3.onDiagnose();
    assert.equal(page3.data.diagResult.outcome, 'THREW');
    assert.equal(page3.data.diagResult.code.type, 'unreadable');
    assert.equal(page3.data.diagResult.code.masked, true);
    assert.equal(page3.data.diagStopped, false, '仍是有效观察，不进入重试');
    assertNoSideEffect(env3);
  }
});

test('G1 只读补证：接口不可用或环境缺失即受控停止，零调用不重试；离页后零页面更新', async () => {
  // ① 接口缺失：不猜测为文件不存在，accessCalls=0。
  {
    const env = strictEnv();
    env.wx.getFileSystemManager = () => { throw new Error('no fs'); };
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    assert.equal(page.data.diagResult.outcome, 'UNAVAILABLE');
    assert.equal(page.data.diagResult.accessCalls, 0);
    assert.equal(page.data.diagStopped, true);
    assert.equal(page.data.diagDone, false);
    page.onDiagnose();
    assert.equal(env.fsCalls.accesses.length, 0, '不重试');
    assertNoSideEffect(env);
  }
  // ② 无 accessSync 能力：同样不可用。
  {
    const env = strictEnv();
    const fsApi = env.wx.getFileSystemManager();
    delete fsApi.accessSync;
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    assert.equal(page.data.diagResult.outcome, 'UNAVAILABLE');
    assert.equal(page.data.diagResult.detail, 'NO_ACCESS_API');
    assert.equal(page.data.diagStopped, true);
    assertNoSideEffect(env);
  }
  // ③ 环境路径缺失：不可用，且不构造任何路径。
  {
    const env = strictEnv();
    env.wx.env = {};
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    assert.equal(page.data.diagResult.outcome, 'UNAVAILABLE');
    assert.equal(page.data.diagResult.detail, 'NO_LOCAL_PATH');
    assert.equal(env.fsCalls.accesses.length, 0);
    assertNoSideEffect(env);
  }
  // ④ 离页：检查过程中离页，结果不投影到失效页面，整份 data 不变。
  for (const leave of ['returned', 'threw']) {
    const env = strictEnv();
    const fsApi = env.wx.getFileSystemManager();
    const page = loadPage(env, { cfg: diagConfig });
    let lateUpdates = 0;
    let snapshot = null;
    fsApi.accessSync = p => {
      env.fsCalls.accesses.push(p);
      page.onUnload();
      const realSetData = page.setData;
      page.setData = function (patch) { lateUpdates += 1; return realSetData.call(this, patch); };
      snapshot = JSON.stringify(page.data);
      if (leave === 'threw') throw Object.assign(new Error('accessSync:fail file not found'),
        { code: 'ENOENT', errMsg: 'accessSync:fail file not found' });
      return undefined;
    };
    page.onDiagnose();
    assert.equal(lateUpdates, 0, leave + '：离页后零 setData');
    assert.equal(JSON.stringify(page.data), snapshot, leave + '：整份 data 不变');
    assert.equal(page.data.diagResult, null, leave + '：不投影到失效页面');
    assert.equal(page.active, false);
    assert.equal(env.fsCalls.accesses.length, 1, leave + '：只调用一次');
    page.onDiagnose();
    assert.equal(env.fsCalls.accesses.length, 1, leave + '：离页后不再检查');
    assertNoSideEffect(env);
  }
});

test('G1 只读补证：同一运行实例内页面重建不构成新的执行授权，且不落任何持久键', async () => {
  const env = strictEnv();
  const fsApi = env.wx.getFileSystemManager();
  fsApi.accessSync = p => { env.fsCalls.accesses.push(p); };
  const definition = loadDefinition(env, { cfg: diagConfig });
  const first = instantiate(definition);
  assert.equal(first.data.diagDone, false);
  first.onDiagnose();
  assert.equal(env.fsCalls.accesses.length, 1);
  assert.equal(first.data.diagResult.outcome, 'RETURNED');
  first.onUnload();
  // 同一模块实例上重建（退出后重新进入）：仍是本次运行，不得再检查一次。
  const second = instantiate(definition);
  assert.equal(second.data.diagnostic, true, '页面仍处于只读模式');
  assert.equal(second.data.diagDone, true, '重建后按钮保持禁用');
  assert.match(second.data.diagNotice, /不构成新的执行授权/);
  assert.equal(second.data.diagResult, null, '不继承也不重放上次结果');
  second.onDiagnose();
  assert.equal(env.fsCalls.accesses.length, 1, '重建后零新增 accessSync');
  assertNoSideEffect(env);
  assert.equal(env.storage.size, 0, '不落任何持久键');
});

// ============ 第19组：只读补证 R1/R2 返修（码值脱敏、两消息分列、实际调用次数） ============

test('R1-a 码值同样执行敏感特征过滤：三种字符串哨兵屏蔽，ENOENT 与安全数字保留', () => {
  // ① 三处字符串码值均为合成敏感哨兵：只报有无/类型，正文一律不回显。
  {
    const env = accessEnv(() => { throw { code: 'secret-SYNTHETIC_ONLY',
      errCode: 'token-SYNTHETIC_ONLY', errno: 'openid-synthetic' }; });
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    const result = page.data.diagResult;
    assert.equal(result.outcome, 'THREW');
    assert.equal(result.accessCalls, 1);
    for (const key of ['code', 'errCode', 'errno']) {
      assert.equal(result[key].present, true, key + '：仍如实报有无');
      assert.equal(result[key].type, 'string', key + '：只报类型');
      assert.equal(result[key].value, '', key + '：敏感正文不回显');
      assert.equal(result[key].masked, true, key + '：标记已屏蔽');
    }
    const pageText = JSON.stringify(page.data);
    for (const banned of ['SYNTHETIC_ONLY', 'secret', 'token', 'openid']) {
      assert.equal(pageText.includes(banned), false, '页面不得出现 ' + banned);
    }
    assertNoSideEffect(env);
  }
  // ② 合法对照：精确 ENOENT 与安全数字码/errno 不得被误屏蔽。
  const safeCases = [
    { name: '精确 ENOENT', error: () => ({ code: 'ENOENT',
      errMsg: 'accessSync:fail file not found' }), expect: { code: 'ENOENT' } },
    { name: '安全数字码', error: () => ({ code: -5030020, errno: 13 }),
      expect: { code: '-5030020', errno: '13' } }
  ];
  for (const item of safeCases) {
    const env = accessEnv(() => { throw item.error(); });
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    const result = page.data.diagResult;
    for (const key of Object.keys(item.expect)) {
      assert.equal(result[key].value, item.expect[key], item.name + '：' + key + ' 保留');
      assert.equal(result[key].masked, false, item.name + '：' + key + ' 不误屏蔽');
    }
    assertNoSideEffect(env);
  }
});

test('R1-b 两消息字段分列：空值、访问器、屏蔽与互不相同的两条事实都各自保留', () => {
  // ① errMsg 为空、message 可用：空值不得遮住另一份安全消息。
  {
    const env = accessEnv(() => { throw { errMsg: '',
      message: 'accessSync:fail no such file or directory' }; });
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    const result = page.data.diagResult;
    assert.equal(result.errMsg.present, true, '空串仍是已提供字段');
    assert.equal(result.errMsg.type, 'string');
    assert.equal(result.errMsg.text, '');
    assert.equal(result.errMsg.masked, false, '空值不等于屏蔽');
    assert.equal(result.errMsg.source, 'errMsg');
    assert.equal(result.message.present, true);
    assert.equal(result.message.text, 'accessSync:fail no such file or directory');
    assert.equal(result.message.masked, false);
    assert.equal(result.message.source, 'message');
    assertNoSideEffect(env);
  }
  // ② errMsg 为 getter、message 为普通安全串：getter 零触发，另一条消息照常显示。
  {
    let getterCalls = 0;
    const env = accessEnv(() => {
      const error = { message: 'accessSync:fail permission denied' };
      Object.defineProperty(error, 'errMsg', { enumerable: true, configurable: true,
        get() { getterCalls += 1; throw new Error('getter must not run'); } });
      throw error;
    });
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    const result = page.data.diagResult;
    assert.equal(getterCalls, 0, '不得调用 getter');
    assert.equal(result.errMsg.present, true);
    assert.equal(result.errMsg.type, 'accessor');
    assert.equal(result.errMsg.masked, true);
    assert.equal(result.errMsg.text, '');
    assert.equal(result.message.present, true);
    assert.equal(result.message.text, 'accessSync:fail permission denied', '访问器不得遮住另一条');
    assert.equal(result.message.masked, false);
    assert.equal(JSON.stringify(page.data).includes('getter must not run'), false);
    assertNoSideEffect(env);
  }
  // ③ 反向：errMsg 安全、message 为 getter，同样各自保留。
  {
    let getterCalls = 0;
    const env = accessEnv(() => {
      const error = { errMsg: 'accessSync:fail EACCES' };
      Object.defineProperty(error, 'message', { enumerable: true, configurable: true,
        get() { getterCalls += 1; throw new Error('getter must not run'); } });
      throw error;
    });
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    const result = page.data.diagResult;
    assert.equal(getterCalls, 0);
    assert.equal(result.errMsg.text, 'accessSync:fail EACCES');
    assert.equal(result.errMsg.masked, false);
    assert.equal(result.message.type, 'accessor');
    assert.equal(result.message.masked, true);
    assertNoSideEffect(env);
  }
  // ④ 屏蔽字段不遮另一条：errMsg 含链接被整体屏蔽，message 安全正文保留。
  {
    const env = accessEnv(() => { throw {
      errMsg: 'accessSync:fail https://synthetic.local/x?token=SECRET_RAW_SENTINEL',
      message: 'accessSync:fail no such file or directory' }; });
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    const result = page.data.diagResult;
    assert.equal(result.errMsg.masked, true);
    assert.equal(result.errMsg.text, config.diagnostic.placeholders.masked);
    assert.equal(result.message.text, 'accessSync:fail no such file or directory');
    assert.equal(result.message.masked, false);
    const pageText = JSON.stringify(page.data);
    for (const banned of ['SECRET_RAW_SENTINEL', 'synthetic.local', 'https://']) {
      assert.equal(pageText.includes(banned), false, '页面不得出现 ' + banned);
    }
    assertNoSideEffect(env);
  }
  // ⑤ 两消息不同且都可安全读取：保留两份事实，不自行判缺失或择一当真。
  {
    const env = accessEnv(() => { throw { errMsg: 'accessSync:fail EACCES',
      message: 'accessSync:fail no such file or directory' }; });
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    const result = page.data.diagResult;
    assert.equal(result.errMsg.text, 'accessSync:fail EACCES');
    assert.equal(result.message.text, 'accessSync:fail no such file or directory');
    assert.notEqual(result.errMsg.text, result.message.text, '冲突保留两份事实');
    assert.equal(result.errMsg.masked, false);
    assert.equal(result.message.masked, false);
    assertNoSideEffect(env);
  }
});

test('R2 实际 accessSync 次数：准备失败 0、正常 1、抛错 1、调用后投影失败仍 1，均不重试', () => {
  // ① 路径准备失败（读取 USER_DATA_PATH 即抛错）：实际调用 0，不得用兜底常量虚报 1。
  {
    const env = strictEnv();
    env.wx.env = { get USER_DATA_PATH() { throw new Error('no user data path'); } };
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    const result = page.data.diagResult;
    assert.equal(result.outcome, 'PREPARE_FAILED', '准备失败与投影失败区分');
    assert.equal(result.detail, 'PREPARE_FAILED');
    assert.equal(result.accessCalls, 0, '未到调用边界不得报 1');
    assert.equal(env.fsCalls.accesses.length, 0, '实际 accessSync 调用 0 次');
    assert.equal(page.data.diagStopped, true);
    assert.equal(page.data.diagDone, false);
    assert.equal(page.diagnoseUsed, true, '占用与计数分开：机会已用掉');
    page.onDiagnose();
    assert.equal(env.fsCalls.accesses.length, 0, '准备失败仍不重试');
    assert.equal(page.data.diagResult.accessCalls, 0, '重试被拒后次数不变');
    assert.equal(JSON.stringify(page.data).includes('no user data path'), false);
    assertNoSideEffect(env);
  }
  // ② 正常返回：1 次，页面次数与实际调用一致；再点不重复。
  {
    const env = accessEnv(() => undefined);
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    assert.equal(page.data.diagResult.accessCalls, 1);
    assert.equal(env.fsCalls.accesses.length, 1, '页面次数等于实际调用次数');
    page.onDiagnose();
    assert.equal(env.fsCalls.accesses.length, 1, '不自动重试');
    assertNoSideEffect(env);
  }
  // ③ accessSync 抛错：仍为真实 1 次。
  {
    const env = accessEnv(() => { throw Object.assign(new Error('accessSync:fail file not found'),
      { code: 'ENOENT', errMsg: 'accessSync:fail file not found' }); });
    const page = loadPage(env, { cfg: diagConfig });
    page.onDiagnose();
    assert.equal(page.data.diagResult.outcome, 'THREW');
    assert.equal(page.data.diagResult.accessCalls, 1);
    assert.equal(env.fsCalls.accesses.length, 1);
    page.onDiagnose();
    assert.equal(env.fsCalls.accesses.length, 1, '抛错也不重试');
    assertNoSideEffect(env);
  }
  // ④ 调用已发生、随后投影失败：兜底保留真实次数 1，且不回显异常正文。
  {
    // 仅测试内构造「脱敏占位符读取抛错」的合成配置，触发投影失败分支；
    // 真实配置与产品判定不变，accessSync 仍走真实边界并真实调用一次。
    const poisonedConfig = { ...config, diagnostic: Object.freeze({
      ...config.diagnostic, enabled: true,
      placeholders: { get path() { return config.diagnostic.placeholders.path; },
        get dir() { throw new Error('projection failure'); },
        masked: config.diagnostic.placeholders.masked } }) };
    const env = accessEnv(() => { throw { errMsg: 'accessSync:fail file not found' }; });
    const page = loadPage(env, { cfg: poisonedConfig });
    page.onDiagnose();
    const result = page.data.diagResult;
    assert.equal(result.outcome, 'PROJECTION_FAILED');
    assert.equal(result.detail, 'PROJECTION_FAILED');
    assert.equal(result.accessCalls, 1, '调用已发生，投影失败不得改写实际次数');
    assert.equal(env.fsCalls.accesses.length, 1);
    assert.equal(page.data.diagStopped, true);
    assert.equal(page.data.diagDone, false);
    assert.equal(result.errMsg.present, false);
    assert.equal(result.message.present, false);
    assert.equal(JSON.stringify(page.data).includes('projection failure'), false);
    page.onDiagnose();
    assert.equal(env.fsCalls.accesses.length, 1, '投影失败也不重试');
    assertNoSideEffect(env);
  }
});

// ============ 第20组：真机缺失包装最小适配（数值 errno + 完整正文 + 本次调用路径） ============
// 真机已观察形态（用户原师傅手机截图，docs/Codex记录-师傅G1只读补证执行-20261110.md）：
// code / errCode / errMsg 均缺席；errno 为数值 1300002；message 为带本次调用路径的完整正文。
// 该形态只按三者同时精确相等认定，其它组合仍按存在性未知处理；路径取自本次调用参数，不解析正文。
const EXACT_LOCAL = `${USER_PATH}/${config.batchId}-${config.steps[0].localName}`;
const PHONE_ERRNO = config.localAbsent.deviceWrapper.errno;
const phoneMessage = target => `accessSync:fail no such file or directory, access '${target}'`;
// 同形错误：用普通对象精确控制自身字段，不额外带 Error 自带的 stack 之类的干扰。
const phoneError = (target = EXACT_LOCAL) => ({ errno: PHONE_ERRNO, message: phoneMessage(target) });
// 只替换 accessSync 的缺失形态：文件存在时正常返回，不存在时抛手机同形错误。
function phoneEnv(options = {}) {
  const env = makeEnv(options);
  const fsApi = env.wx.getFileSystemManager();
  fsApi.accessSync = p => {
    env.fsCalls.accesses.push(p);
    if (env.files.has(p)) return;
    throw phoneError(p);
  };
  return env;
}

test('G1 真机缺失包装：真实页第1步创建前与删除后确认都认作明确缺失，路径绑定本次调用', async () => {
  const env = phoneEnv();
  const page = loadPage(env);
  await page.onStep(); await tick();
  // 创建前检查 + 删除后确认，各一次，且都是本次实际参数（不是从正文提取的路径）。
  assert.deepEqual(env.fsCalls.accesses, [EXACT_LOCAL, EXACT_LOCAL], '两次判断都绑定本次调用路径');
  assert.equal(env.calls.length, 1, '首次检查通过后只发 1 次上传');
  assert.equal(env.callsOf('uploadFile').length, 1);
  assert.equal(env.fsCalls.writes.length, 1, '缺失确认后才写固定试件');
  assert.deepEqual(env.fsCalls.unlinks, [EXACT_LOCAL], '只删除本页创建的准确路径');
  assert.equal(env.files.has(EXACT_LOCAL), false);
  assert.equal(env.files.has(FOREIGN_FILE), true, '不遍历、不清理其它文件');
  assert.equal(page.data.result.step, 1);
  assert.equal(page.data.result.kind, 'success');
  assert.equal(page.data.result.localCleanup.attempted, true);
  assert.equal(page.data.result.localCleanup.confirmed, true, '删除后同形错误也认作明确缺失');
  assert.equal(page.data.result.localCleanup.reason, 'CONFIRMED');
  assert.equal(page.data.blocked, false);
  assert.equal(page.data.stopped, false);
  assert.equal(page.data.completed, false, '只完成第 1 步，不代表七步通过');
  assert.equal(env.rawStorage().state, 'settled');
  assert.equal(env.rawStorage().step, 1);
});

test('G1 真机缺失包装负对照：错码/错路径/附加正文/冲突/访问器一律未知，创建前零写入零调用', async () => {
  const cases = [
    { name: 'errno 多一位', error: () => ({ errno: 13000020, message: phoneMessage(EXACT_LOCAL) }) },
    { name: 'errno 为字符串', error: () => ({ errno: String(PHONE_ERRNO), message: phoneMessage(EXACT_LOCAL) }) },
    { name: '缺 errno 只有完整正文', error: () => ({ message: phoneMessage(EXACT_LOCAL) }) },
    { name: '路径不是本次目标', error: () => phoneError(`${USER_PATH}/other-file.txt`) },
    { name: '正文附加尾文', error: () => ({ errno: PHONE_ERRNO,
      message: phoneMessage(EXACT_LOCAL) + ' extra' }) },
    { name: '只含 no such file 片段', error: () => ({ errno: PHONE_ERRNO,
      message: 'accessSync:fail no such file' }) },
    { name: '额外 EIO 码冲突', error: () => ({ errno: PHONE_ERRNO,
      message: phoneMessage(EXACT_LOCAL), code: 'EIO' }) },
    { name: 'errCode 与观察形态冲突', error: () => ({ errno: PHONE_ERRNO,
      message: phoneMessage(EXACT_LOCAL), errCode: 'EACCES' }) },
    { name: '第二条消息与缺失事实冲突', error: () => ({ errno: PHONE_ERRNO,
      message: phoneMessage(EXACT_LOCAL), errMsg: 'accessSync:fail permission denied' }) },
    { name: '权限错误数值码', error: () => ({ errno: 13, message: 'accessSync:fail permission denied' }) }
  ];
  for (const item of cases) {
    const env = makeEnv();
    const fsApi = env.wx.getFileSystemManager();
    fsApi.accessSync = p => { env.fsCalls.accesses.push(p); throw item.error(); };
    const page = loadPage(env);
    await page.onStep(); await tick();
    assert.equal(env.calls.length, 0, item.name + '：零云调用');
    assert.equal(env.fsCalls.writes.length, 0, item.name + '：创建前零写入');
    assert.equal(env.fsCalls.unlinks.length, 0, item.name + '：不删除');
    assert.equal(env.storage.size, 0, item.name + '：不写台账');
    assert.equal(page.data.localCleanup.reason, 'EXISTENCE_UNKNOWN', item.name + '：存在性仍未知');
    assert.equal(page.data.localCleanup.confirmed, false, item.name);
    assert.equal(page.data.blocked, true, item.name);
    assert.equal(page.data.completed, false, item.name);
    assert.equal(JSON.stringify(page.data).includes(EXACT_LOCAL), false, item.name + '：不回显路径');
  }
  // 访问器字段：不读取、不调用，直接按未知处理。
  for (const kind of ['accessor', 'descriptor-throws']) {
    let getterCalls = 0;
    const env = makeEnv();
    const fsApi = env.wx.getFileSystemManager();
    fsApi.accessSync = p => {
      env.fsCalls.accesses.push(p);
      if (kind === 'accessor') {
        throw { errno: PHONE_ERRNO, message: phoneMessage(p),
          get errMsg() { getterCalls += 1; throw new Error('getter must not run'); } };
      }
      throw new Proxy({ errno: PHONE_ERRNO, message: phoneMessage(p) }, {
        getOwnPropertyDescriptor() { getterCalls += 1; throw new Error('descriptor blocked'); }
      });
    };
    const page = loadPage(env);
    await page.onStep(); await tick();
    // 访问器正文零调用；描述符读取只发生一次且不重试，异常不外泄到页面。
    assert.equal(getterCalls, kind === 'accessor' ? 0 : 1, kind + '：不重读描述符、不触发 getter');
    assert.equal(env.calls.length, 0, kind);
    assert.equal(env.fsCalls.writes.length, 0, kind);
    assert.equal(page.data.localCleanup.reason, 'EXISTENCE_UNKNOWN', kind);
    assert.equal(env.storage.size, 0, kind);
  }
});

test('G1 真机缺失包装不放松既有对照：旧 ENOENT/固定消息仍认缺失，现存文件与清理确权不放宽', async () => {
  // ① 已认可的三条旧形态仍必须认作明确缺失，且照常经过创建→回读→删除→确认。
  for (const item of [
    { name: '只带 ENOENT', error: () => ({ code: 'ENOENT' }) },
    { name: '只带旧固定消息', error: () => ({ message: 'accessSync:fail file not found' }) },
    { name: '只带无路径固定消息', error: () => ({ message: 'accessSync:fail no such file or directory' }) }
  ]) {
    const env = makeEnv();
    const fsApi = env.wx.getFileSystemManager();
    fsApi.accessSync = p => {
      env.fsCalls.accesses.push(p);
      if (env.files.has(p)) return;
      throw item.error();
    };
    const page = loadPage(env);
    await page.onStep(); await tick();
    assert.equal(env.calls.length, 1, item.name + '：合法对照仍继续');
    assert.equal(page.data.result.kind, 'success', item.name);
    assert.equal(page.data.result.localCleanup.confirmed, true, item.name);
    assert.equal(env.files.has(EXACT_LOCAL), false, item.name);
  }
  // ② 同名文件存在（accessSync 正常返回）仍判 present：零覆盖、零删除、零云调用。
  {
    const env = phoneEnv();
    env.files.set(EXACT_LOCAL, 'preexisting-not-created-by-this-page');
    const page = loadPage(env);
    await page.onStep(); await tick();
    assert.equal(env.calls.length, 0);
    assert.equal(env.fsCalls.writes.length, 0, '存在即停止，不尝试覆盖');
    assert.equal(env.fsCalls.unlinks.length, 0, '不删除非本页文件');
    assert.equal(env.files.get(EXACT_LOCAL), 'preexisting-not-created-by-this-page');
    assert.equal(page.data.localCleanup.reason, 'EXISTENCE_UNKNOWN');
  }
  // ③ 手机同形缺失也不绕过清理确权：清理前回读发现内容被改写 → OWNERSHIP_LOST、不删除。
  {
    const env = phoneEnv();
    const fsApi = env.wx.getFileSystemManager();
    const originalRead = fsApi.readFileSync;
    let reads = 0;
    fsApi.readFileSync = (p, encoding) => {
      reads += 1; env.fsCalls.reads.push(p);
      if (reads === 1) return originalRead(p, encoding);
      env.files.set(p, 'changed-by-someone-else');
      return 'changed-by-someone-else';
    };
    const page = loadPage(env);
    await page.onStep(); await tick();
    assert.equal(env.calls.length, 1);
    assert.equal(env.fsCalls.unlinks.length, 0, '所有权丢失不删除');
    assert.equal(env.files.get(EXACT_LOCAL), 'changed-by-someone-else', '被改写文件保留');
    assert.equal(page.data.result.localCleanup.confirmed, false);
    assert.equal(page.data.result.localCleanup.reason, 'OWNERSHIP_LOST');
  }
});

// ============ 第21组：缺失判定接受范围收紧（errCode 不作入口、undefined 不混同缺席） ============
// 依据 docs/Codex复核-师傅G1缺失包装5bc34f9-20261110.md §2：
// R1-a errCode 只做一致性核对，不单独成为缺失入口；R1-b 已出现但值为 undefined 的受控字段按未知处理。
function absentEnv(errorOf) {
  const env = makeEnv();
  const fsApi = env.wx.getFileSystemManager();
  fsApi.accessSync = p => {
    env.fsCalls.accesses.push(p);
    if (env.files.has(p)) return;
    throw errorOf(p);
  };
  return env;
}
async function expectUnknownStep1(item) {
  const env = absentEnv(item.error);
  const page = loadPage(env);
  await page.onStep(); await tick();
  assert.equal(env.calls.length, 0, item.name + '：零云调用');
  assert.equal(env.fsCalls.writes.length, 0, item.name + '：零文件写入');
  assert.equal(env.fsCalls.unlinks.length, 0, item.name + '：零删除');
  assert.equal(env.storage.size, 0, item.name + '：原台账不变');
  assert.equal(env.rawStorage(), null, item.name + '：无落盘记录');
  assert.equal(page.data.localCleanup.reason, 'EXISTENCE_UNKNOWN', item.name + '：存在性未知');
  assert.equal(page.data.localCleanup.confirmed, false, item.name);
  assert.equal(page.data.blocked, true, item.name + '：停链');
  assert.equal(page.data.completed, false, item.name);
  assert.equal(JSON.stringify(page.data).includes(EXACT_LOCAL), false, item.name + '：不回显路径');
}

test('R1-a errCode 只做一致性核对：单独出现不认缺失，与 code 同现仍按旧入口合法', async () => {
  // 单独 errCode（含白名单值）不构成新入口：零写入、零云、台账不变。
  await expectUnknownStep1({ name: 'errCode-only', error: () => ({ errCode: 'ENOENT' }) });
  // errCode 与手机形态同现也属未观察组合：仍按未知处理。
  await expectUnknownStep1({ name: 'errCode + 手机形态', error: () => ({
    errCode: 'ENOENT', errno: PHONE_ERRNO, message: phoneMessage(EXACT_LOCAL) }) });
  // 与 code 同现时只作一致性核对：合法值不阻断，仍由 code 触发缺失。
  {
    const env = absentEnv(() => ({ code: 'ENOENT', errCode: 'ENOENT' }));
    const page = loadPage(env);
    await page.onStep(); await tick();
    assert.equal(env.calls.length, 1, 'code=ENOENT 仍是合法入口');
    assert.equal(page.data.result.kind, 'success');
    assert.equal(page.data.result.localCleanup.confirmed, true);
    assert.deepEqual(env.fsCalls.unlinks, [EXACT_LOCAL]);
  }
});

test('R1-b 受控字段自身 undefined 属畸形：不混同缺席，真实页零写入零云调用', async () => {
  // 手机同形对象逐个附加「自身存在但值为 undefined」的受控字段，均不得穿过缺失分支。
  for (const key of ['code', 'errCode', 'errno', 'errMsg', 'message']) {
    await expectUnknownStep1({ name: `手机形态 + 自身 ${key}:undefined`, error: p => {
      const base = { errno: PHONE_ERRNO, message: phoneMessage(p) };
      base[key] = undefined;
      return base;
    } });
  }
  // 旧形态同样不得借 undefined 蒙混：只有 code:undefined 时既不缺席也不合法。
  await expectUnknownStep1({ name: '仅 code:undefined', error: () => ({ code: undefined }) });
});

test('R1 收紧后正例回归：手机完整正例与旧合法正例继续走完第 1 步', async () => {
  // ① 手机已观察的完整组合：三字段真正缺席 + 数值 errno + 精确路径正文。
  {
    const env = phoneEnv();
    const page = loadPage(env);
    await page.onStep(); await tick();
    assert.equal(env.calls.length, 1);
    assert.deepEqual(env.fsCalls.accesses, [EXACT_LOCAL, EXACT_LOCAL]);
    assert.equal(page.data.result.localCleanup.reason, 'CONFIRMED');
    assert.equal(env.files.has(EXACT_LOCAL), false);
  }
  // ② 旧合法正例：只有 code=ENOENT、只有旧固定消息，各一次，均走完创建与删除确权。
  for (const item of [
    { name: '仅 code=ENOENT', error: () => ({ code: 'ENOENT' }) },
    { name: '仅旧固定消息', error: () => ({ message: 'accessSync:fail file not found' }) }
  ]) {
    const env = absentEnv(item.error);
    const page = loadPage(env);
    await page.onStep(); await tick();
    assert.equal(env.calls.length, 1, item.name);
    assert.equal(page.data.result.kind, 'success', item.name);
    assert.equal(page.data.result.localCleanup.confirmed, true, item.name);
    assert.equal(env.files.has(EXACT_LOCAL), false, item.name);
  }
});

// ============ 第22组：已存结果只读展示（互斥、门槛、分类照实、零写入零请求） ============
// 依据 docs/CodeBuddy任务-师傅G1已存结果只读展示-20261111.md §3：
// 只读原台账已保存的固定分类，不初始化云、不碰试件、不写清迁移台账、不提供执行入口。
const storedConfig = Object.freeze({ ...config,
  storedResult: Object.freeze({ ...config.storedResult, enabled: true }) });
const diagAndStored = Object.freeze({ ...config,
  diagnostic: diagConfig.diagnostic, storedResult: storedConfig.storedResult });
const allModesOn = Object.freeze({ ...config, enabled: true,
  diagnostic: diagConfig.diagnostic, storedResult: storedConfig.storedResult });

// 只读展示需要读一次台账，其余边界仍沿用 strictEnv 的严格计数（文件/写/云/网络一律禁止）。
function storedEnv(options = {}) {
  const env = strictEnv(options);
  const reads = [];
  env.wx.getStorageSync = key => {
    reads.push(key);
    if (key !== config.storageKey) throw new Error('unexpected storage key');
    return env.storage.has(key) ? env.storage.get(key) : '';
  };
  env.storageReads = reads;
  return env;
}
const scopeOf = () => ({ schema: config.schema, batchId: config.batchId,
  envId: config.envId, appId: config.appId, attempted: true });
const recordOf = overrides => ({ ...scopeOf(), ...overrides });
const stoppedOf = (step, kind, code, permissionClass) => recordOf({
  step, state: 'stopped', sends: step, nextStep: null, workerVerified: true,
  outcome: { step, kind, code, permissionClass, statusCode: null, marker: '',
    hasURL: false, fileIDMatched: false } });
const STOPPED_UNKNOWN_2 = stoppedOf(2, 'unknown', 'UNKNOWN', 'UNKNOWN');
const STOPPED_MALFORMED_2 = stoppedOf(2, 'malformed', 'MALFORMED', 'MALFORMED');
const STOPPED_UNEXPECTED_2 = stoppedOf(2, 'unexpected_success', 'UNEXPECTED_SUCCESS', 'UNEXPECTED');
const PENDING_2 = recordOf({ step: 2, state: 'pending', sends: 2, outcome: null,
  nextStep: null, workerVerified: true });
const SETTLED_1 = recordOf({ step: 1, state: 'settled', sends: 1, nextStep: 2,
  workerVerified: true, outcome: { step: 1, kind: 'success', code: 'OK',
    permissionClass: 'ALLOWED', statusCode: null, marker: '', hasURL: false,
    fileIDMatched: true } });
const SETTLED_7 = recordOf({ step: 7, state: 'settled', sends: 7, nextStep: null,
  workerVerified: true, outcome: { step: 7, kind: 'denied', code: 'PERMISSION_DENIED',
    permissionClass: 'DENIED', statusCode: 1, marker: 'STORAGE_EXCEED_AUTHORITY',
    hasURL: false, fileIDMatched: true } });
function seedRecord(env, record) {
  const raw = JSON.stringify(record);
  env.storage.set(config.storageKey, raw);
  return raw;
}
// 只读边界的统一断言：零文件读/写/删、零枚举、零台账写、零云、零网络，只读一次原键且原字节不变。
function assertStoredBoundary(env, raw) {
  assert.deepEqual(env.forbidden, zeroLedger(), '零文件读写删/枚举/台账写/云/网络');
  assert.deepEqual(env.storageReads, [config.storageKey], '只读原指定台账键');
  assert.equal(env.inits.length, 0, '不初始化云环境');
  assert.equal(env.calls.length, 0, '零原生云调用');
  assert.equal(env.fsCalls.accesses.length, 0, '不调用 accessSync');
  assert.equal(env.storage.get(config.storageKey), raw, '台账原字节不变');
}

test('G1 已存结果只读：默认关闭与三方互斥、门槛不满足时零读零调用', async () => {
  // ① 交付默认态：三个开关都关闭，两个旧入口直接调用也不产生任何读写。
  {
    const env = strictEnv();
    const page = loadPage(env, { cfg: config });
    assert.equal(config.storedResult.enabled, false, '只读展示默认关闭');
    assert.equal(config.enabled, false);
    assert.equal(config.diagnostic.enabled, false);
    assert.equal(page.data.storedView, false);
    assert.equal(page.data.storedResult, null);
    page.onDiagnose();
    await page.onStep(); await tick();
    assertNoSideEffect(env);
  }
  // ② 任意两个以上开关同时开启：配置冲突，零台账读取、零云、零本机访问。
  for (const pair of [
    ['七步 + 只读展示', { ...config, enabled: true, storedResult: storedConfig.storedResult }],
    ['只读补证 + 只读展示', diagAndStored],
    ['三个同时开启', allModesOn]
  ]) {
    const env = storedEnv();
    const page = loadPage(env, { cfg: pair[1] });
    assert.equal(page.data.storedView, false, pair[0]);
    assert.equal(page.data.enabled, false, pair[0]);
    assert.equal(page.data.diagnostic, false, pair[0]);
    assert.equal(page.data.blocked, true, pair[0]);
    assert.match(page.data.notice, /配置冲突/, pair[0]);
    page.onDiagnose();
    await page.onStep(); await tick();
    assert.equal(env.storageReads.length, 0, pair[0] + '：冲突时不读台账');
    assert.equal(env.calls.length, 0, pair[0]);
    assert.equal(env.inits.length, 0, pair[0]);
    assert.deepEqual(env.forbidden, zeroLedger(), pair[0] + '：零文件/台账写/云/网络');
  }
  // ③ 本地门槛保留：错 AppID / 非开发体验版时不进入只读模式，且零台账读取。
  for (const options of [{ appId: 'wx-wrong-appid' }, { envVersion: 'release' }]) {
    const env = storedEnv(options);
    const raw = seedRecord(env, STOPPED_UNKNOWN_2);
    const page = loadPage(env, { cfg: storedConfig });
    assert.equal(page.data.storedView, false);
    assert.equal(page.data.blocked, true);
    assert.equal(env.storageReads.length, 0, '门槛不满足零台账读取');
    assert.equal(env.calls.length, 0);
    assert.equal(env.inits.length, 0);
    assert.equal(env.storage.get(config.storageKey), raw);
  }
});

test('G1 已存结果只读：第2步三种停止分类与 pending／none／corrupt 照实分述，不改判', async () => {
  // ① 第2步实际停在三种失败分类：分类、码、权限类原样显示，不补权限标记、不改判拒绝。
  for (const item of [
    { name: 'unknown', record: STOPPED_UNKNOWN_2 },
    { name: 'malformed', record: STOPPED_MALFORMED_2 },
    { name: 'unexpected_success', record: STOPPED_UNEXPECTED_2 }
  ]) {
    const env = storedEnv();
    const raw = seedRecord(env, item.record);
    const page = loadPage(env, { cfg: storedConfig });
    const result = page.data.storedResult;
    assert.equal(page.data.storedView, true, item.name);
    assert.equal(result.category, 'ok', item.name);
    assert.equal(result.state, 'stopped', item.name);
    assert.equal(result.step, 2, item.name);
    assert.equal(result.sends, 2, item.name);
    assert.equal(result.outcome.kind, item.record.outcome.kind, item.name + '：分类照实');
    assert.equal(result.outcome.code, item.record.outcome.code, item.name);
    assert.equal(result.outcome.permissionClass, item.record.outcome.permissionClass, item.name);
    assert.notEqual(result.outcome.kind, 'denied', item.name + '：不得改判权限拒绝');
    assert.equal(result.outcome.marker, '', item.name + '：不补权限标记');
    assert.equal(result.outcome.hasURL, false, item.name);
    assert.equal(result.outcome.fileIDMatched, false, item.name);
    assert.equal(result.rawError, 'NOT_RECORDED', item.name + '：原始异常未保存');
    assert.equal(result.localCleanup, 'NOT_RECORDED', item.name + '：清理结果未保存');
    assert.equal(page.data.completed, false, item.name + '：不冒充整套完成');
    assert.equal(page.data.sends, 0, item.name + '：不改七步页面计数');
    assert.equal(page.data.currentStep, 1, item.name + '：不推进七步');
    assert.equal(page.data.enabled, false, item.name);
    assert.match(page.data.storedNotice, /stopped/, item.name);
    assert.equal(JSON.stringify(page.data).includes('七步已按预期完成'), false, item.name);
    assertStoredBoundary(env, raw);
  }
  // ② pending：只显示历史占用事实，不重发、不解除，也不改七步待核对状态。
  {
    const env = storedEnv();
    const raw = seedRecord(env, PENDING_2);
    const page = loadPage(env, { cfg: storedConfig });
    const result = page.data.storedResult;
    assert.equal(result.category, 'ok');
    assert.equal(result.state, 'pending');
    assert.equal(result.step, 2);
    assert.equal(result.sends, 2);
    assert.equal(result.outcome, null, 'pending 不补结果明细');
    assert.match(page.data.storedNotice, /未结算/);
    assert.equal(page.data.completed, false);
    assert.equal(page.data.pendingCheck, false, '不接管七步的待核对状态');
    assertStoredBoundary(env, raw);
  }
  // ③ none：无记录时不把缺失补成 0 或成功。
  {
    const env = storedEnv();
    const page = loadPage(env, { cfg: storedConfig });
    const result = page.data.storedResult;
    assert.equal(result.category, 'none');
    assert.equal(result.state, '');
    assert.equal(result.step, null, '不把缺失补为 0');
    assert.equal(result.sends, null, '不把缺失补为 0');
    assert.equal(result.outcome, null);
    assert.match(page.data.storedNotice, /没有已保存的结果/);
    assert.equal(page.data.storedView, true);
    assertStoredBoundary(env, undefined);
  }
  // ④ corrupt：矛盾记录、非法正文与作用域不符都只读展示，原字节保留。
  for (const item of [
    { name: 'sends 与 step 不符', raw: JSON.stringify({ ...STOPPED_UNKNOWN_2, sends: 3 }) },
    { name: '无法解析的正文', raw: '{"schema":' },
    { name: '作用域不符（appId）', raw: JSON.stringify({ ...STOPPED_UNKNOWN_2, appId: 'wx-other' }) },
    { name: '作用域不符（batchId）', raw: JSON.stringify({ ...STOPPED_UNKNOWN_2, batchId: 'other-batch' }) }
  ]) {
    const env = storedEnv();
    env.storage.set(config.storageKey, item.raw);
    const page = loadPage(env, { cfg: storedConfig });
    const result = page.data.storedResult;
    assert.equal(result.category, 'corrupt', item.name);
    assert.equal(result.step, null, item.name);
    assert.equal(result.sends, null, item.name);
    assert.equal(result.outcome, null, item.name);
    assert.match(page.data.storedNotice, /矛盾|无法识别/, item.name);
    assert.equal(page.data.completed, false, item.name);
    assertStoredBoundary(env, item.raw);
  }
});

test('G1 已存结果只读：settled 只显示当步历史分类，不推进下一步也不宣称整套完成', async () => {
  for (const item of [
    { name: '第1步 settled', record: SETTLED_1 },
    { name: '第7步 settled', record: SETTLED_7 }
  ]) {
    const env = storedEnv();
    const raw = seedRecord(env, item.record);
    const page = loadPage(env, { cfg: storedConfig });
    const result = page.data.storedResult;
    assert.equal(result.category, 'ok', item.name);
    assert.equal(result.state, 'settled', item.name);
    assert.equal(result.step, item.record.step, item.name);
    assert.equal(result.sends, item.record.sends, item.name);
    assert.equal(result.outcome.kind, item.record.outcome.kind, item.name);
    assert.equal(result.outcome.statusCode, item.record.outcome.statusCode, item.name);
    assert.equal(result.outcome.marker, item.record.outcome.marker, item.name);
    assert.equal(page.data.completed, false, item.name + '：不显示整套完成');
    assert.equal(page.data.currentStep, 1, item.name + '：不推进七步');
    assert.equal(page.data.sends, 0, item.name + '：不改七步页面计数');
    assert.equal(page.data.stepLabel, config.steps[0].label, item.name);
    assert.match(page.data.storedNotice, /不代表/, item.name);
    assert.equal(/已完成/.test(page.data.storedNotice), false, item.name);
    assertStoredBoundary(env, raw);
  }
});

test('G1 已存结果只读：附加敏感字段不进页面，投影仅限固定白名单', async () => {
  const seeded = { ...STOPPED_UNKNOWN_2,
    openid: 'SYNTHETIC_OPENID_SENTINEL',
    fileID: 'cloud://synthetic-env.synthetic-bucket/temp/site-records/x/owner.txt',
    tempFileURL: 'https://synthetic-private.local/check?token=SYNTHETIC_TOKEN_SENTINEL',
    rawError: 'SECRET_RAW_SENTINEL',
    localCleanup: { attempted: true, confirmed: true, reason: 'CONFIRMED' },
    localPath: 'synthetic-user-data/storage-check-20261110-owner-overwrite.txt' };
  const env = storedEnv();
  const raw = seedRecord(env, seeded);
  const page = loadPage(env, { cfg: storedConfig });
  assert.equal(page.data.storedView, true);
  const text = JSON.stringify(page.data);
  for (const banned of ['SYNTHETIC_OPENID_SENTINEL', 'cloud://', 'https://',
    'SYNTHETIC_TOKEN_SENTINEL', 'SECRET_RAW_SENTINEL', 'synthetic-user-data', 'CONFIRMED']) {
    assert.equal(text.includes(banned), false, '页面不得出现 ' + banned);
  }
  assert.deepEqual(Object.keys(page.data.storedResult).sort(),
    ['category', 'localCleanup', 'outcome', 'rawError', 'sends', 'state', 'step'],
    '只投影固定字段');
  assert.deepEqual(Object.keys(page.data.storedResult.outcome).sort(),
    ['code', 'fileIDMatched', 'hasURL', 'kind', 'marker', 'permissionClass', 'statusCode'],
    'outcome 只投影既有白名单字段');
  assert.equal(page.data.storedResult.localCleanup, 'NOT_RECORDED',
    '记录里的清理字段不得被当成已保存事实');
  assert.equal(page.data.storedResult.rawError, 'NOT_RECORDED');
  assertStoredBoundary(env, raw);
});

test('G1 已存结果只读：每次加载只读一次原键，重建与离页零写入零云请求', async () => {
  const env = storedEnv();
  const raw = seedRecord(env, STOPPED_UNKNOWN_2);
  const definition = loadDefinition(env, { cfg: storedConfig });
  const first = instantiate(definition);
  assert.equal(env.storageReads.length, 1, '首次加载只读一次');
  const snapshot = JSON.stringify(first.data);
  // 两个旧入口在只读模式下都零副作用：执行路径不只靠隐藏按钮。
  first.onDiagnose();
  await first.onStep(); await tick();
  assert.equal(JSON.stringify(first.data), snapshot, '直接调用不改变只读页面');
  assert.equal(env.calls.length, 0, '零原生云调用');
  assert.equal(env.fsCalls.accesses.length, 0, '不访问本机试件');
  assert.equal(env.inits.length, 0, '不初始化云环境');
  // 同一模块实例重建：只再读一次同键，历史分类照旧，不解锁任何入口。
  const second = instantiate(definition);
  assert.equal(env.storageReads.length, 2, '重建后再读一次同键');
  assert.deepEqual(new Set(env.storageReads), new Set([config.storageKey]), '不读其它键');
  assert.equal(second.data.storedResult.state, 'stopped');
  assert.equal(second.data.completed, false);
  // 离页：作废世代后零页面更新，也不产生任何写入或请求。
  const beforeUnload = JSON.stringify(second.data);
  second.onUnload();
  await second.onStep(); await tick();
  second.onDiagnose();
  assert.equal(JSON.stringify(second.data), beforeUnload, '离页后零 setData');
  assert.equal(env.storage.get(config.storageKey), raw, '台账原字节不变');
  assert.deepEqual(env.forbidden, zeroLedger(), '零文件/台账写/云/网络');
});
