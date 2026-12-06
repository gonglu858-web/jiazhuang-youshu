const { call, s } = require('../client');

Page({
  data: { s, detail: null, saving: false, saved: false, error: '' },
  async onLoad(options) {
    if (this.started) return;
    this.started = true;
    try {
      const version = Number(options.version);
      if (![1, 2, 3].includes(version)) throw Error();
      const { detail } = await call('detail' + version, options.id);
      if (detail?.id !== options.id || detail.version !== version ||
          detail.role !== (version === 2 ? '主业主' : '管家')) throw Error();
      if (!this.gone) this.setData({ detail });
    } catch { this.stop(); }
  },
  stop() {
    if (!this.gone) {
      this.setData({ error: '本次结果未能核实，请停在原页并反馈。' });
      this.getOpenerEventChannel().emit('stopped');
    }
  },
  async save() {
    const d = this.data.detail;
    if (!d || this.gone || this.data.saving || this.data.saved || this.data.error) return;
    this.setData({ saving: true });
    try {
      const result = await call(['explain', 'reject', 'recheck'][d.version - 1], d.id);
      if (result.issueId !== d.id || result.version !== d.version + 1) throw Error();
      if (!this.gone) {
        this.setData({ saved: true });
        this.getOpenerEventChannel().emit('saved');
      }
    } catch { this.stop(); }
    finally { if (!this.gone) this.setData({ saving: false }); }
  },
  onUnload() { this.gone = true; }
});
