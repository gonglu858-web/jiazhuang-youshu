const store = require('../../utils/store');
const { time } = require('../../utils/date');
const media = require('../../utils/site-media');
const model = require('../../utils/warranty');
const local = require('../../utils/warranty-local');
const cloud = require('../../utils/warranty-cloud');

const initial = { actorUserId: '', projectName: '', warranty: null, actions: [], rows: [], history: [], pending: null,
  canEnd: false, canRemovePendingMedia: false, playing: null, error: '', notice: '' };
const editor = draft => ({ operation: draft?.operation || '', form: draft?.form || { title: '', location: '', description: '' },
  note: draft?.note || '', media: draft?.media || [] });
const version = view => view.warranty?.version || 0;
const matches = (draft, view) => draft.actor === view.actorUserId && draft.projectId === view.projectId &&
  draft.id === (view.warranty?.id ?? null) && draft.version === version(view) && view.actions.includes(draft.operation);

Page({
  data: { ...initial, ...editor(), labels: model.labels, operations: model.operations, loading: true, busy: false },
  onLoad(options) {
    this.projectId = options.projectId;
    this.warrantyId = options.id || null;
    this.cloudMode = options.mode === 'cloud';
    this.seq = 0;
  },
  onShow() { this.hidden = false; return this.refresh(); },
  onHide() { this.hidden = true; this.seq++; this.setData({ playing: null }); },
  async onUnload() {
    this.closed = true;
    this.onHide();
    await this.discard();
  },
  discard() {
    const draft = this.draft;
    this.draft = null;
    return cloud.release(draft?.media || []);
  },
  getView(id = this.warrantyId) {
    if (!this.cloudMode) return local.view(store.read(), this.projectId, id);
    if (!cloud.entry(this.projectId)) throw new Error('售后入口未开启。');
    return cloud.call('getWarranty', this.projectId, { warrantyId: id });
  },
  async refresh(end) {
    const seq = ++this.seq;
    const current = () => !this.hidden && !this.closed && seq === this.seq;
    this.setData({ ...initial, ...editor(), loading: true });
    try {
      let view = await this.getView();
      if (!current()) return;
      let pending = this.cloudMode ? cloud.read(this.projectId, view.actorUserId) : null, notice = '';
      if (pending && (pending.sent || end === pending.requestId)) {
        const reply = await cloud.receipt(pending);
        if (!current()) return;
        if (reply.found) {
          view = await this.getView(reply.warrantyId);
          if (!current()) return;
          if (view.actorUserId !== pending.expectedActor || reply.version !== pending.expectedVersion + 1 ||
              pending.warrantyId && pending.warrantyId !== reply.warrantyId || version(view) < reply.version ||
              !await cloud.forget(pending)) throw new Error('尚不能核实原笔保存结果。');
          this.warrantyId = reply.warrantyId;
          pending = null;
          notice = '已按原编号核实保存结果。';
        } else if (end === pending.requestId) {
          view = await this.getView(pending.warrantyId);
          if (!current()) return;
          if (!this.canEndOriginal(pending, view) || !await cloud.forget(pending, true)) throw new Error('尚不能结束该原笔。');
          this.warrantyId = view.warranty.id;
          pending = null;
          notice = '已核对原笔未保存，可按最新版本继续。';
        }
      }
      if (!current()) return;
      const cleanup = this.draft && (!matches(this.draft, view) || pending) ? this.discard() : null;
      const history = view.warranty?.history.map(row => ({ ...row, actorLabel: row.actorUserId.slice(-8) })) || [];
      this.setData({ ...view, ...editor(this.draft), pending, canEnd: this.canEndOriginal(pending, view),
        canRemovePendingMedia: view.actions.includes('report') && cloud.canRemovePendingMedia(pending), history, notice, loading: false });
      await cleanup;
    } catch (error) {
      if (current()) this.setData({ ...initial, history: [], loading: false, error: error.message });
    }
  },
  canEndOriginal(row, view) {
    return cloud.canClear(row) && row.expectedActor === view.actorUserId && row.projectId === view.projectId &&
      row.warrantyId === view.warranty?.id && row.expectedVersion < version(view);
  },
  async select(event) {
    if (!this.data.actorUserId || this.data.busy || this.data.loading) return;
    const id = event.currentTarget.dataset.id || null;
    if (id && !this.data.rows.some(row => row.id === id) && id !== this.data.pending?.warrantyId) return;
    await this.discard();
    this.warrantyId = id;
    return this.refresh();
  },
  start(event) {
    const { operation } = event.currentTarget.dataset, view = this.data;
    if (this.hidden || this.closed || view.loading || view.busy || view.pending || this.draft || !view.actions.includes(operation)) return;
    this.draft = { actor: view.actorUserId, projectId: this.projectId, id: this.warrantyId, version: version(view),
      operation, form: { title: '', location: '', description: '' }, note: '', media: [] };
    this.setData({ ...editor(this.draft), error: '', notice: '' });
  },
  input(event) {
    const key = event.currentTarget.dataset.key, draft = this.draft;
    if (!draft || !this.data.operation || this.data.busy || this.data.loading) return;
    const value = event.detail.value;
    if (key === 'note' && draft.operation !== 'report') draft.note = value;
    else if (draft.operation === 'report' && Object.hasOwn(model.fields, key)) draft.form = { ...draft.form, [key]: value };
    this.setData(editor(draft));
  },
  async choose(event) {
    const { source, type } = event.currentTarget.dataset, draft = this.draft;
    if (this.hidden || this.closed || this.data.loading || this.data.busy || this.data.operation !== 'report' || !draft ||
        !model.sources.includes(source) || !['image', 'video'].includes(type)) return;
    if (draft.media.filter(item => item.mediaType === type).length >= (type === 'image' ? media.MEDIA_RULES.MAX_IMAGES : 1)) {
      this.setData({ error: '每笔最多 9 张照片和 1 段视频。' });
      return;
    }
    this.setData({ busy: true, error: '' });
    try {
      const item = await cloud.select(source, type);
      if (!item) return;
      if (this.draft === draft) draft.media = [...draft.media, item];
      else await cloud.release([item]);
    } catch (error) {
      if (this.draft === draft && !this.hidden && !this.data.loading && !/cancel/i.test(error.errMsg || error.message || '')) {
        this.setData({ error: error.message || '未取得报修影像。' });
      }
    } finally {
      if (!this.closed) this.setData({ busy: false,
        ...(this.draft === draft && this.data.operation && !this.hidden && !this.data.loading ? editor(draft) : {}) });
    }
  },
  remove(event) {
    const draft = this.draft;
    if (!draft || this.data.busy || !this.data.operation) return;
    const id = event.currentTarget.dataset.id, old = draft.media;
    draft.media = old.filter(item => item.clientKey !== id);
    this.setData(editor(draft));
    return cloud.release(old.filter(item => item.clientKey === id));
  },
  cancel() {
    if (this.data.busy || !this.data.operation) return;
    const cleanup = this.discard();
    this.setData({ ...editor(), error: '' });
    return cleanup;
  },
  save() { return this.commit(false); },
  resume() { return this.commit(true); },
  async removePendingMedia() {
    const { pending, actorUserId, busy, loading, canRemovePendingMedia } = this.data;
    if (this.hidden || this.closed || busy || loading || !canRemovePendingMedia) return;
    const seq = this.seq;
    const verify = () => {
      if (this.hidden || this.closed || seq !== this.seq || this.data.actorUserId !== actorUserId) {
        throw new Error('页面或账号已变化，请按原编号核对。');
      }
    };
    this.setData({ busy: true, error: '', notice: '' });
    try {
      const text = await cloud.removePendingMedia(pending, verify);
      verify();
      this.setData({ pending: text, canRemovePendingMedia: false, notice: '已移除本笔影像，原报修文字已保留。' });
    } catch (error) {
      if (!this.hidden && !this.closed && seq === this.seq) this.setData({ error: error.message });
    } finally { if (!this.closed) this.setData({ busy: false }); }
  },
  endOld() {
    if (!this.data.busy && this.data.canEnd && this.data.pending) return this.refresh(this.data.pending.requestId);
  },
  async commit(resume) {
    const { actorUserId, pending, warranty, busy, loading } = this.data, draft = this.draft;
    if (this.hidden || this.closed || busy || loading || !actorUserId || (resume ? !pending : pending || !draft)) return;
    const seq = this.seq;
    const verify = () => {
      if (this.closed || this.hidden || seq !== this.seq || this.data.actorUserId !== actorUserId) {
        throw new Error('页面或账号已变化，保留原笔。');
      }
    };
    this.setData({ busy: true, notice: '', error: '' });
    let attachments = [], transferred = false;
    try {
      const input = !resume ? model.payload(draft) : null;
      if (!resume) attachments = await cloud.attachments(draft.media, verify, this.cloudMode);
      if (this.cloudMode) {
        const row = resume ? cloud.read(this.projectId, actorUserId) : cloud.freeze(this.projectId, actorUserId, warranty, input, attachments);
        if (!row || resume && row.requestId !== pending.requestId) throw new Error('原笔需要重新核对。');
        transferred = true;
        this.draft = null;
        this.setData({ ...editor(), pending: row });
        const result = await cloud.send(row, verify);
        await cloud.forget(row);
        this.warrantyId = result.warrantyId;
      } else {
        const state = store.read();
        const saved = local.save(state, this.projectId, actorUserId, this.warrantyId, version(this.data), input, attachments, media.uid(), time());
        store.write(state);
        this.warrantyId = saved;
        transferred = true;
        this.draft = null;
        this.setData(editor());
        await cloud.release(attachments, attachments.map(item => item.path));
      }
      if (!this.hidden && !this.closed) {
        await this.refresh();
        if (!this.data.error) this.setData({ notice: '本笔售后已保存。' });
      }
    } catch (error) {
      if (!transferred) await cloud.release(attachments, draft && this.draft === draft ? draft.media.map(item => item.path) : []);
      if (!this.hidden && !this.closed) {
        if (transferred && this.cloudMode) await this.refresh();
        if (!this.data.notice) this.setData({ error: error.message });
      }
    } finally { if (!this.closed) this.setData({ busy: false }); }
  },
  async openMedia(event) {
    const { id, version: choice } = event.currentTarget.dataset, { warranty, actorUserId } = this.data;
    const historyVersion = Number(choice);
    const file = warranty?.history.find(row => row.version === historyVersion)?.media.find(item => item.id === id);
    if (!file || this.hidden || this.closed || this.data.loading || this.data.busy) return;
    const current = () => !this.hidden && !this.closed && seq === this.seq && this.data.actorUserId === actorUserId;
    const seq = ++this.seq;
    this.setData({ playing: null, error: '' });
    try {
      const url = this.cloudMode ? (await cloud.call('getWarrantyMedia', this.projectId, { warrantyId: warranty.id, historyVersion, mediaId: id })).url :
        local.open(store.read(), this.projectId, warranty.id, historyVersion, id);
      if (!current()) return;
      if (file.type === 'image') wx.previewImage({ current: url, urls: [url] });
      else this.setData({ playing: { url, id } });
    } catch (error) { if (current()) this.setData({ error: error.message }); }
  }
});
