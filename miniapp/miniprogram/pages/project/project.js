const store = require('../../utils/store');
const business = require('../../utils/business');
const { day } = require('../../utils/date');
const { fail, go, context } = require('../../utils/ui');
const scheduleClient = require('../../utils/schedule-client');
const session = require('../../utils/schedule-session');
const siteClient = require('../../utils/site-record-client');
const issueClient = require('../../utils/issue-client');
const extraLocal = require('../../utils/extra-local');
const extraCloud = require('../../utils/extra-cloud');
const projectArchive = require('../../utils/project-archive');

const mergePlans = (regular, extras) => extras.length
  ? [...regular, ...extras].sort((a, b) => a.start.localeCompare(b.start) || a.id.localeCompare(b.id))
  : regular;

// 问题模块入口只做本地门槛判断；模块缺失或异常一律视为未启用，零云请求。
function issueEntryState() {
  try {
    if (!issueClient || typeof issueClient.entryState !== 'function') {
      return { allowed: false, reason: '问题登记与检查入口未启用。' };
    }
    return issueClient.entryState();
  } catch (error) {
    return { allowed: false, reason: '问题登记与检查入口未启用。' };
  }
}
function issueProjectAllowed(projectId) {
  const state = issueEntryState();
  return !!(state.allowed && state.cfg && Array.isArray(state.cfg.allowedProjectIds) &&
    state.cfg.allowedProjectIds.includes(projectId));
}

// 影像边界说明：取链与「看图返回恢复」共用同一段文字，恢复的只是本页已取得的原链接，
// 不宣称已续期、也不宣称实际到期时间已验证。
const MEDIA_BOUNDARY = '影像为逐次授权的短期链接；请求期限与平台返回分列，实际到期时间未经平台验证。' +
  '已发出的链接在有效期内仍可访问，成员被移出或本机已下载副本无法抹除。';

// 业务日必须是真实存在的 YYYY-MM-DD 服务端日期；空串、越界或格式不符都不算有效。
function isValidDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  if (!Number.isFinite(time)) return false;
  return new Date(time).toISOString().slice(0, 10) === value;
}

// 管家当日工种汇总：只接受与本次上下文同日、计数自洽的投影。
// 服务器未附带（非管家 / 旧响应）或形状不符时返回 null，页面据此显示「未知」而不是零。
function validTodayReport(report, today) {
  if (!report || typeof report !== 'object') return false;
  if (!isValidDay(today) || report.date !== today) return false;
  if (!Number.isInteger(report.dueCount) || !Number.isInteger(report.doneCount) ||
      !Number.isInteger(report.pendingCount)) return false;
  if (!Array.isArray(report.trades) || report.dueCount !== report.trades.length) return false;
  if (report.doneCount + report.pendingCount !== report.dueCount) return false;
  let updated = 0;
  const seen = new Set();
  for (const item of report.trades) {
    if (!item || typeof item.trade !== 'string' || !item.trade) return false;
    // 同一工种只能出现一次：重复行即使三数在算术上刚好相符也不算有效汇总。
    if (seen.has(item.trade)) return false;
    seen.add(item.trade);
    if (item.state === 'updated') updated += 1;
    else if (item.state !== 'pending') return false;
  }
  return updated === report.doneCount;
}


const archiveDeliveryText = {
  receiving: '正在接收，请等待结果。',
  unknown: '收件结果待核实，请在原接收位置核对文件。',
  delivered: '已取件'
};

Page({
  data: { tab: 'plans', selectedDate: '', recordDate: '', error: '', schedules: [], records: [], postOptions: [], today: '', activeCount: 0, updatedCount: 0, isWorker: false, project: null, roleText: '', canManage: false, mode: 'local', business: false, pagination: { hasMore: false, nextCursor: null },
    recordMode: false, siteRecordsEnabled: false, siteRecords: [], recordPagination: { hasMore: false, nextCursor: null }, recordMediaNotice: '', recordLoading: false, mediaRestorePending: false, inspectionAllowed: false,
    // 管家当日工种汇总：'ready' 才展示；'unknown' 表示未附带或读取失败，不能当成零。
    todayReport: null, reportState: 'unknown',
    // 独立只读视图（mode=report）：只显示当天工种上报，不进入现场记录、列表或影像流程。
    reportMode: false, reportProject: null, reportDate: '', reportStale: false, reportLoading: false,
    issueEntryAllowed: false, issueEntryReason: '', canExportArchive: false,
    archiveRunning: false, archiveError: '', archiveFile: null, archiveReceiptPending: false,
    archiveCollectDisabled: false, archiveDeliveryCheck: false },
  onLoad(options) {
    this.projectId = options.id; this.business = options.mode === 'business'; this.recordMode = options.mode === 'site';
    this.extraSchedule = options.mode === 'extraSchedule';
    this.reportMode = options.mode === 'report';
    this.epoch = 0; this.abandoned = false; this.mediaTasks = {};
    // 只读汇总视图的请求序号与「已进入」标记只存在本页实例内存：不落持久键、不跨页面实例。
    this.reportSeq = 0; this.reportEntered = false;
    // 看图返回候选与核对任务只存在本页实例内存：不落持久键、不跨页面实例、不跨进程。
    this.mediaReturn = null; this.mediaRestore = null;
    this.archiveCandidate = null; this.archiveExport = null;
    this.actorUserId = ''; this.envScope = null;
    this.setData({ selectedDate: day(), today: day(), business: this.business, recordMode: this.recordMode,
      reportMode: this.reportMode });
  },
  // 现场影像从全屏返回时只恢复一次。
  // 只读汇总视图不随 onShow 重读：首次进入读一次，之后从后台返回只提示可能过期。
  onShow() {
    if (this.reportMode) { this.showTodayReport(); return; }
    this.refresh(true);
  },
  // 退到后台：在途汇总结果作废并解除占用，已有数字标为可能过期。
  // 返回前台走 showTodayReport：不自动补读，只在入口仍开时保留提示，由用户重新查看。
  onHide() {
    if (this.archivePicking) this.archivePicking.interrupted = true;
    if (!this.reportMode || this.abandoned === true) return;
    this.reportSeq += 1;
    this.reportEntered = true;
    if (this.data.reportLoading === true) this.setData({ reportLoading: false });
    if (this.data.reportState === 'ready' && this.data.reportStale !== true) {
      this.setData({ reportStale: true });
    }
  },
  onUnload() {
    this.abandoned = true; this.epoch += 1; this.reportSeq += 1;
    this.mediaReturn = null; this.mediaRestore = null;
    this.archivePicking = null; this.archiveCandidate = null; this.archiveExport = null;
  },
  // 问题登记与检查确认 MVP：默认关闭时零请求；启用仅由测试注入合成配置。
  refreshIssueEntry() {
    const state = issueEntryState();
    const allowed = issueProjectAllowed(this.projectId);
    this.setData({ issueEntryAllowed: allowed,
      cloudMaterialAllowed: allowed && !state.cfg?.originalReportTrial && !state.cfg?.sameIssuePhotos,
      issueEntryReason: allowed ? '' : ((state && state.reason) || '问题登记与检查入口未启用。') });
  },
  openIssues() {
    if (!issueProjectAllowed(this.projectId)) {
      this.setData({ error: '问题登记与检查试点入口不可用，请返回重新进入。' });
      return;
    }
    go(`/pages/issues/index?projectId=${this.projectId}`);
  },
  openMaterials() {
    if (!this.data.project) return;
    if (this.data.mode === 'local') {
      if (!business.canRead(store.read(), this.projectId)) return;
      go('/pages/materials/index?projectId=' + encodeURIComponent(this.projectId));
    } else if (this.data.cloudMaterialAllowed && issueProjectAllowed(this.projectId)) {
      go('/pages/materials/index?mode=cloud&projectId=' + encodeURIComponent(this.projectId));
    }
  },
  openDesigns() {
    if (!this.data.project) return;
    if (this.data.mode === 'local' && business.canRead(store.read(), this.projectId)) {
      go('/pages/design/index?projectId=' + encodeURIComponent(this.projectId));
    } else if (this.data.mode === 'cloud' && this.data.cloudMaterialAllowed && issueProjectAllowed(this.projectId)) {
      go('/pages/design/index?mode=cloud&projectId=' + encodeURIComponent(this.projectId));
    }
  },
  openWarranty() {
    if (this.data.project?.status !== 'completed') return;
    if (this.data.mode === 'local' && business.canRead(store.read(), this.projectId)) {
      go('/pages/warranty/index?projectId=' + encodeURIComponent(this.projectId));
    } else if (this.data.mode === 'cloud' && this.data.cloudMaterialAllowed && issueProjectAllowed(this.projectId)) {
      go('/pages/warranty/index?mode=cloud&projectId=' + encodeURIComponent(this.projectId));
    }
  },
  openExtras() {
    if (!this.data.canListExtras) return;
    const cloud = this.data.mode === 'cloud';
    if (cloud ? !extraCloud.entry(this.projectId) : !extraLocal.canList(store.read(), this.projectId)) return;
    go('/pages/extras/index?projectId=' + encodeURIComponent(this.projectId) + (cloud ? '&mode=cloud' : ''));
  },
  exportProjectArchive() { return this.handleArchive(false); },
  collectProjectArchive() { return this.handleArchive(true); },
  retryArchiveReceipt() {
    if (!this.data.archiveReceiptPending || this.data.archiveRunning || this.abandoned) return;
    return this.refresh();
  },
  async checkArchiveDelivery() {
    const candidate = this.archiveCandidate;
    if (!this.data.archiveDeliveryCheck || this.data.archiveRunning || candidate?.delivery !== 'unknown') return;
    const { file, runtime, checkReceipt } = candidate;
    const epoch = this.epoch;
    const current = () => !this.abandoned && this.epoch === epoch && this.archiveCandidate === candidate &&
      this.projectId === file.projectId && session.peek?.()?.userId === file.actorUserId &&
      projectArchive.localTransport(file.projectId) === runtime;
    if (!current()) return;
    this.setData({ archiveRunning: true, archiveError: '' });
    try {
      await projectArchive.verifyReceipt(runtime, file);
      if (!current()) return;
      const result = await projectArchive.checkDeliveryReceipt(checkReceipt, file);
      if (!current() || result === 'unknown') return;
      candidate.delivery = result === 'received' ? 'delivered' : null;
      candidate.checkReceipt = null;
      this.setData({ archiveCollectDisabled: !!candidate.delivery, archiveDeliveryCheck: false,
        archiveOutcome: archiveDeliveryText[candidate.delivery] || '已核实原包未收到，可再次领取。' });
    } catch (error) {
      if (!current()) return;
      if (error.invalidArchive) this.archiveCandidate = null;
      this.setData({ archiveError: error.message || '暂时无法核对原档案。',
        ...(error.invalidArchive ? { archiveFile: null, archiveDeliveryCheck: false } : {}) });
    } finally {
      if (!this.abandoned && this.epoch === epoch) this.setData({ archiveRunning: false });
    }
  },
  async handleArchive(collect) {
    const projectId = this.projectId;
    const runtime = projectArchive.localTransport(projectId);
    const epoch = this.epoch;
    const account = session.peek?.();
    const actor = this.archiveActor;
    const saved = this.data.archiveFile;
    const candidate = this.archiveCandidate;
    const selection = collect ? { interrupted: false } : null;
    const sameScope = () => !this.abandoned && this.projectId === projectId &&
      session.peek?.()?.userId === actor && projectArchive.localTransport(projectId) === runtime;
    const stillCurrent = () => sameScope() && this.epoch === epoch && !selection?.interrupted;
    if (!runtime || !this.business || !this.data.canExportArchive || this.data.archiveRunning ||
        !actor || account?.userId !== actor || this.data.project?.id !== projectId) return;
    if (collect && (!saved || !candidate || candidate.file.archiveId !== saved.archiveId ||
        candidate.delivery || saved.projectId !== projectId || saved.actorUserId !== actor)) return;
    const exporting = collect ? null : { projectId, actor, runtime };
    if (exporting) this.archiveExport = exporting;
    this.setData({ archiveRunning: true, archiveError: '', archiveOutcome: '', archiveFile: collect ? saved : null,
      archiveDeliveryCheck: false });
    try {
      if (collect) {
        this.archivePicking = selection;
        const delivered = await projectArchive.collectArchive(runtime, saved, stillCurrent, checkReceipt => {
          candidate.delivery = 'receiving';
          candidate.checkReceipt = checkReceipt;
          this.setData({ archiveCollectDisabled: true, archiveOutcome: archiveDeliveryText.receiving });
        });
        if (delivered) {
          candidate.delivery = 'delivered';
          candidate.checkReceipt = null;
          if (sameScope() && this.archiveCandidate === candidate && !this.archiveExport) {
            this.setData({ archiveCollectDisabled: true, archiveReceiptPending: false, archiveOutcome: '已取件' });
          }
        } else if (stillCurrent()) this.setData({ archiveOutcome: '已取消取件，可再次领取。' });
        return;
      }
      const file = await projectArchive.exportArchive(runtime, projectId, actor, stillCurrent);
      if (file && sameScope() && this.archiveExport === exporting) {
        this.archiveCandidate = { file, runtime };
        if (stillCurrent()) this.setData({ archiveFile: file, archiveReceiptPending: false, archiveCollectDisabled: false, archiveOutcome: '' });
        else await this.refresh();
      }
    } catch (error) {
      const receiving = collect && candidate.delivery === 'receiving';
      const unknown = receiving && error?.code !== 'ARCHIVE_NOT_RECEIVED';
      if (receiving) {
        candidate.delivery = unknown ? 'unknown' : null;
        if (!unknown) candidate.checkReceipt = null;
      }
      if (stillCurrent() || (receiving && sameScope() && this.archiveCandidate === candidate && !this.archiveExport)) {
        const invalidArchive = !receiving && error.invalidArchive;
        if (collect && invalidArchive) this.archiveCandidate = null;
        this.setData({ archiveError: unknown ? '' : error.message || '导出失败，请重试。', archiveCollectDisabled: unknown,
          archiveDeliveryCheck: !!(unknown && candidate.checkReceipt && this.data.archiveFile),
          ...(receiving ? { archiveOutcome: unknown ? archiveDeliveryText.unknown : '已核实原包未收到，可再次领取。' } : {}),
          ...(invalidArchive ? { archiveFile: null } : {}) });
      }
    } finally {
      if (exporting && this.archiveExport === exporting) this.archiveExport = null;
      if (this.archivePicking === selection) this.archivePicking = null;
      if (this.epoch === epoch && !this.abandoned) this.setData({ archiveRunning: false });
    }
  },
  // 只读汇总视图：进入后只读一次，之后不再自动补读。
  // 每次显示先按当前入口复核：入口已关闭立即清空项目名与数字，不保留旧授权结果。
  // 从后台返回时不能凭旧显示证明仍有权限，只把已有数字标为可能过期，等用户再次主动查看。
  showTodayReport() {
    if (this.abandoned === true) return;
    const entry = siteClient.checkEntry(this.projectId);
    if (entry.allowed !== true) {
      this.reportSeq += 1;
      this.setData({ reportProject: null, reportDate: '', todayReport: null, reportState: 'unknown',
        reportLoading: false, reportStale: false, error: entry.reason || '今日工种上报入口不可用。' });
      return;
    }
    if (!this.reportEntered) { this.reportEntered = true; this.loadTodayReport(); return; }
    if (this.data.reportState === 'ready' && this.data.reportStale !== true) {
      this.setData({ reportStale: true });
    }
  },
  viewTodayReport() { this.loadTodayReport(); },
  // 一次明确查看至多一笔汇总请求：重复点击、失败与标签切换都不自动补读。
  // 入口关闭时本地判拒、零云端调用；离页、切项目或迟到响应不写页面。
  async loadTodayReport() {
    if (this.data.reportLoading === true || this.abandoned === true) return;
    const projectId = this.projectId;
    const seq = this.reportSeq + 1;
    this.reportSeq = seq;
    const entry = siteClient.checkEntry(projectId);
    if (entry.allowed !== true) {
      this.setData({ reportProject: null, reportDate: '', todayReport: null, reportState: 'unknown',
        reportLoading: false, reportStale: false, error: entry.reason || '今日工种上报入口不可用。' });
      return;
    }
    this.setData({ reportLoading: true, reportStale: false, error: '',
      reportProject: null, reportDate: '', todayReport: null, reportState: 'unknown' });
    try {
      const body = await siteClient.todayReport(projectId);
      if (this.abandoned === true || seq !== this.reportSeq || this.projectId !== projectId) return;
      // 写回前按当前入口与项目范围复核：等待期间入口关闭或项目已换，旧回包不得写页面。
      const current = siteClient.checkEntry(projectId);
      if (current.allowed !== true) {
        this.setData({ reportProject: null, reportDate: '', todayReport: null, reportState: 'unknown',
          reportLoading: false, reportStale: false,
          error: current.reason || '今日工种上报入口已关闭，已停止显示。' });
        return;
      }
      if (!body.project || body.project.id !== projectId) throw new Error('云端项目与当前页面不一致，已停止显示。');
      // 与现场记录区共用同一校验：同日且计数自洽才算可用，缺失或形状不符一律未知、不显示零。
      const report = validTodayReport(body.todayReport, body.today) ? body.todayReport : null;
      this.setData({
        // 只有取得完整且自洽的汇总时才带出项目名称；未知时不显示项目或数字。
        reportProject: report ? { id: body.project.id, name: body.project.name } : null,
        reportDate: report ? body.today : '',
        todayReport: report, reportState: report ? 'ready' : 'unknown',
        reportLoading: false, reportStale: false,
        error: report ? '' : '本次响应缺少可用的工种汇总，请重新查看。'
      });
    } catch (error) {
      if (this.abandoned === true || seq !== this.reportSeq || this.projectId !== projectId) return;
      this.setData({ reportProject: null, reportDate: '', todayReport: null, reportState: 'unknown',
        reportLoading: false, reportStale: false,
        error: error.message || '读取今日工种上报失败，请稍后重新查看。' });
    }
  },
  // 同页刷新保留本项目未领取的档案。现场记录看图沿用一次性候选。
  refresh(allowMediaReturn) {
    this.epoch += 1;
    if (this.archiveCandidate?.file.projectId !== this.projectId || this.archiveCandidate?.delivery === 'delivered') {
      this.archiveCandidate = null;
    }
    if (this.archiveExport?.projectId !== this.projectId) this.archiveExport = null;
    this.archivePicking = null;
    this.archiveActor = '';
    this.setData({ canExportArchive: false, archiveRunning: false, archiveError: '', archiveOutcome: '',
      archiveFile: null, archiveReceiptPending: false, archiveCollectDisabled: false, archiveDeliveryCheck: false });
    // 刷新即新世代：上一代在途取链不再拥有占用，也不会改写新页面。
    this.mediaTasks = {};
    this.mediaRestore = null;
    this.actorUserId = ''; this.envScope = null;
    const mediaReturn = allowMediaReturn === true && this.recordMode === true ? this.takeMediaReturn() : null;
    if (!mediaReturn) this.mediaReturn = null;
    this.refreshIssueEntry();
    this.setData({ error: '', schedules: [], records: [], postOptions: [], activeCount: 0, updatedCount: 0, isWorker: false, canListExtras: false,
      loading: false, pagination: { hasMore: false, nextCursor: null },
      siteRecords: [], recordMediaNotice: '', recordLoading: false, mediaRestorePending: !!mediaReturn,
      // 刷新即清空旧汇总：切换项目、失权或读取失败时不得残留上个项目的数字。
      todayReport: null, reportState: 'unknown',
      recordPagination: { hasMore: false, nextCursor: null } });
    // 现场记录独立入口：不依赖施工安排会话与两个既有测试配置。
    if (this.recordMode) { this.refreshSiteRecords(this.epoch, mediaReturn); return; }
    if (this.extraSchedule) return this.refreshExtraSchedule(this.epoch);
    if (this.business) return this.refreshBusiness(this.epoch, this.archiveCandidate);
    try {
      const entry = scheduleClient.checkEntry(this.projectId);
      if (entry.allowed) {
        this.refreshCloud();
        return;
      }
      this.refreshLocal();
    } catch (error) {
      this.setData({ error: error.message, project: null, schedules: [], records: [], postOptions: [] });
    }
  },
  // 现场记录独立云模式：默认关闭时零请求；入口或权限失败清空展示，不回落本机示例。
  // mediaReturn 存在时，本轮仍完整读取上下文与列表，复核通过后才恢复本页已取得的影像行。
  async refreshSiteRecords(epoch, mediaReturn) {
    const entry = siteClient.checkEntry(this.projectId);
    if (!entry.allowed) {
      this.setData({ error: entry.reason, project: null, siteRecordsEnabled: false, siteRecords: [],
        canManage: false, roleText: '', isWorker: false, inspectionAllowed: false, postOptions: [], recordMediaNotice: '',
        mediaRestorePending: false, todayReport: null, reportState: 'unknown' });
      return;
    }
    const restore = mediaReturn ? this.beginRestore(mediaReturn, epoch) : null;
    try {
      const queue = this.correctionQueue === true;
      const context = siteClient.getContext(this.projectId);
      const [ctx, body] = await Promise.all([
        context,
        queue ? context.then(ctx => siteClient.list(this.projectId, { limit: 20,
          ...(ctx.inspection ? { correctionPending: true } : {}) })) : siteClient.list(this.projectId, { limit: 20 })
      ]);
      if (this.abandoned || epoch !== this.epoch) return;
      if (!ctx.project || ctx.project.id !== this.projectId) throw new Error('云端项目与当前页面不一致，已停止显示。');
      // R3-a：发送前取得的 entry 只证明「发送时入口已判」，不是「写回时门槛仍开」的证据。
      // 写入页面前按当前账号信息重新读取一次本地入口：已关闭则按入口失败清空，
      // 不恢复旧影像、不留下旧汇总，也不留下可用的旧影像操作能力。
      // 普通刷新与看图返回共用这一处判断：两者都不得用关闭前发出的响应恢复页面。
      const current = siteClient.checkEntry(this.projectId);
      if (current.allowed !== true) {
        this.setData({ error: current.reason, project: null, siteRecordsEnabled: false, siteRecords: [],
          canManage: false, roleText: '', isWorker: false, inspectionAllowed: false, postOptions: [], recordMediaNotice: '',
          mediaRestorePending: false, todayReport: null, reportState: 'unknown' });
        return;
      }
      const rows = (body.records || []).map(item => ({ ...item, mediaRows: [] }));
      const restored = this.applyMediaReturn(rows, ctx, restore, current);
      // 管家汇总只认服务器附带且与本次上下文同日的投影；缺失或形状不符一律按「未知」，
      // 不能用列表第一页或默认值补成「今日无人应报」。
      const report = validTodayReport(ctx.todayReport, ctx.today) ? ctx.todayReport : null;
      // 巡检选项只由服务端对有效管家下发；兼任师傅时两种发布入口同时可用但互不冒充。
      const inspectionAllowed = !!(ctx.inspection && Array.isArray(ctx.inspection.stages) &&
        ctx.inspection.stages.length && Array.isArray(ctx.inspection.trades) &&
        ctx.inspection.trades.length);
      this.correctionQueue = queue && inspectionAllowed;
      const values = {
        mode: 'cloud', project: ctx.project,
        roleText: ctx.isWorker
          ? (inspectionAllowed ? '师傅 · 管家' : '师傅')
          : (inspectionAllowed ? '管家' : '成员'),
        canManage: false, isWorker: !!ctx.isWorker, inspectionAllowed, correctionQueue: this.correctionQueue,
        postOptions: ctx.isWorker ? (ctx.schedules || []) : [],
        siteRecordsEnabled: true, siteRecords: rows,
        todayReport: report, reportState: report ? 'ready' : 'unknown',
        recordPagination: body.pagination || { hasMore: false, nextCursor: null },
        today: ctx.today, mediaRestorePending: false, error: ''
      };
      if (restored) values.recordMediaNotice = MEDIA_BOUNDARY;
      // 可信账号与本次环境只留在页面实例内，供下一次看图返回核对，不进入页面数据、不对外展示。
      // 环境作用域同样取核对结束时的读取结果，不保存发送前的旧值。
      this.actorUserId = typeof ctx.actorUserId === 'string' ? ctx.actorUserId : '';
      this.envScope = current.allowed === true
        ? { envId: current.envId, appId: current.appId, envVersion: current.envVersion } : null;
      this.setData(values);
    } catch (error) {
      if (this.abandoned || epoch !== this.epoch) return;
      this.setData({ error: error.message, project: null, siteRecordsEnabled: false, siteRecords: [],
        canManage: false, roleText: '', isWorker: false, inspectionAllowed: false, postOptions: [], recordMediaNotice: '',
        mediaRestorePending: false, todayReport: null, reportState: 'unknown' });
    } finally {
      if (restore) this.endRestore(restore);
    }
  },
  // 取走一次性返回候选：跨项目或已离页的候选直接作废，不参与任何恢复。
  takeMediaReturn() {
    const candidate = this.mediaReturn;
    this.mediaReturn = null;
    if (!candidate || this.abandoned === true) return null;
    if (candidate.projectId !== this.projectId) return null;
    return candidate;
  },
  // 保存「本页已取得、可用于这一次返回」的影像行快照；不是新的访问许可，也不续期。
  // 缺少可信账号、缺少本次环境、影像行不完整或页面已失效时一律不作候选。
  buildMediaReturn(record) {
    if (this.abandoned === true || this.data.siteRecordsEnabled !== true) return null;
    const rows = record && record.mediaRows;
    const media = record && record.media;
    if (!Array.isArray(rows) || !Array.isArray(media) || !rows.length || rows.length !== media.length) return null;
    const actorUserId = this.actorUserId;
    const envScope = this.envScope;
    if (typeof actorUserId !== 'string' || !actorUserId) return null;
    if (!envScope || typeof envScope.envId !== 'string' || !envScope.envId) return null;
    if (typeof envScope.appId !== 'string' || !envScope.appId) return null;
    if (typeof envScope.envVersion !== 'string' || !envScope.envVersion) return null;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i];
      if (!row || row.id !== media[i].id || row.mediaType !== media[i].mediaType || !row.url) return null;
    }
    return { projectId: this.projectId, recordId: record.id, actorUserId,
      envScope: { envId: envScope.envId, appId: envScope.appId, envVersion: envScope.envVersion },
      rows: rows.map(row => ({ ...row })) };
  },
  beginRestore(candidate, epoch) {
    const task = { epoch, projectId: this.projectId, candidate };
    this.mediaRestore = task;
    return task;
  },
  // 只清理自己的核对任务；旧任务收尾不影响新一轮核对。
  endRestore(task) {
    if (this.mediaRestore === task) this.mediaRestore = null;
  },
  // 核对期间：旧影像既不在页面上，也不能由直接调用打开或重新取链。
  isRestoring() {
    const task = this.mediaRestore;
    return !!(task && task.epoch === this.epoch && this.abandoned !== true);
  },
  // 恢复条件：当前入口仍开放（由调用方在拿到上下文与列表之后重新读取，不用发送前的快照）、
  // 环境作用域与看图时一致、本次候选未被失败的看图作废、可信账号一致、
  // 记录仍在本次返回列表、该记录媒体编号/类型序列一致、核对任务仍是当前页面的任务。
  applyMediaReturn(rows, ctx, restore, current) {
    if (!restore || !this.isRestoring() || restore !== this.mediaRestore) return false;
    if (restore.projectId !== this.projectId) return false;
    const candidate = restore.candidate;
    if (candidate.voided === true) return false;
    if (!current || current.allowed !== true) return false;
    const scope = candidate.envScope;
    if (current.envId !== scope.envId || current.appId !== scope.appId || current.envVersion !== scope.envVersion) return false;
    const actorUserId = ctx.actorUserId;
    if (typeof actorUserId !== 'string' || !actorUserId || actorUserId !== candidate.actorUserId) return false;
    const record = rows.find(item => item.id === candidate.recordId);
    if (!record) return false;
    const media = Array.isArray(record.media) ? record.media : [];
    if (media.length !== candidate.rows.length) return false;
    for (let i = 0; i < media.length; i += 1) {
      if (media[i].id !== candidate.rows[i].id || media[i].mediaType !== candidate.rows[i].mediaType) return false;
    }
    record.mediaRows = candidate.rows.map(row => ({ ...row }));
    return true;
  },
  // R4：消费服务端返回的稳定游标追加下一页；刷新/离页/失权时的旧响应不得写入。
  async loadMoreSiteRecords() {
    if (!this.data.siteRecordsEnabled || this.data.recordLoading || !this.data.recordPagination.hasMore) return;
    const epoch = this.epoch;
    const cursor = this.data.recordPagination.nextCursor;
    const projectId = this.projectId;
    if (!Number.isInteger(cursor)) return;
    this.setData({ recordLoading: true, error: '' });
    try {
      const body = await siteClient.list(projectId, { cursor, limit: 20,
        ...(this.correctionQueue ? { correctionPending: true } : {}) });
      if (this.abandoned || epoch !== this.epoch || this.projectId !== projectId ||
          !this.data.siteRecordsEnabled) return;
      const known = new Set(this.data.siteRecords.map(item => item.id));
      const more = (body.records || []).filter(item => !known.has(item.id)).map(item => ({ ...item, mediaRows: [] }));
      this.setData({
        siteRecords: this.data.siteRecords.concat(more),
        recordPagination: body.pagination || { hasMore: false, nextCursor: null },
        recordLoading: false
      });
    } catch (error) {
      if (this.abandoned || epoch !== this.epoch || this.projectId !== projectId) return;
      this.setData({ recordLoading: false });
      if (error && error.kind === 'entry') {
        this.setData({ error: error.message || '无法确认当前权限，已清空显示。', project: null,
          siteRecordsEnabled: false, siteRecords: [], canManage: false, roleText: '',
          isWorker: false, inspectionAllowed: false, postOptions: [], recordPagination: { hasMore: false, nextCursor: null },
          // 与首屏失权同样处理：项目已清空时旧汇总不得留在页面上。
          todayReport: null, reportState: 'unknown' });
        return;
      }
      this.setData({ error: error.message || '加载更多现场记录失败，请重试。' });
    }
  },
  // 同一记录在途时按钮显示等待并禁用；仅影响该记录，不与其他记录串忙状态。
  setMediaLoading(recordId, loading) {
    const records = this.data.siteRecords;
    if (!Array.isArray(records)) return;
    let changed = false;
    const next = records.map(item => {
      if (item.id !== recordId || !!item.mediaLoading === loading) return item;
      changed = true;
      return { ...item, mediaLoading: loading };
    });
    if (changed) this.setData({ siteRecords: next });
  },
  // 只有仍持有该记录占用的任务才能释放；旧任务不解除新任务的忙状态，离页后不写页面。
  releaseMedia(task) {
    if (this.mediaTasks && this.mediaTasks[task.recordId] === task) delete this.mediaTasks[task.recordId];
    if (this.abandoned === true) return;
    if (task.epoch !== this.epoch || this.projectId !== task.projectId) return;
    this.setMediaLoading(task.recordId, false);
  },
  // 每次点「查看影像」都重新向服务端申请短期链接；服务端先校验当前成员。
  async loadMedia(event) {
    const dataset = event && event.currentTarget ? event.currentTarget.dataset : null;
    const recordId = dataset ? dataset.record : '';
    // 看图返回的核对尚未结束时不接受新的取链，避免与恢复流程交错。
    if (this.isRestoring()) return;
    if (!this.data.siteRecordsEnabled || !recordId) return;
    if (!this.mediaTasks) this.mediaTasks = {};
    // 同步占用，早于第一次 await：连续点击、双击与直接调用方法都不会再发请求。
    if (this.mediaTasks[recordId]) return;
    const record = this.data.siteRecords.find(item => item.id === recordId);
    if (!record) return;
    // 冻结本次操作的作用域：项目、记录与页面世代此后只读这份快照。
    const task = { recordId, epoch: this.epoch, projectId: this.projectId };
    const alive = () => this.abandoned !== true && task.epoch === this.epoch &&
      task.projectId === this.projectId && this.data.siteRecordsEnabled === true &&
      this.data.siteRecords.some(item => item.id === recordId);
    this.mediaTasks[recordId] = task;
    this.setMediaLoading(recordId, true);
    const rows = [];
    try {
      for (const media of record.media || []) {
        // 每张发送前核对；失效后不再发起新请求（已发出的平台请求无法撤回，如实记为已发）。
        if (!alive()) return;
        const access = await siteClient.mediaAccess(task.projectId, recordId, media.id);
        // 返回后再核对：离页、刷新、换项目或换了记录都不写页面、不续发下一张。
        if (!alive()) return; // 迟到响应不写新页面
        rows.push({ id: media.id, mediaType: media.mediaType, url: access.url,
          requestedMaxAgeSeconds: access.requestedMaxAgeSeconds,
          platformMaxAgeSeconds: access.platformMaxAgeSeconds,
          expiresAtVerified: access.expiresAtVerified,
          expiryEvidence: access.expiryEvidence,
          watermarkText: media.watermarkText || '' });
      }
      // 循环内最后一次返回已复核过同一作用域，此处到写入之间没有新的等待。
      // 请求期限、平台返回与「实际到期未验证」分列；不展示保证到期时间。
      this.setData({
        recordMediaNotice: MEDIA_BOUNDARY,
        siteRecords: this.data.siteRecords.map(item => item.id === recordId ? { ...item, mediaRows: rows } : item)
      });
    } catch (error) {
      if (!alive()) return;
      // 确定失权时清空业务展示与权限，不回落本机示例。
      if (error && error.kind === 'entry') {
        this.setData({ error: error.message || '无法确认当前权限，已清空显示。', project: null,
          siteRecordsEnabled: false, siteRecords: [], canManage: false, roleText: '',
          isWorker: false, inspectionAllowed: false, postOptions: [],
          // 同上：取链被拒后项目已不可见，汇总一并清为未知。
          todayReport: null, reportState: 'unknown' });
        return;
      }
      this.setData({ error: error.message || '影像访问授权失败，已停止。' });
    } finally {
      // 成功与失败都释放占用，按钮恢复可用；失效任务只清自己的标记，不动新任务。
      this.releaseMedia(task);
    }
  },
  // 试点模式：先核对可信会话与允许项目，任一失败都清空业务数据与编辑权限，不回落本机示例。
  async refreshExtraSchedule(epoch) {
    this.setData({ mode: 'cloud', project: null, canManage: false });
    try {
      if (!extraCloud.entry(this.projectId)) throw new Error('施工安排入口未启用。');
      const body = await extraCloud.call('getExtraSchedule', this.projectId, { date: this.data.selectedDate, includeRegular: true });
      if (this.abandoned || epoch !== this.epoch || !extraCloud.entry(this.projectId)) return;
      this.setData({ project: { id: this.projectId, name: body.projectName }, canListExtras: body.canList,
        schedules: mergePlans(body.schedules.map(item => this.mapCloudSchedule(item)), body.tasks),
        pagination: body.pagination });
    } catch (error) {
      if (!this.abandoned && epoch === this.epoch) this.setData({ error: error.message, schedules: [] });
    }
  },
  extraScheduleView() {
    if (!this.data.issueEntryAllowed || !extraCloud.entry(this.projectId)) return Promise.resolve({ tasks: [], canList: false });
    return extraCloud.call('getExtraSchedule', this.projectId, { date: this.data.selectedDate })
      .catch(() => ({ tasks: [], canList: false }));
  },
  async refreshBusiness(epoch, candidate) {
    this.setData({ mode: 'cloud' });
    try {
      const info = await session.ensure();
      if (epoch !== this.epoch) return;
      const listed = info.projects.find(item => item.id === this.projectId);
      const runtime = listed?.roles?.includes('负责人') === true ? projectArchive.localTransport(this.projectId) : null;
      const exporting = this.archiveExport;
      if (exporting && (exporting.actor !== info.userId || exporting.runtime !== runtime)) this.archiveExport = null;
      const saved = candidate?.file;
      if (!runtime || runtime !== candidate?.runtime || saved?.actorUserId !== info.userId) this.archiveCandidate = null;
      if (!listed) throw new Error('当前微信账号不是该试点项目的成员。');
      const entry = scheduleClient.checkEntry(this.projectId);
      if (!entry.allowed) throw new Error(entry.reason);
      const [ctx, body, additions] = await Promise.all([
        scheduleClient.getScheduleContext(this.projectId),
        scheduleClient.listSchedules(this.projectId, { date: this.data.selectedDate, limit: 20 }), this.extraScheduleView()
      ]);
      if (epoch !== this.epoch) return;
      if (!ctx.project || ctx.project.id !== this.projectId) throw new Error('云端项目与当前页面不一致，已停止显示。');
      const sameScope = () => session.peek?.()?.userId === info.userId && projectArchive.localTransport(ctx.project.id) === runtime;
      let archiveFile = null, archiveError = '', archiveReceiptPending = false;
      if (saved && this.archiveCandidate === candidate && saved.projectId === ctx.project.id && sameScope()) {
        try {
          await projectArchive.verifyReceipt(runtime, saved);
          archiveFile = saved;
        } catch (error) {
          archiveReceiptPending = !error.invalidArchive;
          archiveError = error.message || '暂时无法读取原档案回执。';
        }
        if (epoch !== this.epoch || this.projectId !== ctx.project.id) return;
      }
      const canExportArchive = !!runtime && sameScope();
      if (this.archiveCandidate !== candidate) {
        archiveFile = null;
        archiveError = '';
        archiveReceiptPending = false;
      }
      if (!canExportArchive || (!archiveFile && !archiveReceiptPending)) this.archiveCandidate = null;
      const delivery = this.archiveCandidate?.delivery;
      this.archiveActor = canExportArchive ? info.userId : '';
      this.setData({
        project: ctx.project,
        canExportArchive,
        archiveFile: canExportArchive ? archiveFile : null,
        archiveError: canExportArchive ? archiveError : '',
        archiveReceiptPending: canExportArchive && archiveReceiptPending && delivery !== 'delivered',
        archiveCollectDisabled: !!delivery,
        archiveDeliveryCheck: !!(canExportArchive && archiveFile && delivery === 'unknown' && candidate.checkReceipt),
        archiveOutcome: canExportArchive && archiveFile ? archiveDeliveryText[delivery] || '请重新选择本地接收位置' : '',
        roleText: ctx.isManager ? '管家' : '成员',
        canManage: ctx.isManager,
        schedules: mergePlans((body.schedules || []).map(item => this.mapCloudSchedule(item)), additions.tasks),
        canListExtras: additions.canList,
        records: [],
        postOptions: [],
        activeCount: 0,
        updatedCount: 0,
        isWorker: false,
        pagination: body.pagination || { hasMore: false, nextCursor: null },
        error: ''
      });
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.setData({ error: error.message, project: null, schedules: [], records: [], postOptions: [], canManage: false, roleText: '', pagination: { hasMore: false, nextCursor: null } });
    }
  },
  refreshCloud() {
    this.setData({ mode: 'cloud' });
    const epoch = this.epoch;
    Promise.all([
      scheduleClient.getScheduleContext(this.projectId),
      scheduleClient.listSchedules(this.projectId, { date: this.data.selectedDate, limit: 20 }), this.extraScheduleView()
    ]).then(([ctx, body, additions]) => {
      if (epoch !== this.epoch) return;
      const cloudSchedules = (body.schedules || []).map(item => this.mapCloudSchedule(item));
      this.setData({
        project: ctx.project,
        roleText: ctx.isManager ? '管家' : '成员',
        canManage: ctx.isManager,
        schedules: mergePlans(cloudSchedules, additions.tasks),
        canListExtras: additions.canList,
        records: [],
        postOptions: [],
        activeCount: 0,
        updatedCount: 0,
        isWorker: false,
        pagination: body.pagination || { hasMore: false, nextCursor: null },
        error: ''
      });
    }).catch(error => { if (epoch === this.epoch) this.setData({ error: error.message, schedules: [] }); });
  },
  mapCloudSchedule(item) {
    return {
      id: item.id,
      trade: item.trade,
      stage: item.stage,
      start: item.startDate,
      end: item.endDate,
      expected: item.expectedDate,
      content: item.content,
      workerName: item.workerUserId ? `成员 ${item.workerUserId.slice(-6)}` : '历史成员',
      restText: (item.restDays || []).join('、'),
      status: { text: item.status === 'cancelled' ? '已取消' : '有效', tone: item.status === 'cancelled' ? 'muted' : 'success', active: item.status === 'active' },
      version: item.version
    };
  },
  loadMoreCloud() {
    if (!this.data.pagination.hasMore || this.data.loading) return;
    // 分页结果必须属于当前页面世代、项目与日期；刷新/切日期后的旧响应不得追加。
    const epoch = this.epoch;
    const projectId = this.projectId;
    const date = this.data.selectedDate;
    const cursor = this.data.pagination.nextCursor;
    const stale = () => this.abandoned || epoch !== this.epoch || this.projectId !== projectId || this.data.selectedDate !== date;
    this.setData({ loading: true });
    const next = this.extraSchedule ? extraCloud.call('getExtraSchedule', projectId, { date, cursor, includeRegular: true }) :
      scheduleClient.listSchedules(projectId, { date, limit: 20, cursor });
    next.then(body => {
      if (stale()) return;
      const more = (body.schedules || []).map(item => this.mapCloudSchedule(item));
      this.setData({
        schedules: mergePlans(this.data.schedules.filter(item => !item.extraWork).concat(more),
          this.data.schedules.filter(item => item.extraWork)),
        pagination: body.pagination || { hasMore: false, nextCursor: null },
        loading: false
      });
    }).catch(error => {
      if (stale()) return;
      // 确定失权/入口错误/数据异常：按首屏同样清除业务展示、权限与分页状态。
      if (this.business && this.isAuthorityFailure(error)) {
        this.setData({
          error: error.message || '无法确认当前权限或数据异常，已清空显示。',
          project: null,
          schedules: [],
          records: [],
          postOptions: [],
          canManage: false,
          roleText: '',
          loading: false,
          pagination: { hasMore: false, nextCursor: null }
        });
        return;
      }
      this.setData({ error: error.message, loading: false });
    });
  },
  isAuthorityFailure(error) {
    if (error && error.kind === 'entry') return true;
    const code = error && error.code;
    return code === 'RESPONSE_MALFORMED' || code === 'RESPONSE_UNKNOWN' || code === 'SESSION_MALFORMED';
  },
  refreshLocal() {
    const state = store.read();
    const current = context(state, this.projectId);
    const today = day();
    const schedules = state.schedules.filter(item => item.projectId === this.projectId).map(item => ({ ...item, workerName: (state.accounts.find(user => user.id === item.workerId) || {}).name || '历史成员', status: business.scheduleStatus(state, item, this.data.selectedDate), restText: item.restDays.join('、') }));
    const postOptions = state.schedules.filter(item => item.projectId === this.projectId && business.workerCanPost(state, item, today));
    const queue = this.correctionQueue === true && current.canManage;
    this.correctionQueue = queue;
    const records = state.records.filter(item => item.projectId === this.projectId &&
      (queue ? item.correctionPending : !this.data.recordDate || item.date === this.data.recordDate))
      .reverse().sort((a, b) => b.createdAt.localeCompare(a.createdAt)).map(item => ({
        ...item, images: item.media.filter(media => media.type === 'image'), videos: item.media.filter(media => media.type === 'video'),
        simulated: item.media.some(media => media.source === 'simulated'),
        ...(current.canManage && item.kind === 'inspection' && item.correctionPending
          ? { pendingInspectionCorrectionId: item.corrections?.find(row => !row.confirmed)?.id } : {})
      }));
    const activeTrades = [...new Set(schedules.filter(item => item.status.active).map(item => item.trade))];
    const updatedTrades = [...new Set(schedules.filter(item => item.status.updated).map(item => item.trade))];
    const stageEntry = state.stageAcceptances?.length ? require('../../utils/stage-acceptance').entry(state, this.projectId) : null;
    const masonryEntry = stageEntry ? require('../../utils/stage-acceptance').entry(state, this.projectId, '砌墙') : null;
    const utilitiesEntry = stageEntry ? require('../../utils/stage-acceptance').entry(state, this.projectId, '水电隐蔽工程') : null;
    const tilingEntry = stageEntry ? require('../../utils/stage-acceptance').entry(state, this.projectId, '泥瓦铺贴') : null;
    const carpentryEntry = stageEntry ? require('../../utils/stage-acceptance').entry(state, this.projectId, '木工施工') : null;
    const paintingEntry = stageEntry ? require('../../utils/stage-acceptance').entry(state, this.projectId, '油漆施工') : null;
    const groutingEntry = stageEntry ? require('../../utils/stage-acceptance').entry(state, this.projectId, '美缝') : null;
    const installationEntry = stageEntry ? require('../../utils/stage-acceptance').entry(state, this.projectId, '安装与收口') : null;
    const cleaningEntry = stageEntry ? require('../../utils/stage-acceptance').entry(state, this.projectId, '保洁') : null;
    const completionEntry = require('../../utils/stage-acceptance').entry(state, this.projectId, '竣工验收与交付');
    const waterproofEntry = stageEntry && require('../../utils/stage-acceptance').entry(state, this.projectId, '防水与闭水试验');
    this.setData({ mode: 'local', ...current, stageEntry, masonryEntry, utilitiesEntry, tilingEntry, carpentryEntry, paintingEntry, groutingEntry, installationEntry, cleaningEntry, completionEntry, waterproofEntry,
      schedules: mergePlans(schedules, extraLocal.tasks(state, this.projectId, this.data.selectedDate)), canListExtras: extraLocal.canList(state, this.projectId),
      records, postOptions, today, correctionQueue: queue, activeCount: activeTrades.length, updatedCount: updatedTrades.length, isWorker: current.project.status !== 'completed' && !!(business.membership(state, this.projectId) || { roles: [] }).roles.includes('师傅'), error: '', pagination: { hasMore: false, nextCursor: null } });
  },
  setTab(event) { this.setData({ tab: event.currentTarget.dataset.tab }); },
  openStageAcceptance(event) {
    const stageName = event?.currentTarget?.dataset?.stage || '拆改';
    if (this.data.mode !== 'local' || this.business || this.recordMode || this.reportMode || !this.data.stageEntry) return;
    if (require('../../utils/stage-acceptance').entry(store.read(), this.projectId, stageName)) {
      go('/pages/stage-acceptance/stage-acceptance?projectId=' + encodeURIComponent(this.projectId) + (stageName === '拆改' ? '' : '&stage=' + encodeURIComponent(stageName)));
    }
  },
  changeDate(event) { this.setData({ selectedDate: event.detail.value }); this.refresh(); },
  returnToday() { this.setData({ selectedDate: day() }); this.refresh(); },
  filterRecords(event) { this.setData({ recordDate: event.detail.value }); this.refresh(); },
  allRecords() { this.setData({ recordDate: '' }); this.refresh(); },
  addPlan() {
    if (this.business) { go(`/pages/schedule/schedule?projectId=${this.projectId}&mode=business`); return; }
    go(`/pages/schedule/schedule?projectId=${this.projectId}`);
  },
  editPlan(event) {
    const item = this.data.schedules.find(row => row.id === event.currentTarget.dataset.id);
    if (item?.extraWork) {
      go('/pages/extras/index?projectId=' + encodeURIComponent(this.projectId) + '&work=1&id=' + encodeURIComponent(item.id) +
        (this.data.mode === 'cloud' ? '&mode=cloud' : ''));
      return;
    }
    const suffix = this.business ? '&mode=business' : '';
    go(`/pages/schedule-detail/schedule-detail?projectId=${this.projectId}&id=${event.currentTarget.dataset.id || ''}${suffix}`);
  },
  publish() {
    if (this.recordMode) { go(`/pages/record/record?projectId=${this.projectId}&mode=site`); return; }
    if (this.business) return fail(new Error('试点模式暂不进入本机示例现场记录。'));
    go(`/pages/record/record?projectId=${this.projectId}`);
  },
  // 管家现场巡检：独立入口，不冒充师傅日常记录；与发布日常记录共用拍摄与提交链路。
  publishInspection() {
    if (!this.recordMode) return fail(new Error('现场巡检仅在现场记录云端模式提供。'));
    if (!this.data.inspectionAllowed) return fail(new Error('当前账号不是该项目管家，不能发布现场巡检。'));
    go(`/pages/record/record?projectId=${this.projectId}&mode=site&inspection=1`);
  },
  toggleSiteCorrectionQueue() {
    if (!(this.recordMode ? this.data.inspectionAllowed : this.data.mode === 'local' && this.data.canManage)) return;
    this.correctionQueue = !this.correctionQueue;
    this.setData({ correctionQueue: this.correctionQueue });
    this.refresh();
  },
  openSiteCorrection(event) {
    const { record: recordId, review } = event.currentTarget.dataset;
    const records = this.recordMode ? this.data.siteRecords : this.data.records;
    const record = records.find(item => item.id === recordId);
    if (!record || !['worker', 'inspection'].includes(record.kind)) return;
    if (review && (record.kind !== 'inspection' || review !== record.pendingInspectionCorrectionId)) return;
    go('/pages/record-correction/index?projectId=' + encodeURIComponent(this.projectId) +
      '&recordId=' + encodeURIComponent(recordId) + (this.recordMode ? '&mode=site' : '') +
      (record.kind === 'inspection' ? '&recordKind=inspection' : '') +
      (review ? '&reviewCorrectionId=' + encodeURIComponent(review) : ''));
  },
  members() {
    if (this.recordMode || this.business) return fail(new Error('云模式暂不提供本机示例成员管理入口。'));
    go(`/pages/members/members?projectId=${this.projectId}`);
  },
  // R4：云端照片全屏查看；视频由 WXML 原生 video 组件播放短期授权链接。
  // 发起看图时保存一次性返回候选：返回后仍重新核对身份与项目访问权，通过才恢复原缩略图。
  previewSiteMedia(event) {
    if (this.isRestoring()) return;
    const record = this.data.siteRecords.find(item => item.id === event.currentTarget.dataset.record);
    if (!record || !this.data.siteRecordsEnabled) return;
    const urls = (record.mediaRows || []).filter(item => item.mediaType === 'image' && item.url).map(item => item.url);
    if (!urls.length) return;
    const candidate = this.buildMediaReturn(record);
    if (candidate) this.mediaReturn = candidate;
    const current = event.currentTarget.dataset.url || urls[0];
    wx.previewImage({ current, urls, fail: () => {
      if (!candidate) return;
      // 看图失败按「本次候选」归属作废：尚未被 onShow 取走时直接丢弃；
      // 已被取走、正在核对时给候选打上作废标记，本次恢复不再写入页面。
      // 已完成恢复后的迟到回调不触碰页面，也不会作废后续新任务自己的候选。
      if (this.mediaReturn === candidate) this.mediaReturn = null;
      if (this.mediaRestore && this.mediaRestore.candidate === candidate) candidate.voided = true;
    } });
  },
  previewImage(event) {
    const record = this.data.records.find(item => item.id === event.currentTarget.dataset.record);
    if (!record) return;
    const urls = record.images.filter(item => item.path).map(item => item.path);
    if (urls.length) wx.previewImage({ current: event.currentTarget.dataset.path, urls, fail: () => fail(new Error('本机图片无法打开，可能已清理。真实文件存储尚未接入。')) });
  },
  mediaFailed() { fail(new Error('本机媒体无法打开，可能已清理。此版本没有云端副本。')); }
});
