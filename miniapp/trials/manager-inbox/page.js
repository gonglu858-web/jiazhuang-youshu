const { checkEnvGate, TARGET_ENV } = require('../utils/env-gate');
const { validateSuccess } = require('../utils/issue-client');
const projectId = 'p_00000000000000000000000000000007';
const functionName = 'cManagerInboxRead1127';

async function read(action) {
  if (!checkEnvGate(TARGET_ENV, wx).allowed) throw new Error('当前预览环境不符。');
  const { result } = await wx.cloud.callFunction({
    name: functionName, config: { env: TARGET_ENV }, data: { request: { projectId, action } }
  });
  if (result?.ok !== true || !validateSuccess(action, result, { projectId })) {
    throw new Error(result?.ok === false ? result.message : '只读响应无法核实。');
  }
  return result;
}

Page({
  data: { entering: false, canViewManagerTasks: false, managerOpen: false,
    managerBusy: false, managerLoaded: false, managerTasks: [], error: '', projectName: '' },
  onLoad() { this.stopped = false; },
  openManagerDetail() {}, // 共享行模板的点击事件；本次只看列表。
  onHide() { this.stop('已离开本页，本次核对结束。'); },
  onUnload() { this.stopped = true; },
  stop(message) {
    this.stopped = true;
    this.actor = null;
    this.setData({ entering: true, canViewManagerTasks: false, managerBusy: false,
      managerTasks: [], projectName: '', error: message });
  },
  async enterProject() {
    if (this.stopped || this.data.entering) return;
    this.setData({ entering: true });
    try {
      const ctx = await read('getIssueContext');
      if (this.stopped) return;
      if (ctx.canViewManagerTasks !== true || ctx.actions.review !== true ||
          ctx.writable.allowed !== false) throw new Error('管家只读资格未核准。');
      this.actor = ctx.actorUserId;
      this.setData({ projectName: ctx.project.name, canViewManagerTasks: true });
    } catch (error) {
      if (!this.stopped) this.stop(error.message || '未能核准项目。');
    }
  },
  async openManagerTasks() {
    if (this.stopped || !this.data.canViewManagerTasks || this.data.managerOpen) return;
    this.setData({ managerOpen: true, managerBusy: true });
    try {
      const body = await read('listMyIssueFollowups');
      if (this.stopped) return;
      if (this.actor !== body.actorUserId) throw new Error('管家身份已变化。');
      this.setData({ managerTasks: body.tasks, managerBusy: false, managerLoaded: true,
        hasMore: body.nextBeforeId !== null });
    } catch (error) {
      if (!this.stopped) this.stop(error.message || '待办读取失败。');
    }
  }
});
