// 施工安排 MVP「普通预览＋页面停写」成组验收（本地合成）。
// 真实 Page 事件 → 真实 schedule-client / 限定调用 → 现有 memberAccess service
// → 内存数据库；项目、账号、编号全部虚构，不部署、不调用云端、不写真实库。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createService, APPID } = require('../cloudfunctions/memberAccess/service');

const TARGET_ENV = 'cloud1-d8gcq5ag39d847723';
const PENDING_KEY = 'schedule.pending.v1';
const CANCEL_ATTEMPT_KEY = 'schedule.mvp-cancel-check.v1';
const STOP_ATTEMPT_KEY = 'schedule.mvp-stop-check.v1';
const MAIN_NAME = '虚构测试 · 施工安排闭环 A';
const CONTROL_NAME = '虚构测试 · 施工安排闭环 B';
const clone = value => JSON.parse(JSON.stringify(value));

// 与既有 e2e 相同的内存数据库（本地实现，非云端 SDK）。
class MemoryDb {
  constructor(data = {}, inTransaction = false) {
    this.data = data; this.inTransaction = inTransaction;
    // 与真实 SDK 一致：db.command.set 为整字段赋值；普通对象补丁按点路径只写给出的子键。
    this.command = { set: value => ({ operator: 'set', operands: [JSON.parse(JSON.stringify(value))] }) };
  }
  collection(name) {
    if (!this.data[name]) this.data[name] = {};
    const values = this.data[name];
    const buildQuery = query => {
      let list = Object.values(values).filter(row =>
        Object.entries(query).every(([key, value]) => row[key] === value)).map(clone);
      let orderBy = []; let limit = 100; let skip = 0;
      const chain = {
        orderBy: (field, direction = 'asc') => { orderBy.push({ field, direction }); return chain; },
        limit: n => { limit = n; return chain; },
        skip: n => { skip = n; return chain; },
        get: async () => {
          if (orderBy.length) list.sort((a, b) => {
            for (const o of orderBy) {
              const va = a[o.field]; const vb = b[o.field];
              if (va === undefined && vb === undefined) continue;
              if (va === undefined) return o.direction === 'desc' ? 1 : -1;
              if (vb === undefined) return o.direction === 'desc' ? -1 : 1;
              if (va < vb) return o.direction === 'desc' ? 1 : -1;
              if (va > vb) return o.direction === 'desc' ? -1 : 1;
            }
            return 0;
          });
          return { data: list.slice(skip).slice(0, typeof limit === 'number' ? limit : undefined) };
        }
      };
      return chain;
    };
    return {
      doc: key => ({
        get: async () => ({ data: values[key] ? [clone(values[key])] : [] }),
        update: async ({ data }) => {
          if (!values[key]) throw new Error('missing document');
          const next = { ...values[key] };
          for (const [field, value] of Object.entries(data)) {
            const isSet = !!value && typeof value === 'object' && value.operator === 'set' &&
              Array.isArray(value.operands) && value.operands.length === 1;
            if (isSet) { next[field] = clone(value.operands[0]); continue; }
            if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
              if (!Object.keys(value).length) continue;
              next[field] = { ...(next[field] || {}), ...clone(value) };
              continue;
            }
            next[field] = clone(value);
          }
          values[key] = next;
          return { updated: 1 };
        },
        remove: async () => { delete values[key]; }
      }),
      where: query => buildQuery(query),
      add: async ({ data }) => { if (values[data._id]) throw new Error('duplicate document'); values[data._id] = clone(data); return { _id: data._id }; }
    };
  }
  async runTransaction(work) {
    const working = new MemoryDb(clone(this.data), true);
    const result = await work(working);
    this.data = working.data;
    return result;
  }
}

function resetModules() {
  for (const id of ['../miniprogram/utils/schedule-client', '../miniprogram/utils/schedule-session',
    '../miniprogram/utils/pending-request', '../miniprogram/config/schedule-entry-proof',
    '../miniprogram/config/schedule-mvp-check-proof', '../miniprogram/utils/schedule-mvp-check',
    '../miniprogram/utils/schedule-mvp-attempt', '../miniprogram/utils/env-gate']) {
    delete require.cache[require.resolve(id)];
  }
}

function installProof(ids) {
  const proofPath = require.resolve('../miniprogram/config/schedule-entry-proof');
  require.cache[proofPath] = { id: proofPath, filename: proofPath, loaded: true,
    exports: { enabled: true, appId: 'wxfb4db1615ac15531', envId: TARGET_ENV,
      allowedProjectIds: ids, allowedVersions: ['develop', 'trial'] } };
}

function checkConfig(ids, extra = {}) {
  return { enabled: true, appId: 'wxfb4db1615ac15531', envId: TARGET_ENV,
    allowedVersions: ['develop', 'trial'], batchId: 'synthetic-mvp-preview',
    projectNamePrefix: '虚构测试 · 施工安排闭环', mainProjectId: ids[0], controlProjectId: ids[1], ...extra };
}

function installCheckProof(cfg) {
  const proofPath = require.resolve('../miniprogram/config/schedule-mvp-check-proof');
  require.cache[proofPath] = { id: proofPath, filename: proofPath, loaded: true, exports: cfg };
}

function setup() {
  resetModules();
  const db = new MemoryDb();
  let counter = 0;
  let openid = 'openid-owner';
  const service = createService(db, {
    now: () => new Date('2026-09-24T02:00:00.000Z'),
    id: prefix => `${prefix}_${++counter}`,
    bindingNumber: (() => { let n = 1000000000; return () => String(++n); })(),
    inviteCode: (() => { let n = 0; return () => (++n).toString(16).toUpperCase().padStart(18, '0'); })()
  });
  const storage = new Map();
  const calls = [];
  const modals = [];
  const ui = [];
  let override = null;
  const callFunction = async args => {
    calls.push(args);
    if (override) return override(args, base);
    return base(args);
  };
  const base = async args => {
    const result = await service.execute(args.data, { APPID, OPENID: openid })
      .catch(error => ({ __rejected: true, error }));
    if (result && result.__rejected) {
      return { result: { ok: false, code: result.error && result.error.code ? result.error.code : 'SERVER_ERROR',
        message: result.error && result.error.message ? result.error.message : '失败' } };
    }
    return { result: { ok: true, ...result } };
  };
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'develop' } }),
    getStorageSync: key => (storage.has(key) ? storage.get(key) : ''),
    setStorageSync: (key, value) => { if (storage.get('__failWrite') === '1') throw new Error('storage failure'); storage.set(key, value); },
    removeStorageSync: key => { storage.delete(key); },
    showModal: args => { modals.push(args); },
    showToast: args => { ui.push({ type: 'toast', ...args }); },
    navigateBack: () => { ui.push({ type: 'navigateBack' }); },
    navigateTo: args => { ui.push({ type: 'navigate', ...args }); },
    setClipboardData: args => { ui.push({ type: 'clipboard', ...args }); },
    cloud: { callFunction }
  };
  const call = (who, action, body = {}) => { openid = who; return service.execute({ action, ...body }, { APPID, OPENID: openid }); };
  const setOpenid = who => {
    openid = who;
    try { require('../miniprogram/utils/schedule-session').clear(); } catch (error) { /* 尚未加载 */ }
  };
  return { db, service, calls, storage, modals, ui, call, setOpenid,
    setOverride: fn => { override = fn; },
    failWrites: () => { storage.set('__failWrite', '1'); },
    resumeWrites: () => { storage.delete('__failWrite'); } };
}

function loadModule(name) {
  const rel = name.replace(/^\.\.\/\.\.\//, '');
  return require(path.join(__dirname, '../miniprogram', rel));
}

function pageRequire(overrides = {}) {
  return name => {
    if (name.includes('store')) return { read: () => { throw new Error('business mode must not read local store'); } };
    if (name.includes('ui')) return {
      fail: error => { throw error; }, go: url => { global.wx.navigateTo({ url }); }, context: () => ({})
    };
    if (name.includes('schedule-client') && overrides.client) return overrides.client;
    if (name.includes('schedule-session') && overrides.session) return overrides.session;
    return loadModule(name);
  };
}

function makePage(pageFile, overrides = {}) {
  let definition;
  const ctx = {
    require: pageRequire(overrides),
    Page: value => { definition = value; },
    wx: global.wx,
    getApp: () => ({ globalData: { cloudReady: true } })
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../miniprogram/pages', pageFile), 'utf8'), ctx);
  return { ...definition, data: { ...definition.data }, setData(values) { Object.assign(this.data, values); } };
}

const wait = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));

async function seed(env) {
  const owner = await env.call('openid-owner', 'identify');
  await env.db.collection('app_admins').add({ data: { _id: 'primary', userId: owner.userId, status: 'active' } });
  const main = await env.call('openid-owner', 'createProject', { name: MAIN_NAME });
  const control = await env.call('openid-owner', 'createProject', { name: CONTROL_NAME });
  const managerNumberA = (await env.call('openid-manager', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-owner', 'assignManager', { projectId: main.projectId, bindingNumber: managerNumberA });
  const managerNumberB = (await env.call('openid-manager', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-owner', 'assignManager', { projectId: control.projectId, bindingNumber: managerNumberB });
  const invitation = await env.call('openid-manager', 'createInvitation', { projectId: main.projectId, role: '师傅', trades: ['水电'] });
  await env.call('openid-worker', 'applyInvitation', { invitationCode: invitation.invitationCode });
  const worker = await env.call('openid-worker', 'identify');
  const workerNumber = (await env.call('openid-worker', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-manager', 'approveInvitation', { projectId: main.projectId,
    invitationId: invitation.invitationId, applicantNumber: workerNumber });
  const manager = await env.call('openid-manager', 'identify');
  return { mainProjectId: main.projectId, controlProjectId: control.projectId,
    managerUserId: manager.userId, workerUserId: worker.userId };
}

const FORM = workerUserId => ({ stage: '水电隐蔽工程', trade: '水电', workerUserId,
  startDate: '2026-09-25', endDate: '2026-09-27', expectedDate: '2026-09-27',
  restDays: [], content: '虚构测试：本轮施工安排' });

// access 页面：项目快照来自真实 listMyProjects，避免手写期望结果。
async function accessPageFor(env, openid, projectId, cfg, identityOverride = null) {
  env.setOpenid(openid);
  const listed = await env.call(openid, 'listMyProjects');
  const project = listed.projects.find(item => item.id === projectId);
  const identified = await env.call(openid, 'identify');
  // identityOverride 仅用于合成「同尾号不同完整身份」：换完整 userId，不改显示尾号。
  const userId = identityOverride ? identityOverride.userId : identified.userId;
  const page = makePage('access/access.js');
  Object.assign(page.data, {
    identified: true, transactionReady: true,
    accountLabel: `本人账号 ${userId.slice(-6)}`,
    projects: listed.projects.map(item => ({ ...item, roleText: item.roles.join('、') })),
    selectedProject: project,
    isManager: !!project && project.roles.includes('管家')
  });
  // 可信完整身份只保存在页面内部状态，data 里只有尾号显示文案。
  page.mvpTrusted = { userId, envId: TARGET_ENV };
  page.refreshMvpVisibility();
  return page;
}

// 停写台账解析：兼容新版台账与旧版单条记录，供断言留痕保留/不覆盖。
function stopRecords(env) {
  const raw = env.storage.get(STOP_ATTEMPT_KEY);
  if (!raw) return [];
  const parsed = JSON.parse(raw);
  if (parsed && Array.isArray(parsed.records)) return parsed.records;
  if (parsed && parsed.schema === 'schedule-mvp-stop-attempt/1') return [parsed];
  return [];
}
function stopRecordFor(env, projectId) {
  return stopRecords(env).find(item => item.projectId === projectId);
}

async function confirm(env) {
  const modal = env.modals.pop();
  assert.ok(modal, '应弹出确认对话框');
  await modal.success({ confirm: true });
  await wait(20);
}

// ==================== A：管家停写 ====================

test('A 门槛：默认关闭/空目标/相同目标/错AppID/错版本均零发送', async () => {
  const env = setup();
  const ids = await seed(env);
  const variants = [
    checkConfig([ids.mainProjectId, ids.controlProjectId], { enabled: false }),
    checkConfig(['', ids.controlProjectId]),
    checkConfig([ids.mainProjectId, ids.mainProjectId]),
    checkConfig([ids.mainProjectId, ids.controlProjectId], { appId: 'wx_wrong' }),
    checkConfig([ids.mainProjectId, ids.controlProjectId], { envId: 'cloud1-wrong' }),
    checkConfig([ids.mainProjectId, ids.controlProjectId], { allowedVersions: ['release'] }),
    checkConfig([ids.mainProjectId, ids.controlProjectId], { projectNamePrefix: '真实项目' }),
    checkConfig([ids.mainProjectId, ids.controlProjectId], { batchId: '' })
  ];
  for (const cfg of variants) {
    resetModules(); installCheckProof(cfg); installProof([ids.mainProjectId]);
    const page = await accessPageFor(env, 'openid-manager', ids.mainProjectId, cfg);
    assert.equal(page.data.mvpCheckReady, false, JSON.stringify(cfg) + ' 停写入口不得可见');
    const before = env.calls.length;
    await page.stopScheduleWrite();
    assert.equal(env.calls.length - before, 0, '门槛不合时零发送');
  }
  // 真实配置保持关闭、B 不在常规允许列表。
  resetModules();
  const real = require('../miniprogram/config/schedule-mvp-check-proof');
  const normal = require('../miniprogram/config/schedule-entry-proof');
  assert.equal(real.enabled, false);
  assert.equal(real.mainProjectId, '');
  assert.equal(real.controlProjectId, '');
  assert.equal(normal.enabled, false);
  assert.deepEqual(normal.allowedProjectIds, []);
});

test('A 管家 maintenance 仅一次调用并被服务端真实写入；非管家零发送且服务端 NO_ACCESS', async () => {
  const env = setup();
  const ids = await seed(env);
  resetModules(); installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId])); installProof([ids.mainProjectId]);

  // 非管家：页面不可见、零发送；直接调服务端也必须真实拒绝。
  const workerPage = await accessPageFor(env, 'openid-worker', ids.mainProjectId);
  assert.equal(workerPage.data.mvpCheckReady, false);
  const beforeWorker = env.calls.length;
  await workerPage.stopScheduleWrite();
  assert.equal(env.calls.length - beforeWorker, 0);
  await assert.rejects(
    env.call('openid-worker', 'setScheduleWriteMode', { projectId: ids.mainProjectId, mode: 'maintenance' }),
    error => error && error.code === 'NO_ACCESS'
  );
  assert.equal(env.db.data.projects[ids.mainProjectId].scheduleWriteMode, 'ready');

  // 管家：确认前显示项目名与 ID；确认后恰一次调用，DB 状态真实变化。
  const page = await accessPageFor(env, 'openid-manager', ids.controlProjectId);
  assert.equal(page.data.mvpCheckReady, true);
  const epochBefore = env.db.data.projects[ids.controlProjectId].scheduleEpoch;
  const before = env.calls.length;
  await page.stopScheduleWrite();
  assert.equal(env.calls.length - before, 0, '确认前零发送');
  const modal = env.modals.pop();
  assert.match(modal.content, /不能恢复可写/);
  assert.ok(modal.content.includes(CONTROL_NAME) && modal.content.includes(ids.controlProjectId));
  await modal.success({ confirm: true });
  await wait(30);
  const sent = env.calls.slice(before).filter(row => row.data.action === 'setScheduleWriteMode');
  assert.equal(sent.length, 1, '只发送一次停写请求');
  assert.equal(sent[0].data.action, 'setScheduleWriteMode');
  assert.equal(sent[0].data.projectId, ids.controlProjectId);
  assert.equal(sent[0].data.mode, 'maintenance');
  assert.equal(Object.keys(sent[0].data).length, 3, '不得夹带其它动作或目标');
  assert.equal(sent[0].config.env, TARGET_ENV);
  assert.equal(env.db.data.projects[ids.controlProjectId].scheduleWriteMode, 'maintenance');
  assert.equal(env.db.data.projects[ids.controlProjectId].scheduleEpoch, epochBefore + 1);
  assert.equal(page.data.mvpStopSummary, '服务端已返回停写，待管理端核对');
  assert.equal(stopRecordFor(env, ids.controlProjectId).outcome, 'returned');
  // 再次点击：不重发、不自动重试；ready 无入口。
  await page.stopScheduleWrite();
  assert.equal(env.calls.filter(row => row.data.action === 'setScheduleWriteMode').length, 1);
  const source = fs.readFileSync(path.join(__dirname, '../miniprogram/pages/access/access.js'), 'utf8');
  assert.ok(!source.includes("mode: 'ready'"), '不得提供 ready 恢复');
  // getScheduleContext 不暴露维护状态，不用它伪证停写。
  const ctx = await env.call('openid-manager', 'getScheduleContext', { projectId: ids.controlProjectId });
  assert.equal(Object.prototype.hasOwnProperty.call(ctx, 'scheduleWriteMode'), false);
});

test('A 确认取消/换项目/错目标/缺字段/网络/身份变化：零发送或「未确认」，不自动重试', async () => {
  const scenarios = ['cancel', 'switch', 'wrongTarget', 'missingField', 'network', 'identity'];
  for (const scenario of scenarios) {
    const one = setup();
    const seeded = await seed(one);
    resetModules(); installCheckProof(checkConfig([seeded.mainProjectId, seeded.controlProjectId]));
    installProof([seeded.mainProjectId]);
    const page = await accessPageFor(one, 'openid-manager', seeded.mainProjectId);
    if (scenario === 'wrongTarget') page.data.selectedProject = { ...page.data.selectedProject, id: 'p_unrelated_synthetic' };
    if (scenario === 'missingField' || scenario === 'network') {
      one.setOverride(async (args, base) => {
        if (args.data.action !== 'setScheduleWriteMode') return base(args);
        if (scenario === 'network') throw Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
        return { result: { ok: true, projectId: seeded.mainProjectId, scheduleWriteMode: 'maintenance' } };
      });
    }
    const before = one.calls.length;
    await page.stopScheduleWrite();
    if (scenario === 'wrongTarget') {
      assert.equal(one.modals.length, 0, '错目标不得进入确认框');
      assert.equal(one.calls.length - before, 0);
      assert.match(page.data.mvpStopSummary, /未发送/);
      continue;
    }
    const modal = one.modals.pop();
    if (scenario === 'cancel') {
      assert.ok(modal);
      await modal.success({ confirm: false });
      assert.equal(one.calls.length - before, 0);
      assert.match(page.data.mvpStopSummary, /已取消/);
      continue;
    }
    if (scenario === 'switch') page.selectionEpoch = (page.selectionEpoch || 0) + 1;
    if (scenario === 'identity') page.data.accountLabel = '本人账号 changed';
    await modal.success({ confirm: true });
    await wait(30);
    if (['switch', 'identity'].includes(scenario)) {
      // 世代/身份已失效：回调不得写页面，只核对零发送。
      assert.equal(one.calls.filter(row => row.data.action === 'setScheduleWriteMode').length, 0,
        scenario + ' 必须零发送');
    } else if (scenario === 'wrongTarget') {
      assert.equal(one.calls.filter(row => row.data.action === 'setScheduleWriteMode').length, 0,
        'wrongTarget 必须零发送');
      assert.match(page.data.mvpStopSummary, /未发送/);
    } else {
      assert.equal(one.calls.filter(row => row.data.action === 'setScheduleWriteMode').length, 1);
      assert.match(page.data.mvpStopSummary, /未确认/);
      assert.equal(stopRecords(one)[0].outcome, 'unconfirmed');
    }
    // 结果后不再自动重试
    const after = one.calls.length;
    await page.stopScheduleWrite();
    assert.equal(one.calls.length, after);
  }
  assert.equal(scenarios.length, 6);
});

// ==================== B：师傅读取非成员项目 B ====================

test('B 师傅读取 B 的真实 NO_ACCESS；意外成功/网络/畸形/其它码均区分且零外推', async () => {
  const env = setup();
  const ids = await seed(env);
  resetModules(); installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId]));
  installProof([ids.mainProjectId]);
  const variants = ['real', 'unexpected', 'network', 'malformed', 'otherCode'];
  for (const variant of variants) {
    const one = setup();
    const seeded = await seed(one);
    resetModules(); installCheckProof(checkConfig([seeded.mainProjectId, seeded.controlProjectId]));
    installProof([seeded.mainProjectId]);
    one.setOpenid('openid-worker');
    if (variant === 'unexpected') {
      one.setOverride(async (args, base) => args.data.action === 'getScheduleContext'
        ? { result: { ok: true, project: { id: seeded.controlProjectId, name: 'SECRET_B_RESPONSE', status: 'active' }, isManager: false, trades: [], workers: [] } }
        : base(args));
    } else if (variant === 'network') {
      one.setOverride(async (args, base) => args.data.action === 'getScheduleContext'
        ? (() => { throw Object.assign(new Error('request timeout'), { code: 'TIMEOUT' }); })() : base(args));
    } else if (variant === 'malformed') {
      one.setOverride(async (args, base) => args.data.action === 'getScheduleContext'
        ? { result: {} } : base(args));
    } else if (variant === 'otherCode') {
      one.setOverride(async (args, base) => args.data.action === 'getScheduleContext'
        ? { result: { ok: false, code: 'BAD_INPUT', message: '其它拒绝' } } : base(args));
    }
    const page = await accessPageFor(one, 'openid-worker', seeded.mainProjectId);
    assert.equal(page.data.mvpWorkerReady, true);
    const before = one.calls.length;
    await page.verifyControlProjectDenied();
    assert.equal(one.calls.length - before, 0, '确认前零发送');
    const modal = one.modals.pop();
    assert.ok(modal.content.includes(seeded.controlProjectId), '确认框须显示目标 B 编号');
    await modal.success({ confirm: true });
    await wait(30);
    const sent = one.calls.slice(before).filter(row => row.data.action === 'getScheduleContext');
    assert.equal(sent.length, 1);
    assert.equal(sent[0].data.projectId, seeded.controlProjectId);
    assert.equal(sent[0].config.env, TARGET_ENV);
    if (variant === 'real') {
      assert.match(page.data.mvpReadSummary, /服务端拒绝（候选事实）：NO_ACCESS/);
      // 真实服务端确实拒绝：师傅不在 B 的成员表
      await assert.rejects(
        one.call('openid-worker', 'getScheduleContext', { projectId: seeded.controlProjectId }),
        error => error && error.code === 'NO_ACCESS'
      );
    } else if (variant === 'unexpected') {
      assert.match(page.data.mvpReadSummary, /异常/);
      assert.ok(!JSON.stringify(page.data).includes('SECRET_B_RESPONSE'), '不得展示 B 响应资料');
    } else {
      assert.match(page.data.mvpReadSummary, /未完成/);
      assert.ok(!page.data.mvpReadSummary.includes('服务端拒绝（候选事实）'), '其它情况不得冒充服务端拒绝');
    }
    // 不提供重试：再次点击零发送
    const after = one.calls.length;
    await page.verifyControlProjectDenied();
    assert.equal(one.calls.length, after);
    // 常规施工允许列表只含 A，B 永不加入。
    assert.deepEqual(require('../miniprogram/config/schedule-entry-proof').allowedProjectIds, [seeded.mainProjectId]);
  }
  assert.equal(variants.length, 5);
});

// ==================== C：师傅无权取消的限定验证 ====================

async function prepareC(env, route = 'client', extraProof = null) {
  const ids = await seed(env);
  const created = await env.call('openid-manager', 'createSchedule', {
    projectId: ids.mainProjectId, requestId: 'req-synthetic-c-create', form: FORM(ids.workerUserId)
  });
  resetModules();
  installCheckProof(extraProof || checkConfig([ids.mainProjectId, ids.controlProjectId]));
  installProof([ids.mainProjectId]);
  let clientOverride = null;
  let entryAllowed = true;
  if (route === 'limited') {
    const real = require('../miniprogram/utils/schedule-client');
    clientOverride = { ...real,
      // 页面加载阶段常规入口可用；发送前把它关掉，验证限定方法直达同一原生调用。
      checkEntry: () => entryAllowed ? { allowed: true, envId: TARGET_ENV }
        : { allowed: false, reason: '常规入口未开启' },
      cancelSchedule: async () => { throw new Error('限定路径不得走客户端'); } };
  }
  env.setOpenid('openid-worker');
  const page = makePage('schedule-detail/schedule-detail.js', { client: clientOverride });
  page.onLoad({ projectId: ids.mainProjectId, id: created.scheduleId, mode: 'business' });
  await wait();
  return { ids, scheduleId: created.scheduleId, page,
    setEntryAllowed: value => { entryAllowed = value; } };
}

test('C 师傅取消：真实Page→客户端/限定调用→服务→MemoryDb 实际 NO_ACCESS，v1 与历史不变', async () => {
  for (const route of ['client', 'limited']) {
    const env = setup();
    const ctx = await prepareC(env, route);
    const { ids, scheduleId, page } = ctx;
    assert.equal(page.data.mvpCancelCheckVisible, true, route + ' 限定入口应可见');
    assert.equal(page.data.schedule.version, 1);
    assert.equal(page.data.canManage, false);
    if (route === 'limited') ctx.setEntryAllowed(false);
    const before = env.calls.length;
    await page.verifyCancelDenied();
    assert.equal(env.calls.length - before, 0, '确认前零发送');
    const modal = env.modals.pop();
    assert.match(modal.content, /预期被服务端拒绝/);
    await modal.success({ confirm: true });
    await wait(40);
    const sent = env.calls.slice(before).filter(row => row.data.action === 'cancelSchedule');
    assert.equal(sent.length, 1, route + ' 只发送一次');
    assert.equal(sent[0].data.projectId, ids.mainProjectId);
    assert.equal(sent[0].data.scheduleId, scheduleId);
    assert.equal(sent[0].data.expectedVersion, 1);
    assert.equal(sent[0].data.reason, '权限拒绝验证');
    assert.equal(typeof sent[0].data.requestId, 'string');
    assert.equal(sent[0].config.env, TARGET_ENV);
    assert.match(page.data.mvpCancelCheckResult, /服务端拒绝（候选事实）：NO_ACCESS/);
    assert.equal(page.data.mvpCancelRequestId, sent[0].data.requestId);
    const attempt = JSON.parse(env.storage.get(CANCEL_ATTEMPT_KEY));
    assert.equal(attempt.outcome, 'denied');
    assert.equal(attempt.requestId, sent[0].data.requestId);
    assert.equal(attempt.projectId, ids.mainProjectId);
    // 真实 DB：服务端 managerAccess 拒绝，安排仍 v1/active，无新增历史与成功回执。
    assert.equal(env.db.data.schedules[scheduleId].version, 1);
    assert.equal(env.db.data.schedules[scheduleId].status, 'active');
    assert.equal(Object.values(env.db.data.schedule_revisions || {}).filter(r => r.scheduleId === scheduleId).length, 1);
    assert.equal(Object.values(env.db.data.schedule_receipts || {}).filter(r => r.requestId === sent[0].data.requestId).length, 0);
    // 正常取消入口权限未改变：管家仍可取消，师傅正常入口仍不可用。
    assert.equal(page.data.canManage, false);
    assert.equal(fs.readFileSync(path.join(__dirname, '../miniprogram/pages/schedule-detail/schedule-detail.wxml'), 'utf8')
      .includes('bindtap="cancel"'), true);
  }
});

test('C 分类：只有明确 NO_ACCESS 是拒绝候选；意外成功/未知/其它码/错配置均不成立', async () => {
  const variants = ['unexpected', 'unknown', 'otherCode', 'configOff', 'notActive', 'manager'];
  for (const variant of variants) {
    const env = setup();
    const { ids, scheduleId, page } = await prepareC(env, 'client',
      variant === 'configOff' ? checkConfig([ids0(env), 'p_other_synthetic'], { enabled: false }) : null);
    if (variant === 'unexpected' || variant === 'unknown' || variant === 'otherCode') {
      env.setOverride(async (args, base) => {
        if (args.data.action !== 'cancelSchedule') return base(args);
        if (variant === 'unknown') throw Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
        if (variant === 'unexpected') return { result: { ok: true, scheduleId, version: 2, status: 'cancelled' } };
        return { result: { ok: false, code: 'BAD_INPUT', message: '其它业务拒绝' } };
      });
    }
    if (variant === 'notActive') page.data.schedule.version = 2;
    if (variant === 'manager') page.data.canManage = true;
    const before = env.calls.length;
    await page.verifyCancelDenied();
    if (['configOff', 'notActive', 'manager'].includes(variant)) {
      assert.equal(env.calls.length - before, 0, variant + ' 零发送');
      assert.equal(env.storage.has(CANCEL_ATTEMPT_KEY), false);
      continue;
    }
    const modal = env.modals.pop();
    await modal.success({ confirm: true });
    await wait(40);
    const attempt = JSON.parse(env.storage.get(CANCEL_ATTEMPT_KEY));
    assert.equal(attempt.outcome, { unexpected: 'unexpected-success', unknown: 'unknown', otherCode: 'inconclusive' }[variant]);
    assert.ok(!/服务端拒绝（候选事实）/.test(page.data.mvpCancelCheckResult), variant + ' 不得冒充服务端拒绝');
    assert.equal(env.db.data.schedules[scheduleId].version, 1, 'DB 不得被意外改动');
  }
  assert.equal(variants.length, 6);
});

// 配置关闭场景仅需要一个占位主项目 ID（不读取真实项目）。
function ids0() { return 'p_synthetic_placeholder'; }

test('C 保护：跨重建不重发不换号、存储失败、他人/畸形/既有pending、双击单发、离页晚回', async () => {
  // 1) 正常一次后跨页面重建：只展示既有结果，不重发不换号。
  {
    const env = setup();
    const { ids, scheduleId, page } = await prepareC(env);
    await page.verifyCancelDenied();
    await env.modals.pop().success({ confirm: true });
    await wait(40);
    const record = JSON.parse(env.storage.get(CANCEL_ATTEMPT_KEY));
    const before = env.calls.length;
    const cancelsBefore = env.calls.filter(row => row.data.action === 'cancelSchedule').length;
    env.setOpenid('openid-worker');
    const restored = makePage('schedule-detail/schedule-detail.js');
    restored.onLoad({ projectId: ids.mainProjectId, id: scheduleId, mode: 'business' });
    await wait();
    assert.match(restored.data.mvpCancelCheckResult, /服务端拒绝/);
    assert.equal(restored.data.mvpCancelRequestId, record.requestId);
    await restored.verifyCancelDenied();
    await wait(20);
    assert.equal(env.calls.filter(row => row.data.action === 'cancelSchedule').length, cancelsBefore, '重建不得重发');
    const readOnly = ['identify', 'listMyProjects', 'getScheduleContext', 'getSchedule', 'listScheduleRevisions'];
    assert.ok(env.calls.slice(before).every(row => readOnly.includes(row.data.action)), '重建只产生只读加载请求');
    assert.equal(env.storage.get(CANCEL_ATTEMPT_KEY), JSON.stringify(record), '记录字节不变');
  }
  // 2) 存储写入失败：零发送且不留记录。
  {
    const env = setup();
    const { page } = await prepareC(env);
    env.failWrites();
    const before = env.calls.length;
    await page.verifyCancelDenied();
    await env.modals.pop().success({ confirm: true });
    await wait(30);
    assert.equal(env.calls.filter(row => row.data.action === 'cancelSchedule').length, 0);
    assert.equal(env.storage.has(CANCEL_ATTEMPT_KEY), false);
    env.resumeWrites();
  }
  // 3) 既有 pending、他人尝试、畸形记录：零发送、不覆盖、不清除。
  {
    for (const variant of ['pending', 'other', 'corrupt']) {
      const env = setup();
      const { ids, scheduleId, page } = await prepareC(env);
      const attempt = require('../miniprogram/utils/schedule-mvp-attempt');
      let planted;
      if (variant === 'pending') {
        planted = JSON.stringify({ schema: 'schedule-pending/1', envId: TARGET_ENV, userId: 'u_synthetic',
          projectId: ids.mainProjectId, action: 'create', requestId: 'req-occupied', scheduleId: null,
          expectedVersion: null, createdAt: new Date().toISOString(), payload: { form: { content: '占用' } } });
        env.storage.set(PENDING_KEY, planted);
      } else if (variant === 'other') {
        planted = JSON.stringify({ schema: attempt.SCHEMA_CANCEL, envId: TARGET_ENV, userId: 'u_other',
          batchId: 'other-batch', projectId: ids.mainProjectId, action: 'cancelSchedule',
          scheduleId, expectedVersion: 1, requestId: 'req-other', reason: '权限拒绝验证',
          createdAt: new Date().toISOString(), outcome: 'denied' });
        env.storage.set(CANCEL_ATTEMPT_KEY, planted);
      } else {
        planted = '{not-json';
        env.storage.set(CANCEL_ATTEMPT_KEY, planted);
      }
      const before = env.calls.length;
      await page.verifyCancelDenied();
      await wait(20);
      assert.equal(env.calls.filter(row => row.data.action === 'cancelSchedule').length, 0, variant + ' 零发送');
      assert.equal(env.calls.length - before, 0, variant + ' 连弹窗都不应发出请求');
      assert.equal(env.storage.get(variant === 'pending' ? PENDING_KEY : CANCEL_ATTEMPT_KEY), planted,
        variant + ' 记录字节不变');
    }
  }
  // 4) 双击：只弹一次确认框，只发一次。
  {
    const env = setup();
    const { page } = await prepareC(env);
    const before = env.calls.length;
    await page.verifyCancelDenied();
    await page.verifyCancelDenied();
    assert.equal(env.modals.length, 1);
    await env.modals.pop().success({ confirm: true });
    await wait(40);
    assert.equal(env.calls.slice(before).filter(row => row.data.action === 'cancelSchedule').length, 1);
    assert.equal(JSON.parse(env.storage.get(CANCEL_ATTEMPT_KEY)).outcome, 'denied');
  }
  // 5) 离页晚回：记录留痕，但页面状态不更新、不导航。
  {
    const env = setup();
    const { page } = await prepareC(env);
    let release;
    env.setOverride(async (args, base) => {
      const response = await base(args);
      if (args.data.action === 'cancelSchedule') await new Promise(resolve => { release = resolve; });
      return response;
    });
    await page.verifyCancelDenied();
    const pending = env.modals.pop().success({ confirm: true });
    await wait(30);
    assert.equal(typeof release, 'function', '响应应被挂起');
    const uis = env.ui.length;
    page.onUnload();
    release();
    await pending;
    await wait(30);
    assert.equal(page.data.mvpCancelCheckResult, '', '离页后不得更新错误页面');
    assert.equal(env.ui.length, uis, '离页后不得导航');
    assert.equal(JSON.parse(env.storage.get(CANCEL_ATTEMPT_KEY)).outcome, 'denied', '结果事实仍须留痕');
  }
});

// ==================== D：停写后创建拒绝（复用原创建页） ====================

test('D 原创建页：停写后同等合法安排实际 PROJECT_NOT_WRITABLE，零新增、编号可回读', async () => {
  const env = setup();
  const ids = await seed(env);
  resetModules(); installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId]));
  installProof([ids.mainProjectId]);
  env.setOpenid('openid-manager');
  const page = makePage('schedule/schedule.js');
  page.onLoad({ projectId: ids.mainProjectId, mode: 'business' });
  await wait();
  assert.equal(page.data.canManage, true);
  page.data.form.content = '虚构测试：同等合法新安排';
  page.data.form.workerId = ids.workerUserId;
  page.save();
  await wait(50);
  assert.equal(Object.keys(env.db.data.schedules || {}).length, 1, '停写前同等表单必须能成功（对照）');
  const scheduleId = Object.keys(env.db.data.schedules)[0];

  // 取消 → 三版之前的正常历史仍在；管家页面停写改由服务端真实写入。
  await env.call('openid-manager', 'cancelSchedule', { projectId: ids.mainProjectId, scheduleId,
    expectedVersion: 1, requestId: 'req-synthetic-d-cancel', reason: '本轮闭环完成' });
  assert.equal(env.db.data.schedules[scheduleId].version, 2);
  assert.equal(Object.values(env.db.data.schedule_revisions).filter(r => r.scheduleId === scheduleId).length, 2);
  await env.call('openid-manager', 'setScheduleWriteMode', { projectId: ids.mainProjectId, mode: 'maintenance' });
  assert.equal(env.db.data.projects[ids.mainProjectId].scheduleWriteMode, 'maintenance');

  // 原创建页再提交一次同等合法表单：实际服务端 PROJECT_NOT_WRITABLE。
  const schedulesBefore = Object.keys(env.db.data.schedules).length;
  const revisionsBefore = Object.values(env.db.data.schedule_revisions).length;
  const receiptsBefore = Object.values(env.db.data.schedule_receipts || {}).length;
  const before = env.calls.length;
  page.data.form.content = '虚构测试：停写后同等合法新安排';
  page.save();
  await wait(60);
  const sent = env.calls.slice(before).filter(row => row.data.action === 'createSchedule');
  assert.equal(sent.length, 1, '只提交一次，不自动重试');
  assert.equal(typeof sent[0].data.requestId, 'string');
  assert.match(page.data.error, /维护|不可写|暂不能提交/);
  assert.equal(page.data.errorKind, 'recoverable', '业务拒绝不是网络未知');
  assert.equal(page.data.lastRequestIdForReview, sent[0].data.requestId, '实际编号须可见供回读');
  assert.equal(env.storage.has(PENDING_KEY), false, '明确拒绝后按原 pending 语义终结本请求');
  assert.equal(Object.keys(env.db.data.schedules).length, schedulesBefore, '零新增安排');
  assert.equal(Object.values(env.db.data.schedule_revisions).length, revisionsBefore, '零新增历史');
  assert.equal(Object.values(env.db.data.schedule_receipts || {}).length, receiptsBefore, '零新增成功回执');
  assert.equal(Object.values(env.db.data.schedule_receipts || {}).some(r => r.requestId === sent[0].data.requestId), false);
  // BAD_INPUT / 网络错误不得被当成通过：直接验证客户端分类。
  const client = require('../miniprogram/utils/schedule-client');
  assert.equal(client.classifyBusinessCode('PROJECT_NOT_WRITABLE'), 'business');
  assert.equal(client.classifyError({ code: 'TIMEOUT', message: 'timeout' }).kind, 'unknown');
});


// ==================== R1/R2：按作用域独立消费与异步归属 ====================

test('R1 顺序链：同手机同管家同批次 B停写→A业务→A停写→创建被拒，A/B各一次且两留痕保留', async () => {
  const env = setup();
  const ids = await seed(env);
  resetModules();
  installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId]));
  installProof([ids.mainProjectId]);
  const stopCount = () => env.calls.filter(row => row.data.action === 'setScheduleWriteMode').length;

  // 1) 空 B 先停写（真实页面 → 现有服务 → 内存 DB）
  const page = await accessPageFor(env, 'openid-manager', ids.controlProjectId);
  await page.stopScheduleWrite();
  await confirm(env);
  assert.equal(env.db.data.projects[ids.controlProjectId].scheduleWriteMode, 'maintenance');
  assert.equal(stopCount(), 1);
  assert.equal(page.data.mvpStopSummary, '服务端已返回停写，待管理端核对');

  // 2) A 业务：创建 → 调整 → 取消（真实服务，三版历史）
  env.setOpenid('openid-manager');
  const created = await env.call('openid-manager', 'createSchedule', {
    projectId: ids.mainProjectId, requestId: 'req-r1-a-create', form: FORM(ids.workerUserId)
  });
  await env.call('openid-manager', 'updateSchedule', {
    projectId: ids.mainProjectId, scheduleId: created.scheduleId, expectedVersion: 1,
    requestId: 'req-r1-a-update', reason: '本轮调整', form: FORM(ids.workerUserId)
  });
  await env.call('openid-manager', 'cancelSchedule', {
    projectId: ids.mainProjectId, scheduleId: created.scheduleId, expectedVersion: 2,
    requestId: 'req-r1-a-cancel', reason: '本轮闭环完成'
  });
  assert.equal(Object.values(env.db.data.schedule_revisions).filter(r => r.scheduleId === created.scheduleId).length, 3);

  // 3) 同一页面切到 A：不得被 B 记录锁死，可独立停写一次
  await page.selectProject({ currentTarget: { dataset: { id: ids.mainProjectId } } });
  assert.equal(page.data.selectedProject.id, ids.mainProjectId);
  assert.equal(page.data.mvpStopStarted, false, 'A 应仍可独立消费');
  assert.equal(page.data.mvpStopReport, '', 'A 页面不得展示 B 的报告');
  const beforeA = stopCount();
  await page.stopScheduleWrite();
  await confirm(env);
  assert.equal(stopCount(), beforeA + 1);
  assert.equal(env.db.data.projects[ids.mainProjectId].scheduleWriteMode, 'maintenance');
  assert.equal(page.data.mvpStopSummary, '服务端已返回停写，待管理端核对');

  // 4) 两个留痕都保留，且绑定同一可信完整账号/批次/环境
  const records = stopRecords(env);
  assert.equal(records.length, 2);
  const recB = stopRecordFor(env, ids.controlProjectId);
  const recA = stopRecordFor(env, ids.mainProjectId);
  assert.equal(recB.outcome, 'returned');
  assert.equal(recA.outcome, 'returned');
  assert.equal(recA.userId, ids.managerUserId);
  assert.equal(recB.userId, ids.managerUserId);
  assert.equal(recA.batchId, recB.batchId);
  assert.equal(recA.envId, TARGET_ENV);
  assert.ok(!JSON.stringify(records).includes('本人账号'), '记录不得只保存显示尾号');

  // 5) 同页切回 B、重建页 A/B 均不得重发
  await page.selectProject({ currentTarget: { dataset: { id: ids.controlProjectId } } });
  const after = stopCount();
  await page.stopScheduleWrite();
  assert.equal(stopCount(), after);
  assert.match(page.data.mvpStopSummary, /服务端已返回停写/);
  const rebuiltA = await accessPageFor(env, 'openid-manager', ids.mainProjectId);
  await rebuiltA.stopScheduleWrite();
  const rebuiltB = await accessPageFor(env, 'openid-manager', ids.controlProjectId);
  await rebuiltB.stopScheduleWrite();
  assert.equal(stopCount(), after, '重建页不得重发');
  assert.equal(stopRecords(env).length, 2, '留痕不得被删除或覆盖');

  // 6) 原创建页同等合法新安排 → 实际 PROJECT_NOT_WRITABLE、零新增、编号可回读
  env.setOpenid('openid-manager');
  const createPage = makePage('schedule/schedule.js');
  createPage.onLoad({ projectId: ids.mainProjectId, mode: 'business' });
  await wait(40);
  assert.equal(createPage.data.canManage, true);
  createPage.data.form.content = '虚构测试：停写后同等合法安排';
  createPage.data.form.workerId = ids.workerUserId;
  const schedulesBefore = Object.keys(env.db.data.schedules).length;
  const revisionsBefore = Object.values(env.db.data.schedule_revisions).length;
  const receiptsBefore = Object.values(env.db.data.schedule_receipts || {}).length;
  const beforeCreate = env.calls.length;
  createPage.save();
  await wait(60);
  const sent = env.calls.slice(beforeCreate).filter(row => row.data.action === 'createSchedule');
  assert.equal(sent.length, 1);
  assert.match(createPage.data.error, /维护|不可写|暂不能提交/);
  assert.equal(createPage.data.lastRequestIdForReview, sent[0].data.requestId);
  assert.equal(env.storage.has(PENDING_KEY), false);
  assert.equal(Object.keys(env.db.data.schedules).length, schedulesBefore);
  assert.equal(Object.values(env.db.data.schedule_revisions).length, revisionsBefore);
  assert.equal(Object.values(env.db.data.schedule_receipts || {}).length, receiptsBefore);
});

test('R1 他人/畸形/旧单条记录保护；只允许既定 A/B，不覆盖不删记录', async () => {
  // 他人记录（同尾号不同完整身份）不展示、不覆盖，本手机仍可消费自己的 B
  {
    const env = setup();
    const ids = await seed(env);
    resetModules(); installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId])); installProof([ids.mainProjectId]);
    const attempt = require('../miniprogram/utils/schedule-mvp-attempt');
    const foreignId = `u_other_${ids.managerUserId.slice(-6)}`;
    const foreign = { schema: attempt.SCHEMA_STOP_LEDGER, records: [{
      schema: attempt.SCHEMA_STOP, envId: TARGET_ENV, userId: foreignId,
      batchId: 'synthetic-mvp-preview', projectId: ids.controlProjectId,
      mode: attempt.STOP_MODE, createdAt: new Date().toISOString(), outcome: 'returned' }] };
    env.storage.set(STOP_ATTEMPT_KEY, JSON.stringify(foreign));
    const page = await accessPageFor(env, 'openid-manager', ids.controlProjectId);
    assert.equal(page.data.mvpStopStarted, false);
    assert.equal(page.data.mvpStopReport, '');
    await page.stopScheduleWrite(); await confirm(env);
    const records = stopRecords(env);
    assert.equal(records.length, 2);
    assert.equal(records.find(r => r.userId === foreignId).outcome, 'returned', '他人记录完整保留');
    assert.equal(records.find(r => r.userId === ids.managerUserId).projectId, ids.controlProjectId);
    assert.equal(env.db.data.projects[ids.controlProjectId].scheduleWriteMode, 'maintenance');
    const stops = env.calls.filter(r => r.data.action === 'setScheduleWriteMode').length;
    await page.stopScheduleWrite();
    const rebuilt = await accessPageFor(env, 'openid-manager', ids.controlProjectId);
    await rebuilt.stopScheduleWrite();
    assert.equal(env.calls.filter(r => r.data.action === 'setScheduleWriteMode').length, stops);
    // 只允许既定 A/B：任意目标不得保存
    assert.throws(() => attempt.saveStop(
      { ...foreign.records[0], userId: ids.managerUserId, projectId: 'p_arbitrary_synthetic', outcome: 'pending' },
      { envId: TARGET_ENV, userId: ids.managerUserId, batchId: 'synthetic-mvp-preview',
        projectId: 'p_arbitrary_synthetic', allowedProjectIds: [ids.mainProjectId, ids.controlProjectId] }));
  }
  // 畸形记录：阻断且字节不变
  {
    const env = setup();
    const ids = await seed(env);
    resetModules(); installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId])); installProof([ids.mainProjectId]);
    env.storage.set(STOP_ATTEMPT_KEY, '{not-json');
    const page = await accessPageFor(env, 'openid-manager', ids.controlProjectId);
    assert.equal(page.data.mvpStopStarted, true);
    assert.match(page.data.mvpStopSummary, /异常|停止/);
    await page.stopScheduleWrite();
    assert.equal(env.calls.filter(r => r.data.action === 'setScheduleWriteMode').length, 0);
    assert.equal(env.storage.get(STOP_ATTEMPT_KEY), '{not-json');
  }
  // 旧版单条记录：明确阻断、字节保留，不迁移不删除
  {
    const env = setup();
    const ids = await seed(env);
    resetModules(); installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId])); installProof([ids.mainProjectId]);
    const legacy = JSON.stringify({ schema: 'schedule-mvp-stop-attempt/1', envId: TARGET_ENV,
      userId: ids.managerUserId, batchId: 'synthetic-mvp-preview', projectId: ids.controlProjectId,
      mode: 'maintenance', createdAt: new Date().toISOString(), outcome: 'returned' });
    env.storage.set(STOP_ATTEMPT_KEY, legacy);
    const page = await accessPageFor(env, 'openid-manager', ids.controlProjectId);
    assert.equal(page.data.mvpStopStarted, true);
    assert.match(page.data.mvpStopSummary, /上一版本/);
    await page.stopScheduleWrite();
    assert.equal(env.calls.filter(r => r.data.action === 'setScheduleWriteMode').length, 0);
    assert.equal(env.storage.get(STOP_ATTEMPT_KEY), legacy);
  }
});

test('R2 完整身份绑定：重建 A 不显示 B 报告；同尾号不同完整 userId 不展示不覆盖', async () => {
  const env = setup();
  const ids = await seed(env);
  resetModules(); installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId])); installProof([ids.mainProjectId]);
  const pageB = await accessPageFor(env, 'openid-manager', ids.controlProjectId);
  await pageB.stopScheduleWrite(); await confirm(env);
  assert.equal(pageB.data.mvpStopSummary, '服务端已返回停写，待管理端核对');
  assert.equal(JSON.parse(pageB.data.mvpStopReport).projectId, ids.controlProjectId);

  const pageA = await accessPageFor(env, 'openid-manager', ids.mainProjectId);
  assert.equal(pageA.data.mvpStopStarted, false);
  assert.equal(pageA.data.mvpStopReport, '');
  assert.ok(!pageA.data.mvpStopSummary.includes('服务端已返回停写'));

  // identify 建立的可信完整身份：页面内部状态与显示尾号分离
  const identified = makePage('access/access.js');
  identified.onLoad();
  await identified.identify();
  assert.equal(identified.mvpTrusted.userId, ids.managerUserId);
  assert.equal(identified.data.accountLabel, `本人账号 ${ids.managerUserId.slice(-6)}`);
  assert.equal(Object.prototype.hasOwnProperty.call(identified.data, 'userId'), false);

  // 同尾号不同完整身份：记录不展示、不覆盖，各自独立消费
  const otherId = `u_other_${ids.managerUserId.slice(-6)}`;
  const other = await accessPageFor(env, 'openid-manager', ids.controlProjectId, null, { userId: otherId });
  assert.equal(other.data.accountLabel, pageB.data.accountLabel, '显示尾号相同');
  assert.equal(other.data.mvpStopStarted, false);
  assert.equal(other.data.mvpStopReport, '');
  await other.stopScheduleWrite(); await confirm(env);
  const records = stopRecords(env);
  assert.equal(records.length, 2, '他人记录不得被覆盖');
  assert.equal(records.find(r => r.userId === ids.managerUserId).outcome, 'returned');
  assert.equal(records.find(r => r.userId === otherId).outcome, 'returned');
  assert.equal(env.calls.filter(r => r.data.action === 'setScheduleWriteMode').length, 2);
});

test('R2 停写迟回调：切项目/重新识别/身份改变/离页只留原记录事实，不更新当前页面', async () => {
  const variants = ['switch', 'reidentify', 'identity', 'unload'];
  for (const variant of variants) {
    const env = setup();
    const ids = await seed(env);
    resetModules(); installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId])); installProof([ids.mainProjectId]);
    const page = await accessPageFor(env, 'openid-manager', ids.controlProjectId);
    let release;
    env.setOverride(async (args, base) => {
      const answer = await base(args);
      if (args.data.action === 'setScheduleWriteMode') await new Promise(resolve => { release = resolve; });
      return answer;
    });
    await page.stopScheduleWrite();
    const inFlight = env.modals.pop().success({ confirm: true });
    await wait(20);
    assert.equal(typeof release, 'function', variant + ' 响应应挂起');
    // 切换/失效动作先完成（其自身的 setData 不是迟到回调）
    if (variant === 'switch') {
      await page.selectProject({ currentTarget: { dataset: { id: ids.mainProjectId } } });
    } else if (variant === 'reidentify') {
      page.setData({ busy: false });
      await page.identify();
    } else if (variant === 'identity') {
      const otherId = `u_other_${ids.managerUserId.slice(-6)}`;
      page.mvpTrusted = { userId: otherId, envId: TARGET_ENV };
      page.data.accountLabel = `本人账号 ${otherId.slice(-6)}`;
      page.selectionEpoch = (page.selectionEpoch || 0) + 1;
    } else {
      page.onUnload();
    }
    let updates = 0;
    const original = page.setData.bind(page);
    page.setData = data => { updates++; original(data); };
    release(); await inFlight; await wait(20);
    assert.equal(updates, 0, variant + ' 迟到回调不得写页面');
    assert.equal(stopRecordFor(env, ids.controlProjectId).outcome, 'returned', '原记录事实保留');
    assert.equal(env.db.data.projects[ids.controlProjectId].scheduleWriteMode, 'maintenance');
    assert.ok(!page.data.mvpStopSummary.includes('服务端已返回停写'), variant + ' 当前页面不得显示旧目标结论');
    assert.equal(page.data.mvpStopReport, '');
    if (variant === 'switch') assert.equal(page.data.selectedProject.id, ids.mainProjectId);
  }
});

test('R2 B读取迟回调与确认期间失效：拒绝/意外成功/网络均不写入新页面状态', async () => {
  for (const variant of ['denied', 'unexpected', 'network']) {
    for (const action of ['unload', 'reidentify']) {
      const env = setup();
      const ids = await seed(env);
      resetModules(); installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId])); installProof([ids.mainProjectId]);
      env.setOpenid('openid-worker');
      const page = await accessPageFor(env, 'openid-worker', ids.mainProjectId);
      let release;
      env.setOverride(async (args, base) => {
        if (args.data.action !== 'getScheduleContext') return base(args);
        if (variant === 'network') {
          await new Promise(resolve => { release = resolve; });
          throw Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
        }
        const answer = variant === 'unexpected'
          ? { result: { ok: true, project: { id: ids.controlProjectId, name: 'SECRET_B_RESPONSE', status: 'active' }, isManager: false, trades: [], workers: [] } }
          : await base(args);
        await new Promise(resolve => { release = resolve; });
        return answer;
      });
      await page.verifyControlProjectDenied();
      const inFlight = env.modals.pop().success({ confirm: true });
      await wait(20);
      assert.equal(typeof release, 'function', variant + '/' + action + ' 响应应挂起');
      if (action === 'unload') page.onUnload();
      else { page.setData({ busy: false }); await page.identify(); }
      let updates = 0;
      const original = page.setData.bind(page);
      page.setData = data => { updates++; original(data); };
      release(); await inFlight; await wait(20);
      assert.equal(updates, 0, variant + '/' + action + ' 迟到回调不得写页面');
      assert.ok(!/服务端拒绝|异常|未完成/.test(page.data.mvpReadSummary), '不写入新页面状态');
      assert.ok(!JSON.stringify(page.data).includes('SECRET_B_RESPONSE'), '不得泄漏 B 响应资料');
    }
  }
  // 确认期间失效零发送
  {
    const env = setup();
    const ids = await seed(env);
    resetModules(); installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId])); installProof([ids.mainProjectId]);
    env.setOpenid('openid-worker');
    const page = await accessPageFor(env, 'openid-worker', ids.mainProjectId);
    await page.verifyControlProjectDenied();
    page.selectionEpoch = (page.selectionEpoch || 0) + 1;
    await env.modals.pop().success({ confirm: true });
    await wait(20);
    assert.equal(env.calls.filter(r => r.data.action === 'getScheduleContext').length, 0);
  }
});

test('R1 重建页首次进入未消费目标仍可停写，不清缓存不换手机且保留 B 留痕', async () => {
  const env = setup();
  const ids = await seed(env);
  resetModules(); installCheckProof(checkConfig([ids.mainProjectId, ids.controlProjectId])); installProof([ids.mainProjectId]);
  const first = await accessPageFor(env, 'openid-manager', ids.controlProjectId);
  await first.stopScheduleWrite(); await confirm(env);
  assert.equal(env.db.data.projects[ids.controlProjectId].scheduleWriteMode, 'maintenance');

  // 全新页面实例、同一管家手机、同一批次：A 未被消费，必须可以停写。
  const rebuilt = await accessPageFor(env, 'openid-manager', ids.mainProjectId);
  assert.equal(rebuilt.data.mvpStopStarted, false);
  assert.equal(rebuilt.data.mvpStopReport, '');
  await rebuilt.stopScheduleWrite(); await confirm(env);
  assert.equal(env.calls.filter(r => r.data.action === 'setScheduleWriteMode').length, 2);
  assert.equal(env.db.data.projects[ids.mainProjectId].scheduleWriteMode, 'maintenance');
  assert.equal(stopRecords(env).length, 2, 'B 留痕仍保留');
  assert.equal(stopRecordFor(env, ids.controlProjectId).outcome, 'returned');
  assert.equal(stopRecords(env).find(r => r.projectId === ids.mainProjectId && r.userId === ids.managerUserId).outcome, 'returned');
  // A/B 都已消费后，任意再次点击（含重建）都零发送，不新增键或记录。
  const after = env.calls.filter(r => r.data.action === 'setScheduleWriteMode').length;
  const again = await accessPageFor(env, 'openid-manager', ids.mainProjectId);
  await again.stopScheduleWrite();
  const controlAgain = await accessPageFor(env, 'openid-manager', ids.controlProjectId);
  await controlAgain.stopScheduleWrite();
  assert.equal(env.calls.filter(r => r.data.action === 'setScheduleWriteMode').length, after);
  assert.equal(stopRecords(env).length, 2);
});
