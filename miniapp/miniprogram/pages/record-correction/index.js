const client = require('../../utils/site-record-client');
const cloud = require('../../utils/site-record-correction-cloud');
const local = require('../../utils/site-record-correction-local');
const store = require('../../utils/store');
const media = require('../../utils/site-media');
const { time } = require('../../utils/date');

Page({
  data: { view: null, reason: '', selected: null, replacement: null, preview: null,
    loading: false, busy: false, capturing: false, resume: null, canRetake: false, canEnd: false,
    error: '', notice: '', cloudMode: false },
  onLoad(options) {
    this.projectId = options.projectId;
    this.recordId = options.recordId;
    this.cloudMode = options.mode === 'site';
    this.recordScope = { ...(options.recordKind ? { recordKind: options.recordKind } : {}),
      ...(options.reviewCorrectionId ? { reviewCorrectionId: options.reviewCorrectionId } : {}) };
    this.epoch = 0;
    this.setData({ cloudMode: this.cloudMode });
  },
  onShow() {
    if (!this.data.capturing) return this.refresh();
  },
  onHide() {
    if (!this.data.capturing) {
      this.rememberForm();
      this.epoch += 1;
      this.view = null;
      this.setData({ view: null, preview: null, resume: null, canRetake: false, canEnd: false,
        reason: '', selected: null, replacement: null });
    }
  },
  onUnload() {
    this.epoch += 1;
    this.view = null;
    this.form = null;
  },
  formScope(view) {
    return JSON.stringify([this.projectId, this.recordId, view.record.kind, view.actorUserId, view.mediaVersion,
      this.cloudMode ? [this.entry.envId, this.entry.appId, this.entry.envVersion] : 'local']);
  },
  rememberForm() {
    if (this.view?.canSubmit && !this.data.resume && this.data.selected) {
      this.form = { scope: this.formScope(this.view), mediaId: this.data.selected.id,
        reason: this.data.reason, replacement: this.data.replacement };
    }
  },
  async refresh() {
    this.rememberForm();
    const epoch = ++this.epoch;
    this.view = null;
    this.key = null;
    this.setData({ view: null, preview: null, resume: null, canRetake: false, canEnd: false,
      reason: '', selected: null, replacement: null,
      error: '', loading: true });
    try {
      let view;
      if (this.cloudMode) {
        const entry = client.checkEntry(this.projectId);
        if (!entry.allowed) throw new Error(entry.reason);
        view = await client.call('getSiteRecordCorrections', this.projectId, { recordId: this.recordId, ...this.recordScope });
        if (epoch !== this.epoch) return;
        const current = client.checkEntry(this.projectId);
        if (!current.allowed || current.envId !== entry.envId || current.appId !== entry.appId ||
            current.envVersion !== entry.envVersion) throw new Error('现场记录入口已变化，请重新进入。');
        this.entry = current;
        this.key = cloud.draftKey(current.envId, this.projectId, view.actorUserId, this.recordId);
      } else {
        view = local.read(store.read(), this.projectId, this.recordId, this.recordScope);
      }
      const draft = this.key && wx.getStorageSync(this.key);
      if (draft && (draft.recordKind ?? 'worker') !== view.record.kind) {
        throw new Error('原草稿与当前记录类别不符，已保留原笔。');
      }
      const form = !draft && view.canSubmit && this.form?.scope === this.formScope(view) ? this.form : null;
      this.form = null;
      this.view = view;
      this.setData({ view, loading: false, ...(draft ? { resume: draft.requestId, reason: draft.reason || '',
        selected: view.record.media.find(item => item.id === draft.replacedMediaId) || null } :
        form ? { reason: form.reason, replacement: form.replacement,
          selected: view.record.media.find(item => item.id === form.mediaId) || null } : {}) });
    } catch (error) {
      if (epoch === this.epoch) this.setData({ loading: false, error: error.message });
    }
  },
  scopeStillCurrent(view, epoch) {
    if (epoch !== this.epoch || view !== this.view) return false;
    if (!this.cloudMode) return store.read().currentUserId === view.actorUserId;
    const current = client.checkEntry(this.projectId);
    return current.allowed && current.envId === this.entry.envId && current.appId === this.entry.appId &&
      current.envVersion === this.entry.envVersion;
  },
  chooseOriginal(event) {
    if (!this.view?.canSubmit || this.data.resume || this.data.busy || this.data.capturing) return;
    const selected = this.view.record.media.find(item => item.id === event.currentTarget.dataset.id);
    if (selected) this.setData({ selected, replacement: null });
  },
  editReason(event) {
    if (this.view?.canSubmit && !this.data.resume && !this.data.busy) this.setData({ reason: event.detail.value });
  },
  async captureReplacement() {
    if (!this.view?.canSubmit || !this.data.selected || this.data.resume || this.data.busy || this.data.capturing) return;
    const view = this.view;
    const epoch = this.epoch;
    const type = this.data.selected.mediaType;
    this.setData({ capturing: true, error: '' });
    try {
      const [item] = await media.capture(type);
      if (!item || !this.scopeStillCurrent(view, epoch)) return;
      const out = await (type === 'image' ? media.processPhoto(item) : media.processVideo(item));
      if (!this.scopeStillCurrent(view, epoch)) return;
      this.setData({ replacement: { id: item.id, type, source: 'camera', capturedAt: item.capturedAt,
        path: out.path, duration: out.durationSeconds,
        declared: { ...item.declared, source: 'camera', bytes: out.bytes, contentType: out.contentType,
          durationSeconds: out.durationSeconds } } });
    } catch (error) {
      if (this.scopeStillCurrent(view, epoch) && !/cancel/i.test(error.errMsg || error.message || '')) {
        this.setData({ error: error.message || '现场影像处理失败，请重新补拍。' });
      }
    } finally {
      this.setData({ capturing: false });
    }
  },
  simulateReplacement() {
    if (this.cloudMode || !this.view?.canSubmit || !this.data.selected || this.data.busy || this.data.capturing) return;
    const type = this.data.selected.mediaType;
    this.setData({ replacement: { id: store.uid('mock'), type, source: 'simulated',
      capturedAt: time(), duration: type === 'video' ? 15 : 0 } });
  },
  async previewMedia(event) {
    const view = this.view;
    if (!view) return;
    const { scope, id } = event.currentTarget.dataset;
    const epoch = this.epoch;
    const previewSeq = this.previewSeq = (this.previewSeq || 0) + 1;
    const history = view.history.find(item => item.id === id);
    const pending = view.pending;
    const item = scope === 'current' ? view.record.media.find(item => item.id === id) :
      scope === 'history' ? history?.previous : scope === 'pendingNew' ? pending?.replacement : pending?.previous;
    if (!item || !['current', 'history', 'pendingNew', 'pendingOld'].includes(scope)) return;
    this.setData({ preview: null, error: '' });
    try {
      let url = item.path;
      if (this.cloudMode) {
        const result = await client.call('getSiteRecordMediaAccess', this.projectId, { recordId: this.recordId,
          expectedActorUserId: view.actorUserId, mediaId: item.id,
          mediaVersion: scope === 'history' ? history.baseVersion : scope === 'current' ? view.mediaVersion : pending.baseVersion,
          ...(view.record.kind === 'inspection' ? { recordKind: view.record.kind } : {}),
          ...(scope === 'pendingNew' ? { correctionId: pending.id } : {}) });
        if (result.mediaType !== item.mediaType) throw new Error('影像类型与所选版本不符。');
        url = result.url;
      }
      if (previewSeq !== this.previewSeq || !this.scopeStillCurrent(view, epoch)) return;
      if (url && item.mediaType === 'image') wx.previewImage({ current: url, urls: [url] });
      else this.setData({ preview: { url, mediaType: item.mediaType, label: item.watermarkText || '本机合成影像' } });
    } catch (error) {
      if (this.scopeStillCurrent(view, epoch)) this.setData({ error: error.message });
    }
  },
  submit() { return this.save('submit'); },
  confirm() { return this.save('confirm'); },
  resume() { return this.save(); },
  retake() { return this.resolveRejected(false); },
  endRejected() { return this.resolveRejected(true); },
  async resolveRejected(ending) {
    if (!(ending ? this.data.canEnd : this.data.canRetake) || this.data.busy || !this.view || !this.key) return;
    const key = this.key;
    const draft = wx.getStorageSync(key);
    if (!draft || draft.requestId !== this.data.resume) return;
    this.setData({ busy: true });
    try {
      await this.refresh();
      const view = this.view;
      const epoch = this.epoch;
      if (key !== this.key || !view) {
        throw new Error('当前账号或记录已变化，请重新读取。');
      }
      const receipt = await cloud.readReceipt(this.projectId, this.recordId, view.actorUserId, draft);
      const live = wx.getStorageSync(key);
      if (!this.scopeStillCurrent(view, epoch)) return;
      const unsent = receipt.unsent && receipt.unsent.currentVersion === view.mediaVersion &&
        receipt.unsent.pendingCorrectionId === (view.pending?.id ?? null);
      const rejected = receipt.rejection && receipt.currentVersion === view.mediaVersion;
      if (!(unsent || rejected) ||
          live?.requestId !== draft.requestId || live.revision !== draft.revision) {
        throw new Error('原编号结果待核实，请按原编号继续。');
      }
      if (receipt.endAllowed && !ending) {
        this.setData({ canEnd: true, error: receipt.rejection.message });
        return;
      }
      const selected = !ending && view.record.media.find(item => item.id === draft.replacedMediaId);
      if (ending ? !(unsent || receipt.endAllowed) : !receipt.retakeAllowed || !view.canSubmit || !selected) {
        throw new Error('当前岗位或影像版本不符合这笔操作，请重新读取。');
      }
      wx.removeStorageSync(key);
      cloud.removeCopy(draft.path, draft.requestId);
      this.setData({ resume: null, canRetake: false, canEnd: false,
        reason: ending ? '' : draft.reason, selected: ending ? null : selected, replacement: null,
        notice: ending ? '已结束未生效的旧请求，可查看并办理当前版本。' : receipt.rejection.message });
    } catch (error) {
      if (this.key === key) this.setData({ error: error.message });
    } finally {
      this.setData({ busy: false });
    }
  },
  async save(operation) {
    const view = this.view;
    if (!view || this.data.busy || this.data.capturing) return;
    const epoch = this.epoch;
    const key = this.key;
    let draft = key && wx.getStorageSync(key);
    if (operation && draft || !operation && !draft) return;
    const reason = this.data.reason.trim();
    const replacement = this.data.replacement;
    if (!draft) {
      if (operation === 'submit' && !(view.canSubmit && this.data.selected && reason && reason.length <= 1000 && replacement)) {
        return this.setData({ error: '请选中要更正的影像、填写原因并现场补拍。' });
      }
      if (operation === 'confirm' && !view.canConfirm) return;
      draft = { operation, requestId: store.uid('site-correction'), mediaVersion: view.mediaVersion,
        ...(view.record.kind === 'inspection' ? { recordKind: view.record.kind } : {}),
        ...(operation === 'submit' ? { reason, replacedMediaId: this.data.selected.id } : { correctionId: view.pending.id }) };
    }
    const ensure = () => {
      if (!this.scopeStillCurrent(view, epoch)) throw new Error('页面会话已变化，请重新进入核对原编号。');
    };
    this.setData({ busy: true, canRetake: false, canEnd: false, error: '', notice: '' });
    try {
      ensure();
      if (!this.cloudMode) {
        await this.saveLocal(draft, replacement, ensure);
      } else {
        if (operation) {
          if (operation === 'submit') {
            draft.path = await cloud.privateCopy(replacement.path, draft.requestId, replacement.type);
            draft.declared = replacement.declared;
          }
          try {
            ensure();
            if (wx.getStorageSync(key)) throw new Error('原记录已有待续交的更正。');
            if (draft.path) draft.contentDigest = cloud.fileDigest(draft.path, draft.declared.bytes);
            draft.revision = 0;
            wx.setStorageSync(key, draft);
          } catch (error) {
            cloud.removeCopy(draft.path, draft.requestId);
            throw error;
          }
          this.setData({ resume: draft.requestId });
        }
        let revision = draft.revision;
        const persist = next => {
          const live = wx.getStorageSync(key);
          if (live?.requestId !== draft.requestId || live.revision !== revision) throw new Error('该笔更正正在其他页面处理，请重进核对。');
          const saved = { ...next, revision: revision + 1 };
          wx.setStorageSync(key, saved);
          revision = saved.revision;
          return saved;
        };
        const result = await cloud.continueDraft({ projectId: this.projectId, recordId: this.recordId,
          envId: this.entry.envId, actorUserId: view.actorUserId, draft, persist, ensure,
          canWrite: draft.operation === 'submit' ? view.canSubmit : view.canConfirm && view.pending.id === draft.correctionId,
          currentVersion: view.mediaVersion });
        ensure();
        if (result.unsent) {
          this.setData({ canEnd: true, error: '原申请未发送，已核实该补拍未写入。可结束旧请求后办理当前更正。' });
          return;
        }
        if (result.rejection) {
          this.setData({ canRetake: result.retakeAllowed, canEnd: result.endAllowed,
            error: result.rejection.message });
          return;
        }
        const latest = wx.getStorageSync(key);
        if (latest?.requestId === draft.requestId) {
          wx.removeStorageSync(key);
          cloud.removeCopy(draft.path, draft.requestId);
        }
      }
      ensure();
      await this.refresh();
      this.setData({ notice: draft.operation === 'submit' ? '已提交更正，等待管家确认。' : '已确认更正，原影像可在历史查看。' });
    } catch (error) {
      if (epoch === this.epoch) this.setData({ error: error.message });
    } finally {
      this.setData({ busy: false });
    }
  },
  async saveLocal(draft, replacement, ensure) {
    let ownedPath;
    try {
      if (draft.operation === 'submit' && replacement?.source === 'camera') {
        ownedPath = await cloud.privateCopy(replacement.path, draft.requestId, replacement.type);
        replacement = { ...replacement, path: ownedPath, saved: true };
      }
      ensure();
      store.write(local.save(store.read(), this.projectId, this.recordId,
        { ...draft, ...this.recordScope, replacement }, time()));
    } catch (error) {
      if (ownedPath) {
        try {
          const record = store.read().records.find(item => item.projectId === this.projectId && item.id === this.recordId);
          const referenced = record?.media?.some(item => item.path === ownedPath) ||
            record?.corrections?.some(item => item.replacement?.path === ownedPath);
          if (!referenced) cloud.removeCopy(ownedPath, draft.requestId);
        } catch { /* 本机结果暂不能核实，先保留副本。 */ }
      }
      throw error;
    }
  }
});
