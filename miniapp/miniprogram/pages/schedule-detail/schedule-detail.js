const scheduleClient = require('../../utils/schedule-client');
const store = require('../../utils/store');
const business = require('../../utils/business');
const { fail, go } = require('../../utils/ui');
const { day } = require('../../utils/date');
const session = require('../../utils/schedule-session');
const pending = require('../../utils/pending-request');
const mvpCheck = require('../../utils/schedule-mvp-check');
const mvpAttempt = require('../../utils/schedule-mvp-attempt');

const CHANGE_LABEL = { create: '创建', update: '调整', reassign: '改派', cancel: '取消' };

// 仅修正展示映射：把完整内部账号编号收敛为「成员 尾号」。
// 不改写历史原始字段，也不参与任何身份/权限判断。
function safeActorLabel(value) {
  if (typeof value !== 'string' || !value) return '历史成员';
  if (/^u_[0-9a-f]{20,}$/i.test(value) || /^o_[A-Za-z0-9_-]{16,}$/.test(value)) {
    return `成员 ${value.slice(-6)}`;
  }
  return value;
}

function uid(prefix) { return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }

function formatRestDays(restDays) {
  if (!Array.isArray(restDays) || restDays.length === 0) return { hasRestDays: false, restDaysText: '' };
  return { hasRestDays: true, restDaysText: restDays.join('、') };
}

function cloudScheduleView(schedule, workers) {
  const worker = workers && workers.find(w => w.userId === schedule.workerUserId);
  const { hasRestDays, restDaysText } = formatRestDays(schedule.restDays);
  return {
    id: schedule.id,
    trade: schedule.trade,
    stage: schedule.stage,
    workerName: worker ? safeActorLabel(worker.label || worker.userId) : safeActorLabel(schedule.workerUserId || ''),
    startDate: schedule.startDate,
    endDate: schedule.endDate,
    expectedDate: schedule.expectedDate,
    hasRestDays,
    restDaysText,
    content: schedule.content,
    status: schedule.status,
    version: schedule.version,
    mode: 'cloud'
  };
}

function localScheduleView(schedule, accounts) {
  const worker = accounts && accounts.find(a => a.id === schedule.workerId);
  const { hasRestDays, restDaysText } = formatRestDays(schedule.restDays);
  return {
    id: schedule.id,
    trade: schedule.trade,
    stage: schedule.stage,
    workerName: worker ? worker.name : (schedule.workerId || '历史成员'),
    startDate: schedule.start,
    endDate: schedule.end,
    expectedDate: schedule.expected,
    hasRestDays,
    restDaysText,
    content: schedule.content,
    status: schedule.status || 'active',
    version: schedule.version,
    mode: 'local'
  };
}

function cloudRevisionView(rev) {
  const snap = rev.snapshot || {};
  return {
    beforeVersion: rev.beforeVersion,
    afterVersion: rev.afterVersion,
    changeType: rev.changeType,
    changeLabel: CHANGE_LABEL[rev.changeType] || rev.changeType,
    reason: rev.reason,
    actorLabel: safeActorLabel(rev.actorLabel || rev.actorUserId),
    createdAt: rev.createdAt,
    snapshot: {
      trade: snap.trade,
      stage: snap.stage,
      workerName: safeActorLabel(snap.workerUserId),
      startDate: snap.startDate,
      endDate: snap.endDate,
      expectedDate: snap.expectedDate,
      hasRestDays: Array.isArray(snap.restDays) && snap.restDays.length > 0,
      restDaysText: Array.isArray(snap.restDays) ? snap.restDays.join('、') : '',
      content: snap.content,
      status: snap.status,
      version: snap.version
    }
  };
}

function localRevisionView(item) {
  return {
    beforeVersion: item.version - 1,
    afterVersion: item.version,
    changeType: 'update',
    changeLabel: '调整',
    reason: '',
    actorLabel: item.updatedBy || '',
    createdAt: item.updatedAt,
    snapshot: {
      trade: item.trade,
      stage: item.stage,
      workerName: item.workerId,
      startDate: item.start,
      endDate: item.end,
      expectedDate: item.expected,
      hasRestDays: Array.isArray(item.restDays) && item.restDays.length > 0,
      restDaysText: Array.isArray(item.restDays) ? item.restDays.join('、') : '',
      content: item.content,
      status: item.status || 'active',
      version: item.version
    }
  };
}

Page({
  data: {
    error: '',
    errorKind: '',
    loading: false,
    cancelling: false,
    project: null,
    schedule: null,
    revisions: [],
    canManage: false,
    today: day(),
    revPagination: { hasMore: false, nextCursor: null, limit: 20 },
    pendingCancel: null,
    business: false,
    mvpCancelCheckVisible: false,
    mvpCancelBusy: false,
    mvpCancelNotice: '',
    mvpCancelCheckResult: '',
    mvpCancelRequestId: ''
  },
  onLoad(options) {
    this.projectId = options.projectId;
    this.scheduleId = options.id;
    this.business = options.mode === 'business';
    this.epoch = 0;
    this.abandoned = false;
    this.trusted = null;
    this.pendingCorrupt = false;
    this.businessRoles = [];
    this.cloudTarget = null;
    this.revCursor = null;
    this.setData({ business: this.business });
    this.load();
  },
  onUnload() { this.abandoned = true; this.epoch += 1; },
  onShow() { this.load(); },
  load() {
    this.epoch += 1;
    this.revCursor = null;
    this.cloudTarget = null;
    this.businessRoles = [];
    this.setData({ loading: true, error: '', errorKind: '', schedule: null, revisions: [], canManage: false, project: null, revPagination: { hasMore: false, nextCursor: null, limit: 20 },
      mvpCancelCheckVisible: false, mvpCancelBusy: false, mvpCancelNotice: '', mvpCancelCheckResult: '', mvpCancelRequestId: '' });
    this.doLoad(false);
  },
  doLoad(append) {
    const epoch = this.epoch;
    if (this.business) { this.loadBusiness(append, epoch); return; }
    try {
      const state = store.read();
      const localSchedule = state.schedules.find(item => item.id === this.scheduleId && item.projectId === this.projectId);
      if (localSchedule) {
        const project = state.projects.find(item => item.id === this.projectId);
        const canManage = business.canManage(state, this.projectId);
        this.setData({
          project,
          schedule: localScheduleView(localSchedule, state.accounts),
          revisions: (localSchedule.history || []).slice().reverse().map(localRevisionView),
          canManage,
          loading: false
        });
        return;
      }
      const entry = scheduleClient.checkEntry(this.projectId);
      if (!entry.allowed) {
        this.setData({ error: entry.reason, errorKind: 'blocking', loading: false });
        return;
      }
      Promise.all([
        scheduleClient.getScheduleContext(this.projectId),
        scheduleClient.getSchedule(this.projectId, this.scheduleId),
        scheduleClient.listScheduleRevisions(this.projectId, this.scheduleId, { limit: this.data.revPagination.limit, cursor: this.revCursor })
      ]).then(([ctx, scheduleBody, revBody]) => {
        if (epoch !== this.epoch) return;
        const more = (revBody.revisions || []).map(cloudRevisionView);
        this.setData({
          project: ctx.project,
          schedule: cloudScheduleView(scheduleBody.schedule, ctx.workers),
          revisions: append ? this.data.revisions.concat(more) : more,
          canManage: ctx.isManager,
          revPagination: revBody.pagination || { hasMore: false, nextCursor: null, limit: 20 },
          loading: false
        });
        this.restorePendingCancel();
      }).catch(error => {
        if (epoch !== this.epoch) return;
        this.setData({ error: error.message, errorKind: error.kind || 'blocking', loading: false });
      });
    } catch (error) {
      this.setData({ error: error.message, errorKind: 'blocking', loading: false });
    }
  },
  // 试点模式：可信会话 + 允许项目；先本机同 ID 示例的旧路由完全跳过。
  async loadBusiness(append, epoch) {
    try {
      const info = await session.ensure();
      if (epoch !== this.epoch) return;
      if (!info.projects.some(item => item.id === this.projectId)) throw new Error('当前微信账号不是该试点项目的成员。');
      this.trusted = { userId: info.userId, envId: info.envId };
      const membership = info.projects.find(item => item.id === this.projectId);
      this.businessRoles = membership && Array.isArray(membership.roles) ? membership.roles.slice() : [];
      const entry = scheduleClient.checkEntry(this.projectId);
      if (!entry.allowed) throw new Error(entry.reason);
      const [ctx, scheduleBody, revBody] = await Promise.all([
        scheduleClient.getScheduleContext(this.projectId),
        scheduleClient.getSchedule(this.projectId, this.scheduleId),
        scheduleClient.listScheduleRevisions(this.projectId, this.scheduleId, { limit: this.data.revPagination.limit, cursor: this.revCursor })
      ]);
      if (epoch !== this.epoch) return;
      if (!ctx.project || ctx.project.id !== this.projectId) throw new Error('云端项目与当前页面不一致，已停止显示。');
      const more = (revBody.revisions || []).map(cloudRevisionView);
      // C 的目标只取本次云端加载的快照，不取可编辑字段或按钮 dataset。
      this.cloudTarget = Object.freeze({
        projectId: ctx.project.id,
        projectName: typeof ctx.project.name === 'string' ? ctx.project.name : '',
        scheduleId: scheduleBody.schedule.id,
        expectedVersion: scheduleBody.schedule.version
      });
      this.setData({
        project: ctx.project,
        schedule: cloudScheduleView(scheduleBody.schedule, ctx.workers),
        revisions: append ? this.data.revisions.concat(more) : more,
        canManage: ctx.isManager,
        revPagination: revBody.pagination || { hasMore: false, nextCursor: null, limit: 20 },
        loading: false
      });
      this.refreshMvpCancelVisibility();
      this.restoreMvpCancelAttempt();
      this.restorePendingCancel();
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.setData({ error: error.message, errorKind: 'blocking', loading: false, schedule: null, revisions: [], canManage: false, project: null, mvpCancelCheckVisible: false });
    }
  },
  // 恢复本机未决取消：仅同一环境/账号/项目/安排展示；不同身份不展示不发送；畸形进入阻塞态。
  restorePendingCancel() {
    const loaded = pending.read();
    if (loaded.state === 'corrupt') {
      this.pendingCorrupt = true;
      this.setData({ error: loaded.reason, errorKind: 'blocking' });
      return;
    }
    if (loaded.state !== 'ok') return;
    const snapshot = loaded.snapshot;
    const trusted = this.trusted || session.peek();
    if (!trusted) {
      this.setData({ error: '无法确认当前微信身份，未决取消已锁定。请重新进入试点核对。', errorKind: 'blocking' });
      return;
    }
    this.trusted = { userId: trusted.userId, envId: trusted.envId };
    if (!pending.matches(snapshot, { envId: trusted.envId, userId: trusted.userId, projectId: this.projectId, action: 'cancel', scheduleId: this.scheduleId })) return;
    this.setData({ pendingCancel: { ...snapshot, state: 'unknown' }, error: '上次取消结果未知，请勿离开或重复操作。可点击“重试取消”以原原因/原编号重试。', errorKind: 'blocking' });
  },
  // ===== 本轮普通预览窄入口 C：师傅无权取消的限定验证 =====
  mvpCancelScope() {
    const accepted = mvpCheck.gate();
    const target = this.cloudTarget;
    if (!accepted.allowed || !target || !this.trusted) return null;
    return {
      cfg: accepted.cfg,
      envId: this.trusted.envId,
      userId: this.trusted.userId,
      batchId: accepted.cfg.batchId,
      projectId: target.projectId,
      scheduleId: target.scheduleId,
      expectedVersion: target.expectedVersion
    };
  },
  refreshMvpCancelVisibility() {
    const scope = this.mvpCancelScope();
    const schedule = this.data.schedule;
    const target = this.cloudTarget;
    const visible = !!(this.business && scope && schedule && target &&
      !this.data.canManage && schedule.status === 'active' && schedule.version === 1 &&
      this.businessRoles.includes('师傅') && !this.businessRoles.includes('管家') &&
      target.projectId === scope.cfg.mainProjectId &&
      typeof target.projectName === 'string' && target.projectName.startsWith(scope.cfg.projectNamePrefix) &&
      !this.data.error && !this.data.loading && !this.abandoned);
    this.setData({ mvpCancelCheckVisible: visible });
  },
  mvpCancelResultText(record) {
    const outcomes = {
      denied: '服务端拒绝（候选事实）：NO_ACCESS；仍须管理端回读安排仍为 v1、无新增历史或成功回执。',
      'unexpected-success': '异常：服务端接受了该取消请求，测试立即停止，请管理端核对。',
      unknown: '结果未知，测试已停止；不自动重试。',
      inconclusive: '未完成：其它业务码或本地拦截不算服务端权限拒绝，测试已停止。',
      pending: '上次尝试结果未确认，未重发、未换号。'
    };
    return outcomes[record && record.outcome] || '本机测试尝试记录异常，已停止。';
  },
  // 重进只恢复展示已记录的结论：不重发、不换号；他人/畸形记录不展示不覆盖。
  restoreMvpCancelAttempt() {
    const loaded = mvpAttempt.readCancel();
    if (loaded.state === 'corrupt') {
      this.setData({ mvpCancelCheckResult: '本机测试尝试记录异常，已停止；不提供清除、重置或重试。' });
      return;
    }
    if (loaded.state !== 'ok') return;
    const scope = this.mvpCancelScope();
    if (!scope) return;
    if (!mvpAttempt.matchesCancel(loaded.record, scope)) return;
    this.setData({ mvpCancelCheckResult: this.mvpCancelResultText(loaded.record),
      mvpCancelRequestId: loaded.record.requestId });
  },
  async verifyCancelDenied() {
    if (this.data.mvpCancelBusy || this.abandoned || !this.data.mvpCancelCheckVisible ||
        this.data.mvpCancelCheckResult || !this.data.schedule || this.data.loading) return;
    const scope = this.mvpCancelScope();
    if (!scope) { this.setData({ mvpCancelNotice: '本轮测试配置或当前页面状态不符合，未发送任何请求。' }); return; }
    // 先检查既有未决业务：非空或畸形一律阻断，且不覆盖。
    const businessPending = pending.read();
    if (businessPending.state !== 'none') {
      this.setData({ mvpCancelCheckResult: '本机存在未决业务提交或异常记录，已停止；未覆盖、未发送。' });
      return;
    }
    const prior = mvpAttempt.readCancel();
    if (prior.state === 'corrupt') {
      this.setData({ mvpCancelCheckResult: '本机测试尝试记录异常，已停止；不提供清除、重置或重试。' });
      return;
    }
    if (prior.state === 'ok') {
      if (mvpAttempt.matchesCancel(prior.record, scope)) {
        this.setData({ mvpCancelCheckResult: this.mvpCancelResultText(prior.record),
          mvpCancelRequestId: prior.record.requestId });
      } else {
        this.setData({ mvpCancelCheckResult: '本机存在其他账号、环境、批次或目标的测试尝试；未展示、未覆盖、未发送。' });
      }
      return;
    }
    // 配置、目标与身份在同一快照中固定；确认回来再次核对同一快照。
    const plan = { scope, target: { ...this.cloudTarget }, epoch: this.epoch };
    this.setData({ mvpCancelBusy: true, mvpCancelNotice: '' });
    wx.showModal({
      title: '确认验证无权取消（仅本轮测试）',
      content: `以当前本人微信身份，对本安排（第 ${plan.target.expectedVersion} 版）发送一次取消请求，预期被服务端拒绝；不改变正常取消页权限，也不会把本地拦截当作服务端证明。`,
      success: async (res) => {
        if (!res.confirm) {
          this.setData({ mvpCancelBusy: false, mvpCancelNotice: '已取消，未发送任何请求。' });
          return;
        }
        const again = this.mvpCancelScope();
        const sameTarget = this.cloudTarget && plan.target &&
          this.cloudTarget.projectId === plan.target.projectId &&
          this.cloudTarget.scheduleId === plan.target.scheduleId &&
          this.cloudTarget.expectedVersion === plan.target.expectedVersion;
        const stable = !this.abandoned && plan.epoch === this.epoch && again && sameTarget &&
          again.cfg.batchId === plan.scope.batchId && again.cfg.mainProjectId === plan.scope.projectId &&
          again.userId === plan.scope.userId && again.envId === plan.scope.envId &&
          this.data.mvpCancelCheckVisible && !this.data.mvpCancelCheckResult;
        if (!stable) {
          this.setData({ mvpCancelBusy: false, mvpCancelNotice: '确认期间页面、项目或身份已变化，未发送任何请求。' });
          return;
        }
        const pendingAgain = pending.read();
        if (pendingAgain.state !== 'none') {
          this.setData({ mvpCancelBusy: false, mvpCancelCheckResult: '本机存在未决业务提交或异常记录，已停止；未覆盖、未发送。' });
          return;
        }
        const record = {
          schema: mvpAttempt.SCHEMA_CANCEL,
          envId: again.envId,
          userId: again.userId,
          batchId: again.batchId,
          projectId: plan.target.projectId,
          action: mvpAttempt.CANCEL_ACTION,
          scheduleId: plan.target.scheduleId,
          expectedVersion: plan.target.expectedVersion,
          requestId: uid('mvp-check'),
          reason: mvpAttempt.CANCEL_REASON,
          createdAt: new Date().toISOString(),
          outcome: 'pending'
        };
        try {
          mvpAttempt.saveCancel(record);
        } catch (error) {
          // 落盘失败、本机已有尝试或畸形记录：零发送且不改动既有记录。
          this.setData({ mvpCancelBusy: false,
            mvpCancelCheckResult: error.message || '测试尝试无法保存到本机，已停止发送。' });
          return;
        }
        let outcome;
        try {
          const entry = scheduleClient.checkEntry(plan.target.projectId);
          if (entry.allowed) {
            // 常规入口已开启：直接复用真实客户端的发送与业务错误分类。
            await scheduleClient.cancelSchedule(plan.target.projectId, plan.target.scheduleId,
              plan.target.expectedVersion, mvpAttempt.CANCEL_REASON, { requestId: record.requestId });
          } else {
            // 常规入口未开启（测试配置独立于业务入口）：限定方法直达同一原生调用。
            await mvpCheck.callLimited('cancelSchedule', plan.target.projectId, {
              scheduleId: plan.target.scheduleId, expectedVersion: plan.target.expectedVersion,
              requestId: record.requestId, reason: mvpAttempt.CANCEL_REASON
            });
          }
          outcome = 'unexpected-success';
        } catch (error) {
          if (error && error.code === 'NO_ACCESS' && error.kind === 'entry') outcome = 'denied';
          else if (!error || error.kind === 'unknown') outcome = 'unknown';
          else outcome = 'inconclusive';
        }
        // 结果事实无论页面是否仍活跃都留痕；页面状态只在世代未变时更新。
        mvpAttempt.finishCancel(record, outcome);
        if (this.abandoned || plan.epoch !== this.epoch) return;
        const saved = mvpAttempt.readCancel();
        this.setData({ mvpCancelBusy: false,
          mvpCancelCheckResult: this.mvpCancelResultText(saved.state === 'ok' ? saved.record : { ...record, outcome }),
          mvpCancelRequestId: record.requestId });
      }
    });
  },
  loadMoreRevisions() {
    if (!this.data.revPagination.hasMore || this.data.loading || this.data.cancelling) return;
    this.revCursor = this.data.revPagination.nextCursor;
    this.setData({ loading: true });
    this.doLoad(true);
  },
  edit() {
    if (!this.data.canManage || !this.data.schedule || this.data.schedule.status !== 'active' || this.data.loading || this.data.error) return;
    const suffix = this.business ? '&mode=business' : '';
    go(`/pages/schedule/schedule?projectId=${this.projectId}&id=${this.scheduleId}${suffix}`);
  },
  cancel() {
    // 取消入口区分 blocking/unknown/recoverable：
    // - blocking（权限、加载、在途、未知结果）限制保留；
    // - recoverable（业务/校验失败）允许重新填写原因后再次提交。
    if (!this.data.canManage || !this.data.schedule || this.data.schedule.status !== 'active' || this.data.loading || this.data.cancelling) return;
    if (this.data.error && this.data.errorKind === 'blocking') return;
    if (this.data.pendingCancel && this.data.pendingCancel.state === 'unknown') return;
    if (this.pendingCorrupt) {
      this.setData({ error: '本地未决提交记录异常，已停止提交。请联系管家核对后再操作。', errorKind: 'blocking' });
      return;
    }
    wx.showModal({
      title: '取消施工安排',
      editable: true,
      placeholderText: '请填写取消原因（1-200字）',
      success: async (res) => {
        if (!res.confirm) return;
        const reason = (res.content || '').trim();
        if (!reason || reason.length > 200) {
          this.setData({ error: '取消原因须为 1-200 字。', errorKind: 'recoverable' });
          return fail(new Error('取消原因须为 1-200 字。'));
        }
        if (!this.trusted) return this.startCancelLegacy(reason);
        // 发送前先落本机快照；写入失败零发送。
        const snapshot = {
          schema: pending.SCHEMA,
          envId: this.trusted.envId,
          userId: this.trusted.userId,
          projectId: this.projectId,
          action: 'cancel',
          requestId: uid('req'),
          scheduleId: this.scheduleId,
          expectedVersion: this.data.schedule.version,
          payload: { reason },
          createdAt: new Date().toISOString()
        };
        try {
          pending.save(snapshot);
        } catch (error) {
          // 槽位被其他请求占用或本机记录无法识别：零发送，且不改动已有记录。
          const occupied = error && (error.code === 'PENDING_OCCUPIED' || error.code === 'PENDING_CORRUPT');
          this.setData({
            cancelling: false,
            error: occupied ? error.message : '未决提交无法保存到本机，已停止发送。',
            errorKind: 'blocking'
          });
          return;
        }
        this.setData({ cancelling: true, pendingCancel: { ...snapshot, state: 'pending' }, error: '', errorKind: '' });
        try {
          await this.sendCancel(snapshot);
        } catch (error) {
          this.handleCancelError(error, snapshot);
        }
      }
    });
  },
  startCancelLegacy(reason) {
    const snapshot = {
      requestId: uid('req'),
      projectId: this.projectId,
      scheduleId: this.scheduleId,
      version: this.data.schedule.version,
      reason,
      state: 'pending'
    };
    this.setData({ cancelling: true, pendingCancel: snapshot, error: '', errorKind: '' });
    return this.sendCancelLegacy(snapshot).catch(error => { this.handleCancelErrorLegacy(error, snapshot); });
  },
  // 迟到结果只终结自己的记录；页面已离开时不再回写或触发刷新。
  async sendCancel(snapshot) {
    const epoch = this.epoch;
    const active = () => !this.abandoned && epoch === this.epoch;
    await scheduleClient.cancelSchedule(snapshot.projectId, snapshot.scheduleId, snapshot.expectedVersion, snapshot.payload.reason, { requestId: snapshot.requestId });
    pending.clear(snapshot.requestId);
    if (!active()) return;
    this.setData({ cancelling: false, pendingCancel: null });
    wx.showToast({ title: '已取消', icon: 'success' });
    this.load();
  },
  async sendCancelLegacy(snapshot) {
    await scheduleClient.cancelSchedule(snapshot.projectId, snapshot.scheduleId, snapshot.version, snapshot.reason, { requestId: snapshot.requestId });
    this.setData({ cancelling: false, pendingCancel: null });
    wx.showToast({ title: '已取消', icon: 'success' });
    this.load();
  },
  handleCancelError(error, snapshot) {
    const kind = error && error.kind ? error.kind : 'unknown';
    if (kind === 'unknown') {
      if (this.abandoned) return;
      this.setData({ cancelling: false, pendingCancel: { ...snapshot, state: 'unknown' }, error: '取消结果未知，请勿离开或重复操作。可点击“重试取消”以原原因/原编号重试。', errorKind: 'blocking' });
    } else {
      // 明确拒绝：仅终结本请求的记录，不触碰其他未决请求。
      pending.clear(snapshot.requestId);
      if (this.abandoned) return;
      this.setData({
        cancelling: false,
        pendingCancel: { ...snapshot, state: 'failed' },
        error: error.message || '取消失败',
        errorKind: kind === 'entry' || kind === 'blocking' ? 'blocking' : 'recoverable'
      });
    }
  },
  handleCancelErrorLegacy(error, snapshot) {
    const kind = error && error.kind ? error.kind : (this.isNetworkUnknown(error) ? 'unknown' : 'recoverable');
    if (kind === 'unknown') {
      this.setData({ cancelling: false, pendingCancel: { ...snapshot, state: 'unknown' }, error: '取消结果未知，请勿离开，可点击“重试取消”以原原因重试。', errorKind: 'blocking' });
    } else {
      this.setData({ cancelling: false, pendingCancel: { ...snapshot, state: 'failed' }, error: error.message || '取消失败', errorKind: 'recoverable' });
    }
  },
  isNetworkUnknown(error) {
    return error && (error.kind === 'unknown' || error.code === 'TIMEOUT' || error.code === 'NETWORK' || error.code === 'ECONNRESET' || error.message && /超时|网络|timeout|network/i.test(error.message));
  },
  retryCancel() {
    const shown = this.data.pendingCancel;
    if (!shown || shown.state !== 'unknown') return;
    if (!this.trusted) return this.retryCancelLegacy();
    const stored = pending.read();
    if (stored.state !== 'ok'
      || !pending.matches(stored.snapshot, { envId: this.trusted.envId, userId: this.trusted.userId, projectId: this.projectId, action: 'cancel', scheduleId: this.scheduleId })
      || !pending.matchesRequest(stored.snapshot, { requestId: shown.requestId, action: 'cancel', scheduleId: shown.scheduleId, expectedVersion: shown.expectedVersion, payload: shown.payload })) {
      this.setData({ cancelling: false, error: '未决取消与本机记录不一致，已停止发送。请联系管家核对结果。', errorKind: 'blocking' });
      return;
    }
    this.setData({ cancelling: true, error: '', errorKind: '' });
    this.sendCancel(stored.snapshot).catch(error => { this.handleCancelError(error, stored.snapshot); });
  },
  retryCancelLegacy() {
    const snapshot = this.data.pendingCancel;
    if (!snapshot || snapshot.state !== 'unknown') return;
    this.setData({ cancelling: true, error: '', errorKind: '' });
    this.sendCancelLegacy({ ...snapshot, state: 'pending' }).catch(error => { this.handleCancelErrorLegacy(error, snapshot); });
  }
  // unknown 状态下不提供“我已核对”清除入口；只能通过原快照重试或返回列表刷新
});
