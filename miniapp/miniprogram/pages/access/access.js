const { envId } = require('../../config/cloud');
const { runWriteProbe, runValidMemberProbe, createValidBindingProbe } = require('../../utils/member-write-probe');
const { createValidApprovalProbe } = require('../../utils/valid-approval-probe');
const { createConcurrentApprovalProbe } = require('../../utils/concurrent-approval-probe');
const { createPrimaryOwnerConcurrencyProbe } = require('../../utils/primary-owner-concurrency-probe');
const { checkEnvGate } = require('../../utils/env-gate');
const pilot = require('../../utils/pilot-admission');
const mvpCheck = require('../../utils/schedule-mvp-check');
const mvpAttempt = require('../../utils/schedule-mvp-attempt');
const bindingProof = require('../../config/valid-binding-proof');
const approvalProof = require('../../config/valid-approval-proof');
const concurrentApprovalProof = require('../../config/valid-concurrent-approval-proof');
const primaryOwnerConcurrencyProof = require('../../config/valid-primary-owner-concurrency-proof');
const validBindingProbe = createValidBindingProbe(bindingProof);
const validApprovalProbe = createValidApprovalProbe(approvalProof);
const concurrentApprovalProbe = createConcurrentApprovalProbe(concurrentApprovalProof);
const primaryOwnerConcurrencyProbe = createPrimaryOwnerConcurrencyProbe(primaryOwnerConcurrencyProof);

const ROLE_OPTIONS = ['师傅', '主业主', '设计师', '家庭成员'];
const TRADE_OPTIONS = ['拆改', '泥瓦', '水电', '防水', '木工', '油漆', '美缝', '安装', '保洁'];
const stageLabels = { working: '施工中', applied: '待管家检查', review: '待主业主确认', returned: '待返工', passed: '已通过' };
// 第一单元已存在的两个虚构项目；仅用于真机只读权限核验。
const ACCESS_CHECK_PROJECTS = [
  { id: 'p_38507fc9b43c4e23a7fbd996415637bb', label: '原师傅测试项目' },
  { id: 'p_a328c08992f7414c812047935bc3c31e', label: '另一隔离测试项目' }
];

Page({
  data: {
    busy: false, error: '', message: '', identified: false, isAdmin: false,
    transactionReady: false,
    accountLabel: '', bindingNumber: '', bindingExpiresAt: '',
    projects: [], selectedProject: null, members: [], invitations: [], isManager: false, pilotListStatus: 'idle',
    pilotCreationStatus: '', pilotStages: [],
    projectName: '虚构测试 · 装修项目', pilotName: '', managerNumber: '', applicantNumber: '', invitationCode: '',
    issuedCode: '', roleOptions: ROLE_OPTIONS, roleIndex: 0, tradeOptions: TRADE_OPTIONS,
    tradeIndex: 0, accessChecks: [], accessCheckReport: '',
    writeChecks: [], writeCheckReport: '', writeCheckStarted: false, writeCheckSummary: '',
    validMemberStarted: false, validMemberReport: '', validMemberSummary: '',
    validBindingNumber: '', validBindingStarted: false, validBindingReport: '', validBindingSummary: '',
    validApprovalNumber: '', validApprovalStarted: false, validApprovalReport: '',
    validApprovalSummary: '', approvalWindowOpen: Date.now() < Date.parse(approvalProof.checkBefore),
    concurrentApprovalNumber: '', concurrentApprovalStarted: false, concurrentApprovalReport: '',
    concurrentApprovalSummary: '', concurrentApprovalWindowOpen: false,
    primaryOwnerConcurrencyNumberA: '', primaryOwnerConcurrencyNumberB: '',
    primaryOwnerConcurrencyStarted: false, primaryOwnerConcurrencyReport: '',
    primaryOwnerConcurrencySummary: '', primaryOwnerConcurrencyWindowOpen: false,
    testEntryAllowed: false, testEntryMessage: '',
    mvpCheckReady: false, mvpWorkerReady: false, mvpControlProjectId: '',
    mvpStopStarted: false, mvpStopSummary: '', mvpStopReport: '',
    mvpReadStarted: false, mvpReadSummary: ''
  },
  onLoad(options = {}) {
    this.selectionEpoch = (this.selectionEpoch || 0) + 1;
    this.abandoned = false;
    this.mvpTrusted = null;
    this.mvpStopSent = {};
    this.mvpReadSent = false;
    if (pilot.teamTrial || options.mode === 'pilot') {
      this.pilotEpoch = 0;
      this.pilotProjectId = options.projectId;
      this.setData({ pilotMode: true, pilotScheduleEnabled: pilot.scheduleEnabled, singleDemolition: pilot.singleDemolition,
        roleOptions: ROLE_OPTIONS.slice(0, 3), tradeOptions: TRADE_OPTIONS.slice(0, 2) });
    }
  },
  onHide() { if (this.data.pilotMode) this.pilotEpoch += 1; },
  onUnload() {
    // 离页立即使所有在途的新动作回调失效；结果仍可留痕到原记录。
    this.abandoned = true;
    this.selectionEpoch = (this.selectionEpoch || 0) + 1;
    this.onHide();
  },
  onShow() {
    if (this.data.pilotMode) {
      this.pilotEpoch += 1;
      this.clearPilotIdentity();
      const allowed = pilot.allowed();
      this.setData({ testEntryAllowed: allowed, testEntryMessage: allowed ? '' : '试点成员准入入口未开放。', error: '', message: '' });
      if (allowed) return this.loadProjects();
      return;
    }
    const gate = checkEnvGate(envId, wx);
    this.setData({
      testEntryAllowed: gate.allowed,
      testEntryMessage: gate.reason,
      approvalWindowOpen: Date.now() < Date.parse(approvalProof.checkBefore),
      concurrentApprovalWindowOpen: concurrentApprovalProof.enabled === true &&
        Date.now() < Date.parse(concurrentApprovalProof.checkBefore || ''),
      primaryOwnerConcurrencyWindowOpen: primaryOwnerConcurrencyProof.enabled === true &&
        Date.now() < Date.parse(primaryOwnerConcurrencyProof.checkBefore || '')
    });
    this.refreshMvpVisibility();
    if (gate.allowed && this.data.identified) this.loadProjects();
  },
  clearPilotIdentity() {
    this.mvpTrusted = null;
    this.setData({ identified: false, isAdmin: false, accountLabel: '', projects: [], pilotListStatus: 'idle',
      pilotCreationStatus: '', pilotStages: [], selectedProject: null,
      members: [], invitations: [], isManager: false, pilotCanAssignManager: false, busy: false,
      bindingNumber: '', bindingExpiresAt: '', managerNumber: '', applicantNumber: '', invitationCode: '',
      issuedCode: '', pilotName: '', message: '' });
  },
  applyPilotIdentity(result) {
    if (this.mvpTrusted?.userId !== result.actorUserId) this.clearPilotIdentity();
    this.mvpTrusted = { userId: result.actorUserId, envId };
    this.setData({ identified: true, isAdmin: result.isAdmin === true,
      accountLabel: '本人账号 ' + result.actorUserId.slice(-6) });
  },
  // 可信完整身份只来自 identify 响应；页面数据里只保留尾号显示文案。
  trustedIdentity() {
    const trusted = this.mvpTrusted;
    if (!trusted || typeof trusted.userId !== 'string' || !trusted.userId || trusted.envId !== envId) return null;
    if (this.data.accountLabel !== `本人账号 ${trusted.userId.slice(-6)}`) return null;
    return { userId: trusted.userId, envId: trusted.envId };
  },
  // 停写作用域：环境/可信完整账号/批次/目标项目，且只允许既定 A/B。
  mvpStopScope(accepted) {
    const identity = this.trustedIdentity();
    const project = this.data.selectedProject;
    if (!accepted || !accepted.allowed || !identity || !project || !this.data.isManager ||
        !mvpCheck.isRoundProject(project, accepted.cfg)) return null;
    return { envId: accepted.cfg.envId, userId: identity.userId,
      batchId: accepted.cfg.batchId, projectId: project.id,
      allowedProjectIds: [accepted.cfg.mainProjectId, accepted.cfg.controlProjectId] };
  },
  // 世代、完整身份、当前项目、目标环境与批次全部一致时，回调才允许写当前页面。
  mvpActive(snapshot) {
    if (!snapshot || this.abandoned || (this.selectionEpoch || 0) !== snapshot.epoch) return false;
    const identity = this.trustedIdentity();
    if (!identity || identity.userId !== snapshot.userId || identity.envId !== snapshot.envId) return false;
    const project = this.data.selectedProject;
    if (!project || project.id !== snapshot.projectId || !this.data.identified || !this.data.transactionReady) return false;
    const accepted = mvpCheck.gate();
    return !!(accepted.allowed && accepted.cfg.batchId === snapshot.batchId &&
      accepted.cfg.controlProjectId === snapshot.controlProjectId &&
      accepted.cfg.mainProjectId === snapshot.mainProjectId);
  },
  mvpSent() { if (!this.mvpStopSent) this.mvpStopSent = {}; return this.mvpStopSent; },
  // 只按当前作用域恢复展示：其他账号、批次或目标的记录不得当作当前结果。
  // 页面加载/切前台只计算显示条件，不发送任何新动作。
  refreshMvpVisibility() {
    const accepted = mvpCheck.gate();
    const project = this.data.selectedProject;
    const identity = this.trustedIdentity();
    const ready = !!(accepted.allowed && this.data.identified && this.data.transactionReady &&
      identity && this.data.isManager && mvpCheck.isRoundProject(project, accepted.cfg));
    const worker = !!(accepted.allowed && this.data.identified && this.data.transactionReady &&
      identity && !this.data.isManager && mvpCheck.isWorkerOfMain(project, accepted.cfg));
    let stopStarted = false, stopSummary = '', stopReport = '';
    if (ready) {
      const scope = this.mvpStopScope(accepted);
      const loaded = mvpAttempt.readStop(scope);
      if (loaded.state === 'corrupt' || loaded.state === 'legacy') {
        stopStarted = true; stopSummary = loaded.reason;
      } else if (loaded.state === 'ok') {
        stopStarted = true; stopSummary = this.stopSummaryOf(loaded.record);
        // 在途/未确认的尝试没有最终报告，不得提前展示其它目标的报告。
        if (loaded.record.outcome !== 'pending') stopReport = this.stopReportOf(loaded.record);
      }
    }
    const epoch = this.selectionEpoch || 0;
    const patch = { mvpCheckReady: ready, mvpWorkerReady: worker,
      mvpControlProjectId: accepted.allowed ? accepted.cfg.controlProjectId : '',
      mvpStopStarted: stopStarted, mvpStopSummary: stopSummary, mvpStopReport: stopReport };
    if (this.mvpReadEpoch !== undefined && this.mvpReadEpoch !== epoch) {
      patch.mvpReadSummary = '';
      this.mvpReadEpoch = undefined;
    }
    // 世代变化由切换动作本身释放旧在途忙状态，不是迟到回调写页面。
    if (this.mvpBusyEpoch !== undefined && this.mvpBusyEpoch !== epoch) {
      this.mvpBusyEpoch = undefined;
      patch.busy = false;
    }
    this.setData(patch);
  },
  refreshEnvGate() {
    const gate = checkEnvGate(envId, wx);
    this.setData({ testEntryAllowed: gate.allowed, testEntryMessage: gate.reason });
    return gate;
  },
  input(event) { this.setData({ [event.currentTarget.dataset.field]: event.detail.value }); },
  changeRole(event) { this.setData({ roleIndex: Number(event.detail.value) }); },
  changeTrade(event) { this.setData({ tradeIndex: Number(event.detail.value) }); },
  async call(action, input = {}) {
    if (this.data.pilotMode) {
      const epoch = this.pilotEpoch;
      const expectedActor = ['identify', 'listMyProjects'].includes(action) ? undefined : this.trustedIdentity()?.userId;
      try {
        const result = await pilot.call(action, { ...input, ...(expectedActor ? { expectedActor } : {}) });
        if (epoch !== this.pilotEpoch || this.abandoned) throw new Error('试点页面已切换。');
        if (expectedActor && result.actorUserId !== expectedActor) throw Object.assign(new Error('当前账号已变化，请重新核对。'),
          { businessCode: 'PILOT_ACCOUNT_CHANGED' });
        return result;
      } catch (error) {
        if (epoch === this.pilotEpoch && !this.abandoned &&
            ['PILOT_ACCOUNT_CHANGED', 'IDENTITY_UNAVAILABLE', 'IDENTITY_DISABLED', 'ENTRY_DISABLED'].includes(error.businessCode)) {
          this.clearPilotIdentity();
        }
        throw error;
      }
    }
    const gate = checkEnvGate(envId, wx);
    if (!gate.allowed) throw new Error(gate.reason);
    if (!getApp().globalData.cloudReady) throw new Error('云开发尚未初始化，请重新进入小程序。');
    const response = await wx.cloud.callFunction({ name: 'memberAccess', config: { env: envId },
      data: { action, ...input } });
    const result = response && response.result;
    if (!result || result.ok !== true) {
      const error = new Error((result && result.message) || '云端身份功能尚未准备好，请稍后重试。');
      // 只有函数明确返回的业务错误用于权限判定；网络异常不算拒绝成功。
      error.businessCode = result && result.ok === false ? result.code : undefined;
      throw error;
    }
    return result;
  },
  async checkProjectAccess() {
    if (this.data.busy || !this.data.identified || !this.data.transactionReady) return;
    const gate = this.refreshEnvGate();
    if (!gate.allowed) { this.setData({ error: gate.reason }); return; }
    const account = this.data.accountLabel;
    const rows = [];
    this.setData({ busy: true, error: '', message: '', accessChecks: [], accessCheckReport: '' });
    try {
      for (const project of ACCESS_CHECK_PROJECTS) {
        for (const action of ['getMembers', 'listInvitations']) {
          const row = { key: `${project.id}:${action}`, projectId: project.id,
            label: `${project.label} · ${action === 'getMembers' ? '读取成员' : '读取待核对申请'}`,
            action, checkedAt: new Date().toISOString() };
          try {
            await this.call(action, { projectId: project.id });
            Object.assign(row, { status: 'allowed', text: '允许访问', code: '' });
          } catch (error) {
            const denied = error.businessCode === 'NO_ACCESS';
            Object.assign(row, { status: denied ? 'denied' : 'inconclusive',
              text: denied ? '权限拒绝' : '检查未完成', code: error.businessCode || '',
              message: error.message || '请求失败' });
          }
          rows.push(row);
          this.setData({ accessChecks: rows.slice() });
          // 遇到网络、身份、服务端或响应格式错误就停下，保留已完成结果。
          if (row.status === 'inconclusive') return;
        }
      }
    } finally {
      this.setData({ busy: false, accessCheckReport: JSON.stringify({ env: envId, account,
        complete: rows.length === 4 && rows.every(row => row.status !== 'inconclusive'), results: rows }, null, 2) });
    }
  },
  copyAccessChecks() {
    if (this.data.accessCheckReport) wx.setClipboardData({ data: this.data.accessCheckReport });
  },
  // ===== 本轮普通预览窄入口 A：管家停止本轮 A/B 项目的施工安排写入 =====
  stopSummaryOf(record) {
    if (!record || record.outcome !== 'returned') {
      return '未确认：未取得完整停写响应或上次结果未知；禁止自动重试，请由管理端核对。';
    }
    return '服务端已返回停写，待管理端核对';
  },
  stopReportOf(record) {
    if (!record) return '';
    // 最小化：不写入账号完整编号、不写入服务端响应资料。
    return JSON.stringify({ env: record.envId, batchId: record.batchId,
      projectId: record.projectId, mode: record.mode, outcome: record.outcome }, null, 2);
  },
  showMvpStop(record) {
    this.setData({ mvpStopStarted: true, mvpStopSummary: this.stopSummaryOf(record),
      mvpStopReport: this.stopReportOf(record) });
  },
  // 停写按环境/可信完整账号/批次/目标项目独立消费：A/B 各一次，留痕都保留。
  async stopScheduleWrite() {
    if (this.data.busy || this.data.mvpStopStarted || !this.data.mvpCheckReady ||
        !this.data.identified || !this.data.transactionReady || this.abandoned) return;
    const accepted = mvpCheck.gate();
    const scope = this.mvpStopScope(accepted);
    if (!scope) {
      this.setData({ mvpStopSummary: '本轮测试配置、当前项目或可信身份不符合，未发送任何请求。' });
      return;
    }
    const key = mvpAttempt.stopScopeKey(scope);
    const existing = mvpAttempt.readStop(scope);
    if (existing.state === 'corrupt' || existing.state === 'legacy') {
      this.setData({ mvpStopStarted: true, mvpStopSummary: existing.reason });
      return;
    }
    if (existing.state === 'ok') { this.showMvpStop(existing.record); return; }
    if (this.mvpSent()[key]) return;
    // 双击只允许弹出一次确认框；确认取消或二次核对失败时恢复可点击。
    this.setData({ mvpStopStarted: true, mvpStopSummary: '', mvpStopReport: '' });
    const project = this.data.selectedProject;
    const identity = this.trustedIdentity();
    const snapshot = {
      projectId: scope.projectId, projectName: project.name,
      userId: identity.userId, envId: identity.envId,
      batchId: scope.batchId, mainProjectId: accepted.cfg.mainProjectId,
      controlProjectId: accepted.cfg.controlProjectId,
      epoch: this.selectionEpoch || 0, scope
    };
    wx.showModal({
      title: '确认停止施工安排写入',
      content: `仅停止「${snapshot.projectName}」（${snapshot.projectId}）的施工安排写入，历史版本保留；本入口不能恢复可写，也不改变成员或权限。操作后仍须由管理端回读确认。`,
      success: async (res) => {
        if (!res.confirm) {
          // 页面已失效时取消不得复活旧页面状态。
          if (!this.mvpActive(snapshot)) return;
          this.setData({ mvpStopStarted: false, mvpStopSummary: '已取消，未发送任何请求。' });
          return;
        }
        const again = mvpCheck.gate();
        const currentScope = this.mvpStopScope(again);
        const stable = !this.abandoned && again.allowed && currentScope &&
          this.mvpActive(snapshot) && this.data.isManager &&
          currentScope.projectId === snapshot.projectId && currentScope.userId === snapshot.userId &&
          !this.mvpSent()[key];
        if (!stable) {
          if (this.mvpActive(snapshot)) {
            this.setData({ mvpStopStarted: false, mvpStopSummary: '确认期间项目、身份或环境已变化，未发送任何请求。' });
          }
          return;
        }
        const record = {
          schema: mvpAttempt.SCHEMA_STOP,
          envId: snapshot.envId,
          userId: snapshot.userId,
          batchId: snapshot.batchId,
          projectId: snapshot.projectId,
          mode: mvpAttempt.STOP_MODE,
          createdAt: new Date().toISOString(),
          outcome: 'pending'
        };
        try {
          mvpAttempt.saveStop(record, snapshot.scope);
        } catch (error) {
          // 落盘失败、旧格式、畸形或该目标已消费：零发送，不改动既有记录。
          if (!this.mvpActive(snapshot)) return;
          const saved = mvpAttempt.readStop(snapshot.scope);
          if (saved.state === 'ok') { this.showMvpStop(saved.record); return; }
          if (saved.state === 'corrupt' || saved.state === 'legacy') {
            this.setData({ mvpStopStarted: true, mvpStopSummary: saved.reason });
            return;
          }
          this.setData({ mvpStopStarted: false, mvpStopSummary: error.message || '测试尝试无法保存到本机，已停止发送。' });
          return;
        }
        this.mvpSent()[key] = true;
        this.mvpBusyEpoch = snapshot.epoch;
        this.setData({ busy: true, mvpStopSummary: '已发送一次停写请求，等待服务端返回…' });
        let outcome = 'unconfirmed';
        try {
          const response = await this.call('setScheduleWriteMode', { projectId: snapshot.projectId, mode: mvpAttempt.STOP_MODE });
          // 结果事实只由服务端响应决定；页面是否仍活跃只影响是否更新卡片。
          if (mvpCheck.validMaintenanceResult(response, snapshot.projectId)) outcome = 'returned';
        } catch (error) {
          // 网络、本地拦截、业务拒绝、缺字段：一律「未确认」，不自动重试。
          outcome = 'unconfirmed';
        }
        // 结果事实只写回原记录；切项目/重新识别/离页后不更新当前卡片或导航。
        mvpAttempt.finishStop(record, outcome, snapshot.scope);
        if (!this.mvpActive(snapshot)) return;
        const saved = mvpAttempt.readStop(snapshot.scope);
        this.setData({ busy: false, mvpStopSummary: this.stopSummaryOf(saved.state === 'ok' ? saved.record : null),
          mvpStopReport: this.stopReportOf(saved.state === 'ok' ? saved.record : null) });
      }
    });
  },
  copyMvpStopReport() {
    if (this.data.mvpStopReport) wx.setClipboardData({ data: this.data.mvpStopReport });
  },
  // ===== 本轮普通预览窄入口 B：师傅读取非成员测试项目 B 的服务端拒绝 =====
  async verifyControlProjectDenied() {
    if (this.data.busy || this.data.mvpReadStarted || !this.data.mvpWorkerReady ||
        !this.data.identified || !this.data.transactionReady || this.abandoned) return;
    const accepted = mvpCheck.gate();
    const project = this.data.selectedProject;
    const identity = this.trustedIdentity();
    if (!accepted.allowed || !identity || this.data.isManager || !mvpCheck.isWorkerOfMain(project, accepted.cfg)) {
      this.setData({ mvpReadSummary: '本轮测试配置、当前项目或可信身份不符合，未发送任何请求。' });
      return;
    }
    // 目标固定为配置中的空项目 B；不使用事件参数、不加入常规施工允许列表。
    const controlProjectId = accepted.cfg.controlProjectId;
    const snapshot = { projectId: project.id, userId: identity.userId, envId: identity.envId,
      batchId: accepted.cfg.batchId, mainProjectId: accepted.cfg.mainProjectId,
      controlProjectId, epoch: this.selectionEpoch || 0 };
    this.setData({ mvpReadStarted: true, mvpReadSummary: '' });
    wx.showModal({
      title: '确认验证非成员项目读取',
      content: `以当前本人微信身份读取测试项目 B（${controlProjectId}）的施工安排上下文，预期被服务端拒绝；不会修改普通施工允许列表，也不会展示 B 的响应资料。`,
      success: async (res) => {
        if (!res.confirm) {
          if (!this.mvpActive(snapshot)) return;
          this.setData({ mvpReadStarted: false, mvpReadSummary: '已取消，未发送任何请求。' });
          return;
        }
        const again = mvpCheck.gate();
        const stable = !this.abandoned && again.allowed && this.mvpActive(snapshot) &&
          !this.data.isManager && !this.mvpReadSent &&
          again.cfg.controlProjectId === snapshot.controlProjectId &&
          mvpCheck.isWorkerOfMain(this.data.selectedProject, again.cfg);
        if (!stable) {
          if (this.mvpActive(snapshot)) {
            this.setData({ mvpReadStarted: false, mvpReadSummary: '确认期间项目、身份或环境已变化，未发送任何请求。' });
          }
          return;
        }
        this.mvpReadSent = true;
        this.mvpBusyEpoch = snapshot.epoch;
        this.mvpReadEpoch = snapshot.epoch;
        this.setData({ busy: true, mvpReadSummary: '已发送一次读取请求，等待服务端返回…' });
        let summary;
        try {
          await this.call('getScheduleContext', { projectId: snapshot.controlProjectId });
          // 意外成功：不展示 B 的任何响应资料，立即停止后续操作。
          summary = '异常：当前账号可访问非成员测试项目 B，测试已停止；不展示 B 的资料。';
        } catch (error) {
          const denied = !!error && error.businessCode === 'NO_ACCESS';
          summary = denied ?
            '服务端拒绝（候选事实）：NO_ACCESS；仍须由管理端回读确认。' :
            '未完成：本地拦截、网络、缺结果或非 NO_ACCESS 响应均不算服务端权限拒绝；测试已停止。';
        }
        // 迟到拒绝/成功/错误只保留事实，不写入新页面状态。
        if (!this.mvpActive(snapshot)) return;
        this.mvpReadEpoch = snapshot.epoch;
        this.setData({ busy: false, mvpReadSummary: summary });
      }
    });
  },
  async checkWriteAccess() {
    return this.runWriteAccessMode('outsider');
  },
  async checkWorkerRole() {
    return this.runWriteAccessMode('active-worker');
  },
  async checkPrimaryOwnerRole() {
    return this.runWriteAccessMode('active-primary-owner');
  },
  async checkWorkerDesignerRole() {
    return this.runWriteAccessMode('active-worker-designer');
  },
  async runWriteAccessMode(mode) {
    if (this.data.busy || this.data.writeCheckStarted || !this.data.identified ||
        !this.data.transactionReady || this.data.isAdmin) return;
    const gate = this.refreshEnvGate();
    if (!gate.allowed) { this.setData({ error: gate.reason }); return; }
    if (envId !== 'cloud1-d8gcq5ag39d847723') {
      this.setData({ error: '此检查只适用于已批准的 cloud1 测试环境。' });
      return;
    }
    this.setData({ busy: true, writeCheckStarted: true, error: '', message: '',
      writeChecks: [], writeCheckReport: '', writeCheckSummary: '检查中，请勿切换账号或操作成员。' });
    try {
      const report = await runWriteProbe(this.call.bind(this), ACCESS_CHECK_PROJECTS,
        rows => this.setData({ writeChecks: rows }), mode);
      this.setData({ writeCheckReport: JSON.stringify({ env: envId, ...report }, null, 2),
        writeCheckSummary: report.complete ?
          `${report.results.length} 项均被权限拒绝，请复制结果供核对云端记录。` : report.stoppedReason });
    } catch (error) {
      this.setData({ writeCheckSummary: '检查发生异常，请停止并联系开发协作者，不要再次执行。',
        writeCheckReport: JSON.stringify({ env: envId, complete: false,
          error: error.message || '检查异常，需核对云端记录。' }, null, 2) });
    } finally { this.setData({ busy: false }); }
  },
  copyWriteChecks() {
    if (this.data.writeCheckReport) wx.setClipboardData({ data: this.data.writeCheckReport });
  },
  async checkValidMember() {
    if (this.data.busy || this.data.validMemberStarted || !this.data.identified ||
        !this.data.transactionReady || this.data.isAdmin) return;
    const key = 'yf-valid-member-removal-20260929-v1';
    try {
      const config = wx.getAccountInfoSync().miniProgram;
      if (envId !== 'cloud1-d8gcq5ag39d847723' || config.appId !== 'wxfb4db1615ac15531' ||
          !['develop', 'trial'].includes(config.envVersion)) throw new Error('仅允许目标小程序的开发／体验版本检查。');
      const saved = wx.getStorageSync(key);
      if (saved) {
        this.setData({ validMemberStarted: true, validMemberReport: saved.report || '',
          validMemberSummary: '本机已开始过此轮检查，不自动重试；请复制已有报告或联系开发协作者。' });
        return;
      }
      if (this.data.accountLabel !== '本人账号 f182f4') throw new Error('请使用主业主账号 f182f4。');
      wx.setStorageSync(key, { started: true });
      this.setData({ busy: true, validMemberStarted: true, error: '',
        validMemberSummary: '检查中，请勿操作成员。' });
      const report = await runValidMemberProbe(this.call.bind(this));
      const serialized = JSON.stringify({ env: envId, ...report }, null, 2);
      this.setData({ validMemberReport: serialized, validMemberSummary: report.complete ?
        '移出请求被拒绝，原成员仍可见。请复制报告核对云端。' : report.stoppedReason });
      wx.setStorageSync(key, { started: true, report: serialized });
    } catch (error) {
      this.setData({ validMemberSummary: error.message || '检查未完成，请勿重试。' });
    } finally { this.setData({ busy: false }); }
  },
  copyValidMember() {
    if (this.data.validMemberReport) wx.setClipboardData({ data: this.data.validMemberReport });
  },
  async checkValidBinding() {
    if (this.data.busy || this.data.validBindingStarted || !this.data.identified ||
        !this.data.transactionReady || this.data.isAdmin) return;
    const number = this.data.validBindingNumber.trim();
    const key = 'yf-valid-binding-' + bindingProof.evidenceId;
    try {
      const config = wx.getAccountInfoSync().miniProgram;
      if (envId !== 'cloud1-d8gcq5ag39d847723' || config.appId !== 'wxfb4db1615ac15531' ||
          !['develop', 'trial'].includes(config.envVersion)) throw new Error('仅允许目标小程序的开发／体验版本检查。');
      if (this.data.accountLabel !== '本人账号 f182f4') throw new Error('请使用主业主账号 f182f4。');
      const saved = wx.getStorageSync(key);
      if (saved) {
        this.setData({ validBindingStarted: true, validBindingReport: saved.report || '',
          validBindingSummary: '本机已开始过本轮检查，不自动重试；请复制报告或联系开发协作者。' });
        return;
      }
      validBindingProbe.validate(number);
      wx.setStorageSync(key, { started: true });
      this.setData({ busy: true, validBindingStarted: true, validBindingSummary: '检查中，请勿操作成员。' });
      const report = await validBindingProbe.run(this.call.bind(this), number);
      const serialized = JSON.stringify({ env: envId, ...report }, null, 2);
      this.setData({ validBindingReport: serialized, validBindingSummary: report.complete ?
        '指定管家请求被拒绝，师傅原角色仍保留。请复制报告核对编号及云端记录。' : report.stoppedReason });
      wx.setStorageSync(key, { started: true, report: serialized });
    } catch (error) {
      const message = error.message || '检查未完成，请勿重试。';
      this.setData({ validBindingSummary: number ? message.split(number).join('[编号已隐藏]') : message });
    } finally { this.setData({ busy: false, validBindingNumber: '' }); }
  },
  copyValidBinding() {
    if (this.data.validBindingReport) wx.setClipboardData({ data: this.data.validBindingReport });
  },
  async checkValidApproval() {
    if (this.data.busy || this.data.validApprovalStarted || !this.data.identified ||
        !this.data.transactionReady || this.data.isAdmin) return;
    const number = typeof this.data.validApprovalNumber === 'string' ?
      this.data.validApprovalNumber.trim() : '';
    const key = 'yf-valid-approval-' + approvalProof.evidenceId;
    try {
      const config = wx.getAccountInfoSync().miniProgram;
      if (envId !== 'cloud1-d8gcq5ag39d847723' || config.appId !== 'wxfb4db1615ac15531' ||
          !['develop', 'trial'].includes(config.envVersion)) {
        throw new Error('仅允许目标小程序的开发／体验版本检查。');
      }
      if (this.data.accountLabel !== '本人账号 f182f4') throw new Error('请使用主业主账号 f182f4。');
      const saved = wx.getStorageSync(key);
      if (saved) {
        this.setData({ validApprovalStarted: true, validApprovalReport: saved.report || '',
          validApprovalSummary: '本机已开始过本轮检查，不自动重试；请复制报告或联系开发协作者。' });
        return;
      }
      validApprovalProbe.validate(number);
      // 在任何网络请求前持久化标记；结果不确定时也禁止本机再发送一次。
      wx.setStorageSync(key, { started: true });
      this.setData({ busy: true, validApprovalStarted: true, error: '',
        validApprovalSummary: '检查中，请勿批准申请或切换账号。' });
      const report = await validApprovalProbe.run(this.call.bind(this), number);
      const serialized = JSON.stringify({ env: envId, ...report }, null, 2);
      this.setData({ validApprovalReport: serialized, validApprovalSummary: report.complete ?
        '批准请求被明确拒绝；请复制报告，仍须管理端核对申请和编号未消费。' : report.stoppedReason });
      wx.setStorageSync(key, { started: true, report: serialized });
    } catch (_) {
      this.setData({ validApprovalSummary: '本轮编号、环境或窗口未通过检查，或检查未完成；未自动重试。' });
    } finally {
      this.setData({ busy: false, validApprovalNumber: '',
        approvalWindowOpen: Date.now() < Date.parse(approvalProof.checkBefore) });
    }
  },
  copyValidApproval() {
    if (this.data.validApprovalReport) wx.setClipboardData({ data: this.data.validApprovalReport });
  },
  async checkConcurrentApproval() {
    if (this.data.busy || this.data.concurrentApprovalStarted || !this.data.identified ||
        !this.data.transactionReady || this.data.isAdmin) return;
    const number = typeof this.data.concurrentApprovalNumber === 'string' ?
      this.data.concurrentApprovalNumber.trim() : '';
    const key = 'yf-concurrent-approval-' + concurrentApprovalProof.evidenceId;
    try {
      const config = wx.getAccountInfoSync().miniProgram;
      if (envId !== 'cloud1-d8gcq5ag39d847723' || config.appId !== 'wxfb4db1615ac15531' ||
          !['develop', 'trial'].includes(config.envVersion)) throw new Error('仅允许目标小程序的开发／体验版本检查。');
      if (this.data.accountLabel !== '本人账号 64193d') throw new Error('请使用管家账号 64193d。');
      const saved = wx.getStorageSync(key);
      if (saved) {
        this.setData({ concurrentApprovalStarted: true, concurrentApprovalReport: saved.report || '',
          concurrentApprovalSummary: '本机已开始过本轮检查，不自动重试；请复制已有报告或联系开发协作者。' });
        return;
      }
      concurrentApprovalProbe.validate(number);
      this.setData({ busy: true, concurrentApprovalStarted: true, error: '',
        concurrentApprovalSummary: '并发检查中，请勿切换账号或操作成员。' });
      const storage = { get: (k) => wx.getStorageSync(k), set: (k, v) => wx.setStorageSync(k, v) };
      const report = await concurrentApprovalProbe.run(this.call.bind(this), number, storage);
      const serialized = JSON.stringify({ env: envId, ...report }, null, 2);
      this.setData({ concurrentApprovalReport: serialized,
        concurrentApprovalSummary: report.complete ?
          '并发检查完成；请复制报告，最终须由管理端基线比对确认。' : report.stoppedReason });
      wx.setStorageSync(key, { started: true, report: serialized });
    } catch (_) {
      this.setData({ concurrentApprovalSummary: '本轮编号、环境或窗口未通过检查，或检查未完成；未自动重试。' });
    } finally {
      this.setData({ busy: false, concurrentApprovalNumber: '',
        concurrentApprovalWindowOpen: concurrentApprovalProof.enabled === true &&
          Date.now() < Date.parse(concurrentApprovalProof.checkBefore || '') });
    }
  },
  copyConcurrentApproval() {
    if (this.data.concurrentApprovalReport) wx.setClipboardData({ data: this.data.concurrentApprovalReport });
  },
  async checkPrimaryOwnerConcurrency() {
    if (this.data.busy || this.data.primaryOwnerConcurrencyStarted || !this.data.identified ||
        !this.data.transactionReady || this.data.isAdmin) return;
    const numberA = typeof this.data.primaryOwnerConcurrencyNumberA === 'string' ?
      this.data.primaryOwnerConcurrencyNumberA.trim() : '';
    const numberB = typeof this.data.primaryOwnerConcurrencyNumberB === 'string' ?
      this.data.primaryOwnerConcurrencyNumberB.trim() : '';
    const key = 'yf-primary-owner-concurrency-' + primaryOwnerConcurrencyProof.evidenceId;
    try {
      const gate = this.refreshEnvGate();
      if (!gate.allowed) throw new Error(gate.reason);
      if (this.data.accountLabel !== '本人账号 64193d') throw new Error('请使用管家账号 64193d。');
      const saved = wx.getStorageSync(key);
      if (saved) {
        this.setData({ primaryOwnerConcurrencyStarted: true, primaryOwnerConcurrencyReport: saved.report || '',
          primaryOwnerConcurrencySummary: '本机已开始过本轮检查，不自动重试；请复制已有报告或联系开发协作者。' });
        return;
      }
      primaryOwnerConcurrencyProbe.validate(numberA, numberB);
      this.setData({ busy: true, primaryOwnerConcurrencyStarted: true, error: '',
        primaryOwnerConcurrencySummary: '并发唯一性检查中，请勿切换账号或操作成员。' });
      const storage = { get: (k) => wx.getStorageSync(k), set: (k, v) => wx.setStorageSync(k, v) };
      const report = await primaryOwnerConcurrencyProbe.run(this.call.bind(this), numberA, numberB, storage);
      const serialized = JSON.stringify({ env: envId, ...report }, null, 2);
      this.setData({ primaryOwnerConcurrencyReport: serialized,
        primaryOwnerConcurrencySummary: report.complete ?
          '并发唯一性检查完成；请复制报告，最终须由管理端基线比对确认。' : report.stoppedReason });
      wx.setStorageSync(key, { started: true, report: serialized });
    } catch (_) {
      this.setData({ primaryOwnerConcurrencySummary: '本轮编号、环境或窗口未通过检查，或检查未完成；未自动重试。' });
    } finally {
      this.setData({ busy: false, primaryOwnerConcurrencyNumberA: '', primaryOwnerConcurrencyNumberB: '',
        primaryOwnerConcurrencyWindowOpen: primaryOwnerConcurrencyProof.enabled === true &&
          Date.now() < Date.parse(primaryOwnerConcurrencyProof.checkBefore || '') });
    }
  },
  copyPrimaryOwnerConcurrency() {
    if (this.data.primaryOwnerConcurrencyReport) wx.setClipboardData({ data: this.data.primaryOwnerConcurrencyReport });
  },
  async run(action, input, done, failed) {
    if (this.data.busy) return;
    const epoch = this.pilotEpoch;
    const current = () => !this.data.pilotMode || (!this.abandoned && epoch === this.pilotEpoch);
    this.setData({ busy: true, error: '', message: '' });
    try { const result = await this.call(action, input); if (current()) await done.call(this, result); }
    catch (error) {
      if (current()) {
        this.setData({ error: error.message || '云端请求失败，请稍后重试。' });
        if (failed) await failed.call(this, error);
      }
    }
    finally { if (current()) this.setData({ busy: false }); }
  },
  identify() {
    return this.run('identify', {}, async function (result) {
      if (this.data.pilotMode) {
        this.applyPilotIdentity(result);
        await this.loadProjects();
        return;
      }
      if (!result || typeof result.userId !== 'string' || !result.userId) {
        throw new Error('云端身份返回内容异常，未建立可信身份。');
      }
      const changed = !this.mvpTrusted || this.mvpTrusted.userId !== result.userId;
      // 重新识别属于新世代：旧账号的在途回调一律失效。
      this.selectionEpoch = (this.selectionEpoch || 0) + 1;
      this.mvpTrusted = { userId: result.userId, envId };
      if (changed) { this.mvpReadSent = false; this.mvpReadEpoch = undefined; }
      this.setData({ identified: true, isAdmin: result.isAdmin,
        bindingNumber: '', bindingExpiresAt: '',
        accountLabel: `本人账号 ${result.userId.slice(-6)}`, message: '已由云端识别当前微信账号。',
        ...(changed ? { mvpReadStarted: false, mvpReadSummary: '' } : {}) });
      await this.loadProjects();
    });
  },
  checkTransaction() {
    return this.run('checkTransaction', {}, function (result) {
      this.setData({ transactionReady: result.transactionReady === true,
        message: result.transactionReady === true ?
          '目标云端只读事务检查通过；尚未写入账号或项目记录。' : '事务检查未通过。' });
    });
  },
  requestNumber() {
    return this.run('requestBindingNumber', {}, function (result) {
      this.setData({ bindingNumber: result.bindingNumber, bindingExpiresAt: result.expiresAt,
        message: '请由本人核对并确认此编号。编号本身不能授予负责人权限。' });
    });
  },
  async loadProjects() {
    this.selectionEpoch = (this.selectionEpoch || 0) + 1;
    const epoch = this.pilotEpoch;
    const sequence = this.selectionEpoch;
    if (this.data.pilotMode) this.setData({ projects: [], pilotListStatus: 'loading', pilotCreationStatus: '', pilotStages: [], selectedProject: null, error: '',
      members: [], invitations: [], isManager: false, pilotCanAssignManager: false });
    try {
      const result = await this.call('listMyProjects');
      const projects = result.projects.map(item => ({ ...item, roleText: item.roles.join('、') }));
      if (this.data.pilotMode) {
        if (sequence !== this.selectionEpoch) return;
        this.applyPilotIdentity(result);
        this.setData({ projects, pilotListStatus: 'ready', pilotCreationStatus: result.creationStatus || '', error: '' });
        const selected = projects.find(item => item.id === this.pilotProjectId);
        if (selected) await this.loadProject(selected);
        return;
      }
      this.setData({ projects });
      if (this.data.selectedProject) {
        const selected = result.projects.find(item => item.id === this.data.selectedProject.id);
        if (selected) await this.loadProject(selected);
        else this.setData({ selectedProject: null, members: [], invitations: [], isManager: false });
      }
      this.refreshMvpVisibility();
    } catch (error) {
      if (!this.data.pilotMode) this.setData({ error: error.message || '项目列表读取失败。' });
      else if (!this.abandoned && epoch === this.pilotEpoch && sequence === this.selectionEpoch) {
        if (error.businessCode === 'ENTRY_DISABLED') {
          this.setData({ pilotListStatus: 'idle', testEntryAllowed: false, testEntryMessage: error.message });
        } else this.setData({ pilotListStatus: error.businessCode === 'IDENTITY_UNAVAILABLE' ? 'idle' : 'error' });
      }
    }
  },
  selectProject(event) {
    const project = this.data.projects.find(item => item.id === event.currentTarget.dataset.id);
    if (project) {
      this.selectionEpoch = (this.selectionEpoch || 0) + 1;
      return this.loadProject(project);
    }
  },
  async loadProject(project) {
    this.selectionEpoch = (this.selectionEpoch || 0) + 1;
    const epoch = this.pilotEpoch;
    const sequence = this.selectionEpoch;
    if (this.data.pilotMode) {
      this.pilotProjectId = project.id;
      this.setData({ selectedProject: null, members: [], invitations: [], isManager: false, pilotCanAssignManager: false, pilotStages: [] });
    }
    try {
      const result = await this.call('getMembers', { projectId: project.id });
      if (this.data.pilotMode) {
        if (sequence !== this.selectionEpoch) return;
        project = result.project;
      }
      const status = result.project?.status || project.status;
      const isManager = !this.data.singleDemolition && status !== 'completed' && project.roles.includes('管家');
      const changed = !this.data.selectedProject || this.data.selectedProject.id !== project.id;
      this.setData({ selectedProject: { ...project, status, roleText: project.roles.join('、'), tradeText: project.trades?.join('、') || '' },
        pilotCanAssignManager: result.canAssignManager === true,
        ...(this.data.pilotMode ? { pilotStages: (Array.isArray(result.stages) ? result.stages : []).filter(row =>
          pilot.stageProof(project.id, row?.name).enabled && Object.hasOwn(stageLabels, row.status) &&
          Number.isSafeInteger(row.version) && row.version >= 0).map(row => ({ ...row, label: stageLabels[row.status] })) } : {}),
        ...(changed ? { issuedCode: '', applicantNumber: '' } : {}),
        members: result.members.map(item => ({ ...item, roleText: item.roles.join('、'),
          tradeText: item.trades.join('、'), removable: isManager &&
          !item.roles.some(role => ['负责人', '管家', '主业主'].includes(role)) })),
        isManager, invitations: [] });
      if (isManager) {
        const pending = await this.call('listInvitations', { projectId: project.id });
        if (this.data.pilotMode && sequence !== this.selectionEpoch) return;
        this.setData({ invitations: this.data.pilotMode ? pending.invitations.map(item => ({
          ...item, tradeText: item.trades.join('、')
        })) : pending.invitations });
      }
      if (!this.data.pilotMode) this.refreshMvpVisibility();
    } catch (error) {
      if (!this.data.pilotMode || (!this.abandoned && epoch === this.pilotEpoch && sequence === this.selectionEpoch)) {
        if (this.data.pilotMode && error.businessCode === 'NO_ACCESS') {
          this.setData({ projects: this.data.projects.filter(item => item.id !== project.id),
            pilotListStatus: 'error', selectedProject: null, members: [], invitations: [], pilotStages: [],
            isManager: false, pilotCanAssignManager: false });
        }
        this.setData({ error: error.message || '项目成员读取失败。' });
      }
    }
  },
  createProject() {
    if (this.data.pilotMode && (this.data.pilotListStatus !== 'ready' || this.data.pilotCreationStatus !== 'available' ||
        !this.data.identified || !this.data.isAdmin || this.data.projects.length)) return;
    const field = this.data.pilotMode ? 'pilotName' : 'projectName';
    const name = this.data[field].trim();
    if (!name || this.data.busy) return;
    return this.run('createProject', { name }, async function (result) {
      if (this.data.pilotMode) this.pilotProjectId = result.projectId;
      this.setData({ [field]: '', message: this.data.pilotMode ? '已核实试点项目，请核对完整编号。' : '虚构测试项目已创建，请从上方列表进入。' });
      await this.loadProjects();
    });
  },
  openPilotSchedule() {
    const project = this.data.selectedProject;
    if (this.abandoned || !this.data.pilotMode || !pilot.scheduleEnabled || !project || this.data.pilotListStatus !== 'ready') return;
    wx.navigateTo({ url: '/pages/schedule/schedule?mode=pilot&projectId=' + encodeURIComponent(project.id) });
  },
  openPilotStage(event) {
    const name = event.currentTarget.dataset.stage;
    const project = this.data.selectedProject;
    if (!this.data.pilotMode || !project || !this.data.pilotStages.some(row => row.name === name) ||
      !pilot.stageProof(project.id, name).enabled) return;
    wx.navigateTo({ url: '/pages/stage-acceptance/stage-acceptance?mode=pilot&projectId=' + encodeURIComponent(project.id) +
      '&stage=' + encodeURIComponent(name) });
  },
  assignManager() {
    const project = this.data.selectedProject;
    if (!project) return;
    return this.run('assignManager', { projectId: project.id, bindingNumber: this.data.managerNumber.trim() },
      async function () {
        this.setData({ managerNumber: '', message: this.data.pilotMode ? '管家已加入此试点项目。' : '管家已加入此虚构项目。' });
        await this.loadProject(project);
      });
  },
  createInvitation() {
    const project = this.data.selectedProject;
    if (!project) return;
    const role = this.data.roleOptions[this.data.roleIndex];
    const trades = role === '师傅' ? [this.data.tradeOptions[this.data.tradeIndex]] : [];
    return this.run('createInvitation', { projectId: project.id, role, trades }, function (result) {
      this.setData({ issuedCode: result.invitationCode,
        message: '邀请码只显示这一次。请管家核对对方微信身份后再批准加入。' });
    });
  },
  applyInvitation() {
    return this.run('applyInvitation', { invitationCode: this.data.invitationCode.trim() }, function () {
      this.setData({ invitationCode: '', message: '申请已提交，等待管家核对身份。此时尚无项目访问权。' });
    });
  },
  approveInvitation(event) {
    const project = this.data.selectedProject;
    if (!project) return;
    return this.run('approveInvitation', { projectId: project.id,
      invitationId: event.currentTarget.dataset.id,
      applicantNumber: this.data.applicantNumber.trim() }, async function () {
      this.setData({ applicantNumber: '', message: '身份编号核对通过，已批准加入。' });
      await this.loadProject(project);
    }, async function (error) {
      if (this.data.pilotMode && error.businessCode === 'CODE_INVALID' && this.data.selectedProject?.id === project.id) {
        await this.loadProject(project);
      }
    });
  },
  removeMember(event) {
    const project = this.data.selectedProject;
    if (!project) return;
    const epoch = this.pilotEpoch;
    const sequence = this.selectionEpoch;
    wx.showModal({ title: this.data.pilotMode ? '确认移出试点成员？' : '确认移出测试成员？',
      content: this.data.pilotMode ? '移出后对方立即失去试点项目访问权，历史授权记录保留。' : '移出后对方立即失去此虚构项目访问权，历史授权记录保留。',
      success: result => {
        if (!result.confirm) return;
        if (this.data.pilotMode && (epoch !== this.pilotEpoch || sequence !== this.selectionEpoch)) return;
        this.run('removeMember', { projectId: project.id, userId: event.currentTarget.dataset.id },
          async function () { this.setData({ message: '成员已移出。' }); await this.loadProject(project); });
      } });
  }
});
