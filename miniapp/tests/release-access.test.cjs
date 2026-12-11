'use strict';
const test = require('node:test');
// 固化首次集中审查中的读取时序，使用内存依赖和实际业务服务。
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const base = '../cloudfunctions/memberAccess/';
const { createExtraWorkService } = require(base + 'extra-work-service');
const { createMaterialService } = require(base + 'material-service');
const { createDesignService } = require(base + 'design-service');
const { createWarrantyService } = require(base + 'warranty-service');
const { createStageService } = require(base + 'stage-service');
const { STAGES } = require(base + 'schedule-service');
const { ordinaryStages } = require(base + 'site-media-access');
const projectId = 'p_' + '4'.repeat(32);
const reader = { user: { _id: 'synthetic-reader', status: 'active' }, isAdmin: false };
const owner = { user: { _id: 'synthetic-owner', status: 'active' }, isAdmin: false };
const check = (ok, code, message) => {
  if (!ok) throw Object.assign(new Error(message || code), { code });
};
const hash = value => createHash('sha256').update(value).digest('hex');
const memberId = 'm_' + hash(projectId + ':' + reader.user._id).slice(0, 40);
const project = { _id: projectId, name: '合成项目', status: 'active', scheduleWriteMode: 'ready',
  primaryOwnerUserId: owner.user._id };
const family = () => ({ _id: memberId, userId: reader.user._id, projectId, roles: ['家庭成员'],
  status: 'active', version: 1, extraPriceAccess: { 家庭成员: 1 } });
const routes = {
  material: [createMaterialService, 'getMaterialBatches', 'material_batches'],
  extra: [createExtraWorkService, 'getExtraWork', 'extra_work'],
  design: [createDesignService, 'getDesigns', 'design_records'],
  warranty: [createWarrantyService, 'getWarranty', 'warranty_records']
};
async function observe(kind, change) {
  const [service, method, table] = routes[kind];
  const member = family();
  let checks = 0, scans = 0;
  if (change === 'alreadyRevoked') member.extraPriceAccess = {};
  const api = service({ check, hash, setField: x => x,
    get: async name => name === 'users' ? reader.user : null,
    readProjectAccess: async id => {
      checks++;
      check(id === projectId && member.status === 'active', 'NO_ACCESS');
      return { project: { ...project, status: kind === 'warranty' ? 'completed' : 'active' },
        member: structuredClone(member) };
    },
    findPage: async (name, where) => {
      assert.equal(where.projectId, projectId);
      assert.equal(name, table);
      scans++;
      if (change === 'rejoin') member.version++;
      if (change === 'leave') member.status = 'removed';
      if (change === 'revoke') member.extraPriceAccess = {};
      const row = { _id: 'synthetic-item', projectId, version: 1, status: 'pending', history: [] };
      if (kind === 'material') return [{ ...row, form: { name: '合成材料' }, media: [] }];
      if (kind === 'extra') return [{ ...row, proposalVersion: 1, proposal: { name: '合成增项',
        price: { material: 100, labor: 200, total: 300 } } }];
      return [];
    }
  });
  let result;
  try {
    const response = await api[method]({ projectId }, reader);
    const rows = response.batches || response.rows;
    result = { outcome: 'returned', rows: rows.length,
      materialName: rows[0]?.form?.name, amount: rows[0]?.proposal?.price?.total ?? null };
  } catch (e) {
    if (e.code !== 'NO_ACCESS') throw e;
    result = { outcome: e.code };
  }
  assert.equal(scans, 1);
  return { kind, change, checks, ...result };
}
async function stageRead(stage, change) {
  const { prefix } = ordinaryStages.get(stage);
  const current = { ...project, stageAcceptanceWriteMode: 'ready', waterproofNodes: [],
    [prefix + 'Version']: 1, [prefix + 'Status']: stage === '竣工验收与交付' ? 'review' : 'applied',
    [prefix + 'Submitter']: 'synthetic-manager' };
  const asset = { _id: 'photo', mediaType: 'image', capturedAt: '2026-12-08T00:00:00Z',
    stage, projectId, mode: 'stageAcceptance', recordId: 'record', status: 'confirmed', finalFileID: 'synthetic-file',
    stageVersion: 0, operation: stage === '竣工验收与交付' ? 'submit' : 'apply',
    requestId: 'request', ownerUserId: 'synthetic-author', source: 'camera',
    finalization: { state: 'confirmed' }, frozen: { detection: { verdict: 'pass' } } };
  const record = { _id: asset.recordId, stage, projectId, version: 1, userId: asset.ownerUserId,
    operation: asset.operation, requestId: asset.requestId,
    media: [{ id: asset._id, type: 'image', capturedAt: asset.capturedAt }] };
  let active = true, issued = 0, version = 1;
  if (change === 'wrongRequest') asset.requestId = 'other-request';
  const service = createStageService({ check, hash, config: {},
    get: async (table, id) => table === 'media_assets' && id === asset._id ? asset :
      table === 'stage_acceptance_history' && id === record._id ? record : null,
    projectAccess: async () => {
      check(active, 'NO_ACCESS');
      return { project: current, member: { ...family(), version } };
    },
    storage: { createTempURL: async () => {
      issued++;
      if (change === 'leave') active = false;
      if (change === 'rejoin') version += 2;
      return { url: 'synthetic-local-result' };
    } }
  }, stage);
  try {
    const result = await service({ action: 'getDemolitionMedia', projectId, expectedActor: reader.user._id,
      mediaId: asset._id, historyVersion: change === 'wrongVersion' ? 2 : 1 }, reader);
    assert.equal(result.url, 'synthetic-local-result');
    return 'returned';
  } catch (e) {
    if (e.code !== 'NO_ACCESS') throw e;
    return issued ? 'deniedAfterIssue' : 'deniedBeforeIssue';
  }
}

test('读取期间退册、重入和撤销报价权后不返回旧资料', async () => {
  for (const kind of Object.keys(routes)) assert.equal((await observe(kind, 'leave')).outcome, 'NO_ACCESS');
  for (const kind of ['material', 'extra']) assert.equal((await observe(kind, 'rejoin')).outcome, 'NO_ACCESS');
  assert.equal((await observe('extra', 'none')).amount, 300);
  for (const change of ['revoke', 'alreadyRevoked']) assert.equal((await observe('extra', change)).amount, null);
});

test('11 阶段均须正确版次，取链期间退册时不返回地址', async () => {
  assert.equal(STAGES.length, 11);
  for (const stage of STAGES) {
    assert.equal(await stageRead(stage, 'none'), 'returned', stage);
    assert.equal(await stageRead(stage, 'wrongVersion'), 'deniedBeforeIssue', stage);
    assert.equal(await stageRead(stage, 'wrongRequest'), 'deniedBeforeIssue', stage);
    assert.equal(await stageRead(stage, 'leave'), 'deniedAfterIssue', stage);
    assert.equal(await stageRead(stage, 'rejoin'), 'deniedAfterIssue', stage);
  }
});
