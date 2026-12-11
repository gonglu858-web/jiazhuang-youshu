const store = require('../../utils/store');
const model = require('../../utils/material-batch');
const cloud = require('../../utils/material-cloud');
const local = require('../../utils/material-local');
const siteMedia = require('../../utils/site-media');
const { persist } = require('../../utils/media');
const { day } = require('../../utils/date');
const { SPACES } = require('../../utils/seed');

const formFields = ['name', 'brand', 'spec', 'quantity', 'unit'].map(key => ({ key, label: model.fieldLabels[key] }));
const emptyForm = () => ({ name: '', brand: '', spec: '', quantity: '', unit: '', date: day(), location: '' });
const partsOf = value => value.split(/[、，,；;\n]/).map(part => part.trim()).filter(Boolean);
const spacesOf = value => SPACES.map(name => ({ name, selected: partsOf(value).includes(name) }));
const emptyEditor = () => ({ editing: '', form: emptyForm(), note: '', media: [], spaces: spacesOf('') });
const unreadView = { actorUserId: '', projectName: '', sourceState: '', archived: false, batch: null, batches: [],
  legacySummaries: [], pending: null, pendingOtherBatch: false, pendingName: '', pendingShortId: '',
  canAdd: false, owner: false, canEndRejectedMaterial: false, notice: '' };

function canEndOldVersion(row, view, batch) {
  return cloud.canEndStale(row) && view.projectId === row.projectId && view.actorUserId === row.expectedActor &&
    (['confirm', 'report'].includes(row.operation) ? view.owner && !view.archived : view.canAdd) &&
    batch?.id === row.batchId && batch.version > row.expectedVersion;
}

Page({
  data: { ...emptyEditor(), ...unreadView, fields: formFields, statusLabels: model.labels, actionLabels: model.actionLabels,
    loading: true, busy: false, playing: null, error: '' },
  onLoad(options) {
    this.projectId = options.projectId;
    this.batchId = options.batchId || null;
    const todoVersion = Number(options.todoVersion);
    this.setData({ cloudMode: options.mode === 'cloud', tasks: options.tasks === '1',
      todoVersion: this.batchId && Number.isSafeInteger(todoVersion) && todoVersion > 0 ? todoVersion : 0 });
  },
  onShow() { this.hidden = false; return this.refresh(); },
  onHide() {
    this.hidden = true;
    this.readSeq++;
    this.viewSeq++;
    if (this.data.cloudMode) this.holdEditor();
    this.setData({ ...(this.data.cloudMode ? { ...unreadView, ...emptyEditor(), loading: true } : {}), playing: null });
  },
  onUnload() {
    this.unloaded = true;
    this.onHide();
    const held = this.suspendedEditor;
    this.suspendedEditor = null;
    return this.data.cloudMode && cloud.releaseCopies([...this.data.media, ...(held?.editor.media || [])]);
  },
  resetEditor(patch = {}) {
    const { media, cloudMode } = this.data;
    this.setData({ ...emptyEditor(), ...patch });
    return cloudMode ? cloud.releaseCopies(media) : Promise.resolve();
  },
  holdEditor() {
    const { actorUserId, batch, pending, editing, form, note, media, spaces } = this.data;
    if (actorUserId && editing && !pending) {
      this.suspendedEditor = { actor: actorUserId, projectId: this.projectId,
        batchId: batch?.id ?? null, version: batch?.version ?? 0, editor: { editing, form, note, media, spaces } };
    }
  },
  async refresh(endingRequestId) {
    const seq = this.readSeq = (this.readSeq || 0) + 1;
    this.viewSeq = (this.viewSeq || 0) + 1;
    const mode = this.data.cloudMode;
    const reading = { loading: true, playing: null, error: '' };
    if (mode) {
      this.holdEditor();
      Object.assign(reading, unreadView, emptyEditor());
    }
    this.setData(reading);
    try {
      const get = id => mode ? cloud.call('getMaterialBatches', this.projectId, { batchId: id }) :
        local.read(store.read(), this.projectId, id);
      if (mode && !cloud.entry(this.projectId)) throw new Error('材料项目入口未启用。');
      let view = await get(this.batchId);
      if (this.unloaded || this.hidden || seq !== this.readSeq) return;
      let pending = mode ? cloud.read(this.projectId, view.actorUserId) : null;
      let restored = false, restoredOtherId = null, ended = false;
      if (pending && (pending.businessSent || endingRequestId === pending.requestId)) {
        const result = await cloud.receipt(pending);
        if (this.unloaded || this.hidden || seq !== this.readSeq) return;
        if (result.found) {
          if (result.version !== pending.expectedVersion + 1 || pending.batchId && pending.batchId !== result.batchId) {
            throw new Error('原笔回执与批次版本不符，请重新核对。');
          }
          if (!this.batchId || result.batchId === this.batchId) {
            view = await get(result.batchId);
            if (this.unloaded || this.hidden || seq !== this.readSeq) return;
            this.batchId = result.batchId;
          } else restoredOtherId = result.batchId;
          if (view.actorUserId !== pending.expectedActor) throw new Error('当前账号与原笔不符，请重新读取。');
          await cloud.forget(pending);
          pending = null;
          restored = true;
        } else if (endingRequestId === pending.requestId && cloud.canEndStale(pending)) {
          const current = await get(pending.batchId);
          if (this.unloaded || this.hidden || seq !== this.readSeq) return;
          if (!canEndOldVersion(pending, current, current.batch) || !await cloud.forget(pending, true)) {
            throw new Error('暂时无法核对最新批次与原笔，请重新读取。');
          }
          this.batchId = current.batch.id;
          view = current;
          pending = null;
          ended = true;
        }
      }
      if (this.unloaded || this.hidden || seq !== this.readSeq) return;
      const batches = this.data.tasks ? view.owner && !view.archived ? view.batches.filter(row => row.status === 'pending') : [] : view.batches;
      const originalBatch = view.batch?.id === pending?.batchId ? view.batch : view.batches.find(row => row.id === pending?.batchId);
      const patch = { ...view, batches, pending, pendingOtherBatch: !!pending && pending.batchId !== (view.batch?.id ?? null),
        pendingName: pending?.form?.name || originalBatch?.form?.name || '', pendingShortId: pending?.batchId?.slice(-6) || '',
        canEndRejectedMaterial: canEndOldVersion(pending, view, originalBatch), loading: false, error: '',
        ...(restored ? { notice: restoredOtherId ? '已核实原笔批次 ' + restoredOtherId.slice(-6) + ' 的保存结果，当前仍查看所选批次。'
          : '已按本人原编号核实本笔保存结果。' } : {}),
        ...(ended ? { notice: '已核对旧版操作未保存，请查看最新批次。' } : {}) };
      if (mode) {
        const held = this.suspendedEditor;
        this.suspendedEditor = null;
        const canRestore = held && !pending && held.actor === view.actorUserId && held.projectId === view.projectId &&
          held.batchId === (view.batch?.id ?? null) && held.version === (view.batch?.version ?? 0) &&
          (view.batch ? view.batch.actions[held.editor.editing] === true : held.editor.editing === 'add' && view.canAdd);
        if (canRestore) Object.assign(patch, held.editor);
        if (held && !canRestore && !patch.notice) patch.notice = '账号、批次版本或操作资格已变化，请重新开始。';
        this.setData(patch);
        if (held && !canRestore) await cloud.releaseCopies(held.editor.media);
      } else if (view.actorUserId !== this.data.actorUserId || view.batch?.version !== this.data.batch?.version ||
          view.batch?.id !== this.data.batch?.id) await this.resetEditor(patch);
      else this.setData(patch);
    } catch (error) {
      if (seq !== this.readSeq || this.unloaded || this.hidden) return;
      const patch = { ...unreadView, loading: false, error: error.message };
      if (mode) {
        this.setData({ ...patch, ...(this.suspendedEditor ? { notice: '本页保留未提交内容，重新读取后核对。' } : {}) });
      } else await this.resetEditor(patch);
    }
  },
  selectBatch(event) { return this.showBatch(event?.currentTarget.dataset.id || null); },
  openPendingBatch() {
    if (this.data.pendingOtherBatch && this.data.pending) return this.showBatch(this.data.pending.batchId);
  },
  async showBatch(batchId) {
    if (this.hidden || this.unloaded || this.data.loading || this.data.busy || !this.data.actorUserId) return;
    this.batchId = batchId;
    this.viewSeq++;
    await this.resetEditor({ notice: '', todoVersion: 0 });
    return this.refresh();
  },
  start(event) {
    if (this.data.loading || this.data.busy || this.data.pending) return;
    const op = event.currentTarget.dataset.operation;
    const batch = this.data.batch;
    if (batch ? !batch.actions[op] : op !== 'add' || !this.data.canAdd) return;
    const form = batch ? { ...batch.form } : emptyForm();
    return this.resetEditor({ editing: op, form, spaces: spacesOf(form.location), error: '', notice: '' });
  },
  cancelEditor() {
    if (!this.data.busy && !this.data.pending) return this.resetEditor({ error: '' });
  },
  input(event) {
    if (!this.data.editing || this.data.pending || this.data.busy) return;
    const key = event.currentTarget.dataset.key;
    if (!Object.hasOwn(model.fieldLabels, key)) return;
    const value = event.detail.value;
    this.setData({ form: { ...this.data.form, [key]: value }, ...(key === 'location' ? { spaces: spacesOf(value) } : {}) });
  },
  inputNote(event) {
    if (this.data.editing && !this.data.busy && !this.data.pending) this.setData({ note: event.detail.value });
  },
  toggleSpace(event) {
    if (!this.data.editing || this.data.busy || this.data.pending) return;
    const name = event.currentTarget.dataset.name;
    if (!SPACES.includes(name)) return;
    const parts = partsOf(this.data.form.location);
    const value = [...new Set(parts.includes(name) ? parts.filter(part => part !== name) : [...parts, name])].join('、');
    this.setData({ form: { ...this.data.form, location: value }, spaces: spacesOf(value) });
  },
  async capture(event) {
    const { editing, pending, batch, actorUserId, media } = this.data;
    if (this.data.loading || this.data.busy || pending || !model.mediaActions.includes(editing)) return;
    const type = event.currentTarget.dataset.type;
    if (!['image', 'video'].includes(type)) return;
    const old = editing === 'supplement' ? model.usableMedia(batch.media) : [];
    if (type === 'image' && [...old, ...media].filter(item => item.type === 'image').length >= 9) {
      this.setData({ error: '最多保留 9 张现场照片。' });
      return;
    }
    this.setData({ busy: true, error: '' });
    try {
      const [item] = await siteMedia.capture(type);
      if (!item) return;
      const out = type === 'image' ? await siteMedia.processPhoto(item) : await siteMedia.processVideo(item);
      const file = { type, id: item.id, path: out.path, source: 'camera', capturedAt: item.capturedAt, durationSeconds: out.durationSeconds,
        projectId: this.projectId, actor: actorUserId, batchId: batch?.id ?? null, version: batch?.version ?? 0,
        declared: { mediaType: type, source: 'camera', capturedAt: item.capturedAt, bytes: out.bytes,
          contentType: out.contentType, durationSeconds: out.durationSeconds || 0 } };
      if (this.data.cloudMode) await cloud.keepCopy(file);
      else await persist([file], () => {});
      if (!this.unloaded && !this.hidden && this.data.actorUserId === actorUserId && this.data.editing === editing &&
          this.data.batch?.id === batch?.id && this.data.batch?.version === batch?.version) this.setData({ media: [...media, file] });
      else if (this.data.cloudMode) await cloud.releaseCopies([file]);
    } catch (error) {
      if (!this.unloaded && !/cancel/i.test(error.errMsg || error.message || '')) this.setData({ error: error.message || '拍摄未完成。' });
    } finally { if (!this.unloaded) this.setData({ busy: false }); }
  },
  remove(event) {
    if (this.data.busy || this.data.pending) return;
    const id = event.currentTarget.dataset.id;
    const removed = this.data.media.find(item => item.id === id);
    if (!removed) return;
    this.setData({ media: this.data.media.filter(item => item.id !== id) });
    if (this.data.cloudMode) return cloud.releaseCopies([removed]);
  },
  endRejectedMaterial() {
    if (this.hidden || this.unloaded || this.data.loading || this.data.busy || !this.data.canEndRejectedMaterial) return;
    return this.refresh(this.data.pending.requestId);
  },
  continuePending() { return this.commit(true); },
  save() { return this.commit(false); },
  async commit(resume) {
    if (this.hidden || this.unloaded || this.data.loading || this.data.busy || !this.data.actorUserId) return;
    const { actorUserId, editing, batch, form, note, media, cloudMode, pending } = this.data;
    const batchId = batch?.id ?? null;
    if (batchId !== this.batchId || (resume ? !cloudMode || !pending || pending.batchId !== batchId : pending || !editing)) return;
    this.setData({ busy: true, error: '', notice: '' });
    try {
      if (!cloudMode) {
        const input = model.payload({ operation: editing, form, note });
        const state = store.read();
        this.batchId = local.save(state, this.projectId, actorUserId, batch?.id ?? null, batch?.version ?? 0,
          input, media, siteMedia.uid());
        store.write(state);
      } else {
        let row = resume ? cloud.read(this.projectId, actorUserId) : null;
        if (!resume) {
          const input = model.payload({ operation: editing, form, note });
          if (model.mediaActions.includes(editing)) {
            const evidence = editing === 'supplement' ? [...model.usableMedia(batch.media), ...media] : media;
            const error = model.mediaError(evidence);
            if (!media.length || error) throw new Error(error || '请拍摄缺少的现场影像。');
            if (media.some(item => item.actor !== actorUserId || item.projectId !== this.projectId ||
                item.batchId !== (batch?.id ?? null) || item.version !== (batch?.version ?? 0))) throw new Error('现场影像不属于本批本轮。');
          }
          row = cloud.freeze(this.projectId, actorUserId, batch, input, media);
        }
        if (!row) throw new Error('找不到本机原笔。');
        if (resume && (row.requestId !== pending.requestId || row.batchId !== batchId || row.expectedVersion !== pending.expectedVersion)) {
          throw new Error('原笔或批次已变化，请重新读取。');
        }
        // 冻结后由磁盘原笔持有副本，编辑器刷新、离开或取消时不再释放它们。
        this.setData({ pending: row, media: [] });
        const result = await cloud.send(row, () => {
          if (this.unloaded || this.hidden || this.data.actorUserId !== actorUserId || this.batchId !== batchId ||
              (this.data.batch?.id ?? null) !== batchId) throw new Error('页面、批次或账号已变化，保留原笔。');
        });
        await cloud.forget(row);
        this.batchId = result.batchId;
      }
      if (!this.unloaded && !this.hidden) {
        this.setData(emptyEditor());
        await this.refresh();
        if (!this.data.error) this.setData({ notice: '本笔材料操作已保存。' });
      }
    } catch (error) {
      if (!this.unloaded && !this.hidden) {
        if (cloudMode && this.data.pending) await this.refresh();
        if (!this.data.notice) this.setData({ error: error.message });
      }
    } finally { if (!this.unloaded) this.setData({ busy: false }); }
  },
  async viewMedia(event) {
    if (this.data.loading || this.data.busy || !this.data.batch) return;
    const { id, version } = event.currentTarget.dataset;
    const { batch, actorUserId, cloudMode } = this.data;
    const item = batch.history.find(row => row.version === Number(version))?.media?.find(file => file.id === id);
    if (!item) return;
    const seq = this.viewSeq = (this.viewSeq || 0) + 1;
    this.setData({ playing: null, error: '' });
    try {
      const url = cloudMode ? (await cloud.call('getMaterialMedia', this.projectId,
        { batchId: batch.id, historyVersion: Number(version), mediaId: id })).url : item.path;
      if (this.viewSeq !== seq || this.unloaded || this.hidden || this.data.actorUserId !== actorUserId ||
          this.data.batch?.id !== batch.id || this.data.batch?.version !== batch.version || !url) return;
      if (item.type === 'image') wx.previewImage({ current: url, urls: [url] });
      else this.setData({ playing: { id, version: Number(version), url } });
    } catch (error) {
      if (this.viewSeq === seq && !this.unloaded) this.setData({ error: error.message });
    }
  }
});
