const {call} = require('../client');

Page({
  data: {tasks: [], version: 0, busy: false, opened: false, error: ''},
  list() {
    if (!this.data.version) return this.readTasks(3);
  },
  async readTasks(expectedVersion) {
    if (this.gone || this.data.busy || this.data.error) return;
    this.setData({busy:true});
    try {
      const {tasks,target,version} = await call('managerTasks');
      if (!Array.isArray(tasks) || version !== expectedVersion || !target ||
          (this.data.target && this.data.target !== target)) throw Error();
      if (!this.gone) this.setData({tasks,target,version});
    } catch {
      if (!this.gone) this.setData({error:'待办未能核实，请停下反馈。'});
    } finally {
      if (!this.gone) this.setData({busy:false});
    }
  },
  open(event) {
    const {version,target,busy,opened,error} = this.data;
    if (this.gone || busy || opened || error || version !== 3 || event.currentTarget.dataset.id !== target) return;
    this.setData({opened:true});
    const stop = () => this.setData({error:'详情未能核实，请停下反馈。'});
    wx.navigateTo({url:'/pages/detail?id=' + encodeURIComponent(target) + '&version=3',
      events:{saved:() => { this.saved = true; }, stopped:stop}, fail:stop});
  },
  onShow() {
    if (!this.data.opened || this.data.version !== 3 || this.data.error) return;
    if (!this.saved) {
      this.setData({error:'本次详情未完成保存，请停下反馈。'});
      return;
    }
    this.setData({opened:false});
    return this.readTasks(4);
  },
  onUnload() { this.gone = true; }
});
