// 存储最小隔离验证：唯一离线测试入口（R1–R4 返修验收）。
// 使用真实产品模块、真实 exports.main / createHandler，配合内存 SDK/DB/快照边界替身。
// 不在测试里另写业务算法冒充产品行为；区分本地实测、源码观察与平台未验证。
// 不连云端、不运行云函数、不安装依赖、不读取凭据或真实素材。
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const ROOT = path.join(__dirname, '..');
const PROJECT = path.join(ROOT, '..', '..');
const FN_DIR = path.join(ROOT, 'cloudfunctions/storageCheck');
const FN = path.join(FN_DIR, 'index.js');
const PAGE = path.join(ROOT, 'miniprogram/pages/storage-check/index.js');
const realConfig = require(path.join(FN_DIR, 'config.js'));
const realPolicy = require(path.join(FN_DIR, 'policy.js'));
const realManifest = require(path.join(FN_DIR, 'manifest.js'));
const fnModule = require(FN); // 真实导出入口
const clientConfig = require(path.join(ROOT, 'miniprogram/config.js'));
const rule = JSON.parse(fs.readFileSync(path.join(ROOT, 'candidate-rule.json'), 'utf8'));

const A = 'synthetic-openid-a';
const B = 'synthetic-openid-b';
const PA = 'synthetic-project-a';
const PB = 'synthetic-project-b';
const LEGAL_READ = 'final-a-1';
const LEGAL_TEMP = 'photo-a-1';

const enabledCfg = { ...realConfig, enabled: true, approvedOpenids: Object.freeze([A, B]) };
const ev = (action, objectId, extra = {}) => ({ action, objectId, ...extra });

function userIdOf(openid) { return `u_synthetic_${openid.slice(-1)}`; }

function makeDb(options = {}) {
  const openid = options.openid || A;
  const rows = {
    users: [{ _id: userIdOf(openid), openid, status: 'active' }],
    projects: {
      [PA]: { _id: PA, scope: 'identity-test', status: 'active' },
      [PB]: { _id: PB, scope: 'identity-test', status: 'active' }
    },
    project_members: {},
    app_admins: { primary: { userId: 'u_someone_else', status: 'active' } }
  };
  for (const projectId of [PA, PB]) {
    const uid = userIdOf(projectId === PA ? A : B);
    const key = realPolicy.memberIdFor(projectId, uid);
    rows.project_members[key] = { _id: key, projectId, userId: uid,
      status: options.memberStatus || 'active' };
  }
  if (options.member === false) rows.project_members = {};
  return {
    rows,
    collection: name => ({
      doc: id => ({ get: async () => ({ data: (rows[name] || {})[id] || null }) }),
      where: query => ({ get: async () => ({ data: (rows[name] || [])
        .filter(row => Object.entries(query).every(([k, v]) => row[k] === v)) }) })
    })
  };
}

function makeCloud(options = {}) {
  const db = makeDb(options);
  const state = { tempUrls: [], init: null, wxContext: {
    APPID: realConfig.appId, OPENID: options.openid || A,
    ENV: options.wxEnv === undefined ? realConfig.envId : options.wxEnv
  } };
  const cloud = {
    DYNAMIC_CURRENT_ENV: 'synthetic-dynamic',
    init: args => { state.init = args; },
    getWXContext: () => state.wxContext,
    database: () => db
  };
  if (options.noTempUrl !== true) {
    cloud.getTempFileURL = async ({ fileList }) => {
      state.tempUrls.push(fileList[0].fileID);
      return { fileList: [{ status: 0, fileID: fileList[0].fileID,
        tempFileURL: 'https://synthetic-private.local/check?token=synthetic' }] };
    };
  }
  return { cloud, db, state };
}

// 真实 exports.main：VM 装载真实源码，拦截 wx-server-sdk 为内存替身；
// config/policy/manifest 均 require 真实产品模块（cfg 覆盖仅模拟执行页批准值）。
function loadRealExport(options = {}) {
  const cfg = options.cfg || enabledCfg;
  const { cloud, db, state } = makeCloud(options);
  const source = fs.readFileSync(FN, 'utf8');
  const mod = { exports: {} };
  const localRequire = createRequire(FN);
  const sandbox = {
    __dirname: FN_DIR, module: mod, exports: mod.exports,
    require: name => {
      if (name === 'wx-server-sdk') return cloud;
      if (name === './config.js') return cfg;
      if (name === './policy.js') return realPolicy;
      if (name === './manifest.js') return options.manifest || realManifest;
      return localRequire(name);
    },
    process: { env: { TCB_ENV: options.runtimeEnv === undefined ? realConfig.envId : options.runtimeEnv } },
    Date, Buffer, console
  };
  vm.runInNewContext(source, sandbox, { filename: FN });
  return { exports: mod.exports, cloud, db, state, cfg };
}

function makeHandler(options = {}) {
  const cfg = options.cfg || enabledCfg;
  const { cloud, db, state } = makeCloud(options);
  const main = fnModule.createHandler({ cfg, cloud, db,
    objects: options.manifest || realManifest,
    snapshotReader: options.snapshotReader || null,
    runtimeEnv: options.runtimeEnv === undefined ? realConfig.envId : options.runtimeEnv,
    now: options.now || (() => 1700000000000) });
  return { main, cloud, db, state, cfg };
}

function snapshotOf(object, patch = {}) {
  return async () => ({
    facts: { bytes: object.bytes, contentType: object.contentType,
      durationSeconds: object.durationSeconds, mediaType: object.mediaType,
      version: object.version, ...(patch.facts || {}) },
    contentBytes: patch.contentBytes === undefined ? object.content : patch.contentBytes
  });
}
const objectOf = id => realManifest.objects.find(item => item.id === id);
// 等长但内容不同：用于区分「长度错配」与「真实内容变化」两条反例。
const sameLengthChange = object => Buffer.alloc(object.bytes, 0x7a);

// ============ 本地实测：默认关闭与保护边界 ============

test('默认关闭：真实导出入口与 createHandler 均零请求，生产保护未改', async () => {
  assert.equal(realConfig.enabled, false);
  const result = await fnModule.main(ev('authorizeRead', LEGAL_READ));
  assert.equal(result.code, 'ENTRY_DISABLED');
  const { main, state } = makeHandler({ cfg: realConfig });
  assert.equal((await main(ev('authorizeRead', LEGAL_READ))).code, 'ENTRY_DISABLED');
  assert.equal(state.tempUrls.length, 0);
  const media = fs.readFileSync(path.join(PROJECT,
    'miniapp/cloudfunctions/memberAccess/site-media-service.js'), 'utf8');
  for (const key of ['objectExists', 'ownerVerified', 'bytes', 'contentType', 'duration',
    'objectVersion', 'contentHash', 'overwriteGuard', 'sourceProvenance']) {
    assert.ok(new RegExp(`${key}:\\s*false`).test(media), `${key} 不得置 true`);
  }
  assert.ok(media.includes('site-records/'));
  for (const name of ['site-record-proof', 'schedule-entry-proof']) {
    assert.ok(fs.readFileSync(path.join(PROJECT,
      `miniapp/miniprogram/config/${name}.js`), 'utf8').includes('enabled: false'));
  }
});

// ============ R1 本地实测：固定清单绑定项目/对象/允许动作，成员关系联合核验 ============

test('R1 合法对照：A 成员读取 A 项目已核验对象，fileID 只取清单', async () => {
  const { main, state } = makeHandler({ openid: A });
  const result = await main(ev('authorizeRead', LEGAL_READ));
  assert.equal(result.ok, true);
  assert.equal(result.projectId, PA);
  assert.equal(result.objectId, LEGAL_READ);
  assert.ok(result.url.startsWith('https://synthetic-private.local/'));
  assert.equal(state.tempUrls[0], objectOf(LEGAL_READ).fileID);
});

test('R1 四组反例：跨项目、未验证对象、自报布尔/新路径、移出成员均零换链', async () => {
  // 1) A 成员请求 B 对象，自报 projectId=A 不改变对象归属。
  const cross = makeHandler({ openid: A });
  assert.equal((await cross.main(ev('authorizeRead', 'photo-b-1',
    { projectId: PA, readBeforePublish: true }))).ok, false);
  assert.equal(cross.state.tempUrls.length, 0);
  // 2) 未验证对象：自报 true 与任意 fileID 都不打开门槛。
  const unverified = makeHandler({ openid: A });
  assert.equal((await unverified.main(ev('authorizeRead', 'final-unverified',
    { readBeforePublish: true, fileID: 'cloud://anything/new.jpg' }))).ok, false);
  assert.equal(unverified.state.tempUrls.length, 0);
  // 3) 任意新路径（无清单项）即使自报 true 也拒绝。
  const unknown = makeHandler({ openid: A });
  assert.equal((await unknown.main(ev('authorizeRead', 'never-verified',
    { readBeforePublish: true }))).code, 'OBJECT_NOT_APPROVED');
  assert.equal(unknown.state.tempUrls.length, 0);
  // 4) 成员移出后，合法 A 对象也拒绝。
  const left = makeHandler({ openid: A, memberStatus: 'left' });
  assert.equal((await left.main(ev('authorizeRead', LEGAL_READ))).code, 'NO_ACCESS');
  assert.equal(left.state.tempUrls.length, 0);
  // 5) 自报 OPENID 不改变可信身份；B 参与人不得读 A 对象。
  const spoof = makeHandler({ openid: B });
  assert.equal((await spoof.main(ev('authorizeRead', LEGAL_READ, { openid: A }))).ok, false);
  assert.equal(spoof.state.tempUrls.length, 0);
  // B 参与人读 B 对象：合法对照。
  const bOk = makeHandler({ openid: B });
  assert.equal((await bOk.main(ev('authorizeRead', 'photo-b-1'))).ok, true);
});

test('R1 动作与成员复核覆盖全部动作，不只 authorizeRead', async () => {
  const left = makeHandler({ openid: A, memberStatus: 'left' });
  for (const action of realConfig.allowedActions) {
    assert.equal((await left.main(ev(action, LEGAL_TEMP))).code, 'NO_ACCESS', action);
  }
  const wrongAction = makeHandler({ openid: A });
  assert.equal((await wrongAction.main(ev('authorizeRead', 'photo-a-2'))).code,
    'OBJECT_NOT_APPROVED', '清单对象不含该动作');
  assert.equal((await wrongAction.main(ev('deleteObject', LEGAL_TEMP))).code, 'ACTION_DENIED');
  const issued = await makeHandler({ openid: A }).main(ev('issueTempUpload', LEGAL_TEMP));
  assert.equal(issued.ok, true);
  assert.equal(issued.cloudPath, objectOf(LEGAL_TEMP).cloudPath, '路径只取清单');
  assert.equal(issued.projectId, PA, '项目只取清单');
});

// ============ R2 本地实测：预算口径、失败记账、固定清单上限 ============

test('R2 真实导出入口连续调用：不伪称代码强制跨调用累计，交执行页人工记账', async () => {
  const real = loadRealExport();
  let accepted = 0;
  for (let i = 0; i < 31; i++) {
    const result = await real.exports.main(ev('issueTempUpload', LEGAL_TEMP));
    if (result.ok) accepted += 1;
  }
  assert.equal(accepted, 31, '云函数入口不能阻止平台对到达请求计费，也不跨调用累计');
  assert.equal(real.cfg.controlledExecutionCallLimit, 30);
  const source = fs.readFileSync(FN, 'utf8');
  assert.ok(!source.includes('checkCallBudget'), '不得再声称内存计数是批次硬上限');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('受控执行页'), '预算口径须明确交给执行页人工控制');
  assert.ok(real.state.init && real.state.init.env === realConfig.envId, '显式目标环境初始化');
});

test('R2 失败与并发记账：存储请求在 await 前预占、失败照计、缺方法不计', async () => {
  const bad = makeHandler({ snapshotReader: snapshotOf(objectOf(LEGAL_TEMP),
    { contentBytes: sameLengthChange(objectOf(LEGAL_TEMP)) }) });
  const failed = await bad.main(ev('verifyMedia', LEGAL_TEMP));
  assert.equal(failed.code, 'CONTENT_CHANGED');
  assert.equal(failed.storageAttempts, 1, '真实快照调用失败也照计');
  assert.equal(failed.databaseAttempts, 4, '四次数据库读取如实计数');
  const missing = makeHandler({ snapshotReader: null });
  const blocked = await missing.main(ev('verifyMedia', LEGAL_TEMP));
  assert.equal(blocked.code, 'STEP_NOT_IMPLEMENTED');
  assert.equal(blocked.storageAttempts, 0, '缺官方方法不计存储请求');
  assert.equal(blocked.databaseAttempts, 4);
  // 并发：两次真实处理函数调用各自在 await 前预占。
  const concurrent = makeHandler({ snapshotReader: snapshotOf(objectOf(LEGAL_TEMP)) });
  const results = await Promise.all([
    concurrent.main(ev('verifyMedia', LEGAL_TEMP)),
    concurrent.main(ev('verifyMedia', LEGAL_TEMP))
  ]);
  assert.deepEqual(results.map(row => row.storageAttempts), [1, 1]);
  // 单次调用内存储预算上限（真实策略函数）。
  const attempt = { storageAttempts: 0 };
  assert.equal(realPolicy.reserveStorageAttempt(attempt, enabledCfg).ok, true);
  assert.equal(realPolicy.reserveStorageAttempt(attempt, enabledCfg).ok, true);
  assert.equal(realPolicy.reserveStorageAttempt(attempt, enabledCfg).code,
    'STORAGE_ATTEMPT_BUDGET_EXCEEDED');
});

test('R2 固定清单限制素材数量与大小，超量清单在动作前拒绝', () => {
  const okCheck = realPolicy.checkManifest(realManifest, realConfig);
  assert.equal(okCheck.ok, true);
  assert.ok(okCheck.count <= realConfig.maxObjects);
  assert.ok(okCheck.totalBytes <= realConfig.maxTotalBytes);
  const mutate = patch => ({ ...realManifest, objects: realManifest.objects.map(patch) });
  const many = { ...realManifest, objects: Array.from({ length: 13 },
    (_, i) => ({ ...objectOf(LEGAL_TEMP), id: `x-${i}` })) };
  assert.equal(realPolicy.checkManifest(many, realConfig).code, 'MANIFEST_INVALID');
  assert.equal(realPolicy.checkManifest(mutate(o => ({ ...o, bytes: realConfig.maxFileBytes + 1,
    content: Buffer.alloc(realConfig.maxFileBytes + 1) })), realConfig).code, 'ASSET_TOO_LARGE');
  assert.equal(realPolicy.checkManifest(mutate(o => ({ ...o, durationSeconds: 61 })),
    realConfig).code, 'MEDIA_TOO_LONG');
  assert.equal(realPolicy.checkManifest(mutate(o => ({ ...o, allowedActions: ['deleteObject'] })),
    realConfig).code, 'MANIFEST_INVALID');
  assert.equal(realPolicy.checkManifest(mutate(o => ({ ...o, digest: 'not-the-content' })),
    realConfig).code, 'MANIFEST_INVALID');
});

// ============ R3 本地实测：真实 Buffer 长度、摘要与同源快照 ============

test('R3 合法对照：同源快照与清单冻结摘要一致才通过', async () => {
  const { main } = makeHandler({ snapshotReader: snapshotOf(objectOf(LEGAL_TEMP)) });
  const result = await main(ev('verifyMedia', LEGAL_TEMP));
  assert.equal(result.ok, true);
  assert.equal(result.digest, objectOf(LEGAL_TEMP).digest);
  assert.equal(result.bytes, objectOf(LEGAL_TEMP).bytes);
  assert.equal(result.storageAttempts, 1);
  assert.equal(result.databaseAttempts, 4);
});

test('R3 反例：1 字节 Buffer 错配、调用方替换摘要、读间变化、缺字段、超量', async () => {
  const cases = [
    [{ contentBytes: Buffer.from('a') }, 'CONTENT_LENGTH_MISMATCH'],
    [{ contentBytes: sameLengthChange(objectOf(LEGAL_TEMP)) }, 'CONTENT_CHANGED'],
    [{ facts: { version: 'synthetic-v2' } }, 'OBJECT_VERSION_CHANGED'],
    [{ facts: { bytes: undefined } }, 'MEDIA_FACTS_UNAVAILABLE'],
    [{ facts: { version: undefined } }, 'MEDIA_FACTS_UNAVAILABLE'],
    [{ facts: { contentType: 'application/octet-stream' } }, 'CONTENT_TYPE_NOT_ALLOWED'],
    [{ facts: { bytes: realConfig.maxFileBytes + 1 } }, 'ASSET_TOO_LARGE']
  ];
  for (const [patch, expected] of cases) {
    const { main } = makeHandler({ snapshotReader: snapshotOf(objectOf(LEGAL_TEMP), patch) });
    const result = await main(ev('verifyMedia', LEGAL_TEMP,
      { acceptedDigest: 'synthetic-caller-supplied', declared: { bytes: 1 } }));
    assert.equal(result.code, expected, JSON.stringify(patch));
    assert.equal(result.storageAttempts, 1, '真实快照调用失败照计');
    assert.equal(result.databaseAttempts, 4);
  }
  // 调用方自报摘要不能让「内容变化」变成通过；同一真实处理函数两次调用。
  const { main } = makeHandler({ snapshotReader: snapshotOf(objectOf(LEGAL_TEMP)) });
  const ok = await main(ev('verifyMedia', LEGAL_TEMP, { acceptedDigest: objectOf(LEGAL_TEMP).digest }));
  assert.equal(ok.ok, true);
  const changedContent = sameLengthChange(objectOf(LEGAL_TEMP));
  const changed = makeHandler({ snapshotReader: snapshotOf(objectOf(LEGAL_TEMP),
    { contentBytes: changedContent }) });
  assert.equal((await changed.main(ev('verifyMedia', LEGAL_TEMP,
    { acceptedDigest: realPolicy.digestOf(changedContent) }))).code, 'CONTENT_CHANGED');
  // 真实策略函数直接覆盖 61 秒上限。
  assert.equal(realPolicy.verifySnapshot({ facts: { bytes: 3600, contentType: 'video/mp4',
    durationSeconds: 61, mediaType: 'video', version: 'synthetic-v1' },
    contentBytes: Buffer.alloc(3600), expected: objectOf('video-a-1') }, realConfig).code,
    'MEDIA_TOO_LONG');
});

test('R3 官方能力缺失：真实导出入口标 G2 未实现，零快照读取', async () => {
  const real = loadRealExport();
  const result = await real.exports.main(ev('verifyMedia', LEGAL_TEMP));
  assert.equal(result.code, 'STEP_NOT_IMPLEMENTED');
  assert.equal(result.storageAttempts, 0, '缺方法不虚增存储尝试');
  assert.equal(result.databaseAttempts, 4);
  const fnSource = fs.readFileSync(FN, 'utf8');
  assert.ok(!fnSource.includes('headObject'), '不得留看似可用的占位执行路线');
  assert.ok(!fnSource.includes('downloadFile'));
});

// ============ R4 本地实测 + 源码观察：真实模块解析、环境绑定、参数链路 ============

test('R4 真实模块解析：函数包与小程序包各自自包含，均不跨根引用', () => {
  const fnRequire = createRequire(FN);
  for (const name of ['./config.js', './policy.js', './manifest.js', './package.json']) {
    const resolved = fnRequire.resolve(name);
    assert.equal(path.dirname(resolved), FN_DIR, `${name} 必须在函数包内`);
  }
  const pageRequire = createRequire(PAGE);
  const resolvedConfig = pageRequire.resolve('../../config.js');
  assert.equal(resolvedConfig, path.join(ROOT, 'miniprogram/config.js'));
  assert.ok(resolvedConfig.startsWith(path.join(ROOT, 'miniprogram') + path.sep));
  assert.equal(require(resolvedConfig).enabled, false);
  const appJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'miniprogram/app.json'), 'utf8'));
  assert.deepEqual(appJson.pages, ['pages/storage-check/index']);
  const projectConfig = JSON.parse(fs.readFileSync(path.join(ROOT,
    'miniprogram/project.config.json'), 'utf8'));
  assert.equal(projectConfig.appid, realConfig.appId);
  const productionApp = JSON.parse(fs.readFileSync(path.join(PROJECT,
    'miniapp/miniprogram/app.json'), 'utf8'));
  assert.equal(productionApp.pages.some(route => route.includes('storage-check')), false);
  for (const rel of ['cloudfunctions/storageCheck/index.js', 'cloudfunctions/storageCheck/policy.js',
    'cloudfunctions/storageCheck/manifest.js', 'miniprogram/config.js',
    'miniprogram/pages/storage-check/index.js']) {
    assert.doesNotThrow(() => new vm.Script(fs.readFileSync(path.join(ROOT, rel), 'utf8'),
      { filename: rel }), `${rel} 语法`);
  }
  const wxml = fs.readFileSync(path.join(ROOT, 'miniprogram/pages/storage-check/index.wxml'), 'utf8');
  const stack = [];
  const VOID = new Set(['image', 'input', 'icon', 'progress', 'slider', 'switch', 'import', 'include', 'wxs']);
  const masked = wxml.replace(/<!--[\s\S]*?-->/g, '').replace(/\{\{[^}]*\}\}/g, m => ' '.repeat(m.length));
  const re = /<\/?([a-zA-Z][\w-]*)([^>]*?)(\/?)>/g;
  let m;
  while ((m = re.exec(masked)) !== null) {
    if (m[0].startsWith('</')) assert.equal(stack.pop(), m[1]);
    else if (!m[3] && !VOID.has(m[1])) stack.push(m[1]);
  }
  assert.equal(stack.length, 0);
});

test('R4 可信环境绑定：错误/缺失运行环境拒绝，客户端 envVersion 不作服务端凭据', async () => {
  const wrongRuntime = loadRealExport({ runtimeEnv: 'synthetic-other-env' });
  assert.equal((await wrongRuntime.exports.main(ev('issueTempUpload', LEGAL_TEMP))).code,
    'ENV_MISMATCH');
  const wrongWxEnv = loadRealExport({ wxEnv: 'synthetic-other-env' });
  assert.equal((await wrongWxEnv.exports.main(ev('issueTempUpload', LEGAL_TEMP))).code,
    'ENV_MISMATCH');
  const noEnv = loadRealExport({ runtimeEnv: '', wxEnv: '' });
  assert.equal((await noEnv.exports.main(ev('issueTempUpload', LEGAL_TEMP))).code,
    'ENV_UNVERIFIED');
  const good = loadRealExport({ runtimeEnv: realConfig.envId, wxEnv: realConfig.envId });
  assert.equal((await good.exports.main(ev('issueTempUpload', LEGAL_TEMP,
    { envVersion: 'release' }))).ok, true, '客户端版本声明不参与服务端授权');
  assert.equal(good.state.init.env, realConfig.envId);
});

test('R4 页面参数链路：真实 require 解析、默认关闭零请求、启用态显式环境与清单参数', async () => {
  const pageRequire = createRequire(PAGE);
  function loadPage(cfg) {
    let definition;
    const calls = [];
    const wx = {
      getAccountInfoSync: () => ({ miniProgram: { appId: cfg.appId, envVersion: 'develop' } }),
      cloud: {
        init: args => calls.push({ type: 'init', args }),
        callFunction: opts => { calls.push({ type: 'call', data: opts.data, config: opts.config });
          opts.success({ result: { ok: true, action: 'issueTempUpload',
            objectId: 'photo-a-1', cloudPath: 'temp/site-storage-check/20261105/photo-a-1.jpg' } }); },
        uploadFile: opts => { calls.push({ type: 'upload', cloudPath: opts.cloudPath,
          filePath: opts.filePath }); opts.success({ fileID: 'synthetic-returned' }); }
      },
      chooseMedia: opts => opts.success({ tempFiles: [{ tempFilePath: 'wxfile://synthetic',
        size: 1800, fileType: 'image', duration: 0 }] })
    };
    const sandbox = { Page: value => { definition = value; }, wx,
      require: name => name === '../../config.js' ? cfg : pageRequire(name) };
    vm.runInNewContext(fs.readFileSync(PAGE, 'utf8'), sandbox, { filename: PAGE });
    const page = { ...definition, data: { ...definition.data },
      setData(values) { Object.assign(this.data, values); } };
    return { page, calls };
  }
  const closed = loadPage(clientConfig);
  closed.page.onLoad();
  assert.equal(closed.page.data.enabled, false);
  assert.equal(closed.calls.length, 0, '默认关闭零请求');
  const enabled = loadPage({ ...clientConfig, enabled: true });
  enabled.page.onLoad();
  assert.equal(enabled.page.data.enabled, true);
  assert.equal(enabled.calls[0].type, 'init');
  assert.equal(enabled.calls[0].args.env, clientConfig.envId, '显式目标环境');
  enabled.page.chooseAssets();
  await enabled.page.uploadTemp();
  const call = enabled.calls.find(row => row.type === 'call');
  assert.equal(call.data.objectId, 'photo-a-1');
  assert.equal(call.data.action, 'issueTempUpload');
  assert.equal(call.config.env, clientConfig.envId);
  for (const key of ['fileID', 'declared', 'acceptedDigest', 'readBeforePublish',
    'projectId', 'cloudPath', 'bytes']) {
    assert.equal(call.data[key], undefined, `页面不得自报 ${key}`);
  }
  const upload = enabled.calls.find(row => row.type === 'upload');
  assert.equal(upload.cloudPath, 'temp/site-storage-check/20261105/photo-a-1.jpg');
  assert.equal(upload.filePath, 'wxfile://synthetic', 'tempFilePath 链路保留');
  const actions = enabled.page.data.actions;
  assert.equal(actions.find(item => item.key === 'verifyMedia').enabled, false);
  assert.ok(enabled.page.data.steps.G2.includes('未实现'));
  assert.ok(enabled.page.data.steps.G3.includes('未实现'));
});

// ============ 源码观察：有限模型、凭证保护与平台未验证分列 ============

test('源码观察：候选规则等价替身降为有限模型，响应不回显凭证，测试无自写业务算法', () => {
  assert.equal(rule.limitedModelNote !== undefined, true,
    '候选规则须明确有限模型，不代表实际规则全语义');
  assert.ok(rule.unverified.some(item => item.includes('首次') || item.includes('平台')));
  const safe = realPolicy.safeResponse({ ok: true, digest: 'abc', secretKey: 'synthetic-x',
    sessionToken: 'synthetic-y', headers: { z: 1 }, event: { a: 1 }, env: { b: 2 } });
  assert.deepEqual(safe, { ok: true, digest: 'abc' });
  const testSource = fs.readFileSync(__filename, 'utf8');
  const bannedModel = 'function client' + 'RuleAllows';
  const bannedCommit = 'function ' + 'commit(';
  assert.ok(!testSource.includes(bannedModel), '不得在测试中实现规则等价业务算法');
  assert.ok(!testSource.includes(bannedCommit), '不得在测试中实现幂等业务算法');
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('平台未验证'));
  assert.ok(readme.includes('本地实测'));
  assert.ok(!/manageFunctions|tcb fn deploy|cloud functions deploy/.test(readme));
});

// ============ S2 本地实测：真实 handler 与实际替身调用记录对照 ============

function makeCountingHandler(options = {}) {
  const counts = { db: 0, storage: 0 };
  const baseDb = makeDb(options);
  const db = { collection: name => {
    const collection = baseDb.collection(name);
    const counted = inner => ({ get: async () => {
      counts.db += 1;
      if (options.failDbAt === counts.db) throw new Error('synthetic-db-failure');
      return inner.get();
    } });
    return { where: query => counted(collection.where(query)),
      doc: id => counted(collection.doc(id)) };
  } };
  const { cloud } = makeCloud(options);
  if (typeof cloud.getTempFileURL === 'function') {
    const original = cloud.getTempFileURL;
    cloud.getTempFileURL = async args => {
      counts.storage += 1;
      if (options.throwStorage) throw new Error('synthetic-storage-failure');
      return original(args);
    };
  }
  const cfg = options.cfg || enabledCfg;
  const main = fnModule.createHandler({ cfg, cloud, db, objects: realManifest,
    snapshotReader: options.snapshotReader || null,
    runtimeEnv: realConfig.envId, now: () => 1700000000000 });
  return { main, counts, cfg };
}

test('S2 正常换链：4 次数据库 + 1 次存储，响应计数与实际调用一致', async () => {
  const { main, counts } = makeCountingHandler();
  const result = await main(ev('authorizeRead', LEGAL_READ));
  assert.equal(result.ok, true);
  assert.equal(counts.db, 4);
  assert.equal(counts.storage, 1);
  assert.equal(result.databaseAttempts, 4);
  assert.equal(result.storageAttempts, 1);
});

test('S2 缺快照方法：4 次数据库 + 0 次存储，不虚增计数', async () => {
  const { main, counts } = makeCountingHandler();
  const result = await main(ev('verifyMedia', LEGAL_TEMP));
  assert.equal(result.code, 'STEP_NOT_IMPLEMENTED');
  assert.equal(counts.db, 4);
  assert.equal(counts.storage, 0);
  assert.equal(result.databaseAttempts, 4);
  assert.equal(result.storageAttempts, 0);
});

test('S2 真实抛错/拒绝照计、缺存储方法不计、中途 DB 失败只计实际尝试', async () => {
  const thrown = makeCountingHandler({ throwStorage: true });
  const failed = await thrown.main(ev('authorizeRead', LEGAL_READ));
  assert.equal(failed.code, 'TEMP_URL_UNAVAILABLE');
  assert.equal(thrown.counts.storage, 1, '真实抛错照计');
  assert.equal(failed.storageAttempts, 1);
  const noMethod = makeCountingHandler({ noTempUrl: true });
  const missing = await noMethod.main(ev('authorizeRead', LEGAL_READ));
  assert.equal(missing.code, 'SDK_METHOD_MISSING');
  assert.equal(noMethod.counts.storage, 0);
  assert.equal(missing.storageAttempts, 0);
  const brokenDb = makeCountingHandler({ failDbAt: 2 });
  const stopped = await brokenDb.main(ev('authorizeRead', LEGAL_READ));
  assert.equal(stopped.code, 'MEMBER_LOOKUP_FAILED');
  assert.equal(brokenDb.counts.db, 2, '第 2 次读取失败后不再发起后续读取');
  assert.equal(brokenDb.counts.storage, 0);
  assert.equal(stopped.databaseAttempts, 2);
  assert.equal(stopped.storageAttempts, 0);
});

test('S2 存储预算用尽：方法存在但新增存储调用 0，响应如实拒绝', async () => {
  const { main, counts } = makeCountingHandler({
    cfg: { ...enabledCfg, maxStorageAttemptsPerInvocation: 0 } });
  const result = await main(ev('authorizeRead', LEGAL_READ));
  assert.equal(result.code, 'STORAGE_ATTEMPT_BUDGET_EXCEEDED');
  assert.equal(counts.storage, 0);
  assert.equal(counts.db, 4);
  assert.equal(result.storageAttempts, 0);
  assert.equal(result.databaseAttempts, 4);
});

// ============ S1 本地实测：真实页面方法与会话上限/生命周期/失败停止 ============

function loadS1Page(options = {}) {
  let definition;
  let held = null;
  const facts = { calls: 0, uploads: 0, paths: [], filePaths: [], objectIds: [] };
  const wx = {
    getAccountInfoSync: () => ({ miniProgram: { appId: clientConfig.appId, envVersion: 'develop' } }),
    cloud: {
      init() {},
      callFunction(opts) {
        facts.calls += 1;
        facts.objectIds.push(opts.data.objectId);
        const done = () => opts.success({ result: { ok: true, action: 'issueTempUpload',
          objectId: opts.data.objectId,
          cloudPath: `temp/site-storage-check/20261105/${opts.data.objectId}.jpg` } });
        if (options.pending) held = done;
        else done();
      },
      uploadFile(opts) {
        facts.uploads += 1;
        facts.paths.push(opts.cloudPath);
        facts.filePaths.push(opts.filePath);
        if (options.failUpload) opts.fail({ errMsg: 'synthetic-timeout' });
        else opts.success({ fileID: 'synthetic-returned-file' });
      }
    },
    chooseMedia: opts => opts.success({ tempFiles: [{ tempFilePath: 'wxfile://synthetic',
      size: 1800, fileType: 'image', duration: 0 }] })
  };
  const pageRequire = createRequire(PAGE);
  const cfg = options.clientCfg || { ...clientConfig, enabled: true };
  const sandbox = { Page: value => { definition = value; }, wx,
    require: name => name === '../../config.js' ? cfg : pageRequire(name) };
  vm.runInNewContext(fs.readFileSync(PAGE, 'utf8'), sandbox, { filename: PAGE });
  const page = { ...definition, data: JSON.parse(JSON.stringify(definition.data)),
    setData(values) { Object.assign(this.data, values); } };
  page.onLoad();
  page.data.assets = [{ tempFilePath: 'wxfile://synthetic-a', bytes: 1800,
    mediaType: 'image', durationSeconds: 0 }];
  return { page, facts, release: () => held && held() };
}

const actionEvent = action => ({ currentTarget: { dataset: { action } } });

test('S1 满 5 次零发送：上传入口与动作入口共用会话上限', async () => {
  const full = loadS1Page();
  full.page.data.actionsUsed = 5;
  await full.page.uploadTemp();
  assert.equal(full.facts.calls, 0);
  assert.equal(full.facts.uploads, 0);
  assert.equal(full.page.data.actionsUsed, 5);
  const used = loadS1Page();
  for (let i = 0; i < 5; i++) await used.page.onAction(actionEvent('issueTempUpload'));
  assert.equal(used.facts.calls, 5);
  assert.equal(used.page.data.actionsUsed, 5);
  await used.page.uploadTemp();
  assert.equal(used.facts.calls, 5, '动作入口用满后上传零发送');
  assert.equal(used.facts.uploads, 0);
});

test('S1 上传超时后再点零重发：同路径失败/未知后停住', async () => {
  const { page, facts } = loadS1Page({ failUpload: true });
  await page.uploadTemp();
  assert.equal(facts.uploads, 1);
  assert.equal(page.data.uploadBlocked, true);
  assert.match(page.data.resultText, /停止同路径重发/);
  await page.uploadTemp();
  assert.equal(facts.uploads, 1);
  assert.equal(facts.calls, 1, '零函数重发');
  assert.equal(page.data.actionsUsed, 1);
});

test('S1 取路径挂起 → 离页 → 晚回零上传；选择/素材变化不串用', async () => {
  const late = loadS1Page({ pending: true });
  const task = late.page.uploadTemp();
  late.page.onUnload();
  late.release();
  await task;
  assert.equal(late.facts.uploads, 0, '离页晚回不得继续上传');
  assert.equal(late.facts.calls, 1);
  const changedObject = loadS1Page({ pending: true });
  const task2 = changedObject.page.uploadTemp();
  changedObject.page.data.selectedObjectId = 'photo-a-2';
  changedObject.release();
  await task2;
  assert.equal(changedObject.facts.uploads, 0, '对象变化不串用');
  const changedAsset = loadS1Page({ pending: true });
  const task3 = changedAsset.page.uploadTemp();
  changedAsset.page.data.assets = [{ tempFilePath: 'wxfile://synthetic-b', bytes: 1800,
    mediaType: 'image', durationSeconds: 0 }];
  changedAsset.release();
  await task3;
  assert.equal(changedAsset.facts.uploads, 0, '素材变化不串用');
  assert.equal(changedAsset.facts.filePaths.length, 0);
});

test('S1 合法单次成功：一次上传、对象/素材对应、成功回调如实显示实际返回', async () => {
  const { page, facts } = loadS1Page();
  await page.uploadTemp();
  assert.equal(facts.calls, 1);
  assert.equal(facts.uploads, 1);
  assert.equal(facts.objectIds[0], 'photo-a-1');
  assert.equal(facts.paths[0], 'temp/site-storage-check/20261105/photo-a-1.jpg');
  assert.equal(facts.filePaths[0], 'wxfile://synthetic-a', '冻结素材路径');
  assert.equal(page.data.actionsUsed, 1);
  assert.equal(page.data.uploadBlocked, false);
  assert.ok(page.data.resultText.includes('synthetic-returned-file'), '如实显示实际返回');
  assert.ok(!page.data.resultText.includes('本地未执行'), '不得仍称本地未执行');
  assert.equal(page.data.lastUpload.objectId, 'photo-a-1');
  assert.equal(page.data.lastUpload.cloudPath, facts.paths[0]);
  assert.equal(page.data.lastUpload.returnedFileID, 'synthetic-returned-file');
});

test('S1 源码观察：WXML 上传按钮同闸门，人工总预算与本地节流分层明确', () => {
  const wxml = fs.readFileSync(path.join(ROOT,
    'miniprogram/pages/storage-check/index.wxml'), 'utf8');
  assert.ok(wxml.includes('actionsUsed >= maxActionsPerPageSession'));
  assert.ok(wxml.includes('uploadBlocked'));
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.ok(readme.includes('本地节流'));
  assert.ok(readme.includes('人工记账'));
  assert.ok(readme.includes('受控执行页'));
});
