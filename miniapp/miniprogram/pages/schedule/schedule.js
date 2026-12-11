const store = require('../../utils/store');
const business = require('../../utils/business');
const { STAGES } = require('../../utils/seed');
const { day, validDay } = require('../../utils/date');
const { fail, go } = require('../../utils/ui');
const scheduleClient = require('../../utils/schedule-client');
const session = require('../../utils/schedule-session');
const pending = require('../../utils/pending-request');
const pilot = require('../../utils/pilot-admission');
const siteClient = require('../../utils/site-record-client');
const recordDraft = require('../../utils/site-record-draft');
const { envId } = require('../../config/cloud');

const suggestedStage = { '水电': '水电隐蔽工程', '泥瓦': '砌墙', '木工': '木工施工' };
const pilotAccessErrors = new Set(['NO_ACCESS', 'IDENTITY_DISABLED', 'PILOT_ACCOUNT_CHANGED', 'IDENTITY_UNAVAILABLE']);

function uid(prefix) { return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`; }
const recordCursor = row => ({ publishedAt: row.publishedAt, id: row.id });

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
    if (options.mode === 'pilot') {
      this.setData({ pilotMode: true });
      return;
    }
    this.init();
  },
  onShow() { if (this.data.pilotMode) return this.initPilot(this.pilotRecordResume); },
  onHide() {
    if (!this.data.pilotMode) return;
    this.epoch += 1;
    const { dailyRecordHistory, pilotRecords, recordDate } = this.data;
    if (!dailyRecordHistory) return;
    this.pilotRecordResume = this.trusted && pilotRecords.length ? {
      projectId: this.projectId, userId: this.trusted.userId, date: recordDate,
      head: recordCursor(pilotRecords[0]), count: pilotRecords.length, focus: this.pilotRecordFocus
    } : null;
    // 仅保存恢复位置。身份重新核对前，旧记录和图像入口已撤下。
    this.resetPilotView(false);
  },
  resetPilotView(loading, error = '') {
    this.trusted = null;
    this.pilotManager = false;
    this.pendingCorrupt = false;
    this.setData({ project: null, pilotSchedule: null, pilotWorkerLabel: '', canManage: false, pendingRequest: null, loading,
      recordEntry: false, recordReview: false, recordReadable: false, recordListState: error ? 'error' : '', recordListError: '',
      dailyRecordHistory: false, recordDate: '', recordPagination: null,
      pilotRecords: [], pilotReport: null, playingRecordMedia: null, recordMediaError: '',
      saving: false, error, errorKind: error ? 'blocking' : '', canEndPending: false, canRetryPilotPending: false,
      workers: [], workerIndex: 0, restDate: '', form: { restDays: [] }, expectedConfirmed: false, expectedDateMismatch: false });
  },
  invalidatePilotAccess(error) {
    if (!pilotAccessErrors.has(error.businessCode ?? error.code)) return false;
    this.epoch += 1;
    this.pilotDraft = null;
    this.pilotRecordFilter = null;
    this.pilotRecordResume = null;
    this.resetPilotView(false, '当前账号或项目访问无法核实，请重新读取。');
    return true;
  },
  async initPilot(resume) {
    const epoch = ++this.epoch;
    let historyFocus;
    this.pilotRecordResume = null;
    this.pilotRecordFocus = null;
    if (this.trusted && this.data.canManage && !this.data.pendingRequest) {
      const { form, restDate, expectedConfirmed } = this.data;
      this.pilotDraft = { userId: this.trusted.userId, projectId: this.data.project.id,
        form: { ...form, restDays: [...form.restDays] }, restDate, expectedConfirmed };
    }
    this.resetPilotView(true);
    try {
      if (!pilot.scheduleEnabled || !/^p_[a-f0-9]{32}$/.test(this.projectId)) throw new Error('试点施工安排入口未开放。');
      const identity = await pilot.call('identify', { projectId: this.projectId });
      if (epoch !== this.epoch) return;
      if (this.pilotDraft && (this.pilotDraft.userId !== identity.actorUserId || this.pilotDraft.projectId !== this.projectId)) {
        this.pilotDraft = null;
      }
      const body = await pilot.call('getFirstSchedule', { projectId: this.projectId, expectedActor: identity.actorUserId });
      if (epoch !== this.epoch) return;
      if (body.actorUserId !== identity.actorUserId || body.project?.id !== this.projectId || body.project.scope !== 'pilot' ||
          !Array.isArray(body.project.roles) || !Array.isArray(body.workers) ||
          (body.schedule !== null && (body.schedule?.projectId !== this.projectId || body.schedule.stage !== '拆改' || body.schedule.trade !== '拆改'))) {
        throw new Error('施工安排回包待核实。');
      }
      this.trusted = { userId: identity.actorUserId, envId };
      this.pilotManager = body.project.roles.includes('管家');
      const canManage = this.pilotManager && body.canCreate === true && body.workers.length > 0;
      const remembered = this.pilotDraft;
      this.pilotDraft = null;
      const workerIndex = canManage && remembered ? body.workers.findIndex(worker => worker.id === remembered.form.workerId) : -1;
      const draft = workerIndex >= 0 ? { form: remembered.form, workerIndex, restDate: remembered.restDate,
        expectedConfirmed: remembered.expectedConfirmed, expectedDateMismatch: remembered.form.expected !== remembered.form.end } : null;
      this.setData({ mode: 'cloud', project: body.project, pilotSchedule: body.schedule,
        pilotWorkerLabel: body.schedule ? '成员 ' + body.schedule.workerUserId.slice(-6) : '', canManage, loading: false,
        error: typeof body.writeBlockedReason === 'string' ? body.writeBlockedReason : '',
        workers: body.workers, workerIndex: 0, restDate: '',
        form: { stage: '拆改', trade: '拆改', workerId: body.workers[0]?.id || '', start: '', end: '', expected: '', content: '', restDays: [] },
        ...draft });
      if (this.pilotManager) this.restorePending();
      const recordProof = siteClient.checkEntry(this.projectId);
      if (body.recordReadable === true && recordProof.allowed) {
        const dailyRecordHistory = recordProof.cfg.pilotRecordReadOnly === true;
        const record = !dailyRecordHistory && recordDraft.pendingWorkerPublish({ ...this.trusted, projectId: this.projectId });
        const recordReview = !!record && record.scheduleId === body.schedule?.id;
        const recordDate = dailyRecordHistory && this.pilotRecordFilter?.userId === identity.actorUserId &&
          this.pilotRecordFilter.projectId === this.projectId
          ? this.pilotRecordFilter.date : '';
        this.pilotRecordFilter = dailyRecordHistory ? { userId: identity.actorUserId, projectId: this.projectId, date: recordDate } : null;
        const history = dailyRecordHistory && resume?.head && resume.userId === identity.actorUserId &&
          resume.projectId === this.projectId && resume.date === recordDate ? resume : null;
        const actor = { expectedActorUserId: identity.actorUserId };
        this.setData({ recordEntry: !dailyRecordHistory && body.recordEntry === true, recordReview, recordReadable: true,
          dailyRecordHistory, recordDate });
        if (!await this.readPilotRecords(epoch, { cursor: history?.head, includeCursor: !!history })) return;
        while (epoch === this.epoch && history && this.data.pilotRecords.length < history.count && this.data.recordPagination?.hasMore) {
          if (!await this.loadMorePilotRecords()) return;
        }
        historyFocus = history?.focus;
        if (this.pilotManager) {
          const report = await siteClient.call('getTodayTradeReport', this.projectId, actor);
          if (epoch !== this.epoch) return;
          if (dailyRecordHistory && (report.project.id !== this.projectId || report.today !== report.todayReport.date)) {
            throw new Error('今日工种回包待核实。');
          }
          this.setData({ pilotReport: report.todayReport });
        }
      }
    } catch (error) {
      if (epoch !== this.epoch) return;
      if (this.invalidatePilotAccess(error)) return;
      this.setData({ loading: false, error: this.data.dailyRecordHistory && this.data.recordListState === 'loaded'
        ? '今日工种读取失败，请重新读取。' : error.message, errorKind: 'blocking' });
    } finally {
      if (historyFocus) this.scrollToPilotRecord(historyFocus, epoch);
    }
  },
  async readPilotRecords(epoch, { cursor, append = false, includeCursor = false } = {}) {
    const { dailyRecordHistory, recordDate } = this.data;
    const date = recordDate || undefined;
    const expectedActorUserId = this.trusted.userId;
    this.setData({ recordListState: 'loading', recordListError: '' });
    try {
      const list = await siteClient.call('listSiteRecords', this.projectId, {
        expectedActorUserId, ...(dailyRecordHistory ? { date, cursor, includeCursor } : {})
      });
      if (epoch !== this.epoch) return false;
      const pilotRecords = append ? [...this.data.pilotRecords, ...list.records] : list.records;
      if (dailyRecordHistory) {
        const { hasMore, nextCursor } = list.pagination;
        const last = list.records[list.records.length - 1];
        if (!list.records.every(row => row?.projectId === this.projectId && (!date || row.date === date) &&
            typeof row.publishedAt === 'string' && row.publishedAt && typeof row.id === 'string' && row.id) ||
            typeof hasMore !== 'boolean' ||
            (hasMore ? (!last || nextCursor?.id !== last.id || nextCursor.publishedAt !== last.publishedAt) : nextCursor !== null) ||
            new Set(pilotRecords.map(row => row.id)).size !== pilotRecords.length) throw new Error('施工记录回包待核实。');
      }
      this.setData({ pilotRecords, recordListState: 'loaded', ...(dailyRecordHistory ? { recordPagination: list.pagination } : {}) });
      return true;
    } catch (error) {
      if (epoch !== this.epoch || this.invalidatePilotAccess(error)) return false;
      this.setData({ recordListState: 'error', recordListError: append
        ? '施工记录读取失败，请重试加载更多。' : '施工记录读取失败，请重新读取。' });
      return false;
    }
  },
  changePilotRecordDate(event) {
    const date = event.detail.value;
    if (validDay(date)) return this.setPilotRecordDate(date);
  },
  clearPilotRecordDate() { return this.setPilotRecordDate(''); },
  setPilotRecordDate(date) {
    if (!this.trusted || !this.data.dailyRecordHistory || date === this.data.recordDate) return;
    this.pilotRecordFilter = { userId: this.trusted.userId, projectId: this.projectId, date };
    return this.initPilot();
  },
  loadMorePilotRecords() {
    const { dailyRecordHistory, recordPagination, recordListState } = this.data;
    if (!this.trusted || !dailyRecordHistory || !recordPagination?.hasMore || recordListState === 'loading') return;
    return this.readPilotRecords(this.epoch, { cursor: recordPagination.nextCursor, append: true });
  },
  scrollToPilotRecord(recordId, epoch) {
    const scroll = () => {
      if (epoch !== this.epoch || this.abandoned || !this.trusted) return;
      const index = this.data.pilotRecords.findIndex(row => row.id === recordId);
      if (index < 0) return;
      this.pilotRecordFocus = recordId;
      if (typeof wx.pageScrollTo === 'function') wx.pageScrollTo({ selector: '#pilot-record-' + index, duration: 0 });
    };
    if (typeof wx.nextTick === 'function') wx.nextTick(scroll);
    else scroll();
  },
  openPilotRecord(event) {
    if (!this.data.pilotSchedule || !this.trusted) return;
    const review = event?.currentTarget?.dataset?.review === '1' || !this.data.recordEntry;
    if (review ? !this.data.recordReview : !this.data.recordEntry) return;
    wx.navigateTo({ url: '/pages/record/record?mode=site&projectId=' + encodeURIComponent(this.projectId) +
      (review ? '&review=1&scheduleId=' + encodeURIComponent(this.data.pilotSchedule.id) : '') });
  },
  async openPilotRecordMedia(event) {
    const { recordId, mediaId } = event.currentTarget.dataset;
    if (!this.trusted || !this.data.pilotRecords?.some(record => record.id === recordId && record.media.some(media => media.id === mediaId))) return;
    const epoch = this.epoch;
    this.setData({ recordMediaError: '' });
    try {
      const media = await siteClient.call('getSiteRecordMediaAccess', this.projectId,
        { recordId, mediaId, expectedActorUserId: this.trusted.userId });
      if (epoch !== this.epoch || this.abandoned) return;
      if (media.mediaType === 'image') {
        if (this.data.dailyRecordHistory) this.pilotRecordFocus = recordId;
        wx.previewImage({ current: media.url, urls: [media.url] });
      } else this.setData({ playingRecordMedia: media.url });
    } catch (error) {
      if (epoch !== this.epoch || this.abandoned || this.invalidatePilotAccess(error)) return;
      this.setData({ recordMediaError: error.kind === 'unknown' ? '影像读取失败，请再次点击查看。' : error.message });
    }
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
      if (this.data.pilotMode) this.setData({ expectedDateMismatch: form.expected !== form.end,
        workerIndex: Math.max(0, this.data.workers.findIndex(worker => worker.id === form.workerId)) });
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
    if (this.data.pilotMode) {
      if (!this.trusted || !this.data.canManage || this.data.pendingRequest?.state === 'unknown') return;
      const { start, end, expected, content } = this.data.form;
      let error = '';
      if (![start, end, expected].every(validDay)) error = '请选择施工起止和预计完成日期。';
      else if (start > end) error = '施工结束日期不能早于开始日期。';
      else if (expected < start) error = '预计完成日期不能早于开始日期。';
      else if (expected !== end && !this.data.expectedConfirmed) error = '请确认预计完成日期与结束日期不同。';
      else if (!content.trim()) error = '请填写本次施工内容。';
      if (error) {
        this.setData({ error, errorKind: 'recoverable' });
        return;
      }
      return this.saveCloud();
    }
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
    if (this.data.pilotMode) return this.sendPilotPending(snapshot);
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
  async sendPilotPending(snapshot, intent = 'retry') {
    if (this.data.saving || this.data.loading || !this.trusted || !this.pilotManager) return;
    const unknown = this.data.pendingRequest?.state === 'unknown';
    const epoch = this.epoch;
    const active = () => epoch === this.epoch && !this.abandoned;
    const request = { projectId: snapshot.projectId, expectedActor: snapshot.userId, requestId: snapshot.requestId,
      form: snapshot.payload.form, expectedConfirmed: snapshot.payload.expectedConfirmed };
    const call = async action => {
      const reply = await pilot.call(action, request);
      if (reply.actorUserId !== request.expectedActor || reply.projectId !== request.projectId || reply.requestId !== request.requestId ||
          (reply.result !== null && (typeof reply.result?.scheduleId !== 'string' || reply.result.version !== 1 || reply.result.status !== 'active'))) {
        throw new Error('提交回执待核实。');
      }
      return reply;
    };
    this.setData({ saving: true, error: '', errorKind: '', canEndPending: false, canRetryPilotPending: false });
    try {
      let saved = null;
      if (unknown) {
        const reply = await call('getFirstScheduleReceipt');
        if (!active()) return;
        saved = reply.result;
        if (!saved) {
          const canEnd = reply.review === 'invalid-form' ||
            (reply.review === 'first-schedule-taken' && typeof reply.scheduleId === 'string' && reply.scheduleId.length > 0);
          if (canEnd && intent === 'end') {
            const current = pending.read();
            if (current.state !== 'ok' || !pending.matches(current.snapshot, snapshot) || !pending.sameRequest(current.snapshot, snapshot)) {
              throw new Error('本机原笔已变化，请重新核对。');
            }
            pending.clear(snapshot.requestId);
            if (pending.read().state !== 'none') throw new Error('未能清除本机旧笔，请重新核对。');
            this.setData({ pendingRequest: null });
            await this.initPilot();
            return;
          }
          if (canEnd || intent !== 'retry' || reply.review !== 'pending' || !this.data.canManage) {
            this.setData({ saving: false, canEndPending: canEnd,
              canRetryPilotPending: reply.review === 'pending' && this.data.canManage,
              error: canEnd ? (reply.review === 'invalid-form' ? reply.message : '首笔已由另一笔提交保存，可结束本机旧笔。') :
                '原笔结果待核实，已保留原编号和内容。' });
            return;
          }
        }
      }
      if (!saved) {
        if (!active()) return;
        if (!this.data.canManage) throw new Error('上次提交尚待核实，当前不能重新发送。');
        saved = (await call('createFirstSchedule')).result;
        if (!saved) throw new Error('提交回执待核实。');
      }
      pending.clear(snapshot.requestId);
      if (active()) await this.initPilot();
    } catch (error) {
      const rejected = !unknown && ['BAD_INPUT', 'EXPECTED_DATE_MISMATCH', 'SCHEDULE_NO_WORKING_DAY', 'SCHEDULE_RANGE_TOO_LONG',
        'SCHEDULE_CONFLICT', 'WORKER_INVALID', 'PILOT_SCHEDULE_EXISTS', 'PROJECT_NOT_WRITABLE', 'NO_ACCESS',
        'PILOT_ACCOUNT_CHANGED', 'IDENTITY_DISABLED', 'TASK_DIR_NOT_READY', 'TASK_DIR_INCONSISTENT', 'GUARD_INCONSISTENT',
        'OCCUPANCY_INCONSISTENT', 'OCCUPANCY_WRITE_UNAVAILABLE'].includes(error.businessCode);
      if (rejected) pending.clear(snapshot.requestId);
      if (!active()) return;
      this.setData({ saving: false, error: error.message || '提交结果待核实。', errorKind: rejected ? 'recoverable' : 'blocking',
        pendingRequest: rejected ? null : { ...snapshot, state: 'unknown' } });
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
  reviewPilotPending() { return this.retryPending('review'); },
  endPilotPending() { if (this.data.canEndPending) return this.retryPending('end'); },
  retryPending(intent) {
    if (this.data.saving || this.data.loading) return;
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
    return this.data.pilotMode ? this.sendPilotPending(stored.snapshot, typeof intent === 'string' ? intent : 'retry') : this.sendPending(stored.snapshot);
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
