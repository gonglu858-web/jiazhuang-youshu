// 问题登记与检查确认 MVP：列表 + 文字登记表单 + 未决提交核对。
// 真实客户端与服务端；本机专用槽位只保存可信环境/账号/项目/动作/编号/版本/冻结负载。
// 默认关闭时零云请求；离页/换项目/换账号/刷新世代后的晚到响应不写页面、不导航、不清除新请求。
//
// R1：失权/身份不可确认统一撤销旧展示与请求能力（磁盘原记录保留）；刷新取得不同
// 身份/环境/项目时无条件撤销旧表单、旧请求展示与忙状态（不因 saving/checking 在途跳过），
// 再按新作用域恢复；核对/重发/终结/清槽一律重读磁盘并绑定完整作用域，禁止跨账号串用
// 页面旧引用。旧异步完成只按捕获的原作用域处理原磁盘事实；同作用域但页面世代已更新的
// 完成仍可收尾忙状态并如实落账，不永久锁死。
// R3：found=true 回执必须匹配原编号、原动作及（review/confirm）原问题目标才终结。
// R4：业务成功、本机持久化、后续只读刷新分三阶段；刷新失败只提示未刷新，不把成功降级
// 成未决；finish 写盘失败按 finishOutcome 区分「同号已 published（别页核对成功）/
// 真实写盘失败/槽位已换新请求」，已知成功不显示成未知，不误清新请求、不重复业务写。
// R1-a：作用域值恢复相同不代表旧请求仍拥有页面。页面更新必须确认完成仍属于当前操作
//（完整作用域 + 操作代次 + 当前请求编号）：换身份/失权/换请求即失去页面归属，账号
// A→B→A 值复原也不复活；同操作普通刷新不换代次，仍可正常收尾。磁盘原请求终结与
// 页面更新分开：终结按原作用域照常执行，页面更新另过 operationCurrent 校验。
// R4-a：槽位缺失或已被其他请求替换时，页面仍可靠持有原请求冻结负载的走受控只读核对
//（不读/不占用/不覆盖/不清除当前槽位，严格按原编号/动作/目标校验回执；无可靠依据
// 不能凭空槽认定成功）；迟到失败先识别同请求已验证的 published 事实，无回执/失权/
// 畸形/网络失败保持未决，不自动重发。
// R5：派工等目标类动作的未决可从列表按原编号原负载主动恢复（人工选择、不自动重发），
// 也可「回原问题继续」；确定性业务拒绝归档并开新编号，传输未知仍锁定原编号。核对回执
// 按原编号/动作/目标/有效版本逐项校验，派工回执须整改中 + 正整数轮次，异常回执保持未决。

const { go } = require('../../utils/ui');
const client = require('../../utils/issue-client');
const pending = require('../../utils/issue-pending');
const reportMedia = require('../../utils/issue-report-media');
const { beijingTimeText } = require('../../utils/date');
const { configuredTrials } = require('../../utils/stage-trial');

function uid() {
  return `issue-req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
function textOk(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;
}
const EMPTY_FORM = { title: '', location: '', description: '' };
const EMPTY_ACTIONS = { report: false, review: false, confirm: false };
const DEMOLITION_ENTRY_LABELS = new Map([
  ['apply', '申请拆改验收'], ['reapply', '查看拆改返工要求，完成后再申请'],
  ['inspect', '待我检查拆改阶段'], ['arrange', '待我安排拆改返工'], ['review', '待我验收拆改阶段'],
  ['progress', '查看拆改验收进度'], ['result', '查看拆改验收结果']
]);
const ISSUE_PAGE_SIZE = 20;
function listStatusText(issue) {
  const { status, reviewOutcome, currentRound, explanation } = issue;
  if (currentRound === 0) {
    if (status === 'checking' && reviewOutcome === 'need_fix') return '待管家首次派工';
    if (status === 'checking' && reviewOutcome === 'rejected') return '待管家复查';
    if (status === 'awaiting_owner' && reviewOutcome === 'no_fix' &&
        explanation && explanation.version === issue.version) return '待主业主认可无需整改说明';
  }
  if (Number.isInteger(currentRound) && currentRound > 0) {
    if (status === 'rectifying' && reviewOutcome === 'rectification_returned') return '待管家重新派工';
    if (status === 'rectifying' && reviewOutcome === 'need_fix') return `待责任师傅整改（第${currentRound}轮）`;
    if (status === 'awaiting_owner' && reviewOutcome === 'need_fix') return `待主业主验收第${currentRound}轮整改`;
  }
  return issue.statusText;
}
const listRow = issue => ({
  ...issue, listStatusText: listStatusText(issue), createdAtText: beijingTimeText(issue.createdAt)
});
const EMPTY_PAGINATION = { hasMore: false, nextCursor: 0, limit: ISSUE_PAGE_SIZE };
const TASK_LISTS = {
  mine: { allowed: 'canViewMine', label: '待我整改', read: 'listMyRectifications', denied: 'NOT_RECTIFICATION_WORKER' },
  owner: { allowed: 'canViewOwnerTasks', label: '待我确认', read: 'listOwnerTasks', denied: 'NOT_CURRENT_PRIMARY_OWNER' },
  manager: { allowed: 'canViewManagerTasks', label: '待我跟进', read: 'listManagerTasks', denied: 'NOT_ISSUE_MANAGER' }
};
const ACTION_LABELS = { reportIssue: '登记问题', reviewIssue: '管家检查',
  confirmIssueExplanation: '主业主确认', assignRectification: '派工整改',
  submitRectification: '师傅整改提交', decideRectification: '主业主验收整改' };
// 已证实未生效的确定性业务拒绝（服务端事务内拒绝且未写入）：说明原因、归档拒绝并
// 开新编号继续；传输未知不在此列，保留原编号与原负载、查无回执不能解锁。
const REJECTED_NOTICE_PREFIX = '服务端明确拒绝，本笔未生效：';
const WRITE_STOPPED_NOTICE_PREFIX = '项目已停写（维护模式），本笔未生效：';
const REJECTED_ARCHIVED_NOTICE = '上一笔提交已被服务端明确拒绝且未生效，可开启新的一笔。';
const scopeOf = snapshot => ({ envId: snapshot.envId, userId: snapshot.userId,
  projectId: snapshot.projectId });

Page({
  data: {
    error: '', project: null, account: null,
    actions: { ...EMPTY_ACTIONS },
    writable: { allowed: false, reason: '' },
    trialOnly: false, originalReportTrial: false, cleaningTrial: false, trialAttempted: false, trialReportRequestId: '',
    schemaVersion: 1, statusLabels: {}, needFixNotice: '',
    issues: [], pagination: { ...EMPTY_PAGINATION },
    canViewMine: false, mineOpen: false, mineTasks: [], mineCursor: null,
    mineBusy: false, mineError: '', mineLoaded: false,
    canViewOwnerTasks: false, ownerOpen: false, ownerTasks: [], ownerCursor: null,
    ownerBusy: false, ownerError: '', ownerLoaded: false,
    canViewManagerTasks: false, managerOpen: false, managerTasks: [], managerCursor: null,
    managerBusy: false, managerError: '', managerLoaded: false,
    loading: false, listRetryPages: 0, loadMoreBusy: false, loadMoreError: '', form: { ...EMPTY_FORM },
    reportMedia: [], reportPicking: false, reportResumable: false, originalMediaEnabled: false,
    saving: false, checking: false, saveProgress: '', submitError: '',
    unknownResult: false, draftLocked: false, draftBlocked: false,
    draftNotice: '', requestId: '', pendingAction: '', pendingIssueId: '', completed: false,
    serverConfirmed: false, canResend: true
  },
  onLoad(options) {
    this.projectId = options.projectId;
    this.epoch = 0;
    this.listGeneration = 0;
    this.mineGeneration = 0;
    this.ownerGeneration = 0;
    this.managerGeneration = 0;
    this.visible = true;
    this.opSeq = 0;
    this.abandoned = false;
    this.trusted = null;
    this.appScope = null;
    this.entry = null;
    this.inited = false;
    this.requestId = uid();
    this.pendingPayload = null;
    this.pendingSent = false;
    this.init();
  },
  onUnload() { this.abandoned = true; this.epoch += 1; },
  onHide() {
    this.visible = false;
    if (this.data.loadMoreBusy) {
      this.listGeneration += 1;
      this.setData({ loadMoreBusy: false });
    }
    for (const prefix of Object.keys(TASK_LISTS)) this[prefix + 'Generation'] += 1;
  },
  onShow() {
    this.visible = true;
    const pages = this.listReturnPages || this.data.listRetryPages || 1;
    this.listReturnPages = 0;
    if (this.inited) this.refresh(pages);
  },
  pageActive(snapshot) {
    return !this.abandoned && !!snapshot && this.epoch === snapshot.epoch &&
      this.scopeValid(snapshot);
  },
  // R1：完成路径按作用域而非页面世代判断；同作用域晚到完成允许收尾，跨作用域不写页面。
  scopeValid(snapshot) {
    return !!snapshot && !!this.trusted && this.trusted.userId === snapshot.userId &&
      this.trusted.envId === snapshot.envId && this.projectId === snapshot.projectId;
  },
  snapshot(epoch) {
    return { epoch, opSeq: this.opSeq, requestId: this.requestId || '',
      userId: this.trusted ? this.trusted.userId : '',
      envId: this.trusted ? this.trusted.envId : '', projectId: this.projectId };
  },
  scope() { return scopeOf(this.snapshot(this.epoch)); },
  // R1-a：页面更新须确认完成仍属于当前操作。作用域值相等只是必要条件：换身份/失权
  // （clearPendingMemory/denyAndReset 换操作代次）或页面已开始其他请求（编号不同）后，
  // 旧操作的晚到成功/拒绝/核对结果一律不写页面；同操作普通刷新不换代次，仍正常收尾。
  operationCurrent(snapshot) {
    return this.scopeValid(snapshot) && this.opSeq === snapshot.opSeq &&
      !!snapshot.requestId && this.requestId === snapshot.requestId;
  },

  // R1：失权或身份/入口不可确认，撤销可信身份、权限与全部可见资料/未决展示，
  // 但绝不清理磁盘原记录（不 finish、不 clear）。
  denyAndReset(message) {
    this.epoch += 1;
    this.mineRequested = false;
    this.ownerRequested = false;
    this.managerRequested = false;
    this.resetMine(false, false);
    this.resetOwnerTasks(false, false);
    this.resetTasks('manager', false, false);
    this.trusted = null;
    this.appScope = null;
    this.opSeq += 1; // R1-a：失权撤销使全部在途操作失去页面归属
    this.pendingPayload = null;
    this.pendingSent = false;
    this.requestId = null;
    this.inited = false;
    this.setData({
      error: message || '当前账号无权访问该项目，已停止。', project: null, account: null,
      reportMedia: [], reportPicking: false, reportResumable: false, originalMediaEnabled: false,
      actions: { ...EMPTY_ACTIONS }, writable: { allowed: false, reason: message || '' },
      trialOnly: false, originalReportTrial: false, cleaningTrial: false, trialAttempted: false, trialReportRequestId: '',
      issues: [], pagination: { ...EMPTY_PAGINATION }, form: { ...EMPTY_FORM },
      loading: false, listRetryPages: 0, loadMoreBusy: false, loadMoreError: '', saving: false, checking: false,
      saveProgress: '', submitError: '', unknownResult: false,
      draftLocked: false, draftBlocked: false, draftNotice: '',
      requestId: '', pendingAction: '', pendingIssueId: '', completed: false, serverConfirmed: false,
      canResend: true, canViewWarranty: false, canViewDemolition: false, demolitionEntryLabel: '', masonryEntryLabel: '', tilingEntryLabel: '', carpentryEntryLabel: '', paintingEntryLabel: '', groutingEntryLabel: '', installationEntryLabel: '', cleaningEntryLabel: '', completionEntryLabel: '', utilitiesEntryLabel: '', waterproofEntryLabel: ''
    });
  },
  // R1：刷新取得不同身份/环境/项目时，无条件撤销旧表单、旧请求展示、内存请求与忙状态
  //（不因 saving/checking 在途跳过；在途完成只按捕获的原作用域处理磁盘，不写页面），
  // 再按新作用域恢复；绝不清理磁盘原记录（不 finish、不 clear）。
  clearPendingMemory() {
    this.opSeq += 1; // R1-a：作用域变化使全部在途操作失去页面归属（A→B→A 不复活）
    this.pendingPayload = null;
    this.pendingSent = false;
    this.requestId = null;
    this.setData({ requestId: '', pendingAction: '', pendingIssueId: '',
      reportMedia: [], reportPicking: false, reportResumable: false,
      unknownResult: false,
      draftLocked: false, draftBlocked: false, draftNotice: '', completed: false,
      serverConfirmed: false, submitError: '', form: { ...EMPTY_FORM }, canResend: true,
      saving: false, checking: false, saveProgress: '', loadMoreBusy: false,
      issues: [], pagination: { ...EMPTY_PAGINATION }, listRetryPages: 0, loadMoreError: '' });
  },
  // 可信作用域与本页已应用的完整作用域比较；返回 true 表示身份/环境/项目发生变化。
  applyScope(ctx) {
    const next = { userId: ctx.actorUserId, envId: this.entry.envId, projectId: this.projectId,
      originalReportTrial: ctx.originalReportTrial === true, reportKey: ctx.originalReportClientKey || '' };
    const prev = this.appScope;
    this.trusted = { userId: next.userId, envId: next.envId };
    this.appScope = next;
    return !prev || prev.userId !== next.userId || prev.envId !== next.envId ||
      prev.projectId !== next.projectId || prev.originalReportTrial !== next.originalReportTrial ||
      prev.reportKey !== next.reportKey;
  },
  applyReportMode(ctx) {
    const originalReportTrial = ctx.originalReportTrial === true;
    this.setData({ originalReportTrial, sameIssuePhotos: ctx.sameIssuePhotos === true, cleaningTrial: !!ctx.cleaningTrialBatchId,
      stageChoices: Array.isArray(ctx.stageChoices) ? ['暂未指定', ...ctx.stageChoices] : [],
      canViewDemolition: ctx.canViewDemolition === true,
      canViewMaterials: ctx.canViewMaterials === true,
      canViewDesigns: ctx.canViewDesigns === true,
      canViewWarranty: ctx.canViewWarranty === true && ctx.project.status === 'completed',
      canViewExtras: ctx.canViewExtras === true,
      canViewExtraSchedule: ctx.canViewExtraSchedule === true,
      utilitiesEntryLabel: DEMOLITION_ENTRY_LABELS.get(ctx.utilitiesEntry)?.replace('拆改', '水电隐蔽工程') || '',
      tilingEntryLabel: DEMOLITION_ENTRY_LABELS.get(ctx.tilingEntry)?.replace('拆改', '泥瓦铺贴') || '',
      carpentryEntryLabel: DEMOLITION_ENTRY_LABELS.get(ctx.carpentryEntry)?.replace('拆改', '木工施工') || '',
      paintingEntryLabel: ctx.paintingTrialBatchId && ctx.paintingEntry === 'close' ? '油漆 01 已到期 · 核对停写' :
        ctx.paintingTrialBatchId && ctx.paintingEntry === 'returned' ? '已退回 · 查看油漆施工验收结果' :
        ctx.paintingTrialBatchId && ctx.paintingEntry === 'result' ? '已通过 · 查看油漆施工验收结果' :
          DEMOLITION_ENTRY_LABELS.get(ctx.paintingEntry)?.replace('拆改', '油漆施工') || '',
      groutingEntryLabel: ctx.groutingTrialBatchId && ctx.groutingEntry === 'close' ? '美缝 01 已到期 · 核对停写' :
        ctx.groutingTrialBatchId && ctx.groutingEntry === 'returned' ? '已退回 · 查看美缝验收结果' :
        ctx.groutingTrialBatchId && ctx.groutingEntry === 'result' ? '已通过 · 查看美缝验收结果' :
          DEMOLITION_ENTRY_LABELS.get(ctx.groutingEntry)?.replace('拆改', '美缝') || '',
      installationEntryLabel: ctx.installationTrialBatchId && ctx.installationEntry === 'close' ? '安装与收口 01 已到期 · 核对停写' :
        ctx.installationTrialBatchId && ctx.installationEntry === 'returned' ? '已退回 · 查看安装与收口验收结果' :
        ctx.installationTrialBatchId && ctx.installationEntry === 'result' ? '已通过 · 查看安装与收口验收结果' :
          DEMOLITION_ENTRY_LABELS.get(ctx.installationEntry)?.replace('拆改', '安装与收口') || '',
      cleaningEntryLabel: ctx.cleaningTrialBatchId && ctx.cleaningEntry === 'close' ? '保洁 01 已到期 · 核对停写' :
        ctx.cleaningTrialBatchId && ctx.cleaningEntry === 'returned' ? '已退回 · 查看保洁验收结果' :
        ctx.cleaningTrialBatchId && ctx.cleaningEntry === 'result' ? '已通过 · 查看保洁验收结果' :
          DEMOLITION_ENTRY_LABELS.get(ctx.cleaningEntry)?.replace('拆改', '保洁') || '',
      completionEntryLabel: ({ inspect: '提请竣工验收与交付', review: '待我确认竣工交付',
        progress: '查看竣工验收与交付进度', result: '已完工 · 查看竣工验收与交付' })[ctx.completionEntry] || '',
      waterproofEntryLabel: DEMOLITION_ENTRY_LABELS.get(ctx.waterproofEntry)?.replace('拆改', '防水与闭水试验') || '',
      masonryEntryLabel: DEMOLITION_ENTRY_LABELS.get(ctx.masonryEntry)?.replace('拆改', '砌墙') || '',
      demolitionEntryLabel: DEMOLITION_ENTRY_LABELS.get(ctx.demolitionEntry) || '拆改阶段验收',
      originalMediaEnabled: ctx.originalMediaEnabled === true,
      trialOnly: ctx.trialOnly === true, trialReportRequestId: ctx.trialReportRequestId || '',
      ...(originalReportTrial ? { form: ctx.originalReportForm || { ...EMPTY_FORM } } : {}) });
  },
  // R1：核对/重发前重读磁盘，校验完整作用域、编号与冻结负载；只用磁盘记录作为发送依据。
  currentPending() {
    const scope = this.scope();
    if (!scope.userId || !this.requestId) return null;
    const loaded = pending.readScoped(scope, this.requestId);
    if (loaded.state !== 'ok' || loaded.record.state !== 'sent') return null;
    if (this.pendingPayload &&
        JSON.stringify(this.pendingPayload) !== JSON.stringify(loaded.record.payload)) return null;
    return loaded.record;
  },
  // R4：识别「同作用域、同编号、同冻结负载且已 published」的记录（如别页已核对成功），
  // 供原页按已确认事实结束流程，不误判为不匹配或写盘失败。
  currentPublished() {
    const scope = this.scope();
    if (!scope.userId || !this.requestId) return null;
    const loaded = pending.readScoped(scope, this.requestId);
    if (loaded.state !== 'ok' || loaded.record.state !== 'published') return null;
    if (this.pendingPayload &&
        JSON.stringify(this.pendingPayload) !== JSON.stringify(loaded.record.payload)) return null;
    return loaded.record;
  },
  // R4：按已确认成功事实结束当前页；不降级、不清新槽位、允许后续操作。
  adoptPublished(notice) {
    this.pendingSent = false;
    this.pendingPayload = null;
    this.setData({ completed: true, saving: false, checking: false, saveProgress: '',
      unknownResult: false, draftLocked: false, serverConfirmed: false, submitError: '',
      pendingIssueId: '', canResend: true, reportResumable: false, draftNotice: notice });
  },
  // R5：迟到失败/重复收尾遇到「同编号已由明确服务端拒绝回包归档」的终态时，
  // 按已拒绝事实结束当前页：清 rejected 槽位、开新编号、解锁页面，终态一致。
  adoptRejected(notice) {
    pending.clear(this.requestId, this.scope());
    this.requestId = uid();
    this.pendingPayload = null;
    this.pendingSent = false;
    this.setData({ completed: false, saving: false, checking: false, saveProgress: '',
      unknownResult: false, draftLocked: false, serverConfirmed: false,
      requestId: this.requestId, pendingAction: '', pendingIssueId: '',
      canResend: true, reportResumable: false, submitError: '', draftNotice: notice });
  },
  // 未决派工的引导入口：只导航回原问题详情（不重发、不核对、不清槽），由用户在详情页
  // 按原编号继续核对或恢复。
  openPendingDetail() {
    if (!this.data.pendingIssueId) return;
    go(`/pages/issue-detail/index?projectId=${this.projectId}&issueId=${this.data.pendingIssueId}`);
  },

  async init() {
    const entry = client.checkEntry(this.projectId);
    if (!entry.allowed) return this.denyAndReset(entry.reason);
    this.entry = entry;
    const epoch = ++this.epoch;
    try {
      const ctx = await client.getContext(this.projectId);
      if (this.abandoned || epoch !== this.epoch) return;
      if (typeof ctx.actorUserId !== 'string' || !ctx.actorUserId) {
        throw Object.assign(new Error('无法确认当前微信身份，已停止。'),
          { kind: 'entry', code: 'IDENTITY_UNAVAILABLE' });
      }
      this.applyScope(ctx);
      this.reportScopeUnverified = false;
      this.resetMine(!ctx.sameIssuePhotos && !ctx.originalReportTrial && !configuredTrials(ctx).length &&
        Array.isArray(ctx.roles) && ctx.roles.includes('师傅'), false);
      this.resetOwnerTasks(this.ownerTasksAllowed(ctx), false);
      this.resetTasks('manager', this.managerTasksAllowed(ctx), false);
      this.applyReportMode(ctx);
      this.setData({ project: ctx.project, account: { name: ctx.accountLabel },
        actions: ctx.actions, writable: ctx.writable, schemaVersion: ctx.schemaVersion,
        statusLabels: ctx.statusLabels || {}, needFixNotice: ctx.needFixNotice || '',
        error: '' });
      this.restorePending();
      await this.loadList(epoch);
      if (!this.abandoned && epoch === this.epoch) this.inited = true;
    } catch (error) {
      if (this.abandoned || epoch !== this.epoch) return;
      if (client.isAccessDenied(error) || !this.trusted) {
        return this.denyAndReset(error.message || '问题入口加载失败。');
      }
      this.inited = true;
      this.setData({ listRetryPages: 1, error: error.message || '列表加载失败，可稍后重试。' });
    }
  },
  retryList() {
    if (!this.visible || this.abandoned || !this.trusted || !this.data.listRetryPages ||
        this.data.loading || this.data.checking || this.data.saving) return;
    return this.refresh(this.data.listRetryPages);
  },
  async refresh(pages = 1) {
    const epoch = ++this.epoch;
    this.reportScopeUnverified = true;
    this.setData({ loading: true, loadMoreBusy: false, loadMoreError: '', tilingEntryLabel: '', carpentryEntryLabel: '', paintingEntryLabel: '', groutingEntryLabel: '', installationEntryLabel: '', cleaningEntryLabel: '', completionEntryLabel: '', utilitiesEntryLabel: '', waterproofEntryLabel: '', masonryEntryLabel: '', demolitionEntryLabel: '拆改阶段验收' });
    this.resetMine(false, false);
    this.resetOwnerTasks(false, false);
    this.resetTasks('manager', false, false);
    if (!this.entry || !client.checkEntry(this.projectId).allowed) {
      return this.denyAndReset('问题入口不可用或当前账号无权访问。');
    }
    try {
      const ctx = await client.getContext(this.projectId);
      if (this.abandoned || epoch !== this.epoch) return;
      if (typeof ctx.actorUserId !== 'string' || !ctx.actorUserId) {
        throw Object.assign(new Error('无法确认当前微信身份，已停止。'),
          { kind: 'entry', code: 'IDENTITY_UNAVAILABLE' });
      }
      const changed = this.applyScope(ctx);
      this.reportScopeUnverified = false;
      const canViewMine = !ctx.sameIssuePhotos && !ctx.originalReportTrial && !configuredTrials(ctx).length &&
        Array.isArray(ctx.roles) && ctx.roles.includes('师傅');
      if (changed || !canViewMine) this.mineRequested = false;
      this.resetMine(canViewMine, this.mineRequested === true);
      const canViewOwnerTasks = this.ownerTasksAllowed(ctx);
      if (changed || !canViewOwnerTasks) this.ownerRequested = false;
      this.resetOwnerTasks(canViewOwnerTasks, this.ownerRequested === true);
      const canViewManagerTasks = this.managerTasksAllowed(ctx);
      if (changed || !canViewManagerTasks) this.managerRequested = false;
      this.resetTasks('manager', canViewManagerTasks, this.managerRequested === true);
      if (changed) {
        pages = 1;
        this.clearPendingMemory();
      }
      this.applyReportMode(ctx);
      this.setData({ project: ctx.project, account: { name: ctx.accountLabel },
        actions: ctx.actions, writable: ctx.writable, error: '' });
      if (changed) {
        this.requestId = uid();
        this.restorePending();
      }
      if (this.data.mineOpen) void this.loadMine();
      if (this.data.ownerOpen) void this.loadOwnerTasks();
      if (this.data.managerOpen) void this.loadManagerTasks();
      const loaded = await this.loadList(epoch);
      if (!loaded || changed) return;
      // 只补读从普通列表进入详情前已展开的页，使用此次刷新返回的游标。
      for (let page = 1; page < pages && this.data.pagination.hasMore; page++) {
        if (epoch !== this.epoch || !(await this.loadMore())) break;
      }
    } catch (error) {
      if (this.abandoned || epoch !== this.epoch) return;
      if (client.isAccessDenied(error) || !this.trusted) {
        return this.denyAndReset(error.message || '问题入口加载失败。');
      }
      this.setData({ loading: false, listRetryPages: pages, error: error.message || '刷新失败，可稍后重试。' });
    }
  },
  restorePending() {
    const scope = this.scope();
    const loaded = pending.read(scope);
    if (loaded.state === 'corrupt') {
      this.setData({ draftBlocked: true, draftNotice: loaded.reason });
      return;
    }
    if (loaded.state !== 'ok' || !this.trusted) return;
    const record = loaded.record;
    if (!pending.matches(record, scope)) return; // 他人/其他项目：不展示、不覆盖、不清磁盘
    if (this.data.originalReportTrial &&
        (record.action !== 'reportIssue' || record.requestId !== this.data.trialReportRequestId ||
          !record.reportAttempts || record.reportAttempts.length !== 1 ||
          record.reportAttempts[0].clientKey !== this.appScope.reportKey)) {
      if (this.data.actions.report && record.state === 'sent') {
        this.setData({ draftBlocked: true, draftNotice: '本机有另一笔未决登记，试件已停止。' });
      }
      return;
    }
    if (this.data.originalReportTrial && record.state !== 'sent') {
      this.setData({ completed: true, draftNotice: record.state === 'published'
        ? '本次测试问题已登记。' : '本次提交已结束，请反馈现场结果。' });
      return;
    }
    if (record.state === 'published') {
      pending.clear(record.requestId, scope);
      this.setData({ draftNotice: this.data.trialOnly ? '上一笔已确认成功。' : '上一笔问题已确认成功，可开启新的一笔。' });
      return;
    }
    // R5：rejected 是已确认的拒绝终态——重进列表按已拒绝展示并清槽，可开新的一笔；
    // 不装入未决界面（原号已不可重发，也不显示成结果未知）。
    if (record.state === 'rejected') {
      pending.clear(record.requestId, scope);
      this.setData({ draftNotice: REJECTED_ARCHIVED_NOTICE });
      return;
    }
    // 跨页共用槽位：其他问题动作的未决提交也按原编号原负载恢复，不覆盖、不换号。
    // 派工未决同时给出原问题编号，供用户「回原问题继续」（只导航，不自动重发）。
    this.requestId = record.requestId;
    this.pendingPayload = record.payload;
    this.pendingSent = true;
    // 占位媒体负载不能走通用业务重发：只在完整业务负载已冻结时提供同号重发按钮，
    // 媒体恢复入口在原问题详情页，本页只给可见的核对与回原问题。
    // 整份冻结负载全部带齐 uploadId/fileID 才允许本页同号重发；部分确认只能回详情继续。
    const canResend = this.resendablePayload(record);
    const reportResumable = record.action === 'reportIssue' && !canResend;
    const partial = record.action === 'submitRectification' && !canResend;
    this.setData({ requestId: record.requestId,
      pendingAction: ACTION_LABELS[record.action] || record.action,
      pendingIssueId: record.issueId || '',
      unknownResult: true, draftLocked: true, canResend, reportResumable,
      ...(record.reportAttempts ? {
        form: { title: record.payload.title, location: record.payload.location, description: record.payload.description,
          ...(record.payload.stage ? { stage: record.payload.stage } : {}) },
        reportMedia: record.reportAttempts.map(item => ({ clientKey: item.clientKey,
          mediaType: item.declared.mediaType, source: item.declared.source, path: item.selectionPath || item.path,
          contentType: item.declared.contentType, bytes: item.declared.bytes,
          durationSeconds: item.declared.durationSeconds,
          capturedAt: item.declared.source === 'camera' ? item.declared.capturedAt : '',
          phase: item.phase }))
      } : {}),
      draftNotice: this.data.originalReportTrial ? '原提交编号已保留，请反馈现场结果。' :
        reportResumable ? '登记影像尚未全部确认。请继续本笔登记影像，已确认的影像会沿用。' : partial
        ? '上一笔师傅整改影像尚未全部确认：原编号与已确认坐标已保留，请回原问题详情点「继续本笔媒体提交」；本页不重发半成品。'
        : '上次提交结果未知：原编号与原负载已锁定，请用原编号核对，不要换号或清除。' });
  },
  async loadList(epoch) {
    if (this.abandoned || epoch !== this.epoch) return;
    const generation = ++this.listGeneration;
    const current = () => !this.abandoned && epoch === this.epoch && generation === this.listGeneration;
    this.setData({ loading: true, loadMoreBusy: false, loadMoreError: '' });
    try {
      const body = await client.list(this.projectId, { limit: ISSUE_PAGE_SIZE });
      if (!current()) return;
      this.setData({ issues: body.issues.map(listRow), pagination: body.pagination, listRetryPages: 0, error: '' });
      return true;
    } catch (error) {
      if (current()) throw error;
    } finally {
      if (current()) this.setData({ loading: false });
    }
  },
  resetMine(canViewMine, mineOpen) {
    this.resetTasks('mine', canViewMine, mineOpen);
  },
  ownerTasksAllowed(ctx) {
    return ctx.canViewOwnerTasks === true && ctx.actions.confirm === true &&
      (!ctx.trialOnly || ctx.sameIssuePhotos === true) && !ctx.originalReportTrial;
  },
  resetOwnerTasks(canViewOwnerTasks, ownerOpen) {
    this.resetTasks('owner', canViewOwnerTasks, ownerOpen);
  },
  managerTasksAllowed(ctx) {
    return ctx.canViewManagerTasks === true && ctx.actions.review === true && !ctx.trialOnly && !ctx.originalReportTrial;
  },
  resetTasks(prefix, allowed, open) {
    this[prefix + 'Generation'] += 1;
    this[prefix + 'PagesRead'] = 0;
    if (!this[prefix + 'Requested']) this[prefix + 'ReturnDepth'] = 0;
    this.setData({ [TASK_LISTS[prefix].allowed]: allowed, [prefix + 'Open']: open,
      [prefix + 'Tasks']: [], [prefix + 'Cursor']: null, [prefix + 'Busy']: false,
      [prefix + 'Error']: '', [prefix + 'Loaded']: false });
  },
  openManagerTasks() {
    if (!this.visible || !this.data.canViewManagerTasks || this.data.managerOpen) return;
    this.managerRequested = true;
    this.setData({ managerOpen: true });
    return this.loadManagerTasks();
  },
  openManagerDetail(event) {
    this.openTaskDetail('manager', event);
  },
  openOwnerTasks() {
    if (!this.data.canViewOwnerTasks || this.data.ownerOpen) return;
    this.ownerRequested = true;
    this.setData({ ownerOpen: true });
    return this.loadOwnerTasks();
  },
  openOwnerDetail(event) {
    this.openTaskDetail('owner', event);
  },
  openMineDetail(event) {
    this.openTaskDetail('mine', event);
  },
  openTaskDetail(prefix, event) {
    const allowed = this.data[TASK_LISTS[prefix].allowed];
    if (!this.visible || !allowed || !this.data[prefix + 'Open'] ||
        !this.data[prefix + 'Tasks'].some(row => row.id === event.currentTarget.dataset.id)) return;
    // 从待办进入详情时只记已展开页数；返回时用新的查询结果和游标。
    this[prefix + 'ReturnDepth'] = Math.max(this[prefix + 'PagesRead'], this[prefix + 'ReturnDepth']);
    this.navigateToIssue(event.currentTarget.dataset.id);
  },
  openMine() {
    if (!this.data.canViewMine || this.data.mineOpen) return;
    this.mineRequested = true;
    this.setData({ mineOpen: true });
    return this.loadMine();
  },
  loadMine() { return this.loadTaskPages('mine'); },
  loadOwnerTasks() { return this.loadTaskPages('owner'); },
  loadManagerTasks() { return this.loadTaskPages('manager'); },
  refreshTaskList(event) {
    const prefix = event.currentTarget.dataset.list;
    if (!Object.prototype.hasOwnProperty.call(TASK_LISTS, prefix) || !this.visible ||
        this.abandoned || !this.trusted || this.data.trialOnly || this.data.originalReportTrial ||
        !this.data[TASK_LISTS[prefix].allowed] || !this.data[prefix + 'Open'] ||
        !this.data[prefix + 'Loaded'] || this.data[prefix + 'Busy'] || this.data[prefix + 'Error']) return;
    this[prefix + 'ReturnDepth'] = this[prefix + 'PagesRead'];
    this.resetTasks(prefix, true, true);
    return this.loadTaskPages(prefix);
  },
  async loadTaskPages(prefix) {
    const generation = this[prefix + 'Generation'];
    do {
      const loaded = await this.loadTaskPage(prefix);
      if (!loaded || generation !== this[prefix + 'Generation']) return;
    } while (this.data[prefix + 'Cursor'] !== null && this[prefix + 'PagesRead'] < this[prefix + 'ReturnDepth']);
    this[prefix + 'ReturnDepth'] = 0;
  },
  async loadTaskPage(prefix) {
    const config = TASK_LISTS[prefix];
    const allowed = this.data[config.allowed];
    const cursor = this.data[prefix + 'Cursor'];
    if (!this.visible || !this.trusted || !allowed || !this.data[prefix + 'Open'] || this.data[prefix + 'Busy'] ||
        (this.data[prefix + 'Loaded'] && cursor === null)) return;
    const snapshot = this.snapshot(this.epoch);
    const generation = this[prefix + 'Generation'];
    const current = () => this.pageActive(snapshot) && generation === this[prefix + 'Generation'];
    this.setData({ [prefix + 'Busy']: true, [prefix + 'Error']: '' });
    try {
      const result = await client[config.read](this.projectId, cursor);
      if (!current()) return;
      if (result.actorUserId !== snapshot.userId) {
        this.denyAndReset('待办所属账号已变化，正在重新确认项目身份。');
        return this.init();
      }
      const tasks = new Map(this.data[prefix + 'Tasks'].map(task => [task.id, task]));
      for (const task of result.tasks) tasks.set(task.id, task);
      this[prefix + 'PagesRead'] += 1;
      this.setData({ [prefix + 'Tasks']: [...tasks.values()], [prefix + 'Cursor']: result.nextBeforeId,
        [prefix + 'Loaded']: true });
      return true;
    } catch (error) {
      if (!current()) return;
      if (error.code === config.denied) {
        this[prefix + 'Requested'] = false;
        return this.resetTasks(prefix, false, false);
      }
      if (client.isAccessDenied(error)) return this.denyAndReset(error.message);
      this.setData({ [prefix + 'Error']: config.label + '加载失败，请重试。' });
    } finally {
      if (current()) this.setData({ [prefix + 'Busy']: false });
    }
  },
  // R4：后续只读刷新是独立阶段；失败只说明「列表未刷新」，不降级已确认的业务成功。
  async refreshAfterSuccess(epoch) {
    try {
      await this.loadList(epoch);
    } catch (error) {
      if (this.abandoned || epoch !== this.epoch) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      if (!this.data.trialOnly && !this.data.originalReportTrial) {
        return this.setData({ listRetryPages: 1, error: error.message || '问题列表暂未刷新。' });
      }
      this.setData({ draftNotice: (this.data.draftNotice ? this.data.draftNotice + ' ' : '') +
        '列表暂未刷新，可稍后重试；本次提交结果不受影响。' });
    }
  },
  async loadMore() {
    if (!this.visible || this.abandoned || this.data.loading || this.data.listRetryPages ||
        !this.data.pagination.hasMore || this.data.loadMoreBusy) return;
    const epoch = this.epoch;
    const generation = this.listGeneration;
    const current = () => !this.abandoned && epoch === this.epoch && generation === this.listGeneration;
    const cursor = this.data.pagination.nextCursor;
    this.setData({ loadMoreBusy: true, loadMoreError: '' });
    try {
      const body = await client.list(this.projectId, { cursor, limit: ISSUE_PAGE_SIZE });
      if (!current()) return;
      const issues = new Map(this.data.issues.map(row => [row.id, row]));
      for (const row of body.issues) issues.set(row.id, listRow(row));
      this.setData({ issues: [...issues.values()], pagination: body.pagination });
      return true;
    } catch (error) {
      if (!current()) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      this.setData({ loadMoreError: error.message || '加载更多问题失败，请重试。' });
    } finally {
      if (current()) this.setData({ loadMoreBusy: false });
    }
  },
  editForm(field, value) {
    if (!this.data.originalReportTrial && !this.data.saving && !this.data.draftLocked && !this.data.completed) {
      this.setData({ ['form.' + field]: value });
    }
  },
  inputTitle(event) { this.editForm('title', event.detail.value); },
  inputLocation(event) { this.editForm('location', event.detail.value); },
  inputDescription(event) { this.editForm('description', event.detail.value); },
  openDemolition() {
    if (this.trusted && this.data.canViewDemolition) go('/pages/stage-acceptance/stage-acceptance?mode=cloud&projectId=' + encodeURIComponent(this.projectId));
  },
  openCarpentry() {
    if (this.trusted && this.data.carpentryEntryLabel) go('/pages/stage-acceptance/stage-acceptance?mode=cloud&stage=木工施工&projectId=' + encodeURIComponent(this.projectId));
  },
  openPainting() {
    if (this.trusted && this.data.paintingEntryLabel) go('/pages/stage-acceptance/stage-acceptance?mode=cloud&stage=油漆施工&projectId=' + encodeURIComponent(this.projectId));
  },
  openGrouting() {
    if (this.trusted && this.data.groutingEntryLabel) go('/pages/stage-acceptance/stage-acceptance?mode=cloud&stage=美缝&projectId=' + encodeURIComponent(this.projectId));
  },
  openInstallation() {
    if (this.trusted && this.data.installationEntryLabel) go('/pages/stage-acceptance/stage-acceptance?mode=cloud&stage=安装与收口&projectId=' + encodeURIComponent(this.projectId));
  },
  openCleaning() {
    if (this.trusted && this.data.cleaningEntryLabel) go('/pages/stage-acceptance/stage-acceptance?mode=cloud&stage=保洁&projectId=' + encodeURIComponent(this.projectId));
  },
  openCompletion() {
    if (this.trusted && this.data.completionEntryLabel) go('/pages/stage-acceptance/stage-acceptance?mode=cloud&stage=竣工验收与交付&projectId=' + encodeURIComponent(this.projectId));
  },
  openMaterials() {
    if (this.trusted && this.data.canViewMaterials) go('/pages/materials/index?mode=cloud&projectId=' + encodeURIComponent(this.projectId));
  },
  openDesigns() {
    if (this.trusted && this.data.canViewDesigns) go('/pages/design/index?mode=cloud&projectId=' + encodeURIComponent(this.projectId));
  },
  openWarranty() {
    if (this.trusted && this.data.canViewWarranty) go('/pages/warranty/index?mode=cloud&projectId=' + encodeURIComponent(this.projectId));
  },
  openExtras(event) {
    if (this.trusted && this.data.canViewExtras) go('/pages/extras/index?mode=cloud&projectId=' + encodeURIComponent(this.projectId) +
      (event.currentTarget.dataset.tasks ? '&tasks=1' : ''));
  },
  openWorkSchedule() {
    if (this.trusted && this.data.canViewExtraSchedule) go('/pages/project/project?mode=extraSchedule&id=' + encodeURIComponent(this.projectId));
  },
  openTiling() {
    if (this.trusted && this.data.tilingEntryLabel) go('/pages/stage-acceptance/stage-acceptance?mode=cloud&stage=泥瓦铺贴&projectId=' + encodeURIComponent(this.projectId));
  },
  openUtilities() {
    if (this.trusted && this.data.utilitiesEntryLabel) go('/pages/stage-acceptance/stage-acceptance?mode=cloud&stage=水电隐蔽工程&projectId=' + encodeURIComponent(this.projectId));
  },
  openWaterproof() {
    if (this.trusted && this.data.waterproofEntryLabel) go('/pages/stage-acceptance/stage-acceptance?mode=cloud&stage=防水与闭水试验&projectId=' + encodeURIComponent(this.projectId));
  },
  openMasonry() {
    if (this.trusted && this.data.masonryEntryLabel) go('/pages/stage-acceptance/stage-acceptance?mode=cloud&stage=砌墙&projectId=' + encodeURIComponent(this.projectId));
  },
  chooseIssueStage(event) {
    const index = Number(event.detail.value);
    if (Number.isInteger(index) && this.data.stageChoices?.[index] && !this.data.draftBlocked) {
      this.editForm('stage', index ? this.data.stageChoices[index] : '');
    }
  },
  reportAllowed() {
    return !this.abandoned && this.trusted && this.data.originalMediaEnabled &&
      (!this.data.trialOnly || this.data.originalReportTrial) &&
      this.data.actions.report && this.data.writable.allowed && client.checkEntry(this.projectId).allowed;
  },
  canEditReportMedia() {
    return this.reportAllowed() && !this.data.completed && !this.data.saving && !this.data.trialAttempted &&
      !this.data.draftLocked && !this.data.draftBlocked && !this.data.reportPicking;
  },
  chooseReportPhoto() { return this.pickReportMedia('camera', 'image'); },
  chooseReportPhotoFromAlbum() { return this.pickReportMedia('album', 'image'); },
  chooseReportPhotoFromFile() { return this.pickReportMedia('file', 'image'); },
  chooseReportVideo() { return this.pickReportMedia('camera', 'video'); },
  chooseReportVideoFromAlbum() { return this.pickReportMedia('album', 'video'); },
  chooseReportVideoFromFile() { return this.pickReportMedia('file', 'video'); },
  async pickReportMedia(source, type) {
    if (!this.canEditReportMedia()) return;
    const selected = this.data.reportMedia;
    if (this.data.originalReportTrial && (source !== 'camera' || type !== 'image' || selected.length)) return;
    if (selected.length >= 9 || (selected.length &&
        (selected[0].mediaType === 'video' || type === 'video'))) {
      return this.rejectSubmit('可添加 1～9 张照片或一段视频。需要换类型时，请先移除已选影像。');
    }
    const snapshot = this.snapshot(this.epoch);
    this.setData({ reportPicking: true, submitError: '' });
    try {
      const item = await reportMedia.select(source, type);
      if (item && this.operationCurrent(snapshot) && this.reportAllowed()) {
        if (this.data.originalReportTrial && item.contentType !== 'image/jpeg') {
          return this.rejectSubmit('本次试件需要现场 JPEG 照片。');
        }
        this.setData({ reportMedia: selected.concat(this.data.originalReportTrial
          ? { ...item, clientKey: this.appScope.reportKey } : item) });
      }
    } catch (error) {
      if (this.operationCurrent(snapshot) && !this.abandoned && !/cancel/i.test(error.errMsg || error.message || '')) {
        this.setData({ submitError: error.message || '影像处理失败，已选内容保留。' });
      }
    } finally {
      if (!this.abandoned && this.operationCurrent(snapshot)) this.setData({ reportPicking: false });
    }
  },
  removeReportMedia(event) {
    if (!this.trusted || this.data.draftLocked || this.data.draftBlocked || this.data.saving || this.data.trialAttempted ||
        this.data.reportPicking || this.data.completed) return;
    const key = event.currentTarget.dataset.id;
    this.setData({ reportMedia: this.data.reportMedia.filter(item => item.clientKey !== key) });
  },
  openDetail(event) {
    if (!this.trusted || this.data.cleaningTrial) return;
    const id = event.currentTarget.dataset.id;
    if (!id) return;
    if (this.data.issues.some(row => row.id === id)) {
      this.listReturnPages = Math.ceil(this.data.issues.length / ISSUE_PAGE_SIZE);
    }
    this.navigateToIssue(id);
  },
  navigateToIssue(id) {
    go(`/pages/issue-detail/index?projectId=${this.projectId}&issueId=${id}`);
  },
  rejectSubmit(message) { this.setData({ saving: false, saveProgress: '', submitError: message }); },

  // 发送前本地校验失败是可修复失败：不写盘、不发送、不伪装成「已提交未知」。
  async submit() {
    if (this.data.reportPicking || this.data.reportResumable || this.data.completed || this.data.trialAttempted) return;
    if (this.data.saving || this.data.checking || this.data.draftLocked || this.data.draftBlocked) {
      return this.checkPendingOrNothing();
    }
    if (!this.entry || !this.trusted) return this.rejectSubmit('问题入口或可信身份不可用，已停止。');
    if (!this.data.actions.report) return this.rejectSubmit('当前账号不是可登记问题的在册角色。');
    if (!this.data.writable.allowed) return this.rejectSubmit(this.data.writable.reason || '问题模块暂不可写。');
    if (this.data.originalReportTrial) {
      const [photo] = this.data.reportMedia;
      if (!this.reportAllowed() || this.data.reportMedia.length !== 1 ||
          photo.source !== 'camera' || photo.mediaType !== 'image' || photo.contentType !== 'image/jpeg' ||
          photo.clientKey !== this.appScope.reportKey) {
        return this.rejectSubmit('请先现场拍摄一张试件照片。');
      }
    }
    const form = this.data.form;
    if (!textOk(form.title, 80) || !textOk(form.location, 120) || !textOk(form.description, 1000)) {
      return this.rejectSubmit('请填写问题标题、位置与描述，并保持在长度上限内。');
    }
    if (this.data.originalReportTrial) this.setData({ trialAttempted: true });
    const requestId = this.data.trialReportRequestId || this.requestId || uid();
    const payload = { requestId, action: 'reportIssue', projectId: this.projectId,
      title: form.title.trim(), location: form.location.trim(), description: form.description.trim() };
    if (form.stage) {
      if (!this.data.stageChoices?.includes(form.stage)) return this.rejectSubmit('当前服务无法保存所选阶段，请重新进入。');
      payload.stage = form.stage;
    }
    const timestamp = new Date().toISOString();
    const record = { schema: pending.SCHEMA, envId: this.trusted.envId, userId: this.trusted.userId,
      projectId: this.projectId, action: 'reportIssue', requestId, issueId: null,
      expectedVersion: null, payload, state: 'sent', createdAt: timestamp, updatedAt: timestamp };
    if (this.data.reportMedia.length) {
      this.requestId = requestId;
      const snapshot = this.snapshot(this.epoch);
      this.setData({ saving: true, submitError: '', saveProgress: '正在准备登记影像…' });
      try {
        record.reportAttempts = await reportMedia.freeze(this.data.reportMedia,
          () => this.checkReportScope(snapshot));
        payload.media = record.reportAttempts.map(({ clientKey }) => ({ clientKey }));
      } catch (error) {
        if (!this.abandoned && this.operationCurrent(snapshot)) this.rejectSubmit(error.message);
        return;
      }
    }
    try {
      pending.save(record); // 写盘失败、畸形或他人槽位：零发送
    } catch (error) {
      return this.rejectSubmit('本机提交记录无法保存，已停止发送：' + (error.message || '未知原因'));
    }
    this.requestId = requestId;
    this.pendingPayload = payload;
    this.pendingSent = true;
    if (record.reportAttempts) return this.runReportMedia(record);
    return this.sendReport(record);
  },
  checkReportScope(snapshot) {
    if (!this.reportAllowed() || this.reportScopeUnverified || !this.operationCurrent(snapshot)) {
      throw new Error('当前登记资格或项目信息尚未核实，请刷新后继续。');
    }
  },
  async continueReportMedia() {
    if (this.data.originalReportTrial || this.data.saving || this.data.checking || !this.data.reportResumable) return;
    const rec = this.currentPending();
    if (rec && rec.reportAttempts) return this.runReportMedia(rec);
  },
  async runReportMedia(record) {
    const snapshot = this.snapshot(this.epoch);
    this.setData({ saving: true, draftLocked: true, canResend: false,
      requestId: record.requestId, pendingAction: ACTION_LABELS.reportIssue,
      saveProgress: '正在确认本笔登记影像…', submitError: '' });
    try {
      record = await reportMedia.completeMedia(record, () => this.checkReportScope(snapshot));
      this.checkReportScope(snapshot);
    } catch (error) {
      if (!this.abandoned && this.operationCurrent(snapshot)) {
        if (client.isAccessDenied(error)) return this.denyAndReset(error.message);
        const disk = pending.readScoped(this.scope(), record.requestId);
        if (disk.state === 'ok' && disk.record.state === 'published') {
          return this.adoptPublished('本笔登记已确认成功。');
        }
        if (disk.state === 'ok' && disk.record.state === 'rejected') {
          return this.adoptRejected(REJECTED_ARCHIVED_NOTICE);
        }
        if (disk.state === 'ok') this.restorePending();
        else this.setData({ reportResumable: false, canResend: false, unknownResult: true,
          draftNotice: '本机未能读回原登记进度，请用原编号核对。' });
        this.setData({ saving: false, saveProgress: '', submitError: error.message || '影像处理未完成。' });
      }
      return;
    }
    this.pendingPayload = record.payload;
    this.setData({ reportResumable: false, canResend: true, draftNotice: '' });
    return this.sendReport(record);
  },
  async sendReport(record) {
    const { requestId, payload } = record;
    const epoch = this.epoch;
    const snapshot = this.snapshot(epoch);
    const scope = scopeOf(snapshot);
    // 冻结编号与动作同步进页面数据，供未决核对卡片回读；不依赖实例属性。
    this.setData({ requestId, pendingAction: ACTION_LABELS.reportIssue,
      saving: true, submitError: '', saveProgress: '正在提交问题…', unknownResult: false });
    // ① 业务提交（唯一可能改变服务端状态的阶段）
    try {
      await client.report(this.projectId, payload);
    } catch (error) {
      // R1-a：非当前操作的晚到拒绝不写页面、不触发失权重置（A→B→A 值复原也不复活）。
      if (this.abandoned || !this.operationCurrent(snapshot)) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      // R4-a：迟到失败先识别同请求已验证的终态事实（published/rejected）；空槽/换槽
      // 不当作成功，无回执仍保持未决、不自动重发。
      const lateOutcome = pending.finishOutcome(requestId, scope, payload);
      if (lateOutcome === 'published') {
        return this.adoptPublished('同编号结果已核对，未重复登记。');
      }
      if (lateOutcome === 'rejected') {
        return this.adoptRejected('同编号已被服务端明确拒绝归档，本笔未生效。');
      }
      // 已证实未生效的确定性业务拒绝：必须是服务端业务回包（serverRejection 标记）；
      // 调用层抛错即使携带业务错误码也不能证明本笔未生效，保持未决待核，不归档。
      if (error && error.serverRejection === true &&
          client.PROVEN_REJECTED_CODES.includes(error.code)) {
        const prefix = error.code === 'ISSUE_NOT_WRITABLE'
          ? WRITE_STOPPED_NOTICE_PREFIX : REJECTED_NOTICE_PREFIX;
        if (pending.reject(requestId, scope)) {
          this.requestId = uid();
          this.pendingPayload = null;
          this.pendingSent = false;
          this.setData({ saving: false, saveProgress: '', unknownResult: false,
            draftLocked: false, completed: this.data.originalReportTrial, serverConfirmed: false,
            requestId: this.requestId, pendingAction: '', pendingIssueId: '',
            submitError: prefix + (error.message || error.code) +
              (this.data.originalReportTrial ? '。请反馈现场结果。' : '。可修正后重新提交或刷新后继续；刷新只读，不会再次提交。') });
          return;
        }
        this.setData({ saving: false, saveProgress: '', unknownResult: true, draftLocked: true,
          submitError: '服务端明确拒绝：' + (error.message || error.code) +
            '；本机拒绝归档未能写入，原编号与原负载保留，请用原编号核对。' });
        return;
      }
      // 已发送后的任何拒绝都不能证明原提交未生效：保留原编号、冻结负载与主动核对入口。
      const kind = error && error.kind ? error.kind : 'unknown';
      this.setData({ saving: false, saveProgress: '', unknownResult: true, draftLocked: true,
        submitError: (kind === 'unknown' ? '提交结果未知：' : '服务端拒绝但无法确认上次提交结果：') +
          '原编号与原负载已保留，请用原编号核对，请勿换号或清除。' });
      return;
    }
    // ② 本机状态持久化（独立于服务端成功；失败也不清除 sent、不换号、不解锁为可编辑）。
    // 磁盘终结按原作用域照常执行；页面更新另过 operationCurrent 校验（R1-a）。
    const saved = pending.finish(requestId, { state: 'published' }, scope);
    if (this.abandoned || !this.operationCurrent(snapshot)) return;
    if (saved) {
      this.pendingSent = false;
      this.setData({ completed: true, saving: false, saveProgress: '', unknownResult: false,
        draftLocked: false, form: { ...EMPTY_FORM }, serverConfirmed: false,
        ...((this.data.trialOnly || this.data.originalReportTrial)
          ? { writable: { allowed: false, reason: '本次测试问题已登记。' } } : {}),
        draftNotice: this.data.trialOnly || this.data.originalReportTrial
          ? '本次测试问题已登记。' : '问题已登记，可开启新的一笔。' });
      wx.showToast({ title: '已登记', icon: 'success' });
    } else {
      // R4：区分「同号已 published / 已 rejected / 真实写盘失败 / 槽位已换新请求」。
      const outcome = pending.finishOutcome(requestId, scope, payload);
      if (outcome === 'published') {
        this.adoptPublished('同编号结果已核对，未重复登记。');
      } else if (outcome === 'rejected') {
        this.adoptRejected('同编号已被服务端明确拒绝归档，本笔未生效。');
      } else if (outcome === 'replaced') {
        this.adoptPublished('服务端已确认本次提交成功；本机槽位已由新请求占用，未改动新请求。');
      } else {
        this.setData({ saving: false, saveProgress: '', unknownResult: false,
          draftLocked: true, completed: false, serverConfirmed: true,
          draftNotice: '服务端已确认本次提交成功；本机记录未能更新，请用原编号核对完成归档，不要换号或清除。' });
      }
    }
    // ③ 后续只读刷新：失败不影响①②的事实，也不锁死操作入口。
    await this.refreshAfterSuccess(this.epoch);
  },
  checkPendingOrNothing() {
    if (this.data.draftLocked && this.pendingSent) return this.checkResult();
    return undefined;
  },
  // 主动核对先用只读结果接口；查无结果仍保持未决；失权/网络/未知不解锁。
  async checkResult() {
    if (!this.pendingSent || !this.requestId || this.data.checking || this.data.saving) return;
    const rec = this.currentPending();
    if (rec) return this.checkDiskRecord(rec);
    // R4：同作用域同号同负载已 published（别页已核对成功）时按已确认事实结束，不误判不一致。
    if (this.currentPublished()) return this.adoptPublished('同编号结果已核对，未重复登记。');
    // R4-a：槽位缺失或已被其他请求替换时，页面仍可靠持有原请求冻结负载的走受控只读核对。
    return this.checkResultReadOnly();
  },
  // R4-a：受控只读核对——只用页面冻结的原编号/动作/目标发起与校验，全程不读、不占用、
  // 不覆盖、不清除当前槽位（新请求不受影响）；核对通过只结束页面，不写磁盘。
  // 无可靠依据（无冻结负载/编号不符）不能凭空槽认定成功，保持未决；found=false/失权/
  // 畸形/网络失败保持未决，不自动重发。
  async checkResultReadOnly() {
    const requestId = this.requestId;
    const payload = this.pendingPayload;
    const action = payload ? payload.action : null;
    if (!requestId || !action || !payload || payload.requestId !== requestId ||
        payload.projectId !== this.projectId || !pending.ACTIONS.includes(action)) {
      this.setData({ checking: false, saveProgress: '', unknownResult: true, draftLocked: true,
        submitError: '本机已无原请求的可靠依据，不能凭空槽认定成功；原状态保持未决。' });
      return;
    }
    const issueId = payload.issueId || null;
    const epoch = this.epoch;
    const snapshot = this.snapshot(epoch);
    this.setData({ checking: true, submitError: '', saveProgress: '用原编号只读核对…' });
    try {
      const res = await client.requestResult(this.projectId, requestId);
      if (this.abandoned || !this.operationCurrent(snapshot)) return;
      if (res.found !== true) {
        this.setData({ checking: false, saveProgress: '', unknownResult: true, draftLocked: true,
          submitError: '查无结果，不能证明上次提交没有生效；原编号与原负载仍保留，可稍后再核对或由用户主动同号提交。' });
        return;
      }
      // R3：编号、动作、目标问题、有效版本逐项核对；派工回执还须整改中 + 正整数轮次。
      // 异常回执保持未决，不归档成功。
      if (!client.receiptMatches(res, { requestId, action, issueId,
        expectedVersion: payload.expectedVersion, decision: payload.decision,
        round: payload.round, stage: payload.stage,
        mediaCount: Array.isArray(payload.media) ? payload.media.length : null })) {
        this.setData({ checking: false, saveProgress: '', unknownResult: true, draftLocked: true,
          submitError: '核对回执与原请求不一致或缺少必要事实（如派工轮次、状态），保持未决；原编号与原负载不变。' });
        return;
      }
      this.adoptPublished('同编号结果已核对，未重复登记。');
    } catch (error) {
      if (this.abandoned || !this.operationCurrent(snapshot)) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      this.setData({ checking: false, saveProgress: '', unknownResult: true, draftLocked: true,
        submitError: '核对失败（失权、网络或结果未知）不解锁；原编号与原负载仍保留。' });
    }
  },
  // 磁盘 sent 记录的常规核对路径：finish 失败按 finishOutcome 分流；迟到失败先识别已验成功。
  async checkDiskRecord(rec) {
    const epoch = this.epoch;
    const snapshot = this.snapshot(epoch);
    const scope = scopeOf(snapshot);
    this.setData({ checking: true, submitError: '', saveProgress: '用原编号核对上次提交…' });
    try {
      const res = await client.requestResult(this.projectId, rec.requestId);
      if (this.abandoned || !this.operationCurrent(snapshot)) return;
      if (res.found !== true) {
        this.setData({ checking: false, saveProgress: '', unknownResult: true, draftLocked: true,
          submitError: '查无结果，不能证明上次提交没有生效；原编号与原负载仍保留，可稍后再核对或由用户主动同号提交。' });
        return;
      }
      // R3：编号、动作、目标问题、有效版本逐项核对；派工回执还须整改中 + 正整数轮次。
      // 异常回执保持未决，不归档成功；决定类还须与原轮次、所审版本和决定方向一致。
      if (!client.receiptMatches(res, { requestId: rec.requestId, action: rec.action,
        issueId: rec.issueId, expectedVersion: rec.expectedVersion,
        decision: rec.payload && rec.payload.decision,
        round: rec.payload && rec.payload.round, stage: rec.payload?.stage,
        mediaCount: rec.payload && Array.isArray(rec.payload.media)
          ? rec.payload.media.length : null })) {
        this.setData({ checking: false, saveProgress: '', unknownResult: true, draftLocked: true,
          submitError: '核对回执与原请求不一致或缺少必要事实（如派工轮次、状态），保持未决；原编号与原负载不变。' });
        return;
      }
      const saved = pending.finish(rec.requestId, { state: 'published' }, scope);
      if (!saved) {
        // R4：同号已 published（别页核对成功）按成功结束；槽位已换新请求不改新记录；
        // 真实写盘失败保留 sent 与核对入口。
        const outcome = pending.finishOutcome(rec.requestId, scope, rec.payload);
        if (outcome === 'published' || outcome === 'replaced') {
          return this.adoptPublished(outcome === 'published'
            ? '同编号结果已核对，未重复登记。'
            : '服务端已确认本次提交成功；本机槽位已由新请求占用，未改动新请求。');
        }
        this.setData({ checking: false, saveProgress: '', unknownResult: false, draftLocked: true,
          serverConfirmed: true, submitError: '',
          draftNotice: '服务端已确认本次提交成功；本机记录未能更新，请用原编号再次核对完成归档。' });
        return;
      }
      this.pendingSent = false;
      this.setData({ completed: true, checking: false, saveProgress: '', unknownResult: false,
        draftLocked: false, serverConfirmed: false,
        draftNotice: '同编号结果已核对，未重复登记。' });
      await this.refreshAfterSuccess(this.epoch);
    } catch (error) {
      if (this.abandoned || !this.operationCurrent(snapshot)) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      // R4-a：迟到失败先识别同请求已验证的终态事实，不把可确认的结果显示成未知。
      const lateOutcome = pending.finishOutcome(rec.requestId, scope, rec.payload);
      if (lateOutcome === 'published') {
        return this.adoptPublished('同编号结果已核对，未重复登记。');
      }
      if (lateOutcome === 'rejected') {
        return this.adoptRejected('同编号已被服务端明确拒绝归档，本笔未生效。');
      }
      this.setData({ checking: false, saveProgress: '', unknownResult: true, draftLocked: true,
        submitError: '核对失败（失权、网络或结果未知）不解锁；原编号与原负载仍保留。' });
    }
  },
  // 跨页恢复时按原动作分派，不改写冻结负载；派工与师傅提交走同一客户端通道。
  dispatch(action, payload) {
    if (action === 'reportIssue') return client.report(this.projectId, payload);
    if (action === 'reviewIssue') return client.review(this.projectId, payload);
    if (action === 'confirmIssueExplanation') return client.confirm(this.projectId, payload);
    if (action === 'assignRectification') return client.assign(this.projectId, payload);
    if (action === 'submitRectification') return client.submit(this.projectId, payload);
    if (action === 'decideRectification') return client.decide(this.projectId, payload);
    return Promise.reject(new Error('未知提交动作，已停止。'));
  },
  // 用户主动同号同负载提交原动作；不自动重试、不换号、不改写冻结负载。
  // 通用重发只适用于「完整业务请求已发送」的槽位：媒体占位负载（media 尚无
  // uploadId）不能走业务重发或被业务拒绝归档——原上传尝试保留，走「回原问题继续」
  // 的媒体恢复入口。已发送的完整请求按原号原负载重发与核对保留。
  resendablePayload(rec) {
    if (!rec) return false;
    if (rec.action === 'reportIssue') return pending.reportPayloadComplete(rec);
    // 其他动作沿用通用重发；submitRectification 必须整组影像全部带齐服务端坐标。
    if (rec.action !== 'submitRectification') return true;
    return pending.rectificationPayloadComplete(rec);
  },
  async resendPending() {
    if (this.data.originalReportTrial || !this.pendingSent || this.data.saving || this.data.checking) return;
    const rec = this.currentPending();
    if (!rec) return; // 作用域不符/已终结/畸形：零发送
    if (!this.resendablePayload(rec)) {
      if (rec.action === 'reportIssue') {
        return this.rejectSubmit('登记影像尚未全部确认，请点「继续本笔登记影像」。');
      }
      // 只提示当前确实可见的入口：媒体继续按钮在详情页，本页不重发占位负载。
      return this.rejectSubmit('媒体上传尚未完成：原编号与原上传尝试已保留，请回原问题继续核对原上传；占位负载不会按业务重发。');
    }
    const payload = rec.payload;
    const action = rec.action;
    const requestId = rec.requestId;
    const epoch = this.epoch;
    const snapshot = this.snapshot(epoch);
    const scope = scopeOf(snapshot);
    this.setData({ saving: true, submitError: '', saveProgress: '用原编号与原负载提交…' });
    try {
      await this.dispatch(action, payload);
    } catch (error) {
      if (this.abandoned || !this.operationCurrent(snapshot)) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      // R4-a：迟到失败先识别同请求已验证的终态事实，不把可确认的结果显示成未知。
      const lateOutcome = pending.finishOutcome(requestId, scope, payload);
      if (lateOutcome === 'published') {
        return this.adoptPublished('同编号结果已核对，未重复登记。');
      }
      if (lateOutcome === 'rejected') {
        return this.adoptRejected('同编号已被服务端明确拒绝归档，本笔未生效。');
      }
      // 已证实未生效的确定性业务拒绝：必须是服务端业务回包（serverRejection 标记）；
      // 调用层抛错即使携带业务错误码也不能证明本笔未生效，保持未决待核，不归档。
      if (error && error.serverRejection === true &&
          client.PROVEN_REJECTED_CODES.includes(error.code)) {
        const prefix = error.code === 'ISSUE_NOT_WRITABLE'
          ? WRITE_STOPPED_NOTICE_PREFIX : REJECTED_NOTICE_PREFIX;
        if (pending.reject(requestId, scope)) {
          this.requestId = uid();
          this.pendingPayload = null;
          this.pendingSent = false;
          this.setData({ saving: false, saveProgress: '', unknownResult: false,
            draftLocked: false, completed: false, serverConfirmed: false,
            requestId: this.requestId, pendingAction: '',
            pendingIssueId: payload.issueId || '',
            submitError: prefix + (error.message || error.code) +
              '。可回原问题刷新详情后按新版本继续；刷新只读，不会再次提交。' });
          return;
        }
        this.setData({ saving: false, saveProgress: '', unknownResult: true, draftLocked: true,
          submitError: '服务端明确拒绝：' + (error.message || error.code) +
            '；本机拒绝归档未能写入，原编号与原负载保留，请用原编号核对。' });
        return;
      }
      const kind = error && error.kind ? error.kind : 'unknown';
      this.setData({ saving: false, saveProgress: '', unknownResult: true, draftLocked: true,
        submitError: (kind === 'unknown' ? '提交结果未知：' : '服务端拒绝但无法确认上次提交结果：') +
          '原编号与原负载已保留，请勿换号或清除。' });
      return;
    }
    const saved = pending.finish(requestId, { state: 'published' }, scope);
    if (this.abandoned || !this.operationCurrent(snapshot)) return; // 磁盘已按原作用域终结；页面更新须仍属当前操作
    if (saved) {
      this.pendingSent = false;
      this.setData({ completed: true, saving: false, saveProgress: '', unknownResult: false,
        draftLocked: false, form: { ...EMPTY_FORM }, serverConfirmed: false,
        pendingIssueId: '',
        draftNotice: '同编号结果已核对，未重复登记。' });
    } else {
      // R4：同号已 published / 已 rejected（别页按明确拒绝归档）按终态结束；
      // 槽位已换新请求不改新记录；真实写盘失败保留 sent 与核对入口。
      const outcome = pending.finishOutcome(requestId, scope, payload);
      if (outcome === 'published') {
        this.adoptPublished('同编号结果已核对，未重复登记。');
      } else if (outcome === 'rejected') {
        this.adoptRejected('同编号已被服务端明确拒绝归档，本笔未生效。');
      } else if (outcome === 'replaced') {
        this.adoptPublished('服务端已确认本次提交成功；本机槽位已由新请求占用，未改动新请求。');
      } else {
        this.setData({ saving: false, saveProgress: '', unknownResult: false,
          draftLocked: true, completed: false, serverConfirmed: true, submitError: '',
          draftNotice: '服务端已确认本次提交成功；本机记录未能更新，请用原编号核对完成归档。' });
      }
    }
    await this.refreshAfterSuccess(this.epoch);
  },
  startNew() {
    if (this.data.originalReportTrial || !this.data.completed) return;
    pending.clear(this.requestId, this.scope()); // 只清 published 终态；sent 未决保留
    this.opSeq += 1; // R1-a：开启新的一笔后，旧请求的在途操作不再拥有页面
    this.requestId = uid();
    this.pendingPayload = null;
    this.pendingSent = false;
    this.setData({ completed: false, requestId: this.requestId, form: { ...EMPTY_FORM },
      reportMedia: [], reportResumable: false,
      draftLocked: false, unknownResult: false, draftNotice: '', submitError: '',
      saveProgress: '', serverConfirmed: false, canResend: true });
  }
});
