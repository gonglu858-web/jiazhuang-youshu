// 问题登记与检查确认 MVP 客户端：仅向已启用的目标环境发起云调用，失败不回落本机保存。
// 错误分类沿用既有「本地入口 / 传输未知 / 明确业务拒绝」三段式，业务码表独立，
// 避免把新模块的拒绝误判成施工安排或现场记录的可纠正错误。
// 会话参数（testProof）仅用于本地合成测试注入；不读写旧 proof 或旧会话缓存。
//
// R3：成功响应按固定契约校验必要字段、类型、合法状态/版本及所请求的项目/目标关联，
// 不以任意字符串或对象充当「已核实的业务事实」；畸形或不匹配一律按未知失败闭合。

const threePerson = require('./stage-trial');
const proof = require('../config/issue-entry-proof');
const { checkEnvGate } = require('./env-gate');
const { definitions: stageDefinitions } = require('./stage-acceptance');
const completion = require('./completion');
const { STAGES } = require('./seed');

const NETWORK_CODES = ['TIMEOUT', 'NETWORK', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED',
  'ERR_INTERNET_DISCONNECTED', 'REQUEST_FAIL', 'FAIL'];
const NETWORK_MESSAGE_RE = /超时|网络|timeout|network|abort|disconnected|offline|请求.*失败|request.*fail|connection/i;
const RECOVERABLE_BUSINESS_CODES = [
  'BAD_INPUT', 'VERSION_MISMATCH', 'ISSUE_STATE_CONFLICT', 'ISSUE_CLOSED'
];
const BLOCKING_BUSINESS_CODES = [
  'NO_ACCESS', 'IDENTITY_UNAVAILABLE', 'IDENTITY_DISABLED',
  'ISSUE_NOT_WRITABLE', 'ISSUE_NOT_READY',
  'RECEIPT_OWNER_MISMATCH', 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD',
  'TRANSACTION_UNAVAILABLE', 'SERVER_ERROR'
];
// 已证实未生效的确定性业务拒绝码：必须是「服务端业务回包」（ok:false + code，带
// serverRejection 标记）且服务端事务内明确拒绝、未写入（回滚、无部分写入）。页面收到
// 这些码时才可说明失败原因、归档拒绝并提供「刷新详情、按新版本继续」的路径。
// 调用层抛错即使携带业务错误码也无 serverRejection 标记——不能证明本笔未生效，
// 必须保留原编号待核。传输未知与 SERVER_ERROR/TRANSACTION_UNAVAILABLE 不在此列。
// REQUEST_ID_REUSED_DIFFERENT_PAYLOAD（同号异负载）不在集合内：它只说明该编号已被
// 其他负载使用，不能据此笼统判定原笔未写入，按未知结果保留待核。
const PROVEN_REJECTED_CODES = Object.freeze([
  'BAD_INPUT', 'VERSION_MISMATCH', 'ISSUE_STATE_CONFLICT', 'ISSUE_CLOSED',
  'ISSUE_NOT_WRITABLE', 'ISSUE_NOT_READY'
]);
// R1：明确失权或身份/入口不可确认。页面据此撤销旧展示与请求能力，
// 但不清理磁盘原记录；普通网络失败与业务可纠正拒绝不属于此集合。
const ACCESS_DENIED_CODES = Object.freeze([
  'NO_ACCESS', 'IDENTITY_UNAVAILABLE', 'IDENTITY_DISABLED',
  'ENV_DENIED', 'ENTRY_DISABLED', 'RECEIPT_OWNER_MISMATCH'
]);
// R3：服务端认可的问题状态与写动作，用于校验响应不是任意字符串/对象。
// 整改派工把问题推进到 rectifying，属服务端认可状态；未列出的状态一律按未知闭合。
const VALID_STATUSES = Object.freeze(['checking', 'awaiting_owner', 'rectifying', 'closed']);
const WRITE_ACTIONS = Object.freeze(['reportIssue', 'reviewIssue', 'confirmIssueExplanation',
  'assignRectification', 'submitRectification', 'decideRectification']);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    Object.prototype.toString.call(value) === '[object Object]';
}
function shortText(value, max) {
  return typeof value === 'string' && value.length > 0 && value.length <= max;
}
function errorOf(message, code, kind) {
  const error = new Error(message);
  error.code = code;
  error.kind = kind;
  return error;
}
function isAccessDenied(error) {
  return !!(error && typeof error.code === 'string' &&
    ACCESS_DENIED_CODES.includes(error.code));
}
function classifyBusinessCode(code) {
  if (RECOVERABLE_BUSINESS_CODES.includes(code)) return 'business';
  // 未列举的业务码一律阻塞，不得让未知失败被当成可纠正错误。
  return 'entry';
}
function classifyError(error) {
  if (error && typeof error.kind === 'string') {
    return { kind: error.kind, code: error.code || error.kind.toUpperCase(), message: error.message || '' };
  }
  if (!error) return { kind: 'unknown', code: 'UNKNOWN', message: '提交结果未知，请核对后重试。' };
  const code = error.code;
  const message = String(error.message || '');
  if (typeof code === 'string' && (code === 'ENTRY_DISABLED' || code === 'ENV_DENIED')) {
    return { kind: 'entry', code, message };
  }
  if (typeof code === 'string' && NETWORK_CODES.includes(code)) {
    return { kind: 'unknown', code, message: message || '网络异常，提交结果未知。' };
  }
  if (NETWORK_MESSAGE_RE.test(message)) {
    return { kind: 'unknown', code: 'NETWORK', message: message || '网络异常，提交结果未知。' };
  }
  return { kind: 'unknown', code: 'UNKNOWN', message: message || '提交结果未知，请核对后重试。' };
}

// 默认关闭时零请求：只做本地门槛判断，不初始化云环境、不发 callFunction。
function entryState(testProof) {
  const cfg = testProof || proof;
  const env = checkEnvGate(cfg.envId);
  if (!env.allowed) return { allowed: false, reason: env.reason, code: 'ENV_DENIED' };
  if (!cfg.enabled) return { allowed: false, reason: '问题登记与检查入口未启用。', code: 'ENTRY_DISABLED' };
  if (!Array.isArray(cfg.allowedProjectIds) || cfg.allowedProjectIds.length === 0) {
    return { allowed: false, reason: '问题登记与检查尚未配置允许项目。', code: 'ENTRY_DISABLED' };
  }
  const trials = threePerson.configuredTrials(cfg);
  const previewFields = ['grouting', 'installation', 'cleaning'].filter(field => cfg[field + 'PreviewOnly'] === true);
  const previewMisbound = previewFields.length > 1 || previewFields.some(field => field !== trials[0]?.field);
  if (previewMisbound || trials.length && (trials.length !== 1 || !threePerson.batchIdValid(trials[0].batchId) ||
      cfg.allowedProjectIds.length !== 1 || cfg.originalReportTrial || cfg.sameIssuePhotos)) {
    return { allowed: false, reason: '验收候选未绑定唯一项目及批次。', code: 'ENTRY_DISABLED' };
  }
  return { allowed: true, cfg, envId: cfg.envId, appId: env.appId, envVersion: env.envVersion };
}
function checkEntry(projectId, testProof) {
  const state = entryState(testProof);
  if (!state.allowed) return state;
  if (!state.cfg.allowedProjectIds.includes(projectId)) {
    return { allowed: false, reason: '该项目不在问题登记与检查入口列表中。', code: 'ENTRY_DISABLED' };
  }
  return state;
}

// 一次回执恢复的业务结果：必须含合法编号、正整数版本与认可状态（R3）。
function resultLooksValid(result) {
  return isPlainObject(result) && shortText(result.issueId, 160) &&
    Number.isInteger(result.version) && result.version >= 1 &&
    typeof result.status === 'string' && VALID_STATUSES.includes(result.status);
}

// 只读核对回执与本机原请求期望一致：编号、动作、目标问题、有效版本逐项核对；
// 派工回执须与直接成功同强度——状态回到整改中且带正整数轮次。
// 缺轮次、错状态、错目标等异常回执返回 false，调用方保持未决、不归档成功。
function receiptMatches(res, expected) {
  if (!isPlainObject(res) || res.found !== true || res.readOnly !== true) return false;
  if (!shortText(res.requestId, 160) ||
      !isPlainObject(expected) || res.requestId !== expected.requestId) return false;
  if (!WRITE_ACTIONS.includes(res.action) || res.action !== expected.action) return false;
  if (!resultLooksValid(res.result)) return false;
  if (res.action !== 'reportIssue' && res.result.issueId !== expected.issueId) return false;
  if (res.action === 'reportIssue' && (expected.stage || res.result.stage) && expected.stage !== res.result.stage) return false;
  if (res.action === 'reportIssue' && expected.mediaCount > 0 &&
      res.result.mediaCount !== expected.mediaCount) return false;
  if (res.action === 'assignRectification' &&
      (res.result.status !== 'rectifying' || !Number.isInteger(res.result.round) ||
        res.result.round < 1)) return false;
  // 回执影像数必须与冻结的业务负载逐项对应；一张回执不能替整组归档。
  if (res.action === 'submitRectification' &&
      (res.result.status !== 'awaiting_owner' || !Number.isInteger(res.result.round) ||
        res.result.round < 1 || !Number.isInteger(expected.mediaCount) ||
        res.result.mediaCount !== expected.mediaCount)) return false;
  // 主业主验收回执必须与原决定、原轮次与预期版本一致：通过→closed、退回→rectifying，
  // 轮次等于本次所审轮次，版本为提交前版本 +1；资料不足或矛盾一律不归档。
  if (res.action === 'decideRectification') {
    if (!Number.isInteger(expected.round) || !Number.isInteger(expected.expectedVersion) ||
        (expected.decision !== 'accept' && expected.decision !== 'reject')) return false;
    const expectedStatus = expected.decision === 'reject' ? 'rectifying' : 'closed';
    if (res.result.status !== expectedStatus || res.result.round !== expected.round ||
        res.result.version !== expected.expectedVersion + 1) return false;
  }
  return true;
}

// 成功响应固定契约：ctx = { projectId, body }，用于核对「所请求的项目/目标/编号」。
function validTrialClosure(value) {
  return isPlainObject(value) && ['ready', 'maintenance'].includes(value.stage) &&
    ['schedule', 'issue'].every(key => ['ready', 'maintenance', 'unknown'].includes(value[key]));
}
function validDemolitionWindow(res) {
  if (res.trialPlan === undefined) return res.trialViewer === undefined && res.trialReworkReadback === undefined && res.trialRejectPlan === undefined;
  if (typeof res.trialViewer !== 'boolean') return false;
  const flow = threePerson.stages.get(res.stage);
  if (flow) {
    const batchId = res[flow.field + 'TrialBatchId'];
    if (!threePerson.batchIdValid(batchId)) return false;
    const active = Object.keys(res.actions).filter(op => res.actions[op]);
    const plans = [res.trialPlan, res.trialRejectPlan].filter(p => p !== null);
    const operations = [['apply'], ['submit'], ['accept', 'reject'], []][res.version];
    if (!operations || !(res.version === 3 ? ['passed', 'returned'].includes(res.status) :
      res.status === ['working', 'applied', 'review'][res.version]) || res.trialReworkReadback !== undefined ||
      plans.length !== active.length || new Set(plans.map(p => p?.operation)).size !== plans.length ||
      res.trialViewer !== (res.writable && res.actions.accept === true) ||
      (res.trialRejectPlan !== null && res.trialRejectPlan?.operation !== 'reject') ||
      res.trialPlan?.operation === 'reject') return false;
    return plans.every(p => isPlainObject(p) && operations.includes(p.operation) && active.includes(p.operation) &&
      p.userId === res.actorUserId && p.version === res.version && typeof p.requestId === 'string' &&
      p.requestId === flow.requestPrefix + '-' + batchId + '-' + p.operation &&
      /^sa_[a-f0-9]{40}$/.test(p.eventId) && validTrialPhotos(p, res.projectId, res.version < 2 ? 3 : 0));
  }
  if (res.stage === '防水与闭水试验') {
    const active = Object.keys(res.actions).filter(op => res.actions[op]);
    const plans = [res.trialPlan, res.trialRejectPlan].filter(p => p != null);
    if (res.trialReworkReadback !== undefined || plans.length !== active.length ||
        new Set(plans.map(p => p.operation)).size !== plans.length ||
        (res.trialViewer && !(res.writable && res.actions.accept && res.status === 'review'))) return false;
    return plans.every(p => {
      if (!isPlainObject(p) || !active.includes(p.operation) || p.userId !== res.actorUserId ||
          p.version !== res.version || !shortText(p.requestId,128) || !/^sa_[a-f0-9]{40}$/.test(p.eventId)) return false;
      if (p.originalRequestId !== undefined) {
        if (p.version !== 6 || !['accept', 'reject'].includes(p.operation) ||
            typeof p.originalRequestId !== 'string' || !/^water-[A-Za-z0-9_-]{1,64}-6-(accept|reject)$/.test(p.originalRequestId) ||
            !p.originalRequestId.endsWith('-' + p.operation) || p.originalRequestId === p.requestId) return false;
      }
      if (p.operation === 'waterNode' && (!Number.isInteger(p.nodeIndex) || p.nodeIndex < 0 || p.nodeIndex > 4)) return false;
      return ['apply','waterNode','submit','accept','reject'].includes(p.operation) &&
        validTrialPhotos(p, res.projectId, ['apply','waterNode'].includes(p.operation) ? 3 : 0);
    });
  }
  const rework = res.trialReworkReadback !== undefined;
  const masonry = res.stage === '砌墙';
  const twoEvidenceVersions = masonry || res.stage === '水电隐蔽工程' || res.stage === '泥瓦铺贴' || res.stage === '木工施工';
  const decision = res.trialRejectPlan !== undefined;
  if (decision && (res.stage === '泥瓦铺贴' || !twoEvidenceVersions || (!masonry && res.trialViewer) || ![2, 3].includes(res.version) ||
    (res.version === 2 ? res.status !== 'review' : !['passed', 'returned'].includes(res.status)))) return false;
  if (twoEvidenceVersions && (rework || res.version > (decision ? 3 : 2) || (res.trialViewer && res.version !== 2))) return false;
  if (rework && (typeof res.trialReworkReadback !== 'boolean' ||
      (res.trialReworkReadback && (res.version !== 4 || res.status !== 'working' || res.trialPlan !== null)))) return false;
  const plan = res.trialPlan;
  if (plan === null) return (!decision || res.trialRejectPlan === null) && !Object.values(res.actions).some(Boolean);
  if (decision) {
    const reject = res.trialRejectPlan;
    return res.version === 2 && res.actions.accept === true && res.actions.reject === true &&
      Object.values(res.actions).filter(Boolean).length === 2 &&
      [plan, reject].every((p, i) => isPlainObject(p) && p.userId === res.actorUserId && p.version === 2 &&
        p.operation === ['accept', 'reject'][i] && shortText(p.requestId, 128) && /^sa_[a-f0-9]{40}$/.test(p.eventId) &&
        Array.isArray(p.photos) && p.photos.length === 0) && plan.requestId !== reject.requestId && plan.eventId !== reject.eventId;
  }
  const order = twoEvidenceVersions ? ['apply', 'submit'] : rework ? ['apply', 'submit', 'reject', 'arrange'] : ['apply', 'submit', 'accept'];
  if (!isPlainObject(plan) || plan.userId !== res.actorUserId || plan.version !== res.version ||
      !plan.operation || plan.operation !== order[res.version] || res.actions[plan.operation] !== true ||
      Object.values(res.actions).filter(Boolean).length !== 1 ||
      !shortText(plan.requestId, 128) || !/^sa_[a-f0-9]{40}$/.test(plan.eventId) || !Array.isArray(plan.photos)) return false;
  return validTrialPhotos(plan, res.projectId, ['apply', 'submit'].includes(plan.operation) ? 3 : 0);
}
function validTrialPhotos(plan, projectId, count) {
  return Array.isArray(plan.photos) && plan.photos.length === count &&
    new Set(plan.photos.map(p => p?.uploadId)).size === plan.photos.length &&
    plan.photos.every((p, i) => p?.clientKey === 'photo-' + (i + 1) && /^sm_[a-f0-9]{40}$/.test(p.uploadId) &&
      p.cloudPath === 'temp/site-records/' + projectId + '/' + plan.eventId + '/' + p.uploadId + '.jpg');
}
function validCompletion(res) {
  const { prerequisites, projectStatus, actions, history } = res;
  const phases = prerequisites?.phases, materials = prerequisites?.materials;
  if (!['active', 'completed'].includes(projectStatus) || !['working', 'review', 'returned', 'passed'].includes(res.status) ||
    (projectStatus === 'completed') !== (res.status === 'passed') || (projectStatus === 'completed' && res.writable) ||
    !Array.isArray(phases) || phases.some(name => name === completion.name || !STAGES.includes(name)) ||
    new Set(phases).size !== phases.length || !['unavailable', 'zero', 'confirmed', 'blocked'].includes(materials?.state) ||
    !Array.isArray(materials.batches) || !['submit', 'accept', 'reject'].every(operation => typeof actions[operation] === 'boolean') ||
    ['apply', 'arrange', 'sendBack'].some(operation => actions[operation] !== false)) return false;
  const { state, batches } = materials;
  if ((['unavailable', 'zero'].includes(state) && batches.length) ||
      (state === 'confirmed' && (!batches.length || batches.some(batch => batch?.status !== 'confirmed'))) ||
      (state === 'blocked' && !batches.some(batch => batch?.status !== 'confirmed')) ||
      batches.some(batch => !shortText(batch?.id, 160) || !shortText(batch?.name, 160) || !shortText(batch?.label, 40) ||
        !['needsEvidence', 'pending', 'issue', 'confirmed'].includes(batch.status))) return false;
  const lastAction = history[history.length - 1]?.action;
  if (lastAction !== ({ review: 'submit', returned: 'reject', passed: 'accept' })[res.status]) return false;
  return history.every((row, i) => {
    if (row?.version !== i + 1 || !shortText(row.note, 1000) || !Array.isArray(row.media)) return false;
    if (i % 2) return row.role === '主业主' && !row.media.length &&
      (row.action === 'reject' || (row.action === 'accept' && i === history.length - 1 && res.status === 'passed'));
    const photos = row.media.filter(file => file?.type === 'image').length;
    return row.action === 'submit' && row.role === '管家' && completion.normalizeHandover(row.handover) &&
      photos >= 3 && photos <= 9 && row.media.every(file => shortText(file?.id, 160) && ['image', 'video'].includes(file.type)) &&
      new Set(row.media.map(file => file.id)).size === row.media.length && Array.isArray(row.checks) &&
      row.checks.length === completion.checks.length && completion.checks.every((check, index) => row.checks[index] === check);
  });
}
// 只做窄用途字段校验，不扩建通用协议框架。
function validateSuccess(action, res, ctx) {
  const projectId = ctx && ctx.projectId;
  const body = (ctx && isPlainObject(ctx.body)) ? ctx.body : {};
  const masonry = ['getMasonryAcceptance', 'prepareMasonryMedia', 'saveMasonryAcceptance', 'getMasonryMedia', 'stopMasonryOwnerReview'].includes(action);
  const utilities = ['getUtilitiesAcceptance', 'prepareUtilitiesMedia', 'saveUtilitiesAcceptance', 'getUtilitiesMedia'].includes(action);
  const tiling = ['getTilingAcceptance', 'prepareTilingMedia', 'saveTilingAcceptance', 'getTilingMedia', 'stopTilingOwnerReview'].includes(action);
  if (['uploadCarpentryPhoto', 'uploadTilingPhoto'].includes(action)) return res.projectId === projectId && res.uploadId === body.uploadId &&
    (['written','verify'].includes(res.outcome) || (res.outcome === 'partial' && Number.isSafeInteger(res.nextOffset)));
  const carpentry = ['getCarpentryAcceptance', 'prepareCarpentryMedia', 'saveCarpentryAcceptance', 'getCarpentryMedia', 'stopCarpentryOwnerReview'].includes(action);
  const painting = ['getPaintingAcceptance', 'preparePaintingMedia', 'savePaintingAcceptance', 'getPaintingMedia', 'stopPaintingOwnerReview'].includes(action);
  const grouting = ['getGroutingAcceptance', 'prepareGroutingMedia', 'saveGroutingAcceptance', 'getGroutingMedia', 'stopGroutingOwnerReview'].includes(action);
  const installation = ['getInstallationAcceptance', 'prepareInstallationMedia', 'saveInstallationAcceptance', 'getInstallationMedia', 'stopInstallationOwnerReview'].includes(action);
  const cleaning = ['getCleaningAcceptance', 'prepareCleaningMedia', 'saveCleaningAcceptance', 'getCleaningMedia', 'stopCleaningOwnerReview'].includes(action);
  const finalStage = ['getCompletionAcceptance', 'prepareCompletionMedia', 'saveCompletionAcceptance', 'getCompletionMedia'].includes(action);
  const waterproof = ['getWaterproofAcceptance', 'prepareWaterproofMedia', 'saveWaterproofAcceptance', 'getWaterproofMedia', 'stopWaterproofOwnerReview'].includes(action);
  if (painting || grouting || installation || cleaning || finalStage) {
    const [prefix, stageName] = finalStage ? ['Completion', completion.name] : cleaning ? ['Cleaning', '保洁'] : installation ? ['Installation', '安装与收口']
      : grouting ? ['Grouting', '美缝'] : ['Painting', '油漆施工'];
    const flow = threePerson.stages.get(stageName);
    const closure = flow && res[flow.field + 'Closure'];
    const batchId = flow && res[flow.field + 'TrialBatchId'];
    if (res.stage !== stageName || (res.trialPlan !== undefined && !(flow && action === 'get' + prefix + 'Acceptance')) ||
      (action === 'get' + prefix + 'Media' && res.historyVersion !== body.historyVersion)) return false;
    if (flow && action === 'get' + prefix + 'Acceptance' && res[flow.field + 'ClosureOnly'] === true) {
      return res.projectId === projectId && shortText(res.actorUserId, 160) && shortText(res.name, 160) &&
        threePerson.batchIdValid(batchId) &&
        res.trialPlan === undefined && res.writable === undefined && validTrialClosure(closure);
    }
    if (flow && action === 'stop' + prefix + 'OwnerReview') {
      return res.projectId === projectId && res.actorUserId === body.expectedActor &&
        batchId === body.expectedBatchId && res.stageAcceptanceWriteMode === 'maintenance' &&
        typeof res.changed === 'boolean' && validTrialClosure(closure) && closure.stage === 'maintenance';
    }
    action = action.replace(prefix, 'Demolition');
  } else if (carpentry) {
    if (res.stage !== '木工施工' || (res.trialPlan !== undefined && action !== 'getCarpentryAcceptance') ||
      (action === 'getCarpentryMedia' && res.historyVersion !== body.historyVersion)) return false;
    action = action.replace('Carpentry', 'Demolition');
  } else if (tiling) {
    if (res.stage !== '泥瓦铺贴' || (res.trialPlan !== undefined && action !== 'getTilingAcceptance') ||
      (action === 'getTilingMedia' && res.historyVersion !== body.historyVersion)) return false;
    action = action.replace('Tiling', 'Demolition');
  } else if (waterproof) {
    if (res.stage !== '防水与闭水试验' || (res.trialPlan !== undefined && action !== 'getWaterproofAcceptance') ||
      (action === 'getWaterproofMedia' && res.historyVersion !== body.historyVersion)) return false;
    action = action.replace('Waterproof','Demolition');
  } else if (masonry || utilities) {
    if (res.stage !== (utilities ? '水电隐蔽工程' : '砌墙') || (res.trialPlan !== undefined && action !== (utilities ? 'getUtilitiesAcceptance' : 'getMasonryAcceptance'))) return false;
    action = action.replace(utilities ? 'Utilities' : 'Masonry', 'Demolition');
  }
  if (action === 'getDemolitionAcceptance') {
    const expectedChecks = installation || cleaning || finalStage || waterproof || ((painting || grouting) && res.trialPlan !== undefined)
      ? stageDefinitions.get(res.stage).checks : null;
    const expectedCount = expectedChecks ? expectedChecks.length
      : (tiling || utilities || painting || grouting) ? 9 : (masonry || carpentry) ? 7 : 5;
    return res.projectId === projectId && shortText(res.actorUserId, 160) &&
      Number.isSafeInteger(res.version) && res.version >= 0 && Array.isArray(res.history) && res.history.length === res.version &&
      ['working', 'applied', 'review', 'returned', 'passed'].includes(res.status) && Array.isArray(res.blockers) &&
      Array.isArray(res.checks) && res.checks.length === expectedCount &&
      (!expectedChecks || expectedChecks.every((check, index) => res.checks[index] === check)) &&
      typeof res.writable === 'boolean' && isPlainObject(res.actions) && validDemolitionWindow(res) &&
      (!finalStage || validCompletion(res));
  }
  if (action === 'prepareDemolitionMedia') return res.projectId === projectId && res.requestId === body.requestId &&
    shortText(res.uploadId, 160) && shortText(res.cloudPath, 500) && typeof res.reused === 'boolean';
  if (action === 'stopDemolitionOwnerReview') return res.projectId === projectId &&
    res.stageAcceptanceWriteMode === 'maintenance' && typeof res.changed === 'boolean';
  if (action === 'saveDemolitionAcceptance') return res.projectId === projectId && res.requestId === body.requestId &&
    res.version === body.expectedVersion + 1 && res.status === ({ apply: 'applied', submit: 'review', sendBack: 'working',
      reject: 'returned', arrange: 'working', accept: 'passed', ...(waterproof ? {waterNode:'applied',waterCorrect:'applied'} : {}) })[body.operation];
  if (action === 'getDemolitionMedia') return res.projectId === projectId && res.mediaId === body.mediaId && shortText(res.url, 8192);
  if (action === 'classifyIssueStage') return res.projectId === projectId && res.issueId === body.issueId &&
    res.stage === body.stage && Number.isSafeInteger(res.version) && res.version >= body.expectedVersion;
  if (action === 'getIssueContext') {
    return isPlainObject(res.project) && res.project.id === projectId &&
      typeof res.actorUserId === 'string' && res.actorUserId.length > 0 &&
      isPlainObject(res.actions) && isPlainObject(res.writable) &&
      (res.canViewDesigns === undefined || typeof res.canViewDesigns === 'boolean') &&
      (res.canViewWarranty === undefined || typeof res.canViewWarranty === 'boolean') &&
      (res.trialOnly === undefined || typeof res.trialOnly === 'boolean') &&
      (res.originalReportTrial === undefined || typeof res.originalReportTrial === 'boolean') &&
      (res.originalReportTrial !== true || !res.actions.report || Boolean(body.issueId) ||
        (res.originalMediaEnabled === true && shortText(res.trialReportRequestId, 160) &&
          shortText(res.originalReportClientKey, 160) && isPlainObject(res.originalReportForm) &&
          shortText(res.originalReportForm.title, 80) && shortText(res.originalReportForm.location, 120) &&
          shortText(res.originalReportForm.description, 1000))) &&
      (res.trialOnly !== true || Boolean(body.issueId) || !res.writable.allowed ||
        (typeof res.trialReportRequestId === 'string' && res.trialReportRequestId.trim().length > 0));
  }
  if (action === 'listIssues') {
    return Array.isArray(res.issues) && isPlainObject(res.pagination) &&
      res.issues.every(row => isPlainObject(row) && row.projectId === projectId);
  }
  if (action === 'listIssueRectifications') {
    return res.projectId === projectId && res.issueId === body.issueId &&
      validRectificationPage(res, body.beforeRound);
  }
  if (action === 'listPrimaryOwnerHomeTasks') {
    const cursor = res.nextBeforeId, kind = body.kind;
    const tasks = res.tasks;
    if (res.projectId !== projectId || res.kind !== kind || !shortText(res.actorUserId, 160) ||
        typeof res.owner !== 'boolean' || !Array.isArray(tasks)) return false;
    if (!res.owner) return tasks.length === 0 && cursor === null && res.projectName === undefined;
    if (!shortText(res.projectName, 160) || new Set(tasks.map(row => row?.id)).size !== tasks.length) return false;
    if (kind === 'rectification') {
      return validateSuccess('listMyIssueConfirmations', res, ctx) && tasks.every((row, i) =>
        (!body.beforeId || row.id < body.beforeId) && (i === 0 || row.id < tasks[i - 1].id)) &&
        (cursor === null || tasks.length === 10 && cursor === tasks.at(-1).id);
    }
    return cursor === null && tasks.every(row => isPlainObject(row) && shortText(row.id, 160) && shortText(row.title, 160) &&
      Number.isSafeInteger(row.version) && row.version > 0 &&
      (kind === 'stage' ? stageDefinitions.has(row.id) && row.title === row.id :
        kind === 'material' && (row.location === undefined || shortText(row.location, 240)) &&
          (row.date === undefined || typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.date))));
  }
  if (action === 'listIssueRoleHomeTasks') {
    const { kind } = body;
    const manager = kind === 'manager';
    if ((!manager && kind !== 'worker') || res.kind !== kind || typeof res.eligible !== 'boolean' ||
        !validateSuccess(manager ? 'listMyIssueFollowups' : 'listMyIssueRectifications', res, ctx)) return false;
    if (!res.eligible) return res.tasks.length === 0 && res.nextBeforeId === null && res.projectName === undefined;
    return shortText(res.projectName, 160) && new Set(res.tasks.map(row => row.id)).size === res.tasks.length &&
      (manager || res.tasks.every(row => Number.isSafeInteger(row.round) && row.round > 0));
  }
  if (['listMyIssueRectifications', 'listMyIssueConfirmations', 'listMyIssueFollowups'].includes(action)) {
    const cursor = res.nextBeforeId;
    const validTask = row => {
      if (action === 'listMyIssueRectifications') {
        return shortText(row.requirements, 1000) && /^\d{4}-\d{2}-\d{2}$/.test(row.dueAt);
      }
      if (action === 'listMyIssueFollowups') {
        if (row.kind === 'review') {
          return row.round === undefined && (row.isRecheck === undefined || typeof row.isRecheck === 'boolean');
        }
        return (row.kind === 'assign' && row.round === undefined) ||
          (row.kind === 'reassign' && Number.isInteger(row.round) && row.round > 0);
      }
      return (row.kind === 'explanation' && row.round === undefined) ||
        (row.kind === 'rectification' && Number.isInteger(row.round) && row.round > 0);
    };
    return res.projectId === projectId && shortText(res.actorUserId, 160) &&
      Array.isArray(res.tasks) && res.tasks.length <= 10 &&
      res.tasks.every(row => isPlainObject(row) && shortText(row.id, 160) &&
        shortText(row.title, 80) && shortText(row.location, 120) &&
        validTask(row)) &&
      (cursor === null || (shortText(cursor, 160) && (!body.beforeId || cursor < body.beforeId)));
  }
  if (action === 'getIssue') {
    return isPlainObject(res.issue) && res.issue.projectId === projectId &&
      res.issue.id === body.issueId && Array.isArray(res.history) &&
      isPlainObject(res.pagination) &&
      (res.rectificationBeforeRound === undefined ||
        validRectificationPage(res, res.issue.currentRound + 1)) &&
      // 整改轮次由服务端按批返回；缺失或畸形都不能当成本轮已保存的证据。
      // mine 允许缺省（旧详情只读兼容，页面按 false 收回提交入口）；出现即须布尔。
      (res.rectifications === undefined || (Array.isArray(res.rectifications) &&
        res.rectifications.every(row => isPlainObject(row) &&
          (row.mine === undefined || typeof row.mine === 'boolean'))));
  }
  // 责任师傅候选：只认本项目返回的成员行，必须有稳定编号与展示标签（不自行拼身份）。
  if (action === 'getMembers') {
    return isPlainObject(res.project) && res.project.id === projectId &&
      Array.isArray(res.members) && res.members.every(row => isPlainObject(row) &&
        shortText(row.id, 160) && shortText(row.label, 100) &&
        Array.isArray(row.roles) && row.roles.every(role => typeof role === 'string') &&
        (row.userId === undefined || shortText(row.userId, 100)));
  }
  if (action === 'getIssueRequestResult') {
    if (typeof res.found !== 'boolean' || res.readOnly !== true) return false;
    // 编号必须与本次核对请求一致，不能接收别条请求的结果。
    if (!shortText(res.requestId, 160) || res.requestId !== body.requestId) return false;
    if (res.found === false) return true; // 查无结果只表示本次未找到，不证明没提交
    // 回执动作、目标、版本与认可状态逐项校验；派工回执须整改中 + 正整数轮次，
    // 师傅提交回执须待主业主验收 + 正整数轮次 + ≥1 影像，与直接成功同强度
    // （缺轮次/错状态/缺影像数一律按畸形闭合）。目标问题与冻结负载的
    // 一致性由页面按原请求核对。
    if (!WRITE_ACTIONS.includes(res.action) || !resultLooksValid(res.result)) return false;
    if (res.action === 'assignRectification' &&
        (res.result.status !== 'rectifying' || !Number.isInteger(res.result.round) ||
          res.result.round < 1)) return false;
    if (res.action === 'submitRectification' &&
        (res.result.status !== 'awaiting_owner' || !Number.isInteger(res.result.round) ||
          res.result.round < 1 || !Number.isInteger(res.result.mediaCount) ||
          res.result.mediaCount < 1)) return false;
    if (res.action === 'decideRectification' &&
        ((res.result.status !== 'closed' && res.result.status !== 'rectifying') ||
          !Number.isInteger(res.result.round) || res.result.round < 1)) return false;
    return true;
  }
  // 整改影像上传意图：服务端签发的上传坐标与有效期；复用/已确认/冻结态按可选标记。
  if (action === 'prepareIssueMediaUpload') {
    return shortText(res.uploadId, 160) && typeof res.cloudPath === 'string' &&
      !!res.cloudPath && typeof res.expiresAt === 'string' && !!res.expiresAt &&
      (res.mediaType === 'image' || res.mediaType === 'video') &&
      (res.reused === undefined || res.reused === true) &&
      (res.confirmed === undefined || res.confirmed === true) &&
      (res.finalizationState === undefined || typeof res.finalizationState === 'string');
  }
  // 原上传尝试只读核对：查无结果不证明旧写未发生；已确认时回传上传坐标。
  if (action === 'getSiteMediaUploadResult') {
    if (typeof res.found !== 'boolean' || res.readOnly !== true ||
        !shortText(res.uploadId, 160)) return false;
    if (res.found === false) {
      return typeof res.state === 'string' || typeof res.reason === 'string';
    }
    return res.status === 'confirmed' &&
      (shortText(res.uploadFileID, 300) || shortText(res.fileID, 300));
  }
  if (WRITE_ACTIONS.includes(action)) {
    if (!shortText(res.issueId, 160) || !Number.isInteger(res.version) ||
        res.version < 1 || typeof res.status !== 'string' ||
        !VALID_STATUSES.includes(res.status)) return false;
    // review/confirm 必须返回本次提交的目标问题，不能拿别条问题的成功充当本请求结果。
    if (action !== 'reportIssue' && res.issueId !== body.issueId) return false;
    if (action === 'reportIssue' && res.stage !== body.stage) return false;
    if (action === 'reportIssue' && Array.isArray(body.media) && body.media.length > 0 &&
        res.mediaCount !== body.media.length) return false;
    // 派工必须回到整改中并给出本轮轮次；缺轮次或状态不符不能当作已派工。
    if (action === 'assignRectification' &&
        (!Number.isInteger(res.round) || res.round < 1 || res.status !== 'rectifying')) return false;
    // 师傅整改提交必须回到待主业主验收、带正整数轮次，且回执影像数与本请求一致；
    // 少报/多报都不能把整组当成已保存。
    if (action === 'submitRectification' &&
        (res.status !== 'awaiting_owner' || !Number.isInteger(res.round) || res.round < 1 ||
          !Array.isArray(body.media) || body.media.length < 1 || body.media.length > 9 ||
          !Number.isInteger(res.mediaCount) || res.mediaCount !== body.media.length)) return false;
    // 主业主验收整改：通过与退回的状态必须与所审轮次、预期版本一起核对，
    // 相反状态、错误轮次或版本不符一律按未知闭合，不能归档为成功。
    if (action === 'decideRectification') {
      if (!Number.isInteger(body.round) || !Number.isInteger(body.expectedVersion) ||
          (body.decision !== 'accept' && body.decision !== 'reject')) return false;
      const expectedStatus = body.decision === 'reject' ? 'rectifying' : 'closed';
      if (res.status !== expectedStatus || res.round !== body.round ||
          res.version !== body.expectedVersion + 1) return false;
    }
    return true;
  }
  // 原始影像授权回包须对应问题与查看模式，整改影像继续沿用现有回包契约。
  if (action === 'getIssueMediaAccess') {
    return shortText(res.url, 2000) && res.mediaId === body.mediaId &&
      (body.mode !== 'issueReport' || (res.mode === body.mode && res.issueId === body.issueId)) &&
      (res.mediaType === 'image' || res.mediaType === 'video') &&
      Number.isInteger(res.maxAgeSeconds) && res.maxAgeSeconds > 0;
  }
  if (action === 'getMaterialBatches') {
    const validBatch = row => isPlainObject(row) && shortText(row.id, 160) &&
      Number.isSafeInteger(row.version) && row.version > 0 && isPlainObject(row.form) && shortText(row.form.name, 120) &&
      ['needsEvidence', 'pending', 'issue', 'confirmed'].includes(row.status);
    return res.projectId === projectId && shortText(res.actorUserId, 160) && typeof res.canAdd === 'boolean' &&
      typeof res.owner === 'boolean' && typeof res.archived === 'boolean' &&
      ['unavailable', 'zero', 'confirmed', 'blocked'].includes(res.sourceState) &&
      Array.isArray(res.batches) && res.batches.every(validBatch) &&
      Array.isArray(res.legacySummaries) && res.legacySummaries.every(row => shortText(row?.id, 160) && shortText(row.name, 160) &&
        ['needsEvidence', 'pending', 'issue', 'confirmed'].includes(row.status)) &&
      (body.batchId == null ? res.batch === null : validBatch(res.batch) && res.batch.id === body.batchId &&
        Array.isArray(res.batch.history) && isPlainObject(res.batch.actions) && Array.isArray(res.batch.media));
  }
  if (action === 'prepareMaterialMedia') return res.projectId === projectId && res.requestId === body.requestId &&
    /^sm_[a-f0-9]{40}$/.test(res.uploadId) && shortText(res.cloudPath, 400) &&
    res.cloudPath.startsWith('temp/site-records/' + projectId + '/') &&
    res.cloudPath.endsWith('/' + res.uploadId + (body.declared?.mediaType === 'video' ? '.mp4' : '.jpg')) &&
    typeof res.confirmed === 'boolean';
  if (action === 'saveMaterialBatch') return res.projectId === projectId && res.requestId === body.requestId &&
    shortText(res.batchId, 160) && (body.batchId == null || res.batchId === body.batchId) &&
    res.version === body.expectedVersion + 1 && typeof res.reused === 'boolean';
  if (action === 'getMaterialReceipt') return res.projectId === projectId && res.requestId === body.requestId &&
    typeof res.found === 'boolean' && (!res.found || shortText(res.batchId, 160) && Number.isSafeInteger(res.version) && res.version > 0);
  if (action === 'getMaterialMedia') return res.projectId === projectId && res.batchId === body.batchId &&
    res.mediaId === body.mediaId && res.historyVersion === body.historyVersion && shortText(res.url, 8192);
  if (action === 'getExtraWork') return res.projectId === projectId && shortText(res.actorUserId, 160) &&
    typeof res.canList === 'boolean' && typeof res.canAdd === 'boolean' && typeof res.priceVisible === 'boolean' &&
    (res.canManage === undefined || typeof res.canManage === 'boolean') &&
    Array.isArray(res.rows) && Array.isArray(res.grants) && Array.isArray(res.workers) &&
    (body.extraId == null ? res.extra === null : res.extra?.id === body.extraId && Array.isArray(res.extra.actions) &&
      (body.workerOnly === true ? Number.isSafeInteger(res.extra.expectedVersion) : Number.isSafeInteger(res.extra.version)));
  if (action === 'getExtraSchedule') return res.projectId === projectId && res.date === (body.date || '') &&
    typeof res.canList === 'boolean' && Array.isArray(res.tasks) && res.tasks.every(item => item.extraWork === true &&
      ['id', 'name', 'location', 'content', 'start', 'end', 'requirement'].every(k => shortText(item[k], 1000)) &&
      Object.keys(item).length === 8) && (!body.includeRegular || Array.isArray(res.schedules) && isPlainObject(res.pagination));
  if (action === 'getExtraReceipt') return res.projectId === projectId && res.requestId === body.requestId &&
    typeof res.found === 'boolean' && (!res.found || shortText(res.extraId, 160) && Number.isSafeInteger(res.version) && res.version > 0);
  if (action === 'saveExtraWork') return res.projectId === projectId && res.requestId === body.requestId &&
    shortText(res.extraId, 160) && (body.extraId == null || res.extraId === body.extraId) &&
    res.version === body.expectedVersion + 1 && typeof res.reused === 'boolean';
  if (action === 'prepareExtraMedia') return res.projectId === projectId && res.requestId === body.requestId &&
    /^sx_[a-f0-9]{40}$/.test(res.uploadId) && shortText(res.cloudPath, 400) &&
    res.cloudPath.startsWith('temp/site-records/' + projectId + '/') &&
    res.cloudPath.endsWith('/' + res.uploadId + (body.declared?.mediaType === 'video' ? '.mp4' : '.jpg')) && typeof res.confirmed === 'boolean';
  if (action === 'putExtraDocument') return res.projectId === projectId && res.requestId === body.requestId &&
    res.part === body.part && /^xd_[a-f0-9]{40}$/.test(res.documentId);
  if (action === 'setExtraPriceAccess') return res.projectId === projectId && res.userId === body.userId &&
    res.role === body.role && res.allowed === body.allowed;
  if (action === 'getExtraEvidence') return res.projectId === projectId && res.extraId === body.extraId &&
    res.evidenceId === body.evidenceId && res.historyVersion === body.historyVersion &&
    (res.kind === 'file' ? res.part === body.part && Number.isSafeInteger(res.count) && res.count > res.part && res.count <= 43 &&
      shortText(res.name, 120) && /^[^\\/:*?"<>|]+\.(pdf|dwg|txt|docx?|xlsx?|jpg)$/i.test(res.name) &&
      shortText(res.base64, 262148) && /^[A-Za-z0-9+/]+={0,2}$/.test(res.base64) :
      ['image', 'video'].includes(res.kind) && shortText(res.url, 8192));
  if (action === 'getWarranty') {
    const warranty = require('./warranty'), detail = res.warranty;
    const summary = row => isPlainObject(row) && warranty.token(row.id) && shortText(row.title, 80) &&
      shortText(row.location, 120) && Object.hasOwn(warranty.labels, row.status) &&
      Number.isSafeInteger(row.version) && row.version > 0;
    const validMedia = file => isPlainObject(file) && warranty.token(file.id) && ['image', 'video'].includes(file.type) &&
      warranty.sources.includes(file.source) && shortText(file.capturedAt, 24) &&
      Number.isSafeInteger(file.bytes) && file.bytes > 0 && !('url' in file || 'path' in file || 'fileID' in file);
    return res.projectId === projectId && warranty.token(res.actorUserId) && shortText(res.projectName, 160) &&
      Array.isArray(res.rows) && res.rows.every(summary) && Array.isArray(res.actions) &&
      res.actions.every(op => Object.hasOwn(warranty.operations, op)) && (body.warrantyId == null ? detail === null :
        summary(detail) && detail.id === body.warrantyId && isPlainObject(detail.form) &&
        Object.entries(warranty.fields).every(([key, max]) => shortText(detail.form[key], max)) &&
        Array.isArray(detail.history) && detail.history.length === detail.version && detail.history.at(-1)?.status === detail.status &&
        detail.history.every((row, index) => isPlainObject(row) && row.version === index + 1 &&
          Object.hasOwn(warranty.operations, row.operation) && Object.hasOwn(warranty.labels, row.status) &&
          shortText(row.note, 1000) && warranty.token(row.actorUserId) && warranty.roles.includes(row.role) &&
          (row.actorName === undefined || !!warranty.actorName(row.actorName)) &&
          shortText(row.at, 40) && Array.isArray(row.media) && row.media.every(validMedia)));
  }
  if (action === 'prepareWarrantyMedia') return res.projectId === projectId && res.requestId === body.requestId &&
    /^sw_[a-f0-9]{40}$/.test(res.uploadId) && shortText(res.cloudPath, 400) &&
    (body.previousUploadId === undefined || res.uploadId === body.previousUploadId) &&
    res.cloudPath.startsWith('temp/site-records/' + projectId + '/') &&
    res.cloudPath.endsWith('/' + res.uploadId + (body.declared?.mediaType === 'video' ? '.mp4' : '.jpg')) &&
    typeof res.confirmed === 'boolean' && res.uploadAllowed === !res.confirmed &&
    (res.confirmed ? res.receiver === undefined : isPlainObject(res.receiver) &&
      shortText(res.receiver.url, 2048) && /^https:\/\//.test(res.receiver.url) &&
      typeof res.receiver.ticket === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(res.receiver.ticket));
  if (action === 'getWarrantyReceipt') return res.projectId === projectId && res.requestId === body.requestId &&
    (res.textOnly === undefined || res.textOnly === true) &&
    typeof res.found === 'boolean' && (!res.found || shortText(res.warrantyId, 160) && Number.isSafeInteger(res.version) && res.version > 0);
  if (action === 'removeWarrantyDraftMedia') return res.projectId === projectId && res.requestId === body.requestId && res.textOnly === true;
  if (action === 'saveWarranty') return res.projectId === projectId && res.requestId === body.requestId &&
    shortText(res.warrantyId, 160) && (body.warrantyId == null || res.warrantyId === body.warrantyId) &&
    res.version === body.expectedVersion + 1 && typeof res.reused === 'boolean';
  if (action === 'getWarrantyMedia') return res.projectId === projectId && res.warrantyId === body.warrantyId &&
    res.historyVersion === body.historyVersion && res.mediaId === body.mediaId && shortText(res.url, 8192);
  if (action === 'getDesigns') {
    const designModel = require('./design-model');
    const summary = row => isPlainObject(row) && designModel.token(row.id) && Object.hasOwn(designModel.kinds, row.kind) &&
      Number.isSafeInteger(row.version) && row.version > 0 && shortText(row.name, 120) && shortText(row.space, 240);
    const revision = (row, index) => {
      try {
        if (!isPlainObject(row) || row.version !== index + 1 || row.kind !== res.design.kind ||
            !designModel.token(row.actorUserId) || !['负责人', '设计师'].includes(row.role) || !shortText(row.at, 50) ||
            !Array.isArray(row.files)) return false;
        designModel.normalize(row);
        designModel.validateFiles(row.kind, row.files);
        return row.files.every(file => designModel.token(file.id) && designModel.format(file.name) === file.format &&
          Number.isSafeInteger(file.bytes) && file.bytes > 0 && file.bytes <= designModel.maxBytes);
      } catch { return false; }
    };
    return res.projectId === projectId && designModel.token(res.actorUserId) && typeof res.canManage === 'boolean' &&
      Array.isArray(res.rows) && res.rows.every(summary) && (body.designId == null ? res.design === null :
        summary(res.design) && res.design.id === body.designId && Array.isArray(res.design.history) &&
        res.design.history.length === res.design.version && res.design.history.every(revision));
  }
  if (action === 'getDesignReceipt') return res.projectId === projectId && res.requestId === body.requestId &&
    typeof res.found === 'boolean' && (!res.found || shortText(res.designId, 160) && Number.isSafeInteger(res.version) && res.version > 0);
  if (action === 'putDesignFile') return res.projectId === projectId && res.requestId === body.requestId &&
    res.part === body.part && /^df_[a-f0-9]{40}$/.test(res.fileId);
  if (action === 'saveDesign') return res.projectId === projectId && res.requestId === body.requestId &&
    shortText(res.designId, 160) && (body.designId == null || res.designId === body.designId) &&
    res.version === body.expectedVersion + 1 && typeof res.reused === 'boolean';
  if (action === 'getDesignFile') return res.projectId === projectId && res.designId === body.designId &&
    res.fileId === body.fileId && res.version === body.version && res.part === body.part &&
    Number.isSafeInteger(res.count) && res.count > res.part && res.count <= 43 &&
    shortText(res.name, 120) && Number.isSafeInteger(res.bytes) && res.bytes > 0 &&
    shortText(res.base64, 262148) && /^[A-Za-z0-9+/]+={0,2}$/.test(res.base64);
  return false;
}

function validRectificationPage(res, upperBound) {
  const rows = res.rectifications;
  const next = res.rectificationBeforeRound;
  return Array.isArray(rows) && rows.length <= 3 &&
    rows.every((row, index) => isPlainObject(row) && shortText(row.id, 160) &&
      Number.isSafeInteger(row.round) && row.round >= 1 && row.round < upperBound &&
      (index === 0 || rows[index - 1].round < row.round) &&
      (row.mine === undefined || typeof row.mine === 'boolean')) &&
    (next === null || (rows.length === 3 && next > 1 && next === rows[0].round));
}

async function call(action, projectId, body, testProof) {
  const entry = checkEntry(projectId, testProof);
  if (!entry.allowed) throw errorOf(entry.reason, entry.code, 'entry');
  const pilot = entry.cfg.pilotStage === true;
  if (pilot && !/^(?:get(?:Demolition|Masonry)(?:Acceptance|Media)|prepare(?:Demolition|Masonry)Media|save(?:Demolition|Masonry)Acceptance|receive(?:Demolition|Masonry)Photo)$/.test(action)) {
    throw errorOf('试点只开放拆改和砌墙验收。', 'ENTRY_DISABLED', 'entry');
  }
  const originalTrialPreview = entry.cfg.originalReportTrial === true;
  const [flow] = threePerson.configuredTrials(entry.cfg);
  const detailAction = flow && 'get' + flow.api + 'Acceptance';
  if (flow && !['getIssueContext', 'listIssues', detailAction, 'prepare' + flow.api + 'Media',
    'save' + flow.api + 'Acceptance', 'get' + flow.api + 'Media', 'stop' + flow.api + 'OwnerReview'].includes(action)) {
    throw errorOf('本窗仅开放本批阶段验收。', 'ENTRY_DISABLED', 'entry');
  }
  if (originalTrialPreview && (!['getIssueContext', 'listIssues', 'getIssue',
    'prepareIssueMediaUpload', 'reportIssue', 'getIssueMediaAccess'].includes(action) ||
    (['prepareIssueMediaUpload', 'getIssueMediaAccess'].includes(action) && body.mode !== 'issueReport'))) {
    throw errorOf('本次试件不开放此操作。', 'ENTRY_DISABLED', 'entry');
  }
  let response;
  try {
    response = await wx.cloud.callFunction({
      name: 'memberAccess',
      config: { env: entry.envId },
      data: pilot ? { ...body, projectId, action: 'pilot:' + action } : { action, projectId, ...body }
    });
  } catch (error) {
    const classified = classifyError(error);
    throw errorOf(classified.message, classified.code, classified.kind);
  }
  const res = response && response.result;
  if (!isPlainObject(res)) throw errorOf('提交结果未知，请核对后重试。', 'RESPONSE_UNKNOWN', 'unknown');
  if (res.ok === true) {
    if (pilot) {
      const name = action.includes('Demolition') ? '拆改' : '砌墙';
      const checks = stageDefinitions.get(name).checks;
      if (res.stage !== name || (/^get.*Acceptance$/.test(action) &&
        (!Array.isArray(res.checks) || res.checks.length !== checks.length || checks.some((item, i) => item !== res.checks[i])))) {
        throw errorOf('试点验收阶段或清单回执待核实。', 'RESPONSE_MALFORMED', 'unknown');
      }
    }
    if (flow && ['getIssueContext', detailAction].includes(action) &&
        (res[flow.field + 'TrialBatchId'] !== flow.batchId ||
          (action === detailAction && res.trialPlan === undefined && res[flow.field + 'ClosureOnly'] !== true))) {
      throw errorOf('无法核实本批验收窗口，原笔已保留。', 'ENTRY_DISABLED', 'entry');
    }
    if (entry.cfg.sameIssuePhotos === true && action === 'getIssueContext' && res.sameIssuePhotos !== true) {
      throw errorOf('同题照片试件未开放。', 'ENTRY_DISABLED', 'entry');
    }
    if (originalTrialPreview && action === 'getIssueContext' && res.originalReportTrial !== true) {
      throw errorOf('本次试件窗口已关闭。', 'ENTRY_DISABLED', 'entry');
    }
    const received = pilot && /^receive/.test(action);
    if (received ? res.projectId !== projectId || res.uploadId !== body.uploadId || res.outcome !== 'received' :
      !validateSuccess(action, res, { projectId, body }) || (pilot && /^get.*Media$/.test(action) && res.historyVersion !== body.historyVersion)) {
      throw errorOf('提交结果未知，请核对后重试。', 'RESPONSE_MALFORMED', 'unknown');
    }
    return res;
  }
  if (res.ok === false && typeof res.code === 'string' && res.code) {
    const error = errorOf(typeof res.message === 'string' ? res.message : '操作失败',
      res.code, classifyBusinessCode(res.code));
    // 服务端业务回包标记：只有此路径产生的错误才带 serverRejection，页面可据此
    // 结合确定性拒绝码归档 rejected。调用层抛错（网络、畸形、注入异常）无此标记。
    error.serverRejection = true;
    throw error;
  }
  throw errorOf('提交结果未知，请核对后重试。', 'RESPONSE_UNKNOWN', 'unknown');
}

// R1：getIssueContext 响应畸形或内容未知＝无法确认当前身份/项目（缺 actorUserId、
// 错项目等），映射为 IDENTITY_UNAVAILABLE 供页面撤销旧信任与资料；普通传输网络失败
// 不在此列，仍按普通刷新失败处理，不撤销旧展示。
const getContext = async (projectId, testProof, issueId) => {
  try {
    return await call('getIssueContext', projectId, issueId ? { issueId } : {}, testProof);
  } catch (error) {
    if (error && (error.code === 'RESPONSE_MALFORMED' || error.code === 'RESPONSE_UNKNOWN')) {
      throw errorOf('无法确认当前项目与微信身份，已停止。', 'IDENTITY_UNAVAILABLE', 'entry');
    }
    throw error;
  }
};
const list = (projectId, filters, testProof) => call('listIssues', projectId,
  { cursor: filters && filters.cursor, limit: filters && filters.limit }, testProof);
const getDetail = (projectId, issueId, filters, testProof) => call('getIssue', projectId,
  { issueId, cursor: filters && filters.cursor, limit: filters && filters.limit,
    ...(filters && filters.paginateRectifications ? { paginateRectifications: true } : {}) }, testProof);
const listRectifications = (projectId, issueId, beforeRound) =>
  call('listIssueRectifications', projectId, { issueId, beforeRound });
const listMyRectifications = (projectId, beforeId) =>
  call('listMyIssueRectifications', projectId, beforeId === null ? {} : { beforeId });
const listOwnerTasks = (projectId, beforeId) =>
  call('listMyIssueConfirmations', projectId, beforeId === null ? {} : { beforeId });
const listManagerTasks = (projectId, beforeId) =>
  call('listMyIssueFollowups', projectId, beforeId === null ? {} : { beforeId });
const requestResult = (projectId, requestId, testProof) =>
  call('getIssueRequestResult', projectId, { requestId }, testProof);
const report = (projectId, body, testProof) => call('reportIssue', projectId, body, testProof);
const review = (projectId, body, testProof) => call('reviewIssue', projectId, body, testProof);
const confirm = (projectId, body, testProof) =>
  call('confirmIssueExplanation', projectId, body, testProof);
// 派工整改：沿用同一入口检查、版本与请求编号约束；责任师傅只以 userId 提交。
const assign = (projectId, body, testProof) =>
  call('assignRectification', projectId, body, testProof);
const members = (projectId, testProof) => call('getMembers', projectId, {}, testProof);
// 责任师傅提交当前轮整改：回执须回到待主业主验收并带轮次与影像数。
const submit = (projectId, body, testProof) =>
  call('submitRectification', projectId, body, testProof);
// 当前主业主验收本轮整改：通过与退回共用既有写提交骨架、原编号与回执恢复。
const decide = (projectId, body, testProof) =>
  call('decideRectification', projectId, body, testProof);
// 本轮整改影像的私有查看：用户点击后按项目、问题与本轮影像授权取临时链接。
const mediaAccess = (projectId, body, testProof) =>
  call('getIssueMediaAccess', projectId, body, testProof);
// 整改影像上传意图：服务端校验师傅角色、本轮责任人与停写，返回上传坐标。
const prepareIssueMedia = (projectId, body, testProof) =>
  call('prepareIssueMediaUpload', projectId, body, testProof);

// 独立 siteMedia 确认（与现场记录同源固化服务，独立云函数窄函数入口）：
// 返回 {ok:true,...} 或 {ok:false,code,message}；确认幂等，已固化结果原样复用。
// 网络异常/响应畸形按 unknown 抛出；业务拒绝回包按 business 抛出。
async function confirmIssueMedia(projectId, body, testProof) {
  const entry = checkEntry(projectId, testProof);
  if (!entry.allowed) throw errorOf(entry.reason, entry.code, 'entry');
  if (entry.cfg.originalReportTrial === true &&
      (body.action !== 'confirmSiteMediaUpload' || body.mode !== 'issueReport')) {
    throw errorOf('本次试件仅确认问题原始照片。', 'ENTRY_DISABLED', 'entry');
  }
  let response;
  try {
    response = await wx.cloud.callFunction({
      name: 'siteMedia',
      config: { env: entry.envId },
      data: { ...body, projectId }
    });
  } catch (error) {
    const classified = classifyError(error);
    throw errorOf(classified.message, classified.code, classified.kind);
  }
  const res = response && response.result;
  if (!isPlainObject(res)) {
    throw errorOf('影像确认结果未知，请稍后重试；已固化的影像确认时会原样复用。',
      'RESPONSE_UNKNOWN', 'unknown');
  }
  if (res.ok === true) {
    // 编号一致性：确认回包必须对应本次请求的上传编号与提交编号。
    if (res.requestId !== undefined && res.requestId !== body.requestId) {
      throw errorOf('影像确认回包与本次请求的提交编号不一致，保持原笔待核；不要重新上传。',
        'RESPONSE_MISMATCH', 'unknown');
    }
    if (res.uploadId !== undefined && res.uploadId !== body.uploadId) {
      throw errorOf('影像确认回包与本次请求的上传编号不一致，保持原笔待核；不要重新上传。',
        'RESPONSE_MISMATCH', 'unknown');
    }
    if (!shortText(res.uploadId, 160)) {
      throw errorOf('影像确认结果未知，请稍后重试。', 'RESPONSE_MALFORMED', 'unknown');
    }
    // 首次确认返回上传坐标 uploadFileID（业务提交以 asset.fileID=上传坐标核对），
    // 复用分支可能只回 fileID（固化坐标）；两者必须至少有一个可核对。
    if (res.status !== 'confirmed' ||
        (!shortText(res.fileID, 300) && !shortText(res.uploadFileID, 300))) {
      throw errorOf('影像确认结果异常，请稍后重试；已固化的影像不会重复上传。',
        'RESPONSE_MALFORMED', 'unknown');
    }
    return res;
  }
  if (res.ok === false && typeof res.code === 'string' && res.code) {
    const error = errorOf(typeof res.message === 'string' ? res.message : '确认失败',
      res.code, classifyBusinessCode(res.code));
    error.serverRejection = true;
    throw error;
  }
  throw errorOf('影像确认结果未知，请稍后重试。', 'RESPONSE_UNKNOWN', 'unknown');
}

// 原上传尝试只读核对：与现场记录客户端同名核对一致，走独立 siteMedia 窄函数
//（memberAccess main 默认受 siteMediaGate 关闭，不能以服务层通过推断真实部署可用）。
// 响应必须与本次请求的 requestId、uploadId 一致；确认成功使用服务端 uploadFileID。
// 任一编号不符或上传坐标缺失按 RESPONSE_MISMATCH 抛出，由页面保持原笔待核。
async function issueMediaUploadResult(projectId, body, testProof) {
  const entry = checkEntry(projectId, testProof);
  if (!entry.allowed) throw errorOf(entry.reason, entry.code, 'entry');
  let response;
  try {
    response = await wx.cloud.callFunction({
      name: 'siteMedia',
      config: { env: entry.envId },
      data: { action: 'getSiteMediaUploadResult', projectId, ...body }
    });
  } catch (error) {
    const classified = classifyError(error);
    throw errorOf(classified.message, classified.code, classified.kind);
  }
  const res = response && response.result;
  if (!isPlainObject(res)) {
    throw errorOf('原上传核对结果未知，请稍后重试；原尝试保留，不会重新上传。',
      'RESPONSE_UNKNOWN', 'unknown');
  }
  if (res.ok === true) {
    if (res.requestId !== body.requestId || res.uploadId !== body.uploadId) {
      throw errorOf('原上传核对回包与本次请求的编号不一致，保持原尝试待核；不要重新上传。',
        'RESPONSE_MISMATCH', 'unknown');
    }
    if (res.found === true) {
      if (res.status !== 'confirmed' || !shortText(res.uploadFileID, 300)) {
        throw errorOf('原上传已确认但未取得服务端上传坐标，保持原尝试待核；不要重新上传。',
          'RESPONSE_MISMATCH', 'unknown');
      }
      return res;
    }
    if (typeof res.state === 'string' || typeof res.reason === 'string') return res;
    throw errorOf('原上传核对结果未知，请稍后重试；原尝试保留，不会重新上传。',
      'RESPONSE_MALFORMED', 'unknown');
  }
  if (res.ok === false && typeof res.code === 'string' && res.code) {
    const error = errorOf(typeof res.message === 'string' ? res.message : '核对失败',
      res.code, classifyBusinessCode(res.code));
    error.serverRejection = true;
    throw error;
  }
  throw errorOf('原上传核对结果未知，请稍后重试；原尝试保留，不会重新上传。',
    'RESPONSE_UNKNOWN', 'unknown');
}

module.exports = {
  groutingPreviewOnly: proof.groutingPreviewOnly === true,
  installationPreviewOnly: proof.installationPreviewOnly === true,
  cleaningPreviewOnly: proof.cleaningPreviewOnly === true,
  classifyStage: (projectId, body) => call('classifyIssueStage', projectId, body),
  entryState, checkEntry, call, classifyError, classifyBusinessCode, isAccessDenied,
  validateSuccess, resultLooksValid, receiptMatches,
  RECOVERABLE_BUSINESS_CODES, BLOCKING_BUSINESS_CODES, ACCESS_DENIED_CODES,
  PROVEN_REJECTED_CODES, VALID_STATUSES, WRITE_ACTIONS,
  getContext, list, getDetail, listRectifications, listMyRectifications, listOwnerTasks, listManagerTasks,
  requestResult, report, review, confirm, assign, members,
  submit, decide, mediaAccess, prepareIssueMedia, confirmIssueMedia, issueMediaUploadResult
};
