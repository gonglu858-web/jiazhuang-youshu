// 问题登记与检查确认 MVP 业务服务（文字登记 → 管家检查 → 当前主业主认可/退回 → 完整历史）。
// 只依赖注入的数据库边界、现有可信身份入口 projectAccess 与既有审计/管理员助手；
// 不修改身份、成员、管理员、施工安排与现场记录的既有实现。
//
// 管家检查时记录结论与依据。判定需整改后，管家另行派工，责任师傅提交整改，主业主验收。
// 集合：issues / issue_history（按版本不可变追加）/ issue_receipts，复用 audit_events。
// R5：explanation 的 null ↔ 对象迁移通过注入的整字段赋值命令（db.command.set）在原事务内
// 完成；普通嵌套对象会被 SDK 扁平成 explanation.basis 路径，在 null 下建子字段失败。
// 不改共享 update、不整文档覆盖、不改存量数据。

const ISSUE_SCHEMA_VERSION = 1;
const { STAGES } = require('./schedule-service');
const stageChoices = Object.freeze([...STAGES, '无关联阶段']);

// 登记多角色时按确定顺序选择真实具备的操作角色并记账，不用客户端自报角色。
const REPORT_ROLE_ORDER = Object.freeze(['主业主', '家庭成员', '师傅']);
const STATUS = Object.freeze({ CHECKING: 'checking', AWAITING_OWNER: 'awaiting_owner',
  RECTIFYING: 'rectifying', CLOSED: 'closed' });
const STATUS_TEXT = Object.freeze({
  checking: '待管家检查', awaiting_owner: '待主业主确认',
  rectifying: '待整改／待主业主验收', closed: '反馈已结束'
});
const NEED_FIX_NOTICE = '需整改：管家可在本页派工整改；责任师傅可在本页提交当前轮整改，当前主业主可在本页查看本轮照片并通过或退回';
const MAX_PAGE_LIMIT = 50;
const DEFAULT_PAGE_LIMIT = 20;
const RECTIFICATION_PAGE_LIMIT = 3;
const TEXT_LIMITS = Object.freeze({
  title: 80, location: 120, description: 1000, note: 1000, basis: 1000, reason: 500,
  requirements: 1000
});
// 整改影像：每次提交至少 1 张照片或 1 段视频，照片最多 9 张，视频最长 60 秒。
const RECTIFY_MEDIA = Object.freeze({ MAX_PHOTOS: 9, MAX_VIDEO_SECONDS: 60,
  INTENT_TTL_SECONDS: 7200 });
const MEDIA_TEMP_URL_MAX_AGE_SECONDS = 600;
// R2：每个版本的结构化历史事实白名单。只投影本版本当时提交的文本，
// 不从当前 explanation 反推历史，也不把回执/内部身份字段暴露给页面。
const HISTORY_FACT_KEYS = Object.freeze([
  'title', 'location', 'description', 'outcome', 'note', 'basis', 'decision', 'reason',
  'requirements', 'dueAt', 'workerLabel', 'round', 'mediaCount', 'stage'
]);

const { trialEnabledFor, trialProjectReady, readTrialReport,
  originalReportTrialProjectReady, originalReportTrialAssetMatches,
  originalReportTrialDeclarationMatches } = require('./site-media-access');

function createIssueService(deps) {
  const {
    get, find, findPage, lessThan, anyOf, add, update, transaction, at, nextId, audit,
    AppError, check, hash, projectAccess, requireAdmin, setField, storage, envId, mediaConfig
  } = deps;

  const safeLabel = value => {
    if (typeof value !== 'string' || !value) return '历史成员';
    return /^u_[0-9a-f]{20,}$/i.test(value) || /^o_[A-Za-z0-9_-]{16,}$/.test(value)
      ? `成员 ${value.slice(-6)}` : value;
  };
  const receiptKey = (projectId, userId, requestId) =>
    `ir_${hash(`${projectId}:${userId}:${requestId}`).slice(0, 40)}`;
  const shortText = (value, max) =>
    typeof value === 'string' && value.trim().length > 0 && value.length <= max;

  function text(value, kind) {
    const max = TEXT_LIMITS[kind];
    const labels = { title: '问题标题', location: '问题位置', description: '问题描述',
      note: '检查说明', basis: '文字依据', reason: '异议原因' };
    check(shortText(value, max), 'BAD_INPUT', `请填写${labels[kind]}（不超过 ${max} 字）。`);
    return value.trim();
  }
  function requestIdOf(event) {
    check(shortText(event.requestId, 160), 'BAD_INPUT', '提交编号缺失或不合法。');
    return event.requestId;
  }
  // R5：explanation 的 null ↔ 对象迁移必须用整字段赋值命令（db.command.set）。
  // 真实 wx-server-sdk@3.0.1 把普通对象更新扁平成 explanation.note/basis/version 路径，
  // 在登记时 explanation=null 上无法创建子字段（首次说明、业主退回后再次说明均受影响）。
  // 只包这一个字段，不整文档覆盖、不改通用 update、不触碰存量数据；能力缺失即停写。
  function explanationField(value) {
    check(typeof setField === 'function', 'SERVER_ERROR',
      '整字段赋值能力不可用，已停止写入。');
    return setField(value);
  }
  // 同一项目/提交/文件标识生成稳定上传编号：发送结果未知时按原编号复用，不换路径。
  function uploadIdOf(projectId, requestId, clientKey) {
    return `mu_${hash(`${projectId}:${requestId}:${clientKey}`).slice(0, 32)}`;
  }
  function nowMs() { return deps.now ? deps.now().getTime() : Date.now(); }

  function paging(event) {
    const cursor = event.cursor === undefined || event.cursor === null ? 0 : event.cursor;
    const limit = event.limit === undefined || event.limit === null ? DEFAULT_PAGE_LIMIT : event.limit;
    check(Number.isInteger(cursor) && cursor >= 0, 'BAD_INPUT', '分页起点越界。');
    check(Number.isInteger(limit) && limit >= 1 && limit <= MAX_PAGE_LIMIT,
      'BAD_INPUT', '分页大小越界。');
    return { cursor, limit };
  }

  // 本模块写准入：显式 ready + 认可的结构版本 + 存在的 issueEpoch；
  // 且既有施工安排必须 ready，不能借新模块绕过 A/B 停写。
  function assertIssueWritable(project) {
    check(project, 'NO_ACCESS', '项目不可用。');
    if (project.status !== 'active' || !(deps.projectScope ? deps.projectScope(project) : project.scope === 'identity-test')) {
      throw new AppError('NO_ACCESS', '项目不可用。');
    }
    if (project.issueWriteMode === 'maintenance' || project.issueWriteMode === 'stopped') {
      throw new AppError('ISSUE_NOT_WRITABLE', '问题模块已停止写入，暂不能提交。');
    }
    if (project.issueWriteMode !== 'ready') {
      throw new AppError('ISSUE_NOT_READY', '问题模块写入尚未就绪（缺少明确的 ready 状态），已停止。');
    }
    if (project.issueSchemaVersion !== ISSUE_SCHEMA_VERSION) {
      throw new AppError('ISSUE_NOT_READY', '问题模块结构版本缺失或未认可，已停止。');
    }
    if (!Number.isInteger(project.issueEpoch) || project.issueEpoch < 0) {
      throw new AppError('ISSUE_NOT_READY', '问题模块并发版本缺失，请联系管理员完成就绪配置。');
    }
    if (project.scheduleWriteMode !== 'ready') {
      throw new AppError('ISSUE_NOT_WRITABLE', '项目施工安排处于维护状态，问题模块暂不能写入。');
    }
  }
  function writableState(project) {
    try { assertIssueWritable(project); return { allowed: true, reason: '' }; }
    catch (error) { return { allowed: false, reason: error.message || '问题模块暂不可写。' }; }
  }

  function activeRoles(member) {
    return member && member.status === 'active' && Array.isArray(member.roles) ? member.roles : [];
  }
  function reportRole(member) {
    const roles = activeRoles(member);
    for (const role of REPORT_ROLE_ORDER) if (roles.includes(role)) return role;
    return '';
  }
  function reviewRole(member) { return activeRoles(member).includes('管家') ? '管家' : ''; }
  function managerTasksEnabled() {
    return mediaConfig?.rectificationProjectId == null &&
      mediaConfig?.rectificationTrial == null && mediaConfig?.originalReportTrial == null;
  }
  function confirmRole(member, project, userId) {
    return activeRoles(member).includes('主业主') && project.primaryOwnerUserId === userId
      ? '主业主' : '';
  }

  function trialFor(projectId) {
    return trialEnabledFor(mediaConfig, projectId) ? mediaConfig.rectificationTrial : null;
  }

  function originalTrialFor(projectId) {
    const trial = mediaConfig?.originalReportTrial;
    return trial?.projectId === projectId ? trial : null;
  }

  async function originalTrialRecord(project, trial, source) {
    if (!originalReportTrialProjectReady(project, { ...trial, issueEpoch: trial.issueEpoch + 1 })) return null;
    const receipt = await get('issue_receipts', receiptKey(trial.projectId, trial.workerUserId,
      trial.reportRequestId), source);
    if (!receipt || receipt.originalReportTrial !== true || receipt.projectId !== trial.projectId ||
      receipt.ownerUserId !== trial.workerUserId || receipt.requestId !== trial.reportRequestId ||
      receipt.action !== 'reportIssue' || receipt.trialIssueEpoch !== trial.issueEpoch ||
      receipt.trialScheduleEpoch !== trial.scheduleEpoch || !receipt.result?.issueId) return null;
    const issue = await get('issues', receipt.result.issueId, source);
    if (!issue || issue.projectId !== trial.projectId || issue.reporterUserId !== trial.workerUserId ||
      issue.reporterRole !== '师傅' || receipt.result.version !== 1 ||
      receipt.result.status !== STATUS.CHECKING || receipt.result.mediaCount !== 1 ||
      issue.status !== STATUS.CHECKING || issue.version !== 1 || (issue.currentRound || 0) !== 0 ||
      issue.title !== trial.title || issue.location !== trial.location || issue.description !== trial.description ||
      issue.originalMedia?.length !== 1) return null;
    return { issue, receipt };
  }

  function assertOriginalTrialWorker(project, member, trial, actor) {
    check(originalReportTrialProjectReady(project, trial), 'ISSUE_NOT_WRITABLE', '试件项目当前不可写。');
    check(actor.user._id === trial.workerUserId && activeRoles(member).includes('师傅'),
      'NO_ACCESS', '当前微信账号不是指定师傅。');
  }

  async function assertWriteScope({ project, member }, event, actor, action, tx) {
    if (deps.explanationTrial) {
      // Only the standalone entry supplies this transaction-bound admission function.
      check(project._id === deps.explanationTrial.projectId && project.status === 'active' &&
        project.scope === 'identity-test' && project.issueWriteMode === 'ready' &&
        project.issueSchemaVersion === 1 && project.scheduleWriteMode === 'maintenance' &&
        project.scheduleSchemaVersion === 1 && project.scheduleEpoch === 5 &&
        ['reportIssue', 'reviewIssue', 'confirmIssueExplanation'].includes(action),
        'ISSUE_NOT_WRITABLE', '说明复查试件不在可提交状态。');
      await deps.explanationTrial.verify(tx, event, actor, action);
      return;
    }
    const originalTrial = originalTrialFor(event.projectId);
    if (originalTrial) {
      assertOriginalTrialWorker(project, member, originalTrial, actor);
      if (action === 'reportIssue') {
        check(event.requestId === originalTrial.reportRequestId &&
          ['title', 'location', 'description'].every(key => event[key] === originalTrial[key]) &&
          event.media?.length === 1, 'BAD_INPUT', '试件登记内容、编号或照片数量不符。');
        return;
      }
      check(action === 'prepareIssueMediaUpload' && event.mode === 'issueReport' &&
        event.requestId === originalTrial.reportRequestId &&
        event.submissionRequestId === originalTrial.reportRequestId &&
        event.clientKey === originalTrial.clientKey && originalReportTrialDeclarationMatches(event.declared),
      'BAD_INPUT', '试件仅接受指定编号的一张现场 JPEG 照片。');
      return;
    }
    const trial = trialFor(event.projectId);
    if (trial === null) {
      assertIssueWritable(project);
      return;
    }
    check(trialProjectReady(project, trial), 'ISSUE_NOT_WRITABLE', '试件的施工维护或问题写入状态已变化。');
    const worker = actor.user._id === trial.workerUserId && activeRoles(member).includes('师傅');
    if (action === 'reportIssue') {
      check(worker && event.requestId === trial.reportRequestId,
        'NO_ACCESS', '本次只接受指定师傅使用指定编号登记试件。');
      check(shortText(project.primaryOwnerUserId, 100), 'ISSUE_STATE_CONFLICT', '试件缺少当前主业主。');
      return;
    }
    const { receipt, issue } = await readTrialReport(get, event.projectId, trial, tx);
    check(issue && issue._id === event.issueId, 'NO_ACCESS', '本次只允许处理已登记的试件。');
    if (trial.sameIssuePhotos) check(project.issueEpoch === trial.issueEpoch + issue.version &&
      project.primaryOwnerUserId === receipt.trialPrimaryOwnerUserId, 'ISSUE_STATE_CONFLICT', '试件代次或主业主已变化。');
    const round = issue.currentRound || 0;
    const current = (version, status) => issue.version === version && issue.status === status;
    let allowed = false;
    switch (action) {
      case 'reviewIssue':
        allowed = round === 0 && current(1, STATUS.CHECKING) && event.outcome === 'need_fix';
        break;
      case 'assignRectification':
        allowed = round === 0 && current(2, STATUS.CHECKING) && event.workerUserId === trial.workerUserId;
        break;
      case 'prepareIssueMediaUpload':
        allowed = worker && receipt.ownerOpenid === actor.user.openid &&
          round === 1 && current(3, STATUS.RECTIFYING) && event.round === 1 &&
          event.declared?.mediaType === 'image' && event.declared.source === 'camera';
        break;
      case 'submitRectification':
        allowed = worker && receipt.ownerOpenid === actor.user.openid &&
          round === 1 && current(3, STATUS.RECTIFYING) &&
          (event.round === undefined || event.round === 1);
        break;
      case 'decideRectification':
        allowed = round === 1 && current(4, STATUS.AWAITING_OWNER) &&
          (event.round === undefined || event.round === 1) && event.decision === 'accept' &&
          receipt.trialPrimaryOwnerUserId === actor.user._id;
        break;
    }
    check(allowed, 'ISSUE_STATE_CONFLICT', '该操作超出试件当前步骤允许的范围。');
  }

  function publicIssue(issue) {
    return {
      id: issue._id, projectId: issue.projectId, status: issue.status,
      statusText: STATUS_TEXT[issue.status] || issue.status, version: issue.version,
      title: issue.title, location: issue.location, description: issue.description,
      ...(stageChoices.includes(issue.stage) ? { stage: issue.stage } : {}),
      reporterLabel: safeLabel(issue.reporterLabel || issue.reporterUserId),
      reporterRole: issue.reporterRole,
      reviewOutcome: issue.reviewOutcome || null,
      explanation: issue.explanation ? { note: issue.explanation.note,
        basis: issue.explanation.basis, version: issue.explanation.version } : null,
      needFix: issue.reviewOutcome === 'need_fix' ||
        (Number.isInteger(issue.currentRound) && issue.currentRound >= 1 &&
          issue.reviewOutcome !== 'rectification_accepted'),
      needFixNotice: issue.reviewOutcome === 'need_fix' ||
        (Number.isInteger(issue.currentRound) && issue.currentRound >= 1 &&
          issue.reviewOutcome !== 'rectification_accepted') ? NEED_FIX_NOTICE : '',
      currentRound: Number.isInteger(issue.currentRound) ? issue.currentRound : 0,
      createdAt: issue.createdAt, updatedAt: issue.updatedAt
    };
  }
  function publicFacts(facts) {
    const out = {};
    if (!facts || typeof facts !== 'object') return out;
    for (const key of HISTORY_FACT_KEYS) {
      if (typeof facts[key] === 'string' && facts[key]) out[key] = facts[key];
    }
    return out;
  }
  function publicHistory(row) {
    return { id: row._id, version: row.version, action: row.action,
      actorLabel: safeLabel(row.actorLabel || row.actorUserId), actorRole: row.actorRole,
      note: row.note, beforeStatus: row.beforeStatus, afterStatus: row.afterStatus,
      // R2：结构化事实（结论/说明/文字依据/异议原因等）按版本不可变保存后受控投影。
      facts: publicFacts(row.facts), createdAt: row.createdAt };
  }

  // ===== 只读动作：任何模块停写状态下仍可达，但必须保有当前项目访问权 =====

  async function getContext(event, actor, trustedWindow = false) {
    const { project, member } = await projectAccess(event.projectId, actor);
    const roles = activeRoles(member);
    const canReport = !!reportRole(member);
    const canReview = !!reviewRole(member);
    const canConfirm = !!confirmRole(member, project, actor.user._id);
    const context = {
      project: { id: project._id, name: project.name, ...(project.status === 'completed' ? { status: 'completed' } : {}) },
      ...(!trustedWindow && !deps.explanationTrial && !deps.demolitionTrialContext && mediaConfig?.demolitionTrial == null &&
        mediaConfig?.rectificationProjectId == null && mediaConfig?.rectificationTrial == null && mediaConfig?.originalReportTrial == null
        ? { canViewMaterials: true, canViewDesigns: true, ...(project.status === 'completed' ? { canViewWarranty: true } : {}),
          canViewExtras: actor.isAdmin || roles.some(role => ['负责人', '管家', '家庭成员', '设计师'].includes(role)) || canConfirm,
          canViewExtraSchedule: roles.includes('师傅') } : {}),
      // 完整内部编号仅用于本机专用草稿槽位的作用域隔离，不进入任何页面展示或列表。
      actorUserId: actor.user._id,
      accountLabel: safeLabel(actor.user._id),
      roles, isAdmin: !!actor.isAdmin,
      actions: { report: canReport, review: canReview, confirm: canConfirm },
      ...(managerTasksEnabled() && !deps.explanationTrial && !trustedWindow ? { stageChoices } : {}),
      canViewOwnerTasks: canConfirm && !mediaConfig?.rectificationTrial && !mediaConfig?.originalReportTrial,
      canViewManagerTasks: canReview && managerTasksEnabled(),
      canViewDemolition: member?.status === 'active' && managerTasksEnabled() && !deps.explanationTrial && !trustedWindow &&
        ['ready','maintenance'].includes(project.stageAcceptanceWriteMode),
      originalMediaEnabled: canReport && mediaConfig?.enabled === true &&
        mediaConfig.rectificationProjectId == null && mediaConfig.rectificationTrial == null,
      writable: writableState(project),
      schemaVersion: ISSUE_SCHEMA_VERSION,
      statusLabels: STATUS_TEXT,
      needFixNotice: NEED_FIX_NOTICE
    };
    if (context.canViewDemolition && !deps.demolitionTrialContext && event.issueId === undefined) {
      const { stageEntry } = require('./stage-service');
      context.demolitionEntry = stageEntry(project, member, actor.user._id, context.writable.allowed);
      if (!mediaConfig?.demolitionTrial) {
        context.waterproofEntry = stageEntry(project, member, actor.user._id, context.writable.allowed, '防水与闭水试验');
        context.utilitiesEntry = stageEntry(project, member, actor.user._id, context.writable.allowed, '水电隐蔽工程');
        context.tilingEntry = stageEntry(project, member, actor.user._id, context.writable.allowed, '泥瓦铺贴');
        context.carpentryEntry = stageEntry(project, member, actor.user._id, context.writable.allowed, '木工施工');
        context.paintingEntry = stageEntry(project, member, actor.user._id, context.writable.allowed, '油漆施工');
        context.groutingEntry = stageEntry(project, member, actor.user._id, context.writable.allowed, '美缝');
        context.installationEntry = stageEntry(project, member, actor.user._id, context.writable.allowed, '安装与收口');
        context.cleaningEntry = stageEntry(project, member, actor.user._id, context.writable.allowed, '保洁');
        context.completionEntry = stageEntry(project, member, actor.user._id, context.writable.allowed, '竣工验收与交付');
      }
      context.masonryEntry = stageEntry(project, member, actor.user._id, context.writable.allowed, '砌墙');
    }
    const originalTrial = originalTrialFor(event.projectId);
    if (originalTrial) {
      const worker = actor.user._id === originalTrial.workerUserId && roles.includes('师傅');
      const report = trustedWindow && worker && event.issueId === undefined &&
        originalReportTrialProjectReady(project, originalTrial) &&
        !await get('issue_receipts', receiptKey(event.projectId, actor.user._id, originalTrial.reportRequestId));
      context.originalReportTrial = true;
      context.roles = [worker ? '师傅' : '管家'];
      context.actions = { report, review: false, confirm: false };
      context.writable = report ? { allowed: true, reason: '' } : { allowed: false, reason: '本次试件仅可查看。' };
      context.originalMediaEnabled = report;
      if (report) {
        context.trialReportRequestId = originalTrial.reportRequestId;
        context.originalReportClientKey = originalTrial.clientKey;
        context.originalReportForm = { title: originalTrial.title, location: originalTrial.location,
          description: originalTrial.description };
      }
      if (event.issueId !== undefined) {
        const record = await originalTrialRecord(project, originalTrial);
        check(record?.issue._id === event.issueId, 'NO_ACCESS', '本次只允许查看指定试件。');
      }
      return context;
    }
    const trial = trialFor(event.projectId);
    if (trial === null) return context;
    context.trialOnly = true;
    context.writable = { allowed: false, reason: '此处只允许处理指定试件。' };
    context.actions.report = false;
    if (!trustedWindow || !trialProjectReady(project, trial)) return context;
    const { receipt, issue } = await readTrialReport(get, event.projectId, trial);
    const worker = actor.user._id === trial.workerUserId && roles.includes('师傅');
    if (event.issueId === undefined && worker && !receipt && shortText(project.primaryOwnerUserId, 100)) {
      context.actions.report = true;
      context.trialReportRequestId = trial.reportRequestId;
    } else if (issue && issue._id === event.issueId) {
      const checking = canReview && issue.status === STATUS.CHECKING &&
        (issue.version === 1 || issue.version === 2);
      const submitting = worker && receipt.ownerOpenid === actor.user.openid &&
        issue.version === 3 && issue.status === STATUS.RECTIFYING;
      const deciding = canConfirm && receipt.trialPrimaryOwnerUserId === actor.user._id &&
        issue.version === 4 && issue.status === STATUS.AWAITING_OWNER;
      if (checking || submitting || deciding) context.writable = { allowed: true, reason: '' };
      if (checking && issue.version === 2) context.trialWorkerUserId = trial.workerUserId;
    }
    if (context.actions.report) context.writable = { allowed: true, reason: '' };
    return context;
  }

  async function list(event, actor, scopedIssue) {
    const { project } = await projectAccess(event.projectId, actor);
    const { cursor, limit } = paging(event);
    if (scopedIssue !== undefined) {
      const issues = cursor === 0 && scopedIssue ? [publicIssue(scopedIssue)] : [];
      return { issues, pagination: { hasMore: false, nextCursor: cursor + issues.length, limit } };
    }
    const originalTrial = originalTrialFor(event.projectId);
    if (originalTrial) {
      const record = await originalTrialRecord(project, originalTrial);
      const issues = cursor === 0 && record ? [publicIssue(record.issue)] : [];
      return { issues, pagination: { hasMore: false, nextCursor: cursor + issues.length, limit } };
    }
    const rows = await findPage('issues', { projectId: event.projectId }, {
      orderBy: [{ field: 'createdAt', direction: 'desc' }, { field: '_id', direction: 'desc' }],
      skip: cursor, limit: limit + 1
    });
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    return { issues: page.map(publicIssue),
      pagination: { hasMore, nextCursor: cursor + page.length, limit } };
  }

  function taskPageRange(beforeId) {
    check(beforeId === undefined || (typeof beforeId === 'string' &&
      beforeId.length > 0 && beforeId.length <= 160), 'BAD_INPUT', '待办分页位置不合法。');
    return beforeId === undefined ? {} : { _id: lessThan(beforeId) };
  }
  async function listManagerTasks(event, actor) {
    check(managerTasksEnabled(), 'ENTRY_DISABLED', '当前试件未开放管家待办。');
    const projectId = event.projectId;
    async function verifyManager() {
      const { member } = await projectAccess(projectId, actor);
      check(reviewRole(member), 'NOT_ISSUE_MANAGER', '当前账号不是本项目在册管家。');
    }
    await verifyManager();
    const scope = { projectId, ...taskPageRange(event.beforeId) };
    const limit = 10;
    const rows = await findPage('issues', anyOf([
      { ...scope, status: STATUS.CHECKING },
      { ...scope, status: STATUS.RECTIFYING, reviewOutcome: 'rectification_returned' }
    ]), { orderBy: [{ field: '_id', direction: 'desc' }], limit: limit + 1 });
    const tasks = await Promise.all(rows.slice(0, limit).map(async issue => {
      const task = { id: issue._id, title: issue.title, location: issue.location };
      if (issue.status === STATUS.CHECKING) {
        check(!issue.currentRound && (!issue.reviewOutcome || ['rejected', 'need_fix'].includes(issue.reviewOutcome)),
          'ISSUE_STATE_CONFLICT', '问题检查资料已变化，请重新读取待办。');
        if (issue.reviewOutcome === 'need_fix') return { ...task, kind: 'assign' };
        return { ...task, kind: 'review', isRecheck: issue.reviewOutcome === 'rejected' };
      }
      const row = await currentRectification(null, issue);
      check(row.projectId === projectId && row.round === issue.currentRound && row.status === 'returned',
        'ISSUE_STATE_CONFLICT', '整改轮次已变化，请重新读取待办。');
      return { ...task, kind: 'reassign', round: row.round };
    }));
    await verifyManager();
    return { projectId, actorUserId: actor.user._id, tasks,
      nextBeforeId: rows.length > limit ? rows[limit - 1]._id : null };
  }

  async function listOwnerTasks(event, actor, scopedIssue) {
    const scoped = mediaConfig?.rectificationTrial?.sameIssuePhotos === true && scopedIssue !== undefined;
    check(scoped || (!mediaConfig?.rectificationTrial && !mediaConfig?.originalReportTrial),
      'ENTRY_DISABLED', '本次试件未开放主业主待办。');
    const projectId = event.projectId;
    async function verifyOwner() {
      const { project, member } = await projectAccess(projectId, actor);
      check(confirmRole(member, project, actor.user._id), 'NOT_CURRENT_PRIMARY_OWNER',
        '当前账号不是本项目现任主业主。');
    }
    await verifyOwner();
    const limit = 10;
    if (scoped && !scopedIssue) return { projectId, actorUserId: actor.user._id, tasks: [], nextBeforeId: null };
    check(!scoped || event.beforeId === undefined, 'BAD_INPUT', '单题待办没有下一页。');
    const rows = await findPage('issues', { projectId, status: STATUS.AWAITING_OWNER,
      ...(scoped ? { _id: scopedIssue._id } : taskPageRange(event.beforeId)) },
      { orderBy: [{ field: '_id', direction: 'desc' }], limit: limit + 1 });
    const tasks = await Promise.all(rows.slice(0, limit).map(async issue => {
      const task = { id: issue._id, title: issue.title, location: issue.location };
      if (issue.explanation && issue.explanation.version === issue.version) {
        return { ...task, kind: 'explanation' };
      }
      const row = await currentRectification(null, issue);
      check(row.projectId === projectId && row.round === issue.currentRound &&
        row.status === 'submitted' && row.submission && row.submission.version === issue.version,
        'ISSUE_STATE_CONFLICT', '当前轮整改资料已变化，请重新读取待办。');
      return { ...task, kind: 'rectification', round: issue.currentRound };
    }));
    await verifyOwner();
    return { projectId, actorUserId: actor.user._id, tasks,
      nextBeforeId: rows.length > limit ? rows[limit - 1]._id : null };
  }
  async function listMyRectifications(event, actor, includeRound = false) {
    const { member } = await projectAccess(event.projectId, actor);
    check(activeRoles(member).includes('师傅'), 'NOT_RECTIFICATION_WORKER', '当前账号不是本项目在册师傅。');
    const limit = 10;
    const rows = await findPage('issue_rectifications', {
      projectId: event.projectId, workerUserId: actor.user._id, status: 'assigned',
      ...taskPageRange(event.beforeId)
    }, { orderBy: [{ field: '_id', direction: 'desc' }], limit: limit + 1 });
    const matches = await Promise.all(rows.slice(0, limit).map(async row => {
      if (!row.issueId || row.projectId !== event.projectId || row.workerUserId !== actor.user._id ||
          row.status !== 'assigned' || row._id !== `${row.issueId}:r${row.round}`) return null;
      const issue = await get('issues', row.issueId);
      if (!issue || issue.projectId !== event.projectId || issue.status !== STATUS.RECTIFYING ||
          issue.currentRound !== row.round) return null;
      return { id: issue._id, title: issue.title, location: issue.location,
        requirements: row.requirements, dueAt: row.dueAt, ...(includeRound ? { round: row.round } : {}) };
    }));
    const live = await projectAccess(event.projectId, actor);
    check(activeRoles(live.member).includes('师傅'), 'NOT_RECTIFICATION_WORKER', '当前账号不是本项目在册师傅。');
    return { projectId: event.projectId, actorUserId: actor.user._id, tasks: matches.filter(Boolean),
      nextBeforeId: rows.length > limit ? rows[limit - 1]._id : null };
  }

  async function listRoleHomeTasks(event, actor) {
    const { projectId, kind } = event;
    check(['manager', 'worker'].includes(kind), 'BAD_INPUT', '岗位待办分类无效。');
    const manager = kind === 'manager';
    async function eligibleProject() {
      try {
        const { project, member } = await projectAccess(projectId, actor);
        return project.status === 'active' && (manager ? reviewRole(member) : activeRoles(member).includes('师傅')) ? project : null;
      } catch (error) {
        if (error.code !== 'NO_ACCESS') throw error;
        return null;
      }
    }
    const base = { projectId, actorUserId: actor.user._id, kind, eligible: false, tasks: [], nextBeforeId: null };
    if (!await eligibleProject()) return base;
    // 临时停写期间仍可查原事项和游标。详情读回最新可写状态，写入另由原准入规则核验。
    let result;
    try {
      result = manager ? await listManagerTasks(event, actor) : await listMyRectifications(event, actor, true);
    } catch (error) {
      if (!['NO_ACCESS', 'NOT_ISSUE_MANAGER', 'NOT_RECTIFICATION_WORKER'].includes(error.code) || await eligibleProject()) throw error;
      return base;
    }
    const current = await eligibleProject();
    if (!current) return base;
    return { ...base, eligible: true, projectName: current.name,
      tasks: result.tasks, nextBeforeId: result.nextBeforeId };
  }

  async function getDetail(event, actor) {
    const { project } = await projectAccess(event.projectId, actor);
    check(shortText(event.issueId, 160), 'BAD_INPUT', '问题编号缺失或不合法。');
    const originalTrial = originalTrialFor(event.projectId);
    const issue = originalTrial ? (await originalTrialRecord(project, originalTrial))?.issue
      : await get('issues', event.issueId);
    check(!originalTrial || issue?._id === event.issueId, 'NO_ACCESS', '本次只允许查看指定试件。');
    check(issue && issue.projectId === event.projectId, 'NO_ACCESS', '找不到该项目下的问题。');
    const { cursor, limit } = paging(event);
    const rows = await findPage('issue_history', { issueId: issue._id,
      ...(originalTrial ? { projectId: event.projectId, version: 1, action: 'reportIssue' } : {}) }, {
      orderBy: [{ field: 'version', direction: 'asc' }], skip: cursor, limit: limit + 1
    });
    const hasMore = rows.length > limit;
    const page = rows.slice(0, limit);
    const visibleIssue = publicIssue(issue);
    visibleIssue.originalMedia = (issue.originalMedia || []).map(media => ({
      id: media.id, mediaType: media.mediaType, capturedAt: media.capturedAt,
      source: media.source, durationSeconds: media.durationSeconds, watermarkText: media.watermarkText
    }));
    const rounds = originalTrial ? { rectifications: [], rectificationBeforeRound: null }
      : event.paginateRectifications === true
      ? await rectificationPage(issue, actor, visibleIssue.currentRound + 1)
      : { rectifications: (await find('issue_rectifications', { issueId: issue._id }))
        .sort((a, b) => a.round - b.round).map(row => rectificationForActor(row, actor)) };
    return { issue: visibleIssue, history: page.map(publicHistory), ...rounds,
      pagination: { hasMore, nextCursor: cursor + page.length, limit } };
  }

  function rectificationForActor(row, actor) {
    // 只读本人责任标志：按当前账号与当前轮责任人判断，页面据此显示提交入口；
    // 不回显责任人编号，非责任人只见 false，写操作仍由提交服务在事务内复核。
    return { ...publicRectification(row), mine: row.workerUserId === actor.user._id };
  }

  async function rectificationPage(issue, actor, beforeRound) {
    const rows = beforeRound > 1
      ? await findPage('issue_rectifications', { issueId: issue._id, round: lessThan(beforeRound) }, {
        orderBy: [{ field: 'round', direction: 'desc' }], limit: RECTIFICATION_PAGE_LIMIT + 1
      }) : [];
    const page = rows.slice(0, RECTIFICATION_PAGE_LIMIT).reverse();
    return { rectifications: page.map(row => rectificationForActor(row, actor)),
      rectificationBeforeRound: rows.length > RECTIFICATION_PAGE_LIMIT ? page[0].round : null };
  }

  async function listRectifications(event, actor) {
    await projectAccess(event.projectId, actor);
    check(shortText(event.issueId, 160) && Number.isSafeInteger(event.beforeRound) &&
      event.beforeRound > 1, 'BAD_INPUT', '问题编号或整改历史位置不合法。');
    const issue = await get('issues', event.issueId);
    check(issue && issue.projectId === event.projectId, 'NO_ACCESS', '找不到该项目下的问题。');
    check(event.beforeRound <= issue.currentRound, 'BAD_INPUT', '整改历史位置不合法。');
    return { issueId: issue._id, projectId: issue.projectId,
      ...await rectificationPage(issue, actor, event.beforeRound) };
  }

  // 本人指定 requestId 的只读结果核对；查无结果不证明旧请求没有提交。
  async function requestResult(event, actor) {
    const { project } = await projectAccess(event.projectId, actor);
    const requestId = requestIdOf(event);
    const originalTrial = originalTrialFor(event.projectId);
    const receipt = originalTrial ? (await originalTrialRecord(project, originalTrial))?.receipt
      : await get('issue_receipts', receiptKey(event.projectId, actor.user._id, requestId));
    if (!receipt) {
      return { found: false, readOnly: true, requestId,
        note: '查无结果不证明旧请求没有提交；请保持原编号与原内容，稍后主动核对或同号提交。' };
    }
    check(receipt.ownerUserId === actor.user._id && receipt.ownerOpenid === actor.user.openid,
      'RECEIPT_OWNER_MISMATCH', '该提交编号属于其他账号。');
    return { found: true, readOnly: true, requestId,
      action: receipt.action, result: receipt.result };
  }

  // ===== 写动作：事务内复核权限/当前主业主/停写/版本 + 幂等回执 + 原子历史 =====

  function canonicalPayload(action, event, body) {
    const payload = { action, projectId: event.projectId };
    if (action === 'reportIssue') {
      payload.title = body.title; payload.location = body.location;
      payload.description = body.description;
      if (body.stage) payload.stage = body.stage;
      if (body.media.length) payload.media = body.media;
    } else if (action === 'reviewIssue') {
      payload.issueId = event.issueId; payload.expectedVersion = event.expectedVersion;
      payload.outcome = body.outcome; payload.note = body.note; payload.basis = body.basis;
    } else if (action === 'assignRectification') {
      payload.issueId = event.issueId; payload.expectedVersion = event.expectedVersion;
      payload.requirements = body.requirements; payload.dueAt = body.dueAt;
      payload.workerUserId = body.workerUserId;
    } else if (action === 'submitRectification') {
      payload.issueId = event.issueId; payload.expectedVersion = event.expectedVersion;
      payload.note = body.note; payload.media = body.media;
    } else if (action === 'decideRectification') {
      payload.issueId = event.issueId; payload.expectedVersion = event.expectedVersion;
      payload.decision = body.decision; payload.reason = body.reason;
    } else {
      payload.issueId = event.issueId; payload.expectedVersion = event.expectedVersion;
      payload.decision = body.decision; payload.reason = body.reason;
    }
    return payload;
  }

  // 每个写动作共用的事务骨架：回执在事务内读取与写入；命中只读恢复不新增历史。
  async function writeWithReceipt({ event, actor, action, body, roleOf, perform }) {
    const requestId = requestIdOf(event);
    const payload = canonicalPayload(action, event, body);
    const digest = hash(JSON.stringify(payload));
    const key = receiptKey(event.projectId, actor.user._id, requestId);
    // 事务外快速失败只做访问权与输入；不在这里判定写准入，保证 maintenance 下回执恢复仍可达。
    await projectAccess(event.projectId, actor);
    return transaction(async tx => {
      // 事务内重新核对当前项目访问权（含成员移出）与停写状态。
      const live = await projectAccess(event.projectId, actor, tx);
      const existing = await get('issue_receipts', key, tx);
      const trial = trialFor(event.projectId);
      const originalTrial = originalTrialFor(event.projectId);
      if (existing) {
        check(existing.ownerUserId === actor.user._id && existing.ownerOpenid === actor.user.openid,
          'RECEIPT_OWNER_MISMATCH', '该提交编号属于其他微信账号，不能恢复。');
        check(existing.projectId === event.projectId && existing.action === action &&
          existing.payloadHash === digest, 'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD',
        '同一提交编号已用于不同动作、目标或内容，请新建一笔。');
        if (trial !== null && action === 'reportIssue') {
          check(event.requestId === trial.reportRequestId && existing.rectificationTrial === true &&
            existing.trialScheduleEpoch === trial.scheduleEpoch,
          'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD', '原登记回执不属于本次试件。');
        }
        if (originalTrial) {
          const record = await originalTrialRecord(live.project, originalTrial, tx);
          check(record?.receipt._id === key && action === 'reportIssue' &&
            activeRoles(live.member).includes('师傅'),
          'REQUEST_ID_REUSED_DIFFERENT_PAYLOAD', '原登记回执不属于本次试件。');
        }
        return { ...existing.result, recovered: true, readOnly: true };
      }
      await assertWriteScope(live, event, actor, action, tx);
      const role = roleOf(live.member, live.project);
      check(role, 'NO_ACCESS', '当前微信账号不是本项目对应业务的在册角色，不能执行此操作。');
      const outcome = await perform(tx, live.project, role);
      // 递增 issueEpoch：业务写与成员/主业主/停写变更都落在同一 projects 文档，
      // 真实 CloudBase 事务下形成文档写冲突；本地 MemoryDb 仅能验证事务内复核，另注明局限。
      await update('projects', event.projectId,
        { issueEpoch: live.project.issueEpoch + 1 }, tx);
      await add('issue_receipts', {
        _id: key, requestId, projectId: event.projectId, action,
        ownerUserId: actor.user._id, ownerOpenid: actor.user.openid,
        payloadHash: digest, payload, result: outcome.result, createdAt: at(),
        ...(action === 'reportIssue' && trial !== null ? { rectificationTrial: true,
          trialScheduleEpoch: trial.scheduleEpoch, trialPrimaryOwnerUserId: live.project.primaryOwnerUserId } : {}),
        ...(originalTrial ? { originalReportTrial: true, trialScheduleEpoch: originalTrial.scheduleEpoch,
          trialIssueEpoch: originalTrial.issueEpoch } : {}),
        ...(originalTrial?.sameIssuePhotos ? { sameIssuePhotos: true,
          trialPrimaryOwnerUserId: live.project.primaryOwnerUserId } : {})
      }, tx);
      await audit(tx, actor.user, role, action, event.projectId, actor.user._id,
        outcome.before || null, outcome.after || null);
      return { ...outcome.result, recovered: false, readOnly: false };
    });
  }

  // facts 是该版本当时提交的结构化事实（不可变追加）；确认/退回/再次说明都不覆盖旧版。
  async function appendHistory(tx, issueId, projectId, version, action, actor, role,
    note, beforeStatus, afterStatus, facts) {
    await add('issue_history', {
      _id: nextId('ih'), issueId, projectId, version, action,
      actorUserId: actor.user._id, actorRole: role, actorLabel: safeLabel(actor.user._id),
      note, beforeStatus, afterStatus, facts: publicFacts(facts), createdAt: at()
    }, tx);
  }

  async function report(event, actor) {
    const originalTrial = originalTrialFor(event.projectId);
    const classification = event.stage === undefined ? {} : { stage: event.stage };
    if (event.stage !== undefined) {
      check(managerTasksEnabled() && !deps.explanationTrial && stageChoices.includes(event.stage),
        'BAD_INPUT', '请选择有效的关联阶段。');
    }
    const inputMedia = event.media === undefined ? [] : event.media;
    check(Array.isArray(inputMedia) && inputMedia.length <= RECTIFY_MEDIA.MAX_PHOTOS,
      'BAD_INPUT', '登记最多可附 9 张照片或 1 段视频。');
    if (inputMedia.length) assertOriginalMediaWindow();
    const body = { title: text(event.title, 'title'), location: text(event.location, 'location'),
      description: text(event.description, 'description'), ...classification,
      media: inputMedia.map(item => ({ uploadId: item?.uploadId, fileID: item?.fileID })) };
    return writeWithReceipt({
      event, actor, action: 'reportIssue', body,
      roleOf: member => trialFor(event.projectId) === null && !originalTrial ? reportRole(member)
        : (activeRoles(member).includes('师傅') ? '师傅' : ''),
      perform: async (tx, project, role) => {
        const issueId = nextId('is');
        const createdAt = at();
        const originalMedia = [];
        const seen = new Set();
        for (const item of body.media) {
          check(shortText(item.uploadId, 160) && shortText(item.fileID, 300),
            'BAD_INPUT', '影像确认信息缺失。');
          check(!seen.has(item.uploadId), 'MEDIA_DUPLICATE', '同一影像不能重复提交。');
          seen.add(item.uploadId);
          const asset = await get('media_assets', item.uploadId, tx);
          check(asset && asset.mode === 'issueReport' && asset.status === 'confirmed' &&
            asset.fileID === item.fileID && asset.finalization?.state === 'confirmed' &&
            shortText(asset.finalFileID, 300) && asset.projectId === event.projectId &&
            asset.ownerUserId === actor.user._id && asset.ownerOpenid === actor.user.openid &&
            asset.submissionRequestId === event.requestId && !asset.recordId,
          'MEDIA_NOT_CONFIRMED', '影像尚未完成服务端确认或归属不符。');
          check(!originalTrial || originalReportTrialAssetMatches(asset, originalTrial, actor.user.openid),
            'MEDIA_NOT_CONFIRMED', '影像不属于本次试件。');
          const duration = confirmedVideoDuration(asset);
          check(asset.mediaType === 'image' || (asset.mediaType === 'video' &&
            body.media.length === 1 && duration > 0 && duration <= RECTIFY_MEDIA.MAX_VIDEO_SECONDS),
          'BAD_INPUT', '登记须附照片或单段不超过 60 秒的视频。');
          originalMedia.push(boundMedia(asset));
        }
        for (const item of originalMedia) {
          await update('media_assets', item.id, { recordId: issueId, boundAt: createdAt }, tx);
        }
        await add('issues', {
          _id: issueId, projectId: event.projectId, status: STATUS.CHECKING, version: 1,
          title: body.title, location: body.location, description: body.description,
          ...classification,
          reporterUserId: actor.user._id, reporterRole: role,
          reporterLabel: safeLabel(actor.user._id),
          reviewOutcome: null, explanation: null,
          ...(originalMedia.length ? { originalMedia } : {}),
          createdAt, updatedAt: createdAt
        }, tx);
        await appendHistory(tx, issueId, event.projectId, 1, 'reportIssue', actor, role,
          `登记问题：${body.title}`, null, STATUS.CHECKING,
          { title: body.title, location: body.location, description: body.description,
            ...classification,
            ...(originalMedia.length ? { mediaCount: String(originalMedia.length) } : {}) });
        const result = { issueId, version: 1, status: STATUS.CHECKING, ...classification,
          ...(originalMedia.length ? { mediaCount: originalMedia.length } : {}) };
        return { result, before: null,
          after: { issueId, version: 1, status: STATUS.CHECKING, ...classification } };
      }
    });
  }

  async function classifyStage(event, actor) {
    check(managerTasksEnabled() && !deps.explanationTrial, 'ENTRY_DISABLED', '本窗口没有开放阶段核对。');
    check(shortText(event.issueId, 160) && Number.isSafeInteger(event.expectedVersion) &&
      event.expectedVersion > 0 && stageChoices.includes(event.stage), 'BAD_INPUT', '请选择要核对的问题和有效阶段。');
    return transaction(async tx => {
      const { project, member } = await projectAccess(event.projectId, actor, tx);
      check(reviewRole(member) && actor.user._id === event.expectedActor, 'NO_ACCESS', '仅当前项目管家可核对问题阶段。');
      const issue = await get('issues', event.issueId, tx);
      check(issue && issue.projectId === event.projectId, 'NO_ACCESS', '找不到该项目的问题。');
      const result = { projectId: event.projectId, issueId: issue._id, stage: event.stage, version: issue.version };
      if (issue.stage === event.stage && issue.stageReviewedBy === actor.user._id) return result;
      assertIssueWritable(project);
      check(issue.status !== STATUS.CLOSED && issue.version === event.expectedVersion && !stageChoices.includes(issue.stage),
        'ISSUE_STATE_CONFLICT', '问题或阶段已变化，请重新查看。');
      await update('issues', issue._id, { stage: event.stage, stageReviewedBy: actor.user._id, stageReviewedAt: at() }, tx);
      await update('projects', project._id, { issueEpoch: project.issueEpoch + 1 }, tx);
      await audit(tx, actor.user, '管家', 'classifyIssueStage', project._id, null, { issueId: issue._id, version: issue.version },
        result);
      return result;
    });
  }

  async function review(event, actor) {
    check(shortText(event.issueId, 160), 'BAD_INPUT', '问题编号缺失或不合法。');
    check(Number.isInteger(event.expectedVersion) && event.expectedVersion >= 1,
      'BAD_INPUT', '缺少有效的问题版本。');
    check(event.outcome === 'need_fix' || event.outcome === 'no_fix',
      'BAD_INPUT', '检查结论只能是需整改或无需整改。');
    const body = { outcome: event.outcome, note: text(event.note, 'note'),
      basis: text(event.basis, 'basis') };
    return writeWithReceipt({
      event, actor, action: 'reviewIssue', body, roleOf: member => reviewRole(member),
      perform: async (tx, project, role) => {
        const issue = await get('issues', event.issueId, tx);
        check(issue && issue.projectId === event.projectId, 'NO_ACCESS', '找不到该项目下的问题。');
        // 版本冲突优先于状态冲突：两个不同请求竞争同一版本时，后到者一律以版本变化拒绝，
        // 保证「只有一笔生效」的判定口径稳定。
        check(issue.version === event.expectedVersion, 'VERSION_MISMATCH',
          '问题版本已变化，请重新进入后检查。');
        check(issue.status !== STATUS.CLOSED, 'ISSUE_CLOSED', '该反馈已结束，不能再次检查。');
        check(issue.status === STATUS.CHECKING, 'ISSUE_STATE_CONFLICT',
          '当前问题不在待管家检查状态，请重新查看。');
        const version = issue.version + 1;
        const nextStatus = body.outcome === 'no_fix' ? STATUS.AWAITING_OWNER : STATUS.CHECKING;
        const explanation = body.outcome === 'no_fix'
          ? { note: body.note, basis: body.basis, version } : null;
        await update('issues', issue._id, { status: nextStatus, version,
          reviewOutcome: body.outcome, explanation: explanationField(explanation),
          updatedAt: at() }, tx);
        await appendHistory(tx, issue._id, event.projectId, version, 'reviewIssue', actor, role,
          body.outcome === 'no_fix'
            ? `管家认为无需整改，提交说明与依据待主业主认可：${body.note}`
            : `管家检查结论：需整改：${body.note}`,
          issue.status, nextStatus,
          // 结论、说明与文字依据作为本版本结构化事实保存；需整改同样保留依据。
          { outcome: body.outcome, note: body.note, basis: body.basis });
        const result = { issueId: issue._id, version, status: nextStatus,
          reviewOutcome: body.outcome };
        return { result, before: { status: issue.status, version: issue.version },
          after: { status: nextStatus, version } };
      }
    });
  }

  async function confirm(event, actor) {
    check(shortText(event.issueId, 160), 'BAD_INPUT', '问题编号缺失或不合法。');
    check(Number.isInteger(event.expectedVersion) && event.expectedVersion >= 1,
      'BAD_INPUT', '缺少有效的问题版本。');
    check(event.decision === 'accept' || event.decision === 'reject',
      'BAD_INPUT', '主业主意见只能是认可或仍有异议。');
    const body = { decision: event.decision,
      reason: event.decision === 'reject' ? text(event.reason, 'reason') : '' };
    return writeWithReceipt({
      event, actor, action: 'confirmIssueExplanation', body,
      roleOf: (member, project) => confirmRole(member, project, actor.user._id),
      perform: async (tx, project, role) => {
        // 事务内再次核对当前主业主关系，不依赖事务外旧缓存；历史快照不改写。
        check(project.primaryOwnerUserId === actor.user._id, 'NO_ACCESS',
          '当前主业主已变更，请重新进入查看。');
        const issue = await get('issues', event.issueId, tx);
        check(issue && issue.projectId === event.projectId, 'NO_ACCESS', '找不到该项目下的问题。');
        check(issue.version === event.expectedVersion, 'VERSION_MISMATCH',
          '无需整改说明的版本已变化，请重新进入后确认。');
        check(issue.status !== STATUS.CLOSED, 'ISSUE_CLOSED', '该反馈已结束，不能再次确认。');
        check(issue.status === STATUS.AWAITING_OWNER, 'ISSUE_STATE_CONFLICT',
          '当前问题不在待主业主确认状态，请重新查看。');
        check(issue.explanation && issue.explanation.version === issue.version,
          'ISSUE_STATE_CONFLICT', '当前版本没有待认可的无需整改说明。');
        const version = issue.version + 1;
        const nextStatus = body.decision === 'accept' ? STATUS.CLOSED : STATUS.CHECKING;
        await update('issues', issue._id, { status: nextStatus, version,
          reviewOutcome: body.decision === 'accept' ? 'accepted' : 'rejected',
          explanation: explanationField(null), updatedAt: at() }, tx);
        await appendHistory(tx, issue._id, event.projectId, version,
          'confirmIssueExplanation', actor, role,
          body.decision === 'accept' ? '当前主业主认可无需整改说明，反馈结束。'
            : `当前主业主仍有异议，退回管家：${body.reason}`,
          issue.status, nextStatus,
          { decision: body.decision, reason: body.reason });
        const result = { issueId: issue._id, version, status: nextStatus };
        return { result, before: { status: issue.status, version: issue.version },
          after: { status: nextStatus, version } };
      }
    });
  }

  // ===== 整改派工 / 师傅提交 / 主业主验收 =====
  const RECTIFY_ACTIONS = Object.freeze(['assignRectification', 'submitRectification',
    'decideRectification']);

  function publicRectification(row) {
    const submission = row.submission || null;
    return {
      id: row._id, round: row.round, requirements: row.requirements, dueAt: row.dueAt,
      workerLabel: safeLabel(row.workerLabel || row.workerUserId),
      status: row.status, assignedAt: row.assignedAt,
      submission: submission ? {
        note: submission.note, submittedAt: submission.submittedAt, version: submission.version,
        // 旧轮次影像可能没有 durationSeconds：缺可靠正时长时省略该字段，由页面显示
        // 「时长未记录」，不补 0、不迁移旧数据。
        media: (submission.media || []).map(item => {
          const duration = item.mediaType === 'video' &&
            Number.isFinite(item.durationSeconds) && item.durationSeconds > 0
            ? item.durationSeconds : null;
          return { id: item.id, mediaType: item.mediaType, capturedAt: item.capturedAt,
            ...(duration !== null ? { durationSeconds: duration } : {}),
            source: item.source, watermarkText: item.watermarkText };
        })
      } : null,
      decision: row.decision ? { decision: row.decision.decision,
        reason: row.decision.reason, at: row.decision.at, version: row.decision.version } : null
    };
  }

  // 视频时长以服务端确认时已保存的检测事实为准（frozen.detection.measured.durationSeconds）；
  // 旧资产缺检测事实时退回原声明，均无可靠正时长则为 0。不重新探测、不改固化准入。
  function confirmedVideoDuration(asset) {
    if (!asset || asset.mediaType !== 'video') return 0;
    const measured = asset.frozen && asset.frozen.detection &&
      asset.frozen.detection.measured;
    const detected = measured && measured.durationSeconds;
    if (Number.isFinite(detected) && detected > 0) return detected;
    const declared = asset.declared && asset.declared.durationSeconds;
    return Number.isFinite(declared) && declared > 0 ? declared : 0;
  }

  function boundMedia(asset) {
    const source = ['album', 'file'].includes(asset.source) ? asset.source : 'camera';
    const sourceText = source === 'camera' ? (asset.mediaType === 'image' ? '拍摄' : '录制') : '上传';
    return { id: asset._id, fileID: asset.finalFileID, mediaType: asset.mediaType,
      capturedAt: asset.capturedAt, source, durationSeconds: confirmedVideoDuration(asset),
      watermarkText: `${sourceText}时间 ${asset.capturedAt}` };
  }

  function validDeclared(declared) {
    if (!isPlainObjectLite(declared)) return false;
    if (declared.mediaType !== 'image' && declared.mediaType !== 'video') return false;
    if (!Number.isSafeInteger(declared.bytes) || declared.bytes <= 0) return false;
    if (typeof declared.contentType !== 'string' || !declared.contentType) return false;
    if (typeof declared.capturedAt !== 'string' || !declared.capturedAt) return false;
    if (declared.mediaType === 'video') {
      if (!Number.isFinite(declared.durationSeconds) || declared.durationSeconds <= 0 ||
        declared.durationSeconds > RECTIFY_MEDIA.MAX_VIDEO_SECONDS) return false;
    }
    return true;
  }
  function isPlainObjectLite(value) {
    return value !== null && typeof value === 'object' &&
      Object.prototype.toString.call(value) === '[object Object]';
  }

  // 师傅本人且为本轮责任人；问题必须处于整改中且轮次一致。
  async function currentRectification(source, issue) {
    check(issue.currentRound >= 1, 'ISSUE_STATE_CONFLICT', '当前问题还没有派工记录。');
    const id = `${issue._id}:r${issue.currentRound}`;
    const row = source ? await get('issue_rectifications', id, source)
      : await get('issue_rectifications', id);
    check(row && row.issueId === issue._id, 'ISSUE_STATE_CONFLICT', '找不到本轮整改派工记录。');
    return row;
  }

  async function assignRectification(event, actor) {
    check(shortText(event.issueId, 160), 'BAD_INPUT', '问题编号缺失或不合法。');
    check(Number.isInteger(event.expectedVersion) && event.expectedVersion >= 1,
      'BAD_INPUT', '缺少有效的问题版本。');
    check(typeof event.dueAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(event.dueAt),
      'BAD_INPUT', '请填写约定完成日期（YYYY-MM-DD）。');
    check(shortText(event.workerUserId, 100), 'BAD_INPUT', '请选择责任师傅。');
    const body = { requirements: text(event.requirements, 'requirements'),
      dueAt: event.dueAt, workerUserId: event.workerUserId };
    return writeWithReceipt({
      event, actor, action: 'assignRectification', body, roleOf: member => reviewRole(member),
      perform: async (tx, project, role) => {
        const issue = await get('issues', event.issueId, tx);
        check(issue && issue.projectId === event.projectId, 'NO_ACCESS', '找不到该项目下的问题。');
        check(issue.version === event.expectedVersion, 'VERSION_MISMATCH',
          '问题版本已变化，请重新进入后派工。');
        check(issue.status !== STATUS.CLOSED, 'ISSUE_CLOSED', '该反馈已结束，不能再派整改。');
        check(issue.reviewOutcome === 'need_fix' || issue.reviewOutcome === 'rectification_returned',
          'ISSUE_STATE_CONFLICT', '只有已判定需整改的问题才能派工。');
        check(issue.status === STATUS.CHECKING || issue.status === STATUS.RECTIFYING,
          'ISSUE_STATE_CONFLICT', '当前问题不在可派工状态，请重新查看。');
        const workerMemberId = `m_${hash(`${event.projectId}:${event.workerUserId}`).slice(0, 40)}`;
        const worker = await get('project_members', workerMemberId, tx);
        check(worker && worker.projectId === event.projectId && worker.status === 'active' &&
          Array.isArray(worker.roles) && worker.roles.includes('师傅'),
        'NO_ACCESS', '所选成员不是本项目在册师傅，不能作为整改责任人。');
        const round = (issue.currentRound || 0) + 1;
        const rectificationId = `${issue._id}:r${round}`;
        // 每轮派工编号唯一，与移出共写项目文档，防止旧扫描放过新任务。
        await update('projects', event.projectId, { lastRectificationAssignmentId: rectificationId }, tx);
        await add('issue_rectifications', {
          _id: rectificationId, projectId: event.projectId, issueId: issue._id, round,
          requirements: body.requirements, dueAt: body.dueAt,
          workerUserId: event.workerUserId, workerLabel: safeLabel(event.workerUserId),
          status: 'assigned', assignedAt: at(), assignedByUserId: actor.user._id,
          submission: null, decision: null
        }, tx);
        const version = issue.version + 1;
        await update('issues', issue._id, { status: STATUS.RECTIFYING, version,
          reviewOutcome: 'need_fix', currentRound: round, updatedAt: at() }, tx);
        await appendHistory(tx, issue._id, event.projectId, version, 'assignRectification',
          actor, role,
          `管家派整改（第 ${round} 轮）：${body.requirements}；约定 ${body.dueAt}；责任师傅 ${safeLabel(event.workerUserId)}`,
          issue.status, STATUS.RECTIFYING,
          { requirements: body.requirements, dueAt: body.dueAt,
            workerLabel: safeLabel(event.workerUserId), round: String(round) });
        const result = { issueId: issue._id, version, status: STATUS.RECTIFYING, round };
        return { result, before: { status: issue.status, version: issue.version },
          after: { status: STATUS.RECTIFYING, version } };
      }
    });
  }

  async function submitRectification(event, actor, singlePhotoOnly = false) {
    check(shortText(event.issueId, 160), 'BAD_INPUT', '问题编号缺失或不合法。');
    check(Number.isInteger(event.expectedVersion) && event.expectedVersion >= 1,
      'BAD_INPUT', '缺少有效的问题版本。');
    check(Array.isArray(event.media) && event.media.length >= 1,
      'BAD_INPUT', '整改提交至少需要 1 张照片或 1 段视频。');
    const body = { note: text(event.note, 'note'),
      media: event.media.map(item => ({ uploadId: item && item.uploadId, fileID: item && item.fileID })) };
    return writeWithReceipt({
      event, actor, action: 'submitRectification', body,
      roleOf: member => (activeRoles(member).includes('师傅') ? '师傅' : ''),
      perform: async (tx, project, role) => {
        const issue = await get('issues', event.issueId, tx);
        check(issue && issue.projectId === event.projectId, 'NO_ACCESS', '找不到该项目下的问题。');
        check(issue.version === event.expectedVersion, 'VERSION_MISMATCH',
          '问题版本已变化，请重新进入后提交。');
        check(issue.status === STATUS.RECTIFYING, 'ISSUE_STATE_CONFLICT',
          '当前问题不在整改中，请重新查看。');
        const rectification = await currentRectification(tx, issue);
        check(rectification.status === 'assigned', 'ISSUE_STATE_CONFLICT',
          '本轮整改已提交或已被退回，请等管家重新派工后再提交。');
        check(rectification.workerUserId === actor.user._id, 'NO_ACCESS',
          '当前账号不是本轮整改责任人。');
        // 影像：全部经正式固化确认，且归属本人、本项目、本问题、本轮。
        const media = [];
        const seen = new Set();
        let photos = 0;
        for (const item of body.media) {
          check(shortText(item.uploadId, 160) && shortText(item.fileID, 300),
            'BAD_INPUT', '影像确认信息缺失。');
          check(!seen.has(item.uploadId), 'MEDIA_DUPLICATE', '同一影像不能重复提交。');
          seen.add(item.uploadId);
          const asset = await get('media_assets', item.uploadId, tx);
          check(asset && asset.status === 'confirmed' && asset.fileID === item.fileID &&
            asset.finalization && asset.finalization.state === 'confirmed' &&
            shortText(asset.finalFileID, 300) &&
            asset.ownerUserId === actor.user._id && asset.ownerOpenid === actor.user.openid &&
            asset.projectId === event.projectId && asset.issueId === issue._id &&
            asset.round === rectification.round && asset.mode === 'rectification' &&
            (!asset.submissionRequestId || asset.submissionRequestId === event.requestId) &&
            !asset.recordId,
          'MEDIA_NOT_CONFIRMED', '影像尚未完成服务端确认或归属不符，不能提交。');
          check(!singlePhotoOnly || asset.mediaType === 'image',
            'BAD_INPUT', '本次整改窗口仅接受照片。');
          check(trialFor(event.projectId) === null || (asset.source === 'camera' &&
            asset.declared?.source === 'camera' && asset.rectificationTrial === true &&
            asset.submissionRequestId === event.requestId),
          'MEDIA_NOT_CONFIRMED', '试件只接受本次提交绑定的现场拍照。');
          if (asset.mediaType === 'image') photos += 1;
          check(photos <= RECTIFY_MEDIA.MAX_PHOTOS, 'BAD_INPUT',
            `每次最多 ${RECTIFY_MEDIA.MAX_PHOTOS} 张照片。`);
          media.push(boundMedia(asset));
        }
        const version = issue.version + 1;
        const submittedAt = at();
        await update('issue_rectifications', rectification._id, {
          status: 'submitted',
          // null → 对象：真实 SDK 会把普通对象扁平成 submission.note 路径并失败，
          // 与 explanation 同源，必须用整字段赋值命令。
          submission: explanationField({ note: body.note, media, submittedAt, version,
            submittedByUserId: actor.user._id })
        }, tx);
        for (const item of media) {
          await update('media_assets', item.id, { recordId: rectification._id, boundAt: submittedAt }, tx);
        }
        await update('issues', issue._id, { status: STATUS.AWAITING_OWNER, version,
          updatedAt: submittedAt }, tx);
        await appendHistory(tx, issue._id, event.projectId, version, 'submitRectification',
          actor, role, `责任师傅提交第 ${rectification.round} 轮整改结果：${body.note}`,
          issue.status, STATUS.AWAITING_OWNER,
          { note: body.note, round: String(rectification.round),
            mediaCount: String(media.length) });
        const result = { issueId: issue._id, version, status: STATUS.AWAITING_OWNER,
          round: rectification.round, mediaCount: media.length };
        return { result, before: { status: issue.status, version: issue.version },
          after: { status: STATUS.AWAITING_OWNER, version } };
      }
    });
  }

  async function decideRectification(event, actor) {
    check(shortText(event.issueId, 160), 'BAD_INPUT', '问题编号缺失或不合法。');
    check(Number.isInteger(event.expectedVersion) && event.expectedVersion >= 1,
      'BAD_INPUT', '缺少有效的问题版本。');
    check(event.decision === 'accept' || event.decision === 'reject',
      'BAD_INPUT', '验收决定只能是验收通过或不通过。');
    const body = { decision: event.decision,
      reason: event.decision === 'reject' ? text(event.reason, 'reason') : '' };
    return writeWithReceipt({
      event, actor, action: 'decideRectification', body,
      roleOf: (member, project) => confirmRole(member, project, actor.user._id),
      perform: async (tx, project, role) => {
        check(project.primaryOwnerUserId === actor.user._id, 'NO_ACCESS',
          '当前主业主已变更，请重新进入查看。');
        const issue = await get('issues', event.issueId, tx);
        check(issue && issue.projectId === event.projectId, 'NO_ACCESS', '找不到该项目下的问题。');
        check(issue.version === event.expectedVersion, 'VERSION_MISMATCH',
          '问题版本已变化，请重新进入后验收。');
        check(issue.status === STATUS.AWAITING_OWNER, 'ISSUE_STATE_CONFLICT',
          '当前问题不在待主业主验收状态。');
        const rectification = await currentRectification(tx, issue);
        check(rectification.status === 'submitted', 'ISSUE_STATE_CONFLICT',
          '本轮整改尚未提交，不能验收。');
        const version = issue.version + 1;
        const decidedAt = at();
        const accept = body.decision === 'accept';
        await update('issue_rectifications', rectification._id, {
          status: accept ? 'accepted' : 'returned',
          decision: explanationField({ decision: body.decision, reason: body.reason, at: decidedAt,
            version, decidedByUserId: actor.user._id })
        }, tx);
        const nextStatus = accept ? STATUS.CLOSED : STATUS.RECTIFYING;
        await update('issues', issue._id, { status: nextStatus, version,
          reviewOutcome: accept ? 'rectification_accepted' : 'rectification_returned',
          updatedAt: decidedAt }, tx);
        await appendHistory(tx, issue._id, event.projectId, version, 'decideRectification',
          actor, role,
          accept ? `主业主验收通过第 ${rectification.round} 轮整改，问题结束。`
            : `主业主不通过第 ${rectification.round} 轮整改，退回管家跟进：${body.reason}`,
          issue.status, nextStatus,
          { decision: body.decision, reason: body.reason, round: String(rectification.round) });
        const result = { issueId: issue._id, version, status: nextStatus,
          round: rectification.round };
        return { result, before: { status: issue.status, version: issue.version },
          after: { status: nextStatus, version } };
      }
    });
  }

  // 整改影像上传意图：师傅本人、本轮责任人、问题整改中且模块可写。
  // 临时区必须落在 siteMedia 有界读取认可的 temp/site-records/ 前缀下，与独立确认入口一致；
  // 同一提交内每个文件用稳定编号，发送结果未知时可原样复用，不换路径。
  function assertOriginalMediaWindow() {
    check(mediaConfig?.rectificationProjectId == null && mediaConfig?.rectificationTrial == null,
      'ENTRY_DISABLED', '受限整改窗口不接受登记影像。');
  }

  async function prepareMedia(event, actor) {
    const original = event.mode === 'issueReport';
    if (original) assertOriginalMediaWindow();
    const { project, member } = await projectAccess(event.projectId, actor);
    const trial = trialFor(event.projectId);
    const originalTrial = originalTrialFor(event.projectId);
    if (originalTrial) {
      await assertWriteScope({ project, member }, event, actor, 'prepareIssueMediaUpload');
    } else if (trial === null) assertIssueWritable(project);
    if (original) {
      check(event.issueId === undefined && event.round === undefined &&
        /^[A-Za-z0-9_-]{1,160}$/.test(event.requestId || ''),
      'BAD_INPUT', '原始影像只接受登记编号和合法上传尝试编号。');
    } else {
      check(shortText(event.issueId, 160), 'BAD_INPUT', '问题编号缺失或不合法。');
    }
    check(shortText(event.requestId, 160), 'BAD_INPUT', '提交编号缺失。');
    check(shortText(event.clientKey, 80), 'BAD_INPUT', '缺少文件标识。');
    check(shortText(event.submissionRequestId, 160), 'BAD_INPUT', '缺少本次业务提交编号。');
    check(validDeclared(event.declared), 'BAD_INPUT', '影像声明不符合照片／视频规则。');
    check(['camera', 'album', 'file'].includes(event.declared.source), 'BAD_INPUT',
      '影像来源须为现场拍摄、相册或文件。');
    check(original ? reportRole(member) : activeRoles(member).includes('师傅'),
      'NO_ACCESS', '当前账号没有对应业务权限。');
    const round = Number.isInteger(event.round) && event.round >= 1 ? event.round : null;
    check(original || round, 'BAD_INPUT', '缺少本轮整改轮次。');
    const mode = original ? 'issueReport' : 'rectification';
    const existingId = original
      ? `mu_${hash(JSON.stringify([mode, event.projectId, actor.user._id,
        event.submissionRequestId, event.requestId, event.clientKey])).slice(0, 32)}`
      : trial === null ? uploadIdOf(event.projectId, event.requestId, event.clientKey)
      : uploadIdOf(event.projectId, event.issueId, 'trial-round-1');
    const fileExt = event.declared.mediaType === 'video' ? 'mp4' : 'jpg';
    const cloudPath = `temp/site-records/${event.projectId}/${event.requestId}/${existingId}.${fileExt}`;
    return transaction(async tx => {
      const liveProject = await get('projects', event.projectId, tx);
      // 事务内复核当前有效成员与师傅角色，不依赖事务外的成员快照。
      const memberId = `m_${hash(`${event.projectId}:${actor.user._id}`).slice(0, 40)}`;
      const liveMember = await get('project_members', memberId, tx);
      await assertWriteScope({ project: liveProject, member: liveMember }, event, actor,
        'prepareIssueMediaUpload', tx);
      if (original) {
        check(reportRole(liveMember), 'NO_ACCESS', '当前账号没有问题登记权限。');
        const receipt = await get('issue_receipts',
          receiptKey(event.projectId, actor.user._id, event.submissionRequestId), tx);
        check(!receipt, 'ISSUE_STATE_CONFLICT', '本次登记编号已使用，请恢复原登记结果。');
      } else {
        check(activeRoles(liveMember).includes('师傅'), 'NO_ACCESS', '当前账号不是本项目在册师傅。');
        const liveIssue = await get('issues', event.issueId, tx);
        check(liveIssue && liveIssue.projectId === event.projectId && liveIssue.status === STATUS.RECTIFYING,
          'ISSUE_STATE_CONFLICT', '当前问题不在整改中。');
        const liveRect = await currentRectification(tx, liveIssue);
        check(liveRect.round === round && liveRect.workerUserId === actor.user._id,
          'NO_ACCESS', '当前账号不是本轮整改责任人。');
        check(liveRect.status === 'assigned', 'ISSUE_STATE_CONFLICT', '本轮整改已提交或已被退回。');
      }
      const existing = await get('media_assets', existingId, tx);
      if (existing) {
        check(existing.projectId === event.projectId && existing.mode === mode &&
          (original || (existing.issueId === event.issueId && existing.round === round)) &&
          existing.ownerUserId === actor.user._id && existing.ownerOpenid === actor.user.openid &&
          existing.submissionRequestId === event.submissionRequestId &&
          existing.cloudPath === cloudPath && !existing.recordId &&
          (!originalTrial || originalReportTrialAssetMatches(existing, originalTrial, actor.user.openid)) &&
          (trial === null || (existing.rectificationTrial === true &&
            existing.clientKey === event.clientKey)),
        'MEDIA_INTENT_STATE_INVALID', '原上传意图与本次提交不一致，已停止。');
        // 同一文件标识恢复：必须与原声明一致（类型、大小、时长、来源与时间）。
        // 按业务字段比较，不看键顺序；任一字段值变化才拒绝。
        const sameDeclared = ['mediaType', 'contentType', 'bytes', 'durationSeconds',
          'capturedAt', 'source'].every(key => existing.declared[key] === event.declared[key]);
        check(sameDeclared, 'MEDIA_DECLARATION_MISMATCH',
          '同一文件标识的影像声明与原有意图不一致，已停止。');
        // 已冻结或结果未决：先按原编号核对原尝试，不按过期判断，也不重新上传。
        if (existing.finalization && existing.finalization.state !== 'confirmed') {
          return { uploadId: existing._id, cloudPath: existing.cloudPath,
            expiresAt: existing.expiresAt, mediaType: existing.mediaType, envId: envId || '',
            reused: true, finalizationState: existing.finalization.state,
            note: '原尝试已冻结或结果未决，请先核对原编号结果，不要重新上传。' };
        }
        if (existing.status === 'confirmed') {
          return { uploadId: existing._id, cloudPath: existing.cloudPath,
            expiresAt: existing.expiresAt, mediaType: existing.mediaType, envId: envId || '',
            reused: true, confirmed: true };
        }
        check(Date.parse(existing.expiresAt) > nowMs(), 'MEDIA_INTENT_EXPIRED',
          '原上传意图已过期，请重新拍摄或选择。');
        return { uploadId: existing._id, cloudPath: existing.cloudPath,
          expiresAt: existing.expiresAt, mediaType: existing.mediaType, envId: envId || '',
          reused: true };
      }
      const expiresAt = new Date(nowMs() + RECTIFY_MEDIA.INTENT_TTL_SECONDS * 1000).toISOString();
      await add('media_assets', {
        _id: existingId, projectId: event.projectId, requestId: event.requestId,
        submissionRequestId: event.submissionRequestId,
        ownerUserId: actor.user._id, ownerOpenid: actor.user.openid,
        scheduleId: null, scheduleVersion: null, trade: '', mode,
        ...(original ? {} : { issueId: event.issueId, round }), source: event.declared.source,
        status: 'pending', mediaType: event.declared.mediaType,
        cloudPath, declared: event.declared, capturedAt: event.declared.capturedAt,
        createdAt: at(), expiresAt, recordId: null, fileID: null, finalization: null,
        ...(trial === null ? {} : { rectificationTrial: true, clientKey: event.clientKey }),
        ...(originalTrial ? { originalReportTrial: true, clientKey: event.clientKey,
          trialScheduleEpoch: originalTrial.scheduleEpoch, trialIssueEpoch: originalTrial.issueEpoch } : {})
      }, tx);
      return { uploadId: existingId, cloudPath, expiresAt, mediaType: event.declared.mediaType,
        envId: envId || '' };
    });
  }

  // 授权查看整改影像：任一当前项目成员，只能取本问题已提交轮次的正式候选。
  async function mediaAccess(event, actor) {
    const access = await projectAccess(event.projectId, actor);
    check(storage && typeof storage.createTempURL === 'function',
      'STORAGE_UNAVAILABLE', '对象存储边界未接入，已停止。');
    const originalTrial = originalTrialFor(event.projectId);
    const originalRecord = originalTrial ? await originalTrialRecord(access.project, originalTrial) : null;
    const issue = originalTrial ? originalRecord?.issue : await get('issues', event.issueId);
    check(!originalTrial || (issue?._id === event.issueId && event.mode === 'issueReport'),
      'NO_ACCESS', '本次只允许查看指定试件原始照片。');
    check(issue && issue.projectId === event.projectId, 'NO_ACCESS', '找不到该项目下的问题。');
    let media;
    if (event.mode === 'issueReport') {
      if (!trialFor(event.projectId)?.sameIssuePhotos) assertOriginalMediaWindow();
      check(access.member?.status === 'active', 'NO_ACCESS', '当前微信账号不是该项目成员。');
      check(event.round === undefined && shortText(event.mediaId, 160),
        'BAD_INPUT', '原始影像编号不合法。');
      media = (issue.originalMedia || []).find(item => item.id === event.mediaId);
      check(media, 'NO_ACCESS', '找不到该问题已登记的原始影像。');
      const asset = await get('media_assets', media.id);
      check(asset && asset.mode === 'issueReport' && asset.projectId === event.projectId &&
        asset.recordId === issue._id && asset.status === 'confirmed' &&
        asset.finalization?.state === 'confirmed' && asset.finalFileID === media.fileID &&
        shortText(asset.finalFileID, 300) &&
        (!originalTrial || originalReportTrialAssetMatches(asset, originalTrial, originalRecord.receipt.ownerOpenid)),
      'NO_ACCESS', '找不到该问题已绑定的原始影像。');
    } else {
      if (event.round !== undefined) {
        check(Number.isSafeInteger(event.round) && event.round >= 1,
          'BAD_INPUT', '整改轮次不合法。');
      }
      const rounds = await find('issue_rectifications', event.round === undefined
        ? { issueId: issue._id } : { issueId: issue._id, round: event.round });
      const hit = rounds.map(row => ({ row,
        media: ((row.submission && row.submission.media) || []).find(m => m.id === event.mediaId) }))
        .find(item => item.media);
      check(hit && hit.media, 'NO_ACCESS', '找不到该问题下已提交的影像。');
      check(hit.row.status === 'submitted' || hit.row.status === 'accepted' ||
        hit.row.status === 'returned', 'NO_ACCESS', '该轮影像尚未提交。');
      media = hit.media;
    }
    const temp = await storage.createTempURL({ fileID: media.fileID,
      maxAgeSeconds: MEDIA_TEMP_URL_MAX_AGE_SECONDS });
    check(temp && typeof temp.url === 'string' && temp.url, 'SERVER_ERROR', '临时链接换取失败。');
    return { url: temp.url, mediaId: media.id, mediaType: media.mediaType,
      ...(event.mode === 'issueReport' ? { mode: 'issueReport', issueId: issue._id } : {}),
      maxAgeSeconds: MEDIA_TEMP_URL_MAX_AGE_SECONDS,
      requestedMaxAgeSeconds: MEDIA_TEMP_URL_MAX_AGE_SECONDS,
      platformMaxAgeSeconds: null, expiresAtVerified: false, expiresAt: null,
      expiryEvidence: '请求期限与平台返回期限分列；实际到期时间未经平台验证。',
      boundary: '链接为短期授权；已发出链接在有效期内仍可访问。' };
  }

  // 仅负责人管理端：事务内重新核对既有管理员资格；不解除施工停写、不改既有字段值。
  async function setWriteMode(event, actor, source) {
    check(actor.isAdmin, 'NO_ACCESS', '仅负责人可准备问题模块。');
    check(event.mode === 'ready' || event.mode === 'maintenance' || event.mode === 'stopped',
      'BAD_INPUT', '模式须为 ready、maintenance 或 stopped。');
    check(typeof event.projectId === 'string' && event.projectId.length < 100,
      'BAD_INPUT', '项目编号无效。');
    const write = async tx => {
      await requireAdmin(actor.user._id, tx);
      const project = await get('projects', event.projectId, tx);
      check(project && project.scope === 'identity-test' && project.status === 'active',
        'NO_ACCESS', '无法访问此测试项目。');
      // 就绪配置显式初始化本模块 epoch；已初始化则保持原值，不重置并发版本。
      const epoch = Number.isInteger(project.issueEpoch) && project.issueEpoch >= 0
        ? project.issueEpoch : 0;
      const originalTrial = originalTrialFor(event.projectId);
      if (originalTrial) {
        check(event.mode === 'ready' || event.mode === 'maintenance', 'BAD_INPUT', '本次只允许开启或停写。');
        if (event.mode === 'ready') {
          check(['maintenance', 'ready'].includes(project.issueWriteMode) &&
            originalReportTrialProjectReady({ ...project, issueWriteMode: 'ready' }, originalTrial),
            'ISSUE_NOT_WRITABLE', '试件项目的施工维护或问题代次不符。');
        }
      }
      await update('projects', event.projectId, {
        issueWriteMode: event.mode, issueSchemaVersion: ISSUE_SCHEMA_VERSION,
        issueEpoch: epoch
      }, tx);
      await audit(tx, actor.user, '负责人', 'setIssueWriteMode', event.projectId, null,
        { issueWriteMode: project.issueWriteMode || null,
          issueSchemaVersion: project.issueSchemaVersion || null,
          issueEpoch: Number.isInteger(project.issueEpoch) ? project.issueEpoch : null },
        { issueWriteMode: event.mode, issueSchemaVersion: ISSUE_SCHEMA_VERSION, issueEpoch: epoch });
      return { projectId: event.projectId, issueWriteMode: event.mode,
        issueSchemaVersion: ISSUE_SCHEMA_VERSION, issueEpoch: epoch };
    };
    return source ? write(source) : transaction(write);
  }

  return { getContext, list, listMyRectifications, listOwnerTasks, listManagerTasks, listRoleHomeTasks, getDetail, listRectifications, requestResult, report, review, confirm, setWriteMode,
    assignRectification, submitRectification, decideRectification, prepareMedia, mediaAccess,
    ISSUE_SCHEMA_VERSION, STATUS, STATUS_TEXT, REPORT_ROLE_ORDER, TEXT_LIMITS, RECTIFY_MEDIA,
    assertIssueWritable, writableState, confirmRole, classifyStage, publicIssue, publicHistory, publicRectification };
}

module.exports = { createIssueService, ISSUE_SCHEMA_VERSION, STATUS, STATUS_TEXT };
