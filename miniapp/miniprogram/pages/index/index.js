const { envId, healthFunction } = require('../../config/cloud');
const store = require('../../utils/store');
const business = require('../../utils/business');
const { day } = require('../../utils/date');
const { fail, go } = require('../../utils/ui');
const { checkEnvGate } = require('../../utils/env-gate');
const session = require('../../utils/schedule-session');
const siteClient = require('../../utils/site-record-client');
const issueClient = require('../../utils/issue-client');
const { configuredTrials } = require('../../utils/stage-trial');
const materialLocal = require('../../utils/material-local');
const extraLocal = require('../../utils/extra-local');
const ownerHome = require('../../utils/primary-owner-home');
const pilot = require('../../utils/pilot-admission');

function closedStagePreview() {
  return issueClient.cleaningPreviewOnly === true ? '保洁' :
    issueClient.installationPreviewOnly === true ? '安装与收口' : issueClient.groutingPreviewOnly === true ? '美缝' : '';
}

// 本模块入口只做本地门槛判断；模块缺失或异常一律视为未启用，零云请求。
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

Page({
  data: {
    checking: false,
    connectionState: 'idle',
    connectionMessage: '尚未测试云连接',
    serverTime: '',
    accounts: [],
    projects: [],
    error: '',
    testEntryAllowed: false,
    testEntryMessage: '',
    business: { allowed: false, reason: '' },
    businessProjects: [],
    businessUser: '',
    businessLoading: false,
    businessError: '',
    siteRecord: { allowed: false, reason: '' },
    siteRecordProjects: [],
    issueEntry: { allowed: false, reason: '' },
    issueProjects: [],
    ownerTodoGroups: [],
    ownerTodoLoading: false,
    pilotAllowed: false, pilotProjects: [], pilotError: ''
  },
  onShow() {
    // 真正回到首页：解除上一次导航的交接占用，之后可再次查看。
    this.reportNavPending = false;
    this.ownerTodoHidden = false;
    this.refreshIssueEntry();
    if (this.data.stageTrialLabel || this.data.stagePreviewClosed) return;
    const ownerRead = this.refreshOwnerHome();
    if (this.data.originalTrialPreview) return;
    this.refreshEnvGate();
    this.refreshProjects();
    this.refreshBusinessEntry();
    this.refreshSiteRecordEntry();
    const pilotRead = this.refreshPilotProjects();
    if (pilotRead) return Promise.all([ownerRead, pilotRead]);
    return ownerRead;
  },
  onHide() {
    this.ownerTodoHidden = true;
    this.ownerTodoSeq = (this.ownerTodoSeq || 0) + 1;
    this.pilotSeq = (this.pilotSeq || 0) + 1;
  },
  onUnload() { this.onHide(); },
  refreshPilotProjects() {
    const seq = this.pilotSeq = (this.pilotSeq || 0) + 1;
    const allowed = pilot.allowed();
    this.setData({ pilotAllowed: allowed, pilotProjects: [], pilotError: '' });
    if (!allowed) return;
    return pilot.call('listMyProjects').then(result => {
      if (seq === this.pilotSeq) this.setData({ pilotProjects: result.projects.map(row => ({
        ...row, roleText: row.roles.join('、'), tradeText: row.trades.join('、')
      })) });
    }).catch(error => {
      if (seq === this.pilotSeq && error.businessCode !== 'IDENTITY_UNAVAILABLE') this.setData({ pilotError: error.message });
    });
  },
  openPilot(event) {
    if (!this.data.pilotAllowed || !pilot.allowed() || this.ownerTodoHidden) return;
    const id = event.currentTarget.dataset.id;
    if (id && !this.data.pilotProjects.some(row => row.id === id)) return;
    go('/pages/access/access?mode=pilot' + (id ? '&projectId=' + encodeURIComponent(id) : ''));
  },
  async refreshOwnerHome() {
    if (this.ownerTodoHidden) return;
    const seq = this.ownerTodoSeq = (this.ownerTodoSeq || 0) + 1;
    const active = ownerHome.scope(issueEntryState());
    const prior = active?.key === this.ownerTodoScope ? this.ownerTodoBuckets || [] : [];
    this.ownerTodoScope = active?.key;
    this.setData({ ownerTodoGroups: [], ownerTodoLoading: !!active });
    if (!active) { this.ownerTodoBuckets = []; return; }
    const current = () => this.ownerTodoSeq === seq && ownerHome.scope(issueEntryState())?.key === active.key;
    const next = await Promise.all(active.ids.flatMap(projectId => ownerHome.groups.map(({ kind }) =>
      ownerHome.read(projectId, kind, { previous: prior.find(bucket => bucket.projectId === projectId && bucket.kind === kind), current }))));
    if (!current()) return;
    this.ownerTodoBuckets = next;
    this.setData({ ownerTodoGroups: ownerHome.summarize(next), ownerTodoLoading: false });
  },
  async moreOwnerIssues(event) {
    const kind = event?.currentTarget.dataset.kind || 'rectification';
    const scope = ownerHome.scope(issueEntryState());
    if (!scope || this.ownerTodoHidden || this.data.ownerTodoLoading || scope.key !== this.ownerTodoScope ||
        !this.data.ownerTodoGroups.find(g => g.kind === kind)?.more) return;
    const seq = ++this.ownerTodoSeq;
    const current = () => this.ownerTodoSeq === seq && ownerHome.scope(issueEntryState())?.key === scope.key;
    this.setData({ ownerTodoLoading: true });
    const next = await Promise.all(this.ownerTodoBuckets.map(bucket => bucket.kind === kind && bucket.eligible && bucket.nextBeforeId
      ? ownerHome.read(bucket.projectId, bucket.kind, { previous: bucket, more: true, current }) : bucket));
    if (!current()) return;
    this.ownerTodoBuckets = next;
    this.setData({ ownerTodoGroups: ownerHome.summarize(next), ownerTodoLoading: false });
  },
  openOwnerTodo(event) {
    const { kind, projectId, id } = event.currentTarget.dataset;
    if (this.ownerTodoHidden || this.data.ownerTodoLoading || ownerHome.scope(issueEntryState())?.key !== this.ownerTodoScope) return;
    const task = this.data.ownerTodoGroups.find(group => group.kind === kind)?.rows.find(row => row.projectId === projectId && row.id === id);
    if (task) go(ownerHome.route(kind, task));
  },
  // 问题登记与检查确认 MVP：默认关闭时零请求；启用仅由测试注入合成配置。
  refreshIssueEntry() {
    const state = issueEntryState();
    if (!state || !state.allowed) {
      this.setData({ issueEntry: { allowed: false, reason: (state && state.reason) || '问题登记与检查入口未启用。' },
        originalTrialPreview: false, sameIssuePhotos: false, stageTrialLabel: '', issueProjects: [],
        stagePreviewClosed: closedStagePreview() });
      return;
    }
    const ids = (state.cfg && Array.isArray(state.cfg.allowedProjectIds)) ? state.cfg.allowedProjectIds : [];
    const [trial] = configuredTrials(state.cfg);
    this.setData({ issueEntry: { allowed: true, reason: '' },
      originalTrialPreview: state.cfg.originalReportTrial === true || state.cfg.sameIssuePhotos === true,
      sameIssuePhotos: state.cfg.sameIssuePhotos === true,
      stageTrialLabel: trial?.label || '',
      stagePreviewClosed: trial ? '' : closedStagePreview(),
      issueProjects: ids.map(id => ({ id, name: trial ? `虚构测试·${trial.label}三机验收01` : `虚构测试项目 · ${id.slice(-6)}` })) });
  },
  openIssueProject(event) {
    const state = issueEntryState();
    if (!state.allowed || !state.cfg.allowedProjectIds.includes(event.currentTarget.dataset.id)) {
      this.setData({ error: '问题登记与检查试点入口不可用，请返回重新进入。' });
      return;
    }
    go(`/pages/issues/index?projectId=${event.currentTarget.dataset.id}`);
  },
  openMaterialTasks(event) {
    const { projectId, id } = event.currentTarget.dataset;
    if (!materialLocal.tasks(store.read()).some(row => row.id === id && row.projectId === projectId)) return;
    go('/pages/materials/index?tasks=1&projectId=' + encodeURIComponent(projectId) +
      '&batchId=' + encodeURIComponent(id));
  },
  openExtraTasks(event) {
    const { projectId, id, mode } = event.currentTarget.dataset;
    if (mode === 'cloud') {
      const entry = issueEntryState();
      if (!entry.allowed || entry.cfg.originalReportTrial || entry.cfg.sameIssuePhotos ||
          !entry.cfg.allowedProjectIds.includes(projectId) ||
          !this.data.businessProjects.some(row => row.id === projectId && row.canViewExtras)) return;
    } else if (!extraLocal.todo(store.read()).some(row => row.id === id && row.projectId === projectId)) return;
    go('/pages/extras/index?tasks=1&projectId=' + encodeURIComponent(projectId) +
      (mode === 'cloud' ? '&mode=cloud' : '&id=' + encodeURIComponent(id)));
  },
  // 现场记录试点入口：只做本地门槛判断，不发起业务请求；默认关闭时零请求。
  // 与上方施工安排试点、本机示例入口互不串用，不改变旧身份/施工语义。
  refreshSiteRecordEntry() {
    let state;
    try { state = siteClient.entryState(); }
    catch (error) { state = { allowed: false, reason: '现场记录入口不可用。' }; }
    if (!state || !state.allowed) {
      this.setData({ siteRecord: { allowed: false, reason: (state && state.reason) || '现场记录入口不可用。' },
        siteRecordProjects: [] });
      return;
    }
    const ids = (state.cfg && Array.isArray(state.cfg.allowedProjectIds)) ? state.cfg.allowedProjectIds : [];
    this.setData({ siteRecord: { allowed: true, reason: '' },
      siteRecordProjects: ids.map(id => ({ id, name: `虚构测试项目 · ${id.slice(-6)}` })) });
  },
  openSiteRecordProject(event) {
    const state = siteClient.entryState();
    if (!state.allowed || !state.cfg.allowedProjectIds.includes(event.currentTarget.dataset.id)) {
      this.setData({ error: '现场记录试点入口不可用，请返回重新进入。' });
      return;
    }
    go(`/pages/project/project?id=${event.currentTarget.dataset.id}&mode=site`);
  },
  // 管家当日工种上报：与现场记录共用同一套允许项目与入口判断，默认关闭时零请求。
  // 按钮单独捕获点击，不冒泡到父卡片的现场记录导航；本页只做门槛判断，由项目页发一次只读请求。
  // 导航交接期间只保留一次跳转：连点不重复进入；导航失败解除占用可重试；回到首页后可再次查看。
  openTodayReport(event) {
    if (this.reportNavPending === true) return;
    const state = siteClient.entryState();
    if (!state.allowed || !state.cfg.allowedProjectIds.includes(event.currentTarget.dataset.id)) {
      this.setData({ error: '今日工种上报入口不可用，请返回重新进入。' });
      return;
    }
    this.reportNavPending = true;
    wx.navigateTo({
      url: `/pages/project/project?id=${event.currentTarget.dataset.id}&mode=report`,
      fail: () => {
        this.reportNavPending = false;
        this.setData({ error: '无法打开今日工种上报，请稍后重试。' });
      }
    });
  },
  // 试点入口只做本地门槛判断，不发起任何业务请求；默认关闭时零请求。
  refreshBusinessEntry() {
    const state = session.entryState();
    this.setData({ business: state });
    if (!state.allowed) {
      session.clear();
      this.setData({ businessProjects: [], businessUser: '', businessError: state.reason || '' });
    }
  },
  async enterBusiness() {
    if (this.data.businessLoading) return;
    const state = session.entryState();
    if (!state.allowed) {
      this.setData({ businessError: state.reason, businessProjects: [] });
      return;
    }
    this.setData({ businessLoading: true, businessError: '' });
    try {
      const info = await session.enter();
      this.setData({
        businessProjects: info.projects.map(item => ({ id: item.id, name: item.name, status: item.status, roles: (item.roles || []).join('、'),
          canViewExtras: info.isAdmin || (item.roles || []).some(role => ['负责人', '管家', '主业主'].includes(role)) })),
        businessUser: info.isAdmin ? '负责人' : ''
      });
      if (!info.projects.length) this.setData({ businessError: '当前微信账号在试点允许项目中没有成员身份。' });
    } catch (error) {
      session.clear();
      this.setData({ businessProjects: [], businessUser: '', businessError: error.message || '身份核对失败，请重新进入。' });
    } finally {
      this.setData({ businessLoading: false });
    }
  },
  openBusinessProject(event) {
    go(`/pages/project/project?id=${event.currentTarget.dataset.id}&mode=business`);
  },
  refreshEnvGate() {
    const gate = checkEnvGate(envId, wx);
    this.setData({ testEntryAllowed: gate.allowed, testEntryMessage: gate.reason });
    return gate;
  },
  refreshProjects() {
    try {
      const state = store.read();
      const today = day();
      const projects = state.projects.filter(item => business.canRead(state, item.id)).map(item => {
        const schedules = state.schedules.filter(plan => plan.projectId === item.id && business.activeOn(plan, today));
        const trades = [...new Set(schedules.map(plan => plan.trade))];
        const updated = trades.filter(trade => state.records.some(record => record.projectId === item.id && record.trade === trade && record.date === today && record.kind === 'worker')).length;
        const stageEntry = state.stageAcceptances?.length ? require('../../utils/stage-acceptance').entry(state, item.id) : null;
        const stageTask = stageEntry?.task || '';
        const masonryTask = stageEntry ? require('../../utils/stage-acceptance').entry(state, item.id, '砌墙')?.task || '' : '';
        const utilitiesTask = stageEntry ? require('../../utils/stage-acceptance').entry(state, item.id, '水电隐蔽工程')?.task || '' : '';
        const tilingTask = stageEntry ? require('../../utils/stage-acceptance').entry(state, item.id, '泥瓦铺贴')?.task || '' : '';
        const carpentryTask = stageEntry ? require('../../utils/stage-acceptance').entry(state, item.id, '木工施工')?.task || '' : '';
        const paintingTask = stageEntry ? require('../../utils/stage-acceptance').entry(state, item.id, '油漆施工')?.label || '' : '';
        const groutingTask = stageEntry ? require('../../utils/stage-acceptance').entry(state, item.id, '美缝')?.label || '' : '';
        const installationTask = stageEntry ? require('../../utils/stage-acceptance').entry(state, item.id, '安装与收口')?.label || '' : '';
        const cleaningTask = stageEntry ? require('../../utils/stage-acceptance').entry(state, item.id, '保洁')?.label || '' : '';
        const completionTask = require('../../utils/stage-acceptance').entry(state, item.id, '竣工验收与交付')?.label || '';
        const waterproofTask = stageEntry && require('../../utils/stage-acceptance').entry(state, item.id, '防水与闭水试验')?.task;
        return { ...item, stageTask, masonryTask, utilitiesTask, tilingTask, carpentryTask, paintingTask, groutingTask, installationTask, cleaningTask, completionTask, waterproofTask, activeCount: trades.length, updatedCount: updated, role: (business.membership(state, item.id) || { roles: ['负责人'] }).roles.join('、') };
      });
      this.setData({ accounts: state.accounts, account: business.account(state), accountIndex: state.accounts.findIndex(item => item.id === state.currentUserId), projects,
        materialTasks: materialLocal.tasks(state), extraTasks: extraLocal.todo(state), today, seedDate: state.seedDate, error: '' });
    } catch (error) { this.setData({ error: error.message, projects: [], materialTasks: [], extraTasks: [] }); }
  },
  switchAccount(event) {
    try { store.switchAccount(this.data.accounts[Number(event.detail.value)].id); this.refreshProjects(); } catch (error) { fail(error); }
  },
  openProject(event) { go(`/pages/project/project?id=${event.currentTarget.dataset.id}`); },
  openStageTask(event) {
    const stageName = event.currentTarget.dataset.stage || '拆改';
    const project = this.data.projects.find(row => row.id === event.currentTarget.dataset.id);
    const task = { '拆改': project?.stageTask, '砌墙': project?.masonryTask, '泥瓦铺贴': project?.tilingTask, '木工施工': project?.carpentryTask, '油漆施工': project?.paintingTask, '美缝': project?.groutingTask, '安装与收口': project?.installationTask, '保洁': project?.cleaningTask, '竣工验收与交付': project?.completionTask, '水电隐蔽工程': project?.utilitiesTask, '防水与闭水试验': project?.waterproofTask }[stageName];
    if (!task) return;
    const state = store.read();
    const entry = require('../../utils/stage-acceptance').entry(state, project.id, stageName);
    if (state.currentUserId !== this.data.account.id ||
        (['油漆施工', '美缝', '安装与收口', '保洁', '竣工验收与交付'].includes(stageName) ? entry?.label : entry?.task) !== task) {
      this.refreshProjects();
      return;
    }
    go('/pages/stage-acceptance/stage-acceptance?projectId=' + encodeURIComponent(project.id) + (stageName === '拆改' ? '' : '&stage=' + encodeURIComponent(stageName)));
  },
  openCloudAccess() {
    const gate = this.refreshEnvGate();
    if (!gate.allowed) {
      this.setData({ error: gate.reason || '测试入口不可用。' });
      return;
    }
    go('/pages/access/access');
  },
  openPermissionCheck() {
    const gate = this.refreshEnvGate();
    if (!gate.allowed) {
      this.setData({ error: gate.reason || '测试入口不可用。' });
      return;
    }
    go('/pages/permission-check/permission-check');
  },
  resetDemo() {
    wx.showModal({ title: '重置本地虚构示例？', content: '本机试填的安排和记录会恢复为初始示例，并以今天生成日期。不会操作云端。此前测试拍摄的本机文件不会在这里删除。', success: result => {
      if (!result.confirm) return;
      try { store.reset(); this.refreshProjects(); } catch (error) { fail(error); }
    } });
  },
  async checkConnection() {
    if (this.data.checking) return;
    const gate = checkEnvGate(envId, wx);
    if (!gate.allowed) {
      this.setData({
        connectionState: 'error',
        connectionMessage: gate.reason,
        serverTime: ''
      });
      return;
    }
    const app = getApp();
    if (!app.globalData.cloudReady) {
      this.setData({
        connectionState: 'error',
        connectionMessage: app.globalData.cloudError || '云开发尚未初始化，请重新打开小程序。',
        serverTime: ''
      });
      return;
    }
    this.setData({
      checking: true,
      connectionState: 'checking',
      connectionMessage: '正在连接云端…',
      serverTime: ''
    });
    let timeoutId;
    try {
      const response = await Promise.race([
        wx.cloud.callFunction({ name: healthFunction, config: { env: envId }, data: {} }),
        new Promise((resolve, reject) => {
          timeoutId = setTimeout(() => reject(new Error('连接超时，请检查网络后重试。')), 15000);
        })
      ]);
      const result = response && response.result;
      if (!result || result.ok !== true || result.service !== 'renovation-connection-check' ||
          result.version !== '1.0.0' || typeof result.serverTime !== 'string' ||
          !Number.isFinite(Date.parse(result.serverTime))) {
        throw new Error('云端返回内容不符合预期，请核对测试函数版本。');
      }
      this.setData({
        connectionState: 'success',
        connectionMessage: '云连接成功',
        serverTime: result.serverTime
      });
    } catch (error) {
      console.error('Cloud connection check failed', error);
      this.setData({
        connectionState: 'error',
        connectionMessage: error.message || error.errMsg || '连接失败，请检查网络后重试。',
        serverTime: ''
      });
    } finally {
      clearTimeout(timeoutId);
      this.setData({ checking: false });
    }
  }
});
