// Explicit artifact check; requires the verified baseline, candidate ZIP and trial frontend.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { mainFromZip } = require('../tests/team-trial-zip-fixture.cjs');
const { createHash } = require('node:crypto');

const root = path.resolve(__dirname, '../..');
const original = 'artifacts/C-rectification-packages-a8c5a3d-20261126/memberAccess-rollback-20261122.zip';
const candidate = 'artifacts/team-trial-owner-create-20261206.zip';
const preview = path.join(root, 'artifacts/team-trial-admission-20261206/miniprogram');
const env = 'cloud1-d8gcq5ag39d847723';
const app = 'wxfb4db1615ac15531';
const digest = text => createHash('sha256').update(text).digest('hex').slice(0, 40);
const owner = 'u_' + digest(app + ':synthetic-owner');
const projectId = 'p_' + '4'.repeat(32);
const project = { _id: projectId, name: '合成试点', scope: 'pilot', ownerUserId: owner, status: 'active' };
const member = { projectId, userId: owner, roles: ['负责人'], trades: [], status: 'active' };
const memberKey = 'project_members/m_' + digest(projectId + ':' + owner);

function fixture(t, file = candidate, projectId = project._id, existingProject = true) {
  const memberKey = 'project_members/m_' + digest(projectId + ':' + owner);
  const bindings = { TCB_ENV: env, TEAM_TRIAL_LIST_PROJECT_ID: projectId, TEAM_TRIAL_LIST_OWNER_ID: owner,
    TEAM_TRIAL_CREATE_UNTIL: '' };
  for (const [name, value] of Object.entries(bindings)) {
    const previous = process.env[name];
    process.env[name] = value;
    t.after(() => { if (previous === undefined) delete process.env[name]; else process.env[name] = previous; });
  }
  const context = { APPID: app, OPENID: 'synthetic-owner', ENV: env };
  const rows = new Map(Object.entries({
    ['users/' + owner]: { _id: owner, openid: context.OPENID, status: 'active' },
    'app_admins/primary': { userId: owner, status: 'active' },
    ...(existingProject ? { ['projects/' + projectId]: { ...project, _id: projectId }, [memberKey]: { ...member, projectId } } : {}),
    'projects/p_2': { _id: 'p_2', name: project.name, status: 'active', scope: 'identity-test' }
  }));
  const reads = [], writes = [];
  const faults = {};
  const queryCommand = Symbol('queryCommand');
  const compare = (op, value) => ({ [queryCommand]: op, value });
  function matchesCriteria(row, filter) {
    if (filter[queryCommand] === 'or') return filter.value.some(clause => matchesCriteria(row, clause));
    return Object.entries(filter).every(([key, value]) => {
      if (value?.[queryCommand] === 'lt') return row[key] < value.value;
      if (value?.[queryCommand] === 'lte') return row[key] <= value.value;
      return row[key] === value;
    });
  }
  function store(snapshot, pending) { return { collection(name) { return {
    doc(id) { return {
      async get() { reads.push(name + '/' + id); return { data: snapshot.get(name + '/' + id) || null }; },
      async update({ data }) {
        const key = name + '/' + id;
        assert.ok(pending && snapshot.has(key), '事务内更新原记录');
        snapshot.set(key, { ...snapshot.get(key), ...data });
        pending.push(key);
      }
    }; },
    async add({ data }) {
      assert.ok(pending, '只能事务内新增');
      const key = name + '/' + data._id;
      assert.ok(!snapshot.has(key), '不能覆盖已有记录');
      if (faults.failAdd === name) throw new Error('synthetic write interruption');
      faults.onAdd?.(name);
      snapshot.set(key, data);
      pending.push(key);
    },
    where(filter) { let skip = 0, limit = Infinity;
      const order = [];
      return { orderBy(field, direction) { order.push([field, direction]); return this; }, skip(n) { skip = n; return this; }, limit(n) { limit = n; return this; }, async get() {
      reads.push(name + '/query');
      if (faults.onQuery) await faults.onQuery(name, filter);
      const matching = [...snapshot].filter(([key, row]) => key.startsWith(name + '/') &&
        matchesCriteria(row, filter)).map(([,row]) => row);
      if (faults.sortQueries) matching.sort((a, b) => {
        for (const [field, direction] of order) {
          if (a[field] === b[field]) continue;
          return (a[field] < b[field] ? -1 : 1) * (direction === 'desc' ? -1 : 1);
        }
        return 0;
      });
      return { data: matching.slice(skip, skip + limit) };
    } }; }
  }; } }; }
  let revision = 0;
  const db = store(rows);
  db.command = { or: clauses => compare('or', clauses), lt: value => compare('lt', value), lte: value => compare('lte', value) };
  db.runTransaction = async work => {
    faults.onTransaction?.();
    if (faults.beforeTransaction) { faults.beforeTransaction(); delete faults.beforeTransaction; }
    const atStart = revision, pending = [], snapshot = new Map(rows);
    const result = await work(store(snapshot, pending));
    if (pending.length) {
      if (revision !== atStart) throw new Error('synthetic commit conflict');
      for (const key of pending) rows.set(key, snapshot.get(key));
      writes.push(...pending);
      revision++;
      if (faults.loseCommit) { delete faults.loseCommit; throw new Error('synthetic commit timeout'); }
    }
    return result;
  };
  const sdk = { init() {}, database: () => db, getWXContext: () => context,
    getTempFileURL() { assert.fail('列表读取不应访问存储'); } };
  const main = mainFromZip(file, sdk);
  return { rows, reads, writes, faults, main, sdk, context, list: (args = {}) => main({ action: 'pilot:listMyProjects', ...args }) };
}

test('原包重现列表不支持，原普通入口在两包回包一致', async t => {
  const next = fixture(t);
  const old = mainFromZip(original, next.sdk);
  assert.equal((await old({ action: 'pilot:listMyProjects' })).code, 'BAD_INPUT');
  for (const action of ['identify', 'listMyProjects']) {
    const before = await old({ action });
    assert.equal(before.ok, true);
    assert.deepEqual(await next.main({ action }), before);
    if (action === 'listMyProjects') assert.deepEqual(before.projects.map(p => p.id), ['p_2']);
  }
});

function trialPages(t, send, frontend = preview) {
  let definition;
  const globals = { Page: fn => { definition = fn; }, getApp: () => ({ globalData: { cloudReady: true } }),
    wx: { getAccountInfoSync: () => ({ miniProgram: { appId: app, envVersion: 'trial' } }),
      cloud: { async callFunction({ name, config, data }) {
        assert.equal(name, 'memberAccess'); assert.equal(config.env, env);
        return { result: await send(data) };
      } } } };
  for (const [name, value] of Object.entries(globals)) {
    const prior = Object.getOwnPropertyDescriptor(global, name);
    global[name] = value;
    t.after(() => { if (prior) Object.defineProperty(global, name, prior); else delete global[name]; });
  }
  const entry = require.resolve(path.join(frontend, 'pages/access/access.js'));
  delete require.cache[entry];
  require(entry);
  return () => {
    const page = { ...definition, data: structuredClone(definition.data), setData(values) { Object.assign(this.data, values); } };
    page.onLoad();
    return page;
  };
}

test('体验版页面首次读取负责人试点，原同名项目隔离，空列表收起建档', async t => {
  const f = fixture(t);
  const calls = [];
  const page = trialPages(t, data => { calls.push(data.action); return f.main(data); })();
  await page.onShow();
  assert.equal(page.data.pilotListStatus, 'ready');
  assert.equal(page.data.identified && page.data.isAdmin, true);
  assert.deepEqual(page.data.projects.map(p => [p.id, p.roleText]), [[projectId, '负责人']]);
  assert.deepEqual(f.reads, ['users/' + owner, 'app_admins/primary', 'projects/' + projectId, memberKey]);
  f.rows.delete('projects/' + projectId);
  await page.loadProjects();
  assert.equal(page.data.pilotListStatus, 'ready');
  assert.deepEqual(page.data.projects, []);
  assert.equal(page.data.pilotCreationStatus, '');
  assert.deepEqual(calls, ['pilot:listMyProjects', 'pilot:listMyProjects']);
});

test('默认关闭、错环境、跨项目和试点写动作在查询前拒绝', async t => {
  const f = fixture(t);
  for (const action of ['createProject', 'identify', 'approveInvitation', 'getMembers', 'saveDemolitionAcceptance']) {
    assert.equal((await f.list({ action: 'pilot:' + action })).code, 'ENTRY_DISABLED');
  }
  assert.equal((await f.list({ projectId: 'p_2' })).code, 'NO_ACCESS');
  f.context.ENV = 'other';
  assert.equal((await f.list()).code, 'ENTRY_DISABLED');
  f.context.ENV = env;
  delete process.env.TEAM_TRIAL_LIST_PROJECT_ID;
  assert.equal((await f.list()).code, 'ENTRY_DISABLED');
  assert.deepEqual(f.reads, []);
});

test('已占用编号、错误归属和失效的负责人关系均收起项目', async t => {
  const f = fixture(t);
  for (const change of [{ scope: 'identity-test' }, { ownerUserId: 'another' }, { status: 'completed' }]) {
    f.rows.set('projects/' + projectId, { ...project, ...change });
    const result = await f.list();
    assert.deepEqual(result.projects, []); assert.equal(result.creationStatus, 'check_config');
  }
  f.rows.set('projects/' + projectId, project);
  for (const change of [{ status: 'inactive' }, { roles: ['管家'] }, { projectId: 'p_2' }]) {
    f.rows.set(memberKey, { ...member, ...change });
    const result = await f.list();
    assert.deepEqual(result.projects, []); assert.equal(result.creationStatus, 'check_config');
  }
});

test('换账号、失去负责人资格及未登记均无法读取项目', async t => {
  const f = fixture(t);
  f.rows.delete('app_admins/primary');
  assert.equal((await f.list()).code, 'NO_ACCESS');
  f.context.OPENID = 'synthetic-other';
  assert.equal((await f.list()).code, 'IDENTITY_UNAVAILABLE');
  const other = 'u_' + digest(app + ':' + f.context.OPENID);
  f.rows.set('users/' + other, { _id: other, openid: f.context.OPENID, status: 'active' });
  f.rows.set('app_admins/primary', { userId: other, status: 'active' });
  assert.equal((await f.list({ expectedActor: owner })).code, 'NO_ACCESS');
  assert.ok(f.reads.every(key => !key.startsWith('projects/')));
});

function registration(t) {
  const f = fixture(t);
  f.rows.delete('projects/' + projectId);
  f.rows.delete(memberKey);
  process.env.TEAM_TRIAL_CREATE_UNTIL = new Date(Date.now() + 60000).toISOString();
  f.create = (extra = {}) => f.main({ action: 'pilot:createProject', expectedActor: owner, name: '试点甲', ...extra });
  return f;
}

function verifyRegistration(f) {
  const [projectKey, memberRow, auditKey] = f.writes;
  assert.equal(f.writes.length, 3);
  assert.equal(projectKey, 'projects/' + projectId);
  assert.equal(memberRow, memberKey);
  assert.ok(auditKey.startsWith('audit_events/'));
  const p = f.rows.get(projectKey), m = f.rows.get(memberRow), a = f.rows.get(auditKey);
  assert.deepEqual([p.name, p.scope, p.ownerUserId, p.version, p.status], ['试点甲', 'pilot', owner, 1, 'active']);
  assert.ok([p.scheduleWriteMode, p.issueWriteMode, p.stageAcceptanceWriteMode, p.siteRecordWriteMode]
    .every(mode => mode === 'maintenance'));
  assert.deepEqual([m.projectId, m.userId, m.roles, m.status], [projectId, owner, ['负责人'], 'active']);
  assert.deepEqual([a.action, a.projectId, a.actorUserId, a.actorRole, a.after.name],
    ['createProject', projectId, owner, '负责人', '试点甲']);
  assert.equal(f.rows.get('projects/p_2').scope, 'identity-test');
}

for (const lost of [false, true]) {
  test(lost ? '手机丢失建档回执，退出重进只读找回原号' : '实际体验页连点建档，回读详情并重进同一项目', async t => {
    const f = registration(t), calls = [];
    const open = trialPages(t, async event => {
      calls.push(event.action);
      const result = await f.main(event);
      if (lost && event.action === 'pilot:createProject' && result.ok) throw new Error('模拟手机收件超时');
      return result;
    });
    const first = open();
    await first.onShow();
    assert.equal(first.data.pilotCreationStatus, 'available');
    first.input({ currentTarget: { dataset: { field: 'pilotName' } }, detail: { value: '试点甲' } });
    await Promise.all([first.createProject(), first.createProject()]);
    if (lost) assert.equal(first.data.error, '模拟手机收件超时');
    else {
      assert.equal(first.data.error, '');
      assert.equal(first.data.selectedProject.id, projectId);
      assert.equal(first.data.pilotCanAssignManager, false);
      assert.equal(first.data.members[0].roleText, '负责人');
    }
    first.onUnload();
    const second = open();
    await second.onShow();
    assert.deepEqual(second.data.projects.map(p => [p.id, p.name]), [[projectId, '试点甲']]);
    await second.selectProject({ currentTarget: { dataset: { id: projectId } } });
    assert.equal(second.data.selectedProject.id, projectId);
    assert.equal(second.data.pilotCreationStatus, '');
    assert.equal(calls.filter(x => x === 'pilot:createProject').length, 1);
    verifyRegistration(f);
  });
}

test('两端同时建档及已提交丢回执只产生一套记录', async t => {
  const f = registration(t);
  f.faults.loseCommit = true;
  const results = await Promise.all([f.create(), f.create()]);
  assert.ok(results.every(r => r.ok && r.projectId === projectId && r.name === '试点甲'));
  const replay = await f.create({ name: '迟到的新名称' });
  assert.equal(replay.reused, true);
  assert.equal(replay.name, '试点甲');
  verifyRegistration(f);
});

test('错人、编号占用、错项目、空名称、事务前失权及到期均不产生新记录', async t => {
  const f = registration(t);
  for (const action of ['pilot:assignManager', 'pilot:requestBindingNumber', 'pilot:createInvitation',
    'pilot:approveInvitation', 'pilot:saveDemolitionAcceptance']) {
    assert.equal((await f.main({ action, projectId, expectedActor: owner })).code, 'ENTRY_DISABLED');
  }
  assert.deepEqual(f.reads, []);
  const identity = await f.main({ action: 'pilot:identify' });
  assert.equal(identity.actorUserId, owner);
  assert.equal((await f.create({ expectedActor: 'other' })).code, 'PILOT_ACCOUNT_CHANGED');
  assert.equal((await f.create({ projectId: 'p_2' })).code, 'NO_ACCESS');
  assert.equal((await f.create({ name: ' ' })).code, 'BAD_INPUT');
  f.rows.set('projects/' + projectId, { ...project, scope: 'identity-test' });
  assert.equal((await f.create()).code, 'NO_ACCESS');
  assert.equal(f.rows.get('projects/' + projectId).scope, 'identity-test');
  f.rows.delete('projects/' + projectId);
  f.faults.beforeTransaction = () => f.rows.delete('app_admins/primary');
  assert.equal((await f.create()).code, 'NO_ACCESS');
  f.rows.set('app_admins/primary', { userId: owner, status: 'active' });
  const cutoff = Date.parse(process.env.TEAM_TRIAL_CREATE_UNTIL);
  f.faults.beforeTransaction = () => { t.mock.method(Date, 'now', () => cutoff); };
  assert.equal((await f.create()).code, 'ENTRY_DISABLED');
  assert.deepEqual(f.writes, []);
});

test('审计写入失败时整个事务撤销，恢复后按原项目号建档', async t => {
  const f = registration(t);
  f.faults.failAdd = 'audit_events';
  assert.equal((await f.create()).code, 'SERVER_ERROR');
  assert.deepEqual(f.writes, []);
  assert.equal(f.rows.has(memberKey) || f.rows.has('projects/' + projectId), false);
  delete f.faults.failAdd;
  assert.equal((await f.create()).ok, true);
  verifyRegistration(f);
});

const managerCandidate = 'artifacts/team-trial-first-manager.zip';
const firstPilotId = 'p_0000000000000000000000000000000f';
if (process.env.TEAM_TRIAL_DAILY_BASELINE_ZIP) test('原常驻包：同项目排工可读，历史列表、今日汇总与照片未接入', async t => {
  const f = fixture(t, process.env.TEAM_TRIAL_DAILY_BASELINE_ZIP, firstPilotId);
  const read = action => f.main({ action: 'pilot:' + action, projectId: firstPilotId, expectedActor: owner });
  const schedule = await read('getFirstSchedule');
  assert.equal(schedule.ok, true, schedule.message);
  assert.equal(schedule.project.id, firstPilotId);
  assert.notEqual(schedule.recordReadable, true);
  for (const action of ['listSiteRecords', 'getTodayTradeReport', 'getSiteRecordMediaAccess']) {
    assert.equal((await read(action)).code, 'PILOT_READ_ONLY');
  }
  assert.deepEqual(f.writes, []);
});
const managerId = 'u_' + digest(app + ':synthetic-manager');
const workerCandidate = process.env.TEAM_TRIAL_WORKER_ZIP || 'artifacts/team-trial-first-demolition-invite.zip';
const workerId = 'u_' + digest(app + ':synthetic-worker');

const memberReadCandidate = 'artifacts/team-trial-member-read-20261207.zip';
function ongoingReads(t, file = memberReadCandidate) {
  const f = fixture(t, file, firstPilotId);
  for (const key of ['TEAM_TRIAL_LIST_PROJECT_ID', 'TEAM_TRIAL_LIST_OWNER_ID', 'TEAM_TRIAL_CREATE_UNTIL']) delete process.env[key];
  f.rows.get('projects/' + firstPilotId).pilotManagerUserId = managerId;
  for (const [name, role, trades] of [['manager','管家',[]], ['worker','师傅',['拆改']]]) {
    const uid = 'u_' + digest(app + ':synthetic-' + name);
    f.rows.set('users/' + uid, { _id: uid, openid: 'synthetic-' + name, status: 'active' });
    f.rows.set('project_members/m_' + digest(firstPilotId + ':' + uid), { projectId: firstPilotId,
      userId: uid, roles: [role], trades, status: 'active' });
  }
  return f;
}

test('首笔拆改常驻只读：三人可读空表和原安排，错绑、退册及写动作均拒绝', async t => {
  const f = ongoingReads(t, 'artifacts/team-trial-standing-schedule-read-20261207.zip');
  const request = {action:'pilot:getFirstSchedule', projectId:firstPilotId};
  const pilot = f.rows.get('projects/' + firstPilotId);
  const first = {_id:'s_synthetic_first', projectId:firstPilotId, stage:'拆改', trade:'拆改',
    workerUserId:workerId, content:'合成拆改', version:1};
  for (const [name, id, role] of [['owner',owner,'负责人'], ['manager',managerId,'管家'], ['worker',workerId,'师傅']]) {
    f.context.OPENID = 'synthetic-' + name;
    delete pilot.pilotFirstScheduleId;
    const query = {...request, expectedActor:id};
    const detail = await f.main({...query, action:'pilot:getMembers'});
    assert.equal(detail.members.length, 3);
    const empty = await f.main(query);
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.project.roles, [role]);
    assert.equal(empty.schedule, null);
    assert.equal(empty.canCreate, false);
    assert.deepEqual(empty.workers, []);
    pilot.pilotFirstScheduleId = first._id;
    f.rows.set('schedules/' + first._id, first);
    const saved = await f.main(query);
    assert.equal(saved.schedule.id, first._id);
    assert.equal(saved.schedule.content, first.content);
    assert.equal(saved.canCreate, false);
    for (const action of ['pilot:createFirstSchedule', 'pilot:getFirstScheduleReceipt']) {
      assert.equal((await f.main({...query, action})).code, 'PILOT_READ_ONLY');
    }
  }
  const query = {...request, expectedActor:workerId};
  for (const change of [{projectId:'p_2'}, {_id:'s_other'}, {stage:'砌墙'}, {trade:'泥瓦'}]) {
    f.rows.set('schedules/' + first._id, {...first, ...change});
    assert.equal((await f.main(query)).code, 'NO_ACCESS');
  }
  f.rows.set('schedules/' + first._id, first);
  assert.equal((await f.main({...query,projectId:'p_2'})).code, 'NO_ACCESS');
  assert.equal((await f.main({...query,expectedActor:owner})).code, 'PILOT_ACCOUNT_CHANGED');
  f.rows.get('project_members/m_' + digest(firstPilotId + ':' + workerId)).status = 'removed';
  assert.equal((await f.main(query)).code, 'NO_ACCESS');
  assert.deepEqual(f.writes, []);
});

test('常驻只读：三人用原体验页首次、重读、退出重进均读同号与岗位，原包复现故障', async t => {
  const f = ongoingReads(t);
  const old = mainFromZip(original, f.sdk);
  const open = trialPages(t, e => f.main(e));
  for (const [name, role, trade] of [['owner','负责人',''], ['manager','管家',''], ['worker','师傅','拆改']]) {
    f.context.OPENID = 'synthetic-' + name;
    assert.equal((await old({ action: 'pilot:listMyProjects' })).code, 'BAD_INPUT');
    for (let visit = 0; visit < 2; visit++) {
      const page = open(); await page.onShow(); await page.loadProjects();
      assert.deepEqual(page.data.projects.map(p => p.id), [firstPilotId]);
      await page.selectProject({currentTarget:{dataset:{id:firstPilotId}}});
      assert.equal(page.data.error, '');
      assert.equal(page.data.selectedProject.roleText, role);
      assert.equal(page.data.selectedProject.tradeText, trade);
      assert.equal(page.data.members.length, 3);
      page.onUnload();
    }
  }
  assert.deepEqual(f.writes, []);
});

test('常驻只读：移出、错账号、错项目、失权、未登记及临时写动作均得到隔离', async t => {
  const f = ongoingReads(t);
  const detail = {action:'pilot:getMembers', projectId:firstPilotId, expectedActor:workerId};
  f.context.OPENID = 'synthetic-worker';
  assert.equal((await f.main({...detail,expectedActor:owner})).code,'PILOT_ACCOUNT_CHANGED');
  assert.equal((await f.main({...detail,projectId:'p_2'})).code,'NO_ACCESS');
  assert.equal((await f.main({...detail,action:'pilot:listInvitations'})).code,'NO_ACCESS');
  f.rows.get('project_members/m_' + digest(firstPilotId + ':' + workerId)).status = 'removed';
  assert.deepEqual((await f.list()).projects, []);
  assert.equal((await f.main(detail)).code,'NO_ACCESS');
  f.context.OPENID = 'synthetic-manager';
  f.rows.get('projects/' + firstPilotId).pilotManagerUserId = owner;
  assert.equal((await f.list()).code,'NO_ACCESS');
  f.context.OPENID = 'synthetic-unregistered';
  assert.equal((await f.list()).code,'IDENTITY_UNAVAILABLE');
  f.context.OPENID = 'synthetic-owner';
  for (const action of ['createProject','assignManager','createInvitation','applyInvitation','approveInvitation','requestBindingNumber','saveDemolitionAcceptance']) {
    assert.equal((await f.main({action:'pilot:' + action})).code,'PILOT_READ_ONLY');
  }
  const old = mainFromZip(original,f.sdk);
  for (const action of ['identify','listMyProjects']) assert.deepEqual(await f.main({action}),await old({action}));
  f.context.ENV = 'other'; assert.equal((await f.list()).code,'ENTRY_DISABLED');
  assert.deepEqual(f.writes, []);
});

test('常驻只读：管家成员翻页，只返回未到期的本项目申请；重读失败后原页可恢复', async t => {
  const f = ongoingReads(t);
  f.context.OPENID = 'synthetic-manager';
  for (let n = 0; n < 21; n++) {
    const uid = 'u_' + digest('extra-' + n);
    f.rows.set('project_members/m_' + digest(firstPilotId + ':' + uid), {projectId:firstPilotId,
      userId:uid,status:'active',roles:['师傅'],trades:['泥瓦']});
  }
  for (const [id, p, expiry] of [['current',firstPilotId,60000],['past',firstPilotId,-1],['elsewhere','p_2',60000]]) {
    f.rows.set('invitations/' + id, {_id:id,projectId:p,status:'requested',role:'师傅',trades:['泥瓦'],
      applicantUserId:workerId,expiresAt:new Date(Date.now()+expiry).toISOString()});
  }
  let fail = true;
  const page = trialPages(t, e => {
    if (fail) throw new Error('synthetic read timeout');
    return f.main(e);
  })();
  await page.onShow();
  assert.notEqual(page.data.pilotListStatus, 'ready');
  fail = false; await page.loadProjects();
  await page.selectProject({currentTarget:{dataset:{id:firstPilotId}}});
  assert.equal(page.data.members.length,24);
  assert.equal(new Set(page.data.members.map(row => row.id)).size,24);
  assert.deepEqual(page.data.invitations.map(row => row.id),['current']);
  assert.deepEqual(f.writes,[]);
});

function workerWindow(t, file = workerCandidate) {
  const f = fixture(t, file, firstPilotId);
  for (const [name, value] of Object.entries({ TEAM_TRIAL_MANAGER_ID: managerId,
    TEAM_TRIAL_WORKER_UNTIL: new Date(Date.now() + 600000).toISOString(),
    TEAM_TRIAL_WORKER_KEY: require('node:crypto').randomBytes(32).toString('hex') })) {
    const old = process.env[name]; process.env[name] = value;
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
  }
  f.rows.set('users/' + managerId, { _id: managerId, openid: 'synthetic-manager', status: 'active' });
  f.rows.set('project_members/m_' + digest(firstPilotId + ':' + managerId), {
    projectId: firstPilotId, userId: managerId, status: 'active', roles: ['管家'], trades: [] });
  f.rows.set('projects/' + firstPilotId, { ...project, _id: firstPilotId, pilotManagerUserId: managerId,
    version: 2, scheduleEpoch: 2, scheduleWriteMode: 'maintenance', siteRecordWriteMode: 'maintenance',
    issueWriteMode: 'maintenance', stageAcceptanceWriteMode: 'maintenance' });
  f.as = name => { f.context.OPENID = 'synthetic-' + name; };
  f.call = (action, args = {}) => f.main({ action: 'pilot:' + action,
    expectedActor: 'u_' + digest(app + ':' + f.context.OPENID), ...args });
  f.events = action => [...f.rows].filter(([k,v]) => k.startsWith('audit_events/') && v.action === action);
  return f;
}

if (process.env.TEAM_TRIAL_PRIMARY_ZIP) {
  const primaryId = 'u_' + digest(app + ':synthetic-primary');
  // This trial uses the issued frontend and its matching ZIP. Paging tests use a different project.
  const daily = 'artifacts/daily-history-compile-05db686e/memberAccess-daily-read.zip';
  const frontend = path.join(root, 'artifacts/daily-history-compile-05db686e/frontend/miniprogram');
  const scheduleId = 's_synthetic_first';
  const pilotKey = 'projects/' + firstPilotId;
  const memberPath = id => 'project_members/m_' + digest(firstPilotId + ':' + id);
  const invite = { projectId: firstPilotId, role: '主业主', trades: [] };

  function primaryWindow(t) {
    const f = workerWindow(t, process.env.TEAM_TRIAL_PRIMARY_ZIP);
    for (const [k, value] of Object.entries({
      TEAM_TRIAL_PRIMARY_PROJECT_VERSION: '4', TEAM_TRIAL_PRIMARY_SCHEDULE_ID: scheduleId,
      TEAM_TRIAL_PRIMARY_KEY: require('node:crypto').randomBytes(32).toString('hex'),
      TEAM_TRIAL_PRIMARY_UNTIL: new Date(Date.now() + 600000).toISOString()
    })) {
      const old = process.env[k];
      process.env[k] = value;
      t.after(() => { if (old === undefined) delete process.env[k]; else process.env[k] = old; });
    }
    Object.assign(f.rows.get(pilotKey), { version: 4, scheduleEpoch: 4, pilotFirstScheduleId: scheduleId,
      demolitionVersion: 1, demolitionStatus: 'applied' });
    f.rows.set('users/' + workerId, { _id: workerId, openid: 'synthetic-worker', status: 'active' });
    f.rows.set(memberPath(workerId), { userId: workerId, projectId: firstPilotId, status: 'active', roles: ['师傅'], trades: ['拆改'] });
    f.rows.set('schedules/' + scheduleId, { _id: scheduleId, projectId: firstPilotId, status: 'active',
      version: 1, stage: '拆改', trade: '拆改', workerUserId: workerId });
    f.rows.set('stage_acceptance_history/first', { projectId: firstPilotId, version: 1, status: 'applied', media: [1,2,3] });
    for (const date of ['2026-12-08', '2026-12-10']) f.rows.set('site_records/' + date, { projectId: firstPilotId, date });
    for (let i = 1; i <= 9; i++) f.rows.set('media_assets/' + i, { projectId: firstPilotId, sha256: digest('media' + i) });
    f.as('manager');
    return f;
  }

  for (const registered of [false, true]) test('主业主入组：日常页面申请、管家核准、恢复常驻后重进，已有账号=' + registered, async t => {
    const f = primaryWindow(t);
    if (registered) f.rows.set('users/' + primaryId, { _id: primaryId, openid: 'synthetic-primary', status: 'active' });
    const originalRows = structuredClone(f.rows);
    const open = trialPages(t, e => f.main(e), frontend);
    const select = page => page.selectProject({ currentTarget: { dataset: { id: firstPilotId } } });
    const input = (page, field, value) => page.input({ currentTarget: { dataset: { field } }, detail: { value } });
    const manager = open();
    await manager.onShow();
    await select(manager);
    assert.equal(manager.data.members.length, 3, manager.data.error);
    manager.changeRole({ detail: { value: manager.data.roleOptions.indexOf('主业主') } });
    await manager.createInvitation();
    const code = manager.data.issuedCode;
    assert.match(code, /^[0-9A-F]{18}$/);
    await manager.createInvitation();
    assert.equal(manager.data.issuedCode, code);
    f.as('primary');
    const applicant = open();
    await applicant.onShow();
    await applicant.identify();
    assert.equal(f.rows.has('users/' + primaryId), registered);
    input(applicant, 'invitationCode', code);
    await applicant.applyInvitation();
    assert.equal(applicant.data.error, '');
    await applicant.loadProjects();
    assert.deepEqual(applicant.data.projects, []);
    assert.equal((await f.call('getMembers', { projectId: firstPilotId })).code, 'NO_ACCESS');
    await applicant.requestNumber();
    assert.match(applicant.data.bindingNumber, /^\d{10}$/);
    f.as('manager');
    await manager.loadProjects();
    const [pending] = manager.data.invitations;
    assert.equal(pending.role, '主业主');
    assert.deepEqual(pending.trades, []);
    input(manager, 'applicantNumber', applicant.data.bindingNumber);
    if (registered) f.faults.loseCommit = true;
    await manager.approveInvitation({ currentTarget: { dataset: { id: pending.id } } });
    if (registered) await manager.loadProjects();
    assert.equal(manager.data.members.length, 4, manager.data.error);
    assert.equal(manager.data.invitations.length, 0);
    assert.equal(f.rows.get(pilotKey).primaryOwnerUserId, primaryId);
    assert.equal(f.rows.get(pilotKey).version, 5);
    assert.equal(f.rows.get('users/' + primaryId).trialPrimaryBindingHash, null);
    assert.equal(f.events('registerIdentity').length, registered ? 0 : 1);
    for (const a of ['createInvitation','applyInvitation','requestBindingNumber','approveInvitation']) assert.equal(f.events(a).length, 1);
    for (const [key, row] of originalRows) {
      if (key !== pilotKey && key !== 'users/' + primaryId) assert.deepEqual(f.rows.get(key), row);
    }
    assert.deepEqual(f.rows.get(pilotKey), { ...originalRows.get(pilotKey), version: 5, scheduleEpoch: 5, primaryOwnerUserId: primaryId });
    const mark = f.writes.length;
    assert.equal((await f.call('createInvitation', invite)).ok, false);
    f.as('primary');
    const joined = open();
    await joined.onShow();
    await select(joined);
    assert.equal(joined.data.selectedProject.roleText, '主业主');
    f.main = mainFromZip(daily, f.sdk);
    for (const [account, role] of [['primary','主业主'], ['worker','师傅'], ['manager','管家'], ['owner','负责人']]) {
      f.as(account);
      const page = open();
      await page.onShow();
      await select(page);
      assert.equal(page.data.selectedProject?.roleText, role, page.data.error);
      assert.equal(page.data.members.length, 4);
    }
    assert.equal(f.writes.length, mark);
  });

  test('主业主入组：拒绝错项目、错岗位、非管家、错误编号、资格变化、过期和写入中断', async t => {
    const f = primaryWindow(t);
    const denied = async (action, data) => {
      const before = f.writes.length;
      assert.equal((await f.call(action, data)).ok, false, action);
      assert.equal(f.writes.length, before);
    };
    await denied('createInvitation', { ...invite, projectId: 'p_2' });
    await denied('createInvitation', { ...invite, role: '师傅', trades: ['拆改'] });
    await denied('createInvitation', { ...invite, trades: ['拆改'] });
    await denied('saveDemolitionAcceptance', { projectId: firstPilotId, operation: 'submit' });
    assert.equal((await f.main({ action: 'identify' })).code, 'ENTRY_DISABLED');
    f.as('worker');
    await denied('createInvitation', invite);
    await denied('applyInvitation', { invitationCode: 'wrong' });
    f.as('manager');
    const issued = await f.call('createInvitation', invite);
    f.as('primary');
    await denied('applyInvitation', { invitationCode: 'wrong' });
    assert.equal(f.rows.has('users/' + primaryId), false);
    assert.equal((await f.call('applyInvitation', { invitationCode: issued.invitationCode })).ok, true);
    const number = (await f.call('requestBindingNumber')).bindingNumber;
    f.as('other');
    await denied('applyInvitation', { invitationCode: issued.invitationCode });
    await denied('requestBindingNumber');
    f.as('manager');
    const approve = { projectId: firstPilotId, invitationId: issued.invitationId, applicantNumber: number };
    await denied('approveInvitation', { ...approve, applicantNumber: 'bad' });
    const project = f.rows.get(pilotKey);
    for (const [field, value] of Object.entries({ primaryOwnerUserId: workerId, pilotManagerUserId: owner,
      version: 5, demolitionStatus: 'review', issueWriteMode: 'ready', pilotFirstScheduleId: 's_other' })) {
      const old = project[field];
      project[field] = value;
      await denied('approveInvitation', approve);
      if (old === undefined) delete project[field]; else project[field] = old;
    }
    f.faults.failAdd = 'audit_events';
    await denied('approveInvitation', approve);
    delete f.faults.failAdd;
    const until = Date.parse(process.env.TEAM_TRIAL_PRIMARY_UNTIL);
    f.faults.beforeTransaction = () => t.mock.method(Date, 'now', () => until);
    await denied('approveInvitation', approve);
    assert.equal(f.rows.has(memberPath(primaryId)), false);
    assert.equal(f.rows.get('invitations/' + issued.invitationId).status, 'requested');
    assert.equal(f.events('approveInvitation').length, 0);
  });

  test('主业主入组：两人争用同一邀请及并发核准只产生一份关系', async t => {
    const f = primaryWindow(t);
    const { invitationCode, invitationId } = await f.call('createInvitation', invite);
    const apply = name => {
      const context = { ...f.context, OPENID: 'synthetic-' + name };
      const send = mainFromZip(process.env.TEAM_TRIAL_PRIMARY_ZIP, { ...f.sdk, getWXContext: () => context });
      return send({ action: 'pilot:applyInvitation', expectedActor: 'u_' + digest(app + ':' + context.OPENID), invitationCode });
    };
    const names = ['primary', 'other'];
    const requests = await Promise.all(names.map(apply));
    assert.equal(requests.filter(r => r.ok).length, 1);
    const winner = names[requests.findIndex(r => r.ok)];
    const winnerId = 'u_' + digest(app + ':synthetic-' + winner);
    f.as(winner);
    assert.equal((await f.call('applyInvitation', { invitationCode })).ok, true);
    assert.equal(f.events('registerIdentity').length, 1);
    assert.equal(f.events('applyInvitation').length, 1);
    const applicantNumber = (await f.call('requestBindingNumber')).bindingNumber;
    f.as('manager');
    const approve = () => f.call('approveInvitation', { projectId: firstPilotId, invitationId, applicantNumber });
    const results = await Promise.all([approve(), approve()]);
    assert.equal(results.filter(r => r.ok).length, 1);
    assert.equal(f.events('approveInvitation').length, 1);
    assert.equal(f.rows.get(pilotKey).primaryOwnerUserId, winnerId);
    assert.deepEqual(f.rows.get(memberPath(winnerId)).roles, ['主业主']);
  });
}

for (const registered of [false, true]) {
  test('拆改实包双页面：本人申请、管家核准与重进岗位，已有账号=' + registered, async t => {
    const f = workerWindow(t);
    if (registered) f.rows.set('users/' + workerId, { _id: workerId, openid: 'synthetic-worker', status: 'active' });
    const open = trialPages(t, e => f.main(e));
    const select = page => page.selectProject({ currentTarget: { dataset: { id: firstPilotId } } });
    const fill = (page, field, value) => page.input({ currentTarget: { dataset: { field } }, detail: { value } });
    f.as('manager'); const m = open(); await m.onShow(); await select(m);
    assert.ok(m.data.isManager); await m.createInvitation();
    const code = m.data.issuedCode; assert.match(code, /^[A-F0-9]{18}$/);
    await m.createInvitation(); assert.equal(m.data.issuedCode, code);
    f.as('worker'); const w = open(); await w.onShow(); await w.identify();
    assert.ok(w.data.identified); assert.deepEqual(w.data.projects, []);
    assert.equal(f.rows.has('users/' + workerId), registered);
    fill(w, 'invitationCode', code); await w.applyInvitation(); assert.equal(w.data.error, '');
    await w.loadProjects(); assert.deepEqual(w.data.projects, []);
    assert.equal((await f.call('getMembers', { projectId: firstPilotId })).code, 'NO_ACCESS');
    await w.requestNumber(); assert.match(w.data.bindingNumber, /^\d{10}$/);
    f.as('manager'); await m.loadProjects(); assert.equal(m.data.invitations.length, 1);
    const application = m.data.invitations[0];
    assert.deepEqual([application.applicantLabel,application.role,application.tradeText], ['成员 ' + workerId.slice(-6),'师傅','拆改']);
    fill(m, 'applicantNumber', w.data.bindingNumber);
    await m.approveInvitation({ currentTarget: { dataset: { id: application.id } } });
    assert.equal(m.data.error, ''); assert.equal(m.data.members.length, 3);
    assert.deepEqual(m.data.invitations, []); w.onUnload();
    assert.equal((await f.call('createInvitation', { projectId:firstPilotId,role:'师傅',trades:['拆改'] })).ok,false);
    f.as('worker'); const reopened = open(); await reopened.onShow(); await select(reopened);
    assert.deepEqual([reopened.data.selectedProject.id,reopened.data.selectedProject.roleText,reopened.data.selectedProject.tradeText],
      [firstPilotId,'师傅','拆改']);
    assert.equal(f.events('registerIdentity').length, registered ? 0 : 1);
    for (const a of ['createInvitation','applyInvitation','requestBindingNumber','approveInvitation']) assert.equal(f.events(a).length,1);
    assert.equal(f.rows.get('projects/' + firstPilotId).version,3);
  });
}

test('拆改邀请：跨项目、错工种、错人、到期及写入中断保护原项目', async t => {
  const f=workerWindow(t);
  const input = { projectId: firstPilotId, role:'师傅', trades:['拆改'] };
  f.as('manager');
  assert.equal((await f.call('createInvitation', {...input,projectId:'p_2'})).code,'NO_ACCESS');
  assert.equal((await f.call('createInvitation', {...input,trades:['泥瓦']})).code,'BAD_INPUT');
  assert.equal((await f.call('saveDemolitionAcceptance',input)).code,'ENTRY_DISABLED');
  const invite=await f.call('createInvitation',input);
  f.as('worker');
  assert.equal((await f.call('applyInvitation',{invitationCode:'wrong'})).code,'CODE_INVALID');
  assert.equal(f.rows.has('users/'+workerId),false);
  await f.call('applyInvitation',{invitationCode:invite.invitationCode});
  const number=(await f.call('requestBindingNumber')).bindingNumber;
  f.as('other');
  assert.equal((await f.call('applyInvitation',{invitationCode:invite.invitationCode})).code,'CODE_INVALID');
  assert.equal((await f.call('requestBindingNumber')).code,'NO_ACCESS');
  f.as('manager');
  const approve={ projectId:firstPilotId, invitationId:invite.invitationId, applicantNumber:number };
  assert.equal((await f.call('approveInvitation',{...approve,applicantNumber:'wrong'})).code,'CODE_INVALID');
  f.faults.failAdd='audit_events';
  assert.equal((await f.call('approveInvitation',approve)).ok,false);
  delete f.faults.failAdd;
  const cutoff=Date.parse(process.env.TEAM_TRIAL_WORKER_UNTIL);
  f.faults.beforeTransaction=()=>t.mock.method(Date,'now',()=>cutoff);
  assert.equal((await f.call('approveInvitation',approve)).code,'ENTRY_DISABLED');
  assert.equal(f.rows.get('projects/'+firstPilotId).version,2);
  assert.equal(f.events('approveInvitation').length,0);
  assert.equal(f.rows.get('invitations/'+invite.invitationId).status,'requested');
});
function managerWindow(t) {
  const projectId = firstPilotId;
  const f = fixture(t, managerCandidate, projectId);
  for (const [key, value] of Object.entries({ TEAM_TRIAL_MANAGER_ID: managerId,
    TEAM_TRIAL_MANAGER_UNTIL: new Date(Date.now() + 60000).toISOString() })) {
    const old = process.env[key];
    process.env[key] = value;
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
  f.rows.set('projects/' + projectId, { ...project, _id: projectId, version: 1, scheduleEpoch: 1,
    scheduleWriteMode: 'maintenance', issueWriteMode: 'maintenance',
    stageAcceptanceWriteMode: 'maintenance', siteRecordWriteMode: 'maintenance' });
  f.rows.set('users/' + managerId, { _id: managerId, openid: 'synthetic-manager', status: 'active' });
  f.request = () => f.main({ action: 'pilot:requestBindingNumber', expectedActor: managerId });
  f.assign = bindingNumber => f.main({ action: 'pilot:assignManager', expectedActor: owner, projectId, bindingNumber });
  f.audit = action => [...f.rows].filter(([key, row]) => key.startsWith('audit_events/') && row.action === action);
  return f;
}

for (const lost of [false, true]) {
  test('实际体验页由管家取号、负责人指定、管家重进同号核对岗位' + (lost ? '，指定通知丢失' : ''), async t => {
    const projectId = firstPilotId;
    const f = managerWindow(t), calls = [];
    const open = trialPages(t, async e => {
      calls.push(e.action);
      const r = await f.main(e);
      if (lost && r.ok && e.action === 'pilot:assignManager') throw new Error('模拟已写丢回执');
      return r;
    });
    const select = page => page.selectProject({ currentTarget: { dataset: { id: projectId } } });
    f.context.OPENID = 'synthetic-manager';
    const first = open(); await first.onShow();
    assert.ok(first.data.identified && !first.data.isAdmin && first.data.projects.length === 0);
    await first.requestNumber();
    const number = first.data.bindingNumber;
    assert.match(number, /^\d{10}$/);
    first.onUnload();
    f.context.OPENID = 'synthetic-owner';
    const principal = open(); await principal.onShow(); await select(principal);
    assert.ok(principal.data.pilotCanAssignManager);
    principal.input({ currentTarget: { dataset: { field: 'managerNumber' } }, detail: { value: number } });
    await Promise.all([principal.assignManager(), principal.assignManager()]);
    assert.equal(principal.data.error, lost ? '模拟已写丢回执' : '');
    principal.onUnload();
    const reread = open(); await reread.onShow(); await select(reread);
    assert.equal(reread.data.pilotCanAssignManager, false);
    assert.deepEqual(reread.data.members.map(x => x.roleText), ['负责人','管家']);
    const writes = f.writes.length;
    assert.equal((await f.assign(number)).code, 'NO_ACCESS');
    assert.equal(f.writes.length, writes);
    reread.onUnload();
    f.context.OPENID = 'synthetic-manager';
    const second = open(); await second.onShow(); await select(second);
    assert.equal(second.data.error, '');
    assert.deepEqual([second.data.selectedProject.id, second.data.selectedProject.roleText, second.data.isManager],
      [projectId, '管家', true]);
    assert.equal(calls.filter(a => a === 'pilot:assignManager').length, 1);
    assert.equal(f.audit('requestBindingNumber').length, 1);
    assert.deepEqual(f.audit('assignManager').map(([,a]) => [a.actorRole, a.actorUserId, a.subjectUserId, a.projectId]),
      [['负责人', owner, managerId, projectId]]);
    const p = f.rows.get('projects/' + projectId);
    assert.deepEqual([p.version, p.pilotManagerUserId], [2, managerId]);
    assert.ok([p.scheduleWriteMode,p.issueWriteMode,p.stageAcceptanceWriteMode,p.siteRecordWriteMode]
      .every(v => v === 'maintenance'));
    assert.equal([...f.rows.keys()].filter(k => k.startsWith('project_members/')).length, 2);
    assert.equal(f.rows.get('users/' + managerId).trialManagerBindingHash, null);
    assert.equal(f.rows.get('projects/p_2').scope, 'identity-test');
    t.diagnostic('手机页面动作合计 ' + calls.length + ' 次成员调用');
  });
}

test('管家接入只开放本窗指定的两人一项目，错号、失权、过期都保留原关系', async t => {
  const projectId = firstPilotId;
  const f = managerWindow(t);
  for (const action of ['createProject','createInvitation','approveInvitation','removeMember','saveMasonryAcceptance']) {
    assert.equal((await f.main({ action: 'pilot:' + action })).code, 'ENTRY_DISABLED');
  }
  assert.equal((await f.list({ projectId: 'p_2' })).code, 'NO_ACCESS');
  const until = process.env.TEAM_TRIAL_MANAGER_UNTIL;
  delete process.env.TEAM_TRIAL_MANAGER_UNTIL;
  assert.equal((await f.list()).code, 'ENTRY_DISABLED');
  assert.deepEqual(f.reads, []);
  process.env.TEAM_TRIAL_MANAGER_UNTIL = until;
  f.context.OPENID = 'synthetic-manager';
  assert.equal((await f.main({ action: 'pilot:getMembers', projectId, expectedActor: managerId })).code, 'NO_ACCESS');
  assert.equal((await f.assign('0000000000')).code, 'PILOT_ACCOUNT_CHANGED');
  const result = await f.request();
  assert.ok(result.ok);
  f.context.OPENID = 'synthetic-owner';
  assert.equal((await f.assign('0000000000')).code, 'CODE_INVALID');
  f.faults.failAdd = 'audit_events';
  assert.equal((await f.assign(result.bindingNumber)).ok, false);
  delete f.faults.failAdd;
  const user = f.rows.get('users/' + managerId);
  f.rows.set('users/' + managerId, { ...user, status: 'inactive' });
  assert.equal((await f.assign(result.bindingNumber)).code, 'CODE_INVALID');
  f.rows.set('users/' + managerId, user);
  f.faults.beforeTransaction = () => f.rows.delete('app_admins/primary');
  assert.equal((await f.assign(result.bindingNumber)).code, 'NO_ACCESS');
  f.rows.set('app_admins/primary', { userId: owner, status: 'active' });
  f.faults.beforeTransaction = () => t.mock.method(Date, 'now', () => Date.parse(until));
  assert.equal((await f.assign(result.bindingNumber)).code, 'ENTRY_DISABLED');
  assert.equal(f.rows.get('projects/' + projectId).version, 1);
  assert.equal(f.audit('assignManager').length, 0);
  assert.deepEqual(f.writes.length, 2); // 仅本人取号及对应审计。
});

if (process.env.TEAM_TRIAL_SCHEDULE_CHECK === '1') {
  const candidate = process.env.TEAM_TRIAL_SCHEDULE_ZIP || 'artifacts/team-trial-schedule-local-20261207.zip';
  const source = path.resolve(root, process.env.TEAM_TRIAL_SCHEDULE_PREVIEW || 'artifacts/team-trial-schedule-local-20261207', 'miniprogram');
  const workerId = 'u_' + digest(app + ':synthetic-demolition');
  const masonId = 'u_' + digest(app + ':synthetic-mason');
  const managerOpenid = 'synthetic-manager';
  const form = { stage: '拆改', trade: '拆改', workerUserId: workerId, startDate: '2030-04-08',
    endDate: '2030-04-09', expectedDate: '2030-04-09', restDays: [], content: '客卫拆改（合成样本）' };
  const keyOf = userId => 'project_members/m_' + digest(projectId + ':' + userId);
  const ready = 'TEAM_TRIAL_SCHEDULE_WRITE_UNTIL';
  function scheduleFixture(t) {
    const original = process.env[ready];
    delete process.env[ready];
    t.after(() => { if (original === undefined) delete process.env[ready]; else process.env[ready] = original; });
    const f = fixture(t, candidate);
    f.rows.set('projects/' + projectId, { ...project, pilotManagerUserId: managerId, version: 3,
      scheduleWriteMode: 'ready', scheduleEpoch: 1, scheduleSchemaVersion: 1, issueWriteMode: 'maintenance',
      stageAcceptanceWriteMode: 'maintenance', siteRecordWriteMode: 'maintenance' });
    for (const [id, openid, roles, trades] of [[managerId, managerOpenid, ['管家'], []],
      [workerId, 'synthetic-demolition', ['师傅'], ['拆改']], [masonId, 'synthetic-mason', ['师傅'], ['泥瓦']]]) {
      f.rows.set('users/' + id, { _id: id, openid, status: 'active' });
      f.rows.set(keyOf(id), { _id: keyOf(id).split('/')[1], projectId, userId: id, roles, trades, status: 'active',
        taskDirSchemaVersion: 1, taskDirGeneration: 0 });
    }
    f.context.OPENID = managerOpenid;
    const create = (patch = {}) => f.main({ action: 'pilot:createFirstSchedule', projectId, expectedActor: managerId,
      requestId: 'synthetic-first-demolition', form, ...patch });
    const open = () => { process.env[ready] = '2099-01-01T00:00:00.000Z'; };
    return { ...f, create, open };
  }

  test('首笔排工开窗前核对：项目停写时即使窗口有效也不显示表单且零写入', async t => {
    const f = scheduleFixture(t);
    const row = f.rows.get('projects/' + projectId);
    row.scheduleWriteMode = 'maintenance';
    row.scheduleEpoch = 3;
    f.open();
    const read = await f.main({ action:'pilot:getFirstSchedule', projectId, expectedActor:managerId });
    assert.equal(read.ok, true);
    assert.equal(read.schedule, null);
    assert.equal(read.canCreate, false);
    assert.deepEqual(read.workers, []);
    const save = await f.create();
    assert.equal(save.code, 'PROJECT_NOT_WRITABLE');
    assert.deepEqual(f.writes, []);
  });

  function schedulePages(t, f, frontend = source) {
    const app = require(path.join(frontend, 'app.json'));
    assert.deepEqual(app.pages, ['pages/access/access', 'pages/schedule/schedule']);
    const calls = [], navigations = [], previews = [], scrolls = [];
    let disk = new Map(), definition, loseReply = false, loseRequest = false, holdSave;
    const makeAccess = trialPages(t, async event => {
      calls.push(event);
      if (loseRequest && event.action === 'pilot:createFirstSchedule') {
        loseRequest = false;
        throw new Error('synthetic request timeout before delivery');
      }
      if (holdSave && event.action === 'pilot:createFirstSchedule') {
        const hold = holdSave;
        holdSave = null;
        await hold;
      }
      const result = await f.main(event);
      if (loseReply && event.action === 'pilot:createFirstSchedule' && result.ok) {
        loseReply = false;
        throw new Error('synthetic reply timeout');
      }
      return result;
    }, frontend);
    wx.getStorageSync = key => disk.get(key);
    wx.setStorageSync = (key, value) => disk.set(key, value);
    wx.removeStorageSync = key => disk.delete(key);
    wx.navigateTo = ({ url }) => navigations.push(url);
    wx.previewImage = args => previews.push(args);
    wx.nextTick = callback => callback();
    wx.pageScrollTo = args => scrolls.push(args);
    global.Page = fn => { definition = fn; };
    const entry = require.resolve(path.join(frontend, app.pages[1] + '.js'));
    delete require.cache[entry];
    require(entry);
    const accessPage = async () => {
      const page = makeAccess();
      await page.onShow();
      assert.deepEqual(page.data.projects.map(item => item.id), [projectId]);
      await page.selectProject({ currentTarget: { dataset: { id: page.data.projects[0].id } } });
      assert.equal(page.data.selectedProject.id, projectId, page.data.error);
      return page;
    };
    const schedulePage = async () => {
      const project = await accessPage();
      project.openPilotSchedule();
      const route = new URL(navigations.at(-1), 'https://synthetic.local');
      assert.equal(route.pathname, '/' + app.pages[1]);
      const page = { ...definition, data: structuredClone(definition.data), setData(values) {
        for (const [field, value] of Object.entries(values)) {
          const [parent, key] = field.split('.');
          if (key) this.data[parent][key] = value;
          else this.data[parent] = value;
        }
      } };
      page.onLoad(Object.fromEntries(route.searchParams));
      await page.onShow();
      return page;
    };
    return { calls, previews, scrolls, navigations, schedulePage, accessPage, loseReply: () => { loseReply = true; }, loseRequest: () => { loseRequest = true; },
      holdNextSave() { let release; holdSave = new Promise(resolve => { release = resolve; }); return release; },
      changeDisk: next => { const old = disk; disk = next; return old; } };
  }

  test('首笔拆改排工制品：正常项目卡填表，丢回执按原号读回，独立师傅停写后重进', async t => {
    const f = scheduleFixture(t);
    const pages = schedulePages(t, f);
    f.open();
    const manager = await pages.schedulePage();
    assert.equal(manager.data.canManage, true, manager.data.error);
    assert.deepEqual(manager.data.workers.map(worker => worker.id), [workerId]);
    manager.changeWorker({ detail: { value: '0' } });
    await manager.save();
    assert.match(manager.data.error, /请选择/);
    assert.deepEqual(f.writes, []);
    for (const [field, value] of [['start', form.startDate], ['end', form.endDate],
      ['expected', form.expectedDate], ['content', form.content]]) manager.input({ currentTarget: { dataset: { field } }, detail: { value } });
    pages.loseReply();
    await Promise.all([manager.save(), manager.save()]);
    const original = pages.calls.find(call => call.action === 'pilot:createFirstSchedule');
    assert.deepEqual(original.form, form);
    assert.equal(manager.data.pendingRequest.requestId, original.requestId);
    const saved = [...f.rows.values()].find(row => row._id?.startsWith('s_'));
    assert.equal(saved.version, 1);
    const committed = f.writes.slice();
    assert.equal(committed.length, 8);
    assert.equal((await f.main(original)).result.scheduleId, saved._id);
    assert.deepEqual(f.writes, committed);
    manager.onUnload();
    f.context.OPENID = 'synthetic-demolition';
    const wrongAccount = await pages.schedulePage();
    assert.equal(wrongAccount.data.pendingRequest, null);
    assert.equal(wrongAccount.data.canManage, false);
    const managerDisk = pages.changeDisk(new Map());
    delete process.env[ready];
    const worker = await pages.schedulePage();
    assert.equal(worker.data.error, '');
    assert.deepEqual([worker.data.project.id, worker.data.pilotSchedule.id, worker.data.pilotSchedule.version], [projectId, saved._id, 1]);
    for (const key of Object.keys(form)) assert.deepEqual(worker.data.pilotSchedule[key], form[key]);
    assert.equal(worker.data.pilotWorkerLabel, '成员 ' + workerId.slice(-6));
    assert.equal(worker.data.canManage, false);
    f.context.OPENID = managerOpenid;
    pages.changeDisk(managerDisk);
    const refresh = await pages.schedulePage();
    assert.equal(refresh.data.pendingRequest.requestId, original.requestId);
    await refresh.retryPending();
    assert.equal(refresh.data.pendingRequest, null, refresh.data.error);
    assert.deepEqual(refresh.data.pilotSchedule, worker.data.pilotSchedule);
    for (const [openid, role] of [['synthetic-owner', '负责人'], [managerOpenid, '管家'], ['synthetic-demolition', '师傅']]) {
      f.context.OPENID = openid;
      assert.ok((await pages.accessPage()).data.selectedProject.roles.includes(role));
    }
    assert.equal(pages.calls.filter(call => call.action === 'pilot:createFirstSchedule').length, 1);
    assert.deepEqual(pages.calls.filter(call => call.action === 'pilot:getFirstScheduleReceipt').map(call => call.requestId), [original.requestId]);
    for (const collection of ['schedules', 'schedule_revisions', 'schedule_receipts', 'audit_events']) {
      assert.equal(committed.filter(key => key.startsWith(collection + '/')).length, 1);
    }
    const audit = [...f.rows].find(([key]) => key.startsWith('audit_events/'))[1];
    assert.deepEqual([audit.action, audit.actorRole, audit.actorUserId, audit.subjectUserId], ['createSchedule', '管家', managerId, workerId]);
    const revision = [...f.rows].find(([key]) => key.startsWith('schedule_revisions/'))[1];
    assert.deepEqual([revision.beforeVersion, revision.afterVersion, revision.actorUserId], [0, 1, managerId]);
    const storedProject = f.rows.get('projects/' + projectId);
    assert.deepEqual([storedProject.version, storedProject.scheduleEpoch, storedProject.pilotFirstScheduleId], [4, 2, saved._id]);
    for (const key of ['stageAcceptanceWriteMode', 'issueWriteMode', 'siteRecordWriteMode']) assert.equal(storedProject[key], 'maintenance');
    assert.deepEqual(f.writes, committed);
    t.diagnostic(JSON.stringify({ requestId: original.requestId, schedule: worker.data.pilotSchedule,
      managerPageSaves: 1, directSameNumber: 1, receiptReads: 1, writes: committed.map(key => key.split('/')[0]) }));
  });

  test('首笔拆改排工制品：默认关闭、错项目或岗位、日期、档期和事务内退册拒绝零写入', async t => {
    const f = scheduleFixture(t);
    assert.equal((await f.create()).code, 'PROJECT_NOT_WRITABLE');
    f.open();
    assert.equal((await f.create({ projectId: 'p_2' })).code, 'NO_ACCESS');
    assert.equal((await f.create({ form: { ...form, stage: '砌墙' } })).code, 'BAD_INPUT');
    assert.equal((await f.create({ form: { ...form, workerUserId: masonId } })).code, 'WORKER_INVALID');
    assert.equal((await f.create({ form: { ...form, endDate: '' } })).code, 'BAD_INPUT');
    assert.equal((await f.create({ form: { ...form, expectedDate: '2030-04-10' } })).code, 'EXPECTED_DATE_MISMATCH');
    assert.equal((await f.create({ form: { ...form, restDays: [form.startDate, form.endDate] } })).code, 'SCHEDULE_NO_WORKING_DAY');
    f.context.OPENID = 'synthetic-demolition';
    assert.equal((await f.create({ expectedActor: workerId })).code, 'NO_ACCESS');
    assert.equal((await f.create()).code, 'PILOT_ACCOUNT_CHANGED');
    f.context.OPENID = managerOpenid;
    const mg = f.rows.get(keyOf(managerId));
    f.faults.beforeTransaction = () => f.rows.set(keyOf(managerId), { ...mg, status: 'left' });
    assert.equal((await f.create()).code, 'NO_ACCESS');
    f.rows.set(keyOf(managerId), mg);
    const wk = f.rows.get(keyOf(workerId));
    f.faults.beforeTransaction = () => f.rows.set(keyOf(workerId), { ...wk, status: 'left' });
    assert.equal((await f.create()).code, 'WORKER_INVALID');
    f.rows.set(keyOf(workerId), wk);
    const month = projectId + ':拆改:203004';
    f.rows.set('schedule_occupancy/' + month, { _id: month, projectId, trade: '拆改', month: '203004',
      schemaVersion: 2, days: { [form.startDate]: 's_synthetic-existing' } });
    assert.equal((await f.create()).code, 'SCHEDULE_CONFLICT');
    f.rows.delete('schedule_occupancy/' + month);
    assert.deepEqual(f.writes, []);
    const result = await f.create({ form: { ...form, restDays: [form.endDate], expectedDate: '2030-04-10' }, expectedConfirmed: true });
    assert.equal(result.ok, true, result.message);
    const writes = f.writes.length;
    assert.equal((await f.create({ requestId: 'another-first-beyond-this-date',
      form: { ...form, startDate: '2030-04-12', endDate: '2030-04-12', expectedDate: '2030-04-12' } })).code, 'PILOT_SCHEDULE_EXISTS');
    assert.equal((await f.create()).code, 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD');
    f.rows.set(keyOf(workerId), { ...f.rows.get(keyOf(workerId)), status: 'left' });
    f.context.OPENID = 'synthetic-demolition';
    assert.equal((await f.main({ action: 'pilot:getFirstSchedule', projectId, expectedActor: workerId })).code, 'NO_ACCESS');
    f.context.OPENID = managerOpenid;
    f.rows.set('projects/' + projectId, { ...f.rows.get('projects/' + projectId), scheduleWriteMode: 'maintenance' });
    assert.equal((await f.create({ requestId: 'stopped-schedule' })).code, 'PROJECT_NOT_WRITABLE');
    assert.equal(f.writes.length, writes);
    assert.equal(writes, 8);
    const ordinary = await f.main({ action: 'getSchedule', projectId, scheduleId: result.result.scheduleId });
    assert.equal(ordinary.code, 'NO_ACCESS');
    t.diagnostic(JSON.stringify({ rejectedWrites: 0, restDays: [form.endDate], confirmedExpected: '2030-04-10', committedWrites: writes }));
  });

  test('首笔拆改排工制品：提交未送达按原编号补办，到期与并发另一笔均无法新增安排', async t => {
    const f = scheduleFixture(t);
    const pages = schedulePages(t, f);
    f.open();
    const manager = await pages.schedulePage();
    for (const [field, value] of [['start', form.startDate], ['end', form.endDate],
      ['expected', form.expectedDate], ['content', form.content]]) manager.input({ currentTarget: { dataset: { field } }, detail: { value } });
    pages.loseRequest();
    await manager.save();
    assert.deepEqual(f.writes, []);
    const stored = manager.data.pendingRequest.requestId;
    const openUntil = process.env[ready];
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    f.faults.beforeTransaction = () => { now = Date.parse(openUntil); };
    assert.equal((await f.create()).code, 'PROJECT_NOT_WRITABLE');
    assert.deepEqual(f.writes, []);
    now = 1890000000000;
    const otherForm = { ...form, startDate: '2030-04-12', endDate: '2030-04-12', expectedDate: '2030-04-12' };
    // 先验证页面补办。再并发发送两个新号、不同档期，已保存的首笔仍独占。
    await manager.retryPending();
    assert.equal(manager.data.pendingRequest, null, manager.data.error);
    assert.equal(manager.data.pilotSchedule.content, form.content);
    const results = await Promise.all([f.create({ requestId: 'synthetic-different-new-1', form: otherForm }),
      f.create({ requestId: 'synthetic-different-new-2', form: otherForm })]);
    assert.deepEqual(results.map(row => row.code), ['PILOT_SCHEDULE_EXISTS', 'PILOT_SCHEDULE_EXISTS']);
    assert.deepEqual(pages.calls.filter(call => call.action === 'pilot:createFirstSchedule').map(call => call.requestId), [stored, stored]);
    assert.equal(f.writes.length, 8);
    t.diagnostic(JSON.stringify({ originalId: stored, saveAttempts: 2, receiptReads: 1, committedWrites: 8 }));
  });

  const enterForm = (page, values = {}) => {
    for (const [field, value] of Object.entries({ start: form.startDate, end: form.endDate, expected: form.expectedDate,
      content: form.content, ...values })) page.input({ currentTarget: { dataset: { field } }, detail: { value } });
  };
  const slot = 'schedule.pending.v1';
  const saveCalls = pages => pages.calls.filter(event => event.action === 'pilot:createFirstSchedule');
  const receiptCalls = pages => pages.calls.filter(event => event.action === 'pilot:getFirstScheduleReceipt');

  if (process.env.TEAM_TRIAL_MAINTENANCE_CHECK === '1') {
    const maintenanceZip = process.env.TEAM_TRIAL_MAINTENANCE_ZIP || 'artifacts/team-trial-schedule-maintenance-local-20261207.zip';
    const standingZip = process.env.TEAM_TRIAL_STANDING_ZIP || 'artifacts/team-trial-schedule-maintenance-read-local-20261207.zip';
    const epochKey = 'TEAM_TRIAL_SCHEDULE_MAINTENANCE_EPOCH';
    const projectKey = 'projects/' + projectId;
    const fields = ['scheduleWriteMode', 'issueWriteMode', 'stageAcceptanceWriteMode', 'siteRecordWriteMode'];

    function modes(f) { return fields.map(key => f.rows.get(projectKey)[key]); }

    async function admitMaintenancePilot(t) {
      const f = fixture(t, maintenanceZip, projectId, false);
      const withEnv = (key, value) => {
        const old = process.env[key];
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
        t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
      };
      const until = new Date(Date.now() + 600000).toISOString();
      process.env.TEAM_TRIAL_CREATE_UNTIL = until;
      withEnv('TEAM_TRIAL_MANAGER_ID', managerId);
      withEnv('TEAM_TRIAL_MANAGER_UNTIL', until);
      withEnv('TEAM_TRIAL_WORKER_UNTIL', until);
      withEnv('TEAM_TRIAL_WORKER_KEY', require('node:crypto').randomBytes(32).toString('hex'));
      withEnv(ready, undefined);
      withEnv(epochKey, undefined);
      const open = () => {
        process.env[ready] = until;
        process.env[epochKey] = '3';
      };
      const call = async (main, openid, action, args = {}) => {
        f.context.OPENID = openid;
        const result = await main({ action: 'pilot:' + action, expectedActor: 'u_' + digest(app + ':' + openid), ...args });
        assert.equal(result.ok, true, result.message);
        return result;
      };
      const createProject = mainFromZip('artifacts/team-trial-owner-create-20261206.zip', f.sdk);
      assert.equal(f.rows.has(projectKey), false);
      await call(createProject, 'synthetic-owner', 'createProject', { name: '合成停写试点' });
      const ordinary = mainFromZip(original, f.sdk);
      f.context.OPENID = managerOpenid;
      assert.equal((await ordinary({ action: 'identify' })).ok, true);
      const managerMain = mainFromZip(managerCandidate, f.sdk);
      const binding = await call(managerMain, managerOpenid, 'requestBindingNumber');
      await call(managerMain, 'synthetic-owner', 'assignManager', { projectId, bindingNumber: binding.bindingNumber });
      const workerMain = mainFromZip(workerCandidate, f.sdk);
      const invite = await call(workerMain, managerOpenid, 'createInvitation', { projectId, role: '师傅', trades: ['拆改'] });
      await call(workerMain, 'synthetic-demolition', 'applyInvitation', { invitationCode: invite.invitationCode });
      const applicant = await call(workerMain, 'synthetic-demolition', 'requestBindingNumber');
      await call(workerMain, managerOpenid, 'approveInvitation', { projectId, invitationId: invite.invitationId,
        applicantNumber: applicant.bindingNumber });
      assert.deepEqual(modes(f), Array(4).fill('maintenance'));
      const row = f.rows.get(projectKey);
      assert.deepEqual([row.version, row.scheduleEpoch, row.scheduleSchemaVersion, row.pilotFirstScheduleId], [3, 3, 1, undefined]);
      assert.deepEqual([f.rows.get(keyOf(workerId)).taskDirSchemaVersion, f.rows.get(keyOf(workerId)).taskDirGeneration], [1, 0]);
      const mark = f.writes.length;
      const event = { action: 'pilot:createFirstSchedule', projectId, expectedActor: managerId,
        requestId: 'synthetic-maintenance-stage-first', form };
      return Object.assign(f, { open, until, event, writesSinceAdmission: () => f.writes.slice(mark),
        create: (extra = {}) => f.main({ ...event, ...extra }) });
    }

    if (process.env.TEAM_TRIAL_DAILY_ZIP && process.env.TEAM_TRIAL_DAILY_PREVIEW) {
      const dailyFrontend = path.resolve(root, process.env.TEAM_TRIAL_DAILY_PREVIEW, 'miniprogram');
      const yesterday = '2026-12-08', today = '2026-12-09';
      const originalRecord = 'sr_synthetic_yesterday';
      const otherProject = 'p_' + '5'.repeat(32);
      async function dailyFixture(t, loseReceipt = false) {
        t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-07T05:00:00Z') });
        const f = await admitMaintenancePilot(t);
        f.open();
        const work = { ...form, startDate: yesterday, endDate: today, expectedDate: today };
        const local = new Map();
        if (loseReceipt) {
          const writePages = schedulePages(t, f);
          writePages.changeDisk(local);
          const manager = await writePages.schedulePage();
          enterForm(manager, { start: yesterday, end: today, expected: today });
          writePages.loseReply();
          await manager.save();
          assert.ok(manager.data.pendingRequest?.requestId);
        } else {
          assert.equal((await f.create({ form: work })).ok, true);
        }
        delete process.env[ready];
        delete process.env[epochKey];
        const scheduleId = f.rows.get(projectKey).pilotFirstScheduleId;
        const media = [1, 2, 3].map(i => ({ id: 'photo-' + i, mediaType: 'image',
          capturedAt: yesterday + ' 09:00:0' + i, finalFileID: 'cloud://' + env + '.synthetic-bucket/' + projectId + '/photo-' + i,
          watermarkText: '合成拍摄时间 ' + yesterday }));
        const previous = { _id: originalRecord, projectId, kind: 'worker', date: yesterday,
          location: '客卫', note: '合成开工三图', authorUserId: workerId,
          publishedAt: '2026-12-08T02:00:00.000Z', scheduleSnapshot: { scheduleId, version: 1,
            workerUserId: workerId, trade: '拆改', content: work.content, expectedDate: today }, media };
        f.rows.set('site_records/' + originalRecord, previous);
        const links = [];
        f.sdk.getTempFileURL = async ({ fileList }) => {
          assert.equal(fileList.length, 1);
          const [{ fileID, maxAge }] = fileList;
          links.push(fileID);
          assert.equal(maxAge, 600);
          return { fileList: [{ fileID, status: 0, tempFileURL: 'https://synthetic.local/photo/' + links.length }] };
        };
        f.faults.sortQueries = true;
        f.main = mainFromZip(process.env.TEAM_TRIAL_DAILY_ZIP, f.sdk);
        t.mock.timers.setTime(Date.parse('2026-12-08T16:00:00Z'));
        const pages = schedulePages(t, f, dailyFrontend);
        pages.changeDisk(local);
        return { ...f, pages, previous, links, scheduleId, local };
      }

      if (process.env.TEAM_TRIAL_DAILY_PAGING_REVIEW === '1') {
        async function historyWithTwoPages(t) {
          const f = await dailyFixture(t);
          for (let i = 0; i < 21; i++) {
            const id = 'later-' + String(i).padStart(2, '0');
            f.rows.set('site_records/' + id, { ...f.previous, _id: id, date: today,
              publishedAt: '2026-12-08T16:00:00.000Z', media: [] });
          }
          const manager = await f.pages.schedulePage();
          assert.equal(manager.data.pilotRecords.length, 20);
          return { f, manager };
        }

        test('集中复核：翻页期间新增记录，已列出的记录不重复', async t => {
          const { f, manager } = await historyWithTwoPages(t);
          const originals = [...Array.from({ length: 21 }, (_, i) => 'later-' + String(20 - i).padStart(2, '0')), originalRecord];
          assert.deepEqual(manager.data.pilotRecords.map(row => row.id), originals.slice(0, 20));
          f.rows.set('site_records/newest', { ...f.previous, _id: 'newest', date: today,
            publishedAt: '2026-12-08T16:00:01.000Z', media: [] });
          const before = structuredClone(f.rows);
          const writes = f.writes.length;
          await manager.loadMorePilotRecords();
          const ids = manager.data.pilotRecords.map(row => row.id);
          assert.ok(ids.includes(originalRecord));
          assert.equal(new Set(ids).size, ids.length, '历史列表出现重复编号');
          assert.deepEqual(ids, originals, '原有记录各出现一次，同一发布时间按编号倒序');
          await manager.initPilot();
          await manager.loadMorePilotRecords();
          assert.deepEqual(manager.data.pilotRecords.map(row => row.id), ['newest', ...originals]);
          await manager.changePilotRecordDate({ detail: { value: today } });
          await manager.loadMorePilotRecords();
          assert.deepEqual(manager.data.pilotRecords.map(row => row.id), ['newest', ...originals.slice(0, -1)]);
          await manager.changePilotRecordDate({ detail: { value: yesterday } });
          assert.deepEqual(manager.data.pilotRecords.map(row => row.id), [originalRecord]);
          assert.equal(f.writes.length, writes);
          assert.deepEqual(f.rows, before);
          t.diagnostic(JSON.stringify({ check: '并发翻页', ids, refreshAdded: 'newest', refreshedCount: 23,
            filteredToday: 22, filteredYesterday: 1, writes: 0 }));
        });

        test('集中复核：第二页看图切回前台后可继续查看同一笔', async t => {
          const { f, manager } = await historyWithTwoPages(t);
          await manager.loadMorePilotRecords();
          const ids = manager.data.pilotRecords.map(row => row.id);
          const writes = f.writes.length;
          const preview = photo => manager.openPilotRecordMedia({ currentTarget: {
            dataset: { recordId: originalRecord, mediaId: photo.id }
          } });
          await preview(f.previous.media[0]);
          assert.equal(f.pages.previews.length, 1);
          manager.onHide();
          f.rows.set('site_records/newest', { ...f.previous, _id: 'newest', date: today,
            publishedAt: '2026-12-08T16:00:01.000Z', media: [] });
          const before = structuredClone(f.rows);
          await manager.onShow();
          assert.equal(manager.data.recordListState, 'loaded');
          await preview(f.previous.media[1]);
          assert.equal(f.pages.previews.length, 2, '重新核对身份后应可接续第二张');
          await preview(f.previous.media[2]);
          assert.deepEqual(manager.data.pilotRecords.map(row => row.id), ids);
          assert.deepEqual(f.links, f.previous.media.map(photo => photo.finalFileID));
          assert.equal(f.pages.previews.length, 3);
          assert.deepEqual(f.pages.scrolls, [{ selector: '#pilot-record-21', duration: 0 }]);
          assert.equal(f.writes.length, writes);
          assert.deepEqual(f.rows, before);
          t.diagnostic(JSON.stringify({ check: '回前台续看', id: originalRecord,
            mediaIds: f.previous.media.map(photo => photo.id), preservedRows: ids.length, previews: 3, scrollIndex: 21, writes: 0 }));
        });

        test('历史接续保护：账号、项目或资格变化时隐藏旧资料并忽略迟到回包', async t => {
          const { f, manager } = await historyWithTwoPages(t);
          await manager.loadMorePilotRecords();
          const writes = f.writes.length;
          const preview = photo => manager.openPilotRecordMedia({ currentTarget: {
            dataset: { recordId: originalRecord, mediaId: photo.id }
          } });
          await preview(f.previous.media[0]);
          const send = wx.cloud.callFunction;
          let markDelivered, release;
          const delivered = new Promise(resolve => { markDelivered = resolve; });
          const hold = new Promise(resolve => { release = resolve; });
          wx.cloud.callFunction = async args => {
            const response = await send(args);
            if (args.data.action === 'pilot:getSiteRecordMediaAccess') {
              markDelivered(response.result.ok);
              await hold;
            }
            return response;
          };
          const latePhoto = preview(f.previous.media[1]);
          assert.equal(await delivered, true);
          manager.onHide();
          assert.deepEqual([manager.data.pilotRecords.length, manager.data.recordReadable], [0, false]);
          f.context.OPENID = 'synthetic-demolition';
          await manager.onShow();
          assert.deepEqual([manager.data.pilotRecords.length, manager.data.pilotReport], [20, null]);
          release();
          await latePhoto;
          assert.deepEqual([f.pages.previews.length, f.pages.scrolls.length], [1, 0], '迟到影像不能恢复旧画面');
          let callsBefore = f.pages.calls.length;
          await preview(f.previous.media[2]);
          assert.equal(f.pages.calls.length, callsBefore);

          wx.cloud.callFunction = send;
          const member = f.rows.get(keyOf(managerId));
          const before = structuredClone(f.rows);
          f.context.OPENID = managerOpenid;
          for (const unavailable of ['退册', '换项目', '资格核实超时']) {
            await manager.initPilot();
            await manager.loadMorePilotRecords();
            assert.ok(manager.data.pilotRecords.some(row => row.id === originalRecord));
            manager.onHide();
            if (unavailable === '退册') f.rows.set(keyOf(managerId), { ...member, status: 'left' });
            if (unavailable === '换项目') manager.projectId = otherProject;
            if (unavailable === '资格核实超时') wx.cloud.callFunction = args => {
              if (args.data.action === 'pilot:getFirstSchedule') throw new Error('synthetic permission timeout');
              return send(args);
            };
            await manager.onShow();
            assert.deepEqual([manager.data.project, manager.data.pilotRecords.length, manager.data.recordReadable], [null, 0, false]);
            callsBefore = f.pages.calls.length;
            await preview(f.previous.media[2]);
            assert.equal(f.pages.calls.length, callsBefore);
            f.rows.set(keyOf(managerId), member);
            manager.projectId = projectId;
            wx.cloud.callFunction = send;
          }
          await manager.onShow();
          assert.equal(manager.data.pilotRecords.length, 20, '恢复身份后重新从首页读取');
          assert.equal(f.writes.length, writes);
          assert.deepEqual(f.rows, before);
          t.diagnostic(JSON.stringify({ check: '接续隔离', blockedCases: 4, latePreviews: 0, lateScrolls: 0, oldEntryCalls: 0, writes: 0 }));
        });
      }

      test('日常制品：隔日三图、按日筛选、分页、当日状态与本人原排工回执', async t => {
        const f = await dailyFixture(t, true);
        // 同日只有巡检，另有多条历史，使昨日师傅记录落到默认第一页之外。
        for (let i = 0; i < 21; i++) {
          const id = 'inspection-' + i.toString().padStart(2, '0');
          f.rows.set('site_records/' + id, { ...f.previous, _id: id, kind: 'inspection', date: today,
            publishedAt: '2026-12-08T16:00:00.000Z', media: [] });
        }
        const before = structuredClone(f.rows);
        const writeCount = f.writes.length;
        const manager = await f.pages.schedulePage();
        assert.deepEqual([manager.data.canManage, manager.data.dailyRecordHistory, manager.data.recordEntry,
          manager.data.recordReview, manager.data.pilotSchedule.id], [false, true, false, false, f.scheduleId]);
        assert.deepEqual([manager.data.pilotRecords.length, manager.data.recordPagination.hasMore], [20, true]);
        assert.ok(!manager.data.pilotRecords.some(row => row.id === originalRecord));
        assert.deepEqual([manager.data.pilotReport.date, manager.data.pilotReport.dueCount, manager.data.pilotReport.doneCount,
          manager.data.pilotReport.pendingCount, manager.data.pilotReport.trades[0].state], [today, 1, 0, 1, 'pending']);
        await manager.loadMorePilotRecords();
        assert.deepEqual([manager.data.pilotRecords.length, manager.data.pilotRecords.at(-1).id,
          manager.data.recordPagination.hasMore], [22, originalRecord, false]);
        await manager.changePilotRecordDate({ detail: { value: yesterday } });
        assert.equal(f.pages.calls.filter(call => call.action === 'pilot:listSiteRecords').at(-1).date, yesterday);
        assert.deepEqual(manager.data.pilotRecords.map(row => row.id), [originalRecord]);
        assert.equal(manager.data.pilotReport.date, today);
        assert.equal(manager.data.pilotRecords[0].note, f.previous.note);
        assert.ok(!JSON.stringify(manager.data.pilotRecords).includes('cloud://'));
        const beforeNavigation = f.pages.navigations.length;
        manager.openPilotRecord();
        assert.equal(f.pages.navigations.length, beforeNavigation);
        for (const photo of f.previous.media) {
          await manager.openPilotRecordMedia({ currentTarget: { dataset: { recordId: originalRecord, mediaId: photo.id } } });
        }
        const original = manager.data.pendingRequest.requestId;
        await manager.reviewPilotPending();
        assert.deepEqual(f.pages.calls.filter(call => call.action === 'pilot:getFirstScheduleReceipt').map(call => call.requestId), [original]);
        assert.equal(manager.data.pendingRequest, null);
        assert.ok(!f.local.has(slot));
        f.context.OPENID = 'synthetic-demolition';
        const worker = await f.pages.schedulePage();
        await worker.changePilotRecordDate({ detail: { value: yesterday } });
        assert.deepEqual([worker.data.pilotSchedule.id, worker.data.pilotRecords[0].id, worker.data.pilotReport],
          [f.scheduleId, originalRecord, null]);
        assert.equal((await f.main({ action: 'pilot:getTodayTradeReport', projectId,
          expectedActorUserId: workerId })).code, 'NO_ACCESS');
        for (const photo of f.previous.media) {
          await worker.openPilotRecordMedia({ currentTarget: { dataset: { recordId: originalRecord, mediaId: photo.id } } });
        }
        assert.deepEqual(f.links, [...f.previous.media, ...f.previous.media].map(photo => photo.finalFileID));
        assert.equal(f.pages.previews.length, 6);
        assert.deepEqual(f.rows, before);
        assert.equal(f.writes.length, writeCount);
        const wxml = require('node:fs').readFileSync(path.join(dailyFrontend, 'pages/schedule/schedule.wxml'), 'utf8');
        assert.match(wxml, /mode="date"[^>]+bindchange="changePilotRecordDate"/);
        assert.match(wxml, /今日待更新/);
        t.diagnostic(JSON.stringify({ check: '隔日三图', record: originalRecord, asOf: today,
          pendingTrades: 1, previews: [3, 3], loadedAcrossPages: 22, ownScheduleReceiptReads: 1, writes: 0 }));
      });

      test('日常制品：账号切换、退册、跨项目与写入拒绝，列表和照片超时可重试', async t => {
        const f = await dailyFixture(t);
        const manager = await f.pages.schedulePage();
        const photo = f.previous.media[0];
        const photoEvent = { currentTarget: { dataset: { recordId: originalRecord, mediaId: photo.id } } };
        const send = wx.cloud.callFunction;
        let resolve;
        const blocked = new Promise(done => { resolve = done; });
        let started;
        const requested = new Promise(done => { started = done; });
        wx.cloud.callFunction = async args => {
          if (args.data.action === 'pilot:listSiteRecords') {
            started();
            await blocked;
            throw new Error('synthetic list timeout');
          }
          return send(args);
        };
        const refresh = manager.changePilotRecordDate({ detail: { value: yesterday } });
        await requested;
        assert.equal(manager.data.recordListState, 'loading');
        resolve();
        await refresh;
        assert.equal(manager.data.recordListState, 'error');
        assert.match(manager.data.recordListError, /重新读取/);
        wx.cloud.callFunction = send;
        await manager.initPilot();
        assert.equal(manager.data.recordDate, yesterday);
        assert.deepEqual(manager.data.pilotRecords.map(row => row.id), [originalRecord]);
        await manager.changePilotRecordDate({ detail: { value: today } });
        assert.deepEqual([manager.data.recordListState, manager.data.pilotRecords.length], ['loaded', 0]);
        await manager.clearPilotRecordDate();
        assert.equal(manager.data.pilotRecords[0].id, originalRecord);

        wx.cloud.callFunction = async args => {
          if (args.data.action === 'pilot:getSiteRecordMediaAccess') throw new Error('synthetic media timeout');
          return send(args);
        };
        await manager.openPilotRecordMedia(photoEvent);
        assert.match(manager.data.recordMediaError, /再次点击/);
        assert.equal(f.links.length, 0);
        wx.cloud.callFunction = send;
        await manager.openPilotRecordMedia(photoEvent);
        assert.equal(f.links.length, 1);
        assert.equal(manager.data.recordMediaError, '');

        const external = 'u_' + digest(app + ':synthetic-other-project');
        f.rows.set('users/' + external, { _id: external, openid: 'synthetic-other-project', status: 'active' });
        f.rows.set('project_members/m_' + digest(otherProject + ':' + external),
          { projectId: otherProject, userId: external, status: 'active', roles: ['管家'], trades: [] });
        const workerMember = f.rows.get(keyOf(workerId));
        f.rows.set(keyOf(workerId), { ...workerMember, status: 'left' });
        f.rows.set('site_records/foreign-record', { ...f.previous, _id: 'foreign-record', projectId: otherProject });
        f.rows.set('site_records/own-video', { ...f.previous, _id: 'own-video',
          media: [{ ...photo, id: 'video-1', mediaType: 'video' }] });
        const before = structuredClone(f.rows);
        const writes = f.writes.length;
        const read = (name, patch = {}) => f.main({ action: 'pilot:' + name, projectId, expectedActorUserId: managerId,
          recordId: originalRecord, mediaId: photo.id, ...patch });
        const denials = [];
        for (const [openid, expectedActorUserId] of [['synthetic-other-project', external], ['synthetic-demolition', workerId]]) {
          f.context.OPENID = openid;
          for (const action of ['listSiteRecords', 'getSiteRecordMediaAccess']) {
            const answer = await read(action, { expectedActorUserId });
            assert.equal(answer.code, 'NO_ACCESS');
            denials.push(answer.code);
          }
        }
        f.context.OPENID = managerOpenid;
        assert.equal((await read('listSiteRecords', { projectId: otherProject })).code, 'NO_ACCESS');
        assert.equal((await read('getSiteRecordMediaAccess', { mediaId: 'another-photo' })).code, 'NO_ACCESS');
        assert.equal((await read('getSiteRecordMediaAccess', { recordId: 'foreign-record' })).code, 'NO_ACCESS');
        assert.equal((await read('getSiteRecordMediaAccess', { recordId: 'own-video', mediaId: 'video-1' })).code, 'NO_ACCESS');
        const visible = await read('listSiteRecords');
        assert.deepEqual(visible.records.map(row => [row.id, row.media.length]), [['sr_synthetic_yesterday', 3], ['own-video', 0]]);
        assert.equal((await read('listSiteRecords', { date: '2026-02-30' })).code, 'BAD_INPUT');
        assert.equal((await read('listSiteRecords', { expectedActorUserId: undefined })).code, 'PILOT_ACCOUNT_CHANGED');
        const writeActions = ['createFirstSchedule', 'prepareSiteMediaUpload', 'receiveSiteRecordPhoto',
          'confirmSiteMediaUpload', 'publishSiteRecord', 'saveSiteRecordCorrection', 'assignManager'];
        const readsBeforeWrites = f.reads.length;
        for (const action of writeActions) assert.equal((await read(action)).code, 'PILOT_READ_ONLY');
        assert.equal(f.reads.length - readsBeforeWrites, 0);
        const managerMember = f.rows.get(keyOf(managerId));
        f.faults.onQuery = name => {
          if (name === 'site_records') f.rows.set(keyOf(managerId), { ...managerMember, status: 'left' });
        };
        assert.equal((await read('listSiteRecords')).code, 'NO_ACCESS');
        delete f.faults.onQuery;
        f.rows.set(keyOf(managerId), managerMember);
        assert.equal(f.links.length, 1, '拒绝动作新增链接为零');
        const beforeCalls = f.pages.calls.length;
        const client = require(path.join(dailyFrontend, 'utils/site-record-client.js'));
        await assert.rejects(client.call('publishSiteRecord', projectId, {}), { code: 'PILOT_READ_ONLY' });
        assert.equal(f.pages.calls.length, beforeCalls);
        wx.cloud.callFunction = args => {
          if (args.data.action === 'pilot:getSiteRecordMediaAccess') f.context.OPENID = 'synthetic-other-project';
          return send(args);
        };
        await manager.openPilotRecordMedia(photoEvent);
        assert.deepEqual([manager.data.project, manager.data.pilotRecords.length, manager.data.playingRecordMedia], [null, 0, null]);
        wx.cloud.callFunction = send;
        f.context.OPENID = managerOpenid;
        wx.cloud.callFunction = async args => {
          if (args.data.action === 'pilot:getTodayTradeReport') throw new Error('synthetic report timeout');
          return send(args);
        };
        await manager.initPilot();
        assert.match(manager.data.error, /今日工种.*重新读取/);
        assert.equal(manager.data.pilotReport, null);
        assert.equal(manager.data.pilotRecords.find(row => row.id === originalRecord).id, originalRecord);
        wx.cloud.callFunction = send;
        await manager.initPilot();
        assert.equal(manager.data.pilotRecords[0].id, originalRecord);
        assert.equal(manager.data.pilotReport.date, today);
        assert.equal(f.links.length, 1);
        assert.equal(f.writes.length, writes);
        assert.deepEqual(f.rows, before);
        t.diagnostic(JSON.stringify({ check: '保护和超时', memberDenials: denials.length, writesDenied: writeActions.length,
          linksAddedAfterDenials: 0, listTimeoutRetried: true, photoTimeoutRetried: true, reportTimeoutRetried: true,
          revokedDuringListDenied: true, restored: originalRecord, writes: 0 }));
      });
    }

    test('模拟12月8日开工：试点常驻包可查首笔排期，施工记录入口仍未开放', async t => {
      t.mock.timers.enable({apis:['Date'], now:Date.parse('2026-12-07T05:00:00Z')});
      const f = await admitMaintenancePilot(t);
      f.open();
      const saved = await f.create({form:{...form, startDate:'2026-12-08', endDate:'2026-12-10',
        expectedDate:'2026-12-10', content:'全屋墙体拆改'}});
      assert.equal(saved.ok,true,saved.message);
      delete process.env[ready];
      delete process.env[epochKey];
      f.main = mainFromZip(standingZip, f.sdk);
      f.context.OPENID = 'synthetic-demolition';
      t.mock.timers.setTime(Date.parse('2026-12-08T02:00:00Z'));
      const originalWrites = f.writes.length;
      const pages = schedulePages(t,f);
      const view = await pages.schedulePage();
      const row = view.data.pilotSchedule;
      assert.equal(row.id,saved.result.scheduleId);
      assert.deepEqual([row.version,row.workerUserId,row.content,row.startDate,row.endDate,row.expectedDate,row.restDays],
        [1,workerId,'全屋墙体拆改','2026-12-08','2026-12-10','2026-12-10',[]]);
      const routes = require(path.join(source,'app.json')).pages;
      assert.deepEqual(routes,['pages/access/access','pages/schedule/schedule']);
      const reply = await f.main({action:'pilot:publishSiteRecord',projectId,expectedActor:workerId});
      assert.equal(reply.code,'PILOT_READ_ONLY');
      assert.deepEqual(modes(f),Array(4).fill('maintenance'));
      assert.equal(f.writes.length,originalWrites);
    });

    test('停写试点首笔：经实际建档与入组、候选表单保存，回常驻只读后师傅重进', async t => {
      const f = await admitMaintenancePilot(t);
      const pages = schedulePages(t, f);
      const closed = await pages.schedulePage();
      assert.equal(closed.data.canManage, false);
      assert.equal((await f.create()).code, 'PROJECT_NOT_WRITABLE');
      f.open();
      const old = mainFromZip('artifacts/team-trial-schedule-r1-local-20261207.zip', f.sdk);
      const oldRead = await old({ ...f.event, action: 'pilot:getFirstSchedule' });
      assert.deepEqual([oldRead.ok, oldRead.canCreate, oldRead.workers.length, (await old(f.event)).code], [true, false, 0, 'PROJECT_NOT_WRITABLE']);
      assert.deepEqual(f.writesSinceAdmission(), []);
      const manager = await pages.schedulePage();
      assert.equal(manager.data.canManage, true, manager.data.error);
      assert.deepEqual(manager.data.workers.map(worker => worker.id), [workerId]);
      enterForm(manager);
      await manager.save();
      const schedule = manager.data.pilotSchedule;
      assert.deepEqual([schedule.version, schedule.workerUserId, schedule.projectId], [1, workerId, projectId]);
      const [original] = saveCalls(pages);
      assert.equal((await f.main(original)).result.scheduleId, schedule.id);
      assert.equal((await f.create({ requestId: 'synthetic-another-maintenance-first' })).code, 'PILOT_SCHEDULE_EXISTS');
      const writes = f.writesSinceAdmission();
      assert.equal(writes.length, 8);
      for (const collection of ['schedules', 'schedule_revisions', 'schedule_receipts', 'audit_events']) {
        assert.equal(writes.filter(key => key.startsWith(collection + '/')).length, 1);
      }
      const audit = f.rows.get(writes.find(key => key.startsWith('audit_events/')));
      assert.deepEqual([audit.action, audit.actorUserId, audit.actorRole, audit.subjectUserId], ['createSchedule', managerId, '管家', workerId]);
      assert.equal(f.rows.get(writes.find(key => key.startsWith('schedule_receipts/'))).requestId, original.requestId);
      const project = f.rows.get(projectKey);
      assert.deepEqual([project.version, project.scheduleEpoch, project.scheduleSchemaVersion, project.pilotFirstScheduleId], [4, 4, 1, schedule.id]);
      assert.deepEqual(modes(f), Array(4).fill('maintenance'));
      delete process.env[ready]; delete process.env[epochKey];
      f.main = mainFromZip(standingZip, f.sdk);
      pages.changeDisk(new Map());
      f.context.OPENID = 'synthetic-demolition';
      const worker = await pages.schedulePage();
      assert.equal(worker.data.canManage, false);
      assert.deepEqual(worker.data.pilotSchedule, schedule);
      for (const key of Object.keys(form)) assert.deepEqual(worker.data.pilotSchedule[key], form[key]);
      for (const [identity, role] of [['synthetic-owner', '负责人'], [managerOpenid, '管家'], ['synthetic-demolition', '师傅']]) {
        f.context.OPENID = identity;
        assert.ok((await pages.accessPage()).data.selectedProject.roles.includes(role));
      }
      assert.equal((await f.main({ ...f.event, expectedActor: workerId })).code, 'PILOT_READ_ONLY');
      assert.deepEqual(f.writesSinceAdmission(), writes);
      t.diagnostic(JSON.stringify({ projectId, schedule, requestId: original.requestId, modes: modes(f), attempts: saveCalls(pages).length,
        projectVersion: project.version, epoch: project.scheduleEpoch, writes: writes.map(key => key.split('/')[0]) }));
    });

    test('停写试点首笔：窗口内写后丢回执，撤窗后只查本人原号', async t => {
      const f = await admitMaintenancePilot(t); f.open();
      const pages = schedulePages(t, f);
      const manager = await pages.schedulePage(); enterForm(manager); pages.loseReply();
      await manager.save();
      const [original] = saveCalls(pages);
      assert.equal(manager.data.pendingRequest.requestId, original.requestId);
      delete process.env[ready];
      manager.onUnload();
      const reopened = await pages.schedulePage();
      await reopened.reviewPilotPending();
      assert.deepEqual([reopened.data.pilotSchedule.version, reopened.data.pendingRequest, saveCalls(pages).length,
        receiptCalls(pages).length, f.writesSinceAdmission().length], [1, null, 1, 1, 8]);
      assert.deepEqual(modes(f), Array(4).fill('maintenance'));
    });

    test('停写试点首笔：项目归属、缺结构、持有人变化和有效期限均拒写', async t => {
      const f = await admitMaintenancePilot(t); f.open();
      const row = f.rows.get(projectKey);
      delete process.env[epochKey];
      assert.equal((await f.create()).code, 'PROJECT_NOT_WRITABLE');
      f.open();
      assert.equal((await f.create({ projectId: 'p_2' })).code, 'NO_ACCESS');
      assert.equal((await f.create({ form: { ...form, trade: '泥瓦' } })).code, 'BAD_INPUT');
      const worker = f.rows.get(keyOf(workerId));
      f.rows.set(keyOf(workerId), { ...worker, taskDirSchemaVersion: undefined });
      assert.equal((await f.create()).code, 'TASK_DIR_NOT_READY');
      f.rows.set(keyOf(workerId), { ...worker, status: 'removed' });
      assert.equal((await f.create()).code, 'WORKER_INVALID');
      f.rows.set(keyOf(workerId), worker);
      f.rows.set(projectKey, { ...row, scheduleSchemaVersion: undefined });
      const read = await f.main({ ...f.event, action: 'pilot:getFirstSchedule' });
      assert.deepEqual([read.ok, read.canCreate, read.workers.length], [true, false, 0]);
      assert.match(read.writeBlockedReason, /结构准备/);
      assert.equal((await f.create()).code, 'PROJECT_NOT_WRITABLE');
      f.rows.set(projectKey, row);
      const manager = f.rows.get(keyOf(managerId));
      f.faults.beforeTransaction = () => f.rows.set(keyOf(managerId), { ...manager, status: 'removed' });
      assert.equal((await f.create()).code, 'NO_ACCESS');
      f.rows.set(keyOf(managerId), manager);
      const forbidden = ['pilot:removeMember', 'pilot:updateSchedule', 'pilot:saveDemolitionAcceptance', 'pilot:reportIssue', 'pilot:publishSiteRecord'];
      for (const action of forbidden) assert.equal((await f.main({ ...f.event, action })).code, 'PILOT_READ_ONLY');
      const normal = await f.main({ ...f.event, action: 'setScheduleWriteMode', mode: 'ready' });
      assert.equal(normal.ok, false);
      let now = Date.now();
      t.mock.method(Date, 'now', () => now);
      const cutoff = Date.parse(f.until);
      now = cutoff;
      assert.equal((await f.create()).code, 'PROJECT_NOT_WRITABLE');
      now = cutoff - 1;
      f.faults.onAdd = name => { if (name === 'schedule_receipts') now = cutoff; };
      assert.equal((await f.create()).code, 'PROJECT_NOT_WRITABLE');
      delete f.faults.onAdd;
      assert.deepEqual(f.writesSinceAdmission(), []);
      assert.equal(f.rows.get(projectKey), row);
      assert.deepEqual(modes(f), Array(4).fill('maintenance'));
    });

    if (process.env.TEAM_TRIAL_ROLLBACK_REVIEW === '1') {
      test('主聊天复核：实际恢复常驻包后管家按原号核对已写安排', async t => {
        const f = await admitMaintenancePilot(t);
        f.open();
        const pages = schedulePages(t, f);
        const local = new Map();
        pages.changeDisk(local);
        const manager = await pages.schedulePage();
        enterForm(manager);
        pages.loseReply();
        await manager.save();
        const original = manager.data.pendingRequest.requestId;
        assert.ok(local.has(slot));
        manager.onUnload();
        delete process.env[ready];
        delete process.env[epochKey];
        f.main = mainFromZip(standingZip, f.sdk);
        const reopened = await pages.schedulePage();
        await reopened.reviewPilotPending();
        assert.equal(reopened.data.pilotSchedule.version, 1);
        assert.deepEqual(receiptCalls(pages).map(e => e.requestId), [original]);
        assert.equal(saveCalls(pages).length, 1);
        assert.equal(f.writesSinceAdmission().length, 8);
        t.diagnostic(JSON.stringify({saved: 1, review: 1, pending: !!reopened.data.pendingRequest, message: reopened.data.error}));
        assert.equal(reopened.data.pendingRequest?.requestId, undefined, '已写原笔应能凭本人的原号回执结束');
        assert.equal(local.has(slot), false);
      });

      test('主聊天复核：同号请求在首次查询回执与扫描之间完成', async t => {
        const f = await admitMaintenancePilot(t);
        f.open();
        const db = f.sdk.database();
        const run = db.runTransaction;
        let first;
        db.runTransaction = async work => {
          const result = await run(work);
          db.runTransaction = run;
          first = await f.create();
          return result;
        };
        const second = await f.create();
        assert.equal(first.ok, true);
        assert.equal(f.writesSinceAdmission().length, 8);
        t.diagnostic(JSON.stringify({first: first.ok, concurrent: second.ok, code: second.code, committedDocs: 8}));
        assert.deepEqual(second.result, first.result, '相同请求应核对到同一安排');
        assert.equal((await f.create({ form: { ...form, content: '同号异文' } })).code, 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD');
        assert.equal((await f.create({ requestId: 'another-first' })).code, 'PILOT_SCHEDULE_EXISTS');
        assert.deepEqual(modes(f), Array(4).fill('maintenance'));
        for (const table of ['schedules', 'schedule_revisions', 'schedule_receipts', 'audit_events']) {
          assert.equal(f.writesSinceAdmission().filter(key => key.startsWith(table + '/')).length, 1);
        }
      });

      test('原号恢复对照：常驻包拒越权、异文与创建，无可信回执时保留原笔', async t => {
        const f = await admitMaintenancePilot(t); f.open();
        const pages = schedulePages(t, f);
        const local = new Map(); pages.changeDisk(local);
        const manager = await pages.schedulePage(); enterForm(manager); pages.loseReply();
        await manager.save();
        const [saved] = saveCalls(pages);
        const raw = local.get(slot);
        const dbBefore = structuredClone(f.rows);
        delete process.env[ready]; delete process.env[epochKey];
        f.main = mainFromZip(standingZip, f.sdk);
        const query = { ...saved, action: 'pilot:getFirstScheduleReceipt' };
        assert.equal((await f.main(saved)).code, 'PILOT_READ_ONLY');
        assert.equal((await f.main({ ...query, projectId: 'p_2' })).code, 'NO_ACCESS');
        f.context.OPENID = 'synthetic-demolition';
        assert.equal((await f.main(query)).code, 'PILOT_ACCOUNT_CHANGED');
        assert.equal((await f.main({ ...query, expectedActor: workerId })).code, 'NO_ACCESS');
        assert.equal((await pages.schedulePage()).data.pendingRequest, null);
        assert.equal(local.get(slot), raw);
        f.context.OPENID = managerOpenid;
        const reopened = await pages.schedulePage();
        const member = f.rows.get(keyOf(managerId));
        f.faults.beforeTransaction = () => f.rows.set(keyOf(managerId), { ...member, status: 'removed' });
        await reopened.reviewPilotPending();
        assert.equal(reopened.data.pendingRequest.requestId, saved.requestId);
        assert.equal(local.get(slot), raw);
        f.rows.set(keyOf(managerId), member);
        for (const [mutate, expected] of [
          [snapshot => { snapshot.payload.form.content = '同号异文'; }, /不同内容/],
          [snapshot => { snapshot.requestId = 'synthetic-unseen-receipt'; }, /结果待核实/]
        ]) {
          const snapshot = JSON.parse(raw); mutate(snapshot);
          const changed = JSON.stringify(snapshot); local.set(slot, changed);
          const other = await pages.schedulePage(); await other.reviewPilotPending();
          assert.match(other.data.error, expected);
          assert.equal(local.get(slot), changed);
          assert.equal(other.data.canEndPending, false);
          assert.equal(other.data.canRetryPilotPending, false);
        }
        local.set(slot, raw);
        const firstKey = 'schedules/' + f.rows.get(projectKey).pilotFirstScheduleId;
        const first = f.rows.get(firstKey);
        f.rows.set(firstKey, { ...first, createdByUserId: owner });
        const mismatched = await pages.schedulePage(); await mismatched.reviewPilotPending();
        assert.match(mismatched.data.error, /记录归属待核实/);
        assert.equal(local.get(slot), raw);
        f.rows.set(firstKey, first);
        const valid = await pages.schedulePage(); await valid.reviewPilotPending();
        assert.equal(local.has(slot), false);
        assert.deepEqual(f.rows, dbBefore);
        assert.equal(saveCalls(pages).length, 1);
        assert.equal(f.writesSinceAdmission().length, 8);
      });

      test('原号恢复对照：扫描前另一端已写异号、同号异文或窗口已到期均拒绝', async t => {
        for (const scenario of ['different-id', 'different-body', 'expired']) {
          const f = await admitMaintenancePilot(t); f.open();
          const db = f.sdk.database();
          const run = db.runTransaction;
          let first;
          const now = Date.now;
          db.runTransaction = async work => {
            const result = await run(work);
            db.runTransaction = run;
            const alternate = scenario === 'different-id' ? { requestId: 'first-other-number' }
              : scenario === 'different-body' ? { form: { ...form, content: '另一端原文' } } : {};
            first = await f.create(alternate);
            if (scenario === 'expired') Date.now = () => Date.parse(f.until);
            return result;
          };
          try {
            const second = await f.create();
            assert.equal(first.ok, true, first.message);
            assert.equal(second.code, { 'different-id': 'PILOT_SCHEDULE_EXISTS',
              'different-body': 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD', expired: 'PROJECT_NOT_WRITABLE' }[scenario]);
            assert.equal(f.writesSinceAdmission().length, 8);
            assert.deepEqual(modes(f), Array(4).fill('maintenance'));
          } finally { Date.now = now; }
        }
      });
    }

    test('停写试点首笔：扫描后维护代次变化，原窗口无法借重扫写入', async t => {
      const f = await admitMaintenancePilot(t); f.open();
      let transactions = 0;
      f.faults.onTransaction = () => {
        if (++transactions === 2) f.rows.set(projectKey, { ...f.rows.get(projectKey), scheduleEpoch: 4 });
      };
      const saved = await f.create();
      assert.equal(saved.code, 'PROJECT_NOT_WRITABLE');
      assert.match(saved.message, /维护代次/);
      assert.equal(transactions, 2);
      assert.equal(f.rows.get(projectKey).pilotFirstScheduleId, undefined);
      assert.deepEqual(modes(f), Array(4).fill('maintenance'));
      assert.deepEqual(f.writesSinceAdmission(), []);
    });
  }

  test('首笔拆改排工 R1：无效日期在原页纠正，首次保存前零请求、零草稿', async t => {
    const f = scheduleFixture(t); f.open();
    const pages = schedulePages(t, f);
    const local = new Map(); pages.changeDisk(local);
    const page = await pages.schedulePage();
    enterForm(page, { start: form.endDate, end: form.startDate });
    await page.save();
    assert.match(page.data.error, /结束日期不能早于/);
    assert.equal(page.data.form.content, form.content);
    assert.deepEqual([saveCalls(pages).length, local.has(slot), f.writes.length], [0, false, 0]);
    enterForm(page);
    await page.save();
    assert.deepEqual([page.data.pilotSchedule.version, saveCalls(pages).length, local.has(slot), f.writes.length], [1, 1, false, 8]);
  });

  test('首笔拆改排工 R1：兼容旧版无效日期原笔，实际核对并结束后只保存一次', async t => {
    const f = scheduleFixture(t); f.open();
    const pages = schedulePages(t, f);
    const fixedId = 'synthetic-upgrade-reversed-dates';
    const local = new Map([[slot, JSON.stringify({ schema: 'schedule-pending/1', envId: env, userId: managerId,
      projectId, action: 'create', requestId: fixedId, scheduleId: null, expectedVersion: null,
      payload: { form: { ...form, startDate: form.endDate, endDate: form.startDate }, reason: '', expectedConfirmed: false },
      createdAt: '2030-04-01T00:00:00.000Z' })]]);
    const raw = local.get(slot);
    pages.changeDisk(local);
    const page = await pages.schedulePage();
    assert.equal(page.data.pendingRequest.requestId, fixedId);
    await page.reviewPilotPending();
    assert.equal(page.data.canEndPending, true);
    assert.equal(local.get(slot), raw);
    await page.endPilotPending();
    assert.deepEqual(receiptCalls(pages).map(event => event.requestId), [fixedId, fixedId]);
    assert.deepEqual([page.data.canManage, local.has(slot), saveCalls(pages).length, f.writes.length], [true, false, 0, 0]);
    assert.equal(page.data.form.content, form.content);
    enterForm(page);
    await page.save();
    assert.equal(page.data.pilotSchedule.version, 1);
    assert.notEqual(saveCalls(pages)[0].requestId, fixedId);
    assert.equal(f.writes.length, 8);
    t.diagnostic('核对＋结束：回执查询 2，保存 0，库写入 0，槽位 1→0；纠正后保存 1，库写入 8。');
  });

  test('首笔拆改排工 R1：另一端先保存，重进后主动结束不更改原安排和历史', async t => {
    const f = scheduleFixture(t); f.open();
    const pages = schedulePages(t, f);
    const local = new Map(); pages.changeDisk(local);
    const page = await pages.schedulePage(); enterForm(page);
    pages.loseRequest(); await page.save(); page.onUnload();
    const [original] = saveCalls(pages);
    const text = '另一端原文：核对客卫拆改';
    const other = await f.create({ requestId: 'synthetic-other-phone-r1', form: { ...form, content: text } });
    assert.equal(other.ok, true);
    const before = structuredClone(f.rows);
    const reopened = await pages.schedulePage();
    await reopened.reviewPilotPending();
    assert.equal(reopened.data.canEndPending, true);
    assert.equal(local.has(slot), true);
    await reopened.endPilotPending();
    assert.deepEqual(receiptCalls(pages).map(event => event.requestId), [original.requestId, original.requestId]);
    assert.equal(saveCalls(pages).length, 1);
    assert.equal(local.has(slot), false);
    assert.equal(reopened.data.pendingRequest, null);
    assert.deepEqual([reopened.data.pilotSchedule.id, reopened.data.pilotSchedule.content], [other.result.scheduleId, text]);
    assert.deepEqual(f.rows, before);
    assert.equal((await f.main(original)).code, 'PILOT_SCHEDULE_EXISTS');
    assert.equal(f.writes.length, 8);
    t.diagnostic('另一端保存后，核对＋结束：回执查询 2、保存及库写入新增 0，槽位 1→0。旧号随后到达仍被拒。');
  });

  test('首笔拆改排工 R1：在途、换账号和事务内失权保留原笔，迟到成功按原号读回', async t => {
    const f = scheduleFixture(t); f.open();
    const pages = schedulePages(t, f);
    const local = new Map(); pages.changeDisk(local);
    const page = await pages.schedulePage(); enterForm(page);
    const release = pages.holdNextSave();
    const later = page.save();
    page.onUnload();
    const raw = local.get(slot);
    const reopened = await pages.schedulePage();
    await reopened.reviewPilotPending();
    assert.equal(reopened.data.canEndPending, false);
    await reopened.endPilotPending();
    assert.deepEqual([saveCalls(pages).length, local.get(slot), f.writes.length], [1, raw, 0]);
    f.context.OPENID = 'synthetic-demolition';
    assert.equal((await pages.schedulePage()).data.pendingRequest, null);
    f.context.OPENID = managerOpenid;
    const manager = f.rows.get(keyOf(managerId));
    f.faults.beforeTransaction = () => f.rows.set(keyOf(managerId), { ...manager, status: 'left' });
    await reopened.reviewPilotPending();
    assert.equal(reopened.data.canEndPending, false);
    assert.equal(local.get(slot), raw);
    f.rows.set(keyOf(managerId), manager);
    pages.loseReply(); release(); await later;
    assert.equal(local.get(slot), raw);
    await reopened.reviewPilotPending();
    assert.deepEqual([reopened.data.pilotSchedule.version, saveCalls(pages).length, local.has(slot), f.writes.length], [1, 1, false, 8]);
  });

  test('首笔拆改排工 R1：同页返回和重读复核后保留全表，人员或首笔状态变化时显示最新结果', async t => {
    const f = scheduleFixture(t); f.open();
    const pages = schedulePages(t, f);
    const local = new Map(); pages.changeDisk(local);
    const mason = f.rows.get(keyOf(masonId));
    f.rows.set(keyOf(masonId), { ...mason, trades: ['泥瓦', '拆改'] });
    const page = await pages.schedulePage();
    const fill = () => {
      enterForm(page, { expected: '2030-04-10' });
      page.changeWorker({ detail: { value: String(page.data.workers.findIndex(worker => worker.id === masonId)) } });
      page.chooseRest({ detail: { value: form.endDate } });
      page.addRest(); page.toggleExpectedConfirmed();
    };
    fill();
    const filled = structuredClone(page.data.form);
    page.onHide(); const waiting = page.onShow();
    assert.equal(page.data.canManage, false);
    assert.equal(page.data.form.content, undefined);
    await waiting;
    await page.initPilot();
    assert.deepEqual(page.data.form, filled);
    assert.equal(page.data.restDate, form.endDate);
    assert.equal(page.data.expectedConfirmed, true);
    assert.equal(page.data.workers[page.data.workerIndex].id, masonId);
    assert.deepEqual([local.size, saveCalls(pages).length, f.writes.length], [0, 0, 0]);
    f.context.OPENID = 'synthetic-demolition'; await page.onShow();
    assert.equal(page.data.canManage, false);
    assert.equal(page.data.form.content, '');
    f.context.OPENID = managerOpenid; await page.onShow();
    assert.equal(page.data.form.content, '');
    fill();
    page.projectId = 'p_' + '9'.repeat(32); await page.onShow();
    assert.equal(page.data.canManage, false);
    page.projectId = projectId; await page.onShow();
    assert.equal(page.data.form.content, '');
    fill();
    f.rows.set(keyOf(masonId), mason); await page.initPilot();
    assert.deepEqual([page.data.form.workerId, page.data.form.content, page.data.expectedConfirmed], [workerId, '', false]);
    enterForm(page);
    assert.equal((await f.create({ requestId: 'synthetic-during-unsent-form', form: { ...form, content: '现行安排' } })).ok, true);
    await page.initPilot();
    assert.deepEqual([page.data.canManage, page.data.form.content, page.data.pilotSchedule.content], [false, '', '现行安排']);
    assert.deepEqual([local.size, saveCalls(pages).length, f.writes.length], [0, 0, 8]);
  });
}
