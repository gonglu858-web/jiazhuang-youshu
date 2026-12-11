'use strict';
// siteMedia 专用「窄权限」真源：只提供确认既有上传意图所需的最小身份/项目/写准入复核。
// 由 scripts/assemble-site-media.cjs 逐字节复制为 cloudfunctions/siteMedia/access.js；
// 两包同源、自包含，不 require memberAccess 的完整管理接口（不额外暴露任何旧管理动作）。
// 口径与 memberAccess/service.js 的 identity/projectAccess、site-record-service.js 的
// assertSiteRecordWritable/assertWriteAdmission 一致：同一 APPID/OPENID hash、同一成员 key、
// 同一 ready/schema/schedule 门槛与在册师傅工种/当天安排校验。

const crypto = require('node:crypto');
const APPID = 'wxfb4db1615ac15531';
const SITE_RECORD_SCHEMA_VERSION = 1;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const trialKey = (value, pattern) => typeof value === 'string' && pattern.test(value);
function ownerDecisionTrial(t) {
  return ['masonryDecision', 'utilitiesDecision', 'carpentryDecision'].includes(t?.route);
}
function isEvidenceResume(trial) {
  return trial?.route === 'utilitiesResume' || trial?.route === 'tilingResume' || trial?.route === 'carpentryResume';
}
function isTilingRecovery(trial) {
  return trial?.route === 'tilingResume' && (trial.firstPhotoObjectState !== undefined ||
    trial.batchId === 'tiling01-7fe723-20261130-0049');
}
function tilingRecoveryDigests(trial) {
  const digests = trial?.originalPhotoDigests;
  return isTilingRecovery(trial) && trial.firstPhotoObjectState !== 'unknown' &&
    trial.bucketVersioning === 'disabled' && Array.isArray(digests) &&
    digests.length === 3 && [0, 1, 2].every(i => typeof digests[i] === 'string' && /^[a-f0-9]{64}$/.test(digests[i]))
    ? digests : null;
}
const threePersonStages = new Map([
  ['paintingTrial', { stage: '油漆施工', api: 'Painting', requestPrefix: 'paint' }],
  ['groutingTrial', { stage: '美缝', api: 'Grouting', requestPrefix: 'grout' }],
  ['installationTrial', { stage: '安装与收口', api: 'Installation', requestPrefix: 'install' }],
  ['cleaningTrial', { stage: '保洁', api: 'Cleaning', requestPrefix: 'clean' }]
]);
const threePersonTrial = trial => threePersonStages.get(trial?.route);

function validDemolitionTrial(t) {
  if (!t || !trialKey(t.projectId, /^p_[A-Za-z0-9_-]{1,98}$/) ||
      !trialKey(t.batchId, /^[A-Za-z0-9_-]{1,64}$/)) return false;
  const water = t.route === 'waterproofResume';
  const threePerson = threePersonTrial(t);
  if (t.route === 'carpentryResume' && t.bucketVersioning !== 'disabled') return false;
  if (t.firstPhotoObjectState !== undefined && (t.route !== 'tilingResume' ||
      !['absent', 'present', 'unknown'].includes(t.firstPhotoObjectState))) return false;
  if (t.evidenceWindow != null && !isEvidenceResume(t) && !water && !threePerson) return false;
  if (isEvidenceResume(t) || water || threePerson) {
    const w = t.evidenceWindow;
    if (t.ownerReviewWindow != null || !w ||
        ![w.startsAtMs, w.endsAtMs, w.issueEpoch, w.scheduleEpoch, w.projectVersion].every(n => Number.isSafeInteger(n) && n >= 0) ||
        w.projectVersion < 1 || w.issueEpoch > Number.MAX_SAFE_INTEGER - 2 ||
        w.endsAtMs <= w.startsAtMs || w.endsAtMs - w.startsAtMs > 90 * 60000) return false;
    if (threePerson && w.issueEpoch > Number.MAX_SAFE_INTEGER - 3) return false;
    if (water && (!Number.isSafeInteger(w.startVersion) || w.startVersion < 0 ||
        !Array.isArray(w.steps) || w.steps.length < 1 || w.steps.length > 2 ||
        !w.steps.every(s => ['apply','node0','node1','node2','secondCoat','submit','decision'].includes(s)))) return false;
  } else if (ownerDecisionTrial(t)) {
    if (!t.ownerReviewWindow || typeof t.ownerReviewWindow !== 'object') return false;
  } else if (t.route !== undefined && (!['rework', 'masonryRead', 'utilitiesRead'].includes(t.route) || t.ownerReviewWindow != null)) return false;
  const actors = [t.workerUserId, t.managerUserId, t.ownerUserId];
  return actors.every(id => trialKey(id, /^u_[0-9a-f]{40}$/)) && new Set(actors).size === 3;
}
function demolitionOperations(t, decision = 'accept') {
  if (isTilingRecovery(t)) return ['apply'];
  if (ownerDecisionTrial(t) || threePersonTrial(t)) return ['apply', 'submit', decision];
  if (['masonryRead', 'utilitiesRead', 'utilitiesResume', 'tilingResume', 'carpentryResume'].includes(t.route)) return ['apply', 'submit'];
  return t.route === 'rework' ? ['apply', 'submit', 'reject', 'arrange'] : ['apply', 'submit', 'accept'];
}
function trialStage(t) {
  const threePerson = threePersonTrial(t);
  if (threePerson) return threePerson.stage;
  if (t.route === 'carpentryResume' || t.route === 'carpentryDecision') return '木工施工';
  if (t.route === 'tilingResume') return '泥瓦铺贴';
  if (t.route === 'waterproofResume') return '防水与闭水试验';
  if (['utilitiesRead', 'utilitiesResume', 'utilitiesDecision'].includes(t.route)) return '水电隐蔽工程';
  return ['masonryRead', 'masonryDecision'].includes(t.route) ? '砌墙' : '拆改';
}
function demolitionPlan(t, operation, expectedVersion) {
  if (!validDemolitionTrial(t)) return null;
  const water = t.route === 'waterproofResume';
  const version = water ? expectedVersion : demolitionOperations(t, operation === 'reject' ? 'reject' : 'accept').indexOf(operation);
  let nodeIndex;
  if (water) {
    if (!Number.isSafeInteger(version)) return null;
    const step = t.evidenceWindow.steps[version - t.evidenceWindow.startVersion];
    if (!step) return null;
    if (step.startsWith('node') || step === 'secondCoat') {
      if (operation !== 'waterNode') return null;
      nodeIndex = step === 'secondCoat' ? 3 : Number(step.slice(4));
    } else if (step === 'decision' ? !['accept', 'reject'].includes(operation) : step !== operation) return null;
  }
  if (version < 0) return null;
  const userId = { apply: t.workerUserId, submit: t.managerUserId, waterNode: t.managerUserId, arrange: t.managerUserId,
    accept: t.ownerUserId, reject: t.ownerUserId }[operation];
  const stage = trialStage(t);
  const requestId = water ? 'water-' + t.batchId + '-' + version + '-' + operation :
    (threePersonTrial(t)?.requestPrefix ?? { '拆改': 'dem', '砌墙': 'mas', '水电隐蔽工程': 'util', '泥瓦铺贴': 'tile', '木工施工': 'wood' }[stage]) +
      '-' + t.batchId + '-' + operation;
  const identity = [t.projectId, userId, requestId];
  if (stage !== '拆改') identity.push(stage);
  const eventId = 'sa_' + hash(JSON.stringify(identity)).slice(0, 40);
  const needsPhotos = operation === 'apply' || (water ? operation === 'waterNode' : operation === 'submit');
  const photos = needsPhotos ? [1, 2, 3].map(i => {
    const clientKey = 'photo-' + i;
    const uploadId = 'sm_' + hash(JSON.stringify([eventId, clientKey])).slice(0, 40);
    return { clientKey, uploadId, cloudPath: 'temp/site-records/' + t.projectId + '/' + eventId + '/' + uploadId + '.jpg' };
  }) : [];
  return { userId, version, operation, requestId, eventId, photos,
    ...(isTilingRecovery(t) ? { firstPhotoRecovery: true } : {}),
    ...(nodeIndex !== undefined ? { nodeIndex } : {}) };
}
function demolitionConfigValid(config) {
  return validDemolitionTrial(config.demolitionTrial) && config.enabled === true &&
    config.rectificationProjectId == null && config.rectificationTrial == null && config.originalReportTrial == null;
}
// 只供专用包使用。两次业务提交各自递增 issueEpoch，成员和施工版本须始终匹配开窗基线。
function evidenceWindowOpen(project, trial, atMs, viewing = false) {
  if (!isEvidenceResume(trial) || !validDemolitionTrial(trial)) return false;
  const w = trial.evidenceWindow;
  const { prefix } = ordinaryStages.get(trialStage(trial));
  const recordedVersion = project[prefix + 'Version'];
  const status = project[prefix + 'Status'];
  const version = recordedVersion ?? 0;
  const expectedPhase = viewing
    ? version === 2 && status === 'review' && project[prefix + 'Submitter'] === trial.managerUserId
    : (recordedVersion == null && status == null) || (version === 1 && status === 'applied');
  return expectedPhase && project._id === trial.projectId && project.status === 'active' && project.scope === 'identity-test' &&
    project.ownerUserId === trial.ownerUserId && project.primaryOwnerUserId === trial.ownerUserId &&
    project.version === w.projectVersion && project.stageAcceptanceWriteMode === (viewing ? 'maintenance' : 'ready') &&
    project.scheduleWriteMode === 'maintenance' && project.scheduleSchemaVersion === 1 && project.scheduleEpoch === w.scheduleEpoch &&
    project.issueWriteMode === 'maintenance' && project.issueSchemaVersion === 1 && project.issueEpoch === w.issueEpoch + version &&
    w.startsAtMs <= atMs && atMs < w.endsAtMs;
}
function waterproofWindowMatches(project, trial, time) {
  if (trial?.route !== 'waterproofResume' || !validDemolitionTrial(trial)) return false;
  const w = trial.evidenceWindow;
  const offset = (project.waterproofVersion ?? 0) - w.startVersion;
  return project._id === trial.projectId && project.waterproofWindowId === trial.batchId &&
    project.status === 'active' && project.scope === 'identity-test' &&
    project.ownerUserId === trial.ownerUserId && project.primaryOwnerUserId === trial.ownerUserId &&
    project.version === w.projectVersion && project.scheduleEpoch === w.scheduleEpoch &&
    project.issueEpoch === w.issueEpoch + offset && offset >= 0 && offset <= w.steps.length &&
    project.scheduleWriteMode === 'maintenance' && project.scheduleSchemaVersion === 1 &&
    project.issueWriteMode === 'maintenance' && project.issueSchemaVersion === 1 &&
    w.startsAtMs <= time && time < w.endsAtMs;
}
function threePersonWindowMatches(project, trial, time) {
  const flow = threePersonTrial(trial);
  if (!flow || !validDemolitionTrial(trial)) return false;
  const { prefix } = ordinaryStages.get(flow.stage);
  const w = trial.evidenceWindow;
  const version = project[prefix + 'Version'] ?? 0;
  return project._id === trial.projectId && project[prefix + 'WindowId'] === trial.batchId &&
    project.status === 'active' && project.scope === 'identity-test' &&
    project.ownerUserId === trial.ownerUserId && project.primaryOwnerUserId === trial.ownerUserId &&
    Number.isSafeInteger(version) && version >= 0 && version <= 3 &&
    (version < 2 || project[prefix + 'Submitter'] === trial.managerUserId) &&
    project.version === w.projectVersion && project.issueEpoch === w.issueEpoch + version &&
    project.scheduleWriteMode === 'maintenance' && project.scheduleSchemaVersion === 1 && project.scheduleEpoch === w.scheduleEpoch &&
    project.issueWriteMode === 'maintenance' && project.issueSchemaVersion === 1 &&
    w.startsAtMs <= time && time < w.endsAtMs;
}
function threePersonActor(trial, member, userId) {
  const flow = threePersonTrial(trial);
  if (!flow) return false;
  if (member?.status !== 'active' || !Array.isArray(member.roles)) return false;
  return (userId === trial.ownerUserId && member.roles.includes('主业主')) ||
    (userId === trial.managerUserId && member.roles.includes('管家')) ||
    (userId === trial.workerUserId && member.roles.includes('师傅') && member.trades?.includes(ordinaryStages.get(flow.stage).trade));
}
// 收尾仍校验原项目、原批和当前岗位，独立于业务时限与问题／施工开关。
function threePersonClosure(project, trial, member, userId) {
  const flow = threePersonTrial(trial);
  if (!flow || !validDemolitionTrial(trial)) return null;
  const { prefix } = ordinaryStages.get(flow.stage);
  if (project._id !== trial.projectId || project[prefix + 'WindowId'] !== trial.batchId ||
      project.scope !== 'identity-test' || project.status !== 'active' ||
      project.ownerUserId !== trial.ownerUserId || project.primaryOwnerUserId !== trial.ownerUserId ||
      ![trial.managerUserId, trial.ownerUserId].includes(userId) || !threePersonActor(trial, member, userId) ||
      !['ready', 'maintenance'].includes(project.stageAcceptanceWriteMode)) return null;
  const mode = value => ['ready', 'maintenance'].includes(value) ? value : 'unknown';
  return { stage: project.stageAcceptanceWriteMode, schedule: mode(project.scheduleWriteMode), issue: mode(project.issueWriteMode) };
}
const validOriginalReportTrial = trial => trial && typeof trial === 'object' && !Array.isArray(trial) &&
  trialKey(trial.projectId, /^p_[A-Za-z0-9_-]{1,98}$/) &&
  trialKey(trial.workerUserId, /^u_[A-Za-z0-9_-]{1,98}$/) &&
  trialKey(trial.managerEvidenceIssueId, /^is_[A-Za-z0-9_-]{1,157}$/) &&
  trialKey(trial.reportRequestId, /^[A-Za-z0-9_-]{1,160}$/) &&
  trialKey(trial.clientKey, /^[A-Za-z0-9_-]{1,80}$/) &&
  ['title', 'location', 'description'].every(key => typeof trial[key] === 'string' && trial[key].trim()) &&
  Number.isSafeInteger(trial.scheduleEpoch) && trial.scheduleEpoch >= 0 &&
  Number.isSafeInteger(trial.issueEpoch) && trial.issueEpoch >= 0 && trial.issueEpoch < Number.MAX_SAFE_INTEGER;
const originalReportTrialConfigValid = config => config.originalReportTrial == null ||
  (config.rectificationProjectId == null && config.rectificationTrial == null &&
    validOriginalReportTrial(config.originalReportTrial));
const originalReportTrialProjectReady = (project, trial) => validOriginalReportTrial(trial) &&
  project && project._id === trial.projectId && project.status === 'active' &&
  project.scope === 'identity-test' && project.issueWriteMode === 'ready' &&
  project.issueSchemaVersion === 1 && project.issueEpoch === trial.issueEpoch &&
  project.scheduleWriteMode === 'maintenance' && project.scheduleSchemaVersion === 1 &&
  project.scheduleEpoch === trial.scheduleEpoch;
const originalReportTrialUploadId = trial => `mu_${hash(JSON.stringify(['issueReport', trial.projectId,
  trial.workerUserId, trial.reportRequestId, trial.reportRequestId, trial.clientKey])).slice(0, 32)}`;
const originalReportTrialCloudPath = trial =>
  `temp/site-records/${trial.projectId}/${trial.reportRequestId}/${originalReportTrialUploadId(trial)}.jpg`;
const originalReportTrialDeclarationMatches = declared => declared?.mediaType === 'image' &&
  declared.source === 'camera' && declared.contentType === 'image/jpeg' &&
  Number.isSafeInteger(declared.bytes) && declared.bytes > 0 &&
  typeof declared.capturedAt === 'string' && declared.capturedAt.length > 0 &&
  (declared.durationSeconds === undefined || declared.durationSeconds === 0);
const originalReportTrialAssetMatches = (asset, trial, openid) => !!asset &&
  asset._id === originalReportTrialUploadId(trial) && asset.projectId === trial.projectId &&
  asset.ownerUserId === trial.workerUserId && typeof openid === 'string' && !!openid &&
  asset.ownerOpenid === openid && asset.mode === 'issueReport' &&
  asset.requestId === trial.reportRequestId && asset.submissionRequestId === trial.reportRequestId &&
  asset.clientKey === trial.clientKey && asset.originalReportTrial === true &&
  asset.trialScheduleEpoch === trial.scheduleEpoch && asset.trialIssueEpoch === trial.issueEpoch &&
  asset.issueId === undefined && asset.round === undefined && asset.mediaType === 'image' &&
  asset.source === 'camera' && originalReportTrialDeclarationMatches(asset.declared) &&
  asset.cloudPath === originalReportTrialCloudPath(trial) &&
  (asset.tempCloudPath === undefined || asset.tempCloudPath === asset.cloudPath);
const trialEnabledFor = (config, projectId) => config?.rectificationTrial != null &&
  config.rectificationProjectId === projectId;
// 同题试件在登记 A 时复用原始照片的固定路径规则，B 仍走第 1 轮整改规则。
function sameIssueConfigValid(config) {
  const trial = config?.rectificationTrial;
  return trial?.sameIssuePhotos === true && validOriginalReportTrial(trial) &&
    config.rectificationProjectId === trial.projectId && config.originalReportTrial == null &&
    trialKey(trial.rectRequestId, /^[A-Za-z0-9_-]{1,160}$/) && trial.rectRequestId !== trial.reportRequestId;
}
function originalPhaseConfig(config) {
  return { ...config, rectificationTrial: null, rectificationProjectId: null,
    originalReportTrial: config.rectificationTrial };
}
const validTrial = trial => trial && typeof trial === 'object' && !Array.isArray(trial) &&
  typeof trial.workerUserId === 'string' && /^u_[A-Za-z0-9_-]{1,98}$/.test(trial.workerUserId) &&
  typeof trial.reportRequestId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(trial.reportRequestId) &&
  Number.isSafeInteger(trial.scheduleEpoch) && trial.scheduleEpoch >= 0;
const trialProjectReady = (project, trial) => validTrial(trial) && project &&
  project.status === 'active' && project.scope === 'identity-test' &&
  project.issueWriteMode === 'ready' && project.issueSchemaVersion === 1 &&
  Number.isInteger(project.issueEpoch) && project.issueEpoch >= 0 &&
  project.scheduleWriteMode === 'maintenance' && project.scheduleSchemaVersion === 1 &&
  project.scheduleEpoch === trial.scheduleEpoch;

async function readTrialReport(get, projectId, trial, source) {
  const key = `ir_${hash(`${projectId}:${trial.workerUserId}:${trial.reportRequestId}`).slice(0, 40)}`;
  const receipt = await get('issue_receipts', key, source);
  if (!receipt) return { receipt: null, issue: null };
  const id = receipt.result?.issueId;
  const validWindow = trial.sameIssuePhotos === true
    ? receipt.originalReportTrial === true && receipt.sameIssuePhotos === true &&
      receipt.trialIssueEpoch === trial.issueEpoch && receipt.result?.mediaCount === 1
    : receipt.rectificationTrial === true;
  if (!validWindow || receipt.projectId !== projectId ||
      receipt.ownerUserId !== trial.workerUserId || receipt.requestId !== trial.reportRequestId ||
      receipt.action !== 'reportIssue' || receipt.trialScheduleEpoch !== trial.scheduleEpoch ||
      typeof receipt.ownerOpenid !== 'string' || !receipt.ownerOpenid ||
      receipt.result?.version !== 1 || receipt.result.status !== 'checking' ||
      typeof id !== 'string' || !/^is_[A-Za-z0-9_-]{1,157}$/.test(id)) {
    return { receipt, issue: null };
  }
  const issue = await get('issues', id, source);
  return { receipt, issue: issue && issue._id === id && issue.projectId === projectId &&
    issue.reporterUserId === trial.workerUserId && issue.reporterRole === '师傅' &&
    (!trial.sameIssuePhotos || (issue.originalMedia?.length === 1 &&
      issue.originalMedia[0].id === originalReportTrialUploadId(trial))) ? issue : null };
}

const singleDemolitionDeclared = config => Object.hasOwn(config?.pilotAdmission || {}, 'singleDemolition');

function pilotStageWindow(config) {
  const pilot = config?.pilotAdmission, window = pilot?.stages;
  if (!(pilot?.enabled === true && /^p_[a-f0-9]{32}$/.test(pilot.projectId) && /^u_[a-f0-9]{40}$/.test(pilot.ownerUserId) &&
    window?.enabled === true && typeof window.writeEnabled === 'boolean' && Number.isSafeInteger(window.endsAtMs) &&
    config.demolitionTrial == null && config.rectificationProjectId == null && config.rectificationTrial == null &&
    config.originalReportTrial == null)) return null;
  if (singleDemolitionDeclared(config)) {
    const scope = pilot.singleDemolition;
    if (Object.hasOwn(pilot, 'siteRecord') || typeof config.envId !== 'string' || !config.envId ||
        !scope || !/^s_[A-Za-z0-9_-]{1,98}$/.test(scope.scheduleId) || scope.scheduleVersion !== 1 ||
        !/^u_[a-f0-9]{40}$/.test(scope.workerUserId) || window.endsAtMs <= 0) return null;
  }
  return window;
}

async function singleDemolitionWorker(project, member, userId, config, get, source) {
  const scope = config.pilotAdmission.singleDemolition;
  if (userId !== scope.workerUserId || !member.roles.includes('师傅') || !member.trades.includes('拆改') ||
      project.pilotFirstScheduleId !== scope.scheduleId) return false;
  const schedule = await get('schedules', scope.scheduleId, source);
  return schedule?._id === scope.scheduleId && schedule.projectId === project._id && schedule.status === 'active' &&
    schedule.stage === '拆改' && schedule.trade === '拆改' && schedule.version === scope.scheduleVersion &&
    schedule.workerUserId === userId;
}

const singleDemolitionSlot = slot => Number.isInteger(slot) && slot >= 0 && slot < 3;
const singleDemolitionUploadId = (projectId, slot) => 'sm_' + hash(JSON.stringify([projectId, 'firstDemolition', slot])).slice(0, 40);

function singleDemolitionAsset(asset, scope) {
  return !!asset && singleDemolitionSlot(asset.stagePhotoSlot) &&
    asset._id === singleDemolitionUploadId(asset.projectId, asset.stagePhotoSlot) &&
    asset.pilotStage === true && asset.mode === 'stageAcceptance' && asset.stage === '拆改' &&
    asset.stageVersion === 0 && asset.operation === 'apply' && asset.ownerUserId === scope.workerUserId &&
    asset.scheduleId === scope.scheduleId && asset.scheduleVersion === scope.scheduleVersion &&
    asset.source === 'camera' && asset.mediaType === 'image';
}
const pilotStageName = stage => stage === '拆改' || stage === '砌墙';
function pilotRecordWindow(config) {
  const pilot = config?.pilotAdmission, record = pilot?.siteRecord;
  const dateMs = typeof record?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(record.date)
    ? Date.parse(record.date + 'T00:00:00Z') : NaN;
  return pilot?.enabled === true && /^p_[a-f0-9]{32}$/.test(pilot.projectId) && /^u_[a-f0-9]{40}$/.test(pilot.ownerUserId) &&
    !singleDemolitionDeclared(config) && record?.enabled === true && typeof record.writeEnabled === 'boolean' &&
    (record.dailyPhotos === undefined || (record.dailyPhotos === true && record.controlledPhotos === true)) &&
    Number.isFinite(dateMs) && new Date(dateMs).toISOString().slice(0, 10) === record.date &&
    Number.isSafeInteger(record.endsAtMs) &&
    config.demolitionTrial == null && config.rectificationProjectId == null && config.rectificationTrial == null && config.originalReportTrial == null
    ? record : null;
}

function assertPilotRecordWritable(project, config, now, check) {
  const window = pilotRecordWindow(config);
  check(window && config.enabled === true && window.writeEnabled === true && now.getTime() < window.endsAtMs &&
    project?._id === config.pilotAdmission.projectId && project.scope === 'pilot' && project.ownerUserId === config.pilotAdmission.ownerUserId &&
    project.status === 'active' && ['scheduleWriteMode', 'siteRecordWriteMode', 'issueWriteMode', 'stageAcceptanceWriteMode']
      .every(field => project[field] === 'maintenance'), 'SITE_RECORD_NOT_WRITABLE', '拆改开工记录窗口未开放。');
  check(Number.isSafeInteger(project.scheduleEpoch) && project.scheduleEpoch >= 0 && project.scheduleSchemaVersion === 1 &&
    (project.siteRecordSchemaVersion === undefined && project.siteRecordEpoch === undefined ||
      project.siteRecordSchemaVersion === SITE_RECORD_SCHEMA_VERSION && Number.isSafeInteger(project.siteRecordEpoch) && project.siteRecordEpoch >= 0),
  'SITE_RECORD_NOT_READY', '试点现场记录结构待核实。');
}

async function pilotRecordAdmission(event, actor, source, { config, now, get, check, projectAccess }) {
  const { project, member } = await projectAccess(event.projectId, actor, source);
  const instant = now();
  assertPilotRecordWritable(project, config, instant, check);
  check(event.mode === undefined && member.roles.includes('师傅') && member.trades.includes('拆改'),
    'NO_ACCESS', '仅本项目拆改责任师傅可发布开工记录。');
  check(typeof event.scheduleId === 'string' && event.scheduleId === project.pilotFirstScheduleId,
    'NO_ACCESS', '请从本项目的首笔拆改安排进入。');
  const schedule = await get('schedules', event.scheduleId, source);
  check(schedule?._id === event.scheduleId && schedule.projectId === event.projectId && schedule.status === 'active' &&
    schedule.stage === '拆改' && schedule.trade === '拆改' && schedule.workerUserId === actor.user._id &&
    (event.trade === undefined || event.trade === schedule.trade), 'NO_ACCESS', '施工安排或责任人待核实。');
  check(schedule.version === event.scheduleVersion, 'VERSION_MISMATCH', '施工安排已调整，请重新进入。');
  const today = new Date(instant.getTime() + 8 * 3600000).toISOString().slice(0, 10);
  check(today === config.pilotAdmission.siteRecord.date && today >= schedule.startDate && today <= schedule.endDate &&
    Array.isArray(schedule.restDays) && !schedule.restDays.includes(today),
  'SCHEDULE_NOT_ACTIVE_TODAY', '今天不是该安排的开工工作日。');
  const dailyPhotos = config.pilotAdmission.siteRecord.dailyPhotos === true;
  if (dailyPhotos && event.requestId !== undefined) {
    check(event.businessDate === today, 'SCHEDULE_NOT_ACTIVE_TODAY', '原申请不属于服务端今日，请保留原笔核对。');
  }
  return { project, member, schedule, scope: { projectId: event.projectId, ownerUserId: actor.user._id,
    ownerOpenid: actor.user.openid, scheduleId: schedule._id, scheduleVersion: schedule.version, trade: schedule.trade,
    ...(dailyPhotos ? { businessDate: today } : {}) } };
}

function pilotStageWritable(project, config, time) {
  const window = pilotStageWindow(config);
  return !!window?.writeEnabled && (!singleDemolitionDeclared(config) || config.enabled === true) &&
    time < window.endsAtMs && project.scope === 'pilot' && project.status === 'active' &&
    project._id === config.pilotAdmission.projectId && project.ownerUserId === config.pilotAdmission.ownerUserId &&
    project.stageAcceptanceWriteMode === 'maintenance' && project.issueWriteMode === 'maintenance' &&
    project.scheduleWriteMode === 'maintenance' && project.siteRecordWriteMode === 'maintenance' &&
    Number.isSafeInteger(project.issueEpoch ?? 0) && (project.issueEpoch ?? 0) >= 0;
}

// 只由服务端配置决定正式入口。配置残缺、混入专项或项目重号时不回落到测试路径。
function releaseProjects(config) {
  const list = config?.release?.projects;
  if (config?.release?.enabled !== true || !config.envId || !Array.isArray(list) || !list.length ||
      ['pilotAdmission', 'demolitionTrial', 'rectificationTrial', 'originalReportTrial', 'rectificationProjectId']
        .some(k => config[k] != null) ||
      list.some(p => typeof p?.id !== 'string' || typeof p.ownerUserId !== 'string' ||
        !/^p_[a-f0-9]{32}$/.test(p.id) || !/^u_[a-f0-9]{40}$/.test(p.ownerUserId) ||
        !['readOnly', 'active', 'pilotHistory'].includes(p.mode)) ||
      new Set(list.map(p => p.id)).size !== list.length) return [];
  return list;
}
function releaseStorageReady(config) {
  const platform=config?.platform;
  return config?.enabled===true && /^ap-[a-z0-9-]+$/.test(config.release?.region || '') &&
    !!config.bucket && !!config.envId && /^[a-f0-9]{64}$/.test(config.probeBinarySha256 || '') &&
    platform?.forbidOverwriteVerified===true && platform.rulesVerified===true &&
    platform.imageParamsVerified===true && platform.tempUrlHostVerified===true &&
    Array.isArray(platform.tempUrlHostAllowlist) && platform.tempUrlHostAllowlist.length>0 &&
    platform.tempUrlHostAllowlist.every(h=>typeof h==='string' && /^[a-z0-9.-]+$/i.test(h));
}
function releaseMode(config, project) {
  const entry = releaseProjects(config).find(p => p.id === project?._id);
  if (!entry || entry.ownerUserId !== project.ownerUserId ||
      project.scope !== (entry.mode === 'pilotHistory' ? 'pilot' : 'production')) return null;
  return entry.mode;
}
function createMediaAccess({ get, find, check, AppError, now, config }) {
  const release = Object.hasOwn(config || {}, 'release');
  const ordinary = project => release ? releaseMode(config, project) === 'active' : project?.scope === 'identity-test';
  const beijingDay = () => new Date(now().getTime() + 8 * 60 * 60 * 1000).toISOString().slice(0, 10);

  // 身份只由可信 WX 上下文的 OPENID 派生；不新建用户、不改成员、不设管理员。
  async function identity(wxContext) {
    if (release) check(releaseProjects(config).length && wxContext?.ENV === config.envId,
      'ENTRY_DISABLED', '正式影像环境未核实。');
    check(wxContext && wxContext.APPID === APPID &&
      typeof wxContext.OPENID === 'string' && wxContext.OPENID.length > 0,
    'IDENTITY_UNAVAILABLE', '无法确认当前小程序微信身份，请重新进入。');
    const userId = `u_${hash(`${APPID}:${wxContext.OPENID}`).slice(0, 40)}`;
    const user = await get('users', userId);
    check(user && user.openid === wxContext.OPENID && user.status === 'active',
      'IDENTITY_DISABLED', '当前微信账号无法使用此功能。');
    return { user: { _id: userId, openid: user.openid } };
  }

  // 项目访问：active 成员或负责人；成员移出后 status=left 立即拒绝。
  async function projectAccess(projectId, actor, source, warranty = false, stage = '') {
    check(typeof projectId === 'string' && projectId.length < 100, 'BAD_INPUT', '项目编号无效。');
    const project = await get('projects', projectId, source);
    const scopedStage = singleDemolitionDeclared(config);
    const pilot = project?.scope === 'pilot' && (((scopedStage ? stage === '拆改' : pilotStageName(stage)) && pilotStageWindow(config)) ||
      (!warranty && stage === '' && pilotRecordWindow(config))) &&
      project._id === config.pilotAdmission.projectId && project.ownerUserId === config.pilotAdmission.ownerUserId;
    check(project && ((!scopedStage && ordinary(project)) || (!release && pilot)) && project.status === (warranty ? 'completed' : 'active'),
      'NO_ACCESS', '无法访问此测试项目。');
    const memberId = `m_${hash(`${projectId}:${actor.user._id}`).slice(0, 40)}`;
    const member = await get('project_members', memberId, source);
    check(member && member.status === 'active', 'NO_ACCESS', '当前微信账号不是该项目成员。');
    if (pilot || release) {
      const user = source ? await get('users', actor.user._id, source) : actor.user;
      check(member.projectId === projectId && member.userId === actor.user._id && Array.isArray(member.roles) &&
        (!source || user?.status === 'active' && user.openid === actor.user.openid), 'NO_ACCESS', '当前试点账号资格已变化。');
      if (scopedStage) check(Array.isArray(member.trades) &&
        await singleDemolitionWorker(project, member, actor.user._id, config, get, source),
      'NO_ACCESS', '仅原排工的在册拆改师傅可办理。');
    }
    return { project, member };
  }

  async function assertTrialAsset(asset, actor, source) {
    if (!trialEnabledFor(config, asset.projectId)) return;
    const trial = config.rectificationTrial;
    const { project, member } = await projectAccess(asset.projectId, actor, source);
    check(trialProjectReady(project, trial), 'ISSUE_NOT_WRITABLE', '试件的施工维护或问题写入状态已变化。');
    const { receipt, issue } = await readTrialReport(get, asset.projectId, trial, source);
    if (trial.sameIssuePhotos) check(issue && project.issueEpoch === trial.issueEpoch + issue.version &&
      receipt.trialPrimaryOwnerUserId === project.primaryOwnerUserId &&
      asset.requestId === trial.rectRequestId && asset.submissionRequestId === trial.rectRequestId,
      'MEDIA_INTENT_BINDING_MISMATCH', '试件代次、当前主业主或上传编号已变化。');
    const round = await get('issue_rectifications', `${asset.issueId}:r1`, source);
    const phaseMatches = issue && round &&
      ((issue.version === 3 && issue.status === 'rectifying' && round.status === 'assigned') ||
       (issue.version === 4 && issue.status === 'awaiting_owner' && round.status === 'submitted') ||
       (issue.version === 5 && issue.status === 'closed' && round.status === 'accepted'));
    check(phaseMatches && issue._id === asset.issueId && issue.currentRound === 1 &&
      asset.mode === 'rectification' && asset.mediaType === 'image' && asset.round === 1 &&
      asset.source === 'camera' && asset.declared?.source === 'camera' &&
      asset.declared.mediaType === 'image' && asset.rectificationTrial === true &&
      asset.ownerUserId === trial.workerUserId && asset.ownerUserId === actor.user._id &&
      asset.ownerOpenid === actor.user.openid && receipt.ownerOpenid === asset.ownerOpenid &&
      Array.isArray(member.roles) && member.roles.includes('师傅') &&
      round._id === `${asset.issueId}:r1` && round.projectId === asset.projectId &&
      round.issueId === asset.issueId && round.round === 1 && round.workerUserId === trial.workerUserId &&
      (issue.version === 3 ? !asset.recordId : asset.recordId === round._id),
    'MEDIA_INTENT_BINDING_MISMATCH', '照片不属于本试件第一轮及其责任师傅。');
  }

  function assertSingleDemolitionAsset(asset) {
    const scoped = singleDemolitionDeclared(config);
    if (scoped || asset.stagePhotoSlot !== undefined) {
      check(scoped && pilotStageWindow(config) && singleDemolitionAsset(asset, config.pilotAdmission.singleDemolition),
        'NO_ACCESS', '影像不属于本批首笔拆改申请。');
    }
  }

  async function assertOriginalReportScope(event, actor, source) {
    const trial = config.originalReportTrial;
    check(trial != null && originalReportTrialConfigValid(config) &&
      event.projectId === trial.projectId && event.mode === 'issueReport' &&
      event.requestId === trial.reportRequestId && event.submissionRequestId === trial.reportRequestId &&
      event.issueId === undefined && event.round === undefined && actor.user._id === trial.workerUserId,
    'ENTRY_DISABLED', '本次媒体窗口仅接受指定师傅的问题原始照片。');
    const { project, member } = await projectAccess(event.projectId, actor, source);
    check(originalReportTrialProjectReady(project, trial), 'ISSUE_NOT_WRITABLE',
      '试件的施工维护或问题写入状态已变化。');
    check(Array.isArray(member.roles) && member.roles.includes('师傅'), 'NO_ACCESS',
      '当前账号不是本项目在册师傅。');
    const receiptKey = `ir_${hash(`${trial.projectId}:${trial.workerUserId}:${trial.reportRequestId}`).slice(0, 40)}`;
    check(!await get('issue_receipts', receiptKey, source),
      'ISSUE_STATE_CONFLICT', '本次登记编号已使用，请恢复原登记结果。');
    return { project, member };
  }

  async function assertOriginalReportTrialAsset(asset, actor, source) {
    await assertOriginalReportScope(asset, actor, source);
    check(!asset.recordId && originalReportTrialAssetMatches(asset, config.originalReportTrial, actor.user.openid),
      'MEDIA_INTENT_BINDING_MISMATCH', '照片与本次试件的签发意图不一致。');
  }

  // 显式 ready + 认可 schema + 施工安排 ready；缺失/未知一律拒绝。
  function assertSiteRecordWritable(project) {
    check(project && project.status === 'active' && ordinary(project),
      'NO_ACCESS', '项目不可用。');
    if (project.siteRecordWriteMode === 'maintenance' || project.siteRecordWriteMode === 'stopped') {
      throw new AppError('SITE_RECORD_NOT_WRITABLE', '现场记录入口已停止写入。');
    }
    if (project.siteRecordWriteMode !== 'ready') {
      throw new AppError('SITE_RECORD_NOT_READY', '现场记录写入尚未就绪，已停止。');
    }
    if (project.siteRecordSchemaVersion !== SITE_RECORD_SCHEMA_VERSION) {
      throw new AppError('SITE_RECORD_NOT_READY', '现场记录结构版本缺失或未认可，已停止。');
    }
    if (project.scheduleWriteMode !== 'ready') {
      throw new AppError('SITE_RECORD_NOT_WRITABLE', '施工安排处于维护状态，暂不能固化或发布。');
    }
  }

  // 确认「新写」的完整写准入：本人/项目/在册师傅工种/当天有效安排及版本。
  // 已完成结果的只读恢复不走这里（只经 projectAccess），不因 maintenance 误触新写。
  // 管家现场巡检：确认既有巡检意图时不要求师傅安排，只核实管家角色与意图上的阶段／工种；
  // 阶段取值已在上传准备时按已确认清单校验，这里只做字段与归属核对。
  async function assertWriteAdmission(event, actor, source) {
    if (release) check(releaseStorageReady(config),
      'MEDIA_PLATFORM_NOT_VERIFIED', '正式存储区域或防覆盖能力未核实。');
    if (release) check(event.mode == null || event.mode === 'inspection' || event.mode === CORRECTION_MODE ||
      ['materialBatch', 'rectification', 'issueReport', 'extraWork', 'warrantyReport'].includes(event.mode) ||
      (event.mode === 'stageAcceptance' && ordinaryStages.has(event.stage)),
      'ENTRY_DISABLED', '本版未开放该影像业务。');
    if (singleDemolitionDeclared(config)) check(event.mode === 'stageAcceptance' && event.stage === '拆改' &&
      event.operation === 'apply' && event.stageVersion === 0,
    'ENTRY_DISABLED', '本窗只开放首笔拆改师傅申请。');
    if (pilotRecordWindow(config) && event.projectId === config.pilotAdmission.projectId) {
      return pilotRecordAdmission(event, actor, source, { config, now, get, check, projectAccess });
    }
    if (event.mode === CORRECTION_MODE) {
      check(config?.enabled === true && config.demolitionTrial == null && config.rectificationProjectId == null &&
        config.rectificationTrial == null && config.originalReportTrial == null,
      'ENTRY_DISABLED', '当前窗口未开放师傅日常记录更正。');
      return correctionAdmission(event, actor, source, { get, check, projectAccess,
        assertWritable: assertSiteRecordWritable });
    }
    if (config.originalReportTrial != null) {
      const { project, member } = await assertOriginalReportScope(event, actor, source);
      return { project, member, schedule: null,
        scope: { mode: 'issueReport', projectId: event.projectId, ownerUserId: actor.user._id,
          ownerOpenid: actor.user.openid, scheduleId: null, scheduleVersion: null, trade: '',
          submissionRequestId: event.submissionRequestId } };
    }
    const warranty = event.mode === 'warrantyReport';
    const { project, member } = await projectAccess(event.projectId, actor, source, warranty,
      event.mode === 'stageAcceptance' ? event.stage : '');
    if (warranty) {
      if (release) check(project.aftercareWriteMode==='ready','NO_ACCESS','当前售后仅可查看。');
      check(config?.enabled === true && config.demolitionTrial == null && config.rectificationProjectId == null &&
        config.rectificationTrial == null && /^[A-Za-z0-9_-]{1,160}$/.test(event.requestId || '') &&
        Array.isArray(member.roles) && (member.roles.includes('家庭成员') ||
          member.roles.includes('主业主') && project.primaryOwnerUserId === actor.user._id),
      'NO_ACCESS', '仅当前主业主或家庭成员可上传完工报修影像。');
      const receiptId = 'wr_' + hash(JSON.stringify([event.projectId, actor.user._id, event.requestId])).slice(0, 40);
      check(!await get('warranty_receipts', receiptId, source), 'MEDIA_INTENT_STATE_INVALID', '原报修已保存，请按原编号核对。');
      return { project, member, scope: { mode: 'warrantyReport', projectId: event.projectId,
        ownerUserId: actor.user._id, ownerOpenid: actor.user.openid, requestId: event.requestId } };
    }
    if (event.mode === 'extraWork') {
      const { batchId, materialVersion, operation, requestId } = event;
      const valid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
      const row = valid(batchId) ? await get('extra_work', batchId, source) : null;
      const role = operation === 'apply' ? '师傅' : '管家';
      const states = { revise: ['pending', 'rejected', 'approved', 'assigned'], apply: ['assigned', 'working', 'returned'], submit: ['applied'] };
      check(config?.enabled === true && config.demolitionTrial == null && config.rectificationProjectId == null &&
        config.rectificationTrial == null && project.scheduleWriteMode === 'ready' &&
        Array.isArray(member.roles) && member.roles.includes(role),
      'NO_ACCESS', '当前项目岗位不可上传增项影像。');
      check(valid(requestId) && (operation === 'add' ? batchId === null && materialVersion === 0 :
        row?.projectId === event.projectId && row.version === materialVersion && Object.hasOwn(states, operation) &&
        states[operation].includes(row.status) && (role !== '师傅' || row.assignment?.workerId === actor.user._id &&
          row.confirmedProposal === row.proposalVersion)), 'MEDIA_INTENT_BINDING_MISMATCH', '增项或现场影像版本已变化。');
      return { project, member, scope: { mode: 'extraWork', projectId: event.projectId, ownerUserId: actor.user._id,
        ownerOpenid: actor.user.openid, batchId, materialVersion, operation, requestId } };
    }
    if (event.mode === 'materialBatch') {
      check(config?.enabled === true && config.demolitionTrial == null && config.rectificationProjectId == null &&
        config.rectificationTrial == null && project.scheduleWriteMode === 'ready' &&
        Array.isArray(member.roles) && member.roles.includes('管家'),
      'NO_ACCESS', '仅当前项目管家可上传本批现场影像。');
      const { batchId, materialVersion, operation, requestId } = event;
      const batch = typeof batchId === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(batchId)
        ? await get('material_batches', batchId, source) : null;
      check(operation === 'add' ? batchId === null && materialVersion === 0 :
        batch?.projectId === event.projectId && materialVersion === batch.version &&
        (operation === 'resubmit' && batch.status === 'issue' ||
          // 签发时材料服务已经按本版本核对确实缺证，旧确认记录可随历史保留。
          operation === 'supplement' && ['pending', 'needsEvidence', 'confirmed'].includes(batch.status)),
      'MEDIA_INTENT_BINDING_MISMATCH', '材料批次、版本或拍摄操作已变化。');
      return { project, member, scope: { mode: 'materialBatch', projectId: event.projectId,
        ownerUserId: actor.user._id, ownerOpenid: actor.user.openid, batchId, materialVersion, operation, requestId } };
    }
    if (event.mode === 'stageAcceptance') {
      const trial = config.demolitionTrial;
      const resume = isEvidenceResume(trial);
      const water = trial?.route === 'waterproofResume';
      const threePerson = threePersonTrial(trial);
      const plan = (resume || water || threePerson) && demolitionPlan(trial, event.operation, event.stageVersion);
      const scopedOpen = threePerson ? project.stageAcceptanceWriteMode === 'ready' && threePersonWindowMatches(project, trial, now().getTime()) :
        water ? project.stageAcceptanceWriteMode === 'ready' && waterproofWindowMatches(project, trial, now().getTime()) :
        resume && evidenceWindowOpen(project, trial, now().getTime());
      const admitted = (resume || water || threePerson) ? scopedOpen &&
        plan && plan.userId === actor.user._id && plan.requestId === event.requestId &&
        plan.version === event.stageVersion && plan.photos.some(p => p.uploadId === (event.uploadId ?? event._id)) :
        project.scope === 'pilot' ? pilotStageWritable(project, config, now().getTime()) :
        project.stageAcceptanceWriteMode === 'ready' && project.scheduleWriteMode === 'ready' &&
        project.issueWriteMode === 'ready' && project.issueSchemaVersion === 1 && Number.isInteger(project.issueEpoch) && project.issueEpoch >= 0;
      check(config.enabled === true && config.rectificationProjectId == null && config.rectificationTrial == null &&
        admitted, 'SITE_RECORD_NOT_WRITABLE', '阶段验收暂不能写入。');
      const applying = event.operation === 'apply';
      const stage = ordinaryStages.get(event.stage);
      const finalStage = event.stage === '竣工验收与交付';
      const stageStatus = project[stage?.prefix + 'Status'] ?? 'working';
      const evidenceStatus = finalStage ? !applying && ['working', 'returned'].includes(stageStatus) :
        stageStatus === (applying ? 'working' : 'applied');
      const managerEvidence = event.stage === '防水与闭水试验' ? ['waterNode', 'waterCorrect'].includes(event.operation) : event.operation === 'submit';
      check(stage && (!config.demolitionTrial || event.stage === trialStage(config.demolitionTrial)) && (applying || managerEvidence) && Number.isSafeInteger(event.stageVersion) &&
        event.stageVersion === (project[stage.prefix + 'Version'] ?? 0) &&
        evidenceStatus && member?.status === 'active' &&
        (applying ? member.roles.includes('师傅') && member.trades?.includes(stage.trade) : member.roles.includes('管家')),
      'NO_ACCESS', '阶段验收进度或账号资格已变化。');
      if (singleDemolitionDeclared(config)) {
        const scope = config.pilotAdmission.singleDemolition;
        const uploadId = event.uploadId ?? event._id;
        const asset = await get('media_assets', uploadId, source);
        const first = await get('media_assets', singleDemolitionUploadId(event.projectId, 0), source);
        check(singleDemolitionAsset(asset, scope) && singleDemolitionAsset(first, scope) &&
          asset.projectId === event.projectId && asset.ownerOpenid === actor.user.openid && asset.requestId === event.requestId &&
          first.projectId === event.projectId && first.ownerOpenid === actor.user.openid && first.requestId === event.requestId &&
          !asset.recordId && !first.recordId,
        'NO_ACCESS', '照片不属于当前拆改师傅的原笔。');
      }
      if (isTilingRecovery(trial)) {
        const uploadId = event.uploadId ?? event._id;
        const index = plan.photos.findIndex(p => p.uploadId === uploadId);
        const intent = await get('media_assets', uploadId, source);
        const digests = tilingRecoveryDigests(trial);
        check(index >= 0 && digests && intent?.photoSha256 === digests[index] &&
          intent.ownerUserId === plan.userId && intent.ownerOpenid === actor.user.openid &&
          intent.projectId === trial.projectId && intent.requestId === plan.requestId && intent.stage === '泥瓦铺贴' &&
          intent.stageVersion === 0 && intent.operation === 'apply' &&
          intent.cloudPath === plan.photos[index].cloudPath && ['absent', 'present'].includes(intent.tilingObjectState),
        'MEDIA_INTENT_BINDING_MISMATCH', '原图内容依据或对象状态未核实。');
        if (index > 0) {
          const previous = await get('media_assets', plan.photos[index - 1].uploadId, source);
          check(previous?.status === 'confirmed' && previous.photoSha256 === digests[index - 1] &&
            previous.requestId === plan.requestId && previous.ownerUserId === plan.userId,
          'STAGE_STATE_CONFLICT', '请先确认上一张原照片。');
        }
      }
      return { project, member, scope: { mode: 'stageAcceptance', stage: event.stage, operation: event.operation, stageVersion: event.stageVersion } };
    }
    if (event.mode === 'issueReport') {
      check(config.rectificationProjectId == null && config.rectificationTrial == null,
        'ENTRY_DISABLED', '受限整改窗口不接受登记影像。');
      check(typeof event.submissionRequestId === 'string' && event.submissionRequestId.trim() &&
        event.submissionRequestId.length <= 160 && event.issueId === undefined && event.round === undefined,
      'BAD_INPUT', '确认缺少有效的业务登记编号。');
      check(project.issueWriteMode === 'ready' && project.issueSchemaVersion === 1 &&
        Number.isInteger(project.issueEpoch) && project.issueEpoch >= 0 &&
        project.scheduleWriteMode === 'ready', 'ISSUE_NOT_WRITABLE', '问题登记暂不能写入。');
      check(member?.status === 'active' && Array.isArray(member.roles) &&
        ['主业主', '家庭成员', '师傅'].some(role => member.roles.includes(role)),
      'NO_ACCESS', '当前账号没有问题登记权限。');
      const receiptKey = `ir_${hash(`${event.projectId}:${actor.user._id}:${event.submissionRequestId}`).slice(0, 40)}`;
      check(!await get('issue_receipts', receiptKey, source),
        'ISSUE_STATE_CONFLICT', '本次登记编号已使用，请恢复原登记结果。');
      return { project, member, schedule: null,
        scope: { mode: 'issueReport', projectId: event.projectId, ownerUserId: actor.user._id,
          ownerOpenid: actor.user.openid, scheduleId: null, scheduleVersion: null, trade: '',
          submissionRequestId: event.submissionRequestId } };
    }
    // 整改影像：按问题模块自己的就绪/停写条件核对，不套用现场记录的施工安排门槛。
    // 只允许本轮责任师傅确认本人影像；轮次由问题当前轮与派工记录共同确定。
    if (event.mode === 'rectification') {
      check(typeof event.issueId === 'string' && event.issueId.length > 0 &&
        event.issueId.length <= 160 && Number.isInteger(event.round) && event.round >= 1,
      'BAD_INPUT', '确认缺少整改问题或轮次。');
      const boundTrial = trialEnabledFor(config, event.projectId);
      check(project.issueWriteMode === 'ready' && project.issueSchemaVersion === 1 &&
        Number.isInteger(project.issueEpoch) && project.issueEpoch >= 0 &&
        (boundTrial ? trialProjectReady(project, config.rectificationTrial)
          : project.scheduleWriteMode === 'ready'), 'ISSUE_NOT_WRITABLE', '问题整改暂不能写入。');
      check(member && member.status === 'active' && Array.isArray(member.roles) &&
        member.roles.includes('师傅'), 'NO_ACCESS', '当前账号不是本项目在册师傅。');
      if (boundTrial) {
        const trial = config.rectificationTrial;
        const { receipt, issue } = await readTrialReport(get, event.projectId, trial, source);
        check(event.round === 1 && issue?.version === 3 && issue._id === event.issueId &&
          actor.user._id === trial.workerUserId && receipt.ownerOpenid === actor.user.openid,
        'MEDIA_INTENT_BINDING_MISMATCH', '本次影像不属于指定试件的第一轮。');
      }
      const issue = await get('issues', event.issueId, source);
      check(issue && issue.projectId === event.projectId && issue.status === 'rectifying' &&
        issue.currentRound === event.round, 'ISSUE_STATE_CONFLICT', '当前问题不在该轮整改中。');
      const rectification = await get('issue_rectifications', `${issue._id}:r${event.round}`, source);
      check(rectification && rectification.workerUserId === actor.user._id &&
        (!boundTrial || (rectification.issueId === issue._id && rectification.projectId === event.projectId &&
          rectification.round === 1 && rectification.status === 'assigned')),
        'NO_ACCESS', '当前账号不是本轮整改责任人。');
      return { project, member, schedule: null,
        scope: { mode: 'rectification', projectId: event.projectId, ownerUserId: actor.user._id,
          ownerOpenid: actor.user.openid, scheduleId: null, scheduleVersion: null, trade: '',
          issueId: event.issueId, round: event.round } };
    }
    assertSiteRecordWritable(project);
    if (event.mode === 'inspection') {
      check(typeof event.stage === 'string' && event.stage.length > 0 && event.stage.length <= 40 &&
        typeof event.trade === 'string' && event.trade.length > 0 && event.trade.length <= 20,
      'BAD_INPUT', '确认缺少巡检阶段或工种。');
      check(member && member.status === 'active' && Array.isArray(member.roles) &&
        member.roles.includes('管家'), 'NO_ACCESS', '当前账号不是本项目管家。');
      return { project, member, schedule: null,
        scope: { mode: 'inspection', projectId: event.projectId, ownerUserId: actor.user._id,
          ownerOpenid: actor.user.openid, scheduleId: null, scheduleVersion: null,
          stage: event.stage, trade: event.trade } };
    }
    check(typeof event.scheduleId === 'string' && event.scheduleId.length <= 100 &&
      Number.isInteger(event.scheduleVersion) && event.scheduleVersion >= 1,
    'BAD_INPUT', '确认缺少有效安排与版本。');
    check(member && member.status === 'active' && Array.isArray(member.roles) &&
      member.roles.includes('师傅'), 'NO_ACCESS', '当前账号不是本项目在册师傅。');
    const schedule = await get('schedules', event.scheduleId, source);
    check(schedule && schedule.projectId === event.projectId && schedule.status === 'active',
      'NO_ACCESS', '施工安排不存在或已取消。');
    check(schedule.version === event.scheduleVersion, 'VERSION_MISMATCH', '施工安排已调整。');
    if (release) check(schedule.workerUserId === actor.user._id, 'NO_ACCESS', '仅本次排工责任师傅可报工。');
    check(Array.isArray(member.trades) && member.trades.includes(schedule.trade),
      'WORKER_TRADE_MISMATCH', '本人获授权工种与该安排不一致。');
    const today = beijingDay();
    check(today >= schedule.startDate && today <= schedule.endDate &&
      !(schedule.restDays || []).includes(today),
    'SCHEDULE_NOT_ACTIVE_TODAY', '今天不是该安排的有效工作日。');
    return { project, member, schedule,
      scope: { projectId: event.projectId, ownerUserId: actor.user._id,
        ownerOpenid: actor.user.openid, scheduleId: event.scheduleId,
        scheduleVersion: event.scheduleVersion, trade: schedule.trade } };
  }

  return { identity, projectAccess, assertSiteRecordWritable, assertWriteAdmission, assertTrialAsset, assertSingleDemolitionAsset,
    assertOriginalReportTrialAsset,
    APPID, SITE_RECORD_SCHEMA_VERSION, hash, beijingDay };
}

const CORRECTION_MODE = 'siteRecordCorrection';
const correctionIdIsValid = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(value);
const hasRole = (member, role) => member?.status === 'active' && member.roles?.includes(role);
const recordMediaVersion = record => record.mediaVersion ?? 0;
const correctionRole = kind => kind === 'inspection' ? '管家' : kind === 'worker' ? '师傅' : '';

async function correctionAdmission(event, actor, source, deps) {
  const { get, check, projectAccess, assertWritable } = deps;
  const { project, member } = await projectAccess(event.projectId, actor, source);
  assertWritable(project);
  const { correctionRecordId, mediaVersion, replacedMediaId, requestId } = event;
  const record = correctionIdIsValid(correctionRecordId)
    ? await get('site_records', correctionRecordId, source) : null;
  check(record?.projectId === event.projectId && correctionRole(record.kind) &&
    record.kind === (event.recordKind ?? 'worker') && record.authorUserId === actor.user._id &&
    hasRole(member, correctionRole(record.kind)),
  'NO_ACCESS', '仅当前仍具原记录岗位的在册原作者可申请更正。');
  check(Number.isSafeInteger(mediaVersion) && mediaVersion >= 0 && correctionIdIsValid(requestId),
    'BAD_INPUT', '更正编号或版本无效。');
  check(recordMediaVersion(record) === mediaVersion && !record.pendingCorrectionId,
    'SITE_CORRECTION_CONFLICT', '影像版本已变化或已有待确认更正，请重新读取。');
  check(record.media.some(item => item.id === replacedMediaId), 'BAD_INPUT', '本版找不到指定原影像。');
  return { project, member, record, scope: { mode: CORRECTION_MODE, projectId: event.projectId,
    ownerUserId: actor.user._id, ownerOpenid: actor.user.openid,
    correctionRecordId, mediaVersion, replacedMediaId, requestId,
    ...(record.kind === 'inspection' ? { recordKind: record.kind } : {}) } };
}

function sameCorrectionScope(asset, scope) {
  return asset.mode === CORRECTION_MODE && scope.mode === CORRECTION_MODE && asset.requestId === scope.requestId &&
    asset.correctionRecordId === scope.correctionRecordId && asset.mediaVersion === scope.mediaVersion &&
    asset.replacedMediaId === scope.replacedMediaId &&
    (asset.recordKind ?? 'worker') === (scope.recordKind ?? 'worker');
}

const ordinaryStages = new Map([
  ['美缝', { prefix: 'grouting', trade: '美缝' }],
  ['安装与收口', { prefix: 'installation', trade: '安装' }],
  ['保洁', { prefix: 'cleaning', trade: '保洁' }],
  ['竣工验收与交付', { prefix: 'completion' }],
  ['油漆施工', { prefix: 'painting', trade: '油漆' }],
  ['防水与闭水试验', { prefix: 'waterproof', trade: '防水' }],
  ['拆改', { prefix: 'demolition', trade: '拆改' }],
  ['砌墙', { prefix: 'masonry', trade: '泥瓦' }],
  ['泥瓦铺贴', { prefix: 'tiling', trade: '泥瓦' }],
  ['木工施工', { prefix: 'carpentry', trade: '木工' }],
  ['水电隐蔽工程', { prefix: 'utilities', trade: '水电' }]
]);

module.exports = { releaseProjects, releaseMode, releaseStorageReady, pilotStageWindow, pilotStageName, pilotStageWritable, pilotRecordWindow, assertPilotRecordWritable, pilotRecordAdmission,
  singleDemolitionDeclared, singleDemolitionWorker, singleDemolitionSlot, singleDemolitionUploadId, singleDemolitionAsset,
  CORRECTION_MODE, correctionAdmission, sameCorrectionScope, correctionIdIsValid, hasRole, recordMediaVersion, correctionRole,
  ordinaryStages, trialStage, ownerDecisionTrial, isTilingRecovery, tilingRecoveryDigests,
  createMediaAccess, APPID, SITE_RECORD_SCHEMA_VERSION, hash,
  validDemolitionTrial, demolitionOperations, demolitionPlan, demolitionConfigValid, isEvidenceResume, evidenceWindowOpen, waterproofWindowMatches,
  threePersonTrial, threePersonWindowMatches, threePersonActor, threePersonClosure,
  validOriginalReportTrial, originalReportTrialConfigValid, originalReportTrialProjectReady,
  originalReportTrialUploadId, originalReportTrialCloudPath, originalReportTrialAssetMatches,
  originalReportTrialDeclarationMatches, sameIssueConfigValid, originalPhaseConfig,
  trialEnabledFor, validTrial, trialProjectReady, readTrialReport };
