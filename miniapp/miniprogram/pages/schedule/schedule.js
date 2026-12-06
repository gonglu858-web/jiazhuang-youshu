const store = require('../../utils/store');
const business = require('../../utils/business');
const { STAGES } = require('../../utils/seed');
const { day } = require('../../utils/date');
const { fail, go } = require('../../utils/ui');
const scheduleClient = require('../../utils/schedule-client');
const session = require('../../utils/schedule-session');
const pending = require('../../utils/pending-request');

const suggestedStage = { '水电': '水电隐蔽工程', '泥瓦': '砌墙', '木工': '木工施工' };

function uid(prefix) { return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }

function formSignature(form, reason, expectedConfirmed) {
  // 用于判断业务负载是否变化；变化后应分配新 requestId
  return JSON.stringify({
    trade: form.trade,
    stage: form.stage,
    workerId: form.workerId,
    start: form.start,
    end: form.end,
    expected: form.expected,
    restDays: [...new Set((form.restDays || []).filter(d => typeof d === 'string'))].sort(),
    content: typeof form.content === 'string' ? form.content.trim() : form.content,
    reason: typeof reason === 'string' ? reason.trim() : reason,
    expectedConfirmed: !!expectedConfirmed
  });
}

// 判断是否只更换了责任人（改派需与其他调整分开提交）
function formSignatureNoWorker(form, expectedConfirmed) {
  return JSON.stringify({
    trade: form.trade,
    stage: form.stage,
    start: form.start,
    end: form.end,
    expected: form.expected,
    restDays: [...new Set((form.restDays || []).filter(d => typeof d === 'string'))].sort(),
    content: typeof form.content === 'string' ? form.content.trim() : form.content,
    expectedConfirmed: !!expectedConfirmed
  });
}

Page({
  data: {
    error: '',
    errorKind: '', // 'blocking' | 'recoverable'
    loading: false,
    saving: false,
    mode: 'local',
    project: null,
    stages: STAGES,
    trades: [],
    workers: [],
    form: { restDays: [] },
    reason: '',
    restDate: day(),
    expectedConfirmed: false,
    expectedDateMismatch: false,
    isEdit: false,
    canManage: false,
    pendingRequest: null,
    business: false,
    lastRequestIdForReview: ''
  },
  onLoad(options) {
    this.projectId = options.projectId;
    this.scheduleId = options.id || '';
    this.business = options.mode === 'business';
    this.epoch = 0;
    this.abandoned = false;
    this.trusted = null;
    this.pendingCorrupt = false;
    this.requestId = uid('req');
    this.lastRequestPayload = '';
    this.setData({ business: this.business });
    this.init();
  },
  // 页面离开后，任何迟到结果都不得回写或导航；记录清理仍按 requestId 自行终结。
  onUnload() { this.abandoned = true; this.epoch += 1; },
  init() {
    this.epoch += 1;
    this.setData({ loading: true, error: '', errorKind: '', saving: false, canManage: false });
    const entry = scheduleClient.checkEntry(this.projectId);
    if (entry.allowed) {
      if (this.business) { this.initTrusted(this.epoch); return; }
      this.initCloud();
      return;
    }
    if (this.business) {
      // 试点模式：入口关闭/环境不符时清除业务数据，不回落本机示例。
      this.setData({ error: entry.reason, errorKind: 'blocking', loading: false });
      return;
    }
    try {
      // 入口禁用：只能使用本机示例数据
      const state = store.read();
      if (this.scheduleId) {
        const localSchedule = state.schedules.find(item => item.id === this.scheduleId && item.projectId === this.projectId);
        if (localSchedule) {
          this.setLocalForm(localSchedule, state);
          return;
        }
        throw new Error('没有找到此施工安排。');
      }
      const localProject = state.projects.find(item => item.id === this.projectId);
      if (!localProject) {
        throw new Error(entry.reason);
      }
      this.initLocalCreate(state);
    } catch (error) {
      this.setData({ error: error.message, errorKind: 'blocking', loading: false });
    }
  },
  // 试点模式：先建立可信会话（服务端身份），再加载云端上下文；身份失败即停止，不使用本机数据。
  async initTrusted(epoch) {
    try {
      const info = await session.ensure();
      if (epoch !== this.epoch) return;
      if (!info.projects.some(item => item.id === this.projectId)) throw new Error('当前微信账号不是该试点项目的成员。');
      this.trusted = { userId: info.userId, envId: info.envId };
      this.initCloud();
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.setData({ error: error.message, errorKind: 'blocking', loading: false, canManage: false });
    }
  },
  initCloud() {
    if (this.scheduleId) this.initCloudEdit();
    else this.initCloudCreate();
  },
  initLocalCreate(state) {
    if (!business.canManage(state, this.projectId)) throw new Error('仅项目管家可以维护施工安排。');
    const members = state.members.filter(item => item.projectId === this.projectId && item.status === 'active' && item.roles.includes('师傅'));
    const trades = [...new Set(members.reduce((all, member) => all.concat(member.trades), []))];
    if (!trades.length) throw new Error('本项目尚无获授权工种的师傅，暂不能安排施工。');
    const trade = trades[0];
    const form = { trade, stage: suggestedStage[trade] || STAGES[0], start: day(), end: day(), expected: day(), content: '', restDays: [], workerId: '' };
    this.setData({ mode: 'local', project: business.project(state, this.projectId), canManage: true, trades, form, tradeIndex: 0, stageIndex: STAGES.indexOf(form.stage), restDate: form.start, isEdit: false, loading: false });
    this.refreshLocalWorkers(members, state.accounts);
    this.lastRequestPayload = formSignature(form, '', false);
  },
  setLocalForm(schedule, state) {
    if (!business.canManage(state, this.projectId)) throw new Error('仅项目管家可以维护施工安排。');
    const members = state.members.filter(item => item.projectId === this.projectId && item.status === 'active' && item.roles.includes('师傅'));
    const trades = [...new Set(members.reduce((all, member) => all.concat(member.trades), []))];
    const form = {
      id: schedule.id,
      version: schedule.version,
      trade: schedule.trade,
      stage: schedule.stage,
      workerId: schedule.workerId,
      start: schedule.start,
      end: schedule.end,
      expected: schedule.expected,
      content: schedule.content,
      restDays: [...(schedule.restDays || [])]
    };
    const mismatch = form.expected !== form.end;
    this.setData({ mode: 'local', project: business.project(state, this.projectId), canManage: true, trades, form, tradeIndex: trades.indexOf(form.trade), stageIndex: STAGES.indexOf(form.stage), reason: '', restDate: form.start, expectedDateMismatch: mismatch, expectedConfirmed: false, isEdit: true, loading: false });
    this.refreshLocalWorkers(members, state.accounts);
    this.lastRequestPayload = formSignature(form, '', false);
  },
  initCloudCreate() {
    const epoch = this.epoch;
    scheduleClient.getScheduleContext(this.projectId).then(body => {
      if (epoch !== this.epoch) return;
      if (!body.isManager) throw new Error('仅项目管家可以维护施工安排。');
      const trades = body.trades && body.trades.length ? body.trades : [];
      if (!trades.length) throw new Error('本项目尚无获授权工种的师傅，暂不能安排施工。');
      const trade = trades[0];
      const form = { trade, stage: suggestedStage[trade] || STAGES[0], start: day(), end: day(), expected: day(), content: '', restDays: [], workerId: '' };
      this.allWorkers = body.workers;
      this.setData({ mode: 'cloud', project: body.project, canManage: true, trades, workers: body.workers.map(w => ({ id: w.userId, name: w.label || w.userId })), form, tradeIndex: 0, stageIndex: STAGES.indexOf(form.stage), restDate: form.start, isEdit: false, loading: false });
      this.refreshCloudWorkers(body.workers);
      this.lastRequestPayload = formSignature(form, '', false);
      this.originalWorkerId = this.data.form.workerId;
      this.originalSignatureNoWorker = formSignatureNoWorker(this.data.form, false);
      this.restorePending();
    }).catch(error => {
      if (epoch !== this.epoch) return;
      this.setData({ error: error.message, errorKind: this.errorKindOf(error), loading: false, canManage: false });
    });
  },
  initCloudEdit() {
    const epoch = this.epoch;
    Promise.all([
      scheduleClient.getScheduleContext(this.projectId),
      scheduleClient.getSchedule(this.projectId, this.scheduleId)
    ]).then(([ctx, scheduleBody]) => {
      if (epoch !== this.epoch) return;
      if (!ctx.isManager) throw new Error('仅项目管家可以维护施工安排。');
      const schedule = scheduleBody.schedule;
      const form = {
        id: schedule.id,
        version: schedule.version,
        trade: schedule.trade,
        stage: schedule.stage,
        workerId: schedule.workerUserId,
        start: schedule.startDate,
        end: schedule.endDate,
        expected: schedule.expectedDate,
        content: schedule.content,
        restDays: [...(schedule.restDays || [])]
      };
      const mismatch = form.expected !== form.end;
      this.allWorkers = ctx.workers;
      this.setData({ mode: 'cloud', project: ctx.project, canManage: true, trades: ctx.trades, workers: ctx.workers.map(w => ({ id: w.userId, name: w.label || w.userId })), form, tradeIndex: ctx.trades.indexOf(form.trade), stageIndex: STAGES.indexOf(form.stage), reason: '', restDate: form.start, expectedDateMismatch: mismatch, expectedConfirmed: false, isEdit: true, loading: false });
      this.refreshCloudWorkers(ctx.workers);
      this.lastRequestPayload = formSignature(form, '', false);
      this.originalWorkerId = form.workerId;
      this.originalSignatureNoWorker = formSignatureNoWorker(form, false);
      this.restorePending();
    }).catch(error => {
      if (epoch !== this.epoch) return;
      this.setData({ error: error.message, errorKind: this.errorKindOf(error), loading: false, canManage: false });
    });
  },
  // 退出重进后恢复未决提交：只有同一环境、可信账号、项目（及安排）才展示与重试；
  // 不同账号/项目/环境一律不展示不发送；缓存畸形进入阻塞态且不提供"清空后再试"。
  restorePending() {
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
      this.setData({ error: '无法确认当前微信身份，未决提交已锁定。请重新进入试点。', errorKind: 'blocking' });
      return;
    }
    this.trusted = { userId: trusted.userId, envId: trusted.envId };
    if (!pending.matches(snapshot, { envId: trusted.envId, userId: trusted.userId, projectId: this.projectId })) return;
    if (snapshot.action === 'cancel') return; // 取消在详情页恢复
    if (snapshot.action === 'create' && this.scheduleId) return;
    if ((snapshot.action === 'update' || snapshot.action === 'reassign') && snapshot.scheduleId !== this.scheduleId) return;
    this.requestId = snapshot.requestId;
    if (snapshot.payload.form) {
      const form = {
        ...this.data.form,
        ...snapshot.payload.form,
        id: snapshot.scheduleId || undefined,
        version: snapshot.expectedVersion || null,
        workerId: snapshot.payload.form.workerUserId,
        start: snapshot.payload.form.startDate,
        end: snapshot.payload.form.endDate,
        expected: snapshot.payload.form.expectedDate
      };
      this.setData({ form, isEdit: !!snapshot.scheduleId, reason: snapshot.payload.reason || '', expectedConfirmed: !!snapshot.payload.expectedConfirmed });
    }
    this.lastRequestPayload = formSignature(this.data.form, snapshot.payload.reason || '', !!snapshot.payload.expectedConfirmed);
    this.setData({
      pendingRequest: { ...snapshot, state: 'unknown', payloadSignature: this.lastRequestPayload },
      error: '上次提交结果未知，请勿修改内容，可点击“重试”以原内容/原编号再次提交。',
      errorKind: 'blocking'
    });
  },
  errorKindOf(error) {
    if (error && typeof error.kind === 'string') {
      // validation 与 business 均属于可纠正错误；entry/unknown/blocking 保持阻塞
      if (error.kind === 'validation' || error.kind === 'business') return 'recoverable';
      return error.kind;
    }
    return 'blocking';
  },
  refreshLocalWorkers(members, accounts) {
    const workers = members.filter(item => item.trades.includes(this.data.form.trade)).map(item => ({ id: item.userId, name: (accounts.find(a => a.id === item.userId) || {}).name || item.userId }));
    let workerIndex = workers.findIndex(item => item.id === this.data.form.workerId);
    if (workerIndex < 0) workerIndex = 0;
    this.setData({ workers, workerIndex, 'form.workerId': workers[workerIndex] ? workers[workerIndex].id : '' });
  },
  refreshCloudWorkers(workers) {
    const list = workers.filter(w => w.trades.includes(this.data.form.trade)).map(w => ({ id: w.userId, name: w.label || w.userId }));
    let workerIndex = list.findIndex(item => item.id === this.data.form.workerId);
    if (workerIndex < 0) workerIndex = 0;
    this.setData({ workers: list, workerIndex, 'form.workerId': list[workerIndex] ? list[workerIndex].id : '' });
  },
  refreshWorkers() {
    if (this.data.mode === 'local') {
      const state = store.read();
      const members = state.members.filter(item => item.projectId === this.projectId && item.status === 'active' && item.roles.includes('师傅'));
      this.refreshLocalWorkers(members, state.accounts);
    } else {
      this.refreshCloudWorkers(this.allWorkers || []);
    }
  },
  isPendingUnknown() {
    return this.data.pendingRequest && this.data.pendingRequest.state === 'unknown';
  },
  guardUnknown() {
    if (this.isPendingUnknown()) {
      this.setData({ error: '已有未确认提交，请先重试或核对结果后再修改。', errorKind: 'blocking' });
      return true;
    }
    return false;
  },
  changeTrade(event) {
    if (this.guardUnknown()) return;
    const index = Number(event.detail.value);
    const trade = this.data.trades[index];
    const stage = suggestedStage[trade] || STAGES[0];
    this.setData({ tradeIndex: index, stageIndex: STAGES.indexOf(stage), 'form.trade': trade, 'form.stage': stage });
    this.refreshWorkers();
  },
  changeStage(event) {
    if (this.guardUnknown()) return;
    const index = Number(event.detail.value); this.setData({ stageIndex: index, 'form.stage': STAGES[index] });
  },
  changeWorker(event) {
    if (this.guardUnknown()) return;
    const index = Number(event.detail.value); this.setData({ workerIndex: index, 'form.workerId': this.data.workers[index].id });
  },
  input(event) {
    if (this.guardUnknown()) return;
    const field = event.currentTarget.dataset.field;
    if (['start', 'end', 'expected', 'content'].includes(field)) {
      const form = { ...this.data.form, [field]: event.detail.value };
      const mismatch = form.expected !== form.end;
      // 预计日期发生变化时重置确认状态；一致时无需确认
      this.setData({ form, expectedDateMismatch: mismatch, expectedConfirmed: mismatch ? false : false });
    }
  },
  inputReason(event) {
    if (this.guardUnknown()) return;
    this.setData({ reason: event.detail.value });
  },
  toggleExpectedConfirmed() {
    if (this.guardUnknown()) return;
    this.setData({ expectedConfirmed: !this.data.expectedConfirmed });
  },
  chooseRest(event) { this.setData({ restDate: event.detail.value }); },
  addRest() {
    if (this.guardUnknown()) return;
    const { form, restDate } = this.data;
    if (restDate < form.start || restDate > form.end) return fail(new Error('请选择施工日期范围内的休息／停工日。'));
    this.setData({ 'form.restDays': [...new Set(form.restDays.concat(restDate))].sort() });
  },
  removeRest(event) {
    if (this.guardUnknown()) return;
    this.setData({ 'form.restDays': this.data.form.restDays.filter(date => date !== event.currentTarget.dataset.date) });
  },
  buildCloudForm() {
    const form = this.data.form;
    return {
      stage: form.stage,
      trade: form.trade,
      workerUserId: form.workerId,
      startDate: form.start,
      endDate: form.end,
      expectedDate: form.expected,
      restDays: form.restDays,
      content: form.content.trim()
    };
  },
  ensureFreshRequestId() {
    const payload = formSignature(this.data.form, this.data.reason, this.data.expectedConfirmed);
    if (payload !== this.lastRequestPayload) {
      this.requestId = uid('req');
      this.lastRequestPayload = payload;
    }
  },
  save() {
    if (this.data.saving || this.data.loading) return;
    if (this.isPendingUnknown()) {
      this.setData({ error: '已有未确认提交，请先重试或核对结果后再修改。', errorKind: 'blocking' });
      return;
    }
    if (!this.data.canManage) return fail(new Error('仅项目管家可以维护施工安排。'));
    // 阻断错误禁止保存；可纠正错误在点击保存时清空，允许重新校验
    if (this.data.error && this.data.errorKind === 'blocking') return;
    this.setData({ saving: true, error: '', errorKind: '' });
    if (this.data.mode === 'cloud') this.saveCloud();
    else this.saveLocal();
  },
  saveLocal() {
    try {
      const state = store.read();
      const next = business.saveSchedule(state, this.projectId, this.data.form, new Date().toISOString(), store.uid('plan'));
      store.write(next);
      this.setData({ saving: false });
      wx.showToast({ title: '已保存到本机', icon: 'success' });
      wx.navigateBack();
    } catch (error) {
      this.setData({ saving: false, error: error.message, errorKind: this.errorKindOf(error) });
      fail(error);
    }
  },
  actionForForm() {
    if (!this.data.form.id) return 'create';
    if (this.data.form.workerId !== this.originalWorkerId) return 'reassign';
    return 'update';
  },
  onlyWorkerChanged() {
    return formSignatureNoWorker(this.data.form, this.data.expectedConfirmed) === this.originalSignatureNoWorker;
  },
  async saveCloud() {
    // 试点路径：可信身份 + 本机未决快照；无可信身份时退回旧内存态（非试点入口，不在 MVP 可达链路）。
    if (!this.trusted) return this.saveCloudLegacy();
    if (this.pendingCorrupt) {
      this.setData({ saving: false, error: '本地未决提交记录异常，已停止提交。请联系管家核对后再操作。', errorKind: 'blocking' });
      return;
    }
    const existing = this.data.pendingRequest;
    if (existing && existing.state === 'unknown') {
      const payloadNow = formSignature(this.data.form, this.data.reason, this.data.expectedConfirmed);
      if (existing.payloadSignature !== payloadNow) {
        this.setData({ saving: false, error: '已有未确认提交，请先以原内容重试或核对结果后再修改。', errorKind: 'blocking' });
        return;
      }
      return this.sendPending(existing);
    }
    const action = this.actionForForm();
    if (action === 'reassign' && !this.onlyWorkerChanged()) {
      this.setData({ saving: false, error: '改派责任人需与其他调整分开提交，请先保存其他修改。', errorKind: 'recoverable' });
      return;
    }
    const reason = (this.data.reason || '').trim();
    const isEdit = !!this.data.form.id;
    if (isEdit && (!reason || reason.length > 200)) {
      this.setData({ saving: false, error: action === 'reassign' ? '改派须填写 1-200 字原因。' : '调整安排须填写 1-200 字原因。', errorKind: 'recoverable' });
      return;
    }
    this.ensureFreshRequestId();
    const confirmed = !!this.data.expectedConfirmed;
    const payload = action === 'reassign'
      ? { workerUserId: this.data.form.workerId, reason }
      : { form: this.buildCloudForm(), reason, expectedConfirmed: confirmed };
    // 本机已有其他账号/环境/项目的未决记录：不得覆盖，也不得复用该槽位发送。
    const stored = pending.read();
    if (stored.state === 'corrupt') {
      this.pendingCorrupt = true;
      this.setData({ saving: false, error: stored.reason, errorKind: 'blocking' });
      return;
    }
    if (stored.state === 'ok' && !pending.matches(stored.snapshot, { envId: this.trusted.envId, userId: this.trusted.userId, projectId: this.projectId })) {
      this.setData({ saving: false, error: '本机存在其他账号、环境或项目的未决提交，请先在该账号下核对结果后再提交。', errorKind: 'blocking' });
      return;
    }
    const snapshot = {
      schema: pending.SCHEMA,
      envId: this.trusted.envId,
      userId: this.trusted.userId,
      projectId: this.projectId,
      action,
      requestId: this.requestId,
      scheduleId: isEdit ? this.data.form.id : null,
      expectedVersion: isEdit ? this.data.form.version : null,
      payload,
      createdAt: new Date().toISOString()
    };
    try {
      pending.save(snapshot);
    } catch (error) {
      // 保存失败或槽位被其他请求占用：零发送，且不改动已有记录。
      const occupied = error && (error.code === 'PENDING_OCCUPIED' || error.code === 'PENDING_CORRUPT');
      this.setData({
        saving: false,
        error: occupied ? error.message : '未决提交无法保存到本机，已停止发送。',
        errorKind: 'blocking'
      });
      return;
    }
    this.currentSignature = formSignature(this.data.form, this.data.reason, this.data.expectedConfirmed);
    this.setData({ pendingRequest: { ...snapshot, state: 'pending', payloadSignature: this.currentSignature }, error: '', errorKind: '' });
    return this.sendPending(snapshot);
  },
  // 发送只接受本机快照，不读取页面实时表单；未知结果保留原编号，明确拒绝安全终结。
  // 迟到结果只能终结自己的记录；页面已离开或世代已变化时不再回写或导航。
  async sendPending(snapshot) {
    const epoch = this.epoch;
    const active = () => !this.abandoned && epoch === this.epoch;
    this.setData({ saving: true, error: '', errorKind: '', lastRequestIdForReview: '' });
    const options = { requestId: snapshot.requestId, expectedConfirmed: !!snapshot.payload.expectedConfirmed };
    try {
      if (snapshot.action === 'create') {
        await scheduleClient.createSchedule(snapshot.projectId, snapshot.payload.form, options);
      } else if (snapshot.action === 'update') {
        await scheduleClient.updateSchedule(snapshot.projectId, snapshot.scheduleId, snapshot.expectedVersion, snapshot.payload.form, snapshot.payload.reason, options);
      } else {
        await scheduleClient.reassignSchedule(snapshot.projectId, snapshot.scheduleId, snapshot.expectedVersion, snapshot.payload.workerUserId, snapshot.payload.reason, options);
      }
      // 成功的提交只终结自己那条记录；即使页面已离开，也不会删除其他请求。
      pending.clear(snapshot.requestId);
      if (!active()) return;
      this.lastRequestPayload = '';
      this.requestId = uid('req');
      this.setData({ saving: false, pendingRequest: null });
      wx.showToast({ title: snapshot.action === 'reassign' ? '已改派' : '已保存', icon: 'success' });
      wx.navigateBack();
    } catch (error) {
      const kind = error && error.kind ? error.kind : 'unknown';
      if (kind === 'unknown') {
        if (!active()) return;
        this.setData({
          saving: false,
          error: '提交结果未知，请勿修改内容，可点击“重试”以原内容/原编号再次提交。',
          errorKind: 'blocking',
          lastRequestIdForReview: snapshot.requestId,
          pendingRequest: { ...snapshot, state: 'unknown', payloadSignature: this.currentSignature || formSignature(this.data.form, this.data.reason, this.data.expectedConfirmed) }
        });
      } else {
        // 明确拒绝：服务端已有确定结论，仅终结本请求的记录。
        pending.clear(snapshot.requestId);
        if (!active()) return;
        this.setData({
          saving: false,
          error: error.message || '提交失败',
          errorKind: kind === 'entry' || kind === 'blocking' ? 'blocking' : 'recoverable',
          lastRequestIdForReview: snapshot.requestId,
          pendingRequest: { ...snapshot, state: 'failed' }
        });
      }
    }
  },
  async saveCloudLegacy() {
    let pendingNow = this.data.pendingRequest;
    const currentPayload = formSignature(this.data.form, this.data.reason, this.data.expectedConfirmed);
    if (pendingNow && pendingNow.state === 'unknown') {
      // unknown 状态不允许修改内容，只能以原快照重试
      if (pendingNow.payload !== currentPayload) {
        this.setData({ saving: false, error: '已有未确认提交，请先以原内容重试或核对结果后再修改。', errorKind: 'blocking' });
        return;
      }
      this.setData({ saving: true, error: '', errorKind: '' });
      return this.sendCloud(pendingNow);
    }
    // 新提交或 recoverable 失败后重编辑：按当前内容生成新 pending
    this.ensureFreshRequestId();
    const reason = (this.data.reason || '').trim();
    const isEdit = !!this.data.form.id;
    if (isEdit && (!reason || reason.length > 200)) {
      this.setData({ saving: false, error: '调整安排须填写 1-200 字原因。', errorKind: 'recoverable' });
      return;
    }
    pendingNow = {
      requestId: this.requestId,
      payload: currentPayload,
      projectId: this.projectId,
      scheduleId: this.data.form.id || null,
      version: this.data.form.version || null,
      cloudForm: this.buildCloudForm(),
      reason,
      expectedConfirmed: this.data.expectedConfirmed || false,
      isEdit,
      state: 'pending'
    };
    this.setData({ pendingRequest: pendingNow, error: '', errorKind: '' });
    try {
      await this.sendCloud(pendingNow);
    } catch (error) {
      this.handleSendError(error, pendingNow);
    }
  },
  async sendCloud(pendingNow) {
    const options = { requestId: pendingNow.requestId, expectedConfirmed: pendingNow.expectedConfirmed };
    if (pendingNow.isEdit) {
      await scheduleClient.updateSchedule(pendingNow.projectId, pendingNow.scheduleId, pendingNow.version, pendingNow.cloudForm, pendingNow.reason, options);
    } else {
      await scheduleClient.createSchedule(pendingNow.projectId, pendingNow.cloudForm, options);
    }
    // 成功：清理未确认状态并返回
    this.lastRequestPayload = '';
    this.requestId = uid('req');
    this.setData({ saving: false, pendingRequest: null });
    wx.showToast({ title: '已保存', icon: 'success' });
    wx.navigateBack();
  },
  handleSendError(error, pendingNow) {
    const kind = error && error.kind ? error.kind : (this.isNetworkUnknown(error) ? 'unknown' : 'recoverable');
    if (kind === 'unknown') {
      this.setData({ saving: false, pendingRequest: { ...pendingNow, state: 'unknown' }, error: '提交结果未知，请勿修改内容，可点击“重试”以原内容/原编号再次提交。', errorKind: 'blocking' });
    } else {
      this.setData({ saving: false, pendingRequest: { ...pendingNow, state: 'failed' }, error: error.message || '提交失败', errorKind: 'recoverable' });
    }
  },
  isNetworkUnknown(error) {
    return error && (error.kind === 'unknown' || error.code === 'TIMEOUT' || error.code === 'NETWORK' || error.code === 'ECONNRESET' || error.message && /超时|网络|timeout|network/i.test(error.message));
  },
  retryPending() {
    const shown = this.data.pendingRequest;
    if (!shown || shown.state !== 'unknown') return;
    if (!this.trusted) return this.retryPendingLegacy();
    if (!this.trusted.userId || !this.trusted.envId) {
      this.setData({ saving: false, error: '无法确认当前微信身份，已停止发送。请重新进入试点。', errorKind: 'blocking' });
      return;
    }
    // 以本机保存的原快照为准：必须仍是同一笔请求（同编号、同动作/安排/版本/负载）。
    const stored = pending.read();
    if (stored.state !== 'ok'
      || !pending.matches(stored.snapshot, { envId: this.trusted.envId, userId: this.trusted.userId, projectId: this.projectId, action: shown.action, scheduleId: shown.scheduleId || undefined })
      || !pending.matchesRequest(stored.snapshot, { requestId: shown.requestId, action: shown.action, scheduleId: shown.scheduleId, expectedVersion: shown.expectedVersion, payload: shown.payload })) {
      this.setData({ saving: false, error: '未决提交与本机记录不一致，已停止发送。请联系管家核对结果。', errorKind: 'blocking' });
      return;
    }
    return this.sendPending(stored.snapshot);
  },
  retryPendingLegacy() {
    const pendingNow = this.data.pendingRequest;
    if (!pendingNow || pendingNow.state !== 'unknown') return;
    this.setData({ saving: true, error: '', errorKind: '' });
    this.sendCloud({ ...pendingNow, state: 'pending' })
      .catch(error => { this.handleSendError(error, pendingNow); });
  },
  // unknown 状态下不提供“我已核对”清除入口；只能通过原快照重试或返回列表人工核对
});
