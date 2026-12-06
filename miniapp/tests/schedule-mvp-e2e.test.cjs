// 施工安排 MVP 端到端本地测试：真实 Page 事件 → 真实 schedule-client →
// 现有 memberAccess service / schedule-service → 内存数据库。
// 仅本地合成：不部署、不调用云端、不读写真实项目或账号；项目与人员全部虚构。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createService, APPID } = require('../cloudfunctions/memberAccess/service');

const TARGET_ENV = 'cloud1-d8gcq5ag39d847723';
const PENDING_KEY = 'schedule.pending.v1';
const clone = value => JSON.parse(JSON.stringify(value));
// 与真实 SDK 一致：普通对象补丁是点路径（只写给出的子键），db.command.set 才是整字段赋值。
const SET_FIELD_OPERATOR = 'set';
const isSetFieldCommand = value => !!value && typeof value === 'object' &&
  value.operator === SET_FIELD_OPERATOR && Array.isArray(value.operands) && value.operands.length === 1;

class MemoryDb {
  constructor(data = {}, inTransaction = false) {
    this.data = data; this.inTransaction = inTransaction;
    this.command = { set: value => ({ operator: SET_FIELD_OPERATOR, operands: [clone(value)] }) };
  }
  collection(name) {
    if (!this.data[name]) this.data[name] = {};
    const values = this.data[name];
    const buildQuery = query => {
      let list = Object.values(values).filter(row =>
        Object.entries(query).every(([key, value]) => row[key] === value)).map(clone);
      let orderBy = [];
      let limit = 100;
      let skip = 0;
      const chain = {
        orderBy: (field, direction = 'asc') => { orderBy.push({ field, direction }); return chain; },
        limit: n => { limit = n; return chain; },
        skip: n => { skip = n; return chain; },
        get: async () => {
          if (orderBy.length) {
            list.sort((a, b) => {
              for (const o of orderBy) {
                const va = a[o.field];
                const vb = b[o.field];
                if (va === undefined && vb === undefined) continue;
                if (va === undefined) return o.direction === 'desc' ? 1 : -1;
                if (vb === undefined) return o.direction === 'desc' ? -1 : 1;
                if (va < vb) return o.direction === 'desc' ? 1 : -1;
                if (va > vb) return o.direction === 'desc' ? -1 : 1;
              }
              return 0;
            });
          }
          let result = list.slice(skip);
          if (typeof limit === 'number') result = result.slice(0, limit);
          return { data: result };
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
            if (isSetFieldCommand(value)) { next[field] = clone(value.operands[0]); continue; }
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
      add: async ({ data }) => {
        if (values[data._id]) throw new Error('duplicate document');
        values[data._id] = clone(data);
        return { _id: data._id };
      }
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
  for (const id of ['../miniprogram/utils/schedule-client', '../miniprogram/utils/schedule-session', '../miniprogram/utils/pending-request',
    '../miniprogram/config/schedule-entry-proof', '../miniprogram/config/schedule-mvp-check-proof',
    '../miniprogram/utils/schedule-mvp-check', '../miniprogram/utils/schedule-mvp-attempt',
    '../miniprogram/utils/env-gate']) {
    delete require.cache[require.resolve(id)];
  }
}

// 本轮普通预览测试配置：只在本地合成测试中注入，真实配置保持关闭。
function installCheckProof(ids) {
  const proofPath = require.resolve('../miniprogram/config/schedule-mvp-check-proof');
  require.cache[proofPath] = {
    id: proofPath, filename: proofPath, loaded: true,
    exports: {
      enabled: true, appId: 'wxfb4db1615ac15531', envId: TARGET_ENV,
      allowedVersions: ['develop', 'trial'], batchId: 'synthetic-mvp-preview',
      projectNamePrefix: '虚构测试 · 施工安排闭环',
      mainProjectId: ids[0], controlProjectId: ids[1]
    }
  };
}

// 合成入口配置：只在测试内注入，真实 config/schedule-entry-proof.js 保持关闭。
function installProof(projectIds) {
  const proofPath = require.resolve('../miniprogram/config/schedule-entry-proof');
  require.cache[proofPath] = {
    id: proofPath, filename: proofPath, loaded: true,
    exports: { enabled: true, appId: 'wxfb4db1615ac15531', envId: TARGET_ENV, allowedProjectIds: projectIds, allowedVersions: ['develop', 'trial'] }
  };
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
  const drop = { action: null, remaining: 0 };
  global.wx = {
    getAccountInfoSync: () => ({ miniProgram: { appId: 'wxfb4db1615ac15531', envVersion: 'develop' } }),
    getStorageSync: key => (storage.has(key) ? storage.get(key) : ''),
    setStorageSync: (key, value) => { storage.set(key, value); },
    removeStorageSync: key => { storage.delete(key); },
    cloud: {
      callFunction: async args => {
        calls.push(args.data);
        const result = await service.execute(args.data, { APPID, OPENID: openid }).catch(error => ({ __rejected: true, error }));
        // 服务端已提交但响应丢失：抛传输层超时，客户端必须按“结果未知”处理。
        if (drop.action && args.data.action === drop.action && drop.remaining > 0) {
          drop.remaining -= 1;
          throw Object.assign(new Error('request timeout'), { code: 'TIMEOUT' });
        }
        if (result && result.__rejected) {
          const code = result.error && result.error.code ? result.error.code : 'SERVER_ERROR';
          return { result: { ok: false, code, message: result.error && result.error.message ? result.error.message : '失败' } };
        }
        return { result: { ok: true, ...result } };
      }
    }
  };
  const call = (who, action, body = {}) => { openid = who; return service.execute({ action, ...body }, { APPID, OPENID: openid }); };
  // 切换账号等价于另一次小程序会话：清掉会话缓存，避免旧身份被新页面复用。
  const setOpenid = who => {
    openid = who;
    try { require('../miniprogram/utils/schedule-session').clear(); } catch (error) { /* 模块尚未加载 */ }
  };
  return { db, service, calls, storage, drop, call, setOpenid };
}

function seat(ctxData, uiCalls) {
  return {
    require: name => {
      if (name.includes('store')) return { read: () => { throw new Error('business mode must not read local store'); } };
      if (name.includes('schedule-client')) return require('../miniprogram/utils/schedule-client');
      if (name.includes('schedule-session')) return require('../miniprogram/utils/schedule-session');
      if (name.includes('schedule-mvp-check')) return require('../miniprogram/utils/schedule-mvp-check');
      if (name.includes('schedule-mvp-attempt')) return require('../miniprogram/utils/schedule-mvp-attempt');
      if (name.includes('pending-request')) return require('../miniprogram/utils/pending-request');
      if (name.includes('business')) return require('../miniprogram/utils/business');
      if (name.includes('seed')) return require('../miniprogram/utils/seed');
      if (name.includes('date')) return require('../miniprogram/utils/date');
      if (name.includes('ui')) return { fail: error => { uiCalls.push({ type: 'fail', message: error.message }); }, go: url => { uiCalls.push({ type: 'navigate', url }); }, context: () => ({}) };
      if (name.includes('env-gate')) return require('../miniprogram/utils/env-gate');
      return {};
    },
    Page: value => { ctxData.definition = value; },
    wx: {
      showToast: args => { uiCalls.push({ type: 'toast', ...args }); },
      showModal: args => { uiCalls.push({ type: 'modal', ...args }); },
      navigateBack: () => { uiCalls.push({ type: 'navigateBack' }); },
      navigateTo: args => { uiCalls.push({ type: 'navigate', ...args }); }
    },
    getApp: () => ({ globalData: {} })
  };
}

function loadPage(pagePath, ctxData, uiCalls) {
  const ctx = seat(ctxData, uiCalls);
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../miniprogram/pages', `${pagePath}.js`), 'utf8'), ctx);
  const page = { ...ctxData.definition, data: { ...ctxData.definition.data }, setData(values) { Object.assign(this.data, values); }, uiCalls };
  return page;
}

const wait = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));

async function seedProject(env, { projectName = '虚构测试 · 施工安排试点' } = {}) {
  const owner = await env.call('openid-owner', 'identify');
  await env.db.collection('app_admins').add({ data: { _id: 'primary', userId: owner.userId, status: 'active' } });
  const { projectId } = await env.call('openid-owner', 'createProject', { name: projectName });
  const managerNumber = (await env.call('openid-manager', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-owner', 'assignManager', { projectId, bindingNumber: managerNumber });
  const invitation = await env.call('openid-manager', 'createInvitation', { projectId, role: '师傅', trades: ['水电'] });
  await env.call('openid-worker', 'applyInvitation', { invitationCode: invitation.invitationCode });
  const worker = await env.call('openid-worker', 'identify');
  const workerNumber = (await env.call('openid-worker', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-manager', 'approveInvitation', { projectId, invitationId: invitation.invitationId, applicantNumber: workerNumber });
  const managerUserId = (await env.call('openid-manager', 'identify')).userId;
  return { projectId, managerUserId, workerUserId: worker.userId };
}

test('端到端正向链：管家创建→成员新页面读取→调整→改派→取消→历史可见', async () => {
  const env = setup();
  const { projectId, managerUserId, workerUserId } = await seedProject(env);
  resetModules();
  installProof([projectId]);

  // 管家：项目页（试点模式）加载云端安排
  env.setOpenid('openid-manager');
  const managerUi = [];
  const managerProject = loadPage('project/project', {}, managerUi);
  managerProject.onLoad({ id: projectId, mode: 'business' });
  managerProject.onShow();
  await wait();
  assert.equal(managerProject.data.mode, 'cloud');
  assert.equal(managerProject.data.canManage, true);
  assert.equal(managerProject.data.schedules.length, 0);

  // 管家：创建安排（真实客户端 → 现有服务 → 内存 DB）
  const createPage = loadPage('schedule/schedule', {}, managerUi);
  createPage.onLoad({ projectId, mode: 'business' });
  await wait();
  assert.equal(createPage.data.canManage, true);
  createPage.data.form.content = '水电开槽与布管';
  createPage.data.form.workerId = workerUserId;
  createPage.save();
  await wait(60);
  assert.equal(managerUi.some(item => item.type === 'toast' && item.title === '已保存'), true);
  const createdIds = Object.keys(env.db.data.schedules || {});
  assert.equal(createdIds.length, 1);
  const scheduleId = createdIds[0];
  assert.equal(env.storage.has(PENDING_KEY), false);

  // 成员（师傅）：新页面读取同一记录，只读
  env.setOpenid('openid-worker');
  const workerUi = [];
  const workerDetail = loadPage('schedule-detail/schedule-detail', {}, workerUi);
  workerDetail.onLoad({ projectId, id: scheduleId, mode: 'business' });
  await wait();
  assert.equal(workerDetail.data.schedule.id, scheduleId);
  assert.equal(workerDetail.data.schedule.content, '水电开槽与布管');
  assert.equal(workerDetail.data.schedule.status, 'active');
  assert.equal(workerDetail.data.canManage, false);
  assert.equal(workerDetail.data.revisions.length, 1);
  assert.equal(workerDetail.data.revisions[0].changeType, 'create');

  // 管家：调整（内容 + 原因）
  env.setOpenid('openid-manager');
  const editPage = loadPage('schedule/schedule', {}, managerUi);
  editPage.onLoad({ projectId, id: scheduleId, mode: 'business' });
  await wait();
  editPage.data.form.content = '水电开槽、布管并打压';
  editPage.setData({ reason: '补充打压工序' });
  editPage.save();
  await wait(60);
  assert.equal(env.db.data.schedules[scheduleId].content, '水电开槽、布管并打压');
  assert.equal(env.db.data.schedules[scheduleId].version, 2);

  // 管家：改派（仅更换责任人 → reassign）
  const secondInvite = await env.call('openid-manager', 'createInvitation', { projectId, role: '师傅', trades: ['水电'] });
  env.setOpenid('openid-worker2');
  await env.call('openid-worker2', 'applyInvitation', { invitationCode: secondInvite.invitationCode });
  const worker2 = await env.call('openid-worker2', 'identify');
  const worker2Number = (await env.call('openid-worker2', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-manager', 'approveInvitation', { projectId, invitationId: secondInvite.invitationId, applicantNumber: worker2Number });

  const reassignPage = loadPage('schedule/schedule', {}, managerUi);
  reassignPage.onLoad({ projectId, id: scheduleId, mode: 'business' });
  await wait();
  reassignPage.data.form.workerId = worker2.userId;
  reassignPage.setData({ reason: '责任人调整' });
  reassignPage.save();
  await wait(60);
  assert.equal(env.db.data.schedules[scheduleId].workerUserId, worker2.userId);
  assert.equal(env.db.data.schedules[scheduleId].version, 3);

  // 管家：取消（详情页）
  const cancelPage = loadPage('schedule-detail/schedule-detail', {}, managerUi);
  cancelPage.onLoad({ projectId, id: scheduleId, mode: 'business' });
  await wait();
  cancelPage.cancel();
  await wait(10);
  managerUi.find(item => item.type === 'modal').success({ confirm: true, content: '业主调整计划' });
  await wait(80);
  assert.equal(env.db.data.schedules[scheduleId].status, 'cancelled');
  assert.equal(env.db.data.schedules[scheduleId].version, 4);
  assert.equal(env.storage.has(PENDING_KEY), false);

  // 成员：取消后仍可读取，状态为已取消；历史完整
  env.setOpenid('openid-worker2');
  const workerDetail2 = loadPage('schedule-detail/schedule-detail', {}, []);
  workerDetail2.onLoad({ projectId, id: scheduleId, mode: 'business' });
  await wait();
  assert.equal(workerDetail2.data.schedule.status, 'cancelled');
  assert.deepEqual(workerDetail2.data.revisions.map(item => item.changeType), ['create', 'update', 'reassign', 'cancel']);
  assert.equal(workerDetail2.data.canManage, false);
});

test('权限反例：非管家写拒绝、非成员/跨项目拒绝、移出成员后无法读取', async () => {
  const env = setup();
  const { projectId, workerUserId } = await seedProject(env);
  resetModules();
  installProof([projectId]);

  // 师傅进入新增页：服务端 isManager=false，页面不得显示编辑能力，也不产生写入
  env.setOpenid('openid-worker');
  const workerUi = [];
  const workerCreate = loadPage('schedule/schedule', {}, workerUi);
  workerCreate.onLoad({ projectId, mode: 'business' });
  await wait();
  assert.equal(workerCreate.data.canManage, false);
  assert.equal(workerCreate.data.error, '仅项目管家可以维护施工安排。');
  assert.equal(Object.keys(env.db.data.schedules || {}).length, 0);
  workerCreate.save();
  await wait(30);
  assert.equal(Object.keys(env.db.data.schedules || {}).length, 0);

  // 直接调用现有服务：非管家写也必须被拒绝（UI 隐藏不算证明）
  await assert.rejects(
    env.call('openid-worker', 'createSchedule', { projectId, requestId: 'req-worker-direct', form: { stage: '水电隐蔽工程', trade: '水电', workerUserId, startDate: '2026-09-25', endDate: '2026-09-27', expectedDate: '2026-09-27', restDays: [], content: '越权' } }),
    error => error && error.code === 'NO_ACCESS'
  );
  assert.equal(Object.keys(env.db.data.schedules || {}).length, 0);

  // 非成员：项目页不展示任何业务数据
  env.setOpenid('openid-stranger');
  const strangerUi = [];
  const strangerProject = loadPage('project/project', {}, strangerUi);
  strangerProject.onLoad({ id: projectId, mode: 'business' });
  strangerProject.onShow();
  await wait();
  assert.equal(strangerProject.data.project, null);
  assert.equal(strangerProject.data.schedules.length, 0);
  assert.equal(strangerProject.data.canManage, false);
  assert.equal(strangerProject.data.error, '当前微信账号不是该试点项目的成员。');

  // 跨项目：另一虚构项目成员不能读取本项目安排
  const owner = await env.call('openid-owner', 'identify');
  const other = await env.call('openid-owner', 'createProject', { name: '虚构测试 · 隔离项目' });
  await assert.rejects(
    env.call('openid-worker', 'listSchedules', { projectId: other.projectId }),
    error => error && error.code === 'NO_ACCESS'
  );

  // 移出成员后无法读取（先创建安排，再改派或取消后移出）
  const managerUserId = (await env.call('openid-manager', 'identify')).userId;
  assert.ok(managerUserId && owner.userId);
  const created = await env.call('openid-manager', 'createSchedule', { projectId, requestId: 'req-e2e-1', form: { stage: '水电隐蔽工程', trade: '水电', workerUserId, startDate: '2026-09-25', endDate: '2026-09-27', expectedDate: '2026-09-27', restDays: [], content: '移出前安排' } });
  await env.call('openid-manager', 'cancelSchedule', { projectId, scheduleId: created.scheduleId, expectedVersion: 1, requestId: 'req-e2e-2', reason: '移出前取消' });
  await env.call('openid-manager', 'removeMember', { projectId, userId: workerUserId });
  env.setOpenid('openid-worker');
  const removedUi = [];
  const removedDetail = loadPage('schedule-detail/schedule-detail', {}, removedUi);
  removedDetail.onLoad({ projectId, id: created.scheduleId, mode: 'business' });
  await wait();
  assert.equal(removedDetail.data.schedule, null);
  assert.equal(removedDetail.data.canManage, false);
  assert.equal(removedDetail.data.error, '当前微信账号不是该试点项目的成员。');
});

test('未决结果：创建响应丢失后销毁重建，同号原负载重试只产生一次效果', async () => {
  const env = setup();
  const { projectId, workerUserId } = await seedProject(env);
  resetModules();
  installProof([projectId]);
  env.setOpenid('openid-manager');
  env.drop.action = 'createSchedule';
  env.drop.remaining = 1;

  const ui1 = [];
  const page1 = loadPage('schedule/schedule', {}, ui1);
  page1.onLoad({ projectId, mode: 'business' });
  await wait();
  page1.data.form.content = '响应丢失的安排';
  page1.data.form.workerId = workerUserId;
  page1.save();
  await wait(80);
  // 服务端已提交，但客户端结果未知
  assert.equal(Object.keys(env.db.data.schedules || {}).length, 1);
  assert.equal(page1.data.pendingRequest.state, 'unknown');
  assert.equal(page1.data.errorKind, 'blocking');
  const stored = JSON.parse(env.storage.get(PENDING_KEY));
  assert.equal(stored.userId, (await env.call('openid-manager', 'identify')).userId);
  assert.equal(stored.envId, TARGET_ENV);
  assert.equal(stored.projectId, projectId);

  // 销毁页面后重新进入：恢复原请求，按原编号重试 → 服务端幂等，仅一次效果
  const ui2 = [];
  const page2 = loadPage('schedule/schedule', {}, ui2);
  page2.onLoad({ projectId, mode: 'business' });
  await wait(60);
  assert.equal(page2.data.pendingRequest.state, 'unknown');
  assert.equal(page2.data.pendingRequest.requestId, stored.requestId);
  page2.retryPending();
  await wait(80);
  assert.equal(Object.keys(env.db.data.schedules || {}).length, 1, '同号重试不得产生第二份安排');
  assert.equal(env.storage.has(PENDING_KEY), false);
  const revisions = await env.call('openid-manager', 'listScheduleRevisions', { projectId, scheduleId: Object.keys(env.db.data.schedules || {})[0] });
  assert.equal(revisions.revisions.length, 1);
});

test('未决结果：取消与改派同样跨重进恢复且只生效一次', async () => {
  const env = setup();
  const { projectId, workerUserId } = await seedProject(env);
  resetModules();
  installProof([projectId]);
  env.setOpenid('openid-manager');
  const created = await env.call('openid-manager', 'createSchedule', { projectId, requestId: 'req-c1', form: { stage: '水电隐蔽工程', trade: '水电', workerUserId, startDate: '2026-09-25', endDate: '2026-09-27', expectedDate: '2026-09-27', restDays: [], content: '待改派' } });
  const secondInvite = await env.call('openid-manager', 'createInvitation', { projectId, role: '师傅', trades: ['水电'] });
  env.setOpenid('openid-worker2');
  await env.call('openid-worker2', 'applyInvitation', { invitationCode: secondInvite.invitationCode });
  const worker2 = await env.call('openid-worker2', 'identify');
  const worker2Number = (await env.call('openid-worker2', 'requestBindingNumber')).bindingNumber;
  await env.call('openid-manager', 'approveInvitation', { projectId, invitationId: secondInvite.invitationId, applicantNumber: worker2Number });

  // 改派：响应丢失 → 重建 → 同号重试
  env.setOpenid('openid-manager');
  env.drop.action = 'reassignSchedule';
  env.drop.remaining = 1;
  const ui1 = [];
  const page1 = loadPage('schedule/schedule', {}, ui1);
  page1.onLoad({ projectId, id: created.scheduleId, mode: 'business' });
  await wait();
  page1.data.form.workerId = worker2.userId;
  page1.setData({ reason: '换责任人' });
  page1.save();
  await wait(80);
  assert.equal(env.db.data.schedules[created.scheduleId].version, 2);
  assert.equal(page1.data.pendingRequest.state, 'unknown');
  const reassignSnapshot = JSON.parse(env.storage.get(PENDING_KEY));
  assert.equal(reassignSnapshot.action, 'reassign');

  const page2 = loadPage('schedule/schedule', {}, []);
  page2.onLoad({ projectId, id: created.scheduleId, mode: 'business' });
  await wait(60);
  page2.retryPending();
  await wait(80);
  assert.equal(env.db.data.schedules[created.scheduleId].version, 2, '同号改派重试不得再次递增版本');
  assert.equal(env.storage.has(PENDING_KEY), false);

  // 取消：响应丢失 → 重建 → 同号重试
  env.drop.action = 'cancelSchedule';
  env.drop.remaining = 1;
  const detail1 = loadPage('schedule-detail/schedule-detail', {}, ui1);
  detail1.onLoad({ projectId, id: created.scheduleId, mode: 'business' });
  await wait();
  detail1.cancel();
  await wait(10);
  ui1.find(item => item.type === 'modal').success({ confirm: true, content: '计划取消' });
  await wait(80);
  assert.equal(env.db.data.schedules[created.scheduleId].status, 'cancelled');
  assert.equal(detail1.data.pendingCancel.state, 'unknown');
  const cancelSnapshot = JSON.parse(env.storage.get(PENDING_KEY));
  assert.equal(cancelSnapshot.action, 'cancel');

  const detail2 = loadPage('schedule-detail/schedule-detail', {}, []);
  detail2.onLoad({ projectId, id: created.scheduleId, mode: 'business' });
  await wait(60);
  assert.equal(detail2.data.pendingCancel.state, 'unknown');
  detail2.retryCancel();
  await wait(80);
  assert.equal(env.db.data.schedules[created.scheduleId].version, 3, '同号取消重试不得再次递增版本');
  assert.equal(env.storage.has(PENDING_KEY), false);
  const revisions = await env.call('openid-manager', 'listScheduleRevisions', { projectId, scheduleId: created.scheduleId });
  assert.deepEqual(revisions.revisions.map(item => item.changeType), ['create', 'reassign', 'cancel']);
});

test('会话隔离：不同账号不展示不发送旧负载，畸形缓存阻断且不被清除', async () => {
  const env = setup();
  const { projectId, workerUserId } = await seedProject(env);
  resetModules();
  installProof([projectId]);
  env.setOpenid('openid-manager');
  env.drop.action = 'createSchedule';
  env.drop.remaining = 1;
  const ui1 = [];
  const page1 = loadPage('schedule/schedule', {}, ui1);
  page1.onLoad({ projectId, mode: 'business' });
  await wait();
  page1.data.form.content = '管家未决安排';
  page1.data.form.workerId = workerUserId;
  page1.save();
  await wait(80);
  const snapshot = JSON.parse(env.storage.get(PENDING_KEY));
  const schedulesBefore = Object.keys(env.db.data.schedules || {}).length;

  // 换账号（师傅）进入同一项目的新增页：不得展示或发送管家的未决负载
  env.setOpenid('openid-worker');
  const page2 = loadPage('schedule/schedule', {}, []);
  page2.onLoad({ projectId, mode: 'business' });
  await wait(60);
  assert.equal(page2.data.pendingRequest, null);
  page2.data.form.content = '师傅不应提交';
  page2.data.form.workerId = workerUserId;
  page2.save();
  await wait(40);
  assert.equal(Object.keys(env.db.data.schedules || {}).length, schedulesBefore);
  assert.equal(JSON.parse(env.storage.get(PENDING_KEY)).userId, snapshot.userId, '不得覆盖其他账号的未决记录');

  // 畸形缓存：阻断写入，保持原样
  env.storage.set(PENDING_KEY, '{broken');
  env.setOpenid('openid-manager');
  const page3 = loadPage('schedule/schedule', {}, []);
  page3.onLoad({ projectId, mode: 'business' });
  await wait(60);
  assert.equal(page3.data.errorKind, 'blocking');
  page3.data.form.content = '不应发送';
  page3.save();
  await wait(40);
  assert.equal(env.storage.get(PENDING_KEY), '{broken');
  assert.equal(Object.keys(env.db.data.schedules || {}).length, schedulesBefore);
});

// ========== R1：未决槽位按具体请求占用（真实服务交叉动作） ==========

test('R1 交叉动作：创建结果未知时取消另一安排零发送，占用记录不变', async () => {
  const env = setup();
  const { projectId, workerUserId } = await seedProject(env);
  resetModules();
  installProof([projectId]);
  env.setOpenid('openid-manager');
  const existing = await env.call('openid-manager', 'createSchedule', {
    projectId, requestId: 'req-r1-existing',
    form: { stage: '水电隐蔽工程', trade: '水电', workerUserId, startDate: '2026-11-02', endDate: '2026-11-02', expectedDate: '2026-11-02', restDays: [], content: '已有安排' }
  });
  env.drop.action = 'createSchedule';
  env.drop.remaining = 1;
  const createPage = loadPage('schedule/schedule', {}, []);
  createPage.onLoad({ projectId, mode: 'business' });
  await wait();
  createPage.data.form.content = '交叉创建';
  createPage.data.form.workerId = workerUserId;
  createPage.save();
  await wait(80);
  assert.equal(createPage.data.pendingRequest.state, 'unknown');
  const before = env.storage.get(PENDING_KEY);
  const scheduleCount = Object.keys(env.db.data.schedules).length;

  const detailPage = loadPage('schedule-detail/schedule-detail', {}, []);
  detailPage.onLoad({ projectId, id: existing.scheduleId, mode: 'business' });
  await wait();
  assert.equal(detailPage.data.pendingCancel, null, '其他请求的未决记录不得展示为取消');
  detailPage.cancel();
  await wait(10);
  detailPage.uiCalls.find(item => item.type === 'modal').success({ confirm: true, content: '交叉取消' });
  await wait(60);
  assert.equal(env.storage.get(PENDING_KEY), before, '占用记录字节不得变化');
  assert.equal(Object.keys(env.db.data.schedules).length, scheduleCount);
  assert.equal(env.db.data.schedules[existing.scheduleId].status, 'active');
  assert.equal(detailPage.data.errorKind, 'blocking');
});

// ========== R2：业务分页世代/日期/失权 ==========

test('R2 分页：切日期后旧第二页不追加，移出成员后的分页拒绝清空业务展示', async () => {
  const env = setup();
  const { projectId, workerUserId } = await seedProject(env);
  resetModules();
  installProof([projectId]);
  // 21 条同日安排（创建后取消，历史仍可分页）
  for (let i = 0; i < 21; i++) {
    const created = await env.call('openid-manager', 'createSchedule', {
      projectId, requestId: `synthetic-page-create-${i}`,
      form: { stage: '水电隐蔽工程', trade: '水电', workerUserId, startDate: '2026-11-02', endDate: '2026-11-02', expectedDate: '2026-11-02', restDays: [], content: `合成分页安排${i}` }
    });
    await env.call('openid-manager', 'cancelSchedule', { projectId, scheduleId: created.scheduleId, expectedVersion: 1, requestId: `synthetic-page-cancel-${i}`, reason: '合成历史数据' });
  }
  env.setOpenid('openid-worker');
  const page = loadPage('project/project', {}, []);
  page.onLoad({ id: projectId, mode: 'business' });
  page.setData({ selectedDate: '2026-11-02' });
  page.onShow();
  await wait(80);
  assert.equal(page.data.schedules.length, 20);
  assert.equal(page.data.pagination.hasMore, true);

  const original = global.wx.cloud.callFunction;
  let release;
  global.wx.cloud.callFunction = async args => {
    const response = await original(args);
    if (args.data.action === 'listSchedules' && args.data.cursor) await new Promise(resolve => { release = resolve; });
    return response;
  };
  page.loadMoreCloud();
  await wait(80);
  assert.equal(typeof release, 'function');
  page.changeDate({ detail: { value: '2026-11-03' } });
  await wait(80);
  assert.equal(page.data.schedules.length, 0);
  release();
  await wait(80);
  assert.equal(page.data.schedules.length, 0, '旧第二页不得追加到新日期');
  assert.equal(page.data.error, '');
  global.wx.cloud.callFunction = original;

  // 正常第二页：恢复原日期后追加且不重复
  page.changeDate({ detail: { value: '2026-11-02' } });
  await wait(80);
  assert.equal(page.data.schedules.length, 20);
  page.loadMoreCloud();
  await wait(80);
  assert.equal(page.data.schedules.length, 21);
  assert.equal(new Set(page.data.schedules.map(item => item.id)).size, 21);
  assert.equal(page.data.pagination.hasMore, false);

  // 移出成员后分页被拒绝：服务端证明拒绝，页面清空展示与权限
  page.changeDate({ detail: { value: '2026-11-02' } });
  await wait(120);
  assert.equal(page.data.schedules.length, 20);
  assert.equal(page.data.loading, false);
  assert.equal(page.data.pagination.hasMore, true);
  await env.call('openid-manager', 'removeMember', { projectId, userId: workerUserId });
  await assert.rejects(
    env.call('openid-worker', 'listSchedules', { projectId, date: '2026-11-02', cursor: '20', limit: 20 }),
    error => error && error.code === 'NO_ACCESS'
  );
  page.loadMoreCloud();
  await wait(120);
  assert.equal(page.data.error, '当前微信账号不是该项目成员。');
  assert.equal(page.data.project, null);
  assert.equal(page.data.schedules.length, 0);
  assert.equal(page.data.canManage, false);
  assert.equal(page.data.roleText, '');
  assert.equal(page.data.pagination.hasMore, false);
});

// ========== R3：日期差异确认随请求与重试保持 ==========

test('R3 日期确认：未确认被服务拒绝，确认后成功；响应丢失恢复保持确认且只生效一次', async () => {
  const env = setup();
  const { projectId, workerUserId } = await seedProject(env);
  resetModules();
  installProof([projectId]);
  env.setOpenid('openid-manager');

  const page = loadPage('schedule/schedule', {}, []);
  page.onLoad({ projectId, mode: 'business' });
  await wait();
  Object.assign(page.data.form, { workerId: workerUserId, content: '日期差异安排', start: '2026-11-02', end: '2026-11-02', expected: '2026-11-03' });
  page.setData({ expectedDateMismatch: true, expectedConfirmed: false });
  page.save();
  await wait(80);
  assert.equal(Object.keys(env.db.data.schedules || {}).length, 0, '未确认必须被服务端拒绝');
  assert.match(page.data.error, /预计|确认/);
  assert.equal(env.storage.has(PENDING_KEY), false, '明确拒绝后终结本请求');

  page.setData({ expectedConfirmed: true });
  page.data.form.content = '日期差异安排（已确认）';
  page.save();
  await wait(80);
  assert.equal(Object.keys(env.db.data.schedules).length, 1);
  assert.equal(env.storage.has(PENDING_KEY), false);

  // 响应丢失：确认事实必须随快照保存，重建后同号重试只生效一次
  env.drop.action = 'createSchedule';
  env.drop.remaining = 1;
  const lost = loadPage('schedule/schedule', {}, []);
  lost.onLoad({ projectId, mode: 'business' });
  await wait();
  Object.assign(lost.data.form, { workerId: workerUserId, content: '响应丢失的日期差异', start: '2026-11-05', end: '2026-11-05', expected: '2026-11-06' });
  lost.setData({ expectedDateMismatch: true, expectedConfirmed: true });
  lost.save();
  await wait(80);
  assert.equal(lost.data.pendingRequest.state, 'unknown');
  const snapshot = JSON.parse(env.storage.get(PENDING_KEY));
  assert.equal(snapshot.payload.expectedConfirmed, true);

  const restored = loadPage('schedule/schedule', {}, []);
  restored.onLoad({ projectId, mode: 'business' });
  await wait(60);
  assert.equal(restored.data.expectedConfirmed, true, '恢复后确认值保持');
  assert.equal(restored.data.pendingRequest.requestId, snapshot.requestId);
  restored.retryPending();
  await wait(80);
  assert.equal(Object.keys(env.db.data.schedules).length, 2, '同号重试只产生一次效果');
  assert.equal(env.storage.has(PENDING_KEY), false);
});

// ===== 普通预览 C 在既有端到端链路上的联动回归（真实服务 + 内存 DB） =====

test('普通预览C：详情页限定验证经既有服务返回NO_ACCESS，安排仍v1且无新增历史', async () => {
  const env = setup();
  const { projectId, workerUserId } = await seedProject(env, { projectName: '虚构测试 · 施工安排闭环 A' });
  const created = await env.call('openid-manager', 'createSchedule', {
    projectId, requestId: 'req-preview-c-create',
    form: { stage: '水电隐蔽工程', trade: '水电', workerUserId,
      startDate: '2026-09-25', endDate: '2026-09-27', expectedDate: '2026-09-27',
      restDays: [], content: '本轮闭环安排' }
  });
  const control = await env.call('openid-owner', 'createProject', { name: '虚构测试 · 施工安排闭环 B' });
  resetModules();
  installProof([projectId]);
  installCheckProof([projectId, control.projectId]);
  env.setOpenid('openid-worker');
  const uiCalls = [];
  const page = loadPage('schedule-detail/schedule-detail', {}, uiCalls);
  page.onLoad({ projectId, id: created.scheduleId, mode: 'business' });
  await wait();
  assert.equal(page.data.mvpCancelCheckVisible, true);
  assert.equal(page.data.canManage, false);
  const before = env.calls.length;
  await page.verifyCancelDenied();
  assert.equal(env.calls.length, before, '确认前零发送');
  const modal = uiCalls.find(item => item.type === 'modal');
  assert.ok(modal, '应弹出说明影响的确认框');
  await modal.success({ confirm: true });
  await wait(60);
  const sent = env.calls.slice(before).filter(row => row.action === 'cancelSchedule');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].projectId, projectId);
  assert.equal(sent[0].scheduleId, created.scheduleId);
  assert.equal(sent[0].expectedVersion, 1);
  assert.equal(sent[0].reason, '权限拒绝验证');
  assert.match(page.data.mvpCancelCheckResult, /服务端拒绝（候选事实）/);
  const attempt = JSON.parse(env.storage.get('schedule.mvp-cancel-check.v1'));
  assert.equal(attempt.outcome, 'denied');
  assert.equal(attempt.requestId, sent[0].requestId);
  assert.equal(env.db.data.schedules[created.scheduleId].version, 1);
  assert.equal(env.db.data.schedules[created.scheduleId].status, 'active');
  assert.equal(Object.values(env.db.data.schedule_revisions || {}).filter(r => r.scheduleId === created.scheduleId).length, 1);
  assert.equal(Object.values(env.db.data.schedule_receipts || {}).some(r => r.requestId === sent[0].requestId), false);
  // 正常业务入口与权限不受影响：管家仍可读取安排。
  env.setOpenid('openid-manager');
  const ctx = await env.call('openid-manager', 'getScheduleContext', { projectId });
  assert.equal(ctx.isManager, true);
});
