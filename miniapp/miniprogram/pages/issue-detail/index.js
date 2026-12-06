// 问题详情：当前状态、有界分页历史、管家检查、当前主业主认可或异议退回、管家派工整改。
// 与列表页共用「问题模块专用槽位」，支持响应丢失后跨页按原编号原负载恢复。
// 需整改先保存检查结论与说明，问题保持未结束；管家可在本页对首次可派工的问题填写
// 整改要求、约定完成日期与责任师傅（只以 getMembers 返回的 userId 提交）。
// 派工沿用同一写提交骨架：版本、请求编号、未决锁定与核对都复用，不另建发送通道。
// 师傅带影像提交与主业主验收仍由后续轮次接入；本页不声称整改完成、不上传影像。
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
// R5：已证实未生效的确定性业务拒绝（版本冲突等）说明原因、归档拒绝并开新编号，提供
// 「刷新详情、按新版本继续」的路径；传输未知仍锁定原编号与原负载，查无回执不能解锁。
// 核对回执按原编号/动作/目标/有效版本逐项校验，派工回执须整改中 + 正整数轮次，异常
// 回执保持未决；保存成功与详情读回分别提示，读回失败如实说明、刷新只读不重复提交。

const client = require('../../utils/issue-client');
const pending = require('../../utils/issue-pending');
const siteMedia = require('../../utils/site-media');
const { beijingTimeText } = require('../../utils/date');

function uid() {
  return `issue-req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}
function textOk(value, max) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= max;
}
function currentObjection(issue, history) {
  if (issue.status !== 'checking' || issue.reviewOutcome !== 'rejected') return '';
  const decision = history.find(row => row?.version === issue.version &&
    row.action === 'confirmIssueExplanation' && row.facts?.decision === 'reject');
  return typeof decision?.facts.reason === 'string' ? decision.facts.reason : '';
}
const EMPTY_ACTIONS = { report: false, review: false, confirm: false };
const EMPTY_PAGINATION = { hasMore: false, nextCursor: 0, limit: 20 };
const EMPTY_REVIEW_FORM = { outcome: 'no_fix', note: '', basis: '' };
const EMPTY_CONFIRM_FORM = { decision: 'accept', reason: '' };
const EMPTY_ASSIGN_FORM = { requirements: '', dueAt: '', workerUserId: '' };
const EMPTY_DECIDE_FORM = { decision: '', reason: '' };
const ACTION_LABELS = { reportIssue: '登记问题', reviewIssue: '管家检查',
  confirmIssueExplanation: '主业主确认', assignRectification: '派工整改',
  submitRectification: '师傅整改提交', decideRectification: '主业主验收整改' };
function historyRow(row) {
  const decision = row?.facts?.decision;
  let decisionText = '';
  let reasonLabel = '原因';
  if (row?.action === 'confirmIssueExplanation') {
    if (decision === 'accept') decisionText = '主业主认可无需整改说明';
    if (decision === 'reject') {
      decisionText = '主业主对无需整改说明仍有异议';
      reasonLabel = '异议原因';
    }
  } else if (row?.action === 'decideRectification') {
    if (decision === 'accept') decisionText = '主业主验收通过';
    if (decision === 'reject') {
      decisionText = '主业主退回整改';
      reasonLabel = '退回原因';
    }
  }
  return { ...row, actionLabel: ACTION_LABELS[row?.action] || row?.action, decisionText, reasonLabel,
    createdAtText: beijingTimeText(row.createdAt) };
}
// 派工成功提示统一固定为「派工已保存」：轮次、责任师傅、要求和日期一律由详情卡片
// 按实际读回数据展示，提示不声称「已按最新详情显示」或「本笔已显示」，避免后续
// 只读刷新省略轮次或返回其他轮次时提示失真。读回失败或缺少本笔轮次时补充只读
// 刷新说明；刷新只读、不再提交派工。
const SAVED_NOTICE = {
  assignRectification: '派工已保存。',
  reviewIssue: '检查结论已保存。',
  confirmIssueExplanation: '确认结果已保存。',
  submitRectification: '整改已提交。',
  decideRectification: '验收结果已保存。'
};
const ASSIGN_ROUND_MISSING_SUFFIX = '当前轮次资料暂未读全，可稍后只读刷新查看轮次、责任师傅、要求与日期。';
const REJECTED_NOTICE_PREFIX = '服务端明确拒绝，本笔未生效：';
const WRITE_STOPPED_NOTICE_PREFIX = '项目已停写（维护模式），本笔未生效：';
const REJECTED_ARCHIVED_NOTICE = '上一笔提交已被服务端明确拒绝且未生效，可开启新的一笔。';
const RECT_STATUS_TEXT = { assigned: '待责任师傅整改', submitted: '待主业主验收',
  accepted: '主业主已验收通过', returned: '主业主已退回' };
// 仅当前轮确实已退回、仍待管家处理时显示下一步；历史退回轮次只保留退回事实。
const RECT_RETURNED_PENDING_TEXT = '主业主已退回，待管家重新派工';
// 媒体恢复提示只描述「仍待完成的操作」；仅在「继续本笔媒体提交」按钮可见时展示。
const MEDIA_RESUME_HINTS = {
  preparing: '按原编号重新准备并上传原照片',
  prepared: '按原编号上传原照片',
  sending: '核对并完成影像确认（上传可能已发生，不会重复上传）',
  'upload-unknown': '只读核对原上传（未查清不会重传）',
  uploaded: '核对并完成影像确认，再提交同一笔',
  confirmed: '照片已确认，只差业务提交，按原编号完成同一笔'
};
const scopeOf = snapshot => ({ envId: snapshot.envId, userId: snapshot.userId,
  projectId: snapshot.projectId });

Page({
  data: {
    error: '', project: null, account: null, issue: null,
    history: [], currentObjection: '', rectifications: [], pagination: { ...EMPTY_PAGINATION },
    rectificationBeforeRound: null, rectificationLoading: false, rectificationError: '',
    actions: { ...EMPTY_ACTIONS },
    writable: { allowed: false, reason: '' }, statusLabels: {}, needFixNotice: '',
    trialOnly: false, originalReportTrial: false, originalReportViewed: false, trialWorkerUserId: '',
    reviewForm: { ...EMPTY_REVIEW_FORM },
    confirmForm: { ...EMPTY_CONFIRM_FORM },
    assignForm: { ...EMPTY_ASSIGN_FORM }, canAssign: false,
    assignTitle: '派工整改',
    assignHint: '本轮只保存派工；保存后按最新详情显示本轮责任师傅、整改要求、约定日期与状态。',
    assignNotice: '',
    workers: [], workerIndex: -1, workerError: '',
    rectForm: { note: '' }, rectPhoto: null, rectPhotos: [], canSubmitRect: false,
    mediaResumable: false,
    mediaNotice: '', canResend: true,
    decideForm: { ...EMPTY_DECIDE_FORM }, canDecideRect: false, decideRect: null,
    decideNotice: '',
    rectMediaLoading: false, rectMediaProgress: '', rectMediaError: '',
    videoPreview: null,
    rectSaving: false, rectPicking: false, detailRefreshing: false, detailStale: false,
    rectError: '', rectProgress: '',
    saving: false, checking: false, saveProgress: '', submitError: '',
    unknownResult: false, draftLocked: false, draftBlocked: false,
    draftNotice: '', requestId: '', pendingAction: '', completed: false,
    loadMoreBusy: false, serverConfirmed: false
  },
  onLoad(options) {
    this.projectId = options.projectId;
    this.issueId = options.issueId;
    this.epoch = 0;
    this.opSeq = 0;
    this.abandoned = false;
    this.trusted = null;
    this.appScope = null;
    this.entry = null;
    this.inited = false;
    this.requestId = uid();
    this.pendingPayload = null;
    this.pendingSent = false;
    this.rectMediaSeq = 0; // 每次看图请求的归属序号：刷新/隐藏/换卡/新点击后旧回包作废
    this.rectMediaHidden = false;
    this.rectMediaRefreshing = false;
    this.init();
  },
  onUnload() {
    this.abandoned = true;
    this.epoch += 1;
    this.rectMediaSeq = (this.rectMediaSeq || 0) + 1;
    this.rectPickSeq = (this.rectPickSeq || 0) + 1;
    this.rectPickTarget = null;
  },
  // 页面隐藏即作废在途看图请求并解除按钮占用；隐藏期间旧卡片不能再发起预览。
  onHide() {
    this.rectMediaHidden = true;
    this.invalidateRectMedia();
    this.invalidateRectificationPage();
  },
  onShow() {
    this.rectMediaHidden = false;
    if (this.inited) this.refresh();
  },
  // 作废当前看图请求并解除本次按钮占用；旧回包只丢弃，不影响之后的新点击。
  invalidateRectMedia() {
    this.rectMediaSeq = (this.rectMediaSeq || 0) + 1;
    this.setData({ rectMediaLoading: false, rectMediaProgress: '', videoPreview: null });
  },
  invalidateRectificationPage() {
    this.rectificationPageSeq = (this.rectificationPageSeq || 0) + 1;
    this.setData({ rectificationLoading: false, rectificationError: '' });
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
    this.trusted = null;
    this.appScope = null;
    this.opSeq += 1; // R1-a：失权撤销使全部在途操作失去页面归属
    this.rectMediaSeq = (this.rectMediaSeq || 0) + 1; // 在途看图回包作废
    this.rectPickSeq = (this.rectPickSeq || 0) + 1; // 在途照片选择/替换作废
    this.rectPickTarget = null;
    this.pendingPayload = null;
    this.pendingSent = false;
    this.requestId = null;
    this.lastWriteAction = null;
    this.inited = false;
    this.invalidateRectificationPage();
    this.setData({
      error: message || '当前账号无权访问该项目，已停止。', project: null, account: null,
      issue: null, history: [], currentObjection: '', rectifications: [], pagination: { ...EMPTY_PAGINATION },
      rectificationBeforeRound: null,
      actions: { ...EMPTY_ACTIONS }, writable: { allowed: false, reason: message || '' },
      trialOnly: false, originalReportTrial: false, originalReportViewed: false, trialWorkerUserId: '',
      reviewForm: { ...EMPTY_REVIEW_FORM }, confirmForm: { ...EMPTY_CONFIRM_FORM },
      assignForm: { ...EMPTY_ASSIGN_FORM }, canAssign: false,
      workers: [], workerIndex: -1, workerError: '',
      rectForm: { note: '' }, rectPhoto: null, rectPhotos: [], canSubmitRect: false,
      mediaResumable: false, canResend: true,
      decideForm: { ...EMPTY_DECIDE_FORM }, canDecideRect: false, decideRect: null,
      decideNotice: '',
      rectMediaLoading: false, rectMediaProgress: '', rectMediaError: '',
      videoPreview: null,
      rectSaving: false, rectPicking: false, detailRefreshing: false, detailStale: false,
      rectError: '', rectProgress: '',
      saving: false, checking: false, loadMoreBusy: false,
      saveProgress: '', submitError: '', unknownResult: false,
      draftLocked: false, draftBlocked: false, draftNotice: '', mediaNotice: '',
      requestId: '', pendingAction: '', completed: false, serverConfirmed: false
    });
  },
  // R1：刷新取得不同身份/环境/项目时，无条件撤销旧表单、旧请求展示、内存请求与忙状态
  //（不因 saving/checking 在途跳过；在途完成只按捕获的原作用域处理磁盘，不写页面），
  // 再按新作用域恢复；绝不清理磁盘原记录（不 finish、不 clear）。
  clearPendingMemory() {
    this.opSeq += 1; // R1-a：作用域变化使全部在途操作失去页面归属（A→B→A 不复活）
    this.rectMediaSeq = (this.rectMediaSeq || 0) + 1; // 在途看图回包作废
    this.rectPickSeq = (this.rectPickSeq || 0) + 1; // 在途照片选择/替换作废
    this.rectPickTarget = null;
    this.pendingPayload = null;
    this.pendingSent = false;
    this.requestId = null;
    this.lastWriteAction = null;
    this.setData({ issue: null, requestId: '', pendingAction: '', unknownResult: false,
      draftLocked: false, draftBlocked: false, draftNotice: '', completed: false,
      serverConfirmed: false, submitError: '', mediaResumable: false, mediaNotice: '',
      canResend: true,
      reviewForm: { ...EMPTY_REVIEW_FORM }, confirmForm: { ...EMPTY_CONFIRM_FORM },
      assignForm: { ...EMPTY_ASSIGN_FORM }, canAssign: false,
      workers: [], workerIndex: -1, workerError: '',
      rectForm: { note: '' }, rectPhoto: null, rectPhotos: [], canSubmitRect: false,
      decideForm: { ...EMPTY_DECIDE_FORM }, canDecideRect: false, decideRect: null,
      decideNotice: '',
      rectMediaLoading: false, rectMediaProgress: '', rectMediaError: '',
      videoPreview: null,
      rectSaving: false, rectPicking: false, detailRefreshing: false, detailStale: false,
      rectError: '', rectProgress: '',
      saving: false, checking: false, saveProgress: '', loadMoreBusy: false });
  },
  applyScope(ctx) {
    const next = { userId: ctx.actorUserId, envId: this.entry.envId, projectId: this.projectId };
    const prev = this.appScope;
    this.trusted = { userId: next.userId, envId: next.envId };
    this.appScope = next;
    return !prev || prev.userId !== next.userId || prev.envId !== next.envId ||
      prev.projectId !== next.projectId;
  },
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
      mediaResumable: false, mediaNotice: '', canResend: true,
      draftNotice: notice });
  },
  // R5：迟到失败/重复收尾遇到「同编号已由明确服务端拒绝回包归档」的终态时，
  // 按已拒绝事实结束当前页：清 rejected 槽位、开新编号、解锁页面。终态一致，
  // 不把已拒绝显示成未知，也不允许再用原编号发送。
  adoptRejected(notice) {
    pending.clear(this.requestId, this.scope());
    this.requestId = uid();
    this.pendingPayload = null;
    this.pendingSent = false;
    this.setData({ completed: false, saving: false, checking: false, saveProgress: '',
      unknownResult: false, draftLocked: false, serverConfirmed: false,
      requestId: this.requestId, pendingAction: '',
      mediaResumable: false, mediaNotice: '', canResend: true,
      submitError: '', draftNotice: notice });
  },

  async init() {
    const entry = client.checkEntry(this.projectId);
    if (!entry.allowed) return this.denyAndReset(entry.reason);
    this.entry = entry;
    const epoch = ++this.epoch;
    try {
      const [ctx, body] = await Promise.all([
        client.getContext(this.projectId, undefined, this.issueId),
        client.getDetail(this.projectId, this.issueId, { limit: 20, paginateRectifications: true })
      ]);
      if (this.abandoned || epoch !== this.epoch) return;
      if (typeof ctx.actorUserId !== 'string' || !ctx.actorUserId) {
        throw Object.assign(new Error('无法确认当前微信身份，已停止。'),
          { kind: 'entry', code: 'IDENTITY_UNAVAILABLE' });
      }
      this.applyScope(ctx);
      this.applyContext(ctx);
      this.applyDetail(body);
      await this.loadWorkers(epoch);
      if (this.abandoned || epoch !== this.epoch || !this.trusted) return;
      this.restorePending();
      this.inited = true;
    } catch (error) {
      if (this.abandoned || epoch !== this.epoch) return;
      if (client.isAccessDenied(error) || !this.trusted) {
        return this.denyAndReset(error.message || '问题详情加载失败。');
      }
      this.inited = true;
      this.setData({ error: error.message || '问题详情加载失败，可稍后重试。' });
    }
  },
  applyContext(ctx) {
    this.setData({ project: ctx.project, account: { name: ctx.accountLabel },
      actions: ctx.actions, writable: ctx.writable,
      stageChoices: Array.isArray(ctx.stageChoices) ? ctx.stageChoices : [],
      originalReportTrial: ctx.originalReportTrial === true,
      canViewOriginalTrialPhoto: ctx.originalReportTrial === true && Array.isArray(ctx.roles) &&
        ctx.roles.includes('管家'),
      trialOnly: ctx.trialOnly === true, trialWorkerUserId: ctx.trialWorkerUserId || '',
      trialRectRequestId: ctx.sameIssuePhotos === true ? ctx.trialRectRequestId || '' : '',
      sameIssuePhotos: ctx.sameIssuePhotos === true,
      ...(ctx.trialOnly === true ? { 'reviewForm.outcome': 'need_fix' } : {}),
      statusLabels: ctx.statusLabels || {}, needFixNotice: ctx.needFixNotice || '', error: '' });
  },
  // 责任师傅提交入口＝问题整改中 + 项目明确可写 + 服务端按当前账号给出的本人责任
  // 标志 + 本轮仍在待提交状态。服务端在准备与提交时于事务内再次复核责任人与停写。
  // rows/issue 由调用方传入（applyDetail 需在 setData 前计算，不能用旧 data）。
  submitRowNow(issue, rows) {
    if (!issue || issue.status !== 'rectifying' || !this.data.writable.allowed) return null;
    return (rows || []).find(r => r && r.mine === true &&
      r.round === issue.currentRound && r.status === 'assigned') || null;
  },
  canSubmitRectNow() {
    return !!this.submitRowNow(this.data.issue, this.data.rectifications);
  },
  displayRectifications(rectifications, issue) {
    return (rectifications || []).filter(row => row && typeof row === 'object').map(row => {
      const isCurrent = !!issue && row.round === issue.currentRound;
      const pendingReturned = isCurrent && row.status === 'returned' &&
        issue.status === 'rectifying' && issue.reviewOutcome === 'rectification_returned';
      return { ...row, isCurrent,
        assignedAtText: beijingTimeText(row.assignedAt),
        submittedAtText: row.submission ? beijingTimeText(row.submission.submittedAt) : '',
        statusText: pendingReturned ? RECT_RETURNED_PENDING_TEXT
          : (RECT_STATUS_TEXT[row.status] || row.status) };
    });
  },
  pickClassification(event) {
    if (this.data.stageSaving || !this.data.issue) return;
    this.classificationTarget = { id: this.issueId, version: this.data.issue.version, actor: this.trusted?.userId };
    this.setData({ classification: this.data.stageChoices?.[Number(event.detail.value)] || '' });
  },
  async saveClassification() {
    const target = this.classificationTarget;
    const { issue, classification, stageChoices } = this.data;
    if (!target || !issue || target.id !== issue.id || target.version !== issue.version || !this.trusted ||
        target.actor !== this.trusted.userId || this.data.draftLocked || this.data.draftBlocked || this.data.saving ||
        this.data.detailRefreshing || this.data.detailStale || this.data.stageSaving || !this.data.actions.review ||
        !this.data.writable.allowed || issue.stage || issue.status === 'closed' || !stageChoices.includes(classification)) return;
    const snapshot = this.snapshot(this.epoch);
    this.setData({ stageSaving: true, error: '' });
    const current = () => !this.abandoned && this.scopeValid(snapshot) && this.opSeq === snapshot.opSeq;
    try {
      await client.classifyStage(this.projectId, { issueId: target.id, expectedVersion: target.version,
        expectedActor: target.actor, stage: classification });
      if (current()) await this.refresh();
    } catch (error) {
      if (current()) {
        if (client.isAccessDenied(error)) this.denyAndReset(error.message);
        else this.setData({ error: '请重新读取问题阶段后核对。' + error.message });
      }
    } finally { if (!this.abandoned) this.setData({ stageSaving: false }); }
  },
  applyDetail(body) {
    if (body.issue?.stage || this.classificationTarget?.version !== body.issue?.version ||
        this.classificationTarget?.actor !== this.trusted?.userId) {
      this.classificationTarget = null;
      this.setData({ classification: '' });
    }
    this.invalidateRectificationPage();
    // 同一目标（原问题、原轮次）的普通刷新保留在途选择；目标已换才作废旧选择。
    const pickTarget = this.rectPickTarget;
    const pickInvalidated = !!(pickTarget &&
      (!body.issue || body.issue.id !== pickTarget.issueId ||
        body.issue.currentRound !== pickTarget.round));
    if (pickInvalidated) {
      this.rectPickSeq = (this.rectPickSeq || 0) + 1;
      this.rectPickTarget = null;
    }
    const rows = this.displayRectifications(body.rectifications, body.issue);
    const assignable = this.assignable(body.issue, rows);
    const reassign = !!(assignable && body.issue &&
      Number.isInteger(body.issue.currentRound) && body.issue.currentRound >= 1);
    const targetRound = this.assignTargetRound(body.issue);
    const patch = {
      issue: { ...body.issue, createdAtText: beijingTimeText(body.issue.createdAt),
        updatedAtText: beijingTimeText(body.issue.updatedAt) },
      history: body.history.map(historyRow), pagination: body.pagination,
      currentObjection: currentObjection(body.issue, body.history),
      rectifications: rows, rectificationBeforeRound: body.rectificationBeforeRound || null,
      canAssign: assignable, detailRefreshing: false, detailStale: false, loadMoreBusy: false,
      assignTitle: reassign
        ? '重新派工整改（第 ' + targetRound + ' 轮）' : '派工整改',
      assignHint: reassign
        ? '当前第 ' + body.issue.currentRound + ' 轮已被主业主退回；填写下一轮整改要求、约定日期与责任师傅，保存后建立第 ' +
          targetRound + ' 轮。'
        : '本轮只保存派工；保存后按最新详情显示本轮责任师傅、整改要求、约定日期与状态。' };
    // 表单与刚读回的问题版本一起更新。同版本刷新保留输入，已发出的原负载由未决槽位保管。
    const previous = this.data.issue;
    if (previous && (previous.id !== body.issue.id || previous.version !== body.issue.version)) {
      patch.reviewForm = { ...EMPTY_REVIEW_FORM, outcome: this.data.trialOnly ? 'need_fix' : '' };
      patch.confirmForm = { ...EMPTY_CONFIRM_FORM, decision: this.data.trialOnly ? 'accept' : '' };
    }
    // 派工草稿绑定原问题与拟建轮次：同一对象普通刷新保留输入；目标变化时撤下
    // 要求、日期、师傅与选中状态，要求管家按新轮重新填写。
    if (assignable) {
      const bound = this.data.assignForm || {};
      const sameTarget = bound.boundIssueId === body.issue.id &&
        bound.boundRound === targetRound;
      if (sameTarget) {
        patch.assignForm = bound;
        patch.assignNotice = this.data.assignNotice || '';
      } else {
        const changed = bound.boundIssueId !== undefined || !!bound.requirements ||
          !!bound.dueAt || !!bound.workerUserId;
        patch.assignForm = { ...EMPTY_ASSIGN_FORM, boundIssueId: body.issue.id,
          boundRound: targetRound };
        patch.workerIndex = -1;
        if (changed) {
          const wasRound = Number.isInteger(bound.boundRound) ? bound.boundRound : null;
          patch.assignNotice = wasRound && wasRound !== targetRound
            ? '待建立轮次已变化（原计划第 ' + wasRound + ' 轮 → 现在第 ' + targetRound +
              ' 轮）：原整改要求、约定日期与责任师傅已撤下，请按第 ' + targetRound + ' 轮重新填写。'
            : '待建立轮次已更新（现在第 ' + targetRound +
              ' 轮）：原整改要求、约定日期与责任师傅已撤下，请重新填写。';
        } else {
          patch.assignNotice = '';
        }
      }
    } else {
      // 不能派工时清掉旧表单与旧选择，避免把上一状态的内容留到下一次可见。
      Object.assign(patch, { assignForm: { ...EMPTY_ASSIGN_FORM },
        assignNotice: '', workers: [], workerIndex: -1, workerError: '' });
    }
    const prevSubmittable = this.data.canSubmitRect;
    const submitRow = this.submitRowNow(body.issue, rows);
    patch.canSubmitRect = !!submitRow;
    // 当前主业主验收本轮整改：仅当本账号是当前主业主、项目可写、问题待主业主验收，
    // 且当前轮确有待验收提交时显示。与「认可无需整改说明」各自独立、互不替代。
    const explainPending = !!(body.issue && body.issue.explanation &&
      body.issue.explanation.version === body.issue.version);
    const decideRow = (body.issue && body.issue.status === 'awaiting_owner' &&
      this.data.actions.confirm && this.data.writable.allowed && !explainPending)
      ? rows.find(row => row.round === body.issue.currentRound && row.status === 'submitted' &&
        row.submission) || null : null;
    patch.canDecideRect = !!decideRow;
    patch.decideRect = decideRow ? {
      round: decideRow.round, requirements: decideRow.requirements,
      workerLabel: decideRow.workerLabel, dueAt: decideRow.dueAt,
      note: decideRow.submission.note, submittedAt: decideRow.submission.submittedAt,
      submittedAtText: decideRow.submittedAtText,
      media: (decideRow.submission.media || []).slice()
    } : null;
    // 每次重读详情都作废在途看图请求：旧回包不得继续占用按钮或打开已撤下的照片。
    this.rectMediaSeq = (this.rectMediaSeq || 0) + 1;
    this.rectMediaRefreshing = false; // 详情已确认，允许按新卡片主动点图
    Object.assign(patch, { rectMediaLoading: false, rectMediaProgress: '',
      rectMediaError: '' });
    // 决定编辑对象绑定原问题、原轮次与所审版本：同对象刷新保留输入；换轮或内容更新时
    // 撤下旧选择与理由并重新绑定，退回空选择，要求主业主对新内容重新选择。
    if (decideRow) {
      const bound = this.data.decideForm || {};
      const sameObject = bound.boundIssueId === body.issue.id &&
        bound.boundRound === decideRow.round && bound.boundVersion === body.issue.version;
      if (sameObject) {
        patch.decideForm = bound;
        patch.decideNotice = this.data.decideNotice || '';
      } else {
        const changed = bound.boundIssueId !== undefined || !!bound.decision ||
          (bound.reason || '').length > 0;
        patch.decideForm = { ...EMPTY_DECIDE_FORM, boundIssueId: body.issue.id,
          boundRound: decideRow.round, boundVersion: body.issue.version };
        if (changed) {
          const wasRound = Number.isInteger(bound.boundRound) ? bound.boundRound : null;
          patch.decideNotice = wasRound && wasRound !== decideRow.round
            ? '待验收内容已换到第 ' + decideRow.round + ' 轮（原第 ' + wasRound +
              ' 轮）：原选择与理由已撤下，请重新选择验收通过或退回。'
            : '待验收内容已更新（第 ' + decideRow.round +
              ' 轮）：原选择与理由已撤下，请重新选择验收通过或退回。';
        } else {
          patch.decideNotice = '';
        }
      }
    } else {
      Object.assign(patch, { decideForm: { ...EMPTY_DECIDE_FORM }, decideNotice: '' });
    }
    // 不再可提交（已提交/已验收/失去责任等）时清掉提交表单与已选照片；可提交期间
    // 保留已选照片与说明，供失败重试。
    if (prevSubmittable && !submitRow) {
      Object.assign(patch, { rectForm: { note: '' }, rectPhoto: null, rectPhotos: [],
        rectError: '', rectProgress: '' });
    }
    // 素材轮次绑定：照片与说明自选取/输入时绑定原轮次。确实切轮时撤下过期
    // 材料（照片与说明分别判断），新轮内容由师傅重新确认和选取；提交方法另有
    // 同名校验兜底。同轮普通刷新一律保留已填内容。
    const issueNow = body.issue;
    const boundPhoto = this.data.rectPhoto;
    const boundPhotos = Array.isArray(this.data.rectPhotos) ? this.data.rectPhotos : [];
    const stalePhoto = [boundPhoto, ...boundPhotos].find(item => !!(item &&
      Number.isInteger(item.boundRound) && issueNow &&
      item.boundRound !== issueNow.currentRound)) || null;
    const photoStale = !!stalePhoto;
    const noteBound = this.data.rectForm &&
      Number.isInteger(this.data.rectForm.boundRound) ? this.data.rectForm.boundRound : null;
    const noteStale = !!(noteBound !== null && issueNow &&
      noteBound !== issueNow.currentRound && (this.data.rectForm.note || '').length > 0);
    if (photoStale || noteStale) {
      const staleRound = photoStale ? stalePhoto.boundRound : noteBound;
      const parts = [];
      if (photoStale) parts.push('照片');
      if (noteStale) parts.push('说明');
      const clearPatch = { rectError: '轮次已更新（当前第 ' + issueNow.currentRound +
        ' 轮）：原第 ' + staleRound + ' 轮的' + parts.join('与') +
        '已撤下，请按新要求重新选取和填写。', rectProgress: '' };
      if (photoStale) Object.assign(clearPatch, { rectPhoto: null, rectPhotos: [] });
      if (noteStale) clearPatch.rectForm = { note: '' };
      Object.assign(patch, clearPatch);
    }
    // 目标已变：在途选择作废并解除占用；同目标刷新保留占用与已选素材。
    if (pickInvalidated) Object.assign(patch, { rectPicking: false, rectProgress: '' });
    this.setData(patch);
  },
  // 本次派工准备建立的轮次：首次为第 1 轮，退回后重新派工为当前轮 +1。
  assignTargetRound(issue) {
    const current = issue && Number.isInteger(issue.currentRound) ? issue.currentRound : 0;
    return current >= 1 ? current + 1 : 1;
  },
  // 可派工＝本账号具备管家检查能力 + 项目明确可写，且属于以下之一：
  // - 首次派工：问题已判定需整改、尚无任何轮次；
  // - 重新派工：当前轮已被主业主退回、问题回到整改中，由管家在原问题建立下一轮。
  // 纯师傅、停写、当前轮已提交待验收或已验收时一律不开放。
  assignable(issue, rows) {
    if (!issue || !this.data.actions.review || !this.data.writable.allowed) return false;
    const hasRound = Number.isInteger(issue.currentRound) && issue.currentRound >= 1;
    if (!hasRound) {
      return issue.status === 'checking' && issue.reviewOutcome === 'need_fix';
    }
    const current = (rows || this.data.rectifications || [])
      .find(row => row && row.round === issue.currentRound);
    return issue.status === 'rectifying' &&
      issue.reviewOutcome === 'rectification_returned' &&
      !!current && current.status === 'returned';
  },
  // 责任师傅候选：只用 getMembers 返回的本项目在册师傅（角色含师傅且带 userId）。
  // 展示只取服务端 label，提交只取 userId；名单不可用时不猜测、不自行拼身份。
  async loadWorkers(epoch) {
    if (this.data.saving || this.data.checking) return;
    if (!this.data.canAssign) return;
    const issue = this.data.issue;
    const current = () => !this.abandoned && epoch === this.epoch &&
      this.data.issue === issue && this.data.canAssign;
    // 保留表单内原选师傅的编号，等新名单返回后再按编号恢复选中行。
    this.setData({ workers: [], workerIndex: -1, workerError: '' });
    try {
      const res = await client.members(this.projectId);
      if (!current()) return;
      const workers = res.members
        .filter(row => Array.isArray(row.roles) && row.roles.includes('师傅') &&
          (!this.data.trialOnly || row.userId === this.data.trialWorkerUserId) &&
          typeof row.userId === 'string' && row.userId.length > 0)
        .map(row => ({ userId: row.userId, label: row.label }));
      const index = workers.findIndex(row => row.userId === this.data.assignForm.workerUserId);
      this.setData({ workers, workerIndex: index,
        workerError: workers.length ? '' : '本项目暂无在册师傅；请先邀请师傅加入后再派工。',
        'assignForm.workerUserId': index >= 0 ? this.data.assignForm.workerUserId : '' });
    } catch (error) {
      if (!current()) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      this.setData({ workers: [], workerIndex: -1,
        workerError: '责任师傅名单暂未加载：' + (error.message || '可稍后重试。') });
    }
  },
  retryWorkers() {
    if (!this.trusted || this.abandoned || this.data.trialOnly || this.data.completed ||
        this.data.draftLocked || this.data.draftBlocked || this.data.detailRefreshing ||
        !this.data.workerError) return;
    return this.loadWorkers(this.epoch);
  },
  async refresh() {
    const epoch = ++this.epoch;
    this.invalidateRectificationPage();
    // 开始刷新即作废在途看图请求并解除按钮占用；刷新完成前不接受旧卡片的新点击。
    this.rectMediaRefreshing = true;
    this.invalidateRectMedia();
    // 同一目标的普通刷新不结束在途的照片选择/替换：处理与刷新任一仍待核实都禁止
    // 提交旧照片；只有详情读回确认问题或轮次已变时才由 applyDetail 作废旧结果。
    this.setData({ detailRefreshing: true, loadMoreBusy: false });
    if (!this.entry || !client.checkEntry(this.projectId).allowed) {
      return this.denyAndReset('问题入口不可用或当前账号无权访问。');
    }
    try {
      const [ctx, body] = await Promise.all([
        client.getContext(this.projectId, undefined, this.issueId),
        client.getDetail(this.projectId, this.issueId, { limit: 20, paginateRectifications: true })
      ]);
      if (this.abandoned || epoch !== this.epoch) return;
      if (typeof ctx.actorUserId !== 'string' || !ctx.actorUserId) {
        throw Object.assign(new Error('无法确认当前微信身份，已停止。'),
          { kind: 'entry', code: 'IDENTITY_UNAVAILABLE' });
      }
      const changed = this.applyScope(ctx);
      if (changed) this.clearPendingMemory(); // R1：作用域变化无条件撤销旧表单/旧请求/忙状态
      this.applyContext(ctx);
      this.applyDetail(body);
      await this.loadWorkers(epoch);
      if (this.abandoned || epoch !== this.epoch || !this.trusted) return;
      if (changed) this.restorePending();
      // 正常页面入口刷新成功：按实际显示的对应事实更新「已保存→已显示」提示；
      // 刷新只读，全程不再提交派工。
      this.updateSavedNotice(this.lastWriteAction);
    } catch (error) {
      if (this.abandoned || epoch !== this.epoch) return;
      if (client.isAccessDenied(error) || !this.trusted) {
        return this.denyAndReset(error.message || '问题详情加载失败。');
      }
      // 刷新失败：详情未核实（轮次、资格与可写都可能已变），保留在途选择与已选素材，
      // 但在成功读回前禁止开始新的提交；已有合法未决请求的核对与恢复不受影响。
      this.setData({ detailRefreshing: false, detailStale: true,
        error: error.message || '刷新失败，可稍后重试。',
        ...(this.data.rectPicking
          ? { rectError: '刷新失败，已选照片与说明保留；请点「重新刷新」成功后再提交。' }
          : {}) });
    }
  },
  // 刷新失败后由师傅在原页手动重试只读刷新；刷新或业务写入进行中不重复发起。
  retryDetailRefresh() {
    if (this.data.detailRefreshing || this.data.rectSaving ||
        this.data.saving || this.data.checking) return;
    return this.refresh();
  },
  restorePending() {
    if (this.data.originalReportTrial) return;
    const scope = this.scope();
    const loaded = pending.read(scope);
    if (loaded.state === 'corrupt') {
      this.setData({ draftBlocked: true, draftNotice: loaded.reason });
      return;
    }
    if (loaded.state !== 'ok' || !this.trusted) return;
    const record = loaded.record;
    if (!pending.matches(record, scope)) return; // 他人或其他项目：不展示、不覆盖、不清磁盘
    if (record.state === 'published') {
      pending.clear(record.requestId, scope);
      this.setData({ draftNotice: '上一笔问题操作已确认成功，可开启新的一笔。' });
      return;
    }
    // R5：rejected 是已确认的拒绝终态——重进页面按已拒绝展示并清槽，可开新的一笔；
    // 不装入未决界面（原号已不可重发，也不显示成结果未知）。
    if (record.state === 'rejected') {
      pending.clear(record.requestId, scope);
      this.setData({ draftNotice: REJECTED_ARCHIVED_NOTICE });
      return;
    }
    this.requestId = record.requestId;
    this.pendingPayload = record.payload;
    this.pendingSent = true;
    // 媒体阶段落盘的原尝试（先于业务发送）：按「仍待完成的操作」决定入口与可见按钮。
    // 只有占位负载（media 尚无 uploadId）才可能还没发出完整业务请求；完整负载一律
    // 走原编号核对/同号重发，不按媒体继续，避免把可能已提交的业务当成未完成。
    const payload = record.payload;
    const mediaList = payload && Array.isArray(payload.media) ? payload.media : [];
    const placeholder = record.action === 'submitRectification' && mediaList.length > 0 &&
      !pending.rectificationPayloadComplete(record);
    const attempt = record.action === 'submitRectification' &&
      pending.validMediaAttempt(record.mediaAttempt) === true ? record.mediaAttempt : null;
    const mediaResumable = placeholder && !!attempt;
    // 占位负载不能走通用业务重发；整组必须全部带齐服务端坐标后才允许业务重发。
    const canResend = this.resendablePayload(record);
    const pendingCount = mediaList.filter(item => item && !item.uploadId).length;
    const attemptIndex = attempt
      ? mediaList.findIndex(item => item && item.clientKey === attempt.clientKey) + 1 : 0;
    let draftNotice;
    if (mediaResumable) {
      draftNotice = '上一笔媒体上传未完成：原编号、原上传尝试与说明已保留。可点「继续本笔媒体提交」' +
        (MEDIA_RESUME_HINTS[attempt.phase] || '核对原上传后继续同一笔') +
        (mediaList.length > 1 && attemptIndex > 0
          ? '；当前待处理第 ' + attemptIndex + ' 张，' : '') +
        (mediaList.length > 1 ? '整组还有 ' + pendingCount + ' 张未确认，已确认项不会重传。' : '') +
        '；未查清不会重传。';
    } else if (record.action === 'reportIssue' && !canResend) {
      draftNotice = '登记影像尚未全部确认，请回问题列表继续本笔登记。';
    } else if (placeholder) {
      draftNotice = '上一笔媒体上传未完成，但本机未保存可核对的上传尝试：无法判断当时是否已上传或确认。' +
        '原编号与原负载保持不变，可用「用原编号核对结果」查询；不会重传、换号或清除。';
    } else {
      draftNotice = '上次提交结果未知：原编号与原负载已锁定，请用原编号核对，不要换号或清除。';
    }
    this.setData({ requestId: record.requestId, pendingAction: ACTION_LABELS[record.action] || record.action,
      unknownResult: true, draftLocked: true,
      mediaResumable, canResend, draftNotice,
      rectForm: record.action === 'submitRectification'
        ? { ...(this.data.rectForm || {}), note: typeof payload.note === 'string' ? payload.note : '' }
        : this.data.rectForm,
      rectPhotos: mediaList.length > 1 ? mediaList.map(item => ({
        clientKey: item.clientKey, mediaType: 'image', source: item.source || 'camera',
        sourceLabel: item.sourceLabel || '照片', timeLabel: item.timeLabel || '上传',
        timeText: item.timeText || '',
        summary: item.summary || (item.uploadId ? '已确认，等待整组提交' : '待处理'),
        boundRound: record.payload && record.payload.round, boundIssueId: record.issueId,
        uploadId: item.uploadId || ''
      })) : this.data.rectPhotos });
  },
  async loadMoreHistory() {
    if (!this.data.pagination.hasMore || this.data.loadMoreBusy ||
        this.data.detailRefreshing || !this.trusted) return;
    const snapshot = this.snapshot(this.epoch);
    const issue = this.data.issue;
    const current = () => this.pageActive(snapshot) && this.data.issue === issue;
    const cursor = this.data.pagination.nextCursor;
    this.setData({ loadMoreBusy: true });
    try {
      const body = await client.getDetail(this.projectId, this.issueId,
        { cursor, limit: 20, paginateRectifications: true });
      if (!current()) return;
      if (body.issue.version !== issue.version) return await this.refresh();
      const history = this.data.history.concat(body.history.map(historyRow));
      this.setData({ history, pagination: body.pagination, currentObjection: currentObjection(issue, history) });
    } catch (error) {
      if (!current()) return;
      if (client.isAccessDenied(error)) {
        this.setData({ loadMoreBusy: false });
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      this.setData({ error: error.message || '加载更多历史失败，可稍后重试。' });
    } finally {
      if (current()) this.setData({ loadMoreBusy: false });
    }
  },
  async loadOlderRectifications() {
    const beforeRound = this.data.rectificationBeforeRound;
    if (!beforeRound || this.rectMediaHidden || this.data.rectificationLoading ||
        this.data.detailRefreshing || this.data.detailStale || !this.trusted) return;
    const snapshot = this.snapshot(this.epoch);
    const seq = (this.rectificationPageSeq || 0) + 1;
    this.rectificationPageSeq = seq;
    const current = () => this.pageActive(snapshot) && seq === this.rectificationPageSeq;
    this.setData({ rectificationLoading: true, rectificationError: '' });
    try {
      const body = await client.listRectifications(this.projectId, this.issueId, beforeRound);
      if (!current()) return;
      const rows = this.displayRectifications(body.rectifications, this.data.issue);
      this.setData({ rectifications: rows.concat(this.data.rectifications),
        rectificationBeforeRound: body.rectificationBeforeRound });
    } catch (error) {
      if (!current()) return;
      if (client.isAccessDenied(error)) return this.denyAndReset(error.message);
      this.setData({ rectificationError: '更早的整改轮次加载失败，可以重试。' });
    } finally {
      if (current()) this.setData({ rectificationLoading: false });
    }
  },
  inputReviewNote(event) { this.setData({ 'reviewForm.note': event.detail.value }); },
  inputReviewBasis(event) { this.setData({ 'reviewForm.basis': event.detail.value }); },
  setReviewOutcome(event) { this.setData({ 'reviewForm.outcome': event.currentTarget.dataset.value }); },
  inputConfirmReason(event) { this.setData({ 'confirmForm.reason': event.detail.value }); },
  setConfirmDecision(event) { this.setData({ 'confirmForm.decision': event.currentTarget.dataset.value }); },
  inputAssignRequirements(event) { this.setData({ 'assignForm.requirements': event.detail.value }); },
  pickAssignDue(event) { this.setData({ 'assignForm.dueAt': String(event.detail.value || '') }); },
  // 只接受本次加载到的候选项下标；展示与提交都取自该行的 label / userId。
  pickWorker(event) {
    const index = Number(event.detail.value);
    const workers = this.data.workers;
    if (!Number.isInteger(index) || index < 0 || index >= workers.length) return;
    this.setData({ workerIndex: index, 'assignForm.workerUserId': workers[index].userId });
  },
  rejectSubmit(message) { this.setData({ saving: false, saveProgress: '', submitError: message }); },

  // 通用写提交：发送前落盘冻结负载（写盘失败零发送），发送后任何失败都保持锁定。
  async write(action, payload, issueId, expectedVersion) {
    if (this.data.saving || this.data.checking || this.data.draftLocked || this.data.draftBlocked) return;
    if (!this.entry || !this.trusted) return this.rejectSubmit('问题入口或可信身份不可用，已停止。');
    if (!this.data.writable.allowed) return this.rejectSubmit(this.data.writable.reason || '问题模块暂不可写。');
    const requestId = this.requestId || uid();
    const frozen = { ...payload, requestId, action, projectId: this.projectId };
    const timestamp = new Date().toISOString();
    const record = { schema: pending.SCHEMA, envId: this.trusted.envId, userId: this.trusted.userId,
      projectId: this.projectId, action, requestId,
      issueId: issueId || null, expectedVersion: expectedVersion || null,
      payload: frozen, state: 'sent', createdAt: timestamp, updatedAt: timestamp };
    try {
      pending.save(record);
    } catch (error) {
      return this.rejectSubmit('本机提交记录无法保存，已停止发送：' + (error.message || '未知原因'));
    }
    this.requestId = requestId;
    this.pendingPayload = frozen;
    this.pendingSent = true;
    const epoch = this.epoch;
    const snapshot = this.snapshot(epoch);
    const scope = scopeOf(snapshot);
    this.setData({ requestId, pendingAction: ACTION_LABELS[action] || action,
      saving: true, submitError: '', saveProgress: '正在提交…', unknownResult: false });
    // ① 业务提交
    try {
      await this.dispatch(action, frozen);
    } catch (error) {
      // R1-a：非当前操作的晚到拒绝不写页面、不触发失权重置（A→B→A 值复原也不复活）。
      if (this.abandoned || !this.operationCurrent(snapshot)) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      // R4-a：迟到失败先识别同请求已验证的终态事实（published=别页核对成功，
      // rejected=别页已按明确拒绝归档）；空槽/换槽不当作成功，无回执仍保持未决。
      const lateOutcome = pending.finishOutcome(requestId, scope, frozen);
      if (lateOutcome === 'published') {
        return this.adoptPublished('同编号结果已核对，未重复提交。');
      }
      if (lateOutcome === 'rejected') {
        return this.adoptRejected('同编号已被服务端明确拒绝归档，本笔未生效。');
      }
      // 已证实未生效的确定性业务拒绝：必须是服务端业务回包（serverRejection 标记）。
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
            submitError: prefix + (error.message || error.code) +
              ' 正在按最新详情刷新；详情刷新只读，不会再次提交派工。' });
          await this.refresh();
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
          '原编号与原负载已保留，请用原编号核对，请勿换号或清除。' });
      return;
    }
    // ② 本机状态持久化。磁盘终结按原作用域照常执行；页面更新另过 operationCurrent
    // 校验（R1-a：A→B→A 值复原或已换请求时，旧成功不套用新页面）。
    const saved = pending.finish(requestId, { state: 'published' }, scope);
    if (this.abandoned || !this.operationCurrent(snapshot)) return;
    if (saved) {
      this.pendingSent = false;
      const assign = action === 'assignRectification';
      this.lastWriteAction = action; // 供后续正常页面入口刷新时按实际显示更新提示
      // 保存成功与详情读回分开提示：此时只确认「已保存」，轮次事实等读回后再展示。
      const patch = { completed: true, saving: false, saveProgress: '', unknownResult: false,
        draftLocked: false, serverConfirmed: false,
        draftNotice: SAVED_NOTICE[action] || '操作已提交。' };
      // 派工成功即清本页派工表单；提交成功即清提交表单与已选照片；
      // 本轮事实改由重读详情呈现，表单不再是证据。
      if (assign) Object.assign(patch, { assignForm: { ...EMPTY_ASSIGN_FORM },
        workers: [], workerIndex: -1, workerError: '' });
      if (action === 'submitRectification') {
        Object.assign(patch, { rectForm: { note: '' }, rectPhoto: null, rectPhotos: [],
          rectError: '', rectProgress: '' });
      }
      this.setData(patch);
      wx.showToast({ title: assign ? '派工已保存'
        : action === 'submitRectification' ? '整改已提交' : '已提交', icon: 'success' });
    } else {
      // R4：区分「同号已 published（别页核对成功）/已 rejected（别页按明确拒绝归档）/
      // 真实写盘失败/槽位已换新请求」。
      const outcome = pending.finishOutcome(requestId, scope, frozen);
      if (outcome === 'published') {
        this.adoptPublished('同编号结果已核对，未重复提交。');
      } else if (outcome === 'rejected') {
        this.adoptRejected('同编号已被服务端明确拒绝归档，本笔未生效。');
      } else if (outcome === 'replaced') {
        this.adoptPublished('服务端已确认本次提交成功；本机槽位已由新请求占用，未改动新请求。');
      } else {
        this.setData({ saving: false, saveProgress: '', unknownResult: false,
          draftLocked: true, completed: false, serverConfirmed: true, submitError: '',
          draftNotice: '服务端已确认本次提交成功；本机记录未能更新，请用原编号核对完成归档，不要换号或清除。' });
      }
    }
    // ③ 后续只读刷新：失败不降级成功事实、不锁死入口，也不再次提交派工
    await this.refreshAfterSuccess(this.epoch, action);
  },
  dispatch(action, payload) {
    if (action === 'reportIssue') return client.report(this.projectId, payload);
    if (action === 'reviewIssue') return client.review(this.projectId, payload);
    if (action === 'confirmIssueExplanation') return client.confirm(this.projectId, payload);
    if (action === 'assignRectification') return client.assign(this.projectId, payload);
    if (action === 'submitRectification') return client.submit(this.projectId, payload);
    if (action === 'decideRectification') return client.decide(this.projectId, payload);
    return Promise.reject(new Error('未知提交动作，已停止。'));
  },
  async loadDetail(epoch) {
    if (this.data.trialOnly) {
      const ctx = await client.getContext(this.projectId, undefined, this.issueId);
      if (this.abandoned || epoch !== this.epoch) return;
      if (ctx.actorUserId !== this.trusted?.userId) return this.denyAndReset('当前账号已变化，请重新进入。');
      this.applyContext(ctx);
    }
    const body = await client.getDetail(this.projectId, this.issueId,
      { limit: 20, paginateRectifications: true });
    if (this.abandoned || epoch !== this.epoch) return;
    this.applyDetail(body);
  },
  // 读回后按「实际能显示的事实」维护提示：保存成功提示固定为「派工已保存」，不升级
  // 为「已按最新详情显示」；轮次与人员/要求/日期一律由详情卡片按实际读回数据展示。
  // 仅当详情缺本笔轮次（无 isCurrent 行或字段不全）时补充只读刷新说明；核对恢复等
  // 路径的「同编号结果已核对」文案不以「已保存」开头，不会被覆盖。
  updateSavedNotice(action) {
    if (!action) return;
    const saved = SAVED_NOTICE[action] || '';
    const notice = this.data.draftNotice || '';
    if (!saved || (notice !== saved && !notice.startsWith(saved))) return;
    if (action === 'assignRectification') {
      const row = (this.data.rectifications || []).find(r => r && r.isCurrent);
      const shown = !!(row && typeof row.workerLabel === 'string' &&
        row.workerLabel.length > 0 && typeof row.requirements === 'string' &&
        row.requirements.length > 0 && typeof row.dueAt === 'string' &&
        row.dueAt.length > 0);
      if (!shown) {
        // 缺本笔轮次：保留「已保存」事实并补充只读刷新说明（不重复追加）。
        if (!notice.includes(ASSIGN_ROUND_MISSING_SUFFIX)) {
          return this.setData({ draftNotice: saved + ASSIGN_ROUND_MISSING_SUFFIX });
        }
        return;
      }
      // 本笔轮次事实已在卡片可见：收缺轮次说明，提示固定为「派工已保存」。
      if (notice !== saved) return this.setData({ draftNotice: saved });
      return;
    }
    // 其余动作保持「派工已保存」原文，不覆盖、不声称已显示。
  },
  async refreshAfterSuccess(epoch, action) {
    // 若前台刷新尚未结束或上次未能确认身份与详情，以新的完整刷新接续本笔成功结果。
    if (!this.data.trialOnly && (this.data.detailRefreshing || this.data.detailStale)) return this.refresh();
    this.setData({ detailRefreshing: true });
    try {
      await this.loadDetail(epoch);
      if (this.abandoned || epoch !== this.epoch) return;
      // 派工/检查成功后按最新状态重读责任师傅候选：已派工即收回首次派工表单。
      await this.loadWorkers(epoch);
      if (this.abandoned || epoch !== this.epoch) return;
      // 此阶段只读，不再提交派工。
      this.updateSavedNotice(action);
    } catch (error) {
      if (this.abandoned || epoch !== this.epoch) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      // 成功提示来自回执；页面单独显示读回状态，成功刷新后即可收起。
      this.setData({ detailRefreshing: false, detailStale: true, error: error.message || '详情暂未刷新。' });
    }
  },
  async submitReview() {
    if (this.data.detailRefreshing || this.data.detailStale) return;
    if (!this.data.actions.review || !this.data.issue || this.data.issue.status !== 'checking') {
      return this.rejectSubmit('当前账号或问题状态不允许管家检查。');
    }
    const form = this.data.reviewForm;
    if (this.data.trialOnly && form.outcome !== 'need_fix') return this.rejectSubmit('本次试件只接受需整改的检查结论。');
    if (form.outcome !== 'no_fix' && form.outcome !== 'need_fix') {
      return this.rejectSubmit('请选择检查结论。');
    }
    if (!textOk(form.note, 1000) || !textOk(form.basis, 1000)) {
      return this.rejectSubmit('请填写检查说明与文字依据，并保持在长度上限内。');
    }
    return this.write('reviewIssue', { issueId: this.issueId,
      expectedVersion: this.data.issue.version, outcome: form.outcome,
      note: form.note.trim(), basis: form.basis.trim() }, this.issueId, this.data.issue.version);
  },
  async submitConfirm() {
    if (this.data.detailRefreshing || this.data.detailStale) return;
    if (!this.data.actions.confirm || !this.data.issue || this.data.issue.status !== 'awaiting_owner') {
      return this.rejectSubmit('当前账号不是当前主业主，或问题状态不允许确认。');
    }
    // 认可说明卡只针对确有本版本无需整改说明的记录；整改提交后的待验收走整改验收卡。
    const explanation = this.data.issue.explanation;
    if (!explanation || explanation.version !== this.data.issue.version) {
      return this.rejectSubmit('当前待验收来自整改提交，请使用「主业主验收本轮整改」。');
    }
    const form = this.data.confirmForm;
    if (this.data.trialOnly && form.decision !== 'accept') return this.rejectSubmit('请核对照片后选择验收通过。');
    if (form.decision !== 'accept' && form.decision !== 'reject') {
      return this.rejectSubmit('请选择认可或仍有异议。');
    }
    if (form.decision === 'reject' && !textOk(form.reason, 500)) {
      return this.rejectSubmit('仍有异议时须填写异议原因。');
    }
    return this.write('confirmIssueExplanation', { issueId: this.issueId,
      expectedVersion: this.data.issue.version, decision: form.decision,
      reason: form.decision === 'reject' ? form.reason.trim() : '' },
    this.issueId, this.data.issue.version);
  },
  // 当前主业主验收本轮整改：仅当本账号是当前主业主、项目可写、问题待主业主验收、
  // 当前轮确有已提交结果时可用；通过与退回共用 write() 的原编号、回执与未决骨架。
  canDecideRectNow() {
    return !!(this.data.canDecideRect && this.data.decideRect &&
      this.data.issue && this.data.issue.status === 'awaiting_owner' &&
      this.data.actions.confirm && this.data.writable.allowed);
  },
  setDecideDecision(event) {
    const value = event.currentTarget.dataset.value;
    if (value !== 'accept' && value !== 'reject') return;
    this.setData({ 'decideForm.decision': value });
  },
  inputDecideReason(event) { this.setData({ 'decideForm.reason': event.detail.value }); },
  async submitDecide() {
    if (this.data.detailRefreshing || this.data.detailStale) return;
    if (!this.canDecideRectNow()) {
      return this.rejectSubmit('当前账号不是本问题当前主业主，或本轮不在待主业主验收状态。');
    }
    const form = this.data.decideForm;
    const decide = this.data.decideRect;
    // 表单必须仍绑定当前问题、当前轮次与所审版本；换轮或内容更新后未重新选择不得提交。
    if (!decide || form.boundIssueId !== this.issueId ||
        form.boundRound !== decide.round || form.boundVersion !== this.data.issue.version) {
      return this.rejectSubmit('待验收内容已变化，请重新选择验收通过或退回。');
    }
    if (form.decision !== 'accept' && form.decision !== 'reject') {
      return this.rejectSubmit('请选择验收通过或填写原因退回。');
    }
    if (form.decision === 'reject' && !textOk(form.reason, 500)) {
      return this.rejectSubmit('退回时须填写原因（不超过 500 字）。');
    }
    // 决定进行中作废在途看图请求：旧链接不得在决定后打开已撤下的影像。
    this.rectMediaSeq = (this.rectMediaSeq || 0) + 1;
    this.setData({ rectMediaLoading: false, rectMediaProgress: '', videoPreview: null });
    return this.write('decideRectification', { issueId: this.issueId,
      expectedVersion: this.data.issue.version, round: decide.round,
      decision: form.decision,
      reason: form.decision === 'reject' ? form.reason.trim() : '' },
    this.issueId, this.data.issue.version);
  },
  // 点击授权影像时才按项目、问题与所点影像取临时链接；列表与普通详情不预取。
  // 当前验收卡与各轮历史行共用这一条通道：每次点击独占本次占用。刷新、换轮、
  // 完成验收、失权、隐藏或离页后旧回包只丢弃，不清掉新点击的占用，也不打开
  // 已撤下轮次或已失效卡片的影像。照片交给系统预览，视频写入页面播放器地址。
  async fetchIssueMedia(mediaMeta, stillCurrent, origin, round) {
    const mediaId = mediaMeta && mediaMeta.id;
    if (!mediaId) return;
    const isVideo = mediaMeta.mediaType === 'video';
    // 页面隐藏或刷新未完成时，旧卡片不得依据未确认状态另开预览。
    if (this.rectMediaHidden || this.rectMediaRefreshing) return;
    if (this.data.rectMediaLoading) return;
    if (this.data.sameIssuePhotos) {
      if (!this.data.canDecideRect || !['original', 'decide'].includes(origin)) return;
      const used = origin === 'original' ? 'trialOriginalClicked' : 'trialRectClicked';
      if (this.data[used]) return;
      this.setData({ [used]: true });
    }
    const seq = (this.rectMediaSeq || 0) + 1;
    this.rectMediaSeq = seq;
    const stale = () => this.abandoned || seq !== this.rectMediaSeq;
    this.setData({ rectMediaLoading: true, rectMediaProgress:
      isVideo ? '正在获取授权视频…' : '正在获取授权照片…',
    rectMediaError: '', videoPreview: null });
    try {
      const binding = origin === 'original' ? { mode: 'issueReport' } : { round };
      const res = await client.mediaAccess(this.projectId, {
        issueId: this.issueId, mediaId, ...binding });
      if (stale()) return;
      if (!stillCurrent()) {
        this.setData({ rectMediaLoading: false, rectMediaProgress: '' });
        return;
      }
      if (origin === 'original' && res.mediaType !== mediaMeta.mediaType) {
        throw new Error('影像类型与登记资料不一致。');
      }
      if (isVideo) {
        // 只把本次授权链接交给页面播放器；播放由原生 video 组件完成。
        this.setData({ videoPreview: { url: res.url, mediaId, origin, round },
          rectMediaLoading: false, rectMediaProgress: '' });
        return;
      }
      if (typeof wx.previewImage !== 'function') {
        this.setData({ rectMediaLoading: false, rectMediaProgress: '',
          rectMediaError: '当前基础库不支持查看照片，请到真机核验。' });
        return;
      }
      wx.previewImage({ urls: [res.url], current: res.url });
      this.setData({ rectMediaLoading: false, rectMediaProgress: '' });
    } catch (error) {
      if (stale()) return;
      if (origin === 'original' && !stillCurrent()) {
        this.setData({ rectMediaLoading: false, rectMediaProgress: '' });
        return;
      }
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      this.setData({ rectMediaLoading: false, rectMediaProgress: '',
        rectMediaError: '影像暂不可查看：' + (error.message || '请稍后重试。') });
    }
  },
  async openOriginalMedia(event) {
    const dataset = (event && event.currentTarget && event.currentTarget.dataset) || {};
    const issue = this.data.issue;
    const mediaIn = row => row && Array.isArray(row.originalMedia)
      ? row.originalMedia.find(media => media && media.id === dataset.id) : null;
    if (!dataset.id || !issue || issue.id !== this.issueId) return;
    const item = mediaIn(issue);
    if (!item || (item.mediaType !== 'image' && item.mediaType !== 'video')) return;
    if (this.data.originalReportTrial) {
      if (!this.data.canViewOriginalTrialPhoto || this.data.originalReportViewed ||
          this.rectMediaHidden || this.rectMediaRefreshing ||
          this.data.rectMediaLoading || issue.status !== 'checking' || issue.version !== 1 ||
          item.mediaType !== 'image' || item.source !== 'camera') return;
      this.setData({ originalReportViewed: true });
    }
    return this.fetchIssueMedia(item, () => {
      const current = this.data.issue;
      const media = mediaIn(current);
      return !!(current && current.id === issue.id && this.issueId === issue.id &&
        current.version === issue.version && media && media.mediaType === item.mediaType);
    }, 'original');
  },
  // 当前主业主验收卡的本轮照片／视频：回包仍须属于本账号的待验收轮次且所审版本未变。
  async openRectMedia(event) {
    const mediaId = event.currentTarget.dataset.id;
    const row = this.data.decideRect;
    if (!mediaId || !row) return;
    const item = (row.media || []).find(media => media.id === mediaId);
    if (!item || (item.mediaType !== 'image' && item.mediaType !== 'video')) return;
    const round = row.round;
    const version = this.data.issue.version;
    return this.fetchIssueMedia(item, () => {
      const current = this.data.decideRect;
      return !!(this.data.canDecideRect && current && current.round === round &&
        this.data.issue && this.data.issue.version === version);
    }, 'decide', round);
  },
  // 各轮已提交照片／视频：按点击时的轮次与影像编号核对仍在该轮提交里；轮次撤下、
  // 影像换绑或页面已失去访问权时不预览。已关闭问题的历史轮次同样可查看。
  async openRoundMedia(event) {
    const dataset = (event && event.currentTarget && event.currentTarget.dataset) || {};
    const mediaId = dataset.id;
    if (!mediaId || dataset.round === undefined || dataset.round === '') return;
    const round = Number(dataset.round);
    if (!Number.isInteger(round)) return;
    const item = this.roundMediaItem(round, mediaId);
    if (!item || (item.mediaType !== 'image' && item.mediaType !== 'video')) return;
    return this.fetchIssueMedia(item, () => !!this.roundMediaItem(round, mediaId),
      'history', round);
  },
  // 只在轮次行仍保留、该影像仍绑定本轮提交时返回影像；不看是否当前轮。
  roundMediaItem(round, mediaId) {
    const row = (this.data.rectifications || []).find(item => item && item.round === round);
    const item = row && row.submission &&
      (row.submission.media || []).find(media => media.id === mediaId);
    return item || null;
  },
  // 管家派工：本页只对「已判定需整改且尚无轮次」的问题开放；版本取本次详情读到的值，
  // 责任师傅只提交 getMembers 返回的 userId。重复点击由 saving 与未决槽位共同拦住，
  // 同一请求编号不会生成第二轮派工。
  async submitAssign() {
    if (this.data.saving || this.data.checking || this.data.draftLocked || this.data.draftBlocked ||
        this.data.detailRefreshing || this.data.detailStale) return;
    // 同一笔已确认保存后必须先开新编号，不能拿已成功的编号再发第二轮派工。
    if (this.data.completed) {
      return this.rejectSubmit('上一笔已保存；请先点「开启新的一笔（新编号）」再继续派工。');
    }
    if (!this.data.canAssign || !this.assignable(this.data.issue, this.data.rectifications)) {
      return this.rejectSubmit('当前账号不是本项目管家、项目暂不可写，或该问题不在可派工/重新派工状态。');
    }
    const form = this.data.assignForm;
    // 提交前再次核对草稿仍绑定原问题与本次拟建轮次；换轮后未重填不得发送。
    const targetRound = this.assignTargetRound(this.data.issue);
    if (form.boundIssueId !== this.issueId || form.boundRound !== targetRound) {
      return this.rejectSubmit('待建立轮次已变化，请按当前轮重新填写整改要求、日期与责任师傅。');
    }
    if (!textOk(form.requirements, 1000)) {
      return this.rejectSubmit('请填写整改要求（不超过 1000 字）。');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(form.dueAt || '')) {
      return this.rejectSubmit('请选择约定完成日期。');
    }
    if (!this.data.workers.some(row => row.userId === form.workerUserId)) {
      return this.rejectSubmit('请选择本项目在册的责任师傅。');
    }
    return this.write('assignRectification', { issueId: this.issueId,
      expectedVersion: this.data.issue.version, requirements: form.requirements.trim(),
      dueAt: form.dueAt, workerUserId: form.workerUserId },
    this.issueId, this.data.issue.version);
  },
  rectReject(message) {
    this.setData({ rectSaving: false, rectProgress: '', rectError: message });
  },
  inputRectNote(event) {
    // 本笔内容冻结后（准备/上传/确认在途）及原笔待核时，说明不可再改：
    // 页面说明必须与原请求一致；首次落盘失败后 rectSaving 为假，恢复可编辑。
    if (this.data.rectSaving || this.data.draftLocked || this.data.draftBlocked) return;
    const issue = this.data.issue;
    // 说明自输入时绑定当前轮次：同轮普通刷新保留，切轮时随旧材料一起撤下。
    this.setData({ rectForm: { ...this.data.rectForm,
      note: event.detail.value, boundRound: issue ? issue.currentRound : null } });
  },
  // 只允许一张照片：现场拍摄、相册或文件三选一；均沿用既有压缩、时间水印与上传链，
  // 处理失败保留原素材。现场拍摄取拍摄时间；相册／文件在选择阶段只压缩，上传时间
  // 留到首次明确提交时取一次（见 submitRect）。
  // 选择器打开到替换处理结束期间独占提交：旧照片在这段时间内不得被发送；取消或
  // 失败则保留原照片与说明，由师傅决定是否提交。处理结果只回填仍属于本页、本轮且
  // 仍有提交资格的页面；已提交、已离页、失权或换轮时丢弃。
  chooseRectPhoto() { return this.pickRectPhoto('camera'); },
  chooseRectPhotoFromAlbum() { return this.pickRectPhoto('album'); },
  chooseRectPhotoFromFile() { return this.pickRectPhoto('file'); },
  chooseRectVideo() { return this.pickRectVideo('camera'); },
  chooseRectVideoFromAlbum() { return this.pickRectVideo('album'); },
  chooseRectVideoFromFile() { return this.pickRectVideo('file'); },
  async pickRectPhoto(source) {
    if (this.data.trialOnly && source !== 'camera') return this.rectReject('本次试件只接受一张现场照片。');
    if (this.data.draftLocked || this.data.draftBlocked) {
      return this.setData({ mediaNotice:
        '原提交结果待核对：请先点「继续本笔媒体提交」，不能更换素材或说明。' });
    }
    if (this.data.rectSaving || this.data.rectPicking || this.data.detailRefreshing) return;
    if (this.data.detailStale) {
      return this.rectReject('详情刷新失败，请先点「重新刷新」成功后再选择照片。');
    }
    if (!this.canSubmitRectNow()) {
      return this.rectReject('当前账号不是本轮整改责任人，或问题不在可提交状态。');
    }
    const startRound = this.data.issue ? this.data.issue.currentRound : null;
    const startIssueId = this.issueId;
    const pickSeq = (this.rectPickSeq || 0) + 1;
    this.rectPickSeq = pickSeq;
    // 选择目标：同目标普通刷新不清除占用；换轮、失权、离页或新选择才作废。
    this.rectPickTarget = { issueId: startIssueId, round: startRound };
    const stillPicking = () => !this.abandoned && pickSeq === this.rectPickSeq;
    const finishPick = patch => {
      if (!stillPicking()) return;
      this.rectPickTarget = null;
      this.setData(patch);
    };
    const actionLabel = source === 'camera' ? '拍摄' : '选择';
    const timeLabel = source === 'camera' ? '拍摄' : '上传';
    const pickLabel = source === 'camera' ? '拍摄' : (source === 'album' ? '从相册选择' : '从文件选择');
    this.setData({ rectPicking: true, rectError: '', rectProgress: '' });
    try {
      const items = source === 'camera'
        ? await siteMedia.capture('image') : await siteMedia.pickPhoto(source);
      if (!stillPicking()) return;
      if (!items.length) return finishPick({ rectPicking: false });
      this.setData({ rectProgress: source === 'camera'
        ? '正在压缩并加注拍摄时间…' : '正在压缩所选照片…' });
      // 相册／文件只压缩；水印与上传时间在首次提交时确定，避免把选图时间当成上传时间。
      const prepared = source === 'camera'
        ? await siteMedia.processPhoto(items[0]) : await siteMedia.compressPhoto(items[0]);
      if (!stillPicking()) return;
      if (this.issueId !== startIssueId || !this.data.issue ||
          this.data.issue.currentRound !== startRound || !this.canSubmitRectNow()) {
        return finishPick({ rectPicking: false, rectProgress: '',
          rectError: actionLabel + '处理期间页面、轮次或资格已变化：本次结果不回填；' +
            '请按当前轮次要求重新' + (source === 'camera' ? '拍摄' : '选择') + '并填写。' });
      }
      const camera = source === 'camera';
      const capturedAt = items[0].capturedAt;
      finishPick({ rectPicking: false, rectProgress: '', rectError: '', rectPhoto: {
        clientKey: items[0].id, path: prepared.path, source, mediaType: 'image',
        sourceLabel: camera ? '现场照片' : (source === 'album' ? '相册照片' : '文件照片'),
        timeLabel, timeText: camera ? capturedAt : '',
        summary: camera
          ? prepared.bytes + ' 字节，拍摄时间 ' + capturedAt : '上传时间在提交时记录',
        processed: camera,
        boundRound: startRound, boundIssueId: startIssueId,
        declared: camera ? { mediaType: 'image', contentType: prepared.contentType,
          bytes: prepared.bytes, durationSeconds: 0, capturedAt }
          : { mediaType: 'image', contentType: 'image/jpeg', durationSeconds: 0 }
      } });
    } catch (error) {
      if (!stillPicking()) return;
      const message = (error && (error.errMsg || error.message)) || '';
      // 用户取消选择：保留已有照片与说明，不当作处理错误，也不发起任何上传。
      if (/cancel/i.test(message)) return finishPick({ rectPicking: false, rectProgress: '' });
      finishPick({ rectPicking: false, rectProgress: '', rectError: '照片处理失败：' +
        (error.message || '请重试。') + '；' +
        (this.data.rectPhoto
          ? '原已选照片保留，可重试处理或直接提交。'
          : '尚未保留照片，请重新' + pickLabel + '后再提交。') });
    }
  },
  // 多照片：每轮最多 9 张，逐张处理并保留来源与时间；第 10 张在选择器打开前
  // 直接拦截，处理回包后按最新列表再核一次。视频仍为单段，选中视频会替换整组照片。
  addRectPhoto() { return this.pickNewRectPhoto('camera', 'add', -1); },
  addRectPhotoFromAlbum() { return this.pickNewRectPhoto('album', 'add', -1); },
  addRectPhotoFromFile() { return this.pickNewRectPhoto('file', 'add', -1); },
  replaceRectPhoto(event) {
    const dataset = (event && event.currentTarget && event.currentTarget.dataset) || {};
    const source = dataset.source === 'album' || dataset.source === 'file'
      ? dataset.source : 'camera';
    return this.pickNewRectPhoto(source, 'replace', Number(dataset.index));
  },
  removeRectPhoto(event) {
    const dataset = (event && event.currentTarget && event.currentTarget.dataset) || {};
    const index = Number(dataset.index);
    if (this.data.rectSaving || this.data.rectPicking || this.data.detailRefreshing) return;
    if (this.data.draftLocked || this.data.draftBlocked) {
      return this.setData({ mediaNotice:
        '原提交结果待核对：请先点「继续本笔媒体提交」，不能更换本组照片。' });
    }
    const photos = Array.isArray(this.data.rectPhotos) ? this.data.rectPhotos : [];
    if (!Number.isInteger(index) || index < 0 || index >= photos.length) return;
    const next = photos.filter((item, i) => i !== index);
    if (!next.length && !this.data.rectPhoto) return;
    this.setData({ rectPhotos: next,
      rectPhoto: next.length ? next[next.length - 1] : null, rectError: '' });
  },
  async pickNewRectPhoto(source, mode, replaceIndex) {
    if (this.data.trialOnly && (source !== 'camera' || (mode === 'add' && this.data.rectPhotos.length))) {
      return this.rectReject('本次试件只接受一张现场照片。');
    }
    if (this.data.draftLocked || this.data.draftBlocked) {
      return this.setData({ mediaNotice:
        '原提交结果待核对：请先点「继续本笔媒体提交」，不能更换本组照片。' });
    }
    if (this.data.rectSaving || this.data.rectPicking || this.data.detailRefreshing) return;
    if (this.data.detailStale) {
      return this.rectReject('详情刷新失败，请先点「重新刷新」成功后再选择照片。');
    }
    if (!this.canSubmitRectNow()) {
      return this.rectReject('当前账号不是本轮整改责任人，或问题不在可提交状态。');
    }
    const photos = Array.isArray(this.data.rectPhotos) ? this.data.rectPhotos : [];
    if (mode === 'add' && photos.length >= 9) {
      return this.setData({ rectError: '每轮最多提交 9 张照片；已保留当前 ' + photos.length +
        ' 张，请先移除一张再添加。' });
    }
    if (mode === 'replace' && (!Number.isInteger(replaceIndex) ||
        replaceIndex < 0 || replaceIndex >= photos.length)) return;
    const startRound = this.data.issue ? this.data.issue.currentRound : null;
    const startIssueId = this.issueId;
    const startKeys = photos.map(item => item.clientKey);
    const pickSeq = (this.rectPickSeq || 0) + 1;
    this.rectPickSeq = pickSeq;
    this.rectPickTarget = { issueId: startIssueId, round: startRound };
    const stillPicking = () => !this.abandoned && pickSeq === this.rectPickSeq;
    const finishPick = patch => {
      if (!stillPicking()) return;
      this.rectPickTarget = null;
      this.setData(patch);
    };
    const camera = source === 'camera';
    const timeLabel = camera ? '拍摄' : '上传';
    const pickLabel = camera ? '拍摄' : (source === 'album' ? '从相册选择' : '从文件选择');
    this.setData({ rectPicking: true, rectError: '', rectProgress: '' });
    try {
      const items = camera ? await siteMedia.capture('image') : await siteMedia.pickPhoto(source);
      if (!stillPicking()) return;
      if (!items.length) return finishPick({ rectPicking: false });
      this.setData({ rectProgress: camera ? '正在压缩并加注拍摄时间…' : '正在压缩所选照片…' });
      const prepared = camera
        ? await siteMedia.processPhoto(items[0]) : await siteMedia.compressPhoto(items[0]);
      if (!stillPicking()) return;
      const current = this.data.rectPhotos || [];
      const sameList = current.length === startKeys.length &&
        current.every((item, i) => item.clientKey === startKeys[i]);
      if (this.issueId !== startIssueId || !this.data.issue ||
          this.data.issue.currentRound !== startRound || !this.canSubmitRectNow() || !sameList) {
        return finishPick({ rectPicking: false, rectProgress: '',
          rectError: (camera ? '拍摄' : '选择') + '处理期间页面、轮次、照片列表或资格已变化：' +
            '本次结果不回填；请按当前轮次重新' + (camera ? '拍摄' : '选择') + '。' });
      }
      if (mode === 'add' && current.length >= 9) {
        return finishPick({ rectPicking: false, rectProgress: '',
          rectError: '处理期间已凑满 9 张：本次结果未加入，已有照片保留。' });
      }
      const capturedAt = items[0].capturedAt;
      const photo = {
        clientKey: items[0].id, path: prepared.path, source, mediaType: 'image',
        sourceLabel: camera ? '现场照片' : (source === 'album' ? '相册照片' : '文件照片'),
        timeLabel, timeText: camera ? capturedAt : '',
        summary: camera ? prepared.bytes + ' 字节，拍摄时间 ' + capturedAt
          : '上传时间在提交时记录',
        processed: camera, boundRound: startRound, boundIssueId: startIssueId,
        declared: camera ? { mediaType: 'image', contentType: prepared.contentType,
          bytes: prepared.bytes, durationSeconds: 0, capturedAt }
          : { mediaType: 'image', contentType: 'image/jpeg', durationSeconds: 0 }
      };
      const next = mode === 'replace'
        ? current.map((item, i) => (i === replaceIndex ? photo : item))
        : current.concat(photo);
      finishPick({ rectPicking: false, rectProgress: '', rectError: '',
        rectPhotos: next, rectPhoto: next[next.length - 1] });
    } catch (error) {
      if (!stillPicking()) return;
      const message = (error && (error.errMsg || error.message)) || '';
      if (/cancel/i.test(message)) return finishPick({ rectPicking: false, rectProgress: '' });
      finishPick({ rectPicking: false, rectProgress: '', rectError: '照片处理失败：' +
        (error.message || '请重试。') + '；已选照片保留，可重试处理或直接提交。' });
    }
  },
  // 单段视频：现场录制、相册或文件。均压缩并核实压缩后时长，视频不烧画面水印；
  // 现场录制用录制时间，相册／文件的上传时间在首次明确提交时冻结（见 submitRect）。
  // 视频与照片二选一，选中即替换旧素材；超长或时长不可核实停在本页，保留原素材与说明。
  async pickRectVideo(source = 'camera') {
    if (this.data.trialOnly) return this.rectReject('本次试件只接受一张现场照片。');
    const camera = source === 'camera';
    if (this.data.draftLocked || this.data.draftBlocked) {
      return this.setData({ mediaNotice:
        '原提交结果待核对：请先点「继续本笔媒体提交」，不能更换素材或说明。' });
    }
    if (this.data.rectSaving || this.data.rectPicking || this.data.detailRefreshing) return;
    if (this.data.detailStale) {
      return this.rectReject('详情刷新失败，请先点「重新刷新」成功后再' +
        (camera ? '录制' : '选择') + '视频。');
    }
    if (!this.canSubmitRectNow()) {
      return this.rectReject('当前账号不是本轮整改责任人，或问题不在可提交状态。');
    }
    const currentPhotos = Array.isArray(this.data.rectPhotos) ? this.data.rectPhotos : [];
    if (currentPhotos.length > 1) {
      return this.rectReject('已选 ' + currentPhotos.length + ' 张照片；视频与照片二选一，' +
        '请先逐张移除照片后再录制或选择视频。');
    }
    const startRound = this.data.issue ? this.data.issue.currentRound : null;
    const startIssueId = this.issueId;
    const pickSeq = (this.rectPickSeq || 0) + 1;
    this.rectPickSeq = pickSeq;
    this.rectPickTarget = { issueId: startIssueId, round: startRound };
    const stillPicking = () => !this.abandoned && pickSeq === this.rectPickSeq;
    const finishPick = patch => {
      if (!stillPicking()) return;
      this.rectPickTarget = null;
      this.setData(patch);
    };
    const pickLabel = camera ? '录制' : (source === 'album' ? '从相册选择' : '从文件选择');
    this.setData({ rectPicking: true, rectError: '',
      rectProgress: camera ? '正在打开相机…' : '正在打开选择器…' });
    try {
      const items = camera
        ? await siteMedia.capture('video') : await siteMedia.pickVideo(source);
      if (!stillPicking()) return;
      if (!items.length) return finishPick({ rectPicking: false, rectProgress: '' });
      this.setData({ rectProgress: '正在压缩并核实视频时长…' });
      const processed = await siteMedia.processVideo(items[0]);
      if (!stillPicking()) return;
      if (this.issueId !== startIssueId || !this.data.issue ||
          this.data.issue.currentRound !== startRound || !this.canSubmitRectNow()) {
        return finishPick({ rectPicking: false, rectProgress: '',
          rectError: (camera ? '录制' : '选择') + '处理期间页面、轮次或资格已变化：本次结果不回填；' +
            '请按当前轮次要求重新' + (camera ? '录制' : '选择') + '并填写。' });
      }
      const capturedAt = items[0].capturedAt;
      finishPick({ rectPicking: false, rectProgress: '', rectError: '', rectPhotos: [], rectPhoto: {
        clientKey: items[0].id, path: processed.path, source, mediaType: 'video', sourceLabel: camera ? '现场视频' : (source === 'album' ? '相册视频' : '文件视频'),
        timeLabel: camera ? '录制' : '上传',
        timeText: camera ? capturedAt : '',
        durationSeconds: processed.durationSeconds, bytes: processed.bytes,
        summary: processed.durationSeconds + ' 秒，' +
          (camera ? '录制时间 ' + capturedAt : '上传时间在提交时记录'),
        processed: camera,
        boundRound: startRound, boundIssueId: startIssueId,
        declared: camera
          ? { mediaType: 'video', contentType: processed.contentType,
            bytes: processed.bytes, durationSeconds: processed.durationSeconds, capturedAt }
          : { mediaType: 'video', contentType: processed.contentType,
            bytes: processed.bytes, durationSeconds: processed.durationSeconds }
      } });
    } catch (error) {
      if (!stillPicking()) return;
      const message = (error && (error.errMsg || error.message)) || '';
      if (/cancel/i.test(message)) return finishPick({ rectPicking: false, rectProgress: '' });
      finishPick({ rectPicking: false, rectProgress: '', rectError: '视频处理失败：' +
        (error.message || '请重试。') + '；' +
        (this.data.rectPhoto
          ? '原已选素材保留，可重试处理或直接提交。'
          : '尚未保留视频，请重新' + pickLabel + '后再提交。') });
    }
  },
  // 责任师傅提交当前轮整改：素材自选取时绑定原账号/项目/问题/轮次；媒体阶段
  // （准备→上传→独立确认）各步落盘到本机槽位（原编号原尝试），离页重进可继续
  // 同一笔或保留待核；业务提交沿用 write() 既有编号/未决锁定/核对骨架。
  // 本机关键阶段落盘失败即停在该步，不再上传、确认或提交业务；恢复时先按当前
  // 资格分流：资格未知或项目停写只做只读查询，绝不触发首次写入的媒体确认。
  async submitRect(event) {
    if (this.data.rectSaving || this.data.saving || this.data.checking) return;
    // 普通提交与「继续本笔媒体提交」共用内部逻辑，但只有后者能恢复已冻结的原笔。
    const explicitContinue = !!(event && event.continueOriginal === true);
    // 详情刷新未完成：资格与轮次还没核实，不能提交当前照片。
    if (this.data.detailRefreshing) {
      return this.rectReject('正在刷新详情，核实完成前不能提交；请稍后重试。');
    }
    // 选择器打开到替换处理结束期间独占：旧照片不得在此期间被发送。
    if (this.data.rectPicking) {
      return this.rectReject('正在处理新选择的照片，完成前不能提交；请等待处理结束，' +
        '或取消后明确提交原照片。');
    }
    if (!this.entry || !this.trusted) return this.rectReject('问题入口或可信身份不可用，已停止。');
    const isPlaceholder = record => {
      const payload = record && record.payload;
      return !!(record && record.action === 'submitRectification' && payload &&
        Array.isArray(payload.media) && payload.media.length > 0 &&
        !pending.rectificationPayloadComplete(record));
    };
    const stopReason = () => (this.data.writable && !this.data.writable.allowed
      ? this.data.writable.reason || '项目当前不可写'
      : '当前账号资格未知或不是本轮责任人');
    // 原上传尝试只读核对：确认已固化时取回上传坐标（asset.fileID）用于业务提交；
    // 未确认/查无结果保留原尝试待核，不盲目重传（查无结果不证明旧写未发生）。
    const resolveAttempt = async (reqId, uploadId) => {
      const result = await client.issueMediaUploadResult(this.projectId, {
        requestId: reqId, uploadId });
      if (result.found === true && result.status === 'confirmed') {
        const coordinate = result.uploadFileID || result.fileID;
        if (!coordinate) {
          return { confirmed: false,
            reason: '原照片已确认但暂未核实到文件坐标：请稍后重试核对，不要重新拍摄。' };
        }
        return { confirmed: true, fileID: coordinate };
      }
      return { confirmed: false, reason: '原上传尝试尚未确认（' +
        (result.reason || result.state || '结果未知') + '）：原尝试已保留，' +
        '请稍后在原编号下重试核对；确认前请勿重新拍摄上传。' };
    };

    const pendingRec = this.currentPending();
    // 普通提交事件遇到已冻结的原笔：不进入恢复分支、不发任何请求，原编号与原负载
    // 保持原样；只有明确点击「继续本笔媒体提交」才允许恢复该笔。
    if (pendingRec && pendingRec.action === 'submitRectification' && !explicitContinue) {
      return this.setData({ rectSaving: false, rectProgress: '',
        ...(this.data.draftLocked ? {} : {
          draftLocked: true, unknownResult: true, mediaResumable: true, canResend: false,
          mediaNotice: '原提交结果待核对：请点「继续本笔媒体提交」按原笔继续，' +
            '普通提交不会恢复或改写该笔。' }) });
    }
    // 恢复前早退的说明一律写到锁定卡可见的 mediaNotice（rectError 在锁定态不可见），
    // 并按当前事实收起不可执行的继续/重发按钮，不推荐隐藏入口。
    const showMediaState = (notice, resumable, resendable) => this.setData({
      rectSaving: false, rectProgress: '', rectError: '',
      draftLocked: true, unknownResult: true,
      mediaResumable: resumable === true, canResend: resendable === true,
      mediaNotice: notice });
    // 多照片整组恢复：只由「继续本笔媒体提交」进入，按原编号逐张核对/推进，
    // 已确认项跳过，全部确认后才发送一次业务提交。
    if (explicitContinue && pendingRec && pendingRec.action === 'submitRectification' &&
        pendingRec.payload && Array.isArray(pendingRec.payload.media) &&
        pendingRec.payload.media.length > 1 && isPlaceholder(pendingRec)) {
      return this.runRectBatch(pendingRec);
    }
    const mediaAttempt = pendingRec && pendingRec.action === 'submitRectification' &&
      pending.validMediaAttempt(pendingRec.mediaAttempt) ? pendingRec.mediaAttempt : null;
    if (pendingRec && pendingRec.action === 'submitRectification' && !mediaAttempt &&
        isPlaceholder(pendingRec)) {
      // 占位负载但没有可核对的上传尝试：无法判断当时进度，只保留原编号与已有事实。
      return showMediaState('本机缺少原上传尝试记录，无法判断当时是否已上传或确认；' +
        '原编号与原负载保持不变，请只用「用原编号核对结果」查询，不要重传或换号。', false, false);
    }
    if (mediaAttempt) {
      const issue = this.data.issue;
      // 恢复前核对原账号、项目、问题和轮次：原账号/项目由槽位作用域保证；错误问题、
      // 完整业务负载或轮次不符时只保留待核，不修改磁盘原负载、不发业务请求。
      if (pendingRec.issueId !== this.issueId || pendingRec.payload.issueId !== this.issueId) {
        return showMediaState('原提交尝试属于其他问题，原编号与原负载保留待核：本页不修改原记录，' +
          '请回到原问题继续或用原编号核对。', false, false);
      }
      if (!isPlaceholder(pendingRec)) {
        return showMediaState('原笔完整业务负载已冻结，可能已发出业务提交；本页不按媒体继续，' +
          '请用「用原编号核对结果」核对。', false, true);
      }
      if (issue && issue.currentRound !== mediaAttempt.round) {
        return showMediaState('原提交尝试属于第 ' + mediaAttempt.round + ' 轮，当前问题已是第 ' +
          issue.currentRound + ' 轮；原尝试保留待核，不回填新轮次。', false, false);
      }
      const requestId = pendingRec.requestId;
      const scope = this.scope();
      // 恢复前先按当前页面事实判断资格与可写：未知或停写时只允许查询。
      const eligible = this.canSubmitRectNow();
      const epoch = this.epoch;
      const snapshot = this.snapshot(epoch);
      this.requestId = requestId;
      this.setData({ requestId, rectSaving: true, rectError: '',
        mediaNotice: '', canResend: false,
        rectProgress: eligible ? '正在按原编号继续原上传尝试…' : '正在按原编号只读核对…' });
      const lockPending = notice => this.setData({ rectSaving: false, rectProgress: '',
        draftLocked: true, unknownResult: true, mediaResumable: true,
        canResend: false, mediaNotice: notice });
      let attempt = { ...mediaAttempt };
      const persist = next => {
        if (!pending.saveMediaAttempt(requestId, scope, next)) return false;
        attempt = next;
        return true;
      };
      // 跨异步等待后的重新判断：等待期间同页可能经正常刷新取得最新的账号、项目、问题、
      // 轮次、责任资格与可写状态。除页面当前轮次的资格外，还必须与本次操作开始时固定的
      // 原问题、原轮次一致——同一师傅被改派到新轮后，旧轮回包不得继续上传/确认/提交。
      const operationRound = mediaAttempt.round;
      const proceedBlocked = () => {
        if (this.abandoned || !this.operationCurrent(snapshot)) {
          return '身份、项目或本次请求已变化：已停止';
        }
        const current = this.data.issue;
        if (!current || current.id !== this.issueId) return '当前问题已变化：已停止';
        if (current.currentRound !== operationRound) {
          return '原提交尝试属于第 ' + operationRound + ' 轮，页面当前已是第 ' +
            current.currentRound + ' 轮：已停止';
        }
        if (!this.canSubmitRectNow()) {
          return '当前账号资格、问题轮次或项目可写状态已变化：已停止';
        }
        return '';
      };
      // 迟到回包允许保存已发生的原笔事实，但发现换轮/资格变化后不再发起后续写入。
      const roundKeepNote = '原编号与第 ' + operationRound +
        ' 轮已取得的事实保留；原尝试不会移到新轮，也不会为新轮发送过时请求。';
      // 取得发送资格：同步核对磁盘原请求、原尝试与前一阶段，只允许一个页面推进到 sending。
      const claimSending = next => {
        if (!pending.claimMediaUpload(requestId, scope, next)) return false;
        attempt = next;
        return true;
      };
      try {
        // ① 资格未知或项目停写：恢复只能查询——不确认、不上传、不写盘、不提交业务。
        if (!eligible) {
          if (attempt.phase === 'preparing') {
            return lockPending('当前' + stopReason() + '，恢复只能查询；原上传尝试尚未取得上传编号，' +
              '本机没有可按上传编号查询的事实。原编号与已有事实保留，待恢复责任资格与可写状态后再继续。');
          }
          const resolved = await resolveAttempt(requestId, attempt.uploadId);
          if (this.abandoned || !this.operationCurrent(snapshot)) return;
          return lockPending((resolved.confirmed
            ? '原照片已确认（服务端上传坐标已核实）' : resolved.reason) +
            '；但' + stopReason() + '，暂不能继续业务提交。原编号与原负载保持不变，' +
            '待恢复后可再点「继续本笔媒体提交」。');
        }
        // ② 上传意图已请求但回包丢失：按原编号、原文件标识重新准备同一意图（服务端幂等），
        // 再原样上传原照片；不换号、不换文件标识。
        if (attempt.phase === 'preparing') {
          this.setData({ rectProgress: '正在恢复原上传意图…' });
          const prepared = await client.prepareIssueMedia(this.projectId, {
            issueId: this.issueId, requestId, clientKey: attempt.clientKey,
            submissionRequestId: requestId, round: attempt.round,
            declared: { ...pendingRec.payload.declared }
          });
          if (this.abandoned || !this.operationCurrent(snapshot)) return;
          if (!persist({ ...attempt, phase: 'prepared', uploadId: prepared.uploadId,
            cloudPath: prepared.cloudPath, fileID: null })) {
            return lockPending('本机原上传尝试的进度已变化或未能保存，本页已停止：未上传、未确认、未提交业务。' +
              '原编号与已有事实保留；如另一页仍在继续，请以该页为准。');
          }
        }
        // ③ 意图已签发但本机没有上传进度：先取得发送资格，再上传原照片。
        // 旧版本记录没有本机照片路径时不猜测上传，交由 ④ 按原意图核对确认。
        if (attempt.phase === 'prepared') {
          const blocked = proceedBlocked();
          if (blocked) {
            return lockPending(blocked + '，未发起上传、独立确认或业务提交。' + roundKeepNote);
          }
          if (!claimSending({ ...attempt, phase: 'sending', fileID: null })) {
            return lockPending('本机原上传尝试的发送资格已由其他页面取得或无法保存，本页已停止：' +
              '未上传、未确认、未提交业务。原编号与已有事实保留；如另一页仍在继续，请以该页为准。');
          }
          if (attempt.path) {
            this.setData({ rectProgress: '正在上传原照片…' });
            let uploadedId;
            try {
              uploadedId = await siteMedia.upload(attempt.cloudPath, attempt.path, this.entry.envId);
            } catch (uploadError) {
              if (this.abandoned || !this.operationCurrent(snapshot)) return;
              if (!persist({ ...attempt, phase: 'upload-unknown', fileID: null })) {
                return lockPending('照片上传结果未知，且本机进度未能保存，已停止：未确认、未提交业务。原编号保留。');
              }
              const resolved = await resolveAttempt(requestId, attempt.uploadId);
              if (this.abandoned || !this.operationCurrent(snapshot)) return;
              if (!resolved.confirmed) {
                return lockPending('照片上传结果未知：' + (uploadError.message || '上传回包丢失') +
                  '。' + resolved.reason + '（本机临时照片可能已失效；不会自动重传。）');
              }
              uploadedId = resolved.fileID;
            }
            if (this.abandoned || !this.operationCurrent(snapshot)) return;
            // 上传已成功但坐标未落盘：停在此步，不继续确认或业务提交。
            if (!persist({ ...attempt, phase: 'uploaded', fileID: uploadedId })) {
              return lockPending('照片已上传，但本机未能保存上传坐标，已停止：未发起影像确认，' +
                '也未提交整改业务。原编号保留，请退出重进后用「继续本笔媒体提交」继续；不会重新上传。');
            }
          }
        }
        // ④ 已占用上传、可能已发生：只由服务端按意图坐标读取已上传对象完成确认，
        // 本页不重传；确认失败保留待核。
        if (attempt.phase === 'sending') {
          const blocked = proceedBlocked();
          if (blocked) {
            return lockPending(blocked + '，未发起独立确认或业务提交。' + roundKeepNote);
          }
          this.setData({ rectProgress: '正在完成影像服务端确认…' });
          let confirmed;
          try {
            confirmed = await client.confirmIssueMedia(this.projectId, {
              action: 'confirmSiteMediaUpload', requestId, uploadId: attempt.uploadId,
              mode: 'rectification', issueId: this.issueId, round: attempt.round });
          } catch (confirmError) {
            if (this.abandoned || !this.operationCurrent(snapshot)) return;
            return lockPending('照片上传结果尚未核实，暂不能完成确认：' +
              (confirmError.message || '确认失败') +
              '。原编号、原上传尝试与原照片保留；未重新上传、未提交业务，可稍后重试核对。');
          }
          if (this.abandoned || !this.operationCurrent(snapshot)) return;
          const coordinate = confirmed.uploadFileID || confirmed.fileID;
          if (!coordinate) {
            return lockPending('影像确认已收到但未取得服务端上传坐标，保持原笔待核。');
          }
          if (!persist({ ...attempt, phase: 'confirmed', fileID: coordinate })) {
            return lockPending('照片已确认，但本机未能保存确认坐标，已停止：未提交整改业务。' +
              '原编号保留，请退出重进后继续。');
          }
        }
        // ⑤ 已取得上传坐标、独立确认未送达：按原上传编号与已保存坐标走同号幂等确认。
        if (attempt.phase === 'uploaded') {
          if (!attempt.fileID) {
            return lockPending('原上传坐标未保存，无法按原坐标确认；原上传尝试保留待核，不会重新上传。');
          }
          const blocked = proceedBlocked();
          if (blocked) {
            return lockPending(blocked + '，未发起独立确认或业务提交。' + roundKeepNote);
          }
          this.setData({ rectProgress: '正在完成影像服务端确认…' });
          let confirmed;
          try {
            confirmed = await client.confirmIssueMedia(this.projectId, {
              action: 'confirmSiteMediaUpload', requestId, uploadId: attempt.uploadId,
              fileID: attempt.fileID, mode: 'rectification', issueId: this.issueId,
              round: attempt.round });
          } catch (confirmError) {
            if (this.abandoned || !this.operationCurrent(snapshot)) return;
            return lockPending('照片确认未完成：' + (confirmError.message || '确认失败') +
              '。原编号与原上传坐标保留；未重新上传、未提交业务，可再次点「继续本笔媒体提交」完成确认。');
          }
          if (this.abandoned || !this.operationCurrent(snapshot)) return;
          const coordinate = confirmed.uploadFileID || confirmed.fileID;
          if (!coordinate) {
            return lockPending('影像确认已收到但未取得服务端上传坐标，保持原笔待核。');
          }
          if (!persist({ ...attempt, phase: 'confirmed', fileID: coordinate })) {
            return lockPending('照片已确认，但本机未能保存确认坐标，已停止：未提交整改业务。' +
              '原编号保留，请退出重进后继续。');
          }
        }
        // ⑥ 上传结果未知：只读核对原上传编号，未查清保持待核，不重传、不提交。
        if (attempt.phase === 'upload-unknown') {
          const resolved = await resolveAttempt(requestId, attempt.uploadId);
          if (this.abandoned || !this.operationCurrent(snapshot)) return;
          if (!resolved.confirmed) return lockPending(resolved.reason);
          if (!persist({ ...attempt, phase: 'confirmed', fileID: resolved.fileID })) {
            return lockPending('原照片已确认，但本机未能保存确认坐标，已停止：未提交整改业务。原编号保留。');
          }
        }
        // ⑦ confirmed 但本机缺坐标：只读核对补齐；缺坐标不提交业务。
        if (attempt.phase === 'confirmed' && !attempt.fileID) {
          const resolved = await resolveAttempt(requestId, attempt.uploadId);
          if (this.abandoned || !this.operationCurrent(snapshot)) return;
          if (!resolved.confirmed) return lockPending(resolved.reason);
          if (!persist({ ...attempt, fileID: resolved.fileID })) {
            return lockPending('原照片已确认，但本机未能保存确认坐标，已停止：未提交整改业务。原编号保留。');
          }
        }
        if (attempt.phase !== 'confirmed' || !attempt.fileID) {
          return lockPending('原上传尝试尚未查清，保持原笔待核；不会重新上传或提交业务。');
        }
        // 业务继续前再按最新详情重判：资格未知/停写/换轮时不提交业务，保留已确认事实。
        const blocked = proceedBlocked();
        if (blocked) {
          return lockPending(blocked + '，未提交整改业务。' + roundKeepNote);
        }
        // ⑧ 业务继续：原笔负载已与已确认影像对齐时，按同一编号发送业务提交。
        const body = { issueId: this.issueId, expectedVersion: issue.version,
          note: pendingRec.payload.note,
          media: [{ uploadId: attempt.uploadId, fileID: attempt.fileID }] };
        const frozenPayload = { ...body, requestId, action: 'submitRectification',
          projectId: this.projectId };
        if (!pending.syncMediaPayload(requestId, scope, frozenPayload, attempt.uploadId)) {
          return lockPending('本机原笔负载无法与已确认影像对齐，已停止：未提交整改业务。' +
            '原编号与已确认影像保留，请退出重进后点「继续本笔媒体提交」完成同一笔。');
        }
        this.setData({ draftLocked: false, unknownResult: false, mediaResumable: false,
          mediaNotice: '' });
        await this.write('submitRectification', body, this.issueId, issue.version);
      } catch (error) {
        if (this.abandoned || !this.operationCurrent(snapshot)) return;
        if (client.isAccessDenied(error)) {
          return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
        }
        this.setData({ rectSaving: false, rectProgress: '',
          draftLocked: true, unknownResult: true, mediaResumable: true,
          canResend: false,
          mediaNotice: (error.message || '核对失败') + '；原上传尝试保留待核，不会重新上传。' });
        return;
      }
      this.setData({ rectSaving: false, rectProgress: '', mediaResumable: false,
        mediaNotice: '' });
      return;
    }
    // 新建分支：未决/锁定/完成态拦截 + 资格与素材轮次一致性。
    if (this.data.draftLocked || this.data.draftBlocked) return;
    // 最近一次详情刷新未成功：轮次与资格未核实，不能开始新的提交（不导出水印、
    // 不写本机未决记录、不发准备请求）。已发送请求的核对与恢复不走本分支。
    if (this.data.detailStale) {
      return this.rectReject('详情刷新失败，尚未核实轮次与资格，不能开始新的提交；' +
        '已选照片与说明保留，请点「重新刷新」成功后再提交。');
    }
    if (!this.canSubmitRectNow()) {
      return this.rectReject('当前账号不是本轮整改责任人，或问题不在可提交状态。');
    }
    if (this.data.completed) {
      return this.rectReject('上一笔已保存；请先点「开启新的一笔（新编号）」再继续。');
    }
    const form = this.data.rectForm;
    const photo = this.data.rectPhoto;
    if (!textOk(form.note, 500)) return this.rectReject('请填写整改说明（不超过 500 字）。');
    // 2～9 张照片走整组路径：逐张处理并确认，全部确认后只发一次业务提交。
    // 单张照片与单段视频继续走下面的既有单素材路径。
    const batchPhotos = Array.isArray(this.data.rectPhotos) ? this.data.rectPhotos : [];
    if (this.data.trialOnly && (batchPhotos.length > 1 || photo?.source !== 'camera' ||
        photo?.declared?.mediaType !== 'image')) {
      return this.rectReject('本次试件请现场拍摄一张照片。');
    }
    if (batchPhotos.length > 1) {
      return this.startRectBatch(batchPhotos, form, this.data.issue);
    }
    if (!photo || !photo.declared || !photo.clientKey) {
      return this.rectReject('请先拍摄或选择一张照片，或录制一段现场视频。');
    }
    // 来源贯穿首次提交与恢复负载：现场拍摄记 camera，相册／文件分别记 album／file。
    const mediaSource = photo.source === 'album' || photo.source === 'file'
      ? photo.source : 'camera';
    const issue = this.data.issue;
    if (Number.isInteger(form.boundRound) && form.boundRound !== issue.currentRound) {
      return this.rectReject('说明属于第 ' + form.boundRound + ' 轮，当前问题已是第 ' +
        issue.currentRound + ' 轮；旧说明不能提交到新轮次，请按新要求重新填写。');
    }
    if (photo.boundRound !== undefined && photo.boundRound !== issue.currentRound) {
      return this.rectReject('照片属于第 ' + photo.boundRound + ' 轮，当前问题已是第 ' +
        issue.currentRound + ' 轮；旧素材不能提交到新轮次，请按新要求重新拍摄并填写。');
    }
    // 相册／文件：首次明确提交、启动上传流程时才取一次设备时间，用它烧入实际
    // 上传的导出照片并写入媒体声明；同一笔重试沿用照片上的已取时间，恢复沿用
    // 原笔负载，不随云端完成时间漂移。现场拍摄仍用拍摄时间。
    let workPhoto = photo;
    if (mediaSource !== 'camera' && photo.processed !== true) {
      const uploadAt = photo.uploadAt || siteMedia.uploadStartedAt();
      const startEpoch = this.epoch;
      const startOpSeq = this.opSeq;
      const isVideo = photo.mediaType === 'video';
      const timeSummary = isVideo
        ? photo.durationSeconds + ' 秒，上传时间 ' + uploadAt
        : '上传时间 ' + uploadAt;
      this.setData({ rectSaving: true, rectError: '',
        rectProgress: isVideo ? '正在记录上传时间…' : '正在按上传时间处理照片…',
        'rectPhoto.uploadAt': uploadAt, 'rectPhoto.timeText': uploadAt,
        'rectPhoto.summary': timeSummary });
      let processed = null;
      if (!isVideo) {
        try {
          processed = await siteMedia.exportPhoto(photo.path, uploadAt, mediaSource);
        } catch (error) {
          if (this.abandoned) return;
          return this.setData({ rectSaving: false, rectProgress: '',
            rectError: '照片处理失败：' + (error.message || '请重试。') +
              '；已选照片与说明保留，可重试提交或重新选择。' });
        }
      }
      if (this.abandoned) return;
      if (this.epoch !== startEpoch || this.opSeq !== startOpSeq) {
        return this.setData({ rectSaving: false, rectProgress: '' });
      }
      if (!this.canSubmitRectNow() || !this.data.issue ||
          this.data.issue.currentRound !== issue.currentRound || !this.data.rectPhoto ||
          this.data.rectPhoto.clientKey !== photo.clientKey) {
        return this.setData({ rectSaving: false, rectProgress: '',
          rectError: (isVideo ? '视频' : '照片') +
            '处理完成时页面、轮次或资格已变化：本次结果未回填，请按当前页面重新提交。' });
      }
      // 相册／文件视频已在选择阶段压缩并核实时长；首次提交只冻结上传时间并补全声明。
      workPhoto = isVideo
        ? { ...photo, processed: true, uploadAt, timeText: uploadAt, summary: timeSummary,
          declared: { mediaType: 'video', contentType: 'video/mp4', bytes: photo.bytes,
            durationSeconds: photo.durationSeconds, capturedAt: uploadAt } }
        : { ...photo, path: processed.path, processed: true, uploadAt, timeText: uploadAt,
          summary: processed.bytes + ' 字节，上传时间 ' + uploadAt,
          declared: { mediaType: 'image', contentType: processed.contentType,
            bytes: processed.bytes, durationSeconds: 0, capturedAt: uploadAt } };
      this.setData({ rectPhoto: workPhoto, rectProgress: '正在准备影像上传…' });
    }
    const requestId = this.data.trialRectRequestId || this.requestId || uid();
    // 换号限制：已确认影像绑定原业务提交编号；原编号被拒绝归档后换号不能复用。
    if (photo.confirmedFor && photo.confirmedFor !== requestId) {
      return this.rectReject('上一尝试的照片已绑定原提交编号，原编号已被服务端拒绝归档；' +
        '服务端按业务提交编号绑定影像，换编号后不能复用该已确认影像。' +
        '请重新拍摄照片后提交（将生成新上传并绑定新编号），原已确认影像保留不绑定。');
    }
    this.requestId = requestId;
    // 从本笔内容冻结起，页面说明与原请求保持一致；输入控件与事件同时停写。
    const note = form.note.trim();
    this.setData({ requestId, rectSaving: true, rectError: '', canResend: false,
      'rectForm.note': note, rectProgress: '正在准备影像上传…' });
    const epoch = this.epoch;
    const snapshot = this.snapshot(epoch);
    const scope = this.scope();
    // 占位负载、原轮次与本机媒体尝试一次落盘：写盘失败时零上传；离页重进据此
    // 恢复同一准备尝试（phase=preparing：意图已请求、尚未取得上传编号）。
    const placeholderPayload = { requestId, action: 'submitRectification',
      projectId: this.projectId, issueId: this.issueId, expectedVersion: issue.version,
      note, round: issue.currentRound, media: [{ clientKey: workPhoto.clientKey }],
      declared: { ...workPhoto.declared, source: mediaSource } };
    const attemptBase = { phase: 'preparing', uploadId: null, cloudPath: null, fileID: null,
      clientKey: workPhoto.clientKey, path: workPhoto.path, round: issue.currentRound, note };
    try {
      pending.save({ schema: pending.SCHEMA, envId: this.trusted.envId,
        userId: this.trusted.userId,
        projectId: this.projectId, action: 'submitRectification',
        requestId, issueId: this.issueId, expectedVersion: issue.version,
        payload: placeholderPayload, state: 'sent', mediaAttempt: attemptBase,
        createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
    } catch (saveError) {
      return this.rectReject((saveError.message || '本机提交记录无法保存。') +
        '；已选照片与说明保留，未发起上传、确认或业务提交。');
    }
    this.pendingSent = true;
    this.pendingPayload = placeholderPayload;
    let attempt = attemptBase;
    const persist = next => {
      if (!pending.saveMediaAttempt(requestId, scope, next)) return false;
      attempt = next;
      return true;
    };
    // 跨异步等待（准备/上传/确认）后按最新页面事实重判资格、轮次与可写；
    // 除页面当前轮次资格外，还必须与本次操作开始时固定的原问题、原轮次一致。
    // 同一笔的发送资格只允许由磁盘原尝试从 prepared 推进到 sending 的一次调用取得。
    const operationRound = issue.currentRound;
    const proceedBlocked = () => {
      if (this.abandoned || !this.operationCurrent(snapshot)) {
        return '身份、项目或本次请求已变化：已停止';
      }
      const current = this.data.issue;
      if (!current || current.id !== this.issueId) return '当前问题已变化：已停止';
      if (current.currentRound !== operationRound) {
        return '原提交尝试属于第 ' + operationRound + ' 轮，页面当前已是第 ' +
          current.currentRound + ' 轮：已停止';
      }
      if (!this.canSubmitRectNow()) {
        return '当前账号资格、问题轮次或项目可写状态已变化：已停止';
      }
      return '';
    };
    const roundKeepNote = '原编号与第 ' + operationRound +
      ' 轮已取得的事实保留；原尝试不会移到新轮，也不会为新轮发送过时请求。';
    const claimSending = next => {
      if (!pending.claimMediaUpload(requestId, scope, next)) return false;
      attempt = next;
      return true;
    };
    // 关键阶段落盘失败：停在该步并装入未决卡，只保留原编号/原尝试供退出重进继续。
    const stopStage = message => this.setData({ rectSaving: false, rectProgress: '',
      draftLocked: true, unknownResult: true, mediaResumable: true,
      canResend: false, mediaNotice: message });
    try {
      const prepared = await client.prepareIssueMedia(this.projectId, {
        issueId: this.issueId, requestId, clientKey: workPhoto.clientKey,
        submissionRequestId: requestId, round: issue.currentRound,
        declared: { ...workPhoto.declared, source: mediaSource }
      });
      if (this.abandoned || !this.operationCurrent(snapshot)) return;
      if (!persist({ ...attemptBase, phase: 'prepared', uploadId: prepared.uploadId,
        cloudPath: prepared.cloudPath, fileID: null })) {
        return stopStage('本机未能保存上传意图，已停止：未上传、未确认、未提交业务。' +
          '原编号保留，请退出重进后用「继续本笔媒体提交」继续。');
      }
      let fileID = workPhoto.fileID || null;
      if (prepared.confirmed || prepared.finalizationState || prepared.reused === true) {
        // 原尝试已有结果、已冻结/未决、或同编号复用（原上传可能已写入）：
        // 只读核对原上传编号与坐标，禁止盲目重传；未确认保留待核。
        this.setData({ rectProgress: '正在核对原上传尝试…' });
        const resolved = await resolveAttempt(requestId, prepared.uploadId);
        if (this.abandoned || !this.operationCurrent(snapshot)) return;
        if (!resolved.confirmed) {
          return stopStage(resolved.reason + '（不会重新上传；原编号与原上传尝试保留。）');
        }
        fileID = resolved.fileID;
      } else {
        const blocked = proceedBlocked();
        if (blocked) {
          return stopStage(blocked + '，未发起上传、独立确认或业务提交。' + roundKeepNote);
        }
        if (!claimSending({ ...attempt, phase: 'sending', fileID: null })) {
          return stopStage('本机原上传尝试的发送资格已由其他页面取得或无法保存，已停止：' +
            '未上传、未确认、未提交业务。原编号与已有事实保留；如另一页仍在继续，请以该页为准。');
        }
        this.setData({ rectProgress: '正在上传现场照片…' });
        try {
          fileID = await siteMedia.upload(prepared.cloudPath, workPhoto.path, prepared.envId);
        } catch (uploadError) {
          if (this.abandoned || !this.operationCurrent(snapshot)) return;
          // 上传异常先只读核对原尝试（区分回包丢失与明确失败），禁止盲目重传。
          if (!persist({ ...attempt, phase: 'upload-unknown', fileID: null })) {
            return stopStage('照片上传结果未知，且本机进度未能保存，已停止：未确认、未提交业务。原编号保留。');
          }
          this.setData({ rectProgress: '正在核对原上传尝试…' });
          const resolved = await resolveAttempt(requestId, prepared.uploadId);
          if (this.abandoned || !this.operationCurrent(snapshot)) return;
          if (!resolved.confirmed) {
            // 原笔已落盘且上传结果待核：同页进入未决卡，禁止更换素材或普通提交。
            return showMediaState('影像上传结果未知：' +
              (uploadError.message || '上传回包丢失') + '。' + resolved.reason +
              ' 原编号与原尝试保留；请点「继续本笔媒体提交」核对，不能更换素材或说明。',
            true, false);
          }
          fileID = resolved.fileID;
        }
        if (this.abandoned || !this.operationCurrent(snapshot)) return;
        // 上传已成功但坐标未落盘：停在此步，不继续确认或业务提交。
        if (!persist({ ...attempt, phase: 'uploaded', fileID })) {
          return stopStage('照片已上传，但本机未能保存上传坐标，已停止：未发起影像确认，' +
            '也未提交整改业务。原编号保留，请退出重进后用「继续本笔媒体提交」继续；不会重新上传。');
        }
        const blockedAfterUpload = proceedBlocked();
        if (blockedAfterUpload) {
          return stopStage(blockedAfterUpload + '，未发起独立确认或业务提交。' + roundKeepNote);
        }
        this.setData({ rectProgress: '正在完成影像服务端确认…' });
        const confirmed = await client.confirmIssueMedia(this.projectId, {
          action: 'confirmSiteMediaUpload', requestId, uploadId: prepared.uploadId,
          fileID, mode: 'rectification', issueId: this.issueId, round: issue.currentRound
        });
        if (this.abandoned || !this.operationCurrent(snapshot)) return;
        // 业务提交以 asset.fileID（上传坐标）核对：首次确认返回 uploadFileID，
        // 复用分支可能只回 fileID（固化坐标）。
        fileID = confirmed.uploadFileID || confirmed.fileID;
      }
      if (!persist({ ...attempt, phase: 'confirmed', fileID })) {
        return stopStage('照片已确认，但本机未能保存确认坐标，已停止：未提交整改业务。' +
          '原编号保留，请退出重进后用「继续本笔媒体提交」完成同一笔。');
      }
      const blockedBeforeSubmit = proceedBlocked();
      if (blockedBeforeSubmit) {
        return stopStage(blockedBeforeSubmit + '，未提交整改业务。' + roundKeepNote);
      }
      this.setData({ rectPhoto: { ...workPhoto, fileID, uploadId: attempt.uploadId,
        confirmedFor: requestId }, rectProgress: '正在提交整改结果…' });
      const body = { issueId: this.issueId, expectedVersion: issue.version,
        note, media: [{ uploadId: attempt.uploadId, fileID }] };
      const frozenPayload = { ...body, requestId, action: 'submitRectification',
        projectId: this.projectId };
      if (!pending.syncMediaPayload(requestId, scope, frozenPayload, attempt.uploadId)) {
        return stopStage('本机原笔负载无法与已确认影像对齐，已停止：未提交整改业务。' +
          '原编号与已确认影像保留，请退出重进后用「继续本笔媒体提交」完成同一笔。');
      }
      await this.write('submitRectification', body, this.issueId, issue.version);
    } catch (error) {
      if (this.abandoned || !this.operationCurrent(snapshot)) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      // 原请求已按原编号落盘、结果待核：同页立即显示既有未决卡，收起普通选择、
      // 说明与提交入口；只有明确点「继续本笔媒体提交」才按原笔继续。原请求尚未
      // 落盘（如本机保存失败）的失败保持可编辑。
      const pendingNow = this.currentPending();
      if (pendingNow && pendingNow.action === 'submitRectification') {
        return showMediaState('原提交结果待核对：原编号、素材与说明已保存，普通编辑与提交已收起；' +
          '请点「继续本笔媒体提交」按原笔核对继续。待核原因：' +
          (error.message || '影像准备或确认结果未知'), true, false);
      }
      this.setData({ rectSaving: false, rectProgress: '',
        rectError: (error.message || '影像准备或确认失败') +
          '；已选照片与说明保留，原上传尝试保留待核。' });
      return;
    }
    this.setData({ rectSaving: false, rectProgress: '', mediaResumable: false });
  },
  // 多照片整组：先逐张冻结相册／文件的上传时间与导出件，再落盘一份含全部占位项的
  // 原请求；随后由 runRectBatch 逐张准备、上传、确认，全部确认后只提交一次业务。
  async startRectBatch(photos, form, issue) {
    if (!this.entry || !this.trusted) return this.rectReject('问题入口或可信身份不可用，已停止。');
    const note = form.note.trim();
    if (!note) return this.rectReject('请填写整改说明（不超过 500 字）。');
    if (photos.length < 2 || photos.length > 9) {
      return this.rectReject('每轮整改照片须为 1～9 张；当前为 ' + photos.length + ' 张。');
    }
    if (Number.isInteger(form.boundRound) && form.boundRound !== issue.currentRound) {
      return this.rectReject('说明属于第 ' + form.boundRound + ' 轮，当前问题已是第 ' +
        issue.currentRound + ' 轮；旧说明不能提交到新轮次，请按新要求重新填写。');
    }
    if (photos.some(photo => !photo || !photo.clientKey || !photo.declared ||
        photo.mediaType !== 'image' || photo.boundRound !== issue.currentRound ||
        photo.boundIssueId !== this.issueId)) {
      return this.rectReject('本组照片必须全部属于当前轮次且带有效声明；' +
        '请移除不匹配的照片后重新选择。');
    }
    const requestId = this.requestId || uid();
    if (photos.some(photo => photo.confirmedFor && photo.confirmedFor !== requestId)) {
      return this.rectReject('本组中有照片已绑定原提交编号，原编号已被服务端拒绝归档；' +
        '换编号后不能复用这些影像，请移除后重新选择。');
    }
    this.requestId = requestId;
    this.setData({ requestId, rectSaving: true, rectError: '', canResend: false,
      'rectForm.note': note, rectProgress: '正在按上传时间处理第 1/' + photos.length + ' 张照片…' });
    const epoch = this.epoch;
    const startOpSeq = this.opSeq;
    const startKeys = photos.map(photo => photo.clientKey);
    // 首次提交时一次性冻结整组的上传时间，后续导出失败重试仍沿用同一时间；
    // 现场照片保留各自拍摄时间，不写上传时间。
    const needsUploadAt = photos.some(photo =>
      (photo.source === 'album' || photo.source === 'file') && !photo.uploadAt);
    const firstUploadAt = needsUploadAt ? siteMedia.uploadStartedAt() : '';
    const workPhotos = photos.map(photo => {
      const next = { ...photo, confirmedFor: requestId };
      if (firstUploadAt && (photo.source === 'album' || photo.source === 'file')) {
        next.uploadAt = photo.uploadAt || firstUploadAt;
      }
      return next;
    });
    this.setData({ rectPhotos: workPhotos.slice(),
      rectPhoto: workPhotos[workPhotos.length - 1] });
    for (let i = 0; i < workPhotos.length; i += 1) {
      const photo = workPhotos[i];
      const source = photo.source === 'album' || photo.source === 'file'
        ? photo.source : 'camera';
      if (source === 'camera' || photo.processed === true) continue;
      const uploadAt = photo.uploadAt || siteMedia.uploadStartedAt();
      let processed = null;
      try {
        processed = await siteMedia.exportPhoto(photo.path, uploadAt, source);
      } catch (error) {
        if (this.abandoned) return;
        return this.setData({ rectSaving: false, rectProgress: '',
          rectError: '第 ' + (i + 1) + ' 张照片处理失败：' + (error.message || '请重试。') +
            '；本组照片与说明保留，未上传、未确认、未提交业务。' });
      }
      if (this.abandoned) return;
      const current = this.data.rectPhotos || [];
      const sameList = current.length === startKeys.length &&
        current.every((item, j) => item.clientKey === startKeys[j]);
      if (this.epoch !== epoch || this.opSeq !== startOpSeq || !this.canSubmitRectNow() ||
          !this.data.issue || this.data.issue.currentRound !== issue.currentRound || !sameList) {
        return this.setData({ rectSaving: false, rectProgress: '',
          rectError: '第 ' + (i + 1) + ' 张照片处理期间页面、轮次或资格已变化：' +
            '本次结果未回填，请按当前页面重新提交。' });
      }
      workPhotos[i] = { ...photo, path: processed.path, processed: true, uploadAt,
        timeText: uploadAt, summary: processed.bytes + ' 字节，上传时间 ' + uploadAt,
        declared: { mediaType: 'image', contentType: processed.contentType,
          bytes: processed.bytes, durationSeconds: 0, capturedAt: uploadAt } };
      this.setData({ rectPhotos: workPhotos.slice(),
        rectPhoto: workPhotos[workPhotos.length - 1],
        rectProgress: '正在按上传时间处理第 ' + Math.min(i + 2, photos.length) + '/' +
          photos.length + ' 张照片…' });
    }
    const media = workPhotos.map(photo => {
      const source = photo.source === 'album' || photo.source === 'file'
        ? photo.source : 'camera';
      return { clientKey: photo.clientKey, path: photo.path, source, mediaType: 'image',
        sourceLabel: photo.sourceLabel, timeLabel: photo.timeLabel, timeText: photo.timeText,
        summary: photo.summary, uploadAt: photo.uploadAt || '',
        declared: { ...photo.declared, source } };
    });
    const placeholderPayload = { requestId, action: 'submitRectification',
      projectId: this.projectId, issueId: this.issueId, expectedVersion: issue.version,
      note, round: issue.currentRound, media };
    const attemptBase = { phase: 'preparing', uploadId: null, cloudPath: null, fileID: null,
      clientKey: media[0].clientKey, path: media[0].path, round: issue.currentRound, note };
    try {
      pending.save({ schema: pending.SCHEMA, envId: this.trusted.envId,
        userId: this.trusted.userId, projectId: this.projectId,
        action: 'submitRectification', requestId, issueId: this.issueId,
        expectedVersion: issue.version, payload: placeholderPayload, state: 'sent',
        mediaAttempt: attemptBase, createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString() });
    } catch (saveError) {
      return this.setData({ rectSaving: false, rectProgress: '',
        rectError: (saveError.message || '本机提交记录无法保存。') +
          '；本组照片与说明保留，未发起上传、确认或业务提交。' });
    }
    this.pendingSent = true;
    this.pendingPayload = placeholderPayload;
    const record = this.currentPending();
    if (!record) {
      return this.setData({ rectSaving: false, rectProgress: '', draftLocked: true,
        unknownResult: true, mediaResumable: true, canResend: false,
        mediaNotice: '本机整组记录无法与页面负载对齐，已停止；未发起上传、确认或业务提交。' });
    }
    return this.runRectBatch(record);
  },
  // 逐张推进整组：mediaAttempt 只表示当前这一张，已确认项写入冻结负载后换下一张。
  // 普通提交不能进入；只有明确继续才会在部分失败后按原编号补完未确认项。
  async runRectBatch(pendingRec) {
    const requestId = pendingRec.requestId;
    const payload = pendingRec.payload;
    let items = Array.isArray(payload.media) ? payload.media.slice() : [];
    const note = payload.note;
    const issue = this.data.issue;
    const operationRound = payload.round;
    const scope = this.scope();
    const lock = (notice, resumable = true) => this.setData({ rectSaving: false,
      rectProgress: '', draftLocked: true, unknownResult: true,
      mediaResumable: resumable === true, canResend: false, mediaNotice: notice });
    const view = list => list.map(item => ({
      clientKey: item.clientKey, mediaType: 'image', source: item.source || 'camera',
      sourceLabel: item.sourceLabel || '照片', timeLabel: item.timeLabel || '上传',
      timeText: item.timeText || '',
      summary: item.summary || (item.uploadId ? '已确认，等待整组提交' : '待处理'),
      boundRound: operationRound, boundIssueId: this.issueId,
      uploadId: item.uploadId || ''
    }));
    if (!items.length || items.length > 9) {
      return lock('本机整组照片数量不合法，已停止；原编号与已有事实保留。', false);
    }
    if (pendingRec.issueId !== this.issueId || payload.issueId !== this.issueId) {
      return lock('原整组提交属于其他问题，本页不修改原记录；请回到原问题继续。', false);
    }
    if (!issue || issue.currentRound !== operationRound) {
      return lock('原整组提交属于第 ' + operationRound + ' 轮，当前问题已是第 ' +
        (issue ? issue.currentRound : '未知') + ' 轮；原尝试保留待核，不回填新轮次。', false);
    }
    const eligible = this.canSubmitRectNow();
    const stopReason = () => (this.data.writable && !this.data.writable.allowed
      ? this.data.writable.reason || '项目当前不可写'
      : '当前账号资格未知或不是本轮责任人');
    const epoch = this.epoch;
    const snapshot = this.snapshot(epoch);
    this.requestId = requestId;
    let attempt = pending.validMediaAttempt(pendingRec.mediaAttempt)
      ? { ...pendingRec.mediaAttempt } : null;
    const operationCurrent = () => !this.abandoned && this.operationCurrent(snapshot);
    const resolveAttempt = async uploadId => {
      const result = await client.issueMediaUploadResult(this.projectId, {
        requestId, uploadId });
      if (result.found === true && result.status === 'confirmed') {
        const coordinate = result.uploadFileID || result.fileID;
        if (!coordinate) {
          return { confirmed: false,
            reason: '原照片已确认但暂未核实到文件坐标：请稍后重试核对，不要重新上传。' };
        }
        return { confirmed: true, fileID: coordinate };
      }
      return { confirmed: false, reason: '原上传尝试尚未确认（' +
        (result.reason || result.state || '结果未知') + '）：原尝试已保留，' +
        '请稍后在原编号下重试核对；确认前请勿重新上传。' };
    };
    const persist = next => {
      if (!pending.saveMediaAttempt(requestId, scope, next)) return false;
      attempt = next;
      return true;
    };
    const proceedBlocked = () => {
      if (!operationCurrent()) return '身份、项目或本次请求已变化：已停止';
      const current = this.data.issue;
      if (!current || current.id !== this.issueId) return '当前问题已变化：已停止';
      if (current.currentRound !== operationRound) {
        return '原整组提交属于第 ' + operationRound + ' 轮，页面当前已是第 ' +
          current.currentRound + ' 轮：已停止';
      }
      if (!this.canSubmitRectNow()) {
        return '当前账号资格、问题轮次或项目可写状态已变化：已停止';
      }
      return '';
    };
    this.setData({ requestId, rectSaving: true, rectError: '', mediaNotice: '',
      canResend: false, rectPhotos: view(items),
      rectProgress: eligible ? '正在按原编号继续整组照片…' : '正在按原编号只读核对…' });
    if (!eligible) {
      let notice = '当前' + stopReason() + '，整组照片恢复只能查询。';
      if (attempt && attempt.phase !== 'preparing') {
        try {
          const resolved = await resolveAttempt(attempt.uploadId);
          if (this.abandoned || !operationCurrent()) return;
          notice += resolved.confirmed
            ? '当前这一张已确认（服务端坐标已核实），但暂不能继续。'
            : resolved.reason;
        } catch (error) {
          if (this.abandoned || !operationCurrent()) return;
          if (client.isAccessDenied(error)) {
            return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
          }
          // 只读查询失败也必须解除忙碌并保留原笔：资格未知时不再尝试上传/确认，
          // 恢复资格后可再次点继续重新查询。
          return lock('当前' + stopReason() + '，原上传只读核对失败：' +
            (error.message || '网络或结果未知') +
            '；原编号、整组负载与已确认坐标保持不变，待资格恢复后可再次点继续查询。', true);
        }
      }
      return lock(notice + '原编号与整组负载保持不变，待恢复后可再继续。', true);
    }
    let index = 0;
    const syncOne = () => {
      if (!attempt || !attempt.uploadId || !attempt.fileID) return false;
      const nextMedia = items.map((item, i) => (i === index
        ? { clientKey: item.clientKey, uploadId: attempt.uploadId, fileID: attempt.fileID }
        : item));
      const nextPayload = { ...payload, media: nextMedia, expectedVersion: issue.version };
      if (!pending.syncMediaBatch(requestId, scope, nextPayload, attempt.uploadId)) {
        return false;
      }
      items = nextMedia;
      this.pendingPayload = nextPayload;
      this.setData({ rectPhotos: view(items) });
      return true;
    };
    try {
      for (;;) {
        index = items.findIndex(item => !item.uploadId);
        if (index < 0) break;
        const item = items[index];
        if (!attempt || attempt.clientKey !== item.clientKey ||
            attempt.phase === 'confirmed') {
          if (attempt && attempt.phase === 'confirmed' &&
              attempt.clientKey === item.clientKey) {
            if (!syncOne()) {
              return lock('本机整组负载无法与已确认影像对齐，已停止；已确认项保留。');
            }
            continue;
          }
          if (!item.path) {
            return lock('本机缺少第 ' + (index + 1) + ' 张原照片路径，无法继续上传；' +
              '原编号与已确认项保留待核。', false);
          }
          if (!persist({ phase: 'preparing', uploadId: null, cloudPath: null, fileID: null,
            clientKey: item.clientKey, path: item.path, round: operationRound, note })) {
            return lock('本机未能保存第 ' + (index + 1) + ' 张的上传意图，已停止：' +
              '未上传、未确认、未提交业务。原编号保留。');
          }
        }
        let blocked = proceedBlocked();
        if (blocked) return lock(blocked + '，未继续上传、确认或业务提交。');
        if (attempt.phase === 'preparing') {
          this.setData({ rectProgress: '正在准备第 ' + (index + 1) + '/' + items.length +
            ' 张照片…' });
          const prepared = await client.prepareIssueMedia(this.projectId, {
            issueId: this.issueId, requestId, clientKey: item.clientKey,
            submissionRequestId: requestId, round: operationRound,
            declared: { ...item.declared, source: item.source || 'camera' }
          });
          if (this.abandoned || !operationCurrent()) return;
          if (!persist({ ...attempt, phase: 'prepared', uploadId: prepared.uploadId,
            cloudPath: prepared.cloudPath, fileID: null })) {
            return lock('本机未能保存第 ' + (index + 1) + ' 张的准备进度，已停止：' +
              '未上传、未确认、未提交业务。原编号保留。');
          }
          if (prepared.confirmed || prepared.finalizationState || prepared.reused === true) {
            const resolved = await resolveAttempt(prepared.uploadId);
            if (this.abandoned || !operationCurrent()) return;
            if (!resolved.confirmed) {
              return lock('第 ' + (index + 1) + ' 张的' + resolved.reason +
                '（不会重新上传；原编号与原尝试保留。）');
            }
            if (!persist({ ...attempt, phase: 'confirmed', fileID: resolved.fileID })) {
              return lock('第 ' + (index + 1) + ' 张已确认，但本机未能保存确认坐标，已停止：' +
                '未提交业务。原编号保留。');
            }
            continue;
          }
        }
        if (attempt.phase === 'prepared') {
          blocked = proceedBlocked();
          if (blocked) return lock(blocked + '，未发起上传、确认或业务提交。');
          if (!pending.claimMediaUpload(requestId, scope, { ...attempt, phase: 'sending',
            fileID: null })) {
            return lock('第 ' + (index + 1) + ' 张的发送资格已由其他页面取得或无法保存：' +
              '本页未上传、未确认、未提交业务。');
          }
          attempt = { ...attempt, phase: 'sending', fileID: null };
          this.setData({ rectProgress: '正在上传第 ' + (index + 1) + '/' + items.length +
            ' 张照片…' });
          let uploadedId;
          try {
            uploadedId = await siteMedia.upload(attempt.cloudPath, attempt.path,
              this.entry.envId);
          } catch (uploadError) {
            if (this.abandoned || !operationCurrent()) return;
            if (!persist({ ...attempt, phase: 'upload-unknown', fileID: null })) {
              return lock('第 ' + (index + 1) + ' 张上传结果未知，且本机进度未能保存：' +
                '未确认、未提交业务。原编号保留。');
            }
            const resolved = await resolveAttempt(attempt.uploadId);
            if (this.abandoned || !operationCurrent()) return;
            if (!resolved.confirmed) {
              return lock('第 ' + (index + 1) + ' 张上传结果未知：' +
                (uploadError.message || '上传回包丢失') + '。' + resolved.reason);
            }
            uploadedId = resolved.fileID;
          }
          if (this.abandoned || !operationCurrent()) return;
          if (!persist({ ...attempt, phase: 'uploaded', fileID: uploadedId })) {
            return lock('第 ' + (index + 1) + ' 张已上传，但本机未能保存上传坐标，已停止：' +
              '未确认、未提交业务。原编号保留，不会重新上传。');
          }
        }
        if (attempt.phase === 'sending') {
          blocked = proceedBlocked();
          if (blocked) return lock(blocked + '，未发起独立确认或业务提交。');
          this.setData({ rectProgress: '正在完成第 ' + (index + 1) + '/' + items.length +
            ' 张影像确认…' });
          let confirmed;
          try {
            confirmed = await client.confirmIssueMedia(this.projectId, {
              action: 'confirmSiteMediaUpload', requestId, uploadId: attempt.uploadId,
              mode: 'rectification', issueId: this.issueId, round: operationRound
            });
          } catch (confirmError) {
            if (this.abandoned || !operationCurrent()) return;
            return lock('第 ' + (index + 1) + ' 张上传结果尚未核实：' +
              (confirmError.message || '确认失败') + '。原编号与原尝试保留；' +
              '未重新上传、未提交业务，请点「继续本笔媒体提交」再次核对。');
          }
          if (this.abandoned || !operationCurrent()) return;
          const coordinate = confirmed.uploadFileID || confirmed.fileID;
          if (!coordinate) {
            return lock('第 ' + (index + 1) + ' 张确认已收到但未取得服务端上传坐标，保持待核。');
          }
          if (!persist({ ...attempt, phase: 'confirmed', fileID: coordinate })) {
            return lock('第 ' + (index + 1) + ' 张已确认，但本机未能保存确认坐标，已停止：' +
              '未提交业务。原编号保留。');
          }
        }
        if (attempt.phase === 'uploaded') {
          if (!attempt.fileID) {
            return lock('第 ' + (index + 1) + ' 张上传坐标未保存，无法按原坐标确认；' +
              '原上传尝试保留待核，不会重新上传。');
          }
          blocked = proceedBlocked();
          if (blocked) return lock(blocked + '，未发起独立确认或业务提交。');
          this.setData({ rectProgress: '正在完成第 ' + (index + 1) + '/' + items.length +
            ' 张影像确认…' });
          let confirmed;
          try {
            confirmed = await client.confirmIssueMedia(this.projectId, {
              action: 'confirmSiteMediaUpload', requestId, uploadId: attempt.uploadId,
              fileID: attempt.fileID, mode: 'rectification', issueId: this.issueId,
              round: operationRound
            });
          } catch (confirmError) {
            if (this.abandoned || !operationCurrent()) return;
            return lock('第 ' + (index + 1) + ' 张确认未完成：' +
              (confirmError.message || '确认失败') + '。原编号与原上传坐标保留；' +
              '未重新上传、未提交业务，请点「继续本笔媒体提交」再次核对。');
          }
          if (this.abandoned || !operationCurrent()) return;
          const coordinate = confirmed.uploadFileID || confirmed.fileID;
          if (!coordinate) {
            return lock('第 ' + (index + 1) + ' 张确认已收到但未取得服务端上传坐标，保持原笔待核。');
          }
          if (!persist({ ...attempt, phase: 'confirmed', fileID: coordinate })) {
            return lock('第 ' + (index + 1) + ' 张已确认，但本机未能保存确认坐标，已停止：' +
              '未提交业务。原编号保留。');
          }
        }
        if (attempt.phase === 'upload-unknown') {
          const resolved = await resolveAttempt(attempt.uploadId);
          if (this.abandoned || !operationCurrent()) return;
          if (!resolved.confirmed) return lock(resolved.reason);
          if (!persist({ ...attempt, phase: 'confirmed', fileID: resolved.fileID })) {
            return lock('第 ' + (index + 1) + ' 张已确认，但本机未能保存确认坐标，已停止：' +
              '未提交业务。原编号保留。');
          }
        }
        if (attempt.phase === 'confirmed') {
          if (!attempt.fileID) {
            return lock('第 ' + (index + 1) + ' 张缺少确认坐标，无法继续整组提交；原编号保留。');
          }
          if (!syncOne()) {
            return lock('本机整组负载无法与已确认影像对齐，已停止；已确认项保留。');
          }
        }
      }
      const bodyMedia = items.map(item => ({ clientKey: item.clientKey,
        uploadId: item.uploadId, fileID: item.fileID }));
      if (bodyMedia.some(item => !item.uploadId || !item.fileID)) {
        return lock('整组照片尚未全部取得上传坐标，保持待核；不会提交业务。');
      }
      const blocked = proceedBlocked();
      if (blocked) return lock(blocked + '，未提交整改业务。');
      const currentIssue = this.data.issue;
      if (!currentIssue || currentIssue.id !== this.issueId ||
          currentIssue.currentRound !== operationRound) {
        return lock('当前问题已变化，整组影像保留；未提交整改业务。');
      }
      const body = { issueId: this.issueId, expectedVersion: currentIssue.version, note,
        media: bodyMedia };
      const frozenPayload = { ...body, requestId, action: 'submitRectification',
        projectId: this.projectId };
      if (!pending.syncMediaBatch(requestId, scope, frozenPayload,
        items[items.length - 1].uploadId)) {
        return lock('本机整组负载无法与全部已确认影像对齐，已停止：未提交整改业务。' +
          '原编号与已确认影像保留。');
      }
      this.pendingPayload = frozenPayload;
      this.setData({ draftLocked: false, unknownResult: false, mediaResumable: false,
        mediaNotice: '', rectPhotos: view(items), rectProgress: '正在提交整组整改结果…' });
      await this.write('submitRectification', body, this.issueId, currentIssue.version);
      // 业务写失败或结果未知时保留整组照片与说明，供原编号继续核对；只有确认保存
      // 成功后才清空待提交列表。
      this.setData({ rectSaving: false, rectProgress: '',
        ...(this.data.draftLocked || !this.data.completed ? {} : {
          rectPhotos: [], rectPhoto: null }) });
    } catch (error) {
      if (this.abandoned || !operationCurrent()) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      const pendingNow = this.currentPending();
      if (pendingNow && pendingNow.action === 'submitRectification') {
        return lock('原整组提交结果待核对：原编号、照片与说明已保存；' +
          '请点「继续本笔媒体提交」按原笔核对继续。待核原因：' +
          (error.message || '影像准备或确认结果未知'));
      }
      return this.setData({ rectSaving: false, rectProgress: '',
        rectError: (error.message || '整组影像准备或确认失败') +
          '；本组照片与说明保留，原上传尝试保留待核。' });
    }
  },
  // 未决卡上的明确继续操作：只按原编号、原素材与原说明继续同一笔；
  // 普通提交入口在未决态已收起，事件方法也不能更换素材或改写说明。
  continuePending() {
    if (!this.data.draftLocked || !this.data.mediaResumable) return;
    return this.submitRect({ continueOriginal: true });
  },

  // 主动核对先用只读结果接口；查无结果仍保持未决；失权/网络/未知不解锁。；查无结果仍保持未决；失权/网络/未知不解锁。
  async checkResult() {
    if (!this.pendingSent || !this.requestId || this.data.checking || this.data.saving) return;
    const rec = this.currentPending();
    if (rec) return this.checkDiskRecord(rec);
    // R4：同作用域同号同负载已 published（别页已核对成功）时按已确认事实结束，不误判不一致。
    if (this.currentPublished()) return this.adoptPublished('同编号结果已核对，未重复提交。');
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
      this.adoptPublished('同编号结果已核对，未重复提交。');
    } catch (error) {
      if (this.abandoned || !this.operationCurrent(snapshot)) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      this.setData({ checking: false, saveProgress: '', unknownResult: true, draftLocked: true,
        submitError: '核对失败（失权、网络或结果未知）不解锁；原编号与原负载仍保留。' });
    }
  },
  // 原编号核对的期望事实：决定类还须与原轮次、所审版本和决定方向一致。
  receiptExpectation(rec) {
    const payload = rec && rec.payload;
    return { requestId: rec.requestId, action: rec.action, issueId: rec.issueId,
      expectedVersion: rec.expectedVersion,
      decision: payload && payload.decision, round: payload && payload.round, stage: payload?.stage,
      mediaCount: payload && Array.isArray(payload.media) ? payload.media.length : null };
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
      // 异常回执保持未决，不归档成功。
      if (!client.receiptMatches(res, this.receiptExpectation(rec))) {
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
            ? '同编号结果已核对，未重复提交。'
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
        draftNotice: '同编号结果已核对，未重复提交。' });
      await this.refreshAfterSuccess(this.epoch, rec.action);
    } catch (error) {
      if (this.abandoned || !this.operationCurrent(snapshot)) return;
      if (client.isAccessDenied(error)) {
        return this.denyAndReset(error.message || '当前账号无权访问该项目，已停止。');
      }
      // R4-a：迟到失败先识别同请求已验证的终态事实，不把可确认的结果显示成未知。
      const lateOutcome = pending.finishOutcome(rec.requestId, scope, rec.payload);
      if (lateOutcome === 'published') {
        return this.adoptPublished('同编号结果已核对，未重复提交。');
      }
      if (lateOutcome === 'rejected') {
        return this.adoptRejected('同编号已被服务端明确拒绝归档，本笔未生效。');
      }
      this.setData({ checking: false, saveProgress: '', unknownResult: true, draftLocked: true,
        submitError: '核对失败（失权、网络或结果未知）不解锁；原编号与原负载仍保留。' });
    }
  },
  // 用户主动同号同负载提交原动作；不自动重试、不换号、不改写冻结负载。
  // 通用重发只适用于「完整业务请求已发送」的槽位：媒体占位负载（media 尚无
  // uploadId）不能走业务重发或被业务拒绝归档——原上传尝试保留，走「继续本笔
  // 媒体提交」。已发送的完整请求按原号原负载重发与核对保留。
  resendablePayload(rec) {
    if (!rec) return false;
    if (rec.action === 'reportIssue') return pending.reportPayloadComplete(rec);
    // 其他动作沿用通用重发；submitRectification 必须整组影像全部带齐服务端坐标。
    if (rec.action !== 'submitRectification') return true;
    return pending.rectificationPayloadComplete(rec);
  },
  async resendPending() {
    if (!this.pendingSent || this.data.saving || this.data.checking) return;
    const rec = this.currentPending();
    if (!rec) return; // 作用域不符/已终结/畸形：零发送
    if (!this.resendablePayload(rec)) {
      if (rec.action === 'reportIssue' && Array.isArray(rec.reportAttempts)) {
        return this.rejectSubmit('登记影像尚未全部确认，请回问题列表继续本笔登记。');
      }
      // 只提示当前确实可见的入口：没有可核对的上传尝试时，不引导点击隐藏的继续按钮。
      const resumable = pending.validMediaAttempt(rec.mediaAttempt) === true;
      return this.rejectSubmit(resumable
        ? '媒体上传尚未完成：原编号与原上传尝试已保留，请点「继续本笔媒体提交」先核对原上传；占位负载不会按业务重发。'
        : '媒体上传尚未完成，且本机未保存可核对的上传尝试：不能按业务重发。' +
          '原编号与原负载保持不变，请只用「用原编号核对结果」查询，不要重传或换号。');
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
        return this.adoptPublished('同编号结果已核对，未重复提交。');
      }
      if (lateOutcome === 'rejected') {
        return this.adoptRejected('同编号已被服务端明确拒绝归档，本笔未生效。');
      }
      // 已证实未生效的确定性业务拒绝：必须是服务端业务回包（serverRejection 标记）。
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
            submitError: prefix + (error.message || error.code) +
              '。可刷新详情后按新版本继续；刷新只读，不会再次提交。' });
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
      this.lastWriteAction = action;
      this.setData({ completed: true, saving: false, saveProgress: '', unknownResult: false,
        draftLocked: false, serverConfirmed: false,
        draftNotice: '同编号结果已核对，未重复提交。' });
    } else {
      // R4：同号已 published（别页核对成功）按成功结束；已 rejected（别页按明确
      // 拒绝归档）按已拒绝结束；槽位已换新请求不改新记录；真实写盘失败保留 sent。
      const outcome = pending.finishOutcome(requestId, scope, payload);
      if (outcome === 'published') {
        this.adoptPublished('同编号结果已核对，未重复提交。');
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
    await this.refreshAfterSuccess(this.epoch, action);
  },
  startNew() {
    if (!this.data.completed || this.data.detailRefreshing) return;
    pending.clear(this.requestId, this.scope()); // 只清 published 终态；sent 未决保留
    this.opSeq += 1; // R1-a：开启新的一笔后，旧请求的在途操作不再拥有页面
    this.requestId = uid();
    this.pendingPayload = null;
    this.pendingSent = false;
    this.lastWriteAction = null;
    this.setData({ completed: false, requestId: this.requestId, draftLocked: false,
      unknownResult: false, draftNotice: '', submitError: '', saveProgress: '',
      serverConfirmed: false, mediaResumable: false, mediaNotice: '', canResend: true });
  }
});
