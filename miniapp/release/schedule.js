const stages = ['拆改','砌墙','水电隐蔽工程','防水与闭水试验','泥瓦铺贴','木工施工','油漆施工','美缝','安装与收口','保洁','竣工验收与交付'];
const empty = () => ({ form: null, workers: [], trades: [], candidates: [], person: '', reason: '',
  revisions: [], cursor: '', pending: null, missing: false, locked: true, error: '', busy: false, confirmed: false });

Page({
  data: { ...empty(), stages },
  onLoad(options) {
    this.seq = 0;
    this.id = options.scheduleId;
    this.projectId = options.projectId;
    this.session = getApp().session;
  },
  onHide() { this.seq++; this.setData(empty()); },
  onUnload() { this.onHide(); },
  onShow() { return this.reload(); },
  async call(action, body, seq) {
    if (this.seq !== seq || this.session !== getApp().session || this.session?.projectId !== this.projectId)
      throw Error('请从项目重新进入。');
    const result = await getApp().request(action, { ...body, expectedActor: this.session.actor, projectId: this.projectId });
    if (seq !== this.seq) throw Error('页面已关闭。');
    return result;
  },
  fail(error, seq) {
    if (seq !== this.seq) return;
    if (['NO_ACCESS','ENTRY_DISABLED','IDENTITY_UNAVAILABLE','IDENTITY_DISABLED'].includes(error.code)) this.onHide();
    this.setData({ error: error.message || '请保留原编号，稍后再核对。', busy: false });
  },
  async reload() {
    const seq = ++this.seq;
    this.setData({ ...empty(), busy: true });
    try {
      const { project } = await this.call('getMembers', {}, seq);
      if (!project.roles.includes('管家')) throw Error('仅管家可办理排工。');
      this.key = ['schedule-v1', getApp().runtime.envId, this.projectId, this.session.actor].join(':');
      const pending = wx.getStorageSync(this.key);
      this.setData({ locked: project.readOnly });
      if (pending) {
        this.setData({ pending });
        return await this.review();
      }
      if (project.readOnly) return this.setData({ busy: false, error: '当前仅可查看，未发现待核对排工。' });
      const { trades, workers } = await this.call('getScheduleContext', {}, seq);
      const form = this.id ? (await this.call('getSchedule', { scheduleId: this.id }, seq)).schedule :
        { stage: '', trade: '', workerUserId: '', content: '', startDate: '', endDate: '', expectedDate: '', restDays: [] };
      this.setData({ workers, trades, form, busy: false, locked: form.status === 'cancelled' });
      this.update(form);
      if (this.id) await this.history();
    } catch (err) { this.fail(err, seq); }
  },
  async history() {
    const seq = this.seq;
    this.setData({ busy: true });
    try {
      const page = await this.call('listScheduleRevisions', { scheduleId: this.id, cursor: this.data.cursor }, seq);
      this.setData({ revisions: this.data.revisions.concat(page.revisions), cursor: page.pagination.nextCursor, busy: false });
    } catch (err) { this.fail(err, seq); }
  },
  update(form) {
    const candidates = this.data.workers.filter(w => w.trades.includes(form.trade));
    this.setData({ form, candidates, person: candidates.find(w => w.userId === form.workerUserId)?.label || '' });
  },
  field(e) {
    const key = e.currentTarget.dataset.key, value = e.detail.value;
    const form = { ...this.data.form };
    if (key === 'reason') return this.setData({ reason: value });
    if (key === 'confirmed') return this.setData({ confirmed: value.length > 0 });
    if (key === 'stage') form.stage = stages[value];
    else if (key === 'trade') { form.trade = this.data.trades[value]; form.workerUserId = ''; }
    else if (key === 'workerUserId') form.workerUserId = this.data.candidates[value].userId;
    else if (key === 'restDays') form.restDays = [...new Set(form.restDays.concat(value))].sort();
    else if (key === 'remove') form.restDays = form.restDays.filter(day => day !== e.currentTarget.dataset.day);
    else form[key] = value;
    if (key === 'endDate' || key === 'expectedDate') this.setData({ confirmed: false });
    this.update(form);
  },
  async review() {
    const seq = this.seq, pending = this.data.pending;
    if (!pending) return;
    this.setData({ busy: true, error: '' });
    try {
      const reply = await this.call('getScheduleReceipt', pending, seq);
      if (reply.found === true && reply.result?.scheduleId) return this.complete(pending);
      this.setData({ missing: reply.found === false, busy: false,
        error: '尚未查到回执，已保留原编号和内容。' });
    } catch (err) { this.fail(err, seq); }
  },
  complete(pending) {
    if (wx.getStorageSync(this.key)?.requestId !== pending.requestId) throw Error('请重新核对本机原笔。');
    wx.removeStorageSync(this.key);
    wx.showToast({ title: '已保存', icon: 'success' });
    wx.navigateBack();
  },
  save(e) {
    const { form, reason, busy, pending, locked, confirmed, person } = this.data;
    if (!form || busy || pending || locked) return;
    const cancel = e.currentTarget.dataset.cancel;
    const reject = error => this.setData({ error });
    if (this.id && !reason.trim()) return reject('请填写变更原因。');
    if (!cancel) {
      if (!person || !form.content.trim() || !form.stage || !form.startDate || !form.endDate || !form.expectedDate)
        return reject('请选好工种和责任人，填齐内容及三个日期。');
      if (form.startDate > form.endDate || form.expectedDate < form.startDate) return reject('请核对起止和预计完成日期。');
      if (form.expectedDate !== form.endDate && !confirmed) return reject('请确认预计完成日期与结束日期不同。');
    }
    const seq = this.seq;
    const row = { operation: cancel ? 'cancelSchedule' : this.id ? 'updateSchedule' : 'createSchedule',
      requestId: 'schedule-' + Date.now() + '-' + Math.random().toString(36).slice(2),
      ...(this.id ? { scheduleId: this.id, expectedVersion: form.version, reason: reason.trim() } : {}),
      ...(!cancel ? { form, expectedConfirmed: confirmed } : {}) };
    if (cancel) return wx.showModal({ title: '取消施工安排', content: form.content, success: r => {
      if (r.confirm && seq === this.seq) this.send(row);
    } });
    return this.send(row);
  },
  retry() {
    if (!this.data.busy && this.data.missing && this.data.pending && !this.data.locked) return this.send(this.data.pending);
  },
  async send(row) {
    const seq = this.seq;
    if (this.data.busy || this.data.locked) return;
    this.setData({ busy: true, error: '' });
    try {
      const stored = wx.getStorageSync(this.key);
      if (stored && stored.requestId !== row.requestId) throw Error('另有未决排工，请重新进入核对。');
      wx.setStorageSync(this.key, row);
      if (wx.getStorageSync(this.key)?.requestId !== row.requestId) throw Error('本机未能保存原编号，已停止。');
      this.setData({ pending: row, missing: false });
      const saved = await this.call(row.operation, row, seq);
      if (!saved.scheduleId) throw Error('保存结果待核实。');
      this.complete(row);
    } catch (err) {
      if (seq === this.seq && err.rejected && !['NO_ACCESS','IDENTITY_UNAVAILABLE','IDENTITY_DISABLED',
        'ENTRY_DISABLED','REQUEST_ID_REUSED_DIFFERENT_PAYLOAD'].includes(err.code) &&
          wx.getStorageSync(this.key)?.requestId === row.requestId) {
        wx.removeStorageSync(this.key);
        this.setData({ pending: null });
        if (!this.data.form) {
          await this.reload();
          if (seq + 1 === this.seq) this.setData({ error: err.message });
          return;
        }
      }
      this.fail(err, seq);
    }
  }
});
