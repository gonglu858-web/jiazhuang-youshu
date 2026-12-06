const { call, s } = require('../client');

Page({
  data: { s, role: '', busy: false, error: '', reported: false, loaded: false, tasks: [], version: 0 },
  async run(work) {
    if (this.gone || this.data.busy || this.data.error) return;
    this.setData({ busy: true });
    try { await work(); }
    catch { if (!this.gone) this.setData({ error: '本次操作未能核实，请停止并反馈。' }); }
    finally { if (!this.gone) this.setData({ busy: false }); }
  },
  enter() {
    if (this.data.role) return;
    return this.run(async () => {
      const { role } = await call('context');
      if (!['主业主', '管家'].includes(role)) throw Error();
      if (!this.gone) this.setData({ role });
    });
  },
  report() {
    if (this.data.role !== '主业主' || this.data.reported) return;
    return this.run(async () => {
      const result = await call('report');
      if (result.version !== 1 || !result.issueId) throw Error();
      if (!this.gone) this.setData({ reported: true, target: result.issueId });
    });
  },
  async readTasks(version) {
    const res = await call(this.data.role === '管家' ? 'managerTasks' : 'ownerTasks');
    if (res.version !== version || !Array.isArray(res.tasks) || !res.target ||
        (this.data.target && res.target !== this.data.target)) throw Error();
    if (!this.gone) this.setData({ loaded: true, tasks: res.tasks, target: res.target, version });
  },
  list() {
    if (!this.data.role || this.data.loaded || (this.data.role === '主业主' && !this.data.reported)) return;
    return this.run(() => this.readTasks(this.data.role === '管家' ? 1 : 2));
  },
  refreshAfterObjection() {
    if (this.data.role !== '管家' || this.data.version !== 2) return;
    return this.run(() => this.readTasks(3));
  },
  open(event) {
    const { version, target, tasks, error, busy } = this.data;
    const id = event.currentTarget.dataset.id;
    if (error || busy || this.gone || this.navigated || this.openedVersion === version ||
        version === 4 || target !== id || !tasks.some(row => row.id === id)) return;
    this.openedVersion = version;
    this.navigated = true;
    this.setData({ opened: true });
    wx.navigateTo({ url: '/pages/detail?id=' + encodeURIComponent(id) + '&version=' + version,
      events: { saved: () => { this.saved = true; },
        stopped: () => this.setData({ error: '详情暂未核实，请停止并反馈。' }) },
      fail: () => this.setData({ error: '详情未打开，请停止并反馈。' }) });
  },
  onShow() {
    if (!this.navigated || this.data.error) return;
    this.navigated = false;
    if (!this.saved) {
      this.setData({ error: '本次详情未完成保存，请停止并反馈。' });
      return;
    }
    this.saved = false;
    this.setData({ opened: false });
    return this.run(() => this.readTasks(this.data.version + 1));
  },
  onUnload() { this.gone = true; }
});
