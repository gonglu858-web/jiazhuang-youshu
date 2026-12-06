const { call, s } = require('../client');

Page({
  data: { role: '', busy: false, error: '', loaded: false, tasks: [], reported: false, s },
  async run(work) {
    if (this.data.busy || this.data.error || this.gone) return;
    this.setData({ busy: true });
    try { await work(); }
    catch { if (!this.gone) this.setData({ error: '本次操作未能核实，请停止并反馈。' }); }
    finally { if (!this.gone) this.setData({ busy: false }); }
  },
  enter() {
    if (this.data.role) return;
    return this.run(async () => {
      const { role } = await call('context');
      if (!['管家', '师傅'].includes(role)) throw new Error();
      if (!this.gone) this.setData({ role });
    });
  },
  report() {
    if (this.data.role !== '师傅' || this.data.reported) return;
    return this.run(async () => {
      const result = await call('report');
      if (result.version !== 1 || !result.issueId) throw new Error();
      if (!this.gone) this.setData({ reported: true });
    });
  },
  async readTasks() {
    const { tasks, target } = await call(this.data.role === '管家' ? 'managerTasks' : 'workerTasks');
    if (!Array.isArray(tasks) || !target) throw new Error();
    if (!this.gone) this.setData({ tasks, target, loaded: true });
  },
  list() {
    if (!this.data.role || this.data.loaded) return;
    return this.run(() => this.readTasks());
  },
  open(event) {
    const id = event.currentTarget.dataset.id;
    if (this.data.error || this.data.busy || this.navigated || id !== this.data.target ||
        !this.data.tasks.some(row => row.id === id)) return;
    this.navigated = true;
    wx.navigateTo({ url: '/pages/detail?id=' + encodeURIComponent(id),
      events: { saved: () => { this.reloadAfterSave = true; },
        stopped: () => this.setData({ error: '本次核对已停止，请反馈现场结果。' }) },
      fail: () => this.setData({ error: '详情未打开，请停止并反馈。' }) });
  },
  onShow() {
    if (!this.navigated || this.data.error) return;
    this.navigated = false;
    if (this.reloadAfterSave && this.data.role === '管家') {
      this.reloadAfterSave = false;
      return this.run(() => this.readTasks());
    }
  },
  onUnload() { this.gone = true; }
});
