const { call, s } = require('../client');
Page({
  data: { detail: null, saving: false, saved: false, error: '', s },
  async onLoad(options) {
    try {
      const { detail } = await call('detail', options.id);
      if (!detail || detail.id !== options.id) throw new Error();
      if (!this.gone) this.setData({ detail });
    } catch { this.stop('详情未能核实，请停止并反馈。'); }
  },
  stop(message) {
    if (!this.gone) {
      this.setData({ error: message });
      this.getOpenerEventChannel().emit('stopped');
    }
  },
  async save() {
    const d = this.data.detail;
    if (this.gone || this.data.saving || this.data.saved || this.data.error ||
        d?.role !== '管家' || ![1, 2].includes(d.version)) return;
    this.setData({ saving: true });
    try {
      const result = await call(d.version === 1 ? 'review' : 'assign', d.id);
      if (result.issueId !== d.id || result.version !== d.version + 1) throw new Error();
      if (!this.gone) {
        this.setData({ saved: true });
        this.getOpenerEventChannel().emit('saved');
      }
    } catch { this.stop('保存结果待核，请停在原页。'); }
    finally { if (!this.gone) this.setData({ saving: false }); }
  },
  onUnload() { this.gone = true; }
});
